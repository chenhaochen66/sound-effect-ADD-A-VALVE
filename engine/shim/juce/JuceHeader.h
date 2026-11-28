// ============================================================================
//  JuceHeader.h — 真 JUCE 8.0.8 子集（构建垫片的最终形态）
// ----------------------------------------------------------------------------
//  作用：让 ADD A VALVE 的核心源码（ValveProcessor.cpp / Metering.cpp）
//        **一行不改**地编译到 WebAssembly。
//
//  边界（见 AGENTS.md §3）：
//    L0  upstream/                     逐字节不改
//    L1  third_party/juce-8.0.8/**     逐字节不改（本文件只做 include）
//    L2  platform/juce_platform.h      只提供容器/声明，不含任何 DSP 算法
//    本文件 = L1 + L2 的接线，**零自写 DSP**：
//      * Oversampling / IIR / FIR / DelayLine / SmoothedValue / FilterDesign
//        全部来自 JUCE 原文，不再是自写等价实现。
//      * 上游用到的 juce::AbstractFifo、juce::AudioBuffer 等容器由 L2 提供。
//
//  实现体（各模块 .cpp）在本目录 JuceDspImpl.cpp 里按模块顺序拼接。
// ============================================================================
#pragma once

#include "../../platform/juce_platform.h"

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
