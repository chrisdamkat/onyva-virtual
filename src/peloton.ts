import {
  PLAYER_KIT_DEF,
  PRO_TEAM_KITS,
  type RiderKit,
} from './kits.ts';
import {
  DEFAULT_RIDER_AERO,
  DEFAULT_WIND,
  DRIVETRAIN_EFF,
  computeApparentWind,
  computeDraftReduction,
  integrateRiderSpeed,
  requiredPowerForSpeed,
  requiredPowerWithAccel,
  riderWind,
  type WindConfig,
} from './physics.ts';
import { sampleRoute, type Route, type RouteSample, type RouteWaypoints } from './route.ts';
import { buildRidingLine, lineHalfWidth, lineValue, type RidingLine } from './ridingLine.ts';

export type RidePhase = 'assembly' | 'warmup' | 'chaingang' | 'finished';

export interface GroupConfig {
  id: number; // 1..6
  name: string;
  targetKmh: number;
  rolloutSec: number; // seconds after 19:00:00
  colorHex: number;
  cssColor: string;
}

export type { RiderKit } from './kits.ts';

export interface RiderState {
  id: number;
  name: string;
  isPlayer: boolean;
  readonly bike: 'road' | 'aero';
  groupId: number | null; // null = solo (dropped)
  slotIndex: number; // 0..slotCount-1 within the rotating group
  /** Rider standing height in metres (1.66–1.94 m). */
  heightM: number;
  /** Shoulder/torso breadth multiplier relative to average (0.86–1.18). */
  buildWidth: number;
  /** Frontal area & wake multiplier relative to average (0.80–1.24); directly impacts drafting. */
  aeroScale: number;
  /** Slight posture variation: 0 = upright hoods, 1 = deep aero tuck. */
  tuckFactor: number;
  kit: RiderKit;
  s: number; // route distance, m
  lateral: number; // lateral offset on road, m (positive = right)
  /** Previous physics-step route distance for sub-frame render interpolation. */
  prevS: number;
  /** Previous physics-step lateral offset for sub-frame render interpolation. */
  prevLateral: number;
  speed: number; // m/s
  powerW: number; // current mechanical power, W
  draftReduction: number; // 0..0.48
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
  cornerEnergyJ: number; // kinetic energy still to recover after braking
  rotationPhase: number; // continuous slot phase for double paceline
  rotationRate: number; // current magnitude in slots/s along fastLaneSign
  targetRotationRate: number; // signed, positive when the left column should advance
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

export interface CourseConditions {
  exposureAt(s: number, fromDeg: number): number;
  cruiseKmh(targetKmh: number): number;
}

export interface PelotonSim {
  route: RidingLine;
  waypoints: RouteWaypoints;
  course?: CourseConditions;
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
  /** Trainer command, separate from the mechanical watts used for motion. */
  playerErgTargetW: number;
  /** Simulated work minus commanded work during a corner and its recovery. */
  ergCorner: { balanceJ: number; remainingSec: number } | null;
  /** Non-ERG power guidance for holding group pace/position or chasing. */
  playerHoldPowerW: number | null;
  /** Manual power target when ergMode is false. */
  playerTargetPowerW: number;
  notice: SimEventNotice | null;
  /** Accumulated ride metrics for the player. */
  playerRideSec: number;
  playerDistM: number;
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

export type EchelonPassSide = 'left' | 'right';

export function echelonTailPassSide(
  previousGapM: number,
  currentGapM: number,
  tailLateralDifferenceM: number,
  echelonStrength: number,
  fastLaneSign: -1 | 1,
): EchelonPassSide | null {
  if (previousGapM <= 0 || currentGapM > 0 || echelonStrength <= 0.35) return null;
  if (Math.abs(tailLateralDifferenceM) > 0.1) {
    return tailLateralDifferenceM > 0 ? 'right' : 'left';
  }
  return fastLaneSign === -1 ? 'left' : 'right';
}

const ROTATION_SLOTS_PER_SEC = 0.10;
const WARMUP_ROTATION_SLOTS_PER_SEC = 0.08;

export const DEFAULT_GROUP_CONFIGS: readonly GroupConfig[] = [
  { id: 1, name: 'Group 1', targetKmh: 42, rolloutSec: 0, colorHex: 0xef4444, cssColor: '#ef4444' },
  { id: 2, name: 'Group 2', targetKmh: 40, rolloutSec: 120, colorHex: 0xf97316, cssColor: '#f97316' },
  { id: 3, name: 'Group 3', targetKmh: 38, rolloutSec: 240, colorHex: 0xeab308, cssColor: '#eab308' },
  { id: 4, name: 'Group 4', targetKmh: 36, rolloutSec: 360, colorHex: 0x22c55e, cssColor: '#22c55e' },
  { id: 5, name: 'Group 5', targetKmh: 34, rolloutSec: 480, colorHex: 0x3b82f6, cssColor: '#3b82f6' },
  { id: 6, name: 'Peloton Plaisir', targetKmh: 32, rolloutSec: 600, colorHex: 0xa855f7, cssColor: '#a855f7' },
];

const SKIN_TONES = [0xf1c7a5, 0xe6b89c, 0xd9a17c, 0xc68b63, 0xa86f4c, 0x7c4d34] as const;

function hash01(seed: number): number {
  let x = (seed * 2654435761) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 2246822519) >>> 0;
  x = (x ^ (x >>> 13)) >>> 0;
  return x / 4294967296;
}

function generateRiderProfile(
  id: number,
  groupId: number,
  slot: number,
  isPlayer: boolean,
): Pick<RiderState, 'heightM' | 'buildWidth' | 'aeroScale' | 'tuckFactor' | 'kit'> {
  if (isPlayer) {
    return {
      heightM: 1.79,
      buildWidth: 1.0,
      aeroScale: 1.0,
      tuckFactor: 0.55,
      kit: { ...PLAYER_KIT_DEF, skinHex: 0xe6b89c },
    };
  }

  // Mix distinct archetypes within every 10-rider group (climbers, all-rounders, tall rouleurs)
  const r1 = hash01(id * 17 + groupId * 31 + slot * 7);
  const r2 = hash01(id * 29 + slot * 13 + 5);
  const r3 = hash01(id * 43 + groupId * 11 + 19);

  // Height spans 1.66 m (compact climber) to 1.94 m (tall Dutch rouleur)
  const heightM = 1.66 + r1 * 0.28;
  // Correlate shoulder breadth loosely with height + individual build variation
  const heightNorm = (heightM - 1.79) / 0.14; // roughly -1..+1
  const buildWidth = Math.max(0.85, Math.min(1.19, 1.0 + heightNorm * 0.10 + (r2 - 0.5) * 0.18));
  const tuckFactor = 0.25 + r3 * 0.65;
  // Frontal area & wake scale (~0.82 small climber to ~1.22 tall broad rouleur)
  const aeroScale = Math.max(
    0.80,
    Math.min(1.24, (heightM / 1.79) * (0.45 + 0.55 * buildWidth) * (1.04 - tuckFactor * 0.08)),
  );

  // Ensure every 10-rider group showcases a varied set of iconic WorldTour kits without clumping
  const teamDef = PRO_TEAM_KITS[(slot + (groupId - 1) * 4) % PRO_TEAM_KITS.length];
  const kit: RiderKit = {
    ...teamDef,
    skinHex: SKIN_TONES[Math.floor(hash01(id * 79 + 11) * SKIN_TONES.length)],
  };

  return { heightM, buildWidth, aeroScale, tuckFactor, kit };
}

const _sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
const CALM_WIND: WindConfig = { speedMs: 0, fromDeg: 0 };
const POSITION_TARGET_FORECAST_SEC = 3;
const POSITION_TARGET_FORECAST_STEP_SEC = 0.25;
const _powerForecastSample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };
const _playerPositionForecast = { s: 0, speed: 0 };
const MERGE_CLEARANCE_M = 1.9;
const MERGE_TIME_SEC = 1.5;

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
  halfWidth = ROAD_HALF_WIDTH_M,
): number {
  const d = Math.max(0, dsBehind);
  // Gentle diagonal cant (~0.08 m leeward per metre back) + smooth windward bias, continuous across wind flips
  const gentleSlope = Math.max(-0.09, Math.min(0.09, wakeSlope * 0.28));
  const rowGap = 1.15;
  const centerShift = Math.max(-0.32, Math.min(0.32, -wakeSlope * 0.9)) * echelonStrength;

  // Limit the shared centre, not individual riders: keep both rows apart at the edge.
  const limit = Math.max(0, Math.min(halfWidth, ROAD_HALF_WIDTH_M) - 0.45 - rowGap * 0.5);
  const center = Math.max(-limit, Math.min(limit, centerShift + d * gentleSlope));
  const echelonLeft = center - rowGap * 0.5;
  const echelonRight = center + rowGap * 0.5;

  const leftLat = -PACELINE_LANE_OFFSET_M + (echelonLeft - -PACELINE_LANE_OFFSET_M) * echelonStrength;
  const rightLat = PACELINE_LANE_OFFSET_M + (echelonRight - PACELINE_LANE_OFFSET_M) * echelonStrength;
  const wantLeft = column === 'fast' ? fastLaneSign < 0 : fastLaneSign > 0;
  return wantLeft ? leftLat : rightLat;
}

/**
 * Compute double-paceline / echelon slot offset (ds relative to group lead, lateral position)
 * for a continuous phase `u` in [0, count).
 *
 * The stadium loop geometry is fixed in world left/right lanes (u in [0, span) = left column,
 * u in [half, half + span) = right column). When crosswind flips `fastLaneSign`, riders stay in
 * their own left/right lane and only the rotation direction reverses (clockwise <-> counter-clockwise).
 */
export function doublePacelineSlot(
  u: number,
  count: number,
  fastLaneSign: -1 | 1,
  wakeSlope = 0,
  echelonStrength = 0,
  halfWidth = ROAD_HALF_WIDTH_M,
): { ds: number; lateral: number; isAdvancing: boolean; dsPerSlot: number } {
  const safeCount = Math.max(2, count);
  const half = safeCount / 2;
  const wrapped = ((u % safeCount) + safeCount) % safeCount;
  const packLength = Math.max(PACELINE_SLOT_SPACING_M, (half - 1) * PACELINE_SLOT_SPACING_M);
  const trans = Math.min(1.25, half * 0.45);
  const span = Math.max(0.25, half - trans);
  const vStraight = packLength / span;
  // +1 = clockwise (left advances, right drops); -1 = counter-clockwise (right advances, left drops)
  const rotDir = -fastLaneSign;

  const leftLatAt = (d: number) => echelonLateralForOffset(d, 'fast', -1, wakeSlope, echelonStrength, halfWidth);
  const rightLatAt = (d: number) => echelonLateralForOffset(d, 'slow', -1, wakeSlope, echelonStrength, halfWidth);

  const frontHalf = wrapped < half;
  const phase = frontHalf ? wrapped : wrapped - half;
  const direction = frontHalf ? rotDir : -rotDir;
  if (phase < span) {
    const dsBehind = frontHalf ? packLength - vStraight * phase : vStraight * phase;
    return {
      ds: -dsBehind,
      lateral: frontHalf ? leftLatAt(dsBehind) : rightLatAt(dsBehind),
      isAdvancing: direction > 0,
      dsPerSlot: direction * vStraight,
    };
  }

  // Ease acceleration in and out while keeping the lateral crossing inside half a slot.
  const turn = Math.min(0.75, trans);
  const edge = turn / 5;
  const x = phase - span - trans / 2;
  const t = Math.max(0, Math.min(1, 0.5 + x / Math.min(0.5, trans)));
  // Integrate the same trapezoidal acceleration for velocity and position on each half.
  const elapsed = Math.max(0, turn / 2 - Math.abs(x));
  const pastEdge = Math.max(0, elapsed - edge);
  const scale = edge * (turn - edge);
  const relativeSpeed = (1 - (elapsed ** 2 - pastEdge ** 2) / scale) * (x > 0 ? -1 : 1);
  const extension = vStraight * (trans / 2 - Math.abs(x) - (elapsed ** 3 - pastEdge ** 3) / (3 * scale));
  const d = frontHalf ? 0 : packLength;
  const across = 0.5 - 0.5 * Math.cos(Math.PI * t);
  const left = leftLatAt(d);
  return {
    ds: frontHalf ? extension : -packLength - extension,
    lateral: left + (rightLatAt(d) - left) * (frontHalf ? across : 1 - across),
    isAdvancing: direction * x < 0,
    dsPerSlot: direction * vStraight * relativeSpeed,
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

function playerSlot(g: GroupState, index: number, count: number, halfWidth: number) {
  return doublePacelineSlot(index + g.rotationPhase, count, g.fastLaneSign,
    g.wakeSlope, g.echelonStrength, halfWidth);
}

function openPlayerSlot(sim: PelotonSim, g: GroupState) {
  const p = sim.player;
  const joining = p.groupId === null;
  const count = g.slotCount + (joining ? 1 : 0);
  const halfWidth = lineHalfWidth(sim.route, p.s);
  const distance = (slot: ReturnType<typeof doublePacelineSlot>) =>
    Math.hypot(g.leadS + slot.ds - p.s, slot.lateral - p.lateral);
  let index = joining ? 0 : p.slotIndex;
  let slot = playerSlot(g, index, count, halfWidth);
  const currentDistance = distance(slot);
  if (!joining && (sim.ergMode || currentDistance < 1.3 ||
      p.s < g.tailS - REJOIN_GAP_M || p.s > g.frontS + REJOIN_GAP_M)) return slot;

  // Compare both columns in the expanded formation. Keep the current gap on near ties.
  let best = joining ? currentDistance : currentDistance - 0.8;
  for (let i = 0; i < count; i++) {
    const candidate = playerSlot(g, i, count, halfWidth);
    const d = distance(candidate);
    if (d < best) {
      index = i;
      slot = candidate;
      best = d;
    }
  }
  if (joining) {
    p.groupId = g.config.id;
    p.slotIndex = index - 0.5;
    reindexGroupSlots(sim, g.config.id);
  } else if (index !== p.slotIndex) {
    // Move the gap along the shorter arc, preserving AI order even across index zero.
    const forward = (index - p.slotIndex + count) % count;
    const step = forward <= count / 2 ? 1 : -1;
    const hops = Math.min(forward, count - forward);
    for (const r of sim.riders) {
      if (r.isPlayer || r.groupId !== g.config.id) continue;
      const offset = ((r.slotIndex - p.slotIndex) * step + count) % count;
      if (offset <= hops) r.slotIndex = (r.slotIndex - step + count) % count;
    }
    p.slotIndex = index;
  }
  return slot;
}

export function createPelotonSim(
  route: Route,
  waypoints: RouteWaypoints,
  options?: {
    startGroupId?: number;
    startTimeSec?: number;
    wind?: WindConfig;
    course?: CourseConditions;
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
      cornerEnergyJ: 0,
      rotationPhase: 0,
      rotationRate: 0,
      targetRotationRate: 0,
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
      const id = nextId++;
      const pos = doublePacelineSlot(slot, RIDERS_PER_GROUP, g.fastLaneSign);
      const profile = generateRiderProfile(id, g.config.id, slot, isPlayer);
      const rider: RiderState = {
        id,
        name: isPlayer ? 'You' : `G${g.config.id}-${slot + 1}`,
        isPlayer,
        bike: g.config.id === 1 ||
          (g.config.id === 2 && [1, 4, 8].includes(slot)) ||
          (g.config.id === 3 && slot === 3) ? 'aero' : 'road',
        groupId: g.config.id,
        slotIndex: slot,
        ...profile,
        s: g.leadS + pos.ds,
        lateral: pos.lateral,
        prevS: g.leadS + pos.ds,
        prevLateral: pos.lateral,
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
    route: buildRidingLine(route),
    waypoints,
    course: options?.course,
    wind,
    simTimeSec: startTimeSec,
    groups,
    riders,
    player,
    playerLine: 'fast',
    playerStartGroupId: startGroupId,
    ergMode: true,
    playerTargetCadenceRpm: NEUTRAL_CADENCE_RPM,
    playerErgTargetW: 0,
    ergCorner: null,
    playerHoldPowerW: null,
    playerTargetPowerW: 250,
    notice: { text: 'Assembling at Collection Point — Rollout at 19:00', timeSec: startTimeSec },
    playerRideSec: 0,
    playerDistM: 0,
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
    swapRider.prevS = swapRider.s;
    swapRider.prevLateral = swapRider.lateral;
  }

  sim.playerStartGroupId = groupId;
  sim.player.groupId = groupId;
  sim.player.slotIndex = 2;
  const pos = doublePacelineSlot(2, RIDERS_PER_GROUP, targetGroup.fastLaneSign);
  sim.player.s = targetGroup.leadS + pos.ds;
  sim.player.lateral = pos.lateral;
  sim.player.prevS = sim.player.s;
  sim.player.prevLateral = sim.player.lateral;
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

export function localWindAt(sim: PelotonSim, s: number): WindConfig {
  return riderWind(sim.wind, sim.course?.exposureAt(s, sim.wind.fromDeg) ?? 1);
}

export function ridePowerW(sim: PelotonSim): number {
  return sim.ergMode ? sim.playerErgTargetW : sim.player.powerW;
}

function forecastPlayerPosition(sim: PelotonSim, powerW: number): typeof _playerPositionForecast {
  let s = sim.player.s;
  let speed = sim.player.speed;

  for (let elapsed = 0; elapsed < POSITION_TARGET_FORECAST_SEC; elapsed += POSITION_TARGET_FORECAST_STEP_SEC) {
    const step = Math.min(POSITION_TARGET_FORECAST_STEP_SEC, POSITION_TARGET_FORECAST_SEC - elapsed);
    sampleRoute(sim.route, s, _powerForecastSample);
    speed = integrateRiderSpeed(
      speed,
      powerW,
      _powerForecastSample.grade,
      _powerForecastSample.radius,
      _powerForecastSample.heading,
      localWindAt(sim, s),
      sim.player.draftReduction,
      step,
      DEFAULT_RIDER_AERO,
    );
    s = Math.min(sim.route.length - 5, s + speed * step);
  }

  _playerPositionForecast.s = s;
  _playerPositionForecast.speed = speed;
  return _playerPositionForecast;
}

function nextRotationRate(group: GroupState, rate: number, speed: number, dt: number): number {
  if (group.phase === 'finished') return 0;
  const target = group.targetRotationRate * Math.min(1, Math.max(0, (speed - 2.5) / 4));
  // A bend can switch the windward side. Take four seconds to reverse at full pace.
  const change = 2 * ROTATION_SLOTS_PER_SEC * dt / 4;
  return rate + Math.max(-change, Math.min(change, target - rate));
}

function forecastGroupSlotPosition(sim: PelotonSim, group: GroupState, slotIndex: number): number {
  let leadS = group.leadS;
  let speed = group.speed;
  let rotationPhase = group.rotationPhase;
  let elapsed = 0;
  let rate = -group.fastLaneSign * group.rotationRate;

  while (elapsed < POSITION_TARGET_FORECAST_SEC) {
    const step = Math.min(POSITION_TARGET_FORECAST_STEP_SEC, POSITION_TARGET_FORECAST_SEC - elapsed);
    const previousSpeed = speed;
    speed = Math.max(0, speed + group.accel * step);
    leadS = Math.min(sim.route.length - 10, leadS + ((previousSpeed + speed) * 0.5) * step);
    rate = nextRotationRate(group, rate, speed, step);
    rotationPhase += rate * step;
    elapsed += step;
  }

  const slot = doublePacelineSlot(
    slotIndex + rotationPhase,
    group.slotCount,
    group.fastLaneSign,
    group.wakeSlope,
    group.echelonStrength,
    lineHalfWidth(sim.route, leadS),
  );
  return leadS + slot.ds;
}

const ERG_PREVIEW_SEC = 7;
const ERG_CORNER_FLOOR_W = 100;
const ERG_CORNER_RAMP_W_PER_SEC = 60;
const ERG_MAX_W = 720;

function forecastCornerWork(sim: PelotonSim, group: GroupState): number {
  // Follow the same braking and recovery plan without moving the real group.
  // Hold the current slot offset and draft; correct prediction errors from actual work.
  const future = { ...group };
  const offset = sim.player.s - group.leadS;
  const step = POSITION_TARGET_FORECAST_STEP_SEC;
  let workJ = 0;
  for (let t = 0; t < ERG_PREVIEW_SEC; t += step) {
    const s = future.leadS + offset;
    if (s >= sim.waypoints.finishS) break;
    const speed = future.speed;
    advanceGroup(sim, future, step);
    const road = sampleRoute(sim.route, s, _powerForecastSample);
    workJ += step * requiredPowerWithAccel(
      (speed + future.speed) / 2, future.accel, road.grade, road.heading,
      localWindAt(sim, s), sim.player.draftReduction,
    );
  }
  return workJ;
}

function ergTargetPower(sim: PelotonSim, group: GroupState, cornerLimited: boolean, grade: number, dt: number): number {
  const previousW = sim.playerErgTargetW;
  const watts = sim.player.powerW;
  if (cornerLimited) {
    sim.ergCorner ??= { balanceJ: 0, remainingSec: 0 };
    sim.ergCorner.remainingSec = 3 * ERG_PREVIEW_SEC;
  }
  const corner = sim.ergCorner;
  if (corner) {
    // Spread the next few seconds of work across the apex. Fade out the forecast
    // on the straight and settle the balance using actual mechanical power.
    const preview = Math.max(0, Math.min(1, corner.remainingSec / ERG_PREVIEW_SEC - 1));
    const aheadW = preview > 0 ? forecastCornerWork(sim, group) / ERG_PREVIEW_SEC : watts;
    const desiredW = watts + preview * (aheadW - watts) + corner.balanceJ / ERG_PREVIEW_SEC;
    const change = ERG_CORNER_RAMP_W_PER_SEC * dt;
    const nextW = previousW + Math.max(-change, Math.min(change, desiredW - previousW));
    const targetW = Math.max(ERG_CORNER_FLOOR_W, Math.min(ERG_MAX_W, nextW));
    corner.balanceJ += (watts - targetW) * dt;
    corner.remainingSec -= dt;
    if (corner.remainingSec <= 0) sim.ergCorner = null;
    return targetW;
  }
  const targetW = Math.min(ERG_MAX_W, watts);
  const tau = grade < 0 && targetW < previousW ? 0.45 : 1.6;
  return previousW + (targetW - previousW) * Math.min(1, dt / tau);
}

function followLane(rider: RiderState, target: number, dt: number, maxSpeed = 1.8): void {
  // Limit lane changes to about ten degrees off the line, including at walking speed.
  const step = Math.min(maxSpeed * dt, Math.max(0, rider.s - rider.prevS) * 0.18);
  rider.lateral += Math.max(-step, Math.min(step, target - rider.lateral));
}

function advanceSlotRider(sim: PelotonSim, rider: RiderState, accel: number, road: RouteSample, dt: number): void {
  const prevSpeed = rider.speed;
  rider.speed = Math.max(0, prevSpeed + accel * dt);
  rider.s = Math.min(sim.route.length - 5, rider.s + rider.speed * dt);

  // Midpoint speed makes inertial work exactly equal to the change in kinetic energy.
  rider.powerW = requiredPowerWithAccel(
    (prevSpeed + rider.speed) / 2,
    dt > 0 ? (rider.speed - prevSpeed) / dt : 0,
    road.grade,
    road.heading,
    localWindAt(sim, rider.prevS),
    rider.draftReduction,
  );
}

/** Advance one launched group and report whether the bend constrained its speed. */
function advanceGroup(sim: PelotonSim, g: GroupState, dt: number): boolean {
  g.phase = phaseForDistance(g.leadS, sim.waypoints, true);
  let cornerLimited = false;
  // Orient double-paceline / echelon so the leeward (sheltered) row advances and the windward row recedes
  sampleRoute(sim.route, g.leadS, _sample);
  const localHeading = _sample.heading;
  const localGrade = _sample.grade;
  const localRadius = _sample.radius;
  const wind = localWindAt(sim, g.leadS);
  const aw = computeApparentWind(Math.max(5, g.speed), localHeading, wind);
  // Wind from right (+crosswind) -> left (-1) is leeward/sheltered advancing row, right (+1) is windward receding wall
  const direction = Math.abs(aw.crosswindFromRight) > 0.6 ? Math.sign(aw.crosswindFromRight) : -g.fastLaneSign;
  const baseRate = g.phase === 'chaingang' ? ROTATION_SLOTS_PER_SEC
    : g.phase === 'warmup' ? WARMUP_ROTATION_SLOTS_PER_SEC : 0;
  g.targetRotationRate = direction * baseRate;

  const vaLong = Math.max(2.0, Math.max(5, g.speed) + aw.headwind);
  const targetWakeSlope = Math.max(-0.55, Math.min(0.55, -aw.crosswindFromRight / vaLong));
  const targetEchelon = Math.max(0, Math.min(1, (Math.abs(aw.crosswindFromRight) - 0.8) / 3.2));
  const adaptAlpha = Math.min(1, dt * 1.4);
  g.wakeSlope += (targetWakeSlope - g.wakeSlope) * adaptAlpha;
  g.echelonStrength += (targetEchelon - g.echelonStrength) * adaptAlpha;

  // Mass-integrated group-leader physics (F = m_eff * a):
  // Carries real momentum into bridge ramps, accelerates naturally out of corners and into tailwinds.
  let leadPowerW = 0;
  let exitW = 0;

  if (g.phase !== 'finished') {
    const warmupW = requiredPowerForSpeed(
      WARMUP_SPEED_KMH / 3.6,
      0,
      0,
      CALM_WIND,
      0,
      DEFAULT_RIDER_AERO,
    );
    const chaingangW = requiredPowerForSpeed(
      (sim.course?.cruiseKmh(g.config.targetKmh) ?? g.config.targetKmh) / 3.6,
      0,
      0,
      CALM_WIND,
      0,
      DEFAULT_RIDER_AERO,
    );

    // Gradual effort ramp across the first 80 m of rollout from standstill (never speed-gated,
    // so climbing a bridge ramp never triggers a power-collapse feedback loop) and 400 m of Main Start
    let targetW: number;
    if (g.phase === 'warmup') {
      const rolloutDist = Math.max(0, g.leadS - sim.waypoints.collectionS);
      const rolloutFrac = Math.min(1, 0.45 + (rolloutDist / 80) * 0.55);
      targetW = warmupW * rolloutFrac;
    } else {
      const mainFrac = Math.max(0, Math.min(1, (g.leadS - sim.waypoints.startS) / 400));
      targetW = warmupW + (chaingangW - warmupW) * mainFrac;
    }

    // Realistic climbing grit on Dutch bridge/viaduct ramps: riders naturally push harder over short climbs
    // instead of stalling at flat-ground wattage (~230-260 W in warmup -> ~20 km/h over a 5% ramp)
    const climbAddW =
      localGrade > 0.005
        ? Math.min(145, DEFAULT_RIDER_AERO.massKg * 9.81 * localGrade * 3.4)
        : 0;
    // Riders take on part of the headwind load and ease off with a tailwind.
    const windEffort = 0.22 * Math.tanh(aw.headwind / 3);
    const climbEffort = Math.min(0.16, Math.max(0, localGrade) * 1.5);
    if (g.speed <= 18.5) {
      leadPowerW = (targetW + climbAddW) * (1 + windEffort + climbEffort);
      if (g.phase === 'chaingang' && g.leadS >= sim.waypoints.startS + 400) {
        // Recover the kinetic energy lost to this bend over a short, bounded effort.
        exitW = Math.min(0.9 * targetW, g.cornerEnergyJ / (2.5 * DRIVETRAIN_EFF));
        leadPowerW += exitW;
      }
    }
  }

  const prevSpeed = g.speed;
  let nextSpeed = integrateRiderSpeed(
    g.speed,
    leadPowerW,
    localGrade,
    localRadius,
    localHeading,
    wind,
    0,
    dt,
    DEFAULT_RIDER_AERO,
  );
  if (g.phase === 'finished') {
    nextSpeed = Math.max(0, nextSpeed - 1.4 * dt);
  } else {
    // Ease towards the upcoming envelope, but respect the apex even if it is inside the preview.
    const preview = 1.5;
    const cap = lineValue(sim.route, sim.route.cornerSpeed, g.leadS + nextSpeed * dt);
    const ahead = lineValue(sim.route, sim.route.cornerSpeed, g.leadS + g.speed * preview);
    const limit = Math.min(cap, g.speed + (ahead - g.speed) * dt / preview);
    cornerLimited = limit < nextSpeed;
    nextSpeed = Math.min(nextSpeed, Math.max(g.speed - 2.8 * dt, limit));
    if (g.phase === 'chaingang') {
      const deltaK = 0.5 * DEFAULT_RIDER_AERO.massKg * 1.02 * (nextSpeed ** 2 - g.speed ** 2);
      // A bend can prevent the planned exit effort. Count only actual kinetic energy
      // changes while constrained, and work against wind or grade once clear.
      const recovered = cornerLimited ? deltaK : Math.max(deltaK, exitW * DRIVETRAIN_EFF * dt);
      g.cornerEnergyJ = Math.max(0, g.cornerEnergyJ - recovered);
    }
  }
  g.speed = nextSpeed;
  g.accel = dt > 0 ? (g.speed - prevSpeed) / dt : 0;
  g.leadS = Math.min(sim.route.length - 10, g.leadS + g.speed * dt);

  const rate = nextRotationRate(g, -g.fastLaneSign * g.rotationRate, g.speed, dt);
  g.rotationRate = Math.abs(rate);
  if (rate !== 0) g.fastLaneSign = rate > 0 ? -1 : 1;
  g.rotationPhase = (((g.rotationPhase + rate * dt) % g.slotCount) + g.slotCount) % g.slotCount;
  return cornerLimited;
}

/** Advance simulation by dt seconds (fixed timestep, e.g. 1/60 s). */
export function stepPelotonSim(sim: PelotonSim, dt: number): void {
  sim.simTimeSec += dt;

  // Snapshot previous positions for smooth sub-frame render interpolation
  for (let i = 0; i < sim.riders.length; i++) {
    const r = sim.riders[i];
    r.prevS = r.s;
    r.prevLateral = r.lateral;
  }

  // 1. Update each group's virtual paceline leader & rotation
  let playerCornerLimited = false;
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
    const cornerLimited = advanceGroup(sim, g, dt);
    if (sim.player.groupId !== g.config.id) continue;
    playerCornerLimited = cornerLimited;
    if (prevPhase === 'warmup' && g.phase === 'chaingang') {
      sim.notice = {
        text: `Main segment started! ${g.config.name} ramping to ${g.config.targetKmh} km/h`,
        timeSec: sim.simTimeSec,
      };
    }
  }

  // 2. Compute 2D wake drafting for all riders
  for (let i = 0; i < sim.riders.length; i++) {
    const r = sim.riders[i];
    if (r.speed < 0.5) {
      r.draftReduction = 0;
      continue;
    }
    sampleRoute(sim.route, r.s, _sample);
    r.draftReduction = computeDraftReduction(i, sim.riders, _sample.heading, localWindAt(sim, r.s));
  }

  // 3. Step AI riders with critically damped slot tracking (zero bunching/oscillation)
  // In ERG the whole formation, including the player, tracks slots already advanced by dt.
  const slotLeadTime = sim.ergMode ? dt : 0;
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
      lineHalfWidth(sim.route, r.s),
    );
    const slotVelMs = slot.dsPerSlot * g.rotationRate;
    const targetS = g.leadS + slot.ds;
    const desiredV = Math.max(0, g.speed + slotVelMs);

    // Critically damped spring-damper: zeta = 3.4 / (2 * sqrt(2.8)) ~= 1.01
    const errS = targetS - (r.s + r.speed * slotLeadTime);
    const accel = Math.max(-4.0, Math.min(2.8, 2.8 * errS + 3.4 * (desiredV - r.speed)));
    sampleRoute(sim.route, r.s, _sample);
    advanceSlotRider(sim, r, accel, _sample, dt);

    // Smooth lateral tracking into paceline/echelon slot
    followLane(r, slot.lateral, dt);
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
  let slotLocked = false;

  if (currentGroup && !currentGroup.launched) {
    // Waiting at collection point
    p.phase = 'assembly';
    const slot = doublePacelineSlot(p.slotIndex, currentGroup.slotCount, currentGroup.fastLaneSign);
    p.s = currentGroup.leadS + slot.ds;
    p.lateral = slot.lateral;
    p.speed = 0;
    p.powerW = 0;
    p.cadenceRpm = 0;
    sim.playerHoldPowerW = null;
  } else {
    sampleRoute(sim.route, p.s, _sample);
    const playerWind = localWindAt(sim, p.s);

    // Power & mechanical paceline/echelon positioning (no manual steering)
    let targetLat = 0.45; // Solo default: right-of-center
    const cadDelta = sim.playerTargetCadenceRpm - NEUTRAL_CADENCE_RPM;

    if (currentGroup && currentGroup.phase !== 'finished') {
      const slot = openPlayerSlot(sim, currentGroup);
      const slotVelMs = slot.dsPerSlot * currentGroup.rotationRate;
      const slotTargetS = currentGroup.leadS + slot.ds;
      const slotDesiredV = Math.max(0, currentGroup.speed + slotVelMs);
      slotLocked = sim.ergMode && Math.abs(cadDelta) <= 3;

      if (slotLocked) {
        // Critically damped slot-coupled ERG (zeta ~= 1.02 -> zero oscillation or brake-switch chatter).
        sim.playerLine = slot.isAdvancing ? 'fast' : 'slow';
        targetLat = slot.lateral;

        const errS = slotTargetS + cadDelta * 0.25 - (p.s + p.speed * slotLeadTime);
        const errV = slotDesiredV - p.speed;
        const accel = Math.max(-3.5, Math.min(2.2, 2.0 * errS + 2.9 * errV));
        advanceSlotRider(sim, p, accel, _sample, dt);
        sim.playerHoldPowerW = p.powerW;

        followLane(p, targetLat, dt);
      } else {
        // Active cadence modulation or measured power outside neutral ERG.
        const dsBehind = Math.max(0, currentGroup.frontS - p.s);
        const lanePosition = (line: PacelineColumn) => echelonLateralForOffset(
          dsBehind, line, currentGroup.fastLaneSign, currentGroup.wakeSlope,
          currentGroup.echelonStrength, lineHalfWidth(sim.route, p.s),
        );
        // AI positions already include this step. Compare at the same instant.
        const projectedS = p.s + p.speed * dt;
        const nearRear = !sim.ergMode && projectedS <= currentGroup.tailS + PACELINE_SLOT_SPACING_M;
        const nearFront = !sim.ergMode && projectedS >= currentGroup.frontS - PACELINE_SLOT_SPACING_M;
        const destination = nearFront ? 'slow' : 'fast';
        let mergeRider: RiderState | undefined;
        if (nearRear || nearFront) {
          const laneLat = lanePosition(destination);
          for (const r of sim.riders) {
            if (r.isPlayer || r.groupId !== p.groupId || Math.abs(r.lateral - laneLat) > 0.8) continue;
            if (sim.playerLine === destination && (nearFront ? r.s >= projectedS : r.s <= projectedS)) continue;
            if (!mergeRider || (nearFront ? r.s > mergeRider.s : r.s < mergeRider.s)) mergeRider = r;
          }
        }
        // Pull ahead of the slow line at the front, or tuck behind the fast line at the rear.
        const direction = nearFront ? 1 : -1;
        const clear = !mergeRider || direction * (projectedS - mergeRider.s) >= MERGE_CLEARANCE_M +
          Math.max(0, direction * (mergeRider.speed - p.speed)) * MERGE_TIME_SEC;
        const atFront = sim.ergMode ? p.s >= currentGroup.frontS - 0.35 : projectedS >= currentGroup.frontS;
        const atTail = (sim.ergMode ? p.s : projectedS) <= currentGroup.tailS;
        if (sim.playerLine === 'fast') {
          const wantsLongPull = sim.ergMode ? cadDelta > 3 : p.speed > currentGroup.speed + 0.45;
          if (atFront && !wantsLongPull && clear) sim.playerLine = 'slow';
        } else {
          const wantsSurge = sim.ergMode ? cadDelta > 5 : p.speed > currentGroup.speed + 1.1;
          if ((atTail || wantsSurge) && (!nearRear || clear)) sim.playerLine = 'fast';
        }
        targetLat = lanePosition(sim.playerLine);
        const merging = (nearRear || nearFront) && sim.playerLine === destination;

        const clampedAccel = Math.max(0, Math.min(0.35, currentGroup.accel));
        const accelFeedforwardW =
          clampedAccel > 0
            ? (DEFAULT_RIDER_AERO.massKg * 1.02 * clampedAccel * Math.max(1.8, p.speed)) /
              DRIVETRAIN_EFF
            : 0;

        // Target power to hold position in the current group (accounts for speed, grade, wind, draft & corner braking)
        const chase = findChaseGroup(sim);
        let rawHoldW: number;
        if (chase) {
          rawHoldW = chasePower(sim, chase, _sample);
        } else if (currentGroup.accel < -0.45 && p.speed > currentGroup.speed - 0.5) {
          rawHoldW = 0;
        } else {
          const smoothGroupAccel = Math.max(-0.55, Math.min(0.55, currentGroup.accel));
          const paceHoldW = requiredPowerWithAccel(
            currentGroup.speed, smoothGroupAccel, _sample.grade, _sample.heading,
            playerWind, p.draftReduction, DEFAULT_RIDER_AERO,
          );
          if (sim.ergMode) {
            rawHoldW = paceHoldW;
          } else {
            const playerForecast = forecastPlayerPosition(sim, p.powerW);
            const desiredPositionForecast = mergeRider && (merging || atFront || atTail)
              ? forecastGroupSlotPosition(sim, currentGroup, mergeRider.slotIndex) +
                direction * PACELINE_SLOT_SPACING_M
              : forecastGroupSlotPosition(sim, currentGroup, p.slotIndex);
            const positionMismatchM = desiredPositionForecast - playerForecast.s;
            // Constant acceleration over three seconds shifts position by half of the mismatch.
            const correctionAccel = positionMismatchM / (POSITION_TARGET_FORECAST_SEC ** 2);

            sampleRoute(sim.route, playerForecast.s, _powerForecastSample);
            const forecastWind = localWindAt(sim, playerForecast.s);
            const baselinePowerW = requiredPowerWithAccel(
              playerForecast.speed,
              smoothGroupAccel,
              _powerForecastSample.grade,
              _powerForecastSample.heading,
              forecastWind,
              p.draftReduction,
              DEFAULT_RIDER_AERO,
            );
            const correctedPowerW = requiredPowerWithAccel(
              playerForecast.speed,
              smoothGroupAccel + correctionAccel,
              _powerForecastSample.grade,
              _powerForecastSample.heading,
              forecastWind,
              p.draftReduction,
              DEFAULT_RIDER_AERO,
            );
            rawHoldW = Math.max(0, paceHoldW + correctedPowerW - baselinePowerW);
          }
        }
        const holdAlpha = Math.min(1, dt / 0.5);
        sim.playerHoldPowerW =
          sim.playerHoldPowerW === null
            ? rawHoldW
            : sim.playerHoldPowerW + (rawHoldW - sim.playerHoldPowerW) * holdAlpha;

        let targetPowerW: number;
        if (sim.ergMode) {
          const baseW =
            requiredPowerForSpeed(
              currentGroup.speed,
              _sample.grade,
              _sample.heading,
              playerWind,
              p.draftReduction,
              DEFAULT_RIDER_AERO,
            ) + accelFeedforwardW;
          const cadScale = cadDelta > 0 ? 8.0 : CADENCE_MOD_W_PER_RPM;
          targetPowerW = Math.max(0, Math.min(850, baseW + cadDelta * cadScale));
          const alpha = Math.min(1, dt / 0.75);
          p.powerW += (targetPowerW - p.powerW) * alpha;
        } else {
          p.powerW = sim.playerTargetPowerW;
        }

        p.speed = integrateRiderSpeed(
          p.speed,
          p.powerW,
          _sample.grade,
          _sample.radius,
          _sample.heading,
          playerWind,
          p.draftReduction,
          dt,
          DEFAULT_RIDER_AERO,
        );
        // Still apply corner braking when approaching a tight bend with the pack
        if (currentGroup.accel < -0.4 && p.speed > currentGroup.speed + 0.4) {
          const brakeDecel = Math.min(3.0, -currentGroup.accel + (p.speed - currentGroup.speed) * 1.0);
          p.speed = Math.max(0, p.speed - brakeDecel * dt);
        }
        p.s = Math.min(sim.route.length - 5, p.s + p.speed * dt);
        followLane(p, targetLat, dt, merging ? 2 * PACELINE_LANE_OFFSET_M / MERGE_TIME_SEC : undefined);
      }
    } else {
      // Solo riding (dropped or finished)
      if (p.phase === 'finished') {
        sim.playerHoldPowerW = null;
      } else {
        const chase = findChaseGroup(sim);
        const approaching = findApproachingGroup(sim);
        if (chase) {
          sim.playerHoldPowerW = chasePower(sim, chase, _sample);
        } else if (approaching && approaching.gapM < 150) {
          const matchSpeed = approaching.group.launched
            ? approaching.group.speed
            : approaching.group.config.targetKmh / 3.6;
          const rawHoldW = Math.max(
            0,
            Math.min(
              850,
              requiredPowerForSpeed(
                matchSpeed,
                _sample.grade,
                _sample.heading,
                playerWind,
                p.draftReduction,
                DEFAULT_RIDER_AERO,
              ),
            ),
          );
          const holdAlpha = Math.min(1, dt / 0.5);
          sim.playerHoldPowerW =
            sim.playerHoldPowerW === null
              ? rawHoldW
              : sim.playerHoldPowerW + (rawHoldW - sim.playerHoldPowerW) * holdAlpha;
        } else {
          sim.playerHoldPowerW = null;
        }
      }
      if (sim.ergMode) {
        const soloCruiseMs = p.phase === 'finished' ? 0 : 33 / 3.6;
        const baseW = requiredPowerForSpeed(
          soloCruiseMs,
          _sample.grade,
          _sample.heading,
          playerWind,
          p.draftReduction,
          DEFAULT_RIDER_AERO,
        );
        const targetW =
          p.phase === 'finished'
            ? 0
            : Math.max(0, Math.min(850, baseW + cadDelta * (CADENCE_MOD_W_PER_RPM * 1.4)));
        const alpha = Math.min(1, dt / 0.8);
        p.powerW += (targetW - p.powerW) * alpha;
      } else {
        p.powerW = sim.playerTargetPowerW;
      }

      p.speed = integrateRiderSpeed(
        p.speed,
        p.powerW,
        _sample.grade,
        _sample.radius,
        _sample.heading,
        playerWind,
        p.draftReduction,
        dt,
        DEFAULT_RIDER_AERO,
      );
      p.s = Math.min(sim.route.length - 5, p.s + p.speed * dt);
      followLane(p, targetLat, dt);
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
            text: `Dropped from ${droppedFrom}! Chase back or match a following group.`,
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
            if (sim.ergMode) {
              p.groupId = g.config.id;
              // ERG rejoins at the rotating rear turnaround.
              const count = g.slotCount + 1;
              const rear = Math.round(count - 0.625 - g.rotationPhase);
              p.slotIndex = ((rear % count) + count) % count - 0.5;
              reindexGroupSlots(sim, g.config.id);
              sim.playerLine = 'slow';
            } else {
              const slot = openPlayerSlot(sim, g);
              sim.playerLine = slot.isAdvancing ? 'fast' : 'slow';
            }
            sim.playerHoldPowerW = null;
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
  const activeErg = sim.ergMode && p.phase !== 'assembly' && p.phase !== 'finished';
  if (activeErg && slotLocked && currentGroup) {
    sim.playerErgTargetW = ergTargetPower(sim, currentGroup, playerCornerLimited, _sample.grade, dt);
  } else {
    sim.ergCorner = null;
    sim.playerErgTargetW = activeErg ? p.powerW : 0;
  }

  if (p.phase === 'warmup' || p.phase === 'chaingang') {
    sim.playerRideSec += dt;
    sim.playerDistM += p.speed * dt;
    sim.playerEnergyJ += ridePowerW(sim) * dt;
    sim.playerDraftSum += p.draftReduction;
    sim.playerDraftSamples += 1;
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
  for (const r of sim.riders) {
    r.prevS = r.s;
    r.prevLateral = r.lateral;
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

/** Warp directly to just before the Main Segment Start with the player's group. */
export function skipToMainSegment(sim: PelotonSim): void {
  sim.ergCorner = null;
  const targetS = Math.max(sim.waypoints.collectionS + 50, sim.waypoints.startS - 100);
  const g = sim.groups[(sim.player.groupId ?? sim.playerStartGroupId) - 1];
  const warmupMs = WARMUP_SPEED_KMH / 3.6;
  const transitSec = (targetS - sim.waypoints.collectionS) / warmupMs;
  sim.simTimeSec = g.config.rolloutSec + transitSec;

  for (const grp of sim.groups) {
    const elapsed = sim.simTimeSec - grp.config.rolloutSec;
    grp.cornerEnergyJ = 0;
    grp.rotationRate = elapsed >= 0 ? WARMUP_ROTATION_SLOTS_PER_SEC : 0;
    if (elapsed >= 0) {
      grp.launched = true;
      grp.leadS = Math.min(sim.waypoints.finishS - 200, sim.waypoints.collectionS + elapsed * warmupMs);
      grp.speed = warmupMs;
      grp.phase = phaseForDistance(grp.leadS, sim.waypoints, true);
      sampleRoute(sim.route, grp.leadS, _sample);
      const aw = computeApparentWind(warmupMs, _sample.heading, localWindAt(sim, grp.leadS));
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
        lineHalfWidth(sim.route, r.s),
      );
      r.s = grp.leadS + slot.ds;
      r.lateral = slot.lateral;
      r.prevS = r.s;
      r.prevLateral = r.lateral;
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

export function findChaseGroup(sim: PelotonSim) {
  const p = sim.player;
  if (sim.ergMode || p.phase === 'finished' || p.phase === 'assembly') return null;
  let group: GroupState | null = null;
  for (const g of sim.groups) {
    if (!g.launched || g.phase === 'finished' || (p.groupId !== null && g.config.id !== p.groupId)) continue;
    if (g.tailS - p.s <= REJOIN_GAP_M || (group && g.tailS >= group.tailS)) continue;
    group = g;
  }
  if (!group) return null;
  const gapM = group.tailS - p.s;
  const following = findApproachingGroup(sim);
  if (following?.group.launched && following.etaSec !== null && following.gapM < Math.min(150, gapM)) return null;
  const closing = p.speed - group.speed;
  return { group, gapM, etaSec: closing > 0.2 ? gapM / closing : null };
}

function chasePower(sim: PelotonSim, chase: { group: GroupState; gapM: number }, sample: RouteSample): number {
  // Aim above pack pace, tapering the speed advantage as the rear wheel approaches.
  const speed = chase.group.speed + Math.max(0.6, Math.min(1.5, chase.gapM / 25));
  const accel = Math.max(0, Math.min(0.25, (speed - sim.player.speed) / 8));
  return requiredPowerWithAccel(speed, accel, sample.grade, sample.heading, localWindAt(sim, sim.player.s),
    sim.player.draftReduction, DEFAULT_RIDER_AERO);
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
