// ============================================================================
//  test/test-limiter.mjs — 出口前视限幅器的客观验收（不靠耳朵）
// ----------------------------------------------------------------------------
//  背景：上游饱和级是不对称的，character > 0 时负半周极限是 −1.658 × 0.82 ≈ −1.36，
//  出口没有上限 → 硬削波（听感 = 破音）。实测 249.87 s 真实素材：
//      清透 0.960545（0 过 1.0）· 温暖 1.132340（7,714）· 浓郁 1.101246（2,445）
//
//  本文件验的就是「加限幅之后这些数变成什么样」，五条：
//    L1 过载素材：输出峰值 ≤ ceiling，且没有一个样本 |y| > ceiling
//    L2 透明性：不过载素材（峰值 0.5）在限幅开/关下逐样本一致（增益恒为 1）
//    L3 延迟：aav_latency = 59.5 + round(1.5 ms × sr)，aav_limiter_latency 报的就是后者
//    L4 计量：过载时 aav_limiter_reduction() > 0；透明时 == 0
//    L5 采样率：44.1 / 48 / 96 kHz 都守得住 ceiling
//
//  用法：node test/test-limiter.mjs        （AAV_WASM 可指定被测 wasm）
// ============================================================================
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmPath = process.env.AAV_WASM
  ? (process.env.AAV_WASM.includes(':') || process.env.AAV_WASM.startsWith('/')
      ? process.env.AAV_WASM
      : join(root, 'dist', process.env.AAV_WASM))
  : join(root, 'dist', 'addavalve.wasm');

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

const LOOKAHEAD_SECONDS = 0.0015;
const expectedLimiterLatency = (sr) => Math.max(1, Math.round(LOOKAHEAD_SECONDS * sr));
const ceilingOf = (db) => Math.pow(10, db / 20);

/** 生成一段「会过载」的交织信号：低频 + 瞬态，峰值可控 */
function hotSignal(frames, channels, peak, sr) {
  const inter = new Float32Array(frames * channels);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    const body = 0.55 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 997 * t + 0.7);
    // 每 0.25 s 一个瞬态，把峰值推上去
    const pulse = (i % Math.round(0.25 * sr)) < 40 ? 1.0 : 0.0;
    const v = Math.max(-peak, Math.min(peak, body + pulse * peak * 0.6 + (rnd() - 0.5) * 0.01));
    for (let c = 0; c < channels; c++) inter[i * channels + c] = c === 0 ? v : v * 0.92;
  }
  return inter;
}

function runEngine(inter, frames, channels, sr, block, params, limiter) {
  const engine = new ValveEngine({ sampleRate: sr, maxBlockSize: block, channels });
  try {
    if (limiter) engine.ex.aav_set_limiter(engine.handle, limiter.on ? 1 : 0, limiter.ceilingDb);
    engine.setParams(params);
    engine.reset();
    const out = new Float32Array(inter.length);
    for (let off = 0; off < frames; off += block) {
      const n = Math.min(block, frames - off);
      const chunk = inter.slice(off * channels, (off + n) * channels);
      engine.processInterleaved(chunk, n);
      out.set(chunk, off * channels);
    }
    return { out, latency: engine.latencySamples, limiterLatency: engine.ex.aav_limiter_latency(engine.handle),
             reduction: engine.ex.aav_limiter_reduction(engine.handle) };
  } finally {
    engine.destroy();
  }
}

const WARM = { drive: 0.25, character: 0.35, warmth: 0.25, mix: 1.0, output: 0.0 };
const RICH = { drive: 0.65, character: 0.65, warmth: 0.55, mix: 0.9, output: -1.0 };

await loadEngineModule(wasmPath);

const CEIL_DB = -0.3;
const CEIL = ceilingOf(CEIL_DB);
const SR = 44100;
const BLOCK = 512;
const FRAMES = SR * 6;          // 6 s

/* ---------------- L1：过载素材必须守住 ceiling ---------------- */
{
  const inter = hotSignal(FRAMES, 2, 1.35, SR);
  let worst = { peak: 0, over: 0 };
  for (const [name, p] of [['温暖', WARM], ['浓郁', RICH]]) {
    const r = runEngine(inter, FRAMES, 2, SR, BLOCK, p, { on: true, ceilingDb: CEIL_DB });
    let peak = 0, over = 0;
    for (let i = 0; i < r.out.length; i++) {
      const a = Math.abs(r.out[i]);
      if (a > peak) peak = a;
      if (a > CEIL * 1.0005) over++;
    }
    if (peak > worst.peak) worst = { peak, over, name };
    check(`L1 ${name} 预设 · 输出峰值 ≤ ceiling(${CEIL_DB} dBFS)`, peak <= CEIL * 1.0005 && over === 0,
      `peak ${peak.toFixed(6)} · 超过 ceiling 的样本 ${over}`);
  }
}

/* ---------------- L2：不过载素材透明（开/关逐样本一致） ---------------- */
{
  const quiet = hotSignal(FRAMES, 2, 0.5, SR);
  const on = runEngine(quiet, FRAMES, 2, SR, BLOCK, WARM, { on: true, ceilingDb: CEIL_DB });
  const off = runEngine(quiet, FRAMES, 2, SR, BLOCK, WARM, { on: false, ceilingDb: CEIL_DB });
  let maxDiff = 0;
  for (let i = 0; i < on.out.length; i++) maxDiff = Math.max(maxDiff, Math.abs(on.out[i] - off.out[i]));
  check('L2 峰值 0.5 的素材 · 限幅开/关逐样本一致（完全透明）', maxDiff === 0,
    `最大差 ${maxDiff === 0 ? '0（逐位相同）' : maxDiff.toExponential(3)}`);
  check('L2b 透明时报告的衰减为 0 dB', on.reduction === 0, `reduction ${on.reduction.toFixed(3)} dB`);
}

/* ---------------- L3：延迟契约 ---------------- */
{
  const inter = hotSignal(FRAMES, 2, 0.9, SR);
  const r = runEngine(inter, FRAMES, 2, SR, BLOCK, WARM, { on: true, ceilingDb: CEIL_DB });
  const wantL = expectedLimiterLatency(SR);
  check(`L3 aav_limiter_latency = round(1.5 ms × ${SR}) = ${wantL}`, r.limiterLatency === wantL,
    `实测 ${r.limiterLatency}`);
  check('L3b aav_latency = 59.5 + 限幅延迟', Math.abs(r.latency - (59.5 + wantL)) < 1e-6,
    `实测 ${r.latency}（期望 ${59.5 + wantL}）`);
  const off = runEngine(inter, FRAMES, 2, SR, BLOCK, WARM, { on: false, ceilingDb: CEIL_DB });
  check('L3c 关闭限幅不改变延迟（宿主补偿基准稳定）', Math.abs(off.latency - r.latency) < 1e-6,
    `关 ${off.latency} vs 开 ${r.latency}`);
}

/* ---------------- L4：衰减计量 ---------------- */
{
  const hot = hotSignal(FRAMES, 2, 1.35, SR);
  const r = runEngine(hot, FRAMES, 2, SR, BLOCK, WARM, { on: true, ceilingDb: CEIL_DB });
  check('L4 过载素材 · 报告到正向衰减', r.reduction > 0.1, `reduction ${r.reduction.toFixed(3)} dB`);
}

/* ---------------- L5：三个采样率 ---------------- */
{
  for (const sr of [44100, 48000, 96000]) {
    const frames = Math.round(sr * 3);
    const inter = hotSignal(frames, 2, 1.35, sr);
    const r = runEngine(inter, frames, 2, sr, BLOCK, RICH, { on: true, ceilingDb: CEIL_DB });
    let peak = 0;
    for (let i = 0; i < r.out.length; i++) peak = Math.max(peak, Math.abs(r.out[i]));
    const wantL = expectedLimiterLatency(sr);
    check(`L5 ${sr} Hz · 峰值 ≤ ceiling 且延迟 = ${59.5 + wantL}`,
      peak <= CEIL * 1.0005 && r.limiterLatency === wantL,
      `peak ${peak.toFixed(6)} · limiterLatency ${r.limiterLatency}`);
  }
}

/* ---------------- 汇总 ---------------- */
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log(`  ❌ ${f.name}  ${f.detail ?? ''}`);
}
process.exit(failed.length === 0 ? 0 : 1);


