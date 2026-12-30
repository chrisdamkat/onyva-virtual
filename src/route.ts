export interface GpxPoint {
  lat: number;
  lon: number;
  ele: number;
}

/** Route resampled at a fixed step, projected to local metres (x east, z = -north). */
export interface Route {
  /** Distance covered by the samples, metres. */
  length: number;
  step: number;
  lat0: number;
  lon0: number;
  kx: number;
  kz: number;
  x: Float32Array;
  z: Float32Array;
  /** Road surface height in metres above sea level (includes bridge/viaduct profiles). */
  ele: Float32Array;
  /** Surrounding ground level (no bridge decks or underpass dips) for terrain, water and side roads. */
  groundEle: Float32Array;
  /** Compass bearing of travel, radians (0 = north, clockwise). */
  heading: Float32Array;
  /** Rise over run, smoothed over about 100 m. */
  grade: Float32Array;
  /** Turn radius in metres; very large on straights. */
  radius: Float32Array;
}

export interface RouteSample {
  x: number;
  z: number;
  /** Road surface height. */
  ele: number;
  /** Surrounding ground height (differs from `ele` on bridge ramps and in underpasses). */
  ground: number;
  heading: number;
  grade: number;
  radius: number;
}

export interface RouteWaypoints {
  collectionS: number;
  startS: number;
  finishS: number;
}

export const EVENT_COORDS = {
  collection: { lat: 51.453978, lon: 5.445801 },
  start: { lat: 51.4776217, lon: 5.375258 },
  finish: { lat: 51.436477, lon: 5.361597 },
} as const;

/** Exact Zwaanstraat -> 4-way park square (Oirschotsedijk x Bezuidenhoutseweg x Elburglaan) approach to GPX[0]. */
const COLLECTION_SQUARE_APPROACH: readonly GpxPoint[] = [
  { lat: 51.453428, lon: 5.446970, ele: 21.7 },
  { lat: 51.453567, lon: 5.446682, ele: 21.7 },
  { lat: 51.453754, lon: 5.446328, ele: 21.7 },
  { lat: 51.453910, lon: 5.445974, ele: 21.7 },
  { lat: 51.453978, lon: 5.445801, ele: 21.7 }, // 4-way square intersection
  { lat: 51.454078, lon: 5.445609, ele: 21.7 },
  { lat: 51.454132, lon: 5.445458, ele: 21.7 },
];

/**
 * Prepend the Zwaanstraat -> park square approach before ONYVA27.gpx[0] so Group 1 stages right on
 * the square intersection while keeping the local (x, z) origin anchored to ONYVA27.gpx[0].
 */
export function prependCollectionSquare(rawPoints: GpxPoint[]): {
  points: GpxPoint[];
  offsetM: number;
  origin: GpxPoint;
} {
  const origin = rawPoints[0];
  const approach = COLLECTION_SQUARE_APPROACH.map((p) => ({ ...p, ele: origin.ele }));
  const points = [...approach, ...rawPoints];
  let offsetM = 0;
  for (let i = 1; i <= approach.length; i++) {
    offsetM += haversine(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon);
  }
  return { points, offsetM, origin };
}

export const SAMPLE_STEP_M = 5;
const EARTH_RADIUS_M = 6371000;
const DEG = Math.PI / 180;
const ELE_SMOOTH_HALF = 10;
const POS_SMOOTH_HALF = 1;
const GRADE_HALF = 10;
const CURVE_HALF = 4;
const MAX_RADIUS_M = 10000;
const MAX_GRADE = 0.2;

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function parseGpx(xml: string): GpxPoint[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const nodes = doc.getElementsByTagName('trkpt');
  const points: GpxPoint[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const ele = node.getElementsByTagName('ele')[0];
    points.push({
      lat: Number(node.getAttribute('lat')),
      lon: Number(node.getAttribute('lon')),
      ele: ele ? Number(ele.textContent) : 0,
    });
  }
  return points;
}

export function movingAverage(values: Float64Array, half: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - half);
    const b = Math.min(n - 1, j + half);
    let sum = 0;
    for (let i = a; i <= b; i++) sum += values[i];
    out[j] = sum / (b - a + 1);
  }
  return out;
}

export function buildRoute(points: GpxPoint[], step = SAMPLE_STEP_M, origin?: GpxPoint): Route {
  if (points.length < 2) throw new Error('A route needs at least two points');

  const cum = new Float64Array(points.length);
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1];
    const q = points[i];
    cum[i] = cum[i - 1] + haversine(p.lat, p.lon, q.lat, q.lon);
  }
  const total = cum[cum.length - 1];
  const n = Math.floor(total / step) + 1;

  const lat0 = (origin ?? points[0]).lat;
  const lon0 = (origin ?? points[0]).lon;
  const kx = DEG * EARTH_RADIUS_M * Math.cos(lat0 * DEG);
  const kz = DEG * EARTH_RADIUS_M;

  const x = new Float64Array(n);
  const z = new Float64Array(n);
  const eleRaw = new Float64Array(n);
  let i = 0;
  for (let j = 0; j < n; j++) {
    const s = Math.min(j * step, total);
    while (i < points.length - 2 && cum[i + 1] < s) i++;
    const seg = cum[i + 1] - cum[i];
    const t = seg > 0 ? Math.min(1, Math.max(0, (s - cum[i]) / seg)) : 0;
    const p = points[i];
    const q = points[i + 1];
    const lat = p.lat + (q.lat - p.lat) * t;
    const lon = p.lon + (q.lon - p.lon) * t;
    x[j] = (lon - lon0) * kx;
    z[j] = -(lat - lat0) * kz;
    eleRaw[j] = p.ele + (q.ele - p.ele) * t;
  }

  // Very light single-pass smoothing to keep planned-route straights crisp while softening vertex corners
  const xSmooth = movingAverage(x, POS_SMOOTH_HALF);
  const zSmooth = movingAverage(z, POS_SMOOTH_HALF);

  const heading = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - CURVE_HALF);
    const b = Math.min(n - 1, j + CURVE_HALF);
    heading[j] = Math.atan2(xSmooth[b] - xSmooth[a], -(zSmooth[b] - zSmooth[a]));
  }

  const radius = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - CURVE_HALF);
    const b = Math.min(n - 1, j + CURVE_HALF);
    let d = heading[b] - heading[a];
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const arc = (b - a) * step;
    radius[j] = Math.abs(d) < 1e-6 ? MAX_RADIUS_M : Math.min(MAX_RADIUS_M, arc / Math.abs(d));
  }

  const eleSmooth = movingAverage(eleRaw, ELE_SMOOTH_HALF);
  const grade = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - GRADE_HALF);
    const b = Math.min(n - 1, j + GRADE_HALF);
    const g = (eleSmooth[b] - eleSmooth[a]) / ((b - a) * step);
    grade[j] = Math.max(-MAX_GRADE, Math.min(MAX_GRADE, g));
  }

  return {
    length: (n - 1) * step,
    step,
    lat0,
    lon0,
    kx,
    kz,
    x: Float32Array.from(xSmooth),
    z: Float32Array.from(zSmooth),
    ele: Float32Array.from(eleSmooth),
    groundEle: Float32Array.from(eleSmooth),
    heading,
    grade,
    radius,
  };
}

/** Nearest route distance (metres) to a latitude/longitude, optionally bounded to [minS, maxS]. */
export function nearestS(
  route: Route,
  lat: number,
  lon: number,
  minS = 0,
  maxS = route.length,
): number {
  const px = (lon - route.lon0) * route.kx;
  const pz = -(lat - route.lat0) * route.kz;
  const startJ = Math.max(0, Math.floor(minS / route.step));
  const endJ = Math.min(route.x.length - 1, Math.ceil(maxS / route.step));
  let best = startJ;
  let bestD = Infinity;
  for (let j = startJ; j <= endJ; j++) {
    const dx = route.x[j] - px;
    const dz = route.z[j] - pz;
    const d = dx * dx + dz * dz;
    if (d < bestD) {
      bestD = d;
      best = j;
    }
  }
  return best * route.step;
}

export function computeWaypoints(route: Route): RouteWaypoints {
  const rawCollectionS = nearestS(
    route,
    EVENT_COORDS.collection.lat,
    EVENT_COORDS.collection.lon,
    0,
    Math.min(route.length, 10000),
  );
  // Leave at least 100 m behind Group 1 so all 6 staggered groups stage cleanly on the road
  const collectionS = Math.max(100, rawCollectionS);
  const startS = nearestS(
    route,
    EVENT_COORDS.start.lat,
    EVENT_COORDS.start.lon,
    collectionS,
    Math.min(route.length, 15000),
  );
  const finishS = nearestS(
    route,
    EVENT_COORDS.finish.lat,
    EVENT_COORDS.finish.lon,
    Math.max(startS + 1000, route.length * 0.5),
    route.length,
  );
  return { collectionS, startS, finishS };
}

/** Linearly interpolated lookup at route distance s. Reuses `out` to avoid allocation in the sim loop. */
export function sampleRoute(route: Route, s: number, out: RouteSample): RouteSample {
  const n = route.x.length;
  const clamped = Math.min(route.length, Math.max(0, s));
  const f = clamped / route.step;
  const j0 = Math.min(n - 1, Math.floor(f));
  const j1 = Math.min(n - 1, j0 + 1);
  const t = f - j0;

  out.x = route.x[j0] + (route.x[j1] - route.x[j0]) * t;
  out.z = route.z[j0] + (route.z[j1] - route.z[j0]) * t;
  out.ele = route.ele[j0] + (route.ele[j1] - route.ele[j0]) * t;
  out.ground = route.groundEle[j0] + (route.groundEle[j1] - route.groundEle[j0]) * t;
  out.grade = route.grade[j0] + (route.grade[j1] - route.grade[j0]) * t;
  out.radius = route.radius[j0] + (route.radius[j1] - route.radius[j0]) * t;

  const h0 = route.heading[j0];
  const dh = Math.atan2(Math.sin(route.heading[j1] - h0), Math.cos(route.heading[j1] - h0));
  out.heading = h0 + dh * t;
  return out;
}

/** Convert (s, lateral) in route coordinates to world (x, y, z). Positive lateral = right of travel. */
export function routeToWorld(
  sample: RouteSample,
  lateral: number,
  out: { x: number; y: number; z: number },
): { x: number; y: number; z: number } {
  const cosH = Math.cos(sample.heading);
  const sinH = Math.sin(sample.heading);
  out.x = sample.x + cosH * lateral;
  out.y = sample.ele;
  out.z = sample.z + sinH * lateral;
  return out;
}
