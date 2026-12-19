<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { messages } from '../i18n';
import { WaylineSceneController, type SceneViewMode } from '../cesium/sceneController';
import {
  activeWaypoints, compiled, cursorReadout, draftVertices, finishDrawing, fpvActive,
  getSceneController, handleMapClick, handleWaypointEnuDrag, importKmzFile, interactionTool,
  loadGeoTiffFile, mission, registerSceneController, sceneViewMode, selectWaypoint,
  selectedWaypointIndex, setSceneViewMode, setSimulationProgress, setTool, showFov, showGizmo,
  simPlaying, simProgress, simSpeedMultiplier, simTelemetry, stepFpvWaypoint, stopSimulation,
  theme, toggleFov, toggleFpv, toggleGizmo, toggleSimulationPlayback,
} from '../store/studioStore';
import AppIcon, { type IconName } from './AppIcon.vue';

const containerRef = ref<HTMLDivElement | null>(null);
const dragOver = ref(false);
let ctrl: WaylineSceneController | null = null;

const VIEW_MODES: ReadonlyArray<{ mode: SceneViewMode; key: 'view3d' | 'view2d' | 'topDown'; testId: string }> = [
  { mode: '3d', key: 'view3d', testId: 'btn-view-3d' },
  { mode: '2d', key: 'view2d', testId: 'btn-view-2d' },
  { mode: 'top', key: 'topDown', testId: 'btn-view-top' },
];

const formatDuration = (sec: number): string => {
  const s = Math.max(0, Math.round(sec)), m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const formatDistance = (m: number): string => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);

const kpiItems = computed(() => {
  const s = compiled.value?.stats;
  if (!s) return [];
  const v = messages.value.viewport;
  return [
    { label: v.hudWaypoints, val: String(s.waypointCount), testId: 'stat-waypoints', hideXs: false },
    { label: v.hudDist, val: formatDistance(s.totalDistanceM), testId: 'stat-distance', hideXs: false },
    { label: v.hudEta, val: formatDuration(s.estimatedDurationSec), testId: 'stat-eta', hideXs: false },
    { label: v.hudPhotos, val: String(s.photoCount), testId: 'stat-photos', hideXs: false },
    { label: v.hudGsd, val: `${s.estimatedGsdCm.toFixed(1)} cm`, hideXs: true },
    { label: v.hudBat, val: String(s.recommendedBatteries), hideXs: true },
  ];
});

const navTools = computed<ReadonlyArray<{ icon: IconName; title: string; testId?: string; onClick: () => void }>>(() => [
  {
    icon: 'home', title: messages.value.viewport.home, testId: 'btn-fly-home',
    onClick: () => getSceneController()?.flyToMission(activeWaypoints.value, mission.value.config.heightMode),
  },
  { icon: 'compass', title: messages.value.viewport.resetNorth, onClick: () => getSceneController()?.resetNorth() },
  { icon: 'building', title: messages.value.viewport.campus, onClick: () => getSceneController()?.flyToCampus(0.75) },
]);

const overlayTools = computed<
  ReadonlyArray<{ icon: IconName; label: string; title: string; active: boolean; testId: string; onClick: () => void }>
>(() => {
  const v = messages.value.viewport;
  return [
    { icon: 'axis', label: 'ENU', title: v.enuGizmo, active: showGizmo.value, testId: 'btn-toggle-gizmo', onClick: () => toggleGizmo() },
    { icon: 'camera', label: 'FOV', title: v.fovFrustum, active: showFov.value, testId: 'btn-toggle-fov', onClick: () => toggleFov() },
    { icon: 'eye', label: 'FPV', title: fpvActive.value ? v.exitFpv : v.fpvView, active: fpvActive.value, testId: 'btn-toggle-fpv', onClick: toggleFpv },
  ];
});

const bannerHint = computed(() => {
  const v = messages.value.viewport;
  return interactionTool.value === 'addWaypoint'
    ? v.waypointHint
    : interactionTool.value === 'pickCenter'
      ? v.centerHint
      : `${v.drawHint} (${draftVertices.value.length})`;
});

const isDrawingShape = computed(() =>
  interactionTool.value === 'drawPolygon' || interactionTool.value === 'drawPolyline' || interactionTool.value === 'drawNfz',
);

const fpvWpNumber = computed(() =>
  ((simTelemetry.value ? simTelemetry.value.currentWaypointIdx : selectedWaypointIndex.value) ?? 0) + 1,
);

function cycleSimSpeed(): void {
  const speeds = [1, 2, 4, 5];
  simSpeedMultiplier.value = speeds[(speeds.indexOf(simSpeedMultiplier.value) + 1) % speeds.length]!;
}

function onScrub(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  if (activeWaypoints.value.length < 2) { input.value = '0'; return; }
  setSimulationProgress(Number(input.value) / 1000);
}

async function onDropFile(ev: DragEvent): Promise<void> {
  dragOver.value = false;
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.kmz')) await importKmzFile(file);
  else if (lower.endsWith('.tif') || lower.endsWith('.tiff')) await loadGeoTiffFile(file);
}

onMounted(() => {
  if (!containerRef.value) return;
  ctrl = new WaylineSceneController(
    containerRef.value,
    {
      onSelectWaypoint: (idx) => selectWaypoint(idx),
      onMapClick: (pos) => handleMapClick(pos),
      onFinishDraw: () => { finishDrawing(); },
      onCursorMove: (pos) => { cursorReadout.value = pos; },
      onWaypointDrag: (idx, pos, axis, isFinal) => handleWaypointEnuDrag(idx, pos, axis, isFinal),
      onViewModeChange: (next) => { sceneViewMode.value = next; },
    },
    theme.value,
  );
  registerSceneController(ctrl);
});

onUnmounted(() => { registerSceneController(null); ctrl?.destroy(); ctrl = null; });
</script>

<template>
  <div
    class="viewport-wrap cesium-viewport" data-testid="cesium-viewport"
    @dragover.prevent="dragOver = true" @dragleave.prevent="dragOver = false" @drop.prevent="onDropFile"
  >
    <div ref="containerRef" class="cesium-mount" />

    <div v-if="dragOver" class="drop-overlay">
      <AppIcon name="upload" :size="26" /><span>{{ messages.viewport.dropHint }}</span>
    </div>

    <div class="hud-top-stack">
      <div v-if="kpiItems.length" class="hud-card hud-kpi-strip" data-testid="hud-stats">
        <div v-for="k in kpiItems" :key="k.label" class="kpi-cell" :class="{ 'kpi-hide-xs': k.hideXs }">
          <span class="kpi-label">{{ k.label }}</span>
          <span class="kpi-val mono" :data-testid="k.testId">{{ k.val }}</span>
        </div>
      </div>

      <div v-if="interactionTool !== 'select' || fpvActive" class="hud-banner" data-testid="hud-banner">
        <template v-if="fpvActive">
          <AppIcon name="eye" :size="14" />
          <button type="button" class="btn btn-sm" :title="messages.viewport.prevWp" :aria-label="messages.viewport.prevWp" data-testid="btn-fpv-prev" @click="stepFpvWaypoint(-1)">‹</button>
          <span class="mono">FPV · #{{ fpvWpNumber }} / {{ activeWaypoints.length }}</span>
          <span v-if="simPlaying" class="badge badge-pass mono">{{ messages.viewport.fpvSimLive }}</span>
          <button type="button" class="btn btn-sm" :title="messages.viewport.nextWp" :aria-label="messages.viewport.nextWp" data-testid="btn-fpv-next" @click="stepFpvWaypoint(1)">›</button>
          <button type="button" class="btn btn-sm btn-primary" data-testid="btn-exit-fpv" @click="toggleFpv">{{ messages.viewport.exitFpv }}</button>
        </template>
        <template v-else>
          <span>{{ bannerHint }}</span>
          <button v-if="isDrawingShape" type="button" class="btn btn-sm btn-primary" data-testid="btn-finish-draw" @click="finishDrawing">{{ messages.viewport.finish }}</button>
          <button type="button" class="btn btn-sm" data-testid="btn-cancel-draw" @click="setTool('select')">{{ messages.viewport.cancel }}</button>
        </template>
      </div>
    </div>

    <div class="hud-tool-rail" data-testid="hud-tools">
      <div class="hud-card tool-group">
        <button
          v-for="vm in VIEW_MODES" :key="vm.mode" type="button" class="hud-btn"
          :class="{ active: sceneViewMode === vm.mode }" :data-testid="vm.testId"
          @click="setSceneViewMode(vm.mode)"
        >
          {{ messages.viewport[vm.key] }}
        </button>
      </div>
      <div class="hud-card tool-group">
        <button
          v-for="t in navTools" :key="t.icon" type="button" class="hud-btn"
          :title="t.title" :aria-label="t.title" :data-testid="t.testId" @click="t.onClick"
        >
          <AppIcon :name="t.icon" :size="14" />
        </button>
      </div>
      <div class="hud-card tool-group">
        <button
          v-for="t in overlayTools" :key="t.label" type="button" class="hud-btn"
          :class="{ active: t.active }" :title="t.title" :data-testid="t.testId" @click="t.onClick"
        >
          <AppIcon :name="t.icon" :size="14" /><span class="hud-btn-label">{{ t.label }}</span>
        </button>
      </div>
    </div>

    <div class="hud-bottom-bar">
      <div class="hud-card hud-playback" data-testid="hud-playback">
        <div class="playback-controls">
          <button type="button" class="btn btn-sm btn-primary" :disabled="activeWaypoints.length < 2" data-testid="btn-sim-play" @click="toggleSimulationPlayback">
            <AppIcon :name="simPlaying ? 'pause' : 'play'" :size="12" />
            <span>{{ simPlaying ? messages.viewport.pauseSim : messages.viewport.playSim }}</span>
          </button>
          <button
            type="button" class="btn btn-sm btn-icon" :disabled="activeWaypoints.length < 2"
            :title="messages.viewport.stopSim" :aria-label="messages.viewport.stopSim"
            data-testid="btn-sim-stop" @click="stopSimulation"
          >
            <AppIcon name="stop" :size="11" />
          </button>
          <input
            class="sim-slider" type="range" min="0" max="1000" :disabled="activeWaypoints.length < 2"
            :value="Math.round(simProgress * 1000)" :aria-label="messages.viewport.simScrubberAria"
            data-testid="slider-sim-progress" @input="onScrub"
          />
          <button
            type="button" class="btn btn-sm mono" :title="messages.viewport.simSpeedTitle"
            :aria-label="messages.viewport.simSpeedTitle" data-testid="btn-sim-speed" @click="cycleSimSpeed"
          >
            {{ simSpeedMultiplier }}x
          </button>
        </div>
        <div v-if="simTelemetry" class="sim-telemetry mono" data-testid="sim-telemetry-hud">
          <span>{{ messages.viewport.alt }} {{ simTelemetry.altitudeM.toFixed(1) }}m</span>
          <span>{{ messages.viewport.spd }} {{ simTelemetry.speedMs.toFixed(1) }}m/s</span>
          <span>{{ messages.viewport.hdg }} {{ Math.round(simTelemetry.headingDeg) }}°</span>
          <span>{{ messages.viewport.pitch }} {{ Math.round(simTelemetry.gimbalPitchDeg) }}°</span>
          <span>{{ formatDistance(simTelemetry.distanceTraveledM) }}</span>
          <span>{{ messages.viewport.etaShort }} {{ formatDuration(simTelemetry.etaSec) }}</span>
          <span>📷 {{ simTelemetry.photosTaken }}</span>
        </div>
      </div>

      <div class="hud-card hud-coords mono" data-testid="hud-coords">
        <template v-if="cursorReadout">
          <span>{{ cursorReadout.lng.toFixed(5) }}°, {{ cursorReadout.lat.toFixed(5) }}°</span>
          <span>{{ cursorReadout.alt.toFixed(1) }}m</span>
        </template>
        <span v-else>{{ messages.viewport.datumFooter }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.viewport-wrap {
  position: relative; flex: 1; min-height: 0; min-width: 0; width: 100%;
  overflow: hidden; background: var(--bg-app); container-type: inline-size;
}
.cesium-mount { width: 100%; height: 100%; }
.drop-overlay {
  position: absolute; inset: 12px; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 8px; border-radius: var(--radius-lg); border: 2px dashed var(--accent);
  background: var(--bg-hud); color: var(--accent); font-weight: 600; z-index: 30; pointer-events: none;
}
.hud-top-stack {
  position: absolute; top: 10px; left: 10px; right: 86px;
  display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
  z-index: 15; pointer-events: none;
}
.hud-kpi-strip {
  display: flex; flex-wrap: wrap; align-items: center;
  gap: 6px 10px; padding: 6px 11px; max-width: 100%; pointer-events: auto;
}
.kpi-cell { display: flex; flex-direction: column; line-height: 1.2; white-space: nowrap; }
.kpi-label { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); }
.kpi-val { font-size: 12px; font-weight: 700; color: var(--text-primary); }
.hud-tool-rail { position: absolute; top: 10px; right: 10px; display: flex; flex-direction: column; gap: 6px; z-index: 12; pointer-events: none; }
.tool-group { display: flex; flex-direction: column; overflow: hidden; pointer-events: auto; }
.hud-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  min-width: 34px; height: 30px; padding: 0 7px; border: none; border-bottom: 1px solid var(--border-subtle);
  background: transparent; color: var(--text-secondary); font-size: 11px; font-weight: 600;
}
.hud-btn:last-child { border-bottom: none; }
.hud-btn:hover { background: var(--bg-hover); color: var(--text-primary); }
.hud-btn.active { background: var(--accent-soft); color: var(--accent); }
.hud-btn-label { font-size: 10px; }
.hud-banner {
  display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px 8px;
  padding: 6px 12px; border-radius: 16px; background: var(--bg-hud-solid);
  border: 1px solid var(--border-accent); box-shadow: var(--shadow-md);
  font-size: 12px; font-weight: 500; max-width: 100%; pointer-events: auto;
}
.hud-bottom-bar {
  position: absolute; left: 10px; right: 10px; bottom: 10px;
  display: flex; flex-wrap: wrap-reverse; align-items: flex-end; justify-content: space-between;
  gap: 8px; z-index: 10; pointer-events: none;
}
.hud-playback {
  display: flex; flex-direction: column; gap: 5px; padding: 6px 9px;
  flex: 0 1 auto; min-width: 0; max-width: 100%; pointer-events: auto;
}
.playback-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.sim-slider { width: 115px; min-width: 60px; accent-color: var(--accent); cursor: pointer; }
.sim-slider:disabled { opacity: 0.42; cursor: not-allowed; }
.sim-telemetry {
  display: flex; flex-wrap: wrap; gap: 4px 8px; font-size: 10.5px; color: var(--accent);
  padding-top: 3px; border-top: 1px solid var(--border-subtle);
}
.hud-coords {
  display: flex; align-items: center; gap: 8px; padding: 5px 9px; border-radius: var(--radius-sm);
  font-size: 11px; color: var(--text-secondary); white-space: nowrap;
  flex: 0 0 auto; margin-left: auto; pointer-events: auto;
}
@container (max-width: 640px) {
  .hud-top-stack { top: 8px; left: 8px; right: 58px; gap: 6px; }
  .hud-kpi-strip { gap: 4px 8px; padding: 5px 8px; }
  .hud-banner { padding: 5px 10px; font-size: 11.5px; }
  .kpi-hide-xs, .hud-btn-label, .hud-coords { display: none; }
  .hud-tool-rail { top: 8px; right: 8px; }
  .hud-bottom-bar { left: 8px; right: 8px; bottom: 8px; }
  .sim-slider { width: 82px; }
}
</style>
