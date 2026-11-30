// ============================================================================
//  test/check-api-surface.mjs
//  对外契约一致性检查：index.d.ts / package.json 承诺的东西，运行时必须真的有。
//  用法：node test/check-api-surface.mjs
// ============================================================================
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

const load = (rel) => import(pathToFileURL(join(root, rel)).href);

// ---- 1) package.json 里声明的每个入口与类型文件都真实存在 ----
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
check('package.json 可解析且 version 与 VERSION 一致',
  pkg.version === readFileSync(join(root, 'VERSION'), 'utf8').trim(),
  `${pkg.name}@${pkg.version}`);

const entryProblems = [];
for (const [sub, target] of Object.entries(pkg.exports)) {
  const items = typeof target === 'string' ? { default: target } : target;
  for (const [cond, rel] of Object.entries(items)) {
    if (!existsSync(join(root, rel))) entryProblems.push(`${sub} → ${cond}: ${rel}`);
  }
}
check('exports 里每个路径都存在于磁盘', entryProblems.length === 0,
  entryProblems.length ? entryProblems.join(' | ') : `${Object.keys(pkg.exports).length} 个子路径`);
check('types 入口存在', existsSync(join(root, pkg.types)), pkg.types);
check('license 声明为 AGPL-3.0-or-later', pkg.license === 'AGPL-3.0-or-later', pkg.license);
for (const f of ['LICENSE', 'NOTICE', 'README.md', 'AGENTS.md']) {
  check(`随包分发 ${f}`, pkg.files.includes(f) && existsSync(join(root, f)));
}

// ---- 2) 运行时导出面必须覆盖 index.d.ts 的声明 ----
const dts = readFileSync(join(root, 'index.d.ts'), 'utf8');
const declared = [...dts.matchAll(/^export (?:const|function|class|interface|type)\s+([A-Za-z0-9_]+)/gm)]
  .map((m) => m[1]);
check('index.d.ts 可提取声明清单', declared.length > 20, `${declared.length} 项`);

const engine = await load('js/engine.mjs');
const audioModule = await load('js/audio.mjs');
const loaderModule = await load('js/wasm-loader.mjs');
const editModule = await load('js/edit.mjs');
const wavModule = await load('js/wav.mjs');
// index.d.ts 同时覆盖五个入口（./audio / ./loader / ./edit / ./wav 的 .d.ts 都从它再导出），
// 所以「运行时是否覆盖声明」要按全部入口的并集判定。
const runtimeNames = new Set([
  ...Object.keys(engine),
  ...Object.keys(audioModule),
  ...Object.keys(loaderModule),
  ...Object.keys(editModule),
  ...Object.keys(wavModule),
]);
const typeOnly = new Set(['ValveParams', 'ValveParamKey', 'AavErrorCode', 'MeterSnapshot',
  'BufferResult', 'EngineOptions', 'WasmSource', 'AavWasmExports',
  'ValveMeter', 'ValveNodeInfo', 'EditRange', 'FadeRange', 'GainRange',
  'WavInfo', 'WavDecodeResult']);
const missing = declared.filter((n) => !typeOnly.has(n) && !runtimeNames.has(n));
check('全部入口的运行时导出覆盖 index.d.ts 的值声明', missing.length === 0,
  missing.length ? `缺：${missing.join(', ')}` : `${declared.length - typeOnly.size} 个值 + ${typeOnly.size} 个类型`);

// ---- 3) 关键常量与运行行为 ----
check('AAV_VERSION = 1.0.0', engine.AAV_VERSION === '1.0.0', engine.AAV_VERSION);
check('AAV_ABI_VERSION = 5', engine.AAV_ABI_VERSION === 5, String(engine.AAV_ABI_VERSION));
check('AAV_ERROR 共 8 个码（OK + 7 类错误）', Object.keys(engine.AAV_ERROR).length === 8, Object.keys(engine.AAV_ERROR).join(','));
check('PARAM_RANGE 与 LINEAR_RANGE 是同一对象', engine.PARAM_RANGE === engine.LINEAR_RANGE);
check('DEFAULT_PARAMS 已冻结', Object.isFrozen(engine.DEFAULT_PARAMS));

const err = new engine.EngineError('unit-test', engine.AAV_ERROR.BLOCK_TOO_LARGE, 'x');
check('EngineError 形状正确',
  err instanceof Error && err.code === 4 && err.codeName === 'BLOCK_TOO_LARGE' && err.op === 'unit-test' && err.detail === 'x',
  `${err.name} code=${err.code} name=${err.codeName}`);

// ---- 4) 子路径模块导出面 ----
const audio = await load('js/audio.mjs');
const audioNeed = ['ensureWorklet', 'ValveAudioNode', 'createValveNode', 'renderValveOffline'];
check('audio.mjs 导出齐备', audioNeed.every((n) => n in audio), audioNeed.join(', '));

const loader = await load('js/wasm-loader.mjs');
const loaderNeed = ['loadWasmBinary', 'instantiate', 'getExports', 'AAV_ABI_VERSION'];
check('wasm-loader.mjs 导出齐备', loaderNeed.every((n) => n in loader), loaderNeed.join(', '));

// ---- 5) wasm 产物里每个 ABI 符号都真实导出 ----
{
  const { loadWasmBinary } = loader;
  const bytes = await loadWasmBinary(join(root, 'dist', 'addavalve.wasm'));
  const mod = await WebAssembly.compile(bytes);
  const names = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  const need = [...dts.matchAll(/\baav_[a-z_]+\s*\(/g)].map((m) => m[0].replace(/\s*\($/, ''));
  const absent = [...new Set(need)].filter((n) => !names.has(n));
  check('index.d.ts 声明的每个 aav_* 符号都在 wasm 里存在', absent.length === 0,
    absent.length ? `缺：${absent.join(', ')}` : `${new Set(need).size} 个符号`);
  check('wasm 里没有多余的未声明 aav_* 导出',
    [...names].filter((n) => n.startsWith('aav_')).every((n) => new Set(need).has(n)),
    [...names].filter((n) => n.startsWith('aav_')).length + ' 个');
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
process.exit(failed.length === 0 ? 0 : 1);


