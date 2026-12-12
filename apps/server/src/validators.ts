/**
 * Input validation, field-allowlist construction, and prototype-pollution
 * sanitization for `@open-wayline/server` REST payloads.
 */

import { randomUUID } from 'node:crypto';
import type {
  AreaMappingParams,
  EnuPoint,
  ExitOnRcLostAction,
  FacadeParams,
  FinishAction,
  FlyToWaylineMode,
  GeoPoint2D,
  GeoPoint3D,
  GimbalPitchMode,
  HeightMode,
  InspectVolume,
  Mission,
  MissionGlobalConfig,
  MissionType,
  NoFlyZone,
  PatrolParams,
  PatrolTargetType,
  RcLostAction,
  SafetyValidatorOptions,
  SegmentActionTrigger,
  SolidOrbitParams,
  StripMappingParams,
  SurfaceInspectParams,
  SurfaceSamplePoint,
  Waypoint,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '@open-wayline/core';
import { HttpError } from './http-utils.js';
import {
  assertSafeResourceId,
  type MissionRecord,
  type ModelAssetRecord,
  type ModelAssetType,
  type NoFlyZoneRecord,
} from './storage.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_MISSION_TYPES = new Set<MissionType>([
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'facade',
  'mappingPrism',
  'mappingCylinder',
  'surfaceInspect',
  'targetDetection',
]);

const VALID_HEIGHT_MODES = new Set<HeightMode>([
  'relativeToStartPoint',
  'EGM96',
  'WGS84',
  'aboveGroundLevel',
  'realTimeFollowSurface',
]);

const VALID_FLY_TO_WAYLINE_MODES = new Set<FlyToWaylineMode>(['safely', 'pointToPoint']);
const VALID_FINISH_ACTIONS = new Set<FinishAction>([
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
]);
const VALID_RC_LOST_ACTIONS = new Set<RcLostAction>(['goContinue', 'executeLostAction']);
const VALID_EXIT_RC_LOST_ACTIONS = new Set<ExitOnRcLostAction>(['goBack', 'landing', 'hover']);
const VALID_HEADING_MODES = new Set<WaypointHeadingMode>([
  'followWayline',
  'manually',
  'fixed',
  'smoothTransition',
  'towardPOI',
]);
const VALID_TURN_MODES = new Set<WaypointTurnMode>([
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'coordinateTurn',
]);
const VALID_GIMBAL_PITCH_MODES = new Set<GimbalPitchMode>(['manual', 'usePointSetting']);
const VALID_ACTION_TYPES = new Set<WaypointActionType>([
  'takePhoto',
  'startRecord',
  'stopRecord',
  'focus',
  'zoom',
  'customDirName',
  'gimbalRotate',
  'gimbalEvenlyRotate',
  'rotateYaw',
  'hover',
  'accurateShoot',
  'orientedShoot',
  'panoShot',
  'recordPointCloud',
]);
const VALID_PANO_MODES = new Set(['panoShot_360', 'panoShot_180', 'panoShot_wide']);
const VALID_ORIENTED_MODES = new Set(['normalPhoto', 'lowLightSmartShooting']);
const VALID_PATROL_TARGETS = new Set<PatrolTargetType>([
  'person',
  'vehicle',
  'boat',
  'fire',
  'smoke',
  'custom',
]);
const VALID_MODEL_ASSET_TYPES = new Set<ModelAssetType>([
  '3dtiles',
  'gltf',
  'glb',
  'geotiff-dem',
]);
const VALID_NFZ_SEVERITIES = new Set(['prohibited', 'restricted', 'warning']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function requireFiniteNumber(value: unknown, fieldPath: string): number {
  if (!isFiniteNumber(value)) {
    throw new HttpError(400, 'INVALID_NUMBER', `${fieldPath} must be a finite number.`);
  }
  return value;
}

function optionalFiniteNumber(value: unknown, fieldPath: string): number | undefined {
  if (value === undefined) return undefined;
  return requireFiniteNumber(value, fieldPath);
}

function validateEnum<T extends string>(
  value: unknown,
  allowed: Set<T>,
  fieldPath: string,
  defaultValue?: T,
): T {
  if (value === undefined) {
    if (defaultValue !== undefined) return defaultValue;
    throw new HttpError(
      400,
      'MISSING_FIELD',
      `${fieldPath} is required. Expected one of: ${Array.from(allowed).join(', ')}.`,
    );
  }
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw new HttpError(
      400,
      'INVALID_ENUM',
      `Invalid ${fieldPath} "${String(value)}". Expected one of: ${Array.from(allowed).join(', ')}.`,
    );
  }
  return value as T;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) {
    throw new HttpError(400, 'METADATA_TOO_DEEP', 'Metadata nesting exceeds maximum depth.');
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const sanitized = sanitizeJsonValue(value[key], depth + 1);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  }
  return undefined;
}

function sanitizeMetadata(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_METADATA', '`metadata` must be a plain JSON object.');
  }
  return sanitizeJsonValue(value, 0) as Record<string, unknown>;
}

function validateGeoPoint2D(value: unknown, fieldPath: string): GeoPoint2D {
  if (!isRecord(value) || !isFiniteNumber(value.lng) || !isFiniteNumber(value.lat)) {
    throw new HttpError(
      400,
      'INVALID_COORDINATE',
      `${fieldPath} must contain finite numeric lng and lat.`,
    );
  }
  if (value.lng < -180 || value.lng > 180 || value.lat < -90 || value.lat > 90) {
    throw new HttpError(
      400,
      'COORDINATE_OUT_OF_RANGE',
      `${fieldPath} coordinates are out of WGS84 range.`,
    );
  }
  return { lng: value.lng, lat: value.lat };
}

function validateGeoPoint3D(value: unknown, fieldPath: string): GeoPoint3D {
  const pt2d = validateGeoPoint2D(value, fieldPath);
  const alt = requireFiniteNumber((value as Record<string, unknown>).alt, `${fieldPath}.alt`);
  return { ...pt2d, alt };
}

function validateGeoPointArray(
  value: unknown,
  minItems: number,
  fieldPath: string,
): GeoPoint2D[] {
  if (!Array.isArray(value) || value.length < minItems) {
    throw new HttpError(
      400,
      'INVALID_GEOMETRY',
      `${fieldPath} must be an array of at least ${minItems} { lng, lat } points.`,
    );
  }
  return value.map((pt, idx) => validateGeoPoint2D(pt, `${fieldPath}[${idx}]`));
}

function validateEnuPoint(value: unknown, fieldPath: string): EnuPoint {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_ENU_POINT', `${fieldPath} must be an object { east, north, up }.`);
  }
  return {
    east: requireFiniteNumber(value.east, `${fieldPath}.east`),
    north: requireFiniteNumber(value.north, `${fieldPath}.north`),
    up: requireFiniteNumber(value.up, `${fieldPath}.up`),
  };
}

function validateWaypointAction(value: unknown, fieldPath: string): WaypointAction {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_ACTION', `${fieldPath} must be a plain object.`);
  }
  const type = validateEnum(value.type, VALID_ACTION_TYPES, `${fieldPath}.type`);
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID();

  const action: WaypointAction = { id, type };
  const gimbalPitchDeg = optionalFiniteNumber(value.gimbalPitchDeg, `${fieldPath}.gimbalPitchDeg`);
  const gimbalYawDeg = optionalFiniteNumber(value.gimbalYawDeg, `${fieldPath}.gimbalYawDeg`);
  const gimbalRollDeg = optionalFiniteNumber(value.gimbalRollDeg, `${fieldPath}.gimbalRollDeg`);
  const aircraftHeadingDeg = optionalFiniteNumber(value.aircraftHeadingDeg, `${fieldPath}.aircraftHeadingDeg`);
  const focalLengthMm = optionalFiniteNumber(value.focalLengthMm, `${fieldPath}.focalLengthMm`);
  const zoomRatio = optionalFiniteNumber(value.zoomRatio, `${fieldPath}.zoomRatio`);
  const hoverTimeSec = optionalFiniteNumber(value.hoverTimeSec, `${fieldPath}.hoverTimeSec`);
  const imageWidthPx = optionalFiniteNumber(value.imageWidthPx, `${fieldPath}.imageWidthPx`);
  const imageHeightPx = optionalFiniteNumber(value.imageHeightPx, `${fieldPath}.imageHeightPx`);
  const afPos = optionalFiniteNumber(value.afPos, `${fieldPath}.afPos`);
  const focusX = optionalFiniteNumber(value.focusX, `${fieldPath}.focusX`);
  const focusY = optionalFiniteNumber(value.focusY, `${fieldPath}.focusY`);

  if (gimbalPitchDeg !== undefined) action.gimbalPitchDeg = gimbalPitchDeg;
  if (gimbalYawDeg !== undefined) action.gimbalYawDeg = gimbalYawDeg;
  if (gimbalRollDeg !== undefined) action.gimbalRollDeg = gimbalRollDeg;
  if (aircraftHeadingDeg !== undefined) action.aircraftHeadingDeg = aircraftHeadingDeg;
  if (focalLengthMm !== undefined) action.focalLengthMm = focalLengthMm;
  if (zoomRatio !== undefined) action.zoomRatio = zoomRatio;
  if (typeof value.useFocalFactor === 'boolean') action.useFocalFactor = value.useFocalFactor;
  if (hoverTimeSec !== undefined) {
    if (hoverTimeSec < 0) {
      throw new HttpError(400, 'INVALID_ACTION', `${fieldPath}.hoverTimeSec must be >= 0.`);
    }
    action.hoverTimeSec = hoverTimeSec;
  }
  if (typeof value.fileSuffix === 'string') action.fileSuffix = value.fileSuffix;
  if (typeof value.directoryName === 'string') action.directoryName = value.directoryName;
  if (typeof value.payloadLensIndex === 'string') action.payloadLensIndex = value.payloadLensIndex;
  if (typeof value.useGlobalPayloadLensIndex === 'boolean') {
    action.useGlobalPayloadLensIndex = value.useGlobalPayloadLensIndex;
  }
  if (value.targetPoint !== undefined) {
    action.targetPoint = validateGeoPoint3D(value.targetPoint, `${fieldPath}.targetPoint`);
  }
  if (value.panoMode !== undefined) {
    if (typeof value.panoMode !== 'string' || !VALID_PANO_MODES.has(value.panoMode)) {
      throw new HttpError(400, 'INVALID_ACTION', `${fieldPath}.panoMode is invalid.`);
    }
    action.panoMode = value.panoMode as WaypointAction['panoMode'];
  }
  if (value.orientedPhotoMode !== undefined) {
    if (
      typeof value.orientedPhotoMode !== 'string' ||
      !VALID_ORIENTED_MODES.has(value.orientedPhotoMode)
    ) {
      throw new HttpError(400, 'INVALID_ACTION', `${fieldPath}.orientedPhotoMode is invalid.`);
    }
    action.orientedPhotoMode = value.orientedPhotoMode as WaypointAction['orientedPhotoMode'];
  }
  if (imageWidthPx !== undefined) action.imageWidthPx = imageWidthPx;
  if (imageHeightPx !== undefined) action.imageHeightPx = imageHeightPx;
  if (afPos !== undefined) action.afPos = afPos;
  if (focusX !== undefined) action.focusX = focusX;
  if (focusY !== undefined) action.focusY = focusY;

  return action;
}

function validateWaypoint(value: unknown, idx: number): Waypoint {
  const path = `waypoints[${idx}]`;
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_WAYPOINT', `${path} must be a plain object.`);
  }
  const pos = validateGeoPoint3D(value, path);
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : `wp-${idx + 1}`;
  const index = isFiniteNumber(value.index) ? Math.max(0, Math.floor(value.index)) : idx;

  if (value.actions !== undefined && !Array.isArray(value.actions)) {
    throw new HttpError(400, 'INVALID_WAYPOINT', `${path}.actions must be an array.`);
  }
  const actions = Array.isArray(value.actions)
    ? value.actions.map((act, aIdx) => validateWaypointAction(act, `${path}.actions[${aIdx}]`))
    : [];

  const wp: Waypoint = {
    id,
    index,
    lng: pos.lng,
    lat: pos.lat,
    alt: pos.alt,
    actions,
  };

  const ellipsoidAlt = optionalFiniteNumber(value.ellipsoidAlt, `${path}.ellipsoidAlt`);
  const egm96Alt = optionalFiniteNumber(value.egm96Alt, `${path}.egm96Alt`);
  const groundAlt = optionalFiniteNumber(value.groundAlt, `${path}.groundAlt`);
  const speedMs = optionalFiniteNumber(value.speedMs, `${path}.speedMs`);
  const headingDeg = optionalFiniteNumber(value.headingDeg, `${path}.headingDeg`);
  const gimbalPitchDeg = optionalFiniteNumber(value.gimbalPitchDeg, `${path}.gimbalPitchDeg`);
  const gimbalYawDeg = optionalFiniteNumber(value.gimbalYawDeg, `${path}.gimbalYawDeg`);
  const turnDampingDistM = optionalFiniteNumber(value.turnDampingDistM, `${path}.turnDampingDistM`);
  const passIndex = optionalFiniteNumber(value.passIndex, `${path}.passIndex`);

  if (ellipsoidAlt !== undefined) wp.ellipsoidAlt = ellipsoidAlt;
  if (egm96Alt !== undefined) wp.egm96Alt = egm96Alt;
  if (groundAlt !== undefined) wp.groundAlt = groundAlt;
  if (speedMs !== undefined) {
    if (speedMs <= 0) {
      throw new HttpError(400, 'INVALID_WAYPOINT', `${path}.speedMs must be > 0.`);
    }
    wp.speedMs = speedMs;
  }
  if (typeof value.useGlobalSpeed === 'boolean') wp.useGlobalSpeed = value.useGlobalSpeed;
  if (headingDeg !== undefined) wp.headingDeg = headingDeg;
  if (value.headingMode !== undefined) {
    wp.headingMode = validateEnum(value.headingMode, VALID_HEADING_MODES, `${path}.headingMode`);
  }
  if (gimbalPitchDeg !== undefined) wp.gimbalPitchDeg = gimbalPitchDeg;
  if (gimbalYawDeg !== undefined) wp.gimbalYawDeg = gimbalYawDeg;
  if (value.turnMode !== undefined) {
    wp.turnMode = validateEnum(value.turnMode, VALID_TURN_MODES, `${path}.turnMode`);
  }
  if (turnDampingDistM !== undefined) wp.turnDampingDistM = turnDampingDistM;
  if (typeof value.useStraightLine === 'boolean') wp.useStraightLine = value.useStraightLine;
  if (value.poiPoint !== undefined) {
    wp.poiPoint = validateGeoPoint3D(value.poiPoint, `${path}.poiPoint`);
  }
  if (passIndex !== undefined) wp.passIndex = passIndex;
  if (typeof value.label === 'string') wp.label = value.label;

  return wp;
}

function validateAreaParams(value: unknown): AreaMappingParams {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_AREA_PARAMS', '`areaParams` must be a plain object.');
  }
  const polygon = validateGeoPointArray(value.polygon, 3, 'areaParams.polygon');
  const shootMode =
    value.shootMode === undefined
      ? 'distance'
      : value.shootMode === 'time' || value.shootMode === 'distance'
        ? value.shootMode
        : (() => {
            throw new HttpError(400, 'INVALID_AREA_PARAMS', 'areaParams.shootMode must be "time" or "distance".');
          })();

  const out: AreaMappingParams = {
    polygon,
    altitudeM: requireFiniteNumber(value.altitudeM, 'areaParams.altitudeM'),
    frontOverlapPct: requireFiniteNumber(value.frontOverlapPct, 'areaParams.frontOverlapPct'),
    sideOverlapPct: requireFiniteNumber(value.sideOverlapPct, 'areaParams.sideOverlapPct'),
    flightAngleDeg: requireFiniteNumber(value.flightAngleDeg, 'areaParams.flightAngleDeg'),
    marginM: requireFiniteNumber(value.marginM, 'areaParams.marginM'),
    gimbalPitchDeg: requireFiniteNumber(value.gimbalPitchDeg, 'areaParams.gimbalPitchDeg'),
    elevationOptimize: Boolean(value.elevationOptimize),
    shootMode,
  };
  const targetGsdCm = optionalFiniteNumber(value.targetGsdCm, 'areaParams.targetGsdCm');
  const obliqueGimbalPitchDeg = optionalFiniteNumber(value.obliqueGimbalPitchDeg, 'areaParams.obliqueGimbalPitchDeg');
  const obliqueSpeedMs = optionalFiniteNumber(value.obliqueSpeedMs, 'areaParams.obliqueSpeedMs');
  if (targetGsdCm !== undefined) out.targetGsdCm = targetGsdCm;
  if (typeof value.useGsd === 'boolean') out.useGsd = value.useGsd;
  if (typeof value.obliqueMode === 'boolean') out.obliqueMode = value.obliqueMode;
  if (obliqueGimbalPitchDeg !== undefined) out.obliqueGimbalPitchDeg = obliqueGimbalPitchDeg;
  if (obliqueSpeedMs !== undefined) out.obliqueSpeedMs = obliqueSpeedMs;
  if (typeof value.hoverAtWaypoints === 'boolean') out.hoverAtWaypoints = value.hoverAtWaypoints;
  return out;
}

function validateStripParams(value: unknown): StripMappingParams {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_STRIP_PARAMS', '`stripParams` must be a plain object.');
  }
  const shootMode =
    value.shootMode === undefined
      ? 'distance'
      : value.shootMode === 'time' || value.shootMode === 'distance'
        ? value.shootMode
        : (() => {
            throw new HttpError(400, 'INVALID_STRIP_PARAMS', 'stripParams.shootMode must be "time" or "distance".');
          })();
  return {
    polyline: validateGeoPointArray(value.polyline, 2, 'stripParams.polyline'),
    leftExtendM: requireFiniteNumber(value.leftExtendM, 'stripParams.leftExtendM'),
    rightExtendM: requireFiniteNumber(value.rightExtendM, 'stripParams.rightExtendM'),
    altitudeM: requireFiniteNumber(value.altitudeM, 'stripParams.altitudeM'),
    frontOverlapPct: requireFiniteNumber(value.frontOverlapPct, 'stripParams.frontOverlapPct'),
    sideOverlapPct: requireFiniteNumber(value.sideOverlapPct, 'stripParams.sideOverlapPct'),
    cuttingDistanceM: requireFiniteNumber(value.cuttingDistanceM, 'stripParams.cuttingDistanceM'),
    includeCenterLine: Boolean(value.includeCenterLine),
    gimbalPitchDeg: requireFiniteNumber(value.gimbalPitchDeg, 'stripParams.gimbalPitchDeg'),
    shootMode,
    ...(typeof value.hoverAtWaypoints === 'boolean'
      ? { hoverAtWaypoints: value.hoverAtWaypoints }
      : {}),
  };
}

function validateFacadeParams(value: unknown): FacadeParams {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_FACADE_PARAMS', '`facadeParams` must be a plain object.');
  }
  if (value.side !== 'left' && value.side !== 'right') {
    throw new HttpError(400, 'INVALID_FACADE_PARAMS', 'facadeParams.side must be "left" or "right".');
  }
  if (value.scanPattern !== 'horizontal' && value.scanPattern !== 'vertical') {
    throw new HttpError(
      400,
      'INVALID_FACADE_PARAMS',
      'facadeParams.scanPattern must be "horizontal" or "vertical".',
    );
  }
  const extendEndsM = optionalFiniteNumber(value.extendEndsM, 'facadeParams.extendEndsM');
  return {
    baseline: validateGeoPointArray(value.baseline, 2, 'facadeParams.baseline'),
    standoffDistanceM: requireFiniteNumber(value.standoffDistanceM, 'facadeParams.standoffDistanceM'),
    side: value.side,
    bottomHeightM: requireFiniteNumber(value.bottomHeightM, 'facadeParams.bottomHeightM'),
    topHeightM: requireFiniteNumber(value.topHeightM, 'facadeParams.topHeightM'),
    inclinationDeg: requireFiniteNumber(value.inclinationDeg, 'facadeParams.inclinationDeg'),
    frontOverlapPct: requireFiniteNumber(value.frontOverlapPct, 'facadeParams.frontOverlapPct'),
    sideOverlapPct: requireFiniteNumber(value.sideOverlapPct, 'facadeParams.sideOverlapPct'),
    scanPattern: value.scanPattern,
    gimbalPitchDeg: requireFiniteNumber(value.gimbalPitchDeg, 'facadeParams.gimbalPitchDeg'),
    ...(extendEndsM !== undefined ? { extendEndsM } : {}),
    ...(typeof value.hoverAtWaypoints === 'boolean'
      ? { hoverAtWaypoints: value.hoverAtWaypoints }
      : {}),
  };
}

function validateSolidParams(value: unknown): SolidOrbitParams {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_SOLID_PARAMS', '`solidParams` must be a plain object.');
  }
  if (value.shape !== 'prism' && value.shape !== 'cylinder') {
    throw new HttpError(400, 'INVALID_SOLID_PARAMS', 'solidParams.shape must be "prism" or "cylinder".');
  }
  const footprint =
    value.footprint !== undefined
      ? validateGeoPointArray(value.footprint, 3, 'solidParams.footprint')
      : undefined;
  const sides = optionalFiniteNumber(value.sides, 'solidParams.sides');
  const layerIntervalM = optionalFiniteNumber(value.layerIntervalM, 'solidParams.layerIntervalM');

  return {
    shape: value.shape,
    center: validateGeoPoint2D(value.center, 'solidParams.center'),
    radiusM: requireFiniteNumber(value.radiusM, 'solidParams.radiusM'),
    ...(footprint ? { footprint } : {}),
    ...(sides !== undefined ? { sides } : {}),
    standoffDistanceM: requireFiniteNumber(value.standoffDistanceM, 'solidParams.standoffDistanceM'),
    bottomHeightM: requireFiniteNumber(value.bottomHeightM, 'solidParams.bottomHeightM'),
    topHeightM: requireFiniteNumber(value.topHeightM, 'solidParams.topHeightM'),
    ...(layerIntervalM !== undefined ? { layerIntervalM } : {}),
    frontOverlapPct: requireFiniteNumber(value.frontOverlapPct, 'solidParams.frontOverlapPct'),
    sideOverlapPct: requireFiniteNumber(value.sideOverlapPct, 'solidParams.sideOverlapPct'),
    clockwise: Boolean(value.clockwise),
    gimbalPitchDeg: requireFiniteNumber(value.gimbalPitchDeg, 'solidParams.gimbalPitchDeg'),
    includeTopCap: Boolean(value.includeTopCap),
    topCapAltitudeOffsetM: requireFiniteNumber(
      value.topCapAltitudeOffsetM,
      'solidParams.topCapAltitudeOffsetM',
    ),
  };
}

function validateSurfaceInspectParams(value: unknown): SurfaceInspectParams {
  if (!isRecord(value)) {
    throw new HttpError(
      400,
      'INVALID_SURFACE_INSPECT_PARAMS',
      '`surfaceInspectParams` must be a plain object.',
    );
  }
  if (!Array.isArray(value.volumes)) {
    throw new HttpError(
      400,
      'INVALID_SURFACE_INSPECT_PARAMS',
      'surfaceInspectParams.volumes must be an array.',
    );
  }
  const volumes: InspectVolume[] = value.volumes.map((vol, idx) => {
    const vp = `surfaceInspectParams.volumes[${idx}]`;
    if (!isRecord(vol)) {
      throw new HttpError(400, 'INVALID_SURFACE_INSPECT_PARAMS', `${vp} must be an object.`);
    }
    return {
      id: typeof vol.id === 'string' && vol.id.trim() ? vol.id.trim() : `vol-${idx + 1}`,
      ...(typeof vol.name === 'string' ? { name: vol.name } : {}),
      footprint: validateGeoPointArray(vol.footprint, 3, `${vp}.footprint`),
      baseHeightM: requireFiniteNumber(vol.baseHeightM, `${vp}.baseHeightM`),
      topHeightM: requireFiniteNumber(vol.topHeightM, `${vp}.topHeightM`),
      ...(typeof vol.inspectRoof === 'boolean' ? { inspectRoof: vol.inspectRoof } : {}),
    };
  });

  let samplePoints: SurfaceSamplePoint[] | undefined;
  if (value.samplePoints !== undefined) {
    if (!Array.isArray(value.samplePoints)) {
      throw new HttpError(
        400,
        'INVALID_SURFACE_INSPECT_PARAMS',
        'surfaceInspectParams.samplePoints must be an array.',
      );
    }
    samplePoints = value.samplePoints.map((pt, idx) => {
      const sp = `surfaceInspectParams.samplePoints[${idx}]`;
      if (!isRecord(pt)) {
        throw new HttpError(400, 'INVALID_SURFACE_INSPECT_PARAMS', `${sp} must be an object.`);
      }
      return {
        position: validateGeoPoint3D(pt.position, `${sp}.position`),
        normal: validateEnuPoint(pt.normal, `${sp}.normal`),
        ...(typeof pt.label === 'string' ? { label: pt.label } : {}),
      };
    });
  }

  const zoomRatio = optionalFiniteNumber(value.zoomRatio, 'surfaceInspectParams.zoomRatio');
  const hoverTimeSec = optionalFiniteNumber(value.hoverTimeSec, 'surfaceInspectParams.hoverTimeSec');

  return {
    volumes,
    ...(samplePoints ? { samplePoints } : {}),
    standoffDistanceM: requireFiniteNumber(
      value.standoffDistanceM,
      'surfaceInspectParams.standoffDistanceM',
    ),
    horizontalSpacingM: requireFiniteNumber(
      value.horizontalSpacingM,
      'surfaceInspectParams.horizontalSpacingM',
    ),
    verticalSpacingM: requireFiniteNumber(
      value.verticalSpacingM,
      'surfaceInspectParams.verticalSpacingM',
    ),
    minClearanceM: requireFiniteNumber(value.minClearanceM, 'surfaceInspectParams.minClearanceM'),
    useOrientedShoot: Boolean(value.useOrientedShoot),
    ...(zoomRatio !== undefined ? { zoomRatio } : {}),
    ...(hoverTimeSec !== undefined ? { hoverTimeSec } : {}),
  };
}

function validatePatrolParams(value: unknown): PatrolParams {
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_PATROL_PARAMS', '`patrolParams` must be a plain object.');
  }
  if (value.mode !== 'route' && value.mode !== 'area') {
    throw new HttpError(400, 'INVALID_PATROL_PARAMS', 'patrolParams.mode must be "route" or "area".');
  }
  const route = Array.isArray(value.route)
    ? value.route.map((pt, idx) => validateGeoPoint2D(pt, `patrolParams.route[${idx}]`))
    : [];
  const polygon = Array.isArray(value.polygon)
    ? value.polygon.map((pt, idx) => validateGeoPoint2D(pt, `patrolParams.polygon[${idx}]`))
    : [];
  if (!Array.isArray(value.targetTypes)) {
    throw new HttpError(400, 'INVALID_PATROL_PARAMS', 'patrolParams.targetTypes must be an array.');
  }
  const targetTypes = value.targetTypes.map((t, idx) =>
    validateEnum(t, VALID_PATROL_TARGETS, `patrolParams.targetTypes[${idx}]`),
  );
  const speedMs = requireFiniteNumber(value.speedMs, 'patrolParams.speedMs');
  if (speedMs <= 0) {
    throw new HttpError(400, 'INVALID_PATROL_PARAMS', 'patrolParams.speedMs must be > 0.');
  }
  const sweepSpacingM = optionalFiniteNumber(value.sweepSpacingM, 'patrolParams.sweepSpacingM');
  return {
    mode: value.mode,
    route,
    polygon,
    altitudeM: requireFiniteNumber(value.altitudeM, 'patrolParams.altitudeM'),
    speedMs,
    gimbalPitchDeg: requireFiniteNumber(value.gimbalPitchDeg, 'patrolParams.gimbalPitchDeg'),
    targetTypes,
    scanHoverSec: requireFiniteNumber(value.scanHoverSec, 'patrolParams.scanHoverSec'),
    ...(sweepSpacingM !== undefined ? { sweepSpacingM } : {}),
    captureOnDetect: Boolean(value.captureOnDetect),
    recordVideo: Boolean(value.recordVideo),
  };
}

function validateActionTrigger(value: unknown, idx: number): SegmentActionTrigger {
  const path = `actionTriggers[${idx}]`;
  if (!isRecord(value)) {
    throw new HttpError(400, 'INVALID_ACTION_TRIGGER', `${path} must be a plain object.`);
  }
  const startIndex = Math.floor(requireFiniteNumber(value.startIndex, `${path}.startIndex`));
  const endIndex = Math.floor(requireFiniteNumber(value.endIndex, `${path}.endIndex`));
  if (startIndex < 0 || endIndex <= startIndex) {
    throw new HttpError(
      400,
      'INVALID_ACTION_TRIGGER',
      `${path} requires 0 <= startIndex < endIndex (at least 2 waypoints).`,
    );
  }
  if (value.triggerType !== 'multipleDistance' && value.triggerType !== 'multipleTiming') {
    throw new HttpError(
      400,
      'INVALID_ACTION_TRIGGER',
      `${path}.triggerType must be "multipleDistance" or "multipleTiming".`,
    );
  }
  const triggerParam = requireFiniteNumber(value.triggerParam, `${path}.triggerParam`);
  if (triggerParam <= 0) {
    throw new HttpError(400, 'INVALID_ACTION_TRIGGER', `${path}.triggerParam must be > 0.`);
  }
  const action = validateWaypointAction(value.action, `${path}.action`);
  const passIndex = optionalFiniteNumber(value.passIndex, `${path}.passIndex`);
  return {
    startIndex,
    endIndex,
    triggerType: value.triggerType,
    triggerParam,
    action,
    ...(passIndex !== undefined ? { passIndex } : {}),
  };
}

export function normalizeSafeId(rawId: unknown): string {
  if (rawId === undefined || rawId === null || rawId === '') {
    return randomUUID();
  }
  if (typeof rawId !== 'string') {
    throw new HttpError(400, 'INVALID_ID', 'Resource id must be a string.');
  }
  try {
    return assertSafeResourceId(rawId);
  } catch (err) {
    throw new HttpError(400, 'INVALID_ID', err instanceof Error ? err.message : String(err));
  }
}

export function validateMissionPayload(
  rawBody: unknown,
  options?: { forcedId?: string; existingCreatedAt?: string },
): MissionRecord {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, 'INVALID_MISSION', 'Mission payload must be a JSON object.');
  }

  // Accept either a raw Mission object or `{ mission: Mission }` wrapper
  const payload = isRecord(rawBody.mission) ? rawBody.mission : rawBody;

  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name) {
    throw new HttpError(400, 'MISSING_NAME', 'Mission `name` must be a non-empty string.');
  }

  const missionType = validateEnum(payload.type, VALID_MISSION_TYPES, 'type');

  const droneId = typeof payload.droneId === 'string' ? payload.droneId.trim() : '';
  if (!droneId) {
    throw new HttpError(400, 'MISSING_DRONE_ID', 'Mission `droneId` must be a non-empty string.');
  }

  if (!isRecord(payload.config)) {
    throw new HttpError(400, 'MISSING_CONFIG', 'Mission `config` object is required.');
  }

  const rawCfg = payload.config;
  const heightMode = validateEnum(rawCfg.heightMode, VALID_HEIGHT_MODES, 'config.heightMode');
  const takeoffPoint = validateGeoPoint3D(rawCfg.takeoffPoint, 'config.takeoffPoint');
  const globalAltitudeM = requireFiniteNumber(rawCfg.globalAltitudeM, 'config.globalAltitudeM');
  const globalSpeedMs = requireFiniteNumber(rawCfg.globalSpeedMs, 'config.globalSpeedMs');
  if (globalSpeedMs <= 0) {
    throw new HttpError(400, 'INVALID_SPEED', 'config.globalSpeedMs must be a positive number.');
  }

  const takeoffSecurityHeightM =
    optionalFiniteNumber(rawCfg.takeoffSecurityHeightM, 'config.takeoffSecurityHeightM') ?? 20;
  const transitionalSpeedMs =
    optionalFiniteNumber(rawCfg.transitionalSpeedMs, 'config.transitionalSpeedMs') ??
    Math.max(globalSpeedMs, 10);
  if (transitionalSpeedMs <= 0) {
    throw new HttpError(400, 'INVALID_SPEED', 'config.transitionalSpeedMs must be a positive number.');
  }

  const flyToWaylineMode = validateEnum(
    rawCfg.flyToWaylineMode,
    VALID_FLY_TO_WAYLINE_MODES,
    'config.flyToWaylineMode',
    'safely',
  );
  const finishAction = validateEnum(
    rawCfg.finishAction,
    VALID_FINISH_ACTIONS,
    'config.finishAction',
    'goHome',
  );
  const exitOnRcLost = validateEnum(
    rawCfg.exitOnRcLost,
    VALID_RC_LOST_ACTIONS,
    'config.exitOnRcLost',
    'executeLostAction',
  );
  const executeRcLostAction = validateEnum(
    rawCfg.executeRcLostAction,
    VALID_EXIT_RC_LOST_ACTIONS,
    'config.executeRcLostAction',
    'goBack',
  );
  const globalHeadingMode = validateEnum(
    rawCfg.globalHeadingMode,
    VALID_HEADING_MODES,
    'config.globalHeadingMode',
    'followWayline',
  );
  const globalTurnMode = validateEnum(
    rawCfg.globalTurnMode,
    VALID_TURN_MODES,
    'config.globalTurnMode',
    'toPointAndStopWithDiscontinuityCurvature',
  );
  const gimbalPitchMode = validateEnum(
    rawCfg.gimbalPitchMode,
    VALID_GIMBAL_PITCH_MODES,
    'config.gimbalPitchMode',
    'usePointSetting',
  );

  const terrainFollowSpacingM = optionalFiniteNumber(
    rawCfg.terrainFollowSpacingM,
    'config.terrainFollowSpacingM',
  );
  if (terrainFollowSpacingM !== undefined && terrainFollowSpacingM <= 0) {
    throw new HttpError(400, 'INVALID_CONFIG', 'config.terrainFollowSpacingM must be > 0.');
  }
  const autoRthAltitudeM = optionalFiniteNumber(rawCfg.autoRthAltitudeM, 'config.autoRthAltitudeM');
  const shutterSpeedSec = optionalFiniteNumber(rawCfg.shutterSpeedSec, 'config.shutterSpeedSec');
  if (shutterSpeedSec !== undefined && shutterSpeedSec <= 0) {
    throw new HttpError(400, 'INVALID_CONFIG', 'config.shutterSpeedSec must be > 0.');
  }

  const config: MissionGlobalConfig = {
    takeoffPoint,
    heightMode,
    globalAltitudeM,
    globalSpeedMs,
    takeoffSecurityHeightM,
    transitionalSpeedMs,
    flyToWaylineMode,
    finishAction,
    exitOnRcLost,
    executeRcLostAction,
    globalHeadingMode,
    globalTurnMode,
    gimbalPitchMode,
    ...(terrainFollowSpacingM !== undefined ? { terrainFollowSpacingM } : {}),
    ...(autoRthAltitudeM !== undefined ? { autoRthAltitudeM } : {}),
    ...(shutterSpeedSec !== undefined ? { shutterSpeedSec } : {}),
  };

  if (payload.waypoints !== undefined && !Array.isArray(payload.waypoints)) {
    throw new HttpError(400, 'INVALID_WAYPOINTS', 'Mission `waypoints` must be an array.');
  }
  const waypoints: Waypoint[] = Array.isArray(payload.waypoints)
    ? payload.waypoints.map((wp, idx) => validateWaypoint(wp, idx))
    : [];

  let actionTriggers: SegmentActionTrigger[] | undefined;
  if (payload.actionTriggers !== undefined) {
    if (!Array.isArray(payload.actionTriggers)) {
      throw new HttpError(
        400,
        'INVALID_ACTION_TRIGGER',
        'Mission `actionTriggers` must be an array.',
      );
    }
    actionTriggers = payload.actionTriggers.map((trig, idx) => validateActionTrigger(trig, idx));
  }

  const areaParams =
    payload.areaParams !== undefined ? validateAreaParams(payload.areaParams) : undefined;
  const stripParams =
    payload.stripParams !== undefined ? validateStripParams(payload.stripParams) : undefined;
  const facadeParams =
    payload.facadeParams !== undefined ? validateFacadeParams(payload.facadeParams) : undefined;
  const solidParams =
    payload.solidParams !== undefined ? validateSolidParams(payload.solidParams) : undefined;
  const surfaceInspectParams =
    payload.surfaceInspectParams !== undefined
      ? validateSurfaceInspectParams(payload.surfaceInspectParams)
      : undefined;
  const patrolParams =
    payload.patrolParams !== undefined ? validatePatrolParams(payload.patrolParams) : undefined;

  let noFlyZones: NoFlyZone[] | undefined;
  if (payload.noFlyZones !== undefined) {
    if (!Array.isArray(payload.noFlyZones)) {
      throw new HttpError(400, 'INVALID_NFZ', 'Mission `noFlyZones` must be an array.');
    }
    noFlyZones = payload.noFlyZones.map((item) => {
      const rec = validateNoFlyZonePayload(item);
      return {
        id: rec.id,
        name: rec.name,
        polygon: rec.polygon,
        ...(rec.minAltM !== undefined ? { minAltM: rec.minAltM } : {}),
        ...(rec.maxAltM !== undefined ? { maxAltM: rec.maxAltM } : {}),
        ...(rec.severity !== undefined ? { severity: rec.severity } : {}),
        ...(rec.source !== undefined ? { source: rec.source } : {}),
      };
    });
  }

  const metadata = sanitizeMetadata(payload.metadata);

  const now = new Date().toISOString();
  const id = options?.forcedId ? normalizeSafeId(options.forcedId) : normalizeSafeId(payload.id);

  // Explicit field-allowlist construction (never spreads arbitrary caller properties)
  const mission: Mission = {
    id,
    name,
    ...(typeof payload.description === 'string' ? { description: payload.description } : {}),
    type: missionType,
    droneId,
    createdAt:
      options?.existingCreatedAt ??
      (typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : now),
    updatedAt: now,
    ...(typeof payload.author === 'string' ? { author: payload.author } : {}),
    config,
    waypoints,
    ...(actionTriggers ? { actionTriggers } : {}),
    ...(areaParams ? { areaParams } : {}),
    ...(stripParams ? { stripParams } : {}),
    ...(facadeParams ? { facadeParams } : {}),
    ...(solidParams ? { solidParams } : {}),
    ...(surfaceInspectParams ? { surfaceInspectParams } : {}),
    ...(patrolParams ? { patrolParams } : {}),
    ...(noFlyZones ? { noFlyZones } : {}),
    ...(metadata ? { metadata } : {}),
  };

  return {
    ...mission,
    kmzUrl: `/api/missions/${encodeURIComponent(id)}/kmz`,
  };
}

export function validateNoFlyZonePayload(rawBody: unknown): NoFlyZoneRecord {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, 'INVALID_NFZ', 'No-Fly Zone payload must be a JSON object.');
  }

  const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : '';
  if (!name) {
    throw new HttpError(400, 'MISSING_NAME', 'No-Fly Zone `name` must be a non-empty string.');
  }

  const polygon = validateGeoPointArray(rawBody.polygon, 3, 'polygon');

  let severity: NoFlyZone['severity'] = 'prohibited';
  if (rawBody.severity !== undefined) {
    if (typeof rawBody.severity !== 'string' || !VALID_NFZ_SEVERITIES.has(rawBody.severity)) {
      throw new HttpError(
        400,
        'INVALID_SEVERITY',
        'No-Fly Zone `severity` must be one of: prohibited, restricted, warning.',
      );
    }
    severity = rawBody.severity as NoFlyZone['severity'];
  }

  const minAltM = optionalFiniteNumber(rawBody.minAltM, 'minAltM');
  const maxAltM = optionalFiniteNumber(rawBody.maxAltM, 'maxAltM');
  if (minAltM !== undefined && maxAltM !== undefined && minAltM > maxAltM) {
    throw new HttpError(400, 'INVALID_ALTITUDE_RANGE', 'minAltM cannot exceed maxAltM.');
  }

  const now = new Date().toISOString();
  const id = normalizeSafeId(rawBody.id);

  return {
    id,
    name,
    polygon,
    ...(minAltM !== undefined ? { minAltM } : {}),
    ...(maxAltM !== undefined ? { maxAltM } : {}),
    severity,
    ...(typeof rawBody.source === 'string' && rawBody.source.trim()
      ? { source: rawBody.source.trim() }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function validateModelAssetPayload(rawBody: unknown): ModelAssetRecord {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, 'INVALID_MODEL', 'Model asset payload must be a JSON object.');
  }

  const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : '';
  if (!name) {
    throw new HttpError(400, 'MISSING_NAME', 'Model asset `name` must be a non-empty string.');
  }

  const assetType = rawBody.assetType;
  if (typeof assetType !== 'string' || !VALID_MODEL_ASSET_TYPES.has(assetType as ModelAssetType)) {
    throw new HttpError(
      400,
      'INVALID_ASSET_TYPE',
      `Invalid assetType "${String(assetType)}". Expected one of: 3dtiles, gltf, glb, geotiff-dem.`,
    );
  }

  const urlStr = typeof rawBody.url === 'string' ? rawBody.url.trim() : '';
  if (!urlStr) {
    throw new HttpError(400, 'MISSING_URL', 'Model asset `url` must be a non-empty URL string.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    throw new HttpError(400, 'INVALID_URL', `Invalid model asset URL: "${urlStr}".`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new HttpError(
      400,
      'UNSUPPORTED_URL_PROTOCOL',
      `Model asset URL must use http: or https:, received "${parsedUrl.protocol}".`,
    );
  }

  let bbox: [number, number, number, number] | undefined;
  if (rawBody.bbox !== undefined) {
    if (
      !Array.isArray(rawBody.bbox) ||
      rawBody.bbox.length !== 4 ||
      !rawBody.bbox.every((v) => isFiniteNumber(v))
    ) {
      throw new HttpError(
        400,
        'INVALID_BBOX',
        'Model `bbox` must be a 4-number array [minLng, minLat, maxLng, maxLat].',
      );
    }
    bbox = rawBody.bbox as [number, number, number, number];
  }

  let center: GeoPoint3D | undefined;
  if (rawBody.center !== undefined) {
    center = validateGeoPoint3D(rawBody.center, 'center');
  }

  let verticalDatum: 'EGM96' | 'WGS84' | undefined;
  if (rawBody.verticalDatum !== undefined) {
    if (rawBody.verticalDatum !== 'EGM96' && rawBody.verticalDatum !== 'WGS84') {
      throw new HttpError(
        400,
        'INVALID_VERTICAL_DATUM',
        'verticalDatum must be "EGM96" or "WGS84".',
      );
    }
    verticalDatum = rawBody.verticalDatum;
  }

  const metadata = sanitizeMetadata(rawBody.metadata);
  const now = new Date().toISOString();
  const id = normalizeSafeId(rawBody.id);

  return {
    id,
    name,
    assetType: assetType as ModelAssetType,
    url: parsedUrl.toString(),
    ...(typeof rawBody.description === 'string' ? { description: rawBody.description } : {}),
    ...(typeof rawBody.format === 'string' ? { format: rawBody.format } : {}),
    ...(bbox ? { bbox } : {}),
    ...(center ? { center } : {}),
    ...(verticalDatum ? { verticalDatum } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function extractOptionalSafetyOptions(
  extraJson?: Record<string, unknown>,
): { noFlyZones?: NoFlyZone[]; safetyLimits?: SafetyValidatorOptions } {
  if (!extraJson) return {};

  let noFlyZones: NoFlyZone[] | undefined;
  if (Array.isArray(extraJson.noFlyZones)) {
    noFlyZones = extraJson.noFlyZones.map((item) => validateNoFlyZonePayload(item));
  }

  let safetyLimits: SafetyValidatorOptions | undefined;
  if (isRecord(extraJson.safetyLimits)) {
    const raw = extraJson.safetyLimits;
    safetyLimits = {
      ...(isFiniteNumber(raw.maxAltitudeM) ? { maxAltitudeM: raw.maxAltitudeM } : {}),
      ...(isFiniteNumber(raw.minTerrainClearanceM)
        ? { minTerrainClearanceM: raw.minTerrainClearanceM }
        : {}),
      ...(isFiniteNumber(raw.maxBlurPixels) ? { maxBlurPixels: raw.maxBlurPixels } : {}),
      ...(isFiniteNumber(raw.shutterSpeedSec) ? { shutterSpeedSec: raw.shutterSpeedSec } : {}),
      ...(isFiniteNumber(raw.batteryReservePct)
        ? { batteryReservePct: raw.batteryReservePct }
        : {}),
    };
  }

  return { noFlyZones, safetyLimits };
}

export function isValidModelAssetType(value: string): value is ModelAssetType {
  return VALID_MODEL_ASSET_TYPES.has(value as ModelAssetType);
}
