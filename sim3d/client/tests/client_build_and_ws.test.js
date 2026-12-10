import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { createServer } = require('../../server/index.js');
const clientDir = fileURLToPath(new URL('../', import.meta.url));
const rootDir = path.resolve(clientDir, '../..');
const distDir = path.join(clientDir, 'dist');
const A01 = 'ESP32_SMOKE_N09_A01';
let host;

function command(program, args, cwd = clientDir) {
  const p = spawnSync(program, args, { cwd, encoding: 'utf8', timeout: 150000, maxBuffer: 4e6 });
  if (p.error) throw p.error;
  assert.equal(p.status, 0, path.basename(program) + ' failed: ' + (p.stderr || p.stdout).slice(-1800));
}

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(e => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return files(full);
      assert.ok(e.isFile(), 'Unexpected non-regular file in ' + e.name);
      return [full];
    });
}

function originals() {
  const auth = fs.readFileSync(path.join(rootDir, 'nodered/functions/auth_service.js'), 'utf8');
  const cpp = fs.readFileSync(path.join(rootDir, 'src/main.cpp'), 'utf8');
  const slots = Array.from(auth.matchAll(/\btoken:\s*"([^"\n]+)"/g), m => m[1]);
  const fw = Array.from(cpp.matchAll(/secret_token\\"\s*:\s*\\"([^"\\]+)\\"/g), m => m[1]);
  assert.equal(slots.length, 3, 'Original allowlist slots changed; update independent coverage');
  assert.equal(fw.length, 1, 'Original firmware slot changed; update independent coverage');
  return [...new Set([...slots, ...fw, 'SIM3D_OFFLINE_CANARY'])];
}

async function startServer() {
  if (!host) host = await createServer({ host: '127.0.0.1', port: 0, paused: true });
  assert.equal(new URL(host.url).hostname, '127.0.0.1');
  return host;
}

before(() => {
  // Do not alter the host network or start a socket before proving isolation.
  assert.match(fs.readFileSync('/proc/self/uid_map', 'utf8').trim(), /^0\s+\d+\s+1$/,
    'Use unshare -Urn for these offline tests');
  const ifaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n')
    .slice(2).filter(line => line.includes(':')).map(line => line.split(':')[0].trim());
  assert.deepEqual(ifaces, ['lo'], 'A private loopback-only network namespace is required');
  command('ip', ['link', 'set', 'dev', 'lo', 'up']);
});

after(async () => { if (host) await host.close(); });

test('3D2-01 | strict TypeScript, real offline Vite build and all public artifact bytes', () => {
  command('./node_modules/.bin/tsc', ['--noEmit']);
  command('./node_modules/.bin/vite', ['build']);
  const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  assert.match(html, /<script\b[^>]*\btype=["']module["']/i);
  const artifacts = files(distDir);
  assert.ok(artifacts.some(f => f.includes(path.sep + 'assets' + path.sep) && f.endsWith('.js')));
  assert.ok(artifacts.some(f => f.includes(path.sep + 'assets' + path.sep) && f.endsWith('.css')));
  const forbidden = originals();
  const input = [...files(path.join(clientDir, 'src')), path.join(clientDir, 'index.html')];
  for (const f of [...artifacts, ...input]) {
    const bytes = fs.readFileSync(f), label = path.relative(clientDir, f);
    const text = bytes.toString('utf8').replaceAll('\\/', '/');
    // Directive is deliberately strict: do not equate an offline build with a URL-free bundle.
    assert.ok(!/https?:\/\//i.test(text), label + ' contains an absolute HTTP(S) URL');
    assert.ok(!/(?:\b(?:src|href)\s*=\s*["']|url\(\s*["']?)\/\//i.test(text), label + ' contains a remote asset');
    assert.ok(!/<Environment\b[^>]*\bpreset\s*=/i.test(text), label + ' includes an environment preset');
    for (const value of forbidden) assert.ok(!bytes.includes(value), label + ' contains a private marker');
  }
});

function csp(response, url, isWeb) {
  const header = response.headers.get('content-security-policy');
  assert.ok(header, 'Missing CSP on ' + new URL(response.url).pathname);
  const directives = new Map(header.split(';').map(x => x.trim().split(/\s+/)).map(([key, ...args]) => [key, args]));
  const expected = {
    'default-src': ["'self'"], 'script-src': ["'self'", "'unsafe-inline'"],
    'style-src': ["'self'", "'unsafe-inline'"], 'font-src': ["'self'"],
    'img-src': ["'self'", 'data:'], 'frame-src': ["'self'"], 'frame-ancestors': ["'self'"],
    'object-src': ["'none'"], 'base-uri': ["'none'"], 'form-action': ["'none'"],
    'connect-src': isWeb ? ["'none'"] : ["'self'", 'ws://' + new URL(url).host]
  };
  for (const [key, args] of Object.entries(expected)) assert.deepEqual(directives.get(key), args, key);
}

test('3D2-02 | real host serves exact build, local JS/CSS, CSP and both SCADA endpoints', async () => {
  const { url } = await startServer();
  async function check(resource, filename, mime) {
    const target = new URL(resource, url);
    assert.equal(target.origin, new URL(url).origin);
    const response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, target.pathname);
    assert.match(response.headers.get('content-type') || '', mime);
    csp(response, url, target.pathname.startsWith('/web/'));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.equals(fs.readFileSync(filename)), 'File mismatch / diagnostic fallback: ' + target.pathname);
    return bytes;
  }
  const html = (await check('/', path.join(distDir, 'index.html'), /^text\/html\b/)).toString();
  const entry = [...html.matchAll(/<(script|link)\b[^>]*?\s(?:src|href)=["']([^"']+)["'][^>]*>/gi)];
  const assets = new Set();
  for (const [tag, kind, raw] of entry) {
    // An empty in-document favicon is not a request; never exempt scripts or styles.
    if (kind.toLowerCase() === 'link' && /\brel=["']icon["']/i.test(tag) && raw === 'data:,') continue;
    const target = new URL(raw, url);
    assert.equal(target.origin, new URL(url).origin);
    if (/\.(?:js|css)$/.test(target.pathname)) assets.add(target.pathname);
  }
  assert.ok([...assets].some(a => a.endsWith('.js')) && [...assets].some(a => a.endsWith('.css')));
  for (const file of files(path.join(distDir, 'assets'))) {
    if (/\.(?:js|css)$/.test(file)) assets.add('/' + path.relative(distDir, file).split(path.sep).join('/'));
  }
  for (const asset of assets) {
    await check(asset, path.join(distDir, asset.slice(1)), asset.endsWith('.css') ? /^text\/css\b/ : /^(text|application)\/javascript\b/);
  }
  await check('/web/index.html', path.join(rootDir, 'web/index.html'), /^text\/html\b/);
  await check('/scada-bridge.html', path.join(rootDir, 'sim3d/server/scada-bridge.html'), /^text\/html\b/);
});

async function until(fn, message) {
  const end = Date.now() + 8000;
  while (!fn() && Date.now() < end) await sleep(10);
  assert.ok(fn(), message);
}

test('3D2-03 | production client, same-origin WS command IDs, real snapshots, null vs zero and reconnect', async t => {
  const { createSimClient } = await import('../src/net/simClient.ts');
  const { formatReading, dayPeriod } = await import('../src/types/sim.ts');
  const { url } = await startServer();
  const wsUrl = new URL('/ws/sim', url); wsUrl.protocol = 'ws:';
  let latestSocket;
  const inbox = [], outbox = [];
  let delayResult = false, release = null;
  const client = createSimClient({ url: wsUrl.href, retryMs: 30, timeoutMs: 5000,
    createSocket(endpoint) {
      assert.equal(endpoint, wsUrl.href);
      const ws = new WebSocket(endpoint); latestSocket = ws;
      const add = ws.addEventListener.bind(ws);
      const send = ws.send.bind(ws);
      ws.send = text => { outbox.push(JSON.parse(text)); send(text); };
      add('message', e => inbox.push(JSON.parse(e.data)));
      // Delay only a genuine result on this test socket, not a generated response or snapshot.
      ws.addEventListener = (event, listener, options) => {
        if (event !== 'message') return add(event, listener, options);
        return add('message', e => {
          if (delayResult && JSON.parse(e.data).type === 'result') {
            delayResult = false; release = () => listener.call(ws, e); return;
          }
          listener.call(ws, e);
        }, options);
      };
      return ws;
    }
  });
  t.after(() => client.stop());
  client.start();
  const ready = () => client.getState().connected && client.getState().snapshot?.stations.length === 3;
  await until(ready, 'Initial real server snapshot not delivered');
  const command = (op, payload = {}) => client.sendCommand(op, payload);
  delayResult = true;
  let settled = false;
  const changed = command('setSpeed', { speed: 2 }).then(s => { settled = true; return s; });
  await until(() => release !== null && client.getState().snapshot.speed === 2, 'Missing result or independent snapshot');
  assert.equal(settled, false, 'Unsolicited snapshot must not resolve a request');
  release();
  assert.equal((await changed).speed, 2);
  assert.equal((await command('setPaused', { paused: true })).paused, true);
  let s = await command('addFire', { objectId: 'ui-fire', roomId: 'P302' });
  assert.ok(s.physics.fires.some(f => f.id === 'ui-fire' && f.roomId === 'P302' && f.heat === 5 && f.smoke === 15));
  s = await command('deleteFire', { objectId: 'ui-fire' });
  assert.ok(!s.physics.fires.some(f => f.id === 'ui-fire'));
  s = await command('addPerson', { objectId: 'ui-person', roomId: 'P303' });
  assert.ok(s.physics.people.some(p => p.id === 'ui-person' && p.roomId === 'P303'));
  await command('setBaseEnv', { deviceId: A01, ppm: 0, temp: 0, hum: 0 });
  s = await command('advance', { ms: 20000 });
  const oracle = snap => snap.stations.find(st => st.deviceId === A01).oracle;
  for (const key of ['ppm', 'temp', 'hum']) {
    assert.equal(oracle(s)[key], 0); assert.equal(formatReading(oracle(s)[key]), '0');
  }
  await command('setWireCut', { deviceId: A01, sensor: 'mq2', cut: true });
  s = await command('advance', { ms: 12000 });
  assert.equal(oracle(s).ppm, null); assert.equal(formatReading(oracle(s).ppm), 'N/A');
  s = await command('pressButton', { deviceId: A01, pressMs: 80 });
  assert.equal(oracle(s).muted, true);
  s = await command('runScenario', { scenario: 'night' });
  assert.equal(dayPeriod(s.nowMs), 'NIGHT');
  s = await command('runScenario', { scenario: 'day' });
  assert.equal(dayPeriod(s.nowMs), 'DAY');
  assert.equal(new Set(outbox.map(m => m.id)).size, outbox.length);
  assert.ok(outbox.every(m => m.id != null && typeof m.op === 'string' && !Object.hasOwn(m, 'payload')));
  assert.ok(inbox.some(m => m.type === 'snapshot' && m.id === undefined));
  for (const req of outbox) assert.equal(inbox.filter(m => m.type === 'result' && m.id === req.id).length, 1);
  const first = latestSocket;
  first.close();
  await until(() => latestSocket !== first && ready(), 'Client must reconnect and receive a fresh snapshot');
  assert.equal((await command('getSnapshot')).physics.people.some(p => p.id === 'ui-person'), true);
});

test('3D3-04 | floor bounds, room seams, selection and wire commands use the host contract', async () => {
  const h = await import('../src/scene/interaction.ts');
  assert.deepEqual(h.clampFloorPoint(-40, 8), { x: -8.65, z: 2.65 });
  assert.deepEqual(h.clampFloorPoint(40, -8), { x: 8.65, z: -2.65 });
  assert.deepEqual([-3.01, -3, 2.99, 3].map(h.roomIdFromX), ['P302', 'P303', 'P303', 'P304']);
  assert.deepEqual(h.buildPlaceFire(-9, 1), { op: 'addFire', payload: { roomId: 'P302', x: -8.65, z: 1 } });
  assert.deepEqual(h.buildPlacePerson(3, 1), { op: 'addPerson', payload: { roomId: 'P304', x: 3, z: 1 } });
  for (const [kind, op] of [['fire', 'moveFire'], ['person', 'movePerson']]) {
    assert.deepEqual(h.buildMoveEntity(kind, 'cross', 9, -1), { op, payload: { objectId: 'cross', x: 8.65, z: -1 } });
  }
  for (const [heat, smoke, wantH, wantS] of [[55, 700, 55, 700], [180, 1500, 150, 1200], [-3, -5, 0, 0], [0, 0, 0, 0]]) {
    assert.deepEqual(h.buildUpdateFire('f', heat, smoke), { op: 'updateFire', payload: { objectId: 'f', heat: wantH, smoke: wantS } });
  }
  for (const sensor of ['mq2', 'dht']) for (const cut of [false, true]) {
    assert.deepEqual(h.buildWireToggle(A01, sensor, cut), { op: 'setWireCut', payload: { deviceId: A01, sensor, cut: !cut } });
  }
  const selection = { kind: 'fire', id: 'f' }, person = { kind: 'person', id: 'p' };
  const snapshot = { physics: { fires: [{ id: 'f' }], people: [{ id: 'p' }] } };
  assert.deepEqual(h.reconcileSelection(selection, snapshot), selection);
  assert.deepEqual(h.reconcileSelection(person, snapshot), person);
  snapshot.physics.fires = [];
  assert.equal(h.reconcileSelection(selection, snapshot), null);
  assert.equal(h.reconcileSelection(person, null), null);
});

test('3D3-05 | audible source comes only from live, running, unmuted LEDC oracles', async () => {
  const { selectBuzzerTone } = await import('../src/audio/buzzerAudio.ts');
  const station = (deviceId, hz, buzzer = true, muted = false) => ({ deviceId, oracle: { hz, buzzer, muted } });
  const snap = (...stations) => ({ paused: false, stations });
  const silent = { active: false, hz: 0, sourceIds: [] };
  const one = snap(station('A', 410));
  for (const [s, connected] of [[null, true], [one, false], [{ ...one, paused: true }, true],
    [snap(), true], [snap(station('A', 440, false)), true], [snap(station('A', 440, true, true)), true],
    ...[0, -2, Infinity, NaN].map(hz => [snap(station('A', hz)), true])]) {
    assert.deepEqual(selectBuzzerTone(s, connected), silent);
  }
  assert.deepEqual(selectBuzzerTone(snap(station('A', 0, true, true), station('B', 880), station('C', 0)), true),
    { active: true, hz: 880, sourceIds: ['B'] });
  assert.deepEqual(selectBuzzerTone(snap(station('A', 330), station('B', 950, true, true), station('C', 660)), true),
    { active: true, hz: 660, sourceIds: ['A', 'C'] });
});

test('3D3-06 | real loopback WS: cross-room releases, fire deletion, recovery and six wire pairs', async () => {
  const { createSimClient } = await import('../src/net/simClient.ts');
  const { formatReading } = await import('../src/types/sim.ts');
  const h = await import('../src/scene/interaction.ts');
  // A separate, paused world makes the cadence and initial wiring independent of 3D2-03.
  const server = await createServer({ host: '127.0.0.1', port: 0, paused: true });
  const url = new URL('/ws/sim', server.url); url.protocol = 'ws:';
  const client = createSimClient({ url: url.href });
  client.start();
  try {
    await until(() => client.getState().snapshot?.stations.length === 3, 'Waiting for three real firmware projections');
    const cmd = (op, p = {}) => client.sendCommand(op, p);
    const send = ({ op, payload }) => cmd(op, payload);
    let s = await send(h.buildPlaceFire(-6.1, 0.5));
    assert.equal(s.physics.fires.length, 1);
    const [fire] = s.physics.fires;
    assert.deepEqual([fire.roomId, fire.x, fire.z], ['P302', -6.1, 0.5]);
    s = await send(h.buildMoveEntity('fire', fire.id, 6.2, -0.7));
    const source = () => s.physics.fires.find(f => f.id === fire.id);
    assert.deepEqual([source().roomId, source().x, source().z], ['P304', 6.2, -0.7]);
    s = await send(h.buildUpdateFire(fire.id, 72, 640));
    assert.deepEqual([source().heat, source().smoke], [72, 640]);
    s = await send(h.buildUpdateFire(fire.id, 0, 0));
    assert.equal(source(), undefined);
    s = await send(h.buildPlacePerson(-5.7, 0.1));
    const [person] = s.physics.people;
    assert.deepEqual([person.roomId, person.x, person.z], ['P302', -5.7, 0.1]);
    s = await send(h.buildMoveEntity('person', person.id, 0.8, 1));
    const moved = s.physics.people.find(p => p.id === person.id);
    assert.deepEqual([moved.roomId, moved.x, moved.z, moved.homeX, moved.homeZ, moved.state], ['P303', 0.8, 1, 0.8, 1, 'present']);
    for (const mode of ['manual', 'auto_return']) assert.equal((await cmd('setPersonRecoveryMode', { mode })).physics.personRecoveryMode, mode);
    s = await cmd('deletePerson', { objectId: person.id });
    assert.ok(!s.physics.people.some(p => p.id === person.id));
    const ids = s.stations.map(st => st.deviceId);
    assert.deepEqual(ids.map(x => x.split('_').at(-1)).sort(), ['A01', 'A02', 'A03']);
    // Advance simulated time, not the wall clock: MQ-2 samples every 2 s, DHT every 5 s.
    // Bounded observation windows span fault/recovery hysteresis; they are not latency claims.
    s = await cmd('advance', { ms: 20000 });
    const room = id => s.physics.rooms.find(r => r.deviceId === id);
    const oracle = id => s.stations.find(st => st.deviceId === id).oracle;
    for (const sensor of ['mq2', 'dht']) {
      const fields = sensor === 'mq2' ? ['ppm'] : ['temp', 'hum'];
      const validity = sensor === 'mq2' ? 'mqValid' : 'dhtValid';
      for (const id of ids) {
        assert.equal(room(id).wires[sensor], false);
        assert.equal(oracle(id)[validity], true);
        s = await send(h.buildWireToggle(id, sensor, room(id).wires[sensor]));
        assert.equal(room(id).wires[sensor], true);
      }
      s = await cmd('advance', { ms: 20000 });
      for (const id of ids) {
        assert.equal(oracle(id)[validity], false, id + '/' + sensor);
        for (const key of fields) { assert.equal(oracle(id)[key], null); assert.equal(formatReading(oracle(id)[key]), 'N/A'); }
        s = await send(h.buildWireToggle(id, sensor, room(id).wires[sensor]));
        assert.equal(room(id).wires[sensor], false);
      }
      s = await cmd('advance', { ms: 20000 });
      for (const id of ids) {
        assert.equal(oracle(id)[validity], true, id + '/' + sensor);
        for (const key of fields) assert.ok(Number.isFinite(oracle(id)[key]), id + '/' + key);
      }
    }
  } finally { client.stop(); await server.close(); }
});

const scenarioKeys = ['small-fire', 'smoke-only', 'hot-fire', 'cross-zone', 'extinguish',
  'mq2-fault', 'dht-fault', 'wifi-gap', 'night', 'day'];
const makeCommand = (op, payload = {}) => ({ op, payload });

test('3D4-07 | host catalog, safe infra builders, local civil time and lossless public wire', async () => {
  const d = await import('../src/demo/demoControls.ts');
  const { scenarios } = require('../../server/runtime.js');
  assert.deepEqual(scenarios, scenarioKeys);
  assert.deepEqual(d.DEMO_SCENARIOS.map(x => x.key), scenarios);
  for (const preset of d.DEMO_SCENARIOS) {
    assert.ok(preset.title.trim() && preset.summary.trim());
    assert.ok(['fire', 'fault', 'infra', 'schedule'].includes(preset.group));
  }
  assert.deepEqual(d.availableScenarios(null), []);
  assert.deepEqual(d.availableScenarios({ scenarios: ['day', 'cross-zone', 'unknown'] }).map(x => x.key),
    ['cross-zone', 'day']);
  for (const on of [true, false]) {
    assert.deepEqual(d.buildWifiToggle(A01, on), makeCommand('setWifiOnline', { deviceId: A01, online: !on }));
    for (const key of ['holdWebAck', 'dropWebEvac']) {
      assert.deepEqual(d.buildChaosToggle(key, on), makeCommand('setChaos', { [key]: !on }));
    }
    assert.deepEqual(d.buildBrokerToggle(on), makeCommand(on ? 'brokerClose' : 'brokerReconnect'));
  }
  assert.deepEqual(d.buildReboot(A01), makeCommand('rebootStation', { deviceId: A01 }));
  const zero = { ppm: 0, temp: 0, hum: 0 }, normal = { ppm: 0, temp: 25, hum: 50 };
  for (const [name, env] of [['zero', zero], ['normal', normal]]) {
    assert.deepEqual(d.buildBaseEnvPreset(A01, name), makeCommand('setBaseEnv', { deviceId: A01, ...env }));
  }
  assert.equal(d.buildClockIsoHcm('2028-02-29', '22:00'), '2028-02-29T22:00:00+07:00');
  for (const [date, time] of [['2027-02-29', '22:00'], ['2026-04-31', '06:00'],
    ['2026-01-01', '24:00'], ['2026-01-01', '10:60'], ['', '22:00']]) {
    assert.equal(d.buildClockIsoHcm(date, time), null);
  }
  const initial = { scenarios, brokerOnline: true, chaos: { dropWebEvac: false, holdWebAck: false },
    stations: [{ deviceId: A01, wifi: true }], physics: {
      rooms: [{ roomId: 'P302', deviceId: A01, wires: { mq2: false, dht: false }, baseEnv: normal }], fires: [] } };
  const extinguish = makeCommand('runScenario', { scenario: 'extinguish' });
  assert.deepEqual(d.buildCleanupCommands(initial), [extinguish]);
  const dirty = structuredClone(initial);
  dirty.chaos = { dropWebEvac: true, holdWebAck: true };
  dirty.brokerOnline = false; dirty.stations[0].wifi = false;
  Object.assign(dirty.physics.rooms[0], { wires: { mq2: true, dht: true }, baseEnv: zero });
  const expected = [extinguish, ...['dropWebEvac', 'holdWebAck'].map(k => makeCommand('setChaos', { [k]: false })),
    makeCommand('brokerReconnect'), makeCommand('setWifiOnline', { deviceId: A01, online: true }),
    ...['mq2', 'dht'].map(sensor => makeCommand('setWireCut', { deviceId: A01, sensor, cut: false })),
    makeCommand('setBaseEnv', { deviceId: A01, ...normal })];
  const cleanup = d.buildCleanupCommands(dirty);
  assert.deepEqual(cleanup, expected);
  const prefix = id => 'Nhom09/smoke/v2/HUIT_A/F03/P30' + (Number(id.at(-1)) + 1) + '/' + id;
  const A02 = A01.replace('A01', 'A02');
  // Include noncanonical spacing and unquoted wide integers. Neither may change during filtering or display.
  const history = '{ "device_id": "' + A02 + '", "seq": 9007199254740993, "event_id": 18446744073709551615 }';
  const packet = (topic, wire, nowMs) => ({ from: 'firmware', topic, wire, nowMs, qos: 1, retain: false });
  const rows = [packet(prefix(A01) + '/history/sync', '{"seq":7}', 1),
    packet(prefix(A02) + '/history/sync', history, 2), packet(prefix(A02) + '/telemetry', '{"ppm":0}', 3)];
  const kept = d.filterPublicEvents(rows, 'A02', 'history');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].wire, history);
  assert.equal(d.summarizeWireEvent(rows[1]).wire, history);
  assert.deepEqual(d.filterPublicEvents(rows, 'ALL', 'ALL', 2).map(e => e.nowMs), [3, 2]);
  assert.deepEqual(d.filterPublicEvents(rows, 'A03', 'ALL'), []);
  const many = Array.from({ length: 34 }, (_, nowMs) => ({ ...rows[1], nowMs }));
  assert.deepEqual(d.filterPublicEvents(many).map(e => e.nowMs), Array.from({ length: 30 }, (_, i) => 33 - i));
  const auth = packet('Nhom09/smoke/v2/auth/request', '{}', 4);
  const internal = packet(prefix(A02) + '/status', '{"contextSchema":1}', 5);
  assert.deepEqual(d.filterPublicEvents([auth, internal]), []);
});

test('3D4-08 | ten real presets, infrastructure, NIGHT thresholds and sequential cleanup over /ws/sim', async () => {
  const { createSimClient } = await import('../src/net/simClient.ts');
  const d = await import('../src/demo/demoControls.ts');
  const server = await createServer({ host: '127.0.0.1', port: 0, paused: true });
  const url = new URL('/ws/sim', server.url); url.protocol = 'ws:';
  const privateData = [...originals(), 'session_key', 'sessionKey', 'secret_token', 'TELEGRAM_TOKEN',
    'contextSchema', 'legacyOrderUnknown', 'legacyOrderNative', 'legacyAlarmFloor', 'legacyLiveCandidate',
    'sensorFault', 'alarmOnset', 'evacSafetyHold', 'scheduleLockedByLive'];
  let exposed = false, frames = 0;
  const client = createSimClient({ url: url.href, createSocket: endpoint => {
    const ws = new WebSocket(endpoint);
    ws.addEventListener('message', ev => {
      const raw = String(ev.data);
      frames++;
      if (privateData.some(marker => raw.includes(marker))) exposed = true;
    });
    return ws;
  } });
  try {
    client.start();
    await until(() => client.getState().snapshot?.stations.length === 3, 'Initial real snapshot required');
    let s = client.getState().snapshot;
    const cmd = async (op, payload = {}) => { s = await client.sendCommand(op, payload); };
    const send = c => cmd(c.op, c.payload);
    const st = () => s.stations.find(x => x.deviceId === A01);
    const room = () => s.physics.rooms.find(x => x.deviceId === A01);
    assert.deepEqual(d.availableScenarios(s).map(x => x.key), scenarioKeys);
    await send(d.buildBaseEnvPreset(A01, 'zero'));
    await cmd('advance', { ms: 20000 });
    assert.deepEqual([st().oracle.ppm, st().oracle.temp, st().oracle.hum], [0, 0, 0]);
    for (const online of [false, true]) {
      await send(d.buildWifiToggle(A01, st().wifi));
      assert.equal(st().wifi, online);
    }
    const boot = st().bootId; await send(d.buildReboot(A01));
    assert.notEqual(st().bootId, boot);
    for (const k of ['dropWebEvac', 'holdWebAck']) {
      await send(d.buildChaosToggle(k, s.chaos[k])); assert.equal(s.chaos[k], true);
    }
    for (const online of [false, true]) {
      await send(d.buildBrokerToggle(s.brokerOnline)); assert.equal(s.brokerOnline, online);
    }
    const iso = d.buildClockIsoHcm('2026-01-02', '22:00');
    await cmd('setClockIso', { iso });
    assert.equal(s.nowMs, Date.parse(iso));
    for (const station of s.stations) assert.deepEqual([station.oracle.alarm_th, station.oracle.safe_th], [350, 262.5]);
    const run = key => cmd('runScenario', { scenario: key });
    for (const [key, heat, smoke] of [['small-fire', 5, 15], ['smoke-only', 0, 500], ['hot-fire', 65, 510], ['cross-zone', 85, 950]]) {
      const previous = new Set(s.physics.fires.map(f => f.id));
      await run(key);
      const added = s.physics.fires.filter(f => !previous.has(f.id));
      assert.equal(added.length, 1);
      assert.deepEqual([added[0].roomId, added[0].heat, added[0].smoke], ['P302', heat, smoke]);
    }
    assert.deepEqual(s.physics.people.map(p => p.roomId).sort(), ['P302', 'P303', 'P304']);
    await run('extinguish'); assert.equal(s.physics.fires.length, 0);
    await run('night'); assert.equal(new Date(s.nowMs + 7 * 3600000).getUTCHours(), 22);
    await run('day'); assert.equal(new Date(s.nowMs + 7 * 3600000).getUTCHours(), 6);
    await run('mq2-fault'); assert.equal(room().wires.mq2, true);
    await run('dht-fault'); assert.equal(room().wires.dht, true);
    await run('wifi-gap'); assert.equal(st().wifi, false);
    await run('small-fire');
    await send(d.buildBrokerToggle(s.brokerOnline)); assert.equal(s.brokerOnline, false);
    const plan = d.buildCleanupCommands(s);
    for (const c of plan) await send(c);
    assert.equal(s.physics.fires.length, 0);
    assert.equal(s.physics.people.length, 3, 'Cleanup is not a world reset');
    assert.deepEqual(s.chaos, { dropWebEvac: false, holdWebAck: false });
    assert.ok(s.brokerOnline && s.stations.every(x => x.wifi));
    for (const r of s.physics.rooms) {
      assert.deepEqual(r.wires, { mq2: false, dht: false });
      assert.deepEqual(r.baseEnv, { ppm: 0, temp: 25, hum: 50 });
    }
    assert.ok(frames > 10 && s.events.length > 0);
    assert.equal(exposed, false, 'Private field or credential in a public server frame');
  } finally { client.stop(); await server.close(); }
});

test('3D4-09 | application bundle embeds the real same-origin SCADA and all three frame CSPs agree', async () => {
  const assets = files(distDir);
  const js = assets.filter(f => f.endsWith('.js')).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  // A link alone existed in 3D-2: require the emitted iframe render call with the real wrapper.
  assert.match(js, /["']iframe["']\s*,\s*\{[^{}]{0,600}\bsrc\s*:\s*["']\/scada-bridge\.html["']/);
  const sink = 'dangerouslySetInnerHTML';
  for (const f of files(path.join(clientDir, 'src'))) {
    assert.equal(fs.readFileSync(f, 'utf8').includes(sink), false, 'Authored UI must not use raw HTML rendering');
  }
  // Pinned React-DOM ships its own generic dispatcher. Count the precise three shapes
  // in the installed vendor and the emitted JS; do not silently strip names from the artifact.
  const reactDir = path.dirname(require.resolve('react-dom/package.json'));
  const vendor = fs.readFileSync(path.join(reactDir, 'cjs/react-dom.production.min.js'), 'utf8');
  const usages = text => [
    [...text.matchAll(/\.dangerouslySetInnerHTML\b/g)].length,
    [...text.matchAll(/["']dangerouslySetInnerHTML["']/g)].length,
    [...text.matchAll(/children dangerouslySetInnerHTML defaultValue/g)].length,
    text.split(sink).length - 1
  ];
  assert.deepEqual(usages(vendor), [8, 4, 1, 13]);
  assert.deepEqual(usages(js), usages(vendor), 'No additional raw-HTML rendering beyond pinned React internals');
  const privateData = originals();
  for (const f of assets) {
    const bytes = fs.readFileSync(f), text = bytes.toString().replaceAll('\\/', '/');
    assert.ok(!/https?:\/\//i.test(text), 'Absolute HTTP(S) URL in build');
    assert.ok(!/(?:\b(?:src|href)\s*=\s*["']|url\(\s*["']?)\/\//i.test(text), 'Remote asset in build');
    assert.ok(!privateData.some(value => bytes.includes(value)), 'Private credential in build');
  }
  const { url } = await startServer();
  for (const route of ['/', '/scada-bridge.html', '/web/index.html']) {
    const res = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200); assert.equal(new URL(res.url).origin, new URL(url).origin);
    csp(res, url, route === '/web/index.html');
    assert.match(res.headers.get('content-type') || '', /^text\/html\b/);
    await res.arrayBuffer();
  }
});

test('3D4B-10 | hand and Ctrl temporarily pan, camera target stays on the three-room floor', async () => {
  const { isPanMode, clampCameraTarget, DEFAULT_CAMERA_TARGET, DEFAULT_CAMERA_POS } = await import('../src/scene/interaction.ts');
  for (const tool of ['select', 'fire', 'person', 'cutter', 'pan']) {
    assert.equal(isPanMode(tool, false), tool === 'pan', tool);
    assert.equal(isPanMode(tool, true), true, 'Ctrl + ' + tool);
  }
  assert.deepEqual(DEFAULT_CAMERA_TARGET, { x: 0, y: .5, z: .5 });
  assert.deepEqual(DEFAULT_CAMERA_POS, { x: 0, y: 14.5, z: 13.5 });
  assert.ok(Object.isFrozen(DEFAULT_CAMERA_TARGET) && Object.isFrozen(DEFAULT_CAMERA_POS));
  for (const [x, wantX] of [[-81, -10.5], [-10.5, -10.5], [-2, -2], [10.5, 10.5], [21, 10.5]]) {
    for (const [z, wantZ] of [[-19, -4.5], [-4.5, -4.5], [.8, .8], [6.5, 6.5], [15, 6.5]]) {
      assert.deepEqual(clampCameraTarget(x, z), { x: wantX, y: .5, z: wantZ });
    }
  }
  for (const invalid of [NaN, Infinity, -Infinity]) {
    assert.throws(() => clampCameraTarget(invalid, 0), RangeError);
    assert.throws(() => clampCameraTarget(0, invalid), RangeError);
  }
});

test('3D4B-11 | UTC+07 sun and moon, day/night lighting, bounded paths and smooth wrap', async () => {
  const { hcmHourFloat, targetOrbitAngle, computeCelestialState, stepOrbitAngle } = await import('../src/scene/celestial.ts');
  assert.equal(hcmHourFloat(Date.UTC(2026, 11, 9, 17)), 0);
  assert.equal(hcmHourFloat(Date.UTC(2026, 11, 9, 23, 30)), 6.5);
  assert.equal(hcmHourFloat(Date.UTC(2026, 11, 10, 15, 15)), 22.25);
  const state = hour => computeCelestialState(targetOrbitAngle(hour));
  const days = [state(6), state(12)], nights = [state(22), state(2)];
  assert.deepEqual(days.map(s => s.phaseLabel), ['Bình minh', 'Ban ngày']);
  assert.deepEqual(nights.map(s => s.phaseLabel), ['Ban đêm', 'Ban đêm']);
  const luminance = hex => {
    assert.match(hex, /^#[\da-f]{6}$/i);
    const channels = hex.slice(1).match(/../g).map(v => parseInt(v, 16) / 255)
      .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
  };
  for (const day of days) for (const night of nights) {
    assert.ok(day.sunVisible && day.sunPos[1] > 0 && !day.moonVisible);
    assert.ok(night.moonVisible && night.moonPos[1] > 0 && !night.sunVisible && night.starOpacity > 0);
    assert.ok(day.lightIntensity > night.lightIntensity && luminance(day.skyColor) > luminance(night.skyColor));
  }
  for (let quarter = 0; quarter < 96; quarter++) {
    const s = state(quarter / 4);
    for (const [x, y, z] of [s.sunPos, s.moonPos]) {
      assert.ok(Math.abs(x) <= 10.500001 && y >= -1.600001 && y <= 4.700001);
      assert.equal(z, -5.6, 'Orbit must stay behind the rear wall');
    }
    assert.ok(s.starOpacity >= 0 && s.starOpacity <= 1);
  }
  const gap = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  for (const [start, goal] of [[targetOrbitAngle(6), targetOrbitAngle(22)], [targetOrbitAngle(22), targetOrbitAngle(6)],
    [2 * Math.PI - .12, .15], [.15, 2 * Math.PI - .12]]) {
    assert.ok(gap(stepOrbitAngle(start, goal, 1 / 60, false), goal) < 1e-10);
    let prev = start;
    for (let frame = 0; frame < 3; frame++) {
      const next = stepOrbitAngle(prev, goal, 1 / 60, true);
      assert.ok(gap(next, goal) < gap(prev, goal) && gap(next, goal) > 1e-6, 'Advance, but do not snap in one frame');
      assert.ok(Math.abs(gap(prev, next) + gap(next, goal) - gap(prev, goal)) < 1e-9, 'Move along the short arc');
      prev = next;
    }
  }
});

test('3D4B-12 | deployed sky and camera bundle is byte-identical, offline, CSP-bound and map-free', async () => {
  const artifacts = files(distDir), source = files(path.join(clientDir, 'src')), forbidden = originals();
  assert.equal(artifacts.filter(f => /\.map$/i.test(f)).length, 0);
  const sink = 'dangerouslySetInnerHTML';
  const builtJS = artifacts.filter(f => f.endsWith('.js')).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  const vendor = fs.readFileSync(path.join(path.dirname(require.resolve('react-dom/package.json')), 'cjs/react-dom.production.min.js'), 'utf8');
  const sinks = s => [s.split(sink).length - 1, [...s.matchAll(/\.dangerouslySetInnerHTML\b/g)].length,
    [...s.matchAll(/["']dangerouslySetInnerHTML["']/g)].length, [...s.matchAll(/children dangerouslySetInnerHTML defaultValue/g)].length];
  assert.deepEqual(sinks(vendor), [13, 8, 4, 1]);
  assert.deepEqual(sinks(builtJS), sinks(vendor));
  for (const f of source) assert.ok(!fs.readFileSync(f, 'utf8').includes(sink), path.relative(clientDir, f));
  assert.ok(builtJS.includes('Di chuyển góc nhìn') && builtJS.includes('Quay lặn/mọc mượt'), 'Serve this phase, not an earlier build');
  const { url } = await startServer();
  for (const f of artifacts) {
    const relative = path.relative(distDir, f), bytes = fs.readFileSync(f);
    const text = bytes.toString('utf8').replaceAll('\\/', '/');
    assert.ok(!/https?:\/\//i.test(text) && !/(?:\b(?:src|href)\s*=\s*["']|url\(\s*["']?)\/\//i.test(text), relative);
    assert.ok(!forbidden.some(v => bytes.includes(v)), 'Private data in ' + relative);
    const res = await fetch(new URL(relative === 'index.html' ? '/' : '/' + relative, url),
      { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200, relative);
    assert.equal(new URL(res.url).origin, new URL(url).origin);
    csp(res, url, false);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes), relative + ' must be the production artifact');
  }
});
