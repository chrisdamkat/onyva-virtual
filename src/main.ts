import './style.css';
import gpxRaw from '../ONYVA27.gpx?raw';
import { createPelotonSim, stepPelotonSim } from './peloton.ts';
import { buildRoute, computeWaypoints, parseGpx } from './route.ts';
import { ROUTE_STRUCTURES, applyStructures } from './structures.ts';
import { ChaingangScene } from './scene.ts';
import { ChaingangHud } from './hud.ts';

function boot(): void {
  const app = document.querySelector<HTMLDivElement>('#app')!;
  app.innerHTML = `
    <div id="loading">Loading ONYVA27.gpx route &amp; building Brabant 3D world…</div>
    <div id="viewport"></div>
  `;

  const points = parseGpx(gpxRaw);
  const route = buildRoute(points);
  applyStructures(route, ROUTE_STRUCTURES);
  const waypoints = computeWaypoints(route);
  const sim = createPelotonSim(route, waypoints);

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const scene = new ChaingangScene(viewport, route, waypoints, sim.riders.length);
  const hud = new ChaingangHud(app, sim, {
    onCycleCamera: () => scene.cycleCamera(),
  });

  // Keyboard controls
  const keys = new Set<string>();
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const code = e.code;
    keys.add(code);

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

  window.addEventListener('resize', () => {
    scene.resize(viewport.clientWidth, viewport.clientHeight);
  });

  document.querySelector('#loading')?.remove();

  // Fixed 60 Hz physics loop decoupled from rendering
  const FIXED_DT = 1 / 60;
  let accumulator = 0;
  let lastTime = performance.now();
  let hudTimer = 0;

  function frame(now: number): void {
    const rawDt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;

    // Surge input (in ERG mode boosts cadence +12 rpm; in manual mode boosts +90 W)
    const surge = keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('Space');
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
      accumulator -= FIXED_DT;
    }

    if (surge) {
      sim.playerTargetPowerW = savedPower;
      sim.playerTargetCadenceRpm = savedCadence;
    }

    scene.render(sim, rawDt);

    hudTimer += rawDt;
    if (hudTimer >= 0.05) {
      hud.update(sim);
      hudTimer = 0;
    }

    requestAnimationFrame(frame);
  }

  hud.update(sim);
  requestAnimationFrame(frame);
}

boot();
