import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  strFromU8,
} from 'fflate';
import { findDroneByWpmlEnum, getDroneProfile } from '../drones.js';
import {
  getEgm96UndulationM,
  isValidWgs84Coord,
  radToDeg,
  wgs84ToEnu,
} from '../geodesy.js';
import { planMission } from '../planners/index.js';
import { computeFlightStats } from '../stats.js';
import type {
  ExitOnRcLostAction,
  FacadeParams,
  FinishAction,
  FlyToWaylineMode,
  GeoPoint2D,
  GeoPoint3D,
  GimbalPitchMode,
  HeightMode,
  Mission,
  MissionGlobalConfig,
  MissionType,
  ParseKmzResult,
  RcLostAction,
  SegmentActionTrigger,
  Waypoint,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '../types.js';
import { stripIllegalXml10Chars } from './compiler.js';

/** Hard security limits against ZIP bombs and malformed archives (C-01) */
export const MAX_KMZ_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_KMZ_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_KMZ_ENTRIES = 256;
export const MAX_KMZ_COMPRESSION_RATIO = 200;

/** String-typed WPML/KML tags that must NEVER be coerced into JS numbers (e.g. "001" -> 1, C-08) */
const STRING_ONLY_TAGS = new Set([
  'name',
  'value',
  'wpml:author',
  'wpml:fileSuffix',
  'wpml:directoryName',
  'wpml:actionUUID',
  'wpml:orientedFilePath',
  'wpml:orientedFileMD5',
  'wpml:payloadLensIndex',
  'wpml:targetDetectionTypes',
  'wpml:takeOffRefPoint',
  'wpml:waypointPoiPoint',
  'coordinates',
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: true,
  trimValues: true,
  tagValueProcessor: (tagName, tagValue) => {
    if (STRING_ONLY_TAGS.has(tagName)) {
      return undefined; // Preserve raw string untouched
    }
    return tagValue;
  },
  isArray: (tagName) =>
    tagName === 'Folder' ||
    tagName === 'Placemark' ||
    tagName === 'Data' ||
    tagName === 'wpml:actionGroup' ||
    tagName === 'wpml:action',
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function num(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function safeIsoFromUnixMs(raw: unknown, fallbackIso: string): string {
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < -8.64e15 || ms > 8.64e15) {
    return fallbackIso;
  }
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : fallbackIso;
}

function parseLatLngAltTriplet(raw: unknown): GeoPoint3D | undefined {
  if (typeof raw !== 'string') return undefined;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length >= 2 && isValidWgs84Coord(parts[1], parts[0])) {
    return {
      lat: parts[0],
      lng: parts[1],
      alt: Number.isFinite(parts[2]) ? parts[2] : 0,
    };
  }
  return undefined;
}

/**
 * Parses a KML `<coordinates>` list (`lng,lat[,alt]`).
 * Only strips duplicate closing vertices when `isClosedRing` is true (Polygon LinearRing),
 * preserving closed LineString routes (C-08).
 */
function parseKmlCoordinatesList(
  raw: unknown,
  isClosedRing = false,
): GeoPoint2D[] {
  if (typeof raw !== 'string') return [];
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const pts: GeoPoint2D[] = [];
  for (const token of tokens) {
    const parts = token.split(',').map((s) => Number(s.trim()));
    if (parts.length >= 2 && isValidWgs84Coord(parts[0], parts[1])) {
      pts.push({ lng: parts[0], lat: parts[1] });
    }
  }
  if (
    isClosedRing &&
    pts.length > 3 &&
    Math.abs(pts[0].lng - pts[pts.length - 1].lng) < 1e-9 &&
    Math.abs(pts[0].lat - pts[pts.length - 1].lat) < 1e-9
  ) {
    pts.pop();
  }
  return pts;
}

function parseSingleActionGroup(
  grp: Record<string, unknown>,
  offset: number,
): WaypointAction[] {
  const actions: WaypointAction[] = [];
  for (const act of asArray<Record<string, unknown>>(
    grp['wpml:action'] as Record<string, unknown>[],
  )) {
    const func = String(act['wpml:actionActuatorFunc'] ?? '') as WaypointActionType;
    const param = (act['wpml:actionActuatorFuncParam'] ?? {}) as Record<
      string,
      unknown
    >;
    if (!func) continue;

    const parsed: WaypointAction = {
      id: String(param['wpml:actionUUID'] ?? `parsed_act_${offset + actions.length}`),
      type: func,
    };

    const pitchEnabled =
      param['wpml:gimbalPitchRotateEnable'] === undefined ||
      num(param['wpml:gimbalPitchRotateEnable'], 1) !== 0;
    const yawEnabled =
      param['wpml:gimbalYawRotateEnable'] === undefined ||
      num(param['wpml:gimbalYawRotateEnable'], 1) !== 0;
    const rollEnabled =
      param['wpml:gimbalRollRotateEnable'] === undefined ||
      num(param['wpml:gimbalRollRotateEnable'], 1) !== 0;

    if (param['wpml:gimbalPitchRotateAngle'] !== undefined && pitchEnabled) {
      parsed.gimbalPitchDeg = num(param['wpml:gimbalPitchRotateAngle'], 0);
    }
    if (param['wpml:gimbalYawRotateAngle'] !== undefined && yawEnabled) {
      parsed.gimbalYawDeg = num(param['wpml:gimbalYawRotateAngle'], 0);
    }
    if (param['wpml:gimbalRollRotateAngle'] !== undefined && rollEnabled) {
      parsed.gimbalRollDeg = num(param['wpml:gimbalRollRotateAngle'], 0);
    }
    if (param['wpml:aircraftHeading'] !== undefined) {
      parsed.aircraftHeadingDeg = num(param['wpml:aircraftHeading'], 0);
    }
    if (param['wpml:focalLength'] !== undefined) {
      parsed.focalLengthMm = num(param['wpml:focalLength'], 0);
    }
    if (param['wpml:isUseFocalFactor'] !== undefined) {
      parsed.useFocalFactor = num(param['wpml:isUseFocalFactor'], 0) === 1;
      if (parsed.useFocalFactor && parsed.focalLengthMm !== undefined) {
        parsed.zoomRatio = parsed.focalLengthMm;
      }
    }
    if (param['wpml:hoverTime'] !== undefined) {
      parsed.hoverTimeSec = num(param['wpml:hoverTime'], 2);
    }
    if (param['wpml:fileSuffix'] !== undefined) {
      parsed.fileSuffix = String(param['wpml:fileSuffix']);
    }
    if (param['wpml:directoryName'] !== undefined) {
      parsed.directoryName = String(param['wpml:directoryName']);
    }
    if (param['wpml:payloadLensIndex'] !== undefined) {
      parsed.payloadLensIndex = String(param['wpml:payloadLensIndex']);
    }
    if (param['wpml:panoShotSubMode'] !== undefined) {
      parsed.panoMode = String(
        param['wpml:panoShotSubMode'],
      ) as WaypointAction['panoMode'];
    }
    if (param['wpml:orientedPhotoMode'] !== undefined) {
      parsed.orientedPhotoMode = String(
        param['wpml:orientedPhotoMode'],
      ) as WaypointAction['orientedPhotoMode'];
    }

    actions.push(parsed);
  }
  return actions;
}

function parseActionGroups(
  rawGroups: unknown,
  folderStartIdx: number,
  passIndex: number,
): { actions: WaypointAction[]; triggers: SegmentActionTrigger[] } {
  const actions: WaypointAction[] = [];
  const triggers: SegmentActionTrigger[] = [];
  for (const grp of asArray<Record<string, unknown>>(
    rawGroups as Record<string, unknown>[],
  )) {
    const trigger = (grp['wpml:actionTrigger'] ?? {}) as Record<string, unknown>;
    const triggerType = String(trigger['wpml:actionTriggerType'] ?? '');
    const parsed = parseSingleActionGroup(grp, actions.length);

    if (
      (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') &&
      parsed.length > 0
    ) {
      triggers.push({
        startIndex: folderStartIdx + Math.max(0, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
        endIndex: folderStartIdx + Math.max(0, Math.floor(num(grp['wpml:actionGroupEndIndex'], 0))),
        triggerType,
        triggerParam: Math.max(0.1, num(trigger['wpml:actionTriggerParam'], 10)),
        action: parsed[0],
        passIndex,
      });
    } else {
      actions.push(...parsed);
    }
  }
  return { actions, triggers };
}

function parseWaypointsFromFolders(
  folders: Array<Record<string, unknown>>,
  defaultSpeed: number,
  defaultTurnMode: WaypointTurnMode,
): { waypoints: Waypoint[]; actionTriggers: SegmentActionTrigger[] } {
  const waypoints: Waypoint[] = [];
  const actionTriggers: SegmentActionTrigger[] = [];

  for (let fIdx = 0; fIdx < folders.length; fIdx++) {
    const folder = folders[fIdx];
    const folderTurnMode =
      (folder['wpml:globalWaypointTurnMode'] as WaypointTurnMode) ??
      defaultTurnMode;
    const placemarks = asArray<Record<string, unknown>>(
      folder['Placemark'] as Record<string, unknown>[],
    );
    const folderStartIdx = waypoints.length;

    for (const pm of placemarks) {
      const pointObj = pm['Point'] as Record<string, unknown> | undefined;
      if (!pointObj || !pointObj['coordinates']) continue;
      const coords = parseKmlCoordinatesList(String(pointObj['coordinates']), false);
      if (coords.length === 0) continue;

      const headingParam = (pm['wpml:waypointHeadingParam'] ?? {}) as Record<
        string,
        unknown
      >;
      const turnParam = (pm['wpml:waypointTurnParam'] ?? {}) as Record<
        string,
        unknown
      >;
      const gimbalParam = (pm['wpml:waypointGimbalHeadingParam'] ?? {}) as Record<
        string,
        unknown
      >;

      const alt =
        pm['wpml:height'] !== undefined
          ? num(pm['wpml:height'], 50)
          : num(pm['wpml:executeHeight'], 50);

      const gimbalPitch =
        pm['wpml:gimbalPitchAngle'] !== undefined
          ? num(pm['wpml:gimbalPitchAngle'], -45)
          : gimbalParam['wpml:waypointGimbalPitchAngle'] !== undefined
            ? num(gimbalParam['wpml:waypointGimbalPitchAngle'], -45)
            : undefined;

      const gimbalYaw =
        gimbalParam['wpml:waypointGimbalYawAngle'] !== undefined
          ? num(gimbalParam['wpml:waypointGimbalYawAngle'], 0)
          : undefined;

      const poiPoint = parseLatLngAltTriplet(headingParam['wpml:waypointPoiPoint']);
      const rawHeadingMode = String(
        headingParam['wpml:waypointHeadingMode'] ?? 'followWayline',
      );
      const headingMode: WaypointHeadingMode =
        rawHeadingMode === 'towardsPOI'
          ? 'towardPOI'
          : (rawHeadingMode as WaypointHeadingMode);

      const pmGroups = parseActionGroups(pm['wpml:actionGroup'], folderStartIdx, fIdx);
      actionTriggers.push(...pmGroups.triggers);

      const idx = waypoints.length;
      waypoints.push({
        id: `wp_imported_${idx}`,
        index: idx,
        lng: coords[0].lng,
        lat: coords[0].lat,
        alt,
        ellipsoidAlt:
          pm['wpml:ellipsoidHeight'] !== undefined
            ? num(pm['wpml:ellipsoidHeight'], alt)
            : undefined,
        speedMs: num(pm['wpml:waypointSpeed'], defaultSpeed),
        useGlobalSpeed: pm['wpml:useGlobalSpeed'] === 1,
        headingDeg:
          headingParam['wpml:waypointHeadingAngle'] !== undefined
            ? num(headingParam['wpml:waypointHeadingAngle'], 0)
            : undefined,
        headingMode,
        poiPoint,
        turnMode:
          (turnParam['wpml:waypointTurnMode'] as WaypointTurnMode) ??
          folderTurnMode,
        turnDampingDistM:
          turnParam['wpml:waypointTurnDampingDist'] !== undefined
            ? num(turnParam['wpml:waypointTurnDampingDist'], 0)
            : undefined,
        useStraightLine: pm['wpml:useStraightLine'] !== 0,
        gimbalPitchDeg: gimbalPitch,
        gimbalYawDeg: gimbalYaw,
        actions: pmGroups.actions,
        passIndex: fIdx,
      });
    }

    // Also attach Folder-level `<wpml:actionGroup>` definitions (both discrete and continuous triggers)
    const folderCount = waypoints.length - folderStartIdx;
    if (folderCount > 0 && folder['wpml:actionGroup']) {
      for (const grp of asArray<Record<string, unknown>>(
        folder['wpml:actionGroup'] as Record<string, unknown>[],
      )) {
        const trigger = (grp['wpml:actionTrigger'] ?? {}) as Record<string, unknown>;
        const triggerType = String(trigger['wpml:actionTriggerType'] ?? '');
        const parsedActs = parseSingleActionGroup(grp, 0);
        if (
          (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') &&
          parsedActs.length > 0
        ) {
          actionTriggers.push({
            startIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
              ),
            endIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupEndIndex'], 0))),
              ),
            triggerType,
            triggerParam: Math.max(0.1, num(trigger['wpml:actionTriggerParam'], 10)),
            action: parsedActs[0],
            passIndex: fIdx,
          });
          continue;
        }
        const startLocal = Math.max(
          0,
          Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
        );
        const targetWp = waypoints[folderStartIdx + startLocal];
        if (targetWp) {
          targetWp.actions.push(
            ...parseSingleActionGroup(grp, targetWp.actions.length),
          );
        }
      }
    }
  }

  return { waypoints, actionTriggers };
}

function validateSafeArchiveEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error('Invalid KMZ archive: empty or null-byte entry path');
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\') || rawName.includes('\\')) {
    throw new Error(`Invalid KMZ archive: unsafe path "${rawName}"`);
  }
  if (/^[a-zA-Z]:/.test(rawName)) {
    throw new Error(`Invalid KMZ archive: absolute drive path "${rawName}"`);
  }
  const segments = rawName.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Invalid KMZ archive: path traversal detected in "${rawName}"`);
    }
  }
  return rawName.replace(/^(?:\.\/)+/, '');
}

/**
 * Safely unzips a KMZ archive using streaming decompression with strict caps on:
 * - compressed payload size
 * - entry count
 * - path traversal
 * - cumulative uncompressed bytes & extreme zip-bomb expansion ratio (C-01)
 */
export function safeUnzipKmz(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.byteLength === 0) {
    throw new Error('Failed to unzip KMZ archive: empty buffer');
  }
  if (bytes.byteLength > MAX_KMZ_COMPRESSED_BYTES) {
    throw new Error(
      `KMZ archive exceeds maximum compressed size (${MAX_KMZ_COMPRESSED_BYTES} bytes).`,
    );
  }

  const entries: Record<string, Uint8Array> = {};
  let entryCount = 0;
  let totalUncompressedBytes = 0;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  unzip.onfile = (file) => {
    entryCount += 1;
    if (entryCount > MAX_KMZ_ENTRIES) {
      throw new Error(
        `KMZ archive rejected: exceeds maximum entry count (${MAX_KMZ_ENTRIES}).`,
      );
    }

    const safeName = validateSafeArchiveEntryPath(file.name);
    if (safeName.endsWith('/')) {
      return; // Directory entry
    }

    if (
      typeof file.originalSize === 'number' &&
      file.originalSize > MAX_KMZ_UNCOMPRESSED_BYTES
    ) {
      throw new Error(
        `KMZ archive rejected: entry "${safeName}" exceeds uncompressed limit (${MAX_KMZ_UNCOMPRESSED_BYTES} bytes).`,
      );
    }

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    file.ondata = (err, chunk, final) => {
      if (err) {
        throw new Error(`Failed to decompress KMZ entry "${safeName}": ${err.message}`);
      }
      fileBytes += chunk.byteLength;
      totalUncompressedBytes += chunk.byteLength;

      if (totalUncompressedBytes > MAX_KMZ_UNCOMPRESSED_BYTES) {
        throw new Error(
          `KMZ archive rejected: uncompressed size exceeds limit (${MAX_KMZ_UNCOMPRESSED_BYTES} bytes).`,
        );
      }
      if (
        totalUncompressedBytes > 1024 * 1024 &&
        totalUncompressedBytes / Math.max(1, bytes.byteLength) >
          MAX_KMZ_COMPRESSION_RATIO
      ) {
        throw new Error(
          `KMZ archive rejected: suspicious compression ratio (possible ZIP bomb).`,
        );
      }

      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
      if (final) {
        const merged = new Uint8Array(fileBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        entries[safeName] = merged;
      }
    };

    file.start();
  };

  try {
    unzip.push(bytes, true);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('KMZ archive rejected:') ||
        err.message.startsWith('Invalid KMZ archive:'))
    ) {
      throw err;
    }
    throw new Error(
      `Failed to unzip KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return entries;
}

function findStrictWpmlEntry(
  entries: Record<string, Uint8Array>,
  expectedBaseName: 'template.kml' | 'waylines.wpml',
): { key: string; bytes: Uint8Array } | undefined {
  const allowedPaths = new Set([
    `wpmz/${expectedBaseName}`,
    expectedBaseName,
  ]);
  for (const [k, v] of Object.entries(entries)) {
    if (allowedPaths.has(k.toLowerCase())) {
      return { key: k, bytes: v };
    }
  }
  return undefined;
}

function parseValidatedXml(xml: string, label: string): Record<string, unknown> {
  const cleanedXml = stripIllegalXml10Chars(xml);
  const validation = XMLValidator.validate(cleanedXml);
  if (validation !== true) {
    throw new Error(
      `Malformed XML in ${label}: ${validation.err.msg} (line ${validation.err.line})`,
    );
  }
  return xmlParser.parse(cleanedXml) as Record<string, unknown>;
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_MISSION_TYPES_SET = new Set<MissionType>([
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

const VALID_HEIGHT_MODES_SET = new Set<HeightMode>([
  'relativeToStartPoint',
  'EGM96',
  'WGS84',
  'aboveGroundLevel',
  'realTimeFollowSurface',
]);

const VALID_FLY_TO_MODES_SET = new Set<FlyToWaylineMode>([
  'safely',
  'pointToPoint',
]);
const VALID_FINISH_ACTIONS_SET = new Set<FinishAction>([
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
]);
const VALID_RC_LOST_SET = new Set<RcLostAction>([
  'goContinue',
  'executeLostAction',
]);
const VALID_EXIT_RC_LOST_SET = new Set<ExitOnRcLostAction>([
  'goBack',
  'landing',
  'hover',
]);
const VALID_HEADING_MODES_SET = new Set<WaypointHeadingMode>([
  'followWayline',
  'manually',
  'fixed',
  'smoothTransition',
  'towardPOI',
]);
const VALID_TURN_MODES_SET = new Set<WaypointTurnMode>([
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'coordinateTurn',
]);
const VALID_GIMBAL_PITCH_MODES_SET = new Set<GimbalPitchMode>([
  'manual',
  'usePointSetting',
]);
const VALID_ACTION_TYPES_SET = new Set<WaypointActionType>([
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

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isFiniteNum(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function sanitizeJsonTree(value: unknown, depth = 0): unknown {
  if (depth > 32) {
    throw new Error('ExtendedData JSON exceeds maximum nesting depth.');
  }
  if (typeof value === 'string') {
    return stripIllegalXml10Chars(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonTree(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) {
      throw new Error(`Forbidden prototype key "${k}" in ExtendedData JSON.`);
    }
    Object.defineProperty(clean, k, {
      value: sanitizeJsonTree(v, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return clean;
}

function checkEnumOrDefault<T extends string>(
  val: unknown,
  allowed: Set<T>,
  fallback: T,
  field: string,
): T {
  if (val === undefined) return fallback;
  if (typeof val !== 'string' || !allowed.has(val as T)) {
    throw new Error(`Invalid enum value for ${field}.`);
  }
  return val as T;
}

function assertGeo2DArray(val: unknown, field: string): void {
  if (!Array.isArray(val)) {
    throw new Error(`${field} must be an array.`);
  }
  for (const pt of val) {
    if (
      !isPlainObject(pt) ||
      !isFiniteNum(pt.lng) ||
      !isFiniteNum(pt.lat) ||
      !isValidWgs84Coord(pt.lng, pt.lat)
    ) {
      throw new Error(`Invalid coordinate in ${field}.`);
    }
  }
}

/**
 * Strictly strips prototype-pollution keys and validates all structural,
 * numeric, and enum invariants on `<ExtendedData>` `openwayline:mission` JSON (R4-C01).
 */
function parseAndValidateExtendedMission(rawJson: string): Mission {
  const parsed = sanitizeJsonTree(JSON.parse(rawJson));
  if (!isPlainObject(parsed)) {
    throw new Error('ExtendedData mission root must be an object.');
  }

  if (
    typeof parsed.id !== 'string' ||
    parsed.id.trim().length === 0 ||
    FORBIDDEN_PROTO_KEYS.has(parsed.id.trim())
  ) {
    throw new Error('ExtendedData mission.id must be a non-empty safe string.');
  }
  if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
    throw new Error('ExtendedData mission.name must be a non-empty string.');
  }
  if (
    typeof parsed.type !== 'string' ||
    !VALID_MISSION_TYPES_SET.has(parsed.type as MissionType)
  ) {
    throw new Error('ExtendedData mission.type is invalid.');
  }
  if (
    typeof parsed.droneId !== 'string' ||
    parsed.droneId.trim().length === 0 ||
    FORBIDDEN_PROTO_KEYS.has(parsed.droneId.trim()) ||
    !/^[A-Za-z0-9._-]+$/.test(parsed.droneId)
  ) {
    throw new Error('ExtendedData mission.droneId is invalid.');
  }
  if (parsed.description !== undefined && typeof parsed.description !== 'string') {
    throw new Error('ExtendedData mission.description must be a string.');
  }
  if (parsed.author !== undefined && typeof parsed.author !== 'string') {
    throw new Error('ExtendedData mission.author must be a string.');
  }

  const nowIso = new Date().toISOString();
  const createdAt =
    parsed.createdAt === undefined
      ? nowIso
      : typeof parsed.createdAt === 'string' && parsed.createdAt.trim().length > 0
        ? parsed.createdAt
        : (() => {
            throw new Error('Invalid createdAt.');
          })();
  const updatedAt =
    parsed.updatedAt === undefined
      ? createdAt
      : typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim().length > 0
        ? parsed.updatedAt
        : (() => {
            throw new Error('Invalid updatedAt.');
          })();

  if (!isPlainObject(parsed.config)) {
    throw new Error('ExtendedData mission.config must be an object.');
  }
  const cfg = parsed.config;
  if (
    !isPlainObject(cfg.takeoffPoint) ||
    !isFiniteNum(cfg.takeoffPoint.lng) ||
    !isFiniteNum(cfg.takeoffPoint.lat) ||
    !isFiniteNum(cfg.takeoffPoint.alt) ||
    !isValidWgs84Coord(cfg.takeoffPoint.lng, cfg.takeoffPoint.lat)
  ) {
    throw new Error('ExtendedData config.takeoffPoint is invalid.');
  }
  if (
    typeof cfg.heightMode !== 'string' ||
    !VALID_HEIGHT_MODES_SET.has(cfg.heightMode as HeightMode)
  ) {
    throw new Error('ExtendedData config.heightMode is invalid.');
  }
  if (!isFiniteNum(cfg.globalAltitudeM)) {
    throw new Error('ExtendedData config.globalAltitudeM must be finite.');
  }
  if (!isFiniteNum(cfg.globalSpeedMs) || cfg.globalSpeedMs <= 0) {
    throw new Error('ExtendedData config.globalSpeedMs must be positive.');
  }
  if (
    cfg.takeoffSecurityHeightM !== undefined &&
    (!isFiniteNum(cfg.takeoffSecurityHeightM) || cfg.takeoffSecurityHeightM < 0)
  ) {
    throw new Error('Invalid config.takeoffSecurityHeightM.');
  }
  if (
    cfg.transitionalSpeedMs !== undefined &&
    (!isFiniteNum(cfg.transitionalSpeedMs) || cfg.transitionalSpeedMs <= 0)
  ) {
    throw new Error('Invalid config.transitionalSpeedMs.');
  }
  if (
    cfg.autoRthAltitudeM !== undefined &&
    (!isFiniteNum(cfg.autoRthAltitudeM) || cfg.autoRthAltitudeM < 0)
  ) {
    throw new Error('Invalid config.autoRthAltitudeM.');
  }
  if (
    cfg.terrainFollowSpacingM !== undefined &&
    (!isFiniteNum(cfg.terrainFollowSpacingM) || cfg.terrainFollowSpacingM <= 0)
  ) {
    throw new Error('Invalid config.terrainFollowSpacingM.');
  }
  if (
    cfg.shutterSpeedSec !== undefined &&
    (!isFiniteNum(cfg.shutterSpeedSec) || cfg.shutterSpeedSec <= 0)
  ) {
    throw new Error('Invalid config.shutterSpeedSec.');
  }

  cfg.takeoffSecurityHeightM = isFiniteNum(cfg.takeoffSecurityHeightM)
    ? cfg.takeoffSecurityHeightM
    : 20;
  cfg.transitionalSpeedMs = isFiniteNum(cfg.transitionalSpeedMs)
    ? cfg.transitionalSpeedMs
    : 10;
  cfg.flyToWaylineMode = checkEnumOrDefault(
    cfg.flyToWaylineMode,
    VALID_FLY_TO_MODES_SET,
    'safely',
    'flyToWaylineMode',
  );
  cfg.finishAction = checkEnumOrDefault(
    cfg.finishAction,
    VALID_FINISH_ACTIONS_SET,
    'goHome',
    'finishAction',
  );
  cfg.exitOnRcLost = checkEnumOrDefault(
    cfg.exitOnRcLost,
    VALID_RC_LOST_SET,
    'executeLostAction',
    'exitOnRcLost',
  );
  cfg.executeRcLostAction = checkEnumOrDefault(
    cfg.executeRcLostAction,
    VALID_EXIT_RC_LOST_SET,
    'goBack',
    'executeRcLostAction',
  );
  cfg.globalHeadingMode = checkEnumOrDefault(
    cfg.globalHeadingMode,
    VALID_HEADING_MODES_SET,
    'followWayline',
    'globalHeadingMode',
  );
  cfg.globalTurnMode = checkEnumOrDefault(
    cfg.globalTurnMode,
    VALID_TURN_MODES_SET,
    'toPointAndStopWithDiscontinuityCurvature',
    'globalTurnMode',
  );
  cfg.gimbalPitchMode = checkEnumOrDefault(
    cfg.gimbalPitchMode,
    VALID_GIMBAL_PITCH_MODES_SET,
    'usePointSetting',
    'gimbalPitchMode',
  );

  if (!Array.isArray(parsed.waypoints) || parsed.waypoints.length > 20000) {
    throw new Error('ExtendedData mission.waypoints must be a valid array.');
  }
  for (let i = 0; i < parsed.waypoints.length; i++) {
    const wp = parsed.waypoints[i];
    if (
      !isPlainObject(wp) ||
      !isFiniteNum(wp.lng) ||
      !isFiniteNum(wp.lat) ||
      !isFiniteNum(wp.alt) ||
      !isValidWgs84Coord(wp.lng, wp.lat)
    ) {
      throw new Error(`Invalid waypoint at index ${i}.`);
    }
    if (wp.id !== undefined && typeof wp.id !== 'string') {
      throw new Error(`Invalid waypoint.id at index ${i}.`);
    }
    wp.id = (wp.id as string | undefined) || `wp_${i}`;
    wp.index = i;
    if (
      wp.headingMode !== undefined &&
      (typeof wp.headingMode !== 'string' ||
        !VALID_HEADING_MODES_SET.has(wp.headingMode as WaypointHeadingMode))
    ) {
      throw new Error(`Invalid waypoint.headingMode at index ${i}.`);
    }
    if (
      wp.turnMode !== undefined &&
      (typeof wp.turnMode !== 'string' ||
        !VALID_TURN_MODES_SET.has(wp.turnMode as WaypointTurnMode))
    ) {
      throw new Error(`Invalid waypoint.turnMode at index ${i}.`);
    }
    if (wp.poiPoint !== undefined) {
      if (
        !isPlainObject(wp.poiPoint) ||
        !isFiniteNum(wp.poiPoint.lng) ||
        !isFiniteNum(wp.poiPoint.lat) ||
        !isFiniteNum(wp.poiPoint.alt) ||
        !isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat)
      ) {
        throw new Error(`Invalid waypoint.poiPoint at index ${i}.`);
      }
    }
    if (wp.actions === undefined) {
      wp.actions = [];
    } else if (!Array.isArray(wp.actions)) {
      throw new Error(`Invalid waypoint.actions at index ${i}.`);
    }
    for (let j = 0; j < (wp.actions as unknown[]).length; j++) {
      const act = (wp.actions as unknown[])[j];
      if (
        !isPlainObject(act) ||
        typeof act.type !== 'string' ||
        !VALID_ACTION_TYPES_SET.has(act.type as WaypointActionType)
      ) {
        throw new Error(`Invalid waypoint action at wp ${i}, act ${j}.`);
      }
      if (act.id !== undefined && typeof act.id !== 'string') {
        throw new Error(`Invalid action.id at wp ${i}, act ${j}.`);
      }
      act.id = (act.id as string | undefined) || `act_${i}_${j}`;
      if (act.fileSuffix !== undefined && typeof act.fileSuffix !== 'string') {
        throw new Error(`Invalid action.fileSuffix at wp ${i}, act ${j}.`);
      }
      if (
        act.directoryName !== undefined &&
        typeof act.directoryName !== 'string'
      ) {
        throw new Error(`Invalid action.directoryName at wp ${i}, act ${j}.`);
      }
    }
  }

  const mType = parsed.type as MissionType;
  if (
    parsed.areaParams !== undefined ||
    mType === 'mapping2d' ||
    mType === 'mapping3d'
  ) {
    if (!isPlainObject(parsed.areaParams)) {
      throw new Error('Missing or invalid areaParams.');
    }
    assertGeo2DArray(parsed.areaParams.polygon, 'areaParams.polygon');
    if (!isFiniteNum(parsed.areaParams.altitudeM)) {
      throw new Error('Invalid areaParams.altitudeM.');
    }
    if (
      parsed.areaParams.shootMode !== undefined &&
      parsed.areaParams.shootMode !== 'time' &&
      parsed.areaParams.shootMode !== 'distance'
    ) {
      throw new Error('Invalid areaParams.shootMode.');
    }
    parsed.areaParams.shootMode = parsed.areaParams.shootMode ?? 'time';
  }

  if (parsed.stripParams !== undefined || mType === 'mappingStrip') {
    if (!isPlainObject(parsed.stripParams)) {
      throw new Error('Missing or invalid stripParams.');
    }
    assertGeo2DArray(parsed.stripParams.polyline, 'stripParams.polyline');
    if (!isFiniteNum(parsed.stripParams.altitudeM)) {
      throw new Error('Invalid stripParams.altitudeM.');
    }
    if (
      parsed.stripParams.shootMode !== undefined &&
      parsed.stripParams.shootMode !== 'time' &&
      parsed.stripParams.shootMode !== 'distance'
    ) {
      throw new Error('Invalid stripParams.shootMode.');
    }
    parsed.stripParams.shootMode = parsed.stripParams.shootMode ?? 'time';
  }

  if (parsed.facadeParams !== undefined || mType === 'facade') {
    if (!isPlainObject(parsed.facadeParams)) {
      throw new Error('Missing or invalid facadeParams.');
    }
    assertGeo2DArray(parsed.facadeParams.baseline, 'facadeParams.baseline');
    if (
      parsed.facadeParams.side !== 'left' &&
      parsed.facadeParams.side !== 'right'
    ) {
      throw new Error('Invalid facadeParams.side.');
    }
    if (
      parsed.facadeParams.scanPattern !== 'horizontal' &&
      parsed.facadeParams.scanPattern !== 'vertical'
    ) {
      throw new Error('Invalid facadeParams.scanPattern.');
    }
  }

  if (
    parsed.solidParams !== undefined ||
    mType === 'mappingPrism' ||
    mType === 'mappingCylinder'
  ) {
    if (!isPlainObject(parsed.solidParams)) {
      throw new Error('Missing or invalid solidParams.');
    }
    if (
      parsed.solidParams.shape !== 'prism' &&
      parsed.solidParams.shape !== 'cylinder'
    ) {
      throw new Error('Invalid solidParams.shape.');
    }
    if (
      !isPlainObject(parsed.solidParams.center) ||
      !isFiniteNum(parsed.solidParams.center.lng) ||
      !isFiniteNum(parsed.solidParams.center.lat) ||
      !isValidWgs84Coord(
        parsed.solidParams.center.lng,
        parsed.solidParams.center.lat,
      )
    ) {
      throw new Error('Invalid solidParams.center.');
    }
    if (parsed.solidParams.footprint !== undefined) {
      assertGeo2DArray(parsed.solidParams.footprint, 'solidParams.footprint');
    }
  }

  if (parsed.surfaceInspectParams !== undefined || mType === 'surfaceInspect') {
    if (
      !isPlainObject(parsed.surfaceInspectParams) ||
      !Array.isArray(parsed.surfaceInspectParams.volumes)
    ) {
      throw new Error('Missing or invalid surfaceInspectParams.');
    }
    for (const vol of parsed.surfaceInspectParams.volumes) {
      if (!isPlainObject(vol) || typeof vol.id !== 'string') {
        throw new Error('Invalid surfaceInspect volume.');
      }
      assertGeo2DArray(vol.footprint, 'surfaceInspectParams.volumes.footprint');
    }
    if (
      parsed.surfaceInspectParams.samplePoints !== undefined &&
      !Array.isArray(parsed.surfaceInspectParams.samplePoints)
    ) {
      throw new Error('Invalid surfaceInspectParams.samplePoints.');
    }
  }

  if (parsed.patrolParams !== undefined || mType === 'targetDetection') {
    if (!isPlainObject(parsed.patrolParams)) {
      throw new Error('Missing or invalid patrolParams.');
    }
    if (
      parsed.patrolParams.mode !== 'route' &&
      parsed.patrolParams.mode !== 'area'
    ) {
      throw new Error('Invalid patrolParams.mode.');
    }
    assertGeo2DArray(parsed.patrolParams.route, 'patrolParams.route');
    assertGeo2DArray(parsed.patrolParams.polygon, 'patrolParams.polygon');
    if (
      !Array.isArray(parsed.patrolParams.targetTypes) ||
      parsed.patrolParams.targetTypes.some((t) => typeof t !== 'string')
    ) {
      throw new Error('Invalid patrolParams.targetTypes.');
    }
  }

  if (parsed.actionTriggers !== undefined) {
    if (!Array.isArray(parsed.actionTriggers)) {
      throw new Error('Invalid mission.actionTriggers.');
    }
    for (const trig of parsed.actionTriggers) {
      if (
        !isPlainObject(trig) ||
        !isFiniteNum(trig.startIndex) ||
        !isFiniteNum(trig.endIndex) ||
        !isFiniteNum(trig.triggerParam) ||
        trig.triggerParam <= 0 ||
        (trig.triggerType !== 'multipleDistance' &&
          trig.triggerType !== 'multipleTiming') ||
        !isPlainObject(trig.action) ||
        typeof trig.action.type !== 'string' ||
        !VALID_ACTION_TYPES_SET.has(trig.action.type as WaypointActionType)
      ) {
        throw new Error('Invalid mission.actionTriggers entry.');
      }
    }
  }

  if (parsed.noFlyZones !== undefined) {
    if (!Array.isArray(parsed.noFlyZones)) {
      throw new Error('Invalid mission.noFlyZones.');
    }
    for (const nfz of parsed.noFlyZones) {
      if (
        !isPlainObject(nfz) ||
        typeof nfz.id !== 'string' ||
        typeof nfz.name !== 'string'
      ) {
        throw new Error('Invalid noFlyZone entry.');
      }
      assertGeo2DArray(nfz.polygon, 'noFlyZones.polygon');
    }
  }

  if (parsed.metadata !== undefined && !isPlainObject(parsed.metadata)) {
    throw new Error('Invalid mission.metadata.');
  }

  parsed.createdAt = createdAt;
  parsed.updatedAt = updatedAt;

  return parsed as unknown as Mission;
}

/**
 * Parses a WPML 1.0.6 `.kmz` archive back into a canonical OpenWayline `Mission`.
 * Restores OpenWayline missions losslessly via KML `<ExtendedData>`, and cleanly
 * parses external third-party WPML 1.0.6 `.kmz` files that lack `<ExtendedData>`.
 */
function inferFacadeParamsFromWaypoints(
  baseline: GeoPoint2D[],
  primaryFolder: Record<string, unknown>,
  overlap: Record<string, unknown>,
  waylineWaypoints: Waypoint[],
  importedTriggers: SegmentActionTrigger[],
): FacadeParams {
  const hasStandoffTag = primaryFolder['wpml:standoffDistance'] !== undefined;
  const hasBottomTag = primaryFolder['wpml:bottomHeight'] !== undefined;
  const hasTopTag = primaryFolder['wpml:topHeight'] !== undefined;
  const hasIncTag = primaryFolder['wpml:inclinationAngle'] !== undefined;

  let standoffDistanceM = num(primaryFolder['wpml:standoffDistance'], 15);
  let side: 'left' | 'right' = 'right';
  let bottomHeightM = num(primaryFolder['wpml:bottomHeight'], 10);
  let topHeightM = num(primaryFolder['wpml:topHeight'], 50);
  let inclinationDeg = num(primaryFolder['wpml:inclinationAngle'], 0);
  let scanPattern: 'horizontal' | 'vertical' = 'horizontal';
  let gimbalPitchDeg = 0;
  let extendEndsM: number | undefined;
  let hoverAtWaypoints: boolean | undefined;

  if (waylineWaypoints.length > 0 && baseline.length >= 2) {
    const alts = waylineWaypoints
      .map((w) => w.alt)
      .filter((a) => Number.isFinite(a));
    if (alts.length > 0) {
      if (!hasBottomTag) {
        bottomHeightM = Number(Math.min(...alts).toFixed(2));
      }
      if (!hasTopTag) {
        topHeightM = Number(
          Math.max(bottomHeightM + 2, Math.max(...alts)).toFixed(2),
        );
      }
    }

    const origin: GeoPoint3D = {
      lng: baseline[0].lng,
      lat: baseline[0].lat,
      alt: 0,
    };
    const enuBase = baseline.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));

    let validSegIdx = -1;
    let pA = enuBase[0];
    let pB = enuBase[1];
    let segLen = 0;
    for (let s = 0; s < enuBase.length - 1; s++) {
      const len = Math.hypot(
        enuBase[s + 1].east - enuBase[s].east,
        enuBase[s + 1].north - enuBase[s].north,
      );
      if (len >= 0.6) {
        validSegIdx = s;
        pA = enuBase[s];
        pB = enuBase[s + 1];
        segLen = len;
        break;
      }
    }

    if (validSegIdx >= 0 && segLen >= 0.6) {
      const tx = (pB.east - pA.east) / segLen;
      const ty = (pB.north - pA.north) / segLen;
      const rx = ty;
      const ry = -tx;

      const faceCandidates = waylineWaypoints.filter(
        (w) => (w.passIndex ?? 0) === validSegIdx,
      );
      const faceWps =
        faceCandidates.length > 0 ? faceCandidates : waylineWaypoints;
      const enuFace = faceWps.map((w) => ({
        w,
        e: wgs84ToEnu({ lng: w.lng, lat: w.lat, alt: 0 }, origin),
      }));

      const avgRight =
        enuFace.reduce(
          (sum, item) =>
            sum +
            (item.e.east - pA.east) * rx +
            (item.e.north - pA.north) * ry,
          0,
        ) / enuFace.length;
      side = avgRight < 0 ? 'left' : 'right';

      const nx = side === 'left' ? -ty : ty;
      const ny = side === 'left' ? tx : -tx;
      const projected = enuFace.map(({ w, e }) => ({
        u: (e.east - pA.east) * tx + (e.north - pA.north) * ty,
        d: (e.east - pA.east) * nx + (e.north - pA.north) * ny,
        h: w.alt,
      }));

      if (projected.length >= 2) {
        const du01 = Math.abs(projected[1].u - projected[0].u);
        const dh01 = Math.abs(projected[1].h - projected[0].h);
        scanPattern = dh01 > du01 ? 'vertical' : 'horizontal';
      }

      const bottomPts = projected.filter(
        (p) => Math.abs(p.h - bottomHeightM) <= 0.5,
      );
      const topPts = projected.filter(
        (p) => Math.abs(p.h - topHeightM) <= 0.5,
      );
      const dBottom =
        bottomPts.length > 0
          ? bottomPts.reduce((s, p) => s + p.d, 0) / bottomPts.length
          : projected[0].d;
      const dTop =
        topPts.length > 0
          ? topPts.reduce((s, p) => s + p.d, 0) / topPts.length
          : projected[projected.length - 1].d;

      if (
        !hasIncTag &&
        topHeightM - bottomHeightM >= 1.0 &&
        bottomPts.length > 0 &&
        topPts.length > 0
      ) {
        const tanInc = (dBottom - dTop) / (topHeightM - bottomHeightM);
        const rawIncDeg = radToDeg(Math.atan(tanInc));
        inclinationDeg =
          Math.abs(rawIncDeg) < 0.05
            ? 0
            : Number(Math.max(-45, Math.min(60, rawIncDeg)).toFixed(2));
      }

      if (!hasStandoffTag && Number.isFinite(dBottom)) {
        const incRad = (inclinationDeg * Math.PI) / 180;
        const cosInc = Math.max(0.2, Math.cos(incRad));
        standoffDistanceM = Number(Math.max(3, dBottom * cosInc).toFixed(2));
      }

      const minU = Math.min(...projected.map((p) => p.u));
      if (minU < -0.1) {
        extendEndsM = Number((-minU).toFixed(2));
      }
    }

    const firstGimbalAct = waylineWaypoints[0].actions.find(
      (a) => a.type === 'gimbalRotate' && a.gimbalPitchDeg !== undefined,
    );
    const detectedPitch =
      firstGimbalAct?.gimbalPitchDeg ?? waylineWaypoints[0].gimbalPitchDeg;
    if (detectedPitch !== undefined && Number.isFinite(detectedPitch)) {
      gimbalPitchDeg =
        Math.abs(detectedPitch - -inclinationDeg) < 0.05
          ? 0
          : Number(detectedPitch.toFixed(2));
    }

    if (
      importedTriggers.length === 0 &&
      waylineWaypoints.some((w) =>
        w.actions.some((a) => a.type === 'takePhoto'),
      )
    ) {
      hoverAtWaypoints = true;
    }
  }

  return {
    baseline,
    standoffDistanceM,
    side,
    bottomHeightM,
    topHeightM,
    inclinationDeg,
    frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 75),
    sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
    scanPattern,
    gimbalPitchDeg,
    ...(extendEndsM !== undefined ? { extendEndsM } : {}),
    ...(hoverAtWaypoints ? { hoverAtWaypoints } : {}),
  };
}

/**
 * Reconciles the authoritative survey flight altitude across `waylines.wpml` and `template.kml`.
 *
 * OpenWayline v1.0.0 / v1.1.0 strict-mode exports (no `<ExtendedData>`) and certain external
 * WPML generators write the global waypoint fallback height (e.g. `60.00`) into `<wpml:globalHeight>`
 * while writing the true executed survey altitude (e.g. `80.00` / `75.00` / GSD-derived height)
 * onto `<Placemark><wpml:executeHeight>` in `waylines.wpml`. Using the median datum-reconciled
 * altitude of the primary survey pass recovers the exact executed flight height (immune to
 * 0.01 m XML quantization jitter) and falls back cleanly to `template.kml` when no executable
 * waypoints are present.
 */
function resolveAuthoritativeSurveyAltitudeM(
  waylineWaypoints: Waypoint[],
  coordSys: Record<string, unknown>,
  primaryFolder: Record<string, unknown>,
  fallbackGlobalAltM: number,
): number {
  const templateShootAltM = num(
    coordSys['wpml:globalShootHeight'] ?? primaryFolder['wpml:globalHeight'],
    fallbackGlobalAltM,
  );
  if (waylineWaypoints.length === 0) {
    return templateShootAltM;
  }

  const firstPass = waylineWaypoints[0]?.passIndex ?? 0;
  let candidates = waylineWaypoints
    .filter(
      (w) =>
        (w.passIndex ?? 0) === firstPass &&
        Number.isFinite(w.alt) &&
        w.alt >= 5,
    )
    .map((w) => w.alt);

  if (candidates.length === 0) {
    candidates = waylineWaypoints
      .filter((w) => Number.isFinite(w.alt) && w.alt >= 5)
      .map((w) => w.alt);
  }
  if (candidates.length === 0) {
    return templateShootAltM;
  }

  candidates.sort((a, b) => a - b);
  const mid = Math.floor(candidates.length / 2);
  const median =
    candidates.length % 2 === 1
      ? candidates[mid]!
      : 0.5 * (candidates[mid - 1]! + candidates[mid]!);
  const inferredAltM = Number(median.toFixed(2));

  return Math.abs(inferredAltM - templateShootAltM) > 0.02
    ? inferredAltM
    : templateShootAltM;
}

export function parseKmzToMission(
  input: Uint8Array | ArrayBuffer,
): ParseKmzResult {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const warnings: string[] = [];

  const entries = safeUnzipKmz(bytes);

  const templateEntry = findStrictWpmlEntry(entries, 'template.kml');
  const waylinesEntry = findStrictWpmlEntry(entries, 'waylines.wpml');

  if (!templateEntry && !waylinesEntry) {
    throw new Error(
      'Invalid WPML KMZ archive: neither wpmz/template.kml nor wpmz/waylines.wpml was found.',
    );
  }

  const templateKml = templateEntry ? strFromU8(templateEntry.bytes) : '';
  const waylinesWpml = waylinesEntry ? strFromU8(waylinesEntry.bytes) : '';

  if (!templateEntry) {
    warnings.push(
      'Archive is missing wpmz/template.kml; reconstructed from waylines.wpml.',
    );
  }
  if (!waylinesEntry) {
    warnings.push(
      'Archive is missing wpmz/waylines.wpml; compiled from template.kml.',
    );
  }

  const parsedTemplate = templateKml
    ? parseValidatedXml(templateKml, 'wpmz/template.kml')
    : null;
  const parsedWaylines = waylinesWpml
    ? parseValidatedXml(waylinesWpml, 'wpmz/waylines.wpml')
    : null;

  const tplDoc = (parsedTemplate?.kml as Record<string, unknown> | undefined)
    ?.Document as Record<string, unknown> | undefined;
  const wlDoc = (parsedWaylines?.kml as Record<string, unknown> | undefined)
    ?.Document as Record<string, unknown> | undefined;

  if (!tplDoc && !wlDoc) {
    throw new Error(
      'Invalid WPML XML: missing <kml><Document> root structure.',
    );
  }

  // 1. Check for lossless OpenWayline ExtendedData envelope
  const extData = tplDoc?.ExtendedData as Record<string, unknown> | undefined;
  if (extData) {
    const dataItems = asArray<Record<string, unknown>>(
      extData.Data as Record<string, unknown>[],
    );
    const missionData = dataItems.find(
      (d) => d['@_name'] === 'openwayline:mission',
    );
    if (missionData && typeof missionData.value === 'string') {
      try {
        const restored = parseAndValidateExtendedMission(missionData.value);
        const compiled = planMission(restored);
        return {
          mission: restored,
          templateKml,
          waylinesWpml,
          compiled,
          warnings,
        };
      } catch {
        warnings.push(
          'Found openwayline:mission ExtendedData but failed JSON or schema validation; falling back to WPML XML reconstruction.',
        );
      }
    }
  }

  // 2. Clean external WPML 1.0.6 XML reconstruction (no ExtendedData required)
  const doc = tplDoc ?? wlDoc ?? {};
  const missionCfg = (doc['wpml:missionConfig'] ??
    wlDoc?.['wpml:missionConfig'] ??
    {}) as Record<string, unknown>;
  const droneInfo = (missionCfg['wpml:droneInfo'] ?? {}) as Record<
    string,
    unknown
  >;
  const payloadInfo = (missionCfg['wpml:payloadInfo'] ?? {}) as Record<
    string,
    unknown
  >;

  const drone =
    droneInfo['wpml:droneEnumValue'] !== undefined
      ? findDroneByWpmlEnum(
          num(droneInfo['wpml:droneEnumValue'], 0),
          num(droneInfo['wpml:droneSubEnumValue'], 0),
          payloadInfo['wpml:payloadEnumValue'] !== undefined
            ? num(payloadInfo['wpml:payloadEnumValue'], 0)
            : undefined,
        )
      : getDroneProfile('generic');

  const tplFolders = asArray<Record<string, unknown>>(
    tplDoc?.Folder as Record<string, unknown>[],
  );
  const wlFolders = asArray<Record<string, unknown>>(
    wlDoc?.Folder as Record<string, unknown>[],
  );
  const primaryFolder = tplFolders[0] ?? wlFolders[0] ?? {};
  const primaryWlFolder = wlFolders[0] ?? {};

  const coordSys = (primaryFolder['wpml:waylineCoordinateSysParam'] ??
    {}) as Record<string, unknown>;

  let rawTemplateType = String(primaryFolder['wpml:templateType'] ?? 'waypoint');
  // External DJI facade missions may use templateType=mapping2d + facadeWaylineEnable=1 (C-08)
  if (
    rawTemplateType === 'mapping2d' &&
    num(primaryFolder['wpml:facadeWaylineEnable'], 0) === 1
  ) {
    rawTemplateType = 'facade';
  }

  const allowedTypes: MissionType[] = [
    'waypoint',
    'mapping2d',
    'mapping3d',
    'mappingStrip',
    'facade',
    'mappingPrism',
    'mappingCylinder',
    'targetDetection',
  ];
  let missionType: MissionType = allowedTypes.includes(
    rawTemplateType as MissionType,
  )
    ? (rawTemplateType as MissionType)
    : 'waypoint';

  const allowedHeights: HeightMode[] = [
    'relativeToStartPoint',
    'EGM96',
    'WGS84',
    'aboveGroundLevel',
    'realTimeFollowSurface',
  ];

  const tplHeightModeRaw = String(coordSys['wpml:heightMode'] ?? '');
  const execHeightModeRaw = String(
    primaryWlFolder['wpml:executeHeightMode'] ??
      primaryFolder['wpml:executeHeightMode'] ??
      '',
  );

  const tplHeightMode: HeightMode | undefined = allowedHeights.includes(
    tplHeightModeRaw as HeightMode,
  )
    ? (tplHeightModeRaw as HeightMode)
    : undefined;
  const execHeightMode: HeightMode | undefined = allowedHeights.includes(
    execHeightModeRaw as HeightMode,
  )
    ? (execHeightModeRaw as HeightMode)
    : undefined;

  let heightMode: HeightMode =
    tplHeightMode ?? execHeightMode ?? 'relativeToStartPoint';

  const globalSpeedMs = num(
    primaryFolder['wpml:autoFlightSpeed'],
    drone.flight.defaultSpeedMs,
  );
  const globalAltitudeM = num(
    primaryFolder['wpml:globalHeight'] ?? coordSys['wpml:globalShootHeight'],
    60,
  );
  const globalTurnMode: WaypointTurnMode =
    (primaryFolder['wpml:globalWaypointTurnMode'] as WaypointTurnMode) ??
    'toPointAndStopWithDiscontinuityCurvature';

  const tplParsed =
    tplFolders.length > 0
      ? parseWaypointsFromFolders(tplFolders, globalSpeedMs, globalTurnMode)
      : { waypoints: [], actionTriggers: [] };
  const wlParsed =
    wlFolders.length > 0
      ? parseWaypointsFromFolders(wlFolders, globalSpeedMs, globalTurnMode)
      : { waypoints: [], actionTriggers: [] };
  const tplWaypoints = tplParsed.waypoints;
  const wlWaypoints = wlParsed.waypoints;
  const importedTriggers =
    wlParsed.actionTriggers.length > 0
      ? wlParsed.actionTriggers
      : tplParsed.actionTriggers;

  // Reconcile altitude datum between template.kml and waylines.wpml (C-04, R1-C01)
  // When template heightMode is `aboveGroundLevel` with baked 3D `WGS84` execution heights
  // (or non-waypoint `relativeToStartPoint` with baked `WGS84` execution heights) and no
  // embedded DEM raster exists in KMZ, preserve exact 3D executable WGS84 altitudes & waypoints.
  const hasBakedAglWgs84 =
    tplHeightMode === 'aboveGroundLevel' &&
    (execHeightMode === 'WGS84' ||
      (wlWaypoints.length === 0 &&
        tplWaypoints.some(
          (w) =>
            w.ellipsoidAlt !== undefined &&
            Math.abs(w.ellipsoidAlt - w.alt) > 0.01,
        )));

  let waylineWaypoints: Waypoint[];
  if (hasBakedAglWgs84) {
    heightMode = 'WGS84';
    if (wlWaypoints.length > 0) {
      waylineWaypoints = wlWaypoints.map((ww, i) => {
        const tw =
          tplWaypoints.length === wlWaypoints.length
            ? tplWaypoints[i]
            : undefined;
        if (!tw) {
          return { ...ww, ellipsoidAlt: ww.alt };
        }
        return {
          ...ww,
          ellipsoidAlt: ww.alt,
          actions: ww.actions.length > 0 ? ww.actions : tw.actions,
          poiPoint: ww.poiPoint ?? tw.poiPoint,
          headingDeg: ww.headingDeg ?? tw.headingDeg,
          gimbalPitchDeg: ww.gimbalPitchDeg ?? tw.gimbalPitchDeg,
          gimbalYawDeg: ww.gimbalYawDeg ?? tw.gimbalYawDeg,
        };
      });
    } else {
      waylineWaypoints = tplWaypoints.map((tw) => {
        const wgsAlt = tw.ellipsoidAlt ?? tw.alt;
        return { ...tw, alt: wgsAlt, ellipsoidAlt: wgsAlt };
      });
    }
    if (missionType !== 'waypoint') {
      missionType = 'waypoint';
    }
    warnings.push(
      'External/strict KMZ had template heightMode="aboveGroundLevel" with baked 3D WGS84 execution altitudes and no embedded DEM; imported as WGS84 waypoint trajectory to preserve exact 3D terrain clearance.',
    );
  } else if (
    tplWaypoints.length > 0 &&
    (missionType === 'waypoint' || wlWaypoints.length === 0)
  ) {
    // Prefer template.kml heights (already expressed in tplHeightMode) and merge executable actions if missing
    waylineWaypoints = tplWaypoints.map((tw, i) => {
      const ww = wlWaypoints[i];
      if (!ww) return tw;
      return {
        ...tw,
        actions: tw.actions.length > 0 ? tw.actions : ww.actions,
        poiPoint: tw.poiPoint ?? ww.poiPoint,
        headingDeg: tw.headingDeg ?? ww.headingDeg,
        gimbalPitchDeg: tw.gimbalPitchDeg ?? ww.gimbalPitchDeg,
        gimbalYawDeg: tw.gimbalYawDeg ?? ww.gimbalYawDeg,
      };
    });
  } else {
    waylineWaypoints = wlWaypoints;
    if (
      waylineWaypoints.length > 0 &&
      tplHeightMode &&
      execHeightMode &&
      tplHeightMode !== execHeightMode
    ) {
      if (tplHeightMode === 'EGM96' && execHeightMode === 'WGS84') {
        // Convert WGS84 executeHeight back to EGM96 orthometric height to prevent double geoid shift
        waylineWaypoints = waylineWaypoints.map((wp) => ({
          ...wp,
          ellipsoidAlt: wp.alt,
          alt: Number((wp.alt - getEgm96UndulationM(wp.lat, wp.lng)).toFixed(3)),
        }));
      } else if (
        tplHeightMode === 'relativeToStartPoint' &&
        execHeightMode === 'WGS84'
      ) {
        // Preserve exact 3D WGS84 execution trajectory instead of re-planning globalAltitudeM as flat WGS84
        heightMode = 'WGS84';
        if (missionType !== 'waypoint') {
          missionType = 'waypoint';
        }
        warnings.push(
          `External KMZ had template heightMode="${tplHeightMode}" with waylines executeHeightMode="WGS84" and no template waypoint heights; imported as WGS84 waypoint trajectory to preserve exact 3D altitude.`,
        );
      }
    }
  }

  let takeoffPoint: GeoPoint3D = {
    lng: waylineWaypoints[0]?.lng ?? 0,
    lat: waylineWaypoints[0]?.lat ?? 0,
    alt: 0,
  };
  const parsedTakeoff = parseLatLngAltTriplet(missionCfg['wpml:takeOffRefPoint']);
  if (parsedTakeoff) {
    takeoffPoint = parsedTakeoff;
  }

  const config: MissionGlobalConfig = {
    takeoffPoint,
    heightMode,
    globalAltitudeM,
    globalSpeedMs,
    takeoffSecurityHeightM: num(missionCfg['wpml:takeOffSecurityHeight'], 20),
    transitionalSpeedMs: num(missionCfg['wpml:globalTransitionalSpeed'], 10),
    flyToWaylineMode:
      (missionCfg['wpml:flyToWaylineMode'] as FlyToWaylineMode) ?? 'safely',
    finishAction: (missionCfg['wpml:finishAction'] as FinishAction) ?? 'goHome',
    exitOnRcLost:
      (missionCfg['wpml:exitOnRCLost'] as RcLostAction) ?? 'executeLostAction',
    executeRcLostAction:
      (missionCfg['wpml:executeRCLostAction'] as ExitOnRcLostAction) ?? 'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode,
    gimbalPitchMode:
      (primaryFolder['wpml:gimbalPitchMode'] as GimbalPitchMode) ??
      'usePointSetting',
    autoRthAltitudeM: num(missionCfg['wpml:globalRTHHeight'], 100),
  };

  const nowIso = new Date().toISOString();
  const createIso =
    doc['wpml:createTime'] !== undefined
      ? safeIsoFromUnixMs(doc['wpml:createTime'], nowIso)
      : nowIso;
  const updateIso =
    doc['wpml:updateTime'] !== undefined
      ? safeIsoFromUnixMs(doc['wpml:updateTime'], createIso)
      : createIso;

  const docName =
    typeof doc['name'] === 'string' && doc['name'].trim().length > 0
      ? doc['name'].trim()
      : undefined;

  const mission: Mission = {
    id: `imported_${Date.now()}`,
    name:
      docName ??
      (doc['wpml:author']
        ? `Imported WPML (${missionType})`
        : 'Imported Mission'),
    type: missionType,
    droneId: drone.id,
    createdAt: createIso,
    updatedAt: updateIso,
    author: doc['wpml:author'] ? String(doc['wpml:author']) : 'Imported',
    config,
    waypoints: waylineWaypoints,
  };

  // Extract polygon/polyline template parameters when importing external template.kml
  const surveyAltitudeM = resolveAuthoritativeSurveyAltitudeM(
    waylineWaypoints,
    coordSys,
    primaryFolder,
    globalAltitudeM,
  );
  const primaryPlacemarks = asArray<Record<string, unknown>>(
    primaryFolder['Placemark'] as Record<string, unknown>[],
  );
  const firstPm = primaryPlacemarks[0];

  if (missionType === 'mapping2d' || missionType === 'mapping3d') {
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates, true);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (polygon.length >= 3) {
      const discreteHover =
        waylineWaypoints.length > 0 &&
        importedTriggers.length === 0 &&
        waylineWaypoints.some((w) =>
          w.actions.some((a) => a.type === 'takePhoto'),
        );
      mission.areaParams = {
        polygon,
        altitudeM: surveyAltitudeM,
        frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 80),
        sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
        flightAngleDeg: num(primaryFolder['wpml:direction'], 0),
        marginM: num(primaryFolder['wpml:margin'], 0),
        gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -90,
        elevationOptimize: primaryFolder['wpml:elevationOptimizeEnable'] === 1,
        obliqueMode: missionType === 'mapping3d',
        obliqueGimbalPitchDeg: num(primaryFolder['wpml:inclinedGimbalPitch'], -45),
        obliqueSpeedMs: num(
          primaryFolder['wpml:inclinedFlightSpeed'],
          globalSpeedMs,
        ),
        shootMode:
          primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
        ...(discreteHover ? { hoverAtWaypoints: true } : {}),
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Area template lacked polygon coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'mappingStrip') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const polyline = parseKmlCoordinatesList(lineNode?.coordinates, false);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (polyline.length >= 2) {
      const discreteHover =
        waylineWaypoints.length > 0 &&
        importedTriggers.length === 0 &&
        waylineWaypoints.some((w) =>
          w.actions.some((a) => a.type === 'takePhoto'),
        );
      mission.stripParams = {
        polyline,
        leftExtendM: num(primaryFolder['wpml:leftExtend'], 50),
        rightExtendM: num(primaryFolder['wpml:rightExtend'], 50),
        altitudeM: surveyAltitudeM,
        frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 80),
        sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
        cuttingDistanceM: num(primaryFolder['wpml:cuttingDistance'], 0),
        includeCenterLine: primaryFolder['wpml:includeCenterEnable'] === 1,
        gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -90,
        shootMode:
          primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
        ...(discreteHover ? { hoverAtWaypoints: true } : {}),
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Strip template lacked polyline coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'facade') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const baseline = lineNode?.coordinates
      ? parseKmlCoordinatesList(lineNode.coordinates, false)
      : parseKmlCoordinatesList(ring?.coordinates, true);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (baseline.length >= 2) {
      mission.facadeParams = inferFacadeParamsFromWaypoints(
        baseline,
        primaryFolder,
        overlap,
        waylineWaypoints,
        importedTriggers,
      );
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Facade template lacked baseline; imported as waypoint mission.',
      );
    }
  } else if (
    missionType === 'mappingPrism' ||
    missionType === 'mappingCylinder'
  ) {
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const footprint = parseKmlCoordinatesList(ring?.coordinates, true);
    const ptNode = firstPm?.Point as Record<string, unknown> | undefined;
    const ptCoords = parseKmlCoordinatesList(ptNode?.coordinates, false);
    const center = ptCoords[0] ?? footprint[0] ?? takeoffPoint;
    const bottomHeightM = num(primaryFolder['wpml:bottomHeight'], 15);
    const topHeightM = num(primaryFolder['wpml:topHeight'], 60);
    const finiteAlts = waylineWaypoints
      .filter((w) => Number.isFinite(w.alt))
      .map((w) => w.alt);
    const maxWpAlt =
      finiteAlts.length > 0 ? Math.max(...finiteAlts) : topHeightM;
    const includeTopCap = finiteAlts.length > 0 && maxWpAlt > topHeightM + 1;
    const topCapAltitudeOffsetM = includeTopCap
      ? Number((maxWpAlt - topHeightM).toFixed(2))
      : 15;
    const ringAlts = Array.from(
      new Set(
        finiteAlts
          .filter((a) => a <= topHeightM + 0.5)
          .map((a) => Number(a.toFixed(2))),
      ),
    ).sort((a, b) => a - b);
    const inferredLayerIntervalM =
      ringAlts.length >= 2 && topHeightM > bottomHeightM
        ? Number(
            ((topHeightM - bottomHeightM) / (ringAlts.length - 1)).toFixed(3),
          )
        : undefined;
    mission.solidParams = {
      shape: missionType === 'mappingCylinder' ? 'cylinder' : 'prism',
      center: { lng: center.lng, lat: center.lat },
      radiusM: num(primaryFolder['wpml:radius'], 25),
      footprint: footprint.length >= 3 ? footprint : undefined,
      standoffDistanceM: num(primaryFolder['wpml:standoffDistance'], 15),
      bottomHeightM,
      topHeightM,
      ...(inferredLayerIntervalM ? { layerIntervalM: inferredLayerIntervalM } : {}),
      frontOverlapPct: 75,
      sideOverlapPct: 70,
      clockwise: true,
      gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -15,
      includeTopCap,
      topCapAltitudeOffsetM,
    };
  } else if (missionType === 'targetDetection') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const route = parseKmlCoordinatesList(lineNode?.coordinates, false);
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates, true);
    const rawTypes = String(
      primaryFolder['wpml:targetDetectionTypes'] ?? 'person,vehicle',
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    mission.patrolParams = {
      mode: polygon.length >= 3 ? 'area' : 'route',
      route,
      polygon,
      altitudeM: surveyAltitudeM,
      speedMs: waylineWaypoints[0]?.speedMs ?? globalSpeedMs,
      gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -45,
      targetTypes: rawTypes as NonNullable<Mission['patrolParams']>['targetTypes'],
      scanHoverSec: 2,
      captureOnDetect: true,
      recordVideo: true,
    };
  }

  if (missionType === 'waypoint' && importedTriggers.length > 0) {
    mission.actionTriggers = importedTriggers;
  }

  const compiled = planMission(mission);

  // Preserve parsed continuous triggers from external DJI waylines.wpml when planner didn't generate them
  if (
    (!compiled.actionTriggers || compiled.actionTriggers.length === 0) &&
    importedTriggers.length > 0 &&
    compiled.waypoints.length > 0
  ) {
    compiled.actionTriggers = importedTriggers;
    compiled.stats = computeFlightStats(
      mission,
      compiled.waypoints,
      compiled.drone,
      undefined,
      importedTriggers,
    );
  }

  return {
    mission,
    templateKml,
    waylinesWpml,
    compiled,
    warnings,
  };
}
