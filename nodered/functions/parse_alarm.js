// Standalone Node-RED Function body: live alarm transitions.
let d = msg.payload;
if (Buffer.isBuffer(d)) d = d.toString('utf8');
if (typeof d === 'string') {
  try { d = JSON.parse(d); } catch { return null; }
}
if (!d || typeof d !== 'object' || Array.isArray(d)) return null;

// The V1 mirror is A01 only. Never turn a mismatched V2 packet into an A01 command.
const primary = 'ESP32_SMOKE_N09_A01';
const rooms = { ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' };
const legacy = 'Nhom09/smoke/event/alarm';
const id = d.device_id === undefined && (!msg.topic || msg.topic === legacy) ? primary : d.device_id;
if (typeof id !== 'string') return null;
if (msg.topic !== undefined) {
  if (!Object.prototype.hasOwnProperty.call(rooms, id) ||
      (msg.topic !== `Nhom09/smoke/v2/HUIT_A/F03/${rooms[id]}/${id}/event/alarm` &&
       !(msg.topic === legacy && id === primary))) return null;
} else if (!Object.prototype.hasOwnProperty.call(rooms, id) && !/^A0[123]$/.test(id)) return null;
const finite = v => (typeof v === 'number' || (typeof v === 'string' && v.trim())) &&
  Number.isFinite(Number(v)) ? Number(v) : null;
const age = finite(d.uptime_s ?? d.uptime_sec);

const canonical = { SMOKE_ALERT: 'SMOKE_ALARM', SMOKE_ALARM: 'SMOKE_ALARM',
  SMOKE_SAFE: 'SMOKE_SAFE', SENSOR_FAULT: 'SENSOR_FAULT' };
const kind = k => typeof k === 'string' && Object.prototype.hasOwnProperty.call(canonical, k) ? canonical[k] : null;
const modern = kind(d.event_type), old = kind(d.event);
if (modern && old && modern !== old) return null;
const normalizedEvent = modern || old;
if (!normalizedEvent) return null; // Unknown/malformed data is not smoke onset.
const ppm = finite(d.ppm === undefined ? d.mq2_ppm : d.ppm);
const threshold = finite(d.threshold);
const eventId = d.event_id;
if (eventId != null && (typeof eventId !== 'string' || !eventId.length || eventId.length > 96)) return null;

// The ID is opaque for dedup. The formatter's exact decimal suffix can also recover
// uint64 seq even if Node-RED's MQTT JSON decoder already rounded its Number.
const decimal = s => typeof s === 'string' && /^(0|[1-9]\d{0,19})$/.test(s);
const prefix = typeof d.boot_id === 'string' ? id + '-' + d.boot_id + '-' : null;
const suffix = eventId && prefix && eventId.startsWith(prefix) ? eventId.slice(prefix.length) : null;
const seq = decimal(suffix) ? suffix : decimal(d.seq) ? d.seq :
  Number.isSafeInteger(d.seq) && d.seq >= 0 ? String(d.seq) : null;
if (eventId != null) {
  const cache = flow.get('alarmEventIds') || [];
  const key = JSON.stringify([id, eventId]);
  if (cache.includes(key)) return null;
  cache.push(key);
  flow.set('alarmEventIds', cache.slice(-512));
} else {
  // Bounded five-second mirror cache. Distinct samples/identities remain independent.
  const now = Date.now();
  const cache = (flow.get('legacyAlarmMirrors') || []).filter(e => now >= e.at && now - e.at <= 5000);
  const key = JSON.stringify([id, normalizedEvent, age, age === null ? ppm : null]);
  if (cache.some(e => e.key === key)) return null;
  cache.push({ key, at: now });
  flow.set('legacyAlarmMirrors', cache.slice(-128));
}
return { _msgid: msg._msgid, topic: msg.topic, eventType: 'ALARM_EVENT', deviceId: id, uptime: age,
  normalizedEvent, eventName: normalizedEvent, schemaVer: d.schema_ver, bootId: d.boot_id,
  seq, eventId, rawEventType: d.event_type, event: d.event, severity: d.severity,
  ppm, threshold, text: d.msg,
  payload: { device_id: id, uptime_s: age, schema_ver: d.schema_ver, boot_id: d.boot_id, seq,
    event_id: eventId, event_type: d.event_type, event: d.event, severity: d.severity, ppm, threshold, msg: d.msg } };
