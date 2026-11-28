// 上游原件完整性校验：确认 upstream/ 与源仓库 commit 逐字节一致
// 用法：node build/verify-upstream.mjs
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// 源仓库：https://github.com/Zhou1019-1/sound-effect-ADD-A-VALVE
// commit：5eceda34cfd3da71b8fdd8bc59281892ec1ec902（Initial release: ADD A VALVE v0.1.0）
const EXPECTED = {
  'upstream/src/dsp/ValveParameters.h':  'f5a6000a576222c1',
  'upstream/src/dsp/ValveProcessor.h':   'a0d5867398f7549a',
  'upstream/src/dsp/ValveProcessor.cpp': 'b23b84409b0013a2',
  'upstream/src/audio/Metering.h':       '325a73008f7d258b',
  'upstream/src/audio/Metering.cpp':     '00cccf0cc06f24a7',
};

let failed = 0;
for (const [rel, prefix] of Object.entries(EXPECTED)) {
  const path = join(root, rel);
  if (!existsSync(path)) {
    console.error(`❌ 缺失 ${rel}`);
    failed++;
    continue;
  }
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
  const ok = hash.startsWith(prefix);
  console.log(`${ok ? '✅' : '❌'} ${rel}  ${hash.slice(0, 16)}`);
  if (!ok) failed++;
}

console.log(failed === 0
  ? '\n上游 5 个文件全部与源仓库逐字节一致（核心逻辑未被修改）。'
  : `\n有 ${failed} 个文件与源不一致，请检查是否被误改。`);
process.exit(failed === 0 ? 0 : 1);
