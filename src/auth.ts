import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const accountPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
const secretPattern = /^[a-f0-9]{64}$/;
const sessionSeconds = 14 * 24 * 60 * 60;

function hash(value: string) {
  return createHash('sha256').update(value).digest();
}

export function pilotInvites(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid pilot configuration.');
  }
  return value as Record<string, unknown>;
}

function parseCredential(value: string) {
  const [account, secret, extra] = value.split('.');
  if (extra !== undefined || !account || !secret || !accountPattern.test(account) || !secretPattern.test(secret)) {
    return null;
  }
  return { account, secret };
}

export function checkInvite(entered: string, invites: Record<string, unknown>): string | null {
  const parts = parseCredential(entered);
  if (!parts) return null;
  const configured = Object.hasOwn(invites, parts.account) ? invites[parts.account] : null;
  return typeof configured === 'string' && secretPattern.test(configured)
    && timingSafeEqual(hash(configured), hash(parts.secret)) ? parts.account : null;
}

function cookieOptions(url: URL) {
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return { name: local ? 'sneakstudy_local' : '__Host-sneakstudy', secure: local ? '' : '; Secure' };
}

export function sessionFromCookie(request: Request, url: URL, invites: Record<string, unknown>) {
  const prefix = `${cookieOptions(url).name}=`;
  const raw = request.headers.get('cookie')?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
  const parts = raw && parseCredential(raw);
  if (!parts || !Object.hasOwn(invites, parts.account)) return null;
  const invite = invites[parts.account];
  return typeof invite === 'string' && secretPattern.test(invite) ? parts : null;
}

export function sessionCookie(url: URL, value: string) {
  const { name, secure } = cookieOptions(url);
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? sessionSeconds : 0}${secure}`;
}

export class Sessions {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS app_session (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS app_session_expiry ON app_session(expires_at);
    `);
  }

  issue() {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    this.sql.exec('DELETE FROM app_session WHERE expires_at <= ?', now);
    this.sql.exec('INSERT INTO app_session VALUES (?, ?)', hash(token).toString('hex'), now + sessionSeconds * 1000);
    return token;
  }

  has(token: string) {
    return secretPattern.test(token) && !!this.sql.exec(
      'SELECT 1 FROM app_session WHERE digest = ? AND expires_at > ?', hash(token).toString('hex'), Date.now(),
    ).toArray()[0];
  }

  revoke(token: string) {
    this.sql.exec('DELETE FROM app_session WHERE digest = ?', hash(token).toString('hex'));
  }
}
