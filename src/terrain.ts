import type { Route } from './route.ts';

const CELL_M = 80;
const MAX_RING = 6;

/**
 * Approximate ground elevation away from the road: the elevation of the nearest route sample.
 * The route corridor is nearly flat, so this keeps the terrain, side roads and verges consistent
 * with the main road without needing a separate DEM.
 */
export class RouteHeightField {
  private readonly grid = new Map<number, number[]>();
  private readonly route: Route;

  constructor(route: Route) {
    this.route = route;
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
    return i >= 0 ? this.route.ele[i] : fallback;
  }
}

function cellKey(cx: number, cz: number): number {
  return (cx + 50000) * 100000 + (cz + 50000);
}
