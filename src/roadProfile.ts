import rawProfile from './data/onyva27-road-profile.json';

export type RoadSurface = 'asphalt' | 'fietspad' | 'klinkers' | 'concrete' | 'gravel';
export type RoadMarking = 'rural60' | 'regional80' | 'cyclelane' | 'fietspad' | 'urban';

export interface RoadSegment {
  s0: number;
  s1: number;
  surface: RoadSurface;
  marking: RoadMarking;
  /** Real measured BGT road width in metres. */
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

/**
 * Minimum visual half-width so the 5.2 m peloton corridor always fits cleanly on the road,
 * while wider regional/urban roads expand realistically up to their real BGT width.
 */
export const MIN_VISUAL_HALF_WIDTH_M = 2.9;
export const MAX_VISUAL_HALF_WIDTH_M = 4.4;

const raw = rawProfile as RawRoadProfile;

export const ROAD_PROFILE: RouteRoadProfile = {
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

/** Visual road half-width (metres) at route distance `s`, clamped for peloton clearance. */
export function roadHalfWidthAt(profile: RouteRoadProfile, s: number): number {
  const seg = roadSegmentAt(profile, s);
  return Math.max(MIN_VISUAL_HALF_WIDTH_M, Math.min(MAX_VISUAL_HALF_WIDTH_M, seg.width / 2));
}

/** Smoothly interpolated visual road half-width across segment transitions (±15 m blend). */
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

/** Route distances include the collection approach. Keep road rendering and camera feedback in sync. */
export function routeSurfaceAt(seg: RoadSegment, s: number): RoadSurface {
  if (s >= 96 && s <= 117) return 'klinkers';
  if (s > 117 && s < 1211) return 'fietspad';
  if (s >= 4270 && s <= 4480) return 'fietspad';
  if (s >= 9740 && s < 10090) return 'fietspad';
  if (s >= 11355 && s < 11420) return 'asphalt';
  return s >= 30230 && s <= 30360 && seg.surface === 'klinkers' ? 'asphalt' : seg.surface;
}

export function routeMaterialAt(seg: RoadSegment, s: number): RoadMaterialKey {
  if (s < 100) return 'asphalt_urban';
  if (s < 1211) return 'park_path';
  if (s >= 3260 && s <= 3420) return 'underpass';
  if (s >= 43970 && s < 44270) return 'asphalt_urban';
  if (s >= 36440 && s < 36630) return 'asphalt_sandy';
  if (s >= 4270 && s <= 4480) return 'fietspad_grey';
  if (s >= 9740 && s < 10090) return 'asphalt_urban';
  if ((s >= 11355 && s < 11420) || (s >= 27765 && s <= 27820)) return 'asphalt_urban';
  if (routeSurfaceAt(seg, s) !== seg.surface) return 'asphalt_lane';
  return roadMaterialKey(seg);
}

export function roadMaterialKey(seg: RoadSegment): RoadMaterialKey {
  if (seg.surface === 'fietspad') {
    // Stroomkesberg: the path left of the marked motor road is grey and unmarked.
    if (seg.s0 < 44305 && seg.s1 > 44305) return 'asphalt_sandy';
    // The separate Eindhovensedijk path alongside the road to the A58 has grey paving.
    return seg.s0 < 8500 && seg.s1 > 8500 ? 'fietspad_grey' : 'fietspad';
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
