import { ref, computed, watch } from 'vue';
import {
  DRONE_CATALOG,
  getDroneProfile,
  computeCameraFrustum,
  computeAltitudeForGsd,
  createSyntheticDemGrid,
  haversineDistanceM,
  bearingDeg,
  type CameraFrustum,
  type CompiledWayline,
  type DroneProfile,
  type ElevationGrid,
  type GeoPoint2D,
  type GeoPoint3D,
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
  type CursorReadout,
  type LoadedAssetItem,
  type MapInteractionTool,
  type WaylineSceneController,
} from '../cesium/sceneController';
import {
  DEMO_CAMPUS_CENTER,
  DEMO_CAMPUS_VOLUMES,
  DEMO_CORRIDOR_POLYLINE,
  DEMO_MAIN_TOWER,
  DEMO_NFZ_POLYGON,
  DEMO_PATROL_ROUTE,
  DEMO_SURVEY_POLYGON,
} from '../cesium/demoCampus';
import { createCampusPresetMission } from '../data/sampleMissions';
import {
  deleteMissionFromDb,
  loadAllMissionsFromDb,
  loadNfzsFromDb,
  saveMissionToDb,
  saveNfzsToDb,
} from '../data/indexedDb';
import {
  DEFAULT_SERVER_API_URL,
  checkServerHealth,
  fetchMissionsFromServer,
  saveMissionToServer,
} from '../data/serverSync';
import { messages } from '../i18n';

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
  return new WaylineWorkerClient({
    workerFactory: () =>
      new Worker(new URL('./waylineWorkerEntry.ts', import.meta.url), {
        type: 'module',
      }),
  });
}

export const workerClient = createWorkerClient();

// ---- Core Reactive Studio State ----
export const theme = ref<EditorTheme>(detectInitialTheme());
export const isEmbedMode = ref<boolean>(
  typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('embed') === '1',
);

export const basemapConfig = ref<BasemapConfig>({ provider: 'offline-grid' });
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

export function syncDrawersToViewport(): void {
  const narrow = isNarrowViewport();
  if (narrow) {
    if (!lastWasNarrow || (leftDrawerOpen.value && rightDrawerOpen.value)) {
      leftDrawerOpen.value = false;
      rightDrawerOpen.value = false;
    }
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

export const mission = ref<Mission>(createCampusPresetMission('waypoint'));
export const savedMissions = ref<Mission[]>([]);
export const nfzs = ref<NoFlyZone[]>([]);
export const elevationGrid = ref<ElevationGrid | null>(null);
export const loadedAssets = ref<LoadedAssetItem[]>([]);

export const compiled = ref<CompiledWayline | null>(null);
export const templateKml = ref<string>('');
export const waylinesWpml = ref<string>('');
export const kmzBytes = ref<Uint8Array | null>(null);
export const isCompiling = ref<boolean>(false);

export const selectedWaypointIndex = ref<number | null>(0);
export const interactionTool = ref<MapInteractionTool>('select');
export const draftVertices = ref<GeoPoint2D[]>([]);
export const cursorReadout = ref<CursorReadout | null>(null);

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

// Scene controller registry
let sceneCtrl: WaylineSceneController | null = null;
let compileDebounceTimer: number | null = null;
let saveDebounceTimer: number | null = null;
let simRafId: number | null = null;
let simLastFrameTime = 0;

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

export const selectedWaypoint = computed<Waypoint | null>(() => {
  const idx = selectedWaypointIndex.value;
  if (idx === null) return null;
  const list = activeWaypoints.value;
  return idx >= 0 && idx < list.length ? list[idx]! : null;
});

export const activeFrustum = computed<CameraFrustum | null>(() => {
  if (!showFov.value) return null;
  const wp = selectedWaypoint.value;
  if (!wp) return null;
  const drone = activeDrone.value;
  const yaw = wp.headingDeg ?? 0;
  const pitch = wp.gimbalPitchDeg ?? -45;
  const zoomAction = wp.actions.find((a) => a.type === 'zoom' && a.zoomRatio);
  const zoomRatio = zoomAction?.zoomRatio ?? 1;
  return computeCameraFrustum(
    { lng: wp.lng, lat: wp.lat, alt: wp.alt },
    yaw,
    pitch,
    drone.camera,
    {
      zoomRatio,
      groundElevationM: wp.groundAlt ?? 0,
    },
  );
});

export function pushToast(kind: ToastMessage['kind'], text: string, ttlMs = 3600): void {
  const id = `t_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
  toasts.value = [...toasts.value.slice(-3), { id, kind, text }];
  window.setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, ttlMs);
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

export function toggleFpv(): void {
  if (fpvActive.value) {
    fpvActive.value = false;
    sceneCtrl?.exitFpvView();
    return;
  }
  const wp = selectedWaypoint.value ?? activeWaypoints.value[0] ?? null;
  if (!wp) return;
  if (selectedWaypointIndex.value === null) {
    selectedWaypointIndex.value = 0;
  }
  const frustum = activeFrustum.value;
  fpvActive.value = true;
  sceneCtrl?.enterFpvView(wp, frustum?.vfovDeg ?? 48);
}

export function setTool(tool: MapInteractionTool): void {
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
  if (fpvActive.value && selectedWaypoint.value) {
    sceneCtrl.enterFpvView(selectedWaypoint.value, activeFrustum.value?.vfovDeg ?? 48);
  }
}

/**
 * Compiles the active mission asynchronously in the Web Worker (Latest-Wins cancellation).
 */
export async function compileCurrentMission(): Promise<void> {
  isCompiling.value = true;
  const snapshot: Mission = JSON.parse(JSON.stringify(mission.value)) as Mission;
  snapshot.noFlyZones = JSON.parse(JSON.stringify(nfzs.value)) as NoFlyZone[];

  try {
    const result = await workerClient.compileKmz(snapshot, {
      elevationGrid: elevationGrid.value ?? undefined,
      noFlyZones: snapshot.noFlyZones,
    });
    compiled.value = result.compiled;
    templateKml.value = result.templateKml;
    waylinesWpml.value = result.waylinesWpml;
    kmzBytes.value = result.kmzBytes;

    // Keep selected waypoint index within bounds
    const wpCount = result.compiled.waypoints.length;
    if (wpCount === 0) {
      selectedWaypointIndex.value = null;
    } else if (
      selectedWaypointIndex.value === null ||
      selectedWaypointIndex.value >= wpCount
    ) {
      selectedWaypointIndex.value = 0;
    }

    syncSceneVisuals();
    bridgeObserver?.onMissionCompiled?.(snapshot, result.compiled);
  } catch (err) {
    // Ignore superseding cancellation errors from Latest-Wins worker client
    if (err instanceof WorkerCancelledError) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('cancel') && !msg.toLowerCase().includes('supersed')) {
      console.error('[OpenWayline] Compile error:', err);
    }
  } finally {
    isCompiling.value = false;
  }
}

export function scheduleCompile(immediate = false): void {
  if (compileDebounceTimer !== null) {
    window.clearTimeout(compileDebounceTimer);
    compileDebounceTimer = null;
  }
  mission.value.updatedAt = new Date().toISOString();
  scheduleAutoSave();
  if (immediate) {
    void compileCurrentMission();
    return;
  }
  compileDebounceTimer = window.setTimeout(() => {
    compileDebounceTimer = null;
    void compileCurrentMission();
  }, 110);
}

function scheduleAutoSave(): void {
  if (saveDebounceTimer !== null) {
    window.clearTimeout(saveDebounceTimer);
  }
  saveDebounceTimer = window.setTimeout(() => {
    saveDebounceTimer = null;
    void persistCurrentMissionLocally();
  }, 450);
}

export async function persistCurrentMissionLocally(): Promise<void> {
  const snap = JSON.parse(JSON.stringify(mission.value)) as Mission;
  await saveMissionToDb(snap);
  const existingIdx = savedMissions.value.findIndex((m) => m.id === snap.id);
  if (existingIdx >= 0) {
    const next = [...savedMissions.value];
    next[existingIdx] = snap;
    savedMissions.value = next;
  } else {
    savedMissions.value = [snap, ...savedMissions.value];
  }
}

export async function initStudio(): Promise<void> {
  applyTheme(theme.value);
  // Start compiling the default campus mission immediately so KPIs & 3D path appear right away
  const initialCompile = compileCurrentMission();

  const [storedMissions, storedNfzs] = await Promise.all([
    loadAllMissionsFromDb(),
    loadNfzsFromDb(),
  ]);
  nfzs.value = storedNfzs;
  sceneCtrl?.renderNoFlyZones(storedNfzs);

  if (storedMissions.length > 0) {
    savedMissions.value = storedMissions;
    mission.value = JSON.parse(JSON.stringify(storedMissions[0])) as Mission;
    await compileCurrentMission();
  } else {
    void persistCurrentMissionLocally();
    if (storedNfzs.length > 0) {
      await compileCurrentMission();
    } else {
      await initialCompile;
    }
  }
}

export function loadMissionIntoEditor(nextMission: Mission, fly = true): void {
  stopSimulation();
  if (fpvActive.value) {
    fpvActive.value = false;
    sceneCtrl?.exitFpvView();
  }
  setTool('select');
  mission.value = JSON.parse(JSON.stringify(nextMission)) as Mission;
  selectedWaypointIndex.value = 0;
  scheduleCompile(true);
  if (fly) {
    window.setTimeout(() => {
      sceneCtrl?.flyToMission(activeWaypoints.value);
    }, 180);
  }
}

export function switchMissionMode(nextType: MissionType): void {
  if (mission.value.type === nextType) return;
  const preset = createCampusPresetMission(nextType, mission.value.droneId);
  preset.id = mission.value.id;
  preset.createdAt = mission.value.createdAt;
  preset.config.heightMode = mission.value.config.heightMode;
  loadMissionIntoEditor(preset, true);
}

export function loadCampusSample(type: MissionType): void {
  const sample = createCampusPresetMission(type, mission.value.droneId);
  loadMissionIntoEditor(sample, true);
}

export function createNewMission(type: MissionType = 'waypoint'): void {
  const fresh = createCampusPresetMission(type, mission.value.droneId);
  fresh.name = `Mission ${savedMissions.value.length + 1}`;
  loadMissionIntoEditor(fresh, true);
  pushToast('success', messages.value.toast.missionSaved);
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
  selectedWaypointIndex.value = index;
  syncSceneVisuals();
}

export function addWaypointAt(pos: GeoPoint3D): void {
  if (mission.value.type !== 'waypoint') {
    switchMissionMode('waypoint');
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

export function updateWaypointAt(index: number, patch: Partial<Waypoint>, immediate = false): void {
  if (mission.value.type !== 'waypoint') return;
  if (index < 0 || index >= mission.value.waypoints.length) return;
  const next = [...mission.value.waypoints];
  next[index] = { ...next[index]!, ...patch };
  mission.value.waypoints = next;
  scheduleCompile(immediate);
}

export function handleWaypointEnuDrag(index: number, pos: GeoPoint3D, isFinal: boolean): void {
  if (mission.value.type === 'waypoint') {
    updateWaypointAt(
      index,
      {
        lng: Number(pos.lng.toFixed(7)),
        lat: Number(pos.lat.toFixed(7)),
        alt: Number(pos.alt.toFixed(1)),
      },
      isFinal,
    );
  } else if (compiled.value && compiled.value.waypoints[index]) {
    // Allow dragging compiled points seamlessly by converting to custom waypoint edits on drag end
    compiled.value.waypoints[index]!.lng = pos.lng;
    compiled.value.waypoints[index]!.lat = pos.lat;
    compiled.value.waypoints[index]!.alt = pos.alt;
    syncSceneVisuals();
    if (isFinal) {
      mission.value.config.globalAltitudeM = Number(pos.alt.toFixed(1));
      scheduleCompile(true);
    }
  }
}

export function reorderWaypoint(index: number, delta: -1 | 1): void {
  const target = index + delta;
  const list = [...mission.value.waypoints];
  if (target < 0 || target >= list.length) return;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item!);
  list.forEach((wp, i) => {
    wp.index = i;
  });
  mission.value.waypoints = list;
  selectedWaypointIndex.value = target;
  scheduleCompile(true);
}

export function deleteWaypoint(index: number): void {
  const list = mission.value.waypoints.filter((_, i) => i !== index);
  list.forEach((wp, i) => {
    wp.index = i;
  });
  mission.value.waypoints = list;
  selectedWaypointIndex.value = list.length > 0 ? Math.min(index, list.length - 1) : null;
  scheduleCompile(true);
}

export function addWaypointAction(wpIndex: number, type: WaypointActionType): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
  const action: WaypointAction = {
    id: `act_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 5)}`,
    type,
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

export function removeWaypointAction(wpIndex: number, actionId: string): void {
  const wp = mission.value.waypoints[wpIndex];
  if (!wp) return;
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

export function finishDrawing(): void {
  const tool = interactionTool.value;
  const pts = [...draftVertices.value];
  if (tool === 'drawPolygon' && pts.length >= 3) {
    if ((mission.value.type === 'mapping2d' || mission.value.type === 'mapping3d') && mission.value.areaParams) {
      mission.value.areaParams.polygon = pts;
      scheduleCompile(true);
    } else if (mission.value.type === 'targetDetection' && mission.value.patrolParams) {
      mission.value.patrolParams.mode = 'area';
      mission.value.patrolParams.polygon = pts;
      scheduleCompile(true);
    }
  } else if (tool === 'drawPolyline' && pts.length >= 2) {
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
  } else if (tool === 'drawNfz' && pts.length >= 3) {
    const newZone: NoFlyZone = {
      id: `nfz_${Date.now().toString(36)}`,
      name: `NFZ Zone ${nfzs.value.length + 1}`,
      polygon: pts,
      minAltM: 0,
      maxAltM: 150,
      severity: 'prohibited',
      source: 'manual-draw',
    };
    setNoFlyZones([...nfzs.value, newZone]);
  }
  setTool('select');
}

// ---- Quick Campus Snaps for Mode Panels ----
export function applyDemoGeometryForActiveMode(): void {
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
      { ...JSON.parse(JSON.stringify(DEMO_CAMPUS_VOLUMES[0])), baseHeightM: 14 },
    ];
  } else if (t === 'targetDetection' && mission.value.patrolParams) {
    mission.value.patrolParams.route = DEMO_PATROL_ROUTE.map((p) => ({ ...p }));
  }
  scheduleCompile(true);
  sceneCtrl?.flyToCampus(0.7);
}

export function applyGsdToAreaAltitude(targetGsdCm: number): void {
  if (!mission.value.areaParams) return;
  const alt = computeAltitudeForGsd(targetGsdCm, activeDrone.value.camera, 1);
  mission.value.areaParams.targetGsdCm = targetGsdCm;
  mission.value.areaParams.altitudeM = Math.max(15, Math.min(450, Math.round(alt)));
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
  const zone: NoFlyZone = {
    id: `nfz_demo_${Date.now().toString(36)}`,
    name: 'East Heliport Restricted Airspace',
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

export async function importNfzGeoJsonFile(file: File): Promise<void> {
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
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) }));
      if (ring.length >= 3) {
        added.push({
          id: `nfz_gj_${Date.now().toString(36)}_${added.length}`,
          name: feat.properties?.name || `Imported NFZ ${nfzs.value.length + added.length + 1}`,
          polygon: ring,
          minAltM: 0,
          maxAltM: feat.properties?.maxAltM ?? 150,
          severity: 'prohibited',
          source: file.name,
        });
      }
    }
  }
  if (added.length > 0) {
    setNoFlyZones([...nfzs.value, ...added]);
    pushToast('success', `${messages.value.toast.nfzImported} (${added.length})`);
  }
}

// ---- 3D Models & GeoTIFF DEM ----
export async function load3DTilesUrl(url: string, name?: string): Promise<void> {
  if (!sceneCtrl) return;
  try {
    const item = await sceneCtrl.load3DTileset(url, name);
    loadedAssets.value = [...loadedAssets.value, item];
    pushToast('success', `${messages.value.toast.tilesLoaded}: ${item.name}`);
  } catch (err) {
    pushToast('error', `${messages.value.toast.tilesError}: ${(err as Error).message}`);
    throw err;
  }
}

export function loadLocalGltf(file: File): void {
  if (!sceneCtrl) return;
  const item = sceneCtrl.loadLocalGltfFile(file, DEMO_CAMPUS_CENTER);
  loadedAssets.value = [...loadedAssets.value, item];
  pushToast('success', `${messages.value.toast.gltfLoaded}: ${file.name}`);
}

export function removeLoadedAsset(asset: LoadedAssetItem): void {
  sceneCtrl?.removeAsset(asset);
  loadedAssets.value = loadedAssets.value.filter((a) => a.id !== asset.id);
}

export async function loadGeoTiffFile(file: File): Promise<void> {
  try {
    const buf = await file.arrayBuffer();
    const grid = await workerClient.parseGeoTiff(buf, file.name);
    elevationGrid.value = grid;
    scheduleCompile(true);
    pushToast('success', `${messages.value.toast.demLoaded} (${grid.width}×${grid.height})`);
  } catch (err) {
    pushToast('error', `${messages.value.toast.demError}: ${(err as Error).message}`);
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
    sourceName: 'Campus Synthetic Hill DEM (Sample)',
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
  const cur = selectedWaypointIndex.value ?? 0;
  const next = (cur + delta + count) % count;
  selectWaypoint(next);
}

export function targetAllCampusVolumes(): void {
  if (mission.value.type !== 'surfaceInspect' || !mission.value.surfaceInspectParams) return;
  mission.value.surfaceInspectParams.volumes = DEMO_CAMPUS_VOLUMES.map((v) => ({
    ...JSON.parse(JSON.stringify(v)),
    baseHeightM: Math.max(14, v.baseHeightM),
  }));
  scheduleCompile(true);
}

// ---- KMZ Export & Import Round-Trip ----
export async function exportCurrentKmz(): Promise<{
  kmzBytes: Uint8Array;
  fileName: string;
  templateKml: string;
  waylinesWpml: string;
}> {
  if (!kmzBytes.value) {
    await compileCurrentMission();
  }
  const bytes = kmzBytes.value ?? new Uint8Array();
  const safeName = (mission.value.name || 'openwayline-mission')
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_')
    .slice(0, 64);
  const fileName = `${safeName}.kmz`;

  const blob = new Blob([new Uint8Array(bytes)], { type: 'application/vnd.google-earth.kmz' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  bridgeObserver?.onSaveRequested?.(mission.value, bytes);
  pushToast('success', `${messages.value.toast.kmzExported} (${fileName})`);
  return {
    kmzBytes: bytes,
    fileName,
    templateKml: templateKml.value,
    waylinesWpml: waylinesWpml.value,
  };
}

export async function importKmzBytes(bytes: Uint8Array | ArrayBuffer): Promise<{
  mission: Mission;
  warnings: string[];
}> {
  try {
    const parsed = await workerClient.parseKmz(bytes);
    // Refresh updatedAt so newly imported KMZ missions persist at the top after page reload
    parsed.mission.updatedAt = new Date().toISOString();
    mission.value = parsed.mission;
    compiled.value = parsed.compiled;
    templateKml.value = parsed.templateKml;
    waylinesWpml.value = parsed.waylinesWpml;
    const rawBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    kmzBytes.value = rawBytes;
    selectedWaypointIndex.value = parsed.compiled.waypoints.length > 0 ? 0 : null;
    await persistCurrentMissionLocally();
    syncSceneVisuals();
    sceneCtrl?.flyToMission(parsed.compiled.waypoints);
    pushToast('success', `${messages.value.toast.kmzImported}: ${parsed.mission.name}`);
    return { mission: parsed.mission, warnings: parsed.warnings };
  } catch (err) {
    pushToast('error', `${messages.value.toast.kmzImportError}: ${(err as Error).message}`);
    throw err;
  }
}

export async function importKmzFile(file: File): Promise<void> {
  const buf = await file.arrayBuffer();
  await importKmzBytes(buf);
}

// ---- Optional Local Server Sync ----
export async function probeLocalServer(): Promise<boolean> {
  const ok = await checkServerHealth(serverUrl.value);
  serverConnected.value = ok;
  return ok;
}

export async function pushMissionToLocalServer(): Promise<void> {
  try {
    await saveMissionToServer(mission.value, serverUrl.value);
    serverConnected.value = true;
    pushToast('success', messages.value.toast.serverSaved);
  } catch {
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
  }
}

export async function pullMissionsFromLocalServer(): Promise<void> {
  try {
    const list = await fetchMissionsFromServer(serverUrl.value);
    serverConnected.value = true;
    if (list.length > 0) {
      for (const m of list) {
        await saveMissionToDb(m);
      }
      savedMissions.value = await loadAllMissionsFromDb();
      loadMissionIntoEditor(list[0]!, true);
    }
    pushToast('success', `${messages.value.toast.serverLoaded} (${list.length})`);
  } catch {
    serverConnected.value = false;
    pushToast('warning', messages.value.toast.serverError);
  }
}

// ---- Animated 3D Flight Simulation Playback ----
function buildPathCumulativeDistances(waypoints: Waypoint[]): number[] {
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
  return dists;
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

  const cum = buildPathCumulativeDistances(wps);
  const totalDist = cum[cum.length - 1] ?? 1;
  const targetDist = clamped * totalDist;

  let segIdx = 0;
  while (segIdx < cum.length - 2 && cum[segIdx + 1]! < targetDist) {
    segIdx += 1;
  }

  const a = wps[segIdx]!;
  const b = wps[segIdx + 1]!;
  const segLen = Math.max(0.001, cum[segIdx + 1]! - cum[segIdx]!);
  const t = Math.max(0, Math.min(1, (targetDist - cum[segIdx]!) / segLen));

  const pos: GeoPoint3D = {
    lng: a.lng + (b.lng - a.lng) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    alt: a.alt + (b.alt - a.alt) * t,
  };
  const hdg = a.headingDeg ?? bearingDeg(a, b);
  const speed = b.speedMs ?? mission.value.config.globalSpeedMs;
  const gimbal = a.gimbalPitchDeg ?? -35;
  const totalPhotos = compiled.value?.stats.photoCount ?? wps.length;

  simTelemetry.value = {
    position: pos,
    altitudeM: pos.alt,
    speedMs: speed,
    headingDeg: ((hdg % 360) + 360) % 360,
    gimbalPitchDeg: gimbal,
    distanceTraveledM: targetDist,
    totalDistanceM: totalDist,
    etaSec: Math.max(0, (totalDist - targetDist) / Math.max(1, speed)),
    photosTaken: Math.round(totalPhotos * clamped),
    currentWaypointIdx: segIdx,
  };

  sceneCtrl?.updateSimulatedDrone(pos, hdg);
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
  simRafId = window.requestAnimationFrame(simulationTick);
}

export function toggleSimulationPlayback(): void {
  if (activeWaypoints.value.length < 2) return;
  if (simPlaying.value) {
    simPlaying.value = false;
    if (simRafId !== null) {
      window.cancelAnimationFrame(simRafId);
      simRafId = null;
    }
    return;
  }
  if (simProgress.value >= 0.999) {
    simProgress.value = 0;
  }
  simPlaying.value = true;
  simLastFrameTime = performance.now();
  setSimulationProgress(simProgress.value);
  simRafId = window.requestAnimationFrame(simulationTick);
}

export function stopSimulation(): void {
  simPlaying.value = false;
  simProgress.value = 0;
  simTelemetry.value = null;
  if (simRafId !== null) {
    window.cancelAnimationFrame(simRafId);
    simRafId = null;
  }
  sceneCtrl?.updateSimulatedDrone(null);
}

// Keep FOV frustum updated whenever selected waypoint or drone changes
watch([activeFrustum, showFov], () => {
  sceneCtrl?.renderFrustum(activeFrustum.value);
});
