import type { Mission, MissionGlobalConfig, MissionType } from '@open-wayline/core';
import {
  DEMO_CAMPUS_VOLUMES,
  DEMO_CORRIDOR_POLYLINE,
  DEMO_MAIN_TOWER,
  DEMO_PATROL_ROUTE,
  DEMO_SURVEY_POLYGON,
  DEMO_TAKEOFF_POINT,
  offsetFromCampus,
} from '../cesium/demoCampus';

function baseConfig(overrides: Partial<MissionGlobalConfig> = {}): MissionGlobalConfig {
  return {
    takeoffPoint: { ...DEMO_TAKEOFF_POINT },
    heightMode: 'relativeToStartPoint',
    globalAltitudeM: 65,
    globalSpeedMs: 8,
    takeoffSecurityHeightM: 25,
    transitionalSpeedMs: 10,
    flyToWaylineMode: 'safely',
    finishAction: 'goHome',
    exitOnRcLost: 'executeLostAction',
    executeRcLostAction: 'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode: 'toPointAndStopWithDiscontinuityCurvature',
    gimbalPitchMode: 'usePointSetting',
    autoRthAltitudeM: 95,
    shutterSpeedSec: 1 / 1000,
    ...overrides,
  };
}

export function getDeterministicPresetId(type: MissionType): string {
  return `preset_campus_${type}`;
}

export function createCampusPresetMission(
  type: MissionType,
  droneId = 'm4e',
  customId?: string,
): Mission {
  const now = new Date().toISOString();
  const id = customId ?? `mission_${type}_${Date.now().toString(36)}`;

  switch (type) {
    case 'waypoint':
      return {
        id,
        name: 'Campus 3D Architecture Tour',
        description: 'Multi-altitude 3D inspection tour around the Demo Architectural Campus',
        type: 'waypoint',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 58, globalSpeedMs: 7 }),
        waypoints: [
          {
            id: 'wp-1',
            index: 0,
            ...offsetFromCampus(-52, -46),
            alt: 36,
            speedMs: 6,
            headingDeg: 42,
            headingMode: 'fixed',
            gimbalPitchDeg: -22,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            actions: [{ id: 'act-1', type: 'takePhoto', fileSuffix: 'podium_south' }],
          },
          {
            id: 'wp-2',
            index: 1,
            ...offsetFromCampus(-18, -32),
            alt: 48,
            speedMs: 6,
            headingDeg: 18,
            headingMode: 'fixed',
            gimbalPitchDeg: -15,
            turnMode: 'coordinateTurn',
            actions: [
              { id: 'act-2', type: 'rotateYaw', aircraftHeadingDeg: 18 },
              { id: 'act-3', type: 'gimbalRotate', gimbalPitchDeg: -15 },
              { id: 'act-3b', type: 'takePhoto', fileSuffix: 'tower_sw' },
            ],
          },
          {
            id: 'wp-3',
            index: 2,
            ...offsetFromCampus(26, -24),
            alt: 62,
            speedMs: 6,
            headingDeg: -35,
            headingMode: 'fixed',
            gimbalPitchDeg: -24,
            turnMode: 'coordinateTurn',
            actions: [{ id: 'act-4', type: 'takePhoto', fileSuffix: 'tower_se' }],
          },
          {
            id: 'wp-4',
            index: 3,
            ...offsetFromCampus(28, 34),
            alt: 84,
            speedMs: 5,
            headingDeg: -125,
            headingMode: 'fixed',
            gimbalPitchDeg: -42,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            actions: [
              { id: 'act-5', type: 'hover', hoverTimeSec: 2 },
              { id: 'act-6', type: 'takePhoto', fileSuffix: 'tower_roof_helipad' },
            ],
          },
          {
            id: 'wp-5',
            index: 4,
            ...offsetFromCampus(-26, 42),
            alt: 42,
            speedMs: 7,
            headingDeg: 145,
            headingMode: 'fixed',
            gimbalPitchDeg: -38,
            turnMode: 'coordinateTurn',
            actions: [{ id: 'act-7', type: 'takePhoto', fileSuffix: 'solar_canopy' }],
          },
        ],
      };

    case 'mapping2d':
      return {
        id,
        name: 'Campus Orthophoto 2D Survey',
        description: 'Nadir boustrophedon photogrammetry pass over the entire campus',
        type: 'mapping2d',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 98, globalSpeedMs: 9 }),
        waypoints: [],
        areaParams: {
          polygon: DEMO_SURVEY_POLYGON.map((p) => ({ ...p })),
          altitudeM: 98,
          targetGsdCm: 2.7,
          useGsd: false,
          frontOverlapPct: 80,
          sideOverlapPct: 70,
          flightAngleDeg: 0,
          marginM: 8,
          gimbalPitchDeg: -90,
          elevationOptimize: true,
          obliqueMode: false,
          shootMode: 'distance',
        },
      };

    case 'mapping3d':
      return {
        id,
        name: 'Campus 5-Way Oblique 3D Reconstruction',
        description: '1 Nadir + 4 Orthogonal Oblique passes for full 3D mesh modeling',
        type: 'mapping3d',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 105, globalSpeedMs: 9 }),
        waypoints: [],
        areaParams: {
          polygon: DEMO_SURVEY_POLYGON.map((p) => ({ ...p })),
          altitudeM: 105,
          targetGsdCm: 3.0,
          useGsd: false,
          frontOverlapPct: 78,
          sideOverlapPct: 70,
          flightAngleDeg: 15,
          marginM: 12,
          gimbalPitchDeg: -90,
          elevationOptimize: false,
          obliqueMode: true,
          obliqueGimbalPitchDeg: -45,
          obliqueSpeedMs: 8,
          shootMode: 'distance',
        },
      };

    case 'mappingStrip':
      return {
        id,
        name: 'Campus Utility Corridor Strip',
        description: 'Linear corridor scan with left/right extension and auto segmentation',
        type: 'mappingStrip',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 88, globalSpeedMs: 9 }),
        waypoints: [],
        stripParams: {
          polyline: DEMO_CORRIDOR_POLYLINE.map((p) => ({ ...p })),
          leftExtendM: 28,
          rightExtendM: 28,
          altitudeM: 88,
          frontOverlapPct: 80,
          sideOverlapPct: 70,
          cuttingDistanceM: 160,
          includeCenterLine: true,
          gimbalPitchDeg: -90,
          shootMode: 'distance',
        },
      };

    case 'facade':
      return {
        id,
        name: 'NorthGlass Tower South Facade Scan',
        description: 'Vertical curtain-wall facade inspection facing NorthGlass Tower A',
        type: 'facade',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 45, globalSpeedMs: 4 }),
        waypoints: [],
        facadeParams: {
          baseline: DEMO_MAIN_TOWER.southFacadeBaseline.map((p) => ({ ...p })),
          standoffDistanceM: 16,
          side: 'right',
          bottomHeightM: 12,
          topHeightM: 70,
          inclinationDeg: 0,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          scanPattern: 'horizontal',
          gimbalPitchDeg: 0,
          extendEndsM: 2,
        },
      };

    case 'mappingPrism':
      return {
        id,
        name: 'Main Tower 3D Solid Prism Wrap',
        description: 'Multi-layer rectangular wrap-around + rooftop nadir scan of Tower A',
        type: 'mappingPrism',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 60, globalSpeedMs: 5 }),
        waypoints: [],
        solidParams: {
          shape: 'prism',
          center: { ...DEMO_MAIN_TOWER.center },
          radiusM: 24,
          footprint: DEMO_MAIN_TOWER.footprint.map((p) => ({ ...p })),
          sides: 4,
          standoffDistanceM: 15,
          bottomHeightM: 18,
          topHeightM: 74,
          layerIntervalM: 18,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          clockwise: true,
          gimbalPitchDeg: -12,
          includeTopCap: true,
          topCapAltitudeOffsetM: 22,
        },
      };

    case 'mappingCylinder':
      return {
        id,
        name: 'Main Tower 360° Cylinder Orbit',
        description: 'Helical/stacked circular rings around Tower A with roof cap',
        type: 'mappingCylinder',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 60, globalSpeedMs: 5 }),
        waypoints: [],
        solidParams: {
          shape: 'cylinder',
          center: { ...DEMO_MAIN_TOWER.center },
          radiusM: 34,
          sides: 12,
          standoffDistanceM: 16,
          bottomHeightM: 20,
          topHeightM: 74,
          layerIntervalM: 18,
          frontOverlapPct: 75,
          sideOverlapPct: 70,
          clockwise: true,
          gimbalPitchDeg: -15,
          includeTopCap: true,
          topCapAltitudeOffsetM: 24,
        },
      };

    case 'surfaceInspect':
      return {
        id,
        name: 'Tower Envelope Oriented Inspection',
        description: 'Surface-normal close-range oriented-shoot inspection of Tower A',
        type: 'surfaceInspect',
        droneId,
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 50, globalSpeedMs: 4 }),
        waypoints: [],
        surfaceInspectParams: {
          volumes: [
            {
              ...JSON.parse(JSON.stringify(DEMO_CAMPUS_VOLUMES[0])),
              baseHeightM: 14,
            },
          ],
          standoffDistanceM: 14,
          horizontalSpacingM: 14,
          verticalSpacingM: 18,
          minClearanceM: 14,
          useOrientedShoot: false,
          zoomRatio: 2,
          hoverTimeSec: 1.5,
        },
      };

    case 'targetDetection':
      return {
        id,
        name: 'Campus Perimeter AI Security Patrol',
        description: 'Automated perimeter patrol with thermal/optical person & vehicle detection',
        type: 'targetDetection',
        droneId: 'm30t',
        createdAt: now,
        updatedAt: now,
        config: baseConfig({ globalAltitudeM: 52, globalSpeedMs: 7 }),
        waypoints: [],
        patrolParams: {
          mode: 'route',
          route: DEMO_PATROL_ROUTE.map((p) => ({ ...p })),
          polygon: DEMO_SURVEY_POLYGON.map((p) => ({ ...p })),
          altitudeM: 52,
          speedMs: 7,
          gimbalPitchDeg: -35,
          targetTypes: ['person', 'vehicle', 'fire'],
          scanHoverSec: 3,
          sweepSpacingM: 30,
          captureOnDetect: true,
          recordVideo: true,
        },
      };
  }
}

export interface SamplePresetMeta {
  type: MissionType;
  labelEn: string;
  labelZh: string;
  tag: string;
  tagZh: string;
}

export const CAMPUS_SAMPLE_PRESETS: SamplePresetMeta[] = [
  { type: 'waypoint', labelEn: 'Campus 3D Waypoint Tour', labelZh: '园区三维航点巡游', tag: 'WP', tagZh: '航点' },
  { type: 'facade', labelEn: 'Tower South Facade Scan', labelZh: '主楼南立面精细扫描', tag: '3D', tagZh: '立面' },
  { type: 'mappingPrism', labelEn: 'Tower 3D Prism Wrap', labelZh: '主楼立体棱柱环绕', tag: '3D', tagZh: '棱柱' },
  { type: 'mappingCylinder', labelEn: 'Tower 360° Cylinder Orbit', labelZh: '主楼 360° 圆柱环绕', tag: 'ORBIT', tagZh: '环绕' },
  { type: 'surfaceInspect', labelEn: 'Building Envelope Inspect', labelZh: '贴近建筑表面巡检', tag: '3D', tagZh: '贴近' },
  { type: 'mapping2d', labelEn: 'Campus 2D Orthophoto', labelZh: '园区二维正射建图', tag: '2D', tagZh: '正射' },
  { type: 'mapping3d', labelEn: 'Campus 5-Way Oblique 3D', labelZh: '园区五向倾斜三维', tag: '5-WAY', tagZh: '五向' },
  { type: 'mappingStrip', labelEn: 'Utility Corridor Strip', labelZh: '廊道带状航线扫描', tag: 'STRIP', tagZh: '带状' },
  { type: 'targetDetection', labelEn: 'Perimeter AI Patrol', labelZh: '园区周界 AI 巡检', tag: 'AI', tagZh: 'AI' },
];
