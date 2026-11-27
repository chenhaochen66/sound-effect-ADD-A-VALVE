// ============================================================================
//  lib/addavalve_edit.cpp — 编辑运算（L2b · 本库自写，非音色处理）
// ----------------------------------------------------------------------------
//  为什么在 C++ 而不是 JS：
//    「凡是关于音频处理的都要做成单独的库」。裁剪/删除/淡变/增益/峰值都会改变
//    采样值，放在应用层就等于每个宿主各写一遍、行为必然漂移。放在这里以后，
//    浏览器、Node、以及将来的原生产物拿到的是同一份实现。
//
//  语义以调用方（上游 AudioDocument 的编辑行为）为准，逐条对齐：
//    · fade  : position = i / (count-1)，首样本 0、末样本 1；fadeOut 用 1-position
//    · gain  : g = 10^(db/20)；|db| ≤ 96 且 db ≠ 0
//    · peak  : max|x| over [start,end)
//    · trim  : 保留 [start,end)，其余丢弃
//    · remove: 抹掉 [start,end)，尾部左移
//    浮点运算一律「double 计算 → float32 存储」，与 JS 的 Float32Array 行为一致。
//
//  工作区是**全局单例**：编辑是离线操作（不参与实时音频线程），
//  因此不做实例池；同一时刻只允许一个编辑操作，调用方不要并发。
// ============================================================================
#include "aav_common.h"
#include "aav_workspace.h"

#include <cmath>
#include <cstring>
#include <vector>

namespace
{
using namespace aav;

struct EditWorkspace
{
    std::vector<std::vector<float>> rows;   // rows[ch]，每个长度 = capacity
    int capacity = 0;
};

EditWorkspace gEdit;
int gEditError = AAV_OK;

inline void setErr (int code) noexcept { gEditError = code; }

/** 区间合法性：通道数、帧数不超容量、0 ≤ start < end ≤ frames */
inline bool validRange (int channels, int frames, int start, int end) noexcept
{
    if (channels < 1 || channels > kEditChannels) return false;
    if (frames <= 0 || frames > gEdit.capacity) return false;
    if (start < 0 || end > frames || end <= start) return false;
    if (static_cast<int> (gEdit.rows.size()) < channels) return false;
    return true;
}

} // namespace

// ---- 给 lib/addavalve_wav.cpp 用的只读访问器 ------------------------------
namespace aav
{
float* workspaceChannelData (int channel)
{
    if (channel < 0 || static_cast<size_t> (channel) >= gEdit.rows.size())
        return nullptr;
    return gEdit.rows[static_cast<size_t> (channel)].data();
}

int workspaceChannelCount()
{
    return static_cast<int> (gEdit.rows.size());
}

int workspaceCapacity()
{
    return gEdit.capacity;
}
} // namespace aav

extern "C"
{

// ---------------------------------------------------------------------------
//  工作区
// ---------------------------------------------------------------------------

/** 预留 channels × frames 的工作区（只增不减），返回可容纳帧数，0 = 失败 */
__attribute__((export_name("aav_edit_reserve")))
int aav_edit_reserve (int channels, int frames)
{
    if (channels < 1 || channels > kEditChannels || frames <= 0)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int cap = frames > gEdit.capacity ? frames : gEdit.capacity;
    if (static_cast<int> (gEdit.rows.size()) < channels)
        gEdit.rows.resize (static_cast<size_t> (channels));

    // 逐行补齐容量：新增的行（rows.resize 带进来的空行）也必须分配，
    // 否则 data() 返回 nullptr。resize 到相同长度是 no-op，不用额外判断容量是否增长。
    for (auto& row : gEdit.rows)
        if (static_cast<int> (row.size()) != cap)
            row.resize (static_cast<size_t> (cap), 0.0f);
    gEdit.capacity = cap;

    setErr (AAV_OK);
    return gEdit.capacity;
}

/** 第 channel 声道在工作区里的起始指针（JS 直接读写 wasm 内存） */
__attribute__((export_name("aav_edit_ptr")))
float* aav_edit_ptr (int channel)
{
    if (channel < 0 || static_cast<size_t> (channel) >= gEdit.rows.size())
    {
        setErr (AAV_NO_INSTANCE);
        return nullptr;
    }
    setErr (AAV_OK);
    return gEdit.rows[static_cast<size_t> (channel)].data();
}

__attribute__((export_name("aav_edit_capacity")))
int aav_edit_capacity()
{
    return gEdit.capacity;
}

__attribute__((export_name("aav_edit_last_error")))
int aav_edit_last_error()
{
    return gEditError;
}

// ---------------------------------------------------------------------------
//  运算（原地，作用于 [start, end)）
// ---------------------------------------------------------------------------

/** 淡入/淡出；fadeIn ≠ 0 为淡入 */
__attribute__((export_name("aav_edit_fade")))
int aav_edit_fade (int channels, int frames, int start, int end, int fadeIn)
{
    if (! validRange (channels, frames, start, end))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int count = end - start;
    if (count < 2)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const double denom = static_cast<double> (count - 1);
    for (int c = 0; c < channels; ++c)
    {
        float* row = gEdit.rows[static_cast<size_t> (c)].data();
        for (int i = 0; i < count; ++i)
        {
            const double position = static_cast<double> (i) / denom;
            const double m = fadeIn ? position : 1.0 - position;
            row[start + i] = static_cast<float> (static_cast<double> (row[start + i]) * m);
        }
    }

    setErr (AAV_OK);
    return 1;
}

/** 增益（dB）：|db| ≤ 96 且 db ≠ 0 */
__attribute__((export_name("aav_edit_gain_db")))
int aav_edit_gain_db (int channels, int frames, int start, int end, double db)
{
    if (! validRange (channels, frames, start, end))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }
    if (! std::isfinite (db) || std::fabs (db) > 96.0 || db == 0.0)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const double g = std::pow (10.0, db / 20.0);
    for (int c = 0; c < channels; ++c)
    {
        float* row = gEdit.rows[static_cast<size_t> (c)].data();
        for (int i = start; i < end; ++i)
            row[i] = static_cast<float> (static_cast<double> (row[i]) * g);
    }

    setErr (AAV_OK);
    return 1;
}

/** 峰值 max|x| over [start,end)；失败返回 -1 */
__attribute__((export_name("aav_edit_peak")))
float aav_edit_peak (int channels, int frames, int start, int end)
{
    if (! validRange (channels, frames, start, end))
    {
        setErr (AAV_INVALID_PARAMS);
        return -1.0f;
    }

    float p = 0.0f;
    for (int c = 0; c < channels; ++c)
    {
        const float* row = gEdit.rows[static_cast<size_t> (c)].data();
        for (int i = start; i < end; ++i)
        {
            const float v = std::fabs (row[i]);
            if (v > p) p = v;
        }
    }

    setErr (AAV_OK);
    return p;
}

/** 裁剪到 [start,end)，返回新帧数；结果就在工作区 [0, newFrames) */
__attribute__((export_name("aav_edit_trim")))
int aav_edit_trim (int channels, int frames, int start, int end)
{
    if (! validRange (channels, frames, start, end))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int n = end - start;
    for (int c = 0; c < channels; ++c)
    {
        float* row = gEdit.rows[static_cast<size_t> (c)].data();
        if (start != 0)
            std::memmove (row, row + start, sizeof (float) * static_cast<size_t> (n));
    }

    setErr (AAV_OK);
    return n;
}

/** 删除 [start,end)，返回新帧数；结果就在工作区 [0, newFrames) */
__attribute__((export_name("aav_edit_remove")))
int aav_edit_remove (int channels, int frames, int start, int end)
{
    if (! validRange (channels, frames, start, end))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int tail = frames - end;
    for (int c = 0; c < channels; ++c)
    {
        float* row = gEdit.rows[static_cast<size_t> (c)].data();
        if (tail > 0)
            std::memmove (row + start, row + end, sizeof (float) * static_cast<size_t> (tail));
    }

    setErr (AAV_OK);
    return frames - (end - start);
}

} // extern "C"
