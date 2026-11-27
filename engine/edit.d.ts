// ============================================================================
//  edit.d.ts — 子路径 "./edit"（js/edit.mjs）的类型入口
//  声明本体集中在 index.d.ts，这里只做精确再导出。
// ============================================================================
export {
  editCapacity,
  fadeRange,
  applyGainDbToRange,
  peakOfRange,
  trimToRange,
  removeRange,
} from './index';

export type { EditRange, FadeRange, GainRange } from './index';
