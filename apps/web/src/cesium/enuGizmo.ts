import * as Cesium from 'cesium';
import type { GeoPoint3D } from '@open-wayline/core';

export type EnuAxis = 'east' | 'north' | 'up';

export interface EnuGizmoCallbacks {
  onDragStart?: (axis: EnuAxis) => void;
  onDrag: (nextPos: GeoPoint3D, axis: EnuAxis) => void;
  onDragEnd: (nextPos: GeoPoint3D, axis: EnuAxis) => void;
}

const ALL_AXES: readonly EnuAxis[] = ['east', 'north', 'up'];

const AXIS_COLORS: Record<EnuAxis, string> = {
  east: '#ef4444', // Red = East
  north: '#22c55e', // Green = North
  up: '#0284c7', // Blue = Up (crisp on both dark & light themes)
};

const AXIS_LABELS: Record<EnuAxis, string> = {
  east: 'E',
  north: 'N',
  up: 'U',
};

const METERS_PER_DEG_LAT = 111_320;

interface AxisPrimitiveSet {
  shaft: Cesium.Polyline;
  handle: Cesium.PointPrimitive;
  label: Cesium.Label;
  normalColor: Cesium.Color;
  normalArrowMat: Cesium.Material;
  activeArrowMat: Cesium.Material;
}

/**
 * Clean-room Procedural 3D ENU Manipulation Gizmo for CesiumJS.
 * Renders Red (East), Green (North), and Blue (Up) axis arrows with pickable
 * handles using persistent in-place low-level primitive collections (zero `entities.removeAll()`).
 */
export class EnuGizmoController {
  private readonly viewer: Cesium.Viewer;
  private readonly callbacks: EnuGizmoCallbacks;
  private readonly polylines: Cesium.PolylineCollection;
  private readonly points: Cesium.PointPrimitiveCollection;
  private readonly labels: Cesium.LabelCollection;
  private readonly dropLine: Cesium.Polyline;
  private readonly axisPrims: Record<EnuAxis, AxisPrimitiveSet>;

  private handler: Cesium.ScreenSpaceEventHandler | null = null;
  private removeCameraListener: (() => void) | null = null;
  private removeMorphListener: (() => void) | null = null;

  private anchor: GeoPoint3D | null = null;
  private visible = true;
  private allowedAxes: EnuAxis[] = ['east', 'north', 'up'];

  private activeAxis: EnuAxis | null = null;
  private dragStartAnchor: GeoPoint3D | null = null;
  private dragStartMouse: Cesium.Cartesian2 | null = null;
  private dragAxisScreenUnit: { x: number; y: number } | null = null;
  private dragPixelsPerMeter = 1;
  private lastDragPos: GeoPoint3D | null = null;

  constructor(viewer: Cesium.Viewer, callbacks: EnuGizmoCallbacks) {
    this.viewer = viewer;
    this.callbacks = callbacks;

    this.polylines = viewer.scene.primitives.add(new Cesium.PolylineCollection());
    this.points = viewer.scene.primitives.add(new Cesium.PointPrimitiveCollection());
    this.labels = viewer.scene.primitives.add(new Cesium.LabelCollection());

    const zeroA = Cesium.Cartesian3.fromDegrees(0, 0, 0);
    const zeroB = Cesium.Cartesian3.fromDegrees(0, 0, 1);

    this.dropLine = this.polylines.add({
      show: false,
      positions: [zeroA, zeroB],
      width: 1.5,
      material: Cesium.Material.fromType('PolylineDash', {
        color: Cesium.Color.fromCssColorString('#64748b').withAlpha(0.8),
        dashLength: 8,
      }),
    });

    const activeArrowShared = Cesium.Material.fromType('PolylineArrow', {
      color: Cesium.Color.YELLOW,
    });
    const labelOutline = Cesium.Color.fromCssColorString('#090e17');
    const labelOffset = new Cesium.Cartesian2(0, -16);

    const prims = {} as Record<EnuAxis, AxisPrimitiveSet>;
    for (const axis of ALL_AXES) {
      const normalColor = Cesium.Color.fromCssColorString(AXIS_COLORS[axis]);
      const normalArrowMat = Cesium.Material.fromType('PolylineArrow', {
        color: normalColor,
      });
      const shaftId = { id: `enu-shaft:${axis}` };
      const handleId = { id: `enu-handle:${axis}` };

      const shaft = this.polylines.add({
        show: false,
        positions: [zeroA, zeroB],
        width: 8,
        material: normalArrowMat,
        id: shaftId,
      });

      const handle = this.points.add({
        show: false,
        position: zeroB,
        pixelSize: 12,
        color: normalColor,
        outlineColor: Cesium.Color.WHITE,
        outlineWidth: 2,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id: handleId,
      });

      const label = this.labels.add({
        show: false,
        position: zeroB,
        text: AXIS_LABELS[axis],
        font: '700 11px Inter, sans-serif',
        fillColor: Cesium.Color.WHITE,
        outlineColor: labelOutline,
        outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        pixelOffset: labelOffset,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        id: handleId,
      });

      prims[axis] = {
        shaft,
        handle,
        label,
        normalColor,
        normalArrowMat,
        activeArrowMat: activeArrowShared,
      };
    }
    this.axisPrims = prims;

    this.bindInputHandlers();
    this.removeCameraListener = this.viewer.camera.moveEnd.addEventListener(() => {
      if (this.visible && this.anchor && this.allowedAxes.length > 0 && !this.activeAxis) {
        this.renderGizmo(this.anchor);
      }
    });
    this.removeMorphListener = this.viewer.scene.morphComplete.addEventListener(() => {
      if (this.visible && this.anchor && this.allowedAxes.length > 0 && !this.activeAxis) {
        this.renderGizmo(this.anchor);
      }
    });
  }

  private requestRender(): void {
    if (!this.viewer.isDestroyed()) {
      this.viewer.scene.requestRender();
    }
  }

  private hideAllPrimitives(): void {
    this.dropLine.show = false;
    for (const axis of ALL_AXES) {
      const p = this.axisPrims[axis];
      p.shaft.show = false;
      p.handle.show = false;
      p.label.show = false;
    }
    this.requestRender();
  }

  private getEffectiveAxes(): EnuAxis[] {
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      return this.allowedAxes.filter((axis) => axis !== 'up');
    }
    return this.allowedAxes;
  }

  setAllowedAxes(axes: EnuAxis[]): void {
    const same =
      axes.length === this.allowedAxes.length &&
      axes.every((a, i) => a === this.allowedAxes[i]);
    if (same) return;

    this.allowedAxes = [...axes];
    if (this.allowedAxes.length === 0) {
      this.cancelDrag();
      this.hideAllPrimitives();
      return;
    }
    if (this.activeAxis && !this.allowedAxes.includes(this.activeAxis)) {
      this.cancelDrag();
    }
    if (this.visible && this.anchor) {
      this.renderGizmo(this.anchor);
    } else {
      this.hideAllPrimitives();
    }
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) {
      this.cancelDrag();
      this.hideAllPrimitives();
      return;
    }
    if (this.anchor && this.allowedAxes.length > 0) {
      this.renderGizmo(this.anchor);
    }
  }

  setAnchor(pos: GeoPoint3D | null): void {
    this.anchor = pos ? { ...pos } : null;
    if (!this.anchor || !this.visible || this.allowedAxes.length === 0) {
      this.cancelDrag();
      this.hideAllPrimitives();
      return;
    }
    this.renderGizmo(this.anchor);
  }

  isDragging(): boolean {
    return this.activeAxis !== null;
  }

  /**
   * Aborts an in-flight ENU axis drag cleanly (on Escape, Delete, Undo/Redo, or target change),
   * re-enabling Cesium camera controller inputs immediately so subsequent mousemove/mouseup are no-ops.
   */
  cancelDrag(): boolean {
    if (!this.activeAxis) return false;
    this.activeAxis = null;
    this.dragStartAnchor = null;
    this.dragStartMouse = null;
    this.dragAxisScreenUnit = null;
    this.lastDragPos = null;
    this.viewer.scene.screenSpaceCameraController.enableInputs = true;
    if (this.anchor && this.visible && this.allowedAxes.length > 0) {
      this.renderGizmo(this.anchor);
    } else {
      this.requestRender();
    }
    return true;
  }

  private getArmLengthMeters(originCartesian: Cesium.Cartesian3): number {
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      const frustum = this.viewer.camera.frustum;
      if (
        frustum instanceof Cesium.OrthographicOffCenterFrustum &&
        typeof frustum.right === 'number' &&
        typeof frustum.left === 'number'
      ) {
        const widthM = Math.abs(frustum.right - frustum.left);
        if (Number.isFinite(widthM) && widthM > 0) {
          return Math.max(6, Math.min(120, widthM * 0.085));
        }
      } else if (
        frustum instanceof Cesium.OrthographicFrustum &&
        typeof frustum.width === 'number'
      ) {
        return Math.max(6, Math.min(120, frustum.width * 0.085));
      }
    }
    const camDist = Cesium.Cartesian3.distance(
      this.viewer.camera.positionWC,
      originCartesian,
    );
    return Math.max(8, Math.min(48, camDist * 0.13));
  }

  private enuEndpoint(
    originCar: Cesium.Cartesian3,
    enuMatrix: Cesium.Matrix4,
    axis: EnuAxis,
    lengthM: number,
  ): Cesium.Cartesian3 {
    void originCar;
    const localVec = new Cesium.Cartesian3(
      axis === 'east' ? lengthM : 0,
      axis === 'north' ? lengthM : 0,
      axis === 'up' ? lengthM : 0,
    );
    return Cesium.Matrix4.multiplyByPoint(enuMatrix, localVec, new Cesium.Cartesian3());
  }

  private renderGizmo(origin: GeoPoint3D): void {
    const axes = this.getEffectiveAxes();
    if (axes.length === 0 || !this.visible) {
      this.hideAllPrimitives();
      return;
    }

    const is2D = this.viewer.scene.mode === Cesium.SceneMode.SCENE2D;
    const originCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, origin.alt);
    const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(originCar);
    const armLen = this.getArmLengthMeters(originCar);

    if (!is2D && Math.abs(origin.alt) > 0.05) {
      const groundCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, 0);
      this.dropLine.positions = [groundCar, originCar];
      this.dropLine.show = true;
    } else {
      this.dropLine.show = false;
    }

    for (const axis of ALL_AXES) {
      const p = this.axisPrims[axis];
      if (!axes.includes(axis)) {
        p.shaft.show = false;
        p.handle.show = false;
        p.label.show = false;
        continue;
      }

      const tipCar = this.enuEndpoint(originCar, enuMatrix, axis, armLen);
      const isActive = this.activeAxis === axis;

      p.shaft.positions = [originCar, tipCar];
      p.shaft.width = isActive ? 10 : 8;
      p.shaft.material = isActive ? p.activeArrowMat : p.normalArrowMat;
      p.shaft.show = true;

      p.handle.position = tipCar;
      p.handle.pixelSize = isActive ? 15 : 12;
      p.handle.color = isActive ? Cesium.Color.YELLOW : p.normalColor;
      p.handle.show = true;

      p.label.position = tipCar;
      p.label.show = true;
    }

    this.requestRender();
  }

  private extractAxisFromPickList(picks: unknown[]): EnuAxis | null {
    const effectiveAxes = this.getEffectiveAxes();
    let shaftFallback: EnuAxis | null = null;
    for (const picked of picks) {
      if (!picked || typeof picked !== 'object') continue;
      const entity = (picked as { id?: { id?: string } }).id;
      const id = typeof entity?.id === 'string' ? entity.id : '';
      if (id.startsWith('enu-handle:')) {
        const axis = id.split(':')[1];
        if (
          (axis === 'east' || axis === 'north' || axis === 'up') &&
          effectiveAxes.includes(axis)
        ) {
          return axis;
        }
      } else if (!shaftFallback && id.startsWith('enu-shaft:')) {
        const axis = id.split(':')[1];
        if (
          (axis === 'east' || axis === 'north' || axis === 'up') &&
          effectiveAxes.includes(axis)
        ) {
          shaftFallback = axis;
        }
      }
    }
    return shaftFallback;
  }

  private projectWorldToScreen(pos: Cesium.Cartesian3): Cesium.Cartesian2 | null {
    const out = new Cesium.Cartesian2();
    const result = Cesium.SceneTransforms.worldToWindowCoordinates(
      this.viewer.scene,
      pos,
      out,
    );
    return result ?? null;
  }

  private bindInputHandlers(): void {
    const handler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas);
    this.handler = handler;

    handler.setInputAction((movement: { position: Cesium.Cartesian2 }) => {
      if (!this.visible || !this.anchor || this.allowedAxes.length === 0) return;
      // Use drillPick so ENU gizmo handles always win even when polylines or 3D buildings cross behind them
      const pickedList = this.viewer.scene.drillPick(movement.position, 10);
      const axis = this.extractAxisFromPickList(pickedList);
      if (!axis) return;

      const originCar = Cesium.Cartesian3.fromDegrees(
        this.anchor.lng,
        this.anchor.lat,
        this.anchor.alt,
      );
      const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(originCar);
      const armLen = this.getArmLengthMeters(originCar);
      const tipCar = this.enuEndpoint(originCar, enuMatrix, axis, armLen);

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
      this.callbacks.onDragStart?.(axis);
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
        next.alt = Math.max(
          2,
          Math.round((this.dragStartAnchor.alt + deltaMeters) * 10) / 10,
        );
      }

      this.anchor = next;
      this.lastDragPos = next;
      this.renderGizmo(next);
      this.callbacks.onDrag(next, this.activeAxis);
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    handler.setInputAction(() => {
      if (!this.activeAxis) return;
      const axis = this.activeAxis;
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
        this.callbacks.onDragEnd(finalPos, axis);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_UP);
  }

  destroy(): void {
    this.cancelDrag();
    if (this.removeCameraListener) {
      this.removeCameraListener();
      this.removeCameraListener = null;
    }
    if (this.removeMorphListener) {
      this.removeMorphListener();
      this.removeMorphListener = null;
    }
    if (this.handler) {
      this.handler.destroy();
      this.handler = null;
    }
    if (!this.viewer.isDestroyed()) {
      this.viewer.scene.primitives.remove(this.polylines);
      this.viewer.scene.primitives.remove(this.points);
      this.viewer.scene.primitives.remove(this.labels);
    }
  }
}
