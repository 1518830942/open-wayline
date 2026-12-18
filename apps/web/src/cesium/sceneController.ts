import * as Cesium from 'cesium';
import type {
  CameraFrustum,
  CompiledWayline,
  GeoPoint2D,
  GeoPoint3D,
  HeightMode,
  Mission,
  NoFlyZone,
  Waypoint,
} from '@open-wayline/core';
import type { BasemapConfig, EditorTheme } from '@open-wayline/sdk/protocol';
import {
  createBasemapImageryProvider,
  createOfflineImageryProvider,
} from './offlineImagery';
import {
  DEMO_CAMPUS_CENTER,
  buildDemoCampusDataSource,
  populateDemoCampusDataSource,
} from './demoCampus';
import { EnuGizmoController, type EnuAxis } from './enuGizmo';
import { FovFrustumRenderer } from './fovFrustum';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from './droneVisual';

export type MapInteractionTool =
  | 'select'
  | 'addWaypoint'
  | 'drawPolygon'
  | 'drawPolyline'
  | 'drawNfz'
  | 'pickCenter';

export interface CursorReadout {
  lng: number;
  lat: number;
  alt: number;
}

export interface LoadedAssetItem {
  id: string;
  name: string;
  kind: '3dtiles' | 'gltf';
  url: string;
  visible: boolean;
}

export type SceneViewMode = '3d' | '2d' | 'top';

export interface SceneCallbacks {
  onSelectWaypoint: (index: number | null) => void;
  onMapClick: (pos: GeoPoint3D) => void;
  onFinishDraw: () => void;
  onCursorMove: (pos: CursorReadout | null) => void;
  onWaypointDrag: (index: number, pos: GeoPoint3D, axis: EnuAxis, final: boolean) => void;
  onViewModeChange?: (mode: SceneViewMode) => void;
}

interface SavedCameraPose {
  destination: Cesium.Cartesian3;
  heading: number;
  pitch: number;
  roll: number;
  fov: number;
}

interface ThemeMissionMaterials {
  spineColor: Cesium.Color;
  outlineColor: Cesium.Color;
  spineMat: Cesium.Material;
  passMats: Cesium.Material[];
  dropMat: Cesium.Material;
  selectedDropMat: Cesium.Material;
}

const PASS_COLORS_DARK = ['#38bdf8', '#22c55e', '#f59e0b', '#a78bfa', '#fb7185'];
const PASS_COLORS_LIGHT = ['#0369a1', '#047857', '#b45309', '#6d28d9', '#be123c'];

/**
 * Computes the visual 3D display elevation for a waypoint in the Cesium scene.
 * In AGL / Real-Time Follow Surface modes, combines ground/DEM altitude + AGL height
 * so the 3D path visibly follows undulating terrain.
 */
export function getWaypointVisualAlt(wp: Waypoint, heightMode: HeightMode): number {
  if (
    (heightMode === 'aboveGroundLevel' || heightMode === 'realTimeFollowSurface') &&
    typeof wp.groundAlt === 'number' &&
    Number.isFinite(wp.groundAlt)
  ) {
    return wp.groundAlt + wp.alt;
  }
  return wp.alt;
}

export function getAllowedGizmoAxesForMission(type: Mission['type']): EnuAxis[] {
  if (type === 'waypoint') return ['east', 'north', 'up'];
  if (
    type === 'mapping2d' ||
    type === 'mapping3d' ||
    type === 'mappingStrip' ||
    type === 'targetDetection'
  ) {
    return ['up'];
  }
  return [];
}

/**
 * Partitions 3D wayline positions into contiguous intra-pass polylines plus 2-point
 * inter-pass transition connectors — eliminating the 2x duplicate full-spine vertex
 * VBO encoding on single-pass and multi-pass 5,000+ WP missions.
 */
export function partitionWaylinePolylines<T>(
  positions: readonly T[],
  waypoints: readonly Pick<Waypoint, 'passIndex'>[],
): {
  passPolylines: Array<{ passIndex: number; positions: T[] }>;
  transitionSegments: Array<[T, T]>;
} {
  const count = Math.min(positions.length, waypoints.length);
  if (count < 2) {
    return { passPolylines: [], transitionSegments: [] };
  }

  const firstPass = waypoints[0]!.passIndex ?? 0;
  let firstTransitionAt = -1;
  for (let i = 1; i < count; i += 1) {
    if ((waypoints[i]!.passIndex ?? 0) !== firstPass) {
      firstTransitionAt = i;
      break;
    }
  }

  // Single-pass fast path (zero spine duplication, zero array slice allocation)
  if (firstTransitionAt === -1) {
    return {
      passPolylines: [{ passIndex: firstPass, positions: positions as T[] }],
      transitionSegments: [],
    };
  }

  const passPolylines: Array<{ passIndex: number; positions: T[] }> = [];
  const transitionSegments: Array<[T, T]> = [];

  if (firstTransitionAt >= 2) {
    passPolylines.push({
      passIndex: firstPass,
      positions: positions.slice(0, firstTransitionAt),
    });
  }

  let runStart = firstTransitionAt;
  let runPass = waypoints[firstTransitionAt]!.passIndex ?? 0;
  transitionSegments.push([
    positions[firstTransitionAt - 1]!,
    positions[firstTransitionAt]!,
  ]);

  for (let i = firstTransitionAt + 1; i < count; i += 1) {
    const pass = waypoints[i]!.passIndex ?? 0;
    if (pass !== runPass) {
      if (i - runStart >= 2) {
        passPolylines.push({
          passIndex: runPass,
          positions: positions.slice(runStart, i),
        });
      }
      transitionSegments.push([positions[i - 1]!, positions[i]!]);
      runStart = i;
      runPass = pass;
    }
  }

  if (count - runStart >= 2) {
    passPolylines.push({
      passIndex: runPass,
      positions: positions.slice(runStart, count),
    });
  }

  return { passPolylines, transitionSegments };
}

function hashPoints2D(pts: readonly GeoPoint2D[] | undefined): string {
  if (!pts || pts.length === 0) return '0';
  let acc = `${pts.length}:`;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]!;
    acc += `${p.lng.toFixed(7)},${p.lat.toFixed(7)};`;
  }
  return acc;
}

function computeGuideSignature(mission: Mission, theme: EditorTheme): string {
  const base = `${theme}:${mission.type}:`;
  switch (mission.type) {
    case 'mapping2d':
    case 'mapping3d':
      return base + hashPoints2D(mission.areaParams?.polygon);
    case 'mappingStrip':
      return base + hashPoints2D(mission.stripParams?.polyline);
    case 'facade':
      return (
        base +
        `${mission.facadeParams?.bottomHeightM ?? 0}:${mission.facadeParams?.topHeightM ?? 0}:` +
        hashPoints2D(mission.facadeParams?.baseline)
      );
    case 'mappingPrism':
    case 'mappingCylinder': {
      const sp = mission.solidParams;
      if (!sp) return base;
      return (
        base +
        `${sp.shape}:${sp.center.lng.toFixed(7)},${sp.center.lat.toFixed(7)}:` +
        `${sp.radiusM}:${sp.bottomHeightM}:${sp.topHeightM}:` +
        hashPoints2D(sp.footprint)
      );
    }
    case 'surfaceInspect': {
      const vols = mission.surfaceInspectParams?.volumes;
      if (!vols || vols.length === 0) return base;
      let acc = base;
      for (let i = 0; i < vols.length; i += 1) {
        const v = vols[i]!;
        acc += `${v.id}:${v.baseHeightM}:${v.topHeightM}:${hashPoints2D(v.footprint)}|`;
      }
      return acc;
    }
    case 'targetDetection': {
      const pp = mission.patrolParams;
      if (!pp) return base;
      return (
        base +
        `${pp.mode}:` +
        (pp.mode === 'route' ? hashPoints2D(pp.route) : hashPoints2D(pp.polygon))
      );
    }
    default:
      return base;
  }
}

export class WaylineSceneController {
  readonly viewer: Cesium.Viewer;

  private readonly callbacks: SceneCallbacks;
  private readonly campusDataSource: Cesium.CustomDataSource;
  private readonly missionDataSource: Cesium.CustomDataSource;
  private readonly draftDataSource: Cesium.CustomDataSource;
  private readonly nfzDataSource: Cesium.CustomDataSource;
  private readonly gltfDataSource: Cesium.CustomDataSource;

  // Low-level pooled mission & simulation primitive collections (zero Entity/DataSource churn)
  private readonly missionPolylines: Cesium.PolylineCollection;
  private readonly missionPoints: Cesium.PointPrimitiveCollection;
  private readonly missionBillboards: Cesium.BillboardCollection;
  private readonly simBillboards: Cesium.BillboardCollection;

  private readonly polylinePool: Cesium.Polyline[] = [];
  private readonly pointPool: Cesium.PointPrimitive[] = [];
  private readonly billboardPool: Cesium.Billboard[] = [];
  private prevUsedPolylines = 0;
  private prevUsedPoints = 0;
  private prevUsedBillboards = 0;

  private readonly takeoffPointPrim: Cesium.PointPrimitive;
  private readonly selectedOverlayBillboard: Cesium.Billboard;
  private readonly selectedDropPolyline: Cesium.Polyline;
  private droneBillboard: Cesium.Billboard | null = null;
  private droneSimActive = false;

  private readonly matsDark: ThemeMissionMaterials;
  private readonly matsLight: ThemeMissionMaterials;
  private readonly waypointPickIds: Array<{ id: string }> = [];
  private wpMarkerRefs: Array<Cesium.Billboard | Cesium.PointPrimitive | null> = [];
  private wpVisualPositions: Cesium.Cartesian3[] = [];
  private wpGroundPositions: Array<Cesium.Cartesian3 | undefined> = [];
  private lastGuideSignature = '';

  private readonly gizmo: EnuGizmoController;
  private readonly fovRenderer: FovFrustumRenderer;

  private baseOfflineLayer: Cesium.ImageryLayer | null = null;
  private activeOnlineLayer: Cesium.ImageryLayer | null = null;
  private currentTheme: EditorTheme = 'dark';

  private tilesets = new Map<string, Cesium.Cesium3DTileset>();
  private gltfObjectUrls = new Map<string, string>();
  private gltfCenters = new Map<string, GeoPoint3D>();
  private clickHandler: Cesium.ScreenSpaceEventHandler | null = null;
  private removeCameraSyncListener: (() => void) | null = null;
  private removeMorphSyncListener: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;

  private currentViewMode: SceneViewMode = '3d';
  private interactionTool: MapInteractionTool = 'select';
  private selectedWaypointIndex: number | null = null;
  private activeOverlayIndex: number | null = null;
  private dragLockedIndex: number | null = null;
  private dragLockedWpId: string | null = null;
  private fpvSavedCamera: SavedCameraPose | null = null;
  private fpvActive = false;
  private userGizmoVisible = true;
  private userFovVisible = true;

  // Draft drawing rubber-band & double-click dedupe state
  private currentDraftVertices: GeoPoint2D[] = [];
  private currentDraftClosed = false;
  private rubberBandEntity: Cesium.Entity | null = null;
  private lastDrawClickTime = 0;
  private lastDrawClickPos: Cesium.Cartesian2 | null = null;

  // Cached render state for O(1) incremental selection highlight
  private lastRenderedMission: Mission | null = null;
  private lastRenderedCompiled: CompiledWayline | null = null;
  private lastRenderedWaypoints: Waypoint[] = [];
  private lastErrorSet = new Set<number>();
  private lastHeightMode: HeightMode = 'relativeToStartPoint';

  constructor(
    container: HTMLElement,
    callbacks: SceneCallbacks,
    initialTheme: EditorTheme = 'dark',
  ) {
    // STRICTLY disable Cesium Ion so zero 401 Ion errors or external token requests occur
    Cesium.Ion.defaultAccessToken = '';

    this.callbacks = callbacks;
    this.currentTheme = initialTheme;

    const hiddenCredit = document.createElement('div');
    hiddenCredit.className = 'cesium-credit-hidden';
    container.appendChild(hiddenCredit);

    this.viewer = new Cesium.Viewer(container, {
      baseLayer: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      selectionIndicator: false,
      infoBox: false,
      vrButton: false,
      shouldAnimate: false,
      requestRenderMode: true,
      maximumRenderTimeChange: Number.POSITIVE_INFINITY,
      creditContainer: hiddenCredit,
      terrainProvider: new Cesium.EllipsoidTerrainProvider(),
      skyAtmosphere: new Cesium.SkyAtmosphere(),
      contextOptions: {
        webgl: {
          alpha: false,
          antialias: true,
          preserveDrawingBuffer: true,
        },
      },
    });

    this.viewer.scene.globe.depthTestAgainstTerrain = false;
    this.viewer.scene.globe.enableLighting = false;
    this.viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString(
      initialTheme === 'dark' ? '#0b1220' : '#dbe5f0',
    );
    this.viewer.scene.backgroundColor = Cesium.Color.fromCssColorString(
      initialTheme === 'dark' ? '#070b13' : '#e2ebf5',
    );
    this.viewer.scene.highDynamicRange = false;

    // Pre-build reusable materials for dark & light mission themes
    const darkSpine = Cesium.Color.fromCssColorString('#38bdf8');
    this.matsDark = {
      spineColor: darkSpine,
      outlineColor: Cesium.Color.fromCssColorString('#090e17'),
      spineMat: Cesium.Material.fromType('Color', { color: darkSpine.withAlpha(0.35) }),
      passMats: PASS_COLORS_DARK.map((hex) =>
        Cesium.Material.fromType('PolylineGlow', {
          glowPower: 0.16,
          color: Cesium.Color.fromCssColorString(hex),
        }),
      ),
      dropMat: Cesium.Material.fromType('Color', {
        color: Cesium.Color.fromCssColorString('#64748b').withAlpha(0.65),
      }),
      selectedDropMat: Cesium.Material.fromType('Color', {
        color: Cesium.Color.fromCssColorString('#d97706').withAlpha(0.75),
      }),
    };

    const lightSpine = Cesium.Color.fromCssColorString('#0369a1');
    this.matsLight = {
      spineColor: lightSpine,
      outlineColor: Cesium.Color.fromCssColorString('#ffffff'),
      spineMat: Cesium.Material.fromType('Color', { color: lightSpine.withAlpha(0.55) }),
      passMats: PASS_COLORS_LIGHT.map((hex) =>
        Cesium.Material.fromType('Color', {
          color: Cesium.Color.fromCssColorString(hex),
        }),
      ),
      dropMat: Cesium.Material.fromType('Color', {
        color: Cesium.Color.fromCssColorString('#475569').withAlpha(0.65),
      }),
      selectedDropMat: Cesium.Material.fromType('Color', {
        color: Cesium.Color.fromCssColorString('#d97706').withAlpha(0.8),
      }),
    };

    // Install offline tactical grid imagery layer as permanent zero-network foundation
    this.installOfflineBaseLayer(initialTheme);

    // Data sources for static/guide volumes
    this.campusDataSource = buildDemoCampusDataSource(initialTheme);
    this.missionDataSource = new Cesium.CustomDataSource('openwayline-mission');
    this.draftDataSource = new Cesium.CustomDataSource('openwayline-draft');
    this.nfzDataSource = new Cesium.CustomDataSource('openwayline-nfz');
    this.gltfDataSource = new Cesium.CustomDataSource('openwayline-gltf');

    void this.viewer.dataSources.add(this.campusDataSource);
    void this.viewer.dataSources.add(this.nfzDataSource);
    void this.viewer.dataSources.add(this.missionDataSource);
    void this.viewer.dataSources.add(this.draftDataSource);
    void this.viewer.dataSources.add(this.gltfDataSource);

    // Low-level pooled collections for fast high-waypoint rendering
    this.missionPolylines = this.viewer.scene.primitives.add(new Cesium.PolylineCollection());
    this.missionPoints = this.viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection());
    this.missionBillboards = this.viewer.scene.primitives.add(new Cesium.BillboardCollection());
    this.simBillboards = this.viewer.scene.primitives.add(new Cesium.BillboardCollection());

    const zeroA = Cesium.Cartesian3.fromDegrees(0, 0, 0);
    const zeroB = Cesium.Cartesian3.fromDegrees(0, 0, 1);

    this.takeoffPointPrim = this.missionPoints.add({
      show: false,
      position: zeroA,
      pixelSize: 9,
      color: Cesium.Color.fromCssColorString('#10b981'),
      outlineColor: Cesium.Color.WHITE,
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });

    this.selectedDropPolyline = this.missionPolylines.add({
      show: false,
      positions: [zeroA, zeroB],
      width: 1.4,
      material: this.matsDark.selectedDropMat,
    });

    this.selectedOverlayBillboard = this.missionBillboards.add({
      show: false,
      position: zeroB,
      image: createWaypointBadgeDataUrl(0, true, false, initialTheme),
      width: 30,
      height: 30,
      verticalOrigin: Cesium.VerticalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
      id: this.getWaypointPickId(0),
    });

    this.fovRenderer = new FovFrustumRenderer(this.viewer, initialTheme);
    this.gizmo = new EnuGizmoController(this.viewer, {
      onDragStart: () => {
        const idx = this.selectedWaypointIndex;
        this.dragLockedIndex = idx;
        this.dragLockedWpId =
          idx !== null && idx >= 0 && idx < this.lastRenderedWaypoints.length
            ? (this.lastRenderedWaypoints[idx]?.id ?? null)
            : null;
      },
      onDrag: (pos, axis) => {
        const idx = this.selectedWaypointIndex;
        if (
          idx === null ||
          idx !== this.dragLockedIndex ||
          (this.dragLockedWpId !== null &&
            (this.lastRenderedWaypoints[idx]?.id ?? null) !== this.dragLockedWpId)
        ) {
          this.cancelGizmoDrag();
          return;
        }
        this.callbacks.onWaypointDrag(idx, pos, axis, false);
      },
      onDragEnd: (pos, axis) => {
        const idx = this.selectedWaypointIndex;
        const lockedIdx = this.dragLockedIndex;
        const lockedId = this.dragLockedWpId;
        this.dragLockedIndex = null;
        this.dragLockedWpId = null;
        if (
          idx === null ||
          idx !== lockedIdx ||
          (lockedId !== null && (this.lastRenderedWaypoints[idx]?.id ?? null) !== lockedId)
        ) {
          return;
        }
        this.callbacks.onWaypointDrag(idx, pos, axis, true);
      },
    });

    this.bindInteractionHandlers();
    this.removeCameraSyncListener = this.viewer.camera.moveEnd.addEventListener(() => {
      this.syncViewModeFromCamera();
      this.requestRender();
    });
    this.removeMorphSyncListener = this.viewer.scene.morphComplete.addEventListener(() => {
      this.syncViewModeFromCamera();
      this.requestRender();
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.viewer.isDestroyed()) {
          this.viewer.resize();
          this.requestRender();
        }
      });
      this.resizeObserver.observe(container);
    }

    this.flyToCampus(0);
    this.requestRender();
  }

  requestRender(): void {
    if (!this.viewer.isDestroyed()) {
      this.viewer.scene.requestRender();
    }
  }

  private getWaypointPickId(idx: number): { id: string } {
    let entry = this.waypointPickIds[idx];
    if (!entry) {
      entry = { id: `waypoint:${idx}` };
      this.waypointPickIds[idx] = entry;
    }
    return entry;
  }

  private acquirePolyline(
    usedIndex: number,
    positions: Cesium.Cartesian3[],
    width: number,
    material: Cesium.Material,
  ): Cesium.Polyline {
    if (usedIndex < this.polylinePool.length) {
      const poly = this.polylinePool[usedIndex]!;
      poly.positions = positions;
      poly.width = width;
      poly.material = material;
      poly.show = true;
      return poly;
    }
    const created = this.missionPolylines.add({
      show: true,
      positions,
      width,
      material,
    });
    this.polylinePool.push(created);
    return created;
  }

  private acquirePoint(
    usedIndex: number,
    position: Cesium.Cartesian3,
    color: Cesium.Color,
    outlineColor: Cesium.Color,
    pickId: { id: string },
    visible: boolean,
  ): Cesium.PointPrimitive {
    if (usedIndex < this.pointPool.length) {
      const pt = this.pointPool[usedIndex]!;
      pt.position = position;
      pt.color = color;
      pt.outlineColor = outlineColor;
      pt.id = pickId;
      pt.show = visible;
      return pt;
    }
    const created = this.missionPoints.add({
      show: visible,
      position,
      pixelSize: 5,
      color,
      outlineColor,
      outlineWidth: 1,
      id: pickId,
    });
    this.pointPool.push(created);
    return created;
  }

  private acquireBillboard(
    usedIndex: number,
    position: Cesium.Cartesian3,
    image: string,
    size: number,
    pickId: { id: string },
    visible: boolean,
  ): Cesium.Billboard {
    if (usedIndex < this.billboardPool.length) {
      const bb = this.billboardPool[usedIndex]!;
      bb.position = position;
      if (bb.image !== image) {
        bb.image = image;
      }
      bb.width = size;
      bb.height = size;
      bb.id = pickId;
      bb.show = visible;
      return bb;
    }
    const created = this.missionBillboards.add({
      show: visible,
      position,
      image,
      width: size,
      height: size,
      verticalOrigin: Cesium.VerticalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
      id: pickId,
    });
    this.billboardPool.push(created);
    return created;
  }

  private hideUnusedMissionPrimitives(
    usedPolylines: number,
    usedPoints: number,
    usedBillboards: number,
  ): void {
    for (let i = usedPolylines; i < this.prevUsedPolylines; i += 1) {
      this.polylinePool[i]!.show = false;
    }
    this.prevUsedPolylines = usedPolylines;

    for (let i = usedPoints; i < this.prevUsedPoints; i += 1) {
      this.pointPool[i]!.show = false;
    }
    this.prevUsedPoints = usedPoints;

    for (let i = usedBillboards; i < this.prevUsedBillboards; i += 1) {
      this.billboardPool[i]!.show = false;
    }
    this.prevUsedBillboards = usedBillboards;
  }

  private emitViewMode(next: SceneViewMode): void {
    if (this.currentViewMode !== next) {
      this.currentViewMode = next;
      this.callbacks.onViewModeChange?.(next);
    }
  }

  private syncViewModeFromCamera(): void {
    const mode = this.viewer.scene.mode;
    if (mode === Cesium.SceneMode.SCENE2D) {
      this.emitViewMode('2d');
      return;
    }
    if (mode === Cesium.SceneMode.SCENE3D) {
      if (this.fpvActive) {
        this.emitViewMode('3d');
        return;
      }
      if (this.currentViewMode === 'top') {
        if (this.viewer.camera.pitch > Cesium.Math.toRadians(-80)) {
          this.emitViewMode('3d');
        }
      } else if (this.currentViewMode === '2d') {
        this.emitViewMode('3d');
      }
    }
  }

  getViewMode(): SceneViewMode {
    return this.currentViewMode;
  }

  private getActiveFramingTarget(): { lng: number; lat: number; radiusM: number } {
    const wps = this.lastRenderedWaypoints;
    if (wps.length > 0) {
      const pts =
        this.wpVisualPositions.length === wps.length
          ? this.wpVisualPositions
          : wps.map((wp) =>
              Cesium.Cartesian3.fromDegrees(
                wp.lng,
                wp.lat,
                getWaypointVisualAlt(wp, this.lastHeightMode),
              ),
            );
      const sphere = Cesium.BoundingSphere.fromPoints(pts);
      const carto = Cesium.Cartographic.fromCartesian(sphere.center);
      if (
        carto &&
        Number.isFinite(carto.longitude) &&
        Number.isFinite(carto.latitude)
      ) {
        return {
          lng: Cesium.Math.toDegrees(carto.longitude),
          lat: Cesium.Math.toDegrees(carto.latitude),
          radiusM: Math.max(85, sphere.radius),
        };
      }
    }
    return {
      lng: DEMO_CAMPUS_CENTER.lng,
      lat: DEMO_CAMPUS_CENTER.lat,
      radiusM: 95,
    };
  }

  private installOfflineBaseLayer(theme: EditorTheme): void {
    if (this.baseOfflineLayer) {
      this.viewer.imageryLayers.remove(this.baseOfflineLayer, true);
      this.baseOfflineLayer = null;
    }
    const offlineProvider = createOfflineImageryProvider(theme);
    this.baseOfflineLayer = this.viewer.imageryLayers.addImageryProvider(offlineProvider, 0);
    this.requestRender();
  }

  setTheme(theme: EditorTheme): void {
    const changed = this.currentTheme !== theme;
    this.currentTheme = theme;
    this.viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString(
      theme === 'dark' ? '#0b1220' : '#dbe5f0',
    );
    this.viewer.scene.backgroundColor = Cesium.Color.fromCssColorString(
      theme === 'dark' ? '#070b13' : '#e2ebf5',
    );
    this.installOfflineBaseLayer(theme);
    this.fovRenderer.setTheme(theme);

    if (this.droneBillboard) {
      this.droneBillboard.image = createDroneSvgDataUrl(
        theme === 'light' ? '#0284c7' : '#38bdf8',
      );
    }

    if (changed) {
      const wasVisible = this.campusDataSource.show;
      populateDemoCampusDataSource(this.campusDataSource, theme);
      this.campusDataSource.show = wasVisible;
      if (this.lastRenderedMission) {
        this.renderMission(
          this.lastRenderedMission,
          this.lastRenderedCompiled,
          this.selectedWaypointIndex,
          this.lastErrorSet,
        );
      }
    }
    this.requestRender();
  }

  setBasemap(config: BasemapConfig): void {
    if (this.activeOnlineLayer) {
      this.viewer.imageryLayers.remove(this.activeOnlineLayer, true);
      this.activeOnlineLayer = null;
    }
    if (config.provider === 'offline-grid') {
      this.requestRender();
      return;
    }
    const provider = createBasemapImageryProvider(config, this.currentTheme);
    if (!provider) {
      this.requestRender();
      return;
    }
    // Prevent network tile failures from bubbling uncaught console errors
    provider.errorEvent.addEventListener(() => {
      // Fallback offline base layer beneath remains visible
    });
    this.activeOnlineLayer = this.viewer.imageryLayers.addImageryProvider(provider);
    this.requestRender();
  }

  setDemoCampusVisible(visible: boolean): void {
    this.campusDataSource.show = visible;
    this.requestRender();
  }

  setInteractionTool(tool: MapInteractionTool): void {
    this.interactionTool = tool;
    this.viewer.canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    if (tool === 'select') {
      this.clearRubberBand();
    }
    this.requestRender();
  }

  setGizmoVisible(visible: boolean): void {
    this.userGizmoVisible = visible;
    this.gizmo.setVisible(visible && !this.fpvActive);
  }

  isGizmoDragging(): boolean {
    return this.gizmo.isDragging();
  }

  cancelGizmoDrag(): boolean {
    this.dragLockedIndex = null;
    this.dragLockedWpId = null;
    return this.gizmo.cancelDrag();
  }

  setFovVisible(visible: boolean): void {
    this.userFovVisible = visible;
    this.fovRenderer.setVisible(visible && !this.fpvActive);
  }

  renderFrustum(frustum: CameraFrustum | null): void {
    this.fovRenderer.render(frustum);
  }

  setSceneMode(mode: SceneViewMode): void {
    this.viewer.camera.cancelFlight();
    this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    if (this.viewer.scene.mode === Cesium.SceneMode.MORPHING) {
      this.viewer.scene.completeMorph();
    }

    const frame = this.getActiveFramingTarget();

    if (mode === '2d') {
      if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE2D) {
        this.viewer.scene.morphTo2D(0);
      }
      this.emitViewMode('2d');
      this.viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          frame.lng,
          frame.lat,
          Math.max(360, frame.radiusM * 3.2),
        ),
        orientation: {
          heading: 0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0,
        },
      });
    } else if (mode === '3d') {
      if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
        this.viewer.scene.morphTo3D(0);
      }
      this.emitViewMode('3d');
      if (this.lastRenderedWaypoints.length > 0) {
        this.flyToMission(this.lastRenderedWaypoints, this.lastHeightMode);
      } else {
        this.flyToCampus(0.55);
      }
    } else {
      if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
        this.viewer.scene.morphTo3D(0);
      }
      this.emitViewMode('top');
      const center = Cesium.Cartesian3.fromDegrees(
        frame.lng,
        frame.lat,
        Math.max(320, frame.radiusM * 3.0),
      );
      this.viewer.camera.flyTo({
        destination: center,
        orientation: {
          heading: 0,
          pitch: Cesium.Math.toRadians(-89.5),
          roll: 0,
        },
        duration: 0.5,
      });
    }
    this.requestRender();
  }

  resetNorth(): void {
    const camPos = this.viewer.camera.positionWC.clone();
    this.viewer.camera.flyTo({
      destination: camPos,
      orientation: {
        heading: 0,
        pitch: this.viewer.camera.pitch,
        roll: 0,
      },
      duration: 0.45,
    });
    this.requestRender();
  }

  flyToCampus(duration = 0.8): void {
    this.viewer.camera.cancelFlight();
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      this.viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          DEMO_CAMPUS_CENTER.lng,
          DEMO_CAMPUS_CENTER.lat,
          380,
        ),
        orientation: {
          heading: 0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0,
        },
      });
      this.requestRender();
      return;
    }
    this.emitViewMode('3d');
    const target = Cesium.Cartesian3.fromDegrees(
      DEMO_CAMPUS_CENTER.lng,
      DEMO_CAMPUS_CENTER.lat,
      24,
    );
    const offset = new Cesium.HeadingPitchRange(
      Cesium.Math.toRadians(28),
      Cesium.Math.toRadians(-34),
      265,
    );
    if (duration <= 0) {
      this.viewer.camera.lookAt(target, offset);
      this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      this.requestRender();
      return;
    }
    this.viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 65), {
      offset,
      duration,
    });
    this.requestRender();
  }

  flyToPoint(pos: GeoPoint3D, rangeM = 110): void {
    this.viewer.camera.cancelFlight();
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      this.viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          pos.lng,
          pos.lat,
          Math.max(180, rangeM * 2.2),
        ),
        orientation: {
          heading: 0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0,
        },
      });
      this.requestRender();
      return;
    }
    this.emitViewMode('3d');
    const target = Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, pos.alt);
    this.viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 18), {
      offset: new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(22),
        Cesium.Math.toRadians(-32),
        rangeM,
      ),
      duration: 0.7,
    });
    this.requestRender();
  }

  flyToMission(waypoints: Waypoint[], heightMode: HeightMode = 'relativeToStartPoint'): void {
    if (this.fpvActive) return;
    if (waypoints.length === 0) {
      this.flyToCampus(0.7);
      return;
    }
    this.viewer.camera.cancelFlight();
    const pts =
      waypoints === this.lastRenderedWaypoints &&
      heightMode === this.lastHeightMode &&
      this.wpVisualPositions.length === waypoints.length
        ? this.wpVisualPositions
        : waypoints.map((wp) =>
            Cesium.Cartesian3.fromDegrees(
              wp.lng,
              wp.lat,
              getWaypointVisualAlt(wp, heightMode),
            ),
          );
    const sphere = Cesium.BoundingSphere.fromPoints(pts);
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      const carto = Cesium.Cartographic.fromCartesian(sphere.center);
      if (carto) {
        this.viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(
            Cesium.Math.toDegrees(carto.longitude),
            Cesium.Math.toDegrees(carto.latitude),
            Math.max(360, sphere.radius * 3.2),
          ),
          orientation: {
            heading: 0,
            pitch: -Cesium.Math.PI_OVER_TWO,
            roll: 0,
          },
        });
      }
      this.requestRender();
      return;
    }
    this.emitViewMode('3d');
    this.viewer.camera.flyToBoundingSphere(sphere, {
      offset: new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(24),
        Cesium.Math.toRadians(-36),
        Math.max(160, sphere.radius * 2.4),
      ),
      duration: 0.8,
    });
    this.requestRender();
  }

  private applyFpvCameraPose(
    pos: GeoPoint3D,
    headingDeg: number,
    gimbalPitchDeg: number,
    vfovDeg = 48,
  ): void {
    const headingRad = Cesium.Math.toRadians(headingDeg);
    const pitchRad = Cesium.Math.toRadians(Math.max(-89, Math.min(30, gimbalPitchDeg)));
    if (this.viewer.camera.frustum instanceof Cesium.PerspectiveFrustum) {
      this.viewer.camera.frustum.fov = Cesium.Math.toRadians(
        Math.max(20, Math.min(110, vfovDeg)),
      );
    }
    this.viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, pos.alt),
      orientation: {
        heading: headingRad,
        pitch: pitchRad,
        roll: 0,
      },
    });
    this.requestRender();
  }

  /**
   * Enters First-Person Camera Simulator (FPV / Virtual Drone View) at an explicit 3D pose.
   */
  enterFpvPose(
    pos: GeoPoint3D,
    headingDeg: number,
    gimbalPitchDeg: number,
    vfovDeg = 48,
  ): void {
    this.viewer.camera.cancelFlight();
    this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    if (this.viewer.scene.mode === Cesium.SceneMode.MORPHING) {
      this.viewer.scene.completeMorph();
    }

    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
      const preMorphCarto = this.viewer.camera.positionCartographic
        ? this.viewer.camera.positionCartographic.clone()
        : null;
      this.viewer.scene.morphTo3D(0);
      if (!this.fpvSavedCamera) {
        const frame = this.getActiveFramingTarget();
        const lng =
          preMorphCarto && Number.isFinite(preMorphCarto.longitude)
            ? Cesium.Math.toDegrees(preMorphCarto.longitude)
            : frame.lng;
        const lat =
          preMorphCarto && Number.isFinite(preMorphCarto.latitude)
            ? Cesium.Math.toDegrees(preMorphCarto.latitude)
            : frame.lat;
        this.fpvSavedCamera = {
          destination: Cesium.Cartesian3.fromDegrees(
            lng,
            lat,
            Math.max(260, frame.radiusM * 2.6),
          ),
          heading: 0,
          pitch: Cesium.Math.toRadians(-42),
          roll: 0,
          fov: Math.PI / 3,
        };
      }
    } else if (!this.fpvSavedCamera) {
      const frustum = this.viewer.camera.frustum;
      this.fpvSavedCamera = {
        destination: this.viewer.camera.positionWC.clone(),
        heading: this.viewer.camera.heading,
        pitch: this.viewer.camera.pitch,
        roll: this.viewer.camera.roll,
        fov:
          frustum instanceof Cesium.PerspectiveFrustum
            ? (frustum.fov ?? Math.PI / 3)
            : Math.PI / 3,
      };
    }

    this.fpvActive = true;
    this.emitViewMode('3d');
    this.gizmo.setVisible(false);
    this.fovRenderer.setVisible(false);
    this.simBillboards.show = false;

    this.applyFpvCameraPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
  }

  updateFpvPose(
    pos: GeoPoint3D,
    headingDeg: number,
    gimbalPitchDeg: number,
    vfovDeg = 48,
  ): void {
    if (!this.fpvActive || this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
      this.enterFpvPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
      return;
    }
    this.applyFpvCameraPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
  }

  enterFpvView(
    wp: Waypoint,
    vfovDeg = 48,
    heightMode: HeightMode = 'relativeToStartPoint',
  ): void {
    const visualAlt = getWaypointVisualAlt(wp, heightMode);
    this.enterFpvPose(
      { lng: wp.lng, lat: wp.lat, alt: visualAlt },
      wp.headingDeg ?? 0,
      wp.gimbalPitchDeg ?? -20,
      vfovDeg,
    );
  }

  exitFpvView(): void {
    this.fpvActive = false;
    this.gizmo.setVisible(this.userGizmoVisible);
    this.fovRenderer.setVisible(this.userFovVisible);
    this.simBillboards.show = true;
    if (this.droneBillboard) {
      this.droneBillboard.show = this.droneSimActive;
    }

    if (!this.fpvSavedCamera) {
      this.requestRender();
      return;
    }
    const saved = this.fpvSavedCamera;
    this.fpvSavedCamera = null;
    this.viewer.camera.cancelFlight();
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
      this.viewer.scene.morphTo3D(0);
    }
    this.emitViewMode('3d');
    if (this.viewer.camera.frustum instanceof Cesium.PerspectiveFrustum) {
      this.viewer.camera.frustum.fov = saved.fov;
    }
    this.viewer.camera.flyTo({
      destination: saved.destination,
      orientation: {
        heading: saved.heading,
        pitch: saved.pitch,
        roll: saved.roll,
      },
      duration: 0.55,
    });
    this.requestRender();
  }

  private getWaypointGroundPosition(idx: number): Cesium.Cartesian3 {
    let cached = this.wpGroundPositions[idx];
    if (!cached) {
      const wp = this.lastRenderedWaypoints[idx]!;
      cached = Cesium.Cartesian3.fromDegrees(
        wp.lng,
        wp.lat,
        Math.max(0.5, wp.groundAlt ?? 0.5),
      );
      this.wpGroundPositions[idx] = cached;
    }
    return cached;
  }

  private applySelectedOverlay(nextIndex: number | null): void {
    const waypoints = this.lastRenderedWaypoints;
    const mats = this.currentTheme === 'light' ? this.matsLight : this.matsDark;

    if (
      this.activeOverlayIndex !== null &&
      this.activeOverlayIndex >= 0 &&
      this.activeOverlayIndex < this.wpMarkerRefs.length
    ) {
      const prevBase = this.wpMarkerRefs[this.activeOverlayIndex];
      if (prevBase) {
        prevBase.show = true;
      }
    }

    if (nextIndex !== null && nextIndex >= 0 && nextIndex < waypoints.length) {
      const nextBase = this.wpMarkerRefs[nextIndex];
      if (nextBase) {
        nextBase.show = false;
      }
      const posCar = this.wpVisualPositions[nextIndex]!;
      const groundCar = this.getWaypointGroundPosition(nextIndex);
      const hasError = this.lastErrorSet.has(nextIndex);
      const image = createWaypointBadgeDataUrl(
        nextIndex,
        true,
        hasError,
        this.currentTheme,
      );

      this.selectedOverlayBillboard.position = posCar;
      if (this.selectedOverlayBillboard.image !== image) {
        this.selectedOverlayBillboard.image = image;
      }
      this.selectedOverlayBillboard.id = this.getWaypointPickId(nextIndex);
      this.selectedOverlayBillboard.show = true;

      this.selectedDropPolyline.positions = [groundCar, posCar];
      this.selectedDropPolyline.material = mats.selectedDropMat;
      this.selectedDropPolyline.show = true;
      this.activeOverlayIndex = nextIndex;
    } else {
      this.selectedOverlayBillboard.show = false;
      this.selectedDropPolyline.show = false;
      this.activeOverlayIndex = null;
    }
  }

  /**
   * Incrementally updates ONLY the selected waypoint highlight & ENU gizmo anchor in O(1)!
   */
  updateSelectedWaypointVisual(nextIndex: number | null): void {
    this.selectedWaypointIndex = nextIndex;
    this.applySelectedOverlay(nextIndex);

    const waypoints = this.lastRenderedWaypoints;
    const selectedWp =
      nextIndex !== null && nextIndex >= 0 && nextIndex < waypoints.length
        ? waypoints[nextIndex]!
        : null;
    this.gizmo.setAnchor(
      selectedWp
        ? {
            lng: selectedWp.lng,
            lat: selectedWp.lat,
            alt: getWaypointVisualAlt(selectedWp, this.lastHeightMode),
          }
        : null,
    );
    this.requestRender();
  }

  renderMission(
    mission: Mission,
    compiled: CompiledWayline | null,
    selectedIndex: number | null,
    errorWaypointIndices: Set<number>,
  ): void {
    this.lastRenderedMission = mission;
    this.lastRenderedCompiled = compiled;
    this.selectedWaypointIndex = selectedIndex;
    this.lastErrorSet = new Set(errorWaypointIndices);
    const heightMode = mission.config.heightMode;
    this.lastHeightMode = heightMode;

    this.gizmo.setAllowedAxes(getAllowedGizmoAxesForMission(mission.type));

    // 1. Update 1-3 Mission Guide Entities ONLY when guide geometry or theme actually changes!
    const nextGuideSig = computeGuideSignature(mission, this.currentTheme);
    if (nextGuideSig !== this.lastGuideSignature) {
      this.lastGuideSignature = nextGuideSig;
      this.missionDataSource.entities.removeAll();
      this.missionDataSource.entities.suspendEvents();
      try {
        this.renderMissionGuides(mission);
      } finally {
        this.missionDataSource.entities.resumeEvents();
      }
    }

    // 2. Update Takeoff point marker in-place
    const takeoff = mission.config.takeoffPoint;
    if (takeoff) {
      this.takeoffPointPrim.position = Cesium.Cartesian3.fromDegrees(
        takeoff.lng,
        takeoff.lat,
        Math.max(1.2, takeoff.alt),
      );
      this.takeoffPointPrim.show = true;
    } else {
      this.takeoffPointPrim.show = false;
    }

    const waypoints = compiled?.waypoints ?? mission.waypoints;
    this.lastRenderedWaypoints = waypoints;
    const count = waypoints.length;

    if (count === 0) {
      this.wpMarkerRefs.length = 0;
      this.wpVisualPositions.length = 0;
      this.wpGroundPositions.length = 0;
      this.activeOverlayIndex = null;
      this.selectedOverlayBillboard.show = false;
      this.selectedDropPolyline.show = false;
      this.hideUnusedMissionPrimitives(0, 0, 0);
      this.gizmo.setAnchor(null);
      this.requestRender();
      return;
    }

    const isLight = this.currentTheme === 'light';
    const mats = isLight ? this.matsLight : this.matsDark;

    // Precompute Cartesian3 visual positions once; ground drop-line positions are computed lazily on demand!
    this.wpVisualPositions.length = count;
    this.wpGroundPositions.length = 0;
    this.wpGroundPositions.length = count;
    this.wpMarkerRefs.length = count;

    for (let i = 0; i < count; i += 1) {
      const wp = waypoints[i]!;
      const visualAlt = getWaypointVisualAlt(wp, heightMode);
      this.wpVisualPositions[i] = Cesium.Cartesian3.fromDegrees(wp.lng, wp.lat, visualAlt);
    }

    let usedPolylines = 0;
    let usedPoints = 0;
    let usedBillboards = 0;

    // 3. Render 3D Wayline path via contiguous pass polylines + 2-pt inter-pass transitions (zero 2x spine VBO encoding!)
    if (count >= 2) {
      const { passPolylines, transitionSegments } = partitionWaylinePolylines(
        this.wpVisualPositions,
        waypoints,
      );

      for (let t = 0; t < transitionSegments.length; t += 1) {
        this.acquirePolyline(
          usedPolylines++,
          transitionSegments[t]!,
          isLight ? 2.5 : 2.2,
          mats.spineMat,
        );
      }

      const passMatCount = mats.passMats.length;
      for (let p = 0; p < passPolylines.length; p += 1) {
        const run = passPolylines[p]!;
        const passMat =
          mats.passMats[((run.passIndex % passMatCount) + passMatCount) % passMatCount]!;
        this.acquirePolyline(
          usedPolylines++,
          run.positions,
          isLight ? 3.2 : 3.4,
          passMat,
        );
      }
    }

    // 4. Render Waypoint markers & reference drop-lines via pooled BillboardCollection / PointPrimitiveCollection
    const dense = count > 80;
    const veryDense = count > 350;
    const step = veryDense ? 15 : 5;
    const baseBadgeSize = dense ? 20 : 25;
    const isManualWaypointMission = mission.type === 'waypoint';

    for (let idx = 0; idx < count; idx += 1) {
      const hasError = errorWaypointIndices.has(idx);
      const posCar = this.wpVisualPositions[idx]!;
      const pickId = this.getWaypointPickId(idx);
      const isBaseBillboard =
        !dense ||
        hasError ||
        idx === 0 ||
        idx === count - 1 ||
        idx % step === 0;

      if (isBaseBillboard) {
        const image = createWaypointBadgeDataUrl(idx, false, hasError, this.currentTheme);
        const bb = this.acquireBillboard(
          usedBillboards++,
          posCar,
          image,
          baseBadgeSize,
          pickId,
          idx !== selectedIndex,
        );
        this.wpMarkerRefs[idx] = bb;
      } else if (!veryDense || idx % 2 === 0) {
        const pt = this.acquirePoint(
          usedPoints++,
          posCar,
          mats.spineColor,
          mats.outlineColor,
          pickId,
          idx !== selectedIndex,
        );
        this.wpMarkerRefs[idx] = pt;
      } else {
        this.wpMarkerRefs[idx] = null;
      }

      const showBaseDropLine =
        idx === 0 ||
        idx === count - 1 ||
        (isManualWaypointMission && !dense);

      if (showBaseDropLine) {
        this.acquirePolyline(
          usedPolylines++,
          [this.getWaypointGroundPosition(idx), posCar],
          1,
          mats.dropMat,
        );
      }
    }

    this.hideUnusedMissionPrimitives(usedPolylines, usedPoints, usedBillboards);

    // 5. Apply O(1) selected overlay + ENU 3D Gizmo anchor
    this.activeOverlayIndex = null;
    this.applySelectedOverlay(selectedIndex);

    const selectedWp =
      selectedIndex !== null && selectedIndex >= 0 && selectedIndex < count
        ? waypoints[selectedIndex]!
        : null;
    this.gizmo.setAnchor(
      selectedWp
        ? {
            lng: selectedWp.lng,
            lat: selectedWp.lat,
            alt: getWaypointVisualAlt(selectedWp, heightMode),
          }
        : null,
    );

    this.requestRender();
  }

  private renderMissionGuides(mission: Mission): void {
    const isLight = this.currentTheme === 'light';
    const cyan = Cesium.Color.fromCssColorString(isLight ? '#0369a1' : '#38bdf8');
    const emerald = Cesium.Color.fromCssColorString(isLight ? '#047857' : '#10b981');
    const amber = Cesium.Color.fromCssColorString(isLight ? '#c2410c' : '#f59e0b');

    if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
      const poly = mission.areaParams.polygon;
      if (poly.length >= 3) {
        const ring = poly.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 1.5));
        this.missionDataSource.entities.add({
          id: 'guide-area-poly',
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(ring),
            height: 1.5,
            material: cyan.withAlpha(isLight ? 0.14 : 0.11),
            outline: true,
            outlineColor: cyan,
            outlineWidth: 2,
          },
        });
      }
    }

    if (mission.type === 'mappingStrip' && mission.stripParams) {
      const line = mission.stripParams.polyline;
      if (line.length >= 2) {
        this.missionDataSource.entities.add({
          id: 'guide-strip-centerline',
          polyline: {
            positions: line.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 2.5)),
            width: 3,
            material: new Cesium.PolylineDashMaterialProperty({
              color: amber,
              dashLength: 12,
            }),
          },
        });
      }
    }

    if (mission.type === 'facade' && mission.facadeParams) {
      const base = mission.facadeParams.baseline;
      if (base.length >= 2) {
        this.missionDataSource.entities.add({
          id: 'guide-facade-wall',
          wall: {
            positions: base.map((p) =>
              Cesium.Cartesian3.fromDegrees(p.lng, p.lat, mission.facadeParams!.topHeightM),
            ),
            minimumHeights: base.map(() => mission.facadeParams!.bottomHeightM),
            material: amber.withAlpha(0.22),
            outline: true,
            outlineColor: amber,
          },
        });
      }
    }

    if (
      (mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') &&
      mission.solidParams
    ) {
      const sp = mission.solidParams;
      if (sp.shape === 'cylinder') {
        this.missionDataSource.entities.add({
          id: 'guide-orbit-cyl',
          position: Cesium.Cartesian3.fromDegrees(
            sp.center.lng,
            sp.center.lat,
            (sp.bottomHeightM + sp.topHeightM) / 2,
          ),
          cylinder: {
            length: Math.max(4, sp.topHeightM - sp.bottomHeightM),
            topRadius: sp.radiusM,
            bottomRadius: sp.radiusM,
            material: emerald.withAlpha(0.12),
            outline: true,
            outlineColor: emerald.withAlpha(0.8),
          },
        });
      } else if (sp.footprint && sp.footprint.length >= 3) {
        this.missionDataSource.entities.add({
          id: 'guide-orbit-prism',
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              sp.footprint.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 0)),
            ),
            height: sp.bottomHeightM,
            extrudedHeight: sp.topHeightM,
            material: emerald.withAlpha(0.14),
            outline: true,
            outlineColor: emerald,
          },
        });
      }
    }

    if (mission.type === 'surfaceInspect' && mission.surfaceInspectParams) {
      for (const vol of mission.surfaceInspectParams.volumes) {
        if (vol.footprint.length < 3) continue;
        this.missionDataSource.entities.add({
          id: `guide-inspect-${vol.id}`,
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              vol.footprint.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 0)),
            ),
            height: vol.baseHeightM,
            extrudedHeight: vol.topHeightM,
            material: amber.withAlpha(0.14),
            outline: true,
            outlineColor: amber,
          },
        });
      }
    }

    if (mission.type === 'targetDetection' && mission.patrolParams) {
      const pp = mission.patrolParams;
      if (pp.mode === 'route' && pp.route.length >= 2) {
        this.missionDataSource.entities.add({
          id: 'guide-patrol-route',
          polyline: {
            positions: pp.route.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 2.5)),
            width: 2.5,
            material: new Cesium.PolylineDashMaterialProperty({ color: emerald, dashLength: 10 }),
          },
        });
      } else if (pp.mode === 'area' && pp.polygon.length >= 3) {
        this.missionDataSource.entities.add({
          id: 'guide-patrol-area',
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              pp.polygon.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 1.5)),
            ),
            height: 1.5,
            material: emerald.withAlpha(0.14),
            outline: true,
            outlineColor: emerald,
          },
        });
      }
    }
  }

  private clearRubberBand(): void {
    if (this.rubberBandEntity) {
      this.draftDataSource.entities.remove(this.rubberBandEntity);
      this.rubberBandEntity = null;
      this.requestRender();
    }
  }

  private updateRubberBand(cursor: GeoPoint3D | null): void {
    if (
      !cursor ||
      this.currentDraftVertices.length === 0 ||
      (this.interactionTool !== 'drawPolygon' &&
        this.interactionTool !== 'drawPolyline' &&
        this.interactionTool !== 'drawNfz')
    ) {
      this.clearRubberBand();
      return;
    }

    const last = this.currentDraftVertices[this.currentDraftVertices.length - 1]!;
    const first = this.currentDraftVertices[0]!;
    const positions = [
      Cesium.Cartesian3.fromDegrees(last.lng, last.lat, 3.2),
      Cesium.Cartesian3.fromDegrees(cursor.lng, cursor.lat, 3.2),
    ];
    if (this.currentDraftClosed && this.currentDraftVertices.length >= 2) {
      positions.push(Cesium.Cartesian3.fromDegrees(first.lng, first.lat, 3.2));
    }

    if (!this.rubberBandEntity) {
      this.rubberBandEntity = this.draftDataSource.entities.add({
        id: 'draft-rubber-band',
        polyline: {
          positions,
          width: 2.5,
          material: new Cesium.PolylineDashMaterialProperty({
            color: Cesium.Color.fromCssColorString('#f59e0b').withAlpha(0.9),
            dashLength: 10,
          }),
        },
      });
    } else if (this.rubberBandEntity.polyline) {
      this.rubberBandEntity.polyline.positions = new Cesium.ConstantProperty(positions);
    }
    this.requestRender();
  }

  renderDraftVertices(vertices: GeoPoint2D[], closed: boolean): void {
    this.currentDraftVertices = vertices.map((v) => ({ ...v }));
    this.currentDraftClosed = closed;
    this.rubberBandEntity = null;
    this.draftDataSource.entities.removeAll();
    if (vertices.length === 0) {
      this.requestRender();
      return;
    }

    const pts = vertices.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 3));
    const accent = Cesium.Color.fromCssColorString('#f59e0b');

    vertices.forEach((p, idx) => {
      this.draftDataSource.entities.add({
        id: `draft-pt-${idx}`,
        position: Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 3),
        point: {
          pixelSize: 10,
          color: accent,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    });

    if (pts.length >= 2) {
      this.draftDataSource.entities.add({
        id: 'draft-line',
        polyline: {
          positions: closed ? [...pts, pts[0]!] : pts,
          width: 3,
          material: accent,
        },
      });
    }

    if (closed && pts.length >= 3) {
      this.draftDataSource.entities.add({
        id: 'draft-poly',
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(pts),
          height: 2,
          material: accent.withAlpha(0.22),
          outline: true,
          outlineColor: accent,
        },
      });
    }
    this.requestRender();
  }

  renderNoFlyZones(nfzs: NoFlyZone[]): void {
    this.nfzDataSource.entities.removeAll();
    const danger = Cesium.Color.fromCssColorString('#dc2626');
    for (const z of nfzs) {
      if (z.polygon.length < 3) continue;
      const ring = z.polygon.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 0));
      this.nfzDataSource.entities.add({
        id: `nfz:${z.id}`,
        name: z.name,
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(ring),
          height: z.minAltM ?? 0,
          extrudedHeight: z.maxAltM ?? 140,
          material: danger.withAlpha(0.28),
          outline: true,
          outlineColor: danger.withAlpha(0.95),
          outlineWidth: 2,
        },
      });

      const avgLng = z.polygon.reduce((s, p) => s + p.lng, 0) / z.polygon.length;
      const avgLat = z.polygon.reduce((s, p) => s + p.lat, 0) / z.polygon.length;
      this.nfzDataSource.entities.add({
        id: `nfz-label:${z.id}`,
        position: Cesium.Cartesian3.fromDegrees(avgLng, avgLat, (z.maxAltM ?? 140) + 4),
        label: {
          text: `NFZ · ${z.name}`,
          font: '700 11px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.fromCssColorString('#991b1b'),
          outlineWidth: 4,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
    this.requestRender();
  }

  updateSimulatedDrone(pos: GeoPoint3D | null, headingDeg = 0): void {
    if (!pos) {
      this.droneSimActive = false;
      if (this.droneBillboard && this.droneBillboard.show) {
        this.droneBillboard.show = false;
        this.requestRender();
      }
      return;
    }
    this.droneSimActive = true;
    const car = Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, pos.alt);
    if (!this.droneBillboard) {
      this.droneBillboard = this.simBillboards.add({
        show: !this.fpvActive,
        position: car,
        image: createDroneSvgDataUrl(this.currentTheme === 'light' ? '#0284c7' : '#38bdf8'),
        width: 44,
        height: 44,
        rotation: Cesium.Math.toRadians(-headingDeg),
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id: { id: 'simulated-drone' },
      });
    } else {
      this.droneBillboard.position = car;
      this.droneBillboard.rotation = Cesium.Math.toRadians(-headingDeg);
      this.droneBillboard.show = !this.fpvActive;
    }
    this.requestRender();
  }

  async load3DTileset(url: string, name?: string): Promise<LoadedAssetItem> {
    const tileset = await Cesium.Cesium3DTileset.fromUrl(url);
    this.viewer.scene.primitives.add(tileset);
    tileset.tileLoad.addEventListener(() => {
      this.requestRender();
    });
    const id = `tiles_${Date.now().toString(36)}`;
    this.tilesets.set(id, tileset);
    void this.viewer.zoomTo(tileset);
    this.requestRender();
    return {
      id,
      name: name?.trim() || url.split('/').slice(-2).join('/') || '3D Tileset',
      kind: '3dtiles',
      url,
      visible: true,
    };
  }

  loadLocalGltfFile(file: File, center: GeoPoint3D = DEMO_CAMPUS_CENTER): LoadedAssetItem {
    const objectUrl = URL.createObjectURL(file);
    const id = `gltf_${Date.now().toString(36)}`;
    this.gltfObjectUrls.set(id, objectUrl);
    this.gltfCenters.set(id, { ...center });

    const position = Cesium.Cartesian3.fromDegrees(center.lng, center.lat, center.alt);
    const orientation = Cesium.Transforms.headingPitchRollQuaternion(
      position,
      new Cesium.HeadingPitchRoll(0, 0, 0),
    );
    this.gltfDataSource.entities.add({
      id,
      name: file.name,
      position,
      orientation,
      model: {
        uri: objectUrl,
        minimumPixelSize: 64,
        maximumScale: 2000,
      },
    });
    this.flyToPoint({ lng: center.lng, lat: center.lat, alt: center.alt + 20 }, 160);
    this.requestRender();
    return {
      id,
      name: file.name,
      kind: 'gltf',
      url: objectUrl,
      visible: true,
    };
  }

  flyToAsset(asset: LoadedAssetItem): void {
    if (asset.kind === '3dtiles') {
      const ts = this.tilesets.get(asset.id);
      if (ts) {
        if (this.viewer.scene.mode === Cesium.SceneMode.SCENE3D) {
          this.emitViewMode('3d');
        }
        void this.viewer.flyTo(ts, { duration: 0.75 });
        this.requestRender();
      }
      return;
    }
    const center = this.gltfCenters.get(asset.id) ?? DEMO_CAMPUS_CENTER;
    this.flyToPoint({ lng: center.lng, lat: center.lat, alt: center.alt + 20 }, 160);
  }

  setAssetVisible(asset: LoadedAssetItem, visible: boolean): void {
    if (asset.kind === '3dtiles') {
      const ts = this.tilesets.get(asset.id);
      if (ts) {
        ts.show = visible;
        this.requestRender();
      }
      return;
    }
    const ent = this.gltfDataSource.entities.getById(asset.id);
    if (ent) {
      ent.show = visible;
      this.requestRender();
    }
  }

  removeAsset(asset: LoadedAssetItem): void {
    if (asset.kind === '3dtiles') {
      const ts = this.tilesets.get(asset.id);
      if (ts) {
        this.viewer.scene.primitives.remove(ts);
        this.tilesets.delete(asset.id);
      }
    } else {
      this.gltfDataSource.entities.removeById(asset.id);
      this.gltfCenters.delete(asset.id);
      const url = this.gltfObjectUrls.get(asset.id);
      if (url) {
        URL.revokeObjectURL(url);
        this.gltfObjectUrls.delete(asset.id);
      }
    }
    this.requestRender();
  }

  /**
   * Returns true ONLY when `pickedObj` is genuine 3D building / tileset / glTF geometry —
   * never 2D/3D translucent overlays (`fov-*`, `nfz:*`, `guide-*`, `wayline-*`, `draft-*`, `enu-*`)
   * or flat 0m ground plaza decals.
   */
  private isPickable3DSurfaceObject(pickedObj: unknown): boolean {
    if (!pickedObj || typeof pickedObj !== 'object') return false;
    if (pickedObj instanceof Cesium.Cesium3DTileFeature) return true;
    const primitive = (pickedObj as { primitive?: unknown }).primitive;
    if (primitive instanceof Cesium.Cesium3DTileset) return true;

    const entity = (pickedObj as { id?: unknown }).id;
    if (entity instanceof Cesium.Entity) {
      if (this.gltfDataSource.entities.contains(entity)) return true;
      if (this.campusDataSource.entities.contains(entity)) {
        return (
          entity.id !== 'campus-plaza' &&
          entity.id !== 'campus-courtyard' &&
          entity.id !== 'campus-takeoff-pad'
        );
      }
    }
    return false;
  }

  private pickGeoPosition(
    windowPosition: Cesium.Cartesian2,
    allow3DSurfaceDepthPick = true,
  ): GeoPoint3D | null {
    const scene = this.viewer.scene;
    let cartesian: Cesium.Cartesian3 | undefined;

    // ONLY sample depth-buffer 3D surface height in SCENE3D when placing/drawing (avoids gl.readPixels stalls on select hover!)
    if (
      allow3DSurfaceDepthPick &&
      scene.mode === Cesium.SceneMode.SCENE3D &&
      scene.pickPositionSupported
    ) {
      const pickedObj = scene.pick(windowPosition);
      if (this.isPickable3DSurfaceObject(pickedObj)) {
        const picked3d = scene.pickPosition(windowPosition);
        if (picked3d && Cesium.defined(picked3d)) {
          cartesian = picked3d;
        }
      }
    }

    if (!cartesian) {
      cartesian = this.viewer.camera.pickEllipsoid(windowPosition, scene.globe.ellipsoid);
    }
    if (!cartesian) return null;

    const carto = Cesium.Cartographic.fromCartesian(cartesian);
    if (
      !carto ||
      !Number.isFinite(carto.longitude) ||
      !Number.isFinite(carto.latitude) ||
      !Number.isFinite(carto.height)
    ) {
      return null;
    }
    const groundHeight = scene.mode === Cesium.SceneMode.SCENE3D ? carto.height : 0;
    return {
      lng: Number(Cesium.Math.toDegrees(carto.longitude).toFixed(7)),
      lat: Number(Cesium.Math.toDegrees(carto.latitude).toFixed(7)),
      alt: Math.max(0, Number(groundHeight.toFixed(2))),
    };
  }

  private isDrawingTool(): boolean {
    return (
      this.interactionTool === 'drawPolygon' ||
      this.interactionTool === 'drawPolyline' ||
      this.interactionTool === 'drawNfz'
    );
  }

  private bindInteractionHandlers(): void {
    const handler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas);
    this.handlerSetup(handler);
    this.clickHandler = handler;
  }

  private handlerSetup(handler: Cesium.ScreenSpaceEventHandler): void {
    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (this.gizmo.isDragging()) return;

      const picked = this.viewer.scene.pick(movement.position);
      const pickedId =
        picked && typeof picked === 'object' && 'id' in picked
          ? ((picked as { id?: { id?: string } }).id?.id ?? '')
          : '';

      if (pickedId.startsWith('enu-handle:') || pickedId.startsWith('enu-shaft:')) {
        return;
      }

      if (this.interactionTool === 'select' && pickedId.startsWith('waypoint:')) {
        const idx = Number.parseInt(pickedId.split(':')[1] ?? '', 10);
        if (Number.isFinite(idx)) {
          this.callbacks.onSelectWaypoint(idx);
          return;
        }
      }

      if (this.interactionTool !== 'select') {
        if (this.isDrawingTool()) {
          const now = performance.now();
          if (
            this.lastDrawClickPos &&
            now - this.lastDrawClickTime < 350 &&
            Cesium.Cartesian2.distance(this.lastDrawClickPos, movement.position) < 6
          ) {
            return;
          }
          this.lastDrawClickTime = now;
          this.lastDrawClickPos = movement.position.clone();
        }
        const geo = this.pickGeoPosition(movement.position, true);
        if (geo) {
          this.callbacks.onMapClick(geo);
        }
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    // Double-click completes active polygon/polyline/NFZ drawing cleanly
    handler.setInputAction(() => {
      if (this.gizmo.isDragging()) return;
      if (this.isDrawingTool()) {
        this.clearRubberBand();
        this.callbacks.onFinishDraw();
      }
    }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    let lastMoveTime = 0;
    handler.setInputAction((movement: { endPosition: Cesium.Cartesian2 }) => {
      const now = performance.now();
      const drawing = this.isDrawingTool();
      const throttleMs = drawing ? 24 : 60;
      if (now - lastMoveTime < throttleMs) return;
      lastMoveTime = now;
      // In 'select' mode, use pure analytic pickEllipsoid (zero gl.readPixels GPU stalls!)
      const geo = this.pickGeoPosition(movement.endPosition, this.interactionTool !== 'select');
      this.callbacks.onCursorMove(geo);
      if (drawing) {
        this.updateRubberBand(geo);
      }
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  }

  destroy(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.removeCameraSyncListener) {
      this.removeCameraSyncListener();
      this.removeCameraSyncListener = null;
    }
    if (this.removeMorphSyncListener) {
      this.removeMorphSyncListener();
      this.removeMorphSyncListener = null;
    }
    if (this.clickHandler) {
      this.clickHandler.destroy();
      this.clickHandler = null;
    }
    this.gizmo.destroy();
    this.fovRenderer.destroy();
    for (const url of this.gltfObjectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.gltfObjectUrls.clear();
    this.gltfCenters.clear();
    if (!this.viewer.isDestroyed()) {
      this.viewer.destroy();
    }
  }
}
