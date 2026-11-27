// ============================================================================
//  bridge/valve_compat.h — 让上游项目「改用我们的库」的兼容适配层
// ----------------------------------------------------------------------------
//  目的：上游项目里到处是 `ValveProcessor`（prepare / setParameters / process /
//  reset / getLatencyInSamples）。要把音频后端换成我们的库，不该去改它的 UI / 文档 /
//  导出逻辑——只要提供一个同名同语义的类，内部转调 addavalve.h 的 C ABI 即可。
//
//  用法（上游项目侧）：
//    1) 把 build/addavalve.dll + addavalve.h 加进工程；
//    2) 删掉 src/dsp/ValveProcessor.cpp（不再编它），保留 ValveParameters.h；
//    3) 在原来 include "ValveProcessor.h" 的地方改成 include "valve_compat.h"，
//       并用下面这个 shim 适配 juce::AudioBuffer：
//
//         void ValveProcessor::process (juce::AudioBuffer<float>& buffer)
//         {
//             processPlana (buffer.getArrayOfWritePointers(), buffer.getNumSamples());
//         }
//
//  语义对齐：驱动/特性/温暖/混合/输出五档、20 ms 参数平滑、4x 过采样、
//  延迟查询、reset 行为，全部由库内部（上游 DSP 原文）负责，这里只做转发。
// ============================================================================
#pragma once

#include "addavalve.h"

class ValveProcessorCompat
{
public:
    ValveProcessorCompat() = default;
    ~ValveProcessorCompat() { aav_destroy (handle); }

    ValveProcessorCompat (const ValveProcessorCompat&) = delete;
    ValveProcessorCompat& operator= (const ValveProcessorCompat&) = delete;

    void prepare (double sampleRate, int samplesPerBlock, int numChannels)
    {
        channels = numChannels < 1 ? 1 : (numChannels > 2 ? 2 : numChannels);
        block = samplesPerBlock > 0 ? samplesPerBlock : 512;

        if (handle < 0)
            handle = aav_create (channels, sampleRate > 0.0 ? sampleRate : 48000.0, block);
        else
            aav_prepare (handle, sampleRate > 0.0 ? sampleRate : 48000.0, block);

        scratch = aav_scratch (handle, block * channels);
        setParameters (parameters[0], parameters[1], parameters[2], parameters[3], parameters[4]);
        aav_reset (handle);
    }

    void setParameters (float drive, float character, float warmth, float mix, float outputDb)
    {
        parameters[0] = drive; parameters[1] = character; parameters[2] = warmth;
        parameters[3] = mix;   parameters[4] = outputDb;
        if (handle >= 0)
            aav_set_params (handle, drive, character, warmth, mix, outputDb);
    }

    void reset() { if (handle >= 0) aav_reset (handle); }

    /** 双声道计划式缓冲（juce::AudioBuffer 的 getArrayOfWritePointers() 直接可用） */
    void processPlana (float* const* channelData, int frames)
    {
        if (handle < 0 || channelData == nullptr || frames <= 0) return;

        for (int off = 0; off < frames; off += block)
        {
            const int n = (frames - off < block) ? (frames - off) : block;
            for (int i = 0; i < n; ++i)
                for (int c = 0; c < channels; ++c)
                    scratch[i * channels + c] = channelData[c][off + i];

            aav_process_interleaved (handle, scratch, n);

            for (int i = 0; i < n; ++i)
                for (int c = 0; c < channels; ++c)
                    channelData[c][off + i] = scratch[i * channels + c];
        }
    }

    float getLatencyInSamples() const { return handle >= 0 ? aav_latency (handle) : 0.0f; }

    /** 该实例是否发生过处理链发散（正常应为 0） */
    int getDivergedCount() const { return (handle >= 0 && aav_diverged (handle) == 1) ? 1 : 0; }

private:
    int handle = -1;
    int channels = 2;
    int block = 512;
    float* scratch = nullptr;
    float parameters[5] = { 0.25f, 0.35f, 0.25f, 1.0f, 0.0f };
};
