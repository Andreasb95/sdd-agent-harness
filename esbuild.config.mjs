import * as esbuild from 'esbuild';
import * as fs from 'node:fs/promises';

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production');
const isTests = process.argv.includes('--tests');

const sharedConfig = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: !isProduction,
  minify: isProduction,
  external: ['vscode'],
  logLevel: 'info',
};

const appTargets = [
  {
    ...sharedConfig,
    entryPoints: ['src/adapters/vscode/extension.ts'],
    outfile: 'dist/extension.js',
  },
  {
    ...sharedConfig,
    entryPoints: ['src/adapters/cli/cli.ts'],
    outfile: 'dist/cli.js',
    banner: { js: '#!/usr/bin/env node' },
  },
];

const testTarget = {
  ...sharedConfig,
  entryPoints: ['tests/harness.test.ts'],
  outfile: 'dist/tests/harness.test.cjs',
};

async function build() {
  if (isTests) {
    await esbuild.build(testTarget);
    console.log('✅ Test bundle complete: dist/tests/harness.test.cjs');
    return;
  }

  if (isWatch) {
    const contexts = await Promise.all(appTargets.map((cfg) => esbuild.context(cfg)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('👀 Watching extension.js and cli.js...');
  } else {
    await Promise.all(appTargets.map((cfg) => esbuild.build(cfg)));
    try {
      await fs.chmod('dist/cli.js', 0o755);
    } catch {}
    console.log('✅ Build complete: dist/extension.js & dist/cli.js');
  }
}

build().catch((err) => {
  console.error('❌ Build failed:', err);
  process.exit(1);
});
