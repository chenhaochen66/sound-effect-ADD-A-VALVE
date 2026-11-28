// ============================================================================
//  build/check-boundary.mjs
//  分层边界体检（AGENTS.md §3）：谁能写 DSP，谁不能。
//    L0 upstream/           逐字节不改（交给 verify-upstream.mjs）
//    L1 third_party/juce/   逐字节不改（交给 verify-third-party.mjs）
//    L2 platform/           只容器/声明，禁 DSP
//    shim/juce/JuceHeader.h 只负责接线，禁任何自写 DSP
//  用法：node build/check-boundary.mjs
// ============================================================================
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const fail = (msg) => { console.error(`❌ ${msg}`); failed++; };
const ok = (msg) => console.log(`✅ ${msg}`);

// ---- 1) shim/juce/JuceHeader.h 必须是纯接线（只有 include / 注释 / 空行）----
{
  const rel = 'shim/juce/JuceHeader.h';
  const path = join(root, rel);
  if (!existsSync(path)) {
    fail(`${rel} 不存在`);
  } else {
    const codeLines = readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//') && !l.startsWith('*')
                  && !l.startsWith('/*') && !l.startsWith('*/'));
    const offenders = codeLines.filter((l) => !/^#(pragma|include)/.test(l));
    if (offenders.length === 0) ok(`${rel} 是纯接线（${codeLines.length} 行 #include/#pragma，0 行代码）`);
    else fail(`${rel} 出现自写代码 ${offenders.length} 行，例如：${offenders.slice(0, 3).join(' | ')}`);
  }
}

// ---- 2) platform 只许容器：禁 DSP 关键字 ----
{
  const rel = 'platform/juce_platform.h';
  const txt = readFileSync(join(root, rel), 'utf8');
  // 逐行去掉注释后检查关键字
  const forbidden = [
    /\btanh\b/i, /\bbiquad\b/i, /\bhalfband\b/i, /\boversampl/i,
    /\bFilterDesign\b/, /\bprocessSamples(Up|Down)\b/, /\bFIR\b/,
    /\binterpolat/i, /\bdecimat/i,
  ];
  const hits = [];
  txt.split(/\r?\n/).forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, '');
    if (!code.trim()) return;
    for (const re of forbidden) if (re.test(code)) hits.push(`${i + 1}: ${line.trim().slice(0, 80)}`);
  });
  if (hits.length === 0) ok(`${rel} 无 DSP 算法关键字（只容器/声明）`);
  else fail(`${rel} 命中 DSP 关键字 ${hits.length} 处：\n   ${hits.slice(0, 6).join('\n   ')}`);
}

// ---- 3) lib/ 只许编辑运算，不许重实现上游 DSP ----
{
  const dir = join(root, 'lib');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.(cpp|h)$/.test(f)) : [];
  if (files.length === 0) {
    console.log('… lib/ 为空（编辑层未启用）');
  } else {
    const forbidden = [
      /\btanh\b/i, /\bbiquad\b/i, /\bhalfband\b/i, /\boversampl/i,
      /\bFilterDesign\b/, /\bprocessSamples(Up|Down)\b/, /\bFIR\b/, /\bIIR\b/,
      /\bJuceHeader\b/, /\bjuce::/, /juce_dsp/,
    ];
    const hits = [];
    for (const f of files) {
      const txt = readFileSync(join(dir, f), 'utf8');
      txt.split(/\r?\n/).forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        if (!code.trim()) return;
        for (const re of forbidden) if (re.test(code)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 70)}`);
      });
    }
    if (hits.length === 0) ok(`lib/（${files.length} 文件）只含编辑运算，不含上游 DSP / JUCE 依赖`);
    else fail(`lib/ 出现 DSP 重实现或 JUCE 依赖 ${hits.length} 处：\n   ${hits.slice(0, 6).join('\n   ')}`);
  }
}

// ---- 4) shim.legacy 不得再被构建引用 ----
{
  const txt = readFileSync(join(root, 'build', 'build.mjs'), 'utf8');
  if (/shim\.legacy/.test(txt)) fail('build.mjs 仍在引用 shim.legacy（历史自写垫片）');
  else ok('build.mjs 只引用 shim/（真 JUCE）');
}

// ---- 4) 上游与 JUCE 的逐字节校验（子脚本）----
for (const script of ['verify-upstream.mjs', 'verify-third-party.mjs']) {
  try {
    execFileSync(process.execPath, [join(root, 'build', script)], { stdio: 'pipe' });
    ok(`${script} 通过`);
  } catch (e) {
    fail(`${script} 失败：\n${(e.stdout?.toString() || '') + (e.stderr?.toString() || '')}`);
  }
}

console.log(failed === 0 ? '\n分层边界体检通过。' : `\n分层边界有 ${failed} 项不合格。`);
process.exit(failed === 0 ? 0 : 1);
