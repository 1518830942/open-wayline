import { getDroneProfile } from '../drones.js';
import { applyElevationForPlanner } from '../elevation.js';
import { validateMissionSafety } from '../safety.js';
import { computeFlightStats } from '../stats.js';
import type {
  CompiledWayline,
  DroneProfile,
  Mission,
  MissionType,
  PlanMissionOptions,
  SegmentActionTrigger,
  WpmlTemplateType,
} from '../types.js';
import { planAreaMission } from './area.js';
import type { PlannerOutput } from './common.js';
import { planFacadeMission } from './facade.js';
import { planPatrolMission } from './patrol.js';
import { planSolidOrbitMission } from './solid.js';
import { planStripMission } from './strip.js';
import { planSurfaceInspectMission } from './surfaceInspect.js';
import { planWaypointMission } from './waypoint.js';

export const resolveWpmlTemplateType = (missionType: MissionType): WpmlTemplateType =>
  missionType === 'surfaceInspect' ? 'waypoint' : missionType;

const PLANNERS: Record<MissionType, (m: Mission, d: DroneProfile) => PlannerOutput> = {
  waypoint: planWaypointMission, mapping2d: planAreaMission, mapping3d: planAreaMission,
  mappingStrip: planStripMission, facade: planFacadeMission, mappingPrism: planSolidOrbitMission,
  mappingCylinder: planSolidOrbitMission, surfaceInspect: planSurfaceInspectMission, targetDetection: planPatrolMission,
};

export function planMission(mission: Mission, options?: PlanMissionOptions): CompiledWayline {
  const drone = getDroneProfile(mission.droneId);
  const planner = Object.hasOwn(PLANNERS, mission.type) ? PLANNERS[mission.type] : planWaypointMission;
  const output = planner(mission, drone);
  const origLen = output.waypoints.length;
  const { waypoints, origToNewIndex } = applyElevationForPlanner(output.waypoints, mission.config, options?.elevationGrid);

  let actionTriggers = output.actionTriggers?.length ? output.actionTriggers : undefined;
  let segments = output.segments;
  if (origToNewIndex !== null) {
    const remap = (t: SegmentActionTrigger): SegmentActionTrigger => ({
      ...t, startIndex: origToNewIndex[t.startIndex] ?? t.startIndex, endIndex: origToNewIndex[t.endIndex] ?? t.endIndex,
    });
    actionTriggers = actionTriggers?.map(remap);
    segments = output.segments.map((seg) => ({
      ...seg, startIndex: origToNewIndex[seg.startIndex] ?? seg.startIndex,
      endIndex: origToNewIndex[seg.endIndex] ?? seg.endIndex, actionTriggers: seg.actionTriggers?.map(remap),
    }));
  }
  if (waypoints.length !== origLen && waypoints.length > 0 && segments.length === 0) {
    segments = [{ startIndex: 0, endIndex: waypoints.length - 1, label: mission.name, passIndex: 0, actionTriggers }];
  }

  const stats = computeFlightStats(mission, waypoints, drone, options?.elevationGrid, actionTriggers, true);
  const safety = validateMissionSafety(mission, waypoints, stats, {
    ...options?.safetyLimits,
    elevationGrid: options?.elevationGrid ?? options?.safetyLimits?.elevationGrid,
    noFlyZones: options?.noFlyZones ?? options?.safetyLimits?.noFlyZones,
  });

  return {
    missionId: mission.id, missionType: mission.type, wpmlTemplateType: resolveWpmlTemplateType(mission.type),
    drone, waypoints, segments, actionTriggers, stats, safety, warnings: output.warnings,
  };
}

export { MAX_PLANNED_WAYPOINTS, MIN_CUTTING_DISTANCE_M } from './limits.js';
export {
  planAreaMission, planFacadeMission, planPatrolMission, planSolidOrbitMission,
  planStripMission, planSurfaceInspectMission, planWaypointMission,
};
