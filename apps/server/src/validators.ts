/**
 * Input validation & normalization helpers for `@open-wayline/server` REST payloads.
 */

import { randomUUID } from 'node:crypto';
import type {
  GeoPoint2D,
  GeoPoint3D,
  HeightMode,
  Mission,
  MissionGlobalConfig,
  MissionType,
  NoFlyZone,
  SafetyValidatorOptions,
} from '@open-wayline/core';
import { HttpError } from './http-utils.js';
import {
  assertSafeResourceId,
  type MissionRecord,
  type ModelAssetRecord,
  type ModelAssetType,
  type NoFlyZoneRecord,
} from './storage.js';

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

function validateGeoPoint2D(value: unknown, fieldPath: string): GeoPoint2D {
  if (!isRecord(value) || !isFiniteNumber(value.lng) || !isFiniteNumber(value.lat)) {
    throw new HttpError(400, 'INVALID_COORDINATE', `${fieldPath} must contain finite numeric lng and lat.`);
  }
  if (value.lng < -180 || value.lng > 180 || value.lat < -90 || value.lat > 90) {
    throw new HttpError(400, 'COORDINATE_OUT_OF_RANGE', `${fieldPath} coordinates are out of WGS84 range.`);
  }
  return { lng: value.lng, lat: value.lat };
}

function validateGeoPoint3D(value: unknown, fieldPath: string): GeoPoint3D {
  const pt2d = validateGeoPoint2D(value, fieldPath);
  const alt = isRecord(value) && isFiniteNumber(value.alt) ? value.alt : 0;
  return { ...pt2d, alt };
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

  const missionType = payload.type;
  if (typeof missionType !== 'string' || !VALID_MISSION_TYPES.has(missionType as MissionType)) {
    throw new HttpError(
      400,
      'INVALID_MISSION_TYPE',
      `Invalid mission type "${String(missionType)}". Expected one of: ${Array.from(VALID_MISSION_TYPES).join(', ')}.`,
    );
  }

  const droneId = typeof payload.droneId === 'string' && payload.droneId.trim()
    ? payload.droneId.trim()
    : 'm3e';

  if (!isRecord(payload.config)) {
    throw new HttpError(400, 'MISSING_CONFIG', 'Mission `config` object is required.');
  }

  const rawCfg = payload.config;
  const heightMode = rawCfg.heightMode ?? 'relativeToStartPoint';
  if (typeof heightMode !== 'string' || !VALID_HEIGHT_MODES.has(heightMode as HeightMode)) {
    throw new HttpError(
      400,
      'INVALID_HEIGHT_MODE',
      `Invalid heightMode "${String(heightMode)}".`,
    );
  }

  const takeoffPoint = validateGeoPoint3D(rawCfg.takeoffPoint, 'config.takeoffPoint');
  const globalAltitudeM = isFiniteNumber(rawCfg.globalAltitudeM) ? rawCfg.globalAltitudeM : 60;
  const globalSpeedMs = isFiniteNumber(rawCfg.globalSpeedMs) ? rawCfg.globalSpeedMs : 8;
  if (globalSpeedMs <= 0) {
    throw new HttpError(400, 'INVALID_SPEED', 'config.globalSpeedMs must be a positive number.');
  }

  const config: MissionGlobalConfig = {
    takeoffPoint,
    heightMode: heightMode as HeightMode,
    globalAltitudeM,
    globalSpeedMs,
    takeoffSecurityHeightM: isFiniteNumber(rawCfg.takeoffSecurityHeightM)
      ? rawCfg.takeoffSecurityHeightM
      : 20,
    transitionalSpeedMs: isFiniteNumber(rawCfg.transitionalSpeedMs)
      ? rawCfg.transitionalSpeedMs
      : Math.max(globalSpeedMs, 10),
    flyToWaylineMode:
      rawCfg.flyToWaylineMode === 'pointToPoint' ? 'pointToPoint' : 'safely',
    finishAction:
      typeof rawCfg.finishAction === 'string'
        ? (rawCfg.finishAction as MissionGlobalConfig['finishAction'])
        : 'goHome',
    exitOnRcLost:
      rawCfg.exitOnRcLost === 'goContinue' ? 'goContinue' : 'executeLostAction',
    executeRcLostAction:
      typeof rawCfg.executeRcLostAction === 'string'
        ? (rawCfg.executeRcLostAction as MissionGlobalConfig['executeRcLostAction'])
        : 'goBack',
    globalHeadingMode:
      typeof rawCfg.globalHeadingMode === 'string'
        ? (rawCfg.globalHeadingMode as MissionGlobalConfig['globalHeadingMode'])
        : 'followWayline',
    globalTurnMode:
      typeof rawCfg.globalTurnMode === 'string'
        ? (rawCfg.globalTurnMode as MissionGlobalConfig['globalTurnMode'])
        : 'toPointAndStopWithDiscontinuityCurvature',
    gimbalPitchMode:
      rawCfg.gimbalPitchMode === 'manual' ? 'manual' : 'usePointSetting',
    ...(isFiniteNumber(rawCfg.terrainFollowSpacingM)
      ? { terrainFollowSpacingM: rawCfg.terrainFollowSpacingM }
      : {}),
    ...(isFiniteNumber(rawCfg.autoRthAltitudeM)
      ? { autoRthAltitudeM: rawCfg.autoRthAltitudeM }
      : {}),
    ...(isFiniteNumber(rawCfg.shutterSpeedSec)
      ? { shutterSpeedSec: rawCfg.shutterSpeedSec }
      : {}),
  };

  if (payload.waypoints !== undefined && !Array.isArray(payload.waypoints)) {
    throw new HttpError(400, 'INVALID_WAYPOINTS', 'Mission `waypoints` must be an array.');
  }

  const now = new Date().toISOString();
  const id = options?.forcedId ? normalizeSafeId(options.forcedId) : normalizeSafeId(payload.id);

  const mission: Mission = {
    ...(payload as unknown as Mission),
    id,
    name,
    type: missionType as MissionType,
    droneId,
    config,
    waypoints: Array.isArray(payload.waypoints) ? (payload.waypoints as Mission['waypoints']) : [],
    createdAt:
      options?.existingCreatedAt ??
      (typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : now),
    updatedAt: now,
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

  if (!Array.isArray(rawBody.polygon) || rawBody.polygon.length < 3) {
    throw new HttpError(
      400,
      'INVALID_POLYGON',
      'No-Fly Zone `polygon` must be an array of at least 3 `{ lng, lat }` coordinates.',
    );
  }

  const polygon = rawBody.polygon.map((pt, idx) => validateGeoPoint2D(pt, `polygon[${idx}]`));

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

  const minAltM = rawBody.minAltM !== undefined ? Number(rawBody.minAltM) : undefined;
  const maxAltM = rawBody.maxAltM !== undefined ? Number(rawBody.maxAltM) : undefined;
  if (minAltM !== undefined && !Number.isFinite(minAltM)) {
    throw new HttpError(400, 'INVALID_ALTITUDE', 'minAltM must be a finite number.');
  }
  if (maxAltM !== undefined && !Number.isFinite(maxAltM)) {
    throw new HttpError(400, 'INVALID_ALTITUDE', 'maxAltM must be a finite number.');
  }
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
      throw new HttpError(400, 'INVALID_BBOX', 'Model `bbox` must be a 4-number array [minLng, minLat, maxLng, maxLat].');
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
      throw new HttpError(400, 'INVALID_VERTICAL_DATUM', 'verticalDatum must be "EGM96" or "WGS84".');
    }
    verticalDatum = rawBody.verticalDatum;
  }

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
    ...(isRecord(rawBody.metadata) ? { metadata: rawBody.metadata } : {}),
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
