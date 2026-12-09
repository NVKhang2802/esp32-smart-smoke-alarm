// Four outputs: commands, live audit, safe fleet projection, individual alerts.
const NOW = Date.now();
const CROSS_PPM = 600, CROSS_RATE_MS = 60000, WATCHDOG_MS = 30000;
const fleet = flow.get('fleet') || {};
const cmds = [], logs = [], alerts = [];
const segment = s => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,48}$/.test(s) &&
  !['__proto__','constructor','prototype'].includes(s);
const validTopology = t => t && segment(t.building) && segment(t.floor) && segment(t.room);
const primaryId = id => id === 'ESP32_SMOKE_N09_A01' || id === 'A01';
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
const dev = id => {
  if (!Object.prototype.hasOwnProperty.call(fleet, id)) {
    fleet[id] = { contextSchema:2, legacyOrderNative:true, deviceId:id, status:'UNKNOWN', deviceState:'UNKNOWN', effective:'UNKNOWN',
      lastSeen:0, ppm:null, temp:null, hum:null, rate:0, lastPpm:null, tempHist:[],
      alarmTh:400, safeTh:300, overActive:false, hotActive:false, smokeLatched:false,
      cooldownStart:null, topology:null, mq2Valid:false, dhtValid:false };
  }
  const d = fleet[id];
  if (!Number.isFinite(d.rate)) d.rate = 0;
  if (!Array.isArray(d.tempHist)) d.tempHist = [];
  return d;
};
const log = (level,event,desc,id) => logs.push({level,event,desc,deviceId:id,ts:NOW});
const notify = (d,text) => alerts.push({payload:{deviceId:d.deviceId,text}});
const newIncident = (d,text) => {
  if (!d.incidentNotified) { notify(d,text); d.incidentNotified = true; }
};
// An observed firmware latch is evidence of an incident, not an actuator rule.
const observeIncident = (d,event,text) => {
  if (d.incidentNotified) return;
  log('CRITICAL',event,text,d.deviceId);
  newIncident(d,text);
};
const recover = (d,u) => {
  if (u !== null) d.recoveredUptime = u;
  delete d.legacyAlarmFloor; delete d.alarmOnset;
  d.smokeLatched = false;
  d.incidentNotified = false;
  d.overActive = false;
  d.hotActive = false;
};
// An exact inbound D route can supply location after a context restart, even
// before the next auth request. It proves neither authentication nor command ACK.
const observeRoute = (d,m,stream) => {
  if (d.topology || typeof m.topic !== 'string') return;
  const rooms = { ESP32_SMOKE_N09_A01:'P302', ESP32_SMOKE_N09_A02:'P303', ESP32_SMOKE_N09_A03:'P304' };
  if (!Object.prototype.hasOwnProperty.call(rooms,d.deviceId)) return;
  const room = rooms[d.deviceId];
  if (m.topic === ['Nhom09/smoke/v2/HUIT_A/F03',room,d.deviceId,stream].join('/'))
    d.observedRoute = {building:'HUIT_A',floor:'F03',room};
};
const location = d => d.topology || d.observedRoute;
const route = (d,kind) => {
  const t = location(d);
  if (validTopology(t)) return ['Nhom09/smoke/v2',t.building,t.floor,t.room,d.deviceId,'cmd',kind].join('/');
  return primaryId(d.deviceId) && !t ? 'Nhom09/smoke/cmd/' + kind : null;
};
// Monotonic operation counter separates fan, unmute and each evacuation target even in one tick.
const emit = (d,kind,body) => {
  const topic = route(d,kind);
  if (!topic || !segment(d.deviceId) || Buffer.byteLength(topic,'utf8') > 72) return false;
  let seq = flow.get('autoCommandSeq');
  seq = Number.isSafeInteger(seq) && seq >= 0 && seq < Number.MAX_SAFE_INTEGER ? seq + 1 : 1;
  flow.set('autoCommandSeq',seq);
  const payload = Object.assign({schema_ver:2, device_id:d.deviceId,
    cmd_id:'rule:' + NOW.toString(36) + ':' + seq.toString(36),source_mode:'auto'},body);
  const wire = JSON.stringify(payload);
  if (Buffer.byteLength(wire,'utf8') > 432) return false;
  cmds.push({topic,payload:wire,qos:1,retain:false});
  return true;
};
const uptime = x => x !== null && x !== '' && x !== undefined && Number.isSafeInteger(Number(x)) &&
  Number(x) >= 0 ? Number(x) : null;
const decimal = s => typeof s === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(s);
const le = (a,b) => a.length !== b.length ? a.length < b.length : a <= b;
// Live telemetry has no boot_id; only compare uptime within a continuous observed session.
// Event sequence is kept as decimal text. Do not coerce 64-bit identifiers to Number.
const clockSlack = 3; // integer-second uptime + transport/scheduler jitter
const elapsed = since => Number.isFinite(since) ? Math.max(0,(NOW-since)/1000) : 0;
const plausibleBoot = (d,u) => u !== null && u <= elapsed(d.lastLiveAt) + clockSlack;
const afterRebase = (d,u) => u === null || !Number.isFinite(d.epochStartUptime) ||
  u <= d.epochStartUptime + elapsed(d.epochStartAt) + clockSlack;
const rebase = (d,u) => {
  delete d.lastLiveUptime; delete d.eventUptime; delete d.rebootCandidate;
  if (d.eventBoot) d.retiredBoots = (d.retiredBoots || []).concat(d.eventBoot).slice(-8);
  delete d.eventBoot; delete d.eventSeq; delete d.lastEventKind; delete d.alarmOnset;
  delete d.recoveredUptime; delete d.liveBirthAt;
  if (u !== null) delete d.legacyAlarmFloor;
  d.epochStartUptime = u; d.epochStartAt = NOW;
};
// Incident provenance is independent of the last packet's clock and the global replay cursor.
const incidentOrder = d => {
  const onset = validAlarmOnset(d.alarmOnset) ? d.alarmOnset : null;
  const onsetTagged = !!(onset && onset.source === 'event' &&
    typeof onset.boot === 'string' && onset.boot.length > 0 && decimal(onset.seq));
  const onsetHasTime = !!(onset && Number.isFinite(onset.u));
  const alarmTimeFloor = onsetHasTime ? Math.max(onset.u,
    Number.isFinite(d.lastLiveUptime) ? d.lastLiveUptime : -1,
    Number.isFinite(d.legacyAlarmFloor) ? d.legacyAlarmFloor : -1) : -1;
  return {onset,onsetTagged,onsetHasTime,alarmTimeFloor};
};
const eventFresh = (d,m) => {
  const boot = typeof m.bootId === 'string' && m.bootId.length > 0 ? m.bootId : null;
  const seq = decimal(m.seq) ? m.seq : null;
  const tagged = !!(boot && seq), u = uptime(m.uptime);
  if (boot && (d.retiredBoots || []).includes(boot)) return false;
  // An isolated alarm/fault remains actionable, but an event pair cannot establish a live epoch.
  if (d.legacyOrderUnknown === true) return m.eventName === 'SMOKE_ALARM' || m.eventName === 'SENSOR_FAULT';
  const held = d.smokeLatched === true || d.deviceState === 'ALARM';
  const {onset,onsetTagged,onsetHasTime,alarmTimeFloor} = incidentOrder(d);
  const untimed = held && onset && !onsetHasTime;
  if (held && d.eventBoot && boot && boot !== d.eventBoot) {
    // Uptime and seq are per boot: even a numerically larger foreign SAFE cannot order this incident.
    // A fault/onset can report conservative status, but may never rewrite the held incident's evidence.
    if (u === null || (Number.isFinite(d.lastLiveUptime) && u < d.lastLiveUptime)) return false;
    if (untimed && onsetTagged && !tagged && m.eventName === 'SMOKE_ALARM')
      d.alarmOnset = {source:'event',u:null,boot:null,seq:null};
    return m.eventName === 'SMOKE_ALARM' || m.eventName === 'SENSOR_FAULT';
  }
  const sameOnsetSeq = onsetTagged && tagged && boot === onset.boot && !le(seq,onset.seq) &&
    (!decimal(d.eventSeq) || !le(seq,d.eventSeq));
  if (m.eventName === 'SMOKE_SAFE') {
    if (u !== null && u === d.legacyAlarmFloor) return false;
    if (held && !onsetHasTime && !sameOnsetSeq) return false;
    if (held && onsetHasTime && (u === null || u < alarmTimeFloor ||
        (u === alarmTimeFloor && !(sameOnsetSeq && onset.u === u &&
          d.eventUptime === u && d.lastEventKind === 'SMOKE_ALARM')))) return false;
  }
  const lower = u !== null && Number.isFinite(d.lastLiveUptime) && u < d.lastLiveUptime;
  // Never clear a current alarm on an older recovery, even when it would
  // be the first event to claim a different boot. Wait for fresh corroboration.
  if (lower && m.eventName === 'SMOKE_SAFE') return false;
  const reorder = lower && d.lastLiveUptime - u <= 5;
  // Telemetry carries no boot_id. Close first-event timestamps are not proof of
  // reboot. A distinct known boot or a clock-plausible first boot far behind is.
  const newBoot = tagged && (d.eventBoot ? d.eventBoot !== boot :
    lower && !reorder && plausibleBoot(d,u));
  // Another epoch cannot replace a held alarm's watermark with a lower or unknown age.
  if (newBoot && held &&
      (lower || (u === null && Number.isFinite(d.lastLiveUptime)))) return false;
  if (!newBoot) {
    if (!afterRebase(d,u)) return false;
    if (tagged && decimal(d.eventSeq) && le(seq,d.eventSeq)) return false;
    if (lower && !(reorder && m.eventName === 'SMOKE_ALARM' &&
        !(Number.isFinite(d.recoveredUptime) && u < d.recoveredUptime))) return false;
    // A legacy recovery with no age cannot supersede timestamped live evidence.
    if (u === null && m.eventName === 'SMOKE_SAFE' && Number.isFinite(d.lastLiveUptime) &&
        !(untimed && sameOnsetSeq)) return false;
  } else {
    rebase(d,u);
  }
  // Never relabel an existing seq with a different, incomplete boot identity.
  if (boot && (tagged || !decimal(d.eventSeq) || boot === d.eventBoot)) d.eventBoot = boot;
  if (tagged) d.eventSeq = seq;
  if (m.eventName === 'SMOKE_ALARM') {
    const anonymous = {source:'event',u,boot:null,seq:null};
    // An active pre-3AH context has no per-onset proof. A tied or older tagged
    // event cannot retroactively identify its latch, even if the global seq moved.
    const inherited = held && !onset && !newBoot &&
      (u === null || !Number.isFinite(d.lastLiveUptime) || u <= d.lastLiveUptime);
    const evidence = tagged && !inherited ? {source:'event',u,boot,seq} : anonymous;
    if (untimed) {
      // Only a successor of this exact onset can establish its timestamp. Keep replay dedup separate.
      if (sameOnsetSeq) d.alarmOnset = evidence;
      else if (onsetTagged && !tagged) d.alarmOnset = {source:'event',u:null,boot:null,seq:null};
    } else if (inherited && u === null) d.alarmOnset = anonymous;
    else if (inherited && Number.isFinite(d.lastLiveUptime) && u < d.lastLiveUptime) {
      // Keep the absence of proof rather than backdating this context's watermark.
    } else if (!onset || newBoot || u === null || onset.u === null || u > onset.u) d.alarmOnset = evidence;
    else if (u === onset.u) {
      // An untagged event in this second is ambiguous in either arrival order.
      if (!tagged) d.alarmOnset = anonymous;
      else if (onset.source !== 'event' || onset.boot === boot) d.alarmOnset = evidence;
    }
  }
  if (u !== null && !(untimed && m.eventName === 'SMOKE_ALARM' && !sameOnsetSeq)) {
    if (!Number.isFinite(d.eventUptime) || u >= d.eventUptime) {
      d.eventUptime = u; d.lastEventKind = m.eventName;
    }
    if (!lower || newBoot) { d.lastLiveUptime = u; d.lastLiveAt = NOW; }
  }
  return true;
};
// Without a telemetry boot ID, pacing is corroboration, not proof of provenance.
const advancesAtLiveRate = (c,u) => c && u !== null && u > c.u && NOW-c.at >= 1000 &&
  Math.abs((u-c.u)-elapsed(c.at)) <= 2;
// Never let one old low sample plus an unsequenced birth clear an incident.
const endPresence = d => {
  clearLiveReadings(d);
  delete d.rebootCandidate; delete d.liveBirthAt;
  d.status = 'OFFLINE'; d.effective = 'OFFLINE';
};
const telemetryFresh = (d,u,keepClock) => {
  if (!afterRebase(d,u)) return false;
  if (u === null) return true;
  if (Number.isFinite(d.lastLiveUptime) && u < d.lastLiveUptime) {
    if (d.smokeLatched === true || d.deviceState === 'ALARM' || !plausibleBoot(d,u)) return false;
    const c = d.rebootCandidate;
    const advancing = advancesAtLiveRate(c,u);
    const birth = Number.isFinite(d.liveBirthAt) && NOW-d.liveBirthAt <= 15000 &&
      d.liveBirthAt >= (d.lastLiveAt || 0);
    if (!birth && !advancing) {
      if (!c || u !== c.u) { d.rebootCandidate = {u,at:NOW}; flow.set('fleet',fleet); }
      return false;
    }
    rebase(d,u);
  }
  delete d.rebootCandidate;
  if (!keepClock) { d.lastLiveUptime = u; d.lastLiveAt = NOW; }
  return true;
};
// Device truth (observed) is deliberately distinct from desired and command-confirmed.
const schedIds = ['ESP32_SMOKE_N09_A01','ESP32_SMOKE_N09_A02','ESP32_SMOKE_N09_A03'];
const schedStates = () => flow.get('schedulerByDevice') || {};
const schedPending = () => flow.get('pendingCommands') || {};
const baseSched = () => ({ desired:null, state:'unconfirmed', applied:null, observed:null, result:null });
const validPair = (a,s) => Number.isFinite(a) && a >= 300 && a <= 400 && Number.isFinite(s) &&
  Math.abs(s - a * 0.75) <= 0.100001; // wire prints one decimal place
const observeTelemetrySchedule = (d,m) => {
  if (!validPair(m.alarmTh,m.safeTh)) return;
  d.alarmTh = m.alarmTh; d.safeTh = m.safeTh;
  if (!schedIds.includes(d.deviceId)) return;
  const states = schedStates(), st = states[d.deviceId] || baseSched();
  st.observed = { source:'telemetry', mode:m.alarmTh <= 350 ? 'NIGHT' : 'DAY', alarmTh:m.alarmTh, safeTh:m.safeTh };
  states[d.deviceId] = st;
  flow.set('schedulerByDevice',states);
};
const expireSchedulers = () => {
  const byDevice = schedPending(), states = schedStates();
  let changed = false;
  for (const id of schedIds) {
    for (const [key,entry] of Object.entries(byDevice[id] || {})) {
      if (entry.cmd !== 'cmd_scheduler' || NOW < entry.deadlineMs) continue;
      delete byDevice[id][key];
      if (states[id]) { states[id].state = 'unconfirmed'; states[id].result = 'timeout'; }
      log('WARN','SCHEDULER_UNCONFIRMED','Deadline expired without a matching ACK',id);
      changed = true;
    }
  }
  if (changed) { flow.set('pendingCommands',byDevice); flow.set('schedulerByDevice',states); }
};
// Backfill is a historical write, not an observation of a live device.
// Return before dev(), fleet writes, dashboard, rules or alert dispatch.
if (msg.eventType === 'OFFLINE_SYNC') {
  const records = msg.records;
  if (!Array.isArray(records) || !records.length || records.length > 200) return null;
  const stations = ['ESP32_SMOKE_N09_A01', 'ESP32_SMOKE_N09_A02', 'ESP32_SMOKE_N09_A03'];
  if (records.some(r => !r || (r.device_id !== null && !stations.includes(r.device_id)))) return null;
  const byDevice = flow.get('deviceHistory') || {};
  let anonymous = flow.get('unattributedHistory') || [];
  let restored = 0, duplicates = 0, unattributed = 0, identified = 0;
  const fallback = r => r.device_id && r.boot_id && typeof r.seq === 'string'
    ? r.device_id + ':' + r.boot_id + ':' + r.seq : null;
  for (const record of records) {
    const id = record.device_id;
    const list = id ? (byDevice[id] || []) : anonymous;
    const key = fallback(record);
    // If neither identity is known, retain the legacy record; do not conflate
    // two different devices just because their measurements or uptime match.
    const duplicate = list.some(old => record.event_id && old.event_id
      ? record.event_id === old.event_id : key !== null && key === fallback(old));
    if (duplicate) { duplicates++; continue; }
    const next = list.concat([record]).slice(-200);
    if (id) { byDevice[id] = next; identified++; }
    else { anonymous = next; unattributed++; }
    restored++;
  }
  if (identified) flow.set('deviceHistory', byDevice);
  if (unattributed) flow.set('unattributedHistory', anonymous);
  const stationsSeen = new Set(records.map(r => r.device_id || 'unattributed'));
  const entry = { level: 'INFO', event: 'OFFLINE_SYNC_RECEIVED', ts: Date.now(),
    deviceId: stationsSeen.size === 1 ? [...stationsSeen][0] : 'MULTIPLE',
    received: records.length, restored, duplicates, unattributed,
    desc: 'received=' + records.length + ' restored=' + restored + ' duplicates=' + duplicates +
          ' unattributed=' + unattributed };
  flow.set('history', [entry].concat(flow.get('history') || []).slice(0, 80));
  return [null, { payload: [entry] }, null, null];
}
if (msg.deviceId !== undefined && !segment(msg.deviceId)) return null;
if (['TELEMETRY','ALARM_EVENT','KEEP_ALIVE','LWT','STATUS_ACK'].includes(msg.eventType) &&
    !segment(msg.deviceId)) return null;
// Historical backfill above must never mutate live fleet state. Persist the migration
// before dispatch: a stale event or an unmatched ACK may return early. File-backed
// stores can deserialize the original auth alias into a separate object.
const legacyDedup = flow.get('dedup');
const upgradeFleet = rows => Object.values(rows).reduce((changed,d) => migrateLegacyRecord(d,legacyDedup) || changed,false);
const changed = upgradeFleet(fleet);
if (changed) flow.set('fleet',fleet);
const authFleet = flow.get('device_fleet');
if (authFleet && (authFleet === fleet ? changed : upgradeFleet(authFleet))) flow.set('device_fleet',authFleet);
switch (msg.eventType) {
case 'TELEMETRY': {
  const d = dev(msg.deviceId), u = uptime(msg.uptime);
  if (d.legacyOrderUnknown === true) {
    reconcileOnlineState(d);
    // Preserve fault evidence, but never import unverified readings or advance the clock.
    if (msg.mq2Valid !== true || !Number.isFinite(msg.ppm)) {
      d.sensorFault = true; d.mq2Valid = false; d.ppm = null;
      if (msg.dhtValid !== true || !Number.isFinite(msg.temp)) {
        d.dhtValid = false; d.temp = null; d.hum = null; d.tempHist = []; d.rate = 0;
      }
    }
    d.lastSeen = NOW; d.smokeLatched = true; d.deviceState = 'ALARM'; d.effective = 'ALARM';
    observeIncident(d,'SMOKE_ALARM_OBSERVED','Thiet bi dang chot bao dong khoi');
    break; // Presence only: even a perfectly paced backlog cannot establish post-incident order.
  }
  // Decide order from the incident as it stood before this packet, never from PPM or schedule.
  const wasLatchedBefore = d.smokeLatched === true || d.deviceState === 'ALARM';
  const {onset,onsetHasTime,alarmTimeFloor} = incidentOrder(d);
  const laterThanAlarm = onsetHasTime && u !== null && u > alarmTimeFloor;
  const tiedSecond = u !== null && (u === d.legacyAlarmFloor ||
    (wasLatchedBefore && (u === d.lastLiveUptime || u === d.eventUptime)));
  const state = ['SAFE','WARNING','ALARM','COOLDOWN','FAULT'].includes(msg.fsmState) ? msg.fsmState : null;
  if (['SAFE','COOLDOWN'].includes(state) && (tiedSecond || (wasLatchedBefore && !laterThanAlarm))) return null;
  const mq2Valid = msg.mq2Valid === true && Number.isFinite(msg.ppm);
  const contraryToSafe = u !== null && u === d.eventUptime && d.lastEventKind === 'SMOKE_SAFE' &&
    (state === 'ALARM' || (mq2Valid && (msg.ppm >= d.alarmTh ||
      (validPair(msg.alarmTh,msg.safeTh) && msg.ppm >= msg.alarmTh))));
  if (contraryToSafe) return null; // A discarded packet cannot change presence, schedule or readings.
  // Telemetry has no boot/seq: an unrelated clock must not become an untimed incident's recovery floor.
  if (!telemetryFresh(d,u,wasLatchedBefore && onset && !onsetHasTime)) return null;
  reconcileOnlineState(d);
  observeRoute(d,msg,'telemetry');
  const sameSecond = u !== null && u === d.eventUptime;
  d.lastSeen = NOW;
  observeTelemetrySchedule(d,msg);
  const wasLatched = d.smokeLatched === true || d.deviceState === 'ALARM';
  const contraryToAlarm = sameSecond && d.lastEventKind === 'SMOKE_ALARM' && state !== 'ALARM';
  if (u !== null && u > d.legacyAlarmFloor) delete d.legacyAlarmFloor;
  const noOrder = u === null && (Number.isFinite(d.lastLiveUptime) || Number.isFinite(d.legacyAlarmFloor) ||
    (d.eventBoot && decimal(d.eventSeq)));
  d.dhtValid = msg.dhtValid === true && Number.isFinite(msg.temp);
  d.mq2Valid = mq2Valid;
  if (d.dhtValid && Number.isFinite(msg.temp)) {
    d.temp = msg.temp;
    d.hum = Number.isFinite(msg.hum) ? msg.hum : null;
    d.tempHist.push({t:NOW,v:msg.temp});
    d.tempHist = d.tempHist.filter(s => NOW - s.t <= 60000).slice(-128);
    const ref = d.tempHist.find(s => NOW - s.t >= 20000);
    d.rate = ref ? (msg.temp-ref.v) / ((NOW-ref.t)/60000) : 0;
  } else {
    d.temp = null; d.hum = null; d.rate = 0;
    d.tempHist = [];
  }
  d.deviceState = contraryToAlarm || (wasLatched && (!laterThanAlarm || noOrder || tiedSecond)) ?
    'ALARM' : (state || d.deviceState);
  d.cooldownStart = d.deviceState === 'COOLDOWN' ? (d.cooldownStart ?? NOW) : null;
  // FSM ALARM (even with invalid MQ-2) or a threshold crossing can establish
  // a latch. A tied telemetry sample cannot replace a tagged event's identity.
  if ((d.deviceState === 'ALARM' || (mq2Valid && msg.ppm >= d.alarmTh)) &&
      (!wasLatched || (u !== null && (!onset || (onsetHasTime && u > onset.u)))))
    d.alarmOnset = {source:'telemetry',u,boot:null,seq:null};
  if ((d.deviceState === 'ALARM' && (!d.mq2Valid || msg.ppm < d.alarmTh)) ||
      (wasLatched && !d.mq2Valid)) {
    d.smokeLatched = true;
    observeIncident(d,'SMOKE_ALARM_OBSERVED','Thiet bi dang chot bao dong khoi');
  }
  if (!d.mq2Valid) {
    d.sensorFault = true; d.ppm = null;
    d.smokeLatched = wasLatched || d.deviceState === 'ALARM';
    d.deviceState = d.smokeLatched ? 'ALARM' : 'FAULT';
    d.effective = d.deviceState;
    break;
  }
  if (!state && d.sensorFault === true && d.deviceState === 'FAULT') d.deviceState = 'UNKNOWN';
  d.sensorFault = false; d.ppm = msg.ppm;
  if (d.deviceState === 'ALARM') d.smokeLatched = true;
  const over = msg.ppm >= d.alarmTh;
  if (over) {
    d.smokeLatched = true;
    const hot = d.dhtValid && Number.isFinite(msg.temp) && (d.rate >= 3 || msg.temp >= 50);
    if (!d.overActive) {
      const reason = hot ? 'RULE_1_REAL_FIRE' : 'RULE_2_LOW_HEAT_SMOKE';
      d.overActive = emit(d,'fan',{action:'ON',reason,priority:'CRITICAL'});
      log(hot ? 'CRITICAL' : 'WARN',hot ? 'REAL_FIRE_CONFIRMED' : 'SMOKE_LOW_HEAT_ALARM',
        'PPM=' + msg.ppm + '; DHT ' + (d.dhtValid ? 'valid' : 'unavailable'),d.deviceId);
    }
    if (hot && !d.hotActive)
      d.hotActive = emit(d,'buzzer',{action:'UNMUTE',reason:'RULE_1_REAL_FIRE',priority:'CRITICAL'});
    newIncident(d,'Khoi vuot nguong: ' + msg.ppm + ' PPM');
  } else if ((!wasLatched || laterThanAlarm) && !contraryToAlarm && !noOrder && !tiedSecond && (u !== null || !Number.isFinite(d.lastLiveUptime)) &&
      (!Number.isFinite(d.legacyAlarmFloor) || (u !== null && u > d.legacyAlarmFloor)) &&
      msg.ppm <= d.safeTh && ['SAFE','COOLDOWN'].includes(state)) {
    recover(d,u);
  }
  d.effective = d.smokeLatched ? 'ALARM' : d.deviceState;
  const here = location(d);
  const origin = validTopology(here) ? here :
    (!here && primaryId(d.deviceId) ? {building:'HUIT_A',floor:'F03'} : null);
  if (origin && msg.ppm > CROSS_PPM && !(d.lastPpm > CROSS_PPM) &&
      (d.lastCrossAt === undefined || NOW - d.lastCrossAt >= CROSS_RATE_MS)) {
    let count = 0;
    for (const target of Object.values(fleet)) {
      const t = location(target);
      if (target.deviceId === d.deviceId || !validTopology(t) ||
          t.floor !== origin.floor || t.building !== origin.building) continue;
      if (emit(target,'buzzer',{action:'EVAC',cmd_class:'CMD-ZONE-EVACUATION',
          priority:'CRITICAL',origin_device_id:d.deviceId,reason:'RULE_5_CROSS_ZONE'})) count++;
    }
    if (count) {
      d.lastCrossAt = NOW;
      log('CRITICAL','CROSS_ZONE_BROADCAST','Exact evacuation targets: ' + count,d.deviceId);
    }
  }
  d.lastPpm = msg.ppm;
  break;
}
case 'KEEP_ALIVE': {
  const d = dev(msg.deviceId);
  observeRoute(d,msg,'keep_alive');
  d.lastSeen = NOW;
  reconcileOnlineState(d);
  break;
}
case 'LWT': {
  const d = dev(msg.deviceId);
  if (!msg.isOnline) {
    if (d.status !== 'OFFLINE') {
      log('CRITICAL','LWT_DISCONNECT','Broker bao thiet bi mat ket noi',d.deviceId);
      notify(d,'Thiet bi mat ket noi (LWT)');
    }
    endPresence(d);
  } else {
    // LWT contains neither uptime nor boot ID. Record the birth hint, but keep
    // an unordered legacy latch fenced; this hint is for non-alarmed devices only.
    if (!msg.retained) d.liveBirthAt = NOW;
    reconcileOnlineState(d);
    d.lastSeen = NOW;
    log('INFO','LWT_CONNECT','Thiet bi ket noi lai',d.deviceId);
  }
  break;
}
case 'WATCHDOG_TICK':
  expireSchedulers();
  for (const d of Object.values(fleet)) {
    if (d.status === 'ONLINE' && Number.isFinite(d.lastSeen) && NOW-d.lastSeen > WATCHDOG_MS) {
      endPresence(d);
      log('CRITICAL','WATCHDOG_TIMEOUT','Qua 30 s khong co du lieu',d.deviceId);
      notify(d,'Thiet bi im lang qua 30 s');
    }
  }
  break;
case 'ALARM_EVENT': {
  const d = dev(msg.deviceId);
  if (!['SMOKE_ALARM','SMOKE_SAFE','SENSOR_FAULT'].includes(msg.eventName) || !eventFresh(d,msg)) return null;
  reconcileOnlineState(d);
  observeRoute(d,msg,'event/alarm');
  d.lastSeen = NOW;
  if (msg.eventName === 'SMOKE_ALARM') {
    d.smokeLatched = true; d.deviceState = 'ALARM'; d.effective = 'ALARM';
    observeIncident(d,'SMOKE_ALARM','Thiet bi bao dong khoi');
  } else if (msg.eventName === 'SMOKE_SAFE') {
    d.sensorFault = false; recover(d,uptime(msg.uptime)); d.deviceState = 'COOLDOWN'; d.effective = 'COOLDOWN'; d.cooldownStart = NOW;
    log('INFO','SMOKE_SAFE','Thiet bi bao phuc hoi',d.deviceId);
  } else {
    d.sensorFault = true; d.mq2Valid = false; d.ppm = null;
    d.deviceState = d.smokeLatched || d.deviceState === 'ALARM' ? 'ALARM' : 'FAULT';
    d.effective = d.deviceState;
    if (d.legacyOrderUnknown === true && d.effective === 'ALARM')
      observeIncident(d,'SMOKE_ALARM_OBSERVED','Thiet bi dang chot bao dong khoi');
    log('WARN','SENSOR_FAULT','Cam bien MQ-2 khong hop le',d.deviceId);
  }
  break;
}
case 'SCHEDULER_CMD': // An observed command is an intent, never applied proof.
  break;
case 'STATUS_ACK': {
  const id = msg.deviceId;
  if (!schedIds.includes(id)) return null;
  expireSchedulers();
  const states = schedStates(), byDevice = schedPending();
  if (msg.cmd === 'system') {
    // AUTH_PASS is an observation, never proof for a pending scheduler command.
    if (!msg.authPass || !['DAY','NIGHT'].includes(msg.observedMode) ||
        !validPair(msg.alarmTh,msg.safeTh)) break;
    const st = states[id] || baseSched(), d = dev(id);
    st.observed = { source:'AUTH_PASS', mode:msg.observedMode, alarmTh:msg.alarmTh, safeTh:msg.safeTh };
    d.alarmTh = msg.alarmTh; d.safeTh = msg.safeTh;
    states[id] = st; flow.set('schedulerByDevice',states);
    break;
  }
  const bucket = byDevice[id];
  if (msg.cmd !== 'cmd_scheduler' || typeof msg.cmdId !== 'string' || !bucket ||
      !Object.prototype.hasOwnProperty.call(bucket,msg.cmdId)) break;
  const p = bucket[msg.cmdId], st = states[id];
  if (!st || p.cmd !== msg.cmd || p.desiredMode !== st.desired || NOW >= p.deadlineMs) break;
  if (msg.result === 'ACCEPTED') {
    const alarm = p.desiredMode === 'NIGHT' ? 350 : 400;
    if (msg.observedMode !== p.desiredMode || msg.alarmTh !== alarm || msg.safeTh !== alarm * 0.75) break;
    st.applied = { cmd_id:msg.cmdId, mode:p.desiredMode, alarmTh:msg.alarmTh, safeTh:msg.safeTh };
    st.observed = { source:'scheduler_ack', mode:msg.observedMode, alarmTh:msg.alarmTh, safeTh:msg.safeTh };
    st.state = 'applied';
    const d = dev(id); d.alarmTh = msg.alarmTh; d.safeTh = msg.safeTh;
  } else if (['REJECTED_SAFETY_LOCK','REJECTED_BAD_PAYLOAD','REJECTED_UNKNOWN_ACTION'].includes(msg.result)) {
    st.state = 'rejected';
  } else break;
  st.result = msg.result;
  delete bucket[msg.cmdId];
  flow.set('pendingCommands',byDevice); flow.set('schedulerByDevice',states);
  log(st.state === 'applied' ? 'INFO' : 'WARN',st.state === 'applied' ? 'SCHEDULER_APPLIED' : 'SCHEDULER_REJECTED',msg.result,id);
  break;
}
case 'FAULT_INJECTION_CMD':
  log('INFO','FAULT_INJECTION_SEEN','Chi ghi nhan; trang thai lay tu telemetry',msg.deviceId || 'ESP32_SMOKE_N09_A01');
  break;
default: return null;
}
flow.set('fleet',fleet);
if (logs.length) flow.set('history',logs.concat(flow.get('history') || []).slice(0,80));
// Only known UI fields leave the engine; never forward raw fleet/auth records.
const visible = d => {
  const out = {};
  const st = schedStates()[d.deviceId];
  if (st) { out.desiredSchedule = st.desired; out.scheduleStatus = st.state;
    out.confirmedSchedule = st.applied?.mode || null; out.schedule = st.observed?.mode || null; }
  for (const k of ['deviceId','zone','status','deviceState','effective','lastSeen','ppm','temp','hum',
    'rate','alarmTh','safeTh','mq2Valid','dhtValid','cooldownStart'])
    if (d[k] !== undefined && (d[k] === null || ['string','number','boolean'].includes(typeof d[k]))) out[k] = d[k];
  out.smokeLatched = d.smokeLatched === true;
  const offline = d.status === 'OFFLINE' || d.effective === 'OFFLINE';
  out.mq2Valid = !offline && d.mq2Valid === true && Number.isFinite(d.ppm);
  out.dhtValid = !offline && d.dhtValid === true && Number.isFinite(d.temp);
  out.ppm = out.mq2Valid ? d.ppm : null;
  out.temp = out.dhtValid ? d.temp : null;
  out.hum = out.dhtValid && Number.isFinite(d.hum) ? d.hum : null;
  if (validTopology(d.topology)) {
    out.topology = {building:d.topology.building,floor:d.topology.floor,room:d.topology.room};
    if (typeof d.topology.zone === 'string') out.topology.zone = d.topology.zone;
  }
  return out;
};
const fleetList = Object.values(fleet).map(visible);
const primary = fleetList.find(d=>primaryId(d.deviceId)) || fleetList[0] || {};
return [
  cmds.length ? cmds : null,
  logs.length ? {payload:logs} : null,
  {payload:{fleet:fleetList,fleetList,ppm:primary.ppm ?? null,temp:primary.temp ?? null,hum:primary.hum ?? null,
    smokeLatched:primary.smokeLatched === true,mq2Valid:primary.mq2Valid === true,dhtValid:primary.dhtValid === true,
    fsmState:primary.effective || 'UNKNOWN',state:primary.effective || 'UNKNOWN',alarmThreshold:primary.alarmTh,safeThreshold:primary.safeTh}},
  alerts.length ? alerts : null
];
