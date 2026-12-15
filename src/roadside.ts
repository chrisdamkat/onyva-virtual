import survey from './data/onyva27-roadside.json';
import { ROAD_PROFILE, roadSegmentAt, smoothRoadHalfWidthAt } from './roadProfile.ts';
import type { Route } from './route.ts';
import type { RouteHeightField } from './terrain.ts';
import { isOnDeck, type WaterIndex } from './structureMeshes.ts';
import { ROUTE_STRUCTURES } from './structures.ts';

export const canopyTrees = survey.trees;

export function hasCanopySurvey(s: number): boolean {
  const distance = s - (ROAD_PROFILE.widths?.start ?? 0);
  return survey.centres.some(centre => Math.abs(distance - centre) <= 150);
}

interface Entrance {
  s: number;
  side: number;
  width: number;
  depth: number;
}

export class Driveways {
  readonly items: Entrance[] = [];
  private readonly cells = new Map<number, Entrance[]>();

  constructor(route: Route, heights: RouteHeightField, water: WaterIndex) {
    for (const [x, z, width, length] of survey.drives) {
      const i = heights.nearestIndex(x, z);
      if (i < 0 || Math.abs(route.ele[i] - route.groundEle[i]) > 0.1) continue;
      const h = route.heading[i];
      const dx = x - route.x[i], dz = z - route.z[i];
      const s = i * route.step + dx * Math.sin(h) - dz * Math.cos(h);
      if (roadSegmentAt(ROAD_PROFILE, s).curbs || isOnDeck(ROUTE_STRUCTURES, s, 5)) continue;
      const offset = dx * Math.cos(h) + dz * Math.sin(h);
      const depth = Math.abs(offset) + length / 2 - smoothRoadHalfWidthAt(ROAD_PROFILE, s);
      if (depth < 1 || water.isWater(x, z, 0.5)) continue;
      const entry = { s, side: Math.sign(offset), width, depth };
      this.items.push(entry);
      const key = Math.floor(s / 32);
      const list = this.cells.get(key);
      if (list) list.push(entry);
      else this.cells.set(key, [entry]);
    }
  }

  overlaps(s: number, side: number, margin: number): boolean {
    const key = Math.floor(s / 32);
    for (let i = key - 1; i <= key + 1; i++) {
      if (this.cells.get(i)?.some(d => d.side === side && Math.abs(d.s - s) <= d.width / 2 + margin)) return true;
    }
    return false;
  }
}
