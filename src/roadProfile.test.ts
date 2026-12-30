import { describe, expect, it } from 'vitest';
import {
  MAX_VISUAL_HALF_WIDTH_M,
  MIN_VISUAL_HALF_WIDTH_M,
  ROAD_PROFILE,
  junctionLift,
  roadHalfWidthAt,
  roadMaterialKey,
  roadSegmentAt,
  routeMaterialAt,
  routeSurfaceAt,
  smoothRoadHalfWidthAt,
} from './roadProfile.ts';

describe('ROAD_PROFILE (baked PDOK BGT)', () => {
  it('does not carry regional road markings onto the Anthony Fokkerweg cycle crossing', () => {
    const road = roadSegmentAt(ROAD_PROFILE, 2320 - 191.47);
    expect(routeSurfaceAt(road, 2320)).toBe('fietspad');
    expect(routeMaterialAt(road, 2320)).toBe('asphalt_urban');
    expect(routeMaterialAt(road, 2340)).toBe('park_path');
  });

  it('ramps up and down on both junction tables without lifting adjacent road', () => {
    for (const [start, end, ramp] of [[22132, 22162, 4], [30090, 30100, 3]]) {
      expect(junctionLift(start - 1)).toBe(0);
      expect(junctionLift(start + ramp / 2)).toBeCloseTo(0.04);
      expect(junctionLift((start + end) / 2)).toBeCloseTo(0.08);
      expect(junctionLift(end - ramp / 2)).toBeCloseTo(0.04);
      expect(junctionLift(end + 1)).toBe(0);
    }
  });

  it('keeps separated paths distinct from adjacent roads and includes both red edge lanes at the finish', () => {
    const profile = { ...ROAD_PROFILE, widths: { ...ROAD_PROFILE.widths!, start: 191.47 } };
    expect(smoothRoadHalfWidthAt(profile, 7471) * 2).toBeCloseTo(3, 1);
    expect(smoothRoadHalfWidthAt(profile, 8891) * 2).toBeCloseTo(3.1, 1);
    expect(smoothRoadHalfWidthAt(profile, 57371) * 2).toBeCloseTo(6.1, 1);
    const road = roadSegmentAt(profile, 18071 - 191.47);
    expect(routeSurfaceAt(road, 18071)).toBe('fietspad');
    expect(routeMaterialAt(road, 18071)).toBe('park_path');
  });

  it('tapers through a missing transect using the original segment estimate', () => {
    const profile = { ...ROAD_PROFILE, widths: { start: 100, step: 20, dm: [30, 0, 40] } };
    const fallback = roadSegmentAt(profile, 120).width;
    expect(roadHalfWidthAt(profile, 110) * 2).toBeCloseTo((3 + fallback) / 2);
    expect(roadHalfWidthAt(profile, 120) * 2).toBeCloseTo(fallback);
    expect(roadHalfWidthAt(profile, 130) * 2).toBeCloseTo((4 + fallback) / 2);
  });

  it('transitions from the paved square to the red park path despite the continuous road survey segment', () => {
    const road = roadSegmentAt(ROAD_PROFILE, 100);
    expect(routeSurfaceAt(road, 100)).toBe('klinkers');
    expect(routeSurfaceAt(road, 130)).toBe('fietspad');
    expect(routeMaterialAt(road, 130)).toBe('park_path');
  });

  it('uses the cycle path rather than adjacent car lane markings at the crossings', () => {
    const road = { s0: 4000, s1: 11000, surface: 'asphalt', marking: 'regional80', width: 7, curbs: false } as const;
    expect(routeMaterialAt(road, 4405)).toBe('fietspad_grey');
    expect(routeMaterialAt(road, 8891)).toBe('asphalt_urban');
    expect(routeMaterialAt(road, 9271)).toBe('asphalt_regional80');
  });

  it('keeps the brick approach but uses asphalt along the Achterste Heistraat farm frontage', () => {
    const segment = roadSegmentAt(ROAD_PROFILE, 29231);
    expect(routeSurfaceAt(segment, 29171)).toBe('klinkers');
    expect(routeSurfaceAt(segment, 29231)).toBe('asphalt');
    expect(routeSurfaceAt(segment, 29371)).toBe('klinkers');
  });

  it('covers the full route with multiple real surface and marking types', () => {
    expect(ROAD_PROFILE.segments.length).toBeGreaterThan(20);
    const surfaces = new Set(ROAD_PROFILE.segments.map((s) => s.surface));
    expect(surfaces.has('asphalt')).toBe(true);
    expect(surfaces.has('fietspad')).toBe(true);
    expect(surfaces.has('klinkers')).toBe(true);
    expect(ROAD_PROFILE.lamps.length).toBeGreaterThan(100);
  });

  it('binary-searches segments accurately and clamps endpoints', () => {
    const first = ROAD_PROFILE.segments[0];
    const last = ROAD_PROFILE.segments[ROAD_PROFILE.segments.length - 1];
    expect(roadSegmentAt(ROAD_PROFILE, -50)).toBe(first);
    expect(roadSegmentAt(ROAD_PROFILE, last.s1 + 500)).toBe(last);

    const midSeg = ROAD_PROFILE.segments[Math.floor(ROAD_PROFILE.segments.length / 2)];
    const midS = (midSeg.s0 + midSeg.s1) / 2;
    expect(roadSegmentAt(ROAD_PROFILE, midS)).toBe(midSeg);
  });

  it('clamps visual road half-width to peloton-safe bounds', () => {
    for (let s = 0; s <= ROAD_PROFILE.segments.at(-1)!.s1; s += 500) {
      const hw = roadHalfWidthAt(ROAD_PROFILE, s);
      expect(hw).toBeGreaterThanOrEqual(MIN_VISUAL_HALF_WIDTH_M);
      expect(hw).toBeLessThanOrEqual(MAX_VISUAL_HALF_WIDTH_M);
    }
  });

  it('maps surface + marking combinations to distinct material keys', () => {
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'asphalt', marking: 'rural60', width: 5.5, curbs: false })).toBe('asphalt_rural60');
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'asphalt', marking: 'rural60', width: 4.5, curbs: false })).toBe('asphalt_lane');
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'asphalt', marking: 'regional80', width: 7.5, curbs: false })).toBe('asphalt_regional80');
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'fietspad', marking: 'fietspad', width: 3.5, curbs: false })).toBe('fietspad');
    expect(roadMaterialKey(roadSegmentAt(ROAD_PROFILE, 7471))).toBe('fietspad_grey');
    expect(roadMaterialKey(roadSegmentAt(ROAD_PROFILE, 35611))).toBe('asphalt_sandy');
    expect(roadMaterialKey({ s0: 43242, s1: 43702, surface: 'fietspad', marking: 'fietspad', width: 3.5, curbs: false })).toBe('asphalt_sandy');
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'klinkers', marking: 'urban', width: 6.0, curbs: true })).toBe('klinkers');
  });
});
