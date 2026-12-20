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
 * Generates a centered boustrophedon (serpentine) sweep path across an ENU polygon
 * at a specified flight heading angle (clockwise from North).
 *
 * Scanlines are symmetrically centered around `(minX + maxX) / 2` at exact
 * `trackSpacingM` intervals (instead of distorting spacing to `width / (N - 1)`),
 * matching DJI FlightHub 2 / Pilot 2 area photogrammetry geometry.
 *
 * Handles concave polygons accurately by emitting separate interior legs
 * for each even-odd scanline pair `[y_{2k}, y_{2k+1}]` without cutting
 * through exterior cavities.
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

  // Symmetrically centered scanline grid across [minX, maxX]
  const rawLineCount =
    width <= safeSpacing * 0.5
      ? 1
      : Math.max(1, Math.ceil(width / safeSpacing) + (width >= safeSpacing ? 1 : 0));
  const maxLinesAllowed = Math.max(1, Math.ceil(maxPoints / 2));
  const truncatedByLines = rawLineCount > maxLinesAllowed;
  const lineCount = Math.min(rawLineCount, maxLinesAllowed);

  const edgeInset = Math.min(0.05, width * 0.001);
  const usableWidth = Math.max(0, width - 2 * edgeInset);
  const midX = (minX + maxX) * 0.5;
  const stepX =
    lineCount <= 1
      ? 0
      : (lineCount - 1) * safeSpacing <= usableWidth
        ? safeSpacing
        : usableWidth / (lineCount - 1);
  const startX = midX - 0.5 * (lineCount - 1) * stepX;

  const lines: Point2D[][] = [];
  let pointBudget = maxPoints;
  let truncated = truncatedByLines;
  let forwardDir = true;

  for (let i = 0; i < lineCount; i++) {
    if (pointBudget < 2) {
      truncated = true;
      break;
    }

    let x = lineCount === 1 ? midX : startX + i * stepX;
    x = Math.max(minX + edgeInset, Math.min(maxX - edgeInset, x));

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
        legPts.push(rotatePoint({ east: x, north: yA }, -theta));
        legPts.push(rotatePoint({ east: x, north: yB }, -theta));
      } else {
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

function computeEffectiveSurveyFootprint(
  slantDistM: number,
  drone: DroneProfile,
): { widthM: number; heightM: number } {
  const rgbFp = computeCameraFootprintSize(slantDistM, drone.camera);
  const fmt = drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? '';
  if (drone.camera.hasThermal && drone.camera.thermalCamera && fmt.includes('ir')) {
    const tc = drone.camera.thermalCamera;
    const irFp = computeCameraFootprintSize(slantDistM, {
      ...drone.camera,
      sensorWidthMm: tc.sensorWidthMm,
      sensorHeightMm: tc.sensorHeightMm,
      focalLengthMm: tc.focalLengthMm,
      imageWidthPx: tc.imageWidthPx,
      imageHeightPx: tc.imageHeightPx,
    });
    return {
      widthM: Math.min(rgbFp.widthM, irFp.widthM),
      heightM: Math.min(rgbFp.heightM, irFp.heightM),
    };
  }
  return { widthM: rgbFp.widthM, heightM: rgbFp.heightM };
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
  const lensFormat =
    drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? 'visable';
  const minShutterSec = Math.max(
    drone.camera.minShutterIntervalSec,
    lensFormat.includes('ir')
      ? (drone.camera.thermalCamera?.minShutterIntervalSec ?? 1.0)
      : 0,
  );

  interface PassDef {
    sweepAngleDeg: number;
    pitchDeg: number;
    speedMs: number;
    /** When defined, translates the polygon backward by H*cot(|pitch|) and locks aircraft heading */
    fixedLookHeadingDeg?: number;
    label: string;
  }

  const nadirPitch = isOblique
    ? -90
    : Number.isFinite(params.gimbalPitchDeg)
      ? Math.max(drone.gimbal.minPitchDeg, Math.min(-10, params.gimbalPitchDeg))
      : -90;

  const passes: PassDef[] = [
    {
      sweepAngleDeg: normalizeHeadingDeg(baseAngle),
      pitchDeg: nadirPitch,
      speedMs: baseSpeed,
      fixedLookHeadingDeg:
        !isOblique && nadirPitch > -82 ? normalizeHeadingDeg(baseAngle) : undefined,
      label: isOblique ? 'Nadir Pass' : '2D Ortho Pass',
    },
  ];

  if (isOblique) {
    // Authentic DJI 5-way oblique: 4 directional passes with polygon pullback translation
    // (-H*cot(|pitch|)*sin(look), -H*cot(|pitch|)*cos(look)) and locked fixed heading!
    const hFwd = normalizeHeadingDeg(baseAngle);
    const hBack = normalizeHeadingDeg(baseAngle + 180);
    const hRight = normalizeHeadingDeg(baseAngle + 90);
    const hLeft = normalizeHeadingDeg(baseAngle + 270);
    passes.push(
      {
        sweepAngleDeg: hFwd,
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        fixedLookHeadingDeg: hFwd,
        label: 'Oblique Pass 1 (Forward)',
      },
      {
        sweepAngleDeg: hFwd,
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        fixedLookHeadingDeg: hBack,
        label: 'Oblique Pass 2 (Backward)',
      },
      {
        sweepAngleDeg: hRight,
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        fixedLookHeadingDeg: hRight,
        label: 'Oblique Pass 3 (Cross +90°)',
      },
      {
        sweepAngleDeg: hRight,
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        fixedLookHeadingDeg: hLeft,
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
    const absPitchRad = degToRad(Math.max(15, Math.abs(pass.pitchDeg)));
    // Slant range R = H / sin(|pitch|) scales camera footprint accurately for oblique passes
    const slantDistM = altitudeM / Math.max(0.25, Math.sin(absPitchRad));
    const passFp = computeEffectiveSurveyFootprint(slantDistM, drone);
    const trackSpacingM = Math.max(2, passFp.widthM * (1 - sideOverlap / 100));
    const photoSpacingM = Math.max(2, passFp.heightM * (1 - frontOverlap / 100));

    let passPoly = bufferedEnu;
    if (pass.fixedLookHeadingDeg !== undefined && Math.abs(pass.pitchDeg) < 88) {
      const pullbackM = altitudeM / Math.max(0.25, Math.tan(absPitchRad));
      const lookRad = degToRad(pass.fixedLookHeadingDeg);
      const shiftEast = -pullbackM * Math.sin(lookRad);
      const shiftNorth = -pullbackM * Math.cos(lookRad);
      passPoly = bufferedEnu.map((p) => ({
        east: p.east + shiftEast,
        north: p.north + shiftNorth,
      }));
    }

    const { legs, truncated } = generatePolygonSweepEnu(
      passPoly,
      pass.sweepAngleDeg,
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

        let wpHeading = pass.sweepAngleDeg;
        let wpHeadingMode: Waypoint['headingMode'] = 'followWayline';

        if (pass.fixedLookHeadingDeg !== undefined) {
          wpHeading = pass.fixedLookHeadingDeg;
          wpHeadingMode = 'fixed';
        } else {
          const nextPt = leg[ptIdx + 1];
          const prevPt = leg[ptIdx - 1];
          if (nextPt) {
            const nextGeo = enuToWgs84(
              { east: nextPt.east, north: nextPt.north, up: 0 },
              origin,
            );
            wpHeading = bearingDeg(geo, nextGeo);
          } else if (prevPt) {
            const prevGeo = enuToWgs84(
              { east: prevPt.east, north: prevPt.north, up: 0 },
              origin,
            );
            wpHeading = bearingDeg(prevGeo, geo);
          }
        }

        const actions: WaypointAction[] = [];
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
          headingDeg: Number(normalizeHeadingDeg(wpHeading).toFixed(2)),
          headingMode: wpHeadingMode,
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
                minShutterSec,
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

  // Elevation optimization calibration pass (-45° oblique line directed across polygon centroid)
  if (
    params.elevationOptimize &&
    !isOblique &&
    waypoints.length >= 2 &&
    waypoints.length + 2 <= MAX_PLANNED_WAYPOINTS
  ) {
    const exitWp = waypoints[waypoints.length - 1]!;
    const prevWp = waypoints[waypoints.length - 2]!;
    const exitEnu = wgs84ToEnu({ lng: exitWp.lng, lat: exitWp.lat, alt: 0 }, origin);
    const prevEnu = wgs84ToEnu({ lng: prevWp.lng, lat: prevWp.lat, alt: 0 }, origin);
    const lastDx = exitEnu.east - prevEnu.east;
    const lastDy = exitEnu.north - prevEnu.north;
    const lastLen = Math.hypot(lastDx, lastDy);
    // Pull snake exit back by 0.20 m when long enough so calibration turn begins cleanly (G11)
    if (lastLen > 2.0) {
      const pulled = enuToWgs84(
        {
          east: exitEnu.east - (lastDx / lastLen) * 0.2,
          north: exitEnu.north - (lastDy / lastLen) * 0.2,
          up: 0,
        },
        origin,
      );
      exitWp.lng = pulled.lng;
      exitWp.lat = pulled.lat;
    }

    const calPitch = Math.max(drone.gimbal.minPitchDeg, -45);
    const calSlant = altitudeM / Math.max(0.25, Math.sin(degToRad(Math.abs(calPitch))));
    const calFp = computeEffectiveSurveyFootprint(calSlant, drone);
    const calPhotoStep = Math.max(2, calFp.heightM * (1 - frontOverlap / 100));
    const calPullback = altitudeM / Math.max(0.25, Math.tan(degToRad(Math.abs(calPitch))));

    // Vector from exit corner toward centroid (0, 0)
    const toCenterDist = Math.hypot(-exitEnu.east, -exitEnu.north);
    const ux = toCenterDist > 1 ? -exitEnu.east / toCenterDist : 0;
    const uy = toCenterDist > 1 ? -exitEnu.north / toCenterDist : 1;
    const calHeading = normalizeHeadingDeg(bearingDeg(exitWp, center));

    // Start 0.85m laterally offset from exitWp (>= 0.6m spacing) and fly past centroid-pullback point
    const calStartEnu: Point2D = {
      east: exitEnu.east - uy * 0.85,
      north: exitEnu.north + ux * 0.85,
    };
    const endDistAlong = Math.max(12, toCenterDist - calPullback + Math.min(25, altitudeM * 0.35));
    const calEndEnu: Point2D = {
      east: calStartEnu.east + ux * endDistAlong,
      north: calStartEnu.north + uy * endDistAlong,
    };

    const calStartIdx = waypoints.length;
    const calEnuPts = [calStartEnu, calEndEnu];
    for (let i = 0; i < calEnuPts.length; i++) {
      const geo = enuToWgs84(
        { east: calEnuPts[i].east, north: calEnuPts[i].north, up: 0 },
        origin,
      );
      const idx = waypoints.length;
      const calActions: WaypointAction[] = [];
      if (i === 0) {
        calActions.push({
          id: `act_cal_gimbal_0`,
          type: 'gimbalRotate',
          gimbalPitchDeg: calPitch,
        });
      }
      if (!continuousCapture) {
        calActions.push({
          id: `act_cal_${i}`,
          type: 'takePhoto',
          payloadLensIndex: lensFormat,
        });
      }
      waypoints.push({
        id: `area_cal_${i}`,
        index: idx,
        lng: geo.lng,
        lat: geo.lat,
        alt: Number(altitudeM.toFixed(2)),
        speedMs: baseSpeed,
        useGlobalSpeed: true,
        headingDeg: Number(calHeading.toFixed(2)),
        headingMode: 'fixed',
        gimbalPitchDeg: calPitch,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        actions: calActions,
        passIndex: 0,
        label: 'Elevation Optimization',
      });
    }

    const calTriggers: SegmentActionTrigger[] = [];
    if (continuousCapture && waypoints.length - 1 > calStartIdx) {
      const isTiming = params.shootMode === 'time';
      const trig: SegmentActionTrigger = {
        startIndex: calStartIdx,
        endIndex: waypoints.length - 1,
        triggerType: isTiming ? 'multipleTiming' : 'multipleDistance',
        triggerParam: isTiming
          ? Number(Math.max(minShutterSec, calPhotoStep / Math.max(1, baseSpeed)).toFixed(2))
          : Number(Math.max(1, calPhotoStep).toFixed(2)),
        action: {
          id: 'trig_area_elev_opt',
          type: 'takePhoto',
          payloadLensIndex: lensFormat,
        },
        passIndex: 0,
      };
      calTriggers.push(trig);
      allTriggers.push(trig);
    }

    if (segments.length > 0) {
      const primarySeg = segments[segments.length - 1]!;
      primarySeg.endIndex = waypoints.length - 1;
      if (calTriggers.length > 0) {
        primarySeg.actionTriggers = [
          ...(primarySeg.actionTriggers ?? []),
          ...calTriggers,
        ];
      }
    } else {
      segments.push({
        startIndex: calStartIdx,
        endIndex: waypoints.length - 1,
        label: 'Elevation Optimization',
        passIndex: 0,
        actionTriggers: calTriggers.length > 0 ? calTriggers : undefined,
      });
    }
  }

  if (anyTruncated) {
    warnings.push(
      `Area mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase altitude, reduce overlap, or split the survey area.`,
    );
  }

  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
