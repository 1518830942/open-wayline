import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  enuToWgs84,
  normalizeHeadingDeg,
  polygonCentroid,
  wgs84ToEnu,
} from '../geodesy.js';
import type {
  DroneProfile,
  GeoPoint2D,
  GeoPoint3D,
  Mission,
  PatrolParams,
  WaylineSegment,
  Waypoint,
  WaypointAction,
} from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import type { PlannerOutput } from './waypoint.js';

export function planPatrolMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: PatrolParams | undefined = mission.patrolParams;
  if (!params) {
    warnings.push('AI patrol (targetDetection) mission requires patrolParams.');
    return { waypoints: [], segments: [], warnings };
  }

  const altitudeM = Math.max(5, params.altitudeM || mission.config.globalAltitudeM || 60);
  const speedMs = Math.max(1, params.speedMs || mission.config.globalSpeedMs || 8);
  const gimbalPitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, params.gimbalPitchDeg),
  );

  let patrolPoints: GeoPoint2D[] = [];

  if (params.mode === 'area') {
    if (!params.polygon || params.polygon.length < 3) {
      warnings.push('Area patrol mode requires a polygon with at least 3 vertices.');
      return { waypoints: [], segments: [], warnings };
    }
    const center = polygonCentroid(params.polygon);
    const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
    const enuPoly = params.polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
    const footprint = computeCameraFootprintSize(altitudeM, drone.camera);
    const spacing = Math.max(5, params.sweepSpacingM || footprint.widthM * 0.75);
    const legs = generatePolygonSweepEnu(enuPoly, 0, spacing, spacing);

    for (const leg of legs) {
      for (const pt of leg) {
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        patrolPoints.push({ lng: geo.lng, lat: geo.lat });
      }
    }
  } else {
    if (!params.route || params.route.length < 2) {
      warnings.push('Route patrol mode requires at least 2 route vertices.');
      return { waypoints: [], segments: [], warnings };
    }
    patrolPoints = [...params.route];
  }

  const waypoints: Waypoint[] = patrolPoints.map((pt, idx) => {
    const next = patrolPoints[idx + 1];
    const prev = patrolPoints[idx - 1];
    const headingDeg = next
      ? bearingDeg(pt, next)
      : prev
        ? bearingDeg(prev, pt)
        : 0;

    const actions: WaypointAction[] = [];

    if (idx === 0) {
      actions.push({
        id: `act_patrol_gimbal_0`,
        type: 'gimbalRotate',
        gimbalPitchDeg,
      });
      if (params.recordVideo) {
        actions.push({
          id: `act_patrol_rec_start`,
          type: 'startRecord',
          fileSuffix: `patrol_${params.targetTypes.join('_') || 'ai'}`,
        });
      }
    }

    if (params.scanHoverSec > 0) {
      actions.push({
        id: `act_patrol_hover_${idx}`,
        type: 'hover',
        hoverTimeSec: params.scanHoverSec,
      });
    }

    if (params.captureOnDetect) {
      actions.push({
        id: `act_patrol_photo_${idx}`,
        type: 'takePhoto',
        fileSuffix: `detect_${String(idx + 1).padStart(3, '0')}`,
      });
    }

    if (idx === patrolPoints.length - 1 && params.recordVideo) {
      actions.push({
        id: `act_patrol_rec_stop`,
        type: 'stopRecord',
      });
    }

    return {
      id: `patrol_w${idx}`,
      index: idx,
      lng: pt.lng,
      lat: pt.lat,
      alt: Number(altitudeM.toFixed(2)),
      speedMs,
      useGlobalSpeed: false,
      headingDeg: Number(normalizeHeadingDeg(headingDeg).toFixed(2)),
      headingMode: 'followWayline',
      gimbalPitchDeg,
      turnMode:
        params.scanHoverSec > 0
          ? 'toPointAndStopWithDiscontinuityCurvature'
          : 'coordinateTurn',
      useStraightLine: true,
      actions,
      passIndex: 0,
      label: `Patrol Checkpoint ${idx + 1}`,
    };
  });

  const segments: WaylineSegment[] =
    waypoints.length > 0
      ? [
          {
            startIndex: 0,
            endIndex: waypoints.length - 1,
            label: `AI Patrol (${params.targetTypes.join(', ') || 'general'})`,
            passIndex: 0,
          },
        ]
      : [];

  return { waypoints, segments, warnings };
}
