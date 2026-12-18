import {
  findDroneByWpmlEnum,
  isKnownDronePayloadPairing,
} from '../drones.js';
import { computeAltitudeForGsd } from '../fov.js';
import {
  MIN_CONSECUTIVE_WP_SPACING_M,
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeSignedAngleDeg,
} from '../geodesy.js';
import { planMission } from '../planners/index.js';
import type {
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  DjiComplianceIssue,
  DjiComplianceReport,
  DjiComplianceRuleId,
  DroneProfile,
  GeoPoint2D,
  HeightMode,
  Mission,
  SegmentActionTrigger,
  Waypoint,
  WaypointAction,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '../types.js';
import { finalizeDjiComplianceReport } from './djiCompliance.js';
import { hasIllegalXml10Chars, utf8Encoder } from './fastXml.js';
import { fastZipKmz } from './fastZip.js';

const VALID_FLY_TO_MODES = new Set(['safely', 'pointToPoint']);
const VALID_FINISH_ACTIONS = new Set([
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
]);
const VALID_RC_LOST = new Set(['goContinue', 'executeLostAction']);
const VALID_EXEC_RC_LOST = new Set(['goBack', 'landing', 'hover']);
const STOP_TURN_MODES_SET = new Set([
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
]);

const CURVED_TURN_MODES = new Set<WaypointTurnMode>([
  'coordinateTurn',
  'toPointAndPassWithContinuityCurvature',
]);

const NON_FINITE_XML_LEAF_RE = /(?:^|[\s,])(?:NaN|[+-]?Infinity)(?=$|[\s,])/i;

const KNOWN_FINITE_ENUM_STRINGS = new Set<string>([
  'safely',
  'pointToPoint',
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
  'goContinue',
  'executeLostAction',
  'goBack',
  'landing',
  'hover',
  'relativeToStartPoint',
  'EGM96',
  'WGS84',
  'aboveGroundLevel',
  'realTimeFollowSurface',
  'followWayline',
  'manually',
  'fixed',
  'smoothTransition',
  'towardPOI',
  'coordinateTurn',
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'manual',
  'usePointSetting',
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'facade',
  'mappingPrism',
  'mappingCylinder',
  'targetDetection',
  'time',
  'distance',
  'takePhoto',
  'startRecord',
  'stopRecord',
  'gimbalRotate',
  'gimbalEvenlyRotate',
  'zoom',
  'rotateYaw',
  'orientedShoot',
  'accurateShoot',
  'panoShot',
  'customDirName',
  'focus',
  'recordPointCloud',
  'normalPhoto',
  'lowLightSmartShooting',
  'panoShot_360',
  'reachPoint',
  'betweenAdjacentPoints',
  'multipleDistance',
  'multipleTiming',
]);

function isNonFiniteEmittedLeaf(raw: unknown): boolean {
  if (typeof raw === 'string' && KNOWN_FINITE_ENUM_STRINGS.has(raw)) {
    return false;
  }
  if (typeof raw === 'number') {
    return !Number.isFinite(raw);
  }
  const cleaned = stripIllegalXml10Chars(
    raw === undefined || raw === null ? '' : String(raw),
  ).trim();
  return cleaned.length >= 3 && NON_FINITE_XML_LEAF_RE.test(cleaned);
}

/**
 * Matches characters disallowed by W3C XML 1.0 Fifth Edition §2.2 `Char`
 * (C0 controls except TAB/LF/CR, UTF-16 unpaired surrogates, and U+FFFE/U+FFFF),
 * which C `libexpat` on DJI Android controllers rejects as malformed XML (R4-C02).
 */
const ILLEGAL_XML10_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const NEEDS_XML_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /[&<>"'\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF\uD800-\uDFFF]/;

export function stripIllegalXml10Chars(str: string): string {
  return hasIllegalXml10Chars(str)
    ? str.replace(ILLEGAL_XML10_CHARS_RE, '')
    : str;
}

function escapeXml(raw: unknown): string {
  const str = raw === undefined || raw === null ? '' : String(raw);
  if (!NEEDS_XML_ESCAPE_RE.test(str)) {
    return str;
  }
  return stripIllegalXml10Chars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeNum(val: number | undefined, fallback: number): number {
  return val !== undefined && Number.isFinite(val) ? val : fallback;
}

function safeInt(val: number | undefined, fallback: number): number {
  return val !== undefined && Number.isFinite(val) ? Math.round(val) : fallback;
}

function clampSpeedForWpml(
  rawSpeed: number | undefined,
  fallback: number,
  drone: DroneProfile,
): number {
  const s = safeNum(rawSpeed, fallback);
  return Math.max(1.0, Math.min(drone.flight.maxHorizontalSpeedMs, s));
}

function fmtCoord(lng: number, lat: number): string {
  if (!isValidWgs84Coord(lng, lat)) {
    throw new Error(
      `Invalid WGS84 coordinate in mission output: lng=${String(lng)}, lat=${String(lat)}`,
    );
  }
  return `${lng.toFixed(7)},${lat.toFixed(7)}`;
}

function fmtPolygonCoords(ring: GeoPoint2D[]): string {
  if (ring.length === 0) return '';
  const closed =
    ring[0].lng === ring[ring.length - 1].lng &&
    ring[0].lat === ring[ring.length - 1].lat
      ? ring
      : [...ring, ring[0]];
  return closed
    .map((p) => `${fmtCoord(p.lng, p.lat)},0`)
    .join('\n            ');
}

function fmtLineCoords(line: GeoPoint2D[]): string {
  return line
    .map((p) => `${fmtCoord(p.lng, p.lat)},0`)
    .join('\n            ');
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toWpmlActionUuid(seed: string): string {
  if (UUID_REGEX.test(seed)) {
    return seed.toLowerCase();
  }
  const h = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    for (let k = 0; k < 4; k++) {
      h[k] ^= (ch + i * 31 + k * 17) & 0xff;
      h[k] = Math.imul(h[k], 0x01000193) >>> 0;
    }
  }
  const bytes = new Uint8Array(16);
  for (let k = 0; k < 4; k++) {
    bytes[k * 4] = (h[k] >>> 24) & 0xff;
    bytes[k * 4 + 1] = (h[k] >>> 16) & 0xff;
    bytes[k * 4 + 2] = (h[k] >>> 8) & 0xff;
    bytes[k * 4 + 3] = h[k] & 0xff;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function assertValidCompiledWaypoints(waypoints: Waypoint[]): void {
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      throw new Error(
        `Cannot compile KMZ: waypoint #${i + 1} has invalid coordinates or altitude (lng=${String(wp.lng)}, lat=${String(wp.lat)}, alt=${String(wp.alt)}).`,
      );
    }
  }
}

function resolveExecuteHeightMode(
  heightMode: HeightMode,
  hasDemSamples: boolean,
): 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface' {
  switch (heightMode) {
    case 'EGM96':
    case 'WGS84':
      return 'WGS84';
    case 'aboveGroundLevel':
      return hasDemSamples ? 'WGS84' : 'relativeToStartPoint';
    case 'realTimeFollowSurface':
      return 'realTimeFollowSurface';
    case 'relativeToStartPoint':
    default:
      return 'relativeToStartPoint';
  }
}

function resolveExecuteHeightValue(
  wp: Waypoint,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): number {
  const raw =
    executeHeightMode === 'WGS84'
      ? safeNum(wp.ellipsoidAlt ?? wp.alt, 0)
      : safeNum(wp.alt, 0);
  return Math.round(raw * 100) / 100;
}

function dist3dBetween(
  a: Waypoint,
  b: Waypoint,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): number {
  const horiz = haversineDistanceM(a, b);
  const dz =
    resolveExecuteHeightValue(b, executeHeightMode) -
    resolveExecuteHeightValue(a, executeHeightMode);
  return Math.hypot(horiz, dz);
}

function countSliceDistinctWaypoints(
  sliceWps: Waypoint[],
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): number {
  let last: Waypoint | null = null;
  let count = 0;
  for (const wp of sliceWps) {
    if (!last) {
      last = wp;
      count = 1;
      continue;
    }
    if (dist3dBetween(last, wp, executeHeightMode) >= MIN_CONSECUTIVE_WP_SPACING_M) {
      last = wp;
      count += 1;
    }
  }
  return count;
}

interface PreparedFolderWaypoints {
  waypoints: Waypoint[];
  segLens: Float64Array;
  triggersByStartLocal: Map<number, SegmentActionTrigger[]>;
  coordStrs?: string[];
  actionGroupDrone?: DroneProfile;
  actionGroupXmls?: string[];
}

/**
 * Enforces strict real-DJI flight-controller kinematic invariants on a single `<Folder>`:
 * 1. Deduplicates consecutive waypoints closer than 0.6 m (3D) while preserving actions & trigger spans
 * 2. Enforces first (0) and last (N-1) waypoint stop turn mode + dampingDist = 0
 * 3. Enforces intermediate curved damping bounds 0.2 <= d <= min(5.0, 0.45 * min(prev, next))
 *    and guarantees d[i] + d[i+1] < segLen(i, i+1), falling back to stop turn on legs < 1.0m
 * 4. Guards towardPOI heading mode missing a valid poiPoint (falls back to followWayline)
 */
function prepareDjiFolderWaypoints(
  sliceWps: Waypoint[],
  globalStartIdx: number,
  folderTriggers: SegmentActionTrigger[],
  mission: Mission,
  drone: DroneProfile,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
  warnings: string[],
): PreparedFolderWaypoints {
  if (sliceWps.length === 0) {
    return {
      waypoints: [],
      segLens: new Float64Array(0),
      triggersByStartLocal: new Map(),
    };
  }

  // Step 1: Deduplicate consecutive waypoints < 0.6 m (3D), avoiding deep action clones unless merged
  const kept: Waypoint[] = [];
  const oldLocalToNewLocal = new Int32Array(sliceWps.length);
  let prevSharedActions = true;

  for (let i = 0; i < sliceWps.length; i++) {
    const wp = sliceWps[i];
    if (kept.length === 0) {
      oldLocalToNewLocal[i] = 0;
      prevSharedActions = true;
      kept.push({ ...wp });
      continue;
    }
    const prev = kept[kept.length - 1];
    const d3 = dist3dBetween(prev, wp, executeHeightMode);
    if (d3 < MIN_CONSECUTIVE_WP_SPACING_M) {
      // Merge actions onto previous waypoint so no camera/gimbal command is lost
      if (wp.actions.length > 0) {
        if (prevSharedActions) {
          prev.actions = prev.actions.map((a) => ({ ...a }));
          prevSharedActions = false;
        }
        prev.actions.push(...wp.actions.map((a) => ({ ...a })));
      }
      oldLocalToNewLocal[i] = kept.length - 1;
    } else {
      oldLocalToNewLocal[i] = kept.length;
      prevSharedActions = true;
      kept.push({ ...wp });
    }
  }

  const n = kept.length;
  const segLens = new Float64Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i++) {
    segLens[i] = dist3dBetween(kept[i], kept[i + 1], executeHeightMode);
  }

  // Step 2 & 3: Compute valid turn modes, damping distances, speeds, and POI guards
  const defaultTurnMode = mission.config.globalTurnMode;
  const defaultHeadingMode = mission.config.globalHeadingMode;
  const globalSpd = clampSpeedForWpml(
    mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone,
  );

  for (let i = 0; i < n; i++) {
    const wp = kept[i];
    wp.speedMs = clampSpeedForWpml(wp.speedMs, globalSpd, drone);

    // POI Guard (Rule 9)
    const rawHMode = (wp.headingMode ?? defaultHeadingMode) as string;
    if (rawHMode === 'towardPOI' || rawHMode === 'towardsPOI') {
      if (
        !wp.poiPoint ||
        !isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat) ||
        !Number.isFinite(wp.poiPoint.alt)
      ) {
        wp.headingMode = 'followWayline';
        warnings.push(
          `Waypoint #${globalStartIdx + i + 1} used headingMode="${rawHMode}" without valid poiPoint; fell back to followWayline.`,
        );
      } else {
        wp.headingMode = 'towardPOI';
      }
    } else {
      wp.headingMode = (rawHMode as WaypointHeadingMode) || 'followWayline';
    }

    // First & Last stop turn invariant
    if (i === 0 || i === n - 1) {
      wp.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
      wp.turnDampingDistM = 0;
      continue;
    }

    const reqTurn = wp.turnMode ?? defaultTurnMode;
    if (CURVED_TURN_MODES.has(reqTurn)) {
      const minAdjLen = Math.min(segLens[i - 1], segLens[i]);
      const maxSafeDamp = Math.min(5.0, 0.45 * minAdjLen);
      if (minAdjLen < 1.0 || maxSafeDamp < 0.2) {
        wp.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
        wp.turnDampingDistM = 0;
      } else {
        const reqDamp =
          wp.turnDampingDistM &&
          Number.isFinite(wp.turnDampingDistM) &&
          wp.turnDampingDistM > 0
            ? wp.turnDampingDistM
            : Math.min(2.0, maxSafeDamp);
        wp.turnMode = reqTurn;
        wp.turnDampingDistM = Number(
          Math.max(0.2, Math.min(maxSafeDamp, reqDamp)).toFixed(2),
        );
      }
    } else {
      wp.turnMode = reqTurn;
      wp.turnDampingDistM = 0;
    }
  }

  // Final pairwise guarantee: damping[i] + damping[i+1] < segLen[i]
  for (let i = 0; i < n - 1; i++) {
    const a = kept[i];
    const b = kept[i + 1];
    const dA = a.turnDampingDistM ?? 0;
    const dB = b.turnDampingDistM ?? 0;
    if (dA + dB >= segLens[i] && dA + dB > 0) {
      const safeCap = Math.max(0, segLens[i] * 0.45);
      if (safeCap < 0.2) {
        if (dA > 0) {
          a.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
          a.turnDampingDistM = 0;
        }
        if (dB > 0) {
          b.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
          b.turnDampingDistM = 0;
        }
      } else {
        if (dA > safeCap) a.turnDampingDistM = Number(safeCap.toFixed(2));
        if (dB > safeCap) b.turnDampingDistM = Number(safeCap.toFixed(2));
      }
    }
  }

  // Normalize gimbalEvenlyRotate placement (V11-03):
  // - On a 1-WP folder, no next leg exists -> downgrade gimbalEvenlyRotate to gimbalRotate (reachPoint)
  // - On the final WP (n - 1), relocate gimbalEvenlyRotate to WP (n - 2) so the enclosing Placemark
  //   matches actionGroupStartIndex = n - 2 and endIndex = n - 1
  if (n === 1) {
    if (kept[0].actions.some((act) => act.type === 'gimbalEvenlyRotate')) {
      kept[0].actions = kept[0].actions.map((act) =>
        act.type === 'gimbalEvenlyRotate'
          ? { ...act, type: 'gimbalRotate' }
          : act,
      );
      warnings.push(
        'Single-waypoint mission converted gimbalEvenlyRotate to gimbalRotate (betweenAdjacentPoints requires >= 2 waypoints).',
      );
    }
  } else if (n >= 2) {
    const lastWp = kept[n - 1];
    if (lastWp.actions.some((act) => act.type === 'gimbalEvenlyRotate')) {
      const lastBetween: WaypointAction[] = [];
      const lastKeep: WaypointAction[] = [];
      for (const act of lastWp.actions) {
        if (act.type === 'gimbalEvenlyRotate') {
          lastBetween.push(act);
        } else {
          lastKeep.push(act);
        }
      }
      lastWp.actions = lastKeep;
      kept[n - 2].actions = [...kept[n - 2].actions, ...lastBetween];
    }
  }

  // Remap continuous action triggers into deduplicated local indices
  const triggersByStartLocal = new Map<number, SegmentActionTrigger[]>();
  for (const trig of folderTriggers) {
    const rawLocalStart = trig.startIndex - globalStartIdx;
    const rawLocalEnd = trig.endIndex - globalStartIdx;
    if (
      rawLocalStart < 0 ||
      rawLocalEnd < 0 ||
      rawLocalStart >= sliceWps.length ||
      rawLocalEnd >= sliceWps.length
    ) {
      continue;
    }
    const newStart = oldLocalToNewLocal[rawLocalStart];
    const newEnd = oldLocalToNewLocal[rawLocalEnd];
    if (newEnd <= newStart) continue;
    const remapped: SegmentActionTrigger = {
      ...trig,
      startIndex: newStart,
      endIndex: newEnd,
      triggerParam: Math.max(0.1, safeNum(trig.triggerParam, 5)),
    };
    const arr = triggersByStartLocal.get(newStart) ?? [];
    arr.push(remapped);
    triggersByStartLocal.set(newStart, arr);
  }

  return { waypoints: kept, segLens, triggersByStartLocal };
}

const singleFolderPreparedCache = new WeakMap<
  CompiledWayline,
  {
    execMode: string;
    configRef: Mission['config'];
    prepared: PreparedFolderWaypoints;
  }
>();

function getOrPrepareSingleFolder(
  compiled: CompiledWayline,
  mission: Mission,
  drone: DroneProfile,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): PreparedFolderWaypoints {
  const hit = singleFolderPreparedCache.get(compiled);
  if (
    hit &&
    hit.execMode === executeHeightMode &&
    hit.configRef === mission.config
  ) {
    return hit.prepared;
  }
  const prepared = prepareDjiFolderWaypoints(
    compiled.waypoints,
    0,
    compiled.actionTriggers ?? [],
    mission,
    drone,
    executeHeightMode,
    compiled.warnings,
  );
  singleFolderPreparedCache.set(compiled, {
    execMode: executeHeightMode,
    configRef: mission.config,
    prepared,
  });
  return prepared;
}

function renderMissionConfigXml(mission: Mission, drone: DroneProfile): string {
  const c = mission.config;
  const globalAlt = safeNum(c.globalAltitudeM, 60);
  const rthHeight = Math.max(
    20,
    Math.min(1500, safeNum(c.autoRthAltitudeM, Math.max(50, Math.round(globalAlt + 20)))),
  );
  const takeoffSecH = Math.max(
    1.2,
    Math.min(1500, safeNum(c.takeoffSecurityHeightM, 20)),
  );
  const transSpeed = Math.max(
    1.0,
    Math.min(15.0, safeNum(c.transitionalSpeedMs, 10)),
  );
  const takeoff = c.takeoffPoint;
  const takeoffTag =
    takeoff && isValidWgs84Coord(takeoff.lng, takeoff.lat)
      ? `\n      <wpml:takeOffRefPoint>${takeoff.lat.toFixed(7)},${takeoff.lng.toFixed(7)},${safeNum(takeoff.alt, 0).toFixed(2)}</wpml:takeOffRefPoint>`
      : '';

  return `    <wpml:missionConfig>
      <wpml:flyToWaylineMode>${escapeXml(c.flyToWaylineMode)}</wpml:flyToWaylineMode>
      <wpml:finishAction>${escapeXml(c.finishAction)}</wpml:finishAction>
      <wpml:exitOnRCLost>${escapeXml(c.exitOnRcLost)}</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>${escapeXml(c.executeRcLostAction)}</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>${takeoffSecH.toFixed(2)}</wpml:takeOffSecurityHeight>${takeoffTag}
      <wpml:globalTransitionalSpeed>${transSpeed.toFixed(2)}</wpml:globalTransitionalSpeed>
      <wpml:globalRTHHeight>${rthHeight.toFixed(2)}</wpml:globalRTHHeight>
      <wpml:droneInfo>
        <wpml:droneEnumValue>${safeInt(drone.droneEnumValue, 0)}</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>${safeInt(drone.droneSubEnumValue, 0)}</wpml:droneSubEnumValue>
      </wpml:droneInfo>
      <wpml:payloadInfo>
        <wpml:payloadEnumValue>${safeInt(drone.payloadEnumValue, 0)}</wpml:payloadEnumValue>
        <wpml:payloadSubEnumValue>${safeInt(drone.payloadSubEnumValue, 0)}</wpml:payloadSubEnumValue>
        <wpml:payloadPositionIndex>${safeInt(drone.payloadPositionIndex, 0)}</wpml:payloadPositionIndex>
      </wpml:payloadInfo>
    </wpml:missionConfig>`;
}

function renderActionXml(
  action: WaypointAction,
  actionId: number,
  drone: DroneProfile,
  indent: string,
): string {
  const posIdx = safeInt(drone.payloadPositionIndex, 0);
  const lens = escapeXml(
    action.payloadLensIndex ?? drone.camera.defaultImageFormat ?? 'wide',
  );
  const useGlobalLens = action.useGlobalPayloadLensIndex === false ? 0 : 1;
  let paramBody = '';

  switch (action.type) {
    case 'takePhoto':
    case 'startRecord': {
      const suffixXml = action.fileSuffix
        ? `\n${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`
        : '';
      paramBody = `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>${suffixXml}
${indent}    <wpml:payloadLensIndex>${lens}</wpml:payloadLensIndex>
${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`;
      break;
    }

    case 'stopRecord':
      paramBody = `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>
${indent}    <wpml:payloadLensIndex>${lens}</wpml:payloadLensIndex>`;
      break;

    case 'gimbalRotate': {
      const pitchEn = action.gimbalPitchDeg !== undefined ? 1 : 0;
      const yawEn = action.gimbalYawDeg !== undefined ? 1 : 0;
      const rollEn = action.gimbalRollDeg !== undefined ? 1 : 0;
      paramBody = `${indent}    <wpml:gimbalHeadingYawBase>north</wpml:gimbalHeadingYawBase>
${indent}    <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>
${indent}    <wpml:gimbalPitchRotateEnable>${pitchEn}</wpml:gimbalPitchRotateEnable>
${indent}    <wpml:gimbalPitchRotateAngle>${safeNum(action.gimbalPitchDeg, 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>
${indent}    <wpml:gimbalRollRotateEnable>${rollEn}</wpml:gimbalRollRotateEnable>
${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>
${indent}    <wpml:gimbalYawRotateEnable>${yawEn}</wpml:gimbalYawRotateEnable>
${indent}    <wpml:gimbalYawRotateAngle>${normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0)).toFixed(2)}</wpml:gimbalYawRotateAngle>
${indent}    <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>
${indent}    <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>
${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`;
      break;
    }

    case 'gimbalEvenlyRotate':
      paramBody = `${indent}    <wpml:gimbalPitchRotateAngle>${safeNum(action.gimbalPitchDeg, 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>
${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>
${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`;
      break;

    case 'zoom': {
      const useFactor = Boolean(action.useFocalFactor);
      const maxZoom = Math.max(1, drone.camera.maxZoom);
      let focalVal: number;
      let factorFlag: number;
      if (useFactor) {
        focalVal = Math.max(1, Math.min(maxZoom, safeNum(action.zoomRatio, 1)));
        factorFlag = 1;
      } else {
        const minFocal = drone.camera.focalLengthMm;
        const maxFocal = minFocal * maxZoom;
        const rawFocal =
          action.focalLengthMm !== undefined
            ? safeNum(action.focalLengthMm, minFocal)
            : minFocal * Math.max(1, safeNum(action.zoomRatio, 1));
        focalVal = Math.max(minFocal, Math.min(maxFocal, rawFocal));
        factorFlag = 0;
      }
      paramBody = `${indent}    <wpml:focalLength>${focalVal.toFixed(2)}</wpml:focalLength>
${indent}    <wpml:isUseFocalFactor>${factorFlag}</wpml:isUseFocalFactor>
${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`;
      break;
    }

    case 'hover':
      paramBody = `${indent}    <wpml:hoverTime>${Math.max(0.5, safeNum(action.hoverTimeSec, 2)).toFixed(1)}</wpml:hoverTime>`;
      break;

    case 'rotateYaw':
      paramBody = `${indent}    <wpml:aircraftHeading>${normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, 0)).toFixed(2)}</wpml:aircraftHeading>
${indent}    <wpml:aircraftPathMode>clockwise</wpml:aircraftPathMode>`;
      break;

    case 'orientedShoot':
    case 'accurateShoot': {
      const pitch = safeNum(action.gimbalPitchDeg, -45);
      const yaw = normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0));
      const heading = normalizeSignedAngleDeg(
        safeNum(action.aircraftHeadingDeg, yaw),
      );
      const minFocal = drone.camera.focalLengthMm;
      const maxFocal = minFocal * Math.max(1, drone.camera.maxZoom);
      const focal = Math.max(
        minFocal,
        Math.min(maxFocal, safeNum(action.focalLengthMm, minFocal)),
      );
      const actionUuid = toWpmlActionUuid(action.id || `oriented_${actionId}`);
      const orientedFilePath = `${(action.fileSuffix || actionUuid).replace(/[^a-zA-Z0-9._-]/g, '_')}.jpg`;
      const suffixXml = action.fileSuffix
        ? `\n${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`
        : '';
      const imgWidth = Math.max(
        1,
        safeInt(action.imageWidthPx, safeInt(drone.camera.imageWidthPx, 4000)),
      );
      const imgHeight = Math.max(
        1,
        safeInt(action.imageHeightPx, safeInt(drone.camera.imageHeightPx, 3000)),
      );
      const afPos = safeInt(action.afPos, 0);
      paramBody = `${indent}    <wpml:gimbalPitchRotateAngle>${pitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>
${indent}    <wpml:gimbalYawRotateAngle>${yaw.toFixed(2)}</wpml:gimbalYawRotateAngle>
${indent}    <wpml:focusX>${safeNum(action.focusX, 0)}</wpml:focusX>
${indent}    <wpml:focusY>${safeNum(action.focusY, 0)}</wpml:focusY>
${indent}    <wpml:focusRegionWidth>0</wpml:focusRegionWidth>
${indent}    <wpml:focusRegionHeight>0</wpml:focusRegionHeight>
${indent}    <wpml:focalLength>${focal.toFixed(2)}</wpml:focalLength>
${indent}    <wpml:aircraftHeading>${heading.toFixed(2)}</wpml:aircraftHeading>
${indent}    <wpml:accurateFrameValid>0</wpml:accurateFrameValid>
${indent}    <wpml:targetAngle>0</wpml:targetAngle>
${indent}    <wpml:actionUUID>${escapeXml(actionUuid)}</wpml:actionUUID>
${indent}    <wpml:imageWidth>${imgWidth}</wpml:imageWidth>
${indent}    <wpml:imageHeight>${imgHeight}</wpml:imageHeight>
${indent}    <wpml:AFPos>${afPos}</wpml:AFPos>
${indent}    <wpml:gimbalPort>${posIdx}</wpml:gimbalPort>
${indent}    <wpml:orientedCameraType>${safeInt(drone.payloadEnumValue, 0)}</wpml:orientedCameraType>
${indent}    <wpml:orientedFilePath>${escapeXml(orientedFilePath)}</wpml:orientedFilePath>
${indent}    <wpml:orientedFileMD5>00000000000000000000000000000000</wpml:orientedFileMD5>
${indent}    <wpml:orientedFileSize>0</wpml:orientedFileSize>
${indent}    <wpml:orientedPhotoMode>${escapeXml(action.orientedPhotoMode ?? 'normalPhoto')}</wpml:orientedPhotoMode>${suffixXml}
${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`;
      break;
    }

    case 'panoShot':
      paramBody = `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>
${indent}    <wpml:panoShotSubMode>${escapeXml(action.panoMode ?? 'panoShot_360')}</wpml:panoShotSubMode>
${indent}    <wpml:payloadLensIndex>${lens}</wpml:payloadLensIndex>
${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`;
      break;

    case 'customDirName':
      paramBody = `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>
${indent}    <wpml:directoryName>${escapeXml(action.directoryName ?? 'openwayline')}</wpml:directoryName>`;
      break;

    case 'focus':
      paramBody = `${indent}    <wpml:isPointFocus>1</wpml:isPointFocus>
${indent}    <wpml:focusX>${safeNum(action.focusX, 0.5)}</wpml:focusX>
${indent}    <wpml:focusY>${safeNum(action.focusY, 0.5)}</wpml:focusY>
${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`;
      break;

    case 'recordPointCloud':
      paramBody = `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>
${indent}    <wpml:recordPointCloudOperate>startRecord</wpml:recordPointCloudOperate>`;
      break;
  }

  return `${indent}<wpml:action>
${indent}  <wpml:actionId>${actionId}</wpml:actionId>
${indent}  <wpml:actionActuatorFunc>${escapeXml(action.type)}</wpml:actionActuatorFunc>
${indent}  <wpml:actionActuatorFuncParam>
${paramBody}
${indent}  </wpml:actionActuatorFuncParam>
${indent}</wpml:action>`;
}

function renderSingleActionGroupXml(
  actions: WaypointAction[],
  filterBetween: -1 | 0 | 1,
  groupId: number,
  startIdx: number,
  endIdx: number,
  triggerType:
    | 'reachPoint'
    | 'betweenAdjacentPoints'
    | 'multipleDistance'
    | 'multipleTiming',
  drone: DroneProfile,
  indent = '        ',
  triggerParam?: number,
): string {
  const actIndent = indent === '        ' ? '          ' : `${indent}  `;
  let renderedActions = '';
  let actionIdx = 0;
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    if (filterBetween === 0 && act.type === 'gimbalEvenlyRotate') continue;
    if (filterBetween === 1 && act.type !== 'gimbalEvenlyRotate') continue;
    const xml = renderActionXml(act, actionIdx, drone, actIndent);
    renderedActions = actionIdx === 0 ? xml : `${renderedActions}\n${xml}`;
    actionIdx++;
  }
  if (actionIdx === 0) return '';
  const paramLine =
    triggerParam !== undefined &&
    (triggerType === 'multipleDistance' || triggerType === 'multipleTiming')
      ? `\n${indent}    <wpml:actionTriggerParam>${Math.max(0.1, safeNum(triggerParam, 5)).toFixed(2)}</wpml:actionTriggerParam>`
      : '';

  return `${indent}<wpml:actionGroup>
${indent}  <wpml:actionGroupId>${groupId}</wpml:actionGroupId>
${indent}  <wpml:actionGroupStartIndex>${startIdx}</wpml:actionGroupStartIndex>
${indent}  <wpml:actionGroupEndIndex>${endIdx}</wpml:actionGroupEndIndex>
${indent}  <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
${indent}  <wpml:actionTrigger>
${indent}    <wpml:actionTriggerType>${escapeXml(triggerType)}</wpml:actionTriggerType>${paramLine}
${indent}  </wpml:actionTrigger>
${renderedActions}
${indent}</wpml:actionGroup>`;
}

function renderActionGroupsForWaypoint(
  actions: WaypointAction[],
  continuousTriggers: SegmentActionTrigger[] | undefined,
  nextGroupId: () => number,
  wpLocalIndex: number,
  totalInFolder: number,
  drone: DroneProfile,
  indent = '        ',
): string {
  let reachCount = 0;
  let betweenCount = 0;
  for (let i = 0; i < actions.length; i++) {
    if (actions[i].type === 'gimbalEvenlyRotate') {
      betweenCount++;
    } else {
      reachCount++;
    }
  }

  let out = '';
  if (reachCount > 0) {
    out = renderSingleActionGroupXml(
      actions,
      betweenCount === 0 ? -1 : 0,
      nextGroupId(),
      wpLocalIndex,
      wpLocalIndex,
      'reachPoint',
      drone,
      indent,
    );
  }
  if (betweenCount > 0) {
    const filterMode = reachCount === 0 ? -1 : 1;
    let block: string;
    if (wpLocalIndex + 1 < totalInFolder) {
      block = renderSingleActionGroupXml(
        actions,
        filterMode,
        nextGroupId(),
        wpLocalIndex,
        wpLocalIndex + 1,
        'betweenAdjacentPoints',
        drone,
        indent,
      );
    } else if (totalInFolder >= 2) {
      block = renderSingleActionGroupXml(
        actions,
        filterMode,
        nextGroupId(),
        wpLocalIndex - 1,
        wpLocalIndex,
        'betweenAdjacentPoints',
        drone,
        indent,
      );
    } else {
      block = renderSingleActionGroupXml(
        actions,
        filterMode,
        nextGroupId(),
        wpLocalIndex,
        wpLocalIndex,
        'reachPoint',
        drone,
        indent,
      );
    }
    out = out.length > 0 ? `${out}\n${block}` : block;
  }

  if (continuousTriggers && continuousTriggers.length > 0) {
    for (let i = 0; i < continuousTriggers.length; i++) {
      const trig = continuousTriggers[i];
      if (trig.endIndex > trig.startIndex && trig.triggerParam > 0) {
        const block = renderSingleActionGroupXml(
          [trig.action],
          -1,
          nextGroupId(),
          trig.startIndex,
          trig.endIndex,
          trig.triggerType,
          drone,
          indent,
          trig.triggerParam,
        );
        out = out.length > 0 ? `${out}\n${block}` : block;
      }
    }
  }

  return out;
}

function getPreparedCoordStrs(prepared: PreparedFolderWaypoints): string[] {
  if (prepared.coordStrs) return prepared.coordStrs;
  const wps = prepared.waypoints;
  const n = wps.length;
  const strs = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const wp = wps[i];
    strs[i] = fmtCoord(wp.lng, wp.lat);
  }
  prepared.coordStrs = strs;
  return strs;
}

function getPreparedActionGroupXmls(
  prepared: PreparedFolderWaypoints,
  drone: DroneProfile,
): string[] {
  if (prepared.actionGroupXmls && prepared.actionGroupDrone === drone) {
    return prepared.actionGroupXmls;
  }
  const wps = prepared.waypoints;
  const n = wps.length;
  const hasTriggers = prepared.triggersByStartLocal.size > 0;
  const xmls = new Array<string>(n);
  let groupCounter = 0;
  const nextGroupId = () => groupCounter++;
  for (let i = 0; i < n; i++) {
    const wp = wps[i];
    const legTriggers = hasTriggers
      ? prepared.triggersByStartLocal.get(i)
      : undefined;
    xmls[i] =
      wp.actions.length > 0 || (legTriggers && legTriggers.length > 0)
        ? renderActionGroupsForWaypoint(
            wp.actions,
            legTriggers,
            nextGroupId,
            i,
            n,
            drone,
            '        ',
          )
        : '';
  }
  prepared.actionGroupDrone = drone;
  prepared.actionGroupXmls = xmls;
  return xmls;
}

function buildTemplateKmlInternal(
  mission: Mission,
  compiled: CompiledWayline,
  author?: string,
  options?: { djiStrictMode?: boolean },
): {
  templateKml: string;
  emittedTemplateType: string;
  emitAsWaypointPlacemarks: boolean;
  preparedTpl: PreparedFolderWaypoints | undefined;
} {
  assertValidCompiledWaypoints(compiled.waypoints);
  const djiStrictMode = Boolean(options?.djiStrictMode);
  const drone = compiled.drone;
  const c = mission.config;
  const createMs = Number.isFinite(Date.parse(mission.createdAt))
    ? Date.parse(mission.createdAt)
    : Date.now();
  const updateMs = Number.isFinite(Date.parse(mission.updatedAt))
    ? Date.parse(mission.updatedAt)
    : createMs;
  const authorName = author ?? mission.author ?? 'OpenWayline';
  const surfaceFollow =
    c.heightMode === 'aboveGroundLevel' || c.heightMode === 'realTimeFollowSurface'
      ? 1
      : 0;
  const autoSpeed = clampSpeedForWpml(
    c.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone,
  );
  const imageFormat = drone.camera.defaultImageFormat ?? 'wide';

  // Effective template height: use the active survey/corridor/patrol altitude when set
  // so strict/external template.kml `<wpml:globalShootHeight>` and `<wpml:globalHeight>`
  // preserve exact survey altitude on round-trip (R1-C02).
  let effectiveTemplateHeightM = safeNum(c.globalAltitudeM, 60);
  if (
    (compiled.wpmlTemplateType === 'mapping2d' ||
      compiled.wpmlTemplateType === 'mapping3d') &&
    mission.areaParams
  ) {
    const ap = mission.areaParams;
    const rawAreaAlt =
      ap.useGsd &&
      ap.targetGsdCm &&
      Number.isFinite(ap.targetGsdCm) &&
      ap.targetGsdCm > 0
        ? computeAltitudeForGsd(ap.targetGsdCm, drone.camera)
        : Number.isFinite(ap.altitudeM) && ap.altitudeM > 0
          ? ap.altitudeM
          : safeNum(c.globalAltitudeM, 80);
    effectiveTemplateHeightM = Math.max(5, rawAreaAlt);
  } else if (compiled.wpmlTemplateType === 'mappingStrip' && mission.stripParams) {
    const sp = mission.stripParams;
    const rawStripAlt =
      Number.isFinite(sp.altitudeM) && sp.altitudeM > 0
        ? sp.altitudeM
        : safeNum(c.globalAltitudeM, 80);
    effectiveTemplateHeightM = Math.max(5, rawStripAlt);
  } else if (
    compiled.wpmlTemplateType === 'targetDetection' &&
    mission.patrolParams
  ) {
    const pp = mission.patrolParams;
    if (Number.isFinite(pp.altitudeM) && pp.altitudeM > 0) {
      effectiveTemplateHeightM = Math.max(5, pp.altitudeM);
    }
  }

  // Official DJI Pilot 2 / FlightHub 2 templateType mapping:
  // - `facade` ALWAYS emits `mapping2d` + `<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>`
  // - In `djiStrictMode`, non-standard templates (`mappingPrism`, `mappingCylinder`, `targetDetection`)
  //   compile to standard `waypoint` in `template.kml` with zero custom tags.
  let emittedTemplateType: string = compiled.wpmlTemplateType;
  let emitAsWaypointPlacemarks = compiled.wpmlTemplateType === 'waypoint';

  if (compiled.wpmlTemplateType === 'facade') {
    emittedTemplateType = 'mapping2d';
  } else if (
    djiStrictMode &&
    emittedTemplateType !== 'waypoint' &&
    emittedTemplateType !== 'mapping2d' &&
    emittedTemplateType !== 'mapping3d' &&
    emittedTemplateType !== 'mappingStrip'
  ) {
    emittedTemplateType = 'waypoint';
    emitAsWaypointPlacemarks = true;
  }

  let templateBody = '';
  let preparedTpl: PreparedFolderWaypoints | undefined;

  if (emitAsWaypointPlacemarks) {
    const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
    const tplExecMode = resolveExecuteHeightMode(c.heightMode, hasDem);
    preparedTpl = getOrPrepareSingleFolder(
      compiled,
      mission,
      drone,
      tplExecMode,
    );
    const sanitizedWps = preparedTpl.waypoints;
    const coordStrs = getPreparedCoordStrs(preparedTpl);
    const actionGroupXmls = getPreparedActionGroupXmls(preparedTpl, drone);
    const totalWps = sanitizedWps.length;
    const placemarks = new Array<string>(totalWps);
    const autoSpeedStr = autoSpeed.toFixed(2);
    const globalHeadingEsc = escapeXml(c.globalHeadingMode);
    const globalTurnEsc = escapeXml(c.globalTurnMode);

    for (let idx = 0; idx < totalWps; idx++) {
      const wp = sanitizedWps[idx];
      const actionXml = actionGroupXmls[idx];
      const useGlobalH =
        Math.abs(wp.alt - effectiveTemplateHeightM) < 0.01 ? 1 : 0;
      const useGlobalSpd = wp.useGlobalSpeed === false ? 0 : 1;
      const spd = clampSpeedForWpml(wp.speedMs, autoSpeed, drone);
      const spdStr = spd === autoSpeed ? autoSpeedStr : spd.toFixed(2);
      const effectiveTurnMode = wp.turnMode ?? c.globalTurnMode;
      const dampingVal = safeNum(wp.turnDampingDistM, 0);
      const useGlobalTurn =
        effectiveTurnMode === c.globalTurnMode && dampingVal === 0 ? 1 : 0;
      const validPoi =
        wp.poiPoint && isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat);
      const effHMode = wp.headingMode ?? c.globalHeadingMode;
      const effHModeEsc =
        effHMode === c.globalHeadingMode ? globalHeadingEsc : escapeXml(effHMode);
      const poiXml = validPoi
        ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint!.lat.toFixed(7)},${wp.poiPoint!.lng.toFixed(7)},${safeNum(wp.poiPoint!.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
        : '';
      const turnParamXml =
        useGlobalTurn === 0
          ? `\n        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${effectiveTurnMode === c.globalTurnMode ? globalTurnEsc : escapeXml(effectiveTurnMode)}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${dampingVal === 0 ? '0.00' : dampingVal.toFixed(2)}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>`
          : '';
      const ellipH = wp.ellipsoidAlt;
      const altStr = wp.alt.toFixed(2);
      const ellipStr =
        ellipH === undefined || ellipH === wp.alt
          ? altStr
          : safeNum(ellipH, 0).toFixed(2);
      const rawHead = wp.headingDeg;
      const headStr =
        rawHead === undefined || rawHead === 0
          ? '0.00'
          : normalizeSignedAngleDeg(safeNum(rawHead, 0)).toFixed(2);
      const pitchVal = wp.gimbalPitchDeg;
      const pitchStr =
        pitchVal === -90
          ? '-90.00'
          : pitchVal === -45 || pitchVal === undefined
            ? '-45.00'
            : safeNum(pitchVal, -45).toFixed(2);

      placemarks[idx] = `      <Placemark>
        <Point>
          <coordinates>${coordStrs[idx]}</coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:ellipsoidHeight>${ellipStr}</wpml:ellipsoidHeight>
        <wpml:height>${altStr}</wpml:height>
        <wpml:useGlobalHeight>${useGlobalH}</wpml:useGlobalHeight>
        <wpml:useGlobalSpeed>${useGlobalSpd}</wpml:useGlobalSpeed>
        <wpml:waypointSpeed>${spdStr}</wpml:waypointSpeed>
        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${effHModeEsc}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${headStr}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poiXml}
        </wpml:waypointHeadingParam>
        <wpml:useGlobalTurnParam>${useGlobalTurn}</wpml:useGlobalTurnParam>${turnParamXml}
        <wpml:gimbalPitchAngle>${pitchStr}</wpml:gimbalPitchAngle>${actionXml ? `\n${actionXml}` : ''}
      </Placemark>`;
    }
    templateBody = placemarks.join('\n');
  } else if (
    (compiled.wpmlTemplateType === 'mapping2d' ||
      compiled.wpmlTemplateType === 'mapping3d') &&
    mission.areaParams
  ) {
    const ap = mission.areaParams;
    const obliqueBlock =
      compiled.wpmlTemplateType === 'mapping3d'
        ? `\n      <wpml:inclinedGimbalPitch>${safeNum(ap.obliqueGimbalPitchDeg, -45).toFixed(2)}</wpml:inclinedGimbalPitch>
      <wpml:inclinedFlightSpeed>${clampSpeedForWpml(ap.obliqueSpeedMs, autoSpeed, drone).toFixed(2)}</wpml:inclinedFlightSpeed>`
        : '';
    templateBody = `      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(safeNum(ap.frontOverlapPct, 80))}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(safeNum(ap.sideOverlapPct, 70))}</wpml:orthoCameraOverlapW>${
          compiled.wpmlTemplateType === 'mapping3d'
            ? `\n        <wpml:inclinedCameraOverlapH>${Math.round(safeNum(ap.frontOverlapPct, 80))}</wpml:inclinedCameraOverlapH>
        <wpml:inclinedCameraOverlapW>${Math.round(safeNum(ap.sideOverlapPct, 70))}</wpml:inclinedCameraOverlapW>`
            : ''
        }
      </wpml:overlap>
      <wpml:direction>${Math.round(safeNum(ap.flightAngleDeg, 0))}</wpml:direction>
      <wpml:margin>${safeNum(ap.marginM, 0).toFixed(2)}</wpml:margin>
      <wpml:elevationOptimizeEnable>${ap.elevationOptimize ? 1 : 0}</wpml:elevationOptimizeEnable>
      <wpml:shootType>${escapeXml(ap.shootMode)}</wpml:shootType>${obliqueBlock}
      <Placemark>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(ap.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'mappingStrip' && mission.stripParams) {
    const sp = mission.stripParams;
    templateBody = `      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(safeNum(sp.frontOverlapPct, 80))}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(safeNum(sp.sideOverlapPct, 70))}</wpml:orthoCameraOverlapW>
      </wpml:overlap>
      <wpml:leftExtend>${safeNum(sp.leftExtendM, 0).toFixed(2)}</wpml:leftExtend>
      <wpml:rightExtend>${safeNum(sp.rightExtendM, 0).toFixed(2)}</wpml:rightExtend>
      <wpml:cuttingDistance>${safeNum(sp.cuttingDistanceM, 0).toFixed(2)}</wpml:cuttingDistance>
      <wpml:includeCenterEnable>${sp.includeCenterLine ? 1 : 0}</wpml:includeCenterEnable>
      <wpml:shootType>${escapeXml(sp.shootMode)}</wpml:shootType>
      <Placemark>
        <LineString>
          <coordinates>
            ${fmtLineCoords(sp.polyline)}
          </coordinates>
        </LineString>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'facade' && mission.facadeParams) {
    const fp = mission.facadeParams;
    const extendedFacadeTags = djiStrictMode
      ? ''
      : `\n      <wpml:standoffDistance>${safeNum(fp.standoffDistanceM, 15).toFixed(2)}</wpml:standoffDistance>
      <wpml:bottomHeight>${safeNum(fp.bottomHeightM, 10).toFixed(2)}</wpml:bottomHeight>
      <wpml:topHeight>${safeNum(fp.topHeightM, 50).toFixed(2)}</wpml:topHeight>
      <wpml:inclinationAngle>${safeNum(fp.inclinationDeg, 0).toFixed(2)}</wpml:inclinationAngle>`;
    templateBody = `      <wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>
      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(safeNum(fp.frontOverlapPct, 75))}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(safeNum(fp.sideOverlapPct, 70))}</wpml:orthoCameraOverlapW>
      </wpml:overlap>${extendedFacadeTags}
      <Placemark>
        <LineString>
          <coordinates>
            ${fmtLineCoords(fp.baseline)}
          </coordinates>
        </LineString>
      </Placemark>`;
  } else if (
    (compiled.wpmlTemplateType === 'mappingPrism' ||
      compiled.wpmlTemplateType === 'mappingCylinder') &&
    mission.solidParams
  ) {
    const sp = mission.solidParams;
    const geomXml =
      sp.shape === 'prism' && sp.footprint && sp.footprint.length >= 3
        ? `<Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(sp.footprint)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>`
        : `<Point>
          <coordinates>${fmtCoord(sp.center.lng, sp.center.lat)}</coordinates>
        </Point>`;
    templateBody = `      <wpml:standoffDistance>${safeNum(sp.standoffDistanceM, 15).toFixed(2)}</wpml:standoffDistance>
      <wpml:radius>${safeNum(sp.radiusM, 20).toFixed(2)}</wpml:radius>
      <wpml:bottomHeight>${safeNum(sp.bottomHeightM, 15).toFixed(2)}</wpml:bottomHeight>
      <wpml:topHeight>${safeNum(sp.topHeightM, 60).toFixed(2)}</wpml:topHeight>
      <Placemark>
        ${geomXml}
      </Placemark>`;
  } else if (
    compiled.wpmlTemplateType === 'targetDetection' &&
    mission.patrolParams
  ) {
    const pp = mission.patrolParams;
    const geomXml =
      pp.mode === 'area' && pp.polygon.length >= 3
        ? `<Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(pp.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>`
        : `<LineString>
          <coordinates>
            ${fmtLineCoords(pp.route)}
          </coordinates>
        </LineString>`;
    templateBody = `      <wpml:targetDetectionTypes>${escapeXml(pp.targetTypes.join(','))}</wpml:targetDetectionTypes>
      <Placemark>
        ${geomXml}
      </Placemark>`;
  }

  const extendedDataBlock = djiStrictMode
    ? ''
    : `\n    <ExtendedData>
      <Data name="openwayline:schemaVersion">
        <value>1.3.1</value>
      </Data>
      <Data name="openwayline:mission">
        <value><![CDATA[${stripIllegalXml10Chars(JSON.stringify(mission)).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></value>
      </Data>
    </ExtendedData>`;

  const templateKml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <name>${escapeXml(mission.name || 'OpenWayline Mission')}</name>
    <wpml:author>${escapeXml(authorName)}</wpml:author>
    <wpml:createTime>${createMs}</wpml:createTime>
    <wpml:updateTime>${updateMs}</wpml:updateTime>${extendedDataBlock}
${renderMissionConfigXml(mission, drone)}
    <Folder>
      <wpml:templateType>${escapeXml(emittedTemplateType)}</wpml:templateType>
      <wpml:templateId>0</wpml:templateId>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>${escapeXml(c.heightMode)}</wpml:heightMode>
        <wpml:positioningType>${drone.flight.rtkSupported ? 'RTKBaseStation' : 'GPS'}</wpml:positioningType>
        <wpml:globalShootHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:globalShootHeight>
        <wpml:surfaceFollowModeEnable>${surfaceFollow}</wpml:surfaceFollowModeEnable>
        <wpml:surfaceRelativeHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:surfaceRelativeHeight>
      </wpml:waylineCoordinateSysParam>
      <wpml:payloadParam>
        <wpml:payloadPositionIndex>${safeInt(drone.payloadPositionIndex, 0)}</wpml:payloadPositionIndex>
        <wpml:imageFormat>${escapeXml(imageFormat)}</wpml:imageFormat>
      </wpml:payloadParam>
      <wpml:autoFlightSpeed>${autoSpeed.toFixed(2)}</wpml:autoFlightSpeed>
      <wpml:globalHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:globalHeight>
      <wpml:globalWaypointTurnMode>${escapeXml(c.globalTurnMode)}</wpml:globalWaypointTurnMode>
      <wpml:globalUseStraightLine>1</wpml:globalUseStraightLine>
      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
      <wpml:gimbalPitchMode>${escapeXml(c.gimbalPitchMode)}</wpml:gimbalPitchMode>
${templateBody}
    </Folder>
  </Document>
</kml>
`;
  return {
    templateKml,
    emittedTemplateType,
    emitAsWaypointPlacemarks,
    preparedTpl,
  };
}

export function buildTemplateKml(
  mission: Mission,
  compiled: CompiledWayline,
  author?: string,
  options?: { djiStrictMode?: boolean },
): string {
  return buildTemplateKmlInternal(mission, compiled, author, options)
    .templateKml;
}

function buildWaylinesWpmlInternal(
  mission: Mission,
  compiled: CompiledWayline,
): {
  waylinesWpml: string;
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface';
  preparedFolders: PreparedFolderWaypoints[];
} {
  assertValidCompiledWaypoints(compiled.waypoints);
  const drone = compiled.drone;
  const c = mission.config;
  const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
  const executeHeightMode = resolveExecuteHeightMode(c.heightMode, hasDem);
  const rtFollowFlag =
    c.heightMode === 'realTimeFollowSurface'
      ? '\n      <wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>'
      : '';
  const autoSpeed = clampSpeedForWpml(
    c.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone,
  );

  interface RawSlice {
    startIndex: number;
    endIndex: number;
    waypoints: Waypoint[];
    triggers: SegmentActionTrigger[];
    label?: string;
  }

  const rawSlices: RawSlice[] =
    compiled.segments.length > 1
      ? compiled.segments
          .map((seg) => ({
            startIndex: seg.startIndex,
            endIndex: seg.endIndex,
            waypoints: compiled.waypoints.slice(seg.startIndex, seg.endIndex + 1),
            triggers:
              seg.actionTriggers ??
              (compiled.actionTriggers ?? []).filter(
                (t) => t.startIndex >= seg.startIndex && t.endIndex <= seg.endIndex,
              ),
            label: seg.label,
          }))
          .filter((f) => f.waypoints.length > 0)
      : [
          {
            startIndex: 0,
            endIndex: Math.max(0, compiled.waypoints.length - 1),
            waypoints: compiled.waypoints,
            triggers: compiled.actionTriggers ?? [],
            label: mission.name,
          },
        ];

  // Merge any multi-segment slice that deduplicates to < 2 distinct waypoints into its adjacent slice
  // so valid multi-Folder missions never emit an unflyable 1-Placemark <Folder> stub (D2).
  let sIdx = 0;
  while (rawSlices.length > 1 && sIdx < rawSlices.length) {
    const cur = rawSlices[sIdx]!;
    if (countSliceDistinctWaypoints(cur.waypoints, executeHeightMode) < 2) {
      const neighborIdx = sIdx > 0 ? sIdx - 1 : 1;
      const firstIdx = Math.min(sIdx, neighborIdx);
      const a = rawSlices[firstIdx]!;
      const b = rawSlices[firstIdx + 1]!;
      const mergedStart = Math.min(a.startIndex, b.startIndex);
      const mergedEnd = Math.max(a.endIndex, b.endIndex);
      const spanTriggers = (compiled.actionTriggers ?? []).filter(
        (t) => t.startIndex >= mergedStart && t.endIndex <= mergedEnd,
      );
      rawSlices.splice(firstIdx, 2, {
        startIndex: mergedStart,
        endIndex: mergedEnd,
        waypoints: compiled.waypoints.slice(mergedStart, mergedEnd + 1),
        triggers: spanTriggers.length > 0 ? spanTriggers : [...a.triggers, ...b.triggers],
        label: a.label ?? b.label,
      });
      sIdx = Math.max(0, firstIdx);
    } else {
      sIdx += 1;
    }
  }

  const preparedFolders = new Array<PreparedFolderWaypoints>(rawSlices.length);
  const foldersXml = new Array<string>(rawSlices.length);

  for (let waylineId = 0; waylineId < rawSlices.length; waylineId++) {
    const rawSlice = rawSlices[waylineId];
    const prepared =
      rawSlices.length === 1 &&
      rawSlice.waypoints === compiled.waypoints &&
      rawSlice.startIndex === 0
        ? getOrPrepareSingleFolder(compiled, mission, drone, executeHeightMode)
        : prepareDjiFolderWaypoints(
            rawSlice.waypoints,
            rawSlice.startIndex,
            rawSlice.triggers,
            mission,
            drone,
            executeHeightMode,
            compiled.warnings,
          );
    preparedFolders[waylineId] = prepared;
    const sliceWps = prepared.waypoints;
    const segLens = prepared.segLens;

    let sliceDistM = 0;
    let sliceDurSec = 0;
    if (rawSlices.length > 1) {
      for (let i = 0; i < segLens.length; i++) {
        const d3 = segLens[i];
        sliceDistM += d3;
        const spd = clampSpeedForWpml(sliceWps[i].speedMs, autoSpeed, drone);
        sliceDurSec += d3 / spd;
      }
    }
    const rawFolderDist =
      rawSlices.length === 1 ? compiled.stats.totalDistanceM : sliceDistM;
    const rawFolderDur =
      rawSlices.length === 1
        ? compiled.stats.estimatedDurationSec
        : Math.max(1, sliceDurSec);
    const folderDist = Math.max(0, safeNum(rawFolderDist, sliceDistM)).toFixed(
      1,
    );
    const folderDur = Math.max(
      0,
      safeNum(rawFolderDur, Math.max(1, sliceDurSec)),
    ).toFixed(1);

    // Reuse cached coordStrs / actionGroupXmls when buildTemplateKml already populated them
    // (waypoint missions); avoid allocating 2x N cache arrays when waylines.wpml is the sole consumer!
    const cachedCoordStrs = prepared.coordStrs;
    const cachedAgXmls =
      prepared.actionGroupXmls && prepared.actionGroupDrone === drone
        ? prepared.actionGroupXmls
        : undefined;
    const hasTriggers = prepared.triggersByStartLocal.size > 0;
    let groupCounter = 0;
    const nextGroupId = () => groupCounter++;

    const autoSpeedStr = autoSpeed.toFixed(2);
    const globalHeadingEsc = escapeXml(c.globalHeadingMode);
    const globalTurnEsc = escapeXml(c.globalTurnMode);

    const nSlice = sliceWps.length;
    const pmStrings = new Array<string>(nSlice);
    for (let localIdx = 0; localIdx < nSlice; localIdx++) {
      const wp = sliceWps[localIdx];
      const coordStr = cachedCoordStrs
        ? cachedCoordStrs[localIdx]
        : fmtCoord(wp.lng, wp.lat);
      const execH = resolveExecuteHeightValue(wp, executeHeightMode);
      const speed = clampSpeedForWpml(wp.speedMs, autoSpeed, drone);
      const speedStr = speed === autoSpeed ? autoSpeedStr : speed.toFixed(2);
      const headingMode = wp.headingMode ?? c.globalHeadingMode;
      const headingModeEsc =
        headingMode === c.globalHeadingMode
          ? globalHeadingEsc
          : escapeXml(headingMode);
      const rawHead = wp.headingDeg;
      const headStr =
        rawHead === undefined || rawHead === 0
          ? '0.00'
          : normalizeSignedAngleDeg(safeNum(rawHead, 0)).toFixed(2);
      const turnMode = wp.turnMode ?? c.globalTurnMode;
      const turnModeEsc =
        turnMode === c.globalTurnMode ? globalTurnEsc : escapeXml(turnMode);
      const turnDamp = safeNum(wp.turnDampingDistM, 0);
      const turnDampStr = turnDamp === 0 ? '0.00' : turnDamp.toFixed(2);

      const poiXml =
        wp.poiPoint && isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat)
          ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint.lat.toFixed(7)},${wp.poiPoint.lng.toFixed(7)},${safeNum(wp.poiPoint.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
          : '';

      let gimbalXml = '';
      if (wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined) {
        const pVal = wp.gimbalPitchDeg;
        const pStr =
          pVal === -90
            ? '-90.00'
            : pVal === -45
              ? '-45.00'
              : pVal === 0 || pVal === undefined
                ? '0.00'
                : safeNum(pVal, 0).toFixed(2);
        const yVal = wp.gimbalYawDeg;
        const yStr =
          yVal === undefined || yVal === 0
            ? '0.00'
            : normalizeSignedAngleDeg(safeNum(yVal, 0)).toFixed(2);
        gimbalXml = `\n        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>${pStr}</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>${yStr}</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>`;
      }

      let agXml: string;
      if (cachedAgXmls) {
        agXml = cachedAgXmls[localIdx];
      } else {
        const legTriggers = hasTriggers
          ? prepared.triggersByStartLocal.get(localIdx)
          : undefined;
        agXml =
          wp.actions.length > 0 || (legTriggers && legTriggers.length > 0)
            ? renderActionGroupsForWaypoint(
                wp.actions,
                legTriggers,
                nextGroupId,
                localIdx,
                nSlice,
                drone,
                '        ',
              )
            : '';
      }
      const actionGroupXml = agXml.length > 0 ? `\n${agXml}` : '';

      pmStrings[localIdx] = `      <Placemark>
        <Point>
          <coordinates>${coordStr}</coordinates>
        </Point>
        <wpml:index>${localIdx}</wpml:index>
        <wpml:executeHeight>${execH.toFixed(2)}</wpml:executeHeight>
        <wpml:waypointSpeed>${speedStr}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${headingModeEsc}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${headStr}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poiXml}
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${turnModeEsc}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${turnDampStr}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>${wp.useStraightLine === false ? 0 : 1}</wpml:useStraightLine>
        <wpml:isRisky>0</wpml:isRisky>${gimbalXml}${actionGroupXml}
      </Placemark>`;
    }
    const placemarksXml = pmStrings.join('\n');

    foldersXml[waylineId] = `    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>${executeHeightMode}</wpml:executeHeightMode>
      <wpml:waylineId>${waylineId}</wpml:waylineId>
      <wpml:distance>${folderDist}</wpml:distance>
      <wpml:duration>${folderDur}</wpml:duration>
      <wpml:autoFlightSpeed>${autoSpeedStr}</wpml:autoFlightSpeed>${rtFollowFlag}
${placemarksXml}
    </Folder>`;
  }

  const waylinesWpml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
${renderMissionConfigXml(mission, drone)}
${foldersXml.join('\n')}
  </Document>
</kml>
`;

  return { waylinesWpml, executeHeightMode, preparedFolders };
}

export function buildWaylinesWpml(
  mission: Mission,
  compiled: CompiledWayline,
): string {
  return buildWaylinesWpmlInternal(mission, compiled).waylinesWpml;
}

function hasNonFiniteInEmittedAction(act: WaypointAction): boolean {
  if (isNonFiniteEmittedLeaf(act.type)) return true;
  if (act.type === 'orientedShoot' || act.type === 'accurateShoot') {
    return isNonFiniteEmittedLeaf(act.orientedPhotoMode ?? 'normalPhoto');
  }
  if (act.type === 'panoShot') {
    return isNonFiniteEmittedLeaf(act.panoMode ?? 'panoShot_360');
  }
  return false;
}

function hasNonFiniteInPreparedFolder(
  folder: PreparedFolderWaypoints,
  c: Mission['config'],
  forTemplatePlacemarks: boolean,
): boolean {
  const wps = folder.waypoints;
  const hasTriggers = folder.triggersByStartLocal.size > 0;
  for (let i = 0; i < wps.length; i++) {
    const wp = wps[i];
    if (isNonFiniteEmittedLeaf(wp.headingMode ?? c.globalHeadingMode)) {
      return true;
    }
    const effTurn = wp.turnMode ?? c.globalTurnMode;
    if (forTemplatePlacemarks) {
      const dampingVal = safeNum(wp.turnDampingDistM, 0);
      const useGlobalTurn =
        effTurn === c.globalTurnMode && dampingVal === 0 ? 1 : 0;
      if (useGlobalTurn === 0 && isNonFiniteEmittedLeaf(effTurn)) {
        return true;
      }
    } else if (isNonFiniteEmittedLeaf(effTurn)) {
      return true;
    }
    const acts = wp.actions;
    for (let a = 0; a < acts.length; a++) {
      if (hasNonFiniteInEmittedAction(acts[a])) return true;
    }
    if (hasTriggers) {
      const trigs = folder.triggersByStartLocal.get(i);
      if (trigs) {
        for (let t = 0; t < trigs.length; t++) {
          const trig = trigs[t];
          if (trig.endIndex > trig.startIndex && trig.triggerParam > 0) {
            if (
              isNonFiniteEmittedLeaf(trig.triggerType) ||
              hasNonFiniteInEmittedAction(trig.action)
            ) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * Direct structural DJI WPML 1.0.6 18/19-rule compliance verifier operating on
 * `compileMissionToKmz`'s prepared `waylines.wpml` folders without re-tokenizing
 * multi-megabyte XML byte buffers (~0.3 ms vs ~58 ms on 5,000 waypoints).
 */
function verifyCompiledWaylinesDjiCompliance(
  mission: Mission,
  compiled: CompiledWayline,
  emittedTemplateType: string,
  emitAsWaypointPlacemarks: boolean,
  preparedTpl: PreparedFolderWaypoints | undefined,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
  preparedFolders: PreparedFolderWaypoints[],
  strictTemplate: boolean,
): DjiComplianceReport {
  const drone = compiled.drone;
  const c = mission.config;
  const issues: DjiComplianceIssue[] = [];
  const failedRules = new Set<DjiComplianceRuleId>();
  const checkedRules = strictTemplate ? 19 : 18;

  const fail = (issue: DjiComplianceIssue) => {
    issues.push(issue);
    if (issue.severity === 'error') {
      failedRules.add(issue.ruleId);
    }
  };

  // Rule 18: Zero NaN / Infinity tokens anywhere in non-free-text XML leaf tags (V11-04, R1-C08)
  const cfgHasNonFinite =
    isNonFiniteEmittedLeaf(c.flyToWaylineMode) ||
    isNonFiniteEmittedLeaf(c.finishAction) ||
    isNonFiniteEmittedLeaf(c.exitOnRcLost) ||
    isNonFiniteEmittedLeaf(c.executeRcLostAction);

  let tplHasNonFinite =
    cfgHasNonFinite ||
    isNonFiniteEmittedLeaf(emittedTemplateType) ||
    isNonFiniteEmittedLeaf(c.heightMode) ||
    isNonFiniteEmittedLeaf(c.globalTurnMode) ||
    isNonFiniteEmittedLeaf(c.gimbalPitchMode);

  if (!tplHasNonFinite) {
    if (emitAsWaypointPlacemarks && preparedTpl) {
      tplHasNonFinite = hasNonFiniteInPreparedFolder(preparedTpl, c, true);
    } else if (
      (compiled.wpmlTemplateType === 'mapping2d' ||
        compiled.wpmlTemplateType === 'mapping3d') &&
      mission.areaParams
    ) {
      tplHasNonFinite = isNonFiniteEmittedLeaf(mission.areaParams.shootMode);
    } else if (
      compiled.wpmlTemplateType === 'mappingStrip' &&
      mission.stripParams
    ) {
      tplHasNonFinite = isNonFiniteEmittedLeaf(mission.stripParams.shootMode);
    }
  }

  let wlHasNonFinite =
    cfgHasNonFinite || isNonFiniteEmittedLeaf(executeHeightMode);
  if (!wlHasNonFinite) {
    for (let f = 0; f < preparedFolders.length; f++) {
      if (hasNonFiniteInPreparedFolder(preparedFolders[f], c, false)) {
        wlHasNonFinite = true;
        break;
      }
    }
  }

  if (tplHasNonFinite) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'template.kml',
      message: 'template.kml contains non-finite NaN or Infinity value.',
    });
  }
  if (wlHasNonFinite) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains non-finite NaN or Infinity value.',
    });
  }

  // Rule 2: Known drone / payload enum pairing
  const dEnum = safeInt(drone.droneEnumValue, 0);
  const dSub = safeInt(drone.droneSubEnumValue, 0);
  const pEnum = safeInt(drone.payloadEnumValue, 0);
  if (!isKnownDronePayloadPairing(dEnum, dSub, pEnum)) {
    fail({
      ruleId: 'DRONE_PAYLOAD_PAIRING',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: `${dEnum}/${dSub}/${pEnum}`,
      message: `Unknown or mismatched DJI drone/payload enum pairing (${dEnum}/${dSub}, payload ${pEnum}).`,
    });
  } else if (dEnum === 0 && pEnum === 0) {
    fail({
      ruleId: 'DRONE_PAYLOAD_PAIRING',
      severity: strictTemplate ? 'error' : 'warning',
      file: 'waylines.wpml',
      actualValue: '0/0/0',
      expected: 'Real DJI aircraft/payload enum pairing',
      message:
        'Generic Open Drone enum (0/0/0) is not a DJI hardware profile and will be rejected by DJI Pilot 2 / Dock controllers.',
    });
  }

  const droneProfile = findDroneByWpmlEnum(dEnum, dSub, pEnum);

  // Rule 3: missionConfig enum & numeric bounds (numeric values are clamped in renderMissionConfigXml)
  const flyToMode = stripIllegalXml10Chars(String(c.flyToWaylineMode ?? '')).trim();
  if (!VALID_FLY_TO_MODES.has(flyToMode)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: flyToMode,
      expected: 'safely | pointToPoint',
      message: `Invalid flyToWaylineMode "${flyToMode}".`,
    });
  }
  const finishAct = stripIllegalXml10Chars(String(c.finishAction ?? '')).trim();
  if (!VALID_FINISH_ACTIONS.has(finishAct)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: finishAct,
      expected: 'goHome | noAction | autoLand | gotoFirstWaypoint',
      message: `Invalid finishAction "${finishAct}".`,
    });
  }
  const exitRc = stripIllegalXml10Chars(String(c.exitOnRcLost ?? '')).trim();
  if (!VALID_RC_LOST.has(exitRc)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: exitRc,
      expected: 'goContinue | executeLostAction',
      message: `Invalid exitOnRCLost "${exitRc}".`,
    });
  }
  const execRc = stripIllegalXml10Chars(
    String(c.executeRcLostAction ?? ''),
  ).trim();
  if (exitRc === 'executeLostAction' && !VALID_EXEC_RC_LOST.has(execRc)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: execRc,
      expected: 'goBack | landing | hover',
      message: `Invalid executeRCLostAction "${execRc}".`,
    });
  }

  if (preparedFolders.length === 0) {
    fail({
      ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains zero executable <Folder> elements.',
    });
    return finalizeDjiComplianceReport(
      checkedRules,
      failedRules,
      issues,
      strictTemplate,
    );
  }

  const maxHorizSpd = droneProfile.flight.maxHorizontalSpeedMs;
  const minGimbalPitch = droneProfile.gimbal.minPitchDeg;
  const maxGimbalPitch = droneProfile.gimbal.maxPitchDeg;
  const minGimbalYaw = droneProfile.gimbal.minYawDeg;
  const maxGimbalYaw = droneProfile.gimbal.maxYawDeg;
  const supportsFreeYaw = droneProfile.gimbal.supportsFreeYaw;
  const focalMm = droneProfile.camera.focalLengthMm;
  const maxZoom = Math.max(1, droneProfile.camera.maxZoom);
  const minZoomFocal = focalMm * 0.98;
  const maxZoomFocal = focalMm * maxZoom * 1.01;
  const maxZoomFactor = maxZoom * 1.01;
  const autoSpeed = Math.round(
    clampSpeedForWpml(c.globalSpeedMs, drone.flight.defaultSpeedMs, drone) *
      100,
  ) / 100;

  const verifyEmittedAction = (
    act: WaypointAction,
    triggerType: string,
    fIdx: number,
    wpIdx: number,
  ): void => {
    const func = act.type;
    if (
      func === 'gimbalEvenlyRotate' &&
      triggerType !== 'betweenAdjacentPoints'
    ) {
      fail({
        ruleId: 'BETWEEN_POINTS_SPAN',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        waypointIndex: wpIdx,
        actualValue: triggerType || 'missing',
        expected: 'betweenAdjacentPoints',
        message: `Folder #${fIdx} action 'gimbalEvenlyRotate' must use actionTriggerType="betweenAdjacentPoints" (got "${triggerType}").`,
      });
    }

    if (
      func === 'gimbalRotate' ||
      func === 'gimbalEvenlyRotate' ||
      func === 'orientedShoot' ||
      func === 'accurateShoot'
    ) {
      const pitchEn =
        func !== 'gimbalRotate' || act.gimbalPitchDeg !== undefined;
      const fallbackPitch =
        func === 'orientedShoot' || func === 'accurateShoot' ? -45 : 0;
      const pAng =
        Math.round(safeNum(act.gimbalPitchDeg, fallbackPitch) * 100) / 100;
      if (pitchEn && (pAng < minGimbalPitch || pAng > maxGimbalPitch)) {
        fail({
          ruleId: 'GIMBAL_ANGLE_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: pAng,
          expected: `[${minGimbalPitch}, ${maxGimbalPitch}]`,
          message: `Folder #${fIdx} action '${func}' gimbal pitch (${pAng}°) outside ${droneProfile.name} limits.`,
        });
      }

      if (func === 'gimbalRotate' && act.gimbalYawDeg !== undefined) {
        const yAng =
          Math.round(
            normalizeSignedAngleDeg(safeNum(act.gimbalYawDeg, 0)) * 100,
          ) / 100;
        const normYaw = supportsFreeYaw ? yAng : normalizeSignedAngleDeg(yAng);
        if (normYaw < minGimbalYaw || normYaw > maxGimbalYaw) {
          fail({
            ruleId: 'GIMBAL_ANGLE_BOUNDS',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: yAng,
            expected: `[${minGimbalYaw}, ${maxGimbalYaw}]`,
            message: `Folder #${fIdx} gimbalRotate yaw (${yAng}°) outside ${droneProfile.name} limits.`,
          });
        }
      }
    } else if (func === 'zoom') {
      const useFactor = Boolean(act.useFocalFactor);
      const droneMaxZoom = Math.max(1, drone.camera.maxZoom);
      let rawFocalVal: number;
      if (useFactor) {
        rawFocalVal = Math.max(
          1,
          Math.min(droneMaxZoom, safeNum(act.zoomRatio, 1)),
        );
      } else {
        const minF = drone.camera.focalLengthMm;
        const maxF = minF * droneMaxZoom;
        const reqF =
          act.focalLengthMm !== undefined
            ? safeNum(act.focalLengthMm, minF)
            : minF * Math.max(1, safeNum(act.zoomRatio, 1));
        rawFocalVal = Math.max(minF, Math.min(maxF, reqF));
      }
      const focal = Math.round(rawFocalVal * 100) / 100;
      const minBound = useFactor ? 1 : minZoomFocal;
      const maxBound = useFactor ? maxZoomFactor : maxZoomFocal;
      if (focal < minBound || focal > maxBound) {
        fail({
          ruleId: 'ZOOM_FOCAL_LENGTH_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: focal,
          expected: `[${minBound.toFixed(2)}, ${maxBound.toFixed(2)}]`,
          message: `Folder #${fIdx} zoom focalLength (${rawFocalVal.toFixed(2)}) outside ${droneProfile.name} physical range.`,
        });
      }
    }

    if (func === 'orientedShoot') {
      fail({
        ruleId: 'ORIENTED_SHOOT_MD5',
        severity: strictTemplate ? 'error' : 'warning',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        waypointIndex: wpIdx,
        actualValue: '00000000000000000000000000000000',
        expected:
          'Non-zero reference photo MD5 (or use rotateYaw + gimbalRotate + takePhoto)',
        message: `Folder #${fIdx} orientedShoot has empty/zero orientedFileMD5; DJI Dock 2/3 and Pilot 2 may reject placeholder orientedShoot without a reference photo.`,
      });
    }
  };

  const ptA = { lng: 0, lat: 0 };
  const ptB = { lng: 0, lat: 0 };

  for (let fIdx = 0; fIdx < preparedFolders.length; fIdx++) {
    const folder = preparedFolders[fIdx];
    if (autoSpeed < 1 || autoSpeed > maxHorizSpd) {
      fail({
        ruleId: 'WAYPOINT_SPEED_BOUNDS',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: autoSpeed,
        expected: `[1, ${maxHorizSpd}]`,
        message: `Folder #${fIdx} autoFlightSpeed (${autoSpeed.toFixed(2)}) outside [1, ${maxHorizSpd}] m/s.`,
      });
    }

    const sliceWps = folder.waypoints;
    const pmCount = sliceWps.length;
    if (pmCount < 2) {
      fail({
        ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: pmCount,
        expected: '>= 2',
        message:
          pmCount === 0
            ? `Folder #${fIdx} contains zero waypoint <Placemark> elements (DJI WPML 1.0.6 requires at least 2 waypoints per executable wayline).`
            : `Folder #${fIdx} contains only 1 waypoint <Placemark>; DJI flight controllers require at least 2 distinct waypoints per executable wayline.`,
      });
      if (pmCount === 0) {
        continue;
      }
    }

    for (let i = 0; i < pmCount; i++) {
      const wp = sliceWps[i];
      const wpSpeed =
        Math.round(clampSpeedForWpml(wp.speedMs, autoSpeed, drone) * 100) / 100;
      if (wpSpeed < 1 || wpSpeed > maxHorizSpd) {
        fail({
          ruleId: 'WAYPOINT_SPEED_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: wpSpeed,
          expected: `[1, ${maxHorizSpd}]`,
          message: `Folder #${fIdx} WP #${i} speed (${wpSpeed.toFixed(2)}) outside [1, ${maxHorizSpd}] m/s.`,
        });
      }

      const turnMode = stripIllegalXml10Chars(
        String(wp.turnMode ?? c.globalTurnMode),
      ).trim();
      const dampingDist =
        Math.round(safeNum(wp.turnDampingDistM, 0) * 100) / 100;

      if (i === 0 || i === pmCount - 1) {
        if (
          turnMode !== 'toPointAndStopWithDiscontinuityCurvature' ||
          Math.abs(dampingDist) > 1e-6
        ) {
          fail({
            ruleId: 'FIRST_LAST_STOP_TURN',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: `${turnMode} (${dampingDist}m)`,
            expected: 'toPointAndStopWithDiscontinuityCurvature (0m)',
            message: `Folder #${fIdx} ${i === 0 ? 'first' : 'last'} WP #${i} must use toPointAndStopWithDiscontinuityCurvature with dampingDist=0.`,
          });
        }
      } else if (
        CURVED_TURN_MODES.has(turnMode as WaypointTurnMode) &&
        dampingDist < 0.2
      ) {
        fail({
          ruleId: 'TURN_DAMPING_INVARIANT',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: dampingDist,
          expected: '>= 0.2 m',
          message: `Folder #${fIdx} curved WP #${i} (${turnMode}) has dampingDist ${dampingDist}m < 0.2m minimum.`,
        });
      } else if (STOP_TURN_MODES_SET.has(turnMode) && Math.abs(dampingDist) > 1e-6) {
        fail({
          ruleId: 'TURN_DAMPING_INVARIANT',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: dampingDist,
          expected: '0 m (stop turn mode)',
          message: `Folder #${fIdx} stop-turn WP #${i} (${turnMode}) must have waypointTurnDampingDist = 0 (got ${dampingDist}m).`,
        });
      }

      if (wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined) {
        const gPitch =
          Math.round(safeNum(wp.gimbalPitchDeg, 0) * 100) / 100;
        if (gPitch < minGimbalPitch || gPitch > maxGimbalPitch) {
          fail({
            ruleId: 'GIMBAL_ANGLE_BOUNDS',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: gPitch,
            expected: `[${minGimbalPitch}, ${maxGimbalPitch}]`,
            message: `Folder #${fIdx} WP #${i} gimbal pitch (${gPitch}°) exceeds ${droneProfile.name} limits.`,
          });
        }
        const gYaw =
          Math.round(
            normalizeSignedAngleDeg(safeNum(wp.gimbalYawDeg, 0)) * 100,
          ) / 100;
        const normYaw = supportsFreeYaw ? gYaw : normalizeSignedAngleDeg(gYaw);
        if (normYaw < minGimbalYaw || normYaw > maxGimbalYaw) {
          fail({
            ruleId: 'GIMBAL_ANGLE_BOUNDS',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: gYaw,
            expected: `[${minGimbalYaw}, ${maxGimbalYaw}]`,
            message: `Folder #${fIdx} WP #${i} gimbal yaw (${gYaw}°) exceeds ${droneProfile.name} limits.`,
          });
        }
      }
    }

    // Rules 5 & 8: Only recompute Haversine on rounded .toFixed(7) coords if segLens is within 0.05m of boundary
    const segLens = folder.segLens;
    for (let i = 0; i < pmCount - 1; i++) {
      const approxLen = segLens[i];
      const d0 =
        Math.round(safeNum(sliceWps[i].turnDampingDistM, 0) * 100) / 100;
      const d1 =
        Math.round(safeNum(sliceWps[i + 1].turnDampingDistM, 0) * 100) / 100;
      const dampingSum = d0 + d1;

      if (
        approxLen < 0.55 ||
        (dampingSum > 0 && dampingSum >= approxLen - 0.05)
      ) {
        ptA.lng = Number(sliceWps[i].lng.toFixed(7));
        ptA.lat = Number(sliceWps[i].lat.toFixed(7));
        ptB.lng = Number(sliceWps[i + 1].lng.toFixed(7));
        ptB.lat = Number(sliceWps[i + 1].lat.toFixed(7));
        const horiz = haversineDistanceM(ptA, ptB);
        const dz =
          resolveExecuteHeightValue(sliceWps[i + 1], executeHeightMode) -
          resolveExecuteHeightValue(sliceWps[i], executeHeightMode);
        const dist3d = Math.hypot(horiz, dz);

        if (dist3d < 0.5) {
          fail({
            ruleId: 'MIN_WAYPOINT_SPACING',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i + 1,
            actualValue: Number(dist3d.toFixed(3)),
            expected: '>= 0.5 m',
            message: `Folder #${fIdx} consecutive waypoints #${i} -> #${i + 1} are only ${dist3d.toFixed(3)}m apart (< 0.5m DJI minimum).`,
          });
        }
        if (dampingSum > 0 && dampingSum >= dist3d) {
          fail({
            ruleId: 'TURN_DAMPING_INVARIANT',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: Number(dampingSum.toFixed(2)),
            expected: `< ${dist3d.toFixed(2)} m`,
            message: `Folder #${fIdx} leg #${i}->#${i + 1} damping sum (${dampingSum.toFixed(2)}m) >= leg length (${dist3d.toFixed(2)}m).`,
          });
        }
      }
    }

    // Rules 14b, 15, 16, 17: Action parameters in exact emitted actionGroup order
    const hasTriggers = folder.triggersByStartLocal.size > 0;
    for (let i = 0; i < pmCount; i++) {
      const acts = sliceWps[i].actions;
      let hasBetween = false;
      for (let a = 0; a < acts.length; a++) {
        const act = acts[a];
        if (act.type === 'gimbalEvenlyRotate') {
          hasBetween = true;
        } else {
          verifyEmittedAction(act, 'reachPoint', fIdx, i);
        }
      }
      if (hasBetween) {
        const betweenTrig =
          pmCount >= 2 ? 'betweenAdjacentPoints' : 'reachPoint';
        for (let a = 0; a < acts.length; a++) {
          const act = acts[a];
          if (act.type === 'gimbalEvenlyRotate') {
            verifyEmittedAction(act, betweenTrig, fIdx, i);
          }
        }
      }
      if (hasTriggers) {
        const legTriggers = folder.triggersByStartLocal.get(i);
        if (legTriggers) {
          for (let t = 0; t < legTriggers.length; t++) {
            const trig = legTriggers[t];
            if (trig.endIndex > trig.startIndex && trig.triggerParam > 0) {
              verifyEmittedAction(trig.action, trig.triggerType, fIdx, i);
            }
          }
        }
      }
    }
  }

  return finalizeDjiComplianceReport(
    checkedRules,
    failedRules,
    issues,
    strictTemplate,
  );
}

/**
 * Compiles an OpenWayline Mission into a real-DJI WPML 1.0.6 `.kmz` archive
 * containing `wpmz/template.kml` and `wpmz/waylines.wpml`, and runs the 18-rule
 * DJI hardware compliance linter on the produced archive.
 */
export function compileMissionToKmz(
  mission: Mission,
  options?: CompileKmzOptions,
): CompileKmzResult {
  const compiled = planMission(mission, options);
  const strictTemplate = Boolean(options?.djiStrictMode);
  const {
    templateKml,
    emittedTemplateType,
    emitAsWaypointPlacemarks,
    preparedTpl,
  } = buildTemplateKmlInternal(mission, compiled, options?.author, {
    djiStrictMode: strictTemplate,
  });
  const { waylinesWpml, executeHeightMode, preparedFolders } =
    buildWaylinesWpmlInternal(mission, compiled);

  const djiCompliance = verifyCompiledWaylinesDjiCompliance(
    mission,
    compiled,
    emittedTemplateType,
    emitAsWaypointPlacemarks,
    preparedTpl,
    executeHeightMode,
    preparedFolders,
    strictTemplate,
  );

  const tplBytes = utf8Encoder.encode(templateKml);
  const wlBytes = utf8Encoder.encode(waylinesWpml);

  const kmzBytes = fastZipKmz({
    'wpmz/template.kml': tplBytes,
    'wpmz/waylines.wpml': wlBytes,
  });

  return {
    kmzBytes,
    templateKml,
    waylinesWpml,
    compiled,
    stats: compiled.stats,
    safety: compiled.safety,
    djiCompliance,
  };
}
