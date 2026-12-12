// Standalone Node-RED Function body: live telemetry.
let d = msg.payload;
if (Buffer.isBuffer(d)) d = d.toString('utf8');
if (typeof d === 'string') {
  try { d = JSON.parse(d); } catch { return null; }
}
if (!d || typeof d !== 'object' || Array.isArray(d)) return null;

// The V1 mirror is A01 only. Never turn a mismatched V2 packet into an A01 command.
const primary = 'ESP32_SMOKE_N09_A01';
const rooms = { ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' };
const legacy = 'Nhom09/smoke/telemetry';
const id = d.device_id === undefined && (!msg.topic || msg.topic === legacy) ? primary : d.device_id;
if (typeof id !== 'string') return null;
if (msg.topic !== undefined) {
  if (!Object.prototype.hasOwnProperty.call(rooms, id) ||
      (msg.topic !== `Nhom09/smoke/v2/HUIT_A/F03/${rooms[id]}/${id}/telemetry` &&
       !(msg.topic === legacy && id === primary))) return null;
} else if (!Object.prototype.hasOwnProperty.call(rooms, id) && !/^A0[123]$/.test(id)) return null;
const finite = v => (typeof v === 'number' || (typeof v === 'string' && v.trim())) &&
  Number.isFinite(Number(v)) ? Number(v) : null;
const age = finite(d.uptime_s ?? d.uptime_sec);

const ppm = finite(d.mq2_ppm);
const mq2Valid = (d.mq2_valid === undefined || d.mq2_valid === true) && ppm !== null;
const state = ['SAFE', 'WARNING', 'COOLDOWN', 'ALARM', 'FAULT'].includes(d.fsm_state) ? d.fsm_state : undefined;
// Bounded five-second mirror cache. Distinct samples/identities remain independent.
if (age !== null) {
  const now = Date.now();
  const cache = (flow.get('telemetryMirrors') || []).filter(e => now >= e.at && now - e.at <= 5000);
  const key = JSON.stringify([id, age, state, mq2Valid ? ppm : null, mq2Valid]);
  if (cache.some(e => e.key === key)) return null;
  cache.push({ key, at: now });
  flow.set('telemetryMirrors', cache.slice(-128));
}

return { _msgid: msg._msgid, topic: msg.topic, eventType: 'TELEMETRY', deviceId: id, uptime: age,
  ppm: mq2Valid ? ppm : null, mq2Valid, temp: finite(d.temp), hum: finite(d.hum),
  dhtValid: (d.dht_valid === undefined || d.dht_valid === true) && finite(d.temp) !== null,
  fsmState: state, alarmTh: finite(d.alarm_th), safeTh: finite(d.safe_th) };
