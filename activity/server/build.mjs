// Bundles the server into dist/index.js. @hod1/shared is TypeScript source, so it is
// inlined; real third-party dependencies stay external and are installed by npm.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: true,
  external: ['express', 'ws'],
  logLevel: 'info',
});
