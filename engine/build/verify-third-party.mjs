// ============================================================================
//  build/verify-third-party.mjs
//  L1 层完整性校验：third_party/juce-8.0.8/** 必须与 JUCE tag 8.0.8 逐字节一致。
//  用法：node build/verify-third-party.mjs
//  清单：third_party/juce-8.0.8.sha256（vendoring 时记录）
// ============================================================================
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = join(root, 'third_party', 'juce-8.0.8');
const manifestPath = join(root, 'third_party', 'juce-8.0.8.sha256');

if (!existsSync(manifestPath)) {
  console.error('❌ 缺少清单 third_party/juce-8.0.8.sha256');
  process.exit(1);
}

const entries = readFileSync(manifestPath, 'utf8')
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => {
    const m = l.match(/^([0-9a-f]{64})\s{2}(.+)$/);
    return m ? { hash: m[1], rel: m[2] } : null;
  })
  .filter(Boolean);

let failed = 0;
for (const { hash, rel } of entries) {
  const path = join(base, rel);
  if (!existsSync(path)) {
    console.error(`❌ 缺失 ${rel}`);
    failed++;
    continue;
  }
  const got = createHash('sha256').update(readFileSync(path)).digest('hex');
  const ok = got === hash;
  if (!ok) {
    console.error(`❌ 被改动 ${rel}\n   期望 ${hash}\n   实际 ${got}`);
    failed++;
  }
}

console.log(failed === 0
  ? `\nL1 层 ${entries.length} 个 JUCE 8.0.8 文件全部逐字节一致。`
  : `\n有 ${failed} / ${entries.length} 个文件与 vendoring 记录不一致。`);
process.exit(failed === 0 ? 0 : 1);
