#!/usr/bin/env node
/**
 * Shell origin / security gate for the Android and HarmonyOS thin shells.
 *
 * The entire v2 architecture depends on both WebViews loading
 * https://ovmsmate.com as their document origin (same-origin cookie, CSRF,
 * WebSocket). This script fails fast if a release config drifts to a local
 * asset origin or weakens transport security.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const ORIGIN = 'https://ovmsmate.com';
const ALLOWED_NAV = ['ovmsmate.com', 'www.ovmsmate.com', 'api.ovmsmate.com'];

const failures = [];
let checks = 0;

function read(rel) {
  const path = join(ROOT, rel);
  if (!existsSync(path)) {
    failures.push(`missing file: ${rel}`);
    return '';
  }
  return readFileSync(path, 'utf8');
}

function expect(rel, test, description) {
  checks++;
  const content = read(rel);
  if (!content || !test(content)) {
    failures.push(`${rel}: ${description}`);
  }
}

function forbid(rel, pattern, description) {
  checks++;
  const content = read(rel);
  if (pattern.test(content)) {
    failures.push(`${rel}: forbidden ${description}`);
  }
}

function stripComments(src) {
  return src
    .split('\n')
    .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

// 1. Capacitor release config must be locked to the production origin
expect('capacitor.config.ts', s => s.includes(`url: '${ORIGIN}'`), `server.url must be ${ORIGIN}`);
expect('capacitor.config.ts', s => !/CAP_SERVER_URL|process\.env/.test(stripComments(s)), 'no dev env override');
for (const host of ALLOWED_NAV) {
  expect('capacitor.config.ts', s => s.includes(`'${host}'`), `allowNavigation must include ${host}`);
}
forbid('capacitor.config.ts', /cleartext:\s*true|allowMixedContent:\s*true/, 'cleartext / mixed content');

// 2. Generated Android config and manifest (generated config appears after cap:sync)
const generatedConfigRel = 'android/app/src/main/assets/capacitor.config.json';
if (existsSync(join(ROOT, generatedConfigRel))) {
  expect(generatedConfigRel,
    s => JSON.parse(s).server?.url === ORIGIN, `generated server.url must be ${ORIGIN}`);
} else {
  console.log('[shell-gate] note: run `npm run cap:sync` to generate Android config');
}
expect('android/app/src/main/AndroidManifest.xml',
  s => s.includes('android:usesCleartextTraffic="false"'), 'usesCleartextTraffic=false');
forbid('android/app/src/main/AndroidManifest.xml', /usesCleartextTraffic="true"/, 'usesCleartextTraffic=true');

// 3. HarmonyOS ArkWeb shell
expect('harmony/entry/src/main/ets/pages/Index.ets',
  s => s.includes(`APP_ORIGIN: string = '${ORIGIN}'`), `APP_ORIGIN must be ${ORIGIN}`);
expect('harmony/entry/src/main/ets/pages/Index.ets', s => s.includes('.javaScriptAccess(true)'), 'javaScriptAccess(true)');
expect('harmony/entry/src/main/ets/pages/Index.ets', s => s.includes('.domStorageAccess(true)'), 'domStorageAccess(true)');
expect('harmony/entry/src/main/ets/pages/Index.ets', s => s.includes('accessBackward()'), 'onBackPress accessBackward()');
expect('harmony/entry/src/main/module.json5',
  s => s.includes('ohos.permission.INTERNET'), 'ohos.permission.INTERNET');
forbid('harmony/entry/src/main/ets/pages/Index.ets', /MixedMode\.All|http:\/\//, 'mixed content / plain HTTP');

// 4. Global security bans across shell sources
const globalFiles = [
  'capacitor.config.ts',
  'android/app/src/main/AndroidManifest.xml',
  'harmony/entry/src/main/module.json5',
  'harmony/entry/src/main/ets/pages/Index.ets',
];
for (const file of globalFiles) {
  forbid(file, /NSAllowsArbitraryLoads|SameSite=None|Access-Control-Allow-Origin/, 'CORS / ATS relaxation');
}

if (failures.length) {
  console.error(`[shell-gate] FAILED (${failures.length}/${checks} checks):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`[shell-gate] OK (${checks} checks passed; both shells pinned to ${ORIGIN})`);
