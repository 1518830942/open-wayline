import { degToRad, enuToWgs84, radToDeg } from './geodesy.js';
import type {
  CameraFrustum,
  CameraSpec,
  EnuPoint,
  GeoPoint3D,
} from './types.js';

/**
 * Computes Ground Sample Distance (GSD) in cm/pixel at a given standoff/altitude distance.
 */
export function computeGsdCm(
  distanceM: number,
  camera: CameraSpec,
  zoomRatio = 1,
): number {
  const safeDist = Math.max(0.1, distanceM);
  const effFocalMm = Math.max(0.5, camera.focalLengthMm * Math.max(1, zoomRatio));
  const pixelPitchW = camera.sensorWidthMm / Math.max(1, camera.imageWidthPx);
  const pixelPitchH = camera.sensorHeightMm / Math.max(1, camera.imageHeightPx);
  const pixelPitchMm = Math.max(pixelPitchW, pixelPitchH);
  // GSD (m) = (pixelPitchMm / effFocalMm) * distanceM -> * 100 for cm
  return (pixelPitchMm / effFocalMm) * safeDist * 100;
}

/**
 * Computes required flight altitude / standoff distance (meters) for a target GSD (cm/px).
 */
export function computeAltitudeForGsd(
  targetGsdCm: number,
  camera: CameraSpec,
  zoomRatio = 1,
): number {
  const safeGsd = Math.max(0.05, targetGsdCm);
  const effFocalMm = Math.max(0.5, camera.focalLengthMm * Math.max(1, zoomRatio));
  const pixelPitchW = camera.sensorWidthMm / Math.max(1, camera.imageWidthPx);
  const pixelPitchH = camera.sensorHeightMm / Math.max(1, camera.imageHeightPx);
  const pixelPitchMm = Math.max(pixelPitchW, pixelPitchH);
  return ((safeGsd / 100) * effFocalMm) / pixelPitchMm;
}

export interface FootprintDimensions {
  widthM: number;
  heightM: number;
  hfovDeg: number;
  vfovDeg: number;
}

/**
 * Computes physical camera field-of-view footprint dimensions at a given distance.
 */
export function computeCameraFootprintSize(
  distanceM: number,
  camera: CameraSpec,
  zoomRatio = 1,
): FootprintDimensions {
  const safeDist = Math.max(0.1, distanceM);
  const effFocalMm = Math.max(0.5, camera.focalLengthMm * Math.max(1, zoomRatio));
  const hfovRad = 2 * Math.atan(camera.sensorWidthMm / (2 * effFocalMm));
  const vfovRad = 2 * Math.atan(camera.sensorHeightMm / (2 * effFocalMm));
  return {
    widthM: 2 * safeDist * Math.tan(hfovRad / 2),
    heightM: 2 * safeDist * Math.tan(vfovRad / 2),
    hfovDeg: radToDeg(hfovRad),
    vfovDeg: radToDeg(vfovRad),
  };
}

export interface ComputeFrustumOptions {
  rollDeg?: number;
  zoomRatio?: number;
  nearDistanceM?: number;
  farDistanceM?: number;
  /** Ground plane elevation in the same vertical frame as `origin.alt` (default 0) */
  groundElevationM?: number;
}

function addScaled(a: EnuPoint, b: EnuPoint, s: number): EnuPoint {
  return {
    east: a.east + b.east * s,
    north: a.north + b.north * s,
    up: a.up + b.up * s,
  };
}

function normalizeEnu(v: EnuPoint): EnuPoint {
  const len = Math.hypot(v.east, v.north, v.up);
  if (len < 1e-12) return { east: 0, north: 1, up: 0 };
  return { east: v.east / len, north: v.north / len, up: v.up / len };
}

/**
 * Computes the 3D optical camera frustum (near/far corners and ground footprint polygon)
 * purely from pinhole camera intrinsics and ENU attitude (yaw, pitch, roll).
 *
 * Attitude convention:
 * - yawDeg: 0° = true North, 90° = East (clockwise)
 * - pitchDeg: 0° = horizontal forward, -90° = straight down (nadir), +30° = up
 * - rollDeg: clockwise around camera optical axis
 */
export function computeCameraFrustum(
  origin: GeoPoint3D,
  yawDeg: number,
  pitchDeg: number,
  camera: CameraSpec,
  options?: ComputeFrustumOptions,
): CameraFrustum {
  const rollDeg = options?.rollDeg ?? 0;
  const zoomRatio = Math.max(1, options?.zoomRatio ?? 1);
  const groundElevationM = options?.groundElevationM ?? 0;
  const heightAboveGround = Math.max(1, origin.alt - groundElevationM);

  const nearDistanceM = options?.nearDistanceM ?? Math.min(3, heightAboveGround * 0.1);
  const farDistanceM =
    options?.farDistanceM ?? Math.max(20, Math.min(400, heightAboveGround * 1.8));

  const effFocalMm = Math.max(0.5, camera.focalLengthMm * zoomRatio);
  const halfTanH = camera.sensorWidthMm / (2 * effFocalMm);
  const halfTanV = camera.sensorHeightMm / (2 * effFocalMm);
  const hfovDeg = radToDeg(2 * Math.atan(halfTanH));
  const vfovDeg = radToDeg(2 * Math.atan(halfTanV));

  const yaw = degToRad(yawDeg);
  const pitch = degToRad(pitchDeg);
  const roll = degToRad(rollDeg);

  const sinYaw = Math.sin(yaw);
  const cosYaw = Math.cos(yaw);
  const sinPitch = Math.sin(pitch);
  const cosPitch = Math.cos(pitch);
  const sinRoll = Math.sin(roll);
  const cosRoll = Math.cos(roll);

  // Horizontal forward/right unit vectors in ENU
  const hFwd: EnuPoint = { east: sinYaw, north: cosYaw, up: 0 };
  const hRight: EnuPoint = { east: cosYaw, north: -sinYaw, up: 0 };

  const forward: EnuPoint = normalizeEnu({
    east: hFwd.east * cosPitch,
    north: hFwd.north * cosPitch,
    up: sinPitch,
  });

  const camUp0: EnuPoint = normalizeEnu({
    east: -hFwd.east * sinPitch,
    north: -hFwd.north * sinPitch,
    up: cosPitch,
  });

  const right: EnuPoint = normalizeEnu({
    east: hRight.east * cosRoll - camUp0.east * sinRoll,
    north: hRight.north * cosRoll - camUp0.north * sinRoll,
    up: hRight.up * cosRoll - camUp0.up * sinRoll,
  });

  const up: EnuPoint = normalizeEnu({
    east: hRight.east * sinRoll + camUp0.east * cosRoll,
    north: hRight.north * sinRoll + camUp0.north * cosRoll,
    up: hRight.up * sinRoll + camUp0.up * cosRoll,
  });

  // Corner signs: [TopLeft, TopRight, BottomRight, BottomLeft]
  const cornerSigns: Array<[number, number]> = [
    [-1, 1],
    [1, 1],
    [1, -1],
    [-1, -1],
  ];

  const cornerDirs: EnuPoint[] = cornerSigns.map(([sx, sy]) =>
    normalizeEnu(
      addScaled(addScaled(forward, right, sx * halfTanH), up, sy * halfTanV),
    ),
  );

  const projectAtDist = (dir: EnuPoint, dist: number): GeoPoint3D => {
    // Scale along ray so depth along optical axis equals `dist`
    const cosAngle =
      dir.east * forward.east + dir.north * forward.north + dir.up * forward.up;
    const rayLen = dist / Math.max(0.1, cosAngle);
    return enuToWgs84(
      {
        east: dir.east * rayLen,
        north: dir.north * rayLen,
        up: dir.up * rayLen,
      },
      origin,
    );
  };

  const nearCorners = cornerDirs.map((d) =>
    projectAtDist(d, nearDistanceM),
  ) as [GeoPoint3D, GeoPoint3D, GeoPoint3D, GeoPoint3D];
  const farCorners = cornerDirs.map((d) =>
    projectAtDist(d, farDistanceM),
  ) as [GeoPoint3D, GeoPoint3D, GeoPoint3D, GeoPoint3D];

  const groundDz = groundElevationM - origin.alt; // negative when drone is above ground
  const maxGroundRayM = Math.max(farDistanceM * 3, heightAboveGround * 12);

  const intersectGround = (dir: EnuPoint): GeoPoint3D | undefined => {
    if (groundDz >= 0 || dir.up >= -1e-3) return undefined;
    const t = groundDz / dir.up;
    if (t <= 0 || t > maxGroundRayM) return undefined;
    const hit = enuToWgs84(
      { east: dir.east * t, north: dir.north * t, up: groundDz },
      origin,
    );
    return { lng: hit.lng, lat: hit.lat, alt: groundElevationM };
  };

  const groundFootprint: GeoPoint3D[] = [];
  for (const dir of cornerDirs) {
    const hit = intersectGround(dir);
    if (hit) groundFootprint.push(hit);
  }

  const centerRayGroundHit = intersectGround(forward);
  let gsdCm: number | undefined;
  if (centerRayGroundHit && forward.up < -1e-3) {
    const slantDist = Math.abs(groundDz / forward.up);
    gsdCm = Number(computeGsdCm(slantDist, camera, zoomRatio).toFixed(3));
  }

  return {
    origin,
    yawDeg,
    pitchDeg,
    rollDeg,
    hfovDeg: Number(hfovDeg.toFixed(2)),
    vfovDeg: Number(vfovDeg.toFixed(2)),
    nearDistanceM,
    farDistanceM,
    nearCorners,
    farCorners,
    groundFootprint,
    centerRayGroundHit,
    gsdCm,
  };
}
