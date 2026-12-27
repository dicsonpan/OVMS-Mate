/**
 * Personal access tokens.
 *
 * The browser uses an HttpOnly session cookie; an agent cannot. Tokens are a
 * separate, read-only credential: `Authorization: Bearer ovms_<random>` (or
 * `X-OVMS-Token`), always scoped to the vehicles owned by the user who minted
 * it.
 *
 * Tokens live in KV rather than D1 on purpose. The Workers Free D1 plan has a
 * 100,000 row writes/day ceiling that the telemetry ingest already brushes
 * against (and occasionally exhausts); auth state must keep working when that
 * happens. Only the SHA-256 of the raw token is ever used as a key or stored.
 *   token:<sha256>      -> { userId, tokenId, name, scopes, createdAt }
 *   tokenmeta:<uuid>    -> { id, userId, name, scopes, createdAt, hash }
 */

import { requireVerifiedSession } from './auth';
import {
  cleanString,
  fail,
  generateToken,
  hasCsrfHeader,
  json,
  nowIso,
  readJson,
  sha256Hex,
  uuid,
} from './lib';
import type { Env, SessionUser } from './types';

export const TOKEN_PREFIX = 'ovms_';
const TOKEN_BYTES = 32;
const META_PREFIX = 'tokenmeta:';

interface TokenRecord {
  userId: string;
  tokenId: string;
  name: string;
  scopes: string;
  createdAt: string;
}

interface TokenMeta extends TokenRecord {
  id: string;
  hash: string;
}

export function extractToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const alt = request.headers.get('X-OVMS-Token');
  return alt ? alt.trim() : null;
}

export interface TokenUser extends SessionUser {
  scopes: string[];
  tokenId: string;
}

/**
 * Validates a bearer token and returns the owning user.
 *
 * A bad token gets the same 401 as a missing one -- no enumeration hints.
 * The user lookup is a D1 *read*, so auth survives an exhausted write quota.
 */
export async function requireToken(
  request: Request,
  env: Env,
  scope = 'read',
): Promise<{ user: TokenUser } | { response: Response }> {
  const raw = extractToken(request);
  if (!raw || !raw.startsWith(TOKEN_PREFIX) || raw.length > 128 || !/^ovms_[A-Za-z0-9_-]+$/.test(raw)) {
    return { response: fail('需要有效的 Bearer token', 401, { code: 'token_required' }) };
  }
  const hash = await sha256Hex(raw);
  const rec = await env.KV.get<TokenRecord>(`token:${hash}`, 'json');
  if (!rec || !rec.userId) {
    return { response: fail('token 无效或已撤销', 401, { code: 'token_invalid' }) };
  }
  const user = await env.DB.prepare(
    `SELECT email, email_verified_at, status FROM users WHERE id = ?1 LIMIT 1`,
  )
    .bind(rec.userId)
    .first<{ email: string; email_verified_at: string | null; status: string }>();
  if (!user || user.status !== 'active' || !user.email_verified_at) {
    return { response: fail('token 无效或已撤销', 401, { code: 'token_invalid' }) };
  }
  const scopes = rec.scopes.split(',').map((s) => s.trim());
  if (!scopes.includes(scope)) {
    return { response: fail('token 权限不足', 403, { code: 'token_scope' }) };
  }
  return {
    user: {
      id: rec.userId,
      email: user.email,
      emailVerifiedAt: user.email_verified_at,
      scopes,
      tokenId: rec.tokenId,
    },
  };
}

// ---------------------------------------------------------------------------
//  Token management (browser session, CSRF-protected)
// ---------------------------------------------------------------------------

async function listMetas(env: Env, userId: string): Promise<Array<TokenMeta & { lastUsedAt?: string | null }>> {
  const listed = await env.KV.list({ prefix: META_PREFIX });
  const out: Array<TokenMeta & { lastUsedAt?: string | null }> = [];
  for (const key of listed.keys) {
    const meta = await env.KV.get<TokenMeta>(key.name, 'json');
    if (meta && meta.userId === userId) out.push(meta);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function handleTokens(request: Request, env: Env): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  if (request.method === 'GET') {
    const metas = await listMetas(env, user.id);
    return json({
      tokens: metas.map((m) => ({
        id: m.id,
        name: m.name,
        scopes: m.scopes,
        created_at: m.createdAt,
        last_used_at: m.lastUsedAt ?? null,
        expires_at: null,
        revoked_at: null,
      })),
    });
  }

  if (request.method === 'POST') {
    if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
    const body = await readJson<{ name?: unknown }>(request);
    const name = cleanString(body?.name, 60) ?? 'agent';
    const metas = await listMetas(env, user.id);
    if (metas.length >= 10) return fail('最多 10 个有效 token', 400);

    const raw = TOKEN_PREFIX + generateToken(TOKEN_BYTES);
    const hash = await sha256Hex(raw);
    const id = uuid();
    const createdAt = nowIso();
    const rec: TokenRecord = { userId: user.id, tokenId: id, name, scopes: 'read', createdAt };
    await env.KV.put(`token:${hash}`, JSON.stringify(rec));
    await env.KV.put(`${META_PREFIX}${id}`, JSON.stringify({ ...rec, id, hash } satisfies TokenMeta));
    // Shown exactly once. Only the hash is kept.
    return json({ ok: true, id, token: raw }, { status: 201 });
  }

  return fail('method not allowed', 405);
}

export async function handleToken(
  request: Request,
  env: Env,
  tokenId: string,
): Promise<Response> {
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;
  if (request.method !== 'DELETE') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);
  if (!/^[0-9a-f-]{36}$/i.test(tokenId)) return fail('token 不存在', 404);

  const key = `${META_PREFIX}${tokenId}`;
  const meta = await env.KV.get<TokenMeta>(key, 'json');
  if (!meta || meta.userId !== auth.user.id) return fail('token 不存在', 404);
  await env.KV.delete(`token:${meta.hash}`);
  await env.KV.delete(key);
  return json({ ok: true });
}

/**
 * One-off provisioning for the owner's own agent (used at deploy time instead
 * of going through the UI). Kept here so minting rules stay in one place.
 */
export async function mintToken(env: Env, userId: string, name: string): Promise<string> {
  const raw = TOKEN_PREFIX + generateToken(TOKEN_BYTES);
  const hash = await sha256Hex(raw);
  const id = uuid();
  const createdAt = nowIso();
  const rec: TokenRecord = { userId, tokenId: id, name, scopes: 'read', createdAt };
  await env.KV.put(`token:${hash}`, JSON.stringify(rec));
  await env.KV.put(`${META_PREFIX}${id}`, JSON.stringify({ ...rec, id, hash } satisfies TokenMeta));
  return raw;
}
