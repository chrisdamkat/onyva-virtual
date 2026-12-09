import rawStructures from './data/onyva27-structures.json';
import type { Route } from './route.ts';

export type StructureType = 'canal' | 'movable' | 'stream' | 'overroad' | 'underpass' | 'minor';

export interface RouteStructure {
  type: StructureType;
  /** Deck / span start and end along the route (metres). */
  s0: number;
  s1: number;
  /** Road surface height relative to the surrounding ground (negative = underpass dip). */
  rise: number;
  name?: string;
  /** Underpasses only: crossing point and direction of the viaduct overhead. */
  crossX?: number;
  crossZ?: number;
  dirX?: number;
  dirZ?: number;
}

export interface WaterBody {
  /** True for canals / wide streams that get carved banks; false for small ponds painted flat. */
  carved: boolean;
  name?: string;
  /** Flat [x0, z0, x1, z1, ...] ring in the route's local metre frame. */
  ring: number[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

interface RawStructures {
  structures: Array<{ t: StructureType; s0: number; s1: number; h: number; n?: string; x?: number; z?: number; a?: [number, number] }>;
  water: Array<{ c: number; n?: string; p: number[] }>;
}

/** Ramp gradient used to climb to/from a deck (Dutch bridge approaches are typically 3–4 %). */
const RAMP_GRADE = 0.035;
/** Viaduct deck thickness and clearance for roads crossing over the route. */
export const VIADUCT_CLEARANCE_M = 5.4;
export const VIADUCT_DECK_M = 1.2;

const raw = rawStructures as RawStructures;

export const ROUTE_STRUCTURES: RouteStructure[] = raw.structures.map((st) => ({
  type: st.t,
  s0: st.s0,
  s1: st.s1,
  rise: st.h,
  name: st.n,
  crossX: st.x,
  crossZ: st.z,
  dirX: st.a?.[0],
  dirZ: st.a?.[1],
}));

export const WATER_BODIES: WaterBody[] = raw.water.map((w) => {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < w.p.length; i += 2) {
    minX = Math.min(minX, w.p[i]);
    maxX = Math.max(maxX, w.p[i]);
    minZ = Math.min(minZ, w.p[i + 1]);
    maxZ = Math.max(maxZ, w.p[i + 1]);
  }
  return { carved: w.c === 1, name: w.n, ring: w.p, minX, minZ, maxX, maxZ };
});

export function rampLength(st: RouteStructure): number {
  return Math.max(12, Math.abs(st.rise) / RAMP_GRADE);
}

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/** Height of the structure profile (deck plateau with smooth ramps) at route distance s. */
export function structureProfile(st: RouteStructure, s: number): number {
  const ramp = rampLength(st);
  if (s >= st.s0 && s <= st.s1) return st.rise;
  if (s < st.s0) return st.rise * smoothstep((s - (st.s0 - ramp)) / ramp);
  return st.rise * smoothstep(((st.s1 + ramp) - s) / ramp);
}

/**
 * Replace the GPS/DEM elevation around each structure with a flat ground baseline plus a real
 * bridge/viaduct profile, then recompute the gradient so riders feel the ramps.
 * `route.groundEle` keeps the baseline ground level for terrain, water and side roads.
 */
export function applyStructures(route: Route, structures: readonly RouteStructure[]): void {
  const n = route.x.length;
  const step = route.step;

  // 1. Flatten the baseline across each structure window (removes smeared DEM bumps)
  for (const st of structures) {
    const pad = rampLength(st) + 40;
    const j0 = Math.max(0, Math.floor((st.s0 - pad) / step));
    const j1 = Math.min(n - 1, Math.ceil((st.s1 + pad) / step));
    const e0 = route.groundEle[j0];
    const e1 = route.groundEle[j1];
    for (let j = j0; j <= j1; j++) {
      const t = j1 > j0 ? (j - j0) / (j1 - j0) : 0;
      route.groundEle[j] = e0 + (e1 - e0) * t;
    }
  }

  // 2. Road surface = ground + highest deck (or deepest dip) of overlapping structures
  for (let j = 0; j < n; j++) {
    const s = j * step;
    let up = 0;
    let down = 0;
    for (const st of structures) {
      const ramp = rampLength(st);
      if (s < st.s0 - ramp || s > st.s1 + ramp) continue;
      const h = structureProfile(st, s);
      if (h > up) up = h;
      if (h < down) down = h;
    }
    route.ele[j] = route.groundEle[j] + up + down;
  }

  // 3. Gradient over a ±25 m window so short ramps still register
  const half = 5;
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - half);
    const b = Math.min(n - 1, j + half);
    route.grade[j] = Math.max(-0.2, Math.min(0.2, (route.ele[b] - route.ele[a]) / Math.max(1, (b - a) * step)));
  }
}

/** Next structure ahead of s within lookAheadM, or the one the rider is currently on. */
export function structureNear(s: number, lookAheadM = 500): RouteStructure | null {
  for (const st of ROUTE_STRUCTURES) {
    if (s <= st.s1 && st.s0 - s <= lookAheadM) return st;
  }
  return null;
}

/** Lift for a road vertex belonging to the viaduct over underpass structure `idx`. */
export function overpassLift(idx: number, x: number, z: number): number {
  const st = ROUTE_STRUCTURES[idx];
  if (!st || st.crossX === undefined || st.crossZ === undefined) return 0;
  const deckTop = VIADUCT_CLEARANCE_M + VIADUCT_DECK_M + st.rise;
  const d = Math.hypot(x - st.crossX, z - st.crossZ);
  const flat = 22;
  const ramp = deckTop / 0.03;
  if (d <= flat) return deckTop;
  return deckTop * smoothstep(1 - (d - flat) / ramp);
}

/** Point-in-polygon (even-odd) for a flat [x, z, ...] ring. */
export function pointInRing(ring: readonly number[], x: number, z: number): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2];
    const zi = ring[i * 2 + 1];
    const xj = ring[j * 2];
    const zj = ring[j * 2 + 1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from (x, z) to the closest edge of a flat ring. */
export function distToRing(ring: readonly number[], x: number, z: number): number {
  let best = Infinity;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = ring[j * 2];
    const az = ring[j * 2 + 1];
    const dx = ring[i * 2] - ax;
    const dz = ring[i * 2 + 1] - az;
    const len2 = dx * dx + dz * dz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + dx * t), z - (az + dz * t)));
  }
  return best;
}
