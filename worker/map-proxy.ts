/**
 * Tencent Location Service key proxy.
 *
 * The browser SDK must never carry the key: a key in a public bundle is a key
 * anyone can lift and spend. Tencent's own answer is a `serviceHost` proxy --
 * the front end sets `window._TMapSecurityConfig.serviceHost` to this path, the
 * SDK sends its key-carrying requests here without a key, and this handler
 * appends `TMAP_KEY` before forwarding. Nothing but the key changes; the
 * response is passed through untouched.
 *
 * Only the four upstream endpoints the SDK actually uses are reachable, and
 * only with a signed-in session, so this cannot be turned into an open relay
 * that spends the map quota for anyone who finds the URL.
 *
 * The key lives in a Worker secret (`wrangler secret put TMAP_KEY`), never in
 * `wrangler.toml` and never in the front-end bundle.
 */

import { getSession } from './auth';
import { fail, json } from './lib';
import type { Env } from './types';

const PREFIX = '/_TMapService';

interface Upstream {
  /** Path prefix on our origin. Longest first when matching. */
  prefix: string;
  /** Upstream origin plus the path the prefix maps onto. */
  target: string;
  /** Query parameter the key is appended as. */
  keyParam: 'key' | 'apikey';
  /** Query parameters the upstream requires and the client must not set. */
  fixed?: Record<string, string>;
}

/**
 * Mirrors the location blocks in Tencent's proxy documentation. Order matters:
 * the more specific prefixes must win over the bare root.
 */
const UPSTREAMS: Upstream[] = [
  {
    prefix: `${PREFIX}/checkKey`,
    target: 'https://apikey.map.qq.com/mkey/index.php/mkey/check',
    keyParam: 'key',
  },
  { prefix: `${PREFIX}/oversea`, target: 'https://overseactrl.map.qq.com', keyParam: 'apikey' },
  { prefix: `${PREFIX}/service`, target: 'https://apis.map.qq.com/ws', keyParam: 'key' },
  {
    prefix: PREFIX,
    target: 'https://pr.map.qq.com/pingd',
    keyParam: 'key',
    fixed: { appid: 'jsapi_v3' },
  },
];

/** Query parameters a client must never be able to set or override. */
const RESERVED_PARAMS = ['key', 'apikey'];

/**
 * Headers worth forwarding upstream.
 *
 * The Referer is not optional: Tencent validates a key's domain whitelist from
 * it, and the Worker has no Referer of its own. Without forwarding it every
 * call is rejected with status 110 ("来源域名未被授权"), even though the browser
 * that made the request is on an authorised domain. It is the page's own
 * Referer being forwarded, which is exactly what a direct browser call would
 * have sent.
 */
function forwardHeaders(request: Request): Headers {
  const headers = new Headers();
  headers.set('Accept', request.headers.get('Accept') ?? '*/*');
  const referer = request.headers.get('Referer');
  if (referer) headers.set('Referer', referer);
  const origin = request.headers.get('Origin');
  if (origin) headers.set('Origin', origin);
  return headers;
}

export async function handleMapProxy(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return fail('method not allowed', 405);
  }

  // Probe for the SPA. It answers two questions before any SDK is loaded: is a
  // key configured (so a missing secret shows an explanation, not a blank
  // map), and where is the viewer (so the front end can pick a map engine).
  // `request.cf.country` comes from Cloudflare's edge, which costs no third
  // party lookup and needs no permission prompt.
  if (path === `${PREFIX}/status`) {
    const session = await getSession(request, env);
    if (!session) return fail('authentication required', 401);
    const cf = (request as Request & { cf?: { country?: string } }).cf;
    return json({
      ok: true,
      configured: Boolean(env.TMAP_KEY),
      country: cf?.country ?? null,
    });
  }

  if (!env.TMAP_KEY) return json({ ok: false, error: 'TMAP_KEY is not configured' }, { status: 503 });

  const session = await getSession(request, env);
  if (!session) return fail('authentication required', 401);

  const upstream = UPSTREAMS.find(
    (u) => path === u.prefix || (u.prefix !== PREFIX && path.startsWith(`${u.prefix}/`)),
  );
  // The bare root only serves its own exact path: anything else under the
  // prefix would be an arbitrary path appended to an upstream origin.
  if (!upstream) return fail('not found', 404);

  const rest = path.slice(upstream.prefix.length);
  const target = new URL(upstream.target + (rest === '/' ? '' : rest));

  for (const [name, value] of url.searchParams) {
    if (RESERVED_PARAMS.includes(name)) continue;
    target.searchParams.append(name, value);
  }
  for (const [name, value] of Object.entries(upstream.fixed ?? {})) {
    target.searchParams.set(name, value);
  }
  target.searchParams.set(upstream.keyParam, env.TMAP_KEY);

  const upstreamResponse = await fetch(target.toString(), {
    method: request.method,
    headers: forwardHeaders(request),
  });

  const headers = new Headers(upstreamResponse.headers);
  headers.delete('set-cookie');
  headers.set('Cache-Control', 'no-store');
  return new Response(upstreamResponse.body, { status: upstreamResponse.status, headers });
}
