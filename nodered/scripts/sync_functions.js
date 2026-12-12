// Synchronize only the managed Node-RED function bodies. No dependencies.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const paired = {
  fn_ui_dashboard_adapter: 'ui_dashboard_adapter',
  fn_auth_service: 'auth_service',
  fn_parse_status: 'parse_status',
  fn_parse_history_sync: 'parse_history_sync',
  fn_parse_telemetry: 'parse_telemetry',
  fn_parse_alarm: 'parse_alarm',
  fn_parse_keepalive: 'parse_keepalive',
  fn_parse_lwt: 'parse_lwt',
  fn_core_fsm_engine: 'core_engine',
  fn_scheduler_tick: 'scheduler_tick',
  fn_command_dispatcher: 'command_dispatcher',
  fn_alert_dispatcher: 'alert_dispatcher'
};
const exportOnly = ['fn_parse_scheduler',
  'fn_parse_fault_injection', 'fn_watchdog_scheduler', 'fn_audit_logger'];
// Equal counts cannot detect an unrelated replacement. Pin identities AND kinds.
const byType = {
  function: [...Object.keys(paired), ...exportOnly],
  tab: ['tab_middleware_smoke'],
  'mqtt-broker': ['broker_emqx_cloud'],
  'mqtt in': ['mqtt_in_auth_req', 'mqtt_in_telemetry_v1', 'mqtt_in_telemetry_v2',
    'mqtt_in_alarm_v1', 'mqtt_in_alarm_v2', 'mqtt_in_history_sync', 'mqtt_in_history_sync_v2',
    'mqtt_in_keepalive_v1', 'mqtt_in_keepalive_v2', 'mqtt_in_lwt', 'mqtt_in_scheduler',
    'mqtt_in_fault_injection', 'mqtt_in_status_v1', 'mqtt_in_status_v2'],
  'mqtt out': ['mqtt_out_auth_resp', 'mqtt_out_cmd_downlink'],
  inject: ['inject_watchdog_tick', 'inject_scheduler_1m'],
  'http request': ['http_req_telegram'],
  debug: ['debug_cmd_sent', 'debug_audit_log', 'debug_dashboard_state', 'debug_alert_notifications'],
  ui_tab: ['ui_tab_smoke_monitor'],
  ui_group: ['ui_grp_gauges', 'ui_grp_state', 'ui_grp_controls', 'ui_grp_fleet', 'ui_grp_rules'],
  ui_gauge: ['ui_gauge_smoke', 'ui_gauge_temp', 'ui_gauge_hum'],
  ui_chart: ['ui_chart_trends'],
  ui_text: ['ui_text_fsm_state'],
  ui_button: ['ui_btn_fan_on', 'ui_btn_fan_off', 'ui_btn_buzzer_mute', 'ui_btn_buzzer_unmute']
};
const expected = new Map(Object.entries(byType).flatMap(([type, ids]) => ids.map(id => [id, type])));
const managedCount = Object.keys(paired).length;
const shared = 'Nhom09/smoke';
const scoped = shared + '/v2/HUIT_A/F03/+/+';
const subscriptions = {
  mqtt_in_history_sync: [shared + '/history/sync', 'fn_parse_history_sync'],
  mqtt_in_history_sync_v2: [scoped + '/history/sync', 'fn_parse_history_sync'],
  mqtt_in_status_v1: [shared + '/status', 'fn_parse_status'],
  mqtt_in_status_v2: [scoped + '/status', 'fn_parse_status'],
  mqtt_in_scheduler: [shared + '/cmd/scheduler', 'fn_parse_scheduler'],
  mqtt_in_lwt: [shared + '/lwt', 'fn_parse_lwt']
};

function utf8(file) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid UTF-8: ' + file);
  return text;
}

function validate(text) {
  const nodes = JSON.parse(text);
  if (!Array.isArray(nodes) || nodes.length !== expected.size) throw new Error('Expected ' + expected.size + ' top-level nodes');
  const ids = new Set();
  for (const n of nodes) {
    if (!n || Array.isArray(n) || typeof n.id !== 'string' || !n.id || ids.has(n.id)) {
      throw new Error('Missing or duplicate node id');
    }
    ids.add(n.id);
    if (!expected.has(n.id) || expected.get(n.id) !== n.type ||
        (n.type === 'function' && typeof n.func !== 'string')) {
      throw new Error('Unexpected node inventory/type or missing body: ' + n.id);
    }
  }
  const indexed = new Map(nodes.map(n => [n.id, n]));
  for (const n of nodes) {
    if (n.wires !== undefined && (!Array.isArray(n.wires) || n.wires.some(port =>
      !Array.isArray(port) || new Set(port).size !== port.length || port.some(id => !ids.has(id))))) {
      throw new Error('Invalid or dangling wire on ' + n.id);
    }
  }
  const checkWires = (id, wires) => {
    if (JSON.stringify(indexed.get(id).wires) !== JSON.stringify(wires)) throw new Error('Unexpected wiring: ' + id);
  };
  for (const [id, [topic, parser]] of Object.entries(subscriptions)) {
    const n = indexed.get(id);
    if (n.topic !== topic || n.broker !== 'broker_emqx_cloud') throw new Error('Unexpected subscription: ' + id);
    checkWires(id, [[parser]]);
    checkWires(parser, [['fn_core_fsm_engine']]);
  }
  checkWires('inject_scheduler_1m', [['fn_scheduler_tick']]);
  checkWires('fn_scheduler_tick', [['fn_command_dispatcher', 'fn_parse_scheduler']]);
  checkWires('fn_command_dispatcher', [['mqtt_out_cmd_downlink', 'debug_cmd_sent']]);
  // Telegram responses share this debug node; never inspect their payload or URL.
  const alertDebug = indexed.get('debug_alert_notifications');
  if (alertDebug.complete !== 'alertSummary' || alertDebug.targetType !== 'msg') {
    throw new Error('Expected sanitized alert debug property');
  }
  const downlink = indexed.get('mqtt_out_cmd_downlink');
  if (downlink.topic !== '' || downlink.broker !== 'broker_emqx_cloud' || downlink.retain !== 'false') {
    throw new Error('Expected dynamic, non-retained command downlink');
  }
  return nodes;
}

// JSON.parse validates syntax; this second pass finds direct .func value spans.
// Never serialize the export: nested properties and even JSON whitespace are opaque.
function spans(text, nodes) {
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g)];
  const spans = new Map();
  let depth = 0, index = -1, keys;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i][0];
    if (token === '{' || token === '[') {
      if (token === '{' && depth === 1) { index++; keys = new Set(); }
      depth++;
    } else if (token === '}' || token === ']') {
      depth--;
    } else if (depth === 2 && token.startsWith('"') && tokens[i+1]?.[0] === ':') {
      const key = JSON.parse(token);
      if (keys.has(key)) throw new Error('Ambiguous duplicate key: ' + key);
      keys.add(key);
      if (key === 'func' && Object.hasOwn(paired, nodes[index].id)) {
        const value = tokens[i+2];
        if (!value[0].startsWith('"')) throw new Error('Expected a string body');
        spans.set(nodes[index].id, [value.index, value.index + value[0].length]);
      }
    }
  }
  if (spans.size !== managedCount) throw new Error('Expected ' + managedCount + ' managed function values');
  return spans;
}

function sync(root, apply) {
  const target = path.join(root, 'flows_smoke_detector.json');
  const before = utf8(target);
  const nodes = validate(before);
  const positions = spans(before, nodes);
  const functions = path.join(root, 'functions');
  const files = fs.readdirSync(functions).filter(f => f.endsWith('.js')).sort();
  if (files.join('|') !== Object.values(paired).map(f => f + '.js').sort().join('|')) {
    throw new Error('Unexpected standalone function inventory');
  }
  const edits = [];
  for (const n of nodes) {
    if (!Object.hasOwn(paired, n.id)) continue;
    const source = utf8(path.join(functions, paired[n.id] + '.js'));
    // No trimming or newline normalization; both inputs are losslessly decoded.
    if (n.func !== source) {
      const [start, end] = positions.get(n.id);
      edits.push({ id: n.id, start, end, literal: JSON.stringify(source) });
    }
  }
  if (apply && edits.length) {
    let result = before;
    for (const e of [...edits].reverse()) {
      result = result.slice(0, e.start) + e.literal + result.slice(e.end);
    }
    validate(result);
    const stat = fs.lstatSync(target);
    if (!stat.isFile()) throw new Error('Refusing to replace a non-regular export');
    const temp = path.join(root, '.sync_functions.' + randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx', stat.mode & 0o777);
    try {
      try {
        fs.writeFileSync(fd, result, 'utf8');
        fs.fchmodSync(fd, stat.mode & 0o777);
      } finally { fs.closeSync(fd); }
      if (utf8(target) !== before) throw new Error('Export changed during sync; retry');
      fs.renameSync(temp, target);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
  return edits.map(e => e.id);
}

if (require.main === module) {
  try {
    const mode = process.argv[2];
    if (process.argv.length !== 3 || !['--check', '--apply'].includes(mode)) {
      throw new Error('Usage: node nodered/scripts/sync_functions.js --check|--apply');
    }
    const ids = sync(path.resolve(__dirname, '..'), mode === '--apply');
    console.log(expected.size + ' nodes; ' + managedCount + ' managed functions; ' + exportOnly.length + ' export-only functions.');
    if (!ids.length) console.log(managedCount + '/' + managedCount + ' UTF-8 function bodies match.');
    else if (mode === '--apply') console.log('Updated: ' + ids.join(', '));
    else { console.error('Drift: ' + ids.join(', ')); process.exitCode = 1; }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
