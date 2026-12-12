// Backfill only. Return an allowlisted message, never broker payloads or live events.
const shared = 'Nhom09/smoke/history/sync';
const rooms = { ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' };
const maxRows = 200, maxUint64 = '18446744073709551615';
const reject = reason => { node.error('HISTORY_SYNC_REJECTED: ' + reason); return null; };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = (value, limit) => typeof value === 'string' && value.length > 0 &&
  value.length <= limit && !/[^A-Za-z0-9_.:-]/.test(value);
const decimal = value => {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    value = String(value);
  }
  if (typeof value !== 'string' || !value.length || value.length > 20 || /[^0-9]/.test(value) ||
      (value.length > 1 && value[0] === '0') || (value.length === 20 && value > maxUint64)) return null;
  return value;
};

// Match a number already rounded by an upstream JSON parser against the exact
// event suffix, using integer round-to-nearest-even (no uint64 → Number).
const roundedMatches = (digits, rounded) => {
  const n = BigInt(digits);
  const step = 1n << BigInt(Math.max(0, n.toString(2).length - 53));
  const q = n / step, twiceRem = 2n * (n % step);
  const up = twiceRem > step || (twiceRem === step && q % 2n === 1n);
  return BigInt(rounded) === (up ? q + 1n : q) * step;
};

const scope = /^Nhom09\/smoke\/v2\/HUIT_A\/F03\/(P30[234])\/(ESP32_SMOKE_N09_A0[123])\/history\/sync$/.exec(msg.topic);
if (msg.topic !== shared && (!scope || scope[0] !== msg.topic || rooms[scope[2]] !== scope[1])) {
  return reject('invalid route or station/room');
}
let data = msg.payload;
if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
  if (data.length > 131072) return reject('batch too large');
  data = data.toString('utf8');
}
if (typeof data === 'string') {
  if (data.length > 131072) return reject('batch too large');
  try { data = JSON.parse(data); } catch (_) { return reject('invalid JSON'); }
}
if (!object(data)) return reject('expected object');
const rows = data.records === undefined ? [data] : data.records;
if (!Array.isArray(rows) || !rows.length || rows.length > maxRows) return reject('invalid batch size');

const records = [];
for (const row of rows) {
  if (!object(row)) return reject('invalid record');
  const ids = [scope && scope[2], data.device_id, row.device_id].filter(v => v != null);
  if (ids.some(v => typeof v !== 'string' || !Object.hasOwn(rooms, v) || v !== ids[0])) {
    return reject('station mismatch');
  }
  const device = ids[0] || null;
  const roomTags = [data.room, data.room_id, data.topology?.room, row.room, row.room_id, row.topology?.room]
    .filter(v => v != null);
  if (roomTags.some(v => v !== (device && rooms[device]))) return reject('room mismatch');

  const record = { device_id: device };
  if (row.boot_id !== undefined) {
    if (!token(row.boot_id, 32)) return reject('invalid boot identifier');
    record.boot_id = row.boot_id;
  }
  let eventSeq = null;
  if (row.event_id !== undefined) {
    if (!token(row.event_id, 96)) return reject('invalid event identifier');
    record.event_id = row.event_id; // opaque identity; never coerce to a JS number
    const wire = /^(ESP32_SMOKE_N09_A0[123])-([0-9A-Fa-f]{8})-([0-9]+)$/.exec(row.event_id);
    if (wire) {
      eventSeq = decimal(wire[3]);
      if (eventSeq === null || (device && device !== wire[1]) ||
          (record.boot_id && record.boot_id !== wire[2])) return reject('inconsistent wire identity');
    }
  }
  for (const field of ['seq', 'sync_seq']) {
    if (row[field] === undefined) continue;
    let exact = decimal(row[field]);
    // Node-RED may already have rounded an unquoted JSON uint64. Only the
    // canonical wire event_id can restore digits; never keep a rounded value.
    if (exact === null && Number.isInteger(row[field]) && !Number.isSafeInteger(row[field]) && eventSeq &&
        roundedMatches(eventSeq, row[field])) exact = eventSeq;
    if (exact === null || (field === 'seq' && eventSeq !== null && exact !== eventSeq)) return reject('invalid sequence identity');
    record[field] = exact;
  }
  // Require some event data; an empty object or credentials-only message is not history.
  if (!['ts', 'type', 'event_type', 'state', 'mq2_ppm', 'event_id'].some(k => row[k] !== undefined)) {
    return reject('empty history record');
  }
  const schema = row.schema_ver ?? data.schema_ver;
  if (schema !== undefined) {
    if (!Number.isSafeInteger(schema) || schema < 1) return reject('invalid schema');
    record.schema_ver = schema;
  }
  for (const k of ['ts', 'mq2_ppm', 'temp', 'hum']) {
    if (row[k] === undefined) continue;
    if (row[k] !== null && !Number.isFinite(row[k])) return reject('invalid measurement');
    record[k] = row[k];
  }
  for (const k of ['type', 'event_type', 'fan', 'buzzer', 'state']) {
    if (row[k] === undefined) continue;
    if (!token(row[k], 32)) return reject('invalid event data');
    record[k] = row[k];
  }
  for (const k of ['mq2_valid', 'dht_valid']) {
    if (row[k] === undefined) continue;
    if (typeof row[k] !== 'boolean') return reject('invalid validity flag');
    record[k] = row[k];
  }
  records.push(record);
}
return { eventType: 'OFFLINE_SYNC', records };
