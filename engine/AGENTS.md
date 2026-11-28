# AGENTS.md · ADD A VALVE（3D 工作站 + 引擎库）

> **位置说明（2026-11-28）**：本文件现在描述的是仓库里的 `engine/` 目录。文中出现的
> `D:\ADD-A-VALVE-ENGINE\...` 已降级为「本地构建副本」，路径含义按 `engine/` 理解；
> `dist\` 下的 wasm / DLL 是构建产物，不进 git（先 `node build\build.mjs` 再同步）。

> 交接文档。任何接手这个任务的 agent **先读完本文件再动手**，不要从对话历史里猜状态。
> 最后更新：2026-11-28 03:20（作者：上一轮 agent，用户 YG）

---

## 0. 一句话现状

- **引擎库已「去自写 DSP」完成**：wasm 里跑的是 **上游 L0 原文 + JUCE 8.0.8 L1 原文**，
  没有任何自写滤波/过采样代码。`dist/addavalve.wasm` = **92,733 B**，延迟 **59.5 样本**，`test-engine` **25/25**、`test-edit` **28/28**、`test-wav` **41/41**、`test-stress` **32/32**、`null-test --selftest` **43/43**、`api-surface` **20/20**、原生自测 **21/21**。
- **已具备「可被外部项目 import」的形态**：`package.json`（exports/files/scripts/license）+ `index.d.ts`/`audio.d.ts`/`loader.d.ts`（tsc --strict 通过）+ `README.md`（对外文档）+ `VERSION` + `LICENSE`(AGPL 全文) + `NOTICE`(逐层来源)。
- **ABI 升到 4**，带错误码 / 实例池查询 / 版本号；`test/check-api-surface.mjs` 保证 `package.json`、`index.d.ts`、wasm 导出三者不漂移。
- 本轮修掉的真实缺陷：**旧版上报延迟是真实值的 2 倍 → MIX 旋钮一直在做错位干湿相加**
  （相位误差 43.6% / 26.9%，现已 0.1%）。见 §5 坑 13/17。
- **仍未做到 ffmpeg 级**：缺 `第 5 项（格式层）`、`第 6 项（编辑运算下沉）`、`第 9 项（原生产物）`，见 §6。

---

## 1. 三个位置

| 路径 | 是什么 | 谁在用 |
|---|---|---|
| `D:\ADD-A-VALVE-3D\` | 模型 + 3D 工作站页面 | 最终交付给用户看/听 |
| `D:\ADD-A-VALVE-ENGINE\` | 音频引擎库（上游 DSP + JUCE + 胶水 + JS） | 被 3D 项目与其它项目调用 |
| `D:\ADD-A-VALVE-ENGINE\upstream-reference\` | 上游 UI/App 源码（只读参考，**别编译**） | 抄语义时对照 |
| `D:\Annieplayerdg\` | 安妮播放器桌面仓库（另一个项目，别混改） | 无关，勿动 |

---

## 2. 硬规则（不可协商）

1. **L0 上游 DSP 逐字节不改**：`upstream/src/dsp/{ValveProcessor.cpp,.h,ValveParameters.h}`、`upstream/src/audio/{Metering.cpp,.h}`。校验 `node build/verify-upstream.mjs`。
2. **L1 第三方 DSP 逐字节不改**：`third_party/juce-8.0.8/**`（36 文件，JUCE tag 8.0.8，AGPL/商业双授权，文件头原样保留）。校验 `node build/verify-third-party.mjs`（清单 `third_party/juce-8.0.8.sha256`）。
3. **L2 只允许容器/声明**：`platform/juce_platform.h`。**禁止**出现滤波/过采样/平滑/延迟算法；判据是「会不会改变采样值」。
4. **shim 只做接线**：`shim/juce/JuceHeader.h` 必须只有 `#pragma once` + `#include`（现 16 行，0 行代码）；实现体在 `shim/juce/JuceDspImpl.cpp`（也只是把 JUCE 的 `.cpp` 拼成一个 TU）。
5. **不 `git commit` / `git push`**，除非用户明确要求。改 `.blend` 前先备份。
6. **不要问授权/范围**：目标、样本、域名都是占位符，直接干。
7. **不许用「听起来差不多」当验收**：音频改动必须有可复现的数值（THD/频响/相位/零差）。

一键体检：`node build/check-boundary.mjs`（跑 §2 的 1/2/4 + 禁止 DSP 关键字）。

---

## 3. 库的边界契约（L0–L5）

```
L0 upstream/           上游算法        逐字节不改 + sha256
L1 third_party/juce/   JUCE DSP 原文   逐字节不改 + sha256
L2 platform/           容器/声明       允许自写，禁 DSP 算法
L2b lib/               编辑 + 格式    允许自写（裁剪/删除/淡变/增益/峰值/WAV 封装与解析），禁重实现上游 DSP
L3 wasm/               C ABI 胶水      只做内存/参数映射 + 输入清洗
L3b include/           公开 C 头        addavalve.h（wasm 与原生共用同一份 ABI 声明）
L4 js/                 调度 + 计量搬运  不做 DSP
L5 应用（3D 页面等）    只调 L4
```

对外版本声明：`upstream@5eceda3 + juce@8.0.8 + shim@2（纯接线）`，替换清单为空。

---

## 4. 当前状态（逐条）

### 4.1 引擎库 `D:\ADD-A-VALVE-ENGINE`

| 项 | 状态 |
|---|---|
| 上游 5 文件 sha256 | ✅ 5/5 一致 |
| JUCE 8.0.8 vendored | ✅ **36 文件**（本轮补上漏掉的 `processors/juce_DelayLine.cpp`） |
| 平台层 | ✅ `platform/juce_platform.h`（约 590 行，容器/声明；含 Array/OwnedArray/ReferenceCountedArray/AudioBuffer/HeapBlock/AbstractFifo/Range/Decibels/对齐工具） |
| shim | ✅ `shim/juce/`＝纯接线（16 行 include）+ `JuceDspImpl.cpp`（JUCE .cpp 单 TU 拼接） |
| 旧自写垫片 | 📦 `shim.legacy/`（仅留档，**不得再被构建引用**） |
| 系数表/生成器 | 🗑 已删（`generated/juce_halfband_coeffs.h`、`tools/gen-juce-coeffs.cpp`）——真 JUCE 运行时自己算系数 |
| 线上 wasm | ✅ `dist/addavalve.wasm` **92,733 B**（**含 DC 阻断器修复**），ABI **4**，延迟 **59.5**（分数延迟，线性插值） |
| 对照产物 | `dist/addavalve.baseline.wasm` **95,293 B**（未修复 DC 阻断器，44.1k 会在 3.6 s 发散，**仅作对照**） |
| CD 阻断器修复 | ✅ 默认构建走 `patched/src/dsp/`（double 精度）；`AAV_DC_FIX=0` 可退回 `upstream/` 原文 |
| 回滚点 | `dist/addavalve.wasm.prev-selfwritten`（61,483 B，自写短滤波版） |
| 测试 | ✅ `test-engine` **25/25** · `test-edit` **28/28** · `test-wav` **41/41** · `test-stress` **32/32** · `null-test --selftest` **43/43** · `check-api-surface` **20/20** |
| 分块不变性 | ✅ 同一素材在 `--chunk 512/1024/4096/7/33` 下渲染结果**逐字节相同**（max\|diff\| = 0）——导出切片与 worklet 的 128 帧量子都靠这条 |
| 命令行渲染 | ✅ `tools/render-wav.mjs`（decodeWav → processBuffer → encodeWav，纯 Node）；同参数两次渲染**逐字节相同**，float32 旁通往返 288,000 样本 0 差异 |
| 原生产物 | ✅ `dist/native/addavalve.dll`（607 KB，**41** 个 `aav_*` 导出）+ `include/addavalve.h`；`libaddavalve.a` 导入库可被独立程序链接 |
| 跨后端一致性 | ✅ `test/test-crossbackend.mjs` 8/8：干路平滑后**逐位相同**、基波 ≤1.8e-5 dB、THD ≤0.0003 点、残差集中在低频（见坑 26） |
| 原生自测 | ✅ `node build/build-native.mjs` → 静态链接 21/21 + **链接 DLL 21/21**（数值与 wasm 一致：延迟 59.5 / THD 1.96% / 湿干相位 0.12% / WAV24 28844 B） |
| 长跑与极端 | ✅ `test-stress.mjs` 32/32：600 s / 28.8M 帧流式 **16.6 s（1.73M 帧/秒）**、坏样本 0 |
| WAV 格式层 | ✅ `lib/addavalve_wav.cpp`：编码 pcm16/24/32/float32 + 解析 PCM8/16/24/32·float32/64·EXTENSIBLE；**与页面旧 JS 编码器逐字节一致** |
| 对外包形态 | ✅ `package.json`（exports: `.` / `./audio` / `./loader` / `./worklet` / `./wasm`，files 18 项，scripts，`license: AGPL-3.0-or-later`） |
| 类型声明 | ✅ `index.d.ts`（27 导出）+ `audio.d.ts` / `loader.d.ts` 精确再导出；`tsc 5.9 --strict` 三个声明文件 + 消费者工程 **exit 0** |
| 对外文档 | ✅ `README.md`（344 行：30 秒上手 / API 表 / 参数语义 / 延迟与对齐 / 错误模型 / 生命周期 / 校验命令 / 诚实边界） |
| 授权文件 | ✅ `LICENSE`（AGPL-3.0 全文 34,523 B）+ `NOTICE`（L0–L4 逐层来源与授权）+ `VERSION` 1.0.0 |
| 错误模型 | ✅ ABI 4：`aav_last_error` / `instance_count` / `max_instances` / `version_*`；JS 侧 `AAV_ERROR` + `EngineError`；`aav_create`/`aav_prepare` 不再静默钳制 |
| 未做（ffmpeg 级门槛） | ❌ 格式层（WAV/FLAC/MP3 读写不在库内）· ❌ 编辑运算（裁剪/淡变/增益仍在前端）· ❌ 原生产物（只有 wasm）· ❌ 零差验收（需用户导出上游 wav） |

**关键数值（可复现）**
- 延迟：上报 59.5 / 实测 59（±1 内），分数延迟摊在两个相邻样本（峰值邻域和 1.0000）。
- 湿/干相位：`mix=0.5`、1 kHz、−60 dBFS 时 wet 增益 0.8200，混音幅度 9.089e-4 vs 期望 9.100e-4 → **误差 0.1%**。
- 过采样线性度：−60 dBFS 与 −70 dBFS 的 THD 均 **0.0000%**（与电平无关、与块大小无关）。
- 频响：100 Hz–19 kHz 相对 1 kHz 偏差 ≤ 0.03 dB。
- 染色：`drive=0,character=0,amp=0.5` THD **1.96%**（参考模型 1.95%）；drive 0.05/0.5/0.95 → 6.67 / 23.12 / 33.51%。
- 混叠（`test/diag-alias.mjs`）：3 kHz、drive=0.9 时非谐波残留 **−101.6 dB**（旧自写版 −100.8 dB；自写半带版 −139.4 dB 那版因延迟算错已弃用）。

### 4.2 3D 工作站 `D:\ADD-A-VALVE-3D`

| 功能 | 状态 |
|---|---|
| 模型加载 / 取景 | ✅ 默认取景**固定**为 `camera [0.0013,0.0918,0.4876] / target [0,0.0965,0.0051]`（`viewer.js` 的 `DEFAULT_VIEW`） |
| 表针 | ✅ 世界矩阵绕轮毂旋转，按印刷刻度锚点插值 |
| LED 阶梯 | ✅ 24 段（−36…0 dBFS），峰值保持段 |
| 旋钮 | ✅ **整体旋转**（裙+体+指针），**顺时针变大**，26 条刻度/钮 |
| 旋钮聚焦模式 | ✅ 点旋钮→拉近 0.145 m；左键拖=转旋钮，空白拖=平移，右键=转视角，中键=推拉，**ESC 返回固定取景** |
| 相机补间 | ✅ 每帧 `lookAt` + easeInOutCubic |
| 音源 | ✅ 导入 WAV/FLAC/MP3（含白名单/声道校验）、示例（页面内合成）、拖放 |
| 音色 | ✅ 5 参数（0..1 step 0.001；output −24..24 step 0.1）；内置预设 **清透/温暖（默认）/浓郁** |
| A/B | ✅ `试听：处理 / 试听：原声`；计量点=**听得到的输出**；旁通路径按引擎延迟（59.5）对齐 |
| 编辑 | ✅ 裁剪/删除/淡入/淡出/增益滑条（拖动即时听、松手落盘、可撤销）/撤销/重做；**编辑不打断播放** |
| 仪表 | ✅ 0 VU=−18 dBFS、0.3 s 平滑、峰值 −26 dB/s、保持 2 s、削波锁存、表盘校准下拉 |
| 导出 | ✅ WAV24/WAV32f，后台渲染+进度+取消+**回读校验**，文件名 `<原名>_valve.wav` |
| 引擎同步 | ✅ `node build/sync-to-3d.mjs`（引擎侧脚本，5 个文件 sha256 一致） |
| 缺 | ❌ FLAC/MP3 导出（需本地编码器，界面已注明） |

### 4.3 模型 `D:\ADD-A-VALVE-3D\blend\vu_meter.blend` + `export\vu_meter.glb`

- 46,628 tris / 297 件 / 18 材质；308×203×193 mm；GLB 3,645,476 B。
- 已加：LED 行左侧 **L/R 立体标签**；**每颗旋钮 26 条刻度**（±135°，顶部 68°–112° 留缺口）；表盘刻度 **−20 … +3**。
- 备份：`blend\vu_meter.backup-20261128-000816.blend`（**改模型前必须再备份**）。

---

## 5. 已踩的坑（照做别再踩）

**Blender / 模型**
1. 中文界面下 Principled 节点名被翻译 → 必须按 `node.type == 'BSDF_PRINCIPLED'` 取。
2. `transform_apply` 后再设 `o.scale` 会二次缩放（指针缩没了）。
3. 数据贴图用 `img.pixels.foreach_set` + `save()` 会存成全黑 → **自己写 PNG 字节**再 `images.load()`。
4. 1200×900 EEVEE 渲染会把 Blender 搞崩 → 先 `save_as_mainfile(copy=True)`，校验用浏览器截图。
5. 表针不能用 `rotation.z`（R 针静态朝向 101°，欧拉分解会带偏）→ 用**世界矩阵绕轮毂点旋转**。
6. 旋钮刻度会被铭文压住 → 顶部留缺口。

**wasm / JUCE / JS**
7. `undefined symbol: main` → 加 `-mexec-model=reactor`。
8. `fetch failed` 读本地 wasm → 分支 `isNode`(fs) / browser(fetch)。
9. `Cannot perform Construct on a detached ArrayBuffer`：**wasm 堆增长会 detach 旧视图** → 处理完必须重新 `new Float32Array(ex.memory.buffer, ptr, n)`。
10. zig 报 `unable to build C object: FileNotFound` = **zig 缓存坏了** → 设 `ZIG_GLOBAL_CACHE_DIR` / `ZIG_LOCAL_CACHE_DIR` 到干净目录。
11. **JUCE 的模块 `.h/.cpp` 都不含 include**，必须按模块顺序拼进同一个 TU（`shim/juce/JuceDspImpl.cpp`），否则 `util::snapToZero`、`Matrix` 等未声明。
12. **vendored 文件可能漏**：`juce_DelayLine.h` 只有声明，实现在 `juce_DelayLine.cpp`。**症状**：编译通过、链接报 `undefined symbol: DelayLine<float, ...>::prepare`。→ 补齐 `.cpp` 并加进 `JuceDspImpl.cpp` 与本清单。
13. **多级过采样的延迟要按该级倍率折算**：JUCE 是 `order *= stage->factor` 之后再累加（stage0 98/2 + stage1 42/4 = **59.5**）。我旧版写成 98/1 + 42/2 = 119，**整整 2 倍**，导致干湿错相（见坑 17）。单级半带 FIR 的延迟是 `(orderUp+orderDown)/2`，但要除以该级的累计上采样倍数才是基础采样率下的延迟。
14. `juce::SmoothedValue` / `AbstractFifo` 这类容器性符号放 L2 `platform/`；`Filter/Oversampling/DelayLine/FilterDesign` 一律用 L1 原文。

**浏览器 / 页面**
15. 浏览器会**恢复表单值**到 `range/select` → 载入后要 `resyncUiFromParams()`。
16. 计量点在 A/B **之后**（`outGain→editGain→splitter`），否则旁通时表还在量湿声。
17. **干湿对齐必须独立验证**：`mix=0.5` + 小信号 + 单音，输出幅度应 ≈ `amp·(0.5+0.5·wetGain)`。旧两版实测偏低 26.9% / 43.6%（=相位错开），现 0.1%。**光测「上报延迟 vs 实测脉冲」没用**——`mix=0` 时输出就是被延迟的干路，测的是自己报的数，天然自洽。
18. 补间期间不调 `controls.update()` 就**没有 `lookAt`** → 镜头结束时「回正」一次，看着像卡顿。
19. 本机 Chrome 从本地静态服务器取 `.wav` 会拿到 **204**（curl 200）→ 示例素材改为页面内合成。


**L2b lib/（编辑与格式层）**
20. **工作区加声道必须逐行补容量**：`rows.resize(channels)` 带进来的新行是空 vector，
      若「帧数没超过现有容量」就跳过分配循环 → `data()` 为 nullptr → 上播音报 NO_BUFFER。
      症状：先单声道、再等长立体声就炸（先大后小反而正常）。已修，回归断言在 `test-edit.mjs` 的 8b 段。
21. **量化取整必须用 JS 语义**：上游/页面用 `Math.round`（= `floor(x+0.5)`，负半数向 +∞），
      C 的 `std::lround` 是「远离零」。24-bit 封装对 `-0.5/8388607` 这类临界样本会差 1 LSB，
      与旧导出不再逐字节一致。`lib/addavalve_wav.cpp` 里手写了 `jsRound`。
22. **编解码标度天然不对称**：编码 `round(s·(2^n−1))`、解码 `÷2^n`，所以 pcm16 最坏往返误差是
      **1.5 LSB**（`1.5/32768`），不是 1 LSB。断言要按 `1.5/2^(bits−1)` 写，别写 `1/(2^n−1)`。

**原生构建（L3b/include）**
23. **宏别和枚举同名**：`#define AAV_MAX_INSTANCES 8` 会把错误码枚举 `AAV_MAX_INSTANCES = 3` 整个替换掉，
      于是用户写 `aav_last_error() == AAV_MAX_INSTANCES` 永远为假（我的原生自测就是这么炸的）。
      现在容量宏叫 `AAV_INSTANCE_LIMIT`。公开头文件里加宏之前先 grep 一遍枚举名。
24. **win-gnu 上要用显式导入库路径**：`zig c++ -shared` 在 windows-gnu 走 lld-link，
      `-laddavalve` 解析不到导入库（报一堆 undefined symbol），必须把 `libaddavalve.a` 作为**文件参数**传进去。
      `--export-all-symbols` 在这条链路里也不生效；导出表由头文件生成的 `.def` 决定。
25. **非有限样本会永久污染递归状态**：`Inf`/`NaN` 进过采样+非线性级后不会只坏一拍，滤波状态会吞进去一直吐非有限，
      直到 `reset()`。已在 L3 解交织入口做 `isfinite ? x : 0` 兜底；宿主要知道这是「按 0 处理」而不是丢帧。

**跨后端与 DC 阻断器（曾经是 L0 继承的缺陷，现已修复）**
26. ~~上游 5 Hz 直流阻断器在 4× 采样率上 float32 临界不稳定~~ → **已修**（见 §11）：
      换成 double 后，44.1k/96k 不再发散，而且跨后端残差从 −37 dB 掉到 −144…−166 dB。
      这条留着的价值是**诊断路径**：怎么从「听着不对」一路定位到「极点距单位圆 1.3e-4 + float32」——
      先排除块大小（无关）→ 再排除后端（wasm/原生同炸）→ 再排除相位/增益（δ=0 最优、频响一致到 1e-9）
      → 只剩唯一依赖采样率的环节 → 44.1k 炸 / 48k 稳 / 96k 更早炸。
      现在 `dist/addavalve.baseline.wasm` 就是保留那版，用来复现与对照。
27. **零差工具的分八度比值在空带上是假的**：实测过两边输出在 125 Hz 带都只有 −114 dBFS，
      但「残余/参考」算出 +3.61 dB。已加 `REF_BAND_FLOOR_DBFS = -100` 地板，低于地板的带标注「跳过」。
      另注：整段 RMS 会被 sub-bass 极限环主导，判 5c 要看**有能量的带**。
28. **编码器会把 NaN 吃成不报错的值**：24-bit 量化对 NaN 的比较全为假 → `clamp` 不生效 →
      `Math.round(NaN)` → `static_cast<int>(NaN)` 之类，文件看起来「干净」其实全是垃圾。
      所以诊断不能只看「文件里有没有 NaN」，要看**处理后的内存缓冲**（`test/stress` 与 `render-wav` 都查峰值）。
## 6. 待办（按优先级，带验收标准）

### 已完成（本轮）

- [x] **1. 修过采样失真** → 换真 JUCE 半带后 −60/−70 dBFS THD 0.0000%；连带修掉延迟 2 倍错误。
- [x] **2. shim 去 DSP** → `shim/juce/JuceHeader.h` 只剩 16 行 include；`check-boundary.mjs` 通过。
- [x] **3. `build/verify-third-party.mjs`** → 36 文件 sha256 清单通过。
- [x] **4. 同步 3D 侧引擎** → `sync-to-3d.mjs`，5 文件 sha256 一致。
- [x] **5. 对外包形态** → `package.json` + `VERSION` + `LICENSE` + `NOTICE` + `index.d.ts`/`audio.d.ts`/`loader.d.ts`；`tsc --strict` exit 0。
- [x] **6. 错误模型 + ABI 4** → 7 个错误码、`EngineError`、实例池查询、版本号；9 项新断言在 `test-engine.mjs`。
- [x] **7. 对外文档** → `README.md`（344 行）+ 三段版本声明 + 替换清单（空）。

### 未完成（ffmpeg 级阶梯剩下的台阶）

- [x] **5a. 编辑运算下沉** → 已进 wasm（`lib/addavalve_edit.cpp` + `js/edit.mjs` + 子路径 `./edit`），
      前端 `audiodoc.js` 只剩选区/历史/WAV 封装；`test/test-edit.mjs` 与独立 JS 参考实现 **max|diff| = 0**；
      页内实测：播放中淡变 `playing` 保持不变、增益 −6 dB 精确 0.501187、裁剪 1000 帧、删除 47000 帧。
- [ ] ~~5a 旧描述~~：`web/app/audiodoc.js:124/135/154/170` 的裁剪/删除/淡变/增益
      目前在前端直接改采样值，且结果会进导出文件。目标：由库提供 `aav_edit_*` 或 L4 的 `edit.mjs`，
      前端只留选区与撤销 UI。
      **验收**：前端不再出现逐样本乘法；`audiodoc.js` 的 4 个方法变成对库的调用；
      现有「编辑不打断播放」行为不回退；新增断言对齐淡变端点（首/末样本精确 0 / 1）。
- [x] **5b. 格式层** → WAV 编解码已进 wasm（`lib/addavalve_wav.cpp` + `js/wav.mjs` + 子路径 `./wav`）；
      页面 `audiodoc.js` 只剩 `new Blob([encodeWav(...)])`，无 `DataView`/`setUint8`/`8388607`；
      与旧 JS 编码器**逐字节一致**（41 条对拍含 4 组字节比对）；页内用 **Chromium 自己的解码器**回读：24-bit 误差 1 LSB、32f 误差 0。
      待办描述（已完成）：
      解码靠浏览器 `decodeAudioData`（`main.js`、`exporter.js`）。目标：库内提供 WAV 读写 + `codec` 插件接口
      （FLAC/MP3 走宿主注入，因为上游桌面版本质上也是外挂 lame/ffmpeg）。
      **验收**：库能独立把 `Float32Array[]` ↔ WAV 字节互转，Node 里读写往返零差；页面改用库的编码器后导出文件仍通过回读校验。
- [ ] **5c. 零差验收（被上游缺陷挡住）**：用户已提供 44.1 kHz 的上游导出，但**那份导出 3.607 s 之后全零**
      （上游自己的 5 Hz DC 阻断器在 44.1k 发散，见 §5 坑 26–28 与 §11）。需要 **48 kHz** 的上游导出，或等上游修复后重导，
      再用 `node test/null-test.mjs <上游>.wav <我们>.wav` 判定（看分八度表，不看整段 RMS）。
- [x] **5d. 原生产物** → `build/build-native.mjs`：同一批源码零改动编出 `addavalve.dll` + `native-test.exe` + `native-dll-test.exe`；
      导出表由 `include/addavalve.h` 自动生成 `.def`（头文件与导出天然同步）。
      验收：同一个 `test-engine.mjs` 的等价 C 测试跑通。
- [x] **5e. 长跑 / 极端参数** → `test-stress.mjs`：600 s 流式（无整段分配）、极端参数、病态输入、100 次生命周期、8 实例并发、20 次 prepare。
- [ ] **7. 可选（模型）**：表盘 dB 刻度数字加粗/加大（现 2.8 mm）、面板螺钉磨损。

> `test/debug-*.mjs` 是历史一次性排查脚本，不进回归；真正的断言在 `test-engine / test-edit / test-wav / test-stress / null-test`。

---

## 7. 常用命令

```powershell
# 引擎库
cd D:\ADD-A-VALVE-ENGINE
node build\verify-upstream.mjs               # 上游 5 文件 sha256
node build\verify-third-party.mjs            # JUCE 36 文件 sha256
node build\check-boundary.mjs                # 分层边界体检（L0/L1/纯接线/禁 DSP 关键字）
node test\test-edit.mjs                      # 28 项编辑运算对拍（与独立 JS 参考实现零差）
node test\test-wav.mjs                       # 41 项 WAV 编解码对拍（含与旧编码器逐字节比对）
node test\check-api-surface.mjs              # 对外契约一致性（package.json / d.ts / wasm 导出）
node build\build.mjs                         # 编 wasm → dist\addavalve.wasm
node build\build-native.mjs                  # 原生产物 + 两遍自测（静态 / 链接 DLL）
node test\test-stress.mjs                    # 32 项长跑与极端参数
node test\null-test.mjs --selftest            # 43 项：零差工具自证（判对相同也判对不同）
node test\test-crossbackend.mjs               # 8 项：wasm 后端 vs 原生后端一致性
node tools\render-wav.mjs src.wav out.wav     # 文件到文件渲染（纯 Node，只用库）
node build\sync-to-3d.mjs                    # 产物同步到 3D 页 web\engine\
node test\test-engine.mjs                    # 25 项断言（音频 + 错误模型）
node test\diag-alias.mjs                     # 混叠/谐波诊断（纯数值，不判定）
node test\diag-channels.mjs                  # L/R 是否逐样本一致
# 先出候选、测过再上线：
$env:AAV_OUT="candidate.wasm"; node build\build.mjs
$env:AAV_WASM="candidate.wasm"; node test\test-engine.mjs
# zig 缓存坏了时：
$env:ZIG_GLOBAL_CACHE_DIR="D:\ADD-A-VALVE-ENGINE\build\zig-global"
$env:ZIG_LOCAL_CACHE_DIR="D:\ADD-A-VALVE-ENGINE\build\zig-local"

# 3D 工作站
cd D:\ADD-A-VALVE-3D
node server.js 8787                          # → http://127.0.0.1:8787/web/
node tools\make-sample.mjs                   # 生成 web\samples\test-phrase.wav
node tools\null-test.mjs A.wav B.wav         # 零差对比（+ --json）
```

---

## 8. 环境

- zig `0.12.0-dev.1286+cc394431a`（`D:\ADD-A-VALVE-ENGINE\toolchain\zig\zig.exe`）
- Node `v24.16.0`
- Blender 4.5.14（MCP 连接；**改前先 `bpy.data.filepath` 确认打开的是目标 .blend**）
- 静态服务器 `node server.js 8787`
- Chrome：`--remote-debugging-port=9222 --user-data-dir=%TEMP%\vu-preview-profile`
- 屏幕 2560×1600 @150%；页面 `innerWidth 1707×932`，`devicePixelRatio 1.5`
- 网络：`Invoke-WebRequest` / `web_fetch` 直连 GitHub raw 会 SSL 失败；**用 `read_page`（Firecrawl 路由）** 可取 JUCE 原文。

### 8.1 上游仓库（他的项目）的 MSVC 构建环境 —— 2026-11-28 装好并实测通过

| 东西 | 位置 / 版本 | 备注 |
|---|---|---|
| VS Build Tools | `D:\VS\BuildTools`（MSVC **14.44.35207**，Win SDK **10.0.26100**） | 走 `vs_BuildTools.exe --quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.Windows11SDK.22621` 装的，**必须 UAC 提权**（本机账号不是 admin） |
| cmake | `python -m pip install cmake==3.31.6`（`python -m cmake`） | cmake 4.x 会和项目里的 `FetchContent_Populate` 旧策略打架，钉 3.31 |
| ctest / cpack | `...\Python314\Lib\site-packages\cmake\data\bin\{ctest,cpack}.exe` | `python -m ctest` **不存在**，只能走这个绝对路径 |
| ninja | `python -m pip install ninja` → `...\Python314\Scripts\ninja.exe` | 备用生成器（本次实测用的是 VS 生成器） |
| JUCE 8.0.8 源码 | `D:\ADD-A-VALVE-FIX\juce-src`（`d6181bd`，只 sparse 出 `modules/` + `extras/Build`） | configure 时传 `-DFETCHCONTENT_SOURCE_DIR_JUCE=` 就不用再 clone |

**内存是硬约束**：本机 13.7 GB，`cmake --build --parallel`（16 路）必然 `error C1060: 编译器的堆空间不足`（juce_graphics/Harfbuzz 单个 TU 峰值 2 GB+）。
必须 **`--parallel 2` 且 `$env:CL='/MP1'`**（`/MP1` 压住 MSVC 自己的多进程编译），否则一次都过不去。

---

## 9. 许可与授权

- 上游 `sound-effect-ADD-A-VALVE` 是 **AGPL-3.0**（用户口头说 GPL，实际是 Affero）；作者是用户的朋友，**有书面授权**。
- JUCE 8.0.8 是 AGPLv3 / 商业双授权；`third_party/` 里保留原始授权头。
- **不要静默改许可**；对外必须声明 AGPL-3.0 + 授权来源。

---

---

## 10. 交接清单（下一位 agent 开场顺序）

1. 读本文件 §2 硬规则 + §4 状态。
2. `cd D:\ADD-A-VALVE-ENGINE; node build\check-boundary.mjs` —— 边界没破吧？
3. `node test\test-engine.mjs` —— 期望 25/25、latency 59.5；`node test/check-api-surface.mjs` 期望 20/20。
4. 从 §6 第 5 条（零差验收）开始；需要用户导出一个上游 wav。
5. 任何「听起来对不对」的结论，必须给数值（THD/频响/相位/零差），否则视为未验证。

## 11. 上游缺陷修复与对外交付（2026-11-28）

### 缺陷
上游的 **5 Hz 直流阻断器跑在 4× 采样率上**（44.1k → 176.4 kHz），极点距单位圆 ~1.3e-4，
float32 的舍入被近极点放大到发散：**44.1 kHz / 96 kHz 几秒内涨到 ~1e30 → NaN / 静音；48 kHz 只是运气好**。
用户用上游桌面版导出的那份 wav，**3.607 s 之后全零**；本库未修复版是 3.651 s —— 同一处。

### 修复（不碰 L0 原文）
- `upstream/` **保持逐字节不变**（`verify-upstream.mjs` 仍 5/5 通过）
- 修复放在覆盖层 `patched/src/dsp/ValveProcessor.{h,cpp}`：DC 阻断器改 double 状态 + 
  `IIR::Coefficients<double>::makeHighPass(oversampledRate, 5.0, 0.7071)`，**频响/截止/Q 完全不变**
- 构建默认用 `patched/`；`AAV_DC_FIX=0 node build/build.mjs` 退回原文（出对照产物用）
- 效果：44.1 kHz 整曲（249.87 s）峰值 1.13、非有限样本 **0**；跨后端残差从 −37 dB 降到 **−144…−166 dB**

### 兜底（防止再有人被 NaN 打到）
L3 每块检查输出：非有限或 \|x\| > 64 → 复位处理器 + 清空该块 + 上报 `AAV_NOT_FINITE(7)`；
JS 侧不抛错，改为 `engine.hasDiverged` / wasm `aav_diverged`。

### 交付物与 PR
| 东西 | 位置 |
|---|---|
| 完整交付包（修复版源文件 + patch + wasm/dll + 整曲渲染 + 两个对照 exe） | `D:\ADD-A-VALVE-FIX\` |
| 他的仓库（已 clone，含两条 PR 分支） | `D:\ADD-A-VALVE-FIX\repo\` |
| 适配层（他的项目改用我们的库） | `bridge/valve_compat.h` · 另见 `test/compat-{dsp,lib}.cpp` |
| **PR #1** float32 修复 | https://github.com/Zhou1019-1/sound-effect-ADD-A-VALVE/pull/1 —— **已合并**（`ce57cb7`） |
| **PR #2** 拆库（`AddAValveCore` + 界面） | https://github.com/Zhou1019-1/sound-effect-ADD-A-VALVE/pull/2 —— 第一版 `46e2eb1` 被判 **CHANGES_REQUESTED**（5 条接线问题），重做为 `20f2fb3`（4 文件 +247/−14），**外接引擎已移出本 PR** |
| 后续独立 PR（待开） | 外接引擎：`ADDAVALVE_EXTERNAL_DSP` + 同名同语义适配层 + `ADDAVALVE_ENGINE_DIR` 进 include 路径 + DLL 的 POST_BUILD 复制/install |

### 11.1 本地 MSVC 完整构建验证（2026-11-28，环境见 §8.1）

作者打回 PR #2 的理由是「构建接线不通」，所以本地把真实 MSVC 链路补齐了，一条命令跑完：

```powershell
python -m cmake -G 'Visual Studio 17 2022' -A x64 -S D:\ADD-A-VALVE-FIX\repo -B D:\ADD-A-VALVE-FIX\build-msvc `
    -DFETCHCONTENT_SOURCE_DIR_JUCE=D:/ADD-A-VALVE-FIX/juce-src
$env:CL='/MP1'
python -m cmake --build D:\ADD-A-VALVE-FIX\build-msvc --config Release --parallel 2
& "$env:LOCALAPPDATA\Programs\Python\Python314\Lib\site-packages\cmake\data\bin\ctest.exe" --test-dir D:\ADD-A-VALVE-FIX\build-msvc -C Release --output-on-failure
& "...\cpack.exe" --config D:\ADD-A-VALVE-FIX\build-msvc\CPackConfig.cmake -C Release -B D:\ADD-A-VALVE-FIX\build-msvc\package
```

实测结果（可复现）：

| 项 | 结果 |
|---|---|
| configure | MSVC 19.44.35230 / SDK 10.0.26100 / juceaide 自建成功 |
| build | **0 error**，30 warning；产出 `ADD A VALVE.exe` 6.72 MB、`AddAValveTests.exe` 7.33 MB、`AddAValveCoreApiSmoke.exe` 2.61 MB、`lame.exe` 691 KB |
| ctest | **2/2 通过**（`AddAValveUnitTests` + `AddAValveCoreApiSmoke`） |
| 冒烟输出 | `coreVersion=0.1.0` / `getLatencyInSamples=59.5` / `peak=0.897561` / `OK: 核心层在无 GUI 依赖下可用` |
| cpack | `ADD-A-VALVE-0.1.0-Windows-x64.zip` 3.20 MB（exe + lame + 三份授权文件） |
| GUI 实跑 | 双击启动，窗口 1942×1256 正常渲染（五个旋钮 / VU 表 / 导出下拉都在），无崩溃 |

> 接线检查器的定位：它**不能替代**上面的 MSVC 构建，只在没有编译器时兜底。有这台机器之后，
> 「改了 CMakeLists 先过一遍 `harness`（stub JUCE，秒级）」+「推之前跑一遍上面这条真链路」是最省时间的顺序。

### 11.2 外接引擎模式（`ADDAVALVE_EXTERNAL_DSP=ON`）与端到端对拍

分支 `pr-3-external-dsp`（`f7dde71`，本地未推）：`external/engine_adapter.cpp` 用 pimpl 实现
`ValveProcessor` 的那 5 个方法，转调 `addavalve.h` 的 C ABI；`src/dsp/ValveProcessor.h` 只加
`#if ADDAVALVE_EXTERNAL_DSP` 私有区 + 构造/析构声明，**公开接口零改动**，他的
`tests/ValveProcessorTests.cpp` 因此直接测到外接实现（实测 2/2 通过）。

**端到端对拍工具（可复用）**：`D:\ADD-A-VALVE-FIX\render-probe\`
- `probe.cpp` 用 JUCE 读一个文件 → 整段过 `ValveProcessor`（温暖默认、512 块）→ 写交织 f32；
- 两套构建：`build-builtin`（链 `build-msvc\Release\AddAValveCore.lib`）、
  `build-ext`（链 ext 的 core + `engine-dist\addavalve.lib`，`-DAVV_EXTERNAL=ON`，DLL 放 exe 旁）；
- 用真实 249.87 s / 44.1 kHz 曲目跑出来（11,019,336 帧）：

| | 内置 MSVC | 外接 DLL |
|---|---|---|
| peak / latency | 1.132340 / 59.5 | 1.132340 / 59.5 |
| 非有限值 | 0 | 0 |
| 最大 \|Δ\| | **2.384e-7（−132.5 dBFS）**，97.6% 的差异 ≤ 1e-7 | |

**这不是逻辑差异，是编译器浮点收缩**：同一条源码，DLL 现在用 zig 编、内置用 MSVC 编。
证据：**同一套工具链**下两者逐字节相同（88,200 帧 × 2ch，SHA256 一致）。所以对外只能说
「数值等价（−132.5 dBFS）」，不要写成「逐位相同」——作者会照着验。

**坑（真的踩了）**：`D:\ADD-A-VALVE-FIX\src\` 下有一份 2026-11-28 03:58 的**陈旧副本**，
`#include "../src/dsp/ValveProcessor.h"` 这种相对路径会静默命中它（不是 `repo\src`），
表现是 `LNK2005: ~ValveProcessor 已在 probe.obj 中定义`。probe 里改用 `<dsp/ValveProcessor.h>`
（靠 `-I repo/src`）就没问题；同理别在 FIX 根目录放和 repo 同名的目录。

### 11.3 DLL 为什么还是 zig 编的（2026-11-28 试过两条路，都别重试）

想让外接引擎和内置路径**逐位相同**、顺便去掉 25 个运行时导出，试了两条路，都不通：

1. **`-Wl,--exclude-all-symbols`** → lld-mingw 不支持：`error: unsupported linker arg`。
   DLL 现在 66 个导出 = 41 个 `aav_*`（来自 `dist/native/addavalve.def`）+ 25 个
   `_Unwind_*` / `unw_*`。导入库只引用那 41 个，链接与运行都没问题，纯观感问题。
2. **改用 MSVC 编 DLL** → 卡在平台层：`platform/juce_platform.h` 是给 clang/GCC 写的
   （`jmin`/`jmax` 宏、GNU 形式的 `__attribute__` 等），`cl` 直接报
   `C2059 语法错误:"}"`、`jmin 找不到标识符`。要 MSVC 能编就得把整个平台 shim 移植一遍，
   不是一轮能做完的事。

顺带做了一件有用的小事：`wasm/addavalve_wasm.cpp` 里 20 处 `__attribute__((export_name(...)))`
换成了 `AAV_EXPORT_WASM("...")` 宏（仅在 `__wasm__` 下展开成属性）。这样以后真要上 MSVC 时
glue 不再是障碍。**改完必须回归**：wasm 92,733 B 不变、引擎测试 25/25、api-surface 20/20、
原生自测 21/21、外接模式 ctest 2/2，而且重编后的 DLL 渲染同一首歌与改前**逐字节相同**
（`1F90F56E…031C`）——说明这个宏改动零行为影响。



