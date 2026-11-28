import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine } from '../js/engine.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/') ? wasmName : join(root, 'dist', wasmName);

const SR = 48000, N = SR;
await loadEngineModule(wasmPath);
const e = new ValveEngine({ sampleRate: SR, channels: 2, maxBlockSize: 512 });
const mk = () => { const x = new Float32Array(N); for (let i=0;i<N;i++) x[i]=0.5*Math.sin(2*Math.PI*1000*i/SR); return x; };
e.setParams({ drive:0.25, character:0.35, warmth:0.25, mix:1, output:0 });
e.reset();
const r = e.processBuffer([mk(), mk()], { chunkFrames: 512 });
const seg = (a) => a.subarray(N*0.25, N*0.75);
const rms = (a) => Math.sqrt(a.reduce((s,v)=>s+v*v,0)/a.length);
const L = seg(r.channels[0]), R = seg(r.channels[1]);
let maxDiff = 0, idx = -1;
for (let i=0;i<L.length;i++){ const d=Math.abs(L[i]-R[i]); if(d>maxDiff){maxDiff=d; idx=i;} }
console.log('L rms', rms(L).toFixed(8), ' R rms', rms(R).toFixed(8));
console.log('L/R dB diff', (20*Math.log10(rms(L)/rms(R))).toFixed(3), 'dB');
console.log('max |L-R| =', maxDiff.toExponential(3), 'at', idx, ' first samples L/R:', L[0].toFixed(6), R[0].toFixed(6));
e.destroy();
