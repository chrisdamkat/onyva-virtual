import {
  DEFAULT_GROUP_CONFIGS,
  NEUTRAL_CADENCE_RPM,
  ROAD_HALF_WIDTH_M,
  advanceSimTime,
  findApproachingGroup,
  formatEventClock,
  selectStartGroup,
  setGroupTargetSpeed,
  skipToMainSegment,
  skipToPlayerRollout,
  type PelotonSim,
} from './peloton.ts';
import {
  DEFAULT_RIDER_AERO,
  compassLabel,
  computeApparentWind,
} from './physics.ts';
import { sampleRoute, type RouteSample } from './route.ts';
import type { CameraMode } from './scene.ts';

export interface HudCallbacks {
  onCycleCamera: () => CameraMode;
}

export class ChaingangHud {
  private readonly clockEl: HTMLElement;
  private readonly phaseBadgeEl: HTMLElement;
  private readonly groupBadgeEl: HTMLElement;
  private readonly noticeEl: HTMLElement;
  private readonly powerValEl: HTMLElement;
  private readonly wkgValEl: HTMLElement;
  private readonly speedValEl: HTMLElement;
  private readonly cadenceValEl: HTMLElement;
  private readonly draftLabelEl: HTMLElement;
  private readonly draftPctEl: HTMLElement;
  private readonly draftBarEl: HTMLElement;
  private readonly distValEl: HTMLElement;
  private readonly remValEl: HTMLElement;
  private readonly gradeValEl: HTMLElement;
  private readonly windInfoEl: HTMLElement;

  private readonly controlSlider: HTMLInputElement;
  private readonly controlDownBtn: HTMLButtonElement;
  private readonly controlUpBtn: HTMLButtonElement;
  private readonly ergModeBtn: HTMLButtonElement;
  private readonly controlHintsEl: HTMLElement;
  private readonly camBtn: HTMLButtonElement;
  private readonly startGroupSelect: HTMLSelectElement;
  private readonly groupSpeedSlider: HTMLInputElement;
  private readonly groupSpeedLabel: HTMLElement;
  private readonly windSpeedSlider: HTMLInputElement;
  private readonly windSpeedLabel: HTMLElement;
  private readonly windDirSlider: HTMLInputElement;
  private readonly windDirLabel: HTMLElement;

  private readonly radarCanvas: HTMLCanvasElement;
  private readonly radarCtx: CanvasRenderingContext2D;
  private readonly sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000 };

  constructor(root: HTMLElement, sim: PelotonSim, callbacks: HudCallbacks) {
    const hud = document.createElement('div');
    hud.className = 'hud-layer';
    hud.innerHTML = `
      <div>
        <div class="top-bar">
          <div class="panel clock-panel">
            <span class="clock-time" id="hud-clock">18:58:30</span>
            <span class="badge badge-assembly" id="hud-phase">Assembly</span>
            <span class="badge" id="hud-group" style="background:#ef4444;color:#fff;">Group 1 · 42 km/h</span>
            <div class="btn-row">
              <button id="btn-skip-30">+30s</button>
              <button id="btn-skip-rollout">Rollout</button>
              <button id="btn-skip-start">Main Start</button>
              <button id="btn-cam">Cam: Chase</button>
            </div>
          </div>

          <div class="panel settings-panel">
            <div>
              <label for="sel-group"><span>Start Group (Assembly)</span></label>
              <select id="sel-group">
                ${DEFAULT_GROUP_CONFIGS.map(
                  (g) =>
                    `<option value="${g.id}">${g.name} — ${g.targetKmh} km/h (19:${String(Math.floor(g.rolloutSec / 60)).padStart(2, '0')})</option>`,
                ).join('')}
              </select>
            </div>
            <div>
              <label><span>Group Pace</span><span id="lbl-group-speed">42 km/h</span></label>
              <input id="rng-group-speed" type="range" min="26" max="48" step="1" value="42" />
            </div>
            <div>
              <label><span>Wind Speed</span><span id="lbl-wind-speed">${sim.wind.speedMs.toFixed(1)} m/s</span></label>
              <input id="rng-wind-speed" type="range" min="0" max="12" step="0.2" value="${sim.wind.speedMs}" />
            </div>
            <div>
              <label><span>Wind From</span><span id="lbl-wind-dir">${compassLabel(sim.wind.fromDeg)} (${sim.wind.fromDeg}°)</span></label>
              <input id="rng-wind-dir" type="range" min="0" max="355" step="5" value="${sim.wind.fromDeg}" />
            </div>
          </div>
        </div>
        <div style="display:flex;justify-content:center;">
          <div class="notice-banner" id="hud-notice"></div>
        </div>
      </div>

      <div class="bottom-row">
        <div class="panel telemetry-panel">
          <div class="primary-metrics">
            <div>
              <div class="metric-val"><span id="hud-power">0</span><span class="metric-unit">W</span></div>
              <div class="metric-sub" id="hud-wkg">0.0 W/kg</div>
            </div>
            <div>
              <div class="metric-val"><span id="hud-speed">0.0</span><span class="metric-unit">km/h</span></div>
              <div class="metric-sub" id="hud-cadence">0 rpm</div>
            </div>
          </div>

          <div class="draft-box">
            <div class="draft-header">
              <span id="hud-draft-label">IN THE WIND</span>
              <span id="hud-draft-pct">0%</span>
            </div>
            <div class="draft-bar-bg">
              <div class="draft-bar-fill" id="hud-draft-bar"></div>
            </div>
          </div>

          <div class="secondary-metrics">
            <div>
              <div class="label">Distance</div>
              <div class="val" id="hud-dist">0.0 km</div>
            </div>
            <div>
              <div class="label">To Finish</div>
              <div class="val" id="hud-rem">59.9 km</div>
            </div>
            <div>
              <div class="label">Grade</div>
              <div class="val" id="hud-grade">0.0%</div>
            </div>
          </div>
          <div class="metric-sub" id="hud-wind-info">Wind: SW 3.8 m/s</div>
        </div>

        <div class="panel controls-panel">
          <div class="power-slider-row">
            <button id="btn-ctrl-down">-5 rpm</button>
            <input id="rng-control" type="range" min="50" max="120" step="1" value="${sim.playerTargetCadenceRpm}" />
            <button id="btn-ctrl-up">+5 rpm</button>
            <button id="btn-erg-mode" class="active">ERG: ON</button>
          </div>
          <div class="key-hints" id="hud-key-hints">
            <kbd>W</kbd>/<kbd>S</kbd> Cadence &nbsp;·&nbsp;
            <kbd>R</kbd> 90 rpm &nbsp;·&nbsp;
            <kbd>Shift</kbd> Surge &nbsp;·&nbsp;
            <kbd>C</kbd> Camera
          </div>
        </div>

        <div class="panel radar-panel">
          <div class="radar-title">Paceline Radar</div>
          <canvas id="radar-canvas" width="136" height="220"></canvas>
        </div>
      </div>
    `;
    root.appendChild(hud);

    this.clockEl = hud.querySelector('#hud-clock')!;
    this.phaseBadgeEl = hud.querySelector('#hud-phase')!;
    this.groupBadgeEl = hud.querySelector('#hud-group')!;
    this.noticeEl = hud.querySelector('#hud-notice')!;
    this.powerValEl = hud.querySelector('#hud-power')!;
    this.wkgValEl = hud.querySelector('#hud-wkg')!;
    this.speedValEl = hud.querySelector('#hud-speed')!;
    this.cadenceValEl = hud.querySelector('#hud-cadence')!;
    this.draftLabelEl = hud.querySelector('#hud-draft-label')!;
    this.draftPctEl = hud.querySelector('#hud-draft-pct')!;
    this.draftBarEl = hud.querySelector('#hud-draft-bar')!;
    this.distValEl = hud.querySelector('#hud-dist')!;
    this.remValEl = hud.querySelector('#hud-rem')!;
    this.gradeValEl = hud.querySelector('#hud-grade')!;
    this.windInfoEl = hud.querySelector('#hud-wind-info')!;

    this.controlSlider = hud.querySelector('#rng-control')!;
    this.controlDownBtn = hud.querySelector('#btn-ctrl-down')!;
    this.controlUpBtn = hud.querySelector('#btn-ctrl-up')!;
    this.ergModeBtn = hud.querySelector('#btn-erg-mode')!;
    this.controlHintsEl = hud.querySelector('#hud-key-hints')!;
    this.camBtn = hud.querySelector('#btn-cam')!;
    this.startGroupSelect = hud.querySelector('#sel-group')!;
    this.groupSpeedSlider = hud.querySelector('#rng-group-speed')!;
    this.groupSpeedLabel = hud.querySelector('#lbl-group-speed')!;
    this.windSpeedSlider = hud.querySelector('#rng-wind-speed')!;
    this.windSpeedLabel = hud.querySelector('#lbl-wind-speed')!;
    this.windDirSlider = hud.querySelector('#rng-wind-dir')!;
    this.windDirLabel = hud.querySelector('#lbl-wind-dir')!;

    this.radarCanvas = hud.querySelector('#radar-canvas')!;
    this.radarCtx = this.radarCanvas.getContext('2d')!;

    // Wire UI controls
    hud.querySelector('#btn-skip-30')!.addEventListener('click', () => {
      advanceSimTime(sim, 30);
    });
    hud.querySelector('#btn-skip-rollout')!.addEventListener('click', () => {
      skipToPlayerRollout(sim);
    });
    hud.querySelector('#btn-skip-start')!.addEventListener('click', () => {
      skipToMainSegment(sim);
    });
    this.camBtn.addEventListener('click', () => {
      const mode = callbacks.onCycleCamera();
      this.setCameraLabel(mode);
    });

    this.controlSlider.addEventListener('input', () => {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Number(this.controlSlider.value);
      } else {
        sim.playerTargetPowerW = Number(this.controlSlider.value);
      }
    });
    this.controlDownBtn.addEventListener('click', () => {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.max(50, sim.playerTargetCadenceRpm - 5);
        this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      } else {
        sim.playerTargetPowerW = Math.max(0, sim.playerTargetPowerW - 20);
        this.controlSlider.value = String(sim.playerTargetPowerW);
      }
    });
    this.controlUpBtn.addEventListener('click', () => {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.min(120, sim.playerTargetCadenceRpm + 5);
        this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      } else {
        sim.playerTargetPowerW = Math.min(650, sim.playerTargetPowerW + 20);
        this.controlSlider.value = String(sim.playerTargetPowerW);
      }
    });
    this.ergModeBtn.addEventListener('click', () => {
      sim.ergMode = !sim.ergMode;
      this.syncErgControls(sim);
    });
    this.syncErgControls(sim);

    this.startGroupSelect.addEventListener('change', () => {
      const id = Number(this.startGroupSelect.value);
      selectStartGroup(sim, id);
      const grp = sim.groups[id - 1];
      if (grp) {
        this.groupSpeedSlider.value = String(grp.config.targetKmh);
        this.groupSpeedLabel.textContent = `${grp.config.targetKmh} km/h`;
      }
    });

    this.groupSpeedSlider.addEventListener('input', () => {
      const kmh = Number(this.groupSpeedSlider.value);
      const targetId = sim.player.groupId ?? sim.playerStartGroupId;
      setGroupTargetSpeed(sim, targetId, kmh);
      this.groupSpeedLabel.textContent = `${kmh} km/h`;
    });

    this.windSpeedSlider.addEventListener('input', () => {
      sim.wind.speedMs = Number(this.windSpeedSlider.value);
      this.windSpeedLabel.textContent = `${sim.wind.speedMs.toFixed(1)} m/s`;
    });

    this.windDirSlider.addEventListener('input', () => {
      sim.wind.fromDeg = Number(this.windDirSlider.value);
      this.windDirLabel.textContent = `${compassLabel(sim.wind.fromDeg)} (${sim.wind.fromDeg}°)`;
    });
  }

  public setCameraLabel(mode: CameraMode): void {
    const names: Record<CameraMode, string> = {
      chase: 'Cam: Chase',
      cockpit: 'Cam: Cockpit',
      echelon: 'Cam: Echelon',
    };
    this.camBtn.textContent = names[mode];
  }

  private syncErgControls(sim: PelotonSim): void {
    this.ergModeBtn.textContent = sim.ergMode ? 'ERG: ON' : 'ERG: OFF';
    this.ergModeBtn.classList.toggle('active', sim.ergMode);
    if (sim.ergMode) {
      this.controlDownBtn.textContent = '-5 rpm';
      this.controlUpBtn.textContent = '+5 rpm';
      this.controlSlider.min = '50';
      this.controlSlider.max = '120';
      this.controlSlider.step = '1';
      this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      this.controlHintsEl.innerHTML =
        '<kbd>W</kbd>/<kbd>S</kbd> Cadence &nbsp;·&nbsp; <kbd>R</kbd> 90 rpm &nbsp;·&nbsp; <kbd>Shift</kbd> Surge &nbsp;·&nbsp; <kbd>C</kbd> Camera';
    } else {
      this.controlDownBtn.textContent = '-20W';
      this.controlUpBtn.textContent = '+20W';
      this.controlSlider.min = '0';
      this.controlSlider.max = '650';
      this.controlSlider.step = '5';
      this.controlSlider.value = String(sim.playerTargetPowerW);
      this.controlHintsEl.innerHTML =
        '<kbd>W</kbd>/<kbd>S</kbd> Power &nbsp;·&nbsp; <kbd>Shift</kbd>/<kbd>Space</kbd> Surge &nbsp;·&nbsp; <kbd>C</kbd> Camera';
    }
  }

  public update(sim: PelotonSim): void {
    const p = sim.player;
    this.clockEl.textContent = formatEventClock(sim.simTimeSec);

    // Phase badge
    const phaseLabels: Record<typeof p.phase, string> = {
      assembly: 'Assembly (19:00)',
      warmup: 'Warm-up Transit',
      chaingang: 'Chaingang',
      finished: 'Finished',
    };
    this.phaseBadgeEl.textContent = phaseLabels[p.phase];
    this.phaseBadgeEl.className = `badge badge-${p.phase}`;

    // Disable group selector once launched
    this.startGroupSelect.disabled = p.phase !== 'assembly';

    // Group badge
    if (p.groupId !== null) {
      const g = sim.groups[p.groupId - 1];
      const echelonTag = g.echelonStrength > 0.35 ? ' · Echelon' : '';
      this.groupBadgeEl.textContent = `${g.config.name} · ${g.config.targetKmh} km/h${echelonTag}`;
      this.groupBadgeEl.className = 'badge';
      this.groupBadgeEl.style.background = g.config.cssColor;
      this.groupBadgeEl.style.color = '#ffffff';
    } else {
      const approaching = findApproachingGroup(sim);
      if (approaching) {
        const grpKmh = Math.round(
          (approaching.group.launched
            ? approaching.group.speed
            : approaching.group.config.targetKmh / 3.6) * 3.6,
        );
        const etaStr =
          approaching.etaSec !== null ? ` · ~${Math.ceil(approaching.etaSec)}s` : '';
        const matchCue =
          approaching.gapM < 90 ? ` · Match ~${grpKmh} km/h` : '';
        this.groupBadgeEl.textContent = `SOLO · ${approaching.group.config.name} -${Math.round(approaching.gapM)}m${etaStr}${matchCue}`;
      } else {
        this.groupBadgeEl.textContent = 'SOLO (Dropped)';
      }
      this.groupBadgeEl.className = 'badge badge-solo';
      this.groupBadgeEl.style.background = '';
      this.groupBadgeEl.style.color = '';
    }

    // Notice banner (show for 6 seconds)
    if (sim.notice && sim.simTimeSec - sim.notice.timeSec < 6.5) {
      this.noticeEl.textContent = sim.notice.text;
      this.noticeEl.classList.add('visible');
    } else {
      this.noticeEl.classList.remove('visible');
    }

    // Telemetry
    const riderKg = DEFAULT_RIDER_AERO.massKg - 8;
    this.powerValEl.textContent = String(Math.round(p.powerW));
    if (sim.ergMode && p.phase !== 'assembly') {
      const cadDiff = sim.playerTargetCadenceRpm - NEUTRAL_CADENCE_RPM;
      const cadSign = cadDiff >= 0 ? '+' : '';
      this.wkgValEl.textContent = `${(p.powerW / riderKg).toFixed(2)} W/kg · ERG ${Math.round(sim.playerErgBaseW)}W (${cadSign}${cadDiff} rpm)`;
    } else {
      this.wkgValEl.textContent = `${(p.powerW / riderKg).toFixed(2)} W/kg`;
    }
    this.speedValEl.textContent = (p.speed * 3.6).toFixed(1);
    this.cadenceValEl.textContent = `${Math.round(p.cadenceRpm)} rpm`;

    this.controlSlider.value = sim.ergMode
      ? String(Math.round(sim.playerTargetCadenceRpm))
      : String(Math.round(sim.playerTargetPowerW));

    // Draft meter
    const draftPct = Math.round(p.draftReduction * 100);
    this.draftPctEl.textContent = `${draftPct}%`;
    const barPct = Math.min(100, (p.draftReduction / 0.45) * 100);
    this.draftBarEl.style.width = `${barPct}%`;
    if (draftPct >= 22) {
      this.draftLabelEl.textContent = 'SWEET SPOT DRAFT';
      this.draftLabelEl.style.color = '#4ade80';
      this.draftBarEl.style.backgroundColor = '#22c55e';
    } else if (draftPct >= 8) {
      this.draftLabelEl.textContent = 'PARTIAL DRAFT';
      this.draftLabelEl.style.color = '#facc15';
      this.draftBarEl.style.backgroundColor = '#eab308';
    } else {
      this.draftLabelEl.textContent = p.speed > 2 ? 'IN THE WIND' : 'READY';
      this.draftLabelEl.style.color = p.speed > 2 ? '#f87171' : '#94a3b8';
      this.draftBarEl.style.backgroundColor = '#ef4444';
    }

    // Route & wind info
    sampleRoute(sim.route, p.s, this.sample);
    const coveredKm = Math.max(0, (p.s - sim.waypoints.collectionS) / 1000);
    const remKm = Math.max(0, (sim.waypoints.finishS - p.s) / 1000);
    this.distValEl.textContent = `${coveredKm.toFixed(2)} km`;
    this.remValEl.textContent = `${remKm.toFixed(2)} km`;
    this.gradeValEl.textContent = `${(this.sample.grade * 100).toFixed(1)}%`;

    const aw = computeApparentWind(p.speed, this.sample.heading, sim.wind);
    const headSign = aw.headwind >= 0 ? 'Head' : 'Tail';
    const crossDir = aw.crosswindFromRight >= 0 ? 'R→L' : 'L→R';
    this.windInfoEl.textContent = `Wind ${compassLabel(sim.wind.fromDeg)} ${sim.wind.speedMs.toFixed(1)} m/s · ${headSign} ${Math.abs(aw.headwind).toFixed(1)} · Cross ${Math.abs(aw.crosswindFromRight).toFixed(1)} (${crossDir})`;

    this.drawRadar(sim, aw.crosswindFromRight, aw.headwind);
  }

  private drawRadar(sim: PelotonSim, crossFromRight: number, headwind: number): void {
    const ctx = this.radarCtx;
    const w = this.radarCanvas.width;
    const h = this.radarCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Road background
    ctx.fillStyle = '#27303f';
    ctx.fillRect(18, 0, w - 36, h);

    // Road edges & center dashed line
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(18, 0);
    ctx.lineTo(18, h);
    ctx.moveTo(w - 18, 0);
    ctx.lineTo(w - 18, h);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();
    ctx.setLineDash([]);

    const p = sim.player;
    const roadWidthPx = w - 36;
    const pxPerMeterLat = roadWidthPx / (ROAD_HALF_WIDTH_M * 2);
    const pxPerMeterLong = 7.2; // ~30 m vertical window
    const playerY = h * 0.62;

    const vaLong = Math.max(2.0, p.speed + headwind);
    const wakeSlope = Math.max(-0.6, Math.min(0.6, -crossFromRight / vaLong));

    // Draw soft feathered wake clouds first so overlapping riders merge naturally
    for (const r of sim.riders) {
      const ds = r.s - p.s;
      if (ds < -14 || ds > 22 || r.speed <= 2) continue;

      const rx = w / 2 + r.lateral * pxPerMeterLat;
      const ry = playerY - ds * pxPerMeterLong;
      const wakeLenM = 6.2;
      const midDistM = wakeLenM * 0.48;
      const cx = rx + midDistM * wakeSlope * pxPerMeterLat;
      const cy = ry + midDistM * pxPerMeterLong;
      const angle = Math.atan2(wakeLenM * pxPerMeterLong, wakeLenM * wakeSlope * pxPerMeterLat);
      const radLong = wakeLenM * 0.56 * pxPerMeterLong;
      const radLat = 1.15 * pxPerMeterLat;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      ctx.scale(1, radLat / radLong);
      const grad = ctx.createRadialGradient(0, 0, 1, 0, 0, radLong);
      grad.addColorStop(0, 'rgba(56, 189, 248, 0.20)');
      grad.addColorStop(0.55, 'rgba(148, 163, 184, 0.10)');
      grad.addColorStop(1, 'rgba(148, 163, 184, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, radLong, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Draw rider dots on top of the merged wake field
    for (const r of sim.riders) {
      const ds = r.s - p.s;
      if (ds < -14 || ds > 22) continue;

      const rx = w / 2 + r.lateral * pxPerMeterLat;
      const ry = playerY - ds * pxPerMeterLong;

      if (r.isPlayer) {
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(rx, ry, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      } else {
        const cfg = DEFAULT_GROUP_CONFIGS[(r.groupId ?? 1) - 1] ?? DEFAULT_GROUP_CONFIGS[0];
        ctx.fillStyle = cfg.cssColor;
        ctx.beginPath();
        ctx.arc(rx, ry, 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Wind vector arrow in top-left corner of radar
    if (sim.wind.speedMs > 0.2) {
      const cx = 22;
      const cy = 22;
      const angle = Math.atan2(headwind, -crossFromRight); // direction air blows TO on radar
      const len = Math.min(13, 4 + sim.wind.speedMs * 1.1);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx - Math.cos(angle) * len * 0.5, cy - Math.sin(angle) * len * 0.5);
      ctx.lineTo(cx + Math.cos(angle) * len * 0.5, cy + Math.sin(angle) * len * 0.5);
      ctx.stroke();
    }
  }
}
