import * as THREE from 'three';
import rawWarmup from './data/onyva27-warmup-bgt.json';
import { createDutchBuildingMaterials, getFoliageResources } from './environmentPolish.ts';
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
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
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
    capMesh.receiveShadow = true;

    const wallGeo = new THREE.BufferGeometry();
    wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(islandWallPos, 3));
    wallGeo.setIndex(islandWallIdx);
    wallGeo.computeVertexNormals();
    const wallMesh = new THREE.Mesh(
      wallGeo,
      new THREE.MeshStandardMaterial({ color: 0xb8bec6, roughness: 0.88, side: THREE.DoubleSide }),
    );
    wallMesh.frustumCulled = false;
    wallMesh.receiveShadow = true;
    group.add(capMesh, wallMesh);
  }

  // 3. Exact 1:500 BGT pand buildings (real footprints, textured Brabant brick+windows & tiled roofs)
  const wallPos: number[] = [];
  const wallUv: number[] = [];
  const wallCol: number[] = [];
  const wallIdx: number[] = [];
  const roofPos: number[] = [];
  const roofUv: number[] = [];
  const roofCol: number[] = [];
  const roofIdx: number[] = [];

  const rand = mulberry32(4141);
  // Warm Brabant brick & stucco tints (multiplied onto the neutral brick+window facade texture)
  const brickPalette = [0xb06852, 0xc27c60, 0x9c5a4a, 0xc99678, 0xd4c2aa, 0xa89888];
  const roofPalette = [0x4c566a, 0x5c6878, 0xa8523a, 0x8a4636, 0x434f60];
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

    // Extrude footprint perimeter walls with metric facade UVs (3.2 m wide x 3.0 m floor height)
    for (let i = 0; i < contour.length; i++) {
      const j = (i + 1) % contour.length;
      const edgeLen = Math.hypot(contour[j].x - contour[i].x, contour[j].y - contour[i].y);
      const uLen = edgeLen / 3.2;
      const vLen = bldg.h / 3.0;
      const wb = wallPos.length / 3;
      wallPos.push(
        contour[i].x, groundY, contour[i].y,
        contour[j].x, groundY, contour[j].y,
        contour[j].x, eaveY, contour[j].y,
        contour[i].x, eaveY, contour[i].y,
      );
      wallUv.push(0, 0, uLen, 0, uLen, vLen, 0, vLen);
      for (let k = 0; k < 4; k++) {
        const shade = k < 2 ? 0.86 : 1.0;
        wallCol.push(tmpCol.r * shade, tmpCol.g * shade, tmpCol.b * shade);
      }
      wallIdx.push(wb, wb + 1, wb + 2, wb, wb + 2, wb + 3);
    }

    // Roof: pitched hipped roof for houses (h <= 7.6), flat roof for large industrial/commercial halls
    const roofColorHex = roofPalette[Math.floor(rand() * roofPalette.length)];
    tmpCol.setHex(roofColorHex);
    if (bldg.h <= 7.6 && contour.length <= 12) {
      const peakY = eaveY + Math.min(2.8, bldg.h * 0.42);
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

  if (wallIdx.length > 0) {
    const bldgMats = createDutchBuildingMaterials();
    const wGeo = new THREE.BufferGeometry();
    wGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
    wGeo.setAttribute('uv', new THREE.Float32BufferAttribute(wallUv, 2));
    wGeo.setAttribute('color', new THREE.Float32BufferAttribute(wallCol, 3));
    wGeo.setIndex(wallIdx);
    wGeo.computeVertexNormals();
    const wMesh = new THREE.Mesh(wGeo, bldgMats.wallMat);
    wMesh.frustumCulled = false;
    wMesh.castShadow = true;
    wMesh.receiveShadow = true;

    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute('position', new THREE.Float32BufferAttribute(roofPos, 3));
    rGeo.setAttribute('uv', new THREE.Float32BufferAttribute(roofUv, 2));
    rGeo.setAttribute('color', new THREE.Float32BufferAttribute(roofCol, 3));
    rGeo.setIndex(roofIdx);
    rGeo.computeVertexNormals();
    const rMesh = new THREE.Mesh(rGeo, bldgMats.roofMat);
    rMesh.frustumCulled = false;
    rMesh.castShadow = true;
    rMesh.receiveShadow = true;
    group.add(wMesh, rMesh);
  }

  // 4. Real BGT park & avenue trees: alpha-tested leaf-card canopies + forked bark trunks
  const deciduous = data.trees.filter((t) => t[3] === 0);
  const pines = data.trees.filter((t) => t[3] === 1);
  const dummy = new THREE.Object3D();
  const foliage = getFoliageResources();
  const computeSphere = (coords: ReadonlyArray<readonly number[]>, pad = 16): THREE.Sphere => {
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of coords) {
      if (x < minX) minX = x;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (z > maxZ) maxZ = z;
    }
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    return new THREE.Sphere(new THREE.Vector3(cx, fallbackEle + 4, cz), Math.hypot(maxX - cx, maxZ - cz) + pad);
  };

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
      const s = scale * (0.95 + rand() * 0.25);

      dummy.position.set(x, y, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(s, s * (0.92 + rand() * 0.2), s);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      canopies.setMatrixAt(i, dummy.matrix);

      // Rich natural summer/early-autumn Brabant oak/beech foliage tint variation
      tmpCol.setHSL(0.24 + rand() * 0.08, 0.36 + rand() * 0.16, 0.42 + rand() * 0.14);
      canopies.setColorAt(i, tmpCol);
    }

    trunks.instanceMatrix.needsUpdate = true;
    canopies.instanceMatrix.needsUpdate = true;
    if (canopies.instanceColor) canopies.instanceColor.needsUpdate = true;
    const decSphere = computeSphere(deciduous);
    trunks.boundingSphere = decSphere.clone();
    canopies.boundingSphere = decSphere.clone();
    trunks.frustumCulled = true;
    canopies.frustumCulled = true;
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
    const pineSphere = computeSphere(pines);
    pTrunks.boundingSphere = pineSphere.clone();
    pCanopies.boundingSphere = pineSphere.clone();
    pTrunks.frustumCulled = true;
    pCanopies.frustumCulled = true;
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
    const allSphere = computeSphere(allBgtTrees);
    shadowInst.instanceMatrix.needsUpdate = true;
    shadowInst.boundingSphere = allSphere.clone();
    shadowInst.frustumCulled = true;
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
      shrubInst.boundingSphere = allSphere.clone();
      shrubInst.frustumCulled = true;
      group.add(shrubInst);
    }
  }

  return group;
}
