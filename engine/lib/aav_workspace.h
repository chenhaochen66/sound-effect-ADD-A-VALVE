// ============================================================================
//  lib/aav_workspace.h — 编辑工作区的跨模块访问口（lib/ 内部用）
// ----------------------------------------------------------------------------
//  addavalve_edit.cpp 拥有工作区，addavalve_wav.cpp 需要读它来做封装。
//  为此只暴露「读指针 / 声道数 / 容量」三个访问器，不暴露可变结构，
//  避免两个模块各自缓存指针后在扩容时踩空。
// ============================================================================
#pragma once

namespace aav
{
/** 第 channel 声道的工作区起始指针；未 reserve 或越界返回 nullptr */
float* workspaceChannelData (int channel);

/** 工作区当前声道数 */
int workspaceChannelCount();

/** 工作区当前可容纳帧数 */
int workspaceCapacity();
} // namespace aav
