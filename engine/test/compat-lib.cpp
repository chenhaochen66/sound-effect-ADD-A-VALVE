// 对照 B：同样是「他的项目」，但音频后端换成我们的库（addavalve.dll）
#include "valve_compat.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

int main (int argc, char** argv)
{
    if (argc < 5) { std::fprintf (stderr, "用法: compat-lib <in.f32> <out.f32> <frames> <channels> [sr] [block]\n"); return 2; }
    const char* inPath = argv[1];
    const char* outPath = argv[2];
    const int frames = std::atoi (argv[3]);
    const int channels = std::atoi (argv[4]);
    const double sr = argc > 5 ? std::atof (argv[5]) : 44100.0;
    const int block = argc > 6 ? std::atoi (argv[6]) : 512;

    std::vector<float> inter (static_cast<size_t> (frames) * channels);
    std::FILE* f = std::fopen (inPath, "rb");
    if (!f) { std::fprintf (stderr, "读不到 %s\n", inPath); return 1; }
    std::fread (inter.data(), sizeof (float), inter.size(), f);
    std::fclose (f);

    std::vector<std::vector<float>> plana (static_cast<size_t> (channels), std::vector<float> (static_cast<size_t> (frames)));
    for (int c = 0; c < channels; ++c)
        for (int i = 0; i < frames; ++i)
            plana[static_cast<size_t> (c)][static_cast<size_t> (i)] = inter[static_cast<size_t> (i) * channels + c];

    ValveProcessorCompat processor;
    processor.prepare (sr, block, channels);
    processor.setParameters (0.25f, 0.35f, 0.25f, 1.0f, 0.0f);   // 温暖（默认）

    std::vector<float*> ptrs (static_cast<size_t> (channels));
    for (int c = 0; c < channels; ++c) ptrs[static_cast<size_t> (c)] = plana[static_cast<size_t> (c)].data();
    processor.processPlana (ptrs.data(), frames);

    for (int c = 0; c < channels; ++c)
        for (int i = 0; i < frames; ++i)
            inter[static_cast<size_t> (i) * channels + c] = plana[static_cast<size_t> (c)][static_cast<size_t> (i)];

    f = std::fopen (outPath, "wb");
    if (!f) { std::fprintf (stderr, "写不了 %s\n", outPath); return 1; }
    std::fwrite (inter.data(), sizeof (float), inter.size(), f);
    std::fclose (f);
    std::printf ("[compat-lib] %d 帧 · %dch · %.0f Hz · 延迟 %.3f · 发散 %d\n",
                 frames, channels, sr, static_cast<double> (processor.getLatencyInSamples()), processor.getDivergedCount());
    return 0;
}
