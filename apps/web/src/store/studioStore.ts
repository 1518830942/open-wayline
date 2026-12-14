import { ref, shallowRef, computed, watch, toRaw } from 'vue';
import {
  DRONE_CATALOG,
  getDroneProfile,
  computeCameraFrustum,
  computeAltitudeForGsd,
  computeGsdCm,
  countDistinctExecutableWaypoints,
  createSyntheticDemGrid,
  haversineDistanceM,
  bearingDeg,
  type CameraFrustum,
  type CompiledWayline,
  type DjiComplianceReport,
  type DroneProfile,
  type ElevationGrid,
  type GeoPoint2D,
  type GeoPoint3D,
  type HeightMode,
  type Mission,
  type MissionType,
  type NoFlyZone,
  type Waypoint,
  type WaypointAction,
  type WaypointActionType,
} from '@open-wayline/core';
import { WaylineWorkerClient, WorkerCancelledError } from '@open-wayline/worker';
import type { BasemapConfig, EditorTheme } from '@open-wayline/sdk/protocol';
import {
  getWaypointVisualAlt,
  type CursorReadout,
  type LoadedAssetItem,
  type MapInteractionTool,
  type SceneViewMode,
  type WaylineSceneController,
} from '../cesium/sceneController';
import type { EnuAxis } from '../cesium/enuGizmo';
import {
  DEMO_CAMPUS_CENTER,
  DEMO_CAMPUS_VOLUMES,
  DEMO_CORRIDOR_POLYLINE,
  DEMO_MAIN_TOWER,
  DEMO_NFZ_POLYGON,
  DEMO_PATROL_ROUTE,
  DEMO_SURVEY_POLYGON,
} from '../cesium/demoCampus';
import {
  createCampusPresetMission,
  getDeterministicPresetId,
} from '../data/sampleMissions';
import {
  clearAllMissionsFromDb,
  deleteMissionFromDb,
  loadAllMissionsFromDb,
  loadNfzsFromDb,
  saveMissionToDb,
  saveNfzsToDb,
} from '../data/indexedDb';
import {
  DEFAULT_SERVER_API_URL,
  ServerHttpError,
  checkServerHealth,
  fetchMissionByIdFromServer,
  fetchMissionsFromServer,
  saveMissionToServer,
} from '../data/serverSync';
import {
  cloneInspectVolumeFast,
  cloneMissionFast,
  cloneNfzListFast,
} from '../utils/missionClone';
import { locale, messages } from '../i18n';

export interface ToastMessage {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

export interface SimulationTelemetry {
  position: GeoPoint3D;
  altitudeM: number;
  speedMs: number;
  headingDeg: number;
  gimbalPitchDeg: number;
  distanceTraveledM: number;
  totalDistanceM: number;
  etaSec: number;
  photosTaken: number;
  currentWaypointIdx: number;
}

export type LeftTab = 'missions' | 'models' | 'nfz' | 'map';
export type BottomTab = 'safety' | 'profile' | 'table';

const THEME_STORAGE_KEY = 'openwayline:theme';
const MAX_UNDO_HISTORY = 40;

function detectInitialTheme(): EditorTheme {
  try {
    const urlTheme = new URLSearchParams(window.location.search).get('theme');
    if (urlTheme === 'dark' || urlTheme === 'light') return urlTheme;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  return 'dark';
}

function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 900;
}

function createWorkerClient(): WaylineWorkerClient {
  return new WaylineWorkerClient();
}

export const workerClient = createWorkerClient();

// ---- Core Reactive Studio State ----
export const theme = ref<EditorTheme>(detectInitialTheme());
export const isEmbedMode = ref<boolean>(
  typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('embed') === '1',
);

export const basemapConfig = ref<BasemapConfig>({ provider: 'offline-grid' });
export const sceneViewMode = ref<SceneViewMode>('3d');
export const showDemoCampus = ref<boolean>(true);
export const showGizmo = ref<boolean>(true);
export const showFov = ref<boolean>(true);
export const fpvActive = ref<boolean>(false);

function isCompactEmbedViewport(): boolean {
  return typeof window !== 'undefined' && isEmbedMode.value && window.innerWidth <= 1180;
}

export const leftDrawerOpen = ref<boolean>(!isNarrowViewport() && !isCompactEmbedViewport());
export const rightDrawerOpen = ref<boolean>(!isNarrowViewport());

let lastWasNarrow = isNarrowViewport();
let savedDesktopDrawers = {
  left: !isCompactEmbedViewport(),
  right: true,
};

export function syncDrawersToViewport(): void {
  const narrow = isNarrowViewport();
  if (narrow) {
    if (!lastWasNarrow) {
      savedDesktopDrawers = {
        left: leftDrawerOpen.value,
        right: rightDrawerOpen.value,
      };
      leftDrawerOpen.value = false;
      rightDrawerOpen.value = false;
    } else if (leftDrawerOpen.value && rightDrawerOpen.value) {
      leftDrawerOpen.value = false;
      rightDrawerOpen.value = false;
    }
  } else if (lastWasNarrow) {
    // Restore pre-narrow desktop drawer states when widening back past 900px
    leftDrawerOpen.value = savedDesktopDrawers.left;
    rightDrawerOpen.value = savedDesktopDrawers.right;
  }
  lastWasNarrow = narrow;
}

watch(leftDrawerOpen, (open) => {
  if (open && isNarrowViewport()) {
    rightDrawerOpen.value = false;
  }
});

watch(rightDrawerOpen, (open) => {
  if (open && isNarrowViewport()) {
    leftDrawerOpen.value = false;
  }
});

export const leftTab = ref<LeftTab>('missions');
export const bottomDrawerOpen = ref<boolean>(false);
export const bottomTab = ref<BottomTab>('safety');
export const kmzModalOpen = ref<boolean>(false);

export const mission = ref<Mission>(
  createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint')),
);
export const savedMissions = ref<Mission[]>([]);
export const serverMissions = ref<Mission[]>([]);
export const nfzs = ref<NoFlyZone[]>([]);
// MUST be shallowRef so Float32Array inside ElevationGrid is never wrapped in a Vue Proxy (prevents Worker DataCloneError)
export const elevationGrid = shallowRef<ElevationGrid | null>(null);
export const loadedAssets = ref<LoadedAssetItem[]>([]);

export const compiled = shallowRef<CompiledWayline | null>(null);
export const templateKml = ref<string>('');
export const waylinesWpml = ref<string>('');
export const kmzBytes = shallowRef<Uint8Array | null>(null);
export const djiStrictMode = ref<boolean>(false);
export const djiCompliance = shallowRef<DjiComplianceReport | null>(null);
export const isCompiling = ref<boolean>(false);

export const selectedWaypointIndex = ref<number | null>(0);
export const interactionTool = ref<MapInteractionTool>('select');
export const draftVertices = ref<GeoPoint2D[]>([]);
export const cursorReadout = ref<CursorReadout | null>(null);

function isActiveDrawingTool(tool: MapInteractionTool): boolean {
  return tool === 'drawPolygon' || tool === 'drawPolyline' || tool === 'drawNfz';
}

// Undo / Redo bounded history stack + continuous input coalescing state
const undoStack = shallowRef<Mission[]>([]);
const redoStack = shallowRef<Mission[]>([]);
export const canUndo = computed(
  () =>
    undoStack.value.length > 0 ||
    (isActiveDrawingTool(interactionTool.value) && draftVertices.value.length > 0),
);
export const canRedo = computed(() => redoStack.value.length > 0);

const UNDO_COALESCE_IDLE_MS = 900;
let lastKnownState: Mission = cloneMissionFast(mission.value);
let activeUndoSession: { key: string; timer: number | null } | null = null;
let dbWriteChain: Promise<void> = Promise.resolve();
let lastStagedDem: ElevationGrid | null | undefined = undefined;
let lastStagedNfzs: NoFlyZone[] | undefined = undefined;
let kmzArtifactsDirty = true;

function syncWorkerContextIfChanged(): void {
  const rawDem = elevationGrid.value ? toRaw(elevationGrid.value) : null;
  const rawNfzs = toRaw(nfzs.value);
  if (rawDem !== lastStagedDem || rawNfzs !== lastStagedNfzs) {
    lastStagedDem = rawDem;
    lastStagedNfzs = rawNfzs;
    workerClient.stageContext({
      elevationGrid: rawDem,
      noFlyZones: cloneNfzListFast(rawNfzs),
    });
  }
}

// Server sync state
export const serverUrl = ref<string>(DEFAULT_SERVER_API_URL);
export const serverSyncEnabled = ref<boolean>(false);
export const serverConnected = ref<boolean>(false);

// Flight simulation playback state
export const simPlaying = ref<boolean>(false);
export const simProgress = ref<number>(0);
export const simSpeedMultiplier = ref<number>(2);
export const simTelemetry = ref<SimulationTelemetry | null>(null);

// Notifications
export const toasts = ref<ToastMessage[]>([]);

// Scene controller & timers
let sceneCtrl: WaylineSceneController | null = null;
let compileDebounceTimer: number | null = null;
let saveDebounceTimer: number | null = null;
let flyToMissionTimer: number | null = null;
let compileGeneration = 0;
let simRafId: number | null = null;
let simLastFrameTime = 0;

// Cached cumulative path distances per compiled waypoints array (eliminates O(N) Haversine every rAF frame)
const cumDistCache = new WeakMap<Waypoint[], number[]>();

// External bridge notification hook
type StudioObserver = {
  onMissionCompiled?: (m: Mission, c: CompiledWayline) => void;
  onSaveRequested?: (m: Mission, kmz: Uint8Array | null) => void;
};
let bridgeObserver: StudioObserver | null = null;

export function setBridgeObserver(observer: StudioObserver | null): void {
  bridgeObserver = observer;
}

export const droneCatalog = computed<DroneProfile[]>(() => [...DRONE_CATALOG]);
export const activeDrone = computed<DroneProfile>(() => getDroneProfile(mission.value.droneId));

export const activeWaypoints = computed<Waypoint[]>(() => {
  return compiled.value?.waypoints ?? mission.value.waypoints;
});

export const executableWaypointCount = computed<number>(() =>
  countDistinctExecutableWaypoints(activeWaypoints.value, mission.value.config.heightMode),
);

export const canExportKmz = computed<boolean>(
  () =>
    countDistinctExecutableWaypoints(activeWaypoints.value, mission.value.config.heightMode, 2) >=
    2,
);

export const selectedWaypoint = computed<Waypoint | null>(() => {
  const idx = selectedWaypointIndex.value;
  if (idx === null) return null;
  const list = activeWaypoints.value;
  return idx >= 0 && idx < list.length ? list[idx]! : null;
});

export const activeFrustum = computed<CameraFrustum | null>(() => {
  if (!showFov.value || fpvActive.value) return null;
  const wp = selectedWaypoint.value;
  if (!wp) return null;
  const drone = activeDrone.value;
  const yaw = wp.headingDeg ?? 0;
  const pitch = wp.gimbalPitchDeg ?? -45;
  const zoomAction = wp.actions.find((a) => a.type === 'zoom' && a.zoomRatio);
  const zoomRatio = zoomAction?.zoomRatio ?? 1;
  const visualAlt = getWaypointVisualAlt(wp, mission.value.config.heightMode);
  return computeCameraFrustum(
    { lng: wp.lng, lat: wp.lat, alt: visualAlt },
    yaw,
    pitch,
    drone.camera,
    {
      zoomRatio,
      groundElevationM: wp.groundAlt ?? 0,
    },
  );
});

function computeCurrentOpticalVfovDeg(): number {
  const drone = activeDrone.value;
  const wp = selectedWaypoint.value;
  const zoomAction = wp?.actions.find((a) => a.type === 'zoom' && a.zoomRatio);
  const zoomRatio = Math.max(1, zoomAction?.zoomRatio ?? 1);
  const focal = Math.max(1, drone.camera.focalLengthMm * zoomRatio);
  const vfov = 2 * Math.atan(drone.camera.sensorHeightMm / (2 * focal)) * (180 / Math.PI);
  return Math.max(20, Math.min(110, Number.isFinite(vfov) ? vfov : 48));
}

export function pushToast(kind: ToastMessage['kind'], text: string, ttlMs = 3600): void {
  const id = `t_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  toasts.value = [...toasts.value.slice(-3), { id, kind, text }];
  globalThis.setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, ttlMs);
}

// ---- Undo / Redo (Discrete + Coalesced Continuous Input Support) ----
function clearActiveUndoTimerOnly(): void {
  if (activeUndoSession) {
    if (activeUndoSession.timer !== null) {
      globalThis.clearTimeout(activeUndoSession.timer);
    }
    activeUndoSession = null;
  }
}

export function endCoalescedUndo(): void {
  clearActiveUndoTimerOnly();
  lastKnownState = cloneMissionFast(mission.value);
}

export function commitUndoSnapshot(): void {
  clearActiveUndoTimerOnly();
  const snap = cloneMissionFast(mission.value);
  const next = [...undoStack.value, snap];
  if (next.length > MAX_UNDO_HISTORY) {
    next.shift();
  }
  undoStack.value = next;
  redoStack.value = [];
  lastKnownState = cloneMissionFast(mission.value);
}

/**
 * Opens or continues a coalesced undo session for `key` (range sliders, number/text typing).
 * Pushes `lastKnownState` (exact pre-mutation Mission state, even after Vue `v-model` updates)
 * once on the first event of the session and coalesces subsequent events on the same `key`.
 */
export function beginCoalescedUndo(key: string): void {
  if (!activeUndoSession || activeUndoSession.key !== key) {
    clearActiveUndoTimerOnly();
    const next = [...undoStack.value, cloneMissionFast(lastKnownState)];
    if (next.length > MAX_UNDO_HISTORY) {
      next.shift();
    }
    undoStack.value = next;
    redoStack.value = [];
  } else if (activeUndoSession.timer !== null) {
    globalThis.clearTimeout(activeUndoSession.timer);
  }
  const timer = globalThis.setTimeout(() => {
    activeUndoSession = null;
  }, UNDO_COALESCE_IDLE_MS) as unknown as number;
  activeUndoSession = { key, timer };
}

export function recordCoalescedEdit(key: string, immediate = false): void {
  beginCoalescedUndo(key);
  scheduleCompile(immediate);
}

/**
 * Records a single undo snapshot using `lastKnownState` for `v-model` selects & switch toggles,
 * then triggers compilation and refreshes `lastKnownState`.
 */
export function recordDiscreteEdit(immediate = true): void {
  clearActiveUndoTimerOnly();
  const next = [...undoStack.value, cloneMissionFast(lastKnownState)];
  if (next.length > MAX_UNDO_HISTORY) {
    next.shift();
  }
  undoStack.value = next;
  redoStack.value = [];
  scheduleCompile(immediate);
}

export function clearUndoHistory(): void {
  clearActiveUndoTimerOnly();
  undoStack.value = [];
  redoStack.value = [];
  lastKnownState = cloneMissionFast(mission.value);
}

let dragSnapshotCommitted = false;

/**
 * Cancels any active 3D ENU gizmo drag (R3-02). When `revertIfCommitted` is true (e.g. `Escape`),
 * restores the pre-drag mission snapshot from `undoStack` without polluting `redoStack`.
 */
export function cancelActiveGizmoDrag(revertIfCommitted = false): boolean {
  const wasSceneDragging = sceneCtrl?.cancelGizmoDrag() ?? false;
  const hadDragSnapshot = dragSnapshotCommitted;
  dragSnapshotCommitted = false;
  if (!wasSceneDragging && !hadDragSnapshot) {
    return false;
  }
  if (revertIfCommitted && hadDragSnapshot && undoStack.value.length > 0) {
    clearActiveUndoTimerOnly();
    const nextUndo = [...undoStack.value];
    const prev = nextUndo.pop()!;
    undoStack.value = nextUndo;
    mission.value = prev;
    lastKnownState = cloneMissionFast(prev);
    scheduleCompile(true);
    pushToast('info', messages.value.toast.gizmoDragCancelled, 2000);
  }
  return true;
}

export function undoMission(): boolean {
  // Always terminate any active 3D ENU gizmo drag first so subsequent mouseup cannot overwrite Undo (R3-02)
  sceneCtrl?.cancelGizmoDrag();
  dragSnapshotCommitted = false;

  // When actively drawing a polygon/polyline/NFZ with placed vertices, pop ONLY the last vertex (R3-05)
  if (isActiveDrawingTool(interactionTool.value) && draftVertices.value.length > 0) {
    const nextVertices = draftVertices.value.slice(0, -1);
    draftVertices.value = nextVertices;
    sceneCtrl?.renderDraftVertices(nextVertices, interactionTool.value !== 'drawPolyline');
    pushToast('info', messages.value.toast.draftVertexUndone, 1800);
    return true;
  }

  if (undoStack.value.length === 0) return false;
  clearActiveUndoTimerOnly();
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  const nextUndo = [...undoStack.value];
  const prev = nextUndo.pop()!;
  undoStack.value = nextUndo;
  redoStack.value = [
    ...redoStack.value.slice(-(MAX_UNDO_HISTORY - 1)),
    cloneMissionFast(mission.value),
  ];
  mission.value = prev;
  lastKnownState = cloneMissionFast(prev);
  scheduleCompile(true);
  pushToast('info', messages.value.toast.undone, 2200);
  return true;
}

export function redoMission(): boolean {
  if (redoStack.value.length === 0) return false;
  sceneCtrl?.cancelGizmoDrag();
  dragSnapshotCommitted = false;
  clearActiveUndoTimerOnly();
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  const nextRedo = [...redoStack.value];
  const nextState = nextRedo.pop()!;
  redoStack.value = nextRedo;
  undoStack.value = [
    ...undoStack.value.slice(-(MAX_UNDO_HISTORY - 1)),
    cloneMissionFast(mission.value),
  ];
  mission.value = nextState;
  lastKnownState = cloneMissionFast(nextState);
  scheduleCompile(true);
  pushToast('info', messages.value.toast.redone, 2200);
  return true;
}

function cancelPendingFlyTo(): void {
  if (flyToMissionTimer !== null) {
    globalThis.clearTimeout(flyToMissionTimer);
    flyToMissionTimer = null;
  }
}

export function applyTheme(next: EditorTheme): void {
  theme.value = next;
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore
  }
  sceneCtrl?.setTheme(next);
}

export function toggleTheme(): void {
  applyTheme(theme.value === 'dark' ? 'light' : 'dark');
}

export function setBasemap(config: BasemapConfig): void {
  basemapConfig.value = { ...config };
  sceneCtrl?.setBasemap(config);
}

export function toggleDemoCampus(next?: boolean): void {
  showDemoCampus.value = next ?? !showDemoCampus.value;
  sceneCtrl?.setDemoCampusVisible(showDemoCampus.value);
}

export function toggleGizmo(next?: boolean): void {
  showGizmo.value = next ?? !showGizmo.value;
  sceneCtrl?.setGizmoVisible(showGizmo.value);
}

export function toggleFov(next?: boolean): void {
  showFov.value = next ?? !showFov.value;
  sceneCtrl?.setFovVisible(showFov.value);
  sceneCtrl?.renderFrustum(activeFrustum.value);
}

export function setSceneViewMode(mode: SceneViewMode): void {
  cancelPendingFlyTo();
  if (fpvActive.value) {
    fpvActive.value = false;
    sceneCtrl?.exitFpvView();
  }
  sceneViewMode.value = mode;
  sceneCtrl?.setSceneMode(mode);
}

export function toggleFpv(): void {
  cancelPendingFlyTo();
  if (fpvActive.value) {
    fpvActive.value = false;
    sceneCtrl?.exitFpvView();
    sceneCtrl?.renderFrustum(activeFrustum.value);
    return;
  }
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  const vfov = computeCurrentOpticalVfovDeg();
  // If Flight Simulation is actively playing or scrubbed, lock FPV directly onto live simulated drone pose!
  if (simTelemetry.value && (simPlaying.value || simProgress.value > 0)) {
    fpvActive.value = true;
    sceneViewMode.value = '3d';
    sceneCtrl?.enterFpvPose(
      simTelemetry.value.position,
      simTelemetry.value.headingDeg,
      simTelemetry.value.gimbalPitchDeg,
      vfov,
    );
    return;
  }
  const wp = selectedWaypoint.value ?? activeWaypoints.value[0] ?? null;
  if (!wp) return;
  if (selectedWaypointIndex.value === null) {
    selectedWaypointIndex.value = 0;
  }
  fpvActive.value = true;
  sceneViewMode.value = '3d';
  sceneCtrl?.enterFpvView(wp, vfov, mission.value.config.heightMode);
}

export function exitFpvIfActive(): boolean {
  if (!fpvActive.value) return false;
  toggleFpv();
  return true;
}

export function setTool(tool: MapInteractionTool): void {
  cancelActiveGizmoDrag(false);
  interactionTool.value = tool;
  draftVertices.value = [];
  sceneCtrl?.setInteractionTool(tool);
  sceneCtrl?.renderDraftVertices([], false);
}

export function registerSceneController(ctrl: WaylineSceneController | null): void {
  sceneCtrl = ctrl;
  if (ctrl) {
    ctrl.setTheme(theme.value);
    ctrl.setBasemap(basemapConfig.value);
    ctrl.setDemoCampusVisible(showDemoCampus.value);
    ctrl.setGizmoVisible(showGizmo.value);
    ctrl.setFovVisible(showFov.value);
    ctrl.setInteractionTool(interactionTool.value);
    ctrl.renderNoFlyZones(nfzs.value);
    syncSceneVisuals();
  }
}

export function getSceneController(): WaylineSceneController | null {
  return sceneCtrl;
}

function getErrorWaypointSet(): Set<number> {
  const set = new Set<number>();
  const issues = compiled.value?.safety.issues ?? [];
  for (const issue of issues) {
    if (issue.severity === 'error' && typeof issue.waypointIndex === 'number') {
      set.add(issue.waypointIndex);
    }
  }
  return set;
}

export function syncSceneVisuals(): void {
  if (!sceneCtrl) return;
  sceneCtrl.renderMission(
    mission.value,
    compiled.value,
    selectedWaypointIndex.value,
    getErrorWaypointSet(),
  );
  sceneCtrl.renderFrustum(activeFrustum.value);
  if (fpvActive.value) {
    const vfov = computeCurrentOpticalVfovDeg();
    if (simTelemetry.value && (simPlaying.value || simProgress.value > 0)) {
      sceneCtrl.updateFpvPose(
        simTelemetry.value.position,
        simTelemetry.value.headingDeg,
        simTelemetry.value.gimbalPitchDeg,
        vfov,
      );
    } else if (selectedWaypoint.value) {
      sceneCtrl.enterFpvView(
        selectedWaypoint.value,
        vfov,
        mission.value.config.heightMode,
      );
    }
  }
}

/**
 * Plans (or compiles when KMZ Inspector is open / tiny waypoint mission) the active mission
 * asynchronously in the Web Worker with Single-In-Flight gating and cached DEM/NFZ context.
 */
export async function compileCurrentMission(): Promise<void> {
  const gen = ++compileGeneration;
  isCompiling.value = true;

  syncWorkerContextIfChanged();
  const snapshot: Mission = cloneMissionFast(mission.value);
  const needImmediateKmz =
    kmzModalOpen.value ||
    (snapshot.type === 'waypoint' && snapshot.waypoints.length <= 12);

  try {
    let nextCompiled: CompiledWayline;
    if (needImmediateKmz) {
      const result = await workerClient.compileKmz(
        snapshot,
        { djiStrictMode: djiStrictMode.value },
        { useCachedContext: true },
      );
      if (gen !== compileGeneration) return;
      nextCompiled = result.compiled;
      compiled.value = result.compiled;
      templateKml.value = result.templateKml;
      waylinesWpml.value = result.waylinesWpml;
      kmzBytes.value = result.kmzBytes;
      djiCompliance.value = result.djiCompliance;
      kmzArtifactsDirty = false;
    } else {
      const planned = await workerClient.plan(
        snapshot,
        undefined,
        { useCachedContext: true },
      );
      if (gen !== compileGeneration) return;
      nextCompiled = planned;
      compiled.value = planned;
      kmzArtifactsDirty = true;
      kmzBytes.value = null;
      templateKml.value = '';
      waylinesWpml.value = '';
      djiCompliance.value = null;
    }

    const wpCount = nextCompiled.waypoints.length;
    if (
      wpCount < 2 &&
      (simPlaying.value || simProgress.value > 0 || simTelemetry.value !== null)
    ) {
      stopSimulation();
    }
    if (wpCount === 0) {
      selectedWaypointIndex.value = null;
    } else if (
      selectedWaypointIndex.value === null ||
      selectedWaypointIndex.value >= wpCount
    ) {
      selectedWaypointIndex.value = 0;
    }

    syncSceneVisuals();
    bridgeObserver?.onMissionCompiled?.(snapshot, nextCompiled);
  } catch (err) {
    if (err instanceof WorkerCancelledError) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('cancel') && !msg.toLowerCase().includes('supersed')) {
      console.error('[OpenWayline] Compile error:', err);
    }
  } finally {
    if (gen === compileGeneration) {
      isCompiling.value = false;
    }
  }
}

export async function materializeKmzArtifacts(): Promise<void> {
  if (!kmzArtifactsDirty && kmzBytes.value && templateKml.value) return;
  const gen = ++compileGeneration;
  isCompiling.value = true;

  syncWorkerContextIfChanged();
  const snapshot: Mission = cloneMissionFast(mission.value);

  try {
    const result = await workerClient.compileKmz(
      snapshot,
      { djiStrictMode: djiStrictMode.value },
      { useCachedContext: true },
    );
    if (gen !== compileGeneration) return;
    compiled.value = result.compiled;
    templateKml.value = result.templateKml;
    waylinesWpml.value = result.waylinesWpml;
    kmzBytes.value = result.kmzBytes;
    djiCompliance.value = result.djiCompliance;
    kmzArtifactsDirty = false;
  } catch (err) {
    if (err instanceof WorkerCancelledError) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('cancel') && !msg.toLowerCase().includes('supersed')) {
      console.error('[OpenWayline] KMZ materialization error:', err);
    }
  } finally {
    if (gen === compileGeneration) {
      isCompiling.value = false;
    }
  }
}

export function scheduleCompile(immediate = false): void {
  if (compileDebounceTimer !== null) {
    globalThis.clearTimeout(compileDebounceTimer);
    compileDebounceTimer = null;
  }
  mission.value.updatedAt = new Date().toISOString();
  lastKnownState = cloneMissionFast(mission.value);
  scheduleAutoSave();
  if (immediate) {
    void compileCurrentMission();
    return;
  }
  compileDebounceTimer = globalThis.setTimeout(() => {
    compileDebounceTimer = null;
    void compileCurrentMission();
  }, 16) as unknown as number;
}

function upsertSavedMissionSync(snap: Mission): void {
  const existingIdx = savedMissions.value.findIndex((m) => m.id === snap.id);
  if (existingIdx >= 0) {
    const next = [...savedMissions.value];
    next.splice(existingIdx, 1);
    savedMissions.value = [snap, ...next];
  } else {
    savedMissions.value = [snap, ...savedMissions.value];
  }
}

function persistMissionSnapshotLocally(target: Mission): Promise<void> {
  const snap = cloneMissionFast(target);
  upsertSavedMissionSync(snap);
  dbWriteChain = dbWriteChain
    .then(() => saveMissionToDb(snap))
    .catch(() => {
      // ignore storage errors
    });
  return dbWriteChain;
}

function scheduleAutoSave(): void {
  if (saveDebounceTimer !== null) {
    globalThis.clearTimeout(saveDebounceTimer);
  }
  saveDebounceTimer = globalThis.setTimeout(() => {
    saveDebounceTimer = null;
    void persistMissionSnapshotLocally(mission.value);
  }, 450) as unknown as number;
}

/**
 * Flushes any pending `<450ms` debounced auto-save for the outgoing mission synchronously
 * into `savedMissions` and sequentially into IndexedDB before swapping `mission.value`.
 */
export function flushPendingAutoSave(): Promise<void> {
  if (saveDebounceTimer !== null) {
    globalThis.clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
    return persistMissionSnapshotLocally(mission.value);
  }
  return dbWriteChain;
}

export async function persistCurrentMissionLocally(): Promise<void> {
  if (saveDebounceTimer !== null) {
    globalThis.clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  await persistMissionSnapshotLocally(mission.value);
}

export async function initStudio(): Promise<void> {
  applyTheme(theme.value);
  const initialCompile = compileCurrentMission();

  // Non-blocking loopback health probe so live server badge reflects Connected immediately when running
  if (
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname)
  ) {
    void probeLocalServer();
  }

  const [storedMissions, storedNfzs] = await Promise.all([
    loadAllMissionsFromDb(),
    loadNfzsFromDb(),
  ]);
  nfzs.value = storedNfzs;
  sceneCtrl?.renderNoFlyZones(storedNfzs);

  if (storedMissions.length > 0) {
    savedMissions.value = storedMissions;
    mission.value = cloneMissionFast(storedMissions[0]!);
    lastKnownState = cloneMissionFast(mission.value);
    await compileCurrentMission();
  } else {
    lastKnownState = cloneMissionFast(mission.value);
    void persistCurrentMissionLocally();
    if (storedNfzs.length > 0) {
      await compileCurrentMission();
    } else {
      await initialCompile;
    }
  }
}

export function loadMissionIntoEditor(
  nextMission: Mission,
  fly = true,
  recordUndo = false,
  persistImmediately = false,
): void {
  // Flush pending <450ms auto-save for outgoing mission BEFORE replacing mission.value (R1-UX-04)
  if (mission.value.id !== nextMission.id) {
    void flushPendingAutoSave();
  } else if (saveDebounceTimer !== null) {
    globalThis.clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }

  if (recordUndo) {
    commitUndoSnapshot();
  } else {
    clearActiveUndoTimerOnly();
  }
  stopSimulation();
  cancelPendingFlyTo();
  if (fpvActive.value) {
    fpvActive.value = false;
    sceneCtrl?.exitFpvView();
  }
  setTool('select');
  mission.value = cloneMissionFast(nextMission);
  lastKnownState = cloneMissionFast(mission.value);
  selectedWaypointIndex.value = 0;
  scheduleCompile(true);
  if (persistImmediately) {
    void persistCurrentMissionLocally();
  }
  if (fly) {
    flyToMissionTimer = globalThis.setTimeout(() => {
      flyToMissionTimer = null;
      if (!fpvActive.value) {
        sceneCtrl?.flyToMission(activeWaypoints.value, mission.value.config.heightMode);
      }
    }, 180) as unknown as number;
  }
}

export function switchMissionMode(nextType: MissionType): void {
  if (mission.value.type === nextType) return;
  const preset = createCampusPresetMission(nextType, mission.value.droneId, mission.value.id);
  preset.createdAt = mission.value.createdAt;
  preset.config.heightMode = mission.value.config.heightMode;
  loadMissionIntoEditor(preset, true, true);
}

/**
 * Loads a 1-click Demo Campus preset using a deterministic preset ID (`preset_campus_<type>`)
 * so clicking presets never floods IndexedDB with duplicate rows while preserving user missions (R1-UX-07).
 */
export function loadCampusSample(type: MissionType): void {
  const sample = createCampusPresetMission(
    type,
    mission.value.droneId,
    getDeterministicPresetId(type),
  );
  loadMissionIntoEditor(sample, true, true, true);
}

export function createNewMission(type: MissionType = 'waypoint'): void {
  const uniqueId = `mission_user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const fresh = createCampusPresetMission(type, mission.value.droneId, uniqueId);
  const num = savedMissions.value.length + 1;
  fresh.name = locale.value === 'zh' ? `新建航线任务 ${num}` : `Mission ${num}`;
  loadMissionIntoEditor(fresh, true, true, true);
  pushToast('success', messages.value.toast.missionSaved);
}

export async function clearInactiveSavedMissions(): Promise<void> {
  if (saveDebounceTimer !== null) {
    globalThis.clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  const activeSnap = cloneMissionFast(mission.value);
  savedMissions.value = [activeSnap];
  await clearAllMissionsFromDb();
  await saveMissionToDb(activeSnap);
  pushToast('info', messages.value.toast.savedCleared, 2400);
}

export async function removeSavedMission(id: string): Promise<void> {
  await deleteMissionFromDb(id);
  savedMissions.value = savedMissions.value.filter((m) => m.id !== id);
  if (mission.value.id === id) {
    if (savedMissions.value.length > 0) {
      loadMissionIntoEditor(savedMissions.value[0]!, false);
    } else {
      createNewMission('waypoint');
    }
  }
}

// ---- Waypoint Manipulation & ENU Dragging ----
export function selectWaypoint(index: number | null): void {
  if (index !== selectedWaypointIndex.value) {
    cancelActiveGizmoDrag(false);
  }
  selectedWaypointIndex.value = index;
  // Incremental highlight + gizmo move WITHOUT full entity removeAll() rebuild!
  sceneCtrl?.updateSelectedWaypointVisual(index);
  if (fpvActive.value && !simPlaying.value && selectedWaypoint.value) {
    sceneCtrl?.enterFpvView(
      selectedWaypoint.value,
      computeCurrentOpticalVfovDeg(),
      mission.value.config.heightMode,
    );
  }
}

export function addWaypointAt(pos: GeoPoint3D): void {
  commitUndoSnapshot();
  if (mission.value.type !== 'waypoint') {
    const preset = createCampusPresetMission('waypoint', mission.value.droneId, mission.value.id);
    preset.createdAt = mission.value.createdAt;
    preset.config.heightMode = mission.value.config.heightMode;
    stopSimulation();
    cancelActiveGizmoDrag(false);
    cancelPendingFlyTo();
    mission.value = cloneMissionFast(preset);
  }
  const idx = mission.value.waypoints.length;
  const alt = pos.alt > 5 ? Number((pos.alt + 12).toFixed(1)) : mission.value.config.globalAltitudeM;
  const wp: Waypoint = {
    id: `wp_${Date.now().toString(36)}_${idx}`,
    index: idx,
    lng: pos.lng,
    lat: pos.lat,
    alt,
    speedMs: mission.value.config.globalSpeedMs,
    headingDeg: 0,
    headingMode: mission.value.config.globalHeadingMode,
    gimbalPitchDeg: -25,
    turnMode: mission.value.config.globalTurnMode,
    actions: [{ id: `act_${Date.now().toString(36)}`, type: 'takePhoto' }],
  };
  mission.value.waypoints = [...mission.value.waypoints, wp];
  selectedWaypointIndex.value = idx;
  scheduleCompile(true);
}

export function updateWaypointAt(
  index: number,
  patch: Partial<Waypoint>,
  immediate = false,
  undoMode?: { coalescedKey?: string; discrete?: boolean },
): void {
  if (mission.value.type !== 'waypoint') return;
  if (index < 0 || index >= mission.value.waypoints.length) return;
  if (undoMode?.discrete) {
    commitUndoSnapshot();
  } else if (undoMode?.coalescedKey) {
    beginCoalescedUndo(undoMode.coalescedKey);
  }
  const next = [...mission.value.waypoints];
  next[index] = { ...next[index]!, ...patch };
  mission.value.waypoints = next;
  scheduleCompile(immediate);
}

export function handleWaypointEnuDrag(
  index: number,
  pos: GeoPoint3D,
  axis: EnuAxis,
  isFinal: boolean,
): void {
  if (!dragSnapshotCommitted) {
    commitUndoSnapshot();
    dragSnapshotCommitted = true;
  }
  if (isFinal) {
    dragSnapshotCommitted = false;
  }

  const heightMode = mission.value.config.heightMode;
  const curWp = activeWaypoints.value[index];
  const groundOffset =
    (heightMode === 'aboveGroundLevel' || heightMode === 'realTimeFollowSurface') &&
    curWp?.groundAlt
      ? curWp.groundAlt
      : 0;
  const logicalAlt = Math.max(2, Number((pos.alt - groundOffset).toFixed(1)));

  if (mission.value.type === 'waypoint') {
    updateWaypointAt(
      index,
      {
        lng: Number(pos.lng.toFixed(7)),
        lat: Number(pos.lat.toFixed(7)),
        alt: logicalAlt,
      },
      isFinal,
    );
    return;
  }

  // Parametric altitude modes: Blue (U) axis updates the mode's real altitude parameter without snapping back!
  if (axis === 'up') {
    const clampedAlt = Math.max(15, Math.min(450, Math.round(logicalAlt)));
    if ((mission.value.type === 'mapping2d' || mission.value.type === 'mapping3d') && mission.value.areaParams) {
      mission.value.areaParams.altitudeM = clampedAlt;
      mission.value.config.globalAltitudeM = clampedAlt;
      scheduleCompile(isFinal);
    } else if (mission.value.type === 'mappingStrip' && mission.value.stripParams) {
      mission.value.stripParams.altitudeM = clampedAlt;
      mission.value.config.globalAltitudeM = clampedAlt;
      scheduleCompile(isFinal);
    } else if (mission.value.type === 'targetDetection' && mission.value.patrolParams) {
      mission.value.patrolParams.altitudeM = clampedAlt;
      mission.value.config.globalAltitudeM = clampedAlt;
      scheduleCompile(isFinal);
    }
  }
}

export function reorderWaypoint(index: number, delta: -1 | 1): void {
  cancelActiveGizmoDrag(false);
  const target = index + delta;
  const list = [...mission.value.waypoints];
  if (target < 0 || target >= list.length) return;
  commitUndoSnapshot();
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item!);
  mission.value.waypoints = list.map((wp, i) => (wp.index === i ? wp : { ...wp, index: i }));
  selectedWaypointIndex.value = target;
  scheduleCompile(true);
}

export function deleteWaypoint(index: number): void {
  cancelActiveGizmoDrag(false);
  if (index < 0 || index >= mission.value.waypoints.length) return;
  commitUndoSnapshot();
  const list = mission.value.waypoints
    .filter((_, i) => i !== index)
    .map((wp, i) => (wp.index === i ? wp : { ...wp, index: i }));
  mission.value.waypoints = list;
  selectedWaypointIndex.value = list.length > 0 ? Math.min(index, list.length - 1) : null;
  scheduleCompile(true);
}

export function deleteSelectedWaypoint(): boolean {
  if (mission.value.type !== 'waypoint') return false;
  const idx = selectedWaypointIndex.value;
  if (idx === null || idx < 0 || idx >= mission.value.waypoints.length) return false;
  deleteWaypoint(idx);
  pushToast('info', messages.value.toast.wpDeleted, 2500);
  return true;
}

export function addWaypointAction(wpIndex: number, type: WaypointActionType): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
  commitUndoSnapshot();
  const action: WaypointAction = {
    id: `act_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 5)}`,
    type,
    ...(type === 'takePhoto' ? { fileSuffix: `shot_${wp.actions.length + 1}` } : {}),
    ...(type === 'gimbalRotate' ? { gimbalPitchDeg: -45 } : {}),
    ...(type === 'orientedShoot'
      ? { gimbalPitchDeg: wp.gimbalPitchDeg ?? -20, aircraftHeadingDeg: wp.headingDeg ?? 0 }
      : {}),
    ...(type === 'zoom' ? { zoomRatio: 2 } : {}),
    ...(type === 'hover' ? { hoverTimeSec: 3 } : {}),
    ...(type === 'rotateYaw' ? { aircraftHeadingDeg: 90 } : {}),
    ...(type === 'panoShot' ? { panoMode: 'panoShot_360' as const } : {}),
  };
  updateWaypointAt(wpIndex, { actions: [...wp.actions, action] }, true);
}

export function updateWaypointAction(
  wpIndex: number,
  actionId: string,
  patch: Partial<WaypointAction>,
  undoMode?: { coalescedKey?: string; discrete?: boolean },
): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
  if (undoMode?.discrete) {
    commitUndoSnapshot();
  } else if (undoMode?.coalescedKey) {
    beginCoalescedUndo(undoMode.coalescedKey);
  }
  const nextActions = wp.actions.map((a) => (a.id === actionId ? { ...a, ...patch } : a));
  updateWaypointAt(wpIndex, { actions: nextActions }, Boolean(undoMode?.discrete));
}

export function removeWaypointAction(wpIndex: number, actionId: string): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
  commitUndoSnapshot();
  updateWaypointAt(
    wpIndex,
    { actions: wp.actions.filter((a) => a.id !== actionId) },
    true,
  );
}

// ---- Interactive Map Drawing Handlers ----
export function handleMapClick(pos: GeoPoint3D): void {
  const tool = interactionTool.value;
  if (tool === 'addWaypoint') {
    addWaypointAt(pos);
    return;
  }
  if (tool === 'pickCenter') {
    if (mission.value.solidParams) {
      commitUndoSnapshot();
      mission.value.solidParams.center = { lng: pos.lng, lat: pos.lat };
      setTool('select');
      scheduleCompile(true);
    }
    return;
  }
  if (tool === 'drawPolygon' || tool === 'drawPolyline' || tool === 'drawNfz') {
    draftVertices.value = [...draftVertices.value, { lng: pos.lng, lat: pos.lat }];
    sceneCtrl?.renderDraftVertices(draftVertices.value, tool !== 'drawPolyline');
  }
}

export function finishDrawing(): boolean {
  const tool = interactionTool.value;
  const pts = [...draftVertices.value];
  const needsPoly = tool === 'drawPolygon' || tool === 'drawNfz';
  const minPts = needsPoly ? 3 : 2;

  if (pts.length < minPts) {
    pushToast(
      'warning',
      needsPoly ? messages.value.toast.drawNeedMorePolygon : messages.value.toast.drawNeedMorePolyline,
    );
    return false;
  }

  if (tool === 'drawPolygon') {
    commitUndoSnapshot();
    if ((mission.value.type === 'mapping2d' || mission.value.type === 'mapping3d') && mission.value.areaParams) {
      mission.value.areaParams.polygon = pts;
      scheduleCompile(true);
    } else if (mission.value.type === 'targetDetection' && mission.value.patrolParams) {
      mission.value.patrolParams.mode = 'area';
      mission.value.patrolParams.polygon = pts;
      scheduleCompile(true);
    }
  } else if (tool === 'drawPolyline') {
    commitUndoSnapshot();
    if (mission.value.type === 'mappingStrip' && mission.value.stripParams) {
      mission.value.stripParams.polyline = pts;
      scheduleCompile(true);
    } else if (mission.value.type === 'facade' && mission.value.facadeParams) {
      mission.value.facadeParams.baseline = pts;
      scheduleCompile(true);
    } else if (mission.value.type === 'targetDetection' && mission.value.patrolParams) {
      mission.value.patrolParams.mode = 'route';
      mission.value.patrolParams.route = pts;
      scheduleCompile(true);
    }
  } else if (tool === 'drawNfz') {
    const idx = nfzs.value.length + 1;
    const newZone: NoFlyZone = {
      id: `nfz_${Date.now().toString(36)}`,
      name: locale.value === 'zh' ? `禁飞区 ${idx}` : `NFZ Zone ${idx}`,
      polygon: pts,
      minAltM: 0,
      maxAltM: 150,
      severity: 'prohibited',
      source: 'manual-draw',
    };
    setNoFlyZones([...nfzs.value, newZone]);
  }
  setTool('select');
  return true;
}

/**
 * Consistent draw toggle across RightInspector and LeftSidebar:
 * - If not active -> enters tool mode.
 * - If active with 0 vertices -> cancels cleanly back to 'select'.
 * - If active with vertices -> finishes drawing (or warns if < min vertices).
 */
export function toggleDrawingTool(tool: 'drawPolygon' | 'drawPolyline' | 'drawNfz'): void {
  if (interactionTool.value === tool) {
    if (draftVertices.value.length === 0) {
      setTool('select');
    } else {
      finishDrawing();
    }
    return;
  }
  setTool(tool);
  if (isNarrowViewport()) {
    leftDrawerOpen.value = false;
    rightDrawerOpen.value = false;
  }
}

// ---- Quick Campus Snaps for Mode Panels ----
export function applyDemoGeometryForActiveMode(): void {
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  commitUndoSnapshot();
  const t = mission.value.type;
  if ((t === 'mapping2d' || t === 'mapping3d') && mission.value.areaParams) {
    mission.value.areaParams.polygon = DEMO_SURVEY_POLYGON.map((p) => ({ ...p }));
  } else if (t === 'mappingStrip' && mission.value.stripParams) {
    mission.value.stripParams.polyline = DEMO_CORRIDOR_POLYLINE.map((p) => ({ ...p }));
  } else if (t === 'facade' && mission.value.facadeParams) {
    mission.value.facadeParams.baseline = DEMO_MAIN_TOWER.southFacadeBaseline.map((p) => ({ ...p }));
  } else if ((t === 'mappingPrism' || t === 'mappingCylinder') && mission.value.solidParams) {
    mission.value.solidParams.center = { ...DEMO_MAIN_TOWER.center };
    if (t === 'mappingPrism') {
      mission.value.solidParams.footprint = DEMO_MAIN_TOWER.footprint.map((p) => ({ ...p }));
    }
  } else if (t === 'surfaceInspect' && mission.value.surfaceInspectParams) {
    mission.value.surfaceInspectParams.volumes = [
      { ...cloneInspectVolumeFast(DEMO_CAMPUS_VOLUMES[0]!), baseHeightM: 14 },
    ];
  } else if (t === 'targetDetection' && mission.value.patrolParams) {
    mission.value.patrolParams.route = DEMO_PATROL_ROUTE.map((p) => ({ ...p }));
  }
  scheduleCompile(true);
  sceneCtrl?.flyToCampus(0.7);
}

export function applyGsdToAreaAltitude(targetGsdCm: number): void {
  if (!mission.value.areaParams || !Number.isFinite(targetGsdCm)) return;
  beginCoalescedUndo('area:targetGsdCm');
  const alt = computeAltitudeForGsd(targetGsdCm, activeDrone.value.camera, 1);
  mission.value.areaParams.targetGsdCm = targetGsdCm;
  mission.value.areaParams.altitudeM = Math.max(15, Math.min(450, Math.round(alt)));
  scheduleCompile();
}

export function applyAreaAltitudeM(altitudeM: number): void {
  if (!mission.value.areaParams || !Number.isFinite(altitudeM)) return;
  beginCoalescedUndo('area.altitudeM');
  const clampedAlt = Math.max(15, Math.min(450, altitudeM));
  mission.value.areaParams.altitudeM = clampedAlt;
  const gsd = computeGsdCm(clampedAlt, activeDrone.value.camera, 1);
  mission.value.areaParams.targetGsdCm = Number(Math.max(0.1, gsd).toFixed(2));
  scheduleCompile();
}

// ---- No-Fly Zones ----
export function setNoFlyZones(next: NoFlyZone[]): void {
  nfzs.value = next;
  void saveNfzsToDb(next);
  sceneCtrl?.renderNoFlyZones(next);
  scheduleCompile(true);
}

export function addDemoNfzNearCampus(): void {
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  const zone: NoFlyZone = {
    id: `nfz_demo_${Date.now().toString(36)}`,
    name: locale.value === 'zh' ? '东侧直升机坪禁飞区' : 'East Heliport Restricted Airspace',
    polygon: DEMO_NFZ_POLYGON.map((p) => ({ ...p })),
    minAltM: 0,
    maxAltM: 140,
    severity: 'prohibited',
    source: 'demo-campus',
  };
  setNoFlyZones([...nfzs.value, zone]);
  bottomDrawerOpen.value = true;
  bottomTab.value = 'safety';
}

export function removeNfz(id: string): void {
  setNoFlyZones(nfzs.value.filter((z) => z.id !== id));
}

export async function importNfzGeoJsonFile(file: File): Promise<boolean> {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text) as {
      type?: string;
      features?: Array<{
        properties?: { name?: string; maxAltM?: number };
        geometry?: { type?: string; coordinates?: number[][][] };
      }>;
      geometry?: { type?: string; coordinates?: number[][][] };
      coordinates?: number[][][];
    };
    const added: NoFlyZone[] = [];
    const features =
      parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)
        ? parsed.features
        : [{ properties: { name: file.name.replace(/\.[^.]+$/, '') }, geometry: parsed.geometry ?? parsed }];

    for (const feat of features) {
      const geom = feat.geometry as { type?: string; coordinates?: number[][][] } | undefined;
      if (geom?.type === 'Polygon' && Array.isArray(geom.coordinates?.[0])) {
        const ring = geom.coordinates[0]
          .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
          .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) }));
        if (ring.length >= 3) {
          const n = nfzs.value.length + added.length + 1;
          added.push({
            id: `nfz_gj_${Date.now().toString(36)}_${added.length}`,
            name: feat.properties?.name || (locale.value === 'zh' ? `导入禁飞区 ${n}` : `Imported NFZ ${n}`),
            polygon: ring,
            minAltM: 0,
            maxAltM: feat.properties?.maxAltM ?? 150,
            severity: 'prohibited',
            source: file.name,
          });
        }
      }
    }
    if (added.length === 0) {
      pushToast('error', messages.value.toast.nfzEmptyError);
      return false;
    }
    if (interactionTool.value !== 'select') {
      setTool('select');
    }
    setNoFlyZones([...nfzs.value, ...added]);
    pushToast('success', `${messages.value.toast.nfzImported} (${added.length})`);
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    pushToast('error', `${messages.value.toast.nfzImportError}: ${detail}`);
    return false;
  }
}

// ---- 3D Models & GeoTIFF DEM ----
export async function load3DTilesUrl(url: string, name?: string, rethrow = false): Promise<boolean> {
  if (!sceneCtrl) return false;
  try {
    const item = await sceneCtrl.load3DTileset(url, name);
    loadedAssets.value = [...loadedAssets.value, item];
    pushToast('success', `${messages.value.toast.tilesLoaded}: ${item.name}`);
    return true;
  } catch (err) {
    pushToast('error', `${messages.value.toast.tilesError}: ${(err as Error).message}`);
    if (rethrow) throw err;
    return false;
  }
}

export function loadLocalGltf(file: File): void {
  if (!sceneCtrl) return;
  const item = sceneCtrl.loadLocalGltfFile(file, DEMO_CAMPUS_CENTER);
  loadedAssets.value = [...loadedAssets.value, item];
  pushToast('success', `${messages.value.toast.gltfLoaded}: ${file.name}`);
}

export function focusLoadedAsset(asset: LoadedAssetItem): void {
  cancelPendingFlyTo();
  exitFpvIfActive();
  sceneCtrl?.flyToAsset(asset);
}

export function toggleLoadedAssetVisibility(assetId: string): void {
  const next = loadedAssets.value.map((item) => {
    if (item.id !== assetId) return item;
    const updated = { ...item, visible: !item.visible };
    sceneCtrl?.setAssetVisible(updated, updated.visible);
    return updated;
  });
  loadedAssets.value = next;
}

export function removeLoadedAsset(asset: LoadedAssetItem): void {
  sceneCtrl?.removeAsset(asset);
  loadedAssets.value = loadedAssets.value.filter((a) => a.id !== asset.id);
}

export async function loadGeoTiffFile(file: File): Promise<boolean> {
  try {
    const buf = await file.arrayBuffer();
    const grid = await workerClient.parseGeoTiff(buf, file.name);
    elevationGrid.value = grid;
    scheduleCompile(true);
    pushToast('success', `${messages.value.toast.demLoaded} (${grid.width}×${grid.height})`);
    return true;
  } catch (err) {
    pushToast('error', `${messages.value.toast.demError}: ${(err as Error).message}`);
    return false;
  }
}

export function clearElevationGrid(): void {
  elevationGrid.value = null;
  scheduleCompile(true);
}

export function loadSampleCampusDem(): void {
  const grid = createSyntheticDemGrid(DEMO_CAMPUS_CENTER, {
    spanDeg: 0.008,
    resolution: 48,
    baseElevationM: 6,
    hillHeightM: 22,
    sourceName:
      locale.value === 'zh' ? '园区示例山地高程 (DEM)' : 'Campus Synthetic Hill DEM (Sample)',
  });
  elevationGrid.value = grid;
  bottomDrawerOpen.value = true;
  bottomTab.value = 'profile';
  scheduleCompile(true);
  pushToast('success', `${messages.value.toast.demLoaded} (${grid.width}×${grid.height})`);
}

export function stepFpvWaypoint(delta: -1 | 1): void {
  const count = activeWaypoints.value.length;
  if (count === 0) return;
  if (simPlaying.value || simTelemetry.value) {
    stopSimulation();
  }
  const cur = selectedWaypointIndex.value ?? 0;
  const next = (cur + delta + count) % count;
  selectWaypoint(next);
}

export function targetAllCampusVolumes(): void {
  if (mission.value.type !== 'surfaceInspect' || !mission.value.surfaceInspectParams) return;
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  commitUndoSnapshot();
  mission.value.surfaceInspectParams.volumes = DEMO_CAMPUS_VOLUMES.map((v) => ({
    ...cloneInspectVolumeFast(v),
    baseHeightM: Math.max(14, v.baseHeightM),
  }));
  scheduleCompile(true);
}

// ---- KMZ Export & Import Round-Trip ----
export function sanitizeKmzFileName(rawName: string | undefined | null): string {
  const cleaned = (rawName ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64)
    .replace(/^[._-]+|[._-]+$/g, '');
  return `${cleaned || 'openwayline-mission'}.kmz`;
}

export function ensureNonBlankMissionName(): string {
  const trimmed = (mission.value.name ?? '').trim();
  if (trimmed.length > 0) return trimmed;
  const fallback = messages.value.right.untitledMission;
  mission.value.name = fallback;
  lastKnownState = cloneMissionFast(mission.value);
  scheduleAutoSave();
  return fallback;
}

export function setDjiStrictMode(enabled: boolean): void {
  if (djiStrictMode.value === enabled) return;
  djiStrictMode.value = enabled;
  kmzArtifactsDirty = true;
  scheduleCompile(true);
}

export async function compileKmzSnapshot(options?: {
  djiStrictMode?: boolean;
}): Promise<{
  kmzBytes: Uint8Array;
  fileName: string;
  templateKml: string;
  waylinesWpml: string;
  djiCompliance: DjiComplianceReport;
  waypointCount: number;
  distinctWaypointCount: number;
}> {
  const strict = options?.djiStrictMode ?? djiStrictMode.value;
  const fileName = sanitizeKmzFileName(mission.value.name);

  // Reuse already-compiled bytes when strict mode matches and artifacts are clean
  if (
    !kmzArtifactsDirty &&
    strict === djiStrictMode.value &&
    kmzBytes.value &&
    djiCompliance.value
  ) {
    return {
      kmzBytes: kmzBytes.value,
      fileName,
      templateKml: templateKml.value,
      waylinesWpml: waylinesWpml.value,
      djiCompliance: djiCompliance.value,
      waypointCount: activeWaypoints.value.length,
      distinctWaypointCount: executableWaypointCount.value,
    };
  }

  syncWorkerContextIfChanged();
  const snapGen = compileGeneration;
  const snapUpdatedAt = mission.value.updatedAt;
  const snapDem = lastStagedDem;
  const snapNfzs = lastStagedNfzs;
  const snapshot: Mission = cloneMissionFast(mission.value);
  const result = await workerClient.compileKmz(
    snapshot,
    { djiStrictMode: strict },
    { channel: null, useCachedContext: true },
  );

  if (
    strict === djiStrictMode.value &&
    snapGen === compileGeneration &&
    snapUpdatedAt === mission.value.updatedAt &&
    snapDem === lastStagedDem &&
    snapNfzs === lastStagedNfzs
  ) {
    compiled.value = result.compiled;
    templateKml.value = result.templateKml;
    waylinesWpml.value = result.waylinesWpml;
    kmzBytes.value = result.kmzBytes;
    djiCompliance.value = result.djiCompliance;
    kmzArtifactsDirty = false;
  }

  return {
    kmzBytes: result.kmzBytes,
    fileName,
    templateKml: result.templateKml,
    waylinesWpml: result.waylinesWpml,
    djiCompliance: result.djiCompliance,
    waypointCount: result.compiled.waypoints.length,
    distinctWaypointCount: countDistinctExecutableWaypoints(
      result.compiled.waypoints,
      snapshot.config.heightMode,
    ),
  };
}

export async function exportCurrentKmz(options?: {
  djiStrictMode?: boolean;
}): Promise<{
  kmzBytes: Uint8Array;
  fileName: string;
  templateKml: string;
  waylinesWpml: string;
  djiCompliance: DjiComplianceReport;
  waypointCount: number;
  distinctWaypointCount: number;
}> {
  if (activeWaypoints.value.length === 0) {
    pushToast('error', messages.value.toast.kmzEmptyError);
    throw new Error('EMPTY_WAYLINE: Cannot export KMZ when mission contains 0 waypoints');
  }
  if (!canExportKmz.value) {
    pushToast('error', messages.value.toast.kmzInsufficientWaypointsError);
    throw new Error(
      'INSUFFICIENT_WAYPOINTS: Cannot export KMZ when mission has fewer than 2 distinct waypoints (>= 0.6m apart)',
    );
  }
  const result = await compileKmzSnapshot(options);
  if (result.waypointCount === 0) {
    pushToast('error', messages.value.toast.kmzEmptyError);
    throw new Error('EMPTY_WAYLINE: Cannot export KMZ when mission contains 0 waypoints');
  }
  if (result.distinctWaypointCount < 2) {
    pushToast('error', messages.value.toast.kmzInsufficientWaypointsError);
    throw new Error(
      'INSUFFICIENT_WAYPOINTS: Cannot export KMZ when mission has fewer than 2 distinct waypoints (>= 0.6m apart)',
    );
  }

  const blob = new Blob([new Uint8Array(result.kmzBytes)], {
    type: 'application/vnd.google-earth.kmz',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = result.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  bridgeObserver?.onSaveRequested?.(mission.value, result.kmzBytes);
  pushToast('success', `${messages.value.toast.kmzExported} (${result.fileName})`);
  return result;
}

export async function triggerUiKmzExport(): Promise<boolean> {
  try {
    await exportCurrentKmz();
    return true;
  } catch {
    return false;
  }
}

export async function importKmzBytes(bytes: Uint8Array | ArrayBuffer): Promise<{
  mission: Mission;
  warnings: string[];
}> {
  try {
    const rawBytes =
      bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes.slice(0));
    const parsed = await workerClient.parseKmz(rawBytes);
    const compliance = await workerClient.validateDjiCompliance(rawBytes, {
      strictTemplate: djiStrictMode.value,
    });
    if (mission.value.id !== parsed.mission.id) {
      await flushPendingAutoSave();
    }
    stopSimulation();
    cancelActiveGizmoDrag(false);
    cancelPendingFlyTo();
    if (fpvActive.value) {
      fpvActive.value = false;
      sceneCtrl?.exitFpvView();
    }
    if (interactionTool.value !== 'select') {
      setTool('select');
    }
    commitUndoSnapshot();
    parsed.mission.updatedAt = new Date().toISOString();
    mission.value = parsed.mission;
    lastKnownState = cloneMissionFast(parsed.mission);
    compiled.value = parsed.compiled;
    templateKml.value = parsed.templateKml;
    waylinesWpml.value = parsed.waylinesWpml;
    kmzBytes.value = rawBytes;
    djiCompliance.value = compliance;
    kmzArtifactsDirty = false;
    selectedWaypointIndex.value = parsed.compiled.waypoints.length > 0 ? 0 : null;
    await persistCurrentMissionLocally();
    syncSceneVisuals();
    sceneCtrl?.flyToMission(parsed.compiled.waypoints, parsed.mission.config.heightMode);
    pushToast('success', `${messages.value.toast.kmzImported}: ${parsed.mission.name}`);
    return { mission: parsed.mission, warnings: parsed.warnings };
  } catch (err) {
    pushToast('error', `${messages.value.toast.kmzImportError}: ${(err as Error).message}`);
    throw err;
  }
}

export async function importKmzFile(file: File): Promise<boolean> {
  try {
    const buf = await file.arrayBuffer();
    await importKmzBytes(buf);
    return true;
  } catch {
    // Error toast already displayed by importKmzBytes; prevent unhandled rejection in UI callers
    return false;
  }
}

// ---- Optional Local Server Sync ----
export async function probeLocalServer(): Promise<boolean> {
  const ok = await checkServerHealth(serverUrl.value);
  serverConnected.value = ok;
  return ok;
}

export async function pushMissionToLocalServer(): Promise<void> {
  ensureNonBlankMissionName();
  try {
    await saveMissionToServer(mission.value, serverUrl.value);
    serverConnected.value = true;
    if (serverMissions.value.length > 0) {
      const snap = cloneMissionFast(mission.value);
      const idx = serverMissions.value.findIndex((m) => m.id === snap.id);
      if (idx >= 0) {
        const next = [...serverMissions.value];
        next[idx] = snap;
        serverMissions.value = next;
      } else {
        serverMissions.value = [snap, ...serverMissions.value];
      }
    }
    pushToast('success', messages.value.toast.serverSaved);
  } catch (err) {
    if (err instanceof ServerHttpError && err.status < 500) {
      serverConnected.value = true;
      pushToast('warning', `${messages.value.toast.serverRejected}: ${err.message}`);
      return;
    }
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
  }
}

export function dismissServerMissions(): void {
  serverMissions.value = [];
}

export async function selectServerMission(item: Mission): Promise<boolean> {
  try {
    const fresh = await fetchMissionByIdFromServer(item.id, serverUrl.value);
    serverConnected.value = true;
    serverMissions.value = serverMissions.value.map((m) => (m.id === fresh.id ? fresh : m));
    loadMissionIntoEditor(fresh, true, true, true);
    pushToast('success', `${messages.value.toast.serverLoaded}: ${fresh.name}`);
    return true;
  } catch (err) {
    if (err instanceof ServerHttpError && err.status === 404) {
      serverConnected.value = true;
      serverMissions.value = serverMissions.value.filter((m) => m.id !== item.id);
      pushToast('warning', `${messages.value.toast.serverMissionNotFound}: ${item.name}`);
      return false;
    }
    if (err instanceof ServerHttpError && err.status < 500) {
      serverConnected.value = true;
      pushToast('warning', `${messages.value.toast.serverRejected}: ${err.message}`);
      return false;
    }
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
    return false;
  }
}

export async function saveAllServerMissionsLocally(): Promise<void> {
  try {
    const freshList = await fetchMissionsFromServer(serverUrl.value);
    serverConnected.value = true;
    serverMissions.value = freshList;
    if (freshList.length === 0) {
      pushToast('info', messages.value.toast.serverEmpty);
      return;
    }
    for (const m of freshList) {
      await persistMissionSnapshotLocally(m);
    }
    pushToast('success', `${messages.value.toast.serverLoaded} (${freshList.length})`);
  } catch (err) {
    if (err instanceof ServerHttpError && err.status < 500) {
      serverConnected.value = true;
      pushToast('warning', `${messages.value.toast.serverRejected}: ${err.message}`);
      return;
    }
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
  }
}

export async function pullMissionsFromLocalServer(): Promise<void> {
  try {
    const list = await fetchMissionsFromServer(serverUrl.value);
    serverConnected.value = true;
    serverMissions.value = list;

    if (list.length === 0) {
      pushToast('info', messages.value.toast.serverEmpty);
      return;
    }

    if (list.length === 1) {
      loadMissionIntoEditor(list[0]!, true, true, true);
      pushToast('success', `${messages.value.toast.serverLoaded}: ${list[0]!.name}`);
      return;
    }

    // Multiple missions on server: present interactive picker instead of blindly overwriting active editor mission!
    pushToast('info', `${messages.value.toast.serverCatalogFetched} (${list.length})`);
  } catch (err) {
    if (err instanceof ServerHttpError && err.status < 500) {
      serverConnected.value = true;
      pushToast('warning', `${messages.value.toast.serverRejected}: ${err.message}`);
      return;
    }
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
  }
}

// ---- Animated 3D Flight Simulation Playback (O(log N) cached cumulative distances) ----
function getPathCumulativeDistances(waypoints: Waypoint[]): number[] {
  const cached = cumDistCache.get(waypoints);
  if (cached) return cached;

  const dists = [0];
  let acc = 0;
  for (let i = 1; i < waypoints.length; i += 1) {
    const prev = waypoints[i - 1]!;
    const curr = waypoints[i]!;
    const horiz = haversineDistanceM(prev, curr);
    const vert = Math.abs(curr.alt - prev.alt);
    acc += Math.hypot(horiz, vert);
    dists.push(acc);
  }
  cumDistCache.set(waypoints, dists);
  return dists;
}

function findSegmentIndex(cum: number[], targetDist: number): number {
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid]! <= targetDist) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

export function setSimulationProgress(progress01: number): void {
  const wps = activeWaypoints.value;
  if (wps.length < 2) {
    simTelemetry.value = null;
    sceneCtrl?.updateSimulatedDrone(null);
    return;
  }
  const clamped = Math.max(0, Math.min(1, progress01));
  simProgress.value = clamped;

  const cum = getPathCumulativeDistances(wps);
  const totalDist = cum[cum.length - 1] ?? 1;
  const targetDist = clamped * totalDist;
  const segIdx = findSegmentIndex(cum, targetDist);

  const a = wps[segIdx]!;
  const b = wps[segIdx + 1]!;
  const segLen = Math.max(0.001, cum[segIdx + 1]! - cum[segIdx]!);
  const t = Math.max(0, Math.min(1, (targetDist - cum[segIdx]!) / segLen));

  const hm = mission.value.config.heightMode;
  const altA = getWaypointVisualAlt(a, hm);
  const altB = getWaypointVisualAlt(b, hm);

  const pos: GeoPoint3D = {
    lng: a.lng + (b.lng - a.lng) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    alt: altA + (altB - altA) * t,
  };
  const horizDist = haversineDistanceM(a, b);
  let hdg: number;
  if (typeof a.headingDeg === 'number' && typeof b.headingDeg === 'number') {
    const deltaYaw = ((((b.headingDeg - a.headingDeg) % 360) + 540) % 360) - 180;
    hdg = a.headingDeg + deltaYaw * t;
  } else if (typeof a.headingDeg === 'number') {
    hdg = a.headingDeg;
  } else if (horizDist > 0.2) {
    hdg = bearingDeg(a, b);
  } else {
    hdg = 0;
  }
  const normalizedHdg = ((hdg % 360) + 360) % 360;
  const speed = b.speedMs ?? mission.value.config.globalSpeedMs;
  const gimbalA = a.gimbalPitchDeg ?? -35;
  const gimbalB = b.gimbalPitchDeg ?? gimbalA;
  const gimbal = gimbalA + (gimbalB - gimbalA) * t;
  const totalPhotos = compiled.value?.stats.photoCount ?? wps.length;

  simTelemetry.value = {
    position: pos,
    altitudeM: pos.alt,
    speedMs: speed,
    headingDeg: normalizedHdg,
    gimbalPitchDeg: gimbal,
    distanceTraveledM: targetDist,
    totalDistanceM: totalDist,
    etaSec: Math.max(0, (totalDist - targetDist) / Math.max(1, speed)),
    photosTaken: Math.round(totalPhotos * clamped),
    currentWaypointIdx: segIdx,
  };

  sceneCtrl?.updateSimulatedDrone(pos, normalizedHdg);
  if (fpvActive.value) {
    sceneCtrl?.updateFpvPose(pos, normalizedHdg, gimbal, computeCurrentOpticalVfovDeg());
  }
}

function simulationTick(now: number): void {
  if (!simPlaying.value) return;
  const dtSec = Math.min(0.1, (now - simLastFrameTime) / 1000);
  simLastFrameTime = now;

  const totalDur = Math.max(10, compiled.value?.stats.estimatedDurationSec ?? 60);
  const deltaProgress = (dtSec * simSpeedMultiplier.value * 4) / totalDur;
  const next = simProgress.value + deltaProgress;

  if (next >= 1) {
    setSimulationProgress(1);
    simPlaying.value = false;
    simRafId = null;
    return;
  }

  setSimulationProgress(next);
  if (typeof globalThis.requestAnimationFrame === 'function') {
    simRafId = globalThis.requestAnimationFrame(simulationTick);
  }
}

export function toggleSimulationPlayback(): void {
  if (activeWaypoints.value.length < 2) return;
  if (simPlaying.value) {
    simPlaying.value = false;
    if (simRafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(simRafId);
      }
      simRafId = null;
    }
    return;
  }
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  if (simProgress.value >= 0.999) {
    simProgress.value = 0;
  }
  simPlaying.value = true;
  simLastFrameTime = performance.now();
  setSimulationProgress(simProgress.value);
  if (typeof globalThis.requestAnimationFrame === 'function') {
    simRafId = globalThis.requestAnimationFrame(simulationTick);
  }
}

export function stopSimulation(): void {
  simPlaying.value = false;
  simProgress.value = 0;
  simTelemetry.value = null;
  if (simRafId !== null) {
    if (typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(simRafId);
    }
    simRafId = null;
  }
  sceneCtrl?.updateSimulatedDrone(null);
  if (fpvActive.value && selectedWaypoint.value) {
    sceneCtrl?.enterFpvView(
      selectedWaypoint.value,
      computeCurrentOpticalVfovDeg(),
      mission.value.config.heightMode,
    );
  }
}

// Cancel any active drawing tool cleanly and lazily materialize KMZ XML/ZIP if dirty when KMZ Inspector opens
watch(kmzModalOpen, (open) => {
  if (open) {
    if (interactionTool.value !== 'select') {
      setTool('select');
    }
    if (kmzArtifactsDirty || !kmzBytes.value || !templateKml.value) {
      void materializeKmzArtifacts();
    }
  }
});

// Keep FOV frustum updated whenever selected waypoint or drone changes
watch([activeFrustum, showFov], () => {
  sceneCtrl?.renderFrustum(activeFrustum.value);
});
