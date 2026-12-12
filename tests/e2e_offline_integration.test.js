'use strict';
// Runs only in a loopback-only network namespace. All MQTT and UI events are in memory.
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const {spawn,spawnSync}=require('node:child_process'), {once,EventEmitter}=require('node:events');
const {createInterface}=require('node:readline'), {networkInterfaces}=require('node:os');
const root=path.resolve(__dirname,'..'), read=p=>fs.readFileSync(path.join(root,p),'utf8');
const exported=JSON.parse(read('nodered/flows_smoke_detector.json'));
const fx=new Map(JSON.parse(read('tests/fixtures/mqtt_contract_v2_fixtures.json')).messages.map(m=>[m.id,m]));
const L='Nhom09/smoke', A=[1,2,3].map(i=>'ESP32_SMOKE_N09_A0'+i);
const D=A.map((id,i)=>L+'/v2/HUIT_A/F03/P30'+(i+2)+'/'+id);
const canary='PHASE4_OFFLINE_CANARY';
const keys=['contextSchema','legacyOrderUnknown','legacyOrderNative','legacyAlarmFloor','legacyLiveCandidate',
  'sensorFault','alarmOnset','evacSafetyHold','scheduleLockedByLive','sessionKey','session_key','secret_token','TELEGRAM_TOKEN'];
let tmp,bin;
before(()=>{
  assert.ok(Object.keys(networkInterfaces()).every(n=>n==='lo'),'Use unshare -Urn: physical interfaces forbidden');
  tmp=fs.mkdtempSync('/tmp/smoke-phase4-'); bin=path.join(tmp,'bridge');
  const b=spawnSync('bash',['tests/e2e_firmware_bridge.cpp',bin],{cwd:root,encoding:'utf8',timeout:120000});
  assert.equal(b.status,0,'native bridge build: '+(b.stderr||'').slice(-1800));
});
after(()=>{if(tmp) fs.rmSync(tmp,{recursive:true,force:true});});
class Board {
  constructor(i) {
    this.child=spawn(bin+'-A0'+(i+1),[],{cwd:tmp,stdio:['pipe','pipe','pipe']}); this.ms=0;
    this.lines=createInterface({input:this.child.stdout}); this.next=this.lines[Symbol.asyncIterator]();
    this.child.stderr.resume();
  }
  async call(op,fields={}) {
    this.ms=fields.ms??this.ms;
    this.child.stdin.write(JSON.stringify({op,ms:this.ms,...fields})+'\n');
    const {value,done}=await this.next.next(); assert.equal(done,false,'bridge stopped on '+op);
    const r=JSON.parse(value); assert.equal(r.ok,true,'bridge rejected test driver operation '+op);
    return r;
  }
  async close(){if(this.child.exitCode!==null)return;const done=once(this.child,'close');this.child.stdin.end();await done;}
}
function matches(filter,topic) {
  const f=filter.split('/'), t=topic.split('/');
  for(let i=0;i<f.length;i++){if(f[i]==='#')return i===f.length-1;if(i>=t.length||(f[i]!=='+'&&f[i]!==t[i]))return false;}
  return f.length===t.length;
}
const sig=p=>p.topic.endsWith('/status')&&!p.topic.endsWith('/middleware/status');
const isCmd=p=>p.topic.includes('/cmd/');
const parse=p=>JSON.parse(p.wire);
class Broker {
  constructor(){this.subs=[];this.queue=[];this.held=[];this.retained=new Map();this.trace=[];this.hook=null;}
  sub(who,filter,qos,fn){
    const s={who,filter,qos:Number(qos),fn}; this.subs.push(s);
    for(const p of this.retained.values())if(matches(filter,p.topic))this.delivery(s,p,true);
  }
  unsub(who){this.subs=this.subs.filter(s=>s.who!==who);this.queue=this.queue.filter(x=>x.s.who!==who);}
  delivery(s,p,retained=false){this.queue.push({s,p:{...p,qos:Math.min(s.qos,p.qos),retain:retained}});}
  pub(from,p){
    assert.equal(typeof p.wire,'string');const packet={qos:0,retain:false,...p,from};
    assert.ok([0,1].includes(packet.qos)); assert.ok(!/[+#]/.test(p.topic));
    if(packet.retain){
      // src/main.cpp also retains the *private* auth request. Never project it into the public transcript.
      assert.ok([L+'/lwt',L+'/middleware/status',L+'/v2/auth/request'].includes(p.topic),'unexpected retained route');
      if(p.wire)this.retained.set(p.topic,packet);else this.retained.delete(p.topic);
    }
    this.trace.push(packet); for(const s of this.subs)if(matches(s.filter,p.topic))this.delivery(s,packet);
  }
  async drain(){
    let count=0;while(this.queue.length){assert.ok(++count<12000,'message graph did not quiesce');
      const item=this.queue.shift(),{s,p}=item;
      const mode=item.release?null:this.hook?.(s.who,p);
      if(mode==='drop')continue;if(mode==='hold'){this.held.push(item);continue;}
      await s.fn(p);if(mode==='duplicate'){assert.equal(p.qos,1);await s.fn({...p,dup:true});}
    }
  }
  release(predicate=()=>true,reverse=false){let list=this.held.filter(predicate);
    this.held=this.held.filter(x=>!predicate(x));if(reverse)list.reverse();this.queue.push(...list.map(x=>({...x,release:true})));}
}
function fakeClock(h){return class extends Date{constructor(...a){super(...(a.length?a:[h.now]));}static now(){return h.now;}};}
function math(){let n=19;const m=Object.create(Math);m.random=()=>((n=Math.imul(n,1664525)+1013904223>>>0)/4294967296);return m;}
function graph(h) {
  const nodes=new Map(exported.map(n=>[n.id,n])), store=new Map();
  const flow={get:k=>store.get(k),set:(k,v)=>store.set(k,v)};
  const ctx=vm.createContext({Date:fakeClock(h),Math:math(),Buffer,TextEncoder,TextDecoder});
  const fn=new Map(),publicOut=[],secretValues=new Set([canary]);
  const events=new Set();
  for(const n of exported.filter(n=>n.type==='function')){
    let source=n.func;
    if(n.id==='fn_auth_service'){
      // The export embeds a deployment whitelist; change ONLY credential literal data in RAM.
      // Its real, unmodified decision function must reject our synthetic credential.
      const orig=vm.runInContext('(function(msg,flow,node,env){'+source+'\n})',ctx);
      const denied=orig({payload:{device_id:A[0],secret_token:canary}},flow,{},{});assert.equal(JSON.parse(denied[0].payload).status,'REJECTED');
      let slots=0;source=source.replace(/(\btoken:\s*)"[^"\n]*"/g,(_m,field)=>{slots++;return field+JSON.stringify(canary);});
      assert.equal(slots,3,'only the three credential data slots may be substituted');
    }
    fn.set(n.id,vm.runInContext('(function(msg,flow,node,env){'+source+'\n})',ctx,{filename:n.id+'.js'}));
  }
  function invoke(id,msg){
    const n=nodes.get(id);assert.ok(n,'dangling export wire');events.add(id);
    const forward=outputs=>{if(!outputs)return;const ports=Array.isArray(outputs)?outputs:[outputs];
      ports.forEach((out,i)=>{for(const m of [].concat(out||[])){for(const dest of n.wires[i]||[])invoke(dest,structuredClone(m));}});};
    if(n.type==='function'){
      const capture=(...args)=>publicOut.push(args);forward(fn.get(id)(msg,flow,{warn:capture,log:capture,error:capture,send:forward},{get:()=>undefined}));return;
    }
    if(n.type==='mqtt in'||n.type==='inject'){forward(msg);return;}
    if(n.type==='mqtt out'){
      const p={topic:n.topic||msg.topic,wire:typeof msg.payload==='string'?msg.payload:JSON.stringify(msg.payload),
        qos:Number(n.qos||msg.qos||0),retain:n.retain==='true'||(!n.retain&&msg.retain===true)};
      if(id==='mqtt_out_auth_resp'){const key=parse(p).session_key;if(key)secretValues.add(key);}
      else publicOut.push(p);
      h.bus.pub('nodered',p);return;
    }
    assert.notEqual(n.type,'http request','external notification must be disabled');
    if(n.type==='debug'||n.type.startsWith('ui_'))publicOut.push(msg);
  }
  for(const n of exported.filter(n=>n.type==='mqtt in'))h.bus.sub('nr:'+n.id,n.topic,n.qos,p=>invoke(n.id,{topic:p.topic,payload:p.wire,qos:p.qos,retain:p.retain}));
  return {invoke,store,publicOut,secretValues,events};
}
class El{
  constructor(){this.children=[];this.dataset={};this.attrs={};this.style={setProperty(){}};this.txt='';this.html='';this.value='';
    const c=new Set();this.classList={add:(...v)=>v.forEach(x=>c.add(x)),remove:(...v)=>v.forEach(x=>c.delete(x)),
      contains:k=>c.has(k),toggle:(k,v)=>v?c.add(k):c.delete(k)};}
  set textContent(v){this.txt=String(v);this.children=[];this.html='';}get textContent(){return this.txt+this.children.map(x=>x.textContent).join('');}
  set innerHTML(v){this.html=String(v);this.children=[];this.txt='';}get innerHTML(){return this.html;}
  appendChild(c){this.children.push(c);return c;}append(...c){this.children.push(...c);}prepend(c){this.children.unshift(c);}
  replaceChildren(...c){this.children=c;this.txt=this.html='';}removeChild(c){this.children=this.children.filter(e=>e!==c);}
  setAttribute(k,v){this.attrs[k]=v;}removeAttribute(k){delete this.attrs[k];}getAttribute(k){return this.attrs[k]??null;}
  get firstChild(){return this.children[0];}get lastChild(){return this.children.at(-1);}
  insertBefore(c){this.prepend(c);}addEventListener(){} remove(){}getContext(){return null;}querySelectorAll(){return [];}
}
function web(h){
  const els=Object.fromEntries([...read('web/index.html').matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new El()]));
  const logs=[];const doc={getElementById:k=>els[k]||null,createElement:()=>new El(),createTextNode:s=>({textContent:s}),addEventListener(){},querySelectorAll:()=>[]};
  const cx=vm.createContext({document:doc,Buffer,TextEncoder,TextDecoder,Date:fakeClock(h),Math:math(),
    console:new Proxy({},{get:()=>(...args)=>logs.push(args)}),setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){}});
  vm.runInContext(read('web/util.js'),cx,{filename:'web/util.js'});
  cx.module={exports:{}};cx.require=name=>{assert.equal(name,'./util');return cx.Util;};
  vm.runInContext(read('web/app.js'),cx,{filename:'web/app.js'});const app=cx.module.exports;
  app.bootstrap();let client;
  function connect(){
    client=new EventEmitter();client.connected=true;
    client.subscribe=(topic,opts)=>h.bus.sub('web',topic,opts.qos,p=>client.emit('message',p.topic,Buffer.from(p.wire),{qos:p.qos,retain:p.retain,dup:p.dup===true}));
    client.publish=(topic,wire,opts,cb)=>{h.bus.pub('web',{topic,wire,...opts});cb?.(null);};
    assert.ok(app.initMqttClient({connect:(endpoint)=>{assert.equal(endpoint,undefined);return client;}}));client.emit('connect');
  }
  connect();return {app,els,logs,connect,close:()=>{h.bus.unsub('web');client.emit('close');}};
}
function snapshot(h){return JSON.stringify(A.map(id=>{const r=h.w.app.STATE.rooms[id];return[r.status,r.lastSeenTime,r.fsmState,r.ppm,r.temp,r.hum,r.evacuating,r.evacConfirmed,r.history];}));}
async function rig(t) {
  const h={bus:new Broker(),now:Date.parse('2026-01-02T12:00:00+07:00')};h.n=graph(h);h.w=web(h);h.boards=A.map((_,i)=>new Board(i));
  t.after(async()=>{await Promise.all(h.boards.map(s=>s.close()));});
  h.room=i=>h.w.app.STATE.rooms[A[i]];h.advance=ms=>{h.now+=ms;};
  h.call=async(i,op,data={},deliver=true)=>{const r=await h.boards[i].call(op,data);
    for(const p of r.frames)h.bus.pub('fw'+i,p);if(deliver)await h.bus.drain();return r;};
  h.manual=async(i,key,action)=>{h.w.app.selectRoom(A[i]);const ok=h.w.app.sendDownlinkCommand(key,{action});await h.bus.drain();return ok;};
  h.start=async()=>{for(let i=0;i<3;i++){await h.call(i,'boot');await h.call(i,'online');}};
  h.s=async(i,ms,ppm,temp=25,hum=50)=>h.call(i,'sample',{ms,ppm,temp,hum});
  for(let i=0;i<3;i++){
    const receive=async p=>{await h.call(i,'rx',{topic:p.topic,wire:p.wire},false);};
    h.bus.sub('fw'+i,L+'/v2/auth/response/'+A[i],1,receive);
    h.bus.sub('fw'+i,D[i]+'/cmd/#',1,receive);if(i===0)h.bus.sub('fw0',L+'/cmd/#',1,receive);
  }
  return h;
}
function safeOutputs(h){
  const out=JSON.stringify([h.n.publicOut,h.w.app.STATE,h.w.logs,Object.values(h.w.els).map(e=>[e.textContent,e.innerHTML]),h.bus.trace.filter(p=>p.from==='web')]);
  for(const key of keys)assert.ok(!out.includes('"'+key+'"')&&!out.includes('\\"'+key+'\\"'),'private field exposed: '+key);
  for(const value of h.n.secretValues)assert.ok(!out.includes(value),'private canary leaked into public sinks');
}
const commands=(h)=>h.bus.trace.filter(p=>p.from==='nodered'&&isCmd(p));
const cmdBody=p=>parse(p);
const acks=(h,i)=>h.bus.trace.filter(p=>p.from==='fw'+i&&sig(p)).map(parse);
function holdButtons(h,i){h.w.app.selectRoom(A[i]);for(const b of ['btnFanOff','btnBuzzerMute'])assert.equal(h.w.els[b].disabled,true,b);
  const before=h.bus.trace.length;for(const [k,v] of [['cmdFan','OFF'],['cmdBuzzer','MUTE']])assert.equal(h.w.app.sendDownlinkCommand(k,{action:v}),false);assert.equal(h.bus.trace.length,before);}
function transportBound(p){assert.ok(Buffer.byteLength(p.topic)<=72&&Buffer.byteLength(p.wire)<=432);assert.equal(p.qos,1);assert.equal(p.retain,false);}

test('E2E-01 | readers first, three real handshakes, route mirrors and public redaction',async t=>{
  const h=await rig(t);assert.deepEqual(A.map((_,i)=>h.room(i).fsmState),['UNKNOWN','UNKNOWN','UNKNOWN']);
  const filters=h.bus.subs.filter(s=>s.who==='web').map(s=>s.filter);
  const wanted=[L,...D].flatMap(b=>['telemetry','keep_alive','event/alarm','status','history/sync','cmd/fan','cmd/buzzer','cmd/scheduler'].map(k=>b+'/'+k));
  assert.deepEqual(filters.sort(),[...wanted,L+'/lwt',L+'/middleware/status'].sort());
  assert.ok(matches(L+'/v2/+/+/+/+/telemetry',D[0]+'/telemetry') && matches(L+'/#',L));
  await h.start();
  for(let i=0;i<3;i++){
    const auth=h.bus.trace.find(p=>p.from==='fw'+i&&p.topic===L+'/v2/auth/request');
    assert.ok(auth && auth.retain && parse(auth).secret_token===canary,'synthetic auth request');
    assert.ok(h.bus.trace.some(p=>p.topic===L+'/v2/auth/response/'+A[i]&&parse(p).status==='PASS'));
    assert.ok(acks(h,i).some(p=>p.detail==='AUTH_PASS'),'real firmware accepted offline bootstrap');
    await h.call(i,'keepalive',{ms:1000});await h.s(i,2000,0,0,0);
    for(const suffix of ['/keep_alive','/telemetry','/status']){
      const routes=h.bus.trace.filter(p=>p.from==='fw'+i&&p.topic.endsWith(suffix)).map(p=>p.topic);
      assert.deepEqual([...new Set(routes)].sort(),(i?[D[i]+suffix]:[L+suffix,D[i]+suffix]).sort());
    }
    assert.deepEqual([h.room(i).ppm,h.room(i).temp,h.room(i).hum],[0,0,0]);
  }
  safeOutputs(h);
});
test('E2E-02 | native hysteresis, quality, offline latch and local Rule 1 / 2',async t=>{
  const h=await rig(t);await h.start();
  const step=async(ms,p,temp=25,hum=50)=>{h.advance(2000);return (await h.s(0,ms,p,temp,hum)).oracle;};
  assert.equal((await step(2000,0,0,0)).state,'SAFE');
  assert.deepEqual([h.room(0).ppm,h.room(0).temp,h.room(0).hum],[0,0,0]);
  assert.equal((await step(4000,850)).state,'WARNING'); // EMA 0 -> 340.
  assert.equal((await step(6000,530,52)).state,'ALARM'); // 416, below the cross-zone threshold.
  const local=commands(h).map(cmdBody);assert.ok(local.some(c=>c.action==='ON'&&c.reason==='RULE_1_REAL_FIRE'&&c.source_mode==='auto'));
  assert.ok(local.some(c=>c.action==='UNMUTE'&&c.reason==='RULE_1_REAL_FIRE'&&!c.cmd_class));
  assert.equal(h.w.app.STATE.crossZoneEvacuation.active,false);
  let out;for(let n=0;n<6;n++)out=await step(8000+n*2000,null,null,null);
  assert.equal(out.state,'ALARM');assert.equal(out.latched,true);
  assert.deepEqual([h.room(0).fsmState,h.room(0).ppm,h.room(0).temp,h.room(0).hum],['ALARM',null,null,null]);
  await h.call(0,'lwt');assert.equal(h.room(0).status,'OFFLINE');assert.equal(h.room(0).smokeLatched,true);
  await h.call(0,'online');await h.call(0,'keepalive');assert.equal(h.room(0).fsmState,'ALARM');
  let cooldownAt;for(let j=0;j<30;j++){let ms=22000+j*2000;out=await step(ms,100);if(out.state==='COOLDOWN'){cooldownAt=ms;break;}}
  assert.ok(cooldownAt);assert.equal(h.room(0).fsmState,'COOLDOWN');
  out=await step(cooldownAt+30001,100);assert.equal(out.state,'SAFE');assert.equal(out.fan,false);
  assert.ok(acks(h,0).some(p=>p.cmd==='cmd_fan'&&p.applied_state?.mode==='AUTO'));
  await h.s(1,2000,450,25);assert.ok(commands(h).map(cmdBody).some(c=>c.reason==='RULE_2_LOW_HEAT_SMOKE'&&c.action==='ON'&&c.source_mode==='auto'));
  for(let n=0;n<6;n++)await h.s(2,2000+n*2000,null,null,null);
  assert.equal(h.room(2).fsmState,'FAULT');await h.call(2,'lwt');await h.call(2,'online');await h.call(2,'keepalive');
  assert.equal(h.room(2).fsmState,'FAULT');assert.equal(h.room(2).ppm,null);safeOutputs(h);
});
function evacs(h,origin){return commands(h).filter(p=>{const c=parse(p);return c.cmd_class==='CMD-ZONE-EVACUATION'&&c.origin_device_id===A[origin];});}
async function freshPeers(h){
  await h.start();for(const i of [1,2])await h.s(i,2000,100);
}
test('E2E-03 | Rule 5 @46, authentic stale SAFE @24, two origins and reconnect hold',async t=>{
  const h=await rig(t);await freshPeers(h);
  // Save a real older recovery from the primary before delivering the later incident.
  await h.s(0,20000,410);await h.s(0,22000,0);
  h.advance(2000);const rec=await h.s(0,24000,0);
  const stale=rec.frames.find(p=>p.topic===D[0]+'/event/alarm'&&parse(p).event_type==='SMOKE_SAFE');
  assert.ok(stale&&parse(stale).uptime_s===24,'recorded firmware recovery @24');
  // Choose a sensor input whose next smoothed measurement actually formats to 610.0.
  const last=rec.oracle.ppm;h.advance(22000);await h.s(0,46000,last+(610-last)/0.40);
  const fire=h.bus.trace.find(p=>p.topic===D[0]+'/telemetry'&&parse(p).uptime_s===46);
  assert.equal(parse(fire).mq2_ppm,610);
  const actual=evacs(h,0);assert.deepEqual(actual.map(p=>p.topic).sort(),[D[1]+'/cmd/buzzer',D[2]+'/cmd/buzzer'].sort());
  for(const p of actual){transportBound(p);const c=parse(p);assert.equal(c.action,'EVAC');assert.equal(c.reason,'RULE_5_CROSS_ZONE');
    assert.equal(c.priority,'CRITICAL');assert.equal(Object.hasOwn(c,'origin_seq'),false);}
  for(const i of [1,2]){
    assert.equal((await h.call(i,'oracle')).oracle.evac,true);assert.ok(acks(h,i).some(p=>p.detail==='EVAC_ACTIVE'&&p.applied_state.evac_active));
    assert.deepEqual([h.room(i).evacuating,h.room(i).evacConfirmed],[true,true]);holdButtons(h,i);
  }
  h.bus.pub('delayed-native',stale);await h.bus.drain();holdButtons(h,1);assert.equal(h.room(1).evacuating,true);
  await h.s(1,48000,1500);assert.deepEqual([...h.room(2).evacOrigins].sort(),[A[0],A[1]].sort());
  for(const gap of ['lwt','broker','watchdog']){
    const r=await rig(t);await freshPeers(r);
    r.bus.hook=(who,p)=>who==='web'&&isCmd(p)&&parse(p).action==='EVAC'?'drop':null;
    await r.s(0,46000,610);assert.equal(r.room(1).evacuating,false);
    r.advance(100);assert.equal(await r.manual(1,'cmdBuzzer','UNMUTE'),true);
    assert.equal(r.room(1).evacConfirmed,true);holdButtons(r,1);
    if(gap==='lwt'){await r.call(1,'lwt');await r.call(1,'online');}
    else if(gap==='broker'){r.w.close();r.w.connect();await r.bus.drain();}
    else{r.advance(31000);r.w.app.heartbeatCheck(r.now);r.n.invoke('inject_watchdog_tick',{});await r.bus.drain();}
    r.advance(100);await r.s(1,6000,100);assert.equal(r.room(1).fsmState,'SAFE');assert.equal(r.room(1).evacConfirmed,null);holdButtons(r,1);
    // Simulated target reboot clears its native EVAC state, not the Web's hold. A current local ACK is still required.
    await r.call(1,'boot',{ms:0,bootId:0xA0B00102});await r.call(1,'online');r.advance(2000);
    await r.s(1,2000,100);holdButtons(r,1);r.advance(101);await r.manual(1,'cmdBuzzer','UNMUTE');
    assert.equal(r.room(1).evacConfirmed,false);assert.equal(r.w.els.btnBuzzerMute.disabled,false);safeOutputs(r);
  }
  safeOutputs(h);
});
function scheduler(h,iso){h.now=Date.parse(iso);h.n.invoke('inject_scheduler_1m',{});return h.bus.drain();}
test('E2E-04 | four scheduler routes, exact native thresholds, both stale ACK/auth orders at 0/100ms',async t=>{
  const h=await rig(t);await h.start();
  for(const [when,mode,alarm,safe] of [['2026-01-02T22:00:00+07:00','NIGHT',350,262.5],['2026-01-03T06:00:00+07:00','DAY',400,300]]){
    const start=h.bus.trace.length;await scheduler(h,when);
    const batch=h.bus.trace.slice(start).filter(p=>p.from==='nodered'&&p.topic.endsWith('/cmd/scheduler'));
    assert.deepEqual(batch.map(p=>p.topic).sort(),[L,...D].map(b=>b+'/cmd/scheduler').sort());
    const primary=batch.filter(p=>parse(p).device_id===A[0]);assert.equal(parse(primary[0]).cmd_id,parse(primary[1]).cmd_id);
    for(const p of batch){transportBound(p);assert.equal(parse(p).mode,mode);}
    for(let i=0;i<3;i++){const o=(await h.call(i,'oracle')).oracle;
      assert.deepEqual([o.alarm_th,o.safe_th,h.room(i).confirmedSchedule],[alarm,safe,mode]);}
    if(mode==='NIGHT'){await h.call(1,'lwt');await h.call(1,'online');assert.equal((await h.call(1,'oracle')).oracle.alarm_th,350);}
  }
  for(const gap of ['lwt','broker'])for(const delay of [0,100])for(const first of ['AUTH','ACK']){
    const r=await rig(t);await r.start();await r.s(1,2000,100);
    r.bus.hook=(who,p)=>{if(who!=='web'||!sig(p)||p.from!=='fw1')return null;const a=parse(p);
      return a.cmd==='cmd_scheduler'||a.detail==='AUTH_PASS'?'hold':null;};
    assert.equal(await r.manual(1,'cmdScheduler','NIGHT'),true);
    if(gap==='lwt')await r.call(1,'lwt');else r.w.close();
    // Reboot (rather than reset by AUTH) makes this a legitimately different schedule session.
    await r.call(1,'boot',{ms:0,bootId:12346});if(gap==='broker'){r.w.connect();await r.bus.drain();}
    await r.call(1,'online');await r.call(1,'keepalive');const pending=r.bus.held;
    assert.ok(pending.some(x=>parse(x.p).cmd==='cmd_scheduler')&&pending.some(x=>parse(x.p).detail==='AUTH_PASS'));
    for(const [i,kind] of [first,first==='AUTH'?'ACK':'AUTH'].entries()){
      if(i)r.advance(delay);r.bus.release(x=>kind==='AUTH'?parse(x.p).detail==='AUTH_PASS':parse(x.p).cmd==='cmd_scheduler');await r.bus.drain();
    }
    assert.equal(r.room(1).observedSchedule,'DAY');assert.equal(r.room(1).confirmedSchedule,'NIGHT');
    assert.equal((await r.call(1,'oracle')).oracle.alarm_th,400);safeOutputs(r);
  }
});
test('E2E-05 | Web manual controls, firmware post-apply ACK, finite test pulse, FIFO and safety lock',async t=>{
  const h=await rig(t);await h.start();await h.s(1,2000,90);
  const seen=new Set();
  for(const [kind,action,detail] of [['Fan','ON','FAN_ON'],['Fan','OFF','FAN_OFF'],['Fan','AUTO','MODE_AUTO'],
    ['Buzzer','MUTE','MUTED_180S'],['Buzzer','UNMUTE','UNMUTED'],['Scheduler','NIGHT','NIGHT_MODE_350PPM'],['Scheduler','DAY','DAY_MODE_400PPM'],['Buzzer','TEST','TEST_500MS']]){
    h.advance(5);const n=h.bus.trace.length;assert.equal(await h.manual(1,'cmd'+kind,action),true);
    const outgoing=h.bus.trace.slice(n).filter(p=>p.from==='web');assert.equal(outgoing.length,1);
    const p=outgoing[0],cmd=parse(p);transportBound(p);assert.equal(p.topic,D[1]+'/cmd/'+kind.toLowerCase());
    assert.match(cmd.cmd_id,/^[!-~]{1,48}$/);assert.ok(!seen.has(cmd.cmd_id));seen.add(cmd.cmd_id);assert.equal(cmd.source_mode,'manual');
    const ack=acks(h,1).find(a=>a.cmd_id===cmd.cmd_id);assert.ok(ack);assert.equal(ack.detail,detail);
    assert.equal(ack.device_id,A[1]);assert.equal(ack.cmd,'cmd_'+kind.toLowerCase());assert.equal(ack.result,'ACCEPTED');assert.ok(ack.applied_state);
    if(kind==='Fan')assert.equal(ack.applied_state.mode,action==='AUTO'?'AUTO':'MANUAL');
    assert.equal(kind==='Scheduler'?h.room(1).scheduleStatus:h.room(1).commandStatus,'applied');
  }
  for(const gap of [499,500,2400]){const o=(await h.call(1,'tick',{ms:2000+gap})).oracle;assert.equal(o.testing,gap<500);assert.equal(o.hz>0,gap<500);}
  // A legitimate command queued while SAFE arrives after a sensor transition. Both independent interlocks must hold.
  h.bus.hook=(who,p)=>who==='fw1'&&p.from==='web'&&p.topic.endsWith('/cmd/fan')?'hold':null;
  assert.equal(await h.manual(1,'cmdFan','OFF'),true);const inFlight=parse(h.bus.held[0].p).cmd_id;
  h.advance(2000);await h.s(1,6500,1100);assert.equal((await h.call(1,'oracle')).oracle.latched,true);
  h.bus.release();await h.bus.drain();assert.ok(acks(h,1).some(a=>a.cmd_id===inFlight&&a.result==='REJECTED_SAFETY_LOCK'));
  holdButtons(h,1);
  const r=await rig(t);await r.start();await r.s(2,2000,90);r.advance(1);
  r.bus.hook=(who,p)=>who==='web'&&p.from==='fw2'&&sig(p)&&!!parse(p).cmd_id?'hold':null;
  await r.manual(2,'cmdScheduler','NIGHT');for(let i=0;i<33;i++){r.advance(1);await r.manual(2,'cmdFan','ON');}
  const pending=r.bus.held;assert.equal(pending.length,34);
  r.bus.release(x=>parse(x.p).cmd==='cmd_scheduler');await r.bus.drain();
  assert.equal(r.room(2).confirmedSchedule,'NIGHT');assert.equal(r.room(2).commandStatus,'pending');
  const oldest=pending.find(x=>parse(x.p).cmd==='cmd_fan');r.bus.release(x=>x===oldest);await r.bus.drain();
  assert.equal(r.room(2).commandStatus,'pending');r.bus.release(()=>true,true);await r.bus.drain();assert.equal(r.room(2).commandStatus,'applied');
  safeOutputs(h);safeOutputs(r);
});
test('E2E-06 | golden 306-byte native history, exact uint64, dual route, reboot and independent presence',async t=>{
  const h=await rig(t);await h.start();await h.s(0,46000,610);await h.s(1,2000,100);
  const live=snapshot(h),fleet=JSON.stringify(h.n.store.get('fleet'));const uint=['20','9007199254740992','9007199254740993','18446744073709551615'];
  const packet={bootId:0x1A2B3C4D,ts:40,ppm:190.5,temp:26.5,hum:55.5,fan:false,buzzer:false,state:'SAFE',eventType:'TELEMETRY',mqValid:true,dhtValid:true};
  h.bus.hook=(who,p)=>p.topic.endsWith('/history/sync')&&who==='web'?'hold':null;
  for(const [j,seq] of uint.entries()){
    const start=h.bus.trace.length;await h.call(1,'history',{...packet,seq,ms:48000+j*40});
    await h.call(1,'flush',{ms:48020+j*40});
    const frames=h.bus.trace.slice(start).filter(p=>p.from==='fw1'&&p.topic.endsWith('/history/sync'));
    assert.deepEqual(frames.map(p=>p.topic).sort(),[L+'/history/sync',D[1]+'/history/sync'].sort());
    assert.equal(frames[0].wire,frames[1].wire);assert.ok(frames[0].wire.includes('"seq":'+seq+','));
    if(j===0){assert.equal(frames[0].wire,fx.get('history-flat').wire_utf8);assert.equal(Buffer.byteLength(frames[0].wire),306);}
    // A repeated upstream application publish at QoS0, not a fictitious broker QoS1 guarantee.
    h.bus.pub('application-replay',frames[0]);await h.bus.drain();
  }
  h.bus.release(()=>true,true);await h.bus.drain();
  for(const records of [h.n.store.get('deviceHistory')[A[1]],h.w.app.STATE.historyBuckets[A[1]]]){
    assert.deepEqual(Array.from(records,r=>r.seq).sort(),[...uint].sort());}
  const anon=fx.get('history-legacy-anonymous');h.bus.hook=null;h.bus.pub('legacy-reader-fixture',{topic:L+'/history/sync',wire:JSON.stringify(anon.payload)});await h.bus.drain();
  assert.equal(h.n.store.get('unattributedHistory').length,1);assert.equal(h.w.app.STATE.historyBuckets.anonymous.length,1);
  assert.equal(snapshot(h),live);assert.equal(JSON.stringify(h.n.store.get('fleet')),fleet);
  const birth=fx.get('middleware-birth');h.bus.pub('middleware',{topic:L+'/middleware/status',wire:JSON.stringify(birth.payload),qos:1,retain:true});await h.bus.drain();
  assert.equal(h.w.app.STATE.middlewareStatus,'ONLINE');
  await h.call(1,'lwt');assert.equal(h.room(1).status,'OFFLINE');assert.equal(h.w.app.STATE.middlewareStatus,'ONLINE');
  const s0=h.room(0).status,s2=h.room(2).status;await h.call(1,'boot',{ms:0,bootId:0xBBBBAAAA});await h.call(1,'online');
  await h.s(1,2000,420);const alarm=h.bus.trace.filter(p=>p.from==='fw1'&&p.topic===D[1]+'/event/alarm').at(-1);
  assert.equal(parse(alarm).boot_id,'BBBBAAAA');assert.equal(parse(alarm).uptime_s,2);
  assert.equal(h.room(1).fsmState,'ALARM');assert.equal(h.room(0).status,s0);assert.equal(h.room(2).status,s2);
  // Exercise the firmware's offline ring, not just its injectable historical identity/golden row.
  await h.call(2,'lwt');await h.s(2,6000,105);const o=await h.call(2,'oracle');
  assert.ok(o.oracle.historyCount>0);await h.call(2,'online');await h.call(2,'flush',{ms:6100});
  assert.ok(h.bus.trace.some(p=>p.from==='fw2'&&p.topic===D[2]+'/history/sync'));
  safeOutputs(h);
});
