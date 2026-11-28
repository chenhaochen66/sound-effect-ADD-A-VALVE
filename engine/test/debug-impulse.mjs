// 脉冲/静音诊断：定位 NaN、延迟对齐、干路增益
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;

await loadEngineModule(join(root, 'dist', 'addavalve.wasm'));
const e = new ValveEngine({ sampleRate: SR, channels: 1, maxBlockSize: 64 });
console.log('latency =', e.latencySamples, ' maxBlock =', e.maxBlock);

for (const [label, params] of [
  ['mix0', { drive: 0, character: 0, warmth: 0, mix: 0, output: 0 }],
  ['mix1', { drive: 0, character: 0, warmth: 0, mix: 1, output: 0 }],
  ['drive', { drive: 1, character: 0.5, warmth: 0, mix: 1, output: 0 }],
]) {
  e.setParams(params);
  e.reset();
  const x = new Float32Array(64);
  x[0] = 1;
  const m = e.processInterleaved(x, 64);
  const nz = [...x].map((v, i) => [i, +v.toFixed(6)]).filter(([, v]) => v !== 0);
  console.log(`\n[${label}] meter=`, m);
  console.log('  nonzero(前 8):', nz.slice(0, 8));
  console.log('  NaN?', x.some(Number.isNaN), ' |max|', Math.max(...[...x].map(Math.abs)).toFixed(4));
}
e.destroy();
