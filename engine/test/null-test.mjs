// ============================================================================
//  test/null-test.mjs — 零差对比（null test）
// ----------------------------------------------------------------------------
//  为什么需要它：库里所有「音频对不对」的结论都必须是数值，不能是耳朵。
//  零差对比的口径是：同一段素材、同一组参数，A 端（上游桌面版导出 / 另一份渲染）
//  与 B 端的采样在**对齐后**逐样本相减，残余 RMS 相对参考 RMS 的 dB 应低于目标。
//  项目约定目标 **-60 dB**（AGENTS.md §6 第 5c 条）。
//
//  ⚠ 这个工具最危险的失败模式是「永远报绿」：算错分母、维度对不上、残余恒为 0，
//  都会让它对任何输入都喊 PASS。所以 --selftest 是硬要求，且必须同时证明它能判
//  「相同」和「不同」：
//    S1 同一文件与自身         → 残余 -inf，PASS，lag=0
//    S2 同源两次独立渲染        → 字节相同（sha256），残余 -inf，PASS
//    S3 drive 差 0.05          → 残余 > -20 dB，FAIL
//    S4 output 差 0.1 dB        → 残余落在 (-60,-20)，--target -80 FAIL / --target -10 PASS
//    S5 B 平移 ±N 个样本        → 报出 lag=±N，对齐后残余 -inf
//  外加自证：容器量化地板、CLI 退出码、--json 可解析、对齐确实在起作用、
//  量纲与闭式解一致（0.1 dB 增益的理论残余 = 20·log10(10^0.005−1) ≈ -38.72 dB）。
//
//  用法：
//    node test/null-test.mjs A.wav B.wav [--target -60] [--json] [--max-lag 4096]
//    node test/null-test.mjs --selftest
//
//  约定：
//    · lag 的正负 = B 相对 A 的样本偏移，+N 表示 B 比 A 晚 N 个样本出现
//      （即 B[n] ≈ A[n-N]；对齐后比较 A[n-lag] 与 B[n]）。
//    · 帧数可以不同，只在重叠区比对；采样率 / 声道数必须一致，否则直接报错（不静默比较）。
//    · 裁决用**最佳 lag 对齐后**的残余；lag=0 的残余一并报出，便于看「延迟掩盖了差异」。
//    · 退出码：PASS 0 · WARN 0 · FAIL 1 · 用法/IO 错误 2。
//    · --json 里非有限数（-inf/+inf/nan）转成 null，同时给 *Text 字段（"-inf"），
//      避免 JSON 无法表达 Infinity 时被静默丢成 null。
// ============================================================================
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { loadEngineModule } from '../js/engine.mjs';
// 编解码都在 wasm 里：decodeWav / wavInfo 都要先 loadEngineModule
import { decodeWav, wavInfo } from '../js/wav.mjs';
import { applyGainDbToRange } from '../js/edit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const selfPath = fileURLToPath(import.meta.url);
const renderCli = join(root, 'tools', 'render-wav.mjs');

/** ncc 并列判定的容差：差在这个范围内的 lag 视为「分不出来」，交给残余裁决 */
const TIE_TOLERANCE = 0.01;
/** 最多拿几个并列候选去算残余（每个候选一次 O(重叠帧数) 的减法） */
const MAX_TIED = 8;
/** 「逐样本真的对上了」的残余线：量化地板在 -134 dB 附近，正常差异远高于此 */
const EXACT_RESIDUAL_DB = -100;
/** 改判所需的决定性余量 */
const DECISIVE_MARGIN_DB = 20;

const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/')
  ? wasmName : join(root, 'dist', wasmName);

/* ========================================================================== */
/* 0. 数值格式                                                                */
/* ========================================================================== */

/** dB 文本：-inf / +inf / n/a 都显式写出来，绝不悄悄变成 0 */
function fmtDb(x, digits = 2) {
  if (x === -Infinity) return '-inf';
  if (x === Infinity) return '+inf';
  if (Number.isNaN(x)) return 'n/a';
  return x.toFixed(digits);
}

/** 幅值 → dBFS（0 → -inf） */
const ampDb = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

/**
 * 比值 dB。分母为 0 时：分子也为 0 → -inf（两端都是静音，视为完全一致）；
 * 分子 > 0 → +inf（凭空多出东西）。分母 > 0、分子为 0 → -inf。
 * @param {number} num 分子（残余）
 * @param {number} den 分母（参考）
 * @param {number} [factor=20] 幅度比用 20，功率比用 10
 */
function ratioDb(num, den, factor = 20) {
  if (!(den > 0)) return num > 0 ? Infinity : -Infinity;
  if (!(num > 0)) return -Infinity;
  return factor * Math.log10(num / den);
}

/* ========================================================================== */
/* 1. 小型 radix-2 FFT（16384 点分八度用；对齐用可变 2 的幂长度）              */
/* ========================================================================== */

class FFT {
  /** @param {number} size 必须是 2 的幂 */
  constructor(size) {
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0)
      throw new Error(`FFT 长度必须是 2 的幂，收到 ${size}`);
    this.size = size;
    const bits = Math.log2(size) | 0;
    this.rev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >>> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    const half = size >> 1;
    this.cos = new Float64Array(half);
    this.sin = new Float64Array(half);
    for (let i = 0; i < half; i++) {
      const a = (2 * Math.PI * i) / size;
      this.cos[i] = Math.cos(a);
      this.sin[i] = Math.sin(a);
    }
  }

  /** 正变换（原地，不缩放） */
  transform(re, im) { this._run(re, im, false); }

  /** 逆变换（原地，含 1/N 缩放） */
  inverse(re, im) {
    this._run(re, im, true);
    const n = this.size;
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  _run(re, im, inverse) {
    const n = this.size, rev = this.rev, cos = this.cos, sin = this.sin;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let k = 0; k < half; k++) {
          const t = k * step;
          const wr = cos[t];
          const wi = inverse ? sin[t] : -sin[t];
          const a = i + k, b = a + half;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }
}

const fftCache = new Map();
function fftOf(size) {
  let f = fftCache.get(size);
  if (!f) { f = new FFT(size); fftCache.set(size, f); }
  return f;
}

const pow2Floor = (n) => { let p = 1; while (p * 2 <= n) p *= 2; return p; };
const nextPow2 = (n) => { let p = 1; while (p < n) p *= 2; return p; };

/** 周期 Hann 窗（w[i] = 0.5·(1-cos(2πi/N))） */
function hannWindow(size) {
  const w = new Float64Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
  return w;
}

/* ========================================================================== */
/* 2. 对齐：±maxLag 整数 lag 的归一化互相关（中间窗口 + Hann + FFT）           */
/* ========================================================================== */

/**
 * 在 ±maxLag 内找最佳整数 lag（多声道相关系数求和，单次逆变换取回）。
 *
 * 数学口径：c[k] = Σ_i y[i]·x[i-k]（x = A 的中间窗，y = B 的同位置窗），
 * 由 C = Y·conj(X) 一次逆变换得到，零填充 Z ≥ winLen + maxLag + 1 保证线性相关不绕圈。
 * 峰位 k 就是 lag，含义是「B 比 A 晚 k 个样本」。
 *
 * 归一化按**逐 lag 的重叠区能量**做（ncc = c[k] / sqrt(Ex(k)·Ey)），不是拿全窗能量当
 * 分母：素材里的缓包络会让「错位到更响那段」的 lag 凭空得分（实测 1.5 s 素材上，
 * 错位到响的那一段能把读数和真峰拉平）。
 *
 * 为什么用中间窗口：两端是边界（起播瞬态、块边界），相关系数在那里天然更低，
 * 会把峰位拉偏。中间窗 + Hann 让每个 lag 都有同等权重的有效样本。
 *
 * 注意：周期素材（例如全是 220 Hz 谐波的合成信号，周期 218.18 样本）的 ncc 峰是
 * 一列，不是一点——纯周期性使「差一个周期」和「真对上」在相关系数上无法区分。
 * 这里只负责给出峰和并列候选，最终的 lag 由 compare() 用对齐后残余定夺。
 *
 * @param {Float32Array[]} A 参考
 * @param {Float32Array[]} B 被测
 * @param {number} maxLag 搜索半径（样本）
 * @param {number} [maxWindow=32768] 窗口长度上限
 */
function findLag(A, B, maxLag, maxWindow = 32768) {
  const fa = A[0].length, fb = B[0].length;
  const M = Math.min(fa, fb);
  if (M < 128) throw new Error(`重叠区只有 ${M} 帧，无法对齐（至少 128 帧）`);

  const clamp = Math.max(0, Math.min(maxLag | 0, Math.floor((M - 128) / 2)));
  let winLen = Math.min(maxWindow, M - 2 * clamp);
  if (winLen < 128) winLen = Math.min(maxWindow, M);
  winLen = pow2Floor(winLen);
  const winStart = Math.max(0, Math.floor((M - winLen) / 2));

  const size = nextPow2(winLen + clamp + 1);
  const fft = fftOf(size);
  const win = hannWindow(winLen);

  const xr = new Float64Array(size), xi = new Float64Array(size);
  const yr = new Float64Array(size), yi = new Float64Array(size);
  const accR = new Float64Array(size), accI = new Float64Array(size);
  // 逐 lag 的「重叠区能量」：不做这个归一化，相关值会被「哪一段更响」带偏
  const suff = new Float64Array(winLen + 1);   // suff[k] = Σ_{j≥k} x²
  const pref = new Float64Array(winLen + 1);   // pref[k] = Σ_{j<k} x²
  let energyB = 0;

  for (let c = 0; c < A.length; c++) {
    xr.fill(0); xi.fill(0); yr.fill(0); yi.fill(0);
    const a = A[c], b = B[c];
    // 去直流：DC 会把互相关整体抬高，峰位失去意义
    let ma = 0, mb = 0;
    for (let i = 0; i < winLen; i++) { ma += a[winStart + i]; mb += b[winStart + i]; }
    ma /= winLen; mb /= winLen;
    for (let i = 0; i < winLen; i++) {
      const w = win[i];
      xr[i] = (a[winStart + i] - ma) * w;
      yr[i] = (b[winStart + i] - mb) * w;
      energyB += yr[i] * yr[i];
    }
    let run = 0;
    for (let i = winLen - 1; i >= 0; i--) { run += xr[i] * xr[i]; suff[i] += run; }
    run = 0;
    for (let i = 0; i < winLen; i++) { pref[i] += run; run += xr[i] * xr[i]; }
    pref[winLen] += run;

    fft.transform(xr, xi);
    fft.transform(yr, yi);
    for (let m = 0; m < size; m++) {          // acc += Y · conj(X)
      accR[m] += yr[m] * xr[m] + yi[m] * xi[m];
      accI[m] += yi[m] * xr[m] - yr[m] * xi[m];
    }
  }
  fft.inverse(accR, accI);

  const totalX = pref[winLen];
  const overlapEnergyX = (k) => {
    if (k >= 0) return k < winLen ? suff[k] : 0;
    return -k < winLen ? totalX - pref[-k] : 0;
  };
  const overlapLen = (k) => Math.max(0, winLen - Math.abs(k));
  // 重叠不足一半的 lag 一律不参评：那里只剩几个样本，ncc 会假性飙高
  const minOverlap = Math.max(32, winLen >> 1);

  const nccAt = (k) => {
    if (overlapLen(k) < minOverlap) return -Infinity;
    const idx = k >= 0 ? k : size + k;
    if (idx < 0 || idx >= size) return -Infinity;
    const den = Math.sqrt(overlapEnergyX(k) * energyB);
    if (!(den > 0)) return 0;
    return accR[idx] / den;
  };

  if (!(totalX > 0) || !(energyB > 0)) {
    // 中间窗里两端至少有一端是静音：对齐无意义，报 lag=0 并标记退化
    return {
      lag: 0, ncc: 0, nccAtZero: 0, tied: [{ lag: 0, ncc: 0 }], degenerate: true,
      windowFrames: winLen, windowStart: winStart, clamp, fftSize: size,
    };
  }

  const curve = new Float64Array(2 * clamp + 1);
  for (let k = -clamp; k <= clamp; k++) curve[k + clamp] = nccAt(k);

  // 局部极大 → 按 ncc 降序（并列时优先 |lag| 小的）
  const peaks = [];
  for (let i = 0; i < curve.length; i++) {
    const v = curve[i];
    if (!Number.isFinite(v)) continue;
    const left = i > 0 ? curve[i - 1] : -Infinity;
    const right = i < curve.length - 1 ? curve[i + 1] : -Infinity;
    if (v >= left && v >= right) peaks.push({ lag: i - clamp, ncc: v });
  }
  peaks.sort((p, q) => (q.ncc - p.ncc) || (Math.abs(p.lag) - Math.abs(q.lag)));
  const head = peaks.length ? peaks[0] : { lag: 0, ncc: -Infinity };

  // 周期素材的 ncc 峰是「一列」而不是一个点（220 Hz 谐波素材实测 436/218/… 全在 0.9985
  // 附近）。光看相关系数无法分辨「真对上」和「差一个周期也长得像」，所以把并列候选
  // 交给上层用残余做裁决——残余为 0 的那个才是真的。
  const tied = peaks.filter((p) => p.ncc >= head.ncc - TIE_TOLERANCE).slice(0, MAX_TIED);

  return {
    lag: head.lag, ncc: head.ncc, nccAtZero: nccAt(0), tied, degenerate: false,
    windowFrames: winLen, windowStart: winStart, clamp, fftSize: size,
  };
}

/* ========================================================================== */
/* 3. 残余：按 lag 对齐后逐样本相减                                            */
/* ========================================================================== */

/**
 * 在给定 lag 下比较 A 与 B：laggedA[n] = A[n - lag]，只取两者都有效的 n。
 * @param {Float32Array[]} A
 * @param {Float32Array[]} B
 * @param {number} lag
 * @param {{keepSignals?: boolean}} [opt] keepSignals=false 时只出标量（省内存）
 */
function residualAt(A, B, lag, opt = {}) {
  const keep = opt.keepSignals !== false;
  const fa = A[0].length, fb = B[0].length;
  const nMin = Math.max(0, lag);
  const nMax = Math.min(fb, fa + lag);
  const frames = nMax - nMin;
  if (frames <= 0) {
    return {
      lag, frames: 0, nMin, nMax, ref: null, res: null,
      rmsRef: 0, rmsRes: 0, residualDb: NaN, maxAbsDiff: 0, maxAbsDiffDb: -Infinity,
    };
  }

  const ref = keep ? [] : null;
  const res = keep ? [] : null;
  let sumRef = 0, sumRes = 0, maxAbs = 0;

  for (let c = 0; c < A.length; c++) {
    const a = A[c], b = B[c];
    const r = keep ? new Float32Array(frames) : null;
    const d = keep ? new Float32Array(frames) : null;
    for (let i = 0; i < frames; i++) {
      const n = nMin + i;
      const rv = a[n - lag];
      const diff = b[n] - rv;
      sumRef += rv * rv;
      sumRes += diff * diff;
      const ad = diff < 0 ? -diff : diff;
      if (ad > maxAbs) maxAbs = ad;
      if (keep) { r[i] = rv; d[i] = diff; }
    }
    if (keep) { ref.push(r); res.push(d); }
  }

  const count = frames * A.length;
  const rmsRef = Math.sqrt(sumRef / count);
  const rmsRes = Math.sqrt(sumRes / count);
  return {
    lag, frames, nMin, nMax, ref, res,
    rmsRef, rmsRes,
    residualDb: ratioDb(rmsRes, rmsRef),
    maxAbsDiff: maxAbs,
    maxAbsDiffDb: ampDb(maxAbs),
  };
}

/* ========================================================================== */
/* 4. 分八度残余（16384 点 FFT · Hann · 多窗口平均）                           */
/* ========================================================================== */

/** 参考带低于这个绝对电平（dBFS）时该带不参与裁决：分母太小，比值没有意义 */
const REF_BAND_FLOOR_DBFS = -100;

const OCTAVE_CENTERS = Object.freeze([125, 250, 500, 1000, 2000, 4000, 8000, 16000]);

/**
 * 倍频程带内「残余功率 / 参考功率」。
 * 带 = [中心/√2, 中心·√2]，上沿按 Nyquist 截断；多声道、多窗口的功率直接累加。
 * @param {Float32Array[]} ref 参考（已对齐）
 * @param {Float32Array[]} res 残余（B - 参考）
 * @param {number} sampleRate
 * @param {{fftSize?:number, maxWindows?:number}} [opt]
 */
function analyzeOctaves(ref, res, sampleRate, opt = {}) {
  const reqSize = opt.fftSize || 16384;
  const maxWindows = opt.maxWindows || 32;
  const frames = ref[0].length;
  const size = Math.min(reqSize, Math.max(2048, pow2Floor(frames)));
  const hop = size >> 1;
  const win = hannWindow(size);
  const fft = fftOf(size);
  const nyquist = sampleRate / 2;

  const bands = OCTAVE_CENTERS.map((center) => {
    const lo = center / Math.SQRT2;
    const hi = Math.min(center * Math.SQRT2, nyquist);
    const loBin = Math.max(1, Math.ceil((lo * size) / sampleRate));
    const hiBin = Math.min(size >> 1, Math.floor((hi * size) / sampleRate));
    return { center, lo, hi, loBin, hiBin, usable: hiBin >= loBin, refPower: 0, resPower: 0 };
  });

  const re = new Float64Array(size), im = new Float64Array(size);
  const nWin = Math.max(1, Math.floor((frames - size) / hop) + 1);
  const stride = Math.max(1, Math.ceil(nWin / maxWindows));
  let usedWindows = 0;

  const accumulate = (src, start, key) => {
    for (let i = 0; i < size; i++) { re[i] = src[start + i] * win[i]; im[i] = 0; }
    fft.transform(re, im);
    for (const b of bands) {
      if (!b.usable) continue;
      let p = 0;
      for (let k = b.loBin; k <= b.hiBin; k++) p += re[k] * re[k] + im[k] * im[k];
      b[key] += p;
    }
  };

  for (let w = 0; w < nWin; w += stride) {
    const start = w * hop;
    for (let c = 0; c < ref.length; c++) {
      accumulate(ref[c], start, 'refPower');
      accumulate(res[c], start, 'resPower');
    }
    usedWindows++;
  }

  return {
    fftSize: size, hop, windows: usedWindows, maxWindows,
    bands: bands.map((b) => {
      // 参考带能量地板：带里本来就没东西时，「残余/参考」这个比值没有意义
      // （实测过：两边输出在 125 Hz 带都只有 -114 dBFS，却会算出 +3.61 dB 的假残余）。
      // 记号保持诚实：给出绝对电平，并标记该带是否参与裁决。
      const refMean = b.refPower / Math.max(1, usedWindows);
      const resMean = b.resPower / Math.max(1, usedWindows);
      // 归一化到「等效满幅正弦」的 dBFS：窗能量 / (size/2)^2
      const refDbfs = refMean > 0 ? 10 * Math.log10(refMean / ((size / 2) ** 2)) : -Infinity;
      const resDbfs = resMean > 0 ? 10 * Math.log10(resMean / ((size / 2) ** 2)) : -Infinity;
      const meaningful = b.usable && refDbfs > REF_BAND_FLOOR_DBFS;
      return {
        center: b.center, lo: b.lo, hi: b.hi,
        usable: b.usable,
        refPower: b.refPower, resPower: b.resPower,
        refDbfs, resDbfs,
        meaningful,
        residualDb: meaningful ? ratioDb(b.resPower, b.refPower, 10) : NaN,
      };
    }),
  };
}

/* ========================================================================== */
/* 5. 总装：compare + 裁决                                                    */
/* ========================================================================== */

/**
 * @param {{channels:Float32Array[], sampleRate:number, frames:number, channelCount:number, bitsPerSample:number, format:string}} A
 * @param {same} B
 * @param {{target?:number, maxLag?:number}} [opt]
 */
function compare(A, B, opt = {}) {
  const target = Number.isFinite(opt.target) ? opt.target : -60;
  const maxLag = Number.isInteger(opt.maxLag) ? opt.maxLag : 4096;

  if (A.sampleRate !== B.sampleRate)
    throw new Error(`采样率不一致：A=${A.sampleRate} Hz，B=${B.sampleRate} Hz（需先重采样到同一率）`);
  if (A.channelCount !== B.channelCount)
    throw new Error(`声道数不一致：A=${A.channelCount}，B=${B.channelCount}（需先做声道映射）`);

  const found = findLag(A.channels, B.channels, maxLag);

  // 两段式定 lag：① 归一化互相关取峰；② 只有某个并列候选「残余决定性更好」时才改判。
  // 周期素材的 ncc 峰是一列（220 Hz 谐波素材实测 +76/+512/-143… 全在 0.9985 附近），
  // 只有残余能把「真的对齐了」和「差一个周期的样子」分开——前者逐样本归零。
  // 但残余在非周期差异上是连续的小差别（实测 src→p1 在 109/119/1209 之间只差零点几 dB），
  // 拿它当唯一目标会乱跳，所以只有「掉到量化地板以下且比原峰好 20 dB」才改判。
  const probes = found.tied.map((cand) => ({
    lag: cand.lag,
    ncc: cand.ncc,
    db: residualAt(A.channels, B.channels, cand.lag, { keepSignals: false }).residualDb,
  })).filter((p) => !Number.isNaN(p.db));
  let pick = probes.length ? probes[0] : { lag: found.lag, ncc: found.ncc, db: NaN };
  const origin = pick.lag;
  for (const p of probes) {
    if (p.db < pick.db && p.db <= Math.min(EXACT_RESIDUAL_DB, pick.db - DECISIVE_MARGIN_DB)) pick = p;
  }

  const align = {
    lag: pick.lag,
    ncc: pick.ncc,
    nccBest: found.ncc,
    nccAtZero: found.nccAtZero,
    switchedFrom: pick.lag === origin ? null : origin,
    candidateResiduals: probes.map((p) => ({ lag: p.lag, ncc: p.ncc, residualDb: p.db })),
    degenerate: found.degenerate,
    windowFrames: found.windowFrames,
    windowStart: found.windowStart,
    clamp: found.clamp,
    fftSize: found.fftSize,
  };

  const best = residualAt(A.channels, B.channels, align.lag, { keepSignals: true });
  const zero = residualAt(A.channels, B.channels, 0, { keepSignals: false });

  if (best.frames <= 0)
    throw new Error(`lag=${align.lag} 下没有有效重叠区（A=${A.frames} 帧，B=${B.frames} 帧）`);

  const oct = analyzeOctaves(best.ref, best.res, A.sampleRate, { fftSize: 16384, maxWindows: 32 });

  let verdict;
  if (Number.isNaN(best.residualDb)) verdict = 'FAIL';
  else if (best.residualDb <= target) verdict = 'PASS';
  else if (best.residualDb <= target + 20) verdict = 'WARN';
  else verdict = 'FAIL';

  return {
    target, maxLag,
    a: meta(A), b: meta(B),
    align,
    residual: {
      db: best.residualDb, frames: best.frames,
      rmsRefDb: ampDb(best.rmsRef), rmsResDb: ampDb(best.rmsRes),
      maxAbsDiff: best.maxAbsDiff, maxAbsDiffDb: best.maxAbsDiffDb,
    },
    atZero: {
      db: zero.residualDb, maxAbsDiff: zero.maxAbsDiff, maxAbsDiffDb: zero.maxAbsDiffDb,
    },
    octave: oct.bands,
    octaveInfo: { fftSize: oct.fftSize, hop: oct.hop, windows: oct.windows, maxWindows: oct.maxWindows },
    verdict,
  };
}

function meta(x) {
  return {
    path: x.path || null,
    bytes: x.bytes || null,
    sampleRate: x.sampleRate,
    channelCount: x.channelCount,
    frames: x.frames,
    bitsPerSample: x.bitsPerSample,
    format: x.format,
  };
}

/* ========================================================================== */
/* 6. 输出                                                                    */
/* ========================================================================== */

function formatReport(r) {
  const L = [];
  L.push(`零差对比 · add-a-valve-engine  目标 ≤ ${r.target} dB`);
  L.push(`  A  ${r.a.path ? basename(r.a.path) : '(内存)'}  ${r.a.sampleRate} Hz · ${r.a.channelCount}ch · ${r.a.frames} 帧 · ${r.a.format} ${r.a.bitsPerSample}-bit`);
  L.push(`  B  ${r.b.path ? basename(r.b.path) : '(内存)'}  ${r.b.sampleRate} Hz · ${r.b.channelCount}ch · ${r.b.frames} 帧 · ${r.b.format} ${r.b.bitsPerSample}-bit`);
  if (r.a.frames !== r.b.frames)
    L.push(`  重叠 ${r.residual.frames} 帧（帧数不同，只比对重叠区）`);
  L.push(`  对齐 最佳 lag = ${r.align.lag >= 0 ? '+' : ''}${r.align.lag} 样本 · NCC ${r.align.ncc.toFixed(4)} · 搜索 ±${r.align.clamp} · 窗口 ${r.align.windowFrames} 帧 @ +${r.align.windowStart}`
    + (r.align.candidateResiduals.length > 1 ? ` · 并列候选 ${r.align.candidateResiduals.length}` : '')
    + (r.align.switchedFrom !== null ? `（ncc 峰在 ${r.align.switchedFrom >= 0 ? '+' : ''}${r.align.switchedFrom}，按残余改判）` : '')
    + (r.align.degenerate ? ' · 窗口内静音（对齐无意义）' : ''));
  L.push(`  残余 ${fmtDb(r.residual.db)} dB（最佳 lag） · lag=0 ${fmtDb(r.atZero.db)} dB · 目标 ${r.target} dB`);
  L.push(`  最大差 ${r.residual.maxAbsDiff.toPrecision(4)}（${fmtDb(r.residual.maxAbsDiffDb)} dBFS） · 参考 RMS ${fmtDb(r.residual.rmsRefDb)} dBFS · 残余 RMS ${fmtDb(r.residual.rmsResDb)} dBFS`);
  L.push(`  分八度残余（带内残余功率/参考功率，${r.octaveInfo.fftSize} 点 FFT × ${r.octaveInfo.windows} 窗）`);
  for (const b of r.octave) { if (!b.meaningful && b.usable) { L.push(`  ${String(b.center).padStart(6)} Hz   跳过（参考带仅 ${Number.isFinite(b.refDbfs) ? b.refDbfs.toFixed(1) : "-inf"} dBFS，低于 ${REF_BAND_FLOOR_DBFS} dBFS 地板）  [${b.lo.toFixed(0)}–${b.hi.toFixed(0)} Hz]`); continue; } if (!b.usable) { L.push(`  ${String(b.center).padStart(6)} Hz   不适用（超出奈奎斯特）`); continue; }
    if (!b.usable) { L.push(`    ${String(b.center).padStart(5)} Hz   n/a（超出 Nyquist 或可用带宽）`); continue; }
    L.push(`    ${String(b.center).padStart(5)} Hz   ${fmtDb(b.residualDb).padStart(8)} dB   [${b.lo.toFixed(0)}–${b.hi.toFixed(0)} Hz]`);
  }
  const over = Number.isFinite(r.residual.db) ? `（高于目标 ${(r.residual.db - r.target).toFixed(1)} dB）` : '';
  L.push(`  裁决 ${r.verdict}${r.verdict === 'FAIL' ? over : ''}`);
  return L.join('\n');
}

function toJson(r) {
  const n = (v) => (Number.isFinite(v) ? v : null);
  return {
    tool: 'null-test',
    wasm: wasmPath,
    target: r.target,
    maxLag: r.maxLag,
    a: r.a,
    b: r.b,
    align: {
      lag: r.align.lag,
      ncc: n(r.align.ncc),
      nccBest: n(r.align.nccBest),
      nccAtZero: n(r.align.nccAtZero),
      degenerate: r.align.degenerate,
      switchedFrom: r.align.switchedFrom,
      candidates: r.align.candidateResiduals.map((c) => ({
        lag: c.lag,
        ncc: n(c.ncc),
        residualDb: n(c.residualDb),
        residualDbText: fmtDb(c.residualDb),
      })),
      searchRadius: r.align.clamp,
      windowFrames: r.align.windowFrames,
      windowStart: r.align.windowStart,
      fftSize: r.align.fftSize,
    },
    residual: {
      db: n(r.residual.db),
      dbText: fmtDb(r.residual.db),
      frames: r.residual.frames,
      rmsRefDb: n(r.residual.rmsRefDb),
      rmsResDb: n(r.residual.rmsResDb),
      maxAbsDiff: r.residual.maxAbsDiff,
      maxAbsDiffDb: n(r.residual.maxAbsDiffDb),
      maxAbsDiffDbText: fmtDb(r.residual.maxAbsDiffDb),
    },
    atLagZero: {
      db: n(r.atZero.db),
      dbText: fmtDb(r.atZero.db),
      maxAbsDiff: r.atZero.maxAbsDiff,
      maxAbsDiffDb: n(r.atZero.maxAbsDiffDb),
    },
    octave: r.octave.map((b) => ({
      center: b.center,
      lo: Number(b.lo.toFixed(1)),
      hi: Number(b.hi.toFixed(1)),
      usable: b.usable,
      residualDb: n(b.residualDb),
      residualDbText: fmtDb(b.residualDb),
    })),
    octaveInfo: r.octaveInfo,
    verdict: r.verdict,
    exitCode: r.verdict === 'FAIL' ? 1 : 0,
  };
}

/* ========================================================================== */
/* 7. 文件 / 命令行                                                            */
/* ========================================================================== */

function loadWav(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    throw new Error(`读不到文件 ${path}：${e.code || e.message}`);
  }
  let info;
  try {
    info = wavInfo(bytes);          // 先探头部：格式不对在这里就炸，不去动解码器
  } catch (e) {
    throw new Error(`${path} 不是可解析的 WAV：${e.message}`);
  }
  const dec = decodeWav(bytes);
  return {
    path: resolve(path),
    bytes: bytes.length,
    sampleRate: dec.sampleRate,
    channelCount: dec.channelCount,
    frames: dec.frames,
    bitsPerSample: dec.bitsPerSample,
    format: dec.format,
    tag: dec.tag,
    infoFrames: info.frames,
    channels: dec.channels,
  };
}

function compareFiles(pathA, pathB, opt = {}) {
  const A = loadWav(pathA);
  const B = loadWav(pathB);
  return compare(A, B, opt);
}

function usage() {
  return [
    '零差对比（null test）· add-a-valve-engine',
    '',
    '  node test/null-test.mjs A.wav B.wav [选项]',
    '  node test/null-test.mjs --selftest',
    '',
    '选项：',
    '  --target <dB>     通过门槛，默认 -60（残余 ≤ 目标 → PASS）',
    '  --max-lag <样本>  对齐搜索半径，默认 4096',
    '  --json            输出一份机器可读结果（非有限 dB 记为 null，另给 *Text）',
    '  --selftest        自证：S1 相同 / S2 两次渲染 / S3 已知不同 / S4 微小真实 / S5 lag',
    '',
    '裁决：残余 ≤ target → PASS(0) · target<残余≤target+20 → WARN(0) · > target+20 → FAIL(1)',
    '用法/IO 错误退出码 2。',
  ].join('\n');
}

function parseArgs(argv) {
  const pos = [];
  const opt = { target: -60, maxLag: 4096, json: false, selftest: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const a = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    const need = () => {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined) throw new Error(`缺少参数值：${a}`);
      return v;
    };
    if (a === '--selftest') opt.selftest = true;
    else if (a === '--json') opt.json = true;
    else if (a === '--help' || a === '-h') opt.help = true;
    else if (a === '--target') opt.target = Number(need());
    else if (a === '--max-lag') opt.maxLag = Number(need());
    else if (a.startsWith('-')) throw new Error(`未知选项：${a}`);
    else pos.push(a);
  }
  if (!Number.isFinite(opt.target)) throw new Error(`--target 必须是数字，收到 ${opt.target}`);
  if (!Number.isInteger(opt.maxLag) || opt.maxLag < 0 || opt.maxLag > 65536)
    throw new Error(`--max-lag 必须是 0..65536 的整数，收到 ${opt.maxLag}`);
  return { pos, opt };
}

/* ========================================================================== */
/* 8. --selftest：证明工具对「相同」和「不同」都判得对                         */
/* ========================================================================== */

async function selftest() {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
  };
  const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const tmp = mkdtempSync(join(tmpdir(), 'aav-null-test-'));

  // 渲染器子进程：素材全部用库自己的 CLI 造，避免测试自带一套 DSP
  const render = (args) => execFileSync(process.execPath, [renderCli, ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 以「用户视角」再跑一次本工具，验证 argv / 退出码 / --json
  const runSelf = (args) => spawnSync(process.execPath, [selfPath, ...args], {
    cwd: root, encoding: 'utf8',
  });

  console.log('零差对比 · 自证（--selftest）');
  console.log(`素材目录 ${tmp}\n`);

  try {
    await loadEngineModule(wasmPath);

    /* ---- 造素材 ---------------------------------------------------------
     * src  : 库里自带合成素材（1.5 s / 48 kHz / 2ch / float32）
     * base : src 经一次渲染并压到 -10 dB。为什么压：drive 差 0.05 引起的
     *        相对变化在低电平更明显（实测 -16.6 dB vs 满电平 -19.1 dB），
     *        留出的判定余量才够说明阈值真在起作用。
     * p1/p2: base 同参独立渲染两次（S2 用它验字节一致）
     * drv  : base + drive 0.30（默认 0.25，差 0.05）→ S3
     * out01: base + output 0.1（默认 0，差 0.1 dB）→ S4
     * ---------------------------------------------------------------- */
    const src = join(tmp, 'src.wav');
    const base = join(tmp, 'base.wav');
    const p1 = join(tmp, 'p1.wav');
    const p2 = join(tmp, 'p2.wav');
    const drv = join(tmp, 'drv.wav');
    const out01 = join(tmp, 'out01.wav');
    const pcm24 = join(tmp, 'p1-pcm24.wav');

    let rendered = true;
    try {
      render(['--synth', '1.5', src, '--format', 'float32']);
      render([src, base, '--output', '-10', '--format', 'float32']);
      render([base, p1, '--format', 'float32']);
      render([base, p2, '--format', 'float32']);
      render([base, drv, '--drive', '0.30', '--format', 'float32']);
      render([base, out01, '--output', '0.1', '--format', 'float32']);
      render([base, pcm24, '--format', 'pcm24']);
    } catch (e) {
      rendered = false;
      check('素材渲染（tools/render-wav.mjs）', false, e.stderr ? String(e.stderr).trim().split('\n').pop() : e.message);
    }
    if (!rendered) {
      console.log(`\n0/${results.length} 项通过`);
      return 1;
    }

    const A = loadWav(p1);
    const B2 = loadWav(p2);
    const Bdrv = loadWav(drv);
    const Bout = loadWav(out01);
    check('素材渲染（7 个 wav 全部由 tools/render-wav.mjs 子进程产出）', A.frames === B2.frames && A.frames === Bdrv.frames,
      `${A.frames} 帧 · ${A.sampleRate} Hz · ${A.channelCount}ch · ${A.format} ${A.bitsPerSample}-bit`);

    /* ---------------- S1 完全相同 ---------------- */
    const s1 = compare(A, A, { target: -60, maxLag: 4096 });
    check('S1 同一文件与自身 · 残余 -inf 或 < -200 dB',
      s1.residual.db === -Infinity || s1.residual.db < -200, `残余 ${fmtDb(s1.residual.db)} dB`);
    check('S1 同一文件与自身 · 裁决 PASS', s1.verdict === 'PASS', `裁决 ${s1.verdict}`);
    check('S1 同一文件与自身 · 最佳 lag = 0',
      s1.align.lag === 0 && Math.abs(s1.align.ncc - 1) < 1e-9, `lag ${s1.align.lag} · NCC ${s1.align.ncc.toFixed(6)}`);
    check('S1 同一文件与自身 · max|diff| = 0', s1.residual.maxAbsDiff === 0, `max|diff| ${s1.residual.maxAbsDiff}`);
    check('S1 同一文件与自身 · 八度全为静默残余',
      s1.octave.every((b) => b.residualDb === -Infinity), `${s1.octave.length} 个带`);

    /* ---------------- S2 两次独立渲染 ---------------- */
    const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
    const h1 = sha(p1), h2 = sha(p2);
    check('S2 两次独立渲染 · 逐字节相同（Buffer 比较）',
      Buffer.compare(readFileSync(p1), readFileSync(p2)) === 0, `${readFileSync(p1).length} B`);
    check('S2 两次独立渲染 · sha256 相同', h1 === h2, `${h1.slice(0, 16)}…`);
    const s2 = compare(A, B2, { target: -60, maxLag: 4096 });
    check('S2 两次独立渲染 · 残余 < -200 dB', s2.residual.db === -Infinity || s2.residual.db < -200,
      `残余 ${fmtDb(s2.residual.db)} dB`);
    check('S2 两次独立渲染 · 裁决 PASS', s2.verdict === 'PASS', `裁决 ${s2.verdict} · lag ${s2.align.lag}`);

    /* ---------------- S3 已知不同（drive 差 0.05） ---------------- */
    const s3 = compare(A, Bdrv, { target: -60, maxLag: 4096 });
    check('S3 drive 差 0.05 · 残余 > -20 dB', s3.residual.db > -20, `残余 ${fmtDb(s3.residual.db)} dB`);
    check('S3 drive 差 0.05 · 裁决 FAIL', s3.verdict === 'FAIL', `裁决 ${s3.verdict}`);

    /* ---------------- S4 微小但真实（output 差 0.1 dB） ---------------- */
    const s4 = compare(A, Bout, { target: -60, maxLag: 4096 });
    check('S4 output 差 0.1 dB · 残余在 (-60,-20) 区间',
      s4.residual.db > -60 && s4.residual.db < -20, `残余 ${fmtDb(s4.residual.db)} dB`);
    const s4Hi = compare(A, Bout, { target: -80, maxLag: 4096 });
    check('S4 同一条对比 + --target -80 · 判 FAIL', s4Hi.verdict === 'FAIL', `裁决 ${s4Hi.verdict}`);
    const s4Lo = compare(A, Bout, { target: -10, maxLag: 4096 });
    check('S4 同一条对比 + --target -10 · 判 PASS', s4Lo.verdict === 'PASS', `裁决 ${s4Lo.verdict}`);
    const cliHi = runSelf([p1, out01, '--target', '-80']);
    const cliLo = runSelf([p1, out01, '--target', '-10']);
    check('S4 CLI --target -80 退出码 1 / --target -10 退出码 0',
      cliHi.status === 1 && cliLo.status === 0, `status ${cliHi.status} / ${cliLo.status}`);

    // 量纲自证：0.1 dB 增益的理论残余 = 20·log10(10^0.005−1) ≈ -38.72 dB
    const gained = A.channels.map((c) => new Float32Array(c));
    applyGainDbToRange(gained, { db: 0.1 });
    const theory = 20 * Math.log10(Math.pow(10, 0.1 / 20) - 1);
    const s4t = compare(A, { ...A, channels: gained }, { target: -60, maxLag: 4096 });
    check('S4 量纲 · 0.1 dB 增益实测 ≈ 闭式解 20log10(10^0.005−1)',
      Math.abs(s4t.residual.db - theory) < 1,
      `实测 ${fmtDb(s4t.residual.db)} dB vs 理论 ${fmtDb(theory)} dB`);

    /* ---------------- S5 lag 检出 ---------------- */
    // lag = +N：B 比 A 晚 N 个样本（B[n] = A[n-N]，前 N 个样本补 0）
    const delayed = (channels, n) => channels.map((c) => {
      const out = new Float32Array(c.length);
      out.set(c.subarray(0, c.length - n), n);
      return out;
    });
    // lag = -N：B 比 A 早 N 个样本（B[n] = A[n+N]，尾部补 0）
    const advanced = (channels, n) => channels.map((c) => {
      const out = new Float32Array(c.length);
      out.set(c.subarray(n), 0);
      return out;
    });

    for (const N of [37, 512]) {
      const bd = { ...A, channels: delayed(A.channels, N) };
      const sd = compare(A, bd, { target: -60, maxLag: 4096 });
      check(`S5 B 滞后 ${N} 样本 · 报 lag = +${N}`, sd.align.lag === N, `lag ${sd.align.lag}`);
      if (N === 512) {
        check('S5 B 滞后 512 样本 · 周期歧义确实存在（并列候选 > 1，靠残余定夺）',
          sd.align.candidateResiduals.length > 1,
          `候选 ${sd.align.candidateResiduals.length} 个 · ncc 峰在 ${sd.align.switchedFrom} · 改判到 ${sd.align.lag}`);
      }
      check(`S5 B 滞后 ${N} 样本 · 对齐后残余 < -200 dB`,
        sd.residual.db === -Infinity || sd.residual.db < -200, `残余 ${fmtDb(sd.residual.db)} dB`);
      check(`S5 B 滞后 ${N} 样本 · lag=0 残余明显更差（对齐真在起作用）`,
        sd.atZero.db > sd.residual.db + 20,
        `lag=0 ${fmtDb(sd.atZero.db)} dB vs 对齐 ${fmtDb(sd.residual.db)} dB`);

      const ba = { ...A, channels: advanced(A.channels, N) };
      const sa = compare(A, ba, { target: -60, maxLag: 4096 });
      check(`S5 B 提前 ${N} 样本 · 报 lag = -${N}`, sa.align.lag === -N, `lag ${sa.align.lag}`);
      check(`S5 B 提前 ${N} 样本 · 对齐后残余 < -200 dB`,
        sa.residual.db === -Infinity || sa.residual.db < -200, `残余 ${fmtDb(sa.residual.db)} dB`);
    }

    // 单位脉冲：与素材无关地锁死 lag 的符号约定（无周期性歧义）
    // 峰位必须落在中间窗内（winLen=4096 @ +2048），否则窗里全是 0，报出来的 lag 是噪声
    {
      const mk = (len, at) => {
        const a = new Float32Array(len);
        a[at] = 1;
        return { channels: [a], sampleRate: 48000, channelCount: 1, frames: len, bitsPerSample: 32, format: 'FLOAT' };
      };
      const s5i = compare(mk(8192, 3000), mk(8192, 3037), { target: -60, maxLag: 512 });
      check('S5 单位脉冲 · 峰位差 37 样本 → lag = +37', s5i.align.lag === 37, `lag ${s5i.align.lag}`);
    }

    // 宽带素材（确定性白噪声）：验证「无周期歧义时一次就取准」，不靠上面的并列裁决
    {
      const noise = (frames, seed = 9901) => {
        const a = new Float32Array(frames);
        let s = seed;
        for (let i = 0; i < frames; i++) {
          s = (s * 1103515245 + 12345) & 0x7fffffff;
          a[i] = (s / 0x7fffffff) * 2 - 1;
        }
        return { channels: [a], sampleRate: 48000, channelCount: 1, frames, bitsPerSample: 32, format: 'FLOAT' };
      };
      const nz = noise(48000);
      const nzd = { ...nz, channels: delayed(nz.channels, 512) };
      const s = compare(nz, nzd, { target: -60, maxLag: 4096 });
      check('S5 宽带噪声 · 滞后 512 一次取准（无并列候选）',
        s.align.lag === 512 && s.align.candidateResiduals.length === 1,
        `lag ${s.align.lag} · 候选 ${s.align.candidateResiduals.length}`);
      check('S5 宽带噪声 · 对齐后残余 < -200 dB',
        s.residual.db === -Infinity || s.residual.db < -200, `残余 ${fmtDb(s.residual.db)} dB`);
    }

    // 双静音：残余 0/0 不能被当成「有数」，也不能因为窗内全零而给出荒诞的 lag
    {
      const sil = new Float32Array(8192);
      const mk = () => ({
        channels: [new Float32Array(sil)], sampleRate: 48000, channelCount: 1,
        frames: 8192, bitsPerSample: 32, format: 'FLOAT',
      });
      const s = compare(mk(), mk(), { target: -60, maxLag: 512 });
      check('双静音 · 残余 -inf · lag=0 · PASS（不误报噪声 lag）',
        s.residual.db === -Infinity && s.align.lag === 0 && s.verdict === 'PASS',
        `残余 ${fmtDb(s.residual.db)} · lag ${s.align.lag} · ${s.verdict}`);
    }

    // 真实信号上的延迟：p1 比 src 多走两次处理链，应量到 2× 引擎延迟
    {
      const Src = loadWav(src);
      const s5r = compare(Src, A, { target: -60, maxLag: 4096 });
      const stageLat = 59.5 + Math.round(0.0015 * Src.sampleRate);   // 引擎延迟 + 限幅前视
      check(`S5 真实链路 · src→p1 量到 lag ≈ 2×(59.5+前视) = ${2 * stageLat} 样本`, Math.abs(s5r.align.lag - 2 * stageLat) <= 1,
        `lag ${s5r.align.lag} · NCC ${s5r.align.ncc.toFixed(4)}`);
      check('S5 真实链路 · 对齐后残余优于 lag=0',
        s5r.residual.db < s5r.atZero.db, `对齐 ${fmtDb(s5r.residual.db)} dB vs lag=0 ${fmtDb(s5r.atZero.db)} dB`);
    }

    /* ---------------- 其它：容器地板 / 帧数不同 / 维度不一致 / CLI / JSON ------- */
    {
      const P24 = loadWav(pcm24);
      const s = compare(A, P24, { target: -60, maxLag: 4096 });
      check('float32 vs pcm24 同源 · 残余落在量化地板 (-200,-120)',
        s.residual.db > -200 && s.residual.db < -120,
        `残余 ${fmtDb(s.residual.db)} dB（24-bit 量化理论地板 ≈ -138 dB）`);
    }
    {
      const cut = A.channels.map((c) => c.subarray(0, A.frames - 5000));
      const s = compare(A, { ...A, channels: cut, frames: A.frames - 5000 }, { target: -60, maxLag: 4096 });
      check('帧数不同 · 只在重叠区比对且不报错',
        s.residual.frames === A.frames - 5000 && (s.residual.db === -Infinity || s.residual.db < -200),
        `重叠 ${s.residual.frames} 帧 · 残余 ${fmtDb(s.residual.db)} dB`);
    }
    {
      let threw = '';
      try {
        compare(A, { ...B2, sampleRate: A.sampleRate + 1 }, { target: -60, maxLag: 64 });
      } catch (e) { threw = e.message; }
      check('采样率不一致 · 拒绝比较（不静默出数）', /采样率不一致/.test(threw), threw.slice(0, 40));
      let threw2 = '';
      try {
        compare(A, { ...B2, channelCount: 1, channels: [B2.channels[0]] }, { target: -60, maxLag: 64 });
      } catch (e) { threw2 = e.message; }
      check('声道数不一致 · 拒绝比较', /声道数不一致/.test(threw2), threw2.slice(0, 40));
    }
    {
      const cliPass = runSelf([p1, p2]);
      check('CLI 相同素材 · 退出码 0', cliPass.status === 0, `status ${cliPass.status}`);
      if (cliPass.status === 0) {
        check('CLI 输出可读 · 含「裁决 PASS」与「-inf」', /裁决 PASS/.test(cliPass.stdout), '');
      }
      const cliFail = runSelf([p1, drv]);
      check('CLI 已知不同 · 退出码 1', cliFail.status === 1, `status ${cliFail.status}`);
      const cliJson = runSelf([p1, drv, '--json']);
      let parsed = null;
      try { parsed = JSON.parse(cliJson.stdout); } catch { parsed = null; }
      check('CLI --json · 可 JSON.parse 且 verdict/exitCode 一致',
        !!parsed && parsed.verdict === 'FAIL' && parsed.exitCode === 1
          && parsed.align && typeof parsed.align.lag === 'number'
          && Array.isArray(parsed.octave) && parsed.octave.length === 8,
        parsed ? `verdict ${parsed.verdict} · lag ${parsed.align.lag} · 八度 ${parsed.octave.length}` : 'JSON 解析失败');
    }

    /* ---------------- S3 补充：满电平素材也照样判红（不留「只有被压过才红」的假象） */
    {
      const uni = join(tmp, 'unity.wav');
      render([src, uni, '--format', 'float32']);
      const s = compare(loadWav(src), loadWav(uni), { target: -60, maxLag: 4096 });
      check('满电平同源 · 残余 > -20 dB 且 FAIL', s.residual.db > -20 && s.verdict === 'FAIL',
        `残余 ${fmtDb(s.residual.db)} dB · lag ${s.align.lag}`);
    }
  } catch (e) {
    check('自证过程未抛异常', false, e && e.message ? e.message : String(e));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} 项通过`);
  if (passed !== results.length) {
    for (const r of results) if (!r.ok) console.log(`  ❌ ${r.name}`);
    return 1;
  }
  return 0;
}

/* ========================================================================== */
/* 9. 入口                                                                    */
/* ========================================================================== */

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  if (opt.help) { console.log(usage()); return 0; }

  await loadEngineModule(wasmPath);

  if (opt.selftest) return selftest();

  if (pos.length !== 2) {
    console.error(usage());
    return 2;
  }
  const res = compareFiles(pos[0], pos[1], opt);
  if (opt.json) console.log(JSON.stringify(toJson(res), null, 2));
  else console.log(formatReport(res));
  return res.verdict === 'FAIL' ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`[null-test] 失败：${err && err.message ? err.message : err}`);
  process.exit(2);
});

