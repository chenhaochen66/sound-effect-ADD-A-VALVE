// ============================================================================
//  build/probe-juce-wasm.cpp
//  探针：验证「真 JUCE 8.0.8 DSP 直接编进 wasm32-wasi」可行，
//  并覆盖上游 ValveProcessor / Metering 真正用到的每一个符号。
//  只编译不链接：zig c++ ... -c build/probe-juce-wasm.cpp
// ============================================================================
#include "juce_platform.h"
#include "juce_SmoothedValue.h"
#include "containers/juce_AudioBlock.h"
#include "processors/juce_ProcessContext.h"
#include "processors/juce_FIRFilter.h"
#include "processors/juce_IIRFilter.h"
#include "processors/juce_IIRFilter_Impl.h"
#include "processors/juce_DelayLine.h"
#include "maths/juce_SpecialFunctions.h"
#include "maths/juce_Matrix.h"
#include "maths/juce_Polynomial.h"
#include "maths/juce_LookupTable.h"
#include "frequency/juce_Windowing.h"
#include "filter_design/juce_FilterDesign.h"
#include "processors/juce_Oversampling.h"

#include <memory>
#include <array>

// ---- 与 ValveProcessor.h 完全一致的成员类型 ----
struct ProbeValve
{
    std::unique_ptr<juce::dsp::Oversampling<float>> oversampling;
    std::array<juce::dsp::IIR::Filter<float>, 2> dcFilters;
    juce::dsp::DelayLine<float> dryDelay;
    juce::AudioBuffer<float> dryStorage;
    juce::SmoothedValue<float> driveGain, characterAmount, warmthAmount, mixAmount, outputGain;
};

// ---- 与 ValveProcessor::prepare/process 完全一致的调用序列 ----
float probeLatency (ProbeValve& v)
{
    return v.oversampling != nullptr ? v.oversampling->getLatencyInSamples() : 0.0f;
}

void probePrepare (ProbeValve& v, double sampleRate, int samplesPerBlock, int channelCount)
{
    v.oversampling = std::make_unique<juce::dsp::Oversampling<float>>(
        static_cast<size_t> (channelCount), 2,
        juce::dsp::Oversampling<float>::filterHalfBandFIREquiripple, true);
    v.oversampling->initProcessing (static_cast<size_t> (samplesPerBlock));

    const auto oversampledRate = sampleRate * 4.0;
    const juce::dsp::ProcessSpec oversampledSpec {
        oversampledRate,
        static_cast<juce::uint32> (samplesPerBlock * 4),
        static_cast<juce::uint32> (channelCount)
    };
    const auto dcCoefficients = juce::dsp::IIR::Coefficients<float>::makeHighPass (oversampledRate, 5.0f, 0.7071f);
    for (auto& filter : v.dcFilters)
    {
        filter.prepare (oversampledSpec);
        filter.coefficients = dcCoefficients;
    }

    v.dryStorage.setSize (channelCount, samplesPerBlock);
    v.dryDelay.setMaximumDelayInSamples (juce::jmax (1, static_cast<int> (std::ceil (probeLatency (v))) + 4));
    v.dryDelay.prepare ({ sampleRate,
                          static_cast<juce::uint32> (samplesPerBlock),
                          static_cast<juce::uint32> (channelCount) });
    v.dryDelay.setDelay (probeLatency (v));

    v.driveGain.reset (sampleRate, 0.020);
    v.characterAmount.reset (oversampledRate, 0.020);
    v.warmthAmount.reset (sampleRate, 0.020);
    v.mixAmount.reset (sampleRate, 0.020);
    v.outputGain.reset (sampleRate, 0.020);
}

float probeLatency (ProbeValve& v);

void probeProcess (ProbeValve& v, juce::AudioBuffer<float>& buffer, int channelCount)
{
    const auto numSamples = buffer.getNumSamples();
    juce::AudioBuffer<float> dry (v.dryStorage.getArrayOfWritePointers(), channelCount, numSamples);
    for (int ch = 0; ch < channelCount; ++ch)
        dry.copyFrom (ch, 0, buffer, ch, 0, numSamples);

    for (int sample = 0; sample < numSamples; ++sample)
    {
        const auto gain = v.driveGain.getNextValue();
        for (int ch = 0; ch < channelCount; ++ch)
            buffer.getWritePointer (ch)[sample] *= gain;
    }

    juce::dsp::AudioBlock<float> block (buffer);
    juce::dsp::AudioBlock<float> oversampledBlock = v.oversampling->processSamplesUp (block);
    for (size_t sample = 0; sample < oversampledBlock.getNumSamples(); ++sample)
    {
        const auto character = v.characterAmount.getNextValue();
        for (size_t ch = 0; ch < oversampledBlock.getNumChannels(); ++ch)
        {
            auto* s = oversampledBlock.getChannelPointer (ch);
            s[sample] = s[sample] * (1.0f - character);
        }
    }

    for (size_t ch = 0; ch < oversampledBlock.getNumChannels(); ++ch)
    {
        auto channelBlock = oversampledBlock.getSingleChannelBlock (ch);
        juce::dsp::ProcessContextReplacing<float> context (channelBlock);
        v.dcFilters[ch].process (context);
    }
    v.oversampling->processSamplesDown (block);

    for (int sample = 0; sample < numSamples; ++sample)
    {
        const auto warmth = v.warmthAmount.getNextValue();
        const auto cutoff = 18000.0f - 12500.0f * warmth;
        const auto alpha = 1.0f - std::exp (-juce::MathConstants<float>::twoPi * cutoff
                                            / static_cast<float> (48000.0));
        const auto mix = v.mixAmount.getNextValue();
        const auto gain = v.outputGain.getNextValue();
        for (int ch = 0; ch < channelCount; ++ch)
        {
            auto* samples = buffer.getWritePointer (ch);
            const auto original = dry.getSample (ch, sample);
            v.dryDelay.pushSample (ch, original);
            const auto delayedDry = v.dryDelay.popSample (ch);
            samples[sample] = gain * (delayedDry + mix * (samples[sample] - delayedDry));
        }
    }
}

void probeReset (ProbeValve& v)
{
    v.oversampling->reset();
    for (auto& f : v.dcFilters) f.reset();
    v.dryDelay.reset();
    v.driveGain.setCurrentAndTargetValue (v.driveGain.getTargetValue());
}

int probeEntry()
{
    ProbeValve v;
    probePrepare (v, 48000.0, 512, 2);
    juce::AudioBuffer<float> buf (2, 128);
    probeProcess (v, buf, 2);
    probeReset (v);
    return static_cast<int> (probeLatency (v));
}
