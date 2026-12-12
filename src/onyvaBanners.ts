import * as THREE from 'three';
import { FOLIAGE_WIND_UNIFORM } from './environmentPolish.ts';
import { ROAD_PROFILE, smoothRoadHalfWidthAt } from './roadProfile.ts';
import type { RoadNetwork } from './roads.ts';
import { routeToWorld, sampleRoute, type Route, type RouteSample } from './route.ts';
import {
  ROUTE_STRUCTURES,
  VIADUCT_CLEARANCE_M,
  VIADUCT_DECK_M,
  type RouteStructure,
} from './structures.ts';
import type { WaterIndex } from './structureMeshes.ts';
import { vergeHeight } from './terrain.ts';

export interface OnyvaBannerCopy {
  top: string;
  bottom: string;
}

export interface ViaductBannerPlacement {
  x: number;
  y: number;
  z: number;
  rotY: number;
  width: number;
  height: number;
  normalX: number;
  normalZ: number;
}

/** Iconic hand-painted Onyva bedsheet slogans hung over motorway underpasses. */
export const UNDERPASS_BANNERS: readonly OnyvaBannerCopy[] = [
  { top: 'FIETSE KUT!', bottom: 'ONYVA' },
  { top: 'NOG EFFE KUT!', bottom: 'ONYVA' },
];

/** Banner hung from the Wilhelminakanaal movable lift-bridge crossbeam. */
export const MOVABLE_BRIDGE_BANNER: OnyvaBannerCopy = {
  top: 'TRAPPEN KUT!',
  bottom: 'ONYVA',
};

/** Roadside spandoeken placed at notable stretches along the Onyva route. */
export interface RoadsideBannerSpec {
  s: number;
  side: -1 | 1;
  copy: OnyvaBannerCopy;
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
 * Draw hand-painted uppercase brush lettering onto a 2D canvas context so it resembles
 * black acrylic/latex paint brushed onto a white bedsheet (as in media/fietse-kut.png).
 */
function drawHandPaintedLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  centerX: number,
  centerY: number,
  maxWidth: number,
  fontPx: number,
  rand: () => number,
): void {
  const chars = [...text];
  if (chars.length === 0) return;

  ctx.font = `900 ${fontPx}px "Arial Narrow", "Impact", "Helvetica Neue", Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Measure condensed character widths (tall narrow capitals like the real banner)
  const scaleX = 0.78;
  const scaleY = 1.12;
  const rawWidths = chars.map((ch) => (ch === ' ' ? fontPx * 0.34 : Math.max(fontPx * 0.32, ctx.measureText(ch).width * scaleX + 4)));
  const totalRaw = rawWidths.reduce((sum, w) => sum + w, 0);
  const fit = totalRaw > maxWidth ? maxWidth / totalRaw : 1;

  let cursorX = centerX - (totalRaw * fit) / 2;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cw = rawWidths[i] * fit;
    const cx = cursorX + cw / 2;
    cursorX += cw;
    if (ch === ' ') continue;

    const jitterY = (rand() - 0.5) * 5;
    const tilt = (rand() - 0.5) * 0.055;

    ctx.save();
    ctx.translate(cx, centerY + jitterY);
    ctx.rotate(tilt);
    ctx.scale(scaleX * fit, scaleY);

    // Subtle double-pass brush fill + rough edge stroke for hand-painted texture
    ctx.fillStyle = '#202226';
    ctx.strokeStyle = '#14161a';
    ctx.lineWidth = 3.2;
    ctx.lineJoin = 'round';
    ctx.strokeText(ch, (rand() - 0.5) * 1.4, (rand() - 0.5) * 1.4);
    ctx.fillStyle = '#15171b';
    ctx.fillText(ch, 0, 0);
    ctx.restore();
  }
}

/** Generate a hand-painted white bedsheet CanvasTexture matching the Onyva banner aesthetic. */
export function createOnyvaSheetTexture(copy: OnyvaBannerCopy, seed = 1): THREE.CanvasTexture {
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const rand = mulberry32(seed * 7919 + copy.top.length * 97);

  // Warm off-white cotton bedsheet base
  ctx.fillStyle = '#f3f1ea';
  ctx.fillRect(0, 0, w, h);

  // Subtle top hem shadow where the cloth wraps around the railing / rope
  const topGrad = ctx.createLinearGradient(0, 0, 0, 26);
  topGrad.addColorStop(0, 'rgba(30, 34, 40, 0.24)');
  topGrad.addColorStop(0.5, 'rgba(30, 34, 40, 0.08)');
  topGrad.addColorStop(1, 'rgba(30, 34, 40, 0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, w, 26);

  // Soft vertical & diagonal cloth creases
  for (let i = 0; i < 14; i++) {
    const x0 = rand() * w;
    const x1 = x0 + (rand() - 0.5) * 70;
    const grad = ctx.createLinearGradient(x0 - 18, 0, x0 + 18, 0);
    const alpha = 0.03 + rand() * 0.045;
    grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(0.5, `rgba(28, 32, 38, ${alpha.toFixed(3)})`);
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 14 + rand() * 22;
    ctx.beginPath();
    ctx.moveTo(x0, 0);
    ctx.quadraticCurveTo((x0 + x1) / 2 + (rand() - 0.5) * 20, h * 0.5, x1, h);
    ctx.stroke();
  }

  // Soft bottom & side edge vignette
  const botGrad = ctx.createLinearGradient(0, h - 22, 0, h);
  botGrad.addColorStop(0, 'rgba(0, 0, 0, 0)');
  botGrad.addColorStop(1, 'rgba(30, 34, 40, 0.14)');
  ctx.fillStyle = botGrad;
  ctx.fillRect(0, h - 22, w, 22);

  // Hand-painted two-line black lettering
  drawHandPaintedLine(ctx, copy.top, w / 2, h * 0.34, w * 0.86, 86, rand);
  drawHandPaintedLine(ctx, copy.bottom, w / 2, h * 0.72, w * 0.72, 82, rand);

  // Faint fabric grain specks
  ctx.fillStyle = 'rgba(40, 44, 50, 0.035)';
  for (let i = 0; i < 240; i++) {
    ctx.fillRect(rand() * w, rand() * h, 2, 1);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Create a gently rippled cloth PlaneGeometry pinned along the top tie points so the banner
 * catches golden-hour sunlight like a real hung bedsheet instead of a rigid board.
 */
export function createDrapedBannerGeometry(width: number, height: number, seed = 1): THREE.BufferGeometry {
  const segX = 14;
  const segY = 6;
  const geo = new THREE.PlaneGeometry(width, height, segX, segY);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const phase = seed * 1.37;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    // u in [-1, 1], v in [0 (top), 1 (bottom)]
    const u = x / (width / 2);
    const v = 0.5 - y / height;
    // Top edge pinned at left/center/right tie points; gentle sag and wind billow below
    const tiePin = Math.abs(Math.sin(u * Math.PI));
    const wave =
      (0.035 * Math.sin(u * 4.4 + phase) + 0.022 * Math.cos(u * 7.8 - v * 2.5 + phase)) *
      (0.25 + 0.75 * v);
    const billow = 0.045 * Math.sin(v * Math.PI) * (0.4 + 0.6 * (1 - u * u));
    const topSag = -0.045 * (1 - v) * tiePin;
    pos.setY(i, y + topSag);
    pos.setZ(i, wave + billow);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/** Build a hung cloth banner group (draped sheet + top tie cords) centered at local (0, 0, 0), facing +Z. */
export function createOnyvaBannerGroup(
  copy: OnyvaBannerCopy,
  width: number,
  height: number,
  seed = 1,
): THREE.Group {
  const group = new THREE.Group();
  const sheetGeo = createDrapedBannerGeometry(width, height, seed);
  const sheetMat = new THREE.MeshLambertMaterial({
    map: createOnyvaSheetTexture(copy, seed),
    side: THREE.DoubleSide,
  });
  sheetMat.customProgramCacheKey = () => 'onyva-banner-wind-v1';
  sheetMat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = FOLIAGE_WIND_UNIFORM;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uWindTime;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float hang = clamp(0.5 - position.y / ${height.toFixed(2)}, 0.0, 1.0);
        transformed.z += sin(uWindTime * 3.1 + position.x * 1.65 - position.y * 0.8) * 0.042 * hang;`,
      );
  };
  const sheet = new THREE.Mesh(sheetGeo, sheetMat);
  sheet.castShadow = true;
  sheet.receiveShadow = true;
  group.add(sheet);

  // Small dark tie-cords at top corners and center
  const cordGeo = new THREE.CylinderGeometry(0.018, 0.018, 0.24, 5);
  const cordMat = new THREE.MeshLambertMaterial({ color: 0x334155 });
  for (const fx of [-0.47, 0, 0.47]) {
    const cord = new THREE.Mesh(cordGeo, cordMat);
    cord.position.set(fx * width, height / 2 + 0.06, -0.02);
    group.add(cord);
  }

  return group;
}

/**
 * Compute the exact world position and orientation for a banner draped over the approaching-traffic
 * concrete fascia and parapet of an underpass viaduct.
 */
export function computeViaductBannerPlacement(
  route: Route,
  st: RouteStructure,
  deckLen = 60,
): ViaductBannerPlacement {
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const mid = (st.s0 + st.s1) / 2;
  sampleRoute(route, mid, sample);

  const ground = sample.ground;
  const roadLow = ground + st.rise;
  const deckBottom = roadLow + VIADUCT_CLEARANCE_M;

  const dirX = st.dirX ?? Math.cos(sample.heading);
  const dirZ = st.dirZ ?? Math.sin(sample.heading);
  const cx = st.crossX ?? sample.x;
  const cz = st.crossZ ?? sample.z;

  const routeDirX = Math.sin(sample.heading);
  const routeDirZ = -Math.cos(sample.heading);
  const sinA = Math.max(0.35, Math.abs(routeDirX * dirZ - routeDirZ * dirX));
  const deckWidth = Math.max(14, (st.s1 - st.s0) * sinA);

  // Viaduct's local +Z normal is (-dirZ, dirX); pick the side whose outward normal faces approaching riders
  const baseNx = -dirZ;
  const baseNz = dirX;
  const dotRoute = baseNx * routeDirX + baseNz * routeDirZ;
  const frontSide = dotRoute <= 0 ? 1 : -1;
  const normalX = frontSide * baseNx;
  const normalZ = frontSide * baseNz;

  // Intersect the route centerline with the front face so the banner hangs right above the approaching road
  const denom = Math.min(-0.35, routeDirX * normalX + routeDirZ * normalZ);
  const tEntry = (deckWidth / 2) / denom;
  const rawU = tEntry * (routeDirX * dirX + routeDirZ * dirZ);
  const width = 5.2;
  const height = VIADUCT_DECK_M + 0.98;
  const maxU = Math.max(0, deckLen / 2 - width / 2 - 1.5);
  const u = Math.max(-maxU, Math.min(maxU, rawU));

  const outwardOffset = deckWidth / 2 + 0.11;
  return {
    x: cx + dirX * u + normalX * outwardOffset,
    y: deckBottom + height / 2,
    z: cz + dirZ * u + normalZ * outwardOffset,
    rotY: Math.atan2(normalX, normalZ),
    width,
    height,
    normalX,
    normalZ,
  };
}

/** Build a roadside Onyva spandoek (painted white bedsheet tied between two wooden stakes). */
function buildRoadsideSpandoek(
  route: Route,
  s: number,
  side: -1 | 1,
  copy: OnyvaBannerCopy,
  seed: number,
): THREE.Group {
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };
  sampleRoute(route, s, sample);
  const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
  const bannerW = 3.8;
  const bannerH = 1.55;
  const lateral = side * (halfW + 3.2);
  routeToWorld(sample, lateral, world);
  const baseY = vergeHeight(sample.ele, sample.ground, Math.abs(lateral));

  const group = new THREE.Group();
  group.position.set(world.x, baseY, world.z);
  // Face approaching cyclists, canted slightly toward the road for easy reading
  group.rotation.y = -sample.heading - side * 0.32;

  const poleH = 2.75;
  const poleGeo = new THREE.CylinderGeometry(0.055, 0.068, poleH, 7);
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x6b4f35 });
  for (const px of [-bannerW / 2 - 0.12, bannerW / 2 + 0.12]) {
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.set(px, poleH / 2 - 0.08, -0.04);
    pole.castShadow = true;
    group.add(pole);
  }

  // Horizontal wooden top bar between stakes
  const barGeo = new THREE.CylinderGeometry(0.032, 0.032, bannerW + 0.34, 6);
  barGeo.rotateZ(Math.PI / 2);
  const bar = new THREE.Mesh(barGeo, poleMat);
  bar.position.set(0, poleH - 0.18, -0.04);
  group.add(bar);

  const banner = createOnyvaBannerGroup(copy, bannerW, bannerH, seed);
  banner.position.set(0, poleH - 0.24 - bannerH / 2, 0.02);
  group.add(banner);

  return group;
}

/** Place curated roadside Onyva spandoeken along open stretches of the route. */
export function buildOnyvaRoadsideBanners(
  route: Route,
  collectionS: number,
  startS: number,
  minS: number,
  maxS: number,
  network: RoadNetwork,
  water: WaterIndex,
): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };

  const specs: RoadsideBannerSpec[] = [
    { s: collectionS + 320, side: 1, copy: { top: 'GAS EROP!', bottom: 'ONYVA' } },
    { s: startS - 180, side: 1, copy: { top: 'KOP OVER KOP!', bottom: 'ONYVA' } },
    { s: 18500, side: -1, copy: { top: 'NIET ZEIKEN!', bottom: 'ONYVA' } },
    { s: 40500, side: 1, copy: { top: 'IN HET WIEL!', bottom: 'ONYVA' } },
    { s: 53500, side: -1, copy: { top: 'BIJNA BIER!', bottom: 'ONYVA' } },
  ];

  const isOnBridgeDeck = (s: number, pad: number): boolean => {
    for (const st of ROUTE_STRUCTURES) {
      if (st.type !== 'underpass' && s >= st.s0 - pad && s <= st.s1 + pad) return true;
    }
    return false;
  };

  const isClear = (s: number, side: -1 | 1): boolean => {
    if (s < minS || s > maxS || isOnBridgeDeck(s, 8)) return false;
    sampleRoute(route, s, sample);
    const halfW = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    routeToWorld(sample, side * (halfW + 3.2), world);
    return !network.isNearRoad(world.x, world.z, 1.8) && !water.isWater(world.x, world.z, 2.0);
  };

  specs.forEach((spec, idx) => {
    let chosenS: number | null = null;
    for (const delta of [0, -20, 20, -45, 45, -80, 80]) {
      if (isClear(spec.s + delta, spec.side)) {
        chosenS = spec.s + delta;
        break;
      }
    }
    if (chosenS === null) return;
    group.add(buildRoadsideSpandoek(route, chosenS, spec.side, spec.copy, idx + 10));
  });

  return group;
}
