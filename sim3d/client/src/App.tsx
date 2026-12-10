import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Scene3D } from './scene/Scene3D';
import { createSimClient } from './net/simClient';
import { isPanMode, buildMoveEntity, buildPlaceFire, buildPlacePerson, buildUpdateFire, buildWireToggle, reconcileSelection, type Selection, type ToolMode } from './scene/interaction';
import { computeCelestialState, hcmHourFloat, targetOrbitAngle } from './scene/celestial';
import { BuzzerAudioEngine, selectBuzzerTone } from './audio/buzzerAudio';
import { dayPeriod, formatReading, type SimFire, type SimPhysicsRoom, type SimStation } from './types/sim';

import { InfraChaosPanel, ScadaSplitPane, ScenarioDeckPanel, WireMonitorPanel } from './components/DemoPanels';
import type { DemoCommand } from './demo/demoControls';

const demoTabs = [
  {id:'scenarios', label:'10 Kịch bản Demo 1-Click'},
  {id:'infra', label:'Hạ tầng, Chaos & Đồng hồ'},
  {id:'wire', label:'Gói tin Wire Công khai'},
] as const;
type DemoTab = typeof demoTabs[number]['id'];

const client=createSimClient();
const dateFmt = new Intl.DateTimeFormat('vi-VN',{day:'2-digit',month:'2-digit',year:'numeric',timeZone:'Asia/Ho_Chi_Minh'});
const timeFmt = new Intl.DateTimeFormat('vi-VN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Ho_Chi_Minh'});
const icons = {
  cube:'M12 2 21 7v10l-9 5-9-5V7l9-5Zm-9 5 9 5 9-5m-9 5v10',
  hand:'M7 13V6a1.4 1.4 0 0 1 2.8 0v5-7a1.4 1.4 0 0 1 2.8 0v7-6a1.4 1.4 0 0 1 2.8 0v6-4a1.4 1.4 0 0 1 2.8 0v7c0 4-2 7-6 7-2 0-4-1-5-3l-4-5a1.5 1.5 0 0 1 2.1-2.1L7 13Z',
  sun:'M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
  moon:'M20.5 14.5A8.5 8.5 0 0 1 9.5 3.6 8.6 8.6 0 1 0 20.5 14.5Z',
  layers:'m3 8 9-5 9 5-9 5-9-5Zm0 5 9 5 9-5M3 17l9 5 9-5',
  panel:'M4 5h16v14H4zM14 5v14', plug:'M7 2v5m6-5v5M4 7h12v3a6 6 0 0 1-12 0V7Zm6 9v5',
  external:'M14 3h7v7m0-7L10 14m-1-9H4v15h15v-6',
  fire:'M13 2c1 5-4 6-2 10 2-1 3-3 3-5 4 3 6 7 5 10a7 7 0 0 1-14-1c0-5 5-8 8-14Z',
  drop:'M12 2c-2 4-7 9-7 13a7 7 0 0 0 14 0c0-4-5-9-7-13Z',
  person:'M15 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm-11 13v-2a8 6 0 0 1 16 0v2',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-6v6l4 2',
  wire:'M3 19l5-5m8-8 5-5M7 13l4 4m2-10 4 4M9 10l2-2m3 6 2-2',
  press:'M4 13v7h16v-7M8 13h8v3H8zM12 2v8m-3-3 3 3 3-3',
  pulse:'M2 12h5l3-7 4 14 3-7h5', chevron:'m6 9 6 6 6-6',
  axes:'M4 3v17h17M4 20 15 9', play:'m8 4 11 8-11 8V4Z',
  pause:'M8 5v14M16 5v14', orbit:'M20 8c4 3-1 7-7 10s-11 2-10-1 3-6 9-9 8-2 8 0ZM14 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z'
} as const;
type Glyph = keyof typeof icons;
function Icon({name}:{name:Glyph}) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]}/></svg>;
}
const statusColor: Record<string,string>={SAFE:'#10b981',WARNING:'#f59e0b',ALARM:'#ef4444',COOLDOWN:'#0ea5e9',FAULT:'#a78bfa',OFFLINE:'#94a3b8'};
function Pill({on,label}:{on:boolean|null;label:string}) {
  return <span className={'pill '+(on===true?'good':on===false?'bad':'quiet')}><b/>{label}</span>;
}
function Meter({name,value,unit}:{name:string;value:number|null;unit:string}) {
  return <div className="reading"><span>{name}</span><b>{formatReading(value)}{value!==null && <small>{unit}</small>}</b></div>;
}
function StationCard({station:s,room,expanded,onToggle}:{station:SimStation;room?:SimPhysicsRoom;expanded:boolean;onToggle:()=>void}) {
  const o=s.oracle;
  const short=s.deviceId.split('_').at(-1);
  const color=statusColor[o.state]??'#94a3b8';
  return <article className={'station '+(expanded?'expanded':'')}>
    <button className="station-title" onClick={onToggle} aria-expanded={expanded} aria-controls={'details-'+s.deviceId}>
      <i style={{background:color}}/>
      <span className="station-name"><strong>{room?.roomId??short}</strong><em>{room?.name??s.deviceId}</em></span>
      <span className="state" style={{color}}>{o.state}</span><Icon name="chevron"/>
    </button>
    <div className="readings"><Meter name="Khói" value={o.ppm} unit="ppm"/><Meter name="Nhiệt" value={o.temp} unit="°C"/><Meter name="Ẩm" value={o.hum} unit="%"/></div>
    <div id={'details-'+s.deviceId} hidden={!expanded} className="detail-wrap">
      <dl className="details">
        <div><dt>Trạm / Wi-Fi</dt><dd>{s.online?'ONLINE':'OFFLINE'} / {s.wifi?'ON':'OFF'}</dd></div>
        <div><dt>Quạt / Còi</dt><dd>{o.fan?'BẬT':'TẮT'} / {o.buzzer?'BẬT':'TẮT'}</dd></div>
        <div><dt>EVAC / Mute</dt><dd>{o.evac?'CÓ':'KHÔNG'} / {o.muted?'CÓ':'KHÔNG'}</dd></div>
        <div><dt>Ngưỡng báo / an toàn</dt><dd>{formatReading(o.alarm_th)} / {formatReading(o.safe_th)} ppm</dd></div>
        <div><dt>Bộ đệm lịch sử</dt><dd>{formatReading(o.historyCount)} bản ghi</dd></div>
      </dl>
    </div>
    <span className="station-id">{short} <span>·</span> {s.online?'ONLINE':'OFFLINE'}</span>
  </article>;
}
const tools: {mode:ToolMode; label:string; icon:Glyph; help:string}[] = [
  {mode:'select',label:'Chọn / Kéo',icon:'axes',help:'Chọn lửa hoặc người để xem thuộc tính. Kéo rồi thả để chuyển vị trí, kể cả sang phòng khác.'},
  {mode:'fire',label:'Thả Lửa',icon:'fire',help:'Nhấp vào điểm trên sàn để đặt lửa. Dùng Chọn / Kéo để chỉnh nhiệt và khói.'},
  {mode:'person',label:'Thả Người',icon:'person',help:'Nhấp vào sàn để đặt một người. Vị trí và trạng thái sơ tán do host quyết định.'},
  {mode:'cutter',label:'Kìm cắt dây',icon:'wire',help:'Nhấp dây MQ-2 hoặc DHT22 trên hộp ESP32 để cắt hoặc nối lại dây mô phỏng.'},
  {mode:'pan',label:'Di chuyển góc nhìn',icon:'hand',help:'Giữ Ctrl hoặc chọn Bàn tay để kéo di chuyển căn phòng tự do; cuộn để thu phóng.'},
];
type Command = {op:string; payload:Record<string,unknown>};
type Levels = Pick<SimFire,'heat'|'smoke'>;

function FireSliders({fire,onUpdate}:{fire:SimFire;onUpdate:(cmd:Command)=>Promise<void>}) {
  // Keep both levels in one draft. In-flight acknowledgements do not reset a newer edit.
  const [draft,setDraft]=useState<Levels|null>(null);
  const draftRef=useRef<Levels|null>(null), dirty=useRef(false), version=useRef(0);
  const timer=useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(()=>()=>{
    clearTimeout(timer.current); dirty.current=false; ++version.current;
  },[]);
  function flush() {
    clearTimeout(timer.current);
    if(!dirty.current || !draftRef.current) return;
    dirty.current=false;
    const rev=version.current, next=draftRef.current, current=client.getState();
    if(!current.connected || !current.snapshot?.physics.fires.some(f=>f.id===fire.id)) return;
    void onUpdate(buildUpdateFire(fire.id,next.heat,next.smoke)).finally(()=>{
      if(version.current===rev) {draftRef.current=null; setDraft(null);}
    });
  }
  function change(key:keyof Levels, value:number) {
    const source=draftRef.current ?? client.getState().snapshot?.physics.fires.find(x=>x.id===fire.id);
    if(!source || !Number.isFinite(value)) return;
    const next={heat:source.heat,smoke:source.smoke,[key]:value};
    draftRef.current=next; setDraft(next); dirty.current=true; ++version.current;
    clearTimeout(timer.current); timer.current=setTimeout(flush,80);
  }
  return <div className="fire-sliders">
    {(['heat','smoke'] as const).map((key,i)=><label key={key}>
      <span>{i?'Khói':'Nhiệt'} <output>{(draft??fire)[key]}</output></span>
      <input type="range" min="0" max={i?1200:150} value={(draft??fire)[key]}
        onChange={e=>change(key,e.currentTarget.valueAsNumber)} onPointerUp={flush} onKeyUp={flush} onBlur={flush}/>
    </label>)}
    <small>Đưa cả Nhiệt và Khói về 0 sẽ tự tắt và xóa ngọn lửa.</small>
  </div>;
}
function AudioControl() {
  const {snapshot,connected}=useSyncExternalStore(client.subscribe,client.getState);
  const tone=selectBuzzerTone(snapshot,connected);
  const audio=useRef<BuzzerAudioEngine|null>(null), intent=useRef(false), generation=useRef(0);
  const [enabled,setEnabled]=useState(false),[volume,setVolume]=useState(25),[err,setErr]=useState('');
  useEffect(()=>{
    const engine=new BuzzerAudioEngine(); audio.current=engine;
    const sync=()=>{const s=client.getState();engine.update(selectBuzzerTone(s.snapshot,s.connected));};
    const unsub=client.subscribe(sync); sync();
    const hide=()=>{++generation.current; intent.current=false; setEnabled(false); void engine.setEnabled(false);};
    window.addEventListener('pagehide',hide);
    return ()=>{++generation.current; intent.current=false; window.removeEventListener('pagehide',hide); unsub(); engine.dispose(); audio.current=null;};
  },[]);
  useEffect(()=>{audio.current?.setVolume(volume);},[volume]);
  async function toggle() {
    const engine=audio.current;
    if(!engine) return;
    const next=!intent.current, rev=++generation.current;
    intent.current=next; setErr(''); if(!next) setEnabled(false);
    try {
      await engine.setEnabled(next);
      if(rev!==generation.current) return;
      setEnabled(next);
      const s=client.getState(); engine.update(selectBuzzerTone(s.snapshot,s.connected));
    } catch {
      if(rev===generation.current) {intent.current=false; setEnabled(false); setErr('Trình duyệt không bật được âm thanh.');}
    }
  }
  return <div className="audio-control">
    <button onClick={()=>void toggle()} aria-pressed={enabled}>Còi trình duyệt: {enabled?'Bật':'Tắt'}</button>
    <span className="tone">{enabled&&volume>0&&tone.active?tone.hz+' Hz':'Im lặng'}</span>
    <label>Âm lượng <input type="range" min="0" max="100" value={volume}
      onChange={e=>setVolume(e.currentTarget.valueAsNumber)}/> <output>{volume}%</output></label>
    <small>{err||'Web Audio mô phỏng tần số LEDC, không phải âm từ thiết bị thật.'}</small>
  </div>;
}
export default function App() {
  const {snapshot:s,connected,error}=useSyncExternalStore(client.subscribe,client.getState);
  const [expanded,setExpanded]=useState('ESP32_SMOKE_N09_A01');
  const [notice,setNotice]=useState(''),[pending,setPending]=useState(0);
  const [tool,setTool]=useState<ToolMode>('select'),[selection,setSelection]=useState<Selection>(null);
  const [ctrlHeld,setCtrlHeld]=useState(false),[resetViewSignal,setResetViewSignal]=useState(0);
  const [celestialEnabled,setCelestialEnabled]=useState(true),[animateSky,setAnimateSky]=useState(true);
  const panActive=isPanMode(tool,ctrlHeld);
  const resetView=useCallback(()=>setResetViewSignal(v=>v+1),[]);
  const [personIdleRoam,setPersonIdleRoam]=useState(false);
  const [split,setSplit]=useState(false), [equalSplit,setEqualSplit]=useState(false);
  const [demoTab,setDemoTab]=useState<DemoTab>('scenarios');
  const splitToggle=useRef<HTMLButtonElement>(null);
  const demoLock=useRef(false);
  const requestNo=useRef(0);
  useEffect(()=>{
    // Clear obsolete IDs even if a disconnect and the next snapshot are batched by React.
    const reset=()=>{const v=client.getState(); setSelection(sel=>reconcileSelection(sel,v.connected?v.snapshot:null));};
    const unsub=client.subscribe(reset); client.start(); return ()=>{unsub();client.stop();};
  },[]);
  const ready=connected && s!==null, busy=pending>0;
  const sky=ready ? computeCelestialState(targetOrbitAngle(hcmHourFloat(s.nowMs))) : null;
  const selected=reconcileSelection(selection,ready?s:null);
  const fire=selected?.kind==='fire'?s?.physics.fires.find(f=>f.id===selected.id):undefined;
  const person=selected?.kind==='person'?s?.physics.people.find(p=>p.id===selected.id):undefined;
  const issue=useCallback(async(op:string,payload:Record<string,unknown>,label:string)=>{
    const current=client.getState();
    if(!current.connected || !current.snapshot) return;
    const seq=++requestNo.current;
    setPending(n=>n+1);setNotice('Đang gửi: '+label);
    try { await client.sendCommand(op,payload);if(seq===requestNo.current) setNotice('Host đã nhận: '+label); }
    catch(e) {if(seq===requestNo.current) setNotice(e instanceof Error?e.message:'Không thể gửi lệnh.');}
    finally {setPending(n=>n-1);}
  },[]);
  const send=useCallback((c:Command,label:string)=>issue(c.op,c.payload,label),[issue]);
  const press=useCallback((id:string)=>{void issue('pressButton',{deviceId:id},'nút hộp '+id.split('_').at(-1));},[issue]);
  const remove=useCallback(()=>{
    const sel=reconcileSelection(selection,client.getState().snapshot);
    if(sel) void issue(sel.kind==='fire'?'deleteFire':'deletePerson',{objectId:sel.id},'xóa '+sel.id);
  },[selection,issue]);
  useEffect(()=>{
    function key(e:KeyboardEvent) {
      if(e.key==='Control') {setCtrlHeld(true); return;}
      if(e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
        (e.target instanceof Element && e.target.closest('input,select,textarea,[contenteditable]:not([contenteditable=false])'))) return;
      if(/^[1-5]$/.test(e.key)) {e.preventDefault();setTool(tools[Number(e.key)-1].mode);}
      else if(e.key.toLowerCase()==='r') {e.preventDefault();resetView();}
      else if(e.key==='Escape') {e.preventDefault();setSelection(null);setTool('select');}
      else if((e.key==='Delete'||e.key==='Backspace')&&selection) {e.preventDefault();remove();}
    }
    const release=(e:KeyboardEvent)=>{if(e.key==='Control')setCtrlHeld(false);};
    const blur=()=>setCtrlHeld(false);
    window.addEventListener('keydown',key);window.addEventListener('keyup',release);window.addEventListener('blur',blur);
    return ()=>{window.removeEventListener('keydown',key);window.removeEventListener('keyup',release);window.removeEventListener('blur',blur);};
  },[remove,selection,resetView]);
  const runDemo=useCallback(async(commands:readonly DemoCommand[], label:string)=>{
    const live=client.getState();
    if(demoLock.current || !live.connected || !live.snapshot || !commands.length) return;
    demoLock.current=true;
    const seq=++requestNo.current;
    let completed=0;
    setPending(n=>n+1);
    try {
      for(const {op,payload} of commands) {
        if(seq===requestNo.current) setNotice('Đang gửi: '+label+' ('+(completed+1)+'/'+commands.length+')');
        // Only advance after this command's correlated result. Rejection/disconnect aborts the sequence.
        await client.sendCommand(op,payload);
        completed++;
      }
      if(seq===requestNo.current) setNotice('Host đã nhận: '+label+' ('+completed+'/'+commands.length+')');
    } catch(e) {
      if(seq===requestNo.current) setNotice('Đã dừng '+label+' ('+completed+'/'+commands.length+'). '+(e instanceof Error?e.message:'Không thể gửi lệnh.'));
    } finally {demoLock.current=false; setPending(n=>n-1);}
  },[]);
  const demoProps={snapshot:ready?s:null,disabled:!ready || busy,run:runDemo};
  return <div className="shell">
    <header className="top">
      <div className="brand"><span className="mark"><Icon name="layers"/></span><div><div className="eyebrow">HUIT <span>/</span> PHÒNG THÍ NGHIỆM IoT</div>
        <h1>ESP32 Smart Smoke Alarm <em>·</em> <span>3D Digital Twin</span></h1></div></div>
      <nav className="top-actions" aria-label="Chế độ hiển thị">
        <button ref={splitToggle} className="link" aria-pressed={split} onClick={()=>setSplit(v=>!v)}>
          <Icon name="panel"/>Split-Screen SCADA</button>
        <a className="link" href="/scada-bridge.html" target="_blank" rel="noopener noreferrer">Web SCADA<Icon name="external"/></a>
      </nav>
    </header>
    <main>
      <div className="toolbar">
        <div className="connections"><Pill on={connected} label={ready?'WS /ws/sim':connected?'WS · chờ snapshot':'WS · chưa kết nối'}/><Pill on={s?.brokerOnline??null} label={s?'Broker '+(s.brokerOnline?'online':'offline'):'Broker N/A'}/></div>
        <div className="timeline"><Icon name="clock"/><div><small>ĐỒNG HỒ MÔ PHỎNG · UTC+07</small><time>{s?timeFmt.format(s.nowMs):'--:--:--'} <span>{s?dateFmt.format(s.nowMs):'--/--/----'}</span></time></div>
          <b className="period">{s?dayPeriod(s.nowMs):'N/A'}</b></div>
        <div className="playback"><button disabled={!ready||busy} onClick={()=>s&&void issue('setPaused',{paused:!s.paused},s.paused?'tiếp tục':'tạm dừng')}><Icon name={s?.paused?'play':'pause'}/>{s?.paused?'Tiếp tục':'Tạm dừng'}</button>
          <div className="speeds">{([1,2,5] as const).map(v=><button key={v} aria-pressed={s?.speed===v} disabled={!ready||busy} onClick={()=>void issue('setSpeed',{speed:v},v+'×')}>{v}×</button>)}</div>
        </div>
      </div>
      <div className={'twin-layout'+(split?' is-split':'')+(equalSplit?' split-equal':'')}>
      <div className="workspace">
        <section className="view"><div className="section-head"><div><div className="eyebrow">TẦNG 03 <span>/</span> DIGITAL TWIN</div><h2>Không gian mô phỏng</h2></div><span className="mode"><Icon name="cube"/> 3D</span></div>
          <div className="tool-dock">
            <div className="tool-row" role="group" aria-label="Công cụ 3D">
              {tools.map((t,i)=><button key={t.mode} aria-pressed={t.mode===tool} aria-keyshortcuts={String(i+1)} onClick={()=>setTool(t.mode)}>
                <Icon name={t.icon}/>{t.label}<kbd>{i+1}</kbd></button>)}
            </div>
            <p>{tools.find(t=>t.mode===tool)?.help}</p>
            <div className="view-settings" role="group" aria-label="Góc nhìn và bầu trời">
              <button onClick={resetView} aria-keyshortcuts="R"><Icon name="axes"/>Về giữa <kbd>R</kbd></button>
              <button aria-pressed={celestialEnabled} onClick={()=>setCelestialEnabled(v=>!v)}>Trời &amp; Ánh sáng: {celestialEnabled?'Bật':'Tắt'}</button>
              <button aria-pressed={animateSky} onClick={()=>setAnimateSky(v=>!v)}>Quay lặn/mọc mượt: {animateSky?'Bật':'Tắt'}</button>
              <span className="sky-phase" title="Pha trời theo đồng hồ mô phỏng UTC+07">
                {sky&&<Icon name={sky.phaseLabel==='Ban đêm'?'moon':'sun'}/>} {sky?.phaseLabel??'Chờ giờ mô phỏng'}
              </span>
            </div>
          </div>
          <div className={'canvas-box'+(panActive?' pan-active':'')}><Scene3D snapshot={s} connected={ready} onPressButton={press}
            panActive={panActive} resetViewSignal={resetViewSignal} celestialEnabled={celestialEnabled} animateSky={animateSky}
            tool={tool} selection={selected} personIdleRoam={personIdleRoam} onSelect={setSelection}
            onPlaceFire={(x,z)=>void send(buildPlaceFire(x,z),'đặt lửa')}
            onPlacePerson={(x,z)=>void send(buildPlacePerson(x,z),'đặt người')}
            onCommitMove={(kind,id,x,z)=>void send(buildMoveEntity(kind,id,x,z),'chuyển '+id)}
            onToggleWire={(id,sensor,nextCut)=>{
              const room=client.getState().snapshot?.physics.rooms.find(r=>r.deviceId===id);
              if(room && room.wires[sensor]!==nextCut)
                void send(buildWireToggle(id,sensor,room.wires[sensor]),(nextCut?'cắt ':'nối ')+sensor);
            }}/>
            <span className="view-tag"><i/> ZONE F03</span>
            <div className="view-hint"><Icon name={panActive?'hand':'orbit'}/>
              {ctrlHeld?'Đang giữ Ctrl · Kéo bàn tay':panActive?'Kéo bàn tay để di chuyển':'Kéo nền để xoay · Giữ Ctrl để di chuyển'} <b>·</b> Cuộn để thu phóng</div>
          </div>
          <div className="view-foot"><span><Icon name="axes"/> Hệ tọa độ · mét</span><div><b>{s?s.physics.rooms.length:'—'}</b> phòng <i/> <b>{s?s.physics.fires.length:'—'}</b> nguồn lửa <i/> <b>{s?s.physics.people.length:'—'}</b> người</div></div>
          <div className="panel-controls">
            <div className="person-control"><label>Khi trạm an toàn
              <select aria-label="Chế độ hồi phục của nhân vật" disabled={!ready||busy} value={s?.physics.personRecoveryMode??''}
                onChange={e=>void issue('setPersonRecoveryMode',{mode:e.currentTarget.value},'chế độ hồi phục')}>
                {!s&&<option value="">Chờ host</option>}<option value="auto_return">Tự quay lại khi SAFE</option><option value="manual">Thủ công</option>
              </select></label>
              <button aria-pressed={personIdleRoam} onClick={()=>setPersonIdleRoam(v=>!v)}>Nhân vật: {personIdleRoam?'Đi lại nhẹ':'Đứng yên'}</button>
            </div>
            <AudioControl/>
          </div>
        </section>
        <aside className="inspector"><div className="section-head"><div><div className="eyebrow">TELEMETRY <span>/</span> ORACLE</div><h2>Trạng thái trạm</h2></div><Icon name="pulse"/></div>
          {selected&&(fire||person)&&<section className="object-inspector" aria-label="Thuộc tính vật thể">
            <div className="eyebrow">VẬT THỂ ĐANG CHỌN</div><h3>{fire?'Ngọn lửa':'Người'} · {selected.id}</h3>
            <p>{(fire??person)!.roomId} · x {(fire??person)!.x.toFixed(2)} m · z {(fire??person)!.z.toFixed(2)} m</p>
            {fire&&<FireSliders key={fire.id} fire={fire} onUpdate={cmd=>send(cmd,'chỉnh lửa '+fire.id)}/>}
            {person&&<p>Trạng thái từ host: <strong>{person.state}</strong></p>}
            <button className="remove-object" onClick={remove}>{fire?'Xóa ngọn lửa':'Xóa người'}</button>
          </section>}
          <div className="cards">{s?.stations.map(st=><StationCard key={st.deviceId} station={st} room={s.physics.rooms.find(r=>r.deviceId===st.deviceId)} expanded={expanded===st.deviceId} onToggle={()=>setExpanded(expanded===st.deviceId?'':st.deviceId)}/> )}
            {!s && <div className="empty">Chưa có snapshot. Chờ host mô phỏng trên máy này.</div>}</div>
        </aside>
      </div>
      {split && <ScadaSplitPane equal={equalSplit} onRatio={()=>setEqualSplit(v=>!v)}
        onClose={()=>{setSplit(false); splitToggle.current?.focus();}}/>}
      </div>
      <section className="demo-console" aria-label="Bàn điều khiển demo">
        <div className="demo-heading"><span className="eyebrow">BÀN ĐIỀU KHIỂN / DEMO NGOẠI TUYẾN</span>
          <h2>Điều phối mô phỏng</h2></div>
        <div className="demo-tabs" role="tablist" aria-label="Bảng điều phối">{demoTabs.map(({id,label},i)=>
          <button key={id} role="tab" id={'demo-tab-'+id} aria-controls={'demo-panel-'+id}
            aria-selected={demoTab===id} tabIndex={demoTab===id?0:-1} onClick={()=>setDemoTab(id)}
            onKeyDown={e=>{
              const next=e.key==='ArrowRight'?(i+1)%3:e.key==='ArrowLeft'?(i+2)%3:e.key==='Home'?0:e.key==='End'?2:-1;
              if(next<0) return;
              e.preventDefault(); const target=demoTabs[next].id; setDemoTab(target);
              document.getElementById('demo-tab-'+target)?.focus();
            }}>{label}{id==='wire' && <span className="wire-count">{s?.events.length??'—'}</span>}</button>)}</div>
        {demoTabs.map(({id})=><div role="tabpanel" id={'demo-panel-'+id} aria-labelledby={'demo-tab-'+id}
          hidden={demoTab!==id} key={id} tabIndex={0}>
          {demoTab===id && (id==='scenarios' ? <ScenarioDeckPanel {...demoProps}/> :
            id==='infra' ? <InfraChaosPanel {...demoProps}/> : <WireMonitorPanel snapshot={demoProps.snapshot}/>)}
        </div>)}
      </section>
      <footer><span role="status">{error??(notice||'Sẵn sàng khi nhận snapshot từ host.')}</span><span className="footer-code">F03 / SIMULATION HOST</span></footer>
    </main>
  </div>;
}
