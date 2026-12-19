import { DEFAULT_DRONE_ID, getDroneProfile } from './drones.js';
import { createEnuFrame } from './geodesy.js';
import type { GeoPoint2D, Mission, MissionGlobalConfig, MissionType, WaypointAction } from './types.js';

export const DEFAULT_DEMO_CENTER: GeoPoint2D = { lng: 113.9432, lat: 22.5412 };

const offsetGeo = (center: GeoPoint2D, e: number, n: number): GeoPoint2D => {
  const p = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 }).toWgs84XY(e, n);
  return { lng: Number(p.lng.toFixed(7)), lat: Number(p.lat.toFixed(7)) };
};
const rectGeo = (c: GeoPoint2D, hw: number, hh: number): GeoPoint2D[] =>
  [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([e, n]) => offsetGeo(c, e, n));
const ptsGeo = (c: GeoPoint2D, coords: ReadonlyArray<readonly [number, number]>): GeoPoint2D[] =>
  coords.map(([e, n]) => offsetGeo(c, e, n));

const WAYPOINT_SPECS: ReadonlyArray<readonly [number, number, number, number, number, WaypointAction[]]> = [
  [-70, -50, 50, 45, -35, [
    { id: 'act_0_0', type: 'gimbalRotate', gimbalPitchDeg: -35 },
    { id: 'act_0_1', type: 'takePhoto', fileSuffix: 'wp1' },
  ]],
  [70, -50, 65, 0, -45, [
    { id: 'act_1_0', type: 'hover', hoverTimeSec: 2 },
    { id: 'act_1_1', type: 'takePhoto', fileSuffix: 'wp2' },
  ]],
  [70, 60, 75, 270, -50, [
    { id: 'act_2_0', type: 'rotateYaw', aircraftHeadingDeg: 225 },
    { id: 'act_2_1', type: 'gimbalRotate', gimbalPitchDeg: -50 },
    { id: 'act_2_2', type: 'takePhoto', fileSuffix: 'wp3' },
  ]],
  [-70, 60, 55, 180, -35, [{ id: 'act_3_0', type: 'takePhoto', fileSuffix: 'wp4' }]],
];

const SAMPLE_TYPES: readonly MissionType[] = [
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
];

function buildVariant(type: MissionType, c: GeoPoint2D, cfg: MissionGlobalConfig): Partial<Mission> {
  switch (type) {
    case 'waypoint':
      return {
        name: 'Campus Perimeter Inspection',
        description: 'Manual 3D waypoint patrol with camera tilt and photo captures.',
        waypoints: WAYPOINT_SPECS.map(([e, n, alt, headingDeg, gimbalPitchDeg, actions], index) => ({
          id: `wp_${index}`, index, ...offsetGeo(c, e, n), alt, speedMs: 8,
          headingDeg, headingMode: 'followWayline', gimbalPitchDeg, actions: actions.map((a) => ({ ...a })),
        })),
      };
    case 'mapping2d':
      return {
        name: '2D Orthomosaic Survey',
        description: 'Nadir boustrophedon photogrammetry sweep with 80%/70% overlap.',
        areaParams: {
          polygon: rectGeo(c, 120, 90), altitudeM: 80, frontOverlapPct: 80, sideOverlapPct: 70,
          flightAngleDeg: 0, marginM: 10, gimbalPitchDeg: -90, elevationOptimize: true, obliqueMode: false, shootMode: 'distance',
        },
      };
    case 'mapping3d':
      return {
        name: '3D Oblique Photogrammetry (5-Way)',
        description: 'Five-pass nadir + 4-direction oblique reconstruction mission.',
        areaParams: {
          polygon: rectGeo(c, 90, 75), altitudeM: 75, frontOverlapPct: 80, sideOverlapPct: 70,
          flightAngleDeg: 15, marginM: 5, gimbalPitchDeg: -90, elevationOptimize: false, obliqueMode: true,
          obliqueGimbalPitchDeg: -45, obliqueSpeedMs: 7, shootMode: 'distance',
        },
      };
    case 'mappingStrip':
      return {
        name: 'Corridor Infrastructure Strip',
        description: 'Linear corridor sweep with lateral buffer extension and auto segmentation.',
        stripParams: {
          polyline: ptsGeo(c, [[-220, -60], [-40, 10], [160, 40], [310, 95]]),
          leftExtendM: 45, rightExtendM: 45, altitudeM: 75, frontOverlapPct: 80, sideOverlapPct: 70,
          cuttingDistanceM: 350, includeCenterLine: true, gimbalPitchDeg: -90, shootMode: 'distance',
        },
      };
    case 'facade':
      return {
        name: 'South Tower Facade Scan',
        description: 'Vertical building facade boustrophedon scan at 15m stand-off.',
        config: { ...cfg, globalSpeedMs: 4 },
        facadeParams: {
          baseline: ptsGeo(c, [[-30, -18], [30, -18]]),
          standoffDistanceM: 15, side: 'right', bottomHeightM: 12, topHeightM: 56, inclinationDeg: 0,
          frontOverlapPct: 75, sideOverlapPct: 70, scanPattern: 'horizontal', gimbalPitchDeg: 0, extendEndsM: 3,
        },
      };
    case 'mappingPrism':
      return {
        name: 'Main Tower 3D Prism Orbit',
        description: 'Multi-layer polygonal building wrap-around scan with roof top-cap.',
        config: { ...cfg, globalSpeedMs: 5 },
        solidParams: {
          shape: 'prism', center: c, radiusM: 25, footprint: rectGeo(c, 22, 16),
          standoffDistanceM: 16, bottomHeightM: 15, topHeightM: 58, layerIntervalM: 14,
          frontOverlapPct: 75, sideOverlapPct: 70, clockwise: true, gimbalPitchDeg: -15,
          includeTopCap: true, topCapAltitudeOffsetM: 15,
        },
      };
    case 'mappingCylinder':
      return {
        name: 'Cooling Tower Cylinder Orbit',
        description: 'Multi-altitude circular ring scan around cylindrical structure.',
        config: { ...cfg, globalSpeedMs: 5 },
        solidParams: {
          shape: 'cylinder', center: c, radiusM: 22, sides: 14,
          standoffDistanceM: 16, bottomHeightM: 14, topHeightM: 56, layerIntervalM: 14,
          frontOverlapPct: 75, sideOverlapPct: 70, clockwise: true, gimbalPitchDeg: -15,
          includeTopCap: true, topCapAltitudeOffsetM: 15,
        },
      };
    case 'surfaceInspect':
      return {
        name: 'Campus Building Envelope Inspection',
        description: 'Normal-oriented 3D building envelope inspection compiled to universal WPML waypoint actions (rotateYaw + gimbalRotate + takePhoto).',
        config: { ...cfg, globalSpeedMs: 4 },
        surfaceInspectParams: {
          volumes: [{ id: 'vol_main_tower', name: 'Main Tower', footprint: rectGeo(c, 20, 14), baseHeightM: 14, topHeightM: 54, inspectRoof: true }],
          standoffDistanceM: 15, horizontalSpacingM: 14, verticalSpacingM: 14, minClearanceM: 12,
          useOrientedShoot: false, zoomRatio: 2, hoverTimeSec: 1.5,
        },
      };
    case 'targetDetection':
      return {
        name: 'Autonomous Security Patrol',
        description: 'AI target detection patrol route with video recording and hover scans.',
        patrolParams: {
          mode: 'route',
          route: ptsGeo(c, [[-110, -70], [110, -70], [110, 80], [-110, 80], [-110, -70]]),
          polygon: rectGeo(c, 100, 80), altitudeM: 55, speedMs: 7, gimbalPitchDeg: -45,
          targetTypes: ['person', 'vehicle'], scanHoverSec: 2, captureOnDetect: true, recordVideo: true,
        },
      };
  }
}

export function createDefaultMission(
  type: MissionType,
  center: GeoPoint2D = DEFAULT_DEMO_CENTER,
  droneId: string = DEFAULT_DRONE_ID,
): Mission {
  const now = new Date().toISOString();
  const config: MissionGlobalConfig = {
    takeoffPoint: { lng: center.lng, lat: center.lat, alt: 0 },
    heightMode: 'relativeToStartPoint', globalAltitudeM: 60,
    globalSpeedMs: getDroneProfile(droneId).flight.defaultSpeedMs,
    takeoffSecurityHeightM: 20, transitionalSpeedMs: 10, flyToWaylineMode: 'safely',
    finishAction: 'goHome', exitOnRcLost: 'executeLostAction', executeRcLostAction: 'goBack',
    globalHeadingMode: 'followWayline', globalTurnMode: 'toPointAndStopWithDiscontinuityCurvature',
    gimbalPitchMode: 'usePointSetting', terrainFollowSpacingM: 25, autoRthAltitudeM: 100, shutterSpeedSec: 0.001,
  };
  return {
    id: `mission_${type}_${Date.now().toString(36)}`,
    name: '',
    type, droneId, createdAt: now, updatedAt: now, author: 'OpenWayline',
    config, waypoints: [], noFlyZones: [],
    ...buildVariant(type, center, config),
  };
}

export function createSampleMissions(center: GeoPoint2D = DEFAULT_DEMO_CENTER): Mission[] {
  return SAMPLE_TYPES.map((t) => createDefaultMission(t, center));
}
