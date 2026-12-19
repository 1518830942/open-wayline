import type { Mission, MissionGlobalConfig, MissionType, Waypoint, WaypointAction } from '@open-wayline/core';
import {
  DEMO_CAMPUS_VOLUMES, DEMO_CORRIDOR_POLYLINE, DEMO_MAIN_TOWER,
  DEMO_PATROL_ROUTE, DEMO_SURVEY_POLYGON, DEMO_TAKEOFF_POINT, offsetFromCampus,
} from '../cesium/demoCampus';

const clonePts = <T extends { lng: number; lat: number }>(pts: readonly T[]): T[] => pts.map((p) => ({ ...p }));

const baseConfig = (overrides: Partial<MissionGlobalConfig> = {}): MissionGlobalConfig => ({
  takeoffPoint: { ...DEMO_TAKEOFF_POINT }, heightMode: 'relativeToStartPoint',
  globalAltitudeM: 65, globalSpeedMs: 8, takeoffSecurityHeightM: 25, transitionalSpeedMs: 10,
  flyToWaylineMode: 'safely', finishAction: 'goHome', exitOnRcLost: 'executeLostAction',
  executeRcLostAction: 'goBack', globalHeadingMode: 'followWayline',
  globalTurnMode: 'toPointAndStopWithDiscontinuityCurvature', gimbalPitchMode: 'usePointSetting',
  autoRthAltitudeM: 95, shutterSpeedSec: 1 / 1000, ...overrides,
});

type TurnMode = NonNullable<Waypoint['turnMode']>;
type WpTuple = [e: number, n: number, alt: number, speed: number, hdg: number, pitch: number, turn: TurnMode, actions: WaypointAction[]];
const STOP: TurnMode = 'toPointAndStopWithDiscontinuityCurvature';
const COORD: TurnMode = 'coordinateTurn';

const DEMO_WAYPOINTS: readonly WpTuple[] = [
  [-52, -46, 36, 6, 42, -22, STOP, [{ id: 'act-1', type: 'takePhoto', fileSuffix: 'podium_south' }]],
  [-18, -32, 48, 6, 18, -15, COORD, [
    { id: 'act-2', type: 'rotateYaw', aircraftHeadingDeg: 18 },
    { id: 'act-3', type: 'gimbalRotate', gimbalPitchDeg: -15 },
    { id: 'act-3b', type: 'takePhoto', fileSuffix: 'tower_sw' },
  ]],
  [26, -24, 62, 6, -35, -24, COORD, [{ id: 'act-4', type: 'takePhoto', fileSuffix: 'tower_se' }]],
  [28, 34, 84, 5, -125, -42, STOP, [
    { id: 'act-5', type: 'hover', hoverTimeSec: 2 },
    { id: 'act-6', type: 'takePhoto', fileSuffix: 'tower_roof_helipad' },
  ]],
  [-26, 42, 42, 7, 145, -38, COORD, [{ id: 'act-7', type: 'takePhoto', fileSuffix: 'solar_canopy' }]],
];

type PresetBody = Omit<Mission, 'id' | 'type' | 'droneId' | 'createdAt' | 'updatedAt' | 'waypoints'> & {
  droneId?: string; waypoints?: Mission['waypoints'];
};

const PRESET_FACTORIES: Record<MissionType, () => PresetBody> = {
  waypoint: () => ({
    name: 'Campus 3D Architecture Tour',
    description: 'Multi-altitude 3D inspection tour around the Demo Architectural Campus',
    config: baseConfig({ globalAltitudeM: 58, globalSpeedMs: 7 }),
    waypoints: DEMO_WAYPOINTS.map(([e, n, alt, speedMs, headingDeg, gimbalPitchDeg, turnMode, actions], index) => ({
      id: `wp-${index + 1}`, index, ...offsetFromCampus(e, n), alt, speedMs, headingDeg,
      headingMode: 'fixed', gimbalPitchDeg, turnMode, actions: actions.map((a) => ({ ...a })),
    })),
  }),
  mapping2d: () => ({
    name: 'Campus Orthophoto 2D Survey',
    description: 'Nadir boustrophedon photogrammetry pass over the entire campus',
    config: baseConfig({ globalAltitudeM: 98, globalSpeedMs: 9 }),
    areaParams: {
      polygon: clonePts(DEMO_SURVEY_POLYGON), altitudeM: 98, targetGsdCm: 2.7, useGsd: false,
      frontOverlapPct: 80, sideOverlapPct: 70, flightAngleDeg: 0, marginM: 8,
      gimbalPitchDeg: -90, elevationOptimize: true, obliqueMode: false, shootMode: 'distance',
    },
  }),
  mapping3d: () => ({
    name: 'Campus 5-Way Oblique 3D Reconstruction',
    description: '1 Nadir + 4 Orthogonal Oblique passes for full 3D mesh modeling',
    config: baseConfig({ globalAltitudeM: 105, globalSpeedMs: 9 }),
    areaParams: {
      polygon: clonePts(DEMO_SURVEY_POLYGON), altitudeM: 105, targetGsdCm: 3.0, useGsd: false,
      frontOverlapPct: 78, sideOverlapPct: 70, flightAngleDeg: 15, marginM: 12,
      gimbalPitchDeg: -90, elevationOptimize: false, obliqueMode: true,
      obliqueGimbalPitchDeg: -45, obliqueSpeedMs: 8, shootMode: 'distance',
    },
  }),
  mappingStrip: () => ({
    name: 'Campus Utility Corridor Strip',
    description: 'Linear corridor scan with left/right extension and auto segmentation',
    config: baseConfig({ globalAltitudeM: 88, globalSpeedMs: 9 }),
    stripParams: {
      polyline: clonePts(DEMO_CORRIDOR_POLYLINE), leftExtendM: 28, rightExtendM: 28, altitudeM: 88,
      frontOverlapPct: 80, sideOverlapPct: 70, cuttingDistanceM: 160, includeCenterLine: true,
      gimbalPitchDeg: -90, shootMode: 'distance',
    },
  }),
  facade: () => ({
    name: 'NorthGlass Tower South Facade Scan',
    description: 'Vertical curtain-wall facade inspection facing NorthGlass Tower A',
    config: baseConfig({ globalAltitudeM: 45, globalSpeedMs: 4 }),
    facadeParams: {
      baseline: clonePts(DEMO_MAIN_TOWER.southFacadeBaseline), standoffDistanceM: 16, side: 'right',
      bottomHeightM: 12, topHeightM: 70, inclinationDeg: 0, frontOverlapPct: 75, sideOverlapPct: 70,
      scanPattern: 'horizontal', gimbalPitchDeg: 0, extendEndsM: 2,
    },
  }),
  mappingPrism: () => ({
    name: 'Main Tower 3D Solid Prism Wrap',
    description: 'Multi-layer rectangular wrap-around + rooftop nadir scan of Tower A',
    config: baseConfig({ globalAltitudeM: 60, globalSpeedMs: 5 }),
    solidParams: {
      shape: 'prism', center: { ...DEMO_MAIN_TOWER.center }, radiusM: 24,
      footprint: clonePts(DEMO_MAIN_TOWER.footprint), sides: 4, standoffDistanceM: 15,
      bottomHeightM: 18, topHeightM: 74, layerIntervalM: 18, frontOverlapPct: 75, sideOverlapPct: 70,
      clockwise: true, gimbalPitchDeg: -12, includeTopCap: true, topCapAltitudeOffsetM: 22,
    },
  }),
  mappingCylinder: () => ({
    name: 'Main Tower 360° Cylinder Orbit',
    description: 'Helical/stacked circular rings around Tower A with roof cap',
    config: baseConfig({ globalAltitudeM: 60, globalSpeedMs: 5 }),
    solidParams: {
      shape: 'cylinder', center: { ...DEMO_MAIN_TOWER.center }, radiusM: 34, sides: 12,
      standoffDistanceM: 16, bottomHeightM: 20, topHeightM: 74, layerIntervalM: 18,
      frontOverlapPct: 75, sideOverlapPct: 70, clockwise: true, gimbalPitchDeg: -15,
      includeTopCap: true, topCapAltitudeOffsetM: 24,
    },
  }),
  surfaceInspect: () => ({
    name: 'Tower Envelope Oriented Inspection',
    description: 'Surface-normal close-range oriented-shoot inspection of Tower A',
    config: baseConfig({ globalAltitudeM: 50, globalSpeedMs: 4 }),
    surfaceInspectParams: {
      volumes: [{ ...DEMO_CAMPUS_VOLUMES[0]!, footprint: clonePts(DEMO_CAMPUS_VOLUMES[0]!.footprint), baseHeightM: 14 }],
      standoffDistanceM: 14, horizontalSpacingM: 14, verticalSpacingM: 18,
      minClearanceM: 14, useOrientedShoot: false, zoomRatio: 2, hoverTimeSec: 1.5,
    },
  }),
  targetDetection: () => ({
    name: 'Campus Perimeter AI Security Patrol',
    description: 'Automated perimeter patrol with thermal/optical person & vehicle detection',
    droneId: 'm30t',
    config: baseConfig({ globalAltitudeM: 52, globalSpeedMs: 7 }),
    patrolParams: {
      mode: 'route', route: clonePts(DEMO_PATROL_ROUTE), polygon: clonePts(DEMO_SURVEY_POLYGON),
      altitudeM: 52, speedMs: 7, gimbalPitchDeg: -35, targetTypes: ['person', 'vehicle', 'fire'],
      scanHoverSec: 3, sweepSpacingM: 30, captureOnDetect: true, recordVideo: true,
    },
  }),
};

export const getDeterministicPresetId = (type: MissionType): string => `preset_campus_${type}`;

export function createCampusPresetMission(type: MissionType, droneId = 'm4e', customId?: string): Mission {
  const now = new Date().toISOString();
  const body = PRESET_FACTORIES[type]();
  return {
    id: customId ?? `mission_${type}_${Date.now().toString(36)}`, type,
    droneId: body.droneId ?? droneId, createdAt: now, updatedAt: now, waypoints: [], ...body,
  };
}

export interface SamplePresetMeta { type: MissionType; labelEn: string; labelZh: string; tag: string; tagZh: string; }

export const CAMPUS_SAMPLE_PRESETS: SamplePresetMeta[] = (
  [
    ['waypoint', 'Campus 3D Waypoint Tour', '园区三维航点巡游', 'WP', '航点'],
    ['facade', 'Tower South Facade Scan', '主楼南立面精细扫描', '3D', '立面'],
    ['mappingPrism', 'Tower 3D Prism Wrap', '主楼立体棱柱环绕', '3D', '棱柱'],
    ['mappingCylinder', 'Tower 360° Cylinder Orbit', '主楼 360° 圆柱环绕', 'ORBIT', '环绕'],
    ['surfaceInspect', 'Building Envelope Inspect', '贴近建筑表面巡检', '3D', '贴近'],
    ['mapping2d', 'Campus 2D Orthophoto', '园区二维正射建图', '2D', '正射'],
    ['mapping3d', 'Campus 5-Way Oblique 3D', '园区五向倾斜三维', '5-WAY', '五向'],
    ['mappingStrip', 'Utility Corridor Strip', '廊道带状航线扫描', 'STRIP', '带状'],
    ['targetDetection', 'Perimeter AI Patrol', '园区周界 AI 巡检', 'AI', 'AI'],
  ] as const
).map(([type, labelEn, labelZh, tag, tagZh]) => ({ type, labelEn, labelZh, tag, tagZh }));
