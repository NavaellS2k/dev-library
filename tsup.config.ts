import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  bundle: true,
  splitting: true,
  clean: true,
  minify: true,
  treeshake: true,
  sourcemap: false,
  dts: false,
  // Kept external so the hot paths (hook / devlib_resolve) never pay to parse them.
  // They are reached only through await import() in cold paths.
  external: ['zod', 'yaml', 'smol-toml'],
  banner: { js: '#!/usr/bin/env node' },
});
