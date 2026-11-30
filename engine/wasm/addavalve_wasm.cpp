// ============================================================================
//  addavalve_wasm.cpp — C ABI 桥接层（本库新增代码，不含任何上游逻辑）
// ----------------------------------------------------------------------------
//  把上游 verbatim 源码（ValveProcessor / Metering）包成 wasm 可调用的平坦接口：
//     AAVHandle aav_create(int channels, double sampleRate, int maxBlockSize)
//     void      aav_destroy(AAVHandle)
//     float     aav_latency(AAVHandle)
//     void      aav_set_params(AAVHandle, float drive, float character, float warmth, float mix, float outputDb)
//     void      aav_process_interleaved(AAVHandle, float* interleaved, int frames)   // 原地处理
//     int       aav_meter(AAVHandle, float* out /*[rmsL,rmsR,peakL,peakR,clipped]*/)
//     float*    aav_buffer(AAVHandle)      // 线性缓冲指针（interleaved 或 plana）
//     void      aav_reset(AAVHandle)
//  设计要点：
//    * 上游 ValveProcessor 只接受 AudioBuffer<float>，通道数 1..2；
//    * 计量用上游 Metering（块级统计 + 无锁 FIFO），由 JS 侧按需 consume；
//    * 全部内存由 wasm 线性内存承担，JS 不需要分配。
// ============================================================================
#include <JuceHeader.h>
#include "ValveProcessor.h"
#include "Metering.h"
#include "aav_limiter.h"

#include <cmath>
#include <cstring>

#include "aav_common.h"   // 错误码 / 版本 / 容量常量（与 lib/addavalve_edit.cpp 共用）

// ---- 导出标记 -------------------------------------------------------------
//  wasm 需要 export_name 才能出现在导出表里；原生 target 上是已知无害的未知属性。
//  MSVC 不认识 __attribute__，所以统一走下面这个宏：wasm 用属性，其它编译器空展开，
//  原生导出仍然由 .def 控制（见 build/build-native.mjs）。
#if defined (__wasm__)
  #define AAV_EXPORT_WASM(name) __attribute__((export_name(name)))
#else
  #define AAV_EXPORT_WASM(name)
#endif

namespace
{
using namespace aav;

int gLastError = AAV_OK;
inline void setError (int code) noexcept { gLastError = code; }

struct Instance
{
    ValveProcessor processor;
    aav::LookaheadLimiter limiter;      // L2b：出口前视限幅（见 lib/aav_limiter.h）
    Metering metering;
    juce::AudioBuffer<float> work;      // plana 工作缓冲
    juce::AudioBuffer<float> meterTap;  // 计量副本（只读给 Metering）
    std::unique_ptr<float[]> scratch;   // JS 侧中转缓冲（避免 JS 自己算 wasm 内存偏移）
    int scratchFloats = 0;
    double sampleRate = 48000.0;
    int maxBlock = 512;
    int channels = 2;
    bool prepared = false;
    bool diverged = false;   // 曾发生过一次发散（宿主可查询）
    float lastMeter[5] = { 0, 0, 0, 0, 0 };
};

Instance* gInstances[kMaxInstances] = { nullptr };

Instance* get (int handle)
{
    if (handle < 0 || handle >= kMaxInstances)
        return nullptr;
    return gInstances[handle];
}
} // namespace

extern "C"
{

AAV_EXPORT_WASM("aav_create")
int aav_create (int channels, double sampleRate, int maxBlockSize)
{
    // 严格校验（不再静默钳制）：越界一律报错，让调用方立刻知道用错了
    if (channels < 1 || channels > kMaxChannels
        || ! (sampleRate > 0.0) || maxBlockSize < 16 || maxBlockSize > 8192)
    {
        setError (AAV_INVALID_PARAMS);
        return -1;
    }

    const int ch = channels;
    const int block = maxBlockSize;

    for (int i = 0; i < kMaxInstances; ++i)
    {
        if (gInstances[i] != nullptr)
            continue;

        auto* inst = new Instance();
        inst->channels = ch;
        inst->sampleRate = sampleRate;
        inst->maxBlock = block;
        inst->work.setSize (ch, block);
        inst->meterTap.setSize (ch, block);
        inst->work.clear();
        inst->meterTap.clear();

        inst->processor.prepare (inst->sampleRate, block, ch);
        inst->limiter.prepare (inst->sampleRate, ch, block);
        inst->metering.reset();
        inst->prepared = true;

        gInstances[i] = inst;
        setError (AAV_OK);
        return i;
    }

    setError (AAV_MAX_INSTANCES);
    return -1;
}

AAV_EXPORT_WASM("aav_destroy")
void aav_destroy (int handle)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return;
    }

    delete inst;
    gInstances[handle] = nullptr;
    setError (AAV_OK);
}

AAV_EXPORT_WASM("aav_prepare")
int aav_prepare (int handle, double sampleRate, int maxBlockSize)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return 0;
    }

    if (! (sampleRate > 0.0) || maxBlockSize < 16 || maxBlockSize > 8192)
    {
        setError (AAV_INVALID_PARAMS);
        return 0;
    }

    const int block = maxBlockSize;
    inst->sampleRate = sampleRate;
    inst->maxBlock = block;
    inst->work.setSize (inst->channels, block);
    inst->meterTap.setSize (inst->channels, block);
    inst->processor.prepare (inst->sampleRate, block, inst->channels);
    inst->limiter.prepare (inst->sampleRate, inst->channels, block);
    inst->metering.reset();
    inst->prepared = true;
    setError (AAV_OK);
    return 1;
}

AAV_EXPORT_WASM("aav_reset")
void aav_reset (int handle)
{
    if (auto* inst = get (handle))
    {
        inst->processor.reset();
        inst->limiter.reset();
        inst->metering.reset();
        setError (AAV_OK);
        return;
    }
    setError (AAV_NO_INSTANCE);
}

AAV_EXPORT_WASM("aav_latency")
float aav_latency (int handle)
{
    if (auto* inst = get (handle))
        return inst->processor.getLatencyInSamples()
             + static_cast<float> (inst->limiter.latencySamples());
    setError (AAV_NO_INSTANCE);
    return 0.0f;
}

AAV_EXPORT_WASM("aav_set_params")
void aav_set_params (int handle, float drive, float character, float warmth, float mix, float outputDb)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return;
    }

    // 上游 setParameters 自带 jlimit 钳制，但 NaN 会穿透钳制污染状态 → 这里拦掉
    const bool finite = std::isfinite (drive) && std::isfinite (character)
                     && std::isfinite (warmth) && std::isfinite (mix) && std::isfinite (outputDb);
    if (! finite)
    {
        setError (AAV_INVALID_PARAMS);
        return;
    }

    ValveParameters p;
    p.drive = drive;
    p.character = character;
    p.warmth = warmth;
    p.mix = mix;
    p.output = outputDb;
    inst->processor.setParameters (p);
    setError (AAV_OK);
}

/** plana 缓冲指针：JS 直接把数据写进 wasm 内存，避免拷贝 */
AAV_EXPORT_WASM("aav_buffer")
float* aav_buffer (int handle)
{
    if (auto* inst = get (handle))
        return inst->work.getWritePointer (0);
    setError (AAV_NO_INSTANCE);
    return nullptr;
}

AAV_EXPORT_WASM("aav_max_block")
int aav_max_block (int handle)
{
    if (auto* inst = get (handle))
        return inst->maxBlock;
    setError (AAV_NO_INSTANCE);
    return 0;
}

/** 处理 interleaved 数据（原地） */
AAV_EXPORT_WASM("aav_process_interleaved")
void aav_process_interleaved (int handle, float* interleaved, int frames)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return;
    }
    if (interleaved == nullptr)
    {
        setError (AAV_NO_BUFFER);
        return;
    }
    if (frames <= 0)
    {
        setError (AAV_INVALID_PARAMS);
        return;
    }
    // 以前是 jmin() 静默截断，会悄悄少处理一半样本而不报错 → 现在明确拒绝
    if (frames > inst->maxBlock)
    {
        setError (AAV_BLOCK_TOO_LARGE);
        return;
    }
    if (! inst->prepared)
    {
        setError (AAV_NOT_READY);
        return;
    }

    const int n = frames;
    const int ch = inst->channels;

    // 解交织 → 工作缓冲
    // ★ 输入契约：样本必须是有限值。这里做一次兜底清洗（非 DSP，只是边界卫生）：
    //   Inf/NaN 一旦进入非线性级与过采样的递归状态，会永久滞留（直到 reset），
    //   表现为「输出连续非有限」而不是「单点异常」。与其让宿主自己踩，不如在入口按 0 处理。
    for (int c = 0; c < ch; ++c)
    {
        auto* dst = inst->work.getWritePointer (c);
        for (int i = 0; i < n; ++i)
        {
            const float v = interleaved[i * ch + c];
            dst[i] = std::isfinite (v) ? v : 0.0f;
        }
    }

    juce::AudioBuffer<float> view (inst->work.getArrayOfWritePointers(), ch, n);
    inst->processor.process (view);

    // ★ 发散防护（上游 5 Hz 直流阻断器在 float32 下临界不稳定：44.1k / 96k 会指数发散）。
    //   不改上游算法，只在边界上兜住：一旦输出出现 NaN/Inf 或超量级，就复位处理器并把本块清零，
    //   同时报 AAV_NOT_FINITE 让宿主知道「这里发生过一次发散」。绝不让 NaN 流到用户设备上。
    {
        bool bad = false;
        for (int c = 0; c < ch && ! bad; ++c)
        {
            const float* p = view.getReadPointer (c);
            for (int i = 0; i < n; ++i)
                if (! std::isfinite (p[i]) || std::fabs (p[i]) > 64.0f) { bad = true; break; }
        }
        if (bad)
        {
            inst->processor.reset();
            inst->metering.reset();
            for (int c = 0; c < ch; ++c)
                std::memset (view.getWritePointer (c), 0, sizeof (float) * static_cast<size_t> (n));
            inst->diverged = true;
        }
    }

    // ★ 出口前视限幅（L2b）：上游不对称饱和在 character > 0 时负半周会超过满刻度
    //   （极限 -1.36），出口没有上限就会硬削波。放在计量之前，所以 VU / clip 看到的是
    //   真正送出去的电平。对没超过 ceiling 的素材完全透明（增益恒为 1）。
    inst->limiter.process (view.getArrayOfWritePointers(), n);

    // 计量：上游 Metering 自己维护 fifo，这里喂同一块数据
    for (int c = 0; c < ch; ++c)
        std::memcpy (inst->meterTap.getWritePointer (c), view.getReadPointer (c),
                     sizeof (float) * static_cast<size_t> (n));
    juce::AudioBuffer<float> meterView (inst->meterTap.getArrayOfWritePointers(), ch, n);
    inst->metering.process (meterView);

    const MeterBlock mb = inst->metering.consume();
    if (mb.numSamples > 0)
    {
        const double inv = 1.0 / static_cast<double> (mb.numSamples);
        inst->lastMeter[0] = static_cast<float> (std::sqrt (mb.sumSquares[0] * inv));
        inst->lastMeter[1] = static_cast<float> (std::sqrt (mb.sumSquares[1] * inv));
        inst->lastMeter[2] = mb.peaks[0];
        inst->lastMeter[3] = mb.peaks[1];
        inst->lastMeter[4] = mb.clipped ? 1.0f : 0.0f;
    }

    // 交织回去
    for (int c = 0; c < ch; ++c)
    {
        const auto* src = view.getReadPointer (c);
        for (int i = 0; i < n; ++i)
            interleaved[i * ch + c] = src[i];
    }

    if (inst->diverged) setError (AAV_NOT_FINITE); else setError (AAV_OK);
}

/** 读最近一次计量结果：[rmsL, rmsR, peakL, peakR, clipped] */
AAV_EXPORT_WASM("aav_meter")
void aav_meter (int handle, float* out)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return;
    }
    if (out == nullptr)
    {
        setError (AAV_NO_BUFFER);
        return;
    }

    for (int i = 0; i < 5; ++i)
        out[i] = inst->lastMeter[i];
    setError (AAV_OK);
}

/** 申请/复用中转缓冲，返回 wasm 内指针（JS 直接写这里，避免手算内存偏移与内存增长失效） */
AAV_EXPORT_WASM("aav_scratch")
float* aav_scratch (int handle, int floats)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return nullptr;
    }
    if (floats <= 0)
    {
        setError (AAV_INVALID_PARAMS);
        return nullptr;
    }

    if (inst->scratchFloats < floats)
    {
        inst->scratch.reset (new float[static_cast<size_t> (floats)]);
        inst->scratchFloats = floats;
    }

    setError (AAV_OK);
    return inst->scratch.get();
}

/** 计量输出缓冲（5 个 float） */
AAV_EXPORT_WASM("aav_meter_ptr")
float* aav_meter_ptr (int handle)
{
    auto* inst = get (handle);
    if (inst == nullptr)
    {
        setError (AAV_NO_INSTANCE);
        return nullptr;
    }
    return inst->lastMeter;
}

// ---------------------------------------------------------------------------
//  出口前视限幅器（L2b）
// ---------------------------------------------------------------------------
AAV_EXPORT_WASM("aav_limiter_enabled")
int aav_limiter_enabled (int handle)
{
    if (auto* inst = get (handle))
    {
        setError (AAV_OK);
        return inst->limiter.isEnabled() ? 1 : 0;
    }
    setError (AAV_NO_INSTANCE);
    return 0;
}

AAV_EXPORT_WASM("aav_set_limiter")
void aav_set_limiter (int handle, int enabled, float ceilingDb)
{
    auto* inst = get (handle);
    if (inst == nullptr) { setError (AAV_NO_INSTANCE); return; }
    if (! std::isfinite (ceilingDb) || ceilingDb > 0.0f || ceilingDb < -24.0f)
    {
        setError (AAV_INVALID_PARAMS);
        return;
    }
    inst->limiter.setEnabled (enabled != 0);
    inst->limiter.setCeilingDb (ceilingDb);
    setError (AAV_OK);
}

AAV_EXPORT_WASM("aav_limiter_latency")
int aav_limiter_latency (int handle)
{
    if (auto* inst = get (handle))
    {
        setError (AAV_OK);
        return inst->limiter.latencySamples();
    }
    setError (AAV_NO_INSTANCE);
    return 0;
}

AAV_EXPORT_WASM("aav_limiter_reduction")
float aav_limiter_reduction (int handle)
{
    if (auto* inst = get (handle))
    {
        setError (AAV_OK);
        return inst->limiter.reductionDb();
    }
    setError (AAV_NO_INSTANCE);
    return 0.0f;
}

// ---------------------------------------------------------------------------
//  库元信息 & 错误读取
// ---------------------------------------------------------------------------

/** 最近一次导出调用的错误码（0 = 成功） */
/** 该实例自创建以来是否发生过发散（0 = 没有） */
AAV_EXPORT_WASM("aav_diverged")
int aav_diverged (int handle)
{
    auto* inst = get (handle);
    return inst != nullptr && inst->diverged ? 1 : 0;
}

AAV_EXPORT_WASM("aav_last_error")
int aav_last_error()
{
    return gLastError;
}

/** 当前存活实例数 */
AAV_EXPORT_WASM("aav_instance_count")
int aav_instance_count()
{
    int n = 0;
    for (int i = 0; i < kMaxInstances; ++i)
        if (gInstances[i] != nullptr)
            ++n;
    return n;
}

/** 实例池容量 */
AAV_EXPORT_WASM("aav_max_instances")
int aav_max_instances()
{
    return kMaxInstances;
}

AAV_EXPORT_WASM("aav_version_major")
int aav_version_major() { return kVersionMajor; }

AAV_EXPORT_WASM("aav_version_minor")
int aav_version_minor() { return kVersionMinor; }

AAV_EXPORT_WASM("aav_version_patch")
int aav_version_patch() { return kVersionPatch; }

/** 版本探针：JS 侧加载时强校验，避免跑到旧产物 */
AAV_EXPORT_WASM("aav_abi_version")
int aav_abi_version()
{
    return kAbiVersion;
}

} // extern "C"





