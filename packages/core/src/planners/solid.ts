import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  enuToWgs84,
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeHeadingDeg,
  polygonCentroid,
  polygonSignedAreaEnu,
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

  const standoffM = Math.max(
    3,
    Number.isFinite(params.standoffDistanceM) ? params.standoffDistanceM : 15,
  );
  const bottomH = Number.isFinite(params.bottomHeightM) ? params.bottomHeightM : 15;
  const topH = Math.max(
    bottomH + 2,
    Number.isFinite(params.topHeightM) ? params.topHeightM : bottomH + 30,
  );
  const heightSpan = topH - bottomH;

  const frontOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 75),
  );
  const sideOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70),
  );

  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(2, footprint.widthM * (1 - frontOverlap / 100));
  const layerStepM = Math.max(
    2,
    params.layerIntervalM &&
      Number.isFinite(params.layerIntervalM) &&
      params.layerIntervalM > 0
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

  // Anchor ENU origin at params.center when valid; if prism footprint was originally at another
  // centroid (user moved center lat/lng), translate the footprint to follow params.center!
  const fpCentroid =
    validFootprint.length >= 3 ? polygonCentroid(validFootprint) : undefined;
  const center = hasValidCenter ? params.center : fpCentroid!;
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };

  interface RingStation {
    pt: Point2D;
    targetPt: Point2D;
    headingDeg: number;
  }

  const ringStations: RingStation[] = [];
  let roofPolygonEnu: Point2D[] = [];

  if (shape === 'cylinder' || validFootprint.length < 3) {
    const baseRadius = Math.max(2, Number.isFinite(params.radiusM) ? params.radiusM : 20);
    const orbitRadius = baseRadius + standoffM;
    const circumference = 2 * Math.PI * orbitRadius;
    const minSides = Math.max(8, Number.isFinite(params.sides) ? (params.sides ?? 12) : 12);
    const stationCount = Math.max(
      minSides,
      Math.min(1000, Math.ceil(circumference / horizStepM)),
    );
    const sign = params.clockwise ? 1 : -1;

    for (let i = 0; i < stationCount; i++) {
      const angle = sign * ((2 * Math.PI * i) / stationCount);
      const sinA = Math.sin(angle);
      const cosA = Math.cos(angle);
      const east = orbitRadius * sinA;
      const north = orbitRadius * cosA;
      const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-east, -north)));
      ringStations.push({
        pt: { east, north },
        targetPt: { east: baseRadius * sinA, north: baseRadius * cosA },
        headingDeg,
      });
    }

    // Add a 360°-closing station (~0.8m before station 0, >= 0.6m from both neighbors)
    // so every ring achieves complete 360° overlap without leaving the final sector open.
    const sectorChord = 2 * orbitRadius * Math.sin(Math.PI / stationCount);
    if (sectorChord >= 2.2) {
      const closeAngle = sign * (2 * Math.PI - Math.max(0.8, Math.min(1.5, sectorChord * 0.25)) / orbitRadius);
      const sinC = Math.sin(closeAngle);
      const cosC = Math.cos(closeAngle);
      const east = orbitRadius * sinC;
      const north = orbitRadius * cosC;
      ringStations.push({
        pt: { east, north },
        targetPt: { east: baseRadius * sinC, north: baseRadius * cosC },
        headingDeg: normalizeHeadingDeg(radToDeg(Math.atan2(-east, -north))),
      });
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
    const fpOrigin: GeoPoint3D = { lng: fpCentroid!.lng, lat: fpCentroid!.lat, alt: 0 };
    // Express footprint relative to its own centroid, then place around `origin` (params.center)
    // so moving `params.center` translates the prism cleanly without distorting geometry.
    const shouldTranslate =
      hasValidCenter && haversineDistanceM(fpCentroid!, params.center) > 0.05;
    const baseEnu = validFootprint.map((p) =>
      wgs84ToEnu({ ...p, alt: 0 }, shouldTranslate ? fpOrigin : origin),
    );
    roofPolygonEnu = baseEnu;

    // Canonical CCW footprint has outward edge normal = (+dy/len, -dx/len);
    // CW footprint has outward edge normal = (-dy/len, +dx/len).
    const ccwBase =
      polygonSignedAreaEnu(baseEnu) >= 0 ? baseEnu : [...baseEnu].reverse();
    const ordered = params.clockwise ? [...ccwBase].reverse() : ccwBase;
    const normalSign = params.clockwise ? -1 : 1;

    const edgeInfos: Array<{
      a: Point2D;
      b: Point2D;
      len: number;
      nx: number;
      ny: number;
    }> = [];
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const b = ordered[(i + 1) % ordered.length];
      const dx = b.east - a.east;
      const dy = b.north - a.north;
      const len = Math.hypot(dx, dy);
      if (len < 0.5) continue;
      edgeInfos.push({
        a,
        b,
        len,
        nx: (normalSign * dy) / len,
        ny: (-normalSign * dx) / len,
      });
    }

    for (let i = 0; i < edgeInfos.length; i++) {
      const prevEdge = edgeInfos[(i - 1 + edgeInfos.length) % edgeInfos.length];
      const edge = edgeInfos[i];

      // Rounded exterior corner station aimed directly at the corner vertex `edge.a`
      const bx = prevEdge.nx + edge.nx;
      const by = prevEdge.ny + edge.ny;
      const bLen = Math.hypot(bx, by);
      const dotN = prevEdge.nx * edge.nx + prevEdge.ny * edge.ny;
      if (bLen > 0.2 && dotN < 0.96) {
        const ux = bx / bLen;
        const uy = by / bLen;
        ringStations.push({
          pt: {
            east: edge.a.east + ux * standoffM,
            north: edge.a.north + uy * standoffM,
          },
          targetPt: { east: edge.a.east, north: edge.a.north },
          headingDeg: normalizeHeadingDeg(radToDeg(Math.atan2(-ux, -uy))),
        });
      }

      // Wall stations aimed perpendicular to each wall face!
      const wallHeadingDeg = normalizeHeadingDeg(
        radToDeg(Math.atan2(-edge.nx, -edge.ny)),
      );
      const cols = Math.max(1, Math.min(500, Math.ceil(edge.len / horizStepM)));
      for (let c = 0; c < cols; c++) {
        const frac = (c + 0.5) / cols;
        const surfEast = edge.a.east + (edge.b.east - edge.a.east) * frac;
        const surfNorth = edge.a.north + (edge.b.north - edge.a.north) * frac;
        ringStations.push({
          pt: {
            east: surfEast + edge.nx * standoffM,
            north: surfNorth + edge.ny * standoffM,
          },
          targetPt: { east: surfEast, north: surfNorth },
          headingDeg: wallHeadingDeg,
        });
      }
    }
  }

  const lensFormat =
    drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? 'visable';
  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  let truncated = false;

  for (let lIdx = 0; lIdx < numLayers && !truncated; lIdx++) {
    const altM = bottomH + (lIdx / (numLayers - 1)) * heightSpan;
    const segStart = waypoints.length;

    for (let sIdx = 0; sIdx < ringStations.length; sIdx++) {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        break;
      }
      const st = ringStations[sIdx];
      const geo = enuToWgs84({ east: st.pt.east, north: st.pt.north, up: 0 }, origin);
      const poiGeo = enuToWgs84(
        { east: st.targetPt.east, north: st.targetPt.north, up: 0 },
        origin,
      );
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
        poiPoint: {
          lng: poiGeo.lng,
          lat: poiGeo.lat,
          alt: Number(altM.toFixed(2)),
        },
        actions: [
          ...(lIdx === 0 && sIdx === 0
            ? [{ id: `act_solid_gimbal_0`, type: 'gimbalRotate' as const, gimbalPitchDeg }]
            : []),
          { id: `act_solid_${idx}`, type: 'takePhoto', payloadLensIndex: lensFormat },
        ],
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

  if (params.includeTopCap && roofPolygonEnu.length >= 3 && !truncated) {
    const capOffset = Math.max(
      5,
      Number.isFinite(params.topCapAltitudeOffsetM)
        ? params.topCapAltitudeOffsetM
        : 15,
    );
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

    for (let lIdx = 0; lIdx < legs.length; lIdx++) {
      const leg = legs[lIdx];
      for (let ptIdx = 0; ptIdx < leg.length; ptIdx++) {
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
          truncated = true;
          break;
        }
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
          actions: [
            ...(lIdx === 0 && ptIdx === 0
              ? [{ id: `act_cap_gimbal_0`, type: 'gimbalRotate' as const, gimbalPitchDeg: -90 }]
              : []),
            { id: `act_cap_${idx}`, type: 'takePhoto', payloadLensIndex: lensFormat },
          ],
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

  if (truncated) {
    warnings.push(
      `Solid orbit mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
    );
  }

  return { waypoints, segments, warnings };
}
