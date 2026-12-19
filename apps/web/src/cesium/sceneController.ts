import * as Cesium from 'cesium';
import type {
  CameraFrustum, CompiledWayline, GeoPoint2D, GeoPoint3D, HeightMode, Mission, NoFlyZone, Waypoint,
} from '@open-wayline/core';
import type { BasemapConfig, EditorTheme } from '@open-wayline/sdk/protocol';
import { createBasemapImageryProvider, createOfflineImageryProvider } from './offlineImagery';
import { DEMO_CAMPUS_CENTER, buildDemoCampusDataSource, populateDemoCampusDataSource } from './demoCampus';
import { EnuGizmoController, type EnuAxis } from './enuGizmo';
import { FovFrustumRenderer } from './fovFrustum';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from './droneVisual';

export type MapInteractionTool = 'select' | 'addWaypoint' | 'drawPolygon' | 'drawPolyline' | 'drawNfz' | 'pickCenter';
export interface CursorReadout { lng: number; lat: number; alt: number; }
export interface LoadedAssetItem { id: string; name: string; kind: '3dtiles' | 'gltf'; url: string; visible: boolean; }
export type SceneViewMode = '3d' | '2d' | 'top';
export interface SceneCallbacks {
  onSelectWaypoint: (index: number | null) => void;
  onMapClick: (pos: GeoPoint3D) => void;
  onFinishDraw: () => void;
  onCursorMove: (pos: CursorReadout | null) => void;
  onWaypointDrag: (index: number, pos: GeoPoint3D, axis: EnuAxis, final: boolean) => void;
  onDragCancel?: () => void;
  onViewModeChange?: (mode: SceneViewMode) => void;
}

interface SavedCameraPose { destination: Cesium.Cartesian3; heading: number; pitch: number; roll: number; fov: number; }
interface ThemeMissionMaterials {
  spineColor: Cesium.Color; outlineColor: Cesium.Color; spineMat: Cesium.Material;
  passMats: Cesium.Material[]; dropMat: Cesium.Material; selectedDropMat: Cesium.Material;
}

const PASS_COLORS: Record<EditorTheme, readonly string[]> = {
  dark: ['#38bdf8', '#22c55e', '#f59e0b', '#a78bfa', '#fb7185'],
  light: ['#0369a1', '#047857', '#b45309', '#6d28d9', '#be123c'],
};
const NON_3D_CAMPUS_IDS = new Set(['campus-plaza', 'campus-courtyard', 'campus-takeoff-pad']);
let assetIdSeq = 0;

const normalizeTheme = (t: EditorTheme): EditorTheme => (t === 'light' ? 'light' : 'dark');
const normPassIndex = (raw: number | undefined): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
const finiteOr = (v: number | undefined, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const isFiniteLngLat = (lng: number, lat: number): boolean =>
  Number.isFinite(lng) && Number.isFinite(lat) && lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;
const isFiniteWp = (wp: Pick<Waypoint, 'lng' | 'lat'> | null | undefined): boolean =>
  Boolean(wp && isFiniteLngLat(wp.lng, wp.lat));
const safePts2D = (pts: readonly GeoPoint2D[] | undefined): GeoPoint2D[] =>
  Array.isArray(pts) ? pts.filter((p) => Boolean(p && isFiniteLngLat(p.lng, p.lat))) : [];

const css = (hex: string) => Cesium.Color.fromCssColorString(hex);
const car = (lng: number, lat: number, alt = 0) => Cesium.Cartesian3.fromDegrees(lng, lat, alt);
const ptsCar = (pts: readonly GeoPoint2D[], alt = 0) => pts.map((p) => car(p.lng, p.lat, alt));

function buildMissionMaterials(theme: EditorTheme): ThemeMissionMaterials {
  const safeTheme = normalizeTheme(theme);
  const light = safeTheme === 'light';
  const spineColor = css(light ? '#0369a1' : '#38bdf8');
  return {
    spineColor,
    outlineColor: css(light ? '#ffffff' : '#090e17'),
    spineMat: Cesium.Material.fromType('Color', { color: spineColor.withAlpha(light ? 0.55 : 0.35) }),
    passMats: PASS_COLORS[safeTheme].map((hex) =>
      light
        ? Cesium.Material.fromType('Color', { color: css(hex) })
        : Cesium.Material.fromType('PolylineGlow', { glowPower: 0.16, color: css(hex) }),
    ),
    dropMat: Cesium.Material.fromType('Color', { color: css(light ? '#475569' : '#64748b').withAlpha(0.65) }),
    selectedDropMat: Cesium.Material.fromType('Color', { color: css('#d97706').withAlpha(light ? 0.8 : 0.75) }),
  };
}

export function getWaypointVisualAlt(wp: Waypoint, heightMode: HeightMode): number {
  const baseAlt = finiteOr(wp.alt, 0);
  return (heightMode === 'aboveGroundLevel' || heightMode === 'realTimeFollowSurface') &&
    typeof wp.groundAlt === 'number' && Number.isFinite(wp.groundAlt)
    ? wp.groundAlt + baseAlt : baseAlt;
}

export function getAllowedGizmoAxesForMission(type: Mission['type']): EnuAxis[] {
  if (type === 'waypoint') return ['east', 'north', 'up'];
  return type === 'mapping2d' || type === 'mapping3d' || type === 'mappingStrip' || type === 'targetDetection' ? ['up'] : [];
}

/** Partitions 3D wayline positions into contiguous intra-pass polylines + 2-point inter-pass connectors. */
export function partitionWaylinePolylines<T>(
  positions: readonly T[],
  waypoints: readonly Pick<Waypoint, 'passIndex'>[],
): { passPolylines: Array<{ passIndex: number; positions: T[] }>; transitionSegments: Array<[T, T]> } {
  const count = Math.min(positions.length, waypoints.length);
  if (count < 2) return { passPolylines: [], transitionSegments: [] };
  const firstPass = normPassIndex(waypoints[0]!.passIndex);
  let firstSplit = -1;
  for (let i = 1; i < count; i += 1) {
    if (normPassIndex(waypoints[i]!.passIndex) !== firstPass) { firstSplit = i; break; }
  }
  if (firstSplit === -1) {
    return {
      passPolylines: [{ passIndex: firstPass, positions: positions.length === count ? (positions as T[]) : positions.slice(0, count) }],
      transitionSegments: [],
    };
  }

  const passPolylines: Array<{ passIndex: number; positions: T[] }> = [];
  const transitionSegments: Array<[T, T]> = [];
  let runStart = 0, runPass = firstPass;
  for (let i = firstSplit; i <= count; i += 1) {
    const pass = i < count ? normPassIndex(waypoints[i]!.passIndex) : -1;
    if (i === count || pass !== runPass) {
      if (i - runStart >= 2) passPolylines.push({ passIndex: runPass, positions: positions.slice(runStart, i) });
      if (i < count) { transitionSegments.push([positions[i - 1]!, positions[i]!]); runStart = i; runPass = pass; }
    }
  }
  return { passPolylines, transitionSegments };
}

function hashPts2D(pts: readonly GeoPoint2D[] | undefined): string {
  if (!pts?.length) return '0';
  let acc = `${pts.length}:`;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    acc += p && isFiniteLngLat(p.lng, p.lat) ? `${p.lng.toFixed(7)},${p.lat.toFixed(7)};` : 'nan;';
  }
  return acc;
}

function computeGuideSignature(m: Mission, theme: EditorTheme): string {
  const base = `${theme}:${m.type}:`;
  switch (m.type) {
    case 'mapping2d':
    case 'mapping3d': return base + hashPts2D(m.areaParams?.polygon);
    case 'mappingStrip': return base + hashPts2D(m.stripParams?.polyline);
    case 'facade': return `${base}${m.facadeParams?.bottomHeightM ?? 0}:${m.facadeParams?.topHeightM ?? 0}:${hashPts2D(m.facadeParams?.baseline)}`;
    case 'mappingPrism':
    case 'mappingCylinder': {
      const s = m.solidParams;
      const cStr = s?.center && isFiniteLngLat(s.center.lng, s.center.lat) ? `${s.center.lng.toFixed(7)},${s.center.lat.toFixed(7)}` : 'nan';
      return s ? `${base}${s.shape}:${cStr}:${s.radiusM}:${s.bottomHeightM}:${s.topHeightM}:${hashPts2D(s.footprint)}` : base;
    }
    case 'surfaceInspect': {
      const vols = m.surfaceInspectParams?.volumes;
      return vols?.length ? base + vols.map((v) => `${v.id}:${v.baseHeightM}:${v.topHeightM}:${hashPts2D(v.footprint)}`).join('|') : base;
    }
    case 'targetDetection': {
      const p = m.patrolParams;
      return p ? `${base}${p.mode}:${hashPts2D(p.mode === 'route' ? p.route : p.polygon)}` : base;
    }
    default: return base;
  }
}

function acquirePooled<T>(pool: T[], idx: number, update: (item: T) => void, create: () => T): T {
  if (idx < pool.length) { const item = pool[idx]!; update(item); return item; }
  const created = create();
  pool.push(created);
  return created;
}
function hideExcessPool<T extends { show: boolean }>(pool: T[], used: number, prev: number): number {
  for (let i = used; i < prev; i += 1) pool[i]!.show = false;
  return used;
}

export class WaylineSceneController {
  readonly viewer: Cesium.Viewer;
  private readonly callbacks: SceneCallbacks;
  private readonly ds: Record<'campus' | 'nfz' | 'mission' | 'draft' | 'gltf', Cesium.CustomDataSource>;
  private readonly prims: {
    polylines: Cesium.PolylineCollection; points: Cesium.PointPrimitiveCollection;
    billboards: Cesium.BillboardCollection; simBillboards: Cesium.BillboardCollection;
  };
  private readonly pools = {
    polylines: [] as Cesium.Polyline[], points: [] as Cesium.PointPrimitive[], billboards: [] as Cesium.Billboard[],
    prevPolylines: 0, prevPoints: 0, prevBillboards: 0,
  };
  private readonly takeoffPointPrim: Cesium.PointPrimitive;
  private readonly selectedOverlayBillboard: Cesium.Billboard;
  private readonly selectedDropPolyline: Cesium.Polyline;
  private readonly mats: Record<EditorTheme, ThemeMissionMaterials>;
  private readonly gizmo: EnuGizmoController;
  private readonly fovRenderer: FovFrustumRenderer;
  private readonly waypointPickIds: Array<{ id: string }> = [];
  private readonly tilesets = new Map<string, Cesium.Cesium3DTileset>();
  private readonly gltfAssets = new Map<string, { url: string; center: GeoPoint3D }>();
  private readonly unsubs: Array<() => void> = [];

  private wpMarkerRefs: Array<Cesium.Billboard | Cesium.PointPrimitive | null> = [];
  private wpVisualPositions: Array<Cesium.Cartesian3 | undefined> = [];
  private wpGroundPositions: Array<Cesium.Cartesian3 | undefined> = [];
  private dragCancelHandler: (() => void) | null = null;
  private droneBillboard: Cesium.Billboard | null = null;
  private droneSimActive = false;
  private baseOfflineLayer: Cesium.ImageryLayer | null = null;
  private activeOnlineLayer: Cesium.ImageryLayer | null = null;
  private clickHandler: Cesium.ScreenSpaceEventHandler | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private currentTheme: EditorTheme;
  private currentViewMode: SceneViewMode = '3d';
  private interactionTool: MapInteractionTool = 'select';
  private selectedWaypointIndex: number | null = null;
  private activeOverlayIndex: number | null = null;
  private dragLock: { idx: number | null; wpId: string | null } | null = null;
  private fpvSavedCamera: SavedCameraPose | null = null;
  private fpvActive = false;
  private userGizmoVisible = true;
  private userFovVisible = true;
  private lastGuideSignature = '';
  private draft = { vertices: [] as GeoPoint2D[], closed: false, rubberBand: null as Cesium.Entity | null, lastTime: 0, lastPos: null as Cesium.Cartesian2 | null };
  private last = { mission: null as Mission | null, compiled: null as CompiledWayline | null, waypoints: [] as Waypoint[], errors: new Set<number>(), heightMode: 'relativeToStartPoint' as HeightMode };

  constructor(container: HTMLElement, callbacks: SceneCallbacks, initialTheme: EditorTheme = 'dark') {
    Cesium.Ion.defaultAccessToken = '';
    this.callbacks = callbacks;
    const safeInitialTheme = normalizeTheme(initialTheme);
    this.currentTheme = safeInitialTheme;

    const hiddenCredit = Object.assign(document.createElement('div'), { className: 'cesium-credit-hidden' });
    container.appendChild(hiddenCredit);
    this.viewer = new Cesium.Viewer(container, {
      baseLayer: false, baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false,
      navigationHelpButton: false, animation: false, timeline: false, fullscreenButton: false,
      selectionIndicator: false, infoBox: false, vrButton: false, shouldAnimate: false,
      requestRenderMode: true, maximumRenderTimeChange: Number.POSITIVE_INFINITY, creditContainer: hiddenCredit,
      terrainProvider: new Cesium.EllipsoidTerrainProvider(), skyAtmosphere: new Cesium.SkyAtmosphere(),
      contextOptions: { webgl: { alpha: false, antialias: true, preserveDrawingBuffer: true } },
    });
    this.viewer.scene.globe.depthTestAgainstTerrain = false;
    this.viewer.scene.globe.enableLighting = false;
    this.viewer.scene.highDynamicRange = false;
    this.applySceneThemeColors(safeInitialTheme);

    this.mats = { dark: buildMissionMaterials('dark'), light: buildMissionMaterials('light') };
    this.installOfflineBaseLayer(safeInitialTheme);

    const addDs = (d: Cesium.CustomDataSource) => { void this.viewer.dataSources.add(d); return d; };
    this.ds = {
      campus: addDs(buildDemoCampusDataSource(safeInitialTheme)),
      nfz: addDs(new Cesium.CustomDataSource('openwayline-nfz')),
      mission: addDs(new Cesium.CustomDataSource('openwayline-mission')),
      draft: addDs(new Cesium.CustomDataSource('openwayline-draft')),
      gltf: addDs(new Cesium.CustomDataSource('openwayline-gltf')),
    };

    const sp = this.viewer.scene.primitives;
    this.prims = {
      polylines: sp.add(new Cesium.PolylineCollection()), points: sp.add(new Cesium.PointPrimitiveCollection()),
      billboards: sp.add(new Cesium.BillboardCollection()), simBillboards: sp.add(new Cesium.BillboardCollection()),
    };
    const [zeroA, zeroB] = [car(0, 0, 0), car(0, 0, 1)];
    this.takeoffPointPrim = this.prims.points.add({
      show: false, position: zeroA, pixelSize: 9, color: css('#10b981'),
      outlineColor: Cesium.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });
    this.selectedDropPolyline = this.prims.polylines.add({ show: false, positions: [zeroA, zeroB], width: 1.4, material: this.mats.dark.selectedDropMat });
    this.selectedOverlayBillboard = this.prims.billboards.add({
      show: false, position: zeroB, image: createWaypointBadgeDataUrl(0, true, false, safeInitialTheme),
      width: 30, height: 30, verticalOrigin: Cesium.VerticalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY, id: this.getWaypointPickId(0),
    });

    this.fovRenderer = new FovFrustumRenderer(this.viewer, safeInitialTheme);
    this.gizmo = new EnuGizmoController(this.viewer, {
      onDragStart: () => {
        const idx = this.selectedWaypointIndex;
        const wpId = idx !== null && idx >= 0 && idx < this.last.waypoints.length ? (this.last.waypoints[idx]?.id ?? null) : null;
        this.dragLock = { idx, wpId };
      },
      onDrag: (pos, axis) => {
        const idx = this.selectedWaypointIndex;
        if (!this.isDragLockValid(idx)) return void this.cancelGizmoDrag();
        this.callbacks.onWaypointDrag(idx!, pos, axis, false);
      },
      onDragEnd: (pos, axis) => {
        const idx = this.selectedWaypointIndex;
        const valid = this.isDragLockValid(idx);
        this.dragLock = null;
        if (valid) this.callbacks.onWaypointDrag(idx!, pos, axis, true);
        else this.notifyDragCancelled();
      },
      onDragCancel: () => {
        this.dragLock = null;
        this.notifyDragCancelled();
      },
    });

    this.bindInteractionHandlers();
    const syncAndRender = () => { this.syncViewModeFromCamera(); this.requestRender(); };
    this.unsubs.push(this.viewer.camera.moveEnd.addEventListener(syncAndRender), this.viewer.scene.morphComplete.addEventListener(syncAndRender));
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => { if (!this.viewer.isDestroyed()) { this.viewer.resize(); this.requestRender(); } });
      this.resizeObserver.observe(container);
    }
    this.flyToCampus(0);
    this.requestRender();
  }

  private isDragLockValid(idx: number | null): boolean {
    if (idx === null || !this.dragLock || idx !== this.dragLock.idx) return false;
    return this.dragLock.wpId === null || (this.last.waypoints[idx]?.id ?? null) === this.dragLock.wpId;
  }
  private applySceneThemeColors(theme: EditorTheme): void {
    this.viewer.scene.globe.baseColor = css(theme === 'dark' ? '#0b1220' : '#dbe5f0');
    this.viewer.scene.backgroundColor = css(theme === 'dark' ? '#070b13' : '#e2ebf5');
  }
  requestRender(): void { if (!this.viewer.isDestroyed()) this.viewer.scene.requestRender(); }
  private getWaypointPickId(idx: number): { id: string } { return (this.waypointPickIds[idx] ??= { id: `waypoint:${idx}` }); }
  private is2D(): boolean { return this.viewer.scene.mode === Cesium.SceneMode.SCENE2D; }
  private isDrawingTool(): boolean {
    return this.interactionTool === 'drawPolygon' || this.interactionTool === 'drawPolyline' || this.interactionTool === 'drawNfz';
  }
  getViewMode(): SceneViewMode { return this.currentViewMode; }

  private acquirePolyline(i: number, positions: Cesium.Cartesian3[], width: number, material: Cesium.Material): Cesium.Polyline {
    return acquirePooled(this.pools.polylines, i, (p) => { p.positions = positions; p.width = width; p.material = material; p.show = true; },
      () => this.prims.polylines.add({ show: true, positions, width, material }));
  }
  private acquirePoint(i: number, position: Cesium.Cartesian3, color: Cesium.Color, outlineColor: Cesium.Color, id: { id: string }, show: boolean): Cesium.PointPrimitive {
    return acquirePooled(this.pools.points, i, (pt) => { pt.position = position; pt.color = color; pt.outlineColor = outlineColor; pt.id = id; pt.show = show; },
      () => this.prims.points.add({ show, position, pixelSize: 5, color, outlineColor, outlineWidth: 1, id }));
  }
  private acquireBillboard(i: number, position: Cesium.Cartesian3, image: string, size: number, id: { id: string }, show: boolean): Cesium.Billboard {
    return acquirePooled(this.pools.billboards, i,
      (bb) => { bb.position = position; if (bb.image !== image) bb.image = image; bb.width = bb.height = size; bb.id = id; bb.show = show; },
      () => this.prims.billboards.add({ show, position, image, width: size, height: size, verticalOrigin: Cesium.VerticalOrigin.CENTER, disableDepthTestDistance: Number.POSITIVE_INFINITY, id }));
  }
  private hideUnusedMissionPrimitives(polylines: number, points: number, billboards: number): void {
    this.pools.prevPolylines = hideExcessPool(this.pools.polylines, polylines, this.pools.prevPolylines);
    this.pools.prevPoints = hideExcessPool(this.pools.points, points, this.pools.prevPoints);
    this.pools.prevBillboards = hideExcessPool(this.pools.billboards, billboards, this.pools.prevBillboards);
  }

  private emitViewMode(next: SceneViewMode): void {
    if (this.currentViewMode === next) return;
    this.currentViewMode = next;
    this.callbacks?.onViewModeChange?.(next);
  }
  private syncViewModeFromCamera(): void {
    if (this.is2D()) return this.emitViewMode('2d');
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) return;
    if (this.fpvActive || this.currentViewMode === '2d' || (this.currentViewMode === 'top' && this.viewer.camera.pitch > Cesium.Math.toRadians(-80))) {
      this.emitViewMode('3d');
    }
  }
  private prepareCamera(): void {
    this.viewer.camera.cancelFlight();
    this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    if (this.viewer.scene.mode === Cesium.SceneMode.MORPHING) this.viewer.scene.completeMorph();
  }
  private set2DView(lng: number, lat: number, height: number): void {
    this.viewer.camera.setView({ destination: car(lng, lat, height), orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 } });
    this.requestRender();
  }
  private fly3DSphere(sphere: Cesium.BoundingSphere, hdgDeg: number, pitchDeg: number, rangeM: number, duration: number): void {
    this.emitViewMode('3d');
    const offset = new Cesium.HeadingPitchRange(Cesium.Math.toRadians(hdgDeg), Cesium.Math.toRadians(pitchDeg), rangeM);
    if (duration <= 0) {
      this.viewer.camera.lookAt(sphere.center, offset);
      this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    } else {
      this.viewer.camera.flyToBoundingSphere(sphere, { offset, duration });
    }
    this.requestRender();
  }

  setDragCancelHandler(handler: (() => void) | null): void { this.dragCancelHandler = handler; }
  private notifyDragCancelled(): void {
    this.callbacks?.onDragCancel?.();
    this.dragCancelHandler?.();
  }
  private getActiveFramingTarget(): { lng: number; lat: number; radiusM: number } {
    const wps = this.last.waypoints;
    if (wps.length > 0) {
      const pts: Cesium.Cartesian3[] = [];
      for (let i = 0; i < wps.length; i += 1) {
        const cached = this.wpVisualPositions[i];
        if (cached) pts.push(cached);
        else if (isFiniteWp(wps[i])) pts.push(car(wps[i]!.lng, wps[i]!.lat, getWaypointVisualAlt(wps[i]!, this.last.heightMode)));
      }
      if (pts.length > 0) {
        const sphere = Cesium.BoundingSphere.fromPoints(pts);
        const c = Cesium.Cartographic.fromCartesian(sphere.center);
        if (c && Number.isFinite(c.longitude) && Number.isFinite(c.latitude)) {
          return { lng: Cesium.Math.toDegrees(c.longitude), lat: Cesium.Math.toDegrees(c.latitude), radiusM: Math.max(85, sphere.radius) };
        }
      }
    }
    return { lng: DEMO_CAMPUS_CENTER.lng, lat: DEMO_CAMPUS_CENTER.lat, radiusM: 95 };
  }

  private installOfflineBaseLayer(theme: EditorTheme): void {
    if (this.baseOfflineLayer) this.viewer.imageryLayers.remove(this.baseOfflineLayer, true);
    this.baseOfflineLayer = this.viewer.imageryLayers.addImageryProvider(createOfflineImageryProvider(normalizeTheme(theme)), 0);
    this.requestRender();
  }

  setTheme(theme: EditorTheme): void {
    const safeTheme = normalizeTheme(theme);
    const changed = this.currentTheme !== safeTheme;
    this.currentTheme = safeTheme;
    this.applySceneThemeColors(safeTheme);
    this.installOfflineBaseLayer(safeTheme);
    this.fovRenderer.setTheme(safeTheme);
    if (this.droneBillboard) this.droneBillboard.image = createDroneSvgDataUrl(safeTheme === 'light' ? '#0284c7' : '#38bdf8');
    if (changed) {
      const wasVisible = this.ds.campus.show;
      populateDemoCampusDataSource(this.ds.campus, safeTheme);
      this.ds.campus.show = wasVisible;
      if (this.last.mission) this.renderMission(this.last.mission, this.last.compiled, this.selectedWaypointIndex, this.last.errors);
    }
    this.requestRender();
  }

  setBasemap(config: BasemapConfig): void {
    if (this.activeOnlineLayer) { this.viewer.imageryLayers.remove(this.activeOnlineLayer, true); this.activeOnlineLayer = null; }
    if (config.provider !== 'offline-grid') {
      const provider = createBasemapImageryProvider(config, normalizeTheme(this.currentTheme));
      if (provider) { provider.errorEvent.addEventListener(() => {}); this.activeOnlineLayer = this.viewer.imageryLayers.addImageryProvider(provider); }
    }
    this.requestRender();
  }

  setDemoCampusVisible(visible: boolean): void { this.ds.campus.show = visible; this.requestRender(); }
  setInteractionTool(tool: MapInteractionTool): void {
    this.interactionTool = tool;
    this.viewer.canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    if (tool === 'select') this.clearRubberBand();
    this.requestRender();
  }
  setGizmoVisible(visible: boolean): void { this.userGizmoVisible = visible; this.gizmo.setVisible(visible && !this.fpvActive); }
  isGizmoDragging(): boolean { return this.gizmo.isDragging(); }
  cancelGizmoDrag(): boolean {
    const hadLock = this.dragLock !== null;
    this.dragLock = null;
    const wasDragging = this.gizmo.cancelDrag();
    if (!wasDragging && hadLock) this.notifyDragCancelled();
    return wasDragging;
  }
  setFovVisible(visible: boolean): void { this.userFovVisible = visible; this.fovRenderer.setVisible(visible && !this.fpvActive); }
  renderFrustum(frustum: CameraFrustum | null): void { this.fovRenderer.render(frustum); }

  setSceneMode(mode: SceneViewMode): void {
    this.prepareCamera();
    const frame = this.getActiveFramingTarget();
    if (mode === '2d') {
      if (!this.is2D()) this.viewer.scene.morphTo2D(0);
      this.emitViewMode('2d');
      return this.set2DView(frame.lng, frame.lat, Math.max(360, frame.radiusM * 3.2));
    }
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) this.viewer.scene.morphTo3D(0);
    if (mode === '3d') {
      this.emitViewMode('3d');
      this.last.waypoints.length > 0 ? this.flyToMission(this.last.waypoints, this.last.heightMode) : this.flyToCampus(0.55);
    } else {
      this.emitViewMode('top');
      this.viewer.camera.flyTo({
        destination: car(frame.lng, frame.lat, Math.max(320, frame.radiusM * 3.0)),
        orientation: { heading: 0, pitch: Cesium.Math.toRadians(-89.5), roll: 0 }, duration: 0.5,
      });
    }
    this.requestRender();
  }

  resetNorth(): void {
    this.viewer.camera.flyTo({
      destination: this.viewer.camera.positionWC.clone(),
      orientation: { heading: 0, pitch: this.viewer.camera.pitch, roll: 0 }, duration: 0.45,
    });
    this.requestRender();
  }

  flyToCampus(duration = 0.8): void {
    this.viewer.camera.cancelFlight();
    if (this.is2D()) return this.set2DView(DEMO_CAMPUS_CENTER.lng, DEMO_CAMPUS_CENTER.lat, 380);
    this.fly3DSphere(new Cesium.BoundingSphere(car(DEMO_CAMPUS_CENTER.lng, DEMO_CAMPUS_CENTER.lat, 24), 65), 28, -34, 265, duration);
  }

  flyToPoint(pos: GeoPoint3D, rangeM = 110): void {
    if (!isFiniteLngLat(pos.lng, pos.lat) || !Number.isFinite(pos.alt)) return;
    this.viewer.camera.cancelFlight();
    if (this.is2D()) return this.set2DView(pos.lng, pos.lat, Math.max(180, rangeM * 2.2));
    this.fly3DSphere(new Cesium.BoundingSphere(car(pos.lng, pos.lat, pos.alt), 18), 22, -32, rangeM, 0.7);
  }

  flyToMission(waypoints: Waypoint[], heightMode: HeightMode = 'relativeToStartPoint'): void {
    if (this.fpvActive) return;
    if (waypoints.length === 0) return this.flyToCampus(0.7);
    this.viewer.camera.cancelFlight();
    const useCache = waypoints === this.last.waypoints && heightMode === this.last.heightMode && this.wpVisualPositions.length === waypoints.length;
    const pts: Cesium.Cartesian3[] = [];
    for (let i = 0; i < waypoints.length; i += 1) {
      const cached = useCache ? this.wpVisualPositions[i] : undefined;
      if (cached) pts.push(cached);
      else if (isFiniteWp(waypoints[i])) pts.push(car(waypoints[i]!.lng, waypoints[i]!.lat, getWaypointVisualAlt(waypoints[i]!, heightMode)));
    }
    if (pts.length === 0) return this.flyToCampus(0.7);
    const sphere = Cesium.BoundingSphere.fromPoints(pts);
    if (this.is2D()) {
      const c = Cesium.Cartographic.fromCartesian(sphere.center);
      if (c) this.set2DView(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude), Math.max(360, sphere.radius * 3.2));
      return;
    }
    this.fly3DSphere(sphere, 24, -36, Math.max(160, sphere.radius * 2.4), 0.8);
  }

  private setFpvOverlays(active: boolean): void {
    this.fpvActive = active;
    this.gizmo.setVisible(!active && this.userGizmoVisible);
    this.fovRenderer.setVisible(!active && this.userFovVisible);
    this.prims.simBillboards.show = !active;
    if (!active && this.droneBillboard) this.droneBillboard.show = this.droneSimActive;
  }

  private applyFpvCameraPose(pos: GeoPoint3D, headingDeg: number, gimbalPitchDeg: number, vfovDeg = 48): void {
    if (!isFiniteLngLat(pos.lng, pos.lat) || !Number.isFinite(pos.alt)) return;
    if (this.viewer.camera.frustum instanceof Cesium.PerspectiveFrustum) {
      this.viewer.camera.frustum.fov = Cesium.Math.toRadians(Math.max(20, Math.min(110, finiteOr(vfovDeg, 48))));
    }
    this.viewer.camera.setView({
      destination: car(pos.lng, pos.lat, pos.alt),
      orientation: { heading: Cesium.Math.toRadians(finiteOr(headingDeg, 0)), pitch: Cesium.Math.toRadians(Math.max(-89, Math.min(30, finiteOr(gimbalPitchDeg, -20)))), roll: 0 },
    });
    this.requestRender();
  }

  enterFpvPose(pos: GeoPoint3D, headingDeg: number, gimbalPitchDeg: number, vfovDeg = 48): void {
    this.prepareCamera();
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
      const pre = this.viewer.camera.positionCartographic?.clone() ?? null;
      this.viewer.scene.morphTo3D(0);
      if (!this.fpvSavedCamera) {
        const frame = this.getActiveFramingTarget();
        this.fpvSavedCamera = {
          destination: car(
            pre && Number.isFinite(pre.longitude) ? Cesium.Math.toDegrees(pre.longitude) : frame.lng,
            pre && Number.isFinite(pre.latitude) ? Cesium.Math.toDegrees(pre.latitude) : frame.lat,
            Math.max(260, frame.radiusM * 2.6),
          ),
          heading: 0, pitch: Cesium.Math.toRadians(-42), roll: 0, fov: Math.PI / 3,
        };
      }
    } else if (!this.fpvSavedCamera) {
      const f = this.viewer.camera.frustum;
      this.fpvSavedCamera = {
        destination: this.viewer.camera.positionWC.clone(),
        heading: this.viewer.camera.heading, pitch: this.viewer.camera.pitch, roll: this.viewer.camera.roll,
        fov: f instanceof Cesium.PerspectiveFrustum ? (f.fov ?? Math.PI / 3) : Math.PI / 3,
      };
    }
    this.setFpvOverlays(true);
    this.emitViewMode('3d');
    this.applyFpvCameraPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
  }

  updateFpvPose(pos: GeoPoint3D, headingDeg: number, gimbalPitchDeg: number, vfovDeg = 48): void {
    this.fpvActive && this.viewer.scene.mode === Cesium.SceneMode.SCENE3D
      ? this.applyFpvCameraPose(pos, headingDeg, gimbalPitchDeg, vfovDeg)
      : this.enterFpvPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
  }

  enterFpvView(wp: Waypoint, vfovDeg = 48, heightMode: HeightMode = 'relativeToStartPoint'): void {
    this.enterFpvPose({ lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, heightMode) }, wp.headingDeg ?? 0, wp.gimbalPitchDeg ?? -20, vfovDeg);
  }

  exitFpvView(): void {
    this.setFpvOverlays(false);
    const saved = this.fpvSavedCamera;
    this.fpvSavedCamera = null;
    if (!saved) return this.requestRender();
    this.viewer.camera.cancelFlight();
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) this.viewer.scene.morphTo3D(0);
    this.emitViewMode('3d');
    if (this.viewer.camera.frustum instanceof Cesium.PerspectiveFrustum) this.viewer.camera.frustum.fov = saved.fov;
    this.viewer.camera.flyTo({ destination: saved.destination, orientation: { heading: saved.heading, pitch: saved.pitch, roll: saved.roll }, duration: 0.55 });
    this.requestRender();
  }

  private getWaypointGroundPosition(idx: number): Cesium.Cartesian3 {
    let cached = this.wpGroundPositions[idx];
    if (!cached) {
      const wp = this.last.waypoints[idx]!;
      cached = this.wpGroundPositions[idx] = car(wp.lng, wp.lat, Math.max(0.5, finiteOr(wp.groundAlt, 0.5)));
    }
    return cached;
  }

  private syncGizmoAnchor(idx: number | null): void {
    const wp = idx !== null && idx >= 0 && idx < this.last.waypoints.length ? this.last.waypoints[idx]! : null;
    this.gizmo.setAnchor(wp && isFiniteWp(wp) ? { lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, this.last.heightMode) } : null);
  }

  private applySelectedOverlay(nextIndex: number | null): void {
    if (this.activeOverlayIndex !== null && this.activeOverlayIndex < this.wpMarkerRefs.length) {
      const prev = this.wpMarkerRefs[this.activeOverlayIndex];
      if (prev) prev.show = true;
    }
    const posCar = nextIndex !== null && nextIndex >= 0 && nextIndex < this.last.waypoints.length ? this.wpVisualPositions[nextIndex] : undefined;
    if (nextIndex !== null && posCar) {
      const safeTheme = normalizeTheme(this.currentTheme);
      const mats = this.mats[safeTheme] ?? this.mats.dark;
      const nextBase = this.wpMarkerRefs[nextIndex];
      if (nextBase) nextBase.show = false;
      const image = createWaypointBadgeDataUrl(nextIndex, true, this.last.errors.has(nextIndex), safeTheme);
      this.selectedOverlayBillboard.position = posCar;
      if (this.selectedOverlayBillboard.image !== image) this.selectedOverlayBillboard.image = image;
      this.selectedOverlayBillboard.id = this.getWaypointPickId(nextIndex);
      this.selectedOverlayBillboard.show = true;
      this.selectedDropPolyline.positions = [this.getWaypointGroundPosition(nextIndex), posCar];
      this.selectedDropPolyline.material = mats.selectedDropMat;
      this.selectedDropPolyline.show = true;
      this.activeOverlayIndex = nextIndex;
    } else {
      this.selectedOverlayBillboard.show = this.selectedDropPolyline.show = false;
      this.activeOverlayIndex = null;
    }
  }

  updateSelectedWaypointVisual(nextIndex: number | null): void {
    this.selectedWaypointIndex = nextIndex;
    this.applySelectedOverlay(nextIndex);
    this.syncGizmoAnchor(nextIndex);
    this.requestRender();
  }

  renderMission(mission: Mission, compiled: CompiledWayline | null, selectedIndex: number | null, errorWaypointIndices: Set<number>): void {
    const safeTheme = normalizeTheme(this.currentTheme);
    const heightMode = mission.config.heightMode;
    const waypoints = compiled?.waypoints ?? mission.waypoints;
    this.last = { mission, compiled, waypoints, errors: new Set(errorWaypointIndices), heightMode };
    this.selectedWaypointIndex = selectedIndex;
    this.gizmo.setAllowedAxes(getAllowedGizmoAxesForMission(mission.type));

    const guideSig = computeGuideSignature(mission, safeTheme);
    if (guideSig !== this.lastGuideSignature) {
      this.lastGuideSignature = guideSig;
      this.ds.mission.entities.removeAll();
      this.ds.mission.entities.suspendEvents();
      try { this.renderMissionGuides(mission); } finally { this.ds.mission.entities.resumeEvents(); }
    }

    const takeoff = mission.config.takeoffPoint;
    const hasValidTakeoff = Boolean(takeoff && isFiniteLngLat(takeoff.lng, takeoff.lat));
    this.takeoffPointPrim.show = hasValidTakeoff;
    if (hasValidTakeoff && takeoff) this.takeoffPointPrim.position = car(takeoff.lng, takeoff.lat, Math.max(1.2, finiteOr(takeoff.alt, 0)));

    const count = waypoints.length;
    if (count === 0) {
      this.wpMarkerRefs.length = this.wpVisualPositions.length = this.wpGroundPositions.length = 0;
      this.activeOverlayIndex = null;
      this.selectedOverlayBillboard.show = this.selectedDropPolyline.show = false;
      this.hideUnusedMissionPrimitives(0, 0, 0);
      this.gizmo.setAnchor(null);
      return this.requestRender();
    }

    const isLight = safeTheme === 'light';
    const mats = this.mats[safeTheme] ?? this.mats.dark;
    this.wpVisualPositions.length = this.wpMarkerRefs.length = count;
    this.wpGroundPositions.length = 0;
    this.wpGroundPositions.length = count;
    let hasInvalid = false;
    for (let i = 0; i < count; i += 1) {
      const wp = waypoints[i]!;
      if (isFiniteWp(wp)) {
        this.wpVisualPositions[i] = car(wp.lng, wp.lat, getWaypointVisualAlt(wp, heightMode));
      } else {
        this.wpVisualPositions[i] = undefined;
        hasInvalid = true;
      }
    }

    let usedPolylines = 0, usedPoints = 0, usedBillboards = 0;
    const pmLen = mats?.passMats?.length ?? 0;
    if (count >= 2 && pmLen > 0) {
      let linePositions: Cesium.Cartesian3[];
      let lineWaypoints: readonly Waypoint[];
      if (!hasInvalid) {
        linePositions = this.wpVisualPositions as Cesium.Cartesian3[];
        lineWaypoints = waypoints;
      } else {
        linePositions = [];
        const validWps: Waypoint[] = [];
        for (let i = 0; i < count; i += 1) {
          const p = this.wpVisualPositions[i];
          if (p) { linePositions.push(p); validWps.push(waypoints[i]!); }
        }
        lineWaypoints = validWps;
      }
      if (linePositions.length >= 2) {
        const { passPolylines, transitionSegments } = partitionWaylinePolylines(linePositions, lineWaypoints);
        for (const seg of transitionSegments) this.acquirePolyline(usedPolylines++, seg, isLight ? 2.5 : 2.2, mats.spineMat);
        for (const run of passPolylines) {
          const passIdx = normPassIndex(run.passIndex);
          this.acquirePolyline(usedPolylines++, run.positions, isLight ? 3.2 : 3.4, mats.passMats[passIdx % pmLen]!);
        }
      }
    }

    const dense = count > 80, veryDense = count > 350, step = veryDense ? 15 : 5, badgeSize = dense ? 20 : 25;
    const isManualWp = mission.type === 'waypoint';
    if (this.prims) {
      for (let i = 0; i < count; i += 1) {
        const posCar = this.wpVisualPositions[i];
        if (!posCar) { this.wpMarkerRefs[i] = null; continue; }
        const hasError = errorWaypointIndices.has(i), pickId = this.getWaypointPickId(i);
        if (!dense || hasError || i === 0 || i === count - 1 || i % step === 0) {
          this.wpMarkerRefs[i] = this.acquireBillboard(usedBillboards++, posCar, createWaypointBadgeDataUrl(i, false, hasError, safeTheme), badgeSize, pickId, i !== selectedIndex);
        } else if (!veryDense || i % 2 === 0) {
          this.wpMarkerRefs[i] = this.acquirePoint(usedPoints++, posCar, mats.spineColor, mats.outlineColor, pickId, i !== selectedIndex);
        } else {
          this.wpMarkerRefs[i] = null;
        }
        if (i === 0 || i === count - 1 || (isManualWp && !dense)) {
          this.acquirePolyline(usedPolylines++, [this.getWaypointGroundPosition(i), posCar], 1, mats.dropMat);
        }
      }
    }
    this.hideUnusedMissionPrimitives(usedPolylines, usedPoints, usedBillboards);
    this.activeOverlayIndex = null;
    this.applySelectedOverlay(selectedIndex);
    this.syncGizmoAnchor(selectedIndex);
    this.requestRender();
  }

  private addGuidePoly(
    ds: Cesium.CustomDataSource, id: string, pts: GeoPoint2D[], height: number, color: Cesium.Color,
    alpha: number, opts: { name?: string; extrudedHeight?: number; outlineColor?: Cesium.Color; outlineWidth?: number } = {},
  ): void {
    const valid = safePts2D(pts);
    if (valid.length < 3) return;
    const safeH = finiteOr(height, 0);
    const safeExt = opts.extrudedHeight !== undefined ? finiteOr(opts.extrudedHeight, safeH) : undefined;
    ds.entities.add({
      id, ...(opts.name ? { name: opts.name } : {}),
      polygon: {
        hierarchy: new Cesium.PolygonHierarchy(ptsCar(valid, safeExt === undefined ? safeH : 0)),
        height: safeH, ...(safeExt !== undefined ? { extrudedHeight: safeExt } : {}),
        material: color.withAlpha(alpha), outline: true, outlineColor: opts.outlineColor ?? color,
        ...(opts.outlineWidth ? { outlineWidth: opts.outlineWidth } : {}),
      },
    });
  }

  private addGuideDashLine(id: string, pts: GeoPoint2D[], color: Cesium.Color, width: number, dashLength: number): void {
    const valid = safePts2D(pts);
    if (valid.length < 2) return;
    this.ds.mission.entities.add({ id, polyline: { positions: ptsCar(valid, 2.5), width, material: new Cesium.PolylineDashMaterialProperty({ color, dashLength }) } });
  }

  private renderMissionGuides(m: Mission): void {
    const isLight = normalizeTheme(this.currentTheme) === 'light';
    const [cyan, emerald, amber] = [css(isLight ? '#0369a1' : '#38bdf8'), css(isLight ? '#047857' : '#10b981'), css(isLight ? '#c2410c' : '#f59e0b')];
    if ((m.type === 'mapping2d' || m.type === 'mapping3d') && m.areaParams) {
      this.addGuidePoly(this.ds.mission, 'guide-area-poly', m.areaParams.polygon, 1.5, cyan, isLight ? 0.14 : 0.11, { outlineWidth: 2 });
    } else if (m.type === 'mappingStrip' && m.stripParams) {
      this.addGuideDashLine('guide-strip-centerline', m.stripParams.polyline, amber, 3, 12);
    } else if (m.type === 'facade' && m.facadeParams) {
      const fp = m.facadeParams;
      const valid = safePts2D(fp.baseline);
      if (valid.length >= 2) {
        const bot = finiteOr(fp.bottomHeightM, 0), top = Math.max(bot + 1, finiteOr(fp.topHeightM, 30));
        this.ds.mission.entities.add({
          id: 'guide-facade-wall',
          wall: { positions: ptsCar(valid, top), minimumHeights: valid.map(() => bot), material: amber.withAlpha(0.22), outline: true, outlineColor: amber },
        });
      }
    } else if ((m.type === 'mappingPrism' || m.type === 'mappingCylinder') && m.solidParams) {
      const sp = m.solidParams;
      if (sp.shape === 'cylinder') {
        if (sp.center && isFiniteLngLat(sp.center.lng, sp.center.lat)) {
          const bot = finiteOr(sp.bottomHeightM, 0), top = finiteOr(sp.topHeightM, bot + 10);
          const radius = Math.max(0.5, finiteOr(sp.radiusM, 10));
          this.ds.mission.entities.add({
            id: 'guide-orbit-cyl', position: car(sp.center.lng, sp.center.lat, (bot + top) / 2),
            cylinder: { length: Math.max(4, Math.abs(top - bot)), topRadius: radius, bottomRadius: radius, material: emerald.withAlpha(0.12), outline: true, outlineColor: emerald.withAlpha(0.8) },
          });
        }
      } else if (sp.footprint) {
        this.addGuidePoly(this.ds.mission, 'guide-orbit-prism', sp.footprint, sp.bottomHeightM, emerald, 0.14, { extrudedHeight: sp.topHeightM });
      }
    } else if (m.type === 'surfaceInspect' && m.surfaceInspectParams) {
      for (const v of m.surfaceInspectParams.volumes) {
        this.addGuidePoly(this.ds.mission, `guide-inspect-${v.id}`, v.footprint, v.baseHeightM, amber, 0.14, { extrudedHeight: v.topHeightM });
      }
    } else if (m.type === 'targetDetection' && m.patrolParams) {
      const pp = m.patrolParams;
      pp.mode === 'route'
        ? this.addGuideDashLine('guide-patrol-route', pp.route, emerald, 2.5, 10)
        : this.addGuidePoly(this.ds.mission, 'guide-patrol-area', pp.polygon, 1.5, emerald, 0.14);
    }
  }

  private clearRubberBand(): void {
    if (!this.draft.rubberBand) return;
    this.ds.draft.entities.remove(this.draft.rubberBand);
    this.draft.rubberBand = null;
    this.requestRender();
  }

  private updateRubberBand(cursor: GeoPoint3D | null): void {
    if (!cursor || this.draft.vertices.length === 0 || !this.isDrawingTool()) return this.clearRubberBand();
    const last = this.draft.vertices[this.draft.vertices.length - 1]!;
    const first = this.draft.vertices[0]!;
    const positions = [car(last.lng, last.lat, 3.2), car(cursor.lng, cursor.lat, 3.2)];
    if (this.draft.closed && this.draft.vertices.length >= 2) positions.push(car(first.lng, first.lat, 3.2));
    if (!this.draft.rubberBand) {
      this.draft.rubberBand = this.ds.draft.entities.add({
        id: 'draft-rubber-band',
        polyline: { positions, width: 2.5, material: new Cesium.PolylineDashMaterialProperty({ color: css('#f59e0b').withAlpha(0.9), dashLength: 10 }) },
      });
    } else if (this.draft.rubberBand.polyline) {
      this.draft.rubberBand.polyline.positions = new Cesium.ConstantProperty(positions);
    }
    this.requestRender();
  }

  renderDraftVertices(vertices: GeoPoint2D[], closed: boolean): void {
    this.draft.vertices = vertices.map((v) => ({ ...v }));
    this.draft.closed = closed;
    this.draft.rubberBand = null;
    this.ds.draft.entities.removeAll();
    if (vertices.length === 0) return this.requestRender();
    const pts = ptsCar(vertices, 3);
    const accent = css('#f59e0b');
    pts.forEach((position, idx) => this.ds.draft.entities.add({
      id: `draft-pt-${idx}`, position,
      point: { pixelSize: 10, color: accent, outlineColor: Cesium.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    }));
    if (pts.length >= 2) this.ds.draft.entities.add({ id: 'draft-line', polyline: { positions: closed ? [...pts, pts[0]!] : pts, width: 3, material: accent } });
    if (closed && pts.length >= 3) this.addGuidePoly(this.ds.draft, 'draft-poly', vertices, 2, accent, 0.22);
    this.requestRender();
  }

  renderNoFlyZones(nfzs: NoFlyZone[]): void {
    this.ds.nfz.entities.removeAll();
    const danger = css('#dc2626');
    const deduped = new Map<string, { zone: NoFlyZone; poly: GeoPoint2D[] }>();
    for (const z of nfzs) {
      if (!z || typeof z !== 'object' || typeof z.id !== 'string' || !z.id) continue;
      const poly = safePts2D(z.polygon);
      if (poly.length < 3) continue;
      deduped.set(z.id, { zone: z, poly });
    }
    for (const { zone: z, poly } of deduped.values()) {
      const bottom = finiteOr(z.minAltM, 0);
      const top = Math.max(bottom, finiteOr(z.maxAltM, 140));
      this.addGuidePoly(this.ds.nfz, `nfz:${z.id}`, poly, bottom, danger, 0.28, {
        name: z.name, extrudedHeight: top, outlineColor: danger.withAlpha(0.95), outlineWidth: 2,
      });
      const avgLng = poly.reduce((s, p) => s + p.lng, 0) / poly.length;
      const avgLat = poly.reduce((s, p) => s + p.lat, 0) / poly.length;
      this.ds.nfz.entities.add({
        id: `nfz-label:${z.id}`, position: car(avgLng, avgLat, top + 4),
        label: {
          text: `NFZ · ${z.name}`, font: '700 11px Inter, sans-serif', fillColor: Cesium.Color.WHITE,
          outlineColor: css('#991b1b'), outlineWidth: 4, style: Cesium.LabelStyle.FILL_AND_OUTLINE, disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
    this.requestRender();
  }

  updateSimulatedDrone(pos: GeoPoint3D | null, headingDeg = 0): void {
    if (!pos || !isFiniteLngLat(pos.lng, pos.lat) || !Number.isFinite(pos.alt)) {
      this.droneSimActive = false;
      if (this.droneBillboard?.show) { this.droneBillboard.show = false; this.requestRender(); }
      return;
    }
    this.droneSimActive = true;
    const position = car(pos.lng, pos.lat, pos.alt), rotation = Cesium.Math.toRadians(-finiteOr(headingDeg, 0));
    if (!this.droneBillboard) {
      this.droneBillboard = this.prims.simBillboards.add({
        show: !this.fpvActive, position, rotation, width: 44, height: 44, verticalOrigin: Cesium.VerticalOrigin.CENTER,
        image: createDroneSvgDataUrl(normalizeTheme(this.currentTheme) === 'light' ? '#0284c7' : '#38bdf8'),
        disableDepthTestDistance: Number.POSITIVE_INFINITY, id: { id: 'simulated-drone' },
      });
    } else {
      this.droneBillboard.position = position;
      this.droneBillboard.rotation = rotation;
      this.droneBillboard.show = !this.fpvActive;
    }
    this.requestRender();
  }

  async load3DTileset(url: string, name?: string): Promise<LoadedAssetItem> {
    const tileset = await Cesium.Cesium3DTileset.fromUrl(url);
    this.viewer.scene.primitives.add(tileset);
    tileset.tileLoad.addEventListener(() => this.requestRender());
    const id = `tiles_${Date.now().toString(36)}_${++assetIdSeq}`;
    this.tilesets.set(id, tileset);
    void this.viewer.zoomTo(tileset);
    this.requestRender();
    return { id, name: name?.trim() || url.split('/').slice(-2).join('/') || '3D Tileset', kind: '3dtiles', url, visible: true };
  }

  loadLocalGltfFile(file: File, center: GeoPoint3D = DEMO_CAMPUS_CENTER): LoadedAssetItem {
    const url = URL.createObjectURL(file);
    const id = `gltf_${Date.now().toString(36)}_${++assetIdSeq}`;
    const prev = this.gltfAssets.get(id);
    if (prev) {
      URL.revokeObjectURL(prev.url);
      this.ds.gltf.entities.removeById(id);
    }
    const safeCenter = isFiniteLngLat(center.lng, center.lat) && Number.isFinite(center.alt) ? center : DEMO_CAMPUS_CENTER;
    this.gltfAssets.set(id, { url, center: { ...safeCenter } });
    const position = car(safeCenter.lng, safeCenter.lat, safeCenter.alt);
    try {
      this.ds.gltf.entities.add({
        id, name: file.name, position,
        orientation: Cesium.Transforms.headingPitchRollQuaternion(position, new Cesium.HeadingPitchRoll(0, 0, 0)),
        model: { uri: url, minimumPixelSize: 64, maximumScale: 2000 },
      });
    } catch (err) {
      this.gltfAssets.delete(id);
      URL.revokeObjectURL(url);
      throw err;
    }
    this.flyToPoint({ ...safeCenter, alt: safeCenter.alt + 20 }, 160);
    this.requestRender();
    return { id, name: file.name, kind: 'gltf', url, visible: true };
  }

  flyToAsset(asset: LoadedAssetItem): void {
    if (asset.kind === '3dtiles') {
      const ts = this.tilesets.get(asset.id);
      if (!ts) return;
      if (this.viewer.scene.mode === Cesium.SceneMode.SCENE3D) this.emitViewMode('3d');
      void this.viewer.flyTo(ts, { duration: 0.75 });
      return this.requestRender();
    }
    const c = this.gltfAssets.get(asset.id)?.center ?? DEMO_CAMPUS_CENTER;
    this.flyToPoint({ ...c, alt: c.alt + 20 }, 160);
  }

  setAssetVisible(asset: LoadedAssetItem, visible: boolean): void {
    const target = asset.kind === '3dtiles' ? this.tilesets.get(asset.id) : this.ds.gltf.entities.getById(asset.id);
    if (target) { target.show = visible; this.requestRender(); }
  }

  removeAsset(asset: LoadedAssetItem): void {
    if (asset.kind === '3dtiles') {
      const ts = this.tilesets.get(asset.id);
      if (ts) { this.viewer.scene.primitives.remove(ts); this.tilesets.delete(asset.id); }
    } else {
      this.ds.gltf.entities.removeById(asset.id);
      const entry = this.gltfAssets.get(asset.id);
      if (entry) { URL.revokeObjectURL(entry.url); this.gltfAssets.delete(asset.id); }
    }
    this.requestRender();
  }

  private isPickable3DSurfaceObject(pickedObj: unknown): boolean {
    if (!pickedObj || typeof pickedObj !== 'object') return false;
    if (pickedObj instanceof Cesium.Cesium3DTileFeature || (pickedObj as { primitive?: unknown }).primitive instanceof Cesium.Cesium3DTileset) return true;
    const ent = (pickedObj as { id?: unknown }).id;
    return ent instanceof Cesium.Entity && (
      this.ds.gltf.entities.contains(ent) || (this.ds.campus.entities.contains(ent) && !NON_3D_CAMPUS_IDS.has(ent.id))
    );
  }

  private pickGeoPosition(winPos: Cesium.Cartesian2, allow3DDepthPick = true): GeoPoint3D | null {
    const scene = this.viewer.scene;
    let cartesian: Cesium.Cartesian3 | undefined;
    if (allow3DDepthPick && scene.mode === Cesium.SceneMode.SCENE3D && scene.pickPositionSupported && this.isPickable3DSurfaceObject(scene.pick(winPos))) {
      const p3d = scene.pickPosition(winPos);
      if (p3d && Cesium.defined(p3d)) cartesian = p3d;
    }
    cartesian ??= this.viewer.camera.pickEllipsoid(winPos, scene.globe.ellipsoid);
    if (!cartesian) return null;
    const c = Cesium.Cartographic.fromCartesian(cartesian);
    if (!c || !Number.isFinite(c.longitude) || !Number.isFinite(c.latitude) || !Number.isFinite(c.height)) return null;
    return {
      lng: Number(Cesium.Math.toDegrees(c.longitude).toFixed(7)),
      lat: Number(Cesium.Math.toDegrees(c.latitude).toFixed(7)),
      alt: Math.max(0, Number((scene.mode === Cesium.SceneMode.SCENE3D ? c.height : 0).toFixed(2))),
    };
  }

  private bindInteractionHandlers(): void {
    const h = (this.clickHandler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas));
    h.setInputAction((ev: { position: Cesium.Cartesian2 }) => {
      if (this.gizmo.isDragging()) return;
      const picked = this.viewer.scene.pick(ev.position);
      const id = picked && typeof picked === 'object' ? ((picked as { id?: { id?: string } }).id?.id ?? '') : '';
      if (id.startsWith('enu-handle:') || id.startsWith('enu-shaft:')) return;
      if (this.interactionTool === 'select') {
        if (id.startsWith('waypoint:')) {
          const idx = Number.parseInt(id.slice(9), 10);
          if (Number.isFinite(idx)) this.callbacks.onSelectWaypoint(idx);
        }
        return;
      }
      if (this.isDrawingTool()) {
        const now = performance.now();
        if (this.draft.lastPos && now - this.draft.lastTime < 350 && Cesium.Cartesian2.distance(this.draft.lastPos, ev.position) < 6) return;
        this.draft.lastTime = now;
        this.draft.lastPos = ev.position.clone();
      }
      const geo = this.pickGeoPosition(ev.position, true);
      if (geo) this.callbacks.onMapClick(geo);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    h.setInputAction(() => {
      if (!this.gizmo.isDragging() && this.isDrawingTool()) { this.clearRubberBand(); this.callbacks.onFinishDraw(); }
    }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    let lastMoveTime = 0;
    h.setInputAction((ev: { endPosition: Cesium.Cartesian2 }) => {
      const now = performance.now(), drawing = this.isDrawingTool();
      if (now - lastMoveTime < (drawing ? 24 : 60)) return;
      lastMoveTime = now;
      const geo = this.pickGeoPosition(ev.endPosition, this.interactionTool !== 'select');
      this.callbacks.onCursorMove(geo);
      if (drawing) this.updateRubberBand(geo);
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    this.clickHandler?.destroy();
    this.clickHandler = null;
    this.gizmo.destroy();
    this.fovRenderer.destroy();
    for (const { url } of this.gltfAssets.values()) URL.revokeObjectURL(url);
    this.gltfAssets.clear();
    if (!this.viewer.isDestroyed()) this.viewer.destroy();
  }
}
