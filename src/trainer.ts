/**
 * Web Bluetooth FTMS (0x1826) + Cycling Power (0x1818) client for smart trainers
 * (e.g. Wahoo KICKR CORE) and BLE power meters (e.g. 4iiii PRECISION).
 *
 * Supports:
 * - Live power (W) & cadence (rpm) telemetry via FTMS Indoor Bike Data (0x2AD2)
 *   with automatic fallback/supplement from Cycling Power Measurement (0x2A63).
 * - Power-only meters (4iiii, etc.) via Cycling Power Service (0x1818) with
 *   `hasControl = false` (no ERG/SIM resistance control; rider matches target W).
 * - ERG mode (FTMS trainers): Control Point Set Target Power (0x05).
 * - SIM (road-feel) mode (FTMS trainers): Control Point Set Indoor Bike Simulation Parameters (0x11)
 *   sending live road grade, apparent headwind, Crr, and drafted aerodynamic drag (Cw).
 */

export const FTMS_SERVICE_UUID = 0x1826;
export const FTMS_INDOOR_BIKE_DATA_UUID = 0x2ad2;
export const FTMS_CONTROL_POINT_UUID = 0x2ad9;

export const CYCLING_POWER_SERVICE_UUID = 0x1818;
export const CYCLING_POWER_MEASUREMENT_UUID = 0x2a63;

export type TrainerStatus = 'disconnected' | 'connecting' | 'connected' | 'unsupported';

export interface TrainerTelemetry {
  status: TrainerStatus;
  deviceName: string | null;
  powerW: number;
  cadenceRpm: number;
  speedKmh: number;
  hasControl: boolean;
  hasCadence: boolean;
  lastDataAtMs: number;
  error: string | null;
}

export interface IndoorBikeData {
  speedKmh?: number;
  cadenceRpm?: number;
  powerW?: number;
}

export interface CyclingPowerData {
  powerW: number;
  crankRevs?: number;
  lastCrankEventTime?: number; // 1/1024 s ticks (uint16)
}

export interface CrankState {
  revs: number;
  eventTime: number;
  staleTicks: number;
  lastChangeMs?: number;
}

// Minimal Web Bluetooth type subset so tsconfig works cleanly without extra @types packages
interface BleCharacteristic extends EventTarget {
  readonly value?: DataView;
  startNotifications(): Promise<BleCharacteristic>;
  stopNotifications(): Promise<BleCharacteristic>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  readonly properties?: { writeWithoutResponse: boolean };
  writeValue?(value: BufferSource): Promise<void>;
}

interface BleService {
  getCharacteristic(uuid: number | string): Promise<BleCharacteristic>;
}

interface BleGattServer {
  readonly connected: boolean;
  connect(): Promise<BleGattServer>;
  disconnect(): void;
  getPrimaryService(uuid: number | string): Promise<BleService>;
}

interface BleDevice extends EventTarget {
  readonly name?: string;
  readonly gatt?: BleGattServer;
}

interface BleNavigator {
  requestDevice(options: {
    filters?: Array<{ services?: Array<number | string>; namePrefix?: string }>;
    optionalServices?: Array<number | string>;
  }): Promise<BleDevice>;
}

function getBluetooth(): BleNavigator | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & { bluetooth?: BleNavigator };
  return nav.bluetooth ?? null;
}

export function isWebBluetoothSupported(): boolean {
  return getBluetooth() !== null;
}

/**
 * Parse BLE FTMS Indoor Bike Data characteristic (0x2AD2) per Bluetooth SIG FTMS v1.0 spec.
 * Note: Bit 0 ("More Data") is inverted — when bit 0 == 0, Instantaneous Speed IS present.
 */
export function parseIndoorBikeData(dv: DataView): IndoorBikeData {
  if (dv.byteLength < 2) return {};
  const flags = dv.getUint16(0, true);
  let off = 2;
  const out: IndoorBikeData = {};

  // Bit 0 == 0 -> Instantaneous Speed present (uint16, 0.01 km/h)
  if ((flags & 0x0001) === 0 && off + 2 <= dv.byteLength) {
    out.speedKmh = dv.getUint16(off, true) * 0.01;
    off += 2;
  }
  // Bit 1 -> Average Speed (uint16)
  if ((flags & 0x0002) !== 0) off += 2;
  // Bit 2 -> Instantaneous Cadence (uint16, 0.5 rpm)
  if ((flags & 0x0004) !== 0 && off + 2 <= dv.byteLength) {
    out.cadenceRpm = dv.getUint16(off, true) * 0.5;
    off += 2;
  }
  // Bit 3 -> Average Cadence (uint16)
  if ((flags & 0x0008) !== 0) off += 2;
  // Bit 4 -> Total Distance (uint24)
  if ((flags & 0x0010) !== 0) off += 3;
  // Bit 5 -> Resistance Level (sint16)
  if ((flags & 0x0020) !== 0) off += 2;
  // Bit 6 -> Instantaneous Power (sint16, 1 W)
  if ((flags & 0x0040) !== 0 && off + 2 <= dv.byteLength) {
    out.powerW = Math.max(0, dv.getInt16(off, true));
    off += 2;
  }

  return out;
}

/**
 * Parse BLE Cycling Power Measurement characteristic (0x2A63) per Bluetooth SIG CPS spec.
 */
export function parseCyclingPowerMeasurement(dv: DataView): CyclingPowerData | null {
  if (dv.byteLength < 4) return null;
  const flags = dv.getUint16(0, true);
  const powerW = Math.max(0, dv.getInt16(2, true));
  let off = 4;

  // Bit 0: Pedal Power Balance (uint8)
  if ((flags & 0x0001) !== 0) off += 1;
  // Bit 2: Accumulated Torque (uint16)
  if ((flags & 0x0004) !== 0) off += 2;
  // Bit 4: Wheel Revolution Data (uint32 + uint16)
  if ((flags & 0x0010) !== 0) off += 6;

  // Bit 5: Crank Revolution Data (uint16 cumulative revs + uint16 last event time in 1/1024 s)
  if ((flags & 0x0020) !== 0 && off + 4 <= dv.byteLength) {
    const crankRevs = dv.getUint16(off, true);
    const lastCrankEventTime = dv.getUint16(off + 2, true);
    return { powerW, crankRevs, lastCrankEventTime };
  }
  return { powerW };
}

/** Compute instantaneous cadence (rpm) from consecutive CPS crank revolution readings (handles uint16 wraparound). */
export function computeCrankCadenceRpm(
  prev: CrankState | null,
  crankRevs: number,
  eventTime: number,
  nowMs?: number,
): { rpm: number | null; next: CrankState } {
  if (!prev) {
    return { rpm: null, next: { revs: crankRevs, eventTime, staleTicks: 0, lastChangeMs: nowMs } };
  }
  const dRevs = (crankRevs - prev.revs + 0x10000) & 0xffff;
  const dTime = (eventTime - prev.eventTime + 0x10000) & 0xffff;
  if (dRevs === 0 || dTime === 0) {
    const stale = prev.staleTicks + 1;
    // High-rate power meters (e.g. 4iiii at 4 Hz) emit several identical crank packets
    // between low-cadence revolutions; when timestamps are available, wait 2.5 s before zeroing.
    const isStopped =
      nowMs !== undefined && prev.lastChangeMs !== undefined
        ? nowMs - prev.lastChangeMs >= 2500
        : stale >= 3;
    return {
      rpm: isStopped ? 0 : null,
      next: { revs: crankRevs, eventTime, staleTicks: stale, lastChangeMs: prev.lastChangeMs },
    };
  }
  const dtSec = dTime / 1024;
  const rpm = Math.max(0, Math.min(200, (dRevs / dtSec) * 60));
  return { rpm, next: { revs: crankRevs, eventTime, staleTicks: 0, lastChangeMs: nowMs } };
}

/** FTMS Control Point (0x2AD9) OpCode 0x00: Request Control. */
export function encodeRequestControl(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0x00]);
}

/** FTMS Control Point (0x2AD9) OpCode 0x07: Start or Resume. */
export function encodeStartOrResume(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0x07]);
}

/** FTMS Control Point (0x2AD9) OpCode 0x05: Set Target Power (ERG mode, watts). */
export function encodeSetTargetPower(watts: number): Uint8Array<ArrayBuffer> {
  const clamped = Math.max(0, Math.min(1500, Math.round(watts)));
  const buf = new ArrayBuffer(3);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x05);
  dv.setInt16(1, clamped, true);
  return new Uint8Array(buf);
}

/**
 * FTMS Control Point (0x2AD9) OpCode 0x11: Set Indoor Bike Simulation Parameters (SIM mode).
 * - windSpeedMs: apparent headwind (m/s, positive = headwind), encoded in 0.001 m/s (sint16)
 * - gradePct: road grade in percent (e.g. 5.0 for +5%), encoded in 0.01% (sint16)
 * - crr: rolling resistance coefficient (e.g. 0.004), encoded in 0.0001 (uint8)
 * - cwKgPerM: wind resistance coefficient 0.5 * rho * CdA_eff (kg/m), encoded in 0.01 kg/m (uint8)
 */
export function encodeSetSimulationParams(
  windSpeedMs: number,
  gradePct: number,
  crr: number,
  cwKgPerM: number,
): Uint8Array<ArrayBuffer> {
  const windRaw = Math.max(-32768, Math.min(32767, Math.round(windSpeedMs * 1000)));
  const gradeRaw = Math.max(-4000, Math.min(4000, Math.round(gradePct * 100)));
  const crrRaw = Math.max(0, Math.min(255, Math.round(crr * 10000)));
  const cwRaw = Math.max(0, Math.min(255, Math.round(cwKgPerM * 100)));

  const buf = new ArrayBuffer(7);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x11);
  dv.setInt16(1, windRaw, true);
  dv.setInt16(3, gradeRaw, true);
  dv.setUint8(5, crrRaw);
  dv.setUint8(6, cwRaw);
  return new Uint8Array(buf);
}

const CLICK_SERVICE = '00000001-19ca-4651-86e5-fa29dcdd09d1';
const CLICK_BUTTONS = '00000002-19ca-4651-86e5-fa29dcdd09d1';
const CLICK_COMMAND = '00000003-19ca-4651-86e5-fa29dcdd09d1';
const CLICK_REPLY = '00000004-19ca-4651-86e5-fa29dcdd09d1';

export class ZwiftClick {
  private device: BleDevice | null = null;
  private buttons: BleCharacteristic | null = null;
  private held = 0;
  private readonly shift: (direction: 1 | -1) => void;
  private readonly report: (status: TrainerStatus, error?: string) => void;
  private status: TrainerStatus = 'disconnected';

  constructor(shift: ZwiftClick['shift'], report: ZwiftClick['report']) {
    this.shift = shift;
    this.report = report;
  }

  public async toggle(): Promise<void> {
    if (this.status === 'connecting') return;
    if (this.device) {
      this.disconnect();
      return;
    }
    const bt = getBluetooth();
    if (!bt) return this.report('unsupported', 'Web Bluetooth unavailable');
    this.status = 'connecting';
    this.report(this.status);
    try {
      const device = await bt.requestDevice({
        filters: [{ namePrefix: 'Zwift Click' }, { services: [CLICK_SERVICE] }],
        optionalServices: [CLICK_SERVICE],
      });
      this.device = device;
      if (!device.gatt) throw new Error('Click GATT unavailable');
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(CLICK_SERVICE);
      this.buttons = await service.getCharacteristic(CLICK_BUTTONS);
      const reply = await service.getCharacteristic(CLICK_REPLY);
      const command = await service.getCharacteristic(CLICK_COMMAND);
      await this.buttons.startNotifications();
      await reply.startNotifications();
      const hello = new TextEncoder().encode('RideOn');
      if (command.properties?.writeWithoutResponse && command.writeValueWithoutResponse) {
        await command.writeValueWithoutResponse(hello);
      } else if (command.writeValueWithResponse) {
        await command.writeValueWithResponse(hello);
      } else {
        throw new Error('Click command characteristic is not writable');
      }
      if (!server.connected) throw new Error('Click disconnected during pairing');
      device.addEventListener('gattserverdisconnected', this.onDisconnect);
      this.buttons.addEventListener('characteristicvaluechanged', this.onButtons);
      this.status = 'connected';
      this.report(this.status);
    } catch (error) {
      const cancelled = !this.device && error instanceof DOMException && error.name === 'NotFoundError';
      this.disconnect(cancelled ? undefined : error instanceof Error ? error.message : String(error));
    }
  }

  private readonly onDisconnect = () => this.disconnect('Click disconnected');

  private disconnect(error?: string): void {
    this.device?.removeEventListener('gattserverdisconnected', this.onDisconnect);
    this.buttons?.removeEventListener('characteristicvaluechanged', this.onButtons);
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.device = null;
    this.buttons = null;
    this.held = 0;
    this.status = 'disconnected';
    this.report(this.status, error);
  }

  private readonly onButtons = (): void => {
    const data = this.buttons?.value;
    if (!data || data.byteLength < 5 || data.getUint8(0) !== 0x37 ||
        data.getUint8(1) !== 0x08 || data.getUint8(3) !== 0x10) return;
    // Original Click reports two active-low buttons, repeating the state while held.
    const plus = data.getUint8(2);
    const minus = data.getUint8(4);
    if (plus > 1 || minus > 1) return;
    const direction = minus - plus;
    if (direction !== this.held && (direction === 1 || direction === -1)) this.shift(direction);
    this.held = direction;
  };
}

const HEART_RATE_SERVICE = 0x180d;
const HEART_RATE_MEASUREMENT = 0x2a37;

export class HeartRateMonitor {
  private device: BleDevice | null = null;
  private measurement: BleCharacteristic | null = null;
  private connecting = false;
  private readonly report: (status: TrainerStatus, bpm?: number, error?: string) => void;

  constructor(report: HeartRateMonitor['report']) {
    this.report = report;
  }

  public async toggle(): Promise<void> {
    if (this.connecting) return;
    if (this.device) return this.disconnect();
    const bt = getBluetooth();
    if (!bt) return this.report('unsupported', undefined, 'Web Bluetooth unavailable');
    this.connecting = true;
    this.report('connecting');
    try {
      const device = await bt.requestDevice({
        filters: [{ services: [HEART_RATE_SERVICE] }, { namePrefix: 'Polar H9' }],
        optionalServices: [HEART_RATE_SERVICE],
      });
      this.device = device;
      if (!device.gatt) throw new Error('Heart rate sensor GATT unavailable');
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(HEART_RATE_SERVICE);
      this.measurement = await service.getCharacteristic(HEART_RATE_MEASUREMENT);
      await this.measurement.startNotifications();
      if (!server.connected) throw new Error('Sensor disconnected during pairing');
      device.addEventListener('gattserverdisconnected', this.onDisconnect);
      this.measurement.addEventListener('characteristicvaluechanged', this.onMeasurement);
      this.report('connected');
    } catch (error) {
      const cancelled = !this.device && error instanceof DOMException && error.name === 'NotFoundError';
      this.disconnect(cancelled ? undefined : error instanceof Error ? error.message : String(error));
    } finally {
      this.connecting = false;
    }
  }

  private readonly onMeasurement = (): void => {
    const data = this.measurement?.value;
    if (!data || data.byteLength < 2) return;
    const flags = data.getUint8(0);
    const wide = (flags & 1) !== 0;
    if (wide && data.byteLength < 3) return;
    // Bit 2 indicates contact detection support; bit 1 indicates skin contact.
    const noContact = (flags & 6) === 4;
    const bpm = wide ? data.getUint16(1, true) : data.getUint8(1);
    this.report('connected', noContact || bpm === 0 ? undefined : bpm);
  };

  private readonly onDisconnect = () => this.disconnect('Sensor disconnected');

  private disconnect(error?: string): void {
    this.device?.removeEventListener('gattserverdisconnected', this.onDisconnect);
    this.measurement?.removeEventListener('characteristicvaluechanged', this.onMeasurement);
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.device = null;
    this.measurement = null;
    this.report('disconnected', undefined, error);
  }
}

export const NEUTRAL_GEAR = 9;

export class SmartTrainer {
  private gear = NEUTRAL_GEAR;

  public get virtualGear(): number {
    return this.gear;
  }

  public shift(direction: 1 | -1): void {
    if (!this.isConnected || !this.state.hasControl) return;
    this.gear = Math.max(1, Math.min(17, this.gear + direction));
  }

  private readonly state: TrainerTelemetry = {
    status: isWebBluetoothSupported() ? 'disconnected' : 'unsupported',
    deviceName: null,
    powerW: 0,
    cadenceRpm: 0,
    speedKmh: 0,
    hasControl: false,
    hasCadence: false,
    lastDataAtMs: 0,
    error: null,
  };

  private device: BleDevice | null = null;
  private controlPoint: BleCharacteristic | null = null;
  private indoorBikeChar: BleCharacteristic | null = null;
  private cyclingPowerChar: BleCharacteristic | null = null;
  private crankState: CrankState | null = null;
  private hasFtmsCadence = false;

  // Serialized BLE write queue to avoid "GATT operation already in progress"
  private writing = false;
  private pendingWrite: Uint8Array<ArrayBuffer> | null = null;
  private lastCommandAtMs = 0;
  private lastErgW = -999;
  private lastSimKey = '';

  private readonly listeners = new Set<(t: TrainerTelemetry) => void>();

  public get telemetry(): Readonly<TrainerTelemetry> {
    return this.state;
  }

  public get isConnected(): boolean {
    return this.state.status === 'connected';
  }

  public subscribe(fn: (t: TrainerTelemetry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.state);
  }

  public async connect(): Promise<boolean> {
    const bt = getBluetooth();
    if (!bt) {
      this.state.status = 'unsupported';
      this.state.error = 'Web Bluetooth requires Chrome or Edge over HTTPS / localhost.';
      this.emit();
      return false;
    }

    if (this.state.status === 'connecting') return false;
    this.state.status = 'connecting';
    this.state.error = null;
    this.emit();

    try {
      const device = await bt.requestDevice({
        filters: [
          { services: [FTMS_SERVICE_UUID] },
          { services: [CYCLING_POWER_SERVICE_UUID] },
          { namePrefix: 'KICKR' },
          { namePrefix: 'Wahoo' },
          { namePrefix: '4iiii' },
          // Some devices expose FTMS or Cycling Power only after connection.
          { namePrefix: 'Tacx' },
          { namePrefix: 'Elite' },
          { namePrefix: 'DIRETO' },
          { namePrefix: 'SUITO' },
          { namePrefix: 'JUSTO' },
          { namePrefix: 'Zwift Hub' },
          { namePrefix: 'JetBlack' },
          { namePrefix: 'Assioma' },
          { namePrefix: 'Rally' },
          { namePrefix: 'Vector 3' },
          { namePrefix: 'Stages' },
          { namePrefix: 'Quarq' },
        ],
        optionalServices: [FTMS_SERVICE_UUID, CYCLING_POWER_SERVICE_UUID],
      });

      this.device = device;
      this.state.deviceName = device.name || 'Power Sensor';
      this.state.hasControl = false;
      this.state.hasCadence = false;
      device.addEventListener('gattserverdisconnected', this.onDisconnected);

      const server = await device.gatt!.connect();

      // 1. Subscribe to FTMS (0x1826) for Indoor Bike Data + Control Point
      try {
        const ftms = await server.getPrimaryService(FTMS_SERVICE_UUID);
        try {
          const bikeChar = await ftms.getCharacteristic(FTMS_INDOOR_BIKE_DATA_UUID);
          bikeChar.addEventListener('characteristicvaluechanged', this.onIndoorBikeData);
          await bikeChar.startNotifications();
          this.indoorBikeChar = bikeChar;
        } catch {
          // Some power-only devices omit 0x2AD2
        }

        try {
          const cp = await ftms.getCharacteristic(FTMS_CONTROL_POINT_UUID);
          try {
            await cp.startNotifications();
          } catch {
            // Indications optional if trainer doesn't expose CCCD
          }
          this.controlPoint = cp;
          await this.writeImmediate(encodeRequestControl());
          await this.writeImmediate(encodeStartOrResume());
          this.state.hasControl = true;
        } catch {
          this.state.hasControl = false;
        }
      } catch {
        // Fallback to Cycling Power Service only (e.g. 4iiii power meter)
      }

      // 2. Also subscribe to Cycling Power Service (0x1818) if FTMS bike data wasn't available
      if (!this.indoorBikeChar) {
        try {
          const cps = await server.getPrimaryService(CYCLING_POWER_SERVICE_UUID);
          const cpChar = await cps.getCharacteristic(CYCLING_POWER_MEASUREMENT_UUID);
          cpChar.addEventListener('characteristicvaluechanged', this.onCyclingPower);
          await cpChar.startNotifications();
          this.cyclingPowerChar = cpChar;
        } catch {
          // Neither telemetry characteristic available
        }
      }

      if (!this.indoorBikeChar && !this.cyclingPowerChar) {
        if (server.connected) server.disconnect();
        throw new Error('Device does not expose Cycling Power or FTMS telemetry.');
      }

      this.state.status = 'connected';
      this.state.lastDataAtMs = performance.now();
      this.lastErgW = -999;
      this.lastSimKey = '';
      this.emit();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.status = 'disconnected';
      // Don't show an error banner if user simply cancelled the Bluetooth picker
      this.state.error = msg.toLowerCase().includes('cancel') ? null : msg;
      this.cleanupRefs();
      this.emit();
      return false;
    }
  }

  public disconnect(): void {
    const gatt = this.device?.gatt;
    this.cleanupRefs();
    if (gatt?.connected) {
      try {
        gatt.disconnect();
      } catch {
        // ignore
      }
    }
    this.state.status = isWebBluetoothSupported() ? 'disconnected' : 'unsupported';
    this.state.deviceName = null;
    this.state.hasControl = false;
    this.state.hasCadence = false;
    this.state.powerW = 0;
    this.state.cadenceRpm = 0;
    this.state.speedKmh = 0;
    this.emit();
  }

  /** Send ERG target wattage to KICKR CORE (rate-limited to ~1.5 Hz and >= 2 W delta). */
  public setErgPower(watts: number, nowMs = performance.now()): void {
    if (!this.isConnected || !this.state.hasControl || !this.controlPoint) return;
    const target = Math.max(0, Math.min(1200, Math.round(watts)));
    if (Math.abs(target - this.lastErgW) < 2 && nowMs - this.lastCommandAtMs < 2500) return;
    if (nowMs - this.lastCommandAtMs < 650) return;
    this.lastErgW = target;
    this.lastSimKey = '';
    this.lastCommandAtMs = nowMs;
    this.enqueueWrite(encodeSetTargetPower(target));
  }

  /** Send SIM road-feel parameters (grade, apparent headwind, Crr, drafted Cw) to KICKR CORE. */
  public setSimulationParams(
    windSpeedMs: number,
    gradePct: number,
    crr: number,
    cwKgPerM: number,
    nowMs = performance.now(),
  ): void {
    if (!this.isConnected || !this.state.hasControl || !this.controlPoint) return;
    // Approximate a gear change on a single Cog with a trainer-only grade offset.
    gradePct += (this.gear - NEUTRAL_GEAR) * 0.5;
    const key = `${Math.round(windSpeedMs * 2)}|${Math.round(gradePct * 10)}|${Math.round(cwKgPerM * 50)}`;
    if (key === this.lastSimKey && nowMs - this.lastCommandAtMs < 2500) return;
    if (nowMs - this.lastCommandAtMs < 650) return;
    this.lastSimKey = key;
    this.lastErgW = -999;
    this.lastCommandAtMs = nowMs;
    this.enqueueWrite(encodeSetSimulationParams(windSpeedMs, gradePct, crr, cwKgPerM));
  }

  private async writeImmediate(payload: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!this.controlPoint) return;
    if (this.controlPoint.writeValueWithResponse) {
      await this.controlPoint.writeValueWithResponse(payload);
    } else if (this.controlPoint.writeValue) {
      await this.controlPoint.writeValue(payload);
    }
  }

  private enqueueWrite(payload: Uint8Array<ArrayBuffer>): void {
    this.pendingWrite = payload;
    if (!this.writing) void this.drainWriteQueue();
  }

  private async drainWriteQueue(): Promise<void> {
    this.writing = true;
    while (this.pendingWrite && this.controlPoint && this.isConnected) {
      const next = this.pendingWrite;
      this.pendingWrite = null;
      try {
        await this.writeImmediate(next);
      } catch {
        // Ignore transient GATT busy errors; next periodic update will retry
      }
    }
    this.writing = false;
  }

  private readonly onIndoorBikeData = (e: Event): void => {
    const ch = e.target as BleCharacteristic | null;
    if (!ch?.value) return;
    const parsed = parseIndoorBikeData(ch.value);
    if (parsed.powerW !== undefined) this.state.powerW = parsed.powerW;
    if (parsed.cadenceRpm !== undefined) {
      this.state.cadenceRpm = parsed.cadenceRpm;
      this.hasFtmsCadence = true;
      this.state.hasCadence = true;
    }
    if (parsed.speedKmh !== undefined) this.state.speedKmh = parsed.speedKmh;
    this.state.lastDataAtMs = performance.now();
    this.emit();
  };

  private readonly onCyclingPower = (e: Event): void => {
    const ch = e.target as BleCharacteristic | null;
    if (!ch?.value) return;
    const parsed = parseCyclingPowerMeasurement(ch.value);
    if (!parsed) return;
    const nowMs = performance.now();
    this.state.powerW = parsed.powerW;
    if (!this.hasFtmsCadence && parsed.crankRevs !== undefined && parsed.lastCrankEventTime !== undefined) {
      this.state.hasCadence = true;
      const res = computeCrankCadenceRpm(this.crankState, parsed.crankRevs, parsed.lastCrankEventTime, nowMs);
      this.crankState = res.next;
      if (res.rpm !== null) this.state.cadenceRpm = res.rpm;
    }
    this.state.lastDataAtMs = nowMs;
    this.emit();
  };

  private readonly onDisconnected = (): void => {
    this.cleanupRefs();
    this.state.status = 'disconnected';
    this.state.hasControl = false;
    this.state.hasCadence = false;
    this.state.powerW = 0;
    this.state.cadenceRpm = 0;
    this.state.speedKmh = 0;
    this.emit();
  };

  private cleanupRefs(): void {
    this.gear = NEUTRAL_GEAR;
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this.onDisconnected);
      this.device = null;
    }
    if (this.indoorBikeChar) {
      this.indoorBikeChar.removeEventListener('characteristicvaluechanged', this.onIndoorBikeData);
      this.indoorBikeChar = null;
    }
    if (this.cyclingPowerChar) {
      this.cyclingPowerChar.removeEventListener('characteristicvaluechanged', this.onCyclingPower);
      this.cyclingPowerChar = null;
    }
    this.controlPoint = null;
    this.pendingWrite = null;
    this.crankState = null;
    this.hasFtmsCadence = false;
  }
}
