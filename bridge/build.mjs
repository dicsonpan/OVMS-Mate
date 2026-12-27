// Bundles the bridge into a single dependency-free file so the broker host
// only needs a Node runtime, not an npm install.
//
// Output is CJS on purpose: the `mqtt` package reaches for node built-ins via
// dynamic require(), which an ESM bundle cannot satisfy.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/bridge.cjs',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  banner: { js: '// OVMS Mate bridge -- generated bundle, edit src/ instead.' },
});
console.log('bundled -> dist/bridge.cjs');
