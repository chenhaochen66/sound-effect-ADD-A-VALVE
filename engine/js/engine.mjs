// ============================================================================
//  add-a-valve engine · 核心门面（同步处理 + 计量）
// ----------------------------------------------------------------------------
//  本文件只做「调度 + 内存搬运 + 错误映射」，不含任何 DSP：
//    · 上游 DSP   upstream/src/dsp/ValveProcessor.cpp   （verbatim 编译进 wasm）
//    · 上游计量   upstream/src/audio/Metering.cpp        （verbatim 编译进 wasm）
//    · 过采样/滤波 JUCE 8.0.8                           （verbatim，L1）
//  会改变采样值的代码 0 行；边界由 build/check-boundary.mjs 机器校验。
//
//  对外契约（见 README.md / index.d.ts）：
//    import { loadEngineModule, ValveEngine } from 'add-a-valve-engine'
// ============================================================================
import { instantiate } from './wasm-loader.mjs';

/** 本库语义化版本 */
export const AAV_VERSION = '1.0.0';

/** 期望的 wasm ABI 版本（与 wasm 内 kAbiVersion 一致，加载时强校验） */
export const AAV_ABI_VERSION = 5;

/** 参数默认值（与上游 ValveParameters 初值一致） */
export const DEFAULT_PARAMS = Object.freeze({
  drive: 0.25,      // 0..1   进入非线性的程度
  character: 0.35,  // 0..1   对称 tanh ↔ 非对称偏置 的混合
  warmth: 0.25,     // 0..1   高频柔化（18000 → 5500 Hz 一阶低通）
  mix: 1.0,         // 0..1   干湿比
  output: 0.0,      // -24..+24 dB  末级补偿增益
});

/** 参数合法区间（setParams 会自动 clamp 到这里） */
export const PARAM_RANGE = Object.freeze({
  drive: [0, 1], character: [0, 1], warmth: [0, 1], mix: [0, 1], output: [-24, 24],
});

/** 旧名，保留兼容 */
export const LINEAR_RANGE = PARAM_RANGE;

const PARAM_KEYS = Object.freeze(Object.keys(PARAM_RANGE));

/** 错误码（与 wasm 侧 enum AavError 一一对应） */
export const AAV_ERROR = Object.freeze({
  OK: 0,
  INVALID_PARAMS: 1,
  NO_INSTANCE: 2,
  MAX_INSTANCES: 3,
  BLOCK_TOO_LARGE: 4,
  NO_BUFFER: 5,
  NOT_READY: 6,
  NOT_FINITE: 7,   // 处理链内部发散：该块已被静音，不是致命错误
});

const ERROR_NAME = Object.freeze(
  Object.fromEntries(Object.entries(AAV_ERROR).map(([name, code]) => [code, name])));

/** 引擎错误：带数值码与触发它的 ABI 函数名 */
export class EngineError extends Error {
  /**
   * @param {string} op 触发错误的操作名（ABI 函数名或 JS 方法名）
   * @param {number} code AAV_ERROR 中的码
   * @param {string} [detail] 附加说明（如越界的参数名）
   */
  constructor(op, code, detail) {
    const name = ERROR_NAME[code] || `UNKNOWN(${code})`;
    super(`[add-a-valve] ${op} 失败：${name}${detail ? ` · ${detail}` : ''}`);
    this.name = 'EngineError';
    this.op = op;
    this.code = code;
    this.codeName = name;
    if (detail) this.detail = detail;
  }
}

const dBToGain = (db) => (db <= -100 ? 0 : Math.pow(10, db / 20));

let sharedExports = null;
let sharedSourceKey = null;

/**
 * 载入 wasm（整个进程/页面只载入一次）。多个 ValveEngine 共享同一 wasm 实例，
 * 各自持有独立的 handle（实例池容量见 ValveEngine.maxInstances）。
 *
 * 幂等：同一个 URL/路径重复调用不会再实例化一份（避免泄漏整份 wasm 内存）。
 * 传二进制（ArrayBuffer/Uint8Array）时每次都会重新实例化。
 *
 * @param {string|URL|ArrayBuffer|ArrayBufferView|Response} source
 * @returns {Promise<object>} wasm 导出对象
 */
export async function loadEngineModule(source) {
  const key = typeof source === 'string' || source instanceof URL ? String(source) : null;
  if (sharedExports && key !== null && key === sharedSourceKey) return sharedExports;
  sharedExports = await instantiate(source);
  sharedSourceKey = key;
  return sharedExports;
}

export class ValveEngine {
  /**
   * @param {{sampleRate?:number, channels?:1|2, maxBlockSize?:number}} [options]
   * @throws {EngineError} 未先 loadEngineModule，或实例池已满 / 参数越界
   * @example
   * await loadEngineModule('./dist/addavalve.wasm');
   * const e = new ValveEngine({ sampleRate: 48000, channels: 2, maxBlockSize: 512 });
   * const { channels } = e.processBuffer([new Float32Array(left), new Float32Array(right)]);
   * e.destroy();
   */
  constructor({ sampleRate = 48000, channels = 2, maxBlockSize = 512 } = {}) {
    if (!sharedExports) throw new EngineError('loadEngineModule', AAV_ERROR.NOT_READY, '先 await loadEngineModule(wasm 来源)');
    this.ex = sharedExports;
    this.channels = channels === 1 ? 1 : 2;
    this.maxBlockSize = Math.max(16, Math.min(8192, maxBlockSize | 0));
    this.sampleRate = sampleRate;

    this.handle = this.ex.aav_create(this.channels, this.sampleRate, this.maxBlockSize);
    if (this.handle < 0)
      throw new EngineError('aav_create', this.ex.aav_last_error() || AAV_ERROR.NO_INSTANCE);

    this.diverged = false;   // 自创建以来是否发生过「处理链发散」（见 AAV_ERROR.NOT_FINITE）
    this.params = { ...DEFAULT_PARAMS };
    this._pendingParams = { ...DEFAULT_PARAMS };
    this.setParams(this.params);

    this._interleaved = new Float32Array(this.maxBlockSize * this.channels);
    this._inPtr = 0;
    this._meterPtr = 0;
    this._allocScratch();
  }

  /** 中转缓冲由 wasm 侧持有（C++ 里 new[]），JS 不手算内存偏移 */
  _allocScratch() {
    const floats = this.maxBlockSize * this.channels;
    this._inPtr = this.ex.aav_scratch(this.handle, floats);
    this._check('aav_scratch', this._inPtr !== 0);
    this._meterPtr = this.ex.aav_meter_ptr(this.handle);
    this._check('aav_meter_ptr', this._meterPtr !== 0);
  }

  /**
   * 读 wasm 侧最近一次错误码，非 0 就抛 EngineError。
   * 说明：void 返回的 ABI 无法用返回值表达失败，所以每次调用后查一次（开销可忽略）。
   */
  _check(op, ok = true) {
    const code = this.ex.aav_last_error ? this.ex.aav_last_error() : AAV_ERROR.OK;
    // 发散不是致命错误：lib 已经把该块静音并复位了处理器，这里只记标记让宿主能查。
    if (code === AAV_ERROR.NOT_FINITE) { this.diverged = true; return; }
    if (code !== AAV_ERROR.OK) throw new EngineError(op, code);
    if (!ok) throw new EngineError(op, AAV_ERROR.NO_BUFFER);
  }

  /** 自创建以来是否发生过发散（发生时该块被静音，处理器已复位） */
  get hasDiverged() { return this.diverged || (this.ex.aav_diverged ? this.ex.aav_diverged(this.handle) === 1 : false); }

  /** 期望的 ABI 版本 */
  get abiVersion() { return this.ex.aav_abi_version ? this.ex.aav_abi_version() : 0; }

  /** 采样率 / 块大小变化时重新准备（保留当前参数） */
  prepare(sampleRate, maxBlockSize = this.maxBlockSize) {
    const prevMax = this.maxBlockSize;
    const prevRate = this.sampleRate;
    const block = Math.max(16, Math.min(8192, maxBlockSize | 0));

    this.sampleRate = sampleRate;
    this.maxBlockSize = block;
    const ok = this.ex.aav_prepare(this.handle, this.sampleRate, this.maxBlockSize);
    if (!ok || (this.ex.aav_last_error && this.ex.aav_last_error() !== AAV_ERROR.OK)) {
      // 回滚到旧值，避免对象与 wasm 不一致
      this.sampleRate = prevRate;
      this.maxBlockSize = prevMax;
      this._check('aav_prepare', false);
    }

    this._interleaved = new Float32Array(this.maxBlockSize * this.channels);
    this._allocScratch();
    this.setParams(this.params);
    return this;
  }

  /**
   * 设置参数（可只给一部分；自动 clamp 到 PARAM_RANGE；未知键忽略）
   * @param {Partial<{drive:number,character:number,warmth:number,mix:number,output:number}>} [next]
   * @throws {EngineError} INVALID_PARAMS（值不是有限数）
   */
  setParams(next = {}) {
    const p = { ...this.params };
    for (const key of PARAM_KEYS) {
      if (!(key in next) || next[key] === undefined) continue;
      const v = Number(next[key]);
      if (!Number.isFinite(v)) throw new EngineError('setParams', AAV_ERROR.INVALID_PARAMS, `${key}=${next[key]}`);
      const [lo, hi] = PARAM_RANGE[key];
      p[key] = Math.min(hi, Math.max(lo, v));
    }
    this.params = p;
    this.ex.aav_set_params(this.handle, p.drive, p.character, p.warmth, p.mix, p.output);
    this._check('aav_set_params');
    return this;
  }

  /** 清空处理器内部状态（不重置参数） */
  reset() {
    this.ex.aav_reset(this.handle);
    this._check('aav_reset');
    return this;
  }

  /** 引擎延迟（样本，分数值，宿主用它对齐干路） */
  get latencySamples() { return this.ex.aav_latency(this.handle); }
  get latencySeconds() { return this.latencySamples / this.sampleRate; }
  /** 单块最大帧数 */
  get maxBlock() { return this.ex.aav_max_block(this.handle); }

  /** 存活实例数（全进程） */
  static get instanceCount() { return sharedExports ? sharedExports.aav_instance_count() : 0; }
  /** 实例池容量 */
  static get maxInstances() { return sharedExports ? sharedExports.aav_max_instances() : 0; }

  /**
   * 处理一段交织音频（原地写回）
   * @param {Float32Array} interleaved 长度 ≥ frames*channels
   * @param {number} frames 帧数，必须 ≤ maxBlockSize
   * @returns {{rms:[number,number], peak:[number,number], clipped:boolean}} 本块统计
   */
  processInterleaved(interleaved, frames) {
    const need = frames * this.channels;
    if (!Number.isInteger(frames) || frames <= 0)
      throw new EngineError('processInterleaved', AAV_ERROR.INVALID_PARAMS, `frames=${frames}`);
    if (frames > this.maxBlockSize)
      throw new EngineError('processInterleaved', AAV_ERROR.BLOCK_TOO_LARGE, `${frames} > ${this.maxBlockSize}`);
    if (interleaved.length < need)
      throw new EngineError('processInterleaved', AAV_ERROR.NO_BUFFER, `长度 ${interleaved.length} < ${need}`);

    new Float32Array(this.ex.memory.buffer, this._inPtr, need).set(interleaved.subarray(0, need));

    this.ex.aav_process_interleaved(this.handle, this._inPtr, frames);
    this._check('aav_process_interleaved');

    // 处理期间 wasm 堆可能增长 → 旧视图全部 detach，输出与计量都要重新取
    const outView = new Float32Array(this.ex.memory.buffer, this._inPtr, need);
    interleaved.set(outView, 0);

    const m = new Float32Array(this.ex.memory.buffer, this._meterPtr, 5);
    return { rms: [m[0], m[1]], peak: [m[2], m[3]], clipped: m[4] > 0.5 };
  }

  /**
   * 处理 plana 音频（每声道一个 Float32Array），原地写回
   * @param {Float32Array[]} channels
   * @param {number} frames
   * @returns {{rms:[number,number], peak:[number,number], clipped:boolean}}
   */
  processPlana(channels, frames) {
    const ch = Math.min(this.channels, channels.length);
    const buf = this._interleaved;
    const stride = this.channels;
    for (let i = 0; i < frames; i++)
      for (let c = 0; c < stride; c++)
        buf[i * stride + c] = c < ch ? channels[c][i] : 0;

    const meter = this.processInterleaved(buf, frames);

    for (let i = 0; i < frames; i++)
      for (let c = 0; c < ch; c++)
        channels[c][i] = buf[i * stride + c];

    return meter;
  }

  /**
   * 离线整段处理（按 maxBlockSize 自动分块，任意长度）
   * @param {Float32Array[]} channels
   * @param {{chunkFrames?:number}} [options]
   * @returns {{channels:Float32Array[], meter:{peak:number[],rms:number[],rmsDb:number[],peakDb:number[],clipped:boolean,samples:number}}}
   */
  processBuffer(channels, { chunkFrames = this.maxBlockSize } = {}) {
    const frames = channels[0].length;
    const out = channels.map((c) => new Float32Array(c));
    const step = Math.max(16, Math.min(chunkFrames, this.maxBlockSize));
    const stats = { peak: [0, 0], rmsAccum: [0, 0], samples: 0, clipped: false };

    for (let offset = 0; offset < frames; offset += step) {
      const n = Math.min(step, frames - offset);
      const views = out.map((c) => c.subarray(offset, offset + n));
      const m = this.processPlana(views, n);
      stats.peak[0] = Math.max(stats.peak[0], m.peak[0]);
      stats.peak[1] = Math.max(stats.peak[1], m.peak[1]);
      stats.rmsAccum[0] += m.rms[0] ** 2 * n;
      stats.rmsAccum[1] += m.rms[1] ** 2 * n;
      stats.samples += n;
      stats.clipped = stats.clipped || m.clipped;
    }

    stats.rms = stats.samples > 0
      ? [Math.sqrt(stats.rmsAccum[0] / stats.samples), Math.sqrt(stats.rmsAccum[1] / stats.samples)]
      : [0, 0];
    stats.rmsDb = stats.rms.map((v) => (v > 0 ? 20 * Math.log10(v) : -Infinity));
    stats.peakDb = stats.peak.map((v) => (v > 0 ? 20 * Math.log10(v) : -Infinity));
    return { channels: out, meter: stats };
  }

  /**
   * 便捷：把 rms 换算成 VU 表用的 dB（一阶移动平均，tau 秒）
   * @param {number} rms
   * @param {number} [tauSeconds=0.3]
   * @param {number} [previousDb=-60]
   * @param {number} [sampleRate=48000] 旧实现写死 48000，现可指定
   */
  static rmsToVuDb(rms, tauSeconds = 0.3, previousDb = -60, sampleRate = 48000) {
    const db = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    const target = Number.isFinite(db) ? db : -60;
    return previousDb + (target - previousDb) * (1 - Math.exp(-1 / (tauSeconds * sampleRate)));
  }

  /** 释放 wasm 侧实例（必须调用，实例池只有 8 个槽） */
  destroy() {
    if (this.handle >= 0) {
      this.ex.aav_destroy(this.handle);
      this.handle = -1;
    }
  }
}

export { dBToGain };

