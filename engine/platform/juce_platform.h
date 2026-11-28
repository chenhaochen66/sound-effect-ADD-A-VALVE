// ============================================================================
//  platform/juce_platform.h  —  JUCE 容器/声明层（L2）
//  允许：基础类型、宏、MathConstants、Array、Complex、引用计数、HeapBlock、
//        AudioBuffer（内存视图）、FloatVectorOperations（批量拷贝/缩放，无滤波）、
//        FIR/IIR 系数容器、最小 String。
//  禁止：任何滤波 / 过采样 / 平滑 / 延迟算法 —— 那些必须来自
//        third_party/juce-8.0.8（逐字节不改）或 upstream/。
//  校验：build/check-boundary.mjs
// ============================================================================
#pragma once
#include <cstddef>
#include <cstdint>
#include <cmath>
#include <complex>
#include <cstring>
#include <memory>
#include <vector>
#include <algorithm>
#include <array>
#include <string>
#include <limits>
#include <functional>
#include <initializer_list>
#include <cstdio>

#define JUCE_USE_SIMD 0   // wasm 没有 SSE/NEON → JUCE 走纯标量路径
#define JUCE_USE_SSE_INTRINSICS 0
#define JUCE_USE_ARM_NEON 0
#define JUCE_DSP_USE_SHARED_FFT 0
#define JUCE_USE_VDSP_FRAMEWORK 0

namespace juce
{
using int8 = std::int8_t;   using uint8 = std::uint8_t;
using int16 = std::int16_t; using uint16 = std::uint16_t;
using int32 = std::int32_t; using uint32 = std::uint32_t;
using int64 = std::int64_t; using uint64 = std::uint64_t;

// ---- 宏 ------------------------------------------------------------------
#define jassert(expression) ((void) 0)
#define jassertfalse ((void) 0)
#define JUCE_LEAK_DETECTOR(x)
#define JUCE_DECLARE_NON_COPYABLE(x) x (const x&) = delete; x& operator= (const x&) = delete;
#define JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(x) JUCE_DECLARE_NON_COPYABLE(x)
#define JUCE_DECLARE_WEAK_REFERENCEABLE(x)
#define JUCE_NODISCARD [[nodiscard]]
#define JUCE_VECTOR_CALLTYPE
#define JUCE_API
#define JUCE_CALLTYPE
#define JUCE_CONSTEXPR constexpr
#define JUCE_BEGIN_IGNORE_WARNINGS_GCC_LIKE(...)
#define JUCE_END_IGNORE_WARNINGS_GCC_LIKE
#define JUCE_BEGIN_IGNORE_WARNINGS_MSVC(...)
#define JUCE_END_IGNORE_WARNINGS_MSVC
#define JUCE_PUBLIC_IN_DLL_BUILD(x) x
#define JUCE_STRINGIFY(x) #x
#define JUCE_STRINGS(x) JUCE_STRINGIFY (x)
#define JUCE_STATIC_ASSERT(cond, msg) static_assert (cond, #msg)

#define forcedinline inline
#define JUCE_FORCEINLINE inline
#define JUCE_ALWAYS_INLINE inline
#define JUCE_STRONGLY_TYPED_ENUM_HELPERS(x)
#define JUCE_DEPRECATED(x)
#define JUCE_DEPRECATED_WITH_BODY(x, y)
#define JUCE_MODAL_LOOPS_PERMITTED 0
#define JUCE_BLOCK_WITH_FORCED_SEMICOLON(...) __VA_ARGS__;
template <typename... Types> constexpr void ignoreUnused (Types&&...) noexcept {}
template <typename Type> constexpr void nullifyIfNeeded (Type&) noexcept {}
// ---- 数学小工具 ----------------------------------------------------------
template <typename Type> constexpr Type jmin (Type a, Type b) { return b < a ? b : a; }
template <typename Type, typename... Args> constexpr Type jmin (Type a, Type b, Args... rest) { return jmin (a, jmin (b, rest...)); }
template <typename Type> constexpr Type jmax (Type a, Type b) { return a < b ? b : a; }
template <typename Type, typename... Args> constexpr Type jmax (Type a, Type b, Args... rest) { return jmax (a, jmax (b, rest...)); }
template <typename Type> constexpr Type jlimit (Type lo, Type hi, Type v) { return v < lo ? lo : (hi < v ? hi : v); }
template <typename Type> constexpr bool isPositiveAndBelow (Type v, Type upper) { return v >= Type() && v < upper; }
template <typename Type, typename Size> constexpr bool isPositiveAndNotGreaterThan (Type v, Size upper) { return v >= Type() && v <= upper; }
template <typename FloatType> inline int roundToInt (FloatType v) { return static_cast<int> (std::lround (v)); }
inline int64 roundToInt64 (double v) { return static_cast<int64> (std::llround (v)); }
inline void zeromem (void* memory, size_t numBytes) { std::memset (memory, 0, numBytes); }
template <typename Type> inline void zeromem (Type& object) { std::memset (static_cast<void*> (&object), 0, sizeof (object)); }
template <typename Type> constexpr Type square (Type x) { return x * x; }
template <typename Type>
constexpr bool approximatelyEqual (Type a, Type b)
{
    return a == b || std::abs (a - b) <= std::numeric_limits<Type>::epsilon()
                                        * std::max ((Type) 1, std::max (std::abs (a), std::abs (b)));
}

template <typename FloatType>
struct MathConstants
{
    static constexpr FloatType pi = static_cast<FloatType> (3.141592653589793238L);
    static constexpr FloatType twoPi = static_cast<FloatType> (6.283185307179586476L);
    static constexpr FloatType halfPi = static_cast<FloatType> (1.570796326794896619L);
    static constexpr FloatType euler = static_cast<FloatType> (2.718281828459045235L);
    static constexpr FloatType sqrt2 = static_cast<FloatType> (1.414213562373095048L);
};



// ---- 文本占位（只服务于 Matrix::toString/operator<<，不在音频路径）------
class String
{
public:
    String() = default;
    String (const char* s) : buf (s ? s : "") {}
    String (const char* s, int maxChars) : buf (std::string (s ? s : "", static_cast<size_t> (std::strlen (s ? s : "")) > static_cast<size_t> (maxChars) ? static_cast<size_t> (maxChars) : std::strlen (s ? s : ""))) {}
    String (const std::string& s) : buf (s) {}
    explicit String (int v) : buf (std::to_string (v)) {}
    explicit String (double v) : buf (std::to_string (v)) {}
    String (double v, int decimals) { char tmp[64]; std::snprintf (tmp, sizeof tmp, "%.*f", decimals, v); buf = tmp; }
    String (float v, int decimals) { char tmp[64]; std::snprintf (tmp, sizeof tmp, "%.*f", decimals, double (v)); buf = tmp; }
    explicit String (float v) : buf (std::to_string (v)) {}
    String paddedRight (int minChars, char pad = 0x20) const
    {
        std::string out = buf;
        while (static_cast<int> (out.size()) < minChars) out += pad;
        return String (out);
    }
    int length() const { return static_cast<int> (buf.size()); }
    const char* toRawUTF8() const { return buf.c_str(); }
    friend String operator+ (const String& a, const String& b) { return String (a.buf + b.buf); }
    friend String operator+ (const String& a, const char* b) { return String (a.buf + (b ? b : "")); }
private:
    std::string buf;
};

class StringArray
{
public:
    StringArray() = default;
    void add (const String& s) { items.push_back (s); }
    void addLines (const String& s) { String cur; for (char ch : std::string (s.toRawUTF8())) { if (ch == '\n') { items.push_back (cur); cur = String(); } else { cur = cur + String (std::string (1, ch).c_str()); } } if (cur.length() > 0) items.push_back (cur); }
    int size() const { return static_cast<int> (items.size()); }
    String operator[] (int i) const { return items[static_cast<size_t> (i)]; }
    String joinIntoString (const String& sep) const { String out; for (size_t i = 0; i < items.size(); ++i) { if (i) out = out + sep; out = out + items[i]; } return out; }
    auto begin() const { return items.begin(); }
    auto end() const { return items.end(); }
private:
    std::vector<String> items;
};

struct MemoryOutputStream
{
    std::string buf;
    MemoryOutputStream& operator<< (const char* s) { buf += (s ? s : ""); return *this; }
    MemoryOutputStream& operator<< (const String& s) { buf += s.toRawUTF8(); return *this; }
    void write (const void*, size_t) {}
    void writeByte (char) {}
    String toString() const { return String (buf); }
};

inline const char* const newLine = "\n";

// ---- Array（容器）--------------------------------------------------------
template <typename ElementType, typename TypeOfCriticalSectionToUse = void>
class Array
{
public:
    Array() = default;
    Array (std::initializer_list<ElementType> items) : storage (items) {}
    Array (const ElementType* items, int count) : storage (items, items + count) {}
    /** 变参构造：juce::dsp::Polynomial 的 `Polynomial (Values... items) : coeffs (items...)` */
    template <typename... Values>
    Array (Values... items) : storage { static_cast<ElementType> (items)... } {}

    void fill (const ElementType& v)                       { std::fill (storage.begin(), storage.end(), v); }

    int size() const noexcept                              { return static_cast<int> (storage.size()); }
    bool isEmpty() const noexcept                          { return storage.empty(); }
    ElementType* getRawDataPointer() noexcept              { return storage.empty() ? nullptr : storage.data(); }
    const ElementType* getRawDataPointer() const noexcept  { return storage.empty() ? nullptr : storage.data(); }
    ElementType& getReference (int i) noexcept             { return storage[static_cast<size_t> (i)]; }
    const ElementType& getReference (int i) const noexcept { return storage[static_cast<size_t> (i)]; }
    ElementType& operator[] (int i) noexcept               { return storage[static_cast<size_t> (i)]; }
    const ElementType& operator[] (int i) const noexcept   { return storage[static_cast<size_t> (i)]; }
    ElementType getUnchecked (int i) const                 { return storage[static_cast<size_t> (i)]; }

    void clear()                                           { storage.clear(); }
    void clearQuick()                                      { storage.clear(); }
    void resize (int n)                                    { storage.resize (static_cast<size_t> (jmax (0, n))); }
    void ensureStorageAllocated (int n)                    { storage.reserve (static_cast<size_t> (jmax (0, n))); }
    void add (const ElementType& v)                        { storage.push_back (v); }
    void add (ElementType&& v)                             { storage.push_back (std::move (v)); }
    void addArray (const Array& other)                     { storage.insert (storage.end(), other.storage.begin(), other.storage.end()); }
    void addArray (const ElementType* items, int count)     { storage.insert (storage.end(), items, items + count); }
    void insert (int index, const ElementType& v)          { storage.insert (storage.begin() + index, v); }
    void remove (int index)                                { storage.erase (storage.begin() + index); }
    void removeRange (int start, int count)                { storage.erase (storage.begin() + start, storage.begin() + start + count); }
    void set (int index, const ElementType& v)             { storage[static_cast<size_t> (index)] = v; }
    void setUnchecked (int index, const ElementType& v)    { storage[static_cast<size_t> (index)] = v; }
    bool contains (const ElementType& v) const             { return std::find (storage.begin(), storage.end(), v) != storage.end(); }

    ElementType* begin() noexcept                          { return getRawDataPointer(); }
    ElementType* end() noexcept                            { return getRawDataPointer() + storage.size(); }
    const ElementType* begin() const noexcept              { return getRawDataPointer(); }
    const ElementType* end() const noexcept                { return getRawDataPointer() + storage.size(); }

private:
    std::vector<ElementType> storage;
};

// ---- Complex（容器，直接别名到 std::complex）------------------------------
template <typename Type>
using Complex = std::complex<Type>;

// ---- Decibels（换算，无 DSP 逻辑）----------------------------------------
// 反规格化数归零（非音频算法，仅浮点卫生）。JUCE 里有两处调用点，
// 分别在 juce::dsp::util 与 juce::dsp::IIR::util 作用域下，这里都提供。
namespace dsp { namespace util {
template <typename T> void snapToZero (T& x) noexcept { if (std::abs (x) < (T) 1.0e-30) x = (T) 0; }
} }
namespace dsp { namespace IIR { namespace util {
template <typename T> void snapToZero (T& x) noexcept { if (std::abs (x) < (T) 1.0e-30) x = (T) 0; }
} } }

// ---- ScopedNoDenormals（浮点状态守卫；上游 ValveProcessor::process 用到）--
struct ScopedNoDenormals
{
    ScopedNoDenormals() noexcept {}
};

struct Decibels
{
    static float decibelsToGain (float dB, float minusInfinitydB = -100.0f)
        { return dB > minusInfinitydB ? std::pow (10.0f, dB * 0.05f) : 0.0f; }
    static double decibelsToGain (double dB, double minusInfinitydB = -100.0)
        { return dB > minusInfinitydB ? std::pow (10.0, dB * 0.05) : 0.0; }
    static float gainToDecibels (float gain, float minusInfinitydB = -100.0f)
        { return gain > 0 ? jmax (minusInfinitydB, std::log10 (gain) * 20.0f) : minusInfinitydB; }    static float gainWithLowerBound (float gain, float lowerLimitDb)
        { return gain > 0 ? jmax (lowerLimitDb, std::log10 (gain) * 20.0f) : lowerLimitDb; }
    static double gainWithLowerBound (double gain, double lowerLimitDb)
        { return gain > 0 ? jmax (lowerLimitDb, std::log10 (gain) * 20.0) : lowerLimitDb; }

    static double gainToDecibels (double gain, double minusInfinitydB = -100.0)
        { return gain > 0 ? jmax (minusInfinitydB, std::log10 (gain) * 20.0) : minusInfinitydB; }
};

// ---- 引用计数（容器）----------------------------------------------------
class ReferenceCountedObject
{
public:
    ReferenceCountedObject() = default;
    virtual ~ReferenceCountedObject() = default;
    void incReferenceCount() noexcept {}
    void decReferenceCount() noexcept {}
};

template <typename ObjectClass>
class ReferenceCountedObjectPtr
{
public:
    ReferenceCountedObjectPtr() = default;
    ReferenceCountedObjectPtr (std::nullptr_t) {}
    ReferenceCountedObjectPtr (ObjectClass* object) : ptr (object) {}
    ReferenceCountedObjectPtr (ObjectClass& object) : ptr (&object) {}   // JUCE 的 `return *result;` 用法
    ReferenceCountedObjectPtr (const ReferenceCountedObjectPtr&) = default;
    ReferenceCountedObjectPtr& operator= (const ReferenceCountedObjectPtr&) = default;
    ReferenceCountedObjectPtr& operator= (ObjectClass* object) { ptr.reset (object); return *this; }

    ObjectClass* get() const noexcept { return ptr.get(); }
    ObjectClass* operator->() const noexcept { return ptr.get(); }
    ObjectClass& operator*() const noexcept { return *ptr; }
    operator ObjectClass*() const noexcept { return ptr.get(); }
    explicit operator bool() const noexcept { return ptr != nullptr; }

private:
    std::shared_ptr<ObjectClass> ptr;
};

template <typename ObjectClass>
class ReferenceCountedArray
{
public:
    using Ptr = ReferenceCountedObjectPtr<ObjectClass>;
    int size() const noexcept { return static_cast<int> (objects.size()); }
    bool isEmpty() const noexcept { return objects.empty(); }
    void add (ObjectClass* object) { objects.emplace_back (object); }
    void add (Ptr object) { objects.push_back (std::move (object)); }
    Ptr operator[] (int i) const { return objects[static_cast<size_t> (i)]; }
    /** JUCE 语义：取裸指针（juce_Oversampling 的 allpass 系数读取用） */
    ObjectClass* getObjectPointer (int i) const noexcept { return objects[static_cast<size_t> (i)].get(); }
    void clear() { objects.clear(); }

    /** 迭代器产出裸指针，匹配 JUCE 的 `for (auto* x : referenceCountedArray)` */
    struct Iterator
    {
        typename std::vector<Ptr>::const_iterator it;
        ObjectClass* operator*() const noexcept { return it->get(); }
        Iterator& operator++() noexcept { ++it; return *this; }
        bool operator!= (const Iterator& other) const noexcept { return it != other.it; }
    };
    Iterator begin() const noexcept { return Iterator { objects.begin() }; }
    Iterator end() const noexcept { return Iterator { objects.end() }; }

private:
    std::vector<Ptr> objects;
};

// ---- OwnedArray（容器，拥有并释放元素）-----------------------------------
template <typename ObjectClass>
class OwnedArray
{
public:
    OwnedArray() = default;
    OwnedArray (const OwnedArray&) = delete;
    OwnedArray& operator= (const OwnedArray&) = delete;
    ~OwnedArray() { clear(); }

    int size() const noexcept { return static_cast<int> (objects.size()); }
    bool isEmpty() const noexcept { return objects.empty(); }

    void add (ObjectClass* object) { objects.push_back (object); }
    void clear()
    {
        for (auto* o : objects) delete o;
        objects.clear();
    }

    ObjectClass* operator[] (int i) const noexcept { return objects[static_cast<size_t> (i)]; }
    ObjectClass* getUnchecked (int i) const noexcept { return objects[static_cast<size_t> (i)]; }
    ObjectClass* getFirst() const noexcept { return objects.empty() ? nullptr : objects.front(); }

    auto begin() const noexcept { return objects.begin(); }
    auto end() const noexcept { return objects.end(); }

private:
    std::vector<ObjectClass*> objects;
};

// ---- 指针对齐（容器级工具，juce_core Memory.h 同名函数的位置）-----------
inline void* snapPointerToAlignment (void* locationToAdjust, const size_t desiredAlignment) noexcept
{
    const auto addr = reinterpret_cast<std::uintptr_t> (locationToAdjust);
    const auto alignment = static_cast<std::uintptr_t> (desiredAlignment);
    const auto remainder = addr % alignment;
    return reinterpret_cast<void*> (remainder == 0 ? addr : addr + (alignment - remainder));
}

template <typename Type>
inline Type* snapPointerToAlignment (Type* locationToAdjust, const size_t desiredAlignment) noexcept
{
    return reinterpret_cast<Type*> (snapPointerToAlignment (static_cast<void*> (locationToAdjust), desiredAlignment));
}

// ---- HeapBlock（容器）----------------------------------------------------
template <typename ElementType>
class HeapBlock
{
public:
    HeapBlock() = default;
    explicit HeapBlock (size_t numElements) { allocate (numElements); }
    ~HeapBlock() { delete[] data; }
    HeapBlock (const HeapBlock&) = delete;
    HeapBlock& operator= (const HeapBlock&) = delete;

    void allocate (size_t numElements, bool = false)
    {
        delete[] data;
        data = numElements > 0 ? new ElementType[numElements]() : nullptr;
        num = numElements;
    }
    void malloc (size_t numBytes) { allocate ((numBytes + sizeof (ElementType) - 1) / sizeof (ElementType)); }
    void calloc (size_t numElements) { allocate (numElements); }
    void free() { allocate (0); }
    ElementType* get() const noexcept { return data; }
    ElementType* getData() const noexcept { return data; }
    operator ElementType*() const noexcept { return data; }
    ElementType& operator[] (size_t i) noexcept { return data[i]; }
    const ElementType& operator[] (size_t i) const noexcept { return data[i]; }
    size_t size() const noexcept { return num; }

private:
    ElementType* data = nullptr;
    size_t num = 0;
};

// ---- AudioBuffer（内存视图，容器）----------------------------------------
template <typename Type>
class AudioBuffer
{
public:
    AudioBuffer() = default;
    AudioBuffer (int numChannels, int numSamples) { setSize (numChannels, numSamples); }
    AudioBuffer (Type* const* dataToReferTo, int numChannels, int numSamples)
        { setDataToReferTo (dataToReferTo, numChannels, numSamples); }

    void setSize (int newNumChannels, int newNumSamples, bool = false, bool = true, bool = false)
    {
        channels = jmax (0, newNumChannels);
        samples = jmax (0, newNumSamples);
        storage.assign (static_cast<size_t> (channels), std::vector<Type> (static_cast<size_t> (samples), Type()));
        pointers.resize (static_cast<size_t> (channels));
        for (int c = 0; c < channels; ++c) pointers[static_cast<size_t> (c)] = storage[static_cast<size_t> (c)].data();
    }
    void setDataToReferTo (Type* const* dataToReferTo, int newNumChannels, int newNumSamples)
    {
        channels = jmax (0, newNumChannels);
        samples = jmax (0, newNumSamples);
        pointers.resize (static_cast<size_t> (channels));
        for (int c = 0; c < channels; ++c) pointers[static_cast<size_t> (c)] = dataToReferTo[c];
    }
    void clear()
    {
        for (auto* p : pointers) std::memset (p, 0, sizeof (Type) * static_cast<size_t> (samples));
    }

    Type* getWritePointer (int channel) noexcept { return pointers[static_cast<size_t> (channel)]; }
    const Type* getReadPointer (int channel) const noexcept { return pointers[static_cast<size_t> (channel)]; }
    Type* const* getArrayOfWritePointers() noexcept { return pointers.data(); }
    Type* const* getArrayOfReadPointers() const noexcept { return pointers.data(); }
    int getNumChannels() const noexcept { return channels; }
    int getNumSamples() const noexcept { return samples; }

    Type getSample (int channel, int sampleIndex) const noexcept
    {
        return pointers[static_cast<size_t> (channel)][static_cast<size_t> (sampleIndex)];
    }

    void setSample (int destChannel, int destSampleIndex, Type newValue) noexcept
    {
        pointers[static_cast<size_t> (destChannel)][static_cast<size_t> (destSampleIndex)] = newValue;
    }

    void copyFrom (int destChannel, int destStartSample, const AudioBuffer& source,
                   int sourceChannel, int sourceStartSample, int numSamples)
    {
        const auto* src = source.getReadPointer (sourceChannel) + sourceStartSample;
        auto* dst = getWritePointer (destChannel) + destStartSample;
        std::memcpy (dst, src, sizeof (Type) * static_cast<size_t> (numSamples));
    }

    void copyFrom (int destChannel, int destStartSample, const AudioBuffer& source,
                   int sourceStartSample, int numSamples)
    {
        copyFrom (destChannel, destStartSample, source, destChannel, sourceStartSample, numSamples);
    }

    void copyFrom (int destChannel, int destStartSample, const Type* source, int numSamples)
    {
        std::memcpy (getWritePointer (destChannel) + destStartSample, source,
                     sizeof (Type) * static_cast<size_t> (numSamples));
    }

private:
    int channels = 0, samples = 0;
    std::vector<std::vector<Type>> storage;
    std::vector<Type*> pointers;
};

// ---- Range（容器）--------------------------------------------------------
template <typename Type>
class Range
{
public:
    Range() = default;
    Range (Type s, Type e) : start (s), end (e) {}
    Type getStart() const noexcept { return start; }
    Type getEnd() const noexcept { return end; }
    Type getLength() const noexcept { return end - start; }
    bool isEmpty() const noexcept { return end <= start; }
private:
    Type start = Type(), end = Type();
};

// ---- AbstractFifo（容器：环形队列的读写位置算术，无 DSP）------------------
class AbstractFifo
{
public:
    explicit AbstractFifo (int sizeToUse) : size (jmax (1, sizeToUse)) {}

    void reset() noexcept { writePos = readPos = 0; }

    int getNumReady() const noexcept
    {
        const auto used = writePos - readPos;
        return used < 0 ? used + size : used;
    }

    int getFreeSpace() const noexcept { return size - getNumReady() - 1; }

    void prepareToWrite (int numToWrite, int& start1, int& size1, int& start2, int& size2) const noexcept
    {
        const auto startPos = writePos;
        size1 = jmin (numToWrite, size - startPos);
        start1 = startPos;
        size2 = numToWrite - size1;
        start2 = 0;
    }

    void finishedWrite (int numWritten) noexcept
    {
        writePos += numWritten;
        if (writePos >= size)
            writePos -= size;
    }

    void prepareToRead (int numToRead, int& start1, int& size1, int& start2, int& size2) const noexcept
    {
        const auto startPos = readPos;
        size1 = jmin (numToRead, size - startPos);
        start1 = startPos;
        size2 = numToRead - size1;
        start2 = 0;
    }

    void finishedRead (int numRead) noexcept
    {
        readPos += numRead;
        if (readPos >= size)
            readPos -= size;
    }

private:
    int size = 1;
    int writePos = 0;
    int readPos = 0;
};

// ---- FloatVectorOperations（批量拷贝/缩放/加减，容器级；无滤波）--------
struct FloatVectorOperations
{
    static void clear (float* d, int n) { std::memset (d, 0, sizeof (float) * (size_t) n); }
    static void clear (double* d, int n) { std::memset (d, 0, sizeof (double) * (size_t) n); }
    static void copy (float* d, const float* s, int n) { std::memcpy (d, s, sizeof (float) * (size_t) n); }
    static void copy (double* d, const double* s, int n) { std::memcpy (d, s, sizeof (double) * (size_t) n); }
    static void fill (float* d, float v, int n) { for (int i = 0; i < n; ++i) d[i] = v; }
    static void fill (double* d, double v, int n) { for (int i = 0; i < n; ++i) d[i] = v; }
    static void multiply (float* d, float m, int n) { for (int i = 0; i < n; ++i) d[i] *= m; }
    static void multiply (double* d, double m, int n) { for (int i = 0; i < n; ++i) d[i] *= m; }
    static void multiply (float* d, const float* s, int n) { for (int i = 0; i < n; ++i) d[i] *= s[i]; }
    static void multiply (double* d, const double* s, int n) { for (int i = 0; i < n; ++i) d[i] *= s[i]; }
    static void add (float* d, float v, int n) { for (int i = 0; i < n; ++i) d[i] += v; }
    static void add (float* d, const float* s, int n) { for (int i = 0; i < n; ++i) d[i] += s[i]; }
    static void subtract (float* d, const float* s, int n) { for (int i = 0; i < n; ++i) d[i] -= s[i]; }
    static void addWithMultiply (float* d, const float* s, float m, int n) { for (int i = 0; i < n; ++i) d[i] += s[i] * m; }
    static void copyWithMultiply (float* d, const float* s, float m, int n) { for (int i = 0; i < n; ++i) d[i] = s[i] * m; }
    static void negate (float* d, int n) { for (int i = 0; i < n; ++i) d[i] = -d[i]; }
    static void abs (float* d, int n) { for (int i = 0; i < n; ++i) d[i] = std::abs (d[i]); }
    static void min (float* d, float v, int n) { for (int i = 0; i < n; ++i) d[i] = jmin (d[i], v); }
    static void max (float* d, float v, int n) { for (int i = 0; i < n; ++i) d[i] = jmax (d[i], v); }
    static float findMin (const float* s, int n) { float m = s[0]; for (int i = 1; i < n; ++i) m = jmin (m, s[i]); return m; }
    static float findMax (const float* s, int n) { float m = s[0]; for (int i = 1; i < n; ++i) m = jmax (m, s[i]); return m; }
    static void findMinAndMax (const float* s, int n, float& lo, float& hi)
    {
        lo = s[0]; hi = s[0];
        for (int i = 1; i < n; ++i) { lo = jmin (lo, s[i]); hi = jmax (hi, s[i]); }
    }
};

} // namespace juce











