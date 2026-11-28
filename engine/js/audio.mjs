// ============================================================================
//  audio.mjs — 浏览器侧封装：把 wasm 引擎接进 WebAudio 图
//   · 一行接入：const node = await createValveNode(ctx, { wasmUrl, params })
//   · 计量：node.onMeter = ({rms, peak, clipped}) => {}
//   · 参数：node.setParams({drive, character, warmth, mix, output})
//   · 离线：renderValveOffline(audioBuffer, params, opts) → 处理后的 AudioBuffer
// ============================================================================
import { loadWasmBinary } from './wasm-loader.mjs';

const WORKLET_NAME = 'add-a-valve';

/** 确保 worklet 已注册（同一 ctx 只注册一次） */
export async function ensureWorklet(ctx, { workletUrl = './engine/addavalve-worklet.js' } = {}) {
  if (!ctx.__aavWorkletLoaded) {
    await ctx.audioWorklet.addModule(workletUrl);
    ctx.__aavWorkletLoaded = true;
  }
  return true;
}

export class ValveAudioNode {
  constructor(ctx, node, wasmExports) {
    this.ctx = ctx;
    this.node = node;
    this.ex = wasmExports;
    this.input = node;      // 可当作普通节点串联
    this.output = node;
    this.meter = { rms: [0, 0], peak: [0, 0], clipped: false };
    this.info = null;          // worklet 就绪后回填 {latency, maxBlock, sampleRate}
    this.onMeter = null;
    node.port.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'meter') {
        this.meter = { rms: msg.rms, peak: msg.peak, clipped: msg.clipped };
        if (this.onMeter) this.onMeter(this.meter);
      } else if (msg.type === 'ready') {
        this.info = { latency: msg.latency, maxBlock: msg.maxBlock, sampleRate: msg.sampleRate };
      } else if (msg.type === 'error') {
        console.error('[add-a-valve worklet]', msg.message);
      }
    };
  }

  setParams(params) {
    this.node.port.postMessage({ type: 'params', params });
    return this;
  }

  /** 用引擎自带测量把 rms 换算成 dBFS（-inf → -100） */
  get rmsDb() {
    return this.meter.rms.map((v) => (v > 0 ? 20 * Math.log10(v) : -100));
  }

  get peakDb() {
    return this.meter.peak.map((v) => (v > 0 ? 20 * Math.log10(v) : -100));
  }

  connect(destination) { this.node.connect(destination); return this; }
  disconnect() { this.node.disconnect(); return this; }

  dispose() { try { this.node.disconnect(); } catch { /* 已断开 */ } }
}

/**
 * 创建引擎节点。source 连到返回的 node，node 连到 destination。
 * @param {AudioContext} ctx
 * @param {{wasmUrl?:string, workletUrl?:string, params?:object}} options
 */
export async function createValveNode(ctx, { wasmUrl = './engine/addavalve.wasm', workletUrl = './engine/addavalve-worklet.js', params = {} } = {}) {
  await ensureWorklet(ctx, { workletUrl });
  const wasmBytes = await loadWasmBinary(wasmUrl);

  const node = new AudioWorkletNode(ctx, WORKLET_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { wasmBytes, params },
  });

  return new ValveAudioNode(ctx, node, null);
}

/**
 * 离线渲染：任意 AudioBuffer 过一遍引擎（用于导出/预览渲染）
 * 说明：走的是同一个 wasm（同一份上游 DSP），只是不实时。
 */
export async function renderValveOffline(audioBuffer, params = {}, { wasmUrl = './engine/addavalve.wasm', moduleLoader } = {}) {
  const loader = moduleLoader || (await import('./engine.mjs'));
  if (!loader.__loaded) {
    await loader.loadEngineModule(wasmUrl);
    loader.__loaded = true;
  }
  const engine = new loader.ValveEngine({
    sampleRate: audioBuffer.sampleRate,
    channels: Math.min(2, audioBuffer.numberOfChannels),
    maxBlockSize: 512,
  });
  engine.setParams(params);

  const channels = [];
  for (let c = 0; c < engine.channels; c++) {
    channels.push(new Float32Array(audioBuffer.getChannelData(Math.min(c, audioBuffer.numberOfChannels - 1))));
  }
  const { channels: processed, meter } = engine.processBuffer(channels, { chunkFrames: 512 });

  const out = new AudioBuffer({
    length: audioBuffer.length,
    numberOfChannels: processed.length,
    sampleRate: audioBuffer.sampleRate,
  });
  processed.forEach((data, i) => out.copyToChannel(data, i));
  engine.destroy();

  return { buffer: out, meter };
}
