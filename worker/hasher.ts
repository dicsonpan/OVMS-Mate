/**
 * PasswordHasher -- one Durable Object owning every password KDF operation.
 *
 * Workers Free caps an HTTP invocation at 10 ms of CPU, while a 100,000-
 * iteration PBKDF2-SHA256 hash (the platform ceiling) already costs ~8 ms --
 * leaving almost nothing for the rest of the request. Durable Objects get 30 s
 * of CPU per request, and the time the outer Worker spends waiting on the DO
 * is network I/O, which does not count against its own CPU budget.
 * Cloudflare's guidance for "exceeded CPU time limit" is exactly this:
 * offload expensive computation to a Durable Object.
 *
 * A single instance is enough: logins are rare, and serialising them also
 * bounds how much CPU a credential-stuffing run can consume. The DO reads the
 * pepper and iteration count from its own env, so PASSWORD_PEPPER never leaves
 * the runtime.
 */

import { DurableObject } from 'cloudflare:workers';
import { fail, hashPassword, json, readJson, resolveIterations, verifyPassword } from './lib';
import type { Env } from './types';

/** Stable name for `idFromName` -- one global hasher for the whole account. */
export const PASSWORD_HASHER_NAME = 'password-hasher';

interface HashRequest {
  password?: unknown;
  stored?: unknown;
}

export class PasswordHasher extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return fail('method not allowed', 405);

    const body = await readJson<HashRequest>(request);
    if (!body || typeof body.password !== 'string' || body.password.length > 256) {
      return fail('invalid request body', 400);
    }

    const pepper = this.env.PASSWORD_PEPPER;
    if (!pepper) return fail('PASSWORD_PEPPER is not configured', 500);

    const path = new URL(request.url).pathname;

    if (path === '/hash') {
      try {
        const iterations = resolveIterations(this.env.PASSWORD_ITERATIONS);
        const hash = await hashPassword(body.password, pepper, iterations);
        return json({ hash, iterations });
      } catch (err) {
        console.error('password hashing failed', err);
        return fail('password hashing unavailable', 503);
      }
    }

    if (path === '/verify') {
      if (typeof body.stored !== 'string') return fail('invalid request body', 400);
      try {
        return json({ ok: await verifyPassword(body.password, body.stored, pepper) });
      } catch (err) {
        console.error('password verification failed', err);
        // Distinguish "wrong password" from "the KDF could not run" so the
        // caller can answer 401 vs 503 instead of a generic 500.
        return json({ ok: false, kdfError: true });
      }
    }

    return fail('not found', 404);
  }
}
