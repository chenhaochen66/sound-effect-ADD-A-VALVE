// ============================================================================
//  wav.d.ts — 子路径 "./wav"（js/wav.mjs）的类型入口
//  声明本体集中在 index.d.ts，这里只做精确再导出。
// ============================================================================
export { WAV_FORMAT, encodeWav, decodeWav, wavInfo, formatName } from './index';
export type { WavInfo, WavDecodeResult } from './index';
