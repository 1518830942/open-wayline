import * as Cesium from 'cesium';
import type { CameraFrustum, GeoPoint3D } from '@open-wayline/core';
import type { EditorTheme } from '@open-wayline/sdk/protocol';

interface FrustumMaterials {
  ray: Cesium.Material; far: Cesium.Material; near: Cesium.Material; center: Cesium.Material;
  footprint: Cesium.Material; faceProp: Cesium.ColorMaterialProperty; footprintFillProp: Cesium.ColorMaterialProperty;
}

const toCar = (p: GeoPoint3D): Cesium.Cartesian3 => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, p.alt);
const normalizeTheme = (t: EditorTheme): EditorTheme => (t === 'light' ? 'light' : 'dark');

function buildMats(rayHex: string, faceHex: string, fpHex: string, faceA: number, fpA: number): FrustumMaterials {
  const ray = Cesium.Color.fromCssColorString(rayHex);
  const fp = Cesium.Color.fromCssColorString(fpHex);
  return {
    ray: Cesium.Material.fromType('Color', { color: ray.withAlpha(0.9) }),
    far: Cesium.Material.fromType('Color', { color: ray }),
    near: Cesium.Material.fromType('Color', { color: ray.withAlpha(0.75) }),
    center: Cesium.Material.fromType('PolylineDash', { color: fp.withAlpha(0.95), dashLength: 10 }),
    footprint: Cesium.Material.fromType('Color', { color: fp }),
    faceProp: new Cesium.ColorMaterialProperty(Cesium.Color.fromCssColorString(faceHex).withAlpha(faceA)),
    footprintFillProp: new Cesium.ColorMaterialProperty(fp.withAlpha(fpA)),
  };
}

function setLine(line: Cesium.Polyline, positions: Cesium.Cartesian3[], material: Cesium.Material, width?: number): void {
  line.positions = positions;
  line.material = material;
  if (width !== undefined) line.width = width;
  line.show = true;
}

function setPoly(entity: Cesium.Entity, positions: Cesium.Cartesian3[], material: Cesium.ColorMaterialProperty): void {
  if (entity.polygon) {
    entity.polygon.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(positions));
    entity.polygon.material = material;
  }
  entity.show = true;
}

/** Persistent-primitive Optical Camera FOV Frustum 3D Renderer (zero `entities.removeAll()`). */
export class FovFrustumRenderer {
  private readonly dataSource: Cesium.CustomDataSource;
  private readonly polylines: Cesium.PolylineCollection;
  private readonly allLines: Cesium.Polyline[] = [];
  private readonly faceEntities: Cesium.Entity[] = [];
  private readonly footprintEntity: Cesium.Entity;
  private readonly mats: Record<EditorTheme, FrustumMaterials>;
  private theme: EditorTheme;
  private visible = true;
  private lastFrustum: CameraFrustum | null = null;
  private lastRenderedFrustum: CameraFrustum | null | undefined;
  private lastRenderedTheme: EditorTheme | null = null;

  constructor(private readonly viewer: Cesium.Viewer, theme: EditorTheme = 'dark') {
    this.theme = normalizeTheme(theme);
    this.dataSource = new Cesium.CustomDataSource('openwayline-fov-frustum');
    void viewer.dataSources.add(this.dataSource);
    this.polylines = viewer.scene.primitives.add(new Cesium.PolylineCollection());
    this.mats = {
      dark: buildMats('#38bdf8', '#38bdf8', '#f59e0b', 0.11, 0.22),
      light: buildMats('#0369a1', '#0284c7', '#c2410c', 0.14, 0.24),
    };

    const [p0, p1, p2] = [Cesium.Cartesian3.fromDegrees(0, 0, 0), Cesium.Cartesian3.fromDegrees(0.0001, 0, 1), Cesium.Cartesian3.fromDegrees(0, 0.0001, 1)];
    const tri = new Cesium.PolygonHierarchy([p0, p1, p2]);
    const addLine = (positions: Cesium.Cartesian3[], width: number, material: Cesium.Material) =>
      this.allLines.push(this.polylines.add({ show: false, positions, width, material }));
    const addPoly = (id: string, material: Cesium.ColorMaterialProperty) =>
      this.dataSource.entities.add({ id, show: false, polygon: { hierarchy: tri, perPositionHeight: true, material } });

    for (let i = 0; i < 4; i += 1) {
      addLine([p0, p1], 1.6, this.mats.dark.ray);
      this.faceEntities.push(addPoly(`fov-face-${i}`, this.mats.dark.faceProp));
    }
    addLine([p0, p1, p2, p0], 2.0, this.mats.dark.far);
    addLine([p0, p1, p2, p0], 1.4, this.mats.dark.near);
    addLine([p0, p1], 1.8, this.mats.dark.center);
    addLine([p0, p1, p2, p0], 2.0, this.mats.dark.footprint);
    this.footprintEntity = addPoly('fov-ground-footprint', this.mats.dark.footprintFillProp);
  }

  private requestRender(): void { if (!this.viewer.isDestroyed()) this.viewer.scene.requestRender(); }
  private hideGeometry(): void {
    for (const l of this.allLines) l.show = false;
    for (const e of this.faceEntities) e.show = false;
    this.footprintEntity.show = false;
  }

  setTheme(theme: EditorTheme): void {
    const next = normalizeTheme(theme);
    if (this.theme === next) return;
    this.theme = next;
    this.lastFrustum ? this.render(this.lastFrustum) : this.requestRender();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = this.dataSource.show = this.polylines.show = visible;
    this.requestRender();
  }

  render(frustum: CameraFrustum | null): void {
    this.lastFrustum = frustum;
    const safeTheme = normalizeTheme(this.theme);
    if (frustum === this.lastRenderedFrustum && safeTheme === this.lastRenderedTheme) return;
    this.lastRenderedFrustum = frustum;
    this.lastRenderedTheme = safeTheme;
    if (!frustum) { this.hideGeometry(); return this.requestRender(); }

    const isLight = safeTheme === 'light';
    const m = this.mats[safeTheme];
    const origin = toCar(frustum.origin);
    const far = frustum.farCorners.map(toCar);
    const near = frustum.nearCorners.map(toCar);

    this.dataSource.entities.suspendEvents();
    try {
      for (let i = 0; i < 4; i += 1) {
        setLine(this.allLines[i]!, [origin, far[i]!], m.ray, isLight ? 2.0 : 1.6);
        setPoly(this.faceEntities[i]!, [origin, far[i]!, far[(i + 1) % 4]!], m.faceProp);
      }
      setLine(this.allLines[4]!, [...far, far[0]!], m.far, isLight ? 2.4 : 2.0);
      setLine(this.allLines[5]!, [...near, near[0]!], m.near);
      frustum.centerRayGroundHit
        ? setLine(this.allLines[6]!, [origin, toCar(frustum.centerRayGroundHit)], m.center)
        : (this.allLines[6]!.show = false);
      if (frustum.groundFootprint.length >= 3) {
        const fpCar = frustum.groundFootprint.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, Math.max(0.8, p.alt + 0.8)));
        setPoly(this.footprintEntity, fpCar, m.footprintFillProp);
        setLine(this.allLines[7]!, [...fpCar, fpCar[0]!], m.footprint);
      } else {
        this.footprintEntity.show = this.allLines[7]!.show = false;
      }
    } finally {
      this.dataSource.entities.resumeEvents();
    }
    this.requestRender();
  }

  destroy(): void {
    if (!this.viewer.isDestroyed()) {
      this.viewer.scene.primitives.remove(this.polylines);
      this.viewer.dataSources.remove(this.dataSource, true);
    }
  }
}
