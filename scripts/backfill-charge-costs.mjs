#!/usr/bin/env node
/**
 * One-off (and safely re-runnable) backfill of `charges.cost` and
 * `charges.cost_breakdown`.
 *
 * Why this exists: the tariff calculation was fixed long after the historical
 * sessions were imported, so their `cost` column stayed NULL (and rows closed
 * before breakdowns were persisted have a stale total with no split). The read
 * APIs cover that with `enrichChargeCosts()` (compute on read, no write
 * needed), which keeps the UI correct even when the D1 Free daily write quota
 * is exhausted. Once quota is available, this script persists the same numbers
 * so direct DB queries/exports see them too.
 *
 * It deliberately does NOT reimplement the tariff logic: it asks the deployed
 * `/api/v1/vehicles/:id/charges` endpoint, which uses the exact same
 * `worker/cost.ts` code as the ingest path. One source of truth, no drift.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... node scripts/backfill-charge-costs.mjs --dry-run
 *   CLOUDFLARE_API_TOKEN=... node scripts/backfill-charge-costs.mjs
 *
 * Token: $OVMSMATE_TOKEN or ~/.workbuddy/skills/ovmsmate/.token
 * Vehicle: $OVMSMATE_VEHICLE or the first vehicle on the account.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.env.OVMSMATE_BASE || 'https://ovmsmate.com').replace(/\/+$/, '');
const UUID = /^[0-9a-f-]{36}$/i;
const DRY = process.argv.includes('--dry-run');

function token() {
  if (process.env.OVMSMATE_TOKEN) return process.env.OVMSMATE_TOKEN.trim();
  return readFileSync(join(homedir(), '.workbuddy', 'skills', 'ovmsmate', '.token'), 'utf8').trim();
}

async function get(path, tok) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function main() {
  const tok = token();
  let vehicleId = process.env.OVMSMATE_VEHICLE;
  if (!vehicleId) {
    const vs = await get('/api/v1/vehicles', tok);
    if (!vs.vehicles?.length) throw new Error('no vehicles');
    vehicleId = vs.vehicles[0].id;
  }
  if (!UUID.test(vehicleId)) throw new Error('bad vehicle id');

  const rows = [];
  const PAGE = 200;
  for (let offset = 0; ; offset += PAGE) {
    const page = await get(`/api/v1/vehicles/${vehicleId}/charges?limit=${PAGE}&offset=${offset}`, tok);
    rows.push(...page.charges);
    if (page.charges.length < PAGE) break;
  }

  const updates = [];
  let skipped = 0;
  for (const c of rows) {
    if (
      !c.cost_computed_on_read ||
      typeof c.cost !== 'number' ||
      !Number.isFinite(c.cost) ||
      !Array.isArray(c.cost_breakdown) ||
      c.cost_breakdown.length === 0
    ) {
      skipped += 1;
      continue;
    }
    if (!UUID.test(String(c.id))) throw new Error(`bad charge id ${c.id}`);
    const currency = String(c.currency || 'CNY').replace(/'/g, "''");
    const loc = c.tariff_location_id && UUID.test(String(c.tariff_location_id))
      ? `, tariff_location_id='${c.tariff_location_id}'`
      : '';
    const breakdown = JSON.stringify(c.cost_breakdown).replace(/'/g, "''");
    updates.push(
      `UPDATE charges SET cost=${c.cost.toFixed(4)}, currency='${currency}'${loc}, ` +
        `cost_breakdown='${breakdown}' WHERE id='${c.id}';`,
    );
  }

  console.log(`sessions=${rows.length} to_update=${updates.length} skipped=${skipped} ` +
    `total_cost=${rows.reduce((s, c) => s + (c.cost ?? 0), 0).toFixed(2)}`);
  if (!updates.length) return;
  if (DRY) {
    console.log(updates.slice(0, 5).join('\n'));
    console.log('(dry run, nothing written)');
    return;
  }

  const out = join('/tmp', `ovmsmate-backfill-${Date.now()}.sql`);
  writeFileSync(out, updates.join('\n') + '\n');
  console.log(`sql: ${out} (${updates.length} statements)`);
  const res = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', 'ovmsmate', '--remote', `--file=${out}`],
    { encoding: 'utf8', stdio: 'pipe', maxBuffer: 20 * 1024 * 1024 },
  );
  console.log(res.trim().split('\n').slice(-8).join('\n'));
}

main().catch((err) => { console.error(`backfill failed: ${err.message}`); process.exit(1); });
