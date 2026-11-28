// 在 3D 页里接入真实引擎（一次性补丁，可重复执行）
const fs = require('fs');
const path = 'D:/ADD-A-VALVE-3D/web/index.html';
let s = fs.readFileSync(path, 'utf8');
const had = (needle) => s.includes(needle);
const must = (needle, label) => { if (!s.includes(needle)) { console.error('❌ 找不到锚点：' + label); process.exit(1); } };

// 1) import
if (!had("from './engine/audio.mjs'")) {
  must("import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';", 'OutputPass import');
  s = s.replace("import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';",
    "import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';\nimport { createValveNode } from './engine/audio.mjs';");
}

// 2) 引擎状态 + 启动逻辑（插在「开关」小节之前）
const engineBlock = `
/* ================= 真实引擎：ADD A VALVE wasm DSP =================
   上游 DSP（ValveProcessor.cpp）原封不动编译进 dist/addavalve.wasm，
   这里只负责：造一段演示信号 → 过引擎 → 取引擎自己的计量结果驱动表针与 LED。 */
rig.engine = { active: false, meter: null, ctx: null, node: null, source: null, gain: null, audible: false };

function makeDemoPhrase(ctx) {
  const sr = ctx.sampleRate, dur = 4;
  const buf = ctx.createBuffer(2, sr * dur, sr);
  const notes = [110, 146.83, 164.81, 196, 220, 164.81, 146.83, 130.81];
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let n = 0; n < notes.length; n++) {
      const start = Math.floor((n / notes.length) * d.length);
      const len = Math.floor(d.length / notes.length);
      const f = notes[n] * (ch === 0 ? 1 : 1.0015);
      for (let i = 0; i < len && start + i < d.length; i++) {
        const t = i / sr;
        const env = Math.exp(-3.0 * t) * (1 - Math.exp(-200 * t));
        const v = Math.sin(2 * Math.PI * f * t) * 0.62
                + Math.sin(2 * Math.PI * f * 2 * t) * 0.22
                + Math.sin(2 * Math.PI * f * 3 * t) * 0.10;
        d[start + i] += v * env * 0.55;
      }
    }
  }
  return buf;
}

async function startEngine() {
  if (rig.engine.active) return rig.engine;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
  const node = await createValveNode(ctx, {
    wasmUrl: './engine/addavalve.wasm',
    workletUrl: './engine/addavalve-worklet.js',
    params: { drive: 0.45, character: 0.55, warmth: 0.30, mix: 1, output: -3 },
  });
  const src = ctx.createBufferSource();
  src.buffer = makeDemoPhrase(ctx);
  src.loop = true;
  const gain = ctx.createGain();
  gain.gain.value = 0;            // 默认静音：只看表，不吵人
  src.connect(node.input);
  node.connect(gain);
  gain.connect(ctx.destination);
  node.onMeter = (m) => {
    rig.engine.meter = {
      peakDb: m.peak.map((v) => (v > 0 ? 20 * Math.log10(v) : -100)),
      rmsDb: m.rms.map((v) => (v > 0 ? 20 * Math.log10(v) : -100)),
      clipped: m.clipped,
    };
  };
  await ctx.resume();
  src.start();
  Object.assign(rig.engine, { active: true, ctx, node, source: src, gain });
  if (rig.demo) { rig.demo = false; btnDemo.classList.remove('on'); }
  console.log('[viewer] 引擎已接入：', 'latency =', node.node && 'worklet', 'sampleRate =', ctx.sampleRate);
  return rig.engine;
}

function toggleEngineAudio() {
  const e = rig.engine;
  if (!e.active) return;
  e.audible = !e.audible;
  e.gain.gain.setTargetAtTime(e.audible ? 0.18 : 0, e.ctx.currentTime, 0.05);
  btnAudio.classList.toggle('on', e.audible);
}

/* ================= 开关 ================= */`;
if (!had('真实引擎：ADD A VALVE wasm DSP')) {
  must('/* ================= 开关 ================= */', '开关分节');
  s = s.replace('/* ================= 开关 ================= */', engineBlock.trim());
}

// 3) updateRig：引擎优先
must('rig.target = rig.demo ? demoLevels(dt) : { L: -22, R: -22 };', 'updateRig target');
s = s.replace('rig.target = rig.demo ? demoLevels(dt) : { L: -22, R: -22 };',
`if (rig.engine && rig.engine.active && rig.engine.meter) {
    // 引擎给的是 dBFS 峰值，仪表刻度是 -20..+3，这里留 3 dB 余量对齐
    const toVu = (db) => Math.max(-22, Math.min(3, db + 3));
    rig.target = { L: toVu(rig.engine.meter.peakDb[0]), R: toVu(rig.engine.meter.peakDb[1]) };
  } else {
    rig.target = rig.demo ? demoLevels(dt) : { L: -22, R: -22 };
  }`);

// 4) CLIP 灯：引擎 clip 优先
must('const clipOn = rig.demo && rig.level[ch] > -0.5;', 'clip 判定');
s = s.replace('const clipOn = rig.demo && rig.level[ch] > -0.5;',
  'const clipOn = (rig.engine.active && rig.engine.meter && rig.engine.meter.clipped) || (rig.demo && rig.level[ch] > -0.5);');

// 5) 按钮引用 + 事件
must("const btnDemo = document.getElementById('btn-demo');", 'btnDemo');
s = s.replace("const btnDemo = document.getElementById('btn-demo');",
  "const btnDemo = document.getElementById('btn-demo');\nconst btnEngine = document.getElementById('btn-engine');\nconst btnAudio = document.getElementById('btn-audio');");

must("btnDemo.addEventListener('click', () => {", 'btnDemo handler');
s = s.replace("btnDemo.addEventListener('click', () => {",
`btnEngine.addEventListener('click', async () => {
  try {
    await startEngine();
    btnEngine.classList.add('on');
  } catch (err) {
    console.error('[viewer] 引擎接入失败', err);
    btnEngine.textContent = '引擎接入失败（见控制台）';
  }
});
btnAudio.addEventListener('click', toggleEngineAudio);

btnDemo.addEventListener('click', () => {`);

// 6) 快捷键 E
must("if (k === 'd') btnDemo.click();", 'keydown d');
s = s.replace("if (k === 'd') btnDemo.click();", "if (k === 'd') btnDemo.click();\n  if (k === 'e') btnEngine.click();");

fs.writeFileSync(path, s);
console.log('✅ 3D 页已接入引擎，文件大小', (s.length / 1024).toFixed(1), 'KB');
