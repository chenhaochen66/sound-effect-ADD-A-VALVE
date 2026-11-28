// 小信号增益探测：隔离过采样级联的净增益（tanh 在极小信号下≈线性）
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
await loadEngineModule(join(root, 'dist', 'addavalve.wasm'));

const e = new ValveEngine({ sampleRate: SR, channels: 1, maxBlockSize: 512 });
const n = SR;
const rmsOf = (x, a, b) => {
  let s = 0, c = 0;
  for (let i = a; i < b; i++) { s += x[i] * x[i]; c++; }
  return Math.sqrt(s / c);
};

for (const amp of [1e-4, 1e-2, 0.5]) {
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / SR);

  e.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
  e.reset();
  const out = e.processBuffer([new Float32Array(tone)], { chunkFrames: 512 }).channels[0];
  const inRms = rmsOf(tone, n * 0.4, n * 0.6);
  const outRms = rmsOf(out, n * 0.4, n * 0.6);
  console.log(`amp=${amp}  in=${inRms.toExponential(3)}  out=${outRms.toExponential(3)}  gain=${(outRms / inRms).toFixed(4)}`);
}

// 纯干路参考
e.setParams({ drive: 0, character: 0, warmth: 0, mix: 0, output: 0 });
e.reset();
const tone = new Float32Array(n);
for (let i = 0; i < n; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR);
const dry = e.processBuffer([new Float32Array(tone)], { chunkFrames: 512 }).channels[0];
console.log('干路增益 =', (rmsOf(dry, n * 0.4, n * 0.6) / rmsOf(tone, n * 0.4, n * 0.6)).toFixed(4));
e.destroy();
