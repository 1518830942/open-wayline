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
  | 'pickCenter'
  | 'pickTakeoff'
  | 'pickPoi'
  | 'sampleSurfacePoint';

export type GuideVertexTarget =
  | 'area'
  | 'strip'
  | 'facade'
  | 'prism'
  | 'surface'
  | 'patrolPoly'
  | 'patrolRoute'
  | 'nfz';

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
  onVertexDrag?: (
    target: GuideVertexTarget,
    index: number,
    pos: GeoPoint2D,
    final: boolean,
    targetId?: string,
  ) => void;
  onVertexInsert?: (
    target: GuideVertexTarget,
    afterIndex: number,
    pos: GeoPoint2D,
    targetId?: string,
  ) => void;
  onVertexDelete?: (target: GuideVertexTarget, index: number, targetId?: string) => void;
  onSurfaceSample?: (
    point: GeoPoint3D,
    normalEnu: { east: number; north: number; up: number },
  ) => void;
  onTileLoadError?: (provider: string) => void;
}

interface SavedCameraPose {
  destination: Cesium.Cartesian3;
  heading: number;
  pitch: number;
  roll: number;
  fov: number;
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

export class WaylineSceneController {
  readonly viewer: Cesium.Viewer;

  private readonly callbacks: SceneCallbacks;
  private readonly campusDataSource: Cesium.CustomDataSource;
  private readonly missionDataSource: Cesium.CustomDataSource;
  private readonly draftDataSource: Cesium.CustomDataSource;
  private readonly nfzDataSource: Cesium.CustomDataSource;
  private readonly simDataSource: Cesium.CustomDataSource;
  private readonly gltfDataSource: Cesium.CustomDataSource;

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

  private currentViewMode: SceneViewMode = '3d';
  private interactionTool: MapInteractionTool = 'select';
  private selectedWaypointIndex: number | null = null;
  private dragLockedIndex: number | null = null;
  private dragLockedWpId: string | null = null;
  private fpvSavedCamera: SavedCameraPose | null = null;
  private fpvActive = false;
  private userGizmoVisible = true;
  private userFovVisible = true;
  private droneEntity: Cesium.Entity | null = null;

  // Draft drawing rubber-band & double-click dedupe state
  private currentDraftVertices: GeoPoint2D[] = [];
  private currentDraftClosed = false;
  private rubberBandEntity: Cesium.Entity | null = null;
  private lastDrawClickTime = 0;
  private lastDrawClickPos: Cesium.Cartesian2 | null = null;
  private lastTileErrorNotifyMs = 0;

  private activeVertexDrag: {
    target: GuideVertexTarget;
    index: number;
    targetId?: string;
    lastPos: GeoPoint2D | null;
  } | null = null;

  // Cached render state for incremental selection highlight (avoids full entity rebuild on click!)
  private lastRenderedMission: Mission | null = null;
  private lastRenderedCompiled: CompiledWayline | null = null;
  private lastRenderedWaypoints: Waypoint[] = [];
  private lastErrorSet = new Set<number>();
  private lastHeightMode: HeightMode = 'relativeToStartPoint';
  private lastDenseMode = false;

  constructor(container: HTMLElement, callbacks: SceneCallbacks, initialTheme: EditorTheme = 'dark') {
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

    // Install offline tactical grid imagery layer as permanent zero-network foundation
    this.installOfflineBaseLayer(initialTheme);

    // Data sources
    this.campusDataSource = buildDemoCampusDataSource(initialTheme);
    this.missionDataSource = new Cesium.CustomDataSource('openwayline-mission');
    this.draftDataSource = new Cesium.CustomDataSource('openwayline-draft');
    this.nfzDataSource = new Cesium.CustomDataSource('openwayline-nfz');
    this.simDataSource = new Cesium.CustomDataSource('openwayline-sim');
    this.gltfDataSource = new Cesium.CustomDataSource('openwayline-gltf');

    void this.viewer.dataSources.add(this.campusDataSource);
    void this.viewer.dataSources.add(this.nfzDataSource);
    void this.viewer.dataSources.add(this.missionDataSource);
    void this.viewer.dataSources.add(this.draftDataSource);
    void this.viewer.dataSources.add(this.simDataSource);
    void this.viewer.dataSources.add(this.gltfDataSource);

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
    });
    this.removeMorphSyncListener = this.viewer.scene.morphComplete.addEventListener(() => {
      this.syncViewModeFromCamera();
    });
    this.flyToCampus(0);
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
      const pts = wps.map((wp) =>
        Cesium.Cartesian3.fromDegrees(wp.lng, wp.lat, getWaypointVisualAlt(wp, this.lastHeightMode)),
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
  }

  setBasemap(config: BasemapConfig): void {
    if (this.activeOnlineLayer) {
      this.viewer.imageryLayers.remove(this.activeOnlineLayer, true);
      this.activeOnlineLayer = null;
    }
    if (config.provider === 'offline-grid') {
      return;
    }
    const provider = createBasemapImageryProvider(config, this.currentTheme);
    if (!provider) return;
    // Prevent network tile failures from bubbling uncaught console errors & notify UI throttled
    provider.errorEvent.addEventListener(() => {
      const now = Date.now();
      if (now - this.lastTileErrorNotifyMs > 25_000) {
        this.lastTileErrorNotifyMs = now;
        this.callbacks.onTileLoadError?.(config.provider);
      }
    });
    this.activeOnlineLayer = this.viewer.imageryLayers.addImageryProvider(provider);
  }

  setDemoCampusVisible(visible: boolean): void {
    this.campusDataSource.show = visible;
  }

  setInteractionTool(tool: MapInteractionTool): void {
    this.interactionTool = tool;
    this.viewer.canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    if (tool === 'select') {
      this.clearRubberBand();
    }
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
    const cancelledVertex = this.cancelVertexDrag();
    return this.gizmo.cancelDrag() || cancelledVertex;
  }

  cancelVertexDrag(): boolean {
    if (!this.activeVertexDrag) return false;
    this.activeVertexDrag = null;
    this.viewer.scene.screenSpaceCameraController.enableInputs = true;
    return true;
  }

  getCameraGroundCenter(): GeoPoint2D | null {
    const canvas = this.viewer.scene.canvas;
    const centerPx = new Cesium.Cartesian2(
      Math.max(1, canvas.clientWidth) * 0.5,
      Math.max(1, canvas.clientHeight) * 0.5,
    );
    const hit = this.viewer.camera.pickEllipsoid(centerPx, this.viewer.scene.globe.ellipsoid);
    if (hit) {
      const carto = Cesium.Cartographic.fromCartesian(hit);
      if (carto && Number.isFinite(carto.longitude) && Number.isFinite(carto.latitude)) {
        return {
          lng: Number(Cesium.Math.toDegrees(carto.longitude).toFixed(7)),
          lat: Number(Cesium.Math.toDegrees(carto.latitude).toFixed(7)),
        };
      }
    }
    const camCarto = this.viewer.camera.positionCartographic;
    if (camCarto && Number.isFinite(camCarto.longitude) && Number.isFinite(camCarto.latitude)) {
      return {
        lng: Number(Cesium.Math.toDegrees(camCarto.longitude).toFixed(7)),
        lat: Number(Cesium.Math.toDegrees(camCarto.latitude).toFixed(7)),
      };
    }
    return null;
  }

  flyToBounds(points: GeoPoint2D[], altitudeM = 80): void {
    if (this.fpvActive || points.length === 0) return;
    if (points.length === 1) {
      this.flyToPoint({ lng: points[0]!.lng, lat: points[0]!.lat, alt: altitudeM }, 380);
      return;
    }
    this.viewer.camera.cancelFlight();
    const cars = points.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, altitudeM));
    const sphere = Cesium.BoundingSphere.fromPoints(cars);
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      const carto = Cesium.Cartographic.fromCartesian(sphere.center);
      if (carto) {
        this.viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(
            Cesium.Math.toDegrees(carto.longitude),
            Cesium.Math.toDegrees(carto.latitude),
            Math.max(420, sphere.radius * 3.4),
          ),
          orientation: {
            heading: 0,
            pitch: -Cesium.Math.PI_OVER_TWO,
            roll: 0,
          },
        });
      }
      return;
    }
    this.emitViewMode('3d');
    this.viewer.camera.flyToBoundingSphere(sphere, {
      offset: new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(22),
        Cesium.Math.toRadians(-38),
        Math.max(220, sphere.radius * 2.5),
      ),
      duration: 0.75,
    });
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
        // Synchronous morph (duration = 0) prevents SceneMode.MORPHING race & 31,000km space zoom
        this.viewer.scene.morphTo2D(0);
      }
      this.emitViewMode('2d');
      // Re-center 2D orthographic camera directly on active mission / campus (fixes off-center 3D-camera-position drift)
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
        // Must complete morph synchronously BEFORE camera.flyTo so 2D -> Top never aborts the 3D morph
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
      return;
    }
    this.viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 65), {
      offset,
      duration,
    });
  }

  flyToPoint(pos: GeoPoint3D, rangeM = 110): void {
    this.viewer.camera.cancelFlight();
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      this.viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, Math.max(180, rangeM * 2.2)),
        orientation: {
          heading: 0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0,
        },
      });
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
  }

  flyToMission(waypoints: Waypoint[], heightMode: HeightMode = 'relativeToStartPoint'): void {
    if (this.fpvActive) return;
    if (waypoints.length === 0) {
      this.flyToCampus(0.7);
      return;
    }
    this.viewer.camera.cancelFlight();
    const pts = waypoints.map((wp) =>
      Cesium.Cartesian3.fromDegrees(wp.lng, wp.lat, getWaypointVisualAlt(wp, heightMode)),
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
      this.viewer.camera.frustum.fov = Cesium.Math.toRadians(Math.max(20, Math.min(110, vfovDeg)));
    }
    this.viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, pos.alt),
      orientation: {
        heading: headingRad,
        pitch: pitchRad,
        roll: 0,
      },
    });
  }

  /**
   * Enters First-Person Camera Simulator (FPV / Virtual Drone View) at an explicit 3D pose.
   * Automatically morphs out of SCENE2D into SCENE3D PerspectiveFrustum so FPV never renders
   * an un-pitchable flat 2D orthographic circle, and hides gizmo, FOV, and 2D drone billboard.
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
          destination: Cesium.Cartesian3.fromDegrees(lng, lat, Math.max(260, frame.radiusM * 2.6)),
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
        fov: frustum instanceof Cesium.PerspectiveFrustum ? (frustum.fov ?? Math.PI / 3) : Math.PI / 3,
      };
    }

    this.fpvActive = true;
    this.emitViewMode('3d');
    this.gizmo.setVisible(false);
    this.fovRenderer.setVisible(false);
    this.simDataSource.show = false;

    this.applyFpvCameraPose(pos, headingDeg, gimbalPitchDeg, vfovDeg);
  }

  /**
   * Updates live 60 FPS FPV camera pose during active Flight Simulation or scrubbing.
   */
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

  enterFpvView(wp: Waypoint, vfovDeg = 48, heightMode: HeightMode = 'relativeToStartPoint'): void {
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
    this.simDataSource.show = true;

    if (!this.fpvSavedCamera) return;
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
  }

  /**
   * Incrementally updates ONLY the selected waypoint highlight & ENU gizmo anchor
   * without calling `entities.removeAll()` across the entire mission!
   */
  updateSelectedWaypointVisual(nextIndex: number | null): void {
    const prevIndex = this.selectedWaypointIndex;
    this.selectedWaypointIndex = nextIndex;

    const waypoints = this.lastRenderedWaypoints;
    const heightMode = this.lastHeightMode;

    const refreshMarker = (idx: number | null, selected: boolean) => {
      if (idx === null || idx < 0 || idx >= waypoints.length) return;
      const ent = this.missionDataSource.entities.getById(`waypoint:${idx}`);
      if (!ent) return;
      const hasError = this.lastErrorSet.has(idx);
      const size = selected ? 30 : this.lastDenseMode ? 20 : 25;
      if (ent.billboard) {
        ent.billboard.image = new Cesium.ConstantProperty(
          createWaypointBadgeDataUrl(idx, selected, hasError, this.currentTheme),
        );
        ent.billboard.width = new Cesium.ConstantProperty(size);
        ent.billboard.height = new Cesium.ConstantProperty(size);
      } else if (ent.point) {
        // Promote dense point to billboard if selected, or restore compact point
        ent.point = undefined;
        ent.billboard = new Cesium.BillboardGraphics({
          image: createWaypointBadgeDataUrl(idx, selected, hasError, this.currentTheme),
          width: size,
          height: size,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
    };

    if (prevIndex !== nextIndex) {
      refreshMarker(prevIndex, false);
      refreshMarker(nextIndex, true);
    }

    const selectedWp =
      nextIndex !== null && nextIndex >= 0 && nextIndex < waypoints.length
        ? waypoints[nextIndex]!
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

    // MUST call removeAll() BEFORE suspendEvents() so CesiumJS flushes removal events
    // and destroys old visualizers even when subsequent add() reuses the same entity IDs.
    this.missionDataSource.entities.removeAll();
    this.missionDataSource.entities.suspendEvents();
    try {
      // 1. Render Mission Geometry Guides (polygons, polylines, baselines, inspect volumes)
      this.renderMissionGuides(mission);

      // 2. Render Takeoff point marker
      const takeoff = mission.config.takeoffPoint;
      if (takeoff) {
        this.missionDataSource.entities.add({
          id: 'mission-takeoff',
          position: Cesium.Cartesian3.fromDegrees(
            takeoff.lng,
            takeoff.lat,
            Math.max(1.2, takeoff.alt),
          ),
          point: {
            pixelSize: 9,
            color: Cesium.Color.fromCssColorString('#10b981'),
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
      }

      const waypoints = compiled?.waypoints ?? mission.waypoints;
      this.lastRenderedWaypoints = waypoints;
      if (waypoints.length === 0) {
        this.gizmo.setAnchor(null);
        return;
      }

      const isLight = this.currentTheme === 'light';
      const passPalette = isLight ? PASS_COLORS_LIGHT : PASS_COLORS_DARK;
      const spineColor = Cesium.Color.fromCssColorString(isLight ? '#0369a1' : '#38bdf8');

      // 3. Render 3D Wayline path grouped by passIndex
      if (waypoints.length >= 2) {
        const grouped = new Map<number, Cesium.Cartesian3[]>();
        const fullPositions: Cesium.Cartesian3[] = [];
        for (const wp of waypoints) {
          const car = Cesium.Cartesian3.fromDegrees(
            wp.lng,
            wp.lat,
            getWaypointVisualAlt(wp, heightMode),
          );
          fullPositions.push(car);
          const pass = wp.passIndex ?? 0;
          let arr = grouped.get(pass);
          if (!arr) {
            arr = [];
            grouped.set(pass, arr);
          }
          arr.push(car);
        }

        this.missionDataSource.entities.add({
          id: 'wayline-full-spine',
          polyline: {
            positions: fullPositions,
            width: isLight ? 2.5 : 2.2,
            material: spineColor.withAlpha(isLight ? 0.55 : 0.35),
          },
        });

        for (const [passIdx, pts] of grouped.entries()) {
          if (pts.length < 2) continue;
          const hex = passPalette[passIdx % passPalette.length]!;
          const passColor = Cesium.Color.fromCssColorString(hex);
          this.missionDataSource.entities.add({
            id: `wayline-pass-${passIdx}`,
            polyline: {
              positions: pts,
              width: isLight ? 3.2 : 3.4,
              material: isLight
                ? passColor
                : new Cesium.PolylineGlowMaterialProperty({
                    glowPower: 0.16,
                    color: passColor,
                  }),
            },
          });
        }
      }

      // 4. Render Waypoint markers (use compact points on large missions for high FPS!)
      const dense = waypoints.length > 80;
      const veryDense = waypoints.length > 350;
      this.lastDenseMode = dense;
      const step = veryDense ? 15 : 5;

      waypoints.forEach((wp, idx) => {
        const isSelected = idx === selectedIndex;
        const hasError = errorWaypointIndices.has(idx);
        const visualAlt = getWaypointVisualAlt(wp, heightMode);
        const posCar = Cesium.Cartesian3.fromDegrees(wp.lng, wp.lat, visualAlt);

        if (
          !dense ||
          isSelected ||
          hasError ||
          idx === 0 ||
          idx === waypoints.length - 1 ||
          idx % step === 0
        ) {
          this.missionDataSource.entities.add({
            id: `waypoint:${idx}`,
            position: posCar,
            billboard: {
              image: createWaypointBadgeDataUrl(idx, isSelected, hasError, this.currentTheme),
              width: isSelected ? 30 : dense ? 20 : 25,
              height: isSelected ? 30 : dense ? 20 : 25,
              verticalOrigin: Cesium.VerticalOrigin.CENTER,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          });
        } else if (!veryDense || idx % 2 === 0) {
          this.missionDataSource.entities.add({
            id: `waypoint:${idx}`,
            position: posCar,
            point: {
              pixelSize: 5,
              color: spineColor,
              outlineColor: Cesium.Color.fromCssColorString(isLight ? '#ffffff' : '#090e17'),
              outlineWidth: 1,
            },
          });
        }

        const showDropLine =
          isSelected ||
          idx === 0 ||
          idx === waypoints.length - 1 ||
          (mission.type === 'waypoint' && (!dense || idx % step === 0));

        if (showDropLine) {
          this.missionDataSource.entities.add({
            id: `wp-drop:${idx}`,
            polyline: {
              positions: [
                Cesium.Cartesian3.fromDegrees(wp.lng, wp.lat, Math.max(0.5, wp.groundAlt ?? 0.5)),
                posCar,
              ],
              width: 1,
              material: Cesium.Color.fromCssColorString(
                isSelected ? '#d97706' : isLight ? '#475569' : '#64748b',
              ).withAlpha(0.65),
            },
          });
        }
      });

      // 5. Anchor ENU 3D Gizmo on selected waypoint
      const selectedWp =
        selectedIndex !== null && selectedIndex >= 0 && selectedIndex < waypoints.length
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
    } finally {
      this.missionDataSource.entities.resumeEvents();
    }
  }

  private addEditableVertexHandles(
    ds: Cesium.CustomDataSource,
    target: GuideVertexTarget,
    pts: GeoPoint2D[],
    closed: boolean,
    heightM: number,
    outlineColor: Cesium.Color,
    targetId?: string,
  ): void {
    const suffix = targetId ? `:${targetId}` : '';
    const z = Math.max(2.2, heightM);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      ds.entities.add({
        id: `guide-vertex:${target}:${i}${suffix}`,
        position: Cesium.Cartesian3.fromDegrees(p.lng, p.lat, z),
        point: {
          pixelSize: 10,
          color: Cesium.Color.WHITE,
          outlineColor,
          outlineWidth: 2.5,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });

      const hasNext = closed ? pts.length >= 3 : i < pts.length - 1;
      if (hasNext) {
        const nxt = pts[(i + 1) % pts.length]!;
        const midLng = (p.lng + nxt.lng) * 0.5;
        const midLat = (p.lat + nxt.lat) * 0.5;
        ds.entities.add({
          id: `guide-midpoint:${target}:${i}${suffix}`,
          position: Cesium.Cartesian3.fromDegrees(midLng, midLat, z),
          point: {
            pixelSize: 7,
            color: outlineColor.withAlpha(0.85),
            outlineColor: Cesium.Color.WHITE.withAlpha(0.9),
            outlineWidth: 1.5,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
      }
    }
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
        this.addEditableVertexHandles(this.missionDataSource, 'area', poly, true, 2.5, cyan);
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
        this.addEditableVertexHandles(this.missionDataSource, 'strip', line, false, 3.0, amber);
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
        this.addEditableVertexHandles(
          this.missionDataSource,
          'facade',
          base,
          false,
          mission.facadeParams.bottomHeightM,
          amber,
        );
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
        this.addEditableVertexHandles(
          this.missionDataSource,
          'prism',
          sp.footprint,
          true,
          sp.topHeightM,
          emerald,
        );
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
        this.addEditableVertexHandles(
          this.missionDataSource,
          'surface',
          vol.footprint,
          true,
          vol.topHeightM,
          amber,
          vol.id,
        );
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
        this.addEditableVertexHandles(
          this.missionDataSource,
          'patrolRoute',
          pp.route,
          false,
          3.0,
          emerald,
        );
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
        this.addEditableVertexHandles(
          this.missionDataSource,
          'patrolPoly',
          pp.polygon,
          true,
          2.5,
          emerald,
        );
      }
    }
  }

  private clearRubberBand(): void {
    if (this.rubberBandEntity) {
      this.draftDataSource.entities.remove(this.rubberBandEntity);
      this.rubberBandEntity = null;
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
  }

  renderDraftVertices(vertices: GeoPoint2D[], closed: boolean): void {
    this.currentDraftVertices = vertices.map((v) => ({ ...v }));
    this.currentDraftClosed = closed;
    this.rubberBandEntity = null;
    this.draftDataSource.entities.removeAll();
    if (vertices.length === 0) return;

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

      this.addEditableVertexHandles(
        this.nfzDataSource,
        'nfz',
        z.polygon,
        true,
        Math.max(3, z.maxAltM ?? 140),
        danger,
        z.id,
      );
    }
  }

  updateSimulatedDrone(pos: GeoPoint3D | null, headingDeg = 0): void {
    if (!pos) {
      if (this.droneEntity) {
        this.simDataSource.entities.remove(this.droneEntity);
        this.droneEntity = null;
      }
      return;
    }
    const car = Cesium.Cartesian3.fromDegrees(pos.lng, pos.lat, pos.alt);
    if (!this.droneEntity) {
      this.droneEntity = this.simDataSource.entities.add({
        id: 'simulated-drone',
        position: car,
        billboard: {
          image: createDroneSvgDataUrl(this.currentTheme === 'light' ? '#0284c7' : '#38bdf8'),
          width: 44,
          height: 44,
          rotation: Cesium.Math.toRadians(-headingDeg),
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    } else {
      this.droneEntity.position = new Cesium.ConstantPositionProperty(car);
      if (this.droneEntity.billboard) {
        this.droneEntity.billboard.rotation = new Cesium.ConstantProperty(
          Cesium.Math.toRadians(-headingDeg),
        );
      }
    }
  }

  async load3DTileset(url: string, name?: string): Promise<LoadedAssetItem> {
    const tileset = await Cesium.Cesium3DTileset.fromUrl(url);
    this.viewer.scene.primitives.add(tileset);
    const id = `tiles_${Date.now().toString(36)}`;
    this.tilesets.set(id, tileset);
    void this.viewer.zoomTo(tileset);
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
      }
      return;
    }
    const ent = this.gltfDataSource.entities.getById(asset.id);
    if (ent) {
      ent.show = visible;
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

  private pickGeoPosition(windowPosition: Cesium.Cartesian2): GeoPoint3D | null {
    const scene = this.viewer.scene;
    let cartesian: Cesium.Cartesian3 | undefined;

    // ONLY sample depth-buffer 3D surface height in SCENE3D on genuine 3D building/tileset/glTF geometry.
    // In SCENE2D (OrthographicOffCenterFrustum) or over FOV/NFZ/guide overlays, pickEllipsoid gives clean 0m ground!
    if (scene.mode === Cesium.SceneMode.SCENE3D && scene.pickPositionSupported) {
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

  private pickEllipsoid2D(windowPosition: Cesium.Cartesian2): GeoPoint2D | null {
    const cartesian = this.viewer.camera.pickEllipsoid(
      windowPosition,
      this.viewer.scene.globe.ellipsoid,
    );
    if (!cartesian) return null;
    const carto = Cesium.Cartographic.fromCartesian(cartesian);
    if (!carto || !Number.isFinite(carto.longitude) || !Number.isFinite(carto.latitude)) {
      return null;
    }
    return {
      lng: Number(Cesium.Math.toDegrees(carto.longitude).toFixed(7)),
      lat: Number(Cesium.Math.toDegrees(carto.latitude).toFixed(7)),
    };
  }

  private estimateSurfaceNormalEnu(hit: GeoPoint3D): { east: number; north: number; up: number } {
    if (this.viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
      return { east: 0, north: 0, up: 1 };
    }
    const hitCar = Cesium.Cartesian3.fromDegrees(hit.lng, hit.lat, hit.alt);
    const toCam = Cesium.Cartesian3.subtract(
      this.viewer.camera.positionWC,
      hitCar,
      new Cesium.Cartesian3(),
    );
    const enuMat = Cesium.Transforms.eastNorthUpToFixedFrame(hitCar);
    const invEnu = Cesium.Matrix4.inverseTransformation(enuMat, new Cesium.Matrix4());
    const localVec = Cesium.Matrix4.multiplyByPointAsVector(
      invEnu,
      toCam,
      new Cesium.Cartesian3(),
    );
    const len = Math.hypot(localVec.x, localVec.y, localVec.z);
    if (len < 1e-4) return { east: 0, north: 0, up: 1 };
    // Project predominantly onto horizontal wall outward direction when hit is elevated on a facade
    const upComp = hit.alt > 2 ? Math.min(0.45, Math.max(-0.2, localVec.z / len)) : localVec.z / len;
    const e = localVec.x / len;
    const n = localVec.y / len;
    const nLen = Math.hypot(e, n, upComp);
    return {
      east: Number((e / nLen).toFixed(4)),
      north: Number((n / nLen).toFixed(4)),
      up: Number((upComp / nLen).toFixed(4)),
    };
  }

  private findPickedEntityIds(windowPosition: Cesium.Cartesian2): string[] {
    const picks = this.viewer.scene.drillPick(windowPosition, 12, 24, 24);
    const ids: string[] = [];
    for (const p of picks) {
      if (p && typeof p === 'object' && 'id' in p) {
        const id = (p as { id?: { id?: string } }).id?.id;
        if (typeof id === 'string' && id.length > 0) {
          ids.push(id);
        }
      }
    }
    return ids;
  }

  private parseGuideHandleId(
    rawId: string,
    prefix: 'guide-vertex:' | 'guide-midpoint:',
  ): { target: GuideVertexTarget; index: number; targetId?: string } | null {
    if (!rawId.startsWith(prefix)) return null;
    const rest = rawId.slice(prefix.length).split(':');
    const target = rest[0] as GuideVertexTarget | undefined;
    const index = Number.parseInt(rest[1] ?? '', 10);
    if (!target || !Number.isFinite(index) || index < 0) return null;
    const targetId = rest[2];
    return { target, index, ...(targetId ? { targetId } : {}) };
  }

  private handlerSetup(handler: Cesium.ScreenSpaceEventHandler): void {
    // Vertex handle & midpoint drag/insert via LEFT_DOWN -> MOUSE_MOVE -> LEFT_UP
    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (this.gizmo.isDragging() || this.interactionTool !== 'select') return;
      const ids = this.findPickedEntityIds(movement.position);
      if (ids.some((id) => id.startsWith('enu-handle:') || id.startsWith('enu-shaft:'))) {
        return;
      }

      for (const id of ids) {
        const vHit = this.parseGuideHandleId(id, 'guide-vertex:');
        if (vHit) {
          this.activeVertexDrag = {
            target: vHit.target,
            index: vHit.index,
            targetId: vHit.targetId,
            lastPos: this.pickEllipsoid2D(movement.position),
          };
          this.viewer.scene.screenSpaceCameraController.enableInputs = false;
          return;
        }
      }

      for (const id of ids) {
        const mHit = this.parseGuideHandleId(id, 'guide-midpoint:');
        if (mHit && this.callbacks.onVertexInsert) {
          const pos = this.pickEllipsoid2D(movement.position);
          if (pos) {
            this.callbacks.onVertexInsert(mHit.target, mHit.index, pos, mHit.targetId);
            this.activeVertexDrag = {
              target: mHit.target,
              index: mHit.index + 1,
              targetId: mHit.targetId,
              lastPos: pos,
            };
            this.viewer.scene.screenSpaceCameraController.enableInputs = false;
            return;
          }
        }
      }
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN);

    handler.setInputAction(() => {
      if (!this.activeVertexDrag) return;
      const drag = this.activeVertexDrag;
      this.activeVertexDrag = null;
      this.viewer.scene.screenSpaceCameraController.enableInputs = true;
      if (drag.lastPos) {
        this.callbacks.onVertexDrag?.(
          drag.target,
          drag.index,
          drag.lastPos,
          true,
          drag.targetId,
        );
      }
    }, Cesium.ScreenSpaceEventType.LEFT_UP);

    // Right-click on a polygon/polyline/NFZ vertex handle deletes that vertex
    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (this.gizmo.isDragging() || this.interactionTool !== 'select') return;
      const ids = this.findPickedEntityIds(movement.position);
      for (const id of ids) {
        const vHit = this.parseGuideHandleId(id, 'guide-vertex:');
        if (vHit) {
          this.callbacks.onVertexDelete?.(vHit.target, vHit.index, vHit.targetId);
          return;
        }
      }
    }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);

    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (this.gizmo.isDragging() || this.activeVertexDrag) return;

      const ids = this.findPickedEntityIds(movement.position);
      if (ids.some((id) => id.startsWith('enu-handle:') || id.startsWith('enu-shaft:'))) {
        return;
      }

      if (this.interactionTool === 'select') {
        const wpId = ids.find((id) => id.startsWith('waypoint:'));
        if (wpId) {
          const idx = Number.parseInt(wpId.split(':')[1] ?? '', 10);
          if (Number.isFinite(idx)) {
            this.callbacks.onSelectWaypoint(idx);
            return;
          }
        }
        return;
      }

      if (this.interactionTool === 'sampleSurfacePoint') {
        const geo = this.pickGeoPosition(movement.position);
        if (geo) {
          this.callbacks.onSurfaceSample?.(geo, this.estimateSurfaceNormalEnu(geo));
        }
        return;
      }

      if (this.isDrawingTool()) {
        const now = performance.now();
        if (
          this.lastDrawClickPos &&
          now - this.lastDrawClickTime < 350 &&
          Cesium.Cartesian2.distance(this.lastDrawClickPos, movement.position) < 8
        ) {
          return;
        }
        this.lastDrawClickTime = now;
        this.lastDrawClickPos = movement.position.clone();
      }
      const geo = this.pickGeoPosition(movement.position);
      if (geo) {
        this.callbacks.onMapClick(geo);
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
      if (this.activeVertexDrag) {
        const pos = this.pickEllipsoid2D(movement.endPosition);
        if (pos) {
          this.activeVertexDrag.lastPos = pos;
          this.callbacks.onVertexDrag?.(
            this.activeVertexDrag.target,
            this.activeVertexDrag.index,
            pos,
            false,
            this.activeVertexDrag.targetId,
          );
        }
        return;
      }

      const now = performance.now();
      const throttleMs = this.isDrawingTool() ? 24 : 60;
      if (now - lastMoveTime < throttleMs) return;
      lastMoveTime = now;
      const geo = this.pickGeoPosition(movement.endPosition);
      this.callbacks.onCursorMove(geo);
      if (this.isDrawingTool()) {
        this.updateRubberBand(geo);
      }
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  }

  destroy(): void {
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
