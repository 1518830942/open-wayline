import { computeCameraFootprintSize } from '../fov.js';
import { createEnuFrame, degToRad, normalizeHeadingDeg, radToDeg } from '../geodesy.js';
import type { DroneProfile, Mission, SegmentActionTrigger, WaylineSegment, Waypoint, WaypointAction } from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS, MAX_PLANNER_ALTITUDE_M, clamp, clampOverlap, clampPitch, filterValidGeoPoints,
  finiteOr, posFinite, pushCappedWaypoint, pushSegmentIfNonEmpty, round2, sanitizeHeightBand,
  sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

export function planFacadeMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.facadeParams;
  const baseline = filterValidGeoPoints(params?.baseline, 'facade baseline', warnings);
  if (!params || baseline.length < 2) {
    warnings.push('Facade mission requires a valid baseline with at least 2 points.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const standoffM = clamp(posFinite(params.standoffDistanceM, 15), 3, MAX_PLANNER_ALTITUDE_M);
  const { bottomH, topH } = sanitizeHeightBand(params.bottomHeightM, params.topHeightM, 10, 20, 'Facade', warnings);
  const wallHeight = topH - bottomH;
  const clampedIncDeg = clamp(finiteOr(params.inclinationDeg, 0), -45, 60);
  const incRad = degToRad(clampedIncDeg), cosInc = Math.max(0.2, Math.cos(incRad)), tanInc = Math.tan(incRad);

  const fp = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(1.5, fp.widthM * (1 - clampOverlap(params.frontOverlapPct, 75) / 100));
  const vertStepM = Math.max(1.5, fp.heightM * (1 - clampOverlap(params.sideOverlapPct, 70) / 100));

  const frame = createEnuFrame({ lng: baseline[0].lng, lat: baseline[0].lat, alt: 0 });
  const enuBase = baseline.map((p) => frame.toEnuXY(p.lng, p.lat));
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs, drone.flight.defaultSpeedMs, Math.min(6, drone.flight.maxHorizontalSpeedMs), warnings, 'facade speed',
  );
  const extendM = clamp(finiteOr(params.extendEndsM, 0), 0, MAX_PLANNER_ALTITUDE_M);
  const rawPitch = Number.isFinite(params.gimbalPitchDeg) && params.gimbalPitchDeg !== 0 ? params.gimbalPitchDeg : -clampedIncDeg;
  const pitchDeg = clampPitch(rawPitch, -clampedIncDeg, drone);
  const continuous = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';

  const waypoints: Waypoint[] = [], segments: WaylineSegment[] = [], allTriggers: SegmentActionTrigger[] = [];
  let truncated = false;

  for (let sIdx = 0; sIdx < enuBase.length - 1 && !truncated; sIdx++) {
    const pA = enuBase[sIdx], pB = enuBase[sIdx + 1];
    const dx = pB.east - pA.east, dy = pB.north - pA.north, segLen = Math.hypot(dx, dy);
    if (segLen < 0.6) continue;

    const tx = dx / segLen, ty = dy / segLen;
    const nx = params.side === 'left' ? -ty : ty, ny = params.side === 'left' ? tx : -tx;
    const inwardHeading = round2(normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny))));
    const totalSpan = segLen + extendM * 2;
    const numCols = clamp(Math.ceil(totalSpan / horizStepM) + 1, 2, 2000);
    const numRows = clamp(Math.ceil(wallHeight / vertStepM) + 1, 2, 2000);
    const segStart = waypoints.length;
    const faceTriggers: SegmentActionTrigger[] = [];

    const pushStation = (u: number, h: number, tag: string, isFaceStart: boolean, isLineStart: boolean): boolean => {
      const idx = waypoints.length;
      const effOffset = standoffM / cosInc - (h - bottomH) * tanInc;
      const geo = frame.toWgs84XY(pA.east + tx * u + nx * effOffset, pA.north + ty * u + ny * effOffset);
      const actions: WaypointAction[] = [];
      if (isFaceStart || (continuous && isLineStart)) actions.push({ id: `act_facade_gimbal_${idx}`, type: 'gimbalRotate', gimbalPitchDeg: pitchDeg });
      if (!continuous) actions.push({ id: `act_facade_${idx}`, type: 'takePhoto', payloadLensIndex: lensFormat });
      const ok = pushCappedWaypoint(waypoints, {
        id: `facade_s${sIdx}_${tag}`, lng: geo.lng, lat: geo.lat, alt: round2(h), speedMs,
        headingDeg: inwardHeading, headingMode: 'fixed', gimbalPitchDeg: pitchDeg,
        actions, passIndex: sIdx, label: `Facade W${sIdx + 1} ${tag}`,
      });
      if (!ok) truncated = true;
      return ok;
    };

    const isVert = params.scanPattern === 'vertical';
    const outerCount = isVert ? numCols : numRows, innerCount = isVert ? numRows : numCols;
    const uAt = (c: number) => (c / (numCols - 1)) * totalSpan - extendM;
    const hAt = (r: number) => bottomH + (r / (numRows - 1)) * wallHeight;

    for (let o = 0; o < outerCount && !truncated; o++) {
      const fwd = o % 2 === 0;
      if (continuous) {
        const lineStart = waypoints.length;
        const ok = isVert
          ? pushStation(uAt(o), fwd ? bottomH : topH, `C${o + 1}a`, o === 0, true) && pushStation(uAt(o), fwd ? topH : bottomH, `C${o + 1}b`, false, false)
          : pushStation(fwd ? -extendM : totalSpan - extendM, hAt(o), `L${o + 1}a`, o === 0, true) && pushStation(fwd ? totalSpan - extendM : -extendM, hAt(o), `L${o + 1}b`, false, false);
        if (!ok) break;
        const trig: SegmentActionTrigger = {
          startIndex: lineStart, endIndex: waypoints.length - 1, triggerType: 'multipleDistance',
          triggerParam: round2(Math.max(1, isVert ? vertStepM : horizStepM)),
          action: { id: `trig_facade_s${sIdx}_${isVert ? 'c' : 'r'}${o}`, type: 'takePhoto', payloadLensIndex: lensFormat },
          passIndex: sIdx,
        };
        faceTriggers.push(trig);
        allTriggers.push(trig);
      } else {
        for (let step = 0; step < innerCount && !truncated; step++) {
          const i = fwd ? step : innerCount - 1 - step;
          const r = isVert ? i : o, c = isVert ? o : i;
          pushStation(uAt(c), hAt(r), `r${r}_c${c}`, o === 0 && step === 0, step === 0);
        }
      }
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, `Facade Face ${sIdx + 1}`, sIdx, faceTriggers);
  }

  if (waypoints.length === 0 && !truncated) warnings.push('Facade baseline segments are degenerate (< 0.6m); no waypoints generated.');
  if (truncated) warnings.push(`Facade mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase standoff distance or reduce overlap.`);
  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
