import { describe, expect, it } from 'vitest';
import { ActivityRecorder, buildTcxXml } from './activityExport.ts';
import { createPelotonSim, stepPelotonSim } from './peloton.ts';
import { buildRoute, type GpxPoint } from './route.ts';

function makeShortRoute(): ReturnType<typeof buildRoute> {
  const pts: GpxPoint[] = [];
  for (let i = 0; i <= 100; i++) {
    pts.push({ lat: 51.454 + i * 0.0005, lon: 5.445, ele: 20 + i * 0.05 });
  }
  return buildRoute(pts, 5);
}

describe('ActivityRecorder & TCX export', () => {
  it('records 1 Hz trackpoints during riding and skips assembly', () => {
    const route = makeShortRoute();
    const wp = { collectionS: 100, startS: 1500, finishS: 4500 };
    const sim = createPelotonSim(route, wp, { startGroupId: 1, startTimeSec: -5 });
    const rec = new ActivityRecorder();

    // Still in assembly -> should not record
    for (let i = 0; i < 40; i++) {
      stepPelotonSim(sim, 0.1);
      rec.record(sim, 1_700_000_000_000 + i * 100);
    }
    expect(rec.pointCount).toBe(0);

    // Cross rollout (t = 0) and ride 12 seconds -> should record ~12 points at 1 Hz
    for (let i = 0; i < 140; i++) {
      stepPelotonSim(sim, 0.1);
      rec.record(sim, 1_700_000_005_000 + i * 100);
    }
    expect(rec.hasData).toBe(true);
    expect(rec.pointCount).toBeGreaterThanOrEqual(10);
    expect(rec.pointCount).toBeLessThanOrEqual(15);

    // Verify inverse GPS coordinates stay near Eindhoven (51.454+, 5.445)
    const pt = rec.recordedPoints[rec.pointCount - 1];
    expect(pt.lat).toBeGreaterThan(51.454);
    expect(pt.lon).toBeCloseTo(5.445, 3);
    expect(pt.distM).toBeGreaterThan(20);
  });

  it('produces valid Strava/Garmin TCX XML with power, cadence, speed and lap summary', () => {
    const xml = buildTcxXml([
      {
        timeMs: Date.UTC(2026, 6, 15, 17, 0, 0),
        lat: 51.454,
        lon: 5.445,
        eleM: 21.5,
        distM: 0,
        speedMs: 10.0,
        powerW: 220,
        cadenceRpm: 88,
      },
      {
        timeMs: Date.UTC(2026, 6, 15, 17, 0, 10),
        lat: 51.455,
        lon: 5.445,
        eleM: 22.0,
        distM: 100,
        speedMs: 11.5,
        powerW: 280,
        cadenceRpm: 94,
      },
    ]);

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<Activity Sport="Biking">');
    expect(xml).toContain('<TotalTimeSeconds>10.0</TotalTimeSeconds>');
    expect(xml).toContain('<DistanceMeters>100.0</DistanceMeters>');
    expect(xml).toContain('<ns3:Watts>220</ns3:Watts>');
    expect(xml).toContain('<ns3:Watts>280</ns3:Watts>');
    expect(xml).toContain('<ns3:AvgWatts>250</ns3:AvgWatts>');
    expect(xml).toContain('<ns3:MaxWatts>280</ns3:MaxWatts>');
    expect(xml).toContain('<Cadence>94</Cadence>');
    expect(xml).toContain('<ns3:Speed>11.50</ns3:Speed>');
    expect(xml).toContain('<LatitudeDegrees>51.455000</LatitudeDegrees>');
  });
});
