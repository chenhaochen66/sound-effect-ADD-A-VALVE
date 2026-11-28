// 长信号诊断：NaN / 全零 / 包络
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
await loadEngineModule(join(root, 'dist', 'addavalve.wasm'));

const e = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
const n = SR;
const tone = new Float32Array(n);
for (let i = 0; i < n; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR);

for (const [label, params] of [
  ['drive0.5 mix1', { drive: 0.5, character: 0.6, warmth: 0, mix: 1, output: 0 }],
  ['drive0.5 mix0', { drive: 0.5, character: 0.6, warmth: 0, mix: 0, output: 0 }],
  ['drive0.5 mix1 out-6', { drive: 0.5, character: 0.6, warmth: 0, mix: 1, output: -6 }],
]) {
  e.setParams(params);
  e.reset();
  const res = e.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  const x = res.channels[0];
  let nan = 0, max = 0, nanIdx = -1;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(x[i])) { nan++; if (nanIdx < 0) nanIdx = i; }
    else max = Math.max(max, Math.abs(x[i]));
  }
  const seg = (a, b) => {
    let s = 0, c = 0, mx = 0;
    for (let i = a; i < b; i++) { if (!Number.isNaN(x[i])) { s += x[i] * x[i]; c++; mx = Math.max(mx, Math.abs(x[i])); } }
    return `rms=${Math.sqrt(s / Math.max(1, c)).toFixed(4)} max=${mx.toFixed(4)}`;
  };
  console.log(`[${label}] NaN=${nan}${nanIdx >= 0 ? '@' + nanIdx : ''} max=${max.toFixed(4)}`);
  console.log(`   0-10%: ${seg(0, n * 0.1)}   40-50%: ${seg(n * 0.4, n * 0.5)}   90-100%: ${seg(n * 0.9, n)}`);
}
e.destroy();
