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
