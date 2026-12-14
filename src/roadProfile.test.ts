import { describe, expect, it } from 'vitest';
import {
  MAX_VISUAL_HALF_WIDTH_M,
  MIN_VISUAL_HALF_WIDTH_M,
  ROAD_PROFILE,
  roadHalfWidthAt,
  roadMaterialKey,
  roadSegmentAt,
  routeMaterialAt,
  routeSurfaceAt,
} from './roadProfile.ts';

describe('ROAD_PROFILE (baked PDOK BGT)', () => {
  it('transitions from the paved square to the red park path despite the continuous road survey segment', () => {
    const road = roadSegmentAt(ROAD_PROFILE, 100);
    expect(routeSurfaceAt(road, 100)).toBe('klinkers');
    expect(routeSurfaceAt(road, 130)).toBe('fietspad');
    expect(routeMaterialAt(road, 130)).toBe('park_path');
  });

  it('uses the cycle path rather than adjacent car lane markings at the crossings', () => {
    const road = { s0: 4000, s1: 11000, surface: 'asphalt', marking: 'regional80', width: 7, curbs: false } as const;
    expect(routeMaterialAt(road, 4405)).toBe('fietspad_grey');
    expect(routeMaterialAt(road, 9920)).toBe('asphalt_urban');
    expect(routeMaterialAt(road, 10300)).toBe('asphalt_regional80');
  });

  it('keeps the brick approach but uses asphalt along the Achterste Heistraat farm frontage', () => {
    const segment = roadSegmentAt(ROAD_PROFILE, 30260);
    expect(routeSurfaceAt(segment, 30200)).toBe('klinkers');
    expect(routeSurfaceAt(segment, 30260)).toBe('asphalt');
    expect(routeSurfaceAt(segment, 30400)).toBe('klinkers');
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
    for (let s = 0; s <= 66000; s += 500) {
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
    expect(roadMaterialKey(roadSegmentAt(ROAD_PROFILE, 8500))).toBe('fietspad_grey');
    expect(roadMaterialKey(roadSegmentAt(ROAD_PROFILE, 36640))).toBe('asphalt_sandy');
    expect(roadMaterialKey({ s0: 44271, s1: 44731, surface: 'fietspad', marking: 'fietspad', width: 3.5, curbs: false })).toBe('asphalt_sandy');
    expect(roadMaterialKey({ s0: 0, s1: 100, surface: 'klinkers', marking: 'urban', width: 6.0, curbs: true })).toBe('klinkers');
  });
});
