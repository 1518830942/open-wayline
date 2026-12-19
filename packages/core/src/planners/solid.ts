import { computeCameraFootprintSize } from '../fov.js';
import {
  bufferPolygonEnu, createEnuFrame, isValidWgs84Coord, normalizeHeadingDeg,
  polygonCentroid, polygonSignedAreaEnu, radToDeg, type Point2D,
} from '../geodesy.js';
import type { DroneProfile, Mission, WaylineSegment, Waypoint } from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS, MAX_PLANNER_ALTITUDE_M, clamp, clampOverlap, clampPitch, computeOverlapSpacing,
  emitEnuLegWaypoints, filterValidGeoPoints, finiteOr, posFinite, pushSegmentIfNonEmpty,
  round2, sanitizeHeightBand, sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

function convexHullEnu(points: readonly Point2D[]): Point2D[] {
  const pts = points
    .filter((p) => Number.isFinite(p.east) && Number.isFinite(p.north))
    .slice()
    .sort((a, b) => a.east - b.east || a.north - b.north);
  if (pts.length <= 2) return pts;
  const cross = (o: Point2D, a: Point2D, b: Point2D): number =>
    (a.east - o.east) * (b.north - o.north) - (a.north - o.north) * (b.east - o.east);
  const lower: Point2D[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

interface SegBox {
  a: Point2D; b: Point2D;
  minE: number; maxE: number; minN: number; maxN: number;
}

function toSegBoxes(ring: readonly Point2D[]): SegBox[] {
  const n = ring.length;
  const boxes = new Array<SegBox>(n);
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    boxes[i] = {
      a, b,
      minE: a.east < b.east ? a.east : b.east, maxE: a.east > b.east ? a.east : b.east,
      minN: a.north < b.north ? a.north : b.north, maxN: a.north > b.north ? a.north : b.north,
    };
  }
  return boxes;
}

function ptToSegDistSqEnu(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.east - a.east, dy = b.north - a.north, l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : clamp(((p.east - a.east) * dx + (p.north - a.north) * dy) / l2, 0, 1);
  const ex = p.east - (a.east + dx * t), ey = p.north - (a.north + dy * t);
  return ex * ex + ey * ey;
}

function segToSegDistSqEnu(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): number {
  const d1 = (b2.east - b1.east) * (a1.north - b1.north) - (b2.north - b1.north) * (a1.east - b1.east);
  const d2 = (b2.east - b1.east) * (a2.north - b1.north) - (b2.north - b1.north) * (a2.east - b1.east);
  const d3 = (a2.east - a1.east) * (b1.north - a1.north) - (a2.north - a1.north) * (b1.east - a1.east);
  const d4 = (a2.east - a1.east) * (b2.north - a1.north) - (a2.north - a1.north) * (b2.east - a1.east);
  if (d1 * d2 < 0 && d3 * d4 < 0) return 0;
  return Math.min(
    ptToSegDistSqEnu(a1, b1, b2),
    ptToSegDistSqEnu(a2, b1, b2),
    ptToSegDistSqEnu(b1, a1, a2),
    ptToSegDistSqEnu(b2, a1, a2),
  );
}

function ringHasMinClearanceEnu(buffered: readonly Point2D[], roof: readonly Point2D[], minClearM: number): boolean {
  const rBoxes = toSegBoxes(roof).sort((x, y) => x.minE - y.minE);
  const qBoxes = toSegBoxes(buffered).sort((x, y) => x.minE - y.minE);
  const minClearSq = minClearM * minClearM;
  const active: SegBox[] = [];
  let rCursor = 0;
  for (let i = 0; i < qBoxes.length; i++) {
    const q = qBoxes[i];
    const loE = q.minE - minClearM, hiE = q.maxE + minClearM;
    const loN = q.minN - minClearM, hiN = q.maxN + minClearM;
    let write = 0;
    for (let k = 0; k < active.length; k++) {
      if (active[k].maxE >= loE) active[write++] = active[k];
    }
    active.length = write;
    while (rCursor < rBoxes.length && rBoxes[rCursor].minE <= hiE) {
      if (rBoxes[rCursor].maxE >= loE) active.push(rBoxes[rCursor]);
      rCursor++;
    }
    for (let k = 0; k < active.length; k++) {
      const r = active[k];
      if (r.minE > hiE || r.maxN < loN || r.minN > hiN) continue;
      if (segToSegDistSqEnu(q.a, q.b, r.a, r.b) < minClearSq) return false;
    }
  }
  return true;
}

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

  const standoffM = clamp(posFinite(params.standoffDistanceM, 15), 3, MAX_PLANNER_ALTITUDE_M);
  const { bottomH, topH } = sanitizeHeightBand(params.bottomHeightM, params.topHeightM, 15, 30, 'Solid', warnings);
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

  if (shape === 'prism' && validFootprint.length >= 3) {
    const probeFrame = createEnuFrame({ lng: validFootprint[0].lng, lat: validFootprint[0].lat, alt: 0 });
    if (Math.abs(polygonSignedAreaEnu(validFootprint.map((p) => probeFrame.toEnuXY(p.lng, p.lat)))) < 1e-3) {
      warnings.push('Solid prism footprint is degenerate (zero area).');
      return { waypoints: [], segments: [], warnings };
    }
  }

  const center = shape === 'prism' && validFootprint.length >= 3
    ? polygonCentroid(validFootprint)
    : hasCenter ? params.center : polygonCentroid(validFootprint);
  const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });

  const ringPts: Point2D[] = [];
  let roofPolygonEnu: Point2D[] = [];

  if (shape === 'cylinder' || validFootprint.length < 3) {
    const baseR = clamp(posFinite(params.radiusM, 20), 2, MAX_PLANNER_ALTITUDE_M), orbitR = baseR + standoffM;
    const minSides = clamp(Math.round(finiteOr(params.sides, 12)), 8, 1000);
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
    const origArea = Math.abs(polygonSignedAreaEnu(roofPolygonEnu));
    let buffered = bufferPolygonEnu(roofPolygonEnu, standoffM);
    let fellBack =
      Math.abs(polygonSignedAreaEnu(buffered)) <= origArea + 1e-3 ||
      !ringHasMinClearanceEnu(buffered, roofPolygonEnu, standoffM * 0.99);
    if (fellBack) {
      const hull = convexHullEnu(roofPolygonEnu);
      if (hull.length >= 3) buffered = bufferPolygonEnu(hull, standoffM);
      warnings.push(
        `Concave solid footprint could not be directly offset by ${standoffM}m without self-intersection; conservatively buffered its convex hull to preserve standoff clearance.`,
      );
    }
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
    const capOffset = clamp(posFinite(params.topCapAltitudeOffsetM, 15), 5, 1000);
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
