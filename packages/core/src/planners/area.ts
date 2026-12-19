import { computeAltitudeForGsd } from '../fov.js';
import {
  bearingDeg, bufferPolygonEnu, createEnuFrame, degToRad, normalizeHeadingDeg, polygonCentroid, type Point2D,
} from '../geodesy.js';
import type { DroneProfile, Mission, SegmentActionTrigger, WaylineSegment, Waypoint, WaypointAction } from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS, MAX_PLANNER_ALTITUDE_M, clamp, clampPitch, computeOverlapSpacing, emitEnuLegWaypoints,
  filterValidGeoPoints, finiteOr, makeContinuousTrigger, pushCappedWaypoint, pushSegmentIfNonEmpty,
  round2, sanitizeAltitudeM, sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

export function generatePolygonSweepEnu(
  polygonEnu: Point2D[],
  flightAngleDeg: number,
  trackSpacingM: number,
  photoSpacingM: number,
  maxPoints = MAX_PLANNED_WAYPOINTS,
  continuousMode = true,
): { legs: Point2D[][]; truncated: boolean } {
  if (polygonEnu.length < 3 || maxPoints <= 0) return { legs: [], truncated: false };
  const safeSpacing = Math.max(2, finiteOr(trackSpacingM, 20));
  const safePhotoStep = Math.max(2, finiteOr(photoSpacingM, 20));
  const theta = degToRad(finiteOr(flightAngleDeg, 0));
  const cosT = Math.cos(theta), sinT = Math.sin(theta);

  let minX = Infinity, maxX = -Infinity;
  const rotated = polygonEnu.map((p) => {
    const east = p.east * cosT - p.north * sinT;
    if (east < minX) minX = east;
    if (east > maxX) maxX = east;
    return { east, north: p.east * sinT + p.north * cosT };
  });
  const width = maxX - minX;
  if (!Number.isFinite(width) || width < 0.1) return { legs: [], truncated: false };

  const rawLines = Math.max(1, Math.ceil(width / safeSpacing) + 1);
  const maxLines = Math.max(1, Math.ceil(maxPoints / 2));
  const lineCount = Math.min(rawLines, maxLines);
  const actualSpacing = lineCount > 1 ? width / (lineCount - 1) : 0;

  const lines: Point2D[][] = [];
  let budget = maxPoints, truncated = rawLines > maxLines, forwardDir = true;
  const toEnu = (x: number, y: number): Point2D => ({ east: x * cosT + y * sinT, north: -x * sinT + y * cosT });

  for (let i = 0; i < lineCount; i++) {
    if (budget < 2) { truncated = true; break; }
    let x = lineCount === 1 ? (minX + maxX) * 0.5 : minX + i * actualSpacing;
    if (width > 0.2) {
      if (i === 0) x += Math.min(0.05, width * 0.001);
      if (i === lineCount - 1) x -= Math.min(0.05, width * 0.001);
    }

    const ys: number[] = [];
    for (let e = 0; e < rotated.length; e++) {
      const a = rotated[e], b = rotated[(e + 1) % rotated.length];
      if ((a.east <= x && b.east > x) || (b.east <= x && a.east > x)) {
        ys.push(a.north + ((x - a.east) / (b.east - a.east)) * (b.north - a.north));
      }
    }
    if (ys.length < 2) continue;
    ys.sort((a, b) => a - b);

    const spanCount = ys.length >> 1;
    let anySpan = false;
    for (let s = 0; s < spanCount; s++) {
      const k = (forwardDir ? s : spanCount - 1 - s) * 2;
      const s0 = ys[k], s1 = ys[k + 1];
      if (s1 - s0 < 0.6) continue;
      anySpan = true;
      if (budget < 2) { truncated = true; break; }
      const yA = forwardDir ? s0 : s1, yB = forwardDir ? s1 : s0;
      if (continuousMode) {
        lines.push([toEnu(x, yA), toEnu(x, yB)]);
        budget -= 2;
      } else {
        const rawSteps = Math.ceil(Math.abs(yB - yA) / safePhotoStep);
        const maxSteps = Math.min(200, budget - 1);
        if (rawSteps > maxSteps) truncated = true;
        const steps = Math.max(1, Math.min(maxSteps, rawSteps));
        const legPts = new Array<Point2D>(steps + 1);
        for (let st = 0; st <= steps; st++) legPts[st] = toEnu(x, yA + ((yB - yA) * st) / steps);
        budget -= legPts.length;
        lines.push(legPts);
      }
    }
    if (anySpan) forwardDir = !forwardDir;
  }
  return { legs: lines, truncated };
}

export function planAreaMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.areaParams;
  const polygon = filterValidGeoPoints(params?.polygon, 'area polygon', warnings);
  if (!params || polygon.length < 3) {
    warnings.push('Area mapping mission requires a valid polygon with at least 3 vertices.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const rawAlt =
    params.useGsd && params.targetGsdCm && Number.isFinite(params.targetGsdCm) && params.targetGsdCm > 0
      ? computeAltitudeForGsd(params.targetGsdCm, drone.camera)
      : sanitizeAltitudeM(params.altitudeM, mission.config.globalAltitudeM, 80);
  const altitudeM = clamp(Number.isFinite(rawAlt) ? rawAlt : 80, 5, MAX_PLANNER_ALTITUDE_M);
  const { trackSpacingM, photoSpacingM } = computeOverlapSpacing(
    altitudeM, params.frontOverlapPct, params.sideOverlapPct, drone.camera, 80, 70, 2, 2,
  );

  const center = polygonCentroid(polygon);
  const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });
  const baseEnu = polygon.map((p) => frame.toEnuXY(p.lng, p.lat));
  const marginM = clamp(finiteOr(params.marginM, 0), -5000, 5000);
  const bufferedEnu = Math.abs(marginM) > 1e-3 ? bufferPolygonEnu(baseEnu, marginM) : baseEnu;

  const isOblique = mission.type === 'mapping3d' || Boolean(params.obliqueMode);
  const obliquePitch = clamp(finiteOr(params.obliqueGimbalPitchDeg, -45), Math.max(-85, drone.gimbal.minPitchDeg), -15);
  const baseSpeed = sanitizePositiveSpeed(
    mission.config.globalSpeedMs, drone.flight.defaultSpeedMs, drone.flight.maxHorizontalSpeedMs, warnings, 'area flight speed',
  );
  const obliqueSpeed = params.obliqueSpeedMs !== undefined
    ? sanitizePositiveSpeed(params.obliqueSpeedMs, drone.flight.defaultSpeedMs, drone.flight.maxHorizontalSpeedMs, warnings, 'oblique flight speed')
    : Math.min(baseSpeed, drone.flight.defaultSpeedMs);

  const baseAngle = finiteOr(params.flightAngleDeg, 0);
  const continuous = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';
  const roundedAlt = round2(altitudeM);
  const turnMode = params.hoverAtWaypoints ? 'toPointAndStopWithDiscontinuityCurvature' : 'coordinateTurn';

  const passes = [{
    angleDeg: normalizeHeadingDeg(baseAngle),
    pitchDeg: isOblique ? clampPitch(-90, -90, drone) : clampPitch(params.gimbalPitchDeg, -90, drone),
    speedMs: baseSpeed, extraMarginM: 0, label: isOblique ? 'Nadir Pass' : '2D Ortho Pass',
  }];
  if (isOblique) {
    const shift = Math.min(60, altitudeM * Math.tan(degToRad(90 + obliquePitch)) * 0.45);
    const obliqueSpecs: ReadonlyArray<readonly [number, string]> = [
      [0, 'Oblique Pass 1 (Forward)'], [180, 'Oblique Pass 2 (Backward)'],
      [90, 'Oblique Pass 3 (Cross +90°)'], [270, 'Oblique Pass 4 (Cross -90°)'],
    ];
    for (const [d, label] of obliqueSpecs) {
      passes.push({ angleDeg: normalizeHeadingDeg(baseAngle + d), pitchDeg: obliquePitch, speedMs: obliqueSpeed, extraMarginM: shift, label });
    }
  }

  const waypoints: Waypoint[] = [], segments: WaylineSegment[] = [], allTriggers: SegmentActionTrigger[] = [];
  let anyTruncated = false;

  for (let pIdx = 0; pIdx < passes.length; pIdx++) {
    const remaining = MAX_PLANNED_WAYPOINTS - waypoints.length;
    if (remaining < 2) { anyTruncated = true; break; }
    const pass = passes[pIdx];
    const passPoly = pass.extraMarginM > 0.1 ? bufferPolygonEnu(bufferedEnu, pass.extraMarginM) : bufferedEnu;
    const { legs, truncated } = generatePolygonSweepEnu(passPoly, pass.angleDeg, trackSpacingM, photoSpacingM, remaining, continuous);
    if (truncated) anyTruncated = true;
    if (legs.length === 0) continue;

    const segStart = waypoints.length;
    const passTriggers: SegmentActionTrigger[] = [];
    const useGlobalSpd = pass.speedMs === baseSpeed;
    const pt0 = { lng: 0, lat: 0 }, pt1 = { lng: 0, lat: 0 };
    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const legStart = waypoints.length, leg = legs[lIdx];
      let legTrunc = false;
      if (continuous && leg.length === 2) {
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) { legTrunc = true; }
        else {
          frame.toWgs84XYInto(leg[0].east, leg[0].north, pt0);
          frame.toWgs84XYInto(leg[1].east, leg[1].north, pt1);
          const h = round2(normalizeHeadingDeg(bearingDeg(pt0, pt1)));
          const lbl = `${pass.label} L${lIdx + 1}`;
          let idx = waypoints.length;
          waypoints.push({
            id: `area_p${pIdx}_w${idx}`, index: idx, lng: pt0.lng, lat: pt0.lat, alt: roundedAlt,
            speedMs: pass.speedMs, useGlobalSpeed: useGlobalSpd, headingDeg: h, headingMode: 'followWayline',
            gimbalPitchDeg: pass.pitchDeg, turnMode, useStraightLine: true,
            actions: lIdx === 0 ? [{ id: `act_area_gimbal_p${pIdx}`, type: 'gimbalRotate', gimbalPitchDeg: pass.pitchDeg }] : [],
            passIndex: pIdx, label: lbl,
          });
          if (waypoints.length >= MAX_PLANNED_WAYPOINTS) { legTrunc = true; }
          else {
            idx = waypoints.length;
            waypoints.push({
              id: `area_p${pIdx}_w${idx}`, index: idx, lng: pt1.lng, lat: pt1.lat, alt: roundedAlt,
              speedMs: pass.speedMs, useGlobalSpeed: useGlobalSpd, headingDeg: h, headingMode: 'followWayline',
              gimbalPitchDeg: pass.pitchDeg, turnMode, useStraightLine: true, actions: [], passIndex: pIdx, label: lbl,
            });
          }
        }
      } else {
        legTrunc = emitEnuLegWaypoints({
          frame, leg, waypoints, alt: roundedAlt, speedMs: pass.speedMs,
          useGlobalSpeed: useGlobalSpd, gimbalPitchDeg: pass.pitchDeg, turnMode, passIndex: pIdx,
          label: `${pass.label} L${lIdx + 1}`, fallbackHeadingDeg: pass.angleDeg,
          makeId: (_ptIdx, wpIdx) => `area_p${pIdx}_w${wpIdx}`,
          makeActions: (ptIdx) => {
            const acts: WaypointAction[] = [];
            if (lIdx === 0 && ptIdx === 0) acts.push({ id: `act_area_gimbal_p${pIdx}`, type: 'gimbalRotate', gimbalPitchDeg: pass.pitchDeg });
            if (!continuous) acts.push({ id: `act_area_${pIdx}_${lIdx}_${ptIdx}`, type: 'takePhoto', payloadLensIndex: lensFormat });
            return acts;
          },
        });
      }
      if (legTrunc) anyTruncated = true;
      const legEnd = waypoints.length - 1;
      if (continuous && legEnd > legStart) {
        const trig = makeContinuousTrigger(
          legStart, legEnd, params.shootMode, photoSpacingM, pass.speedMs,
          drone.camera.minShutterIntervalSec, `trig_area_p${pIdx}_l${lIdx}`, lensFormat, pIdx,
        );
        passTriggers.push(trig);
        allTriggers.push(trig);
      }
      if (legTrunc) break;
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, pass.label, pIdx, passTriggers);
  }

  if (params.elevationOptimize && waypoints.length >= 2 && waypoints.length + 2 <= MAX_PLANNED_WAYPOINTS) {
    const calStart = waypoints.length;
    const calPts = [bufferedEnu[0], bufferedEnu[Math.floor(bufferedEnu.length / 2)]];
    for (let i = 0; i < calPts.length; i++) {
      const geo = frame.toWgs84XY(calPts[i].east, calPts[i].north);
      const actions: WaypointAction[] = i === 0
        ? [{ id: `act_cal_gimbal_${i}`, type: 'gimbalRotate', gimbalPitchDeg: -60 }, { id: `act_cal_${i}`, type: 'takePhoto', payloadLensIndex: lensFormat }]
        : [{ id: `act_cal_${i}`, type: 'takePhoto', payloadLensIndex: lensFormat }];
      pushCappedWaypoint(waypoints, {
        id: `area_cal_${i}`, lng: geo.lng, lat: geo.lat, alt: roundedAlt, speedMs: baseSpeed, useGlobalSpeed: true,
        headingDeg: round2(normalizeHeadingDeg(bearingDeg(geo, center))), headingMode: 'smoothTransition',
        gimbalPitchDeg: -60, actions, passIndex: passes.length, label: 'Elevation Optimization',
      });
    }
    pushSegmentIfNonEmpty(segments, calStart, waypoints.length, 'Elevation Optimization', passes.length);
  }

  if (anyTruncated) {
    warnings.push(`Area mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase altitude, reduce overlap, or split the survey area.`);
  }
  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
