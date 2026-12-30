import { CORNER_MU, GRAVITY, maxCornerSpeed, pelotonCornerSpeed } from './physics.ts';
import { ROAD_PROFILE, smoothRoadHalfWidthAt } from './roadProfile.ts';
import { sampleRoute, type Route } from './route.ts';

export interface RidingLine extends Route {
  halfWidth: Float32Array;
  curvature: Float32Array;
  cornerSpeed: Float32Array;
}

function turnAngle(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

/** Keep the road's distance markers, but fit a smooth path through the available pavement. */
export function buildRidingLine(road: Route): RidingLine {
  const last = road.x.length - 1;
  const span = Math.max(1, Math.round(10 / road.step));
  const turn = (i: number) => turnAngle(
    road.heading[Math.max(0, Math.min(last, i - span))],
    road.heading[Math.max(0, Math.min(last, i + span))],
  );
  const x = road.x.slice();
  const z = road.z.slice();
  for (let i = 0; i <= last; i++) {
    // Inside at a local peak in curvature, outside on approach and exit.
    const angle = turn(i);
    const bend = angle - (turn(i - 2 * span) + turn(i + 2 * span)) / 2;
    const room = Math.max(0, smoothRoadHalfWidthAt(ROAD_PROFILE, i * road.step) - 1.5);
    // On out-and-back reversals keep right on both passes instead of crossing the centre.
    const offset = Math.abs(angle) > 2.8 ? room : Math.min(1.2, room) * Math.max(-1, Math.min(1, bend));
    x[i] += Math.cos(road.heading[i]) * offset;
    z[i] += Math.sin(road.heading[i]) * offset;
  }

  // Cubic B-spline at metre intervals. The original road mesh stays untouched.
  const subdivisions = Math.max(1, Math.ceil(road.step));
  const step = road.step / subdivisions;
  const n = last * subdivisions + 1;
  const line: RidingLine = {
    ...road, step, x: new Float32Array(n), z: new Float32Array(n),
    ele: new Float32Array(n), groundEle: new Float32Array(n), grade: new Float32Array(n),
    heading: new Float32Array(n), radius: new Float32Array(n), halfWidth: new Float32Array(n),
    curvature: new Float32Array(n), cornerSpeed: new Float32Array(n),
  };
  const sample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 0 };
  for (let j = 0; j < n; j++) {
    const i = Math.floor(j / subdivisions);
    const t = j / subdivisions - i;
    const a = (1 - t) ** 3 / 6;
    const b = (4 - 6 * t * t + 3 * t ** 3) / 6;
    const c = (1 + 3 * t + 3 * t * t - 3 * t ** 3) / 6;
    const d = t ** 3 / 6;
    const spline = (v: Float32Array) => a * v[Math.max(0, i - 1)] + b * v[i] +
      c * v[Math.min(last, i + 1)] + d * v[Math.min(last, i + 2)];
    const s = j * step;
    sampleRoute(road, s, sample);
    line.x[j] = spline(x);
    line.z[j] = spline(z);
    line.ele[j] = sample.ele;
    line.groundEle[j] = sample.ground;
    line.grade[j] = sample.grade;
    const shift = Math.abs((line.x[j] - sample.x) * Math.cos(sample.heading) +
      (line.z[j] - sample.z) * Math.sin(sample.heading));
    line.halfWidth[j] = smoothRoadHalfWidthAt(ROAD_PROFILE, s) - shift;
  }
  for (let j = 0; j < n; j++) {
    const a = Math.max(0, j - 1);
    const b = Math.min(n - 1, j + 1);
    line.heading[j] = Math.atan2(line.x[b] - line.x[a], line.z[a] - line.z[b]);
  }
  // Estimate the bend across several GPX samples, not just the tightest vertex.
  // Keep a shorter baseline for steering and the individual grip limit in switchbacks.
  const localReach = Math.max(1, Math.round(8 / step));
  const bendReach = Math.max(1, Math.round(15 / step));
  const curvature = (j: number, reach: number) => {
    const a = Math.max(0, j - reach);
    const b = Math.min(n - 1, j + reach);
    const chord = Math.hypot(line.x[b] - line.x[a], line.z[b] - line.z[a]);
    return 2 * Math.sin(turnAngle(line.heading[a], line.heading[b]) / 2) / Math.max(0.01, chord);
  };
  const braking = 0.55;
  for (let j = n - 1; j >= 0; j--) {
    const k = curvature(j, localReach);
    line.curvature[j] = k;
    line.radius[j] = 1 / Math.max(0.0001, Math.abs(k));
    const bendRadius = 1 / Math.max(0.0001, Math.abs(curvature(j, bendReach)));
    const next = j === n - 1 ? 35 : line.cornerSpeed[j + 1];
    // Leave a small margin below individual grip so the pack doesn't trigger solo emergency braking.
    line.cornerSpeed[j] = Math.min(
      pelotonCornerSpeed(bendRadius),
      0.97 * maxCornerSpeed(line.radius[j]),
      Math.sqrt(next * next + 2 * braking * step),
    );
  }
  linkCloseBends(line, braking);
  return line;
}

function linkCloseBends({ cornerSpeed: speed, step }: RidingLine, braking: number): void {
  const lookAheadM = 120;
  const apexes: number[] = [];
  for (let i = 1; i < speed.length - 1; i++) {
    if (speed[i] <= speed[i - 1] && speed[i] < speed[i + 1]) apexes.push(i);
  }
  for (let k = 1; k < apexes.length; k++) {
    const start = apexes[k - 1];
    const end = apexes[k];
    const gap = (end - start) * step;
    if (gap > lookAheadM) continue;

    // Interpolate kinetic energy between apexes. Short gaps leave little room
    // to build speed before braking again, even if the road briefly straightens.
    for (let j = start + 1; j < end; j++) {
      const t = (j - start) / (end - start);
      const v2 = (1 - t) * speed[start] ** 2 + t * speed[end] ** 2;
      const room = braking * gap ** 2 / lookAheadM * t * (1 - t);
      speed[j] = Math.min(speed[j], Math.sqrt(v2 + room));
    }

    // At the last bend, progressively release the envelope over the exit
    // instead of demanding full recovery power in the first pedal stroke.
    if (k + 1 < apexes.length && (apexes[k + 1] - end) * step <= lookAheadM) continue;
    const releaseM = 15;
    for (let j = end + 1; j < speed.length && (j - end) * step <= lookAheadM; j++) {
      const distance = (j - end) * step;
      speed[j] = Math.min(speed[j], Math.sqrt(speed[end] ** 2 + braking * distance ** 2 / releaseM));
    }
  }
}

export function lineValue(line: RidingLine, values: Float32Array, s: number): number {
  const f = Math.max(0, Math.min(values.length - 1, s / line.step));
  const i = Math.floor(f);
  return values[i] + (values[Math.ceil(f)] - values[i]) * (f - i);
}

export function lineHalfWidth(line: RidingLine, s: number): number {
  return lineValue(line, line.halfWidth, s);
}

export function bikeCornering(line: RidingLine, s: number, lateral: number, speed: number, wheelbase: number) {
  const k = lineValue(line, line.curvature, s);
  const curvature = k / Math.max(0.5, 1 - lateral * k);
  return {
    lean: -Math.atan(Math.max(-CORNER_MU, Math.min(CORNER_MU, speed * speed * curvature / GRAVITY))),
    steer: -Math.atan(wheelbase * curvature),
  };
}
