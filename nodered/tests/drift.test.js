// End-to-end drift contract. All mutations are confined to a disposable copy.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('8/8 SSOT: byte equality, surgical apply and fail-closed inventory', t => {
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
  assert.match(run('--check', 0), /8\/8/);
  run('--apply', 0);
  assert.equal(read(), original);
  assert.equal(fs.statSync(flow, { bigint: true }).mtimeNs, lastWrite);

  const nodes = JSON.parse(original);
  const managed = nodes.filter(n => ['fn_parse_alarm', 'fn_parse_lwt'].includes(n.id));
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
  assert.equal(read(), render(nodes), 'only the two direct func tokens may change');
  run('--check', 0);

  nodes.find(n => n.id === 'fn_auth_service').id = 'unexpected_export_only';
  const invalid = render(nodes);
  fs.writeFileSync(flow, invalid);
  run('--check', 2);
  run('--apply', 2);
  assert.equal(read(), invalid, 'inventory failure must not mutate the export');
  fs.writeFileSync(flow, render(nodes.slice(1)));
  run('--check', 2);
});
