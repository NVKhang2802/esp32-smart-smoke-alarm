// nodered/tests/flow_integration.test.js
// Flow-level integration test validating the actual flows_smoke_detector.json
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const flowPath = path.resolve(__dirname, '../flows_smoke_detector.json');
const flowJson = JSON.parse(fs.readFileSync(flowPath, 'utf8'));

// Build indexed map of nodes by ID
const nodeMap = new Map();
flowJson.forEach(n => nodeMap.set(n.id, n));

function createMockContext() {
  const store = {};
  return {
    get: (k) => store[k],
    set: (k, v) => { store[k] = v; },
    _store: store
  };
}

function runNodeFunction(node, msg, flowCtx, nodeCtx = {}) {
  assert.ok(node && typeof node.func === 'string', 'expected an exported function node');
  const fn = new Function('msg', 'flow', 'node', 'env', node.func);
  return fn(msg, flowCtx, {
    warn: () => {},
    error: () => {},
    send: () => {},
    ...nodeCtx
  }, { get: () => undefined });
}

test('FLOW-01: Structural wiring verification of flows_smoke_detector.json', () => {
  const authNode = nodeMap.get('fn_auth_service');
  assert.ok(authNode, 'fn_auth_service must exist');
  assert.equal(authNode.outputs, 2, 'separate auth response and safe audit outputs');

  const alarmNode = nodeMap.get('fn_parse_alarm');
  assert.ok(alarmNode, 'fn_parse_alarm must exist');
  assert.ok(alarmNode.func.includes("ALARM_EVENT"), 'fn_parse_alarm must set ALARM_EVENT');
  assert.ok(alarmNode.wires[0].includes('fn_core_fsm_engine'), 'actual alarm route must reach the engine');

  const keepAliveNode = nodeMap.get('fn_parse_keepalive');
  assert.ok(keepAliveNode, 'fn_parse_keepalive must exist');
  assert.ok(keepAliveNode.func.includes("KEEP_ALIVE"), 'fn_parse_keepalive must set KEEP_ALIVE');

  const schedInject = nodeMap.get('inject_scheduler_1m');
  assert.ok(schedInject, 'inject_scheduler_1m must exist');
  assert.equal(schedInject.repeat, '60', 'Scheduler must repeat every 60s');
  assert.deepEqual(schedInject.wires[0], ['fn_scheduler_tick']);

  const schedTick = nodeMap.get('fn_scheduler_tick');
  assert.ok(schedTick, 'fn_scheduler_tick must exist');
  assert.ok(schedTick.wires[0].includes('fn_command_dispatcher'));

  const coreEngine = nodeMap.get('fn_core_fsm_engine');
  assert.ok(coreEngine, 'fn_core_fsm_engine must exist');
  assert.equal(coreEngine.outputs, 4);
  assert.ok(coreEngine.wires[0].includes('fn_command_dispatcher'));
  assert.ok(coreEngine.wires[1].includes('fn_audit_logger'));
  assert.ok(coreEngine.wires[2].includes('fn_ui_dashboard_adapter'));
  assert.ok(coreEngine.wires[3].includes('fn_alert_dispatcher'));
});

test('FLOW-02: Auth populates fleet topology & Core Engine generates hierarchical V2 topics', () => {
  const flowCtx = createMockContext();
  const authNode = nodeMap.get('fn_auth_service');
  const coreEngine = nodeMap.get('fn_core_fsm_engine');
  const cmdDispatcher = nodeMap.get('fn_command_dispatcher');

  // Authenticate ESP32_SMOKE_N09_A01
  const authReqA01 = {
    payload: {
      device_id: 'ESP32_SMOKE_N09_A01',
      mac_address: '24:6F:28:AB:CD:10',
      secret_token: TEST_AUTH_TOKEN
    }
  };
  const [authResp1] = runNodeFunction(authNode, authReqA01, flowCtx);
  assert.equal(authResp1.topic, 'Nhom09/smoke/v2/auth/response/ESP32_SMOKE_N09_A01');
  const payload1 = JSON.parse(authResp1.payload);
  assert.equal(payload1.status, 'PASS');

  // Check flow context fleet has topology
  const fleet = flowCtx.get('fleet');
  assert.ok(fleet['ESP32_SMOKE_N09_A01']);
  assert.deepEqual(fleet['ESP32_SMOKE_N09_A01'].topology, {
    building: 'HUIT_A',
    floor: 'F03',
    room: 'P302',
    zone: 'Phòng Lab IoT'
  });

  // Authenticate ESP32_SMOKE_N09_A02
  const authReqA02 = {
    payload: {
      device_id: 'ESP32_SMOKE_N09_A02',
      mac_address: '24:6F:28:AB:CD:20',
      secret_token: TEST_AUTH_TOKEN
    }
  };
  runNodeFunction(authNode, authReqA02, flowCtx);

  // Send high smoke telemetry (650 PPM, temp 52.0 C) from A01 to trigger Rule 1 and Rule 5
  const parseTelemetryNode = nodeMap.get('fn_parse_telemetry');
  const telemetryMsg = runNodeFunction(parseTelemetryNode, {
    payload: {
      device_id: 'ESP32_SMOKE_N09_A01',
      mq2_ppm: 650.0,
      temp: 52.0,
      hum: 58.5,
      fsm_state: 'SAFE',
      uptime_s: 100
    }
  }, flowCtx);

  assert.equal(telemetryMsg.eventType, 'TELEMETRY');
  assert.equal(telemetryMsg.hum, 58.5);

  const [cmds, logs, dashboard, alert] = runNodeFunction(coreEngine, telemetryMsg, flowCtx);

  // Check dashboard carries humidity
  assert.ok(dashboard);
  assert.equal(dashboard.payload.hum, 58.5);

  // Check Rule 5 cross-zone broadcast generated a valid V2 command for A02
  assert.ok(cmds && cmds.length >= 2, 'Should emit fan command for A01 and cross-zone for A02');
  const crossCmd = cmds.find(c => c.topic.includes('ESP32_SMOKE_N09_A02'));
  assert.ok(crossCmd, 'Should have cross-zone evacuation command for ESP32_SMOKE_N09_A02');
  assert.equal(crossCmd.topic, 'Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/buzzer');

  // Verify command dispatcher accepts topic without wildcard errors
  const dispatched = runNodeFunction(cmdDispatcher, crossCmd, flowCtx);
  assert.ok(dispatched, 'Command dispatcher must pass valid hierarchical topic');
  assert.equal(dispatched.topic, 'Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/buzzer');
});

test('FLOW-03: Scheduler changes DAY/NIGHT deterministically; only a matching ACK applies thresholds', (t) => {
  let now;
  t.mock.method(Date, 'now', () => now);
  const ctx = createMockContext();
  installFleet(ctx);
  for (const [clock, mode, alarm, safe] of [[23, 'NIGHT', 350, 262.5], [14, 'DAY', 400, 300]]) {
    now = Date.parse('2026-01-03T' + clock + ':00:00+07:00');
    const commands = invoke('fn_scheduler_tick', {}, ctx)[0];
    assert.equal(commands.length, 4);
    const station1 = commands.filter(c => JSON.parse(c.payload).device_id === id('A01'));
    assert.equal(station1.length, 2);
    const cmd = JSON.parse(station1[0].payload);
    assert.equal(cmd.mode, mode);
    assert.equal(cmd.cmd_id, JSON.parse(station1[1].payload).cmd_id);
    assert.equal(ctx.get('schedulerByDevice')[id('A01')].state, 'pending');
    const f = fixture('ack-fixture-' + mode + '-A01');
    const ack = { ...f.payload, cmd_id: cmd.cmd_id };
    toEngine('fn_parse_status', { topic: route(f.topic), payload: JSON.stringify(ack) }, ctx);
    const state = ctx.get('schedulerByDevice')[id('A01')];
    assert.equal(state.state, 'applied');
    assert.deepEqual([state.applied.mode, state.applied.alarmTh, state.applied.safeTh], [mode, alarm, safe]);
    assert.deepEqual([ctx.get('fleet')[id('A01')].alarmTh, ctx.get('fleet')[id('A01')].safeTh], [alarm, safe]);
    assert.equal(invoke('fn_scheduler_tick', {}, ctx), null, 'no repeated command inside same schedule');
  }
});

test('FLOW-04: Alarm and keep-alive parsers deduplicate rapid duplicate payloads', () => {
  const flowCtx = createMockContext();
  const parseAlarm = nodeMap.get('fn_parse_alarm');
  const parseKeepAlive = nodeMap.get('fn_parse_keepalive');

  const alarmPayload = {
    device_id: 'ESP32_SMOKE_N09_A01',
    event: 'SMOKE_ALERT',
    ppm: 450,
    uptime_s: 120
  };

  const m1 = runNodeFunction(parseAlarm, { payload: alarmPayload }, flowCtx);
  assert.ok(m1, 'First alarm event must pass');
  assert.equal(m1.eventType, 'ALARM_EVENT');

  const m2 = runNodeFunction(parseAlarm, { payload: alarmPayload }, flowCtx);
  assert.equal(m2, null, 'Duplicate alarm event within 5s must be suppressed');

  const kaPayload = {
    device_id: 'ESP32_SMOKE_N09_A01',
    uptime_sec: 120,
    free_heap_bytes: 180000
  };

  const k1 = runNodeFunction(parseKeepAlive, { payload: kaPayload }, flowCtx);
  assert.ok(k1, 'First keep-alive must pass');
  assert.equal(k1.eventType, 'KEEP_ALIVE');

  const k2 = runNodeFunction(parseKeepAlive, { payload: kaPayload }, flowCtx);
  assert.equal(k2, null, 'Duplicate keep-alive within 5s must be suppressed');
});

// Exercise the exact code shipped in the JSON export (not a reimplementation).
// No MQTT/HTTP/Telegram nodes or credentials are loaded by this runner.
const TEST_AUTH_TOKEN = 'HUIT_IOT_SECURE_TOKEN_N09'; // pre-existing local flow test credential
const contract = require('../../tests/fixtures/mqtt_contract_v2_fixtures.json');
const shortIds = Object.keys(contract.stations);
const id = (station) => contract.stations[station].device_id;
function fixture(name) {
  const f = contract.messages.find(x => x.id === name);
  assert.ok(f, 'missing fixture: ' + name);
  return f;
}
function route(label) {
  const [root, ...rest] = label.split('/');
  const base = root.startsWith('D:') ? contract.routes.D
    .replace('{room}', contract.stations[root.slice(2)].room).replace('{device_id}', id(root.slice(2))) : contract.routes[root];
  assert.ok(base, 'unknown route label ' + label);
  return [base, ...rest].join('/');
}
function wire(name, goldenBytes) {
  const f = fixture(name);
  if (goldenBytes !== undefined) {
    assert.equal(typeof f.wire_utf8, 'string', name + ' must use original formatter bytes');
    assert.equal(Buffer.byteLength(f.wire_utf8), goldenBytes);
  }
  return { topic: route(f.topic), payload: f.wire_utf8 ?? JSON.stringify(f.payload) };
}
function invoke(key, msg, ctx, hooks) {
  return runNodeFunction(nodeMap.get(key), msg, ctx, hooks);
}
function toEngine(parser, msg, ctx) {
  const parsed = invoke(parser, msg, ctx);
  if (parsed == null) return null;
  return invoke('fn_core_fsm_engine', parsed, ctx);
}
function installFleet(ctx) {
  ctx.set('fleet', Object.fromEntries(shortIds.map(s => [id(s), {
    deviceId: id(s), topology: { building: 'HUIT_A', floor: 'F03', room: contract.stations[s].room },
    lastSeen: Date.now(), status: 'ONLINE', effective: 'SAFE', deviceState: 'SAFE', alarmTh: 400, safeTh: 300
  }])));
}
function verifyCommand(msg, ctx) {
  assert.equal(typeof msg.payload, 'string');
  assert.ok(Buffer.byteLength(msg.payload) <= 432, 'payload byte budget exceeded');
  assert.ok(Buffer.byteLength(msg.topic) <= 72, 'topic byte budget exceeded');
  assert.doesNotMatch(msg.topic, /[+#]/);
  const accepted = invoke('fn_command_dispatcher', { ...msg }, ctx);
  assert.ok(accepted, 'own dispatcher rejected a generated command: ' + msg.topic);
  assert.equal(accepted.topic, msg.topic);
  const p = JSON.parse(msg.payload);
  assert.match(p.cmd_id, /^[A-Za-z0-9._:-]{1,48}$/);
  assert.equal(p.schema_ver, 2);
  assert.ok(shortIds.some(s => id(s) === p.device_id), 'unknown command target');
  return p;
}

test('Golden onset/recovery V1+V2: immediate single alarm, then COOLDOWN without CRITICAL', () => {
  for (const order of [['v1', 'v2'], ['v2', 'v1']]) {
    const ctx = createMockContext();
    const first = toEngine('fn_parse_alarm', wire('SMOKE_ALARM-' + order[0], 296), ctx);
    assert.equal(ctx.get('fleet')[id('A01')].effective, 'ALARM');
    assert.deepEqual(first[3].map(x => x.payload.deviceId), [id('A01')]);
    assert.ok(first[1].payload.some(x => x.level === 'CRITICAL' && x.event === 'SMOKE_ALARM'));
    assert.equal(toEngine('fn_parse_alarm', wire('SMOKE_ALARM-' + order[1], 296), ctx), null);
    const telemetry = { ...fixture('rule1-telemetry').payload, boot_id: '1A2B3C4D', uptime_s: 23 };
    const subsequent = toEngine('fn_parse_telemetry', { topic: route('D:A01/telemetry'), payload: telemetry }, ctx);
    assert.equal((subsequent[3] || []).length, 0, 'telemetry must not repeat an onset notification');
    assert.ok((subsequent[0] || []).some(c => c.topic.endsWith('/cmd/fan')), 'event-first onset must not swallow local automation');
    const recovery = toEngine('fn_parse_alarm', wire('SMOKE_SAFE-' + order[1], 304), ctx);
    assert.equal(ctx.get('fleet')[id('A01')].effective, 'COOLDOWN');
    assert.equal((recovery[3] || []).filter(x => /CRITICAL/i.test(x.payload.level || x.payload.severity || x.payload.text)).length, 0);
    assert.equal((recovery[1]?.payload || []).filter(x => x.level === 'CRITICAL').length, 0);
    assert.ok(recovery[1].payload.some(x => x.level === 'INFO' && x.event === 'SMOKE_SAFE'));
    assert.equal(toEngine('fn_parse_alarm', wire('SMOKE_SAFE-' + order[0], 304), ctx), null);
  }
});

test('Rule 1/2 are local auto commands; Rule 5 evacuation targets only the same building and floor', () => {
  for (const [ppm, temp] of [[480, 52], [480, 30], [610, 52], [600, 52]]) {
    const ctx = createMockContext();
    installFleet(ctx);
    for (const [key, building, floor] of [['ELSEWHERE', 'HUIT_B', 'F03'], ['UPSTAIRS', 'HUIT_A', 'F04']])
      ctx.get('fleet')[key] = { deviceId: key, topology: { building, floor, room: 'P301' } };
    const src = fixture('rule5-telemetry');
    const out = toEngine('fn_parse_telemetry', {topic: route(src.topic), payload: { ...src.payload, mq2_ppm: ppm, temp }}, ctx);
    const commands = out[0], sent = commands.map(c => verifyCommand(c, ctx));
    assert.equal(new Set(sent.map(p => p.cmd_id)).size, sent.length);
    const fan = commands.filter(c => c.topic.endsWith('/cmd/fan'));
    assert.equal(fan.length, 1);
    assert.equal(fan[0].topic, route('D:A01/cmd/fan'));
    const f = JSON.parse(fan[0].payload);
    assert.deepEqual([f.action, f.source_mode, f.device_id, f.reason], ['ON','auto',id('A01'), temp >= 50 ? 'RULE_1_REAL_FIRE' : 'RULE_2_LOW_HEAT_SMOKE']);
    const local = commands.filter(c => c.topic === route('D:A01/cmd/buzzer'));
    assert.equal(local.length, temp >= 50 ? 1 : 0);
    if (local.length) {
      const p = JSON.parse(local[0].payload);
      assert.equal(p.action, 'UNMUTE');
      assert.deepEqual([p.reason,p.device_id], ['RULE_1_REAL_FIRE',id('A01')]);
      assert.notEqual(p.cmd_class, 'CMD-ZONE-EVACUATION');
      assert.equal(p.source_mode, 'auto');
    }
    const cross = commands.filter(c => c.topic.endsWith('/cmd/buzzer') && c.topic !== route('D:A01/cmd/buzzer'));
    assert.deepEqual(cross.map(c => c.topic).sort(), ppm > 600 ? ['A02','A03'].map(s => route('D:' + s + '/cmd/buzzer')) : []);
    for (const c of cross) {
      const p = JSON.parse(c.payload);
      assert.deepEqual([p.action,p.cmd_class,p.source_mode,p.reason,p.origin_device_id],
        ['EVAC','CMD-ZONE-EVACUATION','auto','RULE_5_CROSS_ZONE',id('A01')]);
      assert.ok(c.topic.endsWith('/' + p.device_id + '/cmd/buzzer'));
    }
  }
});

test('Presence is per device: lowercase birth/will, no middleware or raw anonymous LWT attribution', () => {
  const ctx = createMockContext();
  installFleet(ctx);
  const raw = (topic, payload) => invoke('fn_parse_lwt', { topic: route(topic), payload }, ctx);
  toEngine('fn_parse_lwt', wire('lwt-shared-A02'), ctx);
  assert.deepEqual(shortIds.map(s => ctx.get('fleet')[id(s)].status), ['ONLINE','OFFLINE','ONLINE']);
  toEngine('fn_parse_lwt', wire('birth-shared-A02'), ctx);
  assert.equal(ctx.get('fleet')[id('A02')].status, 'ONLINE');
  for (const name of ['middleware-birth','middleware-will','middleware-close'])
    assert.equal(invoke('fn_parse_lwt', wire(name), ctx), null);
  for (const p of ['offline', 'online']) assert.equal(raw('L/lwt', p)?.deviceId ?? null, null);
  const lwt = nodeMap.get('mqtt_in_lwt'), broker = nodeMap.get(lwt.broker);
  assert.equal(lwt.topic, route('L/lwt'));
  for (const key of ['birthTopic', 'closeTopic', 'willTopic']) assert.equal(broker[key], route('L/middleware/status'));
});

test('Auth PASS byte budget and credential redaction on logs, dashboard, heartbeat, notices', () => {
  const ctx = createMockContext(), calls = [];
  const hooks = Object.fromEntries(['warn','error','log','send'].map(k => [k, (...args) => calls.push(args)]));
  const sensitive = [TEST_AUTH_TOKEN, 'PRIVATE-SENTINEL-NOT-FOR-OUTPUT'];
  const assertSafe = (value) => {
    const text = JSON.stringify(value) || '';
    assert.ok(!/session_?key|secret_?token/i.test(text), 'credential field present on a non-auth output');
    assert.ok(!sensitive.some(s => text.includes(s)), 'credential value present on a non-auth output');
  };
  ctx.set('activeSchedule', 'NIGHT');
  for (const [i, s] of shortIds.entries()) {
    const [response, log] = invoke('fn_auth_service', { topic: route('G/auth/request'), payload: {
      device_id: id(s), mac_address: '24:6F:28:AB:CD:' + (10*(i+1)), secret_token: TEST_AUTH_TOKEN
    } }, ctx, hooks);
    assert.equal(response.topic, route('G/auth/response/' + id(s)));
    assert.ok(Buffer.byteLength(response.topic) <= 72 && Buffer.byteLength(response.payload) <= 432);
    const pass = JSON.parse(response.payload);
    assert.equal(pass.status, 'PASS');
    assert.ok(typeof pass.session_key === 'string' && pass.session_key.length > 0);
    sensitive.push(pass.session_key);
    assert.deepEqual([pass.config.alarm_threshold_ppm, pass.config.safe_threshold_ppm], [350, 262.5]);
    assertSafe(log);
    const heartbeat = fixture('heartbeat-' + s);
    const clean = invoke('fn_parse_keepalive', {topic: route(heartbeat.topic), payload: {
      ...heartbeat.payload, secret_token: TEST_AUTH_TOKEN, session_key: sensitive[1]
    }}, ctx, hooks);
    assert.ok(clean);
    assertSafe(clean);
    assertSafe(invoke('fn_core_fsm_engine', clean, ctx, hooks));
  }
  // A persistent Node-RED context can still contain a sessionKey left by an older deployment.
  ctx.get('fleet')[id('A01')].sessionKey = sensitive[1];
  const alertOut = toEngine('fn_parse_alarm', wire('SMOKE_ALARM-v1', 296), ctx);
  assertSafe(alertOut);
  for (const msg of alertOut[3] || []) {
    const dispatched = invoke('fn_alert_dispatcher', msg, ctx, hooks);
    assert.equal(dispatched[0], null);
    assertSafe(dispatched[1]);
  }
  assertSafe(calls);
});

test('History: flat 306B on both routes, old anonymous, envelopes, conflicts and exact uint64', () => {
  const ctx = createMockContext();
  installFleet(ctx);
  const live = structuredClone(ctx.get('fleet'));
  const restore = msg => {
    const out = toEngine('fn_parse_history_sync', msg, ctx);
    if (out) {
      assert.equal(out[0], null, 'history is never a producer of commands');
      assert.equal(out[2], null, 'history is not a live snapshot');
      assert.equal(out[3], null, 'history cannot raise alarm');
    }
    assert.deepEqual(ctx.get('fleet'), live, 'history changed live state or lastSeen');
    return out;
  };
  const original = wire('history-flat', 306);
  const first = restore({ ...original });
  const duplicate = restore({ ...original, topic: route('D:A02/history/sync') });
  const a02 = () => ctx.get('deviceHistory')[id('A02')];
  assert.equal(a02().length, 1);
  assert.equal(a02()[0].event_id, fixture('history-flat').payload.event_id);
  const counts = out => out[1].payload.map(({event, restored, duplicates, unattributed}) =>
    [event, restored, duplicates, unattributed]);
  assert.deepEqual(counts(first), [['OFFLINE_SYNC_RECEIVED',1,0,0]]);
  assert.deepEqual(counts(duplicate), [['OFFLINE_SYNC_RECEIVED',0,1,0]]);
  assert.deepEqual(counts(restore(wire('history-legacy-anonymous'))), [['OFFLINE_SYNC_RECEIVED',1,0,1]]);
  assert.equal(ctx.get('unattributedHistory').length, 1);
  assert.equal(ctx.get('deviceHistory')[id('A01')]?.length || 0, 0);
  const p = fixture('history-batch-1').payload;
  const other = { ...p.records[0], seq: '9007199254740993', sync_seq: 22, event_id: 'offline-event-large-1' };
  const next = { ...other, seq: '9007199254740994', sync_seq: 23, event_id: 'offline-event-large-2' };
  // One small envelope with two records; both fit the application byte limit.
  const compact = r => ({ device_id: r.device_id, boot_id: r.boot_id, seq: r.seq,
    event_id: r.event_id, type: 'TELEMETRY', mq2_ppm: 190 });
  const group = JSON.stringify({device_id:id('A02'), records:[compact(other),compact(next)]});
  assert.ok(Buffer.byteLength(group) <= 432);
  restore({topic:route('D:A02/history/sync'),payload:group});
  assert.equal(a02().length, 3, 'all records in the envelope were retained');
  assert.deepEqual(a02().map(r => r.seq).filter(s => [other.seq,next.seq].includes(s)).sort(), [other.seq,next.seq]);
  const snap = structuredClone(ctx.get('deviceHistory'));
  assert.equal(restore({...original, topic:route('D:A03/history/sync')}), null);
  assert.deepEqual(ctx.get('deviceHistory'), snap);
  assert.equal(ctx.get('unattributedHistory').length, 1);
});

test('Fleet scheduler: four publications per transition, local echo is not confirmation, each ACK isolated', (t) => {
  let now = Date.parse('2026-03-12T21:59:59+07:00');
  t.mock.method(Date, 'now', () => now);
  const ctx = createMockContext();
  installFleet(ctx);
  const pending = s => ctx.get('pendingCommands')[id(s)];
  const state = s => ctx.get('schedulerByDevice')[id(s)];
  const ack = msg => toEngine('fn_parse_status', msg, ctx);
  const prior = new Set();
  const emit = (mode) => {
    const packets = invoke('fn_scheduler_tick', {}, ctx)[0];
    assert.deepEqual(packets.map(m => m.topic).sort(), [...shortIds.map(s => route('D:' + s + '/cmd/scheduler')),route('L/cmd/scheduler')].sort());
    const ids = new Set();
    for (const packet of packets) {
      const p = verifyCommand(packet, ctx);
      assert.equal(p.mode, mode); assert.equal(p.source_mode, 'auto');
      assert.equal(pending(p.device_id.slice(-3))[p.cmd_id].cmd, 'cmd_scheduler');
      assert.ok(!prior.has(p.cmd_id), 'successive transitions must not reuse a cmd_id');
      ids.add(p.cmd_id);
      toEngine('fn_parse_scheduler', {...packet}, ctx);
      toEngine('fn_parse_scheduler', {topic:packet.topic, payload:packet.payload}, ctx);
    }
    assert.equal(ids.size, 3);
    ids.forEach(n => prior.add(n));
    assert.deepEqual(shortIds.map(s => state(s).state), ['pending','pending','pending']);
    return Object.fromEntries(shortIds.map(s => [s, JSON.parse(packets.find(p => p.topic === route('D:' + s + '/cmd/scheduler')).payload).cmd_id]));
  };
  const day = emit('DAY');
  now += 1000; // exactly 22:00 local
  const night = emit('NIGHT');
  const original = wire('ack-fixture-NIGHT-A01', 359);
  const encode = (station, override) => {
    const p = JSON.parse(original.payload);
    return {topic:route('D:' + station + '/status'), payload: JSON.stringify({...p, device_id:id(station), cmd_id:night[station], ...override})};
  };
  const view = () => shortIds.map(s => state(s).state);
  // The formatter's frozen ACK ID cannot equal a newly minted scheduler ID.
  // Bind the real pending window to that captured packet; do NOT rewrite its wire bytes.
  const recorded = JSON.parse(original.payload).cmd_id;
  pending('A01')[recorded] = pending('A01')[night.A01];
  delete pending('A01')[night.A01];
  const bad = [
    encode('A01', {cmd_id:recorded + '-suffix'}), encode('A01', {cmd_id:recorded.slice(0,-1)}),
    encode('A01', {cmd_id:day.A01}), encode('A02', {cmd_id:recorded}), encode('A01', {cmd_id:recorded, cmd:'cmd_fan'}),
    encode('A01', {cmd_id:undefined}), {...original,topic:route('D:A03/status')}, wire('ack-legacy-uncorrelated'),
    {topic:route('L/status'),payload:JSON.stringify({...JSON.parse(original.payload),cmd:'system',detail:'ONLINE_READY'})}
  ];
  for (const msg of bad) { ack(msg); assert.deepEqual(view(), ['pending','pending','pending']); }
  // Simultaneous auth/config reports and telemetry are observations, not scheduler confirmations.
  ack(wire('auth-ack-locked-night', 315));
  assert.deepEqual([state('A01').observed.source,state('A01').observed.mode,state('A01').observed.alarmTh,state('A01').observed.safeTh],
    ['AUTH_PASS','NIGHT',350,262.5]);
  assert.equal(state('A01').state,'pending');
  toEngine('fn_parse_telemetry', wire('telemetry-locked-night', 236), ctx);
  assert.deepEqual(view(), ['pending','pending','pending']);
  assert.equal(state('A01').applied, null);
  assert.deepEqual([state('A01').observed.mode, state('A01').observed.alarmTh,state('A01').observed.safeTh], ['NIGHT',350,262.5]);
  ack(original);
  assert.deepEqual(view(), ['applied','pending','pending']);
  assert.deepEqual([state('A01').applied.mode,state('A01').applied.alarmTh,state('A01').applied.safeTh], ['NIGHT',350,262.5]);
  ack({...original,topic:route('L/status')});
  assert.deepEqual(view(), ['applied','pending','pending']);
  ack(encode('A02', {})); assert.deepEqual(view(), ['applied','applied','pending']);
  ack(encode('A03', {})); assert.deepEqual(view(), ['applied','applied','applied']);
  now = Date.parse('2026-03-13T06:00:00+07:00');
  emit('DAY');
});

test('Scheduler ACK rejection and expired windows never become applied', (t) => {
  let now = Date.parse('2026-03-12T22:00:00+07:00');
  t.mock.method(Date, 'now', () => now);
  for (const result of ['REJECTED_SAFETY_LOCK','REJECTED_BAD_PAYLOAD','REJECTED_UNKNOWN_ACTION','LATE','NO_ACK']) {
    const ctx = createMockContext();
    installFleet(ctx);
    invoke('fn_scheduler_tick', {}, ctx);
    const key = Object.keys(ctx.get('pendingCommands')[id('A01')])[0];
    const entry = ctx.get('pendingCommands')[id('A01')][key];
    const success = {...fixture('ack-fixture-NIGHT-A01').payload, cmd_id:key};
    const send = payload => toEngine('fn_parse_status', {topic:route('D:A01/status'),payload:JSON.stringify(payload)},ctx);
    const state = () => ctx.get('schedulerByDevice')[id('A01')];
    if (result.startsWith('REJECTED')) {
      send({...success,result,detail:fixture('ack-fixture-blocked-fan').payload.detail});
      assert.equal(state().state,'rejected');
    } else {
      now = entry.deadlineMs + 1;
      if (result === 'NO_ACK') invoke('fn_core_fsm_engine', {eventType:'WATCHDOG_TICK'},ctx);
      else send(success);
      assert.equal(state().state,'unconfirmed');
    }
    assert.equal(state().applied,null);
    send(success);
    assert.notEqual(state().state,'applied','a terminal window must not be revived');
  }
});

test('Reconnect: new station uptime must not silence a real alarm after an unobserved disconnect', (t) => {
  let now = Date.parse('2026-03-12T08:00:00+07:00');
  t.mock.method(Date, 'now', () => now);
  const ctx = createMockContext();
  installFleet(ctx);
  const packet = (uptime_s, mq2_ppm, fsm_state) => ({topic:route('D:A01/telemetry'), payload:{
    device_id:id('A01'), uptime_s, mq2_ppm, fsm_state, mq2_valid:true, temp:30, dht_valid:true
  }});
  toEngine('fn_parse_telemetry',packet(5000,180,'SAFE'),ctx);
  // Firmware sends named birth first, then requests auth. An intermediary need
  // not have received the previous disconnect (L/lwt has only one retained slot).
  now += 10000;
  toEngine('fn_parse_lwt',{...wire('birth-shared-A01'),retain:false},ctx);
  const [auth] = invoke('fn_auth_service',{topic:route('G/auth/request'),payload:{
    device_id:id('A01'), mac_address:'24:6F:28:AB:CD:10', secret_token:TEST_AUTH_TOKEN
  }},ctx);
  assert.ok(JSON.parse(auth.payload).status === 'PASS');
  now += 2000;
  const first = toEngine('fn_parse_telemetry',packet(2,475,'ALARM'),ctx);
  assert.ok(first, 'stale uptime from the first boot discarded valid new-boot smoke');
  assert.equal(ctx.get('fleet')[id('A01')].effective,'ALARM');
  assert.deepEqual(first[3].map(m => m.payload.deviceId), [id('A01')]);
  now += 1000;
  toEngine('fn_parse_telemetry',packet(4998,140,'SAFE'),ctx); // late snapshot from the old boot
  assert.equal(ctx.get('fleet')[id('A01')].effective,'ALARM');
});

test('Firmware WARNING remains visible between SAFE and ALARM; no smoke command or alert', () => {
  const ctx = createMockContext(), f = fixture('telemetry-A01-v1');
  const out = toEngine('fn_parse_telemetry', {topic:route(f.topic),payload:{
    ...f.payload, mq2_ppm:330, fsm_state:'WARNING'
  }},ctx);
  assert.equal(out[0],null); assert.equal(out[3],null);
  assert.equal(ctx.get('fleet')[id('A01')].effective,'WARNING');
  assert.equal(out[2].payload.fsmState,'WARNING');
});

test('History: fallback identity uses all uint64 digits and enforces the per-station retention bound', () => {
  const ctx = createMockContext();
  installFleet(ctx);
  const live = structuredClone(ctx.get('fleet'));
  const send = (station, seq, topic) => toEngine('fn_parse_history_sync', {topic:route(topic),payload:JSON.stringify({
    boot_id:'A1B2C3D4', device_id:id(station), seq, type:'TELEMETRY', state:'ALARM', mq2_ppm:899
  })},ctx);
  // No event_id: these two decimal strings alias as JS Numbers, yet are distinct records.
  for (const seq of ['9007199254740992','9007199254740993']) {
    const first = send('A02',seq,'D:A02/history/sync'), repeat = send('A02',seq,'L/history/sync');
    assert.equal(first[1].payload[0].restored,1);
    assert.equal(repeat[1].payload[0].duplicates,1);
  }
  assert.deepEqual(ctx.get('deviceHistory')[id('A02')].map(x => x.seq), ['9007199254740992','9007199254740993']);
  send('A03','1','D:A03/history/sync');
  for (let seq=1;seq<=201;seq++) send('A02',String(seq),'D:A02/history/sync');
  const retained = ctx.get('deviceHistory');
  assert.equal(retained[id('A02')].length,200);
  assert.deepEqual([retained[id('A02')][0].seq,retained[id('A02')].at(-1).seq],['2','201']);
  assert.equal(retained[id('A03')].length,1);
  assert.deepEqual(ctx.get('fleet'),live);
});

test('Alarm reader preserves formatter identity and metadata, rejects contradictory routes, separates SENSOR_FAULT', () => {
  const ctx = createMockContext();
  const f = wire('SMOKE_ALARM-v2',296);
  assert.equal(invoke('fn_parse_alarm',{...f,topic:route('D:A03/event/alarm')},ctx),null);
  const a = invoke('fn_parse_alarm',f,ctx);
  const source = JSON.parse(f.payload);
  assert.deepEqual([a.normalizedEvent,a.eventName,a.bootId,a.seq,a.eventId,a.schemaVer,a.severity,a.ppm,a.threshold,a.text],
    ['SMOKE_ALARM','SMOKE_ALARM',source.boot_id,String(source.seq),source.event_id,source.schema_ver,source.severity,source.ppm,source.threshold,source.msg]);
  const bad = toEngine('fn_parse_alarm',wire('sensor-fault'),ctx);
  assert.equal(ctx.get('fleet')[id('A01')].effective,'FAULT');
  assert.equal(bad[0],null); assert.equal(bad[3],null);
  assert.ok(bad[1].payload.some(x=>x.event==='SENSOR_FAULT' && x.level!=='CRITICAL'));
});

// Phase 3AB: execute exported parser -> engine -> adapter/dispatcher, not a recreated UI.
function sample3ab(ctx, uptime_s, fsm_state, mq2_ppm, extra = {}) {
  return toEngine('fn_parse_telemetry', { topic: route('D:A01/telemetry'), payload: {
    device_id: id('A01'), uptime_s, fsm_state, mq2_ppm, mq2_valid: mq2_ppm !== null,
    dht_valid: false, temp: null, hum: null, ...extra
  } }, ctx);
}
function checkUi3ab(ctx, out, state, values, flags) {
  const ui = nodeMap.get('fn_ui_dashboard_adapter');
  assert.equal(ui.outputs, 5);
  assert.deepEqual(ui.wires, [['ui_gauge_smoke','ui_chart_trends'],['ui_gauge_temp','ui_chart_trends'],
    ['ui_gauge_hum'],['ui_text_fsm_state'],['debug_dashboard_state']]);
  const proj = out[2].payload, ports = invoke(ui.id, out[2], ctx);
  assert.deepEqual([proj.ppm,proj.temp,proj.hum], values);
  assert.deepEqual([proj.mq2Valid,proj.dhtValid], flags);
  assert.deepEqual([proj.fsmState,proj.state], [state,state]);
  assert.equal(ports.length, 5);
  values.forEach((v, i) => {
    if (v === null) assert.equal(ports[i], null, 'suppress entire output port ' + (i+1));
    else { assert.equal(ports[i].payload, v); assert.equal(typeof ports[i].payload, 'number'); }
  });
  assert.equal(ports[3].payload.split(' · ')[0], state, 'visible text on actual ui_text wire');
  assert.equal(ports[4].payload.fsmState, state);
}
function oneSmoke3ab(ctx, out) {
  assert.ok(out);
  assert.equal(out[0], null, 'a latch without over-threshold evidence cannot issue actuator commands');
  assert.equal(out[1].payload.filter(x => x.level === 'CRITICAL').length, 1);
  assert.ok(out[1].payload.some(x => x.level === 'CRITICAL' &&
    ['SMOKE_ALARM','SMOKE_ALARM_OBSERVED'].includes(x.event) && x.deviceId === id('A01')));
  assert.deepEqual(out[3].map(n => n.payload.deviceId), [id('A01')]);
  const [http, notice] = invoke('fn_alert_dispatcher', out[3][0], ctx);
  assert.equal(http, null);
  assert.ok(notice.payload.includes(id('A01')));
}
function alarmVariant3ab(ctx, kind, u, seq, boot = '1A2B3C4D') {
  const base = wire(kind + '-v2');
  const payload = { ...JSON.parse(base.payload), uptime_s: u, boot_id: boot, seq,
    event_id: id('A01') + '-' + boot + '-' + seq };
  return toEngine('fn_parse_alarm', {topic: base.topic, payload}, ctx);
}

test('3AB export UI: empty, keepalive-only and auth-only have UNKNOWN and no gauge/chart messages', () => {
  const tick = ctx => invoke('fn_core_fsm_engine', {eventType:'WATCHDOG_TICK'}, ctx);
  const empty = createMockContext();
  const first = tick(empty);
  assert.deepEqual(first[2].payload.fleetList, []);
  checkUi3ab(empty, first, 'UNKNOWN', [null,null,null], [false,false]);
  const ka = createMockContext(), hb = wire('heartbeat-A01');
  checkUi3ab(ka,toEngine('fn_parse_keepalive', hb, ka),'UNKNOWN',[null,null,null],[false,false]);
  const auth = createMockContext();
  const [pass] = invoke('fn_auth_service',{topic:route('G/auth/request'),payload:{
    device_id:id('A01'),mac_address:'24:6F:28:AB:CD:10',secret_token:TEST_AUTH_TOKEN
  }},auth);
  assert.equal(JSON.parse(pass.payload).status, 'PASS');
  checkUi3ab(auth,tick(auth),'UNKNOWN',[null,null,null],[false,false]);
});

test('3AB export UI: true zero, invalid FAULT, independently valid channels and a latched ALARM', () => {
  const ctx = createMockContext();
  checkUi3ab(ctx,sample3ab(ctx,10,'SAFE',0,{dht_valid:true,temp:0,hum:0}),'SAFE',[0,0,0],[true,true]);
  checkUi3ab(ctx,sample3ab(ctx,11,'FAULT',null,{dht_valid:false,temp:28,hum:60}),'FAULT',[null,null,null],[false,false]);
  checkUi3ab(ctx,sample3ab(ctx,12,'ALARM',350),'ALARM',[350,null,null],[true,false]);
  checkUi3ab(ctx,sample3ab(ctx,13,'FAULT',null,{dht_valid:true,temp:0,hum:0}),'ALARM',[null,0,0],[false,true]);
});

test('3AB export alerts: restart inside hysteresis or invalid MQ2, delayed golden onset and mirrors notify only once', () => {
  for (const [u,ppm] of [[23,350],[25,null]]) {
    const ctx = createMockContext(), first = sample3ab(ctx,u,'ALARM',ppm);
    checkUi3ab(ctx,first,'ALARM',[ppm,null,null],[ppm !== null,false]);
    oneSmoke3ab(ctx,first);
    const station = ctx.get('fleet')[id('A01')];
    assert.deepEqual([station.alarmTh,station.safeTh,station.smokeLatched], [400,300,true]);
    assert.equal(toEngine('fn_parse_telemetry', {topic:route('L/telemetry'),payload:{
      device_id:id('A01'),uptime_s:u,fsm_state:'ALARM',mq2_ppm:ppm,mq2_valid:ppm !== null,dht_valid:false
    }},ctx), null);
    const late = toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v2',296),ctx);
    assert.ok(late, 'late same-incident onset must still register its boot/seq');
    assert.equal(late[3],null);
    assert.equal(late[0],null);
    assert.equal(toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v1',296),ctx),null);
    assert.deepEqual([station.eventBoot,station.eventSeq,station.lastLiveUptime], ['1A2B3C4D','11',u]);
    assert.equal(station.effective,'ALARM');
  }
});

test('3AB export order: newer trusted SAFE suppresses older onset; without recovery a bounded late onset notifies', () => {
  for (const [fsm,ppm,expected] of [['SAFE',180,false],['FAULT',null,true],['WARNING',350,true]]) {
    const ctx = createMockContext();
    const first = sample3ab(ctx,23,fsm,ppm);
    assert.equal(first[3],null);
    const late = toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v1',296),ctx);
    const station = ctx.get('fleet')[id('A01')];
    if (expected) {
      oneSmoke3ab(ctx,late);
      assert.equal(station.effective,'ALARM');
      assert.deepEqual([station.eventBoot,station.eventSeq], ['1A2B3C4D','11']);
    } else {
      assert.equal(late,null);
      assert.equal(station.effective,'SAFE');
      assert.ok(!station.smokeLatched);
    }
    assert.equal(station.lastLiveUptime,23, 'an older onset never moves live time backwards');
    assert.equal(toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v2',296),ctx),null);
  }
  const ctx = createMockContext();
  sample3ab(ctx,28,'FAULT',null);
  assert.equal(toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v2',296),ctx),null, 'outside 5s window');
});

test('3AB export order: stale SAFE cannot clear ALARM; genuine recovery re-arms exactly one second incident', () => {
  for (const recovery of ['golden','telemetry']) {
    const ctx = createMockContext();
    oneSmoke3ab(ctx,sample3ab(ctx,23,'ALARM',350));
    assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',20,10),null);
    const station = ctx.get('fleet')[id('A01')];
    assert.deepEqual([station.effective,station.smokeLatched,station.incidentNotified],['ALARM',true,true]);
    const clear = recovery === 'golden' ? toEngine('fn_parse_alarm',wire('SMOKE_SAFE-v1',304),ctx) :
      sample3ab(ctx,24,'COOLDOWN',260);
    assert.equal(clear[2].payload.fsmState,'COOLDOWN');
    assert.equal((clear[3] || []).length,0);
    assert.equal(station.incidentNotified,false);
    const again = alarmVariant3ab(ctx,'SMOKE_ALARM',27,14);
    oneSmoke3ab(ctx,again);
    assert.equal(sample3ab(ctx,28,'ALARM',350)[3],null);
  }
});

test('3AB export order: reject retired boot, non-advancing sequence and mirrored legacy onset', () => {
  const ctx = createMockContext();
  oneSmoke3ab(ctx,toEngine('fn_parse_alarm',wire('SMOKE_ALARM-v2',296),ctx));
  assert.ok(alarmVariant3ab(ctx,'SMOKE_SAFE',24,12));
  // New event ID but lower sequence (not filtered by parser identity cache).
  assert.equal(alarmVariant3ab(ctx,'SMOKE_ALARM',25,9),null);
  oneSmoke3ab(ctx,alarmVariant3ab(ctx,'SMOKE_ALARM',1,1,'NEWBOOT'));
  assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',26,15),null,'retired boot never clears a live incident');
  assert.equal(ctx.get('fleet')[id('A01')].effective,'ALARM');
  const legacy = createMockContext(), payload = {device_id:id('A01'),uptime_s:22,event:'SMOKE_ALERT',ppm:455};
  oneSmoke3ab(legacy,toEngine('fn_parse_alarm',{topic:route('L/event/alarm'),payload},legacy));
  assert.equal(toEngine('fn_parse_alarm',{topic:route('D:A01/event/alarm'),payload},legacy),null);
});

// The baseline must be checkpoint bytes, not today's exported functions or handwritten records.
// A checkout can read the immutable git object; an archive can supply those *same* bytes offline.
const baselineCommit3ac = '4dc8fd64b6e003316dd0c4a998b830b72e757969';
const baselineDigest3ac = '88db8abc4e9fb751979554062ca32a222e23eebfe0e11845a9343c8d23d99cac';
let baselineNodes3ac;
function old3ac(key, msg, ctx) {
  if (!baselineNodes3ac) {
    const raw = process.env.PHASE3AC_LEGACY_FLOW ? fs.readFileSync(process.env.PHASE3AC_LEGACY_FLOW) :
      require('node:child_process').execFileSync('git', ['-C', path.resolve(__dirname, '../..'),
        'show', baselineCommit3ac + ':nodered/flows_smoke_detector.json']);
    assert.equal(require('node:crypto').createHash('sha256').update(raw).digest('hex'), baselineDigest3ac);
    baselineNodes3ac = new Map(JSON.parse(raw).map(n => [n.id,n]));
  }
  return runNodeFunction(baselineNodes3ac.get(key),msg,ctx);
}
function seed3ac(ctx, parser, msg) {
  const parsed = old3ac(parser,msg,ctx);
  assert.ok(parsed);
  return old3ac('fn_core_fsm_engine',parsed,ctx);
}
const tick3ac = ctx => invoke('fn_core_fsm_engine',{eventType:'WATCHDOG_TICK'},ctx);
const record3ac = (ctx,s='A01') => ctx.get('fleet')[id(s)];
const auth3ac = (s='A01') => ({ topic:route('G/auth/request'),payload:{
  device_id:id(s),mac_address:'24:6F:28:AB:CD:10',secret_token:TEST_AUTH_TOKEN
} });
const hb3ac = (s,u) => ({topic:route('D:' + s + '/keep_alive'),payload:{
  device_id:id(s),uptime_s:u,status:'HEALTHY'
} });
const telemetry3ac = (s,state,ppm,extra={}) => ({topic:route('D:' + s + '/telemetry'),payload:{
  device_id:id(s),uptime_s:20,fsm_state:state,mq2_ppm:ppm,mq2_valid:ppm !== null,
  dht_valid:false,temp:null,hum:null,...extra
} });
function hydrate3ac(ctx, storage) {
  const candidate = createMockContext();
  Object.assign(candidate._store,storage === 'memory' ? structuredClone(ctx._store) :
    JSON.parse(JSON.stringify(ctx._store)));
  return candidate;
}
function private3ac(data, values=[]) {
  const encoded = JSON.stringify(data) || '';
  assert.ok(!/sessionKey|session_key|secret_token|contextSchema|legacyOrderUnknown|legacyOrderNative|legacyAlarmFloor|legacyLiveCandidate|sensorFault|alarmOnset|TELEGRAM_TOKEN/.test(encoded) &&
    values.every(v => typeof v !== 'string' || !encoded.includes(v)), 'private context must not escape');
}
function emptyUi3ac(ctx, out, state) {
  checkUi3ab(ctx,out,state,[null,null,null],[false,false]);
  const ports = invoke('fn_ui_dashboard_adapter',out[2],ctx);
  assert.ok(ports[3].payload.includes('N/A'));
  private3ac([out,ports]);
}
for (const storage of ['memory','json']) {
  test('3AC ' + storage + ': HEAD heartbeat-only SAFE/NaN is UNKNOWN on watchdog and next heartbeat', () => {
    const before = createMockContext();
    seed3ac(before,'fn_parse_keepalive',hb3ac('A01',7));
    const old = record3ac(before);
    assert.deepEqual([old.deviceState,old.effective,old.hum],['SAFE','SAFE',60]);
    assert.ok(Number.isNaN(old.ppm) && Number.isNaN(old.temp));
    const ctx = hydrate3ac(before,storage), d = record3ac(ctx);
    if (storage === 'memory') assert.ok(Number.isNaN(d.ppm) && Number.isNaN(d.temp));
    else assert.deepEqual([d.ppm,d.temp],[null,null]);
    emptyUi3ac(ctx,tick3ac(ctx),'UNKNOWN');
    emptyUi3ac(ctx,toEngine('fn_parse_keepalive',hb3ac('A01',8),ctx),'UNKNOWN');
    assert.deepEqual([d.contextSchema,d.lastPpm,d.status],[2,null,'ONLINE']);
  });

  test('3AC ' + storage + ': HEAD auth-only; both first readers migrate every station and scrub secrets', () => {
    const before = createMockContext();
    for (const s of ['A01','A02']) {
      const [pass] = old3ac('fn_auth_service',auth3ac(s),before);
      assert.equal(JSON.parse(pass.payload).status,'PASS');
      const old = record3ac(before,s);
      assert.ok(typeof old.sessionKey === 'string' && old.sessionKey.length > 0);
      assert.deepEqual([old.effective,old.hum,old.ppm],['SAFE',60,undefined]);
    }
    const aliases = ['3ac-test-key-a','3ac-test-key-b'];
    Object.assign(record3ac(before,'A02'),{session_key:aliases[0],secret_token:aliases[1]});
    for (const firstReader of ['watchdog','auth']) {
      const ctx = hydrate3ac(before,storage), peer = record3ac(ctx,'A02');
      const preserved = [peer.topology,peer.mac,peer.zone,peer.alarmTh,peer.safeTh,peer.lastSeen];
      const forbidden = [...aliases,TEST_AUTH_TOKEN,record3ac(ctx).sessionKey,peer.sessionKey];
      if (firstReader === 'watchdog') emptyUi3ac(ctx,tick3ac(ctx),'UNKNOWN');
      const [pass,notice] = invoke('fn_auth_service',auth3ac(),ctx);
      assert.equal(JSON.parse(pass.payload).status,'PASS'); // authorized private response, not a UI message
      private3ac(notice,forbidden);
      for (const s of ['A01','A02']) {
        const d = record3ac(ctx,s);
        assert.deepEqual([d.contextSchema,d.effective,d.deviceState,d.ppm,d.temp,d.hum],[2,'UNKNOWN','UNKNOWN',null,null,null]);
        assert.ok(['sessionKey','session_key','secret_token'].every(k => !Object.hasOwn(d,k)));
      }
      assert.deepEqual([peer.topology,peer.mac,peer.zone,peer.alarmTh,peer.safeTh,peer.lastSeen],preserved);
      const out = tick3ac(ctx);
      emptyUi3ac(ctx,out,'UNKNOWN');
      private3ac(out,forbidden);
    }
  });

  test('3AC ' + storage + ': HEAD real 480 ppm ALARM survives heartbeat, invalid telemetry and repeated ticks', () => {
    const before = createMockContext();
    const oldOut = seed3ac(before,'fn_parse_telemetry',telemetry3ac('A01','ALARM',480));
    assert.deepEqual([record3ac(before).effective,record3ac(before).ppm],['ALARM',480]);
    assert.ok(oldOut[3],'the old flow observed a smoke incident');
    const ctx = hydrate3ac(before,storage), d = record3ac(ctx);
    for (const out of [tick3ac(ctx),toEngine('fn_parse_keepalive',hb3ac('A01',21),ctx)]) {
      checkUi3ab(ctx,out,'ALARM',[480,null,null],[true,false]);
      assert.equal(out[3],null);
    }
    assert.equal(d.smokeLatched,true);
    const fault = sample3ab(ctx,22,'FAULT',null);
    emptyUi3ac(ctx,fault,'ALARM');
    oneSmoke3ab(ctx,fault); // exact old record has no new-format notification marker
    assert.equal(d.incidentNotified,true);
    assert.equal(sample3ab(ctx,23,'FAULT',null)[3],null);
    assert.equal(tick3ac(ctx)[3],null);
    assert.equal(d.smokeLatched,true);
  });

  test('3AC ' + storage + ': real HEAD telemetry preserves SAFE and all three independently measured zeros', () => {
    const before = createMockContext();
    seed3ac(before,'fn_parse_telemetry',telemetry3ac('A01','SAFE',0,{temp:0,hum:0,dht_valid:true}));
    const old = record3ac(before);
    assert.deepEqual([old.effective,old.ppm,old.temp,old.hum,old.mq2Valid,old.dhtValid],['SAFE',0,0,0,true,true]);
    const ctx = hydrate3ac(before,storage);
    for (let i=0;i<3;i++) checkUi3ab(ctx,tick3ac(ctx),'SAFE',[0,0,0],[true,true]);
    assert.equal(record3ac(ctx).contextSchema,2);
  });

  test('3AC ' + storage + ': HEAD OFFLINE, FAULT and offlined ALARM; preserve stores, timestamps, identity and idempotency', t => {
    let now = Date.parse('2026-05-06T08:00:00Z');
    t.mock.method(Date,'now',() => now);
    const before = createMockContext();
    seed3ac(before,'fn_parse_keepalive',hb3ac('A01',7));
    const offline = s => seed3ac(before,'fn_parse_lwt',{topic:route('D:' + s + '/lwt'),
      payload:{device_id:id(s),status:'offline'}});
    offline('A01');
    seed3ac(before,'fn_parse_telemetry',telemetry3ac('A02','FAULT',null));
    seed3ac(before,'fn_parse_telemetry',telemetry3ac('A03','ALARM',480));
    offline('A03');
    // HEAD predates these 3A fields/stores; add distinguishable, realistic retained context.
    Object.assign(record3ac(before,'A03'),{eventBoot:'1A2B3C4D',eventSeq:'9007199254740993',incidentNotified:true});
    before.set('deviceHistory',{[id('A02')]:[fixture('history-flat').payload]});
    before.set('pendingCommands',{[id('A02')]:{'planned-1':{cmd:'cmd_scheduler',deadlineMs:now+60000,mode:'DAY'}}});
    before.set('schedulerByDevice',{[id('A02')]:{desired:'DAY',state:'pending',applied:{mode:'NIGHT'}}});
    const ctx = hydrate3ac(before,storage);
    const keys = ['deviceHistory','pendingCommands','schedulerByDevice','dedup'];
    const stores = () => keys.map(k => ctx.get(k)), initial = structuredClone(stores());
    const seen = shortIds.map(s => record3ac(ctx,s).lastSeen);
    let normalized;
    for (let i=0;i<3;i++) {
      const out = tick3ac(ctx);
      if (i === 0) normalized = structuredClone(ctx.get('fleet'));
      assert.deepEqual(ctx.get('fleet'),normalized);
      assert.deepEqual(stores(),initial);
      assert.deepEqual(shortIds.map(s => record3ac(ctx,s).lastSeen),seen);
      const a = record3ac(ctx), b = record3ac(ctx,'A02'), c = record3ac(ctx,'A03');
      assert.deepEqual([a.effective,a.deviceState,a.status],['OFFLINE','UNKNOWN','OFFLINE']);
      assert.deepEqual([b.effective,b.deviceState,b.status],['FAULT','FAULT','ONLINE']);
      assert.deepEqual([c.effective,c.deviceState,c.status,c.smokeLatched],['OFFLINE','ALARM','OFFLINE',true]);
      assert.deepEqual([c.eventBoot,c.eventSeq,c.incidentNotified],['1A2B3C4D','9007199254740993',true]);
      assert.ok(shortIds.every(s => record3ac(ctx,s).contextSchema === 2));
      emptyUi3ac(ctx,out,'OFFLINE');
    }
    now += 30001; // migration never renewed lastSeen; ordinary watchdog still detects silence
    const expired = tick3ac(ctx);
    assert.equal(record3ac(ctx,'A02').status,'OFFLINE');
    assert.ok(expired[1].payload.some(e=>e.event==='WATCHDOG_TIMEOUT' && e.deviceId===id('A02')));
    assert.deepEqual(stores(),initial);
  });

  test('3AC ' + storage + ': real SMOKE_SAFE without telemetry retains COOLDOWN, ordering and false incident marker', () => {
    const before = createMockContext();
    const clear = toEngine('fn_parse_alarm',wire('SMOKE_SAFE-v2',304),before);
    emptyUi3ac(before,clear,'COOLDOWN');
    const recovery = record3ac(before);
    assert.equal(recovery.contextSchema,2,'new event-created records carry schema 2');
    assert.equal(recovery.lastEventKind,'SMOKE_SAFE');
    assert.ok(Number.isFinite(recovery.recoveredUptime));
    // Exercise both the stamped record and its unversioned 3AB shape: only the new marker differs.
    for (const versioned of [false,true]) {
      const ctx = hydrate3ac(before,storage), d = record3ac(ctx);
      if (!versioned) delete d.contextSchema;
      const order = [d.eventBoot,d.eventSeq,d.recoveredUptime,d.cooldownStart,d.lastSeen];
      for (let i=0;i<3;i++) {
        d.session_key = '3ac-test-only-stale';
        const out = tick3ac(ctx);
        emptyUi3ac(ctx,out,'COOLDOWN');
        assert.equal(out[3],null);
        assert.deepEqual([d.contextSchema,d.deviceState,d.effective,d.smokeLatched,d.incidentNotified],
          [2,'COOLDOWN','COOLDOWN',false,false]);
        assert.deepEqual([d.eventBoot,d.eventSeq,d.recoveredUptime,d.cooldownStart,d.lastSeen],order);
        assert.ok(!Object.hasOwn(d,'session_key'));
      }
    }
  });
}

// Phase 3AD: create the evidence with the pinned HEAD flow first, then run the
// candidate export against a cloned memory store or a serialized context store.
const namedLwt3ad = online => ({topic:route('L/lwt'), retain:false,
  payload:{device_id:id('A01'),status:online ? 'online' : 'offline'}});
function head3ad(state='ALARM', offline=false) {
  const ctx = createMockContext(), ppm = state === 'ALARM' ? 480 : state === 'FAULT' ? null : 100;
  seed3ac(ctx,'fn_parse_telemetry',telemetry3ac('A01',state,ppm,
    {uptime_s:27,dht_valid:true,temp:26,hum:55}));
  const d = record3ac(ctx);
  assert.deepEqual([d.status,d.effective],['ONLINE',state]);
  assert.ok(Number.isFinite(ctx.get('dedup')[id('A01')+'|TELEMETRY||27']));
  if (offline) {
    seed3ac(ctx,'fn_parse_lwt',namedLwt3ad(false));
    assert.deepEqual([d.status,d.effective,d.deviceState],['OFFLINE','OFFLINE',state]);
  }
  return ctx;
}
function quiet3ad(out) {
  assert.ok(out);
  assert.equal(out[0],null,'no automatic fan or buzzer command');
  assert.equal(out[3],null,'no duplicate smoke or presence alert');
  assert.equal((out[1]?.payload || []).filter(e=>e.level==='CRITICAL').length,0);
}
function project3ad(ctx,out,connection,effective,latched) {
  const p = out[2].payload, d = record3ac(ctx), ports = invoke('fn_ui_dashboard_adapter',out[2],ctx);
  assert.deepEqual([d.status,d.effective,d.smokeLatched===true],[connection,effective,latched]);
  for (const list of [p.fleet,p.fleetList]) {
    const row = list.find(r=>r.deviceId===id('A01'));
    assert.deepEqual([row.status,row.effective,row.smokeLatched],[connection,effective,latched]);
  }
  assert.deepEqual([p.state,p.fsmState,p.smokeLatched],[effective,effective,latched]);
  assert.equal(ports[4].payload.smokeLatched,latched);
  assert.deepEqual(ports.slice(0,3),[null,null,null]);
  assert.equal(ports[3].payload.split(' · ')[0],effective);
  assert.match(ports[3].payload,/N\/A/);
  if (connection==='OFFLINE') assert.equal(ports[3].payload.includes('ALARM chốt'),latched);
  assert.deepEqual([p.mq2Valid,p.dhtValid,p.ppm,p.temp,p.hum],[false,false,null,null,null]);
  assert.deepEqual([d.mq2Valid,d.dhtValid,d.ppm,d.temp,d.hum,d.rate,d.tempHist],[false,false,null,null,null,0,[]]);
  private3ac([out,ports]);
}
function reconnect3ad(ctx,kind) {
  if (kind==='KEEP_ALIVE') return toEngine('fn_parse_keepalive',hb3ac('A01',28),ctx);
  if (kind==='LWT') return toEngine('fn_parse_lwt',namedLwt3ad(true),ctx);
  const [response,notice] = invoke('fn_auth_service',auth3ac(),ctx);
  assert.equal(JSON.parse(response.payload).status,'PASS'); // private auth wire, not an alarm channel
  private3ac(notice);
  assert.equal(record3ac(ctx).status,'ONLINE','AUTH itself reconciles the row');
  return tick3ac(ctx);
}
function stale3ad(ctx) {
  const message = wire('SMOKE_SAFE-v2',304), parsed = invoke('fn_parse_alarm',message,ctx);
  assert.ok(parsed,'not a parser rejection: the golden event actually reached the FSM');
  assert.deepEqual([parsed.deviceId,parsed.eventName,Number(parsed.uptime),String(parsed.seq)],
    [id('A01'),'SMOKE_SAFE',24,'12']);
  assert.equal(invoke('fn_core_fsm_engine',parsed,ctx),null,'stale SAFE must be rejected by the engine');
  const d = record3ac(ctx);
  assert.deepEqual([d.effective,d.smokeLatched],['ALARM',true]);
}
function clear3ad(ctx,out) {
  quiet3ad(out);
  assert.deepEqual([out[2].payload.fsmState,out[2].payload.smokeLatched,
    record3ac(ctx).effective,record3ac(ctx).smokeLatched],['COOLDOWN',false,'COOLDOWN',false]);
  private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx)]);
}
for (const storage of ['memory','json']) {
  for (const state of ['ALARM','SAFE','FAULT']) for (const presence of ['KEEP_ALIVE','LWT','AUTH']) {
    test('3AD '+storage+': HEAD '+state+' then offline, reconnect via '+presence+' before new telemetry', () => {
      const latched = state==='ALARM', ctx = hydrate3ac(head3ad(state,true),storage);
      const initial=tick3ac(ctx);
      quiet3ad(initial); project3ad(ctx,initial,'OFFLINE','OFFLINE',latched);
      const out = reconnect3ad(ctx,presence);
      quiet3ad(out); project3ad(ctx,out,'ONLINE',state==='SAFE'?'UNKNOWN':state,latched);
      const tick = tick3ac(ctx);
      quiet3ad(tick); project3ad(ctx,tick,'ONLINE',state==='SAFE'?'UNKNOWN':state,latched);
      const value = latched ? 350 : 200, freshState = latched ? 'ALARM' : 'SAFE';
      const measured=sample3ab(ctx,29,freshState,value,{dht_valid:true,temp:0,hum:0});
      checkUi3ab(ctx,measured,freshState,latched ? [null,null,null] : [value,0,0],latched ? [false,false] : [true,true]);
      assert.equal(measured[0],null);
      assert.equal(record3ac(ctx).smokeLatched===true,latched);
      const alive=toEngine('fn_parse_keepalive',hb3ac('A01',30),ctx);
      quiet3ad(alive); checkUi3ab(ctx,alive,freshState,latched ? [null,null,null] : [value,0,0],latched ? [false,false] : [true,true]);
      private3ac([measured,alive]);
    });
  }
  test('3AD '+storage+': pure HEAD ALARM@27 with authentic dedup rejects every recovery', () => {
    const ctx=hydrate3ac(head3ad(),storage), out=tick3ac(ctx), d=record3ac(ctx);
    quiet3ad(out);
    assert.deepEqual([d.effective,d.legacyOrderUnknown,d.lastLiveUptime],['ALARM',true,undefined]);
    stale3ad(ctx);
    assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',27,15),null);
    assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',28,13),null);
    const observed=sample3ab(ctx,28,'COOLDOWN',260);
    held3ae(ctx,observed);
  });
  for (const recovery of ['live ALARM then SAFE event','paced COOLDOWN samples']) {
    test('3AD '+storage+': missing HEAD dedup rejects exact 304B stale SAFE and remains latched after '+recovery, t => {
      const advance=clock3ae(t), before=head3ad();
      if (recovery.startsWith('live')) delete before._store.dedup;
      else before.set('dedup',{});
      const ctx=hydrate3ac(before,storage), out=tick3ac(ctx);
      quiet3ad(out); private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx)]);
      stale3ad(ctx);
      if (recovery.startsWith('live')) {
        held3ae(ctx,pace3ae(ctx,advance,'ALARM',350));
        assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',32,13),null);
        held3ae(ctx,tick3ac(ctx));
      } else held3ae(ctx,pace3ae(ctx,advance,'COOLDOWN',260));
    });
  }
  test('3AD '+storage+': other-station cache and untimed nonretained birth cannot vouch for SAFE@24', t => {
    const advance=clock3ae(t), before=head3ad('ALARM',true), cache=before.get('dedup');
    delete cache[id('A01')+'|TELEMETRY||27'];
    seed3ac(before,'fn_parse_telemetry',telemetry3ac('A02','SAFE',90,{uptime_s:18}));
    const ctx=hydrate3ac(before,storage);
    assert.equal(tick3ac(ctx)[2].payload.fsmState,'OFFLINE');
    const birth=reconnect3ad(ctx,'LWT');
    quiet3ad(birth); project3ad(ctx,birth,'ONLINE','ALARM',true);
    stale3ad(ctx);
    project3ad(ctx,pace3ae(ctx,advance,'COOLDOWN',260),'ONLINE','ALARM',true);
    assert.equal(record3ac(ctx).legacyOrderUnknown,true);
  });
  test('3AD '+storage+': schema-2 ALARM without anchor rejects stale SAFE despite paced samples', t => {
    const advance=clock3ae(t), before=head3ad(), d=record3ac(before);
    // 3AC already stamped migrated rows with schema 2, without introducing an order anchor.
    Object.assign(d,{contextSchema:2,smokeLatched:true});
    delete before._store.dedup;
    const ctx=hydrate3ac(before,storage);
    assert.equal(tick3ac(ctx)[2].payload.fsmState,'ALARM');
    stale3ad(ctx);
    held3ae(ctx,pace3ae(ctx,advance,'COOLDOWN',260));
  });
  test('3AD '+storage+': delayed HEAD onset@22 cannot date the latch via telemetry dedup@27', t => {
    let now=Date.parse('2026-05-06T08:00:00Z');
    t.mock.method(Date,'now',()=>now);
    for (const lag of [0,1000]) {
      const before=head3ad();
      now+=lag;
      seed3ac(before,'fn_parse_alarm',wire('SMOKE_ALARM-v2',296));
      assert.ok(Object.keys(before.get('dedup')).some(k=>k.startsWith(id('A01')+'|ALARM_EVENT|')&&k.endsWith('|22')));
      const ctx=hydrate3ac(before,storage);
      assert.equal(tick3ac(ctx)[2].payload.fsmState,'ALARM');
      stale3ad(ctx);
      assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',28,13),null);
      assert.deepEqual([record3ac(ctx).effective,record3ac(ctx).legacyOrderUnknown],['ALARM',true]);
    }
  });
}
for (const storage of ['memory','json']) {
  test('3AD '+storage+': AUTH is safe as the first reader, and untimed data cannot establish recovery order', t => {
    const advance=clock3ae(t);
    for (const withAnchor of [true,false]) {
      const before=withAnchor ? verifiedTelemetry3aj(true) : head3ad('ALARM',true);
      if (!withAnchor) delete before._store.dedup;
      const ctx=hydrate3ac(before,storage);
      const [pass,log]=invoke('fn_auth_service',auth3ac(),ctx);
      assert.equal(JSON.parse(pass.payload).status,'PASS');
      private3ac(log);
      const row=record3ac(ctx);
      assert.deepEqual([row.status,row.effective,row.smokeLatched,row.ppm,row.temp,row.hum],
        ['ONLINE','ALARM',true,null,null,null],'AUTH itself must reconcile before the next engine tick');
      if (withAnchor) assert.equal(row.lastLiveUptime,27);
      else {
        const untimed=telemetry3ac('A01','SAFE',100);
        delete untimed.payload.uptime_s;
        toEngine('fn_parse_telemetry',untimed,ctx);
        assert.deepEqual([row.effective,row.smokeLatched],['ALARM',true]);
      }
      stale3ad(ctx);
      if (withAnchor) clear3ad(ctx,sample3ab(ctx,28,'COOLDOWN',260));
      else {
        project3ad(ctx,pace3ae(ctx,advance,'COOLDOWN',260),'ONLINE','ALARM',true);
        assert.equal(row.legacyOrderUnknown,true);
      }
    }
  });
}

// 3AE: every trial starts with the checked, byte-pinned HEAD export, not a
// hand-authored migrated row. Wall-clock steps are deterministic and never sleep.
function clock3ae(t) {
  let now = Date.parse('2026-05-06T08:00:00Z');
  t.mock.method(Date,'now',() => now);
  return ms => { now += ms; };
}
function pace3ae(ctx,advance,state,ppm) {
  const first=sample3ab(ctx,28,state,ppm);
  assert.equal(first[2].payload.fsmState,'ALARM');
  assert.equal(record3ac(ctx).legacyOrderUnknown,true);
  private3ac([first,invoke('fn_ui_dashboard_adapter',first[2],ctx)]);
  advance(2000);
  return sample3ab(ctx,30,state,ppm);
}
function unanchored3ae(storage) {
  const old=head3ad();
  delete old._store.dedup;
  const ctx=hydrate3ac(old,storage);
  const initial=tick3ac(ctx);
  checkUi3ab(ctx,initial,'ALARM',[480,26,55],[true,true]);
  assert.equal(record3ac(ctx).legacyOrderUnknown,true);
  return ctx;
}
function held3ae(ctx,out) {
  const d=record3ac(ctx);
  checkUi3ab(ctx,out,'ALARM',[480,26,55],[true,true]);
  assert.deepEqual([d.status,d.smokeLatched,d.legacyOrderUnknown],['ONLINE',true,true]);
  assert.ok(!Number.isFinite(d.lastLiveUptime),'an unconfirmed sample cannot establish an uptime');
  assert.equal(out[0],null,'unordered samples cannot generate commands');
  assert.equal(Object.hasOwn(d,'legacyLiveCandidate'),false,'obsolete pacing state stays absent');
  private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx)]);
}
function firstOffline3ae(storage) {
  const old=head3ad('SAFE',true), d=record3ac(old);
  assert.deepEqual([d.ppm,d.temp,d.hum],[100,26,55],'original HEAD retains old sensor values on disconnect');
  const ctx=hydrate3ac(old,storage);
  const out=tick3ac(ctx);
  quiet3ad(out);
  project3ad(ctx,out,'OFFLINE','OFFLINE',false);
  checkUi3ab(ctx,out,'OFFLINE',[null,null,null],[false,false]);
  return ctx;
}
function event3ae(ctx,kind,uptime_s,seq) {
  const base=kind==='SENSOR_FAULT' ? wire('sensor-fault') : wire(kind+'-v2');
  const payload={...JSON.parse(base.payload),uptime_s,seq,boot_id:'1A2B3C4D',
    event_id:id('A01')+'-1A2B3C4D-'+seq};
  if (kind==='SMOKE_ALARM') payload.ppm=480;
  const parsed=invoke('fn_parse_alarm',{topic:base.topic,payload},ctx);
  assert.ok(parsed,'the actual export parser accepted the event');
  return invoke('fn_core_fsm_engine',parsed,ctx);
}
for (const storage of ['memory','json']) {
  const check=(label,fn) => test('3AE '+storage+': '+label,t => fn(clock3ae(t)));
  check('1A delayed golden onset 296 B then recovery 304 B leaves the unanchored latch intact',() => {
    const ctx=unanchored3ae(storage), d=record3ac(ctx);
    const order=() => [d.eventBoot,d.eventSeq,d.eventUptime,d.lastLiveUptime,d.epochStartAt,d.epochStartUptime];
    const initial=order();
    const msg=wire('SMOKE_ALARM-v2',296), parsed=invoke('fn_parse_alarm',msg,ctx);
    assert.deepEqual([parsed.eventName,Number(parsed.uptime),String(parsed.seq)],['SMOKE_ALARM',22,'11']);
    const alarm=invoke('fn_core_fsm_engine',parsed,ctx);
    held3ae(ctx,alarm);
    assert.deepEqual(order(),initial,'an event cannot supply a missing live anchor');
    stale3ad(ctx);
    assert.equal(d.legacyOrderUnknown,true);
    assert.deepEqual(order(),initial);
  });
  check('1B one COOLDOWN 260 @24 cannot replace legacy readings or release ALARM',() => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,24,'COOLDOWN',260,{dht_valid:true,temp:11,hum:22}));
  });
  check('1C two COOLDOWN samples @24 and @26 only 100 ms apart do not confirm recovery',advance => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,24,'COOLDOWN',260));
    advance(100);
    held3ae(ctx,sample3ab(ctx,26,'COOLDOWN',250));
    assert.equal(Object.hasOwn(record3ac(ctx),'legacyLiveCandidate'),false);
  });
  check('1D two paced COOLDOWN samples @28 and @30 cannot release an unanchored latch',advance => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,28,'COOLDOWN',260));
    advance(2000);
    held3ae(ctx,sample3ab(ctx,30,'COOLDOWN',250));
    assert.equal(record3ac(ctx).ppm,480);
  });
  check('1E two paced ALARM samples cannot order a subsequent SAFE at @24 or @32',advance => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,28,'ALARM',350));
    advance(2000);
    held3ae(ctx,sample3ab(ctx,30,'ALARM',320));
    stale3ad(ctx);
    assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',32,13),null);
    held3ae(ctx,tick3ac(ctx));
  });
  check('1F verified telemetry onset @27 rejects recovery @24 and @27; @28/13 needs no waiting',() => {
    const ctx=hydrate3ac(verifiedTelemetry3aj(),storage);
    tick3ac(ctx);
    assert.equal(record3ac(ctx).lastLiveUptime,27);
    stale3ad(ctx);
    assert.equal(event3ae(ctx,'SMOKE_SAFE',27,15),null);
    assert.equal(record3ac(ctx).smokeLatched,true);
    clear3ad(ctx,event3ae(ctx,'SMOKE_SAFE',28,13));
  });
  for (const [label,kind,state] of [['2A','SMOKE_ALARM','ALARM'],['2B','SMOKE_SAFE','COOLDOWN'],
    ['2C','SENSOR_FAULT','FAULT']]) {
    check(label+' first '+kind+' @28 after OFFLINE never publishes pre-disconnect readings',() => {
      const ctx=firstOffline3ae(storage), out=event3ae(ctx,kind,28,13);
      if (kind==='SMOKE_ALARM') oneSmoke3ab(ctx,out); else quiet3ad(out);
      project3ad(ctx,out,'ONLINE',state,kind==='SMOKE_ALARM');
    });
  }
  check('2D recovery @24 fails in engine and cannot bring the offline station online',() => {
    const ctx=firstOffline3ae(storage), d=record3ac(ctx), seen=d.lastSeen;
    const parsed=invoke('fn_parse_alarm',wire('SMOKE_SAFE-v2',304),ctx);
    assert.ok(parsed);
    assert.equal(invoke('fn_core_fsm_engine',parsed,ctx),null);
    assert.deepEqual([d.status,d.effective,d.lastSeen],['OFFLINE','OFFLINE',seen]);
    project3ad(ctx,tick3ac(ctx),'OFFLINE','OFFLINE',false);
  });
  check('2E first live telemetry after alarm event repopulates all three numeric outputs',() => {
    const ctx=firstOffline3ae(storage), alarm=event3ae(ctx,'SMOKE_ALARM',28,13);
    oneSmoke3ab(ctx,alarm); project3ad(ctx,alarm,'ONLINE','ALARM',true);
    const out=sample3ab(ctx,29,'ALARM',480,{dht_valid:true,temp:45,hum:50});
    checkUi3ab(ctx,out,'ALARM',[480,45,50],[true,true]);
    private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx)]);
  });
  check('an offline interval followed by a fresh-looking pair does not lift the guard',advance => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,28,'COOLDOWN',260));
    toEngine('fn_parse_lwt',namedLwt3ad(false),ctx);
    assert.equal(record3ac(ctx).status,'OFFLINE');
    advance(2000);
    const first=sample3ab(ctx,30,'COOLDOWN',250);
    project3ad(ctx,first,'ONLINE','ALARM',true);
    advance(2000);
    project3ad(ctx,sample3ab(ctx,32,'COOLDOWN',240),'ONLINE','ALARM',true);
    assert.equal(record3ac(ctx).legacyOrderUnknown,true);
  });
  check('uptime jumps and a backward sample do not establish a live watermark',advance => {
    const ctx=unanchored3ae(storage);
    held3ae(ctx,sample3ab(ctx,24,'COOLDOWN',260));
    advance(2000);
    held3ae(ctx,sample3ab(ctx,40,'COOLDOWN',250));
    advance(2000);
    held3ae(ctx,sample3ab(ctx,35,'COOLDOWN',240));
    assert.equal(Object.hasOwn(record3ac(ctx),'legacyLiveCandidate'),false);
  });
}

// Phase 3AF: availability is not ordering evidence. Fixtures are ordinary local
// export inputs; the old and new engines do not share a context object.
for (const storage of ['memory','json']) {
  const check = (label,fn) => test('3AF '+storage+': '+label,t => fn(clock3ae(t)));
  for (const sequence of [[24,26],[28,30,32],[24,26,28,30]]) {
    check('missing order: '+sequence.length+' evenly spaced low samples never release the latch',advance => {
      const before=head3ad();
      if (sequence.length===3) before.set('dedup',{}); else delete before._store.dedup;
      const ctx=hydrate3ac(before,storage);
      tick3ac(ctx);
      for (const [i,u] of sequence.entries()) {
        if (i) advance(2000);
        const out=sample3ab(ctx,u,i%2 ? 'SAFE' : 'COOLDOWN',260-i*10,{dht_valid:true,temp:10+i,hum:20+i});
        held3ae(ctx,out);
        if (i===0) oneSmoke3ab(ctx,out); else quiet3ad(out);
        const row=record3ac(ctx);
        assert.deepEqual([row.ppm,row.temp,row.hum,row.lastSeen],[480,26,55,Date.now()]);
        assert.deepEqual([row.eventBoot,row.eventSeq,row.recoveredUptime],[undefined,undefined,undefined]);
      }
    });
  }
  check('missing order: paced alarm and new boot cannot turn SAFE into a confirmed recovery',advance => {
    const ctx=unanchored3ae(storage);
    oneSmoke3ab(ctx,sample3ab(ctx,28,'ALARM',350));
    advance(2000);
    const next=sample3ab(ctx,30,'ALARM',320);
    held3ae(ctx,next); quiet3ad(next);
    assert.equal(event3ae(ctx,'SMOKE_SAFE',32,13),null);
    const stillGuarded=() => {
      const row=record3ac(ctx);
      assert.deepEqual([row.legacyOrderUnknown,row.smokeLatched,row.deviceState],[true,true,'ALARM']);
      assert.deepEqual([row.eventBoot,row.eventSeq,row.lastLiveUptime],[undefined,undefined,undefined]);
    };
    const run=(parser,msg) => {
      const out=toEngine(parser,msg,ctx);
      assert.ok(out); assert.equal(out[0],null);
      private3ac(out); stillGuarded();
    };
    run('fn_parse_keepalive',hb3ac('A01',31));
    run('fn_parse_lwt',namedLwt3ad(false));
    run('fn_parse_lwt',namedLwt3ad(true));
    project3ad(ctx,reconnect3ad(ctx,'AUTH'),'ONLINE','ALARM',true);
    stillGuarded();
    run('fn_parse_history_sync',wire('history-flat',306));
    run('fn_parse_status',{topic:route('D:A01/status'),payload:{device_id:id('A01'),cmd:'system',
      detail:'AUTH_PASS',result:'ACCEPTED',applied_state:{schedule:'DAY',alarm_th:400,safe_th:300}}});
    const onset=alarmVariant3ab(ctx,'SMOKE_ALARM',34,1,'NEW00001');
    quiet3ad(onset); private3ac(onset); stillGuarded();
    assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',36,2,'NEW00001'),null);
    stillGuarded();
  });
  for (const reader of ['AUTH','watchdog']) {
    check('scrub obsolete persisted 3AE candidate on '+reader+' read',() => {
      const old=head3ad();
      delete old._store.dedup;
      Object.assign(record3ac(old),{contextSchema:2,legacyOrderUnknown:true,smokeLatched:true,
        legacyLiveCandidate:{u:28,at:Date.now()-2000}});
      const ctx=hydrate3ac(old,storage);
      if (reader==='AUTH') reconnect3ad(ctx,'AUTH'); else tick3ac(ctx);
      assert.equal(Object.hasOwn(record3ac(ctx),'legacyLiveCandidate'),false);
      held3ae(ctx,sample3ab(ctx,30,'COOLDOWN',250));
    });
  }
  for (const recovery of ['event','telemetry']) {
    check('anchored ALARM rejects low-uptime telemetry and old boot; newer '+recovery+' recovers',advance => {
      const ctx=hydrate3ac(verifiedTelemetry3aj(),storage);
      tick3ac(ctx); advance(10000);
      const anchor=() => {
        const d=record3ac(ctx);
        assert.deepEqual([d.effective,d.smokeLatched,d.lastLiveUptime,d.ppm],['ALARM',true,27,480]);
        assert.equal(d.epochStartUptime,undefined);
      };
      anchor();
      assert.equal(sample3ab(ctx,2,'COOLDOWN',260),null); anchor();
      advance(2000);
      assert.equal(sample3ab(ctx,4,'COOLDOWN',250),null); anchor();
      assert.equal(alarmVariant3ab(ctx,'SMOKE_ALARM',5,1,'OLD00001'),null); anchor();
      assert.equal(alarmVariant3ab(ctx,'SMOKE_SAFE',7,2,'OLD00001'),null); anchor();
      clear3ad(ctx,recovery==='event' ? event3ae(ctx,'SMOKE_SAFE',28,13) : sample3ab(ctx,28,'COOLDOWN',260));
      assert.equal(record3ac(ctx).lastLiveUptime,28);
    });
  }
  for (const presence of ['KEEP_ALIVE','LWT','AUTH']) {
    check('event-first FAULT persists through disconnect and '+presence+' until valid MQ-2 telemetry',advance => {
      const ctx=firstOffline3ae(storage);
      const fault=event3ae(ctx,'SENSOR_FAULT',28,13), d=record3ac(ctx);
      project3ad(ctx,fault,'ONLINE','FAULT',false);
      assert.deepEqual([d.sensorFault,d.deviceState],[true,'FAULT']);
      const disconnected=toEngine('fn_parse_lwt',namedLwt3ad(false),ctx);
      project3ad(ctx,disconnected,'OFFLINE','OFFLINE',false);
      advance(31000);
      project3ad(ctx,tick3ac(ctx),'OFFLINE','OFFLINE',false);
      assert.deepEqual([d.sensorFault,d.deviceState],[true,'FAULT']);
      const persisted=hydrate3ac(ctx,storage), row=record3ac(persisted);
      const out=reconnect3ad(persisted,presence);
      quiet3ad(out); project3ad(persisted,out,'ONLINE','FAULT',false);
      assert.deepEqual([row.sensorFault,row.deviceState],[true,'FAULT']);
      const clear=sample3ab(persisted,29,'SAFE',120,{dht_valid:true,temp:23,hum:53});
      checkUi3ab(persisted,clear,'SAFE',[120,23,53],[true,true]);
      assert.deepEqual([row.sensorFault,row.deviceState],[false,'SAFE']);
      private3ac([clear,invoke('fn_ui_dashboard_adapter',clear[2],persisted)]);
    });
  }
  for (const state of ['SAFE',undefined]) {
    check('invalid MQ-2 telemetry labelled '+String(state)+' persists as FAULT across watchdog timeout',advance => {
      const ctx=hydrate3ac(head3ad('SAFE'),storage), d=record3ac(ctx);
      tick3ac(ctx);
      const out=sample3ab(ctx,28,state,300,{mq2_valid:false});
      emptyUi3ac(ctx,out,'FAULT');
      assert.deepEqual([d.sensorFault,d.deviceState,d.ppm],[true,'FAULT',null]);
      advance(31000);
      project3ad(ctx,tick3ac(ctx),'OFFLINE','OFFLINE',false);
      // Even a repeated LWT offline must not erase the cause.
      project3ad(ctx,toEngine('fn_parse_lwt',namedLwt3ad(false),ctx),'OFFLINE','OFFLINE',false);
      project3ad(ctx,reconnect3ad(ctx,'KEEP_ALIVE'),'ONLINE','FAULT',false);
      assert.equal(d.sensorFault,true);
      const safe=event3ae(ctx,'SMOKE_SAFE',29,14);
      clear3ad(ctx,safe);
      assert.deepEqual([d.sensorFault,d.deviceState],[false,'COOLDOWN']);
    });
  }
  check('unfaulted SAFE becomes UNKNOWN on reconnect; lower-clock SAFE reboot can still progress',advance => {
    const ctx=firstOffline3ae(storage), d=record3ac(ctx);
    project3ad(ctx,reconnect3ad(ctx,'KEEP_ALIVE'),'ONLINE','UNKNOWN',false);
    assert.notEqual(d.sensorFault,true);
    advance(10000);
    assert.equal(sample3ab(ctx,2,'SAFE',120),null);
    advance(2000);
    const reboot=sample3ab(ctx,4,'SAFE',125);
    checkUi3ab(ctx,reboot,'SAFE',[125,null,null],[true,false]);
    assert.equal(d.lastLiveUptime,4);
  });
  check('an active smoke incident outranks sensor fault across OFFLINE, but fault remains recorded',() => {
    const ctx=hydrate3ac(verifiedTelemetry3aj(),storage), d=record3ac(ctx);
    tick3ac(ctx);
    const fault=event3ae(ctx,'SENSOR_FAULT',28,13);
    checkUi3ab(ctx,fault,'ALARM',[null,26,55],[false,true]);
    assert.deepEqual([d.sensorFault,d.smokeLatched,d.deviceState],[true,true,'ALARM']);
    project3ad(ctx,toEngine('fn_parse_lwt',namedLwt3ad(false),ctx),'OFFLINE','OFFLINE',true);
    project3ad(ctx,reconnect3ad(ctx,'KEEP_ALIVE'),'ONLINE','ALARM',true);
    assert.deepEqual([d.sensorFault,d.deviceState],[true,'ALARM']);
    const measured=sample3ab(ctx,29,'ALARM',350);
    checkUi3ab(ctx,measured,'ALARM',[350,null,null],[true,false]);
    assert.deepEqual([d.sensorFault,d.smokeLatched],[false,true]);
    private3ac([fault,measured]);
  });
}

// A numerical age is comparable only when the incident ordering context allows it.
for (const storage of ['memory','json']) {
  test('3AF '+storage+': explicit alarm boot cannot be displaced by a different boot with greater uptime',t => {
    clock3ae(t);
    const before=hydrate3ac(head3ad('SAFE'),storage);
    tick3ac(before);
    const onset=event3ae(before,'SMOKE_ALARM',28,13);
    oneSmoke3ab(before,onset);
    const ctx=hydrate3ac(before,storage), d=record3ac(ctx);
    const order=() => [d.eventBoot,d.eventSeq,d.eventUptime,d.lastLiveUptime,d.epochStartUptime,d.retiredBoots];
    const anchor=structuredClone(order());
    assert.deepEqual(anchor.slice(0,4),['1A2B3C4D','13',28,28]);
    for (const [kind,u,seq] of [['SMOKE_SAFE',38,1],['SMOKE_ALARM',40,2],['SMOKE_SAFE',42,3]]) {
      const out=alarmVariant3ab(ctx,kind,u,seq,'NEW00001');
      if (kind==='SMOKE_ALARM') quiet3ad(out); // conservative incident status only
      else assert.equal(out,null);
      assert.deepEqual(order(),anchor);
      assert.deepEqual([d.effective,d.smokeLatched],['ALARM',true]);
    }
    clear3ad(ctx,event3ae(ctx,'SMOKE_SAFE',29,14));
    assert.deepEqual(order().slice(0,4),['1A2B3C4D','14',29,29]);
  });

  test('3AF '+storage+': a clocked alarm cannot clear on an equal second without event order',t => {
    clock3ae(t);
    const before=hydrate3ac(head3ad('SAFE'),storage);
    const onset=sample3ab(before,28,'ALARM',350);
    oneSmoke3ab(before,onset);
    const ctx=hydrate3ac(before,storage), d=record3ac(ctx);
    const order=() => [d.lastLiveUptime,d.lastLiveAt,d.eventBoot,d.eventSeq,d.recoveredUptime];
    const anchor=order();
    assert.deepEqual(anchor,[28,Date.now(),undefined,undefined,undefined]);
    // Distinct classes reach the engine; neither can establish ordering within the second.
    const parsed=invoke('fn_parse_telemetry',{topic:route('D:A01/telemetry'),payload:{
      device_id:id('A01'),uptime_s:28,fsm_state:'COOLDOWN',mq2_ppm:260,mq2_valid:true,dht_valid:false
    }},ctx);
    assert.ok(parsed);
    assert.equal(invoke('fn_core_fsm_engine',parsed,ctx),null);
    assert.deepEqual(order(),anchor);
    const v1=invoke('fn_parse_alarm',{topic:route('L/event/alarm'),payload:{
      device_id:id('A01'),uptime_s:28,event:'SMOKE_SAFE',ppm:260
    }},ctx);
    assert.ok(v1);
    assert.equal(invoke('fn_core_fsm_engine',v1,ctx),null);
    assert.deepEqual(order(),anchor);
    assert.deepEqual([d.effective,d.smokeLatched,d.ppm],['ALARM',true,350]);
    const recovery=sample3ab(ctx,29,'COOLDOWN',250);
    clear3ad(ctx,recovery);
    checkUi3ab(ctx,recovery,'COOLDOWN',[250,null,null],[true,false]);
    assert.deepEqual([d.lastLiveUptime,d.recoveredUptime],[29,29]);

    // An explicit same-boot, advancing event sequence can resolve that same tie.
    const ordered=hydrate3ac(head3ad('SAFE'),storage);
    oneSmoke3ab(ordered,event3ae(ordered,'SMOKE_ALARM',28,13));
    const sameSecond=hydrate3ac(ordered,storage);
    clear3ad(sameSecond,event3ae(sameSecond,'SMOKE_SAFE',28,14));
    assert.deepEqual([record3ac(sameSecond).eventSeq,record3ac(sameSecond).recoveredUptime],['14',28]);
  });
}

// 3AG: verify age/sequence independently of the schedule reported on the same wire.
// Each case seeds the incident through an actual export, then clones or serializes it.
const thresholds3ag = {DAY:{alarm_th:400,safe_th:300},NIGHT:{alarm_th:350,safe_th:262.5}};
function frame3ag(ctx,u,state,ppm,mode) {
  const packet = telemetry3ac('A01',state,ppm,{uptime_s:u,...thresholds3ag[mode]});
  const parsed = invoke('fn_parse_telemetry',packet,ctx);
  assert.ok(parsed,'must reach the engine, not be filtered as a mirrored sample');
  return invoke('fn_core_fsm_engine',parsed,ctx);
}
function alarm3ag(origin,storage,mode,u=28) {
  const seed = createMockContext();
  if (origin==='event') {
    assert.ok(frame3ag(seed,u-1,'ALARM',480,mode));
    assert.ok(event3ae(seed,'SMOKE_ALARM',u,13));
  } else {
    assert.ok(frame3ag(seed,u,'ALARM',480,mode));
  }
  const ctx = hydrate3ac(seed,storage);
  tick3ac(ctx);
  const d = record3ac(ctx);
  assert.deepEqual([d.effective,d.smokeLatched,d.lastLiveUptime,d.alarmTh,d.safeTh],
    ['ALARM',true,u,thresholds3ag[mode].alarm_th,thresholds3ag[mode].safe_th]);
  assert.equal(d.alarmOnset.source,origin);
  return ctx;
}
function schedule3ag(ctx) {
  const d = record3ac(ctx);
  return structuredClone([d.alarmTh,d.safeTh,ctx.get('schedulerByDevice')]);
}
function held3ag(ctx,u) {
  const d = record3ac(ctx);
  assert.deepEqual([d.deviceState,d.effective,d.smokeLatched,d.lastLiveUptime],['ALARM','ALARM',true,u]);
}
for (const storage of ['memory','json']) {
  const check = (label,fn) => test('3AG '+storage+': '+label,t => {clock3ae(t); fn();});
  for (const origin of ['event','telemetry']) {
    for (const from of ['NIGHT','DAY']) for (const to of ['NIGHT','DAY']) {
      check(origin+' '+from+' -> '+to+' cannot release or reconfigure in the same second',() => {
        const ctx = alarm3ag(origin,storage,from);
        const policy = schedule3ag(ctx);
        for (const state of ['COOLDOWN','SAFE']) for (const ppm of [280,250]) {
          assert.equal(frame3ag(ctx,28,state,ppm,to),null);
          held3ag(ctx,28); assert.deepEqual(schedule3ag(ctx),policy);
          assert.equal(record3ac(ctx).ppm,480,'discarded sample must not replace the alarm reading');
        }
      });
    }
    check(origin+' matching scheduler ACK in the same second is not a recovery order',() => {
      for (const incoming of [undefined,'DAY']) {
        const ctx = alarm3ag(origin,storage,'NIGHT');
        const outgoing = invoke('fn_scheduler_tick',{},ctx)[0];
        const cmd = outgoing.find(m=>m.topic===route('D:A01/cmd/scheduler'));
        assert.ok(cmd); const dispatched = invoke('fn_command_dispatcher',cmd,ctx);
        assert.ok(dispatched); const payload = JSON.parse(dispatched.payload);
        assert.equal(payload.mode,'DAY'); assert.equal(payload.device_id,id('A01'));
        const f = fixture('ack-fixture-DAY-A01');
        const ack = toEngine('fn_parse_status',{topic:route(f.topic),
          payload:JSON.stringify({...f.payload,cmd_id:payload.cmd_id})},ctx);
        assert.ok(ack); held3ag(ctx,28);
        const before = schedule3ag(ctx), st = before[2][id('A01')];
        assert.deepEqual([before[0],before[1],st.applied.cmd_id,st.observed.source],[400,300,payload.cmd_id,'scheduler_ack']);
        assert.equal(frame3ag(ctx,28,'COOLDOWN',280,incoming),null);
        held3ag(ctx,28); assert.deepEqual(schedule3ag(ctx),before);
      }
    });
    check(origin+' a newer sample uses the newly observed limit, including both exact boundaries',() => {
      for (const ppm of [280,300]) {
        const ctx = alarm3ag(origin,storage,'NIGHT');
        clear3ad(ctx,frame3ag(ctx,29,'COOLDOWN',ppm,'DAY'));
        const d = record3ac(ctx);
        assert.deepEqual([d.ppm,d.alarmTh,d.safeTh,d.recoveredUptime],[ppm,400,300,29]);
      }
      const ctx = alarm3ag(origin,storage,'DAY');
      const over = frame3ag(ctx,29,'COOLDOWN',280,'NIGHT');
      assert.ok(over); const d = record3ac(ctx);
      assert.deepEqual([d.effective,d.smokeLatched,d.alarmTh,d.safeTh,d.lastLiveUptime],['ALARM',true,350,262.5,29]);
      clear3ad(ctx,frame3ag(ctx,30,'COOLDOWN',262.5,'NIGHT'));
      assert.deepEqual([d.ppm,d.safeTh,d.recoveredUptime],[262.5,262.5,30]);
    });
    check(origin+' untimed low report cannot downgrade the live ALARM state',() => {
      const ctx = alarm3ag(origin,storage,'NIGHT');
      frame3ag(ctx,undefined,'SAFE',250,'DAY');
      held3ag(ctx,28); assert.equal(record3ac(ctx).recoveredUptime,undefined);
    });
  }
  check('pinned HEAD NIGHT @27 cannot clear or change schedule on equal-second DAY recovery',() => {
    const seed = createMockContext();
    seed3ac(seed,'fn_parse_telemetry',telemetry3ac('A01','ALARM',480,{uptime_s:27,...thresholds3ag.NIGHT}));
    const ctx=hydrate3ac(seed,storage);
    tick3ac(ctx);
    const policy=schedule3ag(ctx);
    const out=frame3ag(ctx,27,'COOLDOWN',280,'DAY');
    assert.equal(out[0],null);
    held3ag(ctx,undefined); assert.equal(record3ac(ctx).legacyOrderUnknown,true);
    assert.deepEqual(schedule3ag(ctx),policy);
  });
  for (const mode of ['DAY','NIGHT']) {
    check(mode+' same-boot sequenced recovery remains valid; contrary telemetry cannot change the schedule',() => {
      const ctx = createMockContext();
      assert.ok(frame3ag(ctx,27,'SAFE',100,mode));
      assert.ok(event3ae(ctx,'SMOKE_ALARM',28,13));
      const restored = hydrate3ac(ctx,storage);
      clear3ad(restored,event3ae(restored,'SMOKE_SAFE',28,14));
      const policy = schedule3ag(restored), d = record3ac(restored);
      assert.deepEqual([d.eventBoot,d.eventSeq,d.recoveredUptime,d.ppm],['1A2B3C4D','14',28,100]);
      const other = mode==='DAY' ? 'NIGHT' : 'DAY';
      // At 360 ppm the new alarm threshold alone is crossed in DAY->NIGHT,
      // the prior threshold alone in NIGHT->DAY. Neither may mutate schedule.
      for (const state of ['ALARM','WARNING']) {
        const out = frame3ag(restored,28,state,360,other);
        if (out!=null) {
          assert.equal(out[0],null); assert.equal(out[3],null);
          assert.equal(out[2].payload.fsmState,'COOLDOWN');
        }
        assert.deepEqual(schedule3ag(restored),policy);
        assert.deepEqual([d.effective,d.smokeLatched,d.ppm,d.recoveredUptime],['COOLDOWN',false,100,28]);
      }
    });
  }
}

// 3AH: compare the current incident's own provenance, not just the fleet-wide
// replay watermark. All inputs use the actual exported parsers and engine.
const boot3ah = '1A2B3C4D';
function event3ah(ctx, kind, u, seq, withId = true) {
  const modern = seq !== undefined;
  const payload = modern ? {device_id:id('A01'), event_type:kind, boot_id:boot3ah, seq} :
    {event:kind === 'SMOKE_ALARM' ? 'SMOKE_ALERT' : kind};
  if (modern && withId) payload.event_id = id('A01') + '-' + boot3ah + '-' + seq;
  if (u !== null) payload.uptime_s = u;
  if (kind !== 'SENSOR_FAULT') payload.ppm = kind === 'SMOKE_ALARM' ? 480 : 250;
  const topic = route(modern ? 'D:A01/event/alarm' : 'L/event/alarm');
  const parsed = invoke('fn_parse_alarm',{topic,payload:JSON.stringify(payload)},ctx);
  assert.ok(parsed,'input must reach the engine, not stop in the parser mirror cache');
  assert.deepEqual([parsed.deviceId,parsed.eventName,parsed.uptime,parsed.seq],
    [id('A01'),kind,u,modern ? String(seq) : null]);
  const out = invoke('fn_core_fsm_engine',parsed,ctx);
  if (out) {
    const alerts = (out[3] || []).map(m => invoke('fn_alert_dispatcher',m,ctx));
    const audit = out[1] ? invoke('fn_audit_logger',out[1],ctx) : null;
    private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx),audit,alerts]);
  }
  return out;
}
function held3ah(ctx, source, u, seq) {
  const d = record3ac(ctx);
  assert.deepEqual([d.effective,d.smokeLatched],['ALARM',true]);
  assert.deepEqual(d.alarmOnset,{source,u,boot:seq === undefined ? null : boot3ah,
    seq:seq === undefined ? null : String(seq)});
}
function cleared3ah(ctx,out) {
  clear3ad(ctx,out);
  assert.equal(Object.hasOwn(record3ac(ctx),'alarmOnset'),false);
}
for (const storage of ['memory','json']) {
  const restore = ctx => hydrate3ac(ctx,storage);
  const check = (label,fn) => test('3AH '+storage+': '+label,t => { clock3ae(t); fn(); });
  for (const history of ['alarm/recovery','fault']) {
    check(history+' at seq11 cannot lend its identity to a later tagless ALARM',() => {
      const seed = createMockContext();
      if (history === 'fault') assert.ok(event3ah(seed,'SENSOR_FAULT',20,11));
      else {
        assert.ok(event3ah(seed,'SMOKE_ALARM',20,10));
        cleared3ah(seed,event3ah(seed,'SMOKE_SAFE',22,11));
      }
      const ctx = restore(seed);
      assert.ok(event3ah(ctx,'SMOKE_ALARM',28));
      const watermark = c => [record3ac(c).eventBoot,record3ac(c).eventSeq];
      held3ah(ctx,'event',28); assert.deepEqual(watermark(ctx),[boot3ah,'11']);
      const tied = restore(ctx);
      assert.equal(event3ah(tied,'SMOKE_SAFE',28,12),null);
      // Omit only the opaque event_id here: even when the parser lets the
      // stale seq through, the engine must reject it at a later uptime.
      held3ah(tied,'event',28); assert.deepEqual(watermark(tied),[boot3ah,'11']);
      const replay = restore(tied);
      assert.equal(event3ah(replay,'SMOKE_SAFE',29,10,false),null);
      held3ah(replay,'event',28); assert.deepEqual(watermark(replay),[boot3ah,'11']);
      cleared3ah(replay,event3ah(replay,'SMOKE_SAFE',29,13));
      // Fork before offering seq12 twice: the parser intentionally remembers
      // an event_id even if the downstream engine rejects that event.
      const later = restore(ctx);
      cleared3ah(later,event3ah(later,'SMOKE_SAFE',29,12));
      assert.deepEqual(watermark(later),[boot3ah,'12']);
      cleared3ah(tied,event3ah(tied,'SMOKE_SAFE',29));
      assert.deepEqual(watermark(tied),[boot3ah,'11']);
    });
  }
  for (const first of ['tagged','tagless']) {
    check(first+' first: two onsets at 28 are ambiguous in either order',() => {
      const seed = createMockContext();
      const firstSeq = first === 'tagged' ? 13 : undefined;
      assert.ok(event3ah(seed,'SMOKE_ALARM',28,firstSeq));
      held3ah(seed,'event',28,firstSeq);
      const second = restore(seed);
      assert.ok(event3ah(second,'SMOKE_ALARM',28,firstSeq === undefined ? 13 : undefined));
      const ctx = restore(second);
      held3ah(ctx,'event',28);
      assert.deepEqual([record3ac(ctx).eventBoot,record3ac(ctx).eventSeq],[boot3ah,'13']);
      assert.equal(event3ah(ctx,'SMOKE_SAFE',28,14),null);
      held3ah(ctx,'event',28);
      cleared3ah(ctx,event3ah(ctx,'SMOKE_SAFE',29,15));
    });
  }
  check('untimed tagged history and tagless onset cannot order an untimed tagged recovery',() => {
    const seed = createMockContext();
    assert.ok(event3ah(seed,'SENSOR_FAULT',null,11));
    assert.ok(event3ah(seed,'SMOKE_ALARM',null));
    const ctx = restore(seed);
    held3ah(ctx,'event',null);
    assert.equal(event3ah(ctx,'SMOKE_SAFE',null,12),null);
    held3ah(ctx,'event',null);
    assert.deepEqual([record3ac(ctx).eventBoot,record3ac(ctx).eventSeq],[boot3ah,'11']);
  });
  for (const telemetry of [false,true]) {
    check('pure modern: tagged sequence resolves same-second recovery, intervening telemetry='+telemetry,() => {
      const seed = createMockContext();
      assert.ok(event3ah(seed,'SMOKE_ALARM',28,13));
      let ctx = restore(seed);
      if (telemetry) {
        const out = sample3ab(ctx,28,'ALARM',480);
        assert.ok(out); private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx)]);
        ctx = restore(ctx);
      }
      held3ah(ctx,'event',28,13);
      cleared3ah(ctx,event3ah(ctx,'SMOKE_SAFE',28,14));
    });
  }
  check('pure legacy: tied SAFE cannot clear ALARM, a later SAFE can',() => {
    const seed = createMockContext();
    assert.ok(event3ah(seed,'SMOKE_ALARM',28));
    const ctx = restore(seed);
    assert.equal(event3ah(ctx,'SMOKE_SAFE',28),null);
    held3ah(ctx,'event',28);
    cleared3ah(ctx,event3ah(ctx,'SMOKE_SAFE',29));
  });
  check('only the actual tagged onset can authorize recovery without time',() => {
    const seed = createMockContext();
    assert.ok(event3ah(seed,'SMOKE_ALARM',null,13));
    const ctx = restore(seed);
    held3ah(ctx,'event',null,13);
    cleared3ah(ctx,event3ah(ctx,'SMOKE_SAFE',null,14));
  });
  for (const state of ['ALARM','WARNING']) {
    check('newer '+state+' telemetry over threshold replaces older event provenance',() => {
      const seed = createMockContext();
      assert.ok(event3ah(seed,'SMOKE_ALARM',28,13));
      const out = sample3ab(seed,29,state,480);
      assert.ok(out); private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],seed)]);
      const ctx = restore(seed);
      held3ah(ctx,'telemetry',29);
      assert.equal(event3ah(ctx,'SMOKE_SAFE',29,14),null);
      held3ah(ctx,'telemetry',29);
      cleared3ah(ctx,event3ah(ctx,'SMOKE_SAFE',30,15));
    });
  }
}

// 3AI: an incident's own clock/sequence is distinct from an older station clock.
// Fork inputs before parsing: a null parser mirror hit wouldn't test the engine.
function telemetry3ai(ctx,u,state,ppm,mode='DAY') {
  const packet = telemetry3ac('A01',state,ppm,{...thresholds3ag[mode],uptime_s:u});
  if (u === null) delete packet.payload.uptime_s;
  const parsed = invoke('fn_parse_telemetry',packet,ctx);
  assert.ok(parsed,'expected the exported parser to forward this sample');
  assert.deepEqual([parsed.uptime,parsed.fsmState,parsed.ppm],[u,state,ppm]);
  const out = invoke('fn_core_fsm_engine',parsed,ctx);
  if (out) {
    const alerts = (out[3] || []).map(m => invoke('fn_alert_dispatcher',m,ctx));
    const audit = out[1] ? invoke('fn_audit_logger',out[1],ctx) : null;
    private3ac([out,invoke('fn_ui_dashboard_adapter',out[2],ctx),audit,alerts]);
  }
  return out;
}
function seed3ai(history,storage) {
  const c = createMockContext();
  if (history === 'telemetry') assert.ok(telemetry3ai(c,20,'SAFE',100));
  else {
    assert.ok(event3ah(c,'SMOKE_ALARM',18,10));
    cleared3ah(c,event3ah(c,'SMOKE_SAFE',20,11));
  }
  assert.equal(record3ac(c).lastLiveUptime,20);
  return hydrate3ac(c,storage);
}
function foreignSafe3ai(ctx) {
  const boot = 'OTHER001', seq = 14, key = id('A01');
  const p = invoke('fn_parse_alarm',{topic:route('D:A01/event/alarm'),payload:{
    device_id:key,event_type:'SMOKE_SAFE',boot_id:boot,seq,event_id:key+'-'+boot+'-'+seq,
    uptime_s:25,ppm:250}},ctx);
  assert.ok(p); assert.deepEqual([p.eventName,p.bootId,p.seq,p.uptime],['SMOKE_SAFE',boot,'14',25]);
  return invoke('fn_core_fsm_engine',p,ctx);
}
function blocked3ai(ctx,input,source,seq) {
  const snapshot = () => {
    const d = record3ac(ctx);
    return structuredClone([d.deviceState,d.effective,d.smokeLatched,d.alarmOnset,
      d.eventBoot,d.eventSeq,d.lastLiveUptime,d.ppm,d.temp,d.hum,d.mq2Valid,d.dhtValid,schedule3ag(ctx)]);
  };
  const before = snapshot();
  assert.equal(input(ctx),null,'engine must discard an unproven recovery');
  held3ah(ctx,source,null,seq);
  assert.deepEqual(snapshot(),before,'discarded input changed incident, readings, schedule, or watermark');
}
for (const storage of ['memory','json']) {
  const restore = ctx => hydrate3ac(ctx,storage);
  const check = (label,fn) => test('3AI '+storage+': '+label,t => {clock3ae(t); fn();});
  for (const history of ['telemetry','events']) {
    const onset = (seq) => {
      const c = seed3ai(history,storage);
      assert.ok(event3ah(c,'SMOKE_ALARM',null,seq));
      held3ah(c,'event',null,seq);
      assert.equal(record3ac(c).lastLiveUptime,20);
      if (seq !== undefined || history === 'events') {
        assert.deepEqual([record3ac(c).eventBoot,record3ac(c).eventSeq],
          [boot3ah,seq === undefined ? '11' : String(seq)]);
      }
      return restore(c);
    };
    check(history+' @20: an untimed legacy onset owns no chronology',() => {
      const c = onset();
      for (const seq of [undefined,12]) blocked3ai(restore(c),x=>event3ah(x,'SMOKE_SAFE',25,seq),'event');
      for (const mode of ['DAY','NIGHT']) {
        blocked3ai(restore(c),x=>telemetry3ai(x,25,'COOLDOWN',250,mode),'event');
        blocked3ai(restore(c),x=>telemetry3ai(x,25,'SAFE',100,mode),'event');
      }
    });
    check(history+' @20: later event reports cannot timestamp an anonymous incident',() => {
      const seed = onset();
      for (const seq of [undefined,12]) {
        const c = restore(seed);
        event3ah(c,'SMOKE_ALARM',22,seq);
        held3ah(c,'event',null);
        assert.equal(record3ac(c).lastLiveUptime,20);
        for (const next of [undefined,13]) blocked3ai(restore(c),x=>event3ah(x,'SMOKE_SAFE',25,next),'event');
      }
    });
    check(history+' @20: a normal ALARM sample cannot timestamp an anonymous incident',() => {
      const c = onset();
      telemetry3ai(c,22,'ALARM',480);
      held3ah(c,'event',null);
      blocked3ai(restore(c),x=>telemetry3ai(x,25,'COOLDOWN',250),'event');
      blocked3ai(restore(c),x=>event3ah(x,'SMOKE_SAFE',25),'event');
    });
    check(history+' @20: untimed modern onset keeps its own identity',() => {
      const c = onset(13);
      blocked3ai(restore(c),x=>event3ah(x,'SMOKE_SAFE',25),'event',13);
      blocked3ai(restore(c),foreignSafe3ai,'event',13);
      blocked3ai(restore(c),x=>telemetry3ai(x,25,'COOLDOWN',250,'NIGHT'),'event',13);
      const withSample = restore(c);
      telemetry3ai(withSample,22,'ALARM',480);
      held3ah(withSample,'event',null,13);
      blocked3ai(restore(withSample),x=>telemetry3ai(x,25,'COOLDOWN',250),'event',13);
      for (const u of [25,null]) {
        const good = restore(c);
        cleared3ah(good,event3ah(good,'SMOKE_SAFE',u,14));
        assert.deepEqual([record3ac(good).eventBoot,record3ac(good).eventSeq],[boot3ah,'14']);
      }
    });
    check(history+' @20: only the same boot and advancing sequence can date an untimed onset',() => {
      const seed = onset(13), c = restore(seed);
      assert.ok(event3ah(c,'SMOKE_ALARM',22,14));
      held3ah(c,'event',22,14);
      const good = restore(c);
      cleared3ah(good,event3ah(good,'SMOKE_SAFE',23,15));
      const mixed = restore(seed);
      event3ah(mixed,'SMOKE_ALARM',22);
      held3ah(mixed,'event',null);
      blocked3ai(restore(mixed),x=>event3ah(x,'SMOKE_SAFE',25,14),'event');
    });
  }
  check('an untimed telemetry onset also has no recovery clock',() => {
    const c = seed3ai('telemetry',storage);
    assert.ok(telemetry3ai(c,null,'ALARM',480));
    held3ah(c,'telemetry',null);
    assert.equal(record3ac(c).lastLiveUptime,20);
    blocked3ai(restore(c),x=>event3ah(x,'SMOKE_SAFE',25),'telemetry');
    blocked3ai(restore(c),x=>telemetry3ai(x,25,'COOLDOWN',250,'NIGHT'),'telemetry');
  });
  check('timed pure firmware still recovers with its own ordering proof',() => {
    const modern = createMockContext(), legacy = createMockContext();
    assert.ok(event3ah(modern,'SMOKE_ALARM',28,13));
    for (const u of [28,29]) {
      const c = restore(modern);
      cleared3ah(c,event3ah(c,'SMOKE_SAFE',u,14));
    }
    assert.ok(event3ah(legacy,'SMOKE_ALARM',28));
    const c = restore(legacy);
    assert.equal(event3ah(c,'SMOKE_SAFE',28),null);
    held3ah(c,'event',28);
    const later = restore(c);
    cleared3ah(later,event3ah(later,'SMOKE_SAFE',29));
  });
}

// 3AJ: mirror-cache receipt times describe packets, not the source of a retained incident.
// Build each incident with the pinned HEAD or current exported parser and engine. Mutate
// only the persisted fields under test, not the state machine or its outputs.
function verifiedTelemetry3aj(offline=false) {
  const ctx=createMockContext();
  assert.ok(sample3ab(ctx,27,'ALARM',480,{dht_valid:true,temp:26,hum:55}));
  held3ah(ctx,'telemetry',27);
  if (offline) toEngine('fn_parse_lwt',namedLwt3ad(false),ctx);
  return ctx;
}
function public3aj(ctx,out) {
  if (!out) return;
  const ports=invoke('fn_ui_dashboard_adapter',out[2],ctx);
  const audit=out[1] ? invoke('fn_audit_logger',out[1],ctx) : null;
  const notices=(out[3] || []).map(m=>invoke('fn_alert_dispatcher',m,ctx));
  private3ac([out,ports,audit,notices],[TEST_AUTH_TOKEN]);
}
function first3aj(seed,storage,reader) {
  const ctx=hydrate3ac(seed,storage);
  if (reader==='AUTH') {
    const [pass,log]=invoke('fn_auth_service',auth3ac(),ctx);
    assert.equal(JSON.parse(pass.payload).status,'PASS');
    private3ac(log,[TEST_AUTH_TOKEN]);
  } else public3aj(ctx,tick3ac(ctx));
  return ctx;
}
function unknown3aj(ctx,uptime=undefined) {
  const d=record3ac(ctx);
  assert.deepEqual([d.effective,d.deviceState,d.smokeLatched,d.legacyOrderUnknown,
    d.alarmOnset,d.legacyAlarmFloor,d.lastLiveUptime],['ALARM','ALARM',true,true,undefined,undefined,uptime]);
}
for (const storage of ['memory','json']) for (const reader of ['WATCHDOG_TICK','AUTH']) {
  const check=(label,fn)=>test('3AJ '+storage+' / '+reader+': '+label,t=>fn(clock3ae(t)));
  const enter=seed=>first3aj(seed,storage,reader);
  const fork=ctx=>hydrate3ac(ctx,storage);
  const blocked=(ctx,apply,oldUptime=undefined)=>{
    const d=record3ac(ctx), values=[d.ppm,d.mq2Valid,d.temp,d.hum,d.dhtValid], priorSeq=ctx.get('autoCommandSeq');
    const out=apply(ctx);
    if (out) { assert.equal(out[0],null); public3aj(ctx,out); }
    unknown3aj(ctx,oldUptime);
    assert.deepEqual([d.ppm,d.mq2Valid,d.temp,d.hum,d.dhtValid],values);
    assert.equal(ctx.get('autoCommandSeq'),priorSeq);
  };
  for (const delta of [0,1000]) check('HEAD SAFE@20 then untimed ALARM, receipt delta '+delta+' ms',advance=>{
    const seed=createMockContext(), at=Date.now();
    seed3ac(seed,'fn_parse_telemetry',telemetry3ac('A01','SAFE',100));
    advance(delta);
    const untimed=telemetry3ac('A01','ALARM',480);
    delete untimed.payload.uptime_s;
    seed3ac(seed,'fn_parse_telemetry',untimed);
    assert.equal(seed.get('dedup')[id('A01')+'|TELEMETRY||20'],at);
    assert.deepEqual([record3ac(seed).effective,record3ac(seed).lastSeen],['ALARM',at+delta]);
    const ctx=enter(seed);
    unknown3aj(ctx);
    for (const seq of [undefined,12]) blocked(fork(ctx),c=>event3ah(c,'SMOKE_SAFE',25,seq));
    for (const mode of ['DAY','NIGHT']) for (const state of ['COOLDOWN','SAFE'])
      blocked(fork(ctx),c=>telemetry3ai(c,25,state,100,mode));
  });
  check('pure HEAD ALARM@27: even an exact receipt time cannot order recovery',()=>{
    const seed=head3ad(), d=record3ac(seed);
    assert.equal(seed.get('dedup')[id('A01')+'|TELEMETRY||27'],d.lastSeen);
    const ctx=enter(seed);
    unknown3aj(ctx);
    for (const u of [24,27,28]) blocked(fork(ctx),c=>event3ah(c,'SMOKE_SAFE',u,12));
    blocked(fork(ctx),c=>telemetry3ai(c,28,'COOLDOWN',250));
  });
  check('older schema 2: neither station watermarks nor malformed onset prove provenance',()=>{
    const valid={source:'event',u:27,boot:boot3ah,seq:'13'};
    const invalid=[undefined,null,[],{}, {...valid,source:'cache'}, {...valid,u:-1}, {...valid,u:1.5},
      {...valid,u:Number.MAX_SAFE_INTEGER+1}, {...valid,u:'27'}, {...valid,boot:''},
      {...valid,boot:'x'.repeat(49)}, {...valid,boot:null}, {...valid,seq:null}, {...valid,seq:13},
      {...valid,seq:'01'}, {...valid,seq:'1'.repeat(21)}, {...valid,source:'telemetry'}];
    for (const marker of invalid) {
      const seed=verifiedTelemetry3aj(), d=record3ac(seed);
      Object.assign(d,{eventBoot:boot3ah,eventSeq:'13',legacyAlarmFloor:27});
      if (marker===undefined) delete d.alarmOnset; else d.alarmOnset=marker;
      const ctx=enter(seed);
      unknown3aj(ctx,27);
      blocked(ctx,c=>event3ah(c,'SMOKE_SAFE',28,14),27);
    }
    const seed=verifiedTelemetry3aj();
    Object.assign(record3ac(seed),{legacyOrderUnknown:true,legacyAlarmFloor:27});
    unknown3aj(enter(seed),27); // A previously unknown incident never regains trust by accident.
  });
  check('UNKNOWN-order ALARM keeps independently good channels on MQ2 fault and never imports unordered values',()=>{
    for (const dht of [false,true]) {
      const ctx=enter(head3ad()), d=record3ac(ctx);
      const fault=sample3ab(ctx,28,'FAULT',null,{dht_valid:dht,temp:dht?70:null,hum:dht?32:null});
      assert.equal(fault[0],null); public3aj(ctx,fault); unknown3aj(ctx);
      assert.equal(d.sensorFault,true);
      checkUi3ab(ctx,fault,'ALARM',dht ? [null,26,55] : [null,null,null],[false,dht]);
      const later=sample3ab(ctx,30,'SAFE',120,{dht_valid:true,temp:70,hum:32});
      assert.equal(later[0],null); public3aj(ctx,later); unknown3aj(ctx);
      checkUi3ab(ctx,later,'ALARM',dht ? [null,26,55] : [null,null,null],[false,dht]);
    }
  });
  check('verified telemetry @27: restore incident floor, reject stale/tied input, recover at @28',()=>{
    for (const water of [undefined,21,27]) {
      const seed=verifiedTelemetry3aj();
      if (water===undefined) delete record3ac(seed).lastLiveUptime;
      else record3ac(seed).lastLiveUptime=water;
      const ctx=enter(seed);
      held3ah(ctx,'telemetry',27);
      assert.equal(record3ac(ctx).lastLiveUptime,27);
      assert.notEqual(record3ac(ctx).legacyOrderUnknown,true);
      for (const u of [24,27]) {
        const c=fork(ctx); assert.equal(event3ah(c,'SMOKE_SAFE',u,12),null); held3ah(c,'telemetry',27);
        const other=fork(ctx); assert.equal(telemetry3ai(other,u,'COOLDOWN',250),null); held3ah(other,'telemetry',27);
      }
      for (const input of [c=>event3ah(c,'SMOKE_SAFE',28,12),c=>telemetry3ai(c,28,'COOLDOWN',250)]) {
        const c=fork(ctx); cleared3ah(c,input(c));
      }
    }
  });
  check('verified tagged @27/11: only comparable time and the active boot authorize recovery',()=>{
    const seed=createMockContext();
    assert.ok(event3ah(seed,'SMOKE_ALARM',27,11));
    const ctx=enter(seed); held3ah(ctx,'event',27,11);
    assert.notEqual(record3ac(ctx).legacyOrderUnknown,true);
    const foreign=fork(ctx);
    assert.equal(alarmVariant3ab(foreign,'SMOKE_SAFE',30,14,'OTHER001'),null);
    held3ah(foreign,'event',27,11);
    const stale=fork(ctx);
    assert.equal(event3ah(stale,'SMOKE_SAFE',24,12),null); held3ah(stale,'event',27,11);
    for (const u of [27,28]) {
      const c=fork(ctx); cleared3ah(c,event3ah(c,'SMOKE_SAFE',u,12));
    }
  });
  check('verified untimed tagged onset only accepts the advancing sequence of the same boot',()=>{
    const seed=createMockContext();
    assert.ok(event3ah(seed,'SMOKE_ALARM',null,13));
    const ctx=enter(seed); held3ah(ctx,'event',null,13);
    assert.notEqual(record3ac(ctx).legacyOrderUnknown,true);
    for (const input of [c=>event3ah(c,'SMOKE_SAFE',25),foreignSafe3ai,c=>telemetry3ai(c,25,'COOLDOWN',250)])
      blocked3ai(fork(ctx),input,'event',13);
    for (const u of [25,null]) {
      const c=fork(ctx); cleared3ah(c,event3ah(c,'SMOKE_SAFE',u,14));
    }
  });
  check('offline SAFE keeps the non-alarm floor; offline FAULT survives presence until valid MQ2',()=>{
    const safe=enter(head3ad('SAFE',true));
    assert.equal(record3ac(safe).lastLiveUptime,27);
    const prior=record3ac(safe).effective;
    assert.equal(event3ah(safe,'SMOKE_SAFE',24,12),null);
    assert.equal(record3ac(safe).effective,prior);
    const fault=enter(head3ad('FAULT',true)), d=record3ac(fault);
    if (d.status==='OFFLINE') public3aj(fault,reconnect3ad(fault,'KEEP_ALIVE'));
    assert.deepEqual([d.effective,d.sensorFault],['FAULT',true]);
    const out=sample3ab(fault,29,'SAFE',100);
    checkUi3ab(fault,out,'SAFE',[100,null,null],[true,false]); public3aj(fault,out);
    assert.deepEqual([d.effective,d.sensorFault],['SAFE',false]);
  });
}
