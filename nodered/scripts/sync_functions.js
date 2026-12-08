// Synchronize only the eight managed Node-RED function bodies. No dependencies.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const paired = {
  fn_parse_telemetry: 'parse_telemetry',
  fn_parse_alarm: 'parse_alarm',
  fn_parse_keepalive: 'parse_keepalive',
  fn_parse_lwt: 'parse_lwt',
  fn_core_fsm_engine: 'core_engine',
  fn_scheduler_tick: 'scheduler_tick',
  fn_command_dispatcher: 'command_dispatcher',
  fn_alert_dispatcher: 'alert_dispatcher'
};
const exportOnly = ['fn_auth_service', 'fn_parse_history_sync', 'fn_parse_scheduler',
  'fn_parse_fault_injection', 'fn_watchdog_scheduler', 'fn_audit_logger', 'fn_ui_dashboard_adapter'];
const expected = new Set([...Object.keys(paired), ...exportOnly]);

function utf8(file) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid UTF-8: ' + file);
  return text;
}

function validate(text) {
  const nodes = JSON.parse(text);
  if (!Array.isArray(nodes) || nodes.length !== 52) throw new Error('Expected 52 top-level nodes');
  const ids = new Set();
  for (const n of nodes) {
    if (!n || Array.isArray(n) || typeof n.id !== 'string' || !n.id || ids.has(n.id)) {
      throw new Error('Missing or duplicate node id');
    }
    ids.add(n.id);
    if ((n.type === 'function') !== expected.has(n.id) ||
        (n.type === 'function' && typeof n.func !== 'string')) {
      throw new Error('Unexpected function inventory or missing body: ' + n.id);
    }
  }
  for (const id of expected) if (!ids.has(id)) throw new Error('Missing function: ' + id);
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
  if (spans.size !== Object.keys(paired).length) throw new Error('Expected 8 managed function values');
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
    console.log('52 nodes; 8 managed functions; 7 export-only functions.');
    if (!ids.length) console.log('8/8 UTF-8 function bodies match.');
    else if (mode === '--apply') console.log('Updated: ' + ids.join(', '));
    else { console.error('Drift: ' + ids.join(', ')); process.exitCode = 1; }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
