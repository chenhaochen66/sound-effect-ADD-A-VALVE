// ============================================================================
//  test/diag-alias.mjs
//  诊断：高驱动下的「非谐波残留」（混叠/镜像产物）与各次谐波电平。
//  用法：$env:AAV_WASM="addavalve.candidate.wasm"; node test/diag-alias.mjs
//  输出纯数值，用于对比两份 wasm，不做判定。
// ============================================================================
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/')
  ? wasmName : join(root, 'dist', wasmName);
const SR = 48000;

const sine = (freq, amp, n, sr = SR) => {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return x;
};

// 带汉宁窗的单频幅度
const bin = (x, freq, sr, n) => {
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

/** 谐波电平（相对基波 dB） */
const harmonics = (x, f0, sr, count = 10) => {
  const n = x.length;
  const fund = bin(x, f0, sr, n);
  const out = [];
  for (let h = 2; h <= count; h++) {
    if (f0 * h >= sr / 2) { out.push(null); continue; }
    out.push(20 * Math.log10(Math.max(1e-12, bin(x, f0 * h, sr, n)) / fund));
  }
  return out;
};

/**
 * 非谐波残留：把基波与各次谐波所在频点（±20 Hz 邻域）以外的能量，
 * 折算成「相对基波的 dB」。混叠/镜像产物会落在这里。
 * 用逐点 DFT 扫 200 Hz..(sr/2-200) 太慢，改为按 50 Hz 步进的窄带能量积分。
 */
const nonHarmonicFloor = (x, f0, sr) => {
  const n = x.length;
  const fund = bin(x, f0, sr, n);
  // 谐波保护带
  const guards = [];
  for (let h = 1; h * f0 < sr / 2; h++) guards.push(h * f0);
  let energy = 0;
  for (let f = 200; f < sr / 2 - 200; f += 50) {
    if (guards.some((g) => Math.abs(f - g) < 30)) continue;
    const a = bin(x, f, sr, n);
    energy += a * a;
  }
  return 20 * Math.log10(Math.max(1e-12, Math.sqrt(energy) / fund));
};

async function main() {
  await loadEngineModule(wasmPath);
  const engine = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
  const N = SR;
  console.log(`wasm = ${wasmName}  (latency=${engine.latencySamples.toFixed(2)} samples)`);
  console.log('f0(Hz)  drive  THD%    H2dB   H3dB   H5dB   H7dB   H9dB   非谐波残留dB');

  for (const tone_ of [1000, 3000, 6000, 10000]) {
    for (const drive of [0.5, 0.9]) {
      const t = sine(tone_, 0.5, N);
      engine.setParams({ drive, character: 0, warmth: 0, mix: 1, output: 0 });
      engine.reset();
      const r = engine.processBuffer([new Float32Array(t), new Float32Array(t)], { chunkFrames: 512 });
      const seg = r.channels[0].subarray(N * 0.25, N * 0.75);
      const h = harmonics(seg, tone_, SR, 10);
      const hs = [1, 2, 4, 6, 8].map((i) => (h[i] == null ? '  -  ' : h[i].toFixed(1)));
      let pw = 0;
      for (let i = 0; i < h.length; i++) if (h[i] != null) pw += 10 ** (h[i] / 10);
      const thdv = Math.sqrt(pw) * 100;
      const nh = nonHarmonicFloor(seg, tone_, SR);
      console.log(
        `${String(tone_).padStart(6)}  ${drive.toFixed(2)}  ${thdv.toFixed(2).padStart(6)}  ` +
        `${hs.map((s) => String(s).padStart(6)).join(' ')}   ${nh.toFixed(1).padStart(7)}`);
    }
  }
  engine.destroy();
}

main().catch((e) => { console.error(e); process.exit(1); });
