import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { computeViaductBannerPlacement, createDrapedBannerGeometry } from './onyvaBanners.ts';
import { RoadKind, RoadNetwork } from './roads.ts';
import { buildTexturedSideRoads } from './roadSurface.ts';
import { buildRoute, sampleRoute, type GpxPoint } from './route.ts';
import { WaterIndex, isOnDeck } from './structureMeshes.ts';
import { canopyTrees, Driveways, nearbyCrownHeight } from './roadside.ts';
import { ROUTE_STRUCTURES, VIADUCT_CLEARANCE_M, VIADUCT_DECK_M, applyStructures, rampLength, type RouteStructure } from './structures.ts';
import { RouteHeightField, VERGE_INNER_M, VERGE_OUTER_M, vergeHeight } from './terrain.ts';
import { gableSlopes } from './warmupBgt.ts';

it('matches displaced trunks to nearby survey crowns but not across an open gap', () => {
  for (const [x, z, height] of canopyTrees) {
    expect(nearbyCrownHeight(x + 1, z - 1)).toBe(height);
  }
  const [west, z] = canopyTrees[0];
  expect(nearbyCrownHeight(west - 3, z + 3)).toBeUndefined();
});

describe('mapped farm roofs', () => {
  it('preserves a recessed footprint and joins both slopes at the same ridge', () => {
    const outline = [[0, 0], [15, 0], [15, 8], [4, 8], [4, 6], [0, 6]]
      .map(([x, y]) => new THREE.Vector2(x, y).rotateAround(new THREE.Vector2(), 0.63));
    const roof = gableSlopes(outline, false)!;
    const area = roof.slopes.reduce((sum, slope) => sum + Math.abs(THREE.ShapeUtils.area(slope)), 0);
    expect(area).toBeCloseTo(112);
    const ridge = roof.slopes[0].filter(p => roof.slopes[1].some(q => q.equals(p)));
    expect(ridge).toHaveLength(2);
    expect(roof.height(ridge[0])).toBeCloseTo(roof.height(ridge[1]));
    expect(roof.height(ridge[0])).toBeGreaterThan(roof.height(outline[0]));
  });

  it('does not bridge a courtyard that splits the ridge', () => {
    const outline = [[0, 0], [20, 0], [20, 8], [11, 8], [11, 2], [9, 2], [9, 8], [0, 8]];
    expect(gableSlopes(outline.map(([x, y]) => new THREE.Vector2(x, y)), true)).toBeNull();
  });
});

function straightRoute(lengthKm: number, ele: (km: number) => number) {
  const pts: GpxPoint[] = [];
  for (let i = 0; i <= lengthKm * 20; i++) {
    const km = i * 0.05;
    pts.push({ lat: 51.45 + km / 111.195, lon: 5.42, ele: ele(km) });
  }
  return buildRoute(pts, 5);
}

describe('roadside entrances', () => {
  it('opens the Pallande driveway on the right without clearing the opposite verge', () => {
    const route = straightRoute(0.1, () => 16);
    for (let i = 0; i < route.x.length; i++) {
      route.x[i] = -7209;
      route.z[i] = -7020 - i * route.step;
    }
    const heights = new RouteHeightField(route);
    const drives = new Driveways(route, heights, new WaterIndex([], heights, 16));
    expect(drives.overlaps(31, 1, 0)).toBe(true);
    expect(drives.overlaps(31, -1, 0)).toBe(false);
    expect(drives.overlaps(28, 1, 0)).toBe(false);
    expect(drives.overlaps(28, 1, 3)).toBe(true);
  });
});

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

  it('places crossing asphalt on the viaduct deck and returns it to grade beyond the ramp', () => {
    const route = straightRoute(2, () => 20);
    const index = ROUTE_STRUCTURES.findIndex(st => st.type === 'underpass' && st.crossX != null && st.crossZ != null);
    const crossing = ROUTE_STRUCTURES[index];
    const x = crossing.crossX!;
    const z = crossing.crossZ!;
    const mid = Math.round(1000 / route.step);
    const dx = x - route.x[mid];
    const dz = z - route.z[mid];
    for (let i = 0; i < route.x.length; i++) {
      route.x[i] += dx;
      route.z[i] += dz;
    }
    const network = new RoadNetwork({
      roads: [{ k: RoadKind.Major, w: 6, o: index, p: [x, z, x + 300, z] }],
      junctions: [],
    });
    const mat = new THREE.MeshStandardMaterial();
    const group = buildTexturedSideRoads(network, new RouteHeightField(route, () => false), route, 0, 2000, {
      sideMaterials: [mat, mat, mat, mat, mat, mat],
    });
    const mesh = group.children[0];
    if (!(mesh instanceof THREE.Mesh)) throw new Error('Missing crossing road');
    const pos = mesh.geometry.getAttribute('position');
    const deck = 20 + crossing.rise + VIADUCT_CLEARANCE_M + VIADUCT_DECK_M;
    expect(pos.getY(0)).toBeCloseTo(deck + 0.025, 3);
    expect(pos.getY(pos.count - 1)).toBeCloseTo(20.025, 3);
  });

  it('elevates the parallel carriageway beside the A58 cycle deck but not the motorway underneath', () => {
    const route = straightRoute(11, () => 17);
    const bridge: RouteStructure = { type: 'overroad', s0: 9877, s1: 9960, rise: 6.5 };
    applyStructures(route, [bridge]);
    const z = route.z[9920 / route.step];
    const network = new RoadNetwork({
      roads: [
        { k: RoadKind.Paved, w: 5.4, p: [7, z - 25, 7, z + 25] },
        { k: RoadKind.Major, w: 8, p: [-25, z, 25, z] },
      ],
      junctions: [],
    });
    const mat = new THREE.MeshStandardMaterial();
    const field = new RouteHeightField(route, s => isOnDeck([bridge], s));
    const group = buildTexturedSideRoads(network, field, route, 9800, 10000, {
      sideMaterials: [mat, mat, mat, mat, mat, mat],
    });
    expect(group.children).toHaveLength(2);
    const heights = group.children.map(mesh => {
      if (!(mesh instanceof THREE.Mesh)) throw new Error('Missing carriageway mesh');
      return mesh.geometry.getAttribute('position').getY(0);
    });
    expect(Math.max(...heights)).toBeCloseTo(23.475);
    expect(Math.min(...heights)).toBeCloseTo(17.025);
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

  it('places underpass banners facing approaching riders above viaduct clearance for both straight and skewed decks', () => {
    const route = straightRoute(2, () => 20);
    const sample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
    sampleRoute(route, 1000, sample);

    // Route heads due north (0, -1); test both orientations of a skewed viaduct crossing
    for (const [dirX, dirZ] of [
      [1, 0],
      [-1, 0],
      [Math.SQRT1_2, Math.SQRT1_2],
    ] as const) {
      const st: RouteStructure = {
        type: 'underpass',
        s0: 980,
        s1: 1020,
        rise: -2.5,
        crossX: sample.x,
        crossZ: sample.z,
        dirX,
        dirZ,
      };
      const p = computeViaductBannerPlacement(route, st);
      const routeDirX = Math.sin(sample.heading);
      const routeDirZ = -Math.cos(sample.heading);

      // Outward normal must face back toward approaching cyclists
      expect(p.normalX * routeDirX + p.normalZ * routeDirZ).toBeLessThan(-0.3);
      // Banner must sit on the approaching side of the crossing (z > crossZ when heading north)
      expect(p.z).toBeGreaterThan(sample.z);
      // Bottom of banner must stay at or above the viaduct clearance height above the dipped road
      const roadLow = sample.ground + st.rise;
      expect(p.y - p.height / 2).toBeCloseTo(roadLow + VIADUCT_CLEARANCE_M, 2);
      // rotY aligns local +Z with (normalX, normalZ)
      expect(Math.sin(p.rotY)).toBeCloseTo(p.normalX, 5);
      expect(Math.cos(p.rotY)).toBeCloseTo(p.normalZ, 5);
    }
  });

  it('creates a rippled cloth banner geometry with non-zero Z displacement', () => {
    const geo = createDrapedBannerGeometry(5.2, 2.2, 1);
    const pos = geo.getAttribute('position');
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      minZ = Math.min(minZ, pos.getZ(i));
      maxZ = Math.max(maxZ, pos.getZ(i));
    }
    expect(maxZ - minZ).toBeGreaterThan(0.03);
    expect(geo.getAttribute('normal').count).toBe(pos.count);
  });

  it('winds triangulated water polygons upward (+Y) so canal surfaces never invert normals', () => {
    const contour = [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(20, 0),
      new THREE.Vector2(20, 10),
      new THREE.Vector2(0, 10),
    ];
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    const pos: number[] = [];
    for (const c of contour) pos.push(c.x, 15, c.y);
    const idx: number[] = [];
    for (const t of tris) idx.push(t[0], t[2], t[1]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const norm = geo.getAttribute('normal');
    for (let i = 0; i < norm.count; i++) {
      expect(norm.getY(i)).toBeGreaterThan(0.99);
    }
  });
});
