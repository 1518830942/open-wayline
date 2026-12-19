import { computeCameraFootprintSize, type FootprintDimensions } from '../fov.js';
import { bearingDeg, isValidWgs84Coord, normalizeHeadingDeg, type EnuFrame, type Point2D } from '../geodesy.js';
import type {
  CameraSpec, DroneProfile, GeoPoint2D, SegmentActionTrigger,
  WaylineSegment, Waypoint, WaypointAction, WaypointTurnMode,
} from '../types.js';

export const MAX_PLANNED_WAYPOINTS = 10_000;
export const MIN_CUTTING_DISTANCE_M = 20;
export const MAX_PLANNER_ALTITUDE_M = 10_000;

export interface PlannerOutput {
  waypoints: Waypoint[];
  segments: WaylineSegment[];
  actionTriggers?: SegmentActionTrigger[];
  warnings: string[];
}

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const finiteOr = (v: number | undefined, fb: number): number => (v !== undefined && Number.isFinite(v) ? v : fb);
export const posFinite = (v: number | undefined, fb: number): number => (v !== undefined && Number.isFinite(v) && v > 0 ? v : fb);
export const sanitizeAltitudeM = (raw: number | undefined, globalAlt: number | undefined, fallback = 80): number =>
  clamp(posFinite(raw, posFinite(globalAlt, fallback)), 5, MAX_PLANNER_ALTITUDE_M);
export const round2 = (v: number): number => Number(v.toFixed(2));
export const clampOverlap = (pct: number | undefined, fb: number): number => clamp(finiteOr(pct, fb), 10, 95);
export const clampPitch = (raw: number | undefined, fb: number, drone: DroneProfile): number =>
  clamp(finiteOr(raw, fb), drone.gimbal.minPitchDeg, drone.gimbal.maxPitchDeg);

export function sanitizeHeightBand(
  rawBottom: number | undefined, rawTop: number | undefined,
  defBottom: number, defSpan: number, label: string, warnings: string[],
): { bottomH: number; topH: number } {
  const bIn = finiteOr(rawBottom, defBottom);
  const bottomH = clamp(bIn, 2, MAX_PLANNER_ALTITUDE_M - 2);
  if (bIn < 2) warnings.push(`${label} bottomHeightM (${bIn}m) clamped to minimum 2m.`);
  const tIn = finiteOr(rawTop, bottomH + defSpan);
  const topH = clamp(Math.max(bottomH + 2, tIn), bottomH + 2, MAX_PLANNER_ALTITUDE_M);
  if (tIn < bottomH + 2) warnings.push(`${label} topHeightM (${tIn}m) adjusted to ${topH}m.`);
  return { bottomH, topH };
}

export function sanitizePositiveSpeed(
  rawSpeed: number | undefined, fallbackMs: number, maxCapMs: number, warnings: string[], label = 'flight speed',
): number {
  if (rawSpeed === undefined) return clamp(fallbackMs, 0.5, maxCapMs);
  if (!Number.isFinite(rawSpeed) || rawSpeed <= 0) {
    warnings.push(`Invalid ${label} (${String(rawSpeed)} m/s); clamped to minimum 0.5 m/s.`);
    return 0.5;
  }
  return clamp(rawSpeed, 0.5, maxCapMs);
}

export function filterValidGeoPoints(points: GeoPoint2D[] | undefined, label: string, warnings: string[]): GeoPoint2D[] {
  if (!points) return [];
  const valid: GeoPoint2D[] = [];
  let dropped = 0;
  for (const p of points) {
    if (p && isValidWgs84Coord(p.lng, p.lat)) valid.push(p);
    else dropped++;
  }
  if (dropped > 0) warnings.push(`Ignored ${dropped} invalid/out-of-range coordinate(s) in ${label}.`);
  return valid;
}

export function computeOverlapSpacing(
  distanceM: number, frontOv: number | undefined, sideOv: number | undefined, camera: CameraSpec,
  defFront = 80, defSide = 70, minTrackM = 2, minPhotoM = 2,
): { trackSpacingM: number; photoSpacingM: number; footprint: FootprintDimensions } {
  const footprint = computeCameraFootprintSize(distanceM, camera);
  return {
    footprint,
    trackSpacingM: Math.max(minTrackM, footprint.widthM * (1 - clampOverlap(sideOv, defSide) / 100)),
    photoSpacingM: Math.max(minPhotoM, footprint.heightM * (1 - clampOverlap(frontOv, defFront) / 100)),
  };
}

export function bearingAt(pts: readonly GeoPoint2D[], idx: number, fallback = 0): number {
  const curr = pts[idx], next = pts[idx + 1], prev = pts[idx - 1];
  if (next && isValidWgs84Coord(curr.lng, curr.lat) && isValidWgs84Coord(next.lng, next.lat)) return bearingDeg(curr, next);
  if (prev && isValidWgs84Coord(prev.lng, prev.lat) && isValidWgs84Coord(curr.lng, curr.lat)) return bearingDeg(prev, curr);
  return fallback;
}

export function pushSegmentIfNonEmpty(
  segments: WaylineSegment[], startIndex: number, waypointsLen: number,
  label: string, passIndex: number, actionTriggers?: SegmentActionTrigger[],
): void {
  if (waypointsLen > startIndex) {
    segments.push({
      startIndex, endIndex: waypointsLen - 1, label, passIndex,
      ...(actionTriggers && actionTriggers.length > 0 ? { actionTriggers } : {}),
    });
  }
}

export function makeContinuousTrigger(
  startIndex: number, endIndex: number, shootMode: 'time' | 'distance',
  distanceStepM: number, speedMs: number, minShutterSec: number,
  id: string, lensFormat: string, passIndex: number,
): SegmentActionTrigger {
  const isTime = shootMode === 'time';
  return {
    startIndex, endIndex,
    triggerType: isTime ? 'multipleTiming' : 'multipleDistance',
    triggerParam: isTime ? round2(Math.max(minShutterSec, distanceStepM / Math.max(1, speedMs))) : round2(Math.max(1, distanceStepM)),
    action: { id, type: 'takePhoto', payloadLensIndex: lensFormat },
    passIndex,
  };
}

export function pushCappedWaypoint(waypoints: Waypoint[], spec: Omit<Waypoint, 'index'>): boolean {
  if (waypoints.length >= MAX_PLANNED_WAYPOINTS) return false;
  const wp: Waypoint = {
    id: spec.id, index: waypoints.length, lng: spec.lng, lat: spec.lat, alt: spec.alt,
    speedMs: spec.speedMs, useGlobalSpeed: spec.useGlobalSpeed ?? false,
    headingDeg: spec.headingDeg, headingMode: spec.headingMode,
    gimbalPitchDeg: spec.gimbalPitchDeg,
    turnMode: spec.turnMode ?? 'toPointAndStopWithDiscontinuityCurvature',
    useStraightLine: spec.useStraightLine ?? true,
    actions: spec.actions, passIndex: spec.passIndex, label: spec.label,
  };
  if (spec.poiPoint !== undefined) wp.poiPoint = spec.poiPoint;
  if (spec.gimbalYawDeg !== undefined) wp.gimbalYawDeg = spec.gimbalYawDeg;
  if (spec.turnDampingDistM !== undefined) wp.turnDampingDistM = spec.turnDampingDistM;
  if (spec.ellipsoidAlt !== undefined) wp.ellipsoidAlt = spec.ellipsoidAlt;
  if (spec.egm96Alt !== undefined) wp.egm96Alt = spec.egm96Alt;
  if (spec.groundAlt !== undefined) wp.groundAlt = spec.groundAlt;
  waypoints.push(wp);
  return true;
}

export interface EmitEnuLegOptions {
  frame: EnuFrame;
  leg: Point2D[];
  waypoints: Waypoint[];
  alt: number;
  speedMs: number;
  useGlobalSpeed: boolean;
  gimbalPitchDeg: number;
  turnMode: WaypointTurnMode;
  passIndex: number;
  label: string;
  fallbackHeadingDeg?: number;
  makeId: (ptIdx: number, wpIdx: number) => string;
  makeActions: (ptIdx: number, wpIdx: number) => WaypointAction[];
}

const _legScratch0: GeoPoint2D = { lng: 0, lat: 0 };
const _legScratch1: GeoPoint2D = { lng: 0, lat: 0 };

/** Zero-alloc `toWgs84XYInto` leg emitter, pushing monomorphic Waypoints directly. */
export function emitEnuLegWaypoints(opts: EmitEnuLegOptions): boolean {
  const { frame, leg, waypoints, alt, speedMs, useGlobalSpeed, gimbalPitchDeg, turnMode, passIndex, label, makeId, makeActions } = opts;
  const n = leg.length;
  if (n === 0) return false;
  if (n === 2) {
    if (waypoints.length >= MAX_PLANNED_WAYPOINTS) return true;
    frame.toWgs84XYInto(leg[0].east, leg[0].north, _legScratch0);
    frame.toWgs84XYInto(leg[1].east, leg[1].north, _legScratch1);
    const h = round2(normalizeHeadingDeg(bearingDeg(_legScratch0, _legScratch1)));
    let idx = waypoints.length;
    waypoints.push({
      id: makeId(0, idx), index: idx, lng: _legScratch0.lng, lat: _legScratch0.lat, alt,
      speedMs, useGlobalSpeed, headingDeg: h, headingMode: 'followWayline',
      gimbalPitchDeg, turnMode, useStraightLine: true, actions: makeActions(0, idx), passIndex, label,
    });
    if (waypoints.length >= MAX_PLANNED_WAYPOINTS) return true;
    idx = waypoints.length;
    waypoints.push({
      id: makeId(1, idx), index: idx, lng: _legScratch1.lng, lat: _legScratch1.lat, alt,
      speedMs, useGlobalSpeed, headingDeg: h, headingMode: 'followWayline',
      gimbalPitchDeg, turnMode, useStraightLine: true, actions: makeActions(1, idx), passIndex, label,
    });
    return false;
  }
  const fb = opts.fallbackHeadingDeg ?? 0;
  frame.toWgs84XYInto(leg[0].east, leg[0].north, _legScratch0);
  let curLng = _legScratch0.lng, curLat = _legScratch0.lat;
  let lastHeading = round2(normalizeHeadingDeg(fb));
  for (let i = 0; i < n; i++) {
    if (waypoints.length >= MAX_PLANNED_WAYPOINTS) return true;
    let nextLng = curLng, nextLat = curLat;
    if (i < n - 1) {
      frame.toWgs84XYInto(leg[i + 1].east, leg[i + 1].north, _legScratch1);
      nextLng = _legScratch1.lng; nextLat = _legScratch1.lat;
      _legScratch0.lng = curLng; _legScratch0.lat = curLat;
      lastHeading = round2(normalizeHeadingDeg(bearingDeg(_legScratch0, _legScratch1)));
    }
    const idx = waypoints.length;
    waypoints.push({
      id: makeId(i, idx), index: idx, lng: curLng, lat: curLat, alt,
      speedMs, useGlobalSpeed, headingDeg: lastHeading, headingMode: 'followWayline',
      gimbalPitchDeg, turnMode, useStraightLine: true, actions: makeActions(i, idx), passIndex, label,
    });
    curLng = nextLng; curLat = nextLat;
  }
  return false;
}
