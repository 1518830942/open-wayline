import * as Cesium from 'cesium';
import type { CameraFrustum, GeoPoint3D } from '@open-wayline/core';

function toCar(p: GeoPoint3D): Cesium.Cartesian3 {
  return Cesium.Cartesian3.fromDegrees(p.lng, p.lat, p.alt);
}

/**
 * Clean-room Optical Camera FOV Frustum 3D Renderer for CesiumJS.
 * Visualizes the camera pyramid wireframe, translucent side panels, sightline,
 * and ground/building footprint computed by `@open-wayline/core`.
 */
export class FovFrustumRenderer {
  private readonly viewer: Cesium.Viewer;
  private readonly dataSource: Cesium.CustomDataSource;

  constructor(viewer: Cesium.Viewer) {
    this.viewer = viewer;
    this.dataSource = new Cesium.CustomDataSource('openwayline-fov-frustum');
    void viewer.dataSources.add(this.dataSource);
  }

  setVisible(visible: boolean): void {
    this.dataSource.show = visible;
  }

  render(frustum: CameraFrustum | null): void {
    this.dataSource.entities.removeAll();
    if (!frustum) return;

    const origin = toCar(frustum.origin);
    const far = frustum.farCorners.map(toCar);
    const near = frustum.nearCorners.map(toCar);
    const rayColor = Cesium.Color.fromCssColorString('#38bdf8');
    const faceColor = Cesium.Color.fromCssColorString('#38bdf8').withAlpha(0.11);
    const footprintColor = Cesium.Color.fromCssColorString('#f59e0b');

    // 4 pyramid corner rays from camera origin to far corners
    for (let i = 0; i < 4; i += 1) {
      this.dataSource.entities.add({
        id: `fov-ray-${i}`,
        polyline: {
          positions: [origin, far[i]!],
          width: 1.6,
          material: rayColor.withAlpha(0.85),
        },
      });

      // Translucent side triangle
      const nextIdx = (i + 1) % 4;
      this.dataSource.entities.add({
        id: `fov-face-${i}`,
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy([origin, far[i]!, far[nextIdx]!]),
          perPositionHeight: true,
          material: faceColor,
        },
      });
    }

    // Far plane outline rectangle
    this.dataSource.entities.add({
      id: 'fov-far-rect',
      polyline: {
        positions: [far[0]!, far[1]!, far[2]!, far[3]!, far[0]!],
        width: 2,
        material: rayColor,
      },
    });

    // Near plane outline rectangle
    this.dataSource.entities.add({
      id: 'fov-near-rect',
      polyline: {
        positions: [near[0]!, near[1]!, near[2]!, near[3]!, near[0]!],
        width: 1.2,
        material: rayColor.withAlpha(0.6),
      },
    });

    // Center optical sightline
    if (frustum.centerRayGroundHit) {
      this.dataSource.entities.add({
        id: 'fov-center-ray',
        polyline: {
          positions: [origin, toCar(frustum.centerRayGroundHit)],
          width: 1.5,
          material: new Cesium.PolylineDashMaterialProperty({
            color: footprintColor.withAlpha(0.9),
            dashLength: 10,
          }),
        },
      });
    }

    // Ground/surface footprint polygon
    if (frustum.groundFootprint.length >= 3) {
      const fpCar = frustum.groundFootprint.map((p) =>
        Cesium.Cartesian3.fromDegrees(p.lng, p.lat, Math.max(0.8, p.alt + 0.8)),
      );
      this.dataSource.entities.add({
        id: 'fov-ground-footprint',
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(fpCar),
          perPositionHeight: true,
          material: footprintColor.withAlpha(0.22),
          outline: true,
          outlineColor: footprintColor,
          outlineWidth: 2,
        },
      });
    }
  }

  destroy(): void {
    this.viewer.dataSources.remove(this.dataSource, true);
  }
}
