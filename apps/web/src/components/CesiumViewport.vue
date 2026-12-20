<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { messages } from '../i18n';
import { WaylineSceneController, type SceneViewMode } from '../cesium/sceneController';
import {
  activeWaypoints,
  compiled,
  cursorReadout,
  draftVertices,
  finishDrawing,
  fpvActive,
  getSceneController,
  handleGuideVertexDelete,
  handleGuideVertexDrag,
  handleGuideVertexInsert,
  handleMapClick,
  handleSurfaceSamplePoint,
  handleTileLoadError,
  handleWaypointEnuDrag,
  importKmzFile,
  importSurveyBoundaryFile,
  interactionTool,
  loadGeoTiffFile,
  mission,
  registerSceneController,
  sceneViewMode,
  selectWaypoint,
  selectedWaypointIndex,
  setSceneViewMode,
  setSimulationProgress,
  setTool,
  showFov,
  showGizmo,
  simPlaying,
  simProgress,
  simSpeedMultiplier,
  simTelemetry,
  stepFpvWaypoint,
  stopSimulation,
  theme,
  toggleFov,
  toggleFpv,
  toggleGizmo,
  toggleSimulationPlayback,
  undoMission,
} from '../store/studioStore';
import AppIcon from './AppIcon.vue';

const containerRef = ref<HTMLDivElement | null>(null);
const dragOver = ref(false);

const stats = computed(() => compiled.value?.stats ?? null);

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${String(rem).padStart(2, '0')}s` : `${rem}s`;
}

function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}

function setMode(mode: SceneViewMode): void {
  setSceneViewMode(mode);
}

function resetNorth(): void {
  getSceneController()?.resetNorth();
}

function flyHome(): void {
  getSceneController()?.flyToMission(activeWaypoints.value, mission.value.config.heightMode);
}

function flyCampus(): void {
  getSceneController()?.flyToCampus(0.75);
}

function cycleSimSpeed(): void {
  const speeds = [1, 2, 4, 5];
  const idx = speeds.indexOf(simSpeedMultiplier.value);
  simSpeedMultiplier.value = speeds[(idx + 1) % speeds.length]!;
}

function onScrub(ev: Event): void {
  if (activeWaypoints.value.length < 2) {
    (ev.target as HTMLInputElement).value = '0';
    return;
  }
  const val = Number((ev.target as HTMLInputElement).value);
  setSimulationProgress(val / 1000);
}

async function onDropFile(ev: DragEvent): Promise<void> {
  dragOver.value = false;
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.kmz')) {
    await importKmzFile(file);
  } else if (lower.endsWith('.tif') || lower.endsWith('.tiff')) {
    await loadGeoTiffFile(file);
  } else if (lower.endsWith('.kml') || lower.endsWith('.geojson') || lower.endsWith('.json')) {
    await importSurveyBoundaryFile(file);
  }
}

const activeBannerHint = computed<string>(() => {
  switch (interactionTool.value) {
    case 'addWaypoint':
      return messages.value.viewport.waypointHint;
    case 'pickCenter':
      return messages.value.viewport.centerHint;
    case 'pickTakeoff':
      return messages.value.viewport.takeoffHint;
    case 'pickPoi':
      return messages.value.viewport.poiHint;
    case 'sampleSurfacePoint':
      return messages.value.viewport.surfaceSampleHint;
    default:
      return `${messages.value.viewport.drawHint} (${draftVertices.value.length})`;
  }
});

const isDrawingVerticesTool = computed<boolean>(
  () =>
    interactionTool.value === 'drawPolygon' ||
    interactionTool.value === 'drawPolyline' ||
    interactionTool.value === 'drawNfz',
);

let ctrl: WaylineSceneController | null = null;

onMounted(() => {
  if (!containerRef.value) return;
  ctrl = new WaylineSceneController(
    containerRef.value,
    {
      onSelectWaypoint: (idx) => selectWaypoint(idx),
      onMapClick: (pos) => handleMapClick(pos),
      onFinishDraw: () => {
        finishDrawing();
      },
      onCursorMove: (pos) => {
        cursorReadout.value = pos;
      },
      onWaypointDrag: (idx, pos, axis, isFinal) => handleWaypointEnuDrag(idx, pos, axis, isFinal),
      onVertexDrag: (target, idx, pos, isFinal, id) =>
        handleGuideVertexDrag(target, idx, pos, isFinal, id),
      onVertexInsert: (target, afterIdx, pos, id) =>
        handleGuideVertexInsert(target, afterIdx, pos, id),
      onVertexDelete: (target, idx, id) => {
        handleGuideVertexDelete(target, idx, id);
      },
      onSurfaceSample: (pt, normal) => handleSurfaceSamplePoint(pt, normal),
      onTileLoadError: () => handleTileLoadError(),
      onViewModeChange: (next) => {
        sceneViewMode.value = next;
      },
    },
    theme.value,
  );
  registerSceneController(ctrl);
});

onUnmounted(() => {
  registerSceneController(null);
  ctrl?.destroy();
  ctrl = null;
});
</script>

<template>
  <div
    class="viewport-wrap"
    data-testid="cesium-viewport"
    @dragover.prevent="dragOver = true"
    @dragleave.prevent="dragOver = false"
    @drop.prevent="onDropFile"
  >
    <!-- Cesium 3D Canvas Container -->
    <div ref="containerRef" class="cesium-mount" />

    <!-- Drag-drop visual hint -->
    <div v-if="dragOver" class="drop-overlay">
      <AppIcon name="upload" :size="26" />
      <span>{{ messages.viewport.dropHint }}</span>
    </div>

    <!-- TOP-LEFT HUD: Live Route Statistics Strip -->
    <div v-if="stats" class="hud-kpi-strip" data-testid="hud-stats">
      <div class="kpi-cell">
        <span class="kpi-label">{{ messages.viewport.hudWaypoints }}</span>
        <span class="kpi-val mono" data-testid="stat-waypoints">{{ stats.waypointCount }}</span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">{{ messages.viewport.hudDist }}</span>
        <span class="kpi-val mono" data-testid="stat-distance">{{ formatDistance(stats.totalDistanceM) }}</span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">{{ messages.viewport.hudEta }}</span>
        <span class="kpi-val mono" data-testid="stat-eta">{{ formatDuration(stats.estimatedDurationSec) }}</span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">{{ messages.viewport.hudPhotos }}</span>
        <span class="kpi-val mono" data-testid="stat-photos">{{ stats.photoCount }}</span>
      </div>
      <div class="kpi-cell kpi-hide-xs">
        <span class="kpi-label">{{ messages.viewport.hudGsd }}</span>
        <span class="kpi-val mono">{{ stats.estimatedGsdCm.toFixed(1) }} cm</span>
      </div>
      <div class="kpi-cell kpi-hide-xs">
        <span class="kpi-label">{{ messages.viewport.hudBat }}</span>
        <span class="kpi-val mono">{{ stats.recommendedBatteries }}</span>
      </div>
    </div>

    <!-- TOP-RIGHT HUD: View Mode + 3D Gizmo / FOV / FPV Tools -->
    <div class="hud-tool-rail" data-testid="hud-tools">
      <div class="tool-group">
        <button
          type="button"
          class="hud-btn"
          :class="{ active: sceneViewMode === '3d' }"
          data-testid="btn-view-3d"
          @click="setMode('3d')"
        >
          {{ messages.viewport.view3d }}
        </button>
        <button
          type="button"
          class="hud-btn"
          :class="{ active: sceneViewMode === '2d' }"
          data-testid="btn-view-2d"
          @click="setMode('2d')"
        >
          {{ messages.viewport.view2d }}
        </button>
        <button
          type="button"
          class="hud-btn"
          :class="{ active: sceneViewMode === 'top' }"
          data-testid="btn-view-top"
          @click="setMode('top')"
        >
          {{ messages.viewport.topDown }}
        </button>
      </div>

      <div class="tool-group">
        <button
          type="button"
          class="hud-btn"
          :title="messages.viewport.home"
          :aria-label="messages.viewport.home"
          data-testid="btn-fly-home"
          @click="flyHome"
        >
          <AppIcon name="home" :size="14" />
        </button>
        <button
          type="button"
          class="hud-btn"
          :title="messages.viewport.resetNorth"
          :aria-label="messages.viewport.resetNorth"
          @click="resetNorth"
        >
          <AppIcon name="compass" :size="14" />
        </button>
        <button
          type="button"
          class="hud-btn"
          :title="messages.viewport.campus"
          :aria-label="messages.viewport.campus"
          @click="flyCampus"
        >
          <AppIcon name="building" :size="14" />
        </button>
      </div>

      <div class="tool-group">
        <button
          type="button"
          class="hud-btn"
          :class="{ active: showGizmo }"
          :title="messages.viewport.enuGizmo"
          data-testid="btn-toggle-gizmo"
          @click="toggleGizmo()"
        >
          <AppIcon name="axis" :size="14" />
          <span class="hud-btn-label">ENU</span>
        </button>
        <button
          type="button"
          class="hud-btn"
          :class="{ active: showFov }"
          :title="messages.viewport.fovFrustum"
          data-testid="btn-toggle-fov"
          @click="toggleFov()"
        >
          <AppIcon name="camera" :size="14" />
          <span class="hud-btn-label">FOV</span>
        </button>
        <button
          type="button"
          class="hud-btn"
          :class="{ active: fpvActive }"
          :title="fpvActive ? messages.viewport.exitFpv : messages.viewport.fpvView"
          data-testid="btn-toggle-fpv"
          @click="toggleFpv"
        >
          <AppIcon name="eye" :size="14" />
          <span class="hud-btn-label">FPV</span>
        </button>
      </div>
    </div>

    <!-- INTERACTION / FPV BANNER -->
    <div
      v-if="interactionTool !== 'select' || fpvActive"
      class="hud-banner"
      data-testid="hud-banner"
    >
      <template v-if="fpvActive">
        <AppIcon name="eye" :size="14" />
        <button
          type="button"
          class="btn btn-sm"
          :title="messages.viewport.prevWp"
          :aria-label="messages.viewport.prevWp"
          data-testid="btn-fpv-prev"
          @click="stepFpvWaypoint(-1)"
        >
          ‹
        </button>
        <span class="mono">
          FPV · #{{
            ((simTelemetry ? simTelemetry.currentWaypointIdx : selectedWaypointIndex) ?? 0) + 1
          }}
          / {{ activeWaypoints.length }}
        </span>
        <span v-if="simPlaying" class="badge badge-pass mono">{{ messages.viewport.fpvSimLive }}</span>
        <button
          type="button"
          class="btn btn-sm"
          :title="messages.viewport.nextWp"
          :aria-label="messages.viewport.nextWp"
          data-testid="btn-fpv-next"
          @click="stepFpvWaypoint(1)"
        >
          ›
        </button>
        <button
          type="button"
          class="btn btn-sm btn-primary"
          data-testid="btn-exit-fpv"
          @click="toggleFpv"
        >
          {{ messages.viewport.exitFpv }}
        </button>
      </template>
      <template v-else>
        <span class="banner-hint-text">{{ activeBannerHint }}</span>
        <button
          v-if="isDrawingVerticesTool"
          type="button"
          class="btn btn-sm"
          :disabled="draftVertices.length === 0"
          data-testid="btn-undo-draw-point"
          @click="undoMission"
        >
          {{ messages.viewport.undoPoint }}
        </button>
        <button
          v-if="isDrawingVerticesTool"
          type="button"
          class="btn btn-sm btn-primary"
          data-testid="btn-finish-draw"
          @click="finishDrawing"
        >
          {{ messages.viewport.finish }}
        </button>
        <button type="button" class="btn btn-sm" data-testid="btn-cancel-draw" @click="setTool('select')">
          {{ messages.viewport.cancel }}
        </button>
      </template>
    </div>

    <!-- BOTTOM-LEFT HUD: Animated 3D Flight Simulation Playback & Live Telemetry -->
    <div class="hud-playback" data-testid="hud-playback">
      <div class="playback-controls">
        <button
          type="button"
          class="btn btn-sm btn-primary"
          :disabled="activeWaypoints.length < 2"
          data-testid="btn-sim-play"
          @click="toggleSimulationPlayback"
        >
          <AppIcon :name="simPlaying ? 'pause' : 'play'" :size="12" />
          <span>{{ simPlaying ? messages.viewport.pauseSim : messages.viewport.playSim }}</span>
        </button>
        <button
          type="button"
          class="btn btn-sm btn-icon"
          :disabled="activeWaypoints.length < 2"
          :title="messages.viewport.stopSim"
          :aria-label="messages.viewport.stopSim"
          data-testid="btn-sim-stop"
          @click="stopSimulation"
        >
          <AppIcon name="stop" :size="11" />
        </button>
        <input
          class="sim-slider"
          type="range"
          min="0"
          max="1000"
          :disabled="activeWaypoints.length < 2"
          :value="Math.round(simProgress * 1000)"
          :aria-label="messages.viewport.simScrubberAria"
          data-testid="slider-sim-progress"
          @input="onScrub"
        />
        <button
          type="button"
          class="btn btn-sm mono"
          :title="messages.viewport.simSpeedTitle"
          :aria-label="messages.viewport.simSpeedTitle"
          data-testid="btn-sim-speed"
          @click="cycleSimSpeed"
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

    <!-- BOTTOM-RIGHT HUD: Cursor Coordinates & Attribution -->
    <div class="hud-coords mono" data-testid="hud-coords">
      <template v-if="cursorReadout">
        <span>{{ cursorReadout.lng.toFixed(5) }}°, {{ cursorReadout.lat.toFixed(5) }}°</span>
        <span>{{ cursorReadout.alt.toFixed(1) }}m</span>
      </template>
      <template v-else>
        <span>{{ messages.viewport.datumFooter }}</span>
      </template>
    </div>
  </div>
</template>

<style scoped>
.viewport-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  width: 100%;
  overflow: hidden;
  background: var(--bg-app);
}

.cesium-mount {
  width: 100%;
  height: 100%;
}

.drop-overlay {
  position: absolute;
  inset: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border-radius: var(--radius-lg);
  border: 2px dashed var(--accent);
  background: var(--bg-hud);
  color: var(--accent);
  font-weight: 600;
  z-index: 30;
  pointer-events: none;
}

.hud-kpi-strip {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 11px;
  border-radius: var(--radius-md);
  background: var(--bg-hud);
  border: 1px solid var(--border-subtle);
  backdrop-filter: blur(10px);
  box-shadow: var(--shadow-sm);
  z-index: 10;
  max-width: calc(100% - 170px);
  overflow: hidden;
}

.kpi-cell {
  display: flex;
  flex-direction: column;
  line-height: 1.2;
}

.kpi-label {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.kpi-val {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary);
}

.hud-tool-rail {
  position: absolute;
  top: 10px;
  right: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 12;
}

.tool-group {
  display: flex;
  flex-direction: column;
  background: var(--bg-hud);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  backdrop-filter: blur(10px);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
}

.hud-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 34px;
  height: 30px;
  padding: 0 7px;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.hud-btn:last-child {
  border-bottom: none;
}

.hud-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.hud-btn.active {
  background: var(--accent-soft);
  color: var(--accent);
}

.hud-btn-label {
  font-size: 10px;
}

.hud-banner {
  position: absolute;
  top: 62px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  background: var(--bg-hud-solid);
  border: 1px solid var(--border-accent);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  font-weight: 500;
  z-index: 15;
  max-width: calc(100% - 24px);
}

.hud-playback {
  position: absolute;
  bottom: 10px;
  left: 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 9px;
  border-radius: var(--radius-md);
  background: var(--bg-hud);
  border: 1px solid var(--border-subtle);
  backdrop-filter: blur(10px);
  box-shadow: var(--shadow-sm);
  z-index: 10;
  max-width: calc(100% - 20px);
}

.playback-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sim-slider {
  width: 115px;
  accent-color: var(--accent);
  cursor: pointer;
}

.sim-slider:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.sim-telemetry {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 10.5px;
  color: var(--accent);
  padding-top: 3px;
  border-top: 1px solid var(--border-subtle);
}

.hud-coords {
  position: absolute;
  bottom: 10px;
  right: 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 9px;
  border-radius: var(--radius-sm);
  background: var(--bg-hud);
  border: 1px solid var(--border-subtle);
  backdrop-filter: blur(8px);
  font-size: 11px;
  color: var(--text-secondary);
  z-index: 10;
}

@media (max-width: 700px) {
  .hud-kpi-strip {
    top: 8px;
    left: 8px;
    gap: 8px;
    padding: 5px 8px;
    max-width: calc(100% - 70px);
  }
  .kpi-hide-xs {
    display: none;
  }
  .hud-tool-rail {
    top: 56px;
    right: 8px;
  }
  .hud-banner {
    top: 56px;
    left: 8px;
    right: 52px;
    transform: none;
    max-width: none;
    border-radius: var(--radius-md);
    padding: 6px 9px;
    flex-wrap: wrap;
    gap: 6px;
  }
  .banner-hint-text {
    flex: 1 1 100%;
    font-size: 11.5px;
    line-height: 1.35;
  }
  .hud-btn-label {
    display: none;
  }
  .hud-coords {
    display: none;
  }
  .sim-slider {
    width: 82px;
  }
}
</style>
