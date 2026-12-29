/**
 * Authentication: registration with mandatory email verification, login,
 * sessions, password reset.
 *
 * Threat model notes
 * ------------------
 *  * User enumeration: every endpoint that takes an email returns the same
 *    response whether or not the address exists.
 *  * Credential stuffing: per-IP and per-account rate limits plus a
 *    progressive lockout on repeated failures.
 *  * Token theft from the DB: only SHA-256 hashes of sessions and one-time
 *    tokens are stored.
 *  * Offline password cracking: PBKDF2-SHA256 at 600k iterations with a
 *    server-side pepper that is not in the database.
 *  * CSRF: SameSite=Lax cookie plus a required custom header on every
 *    state-changing request, and no CORS grants anywhere.
 */

import {
  clearSessionCookie,
  clientIp,
  clampInt,
  encryptSecret,
  fail,
  generateToken,
  hasCsrfHeader,
  html,
  isoPlusSeconds,
  json,
  normaliseEmail,
  nowIso,
  randomBytes,
  rateLimit,
  readCookie,
  readJson,
  SESSION_COOKIE,
  setSessionCookie,
  sha256Hex,
  toB64Url,
  uuid,
  validatePassword,
  resolveIterations,
  escapeHtml,
  STATELESS_SESSION_TTL_SECONDS,
  isStatelessSession,
  readStatelessSession,
  signStatelessSession,
} from './lib';
import { PASSWORD_HASHER_NAME } from './hasher';
import type { Env, SessionUser } from './types';

// ---------------------------------------------------------------------------
//  Sessions
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string;
  user_id: string;
  email: string;
  email_verified_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
}

/**
 * How stale `sessions.last_seen_at` may get before it is refreshed again.
 *
 * This used to be rewritten on *every* authenticated request. The SPA polls
 * every 30 s, so a couple of open tabs plus ordinary browsing spent thousands
 * of D1 row writes a day on a column that nothing reads -- `last_seen_at` has
 * no reader anywhere in the Worker or the SPA, it is write-only. 15 minutes
 * costs nothing and still keeps the column meaningful as a diagnostic.
 *
 * The throttle is deliberately stateless: it reads the value already fetched
 * by the session lookup rather than keeping an in-memory map, so it stays
 * correct across isolates and after an eviction.
 */
const SESSION_LAST_SEEN_THROTTLE_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
//  Password hashing via Durable Object
//
//  The KDF cannot run in the Worker itself on the Free plan (10 ms CPU vs
//  100-300 ms for 600k PBKDF2 iterations). These two helpers are the only
//  places that talk to the hasher, so the pepper never crosses a hop.
// ---------------------------------------------------------------------------

function hasherStub(env: Env): DurableObjectStub {
  return env.PASSWORD_HASHER.get(env.PASSWORD_HASHER.idFromName(PASSWORD_HASHER_NAME));
}

async function hashPasswordRemote(env: Env, password: string): Promise<string> {
  const res = await hasherStub(env).fetch('https://password-hasher/hash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const out = (await res.json()) as { hash?: string };
  if (!res.ok || !out.hash) throw new Error(`password hashing unavailable (${res.status})`);
  return out.hash;
}

async function verifyPasswordRemote(env: Env, password: string, stored: string): Promise<boolean> {
  const res = await hasherStub(env).fetch('https://password-hasher/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password, stored }),
  });
  if (!res.ok) throw new Error(`password verification unavailable (${res.status})`);
  const out = (await res.json()) as { ok?: boolean; kdfError?: boolean };
  if (out.kdfError) throw new Error('password KDF could not run');
  return out.ok === true;
}

/** Iterations baked into a stored hash, or null when the format is unrecognised. */
function storedIterations(stored: string | undefined): number | null {
  if (!stored) return null;
  const n = parseInt(stored.split('$')[1] ?? '', 10);
  return Number.isInteger(n) ? n : null;
}

export async function getSession(request: Request, env: Env): Promise<SessionUser | null> {
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw || raw.length < 16 || raw.length > 256) return null;

  // Degraded-mode session issued while D1 writes were unavailable. Only the
  // user lookup is a D1 read, which stays available when writes are not.
  if (isStatelessSession(raw)) {
    const userId = await readStatelessSession(env.DATA_KEY, raw);
    if (!userId) return null;
    const u = await env.DB.prepare(
      `SELECT email, email_verified_at, status FROM users WHERE id = ?1 LIMIT 1`,
    )
      .bind(userId)
      .first<{ email: string; email_verified_at: string | null; status: string }>();
    if (!u || u.status !== 'active') return null;
    return { id: userId, email: u.email, emailVerifiedAt: u.email_verified_at };
  }

  const tokenHash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.expires_at, s.revoked_at, s.last_seen_at,
            u.email, u.email_verified_at, u.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?1
      LIMIT 1`,
  )
    .bind(tokenHash)
    .first<SessionRow & { status: string }>();

  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.status !== 'active') return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;

  // Best-effort rolling refresh; never block the request on it. Skipped
  // entirely while the stored value is fresh, so a polling tab costs no D1
  // write at all for most requests (see SESSION_LAST_SEEN_THROTTLE_MS).
  const now = Date.now();
  const seenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  if (!Number.isFinite(seenMs) || now - seenMs >= SESSION_LAST_SEEN_THROTTLE_MS) {
    env.DB.prepare(`UPDATE sessions SET last_seen_at = ?1 WHERE id = ?2`)
      .bind(new Date(now).toISOString(), row.id)
      .run()
      .catch(() => undefined);
  }

  return { id: row.user_id, email: row.email, emailVerifiedAt: row.email_verified_at };
}

export async function requireSession(
  request: Request,
  env: Env,
): Promise<{ user: SessionUser } | { response: Response }> {
  const user = await getSession(request, env);
  if (!user) return { response: fail('authentication required', 401) };
  return { user };
}

/**
 * Like `requireSession`, but the account must also have verified its address.
 *
 * An unverified account can still sign in and submit a beta application: with
 * the mail transport unavailable there is no way for a new user to verify
 * themselves, and locking them out before they can even ask would deadlock the
 * onboarding. What an unverified account cannot do is touch data -- every
 * vehicle and telemetry endpoint goes through this, so the mailbox check stays
 * mandatory for anything that matters.
 */
export async function requireVerifiedSession(
  request: Request,
  env: Env,
): Promise<{ user: SessionUser } | { response: Response }> {
  const auth = await requireSession(request, env);
  if ('response' in auth) return auth;
  if (!auth.user.emailVerifiedAt) {
    return {
      response: fail('请先完成邮箱验证', 403, {
        code: 'email_not_verified',
        email: auth.user.email,
      }),
    };
  }
  return auth;
}

async function createSession(
  request: Request,
  env: Env,
  userId: string,
): Promise<{ cookie: string; expiresAt: string }> {
  const raw = generateToken(32);
  const tokenHash = await sha256Hex(raw);
  const ttl = clampInt(env.SESSION_TTL_SECONDS, 300, 60 * 60 * 24 * 90, 60 * 60 * 24 * 14);
  const expiresAt = isoPlusSeconds(ttl);

  try {
    await env.DB.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, user_agent, ip, created_at, last_seen_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)`,
    )
      .bind(
        uuid(),
        userId,
        tokenHash,
        (request.headers.get('User-Agent') || '').slice(0, 255),
        clientIp(request),
        nowIso(),
        expiresAt,
      )
      .run();

    return { cookie: setSessionCookie(raw, ttl), expiresAt };
  } catch (err) {
    // Most often the D1 Free daily row-write quota (100k) is exhausted; a
    // bulk import and retention sweep can consume it in one day. Do not make
    // that lock every user out until midnight UTC -- issue a short-lived
    // signed cookie instead, which needs no write at all.
    console.error('session row write failed, falling back to stateless session', err);
    const statelessTtl = Math.min(ttl, STATELESS_SESSION_TTL_SECONDS);
    const token = await signStatelessSession(env.DATA_KEY, userId, statelessTtl);
    return { cookie: setSessionCookie(token, statelessTtl), expiresAt: isoPlusSeconds(statelessTtl) };
  }
}

async function revokeAllSessions(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE sessions SET revoked_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL`,
  )
    .bind(nowIso(), userId)
    .run();
}

export async function audit(
  env: Env,
  userId: string | null,
  action: string,
  request: Request,
  meta: Record<string, unknown> = {},
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (user_id, action, ip, user_agent, meta, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    )
      .bind(
        userId,
        action,
        clientIp(request),
        (request.headers.get('User-Agent') || '').slice(0, 255),
        JSON.stringify(meta),
        nowIso(),
      )
      .run();
  } catch {
    // Auditing must never break the request path.
  }
}

// ---------------------------------------------------------------------------
//  Email
// ---------------------------------------------------------------------------

function emailShell(title: string, bodyHtml: string, appName: string): string {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1f23">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:28px">
    <h1 style="margin:0 0 16px;font-size:18px">${escapeHtml(appName)}</h1>
    <h2 style="margin:0 0 12px;font-size:15px;font-weight:600">${escapeHtml(title)}</h2>
    ${bodyHtml}
    <p style="margin:24px 0 0;font-size:12px;color:#6b7280">如果这不是你本人的操作，请忽略这封邮件。</p>
  </div></body></html>`;
}

async function sendMail(
  env: Env,
  to: string,
  subject: string,
  htmlBody: string,
  textBody: string,
): Promise<boolean> {
  try {
    await env.EMAIL.send({
      to,
      from: env.EMAIL_FROM,
      subject,
      html: htmlBody,
      text: textBody,
    });
    await markEmailAvailable(env, true);
    return true;
  } catch (err) {
    console.error('email send failed', err);
    await markEmailAvailable(env, false);
    return false;
  }
}

/**
 * Whether the mail transport works at all, as last observed.
 *
 * On the Workers Free plan Cloudflare only delivers to addresses already
 * verified in the account, so a send fails for *every* recipient in exactly
 * the same way. Recording that as a deployment-level flag lets every endpoint
 * report it identically -- a response that depended on whether the address
 * happened to exist would be an enumeration oracle.
 */
const EMAIL_AVAILABLE_KEY = 'email:available';

async function markEmailAvailable(env: Env, available: boolean): Promise<void> {
  try {
    await env.KV.put(EMAIL_AVAILABLE_KEY, available ? '1' : '0', { expirationTtl: 86_400 });
  } catch {
    /* best effort */
  }
}

export async function emailAvailable(env: Env): Promise<boolean> {
  try {
    return (await env.KV.get(EMAIL_AVAILABLE_KEY)) === '1';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
//  Registration
// ---------------------------------------------------------------------------

export async function handleRegister(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const ip = clientIp(request);
  const rl = await rateLimit(env.KV, `register:${ip}`, 5, 3600);
  if (!rl.ok) return fail('请求过于频繁，请稍后再试', 429);

  const body = await readJson<{ email?: unknown; password?: unknown }>(request);
  if (!body) return fail('invalid request body', 400);

  const email = normaliseEmail(body.email);
  const password = validatePassword(body.password);
  if (!email) return fail('邮箱格式不正确', 400);
  if (!password) return fail('密码长度需在 10 到 256 个字符之间', 400);

  const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?1 LIMIT 1`)
    .bind(email)
    .first<{ id: string }>();

  if (existing) {
    // Same response as the success path: never reveal that the address is taken.
    // If the previous registration never got verified, re-send the link so a
    // legitimate user is not stuck.
    await issueAuthToken(env, existing.id, email, 'verify_email', request);
    return registerResponse(env);
  }

  const userId = uuid();
  const now = nowIso();
  const newHash = await hashPasswordRemote(env, password);
  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, password_updated_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4, ?4)`,
    )
      .bind(userId, email, newHash, now)
      .run();
  } catch (err) {
    console.error('registration write failed', err);
    return fail('数据库暂时不可写，请稍后再试', 503);
  }

  const sent = await issueAuthToken(env, userId, email, 'verify_email', request);
  await audit(env, userId, 'register', request, { email, emailSent: sent });

  return registerResponse(env);
}

/**
 * Both branches of registration answer with the same body, and that body
 * depends only on whether the mail transport works -- never on whether the
 * address was already registered. Anything else is an enumeration oracle.
 */
async function registerResponse(env: Env): Promise<Response> {
  const available = await emailAvailable(env);
  return json(
    {
      ok: true,
      emailAvailable: available,
      message: available ? GENERIC_REGISTER_MESSAGE : EMAIL_UNAVAILABLE_MESSAGE,
    },
    { status: 202 },
  );
}

const GENERIC_REGISTER_MESSAGE =
  '如果该邮箱可以注册，我们已经发送了一封验证邮件。请先完成邮箱验证再登录。';

/**
 * Explains a failed send without leaking whether the address exists.
 *
 * On the Workers Free plan Cloudflare only delivers to addresses already
 * verified in the account, so *every* recipient fails the same way. That makes
 * the failure identical for registered and unregistered addresses, which is
 * what lets us be honest about it instead of claiming a mail went out.
 */
const EMAIL_UNAVAILABLE_MESSAGE =
  '验证邮件发送失败：邮件服务尚未就绪。请联系管理员获取验证链接，或稍后再试。';

/**
 * Mints a one-time token and returns the link. Does not send anything, so an
 * administrator can hand the link over by hand when mail is unavailable.
 */
export async function mintAuthToken(
  env: Env,
  userId: string,
  purpose: 'verify_email' | 'password_reset',
  request: Request,
): Promise<string> {
  // One live token per purpose: issuing a new one invalidates the old ones so
  // a leaked link cannot be used after the user has requested a fresh one.
  await env.DB.prepare(
    `UPDATE auth_tokens SET consumed_at = ?1
      WHERE user_id = ?2 AND purpose = ?3 AND consumed_at IS NULL`,
  )
    .bind(nowIso(), userId, purpose)
    .run();

  const raw = generateToken(32);
  const tokenHash = await sha256Hex(raw);
  const ttl = clampInt(env.AUTH_TOKEN_TTL_SECONDS, 600, 60 * 60 * 24 * 7, 86400);

  await env.DB.prepare(
    `INSERT INTO auth_tokens (id, user_id, token_hash, purpose, expires_at, request_ip, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(uuid(), userId, tokenHash, purpose, isoPlusSeconds(ttl), clientIp(request), nowIso())
    .run();

  const apiBase = new URL(request.url).origin;
  return `${apiBase}/api/auth/verify?token=${encodeURIComponent(raw)}`;
}

async function issueAuthToken(
  env: Env,
  userId: string,
  email: string,
  purpose: 'verify_email' | 'password_reset',
  request: Request,
): Promise<boolean> {
  const link = await mintAuthToken(env, userId, purpose, request);

  if (purpose === 'verify_email') {
    return sendMail(
      env,
      email,
      `${env.APP_NAME} 邮箱验证`,
      emailShell(
        '验证你的邮箱',
        `<p style="margin:0 0 16px;font-size:14px;line-height:1.6">点击下面的按钮完成注册，链接 24 小时内有效。</p>
         <p style="margin:0 0 16px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">验证邮箱</a></p>
         <p style="margin:0;font-size:12px;color:#6b7280;word-break:break-all">${escapeHtml(link)}</p>`,
        env.APP_NAME,
      ),
      `${env.APP_NAME} 邮箱验证\n\n打开下面的链接完成注册（24 小时内有效）：\n${link}\n`,
    );
  }

  return sendMail(
    env,
    email,
    `${env.APP_NAME} 重置密码`,
    emailShell(
      '重置密码',
      `<p style="margin:0 0 16px;font-size:14px;line-height:1.6">你请求了重置密码。点击下面的按钮设置新密码，链接 24 小时内有效。</p>
       <p style="margin:0 0 16px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">重置密码</a></p>
       <p style="margin:0;font-size:12px;color:#6b7280;word-break:break-all">${escapeHtml(link)}</p>`,
      env.APP_NAME,
    ),
    `${env.APP_NAME} 重置密码\n\n打开下面的链接设置新密码（24 小时内有效）：\n${link}\n`,
  );
}

// ---------------------------------------------------------------------------
//  Email verification
// ---------------------------------------------------------------------------

export async function handleVerify(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const raw = url.searchParams.get('token') || '';
  if (raw.length < 16 || raw.length > 128) return verificationPage(env, false);

  const tokenHash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT id, user_id, expires_at, consumed_at
       FROM auth_tokens
      WHERE token_hash = ?1 AND purpose = 'verify_email'
      LIMIT 1`,
  )
    .bind(tokenHash)
    .first<{ id: string; user_id: string; expires_at: string; consumed_at: string | null }>();

  if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= Date.now()) {
    return verificationPage(env, false);
  }

  const now = nowIso();
  // Consume the token and verify the account in one batch so a token can
  // never be replayed, even if two requests race.
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE auth_tokens SET consumed_at = ?1 WHERE id = ?2 AND consumed_at IS NULL`)
      .bind(now, row.id),
    env.DB.prepare(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?1),
                        failed_login_count = 0, locked_until = NULL, updated_at = ?1
        WHERE id = ?2`,
    ).bind(now, row.user_id),
  ]);

  if (!results[0].meta.changes) return verificationPage(env, false);

  await audit(env, row.user_id, 'email_verified', request);
  return verificationPage(env, true);
}

function verificationPage(env: Env, ok: boolean): Response {
  const title = ok ? '邮箱验证成功' : '验证链接无效或已过期';
  const body = ok
    ? `<p style="margin:0 0 16px;font-size:14px;line-height:1.6">你的账号已激活，现在可以登录了。</p>
       <p style="margin:0"><a href="${escapeHtml(env.APP_URL)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">前往登录</a></p>`
    : `<p style="margin:0;font-size:14px;line-height:1.6">这个链接可能已经被使用，或者已经超过 24 小时。请回到应用重新发送验证邮件。</p>`;
  return html(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
     <body style="margin:0;padding:48px 24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1f23">
     <div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:28px">
     <h1 style="margin:0 0 16px;font-size:18px">${escapeHtml(env.APP_NAME)}</h1>
     <h2 style="margin:0 0 12px;font-size:15px;font-weight:600">${escapeHtml(title)}</h2>
     ${body}</div></body></html>`,
    ok ? 200 : 400,
  );
}

// ---------------------------------------------------------------------------
//  Login
// ---------------------------------------------------------------------------

const LOCKOUT_THRESHOLD = 5;

/**
 * A syntactically valid but unmatchable hash, used to equalise response time
 * for unknown addresses. The salt and digest are fixed zeros, so no password
 * can ever verify against it.
 */
function decoyHash(iterations: number): string {
  const zeros = '0'.repeat(64);
  return `pbkdf2-sha256$${iterations}$${'0'.repeat(32)}$${zeros}`;
}

export async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const ip = clientIp(request);
  const ipLimit = await rateLimit(env.KV, `login:${ip}`, 10, 900);
  if (!ipLimit.ok) return fail('登录尝试过于频繁，请 15 分钟后再试', 429);

  const body = await readJson<{ email?: unknown; password?: unknown }>(request);
  if (!body) return fail('invalid request body', 400);

  const email = normaliseEmail(body.email);
  if (!email || typeof body.password !== 'string' || body.password.length > 256) {
    return fail('邮箱或密码错误', 401);
  }

  const user = await env.DB.prepare(
    `SELECT id, email, password_hash, email_verified_at, failed_login_count, locked_until, status
       FROM users WHERE email = ?1 LIMIT 1`,
  )
    .bind(email)
    .first<{
      id: string;
      email: string;
      password_hash: string;
      email_verified_at: string | null;
      failed_login_count: number;
      locked_until: string | null;
      status: string;
    }>();

  // Run the KDF even when the user does not exist, so response timing does not
  // leak whether the address is registered. The decoy MUST use the same
  // iteration count as real hashes, and both run inside the Durable Object so
  // the Worker's 10 ms CPU budget is never consumed by the hash.
  let iterations: number;
  try {
    iterations = resolveIterations(env.PASSWORD_ITERATIONS);
  } catch (err) {
    console.error('PASSWORD_ITERATIONS misconfigured', err);
    return fail('认证服务配置错误，请联系管理员', 500);
  }
  const storedHash = user?.password_hash ?? decoyHash(iterations);

  let passwordOk: boolean;
  try {
    passwordOk = await verifyPasswordRemote(env, body.password, storedHash);
  } catch (err) {
    console.error('password verification unavailable', err);
    return fail('认证服务暂时不可用，请稍后再试', 503);
  }

  if (!user || !passwordOk || user.status !== 'active') {
    if (user) await safeWrite(() => registerFailure(env, user.id, user.failed_login_count));
    return fail('邮箱或密码错误', 401);
  }

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    return fail('账号已被临时锁定，请稍后再试', 429);
  }

  // Counters and rehashing are bookkeeping. A D1 write failure (e.g. the Free
  // daily write quota) must never turn a correct password into a 500.
  await safeWrite(() =>
    env.DB.prepare(
      `UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ?1 WHERE id = ?2`,
    )
      .bind(nowIso(), user.id)
      .run(),
  );

  // Upgrade hashes minted with older/weaker parameters on the next successful
  // login, without forcing a password reset.
  if (storedIterations(user.password_hash) !== iterations) {
    await safeWrite(async () => {
      const hash = await hashPasswordRemote(env, body.password as string);
      await env.DB.prepare(`UPDATE users SET password_hash = ?1 WHERE id = ?2`)
        .bind(hash, user.id)
        .run();
    });
  }

  const { cookie, expiresAt } = await createSession(request, env, user.id);
  await audit(env, user.id, 'login', request, { emailVerified: Boolean(user.email_verified_at) });

  return json(
    {
      ok: true,
      user: { id: user.id, email: user.email, emailVerifiedAt: user.email_verified_at },
      sessionExpiresAt: expiresAt,
    },
    { headers: { 'Set-Cookie': cookie } },
  );
}

/** Best-effort D1 bookkeeping: log the failure, never break the request. */
async function safeWrite(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error('best-effort D1 write failed', err);
  }
}

async function registerFailure(env: Env, userId: string, currentCount: number): Promise<void> {
  const next = currentCount + 1;
  // Progressive lockout: 5 min, 15 min, 45 min, ... capped at 6 hours.
  const lockSeconds =
    next >= LOCKOUT_THRESHOLD ? Math.min(6 * 3600, 300 * Math.pow(3, next - LOCKOUT_THRESHOLD)) : 0;
  await env.DB.prepare(
    `UPDATE users SET failed_login_count = ?1, locked_until = ?2, updated_at = ?3 WHERE id = ?4`,
  )
    .bind(next, lockSeconds ? isoPlusSeconds(lockSeconds) : null, nowIso(), userId)
    .run();
}

// ---------------------------------------------------------------------------
//  Logout
// ---------------------------------------------------------------------------

export async function handleLogout(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const raw = readCookie(request, SESSION_COOKIE);
  // Stateless (degraded-mode) sessions have no DB row to revoke; their short
  // TTL is the bound on replay. Always clear the cookie so logout succeeds
  // even when D1 writes are unavailable.
  if (raw && !isStatelessSession(raw)) {
    const tokenHash = await sha256Hex(raw);
    await safeWrite(() =>
      env.DB.prepare(
        `UPDATE sessions SET revoked_at = ?1 WHERE token_hash = ?2 AND revoked_at IS NULL`,
      )
        .bind(nowIso(), tokenHash)
        .run(),
    );
  }
  return json({ ok: true }, { headers: { 'Set-Cookie': clearSessionCookie() } });
}

// ---------------------------------------------------------------------------
//  Password reset
// ---------------------------------------------------------------------------

export async function handleRequestReset(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const ip = clientIp(request);
  const rl = await rateLimit(env.KV, `reset:${ip}`, 5, 3600);
  if (!rl.ok) return fail('请求过于频繁，请稍后再试', 429);

  const body = await readJson<{ email?: unknown }>(request);
  const email = normaliseEmail(body?.email);
  if (!email) return json({ ok: true, message: GENERIC_RESET_MESSAGE }, { status: 202 });

  const user = await env.DB.prepare(`SELECT id FROM users WHERE email = ?1 LIMIT 1`)
    .bind(email)
    .first<{ id: string }>();

  if (user) {
    await issueAuthToken(env, user.id, email, 'password_reset', request);
    await audit(env, user.id, 'password_reset_requested', request);
  }

  return json({ ok: true, message: GENERIC_RESET_MESSAGE }, { status: 202 });
}

const GENERIC_RESET_MESSAGE = '如果该邮箱已注册，我们已经发送了重置密码的邮件。';

export async function handleResetPassword(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const ip = clientIp(request);
  const rl = await rateLimit(env.KV, `resetpw:${ip}`, 10, 900);
  if (!rl.ok) return fail('请求过于频繁，请稍后再试', 429);

  const body = await readJson<{ token?: unknown; password?: unknown }>(request);
  const raw = typeof body?.token === 'string' ? body.token : '';
  const password = validatePassword(body?.password);
  if (raw.length < 16 || raw.length > 128) return fail('重置链接无效或已过期', 400);
  if (!password) return fail('密码长度需在 10 到 256 个字符之间', 400);

  const tokenHash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT id, user_id, expires_at, consumed_at
       FROM auth_tokens WHERE token_hash = ?1 AND purpose = 'password_reset' LIMIT 1`,
  )
    .bind(tokenHash)
    .first<{ id: string; user_id: string; expires_at: string; consumed_at: string | null }>();

  if (!row || row.consumed_at || new Date(row.expires_at).getTime() <= Date.now()) {
    return fail('重置链接无效或已过期', 400);
  }

  const now = nowIso();
  const hash = await hashPasswordRemote(env, password);
  let results: D1Result[];
  try {
    results = await env.DB.batch([
    env.DB.prepare(`UPDATE auth_tokens SET consumed_at = ?1 WHERE id = ?2 AND consumed_at IS NULL`)
      .bind(now, row.id),
    env.DB.prepare(
      `UPDATE users SET password_hash = ?1, password_updated_at = ?2,
                        failed_login_count = 0, locked_until = NULL, updated_at = ?2
        WHERE id = ?3`,
    ).bind(hash, now, row.user_id),
    ]);
  } catch (err) {
    console.error('password reset write failed', err);
    return fail('数据库暂时不可写，请稍后再试', 503);
  }

  if (!results[0].meta.changes) return fail('重置链接无效或已过期', 400);

  // A password change must invalidate every existing session.
  await safeWrite(() => revokeAllSessions(env, row.user_id));
  await audit(env, row.user_id, 'password_reset_completed', request);

  return json({ ok: true, message: '密码已重置，请使用新密码登录。' });
}

// ---------------------------------------------------------------------------
//  Resend verification
// ---------------------------------------------------------------------------

export async function handleResendVerification(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const ip = clientIp(request);
  const rl = await rateLimit(env.KV, `resend:${ip}`, 3, 3600);
  if (!rl.ok) return fail('发送过于频繁，请一小时后再试', 429);

  const body = await readJson<{ email?: unknown }>(request);
  const email = normaliseEmail(body?.email);
  if (!email) return registerResponse(env);

  const user = await env.DB.prepare(
    `SELECT id, email_verified_at FROM users WHERE email = ?1 LIMIT 1`,
  )
    .bind(email)
    .first<{ id: string; email_verified_at: string | null }>();

  if (user && !user.email_verified_at) {
    await issueAuthToken(env, user.id, email, 'verify_email', request);
  }

  return registerResponse(env);
}

// ---------------------------------------------------------------------------
//  Session introspection
// ---------------------------------------------------------------------------

export async function handleMe(request: Request, env: Env): Promise<Response> {
  const user = await getSession(request, env);
  if (!user) return json({ authenticated: false }, { status: 200 });
  // role and beta status come from beta.ts; importing it here would be a cycle
  // (beta.ts needs getSession), so the caller composes the profile.
  return json({
    authenticated: true,
    user: { id: user.id, email: user.email, emailVerifiedAt: user.emailVerifiedAt },
  });
}

// ---------------------------------------------------------------------------
//  MQTT tenant provisioning helper (used by the vehicle API)
// ---------------------------------------------------------------------------

/**
 * Generates the credentials a module needs to talk to our broker.
 * The plaintext password is returned once to the caller and stored encrypted.
 */
export async function mintMqttTenant(
  env: Env,
  vehicleId: string,
): Promise<{ tenantId: string; topicPrefix: string; password: string; enc: string }> {
  const tenantId = 'veh' + toB64Url(randomBytes(12)).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
  const password = toB64Url(randomBytes(24));
  const topicPrefix = `ovmsmate/${tenantId}/`;
  const enc = await encryptSecret(password, env.DATA_KEY, `mqtt:${vehicleId}`);
  return { tenantId, topicPrefix, password, enc };
}
