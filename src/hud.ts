import { ROUTE_ENV, locationAt } from './environment.ts';
import { ROAD_NETWORK, ROAD_STYLE, RoadKind, type RoadKindCode } from './roads.ts';
import { WATER_BODIES, structureNear, type StructureType } from './structures.ts';

const STRUCTURE_LABEL: Record<StructureType, string> = {
  canal: 'Bridge',
  movable: 'Lift bridge',
  stream: 'Bridge',
  minor: 'Bridge',
  overroad: 'Viaduct over motorway',
  underpass: 'Under motorway',
};
import {
  DEFAULT_GROUP_CONFIGS,
  NEUTRAL_CADENCE_RPM,
  advanceSimTime,
  findApproachingGroup,
  findChaseGroup,
  formatEventClock,
  localWindAt,
  ridePowerW,
  selectStartGroup,
  setGroupTargetSpeed,
  skipToMainSegment,
  skipToPlayerRollout,
  type EchelonPassSide,
  type PelotonSim,
} from './peloton.ts';
import {
  DEFAULT_RIDER_AERO,
  MAX_DRAFT_REDUCTION,
  compassLabel,
  computeApparentWind,
} from './physics.ts';
import { sampleRoute, type RouteSample } from './route.ts';
import type { CameraMode } from './scene.ts';
import type { TrainerStatus, TrainerTelemetry } from './trainer.ts';

export interface HudCallbacks {
  onCycleCamera: () => CameraMode;
  onSurgeChange?: (active: boolean) => void;
  onToggleTrainer?: () => void;
  onToggleClick: () => void;
  onToggleHeartRate: () => void;
  onShift: (direction: 1 | -1) => void;
  onExportActivity?: () => void;
}

export class ChaingangHud {
  private readonly clockEl: HTMLElement;
  private readonly phaseBadgeEl: HTMLElement;
  private readonly groupBadgeEl: HTMLElement;
  private readonly noticeEl: HTMLElement;
  private readonly lastRiderCueEl: HTMLElement;
  private lastRiderCueUntil = -Infinity;
  private readonly powerValEl: HTMLElement;
  private readonly targetPowerRowEl: HTMLElement;
  private readonly targetLabelEl: HTMLElement;
  private readonly chaseEl: HTMLElement;
  private readonly targetPowerValEl: HTMLElement;
  private readonly powerGuidanceEl: HTMLElement;
  private readonly targetMeterEl: HTMLElement;
  private readonly currentMeterEl: HTMLElement;
  private readonly wkgValEl: HTMLElement;
  private readonly speedValEl: HTMLElement;
  private readonly cadenceValEl: HTMLElement;
  private readonly draftLabelEl: HTMLElement;
  private readonly draftPctEl: HTMLElement;
  private readonly draftTrackEl: HTMLElement;
  private readonly draftDotEl: HTMLElement;
  private readonly distValEl: HTMLElement;
  private readonly remValEl: HTMLElement;
  private readonly gradeValEl: HTMLElement;
  private readonly locationInfoEl: HTMLElement;
  private readonly windInfoEl: HTMLElement;

  private readonly controlSlider: HTMLInputElement;
  private readonly controlDownBtn: HTMLButtonElement;
  private readonly controlUpBtn: HTMLButtonElement;
  private readonly controlResetBtn: HTMLButtonElement;
  private readonly surgeBtn: HTMLButtonElement;
  private readonly ergModeBtn: HTMLButtonElement;
  private readonly controlHintsEl: HTMLElement;
  private readonly camBtn: HTMLButtonElement;
  private readonly mobileCamBtn: HTMLButtonElement;
  private readonly mobileMenuBtn: HTMLButtonElement;
  private readonly trainerBtn: HTMLButtonElement;
  private readonly clickBtn: HTMLButtonElement;
  private readonly heartRateBtn: HTMLButtonElement;
  private readonly heartRateEl: HTMLElement;
  private readonly gearEl: HTMLElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly minimapPanelEl: HTMLElement;
  private readonly radarPanelEl: HTMLElement;
  private trainerConnected = false;
  private trainerHasControl = false;
  private readonly startGroupSelect: HTMLSelectElement;
  private readonly groupSpeedSlider: HTMLInputElement;
  private readonly groupSpeedLabel: HTMLElement;
  private readonly windSpeedSlider: HTMLInputElement;
  private readonly windSpeedLabel: HTMLElement;
  private readonly windDirSlider: HTMLInputElement;
  private readonly windDirLabel: HTMLElement;

  private readonly radarCanvas: HTMLCanvasElement;
  private readonly radarCtx: CanvasRenderingContext2D;
  private readonly powerGraphCanvas: HTMLCanvasElement;
  private readonly powerGraphCtx: CanvasRenderingContext2D;
  private readonly powerAvgEl: HTMLElement;
  private readonly powerHistory: Array<{ t: number; w: number; targetW: number | null }> = [];
  private lastPowerSampleT = -Infinity;
  private readonly minimapCanvas: HTMLCanvasElement;
  private readonly minimapCtx: CanvasRenderingContext2D;
  private readonly minimapTitleEl: HTMLElement;
  private readonly nextJunctionEl: HTMLElement;
  private minimapMode: 'local' | 'overview' = 'local';
  private routePath = new Path2D();
  private readonly waterPath = new Path2D();
  /** Road paths bucketed by 400 m tile, one Path2D per road kind (draw order = array order). */
  private readonly roadTiles = new Map<number, Path2D[]>();
  private routeBounds = { minX: 0, minZ: 0, maxX: 1, maxZ: 1 };
  private readonly sample: RouteSample = { x: 0, z: 0, ele: 0, heading: 0, grade: 0, radius: 10000, ground: 0 };

  constructor(root: HTMLElement, sim: PelotonSim, callbacks: HudCallbacks) {
    const hud = document.createElement('div');
    hud.className = 'hud-layer';
    hud.innerHTML = `
      <div>
        <div class="top-bar">
          <div class="left-col">
          <div class="panel clock-panel">
            <div class="clock-main">
              <span class="clock-time" id="hud-clock">18:58:30</span>
              <span class="badge badge-assembly" id="hud-phase">Assembly</span>
              <span class="badge" id="hud-group" style="background:#ef4444;color:#fff;">Group 1 · 42 km/h</span>
              <div class="mobile-quick-bar">
                <button id="btn-cam-mobile" type="button" title="Cycle camera">Cam</button>
                <button id="btn-toggle-map" type="button" aria-pressed="false" title="Toggle minimap">Map</button>
                <button id="btn-toggle-radar" type="button" aria-pressed="false" title="Toggle paceline radar">Radar</button>
                <button id="btn-fullscreen-mobile" type="button" aria-pressed="false" aria-label="Toggle fullscreen" title="Toggle fullscreen">⛶</button>
                <button id="btn-toggle-menu" type="button" aria-expanded="false" title="Ride controls &amp; settings">Menu</button>
              </div>
            </div>
            <div class="btn-row">
              <button id="btn-skip-30">+30s</button>
              <button id="btn-skip-rollout">Rollout</button>
              <button id="btn-skip-start">Main Start</button>
              <button id="btn-cam">Cam: Chase</button>
              <button id="btn-fullscreen" type="button" aria-pressed="false" title="Toggle fullscreen">Fullscreen</button>
              <button id="btn-trainer" title="Connect smart trainer (KICKR / FTMS) or power meter (4iiii / BLE) via Bluetooth">Connect BLE</button>
              <button id="btn-click" title="Pair original Zwift Click (+/−) for virtual shifting in SIM mode">Pair Click</button>
              <button id="btn-hr" title="Pair a Bluetooth heart rate monitor (e.g. Polar H9)">Pair HR</button>
              <button id="btn-export" disabled title="Export recorded ride as .fit Virtual Ride for Strava / Garmin Connect">Export FIT</button>
            </div>
          </div>
          <div class="panel minimap-panel" title="Click to toggle local map / route overview">
            <div class="radar-title" id="hud-minimap-title">Map · Local</div>
            <canvas id="minimap-canvas" width="184" height="184"></canvas>
            <div class="metric-sub minimap-junction" id="hud-next-junction">&nbsp;</div>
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
              <label><span>Wind at 10 m</span><span id="lbl-wind-speed">${sim.wind.speedMs.toFixed(1)} m/s</span></label>
              <input id="rng-wind-speed" type="range" min="0" max="12" step="0.2" value="${sim.wind.speedMs}" />
            </div>
            <div>
              <label><span>Wind From</span><span id="lbl-wind-dir">${compassLabel(sim.wind.fromDeg)} (${sim.wind.fromDeg}°)</span></label>
              <input id="rng-wind-dir" type="range" min="0" max="355" step="5" value="${sim.wind.fromDeg}" />
            </div>
          </div>
        </div>
        <div class="notice-wrap">
          <div class="notice-banner" id="hud-notice"></div>
        </div>
      </div>

      <div class="panel power-guidance" id="hud-power-guidance" hidden>
        ${['Target', 'Current'].map(label => `
          <div class="power-meter">
            <span>${label}</span>
            <div class="power-track" id="hud-${label.toLowerCase()}-meter" role="meter"
              aria-label="${label} power" aria-valuemin="0" aria-valuemax="500" aria-valuenow="0"></div>
          </div>
        `).join('')}
      </div>

      <div class="bottom-row">
        <div class="panel telemetry-panel">
          <div class="primary-metrics">
            <div>
              <div class="metric-val"><span id="hud-power">0</span><span class="metric-unit">W</span></div>
              <div class="power-target-row" id="hud-target-power-row" hidden>
                <span class="power-target-label" id="hud-target-label">Target</span>
                <span class="power-target-val" id="hud-target-power">0</span><span class="metric-unit">W</span>
              </div>
              <div class="metric-sub" id="hud-wkg">0.0 W/kg</div>
            </div>
            <div>
              <div class="metric-val"><span id="hud-speed">0.0</span><span class="metric-unit">km/h</span></div>
              <div class="metric-sub" id="hud-cadence">0 rpm</div>
              <div class="metric-sub" id="hud-hr" hidden></div>
            </div>
          </div>

          <div id="hud-chase" class="metric-sub" hidden></div>
          <div class="draft-box">
            <div class="draft-header">
              <span id="hud-draft-label">IN THE WIND</span>
              <span id="hud-draft-pct">0%</span>
            </div>
            <div class="draft-meter">
              <div
                class="draft-track"
                id="hud-draft-track"
                role="meter"
                aria-label="Draft benefit"
                aria-valuemin="0"
                aria-valuemax="${Math.round(MAX_DRAFT_REDUCTION * 100)}"
                aria-valuenow="0"
                aria-valuetext="0% draft benefit"
              >
                <span class="draft-dot" id="hud-draft-dot"></span>
              </div>
              <div class="draft-scale">
                <span>0%</span><span>${Math.round(MAX_DRAFT_REDUCTION * 100)}%</span>
              </div>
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
          <div class="metric-sub" id="hud-location-info" style="color:#e2e8f0;font-weight:600;">Eindhoven</div>
          <div class="metric-sub" id="hud-wind-info">Local wind</div>
        </div>

        <div class="bottom-center-col">
          <div class="panel controls-panel">
            <div class="power-slider-row">
              <button id="btn-ctrl-down" type="button">-5 rpm</button>
              <output id="hud-gear" hidden></output>
              <input id="rng-control" type="range" min="50" max="120" step="1" value="${sim.playerTargetCadenceRpm}" />
              <button id="btn-ctrl-up" type="button">+5 rpm</button>
              <button id="btn-ctrl-reset" type="button" title="Reset cadence to 90 rpm">90</button>
              <button id="btn-surge" type="button" title="Hold to surge">Surge</button>
              <button id="btn-erg-mode" type="button" class="active">ERG: ON</button>
            </div>
            <div class="key-hints" id="hud-key-hints">
              <kbd>W</kbd>/<kbd>S</kbd> Cadence &nbsp;·&nbsp;
              <kbd>R</kbd> 90 rpm &nbsp;·&nbsp;
              <kbd>Shift</kbd> Surge &nbsp;·&nbsp;
              <kbd>C</kbd> Camera
            </div>
          </div>

          <div class="panel power-graph-panel">
            <div class="power-graph-header">
              <span class="radar-title">Power · 3 min</span>
              <span class="metric-sub" id="hud-power-avg">Avg 0 W</span>
            </div>
            <canvas id="power-graph-canvas" width="380" height="68"></canvas>
          </div>
        </div>

        <div class="panel radar-panel">
          <div class="radar-title">Paceline Radar</div>
          <canvas id="radar-canvas" width="136" height="220"></canvas>
        </div>
      </div>
    `;
    this.lastRiderCueEl = document.createElement('div');
    this.lastRiderCueEl.className = 'last-rider-cue';
    this.lastRiderCueEl.setAttribute('role', 'status');
    this.lastRiderCueEl.setAttribute('aria-live', 'polite');
    hud.appendChild(this.lastRiderCueEl);
    root.appendChild(hud);

    this.clockEl = hud.querySelector('#hud-clock')!;
    this.phaseBadgeEl = hud.querySelector('#hud-phase')!;
    this.groupBadgeEl = hud.querySelector('#hud-group')!;
    this.noticeEl = hud.querySelector('#hud-notice')!;
    this.powerValEl = hud.querySelector('#hud-power')!;
    this.targetPowerRowEl = hud.querySelector('#hud-target-power-row')!;
    this.targetLabelEl = hud.querySelector('#hud-target-label')!;
    this.chaseEl = hud.querySelector('#hud-chase')!;
    this.targetPowerValEl = hud.querySelector('#hud-target-power')!;
    this.powerGuidanceEl = hud.querySelector('#hud-power-guidance')!;
    this.targetMeterEl = hud.querySelector('#hud-target-meter')!;
    this.currentMeterEl = hud.querySelector('#hud-current-meter')!;
    this.wkgValEl = hud.querySelector('#hud-wkg')!;
    this.speedValEl = hud.querySelector('#hud-speed')!;
    this.cadenceValEl = hud.querySelector('#hud-cadence')!;
    this.draftLabelEl = hud.querySelector('#hud-draft-label')!;
    this.draftPctEl = hud.querySelector('#hud-draft-pct')!;
    this.draftTrackEl = hud.querySelector('#hud-draft-track')!;
    this.draftDotEl = hud.querySelector('#hud-draft-dot')!;
    this.distValEl = hud.querySelector('#hud-dist')!;
    this.remValEl = hud.querySelector('#hud-rem')!;
    this.gradeValEl = hud.querySelector('#hud-grade')!;
    this.locationInfoEl = hud.querySelector('#hud-location-info')!;
    this.windInfoEl = hud.querySelector('#hud-wind-info')!;

    this.controlSlider = hud.querySelector('#rng-control')!;
    this.controlDownBtn = hud.querySelector('#btn-ctrl-down')!;
    this.controlUpBtn = hud.querySelector('#btn-ctrl-up')!;
    this.controlResetBtn = hud.querySelector('#btn-ctrl-reset')!;
    this.surgeBtn = hud.querySelector('#btn-surge')!;
    this.ergModeBtn = hud.querySelector('#btn-erg-mode')!;
    this.controlHintsEl = hud.querySelector('#hud-key-hints')!;
    this.camBtn = hud.querySelector('#btn-cam')!;
    this.mobileCamBtn = hud.querySelector('#btn-cam-mobile')!;
    this.mobileMenuBtn = hud.querySelector('#btn-toggle-menu')!;
    this.trainerBtn = hud.querySelector('#btn-trainer')!;
    this.clickBtn = hud.querySelector('#btn-click')!;
    this.heartRateBtn = hud.querySelector('#btn-hr')!;
    this.heartRateEl = hud.querySelector('#hud-hr')!;
    this.heartRateBtn.addEventListener('click', callbacks.onToggleHeartRate);
    this.gearEl = hud.querySelector('#hud-gear')!;
    this.clickBtn.addEventListener('click', callbacks.onToggleClick);
    this.exportBtn = hud.querySelector('#btn-export')!;
    this.minimapPanelEl = hud.querySelector('.minimap-panel')!;
    this.radarPanelEl = hud.querySelector('.radar-panel')!;
    this.startGroupSelect = hud.querySelector('#sel-group')!;
    this.groupSpeedSlider = hud.querySelector('#rng-group-speed')!;
    this.groupSpeedLabel = hud.querySelector('#lbl-group-speed')!;
    this.windSpeedSlider = hud.querySelector('#rng-wind-speed')!;
    this.windSpeedLabel = hud.querySelector('#lbl-wind-speed')!;
    this.windDirSlider = hud.querySelector('#rng-wind-dir')!;
    this.windDirLabel = hud.querySelector('#lbl-wind-dir')!;

    this.radarCanvas = hud.querySelector('#radar-canvas')!;
    this.radarCtx = this.radarCanvas.getContext('2d')!;
    this.powerGraphCanvas = hud.querySelector('#power-graph-canvas')!;
    this.powerGraphCtx = this.powerGraphCanvas.getContext('2d')!;
    this.powerAvgEl = hud.querySelector('#hud-power-avg')!;

    this.minimapCanvas = hud.querySelector('#minimap-canvas')!;
    this.minimapCtx = this.minimapCanvas.getContext('2d')!;
    this.minimapTitleEl = hud.querySelector('#hud-minimap-title')!;
    this.nextJunctionEl = hud.querySelector('#hud-next-junction')!;
    this.buildMinimapPaths(sim);
    hud.querySelector('.minimap-panel')!.addEventListener('click', () => {
      this.minimapMode = this.minimapMode === 'local' ? 'overview' : 'local';
      this.minimapTitleEl.textContent = this.minimapMode === 'local' ? 'Map · Local' : 'Map · Route';
    });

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
    const cycleCam = () => {
      const mode = callbacks.onCycleCamera();
      this.setCameraLabel(mode);
    };
    this.camBtn.addEventListener('click', cycleCam);
    this.mobileCamBtn.addEventListener('click', cycleCam);

    const mapToggleBtn = hud.querySelector<HTMLButtonElement>('#btn-toggle-map')!;
    const radarToggleBtn = hud.querySelector<HTMLButtonElement>('#btn-toggle-radar')!;
    mapToggleBtn.addEventListener('click', () => {
      const open = hud.classList.toggle('show-minimap');
      mapToggleBtn.classList.toggle('active', open);
      mapToggleBtn.setAttribute('aria-pressed', String(open));
    });
    radarToggleBtn.addEventListener('click', () => {
      const open = hud.classList.toggle('show-radar');
      radarToggleBtn.classList.toggle('active', open);
      radarToggleBtn.setAttribute('aria-pressed', String(open));
    });
    this.mobileMenuBtn.addEventListener('click', () => {
      const open = hud.classList.toggle('show-menu');
      this.mobileMenuBtn.classList.toggle('active', open);
      this.mobileMenuBtn.setAttribute('aria-expanded', String(open));
    });

    const fullscreenBtns = [
      hud.querySelector<HTMLButtonElement>('#btn-fullscreen')!,
      hud.querySelector<HTMLButtonElement>('#btn-fullscreen-mobile')!,
    ];
    const canFullscreen = Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen);
    if (!canFullscreen) {
      for (const btn of fullscreenBtns) btn.hidden = true;
    } else {
      const syncFullscreen = () => {
        const active = Boolean(document.fullscreenElement);
        for (const btn of fullscreenBtns) {
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-pressed', String(active));
        }
        fullscreenBtns[0].textContent = active ? 'Exit Full' : 'Fullscreen';
      };
      const toggleFullscreen = () => {
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        } else {
          void document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
        }
      };
      for (const btn of fullscreenBtns) btn.addEventListener('click', toggleFullscreen);
      document.addEventListener('fullscreenchange', syncFullscreen);
      syncFullscreen();
    }

    this.trainerBtn.addEventListener('click', () => {
      callbacks.onToggleTrainer?.();
    });
    this.exportBtn.addEventListener('click', () => {
      callbacks.onExportActivity?.();
    });

    this.controlSlider.addEventListener('input', () => {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Number(this.controlSlider.value);
      } else {
        sim.playerTargetPowerW = Number(this.controlSlider.value);
      }
    });
    this.controlDownBtn.addEventListener('click', () => {
      if (this.trainerConnected) return callbacks.onShift(-1);
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.max(50, sim.playerTargetCadenceRpm - 5);
        this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      } else {
        sim.playerTargetPowerW = Math.max(0, sim.playerTargetPowerW - 20);
        this.controlSlider.value = String(sim.playerTargetPowerW);
      }
    });
    this.controlUpBtn.addEventListener('click', () => {
      if (this.trainerConnected) return callbacks.onShift(1);
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = Math.min(120, sim.playerTargetCadenceRpm + 5);
        this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      } else {
        sim.playerTargetPowerW = Math.min(650, sim.playerTargetPowerW + 20);
        this.controlSlider.value = String(sim.playerTargetPowerW);
      }
    });
    this.controlResetBtn.addEventListener('click', () => {
      if (sim.ergMode) {
        sim.playerTargetCadenceRpm = NEUTRAL_CADENCE_RPM;
        this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      }
    });

    const setSurge = (active: boolean) => {
      this.surgeBtn.classList.toggle('surging', active);
      callbacks.onSurgeChange?.(active);
    };
    this.surgeBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.surgeBtn.setPointerCapture(e.pointerId);
      setSurge(true);
    });
    const endSurge = () => setSurge(false);
    this.surgeBtn.addEventListener('pointerup', endSurge);
    this.surgeBtn.addEventListener('pointercancel', endSurge);
    this.surgeBtn.addEventListener('lostpointercapture', endSurge);
    this.surgeBtn.addEventListener('contextmenu', (e) => e.preventDefault());
    this.ergModeBtn.addEventListener('click', () => {
      if (this.trainerConnected && !this.trainerHasControl) return;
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
    const shortNames: Record<CameraMode, string> = {
      chase: 'Chase',
      cockpit: 'Cockpit',
      echelon: 'Echelon',
    };
    this.camBtn.textContent = names[mode];
    this.mobileCamBtn.textContent = shortNames[mode];
  }

  public setExportEnabled(enabled: boolean): void {
    this.exportBtn.disabled = !enabled;
  }

  public setHeartRate(status: TrainerStatus, bpm?: number): void {
    const connected = status === 'connected';
    this.heartRateBtn.disabled = status === 'connecting' || status === 'unsupported';
    this.heartRateBtn.classList.toggle('trainer-connected', connected);
    this.heartRateBtn.textContent = connected ? 'Disconnect HR'
      : status === 'connecting' ? 'Pairing HR…' : 'Pair HR';
    this.heartRateBtn.title = connected ? 'Disconnect heart rate monitor'
      : 'Pair a Bluetooth heart rate monitor (e.g. Polar H9)';
    this.heartRateEl.hidden = !connected;
    this.heartRateEl.textContent = connected ? `${bpm ?? '--'} bpm` : '';
  }

  public setClickStatus(status: TrainerStatus): void {
    this.clickBtn.disabled = status === 'connecting' || status === 'unsupported';
    this.clickBtn.classList.toggle('trainer-connected', status === 'connected');
    this.clickBtn.textContent = status === 'connected' ? 'Disconnect Click'
      : status === 'connecting' ? 'Pairing Click…' : 'Pair Click';
  }

  public setTrainerStatus(t: Readonly<TrainerTelemetry>, sim: PelotonSim): void {
    const wasConnected = this.trainerConnected;
    const hadControl = this.trainerHasControl;
    this.trainerConnected = t.status === 'connected';
    this.trainerHasControl = t.status === 'connected' && t.hasControl;
    this.trainerBtn.classList.remove('trainer-connected', 'trainer-connecting');
    this.mobileMenuBtn.classList.toggle('trainer-connected', this.trainerConnected);

    if (t.status === 'unsupported') {
      this.setClickStatus('unsupported');
      this.setHeartRate('unsupported');
      this.trainerBtn.disabled = true;
      this.trainerBtn.textContent = 'BLE N/A';
      this.trainerBtn.title = 'Web Bluetooth requires Chrome or Edge over HTTPS / localhost';
    } else if (t.status === 'connecting') {
      this.trainerBtn.disabled = true;
      this.trainerBtn.classList.add('trainer-connecting');
      this.trainerBtn.textContent = 'Connecting…';
    } else if (t.status === 'connected') {
      this.trainerBtn.disabled = false;
      this.trainerBtn.classList.add('trainer-connected');
      const shortName = (t.deviceName ?? (t.hasControl ? 'KICKR' : 'PM')).slice(0, 14);
      this.trainerBtn.textContent = `${shortName} · ${Math.round(t.powerW)}W`;
      this.trainerBtn.title = `Connected to ${t.deviceName ?? 'Power Sensor'}${t.hasControl ? ' (FTMS control active)' : ' (Power meter — no ERG)'} — click to disconnect`;
    } else {
      this.trainerBtn.disabled = false;
      this.trainerBtn.textContent = 'Connect BLE';
      this.trainerBtn.title = 'Connect smart trainer (KICKR / FTMS) or power meter (4iiii / BLE) via Bluetooth';
    }

    if (wasConnected !== this.trainerConnected || hadControl !== this.trainerHasControl) {
      this.syncErgControls(sim);
    }
  }

  private syncErgControls(sim: PelotonSim): void {
    const isPowerMeterOnly = this.trainerConnected && !this.trainerHasControl;
    this.ergModeBtn.disabled = isPowerMeterOnly;
    this.ergModeBtn.textContent = isPowerMeterOnly
      ? 'PM: NO ERG'
      : sim.ergMode
        ? 'ERG: ON'
        : this.trainerConnected
          ? 'SIM: ROAD'
          : 'ERG: OFF';
    this.ergModeBtn.title = isPowerMeterOnly
      ? 'Power meter only — match target wattage manually to stay in position'
      : 'Toggle ERG mode';
    this.ergModeBtn.classList.toggle('active', !isPowerMeterOnly && sim.ergMode);
    this.controlResetBtn.hidden = !sim.ergMode || this.trainerConnected;
    this.surgeBtn.hidden = this.trainerConnected;
    this.controlSlider.disabled = this.trainerConnected;
    const shifting = this.trainerHasControl && !sim.ergMode;
    this.controlSlider.hidden = shifting;
    this.gearEl.hidden = !shifting;
    this.controlDownBtn.disabled = this.trainerConnected && !shifting;
    this.controlUpBtn.disabled = this.trainerConnected && !shifting;
    if (shifting) {
      this.controlDownBtn.textContent = '− Easier';
      this.controlUpBtn.textContent = '+ Harder';
      this.controlHintsEl.innerHTML = 'Shift with Click or <kbd>W</kbd>/<kbd>S</kbd> · Gear 9 = road resistance · Match target watts to stay with the pack';
      return;
    }
    if (sim.ergMode && !isPowerMeterOnly) {
      this.controlDownBtn.textContent = '-5 rpm';
      this.controlUpBtn.textContent = '+5 rpm';
      this.controlSlider.min = '50';
      this.controlSlider.max = '120';
      this.controlSlider.step = '1';
      this.controlSlider.value = String(sim.playerTargetCadenceRpm);
      this.controlHintsEl.innerHTML = this.trainerConnected
        ? 'KICKR ERG: Locked in peloton slot · Required wattage sent to trainer · Toggle SIM: ROAD for free riding · <kbd>C</kbd> Camera'
        : '<kbd>W</kbd>/<kbd>S</kbd> Cadence &nbsp;·&nbsp; <kbd>R</kbd> 90 rpm &nbsp;·&nbsp; <kbd>Shift</kbd> Surge &nbsp;·&nbsp; <kbd>C</kbd> Camera';
    } else {
      this.controlDownBtn.textContent = '-20W';
      this.controlUpBtn.textContent = '+20W';
      this.controlSlider.min = '0';
      this.controlSlider.max = '650';
      this.controlSlider.step = '5';
      this.controlSlider.value = String(sim.playerTargetPowerW);
      this.controlHintsEl.innerHTML = isPowerMeterOnly
        ? 'Power meter · Target watts are guidance only; match them to stay with the pack · <kbd>C</kbd> Camera'
        : '<kbd>W</kbd>/<kbd>S</kbd> Power &nbsp;·&nbsp; <kbd>Shift</kbd>/<kbd>Space</kbd> Surge &nbsp;·&nbsp; <kbd>C</kbd> Camera';
    }
  }

  public update(sim: PelotonSim, gear: number): void {
    if (!this.gearEl.hidden) this.gearEl.textContent = `Gear ${gear}`;
    this.lastRiderCueEl.classList.toggle('visible', sim.simTimeSec < this.lastRiderCueUntil);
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
    const chase = findChaseGroup(sim);
    this.chaseEl.hidden = !chase;
    this.targetLabelEl.textContent = chase ? 'Chase' : 'Target';
    if (chase) {
      const eta = chase.etaSec === null ? 'Not closing' : `Catch ~${Math.ceil(chase.etaSec)}s`;
      this.groupBadgeEl.textContent = `${chase.group.config.name} · ${Math.round(chase.gapM)} m ahead`;
      this.groupBadgeEl.className = 'badge badge-solo';
      this.groupBadgeEl.style.background = '';
      this.groupBadgeEl.style.color = '';
      this.chaseEl.textContent = `Group ${(chase.group.speed * 3.6).toFixed(1)} km/h · ${eta}`;
    } else if (p.groupId !== null) {
      const g = sim.groups[p.groupId - 1];
      const echelonTag = g.echelonStrength > 0.35 ? ' · Echelon' : '';
      this.groupBadgeEl.textContent = `${g.config.name} · ~${g.config.targetKmh} km/h${echelonTag}`;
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
    const inputW = Math.round(p.powerW);
    this.powerValEl.textContent = String(inputW);
    if (!sim.ergMode && sim.playerHoldPowerW !== null && p.phase !== 'assembly' && p.phase !== 'finished') {
      const targetW = Math.round(sim.playerHoldPowerW);
      this.targetPowerRowEl.hidden = false;
      this.powerGuidanceEl.hidden = false;
      this.targetPowerValEl.textContent = String(targetW);
      const scaleW = Math.max(500, targetW, inputW);
      updatePowerMeter(this.targetMeterEl, targetW, scaleW);
      updatePowerMeter(this.currentMeterEl, inputW, scaleW);
      this.wkgValEl.textContent = `${(p.powerW / riderKg).toFixed(2)} W/kg`;
    } else {
      this.targetPowerRowEl.hidden = true;
      this.powerGuidanceEl.hidden = true;
      if (sim.ergMode && p.phase !== 'assembly') {
        const cadDiff = sim.playerTargetCadenceRpm - NEUTRAL_CADENCE_RPM;
        const cadSign = cadDiff >= 0 ? '+' : '';
        this.wkgValEl.textContent = `${(p.powerW / riderKg).toFixed(2)} W/kg · ERG ${Math.round(sim.playerErgTargetW)}W (${cadSign}${cadDiff} rpm)`;
      } else {
        this.wkgValEl.textContent = `${(p.powerW / riderKg).toFixed(2)} W/kg`;
      }
    }
    this.speedValEl.textContent = (p.speed * 3.6).toFixed(1);
    const avgKmh = sim.playerRideSec > 3 ? (sim.playerDistM / sim.playerRideSec) * 3.6 : 0;
    this.cadenceValEl.textContent =
      avgKmh > 0.5
        ? `${Math.round(p.cadenceRpm)} rpm · avg ${avgKmh.toFixed(1)}`
        : `${Math.round(p.cadenceRpm)} rpm`;

    this.controlSlider.value = sim.ergMode
      ? String(Math.round(sim.playerTargetCadenceRpm))
      : String(Math.round(sim.playerTargetPowerW));

    // Draft meter
    const draftPct = Math.round(p.draftReduction * 100);
    this.draftPctEl.textContent = `${draftPct}%`;
    const draftPositionPct = Math.max(
      0,
      Math.min(100, (p.draftReduction / MAX_DRAFT_REDUCTION) * 100),
    );
    this.draftTrackEl.style.setProperty('--draft-position', `${draftPositionPct}%`);
    this.draftTrackEl.setAttribute('aria-valuenow', String(draftPct));
    this.draftTrackEl.setAttribute('aria-valuetext', `${draftPct}% draft benefit`);
    if (draftPct >= 22) {
      this.draftLabelEl.textContent = 'SWEET SPOT DRAFT';
      this.draftLabelEl.style.color = '#4ade80';
      this.draftDotEl.style.backgroundColor = '#22c55e';
    } else if (draftPct >= 8) {
      this.draftLabelEl.textContent = 'PARTIAL DRAFT';
      this.draftLabelEl.style.color = '#facc15';
      this.draftDotEl.style.backgroundColor = '#eab308';
    } else {
      this.draftLabelEl.textContent = p.speed > 2 ? 'IN THE WIND' : 'READY';
      this.draftLabelEl.style.color = p.speed > 2 ? '#f87171' : '#94a3b8';
      this.draftDotEl.style.backgroundColor = p.speed > 2 ? '#ef4444' : '#64748b';
    }

    // Route, real-world location & wind info
    sampleRoute(sim.route, p.s, this.sample);
    const coveredKm = Math.max(0, (p.s - sim.waypoints.collectionS) / 1000);
    const remKm = Math.max(0, (sim.waypoints.finishS - p.s) / 1000);
    this.distValEl.textContent = `${coveredKm.toFixed(2)} km`;
    this.remValEl.textContent = `${remKm.toFixed(2)} km`;
    this.gradeValEl.textContent = `${(this.sample.grade * 100).toFixed(1)}%`;

    const loc = locationAt(ROUTE_ENV, p.s);
    const biomeLabel: Record<typeof loc.biome, string> = {
      forest: 'Woods',
      farmland: 'Polder',
      urban: 'Village',
      airport: 'Eindhoven Airport',
      heath: 'Heath',
    };
    const roadPart = loc.road ? ` · ${loc.road}` : '';
    const extraPart = loc.nearbyWater ? ` · ${loc.nearbyWater}` : ` · ${biomeLabel[loc.biome]}`;
    this.locationInfoEl.textContent = `${loc.town}${roadPart}${extraPart}`;

    const wind = localWindAt(sim, p.s);
    const aw = computeApparentWind(p.speed, this.sample.heading, wind);
    const headSign = aw.headwind >= 0 ? 'Head' : 'Tail';
    const crossDir = aw.crosswindFromRight >= 0 ? 'R→L' : 'L→R';
    this.windInfoEl.textContent = `Local ${compassLabel(wind.fromDeg)} ${wind.speedMs.toFixed(1)} m/s · ${headSign} ${Math.abs(aw.headwind).toFixed(1)} · Cross ${Math.abs(aw.crosswindFromRight).toFixed(1)} (${crossDir})`;

    if (this.radarPanelEl.getClientRects().length > 0) {
      this.drawRadar(sim, aw.crosswindFromRight, aw.headwind);
    }
    if (this.minimapPanelEl.getClientRects().length > 0) {
      this.drawMinimap(sim);
    }
    this.updatePowerGraph(sim);

    const nextJ = ROAD_NETWORK.nextJunction(p.s, 450);
    const st = structureNear(p.s, 600);
    if (st) {
      const label = STRUCTURE_LABEL[st.type];
      const where = p.s >= st.s0 ? 'now' : `${Math.round(st.s0 - p.s)} m`;
      const name = st.name && st.name !== 'Viaduct' ? ` ${st.name}` : '';
      const rise = st.rise >= 0 ? `▲${st.rise.toFixed(1)} m` : `▼${Math.abs(st.rise).toFixed(1)} m`;
      this.nextJunctionEl.textContent = `${where} · ${label}${name} ${rise}`;
    } else if (nextJ) {
      const sideTxt = nextJ.side === 0 ? '↔' : nextJ.side < 0 ? '← L' : 'R →';
      const label = nextJ.name ?? (nextJ.kind === RoadKind.Cycle ? 'cycle path' : nextJ.kind === RoadKind.Unpaved ? 'track' : 'side road');
      this.nextJunctionEl.textContent = `${Math.round(nextJ.s - p.s)} m · ${label} ${sideTxt}`;
    } else {
      this.nextJunctionEl.textContent = '\u00a0';
    }
  }

  public showLastRiderCue(side: EchelonPassSide, timeSec: number): void {
    this.lastRiderCueEl.textContent = 'laatste';
    this.lastRiderCueEl.className = `last-rider-cue ${side} visible`;
    this.lastRiderCueUntil = timeSec + 3;
  }

  private drawRadar(sim: PelotonSim, crossFromRight: number, headwind: number): void {
    const ctx = this.radarCtx;
    const w = this.radarCanvas.width;
    const h = this.radarCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const p = sim.player;
    const grp = p.groupId !== null ? sim.groups[p.groupId - 1] : null;

    // Always center the radar on the player's rotating pack (or on the player when solo)
    let centerS = p.s;
    let centerLat = p.lateral;
    if (grp) {
      let sumS = 0;
      let sumLat = 0;
      let count = 0;
      for (const r of sim.riders) {
        if (r.groupId !== grp.config.id) continue;
        sumS += r.s;
        sumLat += r.lateral;
        count++;
      }
      if (count > 0) {
        centerS = sumS / count;
        centerLat = sumLat / count;
      }
    }

    const pxPerMeterLat = 24;
    const pxPerMeterLong = 9.2;
    const cx0 = w / 2;
    const cy0 = h / 2;

    const vaLong = Math.max(2.0, p.speed + headwind);
    const wakeSlope = Math.max(-0.6, Math.min(0.6, -crossFromRight / vaLong));

    // Draw soft feathered draft wake clouds first so overlapping riders merge naturally
    for (const r of sim.riders) {
      const ds = r.s - centerS;
      if (ds < -14 || ds > 14 || r.speed <= 2) continue;

      const rx = cx0 + (r.lateral - centerLat) * pxPerMeterLat;
      const ry = cy0 - ds * pxPerMeterLong;
      const wakeScale = r.aeroScale;
      const wakeLenM = 6.2 * Math.pow(wakeScale, 0.5);
      const midDistM = wakeLenM * 0.48;
      const cx = rx + midDistM * wakeSlope * pxPerMeterLat;
      const cy = ry + midDistM * pxPerMeterLong;
      const angle = Math.atan2(wakeLenM * pxPerMeterLong, wakeLenM * wakeSlope * pxPerMeterLat);
      const radLong = wakeLenM * 0.56 * pxPerMeterLong;
      const radLat = 1.15 * Math.pow(wakeScale, 0.7) * pxPerMeterLat;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      ctx.scale(1, radLat / radLong);
      const grad = ctx.createRadialGradient(0, 0, 1, 0, 0, radLong);
      const alpha0 = Math.min(0.32, 0.23 * wakeScale);
      grad.addColorStop(0, `rgba(56, 189, 248, ${alpha0.toFixed(2)})`);
      grad.addColorStop(0.55, 'rgba(148, 163, 184, 0.12)');
      grad.addColorStop(1, 'rgba(148, 163, 184, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, radLong, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Draw rider dots on top of the merged wake field (colored by kit, sized by build)
    for (const r of sim.riders) {
      const ds = r.s - centerS;
      if (ds < -14 || ds > 14) continue;

      const rx = cx0 + (r.lateral - centerLat) * pxPerMeterLat;
      const ry = cy0 - ds * pxPerMeterLong;

      if (r.isPlayer) {
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(rx, ry, 5.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      } else {
        const dotR = 3.4 + (r.aeroScale - 0.8) * 3.8;
        ctx.fillStyle = r.kit.jerseyCss;
        ctx.beginPath();
        ctx.arc(rx, ry, dotR, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.45)';
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }
    }
  }

  private buildMinimapPaths(sim: PelotonSim): void {
    const route = sim.route;
    const path = new Path2D();
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < route.x.length; i += 4) {
      const x = route.x[i];
      const z = route.z[i];
      if (i === 0) path.moveTo(x, z);
      else path.lineTo(x, z);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    this.routePath = path;
    this.routeBounds = { minX, minZ, maxX, maxZ };

    for (const body of WATER_BODIES) {
      const r = body.ring;
      this.waterPath.moveTo(r[0], r[1]);
      for (let i = 2; i < r.length; i += 2) this.waterPath.lineTo(r[i], r[i + 1]);
      this.waterPath.closePath();
    }

    for (const road of ROAD_NETWORK.roads) {
      const p = road.points;
      const key = minimapTileKey((road.minX + road.maxX) / 2, (road.minZ + road.maxZ) / 2);
      let tile = this.roadTiles.get(key);
      if (!tile) {
        tile = MINIMAP_KIND_ORDER.map(() => new Path2D());
        this.roadTiles.set(key, tile);
      }
      const target = tile[MINIMAP_KIND_ORDER.indexOf(road.kind)];
      target.moveTo(p[0], p[1]);
      for (let i = 2; i < p.length; i += 2) target.lineTo(p[i], p[i + 1]);
    }
  }

  private drawMinimap(sim: PelotonSim): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#18222f';
    ctx.fillRect(0, 0, w, h);

    const route = sim.route;
    const p = sim.player;
    sampleRoute(route, p.s, this.sample);
    const px = this.sample.x;
    const pz = this.sample.z;
    const heading = this.sample.heading;

    let scale: number;
    if (this.minimapMode === 'local') {
      // Heading-up local map, ~430 m radius
      scale = w / 2 / 430;
      const a = scale * Math.cos(heading);
      const b = -scale * Math.sin(heading);
      const c = scale * Math.sin(heading);
      const d = scale * Math.cos(heading);
      const cx = w / 2;
      const cy = h * 0.6;
      ctx.setTransform(a, b, c, d, cx - (a * px + c * pz), cy - (b * px + d * pz));

      ctx.fillStyle = '#2563eb';
      ctx.fill(this.waterPath);

      const ptx = Math.floor(px / MINIMAP_TILE_M);
      const ptz = Math.floor(pz / MINIMAP_TILE_M);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let k = 0; k < MINIMAP_KIND_ORDER.length; k++) {
        const style = ROAD_STYLE[MINIMAP_KIND_ORDER[k]];
        ctx.strokeStyle = style.css;
        ctx.lineWidth = Math.max(1, style.minimapWidth) / scale;
        for (let gx = ptx - 2; gx <= ptx + 2; gx++) {
          for (let gz = ptz - 2; gz <= ptz + 2; gz++) {
            const tile = this.roadTiles.get(gx * 100000 + gz);
            if (tile) ctx.stroke(tile[k]);
          }
        }
      }
    } else {
      // North-up whole-route overview
      const pad = 10;
      const bw = this.routeBounds.maxX - this.routeBounds.minX;
      const bh = this.routeBounds.maxZ - this.routeBounds.minZ;
      scale = Math.min((w - pad * 2) / bw, (h - pad * 2) / bh);
      const ox = (w - bw * scale) / 2 - this.routeBounds.minX * scale;
      const oz = (h - bh * scale) / 2 - this.routeBounds.minZ * scale;
      ctx.setTransform(scale, 0, 0, scale, ox, oz);
      ctx.fillStyle = '#2563eb';
      ctx.fill(this.waterPath);
    }

    // The route itself
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = (this.minimapMode === 'local' ? 3.4 : 2.2) / scale;
    ctx.stroke(this.routePath);

    // Start / finish markers
    const marker = (s: number, color: string) => {
      sampleRoute(route, s, this.sample);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(this.sample.x, this.sample.z, 4 / scale, 0, Math.PI * 2);
      ctx.fill();
    };
    marker(sim.waypoints.startS, '#22c55e');
    marker(sim.waypoints.finishS, '#f8fafc');

    // Groups (by their leader) and the player
    for (const g of sim.groups) {
      sampleRoute(route, Math.max(0, g.leadS), this.sample);
      ctx.fillStyle = g.config.cssColor;
      ctx.beginPath();
      ctx.arc(this.sample.x, this.sample.z, 3.6 / scale, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.minimapMode === 'local') {
      // Player arrow at the anchor point, pointing up (heading-up map)
      const cx = w / 2;
      const cy = h * 0.6;
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, cy - 8);
      ctx.lineTo(cx + 5.5, cy + 6);
      ctx.lineTo(cx, cy + 3);
      ctx.lineTo(cx - 5.5, cy + 6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // North indicator: world north (0, -1) rotated into the heading-up frame
      const nx = -Math.sin(heading);
      const ny = -Math.cos(heading);
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('N', w / 2 + nx * (w / 2 - 10), h / 2 + ny * (h / 2 - 10));

      // Scale bar (200 m)
      const barPx = 200 * scale;
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(8, h - 8);
      ctx.lineTo(8 + barPx, h - 8);
      ctx.stroke();
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('200 m', 10 + barPx, h - 8);
    } else {
      sampleRoute(route, p.s, this.sample);
      const bw = this.routeBounds.maxX - this.routeBounds.minX;
      const bh = this.routeBounds.maxZ - this.routeBounds.minZ;
      const ox = (w - bw * scale) / 2 - this.routeBounds.minX * scale;
      const oz = (h - bh * scale) / 2 - this.routeBounds.minZ * scale;
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(this.sample.x * scale + ox, this.sample.z * scale + oz, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Wind direction indicator badge in top-left corner of the map (shows direction air blows TO)
    const wind = localWindAt(sim, sim.player.s);
    if (wind.speedMs > 0.1) {
      const fromRad = (wind.fromDeg * Math.PI) / 180;
      const rel = this.minimapMode === 'local' ? fromRad - heading : fromRad;
      const wx = -Math.sin(rel);
      const wy = Math.cos(rel);
      const cx = 23;
      const cy = 23;
      const r = 15;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Arrow shaft + crisp arrowhead pointing in blow-to direction
      const halfLen = 9;
      const tx = cx + wx * halfLen;
      const ty = cy + wy * halfLen;
      const bx = cx - wx * halfLen;
      const by = cy - wy * halfLen;
      ctx.strokeStyle = '#38bdf8';
      ctx.fillStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(tx, ty);
      ctx.stroke();

      const headLen = 5.5;
      const perpX = -wy;
      const perpY = wx;
      ctx.beginPath();
      ctx.moveTo(tx + wx * 1.5, ty + wy * 1.5);
      ctx.lineTo(tx - wx * headLen + perpX * 3.5, ty - wy * headLen + perpY * 3.5);
      ctx.lineTo(tx - wx * headLen - perpX * 3.5, ty - wy * headLen - perpY * 3.5);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = '#cbd5e1';
      ctx.font = 'bold 9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${wind.speedMs.toFixed(1)}`, cx, cy + r + 2);
    }
  }

  private updatePowerGraph(sim: PelotonSim): void {
    const windowSec = 180;
    const now = sim.simTimeSec;

    // Reset if time jumped backwards; otherwise sample every 0.5 s
    if (now < this.lastPowerSampleT) {
      this.powerHistory.length = 0;
      this.lastPowerSampleT = -Infinity;
    }
    if (now - this.lastPowerSampleT >= 0.5) {
      this.powerHistory.push({
        t: now,
        w: ridePowerW(sim),
        targetW: !sim.ergMode ? sim.playerHoldPowerW : null,
      });
      this.lastPowerSampleT = now;
      const cutoff = now - windowSec;
      while (this.powerHistory.length > 0 && this.powerHistory[0].t < cutoff) {
        this.powerHistory.shift();
      }
    }

    const avgW = sim.playerRideSec > 1 ? sim.playerEnergyJ / sim.playerRideSec : 0;
    if (!sim.ergMode && sim.playerHoldPowerW !== null) {
      this.powerAvgEl.textContent = `Target ${Math.round(sim.playerHoldPowerW)} W · Avg ${Math.round(avgW)} W`;
    } else {
      this.powerAvgEl.textContent = `Avg ${Math.round(avgW)} W`;
    }

    const ctx = this.powerGraphCtx;
    const w = this.powerGraphCanvas.width;
    const h = this.powerGraphCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Subtle dark background
    ctx.fillStyle = '#151e2e';
    ctx.fillRect(0, 0, w, h);

    // Dynamic ceiling: at least 500 W, expands smoothly for big sprints
    let maxW = 500;
    for (let i = 0; i < this.powerHistory.length; i++) {
      const pt = this.powerHistory[i];
      const peak = pt.targetW !== null ? Math.max(pt.w, pt.targetW) : pt.w;
      if (peak > maxW) maxW = Math.ceil(peak / 100) * 100;
    }

    // Horizontal reference grid lines (150 W, 300 W, 450 W)
    ctx.font = '9px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    for (const refW of [150, 300, 450]) {
      if (refW >= maxW) continue;
      const y = h - (refW / maxW) * (h - 6) - 2;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.fillText(`${refW}`, 3, y - 1);
    }

    // Draw power bars colored by cycling zone
    const startT = now - windowSec;
    const barW = Math.max(1.8, (w / windowSec) * 0.65);
    for (let i = 0; i < this.powerHistory.length; i++) {
      const pt = this.powerHistory[i];
      const x = ((pt.t - startT) / windowSec) * w;
      if (x < -barW || x > w) continue;
      const barH = Math.max(1, (pt.w / maxW) * (h - 6));
      ctx.fillStyle = powerZoneColor(pt.w);
      ctx.fillRect(x, h - barH - 2, barW, barH);
    }

    // Dashed ride-average power line
    if (avgW > 5) {
      const avgY = h - Math.min(1, avgW / maxW) * (h - 6) - 2;
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, avgY);
      ctx.lineTo(w, avgY);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Target hold-power curve overlaid when riding without ERG (e.g. 4iiii power meter / SIM / manual)
    ctx.strokeStyle = '#facc15';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    let drawingTarget = false;
    for (let i = 0; i < this.powerHistory.length; i++) {
      const pt = this.powerHistory[i];
      if (pt.targetW === null) {
        drawingTarget = false;
        continue;
      }
      const x = ((pt.t - startT) / windowSec) * w;
      if (x < -barW || x > w) {
        drawingTarget = false;
        continue;
      }
      const y = h - Math.min(1, pt.targetW / maxW) * (h - 6) - 2;
      if (!drawingTarget) {
        ctx.moveTo(x, y);
        drawingTarget = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }
}

function updatePowerMeter(meter: HTMLElement, watts: number, scaleW: number): void {
  meter.style.setProperty('--level', `${100 * watts / scaleW}%`);
  meter.setAttribute('aria-valuemax', String(scaleW));
  meter.setAttribute('aria-valuenow', String(watts));
  meter.setAttribute('aria-valuetext', `${watts} W`);
}

function powerZoneColor(watts: number): string {
  if (watts < 150) return '#94a3b8'; // Z1 Recovery
  if (watts < 210) return '#38bdf8'; // Z2 Endurance
  if (watts < 265) return '#22c55e'; // Z3 Tempo
  if (watts < 320) return '#eab308'; // Z4 Threshold
  if (watts < 390) return '#f97316'; // Z5 VO2 Max
  return '#ef4444'; // Z6 Anaerobic
}

const MINIMAP_TILE_M = 400;
const MINIMAP_KIND_ORDER: readonly RoadKindCode[] = [
  RoadKind.Foot,
  RoadKind.Unpaved,
  RoadKind.Cycle,
  RoadKind.Paved,
  RoadKind.Major,
  RoadKind.Airfield,
];

function minimapTileKey(x: number, z: number): number {
  return Math.floor(x / MINIMAP_TILE_M) * 100000 + Math.floor(z / MINIMAP_TILE_M);
}
