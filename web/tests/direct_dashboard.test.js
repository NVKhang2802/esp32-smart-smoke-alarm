'use strict';
// A fresh Web instance, in-memory DOM and fake MQTT transport per scenario.
// No broker, socket, timers, browser, physical actuator or external service is used.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const Util = require('../util');
const fixture = require('../../tests/fixtures/mqtt_contract_v2_fixtures.json');
const L = 'Nhom09/smoke';
const A = ['ESP32_SMOKE_N09_A01', 'ESP32_SMOKE_N09_A02', 'ESP32_SMOKE_N09_A03'];
const D = A.map((id, i) => L + '/v2/HUIT_A/F03/P30' + (2 + i) + '/' + id);
const messages = new Map(fixture.messages.map(f => [f.id, f]));
const docSource = readFileSync(join(__dirname, '../index.html'), 'utf8');
const appSource = readFileSync(join(__dirname, '../app.js'), 'utf8');
const keyset = Array.from(docSource.matchAll(/\bid="([^"]+)"/g), m => m[1]);
function wireTopic(f) {
  if (f.topic.startsWith('L/')) return L + f.topic.slice(1);
  if (f.topic.startsWith('G/')) return L + '/v2' + f.topic.slice(1);
  const m = /^D:A0([123])\/(.+)$/.exec(f.topic);
  assert.ok(m, f.topic);
  return D[Number(m[1]) - 1] + '/' + m[2];
}
class El {
  constructor(tag, htmlWrites) {
    this.tagName = tag; this.children = []; this.value = ''; this.style = {setProperty() {}};
    this.attrs = {}; this.listeners = {}; this.dataset = {}; this.text = ''; this.html = ''; this.htmlWrites = htmlWrites;
    const classes = new Set();
    this.classList = {add: (...v) => v.forEach(x => classes.add(x)), remove: (...v) => v.forEach(x => classes.delete(x)),
      contains: k => classes.has(k), toggle: (k, v) => (v ? classes.add(k) : classes.delete(k))};
  }
  set textContent(v) { this.text = String(v); this.children = []; this.html = ''; }
  get textContent() { return this.text + this.children.map(x => x.textContent).join(''); }
  set innerHTML(v) { this.html = String(v); this.htmlWrites.push(this.html); this.text = ''; this.children = []; }
  get innerHTML() { return this.html; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { for (const e of children) this.appendChild(e); }
  prepend(child) { this.children.unshift(child); }
  removeChild(child) { this.children = this.children.filter(x => x !== child); }
  replaceChildren(...children) { this.text = this.html = ''; this.children = children; }
  insertBefore(child) { return this.prepend(child); }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children.at(-1) || null; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  getContext() { return null; }
  remove() {}
}
function setup() {
  const writes = [], consoleLines = [], outputs = [], subscriptions = [], connects = [];
  const els = Object.fromEntries(keyset.map(k => [k, new El('div', writes)]));
  if (els.logFilterLevel) els.logFilterLevel.value = 'ALL';
  const document = {getElementById: key => els[key] || null, createElement: tag => new El(tag, writes),
    createTextNode: s => ({textContent: String(s)}), addEventListener() {}, querySelectorAll: () => []};
  let time = 1_710_000_000_000;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  }
  const client = new EventEmitter();
  client.connected = true;
  client.subscribe = (topic, opts, cb) => { subscriptions.push({topic, opts}); if (typeof cb === 'function') cb(null, []); };
  client.publish = (topic, body, opts, cb) => {
    outputs.push({topic, wire: String(body), options: opts}); if (typeof cb === 'function') cb(null);
  };
  client.end = () => {};
  const fake = {connect(url) { connects.push(url); return client; }};
  const sandbox = {module: {exports: {}}, require(name) {
    if (/^\.\/util(?:\.js)?$/.test(name)) return Util;
    throw Error('Unexpected import: ' + name);
  }, mqtt: fake, Util, document, Date: Clock, TextEncoder, TextDecoder, Buffer,
  console: new Proxy({}, {get: () => (...args) => consoleLines.push(args)}),
  setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}};
  vm.runInNewContext(appSource, sandbox, {filename: 'web/app.js'});
  const app = sandbox.module.exports;
  app.initMqttClient(fake);
  assert.equal(connects.length, 1, 'Use a mocked MQTT connection only');
  client.emit('connect');
  const send = (topic, raw) => client.emit('message', topic,
    Buffer.from(typeof raw === 'string' ? raw : JSON.stringify(raw)), {retain: false});
  const use = (id, overrides) => {
    const f = messages.get(id); assert.ok(f, id);
    send(wireTopic(f), overrides ? {...f.payload, ...overrides} : (f.wire_utf8 || f.payload));
  };
  const tick = ms => { time += ms; };
  const room = i => app.STATE.rooms[A[i]];
  const live = () => JSON.stringify(A.map((_, i) => {
    const r = room(i); return [r.status, r.lastSeenTime, r.fsmState, r.ppm, r.temp, r.hum, r.smokeLatched, r.history];
  }));
  function exposure() {
    return JSON.stringify({state: app.STATE, dom: Object.values(els).map(e => [e.textContent, e.innerHTML]),
      writes, consoleLines, output: outputs});
  }
  return {app, use, send, room, live, tick, time: () => time, outputs, subscriptions, els, writes, exposure};
}
const sample = (id, u, m = {}) => ({device_id: id, uptime_s: u, fsm_state: 'SAFE', mq2_valid: true,
  mq2_ppm: 100, temp: 28, hum: 60, dht_valid: true, alarm_th: 400, safe_th: 300, ...m});

test('3B01: boot has UNKNOWN and N/A, never a made-up sensor or chart sample', () => {
  const h = setup(); h.app.selectRoom(A[0]);
  for (let i = 0; i < 3; i++) {
    const r = h.room(i); assert.equal(r.fsmState, 'UNKNOWN'); assert.deepEqual([r.ppm, r.temp, r.hum], [null, null, null]);
    assert.equal(r.history.labels.length, 0);
  }
  for (const id of ['valSmokePpm', 'valTemp', 'valHum']) assert.match(h.els[id].textContent, /N\/A/);
});

test('3B02: direct subscriptions target only known stations and shared routes at declared QoS', () => {
  const h = setup(); const expected = new Map();
  for (const base of [L, ...D]) for (const suffix of ['telemetry', 'keep_alive', 'event/alarm', 'status',
    'history/sync', 'cmd/fan', 'cmd/buzzer', 'cmd/scheduler']) {
    expected.set(base + '/' + suffix, /^(telemetry|keep_alive)$/.test(suffix) ? 0 : 1);
  }
  expected.set(L + '/lwt', 1); expected.set(L + '/middleware/status', 1);
  const byTopic = new Map();
  for (const r of h.subscriptions) {
    if (typeof r.topic === 'string') byTopic.set(r.topic, r.opts.qos);
    else if (Array.isArray(r.topic)) r.topic.forEach(t => byTopic.set(t, r.opts.qos));
    else Object.entries(r.topic).forEach(([t, o]) => byTopic.set(t, o.qos));
  }
  for (const [topic, qos] of expected) assert.equal(byTopic.get(topic), qos, topic);
  for (const topic of byTopic.keys()) assert.doesNotMatch(topic, /auth|projection|[+#]/i);
});

test('3B03: auth traffic is discarded; nested private fields never enter public sinks', () => {
  const h = setup(); const before = h.exposure();
  const secrets = Object.fromEntries(['secret_token', 'session_key', 'sessionKey', 'TELEGRAM_TOKEN', 'authorization', 'bearer']
    .map((k, i) => [k, 'synthetic-private-marker-' + i]));
  for (const t of [L + '/v2/auth/request', L + '/v2/auth/response/' + A[1], L + '/auth/request']) {
    h.send(t, {device_id: A[1], ...secrets});
    assert.equal(h.exposure(), before);
  }
  h.send(D[1] + '/telemetry', sample(A[1], 3, {...secrets, meta: {...secrets}}));
  h.use('history-flat', {...secrets});
  h.use('fixture-evac-A02', {meta: {...secrets}});
  h.use('ack-fixture-NIGHT-A01', {applied_state: {...messages.get('ack-fixture-NIGHT-A01').payload.applied_state, ...secrets}});
  const actual = h.exposure();
  for (const secret of Object.values(secrets)) assert.ok(!actual.includes(secret), 'private marker exposed');
});

test('3B04: wire fields and history are data, not markup; unknown station is rejected', () => {
  const h = setup(), note = '<station-note>inert</station-note>';
  h.send(D[1] + '/telemetry', sample(note, 1)); assert.equal(h.room(1).status, 'UNKNOWN');
  h.use('fixture-evac-A02', {origin_device_id: note, reason: note}); assert.equal(h.room(1).evacuating, false);
  h.use('SMOKE_ALARM-v2', {msg: note, reason: note});
  h.use('history-flat', {msg: note, reason: note});
  h.app.selectRoom(A[1]);
  assert.ok(!h.writes.some(x => x.includes(note)), 'dynamic strings must not become markup');
  assert.deepEqual(Object.keys(h.app.STATE.rooms).sort(), [...A].sort());
});
test('3B05: scoped identities agree and legacy telemetry fallback never targets A02/A03', () => {
  const h = setup();
  for (const [t, d] of [[D[0], A[1]], [D[1].replace('P303', 'P302'), A[1]],
    [D[0].replace('F03', 'F04'), A[0]], [L, A[2]]]) h.send(t + '/telemetry', sample(d, 3));
  assert.ok(A.every((_, i) => h.room(i).status === 'UNKNOWN'));
  const legacy = sample(A[0], 3); delete legacy.device_id;
  h.send(L + '/telemetry', legacy); assert.equal(h.room(0).ppm, 100);
  assert.equal(h.room(1).ppm, null); assert.equal(h.room(2).ppm, null);
});
test('3B06: genuine zero is displayed, duplicate V1/V2 snapshots do not append chart points', () => {
  const h = setup(); const p = sample(A[0], 8, {mq2_ppm: 0, temp: 0, hum: 0});
  h.send(L + '/telemetry', p); h.send(D[0] + '/telemetry', p); h.app.selectRoom(A[0]);
  assert.deepEqual([h.room(0).ppm, h.room(0).temp, h.room(0).hum], [0, 0, 0]);
  for (const k of ['valSmokePpm', 'valTemp', 'valHum']) assert.match(h.els[k].textContent, /^0(?:[.,]0+)?(?:\s|$)/);
  assert.deepEqual([...h.room(0).history.ppmData], [0]);
  h.app.updateUiFromState(); assert.equal(h.room(0).history.labels.length, 1);
});
test('3B07: invalid samples never become zero; a valid recovery clears an MQ-2 FAULT', () => {
  const h = setup();
  for (const [i, v] of [null, '', 'NaN'].entries()) {
    h.send(D[0] + '/telemetry', sample(A[0], 8 + i, {fsm_state: 'FAULT', mq2_valid: false, mq2_ppm: v,
      dht_valid: false, temp: v, hum: v}));
    assert.deepEqual([h.room(0).ppm, h.room(0).temp, h.room(0).hum], [null, null, null]);
  }
  assert.equal(h.room(0).fsmState, 'FAULT');
  assert.ok(!h.room(0).history.ppmData.some(n => typeof n === 'number'));
  h.use('lwt-shared-A01'); h.use('birth-shared-A01'); h.use('heartbeat-A01');
  assert.equal(h.room(0).fsmState, 'FAULT'); assert.equal(h.room(0).ppm, null);
  h.send(D[0] + '/telemetry', sample(A[0], 14)); assert.equal(h.room(0).fsmState, 'SAFE');
});
test('3B08: ALARM outranks FAULT; OFFLINE blanks numbers, reconnect cannot replay them', () => {
  const h = setup(); h.use('telemetry-A01-v2'); h.use('SMOKE_ALARM-v2');
  h.send(D[0] + '/telemetry', sample(A[0], 23, {fsm_state: 'FAULT', mq2_ppm: null, mq2_valid: false}));
  assert.equal(h.room(0).fsmState, 'ALARM');
  h.use('lwt-shared-A01'); h.app.selectRoom(A[0]);
  assert.deepEqual([h.room(0).ppm, h.room(0).temp, h.room(0).hum], [null, null, null]);
  assert.match(h.els.fsmStatusText.textContent, /OFFLINE/i); assert.match(h.els.fsmStatusText.textContent, /ALARM/i);
  const n = h.room(0).history.labels.length;
  h.use('birth-shared-A01'); h.use('heartbeat-A01');
  assert.equal(h.room(0).fsmState, 'ALARM'); assert.equal(h.room(0).history.labels.length, n);
  assert.equal(h.room(0).ppm, null);
});
test('3B09: missing incident order stays locked across cadence, reauth, LWT and history', () => {
  const h = setup(); const onset = {...messages.get('SMOKE_ALARM-v2').payload};
  for (const key of ['uptime_s', 'boot_id', 'seq', 'event_id']) delete onset[key];
  h.send(D[0] + '/event/alarm', onset);
  for (const sec of [1, 3, 5, 7]) { h.tick(2000); h.send(D[0] + '/telemetry', sample(A[0], sec)); }
  h.use('history-flat'); h.use('lwt-shared-A01'); h.use('birth-shared-A01');
  h.use('auth-ack-locked-night'); h.use('SMOKE_SAFE-v2');
  assert.equal(h.room(0).smokeLatched, true); assert.equal(h.room(0).fsmState, 'ALARM');
});
test('3B10: stale or different-boot recovery cannot clear a known alarm; newer same-boot event can', () => {
  const h = setup(); h.use('SMOKE_ALARM-v2');
  h.use('SMOKE_SAFE-v2', {uptime_s: 20, seq: 10, event_id: A[0] + '-1A2B3C4D-10'});
  h.use('SMOKE_SAFE-v2', {uptime_s: 50, boot_id: 'FFFFFFFF', seq: 90, event_id: A[0] + '-FFFFFFFF-90'});
  assert.equal(h.room(0).fsmState, 'ALARM');
  h.use('SMOKE_SAFE-v2'); assert.equal(h.room(0).fsmState, 'COOLDOWN'); assert.equal(h.room(0).smokeLatched, false);
});
test('3B11: button and send path block unsafe actions; no remote clear or direct simulation publish', () => {
  const h = setup(); h.app.selectRoom(A[0]); h.use('SMOKE_ALARM-v2');
  for (const state of ['ALARM', 'OFFLINE']) {
    if (state === 'OFFLINE') h.use('lwt-shared-A01');
    for (const id of ['btnFanOff', 'btnBuzzerMute']) assert.equal(h.els[id].disabled, true);
    for (const [key, action] of [['cmdFan','OFF'], ['cmdBuzzer','MUTE'], ['cmdBuzzer','RESET'],
      ['cmdBuzzer','EVAC_CLEAR'], ['telemetry','SAFE']]) assert.equal(h.app.sendDownlinkCommand(key, {action}), false);
  }
  assert.equal(h.outputs.length, 0);
  assert.equal(h.room(0).smokeLatched, true);
});
test('3B12: Rule 1 critical and Rule 2 automatic are not Rule 5; real class targets only its peer', () => {
  const h = setup();
  h.use('fixture-rule1-local', {priority: 'CRITICAL'}); h.use('fixture-rule1-fan', {reason: 'RULE_2_LOW_HEAT_SMOKE'});
  h.use('fixture-rule1-local', {priority: 'CRITICAL', cmd_id: 'CMD-ZONE-EVACUATION'});
  assert.equal(h.app.STATE.crossZoneEvacuation.active, false);
  h.use('fixture-evac-A02'); assert.deepEqual(A.map((_, i) => h.room(i).evacuating), [false, true, false]);
  assert.equal(h.app.STATE.crossZoneEvacuation.active, true); assert.equal(h.outputs.length, 0);
});
test('3B13: valid named manual publish is QoS1/nonretain with distinct bounded ASCII IDs', () => {
  const h = setup(); h.app.selectRoom(A[1]); h.send(D[1] + '/telemetry', sample(A[1], 4));
  assert.equal(h.app.sendDownlinkCommand('cmdFan', {action: 'ON'}), true);
  assert.equal(h.room(1).commandStatus, 'pending');
  h.app.sendDownlinkCommand('cmdBuzzer', {action: 'UNMUTE'});
  assert.equal(h.outputs.length, 2); const seen = new Set();
  for (const [i, out] of h.outputs.entries()) {
    assert.equal(out.topic, D[1] + (i === 0 ? '/cmd/fan' : '/cmd/buzzer'));
    const data = JSON.parse(out.wire); assert.equal(data.schema_ver, 2); assert.equal(data.device_id, A[1]);
    assert.equal(data.source_mode, 'manual'); assert.match(data.cmd_id, /^[\x21-\x7e]{1,48}$/);
    assert.equal(out.options.qos, 1); assert.equal(out.options.retain, false); seen.add(data.cmd_id);
    assert.ok(Buffer.byteLength(out.wire) <= 432); assert.ok(Buffer.byteLength(out.topic) <= 72);
  }
  assert.equal(seen.size, 2);
});
test('3B14: exact UTF-8 wire boundary 72/432 is inclusive; wildcard and control topic denied', () => {
  const topic = 't'.repeat(72);
  const body = JSON.stringify({p: 'é'.repeat(212)}); assert.equal(Buffer.byteLength(body), 432);
  assert.equal(Util.validWire(topic, body), true);
  assert.equal(Util.validWire(topic + 't', body), false);
  assert.equal(Util.validWire(topic, body.replace('é', 'éx')), false);
  for (const t of ['t/+', 't/#', 't/\n', 't/\u0000']) assert.equal(Util.validWire(t, body), false);
  const a01 = {deviceId: A[0], kind: 'fan', action: 'ON', topology: null};
  assert.equal(Util.buildManualCommand(a01).topic, L + '/cmd/fan');
  assert.equal(Util.buildManualCommand({...a01, deviceId: A[1]}), null);
  assert.equal(Util.buildManualCommand({...a01, kind: 'buzzer', action: 'RESET'}), null);
});
test('3B15: a publish is desired only; exact ACK is required; auth status is observation only', () => {
  const h = setup(); h.use('fixture-NIGHT-A01');
  assert.equal(h.room(0).desiredSchedule, 'NIGHT'); assert.equal(h.room(0).scheduleStatus, 'pending');
  const base = messages.get('ack-fixture-NIGHT-A01').payload;
  const wrong = [{cmd: 'cmd_fan'}, {cmd_id: base.cmd_id + 'x'}, {device_id: A[1]},
    {applied_state: {...base.applied_state, safe_th: 262}}, {applied_state: {...base.applied_state, schedule: 'DAY'}},
    {applied_state: {...base.applied_state, alarm_th: 400}}];
  for (const part of wrong) {
    h.use('ack-fixture-NIGHT-A01', part); assert.equal(h.room(0).scheduleStatus, 'pending');
    assert.equal(h.room(0).confirmedSchedule, null);
  }
  h.use('auth-ack-locked-night'); h.use('telemetry-locked-night'); assert.equal(h.room(0).observedSchedule, 'NIGHT');
  assert.equal(h.room(0).confirmedSchedule, null); h.tick(29_999); h.use('ack-fixture-NIGHT-A01');
  assert.equal(h.room(0).scheduleStatus, 'applied'); assert.equal(h.room(0).confirmedSchedule, 'NIGHT');
  assert.equal(h.room(0).safeThreshold, 262.5);
});
test('3B16: dual-route A01 scheduler mirror cannot extend deadline; rejected and timeout are distinct', () => {
  const h = setup(); h.use('fixture-NIGHT-A01'); h.tick(22_000);
  h.send(L + '/cmd/scheduler', messages.get('fixture-NIGHT-A01').payload);
  h.tick(8_001); h.app.heartbeatCheck(h.time()); h.use('ack-fixture-NIGHT-A01');
  assert.equal(h.room(0).scheduleStatus, 'unconfirmed'); assert.equal(h.room(0).confirmedSchedule, null);
  h.use('fixture-DAY-A01'); h.use('ack-fixture-DAY-A01', {result: 'REJECTED_BAD_PAYLOAD'});
  assert.equal(h.room(0).scheduleStatus, 'rejected'); assert.equal(h.room(0).confirmedSchedule, null);
});
test('3B17: anonymous shared LWT is not A01; middleware retained topics have independent state', () => {
  const h = setup(), before = h.live();
  h.send(L + '/lwt', {status: 'offline'}); h.use('lwt-per-A02');
  assert.equal(h.live(), before);
  h.use('middleware-birth'); assert.equal(h.app.STATE.middlewareStatus, 'ONLINE');
  h.use('middleware-will'); assert.ok(['CRASHED', 'OFFLINE'].includes(h.app.STATE.middlewareStatus));
  assert.equal(h.live(), before); h.use('lwt-shared-A02');
  assert.deepEqual(A.map((_, i) => h.room(i).status), ['UNKNOWN', 'OFFLINE', 'UNKNOWN']);
});
test('3B18: exact 306-byte flat and envelope/dual-route history dedupe without live side effects', () => {
  const h = setup(), snapshot = h.live(), f = messages.get('history-flat');
  assert.equal(Buffer.byteLength(f.wire_utf8), 306);
  h.use('history-flat'); h.send(D[1] + '/history/sync', f.wire_utf8); h.use('history-batch-1');
  assert.equal(h.app.STATE.historyBuckets[A[1]].length, 1);
  h.use('history-legacy-anonymous'); assert.equal(h.app.STATE.historyBuckets.anonymous.length, 1);
  assert.equal(h.app.STATE.historyBuckets[A[0]]?.length || 0, 0);
  h.send(D[2] + '/history/sync', f.wire_utf8); assert.equal(h.app.STATE.historyBuckets[A[2]]?.length || 0, 0);
  assert.equal(h.live(), snapshot); assert.equal(h.outputs.length, 0);
});
test('3B19: adjacent uint64 integers survive raw JSON, envelope, ID recovery, and 200-row capacity', () => {
  const h = setup(); const snapshot = h.live();
  const base = messages.get('history-flat').payload;
  const sendSeq = (seq, viaEnvelope) => {
    const device = A[1], event_id = device + '-1A2B3C4D-' + seq;
    const template = {...base, seq: '__N__', sync_seq: '__N__', event_id};
    const packet = viaEnvelope ? {device_id: device, records: [template]} : template;
    const wire = JSON.stringify(packet).replaceAll('"__N__"', seq);
    h.send(D[1] + '/history/sync', wire);
  };
  for (let i = 1; i <= 199; i++) sendSeq(String(i), false);
  for (const seq of ['9007199254740992', '9007199254740993', '18446744073709551615']) sendSeq(seq, true);
  const rows = h.app.STATE.historyBuckets[A[1]]; assert.equal(rows.length, 200);
  for (const seq of ['9007199254740992', '9007199254740993', '18446744073709551615']) {
    const row = rows.find(x => x.event_id === A[1] + '-1A2B3C4D-' + seq);
    assert.ok(row, seq); assert.equal(row.seq, seq); assert.equal(row.sync_seq, seq);
  }
  assert.equal(h.live(), snapshot);
});
test('3B20: golden event severity stays an event attribute; SAFE maps to COOLDOWN, FAULT separate', () => {
  const parse = id => {
    const f = messages.get(id); return Util.parsePacket(wireTopic(f), f.wire_utf8 || JSON.stringify(f.payload));
  };
  const alarm = parse('SMOKE_ALARM-v2'), safe = parse('SMOKE_SAFE-v2'), fault = parse('sensor-fault');
  assert.equal(alarm.data.event_type, 'SMOKE_ALARM'); assert.equal(alarm.data.severity, 'CRITICAL');
  assert.equal(alarm.data.priority, undefined); assert.equal(alarm.data.seq, '11');
  assert.equal(safe.data.event_type, 'SMOKE_SAFE'); assert.equal(fault.data.event_type, 'SENSOR_FAULT');
});
test('3B21: already-decoded rounded history recovers uint64 only from a matching canonical event identity', () => {
  const rounded = JSON.parse('9007199254740993'), logical = '9007199254740993';
  const frame = {...messages.get('history-flat').payload, seq: rounded, sync_seq: rounded,
    event_id: A[1] + '-1A2B3C4D-' + logical};
  const ok = Util.parsePacket(D[1] + '/history/sync', frame);
  assert.equal(ok.records[0].seq, logical); assert.equal(ok.records[0].sync_seq, logical);
  const ambiguous = {...frame}; delete ambiguous.event_id;
  assert.equal(Util.parsePacket(D[1] + '/history/sync', ambiguous), null);
  const different = Util.parsePacket(D[1] + '/history/sync', {...frame, event_id: A[1] + '-1A2B3C4D-3'});
  assert.equal(different, null);
});
test('3B22: valid manual fan/buzzer ACK confirms only its own actuator and exact intent', () => {
  const h = setup(); h.app.selectRoom(A[1]); h.send(D[1] + '/telemetry', sample(A[1], 4, {fan: 'OFF', buzzer: 'OFF'}));
  assert.equal(h.app.sendDownlinkCommand('cmdFan', {action: 'ON'}), true);
  const intent = JSON.parse(h.outputs[0].wire);
  const correct = {...messages.get('ack-fixture-manual-fan').payload, cmd_id: intent.cmd_id};
  for (const perturb of [{cmd:'cmd_buzzer'}, {cmd_id: intent.cmd_id + 'x'},
    {applied_state: {...correct.applied_state, fan: 'OFF'}}]) {
    h.send(D[1] + '/status', {...correct, ...perturb}); assert.equal(h.room(1).commandStatus, 'pending');
  }
  h.send(D[1] + '/status', correct); assert.equal(h.room(1).commandStatus, 'applied');
  assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action: 'UNMUTE'}), true);
  const buzzer = JSON.parse(h.outputs[1].wire);
  const ack = {...messages.get('ack-fixture-rule1-local').payload, device_id: A[1], cmd_id: buzzer.cmd_id,
    source_mode: 'manual'};
  h.send(D[1] + '/status', ack); assert.equal(h.room(1).commandStatus, 'applied');
});
test('3B23: static dashboard has no inline handler, remote clear or external script', () => {
  assert.doesNotMatch(docSource, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(docSource, /id="(?:btnSimResetAll|btnClearAllFaults)"/i);
  for (const s of docSource.matchAll(/<script\b[^>]*src="([^"]+)"/gi)) assert.doesNotMatch(s[1], /^(?:\w+:|\/\/)/);
  for (const k of ['desiredSchedule','observedSchedule','confirmedSchedule','middlewareStatus','historyTableBody']) {
    assert.equal(keyset.filter(id => id === k).length, 1);
  }
});
test('3B24: shared A01 event replay, source-mixed boundary and wrong-boot proof cannot authorize release', () => {
  const h = setup();
  h.use('SMOKE_ALARM-v1'); h.use('SMOKE_ALARM-v2');
  const legacy = {device_id:A[0], uptime_s:28, event:'SMOKE_ALERT', ppm:480};
  h.send(L + '/event/alarm', legacy);
  const recovered = {...messages.get('SMOKE_SAFE-v2').payload, uptime_s:28};
  h.send(D[0] + '/event/alarm', recovered); assert.equal(h.room(0).fsmState, 'ALARM');
  h.send(L + '/event/alarm', {device_id:A[0], uptime_s:29, event:'SMOKE_SAFE', ppm:100});
  assert.equal(h.room(0).fsmState, 'COOLDOWN');
});
test('3B25: a private value repeated in an otherwise-public field is not published to sinks', () => {
  const h = setup(), canary = 'test-private-example';
  const f = {...messages.get('history-flat').payload, event_id: canary, nested: {sessionKey: canary}};
  h.send(D[1] + '/history/sync', f); assert.ok(!h.exposure().includes(canary));
  h.use('fixture-rule1-local', {cmd_id: canary, nested: {authorization: canary}});
  assert.ok(!h.exposure().includes(canary));
});

/* 3BB: regression tests replaying the Phase 3B.2 audit findings. */
const payload3bb = name => messages.get(name).payload;
function send3bb(h, station, suffix, payload) {
  return h.app.handleMqttMessage(D[station] + '/' + suffix, JSON.stringify(payload), h.time());
}
function evac3bb(h, origin, target, cmdId) {
  const p = {...payload3bb('fixture-evac-A02'), device_id:A[target], cmd_id:cmdId,
    origin_device_id:origin === null ? undefined : A[origin]};
  return send3bb(h,target,'cmd/buzzer',p);
}
function buzzerAck3bb(station, cmdId, state = {}) {
  const base = payload3bb('ack-fixture-rule1-local');
  return {...base, device_id:A[station], cmd_id:cmdId, detail:'EVAC_ACTIVE',
    applied_state:{...base.applied_state, buzzer:'ON', evac_active:true, ...state}};
}
function smoke3bb(h, i, kind, changes = {}) {
  const f = payload3bb(kind === 'alarm' ? 'SMOKE_ALARM-v2' : 'SMOKE_SAFE-v2');
  const p = {...f, device_id:A[i], ...changes};
  p.event_id = [p.device_id, p.boot_id, p.seq].join('-');
  return send3bb(h,i,'event/alarm',p);
}
const advance3bb = (h, ms) => { h.tick(ms); h.app.heartbeatCheck(h.time()); };

for (const [label, ackId] of [['V2', 'ack-fixture-rule1-fan'], ['V1', 'ack-fixture-rule1-fan-v1']]) {
  test('3BB01-'+label+': exact auto fan ACK completes the observed intent through its own route', () => {
    const h = setup(); h.use('telemetry-A01-v2'); h.use('fixture-rule1-fan');
    assert.equal(h.room(0).commandStatus, 'pending'); h.use(ackId);
    assert.equal(h.room(0).commandStatus,'applied'); assert.equal(h.room(0).fanMode,'AUTO');
    advance3bb(h,30_001); assert.equal(h.room(0).commandStatus,'applied');
  });
}
test('3BB02: an AUTO assist may keep a prior MANUAL override; matching result never changes ownership', () => {
  const h=setup(), base=payload3bb('ack-fixture-rule1-fan');
  h.send(D[0]+'/telemetry',sample(A[0],7,{fan:'ON', mode:'MANUAL'}));
  h.use('fixture-rule1-fan',{reason:'RULE_2_LOW_HEAT_SMOKE'});
  h.use('ack-fixture-rule1-fan',{mode:'MANUAL',applied_state:{...base.applied_state,mode:'MANUAL'}});
  assert.equal(h.room(0).commandStatus,'applied'); assert.equal(h.room(0).fanMode,'MANUAL');
  assert.equal(h.room(0).fanState,true);
});
for (const action of ['ON','OFF']) {
  test('3BB03-'+action+': manual fan requires matching detail, fan and MANUAL mode', () => {
    const h=setup(), r=h.room(1); h.app.selectRoom(A[1]); h.send(D[1]+'/telemetry',sample(A[1],5));
    assert.equal(h.app.sendDownlinkCommand('cmdFan',{action}),true);
    const cmd_id=JSON.parse(h.outputs.at(-1).wire).cmd_id;
    const base=payload3bb('ack-fixture-manual-fan'), ack={...base,cmd_id,fan:action,detail:'FAN_'+action,
      applied_state:{...base.applied_state,fan:action,mode:'MANUAL'}};
    for (const p of [{...ack,applied_state:{...ack.applied_state,mode:'AUTO'}},
      {...ack,detail:action==='ON'?'FAN_OFF':'FAN_ON'}]) {
      assert.equal(send3bb(h,1,'status',p),false); assert.equal(r.commandStatus,'pending');
    }
    assert.equal(send3bb(h,1,'status',ack),true); assert.equal(r.commandStatus,'applied');
  });
}
test('3BB04: wrong AUTO fan proof stays pending; rejection and exact 30s timeout stay distinct', () => {
  const h=setup(), base=payload3bb('ack-fixture-rule1-fan'), r=h.room(0); h.use('fixture-rule1-fan');
  for (const change of [{cmd:'cmd_buzzer'},{cmd_id:'other'},{device_id:A[1]},{detail:'FAN_OFF'},
    {applied_state:{...base.applied_state,fan:'OFF'}},{applied_state:{...base.applied_state,mode:'unknown'}}]) {
    assert.equal(send3bb(h,0,'status',{...base,...change}),false); assert.equal(r.commandStatus,'pending');
  }
  h.use('ack-fixture-rule1-fan',{result:'REJECTED_SAFETY_LOCK'}); assert.equal(r.commandStatus,'rejected');
  h.use('fixture-rule1-fan',{cmd_id:'deadline'}); advance3bb(h,30_000);
  assert.equal(send3bb(h,0,'status',{...base,cmd_id:'deadline'}),false);
  assert.deepEqual([r.commandStatus,r.lastResult],['unconfirmed','timeout']);
});
test('3BB05: Rule 5 ACK is separate from the observed request; OFFLINE invalidates confirmation', () => {
  const h=setup(), r=h.room(1); h.app.selectRoom(A[1]); h.use('heartbeat-A02'); h.use('fixture-evac-A02');
  assert.deepEqual([r.commandStatus,r.evacuating,r.evacConfirmed],['pending',true,null]);
  const ack=buzzerAck3bb(1,'fixture-evac-A02'); assert.equal(send3bb(h,1,'status',ack),true);
  assert.deepEqual([r.commandStatus,r.evacuating,r.evacConfirmed],['applied',true,true]);
  assert.match(h.els.bannerDesc.textContent+' '+h.els.corridorSirenStatus.textContent,/ACK/i);
  advance3bb(h,30_001); assert.equal(r.commandStatus,'applied');
  h.use('lwt-shared-A02'); assert.equal(r.evacConfirmed,null); assert.equal(r.evacuating,true);
});
test('3BB06: EVAC requires its own ID, EVAC_ACTIVE detail, active flag and post-recompute buzzer', () => {
  const h=setup(), r=h.room(1), ack=buzzerAck3bb(1,'fixture-evac-A02'); h.use('fixture-evac-A02');
  for (const change of [{cmd_id:'other'},{detail:'UNMUTED'},{applied_state:{...ack.applied_state,evac_active:false}},
    {applied_state:{...ack.applied_state,buzzer:'OFF'}}]) {
    assert.equal(send3bb(h,1,'status',{...ack,...change}),false);
    assert.deepEqual([r.commandStatus,r.evacConfirmed],['pending',null]);
  }
  assert.equal(send3bb(h,1,'status',{...ack,result:'REJECTED_BAD_PAYLOAD'}),true);
  assert.deepEqual([r.commandStatus,r.evacConfirmed],['rejected',null]);
  assert.equal(evac3bb(h,0,1,'evac-late'),true); advance3bb(h,30_000);
  assert.equal(send3bb(h,1,'status',buzzerAck3bb(1,'evac-late')),false);
  assert.deepEqual([r.commandStatus,r.lastResult,r.evacConfirmed],['unconfirmed','timeout',null]);
});
test('3BB07: concurrent EVAC ACK settles only its own ID and leaves newer intent pending', () => {
  const h=setup(), r=h.room(2); h.use('heartbeat-A03');
  assert.equal(evac3bb(h,0,2,'origin-a'),true); assert.equal(evac3bb(h,1,2,'origin-b'),true);
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'origin-a')),true);
  assert.deepEqual([r.commandStatus,r.evacConfirmed],['pending',true]);
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'origin-a')),false);
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'origin-b')),true);
  assert.equal(r.commandStatus,'applied');
});
test('3BB08: 32 pending actuators per target keep newer entries and expire each at its own deadline', () => {
  const h=setup();
  for (let i=0; i<33; i++) { assert.equal(evac3bb(h,i%2,2,'queue-'+i),true); h.tick(100); }
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'queue-0')),false);
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'queue-1')),true);
  advance3bb(h,27_500); // oldest remaining records expired but the newest still has time.
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'queue-2')),false);
  assert.equal(send3bb(h,2,'status',buzzerAck3bb(2,'queue-32')),true);
  assert.equal(h.room(2).commandStatus,'applied');
});
for (const arrival of [[0,1],[1,0]]) for (const first of [0,1]) {
  test('3BB09-'+arrival.join('')+'-'+first+': source-specific recovery keeps the other Rule 5 origin', () => {
    const h=setup(), r=h.room(2), x=()=>h.app.STATE.crossZoneEvacuation;
    for (const i of arrival) {
      assert.equal(smoke3bb(h,i,'alarm'),true);
      assert.equal(proven3bd(h,i,2,'origin-'+i,'1A2B3C4D',11,22),true); assert.equal(proven3bd(h,i,2,'origin-'+i,'1A2B3C4D',11,22),false);
    }
    assert.deepEqual([...r.evacOrigins],[A[0],A[1]]); assert.deepEqual([...x().sourceDeviceIds],[A[0],A[1]]);
    assert.deepEqual([r.evacuating,r.evacConfirmed,x().active,x().sourceDeviceId],[true,null,true,null]);
    assert.equal(smoke3bb(h,first,'safe'),true); const other=1-first;
    for (const corrupt of [{seq:10,uptime_s:20},{boot_id:'FFFFFFFF',seq:90,uptime_s:80}]) {
      assert.equal(smoke3bb(h,other,'safe',corrupt),false);
      assert.deepEqual([...r.evacOrigins],[A[other]]); assert.deepEqual([...x().sourceDeviceIds],[A[other]]);
      assert.deepEqual([r.evacuating,x().active,x().sourceDeviceId],[true,true,A[other]]);
      assert.match(h.els.corridorSirenStatus.textContent,/RULE 5/i);
    }
    assert.equal(smoke3bb(h,other,'safe'),true);
    assert.deepEqual([...r.evacOrigins],[]); assert.deepEqual([...x().sourceDeviceIds],[]);
    assert.deepEqual([r.evacuating,x().active,x().sourceDeviceId],[false,false,null]);
  });
}
test('3BB10: an unidentified observed origin is never cleared by a known station or exposed as an ID', () => {
  const h=setup(), r=h.room(2), x=()=>h.app.STATE.crossZoneEvacuation;
  assert.equal(smoke3bb(h,0,'alarm'),true); assert.equal(evac3bb(h,null,2,'unknown-origin'),true);
  assert.equal(proven3bd(h,0,2,'known-origin','1A2B3C4D',11,22),true); assert.equal(smoke3bb(h,0,'safe'),true);
  assert.deepEqual([r.evacuating,x().active,x().sourceDeviceId],[true,true,null]); assert.deepEqual([...r.evacOrigins],[]);
  assert.deepEqual([...x().sourceDeviceIds],[]); assert.ok(!h.exposure().includes('UNKNOWN_ORIGIN'));
});
test('3BB11: malformed AUTH_PASS cannot set or replace a schedule, valid observation never confirms intent', () => {
  const h=setup(), r=h.room(0), base=payload3bb('auth-ack-locked-night');
  const observed=()=>[r.observedSchedule,r.alarmThreshold,r.safeThreshold,r.confirmedSchedule];
  const checkBad=expected=>{
    const missing={...base.applied_state}; delete missing.schedule;
    for (const state of [missing,{...missing,schedule:'DAY'},{...missing,schedule:'UNKNOWN'},
      {...base.applied_state,safe_th:250}]) {
      h.use('auth-ack-locked-night',{applied_state:state}); assert.deepEqual(observed(),expected);
    }
  };
  checkBad([null,null,null,null]); h.use('auth-ack-locked-night'); checkBad(['NIGHT',350,262.5,null]);
  h.use('auth-ack-locked-night',{applied_state:{...base.applied_state,schedule:'DAY',alarm_th:380.4,safe_th:285.3}});
  assert.deepEqual(observed(),['DAY',380.4,285.3,null]);
});
test('3BB12: non-AUTH system messages cannot supply a schedule; a scheduler ACK needs its exact profile', () => {
  const base=payload3bb('auth-ack-locked-night'), valid=base.applied_state;
  for (const d of [{...base,result:'REJECTED_BAD_PAYLOAD'},{...base,detail:'ONLINE_READY'},
    {...base,cmd:'cmd_scheduler',result:'REJECTED_SAFETY_LOCK'},
    {...base,cmd:'cmd_scheduler',applied_state:{...valid,schedule:'DAY',alarm_th:380,safe_th:285}}]) {
    assert.equal(Util.observedSchedule(d),null);
  }
  assert.equal(Util.observedSchedule({alarm_th:380,safe_th:285}),'DAY');
  assert.equal(Util.observedSchedule({alarm_th:380,safe_th:285,schedule:'NIGHT'}),null);
  assert.equal(Util.observedSchedule(payload3bb('ack-fixture-NIGHT-A01')),'NIGHT');
});

test('3BB13: a local UNMUTE may report an existing evacuation without opening a new Rule 5 request', () => {
  const h=setup(), f=payload3bb('ack-fixture-rule1-local');
  h.send(D[0]+'/telemetry',sample(A[0],12)); h.use('fixture-rule1-local');
  const snapshot={...f.applied_state,evac_active:true,buzzer:'ON'};
  assert.equal(send3bb(h,0,'status',{...f,applied_state:{...snapshot,buzzer:'OFF'}}),false);
  assert.equal(h.room(0).commandStatus,'pending');
  assert.equal(send3bb(h,0,'status',{...f,applied_state:snapshot}),true);
  assert.deepEqual([h.room(0).commandStatus,h.room(0).evacConfirmed,h.room(0).evacuating],['applied',true,false]);
  assert.equal(h.app.STATE.crossZoneEvacuation.active,false);
});

test('3BB14: delayed older ACK settles its own fan intent but cannot roll back newer actuator proof', () => {
  const h=setup(), r=h.room(0); h.send(D[0]+'/telemetry',sample(A[0],6));
  const base=payload3bb('ack-fixture-rule1-fan');
  h.use('fixture-rule1-fan'); h.app.selectRoom(A[0]);
  assert.equal(h.app.sendDownlinkCommand('cmdFan',{action:'OFF'}),true);
  const manual=JSON.parse(h.outputs.at(-1).wire);
  const off={...payload3bb('ack-fixture-manual-fan'),cmd_id:manual.cmd_id,device_id:A[0],detail:'FAN_OFF',fan:'OFF',
    applied_state:{fan:'OFF',mode:'MANUAL',buzzer:'OFF',fsm_state:'SAFE'}};
  assert.equal(send3bb(h,0,'status',off),true); assert.deepEqual([r.fanState,r.fanMode],[false,'MANUAL']);
  assert.equal(send3bb(h,0,'status',base),true); assert.deepEqual([r.fanState,r.fanMode],[false,'MANUAL']);
  assert.equal(send3bb(h,0,'status',base),false);
});
test('3BB15: superseded scheduler is ignored but the current scheduler survives actuator FIFO pressure', () => {
  const h=setup(), r=h.room(0); h.use('fixture-DAY-A01'); h.use('fixture-NIGHT-A01');
  for (let i=0;i<33;i++) h.use('fixture-rule1-fan',{cmd_id:'fan-'+i});
  assert.equal(send3bb(h,0,'status',payload3bb('ack-fixture-DAY-A01')),false);
  assert.deepEqual([r.scheduleStatus,r.confirmedSchedule],['pending',null]);
  assert.equal(send3bb(h,0,'status',payload3bb('ack-fixture-NIGHT-A01')),true);
  assert.deepEqual([r.scheduleStatus,r.confirmedSchedule,r.commandStatus],['applied','NIGHT','pending']);
});

/* Phase 3BC: separate an observed evacuation request, an exact command receipt,
 * and fresh device evidence. All arrival times use the controlled clock in setup(). */
function target3bc(h) {
  h.app.selectRoom(A[2]);
  assert.equal(send3bb(h, 2, 'telemetry', sample(A[2], 2)), true);
  return h.room(2);
}
function requests3bc(h, ids) {
  const target = h.room(2), x = h.app.STATE.crossZoneEvacuation;
  assert.ok(Array.isArray(target.evacOrigins));
  assert.deepEqual([...target.evacOrigins], ids);
  assert.deepEqual([...x.sourceDeviceIds], ids);
  const active = ids.length > 0;
  assert.deepEqual([target.evacuating, x.active], [active, active]);
  assert.deepEqual([...x.targets], active ? ['P304'] : []);
  assert.equal(h.els.zoneCorridor.className.includes('evacuation-active'), active);
  assert.equal(h.els.mapSirenMarker.className.includes('siren-active'), active);
  for (const id of ['btnFanOff', 'btnBuzzerMute']) assert.equal(h.els[id].disabled, active);
}
function event3bc(h, i, event, uptime, seq) {
  return smoke3bb(h, i, event, {uptime_s: uptime, seq});
}
for (const route of ['legacy', 'tagged']) {
  test('3BC01-' + route + ': mid-incident SAFE cannot clear a request whose source onset was never seen', () => {
    const h = setup(); target3bc(h);
    assert.equal(h.room(0).status, 'UNKNOWN');
    assert.equal(evac3bb(h, 0, 2, 'mid-incident'), true);
    requests3bc(h, [A[0]]);
    h.tick(100);
    if (route === 'legacy') {
      assert.equal(h.app.handleMqttMessage(L + '/event/alarm',
        JSON.stringify({event:'SMOKE_SAFE', uptime_s:24}), h.time()), true);
    } else {
      assert.equal(event3bc(h, 0, 'safe', 24, 12), true);
    }
    assert.equal(h.room(0).fsmState, 'COOLDOWN', 'reader accepted the old recovery');
    requests3bc(h, [A[0]]);
    assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action:'MUTE'}), false);
    assert.equal(h.outputs.length, 0);
  });
}
test('3BC02: an apparently newer SAFE from a closed incident cannot clear a later unbound request', () => {
  const h = setup(); target3bc(h);
  assert.equal(event3bc(h, 0, 'alarm', 10, 1), true);
  assert.equal(event3bc(h, 0, 'safe', 12, 2), true);
  assert.equal(h.room(0).smokeLatched, false);
  // The tab missed the second onset at source uptime 40.
  assert.equal(evac3bb(h, 0, 2, 'missed-onset-40'), true);
  assert.equal(event3bc(h, 0, 'safe', 15, 3), true);
  requests3bc(h, [A[0]]);
});
for (const order of [[0,1], [1,0]]) {
  test('3BC03-' + order.join('') + ': proven recovery removes only its bound source', () => {
    const h = setup(); target3bc(h);
    assert.equal(event3bc(h, 1, 'alarm', 40, 15), true);
    for (const i of order) assert.equal(i === 1 ? proven3bd(h, i, 2, 'mixed-' + i, '1A2B3C4D', 15, 40) :
      evac3bb(h, i, 2, 'mixed-' + i), true);
    requests3bc(h, [A[0], A[1]]);
    assert.equal(event3bc(h, 1, 'safe', 41, 16), true);
    requests3bc(h, [A[0]]);
    assert.equal(event3bc(h, 0, 'safe', 15, 3), true);
    requests3bc(h, [A[0]]);
  });
}
test('3BC04: two complete, independently witnessed incidents each retire only after real recovery', () => {
  const h = setup(); target3bc(h);
  for (const [u, s] of [[40,15], [90,19]]) {
    assert.equal(event3bc(h, 0, 'alarm', u, s), true);
    assert.equal(proven3bd(h, 0, 2, 'witnessed-' + s, '1A2B3C4D', s, u), true);
    requests3bc(h, [A[0]]);
    assert.equal(event3bc(h, 0, 'safe', u + 1, s + 1), true);
    assert.equal(h.room(0).smokeLatched, false);
    requests3bc(h, []);
  }
});
test('3BC05: a late onset and another EVAC cannot retrospectively bind an unproven source', () => {
  const h = setup(); target3bc(h);
  assert.equal(evac3bb(h, 0, 2, 'first-unbound'), true);
  assert.equal(event3bc(h, 0, 'alarm', 40, 15), true);
  assert.equal(proven3bd(h, 0, 2, 'second-observed', '1A2B3C4D', 15, 40), true);
  assert.equal(event3bc(h, 0, 'safe', 41, 16), true);
  assert.equal(h.room(0).smokeLatched, false);
  requests3bc(h, [A[0]]);
});
test('3BC06: telemetry recovery clears the source latch, not an EVAC missing wire provenance', () => {
  const h = setup(); target3bc(h);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 40, {fsm_state:'ALARM', mq2_ppm:610})), true);
  assert.equal(evac3bb(h, 0, 2, 'telemetry-incident'), true);
  requests3bc(h, [A[0]]);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 41)), true);
  assert.equal(h.room(0).smokeLatched, false);
  requests3bc(h, [A[0]]);
});

function open3bc(h, fields = {}) {
  const data = sample(A[0], 3, {fan:'OFF', mode:'AUTO', buzzer:'OFF', ...fields});
  assert.equal(send3bb(h, 0, 'telemetry', data), true); h.tick(1);
  return h.room(0);
}
function issue3bc(h, kind, action, cmdId) {
  const p = {device_id:A[0], cmd_id:cmdId, source_mode:'manual', action};
  if (action === 'EVAC') Object.assign(p, {cmd_class:'CMD-ZONE-EVACUATION', origin_device_id:A[1], source_mode:'auto'});
  return send3bb(h, 0, 'cmd/' + kind, p);
}
function receipt3bc(h, kind, action, cmdId) {
  const fan = kind === 'fan';
  const detail = fan ? 'FAN_' + action : {EVAC:'EVAC_ACTIVE', UNMUTE:'UNMUTED', TEST:'TEST_500MS'}[action];
  const applied_state = fan ? {fan:action, mode:'MANUAL'} : {buzzer:'ON', evac_active:action === 'EVAC'};
  return send3bb(h, 0, 'status', {device_id:A[0], cmd_id:cmdId, cmd:'cmd_' + kind, result:'ACCEPTED', detail, applied_state});
}
for (const action of ['UNMUTE', 'EVAC', 'TEST']) {
  test('3BC07-' + action + ': exact delayed ACK settles without repainting a later live buzzer OFF', () => {
    const h = setup(), r = open3bc(h);
    assert.equal(issue3bc(h, 'buzzer', action, 'late-buzz'), true);
    h.tick(2000);
    assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 5, {buzzer:'OFF'})), true);
    const confirmed = r.evacConfirmed, lastSeen = r.lastSeenTime;
    h.tick(2000); assert.equal(receipt3bc(h, 'buzzer', action, 'late-buzz'), true);
    assert.deepEqual([r.commandStatus, r.health.actuator, r.buzzerActive, r.evacConfirmed, r.lastSeenTime],
      ['applied', 'ACK', false, confirmed, lastSeen]);
    assert.equal(h.els.badgeBuzzerState.textContent, 'OFF');
    assert.equal(r.evacuating, action === 'EVAC');
    assert.equal(receipt3bc(h, 'buzzer', action, 'late-buzz'), false);
  });
}
test('3BC08: late manual FAN_ON receipt cannot replace later OFF/AUTO telemetry', () => {
  const h = setup(), r = open3bc(h);
  assert.equal(issue3bc(h, 'fan', 'ON', 'late-fan'), true);
  h.tick(2000);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 5, {fan:'OFF', mode:'AUTO'})), true);
  const seen = r.lastSeenTime;
  h.tick(2000); assert.equal(receipt3bc(h, 'fan', 'ON', 'late-fan'), true);
  assert.deepEqual([r.commandStatus, r.health.actuator, r.fanState, r.fanMode, r.lastSeenTime],
    ['applied', 'ACK', false, 'AUTO', seen]);
  assert.equal(h.els.badgeFanState.textContent, 'OFF');
});
for (const gap of [500, 0]) {
  test('3BC09-' + gap + ': older pending FAN_ON never rolls back settled newer FAN_OFF', () => {
    const h = setup(), r = open3bc(h, {fan:'ON'});
    assert.equal(issue3bc(h, 'fan', 'ON', 'earlier'), true);
    h.tick(gap); assert.equal(issue3bc(h, 'fan', 'OFF', 'later'), true);
    h.tick(200); assert.equal(receipt3bc(h, 'fan', 'OFF', 'later'), true);
    assert.deepEqual([r.fanState, r.fanMode, r.commandStatus], [false, 'MANUAL', 'applied']);
    h.tick(200); assert.equal(receipt3bc(h, 'fan', 'ON', 'earlier'), true);
    assert.deepEqual([r.fanState, r.fanMode, r.commandStatus], [false, 'MANUAL', 'applied']);
  });
}
test('3BC10: NIGHT ACK confirms the desired command but preserves newer DAY observation and thresholds', () => {
  const h = setup(), r = open3bc(h);
  h.use('fixture-NIGHT-A01');
  h.tick(2000); assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 5)), true);
  h.tick(2000); h.use('ack-fixture-NIGHT-A01');
  assert.deepEqual([r.desiredSchedule, r.confirmedSchedule, r.scheduleStatus, r.commandStatus],
    ['NIGHT', 'NIGHT', 'applied', 'applied']);
  assert.deepEqual([r.observedSchedule, r.alarmThreshold, r.safeThreshold], ['DAY', 400, 300]);
});
for (const [kind, action] of [['fan','ON'], ['buzzer','UNMUTE'], ['buzzer','EVAC'], ['buzzer','TEST']]) {
  test('3BC11-' + action + ': timely exact ACK with no newer evidence may update its own live lane', () => {
    const h = setup(), r = open3bc(h);
    assert.equal(issue3bc(h, kind, action, 'fresh-ack'), true);
    h.tick(100); assert.equal(receipt3bc(h, kind, action, 'fresh-ack'), true);
    assert.equal(r.commandStatus, 'applied');
    if (kind === 'fan') assert.deepEqual([r.fanState, r.fanMode, r.buzzerActive], [true, 'MANUAL', false]);
    else {
      assert.equal(r.buzzerActive, true); assert.equal(r.fanState, false);
      if (action === 'EVAC') assert.deepEqual([r.evacuating, r.evacConfirmed], [true, true]);
    }
  });
}
for (const delay of [499, 500, 2400]) {
  test('3BC12-' + delay + ': TEST snapshot may show an active pulse only before its 500ms deadline', () => {
    const h = setup(), r = open3bc(h);
    assert.equal(issue3bc(h, 'buzzer', 'TEST', 'pulse'), true);
    h.tick(delay); assert.equal(receipt3bc(h, 'buzzer', 'TEST', 'pulse'), true);
    assert.deepEqual([r.commandStatus, r.buzzerActive], ['applied', delay < 500]);
  });
}
for (const kind of ['fan', 'buzzer', 'scheduler']) {
  test('3BC13-' + kind + ': a later sample with only an unrelated lane does not stale the exact ACK', () => {
    const h = setup(), r = open3bc(h), action = kind === 'fan' ? 'ON' : 'UNMUTE';
    if (kind === 'scheduler') h.use('fixture-NIGHT-A01');
    else assert.equal(issue3bc(h, kind, action, 'per-lane'), true);
    h.tick(50);
    const partial = {device_id:A[0], uptime_s:4, fsm_state:'SAFE', mq2_ppm:100,
      ...(kind === 'buzzer' ? {fan:'OFF'} : {buzzer:'OFF'})};
    assert.equal(send3bb(h, 0, 'telemetry', partial), true);
    h.tick(50);
    if (kind === 'scheduler') {
      h.use('ack-fixture-NIGHT-A01');
      assert.deepEqual([r.confirmedSchedule, r.observedSchedule, r.alarmThreshold, r.safeThreshold], ['NIGHT','NIGHT',350,262.5]);
    } else {
      assert.equal(receipt3bc(h, kind, action, 'per-lane'), true);
      assert.equal(kind === 'fan' ? r.fanState : r.buzzerActive, true);
    }
    assert.equal(r.commandStatus, 'applied');
  });
}
for (const kind of ['fan', 'buzzer', 'scheduler']) {
  test('3BC14-' + kind + ': equal reception and issue timestamps do not authorize a live overwrite', () => {
    const h = setup(); const r = h.room(0);
    assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 4, {fan:'OFF', mode:'AUTO', buzzer:'OFF'})), true);
    if (kind === 'scheduler') {
      h.use('fixture-NIGHT-A01'); h.tick(1); h.use('ack-fixture-NIGHT-A01');
      assert.deepEqual([r.scheduleStatus, r.confirmedSchedule, r.observedSchedule], ['applied','NIGHT','DAY']);
    } else {
      const action = kind === 'fan' ? 'ON' : 'EVAC';
      assert.equal(issue3bc(h, kind, action, 'same-ms'), true);
      h.tick(1); assert.equal(receipt3bc(h, kind, action, 'same-ms'), true);
      assert.deepEqual([r.fanState, r.fanMode, r.buzzerActive, r.evacConfirmed], [false, 'AUTO', false, null]);
    }
    assert.equal(r.commandStatus, 'applied');
  });
}
for (const presence of ['UNKNOWN', 'OFFLINE', 'reconnected']) {
  test('3BC15-' + presence + ': a command receipt is not proof of presence or current actuator output', () => {
    const h = setup(), r = h.room(0);
    if (presence !== 'UNKNOWN') open3bc(h);
    assert.equal(issue3bc(h, 'buzzer', 'EVAC', 'no-live-proof'), true);
    if (presence !== 'UNKNOWN') {
      h.use('lwt-shared-A01');
      if (presence === 'reconnected') h.use('birth-shared-A01');
    }
    const before = [r.status, r.buzzerActive, r.evacConfirmed, r.lastSeenTime];
    h.tick(100); assert.equal(receipt3bc(h, 'buzzer', 'EVAC', 'no-live-proof'), true);
    assert.equal(r.commandStatus, 'applied');
    assert.deepEqual([r.status, r.buzzerActive, r.evacConfirmed, r.lastSeenTime], before);
    assert.equal(r.evacuating, true);
  });
}
test('3BC16: public projections expose only origin IDs, never provenance records or freshness clocks', () => {
  const h = setup(); target3bc(h); open3bc(h);
  assert.equal(evac3bb(h, 0, 2, 'private-map'), true);
  assert.equal(event3bc(h, 1, 'alarm', 40, 15), true);
  assert.equal(evac3bb(h, 1, 2, 'bound-map'), true);
  assert.equal(issue3bc(h, 'fan', 'ON', 'private-clock'), true);
  assert.equal(receipt3bc(h, 'fan', 'ON', 'private-clock'), true);
  for (const room of Object.values(h.app.STATE.rooms)) {
    assert.ok(Array.isArray(room.evacOrigins)); assert.ok(room.evacOrigins.every(x => A.includes(x)));
  }
  assert.doesNotMatch(h.exposure(), /"(?:incidentGen|bound|observedAt|last(?:Fan|Buzzer|Schedule)?TelemetryAt|lastAppliedIssuedAt|UNKNOWN_ORIGIN)"/);
});

test('3BC17: the unchanged 3BB audit fixtures leave the A02 corridor request active', () => {
  const h = setup();
  assert.equal(h.room(0).smokeLatched, false);
  h.use('fixture-evac-A02');
  assert.deepEqual([h.room(1).evacuating, h.app.STATE.crossZoneEvacuation.active, h.room(1).evacConfirmed],
    [true, true, null]);
  h.use('SMOKE_SAFE-v2');
  assert.equal(h.room(0).fsmState, 'COOLDOWN');
  assert.deepEqual([h.room(1).evacuating, h.app.STATE.crossZoneEvacuation.active, h.room(1).evacConfirmed],
    [true, true, null]);
  assert.deepEqual([...h.room(1).evacOrigins], [A[0]]);
});
for (const [kind, action, evidence] of [['fan', 'ON', {mode:'AUTO'}], ['buzzer', 'EVAC', {buzzer_muted:false}]]) {
  test('3BC18-' + kind + ': a newer second field on an actuator lane also excludes an older snapshot', () => {
    const h = setup(), r = open3bc(h);
    assert.equal(issue3bc(h, kind, action, 'partial-fresh'), true); h.tick(2000);
    assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 5, evidence)), true);
    const before = [r.fanState, r.fanMode, r.buzzerActive, r.buzzerMuted, r.evacConfirmed];
    h.tick(2000); assert.equal(receipt3bc(h, kind, action, 'partial-fresh'), true);
    assert.equal(r.commandStatus, 'applied');
    assert.deepEqual([r.fanState, r.fanMode, r.buzzerActive, r.buzzerMuted, r.evacConfirmed], before);
  });
}

/* Phase 3BD: a local smoke latch is not evidence about which incident caused
 * a Rule 5 request. Each case uses the real reader, fake clock and transport. */
function proven3bd(h, source, target, id, boot, seq, u) {
  return send3bb(h, target, 'cmd/buzzer', {...payload3bb('fixture-evac-A02'), device_id:A[target],
    cmd_id:id, origin_device_id:A[source], origin_boot_id:boot, origin_seq:String(seq), origin_uptime_s:u});
}
function target3bd(h) {
  h.app.selectRoom(A[1]);
  assert.equal(send3bb(h, 1, 'telemetry', sample(A[1], 2)), true);
}
function check3bd(h, active) {
  const r = h.room(1), x = h.app.STATE.crossZoneEvacuation;
  assert.deepEqual([r.evacuating, x.active], [active, active]);
  assert.deepEqual([...r.evacOrigins], active ? [A[0]] : []);
  assert.deepEqual([...x.targets], active ? ['P303'] : []);
  assert.equal(h.els.zoneCorridor.className.includes('evacuation-active'), active);
  assert.equal(h.els.btnBuzzerMute.disabled, active);
  assert.equal(h.els.btnFanOff.disabled, active);
  if (active) {
    assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action:'MUTE'}), false);
    assert.equal(h.app.sendDownlinkCommand('cmdFan', {action:'OFF'}), false);
  }
  assert.equal(h.outputs.length, 0);
  assert.doesNotMatch(h.exposure(), /"(?:unproven|proven|origin_boot_id|origin_seq|origin_uptime_s|scheduleLockedByLive|lastScheduleObservedAt)"/);
}
function safe3bd(h, boot, seq, u) {
  return smoke3bb(h, 0, 'safe', {boot_id:boot, seq:String(seq), uptime_s:u});
}
test('3BD01: exact 3BC audit fixtures leave A02 interlocked after the old A01 recovery', () => {
  const h = setup(); target3bd(h);
  h.use('SMOKE_ALARM-v2'); assert.equal(h.room(0).smokeLatched, true);
  h.use('fixture-evac-A02'); check3bd(h, true);
  h.use('SMOKE_SAFE-v2');
  assert.deepEqual([h.room(0).fsmState, h.room(0).smokeLatched], ['COOLDOWN', false]);
  check3bd(h, true);
  assert.equal(event3bc(h, 0, 'alarm', 46, 15), true);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 47)), true);
  assert.equal(safe3bd(h, '1A2B3C4D', 16, 48), true);
  check3bd(h, true);
});
for (const [boot, seq, u, endU] of [['1A2B3C4D',15,46,47], ['NEWBOOT2',1,10,12]]) {
  test('3BD02-' + boot + ': only a later SAFE from the requested boot retires the request', () => {
    const h = setup(); target3bd(h);
    h.use('SMOKE_ALARM-v2');
    assert.equal(proven3bd(h, 0, 1, 'missed-trigger', boot, seq, u), true);
    h.use('SMOKE_SAFE-v2');
    assert.equal(h.room(0).fsmState, 'COOLDOWN'); check3bd(h, true);
    // Give the rebooted station enough real receipt time to reach uptime 12.
    h.tick(boot === 'NEWBOOT2' ? 12000 : 1000);
    assert.equal(safe3bd(h, boot, seq + 1, endU), true);
    check3bd(h, false);
  });
}
test('3BD03: two boots of one source remain independent on the same target', () => {
  const h = setup(); target3bd(h);
  assert.equal(proven3bd(h, 0, 1, 'boot-one', '1A2B3C4D', 11, 22), true);
  assert.equal(proven3bd(h, 0, 1, 'boot-two', 'NEWBOOT2', 1, 10), true);
  h.use('SMOKE_SAFE-v2'); check3bd(h, true);
  h.tick(12000);
  assert.equal(safe3bd(h, 'NEWBOOT2', 2, 12), true); check3bd(h, false);
});
for (const unknownFirst of [true, false]) {
  test('3BD04-' + unknownFirst + ': proven and unproven requests from the same origin cannot cancel each other', () => {
    const h = setup(); target3bd(h);
    const unknown = () => evac3bb(h, 0, 1, 'unproven-wire');
    const proven = () => proven3bd(h, 0, 1, 'proven-wire', '1A2B3C4D', 11, 22);
    for (const f of unknownFirst ? [unknown, proven] : [proven, unknown]) assert.equal(f(), true);
    h.use('SMOKE_SAFE-v2'); check3bd(h, true);
  });
}
test('3BD05: new tab with only wire provenance rejects stale sequence and unrelated boot', () => {
  const h = setup(); target3bd(h);
  assert.equal(h.room(0).status, 'UNKNOWN');
  assert.equal(proven3bd(h, 0, 1, 'fresh-tab', '1A2B3C4D', 15, 46), true);
  h.use('SMOKE_SAFE-v2'); check3bd(h, true);
  safe3bd(h, 'FFFFFFFF', 90, 90); check3bd(h, true);
  h.tick(23000);
  assert.equal(safe3bd(h, '1A2B3C4D', 16, 47), true); check3bd(h, false);
});
test('3BD06: new tab without provenance stays interlocked after telemetry and ordered tagged recovery', () => {
  const h = setup(); target3bd(h);
  assert.equal(h.room(0).status, 'UNKNOWN');
  h.use('fixture-evac-A02'); h.use('SMOKE_SAFE-v2'); check3bd(h, true);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 46, {fsm_state:'ALARM', mq2_ppm:650})), true);
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 47)), true);
  assert.equal(safe3bd(h, '1A2B3C4D', 16, 48), true); check3bd(h, true);
});
test('3BD07: per-boot sequence and uptime watermarks increase independently and exactly', () => {
  const h = setup(); target3bd(h);
  // Unquoted wire integers one apart above MAX_SAFE_INTEGER cannot be compared as JS Numbers.
  for (const [id,seq,u] of [['new-seq','9007199254740993',40],['new-time','9007199254740992',46]]) {
    const p = {...payload3bb('fixture-evac-A02'), cmd_id:id, origin_boot_id:'1A2B3C4D', origin_seq:seq, origin_uptime_s:u};
    const wire = JSON.stringify(p).replace('"origin_seq":"' + seq + '"','"origin_seq":' + seq);
    assert.equal(h.app.handleMqttMessage(D[1] + '/cmd/buzzer', wire, h.time()), true);
  }
  assert.equal(safe3bd(h,'1A2B3C4D','9007199254740993',44), true); check3bd(h,true);
  assert.equal(safe3bd(h,'1A2B3C4D','9007199254740994',45), true); check3bd(h,true);
  assert.equal(safe3bd(h,'1A2B3C4D','9007199254740995',46), true); check3bd(h,false);
});
test('3BD08: provenance is optional, complete, source-scoped and bounded; legacy EVAC remains readable', () => {
  const base = payload3bb('fixture-evac-A02'), topic = D[1] + '/cmd/buzzer';
  const parse = fields => Util.parsePacket(topic, JSON.stringify({...base,...fields}));
  const proof = {origin_boot_id:'1A2B3C4D',origin_seq:'15'};
  const tuple = p => [p.data.origin_boot_id,p.data.origin_seq,p.data.origin_uptime_s];
  assert.deepEqual(tuple(parse({})), [null,null,null]);
  assert.deepEqual(tuple(parse({origin_boot_id:null,origin_seq:null,origin_uptime_s:null})), [null,null,null]);
  assert.deepEqual(tuple(parse(proof)), ['1A2B3C4D','15',null]);
  assert.deepEqual(tuple(parse({...proof,origin_boot_id:'A'.repeat(32),origin_uptime_s:0})), ['A'.repeat(32),'15',0]);
  for (const fields of [{origin_boot_id:'B'}, {origin_seq:'0'}, {origin_uptime_s:0},
    {...proof, origin_device_id:undefined}, {...proof, origin_device_id:A[1]}, {...proof, origin_device_id:'INVALID'},
    {...proof, origin_boot_id:'A'.repeat(33)}, {...proof, origin_boot_id:''},
    ...[-1, 1.5, 'NaN', 9007199254740992].map(v => ({...proof,origin_uptime_s:v})),
    ...['-1','01','1e3','18446744073709551616'].map(v => ({...proof,origin_seq:v})),
    {...proof,origin_boot_id:'MOCK_MARKER_3BD',secret_token:'MOCK_MARKER_3BD'}]) {
    assert.equal(parse(fields), null, JSON.stringify(fields));
  }
  for (const extra of [{origin_boot_id:'B'}, {origin_seq:'1'}, {origin_uptime_s:1}, proof]) {
    const p = {device_id:A[1], cmd_id:'local', action:'UNMUTE', ...extra};
    assert.equal(Util.parsePacket(topic, JSON.stringify(p)), null);
  }
  for (const seq of ['0','9007199254740992','9007199254740993','18446744073709551615']) {
    const raw = JSON.stringify({...base, ...proof, origin_seq:seq}).replace('"origin_seq":"' + seq + '"','"origin_seq":' + seq);
    assert.equal(Util.parsePacket(topic,raw).data.origin_seq,seq);
  }
});
function schedule3bd(h, observation, confirmed) {
  const r = h.room(0);
  assert.deepEqual([r.observedSchedule,r.alarmThreshold,r.safeThreshold,r.confirmedSchedule],
    [observation,observation === 'DAY' ? 400 : 350,observation === 'DAY' ? 300 : 262.5,confirmed]);
  assert.doesNotMatch(h.exposure(), /"(?:scheduleLockedByLive|lastScheduleObservedAt|origin_seq|origin_boot_id|origin_uptime_s|proven|unproven)"/);
}
for (const withTelemetry of [true,false]) {
  test('3BD09-' + withTelemetry + ': scheduler proof freezes stale AUTH in the current session', () => {
    const h = setup(), r = h.room(0);
    h.use('fixture-DAY-A01'); h.tick(100); h.use('ack-fixture-DAY-A01');
    assert.equal(r.scheduleStatus,'applied'); schedule3bd(h,'DAY','DAY');
    if (withTelemetry) {
      h.tick(100);
      assert.equal(send3bb(h,0,'telemetry',sample(A[0],7)),true);
    }
    h.tick(100); const seen = r.lastSeenTime;
    assert.equal(send3bb(h,0,'status',payload3bb('auth-ack-locked-night')),false);
    schedule3bd(h,'DAY','DAY'); assert.equal(r.lastSeenTime,seen);
  });
}
for (const gap of [0,100]) {
  test('3BD10-' + gap + ': later or tied AUTH observation survives exact scheduler settlement', () => {
    const h = setup(), r = h.room(0);
    h.use('fixture-DAY-A01'); h.tick(gap);
    assert.equal(send3bb(h,0,'status',payload3bb('auth-ack-locked-night')),true);
    schedule3bd(h,'NIGHT',null);
    h.tick(100); h.use('ack-fixture-DAY-A01');
    assert.equal(r.scheduleStatus,'applied'); schedule3bd(h,'NIGHT','DAY');
    const f = payload3bb('auth-ack-locked-night');
    assert.equal(send3bb(h,0,'status',{...f,applied_state:{...f.applied_state,schedule:'DAY',alarm_th:380,safe_th:285}}),false);
    schedule3bd(h,'NIGHT','DAY');
  });
}
test('3BD11: next online session accepts new AUTH but not an old command snapshot', () => {
  const h = setup(), r = h.room(0);
  assert.equal(send3bb(h,0,'telemetry',sample(A[0],30)),true);
  h.tick(100); h.use('fixture-DAY-A01'); h.tick(100); h.use('lwt-shared-A01');
  assert.equal(r.status,'OFFLINE'); h.tick(100); h.use('birth-shared-A01');
  assert.equal(r.status,'ONLINE'); h.tick(100);
  assert.equal(send3bb(h,0,'status',payload3bb('auth-ack-locked-night')),true);
  schedule3bd(h,'NIGHT',null); h.tick(100); h.use('ack-fixture-DAY-A01');
  assert.equal(r.scheduleStatus,'applied'); schedule3bd(h,'NIGHT','DAY');
});

test('3BD12: exact adjacent uint64 sequence can clear without optional uptime', () => {
  const h = setup(); target3bd(h);
  assert.equal(proven3bd(h,0,1,'u64-adjacent','1A2B3C4D','9007199254740992'),true);
  assert.equal(safe3bd(h,'1A2B3C4D','9007199254740992',24),true); check3bd(h,true);
  assert.equal(safe3bd(h,'1A2B3C4D','9007199254740993',24),true); check3bd(h,false);
});
test('3BD13: request-specific evidence never clears an active foreign source alarm or rewinds the source', () => {
  const h = setup(); target3bd(h);
  h.use('SMOKE_ALARM-v2');
  assert.equal(proven3bd(h,0,1,'different-epoch','NEWBOOT2',1,10),true);
  assert.equal(safe3bd(h,'NEWBOOT2',2,12),false);
  assert.equal(h.room(0).smokeLatched,true); check3bd(h,true);
  h.use('SMOKE_SAFE-v2'); check3bd(h,true);
  const source = JSON.stringify(h.room(0));
  h.tick(13000); assert.equal(safe3bd(h,'NEWBOOT2',3,13),true);
  check3bd(h,false);
  assert.equal(JSON.stringify(h.room(0)),source,'proof for A02 is not a fresh observation of A01');
});
test('3BD14: the offline fence alone prevents an old ACK from reapplying its schedule snapshot', () => {
  const h = setup(), r = h.room(0);
  h.use('telemetry-locked-night'); h.tick(100); h.use('fixture-DAY-A01');
  h.tick(100); h.use('lwt-shared-A01'); h.tick(100); h.use('birth-shared-A01');
  const before = [r.observedSchedule,r.alarmThreshold,r.safeThreshold];
  assert.notEqual(before[0],'DAY');
  h.tick(100); h.use('ack-fixture-DAY-A01');
  assert.deepEqual([r.confirmedSchedule,r.scheduleStatus],['DAY','applied']);
  assert.deepEqual([r.observedSchedule,r.alarmThreshold,r.safeThreshold],before);
});

/* Phase 3BE: command settlement and live schedule proof have different lifetimes.
 * Exercise both sides of each reconnect using the same synthetic millisecond or
 * a stepped clock, with real protocol parsing and no broker, timers or device. */
const private3be = /\b(?:scheduleSession|scheduleLockedByLive|lastScheduleObservedAt|origin_boot_id|origin_seq|origin_uptime_s|proven|unproven)\b/;
function packet3be(h, id) {
  const f = messages.get(id);
  return h.app.handleMqttMessage(wireTopic(f), f.wire_utf8 || JSON.stringify(f.payload), h.time());
}
function observation3be(h, mode) {
  const r = h.room(0);
  assert.deepEqual([r.observedSchedule, r.alarmThreshold, r.safeThreshold],
    mode === 'NIGHT' ? ['NIGHT', 350, 262.5] : ['DAY', 400, 300]);
}
function settlement3be(h, mode) {
  const r = h.room(0);
  assert.deepEqual([r.confirmedSchedule, r.scheduleStatus], [mode, 'applied']);
}
function auth3be(h, mode) {
  const f = payload3bb('auth-ack-locked-night');
  return send3bb(h, 0, 'status', mode === 'NIGHT' ? f : {...f, applied_state:{
    ...f.applied_state, schedule:'DAY', alarm_th:400, safe_th:300}});
}
function seed3be(h, gap) {
  assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 12)), true);
  observation3be(h, 'DAY');
  h.tick(gap);
  assert.equal(packet3be(h, 'fixture-DAY-A01'), true);
  assert.equal(h.room(0).scheduleStatus, 'pending');
}
function offline3be(h) {
  assert.equal(packet3be(h, 'lwt-shared-A01'), true);
  assert.equal(h.room(0).status, 'OFFLINE');
}
function birth3be(h) {
  assert.equal(packet3be(h, 'birth-shared-A01'), true);
  assert.equal(h.room(0).status, 'ONLINE');
}
function oldDay3be(h) {
  assert.equal(packet3be(h, 'ack-fixture-DAY-A01'), true);
  settlement3be(h, 'DAY');
}

for (const gap of [0, 100]) {
  for (const order of [['ack','birth','auth'], ['birth','ack','auth'], ['birth','auth','ack']]) {
    test('3BE01 LWT ' + order.join('/') + ', ' + gap + ' ms', () => {
      const h = setup();
      seed3be(h, gap); h.tick(gap); offline3be(h);
      let observed = 'DAY';
      for (const action of order) {
        h.tick(gap);
        if (action === 'birth') birth3be(h);
        if (action === 'ack') oldDay3be(h);
        if (action === 'auth') { assert.equal(auth3be(h, 'NIGHT'), true); observed = 'NIGHT'; }
        observation3be(h, observed);
        assert.doesNotMatch(h.exposure(), private3be);
      }
      settlement3be(h, 'DAY');
      // Even a stale ACK after the first bootstrap cannot lock the new session.
      assert.equal(auth3be(h, 'NIGHT'), true);
    });
  }
}

// Direct tests normally hide their EventEmitter. Give this suite its own two
// transports so it can close one real handler and reconnect the other.
function broker3be() {
  let now = 1_710_000_000_000;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const box = {module:{exports:{}}, require(name) {
    assert.equal(name, './util'); return Util;
  }, Date:Clock, TextEncoder, TextDecoder, Buffer};
  vm.runInNewContext(appSource, box, {filename:'web/app.js'});
  const app = box.module.exports;
  function connect() {
    const c = new EventEmitter();
    c.subscribe = () => {};
    assert.equal(app.initMqttClient({connect:() => c}), true);
    c.emit('connect');
    assert.equal(app.STATE.isConnected, true);
    return c;
  }
  return {app, time:() => now, tick:ms => { now += ms; }, room:i => app.STATE.rooms[A[i]], connect};
}
for (const gap of [0, 100]) {
  for (const online of [false, true]) {
    for (const ackFirst of [false, true]) {
      test('3BE02 broker close/connect ' + (online ? 'with' : 'before') + ' heartbeat, ' +
          (ackFirst ? 'ACK then AUTH' : 'AUTH then ACK') + ', ' + gap + ' ms', () => {
        const h = broker3be(), first = h.connect();
        seed3be(h, gap); h.tick(gap); first.emit('close');
        assert.equal(h.app.STATE.isConnected, false); assert.equal(h.room(0).status, 'OFFLINE');
        h.tick(gap); const next = h.connect();
        if (online) {
          h.tick(gap);
          const f = messages.get('heartbeat-A01');
          next.emit('message', wireTopic(f), Buffer.from(f.wire_utf8 || JSON.stringify(f.payload)), {retain:false});
        }
        const station = online ? 'ONLINE' : 'OFFLINE';
        assert.equal(h.room(0).status, station);
        h.tick(gap);
        if (ackFirst) { oldDay3be(h); observation3be(h, 'DAY'); h.tick(gap); }
        assert.equal(auth3be(h, 'NIGHT'), true); observation3be(h, 'NIGHT');
        if (!ackFirst) { h.tick(gap); oldDay3be(h); }
        settlement3be(h, 'DAY'); observation3be(h, 'NIGHT');
        assert.equal(h.room(0).status, station);
        assert.equal(auth3be(h, 'NIGHT'), true, 'settlement is not live proof for this connection');
      });
    }
  }
}

for (const gap of [0, 100]) {
  for (const arrival of [0, 100]) {
    test('3BE03 current NIGHT ACK locks out AUTH DAY, reconnect ' + gap + ', AUTH +' + arrival + ' ms', () => {
      const h = setup();
      assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 12)), true);
      offline3be(h); h.tick(gap); birth3be(h);
      assert.equal(packet3be(h, 'fixture-NIGHT-A01'), true);
      assert.equal(packet3be(h, 'ack-fixture-NIGHT-A01'), true);
      observation3be(h, 'NIGHT'); settlement3be(h, 'NIGHT');
      h.tick(arrival); assert.equal(auth3be(h, 'DAY'), false);
      observation3be(h, 'NIGHT'); settlement3be(h, 'NIGHT');
    });
    test('3BE04 current telemetry locks out AUTH NIGHT, reconnect ' + gap + ', AUTH +' + arrival + ' ms', () => {
      const h = setup();
      assert.equal(packet3be(h, 'telemetry-locked-night'), true);
      offline3be(h); h.tick(gap); birth3be(h);
      assert.equal(send3bb(h, 0, 'telemetry', sample(A[0], 35)), true);
      h.tick(arrival); assert.equal(auth3be(h, 'NIGHT'), false);
      observation3be(h, 'DAY'); assert.equal(h.room(0).confirmedSchedule, null);
    });
    test('3BE05 current DAY ACK settles but respects AUTH at issuedAt +' + arrival + ', reconnect ' + gap + ' ms', () => {
      const h = setup();
      offline3be(h); h.tick(gap); birth3be(h);
      assert.equal(packet3be(h, 'fixture-DAY-A01'), true);
      h.tick(arrival); assert.equal(auth3be(h, 'NIGHT'), true);
      observation3be(h, 'NIGHT');
      h.tick(100); assert.equal(packet3be(h, 'ack-fixture-DAY-A01'), true);
      settlement3be(h, 'DAY'); observation3be(h, 'NIGHT');
      assert.equal(auth3be(h, 'DAY'), false); observation3be(h, 'NIGHT');
    });
  }
  test('3BE06 exact ACK for command issued and settled while OFFLINE, gap ' + gap + ' ms', () => {
    const h = setup();
    assert.equal(packet3be(h, 'telemetry-locked-night'), true);
    offline3be(h); h.tick(gap);
    assert.equal(packet3be(h, 'fixture-DAY-A01'), true);
    h.tick(gap); oldDay3be(h);
    assert.equal(h.room(0).status, 'OFFLINE'); observation3be(h, 'NIGHT');
    h.tick(gap); birth3be(h);
    assert.equal(auth3be(h, 'DAY'), true);
    observation3be(h, 'DAY'); settlement3be(h, 'DAY');
  });
}
test('3BE07 private proof and session fields stay out of public state, rendered DOM, logs and wire', () => {
  const h = setup();
  target3bd(h);
  assert.equal(proven3bd(h, 0, 1, 'proof-fixture-A', '1A2B3C4D', 11, 22), true);
  assert.equal(evac3bb(h, 0, 1, 'legacy-fixture-B'), true);
  assert.doesNotMatch(h.exposure(), private3be);
  h.app.selectRoom(A[0]);
  seed3be(h, 0); offline3be(h); birth3be(h); oldDay3be(h);
  assert.equal(auth3be(h, 'NIGHT'), true);
  assert.equal(h.app.sendDownlinkCommand('cmdScheduler', {mode:'NIGHT'}), true);
  assert.ok(h.outputs.length > 0); assert.ok(h.app.STATE.logs.length > 0);
  assert.doesNotMatch(h.exposure(), private3be);
});

// 3BF: the UI and the last decision before command construction must agree.
// Use the real parser, renderer and dispatcher. Replace the command builder with
// an inert receipt and the transport with a counter: there is no device wire.
function dashboard3bf() {
  const writes = [], consoleLines = [], outputs = [], builds = [];
  const els = Object.fromEntries(keyset.map(id => [id, new El('div', writes)]));
  // Optional in app.js, absent from the shipped HTML. Exercise its binding only.
  els.btnBannerMute ??= new El('button', writes);
  const doc = {getElementById: id => els[id] || null, createElement: tag => new El(tag, writes)};
  let now = 1_710_000_000_000, client;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const parser = {...Util, buildManualCommand({kind, action}) {
    builds.push([kind, action]);
    return {payload:{cmd_id:'ui-receipt-' + builds.length, action}, wire:null, topic:null, options:{}};
  }};
  const box = {module:{exports:{}}, require(name) { assert.equal(name, './util'); return parser; },
    document:doc, Date:Clock, TextEncoder, TextDecoder, Buffer,
    console:new Proxy({}, {get:() => (...args) => consoleLines.push(args)}),
    setTimeout:() => 0, clearTimeout() {}};
  vm.runInNewContext(appSource, box, {filename:'web/app.js'});
  const app = box.module.exports;
  function connect() {
    client = new EventEmitter(); client.subscribe = () => {};
    client.publish = (topic, wire, opts, cb) => {
      assert.equal(topic, null); assert.equal(wire, null); outputs.push('receipt'); cb(null);
    };
    assert.equal(app.initMqttClient({connect:() => client}), true);
    client.emit('connect');
  }
  connect();
  const h = {app, els, builds, outputs, connect, close:() => client.emit('close'), time:() => now,
    tick:ms => { now += ms; }, room:i => app.STATE.rooms[A[i]],
    exposure:() => JSON.stringify([app.STATE, Object.values(els).map(e => [e.textContent, e.innerHTML]), writes, consoleLines, outputs])};
  return h;
}
function telemetry3bf(h, i, uptime, changes = {}) {
  assert.equal(send3bb(h, i, 'telemetry', sample(A[i], uptime, changes)), true);
}
function issue3bf(h, i, id) {
  const cmd = {...payload3bb('fixture-rule1-local'), device_id:A[i], cmd_id:id};
  assert.equal(send3bb(h, i, 'cmd/buzzer', cmd), true);
}
function ack3bf(h, i, id, active, changes = {}) {
  const f = payload3bb('ack-fixture-rule1-local');
  return send3bb(h, i, 'status', {...f, device_id:A[i], cmd_id:id,
    applied_state:{...f.applied_state, buzzer:active ? 'ON' : 'OFF', evac_active:active}, ...changes});
}
function controls3bf(h, locked) {
  for (const key of ['btnBuzzerMute', 'btnFanOff', 'btnBannerMute'])
    assert.equal(h.els[key].disabled, locked, key);
}
function deny3bf(h) {
  controls3bf(h, true);
  assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action:'MUTE'}), false);
  assert.equal(h.app.sendDownlinkCommand('cmdFan', {action:'OFF'}), false);
  assert.equal(h.builds.length, 0, 'blocked before the builder');
  assert.equal(h.outputs.length, 0, 'no test transport calls');
}
function confirm3bf(h, i, id) {
  issue3bf(h, i, id);
  assert.equal(ack3bf(h, i, id, true), true);
  assert.equal(h.room(i).evacConfirmed, true);
}

test('3BF01: a fresh actuator ACK alone locks only the affected station, without inventing Rule 5', () => {
  const h = dashboard3bf(), r = h.room(0);
  telemetry3bf(h, 0, 12); telemetry3bf(h, 1, 12);
  assert.deepEqual([r.status, r.fsmState, r.evacuating, h.app.STATE.crossZoneEvacuation.active], ['ONLINE','SAFE',false,false]);
  controls3bf(h, false);
  confirm3bf(h, 0, payload3bb('fixture-rule1-local').cmd_id);
  assert.deepEqual([r.commandStatus, r.evacConfirmed, r.evacuating, [...r.evacOrigins],
    h.app.STATE.crossZoneEvacuation.active, r.smokeLatched], ['applied',true,false,[],false,false]);
  deny3bf(h);
  assert.equal(h.els.btnFanOn.disabled, false); assert.equal(h.els.btnBuzzerUnmute.disabled, false);
  assert.equal(h.app.selectRoom(A[1]), true);
  assert.deepEqual([h.room(1).status, h.room(1).fsmState, h.room(1).evacConfirmed], ['ONLINE','SAFE',null]);
  controls3bf(h, false);
});

test('3BF02: positive evidence survives other data, silence and stale or invalid acknowledgements', () => {
  const h = dashboard3bf(), r = h.room(0);
  telemetry3bf(h, 0, 12);
  issue3bf(h, 0, 'order-before-proof'); confirm3bf(h, 0, 'positive-proof');
  const unchanged = () => {
    assert.deepEqual([r.evacConfirmed, r.evacuating, r.smokeLatched], [true,false,false]);
    deny3bf(h);
  };
  assert.equal(ack3bf(h, 0, 'order-before-proof', false), true);
  unchanged(); // Equal clock, earlier issued order.
  issue3bf(h, 0, 'before-telemetry'); h.tick(10);
  telemetry3bf(h, 0, 13, {buzzer:'OFF'}); unchanged();
  assert.equal(ack3bf(h, 0, 'before-telemetry', false), true); unchanged();
  telemetry3bf(h, 0, 14); unchanged();
  assert.equal(packet3be(h, 'heartbeat-A01'), true); unchanged();
  assert.equal(packet3be(h, 'history-flat'), true); unchanged();
  issue3bf(h, 0, 'rejected');
  assert.equal(ack3bf(h, 0, 'rejected', false, {result:'REJECTED_BAD_PAYLOAD'}), true); unchanged();
  issue3bf(h, 0, 'still-pending');
  assert.equal(ack3bf(h, 0, 'different-id', false), false); unchanged();
  h.tick(30000); // No live indication during the wait; a timeout is not negative proof.
  assert.equal(ack3bf(h, 0, 'still-pending', false), false);
  assert.equal(r.lastResult, 'timeout'); unchanged();
});

for (const requested of [false, true]) {
  test('3BF03: newer negative actuator ACK; outstanding Rule 5=' + requested, () => {
    const h = dashboard3bf(), i = requested ? 1 : 0, r = h.room(i);
    h.app.selectRoom(A[i]); telemetry3bf(h, i, 12, {buzzer:'ON'}); h.tick(1);
    if (requested) assert.equal(evac3bb(h, 0, i, 'request-on-A02'), true);
    confirm3bf(h, i, 'fresh-positive'); deny3bf(h);
    h.tick(1); issue3bf(h, i, 'new-negative');
    assert.equal(ack3bf(h, i, 'new-negative', false), true);
    assert.deepEqual([r.commandStatus, r.evacConfirmed, r.evacuating, h.app.STATE.crossZoneEvacuation.active],
      ['applied', false, requested, requested]);
    if (!requested) {
      controls3bf(h, false);
      for (const [key, action] of [['cmdBuzzer','MUTE'], ['cmdFan','OFF']])
        assert.equal(h.app.sendDownlinkCommand(key, {action}), true);
      assert.deepEqual(h.builds, [['buzzer','MUTE'],['fan','OFF']]);
      assert.deepEqual(h.outputs, ['receipt','receipt']); // Null wire and topic, no device output.
    } else {
      deny3bf(h);
      for (const status of ['offline','online']) {
        assert.equal(h.app.handleMqttMessage(L+'/lwt', JSON.stringify({device_id:A[i], status}), h.time()), true);
        assert.equal(r.evacConfirmed, null); assert.equal(r.evacuating, true); deny3bf(h);
      }
      h.tick(1000); telemetry3bf(h, i, 13);
      assert.deepEqual([r.status,r.fsmState,r.evacConfirmed,r.evacuating,[...r.evacOrigins]], ['ONLINE','SAFE',null,true,[A[0]]]);
      deny3bf(h);
    }
  });
}

for (const caseName of ['negative','rejected','wrong ID','wrong fields','timeout','newer telemetry']) {
  test('3BF04: no false evacuation lock from ' + caseName, () => {
    const h = dashboard3bf(), r = h.room(0);
    telemetry3bf(h, 0, 12); issue3bf(h, 0, 'candidate');
    let accepted = false, proof = null, status = 'pending';
    switch (caseName) {
      case 'negative':
        accepted = ack3bf(h, 0, 'candidate', false); proof = false; status = 'applied'; break;
      case 'rejected':
        accepted = ack3bf(h, 0, 'candidate', true, {result:'REJECTED_BAD_PAYLOAD'}); status = 'rejected'; break;
      case 'wrong ID':
        accepted = ack3bf(h, 0, 'wrong-id', true); break;
      case 'wrong fields':
        accepted = ack3bf(h, 0, 'candidate', true, {detail:'MODE_AUTO'}); break;
      case 'timeout':
        h.tick(30000); accepted = ack3bf(h, 0, 'candidate', true); status = 'unconfirmed'; break;
      case 'newer telemetry':
        h.tick(1); telemetry3bf(h, 0, 13, {buzzer:'OFF'});
        accepted = ack3bf(h, 0, 'candidate', true); status = 'applied'; break;
    }
    assert.equal(accepted, ['negative','rejected','newer telemetry'].includes(caseName));
    assert.deepEqual([r.commandStatus,r.evacConfirmed,r.evacuating], [status,proof,false]);
    controls3bf(h, false); assert.equal(h.outputs.length, 0);
  });
}

for (const path of ['LWT','broker','watchdog']) for (const active of [false,true]) {
  test('3BF05: old ACK active=' + active + ' only settles across ' + path, () => {
    const h = dashboard3bf(), r = h.room(0), canary = 'bf-private-example';
    telemetry3bf(h, 0, 12); confirm3bf(h, 0, 'pre-gap-proof'); deny3bf(h);
    // With a 30s watchdog, issue just before its deadline so this ACK is still in time.
    if (path === 'watchdog') h.tick(29999);
    issue3bf(h, 0, 'previous-session');
    if (path === 'LWT') offline3be(h);
    else if (path === 'broker') h.close();
    else { h.tick(2); h.app.heartbeatCheck(h.time()); }
    assert.deepEqual([r.status,r.fsmState,r.evacConfirmed], ['OFFLINE','OFFLINE',null]); deny3bf(h);
    if (path === 'broker') { h.connect(); deny3bf(h); }
    if (path === 'LWT') birth3be(h);
    else {
      const f = payload3bb('heartbeat-A01');
      assert.equal(send3bb(h, 0, 'keep_alive', {...f,session_key:canary}), true);
    }
    assert.deepEqual([r.status,r.fsmState,r.evacConfirmed], ['ONLINE','UNKNOWN',null]); deny3bf(h);
    assert.equal(ack3bf(h, 0, 'previous-session', active, {session_key:canary}), true);
    assert.deepEqual([r.commandStatus,r.evacConfirmed,r.evacuating], ['applied',null,false]); deny3bf(h);
    assert.doesNotMatch(h.exposure(), private3be); assert.equal(h.exposure().includes(canary), false);
  });
}

// 3BG: distinguish the current actuator snapshot from the reason to keep a
// safety lock across a presence gap. All command decisions use null-wire receipts.
const gaps3bg = ['LWT', 'broker', 'watchdog'];
const warning3bg = 'Giữ khóa an toàn từ xác nhận sơ tán trước gián đoạn; chờ ACK mới xác nhận hết sơ tán.';

function gap3bg(h, path, beforeGap = () => {}) {
  // Give the prior-session intent time to settle even with the 30s watchdog.
  if (path === 'watchdog') h.tick(29999);
  beforeGap();
  if (path === 'LWT') offline3be(h);
  else if (path === 'broker') h.close();
  else { h.tick(2); h.app.heartbeatCheck(h.time()); }
  const r = h.room(0);
  assert.deepEqual([r.status, r.fsmState, r.evacConfirmed], ['OFFLINE', 'OFFLINE', null]);
  deny3bf(h);
  // A reconnected broker is not yet proof that the station is online.
  if (path === 'broker') { h.connect(); assert.equal(r.status, 'OFFLINE'); deny3bf(h); }
}
function present3bg(h, path) {
  if (path === 'LWT') birth3be(h);
  else assert.equal(packet3be(h, 'heartbeat-A01'), true);
  assert.deepEqual([h.room(0).status, h.room(0).fsmState, h.room(0).evacConfirmed],
    ['ONLINE', 'UNKNOWN', null]);
  deny3bf(h);
}
function safe3bg(h, buzzer) {
  telemetry3bf(h, 0, 50, {buzzer});
  const r = h.room(0);
  assert.deepEqual([r.status, r.fsmState, r.evacConfirmed, r.evacuating, [...r.evacOrigins],
    h.app.STATE.crossZoneEvacuation.active, r.smokeLatched, r.buzzerActive],
  ['ONLINE', 'SAFE', null, false, [], false, false, buzzer === 'ON']);
}
function held3bg(h) {
  // Inspect real DOM state first. A regression must fail before dispatch.
  controls3bf(h, true);
  assert.match(h.els.alarmBanner.className, /\bactive\b/);
  assert.match(h.els.alarmBanner.className, /\bbanner-warning\b/);
  assert.ok(h.els.bannerDesc.textContent.includes(warning3bg));
  assert.doesNotMatch(h.els.bannerTitle.textContent, /ACK còi sơ tán|Rule 5/);
  deny3bf(h);
}
function positive3bg(h) {
  telemetry3bf(h, 0, 12, {buzzer:'OFF'}); h.tick(1);
  confirm3bf(h, 0, 'known-before-gap');
  assert.deepEqual([h.room(0).evacuating, [...h.room(0).evacOrigins], h.app.STATE.crossZoneEvacuation.active],
    [false, [], false]);
  deny3bf(h);
}
function open3bg(h) {
  controls3bf(h, false);
  assert.equal(h.els.bannerDesc.textContent.includes(warning3bg), false);
  assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action:'MUTE'}), true);
  assert.equal(h.app.sendDownlinkCommand('cmdFan', {action:'OFF'}), true);
  assert.deepEqual(h.builds, [['buzzer', 'MUTE'], ['fan', 'OFF']]);
  assert.deepEqual(h.outputs, ['receipt', 'receipt']); // Only null topic/null wire admitted.
}

for (const path of gaps3bg) for (const buzzer of ['ON', 'OFF']) {
  test('3BG01: ACK-only hold survives first SAFE, buzzer=' + buzzer + ' after ' + path, () => {
    const h = dashboard3bf();
    positive3bg(h); gap3bg(h, path); present3bg(h, path); safe3bg(h, buzzer); held3bg(h);
    assert.equal(h.els.btnBuzzerUnmute.disabled, false);
    assert.equal(h.els.btnFanOn.disabled, false);
    assert.equal(h.app.sendDownlinkCommand('cmdBuzzer', {action:'UNMUTE'}), true);
    assert.equal(h.app.sendDownlinkCommand('cmdFan', {action:'ON'}), true);
    assert.deepEqual(h.builds, [['buzzer', 'UNMUTE'], ['fan', 'ON']]);
    assert.deepEqual(h.outputs, ['receipt', 'receipt']);
    telemetry3bf(h, 1, 50, {buzzer:'ON'}); assert.equal(h.app.selectRoom(A[1]), true);
    assert.deepEqual([h.room(1).fsmState, h.room(1).evacConfirmed, h.room(1).evacuating], ['SAFE', null, false]);
    controls3bf(h, false);
    assert.equal(h.els.bannerDesc.textContent.includes(warning3bg), false);
    assert.equal(h.app.selectRoom(A[0]), true); controls3bf(h, true);
  });
}

for (const path of gaps3bg) for (const active of [false, true]) {
  for (const delivery of ['before presence', 'after presence', 'after SAFE']) {
    test('3BG02: old ' + active + ' ACK ' + delivery + ' across ' + path + ' settles only', () => {
      const h = dashboard3bf(), r = h.room(0), id = 'old-snapshot';
      positive3bg(h); gap3bg(h, path, () => issue3bf(h, 0, id));
      const settle = () => {
        assert.equal(r.commandStatus, 'pending'); assert.equal(ack3bf(h, 0, id, active), true);
        assert.deepEqual([r.commandStatus, r.evacConfirmed, r.evacuating], ['applied', null, false]);
        deny3bf(h);
      };
      if (delivery === 'before presence') settle();
      present3bg(h, path);
      if (delivery === 'after presence') settle();
      safe3bg(h, 'OFF');
      if (delivery === 'after SAFE') settle();
      assert.deepEqual([r.commandStatus, r.evacConfirmed, r.buzzerActive], ['applied', null, false]);
      held3bg(h);
    });
  }
}

for (const request of [false, true]) {
  test('3BG03: only a fresh current negative releases the ACK hold; real Rule 5=' + request, () => {
    const h = dashboard3bf(), r = h.room(0);
    positive3bg(h); gap3bg(h, 'LWT'); present3bg(h, 'LWT'); safe3bg(h, 'ON'); held3bg(h);
    const remains = () => { assert.equal(r.evacConfirmed, null); held3bg(h); };
    h.tick(1); issue3bf(h, 0, 'rejected-new');
    assert.equal(ack3bf(h, 0, 'rejected-new', false, {result:'REJECTED_BAD_PAYLOAD'}), true);
    assert.equal(r.commandStatus, 'rejected'); remains();
    h.tick(1); issue3bf(h, 0, 'predates-sample'); h.tick(1);
    telemetry3bf(h, 0, 51, {buzzer:'OFF'});
    assert.equal(ack3bf(h, 0, 'predates-sample', false), true);
    assert.equal(r.commandStatus, 'applied'); remains();
    h.tick(1); issue3bf(h, 0, 'expires');
    assert.equal(ack3bf(h, 0, 'not-that-id', false), false); remains();
    h.tick(30000); assert.equal(ack3bf(h, 0, 'expires', false), false);
    assert.equal(r.lastResult, 'timeout'); remains();
    // Fresh live sample, then a strictly newer local UNMUTE intent and exact ACK.
    telemetry3bf(h, 0, 82, {buzzer:'ON'}); h.tick(1);
    if (request) assert.equal(evac3bb(h, 1, 0, 'real-observed-rule-5'), true);
    issue3bf(h, 0, 'current-local-unmute'); assert.equal(ack3bf(h, 0, 'current-local-unmute', false), true);
    assert.deepEqual([r.commandStatus, r.evacConfirmed, r.evacuating, [...r.evacOrigins],
      h.app.STATE.crossZoneEvacuation.active], ['applied', false, request, request ? [A[1]] : [], request]);
    if (request) deny3bf(h);
    else open3bg(h);
  });
}

for (const path of gaps3bg) for (const buzzer of ['ON', 'OFF']) {
  test('3BG04: no prior positive, ordinary SAFE buzzer=' + buzzer + ' after ' + path + ' stays open', () => {
    const h = dashboard3bf();
    telemetry3bf(h, 0, 12); gap3bg(h, path); present3bg(h, path); safe3bg(h, buzzer); open3bg(h);
  });
}

test('3BG05: station-private reason and old proof fields never enter public sinks', () => {
  const h = dashboard3bf(), canary = 'bg-private-fixture-canary';
  const noLeak = () => {
    const view = h.exposure();
    assert.doesNotMatch(view, private3be); assert.doesNotMatch(view, /evacSafetyHold/);
    assert.equal(view.includes(canary), false);
  };
  telemetry3bf(h, 0, 12); issue3bf(h, 0, 'before');
  assert.equal(ack3bf(h, 0, 'before', true, {session_key:canary}), true);
  assert.equal(h.room(0).evacConfirmed, true); noLeak();
  gap3bg(h, 'broker'); noLeak(); present3bg(h, 'broker'); noLeak();
  safe3bg(h, 'OFF'); held3bg(h); noLeak();
  h.tick(1); issue3bf(h, 0, 'after');
  assert.equal(ack3bf(h, 0, 'after', false, {session_key:canary}), true);
  assert.equal(h.room(0).evacConfirmed, false); open3bg(h); noLeak();
});

test('3BG05: cold positive retains safety only; cold negative is not current online clearance', () => {
  const h = dashboard3bf(), r = h.room(0);
  assert.equal(r.status, 'UNKNOWN');
  for (const [id, active] of [['cold-yes', true], ['cold-no', false]]) {
    h.tick(1); issue3bf(h, 0, id); assert.equal(ack3bf(h, 0, id, active), true);
    assert.deepEqual([r.status, r.commandStatus, r.evacConfirmed, r.buzzerActive, r.evacuating],
      ['UNKNOWN', 'applied', null, null, false]);
    deny3bf(h);
  }
  safe3bg(h, 'ON'); held3bg(h);
  h.tick(1); issue3bf(h, 0, 'online-no'); assert.equal(ack3bf(h, 0, 'online-no', false), true);
  assert.equal(r.evacConfirmed, false); open3bg(h);
});
