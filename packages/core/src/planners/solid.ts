import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  bufferPolygonEnu,
  enuToWgs84,
  normalizeHeadingDeg,
  polygonCentroid,
  radToDeg,
  wgs84ToEnu,
  type Point2D,
} from '../geodesy.js';
import type {
  DroneProfile,
  GeoPoint3D,
  Mission,
  SolidOrbitParams,
  WaylineSegment,
  Waypoint,
} from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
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

  const standoffM = Math.max(3, params.standoffDistanceM);
  const bottomH = params.bottomHeightM;
  const topH = Math.max(bottomH + 2, params.topHeightM);
  const heightSpan = topH - bottomH;

  const frontOverlap = Math.min(95, Math.max(10, params.frontOverlapPct));
  const sideOverlap = Math.min(95, Math.max(10, params.sideOverlapPct));

  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(2, footprint.widthM * (1 - frontOverlap / 100));
  const layerStepM = Math.max(
    2,
    params.layerIntervalM && params.layerIntervalM > 0
      ? params.layerIntervalM
      : footprint.heightM * (1 - sideOverlap / 100),
  );

  const numLayers = Math.max(2, Math.ceil(heightSpan / layerStepM) + 1);
  const speedMs = Math.min(
    mission.config.globalSpeedMs || drone.flight.defaultSpeedMs,
    6,
  );
  const gimbalPitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, params.gimbalPitchDeg),
  );

  const center =
    shape === 'prism' && params.footprint && params.footprint.length >= 3
      ? polygonCentroid(params.footprint)
      : params.center;
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };

  interface RingStation {
    pt: Point2D;
    headingDeg: number;
  }

  const ringStations: RingStation[] = [];
  let roofPolygonEnu: Point2D[] = [];

  if (shape === 'cylinder' || !params.footprint || params.footprint.length < 3) {
    const baseRadius = Math.max(2, params.radiusM);
    const orbitRadius = baseRadius + standoffM;
    const circumference = 2 * Math.PI * orbitRadius;
    const minSides = Math.max(8, params.sides ?? 12);
    const stationCount = Math.max(minSides, Math.ceil(circumference / horizStepM));

    for (let i = 0; i < stationCount; i++) {
      // Clockwise starts North (angle 0) going East (+angle); CCW goes West (-angle)
      const angle = (params.clockwise ? 1 : -1) * (2 * Math.PI * i) / stationCount;
      const east = orbitRadius * Math.sin(angle);
      const north = orbitRadius * Math.cos(angle);
      // Camera points inward toward center (0, 0)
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
    const baseEnu = params.footprint.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
    roofPolygonEnu = baseEnu;
    const buffered = bufferPolygonEnu(baseEnu, standoffM);
    const ordered = params.clockwise ? [...buffered].reverse() : buffered;

    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const b = ordered[(i + 1) % ordered.length];
      const edgeLen = Math.hypot(b.east - a.east, b.north - a.north);
      const steps = Math.max(1, Math.ceil(edgeLen / horizStepM));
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

  for (let lIdx = 0; lIdx < numLayers; lIdx++) {
    const altM = bottomH + (lIdx / (numLayers - 1)) * heightSpan;
    const segStart = waypoints.length;

    for (let sIdx = 0; sIdx < ringStations.length; sIdx++) {
      const st = ringStations[sIdx];
      const geo = enuToWgs84({ east: st.pt.east, north: st.pt.north, up: 0 }, origin);
      const idx = waypoints.length;

      waypoints.push({
        id: `solid_l${lIdx}_s${sIdx}`,
        index: idx,
        lng: geo.lng,
        lat: geo.lat,
        alt: Number(altM.toFixed(2)),
        speedMs,
        useGlobalSpeed: false,
        headingDeg: Number(st.headingDeg.toFixed(2)),
        headingMode: 'smoothTransition',
        gimbalPitchDeg,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        poiPoint: { lng: center.lng, lat: center.lat, alt: Number(altM.toFixed(2)) },
        actions: [{ id: `act_solid_${idx}`, type: 'takePhoto' }],
        passIndex: lIdx,
        label: `${shape === 'cylinder' ? 'Cylinder' : 'Prism'} Ring ${lIdx + 1}`,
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

  // Optional top-cap nadir roof mapping sweep
  if (params.includeTopCap && roofPolygonEnu.length >= 3) {
    const capOffset = Math.max(5, params.topCapAltitudeOffsetM || 15);
    const capAlt = topH + capOffset;
    const capFootprint = computeCameraFootprintSize(capOffset, drone.camera);
    const capSpacing = Math.max(2, capFootprint.widthM * (1 - sideOverlap / 100));
    const capPhotoStep = Math.max(2, capFootprint.heightM * (1 - frontOverlap / 100));

    const legs = generatePolygonSweepEnu(roofPolygonEnu, 0, capSpacing, capPhotoStep);
    const capStart = waypoints.length;

    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const leg = legs[lIdx];
      for (let ptIdx = 0; ptIdx < leg.length; ptIdx++) {
        const pt = leg[ptIdx];
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        const nextPt = leg[ptIdx + 1];
        const prevPt = leg[ptIdx - 1];
        let headingDeg = 0;
        if (nextPt) {
          headingDeg = bearingDeg(
            geo,
            enuToWgs84({ east: nextPt.east, north: nextPt.north, up: 0 }, origin),
          );
        } else if (prevPt) {
          headingDeg = bearingDeg(
            enuToWgs84({ east: prevPt.east, north: prevPt.north, up: 0 }, origin),
            geo,
          );
        }

        const idx = waypoints.length;
        waypoints.push({
          id: `solid_cap_${lIdx}_${ptIdx}`,
          index: idx,
          lng: geo.lng,
          lat: geo.lat,
          alt: Number(capAlt.toFixed(2)),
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

    if (waypoints.length > capStart) {
      segments.push({
        startIndex: capStart,
        endIndex: waypoints.length - 1,
        label: 'Roof Top-Cap Nadir',
        passIndex: numLayers,
      });
    }
  }

  return { waypoints, segments, warnings };
}
