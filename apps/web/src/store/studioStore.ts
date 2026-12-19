import { ref, shallowRef, computed, watch, toRaw, type ShallowRef } from 'vue';
import {
  DRONE_CATALOG, getDroneProfile, computeCameraFrustum, computeAltitudeForGsd, computeGsdCm,
  countDistinctExecutableWaypoints, createSyntheticDemGrid, haversineDistanceM, bearingDeg,
  type CameraFrustum, type CompiledWayline, type DjiComplianceReport, type DroneProfile,
  type ElevationGrid, type GeoPoint2D, type GeoPoint3D, type Mission, type MissionType,
  type NoFlyZone, type Waypoint, type WaypointAction, type WaypointActionType,
} from '@open-wayline/core';
import { WaylineWorkerClient, WorkerCancelledError } from '@open-wayline/worker';
import type { BasemapConfig, EditorTheme } from '@open-wayline/sdk/protocol';
import {
  getWaypointVisualAlt, type CursorReadout, type LoadedAssetItem, type MapInteractionTool,
  type SceneViewMode, type WaylineSceneController,
} from '../cesium/sceneController';
import type { EnuAxis } from '../cesium/enuGizmo';
import {
  DEMO_CAMPUS_CENTER, DEMO_CAMPUS_VOLUMES, DEMO_CORRIDOR_POLYLINE, DEMO_MAIN_TOWER,
  DEMO_NFZ_POLYGON, DEMO_PATROL_ROUTE, DEMO_SURVEY_POLYGON,
} from '../cesium/demoCampus';
import { createCampusPresetMission, getDeterministicPresetId } from '../data/sampleMissions';
import {
  clearAllMissionsFromDb, deleteMissionFromDb, loadAllMissionsFromDb,
  loadNfzsFromDb, saveMissionToDb, saveNfzsToDb,
} from '../data/indexedDb';
import {
  DEFAULT_SERVER_API_URL, ServerHttpError, checkServerHealth,
  fetchMissionByIdFromServer, fetchMissionsFromServer, saveMissionToServer,
} from '../data/serverSync';
import { cloneInspectVolumeFast, cloneMissionFast, cloneNfzListFast } from '../utils/missionClone';
import { locale, messages } from '../i18n';

export interface ToastMessage { id: string; kind: 'info' | 'success' | 'warning' | 'error'; text: string; }
export interface SimulationTelemetry {
  position: GeoPoint3D; altitudeM: number; speedMs: number; headingDeg: number; gimbalPitchDeg: number;
  distanceTraveledM: number; totalDistanceM: number; etaSec: number; photosTaken: number; currentWaypointIdx: number;
}
export type LeftTab = 'missions' | 'models' | 'nfz' | 'map';
export type BottomTab = 'safety' | 'profile' | 'table';
interface KmzSnapshotResult {
  kmzBytes: Uint8Array; fileName: string; templateKml: string; waylinesWpml: string;
  djiCompliance: DjiComplianceReport; waypointCount: number; distinctWaypointCount: number;
}
type UndoMode = { coalescedKey?: string; discrete?: boolean };
type StudioObserver = {
  onMissionCompiled?: (m: Mission, c: CompiledWayline) => void;
  onSaveRequested?: (m: Mission, kmz: Uint8Array | null) => void;
};

const THEME_STORAGE_KEY = 'openwayline:theme';
const MAX_UNDO_HISTORY = 40;
const UNDO_COALESCE_IDLE_MS = 900;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

const clonePts = (pts: readonly GeoPoint2D[]): GeoPoint2D[] => pts.map((p) => ({ ...p }));
const clampAlt = (v: number): number => Math.max(15, Math.min(450, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const isNarrowViewport = (): boolean => typeof window !== 'undefined' && window.innerWidth <= 900;
const isActiveDrawingTool = (t: MapInteractionTool): boolean =>
  t === 'drawPolygon' || t === 'drawPolyline' || t === 'drawNfz';
const reindexWaypoints = (list: Waypoint[]): Waypoint[] =>
  list.map((wp, i) => (wp.index === i ? wp : { ...wp, index: i }));
const makeNfz = (id: string, name: string, polygon: GeoPoint2D[], source: string, maxAltM = 150): NoFlyZone => ({
  id, name, polygon, minAltM: 0, maxAltM, severity: 'prohibited', source,
});
const clearTimerRef = (t: number | null): null => { if (t !== null) globalThis.clearTimeout(t); return null; };

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object') {
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === 'number') return `HTTP ${statusCode}`;
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return String(err);
}

function sanitizeNoFlyZones(input: readonly NoFlyZone[]): NoFlyZone[] {
  const deduped = new Map<string, NoFlyZone>();
  for (const z of input) {
    if (!z || typeof z !== 'object' || typeof z.id !== 'string' || !z.id || !Array.isArray(z.polygon)) continue;
    const polygon = z.polygon
      .filter((p) => Boolean(p && typeof p === 'object' && Number.isFinite(p.lng) && Number.isFinite(p.lat) && p.lng >= -180 && p.lng <= 180 && p.lat >= -90 && p.lat <= 90))
      .map((p) => ({ lng: p.lng, lat: p.lat }));
    if (polygon.length < 3) continue;
    const minAltM = typeof z.minAltM === 'number' && Number.isFinite(z.minAltM) ? z.minAltM : 0;
    const maxAltM = typeof z.maxAltM === 'number' && Number.isFinite(z.maxAltM) ? Math.max(minAltM, z.maxAltM) : Math.max(minAltM, 140);
    deduped.set(z.id, { ...z, polygon, minAltM, maxAltM });
  }
  return Array.from(deduped.values());
}

function detectInitialTheme(): EditorTheme {
  try {
    const q = new URLSearchParams(window.location.search).get('theme');
    if (q === 'dark' || q === 'light') return q;
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch { /* ignore */ }
  return 'dark';
}

export const workerClient = new WaylineWorkerClient();

// ---- Core Reactive Studio State ----
export const theme = ref<EditorTheme>(detectInitialTheme());
export const isEmbedMode = ref(typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('embed') === '1');
export const basemapConfig = ref<BasemapConfig>({ provider: 'offline-grid' });
export const sceneViewMode = ref<SceneViewMode>('3d');
export const showDemoCampus = ref(true);
export const showGizmo = ref(true);
export const showFov = ref(true);
export const fpvActive = ref(false);
const isCompactEmbed = (): boolean => typeof window !== 'undefined' && isEmbedMode.value && window.innerWidth <= 1180;
export const leftDrawerOpen = ref(!isNarrowViewport() && !isCompactEmbed());
export const rightDrawerOpen = ref(!isNarrowViewport());
let lastWasNarrow = isNarrowViewport();
let savedDesktopDrawers = { left: !isCompactEmbed(), right: true };

export function syncDrawersToViewport(): void {
  const narrow = isNarrowViewport();
  if (narrow) {
    if (!lastWasNarrow) savedDesktopDrawers = { left: leftDrawerOpen.value, right: rightDrawerOpen.value };
    if (!lastWasNarrow || (leftDrawerOpen.value && rightDrawerOpen.value)) leftDrawerOpen.value = rightDrawerOpen.value = false;
  } else if (lastWasNarrow) {
    leftDrawerOpen.value = savedDesktopDrawers.left;
    rightDrawerOpen.value = savedDesktopDrawers.right;
  }
  lastWasNarrow = narrow;
}
watch(leftDrawerOpen, (open) => { if (open && isNarrowViewport()) rightDrawerOpen.value = false; });
watch(rightDrawerOpen, (open) => { if (open && isNarrowViewport()) leftDrawerOpen.value = false; });

export const leftTab = ref<LeftTab>('missions');
export const bottomDrawerOpen = ref(false);
export const bottomTab = ref<BottomTab>('safety');
export const kmzModalOpen = ref(false);
export const mission = ref<Mission>(createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint')));
export const savedMissions = ref<Mission[]>([]);
export const serverMissions = ref<Mission[]>([]);
export const nfzs = ref<NoFlyZone[]>([]);
export const elevationGrid = shallowRef<ElevationGrid | null>(null); // shallowRef avoids Proxy around Float32Array
export const loadedAssets = ref<LoadedAssetItem[]>([]);
export const compiled = shallowRef<CompiledWayline | null>(null);
export const templateKml = ref('');
export const waylinesWpml = ref('');
export const kmzBytes = shallowRef<Uint8Array | null>(null);
export const djiStrictMode = ref(false);
export const djiCompliance = shallowRef<DjiComplianceReport | null>(null);
export const isCompiling = ref(false);
export const selectedWaypointIndex = ref<number | null>(0);
export const interactionTool = ref<MapInteractionTool>('select');
export const draftVertices = ref<GeoPoint2D[]>([]);
export const cursorReadout = ref<CursorReadout | null>(null);
const undoStack = shallowRef<Mission[]>([]);
const redoStack = shallowRef<Mission[]>([]);
export const canUndo = computed(
  () => undoStack.value.length > 0 || (isActiveDrawingTool(interactionTool.value) && draftVertices.value.length > 0),
);
export const canRedo = computed(() => redoStack.value.length > 0);
export const serverUrl = ref(DEFAULT_SERVER_API_URL);
export const serverSyncEnabled = ref(false);
export const serverConnected = ref(false);
export const simPlaying = ref(false);
export const simProgress = ref(0);
export const simSpeedMultiplier = ref(2);
export const simTelemetry = ref<SimulationTelemetry | null>(null);
export const toasts = ref<ToastMessage[]>([]);

let lastKnownState: Mission = cloneMissionFast(mission.value);
let activeUndoSession: { key: string; timer: number | null } | null = null;
let dbWriteChain: Promise<void> = Promise.resolve();
let lastStagedDem: ElevationGrid | null | undefined;
let lastStagedNfzs: NoFlyZone[] | undefined;
let kmzArtifactsDirty = true;
let mutationRevision = 0;
let contextRevision = 0;
let demLoadGeneration = 0;
let bootGeneration = 0;
let activeBootCount = 0;
let activeBootBaselineMissionSeq = 0;
let activeBootBaselineClearSeq = 0;
let activeBootBaselineNfzSeq = 0;
let missionModifiedSeq = 0;
let savedMissionsClearedSeq = 0;
let nfzsModifiedSeq = 0;
let nfzIdSeq = 0;
const deletedMissionIds = new Set<string>();
let dragSnapshotCommitted = false;
let sceneCtrl: WaylineSceneController | null = null;
let compileDebounceTimer: number | null = null;
let saveDebounceTimer: number | null = null;
let flyToMissionTimer: number | null = null;
let compileGeneration = 0;
let latestCompilePromise: Promise<void> | null = null;
let missionSwitchGeneration = 0;
let simRafId: number | null = null;
let simLastFrameTime = 0;
const cumDistCache = new WeakMap<Waypoint[], number[]>();
let bridgeObserver: StudioObserver | null = null;

export const setBridgeObserver = (observer: StudioObserver | null): void => { bridgeObserver = observer; };

function syncWorkerContextIfChanged(): void {
  const rawDem = elevationGrid.value ? toRaw(elevationGrid.value) : null;
  const rawNfzs = toRaw(nfzs.value);
  if (rawDem === lastStagedDem && rawNfzs === lastStagedNfzs) return;
  lastStagedDem = rawDem;
  lastStagedNfzs = rawNfzs;
  workerClient.stageContext({ elevationGrid: rawDem, noFlyZones: cloneNfzListFast(rawNfzs) });
}

export const droneCatalog = computed<DroneProfile[]>(() => [...DRONE_CATALOG]);
export const activeDrone = computed<DroneProfile>(() => getDroneProfile(mission.value.droneId));
export const activeWaypoints = computed<Waypoint[]>(() => compiled.value?.waypoints ?? mission.value.waypoints);
export const executableWaypointCount = computed(() =>
  countDistinctExecutableWaypoints(activeWaypoints.value, mission.value.config.heightMode),
);
export const canExportKmz = computed(
  () => countDistinctExecutableWaypoints(activeWaypoints.value, mission.value.config.heightMode, 2) >= 2,
);
export const selectedWaypoint = computed<Waypoint | null>(() => {
  const idx = selectedWaypointIndex.value;
  return idx !== null && idx >= 0 && idx < activeWaypoints.value.length ? activeWaypoints.value[idx]! : null;
});
export const activeFrustum = computed<CameraFrustum | null>(() => {
  if (!showFov.value || fpvActive.value || !selectedWaypoint.value) return null;
  const wp = selectedWaypoint.value;
  const zoomRatio = wp.actions.find((a) => a.type === 'zoom' && a.zoomRatio)?.zoomRatio ?? 1;
  return computeCameraFrustum(
    { lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, mission.value.config.heightMode) },
    wp.headingDeg ?? 0, wp.gimbalPitchDeg ?? -45, activeDrone.value.camera,
    { zoomRatio, groundElevationM: wp.groundAlt ?? 0 },
  );
});

function computeCurrentOpticalVfovDeg(): number {
  const cam = activeDrone.value.camera;
  const zoom = Math.max(1, selectedWaypoint.value?.actions.find((a) => a.type === 'zoom' && a.zoomRatio)?.zoomRatio ?? 1);
  const vfov = 2 * Math.atan(cam.sensorHeightMm / (2 * Math.max(1, cam.focalLengthMm * zoom))) * (180 / Math.PI);
  return Math.max(20, Math.min(110, Number.isFinite(vfov) ? vfov : 48));
}

export function pushToast(kind: ToastMessage['kind'], text: string, ttlMs = 3600): void {
  const id = `t_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  toasts.value = [...toasts.value.slice(-3), { id, kind, text }];
  globalThis.setTimeout(() => { toasts.value = toasts.value.filter((t) => t.id !== id); }, ttlMs);
}

// ---- Undo / Redo (Discrete + Coalesced Continuous Input Support) ----
const clearActiveUndoTimerOnly = (): void => {
  if (activeUndoSession) { clearTimerRef(activeUndoSession.timer); activeUndoSession = null; }
};
const pushHistory = (stack: ShallowRef<Mission[]>, snap: Mission): void => {
  const next = [...stack.value, snap];
  if (next.length > MAX_UNDO_HISTORY) next.shift();
  stack.value = next;
};
const pushUndoAndClearRedo = (source: Mission): void => {
  clearActiveUndoTimerOnly();
  pushHistory(undoStack, cloneMissionFast(source));
  redoStack.value = [];
};
const applyUndoMode = (undoMode?: UndoMode): void => {
  if (undoMode?.discrete) commitUndoSnapshot();
  else if (undoMode?.coalescedKey) beginCoalescedUndo(undoMode.coalescedKey);
};

export const endCoalescedUndo = (): void => { clearActiveUndoTimerOnly(); lastKnownState = cloneMissionFast(mission.value); };
export const commitUndoSnapshot = (): void => { pushUndoAndClearRedo(mission.value); lastKnownState = cloneMissionFast(mission.value); };
export const recordCoalescedEdit = (key: string, immediate = false): void => { beginCoalescedUndo(key); scheduleCompile(immediate); };
export const recordDiscreteEdit = (immediate = true): void => { pushUndoAndClearRedo(lastKnownState); scheduleCompile(immediate); };
export const clearUndoHistory = (): void => { clearActiveUndoTimerOnly(); dragSnapshotCommitted = false; undoStack.value = []; redoStack.value = []; lastKnownState = cloneMissionFast(mission.value); };

export function beginCoalescedUndo(key: string): void {
  if (!activeUndoSession || activeUndoSession.key !== key) pushUndoAndClearRedo(lastKnownState);
  else clearTimerRef(activeUndoSession.timer);
  activeUndoSession = {
    key,
    timer: globalThis.setTimeout(() => { activeUndoSession = null; }, UNDO_COALESCE_IDLE_MS) as unknown as number,
  };
}

function restoreFromStack(from: ShallowRef<Mission[]>, toastText: string, ttlMs: number, pushTo?: ShallowRef<Mission[]>): boolean {
  if (from.value.length === 0) return false;
  missionSwitchGeneration += 1;
  clearActiveUndoTimerOnly();
  if (pushTo) resetToolIfActive();
  const nextFrom = [...from.value];
  const target = nextFrom.pop()!;
  from.value = nextFrom;
  if (pushTo) pushHistory(pushTo, cloneMissionFast(mission.value));
  mission.value = target;
  lastKnownState = cloneMissionFast(target);
  scheduleCompile(true);
  pushToast('info', toastText, ttlMs);
  return true;
}

export function cancelActiveGizmoDrag(revertIfCommitted = false): boolean {
  const hadSnap = dragSnapshotCommitted;
  dragSnapshotCommitted = false;
  const wasDragging = sceneCtrl?.cancelGizmoDrag() ?? false;
  if (!wasDragging && !hadSnap) return false;
  if (revertIfCommitted && hadSnap) restoreFromStack(undoStack, messages.value.toast.gizmoDragCancelled, 2000);
  return true;
}

export function undoMission(): boolean {
  sceneCtrl?.cancelGizmoDrag();
  dragSnapshotCommitted = false;
  if (isActiveDrawingTool(interactionTool.value) && draftVertices.value.length > 0) {
    const next = draftVertices.value.slice(0, -1);
    draftVertices.value = next;
    sceneCtrl?.renderDraftVertices(next, interactionTool.value !== 'drawPolyline');
    pushToast('info', messages.value.toast.draftVertexUndone, 1800);
    return true;
  }
  return restoreFromStack(undoStack, messages.value.toast.undone, 2200, redoStack);
}

export function redoMission(): boolean {
  if (redoStack.value.length === 0) return false;
  sceneCtrl?.cancelGizmoDrag();
  dragSnapshotCommitted = false;
  return restoreFromStack(redoStack, messages.value.toast.redone, 2200, undoStack);
}

// ---- Theme, Camera, Tools & Scene Sync ----
const cancelPendingFlyTo = (): void => { flyToMissionTimer = clearTimerRef(flyToMissionTimer); };
const clearSaveTimer = (): void => { saveDebounceTimer = clearTimerRef(saveDebounceTimer); };
const resetToolIfActive = (): void => { if (interactionTool.value !== 'select') setTool('select'); };

export function applyTheme(next: EditorTheme): void {
  if (next !== 'dark' && next !== 'light') return;
  theme.value = next;
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = next;
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch { /* ignore */ }
  sceneCtrl?.setTheme(next);
}
export const toggleTheme = (): void => applyTheme(theme.value === 'dark' ? 'light' : 'dark');
export const setBasemap = (config: BasemapConfig): void => { basemapConfig.value = { ...config }; sceneCtrl?.setBasemap(config); };
export const toggleDemoCampus = (next?: boolean): void => { showDemoCampus.value = next ?? !showDemoCampus.value; sceneCtrl?.setDemoCampusVisible(showDemoCampus.value); };
export const toggleGizmo = (next?: boolean): void => { showGizmo.value = next ?? !showGizmo.value; sceneCtrl?.setGizmoVisible(showGizmo.value); };
export const toggleFov = (next?: boolean): void => { showFov.value = next ?? !showFov.value; sceneCtrl?.setFovVisible(showFov.value); sceneCtrl?.renderFrustum(activeFrustum.value); };
export const getSceneController = (): WaylineSceneController | null => sceneCtrl;
export const exitFpvIfActive = (): boolean => (fpvActive.value ? (toggleFpv(), true) : false);

export function setSceneViewMode(mode: SceneViewMode): void {
  cancelPendingFlyTo();
  if (fpvActive.value) { fpvActive.value = false; sceneCtrl?.exitFpvView(); }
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
  resetToolIfActive();
  const vfov = computeCurrentOpticalVfovDeg();
  if (simTelemetry.value && (simPlaying.value || simProgress.value > 0)) {
    fpvActive.value = true;
    sceneViewMode.value = '3d';
    sceneCtrl?.enterFpvPose(simTelemetry.value.position, simTelemetry.value.headingDeg, simTelemetry.value.gimbalPitchDeg, vfov);
    return;
  }
  const wp = selectedWaypoint.value ?? activeWaypoints.value[0] ?? null;
  if (!wp) return;
  selectedWaypointIndex.value ??= 0;
  fpvActive.value = true;
  sceneViewMode.value = '3d';
  sceneCtrl?.enterFpvView(wp, vfov, mission.value.config.heightMode);
}

export function setTool(tool: MapInteractionTool): void {
  cancelActiveGizmoDrag(false);
  interactionTool.value = tool;
  draftVertices.value = [];
  sceneCtrl?.setInteractionTool(tool);
  sceneCtrl?.renderDraftVertices([], false);
}

export function registerSceneController(ctrl: WaylineSceneController | null): void {
  sceneCtrl?.setDragCancelHandler?.(null);
  sceneCtrl = ctrl;
  if (!ctrl) {
    stopSimulation();
    cancelPendingFlyTo();
    dragSnapshotCommitted = false;
    return;
  }
  ctrl.setDragCancelHandler?.(() => { dragSnapshotCommitted = false; });
  ctrl.setTheme(theme.value);
  ctrl.setBasemap(basemapConfig.value);
  ctrl.setDemoCampusVisible(showDemoCampus.value);
  ctrl.setGizmoVisible(showGizmo.value);
  ctrl.setFovVisible(showFov.value);
  ctrl.setInteractionTool(interactionTool.value);
  ctrl.renderNoFlyZones(nfzs.value);
  syncSceneVisuals();
}

export function syncSceneVisuals(): void {
  if (!sceneCtrl) return;
  const errSet = new Set<number>();
  for (const i of compiled.value?.safety.issues ?? []) {
    if (i.severity === 'error' && typeof i.waypointIndex === 'number') errSet.add(i.waypointIndex);
  }
  sceneCtrl.renderMission(mission.value, compiled.value, selectedWaypointIndex.value, errSet);
  sceneCtrl.renderFrustum(activeFrustum.value);
  if (!fpvActive.value) return;
  const vfov = computeCurrentOpticalVfovDeg();
  if (simTelemetry.value && (simPlaying.value || simProgress.value > 0)) {
    sceneCtrl.updateFpvPose(simTelemetry.value.position, simTelemetry.value.headingDeg, simTelemetry.value.gimbalPitchDeg, vfov);
  } else if (selectedWaypoint.value) {
    sceneCtrl.enterFpvView(selectedWaypoint.value, vfov, mission.value.config.heightMode);
  }
}

// ---- Worker Compilation & Local Persistence ----
function applyCompiledArtifacts(r: {
  compiled: CompiledWayline; templateKml: string; waylinesWpml: string; kmzBytes: Uint8Array; djiCompliance: DjiComplianceReport;
}): void {
  compiled.value = r.compiled;
  templateKml.value = r.templateKml;
  waylinesWpml.value = r.waylinesWpml;
  kmzBytes.value = r.kmzBytes;
  djiCompliance.value = r.djiCompliance;
  kmzArtifactsDirty = false;
}

function runWorkerTask(label: string, fn: (gen: number) => Promise<void>): Promise<void> {
  const gen = ++compileGeneration;
  isCompiling.value = true;
  syncWorkerContextIfChanged();
  let task!: Promise<void>;
  task = (async () => {
    try { await fn(gen); }
    catch (err) {
      if (!(err instanceof WorkerCancelledError)) {
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        if (!msg.includes('cancel') && !msg.includes('supersed')) console.error(`[OpenWayline] ${label}:`, err);
      }
    } finally {
      if (gen === compileGeneration) isCompiling.value = false;
      if (latestCompilePromise === task) latestCompilePromise = null;
    }
  })();
  if (gen === compileGeneration) latestCompilePromise = task;
  return task;
}

function clearCachedKmzArtifacts(): void {
  kmzArtifactsDirty = true;
  kmzBytes.value = djiCompliance.value = null;
  templateKml.value = waylinesWpml.value = '';
}

function finalizeCompiledMission(snapshot: Mission, nextCompiled: CompiledWayline): void {
  const wpCount = nextCompiled.waypoints.length;
  if (wpCount < 2 && (simPlaying.value || simProgress.value > 0 || simTelemetry.value !== null)) stopSimulation();
  const prevIdx = selectedWaypointIndex.value;
  if (wpCount === 0) {
    if (prevIdx !== null) cancelActiveGizmoDrag(false);
    selectedWaypointIndex.value = null;
    exitFpvIfActive();
  } else if (prevIdx === null || prevIdx >= wpCount) {
    if (prevIdx !== 0) cancelActiveGizmoDrag(false);
    selectedWaypointIndex.value = 0;
  }
  syncSceneVisuals();
  bridgeObserver?.onMissionCompiled?.(snapshot, nextCompiled);
}

export async function compileCurrentMission(): Promise<void> {
  const snapshot = cloneMissionFast(mission.value);
  const needKmz = kmzModalOpen.value || (snapshot.type === 'waypoint' && snapshot.waypoints.length <= 12);
  await runWorkerTask('Compile error', async (gen) => {
    let nextCompiled: CompiledWayline;
    if (needKmz) {
      const res = await workerClient.compileKmz(snapshot, { djiStrictMode: djiStrictMode.value }, { useCachedContext: true });
      if (gen !== compileGeneration) return;
      applyCompiledArtifacts(res);
      nextCompiled = res.compiled;
    } else {
      const planned = await workerClient.plan(snapshot, undefined, { useCachedContext: true });
      if (gen !== compileGeneration) return;
      nextCompiled = compiled.value = planned;
      clearCachedKmzArtifacts();
    }
    finalizeCompiledMission(snapshot, nextCompiled);
  });
}

export async function materializeKmzArtifacts(): Promise<void> {
  if (!kmzArtifactsDirty && kmzBytes.value && templateKml.value) return;
  const snapshot = cloneMissionFast(mission.value);
  await runWorkerTask('KMZ materialization error', async (gen) => {
    const res = await workerClient.compileKmz(snapshot, { djiStrictMode: djiStrictMode.value }, { useCachedContext: true });
    if (gen !== compileGeneration) return;
    applyCompiledArtifacts(res);
    finalizeCompiledMission(snapshot, res.compiled);
  });
}

function scheduleContextRecompile(): void {
  compileDebounceTimer = clearTimerRef(compileDebounceTimer);
  kmzArtifactsDirty = true;
  void compileCurrentMission();
}

export function scheduleCompile(immediate = false): void {
  compileDebounceTimer = clearTimerRef(compileDebounceTimer);
  kmzArtifactsDirty = true;
  mutationRevision += 1;
  missionModifiedSeq += 1;
  mission.value.updatedAt = new Date().toISOString();
  lastKnownState = cloneMissionFast(mission.value);
  scheduleAutoSave();
  if (immediate) return void compileCurrentMission();
  compileDebounceTimer = globalThis.setTimeout(() => { compileDebounceTimer = null; void compileCurrentMission(); }, 16) as unknown as number;
}

function persistMissionSnapshotLocally(target: Mission): Promise<void> {
  if (deletedMissionIds.has(target.id)) return dbWriteChain;
  const snap = cloneMissionFast(target);
  savedMissions.value = [snap, ...savedMissions.value.filter((m) => m.id !== snap.id)];
  return (dbWriteChain = dbWriteChain.then(() => (deletedMissionIds.has(snap.id) ? undefined : saveMissionToDb(snap))).catch(() => {}));
}
function scheduleAutoSave(): void {
  clearSaveTimer();
  saveDebounceTimer = globalThis.setTimeout(() => { saveDebounceTimer = null; void persistMissionSnapshotLocally(mission.value); }, 450) as unknown as number;
}
export function flushPendingAutoSave(): Promise<void> {
  if (saveDebounceTimer === null) return dbWriteChain;
  clearSaveTimer();
  if (deletedMissionIds.has(mission.value.id)) return dbWriteChain;
  return persistMissionSnapshotLocally(mission.value);
}
export const persistCurrentMissionLocally = async (): Promise<void> => { clearSaveTimer(); await persistMissionSnapshotLocally(mission.value); };

export async function initStudio(): Promise<void> {
  if (activeBootCount === 0) {
    activeBootBaselineMissionSeq = missionModifiedSeq;
    activeBootBaselineClearSeq = savedMissionsClearedSeq;
    activeBootBaselineNfzSeq = nfzsModifiedSeq;
  }
  activeBootCount += 1;
  const myBootGen = ++bootGeneration;
  try {
    applyTheme(theme.value);
    const initialCompile = compileCurrentMission();
    const initialCompileGen = compileGeneration;
    if (typeof window !== 'undefined' && LOOPBACK_HOSTS.includes(window.location.hostname)) void probeLocalServer();
    const [storedMissions, storedNfzs] = await Promise.all([loadAllMissionsFromDb(), loadNfzsFromDb()]);
    if (myBootGen !== bootGeneration) return;
    const missionModified = missionModifiedSeq !== activeBootBaselineMissionSeq;
    const savedMissionsCleared = savedMissionsClearedSeq !== activeBootBaselineClearSeq;
    const nfzsModified = nfzsModifiedSeq !== activeBootBaselineNfzSeq;
    const cleanNfzs = sanitizeNoFlyZones(storedNfzs);
    const prevNfzCount = nfzs.value.length;
    const nfzsChanged = !nfzsModified && (cleanNfzs.length > 0 || prevNfzCount > 0);
    if (!nfzsModified) {
      if (nfzsChanged) {
        contextRevision += 1;
        kmzArtifactsDirty = true;
      }
      nfzs.value = cleanNfzs;
      sceneCtrl?.renderNoFlyZones(cleanNfzs);
    }
    const survivingStored = savedMissionsCleared
      ? []
      : storedMissions.filter((m) => !deletedMissionIds.has(m.id));
    if (survivingStored.length > 0) {
      if (missionModified) {
        const existingIds = new Set(savedMissions.value.map((m) => m.id));
        savedMissions.value = [...savedMissions.value, ...survivingStored.filter((m) => !existingIds.has(m.id))];
        if (nfzsChanged) await compileCurrentMission();
      } else {
        savedMissions.value = survivingStored;
        clearCachedKmzArtifacts();
        mission.value = cloneMissionFast(survivingStored[0]!);
        lastKnownState = cloneMissionFast(mission.value);
        await compileCurrentMission();
      }
    } else if (!missionModified) {
      lastKnownState = cloneMissionFast(mission.value);
      void persistCurrentMissionLocally();
      if (nfzsChanged || (compileGeneration !== initialCompileGen && (isCompiling.value || compiled.value === null))) {
        await compileCurrentMission();
      } else if (compileGeneration === initialCompileGen) {
        await initialCompile;
      }
    } else if (nfzsChanged) {
      await compileCurrentMission();
    }
    while (latestCompilePromise && myBootGen === bootGeneration) await latestCompilePromise;
  } finally {
    activeBootCount -= 1;
  }
}

function resetTransientBeforeLoad(): void {
  stopSimulation();
  cancelPendingFlyTo();
  if (fpvActive.value) { fpvActive.value = false; sceneCtrl?.exitFpvView(); }
  setTool('select');
}

function createPresetKeepingContext(type: MissionType): Mission {
  const preset = createCampusPresetMission(type, mission.value.droneId, mission.value.id);
  preset.createdAt = mission.value.createdAt;
  preset.config.heightMode = mission.value.config.heightMode;
  return preset;
}

function makeFreshUserMission(type: MissionType): Mission {
  const fresh = createCampusPresetMission(type, mission.value.droneId, `mission_user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`);
  const num = savedMissions.value.length + 1;
  fresh.name = locale.value === 'zh' ? `新建航线任务 ${num}` : `Mission ${num}`;
  return fresh;
}

export function loadMissionIntoEditor(nextMission: Mission, fly = true, recordUndo = false, persistImmediately = false): void {
  missionSwitchGeneration += 1;
  missionModifiedSeq += 1;
  const currentDeleted = deletedMissionIds.has(mission.value.id);
  mission.value.id !== nextMission.id && !currentDeleted ? void flushPendingAutoSave() : clearSaveTimer();
  deletedMissionIds.delete(nextMission.id);
  recordUndo && !currentDeleted ? commitUndoSnapshot() : clearActiveUndoTimerOnly();
  resetTransientBeforeLoad();
  clearCachedKmzArtifacts();
  mission.value = cloneMissionFast(nextMission);
  lastKnownState = cloneMissionFast(mission.value);
  selectedWaypointIndex.value = 0;
  scheduleCompile(true);
  if (persistImmediately) void persistCurrentMissionLocally();
  if (fly) {
    flyToMissionTimer = globalThis.setTimeout(() => {
      flyToMissionTimer = null;
      if (!fpvActive.value) sceneCtrl?.flyToMission(activeWaypoints.value, mission.value.config.heightMode);
    }, 180) as unknown as number;
  }
}

export const switchMissionMode = (nextType: MissionType): void => {
  missionModifiedSeq += 1;
  if (mission.value.type !== nextType) loadMissionIntoEditor(createPresetKeepingContext(nextType), true, true);
};
export const loadCampusSample = (type: MissionType): void => {
  missionModifiedSeq += 1;
  loadMissionIntoEditor(createCampusPresetMission(type, mission.value.droneId, getDeterministicPresetId(type)), true, true, true);
};

export function createNewMission(type: MissionType = 'waypoint'): void {
  missionModifiedSeq += 1;
  loadMissionIntoEditor(makeFreshUserMission(type), true, true, true);
  pushToast('success', messages.value.toast.missionSaved);
}

export async function clearInactiveSavedMissions(): Promise<void> {
  missionModifiedSeq += 1;
  savedMissionsClearedSeq += 1;
  clearSaveTimer();
  const activeSnap = cloneMissionFast(mission.value);
  savedMissions.value = [activeSnap];
  const op = (dbWriteChain = dbWriteChain.then(async () => {
    await clearAllMissionsFromDb();
    await saveMissionToDb(activeSnap);
  }).catch(() => {}));
  await op;
  pushToast('info', messages.value.toast.savedCleared, 2400);
}

export async function removeSavedMission(id: string): Promise<void> {
  missionModifiedSeq += 1;
  deletedMissionIds.add(id);
  if (mission.value.id === id) clearSaveTimer();
  savedMissions.value = savedMissions.value.filter((m) => m.id !== id);
  undoStack.value = undoStack.value.filter((m) => m.id !== id);
  redoStack.value = redoStack.value.filter((m) => m.id !== id);
  const deleteOp = (dbWriteChain = dbWriteChain.then(() => deleteMissionFromDb(id)).catch(() => {}));
  if (mission.value.id === id) {
    if (savedMissions.value.length > 0) {
      loadMissionIntoEditor(savedMissions.value[0]!, false, false);
    } else {
      loadMissionIntoEditor(makeFreshUserMission('waypoint'), true, false, true);
      pushToast('success', messages.value.toast.missionSaved);
    }
  }
  await deleteOp;
}

// ---- Waypoint Manipulation & ENU Dragging ----
export function selectWaypoint(index: number | null): void {
  if (index !== selectedWaypointIndex.value) cancelActiveGizmoDrag(false);
  selectedWaypointIndex.value = index;
  sceneCtrl?.updateSelectedWaypointVisual(index);
  if (fpvActive.value && !simPlaying.value && selectedWaypoint.value) {
    sceneCtrl?.enterFpvView(selectedWaypoint.value, computeCurrentOpticalVfovDeg(), mission.value.config.heightMode);
  }
}

export function addWaypointAt(pos: GeoPoint3D): void {
  commitUndoSnapshot();
  if (mission.value.type !== 'waypoint') {
    missionSwitchGeneration += 1;
    stopSimulation();
    cancelActiveGizmoDrag(false);
    cancelPendingFlyTo();
    mission.value = cloneMissionFast(createPresetKeepingContext('waypoint'));
  }
  const idx = mission.value.waypoints.length;
  const cfg = mission.value.config;
  mission.value.waypoints = [...mission.value.waypoints, {
    id: `wp_${Date.now().toString(36)}_${idx}`, index: idx, lng: pos.lng, lat: pos.lat,
    alt: pos.alt > 5 ? Number((pos.alt + 12).toFixed(1)) : cfg.globalAltitudeM,
    speedMs: cfg.globalSpeedMs, headingDeg: 0, headingMode: cfg.globalHeadingMode,
    gimbalPitchDeg: -25, turnMode: cfg.globalTurnMode,
    actions: [{ id: `act_${Date.now().toString(36)}`, type: 'takePhoto' }],
  }];
  selectedWaypointIndex.value = idx;
  scheduleCompile(true);
}

export function updateWaypointAt(index: number, patch: Partial<Waypoint>, immediate = false, undoMode?: UndoMode): void {
  if (mission.value.type !== 'waypoint' || index < 0 || index >= mission.value.waypoints.length) return;
  applyUndoMode(undoMode);
  const next = [...mission.value.waypoints];
  next[index] = { ...next[index]!, ...patch };
  mission.value.waypoints = next;
  scheduleCompile(immediate);
}

export function handleWaypointEnuDrag(index: number, pos: GeoPoint3D, axis: EnuAxis, isFinal: boolean): void {
  if (!Number.isFinite(pos.lng) || !Number.isFinite(pos.lat) || !Number.isFinite(pos.alt)) {
    if (isFinal) dragSnapshotCommitted = false;
    return;
  }
  const m = mission.value;
  const validWaypoint = m.type === 'waypoint' && index >= 0 && index < m.waypoints.length;
  const paramTarget = m.type !== 'waypoint' && axis === 'up'
    ? ((m.type === 'mapping2d' || m.type === 'mapping3d') ? m.areaParams
      : m.type === 'mappingStrip' ? m.stripParams
      : m.type === 'targetDetection' ? m.patrolParams : null)
    : null;
  if (!validWaypoint && !paramTarget) {
    if (isFinal) dragSnapshotCommitted = false;
    return;
  }
  if (!dragSnapshotCommitted) { commitUndoSnapshot(); dragSnapshotCommitted = true; }
  if (isFinal) dragSnapshotCommitted = false;
  const hm = m.config.heightMode;
  const curWp = activeWaypoints.value[index];
  const groundOffset = (hm === 'aboveGroundLevel' || hm === 'realTimeFollowSurface') && typeof curWp?.groundAlt === 'number' && Number.isFinite(curWp.groundAlt) ? curWp.groundAlt : 0;
  const logicalAlt = Math.max(2, Number((pos.alt - groundOffset).toFixed(1)));
  if (validWaypoint) {
    return updateWaypointAt(index, { lng: Number(pos.lng.toFixed(7)), lat: Number(pos.lat.toFixed(7)), alt: logicalAlt }, isFinal);
  }
  if (paramTarget) { paramTarget.altitudeM = m.config.globalAltitudeM = clampAlt(Math.round(logicalAlt)); scheduleCompile(isFinal); }
}

export function reorderWaypoint(index: number, delta: -1 | 1): void {
  cancelActiveGizmoDrag(false);
  const target = index + delta;
  const list = [...mission.value.waypoints];
  if (target < 0 || target >= list.length) return;
  commitUndoSnapshot();
  list.splice(target, 0, list.splice(index, 1)[0]!);
  mission.value.waypoints = reindexWaypoints(list);
  selectedWaypointIndex.value = target;
  scheduleCompile(true);
}

export function deleteWaypoint(index: number): void {
  cancelActiveGizmoDrag(false);
  if (index < 0 || index >= mission.value.waypoints.length) return;
  commitUndoSnapshot();
  const list = reindexWaypoints(mission.value.waypoints.filter((_, i) => i !== index));
  mission.value.waypoints = list;
  selectedWaypointIndex.value = list.length > 0 ? Math.min(index, list.length - 1) : null;
  scheduleCompile(true);
}

export function deleteSelectedWaypoint(): boolean {
  const idx = selectedWaypointIndex.value;
  if (mission.value.type !== 'waypoint' || idx === null || idx < 0 || idx >= mission.value.waypoints.length) return false;
  deleteWaypoint(idx);
  pushToast('info', messages.value.toast.wpDeleted, 2500);
  return true;
}

function mutateWpActions(wpIndex: number, fn: (wp: Waypoint) => WaypointAction[], immediate: boolean, undoMode?: UndoMode): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
  undoMode ? applyUndoMode(undoMode) : commitUndoSnapshot();
  updateWaypointAt(wpIndex, { actions: fn(wp) }, immediate);
}

export function addWaypointAction(wpIndex: number, type: WaypointActionType): void {
  mutateWpActions(wpIndex, (wp) => {
    const defaults: Partial<Record<WaypointActionType, Partial<WaypointAction>>> = {
      takePhoto: { fileSuffix: `shot_${wp.actions.length + 1}` }, gimbalRotate: { gimbalPitchDeg: -45 },
      orientedShoot: { gimbalPitchDeg: wp.gimbalPitchDeg ?? -20, aircraftHeadingDeg: wp.headingDeg ?? 0 },
      zoom: { zoomRatio: 2 }, hover: { hoverTimeSec: 3 }, rotateYaw: { aircraftHeadingDeg: 90 }, panoShot: { panoMode: 'panoShot_360' },
    };
    return [...wp.actions, { id: `act_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 5)}`, type, ...defaults[type] }];
  }, true);
}
export const updateWaypointAction = (wpIndex: number, actionId: string, patch: Partial<WaypointAction>, undoMode?: UndoMode): void =>
  mutateWpActions(wpIndex, (wp) => wp.actions.map((a) => (a.id === actionId ? { ...a, ...patch } : a)), undoMode === undefined || Boolean(undoMode.discrete), undoMode);
export const removeWaypointAction = (wpIndex: number, actionId: string): void =>
  mutateWpActions(wpIndex, (wp) => wp.actions.filter((a) => a.id !== actionId), true);

// ---- Interactive Map Drawing & Campus Geometry Helpers ----
export function handleMapClick(pos: GeoPoint3D): void {
  const tool = interactionTool.value;
  if (tool === 'addWaypoint') return addWaypointAt(pos);
  if (tool === 'pickCenter') {
    if (!mission.value.solidParams) return;
    commitUndoSnapshot();
    mission.value.solidParams.center = { lng: pos.lng, lat: pos.lat };
    setTool('select');
    return scheduleCompile(true);
  }
  if (isActiveDrawingTool(tool)) {
    draftVertices.value = [...draftVertices.value, { lng: pos.lng, lat: pos.lat }];
    sceneCtrl?.renderDraftVertices(draftVertices.value, tool !== 'drawPolyline');
  }
}

export function finishDrawing(): boolean {
  const tool = interactionTool.value;
  const pts = [...draftVertices.value];
  const needsPoly = tool === 'drawPolygon' || tool === 'drawNfz';
  if (pts.length < (needsPoly ? 3 : 2)) {
    pushToast('warning', needsPoly ? messages.value.toast.drawNeedMorePolygon : messages.value.toast.drawNeedMorePolyline);
    return false;
  }
  const m = mission.value;
  if (tool === 'drawPolygon') {
    commitUndoSnapshot();
    if ((m.type === 'mapping2d' || m.type === 'mapping3d') && m.areaParams) { m.areaParams.polygon = pts; scheduleCompile(true); }
    else if (m.type === 'targetDetection' && m.patrolParams) { m.patrolParams.mode = 'area'; m.patrolParams.polygon = pts; scheduleCompile(true); }
  } else if (tool === 'drawPolyline') {
    commitUndoSnapshot();
    if (m.type === 'mappingStrip' && m.stripParams) { m.stripParams.polyline = pts; scheduleCompile(true); }
    else if (m.type === 'facade' && m.facadeParams) { m.facadeParams.baseline = pts; scheduleCompile(true); }
    else if (m.type === 'targetDetection' && m.patrolParams) { m.patrolParams.mode = 'route'; m.patrolParams.route = pts; scheduleCompile(true); }
  } else if (tool === 'drawNfz') {
    const idx = nfzs.value.length + 1;
    setNoFlyZones([...nfzs.value, makeNfz(`nfz_${Date.now().toString(36)}_${++nfzIdSeq}`, locale.value === 'zh' ? `禁飞区 ${idx}` : `NFZ Zone ${idx}`, pts, 'manual-draw')]);
  }
  setTool('select');
  return true;
}

export function toggleDrawingTool(tool: 'drawPolygon' | 'drawPolyline' | 'drawNfz'): void {
  if (interactionTool.value === tool) { draftVertices.value.length === 0 ? setTool('select') : finishDrawing(); return; }
  setTool(tool);
  if (isNarrowViewport()) leftDrawerOpen.value = rightDrawerOpen.value = false;
}

export function applyDemoGeometryForActiveMode(): void {
  resetToolIfActive();
  commitUndoSnapshot();
  const m = mission.value;
  if ((m.type === 'mapping2d' || m.type === 'mapping3d') && m.areaParams) m.areaParams.polygon = clonePts(DEMO_SURVEY_POLYGON);
  else if (m.type === 'mappingStrip' && m.stripParams) m.stripParams.polyline = clonePts(DEMO_CORRIDOR_POLYLINE);
  else if (m.type === 'facade' && m.facadeParams) m.facadeParams.baseline = clonePts(DEMO_MAIN_TOWER.southFacadeBaseline);
  else if ((m.type === 'mappingPrism' || m.type === 'mappingCylinder') && m.solidParams) {
    m.solidParams.center = { ...DEMO_MAIN_TOWER.center };
    if (m.type === 'mappingPrism') m.solidParams.footprint = clonePts(DEMO_MAIN_TOWER.footprint);
  } else if (m.type === 'surfaceInspect' && m.surfaceInspectParams) {
    m.surfaceInspectParams.volumes = [{ ...cloneInspectVolumeFast(DEMO_CAMPUS_VOLUMES[0]!), baseHeightM: 14 }];
  } else if (m.type === 'targetDetection' && m.patrolParams) m.patrolParams.route = clonePts(DEMO_PATROL_ROUTE);
  scheduleCompile(true);
  sceneCtrl?.flyToCampus(0.7);
}

export function applyGsdToAreaAltitude(targetGsdCm: number): void {
  if (!mission.value.areaParams || !Number.isFinite(targetGsdCm)) return;
  beginCoalescedUndo('area:targetGsdCm');
  mission.value.areaParams.targetGsdCm = targetGsdCm;
  mission.value.areaParams.altitudeM = clampAlt(Math.round(computeAltitudeForGsd(targetGsdCm, activeDrone.value.camera, 1)));
  scheduleCompile();
}

export function applyAreaAltitudeM(altitudeM: number): void {
  if (!mission.value.areaParams || !Number.isFinite(altitudeM)) return;
  beginCoalescedUndo('area.altitudeM');
  const clamped = (mission.value.areaParams.altitudeM = clampAlt(altitudeM));
  mission.value.areaParams.targetGsdCm = Number(Math.max(0.1, computeGsdCm(clamped, activeDrone.value.camera, 1)).toFixed(2));
  scheduleCompile();
}

// ---- No-Fly Zones, 3D Models & GeoTIFF DEM ----
export function setNoFlyZones(next: NoFlyZone[]): void {
  nfzsModifiedSeq += 1;
  contextRevision += 1;
  const clean = sanitizeNoFlyZones(next);
  nfzs.value = clean;
  void saveNfzsToDb(clean);
  sceneCtrl?.renderNoFlyZones(clean);
  scheduleContextRecompile();
}
export function addDemoNfzNearCampus(): void {
  resetToolIfActive();
  setNoFlyZones([...nfzs.value, makeNfz(
    `nfz_demo_${Date.now().toString(36)}_${++nfzIdSeq}`,
    locale.value === 'zh' ? '东侧直升机坪禁飞区' : 'East Heliport Restricted Airspace',
    clonePts(DEMO_NFZ_POLYGON), 'demo-campus', 140,
  )]);
  bottomDrawerOpen.value = true;
  bottomTab.value = 'safety';
}
export const removeNfz = (id: string): void => setNoFlyZones(nfzs.value.filter((z) => z.id !== id));

export async function importNfzGeoJsonFile(file: File): Promise<boolean> {
  try {
    const parsed = JSON.parse(await file.text()) as {
      type?: string;
      features?: Array<{ properties?: { name?: string; maxAltM?: number }; geometry?: { type?: string; coordinates?: number[][][] } }>;
      geometry?: { type?: string; coordinates?: number[][][] };
    };
    const features = parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)
      ? parsed.features
      : [{ properties: { name: file.name.replace(/\.[^.]+$/, '') }, geometry: parsed.geometry ?? (parsed as { type?: string; coordinates?: number[][][] }) }];
    const added: NoFlyZone[] = [];
    for (const feat of features) {
      const coords = feat?.geometry?.type === 'Polygon' ? feat.geometry.coordinates?.[0] : undefined;
      if (!Array.isArray(coords)) continue;
      const ring = coords
        .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1])))
        .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) }));
      if (ring.length < 3) continue;
      const n = nfzs.value.length + added.length + 1;
      added.push(makeNfz(`nfz_gj_${Date.now().toString(36)}_${++nfzIdSeq}`, feat.properties?.name || (locale.value === 'zh' ? `导入禁飞区 ${n}` : `Imported NFZ ${n}`), ring, file.name, feat.properties?.maxAltM ?? 150));
    }
    const validAdded = sanitizeNoFlyZones(added);
    if (validAdded.length === 0) { pushToast('error', messages.value.toast.nfzEmptyError); return false; }
    resetToolIfActive();
    setNoFlyZones([...nfzs.value, ...validAdded]);
    pushToast('success', `${messages.value.toast.nfzImported} (${validAdded.length})`);
    return true;
  } catch (err) {
    pushToast('error', `${messages.value.toast.nfzImportError}: ${formatErrorMessage(err)}`);
    return false;
  }
}

export async function load3DTilesUrl(url: string, name?: string, rethrow = false): Promise<boolean> {
  if (!sceneCtrl) return false;
  try {
    const item = await sceneCtrl.load3DTileset(url, name);
    loadedAssets.value = [...loadedAssets.value, item];
    pushToast('success', `${messages.value.toast.tilesLoaded}: ${item.name}`);
    return true;
  } catch (err) {
    pushToast('error', `${messages.value.toast.tilesError}: ${formatErrorMessage(err)}`);
    if (rethrow) throw err;
    return false;
  }
}
export function loadLocalGltf(file: File): void {
  if (!sceneCtrl) return;
  loadedAssets.value = [...loadedAssets.value, sceneCtrl.loadLocalGltfFile(file, DEMO_CAMPUS_CENTER)];
  pushToast('success', `${messages.value.toast.gltfLoaded}: ${file.name}`);
}
export const focusLoadedAsset = (asset: LoadedAssetItem): void => { cancelPendingFlyTo(); exitFpvIfActive(); sceneCtrl?.flyToAsset(asset); };
export const removeLoadedAsset = (asset: LoadedAssetItem): void => { sceneCtrl?.removeAsset(asset); loadedAssets.value = loadedAssets.value.filter((a) => a.id !== asset.id); };
export const clearElevationGrid = (): void => {
  demLoadGeneration += 1;
  contextRevision += 1;
  elevationGrid.value = null;
  scheduleContextRecompile();
};
export function toggleLoadedAssetVisibility(assetId: string): void {
  loadedAssets.value = loadedAssets.value.map((item) => {
    if (item.id !== assetId) return item;
    const updated = { ...item, visible: !item.visible };
    sceneCtrl?.setAssetVisible(updated, updated.visible);
    return updated;
  });
}

export async function loadGeoTiffFile(file: File): Promise<boolean> {
  const myDemGen = ++demLoadGeneration;
  try {
    const buf = await file.arrayBuffer();
    if (myDemGen !== demLoadGeneration) return false;
    const grid = await workerClient.parseGeoTiff(buf, file.name);
    if (myDemGen !== demLoadGeneration) return false;
    contextRevision += 1;
    elevationGrid.value = grid;
    scheduleContextRecompile();
    pushToast('success', `${messages.value.toast.demLoaded} (${grid.width}×${grid.height})`);
    return true;
  } catch (err) {
    if (myDemGen === demLoadGeneration) {
      pushToast('error', `${messages.value.toast.demError}: ${formatErrorMessage(err)}`);
    }
    return false;
  }
}

export function loadSampleCampusDem(): void {
  demLoadGeneration += 1;
  contextRevision += 1;
  const grid = createSyntheticDemGrid(DEMO_CAMPUS_CENTER, {
    spanDeg: 0.008, resolution: 48, baseElevationM: 6, hillHeightM: 22,
    sourceName: locale.value === 'zh' ? '园区示例山地高程 (DEM)' : 'Campus Synthetic Hill DEM (Sample)',
  });
  elevationGrid.value = grid;
  bottomDrawerOpen.value = true;
  bottomTab.value = 'profile';
  scheduleContextRecompile();
  pushToast('success', `${messages.value.toast.demLoaded} (${grid.width}×${grid.height})`);
}

export function stepFpvWaypoint(delta: -1 | 1): void {
  const count = activeWaypoints.value.length;
  if (count === 0) return;
  if (simPlaying.value || simTelemetry.value) stopSimulation();
  selectWaypoint(((selectedWaypointIndex.value ?? 0) + delta + count) % count);
}

export function targetAllCampusVolumes(): void {
  if (mission.value.type !== 'surfaceInspect' || !mission.value.surfaceInspectParams) return;
  resetToolIfActive();
  commitUndoSnapshot();
  mission.value.surfaceInspectParams.volumes = DEMO_CAMPUS_VOLUMES.map((v) => ({ ...cloneInspectVolumeFast(v), baseHeightM: Math.max(14, v.baseHeightM) }));
  scheduleCompile(true);
}

// ---- KMZ Export & Import Round-Trip ----
const isTrimFilenameChar = (c: number): boolean => c === 46 || c === 95 || c === 45;
function trimFilenameEdges(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isTrimFilenameChar(s.charCodeAt(start))) start += 1;
  while (end > start && isTrimFilenameChar(s.charCodeAt(end - 1))) end -= 1;
  return s.slice(start, end);
}
export function sanitizeKmzFileName(rawName: string | undefined | null): string {
  const collapsed = (rawName ?? '').trim().replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_');
  const cleaned = trimFilenameEdges(trimFilenameEdges(collapsed).slice(0, 64));
  return `${cleaned || 'openwayline-mission'}.kmz`;
}
export function ensureNonBlankMissionName(): string {
  const trimmed = (mission.value.name ?? '').trim();
  if (trimmed.length > 0) return trimmed;
  const fallback = (mission.value.name = messages.value.right.untitledMission);
  lastKnownState = cloneMissionFast(mission.value);
  scheduleAutoSave();
  return fallback;
}
export function setDjiStrictMode(enabled: boolean): void {
  if (djiStrictMode.value === enabled) return;
  djiStrictMode.value = enabled;
  contextRevision += 1;
  scheduleContextRecompile();
}

function assertExportableWaypoints(wpCount: number, distinctCount: number): void {
  if (wpCount === 0) {
    pushToast('error', messages.value.toast.kmzEmptyError);
    throw new Error('EMPTY_WAYLINE: Cannot export KMZ when mission contains 0 waypoints');
  }
  if (distinctCount < 2) {
    pushToast('error', messages.value.toast.kmzInsufficientWaypointsError);
    throw new Error('INSUFFICIENT_WAYPOINTS: Cannot export KMZ when mission has fewer than 2 distinct waypoints (>= 0.6m apart)');
  }
}

export async function compileKmzSnapshot(options?: { djiStrictMode?: boolean }): Promise<KmzSnapshotResult> {
  const strict = options?.djiStrictMode ?? djiStrictMode.value;
  const fileName = sanitizeKmzFileName(mission.value.name);
  if (!kmzArtifactsDirty && strict === djiStrictMode.value && kmzBytes.value && djiCompliance.value) {
    return {
      kmzBytes: kmzBytes.value, fileName, templateKml: templateKml.value, waylinesWpml: waylinesWpml.value,
      djiCompliance: djiCompliance.value, waypointCount: activeWaypoints.value.length, distinctWaypointCount: executableWaypointCount.value,
    };
  }
  syncWorkerContextIfChanged();
  const [snapGen, snapRev, snapCtx, snapDem, snapNfzs] = [compileGeneration, mutationRevision, contextRevision, lastStagedDem, lastStagedNfzs];
  const snapshot = cloneMissionFast(mission.value);
  const res = await workerClient.compileKmz(snapshot, { djiStrictMode: strict }, { channel: null, useCachedContext: true });
  if (strict === djiStrictMode.value && snapGen === compileGeneration && snapRev === mutationRevision && snapCtx === contextRevision && snapDem === lastStagedDem && snapNfzs === lastStagedNfzs) {
    applyCompiledArtifacts(res);
  }
  return {
    kmzBytes: res.kmzBytes, fileName, templateKml: res.templateKml, waylinesWpml: res.waylinesWpml,
    djiCompliance: res.djiCompliance, waypointCount: res.compiled.waypoints.length,
    distinctWaypointCount: countDistinctExecutableWaypoints(res.compiled.waypoints, snapshot.config.heightMode),
  };
}

export async function exportCurrentKmz(options?: { djiStrictMode?: boolean }): Promise<KmzSnapshotResult> {
  assertExportableWaypoints(activeWaypoints.value.length, canExportKmz.value ? 2 : 1);
  const result = await compileKmzSnapshot(options);
  assertExportableWaypoints(result.waypointCount, result.distinctWaypointCount);
  const url = URL.createObjectURL(new Blob([new Uint8Array(result.kmzBytes)], { type: 'application/vnd.google-earth.kmz' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: result.fileName });
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
  bridgeObserver?.onSaveRequested?.(mission.value, result.kmzBytes);
  pushToast('success', `${messages.value.toast.kmzExported} (${result.fileName})`);
  return result;
}
export const triggerUiKmzExport = async (): Promise<boolean> => { try { await exportCurrentKmz(); return true; } catch { return false; } };

async function runImportKmzBytes(
  bytes: Uint8Array | ArrayBuffer,
  myImportGen: number,
): Promise<{ mission: Mission; warnings: string[]; superseded?: boolean }> {
  try {
    const rawBytes = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes.slice(0));
    const parsed = await workerClient.parseKmz(rawBytes);
    if (myImportGen !== missionSwitchGeneration) return { mission: parsed.mission, warnings: parsed.warnings, superseded: true };
    const ctxBeforeValidate = contextRevision;
    const strictBeforeValidate = djiStrictMode.value;
    const nfzsBeforeValidate = nfzs.value;
    const demBeforeValidate = elevationGrid.value;
    const compliance = await workerClient.validateDjiCompliance(rawBytes, { strictTemplate: strictBeforeValidate });
    if (myImportGen !== missionSwitchGeneration) return { mission: parsed.mission, warnings: parsed.warnings, superseded: true };
    syncWorkerContextIfChanged();
    let nextCompiled = parsed.compiled;
    let replannedWithDem = false;
    if (nfzs.value.length > 0 || elevationGrid.value !== null) {
      replannedWithDem = elevationGrid.value !== null;
      const replanned = await workerClient.plan(cloneMissionFast(parsed.mission), undefined, { channel: null, useCachedContext: true });
      if (myImportGen !== missionSwitchGeneration) return { mission: parsed.mission, warnings: parsed.warnings, superseded: true };
      if ((!replanned.actionTriggers || replanned.actionTriggers.length === 0) && parsed.compiled.actionTriggers?.length) {
        replanned.actionTriggers = parsed.compiled.actionTriggers;
      }
      nextCompiled = replanned;
    }
    if (mission.value.id !== parsed.mission.id && !deletedMissionIds.has(mission.value.id)) await flushPendingAutoSave();
    else clearSaveTimer();
    if (myImportGen !== missionSwitchGeneration) return { mission: parsed.mission, warnings: parsed.warnings, superseded: true };
    compileDebounceTimer = clearTimerRef(compileDebounceTimer);
    compileGeneration += 1;
    latestCompilePromise = null;
    mutationRevision += 1;
    isCompiling.value = false;
    missionModifiedSeq += 1;
    deletedMissionIds.delete(parsed.mission.id);
    resetTransientBeforeLoad();
    commitUndoSnapshot();
    parsed.mission.updatedAt = new Date().toISOString();
    mission.value = parsed.mission;
    lastKnownState = cloneMissionFast(parsed.mission);
    applyCompiledArtifacts({ compiled: nextCompiled, templateKml: parsed.templateKml, waylinesWpml: parsed.waylinesWpml, kmzBytes: rawBytes, djiCompliance: compliance });
    const contextStale = contextRevision !== ctxBeforeValidate
      || djiStrictMode.value !== strictBeforeValidate
      || nfzs.value !== nfzsBeforeValidate
      || elevationGrid.value !== demBeforeValidate;
    const ctxAtCommit = contextRevision;
    if (contextStale || replannedWithDem) {
      kmzArtifactsDirty = true;
      if (contextStale && djiStrictMode.value !== strictBeforeValidate) djiCompliance.value = null;
    }
    selectedWaypointIndex.value = nextCompiled.waypoints.length > 0 ? 0 : null;
    const persistPromise = persistCurrentMissionLocally();
    syncSceneVisuals();
    bridgeObserver?.onMissionCompiled?.(parsed.mission, nextCompiled);
    if (myImportGen === missionSwitchGeneration) {
      if (!fpvActive.value) sceneCtrl?.flyToMission(nextCompiled.waypoints, parsed.mission.config.heightMode);
      pushToast('success', `${messages.value.toast.kmzImported}: ${parsed.mission.name}`);
      if (contextStale && contextRevision === ctxAtCommit) scheduleContextRecompile();
      else if (replannedWithDem && kmzModalOpen.value && contextRevision === ctxAtCommit) void materializeKmzArtifacts();
    }
    await persistPromise;
    return { mission: parsed.mission, warnings: parsed.warnings };
  } catch (err) {
    if (myImportGen === missionSwitchGeneration) {
      pushToast('error', `${messages.value.toast.kmzImportError}: ${formatErrorMessage(err)}`);
    }
    throw err;
  }
}

export function importKmzBytes(bytes: Uint8Array | ArrayBuffer): Promise<{ mission: Mission; warnings: string[]; superseded?: boolean }> {
  return runImportKmzBytes(bytes, ++missionSwitchGeneration);
}

export async function importKmzFile(file: File): Promise<boolean> {
  const myImportGen = ++missionSwitchGeneration;
  try {
    const buf = await file.arrayBuffer();
    if (myImportGen !== missionSwitchGeneration) return false;
    const res = await runImportKmzBytes(buf, myImportGen);
    return !res.superseded;
  } catch {
    return false;
  }
}

// ---- Optional Local Server Sync ----
function handleServerError(err: unknown, onNotFound?: () => void): void {
  if (err instanceof ServerHttpError && err.status === 404 && onNotFound) { serverConnected.value = true; return onNotFound(); }
  if (err instanceof ServerHttpError && err.status < 500) { serverConnected.value = true; return pushToast('warning', `${messages.value.toast.serverRejected}: ${err.message}`); }
  serverConnected.value = false;
  pushToast('warning', messages.value.toast.serverError);
}
export const probeLocalServer = async (): Promise<boolean> => (serverConnected.value = await checkServerHealth(serverUrl.value));
export const dismissServerMissions = (): void => { serverMissions.value = []; };

export async function pushMissionToLocalServer(): Promise<void> {
  ensureNonBlankMissionName();
  try {
    await saveMissionToServer(mission.value, serverUrl.value);
    serverConnected.value = true;
    if (serverMissions.value.length > 0) {
      const snap = cloneMissionFast(mission.value);
      const idx = serverMissions.value.findIndex((m) => m.id === snap.id);
      serverMissions.value = idx >= 0 ? serverMissions.value.map((m, i) => (i === idx ? snap : m)) : [snap, ...serverMissions.value];
    }
    pushToast('success', messages.value.toast.serverSaved);
  } catch (err) { handleServerError(err); }
}

export async function selectServerMission(item: Mission): Promise<boolean> {
  const mySelectGen = ++missionSwitchGeneration;
  try {
    const fresh = await fetchMissionByIdFromServer(item.id, serverUrl.value);
    serverConnected.value = true;
    serverMissions.value = serverMissions.value.map((m) => (m.id === fresh.id ? fresh : m));
    if (mySelectGen !== missionSwitchGeneration) return false;
    loadMissionIntoEditor(fresh, true, true, true);
    pushToast('success', `${messages.value.toast.serverLoaded}: ${fresh.name}`);
    return true;
  } catch (err) {
    handleServerError(err, () => {
      serverMissions.value = serverMissions.value.filter((m) => m.id !== item.id);
      pushToast('warning', `${messages.value.toast.serverMissionNotFound}: ${item.name}`);
    });
    return false;
  }
}

async function fetchServerCatalogOrToast(): Promise<Mission[] | null> {
  try {
    const list = await fetchMissionsFromServer(serverUrl.value);
    serverConnected.value = true;
    serverMissions.value = list;
    if (list.length === 0) { pushToast('info', messages.value.toast.serverEmpty); return null; }
    return list;
  } catch (err) { handleServerError(err); return null; }
}

export async function saveAllServerMissionsLocally(): Promise<void> {
  const list = await fetchServerCatalogOrToast();
  if (!list) return;
  for (const m of list) {
    deletedMissionIds.delete(m.id);
    await persistMissionSnapshotLocally(m);
  }
  pushToast('success', `${messages.value.toast.serverLoaded} (${list.length})`);
}

export async function pullMissionsFromLocalServer(): Promise<void> {
  const genBefore = missionSwitchGeneration;
  const revBefore = mutationRevision;
  const list = await fetchServerCatalogOrToast();
  if (!list) return;
  if (list.length === 1 && missionSwitchGeneration === genBefore && mutationRevision === revBefore) {
    loadMissionIntoEditor(list[0]!, true, true, true);
    return pushToast('success', `${messages.value.toast.serverLoaded}: ${list[0]!.name}`);
  }
  pushToast('info', `${messages.value.toast.serverCatalogFetched} (${list.length})`);
}

// ---- Animated 3D Flight Simulation Playback (O(log N) cached cumulative distances) ----
function getPathCumulativeDistances(waypoints: Waypoint[]): number[] {
  const cached = cumDistCache.get(waypoints);
  if (cached) return cached;
  const dists = [0];
  let acc = 0;
  for (let i = 1; i < waypoints.length; i += 1) {
    acc += Math.hypot(haversineDistanceM(waypoints[i - 1]!, waypoints[i]!), Math.abs(waypoints[i]!.alt - waypoints[i - 1]!.alt));
    dists.push(acc);
  }
  cumDistCache.set(waypoints, dists);
  return dists;
}

function findSegmentIndex(cum: number[], targetDist: number): number {
  let lo = 0, hi = cum.length - 2;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; cum[mid]! <= targetDist ? (lo = mid) : (hi = mid - 1); }
  return lo;
}
function cancelSimRaf(): void {
  if (simRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(simRafId);
  simRafId = null;
}

export function setSimulationProgress(progress01: number): void {
  if (!Number.isFinite(progress01)) return;
  const wps = activeWaypoints.value;
  if (wps.length < 2) { simTelemetry.value = null; sceneCtrl?.updateSimulatedDrone(null); return; }
  const clamped = (simProgress.value = Math.max(0, Math.min(1, progress01)));
  const cum = getPathCumulativeDistances(wps);
  const totalDist = cum[cum.length - 1] ?? 1;
  const targetDist = clamped * totalDist;
  const segIdx = findSegmentIndex(cum, targetDist);
  const [a, b] = [wps[segIdx]!, wps[segIdx + 1]!];
  const t = Math.max(0, Math.min(1, (targetDist - cum[segIdx]!) / Math.max(0.001, cum[segIdx + 1]! - cum[segIdx]!)));
  const hm = mission.value.config.heightMode;
  const pos: GeoPoint3D = {
    lng: lerp(a.lng, b.lng, t), lat: lerp(a.lat, b.lat, t),
    alt: lerp(getWaypointVisualAlt(a, hm), getWaypointVisualAlt(b, hm), t),
  };
  if (!Number.isFinite(pos.lng) || !Number.isFinite(pos.lat) || !Number.isFinite(pos.alt)) return;
  let hdg = 0;
  if (typeof a.headingDeg === 'number' && Number.isFinite(a.headingDeg) && typeof b.headingDeg === 'number' && Number.isFinite(b.headingDeg)) {
    hdg = a.headingDeg + (((((b.headingDeg - a.headingDeg) % 360) + 540) % 360) - 180) * t;
  } else if (typeof a.headingDeg === 'number' && Number.isFinite(a.headingDeg)) hdg = a.headingDeg;
  else if (haversineDistanceM(a, b) > 0.2) hdg = bearingDeg(a, b);
  const headingDeg = ((hdg % 360) + 360) % 360;
  const rawSpeed = b.speedMs ?? mission.value.config.globalSpeedMs;
  const speedMs = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 5;
  const gimbalA = typeof a.gimbalPitchDeg === 'number' && Number.isFinite(a.gimbalPitchDeg) ? a.gimbalPitchDeg : -35;
  const gimbalB = typeof b.gimbalPitchDeg === 'number' && Number.isFinite(b.gimbalPitchDeg) ? b.gimbalPitchDeg : gimbalA;
  const gimbalPitchDeg = lerp(gimbalA, gimbalB, t);
  simTelemetry.value = {
    position: pos, altitudeM: pos.alt, speedMs, headingDeg, gimbalPitchDeg,
    distanceTraveledM: targetDist, totalDistanceM: totalDist,
    etaSec: Math.max(0, (totalDist - targetDist) / Math.max(1, speedMs)),
    photosTaken: Math.round((compiled.value?.stats.photoCount ?? wps.length) * clamped),
    currentWaypointIdx: segIdx,
  };
  sceneCtrl?.updateSimulatedDrone(pos, headingDeg);
  if (fpvActive.value) sceneCtrl?.updateFpvPose(pos, headingDeg, gimbalPitchDeg, computeCurrentOpticalVfovDeg());
}

function simulationTick(now: number): void {
  if (!simPlaying.value) return;
  if (activeWaypoints.value.length < 2) return stopSimulation();
  const rawDt = Number.isFinite(now) ? (now - simLastFrameTime) / 1000 : 0;
  const dtSec = Math.max(0, Math.min(0.1, rawDt));
  if (Number.isFinite(now)) simLastFrameTime = Math.max(simLastFrameTime, now);
  const speedMult = Number.isFinite(simSpeedMultiplier.value) ? Math.max(0.1, Math.min(20, simSpeedMultiplier.value)) : 1;
  const curProgress = Number.isFinite(simProgress.value) ? Math.max(0, Math.min(1, simProgress.value)) : 0;
  const rawDur = compiled.value?.stats.estimatedDurationSec;
  const durSec = Math.max(10, typeof rawDur === 'number' && Number.isFinite(rawDur) ? rawDur : 60);
  const next = curProgress + (dtSec * speedMult * 4) / durSec;
  if (!Number.isFinite(next) || next >= 1) { setSimulationProgress(1); simPlaying.value = false; simRafId = null; return; }
  setSimulationProgress(next);
  if (typeof globalThis.requestAnimationFrame === 'function') simRafId = globalThis.requestAnimationFrame(simulationTick);
}

export function toggleSimulationPlayback(): void {
  if (activeWaypoints.value.length < 2) return;
  if (simPlaying.value) { simPlaying.value = false; return cancelSimRaf(); }
  resetToolIfActive();
  if (simProgress.value >= 0.999) simProgress.value = 0;
  simPlaying.value = true;
  simLastFrameTime = performance.now();
  setSimulationProgress(simProgress.value);
  if (typeof globalThis.requestAnimationFrame === 'function') simRafId = globalThis.requestAnimationFrame(simulationTick);
}

export function stopSimulation(): void {
  simPlaying.value = false;
  simProgress.value = 0;
  simTelemetry.value = null;
  cancelSimRaf();
  sceneCtrl?.updateSimulatedDrone(null);
  if (fpvActive.value && selectedWaypoint.value) {
    sceneCtrl?.enterFpvView(selectedWaypoint.value, computeCurrentOpticalVfovDeg(), mission.value.config.heightMode);
  }
}

watch(kmzModalOpen, (open) => {
  if (!open) return;
  resetToolIfActive();
  if (kmzArtifactsDirty || !kmzBytes.value || !templateKml.value) void materializeKmzArtifacts();
});
watch([activeFrustum, showFov], () => { sceneCtrl?.renderFrustum(activeFrustum.value); });
