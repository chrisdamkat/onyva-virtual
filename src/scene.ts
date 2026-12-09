import * as THREE from 'three';
import { ROUTE_ENV, biomeAt, type BiomeType } from './environment.ts';
import { ROAD_NETWORK, ROAD_STYLE, RoadKind, type RoadNetwork } from './roads.ts';
import { ROUTE_STRUCTURES, WATER_BODIES, overpassLift, rampLength } from './structures.ts';
import { WaterIndex, buildStructureMeshes, buildWaterMeshes, isOnDeck } from './structureMeshes.ts';
import {
  RouteHeightField,
  TERRAIN_OFFSET_M,
  VERGE_INNER_M,
  VERGE_OUTER_M,
  vergeHeight,
} from './terrain.ts';
import {
  DEFAULT_GROUP_CONFIGS,
  ROAD_HALF_WIDTH_M,
  type PelotonSim,
} from './peloton.ts';
import {
  routeToWorld,
  sampleRoute,
  type Route,
  type RouteSample,
  type RouteWaypoints,
} from './route.ts';

export type CameraMode = 'chase' | 'cockpit' | 'echelon';

const CAMERA_MODES: readonly CameraMode[] = ['chase', 'cockpit', 'echelon'];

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

function createRoadTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  // Dark Dutch asphalt base
  ctx.fillStyle = '#33373d';
  ctx.fillRect(0, 0, 256, 256);

  // Subtle asphalt grain
  const rand = mulberry32(42);
  for (let i = 0; i < 2400; i++) {
    const x = rand() * 256;
    const y = rand() * 256;
    const v = 42 + Math.floor(rand() * 26);
    ctx.fillStyle = `rgb(${v},${v + 2},${v + 5})`;
    ctx.fillRect(x, y, 2, 2);
  }

  // Subtle red-tinted Dutch fietspad shoulder strips on outer edges
  ctx.fillStyle = '#7c3f38';
  ctx.fillRect(0, 0, 18, 256);
  ctx.fillRect(238, 0, 18, 256);

  // Crisp white edge lines
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(20, 0, 5, 256);
  ctx.fillRect(231, 0, 5, 256);

  // Dashed center line
  ctx.fillStyle = '#d1d5db';
  ctx.fillRect(126, 24, 4, 96);
  ctx.fillRect(126, 152, 4, 96);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Neutral (near-white) grass detail texture; hue comes from per-vertex biome colors. */
function createGrassTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#f2f2f2';
  ctx.fillRect(0, 0, 256, 256);

  // Subtle mowing / pasture stripes
  ctx.fillStyle = '#e4e4e4';
  for (let i = 0; i < 256; i += 32) {
    ctx.fillRect(0, i, 256, 16);
  }

  const rand = mulberry32(99);
  for (let i = 0; i < 2200; i++) {
    const x = rand() * 256;
    const y = rand() * 256;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.35)' : 'rgba(150,150,150,0.25)';
    ctx.fillRect(x, y, 3, 3);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const GRASS_UV_TILE_M = 22;

const BIOME_GROUND: Record<BiomeType, THREE.Color> = {
  forest: new THREE.Color(0x3d5f31),
  farmland: new THREE.Color(0x6b9a48),
  urban: new THREE.Color(0x5f7f4c),
  airport: new THREE.Color(0x7c9563),
  heath: new THREE.Color(0x857f52),
};

function createGroundMaterial(): THREE.MeshLambertMaterial {
  return new THREE.MeshLambertMaterial({
    map: createGrassTexture(),
    vertexColors: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
}

/**
 * Elevation-following ground tile that re-centres on the rider. Heights follow the nearest route
 * sample and colours follow the real TOP10NL land-use biome, so the polder, woods and airport read
 * differently even far from the road.
 */
class TerrainTile {
  readonly mesh: THREE.Mesh;
  private readonly heightField: RouteHeightField;
  private readonly water: WaterIndex;
  private readonly route: Route;
  private readonly size: number;
  private readonly segments: number;
  private centerX = Infinity;
  private centerZ = Infinity;

  constructor(
    route: Route,
    heightField: RouteHeightField,
    water: WaterIndex,
    material: THREE.Material,
    size = 1800,
    segments = 90,
  ) {
    this.route = route;
    this.heightField = heightField;
    this.water = water;
    this.size = size;
    this.segments = segments;
    const geo = new THREE.PlaneGeometry(size, size, segments, segments);
    geo.rotateX(-Math.PI / 2);
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 3), 3));
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.frustumCulled = false;
  }

  update(px: number, pz: number, fallbackEle: number): void {
    if (Math.hypot(px - this.centerX, pz - this.centerZ) < 240) return;
    const cell = this.size / this.segments;
    this.centerX = Math.round(px / cell) * cell;
    this.centerZ = Math.round(pz / cell) * cell;

    const geo = this.mesh.geometry as THREE.BufferGeometry;
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const uv = geo.attributes.uv as THREE.BufferAttribute;
    const col = geo.attributes.color as THREE.BufferAttribute;
    const half = this.size / 2;
    const verts = this.segments + 1;
    for (let iz = 0; iz < verts; iz++) {
      for (let ix = 0; ix < verts; ix++) {
        const idx = iz * verts + ix;
        const x = this.centerX - half + ix * cell;
        const z = this.centerZ - half + iz * cell;
        const ni = this.heightField.nearestIndex(x, z);
        // Canals are carved into the ground; underpass cuttings follow the dipping road
        const carved = this.water.carvedHeightAt(x, z);
        const ele = carved ?? this.heightField.terrainAt(x, z, ni, fallbackEle);
        pos.setXYZ(idx, x, ele, z);
        uv.setXY(idx, x / GRASS_UV_TILE_M, z / GRASS_UV_TILE_M);
        const c = BIOME_GROUND[ni >= 0 ? biomeAt(ROUTE_ENV, ni * this.route.step) : 'farmland'];
        col.setXYZ(idx, c.r, c.g, c.b);
      }
    }
    pos.needsUpdate = true;
    uv.needsUpdate = true;
    col.needsUpdate = true;
    geo.computeVertexNormals();
  }
}

function createBannerTexture(label: string, bg: string, fg: string, small = false): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  const w = small ? 256 : 512;
  const h = small ? 64 : 128;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = fg;
  ctx.lineWidth = small ? 3 : 6;
  ctx.strokeRect(w / 64, h / 16, w - w / 32, h - h / 8);
  ctx.fillStyle = fg;
  const fontPx = small ? Math.min(26, Math.floor(400 / Math.max(8, label.length))) : 30;
  ctx.font = `bold ${fontPx}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, w / 2, h / 2 + 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildRoadAndVerge(
  route: Route,
  startS: number,
  endS: number,
  groundMaterial: THREE.Material,
): THREE.Group {
  const container = new THREE.Group();
  const step = route.step;
  const j0 = Math.max(0, Math.floor(startS / step));
  const j1 = Math.min(route.x.length - 1, Math.ceil(endS / step));
  const count = j1 - j0 + 1;

  // 1. Asphalt road ribbon
  const positions = new Float32Array(count * 2 * 3);
  const uvs = new Float32Array(count * 2 * 2);
  const indices = new Uint32Array((count - 1) * 6);

  // 2. Grass verge skirt following the road elevation, blending down into the terrain tile
  const vergePos = new Float32Array(count * 4 * 3);
  const vergeUv = new Float32Array(count * 4 * 2);
  const vergeCol = new Float32Array(count * 4 * 3);
  const vergeIdx = new Uint32Array((count - 1) * 18);

  const halfW = VERGE_INNER_M; // road incl. red fietspad shoulder; verge starts here
  const vergeOuterW = VERGE_OUTER_M;
  const uvTileM = 12;

  for (let i = 0; i < count; i++) {
    const j = j0 + i;
    const h = route.heading[j];
    const cosH = Math.cos(h);
    const sinH = Math.sin(h);
    const rx = cosH * halfW;
    const rz = sinH * halfW;
    const x = route.x[j];
    const y = route.ele[j] + 0.06;
    const z = route.z[j];

    const vIdx = i * 6;
    positions[vIdx] = x - rx;
    positions[vIdx + 1] = y;
    positions[vIdx + 2] = z - rz;
    positions[vIdx + 3] = x + rx;
    positions[vIdx + 4] = y;
    positions[vIdx + 5] = z + rz;

    const uIdx = i * 4;
    const vCoord = (i * step) / uvTileM;
    uvs[uIdx] = 0;
    uvs[uIdx + 1] = vCoord;
    uvs[uIdx + 2] = 1;
    uvs[uIdx + 3] = vCoord;

    // Verge: 4 vertices per cross-section: far-left, inner-left, inner-right, far-right
    const ox = cosH * vergeOuterW;
    const oz = sinH * vergeOuterW;
    const innerY = route.ele[j] - 0.03;
    const outerY = route.groundEle[j] + TERRAIN_OFFSET_M + 0.02;
    const vx = [x - ox, x - rx, x + rx, x + ox];
    const vz = [z - oz, z - rz, z + rz, z + oz];
    const vy = [outerY, innerY, innerY, outerY];
    const ground = BIOME_GROUND[biomeAt(ROUTE_ENV, j * step)];
    for (let k = 0; k < 4; k++) {
      const p = (i * 4 + k) * 3;
      vergePos[p] = vx[k];
      vergePos[p + 1] = vy[k];
      vergePos[p + 2] = vz[k];
      vergeCol[p] = ground.r;
      vergeCol[p + 1] = ground.g;
      vergeCol[p + 2] = ground.b;
      const u = (i * 4 + k) * 2;
      vergeUv[u] = vx[k] / GRASS_UV_TILE_M;
      vergeUv[u + 1] = vz[k] / GRASS_UV_TILE_M;
    }

    if (i < count - 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      const idx = i * 6;
      indices[idx] = a;
      indices[idx + 1] = b;
      indices[idx + 2] = c;
      indices[idx + 3] = b;
      indices[idx + 4] = d;
      indices[idx + 5] = c;

      // 3 quads across the 4 verge vertices (none on bridge decks, where the span is open)
      const onDeck = isOnDeck(ROUTE_STRUCTURES, j * step) || isOnDeck(ROUTE_STRUCTURES, (j + 1) * step);
      const base = i * 4;
      const next = (i + 1) * 4;
      let vi = i * 18;
      for (let q = 0; q < 3; q++) {
        if (onDeck) {
          for (let k = 0; k < 6; k++) vergeIdx[vi++] = base;
          continue;
        }
        vergeIdx[vi++] = base + q;
        vergeIdx[vi++] = base + q + 1;
        vergeIdx[vi++] = next + q;
        vergeIdx[vi++] = base + q + 1;
        vergeIdx[vi++] = next + q + 1;
        vergeIdx[vi++] = next + q;
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    map: createRoadTexture(),
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
  });
  const roadMesh = new THREE.Mesh(geo, mat);
  roadMesh.frustumCulled = false;

  const vergeGeo = new THREE.BufferGeometry();
  vergeGeo.setAttribute('position', new THREE.BufferAttribute(vergePos, 3));
  vergeGeo.setAttribute('uv', new THREE.BufferAttribute(vergeUv, 2));
  vergeGeo.setAttribute('color', new THREE.BufferAttribute(vergeCol, 3));
  vergeGeo.setIndex(new THREE.BufferAttribute(vergeIdx, 1));
  vergeGeo.computeVertexNormals();
  const vergeMesh = new THREE.Mesh(vergeGeo, groundMaterial);
  vergeMesh.frustumCulled = false;

  container.add(vergeMesh, roadMesh);
  return container;
}

/**
 * Real side roads, farm lanes, red cycle paths, forest tracks and the airport runway from TOP10NL,
 * merged into one mesh with per-vertex surface colours.
 */
function buildSideRoads(
  network: RoadNetwork,
  heightField: RouteHeightField,
  route: Route,
  startS: number,
  endS: number,
): THREE.Mesh {
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const color = new THREE.Color();
  const sMin = startS - 400;
  const sMax = endS + 400;
  const maxPieceM = 20;
  const reliefPieceM = 3;
  // Short pieces where the road crosses a bridge embankment or underpass cutting, so it follows the slope
  const nearRelief = (x: number, z: number): boolean => {
    const ni = heightField.nearestIndex(x, z);
    if (ni < 0 || Math.abs(route.ele[ni] - route.groundEle[ni]) < 0.05) return false;
    return Math.hypot(x - route.x[ni], z - route.z[ni]) < VERGE_OUTER_M + 25;
  };

  for (const road of network.roads) {
    const p = road.points;
    // Densify so heights follow the terrain on long straight segments
    const xs: number[] = [];
    const zs: number[] = [];
    for (let i = 0; i + 3 < p.length; i += 2) {
      const dx = p[i + 2] - p[i];
      const dz = p[i + 3] - p[i + 1];
      let relief = false;
      for (let q = 0; q <= 4 && !relief; q++) relief = nearRelief(p[i] + (dx * q) / 4, p[i + 1] + (dz * q) / 4);
      const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / (relief ? reliefPieceM : maxPieceM)));
      for (let k = 0; k < n; k++) {
        xs.push(p[i] + (dx * k) / n);
        zs.push(p[i + 1] + (dz * k) / n);
      }
    }
    xs.push(p[p.length - 2]);
    zs.push(p[p.length - 1]);

    const midIdx = heightField.nearestIndex(xs[xs.length >> 1], zs[zs.length >> 1]);
    const midS = midIdx >= 0 ? midIdx * route.step : -1;
    if (midS < sMin || midS > sMax) continue;

    const half = road.width / 2;
    const lift = road.level > 0 ? 5.5 : 0.02;
    const fallback = route.groundEle[Math.max(0, midIdx)];
    // Ground-level roads follow embankments/cuttings beside the route; viaduct roads ramp over it
    const heightAt = (x: number, z: number): number => {
      const ni = heightField.nearestIndex(x, z);
      if (road.overpass !== undefined) {
        return heightField.groundAtIndex(ni, fallback) + lift + overpassLift(road.overpass, x, z);
      }
      if (road.level > 0) return heightField.groundAtIndex(ni, fallback) + lift;
      return heightField.sideSurfaceAt(x, z, ni, fallback) + lift;
    };
    color.setHex(ROAD_STYLE[road.kind].color);
    const base = positions.length / 3;
    const n = xs.length;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1);
      const b = Math.min(n - 1, i + 1);
      let dx = xs[b] - xs[a];
      let dz = zs[b] - zs[a];
      const len = Math.hypot(dx, dz) || 1;
      dx /= len;
      dz /= len;
      // Right-hand perpendicular in this frame
      const rx = -dz * half;
      const rz = dx * half;
      const lx = xs[i] - rx;
      const lz = zs[i] - rz;
      const qx = xs[i] + rx;
      const qz = zs[i] + rz;
      positions.push(lx, heightAt(lx, lz), lz, qx, heightAt(qx, qz), qz);
      colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
      if (i < n - 1) {
        const v = base + i * 2;
        indices.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  return mesh;
}

/** White give-way "shark teeth" and Dutch street-name signs where real side roads join the route. */
function buildJunctions(network: RoadNetwork, route: Route, startS: number, endS: number): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };
  const dummy = new THREE.Object3D();

  const toothGeo = new THREE.BufferGeometry();
  toothGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-0.22, 0, 0, 0.22, 0, 0, 0, 0, 0.55], 3),
  );
  toothGeo.computeVertexNormals();
  const toothMat = new THREE.MeshBasicMaterial({
    color: 0xf8fafc,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -6,
  });

  const teeth: Array<{ x: number; y: number; z: number; rot: number }> = [];
  for (const j of network.junctions) {
    if (j.s < startS || j.s > endS || j.kind === RoadKind.Foot || isOnDeck(ROUTE_STRUCTURES, j.s, 2)) continue;
    const sides: Array<-1 | 1> = j.side === 0 ? [-1, 1] : [j.side];
    const span = j.kind === RoadKind.Major ? 3.2 : j.kind === RoadKind.Cycle ? 1.3 : 1.9;
    for (const side of sides) {
      for (let d = -span; d <= span + 0.01; d += 0.65) {
        sampleRoute(route, j.s + d, sample);
        const lateral = side * (ROAD_HALF_WIDTH_M + 0.95);
        routeToWorld(sample, lateral, world);
        // Sit on the side road surface, which follows any bridge embankment or underpass cutting
        const y = vergeHeight(sample.ele, sample.ground, Math.abs(lateral) + 0.27) + 0.05;
        // Teeth point away from the main road, toward the yielding side-road traffic
        teeth.push({ x: world.x, y, z: world.z, rot: -sample.heading + side * (Math.PI / 2) });
      }
      if (j.name) {
        group.add(createRoadsideSign(route, j.s - 7, j.name, '#1e3a8a', '#ffffff', side, true));
      }
    }
  }

  if (teeth.length > 0) {
    const inst = new THREE.InstancedMesh(toothGeo, toothMat, teeth.length);
    for (let i = 0; i < teeth.length; i++) {
      const t = teeth[i];
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(0, t.rot, 0);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.frustumCulled = false;
    group.add(inst);
  }
  return group;
}

function buildGantry(
  route: Route,
  s: number,
  label: string,
  bgColor: string,
  fgColor: string,
): THREE.Group {
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  sampleRoute(route, s, sample);

  const group = new THREE.Group();
  group.position.set(sample.x, sample.ele, sample.z);
  group.rotation.y = -sample.heading;

  const pillarGeo = new THREE.BoxGeometry(0.28, 4.6, 0.28);
  const pillarMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const halfSpan = ROAD_HALF_WIDTH_M + 0.9;

  const leftPillar = new THREE.Mesh(pillarGeo, pillarMat);
  leftPillar.position.set(-halfSpan, 2.3, 0);
  const rightPillar = new THREE.Mesh(pillarGeo, pillarMat);
  rightPillar.position.set(halfSpan, 2.3, 0);

  const bannerGeo = new THREE.BoxGeometry(halfSpan * 2 + 0.4, 1.05, 0.22);
  const bannerMat = new THREE.MeshLambertMaterial({
    map: createBannerTexture(label, bgColor, fgColor),
  });
  const banner = new THREE.Mesh(bannerGeo, bannerMat);
  banner.position.set(0, 4.2, 0);

  group.add(leftPillar, rightPillar, banner);
  return group;
}

function createRoadsideSign(
  route: Route,
  s: number,
  label: string,
  bgColor: string,
  fgColor: string,
  side: -1 | 1 = 1,
  small = false,
): THREE.Group {
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };
  const lateral = side * (ROAD_HALF_WIDTH_M + (small ? 1.6 : 2.1));
  sampleRoute(route, s, sample);
  routeToWorld(sample, lateral, world);
  // Stand on the verge (embankment/cutting slope), except on bridge decks where it is mounted at deck level
  const baseY = isOnDeck(ROUTE_STRUCTURES, s, 0) ? sample.ele : vergeHeight(sample.ele, sample.ground, lateral);

  const g = new THREE.Group();
  g.position.set(world.x, baseY, world.z);
  g.rotation.y = -sample.heading;

  const poleH = small ? 2.4 : 2.7;
  const poleGeo = new THREE.CylinderGeometry(small ? 0.04 : 0.055, small ? 0.04 : 0.055, poleH, 6);
  const poleMat = new THREE.MeshLambertMaterial({ color: 0xcbd5e1 });
  const pole = new THREE.Mesh(poleGeo, poleMat);
  pole.position.set(0, poleH / 2, 0);

  const boardW = small
    ? Math.min(1.9, Math.max(0.9, label.length * 0.085 + 0.3))
    : Math.min(3.4, Math.max(2.0, label.length * 0.145 + 0.6));
  const boardGeo = new THREE.BoxGeometry(boardW, small ? 0.26 : 0.72, small ? 0.04 : 0.07);
  const boardMat = new THREE.MeshLambertMaterial({
    map: createBannerTexture(label, bgColor, fgColor, small),
  });
  const board = new THREE.Mesh(boardGeo, boardMat);
  board.position.set(0, small ? poleH - 0.1 : 2.45, 0);

  g.add(pole, board);
  return g;
}

function buildChurchSpire(x: number, y: number, z: number, rotY: number): THREE.Group {
  const g = new THREE.Group();
  g.position.set(x, y, z);
  g.rotation.y = rotY;

  const brickMat = new THREE.MeshLambertMaterial({ color: 0x8f4c3c });
  const roofMat = new THREE.MeshLambertMaterial({ color: 0x334155 });

  const nave = new THREE.Mesh(new THREE.BoxGeometry(9, 7, 15), brickMat);
  nave.position.set(0, 3.5, 0);
  const tower = new THREE.Mesh(new THREE.BoxGeometry(4.2, 16, 4.2), brickMat);
  tower.position.set(0, 8, -7.5);
  const spire = new THREE.Mesh(new THREE.ConeGeometry(2.6, 12, 4), roofMat);
  spire.rotation.y = Math.PI / 4;
  spire.position.set(0, 22, -7.5);

  g.add(nave, tower, spire);
  return g;
}

function buildAirportTower(x: number, y: number, z: number, rotY: number): THREE.Group {
  const g = new THREE.Group();
  g.position.set(x, y, z);
  g.rotation.y = rotY;

  const concreteMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const glassMat = new THREE.MeshLambertMaterial({ color: 0x38bdf8 });
  const accentMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });

  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3.1, 24, 10), concreteMat);
  shaft.position.set(0, 12, 0);
  const cab = new THREE.Mesh(new THREE.CylinderGeometry(4.6, 3.4, 4.2, 10), glassMat);
  cab.position.set(0, 25.5, 0);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(5.0, 5.0, 1.1, 10), accentMat);
  cap.position.set(0, 28.0, 0);

  // Adjacent airport hangar
  const hangar = new THREE.Mesh(new THREE.BoxGeometry(34, 9.5, 22), concreteMat);
  hangar.position.set(-28, 4.75, 0);
  const hangarStripe = new THREE.Mesh(new THREE.BoxGeometry(34.2, 1.8, 22.2), glassMat);
  hangarStripe.position.set(-28, 7.6, 0);

  g.add(shaft, cab, cap, hangar, hangarStripe);
  return g;
}

function buildBrabantScenery(
  route: Route,
  startS: number,
  endS: number,
  network: RoadNetwork,
  water: WaterIndex,
): THREE.Group {
  const group = new THREE.Group();
  const rand = mulberry32(1900);
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };
  const dummy = new THREE.Object3D();

  // 1. Biome-driven trees: deciduous oaks/birches + Kempen pines in forest stretches (never on real roads)
  const oaks: Array<{ x: number; y: number; z: number; scale: number; tint: number }> = [];
  const pines: Array<{ x: number; y: number; z: number; scale: number; tint: number }> = [];

  for (let s = startS; s <= endS; s += 20) {
    const biome = biomeAt(ROUTE_ENV, s);
    sampleRoute(route, s, sample);
    // Keep trees off real roads, out of water, and clear of bridge embankments / underpass cuttings
    const raised = Math.abs(sample.ele - sample.ground) > 0.4;
    const place = (offset: number, margin: number): boolean => {
      if (raised && Math.abs(offset) < 16) return false;
      routeToWorld(sample, offset, world);
      world.y = sample.ground;
      return !network.isNearRoad(world.x, world.z, margin) && !water.isWater(world.x, world.z, 2.5);
    };

    if (biome === 'forest') {
      // Dense Kempen woods on both sides (3 rows deep)
      for (const side of [-1, 1]) {
        for (let row = 0; row < 3; row++) {
          if (rand() < 0.16) continue;
          if (!place(side * (7.2 + row * 10 + rand() * 8.5), 1.8)) continue;
          const item = { x: world.x, y: world.y, z: world.z, scale: 0.85 + rand() * 0.8, tint: rand() };
          if (rand() < 0.58) pines.push(item);
          else oaks.push(item);
        }
      }
    } else if (biome === 'farmland' || biome === 'heath') {
      // Open Brabant polder: occasional avenue oaks so crosswind openness is felt
      for (const side of [-1, 1]) {
        if (rand() < 0.72) continue;
        if (!place(side * (6.8 + rand() * 24), 1.8)) continue;
        oaks.push({ x: world.x, y: world.y, z: world.z, scale: 0.75 + rand() * 0.7, tint: rand() });
      }
    } else if (biome === 'urban') {
      // Sparse street trees
      for (const side of [-1, 1]) {
        if (rand() < 0.78) continue;
        if (!place(side * (6.5 + rand() * 6), 1.5)) continue;
        oaks.push({ x: world.x, y: world.y, z: world.z, scale: 0.65 + rand() * 0.4, tint: rand() });
      }
    }
    // 'airport' biome intentionally stays open along the runway perimeter
  }

  const color = new THREE.Color();
  if (oaks.length > 0) {
    const trunkGeo = new THREE.CylinderGeometry(0.18, 0.26, 3.2, 6);
    const trunkMat = new THREE.MeshLambertMaterial({ color: 0x5c4632 });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, oaks.length);

    const canopyGeo = new THREE.IcosahedronGeometry(2.3, 1);
    const canopyMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, oaks.length);

    for (let i = 0; i < oaks.length; i++) {
      const t = oaks[i];
      dummy.position.set(t.x, t.y + 1.6 * t.scale, t.z);
      dummy.rotation.set(0, t.tint * Math.PI * 2, 0);
      dummy.scale.set(t.scale, t.scale, t.scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(t.x, t.y + 4.3 * t.scale, t.z);
      dummy.scale.set(t.scale * 1.05, t.scale * 1.15, t.scale * 1.05);
      dummy.updateMatrix();
      canopies.setMatrixAt(i, dummy.matrix);

      color.setHSL(0.27 + t.tint * 0.06, 0.38, 0.26 + t.tint * 0.09);
      canopies.setColorAt(i, color);
    }
    trunks.frustumCulled = false;
    canopies.frustumCulled = false;
    trunks.instanceMatrix.needsUpdate = true;
    canopies.instanceMatrix.needsUpdate = true;
    if (canopies.instanceColor) canopies.instanceColor.needsUpdate = true;
    group.add(trunks, canopies);
  }

  if (pines.length > 0) {
    const pTrunkGeo = new THREE.CylinderGeometry(0.14, 0.22, 3.6, 5);
    const pTrunkMat = new THREE.MeshLambertMaterial({ color: 0x4a3525 });
    const pTrunks = new THREE.InstancedMesh(pTrunkGeo, pTrunkMat, pines.length);

    const pConeGeo = new THREE.ConeGeometry(2.1, 6.8, 7);
    const pConeMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    const pCones = new THREE.InstancedMesh(pConeGeo, pConeMat, pines.length);

    for (let i = 0; i < pines.length; i++) {
      const t = pines[i];
      dummy.position.set(t.x, t.y + 1.8 * t.scale, t.z);
      dummy.rotation.set(0, t.tint * Math.PI * 2, 0);
      dummy.scale.set(t.scale, t.scale, t.scale);
      dummy.updateMatrix();
      pTrunks.setMatrixAt(i, dummy.matrix);

      dummy.position.set(t.x, t.y + 5.8 * t.scale, t.z);
      dummy.scale.set(t.scale, t.scale * 1.1, t.scale);
      dummy.updateMatrix();
      pCones.setMatrixAt(i, dummy.matrix);

      color.setHSL(0.34 + t.tint * 0.04, 0.36, 0.17 + t.tint * 0.07);
      pCones.setColorAt(i, color);
    }
    pTrunks.frustumCulled = false;
    pCones.frustumCulled = false;
    pTrunks.instanceMatrix.needsUpdate = true;
    pCones.instanceMatrix.needsUpdate = true;
    if (pCones.instanceColor) pCones.instanceColor.needsUpdate = true;
    group.add(pTrunks, pCones);
  }

  // 2. Instanced Dutch roadside reflector posts (strong speed cue!), replaced by railings on bridges
  const posts: Array<{ x: number; y: number; z: number; h: number }> = [];
  for (let s = startS; s <= endS; s += 45) {
    if (isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
    sampleRoute(route, s, sample);
    for (const side of [-1, 1]) {
      const lateral = side * (ROAD_HALF_WIDTH_M + 1.05);
      routeToWorld(sample, lateral, world);
      posts.push({ x: world.x, y: vergeHeight(sample.ele, sample.ground, lateral), z: world.z, h: sample.heading });
    }
  }
  const postGeo = new THREE.BoxGeometry(0.12, 0.85, 0.08);
  const postMat = new THREE.MeshLambertMaterial({ color: 0xf1f5f9 });
  const postMesh = new THREE.InstancedMesh(postGeo, postMat, posts.length);
  for (let i = 0; i < posts.length; i++) {
    const p = posts[i];
    dummy.position.set(p.x, p.y + 0.42, p.z);
    dummy.rotation.set(0, -p.h, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    postMesh.setMatrixAt(i, dummy.matrix);
  }
  postMesh.frustumCulled = false;
  postMesh.instanceMatrix.needsUpdate = true;
  group.add(postMesh);

  // 3. Biome-driven Brabant buildings (clustered in urban villages, scattered farmhouses in farmland)
  const houses: Array<{ x: number; y: number; z: number; rot: number; scale: number }> = [];
  for (let s = startS; s <= endS; s += 38) {
    const biome = biomeAt(ROUTE_ENV, s);
    if (biome === 'forest' || biome === 'airport') continue;
    if (biome === 'farmland' && rand() < 0.84) continue;
    if (biome === 'urban' && rand() < 0.35) continue;

    sampleRoute(route, s, sample);
    const sides = biome === 'urban' ? [-1, 1] : [rand() > 0.5 ? 1 : -1];
    for (const side of sides) {
      const dist = biome === 'urban' ? 14 + rand() * 14 : 26 + rand() * 34;
      routeToWorld(sample, side * dist, world);
      if (network.isNearRoad(world.x, world.z, 6.5) || water.isWater(world.x, world.z, 7)) continue;
      houses.push({
        x: world.x,
        y: sample.ground,
        z: world.z,
        rot: -sample.heading + (biome === 'urban' ? 0 : rand() > 0.5 ? 0 : Math.PI / 2),
        scale: biome === 'urban' ? 0.72 + rand() * 0.35 : 0.9 + rand() * 0.45,
      });
    }
  }
  if (houses.length > 0) {
    const wallGeo = new THREE.BoxGeometry(10, 4.2, 6.5);
    const wallMat = new THREE.MeshLambertMaterial({ color: 0x9e5b48 });
    const wallMesh = new THREE.InstancedMesh(wallGeo, wallMat, houses.length);

    const roofGeo = new THREE.ConeGeometry(7.2, 3.2, 4);
    roofGeo.rotateY(Math.PI / 4);
    const roofMat = new THREE.MeshLambertMaterial({ color: 0x7c3626 });
    const roofMesh = new THREE.InstancedMesh(roofGeo, roofMat, houses.length);

    for (let i = 0; i < houses.length; i++) {
      const h = houses[i];
      dummy.position.set(h.x, h.y + 2.1 * h.scale, h.z);
      dummy.rotation.set(0, h.rot, 0);
      dummy.scale.set(h.scale, h.scale, h.scale);
      dummy.updateMatrix();
      wallMesh.setMatrixAt(i, dummy.matrix);

      dummy.position.set(h.x, h.y + 5.7 * h.scale, h.z);
      dummy.scale.set(h.scale * 1.15, h.scale, h.scale * 0.8);
      dummy.updateMatrix();
      roofMesh.setMatrixAt(i, dummy.matrix);
    }
    wallMesh.frustumCulled = false;
    roofMesh.frustumCulled = false;
    wallMesh.instanceMatrix.needsUpdate = true;
    roofMesh.instanceMatrix.needsUpdate = true;
    group.add(wallMesh, roofMesh);
  }

  // 4. Real Dutch Komborden (town-entry signs) + village church spires
  const villageChurches = new Set(['Oirschot', 'Oost West en Middelbeers', 'Vessem', 'Wintelre', 'Hoogeloon']);
  const placedVillageChurch = new Set<string>();
  for (const town of ROUTE_ENV.towns) {
    if (town.s < startS || town.s > endS) continue;
    if (town.s > 300) {
      group.add(createRoadsideSign(route, town.s, town.name, '#1e3a8a', '#ffffff', 1));
    }
    if (villageChurches.has(town.name) && !placedVillageChurch.has(town.name)) {
      placedVillageChurch.add(town.name);
      sampleRoute(route, town.s + 160, sample);
      routeToWorld(sample, -48, world);
      group.add(buildChurchSpire(world.x, sample.ground, world.z, -sample.heading));
    }
  }

  // 5. Name signs ahead of real canal / stream bridges and viaducts
  for (const st of ROUTE_STRUCTURES) {
    if (st.s0 < startS || st.s0 > endS) continue;
    const label = st.type === 'underpass' || st.type === 'overroad' ? 'Viaduct' : st.name;
    if (!label) continue;
    const signS = Math.max(startS, st.s0 - rampLength(st) - 12);
    group.add(createRoadsideSign(route, signS, label, '#0369a1', '#e0f2fe', -1));
  }

  // 6. Special PDOK landmarks (Kapel, Eindhoven Airport control tower & hangar)
  for (const lm of ROUTE_ENV.landmarks) {
    if (lm.s < startS || lm.s > endS) continue;
    sampleRoute(route, lm.s, sample);
    routeToWorld(sample, lm.lateral, world);
    if (lm.kind === 'church') {
      group.add(buildChurchSpire(world.x, world.y, world.z, -sample.heading));
    } else if (lm.kind === 'airport') {
      group.add(buildAirportTower(world.x, world.y, world.z, -sample.heading));
      group.add(createRoadsideSign(route, Math.max(startS, lm.s - 350), 'Eindhoven Airport', '#0f172a', '#facc15', -1));
    }
  }

  return group;
}

function mergeGeometriesSimple(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const nonIndexed = geometries.map((g) => (g.index ? g.toNonIndexed() : g));
  let totalVerts = 0;
  for (const g of nonIndexed) {
    totalVerts += g.getAttribute('position').count;
  }
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      const dst = (offset + i) * 3;
      pos[dst] = p.getX(i);
      pos[dst + 1] = p.getY(i);
      pos[dst + 2] = p.getZ(i);
      norm[dst] = n.getX(i);
      norm[dst + 1] = n.getY(i);
      norm[dst + 2] = n.getZ(i);
    }
    offset += p.count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  return merged;
}

/** Build a single cylinder tube between two local 3D points (local forward = -Z, up = +Y, right = +X). */
function makeTube(a: [number, number, number], b: [number, number, number], radius: number): THREE.BufferGeometry {
  const va = new THREE.Vector3(a[0], a[1], a[2]);
  const vb = new THREE.Vector3(b[0], b[1], b[2]);
  const dir = new THREE.Vector3().subVectors(vb, va);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, 6, 1);
  const mid = new THREE.Vector3().addVectors(va, vb).multiplyScalar(0.5);
  const quat = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    dir.clone().normalize(),
  );
  const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
  geo.applyMatrix4(m);
  return geo;
}

/** Build a sleek merged racing road-bike frame + fork + drop handlebars + saddle (forward = -Z). */
function buildRoadBikeFrameGeometry(): THREE.BufferGeometry {
  const bb: [number, number, number] = [0, 0.30, 0.04];
  const seatCluster: [number, number, number] = [0, 0.80, 0.21];
  const seatTop: [number, number, number] = [0, 0.91, 0.24];
  const headTop: [number, number, number] = [0, 0.82, -0.35];
  const headBot: [number, number, number] = [0, 0.68, -0.39];
  const frontHub: [number, number, number] = [0, 0.34, -0.52];
  const rearHub: [number, number, number] = [0, 0.34, 0.48];
  const stemFront: [number, number, number] = [0, 0.88, -0.46];

  const parts: THREE.BufferGeometry[] = [
    // Main diamond triangle
    makeTube(bb, seatCluster, 0.020), // seat tube
    makeTube(seatCluster, headTop, 0.018), // top tube
    makeTube(bb, headBot, 0.024), // down tube
    makeTube(headBot, headTop, 0.022), // head tube
    // Rear triangle (left & right chainstays + seatstays)
    makeTube([-0.02, bb[1], bb[2]], [-0.055, rearHub[1], rearHub[2]], 0.013),
    makeTube([0.02, bb[1], bb[2]], [0.055, rearHub[1], rearHub[2]], 0.013),
    makeTube([-0.015, seatCluster[1], seatCluster[2]], [-0.055, rearHub[1], rearHub[2]], 0.011),
    makeTube([0.015, seatCluster[1], seatCluster[2]], [0.055, rearHub[1], rearHub[2]], 0.011),
    // Front fork blades
    makeTube([-0.02, headBot[1], headBot[2]], [-0.045, frontHub[1], frontHub[2]], 0.014),
    makeTube([0.02, headBot[1], headBot[2]], [0.045, frontHub[1], frontHub[2]], 0.014),
    // Seatpost & stem
    makeTube(seatCluster, seatTop, 0.015),
    makeTube(headTop, stemFront, 0.016),
    // Drop handlebars (crossbar + left/right forward hoods + drops)
    makeTube([-0.20, 0.88, -0.46], [0.20, 0.88, -0.46], 0.014),
    makeTube([-0.20, 0.88, -0.46], [-0.20, 0.86, -0.56], 0.013),
    makeTube([0.20, 0.88, -0.46], [0.20, 0.86, -0.56], 0.013),
    makeTube([-0.20, 0.86, -0.56], [-0.20, 0.74, -0.50], 0.012),
    makeTube([0.20, 0.86, -0.56], [0.20, 0.74, -0.50], 0.012),
  ];

  // Saddle
  const saddle = new THREE.BoxGeometry(0.13, 0.04, 0.25);
  saddle.translate(0, 0.93, 0.23);
  parts.push(saddle);

  return mergeGeometriesSimple(parts);
}

/** 2-bone leg IK in the rider's local YZ plane (forward = -Z, up = +Y). Knee bends forward (-Z). */
function solveKneeYZ(
  hipY: number,
  hipZ: number,
  footY: number,
  footZ: number,
  thighLen: number,
  shinLen: number,
): { y: number; z: number } {
  const dy = footY - hipY;
  const dz = footZ - hipZ;
  const dist = Math.max(0.15, Math.min(thighLen + shinLen - 0.01, Math.hypot(dy, dz)));
  const a = (thighLen * thighLen - shinLen * shinLen + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, thighLen * thighLen - a * a));
  const midY = hipY + (a / dist) * dy;
  const midZ = hipZ + (a / dist) * dz;
  // Perpendicular pointing forward (-Z) when foot is below hip (dy < 0)
  const py = -dz / dist;
  const pz = dy / dist;
  // Ensure knee bends toward -Z (forward)
  const sign = pz <= 0 ? 1 : -1;
  return {
    y: midY + sign * h * py,
    z: midZ + sign * h * pz,
  };
}

export class ChaingangScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly terrain: TerrainTile;

  // Instanced road bikes & articulated cyclists
  private readonly frameInst: THREE.InstancedMesh;
  private readonly wheelInst: THREE.InstancedMesh;
  private readonly shortsInst: THREE.InstancedMesh;
  private readonly torsoInst: THREE.InstancedMesh;
  private readonly armInst: THREE.InstancedMesh;
  private readonly headInst: THREE.InstancedMesh;
  private readonly helmetInst: THREE.InstancedMesh;
  private readonly thighInst: THREE.InstancedMesh;
  private readonly calfInst: THREE.InstancedMesh;
  private readonly shoeInst: THREE.InstancedMesh;
  private readonly shadowInst: THREE.InstancedMesh;
  private readonly playerRing: THREE.Mesh;

  private readonly route: Route;
  private readonly crankPhases: Float32Array;
  private readonly dummy = new THREE.Object3D();
  private readonly riderMatrix = new THREE.Matrix4();
  private readonly localMatrix = new THREE.Matrix4();
  private readonly composedMatrix = new THREE.Matrix4();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);

  private readonly sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  private readonly sampleAhead: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  private readonly worldPos = { x: 0, y: 0, z: 0 };
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camInitialized = false;

  public cameraMode: CameraMode = 'chase';

  constructor(container: HTMLElement, route: Route, waypoints: RouteWaypoints, riderCount: number) {
    this.route = route;
    this.crankPhases = new Float32Array(riderCount);
    for (let i = 0; i < riderCount; i++) {
      this.crankPhases[i] = i * 1.7;
    }

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    container.appendChild(this.renderer.domElement);

    // Warm 19:00 summer golden-hour Brabant sky
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x9bc4e2);
    this.scene.fog = new THREE.FogExp2(0xc4d8e6, 0.0021);

    this.camera = new THREE.PerspectiveCamera(
      62,
      container.clientWidth / Math.max(1, container.clientHeight),
      0.2,
      1400,
    );

    const hemi = new THREE.HemisphereLight(0xfff1d6, 0x456b3a, 0.95);
    this.scene.add(hemi);

    const sun = new THREE.DirectionalLight(0xffdfb0, 1.35);
    sun.position.set(-140, 85, -90); // Low golden-hour WNW evening sun
    this.scene.add(sun);

    // Elevation-following, biome-coloured terrain tile (with carved canals) that re-centres on the rider
    const groundMaterial = createGroundMaterial();
    const heightField = new RouteHeightField(route, (s) => isOnDeck(ROUTE_STRUCTURES, s));
    const water = new WaterIndex(WATER_BODIES, heightField, route.groundEle[0]);
    this.terrain = new TerrainTile(route, heightField, water, groundMaterial);
    this.scene.add(this.terrain.mesh);

    // Road ribbon + verge/embankments, bridges & viaducts, real canals, side roads & junctions
    const minS = Math.max(0, waypoints.collectionS - 300);
    const maxS = Math.min(route.length, waypoints.finishS + 300);
    const groundColor = (x: number, z: number): THREE.Color => {
      const ni = heightField.nearestIndex(x, z);
      return BIOME_GROUND[ni >= 0 ? biomeAt(ROUTE_ENV, ni * route.step) : 'farmland'];
    };
    this.scene.add(buildRoadAndVerge(route, minS, maxS, groundMaterial));
    this.scene.add(buildStructureMeshes(route, ROUTE_STRUCTURES, minS, maxS));
    this.scene.add(buildWaterMeshes(water, groundMaterial, groundColor, GRASS_UV_TILE_M));
    this.scene.add(buildSideRoads(ROAD_NETWORK, heightField, route, minS, maxS));
    this.scene.add(buildJunctions(ROAD_NETWORK, route, minS, maxS));
    this.scene.add(buildBrabantScenery(route, minS, maxS, ROAD_NETWORK, water));

    // Event gantries
    this.scene.add(buildGantry(route, waypoints.collectionS, 'ONYVA 19:00 COLLECTION', '#1d4ed8', '#ffffff'));
    this.scene.add(buildGantry(route, waypoints.startS, 'MAIN SEGMENT START', '#15803d', '#fef08a'));
    this.scene.add(buildGantry(route, waypoints.finishS, 'FINISH', '#111827', '#ffffff'));

    // Instanced racing road bikes & articulated cyclists
    const frameGeo = buildRoadBikeFrameGeometry();
    const frameMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
    this.frameInst = new THREE.InstancedMesh(frameGeo, frameMat, riderCount);

    // Hollow 700c deep-section road wheels (torus lying in YZ plane)
    const wheelGeo = new THREE.TorusGeometry(0.325, 0.030, 8, 20);
    wheelGeo.rotateY(Math.PI / 2);
    const wheelMat = new THREE.MeshLambertMaterial({ color: 0x0f172a });
    this.wheelInst = new THREE.InstancedMesh(wheelGeo, wheelMat, riderCount * 2);

    // Bib shorts (pelvis/hips seated on saddle)
    const shortsGeo = new THREE.CapsuleGeometry(0.145, 0.16, 4, 8);
    shortsGeo.rotateZ(Math.PI / 2);
    const shortsMat = new THREE.MeshLambertMaterial({ color: 0x111827 });
    this.shortsInst = new THREE.InstancedMesh(shortsGeo, shortsMat, riderCount);

    // Aero-tucked jersey torso
    const torsoGeo = new THREE.CapsuleGeometry(0.175, 0.44, 5, 10);
    torsoGeo.scale(1.12, 1.0, 0.82); // athletic shoulders, flatter back
    const torsoMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    this.torsoInst = new THREE.InstancedMesh(torsoGeo, torsoMat, riderCount);

    // Arms (unit-length cylinder stretched between shoulder and handlebar hood)
    const unitLimbGeo = new THREE.CylinderGeometry(0.044, 0.038, 1.0, 7);
    const skinMat = new THREE.MeshLambertMaterial({ color: 0xe6b89c });
    this.armInst = new THREE.InstancedMesh(unitLimbGeo, skinMat, riderCount * 2);

    // Head
    const headGeo = new THREE.SphereGeometry(0.105, 10, 8);
    this.headInst = new THREE.InstancedMesh(headGeo, skinMat, riderCount);

    // Sleek elongated aero road helmet
    const helmetGeo = new THREE.SphereGeometry(0.125, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62);
    helmetGeo.scale(0.92, 0.86, 1.32);
    const helmetMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    this.helmetInst = new THREE.InstancedMesh(helmetGeo, helmetMat, riderCount);

    // Animated pedaling legs: dark bib thighs, skin calves, white cycling shoes
    const thighGeo = new THREE.CylinderGeometry(0.068, 0.052, 1.0, 8);
    const thighMat = new THREE.MeshLambertMaterial({ color: 0x111827 });
    this.thighInst = new THREE.InstancedMesh(thighGeo, thighMat, riderCount * 2);

    const calfGeo = new THREE.CylinderGeometry(0.048, 0.036, 1.0, 8);
    this.calfInst = new THREE.InstancedMesh(calfGeo, skinMat, riderCount * 2);

    const shoeGeo = new THREE.BoxGeometry(0.085, 0.065, 0.21);
    const shoeMat = new THREE.MeshLambertMaterial({ color: 0xf1f5f9 });
    this.shoeInst = new THREE.InstancedMesh(shoeGeo, shoeMat, riderCount * 2);

    const shadowGeo = new THREE.CircleGeometry(0.65, 12);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    });
    this.shadowInst = new THREE.InstancedMesh(shadowGeo, shadowMat, riderCount);

    for (const inst of [
      this.frameInst,
      this.wheelInst,
      this.shortsInst,
      this.torsoInst,
      this.armInst,
      this.headInst,
      this.helmetInst,
      this.thighInst,
      this.calfInst,
      this.shoeInst,
      this.shadowInst,
    ]) {
      inst.frustumCulled = false;
      this.scene.add(inst);
    }

    // Subtle glowing ground ring around the player
    const ringGeo = new THREE.RingGeometry(0.42, 0.54, 24);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.playerRing = new THREE.Mesh(ringGeo, ringMat);
    this.scene.add(this.playerRing);
  }

  public cycleCamera(): CameraMode {
    const idx = CAMERA_MODES.indexOf(this.cameraMode);
    this.cameraMode = CAMERA_MODES[(idx + 1) % CAMERA_MODES.length];
    return this.cameraMode;
  }

  public resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  /** Helper to place a unit-Y cylinder limb between two rider-local points. */
  private setLimbMatrix(
    inst: THREE.InstancedMesh,
    index: number,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
  ): void {
    this.tmpVecA.set(ax, ay, az);
    this.tmpVecB.set(bx, by, bz);
    this.tmpDir.subVectors(this.tmpVecB, this.tmpVecA);
    const len = Math.max(0.05, this.tmpDir.length());
    this.tmpMid.addVectors(this.tmpVecA, this.tmpVecB).multiplyScalar(0.5);
    this.tmpQuat.setFromUnitVectors(this.upAxis, this.tmpDir.divideScalar(len));
    this.tmpScale.set(1, len, 1);
    this.localMatrix.compose(this.tmpMid, this.tmpQuat, this.tmpScale);
    this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
    inst.setMatrixAt(index, this.composedMatrix);
  }

  public render(sim: PelotonSim, dt: number): void {
    const color = new THREE.Color();
    const riders = sim.riders;

    for (let i = 0; i < riders.length; i++) {
      const r = riders[i];
      sampleRoute(this.route, r.s, this.sample);
      sampleRoute(this.route, r.s + 12, this.sampleAhead);
      routeToWorld(this.sample, r.lateral, this.worldPos);

      const yaw = -this.sample.heading;
      const x = this.worldPos.x;
      const y = this.worldPos.y;
      const z = this.worldPos.z;

      // Subtle corner banking lean based on upcoming heading turn & speed
      const dHeading = Math.atan2(
        Math.sin(this.sampleAhead.heading - this.sample.heading),
        Math.cos(this.sampleAhead.heading - this.sample.heading),
      );
      const lean = Math.max(-0.26, Math.min(0.26, -dHeading * (r.speed / 12) * 1.4));

      // Contact shadow stays flat on asphalt
      this.dummy.position.set(x, y + 0.08, z);
      this.dummy.rotation.set(0, yaw, 0);
      this.dummy.scale.set(0.55, 1, 1.45);
      this.dummy.updateMatrix();
      this.shadowInst.setMatrixAt(i, this.dummy.matrix);

      // Rider base transform (forward = -Z, up = +Y, right = +X)
      this.dummy.position.set(x, y + 0.06, z);
      this.dummy.rotation.set(0, yaw, lean, 'YXZ');
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.riderMatrix.copy(this.dummy.matrix);

      // Road bike frame
      this.frameInst.setMatrixAt(i, this.riderMatrix);

      // Front & rear 700c wheels
      this.localMatrix.makeTranslation(0, 0.34, -0.52);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.wheelInst.setMatrixAt(i * 2, this.composedMatrix);

      this.localMatrix.makeTranslation(0, 0.34, 0.48);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.wheelInst.setMatrixAt(i * 2 + 1, this.composedMatrix);

      // Accumulate crank phase smoothly (forward pedaling: Top -> Front -> Bottom -> Back)
      if (r.speed > 0.3 && r.cadenceRpm > 0) {
        this.crankPhases[i] =
          (this.crankPhases[i] + dt * (r.cadenceRpm / 60) * Math.PI * 2) % (Math.PI * 2);
      }
      const crankAngle = this.crankPhases[i];
      const rock = r.speed > 0.5 ? Math.sin(crankAngle) * 0.015 : 0;

      // Pelvis / bib shorts on saddle
      this.localMatrix.makeTranslation(0, 0.96, 0.21);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.shortsInst.setMatrixAt(i, this.composedMatrix);

      // Aero-tucked jersey torso leaning forward toward hoods
      this.dummy.position.set(0, 1.18 + rock, -0.02);
      this.dummy.rotation.set(-0.92, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.torsoInst.setMatrixAt(i, this.composedMatrix);

      // Arms reaching from shoulders to drop-bar hoods
      this.setLimbMatrix(this.armInst, i * 2, -0.17, 1.31 + rock, -0.20, -0.20, 0.87, -0.52);
      this.setLimbMatrix(this.armInst, i * 2 + 1, 0.17, 1.31 + rock, -0.20, 0.20, 0.87, -0.52);

      // Head & sleek aero helmet
      this.localMatrix.makeTranslation(0, 1.43 + rock, -0.30);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.headInst.setMatrixAt(i, this.composedMatrix);

      this.dummy.position.set(0, 1.47 + rock, -0.29);
      this.dummy.rotation.set(-0.22, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.helmetInst.setMatrixAt(i, this.composedMatrix);

      // 2-bone IK animated pedaling legs (left & right cranks 180° apart)
      const crankR = 0.17;
      const bbY = 0.30;
      const bbZ = 0.04;
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const angle = crankAngle + side * Math.PI;
        const hipX = sgn * 0.105;
        const hipY = 0.94;
        const hipZ = 0.20;
        const footX = sgn * 0.125;
        const footY = bbY + Math.cos(angle) * crankR;
        const footZ = bbZ - Math.sin(angle) * crankR;
        const knee = solveKneeYZ(hipY, hipZ, footY, footZ, 0.43, 0.41);

        const idx = i * 2 + side;
        this.setLimbMatrix(this.thighInst, idx, hipX, hipY, hipZ, sgn * 0.115, knee.y, knee.z);
        this.setLimbMatrix(this.calfInst, idx, sgn * 0.115, knee.y, knee.z, footX, footY + 0.03, footZ);

        this.localMatrix.makeTranslation(footX, footY, footZ - 0.04);
        this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
        this.shoeInst.setMatrixAt(idx, this.composedMatrix);
      }

      // Kit & helmet colors
      if (r.isPlayer) {
        color.setHex(0x38bdf8); // Bright cyan jersey for player
        this.torsoInst.setColorAt(i, color);
        color.setHex(0xf8fafc); // White aero helmet
        this.helmetInst.setColorAt(i, color);

        this.playerRing.position.set(x, y + 0.08, z);
        this.playerRing.visible = this.cameraMode !== 'cockpit';
      } else {
        const cfg = DEFAULT_GROUP_CONFIGS[(r.groupId ?? 1) - 1] ?? DEFAULT_GROUP_CONFIGS[0];
        color.setHex(cfg.colorHex);
        this.torsoInst.setColorAt(i, color);
        color.setHex(0x1e293b);
        this.helmetInst.setColorAt(i, color);
      }
    }

    for (const inst of [
      this.frameInst,
      this.wheelInst,
      this.shortsInst,
      this.torsoInst,
      this.armInst,
      this.headInst,
      this.helmetInst,
      this.thighInst,
      this.calfInst,
      this.shoeInst,
      this.shadowInst,
    ]) {
      inst.instanceMatrix.needsUpdate = true;
    }
    if (this.torsoInst.instanceColor) this.torsoInst.instanceColor.needsUpdate = true;
    if (this.helmetInst.instanceColor) this.helmetInst.instanceColor.needsUpdate = true;

    // Update camera & terrain tile around player
    const p = sim.player;
    sampleRoute(this.route, p.s, this.sample);
    routeToWorld(this.sample, p.lateral, this.worldPos);

    this.terrain.update(this.worldPos.x, this.worldPos.z, this.worldPos.y);

    const fx = Math.sin(this.sample.heading);
    const fz = -Math.cos(this.sample.heading);
    const rx = Math.cos(this.sample.heading);
    const rz = Math.sin(this.sample.heading);

    const targetPos = new THREE.Vector3();
    const targetLook = new THREE.Vector3();

    if (this.cameraMode === 'cockpit') {
      targetPos.set(
        this.worldPos.x + fx * 0.45,
        this.worldPos.y + 1.48,
        this.worldPos.z + fz * 0.45,
      );
      targetLook.set(
        this.worldPos.x + fx * 22,
        this.worldPos.y + 1.32,
        this.worldPos.z + fz * 22,
      );
    } else if (this.cameraMode === 'echelon') {
      targetPos.set(
        this.worldPos.x - fx * 6.5 + rx * 5.2,
        this.worldPos.y + 3.8,
        this.worldPos.z - fz * 6.5 + rz * 5.2,
      );
      targetLook.set(
        this.worldPos.x + fx * 6.0,
        this.worldPos.y + 1.2,
        this.worldPos.z + fz * 6.0,
      );
    } else {
      // 'chase'
      targetPos.set(
        this.worldPos.x - fx * 5.6,
        this.worldPos.y + 2.35,
        this.worldPos.z - fz * 5.6,
      );
      targetLook.set(
        this.worldPos.x + fx * 14,
        this.worldPos.y + 1.25,
        this.worldPos.z + fz * 14,
      );
    }

    if (!this.camInitialized) {
      this.camPos.copy(targetPos);
      this.camLook.copy(targetLook);
      this.camInitialized = true;
    } else {
      const alpha = Math.min(1, dt * 8.5);
      this.camPos.lerp(targetPos, alpha);
      this.camLook.lerp(targetLook, alpha);
    }

    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    this.renderer.render(this.scene, this.camera);
  }
}
