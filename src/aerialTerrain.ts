import * as THREE from 'three';
import type { Route } from './route.ts';
import type { WaterIndex } from './structureMeshes.ts';
import type { RouteHeightField } from './terrain.ts';

const WMTS_BASE = 'https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857';
const ZOOM = 17; // ~190 m x 190 m per tile in Eindhoven (~0.74 m/px)
const DEFAULT_GRID_RADIUS = 2; // 5x5 tiles = ~950 m x 950 m around rider (1 = 3x3 on mobile)
const TILE_SEGMENTS = 14;
const MAX_CACHED_TILES = 64;

function lonLatToTile(lon: number, lat: number, z: number): { tx: number; ty: number } {
  const n = 2 ** z;
  const tx = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const ty = Math.floor(((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n);
  return { tx, ty };
}

function tileBoundsLonLat(tx: number, ty: number, z: number): {
  lonW: number;
  lonE: number;
  latN: number;
  latS: number;
} {
  const n = 2 ** z;
  const lonW = (tx / n) * 360 - 180;
  const lonE = ((tx + 1) / n) * 360 - 180;
  const latN = (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  const latS = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + 1)) / n))) * 180) / Math.PI;
  return { lonW, lonE, latN, latS };
}

interface CachedTile {
  key: string;
  mesh: THREE.Mesh;
  material: THREE.MeshLambertMaterial;
  texture: THREE.Texture | null;
  lastUsed: number;
}

let cachedMicroDetailTex: THREE.CanvasTexture | null = null;

/** Shared tileable grass/soil/gravel grain overlay that sharpens zoom-17 aerial orthophotos up close. */
function getTerrainMicroDetailTexture(): THREE.CanvasTexture {
  if (cachedMicroDetailTex) return cachedMicroDetailTex;
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, size, size);
  let seed = 4219;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 6500; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const v = Math.floor(88 + rand() * 80);
    ctx.fillStyle = `rgba(${v},${v},${v},0.42)`;
    ctx.fillRect(x, y, 1 + rand() * 2.5, 1 + rand() * 3.5);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  cachedMicroDetailTex = tex;
  return tex;
}

/**
 * Streams real PDOK Luchtfoto Actueel_orthoHR (8–25 cm) WMTS aerial tiles around the rider,
 * projected into the route's local metre frame and draped onto the RouteHeightField + carved canals.
 */
export class AerialTerrainLayer {
  readonly group = new THREE.Group();
  private readonly route: Route;
  private readonly heightField: RouteHeightField;
  private readonly water: WaterIndex;
  private readonly loader: THREE.TextureLoader;
  private readonly maxAniso: number;
  private readonly gridRadius: number;
  private readonly cache = new Map<string, CachedTile>();
  private lastCenterKey = '';
  private tick = 0;

  constructor(
    route: Route,
    heightField: RouteHeightField,
    water: WaterIndex,
    maxAnisotropy: number,
    gridRadius = DEFAULT_GRID_RADIUS,
  ) {
    this.route = route;
    this.heightField = heightField;
    this.water = water;
    this.maxAniso = Math.min(8, Math.max(2, maxAnisotropy));
    this.gridRadius = Math.max(1, gridRadius);
    this.loader = new THREE.TextureLoader();
    this.loader.setCrossOrigin('anonymous');
  }

  update(px: number, pz: number, fallbackEle: number): void {
    const lon = this.route.lon0 + px / this.route.kx;
    const lat = this.route.lat0 - pz / this.route.kz;
    const { tx, ty } = lonLatToTile(lon, lat, ZOOM);
    const centerKey = `${tx}/${ty}`;
    if (centerKey === this.lastCenterKey) return;
    this.lastCenterKey = centerKey;
    this.tick++;

    const needed = new Set<string>();
    for (let dx = -this.gridRadius; dx <= this.gridRadius; dx++) {
      for (let dy = -this.gridRadius; dy <= this.gridRadius; dy++) {
        const cx = tx + dx;
        const cy = ty + dy;
        const key = `${ZOOM}/${cx}/${cy}`;
        needed.add(key);
        let entry = this.cache.get(key);
        if (!entry) {
          entry = this.createTile(key, cx, cy, fallbackEle);
          this.cache.set(key, entry);
          this.group.add(entry.mesh);
        }
        entry.lastUsed = this.tick;
        entry.mesh.visible = entry.texture !== null;
      }
    }

    // Hide out-of-range tiles and evict LRU tiles beyond cache limit
    for (const [key, entry] of this.cache.entries()) {
      if (!needed.has(key)) entry.mesh.visible = false;
    }
    if (this.cache.size > MAX_CACHED_TILES) {
      const sorted = [...this.cache.values()].sort((a, b) => a.lastUsed - b.lastUsed);
      const drop = sorted.length - MAX_CACHED_TILES;
      for (let i = 0; i < drop; i++) {
        const old = sorted[i];
        if (needed.has(old.key)) continue;
        this.group.remove(old.mesh);
        old.mesh.geometry.dispose();
        old.material.dispose();
        old.texture?.dispose();
        this.cache.delete(old.key);
      }
    }
  }

  private createTile(key: string, tx: number, ty: number, fallbackEle: number): CachedTile {
    const { lonW, lonE, latN, latS } = tileBoundsLonLat(tx, ty, ZOOM);
    const x0 = (lonW - this.route.lon0) * this.route.kx;
    const x1 = (lonE - this.route.lon0) * this.route.kx;
    const z0 = -(latN - this.route.lat0) * this.route.kz; // north (smaller z)
    const z1 = -(latS - this.route.lat0) * this.route.kz; // south (larger z)

    const verts = TILE_SEGMENTS + 1;
    const positions = new Float32Array(verts * verts * 3);
    const uvs = new Float32Array(verts * verts * 2);
    const indices: number[] = [];

    for (let iz = 0; iz < verts; iz++) {
      const vFrac = iz / TILE_SEGMENTS;
      const z = z0 + (z1 - z0) * vFrac;
      for (let ix = 0; ix < verts; ix++) {
        const uFrac = ix / TILE_SEGMENTS;
        const x = x0 + (x1 - x0) * uFrac;
        const ni = this.heightField.nearestIndex(x, z);
        const carved = this.water.carvedHeightAt(x, z);
        // Sit 4 cm above base TerrainTile so ortho imagery renders cleanly over it,
        // while staying well below the road ribbon, verges and BGT polygons.
        const ele = (carved ?? this.heightField.terrainAt(x, z, ni, fallbackEle)) + 0.04;
        const idx = iz * verts + ix;
        positions[idx * 3] = x;
        positions[idx * 3 + 1] = ele;
        positions[idx * 3 + 2] = z;
        uvs[idx * 2] = uFrac;
        uvs[idx * 2 + 1] = 1 - vFrac;
      }
    }
    for (let iz = 0; iz < TILE_SEGMENTS; iz++) {
      for (let ix = 0; ix < TILE_SEGMENTS; ix++) {
        const a = iz * verts + ix;
        const b = a + 1;
        const c = a + verts;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const detailTex = getTerrainMicroDetailTexture();
    const material = new THREE.MeshLambertMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    // Inject close-range high-frequency terrain micro-detail so zoom-17 orthophoto reads crisp near the road
    material.customProgramCacheKey = () => 'aerial-micro-detail-v1';
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uDetailMap = { value: detailTex };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vAerialWorldPos;')
        .replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nvAerialWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uDetailMap;\nvarying vec3 vAerialWorldPos;')
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
          float dCam = length(cameraPosition - vAerialWorldPos);
          float detailFade = smoothstep(95.0, 12.0, dCam);
          if (detailFade > 0.01) {
            float d1 = texture2D(uDetailMap, vAerialWorldPos.xz * 0.19).r;
            float d2 = texture2D(uDetailMap, vAerialWorldPos.xz * 0.78).r;
            float grain = (d1 * 0.55 + d2 * 0.45 - 0.5) * 0.34 * detailFade;
            diffuseColor.rgb *= (1.0 + grain);
          }`,
        );
    };
    const mesh = new THREE.Mesh(geo, material);
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;

    const entry: CachedTile = { key, mesh, material, texture: null, lastUsed: this.tick };

    const url = `${WMTS_BASE}/${ZOOM}/${tx}/${ty}.jpeg`;
    this.loader.load(
      url,
      (tex) => {
        // Guard against evicted tile
        if (!this.cache.has(key)) {
          tex.dispose();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = this.maxAniso;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        entry.texture = tex;
        material.map = tex;
        material.needsUpdate = true;
        mesh.visible = true;
      },
      undefined,
      () => {
        // Offline / blocked network: keep hidden so base TerrainTile shows seamlessly
      },
    );

    return entry;
  }
}
