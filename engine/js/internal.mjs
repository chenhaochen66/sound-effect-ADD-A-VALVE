// ============================================================================
//  js/internal.mjs — 库内部共享工具（不是公开入口，package.json 不 export）
// ----------------------------------------------------------------------------
//  edit.mjs 与 wav.mjs 都要做同一件事：把声道数据搬进 wasm 工作区 / 搬出来，
//  并把 wasm 侧错误码翻译成 EngineError。这段逻辑放一处，避免两份漂移。
// ============================================================================
import { getExports } from './wasm-loader.mjs';
import { AAV_ERROR, EngineError } from './engine.mjs';

/** 已载入的 wasm 导出面；未载入则抛 NOT_READY */
export function exportsOf(op) {
  try {
    return getExports();
  } catch {
    throw new EngineError(op, AAV_ERROR.NOT_READY, '先 await loadEngineModule(wasm 来源)');
  }
}

/** 读指定错误码读取器，非 0 就抛 */
export function checkCode(read, op, ok = true) {
  const code = read ? read() : AAV_ERROR.OK;
  if (code !== AAV_ERROR.OK) throw new EngineError(op, code);
  if (!ok) throw new EngineError(op, AAV_ERROR.NO_BUFFER);
}

/** 校验一组声道数组：非空、等长、1–2 声道；返回帧数 */
export function measureChannels(channels, op) {
  if (!Array.isArray(channels) || channels.length === 0)
    throw new EngineError(op, AAV_ERROR.NO_BUFFER, 'channels 为空');
  if (channels.length > 2)
    throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, `只支持 1–2 声道，收到 ${channels.length}`);
  const frames = channels[0].length;
  for (const c of channels)
    if (c.length !== frames)
      throw new EngineError(op, AAV_ERROR.INVALID_PARAMS, '各声道长度不一致');
  return frames;
}

/** 把声道数据搬进 wasm 编辑工作区；返回工作区视图（供写回时复用） */
export function uploadChannels(e, channels, frames, op) {
  const cap = e.aav_edit_reserve(channels.length, frames);
  checkCode(e.aav_edit_last_error, `aav_edit_reserve(${op})`, cap >= frames);
  const mem = e.memory.buffer;
  const views = [];
  for (let i = 0; i < channels.length; i++) {
    const ptr = e.aav_edit_ptr(i);
    checkCode(e.aav_edit_last_error, `aav_edit_ptr(${op})`, ptr !== 0);
    const view = new Float32Array(mem, ptr, frames);
    view.set(channels[i]);
    views.push(view);
  }
  return views;
}

/** 从工作区搬回（frames 为有效帧数） */
export function downloadChannels(e, channels, frames) {
  const mem = e.memory.buffer;
  for (let i = 0; i < channels.length; i++) {
    const ptr = e.aav_edit_ptr(i);
    channels[i].set(new Float32Array(mem, ptr, frames));
  }
}

export { AAV_ERROR, EngineError };
