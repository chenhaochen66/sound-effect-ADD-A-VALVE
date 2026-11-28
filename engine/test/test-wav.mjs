// ============================================================================
//  test/test-wav.mjs
//  WAV 编解码（wasm 侧 lib/addavalve_wav.cpp）对拍测试。
//  用法：node test/test-wav.mjs    [AAV_WASM=candidate.wasm 可指定被测产物]
//
//  覆盖：
//    A. 与上游页面旧 JS 编码器（ADD-A-VALVE-3D/web/app/audiodoc.js）逐字节一致
//    B. 往返精度：float32 位精确、PCM 量化上界、限幅、单/双声道 + 44.1/48k
//    C. 解析健壮性：chunk 顺序、WAVE_FORMAT_EXTENSIBLE、8-bit、float64、截断、奇数字节
//    D. 错误模型（INVALID_PARAMS = 1）
//    E. 规模（10s 48k 立体声）与 wavInfo / decodeWav 信息一致性
//
//  已知失败项（库侧缺陷，本测试不改库代码）：
//    BUG-1 —— encodeWav/decodeWav 先处理 1 声道、再处理 2 声道（且帧数不超过现有
//    工作区容量）时抛 NO_BUFFER(5)。根因在 lib/addavalve_edit.cpp:93-101：
//    rows.resize() 新增的空行没有按 capacity 分配，aav_edit_ptr() 于是返回 nullptr。
// ============================================================================
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule } from '../js/engine.mjs';
import { encodeWav, decodeWav, wavInfo, formatName, WAV_FORMAT } from '../js/wav.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/')
  ? wasmName : join(root, 'dist', wasmName);

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

/* ==========================================================================
   参考实现 —— 原样拷贝自 D:\ADD-A-VALVE-3D\web\app\audiodoc.js（第 189–253 行），
   仅去掉 export 关键字。这是被测实现声称「逐字节一致」的那份旧 JS 编码器。
   ========================================================================== */
function writeStr(view, off, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
}

function wavHeader(dataBytes, channels, sampleRate, bitsPerSample, float) {
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  writeStr(v, 0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  writeStr(v, 8, 'WAVE');
  writeStr(v, 12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, float ? 3 : 1, true);                       // 3 = IEEE float, 1 = PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * bitsPerSample / 8, true);
  v.setUint16(32, channels * bitsPerSample / 8, true);
  v.setUint16(34, bitsPerSample, true);
  writeStr(v, 36, 'data');
  v.setUint32(40, dataBytes, true);
  return buf;
}

/** 24-bit PCM（上游默认导出格式） */
function encodeWav24(channels, sampleRate) {
  const frames = channels[0].length;
  const ch = channels.length;
  const dataBytes = frames * ch * 3;
  const out = new Uint8Array(44 + dataBytes);
  out.set(new Uint8Array(wavHeader(dataBytes, ch, sampleRate, 24, false)), 0);
  const view = new DataView(out.buffer, 44);
  let o = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let s = channels[c][i];
      s = s < -1 ? -1 : s > 1 ? 1 : s;                        // 硬限幅（与整数 PCM 一致）
      const q = Math.round(s * 8388607);
      view.setUint8(o, q & 0xff);
      view.setUint8(o + 1, (q >> 8) & 0xff);
      view.setUint8(o + 2, (q >> 16) & 0xff);
      o += 3;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}

/** 32-bit float（无损中间格式） */
function encodeWav32f(channels, sampleRate) {
  const frames = channels[0].length;
  const ch = channels.length;
  const dataBytes = frames * ch * 4;
  const out = new Uint8Array(44 + dataBytes);
  out.set(new Uint8Array(wavHeader(dataBytes, ch, sampleRate, 32, true)), 0);
  const view = new DataView(out.buffer, 44);
  let o = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      view.setFloat32(o, channels[c][i], true);
      o += 4;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}

/* ---------------------------- 比对工具 ---------------------------- */

const hex = (v) => '0x' + v.toString(16).padStart(2, '0');
const num = (v) => (Number.isInteger(v) ? String(v) : v.toExponential(4));

/** 逐字节比较：返回首个差异的偏移与两侧字节值 */
const byteDiff = (lib, ref) => {
  if (lib.length !== ref.length) return { same: false, why: `长度不同 lib=${lib.length} ref=${ref.length}` };
  for (let i = 0; i < lib.length; i++)
    if (lib[i] !== ref[i]) return { same: false, offset: i, lib: lib[i], ref: ref[i] };
  return { same: true };
};
const diffText = (d, lib) => (d.same
  ? `全部 ${lib.length} 字节相同`
  : (d.offset === undefined ? d.why : `首个差异 @${d.offset} lib=${hex(d.lib)} ref=${hex(d.ref)}`));

/** float32 按位比较（严格于 ===：能分出 +0 / -0） */
const bitsOf = (arr) => new Uint32Array(arr.buffer, arr.byteOffset, arr.length);
const bitsDiff = (got, exp) => {
  if (got.length !== exp.length) return { same: false, why: `长度不同 ${got.length} vs ${exp.length}` };
  const a = bitsOf(got), b = bitsOf(exp);
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) return { same: false, i, a: a[i], b: b[i], av: got[i], bv: exp[i] };
  return { same: true };
};

/** 逐样本最大绝对误差 */
const maxErr = (got, exp) => {
  let m = 0, at = -1;
  for (let i = 0; i < got.length; i++) { const d = Math.abs(got[i] - exp[i]); if (d > m) { m = d; at = i; } }
  return { max: m, at };
};
const maxErrCh = (gotCh, expCh) => {
  let m = 0, at = -1, ch = -1;
  for (let c = 0; c < expCh.length; c++) {
    const r = maxErr(gotCh[c], expCh[c]);
    if (r.max > m) { m = r.max; at = r.at; ch = c; }
  }
  return { max: m, at, ch };
};

/** 采样值比较（tol = 0 即要求完全相等） */
const sameFloats = (got, exp, tol = 0) => {
  if (got.length !== exp.length) return { ok: false, why: `长度 ${got.length} vs ${exp.length}` };
  for (let i = 0; i < got.length; i++)
    if (!(Math.abs(got[i] - exp[i]) <= tol)) return { ok: false, i, got: got[i], exp: exp[i] };
  return { ok: true };
};
const floatsText = (r) => (r.ok ? '逐样本相等' : (r.why || `[${r.i}] got=${num(r.got)} exp=${num(r.exp)}`));

/* ------------------------ 手拼 WAV 的小工具 ------------------------ */

const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const i16 = (v) => u16(v < 0 ? v + 0x10000 : v);
const ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
const f64b = (v) => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v, true); return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => b.getUint8(i)); };

/** 一个 chunk：id + size + body（奇数 body 自动补对齐字节） */
const chunk = (id, body) => [...ascii(id), ...u32(body.length), ...body, ...(body.length & 1 ? [0] : [])];
/** fmt chunk；extra 用于 WAVE_FORMAT_EXTENSIBLE 的 cbSize..subFormat */
const fmtChunk = (tag, channels, sampleRate, bits, blockAlign, extra = []) => chunk('fmt ',
  [...u16(tag), ...u16(channels), ...u32(sampleRate), ...u32(sampleRate * blockAlign),
    ...u16(blockAlign), ...u16(bits), ...extra]);
/** RIFF/WAVE 外壳（RIFF size = 4 + 后续全部字节） */
const riffFile = (...chunks) => {
  const body = [...ascii('WAVE'), ...chunks.flat()];
  return Uint8Array.from([...ascii('RIFF'), ...u32(body.length), ...body]);
};

/** 确定性伪随机 + 单音分量（与 test-edit.mjs 同一个生成器，便于复现） */
const makeChannels = (frames, channels = 2, seed = 1) => {
  const out = [];
  for (let c = 0; c < channels; c++) {
    const a = new Float32Array(frames);
    let x = seed * 12345 + c * 777;
    for (let i = 0; i < frames; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      a[i] = ((x / 0x7fffffff) * 2 - 1) * 0.5 + 0.25 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    }
    out.push(a);
  }
  return out;
};

async function main() {
  await loadEngineModule(wasmPath);
  check('wasm 与 WAV 模块就绪',
    typeof encodeWav === 'function' && WAV_FORMAT.PCM24 === 1,
    `WAV_FORMAT = {PCM16:${WAV_FORMAT.PCM16}, PCM24:${WAV_FORMAT.PCM24}, PCM32:${WAV_FORMAT.PCM32}, FLOAT32:${WAV_FORMAT.FLOAT32}}`);

  /* ======================================================================
     BUG-1 必须在任何其它用例之前跑：它依赖「进程内编辑工作区还只有 1 声道」
     这个初始状态（工作区是 lib/addavalve_edit.cpp 里的全局单例，只增不减）。
     现象：先编码单声道、再编码等长（帧数 ≤ 现有容量）的立体声 → 抛 NO_BUFFER。
     期望：两次都能拿到完整字节（44 + 64*2*3 = 428）。
     ====================================================================== */
  {
    const m = new Float32Array(64).fill(0.25);
    const bytesMono = encodeWav([m], 48000, 'pcm24').length;   // 建立 rows=1, capacity=64
    const expStereo = 44 + 64 * 2 * 3;
    let bytesStereo = null, err = null;
    try { bytesStereo = encodeWav([m, m], 48000, 'pcm24').length; } catch (e) { err = e; }
    check('BUG-1 单声道编码后紧接等长立体声编码（工作区 1→2 声道）',
      bytesStereo === expStereo,
      err ? `expected ${expStereo} 字节（单声道首调用得到 ${bytesMono} 字节）, actual 抛 ${err.codeName}(${err.code})`
        : `expected ${expStereo} 字节, actual ${bytesStereo} 字节`);
  }
  // 隔离说明：上面的缺陷会让「工作区声道数增长」这一步留下未分配的新行。这里先把
  // 工作区推到「2 声道 + 65536 帧容量」的稳定态，使后续每个用例只对拍自己的主题，
  // 不因同一缺陷连锁失败（缺陷本身已由 BUG-1 单独记录）。库修好后此预热同样安全。
  encodeWav([new Float32Array(65536), new Float32Array(65536)], 48000, 'pcm16');

  /* ======================================================================
     A. 与旧 JS 编码器逐字节一致
     ----------------------------------------------------------------------
     刁钻样本：0 / ±1 / ±0.5 / ±0.9999999 / 越界 ±2、-3 / round 临界 / 1/3 /
               -0 / 极小值 1e-30。
     注：s*8388607 真正精确落在 .5 上的是 s = ±0.5（= ±4194303.5），这也正是
         JS 的 Math.round(-x.5) 向 +∞ 进位、而 C 的 lround 向 -∞ 的**唯一**分叉点；
         0.5/8388607 这类值存成 float32 后已偏离 .5（见 A5/A6 的实测 q）。
     ====================================================================== */
  const tricky = [0, 1, -1, 0.5, -0.5, 0.9999999, -0.9999999, 2, -3,
    0.5 / 8388607, 1.5 / 8388607, -0.5 / 8388607, 2.5 / 8388607, -1.5 / 8388607,
    1 / 3, -1 / 3, 0.25, -0.75, -0, 1e-30];
  const mono = new Float32Array(tricky);
  // 立体声：右声道取另一套系数，同时覆盖 >1 的限幅路径，也能抓交错顺序错误
  const stereo = [mono, new Float32Array(tricky.map((v, i) => (i % 2 ? v * -0.5 : v * 1.5)))];

  {
    const lib = encodeWav([mono], 48000, 'wav24');
    const refBytes = new Uint8Array(await encodeWav24([mono], 48000).arrayBuffer());
    const d = byteDiff(lib, refBytes);
    check('A1 24-bit 单声道 48k：与旧 JS 编码器逐字节一致', d.same, diffText(d, lib));
  }
  {
    const lib = encodeWav([mono], 48000, 'wav32f');
    const refBytes = new Uint8Array(await encodeWav32f([mono], 48000).arrayBuffer());
    const d = byteDiff(lib, refBytes);
    check('A2 32-bit float 单声道 48k：与旧 JS 编码器逐字节一致', d.same, diffText(d, lib));
  }
  {
    const lib = encodeWav(stereo, 44100, 'wav24');
    const refBytes = new Uint8Array(await encodeWav24(stereo, 44100).arrayBuffer());
    const d = byteDiff(lib, refBytes);
    check('A3 24-bit 立体声 44.1k：与旧 JS 编码器逐字节一致', d.same, diffText(d, lib));
  }
  {
    const lib = encodeWav(stereo, 44100, 'wav32f');
    const refBytes = new Uint8Array(await encodeWav32f(stereo, 44100).arrayBuffer());
    const d = byteDiff(lib, refBytes);
    check('A4 32-bit float 立体声 44.1k：与旧 JS 编码器逐字节一致', d.same, diffText(d, lib));
  }

  // 24-bit 量化语义（从已编码字节里读回 q）
  const w24 = encodeWav([mono], 48000, 'wav24');
  const qAt = (bytes, i) => {
    const o = 44 + i * 3;
    const q = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
    return (q & 0x800000) ? q - 0x1000000 : q;
  };
  {
    const qPos = qAt(w24, tricky.indexOf(0.5));      // 4194303.5 → 向上取整
    const qNeg = qAt(w24, tricky.indexOf(-0.5));      // -4194303.5 → 向 +∞（= Math.round）
    check('A5 s=+0.5（x=4194303.5）→ q=4194304', qPos === 4194304, `q=${qPos}`);
    check('A6 s=-0.5（x=-4194303.5）→ q=-4194303（C lround 会给 -4194304）',
      qNeg === -4194303, `q=${qNeg}（0x${(qNeg >>> 0).toString(16)}）`);
  }
  {
    const qP = qAt(w24, tricky.indexOf(2));
    const qN = qAt(w24, tricky.indexOf(-3));
    check('A7 越界样本 +2/-3 先钳到 ±1 再量化', qP === 8388607 && qN === -8388607, `q=${qP}/${qN}`);
  }
  {
    const rt = decodeWav(encodeWav([mono], 48000, 'float32'));
    const g = rt.channels[0];
    check('A8 float32 直写 IEEE754、不限幅（2.0 / -3.0 原样保留）',
      Object.is(g[tricky.indexOf(2)], 2) && Object.is(g[tricky.indexOf(-3)], -3),
      `${g[tricky.indexOf(2)]} / ${g[tricky.indexOf(-3)]}`);
  }
  {
    const def = encodeWav(stereo, 22050);                 // 不给 format
    const d1 = byteDiff(def, encodeWav(stereo, 22050, 'pcm24'));
    const aliased = encodeWav(stereo, 22050, 'wav24');
    const d2 = byteDiff(aliased, encodeWav(stereo, 22050, 'pcm24'));
    check('A9 默认即 pcm24、且旧名 wav24 ≡ pcm24', d1.same && d2.same,
      `默认:${diffText(d1, def)} / 别名:${diffText(d2, aliased)}`);
  }
  {
    const a = encodeWav(stereo, 22050, 'wav16');
    const b = encodeWav(stereo, 22050, 'pcm16');
    const c = encodeWav(stereo, 22050, 'wav32');
    const d = encodeWav(stereo, 22050, 'pcm32');
    check('A10 其余旧名映射正确（wav16→pcm16、wav32→pcm32）',
      byteDiff(a, b).same && byteDiff(c, d).same, `${a.length} / ${c.length} 字节`);
  }

  /* ======================================================================
     B. 往返精度
     ====================================================================== */
  // 只在 [-1,1] 内取样本（越界属于 B5 的限幅范畴），便于用纯量化上界断言
  const inRange = new Float32Array([0, 1, -1, 0.5, -0.5, 0.9999999, -0.9999999,
    0.5 / 8388607, 1.5 / 8388607, -0.5 / 8388607, 2.5 / 8388607, -1.5 / 8388607,
    1 / 3, -1 / 3, 0.25, -0.75, -0, 1e-30]);

  {
    const rt = decodeWav(encodeWav([inRange], 48000, 'float32'));
    const d = bitsDiff(rt.channels[0], inRange);
    check('B1 float32 往返位精确（单声道 48k）', d.same,
      d.same ? `${inRange.length} 样本逐位相同（含 -0）`
        : `[${d.i}] got=0x${d.a.toString(16)}(${d.av}) exp=0x${d.b.toString(16)}(${d.bv})`);
  }
  {
    const src = [makeChannels(5000, 2, 7)[0], makeChannels(5000, 2, 7)[1]];
    const rt = decodeWav(encodeWav(src, 44100, 'float32'));
    const d = bitsDiff(rt.channels[0], src[0]);
    const d2 = bitsDiff(rt.channels[1], src[1]);
    check('B2 float32 往返位精确（立体声 44.1k）', d.same && d2.same,
      d.same && d2.same ? '两声道逐位相同' : (d.same ? `R:${d2.i}` : `L:${d.i}`));
  }
  {
    const rt = decodeWav(encodeWav([inRange], 48000, 'pcm24'));
    const r = maxErrCh(rt.channels, [inRange]);
    const bound = 1 / 8388607;
    check('B3 pcm24 往返误差 ≤ 1/8388607（量化半步）', r.max <= bound,
      `max|diff|=${num(r.max)} bound=${num(bound)} @${r.at}`);
  }
  {
    const rt = decodeWav(encodeWav([inRange], 48000, 'pcm16'));
    const r = maxErrCh(rt.channels, [inRange]);
    const bound = 1 / 32767;
    check('B4 pcm16 往返误差 ≤ 1/32767（量化半步）', r.max <= bound,
      `max|diff|=${num(r.max)} bound=${num(bound)} @${r.at}`);
  }
  {
    const rt = decodeWav(encodeWav([inRange], 48000, 'pcm32'));
    const r = maxErrCh(rt.channels, [inRange]);
    const bound = 1 / 2147483647;
    check('B5 pcm32 往返误差 ≤ 1/2147483647（量化半步）', r.max <= bound,
      `max|diff|=${num(r.max)} bound=${num(bound)} @${r.at}`);
  }

  // 全域最坏情况（float32 全量程抽样）：encode 用 ×(2^n-1)、decode 用 ÷2^n，
  // 两侧标度不对称，理论最坏 0.5/2^n + |s|/2^n。用抽样扫描确认实现不会更差。
  {
    const ub = new ArrayBuffer(4);
    const U = new Uint32Array(ub), F = new Float32Array(ub);
    const bitsOf1 = (v) => { F[0] = v; return U[0]; };
    const valOf = (b) => { U[0] = b; return F[0]; };
    const scanWorst = (scale, div) => {
      let worst = 0, ws = 0;
      const evalOne = (s) => {
        const c = s < -1 ? -1 : s > 1 ? 1 : s;
        const q = Math.floor(c * scale + 0.5);
        const e = Math.abs(Math.fround(q / div) - s);
        if (e > worst) { worst = e; ws = s; }
      };
      for (let b = bitsOf1(0.5); b < bitsOf1(1); b += 97) evalOne(valOf(b));
      for (let b = bitsOf1(-0.5); b < bitsOf1(-1); b += 97) evalOne(valOf(b));
      for (let b = bitsOf1(0.25); b < bitsOf1(0.5); b += 97) evalOne(valOf(b));
      for (let b = bitsOf1(-0.25); b < bitsOf1(-0.5); b += 97) evalOne(valOf(b));
      return { worst, ws };
    };
    const s24 = scanWorst(8388607, 8388608);
    check('B6 pcm24 全域最坏往返误差（float32 抽样）≤ 1/8388607',
      s24.worst <= 1 / 8388607, `max=${num(s24.worst)}（${(s24.worst * 8388608).toFixed(3)} LSB）@s=${s24.ws}`);
    const s16 = scanWorst(32767, 32768);
    // 依据：encode 步长 1/32767、decode 步长 1/32768，误差上界 = (0.5 + |s|)/32768 → 1.5 LSB。
    // 题目给的 1/32767 只在 |s| ≤ 0.5 的样本上成立，全量程峰值可达 1.5/32768（见细节）。
    check('B7 pcm16 全域最坏往返误差（float32 抽样）≤ 1.5/32768',
      s16.worst <= 1.5 / 32768, `max=${num(s16.worst)}（${(s16.worst * 32768).toFixed(3)}×1/32768，1/32767=${num(1 / 32767)}）@s=${s16.ws}`);
  }
  {
    const clip = new Float32Array([2, -3]);
    const r24 = decodeWav(encodeWav([clip], 48000, 'pcm24')).channels[0];
    const r16 = decodeWav(encodeWav([clip], 48000, 'pcm16')).channels[0];
    const inRangeOk = (a) => a.every((v) => v >= -1 && v <= 1);
    const nearEnds = (a, tol) => Math.abs(1 - a[0]) <= tol && Math.abs(-1 - a[1]) <= tol;
    check('B8 pcm24 限幅：+2/-3 → 落在 [-1,1] 且贴 ±1（≤1/8388607）',
      inRangeOk(r24) && nearEnds(r24, 1 / 8388607), `${num(r24[0])} / ${num(r24[1])}`);
    check('B9 pcm16 限幅：+2/-3 → 落在 [-1,1] 且贴 ±1（≤1/32767）',
      inRangeOk(r16) && nearEnds(r16, 1 / 32767), `${num(r16[0])} / ${num(r16[1])}`);
  }
  {
    const one = decodeWav(encodeWav([inRange], 48000, 'pcm24'));
    check('B10 单声道 48k 元信息（channels/frames/sampleRate/bits）',
      one.channels.length === 1 && one.frames === inRange.length && one.sampleRate === 48000
      && one.bitsPerSample === 24 && one.format === 'PCM',
      `ch=${one.channels.length} frames=${one.frames} sr=${one.sampleRate} bits=${one.bitsPerSample} ${one.format}`);
    const two = decodeWav(encodeWav([inRange, inRange], 44100, 'pcm24'));
    check('B11 双声道 44.1k 元信息（channels/frames/sampleRate/bits）',
      two.channels.length === 2 && two.frames === inRange.length && two.sampleRate === 44100
      && two.bitsPerSample === 24 && two.tag === 1,
      `ch=${two.channels.length} frames=${two.frames} sr=${two.sampleRate} tag=${two.tag}`);
  }

  /* ======================================================================
     C. 解析健壮性（手拼字节）
     ====================================================================== */
  const PCM16_VALS = [0, 16384, -16384, 32767, -32768];      // → 0, .5, -.5, ≤1, -1
  const PCM16_EXP = PCM16_VALS.map((v) => v / 32768);

  {   // C1 LIST 在 fmt 之前
    const file = riffFile(
      chunk('LIST', [...ascii('INFO'), ...ascii('ISFT'), ...u32(4), ...ascii('aav\0')]),
      fmtChunk(1, 1, 44100, 16, 2),
      chunk('data', PCM16_VALS.flatMap((v) => i16(v))),
    );
    const d = decodeWav(file);
    const r = sameFloats(d.channels[0], PCM16_EXP);
    check('C1 LIST 排在 fmt 之前：能解出正确帧数与值',
      r.ok && d.frames === PCM16_VALS.length && d.channels.length === 1, `${floatsText(r)} frames=${d.frames}`);
  }
  {   // C2 LIST 在 data 之后
    const file = riffFile(
      fmtChunk(1, 2, 44100, 16, 4),
      chunk('data', [...i16(0), ...i16(16384), ...i16(-16384), ...i16(32767)]),  // 2 帧立体声
      chunk('LIST', [...ascii('INFO'), ...ascii('ISFT'), ...u32(4), ...ascii('aav\0')]),
    );
    const d = decodeWav(file);
    const r = sameFloats(d.channels[0], [0, -0.5]) && sameFloats(d.channels[1], [0.5, 32767 / 32768]);
    check('C2 LIST 排在 data 之后：能解出正确帧数与值',
      r.ok && d.frames === 2 && d.channels.length === 2,
      `frames=${d.frames} L=[${d.channels[0]}] R=[${d.channels[1]}]`);
  }
  {   // C3 WAVE_FORMAT_EXTENSIBLE（tag 0xFFFE，fmt size 40，subFormat 前两字节 = 1）
    const guid = [1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71];
    const extra = [...u16(22), ...u16(16), ...u32(3), ...guid];   // cbSize/validBits/channelMask/GUID
    const file = riffFile(
      fmtChunk(0xFFFE, 1, 48000, 16, 2, extra),
      chunk('data', PCM16_VALS.flatMap((v) => i16(v))),
    );
    const d = decodeWav(file);
    const info = wavInfo(file);
    const r = sameFloats(d.channels[0], PCM16_EXP);
    check('C3 WAVE_FORMAT_EXTENSIBLE：能解且 wavInfo().tag === 1',
      r.ok && d.tag === 1 && info.tag === 1 && d.bitsPerSample === 16,
      `${floatsText(r)} decode.tag=${d.tag} info.tag=${info.tag}`);
  }
  {   // C4 8-bit PCM（无符号，128 为中心）
    const raw = [0, 64, 128, 192, 255];
    const file = riffFile(
      fmtChunk(1, 1, 22050, 8, 1),
      chunk('data', raw),
    );
    const d = decodeWav(file);
    const exp = raw.map((b) => (b - 128) / 128);
    const r = sameFloats(d.channels[0], exp);
    check('C4 8-bit PCM（无符号 128 中心）：值与宽度正确',
      r.ok && d.bitsPerSample === 8, `${floatsText(r)} got=[${Array.from(d.channels[0])}]`);
  }
  {   // C5 IEEE float64
    const vals = [0.1, -0.25, 0.5, -0.9999];
    const file = riffFile(
      fmtChunk(3, 1, 48000, 64, 8),
      chunk('data', vals.flatMap((v) => f64b(v))),
    );
    const d = decodeWav(file);
    const r = sameFloats(d.channels[0], vals.map((v) => Math.fround(v)));
    check('C5 IEEE float64：能解且按 float32 精度还原',
      r.ok && d.tag === 3 && d.format === 'FLOAT' && d.bitsPerSample === 64,
      `${floatsText(r)} tag=${d.tag} ${d.format} bits=${d.bitsPerSample}`);
  }
  {   // C6 data 声明长度 > 实际字节（截断）→ 按可读帧数返回
    const frames = 5;
    const real = [];
    for (let i = 0; i < frames; i++) { const q = Math.round((i / 8) * 8388607); real.push(q & 0xff, (q >> 8) & 0xff, (q >> 16) & 0xff); }
    const fmt = fmtChunk(1, 1, 48000, 24, 3);
    const head = [...ascii('data'), ...u32(60)];                 // 声明 60 字节，实际只有 15
    const bodyLen = 4 + fmt.length + head.length + real.length;
    const file = Uint8Array.from([...ascii('RIFF'), ...u32(bodyLen), ...ascii('WAVE'), ...fmt, ...head, ...real]);
    let d = null, err = null;
    try { d = decodeWav(file); } catch (e) { err = e; }
    const exp = Array.from({ length: frames }, (_, i) => Math.fround(Math.round((i / 8) * 8388607) / 8388608));
    const r = d ? sameFloats(d.channels[0], exp) : { ok: false, why: '抛错' };
    check('C6 data 声明 60 字节、实际 15 字节：按 5 帧返回且不越界',
      !!d && d.frames === frames && r.ok, err ? `抛错 ${err.message}` : `frames=${d.frames} ${floatsText(r)}`);
  }
  {   // C7 data 长度奇数（9 字节 / 24-bit 3 帧）+ 尾随 chunk → 需要 chunk 对齐
    const q3 = [0, 4194304, -4194304].map((q) => [q & 0xff, (q >> 8) & 0xff, (q >> 16) & 0xff]).flat();
    const file = riffFile(
      fmtChunk(1, 1, 48000, 24, 3),
      chunk('data', q3),                                            // 9 字节 → 补 1 字节对齐
      chunk('LIST', [...ascii('INFO'), ...ascii('ISFT')]),
    );
    const d = decodeWav(file);
    const r = sameFloats(d.channels[0], [0, 0.5, -0.5]);
    check('C7 data size 为奇数（9 字节）：对齐后仍能解析后续 chunk',
      r.ok && d.frames === 3, `${floatsText(r)} frames=${d.frames} 文件 ${file.length} 字节`);
  }

  /* ======================================================================
     D. 错误模型（code 1 = INVALID_PARAMS）
     ====================================================================== */
  const expectErr = (name, fn, want = 1) => {
    try { fn(); check(name, false, '没有抛错'); }
    catch (err) {
      check(name, err && err.code === want && err.name === 'EngineError',
        `code=${err && err.codeName}(${err && err.code}) name=${err && err.name}`);
    }
  };
  {
    const junk = new Uint8Array(20).fill(0x41);
    expectErr('D1 长度 < 44 的垃圾字节 → INVALID_PARAMS', () => decodeWav(junk), 1);
  }
  {   // RIFF/WAVE 但没有 fmt
    const file = riffFile(
      chunk('LIST', [...ascii('INFO'), ...ascii('ISFT'), ...u32(4), ...ascii('aav\0')]),
      chunk('data', [...i16(0), ...i16(1), ...i16(2), ...i16(3)]),
    );
    expectErr('D2 有 RIFF/WAVE 但缺 fmt → INVALID_PARAMS', () => decodeWav(file), 1);
    expectErr('D2b 同类文件 wavInfo 也抛 INVALID_PARAMS', () => wavInfo(file), 1);
  }
  {   // 3 声道（库只支持 1–2）
    const file = riffFile(
      fmtChunk(1, 3, 48000, 16, 6),
      chunk('data', [...i16(0), ...i16(1), ...i16(2), ...i16(3), ...i16(4), ...i16(5)]),
    );
    expectErr('D3 3 声道文件 → INVALID_PARAMS', () => decodeWav(file), 1);
  }
  expectErr('D4 encodeWav(format=99) → INVALID_PARAMS',
    () => encodeWav([inRange], 48000, 99), 1);
  expectErr('D5 encodeWav(format="flac") → INVALID_PARAMS',
    () => encodeWav([inRange], 48000, 'flac'), 1);
  expectErr('D6 formatName(99) → INVALID_PARAMS', () => formatName(99), 1);

  /* ======================================================================
     E. 规模与信息一致性
     ====================================================================== */
  {
    const frames = 48000 * 10;
    const src = makeChannels(frames, 2, 3);
    const bytes = encodeWav(src, 48000, 'pcm24');
    const d = decodeWav(bytes);
    const r = maxErrCh(d.channels, src);
    const bound = 1 / 8388607;
    check('E1 10s/48k/立体声（480000 帧）pcm24 往返：帧数与误差',
      d.frames === frames && d.channels.length === 2 && d.sampleRate === 48000 && r.max <= bound,
      `frames=${d.frames} 字节=${bytes.length} max|diff|=${num(r.max)} ≤ ${num(bound)} @${r.at}`);
  }
  {
    const src = makeChannels(3000, 2, 5);
    const bytes = encodeWav(src, 44100, 'pcm24');
    const info = wavInfo(bytes);
    const d = decodeWav(bytes);
    // 注意：decodeWav().channels 是采样数组（Float32Array[]），wavInfo().channels 是声道数
    const keys = ['sampleRate', 'frames', 'bitsPerSample', 'tag'];
    const bad = keys.filter((k) => info[k] !== d[k]);
    const chOk = info.channels === d.channels.length;
    check('E2 wavInfo 与 decodeWav 的头部字段完全一致（编码产物）', bad.length === 0 && chOk,
      bad.length || !chOk
        ? `不一致: ${bad.map((k) => `${k} ${info[k]}≠${d[k]}`).join(', ')}${chOk ? '' : `channels ${info.channels}≠${d.channels.length}`}`
        : `channels=${info.channels} ${keys.map((k) => `${k}=${info[k]}`).join(' ')}`);
  }
  {
    const guid = [1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71];
    const extra = [...u16(22), ...u16(16), ...u32(3), ...guid];
    const file = riffFile(
      chunk('LIST', [...ascii('INFO'), ...ascii('ISFT'), ...u32(4), ...ascii('aav\0')]),
      fmtChunk(0xFFFE, 2, 96000, 24, 6, extra),
      chunk('data', Array.from({ length: 8 * 6 }, (_, i) => i & 0xff)),
    );
    const info = wavInfo(file);
    const d = decodeWav(file);
    const keys = ['sampleRate', 'frames', 'bitsPerSample', 'tag'];
    const bad = keys.filter((k) => info[k] !== d[k]);
    const chOk = info.channels === d.channels.length;
    check('E3 wavInfo 与 decodeWav 一致（EXTENSIBLE 手工文件，24-bit 立体声 96k）',
      bad.length === 0 && chOk && info.tag === 1 && info.sampleRate === 96000 && info.frames === 8,
      bad.length || !chOk
        ? `不一致: ${bad.join(', ')}${chOk ? '' : ` channels ${info.channels}≠${d.channels.length}`}`
        : `channels=${info.channels} ${keys.map((k) => `${k}=${info[k]}`).join(' ')}`);
  }
  {
    const got = [0, 1, 2, 3].map((i) => formatName(i));
    const exp = ['PCM16', 'PCM24', 'PCM32', 'FLOAT32'];
    check('E4 formatName(0..3) = PCM16/PCM24/PCM32/FLOAT32',
      got.every((v, i) => v === exp[i]), got.join('/'));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length) console.log('失败项：' + failed.map((r) => r.name).join(' | '));
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error('测试崩溃：', err); process.exit(1); });
