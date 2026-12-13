import { strToU8, zipSync } from 'fflate';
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
import { validateDjiWpmlCompliance } from './djiCompliance.js';

const CURVED_TURN_MODES = new Set<WaypointTurnMode>([
  'coordinateTurn',
  'toPointAndPassWithContinuityCurvature',
]);

/**
 * Matches characters disallowed by W3C XML 1.0 Fifth Edition §2.2 `Char`
 * (C0 controls except TAB/LF/CR, UTF-16 unpaired surrogates, and U+FFFE/U+FFFF),
 * which C `libexpat` on DJI Android controllers rejects as malformed XML (R4-C02).
 */
const ILLEGAL_XML10_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function stripIllegalXml10Chars(str: string): string {
  return str.replace(ILLEGAL_XML10_CHARS_RE, '');
}

function escapeXml(str: string): string {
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
  if (executeHeightMode === 'WGS84') {
    return Number(safeNum(wp.ellipsoidAlt ?? wp.alt, 0).toFixed(2));
  }
  return Number(safeNum(wp.alt, 0).toFixed(2));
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
  triggersByStartLocal: Map<number, SegmentActionTrigger[]>;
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
    return { waypoints: [], triggersByStartLocal: new Map() };
  }

  // Step 1: Deduplicate consecutive waypoints < 0.6 m (3D)
  const kept: Waypoint[] = [];
  const oldLocalToNewLocal: number[] = new Array(sliceWps.length).fill(0);

  for (let i = 0; i < sliceWps.length; i++) {
    const wp = sliceWps[i];
    if (kept.length === 0) {
      oldLocalToNewLocal[i] = 0;
      kept.push({ ...wp, actions: wp.actions.map((a) => ({ ...a })) });
      continue;
    }
    const prev = kept[kept.length - 1];
    const d3 = dist3dBetween(prev, wp, executeHeightMode);
    if (d3 < MIN_CONSECUTIVE_WP_SPACING_M) {
      // Merge actions onto previous waypoint so no camera/gimbal command is lost
      if (wp.actions.length > 0) {
        prev.actions.push(...wp.actions.map((a) => ({ ...a })));
      }
      oldLocalToNewLocal[i] = kept.length - 1;
    } else {
      oldLocalToNewLocal[i] = kept.length;
      kept.push({ ...wp, actions: wp.actions.map((a) => ({ ...a })) });
    }
  }

  const n = kept.length;
  const segLens: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    segLens.push(dist3dBetween(kept[i], kept[i + 1], executeHeightMode));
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
    for (let a = 0; a < kept[0].actions.length; a++) {
      if (kept[0].actions[a].type === 'gimbalEvenlyRotate') {
        kept[0].actions[a] = {
          ...kept[0].actions[a],
          type: 'gimbalRotate',
        };
        warnings.push(
          'Single-waypoint mission converted gimbalEvenlyRotate to gimbalRotate (betweenAdjacentPoints requires >= 2 waypoints).',
        );
      }
    }
  } else if (n >= 2) {
    const lastWp = kept[n - 1];
    const lastBetween: WaypointAction[] = [];
    const lastKeep: WaypointAction[] = [];
    for (const act of lastWp.actions) {
      if (act.type === 'gimbalEvenlyRotate') {
        lastBetween.push(act);
      } else {
        lastKeep.push(act);
      }
    }
    if (lastBetween.length > 0) {
      lastWp.actions = lastKeep;
      kept[n - 2].actions.push(...lastBetween);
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

  return { waypoints: kept, triggersByStartLocal };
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
        <wpml:droneEnumValue>${drone.droneEnumValue}</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>${drone.droneSubEnumValue}</wpml:droneSubEnumValue>
      </wpml:droneInfo>
      <wpml:payloadInfo>
        <wpml:payloadEnumValue>${drone.payloadEnumValue}</wpml:payloadEnumValue>
        <wpml:payloadSubEnumValue>${drone.payloadSubEnumValue}</wpml:payloadSubEnumValue>
        <wpml:payloadPositionIndex>${drone.payloadPositionIndex}</wpml:payloadPositionIndex>
      </wpml:payloadInfo>
    </wpml:missionConfig>`;
}

function renderActionXml(
  action: WaypointAction,
  actionId: number,
  drone: DroneProfile,
  indent: string,
): string {
  const posIdx = drone.payloadPositionIndex;
  const lens = action.payloadLensIndex ?? drone.camera.defaultImageFormat ?? 'wide';
  const useGlobalLens = action.useGlobalPayloadLensIndex === false ? 0 : 1;
  const lines: string[] = [];

  lines.push(`${indent}<wpml:action>`);
  lines.push(`${indent}  <wpml:actionId>${actionId}</wpml:actionId>`);
  lines.push(
    `${indent}  <wpml:actionActuatorFunc>${escapeXml(action.type)}</wpml:actionActuatorFunc>`,
  );
  lines.push(`${indent}  <wpml:actionActuatorFuncParam>`);

  switch (action.type) {
    case 'takePhoto':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'startRecord':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'stopRecord':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      break;

    case 'gimbalRotate': {
      const pitchEn = action.gimbalPitchDeg !== undefined ? 1 : 0;
      const yawEn = action.gimbalYawDeg !== undefined ? 1 : 0;
      const rollEn = action.gimbalRollDeg !== undefined ? 1 : 0;
      lines.push(`${indent}    <wpml:gimbalHeadingYawBase>north</wpml:gimbalHeadingYawBase>`);
      lines.push(`${indent}    <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateEnable>${pitchEn}</wpml:gimbalPitchRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${safeNum(action.gimbalPitchDeg, 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateEnable>${rollEn}</wpml:gimbalRollRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateEnable>${yawEn}</wpml:gimbalYawRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0)).toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>`);
      lines.push(`${indent}    <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'gimbalEvenlyRotate':
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${safeNum(action.gimbalPitchDeg, 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;

    case 'zoom': {
      const useFactor = Boolean(action.useFocalFactor);
      const maxZoom = Math.max(1, drone.camera.maxZoom);
      if (useFactor) {
        const factor = Math.max(
          1,
          Math.min(maxZoom, safeNum(action.zoomRatio, 1)),
        );
        lines.push(`${indent}    <wpml:focalLength>${factor.toFixed(2)}</wpml:focalLength>`);
        lines.push(`${indent}    <wpml:isUseFocalFactor>1</wpml:isUseFocalFactor>`);
      } else {
        const minFocal = drone.camera.focalLengthMm;
        const maxFocal = drone.camera.focalLengthMm * maxZoom;
        const rawFocal =
          action.focalLengthMm !== undefined
            ? safeNum(action.focalLengthMm, minFocal)
            : minFocal * Math.max(1, safeNum(action.zoomRatio, 1));
        const clampedFocal = Math.max(minFocal, Math.min(maxFocal, rawFocal));
        lines.push(`${indent}    <wpml:focalLength>${clampedFocal.toFixed(2)}</wpml:focalLength>`);
        lines.push(`${indent}    <wpml:isUseFocalFactor>0</wpml:isUseFocalFactor>`);
      }
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'hover':
      lines.push(`${indent}    <wpml:hoverTime>${Math.max(0.5, safeNum(action.hoverTimeSec, 2)).toFixed(1)}</wpml:hoverTime>`);
      break;

    case 'rotateYaw':
      lines.push(`${indent}    <wpml:aircraftHeading>${normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, 0)).toFixed(2)}</wpml:aircraftHeading>`);
      lines.push(`${indent}    <wpml:aircraftPathMode>clockwise</wpml:aircraftPathMode>`);
      break;

    case 'orientedShoot':
    case 'accurateShoot': {
      const pitch = safeNum(action.gimbalPitchDeg, -45);
      const yaw = normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0));
      const heading = normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, yaw));
      const minFocal = drone.camera.focalLengthMm;
      const maxFocal = minFocal * Math.max(1, drone.camera.maxZoom);
      const focal = Math.max(
        minFocal,
        Math.min(maxFocal, safeNum(action.focalLengthMm, minFocal)),
      );
      const actionUuid = toWpmlActionUuid(action.id || `oriented_${actionId}`);
      const orientedFilePath = `${(action.fileSuffix || actionUuid).replace(/[^a-zA-Z0-9._-]/g, '_')}.jpg`;
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${pitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${yaw.toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:focusX>${safeNum(action.focusX, 0)}</wpml:focusX>`);
      lines.push(`${indent}    <wpml:focusY>${safeNum(action.focusY, 0)}</wpml:focusY>`);
      lines.push(`${indent}    <wpml:focusRegionWidth>0</wpml:focusRegionWidth>`);
      lines.push(`${indent}    <wpml:focusRegionHeight>0</wpml:focusRegionHeight>`);
      lines.push(`${indent}    <wpml:focalLength>${focal.toFixed(2)}</wpml:focalLength>`);
      lines.push(`${indent}    <wpml:aircraftHeading>${heading.toFixed(2)}</wpml:aircraftHeading>`);
      lines.push(`${indent}    <wpml:accurateFrameValid>0</wpml:accurateFrameValid>`);
      lines.push(`${indent}    <wpml:targetAngle>0</wpml:targetAngle>`);
      lines.push(`${indent}    <wpml:actionUUID>${escapeXml(actionUuid)}</wpml:actionUUID>`);
      lines.push(`${indent}    <wpml:imageWidth>${action.imageWidthPx ?? drone.camera.imageWidthPx}</wpml:imageWidth>`);
      lines.push(`${indent}    <wpml:imageHeight>${action.imageHeightPx ?? drone.camera.imageHeightPx}</wpml:imageHeight>`);
      lines.push(`${indent}    <wpml:AFPos>${action.afPos ?? 0}</wpml:AFPos>`);
      lines.push(`${indent}    <wpml:gimbalPort>${posIdx}</wpml:gimbalPort>`);
      lines.push(`${indent}    <wpml:orientedCameraType>${drone.payloadEnumValue}</wpml:orientedCameraType>`);
      lines.push(`${indent}    <wpml:orientedFilePath>${escapeXml(orientedFilePath)}</wpml:orientedFilePath>`);
      lines.push(`${indent}    <wpml:orientedFileMD5>00000000000000000000000000000000</wpml:orientedFileMD5>`);
      lines.push(`${indent}    <wpml:orientedFileSize>0</wpml:orientedFileSize>`);
      lines.push(`${indent}    <wpml:orientedPhotoMode>${escapeXml(action.orientedPhotoMode ?? 'normalPhoto')}</wpml:orientedPhotoMode>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'panoShot':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:panoShotSubMode>${escapeXml(action.panoMode ?? 'panoShot_360')}</wpml:panoShotSubMode>`);
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'customDirName':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:directoryName>${escapeXml(action.directoryName ?? 'openwayline')}</wpml:directoryName>`);
      break;

    case 'focus':
      lines.push(`${indent}    <wpml:isPointFocus>1</wpml:isPointFocus>`);
      lines.push(`${indent}    <wpml:focusX>${safeNum(action.focusX, 0.5)}</wpml:focusX>`);
      lines.push(`${indent}    <wpml:focusY>${safeNum(action.focusY, 0.5)}</wpml:focusY>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;

    case 'recordPointCloud':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:recordPointCloudOperate>startRecord</wpml:recordPointCloudOperate>`);
      break;
  }

  lines.push(`${indent}  </wpml:actionActuatorFuncParam>`);
  lines.push(`${indent}</wpml:action>`);
  return lines.join('\n');
}

function renderSingleActionGroupXml(
  actions: WaypointAction[],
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
  if (actions.length === 0) return '';
  const renderedActions = actions
    .map((act, idx) => renderActionXml(act, idx, drone, `${indent}  `))
    .join('\n');
  const paramLine =
    triggerParam !== undefined &&
    (triggerType === 'multipleDistance' || triggerType === 'multipleTiming')
      ? `\n${indent}    <wpml:actionTriggerParam>${triggerParam.toFixed(2)}</wpml:actionTriggerParam>`
      : '';

  return `${indent}<wpml:actionGroup>
${indent}  <wpml:actionGroupId>${groupId}</wpml:actionGroupId>
${indent}  <wpml:actionGroupStartIndex>${startIdx}</wpml:actionGroupStartIndex>
${indent}  <wpml:actionGroupEndIndex>${endIdx}</wpml:actionGroupEndIndex>
${indent}  <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
${indent}  <wpml:actionTrigger>
${indent}    <wpml:actionTriggerType>${triggerType}</wpml:actionTriggerType>${paramLine}
${indent}  </wpml:actionTrigger>
${renderedActions}
${indent}</wpml:actionGroup>`;
}

function renderActionGroupsForWaypoint(
  actions: WaypointAction[],
  continuousTriggers: SegmentActionTrigger[],
  nextGroupId: () => number,
  wpLocalIndex: number,
  totalInFolder: number,
  drone: DroneProfile,
  indent = '        ',
): string {
  const reachActions: WaypointAction[] = [];
  const betweenActions: WaypointAction[] = [];

  for (const act of actions) {
    if (act.type === 'gimbalEvenlyRotate') {
      betweenActions.push(act);
    } else {
      reachActions.push(act);
    }
  }

  const blocks: string[] = [];
  if (reachActions.length > 0) {
    blocks.push(
      renderSingleActionGroupXml(
        reachActions,
        nextGroupId(),
        wpLocalIndex,
        wpLocalIndex,
        'reachPoint',
        drone,
        indent,
      ),
    );
  }
  if (betweenActions.length > 0) {
    if (wpLocalIndex + 1 < totalInFolder) {
      blocks.push(
        renderSingleActionGroupXml(
          betweenActions,
          nextGroupId(),
          wpLocalIndex,
          wpLocalIndex + 1,
          'betweenAdjacentPoints',
          drone,
          indent,
        ),
      );
    } else if (totalInFolder >= 2) {
      blocks.push(
        renderSingleActionGroupXml(
          betweenActions,
          nextGroupId(),
          wpLocalIndex - 1,
          wpLocalIndex,
          'betweenAdjacentPoints',
          drone,
          indent,
        ),
      );
    } else {
      blocks.push(
        renderSingleActionGroupXml(
          betweenActions,
          nextGroupId(),
          wpLocalIndex,
          wpLocalIndex,
          'reachPoint',
          drone,
          indent,
        ),
      );
    }
  }

  for (const trig of continuousTriggers) {
    if (trig.endIndex > trig.startIndex && trig.triggerParam > 0) {
      blocks.push(
        renderSingleActionGroupXml(
          [trig.action],
          nextGroupId(),
          trig.startIndex,
          trig.endIndex,
          trig.triggerType,
          drone,
          indent,
          trig.triggerParam,
        ),
      );
    }
  }

  return blocks.join('\n');
}

export function buildTemplateKml(
  mission: Mission,
  compiled: CompiledWayline,
  author?: string,
  options?: { djiStrictMode?: boolean },
): string {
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

  if (emitAsWaypointPlacemarks) {
    const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
    const tplExecMode = resolveExecuteHeightMode(c.heightMode, hasDem);
    const preparedTpl = prepareDjiFolderWaypoints(
      compiled.waypoints,
      0,
      compiled.actionTriggers ?? [],
      mission,
      drone,
      tplExecMode,
      compiled.warnings,
    );
    const sanitizedWps = preparedTpl.waypoints;
    let groupCounter = 0;
    const nextGroupId = () => groupCounter++;
    const totalWps = sanitizedWps.length;

    const placemarks = sanitizedWps.map((wp, idx) => {
      const legTriggers = preparedTpl.triggersByStartLocal.get(idx) ?? [];
      const actionXml = renderActionGroupsForWaypoint(
        wp.actions,
        legTriggers,
        nextGroupId,
        idx,
        totalWps,
        drone,
        '        ',
      );
      const useGlobalH =
        Math.abs(wp.alt - effectiveTemplateHeightM) < 0.01 ? 1 : 0;
      const useGlobalSpd = wp.useGlobalSpeed === false ? 0 : 1;
      const spd = clampSpeedForWpml(wp.speedMs, autoSpeed, drone);
      const effectiveTurnMode = wp.turnMode ?? c.globalTurnMode;
      const dampingVal = safeNum(wp.turnDampingDistM, 0);
      const useGlobalTurn =
        effectiveTurnMode === c.globalTurnMode && dampingVal === 0 ? 1 : 0;
      const validPoi =
        wp.poiPoint && isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat);
      const effHMode = wp.headingMode ?? c.globalHeadingMode;
      const poiXml = validPoi
        ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint!.lat.toFixed(7)},${wp.poiPoint!.lng.toFixed(7)},${safeNum(wp.poiPoint!.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
        : '';
      const turnParamXml =
        useGlobalTurn === 0
          ? `\n        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${escapeXml(effectiveTurnMode)}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${dampingVal.toFixed(2)}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>`
          : '';

      return `      <Placemark>
        <Point>
          <coordinates>${fmtCoord(wp.lng, wp.lat)}</coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:ellipsoidHeight>${safeNum(wp.ellipsoidAlt ?? wp.alt, 0).toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${wp.alt.toFixed(2)}</wpml:height>
        <wpml:useGlobalHeight>${useGlobalH}</wpml:useGlobalHeight>
        <wpml:useGlobalSpeed>${useGlobalSpd}</wpml:useGlobalSpeed>
        <wpml:waypointSpeed>${spd.toFixed(2)}</wpml:waypointSpeed>
        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${escapeXml(effHMode)}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${normalizeSignedAngleDeg(safeNum(wp.headingDeg, 0)).toFixed(2)}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poiXml}
        </wpml:waypointHeadingParam>
        <wpml:useGlobalTurnParam>${useGlobalTurn}</wpml:useGlobalTurnParam>${turnParamXml}
        <wpml:gimbalPitchAngle>${safeNum(wp.gimbalPitchDeg, -45).toFixed(2)}</wpml:gimbalPitchAngle>${actionXml ? `\n${actionXml}` : ''}
      </Placemark>`;
    });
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
        <value>1.2.0</value>
      </Data>
      <Data name="openwayline:mission">
        <value><![CDATA[${stripIllegalXml10Chars(JSON.stringify(mission)).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></value>
      </Data>
    </ExtendedData>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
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
        <wpml:payloadPositionIndex>${drone.payloadPositionIndex}</wpml:payloadPositionIndex>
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
}

export function buildWaylinesWpml(
  mission: Mission,
  compiled: CompiledWayline,
): string {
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

  const foldersXml = rawSlices.map((rawSlice, waylineId) => {
    const prepared = prepareDjiFolderWaypoints(
      rawSlice.waypoints,
      rawSlice.startIndex,
      rawSlice.triggers,
      mission,
      drone,
      executeHeightMode,
      compiled.warnings,
    );
    const sliceWps = prepared.waypoints;

    let sliceDistM = 0;
    let sliceDurSec = 0;
    for (let i = 0; i < sliceWps.length - 1; i++) {
      const a = sliceWps[i];
      const b = sliceWps[i + 1];
      const d3 = dist3dBetween(a, b, executeHeightMode);
      sliceDistM += d3;
      const spd = clampSpeedForWpml(a.speedMs, autoSpeed, drone);
      sliceDurSec += d3 / spd;
    }
    const folderDist = (
      rawSlices.length === 1 ? compiled.stats.totalDistanceM : sliceDistM
    ).toFixed(1);
    const folderDur = (
      rawSlices.length === 1
        ? compiled.stats.estimatedDurationSec
        : Math.max(1, sliceDurSec)
    ).toFixed(1);

    let actionGroupCounter = 0;
    const nextGroupId = () => actionGroupCounter++;

    const placemarksXml = sliceWps
      .map((wp, localIdx) => {
        const execH = resolveExecuteHeightValue(wp, executeHeightMode);
        const speed = clampSpeedForWpml(wp.speedMs, autoSpeed, drone);
        const headingMode = wp.headingMode ?? c.globalHeadingMode;
        const headingAngle = normalizeSignedAngleDeg(safeNum(wp.headingDeg, 0));
        const turnMode = wp.turnMode ?? c.globalTurnMode;
        const turnDamp = safeNum(wp.turnDampingDistM, 0);

        const poiXml =
          wp.poiPoint && isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat)
            ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint.lat.toFixed(7)},${wp.poiPoint.lng.toFixed(7)},${safeNum(wp.poiPoint.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
            : '';

        const gimbalXml =
          wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined
            ? `\n        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>${safeNum(wp.gimbalPitchDeg, 0).toFixed(2)}</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>${normalizeSignedAngleDeg(safeNum(wp.gimbalYawDeg, 0)).toFixed(2)}</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>`
            : '';

        const legTriggers = prepared.triggersByStartLocal.get(localIdx) ?? [];
        const actionGroupXml =
          wp.actions.length > 0 || legTriggers.length > 0
            ? `\n${renderActionGroupsForWaypoint(wp.actions, legTriggers, nextGroupId, localIdx, sliceWps.length, drone, '        ')}`
            : '';

        return `      <Placemark>
        <Point>
          <coordinates>${fmtCoord(wp.lng, wp.lat)}</coordinates>
        </Point>
        <wpml:index>${localIdx}</wpml:index>
        <wpml:executeHeight>${execH.toFixed(2)}</wpml:executeHeight>
        <wpml:waypointSpeed>${speed.toFixed(2)}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${escapeXml(headingMode)}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${headingAngle.toFixed(2)}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poiXml}
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${escapeXml(turnMode)}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${turnDamp.toFixed(2)}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>${wp.useStraightLine === false ? 0 : 1}</wpml:useStraightLine>
        <wpml:isRisky>0</wpml:isRisky>${gimbalXml}${actionGroupXml}
      </Placemark>`;
      })
      .join('\n');

    return `    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>${executeHeightMode}</wpml:executeHeightMode>
      <wpml:waylineId>${waylineId}</wpml:waylineId>
      <wpml:distance>${folderDist}</wpml:distance>
      <wpml:duration>${folderDur}</wpml:duration>
      <wpml:autoFlightSpeed>${autoSpeed.toFixed(2)}</wpml:autoFlightSpeed>${rtFollowFlag}
${placemarksXml}
    </Folder>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
${renderMissionConfigXml(mission, drone)}
${foldersXml.join('\n')}
  </Document>
</kml>
`;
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
  const templateKml = buildTemplateKml(mission, compiled, options?.author, {
    djiStrictMode: options?.djiStrictMode,
  });
  const waylinesWpml = buildWaylinesWpml(mission, compiled);

  const kmzBytes = zipSync(
    {
      'wpmz/template.kml': strToU8(templateKml),
      'wpmz/waylines.wpml': strToU8(waylinesWpml),
    },
    { level: 6 },
  );

  const djiCompliance = validateDjiWpmlCompliance(kmzBytes, {
    strictTemplate: Boolean(options?.djiStrictMode),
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
