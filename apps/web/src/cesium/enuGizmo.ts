import * as Cesium from 'cesium';
import type { GeoPoint3D } from '@open-wayline/core';

export type EnuAxis = 'east' | 'north' | 'up';

export interface EnuGizmoCallbacks {
  onDrag: (nextPos: GeoPoint3D) => void;
  onDragEnd: (nextPos: GeoPoint3D) => void;
}

const AXIS_COLORS: Record<EnuAxis, string> = {
  east: '#ef4444', // Red = East
  north: '#22c55e', // Green = North
  up: '#38bdf8', // Blue = Up
};

const AXIS_LABELS: Record<EnuAxis, string> = {
  east: 'E',
  north: 'N',
  up: 'U',
};

const METERS_PER_DEG_LAT = 111_320;

/**
 * Clean-room Procedural 3D ENU Manipulation Gizmo for CesiumJS.
 * Renders Red (East), Green (North), and Blue (Up) axis arrows with pickable
 * handles so users can drag any selected waypoint smoothly in 3D space.
 */
export class EnuGizmoController {
  private readonly viewer: Cesium.Viewer;
  private readonly dataSource: Cesium.CustomDataSource;
  private readonly callbacks: EnuGizmoCallbacks;
  private handler: Cesium.ScreenSpaceEventHandler | null = null;
  private removeCameraListener: (() => void) | null = null;

  private anchor: GeoPoint3D | null = null;
  private visible = true;

  private activeAxis: EnuAxis | null = null;
  private dragStartAnchor: GeoPoint3D | null = null;
  private dragStartMouse: Cesium.Cartesian2 | null = null;
  private dragAxisScreenUnit: { x: number; y: number } | null = null;
  private dragPixelsPerMeter = 1;
  private lastDragPos: GeoPoint3D | null = null;

  constructor(viewer: Cesium.Viewer, callbacks: EnuGizmoCallbacks) {
    this.viewer = viewer;
    this.callbacks = callbacks;
    this.dataSource = new Cesium.CustomDataSource('openwayline-enu-gizmo');
    void viewer.dataSources.add(this.dataSource);
    this.bindInputHandlers();
    this.removeCameraListener = this.viewer.camera.moveEnd.addEventListener(() => {
      if (this.visible && this.anchor && !this.activeAxis) {
        this.renderGizmo(this.anchor);
      }
    });
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.dataSource.show = visible && this.anchor !== null;
    if (visible && this.anchor) {
      this.renderGizmo(this.anchor);
    }
  }

  setAnchor(pos: GeoPoint3D | null): void {
    this.anchor = pos ? { ...pos } : null;
    if (!this.anchor || !this.visible) {
      this.dataSource.entities.removeAll();
      this.dataSource.show = false;
      return;
    }
    this.dataSource.show = true;
    this.renderGizmo(this.anchor);
  }

  isDragging(): boolean {
    return this.activeAxis !== null;
  }

  private getArmLengthMeters(originCartesian: Cesium.Cartesian3): number {
    const camDist = Cesium.Cartesian3.distance(this.viewer.camera.positionWC, originCartesian);
    return Math.max(8, Math.min(48, camDist * 0.13));
  }

  private enuEndpoint(origin: GeoPoint3D, axis: EnuAxis, lengthM: number): Cesium.Cartesian3 {
    const originCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, origin.alt);
    const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(originCar);
    const localVec = new Cesium.Cartesian3(
      axis === 'east' ? lengthM : 0,
      axis === 'north' ? lengthM : 0,
      axis === 'up' ? lengthM : 0,
    );
    return Cesium.Matrix4.multiplyByPoint(enuMatrix, localVec, new Cesium.Cartesian3());
  }

  private renderGizmo(origin: GeoPoint3D): void {
    this.dataSource.entities.removeAll();
    const originCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, origin.alt);
    const groundCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, 0);
    const armLen = this.getArmLengthMeters(originCar);

    // Vertical reference drop line to ground
    this.dataSource.entities.add({
      id: 'enu-drop-line',
      polyline: {
        positions: [groundCar, originCar],
        width: 1.5,
        material: new Cesium.PolylineDashMaterialProperty({
          color: Cesium.Color.fromCssColorString('#94a3b8').withAlpha(0.75),
          dashLength: 8,
        }),
      },
    });

    const axes: EnuAxis[] = ['east', 'north', 'up'];
    for (const axis of axes) {
      const tipCar = this.enuEndpoint(origin, axis, armLen);
      const color = Cesium.Color.fromCssColorString(AXIS_COLORS[axis]);
      const isActive = this.activeAxis === axis;

      // Axis shaft with arrow material
      this.dataSource.entities.add({
        id: `enu-shaft:${axis}`,
        polyline: {
          positions: [originCar, tipCar],
          width: isActive ? 10 : 8,
          material: new Cesium.PolylineArrowMaterialProperty(
            isActive ? Cesium.Color.YELLOW : color,
          ),
        },
      });

      // Interactive draggable tip handle
      this.dataSource.entities.add({
        id: `enu-handle:${axis}`,
        position: tipCar,
        point: {
          pixelSize: isActive ? 15 : 12,
          color: isActive ? Cesium.Color.YELLOW : color,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: AXIS_LABELS[axis],
          font: '700 11px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.fromCssColorString('#090e17'),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -16),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    }
  }

  private extractAxisFromPick(picked: unknown): EnuAxis | null {
    if (!picked || typeof picked !== 'object') return null;
    const entity = (picked as { id?: { id?: string } }).id;
    const id = typeof entity?.id === 'string' ? entity.id : '';
    if (id.startsWith('enu-handle:') || id.startsWith('enu-shaft:')) {
      const axis = id.split(':')[1];
      if (axis === 'east' || axis === 'north' || axis === 'up') {
        return axis;
      }
    }
    return null;
  }

  private projectWorldToScreen(pos: Cesium.Cartesian3): Cesium.Cartesian2 | null {
    const out = new Cesium.Cartesian2();
    const result = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, pos, out);
    return result ?? null;
  }

  private bindInputHandlers(): void {
    const handler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas);
    this.handler = handler;

    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (!this.visible || !this.anchor) return;
      const picked = this.viewer.scene.pick(movement.position);
      const axis = this.extractAxisFromPick(picked);
      if (!axis) return;

      const originCar = Cesium.Cartesian3.fromDegrees(
        this.anchor.lng,
        this.anchor.lat,
        this.anchor.alt,
      );
      const armLen = this.getArmLengthMeters(originCar);
      const tipCar = this.enuEndpoint(this.anchor, axis, armLen);

      const sOrigin = this.projectWorldToScreen(originCar);
      const sTip = this.projectWorldToScreen(tipCar);
      if (!sOrigin || !sTip) return;

      const dx = sTip.x - sOrigin.x;
      const dy = sTip.y - sOrigin.y;
      const pxLen = Math.hypot(dx, dy);
      if (pxLen < 4) return;

      this.activeAxis = axis;
      this.dragStartAnchor = { ...this.anchor };
      this.dragStartMouse = movement.position.clone();
      this.dragAxisScreenUnit = { x: dx / pxLen, y: dy / pxLen };
      this.dragPixelsPerMeter = pxLen / armLen;
      this.lastDragPos = { ...this.anchor };

      this.viewer.scene.screenSpaceCameraController.enableInputs = false;
      this.renderGizmo(this.anchor);
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN);

    handler.setInputAction((movement: { endPosition: Cesium.Cartesian2 }) => {
      if (
        !this.activeAxis ||
        !this.dragStartAnchor ||
        !this.dragStartMouse ||
        !this.dragAxisScreenUnit
      ) {
        return;
      }
      const mdx = movement.endPosition.x - this.dragStartMouse.x;
      const mdy = movement.endPosition.y - this.dragStartMouse.y;
      const projPx = mdx * this.dragAxisScreenUnit.x + mdy * this.dragAxisScreenUnit.y;
      const deltaMeters = projPx / Math.max(this.dragPixelsPerMeter, 0.01);

      const next: GeoPoint3D = { ...this.dragStartAnchor };
      const cosLat = Math.max(0.05, Math.cos((this.dragStartAnchor.lat * Math.PI) / 180));

      if (this.activeAxis === 'east') {
        next.lng = this.dragStartAnchor.lng + deltaMeters / (METERS_PER_DEG_LAT * cosLat);
      } else if (this.activeAxis === 'north') {
        next.lat = this.dragStartAnchor.lat + deltaMeters / METERS_PER_DEG_LAT;
      } else if (this.activeAxis === 'up') {
        next.alt = Math.max(2, Math.round((this.dragStartAnchor.alt + deltaMeters) * 10) / 10);
      }

      this.anchor = next;
      this.lastDragPos = next;
      this.renderGizmo(next);
      this.callbacks.onDrag(next);
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    handler.setInputAction(() => {
      if (!this.activeAxis) return;
      const finalPos = this.lastDragPos;
      this.activeAxis = null;
      this.dragStartAnchor = null;
      this.dragStartMouse = null;
      this.dragAxisScreenUnit = null;
      this.viewer.scene.screenSpaceCameraController.enableInputs = true;
      if (this.anchor) {
        this.renderGizmo(this.anchor);
      }
      if (finalPos) {
        this.callbacks.onDragEnd(finalPos);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_UP);
  }

  destroy(): void {
    if (this.removeCameraListener) {
      this.removeCameraListener();
      this.removeCameraListener = null;
    }
    if (this.handler) {
      this.handler.destroy();
      this.handler = null;
    }
    this.viewer.dataSources.remove(this.dataSource, true);
  }
}
