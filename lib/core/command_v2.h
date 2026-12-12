#ifndef COMMAND_V2_H
#define COMMAND_V2_H

#include "cmd_parse.h"
#include "mqtt_bounds.h"
#include <math.h>

// Pure command semantics. Board effects and fresh ADC input belong to the
// orchestrator. Nothing in this file accesses pins, a network, or the heap.
namespace commandv2 {
enum class Kind : uint8_t { Fan, Buzzer, Mode, Scheduler, Fault, Button, System };
enum class Source : uint8_t { Auto, Manual };
enum class Schedule : uint8_t { Day, Night };
enum class Effect : uint8_t { None, BuzzerTest, FaultMq2, FaultDht, FaultClear };
enum class Result : uint8_t { Accepted, SafetyLock, LocalSilence, BadPayload, UnknownAction };
constexpr size_t kIdMax = 48, kCacheSlots = 8;
constexpr float kDayAlarm = 400.f, kNightAlarm = 350.f;
constexpr const char* kEvac = "CMD-ZONE-EVACUATION";

struct Request {
    Kind kind;
    const char *action, *id, *source, *reason, *cmdClass;
    bool fieldsValid;
};
struct Decision {
    Result result;
    const char* detail;
    Source source;
    Effect effect = Effect::None;
};

inline bool identifier(const char* text, size_t maximum) {
    if (!text || !*text) return false;
    for (size_t i = 0; text[i]; ++i) {
        const char c = text[i];
        if (i >= maximum || !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == ':')) return false;
    }
    return true;
}
inline bool validId(const char* id) { return identifier(id, kIdMax); }
inline bool isReplayId(const char* id) {
    return validId(id) && !strEqualsIgnoreCase(id, kEvac);
}
inline bool eq(const char* a, const char* b) { return strEqualsIgnoreCase(a, b); }
inline Source sourceFor(const Request& r) {
    if (r.source && *r.source) return eq(r.source, "auto") ? Source::Auto : Source::Manual;
    if (r.kind == Kind::Scheduler || eq(r.reason, "RULE_1_REAL_FIRE") ||
        eq(r.reason, "RULE_2_LOW_HEAT_SMOKE") || eq(r.id, kEvac) || eq(r.cmdClass, kEvac))
        return Source::Auto;
    return Source::Manual; // legacy operator command
}
inline Decision apply(const Request& r, FsmContext& f, Thresholds& th, Schedule& schedule,
                      uint32_t now) {
    const Source s = sourceFor(r);
    if (!r.fieldsValid || !r.action || !*r.action || (r.id && *r.id && !validId(r.id)) ||
        (r.source && *r.source && !eq(r.source,"auto") && !eq(r.source,"manual")) ||
        (eq(r.id,kEvac) && r.kind != Kind::Buzzer))
        return {Result::BadPayload, "INVALID_FIELDS", s};
    const char* a = r.action;
    switch (r.kind) {
    case Kind::Fan:
        if (s == Source::Auto && (eq(a,"ON") || eq(a,"OFF"))) {
            if (eq(a,"OFF") && f.alarmLatched) return {Result::SafetyLock,"PPM_ABOVE_THRESHOLD",s};
            // Do not transfer ownership of a pre-existing explicit manual override.
            f.autoFanAssist = eq(a,"ON");
            return {Result::Accepted, f.autoFanAssist ? "FAN_ON" : "FAN_OFF", s};
        } else {
            const ActionAck v = applyFanAction(f, a);
            if (v == ACTION_SAFETY_LOCK) return {Result::SafetyLock,"PPM_ABOVE_THRESHOLD",s};
            if (v == ACTION_ACCEPTED) return {Result::Accepted, eq(a,"AUTO") ? "MODE_AUTO" :
                                               (eq(a,"ON") ? "FAN_ON" : "FAN_OFF"),s};
        }
        break;
    case Kind::Buzzer:
        if (eq(a,"EVAC_CLEAR")) {
            cmdCrossZoneEvac(f,false);
            return {Result::Accepted, "EVAC_CLEARED", s};
        }
        if (eq(a,"EVAC") || (eq(a,"UNMUTE") && (eq(r.id,kEvac) || eq(r.cmdClass,kEvac)))) {
            cmdCrossZoneEvac(f,true);
            return {Result::Accepted, "EVAC_ACTIVE", s};
        }
        if (eq(r.id,kEvac) || eq(r.cmdClass,kEvac)) return {Result::BadPayload,"INVALID_FIELDS",s};
        switch (applyBuzzerAction(f,a,now)) {
        case ACTION_SAFETY_LOCK: return {Result::SafetyLock,"ALARM_LATCHED",s};
        case ACTION_ACCEPTED:
            if (eq(a,"ON") || eq(a,"TEST")) return {Result::Accepted,"TEST_500MS",s,Effect::BuzzerTest};
            return {Result::Accepted, f.muted ? "MUTED_180S" : "UNMUTED", s};
        default: break;
        }
        break;
    case Kind::Mode:
        if (eq(a,"AUTO")) { cmdFanAuto(f); return {Result::Accepted,"AUTO_MODE",s}; }
        if (eq(a,"MANUAL")) {
            f.autoFanAssist = false;
            f.manualMode = true;
            return {Result::Accepted,"MANUAL_MODE",s};
        }
        return {Result::UnknownAction,"UNKNOWN_MODE",s};
    case Kind::Scheduler:
        if (eq(a,"NIGHT")) {
            schedule = Schedule::Night; th = makeThresholds(kNightAlarm);
            return {Result::Accepted,"NIGHT_MODE_350PPM",s};
        }
        if (eq(a,"DAY")) {
            schedule = Schedule::Day; th = makeThresholds(kDayAlarm);
            return {Result::Accepted,"DAY_MODE_400PPM",s};
        }
        return {Result::UnknownAction,"UNKNOWN_SCHEDULER_MODE",s};
    case Kind::Fault:
        if (eq(a,"MQ2_DISCONNECT")) return {Result::Accepted,"MQ2_DISCONNECT_INJECTED",s,Effect::FaultMq2};
        if (eq(a,"DHT_NAN") || eq(a,"DHT_TIMEOUT")) return {Result::Accepted,"DHT_FAULT_INJECTED",s,Effect::FaultDht};
        if (eq(a,"CLEAR") || eq(a,"RESTORE") || eq(a,"NONE")) return {Result::Accepted,"ALL_FAULTS_CLEARED",s,Effect::FaultClear};
        return {Result::UnknownAction,"REJECTED_UNKNOWN_FAULT",s};
    default: break;
    }
    return {Result::UnknownAction,"UNKNOWN_ACTION",s};
}

// Owned exclusively by the local control task. A network reconnect is not a
// reset: it may rotate session credentials, but never undo an admitted schedule.
inline Decision apply(const Request& r, FsmContext& f, Thresholds& th, Schedule& schedule,
                      uint32_t now, bool& scheduleLockedByCommand) {
    const Decision d = apply(r, f, th, schedule, now);
    if (r.kind == Kind::Scheduler && d.result == Result::Accepted)
        scheduleLockedByCommand = true;
    return d;
}

// Do not pass a credential or Ack cache across this boundary. Before the first
// accepted scheduler command, preserve firmware clamping and 75% hysteresis.
// The schedule label is a profile, not a quantisation of the configured value:
// for example 380 PPM remains 380/285 in the Day profile.
inline bool applyAuthThreshold(Thresholds& th, Schedule& schedule,
                               bool scheduleLockedByCommand, float proposedPpm) {
    if (scheduleLockedByCommand || !isfinite(proposedPpm)) return false;
    th = makeThresholds(proposedPpm);
    schedule = th.alarm <= kNightAlarm ? Schedule::Night : Schedule::Day;
    return true;
}

inline const char* kindName(Kind k) {
    switch(k) {
    case Kind::Fan: return "cmd_fan"; case Kind::Buzzer: return "cmd_buzzer";
    case Kind::Mode: return "cmd_mode"; case Kind::Scheduler: return "cmd_scheduler";
    case Kind::Fault: return "inject_fault"; case Kind::Button: return "button_press";
    default: return "system";
    }
}
inline const char* resultName(Result r) {
    switch(r) {
    case Result::Accepted: return "ACCEPTED"; case Result::SafetyLock: return "REJECTED_SAFETY_LOCK";
    case Result::LocalSilence: return "LOCAL_SILENCE_60S"; case Result::BadPayload: return "REJECTED_BAD_PAYLOAD";
    case Result::UnknownAction: return "REJECTED_UNKNOWN_ACTION";
    }
    return "UNKNOWN";
}
inline const char* stateName(SystemState st) {
    switch(st) {
    case STATE_ALARM: return "ALARM"; case STATE_FAULT: return "FAULT"; case STATE_WARNING: return "WARNING";
    case STATE_COOLDOWN: return "COOLDOWN"; default: return "SAFE";
    }
}
struct Ack {
    Thresholds thresholds;
    char detail[32];
    Kind kind; Source source; Schedule schedule; Result result; SystemState state;
    bool fan, buzzer, manual, evacuation;
};
inline Ack snapshot(Kind kind, const Decision& d, const FsmContext& f, const FsmOutput& o,
                    const Thresholds& th, Schedule sc, bool testActive = false) {
    Ack a{};
    a.kind = kind; a.source = d.source; a.schedule = sc; a.result = d.result;
    a.state = f.state; a.fan = o.fanOn; a.buzzer = o.buzzer != BUZZ_OFF || testActive;
    a.manual = f.manualMode; a.evacuation = f.crossZoneEvac; a.thresholds = th;
    // Decision details are firmware-defined tokens, not interpolated packet fields.
    if (identifier(d.detail, sizeof a.detail - 1)) strcpy(a.detail,d.detail);
    return a;
}
inline bool formatAck(char* out, size_t cap, const char* device, const char* id, const Ack& a) {
    if (!out || !cap) return false;
    out[0] = 0;
    if (!validId(device) || (id && *id && !validId(id)) || !identifier(a.detail,sizeof a.detail-1))
        return false;
    char idField[kIdMax+16] = {}, extra[88] = {};
    if (id && *id && !mqttbounds::checkedFormat(idField,sizeof idField,",\"cmd_id\":\"%s\"",id)) return false;
    if (a.kind == Kind::Scheduler || (a.kind == Kind::System && eq(a.detail,"AUTH_PASS"))) {
        if (!mqttbounds::checkedFormat(extra,sizeof extra,",\"schedule\":\"%s\",\"alarm_th\":%.4g,\"safe_th\":%.4g",
                a.schedule == Schedule::Night ? "NIGHT" : "DAY",
                double(a.thresholds.alarm),double(a.thresholds.safe))) return false;
    } else if (a.kind == Kind::Buzzer) {
        if (!mqttbounds::checkedFormat(extra,sizeof extra,",\"evac_active\":%s",a.evacuation ? "true":"false")) return false;
    }
    const char* fan = a.fan ? "ON":"OFF", *buzzer = a.buzzer ? "ON":"OFF";
    const char* mode = a.manual ? "MANUAL":"AUTO", *state = stateName(a.state);
    return mqttbounds::checkedFormat(out,cap,
        "{\"device_id\":\"%s\",\"cmd\":\"%s\",\"result\":\"%s\",\"detail\":\"%s\","
        "\"fan\":\"%s\",\"buzzer\":\"%s\",\"mode\":\"%s\",\"fsm_state\":\"%s\","
        "\"schema_ver\":2%s,\"source_mode\":\"%s\",\"applied_state\":{"
        "\"fan\":\"%s\",\"buzzer\":\"%s\",\"mode\":\"%s\",\"fsm_state\":\"%s\"%s}}",
        device,kindName(a.kind),resultName(a.result),a.detail,fan,buzzer,mode,state,idField,
        a.source == Source::Auto ? "auto":"manual",fan,buzzer,mode,state,extra);
}

struct Entry { char id[kIdMax+1]; Ack ack; };
class Cache {
    Entry entries_[kCacheSlots]{};
    uint8_t next_ = 0;
public:
    const Entry* find(const char* id) const {
        if (!isReplayId(id)) return nullptr;
        for (const auto& e : entries_) if (strcmp(e.id,id) == 0) return &e;
        return nullptr;
    }
    bool remember(const char* id, const Ack& ack) {
        if (!isReplayId(id) || find(id)) return false;
        Entry& e = entries_[next_];
        strcpy(e.id,id); e.ack = ack;
        next_ = (next_+1U) % kCacheSlots;
        return true;
    }
};
} // namespace commandv2
#endif
