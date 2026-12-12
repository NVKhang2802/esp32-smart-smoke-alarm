#if 0
# Offline host-build entry point; bash treats C preprocessor directives as comments.
# From the repo: bash sim3d/server/sim_firmware_bridge.cpp /tmp/private/bridge
# For an archive without .pio, set ARDUINOJSON_INCLUDE to the original cached include.
set -eu
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(realpath -m "${1:?absolute /tmp output prefix required}")
case "$out" in "/tmp/"*) ;; *) echo 'use a /tmp output prefix' >&2; exit 2;; esac
# Compilation only reads local sources/cached headers; the same build works inside a
# user/network namespace or on a normal host. Binaries have no network implementation.
inc=${ARDUINOJSON_INCLUDE:-"$root/.pio/libdeps/esp32dev/ArduinoJson/src"}
[ -r "$inc/ArduinoJson.h" ] || { echo 'set ARDUINOJSON_INCLUDE to cached firmware headers' >&2; exit 2; }
d=$(mktemp -d /tmp/sim3d-source.XXXXXXXX)
trap 'rm -rf -- "$d"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for station in A01 A02 A03; do
  [ ! -e "$out-$station" ] && [ ! -L "$out-$station" ] || { echo 'use an unused private /tmp prefix' >&2; exit 2; }
done
mkdir -p "$(dirname "$out")"
printf '#pragma once\n#include <cstdint>\n#include <cstddef>\n' > "$d/Arduino.h"
printf '#pragma once\nclass PubSubClient;\n' > "$d/PubSubClient.h"
# Extract complete production source ranges, not approximations of the format strings.
# Fail on missing/ambiguous boundaries. Only the private auth credential is replaced.
node - "$root/src/main.cpp" "$d/main-slices.inc" <<'JS'
const fs=require('node:fs');
const s=fs.readFileSync(process.argv[2],'utf8');
function offset(x){const i=s.indexOf(x);if(i<0||i!==s.lastIndexOf(x))throw Error('source anchor changed: '+x);return i;}
function section(a,b){const i=offset(a),j=b?offset(b):s.length;if(i>=j)throw Error('invalid source order');return s.slice(i,j);}
offset('static bool buttonTick(uint32_t now, bool& silenced) {');
const pieces=[
  section('template<typename... Args>','// All local sensor/FSM/cache fields'),
  section('static nb::Snap snapshot(','// True only after a separate connect operation'),
  section('static void drainNetwork()','static void netTask('),section('void loop() {')];
const auth=/(\\?"secret_token\\?"\s*:\s*\\?")[A-Za-z0-9_-]+(\\?")/g;
const body=pieces.join('\n');
if([...body.matchAll(auth)].length!==1)throw Error('offline auth fixture anchor changed');
fs.writeFileSync(process.argv[3],body.replace(auth,'$1SIM3D_OFFLINE_CANARY$2'));
JS
for station in A01 A02 A03; do
  g++ -std=c++17 -O1 -Wall -Wextra -Werror -Wno-unused-parameter \
    -D"NODE_$station" -I"$d" -I"$inc" -I"$root/lib/core" -I"$root/src" \
    "$root/sim3d/server/sim_firmware_bridge.cpp" "$root/lib/core/fsm_core.cpp" -o "$d/bridge-$station" 2>"$d/compiler.log" || {
      echo "native C++ build failed for $station; check the compiler, source anchors and ArduinoJson include" >&2; exit 1;
    }
done
for station in A01 A02 A03; do
  mv -- "$d/bridge-$station" "$out-$station"
done
exit 0
#endif

// JSON-lines interface to the real offline firmware control and wire producers.
// The stand-ins only provide time, settled sensor scans, transport and hardware I/O;
// output from mqttCallback/publishTelemetry/deliverEvent/formatAck/formatHistory
// is never reconstructed from oracle fields. This is not a broker or board test.
#include <ArduinoJson.h>
#include <charconv>
#include <cmath>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>
#include "config.h"
#include "net_bridge.h"
#include "offline_buffer.h"
namespace cmd=commandv2;
namespace nb=netbridge;

struct Frame {std::string topic, wire; unsigned qos; bool retain;};
static std::vector<Frame> frames;
static void capture(const char* t,const char* w,unsigned qos,bool retain) {
    if(strlen(t)>mqttbounds::kTopicMax || strlen(w)>mqttbounds::kPayloadMax)
        throw std::runtime_error("oversize capture");
    frames.push_back({t,w,qos,retain});
}
class PubSubClient {
public:
    bool up=false;
    Frame will{};
    bool connected() const {return up;}
    bool connect(const char*,const char* topic,unsigned qos,bool retain,const char* body){
        will={topic,body,qos,retain}; up=true;return true;
    }
    bool publish(const char* topic,const char* body,bool retain=false){
        if(!up) return false;
        capture(topic,body,0,retain);return true;
    }
    bool subscribe(const char*,unsigned){return up;}
    int state() const{return up?0:-1;}
};
static PubSubClient g_mqttClient;
static struct {bool ok()const{return true;} void stop(){g_mqttClient.up=false;}} g_boundedClient;
static struct {unsigned long getFreeHeap()const{return 123456UL;}} ESP;
static struct {int RSSI()const{return -42;}} WiFi;
struct SilentSerial {
    void print(const char*) {} void println(const char*) {}
    template<class... A> void printf(const char*,A...) {}
};
static SilentSerial Serial;
#define F(x) x
constexpr int HIGH=1, LOW=0, OUTPUT=1;
using byte=uint8_t;
static uint32_t hostMs=0;
static unsigned long millis(){return hostMs;}
static unsigned uxTaskGetStackHighWaterMark(std::nullptr_t){return 0;}
static void pinMode(unsigned,int){}
// The only simulated input here is the electrical level of the actual button GPIO.
static int hostButtonState=HIGH;
static int digitalRead(unsigned pin){return pin==PIN_BUTTON ? hostButtonState : HIGH;}
static void digitalWrite(unsigned,int){}
static void ledcSetup(unsigned,unsigned,unsigned){}
static void ledcAttachPin(unsigned,unsigned){}
static void ledcWrite(unsigned,unsigned){}
static void ledcWriteTone(unsigned,unsigned){}
#include "fsm.cpp"
#include "offline_buffer.cpp"

static Thresholds g_th=makeThresholds(DEFAULT_ALARM_PPM_DAY);
static FsmContext g_fsm;
static FsmInput g_in{};
static FsmOutput g_out{};
static EmaFilter g_ema;
static Mq2Health g_mq2h;
static DhtHealth g_dhth;
static float g_ppm=0,g_temp=28,g_hum=65,g_r0=10;
static bool g_simMq2=false,g_simDht=false,s_dhtValid=false;
static char g_sessionKey[40]="OFFLINE_BOOT_CANARY",g_clientId[40]="OFFLINE_CLI",g_macAddress[20]="02:00:00:00:00:01";
static uint32_t g_lastSample=0,g_lastDht=0,droppedOversizeCount=0,formatErrorCount=0;
static bool g_lastButtonState=HIGH,g_stableButtonState=HIGH;
static uint32_t g_lastDebounceTime=0;
static nb::Bridge s_bridge;
static nb::Snap s_status;
struct LocalDiag {uint32_t maxLoopMs=0,freeStack=0;};
static LocalDiag s_diag;
template<class F>static inline auto locked(F f)->decltype(f()){return f();}
static cmd::Schedule g_schedule=cmd::Schedule::Day;
static bool g_scheduleLockedByCommand=false;
static cmd::Cache g_commandCache;
static history::IdSource g_ids;
static SensorConfig g_cfg{};
static Mq2Sample hostMq2{};
static float hostTemp=0,hostHum=0;
static bool hostDhtOk=false;
static Mq2Sample readMQ2Sample(const SensorConfig&,float){return hostMq2;}
static bool readDHT(float&t,float&h){t=hostTemp;h=hostHum;return hostDhtOk;}
#include "main-slices.inc"

static void reset(uint32_t boot) {
    hostButtonState=HIGH; hostMq2={}; hostTemp=hostHum=0; hostDhtOk=false;
    g_fsm={}; g_ema={};g_mq2h={};g_dhth={};g_in={};g_out={};
    g_th=makeThresholds(DEFAULT_ALARM_PPM_DAY);
    g_ppm=0;g_temp=28;g_hum=65;g_simMq2=g_simDht=s_dhtValid=false;
    g_schedule=cmd::Schedule::Day;g_scheduleLockedByCommand=false;
    g_commandCache={};s_bridge={};g_ids={boot,0};g_mqttClient={};
    g_lastSample=g_lastDht=0;g_lastButtonState=g_stableButtonState=HIGH;g_lastDebounceTime=0;
    strcpy(g_sessionKey,"OFFLINE_BOOT_CANARY");formatErrorCount=droppedOversizeCount=0;
    s_on=s_testing=s_curFan=false;s_freq=s_testStart=0;
    initOfflineBuffer();recompute(false);s_status=snapshot(hostMs);
}
static uint64_t sequence(JsonVariantConst j) {
    if (!j.is<const char*>()) throw std::runtime_error("seq must be decimal string");
    const std::string s=j.as<std::string>();uint64_t n=0;
    auto result=std::from_chars(s.data(),s.data()+s.size(),n);
    if(result.ec!=std::errc{}||result.ptr!=s.data()+s.size()||n==0)
        throw std::runtime_error("invalid seq");
    return n;
}
static void historyReplay(JsonObjectConst j) {
    // An explicit seeded saved record, not a live sensor observation. Use the
    // same production enqueue, formatter, pacer and dual route as disconnection.
    const history::Identity id{j["bootId"] | g_ids.boot,sequence(j["seq"])};
    if(!pushOfflineRecord(id,j["ts"] | uint32_t(hostMs/1000),j["ppm"] | 0.f,
       j["temp"] | 0.f,j["hum"] | 0.f,j["fan"] | false,j["buzzer"] | false,
       j["state"] | "SAFE",j["eventType"] | "TELEMETRY",j["mqValid"] | true,j["dhtValid"] | true))
        throw std::runtime_error("history queue full");
    flushOfflineBuffer(g_mqttClient,hostMs,formatErrorCount);
}
static void dispatch(JsonObjectConst j){
    const std::string op=j["op"] | "";
    if(!j["ms"].isNull()) {
        if(!j["ms"].is<uint32_t>()) throw std::runtime_error("ms must be uint32");
        hostMs=j["ms"].as<uint32_t>();
    }
    if(op=="boot"){reset(j["bootId"] | uint32_t(0x1234ABCD));return;}
    if(op=="online") {
        if(!mqttConnect())throw std::runtime_error("offline handshake failed");
        s_bridge.setOnline(true);applyPendingLocal();drainNetwork();return;
    }
    if(op=="lwt"){
        if(g_mqttClient.up)frames.push_back(g_mqttClient.will);
        g_mqttClient.up=false;s_bridge.setOnline(false);return;
    }
    if(op=="keepalive"){publishKeepAlive(snapshot(hostMs));return;}
    if(op=="rx"){
        if(!g_mqttClient.up)return;
        if(!j["topic"].is<const char*>()||!j["wire"].is<const char*>())throw std::runtime_error("need topic and wire strings");
        std::string t=j["topic"].as<std::string>(),w=j["wire"].as<std::string>();
        mqttCallback(t.data(),reinterpret_cast<byte*>(w.data()),static_cast<unsigned>(w.size()));
        applyPendingLocal();drainNetwork();return;
    }
    if(op=="button"){
        const JsonVariantConst p=j["pressMs"];
        if(!p.isNull() && (!p.is<uint32_t>() || p.as<uint32_t>()>60000U))
            throw std::runtime_error("pressMs must be an integer in [0,60000]");
        const uint32_t duration=p.isNull()?80U:p.as<uint32_t>();
        const uint32_t settle=static_cast<uint32_t>(DEBOUNCE_DELAY_MS)+1;
        hostButtonState=LOW; loop();
        // Drive actual levels and run both sides of the production debounce;
        // a tap at/below the real threshold deliberately does not count.
        if(duration>=settle){hostMs+=settle; loop(); hostMs+=duration-settle;}
        else hostMs+=duration;
        loop(); hostButtonState=HIGH; loop();
        hostMs+=settle; loop(); drainNetwork(); return;
    }
    if(op=="sample"){
        // Injection point: one completed physical scan. Real loop() performs
        // qualification/debounce, EMA, FSM, snapshot/event ordering and serialization.
        hostMq2={j["ppm"] | 0.f,j["ppm"].is<float>()};
        hostDhtOk=j["temp"].is<float>() && j["hum"].is<float>();
        hostTemp=j["temp"] | 0.f;hostHum=j["hum"] | 0.f;
        g_lastSample=hostMs-static_cast<uint32_t>(SAMPLE_MS);
        // DHT is independently polled by the unchanged firmware loop. Do not force
        // its debounce/recovery on every 2s MQ-2 tick (DHT cadence is 5s).
        loop();drainNetwork();return;
    }
    if(op=="tick"){loop();drainNetwork();return;}
    if(op=="history"){historyReplay(j);return;}
    if(op=="flush"){flushOfflineBuffer(g_mqttClient,hostMs,formatErrorCount);return;}
    if(op!="oracle")throw std::runtime_error("unknown operation");
}
static void inspect(JsonObject o){
    o["state"]=getFsmStateString(g_fsm.state);o["fan"]=g_out.fanOn;
    o["buzzer"]=g_out.buzzer!=BUZZ_OFF;o["evac"]=g_fsm.crossZoneEvac;
    o["manual"]=g_fsm.manualMode;o["latched"]=g_fsm.alarmLatched;o["muted"]=g_out.buzzerMuted;
    o["testing"]=buzzerTestActive(hostMs);o["hz"]=s_on?s_freq:0;
    o["alarm_th"]=g_th.alarm;o["safe_th"]=g_th.safe;o["ms"]=hostMs;
    if(g_mq2h.sampleValid) o["ppm"]=g_ppm; else o["ppm"]=nullptr;
    if(s_dhtValid){o["temp"]=g_temp; o["hum"]=g_hum;}
    else {o["temp"]=nullptr; o["hum"]=nullptr;}
    o["mqValid"]=g_mq2h.sampleValid;o["dhtValid"]=s_dhtValid;
    o["historyCount"]=getOfflineBufferCount();o["formatErrors"]=formatErrorCount;
}
int main(){
    reset(0x1234ABCD);std::string line;
    while(std::getline(std::cin,line)){
        frames.clear();JsonDocument in,out;
        try{
            if(line.size()>16384 || deserializeJson(in,line) || !in.is<JsonObject>())throw std::runtime_error("invalid control JSON");
            dispatch(in.as<JsonObjectConst>());out["ok"]=true;
            JsonArray a=out["frames"].to<JsonArray>();
            for(auto& f:frames){JsonObject r=a.add<JsonObject>();r["topic"]=f.topic;r["wire"]=f.wire;r["qos"]=f.qos;r["retain"]=f.retain;}
            inspect(out["oracle"].to<JsonObject>());
        }catch(const std::exception& e){out.clear();out["ok"]=false;out["error"]=e.what();}
        serializeJson(out,std::cout);std::cout<<std::endl;
    }
}
