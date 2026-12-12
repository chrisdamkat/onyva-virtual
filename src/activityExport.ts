import type { PelotonSim } from './peloton.ts';
import { sampleRoute, type RouteSample } from './route.ts';

export interface ActivityPoint {
  /** Unix epoch timestamp (ms). */
  timeMs: number;
  lat: number;
  lon: number;
  eleM: number;
  /** Cumulative ridden distance (m). */
  distM: number;
  speedMs: number;
  powerW: number;
  cadenceRpm: number;
}

export interface TcxExportMeta {
  name?: string;
  creatorName?: string;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Records 1 Hz player telemetry during a ride and exports a standard Garmin/Strava-compatible
 * Training Center XML (.tcx) activity file with GPS, elevation, distance, speed, cadence, and power.
 */
export class ActivityRecorder {
  private readonly points: ActivityPoint[] = [];
  private readonly sample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };
  private startEpochMs: number | null = null;
  private lastSampleRideSec = -Infinity;

  public get pointCount(): number {
    return this.points.length;
  }

  public get hasData(): boolean {
    return this.points.length >= 2;
  }

  public get recordedPoints(): readonly ActivityPoint[] {
    return this.points;
  }

  public reset(): void {
    this.points.length = 0;
    this.startEpochMs = null;
    this.lastSampleRideSec = -Infinity;
  }

  /** Call once per frame or tick; appends a 1 Hz trackpoint whenever playerRideSec advances >= 1 s. */
  public record(sim: PelotonSim, nowEpochMs = Date.now()): void {
    const p = sim.player;
    if (p.phase === 'assembly') return;
    if (sim.playerRideSec < 0.01) return;
    if (sim.playerRideSec - this.lastSampleRideSec < 1.0 && p.phase !== 'finished') return;
    if (p.phase === 'finished' && this.points.length > 0 && sim.playerRideSec - this.lastSampleRideSec < 0.25) {
      return;
    }

    if (this.startEpochMs === null) {
      this.startEpochMs = nowEpochMs - Math.round(sim.playerRideSec * 1000);
    }

    const route = sim.route;
    sampleRoute(route, p.s, this.sample);
    const lat = route.lat0 - this.sample.z / route.kz;
    const lon = route.lon0 + this.sample.x / route.kx;

    const timeMs = this.startEpochMs + Math.round(sim.playerRideSec * 1000);
    this.lastSampleRideSec = sim.playerRideSec;

    this.points.push({
      timeMs,
      lat,
      lon,
      eleM: this.sample.ele,
      distM: sim.playerDistM,
      speedMs: p.speed,
      powerW: Math.max(0, Math.round(p.powerW)),
      cadenceRpm: Math.max(0, Math.min(254, Math.round(p.cadenceRpm))),
    });
  }

  /** Serialize the recorded activity to a Strava / Garmin Connect / Intervals.icu compatible TCX XML string. */
  public toTcxXml(meta?: TcxExportMeta): string {
    return buildTcxXml(this.points, meta);
  }
}

export function buildTcxXml(points: readonly ActivityPoint[], meta?: TcxExportMeta): string {
  if (points.length === 0) {
    throw new Error('Cannot export an empty activity.');
  }

  const first = points[0];
  const last = points[points.length - 1];
  const startIso = new Date(first.timeMs).toISOString();
  const totalTimeSec = Math.max(1, (last.timeMs - first.timeMs) / 1000);
  const totalDistM = Math.max(0, last.distM - first.distM);

  let maxSpeed = 0;
  let sumPower = 0;
  let maxPower = 0;
  let sumCad = 0;
  let cadSamples = 0;
  let energyJ = 0;

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt.speedMs > maxSpeed) maxSpeed = pt.speedMs;
    sumPower += pt.powerW;
    if (pt.powerW > maxPower) maxPower = pt.powerW;
    if (pt.cadenceRpm > 0) {
      sumCad += pt.cadenceRpm;
      cadSamples++;
    }
    if (i > 0) {
      const dt = Math.max(0, (pt.timeMs - points[i - 1].timeMs) / 1000);
      energyJ += pt.powerW * dt;
    }
  }

  const avgPower = Math.round(sumPower / points.length);
  const avgCadence = cadSamples > 0 ? Math.round(sumCad / cadSamples) : 0;
  const avgSpeed = totalDistM / totalTimeSec;
  // Cycling gross efficiency ~24%: 1 kJ mechanical work ~= 1 kcal metabolic expenditure
  const calories = Math.round(energyJ / 1000);
  const creator = escapeXml(meta?.creatorName ?? 'Onyva Virtual');
  const notes = escapeXml(meta?.name ?? 'Onyva Virtual Chaingang');

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase',
    '  xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"',
    '  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"',
    '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '  xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd http://www.garmin.com/xmlschemas/ActivityExtension/v2 http://www.garmin.com/xmlschemas/ActivityExtensionv2.xsd">',
    '  <Activities>',
    '    <Activity Sport="Biking">',
    `      <Id>${startIso}</Id>`,
    `      <Notes>${notes}</Notes>`,
    `      <Lap StartTime="${startIso}">`,
    `        <TotalTimeSeconds>${totalTimeSec.toFixed(1)}</TotalTimeSeconds>`,
    `        <DistanceMeters>${totalDistM.toFixed(1)}</DistanceMeters>`,
    `        <MaximumSpeed>${maxSpeed.toFixed(2)}</MaximumSpeed>`,
    `        <Calories>${calories}</Calories>`,
    '        <Intensity>Active</Intensity>',
    `        <Cadence>${avgCadence}</Cadence>`,
    '        <TriggerMethod>Manual</TriggerMethod>',
    '        <Track>',
  ];

  for (const pt of points) {
    lines.push(
      '          <Trackpoint>',
      `            <Time>${new Date(pt.timeMs).toISOString()}</Time>`,
      '            <Position>',
      `              <LatitudeDegrees>${pt.lat.toFixed(6)}</LatitudeDegrees>`,
      `              <LongitudeDegrees>${pt.lon.toFixed(6)}</LongitudeDegrees>`,
      '            </Position>',
      `            <AltitudeMeters>${pt.eleM.toFixed(1)}</AltitudeMeters>`,
      `            <DistanceMeters>${Math.max(0, pt.distM - first.distM).toFixed(1)}</DistanceMeters>`,
      `            <Cadence>${pt.cadenceRpm}</Cadence>`,
      '            <Extensions>',
      '              <ns3:TPX>',
      `                <ns3:Speed>${pt.speedMs.toFixed(2)}</ns3:Speed>`,
      `                <ns3:Watts>${pt.powerW}</ns3:Watts>`,
      '              </ns3:TPX>',
      '            </Extensions>',
      '          </Trackpoint>',
    );
  }

  lines.push(
    '        </Track>',
    '        <Extensions>',
    '          <ns3:LX>',
    `            <ns3:AvgSpeed>${avgSpeed.toFixed(2)}</ns3:AvgSpeed>`,
    `            <ns3:AvgWatts>${avgPower}</ns3:AvgWatts>`,
    `            <ns3:MaxWatts>${maxPower}</ns3:MaxWatts>`,
    '          </ns3:LX>',
    '        </Extensions>',
    '      </Lap>',
    '      <Creator xsi:type="Device_t">',
    `        <Name>${creator}</Name>`,
    '      </Creator>',
    '    </Activity>',
    '  </Activities>',
    '</TrainingCenterDatabase>',
    '',
  );

  return lines.join('\n');
}

/** Trigger a browser download of the recorded TCX activity file. */
export function downloadTcxFile(xml: string, filename?: string): string {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const name = filename ?? `onyva-virtual-${stamp}.tcx`;
  const blob = new Blob([xml], { type: 'application/vnd.garmin.tcx+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}
