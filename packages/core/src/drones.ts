import type { CameraSpec, DroneProfile, FlightSpec, GimbalSpec } from './types.js';

export const DEFAULT_DRONE_ID = 'm3e';

const BASE_CAM: CameraSpec = {
  sensorWidthMm: 17.3, sensorHeightMm: 13.0, focalLengthMm: 12.29,
  imageWidthPx: 5280, imageHeightPx: 3956, minZoom: 1, maxZoom: 56,
  minShutterIntervalSec: 0.7, hasThermal: false, hasLrf: false, defaultImageFormat: 'wide',
};
const CAM_M3T: Partial<CameraSpec> = {
  sensorWidthMm: 6.4, sensorHeightMm: 4.8, focalLengthMm: 4.4,
  imageWidthPx: 4000, imageHeightPx: 3000, minShutterIntervalSec: 1.0,
  hasThermal: true, defaultImageFormat: 'wide,ir',
};
const CAM_M30: Partial<CameraSpec> = {
  sensorWidthMm: 6.4, sensorHeightMm: 4.8, focalLengthMm: 4.5,
  imageWidthPx: 4000, imageHeightPx: 3000, maxZoom: 16,
  minShutterIntervalSec: 1.0, hasLrf: true, defaultImageFormat: 'wide,zoom',
};
const CAM_M4T: Partial<CameraSpec> = {
  sensorWidthMm: 9.6, sensorHeightMm: 7.2, focalLengthMm: 6.72,
  imageWidthPx: 4032, imageHeightPx: 3024, maxZoom: 112,
  hasThermal: true, hasLrf: true, defaultImageFormat: 'wide,zoom,ir',
};
const CAM_M4E: Partial<CameraSpec> = { maxZoom: 112, minShutterIntervalSec: 0.5, hasLrf: true };
const CAM_H20: Partial<CameraSpec> = {
  sensorWidthMm: 6.17, sensorHeightMm: 4.55, focalLengthMm: 4.5,
  imageWidthPx: 4056, imageHeightPx: 3040, maxZoom: 23,
  minShutterIntervalSec: 1.0, hasLrf: true, defaultImageFormat: 'wide,zoom',
};

const GIMBAL_M3: GimbalSpec = { minPitchDeg: -90, maxPitchDeg: 35, minYawDeg: -20, maxYawDeg: 20, supportsFreeYaw: false };
const GIMBAL_M4: Partial<GimbalSpec> = { minYawDeg: -25, maxYawDeg: 25 };
const GIMBAL_M30: Partial<GimbalSpec> = { minPitchDeg: -120, maxPitchDeg: 45, minYawDeg: -90, maxYawDeg: 90 };
const GIMBAL_M350: Partial<GimbalSpec> = { minPitchDeg: -120, maxPitchDeg: 30, minYawDeg: -320, maxYawDeg: 320, supportsFreeYaw: true };

const BASE_FLIGHT: FlightSpec = {
  maxHorizontalSpeedMs: 15, defaultSpeedMs: 10, maxAscentSpeedMs: 6, maxDescentSpeedMs: 6,
  maxFlightTimeMin: 45, maxServiceCeilingM: 6000, usableBatteryRatio: 0.8, rtkSupported: true,
};
const FLT_M3: Partial<FlightSpec> = { defaultSpeedMs: 8 };
const FLT_M4: Partial<FlightSpec> = { maxAscentSpeedMs: 10, maxDescentSpeedMs: 8, maxFlightTimeMin: 49 };
const FLT_M4D: Partial<FlightSpec> = { ...FLT_M4, maxFlightTimeMin: 54, maxServiceCeilingM: 6500 };
const FLT_M3D: Partial<FlightSpec> = { maxFlightTimeMin: 50, maxServiceCeilingM: 4500 };
const FLT_M350: Partial<FlightSpec> = { maxDescentSpeedMs: 5, maxServiceCeilingM: 7000 };

interface DroneOverrides {
  manufacturer?: string;
  isDockAircraft?: boolean;
  camera?: Partial<CameraSpec>;
  gimbal?: Partial<GimbalSpec>;
  flight?: Partial<FlightSpec>;
}

function defineDrone(
  id: string,
  name: string,
  category: DroneProfile['category'],
  enums: readonly [number, number, number],
  ov: DroneOverrides = {},
): DroneProfile {
  return {
    id,
    name,
    manufacturer: ov.manufacturer ?? 'DJI',
    category,
    isDockAircraft: ov.isDockAircraft ?? category === 'dock',
    droneEnumValue: enums[0],
    droneSubEnumValue: enums[1],
    payloadEnumValue: enums[2],
    payloadSubEnumValue: 0,
    payloadPositionIndex: 0,
    camera: { ...BASE_CAM, ...ov.camera },
    gimbal: { ...GIMBAL_M3, ...ov.gimbal },
    flight: { ...BASE_FLIGHT, ...ov.flight },
  };
}

export const DRONE_CATALOG: readonly DroneProfile[] = [
  defineDrone('m3e', 'Mavic 3 Enterprise (M3E)', 'mapping', [77, 0, 66], { flight: FLT_M3 }),
  defineDrone('m3t', 'Mavic 3 Thermal (M3T)', 'enterprise', [77, 1, 67], { camera: CAM_M3T, flight: FLT_M3 }),
  defineDrone('m3m', 'Mavic 3 Multispectral (M3M)', 'mapping', [77, 2, 68], { camera: { maxZoom: 8 }, flight: { ...FLT_M3, maxFlightTimeMin: 43 } }),
  defineDrone('m3ta', 'Mavic 3 Thermal Advanced (M3TA)', 'enterprise', [77, 3, 129], { camera: CAM_M3T, flight: FLT_M3 }),
  defineDrone('m30', 'Matrice 30 (M30)', 'enterprise', [67, 0, 52], { camera: CAM_M30, gimbal: GIMBAL_M30, flight: { ...FLT_M350, maxFlightTimeMin: 41 } }),
  defineDrone('m30t', 'Matrice 30T (M30T)', 'enterprise', [67, 1, 53], { camera: { ...CAM_M30, hasThermal: true, defaultImageFormat: 'wide,zoom,ir' }, gimbal: GIMBAL_M30, flight: { ...FLT_M350, maxFlightTimeMin: 41 } }),
  defineDrone('m3d', 'Matrice 3D (Dock 2)', 'dock', [91, 0, 80], { flight: FLT_M3D }),
  defineDrone('m3td', 'Matrice 3TD (Dock 2)', 'dock', [91, 1, 81], { camera: { ...CAM_M4T, focalLengthMm: 6.78, maxZoom: 56, minShutterIntervalSec: 1.0, hasLrf: false, defaultImageFormat: 'wide,ir' }, flight: FLT_M3D }),
  defineDrone('m4e', 'Matrice 4E (M4E)', 'mapping', [99, 0, 88], { camera: CAM_M4E, gimbal: GIMBAL_M4, flight: FLT_M4 }),
  defineDrone('m4t', 'Matrice 4T (M4T)', 'enterprise', [99, 1, 89], { camera: CAM_M4T, gimbal: GIMBAL_M4, flight: FLT_M4 }),
  defineDrone('m4d', 'Matrice 4D (Dock 3)', 'dock', [100, 0, 98], { camera: CAM_M4E, gimbal: GIMBAL_M4, flight: FLT_M4D }),
  defineDrone('m4td', 'Matrice 4TD (Dock 3)', 'dock', [100, 1, 99], { camera: CAM_M4T, gimbal: GIMBAL_M4, flight: FLT_M4D }),
  defineDrone('m350_h20', 'Matrice 350 RTK + Zenmuse H20', 'enterprise', [89, 0, 42], { camera: CAM_H20, gimbal: GIMBAL_M350, flight: { ...FLT_M350, maxFlightTimeMin: 55 } }),
  defineDrone('m350_h20t', 'Matrice 350 RTK + Zenmuse H20T', 'enterprise', [89, 0, 43], { camera: { ...CAM_H20, hasThermal: true, defaultImageFormat: 'wide,zoom,ir' }, gimbal: GIMBAL_M350, flight: { ...FLT_M350, maxFlightTimeMin: 55 } }),
  defineDrone('m350_h30t', 'Matrice 350 RTK + Zenmuse H30T', 'enterprise', [89, 0, 83], { camera: { ...CAM_M4T, focalLengthMm: 6.7, maxZoom: 34, minShutterIntervalSec: 1.0 }, gimbal: { ...GIMBAL_M350, maxPitchDeg: 40 }, flight: { ...FLT_M350, maxFlightTimeMin: 50 } }),
  defineDrone('m350_p1', 'Matrice 350 RTK + Zenmuse P1 (35mm)', 'mapping', [89, 0, 50], { camera: { sensorWidthMm: 35.9, sensorHeightMm: 24.0, focalLengthMm: 35.0, imageWidthPx: 8192, imageHeightPx: 5460, maxZoom: 1 }, gimbal: { ...GIMBAL_M350, minPitchDeg: -130, maxPitchDeg: 40 }, flight: { ...FLT_M350, defaultSpeedMs: 12 } }),
  defineDrone('generic', 'Generic Open Drone (1" Mapping Camera)', 'generic', [0, 0, 0], {
    manufacturer: 'OpenWayline',
    camera: { sensorWidthMm: 13.2, sensorHeightMm: 8.8, focalLengthMm: 8.8, imageWidthPx: 5472, imageHeightPx: 3648, maxZoom: 8, minShutterIntervalSec: 1.0 },
    gimbal: { maxPitchDeg: 30, minYawDeg: -180, maxYawDeg: 180, supportsFreeYaw: true },
    flight: { defaultSpeedMs: 8, maxAscentSpeedMs: 5, maxDescentSpeedMs: 4, maxFlightTimeMin: 35, maxServiceCeilingM: 5000 },
  }),
];

const DRONE_MAP = new Map<string, DroneProfile>(DRONE_CATALOG.map((d) => [d.id, d]));

export function getDroneProfile(id?: string): DroneProfile {
  return (id ? DRONE_MAP.get(id) : undefined) ?? DRONE_MAP.get(DEFAULT_DRONE_ID)!;
}

export function findDroneByWpmlEnum(
  droneEnumValue: number,
  droneSubEnumValue = 0,
  payloadEnumValue?: number,
): DroneProfile {
  if (payloadEnumValue !== undefined) {
    const exact = DRONE_CATALOG.find(
      (d) => d.droneEnumValue === droneEnumValue && d.droneSubEnumValue === droneSubEnumValue && d.payloadEnumValue === payloadEnumValue,
    );
    if (exact) return exact;
  }
  return (
    DRONE_CATALOG.find((d) => d.droneEnumValue === droneEnumValue && d.droneSubEnumValue === droneSubEnumValue) ??
    DRONE_CATALOG.find((d) => d.droneEnumValue === droneEnumValue) ??
    getDroneProfile('generic')
  );
}

export function isKnownDronePayloadPairing(
  droneEnumValue: number,
  droneSubEnumValue: number,
  payloadEnumValue: number,
): boolean {
  return DRONE_CATALOG.some(
    (d) => d.droneEnumValue === droneEnumValue && d.droneSubEnumValue === droneSubEnumValue && d.payloadEnumValue === payloadEnumValue,
  );
}
