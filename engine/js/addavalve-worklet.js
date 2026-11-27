// ============================================================================
//  addavalve-worklet.js — AudioWorklet 处理器（本库新增代码）
//  在音频线程里跑 wasm 里的上游 DSP（ValveProcessor.cpp verbatim 编译），
//  每 ~50ms 把计量结果（rms/peak/clip）送回主线程。
//  用法：audioWorklet.addModule('…/addavalve-worklet.js')
//        new AudioWorkletNode(ctx, 'add-a-valve', { processorOptions:{ wasmBytes, sampleRate, params } })
// ============================================================================

const METER_INTERVAL_BLOCKS = 20; // 128 帧 × 20 ≈ 53ms @48k

class AddAValveProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.ready = false;
    this.blockCount = 0;
    // 计量累加器：wasm 每 128 帧给一次「本块」统计，这里按 20 块合并后再上报，
    // 与上游 MeterPanel 每 30Hz consume 整个 FIFO 的语义一致（否则只看到最后一小块）
    this.acc = { sumSq: [0, 0], peak: [0, 0], frames: 0, clipped: false };
    this.params = { drive: 0.25, character: 0.35, warmth: 0.25, mix: 1, output: 0, ...(opts.params || {}) };

    try {
      this._boot(opts.wasmBytes);
      this.ready = true;
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
    }

    this.port.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'params') this.setParams(msg.params || {});
    };
  }

  _boot(wasmBytes) {
    const bytes = wasmBytes instanceof ArrayBuffer ? new Uint8Array(wasmBytes) : wasmBytes;
    const module = new WebAssembly.Module(bytes);
    const imports = {};
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.kind !== 'function') continue;
      imports[imp.module] = imports[imp.module] || {};
      imports[imp.module][imp.name] = () => 0;
    }
    this.instance = new WebAssembly.Instance(module, imports);
    this.ex = this.instance.exports;
    if (this.ex._initialize) this.ex._initialize();

    const maxBlock = 128;
    this.maxBlock = maxBlock;
    this.handle = this.ex.aav_create(2, sampleRate, maxBlock);
    if (this.handle < 0) throw new Error('wasm 实例创建失败');
    this.inPtr = this.ex.aav_scratch(this.handle, maxBlock * 2);
    this.meterPtr = this.ex.aav_meter_ptr(this.handle);
    this.setParams(this.params);
    this.ex.aav_reset(this.handle);
    // 把上游算出来的过采样延迟报给主线程（表盘上要显示真实值）
    this.port.postMessage({
      type: 'ready',
      latency: this.ex.aav_latency(this.handle),
      maxBlock,
      sampleRate,
    });
  }

  setParams(next) {
    this.params = { ...this.params, ...next };
    if (!this.ready || !this.ex) return;
    const p = this.params;
    this.ex.aav_set_params(this.handle, p.drive, p.character, p.warmth, p.mix, p.output);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!this.ready || !output || output.length === 0) return true;

    const frames = output[0].length;
    const mem = this.ex.memory.buffer;
    const buf = new Float32Array(mem, this.inPtr, frames * 2);

    const inL = input && input[0] ? input[0] : null;
    const inR = input && input.length > 1 ? input[1] : inL;

    for (let i = 0; i < frames; i++) {
      buf[i * 2] = inL ? inL[i] : 0;
      buf[i * 2 + 1] = inR ? inR[i] : 0;
    }

    this.ex.aav_process_interleaved(this.handle, this.inPtr, frames);

    const outBuf = new Float32Array(this.ex.memory.buffer, this.inPtr, frames * 2);
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    for (let i = 0; i < frames; i++) {
      outL[i] = outBuf[i * 2];
      if (outR) outR[i] = outBuf[i * 2 + 1];
    }

    if (++this.blockCount >= METER_INTERVAL_BLOCKS) {
      this.blockCount = 0;
      const m = new Float32Array(this.ex.memory.buffer, this.meterPtr, 5);
      const acc = this.acc;
      const n = Math.max(1, acc.frames);
      this.port.postMessage({
        type: 'meter',
        rms: [Math.sqrt(acc.sumSq[0] / n), Math.sqrt(acc.sumSq[1] / n)],
        peak: [acc.peak[0], acc.peak[1]],
        clipped: acc.clipped,
      });
      acc.sumSq = [0, 0]; acc.peak = [0, 0]; acc.frames = 0; acc.clipped = false;
    } else {
      // 累加本块统计（每块都会写一次 lastMeter）
      const m = new Float32Array(this.ex.memory.buffer, this.meterPtr, 5);
      const acc = this.acc;
      acc.sumSq[0] += m[0] * m[0] * frames;
      acc.sumSq[1] += m[1] * m[1] * frames;
      if (m[2] > acc.peak[0]) acc.peak[0] = m[2];
      if (m[3] > acc.peak[1]) acc.peak[1] = m[3];
      acc.frames += frames;
      acc.clipped = acc.clipped || m[4] > 0.5;
    }

    return true;
  }
}

registerProcessor('add-a-valve', AddAValveProcessor);
