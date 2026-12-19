import { degToRad, enuToWgs84, radToDeg } from './geodesy.js';
import type { CameraFrustum, CameraSpec, EnuPoint, GeoPoint3D } from './types.js';

const clampMin = (v: number | undefined, min: number, fb: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(min, v) : fb;

const sensorDimMm = (v: number): number => clampMin(v, 0.1, 0.1);

const effFocalMm = (camera: CameraSpec, zoom = 1): number =>
  Math.max(0.5, clampMin(camera.focalLengthMm, 0.5, 0.5) * clampMin(zoom, 1, 1));

const pixelPitchMm = (camera: CameraSpec): number =>
  Math.max(
    1e-6,
    sensorDimMm(camera.sensorWidthMm) / clampMin(camera.imageWidthPx, 1, 1),
    sensorDimMm(camera.sensorHeightMm) / clampMin(camera.imageHeightPx, 1, 1),
  );

export const computeGsdCm = (distanceM: number, camera: CameraSpec, zoomRatio = 1): number =>
  (pixelPitchMm(camera) / effFocalMm(camera, zoomRatio)) * clampMin(distanceM, 0.1, 0.1) * 100;

export const computeAltitudeForGsd = (targetGsdCm: number, camera: CameraSpec, zoomRatio = 1): number =>
  ((clampMin(targetGsdCm, 0.05, 0.05) / 100) * effFocalMm(camera, zoomRatio)) / pixelPitchMm(camera);

export interface FootprintDimensions { widthM: number; heightM: number; hfovDeg: number; vfovDeg: number }

export function computeCameraFootprintSize(distanceM: number, camera: CameraSpec, zoomRatio = 1): FootprintDimensions {
  const safeDist = clampMin(distanceM, 0.1, 0.1);
  const f = effFocalMm(camera, zoomRatio);
  const halfTanH = sensorDimMm(camera.sensorWidthMm) / (2 * f);
  const halfTanV = sensorDimMm(camera.sensorHeightMm) / (2 * f);
  return {
    widthM: 2 * safeDist * halfTanH,
    heightM: 2 * safeDist * halfTanV,
    hfovDeg: radToDeg(2 * Math.atan(halfTanH)),
    vfovDeg: radToDeg(2 * Math.atan(halfTanV)),
  };
}

export interface ComputeFrustumOptions {
  rollDeg?: number;
  zoomRatio?: number;
  nearDistanceM?: number;
  farDistanceM?: number;
  groundElevationM?: number;
}

const norm3 = (e: number, n: number, u: number): EnuPoint => {
  const len = Math.hypot(e, n, u);
  return !Number.isFinite(len) || len < 1e-12
    ? { east: 0, north: 1, up: 0 }
    : { east: e / len, north: n / len, up: u / len };
};

const CORNER_SIGNS: ReadonlyArray<readonly [number, number]> = [[-1, 1], [1, 1], [1, -1], [-1, -1]];

export function computeCameraFrustum(
  origin: GeoPoint3D,
  yawDeg: number,
  pitchDeg: number,
  camera: CameraSpec,
  options?: ComputeFrustumOptions,
): CameraFrustum {
  const rollDeg = options?.rollDeg !== undefined && Number.isFinite(options.rollDeg) ? options.rollDeg : 0;
  const zoomRatio = clampMin(options?.zoomRatio, 1, 1);
  const groundElevationM =
    options?.groundElevationM !== undefined && Number.isFinite(options.groundElevationM) ? options.groundElevationM : 0;
  const rawHag = origin.alt - groundElevationM;
  const hag = Number.isFinite(rawHag) ? Math.max(1, rawHag) : 1;
  const nearDistanceM = clampMin(options?.nearDistanceM, 0.1, Math.min(3, hag * 0.1));
  const farDistanceM = Math.max(
    nearDistanceM + 0.1,
    clampMin(options?.farDistanceM, 0.5, Math.max(20, Math.min(400, hag * 1.8))),
  );

  const f = effFocalMm(camera, zoomRatio);
  const halfTanH = sensorDimMm(camera.sensorWidthMm) / (2 * f);
  const halfTanV = sensorDimMm(camera.sensorHeightMm) / (2 * f);
  const yaw = degToRad(yawDeg), pitch = degToRad(pitchDeg), roll = degToRad(rollDeg);
  const sY = Math.sin(yaw), cY = Math.cos(yaw);
  const sP = Math.sin(pitch), cP = Math.cos(pitch);
  const sR = Math.sin(roll), cR = Math.cos(roll);

  const fwd = norm3(sY * cP, cY * cP, sP);
  const up0 = norm3(-sY * sP, -cY * sP, cP);
  const right = norm3(cY * cR - up0.east * sR, -sY * cR - up0.north * sR, -up0.up * sR);
  const up = norm3(cY * sR + up0.east * cR, -sY * sR + up0.north * cR, up0.up * cR);

  const cornerDirs = CORNER_SIGNS.map(([sx, sy]) =>
    norm3(
      fwd.east + right.east * sx * halfTanH + up.east * sy * halfTanV,
      fwd.north + right.north * sx * halfTanH + up.north * sy * halfTanV,
      fwd.up + right.up * sx * halfTanH + up.up * sy * halfTanV,
    ),
  );

  const projectAt = (d: EnuPoint, dist: number): GeoPoint3D => {
    const dot = d.east * fwd.east + d.north * fwd.north + d.up * fwd.up;
    const len = dist / Math.max(0.1, Number.isFinite(dot) ? dot : 0.1);
    return enuToWgs84({ east: d.east * len, north: d.north * len, up: d.up * len }, origin);
  };

  const groundDz = groundElevationM - origin.alt;
  const maxGroundRayM = Math.max(farDistanceM * 3, hag * 12);
  const hitGround = (d: EnuPoint): GeoPoint3D | undefined => {
    if (!Number.isFinite(groundDz) || !Number.isFinite(d.east) || !Number.isFinite(d.north) || !Number.isFinite(d.up)) {
      return undefined;
    }
    if (groundDz >= 0 || d.up >= -1e-3) return undefined;
    const t = groundDz / d.up;
    if (!Number.isFinite(t) || t <= 0 || t > maxGroundRayM) return undefined;
    const hit = enuToWgs84({ east: d.east * t, north: d.north * t, up: groundDz }, origin);
    if (!Number.isFinite(hit.lng) || !Number.isFinite(hit.lat)) return undefined;
    return { lng: hit.lng, lat: hit.lat, alt: groundElevationM };
  };

  const groundFootprint = cornerDirs.map(hitGround).filter((p): p is GeoPoint3D => p !== undefined);
  const centerRayGroundHit = hitGround(fwd);

  return {
    origin, yawDeg, pitchDeg, rollDeg,
    hfovDeg: Number(radToDeg(2 * Math.atan(halfTanH)).toFixed(2)),
    vfovDeg: Number(radToDeg(2 * Math.atan(halfTanV)).toFixed(2)),
    nearDistanceM, farDistanceM,
    nearCorners: cornerDirs.map((d) => projectAt(d, nearDistanceM)) as CameraFrustum['nearCorners'],
    farCorners: cornerDirs.map((d) => projectAt(d, farDistanceM)) as CameraFrustum['farCorners'],
    groundFootprint,
    centerRayGroundHit,
    gsdCm: centerRayGroundHit && fwd.up < -1e-3
      ? Number(computeGsdCm(Math.abs(groundDz / fwd.up), camera, zoomRatio).toFixed(3))
      : undefined,
  };
}
