// A visual orbit for the model, not an astronomical ephemeris or a device schedule.
type Point3 = [number, number, number];
export interface CelestialLighting {
  sunPos: Point3;
  sunVisible: boolean;
  moonPos: Point3;
  moonVisible: boolean;
  lightPos: Point3;
  lightColor: string;
  lightIntensity: number;
  ambientIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  skyColor: string;
  fogColor: string;
  starOpacity: number;
  phaseLabel: 'Bình minh' | 'Ban ngày' | 'Hoàng hôn' | 'Ban đêm';
}

const HOUR_MS = 3_600_000;
function finite(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected a finite sky coordinate or time');
  return value;
}
function wrap(value: number, period: number): number {
  return ((value % period) + period) % period;
}

// Civil time with milliseconds retained; no dependency on the browser's time zone.
export function hcmHourFloat(nowMs: number): number {
  return wrap((finite(nowMs) % (24 * HOUR_MS)) + 7 * HOUR_MS, 24 * HOUR_MS) / HOUR_MS;
}

// Unwrapped degrees along one full revolution; the two midnights are the same point.
// At the Day preset (06:00), the disc is already above the model's east horizon.
const orbitKeys = [
  [0, -90], [5, -28], [6, 19], [12, 90], [17.5, 166],
  [18, 180], [18.5, 196], [19, 211], [24, 270],
] as const;
const radians = Math.PI / 180;
export function targetOrbitAngle(hourFloat: number): number {
  const h = wrap(finite(hourFloat), 24);
  for (let i = 1; i < orbitKeys.length; i++) {
    const [end, b] = orbitKeys[i];
    if (h <= end) {
      const [start, a] = orbitKeys[i - 1];
      return (a + (b - a) * (h - start) / (end - start)) * radians;
    }
  }
  return orbitKeys[0][1] * radians;
}

export function stepOrbitAngle(currentAngle: number, targetAngle: number, dtSec: number, animated: boolean): number {
  if (!animated) return finite(targetAngle);
  const delta = finite(targetAngle) - finite(currentAngle);
  const arc = Math.atan2(Math.sin(delta), Math.cos(delta));
  // Frame-rate independent easing. Dropped frames never send an orbit around the long arc.
  return currentAngle + arc * -Math.expm1(-3.2 * Math.max(0, finite(dtSec)));
}

function smooth(lo: number, hi: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}
function mixColor(a: number, b: number, c: number, morning: number, noon: number): string {
  const channel = (shift: number) => {
    const start = (a >>> shift) & 255, mid = (b >>> shift) & 255, end = (c >>> shift) & 255;
    const first = start + (mid - start) * morning;
    return Math.round(first + (end - first) * noon);
  };
  return '#' + ((channel(16) << 16) | (channel(8) << 8) | channel(0)).toString(16).padStart(6, '0');
}

export function computeCelestialState(orbitAngle: number): CelestialLighting {
  const height = Math.sin(finite(orbitAngle)), east = Math.cos(orbitAngle);
  const x = 10.5 * east;
  const sunPos: Point3 = [x, Math.max(-1.6, 4.7 * height), -5.6];
  const moonPos: Point3 = [-x, Math.max(-1.6, -4.7 * height), -5.6];
  // Fade through warm twilight, not directly from midnight blue to noon blue.
  const twilight = smooth(-0.43, 0.14, height), daylight = smooth(0.29, 0.84, height);
  const tint = (night: number, horizon: number, day: number) =>
    mixColor(night, horizon, day, twilight, daylight);
  // Keep a single key light above the rooms and hand it smoothly between the two discs.
  const keySide = smooth(-0.23, 0.23, height) * 2 - 1;
  return {
    sunPos, sunVisible: sunPos[1] >= -1.1, moonPos, moonVisible: moonPos[1] >= -1.1,
    lightPos: [x * keySide, 5.2 + 7.2 * Math.abs(height), -4.4],
    lightColor: tint(0xb5d3ff, 0xffba7a, 0xfff4dc),
    lightIntensity: 0.75 + 0.96 * twilight + 0.60 * daylight,
    ambientIntensity: 0.38 + 0.22 * twilight + 0.12 * daylight,
    hemiSky: tint(0x809ec9, 0xffd2ad, 0xe4f5ff),
    hemiGround: tint(0x30374d, 0x625259, 0x697785),
    hemiIntensity: 0.74 + 0.43 * twilight + 0.33 * daylight,
    skyColor: tint(0x10182e, 0xd6a27f, 0x91c8e4),
    fogColor: tint(0x16203a, 0xe7bda6, 0xc6dfe9),
    starOpacity: 0.86 * (1 - smooth(-0.5, 0.12, height)),
    phaseLabel: height < -0.23 ? 'Ban đêm' : height > 0.52 ? 'Ban ngày' :
      east >= 0 ? 'Bình minh' : 'Hoàng hôn',
  };
}
