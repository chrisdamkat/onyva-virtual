import { describe, expect, it } from 'vitest';
import { ActivityRecorder, buildFitFile, fitCrc16 } from './activityExport.ts';
import { createPelotonSim, skipToMainSegment, stepPelotonSim } from './peloton.ts';
import { buildRoute, type GpxPoint } from './route.ts';

function makeShortRoute(): ReturnType<typeof buildRoute> {
  const pts: GpxPoint[] = [];
  for (let i = 0; i <= 100; i++) {
    pts.push({ lat: 51.454 + i * 0.0005, lon: 5.445, ele: 20 + i * 0.05 });
  }
  return buildRoute(pts, 5);
}

interface DecodedMessage {
  globalNum: number;
  fields: Record<number, number | string>;
}

/** Minimal spec-compliant FIT decoder for verifying emitted binary files. */
function decodeFit(bytes: Uint8Array): DecodedMessage[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = bytes[0];
  expect(headerSize).toBe(14);
  expect(String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])).toBe('.FIT');

  const dataSize = view.getUint32(4, true);
  expect(bytes.length).toBe(headerSize + dataSize + 2);

  // Header CRC-16 over bytes 0..11
  const headerCrc = view.getUint16(12, true);
  expect(headerCrc).toBe(fitCrc16(bytes, 0, 12));

  // Trailing file CRC-16 must match both data-only and full header+data
  const fileCrc = view.getUint16(headerSize + dataSize, true);
  expect(fileCrc).toBe(fitCrc16(bytes, headerSize, headerSize + dataSize));
  expect(fileCrc).toBe(fitCrc16(bytes, 0, headerSize + dataSize));

  const defs = new Map<number, { globalNum: number; fields: Array<{ num: number; size: number; baseType: number }> }>();
  const messages: DecodedMessage[] = [];
  let off = headerSize;
  const end = headerSize + dataSize;

  while (off < end) {
    const hdr = bytes[off++];
    const localNum = hdr & 0x0f;
    if ((hdr & 0x40) !== 0) {
      off++; // reserved
      const arch = bytes[off++];
      expect(arch).toBe(0); // little-endian
      const globalNum = view.getUint16(off, true);
      off += 2;
      const fieldCount = bytes[off++];
      const fields: Array<{ num: number; size: number; baseType: number }> = [];
      for (let i = 0; i < fieldCount; i++) {
        fields.push({ num: bytes[off], size: bytes[off + 1], baseType: bytes[off + 2] });
        off += 3;
      }
      defs.set(localNum, { globalNum, fields });
    } else {
      const def = defs.get(localNum);
      expect(def).toBeDefined();
      const fields: Record<number, number | string> = {};
      for (const f of def!.fields) {
        if (f.baseType === 0x07) {
          const slice = bytes.subarray(off, off + f.size);
          const nul = slice.indexOf(0);
          fields[f.num] = new TextDecoder().decode(nul >= 0 ? slice.subarray(0, nul) : slice);
        } else if (f.size === 1) {
          fields[f.num] = bytes[off];
        } else if (f.size === 2) {
          fields[f.num] = view.getUint16(off, true);
        } else if (f.size === 4) {
          fields[f.num] = f.baseType === 0x85 ? view.getInt32(off, true) : view.getUint32(off, true);
        } else {
          throw new Error(`Unexpected field size ${f.size}`);
        }
        off += f.size;
      }
      messages.push({ globalNum: def!.globalNum, fields });
    }
  }
  expect(off).toBe(end);
  return messages;
}

describe('ActivityRecorder & FIT Virtual Ride export', () => {
  it('averages sensor readings, keeps real zeros and leaves gaps before pairing and through dropouts', () => {
    const sim = createPelotonSim(makeShortRoute(), { collectionS: 100, startS: 1500, finishS: 4500 });
    const rec = new ActivityRecorder();
    sim.player.phase = 'chaingang';
    sim.playerErgTargetW = 450;
    const tick = (connected: boolean, ...watts: number[]) => {
      for (const w of watts) rec.addPowerSample(w);
      sim.playerRideSec++;
      rec.record(sim, 1_700_000_000_000 + sim.playerRideSec * 1000, undefined, connected);
    };
    tick(false);
    tick(true);
    tick(true, 200, 240, 280);
    tick(true, 0);
    tick(true);
    tick(false);
    sim.ergMode = false;
    sim.player.powerW = 410;
    tick(true, 300);

    const messages = decodeFit(rec.toFitBytes());
    expect(messages.filter(m => m.globalNum === 20).map(m => m.fields[7]))
      .toEqual([0xffff, 0xffff, 240, 0, 0xffff, 0xffff, 300]);
    expect(messages.find(m => m.globalNum === 19)?.fields).toMatchObject({ 19: 180, 20: 300 });
    expect(messages.find(m => m.globalNum === 18)?.fields).toMatchObject({ 20: 180, 21: 300, 48: 540 });

    rec.reset();
    tick(false);
    expect(rec.recordedPoints[0].powerW).toBe(410);
  });

  it('records ERG targets and manual watts in the same sensor-free ride', () => {
    const sim = createPelotonSim(makeShortRoute(), { collectionS: 100, startS: 1500, finishS: 4500 });
    const rec = new ActivityRecorder();
    sim.player.phase = 'chaingang';
    for (const [erg, watts, target] of [[true, 0, 100], [true, 780, 419.8], [false, 260, 0]] as const) {
      sim.ergMode = erg;
      sim.player.powerW = watts;
      sim.playerErgTargetW = target;
      sim.playerRideSec++;
      rec.record(sim, 1_700_000_000_000 + sim.playerRideSec * 1000);
    }
    const messages = decodeFit(rec.toFitBytes());
    expect(messages.filter(m => m.globalNum === 20).map(m => m.fields[7])).toEqual([100, 420, 260]);
    expect(messages.find(m => m.globalNum === 19)?.fields).toMatchObject({ 19: 260, 20: 420 });
    expect(messages.find(m => m.globalNum === 18)?.fields).toMatchObject({ 20: 260, 21: 420 });
  });

  it('exports heart rate at 1 Hz and excludes gaps and out-of-range readings from summaries', () => {
    const sim = createPelotonSim(makeShortRoute(), { collectionS: 100, startS: 1500, finishS: 4500 },
      { startGroupId: 1, startTimeSec: -5 });
    const rec = new ActivityRecorder();
    sim.player.phase = 'chaingang';
    for (const bpm of [undefined, 140, undefined, 160, 258]) {
      sim.playerRideSec += 1;
      rec.record(sim, 1_700_000_000_000 + sim.playerRideSec * 1000, bpm);
    }
    const messages = decodeFit(rec.toFitBytes());
    expect(messages.filter(m => m.globalNum === 20).map(m => m.fields[3]))
      .toEqual([255, 140, 255, 160, 255]);
    expect(messages.find(m => m.globalNum === 19)?.fields).toMatchObject({ 15: 150, 16: 160 });
    expect(messages.find(m => m.globalNum === 18)?.fields).toMatchObject({ 16: 150, 17: 160 });
  });

  it('skips assembly and warmup, records from Main Start, and resets on warp back to Main Start', () => {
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

    // Cross rollout (t = 0) into warmup -> should still not record
    for (let i = 0; i < 100; i++) {
      stepPelotonSim(sim, 0.1);
      rec.record(sim, 1_700_000_005_000 + i * 100);
    }
    expect(sim.player.phase).toBe('warmup');
    expect(rec.pointCount).toBe(0);

    // Warp to Main Start (100 m before startS, still warmup) and ride ~25 s across startS into chaingang
    skipToMainSegment(sim);
    for (let i = 0; i < 250; i++) {
      stepPelotonSim(sim, 0.1);
      rec.record(sim, 1_700_000_020_000 + i * 100);
    }
    expect(sim.player.phase).toBe('chaingang');
    expect(rec.hasData).toBe(true);
    expect(rec.pointCount).toBeGreaterThanOrEqual(8);

    // Verify inverse GPS coordinates stay near Eindhoven (51.454+, 5.445)
    const firstPt = rec.recordedPoints[0];
    const lastPt = rec.recordedPoints[rec.pointCount - 1];
    expect(lastPt.lat).toBeGreaterThan(firstPt.lat);
    expect(lastPt.lon).toBeCloseTo(5.445, 3);
    expect(lastPt.distM - firstPt.distM).toBeGreaterThan(20);

    // Warping back to Main Start mid-ride resets recorded points cleanly (no GPS teleport)
    skipToMainSegment(sim);
    rec.record(sim, 1_700_000_050_000);
    expect(rec.pointCount).toBe(0);
  });

  it('produces a valid Strava Virtual Ride .fit file with cycling + virtual_activity sub_sport', () => {
    const bytes = buildFitFile(
      [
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
      ],
      { name: 'Onyva Virtual — Group 1' },
    );

    const msgs = decodeFit(bytes);
    const byGlobal = (num: number) => msgs.filter((m) => m.globalNum === num);

    // file_id (mesg 0): type=4 (activity), manufacturer=255 (development)
    const fileId = byGlobal(0)[0];
    expect(fileId.fields[0]).toBe(4);
    expect(fileId.fields[1]).toBe(255);
    expect(fileId.fields[8]).toBe('Onyva Virtual');

    // sport (mesg 12): sport=2 (cycling), sub_sport=58 (virtual_activity)
    const sport = byGlobal(12)[0];
    expect(sport.fields[0]).toBe(2);
    expect(sport.fields[1]).toBe(58);
    expect(sport.fields[3]).toBe('Onyva Virtual — Group 1');

    // event (mesg 21): timer start (0,0) and timer stop_all (0,4)
    const events = byGlobal(21);
    expect(events).toHaveLength(2);
    expect(events[0].fields[0]).toBe(0);
    expect(events[0].fields[1]).toBe(0);
    expect(events[1].fields[0]).toBe(0);
    expect(events[1].fields[1]).toBe(4);

    // record (mesg 20): GPS, altitude, cadence, distance, speed, power
    const records = byGlobal(20);
    expect(records).toHaveLength(2);
    expect(records[0].fields[3]).toBeUndefined();
    expect(byGlobal(19)[0].fields[15]).toBeUndefined();
    expect(byGlobal(18)[0].fields[16]).toBeUndefined();
    const degPerSemicircle = 180 / 2147483648;
    expect((records[1].fields[0] as number) * degPerSemicircle).toBeCloseTo(51.455, 5);
    expect((records[1].fields[1] as number) * degPerSemicircle).toBeCloseTo(5.445, 5);
    expect((records[1].fields[2] as number) / 5 - 500).toBeCloseTo(22.0, 1);
    expect(records[1].fields[4]).toBe(94);
    expect((records[1].fields[5] as number) / 100).toBeCloseTo(100.0, 2);
    expect((records[1].fields[6] as number) / 1000).toBeCloseTo(11.5, 2);
    expect(records[0].fields[7]).toBe(220);
    expect(records[1].fields[7]).toBe(280);

    // lap (mesg 19): sport=2, sub_sport=58, totals
    const lap = byGlobal(19)[0];
    expect(lap.fields[25]).toBe(2);
    expect(lap.fields[39]).toBe(58);
    expect(lap.fields[7]).toBe(10_000); // 10.0 s in ms
    expect(lap.fields[9]).toBe(10_000); // 100.0 m in cm
    expect(lap.fields[19]).toBe(250); // avg_power
    expect(lap.fields[20]).toBe(280); // max_power

    // session (mesg 18): sport=2 (cycling), sub_sport=58 (virtual_activity) — Strava Virtual Ride key
    const session = byGlobal(18)[0];
    expect(session.fields[5]).toBe(2);
    expect(session.fields[6]).toBe(58);
    expect(session.fields[7]).toBe(10_000);
    expect(session.fields[9]).toBe(10_000);
    expect(session.fields[18]).toBe(91); // avg_cadence
    expect(session.fields[19]).toBe(94); // max_cadence
    expect(session.fields[20]).toBe(250); // avg_power
    expect(session.fields[21]).toBe(280); // max_power
    expect(session.fields[26]).toBe(1); // num_laps

    // activity (mesg 34): num_sessions=1, event=26 (activity), event_type=1 (stop)
    const activity = byGlobal(34)[0];
    expect(activity.fields[1]).toBe(1);
    expect(activity.fields[3]).toBe(26);
    expect(activity.fields[4]).toBe(1);
  });

  it('throws when exporting an empty activity', () => {
    expect(() => buildFitFile([])).toThrow('Cannot export an empty activity.');
  });
});
