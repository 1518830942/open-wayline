import { findDroneByWpmlEnum, getDroneProfile } from '../drones.js';
import {
  createEnuFrame,
  getEgm96UndulationM,
  isValidWgs84Coord,
  radToDeg,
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
import {
  hasIllegalXml10Chars,
  hasIllegalXml10Utf8Bytes,
  parseWpmlBytes,
  parseWpmlXml,
  utf8Decoder,
  utf8Encoder,
  validateWpmlBytesWellFormed,
  type ParsedWpmlActionGroup,
  type ParsedWpmlFolder,
  type ParsedWpmlRoot,
} from './fastXml.js';
import { fastSafeUnzipKmz } from './fastZip.js';

/** Hard security limits against ZIP bombs and malformed archives (C-01) */
export const MAX_KMZ_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_KMZ_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_KMZ_ENTRIES = 256;
export const MAX_KMZ_COMPRESSION_RATIO = 200;

function num(val: string | number | undefined, fallback: number): number {
  if (val === undefined) return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (val.length === 0) return fallback;
  const n = +val;
  return Number.isFinite(n) ? n : fallback;
}

function safeIsoFromUnixMs(raw: string | undefined, fallbackIso: string): string {
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < -8.64e15 || ms > 8.64e15) {
    return fallbackIso;
  }
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : fallbackIso;
}

function parseLatLngAltTriplet(raw: string | undefined): GeoPoint3D | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const c1 = raw.indexOf(',');
  if (c1 === -1) return undefined;
  const c2 = raw.indexOf(',', c1 + 1);
  const sLat = raw.slice(0, c1).trim();
  const sLng = (c2 === -1 ? raw.slice(c1 + 1) : raw.slice(c1 + 1, c2)).trim();
  if (!sLat || !sLng) return undefined;
  const lat = +sLat;
  const lng = +sLng;
  if (!isValidWgs84Coord(lng, lat)) return undefined;
  let alt = 0;
  if (c2 !== -1) {
    const c3 = raw.indexOf(',', c2 + 1);
    const sAlt = (c3 === -1 ? raw.slice(c2 + 1) : raw.slice(c2 + 1, c3)).trim();
    if (sAlt) {
      const parsedAlt = +sAlt;
      if (Number.isFinite(parsedAlt)) alt = parsedAlt;
    }
  }
  return { lat, lng, alt };
}

let scratchCoordLng = 0;
let scratchCoordLat = 0;

function parseFirstKmlCoordScratch(raw: string | undefined): boolean {
  if (!raw) return false;
  const rawLen = raw.length;
  let start = 0;
  while (start < rawLen && raw.charCodeAt(start) <= 32) start++;
  if (start >= rawLen) return false;
  let tokenEnd = rawLen;
  for (let i = start; i < rawLen; i++) {
    if (raw.charCodeAt(i) <= 32) {
      tokenEnd = i;
      break;
    }
  }
  const c1 = raw.indexOf(',', start);
  if (c1 === -1 || c1 >= tokenEnd) return false;
  const c2 = raw.indexOf(',', c1 + 1);
  const latEnd = c2 !== -1 && c2 < tokenEnd ? c2 : tokenEnd;
  if (c1 === start || latEnd === c1 + 1) return false;
  const lng = +raw.slice(start, c1);
  const lat = +raw.slice(c1 + 1, latEnd);
  if (!isValidWgs84Coord(lng, lat)) return false;
  scratchCoordLng = lng;
  scratchCoordLat = lat;
  return true;
}

/**
 * Parses a KML `<coordinates>` list (`lng,lat[,alt]`).
 * Only strips duplicate closing vertices when `isClosedRing` is true (Polygon LinearRing),
 * preserving closed LineString routes (C-08).
 */
function parseKmlCoordinatesList(
  raw: string | undefined,
  isClosedRing = false,
): GeoPoint2D[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const pts: GeoPoint2D[] = [];
  for (const token of tokens) {
    const c1 = token.indexOf(',');
    if (c1 === -1) continue;
    const c2 = token.indexOf(',', c1 + 1);
    const lng = +token.slice(0, c1).trim();
    const lat = +(c2 === -1 ? token.slice(c1 + 1) : token.slice(c1 + 1, c2)).trim();
    if (isValidWgs84Coord(lng, lat)) {
      pts.push({ lng, lat });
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
  grp: ParsedWpmlActionGroup,
  offset: number,
): WaypointAction[] {
  const actions: WaypointAction[] = [];
  const rawActions = grp.actions;
  for (let i = 0; i < rawActions.length; i++) {
    const act = rawActions[i];
    const func = (act.func ?? '') as WaypointActionType;
    if (!func) continue;

    const parsed: WaypointAction = {
      id: act.actionUUID ?? `parsed_act_${offset + actions.length}`,
      type: func,
    };

    const pitchEnabled =
      act.gimbalPitchRotateEnable === undefined ||
      num(act.gimbalPitchRotateEnable, 1) !== 0;
    const yawEnabled =
      act.gimbalYawRotateEnable === undefined ||
      num(act.gimbalYawRotateEnable, 1) !== 0;
    const rollEnabled =
      act.gimbalRollRotateEnable === undefined ||
      num(act.gimbalRollRotateEnable, 1) !== 0;

    if (act.gimbalPitchRotateAngle !== undefined && pitchEnabled) {
      parsed.gimbalPitchDeg = num(act.gimbalPitchRotateAngle, 0);
    }
    if (act.gimbalYawRotateAngle !== undefined && yawEnabled) {
      parsed.gimbalYawDeg = num(act.gimbalYawRotateAngle, 0);
    }
    if (act.gimbalRollRotateAngle !== undefined && rollEnabled) {
      parsed.gimbalRollDeg = num(act.gimbalRollRotateAngle, 0);
    }
    if (act.aircraftHeading !== undefined) {
      parsed.aircraftHeadingDeg = num(act.aircraftHeading, 0);
    }
    if (act.focalLength !== undefined) {
      parsed.focalLengthMm = num(act.focalLength, 0);
    }
    if (act.isUseFocalFactor !== undefined) {
      parsed.useFocalFactor = num(act.isUseFocalFactor, 0) === 1;
      if (parsed.useFocalFactor && parsed.focalLengthMm !== undefined) {
        parsed.zoomRatio = parsed.focalLengthMm;
      }
    }
    if (act.hoverTime !== undefined) {
      parsed.hoverTimeSec = num(act.hoverTime, 2);
    }
    if (act.fileSuffix !== undefined) {
      parsed.fileSuffix = act.fileSuffix;
    }
    if (act.directoryName !== undefined) {
      parsed.directoryName = act.directoryName;
    }
    if (act.payloadLensIndex !== undefined) {
      parsed.payloadLensIndex = act.payloadLensIndex;
    }
    if (act.panoShotSubMode !== undefined) {
      parsed.panoMode = act.panoShotSubMode as WaypointAction['panoMode'];
    }
    if (act.orientedPhotoMode !== undefined) {
      parsed.orientedPhotoMode =
        act.orientedPhotoMode as WaypointAction['orientedPhotoMode'];
    }

    actions.push(parsed);
  }
  return actions;
}

function parseActionGroups(
  rawGroups: ParsedWpmlActionGroup[],
  folderStartIdx: number,
  passIndex: number,
): { actions: WaypointAction[]; triggers: SegmentActionTrigger[] } {
  if (rawGroups.length === 0) {
    return { actions: [], triggers: [] };
  }
  const actions: WaypointAction[] = [];
  const triggers: SegmentActionTrigger[] = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const grp = rawGroups[i];
    const triggerType = grp.actionTriggerType ?? '';
    const parsed = parseSingleActionGroup(grp, actions.length);

    if (
      (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') &&
      parsed.length > 0
    ) {
      triggers.push({
        startIndex:
          folderStartIdx +
          Math.max(0, Math.floor(num(grp.actionGroupStartIndex, 0))),
        endIndex:
          folderStartIdx +
          Math.max(0, Math.floor(num(grp.actionGroupEndIndex, 0))),
        triggerType,
        triggerParam: Math.max(0.1, num(grp.actionTriggerParam, 10)),
        action: parsed[0],
        passIndex,
      });
    } else {
      for (let a = 0; a < parsed.length; a++) {
        actions.push(parsed[a]);
      }
    }
  }
  return { actions, triggers };
}

function parseWaypointsFromFolders(
  folders: ParsedWpmlFolder[],
  defaultSpeed: number,
  defaultTurnMode: WaypointTurnMode,
): { waypoints: Waypoint[]; actionTriggers: SegmentActionTrigger[] } {
  const waypoints: Waypoint[] = [];
  const actionTriggers: SegmentActionTrigger[] = [];

  for (let fIdx = 0; fIdx < folders.length; fIdx++) {
    const folder = folders[fIdx];
    const folderTurnMode =
      (folder.globalWaypointTurnMode as WaypointTurnMode | undefined) ??
      defaultTurnMode;
    const placemarks = folder.placemarks;
    const folderStartIdx = waypoints.length;

    for (let pIdx = 0; pIdx < placemarks.length; pIdx++) {
      const pm = placemarks[pIdx];
      if (!parseFirstKmlCoordScratch(pm.pointCoordinates)) continue;
      const ptLng = scratchCoordLng;
      const ptLat = scratchCoordLat;

      const alt =
        pm.height !== undefined
          ? num(pm.height, 50)
          : num(pm.executeHeight, 50);

      const gimbalPitch =
        pm.gimbalPitchAngleDirect !== undefined
          ? num(pm.gimbalPitchAngleDirect, -45)
          : pm.gimbalPitchAngle !== undefined
            ? num(pm.gimbalPitchAngle, -45)
            : undefined;

      const gimbalYaw =
        pm.gimbalYawAngle !== undefined
          ? num(pm.gimbalYawAngle, 0)
          : undefined;

      const poiPoint = parseLatLngAltTriplet(pm.poiPoint);
      const rawHeadingMode = pm.headingMode || 'followWayline';
      const headingMode: WaypointHeadingMode =
        rawHeadingMode === 'towardsPOI'
          ? 'towardPOI'
          : (rawHeadingMode as WaypointHeadingMode);

      const pmGroups = parseActionGroups(pm.actionGroups, folderStartIdx, fIdx);
      for (let t = 0; t < pmGroups.triggers.length; t++) {
        actionTriggers.push(pmGroups.triggers[t]);
      }

      const idx = waypoints.length;
      waypoints.push({
        id: `wp_imported_${idx}`,
        index: idx,
        lng: ptLng,
        lat: ptLat,
        alt,
        ellipsoidAlt:
          pm.ellipsoidHeight !== undefined
            ? num(pm.ellipsoidHeight, alt)
            : undefined,
        speedMs: num(pm.waypointSpeed, defaultSpeed),
        useGlobalSpeed:
          pm.useGlobalSpeed !== undefined && num(pm.useGlobalSpeed, 0) === 1,
        headingDeg:
          pm.headingAngle !== undefined
            ? num(pm.headingAngle, 0)
            : undefined,
        headingMode,
        poiPoint,
        turnMode:
          (pm.turnMode as WaypointTurnMode | undefined) ?? folderTurnMode,
        turnDampingDistM:
          pm.turnDampingDist !== undefined
            ? num(pm.turnDampingDist, 0)
            : undefined,
        useStraightLine:
          pm.useStraightLine === undefined || num(pm.useStraightLine, 1) !== 0,
        gimbalPitchDeg: gimbalPitch,
        gimbalYawDeg: gimbalYaw,
        actions: pmGroups.actions,
        passIndex: fIdx,
      });
    }

    // Also attach Folder-level `<wpml:actionGroup>` definitions (both discrete and continuous triggers)
    const folderCount = waypoints.length - folderStartIdx;
    if (folderCount > 0 && folder.folderActionGroups.length > 0) {
      for (const grp of folder.folderActionGroups) {
        const triggerType = grp.actionTriggerType ?? '';
        const parsedActs = parseSingleActionGroup(grp, 0);
        if (
          (triggerType === 'multipleDistance' ||
            triggerType === 'multipleTiming') &&
          parsedActs.length > 0
        ) {
          actionTriggers.push({
            startIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(
                  folderCount - 1,
                  Math.floor(num(grp.actionGroupStartIndex, 0)),
                ),
              ),
            endIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(
                  folderCount - 1,
                  Math.floor(num(grp.actionGroupEndIndex, 0)),
                ),
              ),
            triggerType,
            triggerParam: Math.max(0.1, num(grp.actionTriggerParam, 10)),
            action: parsedActs[0],
            passIndex: fIdx,
          });
          continue;
        }
        const startLocal = Math.max(
          0,
          Math.min(
            folderCount - 1,
            Math.floor(num(grp.actionGroupStartIndex, 0)),
          ),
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
  return fastSafeUnzipKmz(bytes, validateSafeArchiveEntryPath, {
    maxCompressedBytes: MAX_KMZ_COMPRESSED_BYTES,
    maxUncompressedBytes: MAX_KMZ_UNCOMPRESSED_BYTES,
    maxEntries: MAX_KMZ_ENTRIES,
    maxCompressionRatio: MAX_KMZ_COMPRESSION_RATIO,
  });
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

function sanitizeUtf8BytesForXml10(
  rawBytes: Uint8Array,
  decodedXml: string,
): Uint8Array {
  if (!hasIllegalXml10Utf8Bytes(rawBytes)) {
    return rawBytes;
  }
  return utf8Encoder.encode(stripIllegalXml10Chars(decodedXml));
}

function parseValidatedWpmlBytes(
  rawBytes: Uint8Array,
  decodedXml: string,
  label: string,
  skipPlacemarks = false,
): ParsedWpmlRoot {
  const cleanBytes = sanitizeUtf8BytesForXml10(rawBytes, decodedXml);
  const parsed = parseWpmlBytes(
    cleanBytes,
    skipPlacemarks ? { skipPlacemarks: true } : undefined,
  );
  if (!parsed.ok) {
    throw new Error(`Malformed XML in ${label}: ${parsed.error}`);
  }
  if (!parsed.doc && decodedXml) {
    const fallback = parseWpmlXml(
      stripIllegalXml10Chars(decodedXml),
      skipPlacemarks ? { skipPlacemarks: true } : undefined,
    );
    if (!fallback.ok) {
      throw new Error(`Malformed XML in ${label}: ${fallback.error}`);
    }
    return fallback.doc;
  }
  return parsed.doc;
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

const HAS_OWN = Object.prototype.hasOwnProperty;
const SUSPECT_PROTO_KEY_RE = /__proto__|constructor|prototype|\\u/i;

function sanitizeJsonTreeInPlace(
  value: unknown,
  needStripChars: boolean,
  checkProtoKeys: boolean,
  depth = 0,
): unknown {
  if (depth > 32) {
    throw new Error('ExtendedData JSON exceeds maximum nesting depth.');
  }
  if (typeof value === 'string') {
    return needStripChars ? stripIllegalXml10Chars(value) : value;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const el = value[i];
      if (typeof el === 'string') {
        if (needStripChars) value[i] = stripIllegalXml10Chars(el);
      } else if (el !== null && typeof el === 'object') {
        sanitizeJsonTreeInPlace(el, needStripChars, checkProtoKeys, depth + 1);
      }
    }
    return value;
  }
  const obj = value as Record<string, unknown>;
  if (
    checkProtoKeys &&
    (HAS_OWN.call(obj, '__proto__') ||
      HAS_OWN.call(obj, 'constructor') ||
      HAS_OWN.call(obj, 'prototype'))
  ) {
    const badKey = HAS_OWN.call(obj, '__proto__')
      ? '__proto__'
      : HAS_OWN.call(obj, 'constructor')
        ? 'constructor'
        : 'prototype';
    throw new Error(`Forbidden prototype key "${badKey}" in ExtendedData JSON.`);
  }
  for (const k in obj) {
    const v = obj[k];
    if (typeof v === 'string') {
      if (needStripChars) obj[k] = stripIllegalXml10Chars(v);
    } else if (v !== null && typeof v === 'object') {
      sanitizeJsonTreeInPlace(v, needStripChars, checkProtoKeys, depth + 1);
    }
  }
  return obj;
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
  const needStripChars = hasIllegalXml10Chars(rawJson);
  const checkProtoKeys = SUSPECT_PROTO_KEY_RE.test(rawJson);
  const parsed = sanitizeJsonTreeInPlace(
    JSON.parse(rawJson),
    needStripChars,
    checkProtoKeys,
  );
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

const EMPTY_PARSED_FOLDER: ParsedWpmlFolder = {
  hasExtendedData: false,
  placemarks: [],
  folderActionGroups: [],
};

/**
 * Parses a WPML 1.0.6 `.kmz` archive back into a canonical OpenWayline `Mission`.
 * Restores OpenWayline missions losslessly via KML `<ExtendedData>`, and cleanly
 * parses external third-party WPML 1.0.6 `.kmz` files that lack `<ExtendedData>`.
 */
function inferFacadeParamsFromWaypoints(
  baseline: GeoPoint2D[],
  primaryFolder: ParsedWpmlFolder,
  waylineWaypoints: Waypoint[],
  importedTriggers: SegmentActionTrigger[],
): FacadeParams {
  const hasStandoffTag = primaryFolder.standoffDistance !== undefined;
  const hasBottomTag = primaryFolder.bottomHeight !== undefined;
  const hasTopTag = primaryFolder.topHeight !== undefined;
  const hasIncTag = primaryFolder.inclinationAngle !== undefined;

  let standoffDistanceM = num(primaryFolder.standoffDistance, 15);
  let side: 'left' | 'right' = 'right';
  let bottomHeightM = num(primaryFolder.bottomHeight, 10);
  let topHeightM = num(primaryFolder.topHeight, 50);
  let inclinationDeg = num(primaryFolder.inclinationAngle, 0);
  let scanPattern: 'horizontal' | 'vertical' = 'horizontal';
  let gimbalPitchDeg = 0;
  let extendEndsM: number | undefined;
  let hoverAtWaypoints: boolean | undefined;

  if (waylineWaypoints.length > 0 && baseline.length >= 2) {
    let minAlt = Infinity;
    let maxAlt = -Infinity;
    for (let i = 0; i < waylineWaypoints.length; i++) {
      const a = waylineWaypoints[i].alt;
      if (Number.isFinite(a)) {
        if (a < minAlt) minAlt = a;
        if (a > maxAlt) maxAlt = a;
      }
    }
    if (Number.isFinite(minAlt) && Number.isFinite(maxAlt)) {
      if (!hasBottomTag) {
        bottomHeightM = Number(minAlt.toFixed(2));
      }
      if (!hasTopTag) {
        topHeightM = Number(Math.max(bottomHeightM + 2, maxAlt).toFixed(2));
      }
    }

    const origin: GeoPoint3D = {
      lng: baseline[0].lng,
      lat: baseline[0].lat,
      alt: 0,
    };
    const frame = createEnuFrame(origin);
    const enuBase = baseline.map((p) => frame.toEnuXY(p.lng, p.lat));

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
        e: frame.toEnuXY(w.lng, w.lat),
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

      let minU = Infinity;
      for (let i = 0; i < projected.length; i++) {
        if (projected[i].u < minU) minU = projected[i].u;
      }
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
    frontOverlapPct: num(primaryFolder.orthoCameraOverlapH, 75),
    sideOverlapPct: num(primaryFolder.orthoCameraOverlapW, 70),
    scanPattern,
    gimbalPitchDeg,
    ...(extendEndsM !== undefined ? { extendEndsM } : {}),
    ...(hoverAtWaypoints ? { hoverAtWaypoints } : {}),
  };
}

/**
 * Reconciles the authoritative survey flight altitude across `waylines.wpml` and `template.kml` (D1).
 */
function resolveAuthoritativeSurveyAltitudeM(
  waylineWaypoints: Waypoint[],
  primaryFolder: ParsedWpmlFolder,
  fallbackGlobalAltM: number,
): number {
  const templateShootAltM = num(
    primaryFolder.globalShootHeight ?? primaryFolder.globalHeight,
    fallbackGlobalAltM,
  );
  if (waylineWaypoints.length === 0) {
    return templateShootAltM;
  }

  const firstPass = waylineWaypoints[0]?.passIndex ?? 0;
  const candidates: number[] = [];
  for (let i = 0; i < waylineWaypoints.length; i++) {
    const w = waylineWaypoints[i];
    if (
      (w.passIndex ?? 0) === firstPass &&
      Number.isFinite(w.alt) &&
      w.alt >= 5
    ) {
      candidates.push(w.alt);
    }
  }

  if (candidates.length === 0) {
    for (let i = 0; i < waylineWaypoints.length; i++) {
      const w = waylineWaypoints[i];
      if (Number.isFinite(w.alt) && w.alt >= 5) {
        candidates.push(w.alt);
      }
    }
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

  const templateKml = templateEntry
    ? utf8Decoder.decode(templateEntry.bytes)
    : '';
  const waylinesWpml = waylinesEntry
    ? utf8Decoder.decode(waylinesEntry.bytes)
    : '';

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

  // 1. Zero-DOM fast path for lossless OpenWayline <ExtendedData> missions:
  // Validates full W3C XML 1.0 well-formedness & <kml><Document> directly on UTF-8
  // Uint8Array bytes without allocating thousands of Placemark/ActionGroup objects.
  if (templateEntry && templateKml.includes('openwayline:mission')) {
    const cleanTplBytes = sanitizeUtf8BytesForXml10(
      templateEntry.bytes,
      templateKml,
    );
    const tplCheck = validateWpmlBytesWellFormed(cleanTplBytes, true);
    if (!tplCheck.ok) {
      throw new Error(`Malformed XML in wpmz/template.kml: ${tplCheck.error}`);
    }
    let wlHasDoc = false;
    if (waylinesEntry) {
      const cleanWlBytes = sanitizeUtf8BytesForXml10(
        waylinesEntry.bytes,
        waylinesWpml,
      );
      const wlCheck = validateWpmlBytesWellFormed(cleanWlBytes, false);
      if (!wlCheck.ok) {
        throw new Error(
          `Malformed XML in wpmz/waylines.wpml: ${wlCheck.error}`,
        );
      }
      wlHasDoc = wlCheck.hasKmlDocument;
    }
    if (!tplCheck.hasKmlDocument && !wlHasDoc) {
      throw new Error(
        'Invalid WPML XML: missing <kml><Document> root structure.',
      );
    }
    if (tplCheck.hasKmlDocument && tplCheck.extendedMissionJson !== undefined) {
      try {
        const restored = parseAndValidateExtendedMission(
          tplCheck.extendedMissionJson,
        );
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

  const parsedTemplate = templateEntry
    ? parseValidatedWpmlBytes(
        templateEntry.bytes,
        templateKml,
        'wpmz/template.kml',
      )
    : null;

  // Determine whether template.kml already carries complete waypoint Placemarks + actions,
  // allowing waylines.wpml to skip duplicate Placemark/ActionGroup object allocation while
  // still validating 100% of W3C XML 1.0 well-formedness, missionConfig, and Folder headers.
  let canSkipWaylinesPlacemarks = false;
  if (
    parsedTemplate &&
    parsedTemplate.rootTag === 'kml' &&
    parsedTemplate.hasDocument &&
    parsedTemplate.folders.length > 0 &&
    waylinesEntry
  ) {
    const pf = parsedTemplate.folders[0];
    if (
      (pf.templateType ?? 'waypoint') === 'waypoint' &&
      num(pf.facadeWaylineEnable, 0) !== 1 &&
      pf.coordHeightMode !== 'aboveGroundLevel' &&
      pf.placemarks.length >= 2 &&
      !waylinesWpml.includes('waypointGimbalYawAngle') &&
      !waylinesWpml.includes('waypointPoiPoint') &&
      !waylinesWpml.includes('multipleDistance') &&
      !waylinesWpml.includes('multipleTiming')
    ) {
      const wlHasActionGroup = waylinesWpml.includes('<wpml:actionGroup>');
      let tplComplete = true;
      for (let f = 0; f < parsedTemplate.folders.length && tplComplete; f++) {
        const pms = parsedTemplate.folders[f].placemarks;
        if (pms.length === 0) {
          tplComplete = false;
          break;
        }
        for (let i = 0; i < pms.length; i++) {
          const pm = pms[i];
          if (
            pm.pointCoordinates === undefined ||
            pm.headingAngle === undefined ||
            (pm.gimbalPitchAngleDirect === undefined &&
              pm.gimbalPitchAngle === undefined) ||
            (wlHasActionGroup && pm.actionGroups.length === 0)
          ) {
            tplComplete = false;
            break;
          }
        }
      }
      canSkipWaylinesPlacemarks = tplComplete;
    }
  }

  const parsedWaylines = waylinesEntry
    ? parseValidatedWpmlBytes(
        waylinesEntry.bytes,
        waylinesWpml,
        'wpmz/waylines.wpml',
        canSkipWaylinesPlacemarks,
      )
    : null;

  const tplHasDoc = Boolean(
    parsedTemplate &&
      parsedTemplate.rootTag === 'kml' &&
      parsedTemplate.hasDocument,
  );
  const wlHasDoc = Boolean(
    parsedWaylines &&
      parsedWaylines.rootTag === 'kml' &&
      parsedWaylines.hasDocument,
  );

  if (!tplHasDoc && !wlHasDoc) {
    throw new Error(
      'Invalid WPML XML: missing <kml><Document> root structure.',
    );
  }

  const tplDoc = tplHasDoc ? parsedTemplate : null;
  const wlDoc = wlHasDoc ? parsedWaylines : null;

  // Handle entity-encoded ExtendedData attribute names if not matched by .includes()
  if (
    tplDoc?.extendedMissionJson !== undefined &&
    !warnings.some((w) => w.includes('openwayline:mission'))
  ) {
    try {
      const restored = parseAndValidateExtendedMission(
        tplDoc.extendedMissionJson,
      );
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

  // 2. Clean external WPML 1.0.6 XML reconstruction (no ExtendedData required)
  const doc = tplDoc ?? wlDoc!;
  const missionCfg =
    tplDoc && Object.keys(tplDoc.missionConfig).length > 0
      ? tplDoc.missionConfig
      : (wlDoc?.missionConfig ?? doc.missionConfig);

  const drone =
    missionCfg.droneEnumValue !== undefined
      ? findDroneByWpmlEnum(
          num(missionCfg.droneEnumValue, 0),
          num(missionCfg.droneSubEnumValue, 0),
          missionCfg.payloadEnumValue !== undefined
            ? num(missionCfg.payloadEnumValue, 0)
            : undefined,
        )
      : getDroneProfile('generic');

  const tplFolders = tplDoc?.folders ?? [];
  const wlFolders = wlDoc?.folders ?? [];
  const primaryFolder = tplFolders[0] ?? wlFolders[0] ?? EMPTY_PARSED_FOLDER;
  const primaryWlFolder = wlFolders[0] ?? EMPTY_PARSED_FOLDER;

  let rawTemplateType = primaryFolder.templateType ?? 'waypoint';
  // External DJI facade missions may use templateType=mapping2d + facadeWaylineEnable=1 (C-08)
  if (
    rawTemplateType === 'mapping2d' &&
    num(primaryFolder.facadeWaylineEnable, 0) === 1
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

  const tplHeightModeRaw = primaryFolder.coordHeightMode ?? '';
  const execHeightModeRaw =
    primaryWlFolder.executeHeightMode ?? primaryFolder.executeHeightMode ?? '';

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
    primaryFolder.autoFlightSpeed,
    drone.flight.defaultSpeedMs,
  );
  const globalAltitudeM = num(
    primaryFolder.globalHeight ?? primaryFolder.globalShootHeight,
    60,
  );
  const globalTurnMode: WaypointTurnMode =
    (primaryFolder.globalWaypointTurnMode as WaypointTurnMode | undefined) ??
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
    waylineWaypoints =
      wlWaypoints.length === 0
        ? tplWaypoints
        : tplWaypoints.map((tw, i) => {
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
        waylineWaypoints = waylineWaypoints.map((wp) => ({
          ...wp,
          ellipsoidAlt: wp.alt,
          alt: Number((wp.alt - getEgm96UndulationM(wp.lat, wp.lng)).toFixed(3)),
        }));
      } else if (
        tplHeightMode === 'relativeToStartPoint' &&
        execHeightMode === 'WGS84'
      ) {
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
  const parsedTakeoff = parseLatLngAltTriplet(missionCfg.takeOffRefPoint);
  if (parsedTakeoff) {
    takeoffPoint = parsedTakeoff;
  }

  const config: MissionGlobalConfig = {
    takeoffPoint,
    heightMode,
    globalAltitudeM,
    globalSpeedMs,
    takeoffSecurityHeightM: num(missionCfg.takeOffSecurityHeight, 20),
    transitionalSpeedMs: num(missionCfg.globalTransitionalSpeed, 10),
    flyToWaylineMode:
      (missionCfg.flyToWaylineMode as FlyToWaylineMode | undefined) ?? 'safely',
    finishAction:
      (missionCfg.finishAction as FinishAction | undefined) ?? 'goHome',
    exitOnRcLost:
      (missionCfg.exitOnRCLost as RcLostAction | undefined) ??
      'executeLostAction',
    executeRcLostAction:
      (missionCfg.executeRCLostAction as ExitOnRcLostAction | undefined) ??
      'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode,
    gimbalPitchMode:
      (primaryFolder.gimbalPitchMode as GimbalPitchMode | undefined) ??
      'usePointSetting',
    autoRthAltitudeM: num(missionCfg.globalRTHHeight, 100),
  };

  const nowIso = new Date().toISOString();
  const createIso =
    doc.createTime !== undefined
      ? safeIsoFromUnixMs(doc.createTime, nowIso)
      : nowIso;
  const updateIso =
    doc.updateTime !== undefined
      ? safeIsoFromUnixMs(doc.updateTime, createIso)
      : createIso;

  const docName =
    typeof doc.name === 'string' && doc.name.trim().length > 0
      ? doc.name.trim()
      : undefined;

  const mission: Mission = {
    id: `imported_${Date.now()}`,
    name:
      docName ??
      (doc.author ? `Imported WPML (${missionType})` : 'Imported Mission'),
    type: missionType,
    droneId: drone.id,
    createdAt: createIso,
    updatedAt: updateIso,
    author: doc.author ? doc.author : 'Imported',
    config,
    waypoints: waylineWaypoints,
  };

  // Extract polygon/polyline template parameters when importing external template.kml
  const surveyAltitudeM = resolveAuthoritativeSurveyAltitudeM(
    waylineWaypoints,
    primaryFolder,
    globalAltitudeM,
  );
  const firstPm = primaryFolder.placemarks[0];

  if (missionType === 'mapping2d' || missionType === 'mapping3d') {
    const polygon = parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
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
        frontOverlapPct: num(primaryFolder.orthoCameraOverlapH, 80),
        sideOverlapPct: num(primaryFolder.orthoCameraOverlapW, 70),
        flightAngleDeg: num(primaryFolder.direction, 0),
        marginM: num(primaryFolder.margin, 0),
        gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -90,
        elevationOptimize: num(primaryFolder.elevationOptimizeEnable, 0) === 1,
        obliqueMode: missionType === 'mapping3d',
        obliqueGimbalPitchDeg: num(primaryFolder.inclinedGimbalPitch, -45),
        obliqueSpeedMs: num(primaryFolder.inclinedFlightSpeed, globalSpeedMs),
        shootMode:
          primaryFolder.shootType === 'distance' ? 'distance' : 'time',
        ...(discreteHover ? { hoverAtWaypoints: true } : {}),
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Area template lacked polygon coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'mappingStrip') {
    const polyline = parseKmlCoordinatesList(
      firstPm?.lineStringCoordinates,
      false,
    );
    if (polyline.length >= 2) {
      const discreteHover =
        waylineWaypoints.length > 0 &&
        importedTriggers.length === 0 &&
        waylineWaypoints.some((w) =>
          w.actions.some((a) => a.type === 'takePhoto'),
        );
      mission.stripParams = {
        polyline,
        leftExtendM: num(primaryFolder.leftExtend, 50),
        rightExtendM: num(primaryFolder.rightExtend, 50),
        altitudeM: surveyAltitudeM,
        frontOverlapPct: num(primaryFolder.orthoCameraOverlapH, 80),
        sideOverlapPct: num(primaryFolder.orthoCameraOverlapW, 70),
        cuttingDistanceM: num(primaryFolder.cuttingDistance, 0),
        includeCenterLine: num(primaryFolder.includeCenterEnable, 0) === 1,
        gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -90,
        shootMode:
          primaryFolder.shootType === 'distance' ? 'distance' : 'time',
        ...(discreteHover ? { hoverAtWaypoints: true } : {}),
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Strip template lacked polyline coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'facade') {
    const baseline = firstPm?.lineStringCoordinates
      ? parseKmlCoordinatesList(firstPm.lineStringCoordinates, false)
      : parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    if (baseline.length >= 2) {
      mission.facadeParams = inferFacadeParamsFromWaypoints(
        baseline,
        primaryFolder,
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
    const footprint = parseKmlCoordinatesList(
      firstPm?.polygonCoordinates,
      true,
    );
    const ptCoords = parseKmlCoordinatesList(firstPm?.pointCoordinates, false);
    const center = ptCoords[0] ?? footprint[0] ?? takeoffPoint;
    const bottomHeightM = num(primaryFolder.bottomHeight, 15);
    const topHeightM = num(primaryFolder.topHeight, 60);
    let maxWpAlt = topHeightM;
    let hasFiniteAlts = false;
    const ringAltSet = new Set<number>();
    for (let i = 0; i < waylineWaypoints.length; i++) {
      const a = waylineWaypoints[i].alt;
      if (Number.isFinite(a)) {
        if (!hasFiniteAlts || a > maxWpAlt) {
          maxWpAlt = a;
        }
        hasFiniteAlts = true;
        if (a <= topHeightM + 0.5) {
          ringAltSet.add(Number(a.toFixed(2)));
        }
      }
    }
    const includeTopCap = hasFiniteAlts && maxWpAlt > topHeightM + 1;
    const topCapAltitudeOffsetM = includeTopCap
      ? Number((maxWpAlt - topHeightM).toFixed(2))
      : 15;
    const ringAlts = Array.from(ringAltSet).sort((a, b) => a - b);
    const inferredLayerIntervalM =
      ringAlts.length >= 2 && topHeightM > bottomHeightM
        ? Number(
            ((topHeightM - bottomHeightM) / (ringAlts.length - 1)).toFixed(3),
          )
        : undefined;
    mission.solidParams = {
      shape: missionType === 'mappingCylinder' ? 'cylinder' : 'prism',
      center: { lng: center.lng, lat: center.lat },
      radiusM: num(primaryFolder.radius, 25),
      footprint: footprint.length >= 3 ? footprint : undefined,
      standoffDistanceM: num(primaryFolder.standoffDistance, 15),
      bottomHeightM,
      topHeightM,
      ...(inferredLayerIntervalM
        ? { layerIntervalM: inferredLayerIntervalM }
        : {}),
      frontOverlapPct: 75,
      sideOverlapPct: 70,
      clockwise: true,
      gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -15,
      includeTopCap,
      topCapAltitudeOffsetM,
    };
  } else if (missionType === 'targetDetection') {
    const route = parseKmlCoordinatesList(
      firstPm?.lineStringCoordinates,
      false,
    );
    const polygon = parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    const rawTypes = (primaryFolder.targetDetectionTypes ?? 'person,vehicle')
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
      targetTypes: rawTypes as NonNullable<
        Mission['patrolParams']
      >['targetTypes'],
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
