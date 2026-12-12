import { DEFAULT_DRONE_ID, getDroneProfile } from './drones.js';
import { enuToWgs84 } from './geodesy.js';
import type {
  GeoPoint2D,
  GeoPoint3D,
  Mission,
  MissionGlobalConfig,
  MissionType,
} from './types.js';

export const DEFAULT_DEMO_CENTER: GeoPoint2D = {
  lng: 113.9432,
  lat: 22.5412,
};

function offsetGeo(center: GeoPoint2D, eastM: number, northM: number): GeoPoint2D {
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const p = enuToWgs84({ east: eastM, north: northM, up: 0 }, origin);
  return { lng: Number(p.lng.toFixed(7)), lat: Number(p.lat.toFixed(7)) };
}

function baseConfig(center: GeoPoint2D, droneId: string): MissionGlobalConfig {
  const drone = getDroneProfile(droneId);
  return {
    takeoffPoint: { lng: center.lng, lat: center.lat, alt: 0 },
    heightMode: 'relativeToStartPoint',
    globalAltitudeM: 60,
    globalSpeedMs: drone.flight.defaultSpeedMs,
    takeoffSecurityHeightM: 20,
    transitionalSpeedMs: 10,
    flyToWaylineMode: 'safely',
    finishAction: 'goHome',
    exitOnRcLost: 'executeLostAction',
    executeRcLostAction: 'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode: 'toPointAndStopWithDiscontinuityCurvature',
    gimbalPitchMode: 'usePointSetting',
    terrainFollowSpacingM: 25,
    autoRthAltitudeM: 100,
    shutterSpeedSec: 0.001,
  };
}

/**
 * Creates a clean, ready-to-fly default Mission for any of the 9 supported MissionTypes.
 */
export function createDefaultMission(
  type: MissionType,
  center: GeoPoint2D = DEFAULT_DEMO_CENTER,
  droneId: string = DEFAULT_DRONE_ID,
): Mission {
  const now = new Date().toISOString();
  const config = baseConfig(center, droneId);

  const common = {
    id: `mission_${type}_${Date.now().toString(36)}`,
    type,
    droneId,
    createdAt: now,
    updatedAt: now,
    author: 'OpenWayline',
    config,
    waypoints: [],
    noFlyZones: [],
  };

  switch (type) {
    case 'waypoint':
      return {
        ...common,
        name: 'Campus Perimeter Inspection',
        description: 'Manual 3D waypoint patrol with camera tilt and photo captures.',
        waypoints: [
          {
            id: 'wp_0',
            index: 0,
            ...offsetGeo(center, -70, -50),
            alt: 50,
            speedMs: 8,
            headingDeg: 45,
            headingMode: 'followWayline',
            gimbalPitchDeg: -35,
            actions: [
              { id: 'act_0_0', type: 'gimbalRotate', gimbalPitchDeg: -35 },
              { id: 'act_0_1', type: 'takePhoto', fileSuffix: 'wp1' },
            ],
          },
          {
            id: 'wp_1',
            index: 1,
            ...offsetGeo(center, 70, -50),
            alt: 65,
            speedMs: 8,
            headingDeg: 0,
            headingMode: 'followWayline',
            gimbalPitchDeg: -45,
            actions: [
              { id: 'act_1_0', type: 'hover', hoverTimeSec: 2 },
              { id: 'act_1_1', type: 'takePhoto', fileSuffix: 'wp2' },
            ],
          },
          {
            id: 'wp_2',
            index: 2,
            ...offsetGeo(center, 70, 60),
            alt: 75,
            speedMs: 8,
            headingDeg: 270,
            headingMode: 'followWayline',
            gimbalPitchDeg: -50,
            actions: [
              { id: 'act_2_0', type: 'rotateYaw', aircraftHeadingDeg: 225 },
              { id: 'act_2_1', type: 'gimbalRotate', gimbalPitchDeg: -50 },
              { id: 'act_2_2', type: 'takePhoto', fileSuffix: 'wp3' },
            ],
          },
          {
            id: 'wp_3',
            index: 3,
            ...offsetGeo(center, -70, 60),
            alt: 55,
            speedMs: 8,
            headingDeg: 180,
            headingMode: 'followWayline',
            gimbalPitchDeg: -35,
            actions: [{ id: 'act_3_0', type: 'takePhoto', fileSuffix: 'wp4' }],
          },
        ],
      };

    case 'mapping2d':
      return {
        ...common,
        name: '2D Orthomosaic Survey',
        description: 'Nadir boustrophedon photogrammetry sweep with 80%/70% overlap.',
        areaParams: {
          polygon: [
            offsetGeo(center, -120, -90),
            offsetGeo(center, 120, -90),
            offsetGeo(center, 120, 90),
            offsetGeo(center, -120, 90),
          ],
          altitudeM: 80,
          frontOverlapPct: 80,
          sideOverlapPct: 70,
          flightAngleDeg: 0,
          marginM: 10,
          gimbalPitchDeg: -90,
          elevationOptimize: true,
          obliqueMode: false,
          shootMode: 'distance',
        },
      };

    case 'mapping3d':
      return {
        ...common,
        name: '3D Oblique Photogrammetry (5-Way)',
        description: 'Five-pass nadir + 4-direction oblique reconstruction mission.',
        areaParams: {
          polygon: [
            offsetGeo(center, -90, -75),
            offsetGeo(center, 90, -75),
            offsetGeo(center, 90, 75),
            offsetGeo(center, -90, 75),
          ],
          altitudeM: 75,
          frontOverlapPct: 80,
          sideOverlapPct: 70,
          flightAngleDeg: 15,
          marginM: 5,
          gimbalPitchDeg: -90,
          elevationOptimize: false,
          obliqueMode: true,
          obliqueGimbalPitchDeg: -45,
          obliqueSpeedMs: 7,
          shootMode: 'distance',
        },
      };

    case 'mappingStrip':
      return {
        ...common,
        name: 'Corridor Infrastructure Strip',
        description: 'Linear corridor sweep with lateral buffer extension and auto segmentation.',
        stripParams: {
          polyline: [
            offsetGeo(center, -220, -60),
            offsetGeo(center, -40, 10),
            offsetGeo(center, 160, 40),
            offsetGeo(center, 310, 95),
          ],
          leftExtendM: 45,
          rightExtendM: 45,
          altitudeM: 75,
          frontOverlapPct: 80,
          sideOverlapPct: 70,
          cuttingDistanceM: 350,
          includeCenterLine: true,
          gimbalPitchDeg: -90,
          shootMode: 'distance',
        },
      };

    case 'facade':
      return {
        ...common,
        name: 'South Tower Facade Scan',
        description: 'Vertical building facade boustrophedon scan at 15m stand-off.',
        config: { ...config, globalSpeedMs: 4 },
        facadeParams: {
          baseline: [
            offsetGeo(center, -30, -18),
            offsetGeo(center, 30, -18),
          ],
          standoffDistanceM: 15,
          side: 'right',
          bottomHeightM: 12,
          topHeightM: 56,
          inclinationDeg: 0,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          scanPattern: 'horizontal',
          gimbalPitchDeg: 0,
          extendEndsM: 3,
        },
      };

    case 'mappingPrism':
      return {
        ...common,
        name: 'Main Tower 3D Prism Orbit',
        description: 'Multi-layer polygonal building wrap-around scan with roof top-cap.',
        config: { ...config, globalSpeedMs: 5 },
        solidParams: {
          shape: 'prism',
          center,
          radiusM: 25,
          footprint: [
            offsetGeo(center, -22, -16),
            offsetGeo(center, 22, -16),
            offsetGeo(center, 22, 16),
            offsetGeo(center, -22, 16),
          ],
          standoffDistanceM: 16,
          bottomHeightM: 15,
          topHeightM: 58,
          layerIntervalM: 14,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          clockwise: true,
          gimbalPitchDeg: -15,
          includeTopCap: true,
          topCapAltitudeOffsetM: 15,
        },
      };

    case 'mappingCylinder':
      return {
        ...common,
        name: 'Cooling Tower Cylinder Orbit',
        description: 'Multi-altitude circular ring scan around cylindrical structure.',
        config: { ...config, globalSpeedMs: 5 },
        solidParams: {
          shape: 'cylinder',
          center,
          radiusM: 22,
          sides: 14,
          standoffDistanceM: 16,
          bottomHeightM: 14,
          topHeightM: 56,
          layerIntervalM: 14,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          clockwise: true,
          gimbalPitchDeg: -15,
          includeTopCap: true,
          topCapAltitudeOffsetM: 15,
        },
      };

    case 'surfaceInspect':
      return {
        ...common,
        name: 'Campus Building Envelope Inspection',
        description:
          'Normal-oriented 3D building envelope inspection compiled to universal WPML waypoint actions (rotateYaw + gimbalRotate + takePhoto).',
        config: { ...config, globalSpeedMs: 4 },
        surfaceInspectParams: {
          volumes: [
            {
              id: 'vol_main_tower',
              name: 'Main Tower',
              footprint: [
                offsetGeo(center, -20, -14),
                offsetGeo(center, 20, -14),
                offsetGeo(center, 20, 14),
                offsetGeo(center, -20, 14),
              ],
              baseHeightM: 14,
              topHeightM: 54,
              inspectRoof: true,
            },
          ],
          standoffDistanceM: 15,
          horizontalSpacingM: 14,
          verticalSpacingM: 14,
          minClearanceM: 12,
          useOrientedShoot: false,
          zoomRatio: 2,
          hoverTimeSec: 1.5,
        },
      };

    case 'targetDetection':
      return {
        ...common,
        name: 'Autonomous Security Patrol',
        description: 'AI target detection patrol route with video recording and hover scans.',
        patrolParams: {
          mode: 'route',
          route: [
            offsetGeo(center, -110, -70),
            offsetGeo(center, 110, -70),
            offsetGeo(center, 110, 80),
            offsetGeo(center, -110, 80),
            offsetGeo(center, -110, -70),
          ],
          polygon: [
            offsetGeo(center, -100, -80),
            offsetGeo(center, 100, -80),
            offsetGeo(center, 100, 80),
            offsetGeo(center, -100, 80),
          ],
          altitudeM: 55,
          speedMs: 7,
          gimbalPitchDeg: -45,
          targetTypes: ['person', 'vehicle'],
          scanHoverSec: 2,
          captureOnDetect: true,
          recordVideo: true,
        },
      };
  }
}

export function createSampleMissions(
  center: GeoPoint2D = DEFAULT_DEMO_CENTER,
): Mission[] {
  const types: MissionType[] = [
    'waypoint',
    'mapping2d',
    'mapping3d',
    'mappingStrip',
    'facade',
    'mappingPrism',
    'mappingCylinder',
    'surfaceInspect',
    'targetDetection',
  ];
  return types.map((t) => createDefaultMission(t, center));
}
