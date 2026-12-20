/**
 * OpenWayline Core Domain Types
 * Clean-room, MIT-licensed domain schema for 3D drone wayline planning
 * and DJI Open WPML 1.0.6 / OGC KML 2.2 compilation.
 */

export interface GeoPoint2D {
  lng: number;
  lat: number;
}

export interface GeoPoint3D extends GeoPoint2D {
  /** Altitude in meters (interpreted according to active HeightMode unless explicitly noted) */
  alt: number;
}

export interface EnuPoint {
  east: number;
  north: number;
  up: number;
}

/**
 * Supported altitude / vertical datum modes covering WPML 1.0.6
 * template.kml (heightMode) and waylines.wpml (executeHeightMode).
 */
export type HeightMode =
  | 'relativeToStartPoint'
  | 'EGM96'
  | 'WGS84'
  | 'aboveGroundLevel'
  | 'realTimeFollowSurface';

/**
 * All mission planning modes supported by OpenWayline.
 * `surfaceInspect` compiles to standard WPML `waypoint` for broad hardware compatibility.
 */
export type MissionType =
  | 'waypoint'
  | 'mapping2d'
  | 'mapping3d'
  | 'mappingStrip'
  | 'facade'
  | 'mappingPrism'
  | 'mappingCylinder'
  | 'surfaceInspect'
  | 'targetDetection';

/**
 * Public WPML 1.0.6 template types written into wpmz/template.kml.
 */
export type WpmlTemplateType =
  | 'waypoint'
  | 'mapping2d'
  | 'mapping3d'
  | 'mappingStrip'
  | 'facade'
  | 'mappingPrism'
  | 'mappingCylinder'
  | 'targetdetection'
  | 'targetDetection';

export type WaypointHeadingMode =
  | 'followWayline'
  | 'manually'
  | 'fixed'
  | 'smoothTransition'
  | 'towardPOI';

export type WaypointTurnMode =
  | 'toPointAndStopWithDiscontinuityCurvature'
  | 'toPointAndStopWithContinuityCurvature'
  | 'toPointAndPassWithContinuityCurvature'
  | 'coordinateTurn';

export type FinishAction =
  | 'goHome'
  | 'noAction'
  | 'autoLand'
  | 'gotoFirstWaypoint';

export type RcLostAction = 'goContinue' | 'executeLostAction';

export type ExitOnRcLostAction = 'goBack' | 'landing' | 'hover';

export type FlyToWaylineMode = 'safely' | 'pointToPoint';

export type GimbalPitchMode = 'manual' | 'usePointSetting';

export type WaypointActionType =
  | 'takePhoto'
  | 'startRecord'
  | 'stopRecord'
  | 'focus'
  | 'zoom'
  | 'customDirName'
  | 'gimbalRotate'
  | 'gimbalEvenlyRotate'
  | 'rotateYaw'
  | 'hover'
  | 'accurateShoot'
  | 'orientedShoot'
  | 'panoShot'
  | 'recordPointCloud'
  | 'targetDetection';

export interface ThermalCameraSpec {
  sensorWidthMm: number;
  sensorHeightMm: number;
  focalLengthMm: number;
  imageWidthPx: number;
  imageHeightPx: number;
  minShutterIntervalSec?: number;
}

export interface CameraSpec {
  sensorWidthMm: number;
  sensorHeightMm: number;
  focalLengthMm: number;
  /** 35mm-equivalent 1x focal length used by WPML `<wpml:focalLength>` (defaults to 24mm) */
  equivFocalLengthMm?: number;
  imageWidthPx: number;
  imageHeightPx: number;
  minZoom: number;
  maxZoom: number;
  minShutterIntervalSec: number;
  hasThermal: boolean;
  hasLrf: boolean;
  /** Default WPML `<wpml:imageFormat>` lens selection for waypoint missions (e.g. 'visable', 'visable,ir', 'wide,zoom') */
  defaultImageFormat?: string;
  /** WPML `<wpml:imageFormat>` lens selection for mapping templates (excludes 'zoom' on split-lens payloads) */
  mappingImageFormat?: string;
  /** Optional thermal sub-camera physical intrinsics for dual-sensor overlap checks */
  thermalCamera?: ThermalCameraSpec;
}

export interface GimbalSpec {
  minPitchDeg: number;
  maxPitchDeg: number;
  minYawDeg: number;
  maxYawDeg: number;
  supportsFreeYaw: boolean;
}

export interface FlightSpec {
  maxHorizontalSpeedMs: number;
  defaultSpeedMs: number;
  maxAscentSpeedMs: number;
  maxDescentSpeedMs: number;
  maxFlightTimeMin: number;
  maxServiceCeilingM: number;
  usableBatteryRatio: number;
  rtkSupported: boolean;
}

export interface DroneProfile {
  id: string;
  name: string;
  manufacturer: string;
  category: 'enterprise' | 'dock' | 'mapping' | 'generic';
  /** True for DJI Dock 2 / Dock 3 aircraft (M3D, M3TD, M4D, M4TD) */
  isDockAircraft?: boolean;
  droneEnumValue: number;
  /** Additional compatible WPML droneEnumValues accepted on import (e.g. 90 for M3D/M3TD RC) */
  altDroneEnumValues?: readonly number[];
  droneSubEnumValue: number;
  payloadEnumValue: number;
  payloadSubEnumValue: number;
  payloadPositionIndex: number;
  /** Hardware support for realTimeFollowSurface sensor mode (default true unless explicitly false) */
  supportsRealtimeFollow?: boolean;
  /** Supported mission types on real DJI firmware (omit when all modes are supported) */
  supportedMissionTypes?: readonly MissionType[];
  camera: CameraSpec;
  gimbal: GimbalSpec;
  flight: FlightSpec;
}

export interface WaypointAction {
  id: string;
  type: WaypointActionType;
  gimbalPitchDeg?: number;
  gimbalYawDeg?: number;
  gimbalRollDeg?: number;
  aircraftHeadingDeg?: number;
  aircraftPathMode?: 'clockwise' | 'counterClockwise';
  focalLengthMm?: number;
  zoomRatio?: number;
  /** When true, emits `<wpml:isUseFocalFactor>1</wpml:isUseFocalFactor>` on zoom actions */
  useFocalFactor?: boolean;
  hoverTimeSec?: number;
  fileSuffix?: string;
  directoryName?: string;
  payloadLensIndex?: string;
  useGlobalPayloadLensIndex?: boolean;
  targetPoint?: GeoPoint3D;
  panoMode?: 'panoShot_360' | 'panoShot_180' | 'panoShot_wide';
  orientedPhotoMode?: 'normalPhoto' | 'lowLightSmartShooting';
  recordPointCloudOperate?: 'startRecord' | 'stopRecord' | 'pauseRecord' | 'resumeRecord';
  targetTypes?: PatrolTargetType[];
  imageWidthPx?: number;
  imageHeightPx?: number;
  afPos?: number;
  focusX?: number;
  focusY?: number;
  orientedFilePath?: string;
  orientedFileMd5?: string;
  orientedFileSize?: number;
  accurateFrameValid?: boolean;
}

/**
 * Continuous capture or span trigger spanning an inclusive waypoint leg `[startIndex, endIndex]`
 * compiled into WPML 1.0.6 `multipleDistance`, `multipleTiming`, or `betweenAdjacentPointsIncludeFirstPoint` actionGroups.
 */
export interface SegmentActionTrigger {
  startIndex: number;
  endIndex: number;
  triggerType:
    | 'multipleDistance'
    | 'multipleTiming'
    | 'betweenAdjacentPointsIncludeFirstPoint';
  /** Interval in meters (`multipleDistance`) or seconds (`multipleTiming`) */
  triggerParam: number;
  action: WaypointAction;
  passIndex?: number;
}

export interface Waypoint {
  id: string;
  index: number;
  lng: number;
  lat: number;
  /** Height expressed in the mission's active heightMode */
  alt: number;
  /** Computed WGS84 ellipsoidal height in meters */
  ellipsoidAlt?: number;
  /** Computed EGM96 orthometric height in meters */
  egm96Alt?: number;
  /** Sampled terrain/ground elevation in meters (when ElevationGrid is available) */
  groundAlt?: number;
  speedMs?: number;
  useGlobalSpeed?: boolean;
  headingDeg?: number;
  headingMode?: WaypointHeadingMode;
  gimbalPitchDeg?: number;
  gimbalYawDeg?: number;
  turnMode?: WaypointTurnMode;
  turnDampingDistM?: number;
  useStraightLine?: boolean;
  poiPoint?: GeoPoint3D;
  actions: WaypointAction[];
  passIndex?: number;
  label?: string;
}

export interface AreaMappingParams {
  polygon: GeoPoint2D[];
  altitudeM: number;
  targetGsdCm?: number;
  useGsd?: boolean;
  frontOverlapPct: number;
  sideOverlapPct: number;
  flightAngleDeg: number;
  marginM: number;
  gimbalPitchDeg: number;
  elevationOptimize: boolean;
  /** True for 5-way oblique mapping3d (1 nadir + 4 orthogonal oblique passes) */
  obliqueMode?: boolean;
  obliqueGimbalPitchDeg?: number;
  obliqueSpeedMs?: number;
  shootMode: 'time' | 'distance';
  hoverAtWaypoints?: boolean;
}

export interface StripMappingParams {
  polyline: GeoPoint2D[];
  leftExtendM: number;
  rightExtendM: number;
  altitudeM: number;
  frontOverlapPct: number;
  sideOverlapPct: number;
  /** 0 disables segmentation; >0 splits long corridors into blocks of this length */
  cuttingDistanceM: number;
  includeCenterLine: boolean;
  gimbalPitchDeg: number;
  shootMode: 'time' | 'distance';
  hoverAtWaypoints?: boolean;
}

export interface FacadeParams {
  /** Baseline along the building/structure face (at least 2 vertices) */
  baseline: GeoPoint2D[];
  standoffDistanceM: number;
  /** Which side of baseline direction to offset outward */
  side: 'left' | 'right';
  bottomHeightM: number;
  topHeightM: number;
  /** 0 = vertical wall; positive tilts backward away from flight plane */
  inclinationDeg: number;
  frontOverlapPct: number;
  sideOverlapPct: number;
  scanPattern: 'horizontal' | 'vertical';
  gimbalPitchDeg: number;
  extendEndsM?: number;
  /** When true, stops and takes discrete photos at each grid station; default false uses continuous multipleDistance capture */
  hoverAtWaypoints?: boolean;
}

export interface SolidOrbitParams {
  shape: 'prism' | 'cylinder';
  center: GeoPoint2D;
  radiusM: number;
  footprint?: GeoPoint2D[];
  sides?: number;
  standoffDistanceM: number;
  bottomHeightM: number;
  topHeightM: number;
  layerIntervalM?: number;
  frontOverlapPct: number;
  sideOverlapPct: number;
  clockwise: boolean;
  gimbalPitchDeg: number;
  includeTopCap: boolean;
  topCapAltitudeOffsetM: number;
}

export interface InspectVolume {
  id: string;
  name?: string;
  footprint: GeoPoint2D[];
  baseHeightM: number;
  topHeightM: number;
  inspectRoof?: boolean;
}

export interface SurfaceSamplePoint {
  position: GeoPoint3D;
  /** Outward surface normal in local ENU coordinates */
  normal: EnuPoint;
  label?: string;
}

export interface SurfaceInspectParams {
  volumes: InspectVolume[];
  samplePoints?: SurfaceSamplePoint[];
  standoffDistanceM: number;
  horizontalSpacingM: number;
  verticalSpacingM: number;
  minClearanceM: number;
  /** Default false emits universal rotateYaw+gimbalRotate+takePhoto; true opts into orientedShoot */
  useOrientedShoot: boolean;
  zoomRatio?: number;
  hoverTimeSec?: number;
}

export type PatrolTargetType =
  | 'person'
  | 'vehicle'
  | 'boat'
  | 'fire'
  | 'smoke'
  | 'custom';

export interface PatrolParams {
  mode: 'route' | 'area';
  route: GeoPoint2D[];
  polygon: GeoPoint2D[];
  altitudeM: number;
  speedMs: number;
  gimbalPitchDeg: number;
  targetTypes: PatrolTargetType[];
  scanHoverSec: number;
  sweepSpacingM?: number;
  captureOnDetect: boolean;
  recordVideo: boolean;
}

export interface MissionGlobalConfig {
  takeoffPoint: GeoPoint3D;
  heightMode: HeightMode;
  globalAltitudeM: number;
  globalSpeedMs: number;
  takeoffSecurityHeightM: number;
  transitionalSpeedMs: number;
  flyToWaylineMode: FlyToWaylineMode;
  finishAction: FinishAction;
  exitOnRcLost: RcLostAction;
  executeRcLostAction: ExitOnRcLostAction;
  globalHeadingMode: WaypointHeadingMode;
  globalTurnMode: WaypointTurnMode;
  gimbalPitchMode: GimbalPitchMode;
  terrainFollowSpacingM?: number;
  autoRthAltitudeM?: number;
  shutterSpeedSec?: number;
}

export interface NoFlyZone {
  id: string;
  name: string;
  polygon: GeoPoint2D[];
  minAltM?: number;
  maxAltM?: number;
  severity?: 'prohibited' | 'restricted' | 'warning';
  source?: string;
}

export interface Mission {
  id: string;
  name: string;
  description?: string;
  type: MissionType;
  droneId: string;
  createdAt: string;
  updatedAt: string;
  author?: string;
  config: MissionGlobalConfig;
  waypoints: Waypoint[];
  /** Optional continuous segment triggers preserved on imported or manual waypoint missions */
  actionTriggers?: SegmentActionTrigger[];
  areaParams?: AreaMappingParams;
  stripParams?: StripMappingParams;
  facadeParams?: FacadeParams;
  solidParams?: SolidOrbitParams;
  surfaceInspectParams?: SurfaceInspectParams;
  patrolParams?: PatrolParams;
  noFlyZones?: NoFlyZone[];
  metadata?: Record<string, unknown>;
}

export interface ElevationGrid {
  width: number;
  height: number;
  /** [minLng, minLat, maxLng, maxLat] in WGS84 degrees */
  bbox: [number, number, number, number];
  /** Row-major elevation values in meters (row 0 = maxLat / north, col 0 = minLng / west) */
  data: Float32Array;
  noDataValue?: number;
  verticalDatum?: 'EGM96' | 'WGS84';
  sourceName?: string;
}

export interface ElevationSample {
  distanceM: number;
  lng: number;
  lat: number;
  flightAltM: number;
  flightEllipsoidAltM: number;
  groundAltM: number;
  aglM: number;
  waypointIndex?: number;
}

export interface FlightStats {
  totalDistanceM: number;
  horizontalDistanceM: number;
  verticalDistanceM: number;
  estimatedDurationSec: number;
  waypointCount: number;
  photoCount: number;
  estimatedGsdCm: number;
  areaSqm: number;
  minAltitudeM: number;
  maxAltitudeM: number;
  minAglM: number;
  estimatedBatteryPct: number;
  recommendedBatteries: number;
  batterySplitWaypointIndices: number[];
  elevationProfile: ElevationSample[];
}

export type SafetyDomain =
  | 'ALTITUDE_LIMIT'
  | 'TERRAIN_CLEARANCE'
  | 'SHUTTER_MOTION_BLUR'
  | 'GIMBAL_LIMIT'
  | 'NFZ_CONFLICT'
  | 'BATTERY_ENDURANCE';

export type SafetySeverity = 'error' | 'warning' | 'info';

export interface SafetyIssue {
  id: string;
  domain: SafetyDomain;
  severity: SafetySeverity;
  code: string;
  title: string;
  message: string;
  waypointIndex?: number;
  position?: GeoPoint3D;
  actualValue?: number;
  limitValue?: number;
  unit?: string;
  suggestion?: string;
}

export interface SafetyReport {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issues: SafetyIssue[];
  domainStatus: Record<SafetyDomain, 'pass' | 'warning' | 'error'>;
}

export interface SafetyValidatorOptions {
  maxAltitudeM?: number;
  minTerrainClearanceM?: number;
  maxBlurPixels?: number;
  shutterSpeedSec?: number;
  batteryReservePct?: number;
  elevationGrid?: ElevationGrid;
  noFlyZones?: NoFlyZone[];
}

export type DjiComplianceSeverity = 'error' | 'warning' | 'info';

export type DjiComplianceRuleId =
  | 'ARCHIVE_XML_NAMESPACE'
  | 'DRONE_PAYLOAD_PAIRING'
  | 'MISSION_CONFIG_BOUNDS'
  | 'CONTIGUOUS_WAYPOINT_INDEX'
  | 'MIN_WAYPOINT_SPACING'
  | 'WAYPOINT_SPEED_BOUNDS'
  | 'FIRST_LAST_STOP_TURN'
  | 'TURN_DAMPING_INVARIANT'
  | 'TOWARD_POI_VALID'
  | 'EXECUTE_HEIGHT_MODE'
  | 'CONTIGUOUS_ACTION_GROUP_ID'
  | 'ACTION_GROUP_INDEX_BOUNDS'
  | 'CONTINUOUS_TRIGGER_PARAM'
  | 'BETWEEN_POINTS_SPAN'
  | 'GIMBAL_ANGLE_BOUNDS'
  | 'ZOOM_FOCAL_LENGTH_BOUNDS'
  | 'ORIENTED_SHOOT_MD5'
  | 'FINITE_NUMERIC_VALUES'
  | 'STRICT_TEMPLATE_SCHEMA';

export interface DjiComplianceIssue {
  ruleId: DjiComplianceRuleId;
  severity: DjiComplianceSeverity;
  message: string;
  file?: 'archive' | 'template.kml' | 'waylines.wpml';
  folderIndex?: number;
  waypointIndex?: number;
  actualValue?: number | string;
  expected?: string;
}

export interface DjiComplianceOptions {
  /** When true, also enforces zero `<ExtendedData>` and strictly official WPML templateType values in `template.kml` */
  strictTemplate?: boolean;
}

export interface DjiComplianceReport {
  compliant: boolean;
  /** 0..100 compliance score */
  score: number;
  checkedRules: number;
  passedRules: number;
  strictTemplate: boolean;
  issues: DjiComplianceIssue[];
  summary: string;
}

export interface CameraFrustum {
  origin: GeoPoint3D;
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
  hfovDeg: number;
  vfovDeg: number;
  nearDistanceM: number;
  farDistanceM: number;
  /** [TopLeft, TopRight, BottomRight, BottomLeft] */
  nearCorners: [GeoPoint3D, GeoPoint3D, GeoPoint3D, GeoPoint3D];
  /** [TopLeft, TopRight, BottomRight, BottomLeft] */
  farCorners: [GeoPoint3D, GeoPoint3D, GeoPoint3D, GeoPoint3D];
  groundFootprint: GeoPoint3D[];
  centerRayGroundHit?: GeoPoint3D;
  gsdCm?: number;
}

export interface WaylineSegment {
  startIndex: number;
  endIndex: number;
  label?: string;
  passIndex?: number;
  actionTriggers?: SegmentActionTrigger[];
}

export interface CompiledWayline {
  missionId: string;
  missionType: MissionType;
  wpmlTemplateType: WpmlTemplateType;
  drone: DroneProfile;
  waypoints: Waypoint[];
  segments: WaylineSegment[];
  actionTriggers?: SegmentActionTrigger[];
  stats: FlightStats;
  safety: SafetyReport;
  warnings: string[];
}

export interface PlanMissionOptions {
  elevationGrid?: ElevationGrid;
  noFlyZones?: NoFlyZone[];
  safetyLimits?: SafetyValidatorOptions;
}

export interface CompileKmzOptions extends PlanMissionOptions {
  author?: string;
  /**
   * When true, strips `<ExtendedData>` from `template.kml` and maps all non-standard
   * templateTypes to official WPML 1.0.6 templateTypes for strict DJI Pilot 2 / Dock 2 / Dock 3 compatibility.
   */
  djiStrictMode?: boolean;
}

export interface CompileKmzResult {
  kmzBytes: Uint8Array;
  templateKml: string;
  waylinesWpml: string;
  compiled: CompiledWayline;
  stats: FlightStats;
  safety: SafetyReport;
  djiCompliance: DjiComplianceReport;
}

export interface ParseKmzResult {
  mission: Mission;
  templateKml: string;
  waylinesWpml: string;
  compiled: CompiledWayline;
  warnings: string[];
}
