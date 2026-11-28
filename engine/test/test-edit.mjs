// ============================================================================
//  test/test-edit.mjs
//  编辑运算（wasm 侧 lib/addavalve_edit.cpp）与独立 JS 参考实现的逐样本对拍。
//  参考实现照「上游 AudioDocument 的编辑行为」写，与被测实现无共享代码。
//  用法：node test/test-edit.mjs    [AAV_WASM=candidate.wasm 可指定被测产物]
// ============================================================================
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEngineModule } from '../js/engine.mjs';
import {
  fadeRange, applyGainDbToRange, peakOfRange, trimToRange, removeRange, editCapacity,
} from '../js/edit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wasmName = process.env.AAV_WASM || 'addavalve.wasm';
const wasmPath = wasmName.includes(':') || wasmName.startsWith('/')
  ? wasmName : join(root, 'dist', wasmName);

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

/* ---------------- 独立参考实现（照上游编辑语义） ---------------- */
const refFade = (channels, s, e, fadeIn) => channels.map((src) => {
  const out = new Float32Array(src);
  const count = e - s;
  for (let i = 0; i < count; i++) {
    const position = i / (count - 1);
    out[s + i] = src[s + i] * (fadeIn ? position : 1 - position);
  }
  return out;
});
const refGain = (channels, s, e, db) => {
  const g = Math.pow(10, db / 20);
  return channels.map((src) => {
    const out = new Float32Array(src);
    for (let i = s; i < e; i++) out[i] = src[i] * g;
    return out;
  });
};
const refPeak = (channels, s, e) => {
  let p = 0;
  for (const c of channels) for (let i = s; i < e; i++) { const v = Math.abs(c[i]); if (v > p) p = v; }
  return p;
};

const maxDiff = (a, b) => {
  let m = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d; }
  return m;
};

const makeChannels = (frames, channels = 2, seed = 1) => {
  // 确定性伪随机 + 一个已知的单音分量，避免全零掩盖问题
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
  check('wasm 与编辑模块就绪', editCapacity() >= 0);

  const N = 48000 * 2;

  /* ---------- 1) 淡入：端点精确 + 与参考实现逐样本一致 ---------- */
  {
    const src = makeChannels(N);
    const got = fadeRange(src.map((c) => new Float32Array(c)), { start: 0, end: N, fadeIn: true });
    const exp = refFade(src, 0, N, true);
    check('淡入：首样本精确为 0', got[0][0] === 0, `x[0]=${got[0][0]}`);
    check('淡入：末样本保持原值', got[0][N - 1] === src[0][N - 1], `${got[0][N - 1].toFixed(6)}`);
    const d = Math.max(maxDiff(got[0], exp[0]), maxDiff(got[1], exp[1]));
    check('淡入：与参考实现逐样本一致（差 0）', d === 0, `max|diff|=${d}`);
  }

  /* ---------- 2) 淡出：端点精确 ---------- */
  {
    const src = makeChannels(N);
    const got = fadeRange(src.map((c) => new Float32Array(c)), { start: 0, end: N, fadeIn: false });
    const exp = refFade(src, 0, N, false);
    check('淡出：首样本保持原值', got[0][0] === src[0][0]);
    check('淡出：末样本精确为 0', got[0][N - 1] === 0, `x[last]=${got[0][N - 1]}`);
    const d = Math.max(maxDiff(got[0], exp[0]), maxDiff(got[1], exp[1]));
    check('淡出：与参考实现逐样本一致（差 0）', d === 0, `max|diff|=${d}`);
  }

  /* ---------- 3) 区间淡变（选区） ---------- */
  {
    const src = makeChannels(N);
    const s = 12345, e = 67890;
    const got = fadeRange(src.map((c) => new Float32Array(c)), { start: s, end: e, fadeIn: true });
    const exp = refFade(src, s, e, true);
    const d = Math.max(maxDiff(got[0], exp[0]), maxDiff(got[1], exp[1]));
    check('选区淡变：区间外不动、区间内与参考一致', d === 0 && got[0][s - 1] === src[0][s - 1], `max|diff|=${d}`);
  }

  /* ---------- 4) 增益 ---------- */
  {
    const src = makeChannels(N);
    const got = applyGainDbToRange(src.map((c) => new Float32Array(c)), { start: 0, end: N, db: 6 });
    const exp = refGain(src, 0, N, 6);
    const d = Math.max(maxDiff(got[0], exp[0]), maxDiff(got[1], exp[1]));
    check('增益 +6 dB：与参考实现逐样本一致（差 0）', d === 0, `max|diff|=${d}`);
    const ratio = got[0][1000] / src[0][1000];
    check('增益 +6 dB ≈ ×1.9953', Math.abs(ratio - 1.995262) < 1e-5, ratio.toFixed(6));
  }

  /* ---------- 5) 峰值 ---------- */
  {
    const src = makeChannels(10000);
    const got = peakOfRange(src, { start: 0, end: 10000 });
    const exp = refPeak(src, 0, 10000);
    check('峰值与参考一致', Math.abs(got - exp) < 1e-9, `${got.toFixed(9)} vs ${exp.toFixed(9)}`);
    const s = 3000, e = 6000;
    check('选区峰值与参考一致', Math.abs(peakOfRange(src, { start: s, end: e }) - refPeak(src, s, e)) < 1e-9);
  }

  /* ---------- 6) 裁剪 / 删除：长度与内容 ---------- */
  {
    const src = makeChannels(N);
    const s = 10000, e = 30000;
    const trimmed = trimToRange(src, s, e);
    const expT = src.map((c) => c.slice(s, e));
    check('裁剪：长度 = end-start', trimmed[0].length === e - s, `${trimmed[0].length}`);
    check('裁剪：内容等于 slice',
      Math.max(maxDiff(trimmed[0], expT[0]), maxDiff(trimmed[1], expT[1])) === 0);

    const removed = removeRange(src, s, e);
    const keep = N - (e - s);
    check('删除：长度 = frames-(end-start)', removed[0].length === keep, `${removed[0].length}`);
    const expR = src.map((c) => {
      const out = new Float32Array(keep);
      out.set(c.subarray(0, s), 0);
      out.set(c.subarray(e), s);
      return out;
    });
    check('删除：连接处与尾部内容正确',
      Math.max(maxDiff(removed[0], expR[0]), maxDiff(removed[1], expR[1])) === 0);
  }

  /* ---------- 7) 单声道 ---------- */
  {
    const src = makeChannels(4800, 1);
    const got = fadeRange(src.map((c) => new Float32Array(c)), { fadeIn: true });
    check('单声道淡入可用', got[0][0] === 0 && got[0][4799] === src[0][4799]);
  }

  /* ---------- 8) 工作区增长（先小后大，不重建错误） ---------- */
  {
    const small = makeChannels(1000);
    fadeRange(small, { fadeIn: true });
    const cap1 = editCapacity();
    const big = makeChannels(48000 * 10);
    const got = fadeRange(big.map((c) => new Float32Array(c)), { fadeIn: true });
    const exp = refFade(big, 0, big[0].length, true);
    check('工作区可增长（10 分钟素材）', editCapacity() > cap1 && maxDiff(got[0], exp[0]) === 0,
      `cap ${cap1} → ${editCapacity()}`);
  }

  /* ---------- 8b) 工作区行分配回归：先构建少量声道、再用更多声道但更短/等长的数据 ---------- */
  // 曾经的 bug：rows.resize() 新增的空行不会被分配（因为「容量没增长」跳过了分配循环），
  // 于是 aav_edit_ptr(1) 返回 0 → NO_BUFFER。这里是它的回归守卫。
  {
    const tryIt = (label, fn) => {
      try { fn(); check(label, true); }
      catch (err) { check(label, false, `code=${err && err.codeName}`); }
    };

    tryIt('单声道 → 等长立体声（不报 NO_BUFFER）', () => {
      fadeRange(makeChannels(2000, 1), { fadeIn: true });
      fadeRange(makeChannels(2000, 2), { fadeIn: true });
    });
    tryIt('立体声 → 更短的单声道', () => {
      fadeRange(makeChannels(5000, 2), { fadeIn: true });
      fadeRange(makeChannels(100, 1), { fadeIn: true });
    });
    tryIt('立体声 → 等长立体声（重复调用）', () => {
      fadeRange(makeChannels(3000, 2), { fadeIn: true });
      fadeRange(makeChannels(3000, 2), { fadeOut: true });
    });
  }

  /* ---------- 9) 错误模型 ---------- */
  const expectErr = (name, fn, want) => {
    try { fn(); check(name, false, '没有抛错'); }
    catch (err) { check(name, err && err.code === want, `code=${err && err.codeName} (${err && err.code})`); }
  };
  {
    const src = makeChannels(1000);
    expectErr('db=0 → INVALID_PARAMS', () => applyGainDbToRange(src.map((c) => new Float32Array(c)), { db: 0 }), 1);
    expectErr('db=NaN → INVALID_PARAMS', () => applyGainDbToRange(src.map((c) => new Float32Array(c)), { db: NaN }), 1);
    expectErr('区间长度 <2 的淡变 → INVALID_PARAMS', () => fadeRange(src.map((c) => new Float32Array(c)), { start: 10, end: 11 }), 1);
    expectErr('start > end → INVALID_PARAMS', () => trimToRange(src, 500, 100), 1);
    expectErr('3 声道 → INVALID_PARAMS', () => fadeRange(makeChannels(100, 3), { fadeIn: true }), 1);
    expectErr('各声道不等长 → INVALID_PARAMS',
      () => fadeRange([new Float32Array(100), new Float32Array(99)], { fadeIn: true }), 1);
    expectErr('空数组 → NO_BUFFER', () => fadeRange([], { fadeIn: true }), 5);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => { console.error('测试崩溃：', err); process.exit(1); });
