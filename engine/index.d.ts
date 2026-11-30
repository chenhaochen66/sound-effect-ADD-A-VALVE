// ============================================================================
//  add-a-valve-engine · TypeScript 类型声明（index.d.ts）
//  纯声明文件：无运行时代码，无 default 导出。
//  覆盖三个公开入口：
//    · 包入口 "."        → js/engine.mjs       ValveEngine / 参数 / 错误码 / 计量
//    · 子路径 "./audio"  → js/audio.mjs        WebAudio 接入：createValveNode / renderValveOffline
//    · 子路径 "./loader" → js/wasm-loader.mjs  wasm 载入与实例化
//  说明：
//    1) ValveParams 全文件仅此一份声明，audio 段直接复用（不复制重复定义）。
//    2) 子路径类型在 package.json 的 exports 里把 "./audio" / "./loader" 指向本文件即可生效。
//    3) 依赖 DOM 类型（AudioContext / AudioWorkletNode / AudioBuffer / WebAssembly），
//       下面用 reference lib 兜底，Node 环境也能通过类型检查。
// ============================================================================
/// <reference lib="dom" />

/** 库语义化版本号；字面量类型，便于编译期比对。 */
export const AAV_VERSION: '1.0.0';

/** JS 层与 wasm 约定的 ABI 版本号；wasm 侧 aav_abi_version() 必须与之一致。 */
export const AAV_ABI_VERSION: 4;

/** 五档阀门参数：drive/character/warmth/mix 为 0..1 归一值，output 为 dB。 */
export interface ValveParams {
    /** 进入非线性的程度，0..1。 */
    drive: number;
    /** 对称 tanh ↔ 非对称偏置的混合量，0..1。 */
    character: number;
    /** 高频柔化强度，0..1（18000 → 5500 Hz 一阶低通）。 */
    warmth: number;
    /** 干湿比，0..1（1 = 全湿）。 */
    mix: number;
    /** 输出增益，单位 dB，范围 -24..+24。 */
    output: number;
}

/** ValveParams 的键名联合类型，用于遍历/局部更新参数。 */
export type ValveParamKey = 'drive' | 'character' | 'warmth' | 'mix' | 'output';

/** 出厂默认参数（冻结对象，直接用作初始值）。 */
export const DEFAULT_PARAMS: Readonly<ValveParams>;

/** 每个参数的合法区间 [最小, 最大]，setParams 会按其钳制。 */
export const PARAM_RANGE: Readonly<Record<ValveParamKey, readonly [number, number]>>;

/** PARAM_RANGE 的别名（历史名，保留兼容）。 */
export const LINEAR_RANGE: Readonly<Record<ValveParamKey, readonly [number, number]>>;

/** wasm 侧错误码常量表，数值与 C++ 的 AavError 枚举一一对应。 */
export const AAV_ERROR: Readonly<{ OK: 0; INVALID_PARAMS: 1; NO_INSTANCE: 2; MAX_INSTANCES: 3; BLOCK_TOO_LARGE: 4; NO_BUFFER: 5; NOT_READY: 6; NOT_FINITE: 7 }>;

/** wasm 错误码的联合字面量类型（0 = OK，1..6 见 AAV_ERROR）。 */
export type AavErrorCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * 引擎抛出的结构化错误；除 message 外还带着 wasm 错误码，便于分支处理。
 * @param op 触发操作名，如 'create' / 'process'
 * @param code wasm 错误码，见 AAV_ERROR
 */
export class EngineError extends Error {
    /** 数字错误码，见 AAV_ERROR。 */
    readonly code: AavErrorCode;
    /** 错误码的可读名，如 'INVALID_PARAMS'。 */
    readonly codeName: string;
    /** 触发该错误的操作名。 */
    readonly op: string;
    /** 附加说明（如越界的参数名），可能为空。 */
    readonly detail?: string;
    /**
     * @param op 触发操作名
     * @param code wasm 错误码
     * @param detail 附加说明
     */
    constructor(op: string, code: AavErrorCode, detail?: string);
}

/** 一次处理后的计量快照：[左, 右] 双声道数值。 */
export interface MeterSnapshot {
    /** 双声道 RMS（线性幅度）。 */
    rms: [number, number];
    /** 双声道峰值（线性幅度）。 */
    peak: [number, number];
    /** 本次处理是否发生削波。 */
    clipped: boolean;
}

/** 整段离线处理的结果：处理后的声道数据 + 汇总计量。 */
export interface BufferResult {
    /** 处理后的各声道数据（长度与输入一致）。 */
    channels: Float32Array[];
    /** 整段汇总计量。 */
    meter: { peak: [number, number]; rms: [number, number]; rmsDb: [number, number]; peakDb: [number, number]; clipped: boolean; samples: number };
}

/** ValveEngine 的构造选项；省略时按 48000 Hz / 双声道 / 512 帧块。 */
export interface EngineOptions {
    /** 采样率，默认 48000。 */
    sampleRate?: number;
    /** 声道数，默认 2。 */
    channels?: 1 | 2;
    /** 单块最大帧数，默认 512（会被钳制到 16..8192）。 */
    maxBlockSize?: number;
}

/** 可被载入的 wasm 来源：URL / 本地路径字符串 / 二进制 / fetch 的 Response。 */
export type WasmSource = string | URL | ArrayBuffer | ArrayBufferView | Response | Uint8Array;

/**
 * wasm 实例的导出面：只列出 JS 层真正调用到的符号，签名按 C++ 导出（int/float/double 均为 number，
 * float* / float[] 均为 wasm 线性内存里的字节偏移 number）。
 */
export interface AavWasmExports {
    /** 创建实例，成功返回 handle（0..7），失败返回 -1。 */
    aav_create(channels: number, sampleRate: number, maxBlockSize: number): number;
    /** 销毁实例并释放其缓冲。 */
    aav_destroy(handle: number): void;
    /** 重新准备（采样率/块大小变化时），成功返回 1。 */
    aav_prepare(handle: number, sampleRate: number, maxBlockSize: number): number;
    /** 清空内部状态（滤波器与计量累加），用于 seek 或换曲。 */
    aav_reset(handle: number): void;
    /** 返回处理延迟（采样数）。 */
    aav_latency(handle: number): number;
  /** 限幅器是否开启（1 = 开，默认）。 */
  aav_limiter_enabled(handle: number): number;
  /** 开关限幅器并设 ceiling（dBFS，[-24, 0]，默认 -0.3）。关闭不改变延迟。 */
  aav_set_limiter(handle: number, enabled: number, ceilingDb: number): void;
  /** 限幅器自身贡献的延迟（样本，1.5 ms）。 */
  aav_limiter_latency(handle: number): number;
  /** 最近一块的最大衰减（正数 dB，0 = 没压）。 */
  aav_limiter_reduction(handle: number): number;
    /** 写入五档参数（归一值 + output dB）。 */
    aav_set_params(handle: number, drive: number, character: number, warmth: number, mix: number, outputDb: number): void;
    /** 返回该实例的块上限（帧）。 */
    aav_max_block(handle: number): number;
    /** 返回该实例 plana 工作缓冲第 0 声道的偏移（直接读写 wasm 内存，避免拷贝）。 */
    aav_buffer(handle: number): number;
    /** 原地处理交织音频；ptr 为 wasm 内存偏移，frames 为帧数。 */
    aav_process_interleaved(handle: number, ptr: number, frames: number): void;
    /** 把最近一次计量写进外部缓冲（5 个 float）。 */
    aav_meter(handle: number, out: number): void;
    /** 申请/复用中转缓冲，返回 wasm 内存偏移（失败返回 0）。 */
    aav_scratch(handle: number, floats: number): number;
    /** 返回计量输出缓冲的偏移（5 个 float：rmsL,rmsR,peakL,peakR,clipped）。 */
    aav_meter_ptr(handle: number): number;
    /** 返回最近一次导出的错误码，用于判定 void 返回值的静默失败（0 = OK）。 */
    aav_last_error(): number;
    /** 返回当前存活实例数。 */
    aav_instance_count(): number;
    /** 返回实例池上限（固定 8）。 */
    aav_max_instances(): number;
    /** 返回 wasm 侧 ABI 版本号，用于和 AAV_ABI_VERSION 比对。 */
    aav_abi_version(): number;
    /** 该实例自创建以来是否发生过发散（1 = 是）。 */
    aav_diverged(handle: number): number;
    /** 最近一次导出调用的错误码（0 = 成功）；void 导出靠它判定失败。 */
    aav_last_error(): number;
    /** 当前存活实例数。 */
    aav_instance_count(): number;
    /** 实例池容量（当前实现为 8）。 */
    aav_max_instances(): number;
    /** 库版本：主版本号。 */
    aav_version_major(): number;
    /** 库版本：次版本号。 */
    aav_version_minor(): number;
    /** 库版本：修订号。 */
    aav_version_patch(): number;
    // ---- 编辑工作区（离线编辑，全局单例；不参与实时音频线程）----
    /** 预留 channels × frames 的编辑工作区（只增不减），返回可容纳帧数，0 = 失败。 */
    aav_edit_reserve(channels: number, frames: number): number;
    /** 第 channel 声道在工作区里的起始指针（wasm 内存偏移）。 */
    aav_edit_ptr(channel: number): number;
    /** 工作区当前可容纳帧数。 */
    aav_edit_capacity(): number;
    /** 编辑层最近一次错误码（0 = 成功）。 */
    aav_edit_last_error(): number;
    /** 淡入/淡出 [start,end)；fadeIn ≠ 0 为淡入。成功返回 1。 */
    aav_edit_fade(channels: number, frames: number, start: number, end: number, fadeIn: number): number;
    /** 增益（dB）作用于 [start,end)；|db| ≤ 96 且 db ≠ 0。成功返回 1。 */
    aav_edit_gain_db(channels: number, frames: number, start: number, end: number, db: number): number;
    /** 峰值 max|x| over [start,end)；失败返回 -1。 */
    aav_edit_peak(channels: number, frames: number, start: number, end: number): number;
    /** 裁剪到 [start,end)，返回新帧数（结果在工作区 [0,newFrames)）。 */
    aav_edit_trim(channels: number, frames: number, start: number, end: number): number;
    /** 删除 [start,end)，返回新帧数（结果在工作区 [0,newFrames)）。 */
    aav_edit_remove(channels: number, frames: number, start: number, end: number): number;
    // ---- 字节 arena + WAV（离线编解码；与编辑工作区共享声道缓冲）----
    /** 字节 arena 起始指针（wasm 内存偏移）；为空返回 0。 */
    aav_bytes_ptr(): number;
    /** 字节 arena 当前容量。 */
    aav_bytes_capacity(): number;
    /** 最近一次编码产生的字节数。 */
    aav_bytes_len(): number;
    /** 让 arena 至少容纳 n 字节（解码前写入文件字节用）。 */
    aav_bytes_reserve(n: number): number;
    /** 把编辑工作区封成 WAV；format 0=pcm16 1=pcm24 2=pcm32 3=float32。返回字节数。 */
    aav_wav_encode(channels: number, frames: number, sampleRate: number, format: number): number;
    /** 只解析头部，返回帧数（不碰工作区）。 */
    aav_wav_probe(byteLen: number): number;
    /** 解析 arena 里的 WAV 写进工作区；返回帧数。 */
    aav_wav_decode(byteLen: number): number;
    /** 最近一次解析得到的声道数 / 采样率 / 位深 / 格式（1=PCM 3=FLOAT）。 */
    aav_wav_channels(): number;
    aav_wav_sample_rate(): number;
    aav_wav_bits(): number;
    aav_wav_tag(): number;
    /** WAV 层最近一次错误码（0 = 成功）。 */
    aav_wav_last_error(): number;
    /** wasi-reactor 的初始化钩子，存在时由加载器调用一次。 */
    _initialize?(): void;
    /** wasm 线性内存；堆增长后 buffer 会被 detach，需重新建立视图。 */
    memory: WebAssembly.Memory;
}

/**
 * 载入并实例化 wasm，成功后所有 ValveEngine 共用这一份实例（各自持有 handle）。
 * @param source wasm 来源：URL、本地路径、ArrayBuffer、Response 等
 */
export function loadEngineModule(source: WasmSource): Promise<AavWasmExports>;

/**
 * 阀门引擎门面：构造后即可 process，参数经 setParams 更新。
 *
 * @example
 * ```ts
 * import { loadEngineModule, ValveEngine } from 'add-a-valve-engine';
 *
 * await loadEngineModule('./engine/addavalve.wasm');   // 只需载入一次
 * const engine = new ValveEngine({ sampleRate: 48000, channels: 2, maxBlockSize: 512 });
 *
 * engine.setParams({ drive: 0.6, warmth: 0.4 });
 * const block = new Float32Array(512 * 2);              // 长度 = frames * channels
 * const meter = engine.processInterleaved(block, 512);
 * console.log(meter.clipped, engine.latencySamples);
 *
 * engine.destroy();
 * ```
 */
export class ValveEngine {
    /** 构造引擎；每个实例占用 wasm 侧一个 handle（最多 8 个并存）。 */
    constructor(options?: EngineOptions);
    /** 声道数，构造时确定不可变。 */
    readonly channels: 1 | 2;
    /** 当前块上限（帧），会被钳制到 16..8192。 */
    maxBlockSize: number;
    /** 当前采样率，prepare 后更新。 */
    sampleRate: number;
    /** 当前五档参数（已按 PARAM_RANGE 钳制）。 */
    params: ValveParams;
    /** wasm 侧实例句柄；destroy 后为 -1。 */
    handle: number;
    /** 处理延迟（采样数）。 */
    get latencySamples(): number;
    /** 处理延迟换算成秒（latencySamples / sampleRate）。 */
    get latencySeconds(): number;
    /** 引擎报告的块上限（帧）。 */
    get maxBlock(): number;
    /** 自创建以来是否发生过处理链发散（发生时该块被静音、处理器已复位）。 */
    get hasDiverged(): boolean;
    /** 当前 wasm 实例的 ABI 版本号。 */
    get abiVersion(): number;
    /** 采样率 / 块大小变化时重新准备，保留已设参数。 */
    prepare(sampleRate: number, maxBlockSize?: number): this;
    /** 局部更新参数，未提供的键沿用当前值，越界值自动钳制。 */
    setParams(next?: Partial<ValveParams>): this;
    /** 清空内部滤波器与计量状态（seek、换曲时调用）。 */
    reset(): this;
    /**
     * 原地处理交织音频，返回本次计量快照；frames 不得超过 maxBlockSize。
     * 输入契约：样本必须是有限值。入口会把 `NaN`/`±Infinity` 按 0 清洗（否则会永久污染
     * 过采样与非线性级的递归状态，表现为输出连续非有限）。
     */
    processInterleaved(interleaved: Float32Array, frames: number): MeterSnapshot;
    /** 原地处理 plana 音频（每声道一个 Float32Array），返回计量快照。 */
    processPlana(channels: Float32Array[], frames: number): MeterSnapshot;
    /** 离线整段处理，内部按 maxBlockSize 自动分块，返回新缓冲与汇总计量。 */
    processBuffer(channels: Float32Array[], options?: { chunkFrames?: number }): BufferResult;
    /** 把 RMS 做时间常数平滑后换算成 dB（tauSeconds 为时间常数，previousDb 为上一帧值）。 */
    static rmsToVuDb(rms: number, tauSeconds?: number, previousDb?: number, sampleRate?: number): number;
    /** 全进程序列存活的引擎实例数。 */
    static get instanceCount(): number;
    /** 实例池容量（当前为 8）。 */
    static get maxInstances(): number;
    /** 销毁 wasm 实例并释放句柄。 */
    destroy(): void;
}

/** dB 转线性增益；≤ -100 dB 直接返回 0。 */
export function dBToGain(db: number): number;

/**
 * 确保 worklet 已注册（同一 ctx 只 addModule 一次），返回是否就绪。
 * @param ctx AudioContext 或 OfflineAudioContext
 * @param options.workletUrl worklet 脚本地址
 */
export function ensureWorklet(ctx: BaseAudioContext, options?: { workletUrl?: string }): Promise<boolean>;

/** 实时计量数据；[左, 右] 双声道。 */
export interface ValveMeter {
    /** 双声道 RMS（线性幅度）。 */
    rms: [number, number];
    /** 双声道峰值（线性幅度）。 */
    peak: [number, number];
    /** 是否削波。 */
    clipped: boolean;
}

/** worklet 就绪后回填的引擎信息。 */
export interface ValveNodeInfo {
    /** 处理延迟（采样数）。 */
    latency: number;
    /** 块上限（帧）。 */
    maxBlock: number;
    /** 实际采样率。 */
    sampleRate: number;
}

/** 接进 WebAudio 图的阀门节点封装；input/output 均可直接当普通节点串联。 */
export class ValveAudioNode {
    /** 绑定的 AudioContext。 */
    ctx: AudioContext;
    /** 底层 AudioWorkletNode。 */
    node: AudioWorkletNode;
    /** 输入端口节点（等同 node）。 */
    input: AudioWorkletNode;
    /** 输出端口节点（等同 node）。 */
    output: AudioWorkletNode;
    /** 最近一次计量数据。 */
    meter: ValveMeter;
    /** worklet 就绪后的引擎信息，未就绪为 null。 */
    info: ValveNodeInfo | null;
    /** 每帧计量回调，赋 null 可取消。 */
    onMeter: ((meter: ValveMeter) => void) | null;
    /** 局部更新参数，越界值由 wasm 侧钳制。 */
    setParams(params: Partial<ValveParams>): this;
    /** 把当前 RMS 换算成 dBFS，无信号为 -100。 */
    get rmsDb(): [number, number];
    /** 把当前峰值换算成 dBFS，无信号为 -100。 */
    get peakDb(): [number, number];
    /** 连接到下游节点。 */
    connect(destination: AudioNode): this;
    /** 断开所有连接。 */
    disconnect(): this;
    /** 断开并释放节点资源。 */
    dispose(): void;
}

/**
 * 一行接入：创建已配好 wasm 与 worklet 的阀门节点，source 连 input、output 连 destination。
 *
 * @example
 * ```ts
 * import { createValveNode } from 'add-a-valve-engine';
 *
 * const ctx = new AudioContext();
 * await ctx.resume();
 *
 * const valve = await createValveNode(ctx, { params: { drive: 0.5 } });
 * valve.onMeter = (m) => console.log('rms', m.rms, 'clipped', m.clipped);
 *
 * const osc = new OscillatorNode(ctx);
 * osc.connect(valve.input);        // 进
 * valve.connect(ctx.destination);  // 出
 * osc.start();
 * ```
 */
export function createValveNode(ctx: AudioContext, options?: { wasmUrl?: string; workletUrl?: string; params?: Partial<ValveParams> }): Promise<ValveAudioNode>;

/**
 * 离线渲染：把任意 AudioBuffer 整段过一遍引擎，返回处理后的 AudioBuffer（用于导出/预览）。
 * @param audioBuffer 源缓冲
 * @param params 局部参数覆盖
 * @param options.wasmUrl wasm 地址；options.moduleLoader 可注入已载入的引擎模块（通常不传）
 */
export function renderValveOffline(audioBuffer: AudioBuffer, params?: Partial<ValveParams>, options?: { wasmUrl?: string; moduleLoader?: unknown }): Promise<{ buffer: AudioBuffer; meter: unknown }>;

/**
 * 把各种来源统一读成 wasm 二进制字节；浏览器走 fetch，Node 走 fs。
 * @param source URL、本地路径、ArrayBuffer、TypedArray 或 Response
 */
export function loadWasmBinary(source: WasmSource): Promise<Uint8Array>;

/**
 * 编译并实例化 wasm（自动补 WASI 桩），同时校验 aav_create 是否存在与 ABI 版本。
 * @param source wasm 来源，同 loadWasmBinary
 */
export function instantiate(source: WasmSource): Promise<AavWasmExports>;

/** 取最近一次 instantiate() 的导出面；未实例化时抛错。 */
export function getExports(): AavWasmExports;

// ============================================================================
//  编辑运算（子路径 "./edit" → js/edit.mjs → wasm 里的 lib/addavalve_edit.cpp）
//  这些函数会改变采样值，实现在 wasm 侧，JS 只做搬运与错误映射。
//  前置条件：先 await loadEngineModule(...)。
// ============================================================================

/** 编辑区间；省略即整段。 */
export interface EditRange {
    /** 起始帧，默认 0。 */
    start?: number;
    /** 结束帧（不含），默认声道长度。 */
    end?: number;
}

/** 淡变 / 增益的区间参数。 */
export interface FadeRange extends EditRange {
    /** true = 淡入（默认）。 */
    fadeIn?: boolean;
}

/** 增益的区间参数。 */
export interface GainRange extends EditRange {
    /** 增益量，dB；|db| ≤ 96 且不为 0。 */
    db: number;
}

/** 工作区当前可容纳帧数（只增不减）。 */
export function editCapacity(): number;

/** 淡入/淡出（原地）：position = i/(count-1)，首样本 0、末样本 1。 */
export function fadeRange(channels: Float32Array[], range?: FadeRange): Float32Array[];

/** 增益（原地，dB）。 */
export function applyGainDbToRange(channels: Float32Array[], range: GainRange): Float32Array[];

/** 区间峰值 max|x|。 */
export function peakOfRange(channels: Float32Array[], range?: EditRange): number;

/** 裁剪到 [start,end)，返回新数组。 */
export function trimToRange(channels: Float32Array[], start: number, end: number): Float32Array[];

/** 删除 [start,end) 并把尾部左移，返回新数组。 */
export function removeRange(channels: Float32Array[], start: number, end: number): Float32Array[];

// ============================================================================
//  WAV 容器（子路径 "./wav" → js/wav.mjs → wasm 里的 lib/addavalve_wav.cpp）
//  编码会限幅 + 取整（改采样值），因此实现在 wasm 侧；JS 只做搬运与错误映射。
//  前置条件：先 await loadEngineModule(...)。
// ============================================================================

/** 编码格式 id：0 = PCM16, 1 = PCM24, 2 = PCM32, 3 = IEEE float32 */
export const WAV_FORMAT: Readonly<{
    PCM16: 0; PCM24: 1; PCM32: 2; FLOAT32: 3;
    pcm16: 0; pcm24: 1; pcm32: 2; float32: 3;
}>;

/** WAV 头部信息。 */
export interface WavInfo {
    /** 声道数（1–2）。 */
    channels: number;
    /** 采样率。 */
    sampleRate: number;
    /** 帧数。 */
    frames: number;
    /** 位深：8/16/24/32/64。 */
    bitsPerSample: number;
    /** wFormatTag：1 = PCM，3 = IEEE float。 */
    tag: number;
    /** 'PCM' 或 'FLOAT'。 */
    format: 'PCM' | 'FLOAT';
}

/** 解码结果：采样 + 头部信息。注意 `channels` 这里是采样数组，声道数用 `channelCount`。 */
export interface WavDecodeResult {
    /** 解出的各声道采样。 */
    channels: Float32Array[];
    /** 声道数（与 `wavInfo().channels` 同义）。 */
    channelCount: number;
    /** 采样率。 */
    sampleRate: number;
    /** 帧数。 */
    frames: number;
    /** 位深：8/16/24/32/64。 */
    bitsPerSample: number;
    /** wFormatTag：1 = PCM，3 = IEEE float。 */
    tag: number;
    /** 'PCM' 或 'FLOAT'。 */
    format: 'PCM' | 'FLOAT';
}

/**
 * 把声道数据封成 WAV。
 * @param channels 1–2 声道，长度一致
 * @param sampleRate 采样率
 * @param format 0/pcm16 · 1/pcm24（默认）· 2/pcm32 · 3/float32；也接受 'wav24' / 'wav32f' 旧名
 * @returns 完整 WAV 字节
 */
export function encodeWav(channels: Float32Array[], sampleRate: number, format?: number | string): Uint8Array;

/**
 * 解析 WAV 字节（PCM 8/16/24/32 · float 32/64 · WAVE_FORMAT_EXTENSIBLE）。
 * @param bytes 文件字节
 */
export function decodeWav(bytes: Uint8Array | ArrayBuffer): WavDecodeResult;

/** 只读头部信息，不解码采样。 */
export function wavInfo(bytes: Uint8Array | ArrayBuffer): WavInfo;

/** 格式 id → 可读名（'PCM16' / 'PCM24' / 'PCM32' / 'FLOAT32'）。 */
export function formatName(id: number | string): string;
