import {
  DEFAULT_RIDER_AERO,
  DEFAULT_WIND,
  DRIVETRAIN_EFF,
  computeApparentWind,
  computeDraftReduction,
  integrateRiderSpeed,
  pelotonCornerSpeed,
  requiredPowerForSpeed,
  steadySpeedForPower,
  type WindConfig,
} from './physics.ts';
import { sampleRoute, type Route, type RouteSample, type RouteWaypoints } from './route.ts';

export type RidePhase = 'assembly' | 'warmup' | 'chaingang' | 'finished';

export interface GroupConfig {
  id: number; // 1..6
  name: string;
  targetKmh: number;
  rolloutSec: number; // seconds after 19:00:00
  colorHex: number;
  cssColor: string;
}

export interface RiderState {
  id: number;
  name: string;
  isPlayer: boolean;
  groupId: number | null; // null = solo (dropped)
  slotIndex: number; // 0..9 within group for AI paceline rotation
  s: number; // route distance, m
  lateral: number; // lateral offset on road, m (positive = right)
  speed: number; // m/s
  powerW: number; // current mechanical power, W
  draftReduction: number; // 0..0.45
  cadenceRpm: number;
  phase: RidePhase;
  finishedTimeSec: number | null;
}

export type PacelineColumn = 'fast' | 'slow';

export interface GroupState {
  config: GroupConfig;
  leadS: number;
  speed: number;
  /** Current longitudinal acceleration of the group leader (m/s^2). */
  accel: number;
  rotationPhase: number; // continuous slot phase for double paceline
  slotCount: number; // active number of riders in this group
  fastLaneSign: -1 | 1; // -1 = left lane advances (wind from left/calm), +1 = right lane advances (wind from right)
  /** Smoothed leeward wake slope (dLat / dsBehind) for echelon formation. */
  wakeSlope: number;
  /** 0 = straight double paceline, 1 = full diagonal crosswind echelon. */
  echelonStrength: number;
  launched: boolean;
  phase: RidePhase;
  tailS: number;
  frontS: number;
}

export interface SimEventNotice {
  text: string;
  timeSec: number;
}

export interface PelotonSim {
  route: Route;
  waypoints: RouteWaypoints;
  wind: WindConfig;
  /** Seconds relative to 19:00:00 (negative = before 19:00). */
  simTimeSec: number;
  groups: GroupState[];
  riders: RiderState[];
  player: RiderState;
  playerLine: PacelineColumn;
  playerStartGroupId: number;
  /** When true (default), base power tracks group pace + draft and cadence modulates on top. */
  ergMode: boolean;
  /** Target cadence in ERG mode (90 rpm = neutral; higher surges, lower eases/drops). */
  playerTargetCadenceRpm: number;
  /** Latest computed ERG base wattage before cadence modulation. */
  playerErgBaseW: number;
  /** Manual power target when ergMode is false. */
  playerTargetPowerW: number;
  notice: SimEventNotice | null;
  /** Accumulated ride metrics for the player. */
  playerRideSec: number;
  playerEnergyJ: number;
  playerDraftSum: number;
  playerDraftSamples: number;
}

export const ROAD_HALF_WIDTH_M = 2.6;
export const PACELINE_LANE_OFFSET_M = 0.72;
export const PACELINE_SLOT_SPACING_M = 2.3;
export const WARMUP_SPEED_KMH = 30;
export const RIDERS_PER_GROUP = 10;
export const DROP_GAP_M = 25;
export const REJOIN_GAP_M = 8;
/** Maximum speed mismatch (m/s) allowed to mechanically latch onto a group's wheel. */
export const REJOIN_MAX_SPEED_DIFF_MS = 3.0;
export const NEUTRAL_CADENCE_RPM = 90;
export const CADENCE_MOD_W_PER_RPM = 5.0;

const ROTATION_SLOTS_PER_SEC = 0.16;
const WARMUP_ROTATION_SLOTS_PER_SEC = 0.08;
const MAX_AI_POWER_W = 580;

export const DEFAULT_GROUP_CONFIGS: readonly GroupConfig[] = [
  { id: 1, name: 'Group 1', targetKmh: 42, rolloutSec: 0, colorHex: 0xef4444, cssColor: '#ef4444' },
  { id: 2, name: 'Group 2', targetKmh: 40, rolloutSec: 120, colorHex: 0xf97316, cssColor: '#f97316' },
  { id: 3, name: 'Group 3', targetKmh: 38, rolloutSec: 240, colorHex: 0xeab308, cssColor: '#eab308' },
  { id: 4, name: 'Group 4', targetKmh: 36, rolloutSec: 360, colorHex: 0x22c55e, cssColor: '#22c55e' },
  { id: 5, name: 'Group 5', targetKmh: 34, rolloutSec: 480, colorHex: 0x3b82f6, cssColor: '#3b82f6' },
  { id: 6, name: 'Peloton Plaisir', targetKmh: 32, rolloutSec: 600, colorHex: 0xa855f7, cssColor: '#a855f7' },
];

const _sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
const CALM_WIND: WindConfig = { speedMs: 0, fromDeg: 0 };
const CORNER_LOOKAHEAD_M = [0, 20, 40, 60] as const;
const CORNER_BRAKE_DECEL = 1.6; // m/s^2 comfortable peloton braking into bends

function clampRoadLat(lat: number): number {
  const maxLat = ROAD_HALF_WIDTH_M - 0.45;
  return Math.max(-maxLat, Math.min(maxLat, lat));
}

/**
 * Compute target lateral position for a rider at `dsBehind >= 0` metres behind the group front.
 * - `fastLaneSign` is the LEEWARD (sheltered, advancing) side: -1 = left, +1 = right.
 * - `-fastLaneSign` is the WINDWARD (receding) side that acts as the windbreak wall.
 * - In crosswinds, both rows stay close and parallel with only a gentle diagonal echelon cant.
 */
export function echelonLateralForOffset(
  dsBehind: number,
  column: PacelineColumn,
  fastLaneSign: -1 | 1,
  wakeSlope: number,
  echelonStrength: number,
): number {
  const d = Math.max(0, dsBehind);
  const classicFast = fastLaneSign * PACELINE_LANE_OFFSET_M;
  const classicSlow = -fastLaneSign * PACELINE_LANE_OFFSET_M;

  // Gentle diagonal cant (~0.08 m leeward per metre back, ~0.7 m total across the pack)
  const gentleSlope = Math.max(-0.09, Math.min(0.09, wakeSlope * 0.28));
  const rowGap = 1.15; // tight shoulder-to-shoulder spacing between windward wall and leeward row
  const windwardTip = -fastLaneSign * 0.85;

  const echelonSlow = clampRoadLat(windwardTip + d * gentleSlope); // windward receding wall
  const echelonFast = clampRoadLat(echelonSlow + fastLaneSign * rowGap); // leeward sheltered advancing row

  const slowLat = classicSlow + (echelonSlow - classicSlow) * echelonStrength;
  const fastLat = classicFast + (echelonFast - classicFast) * echelonStrength;
  return column === 'fast' ? fastLat : slowLat;
}

/**
 * Compute double-paceline / echelon slot offset (ds relative to group lead, lateral position)
 * for a continuous phase `u` in [0, count).
 */
export function doublePacelineSlot(
  u: number,
  count: number,
  fastLaneSign: -1 | 1,
  wakeSlope = 0,
  echelonStrength = 0,
): { ds: number; lateral: number; isAdvancing: boolean; dsPerSlot: number } {
  const safeCount = Math.max(2, count);
  const half = safeCount / 2;
  const wrapped = ((u % safeCount) + safeCount) % safeCount;
  const packLength = Math.max(PACELINE_SLOT_SPACING_M, (half - 1) * PACELINE_SLOT_SPACING_M);
  const trans = 0.65; // slot fraction spent smoothly changing lanes at front/tail
  const span = Math.max(0.25, half - trans);

  if (wrapped < half - trans) {
    // Advancing (fast / windward) column: tail -> front
    const frac = wrapped / span;
    const dsBehind = packLength * (1 - frac);
    return {
      ds: -dsBehind,
      lateral: echelonLateralForOffset(dsBehind, 'fast', fastLaneSign, wakeSlope, echelonStrength),
      isAdvancing: true,
      dsPerSlot: packLength / span,
    };
  }
  if (wrapped < half) {
    // Peeling across at the front: fast -> slow
    const t = (wrapped - (half - trans)) / trans;
    const smooth = 0.5 - 0.5 * Math.cos(Math.PI * t);
    const fastLat = echelonLateralForOffset(0, 'fast', fastLaneSign, wakeSlope, echelonStrength);
    const slowLat = echelonLateralForOffset(0, 'slow', fastLaneSign, wakeSlope, echelonStrength);
    return {
      ds: 0,
      lateral: fastLat + (slowLat - fastLat) * smooth,
      isAdvancing: false,
      dsPerSlot: 0,
    };
  }
  if (wrapped < safeCount - trans) {
    // Dropping (slow / sheltered leeward) column: front -> tail
    const frac = (wrapped - half) / span;
    const dsBehind = packLength * frac;
    return {
      ds: -dsBehind,
      lateral: echelonLateralForOffset(dsBehind, 'slow', fastLaneSign, wakeSlope, echelonStrength),
      isAdvancing: false,
      dsPerSlot: -packLength / span,
    };
  }
  // Swinging back into fast column at the tail: slow -> fast
  const t = (wrapped - (safeCount - trans)) / trans;
  const smooth = 0.5 - 0.5 * Math.cos(Math.PI * t);
  const slowLat = echelonLateralForOffset(packLength, 'slow', fastLaneSign, wakeSlope, echelonStrength);
  const fastLat = echelonLateralForOffset(packLength, 'fast', fastLaneSign, wakeSlope, echelonStrength);
  return {
    ds: -packLength,
    lateral: slowLat + (fastLat - slowLat) * smooth,
    isAdvancing: true,
    dsPerSlot: 0,
  };
}

/** Reassign dense 0..N-1 slot indices to all riders currently in `groupId` so spacing stays tight. */
function reindexGroupSlots(sim: PelotonSim, groupId: number): void {
  const g = sim.groups[groupId - 1];
  if (!g) return;
  const members = sim.riders.filter((r) => r.groupId === groupId);
  // Keep relative phase order to avoid sudden shuffling
  members.sort((a, b) => a.slotIndex - b.slotIndex);
  g.slotCount = Math.max(2, members.length);
  for (let i = 0; i < members.length; i++) {
    members[i].slotIndex = i;
  }
  g.rotationPhase = ((g.rotationPhase % g.slotCount) + g.slotCount) % g.slotCount;
}

export function createPelotonSim(
  route: Route,
  waypoints: RouteWaypoints,
  options?: {
    startGroupId?: number;
    startTimeSec?: number;
    wind?: WindConfig;
    groupConfigs?: readonly GroupConfig[];
  },
): PelotonSim {
  const configs = options?.groupConfigs ?? DEFAULT_GROUP_CONFIGS;
  const startGroupId = options?.startGroupId ?? 1;
  const startTimeSec = options?.startTimeSec ?? -90; // 18:58:30
  const wind: WindConfig = { ...(options?.wind ?? DEFAULT_WIND) };

  const groups: GroupState[] = configs.map((cfg, idx) => {
    // Stage waiting groups slightly behind one another at the collection area
    const stageS = Math.max(20, waypoints.collectionS - idx * 14);
    return {
      config: { ...cfg },
      leadS: stageS,
      speed: 0,
      accel: 0,
      rotationPhase: 0,
      slotCount: RIDERS_PER_GROUP,
      fastLaneSign: -1,
      wakeSlope: 0,
      echelonStrength: 0,
      launched: false,
      phase: 'assembly',
      tailS: stageS - 10,
      frontS: stageS,
    };
  });

  const riders: RiderState[] = [];
  let nextId = 1;
  let player: RiderState | null = null;

  for (const g of groups) {
    for (let slot = 0; slot < RIDERS_PER_GROUP; slot++) {
      const isPlayer = g.config.id === startGroupId && slot === 2;
      const pos = doublePacelineSlot(slot, RIDERS_PER_GROUP, g.fastLaneSign);
      const rider: RiderState = {
        id: nextId++,
        name: isPlayer ? 'You' : `G${g.config.id}-${slot + 1}`,
        isPlayer,
        groupId: g.config.id,
        slotIndex: slot,
        s: g.leadS + pos.ds,
        lateral: pos.lateral,
        speed: 0,
        powerW: 0,
        draftReduction: 0,
        cadenceRpm: 0,
        phase: 'assembly',
        finishedTimeSec: null,
      };
      riders.push(rider);
      if (isPlayer) player = rider;
    }
  }

  if (!player) {
    throw new Error(`Invalid startGroupId: ${startGroupId}`);
  }

  return {
    route,
    waypoints,
    wind,
    simTimeSec: startTimeSec,
    groups,
    riders,
    player,
    playerLine: 'fast',
    playerStartGroupId: startGroupId,
    ergMode: true,
    playerTargetCadenceRpm: NEUTRAL_CADENCE_RPM,
    playerErgBaseW: 0,
    playerTargetPowerW: 250,
    notice: { text: 'Assembling at Collection Point — Rollout at 19:00', timeSec: startTimeSec },
    playerRideSec: 0,
    playerEnergyJ: 0,
    playerDraftSum: 0,
    playerDraftSamples: 0,
  };
}

/** Change the player's starting group during assembly. */
export function selectStartGroup(sim: PelotonSim, groupId: number): void {
  if (sim.player.phase !== 'assembly') return;
  const targetGroup = sim.groups.find((g) => g.config.id === groupId);
  if (!targetGroup || targetGroup.launched) return;

  // Swap player slot with slot 2 in target group
  const swapRider = sim.riders.find(
    (r) => !r.isPlayer && r.groupId === groupId && r.slotIndex === 2,
  );
  const oldGroupId = sim.player.groupId;
  const oldSlot = sim.player.slotIndex;

  if (swapRider && oldGroupId !== null) {
    swapRider.groupId = oldGroupId;
    swapRider.slotIndex = oldSlot;
    swapRider.name = `G${oldGroupId}-${oldSlot + 1}`;
    const oldG = sim.groups.find((g) => g.config.id === oldGroupId)!;
    const oldPos = doublePacelineSlot(oldSlot, RIDERS_PER_GROUP, oldG.fastLaneSign);
    swapRider.s = oldG.leadS + oldPos.ds;
    swapRider.lateral = oldPos.lateral;
  }

  sim.playerStartGroupId = groupId;
  sim.player.groupId = groupId;
  sim.player.slotIndex = 2;
  const pos = doublePacelineSlot(2, RIDERS_PER_GROUP, targetGroup.fastLaneSign);
  sim.player.s = targetGroup.leadS + pos.ds;
  sim.player.lateral = pos.lateral;
  sim.notice = {
    text: `Moved to ${targetGroup.config.name} (${targetGroup.config.targetKmh} km/h)`,
    timeSec: sim.simTimeSec,
  };
}

/** Update a group's target speed (km/h) live. */
export function setGroupTargetSpeed(sim: PelotonSim, groupId: number, kmh: number): void {
  const g = sim.groups.find((gr) => gr.config.id === groupId);
  if (g) g.config.targetKmh = Math.max(20, Math.min(55, kmh));
}

function phaseForDistance(s: number, wp: RouteWaypoints, launched: boolean): RidePhase {
  if (!launched) return 'assembly';
  if (s >= wp.finishS) return 'finished';
  if (s >= wp.startS) return 'chaingang';
  return 'warmup';
}

/** Advance simulation by dt seconds (fixed timestep, e.g. 1/60 s). */
export function stepPelotonSim(sim: PelotonSim, dt: number): void {
  sim.simTimeSec += dt;

  // 1. Update each group's virtual paceline leader & rotation
  for (const g of sim.groups) {
    if (!g.launched && sim.simTimeSec >= g.config.rolloutSec) {
      g.launched = true;
      g.phase = 'warmup';
      if (sim.player.groupId === g.config.id) {
        sim.notice = {
          text: `${g.config.name} rolling out! Neutral warm-up to main segment.`,
          timeSec: sim.simTimeSec,
        };
      }
    }

    if (!g.launched) {
      g.phase = 'assembly';
      g.speed = 0;
      g.accel = 0;
      g.frontS = g.leadS;
      g.tailS = g.leadS - (g.slotCount / 2 - 1) * PACELINE_SLOT_SPACING_M;
      continue;
    }

    const prevPhase = g.phase;
    g.phase = phaseForDistance(g.leadS, sim.waypoints, true);

    if (prevPhase === 'warmup' && g.phase === 'chaingang' && sim.player.groupId === g.config.id) {
      sim.notice = {
        text: `Main segment started! ${g.config.name} ramping to ${g.config.targetKmh} km/h`,
        timeSec: sim.simTimeSec,
      };
    }

    // Orient double-paceline / echelon so the leeward (sheltered) row advances and the windward row recedes
    sampleRoute(sim.route, g.leadS, _sample);
    const localHeading = _sample.heading;
    const localGrade = _sample.grade;
    const aw = computeApparentWind(Math.max(5, g.speed), localHeading, sim.wind);
    // Wind from right (+crosswind) -> left (-1) is leeward/sheltered advancing row, right (+1) is windward receding wall
    if (aw.crosswindFromRight > 0.6) g.fastLaneSign = -1;
    else if (aw.crosswindFromRight < -0.6) g.fastLaneSign = 1;

    const vaLong = Math.max(2.0, Math.max(5, g.speed) + aw.headwind);
    const targetWakeSlope = Math.max(-0.55, Math.min(0.55, -aw.crosswindFromRight / vaLong));
    const targetEchelon = Math.max(0, Math.min(1, (Math.abs(aw.crosswindFromRight) - 0.8) / 3.2));
    const adaptAlpha = Math.min(1, dt * 1.4);
    g.wakeSlope += (targetWakeSlope - g.wakeSlope) * adaptAlpha;
    g.echelonStrength += (targetEchelon - g.echelonStrength) * adaptAlpha;

    // Power-driven group speed: targetKmh is the calm/flat baseline (average end result).
    // Speed rises in tailwinds/descents and drops in headwinds/climbs.
    let desiredMs = 0;
    if (g.phase !== 'finished') {
      const nominalKmh = g.phase === 'warmup' ? WARMUP_SPEED_KMH : g.config.targetKmh;
      const baseFrontW = requiredPowerForSpeed(
        nominalKmh / 3.6,
        0,
        0,
        CALM_WIND,
        0,
        DEFAULT_RIDER_AERO,
      );
      // Slight realistic grit into headwinds/climbs and slight ease in fast tailwinds
      const gritFactor = Math.max(
        0.94,
        Math.min(1.12, 1 + aw.headwind * 0.012 + Math.max(0, localGrade) * 2.0),
      );
      desiredMs = steadySpeedForPower(
        baseFrontW * gritFactor,
        localGrade,
        localHeading,
        sim.wind,
        0,
        DEFAULT_RIDER_AERO,
      );
      desiredMs = Math.max(4.5, Math.min(19.0, desiredMs));
    }

    // Look-ahead corner braking: slow smoothly into bends and accelerate back out after the apex
    let cornerCap = 35;
    for (const lookM of CORNER_LOOKAHEAD_M) {
      sampleRoute(sim.route, g.leadS + lookM, _sample);
      const vTurn = pelotonCornerSpeed(_sample.radius);
      const vAllow = lookM === 0 ? vTurn : Math.sqrt(vTurn * vTurn + 2 * CORNER_BRAKE_DECEL * lookM);
      if (vAllow < cornerCap) cornerCap = vAllow;
    }
    desiredMs = Math.min(desiredMs, cornerCap);

    // Gradual, rideable peloton acceleration:
    // - Gentle rollout from standstill (~30 s to warm-up cruise)
    // - Progressive ramp at Main Segment Start (~24 s from warm-up -> chaingang)
    // - Noticeable, smooth acceleration back up to speed out of corners
    const isInitialRollout = g.phase === 'warmup' && g.leadS < sim.waypoints.collectionS + 350;
    const isMainRamp = g.phase === 'chaingang' && g.leadS < sim.waypoints.startS + 600;
    const maxAccel =
      desiredMs > g.speed
        ? isMainRamp
          ? 0.14
          : isInitialRollout
            ? 0.26
            : 0.42
        : 2.0;
    const prevSpeed = g.speed;
    const dv = desiredMs - g.speed;
    g.speed += Math.sign(dv) * Math.min(Math.abs(dv), maxAccel * dt);
    g.accel = dt > 0 ? (g.speed - prevSpeed) / dt : 0;
    g.leadS = Math.min(sim.route.length - 10, g.leadS + g.speed * dt);

    // Scale rotation smoothly once rolling above 3 m/s so rollout stays super tidy
    const speedScale = Math.min(1, Math.max(0, (g.speed - 2.5) / 4.0));
    const baseRotRate =
      g.phase === 'chaingang'
        ? ROTATION_SLOTS_PER_SEC
        : g.phase === 'warmup'
          ? WARMUP_ROTATION_SLOTS_PER_SEC
          : 0;
    const rotRate = baseRotRate * speedScale;
    g.rotationPhase = (g.rotationPhase + rotRate * dt) % g.slotCount;
  }

  // 2. Compute 2D wake drafting for all riders
  for (let i = 0; i < sim.riders.length; i++) {
    const r = sim.riders[i];
    if (r.speed < 0.5) {
      r.draftReduction = 0;
      continue;
    }
    sampleRoute(sim.route, r.s, _sample);
    r.draftReduction = computeDraftReduction(i, sim.riders, _sample.heading, sim.wind);
  }

  // 3. Step AI riders with critically damped slot tracking (zero bunching/oscillation)
  for (const g of sim.groups) {
    g.frontS = -Infinity;
    g.tailS = Infinity;
  }

  for (const r of sim.riders) {
    if (r.isPlayer) continue;
    const g = sim.groups[r.groupId! - 1];
    r.phase = g.phase;

    if (!g.launched) {
      const slot = doublePacelineSlot(r.slotIndex, g.slotCount, g.fastLaneSign);
      r.s = g.leadS + slot.ds;
      r.lateral = slot.lateral;
      r.speed = 0;
      r.powerW = 0;
      r.cadenceRpm = 0;
      g.frontS = Math.max(g.frontS, r.s);
      g.tailS = Math.min(g.tailS, r.s);
      continue;
    }

    const slot = doublePacelineSlot(
      r.slotIndex + g.rotationPhase,
      g.slotCount,
      g.fastLaneSign,
      g.wakeSlope,
      g.echelonStrength,
    );
    const speedScale = Math.min(1, Math.max(0, (g.speed - 2.5) / 4.0));
    const baseRotRate =
      g.phase === 'chaingang'
        ? ROTATION_SLOTS_PER_SEC
        : g.phase === 'warmup'
          ? WARMUP_ROTATION_SLOTS_PER_SEC
          : 0;
    const slotVelMs = slot.dsPerSlot * baseRotRate * speedScale;
    const targetS = g.leadS + slot.ds;
    const desiredV = Math.max(0, g.speed + slotVelMs);

    // Critically damped spring-damper: zeta = 3.4 / (2 * sqrt(2.8)) ~= 1.01
    const errS = targetS - r.s;
    const accel = Math.max(-4.0, Math.min(2.8, 2.8 * errS + 3.4 * (desiredV - r.speed)));
    r.speed = Math.max(0, r.speed + accel * dt);
    r.s = Math.min(sim.route.length - 5, r.s + r.speed * dt);

    sampleRoute(sim.route, r.s, _sample);
    const steadyW = requiredPowerForSpeed(
      r.speed,
      _sample.grade,
      _sample.heading,
      sim.wind,
      r.draftReduction,
      DEFAULT_RIDER_AERO,
    );
    r.powerW = Math.max(0, Math.min(MAX_AI_POWER_W, steadyW + Math.max(0, accel) * DEFAULT_RIDER_AERO.massKg * r.speed));

    // Smooth lateral tracking into paceline/echelon slot
    const latErr = slot.lateral - r.lateral;
    r.lateral += Math.sign(latErr) * Math.min(Math.abs(latErr), 1.8 * dt);
    r.cadenceRpm = r.speed > 0.5 ? Math.min(110, 68 + r.speed * 2.1) : 0;

    if (r.s >= sim.waypoints.finishS && r.finishedTimeSec === null) {
      r.finishedTimeSec = sim.simTimeSec;
    }

    g.frontS = Math.max(g.frontS, r.s);
    g.tailS = Math.min(g.tailS, r.s);
  }

  // 4. Step Player rider
  const p = sim.player;
  const currentGroup = p.groupId !== null ? sim.groups[p.groupId - 1] : null;

  if (currentGroup && !currentGroup.launched) {
    // Waiting at collection point
    p.phase = 'assembly';
    const slot = doublePacelineSlot(p.slotIndex, currentGroup.slotCount, currentGroup.fastLaneSign);
    p.s = currentGroup.leadS + slot.ds;
    p.lateral = slot.lateral;
    p.speed = 0;
    p.powerW = 0;
    p.cadenceRpm = 0;
  } else {
    sampleRoute(sim.route, p.s, _sample);

    // Power & mechanical paceline/echelon positioning (no manual steering)
    let targetLat = 0.45; // Solo default: right-of-center
    const cadDelta = sim.playerTargetCadenceRpm - NEUTRAL_CADENCE_RPM;

    if (currentGroup && currentGroup.phase !== 'finished') {
      const slot = doublePacelineSlot(
        p.slotIndex + currentGroup.rotationPhase,
        currentGroup.slotCount,
        currentGroup.fastLaneSign,
        currentGroup.wakeSlope,
        currentGroup.echelonStrength,
      );
      const speedScale = Math.min(1, Math.max(0, (currentGroup.speed - 2.5) / 4.0));
      const baseRotRate =
        currentGroup.phase === 'chaingang'
          ? ROTATION_SLOTS_PER_SEC
          : currentGroup.phase === 'warmup'
            ? WARMUP_ROTATION_SLOTS_PER_SEC
            : 0;
      const slotVelMs = slot.dsPerSlot * baseRotRate * speedScale;
      const slotTargetS = currentGroup.leadS + slot.ds;
      const slotDesiredV = Math.max(0, currentGroup.speed + slotVelMs);
      const nearNeutral = sim.ergMode && Math.abs(cadDelta) <= 3;
      const clampedAccel = Math.max(0, Math.min(0.35, currentGroup.accel));
      const accelFeedforwardW =
        clampedAccel > 0
          ? (DEFAULT_RIDER_AERO.massKg * 1.02 * clampedAccel * Math.max(1.8, p.speed)) /
            DRIVETRAIN_EFF
          : 0;

      let targetPowerW: number;
      let brakeDecel = 0;

      if (nearNeutral) {
        // Slot-coupled ERG: crisp spacing with virtual riders while feeling smooth draft/front watts
        sim.playerLine = slot.isAdvancing ? 'fast' : 'slow';
        targetLat = slot.lateral;

        // Base ERG power tracks group cruise speed (not discontinuous slot velocity jumps)
        const baseW =
          requiredPowerForSpeed(
            currentGroup.speed,
            _sample.grade,
            _sample.heading,
            sim.wind,
            p.draftReduction,
            DEFAULT_RIDER_AERO,
          ) + accelFeedforwardW;
        sim.playerErgBaseW = baseW;

        const errS = slotTargetS - p.s;
        const errV = slotDesiredV - p.speed;
        // Extra smooth catch-up headroom when behind the slot (e.g. swinging across at the tail)
        const catchupGain = errS > 0.5 ? 70 : 48;
        const slotTrackW = Math.max(-120, Math.min(260, errS * catchupGain + errV * 115));
        targetPowerW = Math.max(0, Math.min(780, baseW + slotTrackW + cadDelta * CADENCE_MOD_W_PER_RPM));

        // Feather brakes ONLY when ahead of the slot or when the pack itself is actively braking
        const packBraking = currentGroup.accel < -0.15 && errS < 1.0;
        const aheadOfSlot = errS < -0.6;
        if (packBraking || aheadOfSlot) {
          const overspeed = Math.max(0, p.speed - slotDesiredV);
          const aheadGap = Math.max(0, -errS);
          const packBrake = Math.max(0, -currentGroup.accel);
          brakeDecel = Math.min(3.5, packBrake + overspeed * 1.4 + aheadGap * 0.9);
          if (brakeDecel > 0.35) {
            targetPowerW = Math.min(targetPowerW, 40);
          }
        }
      } else {
        // Active cadence modulation (>93 rpm or <87 rpm) or manual power mode
        const dsBehind = Math.max(0, currentGroup.frontS - p.s);
        if (sim.playerLine === 'fast') {
          const wantsLongPull = sim.ergMode ? cadDelta > 3 : p.speed > currentGroup.speed + 0.45;
          if (p.s >= currentGroup.frontS - 0.35 && !wantsLongPull) {
            sim.playerLine = 'slow';
          }
        } else {
          const wantsSurge = sim.ergMode ? cadDelta > 5 : p.speed > currentGroup.speed + 1.1;
          if (p.s <= currentGroup.tailS + 1.2 || wantsSurge) {
            sim.playerLine = 'fast';
          }
        }
        targetLat = echelonLateralForOffset(
          dsBehind,
          sim.playerLine,
          currentGroup.fastLaneSign,
          currentGroup.wakeSlope,
          currentGroup.echelonStrength,
        );

        if (sim.ergMode) {
          const baseW =
            requiredPowerForSpeed(
              currentGroup.speed,
              _sample.grade,
              _sample.heading,
              sim.wind,
              p.draftReduction,
              DEFAULT_RIDER_AERO,
            ) + accelFeedforwardW;
          sim.playerErgBaseW = baseW;
          const cadScale = cadDelta > 0 ? 8.0 : CADENCE_MOD_W_PER_RPM;
          targetPowerW = Math.max(0, Math.min(850, baseW + cadDelta * cadScale));
        } else {
          sim.playerErgBaseW = 0;
          targetPowerW = sim.playerTargetPowerW;
        }

        // Still apply corner braking when approaching a tight bend with the pack
        if (currentGroup.accel < -0.4 && p.speed > currentGroup.speed + 0.4) {
          brakeDecel = Math.min(3.0, -currentGroup.accel + (p.speed - currentGroup.speed) * 1.0);
        }
      }

      // Smooth human/ERG power response (~0.75 s time constant) to avoid jagged spikes
      if (sim.ergMode) {
        const alpha = Math.min(1, dt / 0.75);
        p.powerW += (targetPowerW - p.powerW) * alpha;
      } else {
        p.powerW = targetPowerW;
      }

      // Smooth mechanical lateral tracking into the paceline / echelon lane
      const latErr = targetLat - p.lateral;
      p.lateral += Math.sign(latErr) * Math.min(Math.abs(latErr), 1.8 * dt);

      p.speed = integrateRiderSpeed(
        p.speed,
        p.powerW,
        _sample.grade,
        _sample.radius,
        _sample.heading,
        sim.wind,
        p.draftReduction,
        dt,
        DEFAULT_RIDER_AERO,
      );
      if (brakeDecel > 0) {
        p.speed = Math.max(0, p.speed - brakeDecel * dt);
      }
      p.s = Math.min(sim.route.length - 5, p.s + p.speed * dt);
    } else {
      // Solo riding (dropped or finished)
      if (sim.ergMode) {
        const soloCruiseMs = p.phase === 'finished' ? 0 : 33 / 3.6;
        const baseW = requiredPowerForSpeed(
          soloCruiseMs,
          _sample.grade,
          _sample.heading,
          sim.wind,
          p.draftReduction,
          DEFAULT_RIDER_AERO,
        );
        sim.playerErgBaseW = baseW;
        const targetW =
          p.phase === 'finished'
            ? 0
            : Math.max(0, Math.min(850, baseW + cadDelta * (CADENCE_MOD_W_PER_RPM * 1.4)));
        const alpha = Math.min(1, dt / 0.8);
        p.powerW += (targetW - p.powerW) * alpha;
      } else {
        sim.playerErgBaseW = 0;
        p.powerW = sim.playerTargetPowerW;
      }

      const latErr = targetLat - p.lateral;
      p.lateral += Math.sign(latErr) * Math.min(Math.abs(latErr), 1.8 * dt);

      p.speed = integrateRiderSpeed(
        p.speed,
        p.powerW,
        _sample.grade,
        _sample.radius,
        _sample.heading,
        sim.wind,
        p.draftReduction,
        dt,
        DEFAULT_RIDER_AERO,
      );
      p.s = Math.min(sim.route.length - 5, p.s + p.speed * dt);
    }
    p.cadenceRpm =
      p.speed > 0.3
        ? sim.ergMode
          ? sim.playerTargetCadenceRpm
          : Math.min(115, 65 + p.powerW / 12 + p.speed * 1.2)
        : 0;

    const prevPhase = p.phase;
    p.phase = phaseForDistance(p.s, sim.waypoints, true);
    if (prevPhase !== 'finished' && p.phase === 'finished') {
      p.finishedTimeSec = sim.simTimeSec;
      sim.notice = {
        text: 'Finished! Great chaingang ride.',
        timeSec: sim.simTimeSec,
      };
    }

    if (p.phase !== 'finished') {
      sim.playerRideSec += dt;
      sim.playerEnergyJ += p.powerW * dt;
      sim.playerDraftSum += p.draftReduction;
      sim.playerDraftSamples += 1;
    }

    // 5. Dropped detection & mechanical speed-matched rejoin into a slower (or bridged) group
    if (p.phase !== 'finished') {
      if (p.groupId !== null) {
        const g = sim.groups[p.groupId - 1];
        if (g.launched && p.s < g.tailS - DROP_GAP_M) {
          const droppedGroupId = g.config.id;
          const droppedFrom = g.config.name;
          p.groupId = null;
          reindexGroupSlots(sim, droppedGroupId);
          sim.notice = {
            text: `Dropped from ${droppedFrom}! Match speed to latch onto a slower group.`,
            timeSec: sim.simTimeSec,
          };
        }
      } else {
        // Mechanical rejoin: must be alongside/behind the group AND match speed within REJOIN_MAX_SPEED_DIFF_MS
        for (const g of sim.groups) {
          if (!g.launched || g.phase === 'finished') continue;
          const inWindow = p.s >= g.tailS - REJOIN_GAP_M && p.s <= g.frontS + REJOIN_GAP_M;
          const speedMatched = Math.abs(p.speed - g.speed) <= REJOIN_MAX_SPEED_DIFF_MS;
          if (inWindow && speedMatched) {
            p.groupId = g.config.id;
            p.slotIndex = g.slotCount; // append cleanly to the tail of the group
            reindexGroupSlots(sim, g.config.id);
            sim.playerLine = 'slow';
            sim.notice = {
              text: `Latched onto ${g.config.name} (${g.config.targetKmh} km/h)!`,
              timeSec: sim.simTimeSec,
            };
            break;
          }
        }
      }
    }
  }
}

/** Fast-forward simulation by `seconds` using coarse 0.1 s steps. */
export function advanceSimTime(sim: PelotonSim, seconds: number): void {
  const stepDt = 0.1;
  const steps = Math.max(1, Math.round(seconds / stepDt));
  const actualDt = seconds / steps;
  for (let i = 0; i < steps; i++) {
    stepPelotonSim(sim, actualDt);
  }
}

/** Skip directly to the player's starting group rollout time. */
export function skipToPlayerRollout(sim: PelotonSim): void {
  const g = sim.groups[sim.playerStartGroupId - 1];
  if (!g || g.launched) return;
  const delta = g.config.rolloutSec - sim.simTimeSec + 0.2;
  if (delta > 0) {
    advanceSimTime(sim, delta);
  }
}

/** Warp directly to just before the Main Segment Start (8.08 km) with the player's group. */
export function skipToMainSegment(sim: PelotonSim): void {
  const targetS = Math.max(sim.waypoints.collectionS + 50, sim.waypoints.startS - 100);
  const g = sim.groups[(sim.player.groupId ?? sim.playerStartGroupId) - 1];
  const warmupMs = WARMUP_SPEED_KMH / 3.6;
  const transitSec = (targetS - sim.waypoints.collectionS) / warmupMs;
  sim.simTimeSec = g.config.rolloutSec + transitSec;

  for (const grp of sim.groups) {
    const elapsed = sim.simTimeSec - grp.config.rolloutSec;
    if (elapsed >= 0) {
      grp.launched = true;
      grp.leadS = Math.min(sim.waypoints.finishS - 200, sim.waypoints.collectionS + elapsed * warmupMs);
      grp.speed = warmupMs;
      grp.phase = phaseForDistance(grp.leadS, sim.waypoints, true);
      sampleRoute(sim.route, grp.leadS, _sample);
      const aw = computeApparentWind(warmupMs, _sample.heading, sim.wind);
      if (aw.crosswindFromRight > 0.6) grp.fastLaneSign = -1;
      else if (aw.crosswindFromRight < -0.6) grp.fastLaneSign = 1;
      const vaLong = Math.max(2.0, warmupMs + aw.headwind);
      grp.wakeSlope = Math.max(-0.55, Math.min(0.55, -aw.crosswindFromRight / vaLong));
      grp.echelonStrength = Math.max(0, Math.min(1, (Math.abs(aw.crosswindFromRight) - 0.8) / 3.2));
    } else {
      grp.launched = false;
      grp.speed = 0;
      grp.phase = 'assembly';
    }
    for (const r of sim.riders) {
      if (r.groupId !== grp.config.id) continue;
      const slot = doublePacelineSlot(
        r.slotIndex,
        RIDERS_PER_GROUP,
        grp.fastLaneSign,
        grp.wakeSlope,
        grp.echelonStrength,
      );
      r.s = grp.leadS + slot.ds;
      r.lateral = slot.lateral;
      r.speed = grp.speed;
      r.phase = grp.phase;
    }
  }

  sim.player.groupId = g.config.id;
  sim.player.speed = warmupMs;
  sim.player.phase = 'warmup';
  sim.notice = {
    text: 'Approaching Main Segment Start — get ready to rotate!',
    timeSec: sim.simTimeSec,
  };
}

/** Find the next slower group behind a dropped solo player, with ETA in seconds. */
export function findApproachingGroup(
  sim: PelotonSim,
): { group: GroupState; gapM: number; etaSec: number | null } | null {
  if (sim.player.groupId !== null) return null;
  let best: { group: GroupState; gapM: number; etaSec: number | null } | null = null;

  for (const g of sim.groups) {
    if (g.phase === 'finished') continue;
    const gapM = sim.player.s - g.frontS;
    if (gapM <= 0) continue; // group is already ahead
    const closingSpeed = (g.launched ? g.speed : g.config.targetKmh / 3.6) - sim.player.speed;
    let etaSec: number | null = null;
    if (!g.launched) {
      const waitLaunch = Math.max(0, g.config.rolloutSec - sim.simTimeSec);
      etaSec = closingSpeed > 0.2 ? waitLaunch + gapM / closingSpeed : null;
    } else if (closingSpeed > 0.2) {
      etaSec = gapM / closingSpeed;
    }
    if (!best || gapM < best.gapM) {
      best = { group: g, gapM, etaSec };
    }
  }
  return best;
}

/** Format simTimeSec (relative to 19:00:00) as HH:MM:SS. */
export function formatEventClock(simTimeSec: number): string {
  const totalSec = Math.floor(19 * 3600 + simTimeSec);
  const norm = ((totalSec % 86400) + 86400) % 86400;
  const h = Math.floor(norm / 3600);
  const m = Math.floor((norm % 3600) / 60);
  const s = norm % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}
