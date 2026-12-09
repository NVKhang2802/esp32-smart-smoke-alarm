// Standalone Node-RED Function body: keep-alive presence.
let d = msg.payload;
if (Buffer.isBuffer(d)) d = d.toString('utf8');
if (typeof d === 'string') {
  try { d = JSON.parse(d); } catch { return null; }
}
if (!d || typeof d !== 'object' || Array.isArray(d)) return null;

// The V1 mirror is A01 only. Never turn a mismatched V2 packet into an A01 command.
const primary = 'ESP32_SMOKE_N09_A01';
const rooms = { ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' };
const legacy = 'Nhom09/smoke/keep_alive';
const id = d.device_id === undefined && (!msg.topic || msg.topic === legacy) ? primary : d.device_id;
if (typeof id !== 'string') return null;
if (msg.topic !== undefined) {
  if (!Object.prototype.hasOwnProperty.call(rooms, id) ||
      (msg.topic !== `Nhom09/smoke/v2/HUIT_A/F03/${rooms[id]}/${id}/keep_alive` &&
       !(msg.topic === legacy && id === primary))) return null;
} else if (!Object.prototype.hasOwnProperty.call(rooms, id) && !/^A0[123]$/.test(id)) return null;
const finite = v => (typeof v === 'number' || (typeof v === 'string' && v.trim())) &&
  Number.isFinite(Number(v)) ? Number(v) : null;
const age = finite(d.uptime_s ?? d.uptime_sec);

// Bounded five-second mirror cache. Distinct samples/identities remain independent.
if (age !== null) {
  const now = Date.now();
  const cache = (flow.get('heartbeatMirrors') || []).filter(e => now >= e.at && now - e.at <= 5000);
  const key = JSON.stringify([id, age]);
  if (cache.some(e => e.key === key)) return null;
  cache.push({ key, at: now });
  flow.set('heartbeatMirrors', cache.slice(-128));
}

// Project known fields into a NEW message. No raw payload, session_key or credential
// can reach the engine, dashboard, logs or debug output from this reader.
const status = ['HEALTHY', 'DEGRADED', 'FAULT'].includes(d.status) ? d.status : undefined;
const state = ['SAFE', 'WARNING', 'COOLDOWN', 'ALARM', 'FAULT'].includes(d.fsm_state) ? d.fsm_state : undefined;
return { _msgid: msg._msgid, topic: msg.topic, eventType: 'KEEP_ALIVE', deviceId: id,
  uptime: age, freeHeap: finite(d.free_heap_bytes), wifiRssi: finite(d.wifi_rssi_dbm),
  status, fsmState: state };
