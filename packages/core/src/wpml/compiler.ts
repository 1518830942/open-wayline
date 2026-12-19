import { computeAltitudeForGsd } from '../fov.js';
import {
  MIN_CONSECUTIVE_WP_SPACING_M, haversineDistanceM, isValidWgs84Coord, normalizeSignedAngleDeg,
} from '../geodesy.js';
import { planMission } from '../planners/index.js';
import type {
  CompileKmzOptions, CompileKmzResult, CompiledWayline, DroneProfile, GeoPoint2D,
  HeightMode, Mission, SegmentActionTrigger, Waypoint, WaypointAction,
  WaypointHeadingMode, WaypointTurnMode,
} from '../types.js';
import { evaluateCompiledWaylinesCompliance } from './djiCompliance.js';
import { hasIllegalXml10Chars, utf8Encoder } from './fastXml.js';
import { fastZipKmz } from './fastZip.js';

type ExecHeightMode = 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface';
type TagEntry = [string, string | number] | false | null | undefined;

const STOP_DISCONT: WaypointTurnMode = 'toPointAndStopWithDiscontinuityCurvature';
const CURVED_TURN_MODES = new Set<WaypointTurnMode>(['coordinateTurn', 'toPointAndPassWithContinuityCurvature']);
const OFFICIAL_TEMPLATE_TYPES = new Set(['waypoint', 'mapping2d', 'mapping3d', 'mappingStrip']);
// eslint-disable-next-line no-control-regex
const ILLEGAL_XML10_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// eslint-disable-next-line no-control-regex
const NEEDS_XML_ESCAPE_RE = /[&<>"'\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF\uD800-\uDFFF]/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const isAsciiXmlWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;
export const stripIllegalXml10Chars = (str: string): string =>
  hasIllegalXml10Chars(str) ? str.replace(ILLEGAL_XML10_CHARS_RE, '') : str;
export function normalizeWpmlToken(raw: unknown): string {
  const cleaned = stripIllegalXml10Chars(raw == null ? '' : String(raw));
  let start = 0;
  let end = cleaned.length;
  while (start < end && isAsciiXmlWs(cleaned.charCodeAt(start))) start += 1;
  while (end > start && isAsciiXmlWs(cleaned.charCodeAt(end - 1))) end -= 1;
  return start === 0 && end === cleaned.length ? cleaned : cleaned.slice(start, end);
}
export const safeNum = (val: number | undefined, fallback: number): number =>
  val !== undefined && Number.isFinite(val) ? val : fallback;
export const safeInt = (val: number | undefined, fallback: number): number =>
  val !== undefined && Number.isFinite(val) ? Math.round(val) : fallback;
export const clampSpeedForWpml = (rawSpeed: number | undefined, fallback: number, drone: DroneProfile): number =>
  clamp(safeNum(rawSpeed, fallback), 1.0, drone.flight.maxHorizontalSpeedMs);

function escapeXml(raw: unknown): string {
  const str = raw == null ? '' : String(raw);
  if (!NEEDS_XML_ESCAPE_RE.test(str)) return str;
  return stripIllegalXml10Chars(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function computeZoomFocalParam(action: WaypointAction, drone: DroneProfile): { focalVal: number; useFactor: boolean } {
  const maxZoom = Math.max(1, drone.camera.maxZoom);
  if (action.useFocalFactor) return { focalVal: clamp(safeNum(action.zoomRatio, 1), 1, maxZoom), useFactor: true };
  const minF = drone.camera.focalLengthMm;
  const raw = action.focalLengthMm !== undefined
    ? safeNum(action.focalLengthMm, minF)
    : minF * Math.max(1, safeNum(action.zoomRatio, 1));
  return { focalVal: clamp(raw, minF, minF * maxZoom), useFactor: false };
}

function fmtCoord(lng: number, lat: number): string {
  if (!isValidWgs84Coord(lng, lat)) {
    throw new Error(`Invalid WGS84 coordinate in mission output: lng=${String(lng)}, lat=${String(lat)}`);
  }
  return `${lng.toFixed(7)},${lat.toFixed(7)}`;
}

const fmtAngle2 = (deg: number | undefined): string =>
  deg === undefined || deg === 0 ? '0.00' : normalizeSignedAngleDeg(safeNum(deg, 0)).toFixed(2);

function fmtPitch2(val: number | undefined, fallback: -45 | 0): string {
  if (val === -90) return '-90.00';
  if (val === -45) return '-45.00';
  if (val === undefined) return fallback === -45 ? '-45.00' : '0.00';
  return val === 0 ? '0.00' : safeNum(val, fallback).toFixed(2);
}

function wpmlLines(indent: string, entries: ReadonlyArray<TagEntry>): string {
  let out = '';
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    const line = `${indent}<wpml:${e[0]}>${e[1]}</wpml:${e[0]}>`;
    out = out.length === 0 ? line : `${out}\n${line}`;
  }
  return out;
}

const wpmlBlock = (indent: string, tag: string, entries: ReadonlyArray<TagEntry>): string =>
  `${indent}<wpml:${tag}>\n${wpmlLines(`${indent}  `, entries)}\n${indent}</wpml:${tag}>`;

function overlapBlock(frontPct: number | undefined, sidePct: number | undefined, defaultFront: number, inclined = false): string {
  const h = Math.round(safeNum(frontPct, defaultFront)), w = Math.round(safeNum(sidePct, 70));
  return wpmlBlock('      ', 'overlap', [
    ['orthoCameraOverlapH', h], ['orthoCameraOverlapW', w],
    inclined ? ['inclinedCameraOverlapH', h] : false,
    inclined ? ['inclinedCameraOverlapW', w] : false,
  ]);
}

const validGeoPts = (pts: GeoPoint2D[] | undefined): GeoPoint2D[] =>
  pts ? pts.filter((p) => p && isValidWgs84Coord(p.lng, p.lat)) : [];
const fmtKmlCoords3 = (pts: GeoPoint2D[]): string => pts.map((p) => `${fmtCoord(p.lng, p.lat)},0`).join('\n            ');
const kmlPlacemark = (geomXml: string): string => `      <Placemark>\n        ${geomXml}\n      </Placemark>`;

function kmlPolygonXml(ring: GeoPoint2D[]): string {
  const valid = validGeoPts(ring);
  const closed =
    valid.length > 0 && (valid[0].lng !== valid[valid.length - 1].lng || valid[0].lat !== valid[valid.length - 1].lat)
      ? [...valid, valid[0]] : valid;
  return (
    `<Polygon>\n          <outerBoundaryIs>\n            <LinearRing>\n` +
    `              <coordinates>\n            ${fmtKmlCoords3(closed)}\n              </coordinates>\n` +
    `            </LinearRing>\n          </outerBoundaryIs>\n        </Polygon>`
  );
}

const kmlLineStringXml = (line: GeoPoint2D[]): string =>
  `<LineString>\n          <coordinates>\n            ${fmtKmlCoords3(validGeoPts(line))}\n          </coordinates>\n        </LineString>`;

const wrapKmlDocument = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">\n` +
  `  <Document>\n${body}\n  </Document>\n</kml>\n`;

interface PlacemarkRenderCtx {
  drone: DroneProfile; autoSpeed: number; autoSpeedStr: string;
  globalHeadingMode: WaypointHeadingMode; globalHeadingEsc: string;
  globalTurnMode: WaypointTurnMode; globalTurnEsc: string;
}

/** Shared waypoint `<Placemark>` renderer used by both `template.kml` and `waylines.wpml`. */
function renderWaypointPlacemark(
  wp: Waypoint, idx: number, coordStr: string, agXml: string, ctx: PlacemarkRenderCtx,
  mode: { kind: 'template'; effectiveHeightM: number } | { kind: 'wayline'; execHeightMode: ExecHeightMode },
): string {
  const spd = clampSpeedForWpml(wp.speedMs, ctx.autoSpeed, ctx.drone);
  const spdStr = spd === ctx.autoSpeed ? ctx.autoSpeedStr : spd.toFixed(2);
  const hMode = wp.headingMode ?? ctx.globalHeadingMode;
  const hModeEsc = hMode === ctx.globalHeadingMode ? ctx.globalHeadingEsc : escapeXml(hMode);
  const tMode = wp.turnMode ?? ctx.globalTurnMode;
  const tModeEsc = tMode === ctx.globalTurnMode ? ctx.globalTurnEsc : escapeXml(tMode);
  const damp = safeNum(wp.turnDampingDistM, 0);
  const p = wp.poiPoint;
  const poi = p && isValidWgs84Coord(p.lng, p.lat)
    ? `\n          <wpml:waypointPoiPoint>${p.lat.toFixed(7)},${p.lng.toFixed(7)},${safeNum(p.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
    : '';
  const headingXml = `        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${hModeEsc}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${fmtAngle2(wp.headingDeg)}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poi}
        </wpml:waypointHeadingParam>`;
  const turnBlock = () => `        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${tModeEsc}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${damp === 0 ? '0.00' : damp.toFixed(2)}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>`;

  let body: string;
  if (mode.kind === 'template') {
    const altStr = wp.alt.toFixed(2);
    const ellipStr = wp.ellipsoidAlt === undefined || wp.ellipsoidAlt === wp.alt ? altStr : safeNum(wp.ellipsoidAlt, 0).toFixed(2);
    const useGlobalTurn = tMode === ctx.globalTurnMode && damp === 0 ? 1 : 0;
    body = `        <wpml:ellipsoidHeight>${ellipStr}</wpml:ellipsoidHeight>
        <wpml:height>${altStr}</wpml:height>
        <wpml:useGlobalHeight>${Math.abs(wp.alt - mode.effectiveHeightM) < 0.01 ? 1 : 0}</wpml:useGlobalHeight>
        <wpml:useGlobalSpeed>${wp.useGlobalSpeed === false ? 0 : 1}</wpml:useGlobalSpeed>
        <wpml:waypointSpeed>${spdStr}</wpml:waypointSpeed>
        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>
${headingXml}
        <wpml:useGlobalTurnParam>${useGlobalTurn}</wpml:useGlobalTurnParam>${useGlobalTurn === 0 ? `\n${turnBlock()}` : ''}
        <wpml:gimbalPitchAngle>${fmtPitch2(wp.gimbalPitchDeg, -45)}</wpml:gimbalPitchAngle>`;
  } else {
    const execH = resolveExecuteHeightValue(wp, mode.execHeightMode);
    const gimbalXml = wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined
      ? `\n        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>${fmtPitch2(wp.gimbalPitchDeg, 0)}</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>${fmtAngle2(wp.gimbalYawDeg)}</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>`
      : '';
    body = `        <wpml:executeHeight>${execH.toFixed(2)}</wpml:executeHeight>
        <wpml:waypointSpeed>${spdStr}</wpml:waypointSpeed>
${headingXml}
${turnBlock()}
        <wpml:useStraightLine>${wp.useStraightLine === false ? 0 : 1}</wpml:useStraightLine>
        <wpml:isRisky>0</wpml:isRisky>${gimbalXml}`;
  }

  return `      <Placemark>
        <Point>
          <coordinates>${coordStr}</coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
${body}${agXml ? `\n${agXml}` : ''}
      </Placemark>`;
}

function toWpmlActionUuid(seed: string): string {
  if (UUID_REGEX.test(seed)) return seed.toLowerCase();
  const h = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    for (let k = 0; k < 4; k++) { h[k] ^= (ch + i * 31 + k * 17) & 0xff; h[k] = Math.imul(h[k], 0x01000193) >>> 0; }
  }
  const bytes = new Uint8Array(16);
  for (let k = 0; k < 4; k++) {
    bytes[k * 4] = (h[k] >>> 24) & 0xff; bytes[k * 4 + 1] = (h[k] >>> 16) & 0xff;
    bytes[k * 4 + 2] = (h[k] >>> 8) & 0xff; bytes[k * 4 + 3] = h[k] & 0xff;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function assertValidCompiledWaypoints(waypoints: Waypoint[]): void {
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      throw new Error(
        `Cannot compile KMZ: waypoint #${i + 1} has invalid coordinates or altitude ` +
          `(lng=${String(wp.lng)}, lat=${String(wp.lat)}, alt=${String(wp.alt)}).`,
      );
    }
  }
}

function resolveExecuteHeightMode(heightMode: HeightMode, hasDemSamples: boolean): ExecHeightMode {
  if (heightMode === 'EGM96' || heightMode === 'WGS84') return 'WGS84';
  if (heightMode === 'aboveGroundLevel') return hasDemSamples ? 'WGS84' : 'relativeToStartPoint';
  return heightMode === 'realTimeFollowSurface' ? 'realTimeFollowSurface' : 'relativeToStartPoint';
}

export function resolveExecuteHeightValue(wp: Waypoint, executeHeightMode: ExecHeightMode): number {
  const raw = executeHeightMode === 'WGS84' ? safeNum(wp.ellipsoidAlt ?? wp.alt, 0) : safeNum(wp.alt, 0);
  if (!Number.isFinite(raw)) return 0;
  return Math.abs(raw) < 1e15 ? Math.round(raw * 100) / 100 : Number(raw.toFixed(2));
}

const dist3dBetween = (a: Waypoint, b: Waypoint, mode: ExecHeightMode): number =>
  Math.hypot(haversineDistanceM(a, b), resolveExecuteHeightValue(b, mode) - resolveExecuteHeightValue(a, mode));

function countSliceDistinctWaypoints(sliceWps: Waypoint[], mode: ExecHeightMode): number {
  let last: Waypoint | null = null, count = 0;
  for (const wp of sliceWps) {
    if (!last || dist3dBetween(last, wp, mode) >= MIN_CONSECUTIVE_WP_SPACING_M) { last = wp; count += 1; }
  }
  return count;
}

export interface PreparedFolderWaypoints {
  waypoints: Waypoint[];
  segLens: Float64Array;
  triggersByStartLocal: Map<number, SegmentActionTrigger[]>;
  coordStrs?: string[];
  actionGroupDrone?: DroneProfile;
  actionGroupXmls?: string[];
}

/**
 * Enforces real-DJI flight-controller kinematic invariants on a single `<Folder>`:
 * >=0.6m 3D dedup, first/last stop turns, damping bounds & pairwise sum < segLen,
 * towardPOI guard, gimbalEvenlyRotate placement, and local continuous trigger remapping.
 */
function prepareDjiFolderWaypoints(
  sliceWps: Waypoint[], globalStartIdx: number, folderTriggers: SegmentActionTrigger[],
  mission: Mission, drone: DroneProfile, executeHeightMode: ExecHeightMode, warnings: string[],
): PreparedFolderWaypoints {
  if (sliceWps.length === 0) return { waypoints: [], segLens: new Float64Array(0), triggersByStartLocal: new Map() };
  const setStop = (w: Waypoint) => { w.turnMode = STOP_DISCONT; w.turnDampingDistM = 0; };

  const kept: Waypoint[] = [], oldToNew = new Int32Array(sliceWps.length);
  let prevShared = true;
  for (let i = 0; i < sliceWps.length; i++) {
    const wp = sliceWps[i];
    if (kept.length === 0 || dist3dBetween(kept[kept.length - 1], wp, executeHeightMode) >= MIN_CONSECUTIVE_WP_SPACING_M) {
      oldToNew[i] = kept.length; prevShared = true; kept.push({ ...wp });
    } else {
      const prev = kept[kept.length - 1];
      if (wp.actions.length > 0) {
        if (prevShared) { prev.actions = prev.actions.map((a) => ({ ...a })); prevShared = false; }
        prev.actions.push(...wp.actions.map((a) => ({ ...a })));
      }
      oldToNew[i] = kept.length - 1;
    }
  }

  const n = kept.length, segLens = new Float64Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i++) segLens[i] = dist3dBetween(kept[i], kept[i + 1], executeHeightMode);

  const { globalTurnMode, globalHeadingMode, globalSpeedMs } = mission.config;
  const globalSpd = clampSpeedForWpml(globalSpeedMs, drone.flight.defaultSpeedMs, drone);

  for (let i = 0; i < n; i++) {
    const wp = kept[i];
    wp.speedMs = clampSpeedForWpml(wp.speedMs, globalSpd, drone);
    const rawHMode = normalizeWpmlToken(wp.headingMode ?? globalHeadingMode);
    if (rawHMode === 'towardPOI' || rawHMode === 'towardsPOI') {
      if (!wp.poiPoint || !isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat) || !Number.isFinite(wp.poiPoint.alt)) {
        wp.headingMode = 'followWayline';
        warnings.push(`Waypoint #${globalStartIdx + i + 1} used headingMode="${rawHMode}" without valid poiPoint; fell back to followWayline.`);
      } else wp.headingMode = 'towardPOI';
    } else wp.headingMode = (rawHMode as WaypointHeadingMode) || 'followWayline';

    if (i === 0 || i === n - 1) { setStop(wp); continue; }
    const reqTurn = normalizeWpmlToken(wp.turnMode ?? globalTurnMode) as WaypointTurnMode;
    if (CURVED_TURN_MODES.has(reqTurn)) {
      const minAdj = Math.min(segLens[i - 1], segLens[i]), maxDamp = Math.min(5.0, 0.45 * minAdj);
      if (minAdj < 1.0 || maxDamp < 0.2) setStop(wp);
      else {
        const reqDamp = wp.turnDampingDistM && Number.isFinite(wp.turnDampingDistM) && wp.turnDampingDistM > 0
          ? wp.turnDampingDistM : Math.min(2.0, maxDamp);
        wp.turnMode = reqTurn; wp.turnDampingDistM = Number(clamp(reqDamp, 0.2, maxDamp).toFixed(2));
      }
    } else { wp.turnMode = reqTurn; wp.turnDampingDistM = 0; }
  }

  for (let i = 0; i < n - 1; i++) {
    const a = kept[i], b = kept[i + 1], dA = a.turnDampingDistM ?? 0, dB = b.turnDampingDistM ?? 0;
    if (dA + dB >= segLens[i] && dA + dB > 0) {
      const cap = Math.max(0, segLens[i] * 0.45);
      if (cap < 0.2) { if (dA > 0) setStop(a); if (dB > 0) setStop(b); }
      else { if (dA > cap) a.turnDampingDistM = Number(cap.toFixed(2)); if (dB > cap) b.turnDampingDistM = Number(cap.toFixed(2)); }
    }
  }

  if (n === 1 && kept[0].actions.some((a) => normalizeWpmlToken(a.type) === 'gimbalEvenlyRotate')) {
    kept[0].actions = kept[0].actions.map((a) => (normalizeWpmlToken(a.type) === 'gimbalEvenlyRotate' ? { ...a, type: 'gimbalRotate' } : a));
    warnings.push('Single-waypoint mission converted gimbalEvenlyRotate to gimbalRotate (betweenAdjacentPoints requires >= 2 waypoints).');
  } else if (n >= 2 && kept[n - 1].actions.some((a) => normalizeWpmlToken(a.type) === 'gimbalEvenlyRotate')) {
    const lastBetween: WaypointAction[] = [], lastKeep: WaypointAction[] = [];
    for (const act of kept[n - 1].actions) (normalizeWpmlToken(act.type) === 'gimbalEvenlyRotate' ? lastBetween : lastKeep).push(act);
    kept[n - 1].actions = lastKeep;
    kept[n - 2].actions = [...kept[n - 2].actions, ...lastBetween];
  }

  const triggersByStartLocal = new Map<number, SegmentActionTrigger[]>();
  for (const trig of folderTriggers) {
    const rStart = trig.startIndex - globalStartIdx, rEnd = trig.endIndex - globalStartIdx;
    if (rStart < 0 || rEnd < 0 || rStart >= sliceWps.length || rEnd >= sliceWps.length) continue;
    const newStart = oldToNew[rStart], newEnd = oldToNew[rEnd];
    if (newEnd <= newStart) continue;
    const arr = triggersByStartLocal.get(newStart) ?? [];
    arr.push({ ...trig, startIndex: newStart, endIndex: newEnd, triggerParam: Math.max(0.1, safeNum(trig.triggerParam, 5)) });
    triggersByStartLocal.set(newStart, arr);
  }
  return { waypoints: kept, segLens, triggersByStartLocal };
}

function renderMissionConfigXml(mission: Mission, drone: DroneProfile): string {
  const c = mission.config, globalAlt = safeNum(c.globalAltitudeM, 60);
  const rthH = clamp(safeNum(c.autoRthAltitudeM, Math.max(50, Math.round(globalAlt + 20))), 20, 1500);
  const secH = clamp(safeNum(c.takeoffSecurityHeightM, 20), 1.2, 1500);
  const transSpd = clamp(safeNum(c.transitionalSpeedMs, 10), 1.0, 15.0);
  const tk = c.takeoffPoint;
  const fields = wpmlLines('      ', [
    ['flyToWaylineMode', escapeXml(normalizeWpmlToken(c.flyToWaylineMode))],
    ['finishAction', escapeXml(normalizeWpmlToken(c.finishAction))],
    ['exitOnRCLost', escapeXml(normalizeWpmlToken(c.exitOnRcLost))],
    ['executeRCLostAction', escapeXml(normalizeWpmlToken(c.executeRcLostAction))],
    ['takeOffSecurityHeight', secH.toFixed(2)],
    tk && isValidWgs84Coord(tk.lng, tk.lat)
      ? ['takeOffRefPoint', `${tk.lat.toFixed(7)},${tk.lng.toFixed(7)},${safeNum(tk.alt, 0).toFixed(2)}`]
      : false,
    ['globalTransitionalSpeed', transSpd.toFixed(2)], ['globalRTHHeight', rthH.toFixed(2)],
  ]);
  const droneInfo = wpmlBlock('      ', 'droneInfo', [
    ['droneEnumValue', safeInt(drone.droneEnumValue, 0)], ['droneSubEnumValue', safeInt(drone.droneSubEnumValue, 0)],
  ]);
  const payloadInfo = wpmlBlock('      ', 'payloadInfo', [
    ['payloadEnumValue', safeInt(drone.payloadEnumValue, 0)],
    ['payloadSubEnumValue', safeInt(drone.payloadSubEnumValue, 0)],
    ['payloadPositionIndex', safeInt(drone.payloadPositionIndex, 0)],
  ]);
  return `    <wpml:missionConfig>\n${fields}\n${droneInfo}\n${payloadInfo}\n    </wpml:missionConfig>`;
}

function getActionParamEntries(action: WaypointAction, actionType: string, actionId: number, drone: DroneProfile): TagEntry[] {
  const posIdx = safeInt(drone.payloadPositionIndex, 0);
  const lens = escapeXml(action.payloadLensIndex ?? drone.camera.defaultImageFormat ?? 'wide');
  const pos: TagEntry = ['payloadPositionIndex', posIdx];
  const commonLens: TagEntry[] = [['payloadLensIndex', lens], ['useGlobalPayloadLensIndex', action.useGlobalPayloadLensIndex === false ? 0 : 1]];

  switch (actionType) {
    case 'takePhoto':
    case 'startRecord':
      return [pos, action.fileSuffix ? ['fileSuffix', escapeXml(action.fileSuffix)] : false, ...commonLens];
    case 'stopRecord': return [pos, ['payloadLensIndex', lens]];
    case 'gimbalRotate':
      return [
        ['gimbalHeadingYawBase', 'north'], ['gimbalRotateMode', 'absoluteAngle'],
        ['gimbalPitchRotateEnable', action.gimbalPitchDeg !== undefined ? 1 : 0],
        ['gimbalPitchRotateAngle', safeNum(action.gimbalPitchDeg, 0).toFixed(2)],
        ['gimbalRollRotateEnable', action.gimbalRollDeg !== undefined ? 1 : 0],
        ['gimbalRollRotateAngle', safeNum(action.gimbalRollDeg, 0).toFixed(2)],
        ['gimbalYawRotateEnable', action.gimbalYawDeg !== undefined ? 1 : 0],
        ['gimbalYawRotateAngle', normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0)).toFixed(2)],
        ['gimbalRotateTimeEnable', 0], ['gimbalRotateTime', 0], pos,
      ];
    case 'gimbalEvenlyRotate':
      return [
        ['gimbalPitchRotateAngle', safeNum(action.gimbalPitchDeg, 0).toFixed(2)],
        ['gimbalRollRotateAngle', safeNum(action.gimbalRollDeg, 0).toFixed(2)], pos,
      ];
    case 'zoom': {
      const { focalVal, useFactor } = computeZoomFocalParam(action, drone);
      return [['focalLength', focalVal.toFixed(2)], ['isUseFocalFactor', useFactor ? 1 : 0], pos];
    }
    case 'hover': return [['hoverTime', Math.max(0.5, safeNum(action.hoverTimeSec, 2)).toFixed(1)]];
    case 'rotateYaw':
      return [['aircraftHeading', normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, 0)).toFixed(2)], ['aircraftPathMode', 'clockwise']];
    case 'orientedShoot':
    case 'accurateShoot': {
      const yaw = normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0)), minF = drone.camera.focalLengthMm;
      const rawFocal = action.focalLengthMm !== undefined
        ? safeNum(action.focalLengthMm, minF)
        : minF * Math.max(1, safeNum(action.zoomRatio, 1));
      const focal = clamp(rawFocal, minF, minF * Math.max(1, drone.camera.maxZoom));
      const uuid = toWpmlActionUuid(action.id || `oriented_${actionId}`);
      const suffix = typeof action.fileSuffix === 'string' && action.fileSuffix ? action.fileSuffix : uuid;
      const filePath = `${suffix.replace(/[^a-zA-Z0-9._-]/g, '_')}.jpg`;
      return [
        ['gimbalPitchRotateAngle', safeNum(action.gimbalPitchDeg, -45).toFixed(2)], ['gimbalYawRotateAngle', yaw.toFixed(2)],
        ['focusX', safeNum(action.focusX, 0)], ['focusY', safeNum(action.focusY, 0)],
        ['focusRegionWidth', 0], ['focusRegionHeight', 0], ['focalLength', focal.toFixed(2)],
        ['aircraftHeading', normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, yaw)).toFixed(2)],
        ['accurateFrameValid', 0], ['targetAngle', 0], ['actionUUID', escapeXml(uuid)],
        ['imageWidth', Math.max(1, safeInt(action.imageWidthPx, safeInt(drone.camera.imageWidthPx, 4000)))],
        ['imageHeight', Math.max(1, safeInt(action.imageHeightPx, safeInt(drone.camera.imageHeightPx, 3000)))],
        ['AFPos', safeInt(action.afPos, 0)], ['gimbalPort', posIdx], ['orientedCameraType', safeInt(drone.payloadEnumValue, 0)],
        ['orientedFilePath', escapeXml(filePath)], ['orientedFileMD5', '00000000000000000000000000000000'],
        ['orientedFileSize', 0], ['orientedPhotoMode', escapeXml(action.orientedPhotoMode ?? 'normalPhoto')],
        action.fileSuffix ? ['fileSuffix', escapeXml(action.fileSuffix)] : false, pos,
      ];
    }
    case 'panoShot': return [pos, ['panoShotSubMode', escapeXml(action.panoMode ?? 'panoShot_360')], ...commonLens];
    case 'customDirName': return [pos, ['directoryName', escapeXml(action.directoryName ?? 'openwayline')]];
    case 'focus': return [['isPointFocus', 1], ['focusX', safeNum(action.focusX, 0.5)], ['focusY', safeNum(action.focusY, 0.5)], pos];
    case 'recordPointCloud': return [pos, ['recordPointCloudOperate', 'startRecord']];
    default: return [];
  }
}

function renderSingleActionGroupXml(
  actions: WaypointAction[], filterBetween: -1 | 0 | 1, groupId: number, startIdx: number, endIdx: number,
  triggerType: 'reachPoint' | 'betweenAdjacentPoints' | 'multipleDistance' | 'multipleTiming',
  drone: DroneProfile, triggerParam?: number,
): string {
  let renderedActions = '', actionIdx = 0;
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    const actType = normalizeWpmlToken(act.type);
    if ((filterBetween === 0 && actType === 'gimbalEvenlyRotate') || (filterBetween === 1 && actType !== 'gimbalEvenlyRotate')) continue;
    const paramBody = wpmlLines('              ', getActionParamEntries(act, actType, actionIdx, drone));
    const xml = `          <wpml:action>\n            <wpml:actionId>${actionIdx}</wpml:actionId>\n` +
      `            <wpml:actionActuatorFunc>${escapeXml(actType)}</wpml:actionActuatorFunc>\n` +
      `            <wpml:actionActuatorFuncParam>\n${paramBody}\n            </wpml:actionActuatorFuncParam>\n          </wpml:action>`;
    renderedActions = actionIdx === 0 ? xml : `${renderedActions}\n${xml}`;
    actionIdx++;
  }
  if (actionIdx === 0) return '';
  const normTrig = normalizeWpmlToken(triggerType);
  const trigEntries: TagEntry[] = [
    ['actionTriggerType', escapeXml(normTrig)],
    triggerParam !== undefined && (normTrig === 'multipleDistance' || normTrig === 'multipleTiming')
      ? ['actionTriggerParam', Math.max(0.1, safeNum(triggerParam, 5)).toFixed(2)]
      : false,
  ];
  return `        <wpml:actionGroup>\n${wpmlLines('          ', [
    ['actionGroupId', groupId], ['actionGroupStartIndex', startIdx],
    ['actionGroupEndIndex', endIdx], ['actionGroupMode', 'sequence'],
  ])}\n${wpmlBlock('          ', 'actionTrigger', trigEntries)}\n${renderedActions}\n        </wpml:actionGroup>`;
}

function renderActionGroupsForWaypoint(
  actions: WaypointAction[], continuousTriggers: SegmentActionTrigger[] | undefined,
  nextGroupId: () => number, wpLocalIndex: number, totalInFolder: number, drone: DroneProfile,
): string {
  let reachCount = 0, betweenCount = 0;
  for (const a of actions) if (normalizeWpmlToken(a.type) === 'gimbalEvenlyRotate') betweenCount++; else reachCount++;
  let out = '';
  const append = (block: string) => { if (block.length > 0) out = out.length > 0 ? `${out}\n${block}` : block; };
  if (reachCount > 0) {
    append(renderSingleActionGroupXml(actions, betweenCount === 0 ? -1 : 0, nextGroupId(), wpLocalIndex, wpLocalIndex, 'reachPoint', drone));
  }
  if (betweenCount > 0) {
    const start = wpLocalIndex + 1 < totalInFolder || totalInFolder < 2 ? wpLocalIndex : wpLocalIndex - 1;
    const end = wpLocalIndex + 1 < totalInFolder ? wpLocalIndex + 1 : wpLocalIndex;
    const trig = totalInFolder >= 2 ? 'betweenAdjacentPoints' : 'reachPoint';
    append(renderSingleActionGroupXml(actions, reachCount === 0 ? -1 : 1, nextGroupId(), start, end, trig, drone));
  }
  if (continuousTriggers) {
    for (const t of continuousTriggers) {
      if (t.endIndex > t.startIndex && t.triggerParam > 0) {
        append(renderSingleActionGroupXml([t.action], -1, nextGroupId(), t.startIndex, t.endIndex, t.triggerType, drone, t.triggerParam));
      }
    }
  }
  return out;
}

function getPreparedCoordStrs(prepared: PreparedFolderWaypoints): string[] {
  if (prepared.coordStrs) return prepared.coordStrs;
  const wps = prepared.waypoints, strs = new Array<string>(wps.length);
  for (let i = 0; i < wps.length; i++) strs[i] = fmtCoord(wps[i].lng, wps[i].lat);
  prepared.coordStrs = strs;
  return strs;
}

function getPreparedActionGroupXmls(prepared: PreparedFolderWaypoints, drone: DroneProfile): string[] {
  if (prepared.actionGroupXmls && prepared.actionGroupDrone === drone) return prepared.actionGroupXmls;
  const wps = prepared.waypoints, n = wps.length, hasTriggers = prepared.triggersByStartLocal.size > 0;
  const xmls = new Array<string>(n);
  let groupCounter = 0;
  const nextGroupId = () => groupCounter++;
  for (let i = 0; i < n; i++) {
    const legTriggers = hasTriggers ? prepared.triggersByStartLocal.get(i) : undefined;
    xmls[i] = wps[i].actions.length > 0 || (legTriggers && legTriggers.length > 0)
      ? renderActionGroupsForWaypoint(wps[i].actions, legTriggers, nextGroupId, i, n, drone)
      : '';
  }
  prepared.actionGroupDrone = drone;
  prepared.actionGroupXmls = xmls;
  return xmls;
}

function makePlacemarkRenderCtx(mission: Mission, drone: DroneProfile): PlacemarkRenderCtx {
  const c = mission.config;
  const autoSpeed = clampSpeedForWpml(c.globalSpeedMs, drone.flight.defaultSpeedMs, drone);
  const globalHeadingMode = normalizeWpmlToken(c.globalHeadingMode) as WaypointHeadingMode;
  const globalTurnMode = normalizeWpmlToken(c.globalTurnMode) as WaypointTurnMode;
  return {
    drone, autoSpeed, autoSpeedStr: autoSpeed.toFixed(2),
    globalHeadingMode, globalHeadingEsc: escapeXml(globalHeadingMode),
    globalTurnMode, globalTurnEsc: escapeXml(globalTurnMode),
  };
}

function resolveEffectiveTemplateHeightM(mission: Mission, compiled: CompiledWayline): number {
  const c = mission.config, tplType = compiled.wpmlTemplateType;
  if ((tplType === 'mapping2d' || tplType === 'mapping3d') && mission.areaParams) {
    const ap = mission.areaParams;
    const raw = ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
      ? computeAltitudeForGsd(ap.targetGsdCm, compiled.drone.camera)
      : Number.isFinite(ap.altitudeM) && ap.altitudeM > 0 ? ap.altitudeM : safeNum(c.globalAltitudeM, 80);
    return Math.max(5, raw);
  }
  if (tplType === 'mappingStrip' && mission.stripParams) {
    const alt = mission.stripParams.altitudeM;
    return Math.max(5, Number.isFinite(alt) && alt > 0 ? alt : safeNum(c.globalAltitudeM, 80));
  }
  if (tplType === 'targetDetection' && mission.patrolParams && Number.isFinite(mission.patrolParams.altitudeM) && mission.patrolParams.altitudeM > 0) {
    return Math.max(5, mission.patrolParams.altitudeM);
  }
  return safeNum(c.globalAltitudeM, 60);
}

function buildTemplateKmlInternal(
  mission: Mission, compiled: CompiledWayline, author?: string, options?: { djiStrictMode?: boolean },
) {
  assertValidCompiledWaypoints(compiled.waypoints);
  const djiStrictMode = Boolean(options?.djiStrictMode), drone = compiled.drone, c = mission.config;
  const createMs = Number.isFinite(Date.parse(mission.createdAt)) ? Date.parse(mission.createdAt) : Date.now();
  const updateMs = Number.isFinite(Date.parse(mission.updatedAt)) ? Date.parse(mission.updatedAt) : createMs;
  const surfaceFollow = c.heightMode === 'aboveGroundLevel' || c.heightMode === 'realTimeFollowSurface' ? 1 : 0;
  const pmCtx = makePlacemarkRenderCtx(mission, drone);
  const effectiveHeightM = resolveEffectiveTemplateHeightM(mission, compiled);

  const tplType = compiled.wpmlTemplateType;
  let emittedTemplateType: string = tplType, emitAsWaypointPlacemarks = tplType === 'waypoint';
  if (tplType === 'facade') emittedTemplateType = 'mapping2d';
  else if (djiStrictMode && !OFFICIAL_TEMPLATE_TYPES.has(emittedTemplateType)) {
    emittedTemplateType = 'waypoint'; emitAsWaypointPlacemarks = true;
  }

  let templateBody = '', preparedTpl: PreparedFolderWaypoints | undefined, tplExecHeightMode: ExecHeightMode | undefined;
  if (emitAsWaypointPlacemarks) {
    const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
    tplExecHeightMode = resolveExecuteHeightMode(c.heightMode, hasDem);
    preparedTpl = prepareDjiFolderWaypoints(
      compiled.waypoints, 0, compiled.actionTriggers ?? [], mission, drone, tplExecHeightMode, compiled.warnings,
    );
    const wps = preparedTpl.waypoints, coordStrs = getPreparedCoordStrs(preparedTpl), agXmls = getPreparedActionGroupXmls(preparedTpl, drone);
    const placemarks = new Array<string>(wps.length), tplMode = { kind: 'template' as const, effectiveHeightM };
    for (let idx = 0; idx < wps.length; idx++) placemarks[idx] = renderWaypointPlacemark(wps[idx], idx, coordStrs[idx], agXmls[idx], pmCtx, tplMode);
    templateBody = placemarks.join('\n');
  } else if ((tplType === 'mapping2d' || tplType === 'mapping3d') && mission.areaParams) {
    const ap = mission.areaParams, is3d = tplType === 'mapping3d';
    templateBody = `${overlapBlock(ap.frontOverlapPct, ap.sideOverlapPct, 80, is3d)}\n${wpmlLines('      ', [
      ['direction', Math.round(safeNum(ap.flightAngleDeg, 0))], ['margin', safeNum(ap.marginM, 0).toFixed(2)],
      ['elevationOptimizeEnable', ap.elevationOptimize ? 1 : 0], ['shootType', escapeXml(ap.shootMode)],
      is3d ? ['inclinedGimbalPitch', safeNum(ap.obliqueGimbalPitchDeg, -45).toFixed(2)] : false,
      is3d ? ['inclinedFlightSpeed', clampSpeedForWpml(ap.obliqueSpeedMs, pmCtx.autoSpeed, drone).toFixed(2)] : false,
    ])}\n${kmlPlacemark(kmlPolygonXml(ap.polygon))}`;
  } else if (tplType === 'mappingStrip' && mission.stripParams) {
    const sp = mission.stripParams;
    templateBody = `${overlapBlock(sp.frontOverlapPct, sp.sideOverlapPct, 80)}\n${wpmlLines('      ', [
      ['leftExtend', safeNum(sp.leftExtendM, 0).toFixed(2)], ['rightExtend', safeNum(sp.rightExtendM, 0).toFixed(2)],
      ['cuttingDistance', safeNum(sp.cuttingDistanceM, 0).toFixed(2)],
      ['includeCenterEnable', sp.includeCenterLine ? 1 : 0], ['shootType', escapeXml(sp.shootMode)],
    ])}\n${kmlPlacemark(kmlLineStringXml(sp.polyline))}`;
  } else if (tplType === 'facade' && mission.facadeParams) {
    const fp = mission.facadeParams;
    const ext = djiStrictMode ? '' : `\n${wpmlLines('      ', [
      ['standoffDistance', safeNum(fp.standoffDistanceM, 15).toFixed(2)], ['bottomHeight', safeNum(fp.bottomHeightM, 10).toFixed(2)],
      ['topHeight', safeNum(fp.topHeightM, 50).toFixed(2)], ['inclinationAngle', safeNum(fp.inclinationDeg, 0).toFixed(2)],
    ])}`;
    templateBody = `      <wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>\n` +
      `${overlapBlock(fp.frontOverlapPct, fp.sideOverlapPct, 75)}${ext}\n${kmlPlacemark(kmlLineStringXml(fp.baseline))}`;
  } else if ((tplType === 'mappingPrism' || tplType === 'mappingCylinder') && mission.solidParams) {
    const sp = mission.solidParams;
    const validFoot = validGeoPts(sp.footprint);
    const centerPt = sp.center && isValidWgs84Coord(sp.center.lng, sp.center.lat) ? sp.center : compiled.waypoints[0];
    const geom = sp.shape === 'prism' && validFoot.length >= 3
      ? kmlPolygonXml(validFoot)
      : centerPt
        ? `<Point>\n          <coordinates>${fmtCoord(centerPt.lng, centerPt.lat)}</coordinates>\n        </Point>`
        : '<Point><coordinates></coordinates></Point>';
    templateBody = `${wpmlLines('      ', [
      ['standoffDistance', safeNum(sp.standoffDistanceM, 15).toFixed(2)], ['radius', safeNum(sp.radiusM, 20).toFixed(2)],
      ['bottomHeight', safeNum(sp.bottomHeightM, 15).toFixed(2)], ['topHeight', safeNum(sp.topHeightM, 60).toFixed(2)],
    ])}\n${kmlPlacemark(geom)}`;
  } else if (tplType === 'targetDetection' && mission.patrolParams) {
    const pp = mission.patrolParams;
    const validPoly = validGeoPts(pp.polygon);
    const geom = pp.mode === 'area' && validPoly.length >= 3 ? kmlPolygonXml(validPoly) : kmlLineStringXml(pp.route);
    templateBody = `      <wpml:targetDetectionTypes>${escapeXml(pp.targetTypes.join(','))}</wpml:targetDetectionTypes>\n${kmlPlacemark(geom)}`;
  }

  const extendedDataBlock = djiStrictMode
    ? ''
    : `\n    <ExtendedData>\n      <Data name="openwayline:schemaVersion">\n        <value>1.3.1</value>\n      </Data>\n` +
      `      <Data name="openwayline:mission">\n` +
      `        <value><![CDATA[${stripIllegalXml10Chars(JSON.stringify(mission)).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></value>\n` +
      `      </Data>\n    </ExtendedData>`;

  const hStr = effectiveHeightM.toFixed(2);
  const templateKml = wrapKmlDocument(
    `    <name>${escapeXml(mission.name || 'OpenWayline Mission')}</name>\n` +
      `${wpmlLines('    ', [
        ['author', escapeXml(author ?? mission.author ?? 'OpenWayline')],
        ['createTime', createMs], ['updateTime', updateMs],
      ])}${extendedDataBlock}\n` +
      `${renderMissionConfigXml(mission, drone)}\n    <Folder>\n` +
      `${wpmlLines('      ', [['templateType', escapeXml(emittedTemplateType)], ['templateId', 0]])}\n` +
      `${wpmlBlock('      ', 'waylineCoordinateSysParam', [
        ['coordinateMode', 'WGS84'], ['heightMode', escapeXml(c.heightMode)],
        ['positioningType', drone.flight.rtkSupported ? 'RTKBaseStation' : 'GPS'],
        ['globalShootHeight', hStr], ['surfaceFollowModeEnable', surfaceFollow], ['surfaceRelativeHeight', hStr],
      ])}\n` +
      `${wpmlBlock('      ', 'payloadParam', [
        ['payloadPositionIndex', safeInt(drone.payloadPositionIndex, 0)],
        ['imageFormat', escapeXml(drone.camera.defaultImageFormat ?? 'wide')],
      ])}\n` +
      `${wpmlLines('      ', [
        ['autoFlightSpeed', pmCtx.autoSpeedStr], ['globalHeight', hStr], ['globalWaypointTurnMode', pmCtx.globalTurnEsc],
        ['globalUseStraightLine', 1], ['caliFlightEnable', 0], ['gimbalPitchMode', escapeXml(c.gimbalPitchMode)],
      ])}\n${templateBody}\n    </Folder>`,
  );
  return { templateKml, emittedTemplateType, emitAsWaypointPlacemarks, preparedTpl, tplExecHeightMode };
}

export function buildTemplateKml(
  mission: Mission, compiled: CompiledWayline, author?: string, options?: { djiStrictMode?: boolean },
): string {
  return buildTemplateKmlInternal(mission, compiled, author, options).templateKml;
}

function sliceTriggersForSpan(
  allTriggers: SegmentActionTrigger[], spanStart: number, spanEnd: number,
): SegmentActionTrigger[] {
  const out: SegmentActionTrigger[] = [];
  for (let i = 0; i < allTriggers.length; i++) {
    const t = allTriggers[i];
    const s = Math.max(spanStart, t.startIndex), e = Math.min(spanEnd, t.endIndex);
    if (e > s) out.push(s === t.startIndex && e === t.endIndex ? t : { ...t, startIndex: s, endIndex: e });
  }
  return out;
}

function buildExecutableSlices(compiled: CompiledWayline, executeHeightMode: ExecHeightMode) {
  const allTriggers = compiled.actionTriggers ?? [];
  const rawSlices = compiled.segments.length > 1
    ? compiled.segments
        .map((seg) => ({
          startIndex: seg.startIndex, endIndex: seg.endIndex,
          waypoints: compiled.waypoints.slice(seg.startIndex, seg.endIndex + 1),
          triggers: seg.actionTriggers ?? sliceTriggersForSpan(allTriggers, seg.startIndex, seg.endIndex),
        }))
        .filter((f) => f.waypoints.length > 0)
    : [{ startIndex: 0, endIndex: Math.max(0, compiled.waypoints.length - 1), waypoints: compiled.waypoints, triggers: allTriggers }];

  let sIdx = 0;
  while (rawSlices.length > 1 && sIdx < rawSlices.length) {
    if (countSliceDistinctWaypoints(rawSlices[sIdx]!.waypoints, executeHeightMode) < 2) {
      const firstIdx = Math.min(sIdx, sIdx > 0 ? sIdx - 1 : 1);
      const a = rawSlices[firstIdx]!, b = rawSlices[firstIdx + 1]!;
      const mergedStart = Math.min(a.startIndex, b.startIndex), mergedEnd = Math.max(a.endIndex, b.endIndex);
      const spanTriggers = sliceTriggersForSpan(allTriggers, mergedStart, mergedEnd);
      rawSlices.splice(firstIdx, 2, {
        startIndex: mergedStart, endIndex: mergedEnd,
        waypoints: compiled.waypoints.slice(mergedStart, mergedEnd + 1),
        triggers: spanTriggers.length > 0 ? spanTriggers : [...a.triggers, ...b.triggers],
      });
      sIdx = Math.max(0, firstIdx);
    } else sIdx += 1;
  }
  return rawSlices;
}

function buildWaylinesWpmlInternal(
  mission: Mission, compiled: CompiledWayline,
  sharedSinglePrepared?: PreparedFolderWaypoints, sharedExecMode?: ExecHeightMode,
) {
  assertValidCompiledWaypoints(compiled.waypoints);
  const drone = compiled.drone, c = mission.config;
  const executeHeightMode = resolveExecuteHeightMode(c.heightMode, compiled.waypoints.some((w) => w.groundAlt !== undefined));
  const rtFollowFlag = c.heightMode === 'realTimeFollowSurface' ? '\n      <wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>' : '';
  const pmCtx = makePlacemarkRenderCtx(mission, drone);
  const wlMode = { kind: 'wayline' as const, execHeightMode: executeHeightMode };

  const rawSlices = buildExecutableSlices(compiled, executeHeightMode);
  const preparedFolders = new Array<PreparedFolderWaypoints>(rawSlices.length);
  const foldersXml = new Array<string>(rawSlices.length);

  for (let waylineId = 0; waylineId < rawSlices.length; waylineId++) {
    const rawSlice = rawSlices[waylineId];
    const prepared =
      rawSlices.length === 1 && rawSlice.waypoints === compiled.waypoints && rawSlice.startIndex === 0 &&
      sharedSinglePrepared !== undefined && sharedExecMode === executeHeightMode
        ? sharedSinglePrepared
        : prepareDjiFolderWaypoints(
            rawSlice.waypoints, rawSlice.startIndex, rawSlice.triggers, mission, drone, executeHeightMode, compiled.warnings,
          );
    preparedFolders[waylineId] = prepared;
    const sliceWps = prepared.waypoints;

    let sliceDistM = 0, sliceDurSec = 0;
    if (rawSlices.length > 1) {
      for (let i = 0; i < prepared.segLens.length; i++) {
        sliceDistM += prepared.segLens[i];
        sliceDurSec += prepared.segLens[i] / clampSpeedForWpml(sliceWps[i].speedMs, pmCtx.autoSpeed, drone);
      }
    }
    const safeSliceDist = safeNum(sliceDistM, 0);
    const safeSliceDur = safeNum(Math.max(1, sliceDurSec), 1);
    const folderDist = Math.max(0, safeNum(rawSlices.length === 1 ? compiled.stats.totalDistanceM : safeSliceDist, safeSliceDist)).toFixed(1);
    const folderDur = Math.max(
      0, safeNum(rawSlices.length === 1 ? compiled.stats.estimatedDurationSec : safeSliceDur, safeSliceDur),
    ).toFixed(1);

    const cachedCoords = prepared.coordStrs;
    const cachedAgXmls = prepared.actionGroupXmls && prepared.actionGroupDrone === drone ? prepared.actionGroupXmls : undefined;
    const hasTriggers = prepared.triggersByStartLocal.size > 0;
    let groupCounter = 0;
    const nextGroupId = () => groupCounter++;

    const nSlice = sliceWps.length, pmStrings = new Array<string>(nSlice);
    for (let localIdx = 0; localIdx < nSlice; localIdx++) {
      const wp = sliceWps[localIdx];
      const coordStr = cachedCoords ? cachedCoords[localIdx] : fmtCoord(wp.lng, wp.lat);
      const legTriggers = !cachedAgXmls && hasTriggers ? prepared.triggersByStartLocal.get(localIdx) : undefined;
      const agXml = cachedAgXmls
        ? cachedAgXmls[localIdx]
        : wp.actions.length > 0 || (legTriggers && legTriggers.length > 0)
          ? renderActionGroupsForWaypoint(wp.actions, legTriggers, nextGroupId, localIdx, nSlice, drone)
          : '';
      pmStrings[localIdx] = renderWaypointPlacemark(wp, localIdx, coordStr, agXml, pmCtx, wlMode);
    }

    foldersXml[waylineId] = `    <Folder>\n${wpmlLines('      ', [
      ['templateId', 0], ['executeHeightMode', executeHeightMode], ['waylineId', waylineId],
      ['distance', folderDist], ['duration', folderDur], ['autoFlightSpeed', pmCtx.autoSpeedStr],
    ])}${rtFollowFlag}\n${pmStrings.join('\n')}\n    </Folder>`;
  }

  return {
    waylinesWpml: wrapKmlDocument(`${renderMissionConfigXml(mission, drone)}\n${foldersXml.join('\n')}`),
    executeHeightMode,
    preparedFolders,
  };
}

export function buildWaylinesWpml(mission: Mission, compiled: CompiledWayline): string {
  return buildWaylinesWpmlInternal(mission, compiled).waylinesWpml;
}

/**
 * Compiles an OpenWayline Mission into a real-DJI WPML 1.0.6 `.kmz` archive
 * containing `wpmz/template.kml` and `wpmz/waylines.wpml`, and runs the 18/19-rule
 * DJI hardware compliance linter on the produced archive.
 */
export function compileMissionToKmz(mission: Mission, options?: CompileKmzOptions): CompileKmzResult {
  const compiled = planMission(mission, options);
  const strictTemplate = Boolean(options?.djiStrictMode);
  const tpl = buildTemplateKmlInternal(mission, compiled, options?.author, { djiStrictMode: strictTemplate });
  const wl = buildWaylinesWpmlInternal(mission, compiled, tpl.preparedTpl, tpl.tplExecHeightMode);
  const djiCompliance = evaluateCompiledWaylinesCompliance({
    mission, compiled,
    emittedTemplateType: tpl.emittedTemplateType,
    emitAsWaypointPlacemarks: tpl.emitAsWaypointPlacemarks,
    preparedTpl: tpl.preparedTpl,
    executeHeightMode: wl.executeHeightMode,
    preparedFolders: wl.preparedFolders,
    strictTemplate,
  });
  const kmzBytes = fastZipKmz({
    'wpmz/template.kml': utf8Encoder.encode(tpl.templateKml),
    'wpmz/waylines.wpml': utf8Encoder.encode(wl.waylinesWpml),
  });
  return {
    kmzBytes, templateKml: tpl.templateKml, waylinesWpml: wl.waylinesWpml,
    compiled, stats: compiled.stats, safety: compiled.safety, djiCompliance,
  };
}
