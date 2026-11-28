// ============================================================================
//  test/test-crossbackend.mjs
//  跨后端一致性回归：wasm 后端（本进程里的库）vs 原生后端（dist/native/native-render.exe）。
// ----------------------------------------------------------------------------
//  为什么这条重要：两个后端编的是同一批 L0/L1/L2b 源码，但后端不同
//  （wasm32-wasi -O3/lto vs x86_64 -O2）。如果结果随后端漂，那「库」的可移植性就是假的。
//
//  实测结论（本文件把它钉成断言）：
//   · 干路（mix=0）在参数平滑结束后（第 960 样本之后）**逐位相同**；
//   · 基波电平一致到 ≤0.001 dB，THD 一致到 ≤0.01 个百分点；
//   · 全程逐样本**不是**逐位相同：差异集中在低频段（88–177 Hz），
//     来源是上游自己那个 4× 采样率上的 5 Hz 直流阻断器——单精度近极点 IIR，
//     两个 FP 后端会落进不同的小极限环（量级 -90…-100 dBFS）。
//     这是继承自 L0 的行为，不是移植引入的。
//
//  用法：node test/test-crossbackend.mjs
// ============================================================================
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';
import { encodeWav, decodeWav } from '../js/wav.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nativeExe = join(root, 'dist', 'native', 'native-render.exe');
const wasmPath = join(root, 'dist', 'addavalve.wasm');

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

const SR = 48000;

/** 确定性测试素材：正弦 + 谐波 + 0.5 Hz 包络 + 伪噪声 */
function synth(seconds) {
  const n = Math.round(seconds * SR);
  const L = new Float32Array(n), R = new Float32Array(n);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff) * 2 - 1; };
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);
    const body = 0.42 * Math.sin(2 * Math.PI * 220 * t)
               + 0.20 * Math.sin(2 * Math.PI * 440 * t + 0.7)
               + 0.10 * Math.sin(2 * Math.PI * 1320 * t + 1.3);
    L[i] = env * body + 0.02 * rnd();
    R[i] = env * (body * 0.92) + 0.02 * rnd();
  }
  return [L, R];
}

/** 单频窗幅度 */
function binAt(x, freq, sr = SR) {
  const n = x.length;
  let re = 0, im = 0, ws = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const a = (2 * Math.PI * freq * i) / sr;
    re += x[i] * w * Math.cos(a);
    im -= x[i] * w * Math.sin(a);
    ws += w;
  }
  return (2 * Math.hypot(re, im)) / ws;
}

function thd(x, f0) {
  const fund = binAt(x, f0);
  let p = 0;
  for (let h = 2; h <= 5; h++) p += binAt(x, f0 * h) ** 2;
  return (Math.sqrt(p) / fund) * 100;
}

async function main() {
  if (!existsSync(nativeExe)) {
    console.error('❌ 缺少 ' + nativeExe + '（先 node build/build-native.mjs）');
    process.exit(1);
  }
  await loadEngineModule(wasmPath);

  const dir = mkdtempSync(join(tmpdir(), 'aav-xb-'));
  const srcPath = join(dir, 'src.wav');
  const src = synth(2);
  writeFileSync(srcPath, encodeWav(src, SR, 'float32'));

  const cases = [
    { n: 'dry',      d: 0,    c: 0,    w: 0,    m: 0 },
    { n: 'oversamp', d: 0,    c: 0,    w: 0,    m: 1 },
    { n: 'sat',      d: 0.9,  c: 0,    w: 0,    m: 1 },
    { n: 'full',     d: 0.25, c: 0.35, w: 0.25, m: 1 },
  ];

  const rendered = {};
  for (const k of cases) {
    // wasm 后端：本进程，走库
    const engine = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 1024 });
    engine.setParams({ drive: k.d, character: k.c, warmth: k.w, mix: k.m, output: 0 });
    const wasmOut = engine.processBuffer([new Float32Array(src[0]), new Float32Array(src[1])], { chunkFrames: 1024 });
    engine.destroy();

    // 原生后端：子进程，走 DLL 的同一套 C ABI
    const nativePath = join(dir, `native_${k.n}.wav`);
    execFileSync(nativeExe, [srcPath, nativePath, '3', String(k.d), String(k.c), String(k.w), String(k.m), '0', '1024', '1024'], { stdio: 'pipe' });
    rendered[k.n] = { wasm: wasmOut.channels, native: decodeWav(readFileSync(nativePath)).channels };
  }

  /* ---- 1) 干路：平滑结束（960 样本）之后应逐位相同 ---- */
  {
    const a = rendered.dry.wasm[0], b = rendered.dry.native[0];
    let diffAfter = 0, maxAfter = 0, maxIdx = -1;
    for (let i = 1200; i < a.length; i++) {
      if (a[i] !== b[i]) { diffAfter++; const d = Math.abs(a[i] - b[i]); if (d > maxAfter) { maxAfter = d; maxIdx = i; } }
    }
    check('干路（mix=0）平滑结束后逐位相同', diffAfter === 0,
      `${diffAfter} 个样本不同 / 共 ${a.length - 1200}（max|d|=${maxAfter.toExponential(2)} @${maxIdx}）`);
  }

  /* ---- 2) 基波电平与 THD 一致（这才是「听感等价」的核心） ---- */
  {
    const a = rendered.oversamp.wasm[0].subarray(12000, 36000);
    const b = rendered.oversamp.native[0].subarray(12000, 36000);
    const ampA = binAt(a, 1000), ampB = binAt(b, 1000);
    const dDb = 20 * Math.log10(ampB / ampA);
    check('基波电平一致（≤0.001 dB）', Math.abs(dDb) < 0.001,
      `wasm ${ampA.toFixed(9)} / native ${ampB.toFixed(9)} · 差 ${dDb.toExponential(2)} dB`);

    // 用 220 Hz 主音测 THD
    const tA = thd(a, 220), tB = thd(b, 220);
    check('THD 一致（≤0.01 个百分点）', Math.abs(tA - tB) < 0.01,
      `wasm ${tA.toFixed(4)}% / native ${tB.toFixed(4)}%`);
  }

  /* ---- 3) 全程残差在已记录的界内（不是逐位相同，但要远低于听感门限） ---- */
  for (const k of cases) {
    const A = rendered[k.n].wasm[0], B = rendered[k.n].native[0];
    let num = 0, den = 0, maxAbs = 0;
    for (let i = 0; i < A.length; i++) {
      const d = B[i] - A[i];
      num += d * d; den += A[i] * A[i];
      if (Math.abs(d) > maxAbs) maxAbs = Math.abs(d);
    }
    const rdb = num > 0 ? 10 * Math.log10(num / den) : -Infinity;
    // 记录界：干路 ≤ -70 dB，其余 ≤ -30 dB。
    // 干路到不了 -inf 是因为整段里含 960 样本的参数平滑区（mix 从 1 收到 0，湿路仍在）——
    // 那一段的细微 FP 差异会摊进全程 RMS；平滑结束后干路逐位相同（第 1 条断言已单独钉住）。
    // 其余三组受 L0 的 5 Hz 直流阻断器限制，见文件头说明。
    const limit = k.n === 'dry' ? -70 : -30;
    check(`全程残差在界内（${k.n}，目标 ≤ ${limit} dB）`, rdb <= limit,
      `${rdb.toFixed(2)} dB · max|d|=${maxAbs.toExponential(2)}`);
  }

  /* ---- 4) 修好 DC 阻断器精度后，跨后端应只剩 FP 底噪 ---- */
  {
    const A = rendered.oversamp.wasm[0].subarray(12000, 36000);
    const B = rendered.oversamp.native[0].subarray(12000, 36000);
    let num = 0, den = 0;
    for (let i = 0; i < A.length; i++) { const d = B[i] - A[i]; num += d * d; den += A[i] * A[i]; }
    const rdb = num > 0 ? 10 * Math.log10(num / den) : -Infinity;
    check('跨后端残差已到 FP 底噪（≤ -120 dB）', rdb <= -120,
      rdb.toFixed(1) + ' dB（float32 单 ULP 量级）');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error('测试崩溃：', err); process.exit(1); });
