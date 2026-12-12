/**
 * @file main.cpp
 * @brief Chuong trinh dieu khien chinh (Main Application Orchestrator)
 * @details De tai 04: He thong bao khoi canh bao som - Nhom 04 (N09)
 *          Kien truc Lean & Clean Code: JsonDocument cap phat heap tam theo RAII trong tung handler, giai phong khi thoat ham; gioi han boi buffer mang (512B) va payload (432B).
 */

#include <Arduino.h>
#include <type_traits>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <esp_heap_caps.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include "mqtt_bounds.h"

#include "config.h"
#include "offline_buffer.h"
#include "sensors.h"
#include "fsm.h"
#include "backoff.h"
#include "command_v2.h"
#include "net_bridge.h"
#include "bounded_net_client.h"

// ============================================================================
// GLOBAL STATE & SYSTEM CONTEXT
// ============================================================================
static SensorConfig g_cfg = {
  5.0f,     // vccSensor
  10.0f,    // rlKOhm
  1.0f,     // curveA
  1.0f,     // curveB
  200.0f,   // calibPoint1
  1000.0f   // calibPoint2
};

static Thresholds   g_th  = makeThresholds(DEFAULT_ALARM_PPM_DAY);
static FsmContext   g_fsm = {};
static FsmInput     g_in  = {};
static FsmOutput    g_out = {};
static EmaFilter    g_ema = {};
static Mq2Health    g_mq2h = {};
static DhtHealth    g_dhth = {};

static float        g_r0          = 10.0f;
static float        g_ppm         = 0.0f;
static float        g_temp        = 28.0f;
static float        g_hum         = 65.0f;

// Simulation flags for fault injection sandbox
static bool g_simMq2 = false;
static bool g_simDht = false;

// Session & Client Identity
static char g_sessionKey[40] = "SK_SESSION_DEFAULT_N09";
static char g_clientId[40]   = "";
static char g_macAddress[20] = "";

// Timers
static uint32_t g_lastSample    = 0;
static uint32_t g_lastDht       = 0;
static uint32_t g_lastHeartbeat = 0;

// Network backoff & non-blocking state
static ExponentialBackoff s_wifiBackoff;
static ExponentialBackoff s_mqttBackoff;
static uint32_t s_wifiEnd     = 0;
static uint32_t s_wifiBegin   = 0;
static uint32_t s_mqttTry     = 0;
static bool     s_wifiBusy    = false;

// Button debounce
static bool     g_lastButtonState   = HIGH;
static bool     g_stableButtonState = HIGH;
static uint32_t g_lastDebounceTime  = 0;

// Network clients
static WiFiClient   g_espClient;
static BoundedNetClient g_boundedClient(g_espClient);
static PubSubClient g_mqttClient(g_boundedClient);
// MQTT/JSON/session and retry state below are only accessed by netTask.
static uint32_t droppedOversizeCount = 0, formatErrorCount = 0;
static bool s_dhtValid = false;
// Formatting failure suppresses the complete publication; never send a prefix.
template<typename... Args>
static bool formatWire(char* dst, size_t n, const char* fmt, Args... args) {
  if (mqttbounds::checkedFormat(dst, n, fmt, args...)) return true;
  ++formatErrorCount;
  return false;
}

// All local sensor/FSM/cache fields are owned by the Arduino task (CPU1).
// This is the only cross-core state. Lock bodies copy bounded value types;
// never call a driver, allocator, clock, formatter, Serial or network under lock.
namespace cmd=commandv2;
namespace nb=netbridge;
static portMUX_TYPE s_bridgeMux=portMUX_INITIALIZER_UNLOCKED;
static nb::Bridge s_bridge;
static nb::Snap s_status;
struct LocalDiag { uint32_t maxLoopMs=0, freeStack=0; };
static LocalDiag s_diag;
template<class F> static inline auto locked(F f)->decltype(f()) {
  portENTER_CRITICAL(&s_bridgeMux);
  if constexpr (std::is_void<decltype(f())>::value) { f(); portEXIT_CRITICAL(&s_bridgeMux); return; }
  else { const auto copy=f(); portEXIT_CRITICAL(&s_bridgeMux); return copy; }
}
static cmd::Schedule g_schedule=cmd::Schedule::Day;
static bool g_scheduleLockedByCommand=false;
static cmd::Cache g_commandCache;
static history::IdSource g_ids;
static constexpr uint32_t kNetStackBytes=8192;
static_assert(ARDUINO_RUNNING_CORE==1,"Local control requires the dual-core ESP32 Arduino loop on core 1");
static_assert(sizeof(StackType_t)==1,"ESP-IDF task stack sizes are in bytes");
alignas(16) static StackType_t s_netStack[kNetStackBytes];
static StaticTask_t s_netTaskControl;

static nb::Snap snapshot(uint32_t now) {
  nb::Snap s{}; s.sampledMs=now; s.ppm=g_ppm; s.temp=g_temp; s.hum=g_hum; s.th=g_th;
  s.state=g_fsm.state; s.fan=g_out.fanOn; s.buzzer=g_out.buzzer!=BUZZ_OFF;
  s.muted=g_out.buzzerMuted; s.manual=g_fsm.manualMode; s.mqValid=g_mq2h.sampleValid;
  s.dhtValid=s_dhtValid; s.mqFault=g_mq2h.fault; s.dhtFault=g_dhth.fault;
  return s;
}
static cmd::Ack actualAck(cmd::Kind k,const cmd::Decision& d) {
  return cmd::snapshot(k,d,g_fsm,g_out,g_th,g_schedule,buzzerTestActive(millis()));
}
static void queueReply(const cmd::Ack& ack,const char* id=nullptr,bool unsolicited=false) {
  nb::Reply r{}; r.ack=ack;
  if(cmd::validId(id)) strcpy(r.id,id);
  locked([&]{return unsolicited?s_bridge.unsolicited(r):s_bridge.reply(r);});
}
static void recompute(bool fresh) {
  const SystemState prior=g_fsm.state;
  const uint32_t now=millis();
  g_in={g_ppm,g_mq2h.fault,g_dhth.fault,now,g_mq2h.sampleValid,fresh};
  g_out=fsmStep(g_fsm,g_in,g_th);
  fanApply(g_out.fanOn); buzzerTick(g_out.buzzer,now);
  if((prior!=STATE_ALARM && g_fsm.state==STATE_ALARM) ||
     (fresh && prior==STATE_ALARM && g_fsm.state==STATE_COOLDOWN)) {
    nb::Snap s=snapshot(now); s.id=g_ids.next();
    locked([&]{return s_bridge.event(s);});
  }
}
static void applyInbound(const nb::Input& v) {
  if(v.op==nb::Op::BadJson) {
    recompute(false);
    queueReply(actualAck(v.cmd,{cmd::Result::BadPayload,"JSON_PARSE_ERROR",cmd::Source::Manual}));
    return;
  }
  const char* id=v.id[0]?v.id:nullptr;
  const cmd::Request request{v.cmd,v.action,id,v.source,v.reason,v.cmdClass,v.valid};
  if(const cmd::Entry* e=g_commandCache.find(id)) {
    if(e->ack.kind==v.cmd) queueReply(e->ack,id);
    else queueReply(actualAck(v.cmd,{cmd::Result::BadPayload,"CMD_ID_CONFLICT",cmd::sourceFor(request)}),id);
    return;
  }
  const auto decision=cmd::apply(request,g_fsm,g_th,g_schedule,millis(),g_scheduleLockedByCommand);
  switch(decision.effect) {
    case cmd::Effect::BuzzerTest: buzzerTest(millis()); break;
    case cmd::Effect::FaultMq2: g_simMq2=true; mq2Update(g_mq2h,0,true,MQ2_ENTER_N,MQ2_EXIT_N); break;
    case cmd::Effect::FaultDht: g_simDht=true; s_dhtValid=false; dhtOnRead(g_dhth,false,g_temp,true); break;
    case cmd::Effect::FaultClear: g_simMq2=false; g_simDht=false; break;
    default: break;
  }
  recompute(false);
  const auto ack=actualAck(v.cmd,decision); g_commandCache.remember(id,ack); queueReply(ack,id);
}

// Independent recovery slots never spend a command/reply credit. Merge by
// arrival (including earlier schedulers); at most 1 generic and 2 system ops per pass.
static bool applyPendingLocal() {
  bool changed=false, servedCommand=false, servedAuth=false, servedOnline=false;
  for(uint8_t turn=0; turn<3; ++turn) {
    nb::Input input{}; nb::AuthUpdate auth{}; nb::Generation online=0;
    const auto lane=locked([&]{
      const auto next=s_bridge.nextLocalLane();
      if(next==nb::Lane::Command && !servedCommand) s_bridge.takeInput(input);
      else if(next==nb::Lane::Auth && !servedAuth) s_bridge.takeAuth(auth);
      else if(next==nb::Lane::Online && !servedOnline) s_bridge.takeOnlineReady(online);
      else return nb::Lane::None;
      return next;
    });
    if(lane==nb::Lane::None) break;
    changed=true;
    if(lane==nb::Lane::Command) { servedCommand=true; applyInbound(input); continue; }
    if(lane==nb::Lane::Auth) {
      servedAuth=true;
      if(auth.hasThreshold) cmd::applyAuthThreshold(g_th,g_schedule,g_scheduleLockedByCommand,auth.threshold);
    } else servedOnline=true;
    recompute(false); // never synthesize a fresh MQ-2 sample
    const auto ack=actualAck(cmd::Kind::System,{cmd::Result::Accepted,
            lane==nb::Lane::Auth?"AUTH_PASS":"ONLINE_READY",cmd::Source::Auto});
    locked([&]{return lane==nb::Lane::Auth ? s_bridge.setAuthAck(auth.generation,ack)
                                           : s_bridge.setOnlineAck(online,ack);});
  }
  return changed;
}

// Network task only from here down to the local button adapter.
static bool rememberRecord(const nb::Snap& s,const char* type) {
  return pushOfflineRecord(s.id,s.sampledMs/1000,s.ppm,s.temp,s.hum,s.fan,s.buzzer,
                           getFsmStateString(s.state),type,s.mqValid,s.dhtValid);
}
static bool publishRoutes(const char* legacy, const char* scoped, const char* json) {
  if (!g_boundedClient.ok() || !g_mqttClient.connected()) return false;
  const bool legacySent = !IS_PRIMARY_NODE || g_mqttClient.publish(legacy, json);
  const bool scopedSent = g_boundedClient.ok() && g_mqttClient.publish(scoped, json);
  return legacySent && scopedSent && g_boundedClient.ok(); // local write only; QoS 0 has no remote ACK
}
static void publishTelemetry(const nb::Snap& s) {
  const history::Identity id=s.id;
  if (!id.seq) { ++formatErrorCount; return; }
  if(s.offline || !g_mqttClient.connected()){ rememberRecord(s,"TELEMETRY"); return; }
  char ppm[24], temp[24], hum[24];
  if (!history::number(ppm,sizeof(ppm),s.mqValid,s.ppm) ||
      // Legacy Web parses these two fields unconditionally. Keep finite last-known
      // temperature/humidity; the quality flag says whether they are current.
      !history::number(temp,sizeof(temp),true,s.temp) ||
      !history::number(hum,sizeof(hum),true,s.hum)) { ++formatErrorCount; return; }

  char payload[mqttbounds::kPayloadMax+1];
  if (!formatWire(payload, sizeof(payload),
    "{\"device_id\":\"%s\",\"uptime_s\":%lu,\"mq2_ppm\":%s,\"mq2_valid\":%s,\"temp\":%s,\"hum\":%s,\"dht_valid\":%s,\"fan\":\"%s\",\"buzzer\":\"%s\",\"buzzer_muted\":%s,\"mode\":\"%s\",\"fsm_state\":\"%s\",\"alarm_th\":%.1f,\"safe_th\":%.1f}",
    DEVICE_ID, static_cast<unsigned long>(s.sampledMs/1000), ppm, s.mqValid?"true":"false", temp, hum,
    s.dhtValid?"true":"false",s.fan?"ON":"OFF",s.buzzer?"ON":"OFF",
    s.muted?"true":"false",s.manual?"MANUAL":"AUTO",getFsmStateString(s.state),
    s.th.alarm,s.th.safe)) return;
  if (!publishRoutes(TOPIC_TELEMETRY,TOPIC_V2_TELEMETRY,payload)) rememberRecord(s,"TELEMETRY");
}
static bool deliverEvent(const nb::Snap& s,bool& historyOnly) {
  const bool critical=s.state==STATE_ALARM;
  const history::Identity id=s.id;
  const char* kind = critical ? "SMOKE_ALARM" : "SMOKE_SAFE";
  if(historyOnly || s.offline || !g_mqttClient.connected()) { historyOnly=true; return rememberRecord(s,kind); }
  char payload[mqttbounds::kPayloadMax+1], key[64];
  if (!history::formatEventId(key,sizeof(key),DEVICE_ID,id)) { ++formatErrorCount; return true; }
  if (!formatWire(payload,sizeof(payload),
    "{\"device_id\":\"%s\",\"uptime_s\":%lu,\"event\":\"%s\",\"severity\":\"%s\",\"ppm\":%.1f,\"threshold\":%.1f,\"msg\":\"%s\","
    "\"schema_ver\":2,\"boot_id\":\"%08lX\",\"seq\":%llu,\"event_id\":\"%s\",\"event_type\":\"%s\"}",
    DEVICE_ID,static_cast<unsigned long>(s.sampledMs/1000),critical?"SMOKE_ALERT":"SMOKE_SAFE",critical?"CRITICAL":"NORMAL",
    s.ppm,critical?s.th.alarm:s.th.safe,critical?"CANH BAO: Khoi vuot nguong! Coi va Quat da bat!":"AN TOAN: Nong do khoi da ve muc an toan. Bat dau Purge 30s.",
    static_cast<unsigned long>(id.boot),static_cast<unsigned long long>(id.seq),key,kind)) return true;
  if (publishRoutes(TOPIC_EVENT_ALARM,TOPIC_V2_ALARM,payload)) return true;
  historyOnly=true; return rememberRecord(s,kind);
}
static bool publishAuthRequest() {
  if (!g_mqttClient.connected()) return false;

  char payload[256];
  if (!formatWire(payload, sizeof(payload),
    "{\"msg_id\":\"REQ-AUTH-%04lu\",\"device_id\":\"%s\",\"mac_address\":\"%s\",\"secret_token\":\"HUIT_IOT_SECURE_TOKEN_N09\",\"timestamp\":%lu}",
    millis() / 1000,
    DEVICE_ID,
    g_macAddress,
    millis() / 1000
  )) return false;

  return g_mqttClient.publish(TOPIC_V2_AUTH_REQ, payload, true); // retain on the existing wire contract
}
static void publishKeepAlive(const nb::Snap& s) {
  if (!g_mqttClient.connected()) return;

  const char* statusStr = (s.state == STATE_FAULT || s.mqFault) ? "FAULT" : (s.dhtFault ? "DEGRADED" : "HEALTHY");
  char payload[256];
  if (!formatWire(payload, sizeof(payload),
    "{\"session_key\":\"%s\",\"device_id\":\"%s\",\"uptime_s\":%lu,\"uptime_sec\":%lu,\"free_heap_bytes\":%lu,\"wifi_rssi_dbm\":%d,\"status\":\"%s\",\"fsm_state\":\"%s\"}",
    g_sessionKey,
    DEVICE_ID,
    millis() / 1000,
    millis() / 1000,
    static_cast<unsigned long>(ESP.getFreeHeap()),
    static_cast<int>(WiFi.RSSI()),
    statusStr,
    getFsmStateString(s.state)
  )) return;

  if (IS_PRIMARY_NODE) {
    g_mqttClient.publish(TOPIC_KEEP_ALIVE_V1, payload);
  }
  g_mqttClient.publish(TOPIC_V2_KEEP_ALIVE, payload);
}

static bool admit(const nb::Input& v) { return locked([&]{return s_bridge.admit(v);}); }
static void onAuthResponse(JsonObjectConst doc) {
  const JsonString status=doc["status"].as<JsonString>();
  if(status.size()!=4 || memcmp(status.c_str(),"PASS",4)!=0) return;
  const JsonString token=doc["session_key"].as<JsonString>();
  const char* key=token.c_str();
  if(!key || !token.size() || token.size()>=sizeof(g_sessionKey) || strlen(key)!=token.size()) return;
  // Keys are embedded in the legacy keep-alive JSON. Reject unrepresentable
  // tokens as a whole instead of truncating a key or interpolating raw JSON.
  for (const unsigned char* c=reinterpret_cast<const unsigned char*>(key); *c; ++c)
    if (*c < 0x20 || *c == '"' || *c == '\\') return;
  auto threshold = doc["config"]["alarm_threshold_ppm"];
  if (!threshold.isUnbound() && (!threshold.is<float>() || !isfinite(threshold.as<float>()))) return;
  const bool hasThreshold=threshold.is<float>();
  const float ppm=hasThreshold ? threshold.as<float>() : 0.0f;
  // Both operations are synchronous on CPU0. Only numeric configuration crosses cores.
  memcpy(g_sessionKey,key,token.size()+1);
  locked([&]{return s_bridge.setAuth(hasThreshold,ppm);});
}
static const char* field(JsonObjectConst obj, const char* key, bool& valid) {
  const JsonVariantConst value=obj[key];
  if (value.isUnbound()) return nullptr;
  if (!value.is<const char*>()) { valid=false; return nullptr; }
  return value.as<const char*>();
}

template<size_t N> static bool copyField(char (&dst)[N],const char* src) {
  if(!src) return true;
  const size_t n=strlen(src);
  if(n>=N) return false;
  memcpy(dst,src,n+1); return true;
}
static void handleCommand(cmd::Kind kind, JsonObjectConst obj) {
  bool valid = true;
  const char* actionKey = kind == cmd::Kind::Fault ? "type" :
                          (kind == cmd::Kind::Mode || kind == cmd::Kind::Scheduler) ? "mode" : "action";
  const char* action = field(obj,actionKey,valid);
  if (!action) {
    const char* alias = kind==cmd::Kind::Fault ? "fault" : kind==cmd::Kind::Mode ? "action" : "cmd";
    action=field(obj,alias,valid);
  }
  const char* id = field(obj,"cmd_id",valid);
  const char* source = field(obj,"source_mode",valid);
  const char* reason = field(obj,"reason",valid);
  const char* cmdClass = field(obj,"cmd_class",valid);
  valid = valid && (!id || cmd::validId(id)) && (!source || *source);
  nb::Input v{}; v.cmd=kind;
  v.valid=valid && copyField(v.id,id);
  // Preserve valid correlation IDs even for a rejected typed payload.
  if(id && cmd::validId(id)) strcpy(v.id,id);
  if(!copyField(v.action,action)) strcpy(v.action,"UNKNOWN");
  if(!copyField(v.source,source)) v.valid=false;
  // Only these classifications affect legacy fallback; arbitrary metadata
  // in the bounded JSON is not copied to local or echoed.
  if(cmd::eq(reason,"RULE_1_REAL_FIRE") || cmd::eq(reason,"RULE_2_LOW_HEAT_SMOKE")) copyField(v.reason,reason);
  if(cmd::eq(cmdClass,cmd::kEvac)) copyField(v.cmdClass,cmdClass);
  admit(v);
}
static void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if(!g_boundedClient.ok()) return;
  using mqttbounds::Ingress;
  using mqttbounds::Route;
  char message[mqttbounds::kPayloadMax+1];
  const auto result = mqttbounds::copyValidated(topic,payload,length,message);
  if (result == Ingress::Oversize) { ++droppedOversizeCount; return; }
  if (!topic) return;
  // Resolve the full topic while the callback buffer is valid; enqueue only owned values.
  const Route route = mqttbounds::route(topic,DEVICE_ID,TOPIC_V2_CMD_FILTER,IS_PRIMARY_NODE);
  if (route == Route::Unknown) return;
  cmd::Kind kind=cmd::Kind::System;
  switch (route) {
    case Route::Fan: kind=cmd::Kind::Fan; break;
    case Route::Buzzer: kind=cmd::Kind::Buzzer; break;
    case Route::Mode: kind=cmd::Kind::Mode; break;
    case Route::Scheduler: kind=cmd::Kind::Scheduler; break;
    case Route::Fault: kind=cmd::Kind::Fault; break;
    default: break;
  }
  JsonDocument doc;
  if (result != Ingress::Ok || deserializeJson(doc,message) || !doc.is<JsonObject>()) {
    if (route != Route::Auth)
      { nb::Input v{}; v.op=nb::Op::BadJson; v.cmd=kind; admit(v); }
    return;
  }
  const JsonObjectConst obj=doc.as<JsonObjectConst>();
  bool valid=true;
  const char* target=field(obj,"device_id",valid);
  if (!valid || (target && strcmp(target,DEVICE_ID)!=0)) return;
  if (route==Route::Auth) onAuthResponse(obj);
  else handleCommand(kind,obj);
}
static bool buttonTick(uint32_t now, bool& silenced) {
  bool pressed = false;
  const bool reading = digitalRead(PIN_BUTTON);
  if (reading != g_lastButtonState) g_lastDebounceTime = now;
  if (now - g_lastDebounceTime > DEBOUNCE_DELAY_MS && reading != g_stableButtonState) {
    g_stableButtonState = reading;
    if (reading == LOW) { silenced = cmdLocalButton(g_fsm, now); pressed = true; }
  }
  g_lastButtonState = reading;
  return pressed;
}
static bool mqttConnect() {
  Serial.print(F("[MQTT] Connecting to Broker "));
  Serial.println(MQTT_BROKER);

  char lwtMsg[128];
  if (!formatWire(lwtMsg, sizeof(lwtMsg), "{\"device_id\":\"%s\",\"status\":\"offline\",\"eventType\":\"LWT\"}", DEVICE_ID)) return false;
  if (g_mqttClient.connect(g_clientId, TOPIC_LWT, 1, true, lwtMsg) && g_boundedClient.ok()) {
    Serial.println(F("[MQTT] >>> CONNECTED SUCCESSFULLY! <<<"));

    char onlineMsg[96];
    // A local write is not a broker ACK. Do not announce readiness when any
    // required handshake frame failed; an abrupt close keeps the LWT effective.
    const bool sent=formatWire(onlineMsg,sizeof(onlineMsg),"{\"device_id\":\"%s\",\"status\":\"online\"}",DEVICE_ID)
      && g_mqttClient.publish(TOPIC_LWT,onlineMsg,true)
      && (!IS_PRIMARY_NODE || g_mqttClient.subscribe("Nhom09/smoke/cmd/#",1))
      && g_mqttClient.subscribe(TOPIC_V2_AUTH_RESP,1)
      && g_mqttClient.subscribe(TOPIC_V2_CMD_FILTER,1)
      && publishAuthRequest();
    if(!sent || !g_boundedClient.ok() || !g_mqttClient.connected()) {
      g_boundedClient.stop(); return false;
    }
    locked([]{return s_bridge.setOnlineReady();});
    return true;
  } else {
    Serial.printf("[MQTT] Connection failed, rc=%d\r\n", g_mqttClient.state());
    return false;
  }
}
// True only after a separate connect operation; don't start a new I/O pass
// inside the connect attempt, or reset the deadline during a read.
static bool netTick(uint32_t now) {
  if (WiFi.status() != WL_CONNECTED) {
    locked([]{s_bridge.setOnline(false);return true;});
    if (!s_wifiBusy) {
      if (now - s_wifiEnd >= s_wifiBackoff.currentMs) {
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASS);
        s_wifiBusy = true;
        s_wifiBegin = now;
      }
    } else if (now - s_wifiBegin >= WIFI_ATTEMPT_TIMEOUT_MS) {
      s_wifiBusy = false;
      s_wifiEnd = now;
      s_wifiBackoff.fail();
    }
    return false;
  }

  s_wifiBusy = false;
  s_wifiBackoff.reset();

  if (g_mqttClient.connected()) {
    if(g_boundedClient.ok()) g_mqttClient.loop();
    return false;
  }

  // Mark new samples offline before a potentially long DNS/TCP/CONNACK wait.
  locked([]{s_bridge.setOnline(false);return true;});
  if (now - s_mqttTry >= s_mqttBackoff.currentMs && g_boundedClient.ok()) {
    g_boundedClient.endBudget();
    g_mqttClient.setSocketTimeout(1);
    g_boundedClient.beginConnect();
    const bool connected = mqttConnect();
    g_boundedClient.endBudget();
    s_mqttTry = millis(); // backoff starts after the attempt, not before it
    if (connected) {
      s_mqttBackoff.reset();
    } else {
      s_mqttBackoff.fail();
    }
    return true;
  }
  return false;
}

static void drainNetwork() {
  // Prioritize the two latest status snapshots. A failed route retains its ACK;
  // formatting and I/O happen outside the lock, then finish checks generation.
  if(g_mqttClient.connected()) {
    auto send=[](const cmd::Ack& a) {
      char json[mqttbounds::kPayloadMax+1];
      if(!cmd::formatAck(json,sizeof(json),DEVICE_ID,nullptr,a)) { ++formatErrorCount; return false; }
      return publishRoutes(TOPIC_STATUS,TOPIC_V2_STATUS,json);
    };
    nb::deliverSystemAck([](nb::SystemAck& a){return locked([&]{return s_bridge.peekAuthAck(a);});},send,
                         [](nb::Generation g){return locked([&]{return s_bridge.finishAuthAck(g);});});
    nb::deliverSystemAck([](nb::SystemAck& a){return locked([&]{return s_bridge.peekOnlineAck(a);});},send,
                         [](nb::Generation g){return locked([&]{return s_bridge.finishOnlineAck(g);});});
  }
  // The regular event consumer is unique. Producers cannot replace a pending head.
  static bool headHistoryOnly=false;
  nb::Snap s{};
  if(locked([&]{return s_bridge.peekEvent(s);}) && deliverEvent(s,headHistoryOnly)) {
    locked([&]{s_bridge.finishEvent();return true;}); headHistoryOnly=false;
  }
  if(g_mqttClient.connected()) {
    nb::Reply r{};
    if(locked([&]{return s_bridge.peekReply(r);})) {
      char json[mqttbounds::kPayloadMax+1];
      const bool ok=cmd::formatAck(json,sizeof(json),DEVICE_ID,r.id[0]?r.id:nullptr,r.ack);
      if(!ok) ++formatErrorCount;
      // Retry if local socket write failed. Dual route QoS0 may duplicate on retry.
      if(!ok || publishRoutes(TOPIC_STATUS,TOPIC_V2_STATUS,json))
        locked([&]{s_bridge.finishReply();return true;});
    }
    flushOfflineBuffer(g_mqttClient,millis(),formatErrorCount);
  }
  if(locked([&]{return s_bridge.takeTelemetry(s);})) publishTelemetry(s);
}
static void netTask(void*) {
  // Static task/stack have application lifetime; no actuator touched on any exit.
  if(!g_mqttClient.setBufferSize(mqttbounds::kPacketBytes) ||
     !formatWire(g_clientId,sizeof(g_clientId),"%s%04X",MQTT_CLIENT_PREFIX,(uint16_t)esp_random())) {
    Serial.println(F("[MQTT] Buffer/ID unavailable; network stopped, local control remains active."));
    vTaskDelete(nullptr); return;
  }
  WiFi.mode(WIFI_STA);
  strncpy(g_macAddress,WiFi.macAddress().c_str(),sizeof(g_macAddress)-1);
  WiFi.begin(WIFI_SSID,WIFI_PASS);
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  g_espClient.setConnectionTimeout(500);
#endif
  g_espClient.setTimeout(2);
  g_mqttClient.setServer(MQTT_BROKER,MQTT_PORT);
  g_mqttClient.setCallback(mqttCallback);
  // PubSubClient 2.8 consults its timeout on every wait iteration. Make its
  // internal wait unwind on a budget abort as well as closing the socket.
  g_boundedClient.setAbortHook([]{g_mqttClient.setSocketTimeout(0);});
  initOfflineBuffer();
  for(;;) {
    g_mqttClient.setSocketTimeout(1);
    g_boundedClient.beginIO();
    const uint32_t now=millis();
    if(netTick(now)) { vTaskDelay(1); continue; } // connect budget ended
    const bool connected=WiFi.status()==WL_CONNECTED && g_mqttClient.connected();
    locked([&]{s_bridge.setOnline(connected);return true;});
    drainNetwork();
    if(now-g_lastHeartbeat>=HEARTBEAT_INTERVAL_MS) {
      g_lastHeartbeat=now;
      const auto s=locked([]{return s_status;}); publishKeepAlive(s);
      const auto diag=locked([]{return s_diag;});
      struct Drops {uint32_t inputs,events,tele,acks;};
      const auto drops=locked([]{return Drops{s_bridge.inputFull,s_bridge.eventFull,s_bridge.coalesced,s_bridge.replyFull};});
      Serial.printf("[DIAG] minHeap=%lu largestInternal8=%lu loopStackFreeBytes=%lu netStackFreeBytes=%lu maxLoopMs=%lu oversize=%lu formatErrors=%lu historyFull=%lu inFull=%lu eventFull=%lu coalesced=%lu ackFull=%lu netBudgetAborts=%lu idleYields=%lu\n",
        (unsigned long)ESP.getMinFreeHeap(),(unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT),
        (unsigned long)diag.freeStack,(unsigned long)uxTaskGetStackHighWaterMark(nullptr),(unsigned long)diag.maxLoopMs,
        (unsigned long)droppedOversizeCount,(unsigned long)formatErrorCount,(unsigned long)getOfflineOverflowCount(),
        (unsigned long)drops.inputs,(unsigned long)drops.events,(unsigned long)drops.tele,(unsigned long)drops.acks,
        (unsigned long)g_boundedClient.abortCount(),(unsigned long)g_boundedClient.idleYieldCount());
    }
    g_boundedClient.endBudget();
    vTaskDelay(1); // yield CPU0 even if all queues stay busy
  }
}
void setup() {
  Serial.begin(115200);
  pinMode(PIN_BUTTON,INPUT_PULLUP); initActuators(); initSensors();
  g_ids.boot=esp_random(); calibrateMQ2(g_cfg,g_r0); recompute(false);
  s_status=snapshot(millis()); // before task creation, no concurrent access
  if(!xTaskCreateStaticPinnedToCore(netTask,"smoke-net",kNetStackBytes,nullptr,tskIDLE_PRIORITY,s_netStack,&s_netTaskControl,0))
    Serial.println(F("[MQTT] Network task unavailable; local control only."));
}
void loop() {
  const uint32_t now = millis();
  const SystemState previous=g_fsm.state;
  bool silenced = false;
  const bool buttonPressed = buttonTick(now, silenced);

  const bool measured = now - g_lastSample >= SAMPLE_MS;
  bool fresh = false;
  if (measured) {
    g_lastSample = now;
    const Mq2Sample sample = readMQ2Sample(g_cfg,g_r0);
    fresh = acceptMq2Sample(g_mq2h,g_ema,sample,g_simMq2,MQ2_ENTER_N,MQ2_EXIT_N);
    if (fresh) g_ppm = g_ema.value;
  }
  if (now - g_lastDht >= DHT_POLL_INTERVAL_MS) {
    g_lastDht = now;
    float t, h;
    const bool ok = readDHT(t,h) && isfinite(t) && isfinite(h) &&
                    t >= -10.0f && t <= 85.0f && h >= 0.0f && h <= 100.0f;
    dhtOnRead(g_dhth, ok, ok ? t : 0.0f, g_simDht);
    s_dhtValid = ok && !g_simDht && !g_dhth.fault;
    if (s_dhtValid) { g_temp=t; g_hum=h; }
  }
  // Safety I/O runs before queued control, never waiting for a network result.
  recompute(fresh);
  if(buttonPressed) queueReply(actualAck(cmd::Kind::Button,
      {silenced?cmd::Result::LocalSilence:cmd::Result::Accepted,
       silenced?"LOCAL_SILENCE_60S":(g_fsm.manualFan?"FAN_ON":"FAN_OFF"),cmd::Source::Manual}),nullptr,true);
  const bool inbound=applyPendingLocal();
  if(measured || inbound || buttonPressed || previous!=g_fsm.state) {
    nb::Snap s=snapshot(now);
    if(measured) s.id=g_ids.next();
    locked([&]{s_status=s; if(measured) s_bridge.telemetry(s); return true;});
  }
  static uint32_t maxMs=0,lastDiag=0;
  if(now-lastDiag>=1000) {
    lastDiag=now; const uint32_t freeBytes=uxTaskGetStackHighWaterMark(nullptr);
    locked([&]{s_diag={maxMs,freeBytes};return true;});
  }
  const uint32_t duration=millis()-now;
  if(duration>maxMs) maxMs=duration;
}
