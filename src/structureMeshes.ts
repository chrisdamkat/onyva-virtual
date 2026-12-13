import * as THREE from 'three';
import {
  createBridgeHazardTexture,
  createWaterNormalTexture,
  createWaterSurfaceTexture,
  createWeatheredConcreteTexture,
} from './environmentPolish.ts';
import {
  MOVABLE_BRIDGE_BANNER,
  UNDERPASS_BANNERS,
  computeViaductBannerPlacement,
  createOnyvaBannerGroup,
  type OnyvaBannerCopy,
} from './onyvaBanners.ts';
import { ROAD_HALF_WIDTH_M } from './peloton.ts';
import { routeToWorld, sampleRoute, type Route, type RouteSample } from './route.ts';
import {
  VIADUCT_CLEARANCE_M,
  VIADUCT_DECK_M,
  distToRing,
  pointInRing,
  rampLength,
  type RouteStructure,
  type WaterBody,
} from './structures.ts';
import type { RouteHeightField } from './terrain.ts';

const CARVED_DEPTH_M = 1.6;
const BANK_INSET_M = 2.5;
const LIP_WIDTH_M = 32;
const CARVE_DILATION_M = 8;
const WATER_GRID_M = 200;

/** Spatial index of water bodies with their bank/surface heights, used for carving and placement. */
export class WaterIndex {
  readonly bodies: readonly WaterBody[];
  readonly level: Float32Array;
  private readonly heightField: RouteHeightField;
  private readonly fallbackEle: number;
  private readonly grid = new Map<number, number[]>();

  constructor(bodies: readonly WaterBody[], heightField: RouteHeightField, fallbackEle: number) {
    this.bodies = bodies;
    this.heightField = heightField;
    this.fallbackEle = fallbackEle;
    this.level = new Float32Array(bodies.length);
    bodies.forEach((b, i) => {
      let minGround = Infinity;
      for (let k = 0; k < b.ring.length; k += 2) {
        minGround = Math.min(minGround, this.groundAt(b.ring[k], b.ring[k + 1]));
      }
      // Water is flat: keep it just below the lowest bank so it never floats above the land
      this.level[i] = b.carved ? minGround - CARVED_DEPTH_M : minGround - 0.04;
    });

    bodies.forEach((b, i) => {
      const pad = b.carved ? LIP_WIDTH_M : 4;
      for (let gx = Math.floor((b.minX - pad) / WATER_GRID_M); gx <= Math.floor((b.maxX + pad) / WATER_GRID_M); gx++) {
        for (let gz = Math.floor((b.minZ - pad) / WATER_GRID_M); gz <= Math.floor((b.maxZ + pad) / WATER_GRID_M); gz++) {
          const key = gx * 100000 + gz;
          let bucket = this.grid.get(key);
          if (!bucket) {
            bucket = [];
            this.grid.set(key, bucket);
          }
          bucket.push(i);
        }
      }
    });
  }

  private candidates(x: number, z: number): number[] {
    return this.grid.get(Math.floor(x / WATER_GRID_M) * 100000 + Math.floor(z / WATER_GRID_M)) ?? [];
  }

  /** Surrounding ground level at (x, z). */
  groundAt(x: number, z: number): number {
    return this.heightField.heightAt(x, z, this.fallbackEle);
  }

  /** Terrain height to use inside/near a carved channel, or null when the point is dry land. */
  carvedHeightAt(x: number, z: number): number | null {
    for (const i of this.candidates(x, z)) {
      const b = this.bodies[i];
      if (!b.carved || x < b.minX - CARVE_DILATION_M || x > b.maxX + CARVE_DILATION_M) continue;
      if (z < b.minZ - CARVE_DILATION_M || z > b.maxZ + CARVE_DILATION_M) continue;
      if (pointInRing(b.ring, x, z) || distToRing(b.ring, x, z) < CARVE_DILATION_M) {
        return this.level[i] - 0.9;
      }
    }
    return null;
  }

  /** True when (x, z) is on water or within `margin` metres of its edge. */
  isWater(x: number, z: number, margin: number): boolean {
    for (const i of this.candidates(x, z)) {
      const b = this.bodies[i];
      if (x < b.minX - margin || x > b.maxX + margin || z < b.minZ - margin || z > b.maxZ + margin) continue;
      if (pointInRing(b.ring, x, z) || (margin > 0 && distToRing(b.ring, x, z) < margin)) return true;
    }
    return false;
  }

  /** True when (x, z) lies inside a carved body other than `except`. */
  insideOtherCarved(x: number, z: number, except: number): boolean {
    for (const i of this.candidates(x, z)) {
      if (i === except || !this.bodies[i].carved) continue;
      const b = this.bodies[i];
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
      if (pointInRing(b.ring, x, z)) return true;
    }
    return false;
  }
}

/** Insert vertices so no ring edge is longer than `maxSeg` metres. */
function densifyRing(ring: readonly number[], maxSeg: number): number[] {
  const n = ring.length / 2;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = ring[i * 2];
    const az = ring[i * 2 + 1];
    const dx = ring[j * 2] - ax;
    const dz = ring[j * 2 + 1] - az;
    const k = Math.max(1, Math.ceil(Math.hypot(dx, dz) / maxSeg));
    for (let q = 0; q < k; q++) out.push(ax + (dx * q) / k, az + (dz * q) / k);
  }
  return out;
}

/** Offset each ring vertex along its outward miter normal (negative distance = inward). */
function offsetRing(ring: readonly number[], dist: number): number[] {
  const n = ring.length / 2;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += ring[i * 2] * ring[j * 2 + 1] - ring[j * 2] * ring[i * 2 + 1];
  }
  // Outward normal of edge (dx, dz) is (dz, -dx) for counter-clockwise rings in (x, z)
  const sign = area >= 0 ? 1 : -1;
  const out: number[] = new Array(ring.length);
  for (let i = 0; i < n; i++) {
    const p = (i - 1 + n) % n;
    const q = (i + 1) % n;
    let e0x = ring[i * 2] - ring[p * 2];
    let e0z = ring[i * 2 + 1] - ring[p * 2 + 1];
    let e1x = ring[q * 2] - ring[i * 2];
    let e1z = ring[q * 2 + 1] - ring[i * 2 + 1];
    const l0 = Math.hypot(e0x, e0z) || 1;
    const l1 = Math.hypot(e1x, e1z) || 1;
    e0x /= l0;
    e0z /= l0;
    e1x /= l1;
    e1z /= l1;
    let nx = sign * (e0z + e1z);
    let nz = sign * (-e0x - e1x);
    const nl = Math.hypot(nx, nz) || 1;
    nx /= nl;
    nz /= nl;
    // Miter length correction, clamped to avoid spikes at sharp corners
    const cosHalf = Math.max(0.5, nx * sign * e1z - nz * sign * e1x);
    const d = dist / cosHalf;
    out[i * 2] = ring[i * 2] + nx * d;
    out[i * 2 + 1] = ring[i * 2 + 1] + nz * d;
  }
  return out;
}

/** Real TOP10NL canals, streams and ponds: water surface, sloped banks and a grass lip over the carved terrain. */
export function buildWaterMeshes(
  water: WaterIndex,
  groundMaterial: THREE.Material,
  groundColor: (x: number, z: number) => THREE.Color,
  grassUvTileM: number,
): THREE.Group {
  const group = new THREE.Group();
  const surfPos: number[] = [];
  const surfUv: number[] = [];
  const surfIdx: number[] = [];
  const bankPos: number[] = [];
  const bankIdx: number[] = [];
  const lipPos: number[] = [];
  const lipCol: number[] = [];
  const lipUv: number[] = [];
  const lipIdx: number[] = [];

  water.bodies.forEach((b, bi) => {
    const n = b.ring.length / 2;
    const level = water.level[bi];

    // Water surface (triangulated polygon)
    const contour: THREE.Vector2[] = [];
    for (let i = 0; i < n; i++) contour.push(new THREE.Vector2(b.ring[i * 2], b.ring[i * 2 + 1]));
    const tris = THREE.ShapeUtils.triangulateShape(contour, []);
    const base = surfPos.length / 3;
    for (let i = 0; i < n; i++) {
      surfPos.push(b.ring[i * 2], level, b.ring[i * 2 + 1]);
      surfUv.push(b.ring[i * 2] / 7, b.ring[i * 2 + 1] / 7);
    }
    // Reverse winding from 2D (x, y) triangulation to XZ so triangles are front-facing upward (+Y)
    for (const t of tris) surfIdx.push(base + t[0], base + t[2], base + t[1]);

    if (!b.carved) return;

    // Banks and lip follow the local ground, so densify long straight canal edges first
    const ring = densifyRing(b.ring, 15);
    const m = ring.length / 2;
    const ringY = new Float32Array(m);
    for (let i = 0; i < m; i++) ringY[i] = water.groundAt(ring[i * 2], ring[i * 2 + 1]) - 0.12;

    // Sloped bank from the ring edge down to just below the water surface
    const inner = offsetRing(ring, -BANK_INSET_M);
    const bBase = bankPos.length / 3;
    for (let i = 0; i < m; i++) {
      bankPos.push(ring[i * 2], ringY[i], ring[i * 2 + 1]);
      bankPos.push(inner[i * 2], level - 0.15, inner[i * 2 + 1]);
    }
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const a0 = bBase + i * 2;
      const a1 = bBase + j * 2;
      bankIdx.push(a0, a0 + 1, a1, a0 + 1, a1 + 1, a1);
    }

    // Grass lip covering the coarse terrain carve around the channel
    const outer = offsetRing(ring, LIP_WIDTH_M);
    const lBase = lipPos.length / 3;
    for (let i = 0; i < m; i++) {
      let ox = outer[i * 2];
      let oz = outer[i * 2 + 1];
      if (water.insideOtherCarved(ox, oz, bi)) {
        ox = ring[i * 2];
        oz = ring[i * 2 + 1];
      }
      const c0 = groundColor(ring[i * 2], ring[i * 2 + 1]);
      lipPos.push(ring[i * 2], ringY[i], ring[i * 2 + 1], ox, water.groundAt(ox, oz) - 0.12, oz);
      lipCol.push(c0.r, c0.g, c0.b, c0.r, c0.g, c0.b);
      lipUv.push(ring[i * 2] / grassUvTileM, ring[i * 2 + 1] / grassUvTileM, ox / grassUvTileM, oz / grassUvTileM);
    }
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const a0 = lBase + i * 2;
      const a1 = lBase + j * 2;
      lipIdx.push(a0, a0 + 1, a1, a0 + 1, a1 + 1, a1);
    }
  });

  const surfGeo = new THREE.BufferGeometry();
  surfGeo.setAttribute('position', new THREE.Float32BufferAttribute(surfPos, 3));
  surfGeo.setAttribute('uv', new THREE.Float32BufferAttribute(surfUv, 2));
  surfGeo.setIndex(surfIdx);
  surfGeo.computeVertexNormals();
  const surface = new THREE.Mesh(
    surfGeo,
    new THREE.MeshPhongMaterial({
      color: 0xffffff,
      map: createWaterSurfaceTexture(),
      normalMap: createWaterNormalTexture(),
      normalScale: new THREE.Vector2(0.22, 0.22),
      specular: 0xbfe0f5,
      shininess: 85,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
  );

  const bankGeo = new THREE.BufferGeometry();
  bankGeo.setAttribute('position', new THREE.Float32BufferAttribute(bankPos, 3));
  bankGeo.setIndex(bankIdx);
  bankGeo.computeVertexNormals();
  const bank = new THREE.Mesh(bankGeo, new THREE.MeshLambertMaterial({ color: 0x5d6b3f, side: THREE.DoubleSide }));

  const lipGeo = new THREE.BufferGeometry();
  lipGeo.setAttribute('position', new THREE.Float32BufferAttribute(lipPos, 3));
  lipGeo.setAttribute('color', new THREE.Float32BufferAttribute(lipCol, 3));
  lipGeo.setAttribute('uv', new THREE.Float32BufferAttribute(lipUv, 2));
  lipGeo.setIndex(lipIdx);
  lipGeo.computeVertexNormals();
  const lip = new THREE.Mesh(lipGeo, groundMaterial);

  for (const m of [surface, bank, lip]) {
    m.frustumCulled = false;
    group.add(m);
  }
  return group;
}

/** True when route distance s is on the deck of a bridge/viaduct (no verge or embankment there). */
export function isOnDeck(structures: readonly RouteStructure[], s: number, pad = 1): boolean {
  for (const st of structures) {
    if (st.type !== 'underpass' && s >= st.s0 - pad && s <= st.s1 + pad) return true;
  }
  return false;
}

/** Bridge decks, girders, railings and abutments for the route, plus viaducts over underpasses. */
export function buildStructureMeshes(
  route: Route,
  structures: readonly RouteStructure[],
  startS: number,
  endS: number,
): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
  const world = { x: 0, y: 0, z: 0 };
  const dummy = new THREE.Object3D();
  const concreteTex = createWeatheredConcreteTexture();
  const concrete = new THREE.MeshLambertMaterial({ color: 0xb8bdc2, map: concreteTex, side: THREE.DoubleSide });
  const darkConcrete = new THREE.MeshLambertMaterial({ color: 0x898f96, map: concreteTex });
  const steel = new THREE.MeshLambertMaterial({ color: 0x5b6573 });
  const trussGreen = new THREE.MeshLambertMaterial({ color: 0x6f9670 });
  const hazardMat = new THREE.MeshLambertMaterial({ map: createBridgeHazardTexture() });
  const white = new THREE.MeshLambertMaterial({ color: 0xeef2f6 });
  const red = new THREE.MeshLambertMaterial({ color: 0xc62828 });

  const girderPos: number[] = [];
  const girderIdx: number[] = [];
  const railPos: number[] = [];
  const railIdx: number[] = [];
  const posts: Array<{ x: number; y: number; z: number; rot: number; white: boolean }> = [];
  const halfW = ROAD_HALF_WIDTH_M + 0.55;
  let underpassIdx = 0;

  for (const st of structures) {
    if (st.s1 < startS || st.s0 > endS) {
      if (st.type === 'underpass') underpassIdx++;
      continue;
    }

    if (st.type === 'underpass') {
      const copy = UNDERPASS_BANNERS[underpassIdx % UNDERPASS_BANNERS.length];
      group.add(buildViaduct(route, st, concrete, darkConcrete, sample, copy, underpassIdx + 1));
      underpassIdx++;
      continue;
    }

    const depth = st.type === 'stream' || st.type === 'minor' ? 0.55 : 1.3;
    const isWhite = st.type === 'stream' || st.type === 'minor';
    const sStart = st.s0 - 1;
    const sEnd = st.s1 + 1;
    const steps = Math.max(2, Math.ceil((sEnd - sStart) / 2));

    for (const side of [-1, 1]) {
      const gBase = girderPos.length / 3;
      const rBase = railPos.length / 3;
      for (let k = 0; k <= steps; k++) {
        const s = sStart + ((sEnd - sStart) * k) / steps;
        sampleRoute(route, s, sample);
        routeToWorld(sample, side * halfW, world);
        const top = sample.ele + 0.06;
        // Girder face (outer side) and underside to the centreline
        girderPos.push(world.x, top, world.z, world.x, top - depth, world.z);
        routeToWorld(sample, 0, world);
        girderPos.push(world.x, top - depth, world.z);
        // Railing top bar
        routeToWorld(sample, side * (halfW + 0.05), world);
        railPos.push(world.x, top + 0.95, world.z, world.x, top + 1.12, world.z);
        posts.push({ x: world.x, y: top, z: world.z, rot: -sample.heading, white: isWhite });
      }
      for (let k = 0; k < steps; k++) {
        const a = gBase + k * 3;
        const b = a + 3;
        girderIdx.push(a, a + 1, b, a + 1, b + 1, b);
        girderIdx.push(a + 1, a + 2, b + 1, a + 2, b + 2, b + 1);
        const r = rBase + k * 2;
        railIdx.push(r, r + 1, r + 2, r + 1, r + 3, r + 2);
      }
    }

    // Galvanized steel W-beam guardrails (vangrails) along approach & exit ramps of major bridges/overpasses
    if (st.rise >= 3.5) {
      const ramp = rampLength(st);
      const segments: Array<[number, number]> = [
        [Math.max(startS, st.s0 - ramp * 0.78), st.s0 - 0.8],
        [st.s1 + 0.8, Math.min(endS, st.s1 + ramp * 0.78)],
      ];
      for (const [r0, r1] of segments) {
        if (r1 - r0 < 6) continue;
        const rSteps = Math.max(2, Math.ceil((r1 - r0) / 3));
        for (const side of [-1, 1]) {
          const rBase = railPos.length / 3;
          for (let k = 0; k <= rSteps; k++) {
            const s = r0 + ((r1 - r0) * k) / rSteps;
            sampleRoute(route, s, sample);
            routeToWorld(sample, side * (halfW - 0.15), world);
            const y = sample.ele + 0.04;
            railPos.push(world.x, y + 0.48, world.z, world.x, y + 0.78, world.z);
            posts.push({ x: world.x, y, z: world.z, rot: -sample.heading, white: false });
          }
          for (let k = 0; k < rSteps; k++) {
            const r = rBase + k * 2;
            railIdx.push(r, r + 1, r + 2, r + 1, r + 3, r + 2);
          }
        }
      }
    }

    // Abutments at both ends, from the deck down into the ground / canal bank
    for (const s of [st.s0, st.s1]) {
      sampleRoute(route, s, sample);
      const bottom = sample.ground - (st.type === 'canal' || st.type === 'movable' ? 2.2 : 1.0);
      const height = sample.ele - depth - bottom;
      if (height <= 0.1) continue;
      const abut = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2 + 0.8, height, 1.4), darkConcrete);
      abut.position.set(sample.x, bottom + height / 2, sample.z);
      abut.rotation.y = -sample.heading;
      group.add(abut);
    }

    // Intermediate concrete support pier bents under long motorway overpasses so 70-80 m decks feel grounded
    if (st.type === 'overroad' && st.s1 - st.s0 > 30) {
      const span = st.s1 - st.s0;
      const pierCount = Math.max(2, Math.floor(span / 24));
      for (let pIdx = 1; pIdx < pierCount; pIdx++) {
        const s = st.s0 + (span * pIdx) / pierCount;
        sampleRoute(route, s, sample);
        const bottom = sample.ground - 0.8;
        const height = sample.ele - depth - bottom;
        if (height <= 0.5) continue;
        for (const side of [-1, 1]) {
          routeToWorld(sample, side * (halfW - 1.1), world);
          const col = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.52, height, 8), darkConcrete);
          col.position.set(world.x, bottom + height / 2, world.z);
          group.add(col);
        }
        const cap = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2 - 0.8, 0.75, 1.1), darkConcrete);
        cap.position.set(sample.x, sample.ele - depth - 0.35, sample.z);
        cap.rotation.y = -sample.heading;
        group.add(cap);
      }
    }

    // Red-and-white vertical bridge-end hazard markers (matching Dutch Beerze & canal bridges)
    if (st.type === 'stream' || st.type === 'canal' || st.type === 'minor') {
      const markerGeo = new THREE.BoxGeometry(0.14, 0.78, 0.08);
      for (const sEndMark of [st.s0 - 0.6, st.s1 + 0.6]) {
        sampleRoute(route, sEndMark, sample);
        for (const side of [-1, 1]) {
          routeToWorld(sample, side * (halfW - 0.05), world);
          const mk = new THREE.Mesh(markerGeo, hazardMat);
          mk.position.set(world.x, sample.ele + 0.56, world.z);
          mk.rotation.y = -sample.heading;
          group.add(mk);
        }
      }
    }

    // Iconic sage-green steel pony-truss sides on the Wilhelminakanaal fixed bridge (De Rijt, 11.1 km)
    // Sampled bay-by-bay along the route curve so the truss always hugs the bridge edge cleanly
    if (st.type === 'canal' && st.name === 'Wilhelminakanaal') {
      const spanLen = st.s1 - st.s0;
      const trussH = 2.15;
      const bays = Math.max(4, Math.round(spanLen / 3.2));
      const pA = new THREE.Vector3();
      const pB = new THREE.Vector3();
      const mid = new THREE.Vector3();
      const dir = new THREE.Vector3();
      const up = new THREE.Vector3(0, 1, 0);
      const addStrut = (a: THREE.Vector3, b: THREE.Vector3, thick: number): void => {
        dir.subVectors(b, a);
        const len = dir.length();
        if (len < 0.05) return;
        const m = new THREE.Mesh(new THREE.BoxGeometry(thick, len, thick), trussGreen);
        mid.addVectors(a, b).multiplyScalar(0.5);
        m.position.copy(mid);
        m.quaternion.setFromUnitVectors(up, dir.normalize());
        group.add(m);
      };

      for (const side of [-1, 1]) {
        const pts: THREE.Vector3[] = [];
        for (let b = 0; b <= bays; b++) {
          const s = st.s0 + (spanLen * b) / bays;
          sampleRoute(route, s, sample);
          routeToWorld(sample, side * (halfW + 0.12), world);
          pts.push(new THREE.Vector3(world.x, sample.ele + 0.08, world.z));
        }
        for (let b = 0; b <= bays; b++) {
          const bot = pts[b];
          const top = pA.set(bot.x, bot.y + trussH, bot.z);
          addStrut(bot, top, 0.18);
          if (b < bays) {
            const nextBot = pts[b + 1];
            const nextTop = pB.set(nextBot.x, nextBot.y + trussH, nextBot.z);
            addStrut(bot, nextBot, 0.22);
            addStrut(top, nextTop, 0.24);
            // Alternating Warren diagonal
            if (b % 2 === 0) addStrut(bot, nextTop, 0.14);
            else addStrut(top, nextBot, 0.14);
          }
        }
      }
    }

    // Lift towers make the movable Wilhelminakanaal bridge recognisable from afar
    if (st.type === 'movable') {
      const towerPositions = [st.s0 + 1.5, st.s1 - 1.5];
      towerPositions.forEach((s, idx) => {
        sampleRoute(route, s, sample);
        const towerH = 11;
        for (const side of [-1, 1]) {
          routeToWorld(sample, side * (halfW + 0.7), world);
          const tower = new THREE.Mesh(new THREE.BoxGeometry(0.9, towerH, 0.9), white);
          tower.position.set(world.x, sample.ele + towerH / 2, world.z);
          tower.rotation.y = -sample.heading;
          const cap = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.2, 1.1), red);
          cap.position.set(world.x, sample.ele + towerH + 0.6, world.z);
          cap.rotation.y = -sample.heading;
          group.add(tower, cap);
        }
        const beam = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2 + 2.4, 0.8, 0.8), white);
        beam.position.set(sample.x, sample.ele + towerH - 0.4, sample.z);
        beam.rotation.y = -sample.heading;
        group.add(beam);

        // Hang an Onyva cloth banner from the entry lift-tower crossbeam facing approaching riders
        if (idx === 0) {
          const bannerH = 2.1;
          const banner = createOnyvaBannerGroup(MOVABLE_BRIDGE_BANNER, 5.4, bannerH, 99);
          const frontOffset = 0.46;
          banner.position.set(
            sample.x - Math.sin(sample.heading) * frontOffset,
            sample.ele + towerH - 0.82 - bannerH / 2,
            sample.z + Math.cos(sample.heading) * frontOffset,
          );
          banner.rotation.y = -sample.heading;
          group.add(banner);

          // Upright red-and-white Dutch drawbridge barrier arms beside the entry towers
          for (const side of [-1, 1]) {
            routeToWorld(sample, side * (halfW + 0.35), world);
            const armGroup = new THREE.Group();
            armGroup.position.set(world.x, sample.ele + 0.9, world.z);
            armGroup.rotation.y = -sample.heading;
            const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.1, 0.18), white);
            post.position.y = -0.35;
            const arm = new THREE.Mesh(new THREE.BoxGeometry(0.08, 3.6, 0.08), white);
            arm.position.set(0, 1.75, 0);
            const stripe1 = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.65, 0.09), red);
            stripe1.position.set(0, 1.1, 0);
            const stripe2 = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.65, 0.09), red);
            stripe2.position.set(0, 2.4, 0);
            armGroup.add(post, arm, stripe1, stripe2);
            group.add(armGroup);
          }
        }
      });
    }
  }

  const girderGeo = new THREE.BufferGeometry();
  girderGeo.setAttribute('position', new THREE.Float32BufferAttribute(girderPos, 3));
  girderGeo.setIndex(girderIdx);
  girderGeo.computeVertexNormals();
  const girders = new THREE.Mesh(girderGeo, concrete);

  const railGeo = new THREE.BufferGeometry();
  railGeo.setAttribute('position', new THREE.Float32BufferAttribute(railPos, 3));
  railGeo.setIndex(railIdx);
  railGeo.computeVertexNormals();
  const rails = new THREE.Mesh(railGeo, new THREE.MeshLambertMaterial({ color: 0x8b96a3, side: THREE.DoubleSide }));

  for (const m of [girders, rails]) {
    m.frustumCulled = false;
    group.add(m);
  }

  for (const isWhite of [false, true]) {
    const list = posts.filter((p) => p.white === isWhite);
    if (list.length === 0) continue;
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.07, 1.1, 0.07), isWhite ? white : steel, list.length);
    list.forEach((p, i) => {
      dummy.position.set(p.x, p.y + 0.55, p.z);
      dummy.rotation.set(0, p.rot, 0);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    });
    inst.instanceMatrix.needsUpdate = true;
    inst.frustumCulled = false;
    group.add(inst);
  }
  return group;
}

/** Concrete motorway viaduct deck over an underpass, with parapets, side walls and an Onyva cloth banner. */
function buildViaduct(
  route: Route,
  st: RouteStructure,
  concrete: THREE.Material,
  darkConcrete: THREE.Material,
  sample: RouteSample,
  bannerCopy?: OnyvaBannerCopy,
  bannerSeed = 1,
): THREE.Group {
  const g = new THREE.Group();
  const mid = (st.s0 + st.s1) / 2;
  sampleRoute(route, mid, sample);
  const ground = sample.ground;
  const roadLow = ground + st.rise;
  const deckBottom = roadLow + VIADUCT_CLEARANCE_M;
  const deckTop = deckBottom + VIADUCT_DECK_M;
  const dirX = st.dirX ?? Math.cos(sample.heading);
  const dirZ = st.dirZ ?? Math.sin(sample.heading);
  const cx = st.crossX ?? sample.x;
  const cz = st.crossZ ?? sample.z;

  // Footprint width measured perpendicular to the viaduct direction
  const routeDirX = Math.sin(sample.heading);
  const routeDirZ = -Math.cos(sample.heading);
  const sinA = Math.max(0.35, Math.abs(routeDirX * dirZ - routeDirZ * dirX));
  const deckWidth = Math.max(14, (st.s1 - st.s0) * sinA);
  const deckLen = 60;
  const yaw = -Math.atan2(dirZ, dirX);

  const deck = new THREE.Mesh(new THREE.BoxGeometry(deckLen, VIADUCT_DECK_M, deckWidth), concrete);
  deck.position.set(cx, (deckBottom + deckTop) / 2, cz);
  deck.rotation.y = yaw;
  g.add(deck);

  const railMat = new THREE.MeshLambertMaterial({ color: 0x6b7480 });
  const taludMat = new THREE.MeshLambertMaterial({ color: 0x566e40 });

  for (const side of [-1, 1]) {
    const parapet = new THREE.Mesh(new THREE.BoxGeometry(deckLen, 1.0, 0.35), darkConcrete);
    // Local +z after yaw maps to the viaduct's right-hand side
    const ox = -dirZ * side * (deckWidth / 2 - 0.2);
    const oz = dirX * side * (deckWidth / 2 - 0.2);
    parapet.position.set(cx + ox, deckTop + 0.5, cz + oz);
    parapet.rotation.y = yaw;
    g.add(parapet);

    // Tubular steel bridge guardrail above the concrete parapet (matches real A2 viaduct)
    const topRail = new THREE.Mesh(new THREE.BoxGeometry(deckLen, 0.08, 0.08), railMat);
    topRail.position.set(cx + ox, deckTop + 1.52, cz + oz);
    topRail.rotation.y = yaw;
    const midRail = new THREE.Mesh(new THREE.BoxGeometry(deckLen, 0.06, 0.06), railMat);
    midRail.position.set(cx + ox, deckTop + 1.24, cz + oz);
    midRail.rotation.y = yaw;
    g.add(topRail, midRail);

    // Guardrail stanchions + curved motorway lamp posts rising above the viaduct deck
    for (let u = -deckLen / 2 + 2; u <= deckLen / 2 - 2; u += 4) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.58, 0.06), railMat);
      post.position.set(cx + dirX * u + ox, deckTop + 1.28, cz + dirZ * u + oz);
      post.rotation.y = yaw;
      g.add(post);
    }
    for (const lu of [-16, 0, 16]) {
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.11, 7.2, 6), railMat);
      mast.position.set(cx + dirX * lu + ox * 0.92, deckTop + 4.4, cz + dirZ * lu + oz * 0.92);
      g.add(mast);
    }
  }

  // Ground both outer ends of the viaduct with grassy embankments (taluds) tucked under the deck outside the road opening
  const routeAlongViaduct = routeDirX * dirX + routeDirZ * dirZ;
  const openHalf = (ROAD_HALF_WIDTH_M + 3.8) / sinA + Math.abs(routeAlongViaduct) * (deckWidth / 2);
  const embH = Math.max(1.5, deckBottom - (ground - 0.4));
  for (const end of [-1, 1]) {
    const innerEdge = openHalf;
    const outerEdge = deckLen / 2 + 1.5;
    const embLen = outerEdge - innerEdge;
    if (embLen > 2) {
      const embOffset = end * (innerEdge + embLen / 2);
      const emb = new THREE.Mesh(new THREE.BoxGeometry(embLen, embH, deckWidth - 0.4), taludMat);
      emb.position.set(cx + dirX * embOffset, ground - 0.4 + embH / 2, cz + dirZ * embOffset);
      emb.rotation.y = yaw;
      g.add(emb);
    }

    // Concrete support piers framing the underpass opening cleanly outside the road abutments
    const pierOffset = end * (openHalf - 0.6);
    const pierH = deckBottom - (roadLow - 0.4);
    for (const side of [-1, 1]) {
      const pox = -dirZ * side * (deckWidth / 2 - 1.4);
      const poz = dirX * side * (deckWidth / 2 - 1.4);
      const pier = new THREE.Mesh(new THREE.BoxGeometry(1.0, pierH, 1.2), darkConcrete);
      pier.position.set(cx + dirX * pierOffset + pox, roadLow - 0.4 + pierH / 2, cz + dirZ * pierOffset + poz);
      pier.rotation.y = yaw;
      g.add(pier);
    }
  }

  // Abutment walls along both sides of the route under the deck
  const wallLen = (st.s1 - st.s0) + 2;
  const wallH = deckBottom - roadLow + 0.4;
  for (const side of [-1, 1]) {
    const latX = Math.cos(sample.heading) * side * (ROAD_HALF_WIDTH_M + 2.2);
    const latZ = Math.sin(sample.heading) * side * (ROAD_HALF_WIDTH_M + 2.2);
    const wall = new THREE.Mesh(new THREE.BoxGeometry(0.9, wallH, wallLen), darkConcrete);
    wall.position.set(sample.x + latX, roadLow - 0.4 + wallH / 2, sample.z + latZ);
    wall.rotation.y = -sample.heading;
    g.add(wall);
  }

  if (bannerCopy) {
    const place = computeViaductBannerPlacement(route, st, deckLen);
    const banner = createOnyvaBannerGroup(bannerCopy, place.width, place.height, bannerSeed);
    banner.position.set(place.x, place.y, place.z);
    banner.rotation.y = place.rotY;
    g.add(banner);
  }
  return g;
}
