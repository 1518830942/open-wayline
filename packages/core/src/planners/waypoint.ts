import { bearingDeg, isValidWgs84Coord, normalizeHeadingDeg } from '../geodesy.js';
import type {
  DroneProfile,
  Mission,
  SegmentActionTrigger,
  WaylineSegment,
  Waypoint,
} from '../types.js';
import { MAX_PLANNED_WAYPOINTS } from './limits.js';

export interface PlannerOutput {
  waypoints: Waypoint[];
  segments: WaylineSegment[];
  actionTriggers?: SegmentActionTrigger[];
  warnings: string[];
}

export function planWaypointMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  if (!mission.waypoints || mission.waypoints.length === 0) {
    warnings.push('Waypoint mission has no waypoints.');
    return { waypoints: [], segments: [], warnings };
  }

  let source = mission.waypoints;
  if (source.length > MAX_PLANNED_WAYPOINTS) {
    warnings.push(
      `Waypoint mission exceeded ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
    );
    source = source.slice(0, MAX_PLANNED_WAYPOINTS);
  }

  const waypoints: Waypoint[] = source.map((wp, idx) => {
    const next = source[idx + 1];
    const prev = source[idx - 1];
    let headingDeg = wp.headingDeg;
    if (headingDeg === undefined) {
      if (
        next &&
        isValidWgs84Coord(wp.lng, wp.lat) &&
        isValidWgs84Coord(next.lng, next.lat)
      ) {
        headingDeg = bearingDeg(wp, next);
      } else if (
        prev &&
        isValidWgs84Coord(prev.lng, prev.lat) &&
        isValidWgs84Coord(wp.lng, wp.lat)
      ) {
        headingDeg = bearingDeg(prev, wp);
      } else {
        headingDeg = 0;
      }
    }
    const speedMs =
      wp.useGlobalSpeed === false && wp.speedMs !== undefined
        ? wp.speedMs
        : (wp.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs);

    return {
      ...wp,
      id: wp.id || `wp_${idx}`,
      index: idx,
      speedMs,
      useGlobalSpeed: wp.useGlobalSpeed ?? wp.speedMs === undefined,
      headingDeg: Number.isFinite(headingDeg)
        ? Number(normalizeHeadingDeg(headingDeg).toFixed(2))
        : 0,
      headingMode: wp.headingMode ?? mission.config.globalHeadingMode,
      turnMode: wp.turnMode ?? mission.config.globalTurnMode,
      gimbalPitchDeg: wp.gimbalPitchDeg ?? -45,
      actions: (wp.actions ?? []).map((a, aIdx) => ({
        ...a,
        id: a.id || `act_${idx}_${aIdx}`,
      })),
    };
  });

  const validTriggers = (mission.actionTriggers ?? []).filter(
    (t) =>
      t &&
      t.startIndex >= 0 &&
      t.endIndex < waypoints.length &&
      t.endIndex > t.startIndex &&
      Number.isFinite(t.triggerParam) &&
      t.triggerParam > 0,
  );

  return {
    waypoints,
    segments: [
      {
        startIndex: 0,
        endIndex: waypoints.length - 1,
        label: 'Waypoint Route',
        passIndex: 0,
        actionTriggers: validTriggers.length > 0 ? validTriggers : undefined,
      },
    ],
    actionTriggers: validTriggers.length > 0 ? validTriggers : undefined,
    warnings,
  };
}
