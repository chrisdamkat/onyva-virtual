import { roadsideBiome } from './environment.ts';
import type { CourseConditions } from './peloton.ts';
import { nearbyCrownHeight } from './roadside.ts';
import { movingAverage, type Route } from './route.ts';
import { nearBuilding } from './warmupBgt.ts';

function shelter(s: number, side: number): number {
  const biome = roadsideBiome(s, side);
  return biome === 'forest' ? 0.55 : biome === 'urban' ? 0.2 : 0;
}

function windExposure(route: Route, fromDeg: number): Float64Array {
  const from = fromDeg * Math.PI / 180;
  const dx = Math.sin(from);
  const dz = -Math.cos(from);
  const exposure = new Float64Array(route.x.length);
  for (let i = 0; i < exposure.length; i++) {
    const s = i * route.step;
    const right = (1 + Math.sin(from - route.heading[i])) / 2;
    let blocked = shelter(s, -1) * (1 - right) + shelter(s, 1) * right;
    // Probe upwind, taking the strongest screen rather than stacking overlapping tree crowns.
    const height = 1.2 + route.ele[i] - route.groundEle[i];
    for (let d = 8; d <= 32; d += 8) {
      const x = route.x[i] + dx * d;
      const z = route.z[i] + dz * d;
      if (nearBuilding(x, z, 4)) blocked = Math.max(blocked, 0.7 * (1 - d / 64));
      const tree = nearbyCrownHeight(x, z);
      if (tree !== undefined && tree > height) blocked = Math.max(blocked, 0.4 * (1 - d / 48));
    }
    exposure[i] = 1 - blocked;
  }
  return movingAverage(exposure, Math.round(25 / route.step));
}

export function onyvaCourse(route: Route): CourseConditions {
  let bearing: number;
  let exposure: Float64Array;
  return {
    exposureAt(s, fromDeg) {
      if (bearing !== fromDeg) {
        exposure = windExposure(route, fromDeg);
        bearing = fromDeg;
      }
      const index = Math.max(0, Math.min(exposure.length - 1, s / route.step));
      const i = Math.floor(index);
      return exposure[i] + (exposure[Math.ceil(index)] - exposure[i]) * (index - i);
    },
    // Calm cruising effort fitted to main-segment replays at 32-46 km/h in the default weather.
    cruiseKmh: target => target + 1.48 * (target / 42) ** 5,
  };
}
