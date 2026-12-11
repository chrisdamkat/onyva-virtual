import { describe, expect, it } from 'vitest';
import {
  computeApparentWind,
  computeDraftReduction,
  integrateRiderSpeed,
  maxCornerSpeed,
  requiredPowerForSpeed,
  steadySpeedForPower,
} from './physics.ts';

describe('cycling physics & drafting', () => {
  it('computes headwind vs tailwind and requires more power into a headwind', () => {
    const v = 40 / 3.6; // 40 km/h
    // Heading north (0 rad), wind from N (0 deg) = headwind; from S (180 deg) = tailwind
    const pHead = requiredPowerForSpeed(v, 0, 0, { speedMs: 4, fromDeg: 0 }, 0);
    const pCalm = requiredPowerForSpeed(v, 0, 0, { speedMs: 0, fromDeg: 0 }, 0);
    const pTail = requiredPowerForSpeed(v, 0, 0, { speedMs: 4, fromDeg: 180 }, 0);

    expect(pHead).toBeGreaterThan(pCalm + 80);
    expect(pCalm).toBeGreaterThan(pTail + 60);
  });

  it('gives significant draft behind a rider and minimal pressure-wave benefit at the front', () => {
    const riders = [
      { s: 100, lateral: 0, speed: 11.5 }, // front rider
      { s: 98.8, lateral: 0, speed: 11.5 }, // 1.2 m behind in direct wake
    ];
    const calm = { speedMs: 0, fromDeg: 0 };

    const soloDraft = computeDraftReduction(0, [riders[0]], 0, calm);
    const frontDraft = computeDraftReduction(0, riders, 0, calm);
    const wheelDraft = computeDraftReduction(1, riders, 0, calm);

    expect(soloDraft).toBe(0);
    expect(frontDraft).toBeGreaterThan(0);
    expect(frontDraft).toBeLessThan(0.03);
    expect(wheelDraft).toBeGreaterThan(0.28);
    expect(wheelDraft).toBeLessThanOrEqual(0.48);

    const pFront = requiredPowerForSpeed(11.5, 0, 0, calm, frontDraft);
    const pWheel = requiredPowerForSpeed(11.5, 0, 0, calm, wheelDraft);
    expect(pFront - pWheel).toBeGreaterThan(80);
  });

  it('gives noticeably more draft behind a tall broad rouleur than behind a compact climber', () => {
    const calm = { speedMs: 0, fromDeg: 0 };
    const behindBig = computeDraftReduction(
      1,
      [
        { s: 100, lateral: 0, speed: 11.5, aeroScale: 1.22 },
        { s: 98.3, lateral: 0.25, speed: 11.5, aeroScale: 1.0 },
      ],
      0,
      calm,
    );
    const behindSmall = computeDraftReduction(
      1,
      [
        { s: 100, lateral: 0, speed: 11.5, aeroScale: 0.82 },
        { s: 98.3, lateral: 0.25, speed: 11.5, aeroScale: 1.0 },
      ],
      0,
      calm,
    );
    expect(behindBig).toBeGreaterThan(behindSmall + 0.08);
  });

  it('shifts optimal drafting pocket leeward in a crosswind (echelon)', () => {
    // Heading north (0 rad), wind blowing FROM east (90 deg) -> crosswind from right to left
    const wind = { speedMs: 5, fromDeg: 90 };
    const aw = computeApparentWind(11, 0, wind);
    expect(aw.crosswindFromRight).toBeCloseTo(5, 3);

    // Rider 2 m behind leader: leeward (left, negative lateral) should get far more draft than windward (right)
    const leewardDraft = computeDraftReduction(
      1,
      [
        { s: 100, lateral: 0, speed: 11 },
        { s: 98, lateral: -0.9, speed: 11 },
      ],
      0,
      wind,
    );
    const windwardDraft = computeDraftReduction(
      1,
      [
        { s: 100, lateral: 0, speed: 11 },
        { s: 98, lateral: +0.9, speed: 11 },
      ],
      0,
      wind,
    );
    expect(leewardDraft).toBeGreaterThan(windwardDraft + 0.15);
  });

  it('solves higher steady speed in tailwind and lower in headwind for the same power', () => {
    const pCalm = requiredPowerForSpeed(42 / 3.6, 0, 0, { speedMs: 0, fromDeg: 0 }, 0);
    const vCalm = steadySpeedForPower(pCalm, 0, 0, { speedMs: 0, fromDeg: 0 }, 0) * 3.6;
    const vHead = steadySpeedForPower(pCalm, 0, 0, { speedMs: 4, fromDeg: 0 }, 0) * 3.6;
    const vTail = steadySpeedForPower(pCalm, 0, 0, { speedMs: 4, fromDeg: 180 }, 0) * 3.6;

    expect(vCalm).toBeCloseTo(42, 1);
    expect(vHead).toBeLessThan(37);
    expect(vTail).toBeGreaterThan(47);
  });

  it('caps speed through sharp corners', () => {
    const sharpCap = maxCornerSpeed(15);
    const vNext = integrateRiderSpeed(
      14, // faster than corner cap
      300,
      0,
      15,
      0,
      { speedMs: 0, fromDeg: 0 },
      0,
      0.5,
    );
    expect(sharpCap).toBeLessThan(11);
    expect(vNext).toBeLessThan(14);
  });
});
