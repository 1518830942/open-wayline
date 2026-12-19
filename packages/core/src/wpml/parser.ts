import { findDroneByWpmlEnum, getDroneProfile } from '../drones.js';
import { createEnuFrame, getEgm96UndulationM, isValidWgs84Coord, radToDeg } from '../geodesy.js';
import { planMission } from '../planners/index.js';
import { computeFlightStats } from '../stats.js';
import type {
  ExitOnRcLostAction, FacadeParams, FinishAction, FlyToWaylineMode, GeoPoint2D, GeoPoint3D,
  GimbalPitchMode, HeightMode, Mission, MissionGlobalConfig, MissionType, ParseKmzResult,
  RcLostAction, SegmentActionTrigger, Waypoint, WaypointAction, WaypointActionType,
  WaypointHeadingMode, WaypointTurnMode,
} from '../types.js';
import { stripIllegalXml10Chars } from './compiler.js';
import {
  hasIllegalXml10Chars, hasIllegalXml10Utf8Bytes, parseStrictDecimal, parseWpmlBytes,
  trimAsciiXmlWs, utf8Decoder, utf8Encoder, validateWpmlBytesWellFormed,
  type ParsedWpmlAction, type ParsedWpmlActionGroup, type ParsedWpmlFolder,
  type ParsedWpmlPlacemark, type ParsedWpmlRoot,
} from './fastXml.js';
import { fastSafeUnzipKmz } from './fastZip.js';

/** Hard security limits against ZIP bombs and malformed archives (C-01) */
export const MAX_KMZ_COMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_KMZ_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_KMZ_ENTRIES = 256;
export const MAX_KMZ_COMPRESSION_RATIO = 200;

const enumSet = <T extends string>(s: string) => new Set<T>(s.split(' ') as T[]);
const FORBIDDEN_PROTO_KEYS = enumSet('__proto__ constructor prototype');
const HAS_OWN = Object.prototype.hasOwnProperty;
const SUSPECT_PROTO_KEY_RE = /__proto__|constructor|prototype|\\u/i;

const VALID_MISSION_TYPES = enumSet<MissionType>(
  'waypoint mapping2d mapping3d mappingStrip facade mappingPrism mappingCylinder surfaceInspect targetDetection',
);
const VALID_HEIGHT_MODES = enumSet<HeightMode>(
  'relativeToStartPoint EGM96 WGS84 aboveGroundLevel realTimeFollowSurface',
);
export const VALID_FLY_TO_MODES = enumSet<FlyToWaylineMode>('safely pointToPoint');
export const VALID_FINISH_ACTIONS = enumSet<FinishAction>('goHome noAction autoLand gotoFirstWaypoint');
export const VALID_RC_LOST = enumSet<RcLostAction>('goContinue executeLostAction');
export const VALID_EXIT_RC_LOST = enumSet<ExitOnRcLostAction>('goBack landing hover');
const VALID_HEADING_MODES = enumSet<WaypointHeadingMode>('followWayline manually fixed smoothTransition towardPOI');
const VALID_TURN_MODES = enumSet<WaypointTurnMode>(
  'toPointAndStopWithDiscontinuityCurvature toPointAndStopWithContinuityCurvature ' +
    'toPointAndPassWithContinuityCurvature coordinateTurn',
);
const VALID_GIMBAL_PITCH_MODES = enumSet<GimbalPitchMode>('manual usePointSetting');
const VALID_ACTION_TYPES = enumSet<WaypointActionType>(
  'takePhoto startRecord stopRecord focus zoom customDirName gimbalRotate gimbalEvenlyRotate ' +
    'rotateYaw hover accurateShoot orientedShoot panoShot recordPointCloud',
);

const EMPTY_PARSED_FOLDER: ParsedWpmlFolder = { hasExtendedData: false, placemarks: [], folderActionGroups: [] };

const GIMBAL_ACTION_AXES: ReadonlyArray<
  [keyof ParsedWpmlAction, keyof ParsedWpmlAction, 'gimbalPitchDeg' | 'gimbalYawDeg' | 'gimbalRollDeg']
> = [
  ['gimbalPitchRotateAngle', 'gimbalPitchRotateEnable', 'gimbalPitchDeg'],
  ['gimbalYawRotateAngle', 'gimbalYawRotateEnable', 'gimbalYawDeg'],
  ['gimbalRollRotateAngle', 'gimbalRollRotateEnable', 'gimbalRollDeg'],
];

const NUM_ACTION_FIELDS: ReadonlyArray<[keyof ParsedWpmlAction, 'aircraftHeadingDeg' | 'focalLengthMm' | 'hoverTimeSec', number]> = [
  ['aircraftHeading', 'aircraftHeadingDeg', 0], ['focalLength', 'focalLengthMm', 0], ['hoverTime', 'hoverTimeSec', 2],
];

const STR_ACTION_FIELDS: ReadonlyArray<[keyof ParsedWpmlAction, 'fileSuffix' | 'directoryName' | 'payloadLensIndex' | 'panoMode' | 'orientedPhotoMode']> = [
  ['fileSuffix', 'fileSuffix'], ['directoryName', 'directoryName'], ['payloadLensIndex', 'payloadLensIndex'],
  ['panoShotSubMode', 'panoMode'], ['orientedPhotoMode', 'orientedPhotoMode'],
];

function num(val: string | number | undefined, fallback: number): number {
  if (val === undefined || val === '') return fallback;
  const n = typeof val === 'number' ? val : +val;
  return Number.isFinite(n) ? n : fallback;
}

function safeIsoFromUnixMs(raw: string | undefined, fallbackIso: string): string {
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < -8.64e15 || ms > 8.64e15) return fallbackIso;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : fallbackIso;
}

export function parseLatLngAltTriplet(raw: string | undefined, requireThird = true): GeoPoint3D | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const c1 = raw.indexOf(',');
  if (c1 === -1) return undefined;
  const c2 = raw.indexOf(',', c1 + 1);
  if (c2 === -1) {
    if (requireThird) return undefined;
    const lat = parseStrictDecimal(raw.slice(0, c1)), lng = parseStrictDecimal(raw.slice(c1 + 1));
    return lat !== null && lng !== null && isValidWgs84Coord(lng, lat) ? { lat, lng, alt: 0 } : undefined;
  }
  if (raw.indexOf(',', c2 + 1) !== -1) return undefined;
  const lat = parseStrictDecimal(raw.slice(0, c1));
  const lng = parseStrictDecimal(raw.slice(c1 + 1, c2));
  const alt = parseStrictDecimal(raw.slice(c2 + 1));
  if (lat === null || lng === null || alt === null || !isValidWgs84Coord(lng, lat)) return undefined;
  return { lat, lng, alt };
}

let scratchCoordLng = 0;
let scratchCoordLat = 0;

const isAsciiXmlWsCode = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

function parseFirstKmlCoordScratch(raw: string | undefined): boolean {
  if (!raw) return false;
  const len = raw.length;
  let start = 0;
  while (start < len && isAsciiXmlWsCode(raw.charCodeAt(start))) start++;
  if (start >= len) return false;
  let end = start;
  while (end < len && !isAsciiXmlWsCode(raw.charCodeAt(end))) end++;
  const c1 = raw.indexOf(',', start);
  if (c1 === -1 || c1 >= end) return false;
  const c2 = raw.indexOf(',', c1 + 1);
  const hasThird = c2 !== -1 && c2 < end;
  const latEnd = hasThird ? c2 : end;
  if (c1 === start || latEnd === c1 + 1) return false;
  if (hasThird) {
    const c3 = raw.indexOf(',', c2 + 1);
    if (c3 !== -1 && c3 < end) return false;
    const alt = parseStrictDecimal(raw.slice(c2 + 1, end));
    if (alt === null) return false;
  }
  const lng = parseStrictDecimal(raw.slice(start, c1));
  const lat = parseStrictDecimal(raw.slice(c1 + 1, latEnd));
  if (lng === null || lat === null || !isValidWgs84Coord(lng, lat)) return false;
  scratchCoordLng = lng; scratchCoordLat = lat;
  return true;
}

/** Parses KML `<coordinates>` (`lng,lat[,alt]`), popping closing ring vertex only if `isClosedRing`. */
function parseKmlCoordinatesList(raw: string | undefined, isClosedRing = false): GeoPoint2D[] {
  if (typeof raw !== 'string' || !raw) return [];
  const trimmed = trimAsciiXmlWs(raw);
  if (!trimmed) return [];
  const pts: GeoPoint2D[] = [];
  for (const token of trimmed.split(/[ \t\r\n]+/)) {
    const c1 = token.indexOf(',');
    if (c1 === -1) continue;
    const c2 = token.indexOf(',', c1 + 1);
    const sLng = trimAsciiXmlWs(token.slice(0, c1));
    const sLat = trimAsciiXmlWs(c2 === -1 ? token.slice(c1 + 1) : token.slice(c1 + 1, c2));
    if (!sLng || !sLat) continue;
    if (c2 !== -1) {
      if (token.indexOf(',', c2 + 1) !== -1) continue;
      const sAlt = trimAsciiXmlWs(token.slice(c2 + 1));
      if (!sAlt || parseStrictDecimal(sAlt) === null) continue;
    }
    const lng = parseStrictDecimal(sLng), lat = parseStrictDecimal(sLat);
    if (lng !== null && lat !== null && isValidWgs84Coord(lng, lat)) pts.push({ lng, lat });
  }
  if (
    isClosedRing && pts.length > 3 &&
    Math.abs(pts[0].lng - pts[pts.length - 1].lng) < 1e-9 &&
    Math.abs(pts[0].lat - pts[pts.length - 1].lat) < 1e-9
  ) pts.pop();
  return pts;
}

function parseSingleActionGroup(grp: ParsedWpmlActionGroup, offset: number): WaypointAction[] {
  const actions: WaypointAction[] = [];
  for (const act of grp.actions) {
    const func = (act.func ?? '') as WaypointActionType;
    if (!func) continue;
    const p: WaypointAction = { id: act.actionUUID ?? `parsed_act_${offset + actions.length}`, type: func };
    for (const [angK, enK, dst] of GIMBAL_ACTION_AXES) {
      if (act[angK] !== undefined && (act[enK] === undefined || num(act[enK], 1) !== 0)) p[dst] = num(act[angK], 0);
    }
    for (const [src, dst, fb] of NUM_ACTION_FIELDS) if (act[src] !== undefined) p[dst] = num(act[src], fb);
    if (act.isUseFocalFactor !== undefined) {
      p.useFocalFactor = num(act.isUseFocalFactor, 0) === 1;
      if (p.useFocalFactor && p.focalLengthMm !== undefined) p.zoomRatio = p.focalLengthMm;
    }
    for (const [src, dst] of STR_ACTION_FIELDS) if (act[src] !== undefined) (p as unknown as Record<string, unknown>)[dst] = act[src];
    actions.push(p);
  }
  return actions;
}

function ingestActionGroup(
  grp: ParsedWpmlActionGroup, folderStartIdx: number, passIndex: number,
  actionTriggers: SegmentActionTrigger[], targetActions: WaypointAction[] | null,
  waypoints?: Waypoint[], maxLocal?: number,
): void {
  const tType = grp.actionTriggerType ?? '';
  const parsed = parseSingleActionGroup(grp, targetActions ? targetActions.length : 0);
  const clampLocal = (raw: string | undefined) => {
    const idx = Math.max(0, Math.floor(num(raw, 0)));
    return maxLocal !== undefined ? Math.min(maxLocal, idx) : idx;
  };
  if ((tType === 'multipleDistance' || tType === 'multipleTiming') && parsed.length > 0) {
    actionTriggers.push({
      startIndex: folderStartIdx + clampLocal(grp.actionGroupStartIndex),
      endIndex: folderStartIdx + clampLocal(grp.actionGroupEndIndex),
      triggerType: tType, triggerParam: Math.max(0.1, num(grp.actionTriggerParam, 10)),
      action: parsed[0], passIndex,
    });
  } else if (targetActions) {
    for (const a of parsed) targetActions.push(a);
  } else if (waypoints) {
    const targetWp = waypoints[folderStartIdx + clampLocal(grp.actionGroupStartIndex)];
    if (targetWp) targetWp.actions.push(...parseSingleActionGroup(grp, targetWp.actions.length));
  }
}

function parseWaypointsFromFolders(
  folders: ParsedWpmlFolder[], defaultSpeed: number, defaultTurnMode: WaypointTurnMode,
): { waypoints: Waypoint[]; actionTriggers: SegmentActionTrigger[] } {
  const waypoints: Waypoint[] = [], actionTriggers: SegmentActionTrigger[] = [];
  for (let fIdx = 0; fIdx < folders.length; fIdx++) {
    const folder = folders[fIdx];
    const folderTurnMode = (folder.globalWaypointTurnMode as WaypointTurnMode | undefined) ?? defaultTurnMode;
    const folderStartIdx = waypoints.length;

    for (const pm of folder.placemarks) {
      if (!parseFirstKmlCoordScratch(pm.pointCoordinates)) continue;
      const alt = pm.height !== undefined
        ? num(pm.height, 50)
        : pm.executeHeight !== undefined
          ? num(pm.executeHeight, 50)
          : pm.ellipsoidHeight !== undefined
            ? num(pm.ellipsoidHeight, 50)
            : 50;
      const rawHMode = pm.headingMode || 'followWayline';
      const actions: WaypointAction[] = [];
      for (const grp of pm.actionGroups) ingestActionGroup(grp, folderStartIdx, fIdx, actionTriggers, actions);

      const idx = waypoints.length;
      waypoints.push({
        id: `wp_imported_${idx}`, index: idx, lng: scratchCoordLng, lat: scratchCoordLat, alt,
        ellipsoidAlt: pm.ellipsoidHeight !== undefined ? num(pm.ellipsoidHeight, alt) : undefined,
        speedMs: num(pm.waypointSpeed, defaultSpeed),
        useGlobalSpeed: pm.useGlobalSpeed !== undefined && num(pm.useGlobalSpeed, 0) === 1,
        headingDeg: pm.headingAngle !== undefined ? num(pm.headingAngle, 0) : undefined,
        headingMode: rawHMode === 'towardsPOI' ? 'towardPOI' : (rawHMode as WaypointHeadingMode),
        poiPoint: parseLatLngAltTriplet(pm.poiPoint),
        turnMode: (pm.turnMode as WaypointTurnMode | undefined) ?? folderTurnMode,
        turnDampingDistM: pm.turnDampingDist !== undefined ? num(pm.turnDampingDist, 0) : undefined,
        useStraightLine: pm.useStraightLine === undefined || num(pm.useStraightLine, 1) !== 0,
        gimbalPitchDeg: pm.gimbalPitchAngleDirect !== undefined
          ? num(pm.gimbalPitchAngleDirect, -45)
          : pm.gimbalPitchAngle !== undefined ? num(pm.gimbalPitchAngle, -45) : undefined,
        gimbalYawDeg: pm.gimbalYawAngle !== undefined ? num(pm.gimbalYawAngle, 0) : undefined,
        actions, passIndex: fIdx,
      });
    }

    const folderCount = waypoints.length - folderStartIdx;
    if (folderCount > 0) {
      for (const grp of folder.folderActionGroups) {
        ingestActionGroup(grp, folderStartIdx, fIdx, actionTriggers, null, waypoints, folderCount - 1);
      }
    }
  }
  return { waypoints, actionTriggers };
}

function validateSafeArchiveEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) throw new Error('Invalid KMZ archive: empty or null-byte entry path');
  if (rawName.startsWith('/') || rawName.startsWith('\\') || rawName.includes('\\')) throw new Error(`Invalid KMZ archive: unsafe path "${rawName}"`);
  if (/^[a-zA-Z]:/.test(rawName)) throw new Error(`Invalid KMZ archive: absolute drive path "${rawName}"`);
  const trailingSlash = rawName.endsWith('/');
  const parts = rawName.split('/');
  const clean: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === '..') throw new Error(`Invalid KMZ archive: path traversal detected in "${rawName}"`);
    if (seg === '' || seg === '.') continue;
    clean.push(seg);
  }
  if (clean.length === 0) {
    if (trailingSlash) return '/';
    throw new Error(`Invalid KMZ archive: empty normalized path "${rawName}"`);
  }
  return trailingSlash ? `${clean.join('/')}/` : clean.join('/');
}

/** Safely unzips a KMZ archive with strict zip-bomb, entry-count, and traversal caps (C-01). */
export function safeUnzipKmz(bytes: Uint8Array): Record<string, Uint8Array> {
  return fastSafeUnzipKmz(bytes, validateSafeArchiveEntryPath, {
    maxCompressedBytes: MAX_KMZ_COMPRESSED_BYTES, maxUncompressedBytes: MAX_KMZ_UNCOMPRESSED_BYTES,
    maxEntries: MAX_KMZ_ENTRIES, maxCompressionRatio: MAX_KMZ_COMPRESSION_RATIO,
  });
}

function normalizeEntryKey(k: string): string {
  return k.split('/').filter((s) => s !== '' && s !== '.').join('/').toLowerCase();
}

export function findStrictWpmlEntry(
  entries: Record<string, Uint8Array>, base: 'template.kml' | 'waylines.wpml',
): { key: string; bytes: Uint8Array } | undefined {
  let wpmzHit: { key: string; bytes: Uint8Array } | undefined;
  let topHit: { key: string; bytes: Uint8Array } | undefined;
  const wpmzTarget = `wpmz/${base}`;
  for (const [k, v] of Object.entries(entries)) {
    const low = normalizeEntryKey(k);
    if (low === wpmzTarget) {
      if (wpmzHit) throw new Error(`KMZ archive rejected: duplicate archive entry "${wpmzTarget}".`);
      wpmzHit = { key: k, bytes: v };
    } else if (low === base) {
      if (topHit) throw new Error(`KMZ archive rejected: duplicate archive entry "${base}".`);
      topHit = { key: k, bytes: v };
    }
  }
  if (wpmzHit && topHit) {
    throw new Error(`KMZ archive rejected: conflicting top-level "${topHit.key}" and "${wpmzHit.key}" entries.`);
  }
  return wpmzHit ?? topHit;
}

const sanitizeUtf8BytesForXml10 = (rawBytes: Uint8Array): Uint8Array =>
  hasIllegalXml10Utf8Bytes(rawBytes) ? utf8Encoder.encode(stripIllegalXml10Chars(utf8Decoder.decode(rawBytes))) : rawBytes;

function parseValidatedWpmlBytes(rawBytes: Uint8Array, label: string, skipPlacemarks = false): ParsedWpmlRoot {
  const opts = skipPlacemarks ? { skipPlacemarks: true } : undefined;
  const parsed = parseWpmlBytes(sanitizeUtf8BytesForXml10(rawBytes), opts);
  if (!parsed.ok) throw new Error(`Malformed XML in ${label}: ${parsed.error}`);
  return parsed.doc;
}

// --- Declarative ExtendedData Mission Schema Validator (R4-C01) ---

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function assertValid(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const assertOptStr = (v: unknown, field: string) => assertValid(v === undefined || typeof v === 'string', `Invalid ${field}.`);
function assertNonEmptyStr(v: unknown, field: string): string {
  assertValid(typeof v === 'string' && v.trim().length > 0, `Invalid ${field}.`);
  return v;
}
function assertGeo2D(v: unknown, field: string): void {
  assertValid(isPlainObject(v) && isFiniteNum(v.lng) && isFiniteNum(v.lat) && isValidWgs84Coord(v.lng, v.lat), `Invalid coordinate in ${field}.`);
}
function assertGeo3D(v: unknown, field: string): void {
  assertGeo2D(v, field);
  assertValid(isFiniteNum((v as Record<string, unknown>).alt), `Invalid ${field}.`);
}
function assertArrayOf(v: unknown, field: string, check: (item: unknown, idx: number) => void): void {
  assertValid(Array.isArray(v), `${field} must be an array.`);
  for (let i = 0; i < v.length; i++) check(v[i], i);
}
const assertGeo2DArray = (v: unknown, field: string) => assertArrayOf(v, field, (pt) => assertGeo2D(pt, field));
function checkEnumOrDefault<T extends string>(v: unknown, allowed: Set<T>, fallback: T, field: string): T {
  if (v === undefined) return fallback;
  assertValid(typeof v === 'string' && allowed.has(v as T), `Invalid enum value for ${field}.`);
  return v as T;
}

function sanitizeJsonTreeInPlace(value: unknown, stripChars: boolean, checkProto: boolean, depth = 0): unknown {
  assertValid(depth <= 32, 'ExtendedData JSON exceeds maximum nesting depth.');
  if (typeof value === 'string') return stripChars ? stripIllegalXml10Chars(value) : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const el = value[i];
      if (typeof el === 'string') { if (stripChars) value[i] = stripIllegalXml10Chars(el); }
      else if (el && typeof el === 'object') sanitizeJsonTreeInPlace(el, stripChars, checkProto, depth + 1);
    }
    return value;
  }
  const obj = value as Record<string, unknown>;
  if (checkProto) for (const k of FORBIDDEN_PROTO_KEYS) if (HAS_OWN.call(obj, k)) throw new Error(`Forbidden prototype key "${k}" in ExtendedData JSON.`);
  for (const k in obj) {
    const v = obj[k];
    if (typeof v === 'string') { if (stripChars) obj[k] = stripIllegalXml10Chars(v); }
    else if (v && typeof v === 'object') sanitizeJsonTreeInPlace(v, stripChars, checkProto, depth + 1);
  }
  return obj;
}

const CONFIG_NUM_SCHEMA: ReadonlyArray<[string, 'nonneg' | 'pos', number | undefined]> = [
  ['takeoffSecurityHeightM', 'nonneg', 20], ['transitionalSpeedMs', 'pos', 10],
  ['autoRthAltitudeM', 'nonneg', undefined], ['terrainFollowSpacingM', 'pos', undefined], ['shutterSpeedSec', 'pos', undefined],
];
const CONFIG_ENUM_SCHEMA: ReadonlyArray<[string, Set<string>, string]> = [
  ['flyToWaylineMode', VALID_FLY_TO_MODES, 'safely'], ['finishAction', VALID_FINISH_ACTIONS, 'goHome'],
  ['exitOnRcLost', VALID_RC_LOST, 'executeLostAction'], ['executeRcLostAction', VALID_EXIT_RC_LOST, 'goBack'],
  ['globalHeadingMode', VALID_HEADING_MODES, 'followWayline'],
  ['globalTurnMode', VALID_TURN_MODES, 'toPointAndStopWithDiscontinuityCurvature'],
  ['gimbalPitchMode', VALID_GIMBAL_PITCH_MODES, 'usePointSetting'],
];

const MAX_EXT_ALT_M = 1e5;
const isSaneAlt = (v: unknown): v is number => isFiniteNum(v) && Math.abs(v) <= MAX_EXT_ALT_M;
const assertOptNum = (v: unknown, field: string) => assertValid(v === undefined || isFiniteNum(v), `Invalid ${field}.`);
const assertOptBool = (v: unknown, field: string) => assertValid(v === undefined || typeof v === 'boolean', `Invalid ${field}.`);

const ACTION_OPT_STRS = ['id', 'fileSuffix', 'directoryName', 'payloadLensIndex', 'panoMode', 'orientedPhotoMode'] as const;
const ACTION_OPT_NUMS = [
  'gimbalPitchDeg', 'gimbalYawDeg', 'gimbalRollDeg', 'aircraftHeadingDeg', 'focalLengthMm',
  'zoomRatio', 'hoverTimeSec', 'imageWidthPx', 'imageHeightPx', 'afPos', 'focusX', 'focusY',
] as const;

function validateExtendedAction(rawAct: unknown, label: string, fallbackId: string): void {
  assertValid(
    isPlainObject(rawAct) && typeof rawAct.type === 'string' && VALID_ACTION_TYPES.has(rawAct.type as WaypointActionType),
    `Invalid action at ${label}.`,
  );
  for (const k of ACTION_OPT_STRS) assertOptStr(rawAct[k], `${label}.${k}`);
  for (const k of ACTION_OPT_NUMS) assertOptNum(rawAct[k], `${label}.${k}`);
  assertOptBool(rawAct.useFocalFactor, `${label}.useFocalFactor`);
  assertOptBool(rawAct.useGlobalPayloadLensIndex, `${label}.useGlobalPayloadLensIndex`);
  if (rawAct.targetPoint !== undefined) assertGeo3D(rawAct.targetPoint, `${label}.targetPoint`);
  rawAct.id = (rawAct.id as string | undefined) || fallbackId;
}

const WP_OPT_NUMS = ['speedMs', 'headingDeg', 'gimbalPitchDeg', 'gimbalYawDeg', 'turnDampingDistM', 'ellipsoidAlt', 'egm96Alt', 'groundAlt'] as const;

function parseAndValidateExtendedMission(rawJson: string): Mission {
  const parsed = sanitizeJsonTreeInPlace(JSON.parse(rawJson), hasIllegalXml10Chars(rawJson), SUSPECT_PROTO_KEY_RE.test(rawJson));
  assertValid(isPlainObject(parsed), 'ExtendedData mission root must be an object.');

  const id = assertNonEmptyStr(parsed.id, 'mission.id');
  assertValid(!FORBIDDEN_PROTO_KEYS.has(id.trim()), 'ExtendedData mission.id must be safe.');
  assertNonEmptyStr(parsed.name, 'mission.name');
  assertValid(typeof parsed.type === 'string' && VALID_MISSION_TYPES.has(parsed.type as MissionType), 'Invalid mission.type.');
  const droneId = assertNonEmptyStr(parsed.droneId, 'mission.droneId');
  assertValid(!FORBIDDEN_PROTO_KEYS.has(droneId.trim()) && /^[A-Za-z0-9._-]+$/.test(droneId), 'Invalid mission.droneId.');
  assertOptStr(parsed.description, 'mission.description');
  assertOptStr(parsed.author, 'mission.author');
  const nowIso = new Date().toISOString();
  parsed.createdAt = parsed.createdAt === undefined ? nowIso : assertNonEmptyStr(parsed.createdAt, 'createdAt');
  parsed.updatedAt = parsed.updatedAt === undefined ? parsed.createdAt : assertNonEmptyStr(parsed.updatedAt, 'updatedAt');

  assertValid(isPlainObject(parsed.config), 'ExtendedData mission.config must be an object.');
  const cfg = parsed.config;
  assertGeo3D(cfg.takeoffPoint, 'config.takeoffPoint');
  assertValid(isSaneAlt((cfg.takeoffPoint as Record<string, unknown>).alt), 'Invalid config.takeoffPoint.alt.');
  assertValid(typeof cfg.heightMode === 'string' && VALID_HEIGHT_MODES.has(cfg.heightMode as HeightMode), 'Invalid config.heightMode.');
  assertValid(isSaneAlt(cfg.globalAltitudeM), 'Invalid config.globalAltitudeM.');
  assertValid(isFiniteNum(cfg.globalSpeedMs) && cfg.globalSpeedMs > 0 && cfg.globalSpeedMs <= 1e4, 'Invalid config.globalSpeedMs.');
  for (const [k, mode, fb] of CONFIG_NUM_SCHEMA) {
    const v = cfg[k];
    if (v !== undefined) assertValid(isFiniteNum(v) && (mode === 'pos' ? v > 0 : v >= 0), `Invalid config.${k}.`);
    else if (fb !== undefined) cfg[k] = fb;
  }
  for (const [k, allowed, fb] of CONFIG_ENUM_SCHEMA) cfg[k] = checkEnumOrDefault(cfg[k], allowed, fb, k);

  assertValid(Array.isArray(parsed.waypoints) && parsed.waypoints.length <= 20000, 'Invalid mission.waypoints.');
  assertArrayOf(parsed.waypoints, 'mission.waypoints', (rawWp, i) => {
    assertGeo3D(rawWp, `waypoint[${i}]`);
    const wp = rawWp as Record<string, unknown>;
    assertValid(isSaneAlt(wp.alt), `Invalid waypoint[${i}].alt.`);
    assertOptStr(wp.id, `waypoint[${i}].id`);
    assertOptStr(wp.label, `waypoint[${i}].label`);
    assertOptBool(wp.useGlobalSpeed, `waypoint[${i}].useGlobalSpeed`);
    assertOptBool(wp.useStraightLine, `waypoint[${i}].useStraightLine`);
    for (const k of WP_OPT_NUMS) assertOptNum(wp[k], `waypoint[${i}].${k}`);
    if (wp.passIndex !== undefined) assertValid(Number.isInteger(wp.passIndex) && (wp.passIndex as number) >= 0, `Invalid waypoint[${i}].passIndex.`);
    wp.id = (wp.id as string | undefined) || `wp_${i}`; wp.index = i;
    if (wp.headingMode !== undefined) checkEnumOrDefault(wp.headingMode, VALID_HEADING_MODES, 'followWayline', `waypoint[${i}].headingMode`);
    if (wp.turnMode !== undefined) checkEnumOrDefault(wp.turnMode, VALID_TURN_MODES, 'toPointAndStopWithDiscontinuityCurvature', `waypoint[${i}].turnMode`);
    if (wp.poiPoint !== undefined) assertGeo3D(wp.poiPoint, `waypoint[${i}].poiPoint`);
    if (wp.actions === undefined) wp.actions = [];
    assertArrayOf(wp.actions, `waypoint[${i}].actions`, (rawAct, j) => validateExtendedAction(rawAct, `wp ${i}, act ${j}`, `act_${i}_${j}`));
  });

  const mType = parsed.type as MissionType;
  const checkSurvey = (key: 'areaParams' | 'stripParams', geomKey: 'polygon' | 'polyline') => {
    const p = parsed[key];
    assertValid(isPlainObject(p) && isSaneAlt(p.altitudeM), `Invalid ${key}.`);
    assertGeo2DArray(p[geomKey], `${key}.${geomKey}`);
    assertValid(p.shootMode === undefined || p.shootMode === 'time' || p.shootMode === 'distance', `Invalid ${key}.shootMode.`);
    if (key === 'areaParams') {
      assertOptBool(p.useGsd, 'areaParams.useGsd');
      if (p.targetGsdCm !== undefined) assertValid(isFiniteNum(p.targetGsdCm) && p.targetGsdCm > 0 && p.targetGsdCm <= 10000, 'Invalid areaParams.targetGsdCm.');
    }
    p.shootMode = p.shootMode ?? 'time';
  };
  if (parsed.areaParams !== undefined || mType === 'mapping2d' || mType === 'mapping3d') checkSurvey('areaParams', 'polygon');
  if (parsed.stripParams !== undefined || mType === 'mappingStrip') checkSurvey('stripParams', 'polyline');
  if (parsed.facadeParams !== undefined || mType === 'facade') {
    const fp = parsed.facadeParams;
    assertValid(
      isPlainObject(fp) && (fp.side === 'left' || fp.side === 'right') &&
        (fp.scanPattern === 'horizontal' || fp.scanPattern === 'vertical'),
      'Invalid facadeParams.',
    );
    assertValid(fp.bottomHeightM === undefined || isSaneAlt(fp.bottomHeightM), 'Invalid facadeParams.bottomHeightM.');
    assertValid(fp.topHeightM === undefined || isSaneAlt(fp.topHeightM), 'Invalid facadeParams.topHeightM.');
    assertGeo2DArray(fp.baseline, 'facadeParams.baseline');
  }
  if (parsed.solidParams !== undefined || mType === 'mappingPrism' || mType === 'mappingCylinder') {
    const sp = parsed.solidParams;
    assertValid(isPlainObject(sp) && (sp.shape === 'prism' || sp.shape === 'cylinder'), 'Invalid solidParams.');
    assertValid(sp.bottomHeightM === undefined || isSaneAlt(sp.bottomHeightM), 'Invalid solidParams.bottomHeightM.');
    assertValid(sp.topHeightM === undefined || isSaneAlt(sp.topHeightM), 'Invalid solidParams.topHeightM.');
    assertGeo2D(sp.center, 'solidParams.center');
    if (sp.footprint !== undefined) assertGeo2DArray(sp.footprint, 'solidParams.footprint');
  }
  if (parsed.surfaceInspectParams !== undefined || mType === 'surfaceInspect') {
    const si = parsed.surfaceInspectParams;
    assertValid(isPlainObject(si), 'Invalid surfaceInspectParams.');
    assertArrayOf(si.volumes, 'surfaceInspectParams.volumes', (v) => {
      assertValid(isPlainObject(v) && typeof v.id === 'string', 'Invalid surfaceInspect volume.');
      assertGeo2DArray(v.footprint, 'surfaceInspectParams.volumes.footprint');
    });
    assertValid(si.samplePoints === undefined || Array.isArray(si.samplePoints), 'Invalid surfaceInspectParams.samplePoints.');
  }
  if (parsed.patrolParams !== undefined || mType === 'targetDetection') {
    const pp = parsed.patrolParams;
    assertValid(isPlainObject(pp) && (pp.mode === 'route' || pp.mode === 'area'), 'Invalid patrolParams.');
    assertValid(pp.altitudeM === undefined || isSaneAlt(pp.altitudeM), 'Invalid patrolParams.altitudeM.');
    assertGeo2DArray(pp.route, 'patrolParams.route'); assertGeo2DArray(pp.polygon, 'patrolParams.polygon');
    assertValid(Array.isArray(pp.targetTypes) && pp.targetTypes.every((t) => typeof t === 'string'), 'Invalid patrolParams.targetTypes.');
  }
  if (parsed.actionTriggers !== undefined) {
    assertArrayOf(parsed.actionTriggers, 'mission.actionTriggers', (t, i) => {
      assertValid(
        isPlainObject(t) &&
          Number.isInteger(t.startIndex) && Number.isInteger(t.endIndex) &&
          (t.startIndex as number) >= 0 && (t.startIndex as number) <= (t.endIndex as number) &&
          isFiniteNum(t.triggerParam) && t.triggerParam > 0 &&
          (t.triggerType === 'multipleDistance' || t.triggerType === 'multipleTiming') &&
          (t.passIndex === undefined || (Number.isInteger(t.passIndex) && (t.passIndex as number) >= 0)),
        'Invalid mission.actionTriggers entry.',
      );
      validateExtendedAction(t.action, `actionTriggers[${i}].action`, `trig_act_${i}`);
    });
  }
  if (parsed.noFlyZones !== undefined) {
    assertArrayOf(parsed.noFlyZones, 'mission.noFlyZones', (nfz) => {
      assertValid(isPlainObject(nfz) && typeof nfz.id === 'string' && typeof nfz.name === 'string', 'Invalid noFlyZone entry.');
      assertGeo2DArray(nfz.polygon, 'noFlyZones.polygon');
    });
  }
  if (parsed.metadata !== undefined) assertValid(isPlainObject(parsed.metadata), 'Invalid mission.metadata.');

  return parsed as unknown as Mission;
}

// --- External WPML Parameter Inference & Datum Reconciliation ---

function inferFacadeParamsFromWaypoints(
  baseline: GeoPoint2D[], primaryFolder: ParsedWpmlFolder, waylineWaypoints: Waypoint[], hasDiscretePhotos: boolean,
): FacadeParams {
  let standoffDistanceM = num(primaryFolder.standoffDistance, 15), side: 'left' | 'right' = 'right';
  let bottomHeightM = num(primaryFolder.bottomHeight, 10), topHeightM = num(primaryFolder.topHeight, 50);
  let inclinationDeg = num(primaryFolder.inclinationAngle, 0), scanPattern: 'horizontal' | 'vertical' = 'horizontal';
  let gimbalPitchDeg = 0, extendEndsM: number | undefined;

  if (waylineWaypoints.length > 0 && baseline.length >= 2) {
    let minAlt = Infinity, maxAlt = -Infinity;
    for (const w of waylineWaypoints) {
      if (Number.isFinite(w.alt)) { if (w.alt < minAlt) minAlt = w.alt; if (w.alt > maxAlt) maxAlt = w.alt; }
    }
    if (Number.isFinite(minAlt) && Number.isFinite(maxAlt)) {
      if (primaryFolder.bottomHeight === undefined) bottomHeightM = Number(minAlt.toFixed(2));
      if (primaryFolder.topHeight === undefined) topHeightM = Number(Math.max(bottomHeightM + 2, maxAlt).toFixed(2));
    }

    const frame = createEnuFrame({ lng: baseline[0].lng, lat: baseline[0].lat, alt: 0 });
    const enuBase = baseline.map((p) => frame.toEnuXY(p.lng, p.lat));
    const segIdx = enuBase.findIndex((p, s) => s < enuBase.length - 1 && Math.hypot(enuBase[s + 1].east - p.east, enuBase[s + 1].north - p.north) >= 0.6);

    if (segIdx >= 0) {
      const pA = enuBase[segIdx], pB = enuBase[segIdx + 1], segLen = Math.hypot(pB.east - pA.east, pB.north - pA.north);
      const tx = (pB.east - pA.east) / segLen, ty = (pB.north - pA.north) / segLen;
      const dot = (e: { east: number; north: number }, ax: number, ay: number) => (e.east - pA.east) * ax + (e.north - pA.north) * ay;
      const faceCand = waylineWaypoints.filter((w) => (w.passIndex ?? 0) === segIdx);
      const enuFace = (faceCand.length > 0 ? faceCand : waylineWaypoints).map((w) => ({ w, e: frame.toEnuXY(w.lng, w.lat) }));
      side = enuFace.reduce((s, { e }) => s + dot(e, ty, -tx), 0) / enuFace.length < 0 ? 'left' : 'right';

      const nx = side === 'left' ? -ty : ty, ny = side === 'left' ? tx : -tx;
      const proj = enuFace.map(({ w, e }) => ({ u: dot(e, tx, ty), d: dot(e, nx, ny), h: w.alt }));
      if (proj.length >= 2) scanPattern = Math.abs(proj[1].h - proj[0].h) > Math.abs(proj[1].u - proj[0].u) ? 'vertical' : 'horizontal';

      const avgD = (pts: typeof proj, fb: number) => (pts.length > 0 ? pts.reduce((s, p) => s + p.d, 0) / pts.length : fb);
      const bPts = proj.filter((p) => Math.abs(p.h - bottomHeightM) <= 0.5);
      const tPts = proj.filter((p) => Math.abs(p.h - topHeightM) <= 0.5);
      const dBottom = avgD(bPts, proj[0].d), dTop = avgD(tPts, proj[proj.length - 1].d);

      if (primaryFolder.inclinationAngle === undefined && topHeightM - bottomHeightM >= 1.0 && bPts.length > 0 && tPts.length > 0) {
        const rawInc = radToDeg(Math.atan((dBottom - dTop) / (topHeightM - bottomHeightM)));
        inclinationDeg = Math.abs(rawInc) < 0.05 ? 0 : Number(Math.max(-45, Math.min(60, rawInc)).toFixed(2));
      }
      if (primaryFolder.standoffDistance === undefined && Number.isFinite(dBottom)) {
        standoffDistanceM = Number(Math.max(3, dBottom * Math.max(0.2, Math.cos((inclinationDeg * Math.PI) / 180))).toFixed(2));
      }
      let minU = Infinity;
      for (let i = 0; i < proj.length; i++) if (proj[i].u < minU) minU = proj[i].u;
      if (minU < -0.1) extendEndsM = Number((-minU).toFixed(2));
    }

    const firstGimbal = waylineWaypoints[0].actions.find((a) => a.type === 'gimbalRotate' && a.gimbalPitchDeg !== undefined);
    const pitch = firstGimbal?.gimbalPitchDeg ?? waylineWaypoints[0].gimbalPitchDeg;
    if (pitch !== undefined && Number.isFinite(pitch)) {
      gimbalPitchDeg = Math.abs(pitch - -inclinationDeg) < 0.05 ? 0 : Number(pitch.toFixed(2));
    }
  }

  return {
    baseline, standoffDistanceM, side, bottomHeightM, topHeightM, inclinationDeg,
    frontOverlapPct: num(primaryFolder.orthoCameraOverlapH, 75), sideOverlapPct: num(primaryFolder.orthoCameraOverlapW, 70),
    scanPattern, gimbalPitchDeg,
    ...(extendEndsM !== undefined ? { extendEndsM } : {}),
    ...(hasDiscretePhotos ? { hoverAtWaypoints: true } : {}),
  };
}

/** Reconciles authoritative survey altitude across waylines.wpml and template.kml (D1). */
function resolveAuthoritativeSurveyAltitudeM(
  waylineWaypoints: Waypoint[], primaryFolder: ParsedWpmlFolder, fallbackGlobalAltM: number,
): number {
  const tplAlt = num(primaryFolder.globalShootHeight ?? primaryFolder.globalHeight, fallbackGlobalAltM);
  if (waylineWaypoints.length === 0) return tplAlt;
  const firstPass = waylineWaypoints[0]?.passIndex ?? 0;
  let cands = waylineWaypoints.filter((w) => (w.passIndex ?? 0) === firstPass && Number.isFinite(w.alt) && w.alt >= 5).map((w) => w.alt);
  if (cands.length === 0) cands = waylineWaypoints.filter((w) => Number.isFinite(w.alt) && w.alt >= 5).map((w) => w.alt);
  if (cands.length === 0) return tplAlt;
  cands.sort((a, b) => a - b);
  const mid = cands.length >> 1;
  const inferred = Number((cands.length % 2 === 1 ? cands[mid]! : 0.5 * (cands[mid - 1]! + cands[mid]!)).toFixed(2));
  return Math.abs(inferred - tplAlt) > 0.02 ? inferred : tplAlt;
}

const mergeWpMeta = (primary: Waypoint, fb?: Waypoint, inheritWaylineExec = false): Waypoint =>
  !fb ? primary : {
    ...primary,
    actions: primary.actions.length > 0 ? primary.actions : fb.actions,
    poiPoint: primary.poiPoint ?? fb.poiPoint, headingDeg: primary.headingDeg ?? fb.headingDeg,
    gimbalPitchDeg: primary.gimbalPitchDeg ?? fb.gimbalPitchDeg, gimbalYawDeg: primary.gimbalYawDeg ?? fb.gimbalYawDeg,
    ...(inheritWaylineExec ? {
      passIndex: fb.passIndex ?? primary.passIndex,
      useStraightLine: primary.useStraightLine === false || fb.useStraightLine === false ? false : primary.useStraightLine,
    } : {}),
  };

function reconcileImportedWaypoints(
  tplWaypoints: Waypoint[], wlWaypoints: Waypoint[],
  tplHeightMode: HeightMode | undefined, execHeightMode: HeightMode | undefined,
  missionType: MissionType, warnings: string[],
): { waypoints: Waypoint[]; heightMode: HeightMode; missionType: MissionType } {
  let heightMode: HeightMode = tplHeightMode ?? execHeightMode ?? 'relativeToStartPoint';
  const hasBakedAglWgs84 = tplHeightMode === 'aboveGroundLevel' && execHeightMode === 'WGS84';

  if (hasBakedAglWgs84) {
    const waypoints = wlWaypoints.length > 0
      ? wlWaypoints.map((ww, i) => mergeWpMeta({ ...ww, ellipsoidAlt: ww.alt }, tplWaypoints.length === wlWaypoints.length ? tplWaypoints[i] : undefined))
      : tplWaypoints.map((tw) => { const wgsAlt = tw.ellipsoidAlt ?? tw.alt; return { ...tw, alt: wgsAlt, ellipsoidAlt: wgsAlt }; });
    warnings.push(
      'External/strict KMZ had template heightMode="aboveGroundLevel" with baked 3D WGS84 execution altitudes ' +
        'and no embedded DEM; imported as WGS84 waypoint trajectory to preserve exact 3D terrain clearance.',
    );
    return { waypoints, heightMode: 'WGS84', missionType: 'waypoint' };
  }

  if (tplWaypoints.length > 0 && (missionType === 'waypoint' || wlWaypoints.length === 0)) {
    const inheritExec = wlWaypoints.length === tplWaypoints.length;
    return {
      waypoints: wlWaypoints.length === 0 ? tplWaypoints : tplWaypoints.map((tw, i) => mergeWpMeta(tw, wlWaypoints[i], inheritExec)),
      heightMode, missionType,
    };
  }

  let waypoints = wlWaypoints;
  if (waypoints.length > 0 && tplHeightMode && execHeightMode && tplHeightMode !== execHeightMode) {
    if (tplHeightMode === 'EGM96' && execHeightMode === 'WGS84') {
      waypoints = waypoints.map((wp) => ({ ...wp, ellipsoidAlt: wp.alt, alt: Number((wp.alt - getEgm96UndulationM(wp.lat, wp.lng)).toFixed(3)) }));
    } else if (tplHeightMode === 'relativeToStartPoint' && execHeightMode === 'WGS84') {
      heightMode = 'WGS84'; missionType = 'waypoint';
      warnings.push(
        `External KMZ had template heightMode="${tplHeightMode}" with waylines executeHeightMode="WGS84" ` +
          'and no template waypoint heights; imported as WGS84 waypoint trajectory to preserve exact 3D altitude.',
      );
    }
  }
  return { waypoints, heightMode, missionType };
}

function populateTemplateParams(
  mission: Mission, primaryFolder: ParsedWpmlFolder, waylineWaypoints: Waypoint[],
  importedTriggers: SegmentActionTrigger[], globalAltitudeM: number, globalSpeedMs: number,
  takeoffPoint: GeoPoint3D, warnings: string[],
): void {
  const mType = mission.type, firstPm = primaryFolder.placemarks[0];
  const surveyAlt = resolveAuthoritativeSurveyAltitudeM(waylineWaypoints, primaryFolder, globalAltitudeM);
  const hasDiscretePhotos = waylineWaypoints.length > 0 && importedTriggers.length === 0 &&
    waylineWaypoints.some((w) => w.actions.some((a) => a.type === 'takePhoto'));
  const fallbackWp = (msg: string) => { mission.type = 'waypoint'; warnings.push(msg); };
  const commonSurvey = {
    altitudeM: surveyAlt,
    frontOverlapPct: num(primaryFolder.orthoCameraOverlapH, 80), sideOverlapPct: num(primaryFolder.orthoCameraOverlapW, 70),
    gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -90,
    shootMode: (primaryFolder.shootType === 'distance' ? 'distance' : 'time') as 'time' | 'distance',
    ...(hasDiscretePhotos ? { hoverAtWaypoints: true } : {}),
  };

  if (mType === 'mapping2d' || mType === 'mapping3d') {
    const polygon = parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    if (polygon.length >= 3) {
      mission.areaParams = {
        ...commonSurvey, polygon,
        flightAngleDeg: num(primaryFolder.direction, 0), marginM: num(primaryFolder.margin, 0),
        elevationOptimize: num(primaryFolder.elevationOptimizeEnable, 0) === 1, obliqueMode: mType === 'mapping3d',
        obliqueGimbalPitchDeg: num(primaryFolder.inclinedGimbalPitch, -45),
        obliqueSpeedMs: num(primaryFolder.inclinedFlightSpeed, globalSpeedMs),
      };
    } else fallbackWp('Area template lacked polygon coordinates; imported as waypoint mission.');
  } else if (mType === 'mappingStrip') {
    const polyline = parseKmlCoordinatesList(firstPm?.lineStringCoordinates, false);
    if (polyline.length >= 2) {
      mission.stripParams = {
        ...commonSurvey, polyline,
        leftExtendM: num(primaryFolder.leftExtend, 50), rightExtendM: num(primaryFolder.rightExtend, 50),
        cuttingDistanceM: num(primaryFolder.cuttingDistance, 0), includeCenterLine: num(primaryFolder.includeCenterEnable, 0) === 1,
      };
    } else fallbackWp('Strip template lacked polyline coordinates; imported as waypoint mission.');
  } else if (mType === 'facade') {
    const baseline = firstPm?.lineStringCoordinates
      ? parseKmlCoordinatesList(firstPm.lineStringCoordinates, false)
      : parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    if (baseline.length >= 2) mission.facadeParams = inferFacadeParamsFromWaypoints(baseline, primaryFolder, waylineWaypoints, hasDiscretePhotos);
    else fallbackWp('Facade template lacked baseline; imported as waypoint mission.');
  } else if (mType === 'mappingPrism' || mType === 'mappingCylinder') {
    const footprint = parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    const center = parseKmlCoordinatesList(firstPm?.pointCoordinates, false)[0] ?? footprint[0] ?? takeoffPoint;
    const bottomHeightM = num(primaryFolder.bottomHeight, 15), topHeightM = num(primaryFolder.topHeight, 60);
    let maxWpAlt = topHeightM, hasFiniteAlts = false;
    const ringAltSet = new Set<number>();
    for (const w of waylineWaypoints) {
      if (!Number.isFinite(w.alt)) continue;
      if (!hasFiniteAlts || w.alt > maxWpAlt) maxWpAlt = w.alt;
      hasFiniteAlts = true;
      if (w.alt <= topHeightM + 0.5) ringAltSet.add(Number(w.alt.toFixed(2)));
    }
    const includeTopCap = hasFiniteAlts && maxWpAlt > topHeightM + 1;
    const layerIntervalM = ringAltSet.size >= 2 && topHeightM > bottomHeightM
      ? Number(((topHeightM - bottomHeightM) / (ringAltSet.size - 1)).toFixed(3)) : undefined;
    mission.solidParams = {
      shape: mType === 'mappingCylinder' ? 'cylinder' : 'prism',
      center: { lng: center.lng, lat: center.lat }, radiusM: num(primaryFolder.radius, 25),
      footprint: footprint.length >= 3 ? footprint : undefined,
      standoffDistanceM: num(primaryFolder.standoffDistance, 15), bottomHeightM, topHeightM,
      ...(layerIntervalM ? { layerIntervalM } : {}),
      frontOverlapPct: 75, sideOverlapPct: 70, clockwise: true,
      gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -15,
      includeTopCap, topCapAltitudeOffsetM: includeTopCap ? Number((maxWpAlt - topHeightM).toFixed(2)) : 15,
    };
  } else if (mType === 'targetDetection') {
    const route = parseKmlCoordinatesList(firstPm?.lineStringCoordinates, false);
    const polygon = parseKmlCoordinatesList(firstPm?.polygonCoordinates, true);
    const targetTypes = (primaryFolder.targetDetectionTypes ?? 'person,vehicle')
      .split(',').map((s) => s.trim()).filter(Boolean) as NonNullable<Mission['patrolParams']>['targetTypes'];
    mission.patrolParams = {
      mode: polygon.length >= 3 ? 'area' : 'route', route, polygon, altitudeM: surveyAlt,
      speedMs: waylineWaypoints[0]?.speedMs ?? globalSpeedMs,
      gimbalPitchDeg: waylineWaypoints[0]?.gimbalPitchDeg ?? -45,
      targetTypes, scanHoverSec: 2, captureOnDetect: true, recordVideo: true,
    };
  }
}

const LITERAL_USE_STRAIGHT_LINE_1 = '<wpml:useStraightLine>1</wpml:useStraightLine>';

function hasRealWaypointAction(pm: ParsedWpmlPlacemark): boolean {
  for (let i = 0; i < pm.actionGroups.length; i++) {
    const grp = pm.actionGroups[i];
    const tType = grp.actionTriggerType ?? '';
    if (tType === 'multipleDistance' || tType === 'multipleTiming') continue;
    for (let j = 0; j < grp.actions.length; j++) {
      if (grp.actions[j].func) return true;
    }
  }
  return false;
}

function canSkipWaylinesPlacemarksParse(parsedTemplate: ParsedWpmlRoot | null, waylinesWpml: string): boolean {
  if (!parsedTemplate || parsedTemplate.rootTag !== 'kml' || !parsedTemplate.hasDocument || parsedTemplate.folders.length !== 1) return false;
  const pf = parsedTemplate.folders[0];
  const firstFolder = waylinesWpml.indexOf('<Folder');
  const hasMultiWlFolder =
    (firstFolder !== -1 && waylinesWpml.indexOf('<Folder', firstFolder + 7) !== -1) ||
    waylinesWpml.includes(':Folder');
  if (
    (pf.templateType ?? 'waypoint') !== 'waypoint' || num(pf.facadeWaylineEnable, 0) === 1 ||
    pf.coordHeightMode === 'aboveGroundLevel' || pf.placemarks.length < 2 ||
    hasMultiWlFolder ||
    waylinesWpml.includes('<![CDATA[') || waylinesWpml.includes('&#') || waylinesWpml.includes('<!--') ||
    waylinesWpml.indexOf('<?', 5) !== -1 ||
    waylinesWpml.includes('waypointGimbalYawAngle') || waylinesWpml.includes('waypointPoiPoint') ||
    waylinesWpml.includes('multipleDistance') || waylinesWpml.includes('multipleTiming')
  ) return false;
  for (let slPos = waylinesWpml.indexOf('<wpml:useStraightLine'); slPos !== -1; slPos = waylinesWpml.indexOf('<wpml:useStraightLine', slPos + LITERAL_USE_STRAIGHT_LINE_1.length)) {
    if (!waylinesWpml.startsWith(LITERAL_USE_STRAIGHT_LINE_1, slPos)) return false;
  }
  const wlHasAg = /<wpml:actionGroup[ \t\r\n>]/.test(waylinesWpml) || waylinesWpml.includes('<wpml:actionActuatorFunc');
  for (let i = 0; i < pf.placemarks.length; i++) {
    const pm = pf.placemarks[i];
    if (
      !parseFirstKmlCoordScratch(pm.pointCoordinates) || pm.headingAngle === undefined ||
      (pm.gimbalPitchAngleDirect === undefined && pm.gimbalPitchAngle === undefined)
    ) return false;
    if ((wlHasAg || pm.actionGroups.length > 0) && !hasRealWaypointAction(pm)) return false;
  }
  return true;
}

const decodeXmlDocBytes = (bytes: Uint8Array): string =>
  utf8Decoder.decode(bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes);

/**
 * Parses a WPML 1.0.6 `.kmz` archive back into a canonical OpenWayline `Mission`.
 * Restores OpenWayline missions losslessly via KML `<ExtendedData>`, and cleanly
 * parses external third-party WPML 1.0.6 `.kmz` files lacking `<ExtendedData>`.
 */
export function parseKmzToMission(input: Uint8Array | ArrayBuffer): ParseKmzResult {
  const warnings: string[] = [];
  const entries = safeUnzipKmz(input instanceof Uint8Array ? input : new Uint8Array(input));
  const templateEntry = findStrictWpmlEntry(entries, 'template.kml');
  const waylinesEntry = findStrictWpmlEntry(entries, 'waylines.wpml');
  if (!templateEntry && !waylinesEntry) {
    throw new Error('Invalid WPML KMZ archive: neither wpmz/template.kml nor wpmz/waylines.wpml was found.');
  }
  const templateKml = templateEntry ? decodeXmlDocBytes(templateEntry.bytes) : '';
  const waylinesWpml = waylinesEntry ? decodeXmlDocBytes(waylinesEntry.bytes) : '';
  if (!templateEntry) warnings.push('Archive is missing wpmz/template.kml; reconstructed from waylines.wpml.');
  if (!waylinesEntry) warnings.push('Archive is missing wpmz/waylines.wpml; compiled from template.kml.');

  const tryRestoreExtended = (json: string): ParseKmzResult | null => {
    try {
      const mission = parseAndValidateExtendedMission(json);
      return { mission, templateKml, waylinesWpml, compiled: planMission(mission), warnings };
    } catch {
      warnings.push('Found openwayline:mission ExtendedData but failed JSON or schema validation; falling back to WPML XML reconstruction.');
      return null;
    }
  };

  if (templateEntry && templateKml.includes('openwayline:mission')) {
    const checkWf = (rawBytes: Uint8Array, label: string, ext: boolean) => {
      const res = validateWpmlBytesWellFormed(sanitizeUtf8BytesForXml10(rawBytes), ext);
      if (!res.ok) throw new Error(`Malformed XML in ${label}: ${res.error}`);
      return res;
    };
    const tplCheck = checkWf(templateEntry.bytes, 'wpmz/template.kml', true);
    const wlHasDoc = waylinesEntry ? checkWf(waylinesEntry.bytes, 'wpmz/waylines.wpml', false).hasKmlDocument : false;
    if (!tplCheck.hasKmlDocument && !wlHasDoc) throw new Error('Invalid WPML XML: missing <kml><Document> root structure.');
    if (tplCheck.hasKmlDocument && tplCheck.extendedMissionJson !== undefined) {
      const restored = tryRestoreExtended(tplCheck.extendedMissionJson);
      if (restored) return restored;
    }
  }

  const parsedTemplate = templateEntry ? parseValidatedWpmlBytes(templateEntry.bytes, 'wpmz/template.kml') : null;
  const parsedWaylines = waylinesEntry
    ? parseValidatedWpmlBytes(waylinesEntry.bytes, 'wpmz/waylines.wpml', canSkipWaylinesPlacemarksParse(parsedTemplate, waylinesWpml))
    : null;
  const tplDoc = parsedTemplate?.rootTag === 'kml' && parsedTemplate.hasDocument ? parsedTemplate : null;
  const wlDoc = parsedWaylines?.rootTag === 'kml' && parsedWaylines.hasDocument ? parsedWaylines : null;
  if (!tplDoc && !wlDoc) throw new Error('Invalid WPML XML: missing <kml><Document> root structure.');

  if (tplDoc?.extendedMissionJson !== undefined && !warnings.some((w) => w.includes('openwayline:mission'))) {
    const restored = tryRestoreExtended(tplDoc.extendedMissionJson);
    if (restored) return restored;
  }

  const doc = tplDoc ?? wlDoc!;
  const missionCfg = tplDoc && Object.keys(tplDoc.missionConfig).length > 0 ? tplDoc.missionConfig : (wlDoc?.missionConfig ?? doc.missionConfig);
  const drone = missionCfg.droneEnumValue !== undefined
    ? findDroneByWpmlEnum(
        num(missionCfg.droneEnumValue, 0), num(missionCfg.droneSubEnumValue, 0),
        missionCfg.payloadEnumValue !== undefined ? num(missionCfg.payloadEnumValue, 0) : undefined,
      )
    : getDroneProfile('generic');

  const tplFolders = tplDoc?.folders ?? [], wlFolders = wlDoc?.folders ?? [];
  const primaryFolder = tplFolders[0] ?? wlFolders[0] ?? EMPTY_PARSED_FOLDER;
  const primaryWlFolder = wlFolders[0] ?? EMPTY_PARSED_FOLDER;
  if (wlFolders.length > 1) {
    const execModes = new Set<string>();
    for (const f of wlFolders) if (f.executeHeightMode) execModes.add(f.executeHeightMode);
    if (execModes.size > 1) {
      warnings.push(`Multi-folder waylines.wpml mixes different executeHeightMode values (${[...execModes].join(', ')}); using first folder mode.`);
    }
  }
  let rawTemplateType = primaryFolder.templateType ?? 'waypoint';
  if (rawTemplateType === 'mapping2d' && num(primaryFolder.facadeWaylineEnable, 0) === 1) rawTemplateType = 'facade';
  const initialType: MissionType =
    rawTemplateType !== 'surfaceInspect' && VALID_MISSION_TYPES.has(rawTemplateType as MissionType)
      ? (rawTemplateType as MissionType) : 'waypoint';

  const toHM = (raw: string | undefined): HeightMode | undefined =>
    raw && VALID_HEIGHT_MODES.has(raw as HeightMode) ? (raw as HeightMode) : undefined;
  const globalSpeedMs = num(primaryFolder.autoFlightSpeed, drone.flight.defaultSpeedMs);
  const globalAltitudeM = num(primaryFolder.globalHeight ?? primaryFolder.globalShootHeight, 60);
  const globalTurnMode: WaypointTurnMode =
    (primaryFolder.globalWaypointTurnMode as WaypointTurnMode | undefined) ?? 'toPointAndStopWithDiscontinuityCurvature';

  const tplParsed = parseWaypointsFromFolders(tplFolders, globalSpeedMs, globalTurnMode);
  const wlParsed = parseWaypointsFromFolders(wlFolders, globalSpeedMs, globalTurnMode);
  const importedTriggers = wlParsed.actionTriggers.length > 0 ? wlParsed.actionTriggers : tplParsed.actionTriggers;
  const reconciled = reconcileImportedWaypoints(
    tplParsed.waypoints, wlParsed.waypoints,
    toHM(primaryFolder.coordHeightMode), toHM(primaryWlFolder.executeHeightMode ?? primaryFolder.executeHeightMode),
    initialType, warnings,
  );
  const waylineWaypoints = reconciled.waypoints;
  const takeoffPoint: GeoPoint3D = parseLatLngAltTriplet(missionCfg.takeOffRefPoint) ?? {
    lng: waylineWaypoints[0]?.lng ?? 0, lat: waylineWaypoints[0]?.lat ?? 0, alt: 0,
  };
  const config: MissionGlobalConfig = {
    takeoffPoint, heightMode: reconciled.heightMode, globalAltitudeM, globalSpeedMs,
    takeoffSecurityHeightM: num(missionCfg.takeOffSecurityHeight, 20),
    transitionalSpeedMs: num(missionCfg.globalTransitionalSpeed, 10),
    flyToWaylineMode: (missionCfg.flyToWaylineMode as FlyToWaylineMode | undefined) ?? 'safely',
    finishAction: (missionCfg.finishAction as FinishAction | undefined) ?? 'goHome',
    exitOnRcLost: (missionCfg.exitOnRCLost as RcLostAction | undefined) ?? 'executeLostAction',
    executeRcLostAction: (missionCfg.executeRCLostAction as ExitOnRcLostAction | undefined) ?? 'goBack',
    globalHeadingMode: 'followWayline', globalTurnMode,
    gimbalPitchMode: (primaryFolder.gimbalPitchMode as GimbalPitchMode | undefined) ?? 'usePointSetting',
    autoRthAltitudeM: num(missionCfg.globalRTHHeight, 100),
  };

  const nowIso = new Date().toISOString();
  const createIso = doc.createTime !== undefined ? safeIsoFromUnixMs(doc.createTime, nowIso) : nowIso;
  const updateIso = doc.updateTime !== undefined ? safeIsoFromUnixMs(doc.updateTime, createIso) : createIso;
  const docName = typeof doc.name === 'string' && doc.name.trim().length > 0 ? doc.name.trim() : undefined;
  const mission: Mission = {
    id: `imported_${Date.now()}`,
    name: docName ?? (doc.author ? `Imported WPML (${reconciled.missionType})` : 'Imported Mission'),
    type: reconciled.missionType, droneId: drone.id,
    createdAt: createIso, updatedAt: updateIso, author: doc.author || 'Imported',
    config, waypoints: waylineWaypoints,
  };

  populateTemplateParams(mission, primaryFolder, waylineWaypoints, importedTriggers, globalAltitudeM, globalSpeedMs, takeoffPoint, warnings);
  if (mission.type === 'waypoint' && importedTriggers.length > 0) mission.actionTriggers = importedTriggers;

  const compiled = planMission(mission);
  if ((!compiled.actionTriggers || compiled.actionTriggers.length === 0) && importedTriggers.length > 0 && compiled.waypoints.length > 0) {
    compiled.actionTriggers = importedTriggers;
    compiled.stats = computeFlightStats(mission, compiled.waypoints, compiled.drone, undefined, importedTriggers);
  }
  return { mission, templateKml, waylinesWpml, compiled, warnings };
}
