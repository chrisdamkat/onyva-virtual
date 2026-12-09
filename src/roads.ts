import rawRoads from './data/onyva27-roads.json';

/** Road kind codes produced by scripts/bake_roads.py. */
export const RoadKind = {
  Paved: 0,
  Cycle: 1,
  Unpaved: 2,
  Foot: 3,
  Airfield: 4,
  Major: 5,
} as const;
export type RoadKindCode = (typeof RoadKind)[keyof typeof RoadKind];

export interface SideRoad {
  kind: RoadKindCode;
  width: number;
  /** Elevated level (1 = viaduct over the route), 0 = ground level. */
  level: number;
  /** Index into ROUTE_STRUCTURES when this road is lifted onto a viaduct over the route. */
  overpass?: number;
  name?: string;
  /** Flat [x0, z0, x1, z1, ...] in the route's local metre frame. */
  points: number[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export interface RouteJunction {
  s: number;
  /** -1 = side road on the left, +1 = right, 0 = crossroads. */
  side: -1 | 0 | 1;
  kind: RoadKindCode;
  name?: string;
}

interface RawRoads {
  roads: Array<{ k: number; w: number; l?: number; n?: string; o?: number; p: number[] }>;
  junctions: Array<{ s: number; d: number; k: number; n?: string }>;
}

export const ROAD_STYLE: Record<RoadKindCode, { color: number; css: string; minimapWidth: number }> = {
  [RoadKind.Paved]: { color: 0x41454c, css: '#94a3b8', minimapWidth: 1.4 },
  [RoadKind.Cycle]: { color: 0x8a3b33, css: '#f87171', minimapWidth: 1.1 },
  [RoadKind.Unpaved]: { color: 0xa88f63, css: '#a8916a', minimapWidth: 0.9 },
  [RoadKind.Foot]: { color: 0x9a8c75, css: '#78716c', minimapWidth: 0.7 },
  [RoadKind.Airfield]: { color: 0x585d64, css: '#cbd5e1', minimapWidth: 3.2 },
  [RoadKind.Major]: { color: 0x35383e, css: '#e2e8f0', minimapWidth: 2.2 },
};

const GRID_CELL_M = 25;

export class RoadNetwork {
  readonly roads: SideRoad[];
  readonly junctions: RouteJunction[];
  private readonly segGrid = new Map<number, number[]>();
  /** Flat segment table: [ax, az, bx, bz, halfWidth] per segment. */
  private readonly segs: number[] = [];

  constructor(raw: RawRoads) {
    this.roads = raw.roads.map((r) => {
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < r.p.length; i += 2) {
        minX = Math.min(minX, r.p[i]);
        maxX = Math.max(maxX, r.p[i]);
        minZ = Math.min(minZ, r.p[i + 1]);
        maxZ = Math.max(maxZ, r.p[i + 1]);
      }
      return {
        kind: r.k as RoadKindCode,
        width: r.w,
        level: r.l ?? 0,
        overpass: r.o,
        name: r.n,
        points: r.p,
        minX,
        minZ,
        maxX,
        maxZ,
      };
    });
    this.junctions = raw.junctions.map((j) => ({
      s: j.s,
      side: (j.d === 0 ? 0 : j.d < 0 ? -1 : 1) as -1 | 0 | 1,
      kind: j.k as RoadKindCode,
      name: j.n,
    }));

    for (const road of this.roads) {
      if (road.level !== 0) continue;
      const p = road.points;
      for (let i = 0; i + 3 < p.length; i += 2) {
        const segIdx = this.segs.length / 5;
        this.segs.push(p[i], p[i + 1], p[i + 2], p[i + 3], road.width / 2);
        const c0x = Math.floor(Math.min(p[i], p[i + 2]) / GRID_CELL_M);
        const c1x = Math.floor(Math.max(p[i], p[i + 2]) / GRID_CELL_M);
        const c0z = Math.floor(Math.min(p[i + 1], p[i + 3]) / GRID_CELL_M);
        const c1z = Math.floor(Math.max(p[i + 1], p[i + 3]) / GRID_CELL_M);
        for (let cx = c0x; cx <= c1x; cx++) {
          for (let cz = c0z; cz <= c1z; cz++) {
            const key = gridKey(cx, cz);
            let bucket = this.segGrid.get(key);
            if (!bucket) {
              bucket = [];
              this.segGrid.set(key, bucket);
            }
            bucket.push(segIdx);
          }
        }
      }
    }
  }

  /** True if (x, z) lies on or within `margin` metres of any ground-level side road. */
  isNearRoad(x: number, z: number, margin: number): boolean {
    const reach = Math.ceil((margin + 4) / GRID_CELL_M);
    const cx = Math.floor(x / GRID_CELL_M);
    const cz = Math.floor(z / GRID_CELL_M);
    for (let gx = cx - reach; gx <= cx + reach; gx++) {
      for (let gz = cz - reach; gz <= cz + reach; gz++) {
        const bucket = this.segGrid.get(gridKey(gx, gz));
        if (!bucket) continue;
        for (const si of bucket) {
          const o = si * 5;
          if (distToSegment(x, z, this.segs[o], this.segs[o + 1], this.segs[o + 2], this.segs[o + 3]) <= this.segs[o + 4] + margin) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Next junction ahead of route distance `s` within `lookAheadM`, if any. */
  nextJunction(s: number, lookAheadM = 400): RouteJunction | null {
    for (const j of this.junctions) {
      if (j.s > s + 3 && j.s <= s + lookAheadM) return j;
      if (j.s > s + lookAheadM) break;
    }
    return null;
  }
}

function gridKey(cx: number, cz: number): number {
  return (cx + 50000) * 100000 + (cz + 50000);
}

function distToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

export const ROAD_NETWORK = new RoadNetwork(rawRoads as RawRoads);
