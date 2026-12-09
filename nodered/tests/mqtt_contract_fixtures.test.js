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
    assert.ok(['legacy','target','firmware_golden','oversize_candidate','oversize_topic'].includes(m.shape));
    assert.ok([0,1].includes(m.qos));
    assert.equal(typeof m.retain, 'boolean');
    assert.match(topic(m), /^Nhom09\/smoke\//);
    if (m.shape === 'firmware_golden' && m.topic.endsWith('/telemetry')) {
      assert.equal(m.payload.schema_ver, undefined, 'live telemetry has no schema_ver');
    } else if (m.shape !== 'legacy') assert.equal(m.payload.schema_ver, 2, m.id);
  }
});

test('compact UTF-8 payload lengths are literal byte counts (not UTF-16, not MQTT frames)', () => {
  for (const m of messages.values()) {
    const bytes = byteLen(JSON.stringify(m.payload));
    assert.equal(m.payload_utf8_bytes, bytes, m.id);
    if (m.shape === 'oversize_candidate') assert.ok(bytes > 432);
    else assert.ok(bytes <= 432, m.id + ' exceeds candidate payload budget');
    if (m.shape === 'oversize_topic') assert.ok(byteLen(topic(m)) > 72, m.id);
    else assert.ok(byteLen(topic(m)) <= 72, m.id + ' exceeds candidate topic budget');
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
    assert.deepEqual([a.payload.event,a.payload.event_type], [raw,canonical]);
    assert.deepEqual(a.payload,b.payload);
    assert.equal(a.wire_utf8,b.wire_utf8, 'A01 must publish the same bytes on both routes');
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
  assert.equal(ack.payload.cmd, 'cmd_' + cmd.topic.split('/').at(-1));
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
      const state = ack.payload.applied_state;
      assert.deepEqual([state.schedule,state.alarm_th,state.safe_th], [mode,a,safe]);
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
  assert.deepEqual([old,flat,tooLarge,...split].map(m=>m.payload_utf8_bytes),[150,306,646,354,354]);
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
      assert.equal(m.payload.status,m.topic === 'L/lwt' ? 'offline' : 'OFFLINE'); slots.add(topic(m));
    }
  }
  assert.equal(slots.size,4); assert.ok(!slots.has(topic(mw[0])));
});

const statusStateFields = ['fan','buzzer','mode','fsm_state'];
const rejection = new Set(['REJECTED_SAFETY_LOCK','REJECTED_BAD_PAYLOAD','REJECTED_UNKNOWN_ACTION']);
const kindOf = cmd => 'cmd_' + cmd.topic.split('/').at(-1);

test('every additive ACK preserves the legacy flat snapshot and the lower-case command kind', () => {
  for (const m of messages.values()) {
    if (!/^(?:D:A0[123]|L)\/status$/.test(m.topic) || m.shape === 'legacy') continue;
    const p = m.payload;
    if (p.cmd === 'system') {
      assert.equal(p.detail,'AUTH_PASS'); assert.equal(p.cmd_id,undefined);
    } else {
      assert.match(p.cmd,/^cmd_(fan|buzzer|scheduler|mode)$/);
      assert.ok(p.cmd_id.length,m.id);
    }
    assert.ok(p.detail.length && p.device_id.length,m.id);
    assert.equal(p.schema_ver,2);
    assert.ok(['auto','manual'].includes(p.source_mode));
    assert.ok(p.result === 'ACCEPTED' || rejection.has(p.result),m.id);
    for (const k of statusStateFields) {
      assert.equal(typeof p[k],'string',m.id + ':' + k);
      assert.equal(p.applied_state[k],p[k],m.id + ':' + k);
    }
    assert.ok(['ON','OFF'].includes(p.fan) && ['ON','OFF'].includes(p.buzzer));
    assert.ok(['AUTO','MANUAL'].includes(p.mode));
    assert.ok(['SAFE','WARNING','ALARM','COOLDOWN'].includes(p.fsm_state));
    assert.deepEqual([m.qos,m.retain],[0,false]);
  }
  const legacy = body('ack-legacy-uncorrelated');
  assert.deepEqual(Object.keys(legacy).sort(),['device_id','cmd','result','detail',...statusStateFields].sort());
});

test('A01 publishes byte-identical additive status on V1 and V2 for all four actuator/schedule command kinds', () => {
  const rows = inputs('a01-status-additive'), seen = new Set();
  for (let i=0; i<rows.length; i+=3) {
    const [cmd,v1,v2]=rows.slice(i,i+3);
    assert.deepEqual([v1.topic,v2.topic],['L/status','D:A01/status']);
    assert.equal(cmd.payload.device_id, f.stations.A01.device_id);
    matchAck(cmd,v1); matchAck(cmd,v2);
    assert.deepEqual(Buffer.from(JSON.stringify(v1.payload)),Buffer.from(JSON.stringify(v2.payload)));
    seen.add(v2.payload.cmd);
  }
  assert.deepEqual([...seen].sort(),['cmd_buzzer','cmd_fan','cmd_mode','cmd_scheduler']);
});

test('Rule 1 automatic fan keeps AUTO; a manual fan explicitly reports MANUAL', () => {
  const [alarm,cmd,ack] = inputs('auto-fan-no-manual-latch'); matchAck(cmd,ack);
  assert.deepEqual([cmd.payload.action,cmd.payload.source_mode],['ON','auto']);
  assert.deepEqual([alarm.payload.fsm_state,ack.payload.applied_state.fsm_state,
    ack.payload.applied_state.fan,ack.payload.applied_state.mode],['ALARM','ALARM','ON','AUTO']);
  assert.equal(body('ack-fixture-manual-fan').applied_state.mode,'MANUAL');
});

// Synthetic consumer with a virtual clock. This verifies fixture expectations only: no UI,
// rule engine, transport delivery, idempotency implementation or physical actuator is run.
function pending(cmd,deadline) {
  let state='pending';
  return (at,ack) => {
    if (state !== 'pending') return state;
    if (at >= deadline) return state='unconfirmed';
    if (!ack || ack.payload.device_id !== cmd.payload.device_id || !ack.payload.cmd_id ||
        ack.payload.cmd_id !== cmd.payload.cmd_id || ack.payload.cmd !== kindOf(cmd) ||
        ack.payload.source_mode !== cmd.payload.source_mode) return state;
    if (ack.payload.result === 'ACCEPTED') state='applied';
    else if (rejection.has(ack.payload.result)) state='rejected';
    return state;
  };
}

test('rejected interlock, invalid typed payload and unknown action never claim applied', () => {
  const rows=inputs('rejected-command-results');
  for (const [i,reason] of [...rejection].entries()) {
    const [cmd,ack]=rows.slice(i*2,i*2+2), result=pending(cmd,100);
    assert.equal(ack.payload.cmd,kindOf(cmd));
    assert.equal(ack.payload.result,reason);
    assert.equal(result(10,ack),'rejected');
    const state = ack.payload.applied_state;
    if (reason === 'REJECTED_SAFETY_LOCK') {
      assert.equal(cmd.payload.action,'OFF');
      assert.deepEqual([state.fsm_state,state.fan,state.mode],['ALARM','ON','AUTO']);
    } else {
      if (reason === 'REJECTED_BAD_PAYLOAD') assert.notEqual(typeof cmd.payload.action,'string');
      else assert.equal(cmd.payload.action,'INVALID');
      assert.deepEqual([state.fsm_state,state.fan,state.mode],['SAFE','OFF','AUTO']);
    }
  }
});

test('wrong ID (including valid ID + suffix), device or kind never completes a pending command', () => {
  const [cmd,...acks]=inputs('pending-correlation'), e=group('pending-correlation').expected;
  const [wrong,suffix,device,kind,hit]=acks, update=pending(cmd,e.deadline_ms);
  assert.notEqual(wrong.payload.cmd_id,cmd.payload.cmd_id);
  assert.equal(suffix.payload.cmd_id,cmd.payload.cmd_id+'-old');
  assert.notEqual(device.payload.device_id,cmd.payload.device_id);
  assert.notEqual(kind.payload.cmd,kindOf(cmd));
  assert.equal(e.ignore_first,4);
  acks.slice(0,-1).forEach((a,i)=>assert.equal(update(1+i,a),'pending'));
  assert.equal(update(e.match_ms,hit),'applied');
});

test('deadline, late ACK, duplicate ACK and uncorrelated legacy status cannot confirm a pending command', () => {
  const [cmd,ack,legacy]=inputs('late-timeout'), e=group('late-timeout').expected;
  const update=pending(cmd,e.deadline_ms);
  assert.equal(legacy.payload.device_id,cmd.payload.device_id);
  assert.equal(legacy.payload.cmd,kindOf(cmd)); assert.equal(legacy.payload.cmd_id,undefined);
  assert.equal(update(1,legacy),'pending');
  assert.equal(update(e.deadline_ms-1),'pending');
  assert.equal(update(e.deadline_ms),e.without_ack);
  assert.equal(update(e.late_ms,ack),e.late_ack);
  assert.equal(pending(cmd,e.deadline_ms)(e.late_ms,ack),'unconfirmed');
  const current=pending(cmd,e.deadline_ms);
  assert.equal(current(1,ack),'applied');
  assert.equal(current(2,ack),'applied');
});

test('exact legacy presence bodies: lowercase will QoS1 and lowercase online birth QoS0 share one retained slot', () => {
  const rows=inputs('legacy-presence-exact'), slots=new Map();
  for (const [i,s] of stations.entries()) {
    const [will,birth]=rows.slice(i*2,i*2+2), id=f.stations[s].device_id;
    assert.deepEqual(will.payload,{device_id:id,status:'offline',eventType:'LWT'});
    assert.deepEqual(birth.payload,{device_id:id,status:'online'});
    assert.deepEqual([will.qos,birth.qos],[1,0]);
    for (const m of [will,birth]) {
      assert.equal(m.topic,'L/lwt'); assert.equal(m.retain,true);
      slots.set(topic(m),m.payload);
    }
  }
  assert.equal(slots.size,1);
  assert.deepEqual([...slots.values()],[rows.at(-1).payload]); // last publication only, not fleet state
});

test('actual UTF-8 budget: 432/72 allowed, 433/72 and 432/73 rejected separately even with a 512 B wire frame', () => {
  const rows=inputs('application-byte-boundary');
  const measured=rows.map(m=>{
    const json=JSON.stringify(m.payload), p=byteLen(json), t=byteLen(topic(m));
    assert.ok(p>json.length,'non-ASCII scalar must exercise UTF-8');
    assert.equal(m.qos,1);
    const remaining=2+t+2+p; // MQTT 3.1.1 topic length + topic + packet ID + compact JSON
    assert.ok(remaining>=128 && remaining<16384); // two remaining-length bytes
    return [p,t,1+2+remaining,p<=432 && t<=72];
  });
  assert.deepEqual(measured,[[432,72,511,true],[433,72,512,false],[432,73,512,false]]);
  const e=group('application-byte-boundary').expected;
  assert.deepEqual(measured,rows.map((_,i)=>[e.payload_bytes[i],e.topic_bytes[i],e.qos1_wire_bytes[i],e.admitted[i]]));
});

test('selected firmware wire goldens encode complete bytes, stable identifiers and actual flat history', () => {
  const goldens=f.messages.filter(m=>m.shape==='firmware_golden');
  assert.deepEqual(goldens.map(m=>m.id).sort(), [
    'SMOKE_ALARM-v1','SMOKE_ALARM-v2','SMOKE_SAFE-v1','SMOKE_SAFE-v2',
    'ack-fixture-NIGHT-A01','auth-ack-locked-night','history-flat','telemetry-locked-night'].sort());
  for (const m of goldens) {
    assert.deepEqual(JSON.parse(m.wire_utf8),m.payload,m.id);
    assert.equal(byteLen(m.wire_utf8),m.wire_utf8_bytes,m.id);
    assert.ok(m.wire_utf8_bytes<=432);
    if (m.payload.event_id) {
      const p=m.payload;
      assert.match(p.boot_id,/^[A-F0-9]{8}$/);
      assert.equal(p.event_id,[p.device_id,p.boot_id,p.seq].join('-'));
    }
  }
  const h=body('history-flat');
  assert.deepEqual(Object.keys(h),['schema_ver','device_id','boot_id','seq','event_id','sync_seq','ts','type','event_type','mq2_ppm','temp','hum','fan','buzzer','state','mq2_valid','dht_valid']);
  assert.equal(h.type,h.event_type); assert.equal(h.event_type,'TELEMETRY');
  assert.equal(h.sync_seq,h.seq); assert.ok(!('records' in h));
  assert.equal(msg('history-batch-1').shape,'target','future reader example, not an emitted batch');
});

// Ordered synthetic wire observations only; native tests exercise the policy and real formatters.
test('night-reconnect-auth: NIGHT survives a same-boot reconnect and original scheduler ACK is replayed', () => {
  const id='night-reconnect-auth', e=group(id).expected;
  const [cmd,ack,offline,online,auth,sys,telem,retry,replay]=inputs(id);
  assert.equal(e.same_boot,true);
  matchAck(cmd,ack); assert.equal(cmd.payload.mode,'NIGHT');
  assert.deepEqual([offline.topic,offline.payload.status,online.topic,online.payload.status],
    ['L/lwt','offline','L/lwt','online']);
  assert.equal(auth.topic,'G/auth/response/'+f.stations.A01.device_id);
  assert.equal(auth.payload.status,'PASS'); assert.equal(auth.payload.session_key,'FIXTURE_ONLY_INVALID_SESSION');
  assert.equal(auth.payload.config.alarm_threshold_ppm,e.auth_default_alarm);
  for (const m of [sys,telem]) {
    assert.equal(m.payload.device_id,cmd.payload.device_id);
    assert.ok(!('session_key' in m.payload) && !('secret_token' in m.payload));
  }
  assert.equal(sys.payload.detail,'AUTH_PASS'); assert.equal(sys.payload.cmd,'system');
  assert.equal(sys.payload.result,'ACCEPTED'); assert.equal(sys.payload.cmd_id,undefined);
  for(const a of [ack,sys,replay]) {
    const {schedule,alarm_th,safe_th}=a.payload.applied_state;
    assert.deepEqual([schedule,alarm_th,safe_th],[e.schedule,e.alarm_th,e.safe_th]);
  }
  assert.deepEqual([telem.payload.alarm_th,telem.payload.safe_th],[350,262.5]);
  assert.notEqual(telem.payload.alarm_th,auth.payload.config.alarm_threshold_ppm);
  assert.deepEqual(retry.payload,cmd.payload); assert.equal(replay.wire_utf8,ack.wire_utf8);
});

// Offline fixture assertions; the native bridge tests establish admission, generations and retry.
test('auth-under-backpressure: both reachable saturation states retain the NIGHT auth ACK contract', () => {
  const id='auth-under-backpressure', e=group(id).expected;
  const [cmd,schedulerAck,auth,sys,telem]=inputs(id);
  matchAck(cmd,schedulerAck);
  assert.equal(cmd.payload.mode,'NIGHT');
  assert.deepEqual(e.control_capacity,{commands:4,reply_credits:6});
  assert.deepEqual(e.saturated_cases.map(s=>[s.queued_commands,s.ready_replies,s.reserved_replies]),
    [[4,2,4],[0,6,0]]);
  for (const s of e.saturated_cases) {
    assert.equal(s.queued_commands,s.reserved_replies);
    assert.equal(s.ready_replies+s.reserved_replies,e.control_capacity.reply_credits);
  }
  assert.equal(e.auth_uses_generic_credit,false);
  assert.equal(e.generation_policy,'latest-wins');
  assert.deepEqual(e.route_attempts.map(a=>[a.legacy_ok,a.scoped_ok,a.ack_pending]),
    [[true,false,true],[true,true,false]]);
  assert.equal(auth.payload.status,'PASS');
  assert.equal(auth.payload.config.alarm_threshold_ppm,400);
  assert.equal(sys.payload.device_id,cmd.payload.device_id);
  assert.equal(auth.topic,'G/auth/response/'+sys.payload.device_id);
  assert.equal(sys.payload.cmd,'system');
  assert.equal(sys.payload.detail,'AUTH_PASS');
  assert.equal(sys.payload.result,'ACCEPTED');
  assert.ok(!('cmd_id' in sys.payload));
  assert.ok(!sys.wire_utf8.includes(auth.payload.session_key));
  const state=sys.payload.applied_state;
  assert.deepEqual([e.schedule,e.alarm_th,e.safe_th],['NIGHT',350,262.5]);
  assert.deepEqual([state.schedule,state.alarm_th,state.safe_th],[e.schedule,e.alarm_th,e.safe_th]);
  assert.deepEqual([telem.payload.alarm_th,telem.payload.safe_th],[e.alarm_th,e.safe_th]);
});
