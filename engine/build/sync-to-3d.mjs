// 把引擎产物同步到 3D 预览页，供网页直接用（不复制上游源码）
// 用法：node build/sync-to-3d.mjs [目标目录]
import { copyFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] || 'D:/ADD-A-VALVE-3D/web/engine';

mkdirSync(target, { recursive: true });

const files = [
  ['dist/addavalve.wasm', 'addavalve.wasm'],
  ['js/addavalve-worklet.js', 'addavalve-worklet.js'],
  ['js/engine.mjs', 'engine.mjs'],
  ['js/internal.mjs', 'internal.mjs'],
  ['js/edit.mjs', 'edit.mjs'],
  ['js/wav.mjs', 'wav.mjs'],
  ['js/wasm-loader.mjs', 'wasm-loader.mjs'],
  ['js/audio.mjs', 'audio.mjs'],
];

for (const [from, to] of files) {
  const src = join(root, from);
  if (!existsSync(src)) {
    console.error('❌ 缺少', from);
    process.exit(1);
  }
  copyFileSync(src, join(target, to));
  console.log(`✅ ${to}  ${(statSync(join(target, to)).size / 1024).toFixed(1)} KB`);
}
console.log('\n已同步到', target);
