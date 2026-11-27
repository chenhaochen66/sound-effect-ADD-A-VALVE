# 怎么把这套库源码推给作者

## 目录（20 个顶层条目，入库 ~1.1 MB）

```
include/  改名为 src/include/ 里的公开头 —— 使用者只需要 addavalve.h
src/
  upstream/   上游 DSP 原文（5 文件，sha256 可校验）
  patched/    同一份文件 + float32 修复（默认构建用这个）
  platform/   容器/声明层（无 DSP）
  shim/       JUCE 模块拼装（单 TU）
  lib/        编辑运算 + WAV 编解码
  wasm/       C ABI 胶水（导出 aav_*）
  bridge/     ValveProcessor 替身（给本项目的 drop-in）
js/       JS 门面 / worklet / 编辑 / WAV
tests/    25+28+41+32+43 项断言 + 诊断 + 原生驱动
tools/    文件到文件渲染 CLI
build/    构建与校验脚本（无缓存）
third_party/  JUCE 8.0.8（37 文件 / 602 KB，默认提交）
docs/
```

**入库 482 KB（不含 JUCE）/ 1085 KB（含 JUCE）**，`dist/` 与 `build/zig-*` 不进 git。

## 三条路，按「干净程度」排

### A. 独立仓库（最干净，推荐）

```powershell
cd D:\ADD-A-VALVE-FIX\engine-src
git init -b main
git add -A
git commit -m "ADD A VALVE engine: standalone library (wasm + native C ABI)"
# 在 GitHub 上新建空仓库，然后：
git remote add origin https://github.com/chenhaochen66/add-a-valve-engine.git
git push -u origin main
```
他的主项目里**只多 4 KB**（`external/valve_compat.h` + CMake 一个开关），零体积负担。

### B. 作为他项目的一个分支

```powershell
# 把 engine-src 的内容放到分支的 engine/ 子目录
cd D:\ADD-A-VALVE-FIX\repo
git checkout -b engine-library-clean main
robocopy D:\ADD-A-VALVE-FIX\engine-src engine /E
git add engine
git commit -m "Add engine/: standalone library (see engine/docs/PUSH-GUIDE.md)"
git push -u origin engine-library-clean
```
比之前的 `engine-library` 更干净：顶层从 24 项收到 20 项，`dist/`、zig 缓存、历史脚本都不进库。

### C. Release 附件（不想动目录）

```powershell
cd D:\ADD-A-VALVE-FIX\engine-src
git archive --format=zip -o ..\add-a-valve-engine.zip HEAD
```
在 fork 上发一个 Release，把 zip + `dist/addavalve.wasm`（92,733 B）+ `rendered_44100_full.wav` 挂上去，PR 里贴链接。

## 推之前先跑一遍（离线可跑，不需要网络）

```powershell
cd D:\ADD-A-VALVE-FIX\engine-src
node build\verify-upstream.mjs        # 上游 5 文件 sha256
node build\verify-third-party.mjs     # JUCE 36 文件 sha256
node build\check-boundary.mjs         # 分层边界（L0/L1/纯接线/禁 DSP）
node tests\test-engine.mjs            # 25/25
node tests\test-edit.mjs              # 28/28
node tests\test-wav.mjs               # 41/41
node tests\check-api-surface.mjs      # 20/20
node tests\test-stress.mjs            # 32/32（约 18 s）
node tests\null-test.mjs --selftest   # 43/43
node build\build.mjs                  # 重新出 wasm（需要 zig）
node build\build-native.mjs           # 出 dll + 三个 exe，并跑原生自测
node tests\test-crossbackend.mjs      # 8/8（要求先 build-native）
```

实测（本树）：engine 25/25 · edit 28/28 · wav 41/41 · api 20/20 · stress 32/32 · null 43/43 · 原生 21/21 × 2 · 边界体检通过。
