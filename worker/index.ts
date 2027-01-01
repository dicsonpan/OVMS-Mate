/**
 * Worker entry point: routing, security headers, and the scheduled retention
 * job. Static assets (the Vite build) are served by the same Worker through
 * the ASSETS binding, so the SPA and the API share one origin.
 */

import {
  handleLogin,
  handleLogout,
  handleMe,
  handleRegister,
  handleRequestReset,
  handleResendVerification,
  handleResetPassword,
  handleVerify,
  requireVerifiedSession,
  emailAvailable,
} from './auth';
import {
  handleAdminBetaDecision,
  handleAdminBetaList,
  handleAdminUsers,
  handleAdminVerifyLink,
  handleBetaApply,
  handleBetaStatus,
  handleSession,
} from './beta';
import {
  handleChargePoints,
  handleCharges,
  handleDrivePoints,
  handleDrives,
  handleHistory,
  handleLatest,
  handleLocation,
  handleLocations,
  handleRevealCredentials,
  handleRotateCredentials,
  handleVehicle,
  handleVehicles,
} from './api';
import { handleBridgeJobAck, handleBridgeJobs, handleIngest } from './ingest';
import { handleMapProxy } from './map-proxy';
import { handleToken, handleTokens } from './tokens';
import { handleV1 } from './api-v1';
import { VehicleState } from './vehicle-state';
import { PasswordHasher } from './hasher';
import { fail, json, resolveIterations } from './lib';
import type { Env } from './types';

export { VehicleState, PasswordHasher };

const JSON_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Tencent Location Service key proxy. Not under /api/ because the SDK
    // builds its own paths under the serviceHost prefix; it is authenticated
    // and origin-locked inside the handler.
    if (path.startsWith('/_TMapService')) {
      return handleMapProxy(request, env);
    }

    if (!path.startsWith('/api/')) {
      // Everything else is the SPA; the assets binding handles 404 -> index.
      return env.ASSETS.fetch(request);
    }

    try {
      return await route(request, env, path);
    } catch (err) {
      // Never leak internals to the client; log for the dashboard instead.
      console.error('unhandled error', err, path);
      return fail('服务器内部错误', 500);
    }
  },

  /**
   * Retention: raw samples are only useful for a couple of weeks, the minute
   * aggregates are what the charts read. Runs daily.
   */
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const days = Math.max(1, parseInt(env.RAW_RETENTION_DAYS || '14', 10) || 14);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    const cutoffMs = Date.now() - days * 86400_000;

    // Minute aggregates are kept for `AGG_RETENTION_DAYS` (ten years by
    // default). This used to be a hard-coded 730 days with no way to change it
    // short of a deploy.
    const aggDays = Math.max(1, parseInt(env.AGG_RETENTION_DAYS || '3650', 10) || 3650);
    const aggCutoffMs = Date.now() - aggDays * 86400_000;

    await env.DB.batch([
      env.DB.prepare(`DELETE FROM telemetry_samples WHERE day < ?1`).bind(cutoff),
      env.DB.prepare(`DELETE FROM auth_tokens WHERE expires_at < ?1`)
        .bind(new Date(Date.now() - 7 * 86400_000).toISOString()),
      env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1`)
        .bind(new Date(Date.now() - 30 * 86400_000).toISOString()),
      env.DB.prepare(`DELETE FROM mqtt_jobs WHERE completed_at IS NOT NULL AND completed_at < ?1`)
        .bind(new Date(Date.now() - 30 * 86400_000).toISOString()),
      env.DB.prepare(`DELETE FROM audit_logs WHERE created_at < ?1`).bind(
        new Date(Date.now() - 180 * 86400_000).toISOString(),
      ),
    ]);

    // `telemetry_1m` is keyed `(vehicle_id, bucket_ms)`, so a bare
    // `WHERE bucket_ms < ?` cannot use the primary key and scans the whole
    // table. At a ten-year retention that is millions of rows read every day
    // against a 5M/day Free-plan ceiling -- for a delete that normally matches
    // nothing at all. Deleting per vehicle turns it into a primary-key range
    // scan that only touches the rows actually being dropped.
    let dropped1m = 0;
    const vehicles = await env.DB.prepare(`SELECT id FROM vehicles`).all<{ id: string }>();
    for (const v of vehicles.results) {
      const res = await env.DB.prepare(
        `DELETE FROM telemetry_1m WHERE vehicle_id = ?1 AND bucket_ms < ?2`,
      )
        .bind(v.id, aggCutoffMs)
        .run();
      dropped1m += res.meta?.changes ?? 0;
    }

    console.log('retention sweep done', { cutoff, cutoffMs, aggDays, aggCutoffMs, dropped1m });
  },
};

async function route(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;

  // --- health -------------------------------------------------------------
  if (path === '/api/health') {
    // Report the configured value honestly. A missing/invalid var is a
    // deployment bug, not a reason to quietly claim the 600k default.
    let passwordIterations: number | null = null;
    try {
      passwordIterations = resolveIterations(env.PASSWORD_ITERATIONS);
    } catch (err) {
      console.error('PASSWORD_ITERATIONS misconfigured', err);
    }
    return json({
      ok: true,
      service: 'ovmsmate',
      env: env.ENVIRONMENT,
      passwordIterations,
      passwordKdf: 'durable-object',
      // On the Free plan mail only reaches addresses verified in the account,
      // so registration cannot complete by email. The SPA shows a banner and
      // steers people to the administrator-issued verification link.
      emailAvailable: await emailAvailable(env),
      betaOpen: true,
    });
  }

  // --- auth ---------------------------------------------------------------
  if (path === '/api/auth/register') return handleRegister(request, env);
  if (path === '/api/auth/verify') return handleVerify(request, env);
  if (path === '/api/auth/login') return handleLogin(request, env);
  if (path === '/api/auth/logout') return handleLogout(request, env);
  if (path === '/api/auth/resend-verification') return handleResendVerification(request, env);
  if (path === '/api/auth/password-reset/request') return handleRequestReset(request, env);
  if (path === '/api/auth/password-reset') return handleResetPassword(request, env);
  if (path === '/api/auth/me') return handleMe(request, env);
  if (path === '/api/session') return handleSession(request, env);

  // --- closed beta --------------------------------------------------------
  if (path === '/api/beta/apply') return handleBetaApply(request, env);
  if (path === '/api/beta/status') return handleBetaStatus(request, env);

  if (path === '/api/admin/beta/applications') return handleAdminBetaList(request, env);
  if (path === '/api/admin/users') return handleAdminUsers(request, env);

  const betaDecision = /^\/api\/admin\/beta\/applications\/([0-9a-f-]{36})\/decision$/i.exec(path);
  if (betaDecision) return handleAdminBetaDecision(request, env, betaDecision[1]);

  const verifyLink = /^\/api\/admin\/users\/([0-9a-f-]{36})\/verify-link$/i.exec(path);
  if (verifyLink) return handleAdminVerifyLink(request, env, verifyLink[1]);

  // --- bridge -------------------------------------------------------------
  if (path === '/api/ingest') return handleIngest(request, env);
  if (path === '/api/bridge/jobs') return handleBridgeJobs(request, env);
  if (path === '/api/bridge/jobs/ack') return handleBridgeJobAck(request, env);

  // --- agent API (Bearer token, read-only) --------------------------------
  if (path.startsWith('/api/v1')) return handleV1(request, env, path);

  // --- account-level resources -------------------------------------------
  if (path === '/api/vehicles') return handleVehicles(request, env);
  if (path === '/api/locations') return handleLocations(request, env);
  if (path === '/api/tokens') return handleTokens(request, env);
  const tokenMatch = /^\/api\/tokens\/([0-9a-f-]{36})$/i.exec(path);
  if (tokenMatch) return handleToken(request, env, tokenMatch[1]);

  const locMatch = /^\/api\/locations\/([0-9a-f-]{36})$/i.exec(path);
  if (locMatch) return handleLocation(request, env, locMatch[1]);

  // --- vehicle-scoped resources ------------------------------------------
  const vm = /^\/api\/vehicles\/([0-9a-f-]{36})(?:\/(.*))?$/i.exec(path);
  if (vm) {
    const vehicleId = vm[1];
    const rest = vm[2] ?? '';

    if (rest === '') return handleVehicle(request, env, vehicleId);
    if (rest === 'latest') return handleLatest(request, env, vehicleId);
    if (rest === 'history') return handleHistory(request, env, vehicleId);
    if (rest === 'drives') return handleDrives(request, env, vehicleId);
    if (rest === 'charges') return handleCharges(request, env, vehicleId);
    if (rest === 'credentials/rotate') return handleRotateCredentials(request, env, vehicleId);
    if (rest === 'credentials/reveal') return handleRevealCredentials(request, env, vehicleId);
    if (rest === 'stream') return handleStream(request, env, vehicleId);

    const dp = /^drives\/([0-9a-f-]{36})\/points$/i.exec(rest);
    if (dp) return handleDrivePoints(request, env, vehicleId, dp[1]);

    const cp = /^charges\/([0-9a-f-]{36})\/points$/i.exec(rest);
    if (cp) return handleChargePoints(request, env, vehicleId, cp[1]);
  }

  // Reject unknown API paths with JSON rather than falling through to the SPA.
  if (JSON_METHODS.has(method)) return fail('not found', 404);
  return fail('not found', 404);
}

/**
 * WebSocket upgrade for live telemetry.
 *
 * Authentication happens here (session cookie + ownership), then the raw
 * upgrade request is forwarded to the vehicle's Durable Object. The DO never
 * sees an unauthenticated socket.
 */
async function handleStream(request: Request, env: Env, vehicleId: string): Promise<Response> {
  if (request.headers.get('Upgrade') !== 'websocket') return fail('expected websocket', 426);

  const auth = await requireVerifiedSession(request, env);
  if ('response' in auth) return auth.response;

  const owned = await env.DB.prepare(
    `SELECT id FROM vehicles WHERE id = ?1 AND user_id = ?2 LIMIT 1`,
  )
    .bind(vehicleId, auth.user.id)
    .first<{ id: string }>();
  if (!owned) return fail('车辆不存在', 404);

  const stub = env.VEHICLE_STATE.get(env.VEHICLE_STATE.idFromName(vehicleId));
  return stub.fetch('https://do/stream', {
    headers: { Upgrade: 'websocket', Connection: 'Upgrade' },
  });
}
