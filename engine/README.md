# ADD A VALVE · 音频引擎库

> **它现在住在这里**：这份引擎库已经作为 `engine/` 并入源项目（`Zhou1019-1/sound-effect-ADD-A-VALVE`
> 的 fork）。`D:\ADD-A-VALVE-ENGINE` 只是它的本地构建副本，`dist\` 里的 wasm / DLL 由
> `node build\build.mjs` / `node build\build-native.mjs` 现场生成，**不进 git**。

## 这是什么

把上游 `sound-effect-ADD-A-VALVE` 的电子管染色 DSP（drive / character / warmth / mix / output）原样编译成一份 wasm，对外提供两层接口：Node 侧的同步整段处理，和浏览器侧的 WebAudio 节点。**会改变采样值的算法，本库一行都没自己写。**

三段版本声明（替换清单为空）：

| 项 | 值 |
|---|---|
| 库版本 | `1.0.0`（`VERSION` + `package.json`） |
| ABI 版本 | `4` —— wasm 侧 `aav_abi_version()` 返回 4（`wasm/addavalve_wasm.cpp:35`、`:410-414`）；JS 侧 `AAV_ABI_VERSION = 4`，加载时强校验，不匹配直接抛错 |
| 组成 | `upstream@5eceda3` + `juce@8.0.8` + `shim@2`（纯接线） |

「0 行自写 DSP」是可以用命令验的，不是口号：

- **L0 上游算法逐字节不改**：5 个文件 sha256 与源仓库 commit `5eceda3` 一致，哈希清单硬编码在 `build/verify-upstream.mjs:12-18`。
- **L1 JUCE DSP 逐字节不改**：`third_party/juce-8.0.8/` 36 个文件与 vendoring 记录一致（清单 `third_party/juce-8.0.8.sha256`，校验 `build/verify-third-party.mjs`）。
- **L2 平台层只放容器/声明**：`platform/juce_platform.h` 头注释写明「禁止任何滤波 / 过采样 / 平滑 / 延迟算法」（`platform/juce_platform.h:1-9`），判据是关键词扫描（`build/check-boundary.mjs:39-56`）。
- **shim 只做接线**：`shim/juce/JuceHeader.h` 只允许 `#pragma once` 与 `#include`（`build/check-boundary.mjs:20-36`）。
- 产物 `dist/addavalve.wasm` **96,352 B**（含 DC 阻断器 double 精度修复 + 出口前视限幅），引擎延迟 **59.5 + round(1.5 ms × 采样率)** 样本：44.1k = 125.5，48k = 131.5，96k = 203.5（前视限幅器贡献 66/72/144）。

## 30 秒上手

### Node（整段处理，最适合离线渲染 / 批处理）

```js
import { loadEngineModule, ValveEngine } from 'add-a-valve-engine';

// wasm 来源可以是 URL、文件路径、ArrayBuffer、Uint8Array 或 Response
await loadEngineModule('./node_modules/add-a-valve-engine/dist/addavalve.wasm');

const engine = new ValveEngine({ sampleRate: 48000, channels: 2, maxBlockSize: 512 });
engine.setParams({ drive: 0.45, character: 0.5, warmth: 0.3, mix: 1, output: -2 });

const left  = new Float32Array(48000); // 1 秒 · 填你自己的素材
const right = new Float32Array(48000);
const { channels, meter } = engine.processBuffer([left, right], { chunkFrames: 512 });

console.log(engine.latencySamples); // 44.1k 下 125.5（含限幅器前视 66）
console.log(meter.rmsDb, meter.peakDb, meter.clipped);
engine.destroy();                   // 必调：实例池只有 8 个槽位
```

来源类型判定见 `js/wasm-loader.mjs:10-32`；`processBuffer` 会按 `chunkFrames` 自动分块，不限总长度（`js/engine.mjs:257-289`）。

### 浏览器（实时，接进 WebAudio 图）

```html
<script type="module">
import { createValveNode } from 'add-a-valve-engine/audio';

const ctx = new AudioContext();
await ctx.resume();

const valve = await createValveNode(ctx, {
  wasmUrl: '/engine/addavalve.wasm',
  workletUrl: '/engine/addavalve-worklet.js',
  params: { drive: 0.45, character: 0.5, warmth: 0.3, mix: 1, output: -2 },
});

// 声源 → valve.input → 目的地
const src = ctx.createMediaElementSource(document.querySelector('audio'));
src.connect(valve.input);
valve.connect(ctx.destination);

valve.onMeter = ({ rms, peak, clipped }) => {
  // rms / peak 是线性幅度；要 dBFS 直接用 valve.rmsDb / valve.peakDb
};
</script>
```

`createValveNode` 会先注册 AudioWorklet 再把 wasm 字节传给音频线程（`js/audio.mjs:69-83`）；节点内部固定 2 进 2 出、`channelCountMode: 'explicit'`（`js/audio.mjs:73-80`），worklet 用 128 帧一块跑，每约 53 ms 回传一次计量（`js/addavalve-worklet.js:9`、`:48`、`:99-110`）。

跑浏览器端前要把两个产物放到可服务的目录：`dist/addavalve.wasm` 与 `js/addavalve-worklet.js`（默认路径见 `js/audio.mjs:13`、`:69`）。AudioWorklet 需要安全上下文（`https:` 或 `localhost`）——这是浏览器平台要求，不是本库的限制。

## 安装与文件布局

本库**没有发布到 npm**，是本地包：用路径或 `file:` 依赖引用。

```jsonc
// 宿主项目的 package.json
{
  "dependencies": {
    "add-a-valve-engine": "file:../ADD-A-VALVE-ENGINE"
  }
}
```

`package.json` 的 exports 映射：

| 子路径 | 指向 | 用途 |
|---|---|---|
| `add-a-valve-engine` | `js/engine.mjs` | Node/浏览器通用的同步引擎与计量 |
| `add-a-valve-engine/edit` | `js/edit.mjs` | 编辑运算：裁剪 / 删除 / 淡变 / 增益 / 峰值（实现在 wasm 里） |
| `add-a-valve-engine/wav` | `js/wav.mjs` | WAV 封装与解析（PCM8/16/24/32 · float32/64 · EXTENSIBLE） |
| `add-a-valve-engine/audio` | `js/audio.mjs` | WebAudio 封装（AudioWorklet 节点、离线渲染） |
| `add-a-valve-engine/loader` | `js/wasm-loader.mjs` | wasm 载入 / 实例化 / ABI 校验（一般无需直接用） |
| `add-a-valve-engine/wasm` | `dist/addavalve.wasm` | 二进制产物，可当静态资源复制 |
| `add-a-valve-engine/worklet` | `js/addavalve-worklet.js` | AudioWorkletProcessor，供 `addModule()` |

类型入口：`index.d.ts`（主入口）、`audio.d.ts`、`loader.d.ts`（后两个从 `index.d.ts` 精确再导出，避免两份定义漂移）。
已用 `tsc --strict` 对三个声明文件与一个消费者工程做过类型检查，`exit 0`。

```text
ADD-A-VALVE-ENGINE/
├─ js/                        L4 调度层（engine.mjs / audio.mjs / wasm-loader.mjs / addavalve-worklet.js）
├─ wasm/addavalve_wasm.cpp    L3 C ABI 胶水（只做内存与参数映射）
├─ lib/                       L2b 编辑 + 格式运算（addavalve_edit.cpp / addavalve_wav.cpp）
├─ platform/juce_platform.h   L2 容器/声明层
├─ third_party/juce-8.0.8/    L1 JUCE 原文（36 文件）
├─ upstream/                  L0 上游算法原文（5 文件）
├─ shim/juce/                 接线（JuceHeader.h + JuceDspImpl.cpp 单 TU 拼接）
├─ dist/addavalve.wasm        线上产物
├─ build/                     编译与四道校验
├─ test/                      25 项断言 + 接口一致性检查 + 三个诊断脚本
├─ package.json               包元数据（exports / files / scripts / license）
├─ index.d.ts, audio.d.ts, loader.d.ts   类型声明
├─ VERSION                    1.0.0
├─ LICENSE                    AGPL-3.0 全文
└─ NOTICE                     逐层来源与授权声明（L0/L1/L2/L3/L4）
```

重新编译 wasm：`node build/build.mjs`（zig 0.12.0-dev，参数见 `build/build.mjs:48-73`）。想先出候选、测过再上线：`AAV_OUT=candidate.wasm` 指定产物名（`build/build.mjs:34-36`），`AAV_WASM=candidate.wasm` 指定被测文件（`test/test-engine.mjs:17-21`）。

## API 表

### `import { ... } from 'add-a-valve-engine'`

| 成员 | 类型 | 说明 | 何时用 |
|---|---|---|---|
| `AAV_VERSION` | `'1.0.0'` | 库语义化版本 | 版本显示、兼容判断 |
| `AAV_ABI_VERSION` | `4` | 期望的 wasm ABI；加载时不匹配即抛错 | 自检 / 报错信息 |
| `DEFAULT_PARAMS` | frozen `{drive:0.25, character:0.35, warmth:0.25, mix:1.0, output:0.0}` | 默认参数（`js/engine.mjs:22-28`，与上游 `ValveParameters.h:5-9` 一致） | 初始化 UI |
| `PARAM_RANGE` | frozen `{drive:[0,1], character:[0,1], warmth:[0,1], mix:[0,1], output:[-24,24]}` | 合法区间；`LINEAR_RANGE` 是同一对象的别名（`js/engine.mjs:16`） | 建滑条 / 校验输入 |
| `AAV_ERROR` | `{OK:0, INVALID_PARAMS:1, NO_INSTANCE:2, MAX_INSTANCES:3, BLOCK_TOO_LARGE:4, NO_BUFFER:5, NOT_READY:6}` | C ABI 错误码的 JS 镜像（C 侧 `wasm/addavalve_wasm.cpp:40-49`） | 比对 `EngineError.code` |
| `EngineError` | `class extends Error` | 字段 `code:number` / `codeName:string` / `op:string`（触发它的 ABI 函数名） | `catch` 时定位是哪个调用失败 |
| `loadEngineModule(source)` | `async (URL\|string\|ArrayBuffer\|Uint8Array\|Response) => exports` | 载入并校验 ABI；同一模块内只实例化一次，多个引擎共享（`js/engine.mjs:74-27`） | 进程启动时调一次 |
| `dBToGain(db)` | `(number) => number` | `-100 dB` 及以下归零（`js/engine.mjs:72`） | 把 output 参数换算成线性增益 |
| `ValveEngine` | `class` | 见下 | —— |

### `ValveEngine`

| 成员 | 类型 | 说明 | 何时用 |
|---|---|---|---|
| `new ValveEngine({sampleRate=48000, channels=1\|2, maxBlockSize=512})` | —— | `channels` 只取 1 或 2；`maxBlockSize` 钳在 16–8192（`js/engine.mjs:33-38`）；构造时创建实例并要求 wasm 已载入（`:34-41`） | 每个处理链一个 |
| `.channels` / `.maxBlockSize` / `.sampleRate` | `number` | 只读快照 | 分配缓冲 |
| `.params` | `object` | 当前生效参数（已 clamp） | 读回给 UI |
| `.handle` | `number` | wasm 实例句柄，`>=0` 表示有效；`-1` 表示已销毁 | 调试/自检 |
| `.get latencySamples` | `number` | 引擎上报延迟 = 59.5 + 限幅前视；48 kHz 下 131.5（`js/engine.mjs:205`） | 宿主补偿干路 |
| `.get latencySeconds` | `number` | `latencySamples / sampleRate`（`:91`） | 时间域对齐 |
| `.get maxBlock` | `number` | wasm 侧实际块上限（`:92`） | 校验分块 |
| `.prepare(sampleRate, maxBlockSize?)` | `=> this` | 采样率/块大小变化时重建 DSP，**保留参数**（`:70-78`，末尾重投 `setParams`） | 设备换采样率、宿主改 buffer size |
| `.setParams(partial)` | `=> this` | 局部更新；越界自动 clamp 到 `PARAM_RANGE`（`:80-86`），NaN 由 C 侧拒绝 | 旋钮拖动 |
| `.reset()` | `=> this` | 清空滤波器/延迟线状态（`js/engine.mjs:183`，C 侧 `wasm/addavalve_wasm.cpp:166-177`） | 跳转播放位置、切歌 |
| `.processInterleaved(float32, frames)` | `=> {rms:[L,R], peak:[L,R], clipped:boolean}` | 交织缓冲**原地**写回；`frames` 不得超过 `maxBlockSize`（`:100-112`） | 与既有交织管线对接 |
| `.processPlana(float32[], frames)` | `=> 同上` | 每声道一个数组，**原地**处理；声道不足时按 0 补（`:117-131`） | WebAudio / 分轨缓冲 |
| `.processBuffer(float32[], {chunkFrames=512})` | `=> {channels, meter}` | 整段处理，自动分块；返回新数组，不改入参（`:138-162`）。`chunkFrames` 源码当前默认 `this.maxBlockSize`（`:138`），默认块 512 时两者相同 | 离线渲染、导出 |
| `.static rmsToVuDb(rms, tauSeconds=0.3, previousDb=-60, sampleRate=48000)` | `=> number` | 指数平滑的 dB 值（VU 手感）；内部时间常数按 48 kHz 计（`:165-169`） | 表针/电平条 |
| `.destroy()` | `void` | 释放 wasm 实例槽位，重复调用安全（`:171-176`） | 组件卸载、`beforeunload` |

`processBuffer` 的 `meter` 字段：`{peak:[L,R], rms:[L,R], rmsDb:[L,R], peakDb:[L,R], clipped:boolean, samples:number}`，RMS 按样本数能量加权（`js/engine.mjs:142-161`）。

### `import { ... } from 'add-a-valve-engine/audio'`

| 成员 | 类型 | 说明 | 何时用 |
|---|---|---|---|
| `ensureWorklet(ctx, {workletUrl})` | `async => boolean` | 同一 `AudioContext` 只 `addModule` 一次（`js/audio.mjs:13-19`） | 自行建节点前 |
| `createValveNode(ctx, {wasmUrl, workletUrl, params})` | `async => ValveAudioNode` | 一行接入：注册 worklet + 取 wasm 字节 + 建 `AudioWorkletNode`（`:69-83`） | 实时处理 |
| `ValveAudioNode` | `class` | 字段 `ctx` / `node` / `input` / `output` / `meter` / `info` / `onMeter`；`info` 在 worklet 就绪后回填 `{latency, maxBlock, sampleRate}`（`:22-42`） | —— |
| `.setParams(params)` | `=> this` | 投递到音频线程（`:44-47`） | 旋钮 |
| `.get rmsDb` / `.get peakDb` | `number[]` | 线性值转 dBFS，0 映射为 `-100`（`:50-56`） | 电平显示 |
| `.connect(dest)` / `.disconnect()` / `.dispose()` | —— | 转发到内部节点；`dispose` 容错（`:58-61`） | 接线/拆除 |
| `renderValveOffline(audioBuffer, params, {wasmUrl, moduleLoader})` | `async => {buffer, meter}` | 拿同一个 wasm 离线跑一遍任意 `AudioBuffer`，返回新 `AudioBuffer`（`:89-117`） | 导出、A/B 对比 |

浏览器侧的计量是「20 个 block 合并后上报」（`js/addavalve-worklet.js:9`、`:99-121`），约 53 ms 一次，和上游 MeterPanel 按 30 Hz 消费 FIFO 的语义对齐（`js/addavalve-worklet.js:17-19`），所以别拿它当逐块瞬时值用。

### `import { ... } from 'add-a-valve-engine/edit'`

编辑运算。实现在 wasm 侧 `lib/addavalve_edit.cpp`（L2b：本库自写、只处理编辑语义），
JS 层只做「搬进/搬出 wasm 工作区 + 错误映射」，**没有逐样本算术**。
前置条件：先 `await loadEngineModule(...)`；工作区是全局单例（离线编辑，不要并发）。

| 成员 | 类型 | 说明 | 何时用 |
|---|---|---|---|
| `fadeRange(channels, {start, end, fadeIn})` | `Float32Array[]`（原地） | `position = i/(count-1)`，首样本 0、末样本 1；`fadeIn:false` 用 `1-position`（`lib/addavalve_edit.cpp:115-146`） | 淡入/淡出 |
| `applyGainDbToRange(channels, {start, end, db})` | `Float32Array[]`（原地） | `g = 10^(db/20)`；`\|db\| ≤ 96` 且 `db ≠ 0`（`:148-172`） | 增益 |
| `peakOfRange(channels, {start, end})` | `number` | `max\|x\|`（`:175-197`） | 导出前削波提示 |
| `trimToRange(channels, start, end)` | `Float32Array[]`（新） | 保留 `[start,end)`（`:200-219`） | 裁剪到选区 |
| `removeRange(channels, start, end)` | `Float32Array[]`（新） | 抹掉 `[start,end)`，尾部左移（`:222-242`） | 删除选区 |
| `editCapacity()` | `number` | 工作区当前可容纳帧数（只增不减） | 诊断 |

浮点口径：一律「double 计算 → float32 存储」，与 JS `Float32Array` 行为一致，所以
`node test/test-edit.mjs` 里与独立 JS 参考实现的对拍是 **max|diff| = 0**（不是「差不多」）。
撤销/重做、选区、历史预算仍属宿主职责——那是 UI 状态，不是音频运算。

### `import { ... } from 'add-a-valve-engine/wav'`

WAV 容器。编码（限幅 + 取整）与解析（任意 chunk 顺序、`WAVE_FORMAT_EXTENSIBLE`）都在 wasm 侧
`lib/addavalve_wav.cpp`，JS 只做搬运。**编码结果与页面旧 JS 编码器逐字节一致**，换实现不改输出。

| 成员 | 类型 | 说明 | 何时用 |
|---|---|---|---|
| `encodeWav(channels, sampleRate, format=1)` | `Uint8Array` | `0/pcm16 · 1/pcm24 · 2/pcm32 · 3/float32`；也接受 `'wav24'`/`'wav32f'` 旧名（`js/wav.mjs:73-99`） | 导出 |
| `decodeWav(bytes)` | `{channels, sampleRate, frames, bitsPerSample, tag, format}` | PCM 8/16/24/32、float 32/64、EXTENSIBLE；`data` 被截断时按可读部分解析（`:101-152`） | 导入/校验 |
| `wavInfo(bytes)` | 同上但无采样 | 只读头部，用来判断素材是否可用 | 导入前检查 |
| `formatName(id)` | `string` | `'PCM16' / 'PCM24' / 'PCM32' / 'FLOAT32'` | UI 显示 |
| `WAV_FORMAT` | frozen 常量表 | `PCM16..FLOAT32` 与同名小写别名 | 避免魔数 |

字节口径（与上游桌面版一致）：24-bit 先钳到 `[-1,1]`，`q = Math.round(s * 8388607)`，写 int32 低 3 字节；
float32 直写 IEEE754 **不限幅**。`Math.round` 用的是 JS 语义（`floor(x+0.5)`，负半数向 +∞），
不是 C 的 `lround` —— 这是最容易搞错的一处，`test/test-wav.mjs` 专门构造了 `±0.5/8388607` 的临界样本对拍。

解码标度用 WAV 通行口径 `÷2^(n−1)`，编码用 `round(s·(2^(n−1)−1))`，两侧天然不对称，
所以**往返误差上界是 1.5 LSB**（pcm16 ≈ 4.6e-5、pcm24 ≈ 1.8e-7），不是 1 LSB。float32 往返位精确。

**FLAC / MP3 不在本库**：那属于编解码器，交给宿主（浏览器 `decodeAudioData`、Node 侧 ffmpeg，
或将来接插件式 `codec` 接口）。上游桌面版本质上也是外挂 lame/ffmpeg。

### C ABI（wasm 导出，域名 `aav_`）

签名与导出行号（`wasm/addavalve_wasm.cpp`，共 19 个；另有 9 个编辑导出在 `lib/addavalve_edit.cpp`，
完整清单用 `node test/check-api-surface.mjs` 对账）：

| 导出 | 签名 | 行 |
|---|---|---|
| `aav_create` | `int (int channels, double sampleRate, int maxBlockSize)` → handle，失败 `-1` | `:82-121` |
| `aav_destroy` | `void (int handle)` | `:123-136` |
| `aav_prepare` | `int (int handle, double sampleRate, int maxBlockSize)` → 1/0 | `:138-164` |
| `aav_reset` | `void (int handle)` | `:166-177` |
| `aav_latency` | `float (int handle)` | `:179-186` |
| `aav_set_params` | `void (int handle, float drive, float character, float warmth, float mix, float outputDb)` | `:188-215` |
| `aav_buffer` | `float* (int handle)` —— plana 工作缓冲首址 | `:218-225` |
| `aav_max_block` | `int (int handle)` | `:227-234` |
| `aav_process_interleaved` | `void (int handle, float* interleaved, int frames)`，原地 | `:237-309` |
| `aav_meter` | `void (int handle, float* out)`，写 5 个 float | `:312-330` |
| `aav_scratch` | `float* (int handle, int floats)` —— 中转缓冲，按需扩容 | `:333-356` |
| `aav_meter_ptr` | `float* (int handle)` —— 指向 `[rmsL,rmsR,peakL,peakR,clipped]` | `:359-369` |
| `aav_last_error` | `int ()` —— 最近一次导出的错误码，0 = 成功 | `:376-380` |
| `aav_instance_count` | `int ()` —— 当前存活实例数 | `:383-391` |
| `aav_max_instances` | `int ()` —— 实例池容量（8） | `:394-398` |
| `aav_version_major` | `int ()` | `:400-401` |
| `aav_version_minor` | `int ()` | `:403-404` |
| `aav_version_patch` | `int ()` | `:406-407` |
| `aav_abi_version` | `int ()` → 4 | `:410-414` |

只有 `random_get` 这一个 WASI 调用被真实实现，其余 WASI 导入一律 no-op（`js/wasm-loader.mjs:34-50`）——DSP 路径不需要它们。

## 参数语义

五个参数在 0–1 上线性（`output` 是 dB），上游用 `jlimit` 钳制（`upstream/src/dsp/ValveProcessor.cpp:62-68`），JS 侧 `setParams` 也先 clamp 一遍（`js/engine.mjs:80-86`），所以传越界值不会炸，只会被夹住。

| 参数 | 范围 | 默认 | 实际做什么 | 证据 |
|---|---|---|---|---|
| `drive` | 0–1 | 0.25 | 进非线性之前的增益：`gain = 1 + 11 · drive^1.35` | `ValveProcessor.cpp:73` |
| `character` | 0–1 | 0.35 | 对称 `tanh` ↔ 非对称偏置之间的混合比 | `ValveProcessor.cpp:85-93` |
| `warmth` | 0–1 | 0.25 | 一阶低通柔化高频：`cutoff = 18000 − 12500 · warmth` Hz | `ValveProcessor.cpp:141-154` |
| `mix` | 0–1 | 1.0 | 干湿比，干路已被延迟补偿 | `ValveProcessor.cpp:156-158` |
| `output` | −24–+24 dB | 0.0 | 末级补偿增益 | `ValveProcessor.cpp:77`、`:158` |

四个容易误解的点：

1. **`drive` 是前级增益，不是失真量**。它先把信号乘上 1–12 倍，再进 `tanh`；`drive=0` 时增益为 1，失真仍不是 0（`tanh` 本身弯曲）。实测 `drive=0, character=0, amp=0.5` 的 THD 是 **1.96%**，与上游参考模型的 1.95% 对齐。
2. **`character` 是两种曲线之间插值**：`0` 全对称 `tanh`，`1` 全非对称（偏置 `0.42`，并按 `1 − tanh(bias)²` 做导数归一，保证小信号斜率不变），最后整体乘 `0.82`（`ValveProcessor.cpp:88-92`）。所以它主要改变**偶次谐波**：`character=1` 时 H2/H1 = 10.06%，`character=0` 时 H3/H1 = 26.89%。
3. **`warmth` 不是纯低通**。它算一阶低通状态 `state`，然后按 `0.38 · warmth` 混回去：`warmed = x + 0.38·warmth·(state − x)`（`ValveProcessor.cpp:152-154`）。所以全开也只有 38% 的低通量，听感是「柔化」而不是「糊掉」，同时截止频率从 18 kHz 落到 5.5 kHz。
4. **`mix` 的干路是延迟对齐过的**。湿路要过 2 级过采样（4×），干路走同一长度的 `dryDelay`（`ValveProcessor.cpp:28-33`、`:156-157`），最后 `out = outputGain · (dry + mix·(wet − dry))`（`:158`）。因此 `mix=0` 输出的是延迟后的原声，不是零延迟原声——宿主仍须按 59.5 样本补偿整体延迟。

五个参数都带 20 ms 平滑（`ValveProcessor.cpp:35-39`），拖旋钮不会有 zipper noise；`reset()` 会把平滑值直接跳到目标值（`:55-59`），避免复位后残留斜坡。

## 延迟与对齐

**59.5 样本的来历**：过采样是 2 级半带 FIR（`ValveProcessor.cpp:10-13`），每级 2×，累计 4×（`:15`）。JUCE 的延迟按「该级的 `(orderUp + orderDown)/2`，再除以该级累计上采样倍数」折算到基础采样率：

```
stage 0: 98 / 2 = 49.0
stage 1: 42 / 4 = 10.5
                 ------
                  59.5 样本
```

`aav_latency()` 直接读 `processor.getLatencyInSamples()`，也就是 JUCE 过采样对象算出来的值（`wasm/addavalve_wasm.cpp:179-186` → `ValveProcessor.cpp:80-83`），不是手写的常数。这也是本库踩过的最贵的坑：早期版本按 `98/1 + 42/2 = 119` 上报，整整 2 倍，`mix` 旋钮一直在做错相叠加。（折算规则与历史错误的完整记录见 `AGENTS.md:126`、`:132`。）

**宿主为什么必须补偿干路**：引擎输出比输入晚 59.5 个样本。做旁通/干湿并联时，如果旁通支路不延迟，两支路就会错开 59.5 个样本；1 kHz 下这已经是约 4.5° 的相位差，中高频叠加会明显凹陷。宿主的正确做法是把 `latencySamples`（或 `latencySeconds`）报给音频后端，或自己给旁通支路加等长延迟。

**验证方法（不要只看「上报延迟 vs 实测脉冲」）**：`mix=0` 时输出就是被延迟的干路，测出来的「实测延迟」正是引擎自己报的数，天然自洽，证明不了对齐。真正有效的是**小信号同相叠加**：

- 条件：`mix=0.5`、1 kHz、−60 dBFS（`test/test-engine.mjs:83-102`）。
- 此时 `tanh` 近似线性，湿路增益实测 0.82，若两路同相，输出幅度应 ≈ `amp · (0.5 + 0.5 · 0.82) = 9.100e-4`。
- 实测 **9.089e-4**，偏差 **0.1%**。补偿错几十个样本，这个数字会立刻塌下去（历史版本实测偏低 26.9% / 43.6%，见 `AGENTS.md` §5 坑 17）。

延迟数值本身也由测试盯住：脉冲响应峰值与上报值差 ≤ 1 样本（实测 59 / 上报 59.50），且峰值邻域能量和为 1.0000（`test/test-engine.mjs:65-81`），说明分数延迟是摊在相邻采样点上的，不是被截断。

## 错误模型

C 侧只维护**一个**全局错误码 `gLastError`，每次导出调用都会先写成功或失败码（`wasm/addavalve_wasm.cpp:51-52`），void 返回的函数失败后靠 `aav_last_error()` 判定（`:376-380`）。JS 侧把它翻成异常抛出，异常带 `code` / `codeName` / `op`。

| 码 | 名称 | 触发条件（C 侧证据） |
|---|---|---|
| 0 | `OK` | 成功路径统一写 0，例如 `aav_create` 成功（`:115`）、`aav_process_interleaved` 尾部（`:308`） |
| 1 | `INVALID_PARAMS` | `channels` 不在 1–2、`sampleRate <= 0`、`maxBlockSize` 不在 16–8192（`:86-91`、`:148-152`）；五个参数任一为 NaN/Inf（`:199-205`）；`frames <= 0`（`:251-255`）；`floats <= 0`（`:342-346`） |
| 2 | `NO_INSTANCE` | handle 越界或已销毁 —— `destroy`（`:127-131`）、`prepare`（`:141-146`）、`reset`（`:176`）、`latency`（`:184`）、`set_params`（`:192-196`）、`buffer`（`:223`）、`max_block`（`:232`）、`process_interleaved`（`:241-245`）、`meter`（`:316-320`）、`scratch`（`:337-341`）、`meter_ptr`（`:363-367`） |
| 3 | `MAX_INSTANCES` | 实例池 8 个槽位全占满（`:119`，容量 `:27`） |
| 4 | `BLOCK_TOO_LARGE` | `frames > maxBlock` —— 以前是 `jmin` 静默截断，现改为明确拒绝（`:256-261`） |
| 5 | `NO_BUFFER` | 传入指针为 `nullptr`：`process_interleaved`（`:246-250`）、`meter`（`:321-325`） |
| 6 | `NOT_READY` | 未 `prepare` 就调用处理（`:262-266`） |

JS 侧用法：

```js
import { AAV_ERROR, EngineError } from 'add-a-valve-engine';

try {
  engine.processInterleaved(buffer, 4096); // 超过 maxBlockSize=512
} catch (err) {
  if (err instanceof EngineError && err.code === AAV_ERROR.BLOCK_TOO_LARGE) {
    // err.op === 'aav_process_interleaved'
    // 拆块重发
  }
}
```

返回值语义也要记：`aav_create` 失败返回 `-1`（`:90`、`:120`），`aav_prepare` 失败返回 `0`、成功返回 `1`（`:145`、`:151`、`:163`）。`ValveEngine` 构造时若拿到 `handle < 0` 会直接抛错（`js/engine.mjs:41`）。

## 实例与生命周期

- **最多 8 个实例**：`kMaxInstances = 8`（`wasm/addavalve_wasm.cpp:27`），第 9 个 `aav_create` 返回 `-1` 并写 `MAX_INSTANCES`（`:119`）。运行时可以用 `aav_instance_count()` / `aav_max_instances()` 观测（`:383-398`）。
- **全局单 wasm 实例共享**：`loadEngineModule` 只实例化一次，exports 存在模块级变量里，多个 `ValveEngine` 共用同一份线性内存、各持自己的 handle（`js/engine.mjs:74-27`、`:34-40`）。因此载入一次就够，重复调用会重新实例化并让旧引擎的 handle 失效。
- **`destroy()` 必调**：C 侧 `delete` 实例并把槽位清成 `nullptr`（`wasm/addavalve_wasm.cpp:123-136`）；不调就永远占着 8 个槽位之一，且 wasm 线性内存不会回收。JS 侧 `destroy()` 可重复调用，`handle` 归 `-1`（`js/engine.mjs:171-176`）。
- **`prepare()` 会重建 DSP 链**：重新 `new` 过采样器、重算 DC 滤波器系数、重设 `dryDelay`（`ValveProcessor.cpp:3-43`，C 侧 `wasm/addavalve_wasm.cpp:138-164`）。所以采样率或块大小一变就必须调，别指望它自适应。
- **参数在 `prepare` 后保留**：`prepare` 末尾会重新下发当前 `params`（`js/engine.mjs:158`），上游 `prepare` 内部也会 `setParameters(parameters)` + `reset()`（`ValveProcessor.cpp:41-42`）。但滤波器状态会被清空——需要连续听感的话，在 `prepare` 后重放一小段预热。
- **`reset()` 不等于 `prepare()`**：它只清状态（过采样器、DC 滤波器、延迟线、warmth 状态），不动分配（`ValveProcessor.cpp:45-60`）。

## 分层与完整性校验

| 层 | 内容 | 体量 | 规则 |
|---|---|---|---|
| L0 `upstream/` | 上游算法原文 | 5 文件 11.1 KB | 逐字节不改 + sha256 |
| L1 `third_party/juce-8.0.8/` | JUCE DSP 原文 | 36 文件 597.9 KB | 逐字节不改 + sha256 |
| L2 `platform/` | 容器/声明 | 1 文件 25.8 KB | 允许自写，禁 DSP 算法 |
| L3 `wasm/` | C ABI 胶水 | 1 文件 11.9 KB | 只做内存/参数映射 |
| L2b `lib/` | 编辑 + 格式运算（裁剪/删除/淡变/增益/峰值 · WAV 封装与解析） | 4 文件 25.5 KB | 本库自写，只处理编辑与容器语义，不重实现上游音色链 |
| L4 `js/` | 调度 + 计量搬运 | 7 文件 39.3 KB | 不做 DSP |
| L5 应用（3D 页面等） | 调用方 | —— | 只调 L4 |

四道校验，全绿才算「边界没破」：

```powershell
node build\verify-upstream.mjs      # 上游 5 文件 sha256
node build\verify-third-party.mjs   # JUCE 36 文件 sha256
node build\check-boundary.mjs       # L0/L1/L2/纯接线/DSP 关键字 一起体检
node test\test-engine.mjs           # 25 项断言（音频指标 + 错误模型/实例池/版本）
node test\test-edit.mjs            # 25 项编辑运算对拍（与独立 JS 参考实现逐样本零差）
node test\test-wav.mjs             # WAV 编解码对拍（与旧 JS 编码器逐字节一致 + 解析健壮性）
node test\test-stress.mjs          # 32 项长跑与极端参数（600 s 流式 / 病态输入 / 生命周期）
node test\null-test.mjs --selftest  # 零差工具自证（判对「相同」也判对「不同」）
node test\test-crossbackend.mjs    # 8 项：wasm 后端 vs 原生后端一致性
node build\build-native.mjs        # 原生产物 + 两遍自测（静态 / 链接 DLL）
node test\check-api-surface.mjs     # 对外契约：package.json / index.d.ts / wasm 导出三者对得上
```

期望输出：

- `verify-upstream.mjs` —— 5 行 `✅`，末行 `上游 5 个文件全部与源仓库逐字节一致（核心逻辑未被修改）。`，退出码 0。
- `verify-third-party.mjs` —— 末行 `L1 层 36 个 JUCE 8.0.8 文件全部逐字节一致。`，退出码 0。
- `check-boundary.mjs` —— 5 行 `✅`（含「`shim/juce/JuceHeader.h` 是纯接线（16 行 #include/#pragma，0 行代码）」「`platform/juce_platform.h` 无 DSP 算法关键字」），末行 `分层边界体检通过。`，退出码 0。
- `test-engine.mjs` —— 25 行 `✅`，末行 `25/25 项通过`，退出码 0。
- `check-api-surface.mjs` —— 20/20，含 `exports 里每个路径都存在于磁盘`、`三个入口的运行时导出覆盖 index.d.ts 的全部值声明`、`wasm 里没有多余的未声明 aav_* 导出`。

`test-engine.mjs` 里那 25 项是可引用的硬数字（前 16 项是音频指标，后 9 项是错误模型 / 实例池 / ABI 版本契约）：

| 断言 | 实测 |
|---|---|
| 实例创建 | `latency=59.500 samples` |
| 上报延迟 vs 实测 | 59 / 59.50（±1 内） |
| 干路能量守恒 | 峰值邻域和 1.0000 |
| 湿/干相位对齐 | wet 增益 0.8200，9.089e-4 vs 期望 9.100e-4 → 偏 0.1% |
| THD 随 drive 上升 | 6.67% → 23.12% → 33.51%（drive 0.05 / 0.5 / 0.95） |
| 低失真基准 | `drive=0, character=0, amp=0.5` → THD **1.96%**（参考模型 1.95%） |
| 高驱动染色 | 33.51% |
| −60 dBFS 线性度 | THD **0.0000%** |
| 电平无关性 | −60 / −70 dBFS 均 **0.0000%** |
| 块大小无关性 | 128 帧 / 512 帧 均 0.0000% |
| 可听带频响 | 100 Hz–19 kHz 相对 1 kHz 偏差 **≤ 0.03 dB** |
| character 偶次谐波 | `character=1` 时 H2/H1 10.06% |
| output −6 dB | 0.501 |
| 计量 peak / rms | 与 JS 独立计算一致（0.9991 / 0.7077） |
| 左右声道串扰 | `L=0.6519 R=0.0e+0` |

两个附加诊断脚本（纯数值，不做判定，用于版本对比）：

- `node test\diag-alias.mjs` —— 3 kHz、`drive=0.9` 时非谐波残留 **−101.6 dB**。
- `node test\diag-channels.mjs` —— 两声道相同输入时逐样本最大差 **0**（`L rms 0.58315453 / R rms 0.58315453`）。

## 原生产物（非 wasm）

同一批源文件（L0 上游 + L1 JUCE + L2 平台 + L2b 编辑/格式 + L3 桥接）换 target 零改动再编一遍：

```powershell
node build\build-native.mjs      # 默认 target x86_64-windows-gnu，可用 --target 指定
```

产出（`dist/native/`）：

| 文件 | 说明 |
|---|---|
| `addavalve.dll` | 607 KB，导出 **41 个 `aav_*`** 符号；导出表由 `include/addavalve.h` 自动生成的 `.def` 决定（头文件与导出天然同步） |
| `libaddavalve.a` | 导入库，任何 C/C++ 程序都能直接链 |
| `native-test.exe` | 静态链接同一批源码的数值自测，**21/21** |
| `native-dll-test.exe` | **只链接上面那个 DLL** 的同一份自测，**21/21** |

两个驱动跑出来的数字与 wasm 侧一致：延迟 59.5 / THD 1.96% / 湿干相位偏 0.12% / WAV24 28844 B。
这说明边界是**源码级**的，不是打包技巧——同一个 `addavalve.h` 同时描述 wasm 导出和 DLL 导出。

## 输入契约（样本级）

`processInterleaved` / `processPlana` / `processBuffer` 的**样本必须是有限值**。
入口会把 `NaN` / `±Infinity` 按 0 清洗：不清洗的话，非有限值会被过采样与非线性级的**递归状态**吞进去，
之后连续输出非有限值直到 `reset()`——这是 `test/test-stress.mjs` 实测出来的行为。
参数侧同理：`setParams` 遇到非有限数直接抛 `INVALID_PARAMS`，不会污染状态。

## 命令行：文件到文件（不依赖浏览器）

```powershell
# 造一段确定性测试素材（正弦+谐波+缓包络+伪噪声，可复现）
node tools\render-wav.mjs --synth 3 src.wav --format float32

# 用默认「温暖」参数处理，输出 24-bit PCM
node tools\render-wav.mjs src.wav out.wav --drive 0.25 --character 0.35 --warmth 0.25 --mix 1 --output 0

# 只验容器往返（不处理）：float32 进 float32 出应当**位精确**
node tools\render-wav.mjs src.wav bypass.wav --format float32 --bypass
```

这条链路只调库（`decodeWav` → `ValveEngine.processBuffer` → `encodeWav`），不碰 WebAudio，
所以任何宿主/CI 都能复现同一份输出。实测：同参数连跑两次 **逐字节相同**；
float32 旁通往返 **288,000 个样本里 0 个不相同**。

## 零差对比（与上游桌面版是否一致）

```powershell
node test\null-test.mjs A.wav B.wav            # 默认目标 < -60 dB
node test\null-test.mjs --selftest             # 先证明工具自己能判对
```

`--selftest` 是硬要求：零差工具最危险的失败模式是「永远报绿」，所以它必须同时证明
能判对**相同**（含两次独立渲染逐字节相同）和**不同**（参数改一点点就要报红），还要能检出人为的样本级位移。

**怎么读零差结果**：先看**分八度表**，别只看整段 RMS。参考带能量低于 −100 dBFS 的带会被自动跳过
（分母太小，比值无意义）。整段 RMS 很容易被低频极限环主导——实测过两个 FP 后端在 88–177 Hz
存在 −90…−100 dBFS 的小差异（源头是上游自己在 4× 采样率上的 5 Hz 直流阻断器，单精度近极点 IIR），
而基波电平一致到 1e-5 dB、2 kHz 处残差 −150 dBFS。所以判定要看「有能量的带」而不是整段。

跨后端的这套性质由 `node test/test-crossbackend.mjs`（8 项）守住：干路平滑结束后**逐位相同**，
其余路径残差在已记录的界内。

## 已知边界（诚实清单）

- **格式层只覆盖 WAV**：WAV 的封装与解析已在库内（`lib/addavalve_wav.cpp`，PCM 8/16/24/32 · float 32/64 ·
  WAVE_FORMAT_EXTENSIBLE）。**FLAC / MP3 的编解码不在库内**——那是 codec 的活，交给宿主
  （浏览器 `decodeAudioData`、Node 侧 ffmpeg，或将来接插件式 codec 接口）。上游桌面版本质上也是外挂编码器。
- **不带编辑运算**：~~裁剪、淡入淡出、增益、撤销这些目前在调用方~~ → **已补上**：裁剪 / 删除 / 淡变 / 增益 / 峰值
  都进了库（子路径 `./edit`，实现在 wasm 的 `lib/addavalve_edit.cpp`），与独立 JS 参考实现**逐样本零差**
  （`node test/test-edit.mjs` → 25/25）。**撤销/重做与选区仍是宿主职责**（那是 UI 状态，不是音频运算）。
- **只支持 1–2 声道**：`kMaxChannels = 2`（`wasm/addavalve_wasm.cpp:28`），上游 `ValveProcessor` 同样只接 1–2 声道（`ValveProcessor.cpp:5`）。多声道素材请自己下混或按声道对拆开跑两个实例（上限 8 个，够 4 对）。
- **单块 ≤ 8192 帧，且不得小于 16**：`aav_create` / `aav_prepare` 会拒绝越界值（`wasm/addavalve_wasm.cpp:86-91`、`:148-152`），`process_interleaved` 遇到 `frames > maxBlock` 直接报 `BLOCK_TOO_LARGE`（`:256-261`）而不是截断。JS 侧把 `maxBlockSize` 钳在 16–8192（`js/engine.mjs:37`、`:72`）。
- **已有原生（非 wasm）产物**：`dist/native/addavalve.dll` + `include/addavalve.h`（见上节）。目前只在 `x86_64-windows-gnu` 上验证过；其它 target 换 `--target` 即可，但未纳入回归。
- **测量口径是数值，不是耳朵**：所有音质结论都来自 THD / 频响 / 相位 / 逐样本差，没有主观听感验收。零差对比（与上游桌面版导出同一素材比对，目标 < −60 dB）仍是待办项（`AGENTS.md:144-145`）。

## 许可

- **上游** `sound-effect-ADD-A-VALVE` 为 **AGPL-3.0**，作者 Zhou1019-1，**已获作者书面授权**（`upstream/LICENSE`、`AGENTS.md:194`）。
- **JUCE 8.0.8** 为 AGPLv3 / 商业双授权；`third_party/` 保留原始授权头（`upstream/THIRD_PARTY_NOTICES.txt`、`AGENTS.md:195`）。
- **本库整体以 AGPL-3.0-or-later 分发**。
- 不得静默修改许可。分发时须同时保留上游与本库的授权声明、以及「上游授权来源」这一事实。

