// ============================================================================
//  lib/addavalve_wav.cpp — WAV 容器封装 / 解析（L2b · 本库自写）
// ----------------------------------------------------------------------------
//  为什么在库里：24-bit PCM 封装会**限幅 + 取整**（改变采样值），属于音频处理；
//  解析则要处理任意 chunk 顺序与 WAVE_FORMAT_EXTENSIBLE。放在应用里就等于每个宿主
//  各写一遍，导出的字节必然各不相同。放这里以后，浏览器 / Node / 未来原生产物
//  输出的是同一串字节。
//
//  字节级兼容：编码结果与上游桌面版 / 本页原 JS 编码器**逐字节一致**
//  （test/test-wav.mjs 用保留的 JS 参考编码器对拍全部字节）。
//    · 24-bit : s 先钳到 [-1,1]，q = round(s * 8388607)，写 int32 低 3 字节；
//               round 用的是 JS Math.round 语义（floor(x+0.5)），不是 lround。
//    · float32: 直写 IEEE754，不限幅（与 JS 行为一致）。
//
//  支持的解析格式：PCM 8/16/24/32、IEEE float 32/64、WAVE_FORMAT_EXTENSIBLE
//  （取 subFormat GUID 前两字节判断真实格式）。不认识的格式返回 AAV_INVALID_PARAMS。
//
//  数据流：
//    编码 —— 调用方先把声道数据写进编辑工作区（lib/addavalve_edit.cpp），
//             本模块从这里读，输出写进自己的字节 arena。
//    解码 —— 调用方把文件字节写进字节 arena，本模块解析后写进编辑工作区。
// ============================================================================
#include "aav_common.h"
#include "aav_workspace.h"

#include <cmath>
#include <cstring>
#include <vector>

namespace
{
using namespace aav;

// 输出/输入字节 arena
std::vector<unsigned char> gBytes;
int gBytesLen = 0;          // 最近一次编码产生的字节数
int gWavError = AAV_OK;
int gWavChannels = 0;       // 最近一次解码得到的声道数
int gWavSampleRate = 0;
int gWavBits = 0;
int gWavTag = 0;            // 1 = PCM, 3 = IEEE float

inline void setErr (int code) noexcept { gWavError = code; }

inline void putU16 (std::vector<unsigned char>& b, size_t off, unsigned v)
{
    b[off] = static_cast<unsigned char> (v & 0xff);
    b[off + 1] = static_cast<unsigned char> ((v >> 8) & 0xff);
}

inline void putU32 (std::vector<unsigned char>& b, size_t off, unsigned v)
{
    b[off] = static_cast<unsigned char> (v & 0xff);
    b[off + 1] = static_cast<unsigned char> ((v >> 8) & 0xff);
    b[off + 2] = static_cast<unsigned char> ((v >> 16) & 0xff);
    b[off + 3] = static_cast<unsigned char> ((v >> 24) & 0xff);
}

inline void putStr (std::vector<unsigned char>& b, size_t off, const char* s, size_t n)
{
    for (size_t i = 0; i < n; ++i) b[off + i] = static_cast<unsigned char> (s[i]);
}

inline unsigned rdU16 (const unsigned char* p)
{
    return static_cast<unsigned> (p[0]) | (static_cast<unsigned> (p[1]) << 8);
}

inline unsigned rdU32 (const unsigned char* p)
{
    return static_cast<unsigned> (p[0]) | (static_cast<unsigned> (p[1]) << 8)
         | (static_cast<unsigned> (p[2]) << 16) | (static_cast<unsigned> (p[3]) << 24);
}

/** JS Math.round 语义：floor(x + 0.5)（对 -0.5 得 0，而不是 lround 的 -1） */
inline int jsRound (double x) noexcept
{
    return static_cast<int> (std::floor (x + 0.5));
}

} // namespace

extern "C"
{

// ---------------------------------------------------------------------------
//  字节 arena
// ---------------------------------------------------------------------------

__attribute__((export_name("aav_bytes_ptr")))
unsigned char* aav_bytes_ptr()
{
    return gBytes.empty() ? nullptr : gBytes.data();
}

__attribute__((export_name("aav_bytes_capacity")))
int aav_bytes_capacity()
{
    return static_cast<int> (gBytes.size());
}

/** 最近一次编码产生的字节数（供 JS 决定读多少） */
__attribute__((export_name("aav_bytes_len")))
int aav_bytes_len()
{
    return gBytesLen;
}

/** 让 arena 至少容纳 n 字节（解码前由 JS 调用并写入文件字节） */
__attribute__((export_name("aav_bytes_reserve")))
int aav_bytes_reserve (int n)
{
    if (n <= 0)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }
    if (static_cast<int> (gBytes.size()) < n)
        gBytes.resize (static_cast<size_t> (n), 0);
    setErr (AAV_OK);
    return static_cast<int> (gBytes.size());
}

__attribute__((export_name("aav_wav_last_error")))
int aav_wav_last_error()
{
    return gWavError;
}

// ---------------------------------------------------------------------------
//  编码
// ---------------------------------------------------------------------------

/**
 * 把编辑工作区里的 channels × frames 封成 WAV，写进字节 arena。
 * @param format 0 = PCM16, 1 = PCM24, 2 = PCM32, 3 = IEEE float32
 * @return 字节数；0 = 失败
 */
__attribute__((export_name("aav_wav_encode")))
int aav_wav_encode (int channels, int frames, int sampleRate, int format)
{
    if (channels < 1 || channels > kEditChannels || frames <= 0 || sampleRate <= 0)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }
    if (workspaceCapacity() < frames || workspaceChannelCount() < channels)
    {
        setErr (AAV_NO_BUFFER);
        return 0;
    }

    const bool isFloat = (format == 3);
    const bool is16 = (format == 0);
    const bool is24 = (format == 1);
    const bool is32 = (format == 2);
    if (! isFloat && ! is16 && ! is24 && ! is32)
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int bytesPerSample = is16 ? 2 : is24 ? 3 : 4;
    const size_t dataBytes = static_cast<size_t> (frames) * static_cast<size_t> (channels)
                           * static_cast<size_t> (bytesPerSample);
    const size_t total = 44 + dataBytes;

    gBytes.assign (total, 0);

    putStr (gBytes, 0, "RIFF", 4);
    putU32 (gBytes, 4, static_cast<unsigned> (36 + dataBytes));
    putStr (gBytes, 8, "WAVE", 4);
    putStr (gBytes, 12, "fmt ", 4);
    putU32 (gBytes, 16, 16);
    putU16 (gBytes, 20, isFloat ? 3u : 1u);
    putU16 (gBytes, 22, static_cast<unsigned> (channels));
    putU32 (gBytes, 24, static_cast<unsigned> (sampleRate));
    putU32 (gBytes, 28, static_cast<unsigned> (sampleRate * channels * bytesPerSample));
    putU16 (gBytes, 32, static_cast<unsigned> (channels * bytesPerSample));
    putU16 (gBytes, 34, static_cast<unsigned> (bytesPerSample * 8));
    putStr (gBytes, 36, "data", 4);
    putU32 (gBytes, 40, static_cast<unsigned> (dataBytes));

    size_t o = 44;
    for (int i = 0; i < frames; ++i)
    {
        for (int c = 0; c < channels; ++c)
        {
            const float* row = workspaceChannelData (c);
            float x = row[i];
            if (isFloat)
            {
                unsigned u;
                std::memcpy (&u, &x, 4);
                putU32 (gBytes, o, u);
                o += 4;
            }
            else
            {
                const float clamped = x < -1.0f ? -1.0f : (x > 1.0f ? 1.0f : x);
                if (is16)
                {
                    const int q = jsRound (static_cast<double> (clamped) * 32767.0);
                    putU16 (gBytes, o, static_cast<unsigned> (static_cast<unsigned short> (q)));
                    o += 2;
                }
                else if (is24)
                {
                    const int q = jsRound (static_cast<double> (clamped) * 8388607.0);
                    const unsigned u = static_cast<unsigned> (static_cast<int> (q));
                    gBytes[o] = static_cast<unsigned char> (u & 0xff);
                    gBytes[o + 1] = static_cast<unsigned char> ((u >> 8) & 0xff);
                    gBytes[o + 2] = static_cast<unsigned char> ((u >> 16) & 0xff);
                    o += 3;
                }
                else
                {
                    const int q = jsRound (static_cast<double> (clamped) * 2147483647.0);
                    putU32 (gBytes, o, static_cast<unsigned> (static_cast<int> (q)));
                    o += 4;
                }
            }
        }
    }

    gBytesLen = static_cast<int> (total);
    setErr (AAV_OK);
    return gBytesLen;
}

// ---------------------------------------------------------------------------
//  解析
// ---------------------------------------------------------------------------

namespace
{
struct WavHeader
{
    int tag = 0, channels = 0, sampleRate = 0, bits = 0, blockAlign = 0;
    size_t dataOff = 0, dataSize = 0, frames = 0;
};

/** 逐 chunk 扫描（不假设顺序）；成功返回 true */
bool parseHeader (const unsigned char* p, int byteLen, WavHeader& h)
{
    if (byteLen < 12 || std::memcmp (p, "RIFF", 4) != 0 || std::memcmp (p + 8, "WAVE", 4) != 0)
        return false;

    bool haveFmt = false, haveData = false;
    size_t pos = 12;

    while (pos + 8 <= static_cast<size_t> (byteLen))
    {
        const unsigned char* id = p + pos;
        const unsigned size = rdU32 (p + pos + 4);
        const size_t body = pos + 8;

        if (body + size > static_cast<size_t> (byteLen))
        {
            if (std::memcmp (id, "data", 4) == 0)     // 截断的 data：能读多少读多少
            {
                h.dataOff = body;
                h.dataSize = static_cast<size_t> (byteLen) - body;
                haveData = true;
            }
            break;
        }

        if (std::memcmp (id, "fmt ", 4) == 0 && size >= 16)
        {
            h.tag = static_cast<int> (rdU16 (p + body));
            h.channels = static_cast<int> (rdU16 (p + body + 2));
            h.sampleRate = static_cast<int> (rdU32 (p + body + 4));
            h.blockAlign = static_cast<int> (rdU16 (p + body + 12));
            h.bits = static_cast<int> (rdU16 (p + body + 14));
            if (h.tag == 0xFFFE && size >= 40)
                h.tag = static_cast<int> (rdU16 (p + body + 24));   // subFormat GUID 前两字节
            haveFmt = true;
        }
        else if (std::memcmp (id, "data", 4) == 0)
        {
            h.dataOff = body;
            h.dataSize = size;
            haveData = true;
        }

        pos = body + size + (size & 1u);   // chunk 对齐到偶数
    }

    if (! haveFmt || ! haveData) return false;
    if (h.channels < 1 || h.channels > kEditChannels) return false;
    if (h.sampleRate <= 0 || h.bits <= 0) return false;
    if (h.tag != 1 && h.tag != 3) return false;

    const int bytesPerSample = h.bits / 8;
    if (bytesPerSample <= 0) return false;
    if (h.blockAlign <= 0) h.blockAlign = h.channels * bytesPerSample;

    h.frames = h.dataSize / static_cast<size_t> (h.blockAlign);
    return h.frames > 0;
}
} // namespace

/** 只解析头部，返回帧数（用于先 reserve 工作区），不碰工作区 */
__attribute__((export_name("aav_wav_probe")))
int aav_wav_probe (int byteLen)
{
    if (byteLen <= 0 || byteLen > static_cast<int> (gBytes.size()))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    WavHeader h;
    if (! parseHeader (gBytes.data(), byteLen, h))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    gWavChannels = h.channels;
    gWavSampleRate = h.sampleRate;
    gWavBits = h.bits;
    gWavTag = h.tag;
    setErr (AAV_OK);
    return static_cast<int> (h.frames);
}

/** 解析 arena 里的 WAV，把采样写进编辑工作区；返回帧数，0 = 失败 */
__attribute__((export_name("aav_wav_decode")))
int aav_wav_decode (int byteLen)
{
    if (byteLen <= 0 || byteLen > static_cast<int> (gBytes.size()))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    WavHeader h;
    if (! parseHeader (gBytes.data(), byteLen, h))
    {
        setErr (AAV_INVALID_PARAMS);
        return 0;
    }

    const int bytesPerSample = h.bits / 8;

    // 需要调用方先 reserve 工作区；这里只做容量校验，不替它分配
    if (workspaceCapacity() < static_cast<int> (h.frames)
        || workspaceChannelCount() < h.channels)
    {
        setErr (AAV_BLOCK_TOO_LARGE);
        return 0;
    }

    const unsigned char* p = gBytes.data();
    for (int c = 0; c < h.channels; ++c)
    {
        float* dst = workspaceChannelData (c);
        const unsigned char* src = p + h.dataOff + static_cast<size_t> (c) * bytesPerSample;
        const int stride = h.blockAlign;

        for (size_t i = 0; i < h.frames; ++i, src += stride)
        {
            float v = 0.0f;
            if (h.tag == 3)
            {
                if (h.bits == 32)
                {
                    unsigned u = rdU32 (src);
                    std::memcpy (&v, &u, 4);
                }
                else if (h.bits == 64)
                {
                    const unsigned lo = rdU32 (src);
                    const unsigned hi = rdU32 (src + 4);
                    const unsigned long long u = (static_cast<unsigned long long> (hi) << 32)
                                               | static_cast<unsigned long long> (lo);
                    double d;
                    std::memcpy (&d, &u, 8);
                    v = static_cast<float> (d);
                }
                else
                {
                    setErr (AAV_INVALID_PARAMS);
                    return 0;
                }
            }
            else
            {
                if (h.bits == 8)
                {
                    v = (static_cast<float> (src[0]) - 128.0f) / 128.0f;    // 8-bit PCM 无符号
                }
                else if (h.bits == 16)
                {
                    const int s = static_cast<short> (static_cast<unsigned short> (rdU16 (src)));
                    v = static_cast<float> (s) / 32768.0f;
                }
                else if (h.bits == 24)
                {
                    int s = static_cast<int> (src[0])
                          | (static_cast<int> (src[1]) << 8)
                          | (static_cast<int> (src[2]) << 16);
                    if (s & 0x800000) s |= ~0xffffff;    // 符号扩展
                    v = static_cast<float> (s) / 8388608.0f;
                }
                else if (h.bits == 32)
                {
                    const int s = static_cast<int> (rdU32 (src));
                    v = static_cast<float> (static_cast<double> (s) / 2147483648.0);
                }
                else
                {
                    setErr (AAV_INVALID_PARAMS);
                    return 0;
                }
            }
            dst[i] = v;
        }
    }

    gWavChannels = h.channels;
    gWavSampleRate = h.sampleRate;
    gWavBits = h.bits;
    gWavTag = h.tag;
    setErr (AAV_OK);
    return static_cast<int> (h.frames);
}

__attribute__((export_name("aav_wav_channels")))
int aav_wav_channels() { return gWavChannels; }

__attribute__((export_name("aav_wav_sample_rate")))
int aav_wav_sample_rate() { return gWavSampleRate; }

__attribute__((export_name("aav_wav_bits")))
int aav_wav_bits() { return gWavBits; }

/** 1 = PCM, 3 = IEEE float */
__attribute__((export_name("aav_wav_tag")))
int aav_wav_tag() { return gWavTag; }

} // extern "C"
