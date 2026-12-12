// Three known stations; HUIT civil time is UTC+07 (independent of the host TZ).
const now = Date.now();
const h = new Date(now + 7 * 3600000).getUTCHours();
const mode = h < 6 || h >= 22 ? 'NIGHT' : 'DAY';
if (flow.get('activeSchedule') === mode) return null;

const base = 'Nhom09/smoke';
const states = flow.get('schedulerByDevice') || {};
const pending = flow.get('pendingCommands') || {};
const serial = (flow.get('schedulerSerial') || 0) + 1;
const out = [];
let legacy;
for (const [suffix, room] of [['A01', 'P302'], ['A02', 'P303'], ['A03', 'P304']]) {
  const device = 'ESP32_SMOKE_N09_' + suffix;
  const id = 'sch-' + suffix + '-' + now.toString(36) + '-' + serial.toString(36);
  const payload = JSON.stringify({ schema_ver: 2, device_id: device, cmd_id: id, source_mode: 'auto', mode });
  const topic = base + '/v2/HUIT_A/F03/' + room + '/' + device + '/cmd/scheduler';
  const wire = { topic, payload, qos: 1, retain: false };
  if (suffix === 'A01') {
    wire.schedulerIntent = true; // local trace only; never part of payload
    legacy = { topic: base + '/cmd/scheduler', payload, qos: 1, retain: false };
  }
  out.push(wire);
  // An ACK for a superseded window must never confirm the new window.
  pending[device] = { [id]: { cmd: 'cmd_scheduler', desiredMode: mode, deadlineMs: now + 30000 } };
  states[device] = Object.assign({ applied: null, observed: null }, states[device], {
    desired: mode, state: 'pending', result: null
  });
}
flow.set('schedulerSerial', serial);
flow.set('pendingCommands', pending);
flow.set('schedulerByDevice', states);
flow.set('activeSchedule', mode);
out.push(legacy);
return [out]; // Node-RED: four messages, one output
