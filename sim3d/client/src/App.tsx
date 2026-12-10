import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Scene3D } from './scene/Scene3D';
import { createSimClient } from './net/simClient';
import { dayPeriod, formatReading, type SimPhysicsRoom, type SimStation } from './types/sim';

const client=createSimClient();
const dateFmt = new Intl.DateTimeFormat('vi-VN',{day:'2-digit',month:'2-digit',year:'numeric',timeZone:'Asia/Ho_Chi_Minh'});
const timeFmt = new Intl.DateTimeFormat('vi-VN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,timeZone:'Asia/Ho_Chi_Minh'});
const icons = {
  cube:'M12 2 21 7v10l-9 5-9-5V7l9-5Zm-9 5 9 5 9-5m-9 5v10',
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
export default function App() {
  const {snapshot:s,connected,error}=useSyncExternalStore(client.subscribe,client.getState);
  const [expanded,setExpanded]=useState('ESP32_SMOKE_N09_A01');
  const [notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const inFlight=useRef(false);
  useEffect(()=>{ client.start(); return ()=>client.stop(); },[]);
  const ready=connected && s!==null;
  const issue=useCallback(async(op:string,payload:Record<string,unknown>,label:string)=>{
    if(inFlight.current || !client.getState().snapshot) return;
    inFlight.current=true;setBusy(true);setNotice('Đang gửi: '+label);
    try { await client.sendCommand(op,payload);setNotice('Host đã nhận: '+label); }
    catch(e) {setNotice(e instanceof Error?e.message:'Không thể gửi lệnh.');}
    finally {inFlight.current=false;setBusy(false);}
  },[]);
  const press=useCallback((id:string)=>{void issue('pressButton',{deviceId:id},'nút hộp '+id.split('_').at(-1));},[issue]);
  const a01='ESP32_SMOKE_N09_A01';
  const first=s?.physics.rooms.find(r=>r.deviceId===a01);
  const actions: [Glyph,string,string,Record<string,unknown>][] = [
    ['fire','Thả lửa nhỏ','addFire',{roomId:'P302'}],
    ['drop','Dập toàn bộ lửa','runScenario',{scenario:'extinguish'}],
    ['person','Thêm người','addPerson',{roomId:'P302'}],
    ['wire',first ? (first.wires.mq2?'Nối dây MQ-2':'Cắt dây MQ-2') : 'Dây MQ-2','setWireCut',{deviceId:a01,sensor:'mq2',cut:!first?.wires.mq2}],
    ['press','Bấm nút hộp A01','pressButton',{deviceId:a01}],
    ['pulse','Preset cross-zone','runScenario',{scenario:'cross-zone'}],
  ];
  return <div className="shell">
    <header className="top">
      <div className="brand"><span className="mark"><Icon name="layers"/></span><div><div className="eyebrow">HUIT <span>/</span> PHÒNG THÍ NGHIỆM IoT</div>
        <h1>ESP32 Smart Smoke Alarm <em>·</em> <span>3D Digital Twin</span></h1></div></div>
      <a className="link" href="/scada-bridge.html" target="_blank" rel="noopener noreferrer"><Icon name="panel"/>Web SCADA<Icon name="external"/></a>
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
      <div className="workspace">
        <section className="view"><div className="section-head"><div><div className="eyebrow">TẦNG 03 <span>/</span> DIGITAL TWIN</div><h2>Không gian mô phỏng</h2></div><span className="mode"><Icon name="cube"/> 3D</span></div>
          <div className="canvas-box"><Scene3D snapshot={s} connected={ready} onPressButton={press}/>
            <span className="view-tag"><i/> ZONE F03</span>
            <div className="view-hint"><Icon name="orbit"/> Kéo để xoay <b>·</b> Cuộn để thu phóng</div>
          </div>
          <div className="view-foot"><span><Icon name="axes"/> Hệ tọa độ · mét</span><div><b>{s?s.physics.rooms.length:'—'}</b> phòng <i/> <b>{s?s.physics.fires.length:'—'}</b> nguồn lửa <i/> <b>{s?s.physics.people.length:'—'}</b> người</div></div>
        </section>
        <aside className="inspector"><div className="section-head"><div><div className="eyebrow">TELEMETRY <span>/</span> ORACLE</div><h2>Trạng thái trạm</h2></div><Icon name="pulse"/></div>
          <div className="cards">{s?.stations.map(st=><StationCard key={st.deviceId} station={st} room={s.physics.rooms.find(r=>r.deviceId===st.deviceId)} expanded={expanded===st.deviceId} onToggle={()=>setExpanded(expanded===st.deviceId?'':st.deviceId)}/> )}
            {!s && <div className="empty">Chưa có snapshot. Chờ host mô phỏng trên máy này.</div>}</div>
        </aside>
      </div>
      <section className="quick"><div className="quick-text"><div className="eyebrow">SIM CONTROL</div><h2>Thử nhanh</h2><small>Thao tác trên mô phỏng cục bộ.</small></div>
        <div className="commands">{actions.map(([icon,label,op,payload])=><button key={op+label} disabled={!ready||busy||(op==='setWireCut'&&!first)} onClick={()=>void issue(op,payload,label)}><Icon name={icon}/>{label}</button>)}
          {(['night','day'] as const).map((scenario,i)=><button key={scenario} disabled={!ready||busy} onClick={()=>void issue('runScenario',{scenario},i?'06:00':'22:00')}><Icon name="clock"/>{i?'Nhảy 06:00':'Nhảy 22:00'}</button>)}</div>
      </section>
      <footer><span role="status">{error??(notice||'Sẵn sàng khi nhận snapshot từ host.')}</span><span className="footer-code">F03 / SIMULATION HOST</span></footer>
    </main>
  </div>;
}
