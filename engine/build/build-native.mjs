// ============================================================================
//  build/build-native.mjs — 原生构建（证明这不是「只能跑在 wasm 里」的东西）
// ----------------------------------------------------------------------------
//  同一份源文件（L0 上游 + L1 JUCE + L2 平台 + L2b 编辑/格式 + L3 桥接）在
//  原生 target 上零改动再编一遍，产出：
//    dist/native/addavalve.dll      —— 与 wasm 完全相同的 aav_* C ABI
//    dist/native/native-test.exe    —— 直接链接同一批源码的数值自测程序
//
//  为什么值得做：ffmpeg 级的一个门槛是「库能被非 JS 宿主链接」。
//  wasm 只是其中一个产物；能原生产出说明边界是源码级的，不是打包技巧。
//
//  用法：node build/build-native.mjs [--target x86_64-windows-gnu]
// ============================================================================
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, statSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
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
  console.error('[native] 找不到 zig。设置 ZIG_HOME 或把 zig 放进 PATH。');
  process.exit(1);
}

const argTarget = process.argv.indexOf('--target');
const target = argTarget > 0 ? process.argv[argTarget + 1] : 'x86_64-windows-gnu';

console.log('[native] zig', execFileSync(zig, ['version']).toString().trim(), '→ target', target);

const outDir = join(root, 'dist', 'native');
mkdirSync(outDir, { recursive: true });

const juceMods = join(root, 'third_party', 'juce-8.0.8', 'modules');
const shimDir = join(root, 'shim', 'juce');

// 与 wasm 构建同一批源文件（顺序也一致）
const sources = [
  (process.env.AAV_DC_FIX === '0'
    ? join(root, 'upstream', 'src', 'dsp', 'ValveProcessor.cpp')
    : join(root, 'patched', 'src', 'dsp', 'ValveProcessor.cpp')),
  join(root, 'upstream', 'src', 'audio', 'Metering.cpp'),
  join(root, 'lib', 'addavalve_edit.cpp'),
  join(root, 'lib', 'addavalve_wav.cpp'),
  join(shimDir, 'JuceDspImpl.cpp'),
  join(root, 'wasm', 'addavalve_wasm.cpp'),
];

const common = [
  'c++',
  '-target', target,
  '-std=c++17',
  '-O2',
  '-fno-exceptions',
  '-fno-rtti',
  '-Wno-unknown-attributes',   // wasm 的 export_name 在原生 target 上是已知无害警告
  '-I', shimDir,
  '-I', join(juceMods, 'juce_dsp'),
  '-I', join(juceMods, 'juce_audio_basics', 'utilities'),
  '-I', join(juceMods, 'juce_audio_basics', 'buffers'),
  '-I', join(root, 'include'),
  '-I', join(root, 'lib'),
  ...(process.env.AAV_DC_FIX === '0' ? [] : ['-I', join(root, 'patched', 'src', 'dsp')]),
  '-I', join(root, 'upstream', 'src', 'dsp'),
  '-I', join(root, 'upstream', 'src', 'audio'),
];

const run = (label, args) => {
  console.log('[native]', label);
  try {
    execFileSync(zig, args, { stdio: 'inherit' });
  } catch {
    console.error('[native] 失败：' + label);
    process.exit(1);
  }
};

// ---- 0) 从公开头文件自动生成导出清单（.def）----
//  好处：导出表与 include/addavalve.h 天然同步；头文件漏声明或写错名字，链接立刻报错。
const headerPath = join(root, 'include', 'addavalve.h');
const headerText = readFileSync(headerPath, 'utf8');
const exportNames = [...new Set(
  [...headerText.matchAll(/\b(aav_[a-z0-9_]+)\s*\(/g)].map((m) => m[1]),
)].sort();

if (exportNames.length === 0) {
  console.error('[native] 从头文件里没解析出任何 aav_* 符号');
  process.exit(1);
}

const defPath = join(outDir, 'addavalve.def');
writeFileSync(defPath, 'EXPORTS\n' + exportNames.map((n) => '  ' + n).join('\n') + '\n');
console.log('[native] 头文件导出清单', exportNames.length, '个 →', defPath.replace(root + '\\', ''));

// ---- 1) 动态库 ----
const dll = join(outDir, 'addavalve.dll');
const implib = join(outDir, 'libaddavalve.a');
run('shared library → dist/native/addavalve.dll', [
  ...common,
  '-shared',
  '-o', dll,
  ...sources,
  defPath,
  '-Wl,--out-implib,' + implib,
]);

// ---- 2) 自测程序 A：静态链接同一批源码 ----
const exe = join(outDir, 'native-test.exe');
run('test exe（静态链接）→ dist/native/native-test.exe', [
  ...common,
  '-o', exe,
  ...sources,
  join(root, 'test', 'native-test.cpp'),
]);

// ---- 3) 自测程序 B：只链接 DLL 的导入库 —— 这才是「DLL 真的导出了这套 ABI」的证据 ----
const exeDll = join(outDir, 'native-dll-test.exe');
run('test exe（链接 DLL）→ dist/native/native-dll-test.exe', [
  ...common,
  '-o', exeDll,
  join(root, 'test', 'native-test.cpp'),
  implib,                      // 直接给导入库路径：win-gnu 走 lld-link，-l 命名规则不同
]);

// ---- 3b) 原生渲染器：与 wasm 侧 tools/render-wav.mjs 做跨后端零差对比 ----
const exeRender = join(outDir, 'native-render.exe');
run('render CLI → dist/native/native-render.exe', [
  ...common,
  '-o', exeRender,
  join(root, 'test', 'native-render.cpp'),
  implib,
]);

// 清理 lld-link 的副产物（pdb / 静态库残留），dist 只留有用的东西
for (const f of readdirSync(outDir)) {
  if (/\.(pdb|lib|exp)$/i.test(f) || f === 'ValveProcessor.lib') {
    try { unlinkSync(join(outDir, f)); } catch { /* ignore */ }
  }
}

for (const f of [dll, exe, exeDll, exeRender]) {
  if (!existsSync(f)) {
    console.error('[native] 产物不存在：' + f);
    process.exit(1);
  }
  console.log('[native] 完成', f.replace(root + '\\', ''), (statSync(f).size / 1024).toFixed(1), 'KB');
}

// ---- 4) 立刻跑两遍自测（静态一份、走 DLL 一份；Windows 上 zig 产出 PE 可直接执行）----
if (target.includes('windows')) {
  for (const [label, bin] of [['静态链接', exe], ['DLL 导入库', exeDll]]) {
    console.log('\n[native] 运行 ' + label + '：' + basename(bin) + '\n');
    try {
      execFileSync(bin, [], { stdio: 'inherit', cwd: outDir });
    } catch (err) {
      console.error('[native] 自测失败（' + label + '，退出码 ' + (err.status ?? '?') + '）');
      process.exit(1);
    }
  }
}
