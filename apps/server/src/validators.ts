/**
 * Declarative input validation, field-allowlist construction, and prototype-pollution
 * sanitization for `@open-wayline/server` REST payloads.
 */

import { randomUUID } from 'node:crypto';
import type {
  EnuPoint, GeoPoint2D, GeoPoint3D, Mission, MissionGlobalConfig,
  NoFlyZone, SafetyValidatorOptions, SegmentActionTrigger, Waypoint, WaypointAction,
} from '@open-wayline/core';
import { HttpError } from './http-utils.js';
import {
  assertSafeResourceId, type MissionRecord, type ModelAssetRecord,
  type ModelAssetType, type NoFlyZoneRecord,
} from './storage.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WAYPOINTS = 10_000;
const MAX_ACTIONS_PER_WP = 64;
const MAX_POLYGON_VERTICES = 2_000;
const MAX_ACTION_TRIGGERS = 10_000;
const MAX_NFZ_COUNT = 500;
const MAX_VOLUMES = 200;
const MAX_SAMPLE_POINTS = 5_000;
const MAX_PATROL_TARGETS = 64;
const set = <T extends string>(...vals: T[]) => new Set<T>(vals);

const ENUMS = {
  missionType: set('waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade', 'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection'),
  heightMode: set('relativeToStartPoint', 'EGM96', 'WGS84', 'aboveGroundLevel', 'realTimeFollowSurface'),
  flyToWaylineMode: set('safely', 'pointToPoint'),
  finishAction: set('goHome', 'noAction', 'autoLand', 'gotoFirstWaypoint'),
  rcLostAction: set('goContinue', 'executeLostAction'),
  exitRcLostAction: set('goBack', 'landing', 'hover'),
  headingMode: set('followWayline', 'manually', 'fixed', 'smoothTransition', 'towardPOI'),
  turnMode: set('toPointAndStopWithDiscontinuityCurvature', 'toPointAndStopWithContinuityCurvature', 'toPointAndPassWithContinuityCurvature', 'coordinateTurn'),
  gimbalPitchMode: set('manual', 'usePointSetting'),
  actionType: set('takePhoto', 'startRecord', 'stopRecord', 'focus', 'zoom', 'customDirName', 'gimbalRotate', 'gimbalEvenlyRotate', 'rotateYaw', 'hover', 'accurateShoot', 'orientedShoot', 'panoShot', 'recordPointCloud'),
  panoMode: set('panoShot_360', 'panoShot_180', 'panoShot_wide'),
  orientedMode: set('normalPhoto', 'lowLightSmartShooting'),
  patrolTarget: set('person', 'vehicle', 'boat', 'fire', 'smoke', 'custom'),
  modelAssetType: set<ModelAssetType>('3dtiles', 'gltf', 'glb', 'geotiff-dem'),
  nfzSeverity: set('prohibited', 'restricted', 'warning'),
  shootMode: set('time', 'distance'),
  facadeSide: set('left', 'right'),
  scanPattern: set('horizontal', 'vertical'),
  solidShape: set('prism', 'cylinder'),
  patrolMode: set('route', 'area'),
  triggerType: set('multipleDistance', 'multipleTiming'),
  verticalDatum: set('EGM96', 'WGS84'),
} as const;

type FieldParser<V = unknown> = (val: unknown, path: string, raw: Record<string, unknown>) => V;
type FieldSpec = Record<string, FieldParser>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const reqNum = (v: unknown, path: string): number => {
  if (!isFiniteNumber(v)) throw new HttpError(400, 'INVALID_NUMBER', `${path} must be a finite number.`);
  return v;
};

const opt = <T>(p: FieldParser<T>): FieldParser<T | undefined> => (v, path, raw) => (v === undefined ? undefined : p(v, path, raw));
const def = <T>(p: FieldParser<T>, fallback: T): FieldParser<T> => (v, path, raw) => (v === undefined ? fallback : p(v, path, raw));
const num = (opts?: { min?: number; max?: number; gt?: number; int?: boolean; code?: string }): FieldParser<number> => (v, path) => {
  const n = reqNum(v, path);
  if (opts?.int && !Number.isInteger(n)) throw new HttpError(400, opts.code ?? 'INVALID_NUMBER', `${path} must be an integer.`);
  if (opts?.min !== undefined && n < opts.min) throw new HttpError(400, opts.code ?? 'INVALID_NUMBER', `${path} must be >= ${opts.min}.`);
  if (opts?.max !== undefined && n > opts.max) throw new HttpError(400, opts.code ?? 'INVALID_NUMBER', `${path} must be <= ${opts.max}.`);
  if (opts?.gt !== undefined && n <= opts.gt) throw new HttpError(400, opts.code ?? 'INVALID_NUMBER', `${path} must be > ${opts.gt}.`);
  return n;
};
const altNum = num({ min: -1000, max: 15_000, code: 'INVALID_ALTITUDE' });
const speedNum = (code = 'INVALID_SPEED') => num({ gt: 0, max: 100, code });
const checkMaxLen = (arr: readonly unknown[], max: number, path: string): void => {
  if (arr.length > max) throw new HttpError(400, 'VALIDATION_ERROR', `${path} exceeds maximum allowed length of ${max}.`);
};
const bool: FieldParser<boolean> = (v) => Boolean(v);
const optBool: FieldParser<boolean | undefined> = (v) => (typeof v === 'boolean' ? v : undefined);
const optStr: FieldParser<string | undefined> = (v) => (typeof v === 'string' ? v : undefined);
const optTrimStr: FieldParser<string | undefined> = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const reqStr = (code: string, label: string): FieldParser<string> => (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, code, `${label} must be a non-empty string.`);
  return s;
};
const enu = <T extends string>(allowed: ReadonlySet<T>, code?: string): FieldParser<T> => (v, path) => {
  if (v === undefined) throw new HttpError(400, code ?? 'MISSING_FIELD', `${path} is required. Expected one of: ${[...allowed].join(', ')}.`);
  if (typeof v !== 'string' || !allowed.has(v as T)) {
    throw new HttpError(400, code ?? 'INVALID_ENUM', `Invalid ${path} "${String(v)}". Expected one of: ${[...allowed].join(', ')}.`);
  }
  return v as T;
};
const reqArr = <T>(item: (v: unknown, idx: number, path: string) => T, code: string, max?: number): FieldParser<T[]> => (v, path) => {
  if (!Array.isArray(v)) throw new HttpError(400, code, `${path} must be an array.`);
  if (max !== undefined) checkMaxLen(v, max, path);
  return v.map((el, i) => item(el, i, `${path}[${i}]`));
};
const fields = (keys: string, parser: FieldParser): FieldSpec => Object.fromEntries(keys.split(' ').map((k) => [k, parser]));
const reqNums = (keys: string) => fields(keys, num());
const optNums = (keys: string) => fields(keys, opt(num()));
const optBools = (keys: string) => fields(keys, optBool);
const optStrs = (keys: string) => fields(keys, optStr);

function pickFields<T>(raw: Record<string, unknown>, spec: FieldSpec, path: string, base: Record<string, unknown> = {}): T {
  const out: Record<string, unknown> = { ...base };
  for (const [key, parse] of Object.entries(spec)) {
    const val = parse(raw[key], path ? `${path}.${key}` : key, raw);
    if (val !== undefined) out[key] = val;
  }
  return out as T;
}

function parseObj<T>(value: unknown, spec: FieldSpec, path: string, code: string, label = `\`${path}\``): T {
  if (!isRecord(value)) throw new HttpError(400, code, `${label} must be a plain object.`);
  return pickFields<T>(value, spec, path);
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) throw new HttpError(400, 'METADATA_TOO_DEEP', 'Metadata nesting exceeds maximum depth.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || isFiniteNumber(value)) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1));
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const clean = sanitizeJsonValue(value[key], depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

const sanitizeMetadata: FieldParser<Record<string, unknown> | undefined> = (v) => {
  if (v === undefined) return undefined;
  if (!isRecord(v)) throw new HttpError(400, 'INVALID_METADATA', '`metadata` must be a plain JSON object.');
  return sanitizeJsonValue(v, 0) as Record<string, unknown>;
};

function geo2d(v: unknown, path: string): GeoPoint2D {
  if (!isRecord(v) || !isFiniteNumber(v.lng) || !isFiniteNumber(v.lat)) {
    throw new HttpError(400, 'INVALID_COORDINATE', `${path} must contain finite numeric lng and lat.`);
  }
  if (v.lng < -180 || v.lng > 180 || v.lat < -90 || v.lat > 90) {
    throw new HttpError(400, 'COORDINATE_OUT_OF_RANGE', `${path} coordinates are out of WGS84 range.`);
  }
  return { lng: v.lng, lat: v.lat };
}

const geo3d = (v: unknown, p: string): GeoPoint3D => ({ ...geo2d(v, p), alt: altNum((v as Record<string, unknown>).alt, `${p}.alt`, v as Record<string, unknown>) });
const pts = (min: number, max = MAX_POLYGON_VERTICES): FieldParser<GeoPoint2D[]> => (v, path) => {
  if (!Array.isArray(v) || v.length < min) {
    throw new HttpError(400, 'INVALID_GEOMETRY', `${path} must be an array of at least ${min} { lng, lat } points.`);
  }
  checkMaxLen(v, max, path);
  return v.map((pt, i) => geo2d(pt, `${path}[${i}]`));
};
const enuPt = (v: unknown, p: string): EnuPoint => parseObj<EnuPoint>(v, reqNums('east north up'), p, 'INVALID_ENU_POINT', p);

// ---- Declarative Resource & Mission Parameter Schemas ----

const ACTION_SPEC: FieldSpec = {
  id: (v) => (typeof v === 'string' && v.trim() ? v.trim() : randomUUID()),
  type: enu(ENUMS.actionType),
  ...optNums('gimbalPitchDeg gimbalYawDeg gimbalRollDeg aircraftHeadingDeg focalLengthMm zoomRatio imageWidthPx imageHeightPx afPos focusX focusY'),
  hoverTimeSec: opt(num({ min: 0, code: 'INVALID_ACTION' })),
  ...optBools('useFocalFactor useGlobalPayloadLensIndex'),
  ...optStrs('fileSuffix directoryName payloadLensIndex'),
  targetPoint: opt(geo3d),
  panoMode: opt(enu(ENUMS.panoMode, 'INVALID_ACTION')),
  orientedPhotoMode: opt(enu(ENUMS.orientedMode, 'INVALID_ACTION')),
};
const parseAction = (v: unknown, path: string): WaypointAction => parseObj<WaypointAction>(v, ACTION_SPEC, path, 'INVALID_ACTION', path);

const WAYPOINT_SPEC: FieldSpec = {
  ...fields('ellipsoidAlt egm96Alt groundAlt', opt(altNum)),
  ...optNums('headingDeg gimbalPitchDeg gimbalYawDeg turnDampingDistM passIndex'),
  speedMs: opt(speedNum('INVALID_SPEED')),
  ...optBools('useGlobalSpeed useStraightLine'),
  headingMode: opt(enu(ENUMS.headingMode)),
  turnMode: opt(enu(ENUMS.turnMode)),
  poiPoint: opt(geo3d),
  label: optStr,
};

const VOLUME_SPEC: FieldSpec = { name: optStr, footprint: pts(3), ...fields('baseHeightM topHeightM', altNum), inspectRoof: optBool };
const SAMPLE_PT_SPEC: FieldSpec = { position: geo3d, normal: enuPt, label: optStr };

const PARAM_SPECS: ReadonlyArray<readonly [keyof Mission, string, FieldSpec]> = [
  ['areaParams', 'INVALID_AREA_PARAMS', {
    polygon: pts(3), altitudeM: altNum, ...reqNums('frontOverlapPct sideOverlapPct flightAngleDeg marginM gimbalPitchDeg'),
    elevationOptimize: bool, shootMode: def(enu(ENUMS.shootMode, 'INVALID_AREA_PARAMS'), 'distance'),
    ...optNums('targetGsdCm obliqueGimbalPitchDeg'), obliqueSpeedMs: opt(speedNum('INVALID_SPEED')), ...optBools('useGsd obliqueMode hoverAtWaypoints'),
  }],
  ['stripParams', 'INVALID_STRIP_PARAMS', {
    polyline: pts(2), altitudeM: altNum, ...reqNums('leftExtendM rightExtendM frontOverlapPct sideOverlapPct cuttingDistanceM gimbalPitchDeg'),
    includeCenterLine: bool, shootMode: def(enu(ENUMS.shootMode, 'INVALID_STRIP_PARAMS'), 'distance'), hoverAtWaypoints: optBool,
  }],
  ['facadeParams', 'INVALID_FACADE_PARAMS', {
    baseline: pts(2), side: enu(ENUMS.facadeSide, 'INVALID_FACADE_PARAMS'), scanPattern: enu(ENUMS.scanPattern, 'INVALID_FACADE_PARAMS'),
    ...fields('bottomHeightM topHeightM', altNum), ...reqNums('standoffDistanceM inclinationDeg frontOverlapPct sideOverlapPct gimbalPitchDeg'),
    extendEndsM: opt(num()), hoverAtWaypoints: optBool,
  }],
  ['solidParams', 'INVALID_SOLID_PARAMS', {
    shape: enu(ENUMS.solidShape, 'INVALID_SOLID_PARAMS'), center: geo2d, footprint: opt(pts(3)),
    ...fields('bottomHeightM topHeightM topCapAltitudeOffsetM', altNum), ...reqNums('radiusM standoffDistanceM frontOverlapPct sideOverlapPct gimbalPitchDeg'),
    ...optNums('sides layerIntervalM'), clockwise: bool, includeTopCap: bool,
  }],
  ['surfaceInspectParams', 'INVALID_SURFACE_INSPECT_PARAMS', {
    volumes: reqArr((vol, i, vp) => {
      if (!isRecord(vol)) throw new HttpError(400, 'INVALID_SURFACE_INSPECT_PARAMS', `${vp} must be an object.`);
      return pickFields(vol, VOLUME_SPEC, vp, { id: typeof vol.id === 'string' && vol.id.trim() ? vol.id.trim() : `vol-${i + 1}` });
    }, 'INVALID_SURFACE_INSPECT_PARAMS', MAX_VOLUMES),
    samplePoints: opt(reqArr((pt, _, sp) => parseObj(pt, SAMPLE_PT_SPEC, sp, 'INVALID_SURFACE_INSPECT_PARAMS', sp), 'INVALID_SURFACE_INSPECT_PARAMS', MAX_SAMPLE_POINTS)),
    ...reqNums('standoffDistanceM horizontalSpacingM verticalSpacingM minClearanceM'), useOrientedShoot: bool, ...optNums('zoomRatio hoverTimeSec'),
  }],
  ['patrolParams', 'INVALID_PATROL_PARAMS', {
    mode: enu(ENUMS.patrolMode, 'INVALID_PATROL_PARAMS'),
    route: (v, p) => { if (!Array.isArray(v)) return []; checkMaxLen(v, MAX_POLYGON_VERTICES, p); return v.map((pt, i) => geo2d(pt, `${p}[${i}]`)); },
    polygon: (v, p) => { if (!Array.isArray(v)) return []; checkMaxLen(v, MAX_POLYGON_VERTICES, p); return v.map((pt, i) => geo2d(pt, `${p}[${i}]`)); },
    targetTypes: reqArr((t, _, tp) => enu(ENUMS.patrolTarget)(t, tp, {}), 'INVALID_PATROL_PARAMS', MAX_PATROL_TARGETS),
    speedMs: speedNum('INVALID_PATROL_PARAMS'), altitudeM: altNum, ...reqNums('gimbalPitchDeg scanHoverSec'),
    sweepSpacingM: opt(num()), captureOnDetect: bool, recordVideo: bool,
  }],
];

const MISSION_CONFIG_SPEC: FieldSpec = {
  heightMode: enu(ENUMS.heightMode),
  takeoffPoint: geo3d,
  globalAltitudeM: altNum,
  globalSpeedMs: speedNum('INVALID_SPEED'),
  takeoffSecurityHeightM: def(altNum, 20),
  transitionalSpeedMs: (v, p, raw) => {
    const val = v === undefined ? Math.min(100, Math.max(raw.globalSpeedMs as number, 10)) : reqNum(v, p);
    if (val <= 0 || val > 100) throw new HttpError(400, 'INVALID_SPEED', `${p} must be in (0, 100].`);
    return val;
  },
  flyToWaylineMode: def(enu(ENUMS.flyToWaylineMode), 'safely'),
  finishAction: def(enu(ENUMS.finishAction), 'goHome'),
  exitOnRcLost: def(enu(ENUMS.rcLostAction), 'executeLostAction'),
  executeRcLostAction: def(enu(ENUMS.exitRcLostAction), 'goBack'),
  globalHeadingMode: def(enu(ENUMS.headingMode), 'followWayline'),
  globalTurnMode: def(enu(ENUMS.turnMode), 'toPointAndStopWithDiscontinuityCurvature'),
  gimbalPitchMode: def(enu(ENUMS.gimbalPitchMode), 'usePointSetting'),
  terrainFollowSpacingM: opt(num({ gt: 0, code: 'INVALID_CONFIG' })),
  autoRthAltitudeM: opt(altNum),
  shutterSpeedSec: opt(num({ gt: 0, code: 'INVALID_CONFIG' })),
};

const NFZ_SPEC: FieldSpec = {
  name: reqStr('MISSING_NAME', 'No-Fly Zone `name`'),
  polygon: pts(3),
  severity: def(enu(ENUMS.nfzSeverity, 'INVALID_SEVERITY'), 'prohibited'),
  ...fields('minAltM maxAltM', opt(altNum)),
  source: optTrimStr,
};

const MODEL_SPEC: FieldSpec = {
  name: reqStr('MISSING_NAME', 'Model asset `name`'),
  assetType: enu(ENUMS.modelAssetType, 'INVALID_ASSET_TYPE'),
  url: (v) => {
    if (typeof v !== 'string') throw new HttpError(400, 'MISSING_URL', 'Model asset `url` must be a non-empty string.');
    if (/[\x00-\x1f\x7f]/.test(v)) throw new HttpError(400, 'INVALID_URL', 'Model asset `url` must not contain ASCII control characters.');
    const s = v.trim();
    if (!s) throw new HttpError(400, 'MISSING_URL', 'Model asset `url` must be a non-empty string.');
    let u: URL;
    try { u = new URL(s); } catch { throw new HttpError(400, 'INVALID_URL', `Invalid model asset URL: "${s}".`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new HttpError(400, 'UNSUPPORTED_URL_PROTOCOL', `Model asset URL must use http: or https:, received "${u.protocol}".`);
    }
    return u.toString();
  },
  ...optStrs('description format'),
  bbox: (v) => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length !== 4 || !v.every(isFiniteNumber)) {
      throw new HttpError(400, 'INVALID_BBOX', 'Model `bbox` must be a 4-number array [minLng, minLat, maxLng, maxLat].');
    }
    const [west, south, east, north] = v as [number, number, number, number];
    if (west < -180 || east > 180 || south < -90 || north > 90 || west > east || south > north) {
      throw new HttpError(400, 'INVALID_BBOX', 'Model `bbox` must satisfy -180 <= west <= east <= 180 and -90 <= south <= north <= 90.');
    }
    return [west, south, east, north] as [number, number, number, number];
  },
  center: opt(geo3d),
  verticalDatum: opt(enu(ENUMS.verticalDatum, 'INVALID_VERTICAL_DATUM')),
  metadata: sanitizeMetadata,
};

function parseWaypoint(value: unknown, idx: number, path: string): Waypoint {
  if (!isRecord(value)) throw new HttpError(400, 'INVALID_WAYPOINT', `${path} must be a plain object.`);
  if (value.actions !== undefined && !Array.isArray(value.actions)) {
    throw new HttpError(400, 'INVALID_WAYPOINT', `${path}.actions must be an array.`);
  }
  let actions: WaypointAction[] = [];
  if (Array.isArray(value.actions)) {
    checkMaxLen(value.actions, MAX_ACTIONS_PER_WP, `${path}.actions`);
    actions = value.actions.map((a, i) => parseAction(a, `${path}.actions[${i}]`));
  }
  return pickFields<Waypoint>(value, WAYPOINT_SPEC, path, {
    id: typeof value.id === 'string' && value.id.trim() ? value.id.trim() : `wp-${idx + 1}`,
    index: isFiniteNumber(value.index) ? Math.max(0, Math.floor(value.index)) : idx,
    ...geo3d(value, path),
    actions,
  });
}

function parseActionTrigger(value: unknown, _idx: number, path: string): SegmentActionTrigger {
  if (!isRecord(value)) throw new HttpError(400, 'INVALID_ACTION_TRIGGER', `${path} must be a plain object.`);
  const startIndex = Math.floor(reqNum(value.startIndex, `${path}.startIndex`));
  const endIndex = Math.floor(reqNum(value.endIndex, `${path}.endIndex`));
  if (startIndex < 0 || endIndex <= startIndex) {
    throw new HttpError(400, 'INVALID_ACTION_TRIGGER', `${path} requires 0 <= startIndex < endIndex (at least 2 waypoints).`);
  }
  return pickFields<SegmentActionTrigger>(value, {
    triggerType: enu(ENUMS.triggerType, 'INVALID_ACTION_TRIGGER'),
    triggerParam: num({ gt: 0, code: 'INVALID_ACTION_TRIGGER' }),
    action: (a, p) => parseAction(a, p),
    passIndex: opt(num({ min: 0, int: true, code: 'INVALID_ACTION_TRIGGER' })),
  }, path, { startIndex, endIndex });
}

// ---- Public Payload Validators ----

export function normalizeSafeId(rawId: unknown): string {
  if (rawId === undefined || rawId === null || rawId === '') return randomUUID();
  if (typeof rawId !== 'string') throw new HttpError(400, 'INVALID_ID', 'Resource id must be a string.');
  try { return assertSafeResourceId(rawId); } catch (err) {
    throw new HttpError(400, 'INVALID_ID', err instanceof Error ? err.message : String(err));
  }
}

const MISSION_SPEC: FieldSpec = {
  name: reqStr('MISSING_NAME', 'Mission `name`'),
  type: enu(ENUMS.missionType),
  droneId: reqStr('MISSING_DRONE_ID', 'Mission `droneId`'),
  config: (v) => parseObj<MissionGlobalConfig>(v, MISSION_CONFIG_SPEC, 'config', 'MISSING_CONFIG', 'Mission `config`'),
  ...optStrs('description author'),
  actionTriggers: opt(reqArr(parseActionTrigger, 'INVALID_ACTION_TRIGGER', MAX_ACTION_TRIGGERS)),
  ...Object.fromEntries(PARAM_SPECS.map(([k, code, spec]) => [k, (v: unknown) => (v === undefined ? undefined : parseObj(v, spec, k, code))])),
  noFlyZones: opt(reqArr((item) => { const { createdAt: _c, updatedAt: _u, ...nfz } = validateNoFlyZonePayload(item); return nfz; }, 'INVALID_NFZ', MAX_NFZ_COUNT)),
  metadata: sanitizeMetadata,
};

export function validateMissionPayload(rawBody: unknown, options?: { forcedId?: string; existingCreatedAt?: string }): MissionRecord {
  if (!isRecord(rawBody)) throw new HttpError(400, 'INVALID_MISSION', 'Mission payload must be a JSON object.');
  const payload = isRecord(rawBody.mission) ? rawBody.mission : rawBody;
  if (payload.waypoints !== undefined && !Array.isArray(payload.waypoints)) {
    throw new HttpError(400, 'INVALID_WAYPOINTS', 'Mission `waypoints` must be an array.');
  }
  const now = new Date().toISOString();
  const id = options?.forcedId ? normalizeSafeId(options.forcedId) : normalizeSafeId(payload.id);
  const createdAt = options?.existingCreatedAt ?? (typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : now);
  let waypoints: Waypoint[] = [];
  if (Array.isArray(payload.waypoints)) {
    checkMaxLen(payload.waypoints, MAX_WAYPOINTS, 'waypoints');
    waypoints = payload.waypoints.map((w, i) => parseWaypoint(w, i, `waypoints[${i}]`));
  }
  return pickFields<MissionRecord>(payload, MISSION_SPEC, '', {
    id, createdAt, updatedAt: now, waypoints, kmzUrl: `/api/missions/${encodeURIComponent(id)}/kmz`,
  });
}

function parseTimestampedRecord<T>(rawBody: unknown, spec: FieldSpec, code: string, label: string): T {
  const now = new Date().toISOString();
  const rec = parseObj<Record<string, unknown>>(rawBody, spec, '', code, label);
  return { ...rec, id: normalizeSafeId((rawBody as Record<string, unknown>).id), createdAt: now, updatedAt: now } as T;
}

export function validateNoFlyZonePayload(rawBody: unknown): NoFlyZoneRecord {
  const rec = parseTimestampedRecord<NoFlyZoneRecord>(rawBody, NFZ_SPEC, 'INVALID_NFZ', 'No-Fly Zone payload');
  if (rec.minAltM !== undefined && rec.maxAltM !== undefined && rec.minAltM > rec.maxAltM) {
    throw new HttpError(400, 'INVALID_ALTITUDE_RANGE', 'minAltM cannot exceed maxAltM.');
  }
  return rec;
}

export function validateModelAssetPayload(rawBody: unknown): ModelAssetRecord {
  return parseTimestampedRecord<ModelAssetRecord>(rawBody, MODEL_SPEC, 'INVALID_MODEL', 'Model asset payload');
}

const SAFETY_LIMIT_KEYS = ['maxAltitudeM', 'minTerrainClearanceM', 'maxBlurPixels', 'shutterSpeedSec', 'batteryReservePct'] as const;

export function extractOptionalSafetyOptions(
  extraJson?: Record<string, unknown>,
): { noFlyZones?: NoFlyZone[]; safetyLimits?: SafetyValidatorOptions } {
  if (!extraJson) return {};
  let noFlyZones: NoFlyZone[] | undefined;
  if (Array.isArray(extraJson.noFlyZones)) {
    checkMaxLen(extraJson.noFlyZones, MAX_NFZ_COUNT, 'noFlyZones');
    noFlyZones = extraJson.noFlyZones.map(validateNoFlyZonePayload);
  }
  let safetyLimits: SafetyValidatorOptions | undefined;
  if (isRecord(extraJson.safetyLimits)) {
    safetyLimits = {};
    for (const k of SAFETY_LIMIT_KEYS) if (isFiniteNumber(extraJson.safetyLimits[k])) safetyLimits[k] = extraJson.safetyLimits[k];
  }
  return { noFlyZones, safetyLimits };
}

export function isValidModelAssetType(value: string): value is ModelAssetType {
  return ENUMS.modelAssetType.has(value as ModelAssetType);
}
