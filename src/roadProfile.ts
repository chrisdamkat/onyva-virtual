import rawProfile from './data/onyva27-road-profile.json';
import widths from './data/onyva27-road-widths.json';

export type RoadSurface = 'asphalt' | 'fietspad' | 'klinkers' | 'concrete' | 'gravel';
export type RoadMarking = 'rural60' | 'regional80' | 'cyclelane' | 'fietspad' | 'urban';

export interface RoadSegment {
  s0: number;
  s1: number;
  surface: RoadSurface;
  marking: RoadMarking;
  /** Coarse BGT width for material classification and gaps in the transects. */
  width: number;
  /** True when a BGT voetpad (sidewalk) borders the road. */
  curbs: boolean;
}

export interface StreetLamp {
  s: number;
  /** Signed lateral offset from route centreline (positive = right). */
  lateral: number;
}

export interface RouteRoadProfile {
  widths?: { start: number; step: number; dm: number[] };
  segments: RoadSegment[];
  lamps: StreetLamp[];
  drempels: number[];
  crossings: number[];
}

interface RawRoadProfile {
  segments: Array<{ s0: number; s1: number; sf: RoadSurface; mk: RoadMarking; w: number; c: number }>;
  lamps: Array<[number, number]>;
  drempels: number[];
  crossings: number[];
}

/** Allow a double paceline on narrow paths without widening them to a car road. */
export const MIN_VISUAL_HALF_WIDTH_M = 1.5;
export const MAX_VISUAL_HALF_WIDTH_M = 4.4;

const raw = rawProfile as RawRoadProfile;

export const ROAD_PROFILE: RouteRoadProfile = {
  widths: { start: 0, ...widths },
  segments: raw.segments.map((seg) => ({
    s0: seg.s0,
    s1: seg.s1,
    surface: seg.sf,
    marking: seg.mk,
    width: seg.w,
    curbs: seg.c === 1,
  })),
  lamps: raw.lamps.map(([s, lateral]) => ({ s, lateral })),
  drempels: raw.drempels,
  crossings: raw.crossings,
};

const FALLBACK_SEGMENT: RoadSegment = {
  s0: 0,
  s1: 1e9,
  surface: 'asphalt',
  marking: 'rural60',
  width: 6.0,
  curbs: false,
};

/** Binary-search lookup of the BGT road segment at route distance `s` (metres). */
export function roadSegmentAt(profile: RouteRoadProfile, s: number): RoadSegment {
  const segs = profile.segments;
  if (segs.length === 0) return FALLBACK_SEGMENT;
  if (s <= segs[0].s0) return segs[0];
  const last = segs[segs.length - 1];
  if (s >= last.s1) return last;

  let lo = 0;
  let hi = segs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segs[mid];
    if (s < seg.s0) hi = mid - 1;
    else if (s > seg.s1) lo = mid + 1;
    else return seg;
  }
  return segs[Math.max(0, Math.min(segs.length - 1, lo))];
}

/** Interpolate adjacent BGT cross-sections, falling back to the material segment in survey gaps. */
export function roadHalfWidthAt(profile: RouteRoadProfile, s: number): number {
  const samples = profile.widths;
  let width: number;
  if (samples && samples.dm.length > 0) {
    const f = Math.max(0, Math.min(samples.dm.length - 1, (s - samples.start) / samples.step));
    const i = Math.floor(f);
    const a = samples.dm[i] / 10 || roadSegmentAt(profile, samples.start + i * samples.step).width;
    const b = i === samples.dm.length - 1 ? a :
      samples.dm[i + 1] / 10 || roadSegmentAt(profile, samples.start + (i + 1) * samples.step).width;
    width = a + (b - a) * (f - i);
  } else {
    width = roadSegmentAt(profile, s).width;
  }
  return Math.max(MIN_VISUAL_HALF_WIDTH_M, Math.min(MAX_VISUAL_HALF_WIDTH_M, width / 2));
}

/** Soften changes in taper over the 10 m either side of a station. */
export function smoothRoadHalfWidthAt(profile: RouteRoadProfile, s: number): number {
  const w0 = roadHalfWidthAt(profile, s - 10);
  const w1 = roadHalfWidthAt(profile, s);
  const w2 = roadHalfWidthAt(profile, s + 10);
  return w0 * 0.25 + w1 * 0.5 + w2 * 0.25;
}

/** Compact texture style key combining surface + Dutch CROW marking style. */
export type RoadMaterialKey =
  | 'park_path'
  | 'underpass'
  | 'fietspad_grey'
  | 'red_table'
  | 'asphalt_rural60'
  | 'asphalt_lane'
  | 'asphalt_sandy'
  | 'asphalt_regional80'
  | 'asphalt_cyclelane'
  | 'asphalt_urban'
  | 'fietspad'
  | 'klinkers'
  | 'concrete'
  | 'gravel';

// Street View approach bars at Nieuwedijk and Achterste Heistraat, in live route metres.
export const junctionTables = [
  { start: 22132, end: 22162, ramp: 4 },
  { start: 30090, end: 30100, ramp: 3 },
];

export function junctionLift(s: number): number {
  for (const { start, end, ramp } of junctionTables) {
    if (s >= start && s <= end) return 0.08 * Math.min(1, (s - start) / ramp, (end - s) / ramp);
  }
  return 0;
}

/** Route distances include the collection approach. Keep road rendering and camera feedback in sync. */
export function routeSurfaceAt(seg: RoadSegment, s: number): RoadSurface {
  if (s >= 96 && s <= 117) return 'klinkers';
  if (s > 117 && s < 1211) return 'fietspad';
  if (s >= 2295 && s < 2370) return 'fietspad';
  if (s >= 30090 && s < 30100) return 'asphalt';
  if (s >= 4270 && s <= 4480) return 'fietspad';
  if (s >= 8711 && s < 9061) return 'fietspad';
  if (s >= 17361 && s < 18281) return 'fietspad';
  if (s >= 10326 && s < 10391) return 'asphalt';
  return s >= 29201 && s <= 29331 && seg.surface === 'klinkers' ? 'asphalt' : seg.surface;
}

export function routeMaterialAt(seg: RoadSegment, s: number): RoadMaterialKey {
  if (s < 100) return 'asphalt_urban';
  if (s < 1211) return 'park_path';
  if (s >= 2304 && s < 2336.5) return 'asphalt_urban';
  if (s >= 2295 && s < 2370) return 'park_path';
  if (s >= 22130 && s < 22164) return 'red_table';
  if (s >= 30090 && s < 30100) return 'asphalt_urban';
  if (s >= 3260 && s <= 3420) return 'underpass';
  if (s >= 42941 && s < 43241) return 'asphalt_urban';
  if (s >= 35411 && s < 35601) return 'asphalt_sandy';
  if (s >= 4270 && s <= 4480) return 'fietspad_grey';
  if (s >= 8711 && s < 9061) return 'asphalt_urban';
  if (s >= 17361 && s < 18281) return 'park_path';
  if ((s >= 10326 && s < 10391) || (s >= 26736 && s <= 26791)) return 'asphalt_urban';
  if (routeSurfaceAt(seg, s) !== seg.surface) return 'asphalt_lane';
  return roadMaterialKey(seg);
}

export function roadMaterialKey(seg: RoadSegment): RoadMaterialKey {
  if (seg.surface === 'fietspad') {
    // Stroomkesberg: the path left of the marked motor road is grey and unmarked.
    if (seg.s0 < 43276 && seg.s1 > 43276) return 'asphalt_sandy';
    // The separate Eindhovensedijk path alongside the road to the A58 has grey paving.
    return seg.s0 < 7471 && seg.s1 > 7471 ? 'fietspad_grey' : 'fietspad';
  }

  if (seg.surface === 'klinkers') return 'klinkers';
  if (seg.surface === 'concrete') return 'concrete';
  if (seg.surface === 'gravel') return 'gravel';
  if (seg.marking === 'regional80') return 'asphalt_regional80';
  if (seg.marking === 'cyclelane') return 'asphalt_cyclelane';
  if (seg.marking === 'urban') return 'asphalt_urban';
  // Kampsesteeg and Heikesestraat: narrow country lanes have no painted edge lines.
  if (seg.marking === 'rural60' && !seg.curbs && seg.width <= 4.5) {
    return seg.width <= 3.5 ? 'asphalt_sandy' : 'asphalt_lane';
  }
  return 'asphalt_rural60';
}
