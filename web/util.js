// web/util.js: the MQTT trust boundary. Return new, public projections, never broker objects.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.Util = api; root.escapeHtml = api.escapeHtml; root.safeLevelClass = api.safeLevelClass; }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const L = 'Nhom09/smoke';
  const A01 = 'ESP32_SMOKE_N09_A01';
  const rooms = Object.freeze({ ESP32_SMOKE_N09_A01: 'P302', ESP32_SMOKE_N09_A02: 'P303', ESP32_SMOKE_N09_A03: 'P304' });
  const states = ['SAFE', 'WARNING', 'COOLDOWN', 'ALARM', 'FAULT'];
  const fan = ['ON', 'OFF'], mode = ['AUTO', 'MANUAL'];
  const rejects = ['REJECTED_SAFETY_LOCK', 'REJECTED_UNKNOWN_ACTION', 'REJECTED_BAD_PAYLOAD'];
  const suffixes = Object.freeze({
    telemetry: 'telemetry', 'event/alarm': 'alarm', keep_alive: 'keepalive', status: 'status',
    'cmd/fan': 'command', 'cmd/buzzer': 'command', 'cmd/scheduler': 'command', 'history/sync': 'history'
  });
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const station = v => typeof v === 'string' && own(rooms, v);
  const scoped = id => L + '/v2/HUIT_A/F03/' + rooms[id] + '/' + id;
  const pick = (v, allowed) => allowed.includes(v) ? v : null;
  const number = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
  const identifier = (v, limit) => typeof v === 'string' && v.length > 0 && v.length <= limit && !/[^a-z0-9_.:-]/i.test(v);
  const sensitive = /session[_-]?key|secret[_-]?token|telegram[_-]?token|authorization|bearer/i;
  const token = (v, n) => identifier(v, n) && !sensitive.test(v);
  const uint64 = v => {
    if (typeof v === 'number') v = Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
    if (typeof v !== 'string' || !v.length || v.length > 20 || /[^0-9]/.test(v) ||
        (v.length > 1 && v[0] === '0') || (v.length === 20 && v > '18446744073709551615')) return null;
    return v;
  };
  const reading = v => typeof v === 'string' && v.trim() !== '' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim()) ? number(Number(v)) : number(v);
  const age = d => { const n = reading(d.uptime_s ?? d.uptime_sec); return n !== null && n >= 0 ? n : null; };
  function escapeHtml(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function safeLevelClass(v) {
    return ['INFO', 'WARN', 'CRITICAL', 'SUCCESS'].includes(v) ? 'lvl-' + v.toLowerCase() : 'lvl-info';
  }
  function utf8Bytes(v) {
    if (typeof v !== 'string') return Infinity;
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(v).byteLength;
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(v, 'utf8');
    return Infinity;
  }
  function validWire(topic, wire) {
    return typeof topic === 'string' && topic.length > 0 && !/[+#\x00-\x1f\x7f]/.test(topic) && utf8Bytes(topic) <= 72 &&
      typeof wire === 'string' && wire.length > 0 && !/[+#\x00-\x1f\x7f]/.test(wire) && utf8Bytes(wire) <= 432;
  }
  // No wildcard subscriptions: the same route table powers the reader and subscriptions.
  const routes = new Map();
  for (const [suffix, kind] of Object.entries(suffixes)) {
    routes.set(L + '/' + suffix, { kind, suffix, id: kind === 'history' ? null : A01, legacy: true });
    for (const id of Object.keys(rooms)) routes.set(scoped(id) + '/' + suffix, { kind, suffix, id, legacy: false });
  }
  routes.set(L + '/lwt', { kind: 'lwt', id: null });
  routes.set(L + '/middleware/status', { kind: 'middleware', id: null });
  function subscriptions() {
    return Array.from(routes, ([topic, { kind }]) => ({ topic, qos: ['telemetry', 'keepalive'].includes(kind) ? 0 : 1 }));
  }
  function isAuthTopic(topic) {
    return typeof topic === 'string' && /(?:^|\/)auth\/(?:request|response)(?:\/|$)/.test(topic);
  }
  // Preserve exact unquoted uint64 lexemes before JSON.parse can round them.
  // Match complete JSON strings first: text containing the name "seq" is not a field.
  function decode(raw, maxBytes) {
    if (raw instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw))) {
      if (raw.byteLength > maxBytes) return null;
      raw = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    }
    if (object(raw)) return raw; // Already decoded by a trusted local caller; validate all fields below.
    if (typeof raw !== 'string' || raw.length > maxBytes || utf8Bytes(raw) > maxBytes) return null;
    const fixed = raw.replace(/("(?:\\.|[^"\\])*")(\s*:\s*)?(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)?/g,
      (all, text, colon, numeric) => {
        if (!colon || numeric === undefined || !/^(?:0|[1-9]\d*)$/.test(numeric)) return all;
        const key = JSON.parse(text);
        return key === 'seq' || key === 'sync_seq' || key === 'origin_seq' ? text + colon + '"' + numeric + '"' : all;
      });
    return JSON.parse(fixed);
  }
  function locationOK(id, d) {
    for (const tags of [d, d.topology]) {
      if (tags === undefined) continue;
      if (!object(tags)) return false;
      for (const [key, expected] of Object.entries({ room: rooms[id], room_id: rooms[id], building: 'HUIT_A', floor: 'F03' })) {
        if (own(tags, key) && (!id || tags[key] !== expected)) return false;
      }
    }
    return true;
  }
  function identity(d, id) {
    const result = {};
    if (own(d, 'boot_id')) {
      if (!token(d.boot_id, 32)) return null;
      result.boot_id = d.boot_id;
    }
    let eventSeq = null;
    if (own(d, 'event_id')) {
      if (!token(d.event_id, 96)) return null;
      result.event_id = d.event_id;
      const wire = /^(ESP32_SMOKE_N09_A0[123])-([0-9a-fA-F]{8})-(\d+)$/.exec(d.event_id);
      if (wire) {
        eventSeq = uint64(wire[3]);
        if (eventSeq === null || (id && wire[1] !== id) || (result.boot_id && wire[2] !== result.boot_id)) return null;
      }
    }
    for (const k of ['seq', 'sync_seq']) {
      if (!own(d, k)) continue;
      let seq = uint64(d[k]);
      // Only a canonical wire identity can restore a pre-parsed imprecise Number.
      if (seq === null && eventSeq !== null && Number.isInteger(d[k]) && !Number.isSafeInteger(d[k]) &&
          Number(eventSeq) === d[k]) seq = eventSeq;
      if (seq === null || (k === 'seq' && eventSeq !== null && seq !== eventSeq)) return null;
      result[k] = seq;
    }
    return result;
  }
  function scheduleProfile(name) {
    if (name === 'DAY') return { schedule: 'DAY', alarm_th: 400, safe_th: 300 };
    if (name === 'NIGHT') return { schedule: 'NIGHT', alarm_th: 350, safe_th: 262.5 };
    return null;
  }
  function observedSchedule(d) {
    if (!object(d)) return null;
    let p = d;
    if (d.cmd !== undefined) {
      const isAuth = d.cmd === 'system' && d.detail === 'AUTH_PASS';
      if ((!isAuth && d.cmd !== 'cmd_scheduler') || d.result !== 'ACCEPTED' || !object(d.applied_state)) return null;
      p = d.applied_state;
      const profile = scheduleProfile(p.schedule);
      if (!profile) return null; // A status ACK must label its schedule; thresholds alone are not an observation.
      if (!isAuth) return p.alarm_th === profile.alarm_th && p.safe_th === profile.safe_th ? p.schedule : null;
    }
    // AUTH can configure a non-preset threshold before a scheduler command (e.g. DAY 380/285).
    // Telemetry can omit the label; its on-wire threshold pair still identifies the observed profile.
    if (number(p.alarm_th) === null || number(p.safe_th) === null || p.alarm_th < 300 || p.alarm_th > 400 ||
        Math.abs(p.safe_th - p.alarm_th * 0.75) > 0.100001) return null;
    const name = p.alarm_th <= 350 ? 'NIGHT' : 'DAY';
    return own(p, 'schedule') && p.schedule !== name ? null : name;
  }
  function telemetry(d, id) {
    if (!['mq2_ppm', 'mq2_valid', 'dht_valid', 'temp', 'hum', 'fsm_state'].some(k => own(d, k))) return null;
    const ppm = reading(d.mq2_ppm), temp = reading(d.temp), hum = reading(d.hum);
    const mq = (d.mq2_valid === undefined || d.mq2_valid === true) && ppm !== null;
    const dh = (d.dht_valid === undefined || d.dht_valid === true);
    const o = { device_id: id, uptime_s: age(d), mq2_ppm: mq ? ppm : null, mq2_valid: mq,
      dht_valid: dh && (temp !== null || hum !== null), temp: dh ? temp : null, hum: dh ? hum : null,
      fsm_state: pick(d.fsm_state, states), fan: pick(d.fan, fan), buzzer: pick(d.buzzer, fan),
      buzzer_muted: typeof d.buzzer_muted === 'boolean' ? d.buzzer_muted : null, mode: pick(d.mode, mode),
      alarm_th: number(d.alarm_th), safe_th: number(d.safe_th) };
    // Preserve a declared label (invalid labels become null, never free-form UI text).
    if (own(d, 'schedule')) o.schedule = pick(d.schedule, ['DAY', 'NIGHT']);
    // Telemetry does not provide incident sequence / boot proof, including on legacy fixture envelopes.
    return o;
  }
  const alarmKinds = Object.freeze({ SMOKE_ALERT: 'SMOKE_ALARM', SMOKE_ALARM: 'SMOKE_ALARM', SMOKE_SAFE: 'SMOKE_SAFE', SENSOR_FAULT: 'SENSOR_FAULT' });
  function alarm(d, id) {
    const modern = own(alarmKinds, d.event_type) ? alarmKinds[d.event_type] : null;
    const legacy = own(alarmKinds, d.event) ? alarmKinds[d.event] : null;
    if ((!modern && !legacy) || (modern && legacy && modern !== legacy)) return null;
    const ids = identity(d, id);
    if (!ids) return null;
    const kind = modern || legacy;
    return Object.assign({ device_id: id, event_type: kind, uptime_s: age(d), ppm: reading(d.ppm === undefined ? d.mq2_ppm : d.ppm),
      threshold: number(d.threshold), severity: pick(d.severity, ['CRITICAL', 'NORMAL', 'WARNING', 'INFO', 'ERROR']),
      fsm_state: kind === 'SMOKE_ALARM' ? 'ALARM' : kind === 'SMOKE_SAFE' ? 'COOLDOWN' : 'FAULT' }, ids);
  }
  const actions = Object.freeze({ fan: ['ON', 'OFF', 'AUTO'], buzzer: ['MUTE', 'UNMUTE', 'TEST'], scheduler: ['DAY', 'NIGHT'] });
  function command(d, id, suffix) {
    const kind = suffix.slice(4);
    const action = kind === 'scheduler' ? d.mode : d.action;
    const evac = kind === 'buzzer' && d.cmd_class === 'CMD-ZONE-EVACUATION';
    if (!actions[kind].includes(action) && !(evac && action === 'EVAC')) return null;
    if (d.cmd_class !== undefined && (!evac || !['EVAC', 'UNMUTE'].includes(action))) return null;
    if (d.cmd_id !== undefined && !token(d.cmd_id, 48)) return null;
    if (d.origin_device_id !== undefined && (!station(d.origin_device_id) || d.origin_device_id === id)) return null;
    // An EVAC may omit provenance, but partial or invalid proof is never downgraded to legacy.
    const present = k => own(d, k) && d[k] != null;
    const hasBoot = present('origin_boot_id'), hasSeq = present('origin_seq'), hasUptime = present('origin_uptime_s');
    if ((!evac && (hasBoot || hasSeq || hasUptime)) || hasBoot !== hasSeq || (hasUptime && !hasBoot)) return null;
    const originSeq = hasSeq ? uint64(d.origin_seq) : null;
    if (hasBoot && (!station(d.origin_device_id) || !token(d.origin_boot_id, 32) || originSeq === null)) return null;
    const u = hasUptime ? reading(d.origin_uptime_s) : null;
    if (hasUptime && (!Number.isSafeInteger(u) || u < 0)) return null;
    return { device_id: id, cmd: 'cmd_' + kind, cmd_id: d.cmd_id ?? null, action, mode: kind === 'scheduler' ? action : null,
      source_mode: pick(d.source_mode, ['auto', 'manual']), cmd_class: evac ? 'CMD-ZONE-EVACUATION' : null,
      evacuating: evac, origin_device_id: d.origin_device_id ?? null, origin_boot_id: hasBoot ? d.origin_boot_id : null,
      origin_seq: originSeq, origin_uptime_s: u, priority: pick(d.priority, ['CRITICAL']),
      reason: pick(d.reason, ['RULE_1_REAL_FIRE', 'RULE_2_LOW_HEAT_SMOKE', 'RULE_5_CROSS_ZONE']) };
  }
  function status(d, id) {
    const cmd = pick(d.cmd, ['system', 'cmd_fan', 'cmd_buzzer', 'cmd_scheduler', 'cmd_mode']);
    const result = pick(d.result, ['ACCEPTED', ...rejects, 'LOCAL_SILENCE_60S']);
    if (!cmd || !result || (own(d, 'cmd_id') && !token(d.cmd_id, 48))) return null;
    const a = object(d.applied_state) ? d.applied_state : {};
    const details = ['AUTH_PASS', 'FAN_ON', 'FAN_OFF', 'MODE_AUTO', 'MUTED_180S', 'UNMUTED', 'TEST_500MS',
      'EVAC_ACTIVE', 'EVAC_CLEARED', 'DAY_MODE_400PPM', 'NIGHT_MODE_350PPM', 'PPM_ABOVE_THRESHOLD',
      'ALARM_LATCHED', 'INVALID_FIELDS', 'UNKNOWN_ACTION', 'AUTO_MODE', 'MANUAL_MODE'];
    return { device_id: id, cmd, cmd_id: d.cmd_id ?? null, result, detail: pick(d.detail, details),
      applied_state: { fan: pick(a.fan, fan), buzzer: pick(a.buzzer, fan), mode: pick(a.mode, mode),
        fsm_state: pick(a.fsm_state, states), evac_active: typeof a.evac_active === 'boolean' ? a.evac_active : null,
        schedule: pick(a.schedule, ['DAY', 'NIGHT']), alarm_th: number(a.alarm_th), safe_th: number(a.safe_th) } };
  }
  function parseHistory(d, scope) {
    const batch = own(d, 'records') ? d.records : [d];
    if (!Array.isArray(batch) || !batch.length || batch.length > 200) return null;
    const records = [];
    for (const row of batch) {
      if (!object(row)) return null;
      const ids = [scope, d.device_id, row.device_id].filter(v => v != null);
      if (ids.some(id => !station(id) || id !== ids[0])) return null;
      const id = ids[0] ?? null;
      if (!locationOK(id, d) || !locationOK(id, row)) return null;
      const record = identity(row, id);
      if (!record || !['ts', 'type', 'event_type', 'state', 'mq2_ppm', 'event_id'].some(k => own(row, k))) return null;
      record.device_id = id;
      const schema = row.schema_ver ?? d.schema_ver;
      if (schema !== undefined) {
        if (schema !== 1 && schema !== 2) return null;
        record.schema_ver = schema;
      }
      for (const k of ['ts', 'mq2_ppm', 'temp', 'hum']) {
        if (!own(row, k)) continue;
        if (row[k] !== null && number(row[k]) === null) return null;
        record[k] = row[k];
      }
      for (const k of ['type', 'event_type', 'state', 'fan', 'buzzer']) {
        if (!own(row, k)) continue;
        if (!token(row[k], 32)) return null;
        record[k] = row[k];
      }
      for (const k of ['mq2_valid', 'dht_valid']) {
        if (!own(row, k)) continue;
        if (typeof row[k] !== 'boolean') return null;
        record[k] = row[k];
      }
      if (record.mq2_valid === false) record.mq2_ppm = null;
      if (record.dht_valid === false) { record.temp = null; record.hum = null; }
      records.push(record);
    }
    return records;
  }
  function mergeHistory(buckets, records) {
    const out = Object.assign({}, buckets || {});
    // Keys never come from arbitrary input. Rows are allowlisted again for direct helper callers.
    const clean = parseHistory({ records }, null);
    if (!clean) return out;
    for (const row of clean) {
      const key = row.device_id ?? 'anonymous', prior = out[key] || [];
      // Do not conflate anonymous devices or conflicting event IDs just because clocks match.
      const same = p => row.event_id && p.event_id ? p.event_id === row.event_id :
        row.device_id && row.boot_id && row.seq !== undefined && row.boot_id === p.boot_id && row.seq === p.seq;
      if (!prior.some(same)) out[key] = prior.concat(row).slice(-200);
    }
    return out;
  }
  // A real heartbeat includes a private key. Project only public health fields; if an ID or
  // another otherwise-permitted string repeats the value of a private field, reject that packet.
  function reflectsCredential(input, result) {
    const secrets = new Set(), todo = [input], seen = new Set();
    while (todo.length) {
      const obj = todo.pop();
      if (!obj || typeof obj !== 'object' || seen.has(obj)) continue;
      seen.add(obj);
      for (const [key, v] of Object.entries(obj)) {
        if (sensitive.test(key) && typeof v === 'string' && v.length) secrets.add(v);
        if (v && typeof v === 'object') todo.push(v);
      }
    }
    if (!secrets.size) return false;
    const visible = JSON.stringify(result);
    for (const value of secrets) if (visible.includes(JSON.stringify(value).slice(1, -1))) return true;
    return false;
  }
  function parsePacket(topic, raw) {
    if (isAuthTopic(topic) || !routes.has(topic)) return null; // Never decode, stringify or log auth bytes.
    const route = routes.get(topic);
    try {
      const d = decode(raw, route.kind === 'history' ? 131072 : 432);
      if (!object(d)) return null;
      let id = route.id, data = null, records;
      if (route.kind === 'history') {
        records = parseHistory(d, id);
        if (!records) return null;
      } else if (route.kind === 'middleware') {
        if (!['ONLINE', 'OFFLINE', 'CRASHED'].includes(d.middleware)) return null;
        data = { middleware: d.middleware };
      } else {
        if (route.kind === 'lwt') id = d.device_id;
        // Scoped command topics identify their target; all other scoped live messages
        // must carry a matching device, as must acknowledged status even on the V1 mirror.
        if (!station(id) || (own(d, 'device_id') && d.device_id !== id) ||
            (!own(d, 'device_id') && (route.kind === 'status' || (!route.legacy && route.kind !== 'command'))) ||
            !locationOK(id, d)) return null;
        if (route.kind === 'lwt') {
          const presence = typeof d.status === 'string' && d.status.toLowerCase();
          if (!['online', 'offline'].includes(presence)) return null;
          data = { device_id: id, status: presence };
        } else if (route.kind === 'telemetry') data = telemetry(d, id);
        else if (route.kind === 'alarm') data = alarm(d, id);
        else if (route.kind === 'status') data = status(d, id);
        else if (route.kind === 'command') data = command(d, id, route.suffix);
        else data = { device_id: id, uptime_s: age(d), free_heap_bytes: number(d.free_heap_bytes),
          wifi_rssi_dbm: number(d.wifi_rssi_dbm), status: pick(d.status, ['HEALTHY', 'DEGRADED', 'FAULT']) };
        if (!data) return null;
      }
      const result = records ? { kind: route.kind, deviceId: id, data: null, records } : { kind: route.kind, deviceId: id, data };
      return reflectsCredential(d, result) ? null : result;
    } catch { return null; }
  }
  // No remote fault/reset/clear operation is representable. Explicit incomplete or contradictory
  // topology is not permission to fall back; only a missing topology for the primary V1 station is.
  let serial = 0;
  function newCommandId() {
    const c = typeof globalThis !== 'undefined' && globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return 'web-' + c.randomUUID();
    return 'web-' + Date.now().toString(36) + '-' + (++serial).toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function buildManualCommand({ deviceId, kind, action, topology } = {}) {
    if (!station(deviceId) || !own(actions, kind) || !actions[kind].includes(action)) return null;
    let base;
    if (topology == null) {
      if (deviceId !== A01) return null;
      base = L;
    } else {
      if (!object(topology) || topology.building !== 'HUIT_A' || topology.floor !== 'F03' ||
          topology.room !== rooms[deviceId] || (own(topology, 'device_id') && topology.device_id !== deviceId)) return null;
      base = scoped(deviceId);
    }
    const topic = base + '/cmd/' + kind;
    const payload = { schema_ver: 2, device_id: deviceId, cmd_id: newCommandId(), source_mode: 'manual',
      [kind === 'scheduler' ? 'mode' : 'action']: action };
    const wire = JSON.stringify(payload);
    return token(payload.cmd_id, 48) && validWire(topic, wire) ? { topic, payload, wire, options: { qos: 1, retain: false } } : null;
  }
  function classifyAck(pending, ack, nowMs) {
    if (!object(pending) || number(nowMs) === null || number(pending.issuedAt) === null || nowMs < pending.issuedAt) return null;
    if (nowMs - pending.issuedAt >= 30000) return 'timeout';
    if (!object(ack) || !station(pending.deviceId) || pending.deviceId !== ack.device_id ||
        !token(pending.cmdId, 48) || pending.cmdId !== ack.cmd_id || pending.cmd !== ack.cmd) return null;
    if (rejects.includes(ack.result)) return 'rejected';
    if (ack.result !== 'ACCEPTED' || !object(ack.applied_state)) return null;
    const a = ack.applied_state, action = pending.action;
    let proven = false;
    if (pending.cmd === 'cmd_scheduler') {
      const p = scheduleProfile(action);
      proven = p && a.schedule === p.schedule && a.alarm_th === p.alarm_th && a.safe_th === p.safe_th;
    } else if (pending.cmd === 'cmd_fan') {
      if (action === 'AUTO') proven = a.mode === 'AUTO' && ack.detail === 'MODE_AUTO';
      else if (fan.includes(action)) {
        // Auto fan assist leaves a pre-existing manual override in place. Neither mode alone proves output.
        proven = ack.detail === (action === 'ON' ? 'FAN_ON' : 'FAN_OFF') && a.fan === action &&
          (pending.sourceMode === 'auto' ? mode.includes(a.mode) : a.mode === 'MANUAL');
      }
    } else if (pending.cmd === 'cmd_buzzer') {
      if (pending.cmdClass === 'CMD-ZONE-EVACUATION' || action === 'EVAC') {
        // EVAC clears mute; post-command recompute has no fresh safe sample, so its buzzer is ON.
        proven = ack.detail === 'EVAC_ACTIVE' && a.evac_active === true && a.buzzer === 'ON';
      } else if (action === 'MUTE') proven = ack.detail === 'MUTED_180S' && a.buzzer === 'OFF' && a.evac_active === false;
      else if (action === 'UNMUTE') {
        // A local UNMUTE neither creates nor cancels an independent evacuation at this station.
        proven = ack.detail === 'UNMUTED' && fan.includes(a.buzzer) &&
          (a.evac_active === false || (a.evac_active === true && a.buzzer === 'ON'));
      } else if (action === 'TEST') proven = ack.detail === 'TEST_500MS' && a.buzzer === 'ON';
    }
    return proven ? 'applied' : null;
  }
  return Object.freeze({ escapeHtml, safeLevelClass, utf8Bytes, validWire, isAuthTopic, subscriptions, parsePacket,
    scheduleProfile, observedSchedule, mergeHistory, buildManualCommand, classifyAck });
}));
