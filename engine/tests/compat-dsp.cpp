// 对照 A：上游 ValveProcessor（patched/ 里的修复版），走它原本的 process(AudioBuffer) 接口
#include "ValveProcessor.h"
#include "juce_platform.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

static const char* kIn = nullptr;
static const char* kOut = nullptr;

int main (int argc, char** argv)
{
    if (argc < 5) { std::fprintf (stderr, "用法: compat-dsp <in.f32> <out.f32> <frames> <channels> [sr] [block]\n"); return 2; }
    kIn = argv[1]; kOut = argv[2];
    const int frames = std::atoi (argv[3]);
    const int channels = std::atoi (argv[4]);
    const double sr = argc > 5 ? std::atof (argv[5]) : 44100.0;
    const int block = argc > 6 ? std::atoi (argv[6]) : 512;

    std::vector<float> inter (static_cast<size_t> (frames) * channels);
    std::FILE* f = std::fopen (kIn, "rb");
    if (!f) { std::fprintf (stderr, "读不到 %s\n", kIn); return 1; }
    std::fread (inter.data(), sizeof (float), inter.size(), f);
    std::fclose (f);

    ValveProcessor processor;
    processor.prepare (sr, block, channels);
    ValveParameters p;   // 温暖（默认）= 默认值
    processor.setParameters (p);

    juce::AudioBuffer<float> buffer (channels, block);
    for (int off = 0; off < frames; off += block)
    {
        const int n = (frames - off < block) ? (frames - off) : block;
        for (int c = 0; c < channels; ++c)
            for (int i = 0; i < n; ++i)
                buffer.getWritePointer (c)[i] = inter[static_cast<size_t> (off + i) * channels + c];

        juce::AudioBuffer<float> view (buffer.getArrayOfWritePointers(), channels, n);
        processor.process (view);

        for (int c = 0; c < channels; ++c)
            for (int i = 0; i < n; ++i)
                inter[static_cast<size_t> (off + i) * channels + c] = view.getReadPointer (c)[i];
    }

    f = std::fopen (kOut, "wb");
    if (!f) { std::fprintf (stderr, "写不了 %s\n", kOut); return 1; }
    std::fwrite (inter.data(), sizeof (float), inter.size(), f);
    std::fclose (f);
    std::printf ("[compat-dsp] %d 帧 · %dch · %.0f Hz · 延迟 %.3f\n", frames, channels, sr, static_cast<double> (processor.getLatencyInSamples()));
    return 0;
}
