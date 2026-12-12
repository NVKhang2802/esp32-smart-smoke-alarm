'use strict';

// Profiles are scene coordinates (metres), not a calibrated dispersion model.
// This layer produces sensor inputs, never firmware state or Node-RED decisions.
const ROOMS = Object.freeze([
  ['A01', 'P302', 'Lab IoT', -6],
  ['A02', 'P303', 'Kho Hóa Chất', 0],
  ['A03', 'P304', 'Khu Vực Bếp', 6],
].map(([shortId, roomId, name, x]) => Object.freeze({
  deviceId: 'ESP32_SMOKE_N09_' + shortId, roomId, name,
  x, z: 0, sensorX: x, sensorZ: -2.8, doorX: x, doorZ: 3,
})));
const byRoom = new Map(ROOMS.flatMap(r => [[r.roomId, r], [r.deviceId, r]]));
function room(ref) {
  const r = byRoom.get(ref);
  if (!r) throw new RangeError('unknown room or station');
  return r;
}
function number(x) {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError('finite number required');
  return x;
}
function between(x, low, high) {
  if (number(x) < low || x > high) throw new RangeError('environment value out of range');
  return x;
}
function object(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new TypeError('object required');
  return x;
}
function nearest(x) { return ROOMS[x < -3 ? 0 : x < 3 ? 1 : 2]; }
function position(arg, current) {
  const explicit = arg.roomId ?? arg.deviceId;
  const reference = explicit != null ? room(explicit) : (current ? room(current.roomId) : ROOMS[0]);
  const relocate = !current || (explicit != null && current.roomId !== reference.roomId);
  const x = number(arg.x ?? (relocate ? reference.x : current.x));
  const z = number(arg.z ?? (relocate ? reference.z : current.z));
  return { x, z, roomId: nearest(x).roomId };
}
function attenuation(distance) { return Math.max(0.6, 1 - 0.015 * distance); }
function towards(value, target, dt, tau) {
  return target + (value - target) * Math.exp(-dt / tau);
}
function walk(person, x, z, step) {
  const dx = x - person.x, dz = z - person.z, dist = Math.hypot(dx, dz);
  if (dist <= step) { person.x = x; person.z = z; return true; }
  person.x += dx / dist * step; person.z += dz / dist * step;
  return false;
}
function getStation(actuators, r) {
  return actuators instanceof Map ? actuators.get(r.deviceId) :
    Array.isArray(actuators) ? actuators.find(a => a.deviceId === r.deviceId || a.roomId === r.roomId) :
    actuators?.[r.deviceId] ?? actuators?.[r.roomId];
}

class Physics {
  constructor() {
    this.fires = new Map(); this.people = new Map();
    this.next = { fire: 1, person: 1 };
    this.personRecoveryMode = 'auto_return';
    this.env = new Map(ROOMS.map(r => [r.roomId, {
      baseEnv: { ppm: 0, temp: 25, hum: 50 }, wires: { mq2: false, dht: false },
      extraSmoke: 0, extraTemp: 0,
    }]));
  }
  _id(type, requested, records) {
    let id = requested;
    if (id === undefined) {
      do { id = type + '-' + this.next[type]++; } while (records.has(id));
    }
    if (typeof id !== 'string' || !id.length || records.has(id)) throw new TypeError('invalid or duplicate object id');
    return id;
  }
  _known(records, id) {
    const item = records.get(id);
    if (!item) throw new RangeError('unknown object id');
    return item;
  }
  addFire(arg = {}) {
    object(arg);
    const id = this._id('fire', arg.id, this.fires);
    const f = { id, ...position(arg), heat: Math.max(0, number(arg.heat ?? 5)),
      smoke: Math.max(0, number(arg.smoke ?? 15)) };
    this.fires.set(id, f); return { ...f };
  }
  updateFire(id, patch) {
    object(patch); const old = this._known(this.fires, id);
    const f = { ...old, ...position(patch, old),
      heat: Math.max(0, number(patch.heat ?? old.heat)),
      smoke: Math.max(0, number(patch.smoke ?? old.smoke)) };
    if (!f.heat && !f.smoke) { this.fires.delete(id); return null; }
    this.fires.set(id, f); return { ...f };
  }
  moveFire(id, coords, z) { return this.updateFire(id, typeof coords === 'number' ? { x: coords, z } : coords); }
  deleteFire(id) { return this.fires.delete(id); }
  addPerson(arg = {}) {
    object(arg);
    const id = this._id('person', arg.id, this.people), p = position(arg);
    const record = { id, ...p, name: String(arg.name ?? id), state: 'present',
      homeX: p.x, homeZ: p.z, visible: true };
    this.people.set(id, record); return { ...record };
  }
  updatePerson(id, patch) {
    object(patch); const p = this._known(this.people, id);
    if (patch.x !== undefined || patch.z !== undefined || patch.roomId !== undefined || patch.deviceId !== undefined) {
      const dest = position(patch, p);
      Object.assign(p, dest, { homeX: dest.x, homeZ: dest.z, state: 'present', visible: true });
    }
    if (patch.name !== undefined) p.name = String(patch.name);
    return { ...p };
  }
  movePerson(id, coords, z) { return this.updatePerson(id, typeof coords === 'number' ? { x: coords, z } : coords); }
  deletePerson(id) { return this.people.delete(id); }
  setPersonRecoveryMode(mode) {
    if (!['auto_return', 'manual'].includes(mode)) throw new TypeError('unknown recovery mode');
    this.personRecoveryMode = mode;
  }
  setWireCut(deviceId, sensor, cut) {
    if (!['mq2', 'dht'].includes(sensor) || typeof cut !== 'boolean') throw new TypeError('invalid wire operation');
    this.env.get(room(deviceId).roomId).wires[sensor] = cut;
  }
  setBaseEnv(deviceId, values) {
    object(values); const e = this.env.get(room(deviceId).roomId), next = { ...e.baseEnv };
    if (values.ppm !== undefined) next.ppm = between(values.ppm, 0, 1e7);
    if (values.temp !== undefined) next.temp = between(values.temp, -10, 85);
    if (values.hum !== undefined) next.hum = between(values.hum, 0, 100);
    e.baseEnv = next;
  }
  sensors() {
    return Object.fromEntries(ROOMS.map(r => {
      const e = this.env.get(r.roomId);
      return [r.deviceId, {
        ppm: e.wires.mq2 ? null : e.baseEnv.ppm + e.extraSmoke,
        temp: e.wires.dht ? null : e.baseEnv.temp + e.extraTemp,
        hum: e.wires.dht ? null : e.baseEnv.hum,
      }];
    }));
  }
  step(dtSec, stationActuators = {}) {
    const dt = number(dtSec);
    if (dt < 0) throw new RangeError('negative step');
    const inputs = new Map(ROOMS.map(r => [r.roomId, { smoke: 0, heat: 0 }]));
    for (const f of this.fires.values()) {
      const r = room(f.roomId), a = attenuation(Math.hypot(f.x - r.sensorX, f.z - r.sensorZ));
      const i = inputs.get(r.roomId); i.smoke += a * f.smoke; i.heat += a * f.heat;
    }
    for (const r of ROOMS) {
      const e = this.env.get(r.roomId), input = inputs.get(r.roomId);
      const s = getStation(stationActuators, r), fan = s?.fanOn === true || s?.fan === true;
      const smokeTarget = Math.min(1e7, input.smoke * (fan ? 0.98 : 1));
      const tau = smokeTarget < e.extraSmoke && !fan ? 12 : 3;
      e.extraSmoke = towards(e.extraSmoke, smokeTarget, dt, tau);
      const thermalTarget = Math.min(Math.max(0, 80 - e.baseEnv.temp), input.heat * 0.65);
      e.extraTemp = towards(e.extraTemp, thermalTarget, dt, 6);
    }
    for (const p of this.people.values()) {
      const r = room(p.roomId), s = getStation(stationActuators, r);
      if (s?.buzzer === true && (s.state === 'ALARM' || s.evac === true) &&
          (p.state === 'present' || p.state === 'returning')) p.state = 'evacuating';
      if (p.state === 'evacuating') {
        // First navigate to the doorway, then cross its plane into the corridor.
        const toDoor = Math.hypot(p.x - r.doorX, p.z - r.doorZ);
        const onExit = p.x === r.doorX && p.z >= r.doorZ;
        const budget = 1.35 * dt;
        if (onExit || walk(p, r.doorX, r.doorZ, budget)) {
          if (walk(p, r.doorX, r.doorZ + 0.45, onExit ? budget : Math.max(0, budget - toDoor))) {
            p.state = 'evacuated'; p.visible = false;
          }
        }
      } else if (p.state === 'evacuated' && this.personRecoveryMode === 'auto_return' &&
                 s?.state === 'SAFE' && s.evac === false) {
        p.x = r.doorX; p.z = r.doorZ; p.visible = true; p.state = 'returning';
      } else if (p.state === 'returning' && this.personRecoveryMode === 'auto_return' &&
                 s?.state === 'SAFE' && s.evac === false) {
        if (walk(p, p.homeX, p.homeZ, 1.1 * dt)) p.state = 'present';
      }
    }
    return this.sensors();
  }
  snapshot() {
    return { rooms: ROOMS.map(r => {
      const e = this.env.get(r.roomId);
      return { ...r, baseEnv: { ...e.baseEnv }, wires: { ...e.wires }, rawPpm: e.baseEnv.ppm + e.extraSmoke,
        rawTemp: e.baseEnv.temp + e.extraTemp, rawHum: e.baseEnv.hum };
    }), fires: [...this.fires.values()].map(f => ({ ...f })), people: [...this.people.values()].map(p => ({ ...p })),
    personRecoveryMode: this.personRecoveryMode };
  }
}
module.exports = { Physics, ROOMS, attenuation };
