/**
 * Shared primitives: crypto, HTTP helpers, cookies, validation.
 *
 * Everything here relies only on WebCrypto, which is available in Workers
 * without any compatibility flags or dependencies.
 */

// ---------------------------------------------------------------------------
//  Encoding helpers
// ---------------------------------------------------------------------------

export const enc = new TextEncoder();
export const dec = new TextDecoder();

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('bad hex length');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function toB64Url(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toB64(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Constant-time equality. Never short-circuit on the first mismatch. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function uuid(): string {
  return crypto.randomUUID();
}

// ---------------------------------------------------------------------------
//  Password hashing  --  PBKDF2-HMAC-SHA256
// ---------------------------------------------------------------------------

/**
 * Iteration count.
 *
 * 100,000 is the platform ceiling, not a choice: Workers WebCrypto PBKDF2
 * throws "iteration counts above 100000 are not supported" for anything higher,
 * and node:crypto's pbkdf2Sync resolves to the same capped primitive in
 * production. The OWASP 600,000 recommendation is unreachable on Workers
 * without switching to a different KDF (scrypt / Argon2id in a WASM bundle).
 *
 * A 100,000-iteration hash costs roughly 8 ms of CPU, which is nearly the
 * entire 10 ms Workers Free budget, so the KDF is offloaded to the
 * PasswordHasher Durable Object (30 s of CPU per request). The remaining
 * defence in depth comes from PASSWORD_PEPPER, rate limiting and lockout.
 *
 * The value is configurable so a deployment can be sized deliberately, but
 * anything below ~100,000 should be treated as a regression.
 */
const PBKDF2_KEYLEN = 32;
const SALT_BYTES = 16;

/**
 * Resolves the iteration count. Callers pass `env.PASSWORD_ITERATIONS`.
 *
 * Deliberately throws on a missing or weak value: silently falling back to the
 * 600,000 default once minted hashes that the Workers Free plan could never
 * verify. A misconfigured deployment must fail loudly rather than store a
 * password nobody can log in with.
 */
export function resolveIterations(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10);
  if (!Number.isInteger(n) || n < 100_000 || n > 10_000_000) {
    throw new Error('PASSWORD_ITERATIONS must be an integer in [100000, 10000000]');
  }
  return n;
}

/**
 * Hashes a password. Format: `pbkdf2-sha256$<iter>$<salt_hex>$<hash_hex>`
 *
 * The pepper is a server-side secret that is mixed in before derivation, so a
 * dump of the database alone is not enough to mount an offline attack.
 */
export async function hashPassword(
  password: string,
  pepper: string,
  iterations: number,
): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await pbkdf2(password, pepper, salt, iterations);
  return `pbkdf2-sha256$${iterations}$${toHex(salt)}$${toHex(derived)}`;
}

export async function verifyPassword(
  password: string,
  stored: string,
  pepper: string,
): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iter = parseInt(parts[1], 10);
  if (!Number.isInteger(iter) || iter < 100_000 || iter > 10_000_000) return false;
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = fromHex(parts[2]);
    expected = fromHex(parts[3]);
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length !== PBKDF2_KEYLEN) return false;
  try {
    const derived = await pbkdf2(password, pepper, salt, iter);
    return timingSafeEqual(derived, expected);
  } catch (err) {
    // Never let a KDF failure masquerade as a wrong password (or a 500).
    throw new Error(`password KDF failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function pbkdf2(
  password: string,
  pepper: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(password + '\u0000' + pepper),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    PBKDF2_KEYLEN * 8,
  );
  return new Uint8Array(bits);
}

// ---------------------------------------------------------------------------
//  Opaque tokens  --  the raw value goes to the client, only the hash is stored
// ---------------------------------------------------------------------------

export function generateToken(bytes = 32): string {
  return toB64Url(randomBytes(bytes));
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return toHex(digest);
}

// ---------------------------------------------------------------------------
//  At-rest encryption for secrets we must be able to read back
//  (MQTT passwords, user-supplied AI API keys)
// ---------------------------------------------------------------------------

async function getDataKey(raw: string): Promise<CryptoKey> {
  const bytes = fromB64(raw);
  if (bytes.length !== 32) throw new Error('DATA_KEY must be 32 bytes base64');
  return crypto.subtle.importKey('raw', bytes as BufferSource, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Encrypts with AES-256-GCM. `aad` binds the ciphertext to its context, so a
 * value copied from one row into another will fail to decrypt.
 */
export async function encryptSecret(
  plaintext: string,
  dataKeyB64: string,
  aad: string,
): Promise<string> {
  const key = await getDataKey(dataKeyB64);
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: enc.encode(aad) },
    key,
    enc.encode(plaintext),
  );
  return `${toB64(iv)}.${toB64(ct)}`;
}

export async function decryptSecret(
  blob: string,
  dataKeyB64: string,
  aad: string,
): Promise<string> {
  const dot = blob.indexOf('.');
  if (dot < 0) throw new Error('malformed secret');
  const key = await getDataKey(dataKeyB64);
  const iv = fromB64(blob.slice(0, dot));
  const ct = fromB64(blob.slice(dot + 1));
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: enc.encode(aad) },
    key,
    ct as BufferSource,
  );
  return dec.decode(pt);
}

// ---------------------------------------------------------------------------
//  HMAC-SHA256 (used to authenticate the bridge -> Worker ingest channel)
// ---------------------------------------------------------------------------

export async function hmacSha256(key: string, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

// ---------------------------------------------------------------------------
//  HTTP helpers
// ---------------------------------------------------------------------------

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
};

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function fail(message: string, status = 400, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, { status });
}

export function html(body: string, status = 200): Response {
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8' });
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  return new Response(body, { status, headers });
}

// ---------------------------------------------------------------------------
//  Cookies
// ---------------------------------------------------------------------------

export const SESSION_COOKIE = '__Host-ovmsmate_session';

/**
 * `__Host-` prefix requires Secure + Path=/ and no Domain, which stops a
 * subdomain from ever overwriting the session cookie.
 */
export function setSessionCookie(token: string, maxAgeSeconds: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// ---------------------------------------------------------------------------
//  Degraded-mode sessions
// ---------------------------------------------------------------------------

/**
 * The D1 free tier allows 100k row writes per day. Once that quota is spent
 * (or D1 is unavailable) a normal login cannot INSERT its session row, and
 * everyone is locked out until midnight UTC. A short-lived signed cookie keeps
 * the service usable without any write at all.
 *
 * The signing key is HKDF-derived from DATA_KEY so the AES-GCM key used for
 * at-rest encryption is never reused directly as a MAC key.
 *
 * Trade-off: a stateless session cannot be revoked server-side (logout only
 * clears the cookie), so its lifetime is capped and it is issued only when the
 * D1 path fails.
 */
export const STATELESS_SESSION_TTL_SECONDS = 2 * 3600;
const STATELESS_PREFIX = 's.';

async function sessionSigningKey(dataKeyB64: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', fromB64(dataKeyB64) as BufferSource, 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: enc.encode('ovmsmate/stateless-session/v1'),
      info: enc.encode('hmac-sha256'),
    },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
}

export async function signStatelessSession(
  dataKeyB64: string,
  userId: string,
  ttlSeconds: number,
): Promise<string> {
  const key = await sessionSigningKey(dataKeyB64);
  const payload = `${userId}|${Math.floor(Date.now() / 1000) + Math.floor(ttlSeconds)}`;
  const body = toB64Url(enc.encode(payload));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  return `${STATELESS_PREFIX}${body}.${toB64Url(sig)}`;
}

export function isStatelessSession(token: string): boolean {
  return token.startsWith(STATELESS_PREFIX);
}

export async function readStatelessSession(dataKeyB64: string, token: string): Promise<string | null> {
  if (!isStatelessSession(token)) return null;
  const parts = token.slice(STATELESS_PREFIX.length).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const key = await sessionSigningKey(dataKeyB64);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      fromB64Url(parts[1]) as BufferSource,
      enc.encode(parts[0]),
    );
    if (!ok) return null;
    const [userId, exp] = dec.decode(fromB64Url(parts[0])).split('|');
    if (!userId || !/^[0-9]+$/.test(exp ?? '') || Number(exp) <= Date.now() / 1000) return null;
    return userId;
  } catch {
    return null;
  }
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
//  Request helpers
// ---------------------------------------------------------------------------

export function clientIp(request: Request): string {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Real-IP') ||
    '0.0.0.0'
  );
}

/**
 * CSRF defence for cookie-authenticated state changes.
 *
 * SameSite=Lax already blocks cross-site POSTs in current browsers, but we
 * additionally require a custom header: a cross-origin page cannot set one
 * without a successful CORS preflight, and we never grant CORS.
 */
export function hasCsrfHeader(request: Request): boolean {
  return request.headers.get('X-Requested-With') === 'ovmsmate';
}

export async function readJson<T = unknown>(
  request: Request,
  maxBytes = 64 * 1024,
): Promise<T | null> {
  const ct = request.headers.get('Content-Type') || '';
  if (!ct.includes('application/json')) return null;
  const len = Number(request.headers.get('Content-Length') || '0');
  if (len > maxBytes) return null;
  try {
    const text = await request.text();
    if (text.length > maxBytes) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
//  Validation
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 3 || e.length > 254) return null;
  if (!EMAIL_RE.test(e)) return null;
  return e;
}

/**
 * Deliberately permissive on character classes (NIST SP 800-63B) and strict on
 * length: long passphrases are stronger than forced symbol soup.
 */
export function validatePassword(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length < 10 || raw.length > 256) return null;
  if (raw.trim().length < 10) return null;
  return raw;
}

export function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === 'string' ? parseInt(v, 10) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function cleanString(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s.length === 0 || s.length > max) return null;
  // Strip control characters so nothing weird lands in the DB or the UI.
  if (/[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
//  Time
// ---------------------------------------------------------------------------

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoPlusSeconds(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
//  Rate limiting (KV, fixed window). Fails open if KV is unavailable so a KV
//  outage does not lock everyone out -- the WAF rules are the outer layer.
// ---------------------------------------------------------------------------

export async function rateLimit(
  kv: KVNamespace,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<{ ok: boolean; remaining: number }> {
  try {
    const k = `rl:${key}`;
    const current = parseInt((await kv.get(k)) || '0', 10) || 0;
    if (current >= limit) return { ok: false, remaining: 0 };
    await kv.put(k, String(current + 1), { expirationTtl: windowSeconds });
    return { ok: true, remaining: limit - current - 1 };
  } catch {
    return { ok: true, remaining: limit };
  }
}
