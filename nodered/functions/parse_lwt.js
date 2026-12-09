// All three firmware stations share ONE retained legacy slot. Apply it only to
// the named station. A raw online/offline value is understood but has no attribution.
if (msg.topic !== undefined && msg.topic !== 'Nhom09/smoke/lwt') return null;
let value = Buffer.isBuffer(msg.payload) ? msg.payload.toString('utf8') : msg.payload;
if (typeof value === 'string') {
  try { value = JSON.parse(value); } catch { /* legacy unquoted online/offline */ }
}
let id = null, state;
if (typeof value === 'string') state = value;
else if (value && typeof value === 'object' && !Array.isArray(value)) {
  if (typeof value.device_id !== 'string') return null; // unidentified retained JSON is not evidence about A01
  id = value.device_id;
  state = value.status;
} else return null;
if (id !== null && (msg.topic !== undefined ? !/^ESP32_SMOKE_N09_A0[123]$/.test(id) : !/^[A-Za-z0-9_-]{1,32}$/.test(id))) return null;
if (typeof state !== 'string') return null;
state = state.trim().toLowerCase();
if (state !== 'online' && state !== 'offline') return null;
return { _msgid: msg._msgid, topic: msg.topic, eventType: 'LWT', deviceId: id, isOnline: state === 'online', retained: msg.retain === true };
