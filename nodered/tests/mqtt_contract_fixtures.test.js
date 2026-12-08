'use strict';

// Offline schema checks, not an MQTT client or a substitute for exercising firmware / flow / web.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const f = require('../../tests/fixtures/mqtt_contract_v2_fixtures.json');
const messages = new Map(f.messages.map(m => [m.id, m]));
const groups = new Map(f.scenarios.map(s => [s.id, s]));
const stations = ['A01', 'A02', 'A03'];
const byteLen = s => Buffer.byteLength(s, 'utf8');
const msg = id => { assert.ok(messages.has(id), 'missing message: ' + id); return messages.get(id); };
const group = id => { assert.ok(groups.has(id), 'missing scenario: ' + id); return groups.get(id); };
const inputs = id => group(id).inputs.map(msg);
const body = id => msg(id).payload;
const topic = m => {
  const [prefix, ...tail] = m.topic.split('/');
  assert.ok(tail.length && tail.every(x => /^[A-Za-z0-9_]+$/.test(x)), 'literal route only');
  if (prefix === 'L' || prefix === 'G') return f.routes[prefix] + '/' + tail.join('/');
  assert.match(prefix, /^D:A0[123]$/);
  const st = f.stations[prefix.slice(2)];
  assert.equal(m.payload.device_id, st.device_id);
  return f.routes.D.replace('{room}', st.room).replace('{device_id}', st.device_id) + '/' + tail.join('/');
};

test('catalog: unique typed messages, literal topics and valid scenario references', () => {
  assert.equal(f.format, 1);
  assert.deepEqual(Object.keys(f.stations).sort(), stations);
  assert.equal(messages.size, f.messages.length);
  assert.equal(groups.size, f.scenarios.length);
  const used = new Set(f.scenarios.flatMap(s => {
    assert.ok(['2','2/3'].includes(s.phase));
    assert.ok(s.inputs.length && Object.keys(s.expected).length);
    s.inputs.forEach(msg);
    return s.inputs;
  }));
  assert.equal(used.size, messages.size);
  for (const m of messages.values()) {
    assert.ok(['legacy','target','oversize_candidate'].includes(m.shape));
    assert.ok([0,1].includes(m.qos));
    assert.equal(typeof m.retain, 'boolean');
    assert.match(topic(m), /^Nhom09\/smoke\//);
    if (m.shape !== 'legacy') assert.equal(m.payload.schema_ver, 2, m.id);
  }
});

test('compact UTF-8 payload lengths are literal byte counts (not UTF-16, not MQTT frames)', () => {
  for (const m of messages.values()) {
    const bytes = byteLen(JSON.stringify(m.payload));
    assert.equal(m.payload_utf8_bytes, bytes, m.id);
    if (m.shape === 'oversize_candidate') assert.ok(bytes > 432);
    else assert.ok(bytes <= 432, m.id + ' exceeds candidate payload budget');
    assert.ok(byteLen(topic(m)) <= 72, m.id + ' exceeds candidate topic budget');
  }
  const s = JSON.stringify(body('auth-A02-pass'));
  assert.ok(byteLen(s) > s.length, 'multibyte coverage');
});

test('three auth request/PASS/REJECTED shapes have distinct, invalid fixture credentials and measured sizes', () => {
  for (const [i, st] of stations.entries()) {
    const [req, pass, reject] = inputs('auth-' + st);
    assert.equal(req.topic, 'G/auth/request');
    assert.equal(req.payload.device_id, f.stations[st].device_id);
    assert.equal(req.payload.mac_address, 'NOT-A-MAC');
    assert.equal(req.payload.secret_token, 'FIXTURE_ONLY_NOT_A_CREDENTIAL');
    assert.equal(pass.payload.session_key, 'FIXTURE_ONLY_INVALID_SESSION');
    assert.equal(pass.topic, 'G/auth/response/' + req.payload.device_id);
    assert.equal(pass.payload.assigned_topology.room, f.stations[st].room);
    assert.equal(reject.topic, pass.topic);
    assert.deepEqual([pass.payload.status,pass.payload.status_code,reject.payload.status,reject.payload.status_code],
      ['PASS',200,'REJECTED',401]);
    assert.ok(!('session_key' in reject.payload));
    assert.deepEqual([req.payload_utf8_bytes, pass.payload_utf8_bytes, reject.payload_utf8_bytes], [149,[353,354,354][i],154]);
  }
});

test('A01 route pairs: same sample and stable event identity; onset, recovery and sensor fault are distinct', () => {
  const [lv, dv] = inputs('dual-telemetry');
  assert.equal(lv.topic, 'L/telemetry');
  assert.equal(dv.topic, 'D:A01/telemetry');
  assert.deepEqual(lv.payload, dv.payload);
  const ids = new Set();
  for (const [g,raw,canonical] of [['smoke-onset','SMOKE_ALERT','SMOKE_ALARM'],['smoke-recovery','SMOKE_SAFE','SMOKE_SAFE']]) {
    const [a,b] = inputs(g);
    assert.deepEqual([a.topic,b.topic], ['L/event/alarm','D:A01/event/alarm']);
    assert.deepEqual([a.payload.event,b.payload.event_type], [raw,canonical]);
    assert.equal(a.payload.event_id,b.payload.event_id);
    assert.equal(a.payload.device_id,b.payload.device_id);
    ids.add(a.payload.event_id);
  }
  assert.equal(ids.size, 2);
  assert.equal(group('smoke-recovery').expected.to, 'COOLDOWN');
  const fault = inputs('sensor-fault')[0].payload;
  assert.equal(fault.event_type, 'SENSOR_FAULT'); assert.equal(fault.mq2_valid, false); assert.equal(fault.ppm, null);
});

test('Rule 1 local and Rule 5 same-floor evacuation fixtures encode different recipients/actions', () => {
  const [smoke,fan,buzzer,ack] = inputs('rule1-local');
  assert.ok(smoke.payload.mq2_ppm >= smoke.payload.alarm_th && smoke.payload.mq2_ppm < 600);
  assert.ok(smoke.payload.temp >= 50);
  assert.deepEqual([fan.topic,buzzer.topic], ['D:A01/cmd/fan','D:A01/cmd/buzzer']);
  assert.deepEqual([fan.payload.action,buzzer.payload.action], ['ON','UNMUTE']);
  assert.equal(buzzer.payload.cmd_class, undefined);
  assert.equal(ack.payload.cmd_id, buzzer.payload.cmd_id);
  const [before,after,...targets] = inputs('rule5-cross-zone');
  assert.ok(before.payload.mq2_ppm < 600 && after.payload.mq2_ppm >= 600);
  assert.deepEqual(targets.map(m => m.topic), ['D:A02/cmd/buzzer','D:A03/cmd/buzzer']);
  for (const m of targets) {
    assert.equal(m.payload.action,'EVAC');
    assert.equal(m.payload.cmd_class, 'CMD-ZONE-EVACUATION');
    assert.notEqual(m.payload.cmd_id, m.payload.cmd_class);
    assert.equal(m.payload.origin_device_id, f.stations.A01.device_id);
  }
  assert.equal(new Set(targets.map(m => m.payload.cmd_id)).size, targets.length);
});

test('simultaneous watchdog contains two stale devices for one virtual tick and one fresh control', () => {
  const id = 'simultaneous-watchdog', e = group(id).expected;
  assert.deepEqual(inputs(id).map(m => m.payload.device_id), stations.map(s => f.stations[s].device_id));
  const stale = stations.filter(s => e.watchdog_tick_ms-e.last_seen_ms[s] > e.timeout_after_ms);
  assert.deepEqual(stale, ['A01','A02']); assert.deepEqual(e.offline,stale);
  assert.deepEqual(e.online,['A03']); assert.equal(e.distinct_offline_notifications,2);
});

function matchAck(cmd, ack) {
  assert.equal(ack.payload.device_id,cmd.payload.device_id);
  assert.equal(ack.payload.cmd_id,cmd.payload.cmd_id);
  assert.equal(ack.payload.source_mode,cmd.payload.source_mode);
  assert.ok(['manual','auto'].includes(cmd.payload.source_mode));
  assert.equal(ack.payload.result,'ACCEPTED');
  assert.ok(Object.keys(ack.payload.applied_state).length);
}
test('scheduler DAY and NIGHT each cover three station commands and corresponding applied ACKs', () => {
  const keys = new Set();
  for (const [mode,a,safe] of [['DAY',400,300],['NIGHT',350,262.5]]) {
    const rows = inputs('scheduler-' + mode.toLowerCase());
    assert.equal(rows.length, 2*stations.length);
    stations.forEach((s,i) => {
      const cmd=rows[2*i], ack=rows[2*i+1]; matchAck(cmd,ack);
      assert.deepEqual([cmd.topic,ack.topic], ['D:'+s+'/cmd/scheduler','D:'+s+'/status']);
      assert.equal(cmd.payload.mode,mode); assert.equal(cmd.payload.source_mode,'auto');
      assert.deepEqual(ack.payload.applied_state,{schedule:mode,alarm_th:a,safe_th:safe});
      keys.add(cmd.payload.cmd_id);
    });
  }
  assert.equal(keys.size,6);
});

test('source_mode / cmd_id and applied_state are explicit; A01 dual reset is one logical action', () => {
  const [cmd,ack] = inputs('manual-correlation'); matchAck(cmd,ack);
  assert.equal(cmd.payload.source_mode,'manual'); assert.equal(ack.payload.applied_state.fan,'ON');
  const [v1,v2,ra] = inputs('dual-reset'); matchAck(v1,ra); matchAck(v2,ra);
  assert.deepEqual(v1.payload,v2.payload);
  assert.deepEqual([v1.topic,v2.topic],['L/cmd/buzzer','D:A01/cmd/buzzer']);
  assert.equal(v1.payload.action,'EVAC_CLEAR'); assert.equal(ra.payload.applied_state.evac_active,false);
});

test('identified flat / records[] carry stable IDs; oversized candidate is split, anonymous V1 stays unknown', () => {
  const [old,flat,...batches] = inputs('history-shapes');
  const [tooLarge,...split] = inputs('history-budget');
  assert.equal(old.payload.device_id,undefined); assert.equal(old.payload.event_id,undefined);
  assert.equal(old.topic,'L/history/sync'); assert.equal(flat.topic,old.topic);
  assert.equal(tooLarge.shape,'oversize_candidate'); assert.ok(tooLarge.payload_utf8_bytes > 432);
  assert.deepEqual(split,batches);
  assert.deepEqual(batches.flatMap(b => b.payload.records), tooLarge.payload.records);
  const {schema_ver,...flatRow} = flat.payload;
  assert.deepEqual(flatRow,batches[0].payload.records[0]);
  const ids = new Set(), keys = new Set();
  for (const b of batches) {
    assert.equal(b.topic,'D:A02/history/sync');
    for (const row of b.payload.records) {
      assert.equal(row.device_id,b.payload.device_id);
      assert.ok(row.event_id && row.boot_id && Number.isInteger(row.seq));
      ids.add(row.event_id); keys.add(JSON.stringify([row.device_id,row.boot_id,row.seq]));
    }
  }
  assert.equal(ids.size,2); assert.equal(keys.size,2);
  assert.deepEqual([old,flat,tooLarge,...split].map(m=>m.payload_utf8_bytes),[150,269,572,317,317]);
});

test('middleware birth/close/will retained slot is separate from device presence', () => {
  const mw = inputs('middleware-status');
  assert.deepEqual(mw.map(m=>m.payload.middleware),['ONLINE','OFFLINE','CRASHED']);
  assert.equal(new Set(mw.map(topic)).size,1);
  const slots = new Set();
  for (const m of [...mw,...inputs('fleet-presence')]) {
    assert.equal(m.qos,1); assert.equal(m.retain,true);
    if (mw.includes(m)) {
      assert.equal(m.topic,'L/middleware/status'); assert.equal(m.payload.device_id,undefined);
    } else {
      assert.equal(m.payload.status,'OFFLINE'); slots.add(topic(m));
    }
  }
  assert.equal(slots.size,4); assert.ok(!slots.has(topic(mw[0])));
});
