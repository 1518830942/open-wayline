import { getDroneProfile } from '../drones.js';
import { applyElevationForPlanner } from '../elevation.js';
import { validateMissionSafety } from '../safety.js';
import { computeFlightStats } from '../stats.js';
import type {
  CompiledWayline,
  Mission,
  MissionType,
  PlanMissionOptions,
  SegmentActionTrigger,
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
 * remaps segment spans and continuous action triggers, computes flight statistics
 * and elevation profile, and executes the 6-domain pre-flight safety validator.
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

  const origWaypointLen = output.waypoints.length;
  const { waypoints, origToNewIndex } = applyElevationForPlanner(
    output.waypoints,
    mission.config,
    options?.elevationGrid,
  );

  let actionTriggers: SegmentActionTrigger[] | undefined;
  let segments = output.segments;

  if (origToNewIndex !== null) {
    const remapTrigger = (t: SegmentActionTrigger): SegmentActionTrigger => ({
      ...t,
      startIndex: origToNewIndex[t.startIndex] ?? t.startIndex,
      endIndex: origToNewIndex[t.endIndex] ?? t.endIndex,
    });

    actionTriggers =
      output.actionTriggers && output.actionTriggers.length > 0
        ? output.actionTriggers.map(remapTrigger)
        : undefined;

    segments = output.segments.map((seg) => ({
      ...seg,
      startIndex: origToNewIndex[seg.startIndex] ?? seg.startIndex,
      endIndex: origToNewIndex[seg.endIndex] ?? seg.endIndex,
      actionTriggers: seg.actionTriggers?.map(remapTrigger),
    }));
  } else {
    actionTriggers =
      output.actionTriggers && output.actionTriggers.length > 0
        ? output.actionTriggers
        : undefined;
  }

  if (waypoints.length !== origWaypointLen && waypoints.length > 0 && segments.length === 0) {
    segments = [
      {
        startIndex: 0,
        endIndex: waypoints.length - 1,
        label: mission.name,
        passIndex: 0,
        actionTriggers,
      },
    ];
  }

  const stats = computeFlightStats(
    mission,
    waypoints,
    drone,
    options?.elevationGrid,
    actionTriggers,
    true,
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
    actionTriggers,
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
