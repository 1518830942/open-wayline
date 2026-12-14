import * as Cesium from 'cesium';
import type { CameraFrustum, GeoPoint3D } from '@open-wayline/core';
import type { EditorTheme } from '@open-wayline/sdk/protocol';

function toCar(p: GeoPoint3D): Cesium.Cartesian3 {
  return Cesium.Cartesian3.fromDegrees(p.lng, p.lat, p.alt);
}

/**
 * Clean-room Optical Camera FOV Frustum 3D Renderer for CesiumJS.
 * Uses persistent low-level `PolylineCollection` wireframe primitives + persistent
 * reusable polygon entities (zero `entities.removeAll()`) and short-circuits unchanged
 * frustum references.
 */
export class FovFrustumRenderer {
  private readonly viewer: Cesium.Viewer;
  private readonly dataSource: Cesium.CustomDataSource;
  private readonly polylines: Cesium.PolylineCollection;

  private readonly rayLines: Cesium.Polyline[] = [];
  private readonly farRectLine: Cesium.Polyline;
  private readonly nearRectLine: Cesium.Polyline;
  private readonly centerRayLine: Cesium.Polyline;
  private readonly footprintOutlineLine: Cesium.Polyline;
  private readonly faceEntities: Cesium.Entity[] = [];
  private readonly footprintEntity: Cesium.Entity;

  private readonly matsDark: {
    ray: Cesium.Material;
    far: Cesium.Material;
    near: Cesium.Material;
    center: Cesium.Material;
    footprint: Cesium.Material;
    faceProp: Cesium.ColorMaterialProperty;
    footprintFillProp: Cesium.ColorMaterialProperty;
  };
  private readonly matsLight: {
    ray: Cesium.Material;
    far: Cesium.Material;
    near: Cesium.Material;
    center: Cesium.Material;
    footprint: Cesium.Material;
    faceProp: Cesium.ColorMaterialProperty;
    footprintFillProp: Cesium.ColorMaterialProperty;
  };

  private theme: EditorTheme = 'dark';
  private visible = true;
  private lastFrustum: CameraFrustum | null = null;
  private lastRenderedFrustum: CameraFrustum | null | undefined = undefined;
  private lastRenderedTheme: EditorTheme | null = null;

  constructor(viewer: Cesium.Viewer, initialTheme: EditorTheme = 'dark') {
    this.viewer = viewer;
    this.theme = initialTheme;

    this.dataSource = new Cesium.CustomDataSource('openwayline-fov-frustum');
    void viewer.dataSources.add(this.dataSource);
    this.polylines = viewer.scene.primitives.add(new Cesium.PolylineCollection());

    const darkRay = Cesium.Color.fromCssColorString('#38bdf8');
    const darkFp = Cesium.Color.fromCssColorString('#f59e0b');
    this.matsDark = {
      ray: Cesium.Material.fromType('Color', { color: darkRay.withAlpha(0.9) }),
      far: Cesium.Material.fromType('Color', { color: darkRay }),
      near: Cesium.Material.fromType('Color', { color: darkRay.withAlpha(0.75) }),
      center: Cesium.Material.fromType('PolylineDash', {
        color: darkFp.withAlpha(0.95),
        dashLength: 10,
      }),
      footprint: Cesium.Material.fromType('Color', { color: darkFp }),
      faceProp: new Cesium.ColorMaterialProperty(darkRay.withAlpha(0.11)),
      footprintFillProp: new Cesium.ColorMaterialProperty(darkFp.withAlpha(0.22)),
    };

    const lightRay = Cesium.Color.fromCssColorString('#0369a1');
    const lightFace = Cesium.Color.fromCssColorString('#0284c7');
    const lightFp = Cesium.Color.fromCssColorString('#c2410c');
    this.matsLight = {
      ray: Cesium.Material.fromType('Color', { color: lightRay.withAlpha(0.9) }),
      far: Cesium.Material.fromType('Color', { color: lightRay }),
      near: Cesium.Material.fromType('Color', { color: lightRay.withAlpha(0.75) }),
      center: Cesium.Material.fromType('PolylineDash', {
        color: lightFp.withAlpha(0.95),
        dashLength: 10,
      }),
      footprint: Cesium.Material.fromType('Color', { color: lightFp }),
      faceProp: new Cesium.ColorMaterialProperty(lightFace.withAlpha(0.14)),
      footprintFillProp: new Cesium.ColorMaterialProperty(lightFp.withAlpha(0.24)),
    };

    const p0 = Cesium.Cartesian3.fromDegrees(0, 0, 0);
    const p1 = Cesium.Cartesian3.fromDegrees(0.0001, 0, 1);
    const p2 = Cesium.Cartesian3.fromDegrees(0, 0.0001, 1);
    const defaultTri = new Cesium.PolygonHierarchy([p0, p1, p2]);

    for (let i = 0; i < 4; i += 1) {
      this.rayLines.push(
        this.polylines.add({
          show: false,
          positions: [p0, p1],
          width: 1.6,
          material: this.matsDark.ray,
        }),
      );
      this.faceEntities.push(
        this.dataSource.entities.add({
          id: `fov-face-${i}`,
          show: false,
          polygon: {
            hierarchy: defaultTri,
            perPositionHeight: true,
            material: this.matsDark.faceProp,
          },
        }),
      );
    }

    this.farRectLine = this.polylines.add({
      show: false,
      positions: [p0, p1, p2, p0],
      width: 2.0,
      material: this.matsDark.far,
    });
    this.nearRectLine = this.polylines.add({
      show: false,
      positions: [p0, p1, p2, p0],
      width: 1.4,
      material: this.matsDark.near,
    });
    this.centerRayLine = this.polylines.add({
      show: false,
      positions: [p0, p1],
      width: 1.8,
      material: this.matsDark.center,
    });
    this.footprintOutlineLine = this.polylines.add({
      show: false,
      positions: [p0, p1, p2, p0],
      width: 2.0,
      material: this.matsDark.footprint,
    });
    this.footprintEntity = this.dataSource.entities.add({
      id: 'fov-ground-footprint',
      show: false,
      polygon: {
        hierarchy: defaultTri,
        perPositionHeight: true,
        material: this.matsDark.footprintFillProp,
      },
    });
  }

  private requestRender(): void {
    if (!this.viewer.isDestroyed()) {
      this.viewer.scene.requestRender();
    }
  }

  private hideGeometry(): void {
    for (let i = 0; i < 4; i += 1) {
      this.rayLines[i]!.show = false;
      this.faceEntities[i]!.show = false;
    }
    this.farRectLine.show = false;
    this.nearRectLine.show = false;
    this.centerRayLine.show = false;
    this.footprintOutlineLine.show = false;
    this.footprintEntity.show = false;
  }

  setTheme(theme: EditorTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    if (this.lastFrustum) {
      this.render(this.lastFrustum);
    } else {
      this.requestRender();
    }
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.dataSource.show = visible;
    this.polylines.show = visible;
    this.requestRender();
  }

  render(frustum: CameraFrustum | null): void {
    this.lastFrustum = frustum;
    if (frustum === this.lastRenderedFrustum && this.theme === this.lastRenderedTheme) {
      return;
    }
    this.lastRenderedFrustum = frustum;
    this.lastRenderedTheme = this.theme;

    if (!frustum) {
      this.hideGeometry();
      this.requestRender();
      return;
    }

    const isLight = this.theme === 'light';
    const mats = isLight ? this.matsLight : this.matsDark;
    const origin = toCar(frustum.origin);
    const far = frustum.farCorners.map(toCar);
    const near = frustum.nearCorners.map(toCar);

    this.dataSource.entities.suspendEvents();
    try {
      for (let i = 0; i < 4; i += 1) {
        const ray = this.rayLines[i]!;
        ray.positions = [origin, far[i]!];
        ray.width = isLight ? 2.0 : 1.6;
        ray.material = mats.ray;
        ray.show = true;

        const nextIdx = (i + 1) % 4;
        const face = this.faceEntities[i]!;
        if (face.polygon) {
          face.polygon.hierarchy = new Cesium.ConstantProperty(
            new Cesium.PolygonHierarchy([origin, far[i]!, far[nextIdx]!]),
          );
          face.polygon.material = mats.faceProp;
        }
        face.show = true;
      }

      this.farRectLine.positions = [far[0]!, far[1]!, far[2]!, far[3]!, far[0]!];
      this.farRectLine.width = isLight ? 2.4 : 2.0;
      this.farRectLine.material = mats.far;
      this.farRectLine.show = true;

      this.nearRectLine.positions = [near[0]!, near[1]!, near[2]!, near[3]!, near[0]!];
      this.nearRectLine.material = mats.near;
      this.nearRectLine.show = true;

      if (frustum.centerRayGroundHit) {
        this.centerRayLine.positions = [origin, toCar(frustum.centerRayGroundHit)];
        this.centerRayLine.material = mats.center;
        this.centerRayLine.show = true;
      } else {
        this.centerRayLine.show = false;
      }

      if (frustum.groundFootprint.length >= 3) {
        const fpCar = frustum.groundFootprint.map((p) =>
          Cesium.Cartesian3.fromDegrees(p.lng, p.lat, Math.max(0.8, p.alt + 0.8)),
        );
        if (this.footprintEntity.polygon) {
          this.footprintEntity.polygon.hierarchy = new Cesium.ConstantProperty(
            new Cesium.PolygonHierarchy(fpCar),
          );
          this.footprintEntity.polygon.material = mats.footprintFillProp;
        }
        this.footprintEntity.show = true;

        this.footprintOutlineLine.positions = [...fpCar, fpCar[0]!];
        this.footprintOutlineLine.material = mats.footprint;
        this.footprintOutlineLine.show = true;
      } else {
        this.footprintEntity.show = false;
        this.footprintOutlineLine.show = false;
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
