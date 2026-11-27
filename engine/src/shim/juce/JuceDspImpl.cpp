// ============================================================================
//  JuceDspImpl.cpp — JUCE 8.0.8 DSP 模块实现体的单编译单元拼接
// ----------------------------------------------------------------------------
//  JUCE 的模块 .cpp **不含 include**（模块化约定），必须按模块顺序拼进同一个
//  TU；否则 util::snapToZero / Matrix / Polynomial 等未声明。
//  这里的 .cpp 全部是 third_party/juce-8.0.8 逐字节原文，本文件只负责 include。
// ============================================================================
#include "JuceHeader.h"

#include "maths/juce_Matrix.cpp"
#include "maths/juce_SpecialFunctions.cpp"
#include "frequency/juce_Windowing.cpp"
#include "processors/juce_FIRFilter.cpp"
#include "processors/juce_IIRFilter.cpp"
#include "processors/juce_DelayLine.cpp"
#include "filter_design/juce_FilterDesign.cpp"
#include "processors/juce_Oversampling.cpp"
