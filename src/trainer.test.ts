import { describe, expect, it } from 'vitest';
import {
  computeCrankCadenceRpm,
  encodeRequestControl,
  encodeSetSimulationParams,
  encodeSetTargetPower,
  encodeStartOrResume,
  parseCyclingPowerMeasurement,
  parseIndoorBikeData,
} from './trainer.ts';

describe('Wahoo KICKR CORE / FTMS BLE protocol', () => {
  it('parses FTMS Indoor Bike Data (0x2AD2) with speed, cadence and power', () => {
    // Flags: bit 0 = 0 (speed present), bit 2 = 1 (cadence), bit 6 = 1 (power) -> 0x0044
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x0044, true);
    dv.setUint16(2, 3450, true); // 34.50 km/h
    dv.setUint16(4, 184, true); // 92.0 rpm (0.5 rpm units)
    dv.setInt16(6, 245, true); // 245 W

    const parsed = parseIndoorBikeData(dv);
    expect(parsed.speedKmh).toBeCloseTo(34.5, 2);
    expect(parsed.cadenceRpm).toBeCloseTo(92.0, 2);
    expect(parsed.powerW).toBe(245);
  });

  it('skips optional FTMS fields accurately when bit 4 (distance) and bit 5 (resistance) are set', () => {
    // Flags: speed (bit0=0), cadence (bit2=1), distance (bit4=1, 3B), resistance (bit5=1, 2B), power (bit6=1) -> 0x0074
    const buf = new ArrayBuffer(13);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x0074, true);
    dv.setUint16(2, 4120, true); // 41.20 km/h
    dv.setUint16(4, 190, true); // 95.0 rpm
    // 3 bytes total distance at 6..8, 2 bytes resistance at 9..10
    dv.setInt16(11, 312, true); // 312 W

    const parsed = parseIndoorBikeData(dv);
    expect(parsed.speedKmh).toBeCloseTo(41.2, 2);
    expect(parsed.cadenceRpm).toBeCloseTo(95.0, 2);
    expect(parsed.powerW).toBe(312);
  });

  it('parses Cycling Power Measurement (0x2A63) and computes cadence with uint16 wraparound', () => {
    // Flags: bit 5 (crank revolution data) = 0x0020
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x0020, true);
    dv.setInt16(2, 260, true);
    dv.setUint16(4, 100, true);
    dv.setUint16(6, 65000, true);

    const p1 = parseCyclingPowerMeasurement(dv)!;
    expect(p1.powerW).toBe(260);
    expect(p1.crankRevs).toBe(100);

    const r1 = computeCrankCadenceRpm(null, p1.crankRevs!, p1.lastCrankEventTime!);
    expect(r1.rpm).toBeNull();

    // 1.5 revs in 1024 ticks (1.0 s) -> wrap past 65536 to 488 -> 90 rpm
    const r2 = computeCrankCadenceRpm(r1.next, 103, 1512); // 3 revs in 2048 ticks (2.0 s) = 90 rpm
    expect(r2.rpm).toBeCloseTo(90, 1);
  });

  it('parses 4iiii-style CPS packets with pedal balance + crank revolutions and avoids low-cadence 0-rpm flicker at 4 Hz', () => {
    // Flags: bit 0 (pedal power balance, 1B) + bit 5 (crank revs, 4B) = 0x0021
    const buf = new ArrayBuffer(9);
    const dv = new DataView(buf);
    dv.setUint16(0, 0x0021, true);
    dv.setInt16(2, 275, true); // 275 W
    dv.setUint8(4, 100); // 50% balance
    dv.setUint16(5, 42, true); // crank revs
    dv.setUint16(7, 2048, true); // last crank event time

    const parsed = parseCyclingPowerMeasurement(dv)!;
    expect(parsed.powerW).toBe(275);
    expect(parsed.crankRevs).toBe(42);
    expect(parsed.lastCrankEventTime).toBe(2048);

    // At 60 rpm (1 rev / 1.0 s) with 4 Hz notifications (250 ms apart), 3 identical packets arrive before next rev
    let state = computeCrankCadenceRpm(null, 42, 2048, 1000).next;
    for (const t of [1250, 1500, 1750]) {
      const stale = computeCrankCadenceRpm(state, 42, 2048, t);
      expect(stale.rpm).toBeNull(); // must not flicker to 0 rpm between pedal strokes
      state = stale.next;
    }
    const nextRev = computeCrankCadenceRpm(state, 43, 3072, 2000);
    expect(nextRev.rpm).toBeCloseTo(60, 1);

    // After 2.5 s with no new crank revolutions, cadence drops cleanly to 0 rpm
    const stopped = computeCrankCadenceRpm(nextRev.next, 43, 3072, 4600);
    expect(stopped.rpm).toBe(0);
  });

  it('encodes FTMS Control Point commands (Request Control, Start, ERG Target Power, SIM Params)', () => {
    expect(Array.from(encodeRequestControl())).toEqual([0x00]);
    expect(Array.from(encodeStartOrResume())).toEqual([0x07]);

    const erg = encodeSetTargetPower(285);
    const ergDv = new DataView(erg.buffer);
    expect(ergDv.getUint8(0)).toBe(0x05);
    expect(ergDv.getInt16(1, true)).toBe(285);

    const sim = encodeSetSimulationParams(3.5, 5.25, 0.004, 0.21);
    const simDv = new DataView(sim.buffer);
    expect(simDv.getUint8(0)).toBe(0x11);
    expect(simDv.getInt16(1, true)).toBe(3500); // 3.500 m/s headwind
    expect(simDv.getInt16(3, true)).toBe(525); // +5.25% grade
    expect(simDv.getUint8(5)).toBe(40); // Crr = 0.0040
    expect(simDv.getUint8(6)).toBe(21); // Cw = 0.21 kg/m
  });
});
