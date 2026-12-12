/* Direct SCADA reader. No simulated producers or broker requests during page startup. */
'use strict';

const protocol = typeof module !== 'undefined' && module.exports ? require('./util') : globalThis.Util;
const CONFIG = Object.freeze({
  building: 'HUIT_A', floor: 'F03', watchdogMs: 30000, ackMs: 30000,
  thresholds: Object.freeze({alarmDay: 400, safeDay: 300, alarmNight: 350, safeNight: 262.5})
});
const ROOM_CATALOG = Object.fromEntries([
  ['01', 'P302', 'Phòng Lab IoT'], ['02', 'P303', 'Kho Hóa Chất'], ['03', 'P304', 'Khu Vực Bếp']
].map(([n, room, zoneName]) => {
  const deviceId = 'ESP32_SMOKE_N09_A' + n;
  return [deviceId, Object.freeze({deviceId, room, zoneName, zoneId: 'zone' + room,
    badgeId: 'mapNodeBadge' + (n === '01' ? '' : 'A' + n), metricsId: 'zone' + room + 'Metrics',
    nodeId: 'mapNodeA' + n, fanIconId: 'mapFanIcon' + (n === '01' ? '' : 'A' + n)})];
}));

function createRoomState(meta) {
  return {deviceId:meta.deviceId, room:meta.room, status:'UNKNOWN', fsmState:'UNKNOWN', smokeLatched:false,
    ppm:null, temp:null, hum:null, fanState:null, fanMode:null, buzzerActive:null, buzzerMuted:null,
    lastSeenTime:null, deviceOnline:false, evacuating:false, evacOrigins:[], evacConfirmed:null, hasLiveTelemetry:false,
    health:{mq2:'UNKNOWN', dht:'UNKNOWN', watchdog:'UNKNOWN', actuator:'UNKNOWN'},
    alarmThreshold:null, safeThreshold:null, observedSchedule:null, desiredSchedule:null,
    confirmedSchedule:null, scheduleStatus:'unconfirmed', commandStatus:'unconfirmed', lastResult:null,
    history:{labels:[], ppmData:[], tempData:[]}};
}
const STATE = {
  selectedDeviceId:'ESP32_SMOKE_N09_A01', rooms:Object.fromEntries(Object.entries(ROOM_CATALOG)
    .map(([id,m]) => [id,createRoomState(m)])), isConnected:false, userRole:'operator',
  middlewareStatus:'UNKNOWN', historyBuckets:{}, logs:[],
  crossZoneEvacuation:{active:false,sourceDeviceIds:[],sourceDeviceId:null,sourceRoom:null,targets:[],triggeredAt:0}
};
// Never copy replay cursors, private network data or pending ID maps into UI projections.
const privateState = new WeakMap();
function local(room) {
  if (!privateState.has(room)) privateState.set(room, {
    order:{}, mirrors:new Map(), eventIds:new Set(), commandIds:new Set(), pending:new Map(),
    latest:Object.create(null), intentOrder:0, actuatorProofOrder:{cmd_fan:0,cmd_buzzer:0},
    topology:null, sensorFault:false, evacOrigins:new Map(), evacSafetyHold:false,
    lastTelemetryAt:null, lastFanTelemetryAt:null, lastBuzzerTelemetryAt:null, lastScheduleObservedAt:null, scheduleLockedByLive:false, scheduleSession:0,
    lastAppliedIssuedAt:Object.create(null)
  });
  return privateState.get(room);
}
const DOM = new Proxy(Object.create(null), {get(cache,id) {
  if (typeof id !== 'string' || typeof document === 'undefined') return null;
  return cache[id] || (cache[id] = document.getElementById(id));
}});
const text = (id,value) => { const el=DOM[id]; if(el) el.textContent=String(value); };
const css = (id,value) => { const el=DOM[id]; if(el) el.className=value; };
const disabled = (id,value) => { const el=DOM[id]; if(el) el.disabled=Boolean(value); };
const bind = (id,event,fn) => DOM[id]?.addEventListener?.(event,fn);
const selected = () => STATE.rooms[STATE.selectedDeviceId];
const measurement = n => Number.isFinite(n) ? String(n) : 'N/A';
const clock = t => new Date(t).toLocaleTimeString('vi-VN');
const escapeHtml = protocol.escapeHtml;
let mqttClient = null, telemetryChart = null;
function syncSelectedRoomToTopState() {
  const r = selected();
  for (const k of ['fsmState','status','smokeLatched','deviceOnline','history','ppm','temp','hum','fanState',
    'fanMode','buzzerActive','buzzerMuted','alarmThreshold','safeThreshold','lastSeenTime',
    'desiredSchedule','observedSchedule','confirmedSchedule','scheduleStatus','commandStatus','evacuating','evacConfirmed']) STATE[k] = r[k];
  STATE.health = {...r.health};
}
syncSelectedRoomToTopState();
function selectRoom(id) {
  if (!Object.hasOwn(ROOM_CATALOG,id)) return false;
  STATE.selectedDeviceId=id;
  syncSelectedRoomToTopState(); updateUiFromState(); renderHistory(); refreshChart();
  return true;
}
function online(r,now) {
  if (r.status==='OFFLINE') r.fsmState=r.smokeLatched?'ALARM':local(r).sensorFault?'FAULT':'UNKNOWN';
  r.status='ONLINE'; r.deviceOnline=true; r.lastSeenTime=now; r.health.watchdog='OK';
}
function invalidateActuatorProof(r) {
  const p=local(r);
  r.evacConfirmed=null; r.health.actuator='UNKNOWN';
  // The current snapshot expires; a gap is not evidence that a known evacuation ended.
  // A delayed ACK can still settle its own intent, but not restore evidence from before this gap.
  p.actuatorProofOrder.cmd_fan=p.actuatorProofOrder.cmd_buzzer=p.intentOrder;
}
function invalidateSessionProof(r,now) {
  invalidateActuatorProof(r);
  const p=local(r);
  p.scheduleSession++;
  p.scheduleLockedByLive=false;
  p.lastScheduleObservedAt=null;
}
function offline(r,now=Date.now()) {
  invalidateSessionProof(r,now);
  r.status='OFFLINE'; r.deviceOnline=false; r.fsmState='OFFLINE';
  r.ppm=r.temp=r.hum=r.fanState=r.buzzerActive=r.buzzerMuted=r.fanMode=null; r.hasLiveTelemetry=false;
  r.health.mq2=local(r).sensorFault?'FAULT':'UNKNOWN'; r.health.dht='UNKNOWN'; r.health.watchdog='OFFLINE';
  delete local(r).order.rebootCandidate; delete local(r).order.liveBirthAt;
}
function setOfflineState(deviceId=STATE.selectedDeviceId,now=Date.now()) {
  const r=STATE.rooms[deviceId]; if (!r) return;
  offline(r,now); syncSelectedRoomToTopState(); updateUiFromState();
}
function boundedSet(set,key,max) {
  if (set.has(key)) return false;
  set.add(key); if (set.size>max) set.delete(set.values().next().value);
  return true;
}
function isMirror(cache,key,now) {
  for (const [k,t] of cache) if (now<t || now-t>5000) cache.delete(k);
  if (cache.has(key)) return true;
  cache.set(key,now);
  if (cache.size>128) cache.delete(cache.keys().next().value);
  return false;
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
// Keep the ordering rules of the audited Node-RED reader; a Web mirror never emits automatic commands.
function ordering(NOW) {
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
    const held = d.smokeLatched === true;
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
  const telemetryFresh = (d,u,keepClock) => {
    if (!afterRebase(d,u)) return false;
    if (u === null) return true;
    if (Number.isFinite(d.lastLiveUptime) && u < d.lastLiveUptime) {
      if (d.smokeLatched === true || !plausibleBoot(d,u)) return false;
      const c = d.rebootCandidate;
      const advancing = advancesAtLiveRate(c,u);
      const birth = Number.isFinite(d.liveBirthAt) && NOW-d.liveBirthAt <= 15000 &&
        d.liveBirthAt >= (d.lastLiveAt || 0);
      if (!birth && !advancing) {
        if (!c || u !== c.u) { d.rebootCandidate = {u,at:NOW};  }
        return false;
      }
      rebase(d,u);
    }
    delete d.rebootCandidate;
    if (!keepClock) { d.lastLiveUptime = u; d.lastLiveAt = NOW; }
    return true;
  };
  return {incidentOrder,eventFresh,telemetryFresh,uptime};
}

function noteIncident(r,wasLatched) {
  if (!wasLatched && r.smokeLatched) {
    addAuditLog('CRITICAL','SMOKE_ALARM',r.room + ': thiết bị báo động khói.','ALARM');
    showToast('Báo động khói: ' + r.room,'danger');
  }
}
const UNKNOWN_ORIGIN='UNKNOWN_ORIGIN';
function syncEvacRequest(target) {
  const origins=local(target).evacOrigins;
  target.evacOrigins=[...origins.keys()].filter(id=>id!==UNKNOWN_ORIGIN).sort();
  target.evacuating=origins.size>0;
}
// The parser canonicalizes these uint64s to decimal strings. Never round a sequence to Number.
const laterSeq=(a,b)=>a.length!==b.length?a.length>b.length:a>b;
function coversRequest(req,seq,u) {
  return laterSeq(seq,req.seq) && (req.u===null || u===null || u>=req.u);
}
function retireProvenEvac(originId,boot,seq,u) {
  for (const target of Object.values(STATE.rooms)) {
    const origins=local(target).evacOrigins, entry=origins.get(originId);
    const req=entry?.proven.get(boot);
    if (!req || !coversRequest(req,seq,u)) continue;
    entry.proven.delete(boot);
    if (!entry.unproven && !entry.proven.size) origins.delete(originId);
    syncEvacRequest(target);
  }
  updateEvacuation();
}
function recover(r,o,u) {
  if (u!==null) o.recoveredUptime=u;
  delete o.alarmOnset; r.smokeLatched=false;
}
function updateEvacuation() {
  const targets=Object.values(STATE.rooms).filter(r=>r.evacuating);
  const allOrigins=new Set();
  for(const target of targets) for(const id of local(target).evacOrigins.keys()) allOrigins.add(id);
  const sourceDeviceIds=[...allOrigins].filter(id=>id!==UNKNOWN_ORIGIN).sort();
  const source=allOrigins.size===1 && sourceDeviceIds.length===1?STATE.rooms[sourceDeviceIds[0]]:null;
  Object.assign(STATE.crossZoneEvacuation,{active:targets.length>0,sourceDeviceIds,
    targets:targets.map(r=>r.room),sourceRoom:source?.room??null,sourceDeviceId:source?.deviceId??null});
}
function observeSchedule(r,d) {
  const mode=protocol.observedSchedule(d);
  if (mode===null) return false;
  const pair=d.applied_state || d;
  r.observedSchedule=mode; r.alarmThreshold=pair.alarm_th; r.safeThreshold=pair.safe_th;
  return true;
}
function recordSample(r,now) {
  if (r.ppm===null && r.temp===null) return;
  const h=r.history;
  h.labels.push(clock(now)); h.ppmData.push(r.ppm); h.tempData.push(r.temp);
  if (h.labels.length>200) for (const list of Object.values(h)) list.shift();
  if (r.deviceId===STATE.selectedDeviceId) refreshChart();
}
function telemetry(r,d,now) {
  const p=local(r),o=p.order,wasHeld=r.smokeLatched;
  o.smokeLatched=wasHeld;
  const {uptime,incidentOrder,telemetryFresh}=ordering(now);
  const u=uptime(d.uptime_s??d.uptime_sec), {onset,onsetHasTime,alarmTimeFloor}=incidentOrder(o);
  const state=d.fsm_state, valid=d.mq2_valid===true && Number.isFinite(d.mq2_ppm);
  const later=onsetHasTime && u!==null && u>alarmTimeFloor;
  const tied=u!==null && wasHeld && (u===o.lastLiveUptime || u===o.eventUptime);
  if (['SAFE','COOLDOWN'].includes(state) && (tied || (wasHeld && !later))) return false;
  const previousTh=r.alarmThreshold??400;
  const nextTh=protocol.observedSchedule(d)?d.alarm_th:previousTh;
  const contrary=u!==null && u===o.eventUptime && o.lastEventKind==='SMOKE_SAFE' &&
    (state==='ALARM' || (valid && (d.mq2_ppm>=previousTh || d.mq2_ppm>=nextTh)));
  if (contrary) return false;
  // Match identical V1/V2 measurements without treating UI updates as fresh observations.
  const key=JSON.stringify(['T',u,state,valid,d.mq2_ppm,d.temp,d.hum,d.dht_valid,d.alarm_th,d.safe_th,
    d.fan,d.buzzer,d.mode,d.buzzer_muted]);
  // A slow retained mirror or re-render is not a new measurement, even after the short
  // transport dedup window or an OFFLINE transition. Without an uptime, consecutive
  // byte-equivalent projections cannot establish a distinct sample; wait for new evidence.
  if (p.sampleUptime===u && p.sampleKeys?.has(key)) return false;
  if (isMirror(p.mirrors,key,now)) return false;
  if (!telemetryFresh(o,u,wasHeld && onset && !onsetHasTime)) return false;
  if (p.sampleUptime!==u || !p.sampleKeys) { p.sampleUptime=u; p.sampleKeys=new Set(); }
  if (u===null) p.sampleKeys.clear();
  boundedSet(p.sampleKeys,key,128);
  online(r,now);
  // Rejected packets and mirrored copies are not new live evidence. An absent field
  // cannot invalidate an independent command's ACK (buzzer_muted:false is present).
  p.lastTelemetryAt=now;
  if (d.fan!=null || d.mode!=null) p.lastFanTelemetryAt=now;
  if (d.buzzer!=null || d.buzzer_muted!=null) p.lastBuzzerTelemetryAt=now;
  if (observeSchedule(r,d)) { p.lastScheduleObservedAt=now; p.scheduleLockedByLive=true; }
  r.hasLiveTelemetry=true;
  r.ppm=valid?d.mq2_ppm:null; r.temp=d.dht_valid===true?d.temp:null; r.hum=d.dht_valid===true?d.hum:null;
  p.sensorFault=!valid || state==='FAULT'; r.health.mq2=p.sensorFault?'FAULT':'OK';
  r.health.dht=d.dht_valid===true?'OK':'FAULT';
  r.fanState=['ON','OFF'].includes(d.fan)?d.fan==='ON':null;
  r.buzzerActive=['ON','OFF'].includes(d.buzzer)?d.buzzer==='ON':null;
  r.buzzerMuted=typeof d.buzzer_muted==='boolean'?d.buzzer_muted:null;
  r.fanMode=['AUTO','MANUAL'].includes(d.mode)?d.mode:null;
  const over=valid && r.ppm>=(r.alarmThreshold??400);
  if (over || state==='ALARM') {
    if(!wasHeld || (u!==null && onsetHasTime && u>onset.u)) o.alarmOnset={source:'telemetry',u,boot:null,seq:null};
    r.smokeLatched=true;
  } else if (wasHeld && later && !tied && valid && ['SAFE','COOLDOWN'].includes(state) &&
      r.ppm<=(r.safeThreshold??300)) {
    recover(r,o,u);
  }
  r.fsmState=r.smokeLatched?'ALARM':p.sensorFault?'FAULT':state||'UNKNOWN';
  o.smokeLatched=r.smokeLatched;
  noteIncident(r,wasHeld); recordSample(r,now); return true;
}
function alarm(r,d,now) {
  const p=local(r),o=p.order,wasHeld=r.smokeLatched;
  o.smokeLatched=wasHeld;
  const {eventFresh,uptime}=ordering(now);
  const name=d.event_type, u=uptime(d.uptime_s??d.uptime_sec);
  if (d.event_id) {
    if (!boundedSet(p.eventIds,d.event_id,512)) return false;
  } else {
    // Distinct tagged events can share a second even when the optional event_id is absent.
    const key=d.boot_id && d.seq?['E',name,d.boot_id,d.seq]:['E',name,u,u===null?d.ppm:null];
    if (isMirror(p.mirrors,JSON.stringify(key),now)) return false;
  }
  const event={eventName:name,uptime:u,bootId:d.boot_id,seq:d.seq};
  const taggedSafe=name==='SMOKE_SAFE' && d.boot_id && d.seq;
  // The source's live clock and each target's pending request can refer to different boots.
  // A SAFE rejected by the live clock never changes source presence, samples or its alarm.
  // With no held source alarm, check the exact foreign request's OWN cursor, not the other boot's uptime.
  if (!eventFresh(o,event)) {
    if (!taggedSafe || wasHeld || !o.eventBoot || o.eventBoot===d.boot_id) return false;
    const fresh=Object.values(STATE.rooms).some(target=>{
      const req=local(target).evacOrigins.get(r.deviceId)?.proven.get(d.boot_id);
      return req && coversRequest(req,d.seq,u) && eventFresh({eventBoot:d.boot_id,eventSeq:req.seq},event);
    });
    if (!fresh) return false;
    retireProvenEvac(r.deviceId,d.boot_id,d.seq,u); return true;
  }
  online(r,now);
  if(name==='SMOKE_ALARM') { r.smokeLatched=true; r.fsmState='ALARM'; }
  if(name==='SMOKE_SAFE') {
    recover(r,o,u);
    if (taggedSafe) retireProvenEvac(r.deviceId,d.boot_id,d.seq,u);
    p.sensorFault=false; r.health.mq2=r.ppm===null?'UNKNOWN':'OK';
    r.fsmState='COOLDOWN';
  }
  if(name==='SENSOR_FAULT') {
    p.sensorFault=true; r.health.mq2='FAULT'; r.ppm=null; r.fsmState=wasHeld?'ALARM':'FAULT';
  }
  o.smokeLatched=r.smokeLatched; noteIncident(r,wasHeld); return true;
}
function finishIntent(r,p,status,result) {
  const priv=local(r); priv.pending.delete(p.cmdId);
  if (priv.latest[p.cmd]!==p.cmdId) return;
  if(p.cmd==='cmd_scheduler') {
    r.scheduleStatus=status; if(status==='applied') r.confirmedSchedule=p.action;
    r.scheduleResult=result;
  }
  if(priv.latest.any===p.cmdId) {r.commandStatus=status; r.lastResult=result;}
}
function expire(r,now) {
  for (const p of local(r).pending.values()) if (now>=p.issuedAt+CONFIG.ackMs) {
    finishIntent(r,p,'unconfirmed','timeout');
  }
}
function registerIntent(r,d,now) {
  const p=local(r);
  expire(r,now);
  if (!d.cmd_id || !boundedSet(p.commandIds,d.cmd_id,512)) return false;
  const cmd=d.cmd, action=cmd==='cmd_scheduler'?d.mode:d.action;
  // Only schedule selection supersedes the former intent. Actuators may have overlapping producers.
  if(cmd==='cmd_scheduler') p.pending.delete(p.latest[cmd]);
  // At most 32 pending entries per station. Preserve the single scheduler slot until its own deadline.
  if(p.pending.size>=32) for(const oldest of p.pending.values()) {
    if(oldest.cmd!=='cmd_scheduler') { finishIntent(r,oldest,'unconfirmed','queue_full'); break; }
  }
  p.pending.set(d.cmd_id,{deviceId:r.deviceId,cmd,cmdId:d.cmd_id,action,issuedAt:now,scheduleSession:p.scheduleSession,
    sourceMode:d.source_mode??null,cmdClass:d.cmd_class??null,originDeviceId:d.origin_device_id??null,order:++p.intentOrder});
  p.latest[cmd]=p.latest.any=d.cmd_id;
  r.commandStatus='pending'; r.lastResult=null;
  if (cmd==='cmd_scheduler') {r.desiredSchedule=action; r.scheduleStatus='pending'; r.scheduleResult=null;}
  return true;
}
function command(r,d,now) {
  if (!registerIntent(r,d,now)) return false;
  if(d.evacuating===true && d.cmd==='cmd_buzzer' && d.cmd_class==='CMD-ZONE-EVACUATION' &&
      d.origin_device_id!==r.deviceId) {
    const origins=local(r).evacOrigins, key=d.origin_device_id||UNKNOWN_ORIGIN;
    const entry=origins.get(key) || {unproven:false,proven:new Map()};
    origins.set(key,entry);
    if (d.origin_device_id && d.origin_boot_id && d.origin_seq) {
      const prev=entry.proven.get(d.origin_boot_id), seq=d.origin_seq, u=d.origin_uptime_s??null;
      entry.proven.set(d.origin_boot_id,{
        seq:prev && !laterSeq(seq,prev.seq)?prev.seq:seq,
        u:prev?.u!=null && (u===null || prev.u>u)?prev.u:u
      });
    } else {
      // A later tagged request cannot identify or retire an earlier untagged one.
      entry.unproven=true;
    }
    syncEvacRequest(r); updateEvacuation();
    STATE.crossZoneEvacuation.triggeredAt=now;
    addAuditLog('CRITICAL','CROSS_ZONE_EVACUATION','Rule 5: yêu cầu sơ tán ' + r.room + '.',r.fsmState);
    showToast('Rule 5: yêu cầu sơ tán ' + r.room,'danger');
    localAlert('Rule 5: yêu cầu sơ tán ' + r.room);
  }
  return true;
}
function statusAck(r,d,now) {
  const priv=local(r);
  if (d.cmd==='system' && d.detail==='AUTH_PASS' && d.result==='ACCEPTED') {
    // A clockless bootstrap snapshot cannot replace live schedule evidence in this session.
    if (priv.scheduleLockedByLive) return false;
    const ok=observeSchedule(r,d);
    if (ok) priv.lastScheduleObservedAt=now;
    return ok;
  }
  expire(r,now);
  const p=priv.pending.get(d.cmd_id);
  if (!p) return false;
  const outcome=protocol.classifyAck(p,d,now);
  if (!['applied','rejected'].includes(outcome)) return false;
  finishIntent(r,p,outcome,d.result);
  if (outcome==='applied') {
    const previous=priv.lastAppliedIssuedAt[p.cmd]??-1;
    if (p.cmd!=='cmd_scheduler') priv.lastAppliedIssuedAt[p.cmd]=Math.max(previous,p.issuedAt);
    // ACK contains a cached snapshot, not its application time. A same-ms telemetry
    // observation wins; an exact match can still settle the command independently.
    const newerThan=sampleAt=>p.issuedAt>(sampleAt??-1) && p.issuedAt>=previous;
    if (p.cmd==='cmd_scheduler') {
      // An old ACK settles its command above, but cannot speak for this session's schedule.
      if (r.status!=='OFFLINE' && p.scheduleSession===priv.scheduleSession) {
        priv.lastAppliedIssuedAt.cmd_scheduler=Math.max(previous,p.issuedAt);
        if (newerThan(priv.lastScheduleObservedAt) && observeSchedule(r,d))
          priv.lastScheduleObservedAt=Math.max(priv.lastScheduleObservedAt??-1,now);
        priv.scheduleLockedByLive=true;
      }
    } else if (r.status!=='OFFLINE' && p.order>priv.actuatorProofOrder[p.cmd]) {
      // The insertion-order fence handles equal-time ACKs and proofs from before an offline gap.
      priv.actuatorProofOrder[p.cmd]=p.order; r.health.actuator='ACK';
      const a=d.applied_state;
      if (r.status==='ONLINE' && p.cmd==='cmd_fan' && newerThan(priv.lastFanTelemetryAt)) {
        if (a.fan!==null) r.fanState=a.fan==='ON';
        r.fanMode=a.mode;
      }
      if (p.cmd==='cmd_buzzer' && newerThan(priv.lastBuzzerTelemetryAt)) {
        if (r.status==='ONLINE') {
          if (typeof a.evac_active==='boolean') {
            r.evacConfirmed=a.evac_active;
            priv.evacSafetyHold=a.evac_active;
          }
          if (d.detail!=='TEST_500MS' || now-p.issuedAt<500) r.buzzerActive=a.buzzer==='ON';
        } else if (r.status==='UNKNOWN' && a.evac_active===true) {
          // Before first presence an ACK can justify caution, not a current output reading.
          priv.evacSafetyHold=true;
        }
      }
    }
  }
  addAuditLog(outcome==='applied'?'INFO':'WARN','COMMAND_ACK',r.room+': '+d.cmd+' '+outcome,r.fsmState);
  return true;
}
function heartbeatCheck(now=Date.now()) {
  for (const r of Object.values(STATE.rooms)) {
    expire(r,now);
    if(r.status==='ONLINE' && now-r.lastSeenTime>CONFIG.watchdogMs) offline(r,now);
  }
  syncSelectedRoomToTopState(); updateUiFromState();
}
// packet metadata, when supplied by MQTT.js, is not part of the firmware JSON.
function handleIncomingMqtt(topic,raw,now=Date.now(),packet={}) {
  const msg=protocol.parsePacket(topic,raw);
  if(!msg || (packet.retain && !['middleware','lwt'].includes(msg.kind))) return false;
  const {kind,data:d,deviceId}=msg;
  if(kind==='history') {STATE.historyBuckets=protocol.mergeHistory(STATE.historyBuckets,msg.records); renderHistory(); return true;}
  if(kind==='middleware') {STATE.middlewareStatus=d.middleware??d.status; text('middlewareStatus',STATE.middlewareStatus); return true;}
  if(!Object.hasOwn(STATE.rooms,deviceId)) return false;
  const r=STATE.rooms[deviceId];
  let accepted=false;
  switch(kind) {
    case 'telemetry': accepted=telemetry(r,d,now); break;
    case 'alarm': accepted=alarm(r,d,now); break;
    case 'status': accepted=statusAck(r,d,now); break;
    case 'command': accepted=command(r,d,now); break;
    case 'keepalive': online(r,now); accepted=true; break;
    case 'lwt':
      if(String(d.status).toUpperCase()==='OFFLINE') offline(r,now);
      else {if(!packet.retain) local(r).order.liveBirthAt=now; online(r,now);}
      accepted=true; break;
    default:return false;
  }
  if(accepted && ['keepalive','telemetry','alarm'].includes(kind) && topic.startsWith('Nhom09/smoke/v2/')) {
    local(r).topology={building:CONFIG.building,floor:CONFIG.floor,room:r.room};
  }
  syncSelectedRoomToTopState(); updateUiFromState(); return accepted;
}

// Manual actions have exactly one publishing path, guarded independently of disabled buttons.
const interlocked = r => r.smokeLatched || r.evacuating || r.evacConfirmed === true || local(r).evacSafetyHold === true || ['ALARM','UNKNOWN','OFFLINE','FAULT'].includes(r.fsmState);
const actionKeys=Object.freeze({cmdFan:'fan',cmdBuzzer:'buzzer',cmdScheduler:'scheduler'});
function sendDownlinkCommand(key,payload) {
  const r=selected();
  if (!Object.hasOwn(actionKeys,key) || !payload || !mqttClient || !STATE.isConnected ||
      !['operator','admin'].includes(STATE.userRole) || r.status!=='ONLINE') return false;
  const kind=actionKeys[key], action=kind==='scheduler'?(payload.mode??payload.action):payload.action;
  if (['OFF','MUTE'].includes(action) && interlocked(r)) return false;
  const cmd=protocol.buildManualCommand({deviceId:r.deviceId,kind,action,topology:local(r).topology});
  if (!cmd) return false;
  const d={...cmd.payload,cmd:'cmd_'+kind}, now=Date.now();
  if (!registerIntent(r,d,now)) return false;
  const pending=local(r).pending.get(d.cmd_id);
  const failed=() => {
    if(!local(r).pending.has(d.cmd_id)) return;
    finishIntent(r,pending,'unconfirmed','publish_failed');
    syncSelectedRoomToTopState(); updateUiFromState();
  };
  try {
    mqttClient.publish(cmd.topic,cmd.wire,cmd.options,err=>{if(err) failed();});
  } catch { failed(); return false; }
  syncSelectedRoomToTopState(); updateUiFromState(); return r.lastResult!=='publish_failed';
}
function connectionState(connected,now=Date.now()) {
  STATE.isConnected=connected;
  css('brokerConnBadge','connection-pill '+(connected?'connected':'disconnected'));
  text('connStatusText',connected?'MQTT Online':'MQTT Offline');
  if(!connected) {
    for(const r of Object.values(STATE.rooms)) {
      if(r.status==='ONLINE') offline(r,now);
      else invalidateSessionProof(r,now);
    }
    STATE.middlewareStatus='UNKNOWN';
  }
  syncSelectedRoomToTopState(); updateUiFromState();
}
function initMqttClient(transport, url) {
  // A transport supplied by tests is an in-memory mock. A browser operator must supply a WSS endpoint;
  // there is no public broker fallback and no auto-connect, including when opening the page offline.
  const injected=transport!=null;
  const mqttApi=transport??globalThis.mqtt;
  if (!mqttApi || typeof mqttApi.connect!=='function' || mqttClient) return false;
  let endpoint=url;
  if (!injected || url!==undefined) {
    try {
      const u=new URL(url);
      if(u.protocol!=='wss:' || !u.hostname || u.username || u.password || u.search || u.hash) return false;
      endpoint=u.href;
    } catch {return false;}
  }
  try {
    // No credentials embedded in the Web client, no offline queue for manual controls.
    const c=mqttApi.connect(endpoint,{clean:true,reconnectPeriod:0,connectTimeout:5000,queueQoSZero:false});
    mqttClient=c;
    c.on('connect',()=>{if(c!==mqttClient) return;
      for(const {topic,qos} of protocol.subscriptions()) c.subscribe(topic,{qos});
      connectionState(true);
    });
    c.on('message',(topic,body,packet)=>{if(c===mqttClient && STATE.isConnected)
      handleIncomingMqtt(topic,body,Date.now(),packet||{});});
    c.on('error',()=>{if(c===mqttClient) connectionState(false);});
    c.on('close',()=>{if(c===mqttClient){mqttClient=null; connectionState(false);}});
    return true;
  } catch {mqttClient=null; connectionState(false); return false;}
}

function displayState(r) {
  if (r.status==='OFFLINE') return r.smokeLatched?'OFFLINE · ALARM chốt':'OFFLINE';
  return r.smokeLatched?'ALARM':r.fsmState;
}
function updateUiFromState() {
  const r=selected(), label=displayState(r), f=r.fsmState;
  const restricted=STATE.userRole==='viewer' || r.status!=='ONLINE';
  const interlock = restricted || STATE.fsmState === 'ALARM' || interlocked(r);
  text('valSmokePpm',measurement(r.ppm)); text('valTemp',measurement(r.temp)); text('valHum',measurement(r.hum));
  text('tagSmoke',r.ppm===null?'N/A':label); text('tagTemp',r.temp===null?'N/A':'Có mẫu');
  text('tagHum',r.hum===null?'N/A':'Có mẫu');
  for (const [id,val,limit] of [['barSmoke',r.ppm,800],['barTemp',r.temp,75],['barHum',r.hum,100]]) {
    if(DOM[id]) DOM[id].style.width=(Number.isFinite(val)?Math.max(0,Math.min(100,100*val/limit)):0)+'%';
  }
  text('valDeviceId',r.deviceId); text('valDeviceLocation',r.room+' · '+ROOM_CATALOG[r.deviceId].zoneName);
  text('valKeepAlive',r.lastSeenTime===null?'N/A':clock(r.lastSeenTime)); text('tagEspStatus',r.status);
  text('middlewareStatus',STATE.middlewareStatus);
  text('fsmStatusText',label); css('fsmChip','fsm-status-chip state-'+f.toLowerCase());
  const evacHold = local(r).evacSafetyHold === true;
  const banner=r.smokeLatched || ['WARNING','FAULT','OFFLINE','COOLDOWN'].includes(f) || r.evacuating || r.evacConfirmed===true || evacHold;
  css('alarmBanner','alarm-banner'+(banner?' active banner-'+(r.smokeLatched||r.evacuating||r.evacConfirmed?'alarm':'warning'):''));
  text('bannerTitle',r.room+' · '+label+(r.evacuating?' · Yêu cầu sơ tán Rule 5':r.evacConfirmed?' · ACK còi sơ tán':''));
  const details=[];
  if(r.smokeLatched) details.push('Báo động khói đang chốt. Chỉ phục hồi theo bằng chứng mới từ thiết bị.');
  if(r.evacuating) details.push('Đã quan sát yêu cầu sơ tán tới trạm này.');
  if(r.evacConfirmed===true) details.push('ACK gần nhất: trạm đã xác nhận chế độ còi sơ tán.');
  else if(r.evacuating) details.push('Chưa có ACK xác nhận chế độ còi sơ tán đang bật.');
  else if(evacHold) details.push('Giữ khóa an toàn từ xác nhận sơ tán trước gián đoạn; chờ ACK mới xác nhận hết sơ tán.');
  text('bannerDesc',details.join(' ') || (f==='FAULT'?'Chưa có phép đo khói tin cậy.':
    f==='OFFLINE'?'Không có số đo trực tiếp.':'Trạng thái do thiết bị báo.'));
  for(const id of ['btnFanOff','btnBuzzerMute','btnBannerMute']) disabled(id,interlock);
  for(const id of ['btnFanOn','btnFanAuto','btnBuzzerUnmute','btnBuzzerTest','btnModeDay','btnModeNight']) disabled(id,restricted);
  text('badgeFanState',r.fanState===null?'N/A':r.fanState?'ON':'OFF'); text('lblFanMode',r.fanMode??'N/A');
  text('badgeBuzzerState',r.buzzerActive===null?'N/A':r.buzzerActive?'ON':'OFF');
  text('lblBuzzerDesc',r.buzzerMuted===null?'Chưa có trạng thái tắt tiếng.':r.buzzerMuted?'Đang tắt tiếng.':'Không tắt tiếng.');
  const topology=local(r).topology;
  text('fanTopicSub',topology?'Nhom09/smoke/v2/HUIT_A/F03/'+r.room+'/'+r.deviceId+'/cmd/fan':
    r.deviceId==='ESP32_SMOKE_N09_A01'?'Nhom09/smoke/cmd/fan':'Chưa có tuyến đến trạm.');
  text('badgeNightState',r.observedSchedule??'N/A');
  text('kpiThreshold',measurement(r.alarmThreshold));
  text('lblThresholdDesc',r.alarmThreshold===null?'N/A':r.alarmThreshold+' / '+r.safeThreshold+' ppm');
  text('desiredSchedule',r.desiredSchedule??'N/A'); text('observedSchedule',r.observedSchedule??'N/A');
  text('confirmedSchedule',(r.confirmedSchedule??'N/A')+' · '+r.scheduleStatus+
    (r.scheduleResult==='timeout'?' (timeout)':''));
  text('commandStatus',r.commandStatus+(r.lastResult?' · '+r.lastResult:''));
  for(const [k,id] of [['mq2','healthMq2Status'],['dht','healthDhtStatus'],
      ['watchdog','healthWatchdogStatus'],['actuator','healthActuatorStatus']]) {
    text(id,r.health[k]); css(id,'health-val '+({OK:'ok',ACK:'ok',FAULT:'fault'}[r.health[k]]||'unknown'));
  }
  for(const other of Object.values(STATE.rooms)) {
    const meta=ROOM_CATALOG[other.deviceId], value=displayState(other);
    const evac=other.evacuating && !other.smokeLatched && other.status!=='OFFLINE';
    text(meta.badgeId,evac?'EVAC':value==='WARNING'?'WARN':value);
    css(meta.zoneId,'floor-zone zone-'+meta.room.toLowerCase()+' zone-'+
      (evac?'evac':other.fsmState.toLowerCase())+(other===r?' selected-room active-focus':''));
    css(meta.nodeId,'sensor-node '+(other.smokeLatched||other.evacuating?'node-hazard':'node-normal'));
    css(meta.fanIconId,'fan-icon-spin'+(other.fanState===true?' fan-spinning':''));
    text(meta.metricsId,measurement(other.ppm)+' ppm · '+measurement(other.temp)+' °C');
  }
  const x=STATE.crossZoneEvacuation, rooms=Object.values(STATE.rooms);
  const request=x.active?'RULE 5: đã quan sát yêu cầu sơ tán tới '+x.targets.join(', ')+'.':'Không có yêu cầu sơ tán Rule 5 đang được theo dõi.';
  const confirmed=rooms.filter(t=>t.evacConfirmed===true).map(t=>t.room);
  const corridor=request+(confirmed.length?' ACK gần nhất xác nhận chế độ còi sơ tán: '+confirmed.join(', ')+'.':'');
  text('corridorSirenStatus',corridor); css('zoneCorridor','floor-zone zone-corridor'+(x.active?' evacuation-active':''));
  css('mapSirenMarker','actuator-marker siren-marker'+(x.active?' siren-active':''));
  const alarmRooms=rooms.filter(v=>v.smokeLatched).map(v=>v.room);
  text('zoneOverallStatus',alarmRooms.length?'ALARM · '+alarmRooms.join(', '):(x.active||confirmed.length)?corridor:
    rooms.every(v=>v.status==='ONLINE' && v.fsmState==='SAFE')?'SAFE · Cả ba trạm':'Xem trạng thái từng trạm');
}

function renderHistory() {
  const table=DOM.historyTableBody; if(!table) return;
  table.textContent='';
  const key=DOM.historyBucket?.value==='anonymous'?'anonymous':STATE.selectedDeviceId;
  const rows=STATE.historyBuckets[key]||[];
  if(!rows.length) {
    const tr=document.createElement('tr'), cell=document.createElement('td');
    cell.colSpan=4; cell.textContent='Chưa có bản ghi.'; tr.appendChild(cell); table.appendChild(tr); return;
  }
  for (let i=rows.length-1;i>=0;i--) {
    const row=rows[i], tr=document.createElement('tr');
    for(const value of [row.boot_id,row.seq,row.event_type||row.type,measurement(row.mq2_ppm)]) {
      const td=document.createElement('td'); td.textContent=value??'N/A'; tr.appendChild(td);
    }
    table.appendChild(tr);
  }
}
function localAlert(message) {
  const panel=DOM.tgMessagesList; if (!panel) return;
  const el=document.createElement('p'); el.textContent=message; panel.appendChild(el);
  if (panel.children.length>80) panel.removeChild(panel.firstChild);
}
function addAuditLog(level,event,desc,fsm=selected().fsmState) {
  const now=Date.now();
  STATE.logs.unshift({time:clock(now),isoTime:new Date(now).toISOString(),level,event,desc,fsm});
  if(STATE.logs.length>80) STATE.logs.pop(); renderAuditTable();
}
function renderAuditTable() {
  const table=DOM.auditTableBody; if(!table)return;
  table.textContent='';
  const filter=DOM.logFilterLevel?.value||'ALL';
  for (const row of STATE.logs.filter(r=>filter==='ALL'||r.level===filter).slice(0,30)) {
    const tr=document.createElement('tr');
    for(const value of [row.time,row.level,row.event,row.desc,row.fsm]) {
      const td=document.createElement('td'); td.textContent=value??''; tr.appendChild(td);
    }
    table.appendChild(tr);
  }
}
function showToast(message,type='info') {
  const panel=DOM.toastContainer; if(!panel)return;
  const el=document.createElement('div');
  el.className='toast toast-'+(['danger','warning','success'].includes(type)?type:'info');
  el.textContent=message; panel.appendChild(el);
  const t=setTimeout(()=>el.remove?.(),4000); t?.unref?.();
}
function refreshChart() {
  if(!telemetryChart)return;
  const h=selected().history;
  telemetryChart.data.labels=h.labels; telemetryChart.data.datasets[0].data=h.ppmData;
  telemetryChart.data.datasets[1].data=h.tempData; telemetryChart.update('none');
}
function initChart() {
  const canvas=DOM.telemetryChart;
  if(!canvas?.getContext || typeof globalThis.Chart!=='function')return;
  const ctx=canvas.getContext('2d'); if(!ctx)return;
  telemetryChart=new globalThis.Chart(ctx,{type:'line',data:{labels:[],datasets:[
    {label:'MQ-2 (ppm)',data:[],borderColor:'#d97706',spanGaps:false,yAxisID:'ppm'},
    {label:'Nhiệt độ (°C)',data:[],borderColor:'#0891b2',spanGaps:false,yAxisID:'temp'}]},
    options:{responsive:true,maintainAspectRatio:false,animation:false,scales:{
      ppm:{type:'linear',position:'left',beginAtZero:true},temp:{type:'linear',position:'right'}}}});
  refreshChart();
}
function exportLogsToCsv() {
  if(!STATE.logs.length) return;
  const quoted=x=>'"'+String(x??'').replace(/"/g,'""')+'"';
  const rows=[['Time','Level','Event','Description','FSM'],...STATE.logs.map(r=>[r.isoTime,r.level,r.event,r.desc,r.fsm])];
  const url=URL.createObjectURL(new Blob([rows.map(row=>row.map(quoted).join(',')).join('\n')],{type:'text/csv;charset=utf-8'}));
  const el=document.createElement('a'); el.href=url; el.download='smoke-audit.csv'; el.click(); URL.revokeObjectURL(url);
}
// Private per-room counters for the interactive test-bench simulator (never copied into STATE).
const simCounters = Object.create(null);
function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}
function simCounter(deviceId) {
  if (!simCounters[deviceId]) {
    simCounters[deviceId] = { bootId: '51A000' + deviceId.slice(-2), seq: 0, uptime: 0 };
  }
  return simCounters[deviceId];
}
function emitSimulatedRoom(deviceId, rawPpm, rawTemp, rawHum, mode = 'mqtt') {
  if (!Object.hasOwn(ROOM_CATALOG, deviceId)) return false;
  const r = STATE.rooms[deviceId], meta = ROOM_CATALOG[deviceId];
  const ppm = Math.round(clampNum(rawPpm, 0, 1000, 120));
  const temp = Number(clampNum(rawTemp, 15, 80, 27).toFixed(1));
  const hum = Math.round(clampNum(rawHum, 10, 95, 55));
  const alarmTh = r.alarmThreshold ?? CONFIG.thresholds.alarmDay;
  const safeTh = r.safeThreshold ?? CONFIG.thresholds.safeDay;
  const isAlarm = ppm >= alarmTh, isSafe = ppm <= safeTh;
  const fsmState = isAlarm ? 'ALARM' : (r.smokeLatched && !isSafe ? 'ALARM' : (ppm >= safeTh ? 'WARNING' : 'SAFE'));
  const fan = fsmState === 'ALARM' ? 'ON' : 'OFF';
  const buzzer = fsmState === 'ALARM' ? 'ON' : 'OFF';

  const sim = simCounter(deviceId), ord = local(r).order;
  const baseU = Math.max(sim.uptime, Number.isFinite(ord.lastLiveUptime) ? ord.lastLiveUptime : 0,
    Number.isFinite(ord.eventUptime) ? ord.eventUptime : 0, Number.isFinite(ord.alarmOnset?.u) ? ord.alarmOnset.u : 0);
  const uEvt = baseU + 2, uTel = uEvt + 1;
  sim.uptime = uTel;

  const useExistingBoot = r.smokeLatched && isSafe && typeof ord.eventBoot === 'string' && ord.eventBoot;
  const bootId = useExistingBoot ? ord.eventBoot : sim.bootId;
  let nextSeq = sim.seq + 1;
  if (useExistingBoot && /^(?:0|[1-9]\d{0,15})$/.test(String(ord.eventSeq))) {
    nextSeq = Math.max(nextSeq, Number(ord.eventSeq) + 1);
  }
  const evtSeq = nextSeq, telSeq = nextSeq + 1;
  sim.seq = telSeq;

  const base = 'Nhom09/smoke/v2/' + CONFIG.building + '/' + CONFIG.floor + '/' + meta.room + '/' + deviceId;
  const hb = { schema_ver: 2, device_id: deviceId, event_id: 'sim-hb-' + deviceId.slice(-3) + '-' + uEvt,
    uptime_s: uEvt, uptime_sec: uEvt, free_heap_bytes: 70000, wifi_rssi_dbm: -55, status: 'HEALTHY', fsm_state: fsmState };
  const tel = { schema_ver: 2, device_id: deviceId, boot_id: bootId, seq: telSeq,
    event_id: deviceId + '-' + bootId + '-' + telSeq, uptime_s: uTel, mq2_ppm: ppm, mq2_valid: true,
    temp, hum, dht_valid: true, fan, buzzer, buzzer_muted: false, mode: 'AUTO', fsm_state: fsmState,
    alarm_th: alarmTh, safe_th: safeTh };
  let ev = null;
  if (isAlarm) {
    ev = { schema_ver: 2, device_id: deviceId, boot_id: bootId, seq: evtSeq,
      event_id: deviceId + '-' + bootId + '-' + evtSeq, uptime_s: uEvt,
      event_type: 'SMOKE_ALARM', event: 'SMOKE_ALARM', ppm, threshold: alarmTh, severity: 'CRITICAL' };
  } else if (r.smokeLatched && isSafe) {
    ev = { schema_ver: 2, device_id: deviceId, boot_id: bootId, seq: evtSeq,
      event_id: deviceId + '-' + bootId + '-' + evtSeq, uptime_s: uEvt,
      event_type: 'SMOKE_SAFE', event: 'SMOKE_SAFE', ppm, threshold: safeTh, severity: 'INFO' };
  }

  const packets = [[base + '/keep_alive', hb, 0]];
  if (ev) packets.push([base + '/event/alarm', ev, 1]);
  packets.push([base + '/telemetry', tel, 0]);
  if (mode === 'mqtt' && deviceId === 'ESP32_SMOKE_N09_A01') {
    packets.push(['Nhom09/smoke/telemetry', tel, 0]);
  }

  if (mode === 'local') {
    const now = Date.now();
    for (const [topic, payload] of packets) handleIncomingMqtt(topic, JSON.stringify(payload), now);
    showToast('Giả lập cục bộ ' + meta.room + ': ' + ppm + ' ppm · ' + temp + ' °C · ' + hum + '%', 'info');
    return true;
  }

  if (!mqttClient || !mqttClient.connected || !STATE.isConnected) {
    showToast('Chưa kết nối MQTT Broker. Hãy kết nối WSS hoặc chọn Xem thử cục bộ.', 'warning');
    return false;
  }
  let warned = false;
  for (const [topic, payload, qos] of packets) {
    try {
      mqttClient.publish(topic, JSON.stringify(payload), { qos, retain: false }, err => {
        if (err && !warned) {
          warned = true;
          showToast('Broker từ chối phát telemetry (trong 3D Split-Screen hãy dùng thanh công cụ 3D hoặc chọn Xem thử cục bộ).', 'warning');
        }
      });
    } catch {
      if (!warned) {
        warned = true;
        showToast('Không thể phát telemetry qua MQTT hiện tại.', 'warning');
      }
      return false;
    }
  }
  showToast('Đã phát giả lập MQTT ' + meta.room + ': ' + ppm + ' ppm · ' + temp + ' °C · ' + hum + '%', 'success');
  return true;
}
function syncSimLabels() {
  if (DOM.simSliderSmoke) text('simValSmoke', DOM.simSliderSmoke.value + ' PPM');
  if (DOM.simSliderTemp) text('simValTemp', Number(DOM.simSliderTemp.value).toFixed(1) + ' °C');
  if (DOM.simSliderHum) text('simValHum', DOM.simSliderHum.value + ' %RH');
}
function syncSimFromRoom(deviceId) {
  const id = Object.hasOwn(ROOM_CATALOG, deviceId) ? deviceId : STATE.selectedDeviceId;
  if (DOM.simTargetRoom) DOM.simTargetRoom.value = id;
  const r = STATE.rooms[id];
  if (r) {
    if (DOM.simSliderSmoke && Number.isFinite(r.ppm)) DOM.simSliderSmoke.value = String(Math.round(clampNum(r.ppm, 0, 1000, 120)));
    if (DOM.simSliderTemp && Number.isFinite(r.temp)) DOM.simSliderTemp.value = String(Number(clampNum(r.temp, 15, 80, 27).toFixed(1)));
    if (DOM.simSliderHum && Number.isFinite(r.hum)) DOM.simSliderHum.value = String(Math.round(clampNum(r.hum, 10, 95, 55)));
  }
  syncSimLabels();
}
function simDeliveryMode() { return DOM.simModeLocal?.checked ? 'local' : 'mqtt'; }
function bootstrap() {
  initChart(); syncSelectedRoomToTopState(); updateUiFromState(); renderHistory(); renderAuditTable();
  for(const m of Object.values(ROOM_CATALOG)){
    bind(m.zoneId,'click',()=>selectRoom(m.deviceId));
    bind(m.zoneId,'keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selectRoom(m.deviceId);}});
  }
  for(const [id,key,action] of [
    ['btnFanOn','cmdFan','ON'],['btnFanOff','cmdFan','OFF'],['btnFanAuto','cmdFan','AUTO'],
    ['btnBuzzerMute','cmdBuzzer','MUTE'],['btnBuzzerUnmute','cmdBuzzer','UNMUTE'],['btnBuzzerTest','cmdBuzzer','TEST'],
    ['btnModeDay','cmdScheduler','DAY'],['btnModeNight','cmdScheduler','NIGHT']]){
    bind(id,'click',()=>{if(!sendDownlinkCommand(key,{action})) showToast('Không thể gửi: kiểm tra trạng thái, quyền và kết nối.','warning');});
  }
  bind('btnConnectMqtt','click',()=>{
    const url=DOM.brokerUrl?.value?.trim();
    if(!url || !initMqttClient(undefined,url)) showToast('Cần địa chỉ WSS hợp lệ và kết nối đang đóng.','warning');
  });
  bind('btnOpenSimModal','click',()=>{syncSimFromRoom(STATE.selectedDeviceId);DOM.simModal?.classList?.add('active');});
  const closeSimModal=()=>DOM.simModal?.classList?.remove('active');
  bind('btnCloseSimModal','click',closeSimModal);
  bind('btnFooterCloseSim','click',closeSimModal);
  bind('simModal','click',e=>{if(e.target===DOM.simModal) closeSimModal();});
  bind('simTargetRoom','change',()=>{const id=DOM.simTargetRoom.value; selectRoom(id); syncSimFromRoom(id);});
  for(const sliderId of ['simSliderSmoke','simSliderTemp','simSliderHum']) bind(sliderId,'input',syncSimLabels);
  for(const [btnId,ppm,temp,hum] of [
    ['btnSimPresetSafe',120,27,55],['btnSimPresetWarn',320,32,50],
    ['btnSimPresetAlarm',520,48,38],['btnSimPresetEvac',680,58,30],['btnSimPresetCooldown',240,29,54]]){
    bind(btnId,'click',()=>{
      if(DOM.simSliderSmoke) DOM.simSliderSmoke.value=String(ppm);
      if(DOM.simSliderTemp) DOM.simSliderTemp.value=String(temp);
      if(DOM.simSliderHum) DOM.simSliderHum.value=String(hum);
      syncSimLabels();
      const target=DOM.simTargetRoom?.value||STATE.selectedDeviceId;
      emitSimulatedRoom(target,ppm,temp,hum,simDeliveryMode());
    });
  }
  bind('btnSimEmitRoom','click',()=>{
    const target=DOM.simTargetRoom?.value||STATE.selectedDeviceId;
    emitSimulatedRoom(target,DOM.simSliderSmoke?.value??120,DOM.simSliderTemp?.value??27,DOM.simSliderHum?.value??55,simDeliveryMode());
  });
  bind('btnSimSafeAll','click',()=>{
    if(DOM.simSliderSmoke) DOM.simSliderSmoke.value='120';
    if(DOM.simSliderTemp) DOM.simSliderTemp.value='27';
    if(DOM.simSliderHum) DOM.simSliderHum.value='55';
    syncSimLabels();
    const mode=simDeliveryMode();
    for(const id of Object.keys(ROOM_CATALOG)) emitSimulatedRoom(id,120,27,55,mode);
  });
  bind('userRoleSelect','change',()=>{const role=DOM.userRoleSelect.value;
    STATE.userRole=['viewer','operator','admin'].includes(role)?role:'viewer';
    text('currentRoleBadge',STATE.userRole); updateUiFromState();});
  bind('btnResetChart','click',()=>{for(const v of Object.values(selected().history)) v.length=0; refreshChart();});
  bind('logFilterLevel','change',renderAuditTable); bind('btnExportLogs','click',exportLogsToCsv);
  bind('historyBucket','change',renderHistory);
  text('clockDisplay',clock(Date.now()));
  setInterval(()=>{heartbeatCheck();text('clockDisplay',clock(Date.now()));},1000);
}
if(typeof document!=='undefined') document.addEventListener?.('DOMContentLoaded',bootstrap);
if(typeof module!=='undefined' && module.exports) module.exports={CONFIG,ROOM_CATALOG,STATE,DOM,escapeHtml,
  renderAuditTable, showToast,handleMqttMessage:handleIncomingMqtt, handleIncomingMqtt,updateUiFromState,
  setOfflineState,addAuditLog,selectRoom,initMqttClient,sendDownlinkCommand,heartbeatCheck,subscriptions:protocol.subscriptions,bootstrap};
