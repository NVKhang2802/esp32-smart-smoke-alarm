import type { SimSnapshot } from '../types/sim.ts';

export type ToolMode = 'select' | 'fire' | 'person' | 'cutter' | 'pan';

export const DEFAULT_CAMERA_TARGET = Object.freeze({ x: 0, y: 0.5, z: 0.5 });
export const DEFAULT_CAMERA_POS = Object.freeze({ x: 0, y: 14.5, z: 13.5 });

export function isPanMode(tool: ToolMode, ctrlHeld: boolean): boolean {
  return tool === 'pan' || ctrlHeld;
}

export function clampCameraTarget(x: number, z: number) {
  return { x: clamp(x, -10.5, 10.5), y: DEFAULT_CAMERA_TARGET.y, z: clamp(z, -4.5, 6.5) };
}

type EntityKind = 'fire' | 'person';
export type Selection = { kind: EntityKind; id: string } | null;
export type DragPreview = { kind: EntityKind; id: string; x: number; z: number } | null;

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Expected a finite simulation value');
  return Math.max(lo, Math.min(value, hi));
}

export function clampFloorPoint(x: number, z: number) {
  return { x: clamp(x, -8.65, 8.65), z: clamp(z, -2.65, 2.65) };
}

export function roomIdFromX(x: number): 'P302' | 'P303' | 'P304' {
  if (!Number.isFinite(x)) throw new RangeError('Expected a finite floor position');
  return x < -3 ? 'P302' : x < 3 ? 'P303' : 'P304';
}

function placement(x: number, z: number) {
  const p = clampFloorPoint(x, z);
  return { roomId: roomIdFromX(p.x), ...p };
}

export function buildPlaceFire(x: number, z: number) {
  return { op: 'addFire', payload: placement(x, z) } as const;
}

export function buildPlacePerson(x: number, z: number) {
  return { op: 'addPerson', payload: placement(x, z) } as const;
}

export function buildMoveEntity(kind: EntityKind, id: string, x: number, z: number) {
  return { op: kind === 'fire' ? 'moveFire' : 'movePerson',
    payload: { objectId: id, ...clampFloorPoint(x, z) } } as const;
}

export function buildUpdateFire(id: string, heat: number, smoke: number) {
  // Both zero is meaningful: only the host removes the fire.
  return { op: 'updateFire',
    payload: { objectId: id, heat: clamp(heat, 0, 150), smoke: clamp(smoke, 0, 1200) } } as const;
}

export function buildWireToggle(deviceId: string, sensor: 'mq2' | 'dht', currentlyCut: boolean) {
  return { op: 'setWireCut', payload: { deviceId, sensor, cut: !currentlyCut } } as const;
}

export function reconcileSelection(selection: Selection, snapshot: SimSnapshot | null): Selection {
  if (!selection || !snapshot) return null;
  const items = selection.kind === 'fire' ? snapshot.physics.fires : snapshot.physics.people;
  return items.some(item => item.id === selection.id) ? selection : null;
}
