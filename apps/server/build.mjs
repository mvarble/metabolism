// Bundles the server and the datasets CLI (workspace TS included) into dist/.
// Native/optional modules stay external and are installed in the image.
import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: ['@node-rs/argon2', 'pg-native', '@testcontainers/*'],
  // ESM bundles still meet CommonJS deps that call require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
  outExtension: { '.js': '.mjs' },
};
await build({ ...common, entryPoints: { server: 'src/main.ts' }, outdir: 'dist' });
await build({ ...common, entryPoints: { datasets: '../../datasets/cli/src/cli.ts' }, outdir: 'dist' });
await build({ ...common, entryPoints: { migrate: '../../packages/db/src/cli.ts' }, outdir: 'dist' });
