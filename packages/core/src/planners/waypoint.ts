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

  const globalHeadingMode = mission.config.globalHeadingMode;
  const globalTurnMode = mission.config.globalTurnMode;
  const fallbackGlobalSpeed =
    mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
  const n = source.length;
  const waypoints = new Array<Waypoint>(n);

  for (let idx = 0; idx < n; idx++) {
    const wp = source[idx];
    let headingDeg = wp.headingDeg;
    if (headingDeg === undefined) {
      const next = source[idx + 1];
      const prev = source[idx - 1];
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
        : (wp.speedMs ?? fallbackGlobalSpeed);

    const srcActs = wp.actions;
    const actLen = srcActs ? srcActs.length : 0;
    const clonedActs = new Array<Waypoint['actions'][number]>(actLen);
    for (let aIdx = 0; aIdx < actLen; aIdx++) {
      const a = srcActs![aIdx];
      clonedActs[aIdx] = {
        ...a,
        id: a.id || `act_${idx}_${aIdx}`,
      };
    }

    waypoints[idx] = {
      ...wp,
      id: wp.id || `wp_${idx}`,
      index: idx,
      speedMs,
      useGlobalSpeed: wp.useGlobalSpeed ?? wp.speedMs === undefined,
      headingDeg: Number.isFinite(headingDeg)
        ? Math.round(normalizeHeadingDeg(headingDeg) * 100) / 100
        : 0,
      headingMode: wp.headingMode ?? globalHeadingMode,
      turnMode: wp.turnMode ?? globalTurnMode,
      gimbalPitchDeg: wp.gimbalPitchDeg ?? -45,
      actions: clonedActs,
    };
  }

  const validTriggers: SegmentActionTrigger[] = [];
  const srcTriggers = mission.actionTriggers;
  if (srcTriggers && srcTriggers.length > 0) {
    for (let i = 0; i < srcTriggers.length; i++) {
      const t = srcTriggers[i];
      if (
        t &&
        t.startIndex >= 0 &&
        t.endIndex < waypoints.length &&
        t.endIndex > t.startIndex &&
        Number.isFinite(t.triggerParam) &&
        t.triggerParam > 0
      ) {
        validTriggers.push({ ...t, action: { ...t.action } });
      }
    }
  }

  // Group contiguous passIndex runs into distinct WaylineSegments so multi-Folder
  // imported waypoint missions preserve per-Folder sub-waylines 1:1 on re-compile.
  const segments: WaylineSegment[] = [];
  if (waypoints.length > 0) {
    let segStart = 0;
    let currPass = waypoints[0].passIndex ?? 0;
    for (let i = 1; i <= waypoints.length; i++) {
      const nextPass =
        i < waypoints.length ? (waypoints[i].passIndex ?? currPass) : -1;
      if (i === waypoints.length || nextPass !== currPass) {
        const segEnd = i - 1;
        const segTriggers = validTriggers.filter(
          (t) => t.startIndex >= segStart && t.endIndex <= segEnd,
        );
        segments.push({
          startIndex: segStart,
          endIndex: segEnd,
          label:
            segments.length === 0 && i === waypoints.length
              ? 'Waypoint Route'
              : `Pass ${segments.length + 1}`,
          passIndex: currPass,
          actionTriggers: segTriggers.length > 0 ? segTriggers : undefined,
        });
        segStart = i;
        currPass = nextPass;
      }
    }
  }

  return {
    waypoints,
    segments,
    actionTriggers: validTriggers.length > 0 ? validTriggers : undefined,
    warnings,
  };
}
