// ============================================================================
//  tools/render-wav.mjs — 文件到文件的离线渲染（只用库，不依赖浏览器/WebAudio）
// ----------------------------------------------------------------------------
//  为什么需要它：零差验收要拿「同一段素材经上游桌面版导出的 wav」和「同一段素材
//  经本库处理后的 wav」比对。浏览器里能导出，但 CI/命令行拿不到；这个 CLI 用库自己的
//  decodeWav → ValveEngine → encodeWav 走完整条链，任何宿主都能复现。
//
//  用法：
//    node tools/render-wav.mjs in.wav out.wav [选项]
//      --drive 0.25  --character 0.35  --warmth 0.25  --mix 1  --output 0
//      --format pcm24|pcm16|pcm32|float32   （默认 pcm24，与上游一致）
//      --bypass                             跳过处理（只做解码→编码，验容器往返）
//      --synth <秒>                         不读输入，内部合成测试信号写进 out.wav
//      --chunk 1024                         处理分块
//      --wasm <路径>                        指定产物（默认 dist/addavalve.wasm）
// ============================================================================
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule, ValveEngine, DEFAULT_PARAMS } from '../js/engine.mjs';
import { decodeWav, encodeWav, wavInfo } from '../js/wav.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const pos = [];
  const opt = {
    format: 'pcm24',
    bypass: false,
    synth: 0,
    chunk: 1024,
    wasm: join(root, 'dist', 'addavalve.wasm'),
    params: { ...DEFAULT_PARAMS },
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`缺少参数值：${a}`);
      return v;
    };
    if (a === '--drive') opt.params.drive = Number(next());
    else if (a === '--character') opt.params.character = Number(next());
    else if (a === '--warmth') opt.params.warmth = Number(next());
    else if (a === '--mix') opt.params.mix = Number(next());
    else if (a === '--output') opt.params.output = Number(next());
    else if (a === '--format') opt.format = next();
    else if (a === '--bypass') opt.bypass = true;
    else if (a === '--synth') opt.synth = Number(next());
    else if (a === '--chunk') opt.chunk = Number(next());
    else if (a === '--wasm') opt.wasm = resolve(next());
    else if (a.startsWith('--')) throw new Error(`未知选项：${a}`);
    else pos.push(a);
  }
  return { pos, opt };
}

/** 确定性测试信号：正弦 + 谐波 + 缓包络 + 伪随机噪声（可复现，不用 Math.random） */
function synth(seconds, sampleRate = 48000) {
  const n = Math.round(seconds * sampleRate);
  const L = new Float32Array(n), R = new Float32Array(n);
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff * 2 - 1;
  };
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);          // 0.5 Hz 缓包络
    const body = 0.42 * Math.sin(2 * Math.PI * 220 * t)
               + 0.20 * Math.sin(2 * Math.PI * 440 * t + 0.7)
               + 0.10 * Math.sin(2 * Math.PI * 1320 * t + 1.3);
    const noise = 0.02 * rnd();
    L[i] = env * body + noise;
    R[i] = env * (body * 0.92) + 0.02 * rnd();
  }
  return { channels: [L, R], sampleRate };
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  if (!existsSync(opt.wasm)) {
    console.error('找不到 wasm：' + opt.wasm + '（先 node build/build.mjs）');
    process.exit(1);
  }
  if (!opt.synth && pos.length < 2) {
    console.error('用法：node tools/render-wav.mjs <in.wav> <out.wav> [选项]   （或 --synth <秒> <out.wav>）');
    process.exit(1);
  }
  if (opt.synth && pos.length < 1) {
    console.error('--synth 需要给输出文件：node tools/render-wav.mjs --synth 3 out.wav');
    process.exit(1);
  }

  const outPath = resolve(opt.synth ? pos[0] : pos[1]);
  mkdirSync(dirname(outPath), { recursive: true });

  // 编解码都在 wasm 里，两种模式都需要先载入
  await loadEngineModule(opt.wasm);

  // ---- 合成模式：只写源素材，不处理 ----
  if (opt.synth) {
    const { channels, sampleRate } = synth(opt.synth);
    const bytes = encodeWav(channels, sampleRate, opt.format);
    writeFileSync(outPath, bytes);
    let peak = 0;
    for (const c of channels) for (const v of c) peak = Math.max(peak, Math.abs(v));
    console.log(`[synth] ${outPath}  ${channels[0].length} 帧 · ${sampleRate} Hz · ${channels.length}ch · ${bytes.length} B · peak ${peak.toFixed(4)}`);
    return;
  }

  const inPath = resolve(pos[0]);
  const src = readFileSync(inPath);
  const info = wavInfo(src);
  const { channels, sampleRate } = decodeWav(src);

  let outChannels = channels;
  let latency = 0;
  if (!opt.bypass) {
    const engine = new ValveEngine({
      sampleRate,
      channels: channels.length,
      maxBlockSize: Math.max(16, Math.min(8192, opt.chunk)),
    });
    engine.setParams(opt.params);
    latency = engine.latencySamples;
    const res = engine.processBuffer(channels, { chunkFrames: opt.chunk });
    outChannels = res.channels;
    engine.destroy();
  }

  const bytes = encodeWav(outChannels, sampleRate, opt.format);
  writeFileSync(outPath, bytes);

  const peakOf = (chs) => {
    let p = 0;
    for (const c of chs) for (const v of c) p = Math.max(p, Math.abs(v));
    return p;
  };
  const db = (v) => (v > 0 ? (20 * Math.log10(v)).toFixed(2) : '-inf');

  console.log(`[render] ${inPath} → ${outPath}`);
  console.log(`  输入 ${info.frames} 帧 · ${info.sampleRate} Hz · ${info.channels}ch · ${info.bitsPerSample}-bit ${info.format}`);
  console.log(`  输出 ${outChannels[0].length} 帧 · ${bytes.length} B · ${opt.format} · 峰值 ${db(peakOf(outChannels))} dBFS`);
  console.log(`  处理 ${opt.bypass ? '旁通（只验容器往返）' : JSON.stringify(opt.params)} · 延迟 ${latency} 样本`);
}

main().catch((err) => {
  console.error('[render-wav] 失败：', err && err.message ? err.message : err);
  process.exit(1);
});
