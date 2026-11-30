// ============================================================================
//  add-a-valve engine · wasm 加载器（ESM，浏览器 / Node 通用，零依赖）
//  wasm 由 zig 编译为 wasi-reactor；这里按模块真实导入表动态补 WASI 桩，
//  只实现 DSP 真正需要的 random_get（其余返回 0，不影响音频路径）。
// ============================================================================

let EXPORTS = null;

/** 载入 wasm（ArrayBuffer / Uint8Array / URL / 文件路径 / Response） */
export async function loadWasmBinary(source) {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (typeof Response !== 'undefined' && source instanceof Response) return new Uint8Array(await source.arrayBuffer());

  if (typeof source === 'string' || source instanceof URL) {
    const text = String(source);
    const isRemote = /^(https?:|data:)/i.test(text);
    const isNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);

    // 浏览器 / 远程：一律走 fetch（相对路径也由页面解析）
    if (isRemote || !isNode) {
      const res = await fetch(text);
      if (!res.ok) throw new Error(`[add-a-valve] wasm 载入失败 ${res.status} ${text}`);
      return new Uint8Array(await res.arrayBuffer());
    }

    // Node：读本地文件
    const { readFile } = await import('node:fs/promises');
    return new Uint8Array(await readFile(text.replace(/^file:\/\//i, '')));
  }
  throw new Error('[add-a-valve] 不支持的 wasm 来源');
}

function makeWasiImports(module) {
  const imports = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.kind !== 'function') continue;
    imports[imp.module] = imports[imp.module] || {};
    if (imp.module === 'wasi_snapshot_preview1' && imp.name === 'random_get') {
      imports[imp.module][imp.name] = (ptr, len) => {
        const view = new Uint8Array(EXPORTS.memory.buffer, ptr, len);
        for (let i = 0; i < len; i++) view[i] = (i * 37 + 11) & 0xff;
        return 0;
      };
    } else {
      imports[imp.module][imp.name] = () => 0;   // 其余 WASI 调用一律 no-op
    }
  }
  return imports;
}

/** 期望的 wasm ABI 版本（wasm 侧 kAbiVersion；不一致直接拒绝加载） */
export const AAV_ABI_VERSION = 5;

/** 实例化并做 ABI 校验 */
export async function instantiate(source) {
  const bytes = await loadWasmBinary(source);
  const module = await WebAssembly.compile(bytes);
  // 传入 Module 时 instantiate 直接返回 Instance（不是 {instance}）
  const instance = await WebAssembly.instantiate(module, makeWasiImports(module));
  EXPORTS = instance.exports;
  if (!EXPORTS.aav_create) throw new Error('[add-a-valve] wasm 缺少 aav_create，可能是旧产物');
  if (typeof EXPORTS._initialize === 'function') EXPORTS._initialize();
  const abi = EXPORTS.aav_abi_version ? EXPORTS.aav_abi_version() : 0;
  if (abi !== AAV_ABI_VERSION)
    throw new Error(`[add-a-valve] wasm ABI 版本不匹配：产物 ${abi} ≠ 期望 ${AAV_ABI_VERSION}（请重新 node build/build.mjs）`);
  return EXPORTS;
}

export function getExports() {
  if (!EXPORTS) throw new Error('[add-a-valve] 先 instantiate()');
  return EXPORTS;
}

