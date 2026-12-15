import * as THREE from 'three';
import rawWarmup from './data/onyva27-warmup-bgt.json';
import routeBuildings from './data/onyva27-buildings.json';
import { biomeAt, ROUTE_ENV } from './environment.ts';
import { createDutchBuildingMaterials, createFarmShedTexture, getFoliageResources } from './environmentPolish.ts';
import { RoadKind } from './roads.ts';
import { nearbyCrownHeight } from './roadside.ts';
import type { RoadMaterialPalette } from './roadSurface.ts';
import type { Route } from './route.ts';
import type { RouteHeightField } from './terrain.ts';

export const WARMUP_BGT_MAX_S: number = (rawWarmup as RawWarmupBgt).maxS;

const SURF_ASPHALT = 0;
const SURF_FIETSPAD = 1;
const SURF_KLINKERS = 2;
const SURF_CONCRETE = 3;
const SURF_GRAVEL = 4;
const SURF_FOOTPATH = 5;

interface RawBgtRoad {
  s: number;
  l?: number;
  p: number[];
  h?: number[][];
}

interface RawBgtIsland {
  p: number[];
}

interface RawBgtBuilding {
  h: number;
  p: number[];
}

interface RawWarmupBgt {
  maxS: number;
  roads: RawBgtRoad[];
  islands: RawBgtIsland[];
  buildings: RawBgtBuilding[];
  /** [x, z, scale, kind] where kind: 0 = deciduous park/oak, 1 = pine */
  trees: Array<[number, number, number, number]>;
}

const data = rawWarmup as RawWarmupBgt;
const buildings = [...data.buildings, ...routeBuildings];
const buildingCells = new Map<number, THREE.Box2[]>();
const cellKey = (x: number, z: number) => x * 65536 + z;
for (const { p } of buildings) {
  const box = new THREE.Box2().setFromPoints(flatToVec2(p));
  for (let x = Math.floor(box.min.x / 64); x <= Math.floor(box.max.x / 64); x++) {
    for (let z = Math.floor(box.min.y / 64); z <= Math.floor(box.max.y / 64); z++) {
      const key = cellKey(x, z);
      const list = buildingCells.get(key);
      if (list) list.push(box);
      else buildingCells.set(key, [box]);
    }
  }
}

export function nearBuilding(x: number, z: number, margin: number): boolean {
  for (let i = Math.floor((x - margin) / 64); i <= Math.floor((x + margin) / 64); i++) {
    for (let j = Math.floor((z - margin) / 64); j <= Math.floor((z + margin) / 64); j++) {
      const list = buildingCells.get(cellKey(i, j));
      if (list?.some(b => x >= b.min.x - margin && x <= b.max.x + margin &&
        z >= b.min.y - margin && z <= b.max.y + margin)) return true;
    }
  }
  return false;
}

function flatToVec2(ring: readonly number[]): THREE.Vector2[] {
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i + 1 < ring.length; i += 2) {
    pts.push(new THREE.Vector2(ring[i], ring[i + 1]));
  }
  return pts;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build route-wide BGT buildings and survey-grade warmup geometry (s = 0..6750 m):
 * - Exact BGT road/intersection/park-path polygons (`wegdeel`) with PBR textures
 * - Exact BGT traffic islands (`verkeerseiland`) with raised curbs & grass
 * - Simplified BGT footprints (`pand`), with estimated heights and Street View-inspired materials
 * - Exact BGT park & street trees (`boom`) rendered with organic multi-cluster canopies
 */
export function buildWarmupBgtScenery(
  route: Route,
  heightField: RouteHeightField,
  palette: RoadMaterialPalette,
): THREE.Group {
  const group = new THREE.Group();
  const fallbackEle = route.groundEle[0];

  // PDOK BGT onbegroeidterreindeel (open verharding), not part of the wegdeel road layer.
  const square = new THREE.BufferGeometry();
  const corners = [71.345, 26.31, 59.507, 43.594, 76.648, 55.42, 88.606, 38.303];
  const vertices: number[] = [];
  for (let i = 0; i < corners.length; i += 2) vertices.push(corners[i], fallbackEle, corners[i + 1]);
  square.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  square.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 9, 0, 9, 5, 0, 5], 2));
  square.setIndex([0, 1, 2, 0, 2, 3]);
  square.computeVertexNormals();
  const pavers = palette.materials[palette.indexByKey.klinkers].clone();
  pavers.color.setHex(0xd6dacb);
  const paving = new THREE.Mesh(square, pavers);
  paving.receiveShadow = true;
  group.add(paving);

  const surfaceHeight = (x: number, z: number, level: number, lift: number): number => {
    const ni = heightField.nearestIndex(x, z);
    if (level > 0) return heightField.groundAtIndex(ni, fallbackEle) + 5.5 + lift;
    const y = heightField.sideSurfaceAt(x, z, ni, fallbackEle) + lift;
    // Never let a ground-level BGT vertex rise above the main road surface near the route centerline
    if (ni >= 0) {
      const distToRoute = Math.hypot(x - route.x[ni], z - route.z[ni]);
      if (distToRoute < 8.5) {
        return Math.min(y, route.ele[ni] - 0.045);
      }
    }
    return y;
  };

  // 1. Exact 1:500 BGT wegdeel polygons (roads, square intersections, park paths, parking bays)
  const surfBuckets = new Map<number, { pos: number[]; uv: number[]; idx: number[] }>();
  for (const sCode of [SURF_ASPHALT, SURF_FIETSPAD, SURF_KLINKERS, SURF_CONCRETE, SURF_GRAVEL, SURF_FOOTPATH]) {
    surfBuckets.set(sCode, { pos: [], uv: [], idx: [] });
  }

  for (const road of data.roads) {
    // Skip elevated BGT slabs without ramps/piers; bridges & viaducts are built by structureMeshes.ts
    if ((road.l ?? 0) > 0) continue;
    const contour = flatToVec2(road.p);
    if (contour.length < 3) continue;
    const holes = (road.h ?? []).map(flatToVec2).filter((h) => h.length >= 3);
    const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
    if (tris.length === 0) continue;

    const allPts: THREE.Vector2[] = [...contour];
    for (const h of holes) allPts.push(...h);

    const bucket = surfBuckets.get(road.s) ?? surfBuckets.get(SURF_ASPHALT)!;
    const level = road.l ?? 0;
    // Slight vertical layering: klinkers/fietspad/asphalt sit just below main cambered crown (-0.035..+0.025)
    // so the main road's CROW markings stay crisp on straightaways while intersections & park paths show cleanly
    const lift =
      road.s === SURF_FOOTPATH || road.s === SURF_GRAVEL
        ? -0.025
        : road.s === SURF_FIETSPAD || road.s === SURF_KLINKERS
          ? -0.012
          : -0.02;

    const base = bucket.pos.length / 3;
    const uvScale = road.s === SURF_KLINKERS ? 6 : 10;
    for (const pt of allPts) {
      const y = surfaceHeight(pt.x, pt.y, level, lift);
      bucket.pos.push(pt.x, y, pt.y);
      bucket.uv.push(pt.x / uvScale, pt.y / uvScale);
    }
    for (const [a, b, c] of tris) {
      // Flip winding for upward-facing (+Y) normal in (x, z)
      bucket.idx.push(base + a, base + c, base + b);
    }
  }

  const surfMatMap: Record<number, THREE.Material> = {
    [SURF_ASPHALT]: palette.sideMaterials[RoadKind.Paved],
    [SURF_FIETSPAD]: palette.sideMaterials[RoadKind.Cycle],
    [SURF_KLINKERS]: palette.materials[palette.indexByKey.klinkers],
    [SURF_CONCRETE]: palette.materials[palette.indexByKey.concrete],
    [SURF_GRAVEL]: palette.sideMaterials[RoadKind.Unpaved],
    [SURF_FOOTPATH]: palette.sideMaterials[RoadKind.Foot],
  };

  for (const [sCode, b] of surfBuckets.entries()) {
    if (b.idx.length === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
    geo.setIndex(b.idx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, surfMatMap[sCode]);
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // 2. BGT verkeerseiland with raised curbs and paved signal refuges.
  const islandCapPos: number[] = [];
  const islandCapIdx: number[] = [];
  const refugeIdx: number[] = [];
  const islandUv: number[] = [];
  const islandWallPos: number[] = [];
  const islandWallIdx: number[] = [];
  const islandH = 0.14;

  for (const isl of data.islands) {
    const contour = flatToVec2(isl.p);
    if (contour.length < 3) continue;
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    if (tris.length === 0) continue;

    const base = islandCapPos.length / 3;
    const station = heightField.nearestIndex(contour[0].x, contour[0].y) * route.step;
    const cap = station >= 2315 && station <= 2351 ? refugeIdx : islandCapIdx;
    const ys = contour.map((pt) => surfaceHeight(pt.x, pt.y, 0, 0));
    for (let i = 0; i < contour.length; i++) {
      islandCapPos.push(contour[i].x, ys[i] + islandH, contour[i].y);
      islandUv.push(contour[i].x / 3.2, contour[i].y / 3.2);
    }
    for (const [a, b, c] of tris) {
      cap.push(base + a, base + c, base + b);
    }

    // Curb rim around island perimeter
    for (let i = 0; i < contour.length; i++) {
      const j = (i + 1) % contour.length;
      const wb = islandWallPos.length / 3;
      islandWallPos.push(
        contour[i].x, ys[i] - 0.02, contour[i].y,
        contour[j].x, ys[j] - 0.02, contour[j].y,
        contour[j].x, ys[j] + islandH, contour[j].y,
        contour[i].x, ys[i] + islandH, contour[i].y,
      );
      islandWallIdx.push(wb, wb + 1, wb + 2, wb, wb + 2, wb + 3);
    }
  }

  if (islandCapIdx.length || refugeIdx.length) {
    const capGeo = new THREE.BufferGeometry();
    capGeo.setAttribute('position', new THREE.Float32BufferAttribute(islandCapPos, 3));
    capGeo.setAttribute('uv', new THREE.Float32BufferAttribute(islandUv, 2));
    capGeo.setIndex([...islandCapIdx, ...refugeIdx]);
    capGeo.addGroup(0, islandCapIdx.length, 0);
    capGeo.addGroup(islandCapIdx.length, refugeIdx.length, 1);
    capGeo.computeVertexNormals();
    const capMesh = new THREE.Mesh(
      capGeo,
      [new THREE.MeshLambertMaterial({ color: 0x5c8244, side: THREE.DoubleSide }), pavers],
    );
    capMesh.receiveShadow = true;

    const wallGeo = new THREE.BufferGeometry();
    wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(islandWallPos, 3));
    wallGeo.setIndex(islandWallIdx);
    wallGeo.computeVertexNormals();
    const wallMesh = new THREE.Mesh(
      wallGeo,
      new THREE.MeshStandardMaterial({ color: 0xb8bec6, roughness: 0.88, side: THREE.DoubleSide }),
    );
    wallMesh.receiveShadow = true;
    group.add(capMesh, wallMesh);
  }

  const randBuildings = mulberry32(4141);
  const batches = new Map<number, RawBgtBuilding[]>();
  for (const building of buildings) {
    const ni = heightField.nearestIndex(building.p[0], building.p[1]);
    const key = Math.floor(ni * route.step / 1500);
    const batch = batches.get(key);
    if (batch) batch.push(building);
    else batches.set(key, [building]);
  }
  const materials = createDutchBuildingMaterials();
  const shedMat = new THREE.MeshLambertMaterial({ map: createFarmShedTexture(), side: THREE.DoubleSide });
  for (const batch of batches.values()) {
    addBuildings(group, batch, heightField, route, materials, shedMat, randBuildings);
  }
  addWarmupTrees(group, route, heightField, mulberry32(4141));
  return group;
}

/** Split a mostly rectangular footprint into two roof slopes without roofing over recesses. */
export function gableSlopes(contour: THREE.Vector2[], hall: boolean) {
  let axis = new THREE.Vector2();
  for (let i = 0; i < contour.length; i++) {
    const edge = contour[(i + 1) % contour.length].clone().sub(contour[i]);
    if (edge.lengthSq() > axis.lengthSq()) axis = edge;
  }
  axis.normalize();
  const cross = new THREE.Vector2(-axis.y, axis.x);
  const along = contour.map(p => p.dot(axis));
  const across = contour.map(p => p.dot(cross));
  const length = Math.max(...along) - Math.min(...along);
  const width = Math.max(...across) - Math.min(...across);
  if (width < 1 || Math.abs(THREE.ShapeUtils.area(contour)) < 0.74 * length * width) return null;
  const mid = Math.min(...across) + width / 2;
  const rise = Math.min(3.6, width * (hall ? 0.18 : 0.39));
  const height = (p: THREE.Vector2) => rise * Math.max(0, 1 - 2 * Math.abs(p.dot(cross) - mid) / width);
  const slopes: THREE.Vector2[][] = [[], []];
  let crossings = 0;
  for (let i = 0; i < contour.length; i++) {
    const j = (i + 1) % contour.length;
    const a = across[i] - mid;
    const b = across[j] - mid;
    if (Math.abs(a) < 0.001) return null;
    slopes[a < 0 ? 0 : 1].push(contour[i]);
    if (a * b < 0) {
      const ridge = contour[i].clone().lerp(contour[j], a / (a - b));
      slopes[0].push(ridge);
      slopes[1].push(ridge);
      crossings++;
    }
  }
  // Multiple disconnected pieces on one side need a different roof structure.
  return crossings === 2 ? { slopes, height, axis, cross } : null;
}

function addBuildings(
  group: THREE.Group,
  batch: RawBgtBuilding[],
  heightField: RouteHeightField,
  route: Route,
  bldgMats: ReturnType<typeof createDutchBuildingMaterials>,
  shedMat: THREE.Material,
  rand: () => number,
): void {
  const wallPos: number[] = [];
  const wallUv: number[] = [];
  const wallCol: number[] = [];
  const wallIdx: number[] = [];
  const roofPos: number[] = [];
  const roofUv: number[] = [];
  const roofCol: number[] = [];
  const roofIdx: number[] = [];

  const shedPos: number[] = [];
  const shedUv: number[] = [];
  const shedIdx: number[] = [];
  // Warm Brabant brick & stucco tints (multiplied onto the neutral brick+window facade texture)
  const brickPalette = [0x966851, 0xb48972, 0x82594b, 0xae8065, 0xd4c2aa, 0xa89888];
  const roofPalette = [0x4c566a, 0x5c6878, 0xa8523a, 0x8a4636, 0x434f60];
  const tmpCol = new THREE.Color();

  for (const bldg of batch) {
    const contour = flatToVec2(bldg.p);
    if (contour.length < 3) continue;
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    if (tris.length === 0) continue;

    let cx = 0;
    let cz = 0;
    for (const pt of contour) {
      cx += pt.x;
      cz += pt.y;
    }
    cx /= contour.length;
    cz /= contour.length;

    const ni = heightField.nearestIndex(cx, cz);
    const groundY = heightField.groundAtIndex(ni, route.groundEle[0]) - 0.22;
    const station = ni * route.step;
    const rural = station > WARMUP_BGT_MAX_S && biomeAt(ROUTE_ENV, station) !== 'urban';
    const hall = bldg.h >= 9;
    // The two-storey house beyond the driveways at 7 Lopensestraat.
    const lopenseHouse = Math.hypot(cx + 7497, cz + 8683) < 3;
    const heersdijk = Math.hypot(cx + 7446, cz + 5488) < 2 && contour.length === 14;
    const pallande = Math.hypot(cx + 7179, cz + 7052) < 2;
    const mousten = Math.hypot(cx + 11196, cz + 6541) < 2;
    const farm = heersdijk || pallande || mousten;
    const eaves = farm ? 3.25 : rural && !lopenseHouse ? (hall ? 4.6 : Math.min(3.7, bldg.h)) : bldg.h;
    const eaveY = groundY + eaves;
    const plaster = heersdijk || (Math.abs(station - 24755) < 15 && bldg.h === 7.4);
    const wallColorHex = plaster ? 0xfff8ee : lopenseHouse ? 0xbba58d :
      pallande || mousten ? 0x765849 : brickPalette[Math.floor(rand() * brickPalette.length)];
    tmpCol.setHex(wallColorHex);

    // Pick one full-width bay on the frontage nearest the route, never an upper floor.
    let frontage = -1;
    let closest = Infinity;
    if (!hall && ni >= 0 && bldg.h > 3.2) {
      for (let i = 0; i < contour.length; i++) {
        const p = contour[i], q = contour[(i + 1) % contour.length];
        if (p.distanceTo(q) < 4) continue;
        const d = Math.hypot((p.x + q.x) / 2 - route.x[ni], (p.y + q.y) / 2 - route.z[ni]);
        if (d < closest) {
          closest = d;
          frontage = i;
        }
      }
    }

    for (let i = 0; i < contour.length; i++) {
      const p = contour[i], q = contour[(i + 1) % contour.length];
      const edgeLen = p.distanceTo(q);
      const uLen = Math.max(1, Math.round(edgeLen / (hall ? 26 : 5.4)));
      const vLen = hall ? 1 : Math.round(eaves / 3.0);
      const u = edgeLen < (hall ? 8 : 2.8) ? (hall ? 0.06 : 0.09) : uLen;
      for (let floor = 0; floor < vLen; floor++) {
        const bottom = groundY + floor * eaves / vLen;
        const top = groundY + (floor + 1) * eaves / vLen;
        const door = floor === 0 && i === frontage;
        const split = door && u > 1 ? p.clone().lerp(q, 1 / u) : q;
        for (let bay = 0; bay < (split === q ? 1 : 2); bay++) {
          const a = bay ? split : p, b = bay ? q : split;
          const positions = hall ? shedPos : wallPos;
          const wb = positions.length / 3;
          positions.push(a.x, bottom, a.y, b.x, bottom, b.y, b.x, top, b.y, a.x, top, a.y);
          const v = door && !bay ? 0.5 : 0;
          const endV = hall ? 1 : v + 0.5;
          const repeat = bay ? u - 1 : door ? 1 : u;
          (hall ? shedUv : wallUv).push(0, v, repeat, v, repeat, endV, 0, endV);
          (hall ? shedIdx : wallIdx).push(wb, wb + 1, wb + 2, wb, wb + 2, wb + 3);
          if (hall) continue;
          for (let k = 0; k < 4; k++) {
            const shade = k < 2 && floor === 0 ? 0.74 : k >= 2 && floor === vLen - 1 ? 0.78 : 1;
            wallCol.push(tmpCol.r * shade, tmpCol.g * shade, tmpCol.b * shade);
          }
        }
      }
    }

    const roofColorHex = farm ? 0x49443e : hall || plaster ? 0x505963 : lopenseHouse ? 0x994f39 : roofPalette[Math.floor(rand() * roofPalette.length)];
    tmpCol.setHex(roofColorHex);
    const winding = Math.sign(THREE.ShapeUtils.area(contour));
    // Heersdijk's two rear wings cross the main ridge; split along surveyed recesses.
    const outlines = heersdijk
      ? [contour.slice(0, 6), contour.slice(6, 10), [contour[0], contour[5], contour[6], ...contour.slice(9)]]
      : [contour];
    const gables = rural || farm || contour.length === 4 ? outlines.map(outline => gableSlopes(outline, hall)) : [];
    if (gables.length && gables.every(gable => gable !== null)) {
      const brick = new THREE.Color(wallColorHex);
      for (const gable of gables) for (const slope of gable.slopes) {
        const base = roofPos.length / 3;
        for (const pt of slope) {
          roofPos.push(pt.x, eaveY + gable.height(pt), pt.y);
          roofUv.push(pt.dot(gable.axis) / 2.4, pt.dot(gable.cross) / 2.4);
          roofCol.push(tmpCol.r, tmpCol.g, tmpCol.b);
        }
        for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(slope, [])) {
          roofIdx.push(base + a, base + c, base + b);
        }
        for (let i = 0; i < slope.length; i++) {
          const p = slope[i], q = slope[(i + 1) % slope.length];
          if (!contour.includes(p) && !contour.includes(q)) continue;
          const hp = gable.height(p), hq = gable.height(q);
          if (Math.max(hp, hq) < 0.001) continue;
          const pos = hall ? shedPos : wallPos;
          const idx = hall ? shedIdx : wallIdx;
          const w = pos.length / 3;
          pos.push(p.x, eaveY, p.y, q.x, eaveY, q.y, q.x, eaveY + hq, q.y, p.x, eaveY + hp, p.y);
          // Sample only unbroken brick below the sills or corrugation above the shed doors.
          const v = hall ? 0.74 : 0.02;
          const scale = hall ? 0.06 : 0.03;
          (hall ? shedUv : wallUv).push(0, v, 1, v, 1, v + hq * scale, 0, v + hp * scale);
          if (hq > 0.001) idx.push(w, w + 1, w + 2);
          if (hp > 0.001) idx.push(w, w + 2, w + 3);
          if (!hall) for (let k = 0; k < 4; k++) wallCol.push(brick.r, brick.g, brick.b);
        }
      }
    } else if ((rural || !hall) && contour.length <= 12 && contour.every((p, i) => {
      const q = contour[(i + 1) % contour.length];
      return ((q.x - p.x) * (cz - p.y) - (q.y - p.y) * (cx - p.x)) * winding >= 0;
    })) {
      const peakY = eaveY + Math.min(3.2, bldg.h * 0.48);
      const peakIdx = roofPos.length / 3;
      roofPos.push(cx, peakY, cz);
      roofUv.push(cx / 2.4, cz / 2.4);
      roofCol.push(tmpCol.r * 1.06, tmpCol.g * 1.06, tmpCol.b * 1.06);
      const base = roofPos.length / 3;
      for (const pt of contour) {
        roofPos.push(pt.x, eaveY, pt.y);
        roofUv.push(pt.x / 2.4, pt.y / 2.4);
        roofCol.push(tmpCol.r * 0.9, tmpCol.g * 0.9, tmpCol.b * 0.9);
      }
      for (let i = 0; i < contour.length; i++) {
        const j = (i + 1) % contour.length;
        roofIdx.push(peakIdx, base + j, base + i);
      }
    } else {
      const base = roofPos.length / 3;
      for (const pt of contour) {
        roofPos.push(pt.x, eaveY, pt.y);
        roofUv.push(pt.x / 3.0, pt.y / 3.0);
        roofCol.push(tmpCol.r, tmpCol.g, tmpCol.b);
      }
      for (const [a, b, c] of tris) {
        roofIdx.push(base + a, base + c, base + b);
      }
    }
  }

  if (shedIdx.length > 0) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(shedPos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(shedUv, 2));
    geo.setIndex(shedIdx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, shedMat);
    mesh.castShadow = mesh.receiveShadow = true;
    group.add(mesh);
  }
  if (wallIdx.length > 0) {
    const wGeo = new THREE.BufferGeometry();
    wGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
    wGeo.setAttribute('uv', new THREE.Float32BufferAttribute(wallUv, 2));
    wGeo.setAttribute('color', new THREE.Float32BufferAttribute(wallCol, 3));
    wGeo.setIndex(wallIdx);
    wGeo.computeVertexNormals();
    const wMesh = new THREE.Mesh(wGeo, bldgMats.wallMat);
    wMesh.castShadow = true;
    wMesh.receiveShadow = true;

    group.add(wMesh);
  }
  if (roofIdx.length > 0) {
    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
    rGeo.setAttribute('uv', new THREE.Float32BufferAttribute(roofUv, 2));
    rGeo.setAttribute('color', new THREE.Float32BufferAttribute(roofCol, 3));
    rGeo.setIndex(roofIdx);
    rGeo.computeVertexNormals();
    const rMesh = new THREE.Mesh(rGeo, bldgMats.roofMat);
    rMesh.castShadow = true;
    rMesh.receiveShadow = true;
    group.add(rMesh);
  }
}

function addWarmupTrees(group: THREE.Group, route: Route, heightField: RouteHeightField, rand: () => number): void {
  // 4. Real BGT park & avenue trees: alpha-tested leaf-card canopies + forked bark trunks
  const cells = new Map<number, RawWarmupBgt['trees']>();
  for (const tree of data.trees) {
    const key = Math.floor(heightField.nearestIndex(tree[0], tree[1]) * route.step / 850);
    const cell = cells.get(key);
    if (cell) cell.push(tree);
    else cells.set(key, [tree]);
  }
  for (const trees of cells.values()) {
    addTreeCell(group, trees, route, heightField, rand);
  }
}

function addTreeCell(
  group: THREE.Group,
  trees: RawWarmupBgt['trees'],
  route: Route,
  heightField: RouteHeightField,
  rand: () => number,
): void {
  const fallbackEle = route.groundEle[0];
  const tmpCol = new THREE.Color();
  const deciduous = trees.filter((t) => t[3] === 0);
  const pines = trees.filter((t) => t[3] === 1);
  const dummy = new THREE.Object3D();
  const foliage = getFoliageResources();

  if (deciduous.length > 0) {
    const trunks = new THREE.InstancedMesh(foliage.oakTrunkGeo, foliage.barkMat, deciduous.length);
    const canopies = new THREE.InstancedMesh(foliage.oakCanopyGeo, foliage.oakLeafMat, deciduous.length);
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    canopies.castShadow = true;
    canopies.receiveShadow = true;

    for (let i = 0; i < deciduous.length; i++) {
      const [x, z, scale] = deciduous[i];
      const y = heightField.heightAt(x, z, fallbackEle);
      const yaw = rand() * Math.PI * 2;
      const natural = scale * (0.95 + rand() * 0.25);
      const height = nearbyCrownHeight(x, z);
      const s = height === undefined ? natural : THREE.MathUtils.clamp(height / 10, 0.7, 2.1);

      dummy.position.set(x, y, z);
      dummy.rotation.set(0, yaw, 0);
      const park = heightField.nearestIndex(x, z) * route.step < 1211;
      const variation = 0.92 + rand() * 0.2;
      const vertical = height === undefined ? s * variation * (park ? 1.28 : 1) : s * 1.1;
      dummy.scale.set(s, vertical, s);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      if (park) {
        dummy.scale.x *= 1.72;
        dummy.scale.z *= 1.72;
        dummy.updateMatrix();
      }
      canopies.setMatrixAt(i, dummy.matrix);

      // Rich natural summer/early-autumn Brabant oak/beech foliage tint variation
      tmpCol.setHSL(0.24 + rand() * 0.08, 0.36 + rand() * 0.16, 0.42 + rand() * 0.14);
      if (park) tmpCol.multiplyScalar(0.52);
      canopies.setColorAt(i, tmpCol);
    }

    trunks.instanceMatrix.needsUpdate = true;
    canopies.instanceMatrix.needsUpdate = true;
    if (canopies.instanceColor) canopies.instanceColor.needsUpdate = true;
    group.add(trunks, canopies);
  }

  if (pines.length > 0) {
    const pTrunks = new THREE.InstancedMesh(foliage.pineTrunkGeo, foliage.barkMat, pines.length);
    const pCanopies = new THREE.InstancedMesh(foliage.pineCanopyGeo, foliage.pineLeafMat, pines.length);
    pTrunks.castShadow = true;
    pCanopies.castShadow = true;

    for (let i = 0; i < pines.length; i++) {
      const [x, z, scale] = pines[i];
      const y = heightField.heightAt(x, z, fallbackEle);
      const yaw = rand() * Math.PI * 2;
      const s = scale * (0.9 + rand() * 0.25);

      dummy.position.set(x, y, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      pTrunks.setMatrixAt(i, dummy.matrix);
      pCanopies.setMatrixAt(i, dummy.matrix);

      tmpCol.setHSL(0.32 + rand() * 0.05, 0.34 + rand() * 0.12, 0.30 + rand() * 0.1);
      pCanopies.setColorAt(i, tmpCol);
    }

    pTrunks.instanceMatrix.needsUpdate = true;
    pCanopies.instanceMatrix.needsUpdate = true;
    if (pCanopies.instanceColor) pCanopies.instanceColor.needsUpdate = true;
    group.add(pTrunks, pCanopies);
  }

  // Ground-contact AO shadow discs under all BGT warmup trees + woodland underbrush around outer trunks
  const allBgtTrees = [...deciduous, ...pines];
  if (allBgtTrees.length > 0) {
    const shadowInst = new THREE.InstancedMesh(foliage.treeShadowGeo, foliage.treeShadowMat, allBgtTrees.length);
    const shrubCoords: Array<[number, number, number, number]> = [];
    for (let i = 0; i < allBgtTrees.length; i++) {
      const [x, z, scale] = allBgtTrees[i];
      const y = heightField.heightAt(x, z, fallbackEle);
      dummy.position.set(x, y + 0.06, z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(scale * 1.15, 1, scale * 1.15);
      dummy.updateMatrix();
      shadowInst.setMatrixAt(i, dummy.matrix);

      // Cluster lush woodland shrubs around trees away from the road edge
      const ni = heightField.nearestIndex(x, z);
      const dRoad = ni >= 0 ? Math.hypot(x - route.x[ni], z - route.z[ni]) : 99;
      if (dRoad > 6.2 && rand() > 0.35) {
        shrubCoords.push([x + (rand() - 0.5) * 2.4, y, z + (rand() - 0.5) * 2.4, 0.85 + rand() * 0.85]);
      }
    }
    shadowInst.instanceMatrix.needsUpdate = true;
    group.add(shadowInst);

    if (shrubCoords.length > 0) {
      const shrubInst = new THREE.InstancedMesh(foliage.shrubCanopyGeo, foliage.oakLeafMat, shrubCoords.length);
      for (let i = 0; i < shrubCoords.length; i++) {
        const [sx, sy, sz, sc] = shrubCoords[i];
        dummy.position.set(sx, sy, sz);
        dummy.rotation.set(0, rand() * Math.PI * 2, 0);
        dummy.scale.set(sc * 1.15, sc * 0.85, sc * 1.15);
        dummy.updateMatrix();
        shrubInst.setMatrixAt(i, dummy.matrix);
        tmpCol.setHSL(0.24 + rand() * 0.07, 0.34, 0.28 + rand() * 0.12);
        shrubInst.setColorAt(i, tmpCol);
      }
      shrubInst.instanceMatrix.needsUpdate = true;
      if (shrubInst.instanceColor) shrubInst.instanceColor.needsUpdate = true;
      group.add(shrubInst);
    }
  }
}
