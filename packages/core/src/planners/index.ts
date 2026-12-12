import { getDroneProfile } from '../drones.js';
import { applyElevationAndTerrainFollow } from '../elevation.js';
import { validateMissionSafety } from '../safety.js';
import { computeFlightStats } from '../stats.js';
import type {
  CompiledWayline,
  Mission,
  MissionType,
  PlanMissionOptions,
  WpmlTemplateType,
} from '../types.js';
import { planAreaMission } from './area.js';
import { planFacadeMission } from './facade.js';
import { planPatrolMission } from './patrol.js';
import { planSolidOrbitMission } from './solid.js';
import { planStripMission } from './strip.js';
import { planSurfaceInspectMission } from './surfaceInspect.js';
import { planWaypointMission, type PlannerOutput } from './waypoint.js';

export function resolveWpmlTemplateType(missionType: MissionType): WpmlTemplateType {
  // Surface inspection compiles to universal WPML `waypoint` for broad hardware compatibility
  if (missionType === 'surfaceInspect') {
    return 'waypoint';
  }
  return missionType;
}

/**
 * Unified mission planner: dispatches to the appropriate geometric planner,
 * applies 5-mode altitude conversion and DEM terrain-following densification,
 * computes flight statistics and elevation profile, and executes the 6-domain
 * pre-flight safety validator.
 */
export function planMission(
  mission: Mission,
  options?: PlanMissionOptions,
): CompiledWayline {
  const drone = getDroneProfile(mission.droneId);
  let output: PlannerOutput;

  switch (mission.type) {
    case 'waypoint':
      output = planWaypointMission(mission, drone);
      break;
    case 'mapping2d':
    case 'mapping3d':
      output = planAreaMission(mission, drone);
      break;
    case 'mappingStrip':
      output = planStripMission(mission, drone);
      break;
    case 'facade':
      output = planFacadeMission(mission, drone);
      break;
    case 'mappingPrism':
    case 'mappingCylinder':
      output = planSolidOrbitMission(mission, drone);
      break;
    case 'surfaceInspect':
      output = planSurfaceInspectMission(mission, drone);
      break;
    case 'targetDetection':
      output = planPatrolMission(mission, drone);
      break;
    default:
      output = planWaypointMission(mission, drone);
      break;
  }

  const waypoints = applyElevationAndTerrainFollow(
    output.waypoints,
    mission.config,
    options?.elevationGrid,
  );

  // Recompute segment spans if terrain densification added intermediate waypoints
  let segments = output.segments;
  if (waypoints.length !== output.waypoints.length && waypoints.length > 0) {
    const byPass = new Map<number, { start: number; end: number; label: string }>();
    for (const wp of waypoints) {
      const p = wp.passIndex ?? 0;
      const existing = byPass.get(p);
      if (!existing) {
        const origLabel =
          output.segments.find((s) => s.passIndex === p)?.label ?? `Segment ${p + 1}`;
        byPass.set(p, { start: wp.index, end: wp.index, label: origLabel });
      } else {
        existing.end = wp.index;
      }
    }
    segments = Array.from(byPass.entries()).map(([passIndex, info]) => ({
      startIndex: info.start,
      endIndex: info.end,
      label: info.label,
      passIndex,
    }));
  }

  const stats = computeFlightStats(
    mission,
    waypoints,
    drone,
    options?.elevationGrid,
  );

  const safety = validateMissionSafety(mission, waypoints, stats, {
    ...options?.safetyLimits,
    elevationGrid: options?.elevationGrid ?? options?.safetyLimits?.elevationGrid,
    noFlyZones: options?.noFlyZones ?? options?.safetyLimits?.noFlyZones,
  });

  return {
    missionId: mission.id,
    missionType: mission.type,
    wpmlTemplateType: resolveWpmlTemplateType(mission.type),
    drone,
    waypoints,
    segments,
    stats,
    safety,
    warnings: output.warnings,
  };
}

export {
  MAX_PLANNED_WAYPOINTS,
  MIN_CUTTING_DISTANCE_M,
} from './limits.js';
export {
  planAreaMission,
  planFacadeMission,
  planPatrolMission,
  planSolidOrbitMission,
  planStripMission,
  planSurfaceInspectMission,
  planWaypointMission,
};
