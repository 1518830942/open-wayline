import { normalizeHeadingDeg } from '../geodesy.js';
import type { DroneProfile, Mission, SegmentActionTrigger, WaylineSegment, Waypoint } from '../types.js';
import { MAX_PLANNED_WAYPOINTS, bearingAt, type PlannerOutput } from './common.js';

export type { PlannerOutput };

export function planWaypointMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  if (!mission.waypoints || mission.waypoints.length === 0) {
    warnings.push('Waypoint mission has no waypoints.');
    return { waypoints: [], segments: [], warnings };
  }

  let source = mission.waypoints;
  if (source.length > MAX_PLANNED_WAYPOINTS) {
    warnings.push(`Waypoint mission exceeded ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`);
    source = source.slice(0, MAX_PLANNED_WAYPOINTS);
  }

  const { globalHeadingMode, globalTurnMode } = mission.config;
  const fallbackSpeed = mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
  const waypoints: Waypoint[] = source.map((wp, idx) => {
    const rawHeading = wp.headingDeg ?? bearingAt(source, idx, 0);
    return {
      ...wp,
      id: wp.id || `wp_${idx}`,
      index: idx,
      speedMs: wp.useGlobalSpeed === true ? fallbackSpeed : (wp.speedMs ?? fallbackSpeed),
      useGlobalSpeed: wp.useGlobalSpeed ?? wp.speedMs === undefined,
      headingDeg: Number.isFinite(rawHeading) ? Math.round(normalizeHeadingDeg(rawHeading) * 100) / 100 : 0,
      headingMode: wp.headingMode ?? globalHeadingMode,
      turnMode: wp.turnMode ?? globalTurnMode,
      gimbalPitchDeg: wp.gimbalPitchDeg ?? -45,
      actions: (wp.actions ?? []).map((a, aIdx) => ({ ...a, id: a.id || `act_${idx}_${aIdx}` })),
    };
  });

  const validTriggers: SegmentActionTrigger[] = [];
  for (const t of mission.actionTriggers ?? []) {
    if (
      t && t.action && Number.isInteger(t.startIndex) && Number.isInteger(t.endIndex) &&
      t.startIndex >= 0 && t.endIndex < waypoints.length && t.endIndex > t.startIndex &&
      Number.isFinite(t.triggerParam) && t.triggerParam > 0
    ) {
      validTriggers.push({ ...t, action: { ...t.action } });
    }
  }

  const segments: WaylineSegment[] = [];
  let segStart = 0;
  let currPass = waypoints[0].passIndex ?? 0;
  for (let i = 1; i <= waypoints.length; i++) {
    const nextPass = i < waypoints.length ? (waypoints[i].passIndex ?? currPass) : -1;
    if (i === waypoints.length || nextPass !== currPass) {
      const segEnd = i - 1;
      const segTrigs = validTriggers.filter((t) => t.startIndex >= segStart && t.endIndex <= segEnd);
      segments.push({
        startIndex: segStart,
        endIndex: segEnd,
        label: segments.length === 0 && i === waypoints.length ? 'Waypoint Route' : `Pass ${segments.length + 1}`,
        passIndex: currPass,
        actionTriggers: segTrigs.length > 0 ? segTrigs : undefined,
      });
      segStart = i;
      currPass = nextPass;
    }
  }

  return {
    waypoints,
    segments,
    actionTriggers: validTriggers.length > 0 ? validTriggers : undefined,
    warnings,
  };
}
