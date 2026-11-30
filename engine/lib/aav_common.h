// ============================================================================
//  lib/aav_common.h — 库级常量与错误码的单一来源
// ----------------------------------------------------------------------------
//  被 wasm/addavalve_wasm.cpp（DSP 门面）与 lib/addavalve_edit.cpp（编辑运算）
//  共同包含，避免两处各写一份错误码而后漂移。
//
//  分层位置：L2b `lib/` —— 本库自写、但不重实现上游处理链的算法
//  （编辑语义：裁剪 / 删除 / 淡变 / 增益 / 峰值；不是音色处理）。
//  会改变「音色」的采样值处理一律在 L0 上游原文 / L1 JUCE 原文里。
// ============================================================================
#pragma once

namespace aav
{

// ---- 语义化版本与 ABI 版本 ------------------------------------------------
constexpr int kVersionMajor = 1;
constexpr int kVersionMinor = 0;
constexpr int kVersionPatch = 0;
constexpr int kAbiVersion   = 5;   // 5：出口前视限幅器 + aav_latency 含其延迟

// ---- 容量 ----------------------------------------------------------------
constexpr int kMaxInstances  = 8;   // DSP 实例池
constexpr int kMaxChannels   = 2;   // 上游 ValveProcessor 只接 1–2 声道
constexpr int kEditChannels  = 2;   // 编辑工作区声道上限

// ---- 错误码 --------------------------------------------------------------
// 约定：任何导出函数先 setError(AAV_OK) 或直接写成功路径；失败时写对应码，
// 调用方在「静默失败」的导出（void 返回）后读 aav_last_error() 判定。
enum AavError : int
{
    AAV_OK              = 0,
    AAV_INVALID_PARAMS  = 1,   // 参数不合法（NaN / 采样率 ≤ 0 / 区间越界 / 通道越界）
    AAV_NO_INSTANCE     = 2,   // handle 无效或已销毁（编辑层用它表示「未 reserve」）
    AAV_MAX_INSTANCES   = 3,   // 实例池已满（最多 kMaxInstances）
    AAV_BLOCK_TOO_LARGE = 4,   // frames 超过该实例/工作区的容量
    AAV_NO_BUFFER       = 5,   // 传入的指针为空 / 缓冲不足
    AAV_NOT_READY       = 6,   // 未 prepare 就处理
    AAV_NOT_FINITE      = 7    // 处理链内部发散（输出出现 NaN/Inf），已自动复位并静音该块
};

} // namespace aav

