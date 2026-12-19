import { computeCameraFootprintSize } from '../fov.js';
import {
  bufferPolygonEnu, createEnuFrame, isValidWgs84Coord, normalizeHeadingDeg,
  polygonCentroid, polygonSignedAreaEnu, radToDeg, type Point2D,
} from '../geodesy.js';
import type { DroneProfile, Mission, WaylineSegment, Waypoint } from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS, clamp, clampOverlap, clampPitch, computeOverlapSpacing,
  emitEnuLegWaypoints, filterValidGeoPoints, finiteOr, posFinite,
  pushCappedWaypoint, pushSegmentIfNonEmpty, round2, sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

export function planSolidOrbitMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.solidParams;
  if (!params) {
    warnings.push('Solid orbit mission requires solidParams.');
    return { waypoints: [], segments: [], warnings };
  }

  const shape = mission.type === 'mappingCylinder' ? 'cylinder' : mission.type === 'mappingPrism' ? 'prism' : params.shape;
  const validFootprint = filterValidGeoPoints(params.footprint, 'solid prism footprint', warnings);
  const hasCenter = params.center && isValidWgs84Coord(params.center.lng, params.center.lat);
  if (!hasCenter && validFootprint.length < 3) {
    warnings.push('Solid orbit mission requires a valid center coordinate or 3+ vertex footprint.');
    return { waypoints: [], segments: [], warnings };
  }

  const standoffM = Math.max(3, finiteOr(params.standoffDistanceM, 15));
  const bottomH = finiteOr(params.bottomHeightM, 15);
  const topH = Math.max(bottomH + 2, finiteOr(params.topHeightM, bottomH + 30));
  const heightSpan = topH - bottomH;
  const frontOv = clampOverlap(params.frontOverlapPct, 75), sideOv = clampOverlap(params.sideOverlapPct, 70);
  const fp = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(2, fp.widthM * (1 - frontOv / 100));
  const layerStepM = Math.max(2, posFinite(params.layerIntervalM, fp.heightM * (1 - sideOv / 100)));
  const numLayers = clamp(Math.ceil(heightSpan / layerStepM) + 1, 2, 500);
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs, drone.flight.defaultSpeedMs, Math.min(6, drone.flight.maxHorizontalSpeedMs), warnings, 'solid orbit speed',
  );
  const gimbalPitchDeg = clampPitch(params.gimbalPitchDeg, -15, drone);

  const center = shape === 'prism' && validFootprint.length >= 3
    ? polygonCentroid(validFootprint)
    : hasCenter ? params.center : polygonCentroid(validFootprint);
  const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });

  const ringPts: Point2D[] = [];
  let roofPolygonEnu: Point2D[] = [];

  if (shape === 'cylinder' || validFootprint.length < 3) {
    const baseR = Math.max(2, finiteOr(params.radiusM, 20)), orbitR = baseR + standoffM;
    const minSides = clamp(finiteOr(params.sides, 12), 8, 1000);
    const count = clamp(Math.ceil((2 * Math.PI * orbitR) / horizStepM), minSides, 1000);
    for (let i = 0; i < count; i++) {
      const a = (params.clockwise ? 1 : -1) * ((2 * Math.PI * i) / count);
      ringPts.push({ east: orbitR * Math.sin(a), north: orbitR * Math.cos(a) });
    }
    for (let i = 0; i < 16; i++) {
      const a = (2 * Math.PI * i) / 16;
      roofPolygonEnu.push({ east: baseR * Math.sin(a), north: baseR * Math.cos(a) });
    }
  } else {
    roofPolygonEnu = validFootprint.map((p) => frame.toEnuXY(p.lng, p.lat));
    const buffered = bufferPolygonEnu(roofPolygonEnu, standoffM);
    const ccw = polygonSignedAreaEnu(buffered) >= 0 ? buffered : [...buffered].reverse();
    const ordered = params.clockwise ? [...ccw].reverse() : ccw;
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i], b = ordered[(i + 1) % ordered.length];
      const steps = clamp(Math.ceil(Math.hypot(b.east - a.east, b.north - a.north) / horizStepM), 1, 500);
      for (let s = 0; s < steps; s++) {
        const f = s / steps;
        ringPts.push({ east: a.east + (b.east - a.east) * f, north: a.north + (b.north - a.north) * f });
      }
    }
  }

  const stationGeos = ringPts.map((pt) => frame.toWgs84XY(pt.east, pt.north));
  const stationHeadings = ringPts.map((pt) => round2(normalizeHeadingDeg(radToDeg(Math.atan2(-pt.east, -pt.north)))));
  const ringPrefix = shape === 'cylinder' ? 'Cylinder Ring ' : 'Prism Ring ';
  const waypoints: Waypoint[] = [], segments: WaylineSegment[] = [];
  let truncated = false;

  for (let lIdx = 0; lIdx < numLayers && !truncated; lIdx++) {
    const altM = bottomH + (lIdx / (numLayers - 1)) * heightSpan, roundedAlt = round2(altM);
    const segStart = waypoints.length;
    const layerLabel = `${ringPrefix}${lIdx + 1}`;
    for (let sIdx = 0; sIdx < stationGeos.length; sIdx++) {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) { truncated = true; break; }
      const idx = waypoints.length, sg = stationGeos[sIdx];
      waypoints.push({
        id: `solid_l${lIdx}_s${sIdx}`, index: idx, lng: sg.lng, lat: sg.lat, alt: roundedAlt,
        speedMs, useGlobalSpeed: false, headingDeg: stationHeadings[sIdx], headingMode: 'smoothTransition',
        gimbalPitchDeg, turnMode: 'toPointAndStopWithDiscontinuityCurvature', useStraightLine: true,
        poiPoint: { lng: center.lng, lat: center.lat, alt: roundedAlt },
        actions: [{ id: `act_solid_${idx}`, type: 'takePhoto' }], passIndex: lIdx, label: layerLabel,
      });
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, `Orbit Layer ${lIdx + 1} (${altM.toFixed(0)}m)`, lIdx);
  }

  if (params.includeTopCap && roofPolygonEnu.length >= 3 && !truncated) {
    const capOffset = Math.max(5, finiteOr(params.topCapAltitudeOffsetM, 15));
    const { trackSpacingM, photoSpacingM } = computeOverlapSpacing(capOffset, frontOv, sideOv, drone.camera, 75, 70, 2, 2);
    const { legs, truncated: capTrunc } = generatePolygonSweepEnu(
      roofPolygonEnu, 0, trackSpacingM, photoSpacingM, MAX_PLANNED_WAYPOINTS - waypoints.length, false,
    );
    if (capTrunc) truncated = true;
    const capStart = waypoints.length, roundedCapAlt = round2(topH + capOffset);
    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      if (emitEnuLegWaypoints({
        frame, leg: legs[lIdx], waypoints, alt: roundedCapAlt, speedMs, useGlobalSpeed: false,
        gimbalPitchDeg: -90, turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        passIndex: numLayers, label: 'Roof Top-Cap Nadir',
        makeId: (ptIdx) => `solid_cap_${lIdx}_${ptIdx}`,
        makeActions: (_ptIdx, wpIdx) => [{ id: `act_cap_${wpIdx}`, type: 'takePhoto' }],
      })) { truncated = true; break; }
    }
    pushSegmentIfNonEmpty(segments, capStart, waypoints.length, 'Roof Top-Cap Nadir', numLayers);
  }

  if (truncated) warnings.push(`Solid orbit mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`);
  return { waypoints, segments, warnings };
}
