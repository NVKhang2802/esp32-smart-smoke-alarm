import { useState } from 'react';
import type { SimSnapshot } from '../types/sim';
import { buildWireToggle } from '../scene/interaction';
import {
  DEMO_SCENARIOS, availableScenarios, buildBaseEnvPreset, buildBrokerToggle, buildChaosToggle,
  buildCleanupCommands, buildClockIsoHcm, buildReboot, buildWifiToggle, filterPublicEvents,
  type DemoCommand, type KindFilter, type StationFilter,
} from '../demo/demoControls';

type Controls = {
  snapshot: SimSnapshot | null;
  disabled: boolean;
  run: (commands: readonly DemoCommand[], label: string) => void;
};

export function ScadaSplitPane({ equal, onRatio, onClose }: {
  equal: boolean; onRatio: () => void; onClose: () => void;
}) {
  return <section className="scada-pane" aria-label="Web SCADA thật">
    <div className="scada-head">
      <div><span className="eyebrow">TẦNG 04 / WEB SCADA</span>
        <h2>Bảng điều khiển trực tiếp</h2><small>Web SCADA thật · /web/index.html qua /ws/mqtt</small></div>
      <div className="pane-actions">
        <button onClick={onRatio} aria-label={'Đổi tỷ lệ chia sang '+(equal?'60 / 40':'50 / 50')}>Tỷ lệ {equal?'50 / 50':'60 / 40'}</button>
        <a href="/scada-bridge.html" target="_blank" rel="noopener noreferrer">Mở tab mới ↗</a>
        <button onClick={onClose} aria-label="Đóng Split-Screen SCADA">Đóng</button>
      </div>
    </div>
    <iframe src="/scada-bridge.html" title="Web SCADA thật (MQTT direct)" />
  </section>;
}

const groupTitles = { fire: 'Lửa · Rule 1 / 2 / 5', fault: 'Sự cố dây', infra: 'Hạ tầng', schedule: 'Lịch' } as const;

export function ScenarioDeckPanel({ snapshot, disabled, run }: Controls) {
  const available = new Set(availableScenarios(snapshot).map(s => s.key));
  return <div className="demo-body">
    <header className="demo-intro">
      <div><h3>Chọn một tình huống</h3>
        <p>Mỗi kịch bản phát hành động trực tiếp vào thế giới hiện hành (không reset chốt báo động firmware).</p></div>
      <button className="cleanup-btn" disabled={disabled || !snapshot || !available.has('extinguish')}
        onClick={() => snapshot && run(buildCleanupCommands(snapshot), 'dọn hiện trường')}>Dọn hiện trường</button>
    </header>
    <div className="scenario-groups">
      {(Object.keys(groupTitles) as (keyof typeof groupTitles)[]).map(group =>
        <section key={group} className={'scenario-group group-'+group}><h4>{groupTitles[group]}</h4>
          <div className="preset-list">{DEMO_SCENARIOS.map((preset, index) => preset.group === group &&
            <button key={preset.key} data-scenario={preset.key} disabled={disabled || !available.has(preset.key)}
              onClick={() => run([{ op: 'runScenario', payload: { scenario: preset.key } }], preset.title)}>
              <span className="preset-number">{String(index+1).padStart(2,'0')}</span>
              <span><strong>{preset.title}</strong><small>{preset.summary}</small></span>
            </button>)}</div>
        </section>)}
    </div>
  </div>;
}

const wireSensors = [['mq2','MQ-2'],['dht','DHT22']] as const;
const chaosSwitches = [
  ['dropWebEvac','Rơi gói EVAC tới Web','Kiểm tra Web giữ trạng thái sơ tán khi thiếu gói EVAC.'],
  ['holdWebAck','Giữ ACK tới Web','Trì hoãn ACK cho Web; tắt để host chuyển tiếp các ACK đang giữ.'],
] as const;
const clocks = [['06:00','06:00 DAY'],['22:00','22:00 NIGHT']] as const;

export function InfraChaosPanel({ snapshot: s, disabled, run }: Controls) {
  const [device, setDevice] = useState('ESP32_SMOKE_N09_A01');
  const [draftTime, setDraftTime] = useState('12:00');
  const [clockError, setClockError] = useState('');
  const station = s?.stations.find(x => x.deviceId === device);
  const room = s?.physics.rooms.find(x => x.deviceId === device);
  const targetDisabled = disabled || !station || !room;
  const dateHcm = s ? new Date(s.nowMs + 7*3600000).toISOString().slice(0,10) : '';
  const send = (command: DemoCommand, label: string) => run([command],label);
  function jump(value: string) {
    const iso = buildClockIsoHcm(dateHcm,value);
    if (!iso) { setClockError('Nhập giờ và phút hợp lệ cho ngày mô phỏng.'); return; }
    setClockError('');
    send({ op:'setClockIso', payload:{ iso } },'đặt đồng hồ '+value+' UTC+07');
  }
  return <div className="demo-body infra-grid">
    <section className="infra-card">
      <h3>Trạm mô phỏng</h3>
      <label className="field-label">Phòng / ESP32
        <select value={station ? device : ''} disabled={!s} onChange={e => setDevice(e.currentTarget.value)}>
          {!station && <option value="">Chờ trạm</option>}
          {s?.stations.map(x => <option key={x.deviceId} value={x.deviceId}>
            {s.physics.rooms.find(r=>r.deviceId===x.deviceId)?.roomId} / {x.deviceId.split('_').at(-1)}
          </option>)}
        </select>
      </label>
      <p className="boot-id">bootId (hex): <code>{station?.bootId ?? 'N/A'}</code></p>
      <fieldset disabled={targetDisabled}><legend>Kết nối và cảm biến</legend>
        <button aria-pressed={station?.wifi} onClick={() => station && send(buildWifiToggle(device,station.wifi),'đổi Wi-Fi '+device)}>
          Wi-Fi: {station ? station.wifi?'ON':'OFF' : 'N/A'}</button>
        <button onClick={() => send(buildReboot(device),'reboot '+device)}>Reboot ESP32</button>
        <button onClick={() => send(buildBaseEnvPreset(device,'zero'),'nền 0/0/0')}>Nền 0/0/0 (True Zero)</button>
        <button onClick={() => send(buildBaseEnvPreset(device,'normal'),'nền 0/25/50')}>Nền chuẩn (0/25/50)</button>
        {wireSensors.map(([sensor,name]) => <button key={sensor}
          onClick={() => room && send(buildWireToggle(device,sensor,room.wires[sensor]),'đổi dây '+name)}>
          {room ? room.wires[sensor]?'Nối':'Cắt' : 'Dây'} {name}</button>)}
        <button onClick={() => send({op:'pressButton',payload:{deviceId:device}},'bấm nút hộp '+device)}>
          Bấm nút hộp (LOCAL_SILENCE_60S)</button>
      </fieldset>
    </section>
    <section className="infra-card"><h3>Broker và đường tới Web</h3>
      <p>Chỉ thay đổi mạng ảo trong phiên demo.</p>
      <button disabled={disabled || !s} onClick={() => s && send(buildBrokerToggle(s.brokerOnline),'đổi kết nối broker')}>
        {s ? s.brokerOnline?'Ngắt broker ảo':'Nối broker ảo' : 'Broker ảo: N/A'}</button>
      {chaosSwitches.map(([key,label,help]) => <div className="chaos-row" key={key}>
        <button disabled={disabled || !s} aria-pressed={s?.chaos[key]}
          onClick={() => s && send(buildChaosToggle(key,s.chaos[key]),label)}>
          {label}: {s ? s.chaos[key]?'BẬT':'TẮT' : 'N/A'}</button><small>{help}</small></div>)}
    </section>
    <section className="infra-card"><h3>Đồng hồ mô phỏng</h3><p>Áp dụng cho ngày {dateHcm || '—'} theo UTC+07. Không đặt lại uptime của ESP32.</p>
      <label className="field-label">Giờ : phút
        <input type="time" step="60" value={draftTime} onChange={e => {setDraftTime(e.currentTarget.value); setClockError('');}}/>
      </label>
      <div className="clock-buttons"><button disabled={disabled || !s || !draftTime} onClick={() => jump(draftTime)}>Áp dụng giờ UTC+07</button>
        {clocks.map(([v,label]) => <button key={v} disabled={disabled || !s} onClick={() => jump(v)}>{label}</button>)}</div>
      {clockError && <p role="alert">{clockError}</p>}
    </section>
  </div>;
}

const kinds: readonly [KindFilter,string][] = [
  ['ALL','Tất cả'],['cmd','Lệnh'],['status','Trạng thái'],['event','Sự kiện'],['history','Lịch sử'],
  ['telemetry','Đo lường'],['presence','Hiện diện'],
];
const stations: readonly StationFilter[] = ['ALL','A01','A02','A03'];
const timeFmt = new Intl.DateTimeFormat('vi-VN',{timeZone:'Asia/Ho_Chi_Minh',hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});
export function WireMonitorPanel({ snapshot }: { snapshot: SimSnapshot | null }) {
  const [station,setStation] = useState<StationFilter>('ALL');
  const [kind,setKind] = useState<KindFilter>('ALL');
  const rows = filterPublicEvents(snapshot?.events ?? [],station,kind);
  const copies = new Map<string,number>();
  return <section className="demo-body wire-monitor"><header className="demo-intro"><div>
    <h3>Luồng gói công khai</h3>
    <p>Tối đa 30 dòng mới nhất theo bộ lọc. Đây là gói host đã quan sát, không chứng minh Web đã nhận hoặc firmware đã thực thi.</p>
  </div><div className="wire-filters">
    <label>Trạm <select value={station} onChange={e => setStation(e.currentTarget.value as StationFilter)}>
      {stations.map(x => <option key={x} value={x}>{x==='ALL'?'Tất cả':x}</option>)}</select></label>
    <label>Loại tuyến <select value={kind} onChange={e => setKind(e.currentTarget.value as KindFilter)}>
      {kinds.map(([k,title]) => <option key={k} value={k}>{title}</option>)}</select></label>
  </div></header>
  {rows.length ? <ol className="wire-list" aria-label="Gói mới nhất trước">{rows.map(e => {
    const identity = [e.nowMs,e.from,e.topic,e.qos,e.retain,e.wire].join('\u001f');
    const copy = copies.get(identity) ?? 0; copies.set(identity,copy+1);
    return <li key={identity+'\u001e'+copy}><details><summary>
      <time>{timeFmt.format(e.nowMs)} +07</time><b>{e.from}</b><code>{e.topic}</code>
      <small>QoS {e.qos} · retain {e.retain?'1':'0'}</small></summary>
      <pre>{e.wire}</pre>
    </details></li>;
  })}</ol> : <p className="wire-empty">{snapshot?'Chưa có gói phù hợp với bộ lọc.':'Đang chờ snapshot từ host.'}</p>}
  </section>;
}
