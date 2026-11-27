// ============================================================================
//  add-a-valve engine · WAV 容器（L4 门面 → L2b lib/addavalve_wav.cpp）
// ----------------------------------------------------------------------------
//  为什么在库里：24-bit PCM 封装会限幅 + 取整（改采样值），解析要处理任意 chunk
//  顺序与 WAVE_FORMAT_EXTENSIBLE。放库里，浏览器 / Node / 未来原生产物导出的是
//  同一串字节。
//
//  字节级兼容：编码结果与上游桌面版 / 本页原 JS 编码器逐字节一致
//  （test/test-wav.mjs 保留那份 JS 编码器做参考实现对拍）。
//
//  用法：
//    import { loadEngineModule } from 'add-a-valve-engine';
//    import { encodeWav, decodeWav } from 'add-a-valve-engine/wav';
//    await loadEngineModule('./dist/addavalve.wasm');
//    const bytes = encodeWav(channels, 48000, 'wav24');   // Uint8Array
//    const { channels: ch, sampleRate } = decodeWav(bytes);
//
//  说明：解码只覆盖 WAV（PCM8/16/24/32 · float32/64 · EXTENSIBLE）。
//  FLAC/MP3 属于「编解码器」范畴，交给宿主（浏览器 decodeAudioData、
//  Node 端 ffmpeg、或未来插件式 codec 接口）。
// ============================================================================
import {
  exportsOf, checkCode, measureChannels, uploadChannels, AAV_ERROR, EngineError,
} from './internal.mjs';

/** 编码格式：既接受数字 id，也接受字符串名 */
export const WAV_FORMAT = Object.freeze({
  PCM16: 0,
  PCM24: 1,
  PCM32: 2,
  FLOAT32: 3,
  pcm16: 0,
  pcm24: 1,
  pcm32: 2,
  float32: 3,
});

const FORMAT_LABEL = ['PCM16', 'PCM24', 'PCM32', 'FLOAT32'];

function formatId(f) {
  if (typeof f === 'number') {
    if (Number.isInteger(f) && f >= 0 && f <= 3) return f;
    throw new EngineError('encodeWav', AAV_ERROR.INVALID_PARAMS, `format=${f}`);
  }
  const key = String(f);
  // 兼容页面旧的命名：wav24 / wav32f
  const alias = { wav16: 'pcm16', wav24: 'pcm24', wav32: 'pcm32', wav32f: 'float32' };
  const id = WAV_FORMAT[alias[key] || key];
  if (id === undefined)
    throw new EngineError('encodeWav', AAV_ERROR.INVALID_PARAMS, `未知格式 ${key}（可用 pcm16/pcm24/pcm32/float32）`);
  return id;
}

/**
 * 把声道数据封成 WAV。
 * @param {Float32Array[]} channels 1–2 声道，长度一致
 * @param {number} sampleRate 采样率
 * @param {number|string} [format=1] 0/pcm16 · 1/pcm24（默认）· 2/pcm32 · 3/float32
 * @returns {Uint8Array} 完整 WAV 字节
 */
export function encodeWav(channels, sampleRate, format = 1) {
  const op = 'encodeWav';
  const frames = measureChannels(channels, op);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0)
    throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, `sampleRate=${sampleRate}`);
  const id = formatId(format);

  const e = exportsOf(op);
  uploadChannels(e, channels, frames, op);
  const len = e.aav_wav_encode(channels.length, frames, Math.round(sampleRate), id);
  checkCode(e.aav_wav_last_error, `aav_wav_encode(${op})`, len > 0);

  const ptr = e.aav_bytes_ptr();
  checkCode(e.aav_wav_last_error, `aav_bytes_ptr(${op})`, ptr !== 0);
  const out = new Uint8Array(len);
  out.set(new Uint8Array(e.memory.buffer, ptr, len));
  return out;
}

/**
 * 解析 WAV 字节。
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {{channels: Float32Array[], sampleRate: number, frames: number, bitsPerSample: number, format: 'PCM'|'FLOAT', tag: number}}
 */
export function decodeWav(bytes) {
  const op = 'decodeWav';
  const src = bytes instanceof Uint8Array ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!src || src.length < 44)
    throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, '不是合法的 WAV 字节');

  const e = exportsOf(op);
  const cap = e.aav_bytes_reserve(src.length);
  checkCode(e.aav_wav_last_error, `aav_bytes_reserve(${op})`, cap >= src.length);
  const ptr = e.aav_bytes_ptr();
  checkCode(e.aav_wav_last_error, `aav_bytes_ptr(${op})`, ptr !== 0);
  new Uint8Array(e.memory.buffer, ptr, src.length).set(src);

  // 先探头部拿到帧数与声道数，再按需 reserve 工作区，最后一次解析
  const frames = e.aav_wav_probe(src.length);
  checkCode(e.aav_wav_last_error, `aav_wav_probe(${op})`, frames > 0);

  const chCount = e.aav_wav_channels();
  const sampleRate = e.aav_wav_sample_rate();
  const bits = e.aav_wav_bits();
  const tag = e.aav_wav_tag();

  const reserved = e.aav_edit_reserve(chCount, frames);
  checkCode(e.aav_edit_last_error, `aav_edit_reserve(${op})`, reserved >= frames);

  const got = e.aav_wav_decode(src.length);
  checkCode(e.aav_wav_last_error, `aav_wav_decode(${op})`, got === frames);

  const mem = e.memory.buffer;
  const out = [];
  for (let c = 0; c < chCount; c++) {
    const cp = e.aav_edit_ptr(c);
    checkCode(e.aav_edit_last_error, `aav_edit_ptr(${op})`, cp !== 0);
    out.push(new Float32Array(new Float32Array(mem, cp, frames)));
  }

  return {
    channels: out,          // 采样：Float32Array[]
    channelCount: chCount,  // 声道数（与 wavInfo().channels 同义）
    sampleRate,
    frames,
    bitsPerSample: bits,
    tag,
    format: tag === 3 ? 'FLOAT' : 'PCM',
  };
}

/**
 * 只读头部信息（不解码采样），用于判断素材是否可用/是否需要重采样。
 * @param {Uint8Array|ArrayBuffer} bytes
 */
export function wavInfo(bytes) {
  const op = 'wavInfo';
  const src = bytes instanceof Uint8Array ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
  if (!src || src.length < 12)
    throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, '不是合法的 WAV 字节');

  const e = exportsOf(op);
  const cap = e.aav_bytes_reserve(src.length);
  checkCode(e.aav_wav_last_error, `aav_bytes_reserve(${op})`, cap >= src.length);
  const ptr = e.aav_bytes_ptr();
  checkCode(e.aav_wav_last_error, `aav_bytes_ptr(${op})`, ptr !== 0);
  new Uint8Array(e.memory.buffer, ptr, src.length).set(src);

  const frames = e.aav_wav_probe(src.length);
  checkCode(e.aav_wav_last_error, `aav_wav_probe(${op})`, frames > 0);

  const tag = e.aav_wav_tag();
  return {
    channels: e.aav_wav_channels(),
    sampleRate: e.aav_wav_sample_rate(),
    frames,
    bitsPerSample: e.aav_wav_bits(),
    tag,
    format: tag === 3 ? 'FLOAT' : 'PCM',
  };
}

/** 格式 id → 可读名（供 UI 用） */
export function formatName(id) {
  return FORMAT_LABEL[formatId(id)] || 'UNKNOWN';
}
