import * as Cesium from 'cesium';
import type { GeoPoint3D } from '@open-wayline/core';

export type EnuAxis = 'east' | 'north' | 'up';
export interface EnuGizmoCallbacks {
  onDragStart?: (axis: EnuAxis) => void;
  onDrag: (nextPos: GeoPoint3D, axis: EnuAxis) => void;
  onDragEnd: (nextPos: GeoPoint3D, axis: EnuAxis) => void;
  onDragCancel?: () => void;
}

const AXES: readonly [EnuAxis, string, string][] = [
  ['east', '#ef4444', 'E'],
  ['north', '#22c55e', 'N'],
  ['up', '#0284c7', 'U'],
];
const METERS_PER_DEG_LAT = 111_320;
const MIN_AXIS_PROJ_PX = 12;
const MAX_UP_DRAG_DELTA_M = 400;
const MAX_HORIZ_DRAG_DELTA_M = 20_000;

const isFiniteGeo = (pos: GeoPoint3D | null | undefined): pos is GeoPoint3D =>
  Boolean(pos && Number.isFinite(pos.lng) && Number.isFinite(pos.lat) && Number.isFinite(pos.alt));
const clampLat = (lat: number): number => Math.max(-89.9999, Math.min(89.9999, lat));
const wrapLng = (lng: number): number => {
  const w = ((((lng + 180) % 360) + 360) % 360) - 180;
  return w === -180 && lng > 0 ? 180 : w;
};

interface AxisPrim {
  shaft: Cesium.Polyline; handle: Cesium.PointPrimitive; label: Cesium.Label;
  color: Cesium.Color; arrowMat: Cesium.Material;
}
interface DragState {
  axis: EnuAxis; startAnchor: GeoPoint3D; startMouse: Cesium.Cartesian2;
  screenUnit: { x: number; y: number }; pxPerMeter: number; lastPos: GeoPoint3D;
}

/** Procedural 3D ENU Manipulation Gizmo backed by persistent primitive collections. */
export class EnuGizmoController {
  private readonly polylines: Cesium.PolylineCollection;
  private readonly points: Cesium.PointPrimitiveCollection;
  private readonly labels: Cesium.LabelCollection;
  private readonly dropLine: Cesium.Polyline;
  private readonly activeArrowMat: Cesium.Material;
  private readonly axisPrims = {} as Record<EnuAxis, AxisPrim>;
  private readonly unsubs: Array<() => void> = [];
  private handler: Cesium.ScreenSpaceEventHandler | null = null;
  private anchor: GeoPoint3D | null = null;
  private visible = true;
  private allowedAxes: EnuAxis[] = ['east', 'north', 'up'];
  private drag: DragState | null = null;

  constructor(private readonly viewer: Cesium.Viewer, private readonly callbacks: EnuGizmoCallbacks) {
    const sp = viewer.scene.primitives;
    this.polylines = sp.add(new Cesium.PolylineCollection());
    this.points = sp.add(new Cesium.PointPrimitiveCollection());
    this.labels = sp.add(new Cesium.LabelCollection());

    const [zeroA, zeroB] = [Cesium.Cartesian3.fromDegrees(0, 0, 0), Cesium.Cartesian3.fromDegrees(0, 0, 1)];
    this.dropLine = this.polylines.add({
      show: false, positions: [zeroA, zeroB], width: 1.5,
      material: Cesium.Material.fromType('PolylineDash', { color: Cesium.Color.fromCssColorString('#64748b').withAlpha(0.8), dashLength: 8 }),
    });
    this.activeArrowMat = Cesium.Material.fromType('PolylineArrow', { color: Cesium.Color.YELLOW });
    const outline = Cesium.Color.fromCssColorString('#090e17');
    const offset = new Cesium.Cartesian2(0, -16);

    for (const [axis, hex, text] of AXES) {
      const color = Cesium.Color.fromCssColorString(hex);
      const arrowMat = Cesium.Material.fromType('PolylineArrow', { color });
      const handleId = { id: `enu-handle:${axis}` };
      this.axisPrims[axis] = {
        shaft: this.polylines.add({ show: false, positions: [zeroA, zeroB], width: 8, material: arrowMat, id: { id: `enu-shaft:${axis}` } }),
        handle: this.points.add({ show: false, position: zeroB, pixelSize: 12, color, outlineColor: Cesium.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY, id: handleId }),
        label: this.labels.add({ show: false, position: zeroB, text, font: '700 11px Inter, sans-serif', fillColor: Cesium.Color.WHITE, outlineColor: outline, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE, pixelOffset: offset, disableDepthTestDistance: Number.POSITIVE_INFINITY, id: handleId }),
        color, arrowMat,
      };
    }

    this.bindInputHandlers();
    const onViewChanged = () => { if (this.visible && this.anchor && this.allowedAxes.length > 0 && !this.drag) this.renderGizmo(this.anchor); };
    this.unsubs.push(viewer.camera.moveEnd.addEventListener(onViewChanged), viewer.scene.morphComplete.addEventListener(onViewChanged));
  }

  private requestRender(): void { if (!this.viewer.isDestroyed()) this.viewer.scene.requestRender(); }
  private getEffectiveAxes(): EnuAxis[] {
    return this.viewer.scene.mode === Cesium.SceneMode.SCENE2D ? this.allowedAxes.filter((a) => a !== 'up') : this.allowedAxes;
  }
  private hideAllPrimitives(): void {
    this.dropLine.show = false;
    for (const [axis] of AXES) {
      const p = this.axisPrims[axis];
      p.shaft.show = p.handle.show = p.label.show = false;
    }
    this.requestRender();
  }
  private syncRenderOrHide(): void {
    this.visible && this.anchor && this.allowedAxes.length > 0 ? this.renderGizmo(this.anchor) : this.hideAllPrimitives();
  }

  setAllowedAxes(axes: EnuAxis[]): void {
    if (axes.length === this.allowedAxes.length && axes.every((a, i) => a === this.allowedAxes[i])) return;
    this.allowedAxes = [...axes];
    if (this.allowedAxes.length === 0 || (this.drag && !this.allowedAxes.includes(this.drag.axis))) this.cancelDrag();
    this.syncRenderOrHide();
  }
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) this.cancelDrag();
    this.syncRenderOrHide();
  }
  setAnchor(pos: GeoPoint3D | null): void {
    this.anchor = isFiniteGeo(pos) ? { lng: wrapLng(pos.lng), lat: clampLat(pos.lat), alt: pos.alt } : null;
    if (!this.anchor || !this.visible || this.allowedAxes.length === 0) this.cancelDrag();
    this.syncRenderOrHide();
  }
  isDragging(): boolean { return this.drag !== null; }

  cancelDrag(): boolean {
    if (!this.drag) return false;
    this.drag = null;
    this.viewer.scene.screenSpaceCameraController.enableInputs = true;
    this.visible && this.anchor && this.allowedAxes.length > 0 ? this.renderGizmo(this.anchor) : this.requestRender();
    this.callbacks.onDragCancel?.();
    return true;
  }

  private getArmLengthMeters(originCar: Cesium.Cartesian3): number {
    if (this.viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      const f = this.viewer.camera.frustum;
      const w =
        f instanceof Cesium.OrthographicOffCenterFrustum && typeof f.right === 'number' && typeof f.left === 'number'
          ? Math.abs(f.right - f.left)
          : f instanceof Cesium.OrthographicFrustum && typeof f.width === 'number'
            ? f.width
            : NaN;
      if (Number.isFinite(w) && w > 0) return Math.max(6, Math.min(120, w * 0.085));
    }
    return Math.max(8, Math.min(48, Cesium.Cartesian3.distance(this.viewer.camera.positionWC, originCar) * 0.13));
  }

  private enuEndpoint(enu: Cesium.Matrix4, axis: EnuAxis, len: number): Cesium.Cartesian3 {
    return Cesium.Matrix4.multiplyByPoint(
      enu, new Cesium.Cartesian3(axis === 'east' ? len : 0, axis === 'north' ? len : 0, axis === 'up' ? len : 0), new Cesium.Cartesian3(),
    );
  }

  private renderGizmo(origin: GeoPoint3D): void {
    const axes = this.getEffectiveAxes();
    if (axes.length === 0 || !this.visible || !isFiniteGeo(origin)) return this.hideAllPrimitives();
    const originCar = Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, origin.alt);
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(originCar);
    const armLen = this.getArmLengthMeters(originCar);

    this.dropLine.show = this.viewer.scene.mode !== Cesium.SceneMode.SCENE2D && Math.abs(origin.alt) > 0.05;
    if (this.dropLine.show) this.dropLine.positions = [Cesium.Cartesian3.fromDegrees(origin.lng, origin.lat, 0), originCar];

    for (const [axis] of AXES) {
      const p = this.axisPrims[axis];
      const enabled = axes.includes(axis);
      p.shaft.show = p.handle.show = p.label.show = enabled;
      if (!enabled) continue;
      const tip = this.enuEndpoint(enu, axis, armLen);
      const active = this.drag?.axis === axis;
      p.shaft.positions = [originCar, tip];
      p.shaft.width = active ? 10 : 8;
      p.shaft.material = active ? this.activeArrowMat : p.arrowMat;
      p.handle.position = p.label.position = tip;
      p.handle.pixelSize = active ? 15 : 12;
      p.handle.color = active ? Cesium.Color.YELLOW : p.color;
    }
    this.requestRender();
  }

  private extractAxisFromPickList(picks: unknown[]): EnuAxis | null {
    const effective = this.getEffectiveAxes();
    let fallback: EnuAxis | null = null;
    for (const picked of picks) {
      const id = picked && typeof picked === 'object' ? ((picked as { id?: { id?: string } }).id?.id ?? '') : '';
      const m = /^enu-(handle|shaft):(east|north|up)$/.exec(id);
      if (!m || !effective.includes(m[2] as EnuAxis)) continue;
      if (m[1] === 'handle') return m[2] as EnuAxis;
      fallback ??= m[2] as EnuAxis;
    }
    return fallback;
  }

  private bindInputHandlers(): void {
    const h = (this.handler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas));
    h.setInputAction((ev: { position: Cesium.Cartesian2 }) => {
      if (!this.visible || !this.anchor || this.allowedAxes.length === 0) return;
      const axis = this.extractAxisFromPickList(this.viewer.scene.drillPick(ev.position, 10));
      if (!axis) return;
      const originCar = Cesium.Cartesian3.fromDegrees(this.anchor.lng, this.anchor.lat, this.anchor.alt);
      const armLen = this.getArmLengthMeters(originCar);
      const tipCar = this.enuEndpoint(Cesium.Transforms.eastNorthUpToFixedFrame(originCar), axis, armLen);
      const s0 = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, originCar);
      const s1 = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, tipCar);
      if (!s0 || !s1) return;
      const [dx, dy] = [s1.x - s0.x, s1.y - s0.y];
      const pxLen = Math.hypot(dx, dy);
      if (!Number.isFinite(pxLen) || pxLen < MIN_AXIS_PROJ_PX || !Number.isFinite(armLen) || armLen <= 0) return;

      this.drag = {
        axis, startAnchor: { ...this.anchor }, startMouse: ev.position.clone(),
        screenUnit: { x: dx / pxLen, y: dy / pxLen }, pxPerMeter: pxLen / armLen, lastPos: { ...this.anchor },
      };
      this.viewer.scene.screenSpaceCameraController.enableInputs = false;
      this.callbacks.onDragStart?.(axis);
      this.renderGizmo(this.anchor);
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN);

    h.setInputAction((ev: { endPosition: Cesium.Cartesian2 }) => {
      const d = this.drag;
      if (!d) return;
      const projPx = (ev.endPosition.x - d.startMouse.x) * d.screenUnit.x + (ev.endPosition.y - d.startMouse.y) * d.screenUnit.y;
      if (!Number.isFinite(projPx)) return;
      const rawDeltaM = projPx / Math.max(d.pxPerMeter, 0.05);
      const next: GeoPoint3D = { ...d.startAnchor };
      if (d.axis === 'east') {
        const deltaM = Math.max(-MAX_HORIZ_DRAG_DELTA_M, Math.min(MAX_HORIZ_DRAG_DELTA_M, rawDeltaM));
        next.lng = wrapLng(d.startAnchor.lng + deltaM / (METERS_PER_DEG_LAT * Math.max(0.05, Math.cos((d.startAnchor.lat * Math.PI) / 180))));
      } else if (d.axis === 'north') {
        const deltaM = Math.max(-MAX_HORIZ_DRAG_DELTA_M, Math.min(MAX_HORIZ_DRAG_DELTA_M, rawDeltaM));
        next.lat = clampLat(d.startAnchor.lat + deltaM / METERS_PER_DEG_LAT);
      } else {
        const deltaM = Math.max(-MAX_UP_DRAG_DELTA_M, Math.min(MAX_UP_DRAG_DELTA_M, rawDeltaM));
        next.alt = Math.max(2, Math.min(9000, Math.round((d.startAnchor.alt + deltaM) * 10) / 10));
      }
      this.anchor = d.lastPos = next;
      this.renderGizmo(next);
      this.callbacks.onDrag(next, d.axis);
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    h.setInputAction(() => {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      this.viewer.scene.screenSpaceCameraController.enableInputs = true;
      if (this.anchor) this.renderGizmo(this.anchor);
      this.callbacks.onDragEnd(d.lastPos, d.axis);
    }, Cesium.ScreenSpaceEventType.LEFT_UP);
  }

  destroy(): void {
    this.cancelDrag();
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    this.handler?.destroy();
    this.handler = null;
    if (!this.viewer.isDestroyed()) {
      for (const c of [this.polylines, this.points, this.labels]) this.viewer.scene.primitives.remove(c);
    }
  }
}
