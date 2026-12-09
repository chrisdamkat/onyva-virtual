import { describe, expect, it } from 'vitest';
import { buildRoute, type GpxPoint } from './route.ts';
import { isOnDeck } from './structureMeshes.ts';
import { applyStructures, rampLength, type RouteStructure } from './structures.ts';
import { RouteHeightField, VERGE_INNER_M, VERGE_OUTER_M, vergeHeight } from './terrain.ts';

function straightRoute(lengthKm: number, ele: (km: number) => number) {
  const pts: GpxPoint[] = [];
  for (let i = 0; i <= lengthKm * 20; i++) {
    const km = i * 0.05;
    pts.push({ lat: 51.45 + km / 111.195, lon: 5.42, ele: ele(km) });
  }
  return buildRoute(pts, 5);
}

describe('bridge and underpass elevation profiles', () => {
  it('raises the road onto a canal bridge with ramps while the ground stays flat', () => {
    // DEM bump of 2 m smeared around the bridge, as seen in the GPX
    const route = straightRoute(3, (km) => 17 + 2 * Math.exp(-(((km - 1.5) / 0.08) ** 2)));
    const bridge: RouteStructure = { type: 'canal', s0: 1490, s1: 1520, rise: 5 };
    applyStructures(route, [bridge]);

    const at = (s: number) => Math.round(s / route.step);
    const deck = at(1505);
    expect(route.ele[deck] - route.groundEle[deck]).toBeCloseTo(5, 1);
    // Ground no longer carries the DEM bump
    expect(Math.abs(route.groundEle[deck] - 17)).toBeLessThan(0.3);
    // Climbing ramp before the deck, descending after, flat far away
    expect(route.grade[at(1490 - rampLength(bridge) / 2)]).toBeGreaterThan(0.025);
    expect(route.grade[at(1520 + rampLength(bridge) / 2)]).toBeLessThan(-0.025);
    expect(Math.abs(route.grade[at(300)])).toBeLessThan(0.005);
  });

  it('dips the road under a motorway viaduct without lowering the ground', () => {
    const route = straightRoute(2, () => 20);
    applyStructures(route, [{ type: 'underpass', s0: 990, s1: 1010, rise: -2.5 }]);
    const mid = Math.round(1000 / route.step);
    expect(route.ele[mid]).toBeCloseTo(17.5, 1);
    expect(route.groundEle[mid]).toBeCloseTo(20, 1);
  });

  it('keeps crossing roads on the embankment slope at ramps but at ground level under the span', () => {
    const route = straightRoute(3, () => 17);
    const bridge: RouteStructure = { type: 'canal', s0: 1490, s1: 1520, rise: 5 };
    applyStructures(route, [bridge]);
    const field = new RouteHeightField(route, (s) => isOnDeck([bridge], s));

    // On the ramp (2.5 m up): joins the road at its edge, slopes down, back to ground beyond the verge
    const ramp = Math.round((1490 - rampLength(bridge) / 2) / route.step);
    const ex = (lateral: number) => route.x[ramp] + Math.cos(route.heading[ramp]) * lateral;
    const ez = (lateral: number) => route.z[ramp] + Math.sin(route.heading[ramp]) * lateral;
    const atEdge = field.sideSurfaceAt(ex(VERGE_INNER_M), ez(VERGE_INNER_M), ramp, 0);
    const midSlope = field.sideSurfaceAt(ex(8), ez(8), ramp, 0);
    const far = field.sideSurfaceAt(ex(30), ez(30), ramp, 0);
    expect(atEdge).toBeCloseTo(route.ele[ramp] - 0.03, 2);
    expect(midSlope).toBeGreaterThan(route.groundEle[ramp]);
    expect(midSlope).toBeLessThan(route.ele[ramp]);
    expect(far).toBeCloseTo(route.groundEle[ramp], 2);

    // Under the deck a crossing towpath stays at ground level
    const deck = Math.round(1505 / route.step);
    expect(field.sideSurfaceAt(route.x[deck] + 6, route.z[deck], deck, 0)).toBeCloseTo(route.groundEle[deck], 2);
    expect(vergeHeight(22, 17, VERGE_OUTER_M + 10)).toBe(17);
  });
});
