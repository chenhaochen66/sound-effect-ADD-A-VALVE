/* ==========================================================================
 *  include/addavalve.h — ADD A VALVE ENGINE 的 C ABI（供非 JS 宿主使用）
 * --------------------------------------------------------------------------
 *  这份头文件描述的是 **wasm 导出与原生动态库同一套** C 接口。
 *  正负实现都在源码里：
 *    L0  upstream/      上游音色处理（AGPL-3.0，逐字节不改）
 *    L1  third_party/   JUCE 8.0.8（AGPLv3，逐字节不改）
 *    L2  platform/      容器/声明
 *    L2b lib/           编辑（裁剪/删除/淡变/增益/峰值）与 WAV 编解码
 *    L3  wasm/          C ABI 桥接
 *
 *  构建：
 *    node build/build.mjs           → dist/addavalve.wasm
 *    node build/build-native.mjs    → dist/native/addavalve.dll + native-test.exe
 *
 *  约定
 *  ----
 *  · 每个「无返回值」的调用都可能静默失败，失败后由 aav_last_error() /
 *    aav_edit_last_error() / aav_wav_last_error() 给出数值错误码（见 AAV_* 枚举）。
 *  · 采样一律 float32；多声道上限 2。
 *  · 编辑与 WAV 共用一块「全局单例工作区」（离线操作，不参与实时音频线程），
 *    调用方不要并发。
 *  · 延迟是**分数**样本（24 kHz 下为 59.5），宿主必须用这个值补偿干路，
 *    否则干湿并联会错相。
 *
 *  许可：AGPL-3.0-or-later（详见仓库 LICENSE / NOTICE）。
 * ========================================================================== */
#ifndef ADD_A_VALVE_H
#define ADD_A_VALVE_H

#ifdef __cplusplus
extern "C" {
#endif

/* ---- 版本 ---------------------------------------------------------------- */
#define AAV_VERSION_MAJOR 1
#define AAV_VERSION_MINOR 0
#define AAV_VERSION_PATCH 0
#define AAV_ABI_VERSION   5

/* ---- 错误码 -------------------------------------------------------------- */
enum AAVError
{
    AAV_OK              = 0,
    AAV_INVALID_PARAMS  = 1,
    AAV_NO_INSTANCE     = 2,
    AAV_MAX_INSTANCES   = 3,
    AAV_BLOCK_TOO_LARGE = 4,
    AAV_NO_BUFFER       = 5,
    AAV_NOT_READY       = 6
};

/* ---- 容量 ---------------------------------------------------------------- */
/* 注意：容量宏用 LIMIT/MAX_CHANNELS，别和错误码 AAV_MAX_INSTANCES 撞名——
   宏会把枚举名整体替换掉，导致 `last_error() == AAV_MAX_INSTANCES` 永远不成立。 */
#define AAV_INSTANCE_LIMIT 8
#define AAV_MAX_CHANNELS   2

/* ---- 版本探针 ------------------------------------------------------------ */
int  aav_version_major(void);
int  aav_version_minor(void);
int  aav_version_patch(void);
int  aav_abi_version(void);

/* ---- 实时处理实例 -------------------------------------------------------- */
/* 创建实例；成功返回 handle（0..7），失败返回 -1 并写 aav_last_error()。 */
int   aav_create(int channels, double sampleRate, int maxBlockSize);
void  aav_destroy(int handle);
/* 采样率/块大小变化时重建 DSP 链（保留已设参数）；成功返回 1。 */
int   aav_prepare(int handle, double sampleRate, int maxBlockSize);
void  aav_reset(int handle);
/* 处理延迟（样本，分数值）。 */
float aav_latency(int handle);
/* 五档参数：drive/character/warmth/mix ∈ [0,1]，output ∈ [-24,+24] dB。 */
void  aav_set_params(int handle, float drive, float character, float warmth, float mix, float outputDb);
int   aav_max_block(int handle);
/* plana 工作缓冲第 0 声道指针（只用于直接读写，不改变语义）。 */
float* aav_buffer(int handle);
/* 原地处理交织数据；frames 不得超过 maxBlock（否则 BLOCK_TOO_LARGE）。 */
void  aav_process_interleaved(int handle, float* interleaved, int frames);
/* 读最近一次计量：[rmsL, rmsR, peakL, peakR, clipped]（5 个 float）。 */
void  aav_meter(int handle, float* out);
/* 申请/复用 insterleaved 中转缓冲（返回 wasm 内存或堆指针）。 */
float* aav_scratch(int handle, int floats);
/* 计量缓冲指针（5 个 float，等价于 aav_meter 的零拷贝版本）。 */
float* aav_meter_ptr(int handle);

/* ---- 出口前视限幅器（L2b，默认开启）------------------------------------- */
/*  上游的饱和级是不对称的：character > 0 时负半周极限是 -1.658 * 0.82 ≈ -1.36，
    出口没有上限就会硬削波（听感 = 破音）。这一级把峰值压到 ceiling 以下，
    对没超过 ceiling 的素材完全透明。默认 ceiling = -0.3 dBFS、开启。
    延迟固定 1.5 ms（44.1k = 66 样本），已计入 aav_latency()；关闭限幅不改变延迟。 */
int   aav_limiter_enabled(int handle);          /* 1 = 开（默认），0 = 关 */
void  aav_set_limiter(int handle, int enabled, float ceilingDb);  /* ceilingDb ∈ [-24, 0] */
int   aav_limiter_latency(int handle);          /* 限幅器自身贡献的样本数 */
float aav_limiter_reduction(int handle);        /* 最近一块的最大衰减（正数 dB，0 = 没压） */

/* ---- 全局状态 ------------------------------------------------------------ */
/* 该实例自创建以来是否发生过处理链发散（1 = 是；库已自动复位并静音该块） */
int   aav_diverged(int handle);
int   aav_last_error(void);
int   aav_instance_count(void);
int   aav_max_instances(void);

/* ---- 编辑工作区（离线；全局单例）---------------------------------------- */
/* 预留 channels × frames（只增不减），返回可容纳帧数，0 = 失败。 */
int   aav_edit_reserve(int channels, int frames);
/* 第 channel 声道起始指针；未 reserve 或越界返回 NULL。 */
float* aav_edit_ptr(int channel);
int   aav_edit_capacity(void);
int   aav_edit_last_error(void);
/* 淡入/淡出 [start,end)；fadeIn != 0 为淡入。成功返回 1。 */
int   aav_edit_fade(int channels, int frames, int start, int end, int fadeIn);
/* 增益（dB）作用于 [start,end)；|db| ≤ 96 且 db != 0。成功返回 1。 */
int   aav_edit_gain_db(int channels, int frames, int start, int end, double db);
/* 峰值 max|x| over [start,end)；失败返回 -1。 */
float aav_edit_peak(int channels, int frames, int start, int end);
/* 裁剪到 [start,end)，返回新帧数（结果在工作区 [0,newFrames)）。 */
int   aav_edit_trim(int channels, int frames, int start, int end);
/* 删除 [start,end)，返回新帧数（结果在工作区 [0,newFrames)）。 */
int   aav_edit_remove(int channels, int frames, int start, int end);

/* ---- WAV（离线；与编辑共用工作区）--------------------------------------- */
/* 编码格式 id */
#define AAV_WAV_PCM16   0
#define AAV_WAV_PCM24   1
#define AAV_WAV_PCM32   2
#define AAV_WAV_FLOAT32 3

/* 字节 arena（编码输出、解码输入都走这里）。 */
unsigned char* aav_bytes_ptr(void);
int   aav_bytes_capacity(void);
int   aav_bytes_len(void);
/* 让 arena 至少容纳 n 字节（解码前把文件字节写进来）。 */
int   aav_bytes_reserve(int n);
int   aav_wav_last_error(void);
/* 把编辑工作区里的 channels × frames 封成 WAV，返回字节数。 */
int   aav_wav_encode(int channels, int frames, int sampleRate, int format);
/* 只解析头部，返回帧数（不碰工作区；用于先 reserve）。 */
int   aav_wav_probe(int byteLen);
/* 解析 arena 里的 WAV 写进工作区，返回帧数。 */
int   aav_wav_decode(int byteLen);
int   aav_wav_channels(void);
int   aav_wav_sample_rate(void);
int   aav_wav_bits(void);
/* 1 = PCM, 3 = IEEE float */
int   aav_wav_tag(void);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* ADD_A_VALVE_H */

