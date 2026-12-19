import { computeCameraFootprintSize } from '../fov.js';
import { createEnuFrame, normalizeHeadingDeg, polygonCentroid } from '../geodesy.js';
import type { DroneProfile, GeoPoint2D, Mission, WaylineSegment, Waypoint, WaypointAction } from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS, bearingAt, clampPitch, filterValidGeoPoints,
  posFinite, pushSegmentIfNonEmpty, round2, sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

export function planPatrolMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.patrolParams;
  if (!params) {
    warnings.push('AI patrol (targetDetection) mission requires patrolParams.');
    return { waypoints: [], segments: [], warnings };
  }

  const altitudeM = Math.max(5, posFinite(params.altitudeM, mission.config.globalAltitudeM || 60));
  const speedMs = sanitizePositiveSpeed(
    params.speedMs ?? mission.config.globalSpeedMs, drone.flight.defaultSpeedMs, drone.flight.maxHorizontalSpeedMs, warnings, 'patrol speed',
  );
  const gimbalPitchDeg = clampPitch(params.gimbalPitchDeg, -45, drone);

  let patrolPoints: GeoPoint2D[] = [];
  if (params.mode === 'area') {
    const validPoly = filterValidGeoPoints(params.polygon, 'patrol polygon', warnings);
    if (validPoly.length < 3) {
      warnings.push('Area patrol mode requires a valid polygon with at least 3 vertices.');
      return { waypoints: [], segments: [], warnings };
    }
    const center = polygonCentroid(validPoly);
    const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });
    const spacing = Math.max(
      5,
      params.sweepSpacingM && Number.isFinite(params.sweepSpacingM)
        ? params.sweepSpacingM
        : computeCameraFootprintSize(altitudeM, drone.camera).widthM * 0.75,
    );
    const { legs, truncated } = generatePolygonSweepEnu(
      validPoly.map((p) => frame.toEnuXY(p.lng, p.lat)), 0, spacing, spacing, MAX_PLANNED_WAYPOINTS, false,
    );
    if (truncated) warnings.push(`Area patrol mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`);
    for (const leg of legs) for (const pt of leg) patrolPoints.push(frame.toWgs84XY(pt.east, pt.north));
  } else {
    const validRoute = filterValidGeoPoints(params.route, 'patrol route', warnings);
    if (validRoute.length < 2) {
      warnings.push('Route patrol mode requires at least 2 valid route vertices.');
      return { waypoints: [], segments: [], warnings };
    }
    if (validRoute.length > MAX_PLANNED_WAYPOINTS) {
      warnings.push(`Patrol route exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`);
      patrolPoints = validRoute.slice(0, MAX_PLANNED_WAYPOINTS);
    } else patrolPoints = [...validRoute];
  }

  const roundedAlt = round2(altitudeM);
  const turnMode = params.scanHoverSec > 0 ? 'toPointAndStopWithDiscontinuityCurvature' : 'coordinateTurn';
  const waypoints: Waypoint[] = patrolPoints.map((pt, idx) => {
    const actions: WaypointAction[] = [];
    if (idx === 0) {
      actions.push({ id: 'act_patrol_gimbal_0', type: 'gimbalRotate', gimbalPitchDeg });
      if (params.recordVideo) actions.push({ id: 'act_patrol_rec_start', type: 'startRecord', fileSuffix: `patrol_${params.targetTypes.join('_') || 'ai'}` });
    }
    if (params.scanHoverSec > 0) actions.push({ id: `act_patrol_hover_${idx}`, type: 'hover', hoverTimeSec: params.scanHoverSec });
    if (params.captureOnDetect) actions.push({ id: `act_patrol_photo_${idx}`, type: 'takePhoto', fileSuffix: `detect_${String(idx + 1).padStart(3, '0')}` });
    if (idx === patrolPoints.length - 1 && params.recordVideo) actions.push({ id: 'act_patrol_rec_stop', type: 'stopRecord' });
    return {
      id: `patrol_w${idx}`, index: idx, lng: pt.lng, lat: pt.lat, alt: roundedAlt,
      speedMs, useGlobalSpeed: false, headingDeg: round2(normalizeHeadingDeg(bearingAt(patrolPoints, idx, 0))),
      headingMode: 'followWayline', gimbalPitchDeg, turnMode, useStraightLine: true,
      actions, passIndex: 0, label: `Patrol Checkpoint ${idx + 1}`,
    };
  });

  const segments: WaylineSegment[] = [];
  pushSegmentIfNonEmpty(segments, 0, waypoints.length, `AI Patrol (${params.targetTypes.join(', ') || 'general'})`, 0);
  return { waypoints, segments, warnings };
}
