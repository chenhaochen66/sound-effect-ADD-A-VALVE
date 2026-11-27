// ============================================================================
//  add-a-valve engine · 编辑运算（L4 门面 → L2b lib/addavalve_edit.cpp）
// ----------------------------------------------------------------------------
//  为什么这一层存在：编辑（裁剪 / 删除 / 淡变 / 增益 / 峰值）会改变采样值，
//  属于音频处理，不能在应用层各写一遍。实现在 wasm 里的 lib/addavalve_edit.cpp，
//  本文件只负责「搬进/搬出 wasm 工作区 + 错误映射」，不含逐样本算术。
//
//  用法：
//    import { loadEngineModule } from 'add-a-valve-engine';
//    import { fadeRange, applyGainDbToRange, trimToRange } from 'add-a-valve-engine/edit';
//    await loadEngineModule('./dist/addavalve.wasm');     // 只需一次
//    fadeRange(channels, { start: 0, end: 48000, fadeIn: true });
//
//  工作区是**全局单例**（离线编辑，不参与实时音频线程），不要并发调用。
// ============================================================================
import {
  exportsOf, checkCode, measureChannels, uploadChannels, downloadChannels, AAV_ERROR, EngineError,
} from './internal.mjs';

const checkOp = (e, op, ok = true) => checkCode(e.aav_edit_last_error, op, ok);
const measure = measureChannels;

/** 工作区当前可容纳帧数（只增不减） */
export function editCapacity() {
  const e = exportsOf('editCapacity');
  return e.aav_edit_capacity ? e.aav_edit_capacity() : 0;
}

/**
 * 淡入 / 淡出（原地）：position = i/(count-1)，首样本 0、末样本 1
 * @param {Float32Array[]} channels 1–2 声道，长度一致
 * @param {{start?:number, end?:number, fadeIn?:boolean}} [range] 默认整段、淡入
 * @returns {Float32Array[]} 同一个数组对象（已原地修改）
 */
export function fadeRange(channels, range = {}) {
  const op = 'fadeRange';
  const frames = measure(channels, op);
  const start = range.start ?? 0;
  const end = range.end ?? frames;
  const fadeIn = range.fadeIn !== false;
  const e = exportsOf(op);
  const views = uploadChannels(e, channels, frames, op);
  const ok = e.aav_edit_fade(channels.length, frames, start, end, fadeIn ? 1 : 0);
  checkOp(e, `aav_edit_fade(${op})`, ok === 1);
  for (let i = 0; i < channels.length; i++) channels[i].set(views[i]);
  return channels;
}

/**
 * 增益（原地，dB）：|db| ≤ 96 且 db ≠ 0
 * @param {Float32Array[]} channels
 * @param {{start?:number, end?:number, db:number}} range
 * @returns {Float32Array[]} 同一个数组对象（已原地修改）
 */
export function applyGainDbToRange(channels, range = {}) {
  const op = 'applyGainDbToRange';
  const frames = measure(channels, op);
  const start = range.start ?? 0;
  const end = range.end ?? frames;
  const db = Number(range.db);
  if (!Number.isFinite(db)) throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, `db=${range.db}`);
  const e = exportsOf(op);
  const views = uploadChannels(e, channels, frames, op);
  const ok = e.aav_edit_gain_db(channels.length, frames, start, end, db);
  checkOp(e, `aav_edit_gain_db(${op})`, ok === 1);
  for (let i = 0; i < channels.length; i++) channels[i].set(views[i]);
  return channels;
}

/**
 * 峰值 max|x| over [start,end)
 * @param {Float32Array[]} channels
 * @param {{start?:number, end?:number}} [range]
 * @returns {number}
 */
export function peakOfRange(channels, range = {}) {
  const op = 'peakOfRange';
  const frames = measure(channels, op);
  const start = range.start ?? 0;
  const end = range.end ?? frames;
  const e = exportsOf(op);
  uploadChannels(e, channels, frames, op);
  const p = e.aav_edit_peak(channels.length, frames, start, end);
  checkOp(e, `aav_edit_peak(${op})`, p >= 0);
  return p;
}

/**
 * 裁剪到 [start,end)
 * @param {Float32Array[]} channels
 * @param {number} start
 * @param {number} end
 * @returns {Float32Array[]} 新数组（长度为 end-start）
 */
export function trimToRange(channels, start, end) {
  const op = 'trimToRange';
  const frames = measure(channels, op);
  const e = exportsOf(op);
  uploadChannels(e, channels, frames, op);
  const n = e.aav_edit_trim(channels.length, frames, start, end);
  checkOp(e, `aav_edit_trim(${op})`, n > 0);
  const out = channels.map(() => new Float32Array(n));
  downloadChannels(e, out, n);
  return out;
}

/**
 * 删除 [start,end)，尾部左移
 * @param {Float32Array[]} channels
 * @param {number} start
 * @param {number} end
 * @returns {Float32Array[]} 新数组（长度为 frames-(end-start)）
 */
export function removeRange(channels, start, end) {
  const op = 'removeRange';
  const frames = measure(channels, op);
  const e = exportsOf(op);
  uploadChannels(e, channels, frames, op);
  const n = e.aav_edit_remove(channels.length, frames, start, end);
  checkOp(e, `aav_edit_remove(${op})`, n > 0);
  const out = channels.map(() => new Float32Array(n));
  downloadChannels(e, out, n);
  return out;
}
