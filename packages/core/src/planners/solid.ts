import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  bufferPolygonEnu,
  createEnuFrame,
  isValidWgs84Coord,
  normalizeHeadingDeg,
  polygonCentroid,
  polygonSignedAreaEnu,
  radToDeg,
  type Point2D,
} from '../geodesy.js';
import type {
  DroneProfile,
  GeoPoint2D,
  GeoPoint3D,
  Mission,
  SolidOrbitParams,
  WaylineSegment,
  Waypoint,
} from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS,
  filterValidGeoPoints,
  sanitizePositiveSpeed,
} from './limits.js';
import type { PlannerOutput } from './waypoint.js';

export function planSolidOrbitMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: SolidOrbitParams | undefined = mission.solidParams;
  if (!params) {
    warnings.push('Solid orbit mission requires solidParams.');
    return { waypoints: [], segments: [], warnings };
  }

  const shape =
    mission.type === 'mappingCylinder'
      ? 'cylinder'
      : mission.type === 'mappingPrism'
        ? 'prism'
        : params.shape;

  const validFootprint = filterValidGeoPoints(params.footprint, 'solid prism footprint', warnings);
  const hasValidCenter = params.center && isValidWgs84Coord(params.center.lng, params.center.lat);
  if (!hasValidCenter && validFootprint.length < 3) {
    warnings.push('Solid orbit mission requires a valid center coordinate or 3+ vertex footprint.');
    return { waypoints: [], segments: [], warnings };
  }

  const standoffM = Math.max(3, Number.isFinite(params.standoffDistanceM) ? params.standoffDistanceM : 15);
  const bottomH = Number.isFinite(params.bottomHeightM) ? params.bottomHeightM : 15;
  const topH = Math.max(bottomH + 2, Number.isFinite(params.topHeightM) ? params.topHeightM : bottomH + 30);
  const heightSpan = topH - bottomH;

  const frontOverlap = Math.min(95, Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 75));
  const sideOverlap = Math.min(95, Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70));

  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(2, footprint.widthM * (1 - frontOverlap / 100));
  const layerStepM = Math.max(
    2,
    params.layerIntervalM && Number.isFinite(params.layerIntervalM) && params.layerIntervalM > 0
      ? params.layerIntervalM
      : footprint.heightM * (1 - sideOverlap / 100),
  );

  const numLayers = Math.max(2, Math.min(500, Math.ceil(heightSpan / layerStepM) + 1));
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    Math.min(6, drone.flight.maxHorizontalSpeedMs),
    warnings,
    'solid orbit speed',
  );
  const rawPitch = Number.isFinite(params.gimbalPitchDeg) ? params.gimbalPitchDeg : -15;
  const gimbalPitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, rawPitch),
  );

  const center =
    shape === 'prism' && validFootprint.length >= 3
      ? polygonCentroid(validFootprint)
      : (hasValidCenter ? params.center : polygonCentroid(validFootprint));
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const frame = createEnuFrame(origin);

  interface RingStation {
    pt: Point2D;
    headingDeg: number;
  }

  const ringStations: RingStation[] = [];
  let roofPolygonEnu: Point2D[] = [];

  if (shape === 'cylinder' || validFootprint.length < 3) {
    const baseRadius = Math.max(2, Number.isFinite(params.radiusM) ? params.radiusM : 20);
    const orbitRadius = baseRadius + standoffM;
    const circumference = 2 * Math.PI * orbitRadius;
    const minSides = Math.max(8, Number.isFinite(params.sides) ? (params.sides ?? 12) : 12);
    const stationCount = Math.max(minSides, Math.min(1000, Math.ceil(circumference / horizStepM)));

    for (let i = 0; i < stationCount; i++) {
      const angle = (params.clockwise ? 1 : -1) * ((2 * Math.PI * i) / stationCount);
      const east = orbitRadius * Math.sin(angle);
      const north = orbitRadius * Math.cos(angle);
      const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-east, -north)));
      ringStations.push({ pt: { east, north }, headingDeg });
    }

    const capSides = 16;
    for (let i = 0; i < capSides; i++) {
      const a = (2 * Math.PI * i) / capSides;
      roofPolygonEnu.push({
        east: baseRadius * Math.sin(a),
        north: baseRadius * Math.cos(a),
      });
    }
  } else {
    const baseEnu = validFootprint.map((p) => frame.toEnuXY(p.lng, p.lat));
    roofPolygonEnu = baseEnu;
    const buffered = bufferPolygonEnu(baseEnu, standoffM);
    // Normalize buffered ring to canonical CCW before applying params.clockwise (C-11)
    const ccwBuffered =
      polygonSignedAreaEnu(buffered) >= 0 ? buffered : [...buffered].reverse();
    const ordered = params.clockwise ? [...ccwBuffered].reverse() : ccwBuffered;

    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const b = ordered[(i + 1) % ordered.length];
      const edgeLen = Math.hypot(b.east - a.east, b.north - a.north);
      const steps = Math.max(1, Math.min(500, Math.ceil(edgeLen / horizStepM)));
      for (let s = 0; s < steps; s++) {
        const frac = s / steps;
        const pt: Point2D = {
          east: a.east + (b.east - a.east) * frac,
          north: a.north + (b.north - a.north) * frac,
        };
        const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-pt.east, -pt.north)));
        ringStations.push({ pt, headingDeg });
      }
    }
  }

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  let truncated = false;

  const stationGeos = ringStations.map((st) =>
    frame.toWgs84XY(st.pt.east, st.pt.north),
  );
  const stationHeadings = ringStations.map((st) =>
    Number(st.headingDeg.toFixed(2)),
  );
  const ringLabelPrefix = shape === 'cylinder' ? 'Cylinder Ring ' : 'Prism Ring ';

  for (let lIdx = 0; lIdx < numLayers && !truncated; lIdx++) {
    const altM = bottomH + (lIdx / (numLayers - 1)) * heightSpan;
    const roundedAlt = Number(altM.toFixed(2));
    const ringLabel = `${ringLabelPrefix}${lIdx + 1}`;
    const segStart = waypoints.length;

    for (let sIdx = 0; sIdx < ringStations.length; sIdx++) {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        break;
      }
      const geo = stationGeos[sIdx];
      const idx = waypoints.length;

      waypoints.push({
        id: `solid_l${lIdx}_s${sIdx}`,
        index: idx,
        lng: geo.lng,
        lat: geo.lat,
        alt: roundedAlt,
        speedMs,
        useGlobalSpeed: false,
        headingDeg: stationHeadings[sIdx],
        headingMode: 'smoothTransition',
        gimbalPitchDeg,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        poiPoint: { lng: center.lng, lat: center.lat, alt: roundedAlt },
        actions: [{ id: `act_solid_${idx}`, type: 'takePhoto' }],
        passIndex: lIdx,
        label: ringLabel,
      });
    }

    if (waypoints.length > segStart) {
      segments.push({
        startIndex: segStart,
        endIndex: waypoints.length - 1,
        label: `Orbit Layer ${lIdx + 1} (${altM.toFixed(0)}m)`,
        passIndex: lIdx,
      });
    }
  }

  if (params.includeTopCap && roofPolygonEnu.length >= 3 && !truncated) {
    const capOffset = Math.max(5, Number.isFinite(params.topCapAltitudeOffsetM) ? params.topCapAltitudeOffsetM : 15);
    const capAlt = topH + capOffset;
    const capFootprint = computeCameraFootprintSize(capOffset, drone.camera);
    const capSpacing = Math.max(2, capFootprint.widthM * (1 - sideOverlap / 100));
    const capPhotoStep = Math.max(2, capFootprint.heightM * (1 - frontOverlap / 100));

    const remaining = MAX_PLANNED_WAYPOINTS - waypoints.length;
    const { legs, truncated: capTrunc } = generatePolygonSweepEnu(
      roofPolygonEnu,
      0,
      capSpacing,
      capPhotoStep,
      remaining,
      false,
    );
    if (capTrunc) truncated = true;
    const capStart = waypoints.length;
    const roundedCapAlt = Number(capAlt.toFixed(2));
    const scratchCap0: GeoPoint2D = { lng: 0, lat: 0 };
    const scratchCap1: GeoPoint2D = { lng: 0, lat: 0 };

    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const leg = legs[lIdx];
      if (leg.length === 2) {
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
          truncated = true;
          break;
        }
        frame.toWgs84XYInto(leg[0].east, leg[0].north, scratchCap0);
        frame.toWgs84XYInto(leg[1].east, leg[1].north, scratchCap1);
        const capHeading = Number(
          normalizeHeadingDeg(bearingDeg(scratchCap0, scratchCap1)).toFixed(2),
        );
        const idx0 = waypoints.length;
        waypoints.push({
          id: `solid_cap_${lIdx}_0`,
          index: idx0,
          lng: scratchCap0.lng,
          lat: scratchCap0.lat,
          alt: roundedCapAlt,
          speedMs,
          useGlobalSpeed: false,
          headingDeg: capHeading,
          headingMode: 'followWayline',
          gimbalPitchDeg: -90,
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          useStraightLine: true,
          actions: [{ id: `act_cap_${idx0}`, type: 'takePhoto' }],
          passIndex: numLayers,
          label: 'Roof Top-Cap Nadir',
        });
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
          truncated = true;
        } else {
          const idx1 = waypoints.length;
          waypoints.push({
            id: `solid_cap_${lIdx}_1`,
            index: idx1,
            lng: scratchCap1.lng,
            lat: scratchCap1.lat,
            alt: roundedCapAlt,
            speedMs,
            useGlobalSpeed: false,
            headingDeg: capHeading,
            headingMode: 'followWayline',
            gimbalPitchDeg: -90,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            useStraightLine: true,
            actions: [{ id: `act_cap_${idx1}`, type: 'takePhoto' }],
            passIndex: numLayers,
            label: 'Roof Top-Cap Nadir',
          });
        }
      } else {
        const legGeos = leg.map((pt) => frame.toWgs84XY(pt.east, pt.north));
        for (let ptIdx = 0; ptIdx < legGeos.length; ptIdx++) {
          if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
            truncated = true;
            break;
          }
          const geo = legGeos[ptIdx];
          const nextGeo = legGeos[ptIdx + 1];
          const prevGeo = legGeos[ptIdx - 1];
          let headingDeg = 0;
          if (nextGeo) {
            headingDeg = bearingDeg(geo, nextGeo);
          } else if (prevGeo) {
            headingDeg = bearingDeg(prevGeo, geo);
          }

          const idx = waypoints.length;
          waypoints.push({
            id: `solid_cap_${lIdx}_${ptIdx}`,
            index: idx,
            lng: geo.lng,
            lat: geo.lat,
            alt: roundedCapAlt,
            speedMs,
            useGlobalSpeed: false,
            headingDeg: Number(normalizeHeadingDeg(headingDeg).toFixed(2)),
            headingMode: 'followWayline',
            gimbalPitchDeg: -90,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            useStraightLine: true,
            actions: [{ id: `act_cap_${idx}`, type: 'takePhoto' }],
            passIndex: numLayers,
            label: 'Roof Top-Cap Nadir',
          });
        }
      }
    }

    if (waypoints.length > capStart) {
      segments.push({
        startIndex: capStart,
        endIndex: waypoints.length - 1,
        label: 'Roof Top-Cap Nadir',
        passIndex: numLayers,
      });
    }
  }

  if (truncated) {
    warnings.push(
      `Solid orbit mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
    );
  }

  return { waypoints, segments, warnings };
}
