import * as THREE from 'three';
import type { Driveways } from './roadside.ts';
import { ROUTE_ENV, biomeAt, roadsideBiome, type BiomeType } from './environment.ts';
import {
  ROAD_PROFILE,
  junctionLift,
  junctionTables,
  roadSegmentAt,
  routeMaterialAt,
  smoothRoadHalfWidthAt,
  type RoadMaterialKey,
  type RouteRoadProfile,
} from './roadProfile.ts';
import { ROAD_NETWORK, RoadKind, type RoadKindCode, type RoadNetwork } from './roads.ts';
import { routeToWorld, sampleRoute, type Route, type RouteSample } from './route.ts';
import { ROUTE_STRUCTURES, overpassLift } from './structures.ts';
import { isOnDeck, type WaterIndex } from './structureMeshes.ts';
import {
  TERRAIN_OFFSET_M,
  VERGE_INNER_M,
  VERGE_OUTER_M,
  vergeHeight,
  type RouteHeightField,
} from './terrain.ts';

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

/** Generate a heightfield-derived tangent-space normal map from a 2D grayscale height array. */
function heightToNormalTexture(
  heights: Float32Array,
  size: number,
  strength: number,
  wrapS: THREE.Wrapping,
  anisotropy: number,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * strength;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * strength;
      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv;
      ny *= inv;
      nz *= inv;
      const o = (y * size + x) * 4;
      data[o] = Math.round((nx * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = wrapS;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = anisotropy;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function buildAsphaltMaps(
  size: number,
  seed: number,
  wrapS: THREE.Wrapping,
  anisotropy: number,
): { normal: THREE.DataTexture; roughness: THREE.CanvasTexture } {
  const rand = mulberry32(seed);
  const h = new Float32Array(size * size);
  for (let i = 0; i < h.length; i++) {
    h[i] = rand() * 0.65 + rand() * 0.35;
  }
  // Subtle longitudinal aggregate streaks & occasional micro-crack
  for (let c = 0; c < 5; c++) {
    let cx = Math.floor(rand() * size);
    for (let y = 0; y < size; y++) {
      if (rand() < 0.2) cx = (cx + (rand() > 0.5 ? 1 : -1) + size) % size;
      h[y * size + cx] *= 0.25;
    }
  }
  const normal = heightToNormalTexture(h, size, 1.35, wrapS, anisotropy);

  // Roughness: smoother/glossier in the two wheel tracks so low golden-hour sun glints off them
  const rCanvas = document.createElement('canvas');
  rCanvas.width = size;
  rCanvas.height = size;
  const rctx = rCanvas.getContext('2d')!;
  rctx.fillStyle = '#cfcfcf'; // ~0.81 base asphalt roughness
  rctx.fillRect(0, 0, size, size);

  if (wrapS === THREE.ClampToEdgeWrapping) {
    // Two wheel tracks per lane (polished slightly smoother: ~0.62 roughness)
    for (const trackU of [0.26, 0.39, 0.61, 0.74]) {
      const gx = trackU * size;
      const grad = rctx.createLinearGradient(gx - size * 0.06, 0, gx + size * 0.06, 0);
      grad.addColorStop(0, 'rgba(130,130,130,0)');
      grad.addColorStop(0.5, 'rgba(130,130,130,0.45)');
      grad.addColorStop(1, 'rgba(130,130,130,0)');
      rctx.fillStyle = grad;
      rctx.fillRect(gx - size * 0.06, 0, size * 0.12, size);
    }
  }
  for (let i = 0; i < 6500; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const v = 175 + Math.floor(rand() * 60);
    rctx.fillStyle = `rgba(${v},${v},${v},0.35)`;
    rctx.fillRect(x, y, 2, 2);
  }
  const roughness = new THREE.CanvasTexture(rCanvas);
  roughness.wrapS = wrapS;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.anisotropy = anisotropy;
  return { normal, roughness };
}

function buildKlinkersMaps(
  size: number,
  anisotropy: number,
): { map: THREE.CanvasTexture; normal: THREE.DataTexture; roughness: THREE.CanvasTexture } {
  const rand = mulberry32(711);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const rCanvas = document.createElement('canvas');
  rCanvas.width = size;
  rCanvas.height = size;
  const rctx = rCanvas.getContext('2d')!;

  // Sand joints background (warm Dutch paving sand)
  ctx.fillStyle = '#726557';
  ctx.fillRect(0, 0, size, size);
  rctx.fillStyle = '#e8e8e8';
  rctx.fillRect(0, 0, size, size);

  const heights = new Float32Array(size * size);
  heights.fill(0.18);

  // Interlocking 2:1 herringbone. Wrap boundary bricks across the tile seam.
  const rows = 32;
  const unit = size / rows;
  const gap = 1.5;
  const shades = Array.from({ length: rows * rows }, () => rand());
  for (let row = -1; row < rows; row++) {
    for (let col = -1; col < rows; col++) {
      const phase = (col - row + rows) % 4;
      if (phase !== 0 && phase !== 3) continue;
      const bx = col * unit, by = row * unit;
      const bw = phase === 0 ? 2 * unit : unit;
      const bh = phase === 0 ? unit : 2 * unit;
      const shade = shades[((row + rows) % rows) * rows + (col + rows) % rows];
      const v = 115 + Math.floor(shade * 33);
      ctx.fillStyle = `rgb(${v + 17},${v + 4},${v - 8})`;
      ctx.fillRect(bx + gap * 0.5, by + gap * 0.5, bw - gap, bh - gap);

      const rv = 175 + Math.floor(shade * 45);
      rctx.fillStyle = `rgb(${rv},${rv},${rv})`;
      rctx.fillRect(bx + gap * 0.5, by + gap * 0.5, bw - gap, bh - gap);

      const x0 = Math.max(0, bx + 1);
      const x1 = Math.min(size, bx + bw - 1);
      const y0 = Math.max(0, by + 1);
      const y1 = Math.min(size, by + bh - 1);
      const brickH = 0.72 + shade * 0.25;
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          heights[py * size + px] = brickH;
        }
      }
    }
  }

  const map = new THREE.CanvasTexture(canvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = anisotropy;
  map.colorSpace = THREE.SRGBColorSpace;

  const roughness = new THREE.CanvasTexture(rCanvas);
  roughness.wrapS = THREE.RepeatWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.anisotropy = anisotropy;

  const normal = heightToNormalTexture(heights, size, 1.5, THREE.RepeatWrapping, anisotropy);
  return { map, normal, roughness };
}

function paintAsphaltBase(ctx: CanvasRenderingContext2D, size: number, baseRgb: [number, number, number], seed: number): void {
  const rand = mulberry32(seed);
  ctx.fillStyle = `rgb(${baseRgb[0]},${baseRgb[1]},${baseRgb[2]})`;
  ctx.fillRect(0, 0, size, size);

  // Subtle macro tonal patches so asphalt doesn't look uniform
  for (let i = 0; i < 36; i++) {
    const px = rand() * size;
    const py = rand() * size;
    const rad = 28 + rand() * 64;
    const delta = rand() > 0.5 ? 10 : -9;
    const g = ctx.createRadialGradient(px, py, 4, px, py, rad);
    g.addColorStop(0, `rgba(${Math.max(0, baseRgb[0] + delta)},${Math.max(0, baseRgb[1] + delta)},${Math.max(0, baseRgb[2] + delta)},0.22)`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(px - rad, py - rad, rad * 2, rad * 2);
  }

  // Subtle darker worn wheel tracks
  for (const trackU of [0.27, 0.40, 0.60, 0.73]) {
    const gx = trackU * size;
    const grad = ctx.createLinearGradient(gx - 22, 0, gx + 22, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.5, 'rgba(0,0,0,0.14)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(gx - 22, 0, 44, size);
  }

  // Fine mineral aggregate speckle
  for (let i = 0; i < 11000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const d = Math.floor((rand() - 0.48) * 34);
    ctx.fillStyle = `rgb(${Math.max(0, Math.min(255, baseRgb[0] + d))},${Math.max(0, Math.min(255, baseRgb[1] + d))},${Math.max(0, Math.min(255, baseRgb[2] + d))})`;
    ctx.fillRect(x, y, 2, 2);
  }

  // Slight weathered sandy/dusty outer shoulder edge
  const leftEdge = ctx.createLinearGradient(0, 0, 16, 0);
  leftEdge.addColorStop(0, 'rgba(110, 102, 88, 0.45)');
  leftEdge.addColorStop(1, 'rgba(110, 102, 88, 0)');
  ctx.fillStyle = leftEdge;
  ctx.fillRect(0, 0, 16, size);
  const rightEdge = ctx.createLinearGradient(size, 0, size - 16, 0);
  rightEdge.addColorStop(0, 'rgba(110, 102, 88, 0.45)');
  rightEdge.addColorStop(1, 'rgba(110, 102, 88, 0)');
  ctx.fillStyle = rightEdge;
  ctx.fillRect(size - 16, 0, 16, size);
}

function drawDashedLine(
  ctx: CanvasRenderingContext2D,
  x: number,
  width: number,
  size: number,
  dashPx: number,
  gapPx: number,
  color = '#e5e7eb',
): void {
  ctx.fillStyle = color;
  const period = dashPx + gapPx;
  for (let y = Math.floor(gapPx * 0.5); y < size; y += period) {
    ctx.fillRect(x - width * 0.5, y, width, Math.min(dashPx, size - y));
  }
}

export interface RoadMaterialPalette {
  materials: THREE.MeshStandardMaterial[];
  indexByKey: Record<RoadMaterialKey, number>;
  sideMaterials: Record<RoadKindCode, THREE.MeshStandardMaterial>;
}

const MATERIAL_KEYS: readonly RoadMaterialKey[] = [
  'red_table',
  'fietspad_grey',
  'park_path',
  'underpass',
  'asphalt_rural60',
  'asphalt_lane',
  'asphalt_sandy',
  'asphalt_regional80',
  'asphalt_cyclelane',
  'asphalt_urban',
  'fietspad',
  'klinkers',
  'concrete',
  'gravel',
];

/** Build PBR road materials (albedo + normal + roughness) for all 8 Dutch surface/marking styles + side roads. */
export function createRoadMaterialPalette(maxAnisotropy: number): RoadMaterialPalette {
  const aniso = Math.min(16, Math.max(4, maxAnisotropy));
  const size = 512;
  const sharedAsphalt = buildAsphaltMaps(size, 42, THREE.ClampToEdgeWrapping, aniso);
  const sharedSideAsphalt = buildAsphaltMaps(256, 137, THREE.RepeatWrapping, aniso);

  const makeAlbedo = (draw: (ctx: CanvasRenderingContext2D) => void, wrapS: THREE.Wrapping = THREE.ClampToEdgeWrapping): THREE.CanvasTexture => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    draw(ctx);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = wrapS;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = aniso;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  const makeMat = (
    map: THREE.Texture,
    normalMap: THREE.Texture,
    roughnessMap: THREE.Texture,
    roughness = 0.92,
    normalScale = 0.7,
  ): THREE.MeshStandardMaterial =>
    new THREE.MeshStandardMaterial({
      map,
      normalMap,
      normalScale: new THREE.Vector2(normalScale, normalScale),
      roughnessMap,
      roughness,
      metalness: 0.04,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });

  // 1. Dutch 60 km/h rural road: dark asphalt, dashed white edge lines, NO center line
  const rural60Map = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [75, 74, 71], 101);
    drawDashedLine(ctx, 42, 8, size, 64, 64, '#cecfc9');
    drawDashedLine(ctx, size - 42, 8, size, 64, 64, '#cecfc9');
  });

  const laneMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [90, 87, 80], 105);
    const rand = mulberry32(124);
    // Recessed grass-concrete edging within the visual road width, leaving the rider corridor intact.
    for (const x of [0, size - 27]) {
      for (let y = 0; y < size; y += 8) {
        ctx.fillStyle = `rgba(155,148,130,${0.32 + rand() * 0.22})`;
        ctx.fillRect(x, y, 27, 7);
        for (let k = 0; k < 3; k++) {
          ctx.fillStyle = rand() < 0.35 ? '#4b5131' : '#413e35';
          ctx.fillRect(x + k * 8 + 3, y + 1, 5, 4);
        }
      }
    }
  });

  const sandyMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [104, 100, 92], 106);
    const rand = mulberry32(125);
    for (const side of [-1, 1]) {
      for (let y = 0; y < size; y++) {
        const phase = y * 2 * Math.PI / size;
        const edge = 33 + 7 * Math.sin(phase * 2 + side) + 4 * Math.cos(phase * 5) + rand() * 6;
        const x = side < 0 ? 0 : size;
        ctx.fillStyle = 'rgba(157,133,96,0.60)';
        ctx.fillRect(x, y, -side * edge, 1);
        for (let i = 0; i < 18; i++) {
          ctx.fillStyle = rand() < 0.5 ? '#73664c' : '#ad9b77';
          ctx.fillRect(x - side * rand() * (edge + 9), y, 1 + rand() * 2, 1);
        }
      }
    }
  });

  // 2. Dutch 80 km/h regional road: darker asphalt, solid edge lines + double white center line
  const regional80Map = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [46, 50, 56], 202);
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(26, 0, 9, size);
    ctx.fillRect(size - 35, 0, 9, size);
    drawDashedLine(ctx, size * 0.5 - 10, 7, size, 160, 96, '#e5e7eb');
    drawDashedLine(ctx, size * 0.5 + 10, 7, size, 160, 96, '#e5e7eb');
  });

  // 3. Dutch road with red fietsstrook shoulders + dashed inner lines
  const cyclelaneMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [84, 82, 78], 303);
    // Red-oxide cycle lanes on both sides
    ctx.fillStyle = 'rgba(151, 91, 80, 0.65)';
    ctx.fillRect(0, 0, 122, size);
    ctx.fillRect(size - 122, 0, 122, size);
    drawDashedLine(ctx, 122, 7, size, 64, 64, '#deddd5');
    drawDashedLine(ctx, size - 122, 7, size, 64, 64, '#deddd5');
  });

  // 4. Urban asphalt street: slightly lighter weathered asphalt + curb gutter shading
  const urbanMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [62, 66, 72], 404);
    ctx.fillStyle = 'rgba(35, 38, 42, 0.35)';
    ctx.fillRect(0, 0, 16, size);
    ctx.fillRect(size - 16, 0, 16, size);
  });

  // 5. Standalone red Dutch fietspad
  const fietspadMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [132, 62, 54], 505);
    ctx.fillStyle = 'rgba(235, 238, 242, 0.82)';
    ctx.fillRect(14, 0, 6, size);
    ctx.fillRect(size - 20, 0, 6, size);
    drawDashedLine(ctx, size * 0.5, 6, size, 96, 160, '#f1f5f9');
  });
  const parkMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [137, 94, 86], 507);
    drawDashedLine(ctx, size / 2, 8, size, 16, 112, '#dedacf');
  });
  const underpassMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [90, 89, 85], 508);
    ctx.fillStyle = '#e1dfd2';
    for (const x of [25, size - 32]) ctx.fillRect(x, 0, 7, size);
  });
  const greyPathMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [88, 87, 83], 506);
    drawDashedLine(ctx, size / 2, 7, size, 32, 96, '#d8d7cd');
  });

  // 6. Interlocking Dutch klinkers (paving bricks)
  const klinkers = buildKlinkersMaps(size, aniso);

  // 7. Weathered Dutch concrete farm slabs (betonplaten)
  const concreteMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [146, 144, 136], 707);
    // Transverse slab expansion joints & longitudinal center seam
    ctx.fillStyle = 'rgba(60, 58, 52, 0.55)';
    ctx.fillRect(size * 0.5 - 2, 0, 4, size);
    for (let y = 0; y < size; y += 128) {
      ctx.fillRect(0, y, size, 4);
    }
  });

  // 8. Kempen packed gravel / sand track
  const gravelMap = makeAlbedo((ctx) => {
    paintAsphaltBase(ctx, size, [154, 134, 98], 808);
    // Subtle grass tuft center strip
    const grad = ctx.createLinearGradient(size * 0.42, 0, size * 0.58, 0);
    grad.addColorStop(0, 'rgba(85, 108, 62, 0)');
    grad.addColorStop(0.5, 'rgba(85, 108, 62, 0.25)');
    grad.addColorStop(1, 'rgba(85, 108, 62, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(size * 0.42, 0, size * 0.16, size);
  });

  const matMap: Record<RoadMaterialKey, THREE.MeshStandardMaterial> = {
    red_table: makeMat(makeAlbedo(ctx => paintAsphaltBase(ctx, size, [143, 94, 79], 509)),
      sharedAsphalt.normal, sharedAsphalt.roughness, 0.96, 0.4),
    park_path: makeMat(parkMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.98, 0.28),
    underpass: makeMat(underpassMap, sharedAsphalt.normal, sharedAsphalt.roughness, 1, 0.3),
    fietspad_grey: makeMat(greyPathMap, sharedAsphalt.normal, sharedAsphalt.roughness, 1, 0.31),
    asphalt_rural60: makeMat(rural60Map, sharedAsphalt.normal, sharedAsphalt.roughness, 0.96, 0.38),
    asphalt_lane: makeMat(laneMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.98, 0.32),
    asphalt_sandy: makeMat(sandyMap, sharedAsphalt.normal, sharedAsphalt.roughness, 1, 0.32),
    asphalt_regional80: makeMat(regional80Map, sharedAsphalt.normal, sharedAsphalt.roughness, 0.86, 0.65),
    asphalt_cyclelane: makeMat(cyclelaneMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.9, 0.7),
    asphalt_urban: makeMat(urbanMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.92, 0.7),
    fietspad: makeMat(fietspadMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.88, 0.68),
    klinkers: makeMat(klinkers.map, klinkers.normal, klinkers.roughness, 0.94, 0.95),
    concrete: makeMat(concreteMap, sharedAsphalt.normal, sharedAsphalt.roughness, 0.95, 0.65),
    gravel: makeMat(gravelMap, sharedAsphalt.normal, sharedAsphalt.roughness, 1.0, 1.0),
  };

  matMap.underpass.vertexColors = true;
  const materials: THREE.MeshStandardMaterial[] = [];
  const indexByKey = {} as Record<RoadMaterialKey, number>;
  for (const k of MATERIAL_KEYS) {
    indexByKey[k] = materials.length;
    materials.push(matMap[k]);
  }

  // Side road PBR materials (tiling textures so side roads match the main road's realism)
  const makeSideMat = (rgb: [number, number, number], seed: number, rough: number): THREE.MeshStandardMaterial => {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    paintAsphaltBase(ctx, 256, rgb, seed);
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = aniso;
    tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshStandardMaterial({
      map: tex,
      normalMap: sharedSideAsphalt.normal,
      normalScale: new THREE.Vector2(0.6, 0.6),
      roughnessMap: sharedSideAsphalt.roughness,
      roughness: rough,
      metalness: 0.03,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
  };

  const sideMaterials: Record<RoadKindCode, THREE.MeshStandardMaterial> = {
    [RoadKind.Paved]: makeSideMat([64, 68, 74], 901, 0.92),
    [RoadKind.Cycle]: makeSideMat([134, 62, 54], 902, 0.9),
    [RoadKind.Unpaved]: makeSideMat([158, 138, 100], 903, 1.0),
    [RoadKind.Foot]: makeSideMat([146, 136, 118], 904, 0.98),
    [RoadKind.Airfield]: makeSideMat([92, 97, 104], 905, 0.88),
    [RoadKind.Major]: makeSideMat([50, 54, 60], 906, 0.88),
  };

  return { materials, indexByKey, sideMaterials };
}

/**
 * Sample adaptive route stations: 1.5 m spacing through corners/curves for smooth geometry,
 * 5 m spacing on straights, using Catmull-Rom interpolation on (x, z) so tight turns never kink.
 */
function buildAdaptiveStations(route: Route, startS: number, endS: number): Array<{
  s: number;
  x: number;
  z: number;
  ele: number;
  ground: number;
  heading: number;
  halfW: number;
  matKey: RoadMaterialKey;
  curbs: boolean;
}> {
  const stations: Array<{
    s: number;
    x: number;
    z: number;
    ele: number;
    ground: number;
    heading: number;
    halfW: number;
    matKey: RoadMaterialKey;
    curbs: boolean;
  }> = [];

  const n = route.x.length;
  const step = route.step;
  const catmull = (arr: Float32Array, f: number): number => {
    const i1 = Math.max(0, Math.min(n - 1, Math.floor(f)));
    const i0 = Math.max(0, i1 - 1);
    const i2 = Math.min(n - 1, i1 + 1);
    const i3 = Math.min(n - 1, i1 + 2);
    const t = f - i1;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      0.5 *
      (2 * arr[i1] +
        (-arr[i0] + arr[i2]) * t +
        (2 * arr[i0] - 5 * arr[i1] + 4 * arr[i2] - arr[i3]) * t2 +
        (-arr[i0] + 3 * arr[i1] - 3 * arr[i2] + arr[i3]) * t3)
    );
  };

  const sample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };
  let s = Math.max(0, startS);
  const sEnd = Math.min(route.length, endS);
  while (s <= sEnd) {
    sampleRoute(route, s, sample);
    const f = s / step;
    const cx = catmull(route.x, f);
    const cz = catmull(route.z, f);
    const seg = roadSegmentAt(ROAD_PROFILE, s);
    let matKey = routeMaterialAt(seg, s);
    // Rouwven and the airport approach have red fietssuggestiestroken on both sides.
    if ((biomeAt(ROUTE_ENV, s) === 'airport' || s >= 53390) &&
        (matKey === 'asphalt_rural60' || matKey === 'asphalt_lane' || matKey === 'asphalt_sandy')) {
      matKey = 'asphalt_cyclelane';
    }
    stations.push({
      s,
      x: cx,
      z: cz,
      ele: sample.ele + junctionLift(s),
      ground: sample.ground,
      heading: sample.heading,
      halfW: smoothRoadHalfWidthAt(ROAD_PROFILE, s),
      matKey,
      curbs: seg.curbs && !(s >= 2295 && s <= 2350),
    });
    // Finer sampling in corners, near structures, or at surface transitions
    const ds = sample.radius < 120 ? 1.5 : sample.radius < 300 ? 2.5 : 5.0;
    if (s === sEnd) break;
    const detailed = (s >= 2290 && s < 2370) ||
      junctionTables.some(t => s >= t.start - 8 && s <= t.end + 3);
    s = Math.min(sEnd, detailed ? (Math.floor(s * 2) + 1) / 2 : s + ds);
  }

  // Recompute smooth tangents directly from the spline positions so cross-sections stay orthogonal
  for (let i = 0; i < stations.length; i++) {
    const a = stations[Math.max(0, i - 1)];
    const b = stations[Math.min(stations.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    if (dx * dx + dz * dz > 1e-6) {
      stations[i].heading = Math.atan2(dx, -dz);
    }
  }
  return stations;
}

/**
 * Build the cambered, variable-width, multi-material PBR main road, raised urban granite curbs,
 * and elevation-following grass verge skirt.
 */
export function buildRealisticRoadAndVerge(
  route: Route,
  startS: number,
  endS: number,
  groundMaterial: THREE.Material,
  biomeGround: Record<BiomeType, THREE.Color>,
  grassUvTileM: number,
  palette: RoadMaterialPalette,
  water: WaterIndex,
  drives: Driveways,
  openIntersectionS?: number,
): THREE.Group {
  const container = new THREE.Group();
  const stations = buildAdaptiveStations(route, startS, endS);
  const bermMat = createBermMaterial();
  const curbMat = new THREE.MeshStandardMaterial({
    color: 0xb6bbc2,
    roughness: 0.88,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  // Share the boundary station, including its spline tangent and absolute UV distance.
  for (let first = 0; first < stations.length - 1;) {
    let last = first + 1;
    while (last < stations.length - 1 && stations[last].s - stations[first].s < 2000) last++;
    addRoadChunk(container, stations.slice(first, last + 1), groundMaterial, biomeGround, grassUvTileM,
      palette, bermMat, curbMat, water, drives, openIntersectionS);
    first = last;
  }
  return container;
}

function addRoadChunk(
  container: THREE.Group,
  stations: ReturnType<typeof buildAdaptiveStations>,
  groundMaterial: THREE.Material,
  biomeGround: Record<BiomeType, THREE.Color>,
  grassUvTileM: number,
  palette: RoadMaterialPalette,
  bermMat: THREE.Material,
  curbMat: THREE.Material,
  water: WaterIndex,
  drives: Driveways,
  openIntersectionS?: number,
): void {
  const count = stations.length;

  // 5-vertex cambered cross-section: [-1, -0.55, 0, +0.55, +1] across width, ~2% crown centered at st.ele
  const CROSS_U = [0, 0.225, 0.5, 0.775, 1.0];
  const CROSS_LAT = [-1, -0.55, 0, 0.55, 1];
  const CROSS_CROWN = [-0.035, 0.005, 0.025, 0.005, -0.035];
  const COLS = 5;

  const seams = stations.filter((st, i) => i > 0 &&
    (st.matKey === 'klinkers') !== (stations[i - 1].matKey === 'klinkers')).length;
  const roadPos = new Float32Array((count + seams) * COLS * 3);
  const roadUv = new Float32Array((count + seams) * COLS * 2);
  let seamIndex = count;
  const roadColor = stations.some(st => st.matKey === 'underpass') ? new Float32Array(roadPos.length).fill(1) : null;
  const tunnel = roadColor && ROUTE_STRUCTURES.find(st => st.type === 'underpass' && st.s0 < 3420 && st.s1 > 3260);

  // Verge: 4 vertices per station (far-left, inner-left, inner-right, far-right)
  const vergePos: number[] = [];
  const vergeUv: number[] = [];
  const vergeCol: number[] = [];
  const vergeIdx: number[] = [];
  const bankProfile = [
    // Distance from asphalt, height above datum, brightness along the ditch cross-section.
    [2.1, -0.15, 0.85], [2.8, 0.04, 1.1], [3.5, -0.105, 0.43],
    [3.85, -0.105, 0.43], [4.65, 0.1, 1.15], [5.55, -0.16, 0.95],
  ] as const;

  // Bucketed road triangle indices per material key -> clean multi-material BufferGeometry
  const matBuckets: number[][] = palette.materials.map(() => []);
  const paint: number[] = [];
  const crossing: number[] = [], cycleLink: number[] = [], tableLink: number[] = [];

  // Urban curbs geometry arrays (only emitted on curbed, non-deck stretches)
  const curbPos: number[] = [];
  const curbIdx: number[] = [];

  // Alpha-feathered grassy roadside shoulder (berm) along flat non-curbed stretches (blends road into aerial tiles)
  const bermPos: number[] = [];
  const bermUv: number[] = [];
  const bermIdx: number[] = [];
  const BERM_WIDTH_M = 3.4;

  const uvTileM = 12;
  const tunnelFloor = new THREE.Color(0x56534e);

  for (let i = 0; i < count; i++) {
    const st = stations[i];
    const cosH = Math.cos(st.heading);
    const sinH = Math.sin(st.heading);
    const baseY = st.ele;
    const vCoord = st.s / uvTileM;
    const flat = openIntersectionS !== undefined && Math.abs(st.s - openIntersectionS - 6) < 16;
    if (tunnel && roadColor) {
      // Baked portal falloff also works outside the small mobile shadow frustum.
      const shade = 1 - 0.86 * THREE.MathUtils.smoothstep(Math.min(st.s - tunnel.s0, tunnel.s1 - st.s), -7, 12);
      roadColor.fill(shade, i * COLS * 3, (i + 1) * COLS * 3);
    }

    const bricks = st.matKey === 'klinkers';
    const seam = i > 0 && bricks !== (stations[i - 1].matKey === 'klinkers');
    for (let c = 0; c < COLS; c++) {
      const lat = CROSS_LAT[c] * st.halfW;
      const vi = (i * COLS + c) * 3;
      roadPos[vi] = st.x + cosH * lat;
      roadPos[vi + 1] = baseY + (flat ? -0.025 : CROSS_CROWN[c]);
      roadPos[vi + 2] = st.z + sinH * lat;

      const ui = (i * COLS + c) * 2;
      const brickU = (lat + st.s) / (3.2 * Math.SQRT2);
      const brickV = (st.s - lat) / (3.2 * Math.SQRT2);
      roadUv[ui] = bricks ? brickU : CROSS_U[c];
      roadUv[ui + 1] = bricks ? brickV : vCoord;
      if (seam) {
        const v = seamIndex * COLS + c;
        roadPos.set(roadPos.subarray(vi, vi + 3), v * 3);
        roadUv[v * 2] = bricks ? CROSS_U[c] : brickU;
        roadUv[v * 2 + 1] = bricks ? vCoord : brickV;
      }
    }
    if (seam) seamIndex++;

    // Verge cross-section starts at st.halfW and slopes out to VERGE_OUTER_M
    const ox = cosH * VERGE_OUTER_M;
    const oz = sinH * VERGE_OUTER_M;
    const rx = cosH * st.halfW;
    const rz = sinH * st.halfW;
    const innerY = st.ele - 0.03;
    const covered = tunnel && st.s >= tunnel.s0 - 3 && st.s <= tunnel.s1 + 3;
    const outerY = (covered ? st.ele : st.ground) + TERRAIN_OFFSET_M + 0.02;
    const vx = [st.x - ox, st.x - rx, st.x + rx, st.x + ox];
    const vz = [st.z - oz, st.z - rz, st.z + rz, st.z + oz];
    const vy = [outerY, innerY, innerY, outerY];
    const ground = covered ? tunnelFloor : biomeGround[biomeAt(ROUTE_ENV, st.s)];
    for (let k = 0; k < 4; k++) {
      vergePos.push(vx[k], vy[k], vz[k]);
      vergeCol.push(ground.r, ground.g, ground.b);
      vergeUv.push(vx[k] / grassUvTileM, vz[k] / grassUvTileM);
    }

    if (i < count - 1) {
      const next = stations[i + 1];
      const midS = (st.s + next.s) * 0.5;
      // The baked side roads stop short of the GPX. Join their edges to the ribbon
      // rather than letting aerial imagery or grass show through the crossing.
      const motor = midS >= 2304 && midS < 2336.5;
      const cycle = midS >= 2336.5 && midS < 2339.5;
      const table = midS >= 23170 && midS < 23182;
      if (motor || cycle || table) {
        for (const side of [-1, 1]) {
          if (cycle && side < 0) continue;
          const apron = motor ? crossing : table ? tableLink : cycleLink;
          for (const corner of side > 0 ? [0, 1, 2, 1, 3, 2] : [0, 2, 1, 1, 2, 3]) {
            const row = corner >= 2 ? next : st;
            const reach = table ? 2.6 - Math.max(0, Math.abs(row.s - 23176) - 3) * 0.8 : 1.9;
            const outer = corner % 2 !== 0;
            const lat = side * (row.halfW + (outer ? reach : -0.02));
            apron.push(row.x + Math.cos(row.heading) * lat,
              outer ? row.ground - 0.055 : row.ele - 0.035, row.z + Math.sin(row.heading) * lat);
          }
        }
      }
      // Run the ribbon under the oblique plaza edges; only omit the grass shoulders.
      const inOpenSquare = openIntersectionS !== undefined && Math.abs(midS - openIntersectionS - 6) < 14;
      const bucket = matBuckets[palette.indexByKey[st.matKey]];
      const a0 = i * COLS;
      const b0 = ((next.matKey === 'klinkers') !== bricks ? seamIndex : i + 1) * COLS;
      for (let c = 0; c < COLS - 1; c++) {
        bucket.push(a0 + c, a0 + c + 1, b0 + c, a0 + c + 1, b0 + c + 1, b0 + c);
      }

      const onDeck = isOnDeck(ROUTE_STRUCTURES, st.s) || isOnDeck(ROUTE_STRUCTURES, next.s);
      const hasRelief = Math.abs(st.ele - st.ground) > 0.15 || Math.abs(next.ele - next.ground) > 0.15;
      if (!onDeck && hasRelief) {
        const vb = i * 4;
        const vn = (i + 1) * 4;
        for (let q = 0; q < 3; q++) {
          vergeIdx.push(vb + q, vb + q + 1, vn + q, vb + q + 1, vn + q + 1, vn + q);
        }
      } else if (!onDeck && !inOpenSquare && !(midS >= 2300 && midS < 2346) && !table) {
        // Soft alpha-feathered grassy berm shoulder on flat stretches (starts outside curb on curbed urban segments)
        const cosN = Math.cos(next.heading);
        const sinN = Math.sin(next.heading);
        const v0 = st.s / 8;
        const v1 = next.s / 8;
        const inset0 = st.curbs ? 0.22 : -0.04;
        const inset1 = next.curbs ? 0.22 : -0.04;
        for (const side of [-1, 1]) {
          const bBase = bermPos.length / 3;
          const i0 = side * (st.halfW + inset0);
          const o0 = side * (st.halfW + inset0 + BERM_WIDTH_M);
          const i1 = side * (next.halfW + inset1);
          const o1 = side * (next.halfW + inset1 + BERM_WIDTH_M);
          const yIn0 = st.ele - 0.045;
          const yOut0 = st.ground + TERRAIN_OFFSET_M + 0.012;
          const yIn1 = next.ele - 0.045;
          const yOut1 = next.ground + TERRAIN_OFFSET_M + 0.012;
          bermPos.push(
            st.x + cosH * i0, yIn0, st.z + sinH * i0,
            st.x + cosH * o0, yOut0, st.z + sinH * o0,
            next.x + cosN * i1, yIn1, next.z + sinN * i1,
            next.x + cosN * o1, yOut1, next.z + sinN * o1,
          );
          bermUv.push(0, v0, 1, v0, 0, v1, 1, v1);
          if (side === 1) {
            bermIdx.push(bBase, bBase + 1, bBase + 2, bBase + 1, bBase + 3, bBase + 2);
          } else {
            bermIdx.push(bBase, bBase + 2, bBase + 1, bBase + 1, bBase + 2, bBase + 3);
          }
        }
      }

      // Raised granite curb (14 cm high x 22 cm wide) + subtle sidewalk lip on curbed urban stretches
      if (st.curbs && next.curbs && !onDeck) {
        const cosN = Math.cos(next.heading);
        const sinN = Math.sin(next.heading);
        const y0 = st.ele + CROSS_CROWN[0];
        const y1 = next.ele + CROSS_CROWN[0];
        const curbH = 0.14;
        const curbW = 0.22;
        for (const side of [-1, 1]) {
          const i0 = side * st.halfW;
          const o0 = side * (st.halfW + curbW);
          const i1 = side * next.halfW;
          const o1 = side * (next.halfW + curbW);
          const base = curbPos.length / 3;
          // 4 verts at station i (inner-bottom, inner-top, outer-top, outer-bottom)
          curbPos.push(
            st.x + cosH * i0, y0, st.z + sinH * i0,
            st.x + cosH * i0, y0 + curbH, st.z + sinH * i0,
            st.x + cosH * o0, y0 + curbH, st.z + sinH * o0,
            st.x + cosH * o0, Math.min(y0 - 0.02, st.ground + TERRAIN_OFFSET_M), st.z + sinH * o0,
          );
          // 4 verts at station i+1
          curbPos.push(
            next.x + cosN * i1, y1, next.z + sinN * i1,
            next.x + cosN * i1, y1 + curbH, next.z + sinN * i1,
            next.x + cosN * o1, y1 + curbH, next.z + sinN * o1,
            next.x + cosN * o1, Math.min(y1 - 0.02, next.ground + TERRAIN_OFFSET_M), next.z + sinN * o1,
          );
          // 3 faces: inner kerb wall, top, outer back
          for (let f = 0; f < 3; f++) {
            const p0 = base + f;
            const p1 = base + f + 1;
            const q0 = base + 4 + f;
            const q1 = base + 4 + f + 1;
            if (side === 1) {
              curbIdx.push(p0, p1, q0, p1, q1, q0);
            } else {
              curbIdx.push(p0, q0, p1, p1, q0, q1);
            }
          }
        }
      }
    }
  }

  // Low grassy drainage banks share the verge draw call. Break the strip at crossings and real waterways.
  for (const side of [-1, 1]) {
    let previous = -1;
    let previousGround = 0;
    for (const st of stations) {
      const cos = Math.cos(st.heading);
      const sin = Math.sin(st.heading);
      const cx = st.x + side * cos * (st.halfW + 3.7);
      const cz = st.z + side * sin * (st.halfW + 3.7);
      if (st.curbs || drives.overlaps(st.s, side, 2.5) || roadsideBiome(st.s, side) !== 'farmland' || Math.abs(st.ground - st.ele) > 0.05 ||
          isOnDeck(ROUTE_STRUCTURES, st.s, 8) || ROAD_NETWORK.isNearRoad(cx, cz, 3.5) || water.isWater(cx, cz, 3.5)) {
        if (previous >= 0) {
          for (let k = 0; k < bankProfile.length; k++) vergePos[(previous + k) * 3 + 1] = previousGround + TERRAIN_OFFSET_M;
        }
        previous = -1;
        continue;
      }
      const base = vergePos.length / 3;
      const grass = biomeGround.farmland;
      for (const [offset, height, shade] of bankProfile) {
        const lateral = st.halfW + offset + 0.18 * Math.sin(st.s * 0.21);
        const x = st.x + side * cos * lateral;
        const z = st.z + side * sin * lateral;
        const start = previous < 0 && st !== stations[0];
        vergePos.push(x, st.ground + (start ? TERRAIN_OFFSET_M : height), z);
        vergeUv.push(x / 3, z / 3);
        vergeCol.push(grass.r * shade, grass.g * shade, grass.b * shade);
      }
      if (previous >= 0) {
        for (let k = 0; k < bankProfile.length - 1; k++) {
          const a = (side === 1 ? previous : base) + k;
          const b = (side === 1 ? base : previous) + k;
          vergeIdx.push(a, a + 1, b, a + 1, b + 1, b);
        }
      }
      previous = base;
      previousGround = st.ground;
    }
  }

  // Flared gravel aprons cross the grass shoulder, sloping from the camber to the terrain.
  const apronPos: number[] = [], apronUv: number[] = [], apronIdx: number[] = [];
  for (const drive of drives.items) {
    if (drive.s < stations[0].s || drive.s >= stations[count - 1].s) continue;
    const i = stations.findIndex(st => st.s > drive.s);
    const a = stations[i - 1], b = stations[i];
    const t = (drive.s - a.s) / (b.s - a.s);
    const base = apronPos.length / 3;
    const cos = Math.cos(a.heading), sin = Math.sin(a.heading);
    for (const outer of [false, true]) {
      const lat = drive.side * (a.halfW + t * (b.halfW - a.halfW) + (outer ? drive.depth : -0.06));
      for (const end of [-1, 1]) {
        const along = end * (drive.width / 2 + (outer ? 0 : 0.7));
        apronPos.push(a.x + t * (b.x - a.x) + cos * lat + sin * along,
          a.ele + (t + along / (b.s - a.s)) * (b.ele - a.ele) - (outer ? 0.11 : 0.025),
          a.z + t * (b.z - a.z) + sin * lat - cos * along);
        apronUv.push(end < 0 ? 0 : 1, outer ? drive.depth / 5 : 0);
      }
    }
    apronIdx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }
  if (apronIdx.length) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(apronPos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(apronUv, 2));
    geo.setIndex(apronIdx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, palette.materials[palette.indexByKey.gravel]);
    mesh.receiveShadow = true;
    container.add(mesh);
  }

  for (const [positions, material] of [
    [crossing, palette.sideMaterials[RoadKind.Paved]],
    [cycleLink, palette.sideMaterials[RoadKind.Cycle]],
    [tableLink, palette.materials[palette.indexByKey.red_table]],
  ] as const) {
    if (!positions.length) continue;
    const geo = new THREE.BufferGeometry();
    const uv: number[] = [];
    for (let i = 0; i < positions.length; i += 3) {
      if (positions === tableLink) uv.push(0.5 + (positions[i] - positions[0]) / 18, positions[i + 2] / 12);
      else uv.push(positions[i] / 5, positions[i + 2] / 5);
    }
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = true;
    container.add(mesh);
  }

  // Interpolate paint directly on the cambered ribbon, including the sloping ramps.
  function stripe(i: number, left: number, right: number, from = 0, to = 1) {
    const edge = (row: number, u: number) => {
      const c = u < -0.55 ? 0 : u < 0 ? 1 : u < 0.55 ? 2 : 3;
      const k = (row * COLS + c) * 3;
      return new THREE.Vector3().fromArray(roadPos, k).lerp(
        new THREE.Vector3().fromArray(roadPos, k + 3), (u - CROSS_LAT[c]) / (CROSS_LAT[c + 1] - CROSS_LAT[c]));
    };
    for (let u = left; u < right;) {
      const v = Math.min(right, CROSS_LAT.find(x => x > u) ?? 1);
      const a = edge(i, u), b = edge(i, v), c = edge(i + 1, u), d = edge(i + 1, v);
      const p = a.clone().lerp(c, from), q = b.clone().lerp(d, from);
      a.lerp(c, to);
      b.lerp(d, to);
      for (const point of [p, q, a, q, b, a]) paint.push(point.x, point.y + 0.005, point.z);
      u = v;
    }
  }
  for (let i = 0; i < count - 1; i++) {
    const { s, halfW } = stations[i];
    if (s === 2301) stripe(i, 0, 0.96, 0, 0.6);
    if (s === 2339) stripe(i, -0.96, 0, 0, 0.6);
    if (s >= 2304 && s < 2336.5 && s % 1 === 0) {
      stripe(i, -0.99, -0.88);
      stripe(i, 0.88, 0.99);
    }
    for (const { start, end, ramp } of junctionTables) {
      const entry = s >= start && s < start + ramp;
      if (!entry && !(s >= end - ramp && s < end)) continue;
      const distance = entry ? start + ramp - s : s + 0.5 - (end - ramp);
      if (distance === 0.5) stripe(i, -0.94, 0.94, entry ? 0.7 : 0, entry ? 1 : 0.3);
      for (let k = 0; k < 15; k++) {
        if (k % 2 && distance > ramp / 2) continue;
        const u = (k - 7) * 0.13;
        stripe(i, u - 0.045 / halfW, u + 0.045 / halfW);
      }
    }
  }
  if (paint.length) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(paint, 3));
    geo.computeVertexNormals();
    const markings = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({
      color: 0xe3dfce, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }));
    markings.receiveShadow = true;
    container.add(markings);
  }

  // Assemble multi-material road BufferGeometry
  const allIndices: number[] = [];
  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute('position', new THREE.BufferAttribute(roadPos, 3));
  roadGeo.setAttribute('uv', new THREE.BufferAttribute(roadUv, 2));
  if (roadColor) roadGeo.setAttribute('color', new THREE.BufferAttribute(roadColor, 3));
  for (let m = 0; m < matBuckets.length; m++) {
    const b = matBuckets[m];
    if (b.length === 0) continue;
    const start = allIndices.length;
    for (let k = 0; k < b.length; k++) allIndices.push(b[k]);
    roadGeo.addGroup(start, b.length, m);
  }
  roadGeo.setIndex(allIndices);
  roadGeo.computeVertexNormals();
  const roadMesh = new THREE.Mesh(roadGeo, palette.materials);
  roadMesh.receiveShadow = true;
  container.add(roadMesh);

  if (vergeIdx.length > 0) {
    const vergeGeo = new THREE.BufferGeometry();
    vergeGeo.setAttribute('position', new THREE.Float32BufferAttribute(vergePos, 3));
    vergeGeo.setAttribute('uv', new THREE.Float32BufferAttribute(vergeUv, 2));
    vergeGeo.setAttribute('color', new THREE.Float32BufferAttribute(vergeCol, 3));
    vergeGeo.setIndex(vergeIdx);
    vergeGeo.computeVertexNormals();
    const vergeMesh = new THREE.Mesh(vergeGeo, groundMaterial);
    vergeMesh.receiveShadow = true;
    container.add(vergeMesh);
  }

  if (bermIdx.length > 0) {
    const bermGeo = new THREE.BufferGeometry();
    bermGeo.setAttribute('position', new THREE.Float32BufferAttribute(bermPos, 3));
    bermGeo.setAttribute('uv', new THREE.Float32BufferAttribute(bermUv, 2));
    bermGeo.setIndex(bermIdx);
    bermGeo.computeVertexNormals();
    const bermMesh = new THREE.Mesh(bermGeo, bermMat);
    bermMesh.renderOrder = -1;
    bermMesh.receiveShadow = true;
    container.add(bermMesh);
  }

  if (curbPos.length > 0) {
    const curbGeo = new THREE.BufferGeometry();
    curbGeo.setAttribute('position', new THREE.Float32BufferAttribute(curbPos, 3));
    curbGeo.setIndex(curbIdx);
    curbGeo.computeVertexNormals();
    const curbMesh = new THREE.Mesh(curbGeo, curbMat);
    curbMesh.receiveShadow = true;
    container.add(curbMesh);
  }
}

function createBermMaterial(): THREE.MeshLambertMaterial {
  const bc = document.createElement('canvas');
  bc.width = 256;
  bc.height = 512;
  const bctx = bc.getContext('2d')!;
  const rand = mulberry32(4411);
  const image = bctx.createImageData(bc.width, bc.height);
  for (let y = 0; y < bc.height; y++) {
    const phase = y * 2 * Math.PI / bc.height;
    const lip = 0.12 + 0.046 * Math.sin(phase * 3) + 0.021 * Math.cos(phase * 11);
    for (let x = 0; x < bc.width; x++) {
      const u = x / (bc.width - 1);
      const sandy = Math.max(0, 1 - u / (lip + rand() * 0.045));
      const grain = (rand() - 0.5) * 58;
      const i = (y * bc.width + x) * 4;
      image.data[i] = 79 + sandy * 64 + grain;
      image.data[i + 1] = 104 + sandy * 20 + grain;
      image.data[i + 2] = 53 + sandy * 42 + grain * 0.8;
      image.data[i + 3] = 236 * Math.min(1, (1 - u) / 0.75) ** 1.45;
    }
  }
  bctx.putImageData(image, 0, 0);
  const bermTex = new THREE.CanvasTexture(bc);
  bermTex.wrapS = THREE.ClampToEdgeWrapping;
  bermTex.wrapT = THREE.RepeatWrapping;
  bermTex.colorSpace = THREE.SRGBColorSpace;
  bermTex.anisotropy = 4;

  return new THREE.MeshLambertMaterial({
    map: bermTex,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
}

/**
 * Textured PBR side roads (paved, red cycleways, gravel, footpaths, airfield, major),
 * grouped into one mesh per road kind with length-proportional UVs.
 */
export function buildTexturedSideRoads(
  network: RoadNetwork,
  heightField: RouteHeightField,
  route: Route,
  startS: number,
  endS: number,
  palette: Pick<RoadMaterialPalette, 'sideMaterials'>,
): THREE.Group {
  const group = new THREE.Group();
  const sMin = startS - 400;
  const sMax = endS + 400;
  const maxPieceM = 20;
  const reliefPieceM = 1.5;

  const nearRelief = (x: number, z: number): boolean => {
    const ni = heightField.nearestIndex(x, z);
    if (ni < 0 || Math.abs(route.ele[ni] - route.groundEle[ni]) < 0.05) return false;
    return Math.hypot(x - route.x[ni], z - route.z[ni]) < VERGE_OUTER_M + 25;
  };

  const buckets = new Map<RoadKindCode, { pos: number[]; uv: number[]; idx: number[] }>();
  for (const kind of Object.values(RoadKind)) {
    buckets.set(kind, { pos: [], uv: [], idx: [] });
  }

  for (const road of network.roads) {
    const p = road.points;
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

    const bucket = buckets.get(road.kind)!;
    // The A58 carries a parallel local road on the same deck, right of the ridden path.
    const lateral = (i: number) => (xs[i] - route.x[midIdx]) * Math.cos(route.heading[midIdx]) +
      (zs[i] - route.z[midIdx]) * Math.sin(route.heading[midIdx]);
    const parallel = road.kind === RoadKind.Paved && midS > 9740 && midS < 10090 &&
      lateral(xs.length >> 1) > 4 && lateral(xs.length >> 1) < 10 && Math.abs(lateral(xs.length - 1) - lateral(0)) < 4;
    const half = parallel ? 3.35 : road.width / 2;
    const fallback = route.groundEle[Math.max(0, midIdx)];
    const heightAt = (x: number, z: number): number => {
      const ni = heightField.nearestIndex(x, z);
      if (road.overpass !== undefined) {
        return heightField.groundAtIndex(ni, fallback) + overpassLift(road.overpass, x, z) + 0.025;
      }
      if (road.level > 0) return heightField.groundAtIndex(ni, fallback) + 5.5;
      if (parallel && ni >= 0) return route.ele[ni] - 0.025;
      // Canal towpaths and footpaths stay at ground level beside elevated bridge embankments rather than leaping up the slope
      if (
        (road.kind === RoadKind.Foot || road.kind === RoadKind.Unpaved) &&
        ni >= 0 &&
        Math.abs(route.ele[ni] - route.groundEle[ni]) > 1.2
      ) {
        return heightField.groundAtIndex(ni, fallback) + 0.03;
      }
      // Keep main-road overlap tucked below the asphalt (-0.04 m), but sit slightly above sloped verges (+0.025 m)
      // so side roads never sawtooth-clip through bridge embankments.
      const dRoute = ni >= 0 ? Math.hypot(x - route.x[ni], z - route.z[ni]) : 99;
      const offset = dRoute < VERGE_INNER_M + 0.35 ? -0.04 : 0.025;
      return heightField.sideSurfaceAt(x, z, ni, fallback) + offset;
    };

    const base = bucket.pos.length / 3;
    const n = xs.length;
    let dist = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) dist += Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
      const a = Math.max(0, i - 1);
      const b = Math.min(n - 1, i + 1);
      let dx = xs[b] - xs[a];
      let dz = zs[b] - zs[a];
      const len = Math.hypot(dx, dz) || 1;
      dx /= len;
      dz /= len;
      const rx = -dz * half;
      const rz = dx * half;
      const lx = xs[i] - rx;
      const lz = zs[i] - rz;
      const qx = xs[i] + rx;
      const qz = zs[i] + rz;
      bucket.pos.push(lx, heightAt(lx, lz), lz, qx, heightAt(qx, qz), qz);
      const uSpan = Math.max(0.5, road.width / 6);
      const vCoord = dist / 10;
      bucket.uv.push(0, vCoord, uSpan, vCoord);
      if (i < n - 1) {
        const v = base + i * 2;
        bucket.idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
      }
    }
  }

  for (const [kind, b] of buckets.entries()) {
    if (b.idx.length === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
    geo.setIndex(b.idx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, palette.sideMaterials[kind]);
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  return group;
}

function addFokkerwegSignals(group: THREE.Group, route: Route, sample: RouteSample) {
  const poles: THREE.Matrix4[] = [], boxes: THREE.Matrix4[] = [];
  const poleColors: number[] = [], boxColors: number[] = [];
  const part = new THREE.Object3D();
  const black = 0x191d22, white = 0xebece4;
  // BGT paal points (June 2026). Heights, arm spans and head orientations inferred from Street View.
  const signals = [
    [2301, -1814.88, -1066.79, 0],
    [2339, -1850, -1082.06, Math.PI],
    [2315, -1825.61, -1075.78, Math.PI / 2],
    [2334, -1841.71, -1085.68, -Math.PI / 2],
    [2320, -1834.19, -1070.48, Math.PI / 2],
    [2342, -1853.14, -1082.02, Math.PI / 2, 9.6],
    [2299, -1818.03, -1057.14, -Math.PI / 2, 8],
    [2349, -1860.4, -1083.72, Math.PI],
    [2354, -1868.28, -1079.03, Math.PI, 6],
    [2300, -1814.07, -1065.76, 0, 0, 1],
    [2341, -1851.4, -1082.89, Math.PI, 0, 1],
    [2349, -1859.11, -1084.41, Math.PI / 2, 0, 1],
    [2299, -1816.72, -1057.72, -Math.PI / 2, 0, 1],
  ];
  for (const [s, x, z, turn, arm, button] of signals) {
    sampleRoute(route, s, sample);
    const yaw = -sample.heading;
    const radius = arm ? 0.105 : 0.067;
    const top = arm ? 6.4 : 3.25;
    function cylinder(y: number, height: number, color: number) {
      part.position.set(x, sample.ele + y, z);
      part.rotation.set(0, yaw, 0);
      part.scale.set(radius, height, radius);
      part.updateMatrix();
      poles.push(part.matrix.clone());
      poleColors.push(color);
    }
    function box(dx: number, y: number, depth: number, w: number, h: number, d: number, color: number) {
      const a = yaw + turn;
      part.position.set(x + dx * Math.cos(yaw) + depth * Math.sin(a), sample.ele + y,
        z - dx * Math.sin(yaw) + depth * Math.cos(a));
      part.rotation.set(0, a, 0);
      part.scale.set(w, h, d);
      part.updateMatrix();
      boxes.push(part.matrix.clone());
      boxColors.push(color);
    }
    for (let i = 0; i < (button ? 6 : 10); i++) cylinder(i * 0.2, 0.2, i % 2 ? white : black);
    if (button) {
      box(0, 1.1, 0.05, 0.19, 0.31, 0.18, 0xffbc21);
      box(0, 1.1, 0.15, 0.105, 0.105, 0.03, black);
      continue;
    }
    cylinder((top + 1.9) / 2, top - 1.9, arm ? white : black);
    const span = arm ? (turn === -Math.PI / 2 ? arm : -arm) : 0;
    if (arm) {
      part.position.set(x + span / 2 * Math.cos(yaw), sample.ele + top, z - span / 2 * Math.sin(yaw));
      part.rotation.set(0, yaw, 0);
      part.scale.set(arm, 0.14, 0.14);
      part.updateMatrix();
      boxes.push(part.matrix.clone());
      boxColors.push(white);
    }
    for (const dx of arm ? [span * 0.47, span * 0.94] : [0]) {
      const y = top - 0.54;
      box(dx, y, 0.16, 0.39, 1.02, 0.25, black);
      box(dx, y, 0.28, 0.43, 1.06, 0.025, white);
      box(dx, y, 0.30, 0.38, 1.01, 0.025, black);
      for (let i = 0; i < 3; i++) {
        const level = y + (1 - i) * 0.31;
        box(dx, level + 0.13, 0.41, 0.29, 0.035, 0.22, black);
        part.position.set(x + dx * Math.cos(yaw) + 0.33 * Math.sin(yaw + turn), sample.ele + level,
          z - dx * Math.sin(yaw) + 0.33 * Math.cos(yaw + turn));
        part.rotation.set(Math.PI / 2, yaw + turn, 0, 'YXZ');
        part.scale.set(0.108, 0.035, 0.108);
        part.updateMatrix();
        poles.push(part.matrix.clone());
        poleColors.push(i === (turn === 0 || turn === Math.PI ? 2 : 0) ? (i === 2 ? 0x28f79a : 0xff3022) : 0x303639);
      }
    }
  }
  const material = new THREE.MeshLambertMaterial();
  function batch(geometry: THREE.BufferGeometry, matrices: THREE.Matrix4[], colors: number[]) {
    const mesh = new THREE.InstancedMesh(geometry, material, matrices.length);
    matrices.forEach((matrix, i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, new THREE.Color(colors[i]));
    });
    mesh.castShadow = true;
    group.add(mesh);
  }
  batch(new THREE.CylinderGeometry(1, 1, 1, 10), poles, poleColors);
  batch(new THREE.BoxGeometry(), boxes, boxColors);
}

export function buildRoadFurniture(
  route: Route,
  profile: RouteRoadProfile,
  startS: number,
  endS: number,
): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };
  const world = { x: 0, y: 0, z: 0 };
  const dummy = new THREE.Object3D();

  if (startS <= 2320 && endS >= 2320) addFokkerwegSignals(group, route, sample);

  // 1. Real BGT streetlamps
  const lamps = profile.lamps.filter((l) => l.s >= startS && l.s <= endS);
  for (const s of [121, 150, 178]) {
    if (s >= startS && s <= endS) lamps.push({ s, lateral: 5.35 });
  }
  if (lamps.length > 0) {
    const poleH = 6.6;
    const armLen = 1.45;
    const poleGeo = new THREE.CylinderGeometry(0.06, 0.11, poleH, 7);
    const armGeo = new THREE.CylinderGeometry(0.04, 0.05, armLen, 6);
    armGeo.rotateZ(Math.PI / 2);
    const headGeo = new THREE.BoxGeometry(0.55, 0.12, 0.24);
    const glowGeo = new THREE.PlaneGeometry(0.46, 0.18);
    glowGeo.rotateX(Math.PI / 2);

    const steelMat = new THREE.MeshStandardMaterial({ color: 0x8d99a6, roughness: 0.45, metalness: 0.65 });
    const headMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.5, metalness: 0.4 });
    const glowMat = new THREE.MeshBasicMaterial({ color: 0xffe4a3 });

    // Soft additive warm-amber evening glow halo under each streetlamp (fades in smoothly toward 20:30)
    const hc = document.createElement('canvas');
    hc.width = 64;
    hc.height = 64;
    const hctx = hc.getContext('2d')!;
    const hgrad = hctx.createRadialGradient(32, 32, 2, 32, 32, 31);
    hgrad.addColorStop(0, 'rgba(255, 224, 150, 0.95)');
    hgrad.addColorStop(0.35, 'rgba(255, 190, 95, 0.42)');
    hgrad.addColorStop(1, 'rgba(255, 165, 60, 0)');
    hctx.fillStyle = hgrad;
    hctx.fillRect(0, 0, 64, 64);
    const haloTex = new THREE.CanvasTexture(hc);
    haloTex.colorSpace = THREE.SRGBColorSpace;
    const haloGeo = new THREE.PlaneGeometry(2.6, 2.6);
    const poolGeo = new THREE.PlaneGeometry(6.8, 6.8);
    poolGeo.rotateX(-Math.PI / 2);
    const haloMat = new THREE.MeshBasicMaterial({
      map: haloTex,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const poolMat = new THREE.MeshBasicMaterial({
      map: haloTex,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    group.userData.lampHaloMat = haloMat;
    group.userData.lampPoolMat = poolMat;

    // Spatially chunk streetlamps into ~5 km buckets with tight bounding spheres for mobile frustum culling
    const LAMP_CHUNK_M = 5000;
    const lampBuckets = new Map<number, typeof lamps>();
    for (const l of lamps) {
      const key = Math.floor(l.s / LAMP_CHUNK_M);
      let bucket = lampBuckets.get(key);
      if (!bucket) {
        bucket = [];
        lampBuckets.set(key, bucket);
      }
      bucket.push(l);
    }

    for (const bucket of lampBuckets.values()) {
      const n = bucket.length;
      const poleInst = new THREE.InstancedMesh(poleGeo, steelMat, n);
      const armInst = new THREE.InstancedMesh(armGeo, steelMat, n);
      const headInst = new THREE.InstancedMesh(headGeo, headMat, n);
      const glowInst = new THREE.InstancedMesh(glowGeo, glowMat, n);
      const haloInst = new THREE.InstancedMesh(haloGeo, haloMat, n);
      const poolInst = new THREE.InstancedMesh(poolGeo, poolMat, n);

      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;

      for (let i = 0; i < n; i++) {
        const l = bucket[i];
        sampleRoute(route, l.s, sample);
        const halfW = smoothRoadHalfWidthAt(profile, l.s);
        const side = l.lateral >= 0 ? 1 : -1;
        const safeLat = side * Math.max(halfW + 0.65, Math.abs(l.lateral));
        routeToWorld(sample, safeLat, world);
        const baseY = isOnDeck(ROUTE_STRUCTURES, l.s, 0)
          ? sample.ele
          : vergeHeight(sample.ele, sample.ground, safeLat);

        if (world.x < minX) minX = world.x;
        if (baseY < minY) minY = baseY;
        if (world.z < minZ) minZ = world.z;
        if (world.x > maxX) maxX = world.x;
        if (baseY + poleH > maxY) maxY = baseY + poleH;
        if (world.z > maxZ) maxZ = world.z;

        const yaw = -sample.heading;
        const cosH = Math.cos(sample.heading);
        const sinH = Math.sin(sample.heading);

        dummy.position.set(world.x, baseY + poleH * 0.5 - 0.1, world.z);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1 + 0.2 / poleH, 1);
        dummy.updateMatrix();
        poleInst.setMatrixAt(i, dummy.matrix);
        dummy.scale.set(1, 1, 1);

        const inward = -side;
        const armMidLat = safeLat + inward * (armLen * 0.48);
        routeToWorld(sample, armMidLat, world);
        dummy.position.set(world.x, baseY + poleH - 0.12, world.z);
        dummy.rotation.set(0, yaw, inward * 0.16);
        dummy.updateMatrix();
        armInst.setMatrixAt(i, dummy.matrix);

        const headLat = safeLat + inward * armLen;
        const hx = sample.x + cosH * headLat;
        const hz = sample.z + sinH * headLat;
        dummy.position.set(hx, baseY + poleH + 0.02, hz);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        headInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(hx, baseY + poleH - 0.05, hz);
        dummy.updateMatrix();
        glowInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(hx, baseY + poleH - 0.06, hz);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        haloInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(hx, sample.ele + 0.04, hz);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        poolInst.setMatrixAt(i, dummy.matrix);
      }

      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const rad = Math.hypot(maxX - cx, maxY - cy, maxZ - cz) + 12;
      const sphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), rad);

      for (const inst of [poleInst, armInst, headInst, glowInst, haloInst, poolInst]) {
        inst.instanceMatrix.needsUpdate = true;
        inst.boundingSphere = sphere.clone();
        inst.frustumCulled = true;
        if (inst !== glowInst && inst !== haloInst && inst !== poolInst) inst.castShadow = true;
        group.add(inst);
      }
    }
  }

  // 2. Dutch speed humps (drempels) with white piano-key markings
  const drempels = profile.drempels.filter((s) => s >= startS && s <= endS && !isOnDeck(ROUTE_STRUCTURES, s, 4));
  if (drempels.length > 0) {
    // Raised trapezoidal speed table (width scaled per instance)
    const tableGeo = new THREE.BoxGeometry(1.0, 0.1, 3.6);
    const tableMat = new THREE.MeshStandardMaterial({
      color: 0x4b4642,
      roughness: 0.92,
      metalness: 0.03,
    });
    const tableInst = new THREE.InstancedMesh(tableGeo, tableMat, drempels.length);

    // White piano-key warning bars on entry & exit ramps
    const pianoGeo = new THREE.PlaneGeometry(0.28, 0.85);
    pianoGeo.rotateX(-Math.PI / 2);
    const whiteMat = new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -8,
    });
    const pianoMatrices: THREE.Matrix4[] = [];

    for (let i = 0; i < drempels.length; i++) {
      const s = drempels[i];
      sampleRoute(route, s, sample);
      const halfW = smoothRoadHalfWidthAt(profile, s);
      const roadW = halfW * 2 - 0.2;
      const yaw = -sample.heading;

      dummy.position.set(sample.x, sample.ele + 0.025, sample.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(roadW, 1, 1);
      dummy.updateMatrix();
      tableInst.setMatrixAt(i, dummy.matrix);

      // Entry and exit piano-key rows
      const countKeys = Math.max(4, Math.floor(roadW / 0.72));
      for (const zOff of [-2.15, 2.15]) {
        sampleRoute(route, s + zOff, sample);
        for (let k = 0; k < countKeys; k++) {
          const frac = (k + 0.5) / countKeys - 0.5;
          const lat = frac * (roadW - 0.4);
          routeToWorld(sample, lat, world);
          const crown = 0.025 - 0.06 * Math.abs(frac * 2);
          dummy.position.set(world.x, sample.ele + 0.012 + crown, world.z);
          dummy.rotation.set(0, -sample.heading, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          pianoMatrices.push(dummy.matrix.clone());
        }
      }
    }

    tableInst.instanceMatrix.needsUpdate = true;
    tableInst.frustumCulled = false;
    group.add(tableInst);

    if (pianoMatrices.length > 0) {
      const pianoInst = new THREE.InstancedMesh(pianoGeo, whiteMat, pianoMatrices.length);
      for (let i = 0; i < pianoMatrices.length; i++) pianoInst.setMatrixAt(i, pianoMatrices[i]);
      pianoInst.instanceMatrix.needsUpdate = true;
      pianoInst.frustumCulled = false;
      group.add(pianoInst);
    }
  }

  // 3. Zebra crossings at curbed urban junctions
  const crossings = profile.crossings.filter((s) => s >= startS && s <= endS && !isOnDeck(ROUTE_STRUCTURES, s, 4));
  if (crossings.length > 0) {
    const stripeGeo = new THREE.PlaneGeometry(0.46, 2.9);
    stripeGeo.rotateX(-Math.PI / 2);
    const stripeMat = new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -8,
    });
    const matrices: THREE.Matrix4[] = [];

    for (const s of crossings) {
      sampleRoute(route, s, sample);
      const halfW = smoothRoadHalfWidthAt(profile, s);
      const roadW = halfW * 2 - 0.5;
      const stripes = Math.max(4, Math.floor(roadW / 0.95));
      for (let k = 0; k < stripes; k++) {
        const frac = (k + 0.5) / stripes - 0.5;
        const lat = frac * roadW;
        routeToWorld(sample, lat, world);
        const crown = 0.025 - 0.06 * Math.abs(frac * 2);
        dummy.position.set(world.x, sample.ele + 0.012 + crown, world.z);
        dummy.rotation.set(0, -sample.heading, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        matrices.push(dummy.matrix.clone());
      }
    }

    if (matrices.length > 0) {
      const inst = new THREE.InstancedMesh(stripeGeo, stripeMat, matrices.length);
      for (let i = 0; i < matrices.length; i++) inst.setMatrixAt(i, matrices[i]);
      inst.instanceMatrix.needsUpdate = true;
      inst.frustumCulled = false;
      group.add(inst);
    }
  }

  return group;
}

/** Lightweight procedural golden-hour PMREM sky environment so PBR asphalt/curbs/lamps catch real reflections. */
export function createGoldenHourEnvMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const skyGeo = new THREE.SphereGeometry(20, 24, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: {
      topColor: { value: new THREE.Color(0x5282b8) },
      horizonColor: { value: new THREE.Color(0xf6d4a4) },
      groundColor: { value: new THREE.Color(0x3f5434) },
    },
    vertexShader: `
      varying vec3 vPos;
      void main() {
        vPos = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 horizonColor;
      uniform vec3 groundColor;
      varying vec3 vPos;
      void main() {
        float h = vPos.y;
        vec3 col = h >= 0.0
          ? mix(horizonColor, topColor, pow(h, 0.55))
          : mix(horizonColor, groundColor, pow(-h, 0.45));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  envScene.add(new THREE.Mesh(skyGeo, skyMat));
  const rt = pmrem.fromScene(envScene, 0.04);
  skyGeo.dispose();
  skyMat.dispose();
  pmrem.dispose();
  return rt.texture;
}
