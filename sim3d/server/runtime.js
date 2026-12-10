'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {EventEmitter} = require('node:events');
const {tmpdir} = require('node:os');
const {randomBytes} = require('node:crypto');
const {Physics} = require('./physics');
const web = require('../../web/util');
const ROOT = path.resolve(__dirname, '../..'), L = 'Nhom09/smoke';
const IDS = [1,2,3].map(i => 'ESP32_SMOKE_N09_A0' + i);
const BASES = IDS.map((id,i) => L + '/v2/HUIT_A/F03/P30' + (2+i) + '/' + id);
const ROUTES = new Map(web.subscriptions().map(x => [x.topic,x.qos]));
const CANARY = 'SIM3D_OFFLINE_CANARY';
const hidden = ['contextSchema','legacyOrderUnknown','legacyOrderNative','legacyAlarmFloor','legacyLiveCandidate',
  'sensorFault','alarmOnset','evacSafetyHold','scheduleLockedByLive','secret_token','session_key','sessionKey','TELEGRAM_TOKEN'];
const exported = JSON.parse(fs.readFileSync(path.join(ROOT, 'nodered/flows_smoke_detector.json'), 'utf8'));
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v,lo,hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const scenarios = Object.freeze(['small-fire','smoke-only','hot-fire','cross-zone','extinguish','mq2-fault','dht-fault','wifi-gap','night','day']);
function matches(filter, topic) {
  const a = filter.split('/'), b = topic.split('/');
  for(let i=0; i<a.length; i++) {
    if(a[i] === '#') return i === a.length-1;
    if(i >= b.length || (a[i] !== '+' && a[i] !== b[i])) return false;
  }
  return a.length === b.length;
}
async function buildFirmware(dir,signal) {
  if(signal?.aborted)throw new Error('build cancelled');
  const scratch = fs.realpathSync(dir);
  assert(scratch.startsWith(fs.realpathSync(tmpdir()) + path.sep) && !((fs.statSync(scratch).mode & 0o077)), 'private temp directory required');
  const prefix = path.join(scratch, 'bridge');
  await new Promise((resolve, reject) => {
    const c = spawn('bash',[path.join(__dirname, 'sim_firmware_bridge.cpp'),prefix],
      {cwd:ROOT,env:{...process.env,TMPDIR:scratch},stdio:'ignore',detached:true});
    let killTimer;
    const killGroup=sig=>{if(c.pid)try{process.kill(-c.pid,sig);}catch{}};
    const stop=()=>{killGroup('SIGTERM');if(!killTimer){killTimer=setTimeout(()=>killGroup('SIGKILL'),1500);killTimer.unref();}};
    const timer=setTimeout(stop,180000);
    signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
    const clear=()=>{clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',stop);};
    c.once('error',()=>{clear();reject(new Error('native build unavailable'));});
    c.once('close',code=>{clear();if(code===0 && !signal?.aborted)resolve();else reject(new Error('native build failed: check g++ and ARDUINOJSON_INCLUDE'));});
  });
  return prefix;
}
class Board {
  constructor(prefix,i,cwd) {
    this.pending=null; this.ended=false;
    this.child=spawn(prefix+'-A0'+(i+1),[],{cwd,stdio:['pipe','pipe','ignore']});
    this.lines=createInterface({input:this.child.stdout});
    this.lines.on('line',line=>{
      const p=this.pending; if(!p)return;
      this.pending=null; clearTimeout(p.timer);
      try { const r=JSON.parse(line); assert(r.ok===true && Array.isArray(r.frames),'bridge operation failed'); p.resolve(r); }
      catch {p.reject(new Error('invalid native response'));}
    });
    const end=()=>{this.ended=true; if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(new Error('native process stopped'));this.pending=null;}};
    this.child.on('error',end); this.child.stdin.on('error',end);
    this.done=new Promise(r=>this.child.once('close',()=>{end();r();}));
  }
  call(msg) {
    assert(!this.pending&&!this.ended,'native station unavailable');
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.child.kill('SIGKILL');reject(new Error('native station timeout'));},5000);
      this.pending={resolve,reject,timer};
      this.child.stdin.write(JSON.stringify(msg)+'\n');
    });
  }
  async close() {
    if(!this.ended)this.child.stdin.end();
    const timer=setTimeout(()=>this.child.kill('SIGKILL'),1000);
    try {await this.done;} finally {clearTimeout(timer);}
  }
}
class Runtime extends EventEmitter {
  constructor(prefix,dir,options) {
    super(); this.setMaxListeners(0); this.prefix=prefix; this.dir=dir;
    this.nowMs=Date.parse('2026-01-02T12:00:00+07:00'); this.elapsed=0; this.paused=options.paused===true;
    this.speed=1; this.physics=new Physics(); this.events=[]; this.retained=new Map(); this.q=[];this.subs=[];
    this.peers=new Map();this.secrets=new Set([CANARY,'OFFLINE_BOOT_CANARY']);this.keysByStation=new Map();
    this.held=[];this.chaos={dropWebEvac:false,holdWebAck:false};this.brokerUp=true;this.chain=Promise.resolve();
    this.stations=IDS.map(deviceId=>({deviceId,wifi:true,online:false,authenticated:false,oracle:{},bootId:0,born:0,ms:0}));
    this.boards=[];this.closed=false;assert(ROUTES.size===34,'Web route count changed');
  }
  serial(fn) {
    const p=this.chain.then(()=>{assert(!this.closed,'simulation stopped');return fn();});
    this.chain=p.catch(()=>{});return p;
  }
  graph() {
    const nodes=new Map(exported.map(n=>[n.id,n])),store=new Map(),compiled=new Map(),r=this;
    assert(nodes.size===56,'flow export changed');
    const flow={get:k=>store.get(k),set:(k,v)=>store.set(k,v)};
    const clock=class extends Date {constructor(...a){super(...(a.length?a:[r.nowMs]));}static now(){return r.nowMs;}};
    const ctx=vm.createContext({Date:clock,Math,Buffer,TextEncoder,TextDecoder});
    for(const n of nodes.values()) if(n.type==='function') {
      let source=n.func;
      if(n.id==='fn_auth_service') {
        let count=0;
        source=source.replace(/(\btoken:\s*)"([^"\n]+)"/g,(_,k,v)=>{this.secrets.add(v);count++;return k+JSON.stringify(CANARY);});
        assert(count===3,'auth fixture slots changed');
      }
      compiled.set(n.id,vm.runInContext('(function(msg,flow,node,env){'+source+'\n})',ctx,{filename:n.id+'.js'}));
    }
    const invoke=(id,msg,depth=0)=>{
      assert(depth<64,'flow recursion');const n=nodes.get(id);assert(n,'dangling flow wire');
      const forward=outputs=>{
        if(outputs==null)return;
        (Array.isArray(outputs)?outputs:[outputs]).forEach((port,i)=>{
          for(const m of [].concat(port||[])) for(const dest of n.wires?.[i]||[]) invoke(dest,structuredClone(m),depth+1);
        });
      };
      if(n.type==='function') return forward(compiled.get(id)(msg,flow,{warn(){},log(){},error(){},send:forward},{get:()=>undefined}));
      if(n.type==='mqtt in'||n.type==='inject')return forward(msg);
      if(n.type==='mqtt out') {
        const p={topic:n.topic||msg.topic,wire:typeof msg.payload==='string'?msg.payload:JSON.stringify(msg.payload),
          qos:Number(n.qos||msg.qos||0),retain:n.retain==='true'||(!n.retain&&msg.retain===true)};
        if(id==='mqtt_out_auth_resp') {
          const d=JSON.parse(p.wire);
          if(typeof d.session_key==='string' && d.session_key) this.keysByStation.set(p.topic,d.session_key);
        }
        this.pub('nodered',p);
      }
      // ui/debug sinks and external HTTP are deliberately terminal. No Node-RED runtime plugins perform I/O.
    };
    this.inject=id=>invoke(id,{});
    for(const n of nodes.values()) if(n.type==='mqtt in') this.subs.push({filter:n.topic,qos:Number(n.qos),fn:p=>invoke(n.id,{topic:p.topic,payload:p.wire,qos:p.qos,retain:p.retain})});
  }
  sensitive(value) {
    return [...this.secrets,...this.keysByStation.values(),...hidden].some(s=>value.includes(s));
  }
  clean(obj) {
    if(typeof obj==='string')return this.sensitive(obj)?null:obj;
    if(Array.isArray(obj))return obj.map(v=>this.clean(v));
    if(object(obj))return Object.fromEntries(Object.entries(obj).filter(([k])=>!this.sensitive(k)).map(([k,v])=>[k,this.clean(v)]));
    return obj;
  }
  publicPacket(p) {
    if(!ROUTES.has(p.topic))return null;
    let wire=p.wire;
    // Keep the native JSON byte-for-byte, especially unquoted uint64 history. Redact only dirty payloads.
    if(this.sensitive(wire)) {
      try {
        const safe=JSON.parse(wire,(k,v,context)=>{
          if(this.sensitive(k))return undefined;
          if(typeof v==='string' && this.sensitive(v))return null;
          if(typeof v==='number' && !Number.isSafeInteger(v) && context?.source && /^-?\d+$/.test(context.source))return JSON.rawJSON(context.source);
          return v;
        });
        wire=JSON.stringify(safe); if(this.sensitive(wire))return null;
      } catch {return null;}
    }
    return {from:p.from,topic:p.topic,wire,qos:p.qos,retain:!!p.retain,nowMs:this.nowMs};
  }
  pub(from,frame) {
    if(!this.brokerUp)return;
    const p={...frame,from};
    assert(typeof p.topic==='string'&&!/[+#]/.test(p.topic)&&typeof p.wire==='string'&&[0,1].includes(p.qos),'invalid MQTT frame');
    if(p.retain) {assert([L+'/lwt',L+'/middleware/status',L+'/v2/auth/request'].includes(p.topic),'unexpected retain');
      if(p.wire)this.retained.set(p.topic,p);else this.retained.delete(p.topic);}
    const visible=this.publicPacket(p);
    if(visible){this.events.push(visible);if(this.events.length>192)this.events.shift();}
    for(const s of this.subs) if(matches(s.filter,p.topic))this.q.push([s,{...p,qos:Math.min(s.qos,p.qos),retain:false}]);
    for(const [peer,subs] of this.peers)if(visible&&subs.has(p.topic))this.sendWeb(peer,{...visible,qos:Math.min(subs.get(p.topic),p.qos),retain:false});
  }
  sendWeb(peer,p) {
    const data=p.wire ? JSON.parse(p.wire) : {};
    if(this.chaos.dropWebEvac && p.topic.endsWith('/cmd/buzzer') && data.action==='EVAC')return;
    const msg={...p,type:'message'};
    if(this.chaos.holdWebAck && p.topic.endsWith('/status') && (data.cmd_id||data.detail==='AUTH_PASS')){
      if(this.held.length<512)this.held.push([peer,msg]);return;
    }
    peer(msg);
  }
  async drain(){
    let i=0;while(i<this.q.length){assert(i<16000,'message queue overflow');const [s,p]=this.q[i++];await s.fn(p);}
    this.q.length=0;
  }
  async native(i,op,fields={}) {
    const s=this.stations[i];
    const ms=Math.max(s.ms,this.elapsed-s.born);
    const r=await this.boards[i].call({op,ms,...fields});
    s.oracle=r.oracle;s.ms=Math.max(ms,r.oracle.ms||0);
    for(const p of r.frames) {
      if(p.topic.endsWith('/status')&&JSON.parse(p.wire).detail==='AUTH_PASS')s.authenticated=true;
      this.pub('firmware',p);
    }
    return r;
  }
  async boot(i) {
    const s=this.stations[i];if(this.boards[i])await this.boards[i].close();
    this.boards[i]=new Board(this.prefix,i,this.dir);
    s.bootId=((s.bootId+1)>>>0)||1;s.ms=0;s.born=this.elapsed;s.authenticated=false;s.online=false;
    await this.native(i,'boot',{bootId:s.bootId});
    if(s.wifi&&this.brokerUp)await this.online(i);
  }
  async online(i) {
    this.stations[i].online=true;await this.native(i,'online');await this.drain();await this.native(i,'keepalive');await this.drain();
  }
  async start() {
    this.graph();
    IDS.forEach((id,i)=>{
      const recv=p=>this.stations[i].online?this.native(i,'rx',{topic:p.topic,wire:p.wire}):undefined;
      for(const filter of [L+'/v2/auth/response/'+id,BASES[i]+'/cmd/#',...(i?[]:[L+'/cmd/#'])])this.subs.push({filter,qos:1,fn:recv});
      this.stations[i].bootId=randomBytes(3).readUIntBE(0,3);
    });
    this.birth();
    for(let i=0;i<3;i++)await this.boot(i);
  }
  birth() {
    const n=exported.find(x=>x.type==='mqtt-broker');
    this.pub('nodered',{topic:n.birthTopic,wire:n.birthPayload,qos:Number(n.birthQos),retain:n.birthRetain==='true'});
  }
  snapshot() {
    return this.clean({nowMs:this.nowMs,speed:this.speed,paused:this.paused,brokerOnline:this.brokerUp,chaos:{...this.chaos},scenarios,
      stations:this.stations.map(s=>({deviceId:s.deviceId,online:s.online,wifi:s.wifi,authenticated:s.authenticated,bootId:s.bootId.toString(16).toUpperCase().padStart(8,'0'),oracle:{...s.oracle}})),
      physics:this.physics.snapshot(),events:this.events});
  }
  async advance(ms) {
    assert(integer(ms,0,600000),'invalid advance');
    const end=this.elapsed+ms;
    while(this.elapsed<end) {
      const before=this.elapsed, beforeMinute=Math.floor(this.nowMs/60000);
      const next=Math.min(end,...[2000,3000,10000].map(k=>before+k-before%k),before+(60000-this.nowMs%60000));
      const dt=next-before;this.elapsed=next;this.nowMs+=dt;
      const actuators=Object.fromEntries(this.stations.map(s=>[s.deviceId,s.oracle]));
      const samples=this.physics.step(dt/1000,actuators);
      for(const [i,id] of IDS.entries()) {
        if(next%2000===0)await this.native(i,'sample',samples[id]);
        else await this.native(i,'tick');
        if(next%10000===0&&this.stations[i].online)await this.native(i,'keepalive');
        await this.drain();
      }
      if(this.brokerUp && next%3000===0){this.inject('inject_watchdog_tick');await this.drain();}
      if(this.brokerUp && Math.floor(this.nowMs/60000)!==beforeMinute){this.inject('inject_scheduler_1m');await this.drain();}
    }
  }

  async wifi(i, enabled) {
    assert(typeof enabled==='boolean','invalid online value');
    const s=this.stations[i];if(s.wifi===enabled)return;
    s.wifi=enabled;
    if(!enabled && s.online){await this.native(i,'lwt');s.online=false;s.authenticated=false;await this.drain();}
    if(enabled && this.brokerUp)await this.online(i);
  }
  async broker(up) {
    if(this.brokerUp===up)return;
    this.brokerUp=up;
    for(const [peer,subs] of this.peers){subs.clear();peer({type:up?'connect':'close',nowMs:this.nowMs});}
    this.held=[];
    if(up)this.birth();
    for(let i=0;i<3;i++) {
      const s=this.stations[i];
      if(!up && s.online){await this.native(i,'lwt');s.online=false;s.authenticated=false;}
      else if(up && s.wifi)await this.online(i);
    }
    await this.drain();
  }
  scenario(key) {
    if(integer(key,1,10))key=scenarios[key-1];
    assert(scenarios.includes(key),'unknown scenario');
    const id=IDS[0], p=this.physics;
    if(['small-fire','smoke-only','hot-fire','cross-zone'].includes(key)){
      const config={'small-fire':[5,15],'smoke-only':[0,500],'hot-fire':[65,510],'cross-zone':[85,950]}[key];
      if(key==='cross-zone')for(const [i,deviceId] of IDS.entries())p.addPerson({deviceId,x:-6+i*6,z:0});
      return p.addFire({deviceId:id,x:-6,z:-2.8,heat:config[0],smoke:config[1]});
    }
    if(key==='extinguish'){for(const fire of p.snapshot().fires)p.deleteFire(fire.id);return;}
    if(key==='mq2-fault'||key==='dht-fault')return p.setWireCut(id,key==='mq2-fault'?'mq2':'dht',true);
    if(key==='wifi-gap')return this.wifi(0,!this.stations[0].wifi);
    const local=new Date(this.nowMs + 7*3600000).toISOString().slice(0,10);
    return this.clock(local+'T'+(key==='night'?'22:00':'06:00')+':00+07:00');
  }
  async clock(iso) {
    assert(typeof iso==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(iso),'invalid zoned clock');
    const n=Date.parse(iso);assert(Number.isFinite(n)&&n>=0,'invalid clock');this.nowMs=n;
    if(this.brokerUp){this.inject('inject_scheduler_1m');await this.drain();}
  }
  control(msg) {
    return this.serial(async()=>{
      assert(object(msg),'invalid control');
      const {op,deviceId,objectId}=msg;const i=IDS.indexOf(deviceId);
      const arg=Object.fromEntries(['roomId','deviceId','x','z','heat','smoke','name','speed'].filter(k=>Object.hasOwn(msg,k)).map(k=>[k,msg[k]]));
      if(objectId!==undefined){assert(typeof objectId==='string'&&/^[\w.-]{1,80}$/.test(objectId)&&!this.sensitive(objectId),'invalid object id');arg.id=objectId;}
      if(op==='getSnapshot'||op==='snapshot')return this.snapshot();
      if(op==='advance')await this.advance(msg.ms);
      else if(op==='setClockIso')await this.clock(msg.iso);
      else if(op==='setPaused'){assert(typeof msg.paused==='boolean','invalid paused value');this.paused=msg.paused;}
      else if(op==='setSpeed'){assert([1,2,5].includes(msg.speed),'invalid speed');this.speed=msg.speed;}
      else if(op==='setChaos'){
        for(const k of ['holdWebAck','dropWebEvac']) if(Object.hasOwn(msg,k)){assert(typeof msg[k]==='boolean','invalid flag');this.chaos[k]=msg[k];}
        if(!this.chaos.holdWebAck){for(const [peer,p] of this.held) if(this.peers.has(peer))peer(p);this.held=[];}
      } else if(op==='brokerClose'||op==='brokerReconnect')await this.broker(op==='brokerReconnect');
      else if(op==='runScenario')await this.scenario(msg.scenario);
      else if(op==='setPersonRecoveryMode')this.physics.setPersonRecoveryMode(msg.mode);
      else if(['addFire','addPerson'].includes(op))this.physics[op](arg);
      else if(['moveFire','updateFire','deleteFire','movePerson','updatePerson','deletePerson'].includes(op))this.physics[op](objectId,arg);
      else if(['setBaseEnv','setWireCut','pressButton','setWifiOnline','rebootStation'].includes(op)){
        assert(i!==-1,'unknown station');
        if(op==='setBaseEnv')this.physics.setBaseEnv(deviceId,Object.fromEntries(['ppm','temp','hum'].filter(k=>Object.hasOwn(msg,k)).map(k=>[k,msg[k]])));
        if(op==='setWireCut')this.physics.setWireCut(deviceId,msg.sensor,msg.cut);
        if(op==='setWifiOnline')await this.wifi(i,msg.online);
        if(op==='rebootStation'){if(this.stations[i].online){await this.native(i,'lwt');await this.drain();}await this.boot(i);}
        if(op==='pressButton'){
          const pressMs=msg.pressMs??80;assert(integer(pressMs,0,10000),'invalid button duration');
          const before=this.stations[i].ms,old=Math.max(before,this.elapsed-this.stations[i].born);
          await this.native(i,'button',{pressMs});await this.drain();
          await this.advance(Math.max(0,this.stations[i].ms-old));
        }
      } else throw new Error('unknown control');
      this.emit('change');return this.snapshot();
    });
  }
  addPeer(peer) {this.peers.set(peer,new Map());peer({type:this.brokerUp?'connect':'close',nowMs:this.nowMs});}
  removePeer(peer){this.peers.delete(peer);this.held=this.held.filter(([f])=>f!==peer);}
  mqtt(peer,msg) {
    return this.serial(async()=>{
      assert(this.peers.has(peer)&&this.brokerUp&&object(msg),'MQTT offline');
      const {op,topic,wire,id}=msg;
      if(op==='subscribe'){
        const subs=this.peers.get(peer);assert(ROUTES.has(topic)&&[0,1].includes(msg.qos),'subscription not allowed');
        const fresh=!subs.has(topic);subs.set(topic,msg.qos);
        peer({type:'suback',id,topic,qos:msg.qos,nowMs:this.nowMs});
        const retained=this.retained.get(topic);
        if(retained){const visible=this.publicPacket(retained);if(visible)this.sendWeb(peer,{...visible,qos:Math.min(msg.qos,visible.qos),retain:true});}
        if(fresh && subs.size===34) {
          for(let i=0;i<3;i++)if(this.stations[i].online)await this.native(i,'keepalive');
          await this.drain();
        }
        return;
      }
      assert(op==='publish'&&ROUTES.has(topic)&&/\/cmd\/(?:fan|buzzer|scheduler)$/.test(topic)&&web.validWire(topic,wire)&&
        msg.qos===1&&msg.retain===false&&!this.sensitive(wire),'command not allowed');
      const d=JSON.parse(wire);
      assert(object(d)&&d.schema_ver===2&&d.source_mode==='manual'&&IDS.includes(d.device_id)&&
        typeof d.cmd_id==='string'&&/^[!-~]{1,48}$/.test(d.cmd_id)&&!this.sensitive(d.cmd_id),'invalid Web command');
      const kind=topic.split('/').at(-1),field=kind==='scheduler'?'mode':'action';
      const valid=web.buildManualCommand({deviceId:d.device_id,kind,action:d[field],topology:topic.startsWith(L+'/v2/')?
        {building:'HUIT_A',floor:'F03',room:'P30'+(2+IDS.indexOf(d.device_id))}:undefined});
      assert(valid && valid.topic===topic && Object.keys(d).sort().join()===Object.keys(valid.payload).sort().join(),'manual contract mismatch');
      this.pub('web',{topic,wire,qos:1,retain:false});await this.drain();peer({type:'puback',id,nowMs:this.nowMs});this.emit('change');
    });
  }
  async close() {
    this.closed=true;await this.chain;
    await Promise.allSettled(this.boards.filter(Boolean).map(b=>b.close()));this.peers.clear();this.removeAllListeners();
  }
}
module.exports={Runtime,buildFirmware,scenarios};
