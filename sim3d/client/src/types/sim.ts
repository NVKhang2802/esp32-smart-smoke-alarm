// Public projections of the simulation host. The view never calculates safety state.
export interface SimOracle {
  state: string; fan: boolean; buzzer: boolean; evac: boolean; manual: boolean;
  latched: boolean; muted: boolean; testing: boolean; hz: number; alarm_th: number;
  safe_th: number; ms: number; ppm: number | null; temp: number | null; hum: number | null;
  mqValid: boolean; dhtValid: boolean; historyCount: number; formatErrors: number;
}
export interface SimStation {
  deviceId: string; online: boolean; wifi: boolean; authenticated: boolean; bootId: string;
  oracle: SimOracle;
}
export interface SimPhysicsRoom {
  deviceId: string; roomId: string; name: string; x: number; z: number;
  sensorX: number; sensorZ: number; doorX: number; doorZ: number;
  baseEnv: {ppm: number; temp: number; hum: number}; wires: {mq2: boolean; dht: boolean};
  rawPpm: number; rawTemp: number; rawHum: number;
}
export interface SimFire { id: string; roomId: string; x: number; z: number; heat: number; smoke: number }
export interface SimPerson {
  id: string; roomId: string; x: number; z: number; name: string | null;
  state: 'present' | 'evacuating' | 'evacuated' | 'returning';
  homeX: number; homeZ: number; visible: boolean;
}
export interface SimSnapshot {
  nowMs: number; speed: 1 | 2 | 5; paused: boolean; brokerOnline: boolean;
  chaos: {dropWebEvac: boolean; holdWebAck: boolean}; scenarios: string[];
  stations: SimStation[];
  physics: {rooms: SimPhysicsRoom[]; fires: SimFire[]; people: SimPerson[]; personRecoveryMode: 'auto_return' | 'manual'};
  events: {from: string; topic: string; wire: string; qos: number; retain: boolean; nowMs: number}[];
}
export function formatReading(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'N/A';
}
// Civil clock label only. Applied thresholds are always taken from the station.
export function dayPeriod(ms: number): 'DAY' | 'NIGHT' {
  const hour = new Date(ms + 7 * 3600000).getUTCHours();
  return hour >= 6 && hour < 22 ? 'DAY' : 'NIGHT';
}
const obj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const number = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const nums = (x: Record<string,unknown>, keys: string[]) => keys.every(k => number(x[k]));
const bools = (x: Record<string,unknown>, keys: string[]) => keys.every(k => typeof x[k] === 'boolean');
const strings = (x: Record<string,unknown>, keys: string[]) => keys.every(k => typeof x[k] === 'string');
function oracle(x: unknown) {
  return obj(x) && typeof x.state === 'string' && bools(x,['fan','buzzer','evac','manual','latched','muted','testing','mqValid','dhtValid']) &&
    nums(x,['hz','alarm_th','safe_th','ms','historyCount','formatErrors']) &&
    ['ppm','temp','hum'].every(k => x[k] === null || number(x[k]));
}
export function isSimSnapshot(x: unknown): x is SimSnapshot {
  if (!obj(x) || !number(x.nowMs) || !Number.isFinite(new Date(x.nowMs).valueOf()) ||
      ![1,2,5].some(v => v === x.speed) || !bools(x,['paused','brokerOnline']) ||
      !obj(x.chaos) || !bools(x.chaos,['dropWebEvac','holdWebAck']) ||
      !Array.isArray(x.scenarios) || !x.scenarios.every(v => typeof v === 'string') ||
      !Array.isArray(x.stations) || !x.stations.every(s => obj(s) && strings(s,['deviceId','bootId']) &&
        bools(s,['online','wifi','authenticated']) && oracle(s.oracle)) ||
      !obj(x.physics) || !Array.isArray(x.events)) return false;
  const p=x.physics;
  return (p.personRecoveryMode === 'auto_return' || p.personRecoveryMode === 'manual') &&
    Array.isArray(p.rooms) && p.rooms.every(r => obj(r) && strings(r,['roomId','deviceId','name']) &&
      nums(r,['x','z','sensorX','sensorZ','doorX','doorZ','rawPpm','rawTemp','rawHum']) &&
      obj(r.baseEnv) && nums(r.baseEnv,['ppm','temp','hum']) && obj(r.wires) && bools(r.wires,['mq2','dht'])) &&
    Array.isArray(p.fires) && p.fires.every(f => obj(f) && strings(f,['id','roomId']) && nums(f,['x','z','heat','smoke'])) &&
    Array.isArray(p.people) && p.people.every(h => obj(h) && strings(h,['id','roomId']) && (h.name === null || typeof h.name === 'string') &&
      ['present','evacuating','evacuated','returning'].some(v => v === h.state) && nums(h,['x','z','homeX','homeZ']) && typeof h.visible === 'boolean') &&
    x.events.every(e => obj(e) && strings(e,['from','topic','wire']) && nums(e,['qos','nowMs']) && typeof e.retain === 'boolean');
}
