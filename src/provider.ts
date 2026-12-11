import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { ApiError, json } from './http';

const credentialName = 'app:openrouter';
const flowName = 'app:openrouter-oauth';
const callbackPath = '/api/provider/callback';
const flowSeconds = 600;

type PendingFlow = {
  state: string;
  browser: string;
  verifier: string;
  expiresAt: number;
  back?: string;
};

function cookieName(url: URL, state: string) {
  const prefix = url.protocol === 'https:' ? '__Host-' : '';
  return `${prefix}sneakstudy-openrouter-${state}`;
}

function browserCookie(url: URL, state: string, value = '') {
  return `${cookieName(url, state)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value ? flowSeconds : 0}${url.protocol === 'https:' ? '; Secure' : ''}`;
}

function matchesBrowser(request: Request, url: URL, flow: PendingFlow) {
  const cookie = `${cookieName(url, flow.state)}=${flow.browser}`;
  return request.headers.get('cookie')?.split(';').some((part) => part.trim() === cookie) === true;
}

function settingsRedirect(connection: 'connected' | 'failed' | 'cancelled', back?: string, cookie?: string) {
  const query = new URLSearchParams({ connection });
  if (back) query.set('back', back);
  const headers = new Headers({
    location: `/#/settings?${query}`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(null, { status: 303, headers });
}

export class ProviderCredential {
  private readonly aad: Uint8Array<ArrayBuffer>;

  constructor(private readonly storage: DurableObjectStorage, private readonly secret: string | undefined, account: string) {
    this.aad = new TextEncoder().encode(`sneakstudy:openrouter:${account}`);
  }

  private credentialSecret() {
    if (!this.secret || !/^[a-f0-9]{64}$/.test(this.secret)) {
      throw new ApiError(503, 'Model connections are not configured.');
    }
    return this.secret;
  }

  private masterKey() {
    return crypto.subtle.importKey('raw', Buffer.from(this.credentialSecret(), 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async connected() {
    return (await this.storage.get<string>(credentialName)) !== undefined;
  }

  async get() {
    const stored = await this.storage.get<string>(credentialName);
    if (!stored) return undefined;
    const [iv, ciphertext] = stored.split('.');
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(iv, 'hex'), additionalData: this.aad },
      await this.masterKey(), Buffer.from(ciphertext, 'hex'),
    );
    return new TextDecoder().decode(plaintext);
  }

  async authorize(request: Request, back?: string): Promise<Response> {
    const url = new URL(request.url);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !local) throw new ApiError(400, 'Use HTTPS to connect OpenRouter.');
    if (back !== undefined && (back.length > 2048 || /[\s\\]/.test(back)
      || !/^#\/(?:today|topics(?:\/[\w-]+(?:\/skills\/[\w-]+(?:\/diagnostic)?)?)?)(?:\?[^#]*)?$/.test(back))) {
      throw new ApiError(400, 'The return route is invalid.');
    }
    this.credentialSecret();

    const state = randomBytes(32).toString('base64url');
    const browser = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const callback = new URL(callbackPath, url.origin);
    // OpenRouter only echoes state on approval; bind a code-less return too.
    callback.searchParams.set('flow', state);
    const authorization = new URL('https://openrouter.ai/auth');
    authorization.search = new URLSearchParams({
      callback_url: callback.href,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      key_label: 'Sneakstudy',
      state,
    }).toString();

    this.storage.kv.put<PendingFlow>(flowName, { state, browser, verifier, expiresAt: Date.now() + flowSeconds * 1000, back });
    return json({ url: authorization.href }, 200, browserCookie(url, state, browser));
  }

  async callback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const flow = this.storage.kv.get<PendingFlow | string>(flowName);
    if (!flow || typeof flow === 'string') return settingsRedirect('failed');
    const codes = url.searchParams.getAll('code');
    const states = url.searchParams.getAll('state');
    const returned = states.length || codes.length ? states : url.searchParams.getAll('flow');
    if (returned.length !== 1 || returned[0] !== flow.state || !matchesBrowser(request, url, flow)) {
      return settingsRedirect('failed');
    }

    const clear = browserCookie(url, flow.state);
    if (flow.expiresAt <= Date.now()) {
      this.storage.kv.delete(flowName);
      return settingsRedirect('failed', flow.back, clear);
    }
    const errors = url.searchParams.getAll('error');
    if (codes.length !== 1 || !codes[0] || errors.length) {
      this.storage.kv.delete(flowName);
      const cancelled = !codes.length && (!errors.length || (errors.length === 1 && errors[0] === 'access_denied'));
      return settingsRedirect(cancelled ? 'cancelled' : 'failed', flow.back, clear);
    }

    // Consume the verifier before I/O. Only this reservation can commit the result.
    this.storage.kv.put(flowName, flow.state);
    const ciphertext = await this.exchange(codes[0], flow.verifier);
    const connected = this.storage.transactionSync(() => {
      if (this.storage.kv.get(flowName) !== flow.state) return false;
      this.storage.kv.delete(flowName);
      if (!ciphertext) return false;
      this.storage.kv.put(credentialName, ciphertext);
      return true;
    });
    return settingsRedirect(connected ? 'connected' : 'failed', flow.back, clear);
  }

  private async exchange(code: string, verifier: string) {
    try {
      const master = await this.masterKey();
      const result = await fetch('https://openrouter.ai/api/v1/auth/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (!result.ok) {
        await result.body?.cancel();
        return;
      }
      const data: { key?: unknown } | null = await result.json();
      const key = data?.key;
      if (typeof key !== 'string' || !key || /[^\x21-\x7e]/.test(key)) return;

      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: this.aad }, master, new TextEncoder().encode(key),
      );
      return `${Buffer.from(iv).toString('hex')}.${Buffer.from(ciphertext).toString('hex')}`;
    } catch {
      // Never surface or log upstream bodies, codes, or credentials.
      return undefined;
    }
  }

  async disconnect() {
    await this.storage.delete([flowName, credentialName]);
  }
}
