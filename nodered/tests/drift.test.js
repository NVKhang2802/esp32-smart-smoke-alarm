// End-to-end drift contract. All mutations are confined to a disposable copy.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

test('12/12 SSOT: byte equality, surgical apply and fail-closed inventory', t => {
  const repo = path.resolve(__dirname, '..');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-flow-drift-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, 'scripts'));
  const script = path.join(scratch, 'scripts/sync_functions.js');
  const flow = path.join(scratch, 'flows_smoke_detector.json');
  fs.copyFileSync(path.join(repo, 'scripts/sync_functions.js'), script);
  fs.copyFileSync(path.join(repo, 'flows_smoke_detector.json'), flow);
  fs.cpSync(path.join(repo, 'functions'), path.join(scratch, 'functions'), { recursive: true });
  const run = (mode, code) => {
    const p = spawnSync(process.execPath, [script, mode], { encoding: 'utf8' });
    if (p.error) throw p.error;
    assert.equal(p.status, code, p.stdout + p.stderr);
    return p.stdout + p.stderr;
  };
  const read = () => fs.readFileSync(flow, 'utf8');
  const original = read();
  const lastWrite = fs.statSync(flow, { bigint: true }).mtimeNs;
  const baseline = run('--check', 0);
  assert.match(baseline, /56 nodes; 12 managed functions; 4 export-only functions/);
  assert.match(baseline, /12\/12 UTF-8 function bodies match/);
  run('--apply', 0);
  assert.equal(read(), original);
  assert.equal(fs.statSync(flow, { bigint: true }).mtimeNs, lastWrite);

  const nodes = JSON.parse(original);
  // The 56-node audited Phase 3A graph, including every output/edge in order.
  // Sort nodes by ID so reordering the outer JSON array alone isn't a wiring change.
  const wiring = nodes.map(n => [n.id,n.type,n.outputs ?? null,n.wires ?? null])
    .sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  assert.equal(createHash('sha256').update(JSON.stringify(wiring)).digest('hex'),
    'fdcc69f5ae612a5a2215deae768b7e6030ca30bff9b7808e50811cdfc8f95ea8','Phase 3A wiring changed');

  const paired = {
    fn_ui_dashboard_adapter: 'ui_dashboard_adapter', fn_auth_service: 'auth_service', fn_parse_telemetry: 'parse_telemetry',
    fn_parse_alarm: 'parse_alarm', fn_parse_keepalive: 'parse_keepalive',
    fn_parse_lwt: 'parse_lwt', fn_parse_history_sync: 'parse_history_sync',
    fn_parse_status: 'parse_status', fn_scheduler_tick: 'scheduler_tick',
    fn_core_fsm_engine: 'core_engine', fn_alert_dispatcher: 'alert_dispatcher',
    fn_command_dispatcher: 'command_dispatcher'
  };
  const exportOnly = ['fn_parse_scheduler', 'fn_parse_fault_injection',
    'fn_watchdog_scheduler', 'fn_audit_logger'];
  assert.deepEqual(nodes.filter(n => n.type === 'function').map(n => n.id).sort(),
    [...Object.keys(paired), ...exportOnly].sort());
  for (const [id, source] of Object.entries(paired)) {
    const actual = Buffer.from(nodes.find(n => n.id === id).func, 'utf8');
    assert.deepEqual(actual, fs.readFileSync(path.join(repo, 'functions', source + '.js')), id);
  }
  const managed = nodes.filter(n => ['fn_parse_alarm', 'fn_parse_lwt', 'fn_ui_dashboard_adapter'].includes(n.id));
  // Include nested decoy func keys, including an identical old value, and CRLF.
  nodes[0].nested = { func: managed[0].func, text: '"func": "{}"' };
  const render = data => JSON.stringify(data, null, '\t').replace(/\n/g, '\r\n') + '\r\n \t';
  const fixture = render(nodes);
  fs.writeFileSync(flow, fixture);
  for (const n of managed) {
    const file = path.join(scratch, 'functions', n.id.slice(3) + '.js');
    n.func += '\r\n// Đồng bộ: "func", { } \\\\ \t';
    fs.writeFileSync(file, n.func);
  }
  const output = run('--check', 1);
  for (const n of managed) assert.ok(output.includes(n.id));
  assert.equal(read(), fixture, '--check must never write');
  run('--apply', 0);
  assert.equal(read(), render(nodes), 'only the three direct func tokens may change');
  run('--check', 0);

  // Include equal-size substitutions: a count-only guard would silently accept them.
  const invalidEdits = [
    ns => { ns.find(n => n.id === 'fn_parse_status').id = 'unexpected_managed'; },
    ns => { ns.find(n => n.id === 'fn_parse_scheduler').id = 'unexpected_export_only'; },
    ns => { ns.find(n => n.id === 'ui_chart_trends').id = 'unexpected_ui_chart'; },
    ns => { ns.find(n => n.id === 'mqtt_in_status_v2').type = 'mqtt out'; },
    ns => { ns.find(n => n.id === 'mqtt_in_status_v2').topic = 'Nhom09/smoke/middleware/status'; },
    ns => { ns.find(n => n.id === 'mqtt_in_history_sync_v2').wires = [['fn_parse_status']]; },
    ns => { ns.find(n => n.id === 'fn_command_dispatcher').wires[0].push('mqtt_out_cmd_downlink'); },
    ns => { ns.find(n => n.id === 'mqtt_out_cmd_downlink').topic = 'Nhom09/smoke/cmd/scheduler'; },
    ns => { ns.pop(); },
    ns => { ns.push({ id: 'unexpected', type: 'comment' }); }
  ];
  for (const change of invalidEdits) {
    const ns = JSON.parse(render(nodes));
    change(ns);
    const invalid = render(ns);
    fs.writeFileSync(flow, invalid);
    run('--check', 2);
    run('--apply', 2);
    assert.equal(read(), invalid, 'inventory failure must not mutate the export');
  }
  fs.writeFileSync(flow, render(nodes));
  const functionDir = path.join(scratch, 'functions');
  const stray = path.join(functionDir, 'unexpected.js');
  fs.writeFileSync(stray, 'return null;');
  run('--check', 2);
  run('--apply', 2);
  fs.unlinkSync(stray);
  fs.unlinkSync(path.join(functionDir, 'parse_status.js'));
  run('--check', 2);
  run('--apply', 2);
  assert.equal(read(), render(nodes), 'reject missing/extra SSOT source without modifying export');
});
