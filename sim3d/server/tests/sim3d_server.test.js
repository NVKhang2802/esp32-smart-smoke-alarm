'use strict';

// Linux network-namespace integration tests. Real child processes and WS sockets,
// real Node-RED export and Web SCADA. Only browser DOM/time and sensor I/O are simulated.
const {before, after, test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {spawnSync} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');
const {createServer, buildFirmware} = require('../index');

const ROOT = path.resolve(__dirname, '../../..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const A = ['01','02','03'].map(k => 'ESP32_SMOKE_N09_A' + k);
const rooms = ['P302','P303','P304'];
const topic = (i, suffix) => 'Nhom09/smoke/v2/HUIT_A/F03/' + rooms[i] + '/' + A[i] + '/' + suffix;
const privateFields = ['contextSchema','legacyOrderUnknown','legacyOrderNative','legacyAlarmFloor',
  'legacyLiveCandidate','sensorFault','alarmOnset','evacSafetyHold','scheduleLockedByLive',
  'session_key','sessionKey','secret_token','TELEGRAM_TOKEN','SIM3D_OFFLINE_CANARY'];
const isClean = wire => !privateFields.some(key => wire.includes(key));
let tmp, prefix;
before(async () => {
  // The single UID mapping from unshare -Ur plus a loopback-only network below
  // works on Fedora even when the kernel hides /proc/1/ns/net from a nested user.
  assert.match(fs.readFileSync('/proc/self/uid_map','utf8').trim(),/^0\s+\d+\s+1$/,
    'Run inside unshare -Urn, never on a shared host network');
  const ifaces = fs.readFileSync('/proc/net/dev','utf8').split('\n').slice(2)
    .filter(x => x.includes(':')).map(x => x.split(':')[0].trim());
  assert.deepEqual(ifaces,['lo']);
  // A fresh Linux netns has loopback down. Bring up only its private lo.
  assert.equal(spawnSync('ip',['link','set','dev','lo','up']).status,0,'private loopback up');
  tmp = fs.mkdtempSync('/tmp/sim3d-test-');
  prefix = await buildFirmware(tmp);
});
after(() => { if (tmp) fs.rmSync(tmp,{recursive:true,force:true}); });

async function until(check, label, ms=8000) {
  const end = Date.now()+ms;
  while (Date.now()<end) { if (check()) return; await sleep(8); }
  assert.fail('timeout: '+label);
}

class SocketFeed {
  constructor(url) {
    const u = new URL(url);
    assert.equal(u.hostname,'127.0.0.1');
    this.frames=[]; this.listeners=[]; this.bad=false; this.secret=false;
    this.ws=new WebSocket(u);
    this.ws.addEventListener('error',() => { this.bad=true; });
    this.ws.addEventListener('message',({data}) => {
      if(typeof data!=='string' || !isClean(data)) { this.secret=true; return; }
      try {
        const msg=JSON.parse(data);
        this.frames.push(msg);
        for(const fn of this.listeners) fn(msg);
      } catch { this.bad=true; }
    });
  }
  send(msg) { this.ws.send(JSON.stringify(msg)); }
  close() { if(this.ws.readyState<2) this.ws.close(); }
  async seen(fn, label) {
    await until(()=>this.bad||this.secret||this.frames.some(fn),label);
    this.healthy();
    return this.frames.find(fn);
  }
  healthy() { assert.equal(this.secret,false,'public frame disclosed private data'); assert.equal(this.bad,false,'WS/dispatch error'); }
}
class Element {
  constructor() {
    this.children=[]; this.content=''; this.value=''; this.style={setProperty(){}}; this.dataset={};
    const c=new Set(); this.classList={add:k=>c.add(k),remove:k=>c.delete(k),contains:k=>c.has(k),toggle:(k,v)=>v?c.add(k):c.delete(k)};
  }
  set textContent(v) { this.content=String(v); this.children=[]; }
  get textContent() { return this.content+this.children.map(x=>x.textContent).join(''); }
  appendChild(x) { this.children.push(x); return x; }
  removeChild(x) { this.children=this.children.filter(k=>k!==x); }
  get firstChild() { return this.children[0]; }
  addEventListener() {} remove() {} getContext() { return null; }
}
async function web(host, feed) {
  const els=Object.fromEntries([...read('web/index.html').matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  const document={getElementById:id=>els[id]||null,createElement:()=>new Element(),addEventListener(){}};
  const SimDate=class extends Date {};
  const cx=vm.createContext({document,TextDecoder,TextEncoder,Buffer,URL,Date:SimDate,Math,
    setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){},console:{log(){},warn(){},error(){}}});
  vm.runInContext(read('web/util.js'),cx,{filename:'web/util.js'});
  cx.module={exports:{}}; cx.require=k=>{assert.equal(k,'./util'); return cx.Util;};
  vm.runInContext(read('web/app.js'),cx,{filename:'web/app.js'});
  const app=cx.module.exports; app.bootstrap();
  // Exercise the shipped iframe adapter itself, not a substitute MQTT adapter.
  // A minimal iframe drives the real extracted script with the two real Web sources.
  const subscriptions=[], shell=await (await fetch(new URL('/scada-bridge.html',host.url))).text();
  const scripts=[...shell.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]);
  assert.equal(scripts.length,1);
  let loaded;
  const frame={contentWindow:{initMqttClient:app.initMqttClient,Date:SimDate},
    addEventListener(type,fn){if(type==='load') loaded=fn;},
    set src(value){assert.equal(value,'/web/index.html'); loaded();}};
  class WsTransport {
    constructor(address) {
      assert.equal(address,new URL('/ws/mqtt',host.url.replace(/^http/,'ws')).href);
      const deliver=m=>this.onmessage?.({data:JSON.stringify(m)});
      queueMicrotask(()=>{for(const m of feed.frames.slice()) deliver(m);feed.listeners.push(deliver);});
    }
    send(raw) {
      const m=JSON.parse(raw); if(m.op==='subscribe')subscriptions.push(m.topic);
      feed.ws.send(raw);
    }
    close() {feed.close();}
  }
  vm.runInNewContext(scripts[0],{document:{getElementById:id=>{assert.equal(id,'scada');return frame;}},
    window:{addEventListener(){}},location:new URL(host.url),WebSocket:WsTransport,Date,Error,JSON,Number,Map,queueMicrotask},
    {filename:'scada-bridge.html'});
  await until(()=>feed.bad || feed.secret || feed.frames.filter(m=>m.type==='suback').length===34,'34 real SCADA subscriptions');
  feed.healthy();
  return {app,els,subscriptions, room:i=>app.STATE.rooms[A[i]], select:i=>app.selectRoom(A[i]),
    lock(i) {
      app.selectRoom(A[i]);
      assert.equal(els.btnFanOff.disabled,true); assert.equal(els.btnBuzzerMute.disabled,true);
      assert.equal(app.sendDownlinkCommand('cmdFan',{action:'OFF'}),false);
      assert.equal(app.sendDownlinkCommand('cmdBuzzer',{action:'MUTE'}),false);
    }};
}
async function rig(t,{scada=true,sim=false}={}) {
  const host=await createServer({port:0,paused:true,binaryPrefix:prefix});
  const peers=[];
  let closed=false;
  const close=async()=>{if(closed)return; closed=true; peers.forEach(x=>x.close()); await host.close();};
  t.after(close);
  function socket(name) {
    const u=new URL(name,host.url); u.protocol='ws:';
    const f=new SocketFeed(u.href); peers.push(f); return f;
  }
  const f=scada?socket('/ws/mqtt'):null;
  const w=scada?await web(host,f):null;
  const s=sim?socket('/ws/sim'):null;
  if(s) await s.seen(m=>m.type==='snapshot','simulation initial snapshot');
  const snap=()=>host.runtime.snapshot();
  const cmd=async(op,fields={})=>{await host.runtime.control({op,...fields}); return snap();};
  const step=(ms=2000)=>cmd('advance',{ms});
  const o=i=>snap().stations.find(x=>x.deviceId===A[i]).oracle;
  const entity=(kind,id)=>snap().physics[kind].find(x=>x.id===id);
  const events=()=>snap().events;
  async function stepUntil(fn,label,max=70,ms=2000) {
    for(let k=0;k<=max;k++) {if(fn())return; if(k<max) await step(ms);}
    assert.fail('virtual-time boundary: '+label);
  }
  const due=async(ms=8000)=>{await step(ms); if(f) await until(()=>A.every((_,i)=>w.room(i).hasLiveTelemetry),'three live SCADA rooms');};
  return {host,close,f,w,s,snap,cmd,step,stepUntil,due,o,entity,events};
}
const setBase=(h,i,ppm,temp=25,hum=50)=>h.cmd('setBaseEnv',{deviceId:A[i],ppm,temp,hum});
const fire=(h,id,i,heat,smoke)=>h.cmd('addFire',{objectId:id,x:[-6,0,6][i],z:-2.8,heat,smoke});
const wire=(h,i,sensor,cut)=>h.cmd('setWireCut',{deviceId:A[i],sensor,cut});
const fromFlow=h=>h.events().filter(e=>e.from==='nodered' && e.topic?.includes('/cmd/'))
  .map(e=>({topic:e.topic,...JSON.parse(e.wire)}));
const getFrames=(feed,suffix)=>feed.frames.filter(x=>x.type==='message' && x.topic.endsWith(suffix));
const wsStatus=(h,detail)=>getFrames(h.f,'/status').some(x=>JSON.parse(x.wire).detail===detail);

test('3D1-01 | native boot, three rooms, zero is not missing, public projections',async t=>{
  const h=await rig(t,{sim:true});
  assert.equal(new Set(h.w.subscriptions).size,34);
  assert.ok(h.w.subscriptions.every(k=>!/[+#]/.test(k) && !k.includes('/auth/')));
  assert.equal(h.w.els.valSmokePpm.textContent,'N/A');
  for(const i of [0,1,2]) {
    assert.ok(h.snap().stations.find(v=>v.deviceId===A[i]).authenticated,'native auth success');
    await setBase(h,i,0,0,0);
  }
  await h.due(12000);
  await until(()=>A.every((_,i)=>['ppm','temp','hum'].every(k=>h.w.room(i)[k]===0)),'three true zero readings');
  for(const i of [0,1,2]) {
    h.w.select(i);
    assert.deepEqual(['valSmokePpm','valTemp','valHum'].map(k=>h.w.els[k].textContent),['0','0','0']);
  }
  h.s.send({id:101,op:'setPaused',paused:true});
  await h.s.seen(m=>m.id===101 && m.type==='result','snapshot after samples');
  assert.ok(isClean(JSON.stringify(h.snap())),'public snapshot');
  h.f.healthy(); h.s.healthy();
});

test('3D1-02 | fire physics drive real rules and evacuation; safe recovery is conditional',async t=>{
  const h=await rig(t);
  await h.due();
  await h.cmd('addFire',{objectId:'spark',x:-6,z:0});
  assert.deepEqual([h.entity('fires','spark').heat,h.entity('fires','spark').smoke],[5,15]);
  await h.step(6000); assert.equal(h.o(0).state,'SAFE');
  await h.cmd('moveFire',{objectId:'spark',x:6,z:0}); assert.equal(h.entity('fires','spark').roomId,rooms[2]);
  await h.cmd('updateFire',{objectId:'spark',heat:0,smoke:0}); assert.equal(h.entity('fires','spark'),undefined);
  for(const i of [0,1,2]) await h.cmd('addPerson',{objectId:'p'+i,x:[-6,0,6][i],z:-2});
  await h.cmd('movePerson',{objectId:'p2',x:0,z:-2}); assert.equal(h.entity('people','p2').roomId,rooms[1]);
  await h.cmd('movePerson',{objectId:'p2',x:6,z:-2}); assert.equal(h.entity('people','p2').roomId,rooms[2]);
  await fire(h,'smoke',0,0,450);
  await h.stepUntil(()=>fromFlow(h).some(c=>c.reason==='RULE_2_LOW_HEAT_SMOKE' && c.action==='ON' && c.source_mode==='auto'),'Rule 2 native smoke');
  // A serialized rounded telemetry value may cross before the unrounded native EMA.
  await h.stepUntil(()=>h.o(0).latched && h.o(0).fan,'stable low-heat ALARM with automatic fan');
  assert.ok(!fromFlow(h).some(c=>c.action==='MUTE' || c.action==='EVAC'));
  await h.cmd('updateFire',{objectId:'smoke',heat:80,smoke:450});
  await h.stepUntil(()=>fromFlow(h).some(c=>c.reason==='RULE_1_REAL_FIRE' && c.action==='UNMUTE' && !c.cmd_class),'Rule 1 hot smoke');
  assert.ok(!fromFlow(h).some(c=>c.action==='EVAC'));
  await h.cmd('updateFire',{objectId:'smoke',heat:80,smoke:850});
  await h.stepUntil(()=>h.o(1).evac && h.o(2).evac,'Rule 5 reaches both peers');
  const targets=fromFlow(h).filter(c=>c.action==='EVAC' && c.reason==='RULE_5_CROSS_ZONE' &&
    c.cmd_class==='CMD-ZONE-EVACUATION' && c.origin_device_id===A[0]);
  assert.deepEqual([...new Set(targets.map(c=>c.topic))].sort(),[topic(1,'cmd/buzzer'),topic(2,'cmd/buzzer')].sort());
  // Origin may have finished walking before peers received EVAC.
  const moving=new Set();
  for(let i=0;i<26;i++) {
    const persons=h.snap().physics.people;
    for(const p of persons) if(p.state==='evacuating') moving.add(p.id);
    if(persons.every(p=>p.state==='evacuated')) break;
    await h.step(500);
  }
  assert.equal(h.snap().physics.people.filter(p=>p.state==='evacuated').length,3);
  assert.ok(moving.has('p1') && moving.has('p2'),'EVAC peers walk before disappearing');
  await h.cmd('deleteFire',{objectId:'smoke'});
  await h.stepUntil(()=>h.o(0).state==='COOLDOWN','native cooldown');
  const start=h.snap().nowMs;
  await h.stepUntil(()=>h.o(0).state==='SAFE','native safe after 30 s');
  assert.ok(h.snap().nowMs-start>=30000,'cooldown cannot release early');
  await h.stepUntil(()=>h.entity('people','p0').state==='present','safe origin returns');
  // Production EVAC on peers need not reset just because the origin reports SAFE.
  for(const i of [1,2]) if(h.o(i).evac) assert.equal(h.entity('people','p'+i).state,'evacuated');
  h.f.healthy();
});

test('3D1-03 | independent Web and firmware interlocks; physical ACK remains local',async t=>{
  const h=await rig(t);
  await h.due();
  await setBase(h,0,470); await h.stepUntil(()=>h.o(0).state==='ALARM','native ALARM');
  await until(()=>h.w.room(0).smokeLatched,'SCADA received genuine alarm');
  h.w.lock(0);
  const protocol=require(path.join(ROOT,'web/util.js'));
  // Ordinary simulated operator request sent directly to the loopback test bus.
  // The board must reject it even without the independent SCADA UI guard.
  const c=protocol.buildManualCommand({deviceId:A[0],kind:'fan',action:'OFF',topology:{building:'HUIT_A',floor:'F03',room:rooms[0]}});
  assert.ok(c);
  h.f.send({op:'publish',id:301,topic:c.topic,wire:c.wire,qos:c.options.qos,retain:false});
  await h.f.seen(m=>m.type==='message' && m.topic.endsWith('/status') && ((p)=>p.cmd_id===c.payload.cmd_id && p.result==='REJECTED_SAFETY_LOCK')(JSON.parse(m.wire)),'native rejection');
  assert.equal(h.o(0).fan,true);
  await h.cmd('pressButton',{deviceId:A[0],pressMs:85});
  await until(()=>wsStatus(h,'LOCAL_SILENCE_60S'),'native button detail');
  const o=h.o(0);
  assert.equal(o.state,'ALARM'); assert.equal(o.latched,true); assert.equal(o.fan,true); assert.equal(o.muted,true); assert.equal(o.hz,0);
  h.w.lock(0);
  await h.step(62000);
  assert.equal(h.o(0).muted,false); assert.equal(h.o(0).buzzer,true); h.f.healthy();
});

test('3D1-04 | missing probes report null, qualified restoration and alarm latch',async t=>{
  const h=await rig(t); await h.due();
  await wire(h,0,'mq2',true); await h.stepUntil(()=>h.o(0).state==='FAULT','bad MQ-2 qualifies FAULT');
  await until(()=>h.w.room(0).ppm===null && h.w.room(0).fsmState==='FAULT','MQ-2 absent, not zero');
  await wire(h,0,'mq2',false); await h.stepUntil(()=>h.o(0).mqValid && h.o(0).state==='SAFE','three valid MQ-2 samples');
  await wire(h,0,'dht',true); await h.step(18000);
  await until(()=>h.w.room(0).temp===null && h.w.room(0).hum===null,'DHT absent');
  await setBase(h,0,480);
  await h.stepUntil(()=>h.o(0).latched && h.o(0).state==='ALARM','MQ-2 alone remains protective');
  await wire(h,0,'mq2',true); await h.step(10000);
  await until(()=>h.w.room(0).ppm===null && h.w.room(0).fsmState==='ALARM','invalid sample does not clear incident');
  assert.equal(h.o(0).latched,true); assert.equal(h.o(0).mqValid,false);
  await wire(h,0,'mq2',false); await wire(h,0,'dht',false);
  await h.stepUntil(()=>h.o(0).mqValid && h.o(0).dhtValid,'both sensors restored');
  assert.equal(h.o(0).latched,true); h.f.healthy();
});

function goldenHistory306() {
  const fx=JSON.parse(read('tests/fixtures/mqtt_contract_v2_fixtures.json')).messages.find(m=>m.id==='history-flat');
  const lines=[{op:'boot',bootId:0x1a2b3c4d,ms:0},{op:'online',ms:0},{op:'lwt',ms:40},
    {op:'history',ms:40000,bootId:0x1a2b3c4d,seq:'20',ts:40,ppm:190.5,temp:26.5,hum:55.5,
      fan:false,buzzer:false,state:'SAFE',eventType:'TELEMETRY',mqValid:true,dhtValid:true},
    {op:'online',ms:41000},{op:'flush',ms:41100}];
  const p=spawnSync(prefix+'-A02',[],{cwd:tmp,input:lines.map(v=>JSON.stringify(v)).join('\n')+'\n',encoding:'utf8',timeout:10000});
  assert.equal(p.status,0,'fresh native history producer');
  const answers=p.stdout.trim().split('\n').map(JSON.parse);
  assert.ok(answers.every(a=>a.ok));
  const history=answers.flatMap(a=>a.frames).filter(f=>f.topic.endsWith('/history/sync'));
  assert.deepEqual(history.map(f=>f.topic).sort(),['Nhom09/smoke/history/sync',topic(1,'history/sync')].sort());
  for(const f of history) {
    assert.equal(Buffer.byteLength(f.wire),306);
    assert.ok(fx && f.wire===fx.wire_utf8,'exact firmware bytes, not a padded fixture');
  }
}
test('3D1-05 | NIGHT thresholds, Wi-Fi history, reboot identity and reconnect hold',async t=>{
  const h=await rig(t); await h.due();
  await h.cmd('setClockIso',{iso:'2026-01-02T22:00:00+07:00'});
  for(const i of [0,1,2]) assert.deepEqual([h.o(i).alarm_th,h.o(i).safe_th],[350,262.5]);
  await setBase(h,0,370); await h.stepUntil(()=>h.o(0).latched,'370 ppm triggers at NIGHT');
  assert.ok(h.o(0).ppm<=370);
  await h.cmd('setWifiOnline',{deviceId:A[0],online:false});
  await until(()=>h.w.room(0).status==='OFFLINE','Web observed real LWT');
  await h.step(8000); assert.ok(h.o(0).historyCount>0,'native offline FIFO');
  await h.cmd('setWifiOnline',{deviceId:A[0],online:true});
  await h.stepUntil(()=>h.o(0).historyCount===0,'reconnected FIFO drained');
  await h.f.seen(m=>m.type==='message' && m.topic===topic(0,'history/sync'),'scoped history returned over WS');
  assert.ok(getFrames(h.f,'/history/sync').every(f=>Buffer.byteLength(f.wire)<=432));
  assert.deepEqual([h.o(0).alarm_th,h.o(0).safe_th],[350,262.5]);
  goldenHistory306();
  const station=i=>h.snap().stations.find(s=>s.deviceId===A[i]);
  const firstBoot=station(2).bootId;
  assert.ok(firstBoot); await h.cmd('rebootStation',{deviceId:A[2]});
  assert.ok(station(2).bootId && station(2).bootId!==firstBoot,'new boot_id');
  await h.cmd('setChaos',{dropWebEvac:true});
  await setBase(h,0,800); await h.stepUntil(()=>h.o(1).evac,'target firmware received real EVAC');
  await until(()=>h.w.room(1).hasLiveTelemetry && h.w.room(1).status==='ONLINE','target available');
  assert.equal(h.w.room(1).evacuating,false,'Web did not observe dropped request');
  // Known current affirmative native ACK for a legitimate Web command, not an invented cursor.
  await h.step(100);
  // A harmless subscription acknowledgement timestamps the real iframe clock between samples.
  h.f.send({op:'subscribe',topic:topic(1,'status'),qos:1,id:'clock-fence'});
  await h.f.seen(m=>m.type==='suback' && m.id==='clock-fence','virtual time advanced beyond the last target sample');
  h.w.select(1);
  assert.equal(h.w.app.sendDownlinkCommand('cmdBuzzer',{action:'UNMUTE'}),true);
  await until(()=>h.w.room(1).evacConfirmed===true,'matched affirmative ACK');
  await h.cmd('setWifiOnline',{deviceId:A[1],online:false});
  await until(()=>h.w.room(1).status==='OFFLINE','target LWT cleared displayed confirmation');
  assert.equal(h.w.room(1).evacConfirmed,null);
  await h.cmd('setWifiOnline',{deviceId:A[1],online:true});
  await h.step(2000);
  await until(()=>h.w.room(1).status==='ONLINE' && h.w.room(1).fsmState==='SAFE','first fresh local SAFE');
  assert.equal(h.w.room(1).evacConfirmed,null); h.w.lock(1); h.f.healthy();
});

function ownStationPids() {
  const children=fs.readdirSync('/proc/self/task').flatMap(t=>{
    try {return fs.readFileSync('/proc/self/task/'+t+'/children','utf8').trim().split(/\s+/).filter(Boolean);}
    catch {return [];}
  });
  return [...new Set(children)].filter(p=>{
    try { return fs.readlinkSync('/proc/'+p+'/exe').startsWith(prefix+'-A0'); } catch { return false; }
  });
}
test('3D1-06 | real loopback HTTP, RFC6455 text, both endpoints and shutdown',async t=>{
  const h=await rig(t,{scada:false,sim:true});
  const pids=ownStationPids(); assert.equal(pids.length,3,'three private station binaries');
  const resp=await fetch(new URL('/web/index.html',h.host.url));
  assert.equal(resp.status,200);
  assert.ok(Buffer.from(await resp.arrayBuffer()).equals(fs.readFileSync(path.join(ROOT,'web/index.html'))));
  const shell=await fetch(new URL('/scada-bridge.html',h.host.url)); assert.equal(shell.status,200);
  const body=await shell.text(); assert.ok(body.includes('/web/index.html') && body.includes('initMqttClient') && body.includes('/ws/mqtt'));
  assert.equal((await fetch(new URL('/',h.host.url))).status,200);
  const initial=await h.s.seen(m=>m.type==='snapshot','first large snapshot');
  assert.ok(Buffer.byteLength(JSON.stringify(initial))>1024);
  // Legal JSON whitespace exercises the 16-bit masked client-frame length.
  h.s.ws.send(JSON.stringify({id:601,op:'setPaused',paused:true})+' '.repeat(1600));
  const reply=await h.s.seen(m=>m.type==='result' && m.id===601,'extended length request');
  assert.equal(reply.snapshot.paused,true);
  const mq=new SocketFeed(new URL('/ws/mqtt',h.host.url.replace(/^http/,'ws')).href);
  t.after(()=>mq.close());
  await mq.seen(m=>m.type==='connect','broker connection');
  mq.send({id:602,op:'subscribe',topic:topic(0,'telemetry'),qos:0});
  await mq.seen(m=>m.type==='suback' && m.id===602,'socket subscription installed');
  await h.step(4000);
  await mq.seen(m=>m.type==='message' && m.topic===topic(0,'telemetry'),'wire telemetry after HTTP bootstrap');
  h.s.healthy(); mq.healthy(); mq.close();
  await h.close();
  assert.equal(ownStationPids().length,0,'station children reaped');
  await assert.rejects(fetch(new URL('/',h.host.url)),'closed server no longer accepts requests');
});
