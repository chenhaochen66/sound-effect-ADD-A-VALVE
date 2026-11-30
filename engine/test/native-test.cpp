// ============================================================================
//  test/native-test.cpp — 原生宿主侧的数值自测
// ----------------------------------------------------------------------------
//  目的：证明这套库不是「只能跑在 wasm 里」——同一份 L0/L1/L2/L2b/L3 源码，
//  换原生 target 零改动再编一遍，并用**同一套 C ABI**做与 JS 版等价的断言。
//  数值基准与 test/test-engine.mjs 一致（同一份 DSP，跨目标应当一致）。
//
//  构建/运行：node build/build-native.mjs
// ============================================================================
#include "addavalve.h"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

static int gPass = 0, gFail = 0;

static void check (bool ok, const char* name, const char* detail = "")
{
    if (ok) { ++gPass; std::printf ("[PASS] %s %s\n", name, detail); }
    else    { ++gFail; std::printf ("[FAIL] %s %s\n", name, detail); }
}

static constexpr double kSR = 48000.0;
static constexpr double kPi = 3.14159265358979323846;

/* 汉宁窗单频幅度，与 test-engine.mjs 的 bin() 同式 */
static double bin (const float* x, int n, double freq, double sr)
{
    double re = 0, im = 0, wsum = 0;
    for (int i = 0; i < n; ++i)
    {
        const double w = 0.5 - 0.5 * std::cos (2.0 * kPi * i / (n - 1));
        const double a = 2.0 * kPi * freq * i / sr;
        re += x[i] * w * std::cos (a);
        im -= x[i] * w * std::sin (a);
        wsum += w;
    }
    return 2.0 * std::sqrt (re * re + im * im) / wsum;
}

static double thd (const float* x, int n, double f0, double sr, int harmonics = 6)
{
    const double fund = bin (x, n, f0, sr);
    if (fund <= 0) return 0;
    double pw = 0;
    for (int h = 2; h <= harmonics; ++h)
    {
        const double a = bin (x, n, f0 * h, sr);
        pw += a * a;
    }
    return std::sqrt (pw) / fund;
}

static void fillSine (std::vector<float>& v, double freq, double amp)
{
    for (size_t i = 0; i < v.size(); ++i)
        v[i] = static_cast<float> (amp * std::sin (2.0 * kPi * freq * static_cast<double> (i) / kSR));
}

/* 整段处理（plana）：按实例的 maxBlock 分块——库契约要求 frames <= maxBlock */
static void processPlana (int handle, std::vector<float>* out, int numCh, const float* const* src, int frames)
{
    const int block = aav_max_block (handle);
    float* scratch = aav_scratch (handle, block * numCh);
    for (int off = 0; off < frames; off += block)
    {
        const int n = (frames - off < block) ? (frames - off) : block;
        for (int i = 0; i < n; ++i)
            for (int c = 0; c < numCh; ++c)
                scratch[i * numCh + c] = src[c][off + i];

        aav_process_interleaved (handle, scratch, n);

        for (int i = 0; i < n; ++i)
            for (int c = 0; c < numCh; ++c)
                out[c][static_cast<size_t> (off + i)] = scratch[i * numCh + c];
    }
}

int main()
{
    std::printf ("ADD A VALVE · native self-test  (ABI %d, lib %d.%d.%d)\n",
                 aav_abi_version(), aav_version_major(), aav_version_minor(), aav_version_patch());

    check (aav_abi_version() == AAV_ABI_VERSION, "ABI 版本与头文件一致");
    check (aav_max_instances() == AAV_INSTANCE_LIMIT, "实例池容量 = 8");

    const int handle = aav_create (2, kSR, 512);
    check (handle >= 0, "实例创建");
    if (handle < 0) { std::printf ("无法继续\n"); return 1; }

    /* ---- 1) 延迟 = 上游过采样延迟 + 限幅器前视 ---- */
    const double kWantLatency = 59.5 + static_cast<double> (std::lround (0.0015 * kSR));
    {
        const float lat = aav_latency (handle);
        char d[64];
        std::snprintf (d, sizeof d, "latency=%.3f（期望 %.3f）", static_cast<double> (lat), kWantLatency);
        check (std::fabs (static_cast<double> (lat) - kWantLatency) < 0.01, "延迟 = 59.5 + round(1.5ms×sr)", d);
    }

    /* ---- 2) 脉冲：实测延迟与上报一致，分数延迟摊在两个相邻点 ---- */
    {
        const int N = static_cast<int> (kSR);
        std::vector<float> x (static_cast<size_t> (N), 0.0f), y (static_cast<size_t> (N), 0.0f);
        x[1000] = 1.0f;
        aav_set_params (handle, 0, 0, 0, 0, 0);
        aav_reset (handle);
        const float* src[2] = { x.data(), x.data() };
        std::vector<float> out[2] = { y, y };
        processPlana (handle, out, 2, src, N);

        int peak = 0;
        for (int i = 0; i < N; ++i)
            if (std::fabs (out[0][static_cast<size_t> (i)]) > std::fabs (out[0][static_cast<size_t> (peak)]))
                peak = i;

        const int measured = peak - 1000;
        char d[96];
        std::snprintf (d, sizeof d, "实测 %d / 上报 %.2f", measured, kWantLatency);
        check (std::fabs (static_cast<double> (measured) - kWantLatency) <= 1.0, "上报延迟与实测一致（±1 样本）", d);

        const double sum = std::fabs (out[0][static_cast<size_t> (peak - 1)])
                         + std::fabs (out[0][static_cast<size_t> (peak)])
                         + std::fabs (out[0][static_cast<size_t> (peak + 1)])
                         + std::fabs (out[0][static_cast<size_t> (peak + 2)]);
        std::snprintf (d, sizeof d, "峰值邻域和 %.4f", sum);
        check (std::fabs (sum - 1.0) < 0.05, "干路能量守恒", d);
    }

    /* ---- 3) 湿/干相位对齐（mix=0.5 同相相加）---- */
    {
        const int N = static_cast<int> (kSR);
        std::vector<float> in (static_cast<size_t> (N));
        fillSine (in, 1000.0, 1.0e-3);

        auto runMix = [&] (float mix) {
            std::vector<float> a (in), b (in);
            aav_set_params (handle, 0, 0, 0, mix, 0);
            aav_reset (handle);
            const float* src[2] = { a.data(), b.data() };
            std::vector<float> out[2] = { std::vector<float> (static_cast<size_t> (N)),
                                          std::vector<float> (static_cast<size_t> (N)) };
            processPlana (handle, out, 2, src, N);
            const int s = N / 4, n = N / 2;
            return bin (out[0].data() + s, n, 1000.0, kSR);
        };

        const double wetAmp = runMix (1.0f);
        const double mixAmp = runMix (0.5f);
        const double wetGain = wetAmp / 1.0e-3;
        const double expect = 1.0e-3 * (0.5 + 0.5 * wetGain);
        const double err = std::fabs (mixAmp - expect) / expect;
        char d[128];
        std::snprintf (d, sizeof d, "wet增益 %.4f · 混音 %.6e / 期望 %.6e 偏 %.2f%%",
                       wetGain, mixAmp, expect, err * 100.0);
        check (err < 0.02, "湿/干相位对齐（<2%）", d);
    }

    /* ---- 4) THD 基准与电平无关性 ---- */
    {
        const int N = static_cast<int> (kSR);
        auto toneThd = [&] (double amp) {
            std::vector<float> t (static_cast<size_t> (N));
            fillSine (t, 1000.0, amp);
            std::vector<float> a (t), b (t);
            aav_set_params (handle, 0, 0, 0, 1, 0);
            aav_reset (handle);
            const float* src[2] = { a.data(), b.data() };
            std::vector<float> out[2] = { std::vector<float> (static_cast<size_t> (N)),
                                          std::vector<float> (static_cast<size_t> (N)) };
            processPlana (handle, out, 2, src, N);
            const int s = N / 4, n = N / 2;
            return thd (out[0].data() + s, n, 1000.0, kSR) * 100.0;
        };

        const double thd05 = toneThd (0.5);
        char d[96];
        std::snprintf (d, sizeof d, "%.2f%%（参考模型 1.95%%）", thd05);
        check (std::fabs (thd05 - 1.96) < 0.20, "drive=0/character=0 THD ≈ 1.96%", d);

        const double thd60 = toneThd (1.0e-3);
        std::snprintf (d, sizeof d, "%.4f%%", thd60);
        check (thd60 < 0.1, "−60 dBFS 时过采样无线性失真（< 0.1%）", d);
    }

    /* ---- 5) 错误模型 ---- */
    {
        const int bad = aav_create (3, kSR, 512);
        char d[64];
        std::snprintf (d, sizeof d, "handle=%d code=%d", bad, aav_last_error());
        check (bad < 0 && aav_last_error() == AAV_INVALID_PARAMS, "channels=3 被拒绝（INVALID_PARAMS）", d);

        aav_set_params (handle, std::nanf (""), 0, 0, 1, 0);
        std::snprintf (d, sizeof d, "code=%d", aav_last_error());
        check (aav_last_error() == AAV_INVALID_PARAMS, "参数 NaN 被拒绝（INVALID_PARAMS）", d);
    }

    /* ---- 6) 实例池 ---- */
    {
        std::vector<int> hs;
        for (int i = 0; i < AAV_INSTANCE_LIMIT - 1; ++i)
        {
            const int h = aav_create (1, kSR, 64);
            if (h >= 0) hs.push_back (h);
        }
        const int overflow = aav_create (1, kSR, 64);
        char d[96];
        const int countNow = aav_instance_count(); const int codeNow = aav_last_error();
        std::snprintf (d, sizeof d, "handle=%d / 池内 %d / code=%d", overflow, countNow, codeNow);
        check (overflow < 0 && codeNow == AAV_MAX_INSTANCES && countNow == AAV_INSTANCE_LIMIT,
               "实例池满（8）→ MAX_INSTANCES", d);
        for (int h : hs) aav_destroy (h);
        std::snprintf (d, sizeof d, "instanceCount=%d", aav_instance_count());
        check (aav_instance_count() == 1, "destroy 后计数回落", d);
    }

    /* ---- 7) WAV 编解码往返（原生侧）---- */
    {
        const int frames = 4800, ch = 2;
        aav_edit_reserve (ch, frames);
        for (int c = 0; c < ch; ++c)
        {
            float* row = aav_edit_ptr (c);
            for (int i = 0; i < frames; ++i)
                row[i] = static_cast<float> (0.5 * std::sin (2.0 * kPi * 440.0 * i / kSR));
        }

        const int len = aav_wav_encode (ch, frames, 48000, AAV_WAV_PCM24);
        char d[128];
        std::snprintf (d, sizeof d, "bytes=%d（期望 %d）", len, 44 + frames * ch * 3);
        check (len == 44 + frames * ch * 3, "WAV24 编码长度正确", d);

        check (std::memcmp (aav_bytes_ptr(), "RIFF", 4) == 0, "WAV 头部是 RIFF");

        const int probed = aav_wav_probe (len);
        aav_edit_reserve (ch, probed);
        const int got = aav_wav_decode (len);
        std::snprintf (d, sizeof d, "probe=%d decode=%d ch=%d sr=%d bits=%d",
                       probed, got, aav_wav_channels(), aav_wav_sample_rate(), aav_wav_bits());
        check (got == frames && aav_wav_channels() == ch && aav_wav_sample_rate() == 48000
               && aav_wav_bits() == 24, "WAV 解码回读一致", d);

        float* row = aav_edit_ptr (0);
        double maxErr = 0;
        for (int i = 0; i < frames; ++i)
        {
            const double expect = 0.5 * std::sin (2.0 * kPi * 440.0 * i / kSR);
            maxErr = std::max (maxErr, std::fabs (row[i] - expect));
        }
        std::snprintf (d, sizeof d, "max|err|=%.3e（1.5 LSB = %.3e）", maxErr, 1.5 / 8388608.0);
        check (maxErr <= 1.5 / 8388608.0 * 1.01, "WAV24 往返误差在上界内", d);
    }

    /* ---- 8) 编辑运算（原生侧抽查）---- */
    {
        const int frames = 1000;
        aav_edit_reserve (1, frames);
        float* row = aav_edit_ptr (0);
        for (int i = 0; i < frames; ++i) row[i] = 1.0f;

        const int ok = aav_edit_fade (1, frames, 0, frames, 1);
        char d[96];
        std::snprintf (d, sizeof d, "fade=%d x[0]=%.1f x[last]=%.1f", ok, row[0], row[frames - 1]);
        check (ok == 1 && row[0] == 0.0f && std::fabs (row[frames - 1] - 1.0f) < 1e-6f,
               "淡入端点精确 0 / 1", d);

        check (aav_edit_peak (1, frames, 0, frames) > 0.9f, "峰值可用");
        const int g = aav_edit_gain_db (1, frames, 0, frames, 0.0);
        std::snprintf (d, sizeof d, "code=%d", aav_edit_last_error());
        check (g == 0 && aav_edit_last_error() == AAV_INVALID_PARAMS, "db=0 被拒绝（INVALID_PARAMS）", d);
    }

    aav_destroy (handle);
    check (aav_instance_count() == 0, "全部销毁后计数为 0");

    std::printf ("\n%d 项通过，%d 项失败\n", gPass, gFail);
    return gFail == 0 ? 0 : 1;
}
