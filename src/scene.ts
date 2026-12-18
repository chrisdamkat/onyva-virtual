import * as THREE from 'three';
import { AerialTerrainLayer } from './aerialTerrain.ts';
import { fieldAt } from './fields.ts';
import { canopyTrees, Driveways } from './roadside.ts';
import { ROUTE_ENV, biomeAt, roadsideBiome, type BiomeType } from './environment.ts';
import { buildOnyvaRoadsideBanners } from './onyvaBanners.ts';
import {
  FOLIAGE_WIND_UNIFORM,
  buildMicroProps,
  createAirportFenceTexture,
  createB1PrioritySignTexture,
  createDuikerbordTexture,
  createGrassTuftTexture,
  createHedgeTexture,
  createHorizonTreeline,
  createKnooppuntSignTexture,
  createMaizeTexture,
  createSkyDome,
  getFoliageResources,
} from './environmentPolish.ts';
import { ALL_PRO_KITS, createProJerseyTexture, type JerseyPattern } from './kits.ts';
import { ROAD_PROFILE, junctionLift, roadSegmentAt, routeSurfaceAt, smoothRoadHalfWidthAt } from './roadProfile.ts';
import {
  buildRealisticRoadAndVerge,
  buildRoadFurniture,
  buildTexturedSideRoads,
  createGoldenHourEnvMap,
  createRoadMaterialPalette,
} from './roadSurface.ts';
import { ROAD_NETWORK, RoadKind, type RoadNetwork } from './roads.ts';
import { ROUTE_STRUCTURES, WATER_BODIES, rampLength } from './structures.ts';
import { WaterIndex, buildStructureMeshes, buildWaterMeshes, isOnDeck } from './structureMeshes.ts';
import { RouteHeightField, vergeHeight } from './terrain.ts';
import { WARMUP_BGT_MAX_S, buildWarmupBgtScenery, nearBuilding } from './warmupBgt.ts';
import type { PelotonSim } from './peloton.ts';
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

/** Neutral (near-white) grass detail texture; hue comes from per-vertex biome colors. */
function createGrassTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#f2f2f2';
  ctx.fillRect(0, 0, 256, 256);

  const rand = mulberry32(99);
  for (let i = 0; i < 8500; i++) {
    const x = rand() * 256;
    const y = rand() * 256;
    ctx.strokeStyle = rand() > 0.52 ? 'rgba(255,255,245,0.64)' : 'rgba(110,104,82,0.33)';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + rand() * 4 - 2, y + rand() * 4);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const GRASS_UV_TILE_M = 9;

const BIOME_GROUND: Record<BiomeType, THREE.Color> = {
  forest: new THREE.Color(0x3f5434),
  farmland: new THREE.Color(0x637d47),
  urban: new THREE.Color(0x5c6f4d),
  airport: new THREE.Color(0x6e8056),
  heath: new THREE.Color(0x7c7651),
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

function createBannerTexture(label: string, bg: string, fg: string, small = false, wide = false): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  const w = small ? 256 : wide ? 1024 : 512;
  const h = small ? 64 : 128;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = fg;
  ctx.lineWidth = small ? 3 : 6;
  ctx.strokeRect(8, h / 16, w - 16, h - h / 8);
  ctx.fillStyle = fg;
  const fontPx = small ? Math.min(26, Math.floor(400 / Math.max(8, label.length))) : wide ? 54 : 30;
  ctx.font = `bold ${fontPx}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, w / 2, h / 2 + 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** White give-way "shark teeth" and Dutch street-name signs where real side roads join the route. */
function buildJunctions(network: RoadNetwork, route: Route, startS: number, endS: number): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };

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

  const teeth: Array<{ s: number; x: number; y: number; z: number; rot: number }> = [];
  const b1Signs: Array<{ s: number; x: number; y: number; z: number; rot: number }> = [];
  for (const j of network.junctions) {
    if (j.s < startS || j.s > endS || j.kind === RoadKind.Foot || isOnDeck(ROUTE_STRUCTURES, j.s, 2)) continue;
    if (j.s >= 2300 && j.s <= 2340) continue; // Signal-controlled crossing, not a yield.
    sampleRoute(route, j.s, sample);
    // Never paint give-way shark teeth or mount junction signs on elevated bridge ramps or underpass cuttings
    if (Math.abs(sample.ele - sample.ground) > 0.45) continue;
    const sides: Array<-1 | 1> = j.side === 0 ? [-1, 1] : [j.side];
    const unmarkedTable = j.name === 'Brandsbeemdseweg' && Math.abs(j.s - 23176) < 5;
    const span = j.kind === RoadKind.Major ? 3.2 : j.kind === RoadKind.Cycle ? 1.3 : 1.9;
    for (const side of sides) {
      if (unmarkedTable && side < 0) continue;
      if (j.name) group.add(createRoadsideSign(route, j.s - 7, j.name, '#1e3a8a', '#ffffff', side, true));
      if (unmarkedTable) continue;
      for (let d = -span; d <= span + 0.01; d += 0.65) {
        sampleRoute(route, j.s + d, sample);
        const lateral = side * (smoothRoadHalfWidthAt(ROAD_PROFILE, j.s + d) + 0.95);
        routeToWorld(sample, lateral, world);
        // Sit on the side road surface, which follows any bridge embankment or underpass cutting
        const y = vergeHeight(sample.ele, sample.ground, Math.abs(lateral) + 0.27) + 0.05;
        // Teeth point away from the main road, toward the yielding side-road traffic
        teeth.push({ s: j.s + d, x: world.x, y, z: world.z, rot: -sample.heading + side * (Math.PI / 2) });
      }
    }
    // Iconic Dutch yellow-diamond B1 priority road sign ahead of major intersections
    if (j.kind === RoadKind.Major && j.s > startS + 40) {
      sampleRoute(route, j.s - 14, sample);
      const lat = smoothRoadHalfWidthAt(ROAD_PROFILE, j.s - 14) + 1.15;
      routeToWorld(sample, lat, world);
      b1Signs.push({
        s: j.s - 14,
        x: world.x,
        y: vergeHeight(sample.ele, sample.ground, lat),
        z: world.z,
        rot: -sample.heading,
      });
    }
  }

  addChunkedInstanced(group, teeth, toothGeo, toothMat, 4, false, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(0, t.rot, 0);
    d.scale.set(1, 1, 1);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
  });

  if (b1Signs.length > 0) {
    const poleGeo = new THREE.CylinderGeometry(0.032, 0.036, 2.25, 6);
    const poleMat = new THREE.MeshLambertMaterial({ color: 0xcbd5e1 });
    const boardGeo = new THREE.PlaneGeometry(0.68, 0.68);
    const boardMat = new THREE.MeshLambertMaterial({
      map: createB1PrioritySignTexture(),
      alphaTest: 0.4,
      side: THREE.DoubleSide,
    });
    addChunkedInstanced(group, b1Signs, poleGeo, poleMat, 4, false, (b, i, inst, d) => {
      d.position.set(b.x, b.y + 1.125, b.z);
      d.rotation.set(0, b.rot, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    });
    addChunkedInstanced(group, b1Signs, boardGeo, boardMat, 4, false, (b, i, inst, d) => {
      const frontOffset = 0.055;
      d.position.set(
        b.x + Math.sin(b.rot) * frontOffset,
        b.y + 2.08,
        b.z + Math.cos(b.rot) * frontOffset,
      );
      d.rotation.set(0, b.rot, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    });
  }
  return group;
}

function buildGantry(
  route: Route,
  s: number,
  label: string,
  bgColor: string,
  fgColor: string,
  withRoadStripe = false,
): THREE.Group {
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  sampleRoute(route, s, sample);

  const group = new THREE.Group();
  group.position.set(sample.x, sample.ele, sample.z);
  group.rotation.y = -sample.heading;

  // Slim metallic tubular truss pillars instead of chunky white boxes
  const pillarGeo = new THREE.CylinderGeometry(0.09, 0.11, 4.7, 8);
  const pillarMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.4, metalness: 0.65 });
  const baseGeo = new THREE.CylinderGeometry(0.22, 0.26, 0.18, 8);
  const baseMat = new THREE.MeshLambertMaterial({ color: 0x475569 });
  const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
  const halfSpan = halfW + 0.9;

  // Branded vertical ONYVA beachflag texture
  const fc = document.createElement('canvas');
  fc.width = 64;
  fc.height = 192;
  const fctx = fc.getContext('2d')!;
  fctx.fillStyle = bgColor === '#111827' ? '#1d4ed8' : bgColor;
  fctx.fillRect(0, 0, 64, 192);
  fctx.fillStyle = '#facc15';
  fctx.fillRect(0, 0, 10, 192);
  fctx.save();
  fctx.translate(38, 96);
  fctx.rotate(-Math.PI / 2);
  fctx.fillStyle = '#ffffff';
  fctx.font = 'bold 28px system-ui, sans-serif';
  fctx.textAlign = 'center';
  fctx.textBaseline = 'middle';
  fctx.fillText('ONYVA', 0, 0);
  fctx.restore();
  const flagTex = new THREE.CanvasTexture(fc);
  flagTex.colorSpace = THREE.SRGBColorSpace;
  const flagMat = new THREE.MeshLambertMaterial({ map: flagTex, side: THREE.DoubleSide });

  for (const side of [-1, 1]) {
    const pillar = new THREE.Mesh(pillarGeo, pillarMat);
    pillar.position.set(side * halfSpan, 2.35, 0);
    pillar.castShadow = true;
    const foot = new THREE.Mesh(baseGeo, baseMat);
    foot.position.set(side * halfSpan, 0.09, 0);
    group.add(pillar, foot);

    // Onyva event feather flag (beachflag) flanking each side of the gantry
    const flagPole = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.028, 3.1, 6), baseMat);
    flagPole.position.set(side * (halfSpan + 0.85), 1.55, 0.55);
    const flagCloth = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 2.05), flagMat);
    flagCloth.position.set(side * (halfSpan + 1.15), 2.15, 0.55);
    group.add(flagPole, flagCloth);
  }

  const bannerGeo = new THREE.BoxGeometry(halfSpan * 2 + 0.45, 0.95, 0.16);
  const bannerMat = new THREE.MeshLambertMaterial({
    map: createBannerTexture(label, bgColor, fgColor, false, true),
  });
  const banner = new THREE.Mesh(bannerGeo, bannerMat);
  banner.position.set(0, 4.25, 0);
  banner.castShadow = true;
  group.add(banner);

  // Crisp checkered road line painted across the asphalt under Main Start / Finish
  if (withRoadStripe) {
    const sc = document.createElement('canvas');
    sc.width = 256;
    sc.height = 32;
    const sctx = sc.getContext('2d')!;
    for (let x = 0; x < 16; x++) {
      for (let y = 0; y < 2; y++) {
        sctx.fillStyle = (x + y) % 2 === 0 ? '#f8fafc' : '#111827';
        sctx.fillRect(x * 16, y * 16, 16, 16);
      }
    }
    const stripeTex = new THREE.CanvasTexture(sc);
    stripeTex.colorSpace = THREE.SRGBColorSpace;
    const stripe = new THREE.Mesh(
      new THREE.PlaneGeometry(halfW * 2, 0.9),
      new THREE.MeshBasicMaterial({
        map: stripeTex,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -6,
      }),
    );
    stripe.rotation.x = -Math.PI / 2;
    stripe.position.set(0, 0.04, 0);
    group.add(stripe);
  }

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
  const lateral = side * (smoothRoadHalfWidthAt(ROAD_PROFILE, s) + (small ? 1.6 : 2.1));
  sampleRoute(route, s, sample);
  routeToWorld(sample, lateral, world);
  // Stand on the verge (embankment/cutting slope), except on bridge decks where it is mounted at deck level
  const baseY = isOnDeck(ROUTE_STRUCTURES, s, 0) ? sample.ele : vergeHeight(sample.ele, sample.ground, lateral);

  const g = new THREE.Group();
  g.position.set(world.x, baseY, world.z);
  g.rotation.y = -sample.heading;

  const poleR = small ? 0.04 : 0.055;
  const boardH = small ? 0.26 : 0.72;
  const boardD = small ? 0.04 : 0.07;
  const boardY = small ? 2.3 : 2.45;
  const poleH = boardY + boardH * 0.3;
  const poleGeo = new THREE.CylinderGeometry(poleR, poleR, poleH, 6);
  const poleMat = new THREE.MeshLambertMaterial({ color: 0xcbd5e1 });
  const pole = new THREE.Mesh(poleGeo, poleMat);
  pole.position.set(0, poleH / 2, 0);

  const boardW = small
    ? Math.min(1.9, Math.max(0.9, label.length * 0.085 + 0.3))
    : Math.min(3.4, Math.max(2.0, label.length * 0.145 + 0.6));
  const boardGeo = new THREE.BoxGeometry(boardW, boardH, boardD);
  const boardMat = new THREE.MeshLambertMaterial({
    map: createBannerTexture(label, bgColor, fgColor, small),
  });
  const board = new THREE.Mesh(boardGeo, boardMat);
  // Mount board in front of the pole (+Z faces approaching riders) so the pole never pokes through
  board.position.set(0, boardY, poleR + boardD / 2 + 0.01);

  g.add(pole, board);
  return g;
}

const SCENERY_CHUNK_M = 2500;

/**
 * Bucket route-wide instances into ~2.5 km spatial chunks with accurate bounding spheres so Three.js
 * frustum culling skips distant scenery (~85-90% vertex reduction on mobile GPUs).
 */
function addChunkedInstanced<T extends { s: number; x: number; y: number; z: number }>(
  parent: THREE.Group,
  items: readonly T[],
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  padRadius: number,
  castShadow: boolean,
  writeItem: (item: T, index: number, mesh: THREE.InstancedMesh, dummy: THREE.Object3D) => void,
): void {
  if (items.length === 0) return;
  const buckets = new Map<number, T[]>();
  for (const item of items) {
    const key = Math.floor(item.s / SCENERY_CHUNK_M);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(item);
  }
  const dummy = new THREE.Object3D();
  for (const list of buckets.values()) {
    const inst = new THREE.InstancedMesh(geo, mat, list.length);
    inst.castShadow = castShadow;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (it.x < minX) minX = it.x;
      if (it.y < minY) minY = it.y;
      if (it.z < minZ) minZ = it.z;
      if (it.x > maxX) maxX = it.x;
      if (it.y > maxY) maxY = it.y;
      if (it.z > maxZ) maxZ = it.z;
      writeItem(it, i, inst, dummy);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const rad = Math.hypot(maxX - cx, maxY - cy, maxZ - cz) + padRadius;
    inst.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), rad);
    inst.frustumCulled = true;
    parent.add(inst);
  }
}

function buildBrabantScenery(
  route: Route,
  startS: number,
  endS: number,
  network: RoadNetwork,
  water: WaterIndex,
  heightField: RouteHeightField,
  drives: Driveways,
): THREE.Group {
  const group = new THREE.Group();
  const rand = mulberry32(1900);
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };

  // 1. Biome-driven avenue & forest trees + dense roadside undergrowth + ground-contact AO shadows
  type TreeItem = { s: number; x: number; y: number; z: number; scale: number; tint: number; leanX: number; leanZ: number };
  type ShrubItem = { s: number; x: number; y: number; z: number; scaleX: number; scaleY: number; yaw: number; tint: number };
  type HedgeItem = { s: number; x: number; y: number; z: number; rot: number; lenScale: number; copper: boolean; height: number };
  const oaks: TreeItem[] = [];
  const birches: TreeItem[] = [];
  const pines: TreeItem[] = [];
  const shrubs: ShrubItem[] = [];
  const hedges: HedgeItem[] = [];
  const edges: Array<{ s: number; x: number; y: number; z: number; yaw: number; height: number; tint: number }> = [];
  const edgeRand = mulberry32(4891);
  const gardenRand = mulberry32(9031);
  // Philips de Jongh Park: dense understory on the left, a clear gravel walk on the right.
  const parkRand = mulberry32(1639);
  for (let s = 122; s < Math.min(1211, endS); s += 3.2) {
    sampleRoute(route, s, sample);
    for (const offset of [-6, -12, -19, 13]) {
      if (offset > 0 && s < 161) continue;
      routeToWorld(sample, offset + parkRand() - 0.5, world);
      if (network.isNearRoad(world.x, world.z, 2) || water.isWater(world.x, world.z, 1) ||
          nearBuilding(world.x, world.z, 2)) continue;
      shrubs.push({
        s, x: world.x, y: sample.ground - 0.16, z: world.z,
        scaleX: offset === -6 ? 1.65 : 2.6,
        scaleY: (offset === -6 ? 0.6 : 2.2) * (0.55 + parkRand()),
        yaw: parkRand() * Math.PI, tint: parkRand(),
      });
    }
  }
  const paardseheide = (s: number) => s >= 36630 && s < 36900;
  const rouwven = (s: number) => s >= 53390 && s < 53565;
  const gardenAt = (side: number, halfW: number) => {
    routeToWorld(sample, side * (halfW + 16), world);
    return nearBuilding(world.x, world.z, 11);
  };

  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s <= endS; s += 16) {
    sampleRoute(route, s, sample);
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    // Keep trees off real roads, out of water, and clear of bridge embankments / underpass cuttings
    const raised = Math.abs(sample.ele - sample.ground) > 0.4;
    const place = (offset: number, margin: number): boolean => {
      if (raised && Math.abs(offset) < 16) return false;
      routeToWorld(sample, offset, world);
      world.y = sample.ground;
      return !network.isNearRoad(world.x, world.z, margin) && !water.isWater(world.x, world.z, 2.2) &&
        !nearBuilding(world.x, world.z, margin) && !fieldAt(world.x, world.z);
    };

    for (const side of [-1, 1]) {
      const biome = roadsideBiome(s, side);
      if (raised || sample.radius < 85) continue;
      const garden = (biome === 'urban' || biome === 'farmland') && gardenAt(side, halfW);
      if ((garden || biome === 'urban') && !roadSegmentAt(ROAD_PROFILE, s).curbs) {
        const offset = side * (halfW + (biome === 'farmland' ? 6 : 3.4));
        const len = garden ? 10 + gardenRand() * 5 : 8;
        const lowGarden = s >= 15535 && s < 15625;
        const clear = [-len / 2, 0, len / 2].every(along => {
          routeToWorld(sample, offset, world);
          const x = world.x + along * Math.sin(sample.heading);
          const z = world.z - along * Math.cos(sample.heading);
          return !network.isNearRoad(x, z, 2) && !water.isWater(x, z, 2) && !nearBuilding(x, z, 2);
        });
        if (clear && !drives.overlaps(s, side, len / 2) && place(offset, 1.2)) {
          hedges.push({
            s, x: world.x, y: world.y, z: world.z, rot: -sample.heading, lenScale: len / 15.8,
            copper: gardenRand() < 0.12, height: lowGarden ? 0.44 : 0.6 + gardenRand() * 0.4,
          });
          for (let i = 0; i < (lowGarden ? 1 : 3); i++) {
            const along = (gardenRand() - 0.5) * len;
            const x = world.x + along * Math.sin(sample.heading) + side * 2 * Math.cos(sample.heading);
            const z = world.z - along * Math.cos(sample.heading) + side * 2 * Math.sin(sample.heading);
            if (nearBuilding(x, z, 2) || network.isNearRoad(x, z, 2) || water.isWater(x, z, 2)) continue;
            shrubs.push({ s, x, y: sample.ground - 0.12, z, scaleX: 1 + gardenRand(),
              scaleY: lowGarden ? 0.68 : 0.8 + gardenRand() * 1.2, yaw: gardenRand() * Math.PI, tint: gardenRand() });
          }
        }
      }
      if (paardseheide(s)) continue;
      if (biome !== 'forest' && biome !== 'farmland') continue;
      const woodland = biome === 'forest';
      const offset = side * (woodland ? 31 + edgeRand() * 12 : 95 + 13 * Math.sin(s / 125));
      routeToWorld(sample, offset, world);
      const ni = heightField.nearestIndex(world.x, world.z);
      if (ni < 0 || Math.hypot(route.x[ni] - world.x, route.z[ni] - world.z) < 19) continue;
      if (network.isNearRoad(world.x, world.z, 14) || water.isWater(world.x, world.z, 14) ||
          nearBuilding(world.x, world.z, 14) || fieldAt(world.x, world.z)) continue;
      edges.push({
        s, x: world.x, y: route.groundEle[ni] - 1, z: world.z,
        yaw: -sample.heading + Math.PI / 2 + (edgeRand() - 0.5) * 0.45,
        height: woodland ? 11 + edgeRand() * 6 : 6 + edgeRand() * 6,
        tint: edgeRand(),
      });
      if (woodland && place(side * (halfW + 10 + edgeRand() * 5), 4)) {
        shrubs.push({
          s, x: world.x, y: world.y, z: world.z, scaleX: 3 + edgeRand() * 2,
          scaleY: 1.2 + edgeRand() * 1.25, yaw: edgeRand() * Math.PI, tint: edgeRand(),
        });
      }
    }
    for (const side of [-1, 1]) {
      if (roadsideBiome(s, side) === 'forest') {
        // Undergrowth / shrub bank right behind the verge so trunks never float over empty sky
        if (!drives.overlaps(s, side, 2) && rand() > 0.15 && place(side * (halfW + 3.6 + rand() * 3.8), 1.1)) {
          shrubs.push({
            s,
            x: world.x,
            y: world.y,
            z: world.z,
            scaleX: 0.9 + rand() * 0.8,
            scaleY: 0.8 + rand() * 0.7,
            yaw: rand() * Math.PI * 2,
            tint: rand(),
          });
        }
        for (let row = 1; row <= 3; row++) {
          if (rand() < 0.2) continue;
          if (!place(side * (halfW + 4.5 + row * 9.5 + rand() * 7.5), 1.8)) continue;
          const item: TreeItem = {
            s,
            x: world.x,
            y: world.y,
            z: world.z,
            scale: 0.85 + rand() * 0.8,
            tint: rand(),
            leanX: (rand() - 0.5) * 0.07,
            leanZ: (rand() - 0.5) * 0.07,
          };
          if (rand() < 0.48) pines.push(item);
          else if (rand() < 0.28) birches.push(item);
          else oaks.push(item);
        }
      }
    }
  }

  // AHN gives crown peaks, not trunk centres. Keep a clear edge even for overhanging crowns.
  const crownRand = mulberry32(819);
  for (const [x, z, height] of canopyTrees) {
    const i = heightField.nearestIndex(x, z);
    if (i < 0) continue;
    const h = route.heading[i];
    const s = i * route.step + (x - route.x[i]) * Math.sin(h) - (z - route.z[i]) * Math.cos(h);
    if (s < Math.max(startS, WARMUP_BGT_MAX_S) || s > endS || isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
    sampleRoute(route, s, sample);
    if (Math.abs(sample.ground - sample.ele) > 0.4) continue;
    const lat = (x - sample.x) * Math.cos(h) + (z - sample.z) * Math.sin(h);
    const side = Math.sign(lat);
    const offset = Math.max(smoothRoadHalfWidthAt(ROAD_PROFILE, s) + 1.1, Math.abs(lat));
    routeToWorld(sample, side * offset, world);
    if (drives.overlaps(s, side, 0.8) || nearBuilding(world.x, world.z, 1) ||
        network.isNearRoad(world.x, world.z, 0.65) || water.isWater(world.x, world.z, 0.7)) continue;
    const trees = height < 8 ? birches : oaks;
    trees.push({ s, x: world.x, y: sample.ground - 0.14, z: world.z,
      scale: Math.min(2.1, height / 10), tint: crownRand(),
      leanX: (crownRand() - 0.5) * 0.09, leanZ: (crownRand() - 0.5) * 0.09 });
  }

  const color = new THREE.Color();
  const foliage = getFoliageResources();

  // Fill the gaps between mature trees with staggered saplings and low forest-floor cover.
  const woodRand = mulberry32(478);
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S) + 8; s < endS; s += 8) {
    sampleRoute(route, s, sample);
    if (Math.abs(sample.ele - sample.ground) > 0.15 || sample.radius < 60) continue;
    for (const side of [-1, 1]) {
      if (roadsideBiome(s, side) !== 'forest') continue;
      for (const offset of [14, 22]) {
        routeToWorld(sample, side * (offset + woodRand() * offset * 0.34), world);
        if (fieldAt(world.x, world.z) || nearBuilding(world.x, world.z, 2) ||
            network.isNearRoad(world.x, world.z, 1.4) || water.isWater(world.x, world.z, 1)) continue;
        const spot = { s, x: world.x, y: sample.ground - 0.16, z: world.z };
        if (woodRand() > 0.45) {
          const trees = woodRand() > 0.45 ? birches : pines;
          trees.push({ ...spot, scale: 0.76 + woodRand() * 0.7, tint: woodRand(),
            leanX: (woodRand() - 0.5) * 0.16, leanZ: (woodRand() - 0.5) * 0.16 });
        } else {
          shrubs.push({ ...spot, scaleX: 2.35, scaleY: 0.22 + woodRand() * offset * 0.1,
            yaw: woodRand() * Math.PI, tint: woodRand() });
        }
      }
    }
  }

  const crops = [];
  const cropRand = mulberry32(812);
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s < endS; s += 4) {
    sampleRoute(route, s, sample);
    if (Math.abs(sample.ele - sample.ground) > 0.2 || sample.radius < 85) continue;
    for (const side of [-1, 1]) {
      for (const offset of [9, 13, 19, 28, 41, 60]) {
        routeToWorld(sample, side * (offset + cropRand() * 1.6), world);
        const { x, z } = world;
        const field = fieldAt(x, z);
        if (field?.crop !== 'maize' || nearBuilding(x, z, 3) ||
            network.isNearRoad(x, z, 3) || water.isWater(x, z, 3)) continue;
        const yaw = -sample.heading + Math.PI / 2 + (cropRand() - 0.5) * 0.85;
        const dx = 2.8 * Math.cos(yaw);
        const dz = -2.8 * Math.sin(yaw);
        if (fieldAt(x - dx, z - dz) !== field || fieldAt(x + dx, z + dz) !== field) continue;
        const ground = heightField.terrainAt(x, z, heightField.nearestIndex(x, z), sample.ground);
        crops.push({ s, x, z, y: ground - 0.14, yaw,
          height: 1.8 + cropRand() * 0.5, light: 0.68 + cropRand() * 0.32 });
      }
    }
  }
  const cropGeo = new THREE.PlaneGeometry(5.6, 1).translate(0, 0.5, 0);
  const cropMat = new THREE.MeshLambertMaterial({ map: createMaizeTexture(), side: THREE.DoubleSide, alphaTest: 0.42 });
  addChunkedInstanced(group, crops, cropGeo, cropMat, 4, false, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(0, t.yaw, 0);
    d.scale.set(1, t.height, 1);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    inst.setColorAt(i, color.setScalar(t.light));
  });

  const edgeGeo = new THREE.PlaneGeometry(26, 1);
  edgeGeo.translate(0, 0.5, 0);
  const edgeMat = new THREE.MeshBasicMaterial({
    map: foliage.woodlandEdgeMap, side: THREE.DoubleSide, alphaTest: 0.42,
  });
  addChunkedInstanced(group, edges, edgeGeo, edgeMat, 23, false, (edge, i, inst, d) => {
    d.position.set(edge.x, edge.y, edge.z);
    d.rotation.set(0, edge.yaw, 0);
    d.scale.set(1, edge.height, 1);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    inst.setColorAt(i, color.setHSL(0.22 + edge.tint * 0.08, 0.35, 0.27 + edge.tint * 0.16));
  });

  addChunkedInstanced(group, oaks, foliage.oakTrunkGeo, foliage.barkMat, 14, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    d.scale.set(t.scale, t.scale * 1.12, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
  });
  addChunkedInstanced(group, oaks, foliage.oakCanopyGeo, foliage.oakLeafMat, 21, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    const spread = t.scale * (1.42 + 0.55 * t.tint);
    d.scale.set(spread, t.scale * 1.15, spread * (0.88 + 0.22 * Math.sin(t.s)));
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    color.setHSL(0.235 + t.tint * 0.075, 0.24, 0.245 + t.tint * 0.10);
    inst.setColorAt(i, color);
  });

  addChunkedInstanced(group, pines, foliage.pineTrunkGeo, foliage.barkMat, 14, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    d.scale.set(t.scale, t.scale, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
  });
  addChunkedInstanced(group, pines, foliage.pineCanopyGeo, foliage.pineLeafMat, 14, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    d.scale.set(t.scale, t.scale, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    color.setHSL(0.30 + t.tint * 0.04, 0.19, 0.19 + t.tint * 0.10);
    inst.setColorAt(i, color);
  });

  addChunkedInstanced(group, birches, foliage.birchTrunkGeo, foliage.birchBarkMat, 14, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    d.scale.set(t.scale, t.scale, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
  });
  addChunkedInstanced(group, birches, foliage.birchCanopyGeo, foliage.oakLeafMat, 14, true, (t, i, inst, d) => {
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(t.leanX, t.tint * Math.PI * 2, t.leanZ);
    d.scale.set(t.scale, t.scale, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    color.setHSL(0.22 + t.tint * 0.06, 0.40, 0.44 + t.tint * 0.14);
    inst.setColorAt(i, color);
  });

  // Ground-contact AO shadow discs under all oak, birch & pine trunks
  const allTrees = [...oaks, ...birches, ...pines];
  addChunkedInstanced(group, allTrees, foliage.treeShadowGeo, foliage.treeShadowMat, 8, false, (t, i, inst, d) => {
    d.position.set(t.x, t.y + 0.05, t.z);
    d.rotation.set(0, 0, 0);
    d.scale.set(t.scale, 1, t.scale);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
  });

  // Chunked roadside shrubs & Kempen underbrush
  addChunkedInstanced(group, shrubs, foliage.shrubCanopyGeo, foliage.oakLeafMat, 10, false, (sh, i, inst, d) => {
    d.position.set(sh.x, sh.y, sh.z);
    d.rotation.set(0, sh.yaw, 0);
    d.scale.set(sh.scaleX, sh.scaleY, sh.scaleX);
    d.updateMatrix();
    inst.setMatrixAt(i, d.matrix);
    color.setHSL(0.24 + sh.tint * 0.07, 0.34, 0.30 + sh.tint * 0.12);
    color.multiplyScalar(sh.s < 1211 ? 0.43 : 0.62);
    inst.setColorAt(i, color);
  });

  // Route-wide chunked roadside grass & Brabant yellow-wildflower verge tufts (softens road-to-terrain edges)
  const vergeTufts: Array<{ s: number; x: number; y: number; z: number; scale: number; yaw: number; tint: number }> = [];
  const grassRand = mulberry32(9137);
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s <= endS; s += 2.4) {
    if (s >= 23169 && s <= 23183) continue;
    if (isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
    if (roadSegmentAt(ROAD_PROFILE, s).curbs) continue;
    sampleRoute(route, s, sample);
    if (Math.abs(sample.ele - sample.ground) > 0.55) continue;
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    for (const side of [-1, 1]) {
      if (drives.overlaps(s, side, 1)) continue;
      const lush = rouwven(s) || Math.sin(s * 0.09 + side) + 0.6 * Math.cos(s * 0.17) > 0;
      if (!lush && grassRand() < 0.54) continue;
      const lat = side * (halfW + 0.46 + grassRand() * 0.88);
      routeToWorld(sample, lat, world);
      if (water.isWater(world.x, world.z, 0.5) || network.isNearRoad(world.x, world.z, 0.4)) continue;
      vergeTufts.push({
        s,
        x: world.x,
        y: vergeHeight(sample.ele, sample.ground, Math.abs(lat)),
        z: world.z,
        scale: (lush ? 1 : 0.64) * (0.78 + grassRand() * 0.54),
        yaw: -sample.heading + Math.PI / 2 + (grassRand() - 0.5) * 0.8,
        tint: grassRand(),
      });
    }
  }
  if (vergeTufts.length > 0) {
    const t1 = new THREE.PlaneGeometry(1.05, 0.72);
    t1.translate(0, 0.32, 0);
    const t2 = new THREE.PlaneGeometry(1.05, 0.72);
    t2.rotateY(Math.PI / 2);
    t2.translate(0, 0.32, 0);
    // Merge the 2 crossed planes preserving UVs & normals
    const p1 = t1.toNonIndexed();
    const p2 = t2.toNonIndexed();
    const count1 = p1.attributes.position.count;
    const count2 = p2.attributes.position.count;
    const mergedPos = new Float32Array((count1 + count2) * 3);
    const mergedNorm = new Float32Array((count1 + count2) * 3);
    const mergedUv = new Float32Array((count1 + count2) * 2);
    mergedPos.set(p1.attributes.position.array as Float32Array, 0);
    mergedPos.set(p2.attributes.position.array as Float32Array, count1 * 3);
    mergedNorm.set(p1.attributes.normal.array as Float32Array, 0);
    mergedNorm.set(p2.attributes.normal.array as Float32Array, count1 * 3);
    mergedUv.set(p1.attributes.uv.array as Float32Array, 0);
    mergedUv.set(p2.attributes.uv.array as Float32Array, count1 * 2);
    const tuftGeo = new THREE.BufferGeometry();
    tuftGeo.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
    tuftGeo.setAttribute('normal', new THREE.BufferAttribute(mergedNorm, 3));
    tuftGeo.setAttribute('uv', new THREE.BufferAttribute(mergedUv, 2));
    t1.dispose();
    t2.dispose();
    p1.dispose();
    p2.dispose();

    const tuftMat = new THREE.MeshLambertMaterial({
      map: createGrassTuftTexture(true),
      alphaTest: 0.48,
      side: THREE.DoubleSide,
    });
    addChunkedInstanced(group, vergeTufts, tuftGeo, tuftMat, 4, false, (t, i, inst, d) => {
      d.position.set(t.x, t.y - 0.03, t.z);
      d.rotation.set(0, t.yaw, 0);
      d.scale.set(t.scale * 3.4, t.scale * (rouwven(t.s) ? 1.17 : 0.63), t.scale * 0.74);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
      color.setHSL(0.16 + t.tint * 0.08, 0.32, 0.69 + t.tint * 0.15);
      inst.setColorAt(i, color);
    });

    // Route-wide canal & Beerze stream bank reeds (rietkragen) wherever the route parallels carved water
    const bankReeds: Array<{ s: number; x: number; y: number; z: number; scale: number; yaw: number; tint: number }> = [];
    for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s <= endS; s += 7) {
      if (isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
      sampleRoute(route, s, sample);
      if (Math.abs(sample.ele - sample.ground) > 0.6) continue;
      const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
      for (const side of [-1, 1]) {
        const lat = side * (halfW + 2.8 + rand() * 4.2);
        routeToWorld(sample, lat, world);
        if (water.isWater(world.x, world.z, 0.35)) continue;
        if (!water.isWater(world.x, world.z, 7.5)) continue;
        bankReeds.push({
          s,
          x: world.x,
          y: sample.ground,
          z: world.z,
          scale: 0.95 + rand() * 0.75,
          yaw: rand() * Math.PI,
          tint: rand(),
        });
      }
    }
    if (bankReeds.length > 0) {
      const reedMat = new THREE.MeshLambertMaterial({
        map: createGrassTuftTexture(false),
        alphaTest: 0.35,
        side: THREE.DoubleSide,
      });
      addChunkedInstanced(group, bankReeds, tuftGeo, reedMat, 5, false, (rd, i, inst, d) => {
        d.position.set(rd.x, rd.y - 0.04, rd.z);
        d.rotation.set(0, rd.yaw, 0);
        d.scale.set(rd.scale * 1.15, rd.scale * 1.65, rd.scale * 1.15);
        d.updateMatrix();
        inst.setMatrixAt(i, d.matrix);
        color.setHSL(0.18 + rd.tint * 0.06, 0.30, 0.38 + rd.tint * 0.12);
        inst.setColorAt(i, color);
      });
    }
  }

  // Trimmed hedges along village gardens.
  if (hedges.length > 0) {
    const hedgeMat = new THREE.MeshLambertMaterial({ map: createHedgeTexture(), emissive: 0x141905 });
    const hedgeGeo = new THREE.BoxGeometry(1.15, 1.65, 15.8, 1, 3, 4);
    const hp = hedgeGeo.attributes.position;
    for (let i = 0; i < hp.count; i++) {
      const z = hp.getZ(i);
      if (hp.getY(i) > 0.8) {
        hp.setX(i, hp.getX(i) * 0.75);
        hp.setY(i, 0.81 + 0.055 * Math.sin(2.4 * z));
      }
    }
    hedgeGeo.computeVertexNormals();
    addChunkedInstanced(group, hedges, hedgeGeo, hedgeMat, 10, false, (hg, i, inst, d) => {
      d.position.set(hg.x, hg.y + 0.81 * hg.height - 0.29, hg.z);
      d.rotation.set(0, hg.rot, 0);
      d.scale.set(1, hg.height, hg.lenScale);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
      color.setHex(hg.copper ? 0xffb574 : 0xffffff);
      inst.setColorAt(i, color);
    });
  }

  // 2. Chunked Dutch roadside reflector posts, white concrete bermblokken, ANWB paddenstoelen, culvert markers, pasture fences & airport fence
  const posts: Array<{ s: number; x: number; y: number; z: number; h: number }> = [];
  const bermblokken: Array<{ s: number; x: number; y: number; z: number; h: number }> = [];
  const paddenstoelen: Array<{ s: number; x: number; y: number; z: number; h: number }> = [];
  const duikers: Array<{ s: number; x: number; y: number; z: number; h: number; side: -1 | 1 }> = [];
  const pasturePosts: Array<{ s: number; x: number; y: number; z: number; h: number }> = [];
  const airportFencePosts: Array<{ s: number; x: number; y: number; z: number; h: number }> = [];

  for (let s = startS; s <= endS; s += 45) {
    if (s >= 23169 && s <= 23184) continue;
    if (isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
    const segment = roadSegmentAt(ROAD_PROFILE, s);
    if (segment.curbs || routeSurfaceAt(segment, s) === 'fietspad' || segment.width < 5 || s < 1211) continue;
    sampleRoute(route, s, sample);
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    for (const side of [-1, 1]) {
      if (drives.overlaps(s, side, 0.5)) continue;
      const lateral = side * (halfW + 0.65);
      routeToWorld(sample, lateral, world);
      posts.push({ s, x: world.x, y: vergeHeight(sample.ele, sample.ground, lateral), z: world.z, h: sample.heading });
    }
  }
  addChunkedInstanced(
    group,
    posts,
    new THREE.BoxGeometry(0.12, 0.85, 0.08),
    new THREE.MeshLambertMaterial({ color: 0xf1f5f9 }),
    4,
    false,
    (p, i, inst, d) => {
      d.position.set(p.x, p.y + 0.42, p.z);
      d.rotation.set(0, -p.h, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    },
  );

  // White concrete Dutch bermblokken (verge stones) along tight rural curves (matching Broekeindsedijk Street View)
  for (const s of [23166, 23169]) {
    if (s < startS || s > endS) continue;
    sampleRoute(route, s, sample);
    routeToWorld(sample, smoothRoadHalfWidthAt(ROAD_PROFILE, s) + 0.42, world);
    bermblokken.push({ s, x: world.x, y: sample.ele, z: world.z, h: sample.heading });
  }
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s <= endS; s += 8) {
    if (isOnDeck(ROUTE_STRUCTURES, s, 4)) continue;
    if (roadSegmentAt(ROAD_PROFILE, s).curbs) continue;
    sampleRoute(route, s, sample);
    if (sample.radius > 140 || Math.abs(sample.ele - sample.ground) > 0.45) continue;
    if (Math.abs(s - 11955) < 80 || Math.abs(s - 31105) < 80) continue;
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    for (const side of [-1, 1]) {
      if (drives.overlaps(s, side, 0.5)) continue;
      const lat = side * (halfW + 0.36);
      routeToWorld(sample, lat, world);
      if (network.isNearRoad(world.x, world.z, 0.35)) continue;
      bermblokken.push({ s, x: world.x, y: vergeHeight(sample.ele, sample.ground, Math.abs(lat)), z: world.z, h: sample.heading });
    }
  }
  addChunkedInstanced(
    group,
    bermblokken,
    new THREE.BoxGeometry(0.24, 0.16, 0.48),
    new THREE.MeshLambertMaterial({ color: 0xe6e8eb }),
    4,
    false,
    (bb, i, inst, d) => {
      d.position.set(bb.x, bb.y + 0.06, bb.z);
      d.rotation.set(0, -bb.h, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    },
  );

  // Iconic Dutch ANWB white concrete cycling mushroom signposts (paddenstoelen) at Kempen forest/heath junctions
  for (const j of network.junctions) {
    if (j.s < Math.max(startS, WARMUP_BGT_MAX_S) || j.s > endS || isOnDeck(ROUTE_STRUCTURES, j.s, 4)) continue;
    const biome = biomeAt(ROUTE_ENV, j.s);
    if (biome !== 'forest' && biome !== 'heath') continue;
    if (j.kind !== RoadKind.Cycle && j.kind !== RoadKind.Unpaved && j.kind !== RoadKind.Paved) continue;
    sampleRoute(route, j.s - 5, sample);
    if (Math.abs(sample.ele - sample.ground) > 0.45) continue;
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, j.s - 5);
    const side: -1 | 1 = j.side === 0 ? 1 : j.side;
    const lat = side * (halfW + 1.5);
    routeToWorld(sample, lat, world);
    if (water.isWater(world.x, world.z, 1.0)) continue;
    paddenstoelen.push({ s: j.s - 5, x: world.x, y: vergeHeight(sample.ele, sample.ground, Math.abs(lat)), z: world.z, h: sample.heading });
  }
  if (paddenstoelen.length > 0) {
    const stem = new THREE.BoxGeometry(0.24, 0.56, 0.24);
    stem.translate(0, 0.28, 0);
    const cap = new THREE.BoxGeometry(0.46, 0.24, 0.46);
    cap.translate(0, 0.64, 0);
    const top = new THREE.ConeGeometry(0.32, 0.14, 4);
    top.rotateY(Math.PI / 4);
    top.translate(0, 0.83, 0);
    const mushGeo = mergeGeometriesSimple([stem, cap, top]);
    addChunkedInstanced(
      group,
      paddenstoelen,
      mushGeo,
      new THREE.MeshLambertMaterial({ color: 0xf4f4f0 }),
      4,
      false,
      (ps, i, inst, d) => {
        d.position.set(ps.x, ps.y, ps.z);
        d.rotation.set(0, -ps.h + Math.PI / 4, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        inst.setMatrixAt(i, d.matrix);
      },
    );

    // Pair every 3rd forest/heath junction with an iconic green-and-white Brabant Fietsknooppunt "27" signpost
    const knooppunten = paddenstoelen.filter((_, idx) => idx % 3 === 0);
    if (knooppunten.length > 0) {
      const kpPole = new THREE.CylinderGeometry(0.028, 0.032, 1.85, 6);
      kpPole.translate(0, 0.925, 0);
      addChunkedInstanced(
        group,
        knooppunten,
        kpPole,
        new THREE.MeshLambertMaterial({ color: 0x94a3b8 }),
        4,
        false,
        (kp, i, inst, d) => {
          d.position.set(kp.x + Math.cos(kp.h) * 0.5, kp.y, kp.z + Math.sin(kp.h) * 0.5);
          d.rotation.set(0, -kp.h, 0);
          d.scale.set(1, 1, 1);
          d.updateMatrix();
          inst.setMatrixAt(i, d.matrix);
        },
      );
      const kpBoard = new THREE.PlaneGeometry(0.42, 0.42);
      addChunkedInstanced(
        group,
        knooppunten,
        kpBoard,
        new THREE.MeshLambertMaterial({ map: createKnooppuntSignTexture(), side: THREE.DoubleSide }),
        4,
        false,
        (kp, i, inst, d) => {
          const rot = -kp.h;
          d.position.set(
            kp.x + Math.cos(kp.h) * 0.5 + Math.sin(rot) * 0.045,
            kp.y + 1.66,
            kp.z + Math.sin(kp.h) * 0.5 + Math.cos(rot) * 0.045,
          );
          d.rotation.set(0, rot, 0);
          d.scale.set(1, 1, 1);
          d.updateMatrix();
          inst.setMatrixAt(i, d.matrix);
        },
      );
    }
  }

  // Rural Dutch culvert markers (duikerborden), wooden pasture fence posts & Eindhoven Airport perimeter fence
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s <= endS; s += 24) {
    if (isOnDeck(ROUTE_STRUCTURES, s, 5)) continue;
    const biome = biomeAt(ROUTE_ENV, s);
    sampleRoute(route, s, sample);
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    const raised = Math.abs(sample.ele - sample.ground) > 0.4;

    if (roadsideBiome(s, -1) === 'airport' && !raised) {
      const lat = -(halfW + 5.8);
      routeToWorld(sample, lat, world);
      if (!network.isNearRoad(world.x, world.z, 1.2)) {
        airportFencePosts.push({ s, x: world.x, y: sample.ground, z: world.z, h: sample.heading });
      }
    } else if ((biome === 'farmland' || biome === 'heath') && !raised) {
      if (s % 168 < 24 && !rouwven(s) && !paardseheide(s)) {
        const side: -1 | 1 = (Math.floor(s / 168) % 2 === 0 ? 1 : -1);
        const lat = side * (halfW + 1.35);
        routeToWorld(sample, lat, world);
        if (!network.isNearRoad(world.x, world.z, 0.8)) {
          duikers.push({ s, x: world.x, y: vergeHeight(sample.ele, sample.ground, lat), z: world.z, h: sample.heading, side });
        }
      }
    }
  }

  // Culvert marker board + two grounded support legs so duikerborden never float in mid-air
  addChunkedInstanced(
    group,
    duikers,
    new THREE.BoxGeometry(0.95, 0.24, 0.05),
    new THREE.MeshLambertMaterial({ map: createDuikerbordTexture() }),
    4,
    false,
    (dk, i, inst, d) => {
      d.position.set(dk.x, dk.y + 0.56, dk.z);
      d.rotation.set(0, -dk.h, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    },
  );
  if (duikers.length > 0) {
    const legL = new THREE.BoxGeometry(0.05, 0.62, 0.05);
    legL.translate(-0.34, 0.26, -0.02);
    const legR = new THREE.BoxGeometry(0.05, 0.62, 0.05);
    legR.translate(0.34, 0.26, -0.02);
    const duikerLegsGeo = mergeGeometriesSimple([legL, legR]);
    addChunkedInstanced(
      group,
      duikers,
      duikerLegsGeo,
      new THREE.MeshLambertMaterial({ color: 0x64748b }),
      4,
      false,
      (dk, i, inst, d) => {
        d.position.set(dk.x, dk.y, dk.z);
        d.rotation.set(0, -dk.h, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        inst.setMatrixAt(i, d.matrix);
      },
    );
  }
  // Fence selected pasture boundaries rather than placing isolated panels on both sides of every field.
  for (let s = Math.max(startS, WARMUP_BGT_MAX_S); s < endS; s += 11.2) {
    const side = Math.floor(s / 180) % 3 - 1;
    if (drives.overlaps(s, side, 5.6)) continue;
    if (!side || roadsideBiome(s, side) !== 'farmland' || isOnDeck(ROUTE_STRUCTURES, s, 8)) continue;
    if (paardseheide(s) || rouwven(s)) continue;
    sampleRoute(route, s, sample);
    if (sample.radius < 150 || Math.abs(sample.ele - sample.ground) > 0.15) continue;
    if (gardenAt(side, smoothRoadHalfWidthAt(ROAD_PROFILE, s))) continue;
    routeToWorld(sample, side * 9, world);
    if (network.isNearRoad(world.x, world.z, 6) || water.isWater(world.x, world.z, 6) || nearBuilding(world.x, world.z, 6)) continue;
    pasturePosts.push({ s, x: world.x, y: sample.ground - 0.1, z: world.z, h: sample.heading });
  }
  if (pasturePosts.length > 0) {
    const fenceParts: THREE.BufferGeometry[] = [];
    for (const pz of [-5.6, -1.85, 1.85, 5.6]) {
      const p = new THREE.CylinderGeometry(0.05, 0.06, 1.15, 5);
      p.translate(0, 0.52, pz);
      fenceParts.push(p);
    }
    const rTop = new THREE.BoxGeometry(0.045, 0.085, 11.4);
    rTop.translate(0, 0.92, 0);
    const rMid = new THREE.BoxGeometry(0.045, 0.085, 11.4);
    rMid.translate(0, 0.54, 0);
    fenceParts.push(rTop, rMid);
    const fenceGeo = mergeGeometriesSimple(fenceParts);
    addChunkedInstanced(
      group,
      pasturePosts,
      fenceGeo,
      new THREE.MeshLambertMaterial({ color: 0x6b533b }),
      10,
      false,
      (pp, i, inst, d) => {
        d.position.set(pp.x, pp.y, pp.z);
        d.rotation.set(0, -pp.h, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        inst.setMatrixAt(i, d.matrix);
      },
    );
  }
  addChunkedInstanced(
    group,
    airportFencePosts,
    new THREE.PlaneGeometry(23.8, 2.25).rotateY(Math.PI / 2),
    new THREE.MeshLambertMaterial({
      map: createAirportFenceTexture(),
      alphaTest: 0.32,
      side: THREE.DoubleSide,
    }),
    14,
    false,
    (af, i, inst, d) => {
      d.position.set(af.x, af.y + 1.1, af.z);
      d.rotation.set(0, -af.h, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      inst.setMatrixAt(i, d.matrix);
    },
  );

  // Town-entry signs
  for (const town of ROUTE_ENV.towns) {
    if (town.s < startS || town.s > endS) continue;
    if (town.s > 300) {
      group.add(createRoadsideSign(route, town.s, town.name, '#1e3a8a', '#ffffff', 1));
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

  // An airport label is not a surveyed tower location.
  for (const lm of ROUTE_ENV.landmarks) {
    if (lm.s < startS || lm.s > endS) continue;
    if (lm.kind === 'airport') {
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
  const allHaveUv = nonIndexed.every((g) => Boolean(g.getAttribute('uv')));
  const uv = allHaveUv ? new Float32Array(totalVerts * 2) : null;
  let offset = 0;
  for (const g of nonIndexed) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const u = uv ? g.getAttribute('uv') : null;
    for (let i = 0; i < p.count; i++) {
      const dst = (offset + i) * 3;
      pos[dst] = p.getX(i);
      pos[dst + 1] = p.getY(i);
      pos[dst + 2] = p.getZ(i);
      norm[dst] = n.getX(i);
      norm[dst + 1] = n.getY(i);
      norm[dst + 2] = n.getZ(i);
      if (uv && u) {
        const udst = (offset + i) * 2;
        uv[udst] = u.getX(i);
        uv[udst + 1] = u.getY(i);
      }
    }
    offset += p.count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  if (uv) merged.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return merged;
}

/** Build a single cylinder tube between two local 3D points (local forward = -Z, up = +Y, right = +X). */
function makeTube(a: [number, number, number], b: [number, number, number], radius: number, depth = radius): THREE.BufferGeometry {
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
  const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, depth / radius));
  geo.applyMatrix4(m);
  return geo;
}

const SEAT_SLOPE = 0.34;
const SHORTS_RADIUS = 0.10;

/** Build a merged racing road-bike frame + fork + drop handlebars (forward = -Z). */
function buildRoadBikeFrameGeometry(aero: boolean): THREE.BufferGeometry {
  const bb: [number, number, number] = [0, 0.30, 0.04];
  const seatCluster: [number, number, number] = [0, 0.75, bb[2] + 0.45 * SEAT_SLOPE];
  const headTop: [number, number, number] = [0, 0.82, -0.35];
  const headBot: [number, number, number] = [0, 0.68, -0.39];
  const frontHub: [number, number, number] = [0, 0.34, -0.52];
  const rearHub: [number, number, number] = [0, 0.34, 0.48];
  const stemFront: [number, number, number] = [0, 0.88, -0.46];
  const stayY = aero ? 0.68 : seatCluster[1];
  const stayZ = bb[2] + (stayY - bb[1]) * SEAT_SLOPE;

  const parts: THREE.BufferGeometry[] = [
    // Main diamond triangle
    makeTube(bb, seatCluster, 0.017, aero ? 0.035 : 0.017),
    makeTube(seatCluster, headTop, aero ? 0.021 : 0.015, 0.014),
    makeTube(bb, headBot, 0.022, aero ? 0.044 : 0.022),
    makeTube(headBot, headTop, 0.023, aero ? 0.036 : 0.023),
    // Rear triangle (left & right chainstays + seatstays)
    makeTube([-0.02, bb[1], bb[2]], [-0.055, rearHub[1], rearHub[2]], 0.013),
    makeTube([0.02, bb[1], bb[2]], [0.055, rearHub[1], rearHub[2]], 0.013),
    makeTube([-0.015, stayY, stayZ], [-0.055, rearHub[1], rearHub[2]], 0.009),
    makeTube([0.015, stayY, stayZ], [0.055, rearHub[1], rearHub[2]], 0.009),
    // Front fork blades
    makeTube([-0.02, headBot[1], headBot[2]], [-0.045, frontHub[1], frontHub[2]], 0.011, aero ? 0.027 : 0.015),
    makeTube([0.02, headBot[1], headBot[2]], [0.045, frontHub[1], frontHub[2]], 0.011, aero ? 0.027 : 0.015),
    makeTube(headTop, stemFront, 0.016),
    // Drop handlebars (crossbar + left/right forward hoods + drops)
    makeTube([-0.20, 0.88, -0.46], [0.20, 0.88, -0.46], 0.014),
    makeTube([-0.20, 0.88, -0.46], [-0.20, 0.86, -0.56], 0.013),
    makeTube([0.20, 0.88, -0.46], [0.20, 0.86, -0.56], 0.013),
    makeTube([-0.20, 0.86, -0.56], [-0.20, 0.74, -0.50], 0.012),
    makeTube([0.20, 0.86, -0.56], [0.20, 0.74, -0.50], 0.012),
  ];

  // Brake/shift hoods
  const leverL = new THREE.BoxGeometry(0.022, 0.09, 0.025);
  leverL.translate(-0.20, 0.84, -0.575);
  const leverR = new THREE.BoxGeometry(0.022, 0.09, 0.025);
  leverR.translate(0.20, 0.84, -0.575);
  parts.push(leverL, leverR);

  // Dual bidons (water bottles) inside the main triangle
  const downBottle = new THREE.CylinderGeometry(0.036, 0.036, 0.21, 8);
  downBottle.rotateX(-0.76);
  downBottle.translate(0, 0.51, -0.14);
  const seatBottle = new THREE.CylinderGeometry(0.035, 0.035, 0.19, 8);
  seatBottle.rotateX(0.32);
  seatBottle.translate(0, 0.52, 0.08);
  parts.push(downBottle, seatBottle);

  // Front & rear wheel hubs
  const fHub = new THREE.CylinderGeometry(0.024, 0.024, 0.09, 8);
  fHub.rotateZ(Math.PI / 2);
  fHub.translate(0, frontHub[1], frontHub[2]);
  const rHub = new THREE.CylinderGeometry(0.028, 0.028, 0.11, 8);
  rHub.rotateZ(Math.PI / 2);
  rHub.translate(0, rearHub[1], rearHub[2]);
  parts.push(fHub, rHub);

  return mergeGeometriesSimple(parts);
}

function buildSaddleGeometry(): THREE.BufferGeometry {
  // Local origin is the seating surface. The post slides inside the sloping seat tube.
  const shell = new THREE.SphereGeometry(1, 20, 8);
  const position = shell.attributes.position;
  for (let i = 0; i < position.count; i++) {
    const z = position.getZ(i);
    const width = 0.022 + 0.054 * THREE.MathUtils.smoothstep(z, -0.35, 0.35);
    position.setXYZ(i, position.getX(i) * width, (position.getY(i) - 1) * 0.013, z * 0.125 - 0.025);
  }
  shell.computeVertexNormals();
  return mergeGeometriesSimple([
    shell,
    makeTube([0, -0.18, -0.18 * SEAT_SLOPE], [0, -0.02, -0.02 * SEAT_SLOPE], 0.013),
    makeTube([0, -0.026, -0.065], [0, -0.026, 0.045], 0.006),
  ]);
}

const CRANK_LENGTH = 0.17;

function driveDisc(radius: number, width: number, x: number, y: number, z: number) {
  return new THREE.CylinderGeometry(radius, radius, width, 20)
    .rotateZ(Math.PI / 2).translate(x, y, z);
}

function buildCrankGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [
    driveDisc(0.105, 0.008, 0.048, 0, 0),
    driveDisc(0.021, 0.15, 0, 0, 0),
  ];
  for (const side of [-1, 1]) {
    const y = -side * CRANK_LENGTH;
    parts.push(
      new THREE.BoxGeometry(0.019, CRANK_LENGTH, 0.032).translate(side * 0.066, y / 2, 0),
      driveDisc(0.016, 0.022, side * 0.066, y, 0),
      driveDisc(0.009, 0.084, side * 0.108, y, 0),
    );
  }
  return mergeGeometriesSimple(parts);
}

function buildBikeHardwareGeometry(): THREE.BufferGeometry {
  const dark = [
    // Out-front computer mount and bezel
    makeTube([0, 0.88, -0.46], [0, 0.885, -0.532], 0.008),
    new THREE.BoxGeometry(0.055, 0.017, 0.083).translate(0, 0.896, -0.532),
    // Rear derailleur hanger, knuckle, cage and jockey wheels
    makeTube([0.055, 0.34, 0.48], [0.076, 0.283, 0.505], 0.013),
    new THREE.BoxGeometry(0.04, 0.045, 0.052).translate(0.07, 0.275, 0.505),
    makeTube([0.062, 0.252, 0.5], [0.062, 0.177, 0.447], 0.011),
    driveDisc(0.022, 0.018, 0.048, 0.252, 0.5),
    driveDisc(0.024, 0.018, 0.048, 0.177, 0.447),
  ];
  const metal = [
    driveDisc(0.062, 0.012, 0.032, 0.34, 0.48),
    driveDisc(0.046, 0.014, 0.045, 0.34, 0.48),
    makeTube([0.048, 0.405, 0.04], [0.048, 0.386, 0.48], 0.003),
    makeTube([0.048, 0.34, 0.526], [0.048, 0.252, 0.522], 0.003),
    makeTube([0.048, 0.252, 0.522], [0.048, 0.166, 0.468], 0.003),
    makeTube([0.048, 0.153, 0.447], [0.048, 0.195, 0.03], 0.003),
  ];
  const screen = new THREE.BoxGeometry(0.045, 0.002, 0.067).translate(0, 0.905, -0.532);
  const parts: THREE.BufferGeometry[] = [];
  const colors: number[] = [];
  function add(geometries: THREE.BufferGeometry[], hex: number) {
    const color = new THREE.Color(hex);
    for (const geo of geometries) {
      parts.push(geo);
      const count = geo.index?.count ?? geo.attributes.position.count;
      for (let i = 0; i < count; i++) colors.push(color.r, color.g, color.b);
    }
  }
  add(dark, 0x20242a);
  add(metal, 0x939ca6);
  add([screen], 0x9fdbe2);
  const geo = mergeGeometriesSimple(parts);
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo;
}

function buildWheelGeometry(aero: boolean): THREE.BufferGeometry {
  const inner = 0.312 - (aero ? 0.064 : 0.024);
  // Revolve the rounded tread and tapered rim together, keeping both tyres 28 mm wide.
  const profile = [
    new THREE.Vector2(inner, 0),
    new THREE.Vector2(inner + 0.005, -0.009),
    new THREE.Vector2(0.31, -0.014),
    new THREE.Vector2(0.312, -0.012),
    new THREE.Vector2(0.326, -0.014),
    new THREE.Vector2(0.336, -0.010),
    new THREE.Vector2(0.34, 0),
  ];
  for (let i = profile.length - 2; i >= 0; i--) {
    profile.push(new THREE.Vector2(profile[i].x, -profile[i].y));
  }
  const geo = new THREE.LatheGeometry(profile, 40);
  const rim = new THREE.Color(aero ? 0x252a33 : 0x505660);
  const tyre = new THREE.Color(0x121316);
  const colors = [];
  for (let i = 0; i < geo.attributes.position.count; i++) {
    const color = profile[i % profile.length].x <= 0.31 ? rim : tyre;
    colors.push(color.r, color.g, color.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo.rotateZ(Math.PI / 2);
}

const HAIR_COLORS = [0x251e1b, 0x66432e, 0x392b23, 0xb18b54, 0x191719, 0x854a32, 0x625b55];

function buildHairGeometry(): THREE.BufferGeometry {
  const hair = new THREE.PlaneGeometry(1, 1, 20, 8);
  const { position, normal, uv } = hair.attributes;
  // Wrap the back of the head (+Z), raising the hairline at the temples.
  for (let i = 0; i < position.count; i++) {
    const phi = uv.getX(i) * Math.PI;
    const rear = Math.sin(phi);
    const edge = 1.78 + 0.63 * rear ** 2 + 0.025 * Math.sin(17 * phi);
    const theta = THREE.MathUtils.lerp(edge, 0.82, uv.getY(i));
    const x = -Math.cos(phi) * Math.sin(theta);
    const y = Math.cos(theta);
    const z = rear * Math.sin(theta);
    normal.setXYZ(i, x, y, z);
    position.setXYZ(i, x * 0.11, y * 0.11, z * 0.11);
  }
  return hair;
}

function createHelmetTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 96);
  ctx.fillStyle = '#353940';
  ctx.fillRect(0, 89, 256, 7);
  // The front and rear of a Three.js sphere lie at 3/4 and 1/4 of the UV wrap.
  for (const center of [64, 192]) {
    for (const slot of [-2, -1, 0, 1, 2]) {
      const x = center + slot * 15;
      const y = 48 + Math.abs(slot) * 6;
      const length = 31 - Math.abs(slot) * 6;
      ctx.beginPath();
      ctx.ellipse(x, y, 4.5, length, slot * 0.09, 0, 2 * Math.PI);
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#a8aeb5';
      ctx.stroke();
      ctx.fillStyle = '#171b23';
      ctx.fill();
    }
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  return map;
}

/** Procedural 128x128 radial aero wheel spoke & disc-brake rotor alpha texture. */
function createWheelSpokeTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size / 2;

  // 16 fine metallic spokes
  ctx.strokeStyle = 'rgba(205, 214, 224, 0.62)';
  ctx.lineWidth = 1.6;
  for (let i = 0; i < 16; i++) {
    const ang = (i / 16) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(ang) * 9, cy + Math.sin(ang) * 9);
    ctx.lineTo(cx + Math.cos(ang) * 64, cy + Math.sin(ang) * 64);
    ctx.stroke();
  }
  // Subtle metallic disc-brake rotor ring around hub
  ctx.strokeStyle = 'rgba(180, 192, 206, 0.78)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(cx, cy, 15, 0, Math.PI * 2);
  ctx.stroke();
  // Dark hub center
  ctx.fillStyle = '#1e293b';
  ctx.beginPath();
  ctx.arc(cx, cy, 8, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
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

/** Slightly widen vertical FOV on portrait mobile viewports so the peloton stays framed. */
function cameraFovForAspect(aspect: number): number {
  return aspect < 1 ? Math.min(78, 62 + (1 - aspect) * 26) : 62;
}

function createCockpitFisheyeMaterial(environmentMap: THREE.CubeTexture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uEnvironment: { value: environmentMap },
      uCameraRight: { value: new THREE.Vector3() },
      uCameraUp: { value: new THREE.Vector3() },
      uCameraForward: { value: new THREE.Vector3() },
      uTanHalfHorizontal: { value: 0 },
      uTanHalfVertical: { value: 0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform samplerCube uEnvironment;
      uniform vec3 uCameraRight;
      uniform vec3 uCameraUp;
      uniform vec3 uCameraForward;
      uniform float uTanHalfHorizontal;
      uniform float uTanHalfVertical;
      varying vec2 vUv;

      void main() {
        vec2 screen = vUv * 2.0 - 1.0;
        vec2 tangent = screen * vec2(uTanHalfHorizontal, uTanHalfVertical);
        // Inverse Panini (d = 1): widen the view smoothly without bending verticals.
        float forward = 1.0 - 0.25 * tangent.x * tangent.x;
        vec3 worldRay = normalize(
          uCameraRight * tangent.x +
          uCameraUp * tangent.y +
          uCameraForward * forward
        );
        gl_FragColor = textureCube(uEnvironment, worldRay);
        #include <colorspace_fragment>
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

export class ChaingangScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly cockpitCubeTarget: THREE.WebGLCubeRenderTarget;
  private readonly cockpitCubeCamera: THREE.CubeCamera;
  private readonly cockpitFisheyeScene: THREE.Scene;
  private readonly cockpitFisheyeCamera: THREE.OrthographicCamera;
  private readonly cockpitFisheyeMaterial: THREE.ShaderMaterial;
  private readonly sun: THREE.DirectionalLight;
  private readonly sunOffset = new THREE.Vector3(-62, 46, -42);
  private readonly sunLiveOffset = new THREE.Vector3(-62, 46, -42);
  private readonly daySunCol = new THREE.Color(0xffe0b5);
  private readonly sunsetSunCol = new THREE.Color(0xffa45c);
  private readonly dayFogCol = new THREE.Color(0xd2dde2);
  private readonly sunsetFogCol = new THREE.Color(0xebc19a);
  private readonly skyDome: { mesh: THREE.Mesh; update: (cameraPos: THREE.Vector3, elapsedSec: number, sunDir?: THREE.Vector3, evening?: number) => void };
  private readonly horizonTreeline: { mesh: THREE.Mesh; update: (px: number, groundY: number, pz: number) => void };
  private readonly waterTextures: THREE.Texture[] = [];
  private readonly lampHaloMat: THREE.MeshBasicMaterial | null;
  private readonly lampPoolMat: THREE.MeshBasicMaterial | null;
  private readonly terrain: TerrainTile;
  private readonly aerialTerrain: AerialTerrainLayer;
  private skyElapsed = 0;

  // Instanced road bikes & articulated cyclists
  private readonly frames: Record<'road' | 'aero', THREE.InstancedMesh>;
  private readonly hardwareInst: THREE.InstancedMesh;
  private readonly crankInst: THREE.InstancedMesh;
  private readonly wheels: Record<'road' | 'aero', THREE.InstancedMesh>;
  private readonly spokeInst: THREE.InstancedMesh;
  private readonly tailLightInst: THREE.InstancedMesh;
  private readonly shortsInst: THREE.InstancedMesh;
  private readonly saddleInst: THREE.InstancedMesh;
  private readonly torsoByKit = new Map<JerseyPattern, THREE.InstancedMesh>();
  private readonly torsoCounts = new Map<JerseyPattern, number>();
  private readonly sleeveInst: THREE.InstancedMesh;
  private readonly armInst: THREE.InstancedMesh;
  private readonly neckInst: THREE.InstancedMesh;
  private readonly headInst: THREE.InstancedMesh;
  private readonly hairInst: THREE.InstancedMesh;
  private readonly helmetInst: THREE.InstancedMesh;
  private readonly visorInst: THREE.InstancedMesh;
  private readonly thighInst: THREE.InstancedMesh;
  private readonly calfInst: THREE.InstancedMesh;
  private readonly sockInst: THREE.InstancedMesh;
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
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private camHeading = 0;
  private camLateral = 0;
  private camBack = 5.6;
  private camRight = 0;
  private camHeight = 2.35;
  private camLookDist = 14;
  private camLookHeight = 1.25;
  private camInitialized = false;
  private lastCamMode: CameraMode = 'chase';

  public cameraMode: CameraMode = 'chase';

  constructor(container: HTMLElement, route: Route, waypoints: RouteWaypoints, riderCount: number) {
    this.route = route;
    this.crankPhases = new Float32Array(riderCount);
    for (let i = 0; i < riderCount; i++) {
      this.crankPhases[i] = i * 1.7;
    }

    const isMobile =
      window.matchMedia('(pointer: coarse)').matches || Math.min(window.innerWidth, window.innerHeight) < 768;

    this.renderer = new THREE.WebGLRenderer({
      antialias: !isMobile,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, isMobile ? 1.5 : 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    // Warm 19:00 summer golden-hour Brabant sky dome + PMREM environment for PBR road/curb/lamp/peloton reflections
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xd2dde2);
    this.scene.fog = new THREE.FogExp2(0xd2dde2, isMobile ? 0.00205 : 0.00168);
    this.scene.environment = createGoldenHourEnvMap(this.renderer);

    const aspect = container.clientWidth / Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(
      cameraFovForAspect(aspect),
      aspect,
      0.2,
      1400,
    );
    this.cockpitCubeTarget = new THREE.WebGLCubeRenderTarget(isMobile ? 1024 : 2048, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    this.cockpitCubeCamera = new THREE.CubeCamera(this.camera.near, this.camera.far, this.cockpitCubeTarget);
    this.cockpitFisheyeMaterial = createCockpitFisheyeMaterial(this.cockpitCubeTarget.texture);
    this.cockpitFisheyeScene = new THREE.Scene();
    const cockpitFisheyeMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.cockpitFisheyeMaterial);
    cockpitFisheyeMesh.frustumCulled = false;
    this.cockpitFisheyeScene.add(cockpitFisheyeMesh);
    this.cockpitFisheyeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    // Balanced golden-hour sky/ground bounce so directional sun casts crisp volumetric contrast
    const hemi = new THREE.HemisphereLight(0xdceeff, 0x534b39, 0.78);
    this.scene.add(hemi);

    // Low golden-hour WNW evening sun with player-following shadow frustum (1024px mobile / 2048px desktop)
    const shadowSize = isMobile ? 1024 : 2048;
    this.sun = new THREE.DirectionalLight(0xffe0b5, 1.80);
    this.sun.position.copy(this.sunOffset);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(shadowSize, shadowSize);
    this.sun.shadow.camera.near = 5;
    this.sun.shadow.camera.far = 190;
    const shadowExtent = 42;
    this.sun.shadow.camera.left = -shadowExtent;
    this.sun.shadow.camera.right = shadowExtent;
    this.sun.shadow.camera.top = shadowExtent;
    this.sun.shadow.camera.bottom = -shadowExtent;
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun, this.sun.target);

    this.skyDome = createSkyDome(this.sunOffset);
    this.scene.add(this.skyDome.mesh);

    this.horizonTreeline = createHorizonTreeline();
    this.scene.add(this.horizonTreeline.mesh);

    // Elevation-following terrain tile + live PDOK Luchtfoto WMTS aerial orthophoto layer
    const groundMaterial = createGroundMaterial();
    const heightField = new RouteHeightField(route, (s) => isOnDeck(ROUTE_STRUCTURES, s));
    const water = new WaterIndex(WATER_BODIES, heightField, route.groundEle[0]);
    this.terrain = new TerrainTile(route, heightField, water, groundMaterial);
    this.terrain.mesh.receiveShadow = true;
    this.scene.add(this.terrain.mesh);
    this.aerialTerrain = new AerialTerrainLayer(
      route,
      heightField,
      water,
      this.renderer.capabilities.getMaxAnisotropy(),
      isMobile ? 1 : 2,
    );
    this.scene.add(this.aerialTerrain.group);

    // Cambered PBR road + curbs + embankments, 1:500 BGT warmup corridor, bridges, canals, side roads & furniture
    const minS = Math.max(0, waypoints.collectionS - 300);
    const maxS = Math.min(route.length, waypoints.finishS + 300);
    const groundColor = (x: number, z: number): THREE.Color => {
      const ni = heightField.nearestIndex(x, z);
      return BIOME_GROUND[ni >= 0 ? biomeAt(ROUTE_ENV, ni * route.step) : 'farmland'];
    };
    const roadPalette = createRoadMaterialPalette(this.renderer.capabilities.getMaxAnisotropy());
    const drives = new Driveways(route, heightField, water);
    this.scene.add(
      buildRealisticRoadAndVerge(
        route,
        minS,
        maxS,
        groundMaterial,
        BIOME_GROUND,
        GRASS_UV_TILE_M,
        roadPalette,
        water,
        drives,
        waypoints.collectionS,
      ),
    );
    this.scene.add(buildWarmupBgtScenery(route, heightField, roadPalette));
    this.scene.add(buildStructureMeshes(route, ROUTE_STRUCTURES, minS, maxS));
    const waterMeshes = buildWaterMeshes(water, groundMaterial, groundColor, GRASS_UV_TILE_M);
    this.scene.add(waterMeshes);
    const firstWater = waterMeshes.children[0] as THREE.Mesh | undefined;
    const firstWaterMat = firstWater?.material as THREE.MeshPhongMaterial | undefined;
    if (firstWaterMat?.map) this.waterTextures.push(firstWaterMat.map);
    if (firstWaterMat?.normalMap) this.waterTextures.push(firstWaterMat.normalMap);
    this.scene.add(buildTexturedSideRoads(ROAD_NETWORK, heightField, route, Math.max(minS, WARMUP_BGT_MAX_S), maxS, roadPalette));
    this.scene.add(buildJunctions(ROAD_NETWORK, route, minS, maxS));
    const furniture = buildRoadFurniture(route, ROAD_PROFILE, minS, maxS);
    this.scene.add(furniture);
    this.lampHaloMat = (furniture.userData.lampHaloMat as THREE.MeshBasicMaterial | undefined) ?? null;
    this.lampPoolMat = (furniture.userData.lampPoolMat as THREE.MeshBasicMaterial | undefined) ?? null;
    this.scene.add(buildMicroProps(route, waypoints.collectionS, WARMUP_BGT_MAX_S, maxS, heightField, water));
    this.scene.add(buildBrabantScenery(route, minS, maxS, ROAD_NETWORK, water, heightField, drives));
    this.scene.add(
      buildOnyvaRoadsideBanners(route, waypoints.collectionS, waypoints.startS, minS, maxS, ROAD_NETWORK, water),
    );

    // Event gantries with branded Onyva feather flags and painted start/finish lines
    this.scene.add(buildGantry(route, waypoints.startS, 'MAIN SEGMENT START', '#15803d', '#fef08a', true));
    this.scene.add(buildGantry(route, waypoints.finishS, 'FINISH · ONYVA', '#111827', '#facc15', true));

    // Instanced racing road bikes & articulated cyclists with PBR materials for crisp golden-hour highlights
    const frameMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.28, metalness: 0.45 });
    this.frames = {
      road: new THREE.InstancedMesh(buildRoadBikeFrameGeometry(false), frameMat, riderCount),
      aero: new THREE.InstancedMesh(buildRoadBikeFrameGeometry(true), frameMat, riderCount),
    };
    const wheelMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.22 });
    this.hardwareInst = new THREE.InstancedMesh(buildBikeHardwareGeometry(), wheelMat, riderCount);
    const crankMat = new THREE.MeshStandardMaterial({ color: 0x343942, metalness: 0.55, roughness: 0.32 });
    this.crankInst = new THREE.InstancedMesh(buildCrankGeometry(), crankMat, riderCount);
    this.wheels = {
      road: new THREE.InstancedMesh(buildWheelGeometry(false), wheelMat, riderCount * 2),
      aero: new THREE.InstancedMesh(buildWheelGeometry(true), wheelMat, riderCount * 2),
    };

    const spokeGeo = new THREE.CircleGeometry(0.30, 16);
    spokeGeo.rotateY(Math.PI / 2);
    const spokeMat = new THREE.MeshLambertMaterial({
      map: createWheelSpokeTexture(),
      transparent: true,
      alphaTest: 0.15,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.spokeInst = new THREE.InstancedMesh(spokeGeo, spokeMat, riderCount * 2);

    const tailLightGeo = new THREE.BoxGeometry(0.024, 0.048, 0.020);
    const tailLightMat = new THREE.MeshBasicMaterial({ color: 0xff2438 });
    this.tailLightInst = new THREE.InstancedMesh(tailLightGeo, tailLightMat, riderCount);

    // Bib shorts (pelvis/hips seated on saddle)
    const saddleMat = new THREE.MeshStandardMaterial({ color: 0x181a20, roughness: 0.58 });
    this.saddleInst = new THREE.InstancedMesh(buildSaddleGeometry(), saddleMat, riderCount);
    const shortsGeo = new THREE.CapsuleGeometry(SHORTS_RADIUS, 0.14, 6, 16);
    shortsGeo.rotateZ(Math.PI / 2);
    shortsGeo.scale(1, 1, 1.32);
    const shortsMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0.02 });
    this.shortsInst = new THREE.InstancedMesh(shortsGeo, shortsMat, riderCount);

    // Aero-tucked jersey torso: one instanced mesh per pro-team kit with its own procedural 256x256 jersey texture
    const torsoGeo = new THREE.CapsuleGeometry(0.175, 0.44, 5, 12);
    torsoGeo.scale(1.12, 1.0, 0.82); // athletic shoulders, flatter back
    // Fit the jersey along the waist-to-shoulder axis (0 to 1), with shallow rounded ends.
    const torsoPos = torsoGeo.attributes.position;
    for (let i = 0; i < torsoPos.count; i++) {
      const y = torsoPos.getY(i);
      const taper = 1 + 0.85 * Math.min(0, y);
      const along = y < 0
        ? 0.14 + (y + 0.22) * (0.14 / 0.175)
        : 0.95 + (y - 0.22) * (0.08 / 0.175);
      torsoPos.setXYZ(i, torsoPos.getX(i) * taper, along, torsoPos.getZ(i) * taper);
    }
    torsoGeo.computeVertexNormals();
    for (const kitDef of ALL_PRO_KITS) {
      const mat = new THREE.MeshStandardMaterial({
        map: createProJerseyTexture(kitDef),
        roughness: 0.78,
        metalness: 0.02,
      });
      const inst = new THREE.InstancedMesh(torsoGeo, mat, riderCount);
      inst.count = 0;
      inst.frustumCulled = false;
      this.torsoByKit.set(kitDef.id, inst);
      this.torsoCounts.set(kitDef.id, 0);
      this.scene.add(inst);
    }

    // Jersey short sleeves (upper arms) + forearms (skin)
    const sleeveGeo = new THREE.CylinderGeometry(0.050, 0.044, 1.0, 7);
    const sleeveMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.78, metalness: 0.02 });
    this.sleeveInst = new THREE.InstancedMesh(sleeveGeo, sleeveMat, riderCount * 2);

    const unitLimbGeo = new THREE.CylinderGeometry(0.041, 0.035, 1.0, 7);
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.68, metalness: 0.02 });
    this.armInst = new THREE.InstancedMesh(unitLimbGeo, skinMat, riderCount * 2);

    // Neck + head + wrap-around cycling sunglasses
    const neckGeo = new THREE.CylinderGeometry(0.048, 0.058, 0.14, 7);
    this.neckInst = new THREE.InstancedMesh(neckGeo, skinMat, riderCount);

    const headGeo = new THREE.SphereGeometry(0.105, 10, 8);
    this.headInst = new THREE.InstancedMesh(headGeo, skinMat, riderCount);
    const hairMat = new THREE.MeshStandardMaterial({ roughness: 0.92 });
    this.hairInst = new THREE.InstancedMesh(buildHairGeometry(), hairMat, riderCount);

    const visorGeo = new THREE.BoxGeometry(0.165, 0.045, 0.075);
    const visorMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.14, metalness: 0.82 });
    this.visorInst = new THREE.InstancedMesh(visorGeo, visorMat, riderCount);

    // Sleek elongated aero road helmet
    const helmetGeo = new THREE.SphereGeometry(0.125, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62);
    helmetGeo.scale(0.92, 0.86, 1.32);
    const helmetMat = new THREE.MeshStandardMaterial({
      map: createHelmetTexture(), color: 0xf0f2f5, roughness: 0.36, metalness: 0.06,
    });
    this.helmetInst = new THREE.InstancedMesh(helmetGeo, helmetMat, riderCount);

    // Animated pedaling legs: bib thighs, skin upper calves, aero cycling socks, shoes
    const thighGeo = new THREE.CylinderGeometry(0.068, 0.052, 1.0, 8);
    const thighMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0.02 });
    this.thighInst = new THREE.InstancedMesh(thighGeo, thighMat, riderCount * 2);

    const calfGeo = new THREE.CylinderGeometry(0.048, 0.038, 1.0, 8);
    this.calfInst = new THREE.InstancedMesh(calfGeo, skinMat, riderCount * 2);

    const sockGeo = new THREE.CylinderGeometry(0.041, 0.036, 1.0, 8);
    const sockMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    this.sockInst = new THREE.InstancedMesh(sockGeo, sockMat, riderCount * 2);

    const shoeGeo = new THREE.BoxGeometry(0.085, 0.065, 0.21);
    const shoeMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    this.shoeInst = new THREE.InstancedMesh(shoeGeo, shoeMat, riderCount * 2);

    const shadowGeo = new THREE.CircleGeometry(0.65, 12);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    this.shadowInst = new THREE.InstancedMesh(shadowGeo, shadowMat, riderCount);

    for (const inst of this.torsoByKit.values()) {
      inst.castShadow = true;
    }

    for (const inst of [
      this.frames.road, this.frames.aero,
      this.wheels.road, this.wheels.aero,
      this.hardwareInst,
      this.crankInst,
      this.spokeInst,
      this.tailLightInst,
      this.saddleInst,
      this.shortsInst,
      this.sleeveInst,
      this.armInst,
      this.neckInst,
      this.headInst,
      this.hairInst,
      this.visorInst,
      this.helmetInst,
      this.thighInst,
      this.calfInst,
      this.sockInst,
      this.shoeInst,
      this.shadowInst,
    ]) {
      inst.frustumCulled = false;
      if (inst !== this.shadowInst && inst !== this.spokeInst && inst !== this.tailLightInst) inst.castShadow = true;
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
    const aspect = width / Math.max(1, height);
    this.camera.aspect = aspect;
    this.camera.fov = cameraFovForAspect(aspect);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  private renderCockpitFisheye(): void {
    this.cockpitCubeCamera.position.copy(this.camera.position);
    const shadowAutoUpdate = this.renderer.shadowMap.autoUpdate;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    try {
      this.cockpitCubeCamera.update(this.renderer, this.scene);
    } finally {
      this.renderer.shadowMap.autoUpdate = shadowAutoUpdate;
    }

    this.camera.getWorldDirection(this.tmpDir);
    this.cockpitFisheyeMaterial.uniforms.uCameraForward.value.copy(this.tmpDir);
    this.tmpVecA.setFromMatrixColumn(this.camera.matrixWorld, 0);
    this.cockpitFisheyeMaterial.uniforms.uCameraRight.value.copy(this.tmpVecA);
    this.tmpVecA.setFromMatrixColumn(this.camera.matrixWorld, 1);
    this.cockpitFisheyeMaterial.uniforms.uCameraUp.value.copy(this.tmpVecA);

    const verticalHalfAngleTan = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    this.cockpitFisheyeMaterial.uniforms.uTanHalfHorizontal.value = verticalHalfAngleTan * this.camera.aspect;
    this.cockpitFisheyeMaterial.uniforms.uTanHalfVertical.value = verticalHalfAngleTan;
    this.renderer.render(this.cockpitFisheyeScene, this.cockpitFisheyeCamera);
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
    radiusScale = 1,
  ): void {
    this.tmpVecA.set(ax, ay, az);
    this.tmpVecB.set(bx, by, bz);
    this.tmpDir.subVectors(this.tmpVecB, this.tmpVecA);
    const len = Math.max(0.05, this.tmpDir.length());
    this.tmpMid.addVectors(this.tmpVecA, this.tmpVecB).multiplyScalar(0.5);
    this.tmpQuat.setFromUnitVectors(this.upAxis, this.tmpDir.divideScalar(len));
    this.tmpScale.set(radiusScale, len, radiusScale);
    this.localMatrix.compose(this.tmpMid, this.tmpQuat, this.tmpScale);
    this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
    inst.setMatrixAt(index, this.composedMatrix);
  }

  public render(sim: PelotonSim, dt: number, renderAlpha = 1): void {
    const color = new THREE.Color();
    const riders = sim.riders;
    this.frames.road.count = this.frames.aero.count = 0;
    this.wheels.road.count = this.wheels.aero.count = 0;

    for (const key of this.torsoCounts.keys()) {
      this.torsoCounts.set(key, 0);
    }

    for (let i = 0; i < riders.length; i++) {
      const r = riders[i];
      // Sub-frame interpolation between previous and current fixed physics step removes 60 Hz judder
      const renderS = r.prevS + (r.s - r.prevS) * renderAlpha;
      const renderLat = r.prevLateral + (r.lateral - r.prevLateral) * renderAlpha;

      // Hide the player's own avatar in first-person cockpit mode so it never obstructs the view
      if (r.isPlayer && this.cameraMode === 'cockpit') {
        this.hardwareInst.setMatrixAt(i, this.zeroMatrix);
        this.crankInst.setMatrixAt(i, this.zeroMatrix);
        this.spokeInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.spokeInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.tailLightInst.setMatrixAt(i, this.zeroMatrix);
        this.saddleInst.setMatrixAt(i, this.zeroMatrix);
        this.shortsInst.setMatrixAt(i, this.zeroMatrix);
        this.sleeveInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.sleeveInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.armInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.armInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.neckInst.setMatrixAt(i, this.zeroMatrix);
        this.headInst.setMatrixAt(i, this.zeroMatrix);
        this.hairInst.setMatrixAt(i, this.zeroMatrix);
        this.visorInst.setMatrixAt(i, this.zeroMatrix);
        this.helmetInst.setMatrixAt(i, this.zeroMatrix);
        this.thighInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.thighInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.calfInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.calfInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.sockInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.sockInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.shoeInst.setMatrixAt(i * 2, this.zeroMatrix);
        this.shoeInst.setMatrixAt(i * 2 + 1, this.zeroMatrix);
        this.shadowInst.setMatrixAt(i, this.zeroMatrix);
        this.playerRing.visible = false;
        continue;
      }

      sampleRoute(this.route, renderS, this.sample);
      sampleRoute(this.route, renderS + 12, this.sampleAhead);
      routeToWorld(this.sample, renderLat, this.worldPos);

      const yaw = -this.sample.heading;
      const x = this.worldPos.x;
      const y = this.worldPos.y + junctionLift(renderS);
      const z = this.worldPos.z;

      // Per-rider physical proportions (height 1.66–1.94 m, build breadth 0.85–1.19, posture tuck)
      const hScale = r.heightM / 1.79;
      const wScale = r.buildWidth;
      const frameScaleY = 0.85 + 0.15 * hScale; // taller riders have taller frames / higher saddles
      const tuckDrop = (r.tuckFactor - 0.5) * 0.12;

      // Subtle corner banking lean based on upcoming heading turn & speed
      const dHeading = Math.atan2(
        Math.sin(this.sampleAhead.heading - this.sample.heading),
        Math.cos(this.sampleAhead.heading - this.sample.heading),
      );
      const lean = Math.max(-0.26, Math.min(0.26, -dHeading * (r.speed / 12) * 1.4));

      // Contact shadow stays flat on asphalt, scaled with rider build
      this.dummy.position.set(x, y + 0.08, z);
      this.dummy.rotation.set(0, yaw, 0);
      this.dummy.scale.set(0.55 * wScale, 1, 1.45 * (0.92 + 0.08 * hScale));
      this.dummy.updateMatrix();
      this.shadowInst.setMatrixAt(i, this.dummy.matrix);

      // Rider base transform (forward = -Z, up = +Y, right = +X)
      this.dummy.position.set(x, y + 0.06, z);
      this.dummy.rotation.set(0, yaw, lean, 'YXZ');
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.riderMatrix.copy(this.dummy.matrix);

      // Road bike frame scaled subtly for rider height (wheels remain standard 700c)
      this.localMatrix.makeScale(1, frameScaleY, 0.94 + 0.06 * hScale);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      const frames = this.frames[r.bike];
      const wheels = this.wheels[r.bike];
      const bikeIndex = frames.count++;
      frames.setMatrixAt(bikeIndex, this.composedMatrix);
      this.hardwareInst.setMatrixAt(i, this.composedMatrix);

      // Accumulate crank phase smoothly (forward pedaling: Top -> Front -> Bottom -> Back)
      if (r.speed > 0.3 && r.cadenceRpm > 0) {
        this.crankPhases[i] =
          (this.crankPhases[i] + dt * (r.cadenceRpm / 60) * Math.PI * 2) % (Math.PI * 2);
      }
      const crankAngle = this.crankPhases[i];
      const wheelZ = 0.94 + 0.06 * hScale;
      const bbY = 0.30 * frameScaleY;
      const bbZ = 0.04 * wheelZ;
      this.localMatrix.makeRotationX(-crankAngle).setPosition(0, bbY, bbZ);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.crankInst.setMatrixAt(i, this.composedMatrix);

      // Rolling distance drives the spokes even when the rider is coasting.
      const wheelSpin = -renderS / 0.34;

      // Front & rear 700c wheels + spinning aero spoke discs
      this.localMatrix.makeTranslation(0, 0.34, -0.52 * wheelZ);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      wheels.setMatrixAt(wheels.count++, this.composedMatrix);
      this.dummy.position.set(0, 0.34, -0.52 * wheelZ);
      this.dummy.rotation.set(wheelSpin, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.spokeInst.setMatrixAt(i * 2, this.composedMatrix);

      this.localMatrix.makeTranslation(0, 0.34, 0.48 * wheelZ);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      wheels.setMatrixAt(wheels.count++, this.composedMatrix);
      this.dummy.position.set(0, 0.34, 0.48 * wheelZ);
      this.dummy.rotation.set(wheelSpin, 0, 0);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.spokeInst.setMatrixAt(i * 2 + 1, this.composedMatrix);

      const hipY = 0.30 + 0.64 * hScale;
      const shortsY = hipY + 0.02;
      const saddleY = shortsY - SHORTS_RADIUS;
      const saddleZ = (0.04 + (saddleY / frameScaleY - 0.30) * SEAT_SLOPE) * wheelZ;
      this.localMatrix.makeTranslation(0, saddleY, saddleZ);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.saddleInst.setMatrixAt(i, this.composedMatrix);

      this.localMatrix.makeTranslation(0, saddleY - 0.055, saddleZ - 0.055 * SEAT_SLOPE + 0.022);
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
      this.tailLightInst.setMatrixAt(i, this.composedMatrix);

      const rock = r.speed > 0.5 ? Math.sin(crankAngle) * 0.015 : 0;

      // Key anatomical anchors scaled to rider height, breadth, and aero tuck
      const hipZ = 0.20 * (0.94 + 0.06 * hScale);
      const shoulderY = hipY + 0.37 * hScale - tuckDrop + rock;
      const shoulderZ = hipZ - 0.40 * hScale;
      const shoulderX = 0.17 * wScale;
      const hoodY = 0.87 * frameScaleY;
      const hoodZ = -0.52 * wheelZ;
      const hoodX = 0.20;

      // Pelvis / bib shorts on saddle
      const shortsZ = saddleZ - 0.025;
      this.dummy.position.set(0, shortsY, shortsZ);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(wScale, 1, 0.92 + 0.08 * wScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.shortsInst.setMatrixAt(i, this.composedMatrix);

      // Aero-tucked jersey torso rendered into its team's textured InstancedMesh
      const torsoY = shoulderY - shortsY;
      const torsoZ = shoulderZ - shortsZ;
      this.dummy.position.set(0, shortsY, shortsZ);
      this.dummy.rotation.set(Math.atan2(torsoZ, torsoY), 0, 0);
      this.dummy.scale.set(wScale, Math.hypot(torsoY, torsoZ), 0.90 + 0.10 * wScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      const kitInst = this.torsoByKit.get(r.kit.id);
      if (kitInst) {
        const idx = this.torsoCounts.get(r.kit.id) ?? 0;
        kitInst.setMatrixAt(idx, this.composedMatrix);
        this.torsoCounts.set(r.kit.id, idx + 1);
      }

      // Short sleeves (shoulder -> mid-arm) + skin forearms (mid-arm -> handlebar hoods)
      const limbR = 0.88 + 0.14 * wScale;
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const sx = sgn * shoulderX;
        const sy = shoulderY;
        const sz = shoulderZ;
        const hx = sgn * hoodX;
        const ex = sx + (hx - sx) * 0.46;
        const ey = sy + (hoodY - sy) * 0.52 - 0.03;
        const ez = sz + (hoodZ - sz) * 0.46;
        const idx = i * 2 + side;
        this.setLimbMatrix(this.sleeveInst, idx, sx, sy, sz, ex, ey, ez, limbR);
        this.setLimbMatrix(this.armInst, idx, ex, ey, ez, hx, hoodY, hoodZ, limbR);
      }

      // Neck, head, sunglasses & sleek aero helmet
      const headScale = 0.94 + 0.06 * hScale;
      const headY = shoulderY + 0.12 * hScale;
      const headZ = shoulderZ - 0.10 * hScale;
      this.dummy.position.set(0, (shoulderY + headY) * 0.5 + 0.01, (shoulderZ + headZ) * 0.5);
      this.dummy.rotation.set(-0.68, 0, 0);
      this.dummy.scale.set(headScale, headScale, headScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.neckInst.setMatrixAt(i, this.composedMatrix);

      this.dummy.position.set(0, headY, headZ);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(headScale, headScale, headScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.headInst.setMatrixAt(i, this.composedMatrix);
      this.hairInst.setMatrixAt(i, this.composedMatrix);
      this.hairInst.setColorAt(i, color.setHex(HAIR_COLORS[r.id % HAIR_COLORS.length]));

      this.dummy.position.set(0, headY + 0.01 * headScale, headZ - 0.08 * headScale);
      this.dummy.rotation.set(-0.15, 0, 0);
      this.dummy.scale.set(headScale, headScale, headScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.visorInst.setMatrixAt(i, this.composedMatrix);

      this.dummy.position.set(0, headY + 0.04 * headScale, headZ + 0.01);
      this.dummy.rotation.set(-0.22 - (r.tuckFactor - 0.5) * 0.12, 0, 0);
      this.dummy.scale.set(headScale, headScale, headScale);
      this.dummy.updateMatrix();
      this.composedMatrix.multiplyMatrices(this.riderMatrix, this.dummy.matrix);
      this.helmetInst.setMatrixAt(i, this.composedMatrix);

      // 2-bone IK animated pedaling legs scaled to rider height (left & right cranks 180° apart)
      const thighLen = 0.43 * hScale;
      const shinLen = 0.41 * hScale;
      for (let side = 0; side < 2; side++) {
        const sgn = side === 0 ? -1 : 1;
        const angle = crankAngle + side * Math.PI;
        const hipX = sgn * 0.105 * wScale;
        const kneeX = sgn * (0.115 * (0.7 + 0.3 * wScale));
        const footX = sgn * 0.125;
        const footY = bbY + Math.cos(angle) * CRANK_LENGTH + 0.035;
        const footZ = bbZ - Math.sin(angle) * CRANK_LENGTH;
        const knee = solveKneeYZ(hipY, hipZ, footY, footZ, thighLen, shinLen);

        // Split lower leg into upper calf (skin) and lower aero sock
        const sockY = knee.y + (footY + 0.03 - knee.y) * 0.58;
        const sockZ = knee.z + (footZ - knee.z) * 0.58;
        const sockX = kneeX + (footX - kneeX) * 0.58;

        const idx = i * 2 + side;
        this.setLimbMatrix(this.thighInst, idx, hipX, hipY, hipZ, kneeX, knee.y, knee.z, limbR);
        this.setLimbMatrix(this.calfInst, idx, kneeX, knee.y, knee.z, sockX, sockY, sockZ, limbR);
        this.setLimbMatrix(this.sockInst, idx, sockX, sockY, sockZ, footX, footY + 0.03, footZ, limbR);

        this.localMatrix.makeTranslation(footX, footY, footZ - 0.04);
        this.composedMatrix.multiplyMatrices(this.riderMatrix, this.localMatrix);
        this.shoeInst.setMatrixAt(idx, this.composedMatrix);
      }

      // Per-rider pro-team kit colors
      const kit = r.kit;
      color.setHex(kit.frameHex);
      frames.setColorAt(bikeIndex, color);
      color.setHex(kit.sleeveHex);
      this.sleeveInst.setColorAt(i * 2, color);
      this.sleeveInst.setColorAt(i * 2 + 1, color);
      color.setHex(kit.bibHex);
      this.shortsInst.setColorAt(i, color);
      this.thighInst.setColorAt(i * 2, color);
      this.thighInst.setColorAt(i * 2 + 1, color);
      color.setHex(kit.helmetHex);
      this.helmetInst.setColorAt(i, color);
      color.setHex(kit.skinHex);
      this.neckInst.setColorAt(i, color);
      this.headInst.setColorAt(i, color);
      this.armInst.setColorAt(i * 2, color);
      this.armInst.setColorAt(i * 2 + 1, color);
      this.calfInst.setColorAt(i * 2, color);
      this.calfInst.setColorAt(i * 2 + 1, color);
      color.setHex(kit.sockHex);
      this.sockInst.setColorAt(i * 2, color);
      this.sockInst.setColorAt(i * 2 + 1, color);
      color.setHex(kit.shoeHex);
      this.shoeInst.setColorAt(i * 2, color);
      this.shoeInst.setColorAt(i * 2 + 1, color);

      if (r.isPlayer) {
        this.playerRing.position.set(x, y + 0.08, z);
        this.playerRing.visible = this.cameraMode !== 'cockpit';
      }
    }

    for (const [kitId, inst] of this.torsoByKit) {
      inst.count = this.torsoCounts.get(kitId) ?? 0;
      inst.instanceMatrix.needsUpdate = true;
    }

    for (const inst of [
      this.frames.road, this.frames.aero,
      this.wheels.road, this.wheels.aero,
      this.hardwareInst,
      this.crankInst,
      this.spokeInst,
      this.tailLightInst,
      this.saddleInst,
      this.shortsInst,
      this.sleeveInst,
      this.armInst,
      this.neckInst,
      this.headInst,
      this.hairInst,
      this.visorInst,
      this.helmetInst,
      this.thighInst,
      this.calfInst,
      this.sockInst,
      this.shoeInst,
      this.shadowInst,
    ]) {
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    }

    // Update camera & terrain tile around player's exact sub-frame interpolated position
    const p = sim.player;
    const pRenderS = p.prevS + (p.s - p.prevS) * renderAlpha;
    const pRenderLat = p.prevLateral + (p.lateral - p.prevLateral) * renderAlpha;
    sampleRoute(this.route, pRenderS, this.sample);
    routeToWorld(this.sample, pRenderLat, this.worldPos);

    this.terrain.update(this.worldPos.x, this.worldPos.z, this.worldPos.y);
    this.aerialTerrain.update(this.worldPos.x, this.worldPos.z, this.worldPos.y);

    // Live 19:00 -> 20:30 golden-hour-to-sunset lighting progression driven by simTimeSec
    const evening = Math.max(0, Math.min(1, (sim.simTimeSec - 600) / 5000));
    this.sunLiveOffset.set(
      this.sunOffset.x - evening * 14,
      this.sunOffset.y - evening * 24,
      this.sunOffset.z - evening * 8,
    );
    this.sun.color.copy(this.daySunCol).lerp(this.sunsetSunCol, evening);
    this.sun.intensity = 1.80 - evening * 0.25;
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.copy(this.dayFogCol).lerp(this.sunsetFogCol, evening);
    }
    if (this.scene.background instanceof THREE.Color) {
      this.scene.background.copy(this.dayFogCol).lerp(this.sunsetFogCol, evening);
    }
    if (this.lampHaloMat) {
      this.lampHaloMat.opacity = Math.max(0, Math.min(0.62, (evening - 0.35) * 0.95));
      this.lampHaloMat.visible = this.lampHaloMat.opacity > 0;
    }
    if (this.lampPoolMat) {
      this.lampPoolMat.opacity = Math.max(0, Math.min(0.24, (evening - 0.40) * 0.42));
      this.lampPoolMat.visible = this.lampPoolMat.opacity > 0;
    }

    // Bias the same shadow budget towards the visible road, retaining the chase camera behind.
    const sx = Math.round((this.worldPos.x + 13 * Math.sin(this.sample.heading)) / 2) * 2;
    const sz = Math.round((this.worldPos.z - 13 * Math.cos(this.sample.heading)) / 2) * 2;
    this.sun.target.position.set(sx, this.worldPos.y, sz);
    this.sun.position.set(sx + this.sunLiveOffset.x, this.worldPos.y + this.sunLiveOffset.y, sz + this.sunLiveOffset.z);
    this.sun.target.updateMatrixWorld();

    // Target camera rig offsets in the player's heading frame (zero longitudinal trailing lag!)
    let targetBack = 5.6;
    let targetRight = 0;
    let targetHeight = 2.35;
    let targetLookDist = 14;
    let targetLookHeight = 1.25;

    if (this.cameraMode === 'cockpit') {
      targetBack = -0.45; // ahead of bottom bracket, at rider eye position
      targetRight = 0;
      targetHeight = 1.48;
      targetLookDist = 24;
      targetLookHeight = 1.32;
    } else if (this.cameraMode === 'echelon') {
      targetBack = 6.5;
      targetRight = 5.2;
      targetHeight = 3.8;
      targetLookDist = 6.0;
      targetLookHeight = 1.2;
    }

    const modeChanged = this.cameraMode !== this.lastCamMode;
    const snapRig = !this.camInitialized || (modeChanged && (this.cameraMode === 'cockpit' || this.lastCamMode === 'cockpit'));
    this.lastCamMode = this.cameraMode;

    if (!this.camInitialized) {
      this.camHeading = this.sample.heading;
      this.camLateral = pRenderLat;
      this.camInitialized = true;
    } else {
      // Frame-rate independent exponential damping for heading & lateral sway
      const headAlpha = 1 - Math.exp(-(this.cameraMode === 'cockpit' ? 12 : 6.5) * dt);
      const dH = Math.atan2(
        Math.sin(this.sample.heading - this.camHeading),
        Math.cos(this.sample.heading - this.camHeading),
      );
      this.camHeading += dH * headAlpha;

      const latAlpha = 1 - Math.exp(-(this.cameraMode === 'cockpit' ? 18 : 5.5) * dt);
      this.camLateral += (pRenderLat - this.camLateral) * latAlpha;
    }

    if (snapRig) {
      this.camBack = targetBack;
      this.camRight = targetRight;
      this.camHeight = targetHeight;
      this.camLookDist = targetLookDist;
      this.camLookHeight = targetLookHeight;
    } else {
      const rigAlpha = 1 - Math.exp(-9.0 * dt);
      this.camBack += (targetBack - this.camBack) * rigAlpha;
      this.camRight += (targetRight - this.camRight) * rigAlpha;
      this.camHeight += (targetHeight - this.camHeight) * rigAlpha;
      this.camLookDist += (targetLookDist - this.camLookDist) * rigAlpha;
      this.camLookHeight += (targetLookHeight - this.camLookHeight) * rigAlpha;
    }

    // Anchor longitudinally to the exact interpolated road point (eliminates v/k trailing lag & dt jitter)
    const anchorX = this.sample.x + Math.cos(this.sample.heading) * this.camLateral;
    const anchorY = this.sample.ele + junctionLift(pRenderS);
    const anchorZ = this.sample.z + Math.sin(this.sample.heading) * this.camLateral;

    const fx = Math.sin(this.camHeading);
    const fz = -Math.cos(this.camHeading);
    const rx = Math.cos(this.camHeading);
    const rz = Math.sin(this.camHeading);

    // Subtle surface-linked road-feel micro-vibration (gentle cobble hum on klinkers, rhythmic slab joints on concrete)
    let roadBobY = 0;
    if (p.speed > 1.5) {
      const surf = routeSurfaceAt(roadSegmentAt(ROAD_PROFILE, pRenderS), pRenderS);
      const spdScale = Math.min(1, p.speed / 10);
      if (surf === 'klinkers') {
        roadBobY = (Math.sin(pRenderS * 18.0) * 0.008 + Math.sin(pRenderS * 31.0) * 0.004) * spdScale;
      } else if (surf === 'concrete') {
        const jointPhase = ((pRenderS % 5.5) + 5.5) % 5.5;
        roadBobY = jointPhase < 0.35 ? -0.009 * Math.sin((jointPhase / 0.35) * Math.PI) * spdScale : 0;
      } else if (surf === 'gravel') {
        roadBobY = (Math.sin(pRenderS * 14.0) * 0.007 + Math.cos(pRenderS * 27.0) * 0.005) * spdScale;
      }
    }

    this.camera.position.set(
      anchorX - fx * this.camBack + rx * this.camRight,
      anchorY + this.camHeight + roadBobY,
      anchorZ - fz * this.camBack + rz * this.camRight,
    );
    this.camera.lookAt(
      anchorX + fx * this.camLookDist,
      anchorY + this.camLookHeight + roadBobY * 0.4,
      anchorZ + fz * this.camLookDist,
    );

    // Subtle speed-linked FOV widening so 42+ km/h chaingang surges feel genuinely fast
    const baseFov = cameraFovForAspect(this.camera.aspect);
    const targetFov = baseFov + Math.max(0, Math.min(6.5, (p.speed - 5) * 0.65));
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov += (targetFov - this.camera.fov) * (1 - Math.exp(-3.5 * dt));
      this.camera.updateProjectionMatrix();
    }

    this.skyElapsed += dt;
    FOLIAGE_WIND_UNIFORM.value = this.skyElapsed;
    for (const wt of this.waterTextures) {
      wt.offset.set(this.skyElapsed * 0.015, this.skyElapsed * 0.009);
    }
    this.skyDome.update(this.camera.position, this.skyElapsed, this.sunLiveOffset, evening);
    this.horizonTreeline.update(anchorX, this.sample.ground, anchorZ);

    if (this.cameraMode === 'cockpit') {
      this.renderCockpitFisheye();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }
}
