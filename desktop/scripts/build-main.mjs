import { build } from 'esbuild';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const pkg = require(path.join(root, 'package.json'));

// 本脚本只被 build / dist:* 调用，产物一律按生产构建：压缩且不带 sourcemap。
// 以前看 NODE_ENV，但 CI 和本地 build 都没人设它，导致发出去的主进程一直没压缩。
// 开发 watch 走 scripts/dev.mjs 里独立的 esbuild 配置，不受这里影响。
const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: false,
  minify: true,
  external: ['electron'],
  logLevel: 'info',
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
};

fs.mkdirSync(path.join(root, 'dist/main'), { recursive: true });

await build({
  ...common,
  entryPoints: [path.join(root, 'src/main/index.ts')],
  outfile: path.join(root, 'dist/main/index.cjs'),
});

await build({
  ...common,
  entryPoints: [path.join(root, 'src/preload/index.ts')],
  outfile: path.join(root, 'dist/preload/index.cjs'),
});

console.log('main + preload built');
