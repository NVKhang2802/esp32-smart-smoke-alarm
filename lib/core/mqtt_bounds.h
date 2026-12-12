#ifndef MQTT_BOUNDS_H
#define MQTT_BOUNDS_H

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

namespace mqttbounds {
constexpr size_t kTopicMax = 72, kPayloadMax = 432, kPacketBytes = 512;
static_assert(kTopicMax + kPayloadMax + 2 + 2 + 3 <= kPacketBytes, "QoS 1 PUBLISH exceeds packet budget");

enum class Ingress : uint8_t { Ok, Oversize, Invalid };
inline bool formatFits(int n, size_t capacity) {
    return n >= 0 && static_cast<size_t>(n) < capacity && static_cast<size_t>(n) <= kPayloadMax;
}
#if defined(__GNUC__)
__attribute__((format(printf, 3, 4)))
#endif
inline bool checkedFormat(char* out, size_t capacity, const char* fmt, ...) {
    if (!out || !capacity) return false;
    if (!fmt) { out[0] = 0; return false; }
    va_list args;
    va_start(args, fmt);
    const int n = vsnprintf(out, capacity, fmt, args);
    va_end(args);
    if (formatFits(n, capacity)) return true;
    out[0] = 0; // A caller cannot accidentally publish a truncated prefix.
    return false;
}

// The native and device paths use exactly this envelope guard. ArduinoJson's
// object parser can stop at the first closing brace, so check the full frame,
// strict UTF-8, JSON grammar and nesting before allocating a JsonDocument.
namespace detail {
class JsonFrame {
    const uint8_t* p_;
    const uint8_t* end_;
    static constexpr unsigned kDepth = 10; // matches ArduinoJson's default
    bool take(uint8_t c) {
        if (p_ == end_ || *p_ != c) return false;
        ++p_; return true;
    }
    void space() {
        while (p_ != end_ && (*p_ == ' ' || *p_ == '\n' || *p_ == '\r' || *p_ == '\t')) ++p_;
    }
    bool literal(const char* s) {
        while (*s) if (!take(static_cast<uint8_t>(*s++))) return false;
        return true;
    }
    bool digits() {
        const uint8_t* start = p_;
        while (p_ != end_ && *p_ >= '0' && *p_ <= '9') ++p_;
        return start != p_;
    }
    bool number() {
        take('-');
        if (!take('0') && !digits()) return false;
        if (take('.') && !digits()) return false;
        if (take('e') || take('E')) {
            if (!take('-')) take('+');
            if (!digits()) return false;
        }
        return true;
    }
    bool hex4(uint16_t& ret) {
        ret = 0;
        for (unsigned i = 0; i < 4; ++i) {
            if (p_ == end_) return false;
            const uint8_t c = *p_++;
            const int d = c >= '0' && c <= '9' ? c-'0' : c >= 'a' && c <= 'f' ? c-'a'+10
                        : c >= 'A' && c <= 'F' ? c-'A'+10 : -1;
            if (d < 0) return false;
            ret = static_cast<uint16_t>(ret*16+d);
        }
        return true;
    }
    bool escaped() {
        if (p_ == end_) return false;
        switch (*p_++) {
        case '"': case '\\': case '/': case 'b': case 'f': case 'n': case 'r': case 't': return true;
        case 'u': {
            uint16_t a, b;
            if (!hex4(a) || a == 0) return false; // decoded fields are read as C strings
            if (a >= 0xD800 && a <= 0xDBFF)
                return take('\\') && take('u') && hex4(b) && b >= 0xDC00 && b <= 0xDFFF;
            return a < 0xDC00 || a > 0xDFFF;
        }
        default: return false;
        }
    }
    bool multibyte(uint8_t c) {
        if (c < 0xC2 || c > 0xF4 || p_ == end_) return false;
        const unsigned rest = c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
        if (static_cast<size_t>(end_ - p_) < rest) return false;
        const uint8_t first = *p_;
        if ((c == 0xE0 && first < 0xA0) || (c == 0xED && first >= 0xA0) ||
            (c == 0xF0 && first < 0x90) || (c == 0xF4 && first >= 0x90)) return false;
        for (unsigned i = 0; i < rest; ++i) if ((*p_++ & 0xC0) != 0x80) return false;
        return true;
    }
    bool string() {
        if (!take('"')) return false;
        while (p_ != end_) {
            const uint8_t c = *p_++;
            if (c == '"') return true;
            if (c < 0x20) return false;
            if (c == '\\' && !escaped()) return false;
            if (c >= 0x80 && !multibyte(c)) return false;
        }
        return false;
    }
    bool container(unsigned depth) {
        if (depth > kDepth) return false;
        const bool object = *p_++ == '{';
        const uint8_t close = object ? '}' : ']';
        space();
        if (take(close)) return true;
        for (;;) {
            if (object) {
                if (!string()) return false;
                space(); if (!take(':')) return false;
                space();
            }
            if (!value(depth)) return false;
            space(); if (take(close)) return true;
            if (!take(',')) return false;
            space();
        }
    }
    bool value(unsigned depth) {
        if (p_ == end_) return false;
        switch (*p_) {
        case '{': case '[': return container(depth + 1);
        case '"': return string();
        case 't': return literal("true");
        case 'f': return literal("false");
        case 'n': return literal("null");
        default: return number();
        }
    }
public:
    JsonFrame(const uint8_t* p, size_t n) : p_(p), end_(p + n) {}
    bool wholeObject() {
        space();
        if (p_ == end_ || *p_ != '{' || !container(1)) return false;
        space(); return p_ == end_;
    }
};
} // namespace detail

inline Ingress copyValidated(const char* topic, const uint8_t* payload, size_t length,
                             char (&copy)[kPayloadMax + 1]) {
    copy[0] = 0;
    if (length > kPayloadMax) return Ingress::Oversize;
    if (!topic) return Ingress::Invalid;
    size_t n = 0;
    while (n <= kTopicMax && topic[n]) ++n;
    if (n > kTopicMax) return Ingress::Oversize;
    if (!n || !payload || !length || !detail::JsonFrame(payload, length).wholeObject()) return Ingress::Invalid;
    memcpy(copy, payload, length);
    copy[length] = 0;
    return Ingress::Ok;
}

enum class Route : uint8_t { Unknown, Auth, Fan, Buzzer, Mode, Scheduler, Fault };
// Match the complete topic; a room/ID substring is not a destination.
inline Route route(const char* topic, const char* device, const char* ownCmdFilter, bool primary) {
    if (!topic || !device || !ownCmdFilter) return Route::Unknown;
    const char auth[] = "Nhom09/smoke/v2/auth/response/";
    const char v1[] = "Nhom09/smoke/cmd/";
    if (!strncmp(topic, auth, sizeof(auth)-1) && !strcmp(topic + sizeof(auth)-1, device)) return Route::Auth;
    const size_t n = strlen(ownCmdFilter);
    const char* suffix = nullptr;
    if (n && ownCmdFilter[n-1] == '#' && !strncmp(topic, ownCmdFilter, n-1)) suffix = topic + n-1;
    else if (primary && !strncmp(topic, v1, sizeof(v1)-1)) suffix = topic + sizeof(v1)-1;
    if (!suffix) return Route::Unknown;
    if (!strcmp(suffix, "fan")) return Route::Fan;
    if (!strcmp(suffix, "buzzer")) return Route::Buzzer;
    if (!strcmp(suffix, "mode")) return Route::Mode;
    if (!strcmp(suffix, "scheduler")) return Route::Scheduler;
    if (!strcmp(suffix, "inject_fault")) return Route::Fault;
    return Route::Unknown;
}

} // namespace mqttbounds
#endif
