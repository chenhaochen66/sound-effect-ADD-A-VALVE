// ============================================================================
//  test/native-render.cpp — 原生侧的文件到文件渲染器（只用 addavalve.h）
// ----------------------------------------------------------------------------
//  用途：与 tools/render-wav.mjs（wasm 后端）做**跨后端零差对比**。
//  两个后端编译的是同一批 L0/L1/L2b 源码，但后端不同（wasm32-wasi + -O3/lto
//  vs x86_64 + -O2）、FP 收缩策略也可能不同。若两边样本逐位相同，就排掉了
//  「换后端结果就飘」这个风险——这比「和上游 App 比」更严，因为上游用的是
//  同一个 x86 后端。
//
//  用法：
//    native-render.exe <in.wav> <out.wav> <format> <drive> <character> <warmth> <mix> <output> [maxBlock] [chunk]
//      format: 0=pcm16 1=pcm24 2=pcm32 3=float32
// ============================================================================
#include "addavalve.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

static bool readFile (const char* path, std::vector<unsigned char>& out)
{
    std::FILE* f = std::fopen (path, "rb");
    if (!f) return false;
    std::fseek (f, 0, SEEK_END);
    const long n = std::ftell (f);
    std::fseek (f, 0, SEEK_SET);
    if (n <= 0) { std::fclose (f); return false; }
    out.resize (static_cast<size_t> (n));
    const size_t got = std::fread (out.data(), 1, out.size(), f);
    std::fclose (f);
    return got == out.size();
}

static bool writeFile (const char* path, const unsigned char* data, int n)
{
    std::FILE* f = std::fopen (path, "wb");
    if (!f) return false;
    const size_t put = std::fwrite (data, 1, static_cast<size_t> (n), f);
    std::fclose (f);
    return put == static_cast<size_t> (n);
}

int main (int argc, char** argv)
{
    if (argc < 9)
    {
        std::fprintf (stderr,
            "用法: native-render.exe <in.wav> <out.wav> <format> <drive> <character> <warmth> <mix> <output> [maxBlock] [chunk]\n");
        return 2;
    }

    const char* inPath = argv[1];
    const char* outPath = argv[2];
    const int format = std::atoi (argv[3]);
    const float drive = static_cast<float> (std::atof (argv[4]));
    const float character = static_cast<float> (std::atof (argv[5]));
    const float warmth = static_cast<float> (std::atof (argv[6]));
    const float mix = static_cast<float> (std::atof (argv[7]));
    const float output = static_cast<float> (std::atof (argv[8]));
    const int maxBlock = argc > 9 ? std::atoi (argv[9]) : 1024;
    const int chunk = argc > 10 ? std::atoi (argv[10]) : maxBlock;

    std::vector<unsigned char> bytes;
    if (!readFile (inPath, bytes))
    {
        std::fprintf (stderr, "读不到输入文件: %s\n", inPath);
        return 1;
    }

    // ---- 解码：字节 arena → 探头部 → 预留工作区 → 解析 ----
    if (aav_bytes_reserve (static_cast<int> (bytes.size())) < static_cast<int> (bytes.size()))
    {
        std::fprintf (stderr, "arena 预留失败\n");
        return 1;
    }
    std::memcpy (aav_bytes_ptr(), bytes.data(), bytes.size());

    const int frames = aav_wav_probe (static_cast<int> (bytes.size()));
    if (frames <= 0)
    {
        std::fprintf (stderr, "WAV 头解析失败 (code %d)\n", aav_wav_last_error());
        return 1;
    }
    const int channels = aav_wav_channels();
    const int sampleRate = aav_wav_sample_rate();
    const int bits = aav_wav_bits();

    if (aav_edit_reserve (channels, frames) < frames)
    {
        std::fprintf (stderr, "工作区预留失败\n");
        return 1;
    }
    if (aav_wav_decode (static_cast<int> (bytes.size())) != frames)
    {
        std::fprintf (stderr, "WAV 解码失败 (code %d)\n", aav_wav_last_error());
        return 1;
    }

    // ---- 处理 ----
    const int handle = aav_create (channels, static_cast<double> (sampleRate), maxBlock);
    if (handle < 0)
    {
        std::fprintf (stderr, "实例创建失败 (code %d)\n", aav_last_error());
        return 1;
    }
    // 注意：**不要**在这里调 aav_reset()。
    // ValleyProcessor 的参数带 20 ms（960 样本）平滑，reset() 会把平滑值直接吸到目标值；
    // JS 侧（tools/render-wav.mjs → ValveEngine）构造后只 setParams、不 reset，
    // 所以保留 960 样本的斜坡。两边必须一致，否则前 20 ms 会人为制造差异。
    aav_set_params (handle, drive, character, warmth, mix, output);

    const int step = (chunk > 0 && chunk <= maxBlock) ? chunk : maxBlock;
    float* scratch = aav_scratch (handle, step * channels);
    std::vector<float*> rows (static_cast<size_t> (channels));
    for (int c = 0; c < channels; ++c) rows[static_cast<size_t> (c)] = aav_edit_ptr (c);

    for (int off = 0; off < frames; off += step)
    {
        const int n = (frames - off < step) ? (frames - off) : step;
        for (int i = 0; i < n; ++i)
            for (int c = 0; c < channels; ++c)
                scratch[i * channels + c] = rows[static_cast<size_t> (c)][off + i];

        aav_process_interleaved (handle, scratch, n);

        for (int i = 0; i < n; ++i)
            for (int c = 0; c < channels; ++c)
                rows[static_cast<size_t> (c)][off + i] = scratch[i * channels + c];
    }

    const float latency = aav_latency (handle);
    aav_destroy (handle);

    // ---- 编码并落盘 ----
    const int len = aav_wav_encode (channels, frames, sampleRate, format);
    if (len <= 0)
    {
        std::fprintf (stderr, "WAV 编码失败 (code %d)\n", aav_wav_last_error());
        return 1;
    }
    if (! writeFile (outPath, aav_bytes_ptr(), len))
    {
        std::fprintf (stderr, "写不了输出文件: %s\n", outPath);
        return 1;
    }

    float peak = 0.0f;
    for (int c = 0; c < channels; ++c)
        for (int i = 0; i < frames; ++i)
        {
            const float v = std::fabs (rows[static_cast<size_t> (c)][i]);
            if (v > peak) peak = v;
        }

    std::printf ("[native-render] %s → %s\n", inPath, outPath);
    std::printf ("  %d 帧 · %d Hz · %dch · 输入 %d-bit · 输出 format=%d · %d B\n",
                 frames, sampleRate, channels, bits, format, len);
    std::printf ("  参数 drive=%.6f character=%.6f warmth=%.6f mix=%.6f output=%.6f · 延迟 %.3f 样本 · 峰值 %.6f\n",
                 static_cast<double> (drive), static_cast<double> (character),
                 static_cast<double> (warmth), static_cast<double> (mix),
                 static_cast<double> (output), static_cast<double> (latency),
                 static_cast<double> (peak));
    return 0;
}
