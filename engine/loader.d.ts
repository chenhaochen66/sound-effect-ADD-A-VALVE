// ============================================================================
//  loader.d.ts — 子路径 "./loader"（js/wasm-loader.mjs）的类型入口
//  声明本体集中在 index.d.ts，这里只做精确再导出。
// ============================================================================
/// <reference lib="dom" />
export {
  loadWasmBinary,
  instantiate,
  getExports,
  AAV_ABI_VERSION,
} from './index';

export type { WasmSource, AavWasmExports } from './index';
