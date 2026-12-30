import { describe, expect, it } from 'vitest';
import {
  advanceSimTime,
  createPelotonSim,
  DEFAULT_GROUP_CONFIGS,
  doublePacelineSlot,
  echelonTailPassSide,
  echelonLateralForOffset,
  findChaseGroup,
  localWindAt,
  stepPelotonSim,
} from './peloton.ts';
import { onyvaCourse } from './onyvaCourse.ts';
import { DEFAULT_RIDER_AERO, DRIVETRAIN_EFF, integrateRiderSpeed, requiredPowerForSpeed } from './physics.ts';
import { bikeCornering, buildRidingLine } from './ridingLine.ts';
import { buildRoute, sampleRoute, type GpxPoint } from './route.ts';

function makeStraightRoute(lengthKm = 15): ReturnType<typeof buildRoute> {
  const pts: GpxPoint[] = [];
  const degPerKm = 1 / 111.195;
  for (let i = 0; i <= lengthKm * 10; i++) {
    pts.push({
      lat: 51.45 + (i * 0.1) * degPerKm,
      lon: 5.42,
      ele: 17,
    });
  }
  return buildRoute(pts, 5);
}

describe('double paceline & multi-group simulation', () => {
  it('tapers aero bikes by starting group, including the player', () => {
    const route = makeStraightRoute();
    const waypoints = { collectionS: 500, startS: 900, finishS: 12000 };
    for (const { id: startGroupId } of DEFAULT_GROUP_CONFIGS) {
      const sim = createPelotonSim(route, waypoints, { startGroupId, startTimeSec: 0 });
      const counts = sim.groups.map(({ config }) =>
        sim.riders.filter((r) => r.groupId === config.id && r.bike === 'aero').length,
      );
      expect(counts.slice(0, 3)).toEqual([10, 3, 1]);
      expect(counts.slice(3).every((count) => count === 0)).toBe(true);
      expect(sim.player.bike).toBe(startGroupId === 1 ? 'aero' : 'road');
    }
  });

  it('identifies when an echelon tail passes and which side it passes on', () => {
    expect(echelonTailPassSide(2, -0.1, 0.8, 0.7, -1)).toBe('right');
    expect(echelonTailPassSide(2, 0, -0.8, 0.7, 1)).toBe('left');
    expect(echelonTailPassSide(2, -0.1, 0, 0.7, -1)).toBe('left');
    expect(echelonTailPassSide(2, -0.1, 0.8, 0.35, -1)).toBeNull();
    expect(echelonTailPassSide(-0.1, -2, 0.8, 0.7, -1)).toBeNull();
    expect(echelonTailPassSide(2, 1, 0.8, 0.7, -1)).toBeNull();
  });

  it('detects the tail rider passing a player who is riding in the same echelon', () => {
    const route = makeStraightRoute(15);
    const waypoints = { collectionS: 500, startS: 900, finishS: 12000 };
    const sim = createPelotonSim(route, waypoints, {
      startGroupId: 1, startTimeSec: 0, wind: { speedMs: 6, fromDeg: 225 },
    });
    const group = sim.groups[0];
    let passingSide: 'left' | 'right' | null = null;

    for (let i = 0; i < 6000 && !passingSide; i++) {
      stepPelotonSim(sim, 1 / 60);
      let tailRider: (typeof sim.riders)[number] | null = null;
      for (const rider of sim.riders) {
        if (rider.groupId === group.config.id && !rider.isPlayer && (!tailRider || rider.s < tailRider.s)) {
          tailRider = rider;
        }
      }

      if (tailRider) {
        passingSide = echelonTailPassSide(
          sim.player.prevS - tailRider.prevS,
          sim.player.s - tailRider.s,
          tailRider.lateral - sim.player.lateral,
          group.echelonStrength,
          group.fastLaneSign,
        );
      }
    }

    expect(passingSide).not.toBeNull();
  });

  it('rotates riders smoothly through advancing and dropping columns without overlapping at turnarounds', () => {
    const startFast = doublePacelineSlot(0, 10, -1);
    const frontApex = doublePacelineSlot(4.375, 10, -1);
    const dropping = doublePacelineSlot(6, 10, -1);
    const tailApex = doublePacelineSlot(9.375, 10, -1);

    expect(startFast.isAdvancing).toBe(true);
    expect(startFast.lateral).toBeLessThan(0);
    // Front turnaround pulls ahead (> 0.6 m) before peeling across; tail drops behind
    expect(frontApex.ds).toBeGreaterThan(0.6);
    expect(tailApex.ds).toBeLessThan(startFast.ds - 0.6);
    expect(dropping.isAdvancing).toBe(false);
    expect(dropping.lateral).toBeGreaterThan(0);

    // Check pairwise 2D clearance across a full rotation (no rider overlaps another)
    let minDist = Infinity;
    for (let phase = 0; phase < 10; phase += 0.25) {
      const slots = Array.from({ length: 10 }, (_, i) => doublePacelineSlot(i + phase, 10, -1));
      for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
          const d = Math.hypot(slots[i].ds - slots[j].ds, slots[i].lateral - slots[j].lateral);
          if (d < minDist) minDist = d;
        }
      }
    }
    expect(minDist).toBeGreaterThan(1.3);
  });

  it('launches groups on staggered 19:00 schedule and transitions from warmup to chaingang', () => {
    const route = makeStraightRoute(15);
    const waypoints = { collectionS: 500, startS: 1200, finishS: 12000 };
    const sim = createPelotonSim(route, waypoints, { startGroupId: 1, startTimeSec: -10 });

    expect(sim.groups[0].launched).toBe(false);
    expect(sim.groups[1].launched).toBe(false);

    // Advance past 19:00:00 (Group 1 rolls out, Group 2 still waiting)
    advanceSimTime(sim, 15);
    expect(sim.groups[0].launched).toBe(true);
    expect(sim.groups[0].phase).toBe('warmup');
    expect(sim.groups[1].launched).toBe(false);

    // Advance past 19:02:00 (Group 2 rolls out; Group 1 reaches main chaingang segment)
    advanceSimTime(sim, 125);
    expect(sim.groups[1].launched).toBe(true);
    expect(sim.groups[0].phase).toBe('chaingang');
  });

  it('preserves row spacing and rider clearance in crosswinds on a three-metre path', () => {
    for (const slope of [-0.55, 0.55]) {
      const left = echelonLateralForOffset(12, 'fast', -1, slope, 1, 1.5);
      const right = echelonLateralForOffset(12, 'slow', -1, slope, 1, 1.5);
      expect(right - left).toBeCloseTo(1.15);
      expect(Math.max(Math.abs(left), Math.abs(right))).toBeLessThanOrEqual(1.05);
    }
  });

  it('forms a subtle crosswind echelon with windward receding coverage and leeward advancing row', () => {
    // Wind from right -> leeward advancing row is left (fastLaneSign = -1), windward receding wall is right (+), wakeSlope < 0
    const slowFront = echelonLateralForOffset(0, 'slow', -1, -0.35, 1);
    const slowBack = echelonLateralForOffset(8, 'slow', -1, -0.35, 1);
    const fastFront = echelonLateralForOffset(0, 'fast', -1, -0.35, 1);

    // Windward receding row sits on the right (+), leeward advancing row sits tucked to its left (-)
    expect(slowFront).toBeGreaterThan(fastFront + 0.8);
    // Gentle diagonal cant across 8 m (between 0.3 m and 1.0 m total, not slammed across the road)
    const slant = slowFront - slowBack;
    expect(slant).toBeGreaterThan(0.3);
    expect(slant).toBeLessThan(1.0);
  });

  it('stays smoothly in the group at 90 rpm in ERG mode and modulates power with cadence', () => {
    const route = makeStraightRoute(15);
    const waypoints = { collectionS: 500, startS: 900, finishS: 12000 };
    const sim = createPelotonSim(route, waypoints, { startGroupId: 1, startTimeSec: 0 });

    expect(sim.ergMode).toBe(true);
    // Ride for 80 seconds at neutral 90 rpm through warmup and into 42 km/h chaingang
    advanceSimTime(sim, 80);
    expect(sim.player.groupId).toBe(1);
    expect(sim.groups[0].phase).toBe('chaingang');
    const powerAt90 = sim.player.powerW;

    // Spin up cadence to 105 rpm -> power ramps smoothly upward
    sim.playerTargetCadenceRpm = 105;
    advanceSimTime(sim, 1.5);
    expect(sim.player.powerW).toBeGreaterThan(powerAt90 + 40);

    // Drop cadence low (55 rpm) -> player eases off and gets dropped from Group 1
    sim.playerTargetCadenceRpm = 55;
    advanceSimTime(sim, 35);
    expect(sim.player.groupId).toBeNull();
  });

  it('requires mechanical speed-matching to latch onto a catching group', () => {
    const route = makeStraightRoute(15);
    const waypoints = { collectionS: 500, startS: 1000, finishS: 12000 };
    const sim = createPelotonSim(route, waypoints, { startGroupId: 1, startTimeSec: 0 });

    // Switch to manual power and coast at 0 W while Group 1 rides away -> dropped
    sim.ergMode = false;
    sim.playerTargetPowerW = 0;
    advanceSimTime(sim, 30);
    expect(sim.player.groupId).toBeNull();

    // Advance to t=130 while player stays at 0 km/h and Group 2 accelerates past from behind:
    // stationary rider should NOT magically snap into a moving group
    sim.player.s = 650; // ahead of collection so Group 2 is already at full warm-up speed (~8.3 m/s)
    sim.player.speed = 0;
    sim.player.lateral = -0.5;
    advanceSimTime(sim, 115); // t = 145, Group 2 passed 650 at ~8.3 m/s while player stood still
    expect(sim.player.groupId).toBeNull();
    expect(sim.player.lateral).toBe(-0.5);

    // Now place player just ahead of Group 3 (launches at t=240) and spin up to match speed
    advanceSimTime(sim, 95); // t = 240, Group 3 launches
    advanceSimTime(sim, 20); // t = 260, Group 3 rolling at ~8.3 m/s around s=660
    const g3 = sim.groups[2];
    sim.player.s = g3.frontS + 4;
    sim.player.speed = g3.speed - 1.0; // matched within REJOIN_MAX_SPEED_DIFF_MS
    sim.playerTargetPowerW = 240;

    for (let i = 0; i < 60 && sim.player.groupId === null; i++) {
      stepPelotonSim(sim, 0.1);
    }
    expect(sim.player.groupId).toBe(3);
  });

  it.each([-1, 1])('follows the pavement and steers into a mirrored right-angle turn (%i)', (side) => {
    const points = makeCornerPoints(side);
    const road = buildRoute(points, 5);
    const line = buildRidingLine(road);
    const offset = (s: number) => {
      const i = s / road.step;
      const j = s / line.step;
      return (line.x[j] - road.x[i]) * Math.cos(road.heading[i]) +
        (line.z[j] - road.z[i]) * Math.sin(road.heading[i]);
    };
    expect(side * offset(2970)).toBeLessThan(0);
    expect(side * offset(3000)).toBeGreaterThan(0);
    expect(side * offset(3030)).toBeLessThan(0);
    for (let s = 2960; s <= 3040; s++) {
      const i = Math.round(s / line.step);
      expect(line.halfWidth[i]).toBeGreaterThan(0.72 + 0.3);
      const dx = line.x[i + 1] - line.x[i - 1];
      const dz = line.z[i + 1] - line.z[i - 1];
      expect(dx * Math.cos(line.heading[i]) + dz * Math.sin(line.heading[i])).toBeCloseTo(0, 5);
    }
    const slow = bikeCornering(line, 3000, 0, 2, 1);
    const fast = bikeCornering(line, 3000, 0, 4, 1);
    expect(side * slow.steer).toBeLessThan(0);
    expect(side * fast.lean).toBeLessThan(side * slow.lean);
    expect(fast.steer).toBeCloseTo(slow.steer);
    expect(bikeCornering(line, 3000, 0, 0, 1).lean).toBeCloseTo(0);
  });

  function makeCornerPoints(side: number, degrees = 90): GpxPoint[] {
    // Route heading north with a single turn at km 3.0
    const pts: GpxPoint[] = [];
    const degLat = 1 / 111.195;
    const degLon = 1 / (111.195 * Math.cos((51.45 * Math.PI) / 180));
    for (let i = 0; i <= 300; i++) {
      pts.push({ lat: 51.45 + i * 0.01 * degLat, lon: 5.42, ele: 17 });
    }
    const angle = degrees * Math.PI / 180;
    for (let i = 1; i <= 300; i++) {
      pts.push({
        lat: 51.45 + (3 + i * 0.01 * Math.cos(angle)) * degLat,
        lon: 5.42 + side * i * 0.01 * Math.sin(angle) * degLon,
        ele: 17,
      });
    }
    return pts;
  }

  it('carries cruising speed through a shallow kink but still slows for a hairpin', () => {
    const apexKmh = (degrees: number) => {
      const line = buildRidingLine(buildRoute(makeCornerPoints(1, degrees), 5));
      return 3.6 * Math.min(...line.cornerSpeed.slice(2980, 3021));
    };
    expect(apexKmh(25)).toBeGreaterThan(42);
    expect(apexKmh(150)).toBeLessThan(17);
  });

  it('holds a steady pace between linked bends and builds effort after the last apex', () => {
    const points = makeCornerPoints(1).slice(0, 308);
    const secondTurn = points[307];
    for (let i = 1; i <= 150; i++) {
      points.push({ ...secondTurn, lat: secondTurn.lat + i * 0.01 / 111.195 });
    }
    const sim = createPelotonSim(buildRoute(points, 5), { collectionS: 100, startS: 200, finishS: 4400 }, {
      startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1),
    });
    advanceSimTime(sim, 240);
    const g = sim.groups[0];
    const between: number[] = [];
    const exit: number[] = [];
    let peakBetweenW = 0;
    for (let i = 0; i < 90 * 60 && g.leadS < 3150; i++) {
      stepPelotonSim(sim, 1 / 60);
      if (g.leadS >= 3000 && g.leadS < 3070) {
        between.push(g.speed * 3.6);
        peakBetweenW = Math.max(peakBetweenW, sim.player.powerW);
      }
      if (g.leadS >= 3065) exit.push(sim.player.powerW);
    }
    expect(Math.max(...between) - Math.min(...between)).toBeLessThan(3);
    expect(peakBetweenW).toBeLessThan(400);
    expect(Math.max(...exit)).toBeGreaterThan(500);
    expect(Math.max(...exit.slice(30).map((w, i) => w - exit[i]))).toBeLessThan(300);
    expect(g.speed * 3.6).toBeGreaterThan(37);
  });

  it('varies pack speed with wind direction and slows through corners before accelerating out', () => {
    const route = buildRoute(makeCornerPoints(1), 5);
    const wp = { collectionS: 100, startS: 200, finishS: 5500 };

    // Compare headwind (from N = 0 deg) vs tailwind (from S = 180 deg) on the north-bound straight
    const simHead = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: 0,
      wind: { speedMs: 4.5, fromDeg: 0 },
    });
    const simTail = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: 0,
      wind: { speedMs: 4.5, fromDeg: 180 },
    });
    advanceSimTime(simHead, 120);
    advanceSimTime(simTail, 120);
    expect(simTail.groups[0].speed * 3.6).toBeGreaterThan(simHead.groups[0].speed * 3.6 + 8);

    // Calm wind: approach the 90-degree corner at s=3000 m, verify slowdown at apex, speedup after,
    // AND verify the player stays inside the peloton with a smooth trainer command.
    const simCorner = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: 0,
      wind: { speedMs: 0, fromDeg: 0 },
    });
    let speedBefore = 0;
    let approachKmh = 0;
    let peakBraking = 0;
    let minCornerSpeed = Infinity;
    let exitKmh = 0;
    let speedAfter = 0;
    let maxAheadOfFront = -Infinity;
    let maxPowerJump = 0;
    let prevPower = 0;
    const exitPower: number[] = [];
    for (let i = 0; i < 4500; i++) {
      stepPelotonSim(simCorner, 0.1);
      const g = simCorner.groups[0];
      const s = g.leadS;
      const kmh = g.speed * 3.6;
      if (s > 2600 && s < 2700) speedBefore = Math.max(speedBefore, kmh);
      if (s >= 2940 && !approachKmh) approachKmh = kmh;
      if (s > 2800 && s < 3000) peakBraking = Math.max(peakBraking, -g.accel);
      if (s > 2960 && s < 3040) minCornerSpeed = Math.min(minCornerSpeed, kmh);
      if (s > 2960 && s < 3060) exitPower.push(simCorner.player.powerW);
      if (s >= 3060 && !exitKmh) exitKmh = kmh;
      if (s > 3400 && s < 3600) speedAfter = Math.max(speedAfter, kmh);
      if (s > 2500 && s < 3600) {
        maxAheadOfFront = Math.max(maxAheadOfFront, simCorner.player.s - g.frontS);
        if (prevPower > 0) {
          maxPowerJump = Math.max(maxPowerJump, Math.abs(simCorner.playerErgTargetW - prevPower));
        }
        prevPower = simCorner.playerErgTargetW;
      }
    }
    expect(speedBefore).toBeGreaterThan(40);
    expect(approachKmh).toBeLessThan(speedBefore - 3);
    expect(peakBraking).toBeLessThan(0.8);
    expect(minCornerSpeed).toBeGreaterThan(21);
    expect(minCornerSpeed).toBeLessThan(speedBefore - 7);
    // At 10 Hz, check the actual one-second rise, not the filtered trainer command.
    expect(Math.max(...exitPower.slice(10).map((w, i) => w - exitPower[i]))).toBeLessThan(350);
    expect(exitKmh).toBeGreaterThan(37);
    expect(speedAfter).toBeGreaterThan(minCornerSpeed + 7);
    expect(speedAfter).toBeLessThan(speedBefore + 0.5);
    expect(maxAheadOfFront).toBeLessThan(2.5);
    expect(maxPowerJump).toBeLessThan(35);
  });

  it('spreads ERG work across the apex without replacing mechanical coasting or the exit sprint', () => {
    const sim = createPelotonSim(buildRoute(makeCornerPoints(1), 5), {
      collectionS: 100, startS: 200, finishS: 5500,
    }, { startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1) });
    advanceSimTime(sim, 240);
    const g = sim.groups[0];
    const targets: number[] = [];
    let beforeApexW = 0;
    let peakMechanicalW = 0;
    let workJ = 0;
    let targetWorkJ = 0;
    for (let i = 0; i < 90 * 60 && g.leadS < 3400; i++) {
      stepPelotonSim(sim, 1 / 60);
      if (g.leadS < 2800) continue;
      const target = sim.playerErgTargetW;
      targets.push(target);
      workJ += sim.player.powerW / 60;
      targetWorkJ += target / 60;
      peakMechanicalW = Math.max(peakMechanicalW, sim.player.powerW);
      if (g.leadS > 2990 && g.leadS < 3000 && sim.player.powerW === 0) beforeApexW = target;
    }
    expect(Math.min(...targets)).toBeCloseTo(100);
    expect(beforeApexW).toBeGreaterThan(150);
    expect(peakMechanicalW).toBeGreaterThan(600);
    expect(Math.max(...targets)).toBeLessThan(0.8 * peakMechanicalW);
    // The KICKR receives discrete commands at least 650 ms (39 frames) apart.
    expect(Math.max(...targets.slice(39).map((w, i) => Math.abs(w - targets[i])))).toBeLessThan(41);
    expect(Math.abs(targetWorkJ / workJ - 1)).toBeLessThan(0.02);
  });

  it('smoothly catches back up when swinging across at the tail or dangling behind the pack', () => {
    const route = makeStraightRoute(15);
    const wp = { collectionS: 100, startS: 200, finishS: 12000 };
    const sim = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: 0,
      wind: { speedMs: 3.8, fromDeg: 225 },
    });

    // Ride up to full chaingang speed
    advanceSimTime(sim, 90);
    expect(sim.player.groupId).toBe(1);

    // Place player 6 m behind the tail of the group (dangling in last position)
    const g = sim.groups[0];
    sim.player.s = g.tailS - 6;
    sim.player.speed = g.speed - 0.8;

    // At neutral 90 rpm ERG, player should smoothly close the gap back into the pack within 20 s
    advanceSimTime(sim, 20);
    expect(sim.player.groupId).toBe(1);
    expect(sim.player.s).toBeGreaterThan(g.tailS - 1.5);
  });

  it('eases into each ten-second handoff after a steady exposed pull at unchanged group pace', () => {
    const sim = createPelotonSim(makeStraightRoute(6), { collectionS: 100, startS: 500, finishS: 5500 }, {
      startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1),
    });
    advanceSimTime(sim, 220);
    const group = sim.groups[0];
    const dt = 1 / 60;
    const startS = group.leadS;
    const pulls = new Set<number>();
    let leader = sim.riders.reduce((a, b) => a.s > b.s ? a : b);
    let takeover = -1;
    let maxPowerError = 0;
    const power: number[] = [];
    let maxHalfSecondChange = 0;
    let maxAccel = 0;
    let maxHandoffGap = 0;
    for (let i = 0; i < 110 / dt; i++) {
      const before = sim.riders.map(r => r.speed);
      stepPelotonSim(sim, dt);
      const first = sim.riders.reduce((a, b) => a.s > b.s ? a : b);
      if (first !== leader) {
        if (takeover >= 0) {
          expect((i - takeover) * dt).toBeCloseTo(10, 1);
          pulls.add(leader.id);
        }
        leader = first;
        takeover = i;
      }
      power.push(sim.player.powerW);
      if (i >= 30) maxHalfSecondChange = Math.max(maxHalfSecondChange, Math.abs(power[i] - power[i - 30]));
      if (takeover >= 0 && (i - takeover) * dt < 1.2) {
        const exposedW = requiredPowerForSpeed(leader.speed, 0, 0, sim.wind, 0);
        maxPowerError = Math.max(maxPowerError, Math.abs(leader.powerW - exposedW));
        expect(leader.speed).toBeGreaterThan(group.speed);
      }
      let advancingFront = -Infinity;
      sim.riders.forEach((r, j) => {
        maxAccel = Math.max(maxAccel, Math.abs(r.speed - before[j]) / dt);
        if (r.speed > group.speed && r.speed >= before[j] - 0.005 * dt) {
          advancingFront = Math.max(advancingFront, r.s);
        }
      });
      maxHandoffGap = Math.max(maxHandoffGap, leader.s - advancingFront);
    }
    expect(pulls.size).toBe(sim.riders.length);
    expect(maxPowerError).toBeLessThan(2);
    expect(maxHalfSecondChange).toBeLessThan(40);
    expect(maxAccel).toBeLessThan(0.1);
    expect(maxHandoffGap).toBeLessThan(2.5);
    expect((group.leadS - startS) / 110 * 3.6).toBeCloseTo(42, 2);
  });

  it('accounts for kinetic energy for all riders through both turns of a tailwind rotation', () => {
    const sim = createPelotonSim(makeStraightRoute(6), { collectionS: 100, startS: 500, finishS: 5500 }, {
      startTimeSec: 0, wind: { speedMs: 3.8, fromDeg: 180 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1),
    });
    advanceSimTime(sim, 200);
    const p = sim.player;
    const dt = 1 / 60;
    let frontWorkJ = 0;
    let rearWorkJ = 0;
    let maxErrorJ = 0;
    let minClearance = Infinity;
    for (let i = 0; i < 100 / dt; i++) {
      const before = sim.riders.map(r => r.speed);
      stepPelotonSim(sim, dt);
      sim.riders.forEach((r, j) => {
        const steadyW = requiredPowerForSpeed((before[j] + r.speed) / 2, 0, 0, localWindAt(sim, r.prevS), r.draftReduction);
        const workJ = (r.powerW - steadyW) * DRIVETRAIN_EFF * dt;
        const deltaK = 0.5 * DEFAULT_RIDER_AERO.massKg * 1.02 * (r.speed ** 2 - before[j] ** 2);
        maxErrorJ = Math.max(maxErrorJ, Math.abs(workJ - deltaK));
        if (r === p && p.s >= sim.groups[0].frontS) frontWorkJ += workJ;
        if (r === p && p.s <= sim.groups[0].tailS) rearWorkJ += workJ;
        for (let k = 0; k < j; k++) {
          const other = sim.riders[k];
          minClearance = Math.min(minClearance, Math.hypot(r.s - other.s, r.lateral - other.lateral));
        }
      });
    }
    expect(frontWorkJ).toBeLessThan(0);
    expect(rearWorkJ).toBeGreaterThan(0);
    expect(maxErrorJ).toBeLessThan(0.01);
    expect(minClearance).toBeGreaterThan(1.3);
  });

  it('reduces wind at rider height and blends shelter only from the upwind verge', () => {
    // Northbound at the one-sided woodland, isolated from the surveyed structures.
    const route = makeStraightRoute(38);
    route.x.fill(50000);
    const sim = createPelotonSim(route, { collectionS: 100, startS: 500, finishS: 37500 }, {
      course: onyvaCourse(route), wind: { speedMs: 4, fromDeg: 90 },
    });
    const woods = localWindAt(sim, 36700).speedMs;
    sim.wind.fromDeg = 270;
    const edge = localWindAt(sim, 36600).speedMs;
    const open = localWindAt(sim, 36700).speedMs;
    expect(woods).toBeLessThan(edge);
    expect(edge).toBeLessThan(open);
    expect(open).toBeGreaterThan(2);
    expect(open).toBeLessThan(3);
    sim.wind.speedMs = 0;
    expect(localWindAt(sim, 36700).speedMs).toBe(0);
  });

  it('does not switch effort abruptly at 92% of group pace', () => {
    const sim = createPelotonSim(makeStraightRoute(6), { collectionS: 100, startS: 500, finishS: 5500 }, {
      startTimeSec: 0, wind: { speedMs: 4, fromDeg: 0 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1),
    });
    advanceSimTime(sim, 180);
    const group = sim.groups[0];
    const accel = (fraction: number) => {
      group.speed = group.config.targetKmh / 3.6 * fraction;
      stepPelotonSim(sim, 1 / 60);
      return group.accel;
    };
    expect(Math.abs(accel(0.9199) - accel(0.9201))).toBeLessThan(0.001);
  });

  it('releases climbing load while still powering the actual acceleration downhill', () => {
    const route = makeStraightRoute(5);
    const crest = 1600;
    for (let i = 0; i < route.grade.length; i++) {
      const x = i * route.step - crest;
      if (Math.abs(x) <= 100) route.grade[i] = -0.05 * Math.sin(x * Math.PI / 100);
    }
    const sim = createPelotonSim(route, { collectionS: 100, startS: 500, finishS: 4500 }, {
      startGroupId: 1, startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 },
    });
    const p = sim.player;
    for (let i = 0; i < 15000 && p.s < crest; i++) stepPelotonSim(sim, 1 / 60);
    expect(p.s).toBeGreaterThanOrEqual(crest);
    const crestTargetW = sim.playerErgTargetW;
    const sample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 0 };
    const dt = 1 / 60;
    for (let i = 0; i < 240; i++) {
      sampleRoute(route, p.s, sample);
      const before = p.speed;
      stepPelotonSim(sim, dt);
      // Applying the calculated power should reproduce the slot's speed change.
      const mid = (before + p.speed) / 2;
      const next = integrateRiderSpeed(mid, p.powerW, sample.grade, sample.radius, sample.heading,
        sim.wind, p.draftReduction, dt);
      expect(next - mid).toBeCloseTo(p.speed - before, 6);
    }
    expect(sim.playerErgTargetW).toBeLessThan(crestTargetW);
  });

  it('maintains realistic climbing speed (~18-24 km/h) and avoids downhill power spikes over an overpass during warmup', () => {
    const route = makeStraightRoute(5);
    // Inject a 6.5 m viaduct: +5.2% climb (1500..1680 m), flat deck (1680..1740 m), -5.2% descent (1740..1920 m)
    for (let j = 0; j < route.grade.length; j++) {
      const s = j * route.step;
      if (s >= 1500 && s <= 1680) {
        const t = (s - 1500) / 180;
        route.grade[j] = 0.052 * Math.sin(t * Math.PI);
      } else if (s >= 1740 && s <= 1920) {
        const t = (s - 1740) / 180;
        route.grade[j] = -0.052 * Math.sin(t * Math.PI);
      }
    }
    const wp = { collectionS: 100, startS: 4500, finishS: 4900 };
    const sim = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: 0,
      wind: { speedMs: 3.8, fromDeg: 225 },
    });

    let minClimbKmh = Infinity;
    let maxDescentPowerW = 0;
    for (let i = 0; i < 3600; i++) {
      stepPelotonSim(sim, 0.1);
      const g = sim.groups[0];
      if (g.leadS >= 1500 && g.leadS <= 1700) {
        minClimbKmh = Math.min(minClimbKmh, g.speed * 3.6);
      }
      if (sim.player.s >= 1780 && sim.player.s <= 1920) {
        maxDescentPowerW = Math.max(maxDescentPowerW, sim.player.powerW);
      }
      if (g.leadS > 2000) break;
    }
    expect(minClimbKmh).toBeGreaterThan(17);
    expect(minClimbKmh).toBeLessThan(27);
    expect(maxDescentPowerW).toBeLessThan(150);
  });

  it('reverses rotation direction on crosswind flip without swapping left/right paceline lanes', () => {
    for (let u = 0; u < 10; u += 0.5) {
      const cw = doublePacelineSlot(u, 10, -1, 0, 0);
      const ccw = doublePacelineSlot(u, 10, 1, 0, 0);
      // Every rider stays at the exact same (ds, lateral) when rotation reverses
      expect(ccw.ds).toBeCloseTo(cw.ds, 6);
      expect(ccw.lateral).toBeCloseTo(cw.lateral, 6);
      // Velocity along the loop reverses sign
      expect(ccw.dsPerSlot).toBeCloseTo(-cw.dsPerSlot, 6);
    }
    // Left column (u = 1) advances clockwise (-1) and drops back counter-clockwise (+1)
    expect(doublePacelineSlot(1, 10, -1).isAdvancing).toBe(true);
    expect(doublePacelineSlot(1, 10, 1).isAdvancing).toBe(false);
    // Right column (u = 6) drops back clockwise (-1) and advances counter-clockwise (+1)
    expect(doublePacelineSlot(6, 10, -1).isAdvancing).toBe(false);
    expect(doublePacelineSlot(6, 10, 1).isAdvancing).toBe(true);
  });

  it('reverses the advancing column without a speed surge when the wind changes sides', () => {
    const sim = createPelotonSim(makeStraightRoute(6), { collectionS: 100, startS: 500, finishS: 5500 }, {
      startTimeSec: 0, wind: { speedMs: 3.8, fromDeg: 90 }, groupConfigs: DEFAULT_GROUP_CONFIGS.slice(0, 1),
    });
    advanceSimTime(sim, 220);
    const group = sim.groups[0];
    expect(group.fastLaneSign).toBe(-1);
    sim.wind.fromDeg = 270;
    let maxAccel = 0;
    for (let i = 0; i < 5 * 60; i++) {
      const before = sim.riders.map(r => r.speed);
      stepPelotonSim(sim, 1 / 60);
      sim.riders.forEach((r, j) => {
        maxAccel = Math.max(maxAccel, Math.abs(r.speed - before[j]) * 60);
      });
    }
    expect(group.fastLaneSign).toBe(1);
    expect(maxAccel).toBeLessThan(0.3);
  });

  it('opens the nearest gap in either column and moves it across index zero without shuffling AI order', () => {
    const sim = createPelotonSim(makeStraightRoute(), { collectionS: 500, startS: 600, finishS: 12000 },
      { startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 } });
    sim.ergMode = false;
    sim.playerTargetPowerW = 0;
    advanceSimTime(sim, 80);
    const g = sim.groups[0];
    const p = sim.player;
    expect(p.groupId).toBeNull();
    g.rotationPhase = 2;
    const aiOrder = () => sim.riders.filter(r => !r.isPlayer && r.groupId === 1)
      .sort((a, b) => a.slotIndex - b.slotIndex).map(r => r.id);
    const before = aiOrder();
    const moveTo = (index: number) => {
      const pos = doublePacelineSlot(index + g.rotationPhase, 10, g.fastLaneSign);
      p.s = g.leadS + pos.ds;
      p.lateral = pos.lateral;
      p.speed = g.speed;
      const s = p.s;
      stepPelotonSim(sim, 1 / 60);
      expect(p.groupId).toBe(1);
      expect(p.slotIndex).toBe(index);
      expect(Math.abs(p.s - s)).toBeLessThan(0.3);
      const indices = sim.riders.filter(r => r.groupId === 1).map(r => r.slotIndex);
      expect(indices.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    };
    moveTo(9);
    moveTo(0);
    expect(aiOrder()).toEqual([...before.slice(1), before[0]]);
    moveTo(5);
    const next = doublePacelineSlot(6 + g.rotationPhase, 10, g.fastLaneSign);
    p.s += (g.leadS + next.ds - p.s) * 0.55;
    stepPelotonSim(sim, 1 / 60);
    expect(p.slotIndex).toBe(5);
  });

  it('chases back on measured watts without locking into a rotating slot after rejoining', () => {
    const sim = createPelotonSim(makeStraightRoute(), { collectionS: 500, startS: 600, finishS: 12000 },
      { startGroupId: 1, startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 } });
    advanceSimTime(sim, 80);
    const g = sim.groups[0];
    sim.ergMode = false;
    sim.playerTargetPowerW = 0;
    for (let i = 0; i < 400 && sim.player.groupId !== null; i++) stepPelotonSim(sim, 0.1);
    expect(sim.player.groupId).toBeNull();
    expect(findChaseGroup(sim)?.group).toBe(g);
    expect(findChaseGroup(sim)?.etaSec).toBeNull();
    sim.playerTargetPowerW = 1100;
    stepPelotonSim(sim, 0.1);
    expect(sim.player.powerW).toBe(1100);
    let closing = false;
    for (let i = 0; i < 900 && sim.player.groupId === null; i++) {
      sim.playerTargetPowerW = sim.playerHoldPowerW ?? 0;
      stepPelotonSim(sim, 0.1);
      if (findChaseGroup(sim)?.etaSec != null) closing = true;
    }
    expect(closing).toBe(true);
    expect(sim.player.groupId).toBe(1);
    const slot = () => doublePacelineSlot(sim.player.slotIndex + g.rotationPhase, g.slotCount, g.fastLaneSign);
    expect(g.leadS + slot().ds).toBeLessThan(g.tailS + 2);
    let maxSlotError = 0;
    for (let i = 0; i < 900; i++) {
      if (sim.playerHoldPowerW !== null) sim.playerTargetPowerW = sim.playerHoldPowerW * 0.95;
      stepPelotonSim(sim, 0.1);
      expect(sim.player.powerW).toBe(sim.playerTargetPowerW);
      if (i > 180) {
        maxSlotError = Math.max(maxSlotError, Math.abs(sim.player.s - g.leadS - slot().ds));
      }
    }
    expect(maxSlotError).toBeGreaterThan(1.5);
    sim.playerTargetPowerW = 1000;
    advanceSimTime(sim, 12);
    expect(sim.player.s).toBeGreaterThan(g.frontS + 8);
  });

  it('computes target hold power in non-ERG power-meter mode', () => {
    const route = makeStraightRoute(15);
    const wp = { collectionS: 500, startS: 900, finishS: 12000 };
    const sim = createPelotonSim(route, wp, {
      startGroupId: 1,
      startTimeSec: -5,
      wind: { speedMs: 0, fromDeg: 0 },
    });
    sim.ergMode = false;

    // During assembly before rollout, target hold power is null
    stepPelotonSim(sim, 0.1);
    expect(sim.playerHoldPowerW).toBeNull();

    // Advance past rollout into chaingang while matching the reported target hold power
    for (let i = 0; i < 1000; i++) {
      if (sim.playerHoldPowerW !== null) {
        sim.playerTargetPowerW = sim.playerHoldPowerW;
      }
      stepPelotonSim(sim, 0.1);
    }

    expect(sim.groups[0].phase).toBe('chaingang');
    expect(sim.player.groupId).toBe(1);
    expect(sim.playerHoldPowerW).not.toBeNull();
    expect(sim.playerHoldPowerW!).toBeGreaterThan(150);
    expect(sim.playerHoldPowerW!).toBeLessThan(500);
  });

  it('raises the non-ERG target behind the slot and lowers it ahead of the slot', () => {
    const targetAtSlotError = (errorM: number): number => {
      const sim = createPelotonSim(makeStraightRoute(), { collectionS: 500, startS: 600, finishS: 12000 },
        { startGroupId: 1, startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 } });
      advanceSimTime(sim, 80);

      const g = sim.groups[0];
      const slot = doublePacelineSlot(sim.player.slotIndex + g.rotationPhase, g.slotCount, g.fastLaneSign);
      sim.ergMode = false;
      sim.playerHoldPowerW = null;
      sim.player.speed = g.speed;
      // Isolate the position correction from drafting without triggering a slot change.
      for (const rider of sim.riders) {
        if (!rider.isPlayer) rider.lateral = 10;
      }
      sim.player.lateral = slot.lateral;
      sim.player.s = g.leadS + slot.ds - errorM;
      const index = sim.player.slotIndex;
      stepPelotonSim(sim, 0.01);
      expect(sim.player.slotIndex).toBe(index);

      return sim.playerHoldPowerW!;
    };

    const behindTargetW = targetAtSlotError(0.5);
    const aheadTargetW = targetAtSlotError(-0.5);
    expect(behindTargetW - aheadTargetW).toBeGreaterThan(90);
    expect(behindTargetW - aheadTargetW).toBeLessThan(125);
  });

  const turnCases = ([
    { dt: 0.1, sign: -1 }, { dt: 1 / 60, sign: -1 },
    { dt: 0.1, sign: 1 }, { dt: 1 / 60, sign: 1 },
  ] as const).flatMap(c => [{ ...c, end: 'front' }, { ...c, end: 'rear' }]);
  it.each(turnCases)('waits for clearance and adjusts power through the $end turn (dt=$dt, lane=$sign)', ({ dt, sign, end }) => {
    const sim = createPelotonSim(makeStraightRoute(), { collectionS: 500, startS: 600, finishS: 12000 },
      { startGroupId: 1, startTimeSec: 0, wind: { speedMs: 0, fromDeg: 0 } });
    advanceSimTime(sim, 80);

    const g = sim.groups[0];
    sim.ergMode = false;
    const front = end === 'front';
    const direction = front ? 1 : -1;
    const from = front ? 'fast' : 'slow';
    const to = front ? 'slow' : 'fast';
    sim.playerLine = from;
    const p = sim.player;
    g.fastLaneSign = sign;
    const entry = (sign === -1 ? 8.75 : 0) + (front ? g.slotCount / 2 : 0);
    g.rotationPhase = (entry - p.slotIndex + g.slotCount) % g.slotCount;
    for (const r of sim.riders) {
      if (r.groupId !== p.groupId) continue;
      const slot = doublePacelineSlot(r.slotIndex + g.rotationPhase, g.slotCount, g.fastLaneSign);
      r.s = g.leadS + slot.ds;
      r.lateral = slot.lateral;
      r.speed = g.speed;
    }
    const wheelIndex = (p.slotIndex - sign + g.slotCount) % g.slotCount;
    const wheel = sim.riders.find(r => r.groupId === p.groupId && r.slotIndex === wheelIndex)!;
    const initialLat = p.lateral;
    const gap = () => direction * (p.s - wheel.s);
    sim.playerTargetPowerW = 220;
    sim.playerHoldPowerW = null;
    p.s = wheel.s - direction * 0.8;
    stepPelotonSim(sim, dt);
    expect(sim.playerLine).toBe(from);

    p.s = wheel.s + direction * 0.5;
    stepPelotonSim(sim, dt);
    expect(sim.playerLine).toBe(from);
    expect(p.lateral).toBeCloseTo(initialLat);
    const waitingW = sim.playerHoldPowerW!;
    for (let t = 0; t < 8 && sim.playerLine === from; t += dt) {
      sim.playerTargetPowerW = sim.playerHoldPowerW!;
      stepPelotonSim(sim, dt);
    }
    expect(sim.playerLine).toBe(to);
    expect(gap()).toBeGreaterThan(1.85);
    expect(Math.abs(p.lateral - initialLat)).toBeLessThanOrEqual(dt + 0.001);
    for (let t = 0; t < 1.6; t += dt) {
      sim.playerTargetPowerW = sim.playerHoldPowerW!;
      stepPelotonSim(sim, dt);
      expect(gap()).toBeGreaterThan(1.8);
      expect(p.powerW).toBe(sim.playerTargetPowerW);
    }
    expect(p.lateral).toBeCloseTo(-initialLat);
    if (front) expect(sim.playerHoldPowerW!).toBeLessThan(waitingW);
    else expect(sim.playerHoldPowerW!).toBeGreaterThan(waitingW);
  });
});
