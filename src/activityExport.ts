import { ridePowerW, type PelotonSim } from './peloton.ts';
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
  powerW?: number;
  cadenceRpm: number;
  heartRateBpm?: number;
}

export interface FitExportMeta {
  name?: string;
  creatorName?: string;
}

/** FIT epoch: 1989-12-31T00:00:00Z in Unix seconds. */
const FIT_EPOCH_OFFSET_SEC = 631065600;
const SEMICIRCLES_PER_DEG = 2147483648 / 180;

// FIT global message numbers
const MESG_FILE_ID = 0;
const MESG_SPORT = 12;
const MESG_SESSION = 18;
const MESG_LAP = 19;
const MESG_RECORD = 20;
const MESG_EVENT = 21;
const MESG_DEVICE_INFO = 23;
const MESG_ACTIVITY = 34;

// FIT base type numbers
const BASE_ENUM = 0x00;
const BASE_UINT8 = 0x02;
const BASE_UINT16 = 0x84;
const BASE_SINT32 = 0x85;
const BASE_UINT32 = 0x86;
const BASE_STRING = 0x07;
const BASE_UINT32Z = 0x8c;

// FIT enum constants
const FILE_TYPE_ACTIVITY = 4;
const MANUFACTURER_DEVELOPMENT = 255;
const SPORT_CYCLING = 2;
const SUB_SPORT_VIRTUAL_ACTIVITY = 58;
const EVENT_TIMER = 0;
const EVENT_LAP = 9;
const EVENT_ACTIVITY = 26;
const EVENT_TYPE_START = 0;
const EVENT_TYPE_STOP = 1;
const EVENT_TYPE_STOP_ALL = 4;
const LAP_TRIGGER_SESSION_END = 7;
const SESSION_TRIGGER_ACTIVITY_END = 0;
const ACTIVITY_TYPE_MANUAL = 0;

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

/** Official Garmin FIT CRC-16 checksum over bytes[start..end). */
export function fitCrc16(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    let tmp = CRC_TABLE[crc & 0x0f];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[b & 0x0f];
    tmp = CRC_TABLE[crc & 0x0f];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[(b >> 4) & 0x0f];
  }
  return crc & 0xffff;
}

interface FitFieldDef {
  num: number;
  size: number;
  baseType: number;
}

class FitByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.len + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  public u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  public u16(v: number): void {
    this.ensure(2);
    const n = v >>> 0;
    this.buf[this.len++] = n & 0xff;
    this.buf[this.len++] = (n >>> 8) & 0xff;
  }

  public u32(v: number): void {
    this.ensure(4);
    const n = v >>> 0;
    this.buf[this.len++] = n & 0xff;
    this.buf[this.len++] = (n >>> 8) & 0xff;
    this.buf[this.len++] = (n >>> 16) & 0xff;
    this.buf[this.len++] = (n >>> 24) & 0xff;
  }

  public i32(v: number): void {
    this.u32(v | 0);
  }

  public fixedString(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  public defineMessage(localNum: number, globalNum: number, fields: readonly FitFieldDef[]): void {
    this.u8(0x40 | (localNum & 0x0f));
    this.u8(0); // reserved
    this.u8(0); // little-endian architecture
    this.u16(globalNum);
    this.u8(fields.length);
    for (const f of fields) {
      this.u8(f.num);
      this.u8(f.size);
      this.u8(f.baseType);
    }
  }

  public startDataMessage(localNum: number): void {
    this.u8(localNum & 0x0f);
  }

  public toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function encodeNullTerminatedUtf8(text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded);
  out[encoded.length] = 0;
  return out;
}

function toFitTimestamp(unixMs: number): number {
  return Math.max(0, Math.round(unixMs / 1000) - FIT_EPOCH_OFFSET_SEC);
}

function toSemicircles(deg: number): number {
  return Math.round(deg * SEMICIRCLES_PER_DEG);
}

function encodeAltitudeU16(eleM: number): number {
  return Math.max(0, Math.min(0xfffe, Math.round((eleM + 500) * 5)));
}

function encodeAltitudeU32(eleM: number): number {
  return Math.max(0, Math.min(0xfffffffe, Math.round((eleM + 500) * 5)));
}

function encodeSpeedU16(speedMs: number): number {
  return Math.max(0, Math.min(0xfffe, Math.round(speedMs * 1000)));
}

function encodeSpeedU32(speedMs: number): number {
  return Math.max(0, Math.min(0xfffffffe, Math.round(speedMs * 1000)));
}

/**
 * Records 1 Hz player telemetry during a ride and exports a standard Garmin/Strava-compatible
 * FIT (.fit) Virtual Ride with GPS, elevation, distance, speed, cadence, power and optional heart rate.
 */
export class ActivityRecorder {
  private readonly points: ActivityPoint[] = [];
  private readonly sample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };
  private startEpochMs: number | null = null;
  private lastSampleRideSec = -Infinity;
  private measuredPowerOnly = false;
  private powerSumW = 0;
  private powerSamples = 0;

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
    this.measuredPowerOnly = false;
    this.powerSumW = 0;
    this.powerSamples = 0;
  }

  public addPowerSample(watts: number): void {
    this.powerSumW += watts;
    this.powerSamples++;
  }

  /** Call once per frame or tick; appends a 1 Hz trackpoint from Main Start ('chaingang') to finish. */
  public record(sim: PelotonSim, nowEpochMs = Date.now(), heartRateBpm?: number, powerSensorConnected = false): void {
    const p = sim.player;
    if (p.phase === 'assembly' || p.phase === 'warmup') {
      if (this.points.length || this.measuredPowerOnly || this.powerSamples) this.reset();
      return;
    }
    if (!this.measuredPowerOnly && ((powerSensorConnected && p.phase === 'chaingang') || this.powerSamples > 0)) {
      // A late pairing must not mix earlier virtual watts with measured effort.
      this.measuredPowerOnly = true;
      for (const point of this.points) point.powerW = undefined;
    }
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

    let powerW: number | undefined;
    if (this.powerSamples) powerW = Math.round(this.powerSumW / this.powerSamples);
    else if (!this.measuredPowerOnly) powerW = Math.max(0, Math.round(ridePowerW(sim)));
    this.powerSumW = 0;
    this.powerSamples = 0;

    this.points.push({
      timeMs,
      lat,
      lon,
      eleM: this.sample.ele,
      distM: sim.playerDistM,
      speedMs: p.speed,
      powerW,
      cadenceRpm: Math.max(0, Math.min(254, Math.round(p.cadenceRpm))),
      heartRateBpm,
    });
  }

  /** Serialize the recorded activity to a Strava / Garmin Connect / Intervals.icu Virtual Ride .fit binary. */
  public toFitBytes(meta?: FitExportMeta): Uint8Array {
    return buildFitFile(this.points, meta);
  }
}

// FIT heart rate is uint8; 0xff marks missing or unrepresentable measurements.
function encodeHeartRate(bpm?: number): number {
  return bpm !== undefined && Number.isInteger(bpm) && bpm > 0 && bpm < 255 ? bpm : 0xff;
}

/**
 * Build a Garmin FIT Activity binary (.fit) tagged with sport=cycling (2) and
 * sub_sport=virtual_activity (58) so Strava imports it directly as a Virtual Ride.
 */
export function buildFitFile(points: readonly ActivityPoint[], meta?: FitExportMeta): Uint8Array {
  if (points.length === 0) {
    throw new Error('Cannot export an empty activity.');
  }

  const first = points[0];
  const last = points[points.length - 1];
  const startFitTime = toFitTimestamp(first.timeMs);
  const endFitTime = Math.max(startFitTime, toFitTimestamp(last.timeMs));
  const totalTimeSec = Math.max(1, (last.timeMs - first.timeMs) / 1000);
  const totalDistM = Math.max(0, last.distM - first.distM);

  let maxSpeed = 0;
  let sumPower = 0;
  let powerSamples = 0;
  let maxPower = 0;
  let sumCad = 0;
  let maxCad = 0;
  let cadSamples = 0;
  let sumHr = 0;
  let maxHr = 0;
  let hrSamples = 0;
  let energyJ = 0;

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt.speedMs > maxSpeed) maxSpeed = pt.speedMs;
    if (pt.powerW !== undefined) {
      sumPower += pt.powerW;
      powerSamples++;
      if (pt.powerW > maxPower) maxPower = pt.powerW;
      if (i > 0) {
        const dt = Math.max(0, (pt.timeMs - points[i - 1].timeMs) / 1000);
        energyJ += pt.powerW * dt;
      }
    }
    if (pt.cadenceRpm > 0) {
      sumCad += pt.cadenceRpm;
      cadSamples++;
    }
    if (pt.cadenceRpm > maxCad) maxCad = pt.cadenceRpm;
    const hr = encodeHeartRate(pt.heartRateBpm);
    if (hr !== 0xff) {
      sumHr += hr;
      maxHr = Math.max(maxHr, hr);
      hrSamples++;
    }
  }

  const avgPower = powerSamples ? Math.min(0xfffe, Math.round(sumPower / powerSamples)) : 0xffff;
  const maxPowerClamped = powerSamples ? Math.min(0xfffe, Math.round(maxPower)) : 0xffff;
  const avgCadence = cadSamples > 0 ? Math.min(254, Math.round(sumCad / cadSamples)) : 0;
  const maxCadence = Math.min(254, Math.round(maxCad));
  const avgHr = hrSamples > 0 ? Math.round(sumHr / hrSamples) : undefined;
  const avgSpeed = totalDistM / totalTimeSec;
  // Cycling gross efficiency ~24%: 1 kJ mechanical work ~= 1 kcal metabolic expenditure
  const calories = powerSamples ? Math.min(0xfffe, Math.round(energyJ / 1000)) : 0xffff;
  const totalWorkJ = powerSamples ? Math.min(0xfffffffe, Math.round(energyJ)) : 0xffffffff;
  const totalTimeMs = Math.round(totalTimeSec * 1000);
  const totalDistCm = Math.round(totalDistM * 100);

  const creatorBytes = encodeNullTerminatedUtf8(meta?.creatorName ?? 'Onyva Virtual');
  const sportNameBytes = encodeNullTerminatedUtf8(meta?.name ?? 'Onyva Virtual Chaingang');

  const w = new FitByteWriter(512 + points.length * 40);

  // Local 0: file_id (mesg 0)
  w.defineMessage(0, MESG_FILE_ID, [
    { num: 0, size: 1, baseType: BASE_ENUM }, // type
    { num: 1, size: 2, baseType: BASE_UINT16 }, // manufacturer
    { num: 2, size: 2, baseType: BASE_UINT16 }, // product
    { num: 3, size: 4, baseType: BASE_UINT32Z }, // serial_number
    { num: 4, size: 4, baseType: BASE_UINT32 }, // time_created
    { num: 8, size: creatorBytes.length, baseType: BASE_STRING }, // product_name
  ]);
  w.startDataMessage(0);
  w.u8(FILE_TYPE_ACTIVITY);
  w.u16(MANUFACTURER_DEVELOPMENT);
  w.u16(1);
  w.u32(1);
  w.u32(startFitTime);
  w.fixedString(creatorBytes);

  // Local 1: device_info (mesg 23)
  w.defineMessage(1, MESG_DEVICE_INFO, [
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_UINT8 }, // device_index (0 = creator)
    { num: 2, size: 2, baseType: BASE_UINT16 }, // manufacturer
    { num: 4, size: 2, baseType: BASE_UINT16 }, // product
    { num: 5, size: 2, baseType: BASE_UINT16 }, // software_version (scale 100)
    { num: 27, size: creatorBytes.length, baseType: BASE_STRING }, // product_name
  ]);
  w.startDataMessage(1);
  w.u32(startFitTime);
  w.u8(0);
  w.u16(MANUFACTURER_DEVELOPMENT);
  w.u16(1);
  w.u16(100);
  w.fixedString(creatorBytes);

  // Local 2: sport (mesg 12)
  w.defineMessage(2, MESG_SPORT, [
    { num: 0, size: 1, baseType: BASE_ENUM }, // sport
    { num: 1, size: 1, baseType: BASE_ENUM }, // sub_sport
    { num: 3, size: sportNameBytes.length, baseType: BASE_STRING }, // name
  ]);
  w.startDataMessage(2);
  w.u8(SPORT_CYCLING);
  w.u8(SUB_SPORT_VIRTUAL_ACTIVITY);
  w.fixedString(sportNameBytes);

  // Local 3: event (mesg 21) — timer start
  w.defineMessage(3, MESG_EVENT, [
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_ENUM }, // event
    { num: 1, size: 1, baseType: BASE_ENUM }, // event_type
    { num: 4, size: 1, baseType: BASE_UINT8 }, // event_group
  ]);
  w.startDataMessage(3);
  w.u32(startFitTime);
  w.u8(EVENT_TIMER);
  w.u8(EVENT_TYPE_START);
  w.u8(0);

  // Local 4: record (mesg 20) — 1 Hz trackpoints
  w.defineMessage(4, MESG_RECORD, [
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 4, baseType: BASE_SINT32 }, // position_lat (semicircles)
    { num: 1, size: 4, baseType: BASE_SINT32 }, // position_long (semicircles)
    { num: 2, size: 2, baseType: BASE_UINT16 }, // altitude (scale 5, offset 500)
    ...(hrSamples ? [{ num: 3, size: 1, baseType: BASE_UINT8 }] : []), // heart_rate
    { num: 4, size: 1, baseType: BASE_UINT8 }, // cadence (rpm)
    { num: 5, size: 4, baseType: BASE_UINT32 }, // distance (scale 100, m)
    { num: 6, size: 2, baseType: BASE_UINT16 }, // speed (scale 1000, m/s)
    { num: 7, size: 2, baseType: BASE_UINT16 }, // power (watts)
    { num: 73, size: 4, baseType: BASE_UINT32 }, // enhanced_speed (scale 1000, m/s)
    { num: 78, size: 4, baseType: BASE_UINT32 }, // enhanced_altitude (scale 5, offset 500)
  ]);

  for (const pt of points) {
    const relDistCm = Math.round(Math.max(0, pt.distM - first.distM) * 100);
    w.startDataMessage(4);
    w.u32(toFitTimestamp(pt.timeMs));
    w.i32(toSemicircles(pt.lat));
    w.i32(toSemicircles(pt.lon));
    w.u16(encodeAltitudeU16(pt.eleM));
    if (hrSamples) w.u8(encodeHeartRate(pt.heartRateBpm));
    w.u8(Math.max(0, Math.min(254, Math.round(pt.cadenceRpm))));
    w.u32(relDistCm);
    w.u16(encodeSpeedU16(pt.speedMs));
    w.u16(pt.powerW === undefined ? 0xffff : Math.max(0, Math.min(0xfffe, Math.round(pt.powerW))));
    w.u32(encodeSpeedU32(pt.speedMs));
    w.u32(encodeAltitudeU32(pt.eleM));
  }

  // Timer stop_all event
  w.startDataMessage(3);
  w.u32(endFitTime);
  w.u8(EVENT_TIMER);
  w.u8(EVENT_TYPE_STOP_ALL);
  w.u8(0);

  // Local 5: lap (mesg 19)
  w.defineMessage(5, MESG_LAP, [
    { num: 254, size: 2, baseType: BASE_UINT16 }, // message_index
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_ENUM }, // event
    { num: 1, size: 1, baseType: BASE_ENUM }, // event_type
    { num: 2, size: 4, baseType: BASE_UINT32 }, // start_time
    { num: 3, size: 4, baseType: BASE_SINT32 }, // start_position_lat
    { num: 4, size: 4, baseType: BASE_SINT32 }, // start_position_long
    { num: 5, size: 4, baseType: BASE_SINT32 }, // end_position_lat
    { num: 6, size: 4, baseType: BASE_SINT32 }, // end_position_long
    { num: 7, size: 4, baseType: BASE_UINT32 }, // total_elapsed_time (scale 1000)
    { num: 8, size: 4, baseType: BASE_UINT32 }, // total_timer_time (scale 1000)
    { num: 9, size: 4, baseType: BASE_UINT32 }, // total_distance (scale 100)
    { num: 11, size: 2, baseType: BASE_UINT16 }, // total_calories
    { num: 13, size: 2, baseType: BASE_UINT16 }, // avg_speed (scale 1000)
    { num: 14, size: 2, baseType: BASE_UINT16 }, // max_speed (scale 1000)
    ...(hrSamples ? [
      { num: 15, size: 1, baseType: BASE_UINT8 }, // avg_heart_rate
      { num: 16, size: 1, baseType: BASE_UINT8 }, // max_heart_rate
    ] : []),
    { num: 17, size: 1, baseType: BASE_UINT8 }, // avg_cadence
    { num: 18, size: 1, baseType: BASE_UINT8 }, // max_cadence
    { num: 19, size: 2, baseType: BASE_UINT16 }, // avg_power
    { num: 20, size: 2, baseType: BASE_UINT16 }, // max_power
    { num: 24, size: 1, baseType: BASE_ENUM }, // lap_trigger
    { num: 25, size: 1, baseType: BASE_ENUM }, // sport
    { num: 39, size: 1, baseType: BASE_ENUM }, // sub_sport
  ]);
  w.startDataMessage(5);
  w.u16(0);
  w.u32(endFitTime);
  w.u8(EVENT_LAP);
  w.u8(EVENT_TYPE_STOP);
  w.u32(startFitTime);
  w.i32(toSemicircles(first.lat));
  w.i32(toSemicircles(first.lon));
  w.i32(toSemicircles(last.lat));
  w.i32(toSemicircles(last.lon));
  w.u32(totalTimeMs);
  w.u32(totalTimeMs);
  w.u32(totalDistCm);
  w.u16(calories);
  w.u16(encodeSpeedU16(avgSpeed));
  w.u16(encodeSpeedU16(maxSpeed));
  if (avgHr !== undefined) {
    w.u8(avgHr);
    w.u8(maxHr);
  }
  w.u8(avgCadence);
  w.u8(maxCadence);
  w.u16(avgPower);
  w.u16(maxPowerClamped);
  w.u8(LAP_TRIGGER_SESSION_END);
  w.u8(SPORT_CYCLING);
  w.u8(SUB_SPORT_VIRTUAL_ACTIVITY);

  // Local 6: session (mesg 18) — Strava reads sport + sub_sport here for Virtual Ride
  w.defineMessage(6, MESG_SESSION, [
    { num: 254, size: 2, baseType: BASE_UINT16 }, // message_index
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_ENUM }, // event
    { num: 1, size: 1, baseType: BASE_ENUM }, // event_type
    { num: 2, size: 4, baseType: BASE_UINT32 }, // start_time
    { num: 3, size: 4, baseType: BASE_SINT32 }, // start_position_lat
    { num: 4, size: 4, baseType: BASE_SINT32 }, // start_position_long
    { num: 5, size: 1, baseType: BASE_ENUM }, // sport
    { num: 6, size: 1, baseType: BASE_ENUM }, // sub_sport
    { num: 7, size: 4, baseType: BASE_UINT32 }, // total_elapsed_time (scale 1000)
    { num: 8, size: 4, baseType: BASE_UINT32 }, // total_timer_time (scale 1000)
    { num: 9, size: 4, baseType: BASE_UINT32 }, // total_distance (scale 100)
    { num: 11, size: 2, baseType: BASE_UINT16 }, // total_calories
    { num: 14, size: 2, baseType: BASE_UINT16 }, // avg_speed (scale 1000)
    { num: 15, size: 2, baseType: BASE_UINT16 }, // max_speed (scale 1000)
    ...(hrSamples ? [
      { num: 16, size: 1, baseType: BASE_UINT8 }, // avg_heart_rate
      { num: 17, size: 1, baseType: BASE_UINT8 }, // max_heart_rate
    ] : []),
    { num: 18, size: 1, baseType: BASE_UINT8 }, // avg_cadence
    { num: 19, size: 1, baseType: BASE_UINT8 }, // max_cadence
    { num: 20, size: 2, baseType: BASE_UINT16 }, // avg_power
    { num: 21, size: 2, baseType: BASE_UINT16 }, // max_power
    { num: 25, size: 2, baseType: BASE_UINT16 }, // first_lap_index
    { num: 26, size: 2, baseType: BASE_UINT16 }, // num_laps
    { num: 28, size: 1, baseType: BASE_ENUM }, // trigger
    { num: 48, size: 4, baseType: BASE_UINT32 }, // total_work (J)
  ]);
  w.startDataMessage(6);
  w.u16(0);
  w.u32(endFitTime);
  w.u8(EVENT_LAP);
  w.u8(EVENT_TYPE_STOP);
  w.u32(startFitTime);
  w.i32(toSemicircles(first.lat));
  w.i32(toSemicircles(first.lon));
  w.u8(SPORT_CYCLING);
  w.u8(SUB_SPORT_VIRTUAL_ACTIVITY);
  w.u32(totalTimeMs);
  w.u32(totalTimeMs);
  w.u32(totalDistCm);
  w.u16(calories);
  w.u16(encodeSpeedU16(avgSpeed));
  w.u16(encodeSpeedU16(maxSpeed));
  if (avgHr !== undefined) {
    w.u8(avgHr);
    w.u8(maxHr);
  }
  w.u8(avgCadence);
  w.u8(maxCadence);
  w.u16(avgPower);
  w.u16(maxPowerClamped);
  w.u16(0);
  w.u16(1);
  w.u8(SESSION_TRIGGER_ACTIVITY_END);
  w.u32(totalWorkJ);

  // Local 7: activity (mesg 34)
  const localTimestamp = Math.max(0, endFitTime - new Date(last.timeMs).getTimezoneOffset() * 60);
  w.defineMessage(7, MESG_ACTIVITY, [
    { num: 253, size: 4, baseType: BASE_UINT32 }, // timestamp
    { num: 0, size: 4, baseType: BASE_UINT32 }, // total_timer_time (scale 1000)
    { num: 1, size: 2, baseType: BASE_UINT16 }, // num_sessions
    { num: 2, size: 1, baseType: BASE_ENUM }, // type
    { num: 3, size: 1, baseType: BASE_ENUM }, // event
    { num: 4, size: 1, baseType: BASE_ENUM }, // event_type
    { num: 5, size: 4, baseType: BASE_UINT32 }, // local_timestamp
  ]);
  w.startDataMessage(7);
  w.u32(endFitTime);
  w.u32(totalTimeMs);
  w.u16(1);
  w.u8(ACTIVITY_TYPE_MANUAL);
  w.u8(EVENT_ACTIVITY);
  w.u8(EVENT_TYPE_STOP);
  w.u32(localTimestamp);

  const dataBytes = w.toUint8Array();
  const dataSize = dataBytes.length;

  // Assemble 14-byte FIT header + data records + 2-byte trailing CRC
  const out = new Uint8Array(14 + dataSize + 2);
  const view = new DataView(out.buffer);
  out[0] = 14; // header size
  out[1] = 0x10; // protocol version 1.0
  view.setUint16(2, 2160, true); // profile version 21.60
  view.setUint32(4, dataSize, true);
  out[8] = 0x2e; // '.'
  out[9] = 0x46; // 'F'
  out[10] = 0x49; // 'I'
  out[11] = 0x54; // 'T'
  view.setUint16(12, fitCrc16(out, 0, 12), true);

  out.set(dataBytes, 14);
  view.setUint16(14 + dataSize, fitCrc16(out, 14, 14 + dataSize), true);

  return out;
}

/** Trigger a browser download of the recorded FIT Virtual Ride activity file. */
export function downloadFitFile(bytes: Uint8Array, filename?: string): string {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const name = filename ?? `onyva-virtual-${stamp}.fit`;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/vnd.ant.fit' });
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
