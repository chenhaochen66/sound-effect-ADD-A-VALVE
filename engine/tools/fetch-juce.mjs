// 可选脚本：不想把 JUCE 提交进仓库时，用它按官方 tag 拉取。
// 用法：node tools/fetch-juce.mjs
// 说明：本库的构建**不需要**网络——third_party/juce-8.0.8 默认随仓库提交，
//       并带 sha256 清单（node build/verify-third-party.mjs 可校验）。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'third_party', 'juce-8.0.8');
const TAG = '8.0.8';

if (existsSync(join(dest, 'modules'))) {
  console.log('[fetch-juce] 已存在 third_party/juce-8.0.8，跳过');
  process.exit(0);
}
mkdirSync(join(root, 'third_party'), { recursive: true });
console.log('[fetch-juce] 拉取 JUCE', TAG, '（仅 modules 子集，--depth 1）');
execFileSync('git', [
  '-c', 'http.proxy=',
  'clone', '--depth', '1', '--branch', TAG, '--filter=blob:none', '--sparse',
  'https://github.com/juce-framework/JUCE.git', dest,
], { stdio: 'inherit' });
execFileSync('git', ['-C', dest, '-c', 'http.proxy=', 'sparse-checkout', 'set', 'modules'],
  { stdio: 'inherit' });
console.log('[fetch-juce] 完成。注意：克隆的是整个 tag 的 modules 目录，按需删掉用不到的模块。');
