import type { SimSnapshot } from '../types/sim.ts';

export interface DemoScenario {
  key: string;
  title: string;
  group: 'fire' | 'fault' | 'infra' | 'schedule';
  summary: string;
}

// Order matches the host; a known card is actionable only if this host offers it.
export const DEMO_SCENARIOS: readonly DemoScenario[] = [
  { key: 'small-fire', title: 'Lửa nhỏ', group: 'fire', summary: 'Thêm nguồn nhiệt và khói nhẹ ngay tại cảm biến P302.' },
  { key: 'smoke-only', title: 'Chỉ có khói', group: 'fire', summary: 'Thêm nguồn khói ở P302 mà không cấp thêm nhiệt.' },
  { key: 'hot-fire', title: 'Lửa nóng', group: 'fire', summary: 'Tăng nhiệt và khói ở P302 để quan sát phản ứng của trạm.' },
  { key: 'cross-zone', title: 'Cháy liên phòng', group: 'fire', summary: 'Thêm lửa ở P302 và một người tại mỗi phòng để theo dõi sơ tán.' },
  { key: 'extinguish', title: 'Dập các nguồn lửa', group: 'fire', summary: 'Bỏ mọi nguồn lửa; khói và chốt báo động vẫn diễn tiến theo hệ thống.' },
  { key: 'mq2-fault', title: 'Mất tín hiệu MQ-2', group: 'fault', summary: 'Ngắt dây cảm biến khói mô phỏng của trạm A01.' },
  { key: 'dht-fault', title: 'Mất tín hiệu DHT22', group: 'fault', summary: 'Ngắt dây cảm biến nhiệt độ và độ ẩm mô phỏng của A01.' },
  { key: 'wifi-gap', title: 'Đảo Wi-Fi A01', group: 'infra', summary: 'Ngắt hoặc nối lại Wi-Fi ảo của A01 theo trạng thái hiện tại.' },
  { key: 'night', title: '22:00 · Ban đêm', group: 'schedule', summary: 'Đặt giờ mô phỏng thành 22:00 UTC+07 trong cùng ngày.' },
  { key: 'day', title: '06:00 · Ban ngày', group: 'schedule', summary: 'Đặt giờ mô phỏng thành 06:00 UTC+07 trong cùng ngày.' },
];

export function availableScenarios(snapshot: Pick<SimSnapshot, 'scenarios'> | null) {
  return DEMO_SCENARIOS.filter(s => snapshot?.scenarios.includes(s.key));
}

export type DemoCommand = { op: string; payload: Record<string, unknown> };
type ChaosKey = keyof SimSnapshot['chaos'];

export const buildWifiToggle = (deviceId: string, currentlyOn: boolean) =>
  ({ op: 'setWifiOnline', payload: { deviceId, online: !currentlyOn } } as const);
export const buildReboot = (deviceId: string) =>
  ({ op: 'rebootStation', payload: { deviceId } } as const);
export const buildBaseEnvPreset = (deviceId: string, preset: 'zero' | 'normal') =>
  ({ op: 'setBaseEnv', payload: { deviceId, ppm: 0, temp: preset === 'zero' ? 0 : 25, hum: preset === 'zero' ? 0 : 50 } } as const);
export const buildChaosToggle = (key: ChaosKey, currentlyOn: boolean) =>
  ({ op: 'setChaos', payload: { [key]: !currentlyOn } } as const);
export const buildBrokerToggle = (currentlyOnline: boolean) =>
  ({ op: currentlyOnline ? 'brokerClose' : 'brokerReconnect', payload: {} } as const);

export function buildClockIsoHcm(dateStr: string, timeStr: string): string | null {
  if (!/^\d{4}-\d\d-\d\d$/.test(dateStr) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(timeStr)) return null;
  const civil = dateStr + 'T' + timeStr;
  const iso = civil + ':00+07:00';
  const ms = Date.parse(iso);
  // Match the host epoch and reject dates silently normalized by Date.parse (e.g. 31 April).
  return Number.isFinite(ms) && ms >= 0 && new Date(ms + 7 * 3600000).toISOString().slice(0, 16) === civil ? iso : null;
}

export function buildCleanupCommands(snapshot: SimSnapshot): DemoCommand[] {
  const commands: DemoCommand[] = [{ op: 'runScenario', payload: { scenario: 'extinguish' } }];
  for (const key of ['dropWebEvac', 'holdWebAck'] as const)
    if (snapshot.chaos[key]) commands.push(buildChaosToggle(key, true));
  if (!snapshot.brokerOnline) commands.push(buildBrokerToggle(false));
  for (const { deviceId, wifi } of snapshot.stations) if (!wifi) commands.push(buildWifiToggle(deviceId, false));
  for (const { deviceId, wires } of snapshot.physics.rooms) {
    for (const sensor of ['mq2', 'dht'] as const)
      if (wires[sensor]) commands.push({ op: 'setWireCut', payload: { deviceId, sensor, cut: false } });
  }
  for (const { deviceId, baseEnv: b } of snapshot.physics.rooms)
    if (b.ppm !== 0 || b.temp !== 25 || b.hum !== 50) commands.push(buildBaseEnvPreset(deviceId, 'normal'));
  return commands;
}

type Station = 'A01' | 'A02' | 'A03';
type Kind = 'cmd' | 'status' | 'event' | 'history' | 'telemetry' | 'presence';
export type StationFilter = 'ALL' | Station;
export type KindFilter = 'ALL' | Kind;
type WireEvent = SimSnapshot['events'][number];
export type WireRow = WireEvent & { station: Station | null; kind: Kind };

// Only the 34 public subscriber routes. The virtual host redacts credential values
// before producing its ring. This reader independently rejects non-public routes and
// private fields; it never formats a parsed JSON number back into the displayed wire.
const base = 'Nhom09/smoke';
const rooms = { A01: 'P302', A02: 'P303', A03: 'P304' } as const;
const kinds: Readonly<Record<string, Kind>> = {
  telemetry: 'telemetry', status: 'status', 'event/alarm': 'event', 'history/sync': 'history',
  keep_alive: 'presence', 'cmd/fan': 'cmd', 'cmd/buzzer': 'cmd', 'cmd/scheduler': 'cmd',
};
type Route = { kind: Kind; station: Station | null; sharedIdentity?: true };
const routes = new Map<string, Route>();
const stations = new Map<string, Station>();
for (const [suffix, kind] of Object.entries(kinds)) {
  routes.set(base + '/' + suffix, kind === 'history' ? { kind, station: null, sharedIdentity: true } : { kind, station: 'A01' });
}
for (const [s, room] of Object.entries(rooms)) {
  const station = s as Station;
  const id = 'ESP32_SMOKE_N09_' + station;
  stations.set(id, station);
  for (const [suffix, kind] of Object.entries(kinds))
    routes.set(base + '/v2/HUIT_A/F03/' + room + '/' + id + '/' + suffix, { kind, station });
}
routes.set(base + '/lwt', { kind: 'presence', station: null, sharedIdentity: true });
routes.set(base + '/middleware/status', { kind: 'status', station: null });

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const privateText = /secret[_-]?token|session[_-]?key|telegram[_-]?token|authorization|bearer\s|contextSchema|legacy(?:Order(?:Unknown|Native)|AlarmFloor|LiveCandidate)|sensorFault|alarmOnset|evacSafetyHold|scheduleLockedByLive/i;
function sharedStation(data: Record<string, unknown>): Station | null {
  const idOf = (v: unknown) => typeof v === 'string' ? stations.get(v) ?? null : null;
  const outer = idOf(data.device_id);
  if (!Array.isArray(data.records) || !data.records.length) return outer;
  // Named batches must have one consistent station. Keep anonymous/mixed history global.
  const ids = data.records.map(r => object(r) ? (r.device_id == null ? outer : idOf(r.device_id)) : null);
  return ids[0] !== null && ids.every(s => s === ids[0]) && (!outer || outer === ids[0]) ? ids[0] : null;
}

export function summarizeWireEvent(event: WireEvent): WireRow | null {
  const route = routes.get(event.topic);
  if (!route || !['firmware', 'nodered', 'web'].includes(event.from) ||
      (event.qos !== 0 && event.qos !== 1) || typeof event.retain !== 'boolean' ||
      !Number.isFinite(new Date(event.nowMs).getTime()) || typeof event.wire !== 'string') return null;
  const { from, topic, wire, qos, retain, nowMs } = event;
  // Scan JSON string tokens too when escaped; even duplicate object keys must not
  // leave private text in the original public detail line.
  if (privateText.test(wire)) return null;
  let data: unknown;
  try {
    if (wire.includes('\\')) {
      for (const [token] of wire.matchAll(/"(?:\\.|[^"\\])*"/g))
        if (privateText.test(JSON.parse(token) as string)) return null;
    }
    data = JSON.parse(wire);
  } catch { return null; }
  if (!object(data)) return null;
  const station = route.sharedIdentity ? sharedStation(data) : route.station;
  if (route.station && data.device_id != null &&
      (typeof data.device_id !== 'string' || stations.get(data.device_id) !== route.station)) return null;
  return { from, topic, wire, qos, retain, nowMs, kind: route.kind, station };
}

export function filterPublicEvents(events: readonly WireEvent[], stationFilter: StationFilter = 'ALL',
  kindFilter: KindFilter = 'ALL', limit = 30): WireRow[] {
  const rows: WireRow[] = [];
  const max = Number.isFinite(limit) ? Math.min(192, Math.max(0, Math.floor(limit))) : 0;
  // Arrival order, not wall time: an operator can jump the simulated clock backwards.
  for (let i = events.length - 1; i >= 0 && rows.length < max; i--) {
    const row = summarizeWireEvent(events[i]);
    if (row && (stationFilter === 'ALL' || row.station === stationFilter) &&
        (kindFilter === 'ALL' || row.kind === kindFilter)) rows.push(row);
  }
  return rows;
}
