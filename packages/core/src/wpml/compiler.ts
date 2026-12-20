import { strToU8, zipSync } from 'fflate';
import { zoomRatioToWpmlFocalLengthMm } from '../drones.js';
import { computeAltitudeForGsd } from '../fov.js';
import {
  MIN_CONSECUTIVE_WP_SPACING_M,
  degToRad,
  enuToWgs84,
  getEgm96UndulationM,
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeSignedAngleDeg,
  wgs84ToEnu,
} from '../geodesy.js';
import { planMission } from '../planners/index.js';
import type {
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  DroneProfile,
  FacadeParams,
  GeoPoint2D,
  GeoPoint3D,
  HeightMode,
  Mission,
  PatrolTargetType,
  SegmentActionTrigger,
  Waypoint,
  WaypointAction,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '../types.js';
import { validateDjiWpmlCompliance } from './djiCompliance.js';

/** DJI flight-controller maximum waypoints per executable `<Folder>` wayline */
export const MAX_DJI_WAYPOINTS_PER_FOLDER = 1000;
const SAFE_FOLDER_CHUNK_SIZE = 950;

const CURVED_DAMPING_TURN_MODES = new Set<WaypointTurnMode>([
  'coordinateTurn',
  'toPointAndPassWithContinuityCurvature',
]);

export function isContinuityCurvatureTurnMode(
  mode: WaypointTurnMode | string | undefined,
): boolean {
  return (
    mode === 'toPointAndPassWithContinuityCurvature' ||
    mode === 'toPointAndStopWithContinuityCurvature'
  );
}

/**
 * Matches characters disallowed by W3C XML 1.0 Fifth Edition §2.2 `Char`
 * (C0 controls except TAB/LF/CR, UTF-16 unpaired surrogates, and U+FFFE/U+FFFF),
 * which C `libexpat` on DJI Android controllers rejects as malformed XML.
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

function fmtPolygonCoords(ring: GeoPoint2D[], altM = 0): string {
  if (ring.length === 0) return '';
  const closed =
    ring[0].lng === ring[ring.length - 1].lng &&
    ring[0].lat === ring[ring.length - 1].lat
      ? ring
      : [...ring, ring[0]];
  const zStr = altM === 0 ? '0' : altM.toFixed(2);
  return closed
    .map((p) => `${fmtCoord(p.lng, p.lat)},${zStr}`)
    .join('\n                ');
}

function fmtPolygonCoords3D(ring: GeoPoint3D[]): string {
  if (ring.length === 0) return '';
  const first = ring[0];
  const last = ring[ring.length - 1];
  const closed =
    first.lng === last.lng &&
    first.lat === last.lat &&
    Math.abs(first.alt - last.alt) < 1e-4
      ? ring
      : [...ring, first];
  return closed
    .map((p) => `${fmtCoord(p.lng, p.lat)},${safeNum(p.alt, 0).toFixed(2)}`)
    .join('\n                ');
}

function fmtLineCoords(line: GeoPoint2D[], altM = 0): string {
  const zStr = altM === 0 ? '0' : altM.toFixed(2);
  return line
    .map((p) => `${fmtCoord(p.lng, p.lat)},${zStr}`)
    .join('\n              ');
}

/**
 * Builds the 3D coplanar wall `<Polygon>` for a `facade` (`mapping2d` + `facadeWaylineEnable=1`)
 * template in `wpmz/template.kml`. Winding order encodes the outward shooting normal.
 */
function buildFacadeWallPolygon3D(fp: FacadeParams): GeoPoint3D[] {
  const base = fp.baseline;
  if (base.length < 2) return [];
  const bottomH = safeNum(fp.bottomHeightM, 10);
  const topH = Math.max(bottomH + 1, safeNum(fp.topHeightM, bottomH + 30));
  const wallH = topH - bottomH;
  const incRad = degToRad(
    Math.max(-45, Math.min(60, safeNum(fp.inclinationDeg, 0))),
  );
  const tanInc = Math.tan(incRad);

  const origin: GeoPoint3D = { lng: base[0].lng, lat: base[0].lat, alt: 0 };
  const enuBase = base.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));

  const bottomPts: GeoPoint3D[] = base.map((p) => ({
    lng: p.lng,
    lat: p.lat,
    alt: bottomH,
  }));

  const topPts: GeoPoint3D[] = [];
  for (let i = enuBase.length - 1; i >= 0; i--) {
    const prevIdx = Math.max(0, Math.min(enuBase.length - 2, i === enuBase.length - 1 ? i - 1 : i));
    const pA = enuBase[prevIdx];
    const pB = enuBase[prevIdx + 1];
    const dx = pB.east - pA.east;
    const dy = pB.north - pA.north;
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const tx = dx / len;
    const ty = dy / len;
    const nx = fp.side === 'left' ? -ty : ty;
    const ny = fp.side === 'left' ? tx : -tx;
    // Positive inclination tilts wall top inward (-n) away from flight standoff side
    const shiftHoriz = -wallH * tanInc;
    const pt = enuBase[i];
    const topGeo = enuToWgs84(
      {
        east: pt.east + nx * shiftHoriz,
        north: pt.north + ny * shiftHoriz,
        up: 0,
      },
      origin,
    );
    topPts.push({ lng: topGeo.lng, lat: topGeo.lat, alt: topH });
  }

  const ordered =
    fp.side === 'left'
      ? [...bottomPts.slice().reverse(), ...topPts.slice().reverse()]
      : [...bottomPts, ...topPts];
  return ordered;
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

export function resolveTemplateHeightMode(
  heightMode: HeightMode,
): 'EGM96' | 'relativeToStartPoint' | 'aboveGroundLevel' | 'realTimeFollowSurface' {
  // In DJI WPML 1.0.6 template.kml, <wpml:heightMode> uses EGM96 (with ellipsoidHeight + height)
  // for absolute altitude; 'WGS84' is only an executeHeightMode in waylines.wpml.
  if (heightMode === 'WGS84') {
    return 'EGM96';
  }
  return heightMode;
}

export function resolveExecuteHeightMode(
  heightMode: HeightMode,
  hasDemSamples: boolean,
  drone?: DroneProfile,
): 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface' {
  switch (heightMode) {
    case 'EGM96':
    case 'WGS84':
      return 'WGS84';
    case 'aboveGroundLevel':
      return hasDemSamples ? 'WGS84' : 'relativeToStartPoint';
    case 'realTimeFollowSurface':
      if (drone && drone.supportsRealtimeFollow === false) {
        return hasDemSamples ? 'WGS84' : 'relativeToStartPoint';
      }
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

export interface PreparedFolderWaypoints {
  waypoints: Waypoint[];
  triggersByStartLocal: Map<number, SegmentActionTrigger[]>;
  remappedTriggers: SegmentActionTrigger[];
}

/**
 * Enforces strict real-DJI flight-controller kinematic invariants on a single `<Folder>`:
 * 1. Deduplicates consecutive waypoints closer than 0.6 m (3D) while preserving actions & trigger spans
 * 2. Enforces first (0) and last (N-1) waypoint stop turn mode + dampingDist = 0
 * 3. Enforces intermediate curved damping bounds 0.2 <= d <= min(5.0, 0.45 * min(prev, next))
 *    and guarantees d[i] + d[i+1] < segLen(i, i+1), falling back to stop turn on legs < 1.0m
 * 4. Sets `useStraightLine` consistently (`false` for continuity-curvature modes, `true` otherwise)
 * 5. Guards towardPOI heading mode missing a valid poiPoint (falls back to followWayline)
 */
export function prepareDjiFolderWaypoints(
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
      triggersByStartLocal: new Map(),
      remappedTriggers: [],
    };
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

    if (i === 0 || i === n - 1) {
      wp.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
      wp.turnDampingDistM = 0;
      wp.useStraightLine = true;
      continue;
    }

    const reqTurn = wp.turnMode ?? defaultTurnMode;
    // Waypoints carrying discrete hover actions cannot fly past without stopping
    const hasHoverAct = wp.actions.some((a) => a.type === 'hover');
    const effectiveReqTurn: WaypointTurnMode =
      hasHoverAct &&
      (reqTurn === 'coordinateTurn' ||
        reqTurn === 'toPointAndPassWithContinuityCurvature')
        ? 'toPointAndStopWithDiscontinuityCurvature'
        : reqTurn;

    if (CURVED_DAMPING_TURN_MODES.has(effectiveReqTurn)) {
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
        wp.turnMode = effectiveReqTurn;
        wp.turnDampingDistM = Number(
          Math.max(0.2, Math.min(maxSafeDamp, reqDamp)).toFixed(2),
        );
      }
    } else {
      wp.turnMode = effectiveReqTurn;
      wp.turnDampingDistM = 0;
    }

    wp.useStraightLine = !isContinuityCurvatureTurnMode(wp.turnMode);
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
          a.useStraightLine = true;
        }
        if (dB > 0) {
          b.turnMode = 'toPointAndStopWithDiscontinuityCurvature';
          b.turnDampingDistM = 0;
          b.useStraightLine = true;
        }
      } else {
        if (dA > safeCap) a.turnDampingDistM = Number(safeCap.toFixed(2));
        if (dB > safeCap) b.turnDampingDistM = Number(safeCap.toFixed(2));
      }
    }
  }

  // Normalize gimbalEvenlyRotate placement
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

  const triggersByStartLocal = new Map<number, SegmentActionTrigger[]>();
  const remappedTriggers: SegmentActionTrigger[] = [];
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
    remappedTriggers.push(remapped);
    const arr = triggersByStartLocal.get(newStart) ?? [];
    arr.push(remapped);
    triggersByStartLocal.set(newStart, arr);
  }

  return { waypoints: kept, triggersByStartLocal, remappedTriggers };
}

function mapPatrolTargetToWpmlWire(t: PatrolTargetType | string): string {
  switch (t) {
    case 'person':
      return 'person';
    case 'vehicle':
    case 'car':
      return 'car';
    case 'boat':
      return 'boat';
    case 'fire':
    case 'temperature':
      return 'temperature';
    case 'smoke':
    case 'moving object':
      return 'moving object';
    case 'custom':
    case 'custom1':
      return 'custom1';
    default:
      return 'person';
  }
}

function renderTargetDetectionActionBodyXml(
  targetTypes: readonly (PatrolTargetType | string)[] | undefined,
  actionUuid: string,
  drone: DroneProfile,
  indent: string,
): string {
  const posIdx = drone.payloadPositionIndex;
  const lens = (drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? 'visable')
    .split(',')[0]
    .trim();
  const targets =
    targetTypes && targetTypes.length > 0 ? targetTypes : (['person', 'vehicle'] as const);
  const wireTargets = Array.from(new Set(targets.map(mapPatrolTargetToWpmlWire)));
  const usesTempOnly =
    wireTargets.length === 1 && wireTargets[0] === 'temperature' && drone.camera.hasThermal;
  const algoType = usesTempOnly ? 'ir_temperature' : 'visable_ai';
  const effectiveLens = usesTempOnly ? 'ir' : lens || 'visable';

  const targetParamsXml = wireTargets
    .map(
      (wt) => `${indent}        <wpml:targetParam>
${indent}          <wpml:maxThreshold>1</wpml:maxThreshold>
${indent}          <wpml:minThreshold>1</wpml:minThreshold>
${indent}          <wpml:useMaxThreshold>0</wpml:useMaxThreshold>
${indent}          <wpml:useMinThreshold>1</wpml:useMinThreshold>
${indent}          <wpml:targetType>${escapeXml(wt)}</wpml:targetType>
${indent}        </wpml:targetParam>`,
    )
    .join('\n');

  return `${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>
${indent}    <wpml:useGlobalPayloadLensIndex>0</wpml:useGlobalPayloadLensIndex>
${indent}    <wpml:payloadLensIndex>${escapeXml(effectiveLens)}</wpml:payloadLensIndex>
${indent}    <wpml:actionUUID>${escapeXml(actionUuid)}</wpml:actionUUID>
${indent}    <wpml:modelList>
${indent}      <wpml:model>
${indent}        <wpml:modelIndex>0</wpml:modelIndex>
${indent}        <wpml:modelScore>55</wpml:modelScore>
${indent}        <wpml:useThirdModel>0</wpml:useThirdModel>
${indent}        <wpml:modelUUID></wpml:modelUUID>
${indent}        <wpml:algorithmType>${algoType}</wpml:algorithmType>
${indent}        <wpml:alarmInterval>2</wpml:alarmInterval>
${targetParamsXml}
${indent}        <wpml:alarmAction>
${indent}          <wpml:maxDuration>0</wpml:maxDuration>
${indent}          <wpml:alarmActionType>squenceShot</wpml:alarmActionType>
${indent}        </wpml:alarmAction>
${indent}      </wpml:model>
${indent}    </wpml:modelList>`;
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
  // In WPML 1.0.6, <wpml:takeOffRefPoint> stores lat,lng,WGS84_ellipsoid_height
  let takeoffTag = '';
  if (takeoff && isValidWgs84Coord(takeoff.lng, takeoff.lat)) {
    const orthometricM = safeNum(takeoff.alt, 0);
    const undulationM = getEgm96UndulationM(takeoff.lat, takeoff.lng);
    const ellipsoidM = orthometricM + undulationM;
    takeoffTag = `\n      <wpml:takeOffRefPoint>${takeoff.lat.toFixed(7)},${takeoff.lng.toFixed(7)},${ellipsoidM.toFixed(2)}</wpml:takeOffRefPoint>\n      <wpml:takeOffRefPointAGLHeight>0</wpml:takeOffRefPointAGLHeight>`;
  }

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

function resolveActionWpmlFocalLengthMm(
  action: WaypointAction,
  drone: DroneProfile,
): number {
  const baseEquiv = drone.camera.equivFocalLengthMm ?? 24.0;
  const minZ = Math.max(1, drone.camera.minZoom ?? 1);
  const maxZ = Math.max(minZ, drone.camera.maxZoom ?? 1);
  const minEquiv = baseEquiv * minZ;
  const maxEquiv = baseEquiv * maxZ;

  if (action.zoomRatio !== undefined && Number.isFinite(action.zoomRatio)) {
    return zoomRatioToWpmlFocalLengthMm(action.zoomRatio, drone);
  }
  if (action.focalLengthMm !== undefined && Number.isFinite(action.focalLengthMm)) {
    // Distinguish already-equivalent focalLength (>= 0.95 * baseEquiv) vs physical sensor focalLengthMm
    if (action.focalLengthMm >= baseEquiv * 0.95) {
      return Number(Math.max(minEquiv, Math.min(maxEquiv, action.focalLengthMm)).toFixed(2));
    }
    const inferredZoom = action.focalLengthMm / Math.max(0.5, drone.camera.focalLengthMm);
    return zoomRatioToWpmlFocalLengthMm(inferredZoom, drone);
  }
  return zoomRatioToWpmlFocalLengthMm(minZ, drone);
}

function renderActionXml(
  action: WaypointAction,
  actionId: number,
  drone: DroneProfile,
  indent: string,
): string {
  const posIdx = drone.payloadPositionIndex;
  const lens = action.payloadLensIndex ?? drone.camera.defaultImageFormat ?? 'visable';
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
      const clampedPitch = Math.max(
        drone.gimbal.minPitchDeg,
        Math.min(drone.gimbal.maxPitchDeg, safeNum(action.gimbalPitchDeg, 0)),
      );
      lines.push(`${indent}    <wpml:gimbalHeadingYawBase>north</wpml:gimbalHeadingYawBase>`);
      lines.push(`${indent}    <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateEnable>${pitchEn}</wpml:gimbalPitchRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${clampedPitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateEnable>${rollEn}</wpml:gimbalRollRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateEnable>${yawEn}</wpml:gimbalYawRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0)).toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>`);
      lines.push(`${indent}    <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'gimbalEvenlyRotate': {
      const clampedPitch = Math.max(
        drone.gimbal.minPitchDeg,
        Math.min(drone.gimbal.maxPitchDeg, safeNum(action.gimbalPitchDeg, 0)),
      );
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${clampedPitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${safeNum(action.gimbalRollDeg, 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'zoom': {
      const useFactor = Boolean(action.useFocalFactor);
      const minZoom = Math.max(1, drone.camera.minZoom ?? 1);
      const maxZoom = Math.max(minZoom, drone.camera.maxZoom ?? 1);
      if (useFactor) {
        const factor = Math.max(
          minZoom,
          Math.min(maxZoom, safeNum(action.zoomRatio, minZoom)),
        );
        lines.push(`${indent}    <wpml:focalLength>${factor.toFixed(2)}</wpml:focalLength>`);
        lines.push(`${indent}    <wpml:isUseFocalFactor>1</wpml:isUseFocalFactor>`);
      } else {
        const equivFocal = resolveActionWpmlFocalLengthMm(action, drone);
        lines.push(`${indent}    <wpml:focalLength>${equivFocal.toFixed(2)}</wpml:focalLength>`);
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
      lines.push(
        `${indent}    <wpml:aircraftPathMode>${escapeXml(action.aircraftPathMode ?? 'clockwise')}</wpml:aircraftPathMode>`,
      );
      break;

    case 'orientedShoot':
    case 'accurateShoot': {
      const pitch = Math.max(
        drone.gimbal.minPitchDeg,
        Math.min(drone.gimbal.maxPitchDeg, safeNum(action.gimbalPitchDeg, -45)),
      );
      const yaw = normalizeSignedAngleDeg(safeNum(action.gimbalYawDeg, 0));
      const heading = normalizeSignedAngleDeg(safeNum(action.aircraftHeadingDeg, yaw));
      const focal = resolveActionWpmlFocalLengthMm(action, drone);
      const actionUuid = toWpmlActionUuid(action.id || `oriented_${actionId}`);
      const orientedFilePath =
        action.orientedFilePath ||
        `${(action.fileSuffix || actionUuid).replace(/[^a-zA-Z0-9._-]/g, '_')}.jpg`;
      const orientedFileMd5 =
        action.orientedFileMd5 || '00000000000000000000000000000000';
      const orientedFileSize = Math.max(0, Math.round(safeNum(action.orientedFileSize, 0)));
      const accValid = action.accurateFrameValid ? 1 : 0;
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${pitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${yaw.toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:focusX>${safeNum(action.focusX, 0)}</wpml:focusX>`);
      lines.push(`${indent}    <wpml:focusY>${safeNum(action.focusY, 0)}</wpml:focusY>`);
      lines.push(`${indent}    <wpml:focusRegionWidth>0</wpml:focusRegionWidth>`);
      lines.push(`${indent}    <wpml:focusRegionHeight>0</wpml:focusRegionHeight>`);
      lines.push(`${indent}    <wpml:focalLength>${focal.toFixed(2)}</wpml:focalLength>`);
      lines.push(`${indent}    <wpml:aircraftHeading>${heading.toFixed(2)}</wpml:aircraftHeading>`);
      lines.push(`${indent}    <wpml:accurateFrameValid>${accValid}</wpml:accurateFrameValid>`);
      lines.push(`${indent}    <wpml:targetAngle>0</wpml:targetAngle>`);
      lines.push(`${indent}    <wpml:actionUUID>${escapeXml(actionUuid)}</wpml:actionUUID>`);
      lines.push(`${indent}    <wpml:imageWidth>${action.imageWidthPx ?? drone.camera.imageWidthPx}</wpml:imageWidth>`);
      lines.push(`${indent}    <wpml:imageHeight>${action.imageHeightPx ?? drone.camera.imageHeightPx}</wpml:imageHeight>`);
      lines.push(`${indent}    <wpml:AFPos>${action.afPos ?? 0}</wpml:AFPos>`);
      lines.push(`${indent}    <wpml:gimbalPort>${posIdx}</wpml:gimbalPort>`);
      lines.push(`${indent}    <wpml:orientedCameraType>${drone.payloadEnumValue}</wpml:orientedCameraType>`);
      lines.push(`${indent}    <wpml:orientedFilePath>${escapeXml(orientedFilePath)}</wpml:orientedFilePath>`);
      lines.push(`${indent}    <wpml:orientedFileMD5>${escapeXml(orientedFileMd5)}</wpml:orientedFileMD5>`);
      lines.push(`${indent}    <wpml:orientedFileSize>${orientedFileSize}</wpml:orientedFileSize>`);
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
      lines.push(
        `${indent}    <wpml:recordPointCloudOperate>${escapeXml(action.recordPointCloudOperate ?? 'startRecord')}</wpml:recordPointCloudOperate>`,
      );
      break;

    case 'targetDetection': {
      const actionUuid = toWpmlActionUuid(action.id || `td_${actionId}`);
      lines.push(
        renderTargetDetectionActionBodyXml(action.targetTypes, actionUuid, drone, indent),
      );
      break;
    }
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
    | 'betweenAdjacentPointsIncludeFirstPoint'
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
    if (
      trig.endIndex > trig.startIndex &&
      (trig.triggerType === 'betweenAdjacentPointsIncludeFirstPoint' ||
        trig.triggerParam > 0)
    ) {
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

function computeTemplateHeightPair(
  rawHeightM: number,
  rawHeightMode: HeightMode,
  tplHeightMode: 'EGM96' | 'relativeToStartPoint' | 'aboveGroundLevel' | 'realTimeFollowSurface',
  surfaceFollow: number,
  refPoint?: GeoPoint2D,
): { heightM: number; ellipsoidHeightM: number } {
  if (tplHeightMode === 'relativeToStartPoint' || surfaceFollow === 1) {
    return { heightM: rawHeightM, ellipsoidHeightM: rawHeightM };
  }
  const und =
    refPoint && isValidWgs84Coord(refPoint.lng, refPoint.lat)
      ? getEgm96UndulationM(refPoint.lat, refPoint.lng)
      : 0;
  if (rawHeightMode === 'WGS84') {
    return {
      heightM: rawHeightM - und,
      ellipsoidHeightM: rawHeightM,
    };
  }
  return {
    heightM: rawHeightM,
    ellipsoidHeightM: rawHeightM + und,
  };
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
  const autoSpeed = clampSpeedForWpml(
    c.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone,
  );

  // Determine official DJI WPML 1.0.6 templateType and geometry layout
  let emittedTemplateType: string = compiled.wpmlTemplateType;
  let emitAsWaypointPlacemarks = compiled.wpmlTemplateType === 'waypoint';

  if (compiled.wpmlTemplateType === 'facade') {
    emittedTemplateType = 'mapping2d';
  } else if (
    compiled.wpmlTemplateType === 'targetDetection' ||
    compiled.wpmlTemplateType === 'targetdetection'
  ) {
    // Official DJI targetdetection template requires a <Polygon>; route patrols emit universal 'waypoint'
    if (mission.patrolParams?.mode === 'area' && mission.patrolParams.polygon.length >= 3) {
      emittedTemplateType = 'targetdetection';
    } else {
      emittedTemplateType = 'waypoint';
      emitAsWaypointPlacemarks = true;
    }
  } else if (
    (compiled.wpmlTemplateType === 'mappingPrism' ||
      compiled.wpmlTemplateType === 'mappingCylinder') &&
    !mission.solidParams
  ) {
    emittedTemplateType = 'waypoint';
    emitAsWaypointPlacemarks = true;
  }

  // Effective template height (globalShootHeight / Placemark height)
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
  } else if (compiled.wpmlTemplateType === 'facade' && mission.facadeParams) {
    // In DJI Facade (mapping2d + facadeWaylineEnable=1), globalShootHeight & height represent standoff distance!
    effectiveTemplateHeightM = Math.max(
      3,
      safeNum(mission.facadeParams.standoffDistanceM, 15),
    );
  } else if (
    (compiled.wpmlTemplateType === 'mappingPrism' ||
      compiled.wpmlTemplateType === 'mappingCylinder') &&
    mission.solidParams
  ) {
    effectiveTemplateHeightM = Math.max(
      3,
      safeNum(mission.solidParams.standoffDistanceM, 15),
    );
  } else if (
    (compiled.wpmlTemplateType === 'targetDetection' ||
      compiled.wpmlTemplateType === 'targetdetection') &&
    mission.patrolParams
  ) {
    if (Number.isFinite(mission.patrolParams.altitudeM) && mission.patrolParams.altitudeM > 0) {
      effectiveTemplateHeightM = Math.max(5, mission.patrolParams.altitudeM);
    }
  }

  let tplHeightMode = resolveTemplateHeightMode(c.heightMode);
  if (
    compiled.wpmlTemplateType === 'facade' &&
    tplHeightMode !== 'relativeToStartPoint'
  ) {
    tplHeightMode = 'EGM96';
  }
  const canRtFollow = drone.supportsRealtimeFollow !== false;
  if (tplHeightMode === 'realTimeFollowSurface' && !canRtFollow) {
    tplHeightMode = 'aboveGroundLevel';
  }

  const isFacade = compiled.wpmlTemplateType === 'facade';
  const surfaceFollow =
    !isFacade &&
    (tplHeightMode === 'aboveGroundLevel' || tplHeightMode === 'realTimeFollowSurface')
      ? 1
      : 0;
  const rtFollowTag =
    surfaceFollow === 1 && tplHeightMode === 'realTimeFollowSurface'
      ? `\n        <wpml:isRealtimeSurfaceFollow>1</wpml:isRealtimeSurfaceFollow>`
      : '';

  const imageFormat = emitAsWaypointPlacemarks
    ? (drone.camera.defaultImageFormat ?? 'visable')
    : (drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? 'visable');

  let folderGlobalHeader = '';
  let templateBody = '';

  if (emitAsWaypointPlacemarks) {
    const globalStraight = isContinuityCurvatureTurnMode(c.globalTurnMode) ? 0 : 1;
    folderGlobalHeader = `      <wpml:globalHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:globalHeight>
      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
      <wpml:gimbalPitchMode>${escapeXml(c.gimbalPitchMode)}</wpml:gimbalPitchMode>
      <wpml:globalWaypointHeadingParam>
        <wpml:waypointHeadingMode>${escapeXml(c.globalHeadingMode)}</wpml:waypointHeadingMode>
        <wpml:waypointHeadingAngle>0.00</wpml:waypointHeadingAngle>
        <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
      </wpml:globalWaypointHeadingParam>
      <wpml:globalWaypointTurnMode>${escapeXml(c.globalTurnMode)}</wpml:globalWaypointTurnMode>
      <wpml:globalUseStraightLine>${globalStraight}</wpml:globalUseStraightLine>\n`;

    const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
    const tplExecMode = resolveExecuteHeightMode(c.heightMode, hasDem, drone);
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
      const tplWpHeight =
        c.heightMode === 'WGS84'
          ? safeNum(
              wp.egm96Alt ?? wp.alt - getEgm96UndulationM(wp.lat, wp.lng),
              wp.alt,
            )
          : wp.alt;
      // In relativeToStartPoint mode, DJI WPML requires ellipsoidHeight === height
      const tplWpEllipsoid =
        tplHeightMode === 'relativeToStartPoint'
          ? tplWpHeight
          : safeNum(
              wp.ellipsoidAlt ?? tplWpHeight + getEgm96UndulationM(wp.lat, wp.lng),
              tplWpHeight,
            );
      const useGlobalH =
        Math.abs(tplWpHeight - effectiveTemplateHeightM) < 0.01 ? 1 : 0;
      const useGlobalSpd = wp.useGlobalSpeed === false ? 0 : 1;
      const spd = clampSpeedForWpml(wp.speedMs, autoSpeed, drone);
      const effectiveTurnMode = wp.turnMode ?? c.globalTurnMode;
      const dampingVal = safeNum(wp.turnDampingDistM, 0);
      const useGlobalTurn =
        effectiveTurnMode === c.globalTurnMode && dampingVal === 0 ? 1 : 0;
      const useStraight = isContinuityCurvatureTurnMode(effectiveTurnMode)
        ? 0
        : wp.useStraightLine === false
          ? 0
          : 1;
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
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>${useStraight}</wpml:useStraightLine>`
          : '';
      const clampedPitch = Math.max(
        drone.gimbal.minPitchDeg,
        Math.min(drone.gimbal.maxPitchDeg, safeNum(wp.gimbalPitchDeg, -45)),
      );

      return `      <Placemark>
        <Point>
          <coordinates>${fmtCoord(wp.lng, wp.lat)}</coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:ellipsoidHeight>${tplWpEllipsoid.toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${tplWpHeight.toFixed(2)}</wpml:height>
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
        <wpml:gimbalPitchAngle>${clampedPitch.toFixed(2)}</wpml:gimbalPitchAngle>${actionXml ? `\n${actionXml}` : ''}
      </Placemark>`;
    });
    templateBody = placemarks.join('\n');
  } else if (
    (compiled.wpmlTemplateType === 'mapping2d' ||
      compiled.wpmlTemplateType === 'mapping3d') &&
    mission.areaParams
  ) {
    const ap = mission.areaParams;
    const { heightM: tplH, ellipsoidHeightM: ellipH } = computeTemplateHeightPair(
      effectiveTemplateHeightM,
      c.heightMode,
      tplHeightMode,
      surfaceFollow,
      ap.polygon[0],
    );
    const frontOv = Math.round(safeNum(ap.frontOverlapPct, 80));
    const sideOv = Math.round(safeNum(ap.sideOverlapPct, 70));
    const obliqueTags =
      compiled.wpmlTemplateType === 'mapping3d'
        ? `\n        <wpml:inclinedGimbalPitch>${safeNum(ap.obliqueGimbalPitchDeg, -45).toFixed(2)}</wpml:inclinedGimbalPitch>
        <wpml:inclinedFlightSpeed>${clampSpeedForWpml(ap.obliqueSpeedMs, autoSpeed, drone).toFixed(2)}</wpml:inclinedFlightSpeed>`
        : '';
    templateBody = `      <Placemark>
        <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
        <wpml:elevationOptimizeEnable>${ap.elevationOptimize ? 1 : 0}</wpml:elevationOptimizeEnable>
        <wpml:smartObliqueEnable>0</wpml:smartObliqueEnable>
        <wpml:facadeWaylineEnable>0</wpml:facadeWaylineEnable>
        <wpml:shootType>${escapeXml(ap.shootMode)}</wpml:shootType>
        <wpml:direction>${Math.round(safeNum(ap.flightAngleDeg, 0))}</wpml:direction>
        <wpml:margin>${safeNum(ap.marginM, 0).toFixed(2)}</wpml:margin>
        <wpml:overlap>
          <wpml:orthoCameraOverlapH>${frontOv}</wpml:orthoCameraOverlapH>
          <wpml:orthoCameraOverlapW>${sideOv}</wpml:orthoCameraOverlapW>
          <wpml:inclinedCameraOverlapH>${frontOv}</wpml:inclinedCameraOverlapH>
          <wpml:inclinedCameraOverlapW>${sideOv}</wpml:inclinedCameraOverlapW>
        </wpml:overlap>${obliqueTags}
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
                ${fmtPolygonCoords(ap.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
        <wpml:ellipsoidHeight>${ellipH.toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${tplH.toFixed(2)}</wpml:height>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'mappingStrip' && mission.stripParams) {
    const sp = mission.stripParams;
    const { heightM: tplH, ellipsoidHeightM: ellipH } = computeTemplateHeightPair(
      effectiveTemplateHeightM,
      c.heightMode,
      tplHeightMode,
      surfaceFollow,
      sp.polyline[0],
    );
    const frontOv = Math.round(safeNum(sp.frontOverlapPct, 80));
    const sideOv = Math.round(safeNum(sp.sideOverlapPct, 70));
    templateBody = `      <Placemark>
        <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
        <wpml:elevationOptimizeEnable>0</wpml:elevationOptimizeEnable>
        <wpml:quickOrthoMappingEnable>0</wpml:quickOrthoMappingEnable>
        <wpml:shootType>${escapeXml(sp.shootMode)}</wpml:shootType>
        <wpml:direction>0</wpml:direction>
        <wpml:singleLineEnable>0</wpml:singleLineEnable>
        <wpml:cuttingDistance>${safeNum(sp.cuttingDistanceM, 0).toFixed(2)}</wpml:cuttingDistance>
        <wpml:boundaryOptimEnable>0</wpml:boundaryOptimEnable>
        <wpml:leftExtend>${safeNum(sp.leftExtendM, 50).toFixed(2)}</wpml:leftExtend>
        <wpml:rightExtend>${safeNum(sp.rightExtendM, 50).toFixed(2)}</wpml:rightExtend>
        <wpml:includeCenterEnable>${sp.includeCenterLine ? 1 : 0}</wpml:includeCenterEnable>
        <wpml:efficiencyFlightModeEnable>0</wpml:efficiencyFlightModeEnable>
        <wpml:overlap>
          <wpml:orthoCameraOverlapH>${frontOv}</wpml:orthoCameraOverlapH>
          <wpml:orthoCameraOverlapW>${sideOv}</wpml:orthoCameraOverlapW>
          <wpml:inclinedCameraOverlapH>${frontOv}</wpml:inclinedCameraOverlapH>
          <wpml:inclinedCameraOverlapW>${sideOv}</wpml:inclinedCameraOverlapW>
        </wpml:overlap>
        <LineString>
          <coordinates>
              ${fmtLineCoords(sp.polyline)}
          </coordinates>
        </LineString>
        <wpml:ellipsoidHeight>${ellipH.toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${tplH.toFixed(2)}</wpml:height>
        <wpml:stripMergedRegions>[]</wpml:stripMergedRegions>
        <wpml:stripUseTemplateAltitude>0</wpml:stripUseTemplateAltitude>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'facade' && mission.facadeParams) {
    const fp = mission.facadeParams;
    const wallPoly3D = buildFacadeWallPolygon3D(fp);
    // In DJI Facade, height & ellipsoidHeight represent standoffDistanceM
    const frontOv = Math.round(safeNum(fp.frontOverlapPct, 75));
    const sideOv = Math.round(safeNum(fp.sideOverlapPct, 70));
    const dir = fp.scanPattern === 'vertical' ? 90 : 0;
    const margin = Math.max(0, safeNum(fp.extendEndsM, 0));
    templateBody = `      <Placemark>
        <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
        <wpml:elevationOptimizeEnable>0</wpml:elevationOptimizeEnable>
        <wpml:smartObliqueEnable>0</wpml:smartObliqueEnable>
        <wpml:quickOrthoMappingEnable>0</wpml:quickOrthoMappingEnable>
        <wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>
        <wpml:isLookAtSceneSet>0</wpml:isLookAtSceneSet>
        <wpml:shootType>distance</wpml:shootType>
        <wpml:direction>${dir}</wpml:direction>
        <wpml:margin>${margin.toFixed(2)}</wpml:margin>
        <wpml:efficiencyFlightModeEnable>0</wpml:efficiencyFlightModeEnable>
        <wpml:doubleGridWaylineEnable>0</wpml:doubleGridWaylineEnable>
        <wpml:overlap>
          <wpml:orthoCameraOverlapH>${frontOv}</wpml:orthoCameraOverlapH>
          <wpml:orthoCameraOverlapW>${sideOv}</wpml:orthoCameraOverlapW>
          <wpml:inclinedCameraOverlapH>${frontOv}</wpml:inclinedCameraOverlapH>
          <wpml:inclinedCameraOverlapW>${sideOv}</wpml:inclinedCameraOverlapW>
        </wpml:overlap>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
                ${fmtPolygonCoords3D(wallPoly3D)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
        <wpml:ellipsoidHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${effectiveTemplateHeightM.toFixed(2)}</wpml:height>
      </Placemark>`;
  } else if (
    (compiled.wpmlTemplateType === 'mappingPrism' ||
      compiled.wpmlTemplateType === 'mappingCylinder') &&
    mission.solidParams
  ) {
    const sp = mission.solidParams;
    const bottomH = safeNum(sp.bottomHeightM, 15);
    const topH = Math.max(bottomH + 1, safeNum(sp.topHeightM, 60));
    const extrudedH = Math.max(0.5, topH - bottomH);
    const frontOv = Math.round(safeNum(sp.frontOverlapPct, 75));
    const sideOv = Math.round(safeNum(sp.sideOverlapPct, 70));
    const isPrism =
      compiled.wpmlTemplateType === 'mappingPrism' &&
      sp.footprint &&
      sp.footprint.length >= 3;
    const geomXml = isPrism
      ? `<Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
                ${fmtPolygonCoords(sp.footprint!, bottomH)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>`
      : `<Point>
          <coordinates>${fmtCoord(sp.center.lng, sp.center.lat)},${bottomH.toFixed(2)}</coordinates>
        </Point>`;
    const radiusXml = !isPrism
      ? `\n        <wpml:radius>${Math.max(1, safeNum(sp.radiusM, 20)).toFixed(2)}</wpml:radius>`
      : '';

    templateBody = `      <Placemark>
        <wpml:shootTopFaceEnable>${sp.includeTopCap ? 1 : 0}</wpml:shootTopFaceEnable>
        <wpml:shootType>distance</wpml:shootType>
        <wpml:trajectoryType>horiz</wpml:trajectoryType>
        <wpml:startPositionType>bottom</wpml:startPositionType>
        <wpml:overlap>
          <wpml:orthoCameraOverlapH>${frontOv}</wpml:orthoCameraOverlapH>
          <wpml:orthoCameraOverlapW>${sideOv}</wpml:orthoCameraOverlapW>
          <wpml:inclinedCameraOverlapH>${frontOv}</wpml:inclinedCameraOverlapH>
          <wpml:inclinedCameraOverlapW>${sideOv}</wpml:inclinedCameraOverlapW>
        </wpml:overlap>
        ${geomXml}
        <wpml:height>${extrudedH.toFixed(2)}</wpml:height>
        <wpml:topFaceFlightSpeed>${autoSpeed.toFixed(2)}</wpml:topFaceFlightSpeed>
        <wpml:scanExtent>100</wpml:scanExtent>
        <wpml:scanOffset>0</wpml:scanOffset>${radiusXml}
      </Placemark>`;
  } else if (
    emittedTemplateType === 'targetdetection' &&
    mission.patrolParams &&
    mission.patrolParams.polygon.length >= 3
  ) {
    const pp = mission.patrolParams;
    const { heightM: tplH, ellipsoidHeightM: ellipH } = computeTemplateHeightPair(
      effectiveTemplateHeightM,
      c.heightMode,
      tplHeightMode,
      surfaceFollow,
      pp.polygon[0],
    );
    const pitch = Math.max(
      drone.gimbal.minPitchDeg,
      Math.min(-15, safeNum(pp.gimbalPitchDeg, -45)),
    );
    const actionUuid = toWpmlActionUuid(`patrol_${mission.id}`);
    const tdBody = renderTargetDetectionActionBodyXml(
      pp.targetTypes,
      actionUuid,
      drone,
      '        ',
    );
    templateBody = `      <Placemark>
        <wpml:direction>0</wpml:direction>
        <wpml:margin>0.00</wpml:margin>
        <wpml:gimbalPitchMode>fixed</wpml:gimbalPitchMode>
        <wpml:gimbalPitchAngle>${pitch.toFixed(2)}</wpml:gimbalPitchAngle>
        <wpml:overlap>
          <wpml:orthoCameraOverlapH>1</wpml:orthoCameraOverlapH>
          <wpml:orthoCameraOverlapW>20</wpml:orthoCameraOverlapW>
        </wpml:overlap>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
                ${fmtPolygonCoords(pp.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
        <wpml:ellipsoidHeight>${ellipH.toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${tplH.toFixed(2)}</wpml:height>
        <wpml:recordEnable>${pp.recordVideo ? 1 : 0}</wpml:recordEnable>
        <wpml:targetDetectionActionEnable>1</wpml:targetDetectionActionEnable>
        <wpml:mappingHeadingParam>
          <wpml:mappingHeadingMode>followWayline</wpml:mappingHeadingMode>
          <wpml:mappingHeadingAngle>0</wpml:mappingHeadingAngle>
        </wpml:mappingHeadingParam>
        <wpml:action>
          <wpml:actionId>0</wpml:actionId>
          <wpml:actionActuatorFunc>targetDetection</wpml:actionActuatorFunc>
          <wpml:actionActuatorFuncParam>
${tdBody}
          </wpml:actionActuatorFuncParam>
        </wpml:action>
      </Placemark>`;
  }

  const extendedDataBlock = djiStrictMode
    ? ''
    : `\n    <ExtendedData>
      <Data name="openwayline:schemaVersion">
        <value>1.4.0</value>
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
        <wpml:heightMode>${escapeXml(tplHeightMode)}</wpml:heightMode>
        <wpml:positioningType>${drone.flight.rtkSupported ? 'RTKBaseStation' : 'GPS'}</wpml:positioningType>
        <wpml:globalShootHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:globalShootHeight>
        <wpml:surfaceFollowModeEnable>${surfaceFollow}</wpml:surfaceFollowModeEnable>
        <wpml:surfaceRelativeHeight>${effectiveTemplateHeightM.toFixed(2)}</wpml:surfaceRelativeHeight>${rtFollowTag}
      </wpml:waylineCoordinateSysParam>
      <wpml:autoFlightSpeed>${autoSpeed.toFixed(2)}</wpml:autoFlightSpeed>
${folderGlobalHeader}${templateBody}
      <wpml:payloadParam>
        <wpml:payloadPositionIndex>${drone.payloadPositionIndex}</wpml:payloadPositionIndex>
        <wpml:imageFormat>${escapeXml(imageFormat)}</wpml:imageFormat>
      </wpml:payloadParam>
    </Folder>
  </Document>
</kml>
`;
}

export interface RawFolderSlice {
  startIndex: number;
  endIndex: number;
  waypoints: Waypoint[];
  triggers: SegmentActionTrigger[];
  label?: string;
}

/**
 * Partitions compiled waypoints into executable `<Folder>` slices:
 * - `mapping3d` (5-way oblique) emits 1 `<Folder>` per directional pass (up to 5 Folders),
 *   matching DJI FlightHub 2 / Pilot 2 `waylines.wpml`.
 * - All other mission types execute in a single continuous `<Folder>` (`waylineId = 0`) so
 *   aircraft do not RTH after completing just the first corridor block or bottom orbit ring.
 * - Any `<Folder>` exceeding DJI's 1,000-waypoint firmware cap is automatically chunked into
 *   `<= 950`-waypoint consecutive `<Folder>` sorties.
 */
export function buildExecutableFolderSlices(
  mission: Mission,
  waypoints: Waypoint[],
  segments: CompiledWayline['segments'],
  actionTriggers: SegmentActionTrigger[] | undefined,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): RawFolderSlice[] {
  const allTriggers = actionTriggers ?? [];
  const shouldSplitBySegment =
    mission.type === 'mapping3d' && segments.length > 1;

  let rawSlices: RawFolderSlice[] = shouldSplitBySegment
    ? segments
        .map((seg) => ({
          startIndex: seg.startIndex,
          endIndex: seg.endIndex,
          waypoints: waypoints.slice(seg.startIndex, seg.endIndex + 1),
          triggers:
            seg.actionTriggers ??
            allTriggers.filter(
              (t) => t.startIndex >= seg.startIndex && t.endIndex <= seg.endIndex,
            ),
          label: seg.label,
        }))
        .filter((f) => f.waypoints.length > 0)
    : [
        {
          startIndex: 0,
          endIndex: Math.max(0, waypoints.length - 1),
          waypoints,
          triggers: allTriggers,
          label: mission.name,
        },
      ];

  // Auto-chunk any slice exceeding DJI's 1,000-waypoint hardware limit
  const chunked: RawFolderSlice[] = [];
  for (const slice of rawSlices) {
    if (slice.waypoints.length <= MAX_DJI_WAYPOINTS_PER_FOLDER) {
      chunked.push(slice);
      continue;
    }
    let offset = 0;
    let part = 1;
    while (offset < slice.waypoints.length) {
      let endOffset = Math.min(
        slice.waypoints.length - 1,
        offset + SAFE_FOLDER_CHUNK_SIZE - 1,
      );
      // Avoid leaving a trailing 1-waypoint stub
      if (slice.waypoints.length - 1 - endOffset === 1) {
        endOffset = slice.waypoints.length - 1;
      }
      const absStart = slice.startIndex + offset;
      const absEnd = slice.startIndex + endOffset;
      const subTriggers: SegmentActionTrigger[] = [];
      for (const trig of slice.triggers) {
        const clampedStart = Math.max(absStart, trig.startIndex);
        const clampedEnd = Math.min(absEnd, trig.endIndex);
        if (clampedEnd > clampedStart) {
          subTriggers.push({
            ...trig,
            startIndex: clampedStart,
            endIndex: clampedEnd,
          });
        }
      }
      chunked.push({
        startIndex: absStart,
        endIndex: absEnd,
        waypoints: slice.waypoints.slice(offset, endOffset + 1),
        triggers: subTriggers,
        label: `${slice.label ?? mission.name} (Sortie ${part})`,
      });
      offset = endOffset + 1;
      part += 1;
    }
  }
  rawSlices = chunked;

  // Merge any multi-segment slice that deduplicates to < 2 distinct waypoints into its adjacent slice
  let sIdx = 0;
  while (rawSlices.length > 1 && sIdx < rawSlices.length) {
    const cur = rawSlices[sIdx]!;
    if (countSliceDistinctWaypoints(cur.waypoints, executeHeightMode) < 2) {
      const neighborIdx = sIdx > 0 ? sIdx - 1 : 1;
      const firstIdx = Math.min(sIdx, neighborIdx);
      const a = rawSlices[firstIdx]!;
      const b = rawSlices[firstIdx + 1]!;
      if (
        a.waypoints.length + b.waypoints.length <=
        MAX_DJI_WAYPOINTS_PER_FOLDER
      ) {
        const mergedStart = Math.min(a.startIndex, b.startIndex);
        const mergedEnd = Math.max(a.endIndex, b.endIndex);
        const spanTriggers = allTriggers.filter(
          (t) => t.startIndex >= mergedStart && t.endIndex <= mergedEnd,
        );
        rawSlices.splice(firstIdx, 2, {
          startIndex: mergedStart,
          endIndex: mergedEnd,
          waypoints: waypoints.slice(mergedStart, mergedEnd + 1),
          triggers: spanTriggers.length > 0 ? spanTriggers : [...a.triggers, ...b.triggers],
          label: a.label ?? b.label,
        });
        sIdx = Math.max(0, firstIdx);
        continue;
      }
    }
    sIdx += 1;
  }

  return rawSlices;
}

export function buildWaylinesWpml(
  mission: Mission,
  compiled: CompiledWayline,
): string {
  assertValidCompiledWaypoints(compiled.waypoints);
  const drone = compiled.drone;
  const c = mission.config;
  const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
  const executeHeightMode = resolveExecuteHeightMode(c.heightMode, hasDem, drone);
  const rtFollowFlag =
    executeHeightMode === 'realTimeFollowSurface'
      ? '\n      <wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>'
      : '';
  const autoSpeed = clampSpeedForWpml(
    c.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone,
  );

  const rawSlices = buildExecutableFolderSlices(
    mission,
    compiled.waypoints,
    compiled.segments,
    compiled.actionTriggers,
    executeHeightMode,
  );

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
    for (let i = 0; i < sliceWps.length; i++) {
      if (i < sliceWps.length - 1) {
        const a = sliceWps[i];
        const b = sliceWps[i + 1];
        const d3 = dist3dBetween(a, b, executeHeightMode);
        sliceDistM += d3;
        const spd = clampSpeedForWpml(a.speedMs, autoSpeed, drone);
        sliceDurSec += d3 / spd;
      }
      for (const act of sliceWps[i].actions) {
        if (act.type === 'hover') {
          sliceDurSec += Math.max(0, safeNum(act.hoverTimeSec, 2));
        } else if (act.type === 'panoShot') {
          sliceDurSec += 12;
        } else if (act.type === 'takePhoto' || act.type === 'orientedShoot') {
          sliceDurSec += 0.5;
        }
      }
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
        const useStraight = isContinuityCurvatureTurnMode(turnMode)
          ? 0
          : wp.useStraightLine === false
            ? 0
            : 1;

        const poiXml =
          wp.poiPoint && isValidWgs84Coord(wp.poiPoint.lng, wp.poiPoint.lat)
            ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint.lat.toFixed(7)},${wp.poiPoint.lng.toFixed(7)},${safeNum(wp.poiPoint.alt, 0).toFixed(2)}</wpml:waypointPoiPoint>`
            : '';

        let gimbalXml = '';
        if (wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined) {
          const clampedPitch = Math.max(
            drone.gimbal.minPitchDeg,
            Math.min(drone.gimbal.maxPitchDeg, safeNum(wp.gimbalPitchDeg, 0)),
          );
          const normYaw = drone.gimbal.supportsFreeYaw
            ? safeNum(wp.gimbalYawDeg, 0)
            : Math.max(
                drone.gimbal.minYawDeg,
                Math.min(
                  drone.gimbal.maxYawDeg,
                  normalizeSignedAngleDeg(safeNum(wp.gimbalYawDeg, 0)),
                ),
              );
          gimbalXml = `\n        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>${clampedPitch.toFixed(2)}</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>${normYaw.toFixed(2)}</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>`;
        }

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
        <wpml:useStraightLine>${useStraight}</wpml:useStraightLine>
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
 * containing `wpmz/template.kml` and `wpmz/waylines.wpml`, and runs the 19-rule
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
