// 饱和转移曲线探测：输出峰值 vs 输入峰值（drive=0, character=0 应为 0.82*tanh(x)）
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
await loadEngineModule(join(root, 'dist', 'addavalve.wasm'));

const e = new ValveEngine({ sampleRate: SR, channels: 1, maxBlockSize: 512 });
const n = SR / 2;
const peakOf = (x, a, b) => { let m = 0; for (let i = a; i < b; i++) m = Math.max(m, Math.abs(x[i])); return m; };

console.log('输入峰值 → 输出峰值（drive=0, character=0, mix=1, warmth=0）');
for (const amp of [0.05, 0.1, 0.25, 0.5, 0.8, 0.95]) {
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / SR);
  e.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
  e.reset();
  const out = e.processBuffer([new Float32Array(tone)], { chunkFrames: 512 }).channels[0];
  const outPeak = peakOf(out, n * 0.5, n * 0.95);
  const expected = 0.82 * Math.tanh(amp);
  console.log(`  ${amp.toFixed(2)} → 实测 ${outPeak.toFixed(4)}   期望 ${expected.toFixed(4)}   比值 ${(outPeak / expected).toFixed(3)}`);
}
e.destroy();
