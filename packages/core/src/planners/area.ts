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
  WaylineSegment,
  Waypoint,
} from '../types.js';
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
 */
export function generatePolygonSweepEnu(
  polygonEnu: Point2D[],
  flightAngleDeg: number,
  trackSpacingM: number,
  photoSpacingM: number,
): Point2D[][] {
  if (polygonEnu.length < 3) return [];
  const safeSpacing = Math.max(2, trackSpacingM);
  const safePhotoStep = Math.max(2, photoSpacingM);

  // Rotate polygon so sweep legs run parallel to the +Y (north) axis in local rotated space.
  // Flight direction vector in ENU is (sin(theta), cos(theta)); rotating by +theta aligns it with (0, 1).
  const theta = degToRad(flightAngleDeg);
  const rotated = polygonEnu.map((p) => rotatePoint(p, theta));

  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of rotated) {
    if (p.east < minX) minX = p.east;
    if (p.east > maxX) maxX = p.east;
  }

  const width = maxX - minX;
  const lineCount = Math.max(1, Math.ceil(width / safeSpacing) + 1);
  const actualSpacing = lineCount > 1 ? width / (lineCount - 1) : 0;

  const lines: Point2D[][] = [];
  let forwardDir = true;

  for (let i = 0; i < lineCount; i++) {
    let x = lineCount === 1 ? (minX + maxX) / 2 : minX + i * actualSpacing;
    // Slight inward nudge on outer boundaries to ensure clean edge intersections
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

    // Pair intervals [y0, y1], [y2, y3], ...
    const segStart = yIntersections[0];
    const segEnd = yIntersections[yIntersections.length - 1];
    if (segEnd - segStart < 0.5) continue;

    const yA = forwardDir ? segStart : segEnd;
    const yB = forwardDir ? segEnd : segStart;

    const legPts: Point2D[] = [];
    const legLen = Math.abs(yB - yA);
    // Keep route lightweight while providing periodic intermediate trigger points on very long legs
    const maxIntermediate = 8;
    const desiredSteps = Math.max(1, Math.min(maxIntermediate, Math.round(legLen / Math.max(safePhotoStep * 4, 40))));
    for (let s = 0; s <= desiredSteps; s++) {
      const frac = s / desiredSteps;
      const y = yA + (yB - yA) * frac;
      legPts.push(rotatePoint({ east: x, north: y }, -theta));
    }

    lines.push(legPts);
    forwardDir = !forwardDir;
  }

  return lines;
}

export function planAreaMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: AreaMappingParams | undefined = mission.areaParams;
  if (!params || params.polygon.length < 3) {
    warnings.push('Area mapping mission requires a polygon with at least 3 vertices.');
    return { waypoints: [], segments: [], warnings };
  }

  const altitudeM =
    params.useGsd && params.targetGsdCm && params.targetGsdCm > 0
      ? computeAltitudeForGsd(params.targetGsdCm, drone.camera)
      : Math.max(5, params.altitudeM || mission.config.globalAltitudeM || 80);

  const frontOverlap = Math.min(95, Math.max(10, params.frontOverlapPct));
  const sideOverlap = Math.min(95, Math.max(10, params.sideOverlapPct));

  const footprint = computeCameraFootprintSize(altitudeM, drone.camera);
  const trackSpacingM = Math.max(2, footprint.widthM * (1 - sideOverlap / 100));
  const photoSpacingM = Math.max(2, footprint.heightM * (1 - frontOverlap / 100));

  const center = polygonCentroid(params.polygon);
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const baseEnu = params.polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const bufferedEnu =
    Math.abs(params.marginM) > 1e-3
      ? bufferPolygonEnu(baseEnu, params.marginM)
      : baseEnu;

  const isOblique = mission.type === 'mapping3d' || Boolean(params.obliqueMode);
  const obliquePitch = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(-15, params.obliqueGimbalPitchDeg ?? -45),
  );
  const baseSpeed = mission.config.globalSpeedMs || drone.flight.defaultSpeedMs;
  const obliqueSpeed = params.obliqueSpeedMs ?? Math.min(baseSpeed, drone.flight.defaultSpeedMs);

  interface PassDef {
    angleDeg: number;
    pitchDeg: number;
    speedMs: number;
    extraMarginM: number;
    label: string;
  }

  const passes: PassDef[] = [
    {
      angleDeg: normalizeHeadingDeg(params.flightAngleDeg),
      pitchDeg: isOblique ? -90 : params.gimbalPitchDeg,
      speedMs: baseSpeed,
      extraMarginM: 0,
      label: isOblique ? 'Nadir Pass' : '2D Ortho Pass',
    },
  ];

  if (isOblique) {
    // Expand oblique passes slightly outward so slanted rays cover polygon borders
    const obliqueShift = Math.min(60, altitudeM * Math.tan(degToRad(90 + obliquePitch)) * 0.45);
    passes.push(
      {
        angleDeg: normalizeHeadingDeg(params.flightAngleDeg),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 1 (Forward)',
      },
      {
        angleDeg: normalizeHeadingDeg(params.flightAngleDeg + 180),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 2 (Backward)',
      },
      {
        angleDeg: normalizeHeadingDeg(params.flightAngleDeg + 90),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 3 (Cross +90°)',
      },
      {
        angleDeg: normalizeHeadingDeg(params.flightAngleDeg + 270),
        pitchDeg: obliquePitch,
        speedMs: obliqueSpeed,
        extraMarginM: obliqueShift,
        label: 'Oblique Pass 4 (Cross -90°)',
      },
    );
  }

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];

  for (let pIdx = 0; pIdx < passes.length; pIdx++) {
    const pass = passes[pIdx];
    const passPoly =
      pass.extraMarginM > 0.1
        ? bufferPolygonEnu(bufferedEnu, pass.extraMarginM)
        : bufferedEnu;

    const legs = generatePolygonSweepEnu(
      passPoly,
      pass.angleDeg,
      trackSpacingM,
      photoSpacingM,
    );
    if (legs.length === 0) continue;

    const segStartIdx = waypoints.length;
    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const leg = legs[lIdx];
      for (let ptIdx = 0; ptIdx < leg.length; ptIdx++) {
        const pt = leg[ptIdx];
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        const idx = waypoints.length;

        const nextPt = leg[ptIdx + 1];
        const prevPt = leg[ptIdx - 1];
        let legHeading = pass.angleDeg;
        if (nextPt) {
          const nextGeo = enuToWgs84({ east: nextPt.east, north: nextPt.north, up: 0 }, origin);
          legHeading = bearingDeg(geo, nextGeo);
        } else if (prevPt) {
          const prevGeo = enuToWgs84({ east: prevPt.east, north: prevPt.north, up: 0 }, origin);
          legHeading = bearingDeg(prevGeo, geo);
        }

        const actions = [
          {
            id: `act_area_${pIdx}_${lIdx}_${ptIdx}`,
            type: 'takePhoto' as const,
          },
        ];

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
    }

    if (waypoints.length > segStartIdx) {
      segments.push({
        startIndex: segStartIdx,
        endIndex: waypoints.length - 1,
        label: pass.label,
        passIndex: pIdx,
      });
    }
  }

  // Elevation optimization calibration pass (oblique center shots for focal-length self-calibration)
  if (params.elevationOptimize && waypoints.length >= 2) {
    const calStartIdx = waypoints.length;
    const calPts = [bufferedEnu[0], bufferedEnu[Math.floor(bufferedEnu.length / 2)]];
    for (let i = 0; i < calPts.length; i++) {
      const geo = enuToWgs84({ east: calPts[i].east, north: calPts[i].north, up: 0 }, origin);
      const headingToCenter = bearingDeg(geo, center);
      const idx = waypoints.length;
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
        actions: [{ id: `act_cal_${i}`, type: 'takePhoto' }],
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

  return { waypoints, segments, warnings };
}
