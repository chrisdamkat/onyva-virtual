import * as THREE from 'three';
import rawWarmup from './data/onyva27-warmup-bgt.json';
import { RoadKind } from './roads.ts';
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
 * Build survey-grade 1:500 PDOK BGT geometry for the warmup section (s = 0..6750 m):
 * - Exact BGT road/intersection/park-path polygons (`wegdeel`) with PBR textures
 * - Exact BGT traffic islands (`verkeerseiland`) with raised curbs & grass
 * - Exact BGT building footprints (`pand`) with Brabant brick walls & pitched roofs
 * - Exact BGT park & street trees (`boom`) rendered with organic multi-cluster canopies
 */
export function buildWarmupBgtScenery(
  route: Route,
  heightField: RouteHeightField,
  palette: RoadMaterialPalette,
): THREE.Group {
  const group = new THREE.Group();
  const fallbackEle = route.groundEle[0];

  const surfaceHeight = (x: number, z: number, level: number, lift: number): number => {
    const ni = heightField.nearestIndex(x, z);
    if (level > 0) return heightField.groundAtIndex(ni, fallbackEle) + 5.5 + lift;
    return heightField.sideSurfaceAt(x, z, ni, fallbackEle) + lift;
  };

  // 1. Exact 1:500 BGT wegdeel polygons (roads, square intersections, park paths, parking bays)
  const surfBuckets = new Map<number, { pos: number[]; uv: number[]; idx: number[] }>();
  for (const sCode of [SURF_ASPHALT, SURF_FIETSPAD, SURF_KLINKERS, SURF_CONCRETE, SURF_GRAVEL, SURF_FOOTPATH]) {
    surfBuckets.set(sCode, { pos: [], uv: [], idx: [] });
  }

  for (const road of data.roads) {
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
    mesh.frustumCulled = false;
    group.add(mesh);
  }

  // 2. Exact BGT verkeerseiland (traffic islands) with raised curbs and park grass cap
  const islandCapPos: number[] = [];
  const islandCapIdx: number[] = [];
  const islandWallPos: number[] = [];
  const islandWallIdx: number[] = [];
  const islandH = 0.14;

  for (const isl of data.islands) {
    const contour = flatToVec2(isl.p);
    if (contour.length < 3) continue;
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    if (tris.length === 0) continue;

    const base = islandCapPos.length / 3;
    const ys = contour.map((pt) => surfaceHeight(pt.x, pt.y, 0, 0));
    for (let i = 0; i < contour.length; i++) {
      islandCapPos.push(contour[i].x, ys[i] + islandH, contour[i].y);
    }
    for (const [a, b, c] of tris) {
      islandCapIdx.push(base + a, base + c, base + b);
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

  if (islandCapIdx.length > 0) {
    const capGeo = new THREE.BufferGeometry();
    capGeo.setAttribute('position', new THREE.Float32BufferAttribute(islandCapPos, 3));
    capGeo.setIndex(islandCapIdx);
    capGeo.computeVertexNormals();
    const capMesh = new THREE.Mesh(
      capGeo,
      new THREE.MeshLambertMaterial({ color: 0x5c8244, side: THREE.DoubleSide }),
    );
    capMesh.frustumCulled = false;

    const wallGeo = new THREE.BufferGeometry();
    wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(islandWallPos, 3));
    wallGeo.setIndex(islandWallIdx);
    wallGeo.computeVertexNormals();
    const wallMesh = new THREE.Mesh(
      wallGeo,
      new THREE.MeshStandardMaterial({ color: 0xb8bec6, roughness: 0.88, side: THREE.DoubleSide }),
    );
    wallMesh.frustumCulled = false;
    group.add(capMesh, wallMesh);
  }

  // 3. Exact 1:500 BGT pand buildings (real footprints, Brabant brick walls + pitched/flat roofs)
  const wallPos: number[] = [];
  const wallCol: number[] = [];
  const wallIdx: number[] = [];
  const roofPos: number[] = [];
  const roofCol: number[] = [];
  const roofIdx: number[] = [];

  const rand = mulberry32(4141);
  const brickPalette = [0x8e4a38, 0x9c5942, 0x7a4236, 0xa86b51, 0xb89e82, 0x7c6e62];
  const roofPalette = [0x3b4252, 0x475569, 0x8a3d2a, 0x6e3528, 0x334155];
  const tmpCol = new THREE.Color();

  for (const bldg of data.buildings) {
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
    const groundY = heightField.groundAtIndex(ni, fallbackEle) - 0.12;
    const eaveY = groundY + bldg.h;
    const wallColorHex = brickPalette[Math.floor(rand() * brickPalette.length)];
    tmpCol.setHex(wallColorHex);

    // Extrude footprint perimeter walls
    for (let i = 0; i < contour.length; i++) {
      const j = (i + 1) % contour.length;
      const wb = wallPos.length / 3;
      wallPos.push(
        contour[i].x, groundY, contour[i].y,
        contour[j].x, groundY, contour[j].y,
        contour[j].x, eaveY, contour[j].y,
        contour[i].x, eaveY, contour[i].y,
      );
      for (let k = 0; k < 4; k++) {
        // Subtle vertical ambient-occlusion darkening near ground
        const shade = k < 2 ? 0.84 : 1.0;
        wallCol.push(tmpCol.r * shade, tmpCol.g * shade, tmpCol.b * shade);
      }
      wallIdx.push(wb, wb + 1, wb + 2, wb, wb + 2, wb + 3);
    }

    // Roof: pitched hipped roof for houses (h <= 7.5), flat roof for large industrial/commercial halls
    const roofColorHex = roofPalette[Math.floor(rand() * roofPalette.length)];
    tmpCol.setHex(roofColorHex);
    if (bldg.h <= 7.6 && contour.length <= 12) {
      const peakY = eaveY + Math.min(2.8, bldg.h * 0.42);
      const peakIdx = roofPos.length / 3;
      roofPos.push(cx, peakY, cz);
      roofCol.push(tmpCol.r * 1.06, tmpCol.g * 1.06, tmpCol.b * 1.06);
      const base = roofPos.length / 3;
      for (const pt of contour) {
        roofPos.push(pt.x, eaveY, pt.y);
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
        roofCol.push(tmpCol.r, tmpCol.g, tmpCol.b);
      }
      for (const [a, b, c] of tris) {
        roofIdx.push(base + a, base + c, base + b);
      }
    }
  }

  if (wallIdx.length > 0) {
    const wGeo = new THREE.BufferGeometry();
    wGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
    wGeo.setAttribute('color', new THREE.Float32BufferAttribute(wallCol, 3));
    wGeo.setIndex(wallIdx);
    wGeo.computeVertexNormals();
    const wMesh = new THREE.Mesh(
      wGeo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02, side: THREE.DoubleSide }),
    );
    wMesh.frustumCulled = false;

    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
    rGeo.setAttribute('color', new THREE.Float32BufferAttribute(roofCol, 3));
    rGeo.setIndex(roofIdx);
    rGeo.computeVertexNormals();
    const rMesh = new THREE.Mesh(
      rGeo,
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.05, side: THREE.DoubleSide }),
    );
    rMesh.frustumCulled = false;
    group.add(wMesh, rMesh);
  }

  // 4. Real BGT park & avenue trees: organic 3-cluster deciduous canopies (no cartoon cones in the park!)
  const deciduous = data.trees.filter((t) => t[3] === 0);
  const pines = data.trees.filter((t) => t[3] === 1);
  const dummy = new THREE.Object3D();

  if (deciduous.length > 0) {
    const trunkGeo = new THREE.CylinderGeometry(0.13, 0.24, 4.4, 7);
    const trunkMat = new THREE.MeshLambertMaterial({ color: 0x523f2e });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, deciduous.length);

    // 3 overlapping foliage lobes per tree -> natural high-canopy Brabant oak/beech park silhouettes
    const lobeGeo = new THREE.DodecahedronGeometry(1.55, 1);
    const lobeMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const lobes = new THREE.InstancedMesh(lobeGeo, lobeMat, deciduous.length * 3);

    for (let i = 0; i < deciduous.length; i++) {
      const [x, z, scale] = deciduous[i];
      const y = heightField.heightAt(x, z, fallbackEle);
      const yaw = rand() * Math.PI * 2;
      const hue = 0.25 + rand() * 0.075;
      const sat = 0.34 + rand() * 0.14;
      const light = 0.23 + rand() * 0.1;

      dummy.position.set(x, y + 2.2 * scale, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(scale, scale, scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      // Central upper crown + two lower offset sub-crowns
      const offsets: Array<[number, number, number, number, number]> = [
        [0, 5.8, 0, 1.15, 1.08],
        [Math.cos(yaw) * 0.95, 5.05, Math.sin(yaw) * 0.95, 0.9, 0.95],
        [-Math.cos(yaw + 0.8) * 0.9, 4.85, -Math.sin(yaw + 0.8) * 0.9, 0.86, 0.9],
      ];
      for (let k = 0; k < 3; k++) {
        const [ox, oy, oz, sx, lMul] = offsets[k];
        dummy.position.set(x + ox * scale, y + oy * scale, z + oz * scale);
        dummy.rotation.set(k * 0.4, yaw + k * 1.9, 0);
        dummy.scale.set(scale * sx, scale * sx * 0.92, scale * sx);
        dummy.updateMatrix();
        const li = i * 3 + k;
        lobes.setMatrixAt(li, dummy.matrix);
        tmpCol.setHSL(hue, sat, Math.min(0.45, light * lMul));
        lobes.setColorAt(li, tmpCol);
      }
    }

    trunks.instanceMatrix.needsUpdate = true;
    lobes.instanceMatrix.needsUpdate = true;
    if (lobes.instanceColor) lobes.instanceColor.needsUpdate = true;
    trunks.frustumCulled = false;
    lobes.frustumCulled = false;
    group.add(trunks, lobes);
  }

  if (pines.length > 0) {
    const pTrunkGeo = new THREE.CylinderGeometry(0.13, 0.22, 4.0, 6);
    const pTrunkMat = new THREE.MeshLambertMaterial({ color: 0x4b3625 });
    const pTrunks = new THREE.InstancedMesh(pTrunkGeo, pTrunkMat, pines.length);

    // 2 stacked tiers per pine -> softer, more natural Scots pine silhouette
    const tierGeo = new THREE.ConeGeometry(2.0, 4.2, 8);
    const tierMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const tiers = new THREE.InstancedMesh(tierGeo, tierMat, pines.length * 2);

    for (let i = 0; i < pines.length; i++) {
      const [x, z, scale] = pines[i];
      const y = heightField.heightAt(x, z, fallbackEle);
      const yaw = rand() * Math.PI * 2;
      const hue = 0.33 + rand() * 0.04;
      const light = 0.16 + rand() * 0.07;

      dummy.position.set(x, y + 2.0 * scale, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(scale, scale, scale);
      dummy.updateMatrix();
      pTrunks.setMatrixAt(i, dummy.matrix);

      // Lower wider tier
      dummy.position.set(x, y + 4.9 * scale, z);
      dummy.scale.set(scale * 1.05, scale, scale * 1.05);
      dummy.updateMatrix();
      tiers.setMatrixAt(i * 2, dummy.matrix);
      tmpCol.setHSL(hue, 0.34, light * 0.92);
      tiers.setColorAt(i * 2, tmpCol);

      // Upper narrower tier
      dummy.position.set(x, y + 6.9 * scale, z);
      dummy.scale.set(scale * 0.76, scale * 0.9, scale * 0.76);
      dummy.updateMatrix();
      tiers.setMatrixAt(i * 2 + 1, dummy.matrix);
      tmpCol.setHSL(hue, 0.34, light * 1.08);
      tiers.setColorAt(i * 2 + 1, tmpCol);
    }

    pTrunks.instanceMatrix.needsUpdate = true;
    tiers.instanceMatrix.needsUpdate = true;
    if (tiers.instanceColor) tiers.instanceColor.needsUpdate = true;
    pTrunks.frustumCulled = false;
    tiers.frustumCulled = false;
    group.add(pTrunks, tiers);
  }

  return group;
}
