/**
 * Closed-beta access control.
 *
 * Registration is open but an account on its own grants nothing: minting MQTT
 * credentials is gated behind a human review, because those credentials reach
 * a broker that is still served in clear text while the module TLS problem is
 * unsolved (see the README).
 *
 * Two deliberate choices:
 *
 *  * Administrators are identified by `ADMIN_EMAILS` in the Worker
 *    environment, not by a column in the database. A role that lives in the
 *    same table as the data it guards can be escalated into; one that has to
 *    be deployed cannot.
 *
 *  * Approval can hand back a verification link. Cloudflare's mail transport
 *    only reaches addresses already verified in the account on the Free plan,
 *    so the administrator passes the link over by hand instead. Nothing here
 *    depends on mail being available.
 */

import { cleanString, clampInt, fail, hasCsrfHeader, json, nowIso, readJson, uuid } from './lib';
import { audit, getSession, mintAuthToken, requireSession, requireVerifiedSession } from './auth';
import type { Env, SessionUser } from './types';

export type BetaStatus = 'none' | 'pending' | 'approved' | 'rejected';

interface ApplicationRow {
  id: string;
  user_id: string;
  status: Exclude<BetaStatus, 'none'>;
  vehicle_model: string | null;
  ovms_module: string | null;
  contact: string | null;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
//  Authorisation
// ---------------------------------------------------------------------------

export function isAdmin(env: Env, email: string): boolean {
  const allowed = (env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email.trim().toLowerCase());
}

export async function requireAdmin(
  request: Request,
  env: Env,
): Promise<{ user: SessionUser } | { response: Response }> {
  // An administrator acts on other people's accounts, so theirs is the one
  // place where an unverified mailbox must never be enough.
  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth;
  if (!isAdmin(env, auth.user.email)) return { response: fail('需要管理员权限', 403) };
  return { user: auth.user };
}

// ---------------------------------------------------------------------------
//  Status lookup (shared with /api/auth/me and the vehicle gate)
// ---------------------------------------------------------------------------

export async function betaStatusOf(env: Env, userId: string): Promise<BetaStatus> {
  const row = await env.DB.prepare(`SELECT status FROM beta_applications WHERE user_id = ?1 LIMIT 1`)
    .bind(userId)
    .first<{ status: Exclude<BetaStatus, 'none'> }>();
  return row?.status ?? 'none';
}

// ---------------------------------------------------------------------------
//  Applicant endpoints
// ---------------------------------------------------------------------------

/**
 * POST /api/beta/apply
 *
 * One application per account. Re-applying overwrites a pending or rejected
 * one in place, so an applicant who mistyped something does not accumulate a
 * history of half-finished rows for the reviewer to wade through.
 */
export async function handleBetaApply(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireSession(request, env);
  if ('response' in auth) return auth.response;
  const { user } = auth;

  const body = await readJson<{
    vehicleModel?: unknown;
    ovmsModule?: unknown;
    contact?: unknown;
    note?: unknown;
  }>(request);
  if (!body) return fail('invalid request body', 400);

  const vehicleModel = cleanString(body.vehicleModel, 80);
  const ovmsModule = cleanString(body.ovmsModule, 80);
  const contact = cleanString(body.contact, 120);
  const note = body.note === undefined || body.note === null ? null : cleanString(body.note, 500);

  if (!vehicleModel) return fail('请填写车型', 400);
  if (!ovmsModule) return fail('请填写 OVMS 模块型号与固件版本', 400);
  if (!contact) return fail('请填写联系方式', 400);

  const existing = await env.DB.prepare(
    `SELECT id, status FROM beta_applications WHERE user_id = ?1 LIMIT 1`,
  )
    .bind(user.id)
    .first<{ id: string; status: Exclude<BetaStatus, 'none'> }>();

  if (existing?.status === 'approved') {
    return fail('你的内测申请已通过，无需重复申请', 409);
  }

  const now = nowIso();
  if (existing) {
    // Resubmitting clears the previous verdict: the reviewer should judge what
    // is in front of them, not the stale note from the last round.
    await env.DB.prepare(
      `UPDATE beta_applications
          SET status = 'pending', vehicle_model = ?1, ovms_module = ?2, contact = ?3, note = ?4,
              reviewed_by = NULL, reviewed_at = NULL, review_note = NULL, updated_at = ?5
        WHERE id = ?6`,
    )
      .bind(vehicleModel, ovmsModule, contact, note, now, existing.id)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO beta_applications
         (id, user_id, status, vehicle_model, ovms_module, contact, note, created_at, updated_at)
       VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6, ?7, ?7)`,
    )
      .bind(uuid(), user.id, vehicleModel, ovmsModule, contact, note, now)
      .run();
  }

  await audit(env, user.id, 'beta_applied', request, { vehicleModel, ovmsModule });
  return json({ ok: true, status: 'pending' }, { status: existing ? 200 : 201 });
}

/**
 * GET /api/beta/status
 *
 * Returns the applicant's own application. `reviewNote` is included on a
 * rejection so the applicant can see why and fix it.
 */
export async function handleBetaStatus(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return fail('method not allowed', 405);

  const auth = await requireSession(request, env);
  if ('response' in auth) return auth.response;

  const row = await env.DB.prepare(
    `SELECT id, status, vehicle_model, ovms_module, contact, note,
            reviewed_at, review_note, created_at, updated_at
       FROM beta_applications WHERE user_id = ?1 LIMIT 1`,
  )
    .bind(auth.user.id)
    .first<ApplicationRow>();

  if (!row) return json({ status: 'none' as BetaStatus, application: null });
  return json({ status: row.status, application: row });
}

// ---------------------------------------------------------------------------
//  Administrator endpoints
// ---------------------------------------------------------------------------

/**
 * GET /api/admin/beta/applications?status=pending
 */
export async function handleAdminBetaList(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return fail('method not allowed', 405);

  const auth = await requireAdmin(request, env);
  if ('response' in auth) return auth.response;

  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);

  const where = status && ['pending', 'approved', 'rejected'].includes(status) ? 'WHERE a.status = ?1' : '';
  const args: unknown[] = status && where ? [status] : [];

  const rows = await env.DB.prepare(
    `SELECT a.id, a.user_id, a.status, a.vehicle_model, a.ovms_module, a.contact, a.note,
            a.reviewed_by, a.reviewed_at, a.review_note, a.created_at, a.updated_at,
            u.email AS user_email, u.email_verified_at, u.created_at AS user_created_at
       FROM beta_applications a
       JOIN users u ON u.id = a.user_id
       ${where}
      ORDER BY CASE a.status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,
               a.created_at ASC
      LIMIT ?${args.length + 1}`,
  )
    .bind(...args, limit)
    .all();

  return json({ applications: rows.results });
}

/**
 * POST /api/admin/beta/applications/:id/decision
 *
 * Body: { decision: 'approved' | 'rejected', note?: string }
 *
 * When the applicant has not verified their address yet, the response also
 * carries a fresh verification link. Mail is unreliable here, so the reviewer
 * passes it on by hand and the applicant is one click from being able to log
 * in. The link is only returned in this response and never stored in clear
 * text.
 */
export async function handleAdminBetaDecision(
  request: Request,
  env: Env,
  applicationId: string,
): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireAdmin(request, env);
  if ('response' in auth) return auth.response;
  const admin = auth.user;

  if (!/^[0-9a-f-]{36}$/i.test(applicationId)) return fail('申请不存在', 404);

  const body = await readJson<{ decision?: unknown; note?: unknown }>(request);
  const decision = body?.decision === 'approved' || body?.decision === 'rejected' ? body.decision : null;
  if (!decision) return fail('decision 必须是 approved 或 rejected', 400);
  const note = body?.note === undefined || body?.note === null ? null : cleanString(body.note, 500);

  const row = await env.DB.prepare(
    `SELECT a.id, a.user_id, u.email, u.email_verified_at
       FROM beta_applications a
       JOIN users u ON u.id = a.user_id
      WHERE a.id = ?1 LIMIT 1`,
  )
    .bind(applicationId)
    .first<{ id: string; user_id: string; email: string; email_verified_at: string | null }>();

  if (!row) return fail('申请不存在', 404);

  const now = nowIso();
  await env.DB.prepare(
    `UPDATE beta_applications
        SET status = ?1, reviewed_by = ?2, reviewed_at = ?3, review_note = ?4, updated_at = ?3
      WHERE id = ?5`,
  )
    .bind(decision, admin.id, now, note, row.id)
    .run();

  await audit(env, admin.id, `beta_${decision}`, request, {
    applicationId: row.id,
    applicantUserId: row.user_id,
    note,
  });

  // Only mint a link when one is actually needed: a verified applicant can log
  // in immediately, and an extra live token is an extra thing to leak.
  let verifyLink: string | null = null;
  if (decision === 'approved' && !row.email_verified_at) {
    verifyLink = await mintAuthToken(env, row.user_id, 'verify_email', request);
  }

  return json({ ok: true, status: decision, verifyLink, applicantEmail: row.email });
}

/**
 * POST /api/admin/users/:id/verify-link
 *
 * Mints a verification link for an account whose mail never arrived. Same
 * token type the mailed link uses, so the applicant goes through the identical
 * code path afterwards.
 */
export async function handleAdminVerifyLink(
  request: Request,
  env: Env,
  userId: string,
): Promise<Response> {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  if (!hasCsrfHeader(request)) return fail('missing CSRF header', 403);

  const auth = await requireAdmin(request, env);
  if ('response' in auth) return auth.response;

  if (!/^[0-9a-f-]{36}$/i.test(userId)) return fail('用户不存在', 404);

  const row = await env.DB.prepare(`SELECT id, email, email_verified_at FROM users WHERE id = ?1 LIMIT 1`)
    .bind(userId)
    .first<{ id: string; email: string; email_verified_at: string | null }>();
  if (!row) return fail('用户不存在', 404);
  if (row.email_verified_at) return fail('该账号邮箱已验证，无需验证链接', 409);

  const link = await mintAuthToken(env, row.id, 'verify_email', request);
  await audit(env, auth.user.id, 'admin_issued_verify_link', request, { targetUserId: row.id });
  return json({ ok: true, email: row.email, verifyLink: link });
}

/**
 * GET /api/admin/users
 *
 * The review queue only shows people who applied. This is the escape hatch for
 * the other case -- someone who registered, never got the mail, and has not
 * applied yet -- so the administrator can hand them a verification link.
 */
export async function handleAdminUsers(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return fail('method not allowed', 405);

  const auth = await requireAdmin(request, env);
  if ('response' in auth) return auth.response;

  const url = new URL(request.url);
  const limit = clampInt(url.searchParams.get('limit'), 1, 200, 100);

  const rows = await env.DB.prepare(
    `SELECT u.id, u.email, u.email_verified_at, u.status, u.created_at,
            (SELECT COUNT(*) FROM vehicles v WHERE v.user_id = u.id) AS vehicles,
            a.status AS beta_status
       FROM users u
       LEFT JOIN beta_applications a ON a.user_id = u.id
      ORDER BY u.created_at DESC
      LIMIT ?1`,
  )
    .bind(limit)
    .all();

  return json({ users: rows.results });
}

// ---------------------------------------------------------------------------
//  Convenience for the SPA bootstrap
// ---------------------------------------------------------------------------

/**
 * GET /api/session
 *
 * Everything the client needs to decide which screen to render, in one call:
 * who you are, whether you are an administrator, and where your beta
 * application stands. Lives here rather than in auth.ts because it needs both
 * modules and auth.ts must not import this one.
 */
export async function handleSession(request: Request, env: Env): Promise<Response> {
  const user = await getSession(request, env);
  if (!user) return json({ authenticated: false, user: null, role: null, beta: 'none' });

  const profile = await sessionProfile(env, user);
  return json({
    authenticated: true,
    user: { id: user.id, email: user.email, emailVerifiedAt: user.emailVerifiedAt },
    role: profile.role,
    beta: profile.beta,
  });
}

/**
 * Everything the client needs to decide which screen to render, in one call.
 */
export async function sessionProfile(
  env: Env,
  user: SessionUser,
): Promise<{ role: 'admin' | 'user'; beta: BetaStatus }> {
  return {
    role: isAdmin(env, user.email) ? 'admin' : 'user',
    beta: await betaStatusOf(env, user.id),
  };
}
