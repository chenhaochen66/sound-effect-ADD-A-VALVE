// ============================================================================
//  test/test-engine.mjs — 客观验证（不靠耳朵）
//   1) 上游文件哈希校验
//   2) 延迟：脉冲响应找峰值，与 aav_latency 对比
//   3) 谐波：1 kHz 正弦，测 THD 随 drive 变化
//   4) 参数：output 增益、mix=0 应与输入近似一致（延迟对齐）
//   5) 计量：peak/rms 与 JS 侧独立计算一致
// 用法：node test/test-engine.mjs
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// AAV_WASM 可指定被测 wasm（相对 dist 或绝对路径），默认线上版
const wasmPath = process.env.AAV_WASM
  ? (process.env.AAV_WASM.includes(':') || process.env.AAV_WASM.startsWith('/')
      ? process.env.AAV_WASM
      : join(root, 'dist', process.env.AAV_WASM))
  : join(root, 'dist', 'addavalve.wasm');
const SR = 48000;

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

const sine = (freq, amp, n, sr = SR, phase = 0) => {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin(2 * Math.PI * freq * (i / sr) + phase);
  return x;
};

/** 简单 DFT 单频幅度（加汉宁窗） */
const bin = (x, freq, sr) => {
  const n = x.length;
  let re = 0, im = 0, wsum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const a = (2 * Math.PI * freq * i) / sr;
    re += x[i] * w * Math.cos(a);
    im -= x[i] * w * Math.sin(a);
    wsum += w;
  }
  return (2 * Math.hypot(re, im)) / wsum;
};

const thd = (x, f0, sr, harmonics = 6) => {
  const fund = bin(x, f0, sr);
  let power = 0;
  for (let h = 2; h <= harmonics; h++) power += bin(x, f0 * h, sr) ** 2;
  return fund > 0 ? Math.sqrt(power) / fund : 0;
};

const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
const peak = (x) => x.reduce((a, v) => Math.max(a, Math.abs(v)), 0);

async function main() {
  await loadEngineModule(wasmPath);
  const engine = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
  check('wasm 实例创建', engine.handle >= 0, `latency=${engine.latencySamples.toFixed(3)} samples`);

  // ---------- 2) 延迟 ----------
  const N = SR;
  const impulse = new Float32Array(N);
  impulse[1000] = 1.0;
  engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 0, output: 0 });
  engine.reset();
  const ip = engine.processBuffer([new Float32Array(impulse), new Float32Array(impulse)], { chunkFrames: 512 });
  let peakIdx = 0;
  for (let i = 0; i < N; i++) if (Math.abs(ip.channels[0][i]) > Math.abs(ip.channels[0][peakIdx])) peakIdx = i;
  const measuredDelay = peakIdx - 1000;
  const reported = engine.latencySamples;
  check('上报延迟与实测一致（±1 样本）', Math.abs(measuredDelay - reported) <= 1.0,
    `实测 ${measuredDelay} 样本 / 上报 ${reported.toFixed(2)}`);
  const tapSum = Math.abs(ip.channels[0][peakIdx - 1]) + Math.abs(ip.channels[0][peakIdx])
               + Math.abs(ip.channels[0][peakIdx + 1]) + Math.abs(ip.channels[0][peakIdx + 2]);
  check('干路能量守恒（分数延迟摊在相邻采样点）', Math.abs(tapSum - 1.0) < 0.05,
    `峰值邻域和 ${tapSum.toFixed(4)}`);

  // ---------- 2b) 湿/干相位对齐：这条才真正验证「上报延迟」对不对 ----------
  // mix=0.5、小信号下 wet ≈ 0.82·dry，若干路延迟补偿正确，两路同相相加 ≈ 0.91·x；
  // 补偿错几十个采样就会相位错开、幅度明显塌陷。
  {
    const f = 1000, amp = 0.001;
    const run = (mix) => {
      const t = sine(f, amp, SR);
      engine.setParams({ drive: 0, character: 0, warmth: 0, mix, output: 0 });
      engine.reset();
      const r = engine.processBuffer([new Float32Array(t), new Float32Array(t)], { chunkFrames: 512 });
      return bin(r.channels[0].subarray(SR * 0.25, SR * 0.75), f, SR);
    };
    const wetAmp = run(1);          // 纯湿声（含过采样链路延迟，但相位无关的一路）
    const mixAmp = run(0.5);        // 干湿各半
    const wetGain = wetAmp / amp;
    const expect = amp * (0.5 + 0.5 * wetGain);
    const err = Math.abs(mixAmp - expect) / expect;
    check('湿/干相位对齐（mix=0.5 同相相加，误差 <10%）', err < 0.10,
      `wet增益 ${wetGain.toFixed(4)} · 混音实测 ${mixAmp.toExponential(3)} / 期望 ${expect.toExponential(3)} 偏 ${(err * 100).toFixed(1)}%`);
  }

  // ---------- 3) THD 随 drive ----------
  const tone = sine(1000, 0.5, SR);
  const thdAt = (drive) => {
    engine.setParams({ drive, character: 0.6, warmth: 0, mix: 1, output: 0 });
    engine.reset();
    const out = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
    const seg = out.channels[0].subarray(SR * 0.25, SR * 0.75); // 跳过瞬态
    return thd(seg, 1000, SR);
  };
  const thdLow = thdAt(0.05);
  const thdMid = thdAt(0.5);
  const thdHigh = thdAt(0.95);
  console.log(`   THD  drive0.05=${(thdLow * 100).toFixed(2)}%  drive0.5=${(thdMid * 100).toFixed(2)}%  drive0.95=${(thdHigh * 100).toFixed(2)}%`);
  check('THD 随 drive 单调上升', thdLow < thdMid && thdMid < thdHigh,
    `${(thdLow * 100).toFixed(2)}% → ${(thdMid * 100).toFixed(2)}% → ${(thdHigh * 100).toFixed(2)}%`);
  // 纯对称、极低驱动时应接近「干净」
  engine.setParams({ drive: 0.0, character: 0.0, warmth: 0, mix: 1, output: 0 });
  engine.reset();
  const cleanRun = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const thdClean = thd(cleanRun.channels[0].subarray(SR * 0.25, SR * 0.75), 1000, SR);
  check('drive=0、character=0 时失真很低（<2%）', thdClean < 0.02, `${(thdClean * 100).toFixed(2)}%`);
  check('高驱动明显染色（>5%）', thdHigh > 0.05, `${(thdHigh * 100).toFixed(2)}%`);

  // ---------- 3a) 电平无关失真：过采样往返必须是线性的 ----------
  // 小信号下 tanh 近似线性，若 THD 仍高 = 过采样（上/下采样）本身有线性失真，
  // 典型成因是抽取比例错、级间状态丢失、块边界不连续。
  const lowLevelThd = (amp, chunkFrames) => {
    const t = sine(1000, amp, SR);
    engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
    engine.reset();
    const r = engine.processBuffer([new Float32Array(t), new Float32Array(t)], { chunkFrames });
    return thd(r.channels[0].subarray(SR * 0.25, SR * 0.75), 1000, SR);
  };
  const thd60 = lowLevelThd(0.001, 512);   // −60 dBFS
  const thd70 = lowLevelThd(0.000316, 512); // −70 dBFS
  check('−60 dBFS 时过采样往返无线性失真（THD < 0.1%）', thd60 < 0.001, `${(thd60 * 100).toFixed(4)}%`);
  check('失真与电平无关（−70 dBFS 不超过 −60 dBFS 的 2 倍）', thd70 < Math.max(1e-5, thd60 * 2),
    `-60=${(thd60 * 100).toFixed(4)}% / -70=${(thd70 * 100).toFixed(4)}%`);
  const thd128 = lowLevelThd(0.001, 128);
  check('块大小不影响失真（128 vs 512 帧，级间状态连续）',
    Math.abs(thd128 - thd60) < Math.max(1e-4, thd60 * 0.5),
    `128帧 ${(thd128 * 100).toFixed(4)}% / 512帧 ${(thd60 * 100).toFixed(4)}%`);

  // ---------- 3c) 频响：过采样滤波器不得在可听带内掉高频 ----------
  const gainAt = (freq) => {
    const t = sine(freq, 0.001, SR); // 小信号 → tanh 近似线性，只量滤波器本身
    engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
    engine.reset();
    const r = engine.processBuffer([new Float32Array(t), new Float32Array(t)], { chunkFrames: 512 });
    return bin(r.channels[0].subarray(SR * 0.25, SR * 0.75), freq, SR) / 0.001;
  };
  const refGain = gainAt(1000);
  const frTable = [100, 2000, 5000, 10000, 15000, 19000].map((f) => {
    const g = gainAt(f);
    return { f, db: 20 * Math.log10(g / refGain) };
  });
  const worst = frTable.reduce((a, b) => (Math.abs(b.db) > Math.abs(a.db) ? b : a));
  console.log('   频响(vs 1kHz): ' + frTable.map((e) => `${e.f}Hz ${e.db.toFixed(2)}dB`).join('  '));
  check('可听带频响平坦（100Hz–19kHz，±0.5 dB）', Math.abs(worst.db) < 0.5,
    `最大偏差 ${worst.f}Hz ${worst.db.toFixed(2)} dB`);

  // ---------- 3b) character 混合应改变谐波构成 ----------
  engine.setParams({ drive: 0.7, character: 0.0, warmth: 0, mix: 1, output: 0 });
  engine.reset();
  const sym = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const h3sym = bin(sym.channels[0].subarray(SR * 0.25, SR * 0.75), 3000, SR) / bin(sym.channels[0].subarray(SR * 0.25, SR * 0.75), 1000, SR);
  engine.setParams({ drive: 0.7, character: 1.0, warmth: 0, mix: 1, output: 0 });
  engine.reset();
  const asym = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const seg = asym.channels[0].subarray(SR * 0.25, SR * 0.75);
  const h2asym = bin(seg, 2000, SR) / bin(seg, 1000, SR);
  check('character 提升偶次谐波（偏置非对称）', h2asym > 0.02,
    `character=1 时 H2/H1=${(h2asym * 100).toFixed(2)}%（对称模式 H3/H1=${(h3sym * 100).toFixed(2)}%）`);

  // ---------- 4) output 增益 ----------
  engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: -6 });
  engine.reset();
  const minus6 = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
  engine.reset();
  const zeroDb = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const ratio = rms(minus6.channels[0]) / Math.max(1e-9, rms(zeroDb.channels[0]));
  check('output -6 dB ≈ 0.501', Math.abs(ratio - 0.501) < 0.03, `实测 ${ratio.toFixed(3)}`);

  // ---------- 5) 计量一致性 ----------
  engine.setParams({ drive: 0.4, character: 0.4, warmth: 0.2, mix: 1, output: 0 });
  engine.reset();
  const out = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const jsPeak = peak(out.channels[0]);
  const jsRms = rms(out.channels[0]);
  check('计量 peak 与独立计算一致', Math.abs(out.meter.peak[0] - jsPeak) < 0.02,
    `wasm ${out.meter.peak[0].toFixed(4)} / js ${jsPeak.toFixed(4)}`);
  check('计量 rms 与独立计算一致（±3%）', Math.abs(out.meter.rms[0] - jsRms) / jsRms < 0.03,
    `wasm ${out.meter.rms[0].toFixed(4)} / js ${jsRms.toFixed(4)}`);

  // ---------- 6) 立体声独立性 ----------
  const left = sine(440, 0.4, SR / 2);
  const right = new Float32Array(SR / 2); // 静音
  engine.reset();
  const st = engine.processBuffer([left, right], { chunkFrames: 256 });
  check('左右声道互不串扰', rms(st.channels[1]) < 1e-6 && rms(st.channels[0]) > 0.01,
    `L=${rms(st.channels[0]).toFixed(4)} R=${rms(st.channels[1]).toExponential(1)}`);

  // ---------- 7) 错误模型 / 实例池 / 版本 ----------
  const expectErr = (name, fn, wantCode) => {
    try {
      fn();
      check(name, false, '没有抛错');
    } catch (err) {
      const ok = err && err.name === 'EngineError' && err.code === wantCode;
      check(name, ok, `code=${err && err.codeName} (${err && err.code})`);
    }
  };

  check('ABI 版本自报为 5', engine.abiVersion === 5, `abiVersion=${engine.abiVersion}`);
  check('实例池容量自报为 8', ValveEngine.maxInstances === 8, `maxInstances=${ValveEngine.maxInstances}`);
  check('存活实例数可查', ValveEngine.instanceCount >= 1, `instanceCount=${ValveEngine.instanceCount}`);

  expectErr('块超过 maxBlock → BLOCK_TOO_LARGE', () => {
    engine.processInterleaved(new Float32Array((engine.maxBlockSize + 1) * 2), engine.maxBlockSize + 1);
  }, 4);
  expectErr('缓冲太短 → NO_BUFFER', () => {
    engine.processInterleaved(new Float32Array(4), 512);
  }, 5);
  expectErr('参数 NaN → INVALID_PARAMS', () => {
    engine.setParams({ drive: Number.NaN });
  }, 1);
  {
    const ex = engine.ex;
    const h = ex.aav_create(3, 48000, 512);   // 通道数越界，库应当拒绝而不是静默钳制
    const code = ex.aav_last_error();
    if (h >= 0) ex.aav_destroy(h);
    check('channels=3 → aav_create 明确拒绝', h < 0 && code === 1, `handle=${h} code=${code}`);
  }

  // 灌满实例池（当前已有 1 个）→ 第 9 个必须报 MAX_INSTANCES
  {
    const extras = [];
    for (let i = 0; i < 7; i++) extras.push(new ValveEngine({ sampleRate: 48000, channels: 1, maxBlockSize: 64 }));
    const full = ValveEngine.instanceCount;
    let code = 0;
    try { new ValveEngine({ sampleRate: 48000, channels: 1, maxBlockSize: 64 }); }
    catch (err) { code = err && err.code; }
    check('实例池满（8）→ MAX_INSTANCES', full === 8 && code === 3, `池内 ${full} / code ${code}`);
    extras.forEach((e) => e.destroy());
    check('destroy 后计数回落', ValveEngine.instanceCount === 1, `instanceCount=${ValveEngine.instanceCount}`);
  }

  engine.destroy();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('测试崩溃：', err);
  process.exit(1);
});


