import { bearingDeg, normalizeHeadingDeg } from '../geodesy.js';
import type {
  DroneProfile,
  Mission,
  WaylineSegment,
  Waypoint,
} from '../types.js';

export interface PlannerOutput {
  waypoints: Waypoint[];
  segments: WaylineSegment[];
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

  const waypoints: Waypoint[] = mission.waypoints.map((wp, idx) => {
    const next = mission.waypoints[idx + 1];
    const prev = mission.waypoints[idx - 1];
    let headingDeg = wp.headingDeg;
    if (headingDeg === undefined) {
      if (next) {
        headingDeg = bearingDeg(wp, next);
      } else if (prev) {
        headingDeg = bearingDeg(prev, wp);
      } else {
        headingDeg = 0;
      }
    }
    const speedMs = wp.useGlobalSpeed === false && wp.speedMs !== undefined
      ? wp.speedMs
      : (wp.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs);

    return {
      ...wp,
      id: wp.id || `wp_${idx}`,
      index: idx,
      speedMs,
      useGlobalSpeed: wp.useGlobalSpeed ?? wp.speedMs === undefined,
      headingDeg: Number(normalizeHeadingDeg(headingDeg).toFixed(2)),
      headingMode: wp.headingMode ?? mission.config.globalHeadingMode,
      turnMode: wp.turnMode ?? mission.config.globalTurnMode,
      gimbalPitchDeg: wp.gimbalPitchDeg ?? -45,
      actions: (wp.actions ?? []).map((a, aIdx) => ({
        ...a,
        id: a.id || `act_${idx}_${aIdx}`,
      })),
    };
  });

  return {
    waypoints,
    segments: [
      {
        startIndex: 0,
        endIndex: waypoints.length - 1,
        label: 'Waypoint Route',
        passIndex: 0,
      },
    ],
    warnings,
  };
}
