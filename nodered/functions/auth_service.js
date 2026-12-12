// Cơ sở dữ liệu Whitelist thiết bị được phép vào hệ thống
const WHITELIST = {
    "ESP32_SMOKE_N09_A01": {
        mac: "24:6F:28:AB:CD:10",
        token: "HUIT_IOT_SECURE_TOKEN_N09",
        topology: { building: "HUIT_A", floor: "F03", room: "P302", zone: "Phòng Lab IoT" }
    },
    "ESP32_SMOKE_N09_A02": {
        mac: "24:6F:28:AB:CD:20",
        token: "HUIT_IOT_SECURE_TOKEN_N09",
        topology: { building: "HUIT_A", floor: "F03", room: "P303", zone: "Kho Hóa Chất" }
    },
    "ESP32_SMOKE_N09_A03": {
        mac: "24:6F:28:AB:CD:30",
        token: "HUIT_IOT_SECURE_TOKEN_N09",
        topology: { building: "HUIT_A", floor: "F03", room: "P304", zone: "Khu Vực Bếp" }
    }
};

// Retain the deployed whitelist and token protocol; never store authentication
// material in the public fleet or copy the inbound packet to another output.
let data = msg.payload;
if (Buffer.isBuffer(data)) data = data.toString('utf8');
if (typeof data === 'string') {
  try { data = JSON.parse(data); } catch (_) { return null; }
}
if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
const id = data.device_id;
if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,48}$/.test(id)) return null;
const record = Object.prototype.hasOwnProperty.call(WHITELIST,id) ? WHITELIST[id] : null;
const ok = !!record && typeof data.secret_token === 'string' && record.token === data.secret_token;
const now = Date.now(), topic = 'Nhom09/smoke/v2/auth/response/' + id;
const night = flow.get('activeSchedule') === 'NIGHT';
const response = ok ? {
  msg_id: 'RESP-AUTH-' + now, status: 'PASS', status_code: 200,
  session_key: 'SK_' + Math.random().toString(36).slice(2,11).toUpperCase() + '_N09',
  lease_duration_sec: 86400, assigned_topology: record.topology,
  config: { telemetry_interval_ms: 2000, keep_alive_interval_ms: 10000,
    alarm_threshold_ppm: night ? 350 : 400, safe_threshold_ppm: night ? 262.5 : 300 }
} : {
  msg_id: 'RESP-AUTH-' + now, status:'REJECTED', status_code:401,
  error_code:'ERR_UNAUTHORIZED_DEVICE', message:'Device MAC or secret token is invalid.'
};
const payload = JSON.stringify(response);
if (Buffer.byteLength(topic,'utf8') > 72 || Buffer.byteLength(payload,'utf8') > 432) return null;

// Separate Node-RED sandboxes: keep these migration/presence helpers identical.
function legacyLiveAnchor(d, cache) {
  if (!cache || typeof cache !== 'object' || Array.isArray(cache) || typeof d.deviceId !== 'string') return null;
  const now = Date.now(), entries = [];
  for (const [key,at] of Object.entries(cache)) {
    const p = key.split('|');
    if (p.length !== 4 || p[0] !== d.deviceId ||
        !((p[1] === 'TELEMETRY' && p[2] === '') ||
          (p[1] === 'ALARM_EVENT' && ['SMOKE_ALARM','SMOKE_ALERT','SMOKE_SAFE','SENSOR_FAULT'].includes(p[2])))) continue;
    if (!/^(?:0|[1-9][0-9]{0,15})$/.test(p[3]) || !Number.isSafeInteger(Number(p[3])) ||
        !Number.isSafeInteger(at) || at < 0 || at > now ||
        (Number.isFinite(d.lastSeen) && Math.abs(at-d.lastSeen) > 5000)) continue;
    entries.push({u:Number(p[3]),at});
  }
  // HEAD's dedup cache spans 5 s. Receipt order is not device order: a late
  // alarm mirror must never move the comparison point behind newer telemetry.
  entries.sort((x,y) => y.at-x.at || y.u-x.u);
  const latest = entries[0];
  if (!latest) return null;
  let best = latest;
  for (const e of entries) {
    const gap = latest.at-e.at;
    if (gap > 5000 || Math.abs(e.u-latest.u) > Math.ceil(gap/1000)+5) return null; // ambiguous epochs
    if (e.u > best.u) best = e;
  }
  return best;
}
function clearLiveReadings(d) {
  const dirty = d.mq2Valid !== false || d.dhtValid !== false || d.ppm !== null ||
    d.temp !== null || d.hum !== null || !Array.isArray(d.tempHist) || d.tempHist.length !== 0 || d.rate !== 0;
  if (dirty) {
    d.mq2Valid = false; d.dhtValid = false;
    d.ppm = null; d.temp = null; d.hum = null; d.tempHist = []; d.rate = 0;
  }
  return dirty;
}
function reconcileOnlineState(d) {
  const wasOffline = d.status === 'OFFLINE' || d.effective === 'OFFLINE';
  d.status = 'ONLINE';
  if (!wasOffline) return;
  clearLiveReadings(d);
  if (d.smokeLatched === true || d.deviceState === 'ALARM') {
    d.smokeLatched = true; d.deviceState = 'ALARM'; d.effective = 'ALARM';
  } else if (d.sensorFault === true || d.deviceState === 'FAULT') {
    d.sensorFault = true; d.deviceState = 'FAULT'; d.effective = 'FAULT';
  } else { d.deviceState = 'UNKNOWN'; d.effective = 'UNKNOWN'; }
}
function validAlarmOnset(o) {
  return !!(o && typeof o === 'object' && !Array.isArray(o) &&
    (o.source === 'event' || o.source === 'telemetry') &&
    (o.u === null || (Number.isSafeInteger(o.u) && o.u >= 0)) &&
    (o.boot === null || (typeof o.boot === 'string' && o.boot.length > 0 && o.boot.length <= 48)) &&
    (o.seq === null || (typeof o.seq === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(o.seq))) &&
    ((o.boot === null) === (o.seq === null)) &&
    (o.source !== 'telemetry' || (o.boot === null && o.seq === null)));
}
function migrateLegacyRecord(d, legacyDedup) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  let changed = false;
  for (const key of ['sessionKey','session_key','secret_token','legacyLiveCandidate']) {
    if (Object.prototype.hasOwnProperty.call(d,key)) { delete d[key]; changed = true; }
  }
  const alarm = d.smokeLatched === true || d.effective === 'ALARM' ||
    d.deviceState === 'ALARM' || d.overActive === true;
  // The old dedup cache records recent packets, not which packet raised the latch.
  // Only this incident's own onset can authorize automatic recovery.
  const verified = alarm && d.legacyOrderUnknown !== true &&
    d.contextSchema === 2 && validAlarmOnset(d.alarmOnset);
  if (verified) {
    const u = d.alarmOnset.u;
    if (u !== null && (!Number.isFinite(d.lastLiveUptime) || d.lastLiveUptime < u)) {
      d.lastLiveUptime = u; changed = true;
    }
  } else {
    for (const key of ['legacyAlarmFloor','alarmOnset']) {
      if (Object.prototype.hasOwnProperty.call(d,key)) { delete d[key]; changed = true; }
    }
    if (alarm) {
      if (d.legacyOrderUnknown !== true) { d.legacyOrderUnknown = true; changed = true; }
    } else if (d.contextSchema !== 2 && !Number.isFinite(d.lastLiveUptime)) {
      // On a non-alarmed device this is only a floor for rejecting stale traffic.
      const anchor = legacyLiveAnchor(d,legacyDedup);
      if (anchor) { d.lastLiveUptime = anchor.u; d.lastLiveAt = anchor.at; changed = true; }
    }
  }
  const offline = d.status === 'OFFLINE' || d.effective === 'OFFLINE';
  // Prior schema-2 rows may record only effective=FAULT. Promote that evidence
  // before the fast path; missing/invalidated offline readings alone are not a fault.
  const fault = d.sensorFault === true || d.deviceState === 'FAULT' || d.effective === 'FAULT';
  if (fault) {
    if (d.sensorFault !== true) { d.sensorFault = true; changed = true; }
    if (!alarm && d.deviceState !== 'FAULT') { d.deviceState = 'FAULT'; changed = true; }
    if (!alarm && !offline && d.effective !== 'FAULT') { d.effective = 'FAULT'; changed = true; }
  }
  // Already-migrated rows can still carry measurements across a disconnect.
  if (d.contextSchema === 2) return (offline && clearLiveReadings(d)) || changed;

  // HEAD set the validity flags before any sample (NaN in RAM, null on disk).
  // Never coerce: zero is evidence; null, missing and numeric strings are not.
  const hasValidMq2 = d.mq2Valid === true && Number.isFinite(d.ppm);
  const hasValidDht = d.dhtValid === true && Number.isFinite(d.temp);
  if (!hasValidMq2) { d.mq2Valid = false; d.ppm = null; }
  if (!hasValidDht) { d.dhtValid = false; d.temp = null; d.hum = null; }
  else if (!Number.isFinite(d.hum)) d.hum = null;

  // 3AB accepted SMOKE_SAFE even before telemetry. A bare state name is not
  // enough: require its timestamp and the recovery markers written by recover().
  // For an untimed event recover() clears the flags but cannot set recoveredUptime.
  const recovered = d.effective === 'COOLDOWN' && d.deviceState === 'COOLDOWN' &&
    Number.isFinite(d.cooldownStart) && d.cooldownStart >= 0 &&
    (d.lastEventKind === 'SMOKE_SAFE' || (Number.isSafeInteger(d.recoveredUptime) && d.recoveredUptime >= 0) ||
      (d.smokeLatched === false && d.incidentNotified === false && d.overActive === false && d.hotActive === false));
  if (alarm) {
    d.smokeLatched = true; d.deviceState = 'ALARM'; d.effective = 'ALARM';
  } else if (fault) {
    d.deviceState = 'FAULT'; d.effective = 'FAULT';
  } else if (hasValidMq2) {
    const measuredStates = ['SAFE','WARNING','COOLDOWN'];
    if (!measuredStates.includes(d.deviceState)) d.deviceState = 'UNKNOWN';
    if (!measuredStates.includes(d.effective)) d.effective = 'UNKNOWN';
  } else if (!recovered) {
    d.deviceState = 'UNKNOWN'; d.effective = 'UNKNOWN'; d.lastPpm = null;
  }
  // Connectivity is independent of the incident latch. Never erase an offline alarm.
  if (offline) {
    clearLiveReadings(d);
    d.status = 'OFFLINE'; d.effective = 'OFFLINE';
    if (!hasValidMq2 && !alarm && !fault) d.deviceState = 'UNKNOWN';
  }
  d.contextSchema = 2;
  return true;
}
// Authentication is also an entry point for upgrades on a quiet fleet.
const fleet = flow.get('fleet') || {};
const legacyDedup = flow.get('dedup');
for (const d of Object.values(fleet)) migrateLegacyRecord(d,legacyDedup);
if (ok) {
  const d = fleet[id] || {
    contextSchema:2, legacyOrderNative:true, deviceId:id, deviceState:'UNKNOWN', effective:'UNKNOWN', tempHist:[], alarmTh:400, safeTh:300,
    overActive:false, hotActive:false, cooldownStart:null, lastAlert:0, rate:0,
    mq2Valid:false, dhtValid:false, ppm:null, temp:null, hum:null, lastPpm:null
  };
  // Advertised config is desired, not evidence of applied state after a reboot.
  if (typeof data.mac_address === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(data.mac_address))
    d.mac = data.mac_address;
  d.zone = record.topology.zone; d.topology = record.topology;
  reconcileOnlineState(d); d.lastSeen = now;
  fleet[id] = d;
}
flow.set('fleet',fleet); flow.set('device_fleet',fleet);
const entry = ok ? {level:'INFO',event:'AUTH_SUCCESS',desc:'Device authenticated',deviceId:id} :
  {level:'WARN',event:'AUTH_REJECTED',desc:'Device authentication rejected'};
return [{topic,payload,qos:1,retain:false},{payload:[entry]}];
