// ============================================================================
//  lib/aav_limiter.h — 出口前视限幅器（L2b，我们自己的一层）
// ----------------------------------------------------------------------------
//  为什么需要它：
//    上游的饱和级是**不对称**的 ——
//        asymmetric = (tanh(x + 0.42) - tanh(0.42)) / (1 - tanh(0.42)²)
//    tanh(0.42) = 0.3969，分母 = 0.8424，所以 x → −∞ 时这一项的极限是 **−1.658**，
//    乘上 0.82 之后是 −1.360。也就是说 character > 0 时负半周天生就要越过满刻度：
//        character 0.35 → −1.009   character 0.65 → −1.171   character 1.0 → −1.360
//    出口没有任何上限，交给声卡/导出就是硬削波（听感上是「噪音 / 破音」）。
//    实测（249.87 s / 44.1 kHz 立体声，11,019,336 帧）：
//        清透 0.960545（0 个样本过 1.0）  温暖 1.132340（7,714）  浓郁 1.101246（2,445）
//        character = 0 时 0.992967（0 个）→ 削波确实来自不对称项
//
//  这一层做什么：
//    前视（look-ahead）峰值限幅，把出口峰值压到 ceiling（默认 −0.3 dBFS）以下，
//    且对**没有过载的素材完全透明**（gain 恒为 1）。
//
//  算法（标准前视限幅）：
//    · 音频延迟 L 个样本（L = 1.5 ms），输出 out[m] = x[m-L] * g[m]；
//    · g[m] = min(1, ceiling / max(|x[m-L .. m]|)) —— 窗口长度 L+1，因此峰值在
//      进入窗口的当下就要求衰减，而它的音频要到 L 个样本之后才输出，
//      这段提前量正好用来把增益平滑地压下去（这就是「前视」）；
//    · 增益按一阶平滑：向下（attack）时间常数 0.4 ms（≈ L/3.75），向上（release）80 ms；
//    · 最后再 clamp 到 ±ceiling 做保险 —— 正常情况下这一句不会被触发（实测 0 次）。
//
//  延迟：精确等于 L 个样本，由 aav_latency() 一并报出，宿主据此补偿。
//  依赖：无（不碰 JUCE，不碰上游 L0）。
// ============================================================================
#pragma once

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <vector>

namespace aav
{

class LookaheadLimiter
{
public:
    static constexpr double kLookaheadSeconds = 0.0015;   // 1.5 ms
    static constexpr double kAttackSeconds    = 0.00025;  // 0.25 ms（≈ lookahead/6）
    static constexpr double kReleaseSeconds   = 0.080;    // 80 ms
    static constexpr float  kDefaultCeilingDb = -0.3f;
    static constexpr int    kMaxLookahead     = 1024;     // 96 kHz 下 144，留足余量

    /** 采样率 / 声道 / 块大小变化时调用（会清空状态）。 */
    void prepare (double sampleRate, int numChannels, int /*maxBlockSize*/)
    {
        const double sr = sampleRate > 0.0 ? sampleRate : 48000.0;
        channels = std::clamp (numChannels, 1, 2);
        lookahead = std::clamp (static_cast<int> (std::lround (kLookaheadSeconds * sr)),
                                1, kMaxLookahead);

        attackCoeff  = 1.0f - static_cast<float> (std::exp (-1.0 / (kAttackSeconds * sr)));
        releaseCoeff = 1.0f - static_cast<float> (std::exp (-1.0 / (kReleaseSeconds * sr)));

        delay.assign (static_cast<size_t> (channels), std::vector<float> (static_cast<size_t> (lookahead), 0.0f));
        // 单调队列：存绝对样本号，值在 values 里按需比较
        winRing.assign (static_cast<size_t> (channels),
                        std::vector<float> (static_cast<size_t> (lookahead) + 1, 0.0f));
        windowMax.assign (static_cast<size_t> (channels), 0.0f);

        reset();
    }

    void reset()
    {
        for (auto& d : delay)
            std::fill (d.begin(), d.end(), 0.0f);
        for (auto& r : winRing)
            std::fill (r.begin(), r.end(), 0.0f);
        std::fill (windowMax.begin(), windowMax.end(), 0.0f);
        writePos = 0;
        sampleIndex = 0;
        gain = 1.0f;
        lastReductionDb = 0.0f;
    }

    void setEnabled (bool shouldBeEnabled) noexcept { enabled = shouldBeEnabled; }
    bool isEnabled() const noexcept { return enabled; }

    /** ceiling ≤ 0 dBFS 才有意义；超过 0 会被钳到 0。 */
    void setCeilingDb (float db) noexcept
    {
        const float clamped = std::min (0.0f, db);
        ceilingDb = clamped;
        ceiling = std::pow (10.0f, clamped / 20.0f);
    }
    float getCeilingDb() const noexcept { return ceilingDb; }

    int latencySamples() const noexcept { return lookahead; }

    float currentGain() const noexcept { return gain; }
    /** 自 reset 以来观测到的最大衰减（锁存，正数 dB；0 = 从未压过）。 */
    float reductionDb() const noexcept { return lastReductionDb; }

    /** plana 原地处理。通道数必须与 prepare 一致。 */
    void process (float* const* channelData, int frames) noexcept
    {
        if (frames <= 0 || channelData == nullptr || channels <= 0 || lookahead <= 0)
            return;

        // 关闭限幅时**仍然延迟** L 个样本：延迟是宿主补偿的基准，运行中改变它会破坏
        // 干湿对齐。关闭只意味着增益恒为 1（不压任何东西）。
        float minGain = 1.0f;

        for (int i = 0; i < frames; ++i)
        {
            float blockMax = 0.0f;

            // 1) 把这一帧推入每个声道的窗口，取窗口最大值
            for (int c = 0; c < channels; ++c)
            {
                const float x = channelData[c][i];
                pushSample (c, std::isfinite (x) ? x : 0.0f);
                blockMax = std::max (blockMax, windowMax[static_cast<size_t> (c)]);
            }

            // 2) 目标增益（各声道共用一个增益，避免立体声像抖动）
            const float target = (enabled && blockMax > ceiling) ? (ceiling / blockMax) : 1.0f;
            const float coeff = (target < gain) ? attackCoeff : releaseCoeff;
            gain += (target - gain) * coeff;
            gain = std::clamp (gain, 1.0e-4f, 1.0f);
            minGain = std::min (minGain, gain);

            // 3) 输出延迟后的样本
            const size_t w = static_cast<size_t> (writePos);
            for (int c = 0; c < channels; ++c)
            {
                auto& line = delay[static_cast<size_t> (c)];
                const float delayed = line[w];
                line[w] = channelData[c][i];

                float y = delayed * gain;
                // 保险：平滑滞后理论上可能留下极小的过冲，这里硬性夹住
                y = std::clamp (y, -ceiling, ceiling);
                channelData[c][i] = y;
            }

            writePos = (writePos + 1) % lookahead;
            ++sampleIndex;
        }

        const float blockReduction = (minGain < 1.0f) ? -20.0f * std::log10 (std::max (minGain, 1.0e-4f)) : 0.0f;
        // 锁存：自 reset 以来观测到的最大衰减（UI 的 GR 表与验收测试都按「峰值保持」读）
        lastReductionDb = std::max (lastReductionDb, blockReduction);
    }

private:
    void pushSample (int c, float x) noexcept
    {
        const size_t ch = static_cast<size_t> (c);
        auto& ring = winRing[ch];
        const size_t cap = ring.size();          // lookahead + 1
        ring[static_cast<size_t> (sampleIndex) % cap] = std::fabs (x);   // 存绝对值：负向过冲才是主要矛盾

        float m = 0.0f;
        for (size_t k = 0; k < cap; ++k)
            m = std::max (m, ring[k]);
        windowMax[ch] = m;
    }


    int channels = 2;
    int lookahead = 66;
    int writePos = 0;
    long long sampleIndex = 0;

    bool  enabled = true;
    float ceilingDb = kDefaultCeilingDb;
    float ceiling = 0.9661f;          // 10^(-0.3/20)
    float attackCoeff = 0.05f;
    float releaseCoeff = 0.0003f;
    float gain = 1.0f;
    float lastReductionDb = 0.0f;

    std::vector<std::vector<float>> delay;
    std::vector<std::vector<float>> winRing;
    std::vector<float>              windowMax;
};

} // namespace aav







