// 复现 test-engine 的顺序，定位 0%/NaN
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
await loadEngineModule(join(root, 'dist', 'addavalve.wasm'));

const engine = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
const stat = (x) => {
  let mx = 0, nan = 0, s = 0;
  for (let i = 0; i < x.length; i++) {
    if (Number.isNaN(x[i])) { nan++; continue; }
    mx = Math.max(mx, Math.abs(x[i]));
    s += x[i] * x[i];
  }
  return { nan, max: +mx.toFixed(4), rms: +Math.sqrt(s / x.length).toFixed(5) };
};

// 1) 脉冲（与测试同参数）
const N = SR;
const impulse = new Float32Array(N); impulse[1000] = 1.0;
engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 0, output: 0 });
engine.reset();
const ip = engine.processBuffer([new Float32Array(impulse), new Float32Array(impulse)], { chunkFrames: 512 });
console.log('impulse out:', stat(ip.channels[0]));
let peakIdx = 0;
for (let i = 0; i < N; i++) if (Math.abs(ip.channels[0][i]) > Math.abs(ip.channels[0][peakIdx])) peakIdx = i;
console.log('peakIdx', peakIdx, 'neighbors', [ip.channels[0][peakIdx - 1], ip.channels[0][peakIdx], ip.channels[0][peakIdx + 1]].map(v => +v.toFixed(4)));

// 2) 1kHz 正弦
const tone = new Float32Array(N);
for (let i = 0; i < N; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR);

for (const drive of [0.05, 0.5, 0.95]) {
  engine.setParams({ drive, character: 0.6, warmth: 0, mix: 1, output: 0 });
  engine.reset();
  const out = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
  console.log('drive', drive, 'out', stat(out.channels[0]), 'meter', out.meter.peak.map(v => +v.toFixed(4)));
}

// 3) output -6
engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: -6 });
engine.reset();
const minus6 = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
engine.setParams({ drive: 0, character: 0, warmth: 0, mix: 1, output: 0 });
engine.reset();
const zero = engine.processBuffer([new Float32Array(tone), new Float32Array(tone)], { chunkFrames: 512 });
console.log('minus6', stat(minus6.channels[0]), 'zero', stat(zero.channels[0]));

engine.destroy();
