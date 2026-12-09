// Strictly bind the topic to the payload identity before consulting any pending command.
let d = msg.payload;
if (Buffer.isBuffer(d)) d = d.toString('utf8');
if (typeof d === 'string') {
  if (Buffer.byteLength(d, 'utf8') > 432) return null;
  try { d = JSON.parse(d); } catch (_) { return null; }
}
if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
const rooms = { ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' };
const id = d.device_id;
if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(rooms, id)) return null;
const expected = 'Nhom09/smoke/v2/HUIT_A/F03/' + rooms[id] + '/' + id + '/status';
if (msg.topic !== expected && !(id === 'ESP32_SMOKE_N09_A01' && msg.topic === 'Nhom09/smoke/status')) return null;
if (d.cmd !== 'cmd_scheduler' && d.cmd !== 'system') return null;
if (!['ACCEPTED','REJECTED_SAFETY_LOCK','REJECTED_BAD_PAYLOAD','REJECTED_UNKNOWN_ACTION'].includes(d.result)) return null;
if (d.cmd === 'cmd_scheduler' && !(typeof d.cmd_id === 'string' && /^[A-Za-z0-9._:-]{1,48}$/.test(d.cmd_id))) return null;
const a = d.applied_state && typeof d.applied_state === 'object' ? d.applied_state : {};
return { eventType: 'STATUS_ACK', deviceId: id, cmd: d.cmd, cmdId: d.cmd_id, result: d.result,
  authPass: d.cmd === 'system' && d.detail === 'AUTH_PASS' && d.result === 'ACCEPTED',
  observedMode: a.schedule, alarmTh: a.alarm_th, safeTh: a.safe_th };
