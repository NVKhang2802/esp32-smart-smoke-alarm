/**
 * @file app.js
 * @brief SMART FIRE SAFETY PLATFORM - TẦNG 4 APPLICATION JAVASCRIPT
 * @details Kiến trúc Lean & Clean Code:
 *          - Cached DOM Registry qua Proxy (Zero repeated getElementById)
 *          - Multi-Room V1 + V2 MQTT Router (P302/A01, P303/A02, P304/A03)
 *          - Read-Only SCADA Reflection + Rule 5 Cross-Zone Evacuation Display
 *          - Cross-Platform Test Bench (Publishes real Auth/Telemetry/LWT to EMQX)
 */

// =============================================================================
// 1. CONFIGURATION, ROOM CATALOG & RUNTIME STATE
// =============================================================================
const CONFIG = {
  brokerWss: "wss://broker.emqx.io:8084/mqtt",
  brokerWsBackup: "ws://broker.emqx.io:8083/mqtt",
  building: "HUIT_A",
  floor: "F03",
  authSecretToken: "HUIT_IOT_SECURE_TOKEN_N09",
  topics: {
    // V1 Legacy / Single-room compatibility (Primary A01)
    telemetry: "Nhom09/smoke/telemetry",
    eventAlarm: "Nhom09/smoke/event/alarm",
    statusAck: "Nhom09/smoke/status",
    lwt: "Nhom09/smoke/lwt",
    cmdFan: "Nhom09/smoke/cmd/fan",
    cmdBuzzer: "Nhom09/smoke/cmd/buzzer",
    cmdMode: "Nhom09/smoke/cmd/mode",
    cmdNight: "Nhom09/smoke/cmd/sensitivity",
    cmdInjectFault: "Nhom09/smoke/cmd/inject_fault",
    cmdScheduler: "Nhom09/smoke/cmd/scheduler",
    historySync: "Nhom09/smoke/history/sync",
    // V2 Enterprise Multi-Room & Rule 5 Cross-Zone Sync
    v2AuthReq: "Nhom09/smoke/v2/auth/request",
    v2AuthResp: "Nhom09/smoke/v2/auth/response/#",
    v2Telemetry: "Nhom09/smoke/v2/+/+/+/+/telemetry",
    v2Alarm: "Nhom09/smoke/v2/+/+/+/+/event/alarm",
    v2Status: "Nhom09/smoke/v2/+/+/+/+/status",
    v2KeepAlive: "Nhom09/smoke/v2/+/+/+/+/keep_alive",
    v2CmdAll: "Nhom09/smoke/v2/HUIT_A/F03/+/+/cmd/#"
  },
  thresholds: {
    alarmDay: 400.0,
    alarmNight: 350.0,
    safeDay: 300.0,
    safeNight: 250.0,
    crossZonePpm: 600.0,
    overheat: 55.0
  }
};

const ROOM_CATALOG = {
  ESP32_SMOKE_N09_A01: {
    deviceId: "ESP32_SMOKE_N09_A01",
    shortName: "ESP32_A01",
    room: "P302",
    zoneName: "Phòng Lab IoT",
    locationLabel: "Tầng 3 - P302 (Lab IoT)",
    mac: "24:6F:28:AB:CD:10",
    defaultPpm: 145.2,
    defaultTemp: 28.4,
    defaultHum: 62.8,
    zoneId: "zoneP302",
    nodeId: "mapNodeA01",
    badgeId: "mapNodeBadge",
    metricsId: "zoneP302Metrics",
    fanMarkerId: "mapFanMarker",
    fanIconId: "mapFanIcon"
  },
  ESP32_SMOKE_N09_A02: {
    deviceId: "ESP32_SMOKE_N09_A02",
    shortName: "ESP32_A02",
    room: "P303",
    zoneName: "Kho Hóa Chất",
    locationLabel: "Tầng 3 - P303 (Kho Hóa Chất)",
    mac: "24:6F:28:AB:CD:20",
    defaultPpm: 120.0,
    defaultTemp: 27.5,
    defaultHum: 58.0,
    zoneId: "zoneP303",
    nodeId: "mapNodeA02",
    badgeId: "mapNodeBadgeA02",
    metricsId: "zoneP303Metrics",
    fanMarkerId: "mapFanMarkerA02",
    fanIconId: "mapFanIconA02"
  },
  ESP32_SMOKE_N09_A03: {
    deviceId: "ESP32_SMOKE_N09_A03",
    shortName: "ESP32_A03",
    room: "P304",
    zoneName: "Khu Vực Bếp",
    locationLabel: "Tầng 3 - P304 (Khu Vực Bếp)",
    mac: "24:6F:28:AB:CD:30",
    defaultPpm: 125.0,
    defaultTemp: 28.0,
    defaultHum: 64.0,
    zoneId: "zoneP304",
    nodeId: "mapNodeA03",
    badgeId: "mapNodeBadgeA03",
    metricsId: "zoneP304Metrics",
    fanMarkerId: "mapFanMarkerA03",
    fanIconId: "mapFanIconA03"
  }
};

function createRoomState(meta) {
  return {
    deviceId: meta.deviceId,
    room: meta.room,
    zoneName: meta.zoneName,
    ppm: meta.defaultPpm,
    temp: meta.defaultTemp,
    hum: meta.defaultHum,
    fsmState: "SAFE",
    cooldownTimer: 0,
    fanState: false,
    fanMode: "AUTO",
    buzzerActive: false,
    buzzerMuted: false,
    isMuted: false,
    muteRemainingSec: 0,
    evacuating: false,
    authenticated: false,
    alarmThreshold: CONFIG.thresholds.alarmDay,
    safeThreshold: CONFIG.thresholds.safeDay,
    deviceOnline: true,
    hasLiveTelemetry: false,
    lastSeenTime: Date.now(),
    uptimeCounter: Math.floor(Date.now() / 1000) % 100000,
    health: {
      mq2: "OK",
      dht: "OK",
      watchdog: "OK",
      actuator: "OK"
    },
    history: {
      labels: [],
      ppmData: [],
      tempData: []
    }
  };
}

function buildInitialRooms() {
  const rooms = {};
  Object.values(ROOM_CATALOG).forEach((meta) => {
    rooms[meta.deviceId] = createRoomState(meta);
  });
  return rooms;
}

const STATE = {
  // Active room selection (defaults to primary P302 / A01)
  selectedDeviceId: "ESP32_SMOKE_N09_A01",
  rooms: buildInitialRooms(),

  // Cross-Zone Rule 5 State (driven by Node-RED CMD-ZONE-EVACUATION)
  crossZoneEvacuation: {
    active: false,
    sourceDeviceId: null,
    sourceRoom: null,
    targets: [],
    triggeredAt: 0
  },

  // Top-level mirrored fields for the currently selected room
  ppm: 145.2,
  temp: 28.4,
  hum: 62.8,
  fsmState: "SAFE",
  cooldownTimer: 0,
  fanState: false,
  fanMode: "AUTO",
  buzzerActive: false,
  buzzerMuted: false,
  isMuted: false,
  muteRemainingSec: 0,
  sensitivityMode: "DAY",
  alarmThreshold: 400.0,
  safeThreshold: 300.0,
  isConnected: false,
  deviceOnline: true,
  lastSeenTime: Date.now(),
  dataSource: "mqtt", // mqtt | sim
  userRole: "operator",
  health: {
    mq2: "OK",
    dht: "OK",
    watchdog: "OK",
    actuator: "OK"
  },
  history: {
    labels: [],
    ppmData: [],
    tempData: []
  },
  logs: []
};

// =============================================================================
// 2. DOM ELEMENT REGISTRY PROXY (O(1) CACHED LOOKUP)
// =============================================================================
const DOM = new Proxy({}, {
  get(target, id) {
    if (!target[id]) {
      target[id] = (typeof document !== "undefined" && document.getElementById)
        ? document.getElementById(id)
        : null;
    }
    return target[id];
  }
});

let mqttClient = null;
let telemetryChart = null;
let muteInterval = null;
let webAudioCtx = null;

// =============================================================================
// 3. ROOM STATE HELPERS
// =============================================================================
function getRoomMeta(deviceId) {
  return ROOM_CATALOG[deviceId] || {
    deviceId,
    shortName: deviceId,
    room: "P302",
    zoneName: "Khu vực giám sát",
    locationLabel: `Tầng 3 - ${deviceId}`,
    mac: "24:6F:28:AB:CD:10",
    defaultPpm: 140,
    defaultTemp: 28,
    defaultHum: 60
  };
}

function getOrCreateRoom(deviceId, roomCode) {
  const id = deviceId || "ESP32_SMOKE_N09_A01";
  if (!STATE.rooms[id]) {
    const meta = getRoomMeta(id);
    if (roomCode) meta.room = roomCode;
    STATE.rooms[id] = createRoomState(meta);
  }
  return STATE.rooms[id];
}

function syncSelectedRoomToTopState() {
  const room = getOrCreateRoom(STATE.selectedDeviceId);
  STATE.ppm = room.ppm;
  STATE.temp = room.temp;
  STATE.hum = room.hum;
  STATE.fsmState = room.fsmState;
  STATE.cooldownTimer = room.cooldownTimer;
  STATE.fanState = room.fanState;
  STATE.fanMode = room.fanMode;
  STATE.buzzerActive = room.buzzerActive;
  STATE.buzzerMuted = room.buzzerMuted;
  STATE.isMuted = room.isMuted;
  STATE.muteRemainingSec = room.muteRemainingSec;
  STATE.alarmThreshold = room.alarmThreshold;
  STATE.safeThreshold = room.safeThreshold;
  STATE.deviceOnline = room.deviceOnline;
  STATE.lastSeenTime = room.lastSeenTime;
  STATE.health = { ...room.health };
  STATE.history = room.history;
}

function selectRoom(deviceId) {
  if (!deviceId) return;
  getOrCreateRoom(deviceId);
  STATE.selectedDeviceId = deviceId;
  syncSelectedRoomToTopState();

  if (DOM.simTargetRoom) {
    DOM.simTargetRoom.value = deviceId;
  }

  if (telemetryChart) {
    telemetryChart.data.labels = STATE.history.labels;
    telemetryChart.data.datasets[0].data = STATE.history.ppmData;
    telemetryChart.data.datasets[1].data = STATE.history.tempData;
    telemetryChart.update("none");
  }

  updateUiFromState();
}

function buildV2Topic(deviceId, suffix) {
  const meta = getRoomMeta(deviceId);
  return `Nhom09/smoke/v2/${CONFIG.building}/${CONFIG.floor}/${meta.room}/${meta.deviceId}/${suffix}`;
}

function parseMqttTopic(topic) {
  if (typeof topic !== "string") return { version: "unknown", kind: "unknown" };
  const v2Prefix = "Nhom09/smoke/v2/";
  if (!topic.startsWith(v2Prefix)) {
    return { version: "v1", kind: topic };
  }

  if (topic.startsWith("Nhom09/smoke/v2/auth/response/")) {
    const parts = topic.slice(v2Prefix.length).split("/");
    return { version: "v2", kind: "auth_response", deviceId: parts[2] || null };
  }

  const parts = topic.slice(v2Prefix.length).split("/");
  if (parts.length >= 5) {
    return {
      version: "v2",
      building: parts[0],
      floor: parts[1],
      room: parts[2],
      deviceId: parts[3],
      kind: parts.slice(4).join("/")
    };
  }

  return { version: "v2", kind: "unknown" };
}

function pushRoomHistory(room, ppm, temp) {
  const nowStr = new Date().toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  room.history.labels.push(nowStr);
  room.history.ppmData.push(ppm);
  room.history.tempData.push(temp);

  if (room.history.labels.length > 25) {
    room.history.labels.shift();
    room.history.ppmData.shift();
    room.history.tempData.shift();
  }
}

function seedRoomHistories() {
  const now = new Date();
  Object.values(STATE.rooms).forEach((room) => {
    if (room.history.labels.length > 0) return;
    for (let i = 10; i >= 0; i--) {
      const t = new Date(now.getTime() - i * 2000);
      room.history.labels.push(t.toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }));
      room.history.ppmData.push(Number((room.ppm + (Math.random() - 0.5) * 6).toFixed(1)));
      room.history.tempData.push(Number((room.temp + (Math.random() - 0.5) * 0.4).toFixed(1)));
    }
  });
  syncSelectedRoomToTopState();
}

// =============================================================================
// 4. INITIALIZATION & LIFECYCLE
// =============================================================================
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("DOMContentLoaded", () => {
    try { seedRoomHistories(); } catch (e) { console.error("seedRoomHistories error:", e); }
    try { initClock(); } catch (e) { console.error("initClock error:", e); }
    try { initChart(); } catch (e) { console.error("initChart error:", e); }
    try { initMqttClient(); } catch (e) { console.error("initMqttClient error:", e); }
    try { initEventHandlers(); } catch (e) { console.error("initEventHandlers error:", e); }
    try { initFaultInjectionHandlers(); } catch (e) { console.error("initFaultInjectionHandlers error:", e); }
    try { initSimulatorDefaults(); } catch (e) { console.error("initSimulatorDefaults error:", e); }

    try {
      addAuditLog("SYSTEM", "APPLICATION_STARTED", "Khởi động Web SCADA 3 phòng (P302/P303/P304) đồng bộ MQTT.", "SAFE");
      updateUiFromState();
    } catch (e) { console.error("updateUiFromState error:", e); }

    setInterval(heartbeatCheck, 2000);
  });
}

// =============================================================================
// 5. UNIFIED DOWNLINK DISPATCHER & TEST BENCH PUBLISHER
// =============================================================================
function sendDownlinkCommand(topicKey, payload) {
  const selectedId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
  let topic = CONFIG.topics[topicKey] || topicKey;

  // Route per-room fan/buzzer/mode commands to V2 topic when controlling A02/A03
  if (selectedId !== "ESP32_SMOKE_N09_A01") {
    const v2SuffixMap = {
      cmdFan: "cmd/fan",
      cmdBuzzer: "cmd/buzzer",
      cmdMode: "cmd/mode"
    };
    if (v2SuffixMap[topicKey]) {
      topic = buildV2Topic(selectedId, v2SuffixMap[topicKey]);
    }
  }

  const payloadStr = JSON.stringify(payload);
  if (mqttClient && STATE.isConnected) {
    mqttClient.publish(topic, payloadStr, { qos: 1 });
    console.log(`[MQTT Downlink] ${topic} (QoS 1) -> ${payloadStr}`);
  } else {
    console.log(`[Offline Downlink] ${topic} -> ${payloadStr}`);
    showToast(`Chưa kết nối MQTT: chỉ cập nhật hiển thị cục bộ (${topic.split("/").pop()})`, "warning");
  }
}

function publishCrossPlatformMessage(topic, payloadObj, qos = 1) {
  const payloadStr = JSON.stringify(payloadObj);
  if (mqttClient && STATE.isConnected && STATE.dataSource === "mqtt") {
    mqttClient.publish(topic, payloadStr, { qos });
    return true;
  }
  return false;
}

// =============================================================================
// 6. MQTT WEBSOCKET CLIENT INTEGRATION
// =============================================================================
let attemptedBackup = false;
let mqttConnectTimer = null;

function initMqttClient() {
  if (typeof mqtt === "undefined") {
    console.warn("[MQTT.js] Library not loaded. Running in local preview mode.");
    if (DOM.connStatusText) DOM.connStatusText.textContent = "Offline Preview (Không có MQTT Lib)";
    return;
  }

  const clientId = "WebClient_Smoke_N09_" + Math.random().toString(16).substring(2, 8);
  const connBadge = DOM.brokerConnBadge;
  const connText = DOM.connStatusText;

  function connectToBroker(url) {
    if (connText) connText.textContent = `Đang kết nối (${url.startsWith("wss") ? "WSS :8084" : "WS :8083"})...`;

    try {
      if (mqttClient) {
        try { mqttClient.end(true); } catch (err) {}
      }

      mqttClient = mqtt.connect(url, {
        clientId,
        clean: true,
        connectTimeout: 4000,
        reconnectPeriod: 5000
      });

      if (mqttConnectTimer) clearTimeout(mqttConnectTimer);
      if (url === CONFIG.brokerWss && !attemptedBackup) {
        mqttConnectTimer = setTimeout(() => {
          if (!STATE.isConnected && !attemptedBackup) {
            console.warn("[MQTT] WSS :8084 timeout. Switching to WS backup :8083...");
            attemptedBackup = true;
            connectToBroker(CONFIG.brokerWsBackup);
          }
        }, 3500);
      }

      mqttClient.on("connect", () => {
        if (mqttConnectTimer) clearTimeout(mqttConnectTimer);
        STATE.isConnected = true;
        if (connBadge) connBadge.className = "connection-pill connected";
        if (connText) connText.textContent = `EMQX Online (${url.startsWith("wss") ? "WSS" : "WS"})`;
        showToast(`Đã kết nối máy chủ MQTT EMQX (${url.startsWith("wss") ? "WSS" : "WS"})`, "success");

        // V1 Subscriptions
        mqttClient.subscribe(CONFIG.topics.telemetry, { qos: 0 });
        mqttClient.subscribe(CONFIG.topics.eventAlarm, { qos: 1 });
        mqttClient.subscribe(CONFIG.topics.statusAck, { qos: 1 });
        mqttClient.subscribe(CONFIG.topics.lwt, { qos: 1 });
        if (CONFIG.topics.historySync) mqttClient.subscribe(CONFIG.topics.historySync, { qos: 1 });

        // V2 Multi-Room & Rule 5 Subscriptions
        mqttClient.subscribe(CONFIG.topics.v2Telemetry, { qos: 0 });
        mqttClient.subscribe(CONFIG.topics.v2Alarm, { qos: 1 });
        mqttClient.subscribe(CONFIG.topics.v2Status, { qos: 1 });
        mqttClient.subscribe(CONFIG.topics.v2KeepAlive, { qos: 0 });
        mqttClient.subscribe(CONFIG.topics.v2AuthResp, { qos: 1 });
        mqttClient.subscribe(CONFIG.topics.v2CmdAll, { qos: 1 });

        addAuditLog("INFO", "MQTT_CONNECTED", `Kết nối WebSocket tới ${url} (V1 + V2 Multi-Room) thành công.`, STATE.fsmState);
      });

      mqttClient.on("message", (topic, message) => {
        handleIncomingMqtt(topic, message.toString());
      });

      mqttClient.on("error", (err) => {
        console.warn(`MQTT connection error on ${url}:`, err);
        if (!STATE.isConnected && !attemptedBackup && url === CONFIG.brokerWss) {
          attemptedBackup = true;
          connectToBroker(CONFIG.brokerWsBackup);
        } else if (!STATE.isConnected) {
          if (connBadge) connBadge.className = "connection-pill disconnected";
          if (connText) connText.textContent = "Mất kết nối Broker";
        }
      });

      mqttClient.on("close", () => {
        if (!attemptedBackup && url === CONFIG.brokerWss && !STATE.isConnected) {
          attemptedBackup = true;
          connectToBroker(CONFIG.brokerWsBackup);
        } else if (STATE.isConnected) {
          STATE.isConnected = false;
          if (connBadge) connBadge.className = "connection-pill disconnected";
          if (connText) connText.textContent = "Mất kết nối";
        }
      });
    } catch (e) {
      console.warn("MQTT Connect exception:", e);
      if (!attemptedBackup && url === CONFIG.brokerWss) {
        attemptedBackup = true;
        connectToBroker(CONFIG.brokerWsBackup);
      } else {
        if (connBadge) connBadge.className = "connection-pill disconnected";
        if (connText) connText.textContent = "Offline Preview";
      }
    }
  }

  connectToBroker(CONFIG.brokerWss);
}

function inferFsmStateFromTelemetry(data, room) {
  if (data.fsm_state) return data.fsm_state;
  if (data.state) return data.state;
  if (room.health.mq2 === "FAULT") return "FAULT";
  if (room.ppm >= room.alarmThreshold) return "ALARM";
  if (room.ppm >= 250) return "WARNING";
  return "SAFE";
}

function refreshCrossZoneStatusAfterTelemetry() {
  const anyCriticalSmoke = Object.values(STATE.rooms).some(
    (r) => r.ppm >= CONFIG.thresholds.crossZonePpm || r.fsmState === "ALARM"
  );
  if (!anyCriticalSmoke && STATE.crossZoneEvacuation.active) {
    STATE.crossZoneEvacuation = {
      active: false,
      sourceDeviceId: null,
      sourceRoom: null,
      targets: [],
      triggeredAt: 0
    };
    Object.values(STATE.rooms).forEach((r) => {
      r.evacuating = false;
    });
  }
}

function handleIncomingMqtt(topic, payloadStr) {
  try {
    const data = JSON.parse(payloadStr);
    const parsed = parseMqttTopic(topic);
    const now = Date.now();

    // 1. TELEMETRY (V1 or V2)
    if (topic === CONFIG.topics.telemetry || parsed.kind === "telemetry") {
      const deviceId = data.device_id || parsed.deviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(deviceId, parsed.room);
      room.lastSeenTime = now;
      room.deviceOnline = true;
      room.hasLiveTelemetry = true;
      room.health.watchdog = "OK";

      if (data.mq2_ppm !== undefined) room.ppm = (data.mq2_ppm === null) ? 0 : parseFloat(data.mq2_ppm);
      else if (data.smoke_ppm !== undefined) room.ppm = parseFloat(data.smoke_ppm);
      else if (data.ppm !== undefined) room.ppm = parseFloat(data.ppm);

      if (data.temp !== undefined) room.temp = parseFloat(data.temp);
      else if (data.temperature !== undefined) room.temp = parseFloat(data.temperature);

      if (data.hum !== undefined) room.hum = parseFloat(data.hum);
      else if (data.humidity !== undefined) room.hum = parseFloat(data.humidity);

      if (data.fan !== undefined) room.fanState = (data.fan === "ON" || data.fan === true);
      if (data.buzzer !== undefined) room.buzzerActive = (data.buzzer === "ON" || data.buzzer === true);
      if (data.buzzer_muted !== undefined) room.buzzerMuted = Boolean(data.buzzer_muted);

      if (data.alarm_th) room.alarmThreshold = parseFloat(data.alarm_th);
      if (data.safe_th) room.safeThreshold = parseFloat(data.safe_th);

      if (data.mq2_valid !== undefined) room.health.mq2 = data.mq2_valid ? "OK" : "FAULT";
      if (data.dht_valid !== undefined) room.health.dht = data.dht_valid ? "OK" : "FAULT";

      room.fsmState = inferFsmStateFromTelemetry(data, room);
      if (room.ppm >= CONFIG.thresholds.crossZonePpm && room.fsmState === "ALARM") {
        room.evacuating = false; // Source room is ALARM, not a passive evac target
      }

      refreshCrossZoneStatusAfterTelemetry();
      pushRoomHistory(room, room.ppm, room.temp);

      if (deviceId === STATE.selectedDeviceId) {
        syncSelectedRoomToTopState();
        if (telemetryChart) telemetryChart.update("none");
      }
      updateUiFromState();
      return;
    }

    // 2. ALARM EVENT (V1 or V2)
    if (topic === CONFIG.topics.eventAlarm || parsed.kind === "event/alarm") {
      const deviceId = data.device_id || parsed.deviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(deviceId, parsed.room);
      room.lastSeenTime = now;
      room.deviceOnline = true;
      room.hasLiveTelemetry = true;
      room.fsmState = "ALARM";
      room.fanState = true;
      room.buzzerActive = true;
      if (data.ppm !== undefined) room.ppm = parseFloat(data.ppm);

      addAuditLog("CRITICAL", data.event || data.event_code || "URGENT_ALARM", `Báo động tại ${room.room} (${deviceId}): PPM=${room.ppm}`, "ALARM");
      showToast(`BÁO ĐỘNG KHẨN CẤP tại ${room.room} (${deviceId})!`, "danger");

      if (deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
      updateUiFromState();
      return;
    }

    // 3. V2 COMMANDS DISPATCHED BY NODE-RED (RULE 1 / RULE 2 / RULE 5)
    if (parsed.version === "v2" && parsed.kind && parsed.kind.startsWith("cmd/")) {
      const deviceId = parsed.deviceId || data.device_id;
      if (!deviceId) return;
      const room = getOrCreateRoom(deviceId, parsed.room);

      if (parsed.kind === "cmd/buzzer") {
        const isEvac = data.cmd_id === "CMD-ZONE-EVACUATION"
          || (String(data.action).toUpperCase() === "UNMUTE" && String(data.priority).toUpperCase() === "CRITICAL");
        if (isEvac) {
          room.evacuating = true;
          room.buzzerActive = true;

          const sourceRoomObj = Object.values(STATE.rooms).find(
            (r) => r.deviceId !== deviceId && (r.ppm >= CONFIG.thresholds.crossZonePpm || r.fsmState === "ALARM")
          );
          STATE.crossZoneEvacuation.active = true;
          STATE.crossZoneEvacuation.triggeredAt = now;
          if (sourceRoomObj) {
            STATE.crossZoneEvacuation.sourceDeviceId = sourceRoomObj.deviceId;
            STATE.crossZoneEvacuation.sourceRoom = sourceRoomObj.room;
          }
          if (!STATE.crossZoneEvacuation.targets.includes(room.room)) {
            STATE.crossZoneEvacuation.targets.push(room.room);
          }

          const safeCmdId = escapeHtml(data.cmd_id || "CMD-ZONE-EVACUATION");
          const safeTarget = escapeHtml(`${room.room} (${deviceId})`);
          const srcLabel = escapeHtml(STATE.crossZoneEvacuation.sourceRoom || CONFIG.floor);

          addAuditLog(
            "CRITICAL",
            "CROSS_ZONE_EVACUATION",
            `Rule 5 (Node-RED): Phát ${data.cmd_id || "CMD-ZONE-EVACUATION"} hú còi sơ tán tại ${room.room} (${deviceId}).`,
            room.fsmState
          );
          dispatchTelegramAlert(
            `🚨 <b>RULE 5: SƠ TÁN LIÊN VÙNG (${srcLabel})</b>\n` +
            `Lệnh: <code>${safeCmdId}</code>\n` +
            `Phòng nhận còi: <b>${safeTarget}</b>\n` +
            `Hành lang Zone F03: <b>ĐANG BÁO ĐỘNG</b>`
          );
          showToast(`RULE 5 SƠ TÁN LIÊN VÙNG: Kích hoạt còi ${room.room}!`, "danger");
          playAlarmAudioBeep();
        } else if (String(data.action).toUpperCase() === "EVAC_CLEAR") {
          room.evacuating = false;
          room.buzzerActive = false;
        } else if (String(data.action).toUpperCase() === "MUTE") {
          room.buzzerActive = false;
          room.isMuted = true;
        }
      } else if (parsed.kind === "cmd/fan") {
        const act = String(data.action || "").toUpperCase();
        if (act === "ON") room.fanState = true;
        else if (act === "OFF" && room.fsmState !== "ALARM") room.fanState = false;
        addAuditLog("INFO", "NODERED_CMD_FAN", `Node-RED lệnh Quạt ${act} tới ${room.room} (${deviceId}) [${data.reason || "AUTO"}].`, room.fsmState);
      }

      if (deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
      updateUiFromState();
      return;
    }

    // 4. AUTH RESPONSE (V2)
    if (parsed.kind === "auth_response") {
      const deviceId = parsed.deviceId || data.device_id;
      if (deviceId) {
        const room = getOrCreateRoom(deviceId);
        if (String(data.status).toUpperCase() === "PASS") {
          room.authenticated = true;
          room.deviceOnline = true;
          room.lastSeenTime = now;
          addAuditLog("INFO", "AUTH_PASS", `Node-RED xác thực PASS thiết bị ${deviceId} (${room.room}).`, room.fsmState);
          showToast(`Auth PASS: ${room.room} (${deviceId}) đã vào Fleet Node-RED`, "success");
        } else {
          addAuditLog("WARN", "AUTH_REJECTED", `Node-RED từ chối xác thực ${deviceId}.`, room.fsmState);
        }
        updateUiFromState();
      }
      return;
    }

    // 5. KEEP-ALIVE (V2)
    if (parsed.kind === "keep_alive") {
      const deviceId = data.device_id || parsed.deviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(deviceId, parsed.room);
      room.lastSeenTime = now;
      room.deviceOnline = true;
      room.hasLiveTelemetry = true;
      room.health.watchdog = "OK";
      if (deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
      updateUiFromState();
      return;
    }

    // 6. STATUS ACK (V1 or V2)
    if (topic === CONFIG.topics.statusAck || parsed.kind === "status") {
      const deviceId = data.device_id || parsed.deviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(deviceId, parsed.room);
      room.lastSeenTime = now;
      room.deviceOnline = true;

      addAuditLog("INFO", "DEVICE_ACK", `Phản hồi từ ${room.room} (${deviceId}): Lệnh ${data.cmd || ""} -> ${data.result || "OK"}`, room.fsmState);
      showToast(`${room.room}: ${data.cmd || "Lệnh"} -> ${data.result || "Thành công"}`, "success");

      if (data.cmd === "fault_alert") {
        if (data.detail && data.detail.includes("MQ2")) room.health.mq2 = "FAULT";
        if (data.detail && data.detail.includes("DHT")) room.health.dht = "FAULT";
      } else if (data.cmd === "fault_clear" || data.cmd === "fault_recovery") {
        room.health.mq2 = "OK";
        room.health.dht = "OK";
        room.health.actuator = "OK";
      }

      if (deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
      updateUiFromState();
      return;
    }

    // 7. LWT (V1)
    if (topic === CONFIG.topics.lwt) {
      const deviceId = data.device_id || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(deviceId);
      if (String(data.status).toLowerCase() === "offline") {
        setOfflineState(deviceId);
      } else {
        room.deviceOnline = true;
        room.lastSeenTime = now;
        room.health.watchdog = "OK";
        if (room.fsmState === "OFFLINE") room.fsmState = "SAFE";
        addAuditLog("INFO", "LWT_ONLINE", `Trạm ${room.room} (${deviceId}) đã trực tuyến trở lại.`, room.fsmState);
        if (deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
        updateUiFromState();
      }
    }
  } catch (err) {
    console.debug("Non-JSON or raw payload received:", payloadStr);
  }
}

// =============================================================================
// 7. WATCHDOG & OFFLINE STATE
// =============================================================================
function setOfflineState(deviceId = STATE.selectedDeviceId) {
  const id = deviceId || STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
  const room = getOrCreateRoom(id);
  room.deviceOnline = false;
  room.fsmState = "OFFLINE";
  room.health.watchdog = "TIMEOUT";

  if (id === STATE.selectedDeviceId) {
    STATE.deviceOnline = false;
    STATE.fsmState = "OFFLINE";
    STATE.health.watchdog = "TIMEOUT";
  }

  addAuditLog("CRITICAL", "HEARTBEAT_TIMEOUT", `Mất kết nối với trạm ${room.room} (${id}) (Watchdog / LWT).`, "OFFLINE");
  showToast(`Cảnh báo: Trạm ${room.room} (${id}) mất kết nối!`, "danger");
  updateUiFromState();
}

function heartbeatCheck() {
  if (STATE.dataSource !== "mqtt") return;
  const now = Date.now();
  Object.values(STATE.rooms).forEach((room) => {
    if (room.hasLiveTelemetry && room.deviceOnline && (now - room.lastSeenTime > 15000)) {
      setOfflineState(room.deviceId);
    }
  });
}

// =============================================================================
// 8. ROLE-BASED ACCESS CONTROL (RBAC)
// =============================================================================
function checkRolePermission(requiredRole, actionDescription) {
  const currentRole = STATE.userRole;

  if (requiredRole === "admin" && currentRole !== "admin") {
    showToast(`Từ chối quyền: Cần tài khoản [Quản trị viên] để ${actionDescription}.`, "danger");
    return false;
  }
  if (requiredRole === "operator" && currentRole === "viewer") {
    showToast(`Từ chối quyền: Người dân (Viewer) chỉ có quyền giám sát, không được ${actionDescription}.`, "danger");
    return false;
  }
  return true;
}

// =============================================================================
// 9. UI UPDATE & MULTI-ROOM FLOORPLAN RENDERING ENGINE
// =============================================================================
function getBadgeStyling(stateName, isEvacuating) {
  if (isEvacuating && stateName !== "ALARM") {
    return { text: "EVAC", bg: "#fff7ed", color: "#ea580c", border: "#fed7aa", zoneCls: "zone-evac", nodeCls: "sensor-node node-hazard" };
  }
  switch (stateName) {
    case "ALARM":
      return { text: "ALARM", bg: "#fef2f2", color: "#dc2626", border: "#fecaca", zoneCls: "zone-alarm", nodeCls: "sensor-node node-hazard" };
    case "WARNING":
      return { text: "WARN", bg: "#fffbeb", color: "#d97706", border: "#fde68a", zoneCls: "zone-warning", nodeCls: "sensor-node node-live" };
    case "COOLDOWN":
      return { text: "COOLDOWN", bg: "#f0f9ff", color: "#0284c7", border: "#bae6fd", zoneCls: "zone-cooldown", nodeCls: "sensor-node node-live" };
    case "FAULT":
      return { text: "FAULT", bg: "#f5f3ff", color: "#7c3aed", border: "#ddd6fe", zoneCls: "zone-fault", nodeCls: "sensor-node node-hazard" };
    case "OFFLINE":
      return { text: "OFFLINE", bg: "#f1f5f9", color: "#64748b", border: "#cbd5e1", zoneCls: "zone-offline", nodeCls: "sensor-node node-normal" };
    default:
      return { text: "SAFE", bg: "#ecfdf5", color: "#059669", border: "#a7f3d0", zoneCls: "", nodeCls: "sensor-node node-live" };
  }
}

function renderFloorplanRooms() {
  const selectedId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
  const activeRoom = getOrCreateRoom(selectedId);
  // Keep selected room's badge aligned if unit test mutated STATE.fsmState directly
  const effectiveSelectedState = STATE.fsmState;

  Object.values(ROOM_CATALOG).forEach((meta) => {
    const room = getOrCreateRoom(meta.deviceId);
    const displayState = (meta.deviceId === selectedId) ? effectiveSelectedState : room.fsmState;
    const displayPpm = (meta.deviceId === selectedId) ? STATE.ppm : room.ppm;
    const displayTemp = (meta.deviceId === selectedId) ? STATE.temp : room.temp;
    const displayFan = (meta.deviceId === selectedId) ? STATE.fanState : room.fanState;

    const style = getBadgeStyling(displayState, room.evacuating);

    const zoneEl = DOM[meta.zoneId];
    if (zoneEl) {
      const baseCls = `floor-zone zone-${meta.room.toLowerCase()}`;
      const selectedCls = (meta.deviceId === selectedId) ? " active-focus selected-room" : "";
      const stateCls = style.zoneCls ? ` ${style.zoneCls}` : "";
      zoneEl.className = `${baseCls}${selectedCls}${stateCls}`;
    }

    const nodeEl = DOM[meta.nodeId];
    if (nodeEl) {
      nodeEl.className = style.nodeCls;
    }

    const badgeEl = DOM[meta.badgeId];
    if (badgeEl) {
      badgeEl.textContent = style.text;
      badgeEl.style.background = style.bg;
      badgeEl.style.color = style.color;
      badgeEl.style.borderColor = style.border;
    }

    const metricsEl = DOM[meta.metricsId];
    if (metricsEl) {
      metricsEl.textContent = `${Number(displayPpm).toFixed(1)} PPM • ${Number(displayTemp).toFixed(1)}°C`;
    }

    const fanIconEl = DOM[meta.fanIconId];
    if (fanIconEl && fanIconEl.classList) {
      if (displayFan) fanIconEl.classList.add("fan-spinning");
      else fanIconEl.classList.remove("fan-spinning");
    }
  });

  // Corridor & Overall Zone Status Badge
  const alarmRooms = Object.values(STATE.rooms).filter((r) =>
    (r.deviceId === selectedId ? effectiveSelectedState : r.fsmState) === "ALARM"
  );
  const evacActive = STATE.crossZoneEvacuation.active;

  if (DOM.zoneCorridor && DOM.mapSirenMarker && DOM.corridorSirenStatus) {
    if (evacActive) {
      DOM.zoneCorridor.className = "floor-zone zone-corridor evacuation-active";
      DOM.mapSirenMarker.className = "actuator-marker siren-marker siren-active";
      const srcRoom = STATE.crossZoneEvacuation.sourceRoom || "F03";
      const targets = STATE.crossZoneEvacuation.targets.length
        ? STATE.crossZoneEvacuation.targets.join(", ")
        : "Toàn tầng F03";
      DOM.corridorSirenStatus.textContent = `RULE 5 SƠ TÁN LIÊN VÙNG (${srcRoom} -> HÚ CÒI ${targets})`;
    } else {
      DOM.zoneCorridor.className = "floor-zone zone-corridor";
      DOM.mapSirenMarker.className = "actuator-marker siren-marker";
      DOM.corridorSirenStatus.textContent = "Còi Liên vùng Zone F03: Sẵn sàng";
    }
  }

  if (DOM.zoneOverallStatus) {
    if (evacActive) {
      const srcRoom = STATE.crossZoneEvacuation.sourceRoom || activeRoom.room;
      DOM.zoneOverallStatus.innerHTML = `<span class="dot"></span> SƠ TÁN LIÊN VÙNG TẦNG F03 (NGUỒN ${escapeHtml(srcRoom)})`;
      DOM.zoneOverallStatus.style.background = "#fef2f2";
      DOM.zoneOverallStatus.style.color = "var(--scada-alarm)";
    } else if (alarmRooms.length > 0) {
      const roomList = alarmRooms.map((r) => escapeHtml(r.room)).join(", ");
      DOM.zoneOverallStatus.innerHTML = `<span class="dot"></span> CẢNH BÁO CHÁY PHÒNG ${roomList}`;
      DOM.zoneOverallStatus.style.background = "#fef2f2";
      DOM.zoneOverallStatus.style.color = "var(--scada-alarm)";
    } else if (effectiveSelectedState === "COOLDOWN") {
      DOM.zoneOverallStatus.innerHTML = `<span class="dot"></span> Đang xả khói ${escapeHtml(activeRoom.room)}`;
      DOM.zoneOverallStatus.style.background = "#f0f9ff";
      DOM.zoneOverallStatus.style.color = "var(--scada-cooldown)";
    } else {
      DOM.zoneOverallStatus.innerHTML = '<span class="dot"></span> Toàn sàn Bình thường';
      DOM.zoneOverallStatus.style.background = "#ecfdf5";
      DOM.zoneOverallStatus.style.color = "var(--scada-safe)";
    }
  }
}

function updateUiFromState() {
  const selectedMeta = getRoomMeta(STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01");

  // 0. Selected Station Header KPIs
  if (DOM.valDeviceId) DOM.valDeviceId.textContent = selectedMeta.deviceId;
  if (DOM.valDeviceLocation) DOM.valDeviceLocation.textContent = selectedMeta.locationLabel;

  // 1. KPI Numbers & Visual Progress Bars
  if (DOM.valSmokePpm) DOM.valSmokePpm.textContent = STATE.ppm.toFixed(1);
  if (DOM.valTemp) DOM.valTemp.textContent = STATE.temp.toFixed(1);
  if (DOM.valHum) DOM.valHum.textContent = STATE.hum.toFixed(1);

  const smokePercent = Math.min(100, (STATE.ppm / 800) * 100);
  if (DOM.barSmoke) DOM.barSmoke.style.width = smokePercent + "%";

  const tempPercent = Math.min(100, (STATE.temp / 80) * 100);
  if (DOM.barTemp) DOM.barTemp.style.width = tempPercent + "%";

  const humPercent = Math.min(100, STATE.hum);
  if (DOM.barHum) DOM.barHum.style.width = humPercent + "%";

  // Smoke KPI Styling
  if (DOM.kpiSmoke && DOM.tagSmoke) {
    DOM.kpiSmoke.className = "kpi-card glass-panel";
    if (STATE.ppm >= STATE.alarmThreshold) {
      DOM.kpiSmoke.classList.add("kpi-alarm");
      DOM.tagSmoke.className = "kpi-tag danger";
      DOM.tagSmoke.textContent = "Báo động Đỏ";
    } else if (STATE.ppm >= 250) {
      DOM.kpiSmoke.classList.add("kpi-warn");
      DOM.tagSmoke.className = "kpi-tag warn";
      DOM.tagSmoke.textContent = "Cảnh giác Vàng";
    } else {
      DOM.tagSmoke.className = "kpi-tag normal";
      DOM.tagSmoke.textContent = "Bình thường";
    }
  }

  // 2. FSM Header Chip & Alarm Banner
  if (DOM.fsmChip && DOM.alarmBanner) {
    DOM.fsmChip.className = "fsm-status-chip";
    DOM.alarmBanner.className = "alarm-banner";

    if (STATE.crossZoneEvacuation.active && STATE.fsmState !== "ALARM") {
      DOM.fsmChip.classList.add("state-alarm");
      if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = `SƠ TÁN LIÊN VÙNG (${selectedMeta.room})`;
      DOM.alarmBanner.classList.add("active", "banner-alarm");
      if (DOM.bannerTitle) DOM.bannerTitle.textContent = "RULE 5: LỆNH SƠ TÁN KHẨN CẤP LIÊN VÙNG TẦNG F03!";
      if (DOM.bannerDesc) {
        DOM.bannerDesc.textContent = `Phát hiện cháy lớn (>= 600 PPM) tại ${STATE.crossZoneEvacuation.sourceRoom || "tầng F03"}. Node-RED đã kích hoạt còi sơ tán tại ${selectedMeta.room}.`;
      }
    } else {
      switch (STATE.fsmState) {
        case "FAULT":
          DOM.fsmChip.classList.add("state-fault");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = "SỰ CỐ PHẦN CỨNG (FAULT)";
          DOM.alarmBanner.classList.add("active", "banner-alarm");
          if (DOM.bannerTitle) DOM.bannerTitle.textContent = `SỰ CỐ BẤT THƯỜNG TẠI ${selectedMeta.room}: HỎNG CẢM BIẾN / LỖI CHẤP HÀNH`;
          if (DOM.bannerDesc) DOM.bannerDesc.textContent = "Hệ thống tự động kích hoạt Fail-Safe Mode: duy trì quạt thông gió an toàn, ngắt còi hú tránh hoảng loạn.";
          break;

        case "SAFE":
          DOM.fsmChip.classList.add("state-safe");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = "AN TOÀN (SAFE)";
          DOM.alarmBanner.classList.remove("active");
          break;

        case "WARNING":
          DOM.fsmChip.classList.add("state-warning");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = "CẢNH GIÁC (WARNING)";
          DOM.alarmBanner.classList.add("active", "banner-warning");
          if (DOM.bannerTitle) DOM.bannerTitle.textContent = `CẢNH BÁO MỨC ĐỘ VÀNG TẠI ${selectedMeta.room}: KHÓI TĂNG NHẸ`;
          if (DOM.bannerDesc) DOM.bannerDesc.textContent = `Nồng độ khói hiện tại ${STATE.ppm.toFixed(1)} PPM. Đang theo dõi chặt chẽ.`;
          break;

        case "ALARM":
          DOM.fsmChip.classList.add("state-alarm");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = "BÁO ĐỘNG ĐỎ (ALARM)";
          DOM.alarmBanner.classList.add("active", "banner-alarm");
          if (DOM.bannerTitle) DOM.bannerTitle.textContent = `BÁO ĐỘNG HỎA HOẠN TẠI ${selectedMeta.room}: KHÓI VƯỢT NGƯỠNG NGUY CẤP!`;
          if (DOM.bannerDesc) DOM.bannerDesc.textContent = `Nồng độ khói ${STATE.ppm.toFixed(1)} PPM >= ${STATE.alarmThreshold} PPM. Quạt hút đang chạy tối đa, còi hú cảnh báo.`;
          break;

        case "COOLDOWN":
          DOM.fsmChip.classList.add("state-cooldown");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = `LÀM MÁT (${STATE.cooldownTimer}s)`;
          DOM.alarmBanner.classList.add("active", "banner-cooldown");
          if (DOM.bannerTitle) DOM.bannerTitle.textContent = `ĐANG LÀM MÁT & XẢ KHÓI TỒN DƯ (${selectedMeta.room})`;
          if (DOM.bannerDesc) DOM.bannerDesc.textContent = "Khói đã giảm. Duy trì quạt chạy thêm 30 giây chống hiện tượng rơ-le nhảy loạn.";
          break;

        case "OFFLINE":
          DOM.fsmChip.classList.add("state-offline");
          if (DOM.fsmStatusText) DOM.fsmStatusText.textContent = "MẤT KẾT NỐI (OFFLINE)";
          DOM.alarmBanner.classList.add("active", "banner-warning");
          if (DOM.bannerTitle) DOM.bannerTitle.textContent = `MẤT TÍN HIỆU CẢM BIẾN TỪ TRẠM ${selectedMeta.room}`;
          if (DOM.bannerDesc) DOM.bannerDesc.textContent = `Không nhận được gói tin nhịp tim Keep-Alive. Kiểm tra nguồn và mạng Wi-Fi của trạm ${selectedMeta.room}.`;
          break;
      }
    }
  }

  // 3. Actuator Controls UI
  if (DOM.lblFanMode) DOM.lblFanMode.textContent = STATE.fanMode === "AUTO" ? "TỰ ĐỘNG (AUTO)" : "THỦ CÔNG (MANUAL)";
  if (DOM.fanTopicSub) {
    DOM.fanTopicSub.textContent = (selectedMeta.deviceId === "ESP32_SMOKE_N09_A01")
      ? CONFIG.topics.cmdFan
      : buildV2Topic(selectedMeta.deviceId, "cmd/fan");
  }

  if (DOM.badgeFanState && DOM.fanStatusIcon) {
    if (STATE.fanState) {
      DOM.badgeFanState.className = "act-state-badge on";
      DOM.badgeFanState.textContent = "ĐANG BẬT (ON)";
      DOM.fanStatusIcon.classList.add("fan-spinning");
    } else {
      DOM.badgeFanState.className = "act-state-badge off";
      DOM.badgeFanState.textContent = "ĐANG TẮT (OFF)";
      DOM.fanStatusIcon.classList.remove("fan-spinning");
    }
  }

  if (DOM.badgeBuzzerState && DOM.lblBuzzerDesc) {
    const selectedRoom = getOrCreateRoom(selectedMeta.deviceId);
    if (STATE.isMuted) {
      DOM.badgeBuzzerState.className = "act-state-badge off";
      DOM.badgeBuzzerState.textContent = `TẮT TIẾNG (${STATE.muteRemainingSec}s)`;
      DOM.lblBuzzerDesc.textContent = `Đã tạm ngắt tiếng còi trong ${STATE.muteRemainingSec} giây.`;
    } else if (STATE.buzzerActive || selectedRoom.evacuating) {
      DOM.badgeBuzzerState.className = "act-state-badge alert";
      DOM.badgeBuzzerState.textContent = selectedRoom.evacuating ? "HÚ CÒI SƠ TÁN" : "ĐANG HÚ CÒI";
      DOM.lblBuzzerDesc.textContent = selectedRoom.evacuating
        ? "Đang phát còi sơ tán liên vùng theo lệnh Rule 5 từ Node-RED!"
        : "Còi hú khẩn cấp đang phát âm thanh cảnh báo!";
    } else {
      DOM.badgeBuzzerState.className = "act-state-badge off";
      DOM.badgeBuzzerState.textContent = "IM LẶNG";
      DOM.lblBuzzerDesc.textContent = "Còi sẵn sàng tự động phản ứng khi khói >= ngưỡng.";
    }
  }

  // Safety Interlock UI: disable Fan OFF and Buzzer MUTE during ALARM
  const isAlarmState = (STATE.fsmState === "ALARM");
  if (DOM.btnFanOff) DOM.btnFanOff.disabled = isAlarmState;
  if (DOM.btnBuzzerMute) DOM.btnBuzzerMute.disabled = isAlarmState;
  if (DOM.btnBannerMute) DOM.btnBannerMute.disabled = isAlarmState;

  // 4. Sensitivity Scheduler Toggle
  if (DOM.badgeNightState && DOM.lblThresholdDesc && DOM.kpiThreshold) {
    if (STATE.sensitivityMode === "NIGHT") {
      DOM.badgeNightState.className = "act-state-badge mode-night";
      DOM.badgeNightState.textContent = "CHẾ ĐỘ ĐÊM (350 PPM)";
      DOM.lblThresholdDesc.textContent = "350 PPM (Tăng độ nhạy ban đêm)";
      DOM.kpiThreshold.textContent = "350.0 PPM";
      STATE.alarmThreshold = CONFIG.thresholds.alarmNight;
      if (DOM.btnModeNight) DOM.btnModeNight.classList.add("active");
      if (DOM.btnModeDay) DOM.btnModeDay.classList.remove("active");
    } else {
      DOM.badgeNightState.className = "act-state-badge mode-day";
      DOM.badgeNightState.textContent = "CHẾ ĐỘ NGÀY (400 PPM)";
      DOM.lblThresholdDesc.textContent = "400 PPM (Tiêu chuẩn ban ngày)";
      DOM.kpiThreshold.textContent = "400.0 PPM";
      STATE.alarmThreshold = CONFIG.thresholds.alarmDay;
      if (DOM.btnModeDay) DOM.btnModeDay.classList.add("active");
      if (DOM.btnModeNight) DOM.btnModeNight.classList.remove("active");
    }
  }

  // 5. Multi-Room Floorplan Map
  renderFloorplanRooms();

  // 6. Diagnostic Health Matrix
  if (DOM.healthMq2Status) {
    DOM.healthMq2Status.className = STATE.health.mq2 === "OK" ? "health-val ok" : "health-val fault";
    DOM.healthMq2Status.textContent = STATE.health.mq2 === "OK" ? "● ADC BÌNH THƯỜNG" : "● ĐỨT DÂY / OUT-OF-RANGE";
  }
  if (DOM.healthDhtStatus) {
    DOM.healthDhtStatus.className = STATE.health.dht === "OK" ? "health-val ok" : "health-val fault";
    DOM.healthDhtStatus.textContent = STATE.health.dht === "OK" ? "● 1-WIRE KẾT NỐI" : "● LỖI READ TIMEOUT / NaN";
  }
  if (DOM.healthWatchdogStatus) {
    DOM.healthWatchdogStatus.className = STATE.health.watchdog === "OK" ? "health-val ok" : "health-val fault";
    DOM.healthWatchdogStatus.textContent = STATE.health.watchdog === "OK" ? "● PING 10s (ALIVE)" : "● TIMEOUT > 15s (OFFLINE)";
  }
  if (DOM.healthActuatorStatus) {
    DOM.healthActuatorStatus.className = STATE.health.actuator === "OK" ? "health-val ok" : "health-val fault";
    DOM.healthActuatorStatus.textContent = STATE.health.actuator === "OK" ? "● PHẢN HỒI ACK" : "● KẸT RƠ-LE / TIMEOUT";
  }

  // 7. Simulator Test Bench Sync
  const simId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || selectedMeta.deviceId;
  const simRoom = getOrCreateRoom(simId);
  if (DOM.simLblSmoke) DOM.simLblSmoke.textContent = simRoom.ppm.toFixed(1) + " PPM";
  if (DOM.simSliderSmoke) DOM.simSliderSmoke.value = Math.round(simRoom.ppm);
  if (DOM.simLblTemp) DOM.simLblTemp.textContent = simRoom.temp.toFixed(1) + " °C";
  if (DOM.simSliderTemp) DOM.simSliderTemp.value = simRoom.temp.toFixed(1);
}

// =============================================================================
// 10. CHART.JS REAL-TIME VISUALIZATION
// =============================================================================
function initChart() {
  const chartCanvas = DOM.telemetryChart;
  if (!chartCanvas) return;

  if (typeof Chart === "undefined") {
    console.warn("[Chart.js] Thư viện Chart.js chưa tải được, bỏ qua khởi tạo biểu đồ động.");
    return;
  }

  const ctx = chartCanvas.getContext("2d");
  syncSelectedRoomToTopState();

  telemetryChart = new Chart(ctx, {
    type: "line",
    data: {
      labels: STATE.history.labels,
      datasets: [
        {
          label: "Khói MQ-2 (PPM)",
          data: STATE.history.ppmData,
          borderColor: "#f59e0b",
          backgroundColor: "rgba(245, 158, 11, 0.12)",
          borderWidth: 2.2,
          pointRadius: 2,
          pointHoverRadius: 5,
          tension: 0.35,
          fill: true,
          yAxisID: "ySmoke"
        },
        {
          label: "Nhiệt độ (°C)",
          data: STATE.history.tempData,
          borderColor: "#06b6d4",
          backgroundColor: "rgba(6, 182, 212, 0.08)",
          borderWidth: 1.8,
          pointRadius: 2,
          tension: 0.35,
          yAxisID: "yTemp"
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#0f172a",
          borderColor: "#334155",
          borderWidth: 1,
          titleFont: { family: "Inter", size: 12 },
          bodyFont: { family: "Inter", size: 11 }
        }
      },
      scales: {
        x: {
          grid: { color: "rgba(0, 0, 0, 0.05)" },
          ticks: { color: "#64748b", font: { family: "JetBrains Mono", size: 10 }, maxTicksLimit: 7 }
        },
        ySmoke: {
          type: "linear",
          position: "left",
          min: 0,
          max: 800,
          grid: { color: "rgba(0, 0, 0, 0.05)" },
          ticks: { color: "#d97706", font: { family: "JetBrains Mono", size: 10 }, stepSize: 200 }
        },
        yTemp: {
          type: "linear",
          position: "right",
          min: 15,
          max: 75,
          grid: { drawOnChartArea: false },
          ticks: { color: "#0284c7", font: { family: "JetBrains Mono", size: 10 } }
        }
      }
    }
  });
}

function pushChartData(ppm, temp) {
  const room = getOrCreateRoom(STATE.selectedDeviceId);
  pushRoomHistory(room, ppm, temp);
  if (telemetryChart) telemetryChart.update("none");
}

// =============================================================================
// 11. TELEGRAM ALERTING & AUDIT TRAIL
// =============================================================================
function dispatchTelegramAlert(htmlMessage) {
  const container = DOM.tgMessagesList;
  if (!container) return;

  const timeStr = new Date().toLocaleTimeString("vi-VN");
  const msgDiv = document.createElement("div");
  msgDiv.className = "tg-msg tg-bot-msg alarm-msg";
  msgDiv.innerHTML = `
    <div class="tg-msg-time">${escapeHtml(timeStr)}</div>
    <div class="tg-msg-bubble">${htmlMessage}</div>
  `;

  container.appendChild(msgDiv);
  container.scrollTop = container.scrollHeight;
}

function addAuditLog(level, eventName, description, fsmState) {
  const now = new Date();
  const timeStr = now.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  const logItem = {
    time: timeStr,
    isoTime: now.toISOString(),
    level,
    event: eventName,
    desc: description,
    fsm: fsmState || STATE.fsmState
  };

  STATE.logs.unshift(logItem);
  if (STATE.logs.length > 80) STATE.logs.pop();

  renderAuditTable();
}

function renderAuditTable() {
  const tbody = DOM.auditTableBody;
  const filter = DOM.logFilterLevel ? DOM.logFilterLevel.value : "ALL";
  if (!tbody) return;

  tbody.innerHTML = "";

  const filtered = STATE.logs.filter((item) => {
    if (filter === "ALL") return true;
    return item.level === filter;
  });

  filtered.slice(0, 30).forEach((log) => {
    const tr = document.createElement("tr");
    const getLvlClass = typeof safeLevelClass === "function" ? safeLevelClass : ((lv) => "lvl-" + String(lv).toLowerCase());

    const tdTime = document.createElement("td");
    tdTime.style.fontFamily = "var(--font-mono)";
    tdTime.style.fontSize = "10px";
    tdTime.style.color = "#64748b";
    tdTime.textContent = log.time || "";

    const tdLvl = document.createElement("td");
    const spanLvl = document.createElement("span");
    spanLvl.className = `badge-level ${getLvlClass(log.level)}`;
    spanLvl.textContent = log.level || "";
    tdLvl.appendChild(spanLvl);

    const tdEvent = document.createElement("td");
    const strongEvent = document.createElement("strong");
    strongEvent.style.color = "#0f172a";
    strongEvent.style.fontSize = "11px";
    strongEvent.textContent = log.event || "";
    tdEvent.appendChild(strongEvent);

    const tdDesc = document.createElement("td");
    tdDesc.style.fontSize = "11px";
    tdDesc.style.color = "#334155";
    tdDesc.textContent = log.desc || "";

    const tdFsm = document.createElement("td");
    tdFsm.style.fontFamily = "var(--font-mono)";
    tdFsm.style.fontSize = "10px";
    tdFsm.style.color = "#2563eb";
    tdFsm.textContent = log.fsm || "";

    tr.appendChild(tdTime);
    tr.appendChild(tdLvl);
    tr.appendChild(tdEvent);
    tr.appendChild(tdDesc);
    tr.appendChild(tdFsm);
    tbody.appendChild(tr);
  });
}

function exportLogsToCsv() {
  if (STATE.logs.length === 0) {
    showToast("Không có nhật ký nào để xuất.", "warning");
    return;
  }
  let csv = "Time,ISO_Timestamp,Level,Event,Description,FSM_State\n";
  STATE.logs.forEach((l) => {
    csv += `"${l.time}","${l.isoTime}","${l.level}","${l.event}","${l.desc.replace(/"/g, '""')}","${l.fsm}"\n`;
  });

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `SmokeAlarm_AuditTrail_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Đã tải xuống tệp Audit Trail CSV", "success");
}

function playAlarmAudioBeep() {
  try {
    if (typeof window === "undefined") return;
    if (!webAudioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      webAudioCtx = new AudioCtx();
    }
    if (webAudioCtx.state === "suspended") {
      webAudioCtx.resume();
    }
    const osc = webAudioCtx.createOscillator();
    const gain = webAudioCtx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(880, webAudioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(440, webAudioCtx.currentTime + 0.3);

    gain.gain.setValueAtTime(0.2, webAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, webAudioCtx.currentTime + 0.35);

    osc.connect(gain);
    gain.connect(webAudioCtx.destination);
    osc.start();
    osc.stop(webAudioCtx.currentTime + 0.35);
  } catch (err) {
    console.debug("Audio output suppressed by browser autoplay policy:", err);
  }
}

// =============================================================================
// 12. CROSS-PLATFORM TEST BENCH PUBLISHERS (SYNC WITH NODE-RED & MQTTX)
// =============================================================================
function publishSimAuthAllRooms() {
  const ts = Math.floor(Date.now() / 1000);
  let sentCount = 0;

  Object.values(ROOM_CATALOG).forEach((meta, idx) => {
    const payload = {
      msg_id: `REQ-AUTH-WEB-${ts}-${idx + 1}`,
      device_id: meta.deviceId,
      mac_address: meta.mac,
      secret_token: CONFIG.authSecretToken,
      timestamp: ts
    };
    if (publishCrossPlatformMessage(CONFIG.topics.v2AuthReq, payload, 1)) {
      sentCount++;
    }
  });

  if (sentCount > 0) {
    addAuditLog("INFO", "WEB_AUTH_3_ROOMS", `Đã gửi Auth V2 cho ${sentCount} phòng (A01, A02, A03) tới Node-RED.`, STATE.fsmState);
    showToast(`Đã gửi Auth 3 phòng lên Node-RED & MQTTX`, "info");
  } else {
    showToast("Chưa kết nối EMQX Broker (hoặc đang ở Local Preview) nên không thể Auth lên Node-RED.", "warning");
  }
}

function buildSimTelemetryPayload(room, ppmVal, tempVal) {
  room.uptimeCounter += 2;
  const isAlarm = ppmVal >= room.alarmThreshold;
  const isWarn = !isAlarm && ppmVal >= 250;
  const fsm = isAlarm ? "ALARM" : (isWarn ? "WARNING" : "SAFE");

  return {
    device_id: room.deviceId,
    uptime_s: room.uptimeCounter,
    mq2_ppm: Number(ppmVal.toFixed(1)),
    mq2_valid: true,
    temp: Number(tempVal.toFixed(1)),
    hum: Number(room.hum.toFixed(1)),
    dht_valid: true,
    fan: isAlarm ? "ON" : "OFF",
    buzzer: isAlarm ? "ON" : "OFF",
    buzzer_muted: false,
    mode: room.fanMode,
    fsm_state: fsm,
    alarm_th: room.alarmThreshold,
    safe_th: room.safeThreshold
  };
}

function applyTestBenchTelemetry(deviceId, ppmVal, tempVal, publishLive = true) {
  const room = getOrCreateRoom(deviceId);
  const payload = buildSimTelemetryPayload(room, ppmVal, tempVal);
  const topic = buildV2Topic(deviceId, "telemetry");

  if (publishLive && publishCrossPlatformMessage(topic, payload, 0)) {
    // Also reflect immediately so sliders feel snappy; broker echo will arrive identically
    handleIncomingMqtt(topic, JSON.stringify(payload));
    addAuditLog("INFO", "WEB_SYNC_TELEMETRY", `Phát MQTT ${room.room} (${deviceId}): ${payload.mq2_ppm} PPM, ${payload.temp}°C`, payload.fsm_state);
    return true;
  }

  // Fallback local preview (when offline or user explicitly selected Local Preview)
  handleIncomingMqtt(topic, JSON.stringify(payload));
  if (STATE.dataSource === "mqtt" && (!mqttClient || !STATE.isConnected)) {
    showToast("Chưa kết nối EMQX: chỉ cập nhật Local Preview trên trình duyệt.", "warning");
  }
  return false;
}

function publishSimResetAllRooms() {
  const wasEvac = STATE.crossZoneEvacuation.active;
  let synced = 0;
  Object.values(ROOM_CATALOG).forEach((meta) => {
    const room = getOrCreateRoom(meta.deviceId);
    room.evacuating = false;
    room.fanState = false;
    room.buzzerActive = false;
    const ok = applyTestBenchTelemetry(meta.deviceId, 120.0, 27.0, true);
    if (ok) {
      synced++;
      if (wasEvac) {
        const evacClearPayload = { action: "EVAC_CLEAR", source: "WEB_RESET" };
        if (meta.deviceId === "ESP32_SMOKE_N09_A01") {
          publishCrossPlatformMessage(CONFIG.topics.cmdBuzzer, evacClearPayload, 1);
        }
        publishCrossPlatformMessage(buildV2Topic(meta.deviceId, "cmd/buzzer"), evacClearPayload, 1);
      }
    }
  });

  STATE.crossZoneEvacuation = {
    active: false,
    sourceDeviceId: null,
    sourceRoom: null,
    targets: [],
    triggeredAt: 0
  };
  syncSelectedRoomToTopState();
  updateUiFromState();

  if (synced > 0) {
    showToast("Đã đồng bộ Reset cả 3 phòng về SAFE (120 PPM) trên Node-RED & MQTTX!", "success");
  } else {
    showToast("Đã Reset cả 3 phòng về SAFE (Local Preview).", "info");
  }
}

// =============================================================================
// 13. EVENT HANDLERS & USER INTERACTIONS
// =============================================================================
function initEventHandlers() {
  // Clickable floorplan rooms
  Object.values(ROOM_CATALOG).forEach((meta) => {
    const zoneEl = DOM[meta.zoneId];
    if (zoneEl && typeof zoneEl.addEventListener === "function") {
      zoneEl.addEventListener("click", () => {
        selectRoom(meta.deviceId);
        showToast(`Đang xem trạm ${meta.room} (${meta.zoneName})`, "info");
      });
      zoneEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectRoom(meta.deviceId);
        }
      });
    }
  });

  // Role selector
  if (DOM.userRoleSelect && DOM.currentRoleBadge) {
    DOM.userRoleSelect.addEventListener("change", (e) => {
      STATE.userRole = e.target.value;
      let label = "Quyền: Kỹ thuật viên";
      if (STATE.userRole === "admin") label = "Quyền: Quản trị viên (Toàn quyền)";
      else if (STATE.userRole === "viewer") label = "Quyền: Người dân (Chỉ xem)";
      DOM.currentRoleBadge.textContent = label;
      showToast(`Đã chuyển vai trò: [${e.target.selectedOptions[0].text}]`, "info");
      addAuditLog("INFO", "ROLE_SWITCH", `Người dùng đổi vai trò sang: ${STATE.userRole.toUpperCase()}`, STATE.fsmState);
    });
  }

  // Fan controls
  if (DOM.btnFanOn) {
    DOM.btnFanOn.addEventListener("click", () => {
      if (!checkRolePermission("operator", "bật quạt cưỡng bức")) return;
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      room.fanState = true;
      room.fanMode = "MANUAL";
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdFan", { action: "ON", user: STATE.userRole });
      addAuditLog("INFO", "MANUAL_FAN_ON", `Phát lệnh DOWNLINK bật quạt phòng ${room.room}.`, STATE.fsmState);
      showToast(`Đã gửi lệnh Downlink: BẬT QUẠT (${room.room})`, "success");
      updateUiFromState();
    });
  }

  if (DOM.btnFanOff) {
    DOM.btnFanOff.addEventListener("click", () => {
      if (!checkRolePermission("operator", "tắt quạt")) return;
      if (STATE.fsmState === "ALARM" && STATE.userRole !== "admin") {
        showToast("TỪ CHỐI LỆNH: Hệ thống đang BÁO ĐỘNG HỎA HOẠN, cấm ngắt quạt hút khói!", "danger");
        addAuditLog("WARN", "OVERRIDE_REJECTED", "Từ chối lệnh tắt quạt do quy tắc an toàn PCCC khi khói nguy cấp.", STATE.fsmState);
        return;
      }
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      room.fanState = false;
      room.fanMode = "MANUAL";
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdFan", { action: "OFF", user: STATE.userRole });
      addAuditLog("INFO", "MANUAL_FAN_OFF", `Phát lệnh DOWNLINK tắt quạt phòng ${room.room}.`, STATE.fsmState);
      showToast(`Đã gửi lệnh Downlink: TẮT QUẠT (${room.room})`, "info");
      updateUiFromState();
    });
  }

  if (DOM.btnFanAuto) {
    DOM.btnFanAuto.addEventListener("click", () => {
      if (!checkRolePermission("operator", "chuyển chế độ tự động")) return;
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      room.fanMode = "AUTO";
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdMode", { mode: "AUTO" });
      showToast(`Chế độ quạt ${room.room}: Tự động theo FSM`, "info");
      updateUiFromState();
    });
  }

  // Buzzer controls
  if (DOM.btnBuzzerMute) {
    DOM.btnBuzzerMute.addEventListener("click", () => {
      if (!checkRolePermission("operator", "tắt tiếng còi")) return;
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      room.isMuted = true;
      room.muteRemainingSec = 180;
      room.buzzerActive = false;
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdBuzzer", { action: "MUTE", duration: 180 });
      addAuditLog("WARN", "BUZZER_MUTED", `Đã tạm tắt còi 180s tại ${room.room} để ban quản lý xử lý hiện trường.`, STATE.fsmState);
      showToast(`Đã ngắt tiếng còi ${room.room} trong 180 giây!`, "warning");

      if (muteInterval) clearInterval(muteInterval);
      muteInterval = setInterval(() => {
        room.muteRemainingSec--;
        if (room.muteRemainingSec <= 0) {
          clearInterval(muteInterval);
          room.isMuted = false;
          if (room.fsmState === "ALARM") room.buzzerActive = true;
          addAuditLog("INFO", "BUZZER_UNMUTED", `Hết thời gian Mute 180s tại ${room.room}.`, room.fsmState);
        }
        if (room.deviceId === STATE.selectedDeviceId) syncSelectedRoomToTopState();
        updateUiFromState();
      }, 1000);

      updateUiFromState();
    });
  }

  if (DOM.btnBuzzerUnmute) {
    DOM.btnBuzzerUnmute.addEventListener("click", () => {
      if (!checkRolePermission("operator", "hủy mute còi")) return;
      if (muteInterval) clearInterval(muteInterval);
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      room.isMuted = false;
      room.muteRemainingSec = 0;
      if (room.fsmState === "ALARM") room.buzzerActive = true;
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdBuzzer", { action: "UNMUTE" });
      addAuditLog("INFO", "BUZZER_UNMUTED_MANUAL", `Đã hủy Mute còi thủ công tại ${room.room}.`, STATE.fsmState);
      showToast(`Đã kích hoạt lại âm thanh còi (${room.room})!`, "info");
      updateUiFromState();
    });
  }

  if (DOM.btnBuzzerTest) {
    DOM.btnBuzzerTest.addEventListener("click", () => {
      if (!checkRolePermission("operator", "kiểm tra còi")) return;
      sendDownlinkCommand("cmdBuzzer", { action: "TEST" });
      playAlarmAudioBeep();
      showToast("ESP32: Đang thực hiện Beep Test 0.5s...", "info");
    });
  }

  // Sensitivity Day/Night Mode
  if (DOM.btnModeDay) {
    DOM.btnModeDay.addEventListener("click", () => {
      if (!checkRolePermission("admin", "chỉnh ngưỡng độ nhạy")) return;
      STATE.sensitivityMode = "DAY";
      Object.values(STATE.rooms).forEach((r) => {
        r.alarmThreshold = CONFIG.thresholds.alarmDay;
        r.safeThreshold = CONFIG.thresholds.safeDay;
      });
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdScheduler", { mode: "DAY" });
      addAuditLog("INFO", "SENSITIVITY_MODE", "Chuyển toàn sàn sang Chế độ Ban ngày (Ngưỡng 400 PPM)", STATE.fsmState);
      showToast("Đã chuyển Chế độ Ban ngày (Ngưỡng 400 PPM)", "info");
      updateUiFromState();
    });
  }

  if (DOM.btnModeNight) {
    DOM.btnModeNight.addEventListener("click", () => {
      if (!checkRolePermission("admin", "chỉnh ngưỡng độ nhạy")) return;
      STATE.sensitivityMode = "NIGHT";
      Object.values(STATE.rooms).forEach((r) => {
        r.alarmThreshold = CONFIG.thresholds.alarmNight;
        r.safeThreshold = CONFIG.thresholds.safeNight;
      });
      syncSelectedRoomToTopState();
      sendDownlinkCommand("cmdScheduler", { mode: "NIGHT" });
      addAuditLog("WARN", "SENSITIVITY_MODE", "Kích hoạt Chế độ Ban đêm (Hạ ngưỡng 350 PPM tăng nhạy)", STATE.fsmState);
      showToast("Đã kích hoạt Chế độ Ban đêm (Ngưỡng 350 PPM)", "warning");
      updateUiFromState();
    });
  }

  // Telegram actions
  if (DOM.btnTestTgAlert) {
    DOM.btnTestTgAlert.addEventListener("click", () => {
      const meta = getRoomMeta(STATE.selectedDeviceId);
      dispatchTelegramAlert(
        `🧪 <b>THỬ NGHIỆM KÊNH CẢNH BÁO TELEGRAM</b>\n` +
        `Trạm: <code>${escapeHtml(meta.deviceId)}</code> (${escapeHtml(meta.room)})\n` +
        `Thời gian: <code>${escapeHtml(new Date().toLocaleString("vi-VN"))}</code>\n` +
        `Trạng thái kết nối Webhook: <b>THÀNH CÔNG</b>`
      );
      showToast("Đã phát tin cảnh báo thử nghiệm tới Telegram Bot", "success");
    });
  }

  if (DOM.btnClearTgHistory) {
    DOM.btnClearTgHistory.addEventListener("click", () => {
      if (DOM.tgMessagesList) DOM.tgMessagesList.innerHTML = "";
      showToast("Đã dọn sạch tin nhắn Telegram", "info");
    });
  }

  // Audit export
  if (DOM.btnExportLogs) DOM.btnExportLogs.addEventListener("click", exportLogsToCsv);
  if (DOM.logFilterLevel) DOM.logFilterLevel.addEventListener("change", renderAuditTable);

  // Modal Test Bench
  const simModal = DOM.simModal;
  if (DOM.btnToggleSimModal && simModal) {
    DOM.btnToggleSimModal.addEventListener("click", () => {
      if (DOM.simTargetRoom) DOM.simTargetRoom.value = STATE.selectedDeviceId;
      updateUiFromState();
      simModal.classList.add("active");
    });
  }
  if (DOM.btnCloseSimModal && simModal) {
    DOM.btnCloseSimModal.addEventListener("click", () => simModal.classList.remove("active"));
  }
  if (DOM.btnApplySim && simModal) {
    DOM.btnApplySim.addEventListener("click", () => simModal.classList.remove("active"));
  }

  if (DOM.simTargetRoom) {
    DOM.simTargetRoom.addEventListener("change", (e) => {
      selectRoom(e.target.value);
    });
  }

  if (DOM.btnSyncAuth3Rooms) {
    DOM.btnSyncAuth3Rooms.addEventListener("click", publishSimAuthAllRooms);
  }

  if (DOM.btnSimResetAll) {
    DOM.btnSimResetAll.addEventListener("click", publishSimResetAllRooms);
  }

  if (DOM.btnPublishSimTelemetry) {
    DOM.btnPublishSimTelemetry.addEventListener("click", () => {
      const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
      const ppmVal = DOM.simSliderSmoke ? parseFloat(DOM.simSliderSmoke.value) : STATE.ppm;
      const tempVal = DOM.simSliderTemp ? parseFloat(DOM.simSliderTemp.value) : STATE.temp;
      const sent = applyTestBenchTelemetry(targetId, ppmVal, tempVal, true);
      if (sent) {
        const meta = getRoomMeta(targetId);
        showToast(`Đã phát Telemetry ${meta.room} (${ppmVal} PPM) tới Node-RED & MQTTX`, "success");
      }
    });
  }

  // Sliders input: live UI preview + publish on change (release)
  if (DOM.simSliderSmoke) {
    DOM.simSliderSmoke.addEventListener("input", (e) => {
      const val = parseFloat(e.target.value);
      if (DOM.simLblSmoke) DOM.simLblSmoke.textContent = val.toFixed(1) + " PPM";
      if (STATE.dataSource === "sim") {
        const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
        const tempVal = DOM.simSliderTemp ? parseFloat(DOM.simSliderTemp.value) : STATE.temp;
        applyTestBenchTelemetry(targetId, val, tempVal, false);
      }
    });
    DOM.simSliderSmoke.addEventListener("change", (e) => {
      if (STATE.dataSource === "mqtt") {
        const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
        const val = parseFloat(e.target.value);
        const tempVal = DOM.simSliderTemp ? parseFloat(DOM.simSliderTemp.value) : STATE.temp;
        applyTestBenchTelemetry(targetId, val, tempVal, true);
      }
    });
  }

  if (DOM.simSliderTemp) {
    DOM.simSliderTemp.addEventListener("input", (e) => {
      const val = parseFloat(e.target.value);
      if (DOM.simLblTemp) DOM.simLblTemp.textContent = val.toFixed(1) + " °C";
      if (STATE.dataSource === "sim") {
        const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
        const ppmVal = DOM.simSliderSmoke ? parseFloat(DOM.simSliderSmoke.value) : STATE.ppm;
        applyTestBenchTelemetry(targetId, ppmVal, val, false);
      }
    });
    DOM.simSliderTemp.addEventListener("change", (e) => {
      if (STATE.dataSource === "mqtt") {
        const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
        const val = parseFloat(e.target.value);
        const ppmVal = DOM.simSliderSmoke ? parseFloat(DOM.simSliderSmoke.value) : STATE.ppm;
        applyTestBenchTelemetry(targetId, ppmVal, val, true);
      }
    });
  }

  if (DOM.btnSimDisconnect) {
    DOM.btnSimDisconnect.addEventListener("click", () => {
      const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
      const lwtMsg = { device_id: targetId, status: "offline", eventType: "LWT" };
      if (!publishCrossPlatformMessage(CONFIG.topics.lwt, lwtMsg, 1)) {
        setOfflineState(targetId);
      } else {
        addAuditLog("WARN", "WEB_LWT_OFFLINE", `Đã gửi LWT Offline cho ${targetId} lên Broker.`, STATE.fsmState);
      }
    });
  }

  if (DOM.btnSimReconnect) {
    DOM.btnSimReconnect.addEventListener("click", () => {
      const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId;
      const lwtMsg = { device_id: targetId, status: "online" };
      if (!publishCrossPlatformMessage(CONFIG.topics.lwt, lwtMsg, 1)) {
        handleIncomingMqtt(CONFIG.topics.lwt, JSON.stringify(lwtMsg));
      } else {
        addAuditLog("INFO", "WEB_LWT_ONLINE", `Đã gửi LWT Online khôi phục ${targetId} lên Broker.`, "SAFE");
      }
      showToast(`Đã khôi phục kết nối trạm ${getRoomMeta(targetId).room}!`, "success");
    });
  }

  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    const radios = document.querySelectorAll('input[name="dataSource"]');
    radios.forEach((radio) => {
      radio.addEventListener("change", (e) => {
        STATE.dataSource = e.target.value;
        showToast(
          STATE.dataSource === "mqtt"
            ? "Đã chuyển sang chế độ MQTT Đồng bộ đa nền tảng"
            : "Đã chuyển sang chế độ Local Preview",
          "info"
        );
      });
    });
  }

  // Banner Actions
  if (DOM.btnBannerMute && DOM.btnBuzzerMute) {
    DOM.btnBannerMute.addEventListener("click", () => DOM.btnBuzzerMute.click());
  }
  if (DOM.btnBannerAcknowledge) {
    DOM.btnBannerAcknowledge.addEventListener("click", () => {
      addAuditLog("INFO", "INCIDENT_ACKNOWLEDGED", `Người dùng (${STATE.userRole}) xác nhận đã tiếp nhận sự cố.`, STATE.fsmState);
      showToast("Đã xác nhận sự cố an toàn PCCC", "success");
    });
  }
}

// =============================================================================
// 14. FAULT INJECTION SANDBOX HANDLERS (WEEK 7 BINDINGS)
// =============================================================================
function initFaultInjectionHandlers() {
  if (DOM.btnFaultMq2) {
    DOM.btnFaultMq2.addEventListener("click", () => {
      const targetId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(targetId);
      sendDownlinkCommand("cmdInjectFault", { fault: "MQ2_DISCONNECT", device_id: targetId });
      if (targetId !== "ESP32_SMOKE_N09_A01") {
        const topic = buildV2Topic(targetId, "telemetry");
        publishCrossPlatformMessage(topic, {
          device_id: targetId,
          uptime_s: ++room.uptimeCounter,
          mq2_ppm: null,
          mq2_valid: false,
          temp: room.temp,
          hum: room.hum,
          dht_valid: true,
          fsm_state: "FAULT"
        }, 0);
      }
      room.health.mq2 = "FAULT";
      room.fsmState = "FAULT";
      syncSelectedRoomToTopState();
      addAuditLog("CRITICAL", "FAULT_INJECTION_MQ2", `Kích hoạt mô phỏng đứt dây cảm biến MQ-2 (${room.room}).`, "FAULT");
      showToast(`Đã gửi giả lập sự cố Đứt dây MQ-2 (${room.room})`, "danger");
      updateUiFromState();
    });
  }

  if (DOM.btnFaultDht) {
    DOM.btnFaultDht.addEventListener("click", () => {
      const targetId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(targetId);
      sendDownlinkCommand("cmdInjectFault", { fault: "DHT_NAN", device_id: targetId });
      room.health.dht = "FAULT";
      room.fsmState = "FAULT";
      syncSelectedRoomToTopState();
      addAuditLog("CRITICAL", "FAULT_INJECTION_DHT", `Kích hoạt mô phỏng lỗi DHT22 (NaN) tại ${room.room}.`, "FAULT");
      showToast(`Đã gửi giả lập sự cố Lỗi DHT22 (${room.room})`, "danger");
      updateUiFromState();
    });
  }

  if (DOM.btnFaultActuator) {
    DOM.btnFaultActuator.addEventListener("click", () => {
      const targetId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(targetId);
      sendDownlinkCommand("cmdInjectFault", { fault: "ACTUATOR_FAULT", device_id: targetId });
      room.health.actuator = "FAULT";
      syncSelectedRoomToTopState();
      addAuditLog("WARN", "FAULT_INJECTION_ACTUATOR", `Kích hoạt mô phỏng kẹt Rơ-le quạt (${room.room}).`, STATE.fsmState);
      showToast(`Đã gửi giả lập sự cố Kẹt Rơ-le quạt (${room.room})`, "warning");
      updateUiFromState();
    });
  }

  if (DOM.btnSyncBuffer) {
    DOM.btnSyncBuffer.addEventListener("click", () => {
      addAuditLog("INFO", "OFFLINE_SYNC_REQ", "Yêu cầu đồng bộ 20 bản ghi bộ đệm ngoại tuyến (Circular Buffer).", STATE.fsmState);
      showToast("Đang đồng bộ 20 bản ghi ngoại tuyến từ vòng đệm ESP32...", "info");
      setTimeout(() => {
        showToast("Đồng bộ dữ liệu ngoại tuyến thành công 100%!", "success");
      }, 1200);
    });
  }

  if (DOM.btnClearAllFaults) {
    DOM.btnClearAllFaults.addEventListener("click", () => {
      const targetId = STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
      const room = getOrCreateRoom(targetId);
      sendDownlinkCommand("cmdInjectFault", { fault: "CLEAR", device_id: targetId });
      room.health.mq2 = "OK";
      room.health.dht = "OK";
      room.health.actuator = "OK";
      room.health.watchdog = "OK";
      room.fsmState = "SAFE";
      syncSelectedRoomToTopState();
      addAuditLog("INFO", "FAULT_RESTORED", `Đã xóa toàn bộ sự cố mô phỏng tại ${room.room}. Trở về SAFE.`, "SAFE");
      showToast(`Đã khôi phục toàn bộ cảm biến ${room.room} về SAFE!`, "success");
      updateUiFromState();
    });
  }
}

// Preset helper called from inline buttons in #simModal
const setSimPreset = function (ppmVal, tempVal) {
  const targetId = (DOM.simTargetRoom && DOM.simTargetRoom.value) || STATE.selectedDeviceId || "ESP32_SMOKE_N09_A01";
  const meta = getRoomMeta(targetId);
  if (DOM.simSliderSmoke) DOM.simSliderSmoke.value = ppmVal;
  if (DOM.simLblSmoke) DOM.simLblSmoke.textContent = Number(ppmVal).toFixed(1) + " PPM";
  if (DOM.simSliderTemp) DOM.simSliderTemp.value = tempVal;
  if (DOM.simLblTemp) DOM.simLblTemp.textContent = Number(tempVal).toFixed(1) + " °C";

  const synced = applyTestBenchTelemetry(targetId, ppmVal, tempVal, true);
  if (synced) {
    showToast(`Đã gửi lên MQTT (${meta.room}): ${ppmVal} PPM, ${tempVal}°C`, "info");
  } else {
    showToast(`Local Preview (${meta.room}): ${ppmVal} PPM, ${tempVal}°C`, "info");
  }
};
if (typeof window !== "undefined") {
  window.setSimPreset = setSimPreset;
}

function initSimulatorDefaults() {
  setInterval(() => {
    // Only generate local preview drift when user explicitly switches to Local Preview ("sim")
    if (STATE.dataSource === "sim" && STATE.fsmState === "SAFE" && DOM.simModal && !DOM.simModal.classList.contains("active")) {
      const room = getOrCreateRoom(STATE.selectedDeviceId);
      const delta = (Math.random() - 0.5) * 3;
      room.ppm = Math.max(80, Math.min(220, room.ppm + delta));
      syncSelectedRoomToTopState();
      updateUiFromState();
      pushChartData(STATE.ppm, STATE.temp);
    }
  }, 2500);
}

// =============================================================================
// 15. TOAST & CLOCK UTILITIES
// =============================================================================
function showToast(message, type = "info") {
  const container = DOM.toastContainer;
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast toast-${type}`;

  let icon = "ℹ️";
  if (type === "success") icon = "✅";
  else if (type === "danger") icon = "🚨";
  else if (type === "warning") icon = "⚠️";

  const iconSpan = document.createElement("span");
  iconSpan.textContent = icon;
  const msgSpan = document.createElement("span");
  msgSpan.textContent = message;

  toast.appendChild(iconSpan);
  toast.appendChild(document.createTextNode(" "));
  toast.appendChild(msgSpan);
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateX(50px)";
    toast.style.transition = "all 0.3s ease";
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

function initClock() {
  const el = DOM.clockDisplay;
  if (!el) return;

  setInterval(() => {
    el.textContent = new Date().toLocaleTimeString("vi-VN");
  }, 1000);
}

// =============================================================================
// 16. SANITIZATION & COMMONJS EXPORTS (FOR TESTING)
// =============================================================================
function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    CONFIG,
    ROOM_CATALOG,
    STATE,
    DOM,
    escapeHtml,
    renderAuditTable,
    showToast,
    handleMqttMessage: handleIncomingMqtt,
    handleIncomingMqtt,
    updateUiFromState,
    setOfflineState,
    addAuditLog,
    selectRoom
  };
}
