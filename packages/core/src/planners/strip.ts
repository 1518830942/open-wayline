import { createEnuFrame, offsetPolylineEnu, type Point2D } from '../geodesy.js';
import type { DroneProfile, Mission, SegmentActionTrigger, WaylineSegment, Waypoint, WaypointAction } from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS,
  MIN_CUTTING_DISTANCE_M,
  clamp,
  clampPitch,
  computeOverlapSpacing,
  emitEnuLegWaypoints,
  filterValidGeoPoints,
  finiteOr,
  makeContinuousTrigger,
  pushSegmentIfNonEmpty,
  round2,
  sanitizeAltitudeM,
  sanitizePositiveSpeed,
  type PlannerOutput,
} from './common.js';

const MAX_STRIP_BLOCKS = 500;

function dedupEnuPolyline(pts: Point2D[], minGapM = 0.6): Point2D[] {
  const out: Point2D[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.east) || !Number.isFinite(p.north)) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p.east - prev.east, p.north - prev.north) >= minGapM) out.push({ east: p.east, north: p.north });
  }
  return out;
}

function advancePolylineStart(pts: Point2D[], distM: number): Point2D[] {
  let rem = distM;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const len = Math.hypot(b.east - a.east, b.north - a.north);
    if (len > rem + 0.6) {
      const t = rem / len;
      return [{ east: a.east + (b.east - a.east) * t, north: a.north + (b.north - a.north) * t }, ...pts.slice(i + 1)];
    }
    rem -= len;
  }
  return pts.length >= 2 && Math.hypot(pts[pts.length - 1].east - pts[0].east, pts[pts.length - 1].north - pts[0].north) >= 0.65
    ? [pts[pts.length - 1]]
    : [];
}

function splitPolylineEnu(pts: Point2D[], cuttingDistanceM: number): { blocks: Point2D[][]; truncated: boolean } {
  if (pts.length < 2) return { blocks: [], truncated: false };
  if (cuttingDistanceM <= 0) return { blocks: [pts], truncated: false };
  const blocks: Point2D[][] = [];
  let current: Point2D[] = [{ ...pts[0] }], accum = 0, truncated = false;
  for (let i = 0; i < pts.length - 1 && !truncated; i++) {
    let a = pts[i];
    const b = pts[i + 1];
    let segLen = Math.hypot(b.east - a.east, b.north - a.north);
    if (segLen < 1e-6) continue;
    while (accum + segLen >= cuttingDistanceM) {
      if (blocks.length >= MAX_STRIP_BLOCKS) { truncated = true; break; }
      const t = (cuttingDistanceM - accum) / segLen;
      const cutPt: Point2D = { east: a.east + (b.east - a.east) * t, north: a.north + (b.north - a.north) * t };
      current.push(cutPt);
      blocks.push(current);
      current = [{ ...cutPt }];
      a = cutPt;
      segLen = Math.hypot(b.east - a.east, b.north - a.north);
      accum = 0;
      if (segLen < 1e-6) break;
    }
    if (!truncated && segLen >= 1e-6) { current.push({ ...b }); accum += segLen; }
  }
  if (!truncated && current.length >= 2) blocks.push(current);
  return { blocks, truncated };
}

export function planStripMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.stripParams;
  const polyline = filterValidGeoPoints(params?.polyline, 'strip polyline', warnings);
  if (!params || polyline.length < 2) {
    warnings.push('Corridor strip mission requires a valid polyline with at least 2 vertices.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const altitudeM = sanitizeAltitudeM(params.altitudeM, mission.config.globalAltitudeM, 80);
  const { trackSpacingM, photoSpacingM } = computeOverlapSpacing(
    altitudeM, params.frontOverlapPct, params.sideOverlapPct, drone.camera, 80, 70, 3, 2,
  );
  const leftExtend = clamp(finiteOr(params.leftExtendM, 0), 0, 2000);
  const rightExtend = clamp(finiteOr(params.rightExtendM, 0), 0, 2000);
  let cuttingDistanceM = Math.max(0, finiteOr(params.cuttingDistanceM, 0));
  if (cuttingDistanceM > 0 && cuttingDistanceM < MIN_CUTTING_DISTANCE_M) {
    warnings.push(`Corridor cuttingDistanceM (${cuttingDistanceM}m) is below minimum ${MIN_CUTTING_DISTANCE_M}m; clamped to ${MIN_CUTTING_DISTANCE_M}m.`);
    cuttingDistanceM = MIN_CUTTING_DISTANCE_M;
  }

  const offsets: number[] = [];
  if (params.includeCenterLine) {
    offsets.push(0);
    if (Number.isFinite(trackSpacingM) && trackSpacingM > 0) {
      for (let d = trackSpacingM; d <= leftExtend + trackSpacingM * 0.25; d += trackSpacingM) offsets.unshift(-Math.min(d, leftExtend));
      for (let d = trackSpacingM; d <= rightExtend + trackSpacingM * 0.25; d += trackSpacingM) offsets.push(Math.min(d, rightExtend));
    }
  } else {
    const totalW = leftExtend + rightExtend;
    const safeTrack = Number.isFinite(trackSpacingM) && trackSpacingM > 0 ? trackSpacingM : 20;
    const lines = clamp(Math.ceil(totalW / safeTrack) + 1, 1, 200);
    for (let i = 0; i < lines; i++) offsets.push(-leftExtend + (lines === 1 ? 0.5 : i / (lines - 1)) * totalW);
  }
  const uniqueOffsets = offsets.filter((v, idx, arr) => idx === 0 || Math.abs(v - arr[idx - 1]) > 0.25);

  const frame = createEnuFrame({ lng: polyline[0].lng, lat: polyline[0].lat, alt: 0 });
  const cleanEnu = dedupEnuPolyline(polyline.map((p) => frame.toEnuXY(p.lng, p.lat)));
  if (cleanEnu.length < 2) {
    warnings.push('Corridor strip polyline requires at least 2 distinct vertices (>= 0.6m apart).');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }
  const { blocks, truncated: blocksTruncated } = splitPolylineEnu(cleanEnu, cuttingDistanceM);

  const waypoints: Waypoint[] = [], segments: WaylineSegment[] = [], allTriggers: SegmentActionTrigger[] = [];
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs, drone.flight.defaultSpeedMs, drone.flight.maxHorizontalSpeedMs, warnings, 'strip flight speed',
  );
  const gimbalPitchDeg = clampPitch(params.gimbalPitchDeg, -90, drone);
  const continuous = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';
  const roundedAlt = round2(altitudeM);
  const turnMode = params.hoverAtWaypoints ? 'toPointAndStopWithDiscontinuityCurvature' : 'coordinateTurn';
  let truncated = blocksTruncated;
  let lastEmittedEnu: Point2D | null = null;

  for (let bIdx = 0; bIdx < blocks.length && !truncated; bIdx++) {
    const segStart = waypoints.length;
    const blockTriggers: SegmentActionTrigger[] = [];
    let forward = true;

    for (let oIdx = 0; oIdx < uniqueOffsets.length && !truncated; oIdx++) {
      let shifted = dedupEnuPolyline(offsetPolylineEnu(blocks[bIdx], uniqueOffsets[oIdx]));
      if (!forward) shifted.reverse();
      forward = !forward;
      if (shifted.length === 0) continue;
      if (lastEmittedEnu && Math.hypot(shifted[0].east - lastEmittedEnu.east, shifted[0].north - lastEmittedEnu.north) < 0.65) {
        shifted = advancePolylineStart(shifted, 1.0);
        if (shifted.length === 0) continue;
      }

      const trackStart = waypoints.length;
      truncated = emitEnuLegWaypoints({
        frame, leg: shifted, waypoints, alt: roundedAlt, speedMs, useGlobalSpeed: true,
        gimbalPitchDeg, turnMode, passIndex: bIdx, label: `Strip Block ${bIdx + 1} Track ${oIdx + 1}`,
        makeId: (_ptIdx, wpIdx) => `strip_b${bIdx}_l${oIdx}_w${wpIdx}`,
        makeActions: (ptIdx, wpIdx) => {
          const acts: WaypointAction[] = [];
          if (oIdx === 0 && ptIdx === 0) acts.push({ id: `act_strip_gimbal_b${bIdx}`, type: 'gimbalRotate', gimbalPitchDeg });
          if (!continuous) acts.push({ id: `act_strip_${wpIdx}`, type: 'takePhoto', payloadLensIndex: lensFormat });
          return acts;
        },
      });
      const trackEnd = waypoints.length - 1;
      if (trackEnd >= trackStart) lastEmittedEnu = shifted[Math.min(shifted.length - 1, trackEnd - trackStart)];
      if (continuous && trackEnd > trackStart) {
        const trig = makeContinuousTrigger(
          trackStart, trackEnd, params.shootMode, photoSpacingM, speedMs,
          drone.camera.minShutterIntervalSec, `trig_strip_b${bIdx}_l${oIdx}`, lensFormat, bIdx,
        );
        blockTriggers.push(trig);
        allTriggers.push(trig);
      }
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, `Corridor Segment ${bIdx + 1}`, bIdx, blockTriggers);
  }

  if (truncated) warnings.push(`Strip mission exceeded waypoint/segment limits (${MAX_PLANNED_WAYPOINTS} wps / ${MAX_STRIP_BLOCKS} blocks) and was truncated.`);
  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
