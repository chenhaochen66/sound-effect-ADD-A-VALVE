// ============================================================================
//  audio.d.ts — 子路径 "./audio"（js/audio.mjs）的类型入口
//  声明本体集中在 index.d.ts，这里只做精确再导出，避免两份定义漂移。
// ============================================================================
/// <reference lib="dom" />
export {
  ensureWorklet,
  ValveAudioNode,
  createValveNode,
  renderValveOffline,
} from './index';

export type {
  ValveParams,
  ValveParamKey,
  ValveMeter,
  ValveNodeInfo,
} from './index';
