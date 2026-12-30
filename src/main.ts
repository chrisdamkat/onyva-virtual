import './style.css';
import gpxRaw from '../ONYVA27.gpx?raw';
import { ActivityRecorder, downloadFitFile } from './activityExport.ts';
import { ROUTE_ENV } from './environment.ts';
import { onyvaCourse } from './onyvaCourse.ts';
import {
  NEUTRAL_CADENCE_RPM,
  createPelotonSim,
  echelonTailPassSide,
  localWindAt,
  stepPelotonSim,
} from './peloton.ts';
import { AIR_DENSITY, DEFAULT_RIDER_AERO, computeApparentWind } from './physics.ts';
import { ROAD_PROFILE } from './roadProfile.ts';
import { ROAD_NETWORK } from './roads.ts';
import { SAMPLE_STEP_M, buildRoute, computeWaypoints, parseGpx, prependCollectionSquare, sampleRoute, type RouteSample } from './route.ts';
import { ROUTE_STRUCTURES, applyStructures } from './structures.ts';
import { HeartRateMonitor, SmartTrainer, ZwiftClick } from './trainer.ts';
import { ChaingangScene } from './scene.ts';
import { ChaingangHud } from './hud.ts';

/** Shift all s-indexed baked route tables when an approach segment is prepended before GPX[0]. */
function shiftBakedRouteDistances(offsetM: number): void {
  if (offsetM <= 0) return;
  for (const st of ROUTE_STRUCTURES) {
    st.s0 += offsetM;
    st.s1 += offsetM;
  }
  for (const j of ROAD_NETWORK.junctions) j.s += offsetM;
  for (const t of ROUTE_ENV.towns) if (t.s > 0) t.s += offsetM;
  for (const r of ROUTE_ENV.roads) if (r.s > 0) r.s += offsetM;
  for (const w of ROUTE_ENV.waters) w.s += offsetM;
  for (const lm of ROUTE_ENV.landmarks) lm.s += offsetM;
  if (ROAD_PROFILE.widths) ROAD_PROFILE.widths.start += offsetM;
  for (const seg of ROAD_PROFILE.segments) {
    if (seg.s0 > 0) seg.s0 += offsetM;
    seg.s1 += offsetM;
  }
  for (const l of ROAD_PROFILE.lamps) l.s += offsetM;
  for (let i = 0; i < ROAD_PROFILE.drempels.length; i++) ROAD_PROFILE.drempels[i] += offsetM;
  for (let i = 0; i < ROAD_PROFILE.crossings.length; i++) ROAD_PROFILE.crossings[i] += offsetM;
}

function boot(): void {
  const app = document.querySelector<HTMLDivElement>('#app')!;
  app.innerHTML = `
    <div id="loading">Loading ONYVA27.gpx route &amp; building Brabant 3D world…</div>
    <div id="viewport"></div>
  `;

  const rawPoints = parseGpx(gpxRaw);
  const { points, offsetM, origin } = prependCollectionSquare(rawPoints);
  shiftBakedRouteDistances(offsetM);
  const route = buildRoute(points, SAMPLE_STEP_M, origin);
  applyStructures(route, ROUTE_STRUCTURES);
  const waypoints = computeWaypoints(route);
  const sim = createPelotonSim(route, waypoints, { course: onyvaCourse(route) });

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const scene = new ChaingangScene(viewport, route, waypoints, sim.riders.length);
  const trainer = new SmartTrainer();
  const shift = (direction: 1 | -1): void => {
    if (!sim.ergMode && trainer.isConnected && trainer.telemetry.hasControl) {
      trainer.shift(direction);
    }
  };
  const click = new ZwiftClick(shift, (status, error) => {
    hud.setClickStatus(status);
    if (error || status === 'connected') {
      sim.notice = {
        text: error ? `Zwift Click: ${error}` : 'Click connected — use +/− in KICKR SIM mode',
        timeSec: sim.simTimeSec,
      };
    }
  });
  let heartRateBpm: number | undefined;
  let heartRateAtMs = -Infinity;
  const heartRate = new HeartRateMonitor((status, bpm, error) => {
    heartRateBpm = bpm;
    heartRateAtMs = performance.now();
    hud.setHeartRate(status, bpm);
    if (error) sim.notice = { text: `Heart rate: ${error}`, timeSec: sim.simTimeSec };
  });
  const recorder = new ActivityRecorder();
  let touchSurgeActive = false;
  const hud = new ChaingangHud(app, sim, {
    onToggleClick: () => void click.toggle(),
    onToggleHeartRate: () => void heartRate.toggle(),
    onShift: shift,
    onCycleCamera: () => scene.cycleCamera(),
    onSurgeChange: (active) => {
      touchSurgeActive = active;
    },
    onToggleTrainer: () => {
      if (trainer.isConnected) {
        trainer.disconnect();
      } else {
        void trainer.connect();
      }
    },
    onExportActivity: () => {
      if (!recorder.hasData) return;
      const bytes = recorder.toFitBytes({
        name: `Onyva Virtual — Group ${sim.playerStartGroupId}`,
      });
      const filename = downloadFitFile(bytes);
      const km = (sim.playerDistM / 1000).toFixed(2);
      sim.notice = {
        text: `Exported ${filename} (${recorder.pointCount} pts · ${km} km)`,
        timeSec: sim.simTimeSec,
      };
    },
  });

  let prevTrainerStatus = trainer.telemetry.status;
  hud.setTrainerStatus(trainer.telemetry, sim);
  trainer.subscribe((t, powerSampleW) => {
    if (sim.player.phase === 'chaingang' && t.status === 'connected' && powerSampleW !== undefined) {
      recorder.addPowerSample(powerSampleW);
    }
    if (t.status !== prevTrainerStatus) {
      if (t.status === 'connected') {
        if (t.hasControl) {
          // Ensure neutral slot-lock in ERG mode so any natural pedaling cadence stays cleanly in the pack
          sim.playerTargetCadenceRpm = NEUTRAL_CADENCE_RPM;
          sim.notice = {
            text: `Connected to ${t.deviceName ?? 'Smart Trainer'} (FTMS ERG & SIM control active)`,
            timeSec: sim.simTimeSec,
          };
        } else {
          // Power-only meter (e.g. 4iiii): no ERG resistance control — rider must match target power
          sim.ergMode = false;
          sim.playerTargetPowerW = t.powerW;
          sim.notice = {
            text: `Connected to ${t.deviceName ?? 'Power Meter'} (power meter — no ERG; match target W to stay in position)`,
            timeSec: sim.simTimeSec,
          };
        }
      } else if (prevTrainerStatus === 'connected' && t.status === 'disconnected') {
        sim.notice = { text: 'Trainer / power meter disconnected — reverted to keyboard/slider controls.', timeSec: sim.simTimeSec };
      } else if (t.error) {
        sim.notice = { text: `Sensor error: ${t.error}`, timeSec: sim.simTimeSec };
      }
      prevTrainerStatus = t.status;
    }
    hud.setTrainerStatus(t, sim);
  });
  const trainerSample: RouteSample = { x: 0, z: 0, ele: 0, ground: 0, heading: 0, grade: 0, radius: 10000 };

  // Keyboard controls
  const keys = new Set<string>();
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const code = e.code;
    keys.add(code);
    if (trainer.isConnected && ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown'].includes(code)) {
      if (!e.repeat) shift(code === 'KeyW' || code === 'ArrowUp' ? 1 : -1);
      return;
    }

    if (code === 'KeyW' || code === 'ArrowUp') {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.min(120, sim.playerTargetCadenceRpm + 2);
      } else {
        sim.playerTargetPowerW = Math.min(650, sim.playerTargetPowerW + 10);
      }
    } else if (code === 'KeyS' || code === 'ArrowDown') {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.max(50, sim.playerTargetCadenceRpm - 2);
      } else {
        sim.playerTargetPowerW = Math.max(0, sim.playerTargetPowerW - 10);
      }
    } else if (code === 'KeyR' && sim.ergMode) {
      sim.playerTargetCadenceRpm = 90;
    } else if (code === 'KeyC') {
      hud.setCameraLabel(scene.cycleCamera());
    }
  });
  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });
  window.addEventListener('blur', () => {
    keys.clear();
    touchSurgeActive = false;
  });

  const handleResize = (): void => {
    scene.resize(viewport.clientWidth, viewport.clientHeight);
  };
  window.addEventListener('resize', handleResize);
  window.addEventListener('orientationchange', handleResize);
  window.visualViewport?.addEventListener('resize', handleResize);

  // Keep mobile screens awake while riding (Screen Wake Lock API)
  let wakeLock: WakeLockSentinel | null = null;
  const acquireWakeLock = async (): Promise<void> => {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || wakeLock) return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLock === sentinel) wakeLock = null;
      });
    } catch {
      // Ignore if denied or unsupported in current context
    }
  };
  window.addEventListener('pointerdown', () => void acquireWakeLock(), { once: true });
  window.addEventListener('keydown', () => void acquireWakeLock(), { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void acquireWakeLock();
  });

  document.querySelector('#loading')?.remove();

  // Fixed 60 Hz physics loop decoupled from rendering
  const FIXED_DT = 1 / 60;
  let accumulator = 0;
  let lastTime = performance.now();
  let hudTimer = 0;
  const lastTailPassTimes = new Map<number, number>();

  function frame(now: number): void {
    const rawDt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;

    // Live smart trainer (KICKR / FTMS) or power meter (4iiii / BLE CPS) input
    if (trainer.isConnected) {
      const t = trainer.telemetry;
      if (!t.hasControl) {
        // Power-only meters (e.g. 4iiii) have no ERG control: live power drives rider physics directly
        sim.ergMode = false;
        sim.playerTargetPowerW = t.powerW;
      } else if (sim.ergMode) {
        // ERG mode always stays locked in the rotating peloton slot at any cadence and sends required watts to trainer
        sim.playerTargetCadenceRpm = NEUTRAL_CADENCE_RPM;
      } else {
        // In SIM (road-feel) mode, real trainer watts drive the player directly
        sim.playerTargetPowerW = t.powerW;
      }
    }

    // Surge input (in ERG mode boosts cadence +12 rpm; in manual mode boosts +90 W)
    const surge = !trainer.isConnected && (touchSurgeActive || keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('Space'));
    const savedPower = sim.playerTargetPowerW;
    const savedCadence = sim.playerTargetCadenceRpm;
    if (surge) {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.min(125, savedCadence + 12);
      } else {
        sim.playerTargetPowerW = Math.min(750, savedPower + 90);
      }
    }

    accumulator += rawDt;
    while (accumulator >= FIXED_DT) {
      stepPelotonSim(sim, FIXED_DT);
      let passingCue: { side: 'left' | 'right'; gapM: number } | null = null;
      for (const group of sim.groups) {
        const groupId = group.config.id;
        if (
          sim.player.phase !== 'assembly' &&
          sim.player.phase !== 'finished' &&
          group.launched &&
          group.phase !== 'finished'
        ) {
          let tailRider: (typeof sim.riders)[number] | null = null;
          for (const rider of sim.riders) {
            if (rider.groupId === groupId && !rider.isPlayer && (!tailRider || rider.s < tailRider.s)) {
              tailRider = rider;
            }
          }

          if (tailRider) {
            const side = echelonTailPassSide(
              sim.player.prevS - tailRider.prevS,
              sim.player.s - tailRider.s,
              tailRider.lateral - sim.player.lateral,
              group.echelonStrength,
              group.fastLaneSign,
            );
            const lastPassTime = lastTailPassTimes.get(groupId) ?? -Infinity;
            if (side && sim.simTimeSec - lastPassTime >= 3) {
              const gapM = sim.player.s - tailRider.s;
              if (!passingCue || Math.abs(gapM) < Math.abs(passingCue.gapM)) {
                passingCue = { side, gapM };
              }
              lastTailPassTimes.set(groupId, sim.simTimeSec);
            }
          }
        }
      }
      if (passingCue) hud.showLastRiderCue(passingCue.side, sim.simTimeSec);
      accumulator -= FIXED_DT;
    }

    if (surge) {
      sim.playerTargetPowerW = savedPower;
      sim.playerTargetCadenceRpm = savedCadence;
    }

    // Send resistance / ERG commands back to controllable FTMS trainers and reflect real crank cadence on avatar
    if (trainer.isConnected) {
      const t = trainer.telemetry;
      if (t.hasCadence) {
        sim.player.cadenceRpm = t.cadenceRpm;
      }
      if (t.hasControl) {
        if (sim.ergMode) {
          trainer.setErgPower(sim.playerErgTargetW, now);
        } else {
          sampleRoute(sim.route, sim.player.s, trainerSample);
          const aw = computeApparentWind(sim.player.speed, trainerSample.heading, localWindAt(sim, sim.player.s));
          const gradePct = sim.player.phase === 'assembly' ? 0 : trainerSample.grade * 100;
          const cdaEff = DEFAULT_RIDER_AERO.baseCda * (1 - sim.player.draftReduction);
          const cw = 0.5 * AIR_DENSITY * cdaEff;
          trainer.setSimulationParams(aw.headwind, gradePct, DEFAULT_RIDER_AERO.crr, cw, now);
        }
      }
    }

    // Don't repeat a stale reading if BLE notifications stop without a disconnect.
    recorder.record(sim, Date.now(), now - heartRateAtMs < 5000 ? heartRateBpm : undefined, trainer.isConnected);

    const renderAlpha = Math.max(0, Math.min(1, accumulator / FIXED_DT));
    scene.render(sim, rawDt, renderAlpha);

    hudTimer += rawDt;
    if (hudTimer >= 0.05) {
      hud.setExportEnabled(recorder.hasData);
      hud.update(sim, trainer.virtualGear);
      hudTimer = 0;
    }

    requestAnimationFrame(frame);
  }

  hud.update(sim, trainer.virtualGear);
  requestAnimationFrame(frame);
}

boot();
