import { computeAltitudeForGsd, computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  bufferPolygonEnu,
  degToRad,
  enuToWgs84,
  normalizeHeadingDeg,
  polygonCentroid,
  wgs84ToEnu,
  type Point2D,
} from '../geodesy.js';
import type {
  AreaMappingParams,
  DroneProfile,
  GeoPoint3D,
  Mission,
  SegmentActionTrigger,
  WaylineSegment,
  Waypoint,
  WaypointAction,
} from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS,
  filterValidGeoPoints,
  sanitizePositiveSpeed,
} from './limits.js';
import type { PlannerOutput } from './waypoint.js';

function rotatePoint(p: Point2D, angleRad: number): Point2D {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return {
    east: p.east * c - p.north * s,
    north: p.east * s + p.north * c,
  };
}

/**
 * Generates a boustrophedon (serpentine) sweep path across an ENU polygon
 * at a specified flight heading angle (clockwise from North).
 * Handles concave polygons accurately by emitting separate interior legs
 * for each even-odd scanline pair `[y_{2k}, y_{2k+1}]` without cutting
 * through exterior cavities.
 *
 * When `continuousMode` is true (standard WPML continuous survey using
 * `multipleDistance`/`multipleTiming`), emits clean 2-point leg endpoints `[start, end]`.
 * When `continuousMode` is false (`hoverAtWaypoints`), emits discrete stations spaced by `photoSpacingM`.
 */
export function generatePolygonSweepEnu(
  polygonEnu: Point2D[],
  flightAngleDeg: number,
  trackSpacingM: number,
  photoSpacingM: number,
  maxPoints = MAX_PLANNED_WAYPOINTS,
  continuousMode = true,
): { legs: Point2D[][]; truncated: boolean } {
  if (polygonEnu.length < 3 || maxPoints <= 0) {
    return { legs: [], truncated: false };
  }
  const safeSpacing = Math.max(2, Number.isFinite(trackSpacingM) ? trackSpacingM : 20);
  const safePhotoStep = Math.max(2, Number.isFinite(photoSpacingM) ? photoSpacingM : 20);

  const theta = degToRad(Number.isFinite(flightAngleDeg) ? flightAngleDeg : 0);
  const rotated = polygonEnu.map((p) => rotatePoint(p, theta));

  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of rotated) {
    if (p.east < minX) minX = p.east;
    if (p.east > maxX) maxX = p.east;
  }

  const width = maxX - minX;
  if (!Number.isFinite(width) || width < 0.1) {
    return { legs: [], truncated: false };
  }

  const rawLineCount = Math.max(1, Math.ceil(width / safeSpacing) + 1);
  const maxLinesAllowed = Math.max(1, Math.ceil(maxPoints / 2));
  const truncatedByLines = rawLineCount > maxLinesAllowed;
  const lineCount = Math.min(rawLineCount, maxLinesAllowed);
  const actualSpacing = lineCount > 1 ? width / (lineCount - 1) : 0;

  const lines: Point2D[][] = [];
  let pointBudget = maxPoints;
  let truncated = truncatedByLines;
  let forwardDir = true;

  for (let i = 0; i < lineCount; i++) {
    if (pointBudget < 2) {
      truncated = true;
      break;
    }

    let x = lineCount === 1 ? (minX + maxX) / 2 : minX + i * actualSpacing;
    if (i === 0 && width > 0.2) x += Math.min(0.05, width * 0.001);
    if (i === lineCount - 1 && width > 0.2) x -= Math.min(0.05, width * 0.001);

    const yIntersections: number[] = [];
    for (let e = 0; e < rotated.length; e++) {
      const a = rotated[e];
      const b = rotated[(e + 1) % rotated.length];
      if ((a.east <= x && b.east > x) || (b.east <= x && a.east > x)) {
        const t = (x - a.east) / (b.east - a.east);
        yIntersections.push(a.north + t * (b.north - a.north));
      }
    }
    if (yIntersections.length < 2) continue;
    yIntersections.sort((a, b) => a - b);

    const spans: Array<[number, number]> = [];
    for (let k = 0; k + 1 < yIntersections.length; k += 2) {
      const segStart = yIntersections[k];
      const segEnd = yIntersections[k + 1];
      if (segEnd - segStart >= 0.6) {
        spans.push([segStart, segEnd]);
      }
    }
    if (spans.length === 0) continue;

    const orderedSpans = forwardDir ? spans : [...spans].reverse();

    for (const [segStart, segEnd] of orderedSpans) {
      if (pointBudget < 2) {
        truncated = true;
        break;
      }
      const yA = forwardDir ? segStart : segEnd;
      const yB = forwardDir ? segEnd : segStart;

      const legPts: Point2D[] = [];
      if (continuousMode) {
        // Clean geometric leg endpoints for continuous multipleDistance / multipleTiming capture
        legPts.push(rotatePoint({ east: x, north: yA }, -theta));
        legPts.push(rotatePoint({ east: x, north: yB }, -theta));
      } else {
        // Discrete hover-and-shoot stations spaced by photoSpacingM
        const legLen = Math.abs(yB - yA);
        const maxSteps = Math.min(200, pointBudget - 1);
        const desiredSteps = Math.max(1, Math.min(maxSteps, Math.ceil(legLen / safePhotoStep)));
        for (let s = 0; s <= desiredSteps; s++) {
          const frac = s / desiredSteps;
          const y = yA + (yB - yA) * frac;
          legPts.push(rotatePoint({ east: x, north: y }, -theta));
        }
      }

      pointBudget -= legPts.length;
      lines.push(legPts);
    }

    forwardDir = !forwardDir;
  }

  return { legs: lines, truncated };
}

export function planAreaMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: AreaMappingParams | undefined = mission.areaParams;
  const polygon = filterValidGeoPoints(params?.polygon, 'area polygon', warnings);
  if (!params || polygon.length < 3) {
    warnings.push('Area mapping mission requires a valid polygon with at least 3 vertices.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const rawAlt =
    params.useGsd &&
    params.targetGsdCm &&
    Number.isFinite(params.targetGsdCm) &&
    params.targetGsdCm > 0
      ? computeAltitudeForGsd(params.targetGsdCm, drone.camera)
      : Number.isFinite(params.altitudeM) && params.altitudeM > 0
        ? params.altitudeM
        : mission.config.globalAltitudeM || 80;
  const altitudeM = Math.max(5, rawAlt);

  const frontOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 80),
  );
  const sideOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70),
  );

  const footprint = computeCameraFootprintSize(altitudeM, drone.camera);
  const trackSpacingM = Math.max(2, footprint.widthM * (1 - sideOverlap / 100));
  const photoSpacingM = Math.max(2, footprint.heightM * (1 - frontOverlap / 100));

  const center = polygonCentroid(polygon);
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const baseEnu = polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const marginM = Number.isFinite(params.marginM) ? params.marginM : 0;
  const bufferedEnu =
    Math.abs(marginM) > 1e-3 ? bufferPolygonEnu(baseEnu, marginM) : baseEnu;

  const isOblique = mission.type === 'mapping3d' || Boolean(params.obliqueMode);
  const obliquePitch = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(
      -15,
      Number.isFinite(params.obliqueGimbalPitchDeg)
        ? (params.obliqueGimbalPitchDeg ?? -45)
        : -45,
    ),
  );
  const baseSpeed = sanitizePositiveSpeed(
    mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone.flight.maxHorizontalSpeedMs,
    warnings,
    'area flight speed',
  );
  const obliqueSpeed =
    params.obliqueSpeedMs !== undefined
      ? sanitizePositiveSpeed(
          params.obliqueSpeedMs,
          drone.flight.defaultSpeedMs,
          drone.flight.maxHorizontalSpeedMs,
          warnings,
          'oblique flight speed',
        )
      : Math.min(baseSpeed, drone.flight.defaultSpeedMs);

  const baseAngle = Number.isFinite(params.flightAngleDeg) ? params.flightAngleDeg : 0;
  const continuousCapture = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';

  interface PassDef {
    angleDeg: number;
    pitchDeg: number;
    speedMs: number;
    extraMarginM: number;
    label: string;
  }

  const passes: PassDef[] = [
    {
      angleDeg: normalizeHeadingDeg(baseAngle),
      pitchDeg: isOblique
        ? -90
        : Number.isFinite(params.gimbalPitchDeg)
          ? params.gimbalPitchDeg
          : -90,
      speedMs: baseSpeed,
      extraMarginM: 0,
      label: isOblique ? 'Nadir Pass' : '2D Ortho Pass',
    },
  ];

  if (isOblique) {
    const obliqueShift = Math.min(
      60,
      altitudeM * Math.tan(degToRad(90 + obliquePitch)) * 0.45,
    );
    passes.push(
      {
        angleDeg: normalizeHeadingDeg(baseAngle),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 1 (Forward)',
      },
      {
        angleDeg: normalizeHeadingDeg(baseAngle + 180),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 2 (Backward)',
      },
      {
        angleDeg: normalizeHeadingDeg(baseAngle + 90),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 3 (Cross +90°)',
      },
      {
        angleDeg: normalizeHeadingDeg(baseAngle + 270),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 4 (Cross -90°)',
      },
    );
  }

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  const allTriggers: SegmentActionTrigger[] = [];
  let anyTruncated = false;

  for (let pIdx = 0; pIdx < passes.length; pIdx++) {
    const remainingBudget = MAX_PLANNED_WAYPOINTS - waypoints.length;
    if (remainingBudget < 2) {
      anyTruncated = true;
      break;
    }

    const pass = passes[pIdx];
    const passPoly =
      pass.extraMarginM > 0.1
        ? bufferPolygonEnu(bufferedEnu, pass.extraMarginM)
        : bufferedEnu;

    const { legs, truncated } = generatePolygonSweepEnu(
      passPoly,
      pass.angleDeg,
      trackSpacingM,
      photoSpacingM,
      remainingBudget,
      continuousCapture,
    );
    if (truncated) anyTruncated = true;
    if (legs.length === 0) continue;

    const segStartIdx = waypoints.length;
    const passTriggers: SegmentActionTrigger[] = [];

    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const leg = legs[lIdx];
      const legStartIdx = waypoints.length;

      for (let ptIdx = 0; ptIdx < leg.length; ptIdx++) {
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
          anyTruncated = true;
          break;
        }
        const pt = leg[ptIdx];
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        const idx = waypoints.length;

        const nextPt = leg[ptIdx + 1];
        const prevPt = leg[ptIdx - 1];
        let legHeading = pass.angleDeg;
        if (nextPt) {
          const nextGeo = enuToWgs84(
            { east: nextPt.east, north: nextPt.north, up: 0 },
            origin,
          );
          legHeading = bearingDeg(geo, nextGeo);
        } else if (prevPt) {
          const prevGeo = enuToWgs84(
            { east: prevPt.east, north: prevPt.north, up: 0 },
            origin,
          );
          legHeading = bearingDeg(prevGeo, geo);
        }

        const actions: WaypointAction[] = [];
        // Explicit per-pass gimbal angle setup at the start of each survey pass
        if (lIdx === 0 && ptIdx === 0) {
          actions.push({
            id: `act_area_gimbal_p${pIdx}`,
            type: 'gimbalRotate',
            gimbalPitchDeg: pass.pitchDeg,
          });
        }
        if (!continuousCapture) {
          actions.push({
            id: `act_area_${pIdx}_${lIdx}_${ptIdx}`,
            type: 'takePhoto',
            payloadLensIndex: lensFormat,
          });
        }

        waypoints.push({
          id: `area_p${pIdx}_w${idx}`,
          index: idx,
          lng: geo.lng,
          lat: geo.lat,
          alt: Number(altitudeM.toFixed(2)),
          speedMs: pass.speedMs,
          useGlobalSpeed: pass.speedMs === baseSpeed,
          headingDeg: Number(normalizeHeadingDeg(legHeading).toFixed(2)),
          headingMode: 'followWayline',
          gimbalPitchDeg: pass.pitchDeg,
          turnMode: params.hoverAtWaypoints
            ? 'toPointAndStopWithDiscontinuityCurvature'
            : 'coordinateTurn',
          useStraightLine: true,
          actions,
          passIndex: pIdx,
          label: `${pass.label} L${lIdx + 1}`,
        });
      }

      const legEndIdx = waypoints.length - 1;
      if (continuousCapture && legEndIdx > legStartIdx) {
        const isTiming = params.shootMode === 'time';
        const triggerParam = isTiming
          ? Number(
              Math.max(
                drone.camera.minShutterIntervalSec,
                photoSpacingM / Math.max(1, pass.speedMs),
              ).toFixed(2),
            )
          : Number(Math.max(1, photoSpacingM).toFixed(2));
        const trig: SegmentActionTrigger = {
          startIndex: legStartIdx,
          endIndex: legEndIdx,
          triggerType: isTiming ? 'multipleTiming' : 'multipleDistance',
          triggerParam,
          action: {
            id: `trig_area_p${pIdx}_l${lIdx}`,
            type: 'takePhoto',
            payloadLensIndex: lensFormat,
          },
          passIndex: pIdx,
        };
        passTriggers.push(trig);
        allTriggers.push(trig);
      }
    }

    if (waypoints.length > segStartIdx) {
      segments.push({
        startIndex: segStartIdx,
        endIndex: waypoints.length - 1,
        label: pass.label,
        passIndex: pIdx,
        actionTriggers: passTriggers.length > 0 ? passTriggers : undefined,
      });
    }
  }

  // Elevation optimization calibration pass (oblique center shots for focal-length self-calibration)
  if (
    params.elevationOptimize &&
    waypoints.length >= 2 &&
    waypoints.length + 2 <= MAX_PLANNED_WAYPOINTS
  ) {
    const calStartIdx = waypoints.length;
    const calPts = [bufferedEnu[0], bufferedEnu[Math.floor(bufferedEnu.length / 2)]];
    for (let i = 0; i < calPts.length; i++) {
      const geo = enuToWgs84(
        { east: calPts[i].east, north: calPts[i].north, up: 0 },
        origin,
      );
      const headingToCenter = bearingDeg(geo, center);
      const idx = waypoints.length;
      const calActions: WaypointAction[] = [];
      if (i === 0) {
        calActions.push({
          id: `act_cal_gimbal_${i}`,
          type: 'gimbalRotate',
          gimbalPitchDeg: -60,
        });
      }
      calActions.push({
        id: `act_cal_${i}`,
        type: 'takePhoto',
        payloadLensIndex: lensFormat,
      });
      waypoints.push({
        id: `area_cal_${i}`,
        index: idx,
        lng: geo.lng,
        lat: geo.lat,
        alt: Number(altitudeM.toFixed(2)),
        speedMs: baseSpeed,
        useGlobalSpeed: true,
        headingDeg: Number(normalizeHeadingDeg(headingToCenter).toFixed(2)),
        headingMode: 'smoothTransition',
        gimbalPitchDeg: -60,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        actions: calActions,
        passIndex: passes.length,
        label: 'Elevation Optimization',
      });
    }
    segments.push({
      startIndex: calStartIdx,
      endIndex: waypoints.length - 1,
      label: 'Elevation Optimization',
      passIndex: passes.length,
    });
  }

  if (anyTruncated) {
    warnings.push(
      `Area mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase altitude, reduce overlap, or split the survey area.`,
    );
  }

  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
