import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  degToRad,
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
  SegmentActionTrigger,
  WaylineSegment,
  Waypoint,
  WaypointAction,
} from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS,
  filterValidGeoPoints,
  sanitizePositiveSpeed,
} from './limits.js';
import type { PlannerOutput } from './waypoint.js';

export function planPatrolMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: PatrolParams | undefined = mission.patrolParams;
  if (!params) {
    warnings.push('AI patrol (targetDetection) mission requires patrolParams.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const altitudeM = Math.max(
    5,
    Number.isFinite(params.altitudeM) && params.altitudeM > 0
      ? params.altitudeM
      : (mission.config.globalAltitudeM || 60),
  );
  const speedMs = sanitizePositiveSpeed(
    params.speedMs ?? mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone.flight.maxHorizontalSpeedMs,
    warnings,
    'patrol speed',
  );
  const rawPitch = Number.isFinite(params.gimbalPitchDeg) ? params.gimbalPitchDeg : -45;
  const gimbalPitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, rawPitch),
  );

  let patrolPoints: GeoPoint2D[] = [];
  const isAreaMode = params.mode === 'area';
  const lockNorthForObliqueArea = isAreaMode && Math.abs(gimbalPitchDeg) < 85;

  if (isAreaMode) {
    const validPoly = filterValidGeoPoints(params.polygon, 'patrol polygon', warnings);
    if (validPoly.length < 3) {
      warnings.push('Area patrol mode requires a valid polygon with at least 3 vertices.');
      return { waypoints: [], segments: [], actionTriggers: [], warnings };
    }
    const center = polygonCentroid(validPoly);
    const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
    const absPitchRad = degToRad(Math.max(15, Math.abs(gimbalPitchDeg)));
    const slantDistM = altitudeM / Math.max(0.25, Math.sin(absPitchRad));
    const pullbackM = lockNorthForObliqueArea
      ? altitudeM / Math.max(0.25, Math.tan(absPitchRad))
      : 0;

    // Pull polygon South by H*cot(|pitch|) when heading is locked North so -45° AI camera
    // continuously observes the entire patrol area across all serpentine legs!
    const enuPoly = validPoly.map((p) => {
      const e = wgs84ToEnu({ ...p, alt: 0 }, origin);
      return {
        east: e.east,
        north: e.north - pullbackM,
      };
    });
    const footprint = computeCameraFootprintSize(slantDistM, drone.camera);
    const spacing = Math.max(
      5,
      params.sweepSpacingM && Number.isFinite(params.sweepSpacingM)
        ? params.sweepSpacingM
        : footprint.widthM * 0.8,
    );
    // Use continuous 2-endpoint serpentine sweep lines so AI patrol cruises smoothly
    const { legs, truncated } = generatePolygonSweepEnu(
      enuPoly,
      0,
      spacing,
      spacing,
      MAX_PLANNED_WAYPOINTS,
      true,
    );
    if (truncated) {
      warnings.push(
        `Area patrol mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
      );
    }

    for (const leg of legs) {
      for (const pt of leg) {
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        patrolPoints.push({ lng: geo.lng, lat: geo.lat });
      }
    }
  } else {
    const validRoute = filterValidGeoPoints(params.route, 'patrol route', warnings);
    if (validRoute.length < 2) {
      warnings.push('Route patrol mode requires at least 2 valid route vertices.');
      return { waypoints: [], segments: [], actionTriggers: [], warnings };
    }
    if (validRoute.length > MAX_PLANNED_WAYPOINTS) {
      warnings.push(
        `Patrol route exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
      );
      patrolPoints = validRoute.slice(0, MAX_PLANNED_WAYPOINTS);
    } else {
      patrolPoints = [...validRoute];
    }
  }

  const lensFormat = drone.camera.defaultImageFormat ?? 'visable';

  const waypoints: Waypoint[] = patrolPoints.map((pt, idx) => {
    const next = patrolPoints[idx + 1];
    const prev = patrolPoints[idx - 1];
    const headingDeg = lockNorthForObliqueArea
      ? 0
      : next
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
          payloadLensIndex: lensFormat,
          fileSuffix: `patrol_${params.targetTypes.join('_') || 'ai'}`,
        });
      }
    }

    // Only pause and hover on discrete route checkpoints; area sweeps cruise continuously
    if (!isAreaMode && params.scanHoverSec > 0) {
      actions.push({
        id: `act_patrol_hover_${idx}`,
        type: 'hover',
        hoverTimeSec: params.scanHoverSec,
      });
    }

    if (params.captureOnDetect && (!isAreaMode || idx === 0 || idx === patrolPoints.length - 1)) {
      actions.push({
        id: `act_patrol_photo_${idx}`,
        type: 'takePhoto',
        payloadLensIndex: lensFormat,
        fileSuffix: `detect_${String(idx + 1).padStart(3, '0')}`,
      });
    }

    if (idx === patrolPoints.length - 1 && params.recordVideo) {
      actions.push({
        id: `act_patrol_rec_stop`,
        type: 'stopRecord',
        payloadLensIndex: lensFormat,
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
      headingMode: lockNorthForObliqueArea ? 'fixed' : 'followWayline',
      gimbalPitchDeg,
      turnMode:
        !isAreaMode && params.scanHoverSec > 0
          ? 'toPointAndStopWithDiscontinuityCurvature'
          : 'coordinateTurn',
      useStraightLine: true,
      actions,
      passIndex: 0,
      label: `Patrol Checkpoint ${idx + 1}`,
    };
  });

  // Authentic DJI WPML 1.0.6 targetDetection continuous AI trigger across the entire patrol span
  const actionTriggers: SegmentActionTrigger[] =
    waypoints.length >= 2
      ? [
          {
            startIndex: 0,
            endIndex: waypoints.length - 1,
            triggerType: 'betweenAdjacentPointsIncludeFirstPoint',
            triggerParam: 1,
            action: {
              id: 'trig_patrol_target_detection',
              type: 'targetDetection',
              targetTypes:
                params.targetTypes && params.targetTypes.length > 0
                  ? [...params.targetTypes]
                  : ['person', 'vehicle'],
            },
            passIndex: 0,
          },
        ]
      : [];

  const segments: WaylineSegment[] =
    waypoints.length > 0
      ? [
          {
            startIndex: 0,
            endIndex: waypoints.length - 1,
            label: `AI Patrol (${params.targetTypes.join(', ') || 'general'})`,
            passIndex: 0,
            actionTriggers: actionTriggers.length > 0 ? actionTriggers : undefined,
          },
        ]
      : [];

  return { waypoints, segments, actionTriggers, warnings };
}
