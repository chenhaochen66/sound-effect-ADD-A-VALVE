// ============================================================================
//  test/test-stress.mjs
//  稳定性测试：长时间连续流式处理 + 极端参数 + 病态输入 + 生命周期/资源。
//  只用公开接口（loadEngineModule / ValveEngine / AAV_ERROR / EngineError），
//  不改库、不改其它测试。所有断言都是可复现的数值或布尔。
//  用法：node test/test-stress.mjs    [AAV_WASM=candidate.wasm 可指定被测产物]
// ============================================================================
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine, AAV_ERROR, EngineError } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/')
  ? wasmName : join(root, 'dist', wasmName);

const SR = 48000;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

/* ---------------- 度量工具（独立于被测实现的 JS 侧计算） ---------------- */
const rmsOf = (a) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return a.length ? Math.sqrt(s / a.length) : 0;
};
const maxAbsOf = (a) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; }
  return m;
};
const firstNonFinite = (a) => {
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return i;
  return -1;
};
const countNonFinite = (a) => {
  let c = 0;
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) c++;
  return c;
};

/** 逐块流式跑一个「样本生成器」，返回本块的坏样本数 / 峰值 / clipped 是否置位过 */
const streamThrough = (engine, blockFrames, totalFrames, gen) => {
  const buf = new Float32Array(blockFrames * 2);
  let bad = 0;
  let peak = 0;
  let clipped = false;
  for (let off = 0; off < totalFrames; off += blockFrames) {
    const n = Math.min(blockFrames, totalFrames - off);
    for (let i = 0; i < n; i++) {
      const v = gen(off + i);
      buf[i * 2] = v;
      buf[i * 2 + 1] = v;
    }
    const m = engine.processInterleaved(buf, n);
    if (m.clipped) clipped = true;
    for (let i = 0; i < n * 2; i++) {
      const a = Math.abs(buf[i]);
      if (!Number.isFinite(a)) bad++;
      else if (a > peak) peak = a;
    }
  }
  return { bad, peak, clipped };
};

const sineGen = (freq, amp) => (i) => amp * Math.sin(2 * Math.PI * freq * (i / SR));
const squareGen = (freq, amp) => (i) => (Math.sin(2 * Math.PI * freq * (i / SR)) >= 0 ? amp : -amp);

async function main() {
  const ex = await loadEngineModule(wasmPath);
  check('载入：wasm 就绪且实例池容量为 8',
    !!ex && ValveEngine.maxInstances === 8 && ValveEngine.instanceCount === 0,
    `maxInstances=${ValveEngine.maxInstances} instanceCount=${ValveEngine.instanceCount}`);

  /* ==========================================================================
     A. 长时间连续流式处理（10 分钟 = 28,800,000 帧，每块 512 帧）
        —— 全程只有一个固定大小缓冲（512×2），不预分配整段音频。
     ========================================================================== */
  {
    const BLOCK = 512;
    const SECONDS = 600;
    const TOTAL = SR * SECONDS;            // 28,800,000
    const engineA = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: BLOCK });

    engineA.setParams({ drive: 0.45, character: 0.55, warmth: 0.35, mix: 1, output: 0 });
    engineA.reset();

    // 唯一缓冲：固定 512×2，循环复用（不随帧数增长）
    const buf = new Float32Array(BLOCK * 2);

    let bad = 0;          // 非有限输出样本数
    let energy = 0;       // 累计输出能量 Σx²
    let clippedBlocks = 0;
    let outPeak = 0;

    const t0 = process.hrtime.bigint();
    for (let off = 0; off < TOTAL; off += BLOCK) {
      const n = Math.min(BLOCK, TOTAL - off);
      // 缓慢包络（0.07 Hz）：稳态峰值约 0.84，本身不触发 clipped，
      // 让 clipped 只可能由下面那段故意超 1.0 的 burst 触发（断言更有意义）
      const env = 0.22 + 0.15 * Math.sin(2 * Math.PI * 0.07 * ((off + n / 2) / SR));
      for (let i = 0; i < n; i++) {
        const t = (off + i) / SR;
        const s = 0.60 * Math.sin(2 * Math.PI * 220 * t)
                + 0.30 * Math.sin(2 * Math.PI * 331 * t + 0.7)
                + 0.10 * Math.sin(2 * Math.PI * 997 * t + 1.9);
        let v = env * s;
        // 每 60 s 打一段 0.2 s 的超 1.0 burst，用来验证 clipped 确实会置位
        if (t % 60 < 0.2) v *= 4.2;
        buf[i * 2] = v;
        buf[i * 2 + 1] = v * 0.98;
      }

      const m = engineA.processInterleaved(buf, n);
      if (m.clipped) clippedBlocks++;

      for (let i = 0; i < n * 2; i++) {
        const v = buf[i];
        if (!Number.isFinite(v)) { bad++; continue; }
        energy += v * v;
        const a = Math.abs(v);
        if (a > outPeak) outPeak = a;
      }
    }
    const ns = Number(process.hrtime.bigint() - t0);
    const ms = ns / 1e6;
    const seconds = ns / 1e9;
    const throughput = TOTAL / seconds;

    console.log(`   流式：${(TOTAL / SR).toFixed(0)} s 音频 / ${TOTAL.toLocaleString('en-US')} 帧`
      + ` · 耗时 ${ms.toFixed(0)} ms · 吞吐 ${Math.round(throughput).toLocaleString('en-US')} 帧/秒`
      + ` · clipped 块 ${clippedBlocks} · 峰值 ${outPeak.toFixed(3)}`);

    check('A1 长时间流式：全程每一块输出都不含 NaN/Infinity', bad === 0,
      `坏样本 ${bad} / ${TOTAL * 2}`);
    check('A2 长时间流式：累计输出能量 > 0', energy > 0,
      `Σx²=${energy.toExponential(6)}`);
    check('A3 长时间流式：clipped 始终为 false（出口已被限幅器压在 ceiling 以下）', clippedBlocks === 0,
      `clipped 块 ${clippedBlocks}`);
    check('A4 长时间流式：跑满 28,800,000 帧且吞吐为正',
      TOTAL === 28800000 && Number.isFinite(throughput) && throughput > 0,
      `${TOTAL} 帧 / ${Math.round(throughput)} 帧每秒`);

    engineA.destroy();
    check('A5 长时间流式：destroy 后 instanceCount 回到 0', ValveEngine.instanceCount === 0,
      `instanceCount=${ValveEngine.instanceCount}`);
  }

  /* ==========================================================================
     B. 极端参数
     ========================================================================== */
  const engineB = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
  {
    // ---- B4：drive/character/warmth/mix 全 1 + output +24，0 dBFS 方波与满幅正弦各 2 s ----
    const N = SR * 2;
    engineB.setParams({ drive: 1, character: 1, warmth: 1, mix: 1, output: 24 });
    engineB.reset();
    const sq = streamThrough(engineB, 512, N, squareGen(100, 1.0));

    check('B4a 极端参数·0 dBFS 方波：输出无 NaN/Infinity', sq.bad === 0,
      `坏样本 ${sq.bad} / ${N * 2}`);
    check('B4b 极端参数·0 dBFS 方波：限幅器把峰值压到 ceiling 以下（不再报削波）',
      sq.clipped === false && sq.peak <= Math.pow(10, -0.3 / 20) * 1.0005,
      `clipped=${sq.clipped} 峰值 ${sq.peak.toFixed(3)}`);

    engineB.setParams({ drive: 1, character: 1, warmth: 1, mix: 1, output: 24 });
    engineB.reset();
    const si = streamThrough(engineB, 512, N, sineGen(440, 1.0));

    check('B4c 极端参数·满幅正弦：输出无 NaN/Infinity', si.bad === 0,
      `坏样本 ${si.bad} / ${N * 2}`);
    check('B4d 极端参数·满幅正弦：限幅器把峰值压到 ceiling 以下（不再报削波）',
      si.clipped === false && si.peak <= Math.pow(10, -0.3 / 20) * 1.0005,
      `clipped=${si.clipped} 峰值 ${si.peak.toFixed(3)}`);

    // ---- B5：全 0 参数 + output −24 → 近似纯干路的 −24 dB 衰减 ----
    const amp5 = 0.5;
    const dry = new Float32Array(N);
    for (let i = 0; i < N; i++) dry[i] = amp5 * Math.sin(2 * Math.PI * 1000 * (i / SR));
    engineB.setParams({ drive: 0, character: 0, warmth: 0, mix: 0, output: -24 });
    engineB.reset();
    const r5 = engineB.processBuffer([new Float32Array(dry), new Float32Array(dry)], { chunkFrames: 512 });
    const inRms5 = rmsOf(dry);
    const outRms5 = rmsOf(r5.channels[0]);
    const expect5 = inRms5 * Math.pow(10, -24 / 20);
    const rel5 = Math.abs(outRms5 - expect5) / expect5;
    check('B5 全 0 参数 + output −24：RMS 与输入×10^(−24/20) 相差 < 5%', rel5 < 0.05,
      `实测 ${outRms5.toFixed(6)} / 期望 ${expect5.toFixed(6)} 偏 ${(rel5 * 100).toFixed(3)}%`);

    // ---- B6：+24 与 −24 的 RMS 比 ≈ 10^(48/20) = 251.19 ----
    const amp6 = 0.05;   // 小信号，+24 侧不入限幅，纯看增益链
    const tone6 = new Float32Array(N);
    for (let i = 0; i < N; i++) tone6[i] = amp6 * Math.sin(2 * Math.PI * 1000 * (i / SR));
    const rmsAtDb = (db) => {
      engineB.setParams({ drive: 0, character: 0, warmth: 0, mix: 0, output: db });
      engineB.reset();
      const r = engineB.processBuffer([new Float32Array(tone6), new Float32Array(tone6)], { chunkFrames: 512 });
      return rmsOf(r.channels[0]);
    };
    const hi = rmsAtDb(24);
    const lo = rmsAtDb(-24);
    const ratio6 = hi / lo;
    const target6 = Math.pow(10, 48 / 20);   // 251.1886...
    const rel6 = Math.abs(ratio6 - target6) / target6;
    check('B6 output +24 / −24 的 RMS 比 ≈ 251.19（容差 2%，增益链未饱和）', rel6 < 0.02,
      `实测比 ${ratio6.toFixed(4)} / 目标 ${target6.toFixed(4)} 偏 ${(rel6 * 100).toFixed(4)}%`);
  }
  engineB.destroy();

  /* ==========================================================================
     C. 病态输入
     ========================================================================== */
  const engineC = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
  {
    // ---- C7：振幅 1e-30（接近反规格化）1 s ----
    const n7 = SR;
    const tiny = new Float32Array(n7);
    for (let i = 0; i < n7; i++) tiny[i] = 1e-30 * Math.sin(2 * Math.PI * 1000 * (i / SR));
    engineC.setParams({ drive: 0.25, character: 0.35, warmth: 0.25, mix: 1, output: 0 });
    engineC.reset();
    const t7 = process.hrtime.bigint();
    const r7 = engineC.processBuffer([new Float32Array(tiny), new Float32Array(tiny)], { chunkFrames: 512 });
    const ms7 = Number(process.hrtime.bigint() - t7) / 1e6;
    const bad7 = countNonFinite(r7.channels[0]);
    const peak7 = maxAbsOf(r7.channels[0]);
    check('C7a 1e-30 正弦：无 NaN 且输出有限、有信号通过', bad7 === 0 && Number.isFinite(peak7) && peak7 > 0,
      `坏样本 ${bad7} · 峰值 ${peak7.toExponential(3)}`);
    check('C7b 1e-30 正弦：不出现 CPU 卡死（该用例总耗时 < 3 s）', ms7 < 3000,
      `耗时 ${ms7.toFixed(1)} ms`);

    // ---- C8：全 0 输入（参数非零，确保不是「参数归零」造成的静音）----
    const zeros = new Float32Array(SR);
    engineC.setParams({ drive: 0.5, character: 0.4, warmth: 0.3, mix: 0.7, output: 6 });
    engineC.reset();
    const r8 = engineC.processBuffer([new Float32Array(zeros), new Float32Array(zeros)], { chunkFrames: 512 });
    let nonzero8 = 0;
    for (let i = 0; i < r8.channels[0].length; i++) if (r8.channels[0][i] !== 0) nonzero8++;
    for (let i = 0; i < r8.channels[1].length; i++) if (r8.channels[1][i] !== 0) nonzero8++;
    check('C8a 全 0 输入：输出全 0（逐样本严格等于 0）', nonzero8 === 0,
      `非零样本 ${nonzero8} / ${r8.channels[0].length * 2}`);
    check('C8b 全 0 输入：clipped===false', r8.meter.clipped === false,
      `clipped=${r8.meter.clipped} peak=${r8.meter.peak[0]}`);

    // ---- C9：输入含 +Infinity / NaN 各 1 个样本 —— 记录实际行为 ----
    //  已知行为：库不做样本级输入清洗（文档只对“参数”做了 NaN/Inf 拒绝），
    //  非有限样本会经非线性与滤波器状态向后污染整块输出。这里把观测到的事实写死成断言。
    const probe = (badValue, injectIndex) => {
      const n = 1024;
      const t = new Float32Array(n);
      for (let i = 0; i < n; i++) t[i] = 0.5 * Math.sin(2 * Math.PI * 440 * (i / SR));
      t[injectIndex] = badValue;
      engineC.setParams({ drive: 0.25, character: 0.35, warmth: 0.25, mix: 1, output: 0 });
      engineC.reset();
      const r = engineC.processBuffer([new Float32Array(t), new Float32Array(t)], { chunkFrames: 512 });
      return { n, firstBad: firstNonFinite(r.channels[0]), countBad: countNonFinite(r.channels[0]) };
    };
    const infProbe = probe(Infinity, 100);
    const nanProbe = probe(NaN, 100);

    check('C9a [契约] +Infinity 注入被入口清洗（输出全有限，不再是「污染扩散」）',
      infProbe.countBad === 0,
      `坏样本 ${infProbe.countBad}/${infProbe.n}`);
    check('C9b [契约] NaN 注入被入口清洗（输出全有限）',
      nanProbe.countBad === 0,
      `坏样本 ${nanProbe.countBad}/${nanProbe.n}`);
    check('C9c [严格项] 非有限输入不应污染输出（应为有限值）',
      infProbe.countBad === 0 && nanProbe.countBad === 0,
      `+Inf 坏样本 ${infProbe.countBad}/${infProbe.n} · NaN 坏样本 ${nanProbe.countBad}/${nanProbe.n}`);
  }
  engineC.destroy();

  /* ==========================================================================
     D. 生命周期 / 资源
     ========================================================================== */
  {
    // ---- D10：new + destroy 循环 100 次 ----
    let throw10 = null;
    for (let i = 0; i < 100; i++) {
      try {
        const e = new ValveEngine({ sampleRate: SR, channels: (i % 2) + 1, maxBlockSize: 512 });
        e.destroy();
      } catch (err) { throw10 = err; break; }
    }
    check('D10a 循环 new+destroy 100 次：全程不抛错',
      throw10 === null,
      throw10 ? `${throw10.name}: ${throw10.message}` : '100/100 成功');
    check('D10b 循环 new+destroy 100 次后：instanceCount === 0',
      ValveEngine.instanceCount === 0, `instanceCount=${ValveEngine.instanceCount}`);

    // ---- D10c/d：100 次循环后实例池无泄漏（仍能占满 8 个，第 9 个被拒）----
    const pool = [];
    let overflow = null;
    try {
      for (let i = 0; i < 8; i++) pool.push(new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 }));
      try { new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 }); }
      catch (err) { overflow = err; }
    } catch (err) { overflow = err; }
    check('D10c 100 次循环后实例池仍可正常占满 8 个（无句柄泄漏）',
      ValveEngine.instanceCount === 8 && pool.length === 8,
      `instanceCount=${ValveEngine.instanceCount}`);
    check('D10d 池满时第 9 个实例被拒：EngineError / MAX_INSTANCES',
      overflow instanceof EngineError && overflow.code === AAV_ERROR.MAX_INSTANCES,
      `code=${overflow && overflow.codeName} (${overflow && overflow.code})`);
    pool.forEach((e) => e.destroy());
    check('D10e 释放后 instanceCount 归零', ValveEngine.instanceCount === 0,
      `instanceCount=${ValveEngine.instanceCount}`);

    // ---- D11：并发 8 个实例处理同一信号，与单实例逐样本一致 ----
    {
      const N = 4800;
      const BLOCK = 512;
      const sig = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        sig[i] = 0.4 * Math.sin(2 * Math.PI * 333 * (i / SR)) + 0.2 * Math.sin(2 * Math.PI * 61 * (i / SR));
      }
      const runOn = (engine) => {
        engine.setParams({ drive: 0.6, character: 0.3, warmth: 0.4, mix: 0.85, output: -3 });
        engine.reset();
        const out = new Float32Array(N);
        const buf = new Float32Array(BLOCK * 2);
        for (let off = 0; off < N; off += BLOCK) {
          const n = Math.min(BLOCK, N - off);
          for (let i = 0; i < n; i++) {
            buf[i * 2] = sig[off + i];
            buf[i * 2 + 1] = sig[off + i] * 0.8;
          }
          engine.processInterleaved(buf, n);
          for (let i = 0; i < n; i++) out[off + i] = buf[i * 2];
        }
        return out;
      };

      // 参照：单实例（先跑完并释放，池只有 8 个槽）
      const solo = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: BLOCK });
      const ref = runOn(solo);
      solo.destroy();

      const poolB = [];
      for (let k = 0; k < 8; k++) poolB.push(new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: BLOCK }));
      const outs = poolB.map(runOn);

      let diffRef = 0;
      let diffCross = 0;
      for (const o of outs) {
        for (let i = 0; i < N; i++) {
          const d = Math.abs(o[i] - ref[i]);
          if (d > diffRef) diffRef = d;
        }
      }
      for (let k = 1; k < outs.length; k++) {
        for (let i = 0; i < N; i++) {
          const d = Math.abs(outs[k][i] - outs[0][i]);
          if (d > diffCross) diffCross = d;
        }
      }
      check('D11a 并发 8 实例 vs 单实例：max|diff| === 0（逐样本一致）', diffRef === 0,
        `max|diff|=${diffRef} · 参照 RMS=${rmsOf(ref).toFixed(6)}`);
      check('D11b 8 个并发实例彼此逐样本一致（无共享状态串扰）', diffCross === 0,
        `max|diff|=${diffCross}`);
      poolB.forEach((e) => e.destroy());
    }

    // ---- D12：反复 prepare 20 次（采样率与块大小交替切换）----
    {
      const engineD = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
      const rates = [44100, 48000, 96000];
      const blocks = [64, 512, 2048];
      let okAll = true;
      let latAll = true;
      let blockAll = true;
      const latSeen = new Set();
      for (let i = 0; i < 20; i++) {
        const sr = rates[i % 3];
        const mb = blocks[Math.floor(i / 3) % 3];
        try { engineD.prepare(sr, mb); }
        catch (err) { okAll = false; console.log(`   prepare 第 ${i} 次失败：${err.message}`); break; }
        latSeen.add(engineD.latencySamples);
        const wantLat = 59.5 + Math.round(0.0015 * sr);   // 引擎延迟 + 限幅器前视（1.5 ms）
        if (Math.abs(engineD.latencySamples - wantLat) > 1e-6) latAll = false;
        if (engineD.maxBlock !== mb) blockAll = false;
      }
      const nLast = Math.min(engineD.maxBlock, 64);
      const inter = new Float32Array(nLast * 2);
      for (let i = 0; i < nLast; i++) {
        inter[i * 2] = 0.3 * Math.sin(i * 0.1);
        inter[i * 2 + 1] = 0.3 * Math.cos(i * 0.1);
      }
      engineD.processInterleaved(inter, nLast);
      const badAfter = countNonFinite(inter);

      check('D12a 反复 prepare 20 次（44.1k/48k/96k × 64/512/2048）全部成功且 maxBlock 跟随传入值',
        okAll && blockAll, `20/20 · 最终 maxBlock=${engineD.maxBlock}`);
      check('D12b 每次 prepare 后 latencySamples = 59.5 + round(1.5ms × sr)',
        latAll && latSeen.size === 3,   // 三个采样率各有自己的前视帧数
        `观测到的延迟值集合 ${[...latSeen].join(',')}（共 ${latSeen.size} 种）`);
      check('D12c prepare 之后处理仍无 NaN/Infinity', badAfter === 0,
        `坏样本 ${badAfter} / ${nLast * 2}`);
      engineD.destroy();
    }

    // ---- D13：同一 URL 连续 loadEngineModule 三次 ----
    {
      const before = ValveEngine.instanceCount;
      const m1 = await loadEngineModule(wasmPath);
      const m2 = await loadEngineModule(wasmPath);
      const m3 = await loadEngineModule(wasmPath);
      const same = m1 === m2 && m2 === m3 && m1 === ex;
      const after = ValveEngine.instanceCount;

      check('D13a 同一 URL 三次 loadEngineModule 幂等（同一导出对象，instanceCount 不受影响）',
        same && before === after,
        `同一对象=${same} · instanceCount ${before}→${after}`);

      const e13 = new ValveEngine({ sampleRate: SR, channels: 1, maxBlockSize: 128 });
      const b13 = new Float32Array(128);
      for (let i = 0; i < 128; i++) b13[i] = 0.2 * Math.sin(i * 0.2);
      let m13 = null;
      try { m13 = e13.processInterleaved(b13, 128); } catch (err) { m13 = null; }
      check('D13b 三次载入后仍能正常建实例并处理',
        e13.handle >= 0 && m13 !== null && Number.isFinite(m13.rms[0]) && countNonFinite(b13) === 0,
        m13 ? `rms=${m13.rms[0].toFixed(6)} clipped=${m13.clipped}` : '处理失败');
      e13.destroy();
    }

    check('收尾：所有用例结束后实例全部释放（instanceCount === 0）',
      ValveEngine.instanceCount === 0, `instanceCount=${ValveEngine.instanceCount}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(`  · ${f.name}${f.detail ? `  [${f.detail}]` : ''}`);
  }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error('测试崩溃：', err); process.exit(1); });



