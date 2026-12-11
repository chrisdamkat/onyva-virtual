import type { Route } from './route.ts';

const CELL_M = 80;
const MAX_RING = 6;

/** Verge geometry shared by the road verge mesh and everything placed beside the road. */
export const VERGE_INNER_M = 3.15;
export const VERGE_OUTER_M = 12;
const VERGE_BLEND_M = 4;
/** Terrain sits slightly below the verge/side roads to avoid z-fighting. */
export const TERRAIN_OFFSET_M = -0.18;

/**
 * Height of the ground beside the road at `lateral` metres from the centreline: equal to the road
 * at the road edge, following the embankment (bridge ramp) or cutting (underpass) slope out to
 * VERGE_OUTER_M, then blending back to the surrounding ground level.
 */
export function vergeHeight(roadEle: number, groundEle: number, lateral: number): number {
  const d = Math.abs(lateral);
  if (Math.abs(roadEle - groundEle) < 0.05) return groundEle;
  const inner = roadEle - 0.03;
  const outer = groundEle + TERRAIN_OFFSET_M + 0.02;
  if (d <= VERGE_INNER_M) return inner;
  if (d <= VERGE_OUTER_M) {
    const t = (d - VERGE_INNER_M) / (VERGE_OUTER_M - VERGE_INNER_M);
    return inner + (outer - inner) * t;
  }
  if (d <= VERGE_OUTER_M + VERGE_BLEND_M) {
    const t = (d - VERGE_OUTER_M) / VERGE_BLEND_M;
    return outer + (groundEle - outer) * t;
  }
  return groundEle;
}

/**
 * Approximate ground elevation away from the road: the elevation of the nearest route sample.
 * The route corridor is nearly flat, so this keeps the terrain, side roads and verges consistent
 * with the main road without needing a separate DEM.
 */
export class RouteHeightField {
  private readonly grid = new Map<number, number[]>();
  private readonly route: Route;
  private readonly isDeck: (s: number) => boolean;

  /** `isDeck(s)` marks bridge spans, where things beside/below the road stay at ground level. */
  constructor(route: Route, isDeck: (s: number) => boolean = () => false) {
    this.route = route;
    this.isDeck = isDeck;
    for (let i = 0; i < route.x.length; i++) {
      const key = cellKey(Math.floor(route.x[i] / CELL_M), Math.floor(route.z[i] / CELL_M));
      let bucket = this.grid.get(key);
      if (!bucket) {
        bucket = [];
        this.grid.set(key, bucket);
      }
      bucket.push(i);
    }
  }

  /** Index of the nearest route sample, or -1 if none within ~MAX_RING cells. */
  nearestIndex(x: number, z: number): number {
    const cx = Math.floor(x / CELL_M);
    const cz = Math.floor(z / CELL_M);
    let best = -1;
    let bestD2 = Infinity;
    for (let ring = 0; ring <= MAX_RING; ring++) {
      for (let gx = cx - ring; gx <= cx + ring; gx++) {
        for (let gz = cz - ring; gz <= cz + ring; gz++) {
          if (Math.max(Math.abs(gx - cx), Math.abs(gz - cz)) !== ring) continue;
          const bucket = this.grid.get(cellKey(gx, gz));
          if (!bucket) continue;
          for (const i of bucket) {
            const dx = this.route.x[i] - x;
            const dz = this.route.z[i] - z;
            const d2 = dx * dx + dz * dz;
            if (d2 < bestD2) {
              bestD2 = d2;
              best = i;
            }
          }
        }
      }
      if (best >= 0 && (ring - 1) * CELL_M > Math.sqrt(bestD2)) break;
    }
    return best;
  }

  heightAt(x: number, z: number, fallback: number): number {
    const i = this.nearestIndex(x, z);
    return i >= 0 ? this.route.groundEle[i] : fallback;
  }

  /**
   * Surface height at (x, z) for things that sit on the ground (side roads, markings): follows the
   * embankment/cutting next to the route, but stays at ground level under bridge spans.
   */
  sideSurfaceAt(x: number, z: number, index: number, fallback: number): number {
    if (index < 0) return fallback;
    const ground = this.route.groundEle[index];
    const road = this.route.ele[index];
    if (Math.abs(road - ground) < 0.05) return ground;
    if (road > ground && this.isDeck(index * this.route.step)) return ground;
    const h = this.route.heading[index];
    const lateral = (x - this.route.x[index]) * Math.cos(h) + (z - this.route.z[index]) * Math.sin(h);
    return vergeHeight(road, ground, lateral);
  }

  /** Terrain surface: ground level, lowered inside underpass cuttings (widened so coarse terrain/aerial grids never bridge across the dip). */
  terrainAt(x: number, z: number, index: number, fallback: number): number {
    if (index < 0) return fallback + TERRAIN_OFFSET_M;
    const ground = this.route.groundEle[index];
    const road = this.route.ele[index];
    if (road >= ground - 0.05) return ground + TERRAIN_OFFSET_M;
    const h = this.route.heading[index];
    const lateral = Math.abs((x - this.route.x[index]) * Math.cos(h) + (z - this.route.z[index]) * Math.sin(h));
    // Dilate cutting depression by 14 m so 13.5-20 m terrain/aerial meshes stay below the road; the verge skirt draws the exact slope
    if (lateral <= VERGE_OUTER_M + 14) return road + TERRAIN_OFFSET_M - 0.1;
    return Math.min(ground, vergeHeight(road, ground, lateral - 14)) + TERRAIN_OFFSET_M;
  }

  groundAtIndex(index: number, fallback: number): number {
    return index >= 0 ? this.route.groundEle[index] : fallback;
  }
}

function cellKey(cx: number, cz: number): number {
  return (cx + 50000) * 100000 + (cz + 50000);
}
