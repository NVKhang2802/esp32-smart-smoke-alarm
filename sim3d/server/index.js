'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Runtime,buildFirmware}=require('./runtime');
const {accept}=require('./ws_minimal');
const ROOT=path.resolve(__dirname,'../..'), WEB=path.join(ROOT,'web'), DIST=path.resolve(__dirname,'../client/dist');
const TYPES={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.glb':'model/gltf-binary','.ico':'image/x-icon'};
const DEMO='<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
  '<title>Digital Twin · mô phỏng ngoại tuyến</title><style>body{font:16px system-ui;margin:1rem;background:#102333;color:white}button{padding:.6rem;margin:.2rem}iframe{width:100%;min-height:70vh;border:0}pre{white-space:pre-wrap}</style>'+
  '<h1>Digital Twin · phòng thử ngoại tuyến</h1><p>Chỉ điều khiển mô phỏng trên máy này. Không nối tới thiết bị hoặc broker bên ngoài.</p>'+
  '<select id="station"><option value="1">P302</option><option value="2">P303</option><option value="3">P304</option></select>'+
  '<button data-act="fire">Thả lửa nhỏ</button><button data-act="cut">Ngắt MQ-2 mô phỏng</button><button data-act="join">Nối MQ-2</button>'+
  '<button data-act="button">Bấm nút mô phỏng</button><button data-act="night">22:00</button><button data-act="day">06:00</button><pre id="rooms">Đang kết nối…</pre>'+
  '<iframe title="Web SCADA" src="/scada-bridge.html"></iframe><script>'+
  'const ws=new WebSocket("ws://"+location.host+"/ws/sim");ws.onmessage=e=>{const s=JSON.parse(e.data).snapshot;if(s)document.getElementById("rooms").textContent=s.stations.map(x=>x.deviceId+": "+x.oracle.state+" · "+(x.oracle.ppm??"N/A")+" ppm").join("\\n");};'+
  'for(const b of document.querySelectorAll("button"))b.onclick=()=>{if(ws.readyState!==1)return;const deviceId="ESP32_SMOKE_N09_A0"+document.getElementById("station").value,k=b.dataset.act;const p=k==="fire"?{op:"addFire",deviceId}:k==="button"?{op:"pressButton",deviceId}:["cut","join"].includes(k)?{op:"setWireCut",deviceId,sensor:"mq2",cut:k==="cut"}:{op:"runScenario",scenario:k};ws.send(JSON.stringify(p));};'+
  '</script></html>';
function mime(file){return TYPES[path.extname(file)]||'application/octet-stream';}
function readStatic(base,relative) {
  if(!relative||relative.split('/').some(s=>!s||s==='.'||s==='..'||s.startsWith('.'))||relative.includes('\\')||relative.includes('\0'))return null;
  const requested=path.join(base,relative);
  try {const folder=fs.realpathSync(base), real=fs.realpathSync(requested);
    if(!real.startsWith(folder+path.sep)||!fs.statSync(real).isFile())return null;
    return {body:fs.readFileSync(real),mime:mime(real)};
  } catch{return null;}
}
function validateAddress(req,port) {
  const hosts=['127.0.0.1','[::1]','localhost'];
  return hosts.some(h=>req.headers.host===h+':'+port || (port===80 && req.headers.host===h));
}
function fairId(id,r) {
  return Number.isSafeInteger(id)||(typeof id==='string'&&/^[\w.-]{1,64}$/.test(id)&&!r.sensitive(id))?id:undefined;
}
async function createServer(opts={}) {
  const configured=opts.host??process.env.SIM3D_HOST??'127.0.0.1';
  if(!['127.0.0.1','::1','localhost'].includes(configured))throw new Error('SIM3D_HOST must be loopback');
  const host=configured==='localhost'?'127.0.0.1':configured;
  const port=Number(opts.port??process.env.SIM3D_PORT??4173);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('invalid SIM3D_PORT');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sim3d-host-'));
  let runtime,server,timer,closing=false,closePromise;
  const peers=new Set(),sims=new Set(),sockets=new Set();
  function close() {
    if(closePromise)return closePromise;
    closePromise=(async()=>{
      closing=true;clearInterval(timer);for(const p of peers)p.close();
      const stopped=server?.listening?new Promise(resolve=>server.close(resolve)):Promise.resolve();
      for(const s of sockets)s.destroy();
      try {if(runtime)await runtime.close();await stopped;} finally {fs.rmSync(dir,{recursive:true,force:true});}
    })();
    return closePromise;
  }
  try {
    const prefix=opts.binaryPrefix??await buildFirmware(dir,opts.signal);
    if(opts.signal?.aborted)throw new Error('startup cancelled');
    runtime=new Runtime(prefix,dir,opts);await runtime.start();
    if(opts.signal?.aborted)throw new Error('startup cancelled');
    server=http.createServer((req,res)=>{
      const send=(c,t,b)=>{res.writeHead(c,{'Content-Type':t});res.end(req.method==='HEAD'?undefined:b);};
      if(!validateAddress(req,server.address().port))return send(403,'text/plain','Loopback only');
      if(!['GET','HEAD'].includes(req.method))return send(405,'text/plain','Method not allowed');
      let pathname;try{pathname=decodeURIComponent(req.url.split('?')[0]);}catch{return send(400,'text/plain','Invalid path');}
      if(!pathname.startsWith('/')||pathname.includes('\\')||pathname.includes('\0')||pathname.split('/').some(s=>s==='..'||s==='.'))return send(404,'text/plain','Not found');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Cache-Control','no-store');
      const webResource=pathname.startsWith('/web/');
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src "+
        (webResource?"'none'":"'self' ws://"+req.headers.host)+"; img-src 'self' data:; font-src 'self'; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
      let file;
      if(webResource)file=readStatic(WEB,pathname.slice(5));
      else if(pathname==='/scada-bridge.html')file=readStatic(__dirname,'scada-bridge.html');
      else if(pathname==='/')file=readStatic(DIST,'index.html')||{body:DEMO,mime:TYPES['.html']};
      else file=readStatic(DIST,pathname.slice(1));
      if(file)send(200,file.mime,file.body);else send(404,'text/plain','Not found');
    });
    server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
    server.on('upgrade',(req,socket,head)=>{
      if(closing||peers.size>=64||!validateAddress(req,server.address().port)||
        (req.headers.origin!==undefined&&req.headers.origin!=='http://'+req.headers.host)||!['/ws/sim','/ws/mqtt'].includes(req.url)){
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;
      }
      const peer=accept(req,socket,head);if(!peer)return;
      peers.add(peer);const sim=req.url==='/ws/sim', send=p=>peer.send(p);
      if(sim){sims.add(peer);send({type:'snapshot',snapshot:runtime.snapshot()});}
      else runtime.addPeer(send);
      let pending=0,gone=false;
      peer.onEnd=()=>{gone=true;peers.delete(peer);sims.delete(peer);runtime.removePeer(send);};
      peer.onText=raw=>{
        if(gone)return;
        if(++pending>80){peer.close();return;}
        let msg;try{msg=JSON.parse(raw);}catch{pending--;send({type:'error',error:'invalid JSON'});return;}
        if(!msg||typeof msg!=='object'||Array.isArray(msg)){pending--;send({type:'error',error:'invalid message'});return;}
        const id=fairId(msg.id,runtime);if(msg.id!==undefined&&id===undefined){pending--;send({type:'error',error:'invalid request id'});return;}
        const work=sim?runtime.control(msg).then(snapshot=>send({type:'result',id,snapshot})):runtime.mqtt(send,msg);
        work.catch(()=>send({type:'error',id,error:'invalid or unavailable operation'})).finally(()=>pending--);
      };
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host,port},()=>{server.off('error',reject);resolve();});});
    runtime.on('change',()=>{
      if(sims.size){const msg={type:'snapshot',snapshot:runtime.snapshot()};for(const peer of sims)peer.send(msg);}
      for(const send of runtime.peers.keys())send({type:'clock',nowMs:runtime.nowMs});
    });
    let busy=false,last=Date.now();
    timer=setInterval(()=>{
      const now=Date.now(),dt=Math.max(0,Math.min(1000,now-last));last=now;
      if(!dt||closing||runtime.paused||busy)return;
      busy=true;runtime.control({op:'advance',ms:dt*runtime.speed}).catch(()=>{runtime.paused=true;}).finally(()=>{busy=false;});
    },250);
    const url='http://'+(host==='::1'?'[::1]':host)+':'+server.address().port;
    return {server,url,runtime,close};
  } catch(err){await close();throw err;}
}
module.exports={createServer,buildFirmware};
if(require.main===module){
  let instance,stopping=false;const controller=new AbortController();
  async function stop(){stopping=true;controller.abort();if(instance)await instance.close();}
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  createServer({signal:controller.signal}).then(async x=>{instance=x;if(stopping)await stop();else console.log('Digital Twin offline: '+x.url);},
    ()=>{if(stopping)return;console.error('Digital Twin chưa khởi động. Kiểm tra loopback, port, g++ và ArduinoJson.');process.exitCode=1;});
}
