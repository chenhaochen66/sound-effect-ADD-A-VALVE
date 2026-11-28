// 把上游 verbatim 源码 + 垫片 + C ABI 桥接编译成 wasm（Node 调用，跨平台）
// 用法：node build/build.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const zigCandidates = [
  process.env.ZIG_HOME ? join(process.env.ZIG_HOME, 'zig.exe') : null,
  'D:/ADD-A-VALVE-ENGINE/toolchain/zig/zig.exe',
  'zig',
].filter(Boolean);

let zig = null;
for (const candidate of zigCandidates) {
  try {
    execFileSync(candidate, ['version'], { stdio: 'pipe' });
    zig = candidate;
    break;
  } catch { /* 下一个 */ }
}

if (!zig) {
  console.error('[build] 找不到 zig。设置 ZIG_HOME 或把 zig 放进 PATH。');
  process.exit(1);
}

const version = execFileSync(zig, ['version']).toString().trim();
console.log('[build] zig', version);

mkdirSync(join(root, 'dist'), { recursive: true });

// AAV_OUT 可指定产物名（只写 dist 目录内），用于「先出候选、测过再上线」
const outName = process.env.AAV_OUT || 'addavalve.wasm';
const out = join(root, 'dist', outName);

// 构建 = 上游 L0 原文 + JUCE 8.0.8 L1 原文 + 平台层 L2 容器 + C ABI 胶水
const shimDir = join(root, 'shim', 'juce');
const juceMods = join(root, 'third_party', 'juce-8.0.8', 'modules');

const juceIncludes = [
  '-I', join(juceMods, 'juce_dsp'),
  '-I', join(juceMods, 'juce_audio_basics', 'utilities'),
  '-I', join(juceMods, 'juce_audio_basics', 'buffers'),
];

const args = [
  'c++',
  '-target', 'wasm32-wasi',
  '-mexec-model=reactor',
  '-std=c++17',
  '-O3',
  '-fno-exceptions',
  '-fno-rtti',
  '-flto',
  '-ffunction-sections',
  '-fdata-sections',
  '-Wl,--gc-sections',
  '-Wl,--strip-all',
  '-I', shimDir,
  ...juceIncludes,
  '-I', join(root, 'lib'),
  // AAV_DC_FIX=1 → 优先用 patched/ 里的 ValveProcessor（修复 float32 发散）
  ...(process.env.AAV_DC_FIX !== '0' ? ['-I', join(root, 'patched', 'src', 'dsp')] : []),
  '-I', join(root, 'upstream', 'src', 'dsp'),
  '-I', join(root, 'upstream', 'src', 'audio'),
  '-o', out,
  // 上游原件（字节级未改动）
  (process.env.AAV_DC_FIX !== '0'
    ? join(root, 'patched', 'src', 'dsp', 'ValveProcessor.cpp')
    : join(root, 'upstream', 'src', 'dsp', 'ValveProcessor.cpp')),
  join(root, 'upstream', 'src', 'audio', 'Metering.cpp'),
  // 编辑与格式运算（L2b · 本库自写，不碰音色处理）
  join(root, 'lib', 'addavalve_edit.cpp'),
  join(root, 'lib', 'addavalve_wav.cpp'),
  // JUCE DSP 模块实现体（原文，单 TU 拼接）
  join(shimDir, 'JuceDspImpl.cpp'),
  // 桥接层
  join(root, 'wasm', 'addavalve_wasm.cpp'),
];

console.log('[build]', [zig, ...args].join(' '));
try {
  execFileSync(zig, args, { stdio: 'inherit' });
} catch (err) {
  console.error('[build] 编译失败');
  process.exit(1);
}

if (!existsSync(out)) {
  console.error('[build] 产物不存在');
  process.exit(1);
}

console.log('[build] 完成 dist/' + outName, (statSync(out).size / 1024).toFixed(1), 'KB');
