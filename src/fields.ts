import * as THREE from 'three';
import parcels from './data/onyva27-fields.json';
import yards from './data/onyva27-yards.json';
import { pointInRing } from './structures.ts';

const plots = [...yards.map(rings => ({ crop: 'yard', angle: 0, rings })), ...parcels.fields];
const fields = plots.map(({ crop, angle, rings }) => {
  const bounds = new THREE.Box2();
  const p = rings[0];
  for (let i = 0; i < p.length; i += 2) bounds.expandByPoint(new THREE.Vector2(p[i], p[i + 1]));
  return { crop, angle: angle * Math.PI / 180, rings, bounds };
});
const cells = new Map<number, typeof fields>();
const cell = (v: number) => Math.floor(v / 128);
for (const field of fields) {
  if (field.crop === 'yard') continue;
  const { min, max } = field.bounds;
  for (let i = cell(min.x); i <= cell(max.x); i++) {
    for (let j = cell(min.y); j <= cell(max.y); j++) {
      const key = i * 65536 + j;
      const list = cells.get(key);
      if (list) list.push(field);
      else cells.set(key, [field]);
    }
  }
}

export function fieldAt(x: number, z: number) {
  return cells.get(cell(x) * 65536 + cell(z))?.find(({ rings }) =>
    pointInRing(rings[0], x, z) && !rings.some((ring, i) => i > 0 && pointInRing(ring, x, z)));
}

/** Rasterize BGT yards first so overlapping BRP crops take priority. RG = row normal, B = land use. */
export function fieldMask(x0: number, z0: number, x1: number, z1: number) {
  const bounds = new THREE.Box2(new THREE.Vector2(x0, z0), new THREE.Vector2(x1, z1));
  const visible = fields.filter(f => f.bounds.intersectsBox(bounds));
  if (!visible.length) return null;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(128 / (x1 - x0), 128 / (z1 - z0));
  ctx.translate(-x0, -z0);
  for (const { crop, angle, rings } of visible) {
    const code = ['grass', 'maize', 'potato', 'grain', 'rows', 'yard'].indexOf(crop);
    if (code < 0) throw new Error(`Unknown BRP crop: ${crop}`);
    ctx.fillStyle = `rgb(${Math.round(128 - 127 * Math.sin(angle))},${Math.round(128 + 127 * Math.cos(angle))},${code * 50})`;
    ctx.beginPath();
    for (const ring of rings) {
      ctx.moveTo(ring[0], ring[1]);
      for (let i = 2; i < ring.length; i += 2) ctx.lineTo(ring[i], ring[i + 1]);
      ctx.closePath();
    }
    ctx.fill('evenodd');
  }
  const mask = new THREE.CanvasTexture(canvas);
  mask.generateMipmaps = false;
  mask.minFilter = mask.magFilter = THREE.NearestFilter;
  return mask;
}
