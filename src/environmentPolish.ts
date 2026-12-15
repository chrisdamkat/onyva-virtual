import * as THREE from 'three';
import { ROAD_PROFILE, smoothRoadHalfWidthAt } from './roadProfile.ts';
import { routeToWorld, sampleRoute, type Route, type RouteSample } from './route.ts';
import { ROUTE_STRUCTURES } from './structures.ts';
import { isOnDeck, type WaterIndex } from './structureMeshes.ts';
import { vergeHeight, type RouteHeightField } from './terrain.ts';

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
 * Lightweight GLSL summer evening sky dome with Rayleigh/Mie horizon gradient, sun disc,
 * and soft procedural FBM cumulus/cirrus clouds synced to the sun direction.
 */
export function createSkyDome(sunDirection: THREE.Vector3): {
  mesh: THREE.Mesh;
  update: (cameraPos: THREE.Vector3, elapsedSec: number, sunDir?: THREE.Vector3, evening?: number) => void;
} {
  const geo = new THREE.SphereGeometry(1150, 32, 20);
  const uniforms = {
    uSunDir: { value: sunDirection.clone().normalize() },
    uTime: { value: 0 },
    uEvening: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms,
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      uniform float uTime;
      uniform float uEvening;
      varying vec3 vDir;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * noise(p);
          p *= 2.05;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, 0.0, 1.0);
        float ev = clamp(uEvening, 0.0, 1.0);

        // Smooth 19:00 summer blue -> 20:30 warm Dutch golden-hour sunset progression
        vec3 zenith = mix(vec3(0.18, 0.44, 0.78), vec3(0.12, 0.25, 0.52), ev);
        vec3 midSky = mix(vec3(0.45, 0.69, 0.91), vec3(0.46, 0.54, 0.74), ev);
        vec3 horizon = mix(vec3(0.83, 0.88, 0.91), vec3(0.94, 0.76, 0.60), ev);
        vec3 col = mix(horizon, midSky, pow(h, 0.42));
        col = mix(col, zenith, pow(h, 1.15));

        // Warm golden Mie glow + crisp sun disc
        float sunDot = max(0.0, dot(d, uSunDir));
        col += mix(vec3(1.0, 0.78, 0.52), vec3(1.0, 0.56, 0.28), ev) * pow(sunDot, 4.5) * (0.30 + 0.26 * ev);
        col += vec3(1.0, 0.92, 0.74) * pow(sunDot, 56.0) * (0.55 + 0.25 * ev);
        col += vec3(1.0, 0.97, 0.90) * smoothstep(0.9985, 0.9996, sunDot) * 1.45;

        // Soft drifting cumulus/cirrus cloud deck with golden-hour rim lighting
        if (d.y > 0.025) {
          vec2 uv = d.xz / (d.y + 0.16) * 0.65 + vec2(uTime * 0.004, uTime * 0.0015);
          float n = fbm(uv * 1.6) * 0.72 + fbm(uv * 3.8 + vec2(4.2, -1.7)) * 0.28;
          float cloudMask = smoothstep(0.47, 0.74, n) * smoothstep(0.025, 0.16, d.y) * smoothstep(0.95, 0.35, d.y);
          vec3 cloudSun = mix(vec3(1.0, 0.93, 0.82), vec3(1.0, 0.72, 0.48), ev);
          vec3 cloudBright = mix(mix(vec3(0.97, 0.98, 1.0), vec3(0.98, 0.88, 0.78), ev * 0.6), cloudSun, pow(sunDot, 1.8));
          vec3 cloudShade = mix(vec3(0.70, 0.77, 0.85), vec3(0.56, 0.55, 0.68), ev);
          vec3 cloudCol = mix(cloudShade, cloudBright, smoothstep(0.45, 0.78, n));
          col = mix(col, cloudCol, cloudMask * 0.84);
        }

        // Below horizon blends smoothly into fog color
        if (d.y < 0.0) {
          col = mix(horizon, vec3(0.48, 0.54, 0.44), clamp(-d.y * 4.0, 0.0, 1.0));
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;

  return {
    mesh,
    update(cameraPos: THREE.Vector3, elapsedSec: number, sunDir?: THREE.Vector3, evening = 0) {
      mesh.position.copy(cameraPos);
      uniforms.uTime.value = elapsedSec;
      uniforms.uEvening.value = evening;
      if (sunDir) uniforms.uSunDir.value.copy(sunDir).normalize();
    },
  };
}

/** Merge plain non-indexed or indexed BufferGeometries with position/normal/uv attributes. */
function mergeTexturedGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geos) {
    totalVerts += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const idx = new Uint32Array(totalIdx);

  let vOff = 0;
  let iOff = 0;
  for (const g of geos) {
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const u = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      pos[(vOff + i) * 3] = p.getX(i);
      pos[(vOff + i) * 3 + 1] = p.getY(i);
      pos[(vOff + i) * 3 + 2] = p.getZ(i);
      norm[(vOff + i) * 3] = n.getX(i);
      norm[(vOff + i) * 3 + 1] = n.getY(i);
      norm[(vOff + i) * 3 + 2] = n.getZ(i);
      uv[(vOff + i) * 2] = u.getX(i);
      uv[(vOff + i) * 2 + 1] = u.getY(i);
    }
    if (g.index) {
      for (let i = 0; i < g.index.count; i++) idx[iOff++] = g.index.getX(i) + vOff;
    } else {
      for (let i = 0; i < p.count; i++) idx[iOff++] = vOff + i;
    }
    vOff += p.count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  merged.setIndex(new THREE.BufferAttribute(idx, 1));
  return merged;
}

/** Shared GPU wind-time uniform updated once per frame in scene.ts (0 draw-call overhead). */
export const FOLIAGE_WIND_UNIFORM = { value: 0 };

/** Inject subtle wind-sway vertex displacement into a foliage MeshLambertMaterial. */
function applyFoliageWindShader(mat: THREE.MeshLambertMaterial, amp: number, cacheKey: string): void {
  mat.customProgramCacheKey = () => cacheKey;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = FOLIAGE_WIND_UNIFORM;
    // These normals describe the crown, not the card. Keep the same lighting on both faces.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_begin>',
      '#include <normal_fragment_begin>\nnormal *= faceDirection;',
    );
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uWindTime;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        float windH = clamp(position.y / 6.5, 0.0, 1.0);
        vec3 instOrigin = vec3(0.0);
        #ifdef USE_INSTANCING
          instOrigin = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
        #endif
        // Vary the crown by tree, not by card, so neighbouring planes stay joined.
        float shape = sin(dot(instOrigin.xz, vec2(0.63, 1.77)));
        transformed.y += shape * windH * (position.x * 0.32 + position.z * 0.16);
        transformed.x += shape * windH * windH * 0.65;
        float phase = uWindTime * 1.45 + instOrigin.x * 0.17 + instOrigin.z * 0.13 + position.x * 0.4;
        transformed.x += sin(phase) * ${amp.toFixed(3)} * windH * windH;
        transformed.z += cos(phase * 0.83) * ${(amp * 0.65).toFixed(3)} * windH * windH;`,
      );
  };
}

/** Procedural 512x512 alpha-cutout deciduous oak/beech leaf cluster with volumetric interior AO & sunlit crown tips. */
function createOakLeafClusterTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  const rand = mulberry32(8123);

  // Subtle dark interior branches/twigs (kept strictly inside the leaf crown so no stick hangs below)
  ctx.strokeStyle = '#3b2e20';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(size * 0.5, size * 0.72);
  ctx.lineTo(size * 0.5, size * 0.34);
  ctx.moveTo(size * 0.5, size * 0.62);
  ctx.lineTo(size * 0.28, size * 0.44);
  ctx.moveTo(size * 0.5, size * 0.56);
  ctx.lineTo(size * 0.73, size * 0.40);
  ctx.stroke();

  // Layered leaf dabs clustered organically with natural perimeter & interior sky gaps
  const clusters: Array<[number, number, number]> = [
    [0.5, 0.48, 0.31],
    [0.30, 0.46, 0.23],
    [0.70, 0.48, 0.23],
    [0.42, 0.26, 0.21],
    [0.60, 0.28, 0.20],
    [0.34, 0.68, 0.18],
    [0.66, 0.66, 0.18],
  ];

  // 3 depth passes: deep interior core shadow -> mid-tone volume -> warm sunlit fine oak-leaf sprigs
  for (let pass = 0; pass < 3; pass++) {
    const count = pass === 0 ? 320 : pass === 1 ? 620 : 1150;
    for (let i = 0; i < count; i++) {
      const [cx, cy, rad] = clusters[Math.floor(rand() * clusters.length)];
      const ang = rand() * Math.PI * 2;
      const dist = Math.sqrt(rand()) * rad * (pass === 0 ? 0.82 : 1.03);
      const lx = (cx + Math.cos(ang) * dist) * size;
      const ly = (cy + Math.sin(ang) * dist) * size;
      // Smaller, scalloped multi-lobe leaf sprigs instead of large uniform ovals
      const lw = (10 + rand() * 11) * (pass === 2 ? 0.36 : pass === 1 ? 0.75 : 1);
      const lh = lw * (0.38 + rand() * 0.3);
      const rot = rand() * Math.PI;

      // Vertical sunlit gradient + radial core AO
      const sunBoost = Math.max(0, 1 - ly / size) * 52;
      const base =
        pass === 0
          ? 70 + Math.floor(rand() * 28)
          : pass === 1
            ? 136 + Math.floor(rand() * 38)
            : 184 + Math.floor(rand() * 44);
      const r = Math.min(255, Math.floor(base * (pass === 2 ? 1.02 : 0.90) + sunBoost * 0.9));
      const g = Math.min(255, Math.floor(base * 1.06 + sunBoost));
      const b = Math.min(255, Math.floor(base * 0.74 + sunBoost * 0.35));

      ctx.save();
      ctx.translate(lx, ly);
      ctx.rotate(rot);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.beginPath();
      ctx.ellipse(0, 0, lw, lh, 0, 0, Math.PI * 2);
      ctx.ellipse(lw * 0.45, lh * 0.3, lw * 0.65, lh * 0.6, 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Bake the shaded second tree line and lower scrub once, using the foreground leaf texture. */
function createWoodlandEdgeTexture(leaves: HTMLCanvasElement): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  const rand = mulberry32(3847);
  for (let i = 0; i < 42; i++) {
    const x = 32 + rand() * 448;
    const h = (70 + rand() * 88) * Math.min(1, x / 110, (512 - x) / 110);
    ctx.fillStyle = i % 2 ? '#576837' : '#354826';
    ctx.beginPath();
    ctx.ellipse(x, 231, 28, h, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  for (let i = 0; i < 26; i++) {
    const width = 65 + rand() * 105;
    const x = width / 2 + rand() * (512 - width);
    const top = 4 + rand() * 70 + 120 * Math.pow((x - 256) / 256, 2);
    ctx.fillStyle = i % 2 ? '#433e2c' : '#584b39';
    ctx.fillRect(x - 2, top + 50, 4 + rand() * 5, 212 - top);
    ctx.drawImage(leaves, x - width / 2, top, width, 90 + rand() * 60);
  }
  for (let i = 0; i < 66; i++) {
    const h = 38 + rand() * 92;
    const width = 50 + rand() * 92;
    ctx.drawImage(leaves, rand() * (512 - width), 268 - h, width, h);
  }
  ctx.globalCompositeOperation = 'source-atop';
  const shade = ctx.createLinearGradient(0, 0, 0, 256);
  shade.addColorStop(0, 'rgba(23,41,29,0.15)');
  shade.addColorStop(0.68, 'rgba(16,32,19,0.77)');
  shade.addColorStop(1, 'rgba(42,58,24,0.48)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, 512, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural 512x512 alpha-cutout Scots pine / conifer bough texture with dark core & layered needle sprays. */
function createPineBoughTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);
  const rand = mulberry32(9311);

  // 3 depth passes from dark inner shadow needles to sunlit outer sprays
  for (let pass = 0; pass < 3; pass++) {
    const count = pass === 0 ? 320 : pass === 1 ? 380 : 240;
    for (let i = 0; i < count; i++) {
      const t = rand(); // 0 = top, 1 = bottom
      const tierWave = 0.82 + 0.18 * Math.sin(t * Math.PI * 7);
      const spread = (0.05 + t * 0.41) * tierWave * (pass === 0 ? 0.78 : 1.0);
      const x = (0.5 + (rand() * 2 - 1) * spread) * size;
      const y = (0.05 + t * 0.88) * size;
      const len = 18 + rand() * 26;
      const ang = (x < size * 0.5 ? Math.PI * 0.72 : Math.PI * 0.28) + (rand() - 0.5) * 0.85;
      const base = pass === 0 ? 68 : pass === 1 ? 128 : 172;
      const v = base + Math.floor((1 - t) * 48 + rand() * 36);
      ctx.strokeStyle = `rgb(${Math.floor(v * 0.80)},${Math.min(255, Math.floor(v * 1.04))},${Math.floor(v * 0.82)})`;
      ctx.lineWidth = (pass === 0 ? 6 : 4.5) + rand() * 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Procedural 256x512 furrowed Dutch oak bark texture with organic ridges and subtle moss/lichen. */
function createBarkTexture(): THREE.CanvasTexture {
  const w = 256;
  const h = 512;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#504032';
  ctx.fillRect(0, 0, w, h);
  const rand = mulberry32(4049);
  for (let i = 0; i < 1400; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const len = 18 + rand() * 58;
    const dark = rand() > 0.42;
    ctx.fillStyle = dark ? 'rgba(30,22,15,0.48)' : 'rgba(126,112,94,0.26)';
    ctx.fillRect(x, y, 2 + rand() * 3.5, len);
  }
  // Subtle olive-grey Brabant bark moss/lichen patches
  for (let i = 0; i < 45; i++) {
    ctx.fillStyle = 'rgba(104, 118, 86, 0.20)';
    ctx.beginPath();
    ctx.ellipse(rand() * w, rand() * h, 6 + rand() * 14, 10 + rand() * 22, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Procedural white-and-charcoal speckled Dutch silver birch (berk) bark texture. */
function createBirchBarkTexture(): THREE.CanvasTexture {
  const w = 128;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#e6e4de';
  ctx.fillRect(0, 0, w, h);
  const rand = mulberry32(8821);
  // Subtle papery horizontal lenticel dashes & dark knots
  for (let i = 0; i < 240; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const len = 8 + rand() * 26;
    const dark = rand() > 0.32;
    ctx.fillStyle = dark ? 'rgba(42, 40, 38, 0.72)' : 'rgba(155, 148, 138, 0.45)';
    ctx.fillRect(x, y, len, 1.5 + rand() * 2.5);
  }
  // Darker furrowed lower trunk base
  const baseGrad = ctx.createLinearGradient(0, h * 0.72, 0, h);
  baseGrad.addColorStop(0, 'rgba(55, 50, 44, 0)');
  baseGrad.addColorStop(1, 'rgba(55, 50, 44, 0.65)');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, h * 0.72, w, h * 0.28);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export interface FoliageResources {
  woodlandEdgeMap: THREE.CanvasTexture;
  oakTrunkGeo: THREE.BufferGeometry;
  oakCanopyGeo: THREE.BufferGeometry;
  birchTrunkGeo: THREE.BufferGeometry;
  birchCanopyGeo: THREE.BufferGeometry;
  pineTrunkGeo: THREE.BufferGeometry;
  pineCanopyGeo: THREE.BufferGeometry;
  shrubCanopyGeo: THREE.BufferGeometry;
  treeShadowGeo: THREE.BufferGeometry;
  barkMat: THREE.MeshLambertMaterial;
  birchBarkMat: THREE.MeshLambertMaterial;
  oakLeafMat: THREE.MeshLambertMaterial;
  pineLeafMat: THREE.MeshLambertMaterial;
  treeShadowMat: THREE.MeshBasicMaterial;
}

let cachedFoliage: FoliageResources | null = null;

/** Soft radial ground-contact ambient-occlusion disc for tree trunks. */
function createTreeShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 31);
  grad.addColorStop(0, 'rgba(18, 22, 16, 0.44)');
  grad.addColorStop(0.55, 'rgba(18, 22, 16, 0.22)');
  grad.addColorStop(1, 'rgba(18, 22, 16, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Shared alpha-tested crossed-card foliage geometries & materials (0 KB asset weight,
 * organic sky-through silhouettes, fewer triangles than smooth dodecahedrons).
 */
export function getFoliageResources(): FoliageResources {
  if (cachedFoliage) return cachedFoliage;

  // Oak trunk with subtle root flare and Y-fork branches near the crown
  const mainStem = new THREE.CylinderGeometry(0.15, 0.30, 5.1, 7, 2, true);
  mainStem.translate(0, 2.25, 0);
  const stem = mainStem.attributes.position;
  for (let i = 0; i < stem.count; i++) {
    if (stem.getY(i) < 0) stem.setXYZ(i, stem.getX(i) * 1.4, -0.3, stem.getZ(i) * 1.4);
    else if (stem.getY(i) < 3) stem.setXYZ(i, stem.getX(i) * 1.12, 0.65, stem.getZ(i) * 1.12);
  }
  mainStem.computeVertexNormals();
  const b1 = new THREE.CylinderGeometry(0.07, 0.14, 2.4, 5, 1, true);
  b1.rotateZ(0.45);
  b1.translate(-0.5, 4.9, 0.12);
  const b2 = new THREE.CylinderGeometry(0.07, 0.14, 2.3, 5, 1, true);
  b2.rotateZ(-0.42);
  b2.rotateY(0.9);
  b2.translate(0.46, 4.85, -0.18);
  const limbs = [mainStem, b1, b2];
  for (const [x, y, z, base] of [[1.9, 4.5, 0.42, 2.7], [-1.6, 4.2, -1.05, 2.9], [0.1, 5.2, 1.7, 3.5]]) {
    const axis = new THREE.Vector3(x, y - base, z);
    const limb = new THREE.CylinderGeometry(0.035, 0.115, axis.length(), 4, 1, true);
    limb.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis.normalize()));
    limb.translate(x / 2, (y + base) / 2, z / 2);
    limbs.push(limb);
  }
  const oakTrunkGeo = mergeTexturedGeometries(limbs);

  // Smaller outer sprays break up the silhouette of the central canopy.
  const oakPlanes: THREE.BufferGeometry[] = [];
  const cardSpecs: Array<[number, number, number, number, number, number, number]> = [
    // [w, h, x, y, z, rotY, tiltX]
    [6.6, 5.5, 0.1, 6.2, -0.05, 0.1, 0.14],
    [6.3, 5.2, -0.15, 6.0, 0.12, Math.PI / 3 + 0.15, -0.14],
    [6.1, 5.4, 0.08, 6.3, 0.08, (Math.PI * 2) / 3 - 0.12, 0.11],
    [5.2, 4.3, 0.92, 5.15, 0.55, 0.52, 0.34],
    [5.1, 4.1, -0.88, 5.35, -0.58, 2.15, -0.30],
    [5.5, 4.4, 0.25, 7.25, -0.22, 0.95, 0.62],
    [5.2, 4.2, -0.35, 5.05, 0.45, 2.75, -0.52],
    [3.4, 3.1, -1.95, 6.45, 0.36, 0.32, -0.24],
    [3.2, 3.3, 1.35, 7.34, -1.3, 0.88, 0.22],
    [3.5, 2.8, 0.65, 5.42, 1.92, 1.36, -0.35],
  ];
  for (const [w, h, x, y, z, ry, rx] of cardSpecs) {
    const p = new THREE.PlaneGeometry(w, h);
    p.rotateX(rx);
    p.rotateY(ry);
    p.translate(x, y, z);
    // Spherical radial normals from crown center (0, 5.6, 0) eliminate flat edge-on plane seams
    const nAttr = p.attributes.normal;
    for (let i = 0; i < nAttr.count; i++) {
      const nx = p.attributes.position.getX(i);
      const ny = p.attributes.position.getY(i) - 5.2;
      const nz = p.attributes.position.getZ(i);
      const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
      nAttr.setXYZ(i, nx * inv, Math.max(0.25, ny * inv), nz * inv);
    }
    oakPlanes.push(p);
  }
  const oakCanopyGeo = mergeTexturedGeometries(oakPlanes);
  // Bake vertical + radial canopy ambient occlusion (dark shaded underside -> warm sunlit crown top)
  {
    const pAttr = oakCanopyGeo.attributes.position;
    const cols = new Float32Array(pAttr.count * 3);
    for (let i = 0; i < pAttr.count; i++) {
      const h = Math.max(0, Math.min(1, (pAttr.getY(i) - 3.2) / 5.4));
      const ao = 0.39 + h * 0.68;
      cols[i * 3] = ao * (0.96 + h * 0.08);
      cols[i * 3 + 1] = ao;
      cols[i * 3 + 2] = ao * 0.92;
    }
    oakCanopyGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  }

  // Pine trunk + 4 crossed & tiered alpha-tested bough planes (richer volumetric silhouette)
  const pineTrunkGeo = new THREE.CylinderGeometry(0.11, 0.24, 4.7, 6);
  pineTrunkGeo.translate(0, 2.05, 0);

  const pinePlanes: THREE.BufferGeometry[] = [];
  for (let k = 0; k < 4; k++) {
    const p = new THREE.PlaneGeometry(4.8, 7.8);
    p.rotateY((k * Math.PI) / 4);
    p.translate(0, 5.6, 0);
    const nAttr = p.attributes.normal;
    for (let i = 0; i < nAttr.count; i++) {
      nAttr.setXYZ(i, 0, 0.8, 0.6);
    }
    pinePlanes.push(p);
  }
  const pineCanopyGeo = mergeTexturedGeometries(pinePlanes);
  {
    const pAttr = pineCanopyGeo.attributes.position;
    const cols = new Float32Array(pAttr.count * 3);
    for (let i = 0; i < pAttr.count; i++) {
      const h = Math.max(0, Math.min(1, (pAttr.getY(i) - 1.8) / 7.6));
      const ao = 0.52 + h * 0.60;
      cols[i * 3] = ao;
      cols[i * 3 + 1] = ao * 1.02;
      cols[i * 3 + 2] = ao * 0.94;
    }
    pineCanopyGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  }

  // Low roadside shrub / forest underbrush / hedge cluster (3 crossed alpha-tested planes, reuses oakLeafMat)
  const shrubPlanes: THREE.BufferGeometry[] = [];
  for (let k = 0; k < 3; k++) {
    const p = new THREE.PlaneGeometry(2.6, 1.85);
    p.rotateY((k * Math.PI) / 3 + 0.25);
    p.translate(0, 0.82, 0);
    const nAttr = p.attributes.normal;
    for (let i = 0; i < nAttr.count; i++) {
      nAttr.setXYZ(i, 0, 0.85, 0.52);
    }
    shrubPlanes.push(p);
  }
  const shrubCanopyGeo = mergeTexturedGeometries(shrubPlanes);
  {
    const pAttr = shrubCanopyGeo.attributes.position;
    const cols = new Float32Array(pAttr.count * 3);
    for (let i = 0; i < pAttr.count; i++) {
      const h = Math.max(0, Math.min(1, pAttr.getY(i) / 1.8));
      const ao = 0.48 + h * 0.62;
      cols[i * 3] = ao;
      cols[i * 3 + 1] = ao;
      cols[i * 3 + 2] = ao * 0.92;
    }
    shrubCanopyGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  }

  // Soft ground-contact AO shadow disc under tree trunks
  const treeShadowGeo = new THREE.PlaneGeometry(4.6, 4.6);
  treeShadowGeo.rotateX(-Math.PI / 2);

  // Silver birch (berk): slender pale trunk + airy tall multi-card crown
  const bStem = new THREE.CylinderGeometry(0.08, 0.17, 5.7, 6);
  bStem.translate(0, 2.55, 0);
  const bb1 = new THREE.CylinderGeometry(0.04, 0.08, 2.1, 5);
  bb1.rotateZ(0.32);
  bb1.translate(-0.32, 5.3, 0.08);
  const birchTrunkGeo = mergeTexturedGeometries([bStem, bb1]);

  const birchPlanes: THREE.BufferGeometry[] = [];
  for (const [w, h, x, y, z, ry, rx] of [
    [4.4, 5.8, 0, 6.4, 0, 0.2, 0.12],
    [4.4, 5.8, 0.1, 6.5, -0.08, Math.PI / 3 + 0.2, -0.12],
    [4.2, 5.5, -0.1, 6.2, 0.1, (Math.PI * 2) / 3 + 0.1, 0.1],
    [3.8, 3.8, 0.2, 7.6, 0.1, 1.1, 0.55],
  ] as const) {
    const p = new THREE.PlaneGeometry(w, h);
    p.rotateX(rx);
    p.rotateY(ry);
    p.translate(x, y, z);
    const nAttr = p.attributes.normal;
    for (let i = 0; i < nAttr.count; i++) {
      const nx = p.attributes.position.getX(i);
      const ny = p.attributes.position.getY(i) - 5.6;
      const nz = p.attributes.position.getZ(i);
      const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
      nAttr.setXYZ(i, nx * inv, Math.max(0.3, ny * inv), nz * inv);
    }
    birchPlanes.push(p);
  }
  const birchCanopyGeo = mergeTexturedGeometries(birchPlanes);
  {
    const pAttr = birchCanopyGeo.attributes.position;
    const cols = new Float32Array(pAttr.count * 3);
    for (let i = 0; i < pAttr.count; i++) {
      const h = Math.max(0, Math.min(1, (pAttr.getY(i) - 3.6) / 5.8));
      const ao = 0.62 + h * 0.50;
      cols[i * 3] = ao * 1.02;
      cols[i * 3 + 1] = ao * 1.04;
      cols[i * 3 + 2] = ao * 0.92;
    }
    birchCanopyGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  }

  const barkMat = new THREE.MeshLambertMaterial({ map: createBarkTexture() });
  const birchBarkMat = new THREE.MeshLambertMaterial({ map: createBirchBarkTexture() });
  const oakMap = createOakLeafClusterTexture();
  const oakLeafMat = new THREE.MeshLambertMaterial({
    map: oakMap,
    vertexColors: true,
    alphaTest: 0.42,
    side: THREE.DoubleSide,
  });
  applyFoliageWindShader(oakLeafMat, 0.16, 'oak-wind-v1');
  const pineLeafMat = new THREE.MeshLambertMaterial({
    map: createPineBoughTexture(),
    vertexColors: true,
    alphaTest: 0.38,
    side: THREE.DoubleSide,
  });
  applyFoliageWindShader(pineLeafMat, 0.12, 'pine-wind-v1');
  const treeShadowMat = new THREE.MeshBasicMaterial({
    map: createTreeShadowTexture(),
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  cachedFoliage = {
    woodlandEdgeMap: createWoodlandEdgeTexture(oakMap.image),
    oakTrunkGeo,
    oakCanopyGeo,
    birchTrunkGeo,
    birchCanopyGeo,
    pineTrunkGeo,
    pineCanopyGeo,
    shrubCanopyGeo,
    treeShadowGeo,
    barkMat,
    birchBarkMat,
    oakLeafMat,
    pineLeafMat,
    treeShadowMat,
  };
  return cachedFoliage;
}

/**
 * Procedural Dutch Brabant brick + window facade material (1 tile = 3.2 m wide x 3.0 m floor height)
 * and clay/slate roof-tile material so BGT buildings read as real houses instead of flat colored boxes.
 */
export function createDutchBuildingMaterials(): {
  wallMat: THREE.MeshStandardMaterial;
  roofMat: THREE.MeshStandardMaterial;
} {
  const size = 256;
  const rand = mulberry32(5521);

  // 1. Neutral-warm brick + dark glazed window with white Dutch kozijn (frame)
  // Kept light enough so per-building vertexColors still vary red/brown/cream brick naturally
  const wc = document.createElement('canvas');
  wc.width = size;
  wc.height = size;
  const wctx = wc.getContext('2d')!;
  wctx.fillStyle = '#c8c4be'; // mortar
  wctx.fillRect(0, 0, size, size);

  const rows = 32;
  const cols = 12;
  const bh = size / rows;
  const bw = size / cols;
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * (bw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const v = 185 + Math.floor(rand() * 48);
      wctx.fillStyle = `rgb(${v},${Math.floor(v * 0.96)},${Math.floor(v * 0.92)})`;
      wctx.fillRect(c * bw + off + 1, r * bh + 1, bw - 2, bh - 1.5);
    }
  }

  // Unequal window bays with a recessed lintel and sill.
  for (const wx of [34, 162]) {
    const wy = 56;
    const ww = wx === 34 ? 86 : 56;
    const wh = 104;
    // White wooden window frame (kozijn) + sill
    wctx.fillStyle = '#666260';
    wctx.fillRect(wx - 9, wy - 10, ww + 18, wh + 19);
    wctx.fillStyle = '#eceef0';
    wctx.fillRect(wx - 6, wy - 6, ww + 12, wh + 12);
    wctx.fillStyle = '#d0d5dd';
    wctx.fillRect(wx - 9, wy + wh + 4, ww + 18, 7);
    // Dark reflective window glass with subtle sky reflection gradient
    const g = wctx.createLinearGradient(wx, wy, wx, wy + wh);
    g.addColorStop(0, '#8babc2');
    g.addColorStop(0.55, '#48595a');
    g.addColorStop(1, '#18222e');
    wctx.fillStyle = g;
    wctx.fillRect(wx, wy, ww, wh);
    // Mullion crossbar
    wctx.fillStyle = '#e5e7eb';
    wctx.fillRect(wx + ww * 0.5 - 2, wy, 4, wh);
    wctx.fillRect(wx, wy + wh * 0.38, ww, 4);
  }

  // Two atlas rows: windows and a ground-floor entrance. Store trim in the alpha
  // channel so painted frames and glass don't inherit the brick tint.
  const atlas = document.createElement('canvas');
  atlas.width = size;
  atlas.height = size * 2;
  const facade = atlas.getContext('2d')!;
  facade.drawImage(wc, 0, 0);
  facade.drawImage(wc, 0, size);
  facade.fillStyle = '#f1eee0';
  facade.fillRect(148, 50, 84, 206);
  facade.fillStyle = '#253e3d';
  facade.fillRect(155, 57, 70, 199);
  facade.fillStyle = '#96a9af';
  facade.fillRect(162, 64, 56, 28);
  for (const x of [163, 191]) {
    facade.fillStyle = '#192f32';
    facade.fillRect(x, 103, 25, 124);
    facade.fillStyle = '#344e49';
    facade.fillRect(x + 2, 105, 21, 120);
  }
  facade.fillStyle = '#c0aa71';
  facade.fillRect(162, 155, 13, 4);
  facade.fillRect(175, 189, 30, 5);
  facade.globalCompositeOperation = 'destination-out';
  facade.fillStyle = 'rgba(0,0,0,0.875)';
  for (const y of [0, size]) facade.fillRect(26, y + 48, 102, 124);
  facade.fillRect(148, 50, 84, 206);
  facade.fillRect(154, size + 48, 72, 124);
  const wallTex = new THREE.CanvasTexture(atlas);
  wallTex.wrapS = THREE.RepeatWrapping;
  wallTex.wrapT = THREE.RepeatWrapping;
  wallTex.colorSpace = THREE.SRGBColorSpace;
  wallTex.anisotropy = 4;

  // 2. Dutch clay/concrete roof tiles (dakpannen)
  const rc = document.createElement('canvas');
  rc.width = 128;
  rc.height = 128;
  const rctx = rc.getContext('2d')!;
  rctx.fillStyle = '#c4c4c4';
  rctx.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y += 16) {
    for (let x = 0; x < 128; x += 12) {
      const v = 180 + Math.floor(rand() * 48);
      rctx.fillStyle = `rgb(${v},${v},${v})`;
      rctx.fillRect(x + 1, y + 1, 10, 14);
      rctx.fillStyle = 'rgba(0,0,0,0.22)';
      rctx.fillRect(x, y + 13, 12, 3);
    }
  }
  const roofTex = new THREE.CanvasTexture(rc);
  roofTex.wrapS = THREE.RepeatWrapping;
  roofTex.wrapT = THREE.RepeatWrapping;
  roofTex.colorSpace = THREE.SRGBColorSpace;
  roofTex.anisotropy = 4;

  const wallMat = new THREE.MeshStandardMaterial({
    map: wallTex, vertexColors: true, roughness: 0.88, metalness: 0.04, side: THREE.DoubleSide,
  });
  wallMat.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>',
      'diffuseColor.rgb *= mix(vec3(0.87), vColor.rgb, diffuseColor.a); diffuseColor.a = 1.0;');
  };
  return {
    wallMat,
    roofMat: new THREE.MeshStandardMaterial({
      map: roofTex,
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.05,
      side: THREE.DoubleSide,
    }),
  };
}

/** Procedural circular blue Dutch G11 compulsory fietspad sign texture. */
function createG11SignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);
  // Blue disc + crisp white rim
  ctx.fillStyle = '#1d4ed8';
  ctx.beginPath();
  ctx.arc(64, 64, 60, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 6;
  ctx.stroke();

  // Simple white Dutch bicycle pictogram
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(42, 78, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(86, 78, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(42, 78);
  ctx.lineTo(60, 54);
  ctx.lineTo(80, 54);
  ctx.lineTo(86, 78);
  ctx.moveTo(60, 54);
  ctx.lineTo(64, 78);
  ctx.lineTo(42, 78);
  ctx.moveTo(54, 48);
  ctx.lineTo(65, 48);
  ctx.moveTo(78, 46);
  ctx.lineTo(88, 46);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** A repeating stand of maize with arching leaves and sparse tassels. */
export function createMaizeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 192;
  const ctx = canvas.getContext('2d')!;
  const rand = mulberry32(4517);
  for (let i = 0; i < 52; i++) {
    const x = rand() * 512;
    const tip = 12 + rand() * 35;
    ctx.strokeStyle = i < 26 ? '#536c2f' : '#94a348';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 192);
    ctx.lineTo(x, tip);
    ctx.stroke();
    if (rand() < 0.42) {
      ctx.strokeStyle = '#c8b976';
      ctx.beginPath();
      ctx.moveTo(x, tip);
      ctx.lineTo(x + 3, tip - 11);
      ctx.stroke();
    }
    for (let j = 0; j < 10; j++) {
      const y = 188 - (188 - tip) * j / 11;
      const dx = (j % 2 ? 1 : -1) * (17 + rand() * 28);
      const lift = 24 + rand() * 38;
      ctx.fillStyle = i < 26 ? '#384c21' : j < 4 ? '#4a6125' : rand() < 0.5 ? '#829d39' : '#a1af51';
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + dx / 2, y - lift, x + dx, y - lift * 0.4);
      ctx.quadraticCurveTo(x + dx / 2, y - lift + 16, x, y);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural alpha-cutout grass / reed tuft texture for road verges and canal banks. */
export function createGrassTuftTexture(withWildflowers = false): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = withWildflowers ? 512 : 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);
  const rand = mulberry32(withWildflowers ? 6637 : 6619);

  const count = withWildflowers ? 740 : 78;
  for (let i = 0; i < count; i++) {
    const bx = withWildflowers ? 8 + rand() * 496 : 26 + rand() * 76;
    const h = withWildflowers
      ? (24 + rand() * 68) * (0.85 + 0.22 * Math.sin(bx * 0.06) + 0.16 * Math.sin(bx * 0.17)) *
        Math.min(1, bx / 70, (512 - bx) / 70)
      : (42 + rand() * 76) * (1 - Math.abs(bx - 64) / 100);
    const lean = withWildflowers ? (rand() - 0.38) * 46 : (bx - 64) * 0.5 + (rand() - 0.5) * 24;
    const g = 135 + Math.floor(rand() * 75);
    const r = Math.floor(g * (0.68 + rand() * 0.18));
    const b = Math.floor(g * 0.45);
    const blade = ctx.createLinearGradient(0, 128, 0, 126 - h);
    blade.addColorStop(0, '#46512b');
    blade.addColorStop(1, `rgb(${r},${g},${b})`);
    ctx.fillStyle = blade;
    const width = withWildflowers ? 0.7 + rand() * 1.6 : 2 + rand() * 2;
    ctx.beginPath();
    ctx.moveTo(bx - width, 128);
    ctx.quadraticCurveTo(bx + lean * 0.15 - width, 126 - h * 0.72, bx + lean, 126 - h);
    ctx.quadraticCurveTo(bx + lean * 0.15 + width, 126 - h * 0.72, bx + width, 128);
    ctx.fill();

    // Subtle golden-yellow Brabant roadside wildflowers (matching Oostelbeersedijk summer verges)
    if (withWildflowers && i % 139 === 0) {
      const tx = bx + lean;
      const ty = 126 - h;
      ctx.fillStyle = rand() > 0.3 ? '#eab308' : '#fef08a';
      ctx.beginPath();
      ctx.arc(tx, ty, 1.3 + rand(), 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Instanced Dutch roadside micro-props matched to the Panoramax street-level references:
 * - Low wooden park bollards around Philips de Jongh Wandelpark & Collection Square
 * - Blue round Dutch G11 fietspad signs at cycleway entries & square approaches
 * - Instanced grass & canal-reed tufts softening the road-to-terrain & bank seams
 */
export function buildMicroProps(
  route: Route,
  collectionS: number,
  warmupEndS: number,
  endS: number,
  heightField: RouteHeightField,
  water: WaterIndex,
): THREE.Group {
  const group = new THREE.Group();
  const sample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };
  const world = { x: 0, y: 0, z: 0 };
  const dummy = new THREE.Object3D();
  const rand = mulberry32(31415);

  // Timber bollards around the paved square, leaving the paths and staging corridor clear.
  const bollards: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  for (const [s, lateral] of [[119, 9.7], [119, 11.5], [119, 13.3], [119, -5], [119, -7],
    [94, -4], [94, -6], [94, 4], [94, 6], [94, 8], [94, 10]]) {
    sampleRoute(route, s, sample);
    routeToWorld(sample, lateral, world);
    bollards.push({ x: world.x, y: sample.ground - 0.16, z: world.z, yaw: -sample.heading });
  }
  if (bollards.length > 0) {
    const postGeo = new THREE.BoxGeometry(0.15, 0.72, 0.15);
    const postMat = new THREE.MeshLambertMaterial({ color: 0x958573 });
    const inst = new THREE.InstancedMesh(postGeo, postMat, bollards.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    for (let i = 0; i < bollards.length; i++) {
      const b = bollards[i];
      dummy.position.set(b.x, b.y + 0.34, b.z);
      dummy.rotation.set(0, b.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMinZ = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    let bMaxZ = -Infinity;
    for (const b of bollards) {
      if (b.x < bMinX) bMinX = b.x;
      if (b.y < bMinY) bMinY = b.y;
      if (b.z < bMinZ) bMinZ = b.z;
      if (b.x > bMaxX) bMaxX = b.x;
      if (b.y > bMaxY) bMaxY = b.y;
      if (b.z > bMaxZ) bMaxZ = b.z;
    }
    const bcx = (bMinX + bMaxX) * 0.5;
    const bcy = (bMinY + bMaxY) * 0.5;
    const bcz = (bMinZ + bMaxZ) * 0.5;
    inst.boundingSphere = new THREE.Sphere(new THREE.Vector3(bcx, bcy, bcz), Math.hypot(bMaxX - bcx, bMaxY - bcy, bMaxZ - bcz) + 3);
    inst.frustumCulled = true;
    group.add(inst);
  }

  // Park entrance boards, on the grass strip between cycleway and footpath.
  const board = document.createElement('canvas');
  board.width = 256;
  board.height = 192;
  const ctx = board.getContext('2d')!;
  ctx.fillStyle = '#eeeae0';
  ctx.fillRect(0, 0, 256, 192);
  ctx.fillStyle = '#245898';
  ctx.fillRect(4, 4, 120, 118);
  ctx.fillStyle = '#b23c30';
  ctx.fillRect(12, 76, 104, 38);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 4;
  for (const x of [36, 92]) {
    ctx.beginPath();
    ctx.arc(x, 50, 17, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(36, 50);
  ctx.lineTo(50, 27);
  ctx.lineTo(64, 50);
  ctx.lineTo(36, 50);
  ctx.moveTo(64, 50);
  ctx.lineTo(80, 27);
  ctx.lineTo(50, 27);
  ctx.moveTo(92, 50);
  ctx.lineTo(76, 16);
  ctx.lineTo(87, 16);
  ctx.stroke();
  ctx.font = 'bold 18px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('FIETSSTRAAT', 64, 103);
  ctx.strokeStyle = '#bb3226';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.arc(192, 90, 49, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#212832';
  ctx.font = 'bold 53px sans-serif';
  ctx.fillText('30', 192, 109);
  ctx.font = 'bold 17px sans-serif';
  ctx.fillText('auto te gast', 64, 154);
  ctx.fillText('ZONE', 192, 26);
  const map = new THREE.CanvasTexture(board);
  map.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshLambertMaterial({ map, side: THREE.DoubleSide });
  const poleMaterial = new THREE.MeshLambertMaterial({ color: 0x858b89 });
  for (let i = 0; i < 2; i++) {
    sampleRoute(route, collectionS + 23 + i * 4, sample);
    routeToWorld(sample, 3.44 + i * 0.62, world);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.04, 2.55, 6), poleMaterial);
    pole.position.set(world.x, sample.ground + 1.08, world.z);
    const face = new THREE.PlaneGeometry(0.5, 0.75);
    const uv = face.attributes.uv;
    for (let j = 0; j < uv.count; j++) uv.setX(j, (uv.getX(j) + i) / 2);
    const sign = new THREE.Mesh(face, material);
    sign.rotation.y = -sample.heading;
    sign.position.set(world.x - 0.06 * Math.sin(sample.heading), sample.ground + 2.14,
      world.z + 0.06 * Math.cos(sample.heading));
    group.add(pole, sign);
  }

  const signPositions: Array<{ s: number; side: -1 | 1 }> = [];
  for (let i = 1; i < ROAD_PROFILE.segments.length; i++) {
    const prev = ROAD_PROFILE.segments[i - 1];
    const cur = ROAD_PROFILE.segments[i];
    if (cur.surface === 'fietspad' && prev.surface !== 'fietspad' && cur.s0 <= endS) {
      signPositions.push({ s: cur.s0 + 3, side: 1 });
    }
  }
  if (signPositions.length > 0) {
    const poleGeo = new THREE.CylinderGeometry(0.032, 0.038, 2.35, 6);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.45, metalness: 0.65 });
    const discGeo = new THREE.CircleGeometry(0.28, 16);
    const discMat = new THREE.MeshLambertMaterial({
      map: createG11SignTexture(),
      alphaTest: 0.5,
      side: THREE.DoubleSide,
    });
    const poleInst = new THREE.InstancedMesh(poleGeo, poleMat, signPositions.length);
    const discInst = new THREE.InstancedMesh(discGeo, discMat, signPositions.length);
    poleInst.castShadow = true;

    for (let i = 0; i < signPositions.length; i++) {
      const sp = signPositions[i];
      sampleRoute(route, sp.s, sample);
      const hw = smoothRoadHalfWidthAt(ROAD_PROFILE, sp.s);
      const lat = sp.side * (hw + 0.85);
      routeToWorld(sample, lat, world);
      const y = isOnDeck(ROUTE_STRUCTURES, sp.s, 0)
        ? sample.ele
        : vergeHeight(sample.ele, sample.ground, lat);

      dummy.position.set(world.x, y + 1.175, world.z);
      dummy.rotation.set(0, -sample.heading, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poleInst.setMatrixAt(i, dummy.matrix);

      // Mount G11 disc cleanly in front of the pole (+Z in rider frame = toward approaching cyclists)
      const frontOffset = 0.055;
      dummy.position.set(
        world.x - Math.sin(sample.heading) * frontOffset,
        y + 2.2,
        world.z + Math.cos(sample.heading) * frontOffset,
      );
      dummy.rotation.set(0, -sample.heading, 0);
      dummy.updateMatrix();
      discInst.setMatrixAt(i, dummy.matrix);
    }
    poleInst.instanceMatrix.needsUpdate = true;
    discInst.instanceMatrix.needsUpdate = true;
    poleInst.frustumCulled = false;
    discInst.frustumCulled = false;
    group.add(poleInst, discInst);
  }

  // 3. Instanced verge grass & canal-reed tufts along the warmup section (hides sharp road/bank seams)
  const tufts: Array<{ x: number; y: number; z: number; scale: number; yaw: number; reed: boolean }> = [];
  for (let s = Math.max(0, collectionS - 80); s <= Math.min(endS, warmupEndS); s += s >= 120 && s < 190 ? 0.55 : 6.5) {
    if (isOnDeck(ROUTE_STRUCTURES, s, 3)) continue;
    if (Math.abs(s - collectionS - 6) < 14) continue;
    if (s >= 2295 && s <= 2352) continue;
    sampleRoute(route, s, sample);
    if (Math.abs(sample.ele - sample.ground) > 0.2) continue;
    const hw = smoothRoadHalfWidthAt(ROAD_PROFILE, s);
    for (const side of [-1, 1]) {
      const lat = side * (hw + 0.35 + rand() * 2.2);
      routeToWorld(sample, lat, world);
      if (water.isWater(world.x, world.z, 0.4)) continue;
      const nearCanal = water.isWater(world.x, world.z, 6.5);
      const y = heightField.sideSurfaceAt(world.x, world.z, heightField.nearestIndex(world.x, world.z), sample.ground);
      tufts.push({
        x: world.x,
        y,
        z: world.z,
        scale: nearCanal ? 0.95 + rand() * 0.7 : 0.45 + rand() * 0.45,
        yaw: rand() * Math.PI,
        reed: nearCanal,
      });
    }
  }
  if (tufts.length > 0) {
    const p1 = new THREE.PlaneGeometry(0.95, 0.72);
    p1.translate(0, 0.32, 0);
    const p2 = new THREE.PlaneGeometry(0.95, 0.72);
    p2.rotateY(Math.PI / 2);
    p2.translate(0, 0.32, 0);
    const tuftGeo = mergeTexturedGeometries([p1, p2]);
    const tuftMat = new THREE.MeshLambertMaterial({
      map: createGrassTuftTexture(),
      alphaTest: 0.35,
      side: THREE.DoubleSide,
    });
    const inst = new THREE.InstancedMesh(tuftGeo, tuftMat, tufts.length);
    const col = new THREE.Color();
    for (let i = 0; i < tufts.length; i++) {
      const t = tufts[i];
      dummy.position.set(t.x, t.y - 0.03, t.z);
      dummy.rotation.set(0, t.yaw, 0);
      dummy.scale.set(t.scale, t.scale * (t.reed ? 1.35 : 0.9), t.scale);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
      if (t.reed) col.setHSL(0.2 + rand() * 0.05, 0.32, 0.45 + rand() * 0.12);
      else col.setHSL(0.26 + rand() * 0.05, 0.36, 0.42 + rand() * 0.14);
      inst.setColorAt(i, col);
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const t of tufts) {
      if (t.x < minX) minX = t.x;
      if (t.y < minY) minY = t.y;
      if (t.z < minZ) minZ = t.z;
      if (t.x > maxX) maxX = t.x;
      if (t.y > maxY) maxY = t.y;
      if (t.z > maxZ) maxZ = t.z;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    inst.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), Math.hypot(maxX - cx, maxY - cy, maxZ - cz) + 4);
    inst.frustumCulled = true;
    group.add(inst);
  }

  return group;
}

/**
 * Lightweight 1-draw-call distant Brabant treeline silhouette ring (oak/pine houtwallen) that
 * follows the camera so flat polder and airport horizons dissolve naturally into the evening haze.
 */
export function createHorizonTreeline(): {
  mesh: THREE.Mesh;
  update: (px: number, groundY: number, pz: number) => void;
} {
  const w = 1024;
  const h = 128;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, w, h);

  const rand = mulberry32(2027);
  // Subtle lower haze base band so treeline sits solidly on the terrain horizon
  ctx.fillStyle = '#4c6348';
  ctx.fillRect(0, h - 20, w, 20);

  // Overlapping rolling tree-crown clusters across the 360-degree horizon
  for (let i = 0; i < 190; i++) {
    const cx = rand() * w;
    const crownH = 14 + rand() * 52;
    const crownW = 14 + rand() * 34;
    const shade = Math.floor(rand() * 24);
    ctx.fillStyle = `rgb(${68 + shade}, ${92 + shade}, ${66 + Math.floor(shade * 0.8)})`;
    // Wrap seamlessly at x=0 / x=w
    for (const ox of [0, -w, w]) {
      ctx.beginPath();
      ctx.ellipse(cx + ox, h - 14 - crownH * 0.35, crownW, crownH * 0.65, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;

  const radius = 580;
  const height = 44;
  const geo = new THREE.CylinderGeometry(radius, radius, height, 48, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    alphaTest: 0.35,
    side: THREE.BackSide,
    fog: true,
    depthWrite: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;

  return {
    mesh,
    update(px: number, groundY: number, pz: number) {
      mesh.position.set(px, groundY + height * 0.36, pz);
    },
  };
}

let cachedConcreteTex: THREE.CanvasTexture | null = null;

/** Shared procedural weathered concrete texture (formwork seams + subtle rain streaks) for bridges & viaducts. */
export function createWeatheredConcreteTexture(): THREE.CanvasTexture {
  if (cachedConcreteTex) return cachedConcreteTex;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#adb2b8';
  ctx.fillRect(0, 0, 256, 256);

  const rand = mulberry32(7331);
  // Subtle aggregate speckle
  for (let i = 0; i < 1800; i++) {
    const v = 148 + Math.floor(rand() * 44);
    ctx.fillStyle = `rgba(${v},${v},${v - 2},0.35)`;
    ctx.fillRect(rand() * 256, rand() * 256, 2 + rand() * 2, 2);
  }
  // Vertical formwork panel joints + soft rain weathering streaks
  ctx.strokeStyle = 'rgba(65, 70, 76, 0.28)';
  ctx.lineWidth = 2;
  for (let x = 0; x < 256; x += 64) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 256);
    ctx.stroke();
  }
  for (let i = 0; i < 28; i++) {
    const sx = rand() * 256;
    const len = 60 + rand() * 160;
    const grad = ctx.createLinearGradient(sx, 0, sx, len);
    grad.addColorStop(0, 'rgba(55, 60, 66, 0.18)');
    grad.addColorStop(1, 'rgba(55, 60, 66, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(sx, 0, 3 + rand() * 5, len);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  cachedConcreteTex = tex;
  return tex;
}

/** Procedural Dutch red-and-white roadside culvert marker (duikerbord) texture. */
export function createDuikerbordTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 32;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 64, 32);
  ctx.fillStyle = '#dc2626';
  for (let x = -16; x < 80; x += 24) {
    ctx.beginPath();
    ctx.moveTo(x, 32);
    ctx.lineTo(x + 12, 32);
    ctx.lineTo(x + 22, 0);
    ctx.lineTo(x + 10, 0);
    ctx.closePath();
    ctx.fill();
  }
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, 62, 30);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural Dutch yellow-diamond B1 priority road sign texture. */
export function createB1PrioritySignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 96;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 96, 96);
  ctx.save();
  ctx.translate(48, 48);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(-31, -31, 62, 62);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 3;
  ctx.strokeRect(-31, -31, 62, 62);
  ctx.fillStyle = '#facc15';
  ctx.fillRect(-20, -20, 40, 40);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.strokeRect(-20, -20, 40, 40);
  ctx.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Smooth tileable deep Brabant canal water albedo texture with subtle wave troughs and sky-tinted ripples. */
export function createWaterSurfaceTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#2d586e';
  ctx.fillRect(0, 0, size, size);

  const rand = mulberry32(5521);
  // Layered soft horizontal/diagonal wave bands and sky-blue ripple crests
  for (let i = 0; i < 160; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const w = 24 + rand() * 56;
    const h = 3 + rand() * 6;
    const light = rand() > 0.44;
    ctx.fillStyle = light ? 'rgba(116, 168, 198, 0.28)' : 'rgba(24, 52, 68, 0.28)';
    for (const ox of [0, -size, size]) {
      ctx.beginPath();
      ctx.ellipse(x + ox, y, w * 0.5, h * 0.5, (rand() - 0.5) * 0.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Smooth tileable ripple normal map for dark reflective Dutch canals and Beerze streams. */
export function createWaterNormalTexture(): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      const dx =
        Math.cos(u * 2 + v * 1) * 0.14 +
        Math.cos(u * 5 - v * 3) * 0.09 +
        Math.sin(u * 9 + v * 6) * 0.05 +
        Math.cos(u * 15 - v * 11) * 0.03;
      const dy =
        Math.sin(v * 3 - u * 1) * 0.14 +
        Math.cos(v * 6 + u * 4) * 0.09 +
        Math.sin(v * 11 - u * 7) * 0.05 +
        Math.sin(v * 17 + u * 9) * 0.03;
      const idx = (y * size + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round((dx * 0.5 + 0.5) * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round((dy * 0.5 + 0.5) * 255)));
      data[idx + 2] = 248;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/** Vertical red-and-white Dutch bridge-end hazard marker (schampblok / BB21) texture. */
export function createBridgeHazardTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 96;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 32, 96);
  ctx.fillStyle = '#dc2626';
  for (let y = -16; y < 112; y += 28) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(32, y + 14);
    ctx.lineTo(32, y + 28);
    ctx.lineTo(0, y + 14);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural green diamond wire-mesh texture for the Eindhoven Airport perimeter fence (Scherpenering). */
export function createAirportFenceTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(38, 72, 48, 0.85)';
  ctx.lineWidth = 2;
  for (let i = -size; i < size * 2; i += 16) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.moveTo(i + size, 0);
    ctx.lineTo(i, size);
    ctx.stroke();
  }
  ctx.fillStyle = '#1e3a28';
  ctx.fillRect(0, 0, size, 5);
  ctx.fillRect(0, size - 4, size, 4);
  ctx.fillRect(0, 0, 7, size);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.repeat.set(8, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Procedural dense trimmed Dutch garden/roadside hedge (beukenhaag / ligusterhaag) texture. */
export function createHedgeTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#2d4724';
  ctx.fillRect(0, 0, size, size);
  const rand = mulberry32(3197);
  for (let i = 0; i < 650; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const g = 78 + Math.floor(rand() * 78);
    const r = Math.floor(g * 0.72);
    const b = Math.floor(g * 0.45);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.beginPath();
    ctx.ellipse(x, y, 3 + rand() * 4, 2 + rand() * 3, rand() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(9, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Corrugated shed doors and brick plinth. */
export function createFarmShedTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#748069';
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = '#8e6249';
  ctx.fillRect(0, 91, 512, 37);
  for (let x = 0; x < 512; x += 6) {
    ctx.fillStyle = 'rgba(16,24,28,0.26)';
    ctx.fillRect(x, 0, 2, 91);
  }
  for (const x of [36, 350]) {
    ctx.fillStyle = '#ced1c2';
    ctx.fillRect(x, 39, 130, 89);
    ctx.fillStyle = '#374335';
    ctx.fillRect(x + 4, 43, 122, 85);
    ctx.fillStyle = '#1f2922';
    for (let y = 50; y < 128; y += 8) ctx.fillRect(x + 4, y, 122, 2);
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = '#172426';
      ctx.fillRect(x + 9 + i * 23, 64, 20, 10);
      ctx.fillStyle = '#758688';
      ctx.fillRect(x + 11 + i * 23, 65, 16, 5);
    }
  }
  ctx.fillStyle = 'rgba(12,20,24,0.48)';
  ctx.fillRect(0, 0, 512, 8);
  ctx.fillRect(0, 123, 512, 5);
  ctx.fillStyle = '#d3d0bd';
  ctx.fillRect(205, 87, 30, 41);
  ctx.fillStyle = '#354338';
  ctx.fillRect(207, 89, 26, 39);
  ctx.fillStyle = '#7e9497';
  ctx.fillRect(210, 92, 20, 11);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Procedural green-and-white Brabant fietsknooppunt (cycling network node) signpost texture. */
export function createKnooppuntSignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 96;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 96, 96);
  ctx.strokeStyle = '#15803d';
  ctx.lineWidth = 6;
  ctx.strokeRect(4, 4, 88, 88);
  // Green node circle + number "27" (for ONYVA 27!)
  ctx.fillStyle = '#15803d';
  ctx.beginPath();
  ctx.arc(48, 52, 28, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('27', 48, 54);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

