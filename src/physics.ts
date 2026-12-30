export interface WindConfig {
  /** Wind speed in m/s. Weather settings are at 10 m; force calculations take local wind. */
  speedMs: number;
  /** Meteorological FROM direction in degrees (0 = N, 90 = E, 180 = S, 225 = SW, 270 = W). */
  fromDeg: number;
}

export interface RiderAeroConfig {
  /** Total system mass (rider + bike), kg. */
  massKg: number;
  /** Base aerodynamic drag area in open air, m^2. */
  baseCda: number;
  /** Rolling resistance coefficient. */
  crr: number;
}

export interface ApparentWind {
  headwind: number;
  /** Positive = wind blowing FROM the rider's right toward the left. */
  crosswindFromRight: number;
  airspeed: number;
  yawRad: number;
}

export interface DraftNeighbor {
  s: number;
  lateral: number;
  speed: number;
  /** Frontal-area / wake scale relative to an average rider (1.0). Typical range 0.80–1.25. */
  aeroScale?: number;
}

export const DEFAULT_WIND: WindConfig = {
  speedMs: 3.8, // ERA5 2015–2024 annual mean for Eindhoven/Veldhoven
  fromDeg: 225, // Prevailing SW wind
};

export const DEFAULT_RIDER_AERO: RiderAeroConfig = {
  massKg: 83, // 75 kg rider + 8 kg bike
  baseCda: 0.32,
  crr: 0.004,
};

export const AIR_DENSITY = 1.225; // kg/m^3
export const GRAVITY = 9.81; // m/s^2
export const DRIVETRAIN_EFF = 0.97;
export const CORNER_MU = 0.65;
export const PELOTON_CORNER_MU = 0.30;
export const MAX_DRAFT_REDUCTION = 0.48;

const DEG = Math.PI / 180;

// Neutral logarithmic wind profile over open ground (roughness length 3 cm).
const RIDER_WIND_FACTOR = Math.log(1.2 / 0.03) / Math.log(10 / 0.03);

export function riderWind(weather: WindConfig, exposure: number): WindConfig {
  return { speedMs: weather.speedMs * RIDER_WIND_FACTOR * exposure, fromDeg: weather.fromDeg };
}

/** Compute headwind, crosswind, apparent airspeed, and yaw angle for a rider. */
export function computeApparentWind(
  speedMs: number,
  headingRad: number,
  wind: WindConfig,
): ApparentWind {
  const fromRad = wind.fromDeg * DEG;
  const rel = fromRad - headingRad;
  const headwind = wind.speedMs * Math.cos(rel);
  const crosswindFromRight = wind.speedMs * Math.sin(rel);
  const vaLong = speedMs + headwind;
  const airspeed = Math.hypot(vaLong, crosswindFromRight);
  const yawRad = Math.atan2(crosswindFromRight, Math.max(0.5, vaLong));
  return { headwind, crosswindFromRight, airspeed, yawRad };
}

/**
 * Compute aerodynamic CdA reduction [0, MAX_DRAFT_REDUCTION] from nearby riders,
 * using a broad, fuzzy 2D turbulent wake aligned with the apparent wind vector
 * (plus a small trailing-wheel pressure-wave benefit when a rider sits close behind).
 */
export function computeDraftReduction(
  selfIndex: number,
  riders: readonly DraftNeighbor[],
  headingRad: number,
  wind: WindConfig,
): number {
  const self = riders[selfIndex];
  const selfScale = self.aeroScale ?? 1.0;
  const aw = computeApparentWind(self.speed, headingRad, wind);
  const vaLong = Math.max(2.0, self.speed + aw.headwind);
  // Wake trails leeward: wind from right (crosswindFromRight > 0) pushes wake to negative lateral (left).
  const wakeSlope = Math.max(-0.6, Math.min(0.6, -aw.crosswindFromRight / vaLong));

  let totalDraft = 0;
  for (let j = 0; j < riders.length; j++) {
    if (j === selfIndex) continue;
    const other = riders[j];
    const otherScale = other.aeroScale ?? 1.0;
    const ds = other.s - self.s;

    // Small pressure-wave benefit (~3% max) when another rider sits closely behind our rear wheel
    if (ds < -0.25 && ds > -2.0) {
      const dLatBack = Math.abs(self.lateral - other.lateral);
      if (dLatBack < 0.85 * otherScale) {
        const backShelter =
          0.03 *
          otherScale *
          Math.exp(-Math.abs(ds + 0.6) / 0.8) *
          Math.exp(-0.5 * (dLatBack / (0.45 * otherScale)) ** 2);
        totalDraft += (1 - totalDraft) * backShelter;
      }
      continue;
    }

    const maxWakeDist = 8.5 * Math.pow(otherScale, 0.4);
    if (ds <= 0.25 || ds >= maxWakeDist) continue;

    const wakeCenterLat = other.lateral + ds * wakeSlope;
    const dLat = Math.abs(self.lateral - wakeCenterLat);

    // Broad, fuzzy turbulent wake whose width, length, and strength scale with rider size
    const sigmaLat = (0.52 + 0.11 * ds) * Math.pow(otherScale, 0.7);
    if (dLat > sigmaLat * 3.2) continue;

    const decayLen = 3.4 * Math.pow(otherScale, 0.5);
    const longFactor =
      ds < 0.8 ? (ds - 0.25) / 0.55 : Math.exp(-(ds - 0.8) / decayLen);
    const latFactor = Math.exp(-0.5 * (dLat / sigmaLat) ** 2);
    const sizeRatio = Math.max(0.72, Math.min(1.28, Math.pow(otherScale / selfScale, 0.85)));
    const shelter = 0.36 * sizeRatio * longFactor * latFactor;

    totalDraft += (1 - totalDraft) * shelter;
    if (totalDraft >= MAX_DRAFT_REDUCTION) return MAX_DRAFT_REDUCTION;
  }

  return Math.min(MAX_DRAFT_REDUCTION, totalDraft);
}

/** Maximum safe cornering speed (m/s) for a solo rider at a given turn radius. */
export function maxCornerSpeed(radiusM: number): number {
  if (radiusM >= 500) return 35;
  return Math.sqrt(CORNER_MU * GRAVITY * Math.max(2, radiusM));
}

/** Realistic cornering speed (m/s) for a 10-rider double paceline riding two-abreast. */
export function pelotonCornerSpeed(radiusM: number): number {
  if (radiusM >= 250) return 35;
  return Math.sqrt(PELOTON_CORNER_MU * GRAVITY * Math.max(2, radiusM));
}

/** Steady-state mechanical power (W) required to maintain speedMs. */
export function requiredPowerForSpeed(
  speedMs: number,
  grade: number,
  headingRad: number,
  wind: WindConfig,
  draftReduction: number,
  aero: RiderAeroConfig = DEFAULT_RIDER_AERO,
): number {
  return requiredPowerWithAccel(speedMs, 0, grade, headingRad, wind, draftReduction, aero);
}

/**
 * Mechanical power (W) required at speedMs with longitudinal acceleration accelMs2.
 * Sums aero, rolling, gravity, and inertial forces BEFORE clamping to >= 0 so downhill
 * gravity-driven acceleration never falsely charges inertial wattage.
 */
export function requiredPowerWithAccel(
  speedMs: number,
  accelMs2: number,
  grade: number,
  headingRad: number,
  wind: WindConfig,
  draftReduction: number,
  aero: RiderAeroConfig = DEFAULT_RIDER_AERO,
): number {
  if (speedMs <= 0.1) return 0;
  const aw = computeApparentWind(speedMs, headingRad, wind);
  const vaLong = speedMs + aw.headwind;
  const cdaEff = aero.baseCda * (1 - draftReduction);
  const fAero = 0.5 * AIR_DENSITY * cdaEff * aw.airspeed * vaLong;
  const slope = Math.atan(grade);
  const fRoll = aero.massKg * GRAVITY * aero.crr * Math.cos(slope);
  const fGrav = aero.massKg * GRAVITY * Math.sin(slope);
  const fInertial = aero.massKg * 1.02 * accelMs2;
  const totalForce = Math.max(0, fAero + fRoll + fGrav + fInertial);
  return (totalForce * speedMs) / DRIVETRAIN_EFF;
}

/**
 * Solve for steady-state speed (m/s) at a given mechanical power, grade, heading, and wind.
 * Naturally speeds up in tailwinds/descents and slows down in headwinds/climbs.
 */
export function steadySpeedForPower(
  powerW: number,
  grade: number,
  headingRad: number,
  wind: WindConfig,
  draftReduction: number,
  aero: RiderAeroConfig = DEFAULT_RIDER_AERO,
): number {
  let lo = 0.5;
  let hi = 22.0; // ~79 km/h upper bound
  for (let i = 0; i < 18; i++) {
    const mid = 0.5 * (lo + hi);
    const pMid = requiredPowerForSpeed(mid, grade, headingRad, wind, draftReduction, aero);
    if (pMid < powerW) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Integrate rider speed and route distance forward by dt seconds. */
export function integrateRiderSpeed(
  speedMs: number,
  powerW: number,
  grade: number,
  radiusM: number,
  headingRad: number,
  wind: WindConfig,
  draftReduction: number,
  dt: number,
  aero: RiderAeroConfig = DEFAULT_RIDER_AERO,
): number {
  const aw = computeApparentWind(speedMs, headingRad, wind);
  const vaLong = speedMs + aw.headwind;
  const cdaEff = aero.baseCda * (1 - draftReduction);
  const fAero = 0.5 * AIR_DENSITY * cdaEff * aw.airspeed * vaLong;
  const slope = Math.atan(grade);
  const fRoll = aero.massKg * GRAVITY * aero.crr * Math.cos(slope);
  const fGrav = aero.massKg * GRAVITY * Math.sin(slope);

  // Effective wheel speed floor avoids infinite thrust from standstill
  const vEff = Math.max(speedMs, 1.8);
  const fDrive = Math.max(0, powerW) * DRIVETRAIN_EFF / vEff;

  // Rotational inertia adds ~2% to effective mass
  const massEff = aero.massKg * 1.02;
  let accel = (fDrive - fAero - fRoll - fGrav) / massEff;

  // Cornering speed cap
  const vCorner = maxCornerSpeed(radiusM);
  if (speedMs > vCorner) {
    accel = Math.min(accel, -(speedMs - vCorner) * 3.0 - 2.0);
  }

  return Math.max(0, speedMs + accel * dt);
}

/** Convert meteorological wind direction (degrees) to 16-point compass string. */
export function compassLabel(deg: number): string {
  const dirs = [
    'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
  ];
  const norm = ((deg % 360) + 360) % 360;
  return dirs[Math.round(norm / 22.5) % 16];
}
