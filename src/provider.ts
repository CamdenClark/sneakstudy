import { Buffer } from 'node:buffer';
import { ApiError } from './http';

const credentialName = 'app:openrouter';

export class ProviderCredential {
  private readonly aad: Uint8Array<ArrayBuffer>;

  constructor(private readonly storage: DurableObjectStorage, private readonly secret: string | undefined, account: string) {
    this.aad = new TextEncoder().encode(`sneakstudy:openrouter:${account}`);
  }

  private async masterKey() {
    if (!this.secret || !/^[a-f0-9]{64}$/.test(this.secret)) {
      throw new ApiError(503, 'Model connections are not configured.');
    }
    return crypto.subtle.importKey('raw', Buffer.from(this.secret, 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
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

  async connect(key: string) {
    const master = await this.masterKey();
    let result: Response;
    try {
      result = await fetch('https://openrouter.ai/api/v1/key', {
        headers: { authorization: `Bearer ${key}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ApiError(502, 'OpenRouter is not reachable. Try again.');
    }
    await result.body?.cancel();
    if (result.status === 401 || result.status === 403) throw new ApiError(400, 'OpenRouter did not accept this key.');
    if (!result.ok) throw new ApiError(502, 'OpenRouter could not verify the key. Try again.');

    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: this.aad }, master, new TextEncoder().encode(key),
    );
    await this.storage.put(credentialName, `${Buffer.from(iv).toString('hex')}.${Buffer.from(ciphertext).toString('hex')}`);
  }

  async disconnect() {
    await this.storage.delete(credentialName);
  }
}
