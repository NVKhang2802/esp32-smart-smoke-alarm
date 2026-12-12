#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <math.h>
#include "mqtt_bounds.h"

// Pure history transport logic; no Arduino clock, allocator, network or sleeps.
namespace history {
constexpr size_t kFormatBuffer = 448;   // storage, NOT the 432-byte wire budget
constexpr uint32_t kIntervalMs = 20;
struct Identity { uint32_t boot; uint64_t seq; };
struct IdSource {
    uint32_t boot = 0;
    uint64_t seq = 0;
    Identity next() {
        // Zero means exhausted: never rotate the boot ID or reuse an event key.
        if (seq == UINT64_MAX) return {boot, 0};
        return {boot, ++seq};
    }
};

inline bool safeToken(const char* s, size_t cap) {
    if (!s || !s[0]) return false;
    for (size_t i=0; i<cap; ++i) {
        const char c=s[i];
        if (!c) return true;
        if (!((c>='A' && c<='Z') || (c>='a' && c<='z') ||
              (c>='0' && c<='9') || c=='_' || c=='-')) return false;
    }
    return false;
}
inline bool formatEventId(char* dst, size_t cap, const char* device, Identity id) {
    return id.seq && safeToken(device, 32) && mqttbounds::checkedFormat(dst,cap,"%s-%08lX-%llu",
        device, static_cast<unsigned long>(id.boot), static_cast<unsigned long long>(id.seq));
}
struct Record {
    Identity id;
    uint32_t timestamp;
    float ppm, temp, hum;
    bool fan, buzzer, mq2Valid, dhtValid;
    char state[16], eventType[16];
    uint8_t done; // success mask only for THIS record at QoS 0, not a storage ACK
};
enum Route : uint8_t { Shared=1, Device=2 };
struct Pacer {
    bool started = false;
    uint32_t last = 0;
    bool take(uint32_t now) {
        if (started && static_cast<uint32_t>(now-last) < kIntervalMs) return false;
        started = true; last = now;
        return true;
    }
};
// Avoid NaN/Inf in JSON and never silently turn a checked format error into a number.
inline bool number(char* out, size_t cap, bool valid, float v) {
    return valid ? (isfinite(v) && mqttbounds::checkedFormat(out,cap,"%.1f",v))
                 : mqttbounds::checkedFormat(out,cap,"null");
}
inline bool formatHistory(char* dst, size_t cap, const char* device, const Record& r) {
    char key[64], ppm[24], t[24], h[24];
    if (!safeToken(r.state,sizeof(r.state)) || !safeToken(r.eventType,sizeof(r.eventType)) ||
        !formatEventId(key,sizeof(key),device,r.id) || !number(ppm,sizeof(ppm),r.mq2Valid,r.ppm) ||
        !number(t,sizeof(t),r.dhtValid,r.temp) || !number(h,sizeof(h),r.dhtValid,r.hum)) return false;
    const bool tele = strcmp(r.eventType,"TELEMETRY")==0;
    return mqttbounds::checkedFormat(dst,cap,
        "{\"schema_ver\":2,\"device_id\":\"%s\",\"boot_id\":\"%08lX\",\"seq\":%llu,\"event_id\":\"%s\","
        "\"sync_seq\":%llu,\"ts\":%lu,\"type\":\"%s\",\"event_type\":\"%s\",\"mq2_ppm\":%s,\"temp\":%s,\"hum\":%s,"
        "\"fan\":\"%s\",\"buzzer\":\"%s\",\"state\":\"%s\",\"mq2_valid\":%s,\"dht_valid\":%s}",
        device,static_cast<unsigned long>(r.id.boot),static_cast<unsigned long long>(r.id.seq),key,
        static_cast<unsigned long long>(r.id.seq),static_cast<unsigned long>(r.timestamp),
        tele?"TELEMETRY":"ALARM_EVENT",r.eventType,ppm,t,h,r.fan?"ON":"OFF",r.buzzer?"ON":"OFF",
        r.state,r.mq2Valid?"true":"false",r.dhtValid?"true":"false");
}
template<class Publish>
bool deliver(uint8_t& done, Publish publish) {
    if (!(done & Shared)) { if (!publish(Shared)) return false; done |= Shared; }
    if (!(done & Device)) { if (!publish(Device)) return false; done |= Device; }
    return true;
}
template<class Queue, class Publish>
bool flushOne(Queue& q,Pacer& pacing,uint32_t now,const char* device,uint32_t& formatErrors,Publish publish) {
    if (q.empty() || !pacing.take(now)) return false;
    Record& r = q.getOldest(0);
    char json[kFormatBuffer];
    if (!formatHistory(json,sizeof(json),device,r)) {
        // This queued snapshot is immutable; retrying it cannot repair its wire format.
        ++formatErrors;
        q.drop(1);
        return false;
    }
    if (!deliver(r.done,[&](Route route){return publish(route,json);})) return false;
    q.drop(1);
    return true;
}
} // namespace history
