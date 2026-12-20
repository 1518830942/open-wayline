import { zoomRatioToWpmlFocalLengthMm } from '../drones.js';
import {
  enuToWgs84,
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
  SurfaceInspectParams,
  WaylineSegment,
  Waypoint,
  WaypointAction,
} from '../types.js';
import { generatePolygonSweepEnu } from './area.js';
import {
  MAX_PLANNED_WAYPOINTS,
  filterValidGeoPoints,
  sanitizePositiveSpeed,
} from './limits.js';
import type { PlannerOutput } from './waypoint.js';

function createInspectionActions(
  index: number,
  headingDeg: number,
  gimbalPitchDeg: number,
  targetPoint: GeoPoint3D,
  params: SurfaceInspectParams,
  drone: DroneProfile,
): WaypointAction[] {
  const actions: WaypointAction[] = [];
  const equivFocal = zoomRatioToWpmlFocalLengthMm(params.zoomRatio ?? 1, drone);

  if (params.zoomRatio && params.zoomRatio > 1) {
    actions.push({
      id: `act_si_zoom_${index}`,
      type: 'zoom',
      zoomRatio: params.zoomRatio,
      focalLengthMm: equivFocal,
    });
  }

  if (params.hoverTimeSec && params.hoverTimeSec > 0) {
    actions.push({
      id: `act_si_hover_${index}`,
      type: 'hover',
      hoverTimeSec: params.hoverTimeSec,
    });
  }

  if (params.useOrientedShoot) {
    actions.push({
      id: `act_si_shoot_${index}`,
      type: 'orientedShoot',
      gimbalPitchDeg,
      gimbalYawDeg: headingDeg,
      aircraftHeadingDeg: headingDeg,
      focalLengthMm: equivFocal,
      targetPoint,
      imageWidthPx: drone.camera.imageWidthPx,
      imageHeightPx: drone.camera.imageHeightPx,
      orientedPhotoMode: 'normalPhoto',
      fileSuffix: `inspect_${String(index + 1).padStart(3, '0')}`,
    });
  } else {
    // Hardware-universal inspection sequence accepted by all DJI Pilot 2 / Dock 2 / Dock 3 aircraft
    actions.push({
      id: `act_si_yaw_${index}`,
      type: 'rotateYaw',
      aircraftHeadingDeg: headingDeg,
    });
    actions.push({
      id: `act_si_gimbal_${index}`,
      type: 'gimbalRotate',
      gimbalPitchDeg,
    });
    actions.push({
      id: `act_si_photo_${index}`,
      type: 'takePhoto',
      payloadLensIndex: drone.camera.defaultImageFormat ?? 'visable',
      fileSuffix: `inspect_${String(index + 1).padStart(3, '0')}`,
    });
  }

  return actions;
}

export function planSurfaceInspectMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: SurfaceInspectParams | undefined = mission.surfaceInspectParams;
  if (
    !params ||
    ((!params.volumes || params.volumes.length === 0) &&
      (!params.samplePoints || params.samplePoints.length === 0))
  ) {
    warnings.push(
      'Surface inspection mission requires at least one 3D building volume or sampled surface point.',
    );
    return { waypoints: [], segments: [], warnings };
  }

  const standoffM = Math.max(
    Number.isFinite(params.minClearanceM) ? (params.minClearanceM || 3) : 3,
    Number.isFinite(params.standoffDistanceM) ? (params.standoffDistanceM || 12) : 12,
  );
  const hStep = Math.max(
    2,
    Number.isFinite(params.horizontalSpacingM) ? (params.horizontalSpacingM || 10) : 10,
  );
  const vStep = Math.max(
    2,
    Number.isFinite(params.verticalSpacingM) ? (params.verticalSpacingM || 8) : 8,
  );
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs,
    5,
    Math.min(5, drone.flight.maxHorizontalSpeedMs),
    warnings,
    'surface inspection speed',
  );

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  let truncated = false;
  let prevVolTopH: number | null = null;
  let prevVolCenter: GeoPoint3D | null = null;

  for (let vIdx = 0; vIdx < (params.volumes ?? []).length && !truncated; vIdx++) {
    const vol = params.volumes[vIdx];
    const footprint = filterValidGeoPoints(vol?.footprint, `volume ${vIdx + 1} footprint`, warnings);
    if (!vol || footprint.length < 3) continue;

    const center = polygonCentroid(footprint);
    const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
    const rawEnu = footprint.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
    const ccwEnu = polygonSignedAreaEnu(rawEnu) >= 0 ? rawEnu : [...rawEnu].reverse();

    const baseH = Math.max(2, Number.isFinite(vol.baseHeightM) ? vol.baseHeightM : 10);
    const topH = Math.max(baseH + 2, Number.isFinite(vol.topHeightM) ? vol.topHeightM : baseH + 20);
    const layers = Math.max(2, Math.min(500, Math.ceil((topH - baseH) / vStep) + 1));

    const segStart = waypoints.length;

    // When transiting from a previous building volume, climb safely above max(prevTopH, topH) + standoffM
    // so the drone never cuts horizontally through either structure at baseH!
    if (
      prevVolTopH !== null &&
      prevVolCenter !== null &&
      waypoints.length > 0 &&
      waypoints.length + 2 <= MAX_PLANNED_WAYPOINTS
    ) {
      const safeTransitAlt = Number((Math.max(prevVolTopH, topH) + standoffM).toFixed(2));
      const lastWp = waypoints[waypoints.length - 1]!;
      if (lastWp.alt < safeTransitAlt - 1) {
        const climbTarget: GeoPoint3D = {
          lng: prevVolCenter.lng,
          lat: prevVolCenter.lat,
          alt: prevVolTopH,
        };
        const climbIdx = waypoints.length;
        waypoints.push({
          id: `si_v${vIdx}_transit_up`,
          index: climbIdx,
          lng: lastWp.lng,
          lat: lastWp.lat,
          alt: safeTransitAlt,
          speedMs,
          useGlobalSpeed: false,
          headingDeg: lastWp.headingDeg ?? 0,
          headingMode: 'fixed',
          gimbalPitchDeg: -45,
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          useStraightLine: true,
          poiPoint: climbTarget,
          actions: createInspectionActions(
            climbIdx,
            lastWp.headingDeg ?? 0,
            -45,
            climbTarget,
            params,
            drone,
          ),
          passIndex: vIdx,
          label: `${vol.name || `Structure ${vIdx + 1}`} Safe Climb`,
        });
      }
      // Arrival high-clearance station above first edge of new building before descending
      const a0 = ccwEnu[0];
      const b0 = ccwEnu[1 % ccwEnu.length];
      const eLen0 = Math.max(0.5, Math.hypot(b0.east - a0.east, b0.north - a0.north));
      const nx0 = (b0.north - a0.north) / eLen0;
      const ny0 = -(b0.east - a0.east) / eLen0;
      const arrGeo = enuToWgs84(
        {
          east: (a0.east + b0.east) * 0.5 + nx0 * standoffM,
          north: (a0.north + b0.north) * 0.5 + ny0 * standoffM,
          up: 0,
        },
        origin,
      );
      const arrHeading = normalizeHeadingDeg(radToDeg(Math.atan2(-nx0, -ny0)));
      const arrTarget: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: topH };
      const arrIdx = waypoints.length;
      waypoints.push({
        id: `si_v${vIdx}_transit_over`,
        index: arrIdx,
        lng: arrGeo.lng,
        lat: arrGeo.lat,
        alt: safeTransitAlt,
        speedMs,
        useGlobalSpeed: false,
        headingDeg: Number(arrHeading.toFixed(2)),
        headingMode: 'fixed',
        gimbalPitchDeg: -45,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        poiPoint: arrTarget,
        actions: createInspectionActions(arrIdx, arrHeading, -45, arrTarget, params, drone),
        passIndex: vIdx,
        label: `${vol.name || `Structure ${vIdx + 1}`} High Approach`,
      });
    }

    // Precompute valid edges and outward normals around CCW footprint
    const edges: Array<{
      a: Point2D;
      b: Point2D;
      dx: number;
      dy: number;
      len: number;
      nx: number;
      ny: number;
    }> = [];
    for (let eIdx = 0; eIdx < ccwEnu.length; eIdx++) {
      const a = ccwEnu[eIdx];
      const b = ccwEnu[(eIdx + 1) % ccwEnu.length];
      const dx = b.east - a.east;
      const dy = b.north - a.north;
      const len = Math.hypot(dx, dy);
      if (len < 0.5) continue;
      edges.push({
        a,
        b,
        dx,
        dy,
        len,
        nx: dy / len,
        ny: -dx / len,
      });
    }

    const gimbalPitchDeg = Math.max(
      drone.gimbal.minPitchDeg,
      Math.min(drone.gimbal.maxPitchDeg, -5),
    );

    for (let lIdx = 0; lIdx < layers && !truncated; lIdx++) {
      const altM = baseH + (lIdx / (layers - 1)) * (topH - baseH);

      for (let eIdx = 0; eIdx < edges.length && !truncated; eIdx++) {
        const edge = edges[eIdx];
        const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-edge.nx, -edge.ny)));

        const cols = Math.max(1, Math.min(1000, Math.ceil(edge.len / hStep)));
        for (let c = 0; c < cols; c++) {
          if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
            truncated = true;
            break;
          }
          const frac = (c + 0.5) / cols;
          const surfEast = edge.a.east + edge.dx * frac;
          const surfNorth = edge.a.north + edge.dy * frac;

          const wpEast = surfEast + edge.nx * standoffM;
          const wpNorth = surfNorth + edge.ny * standoffM;

          const wpGeo = enuToWgs84({ east: wpEast, north: wpNorth, up: 0 }, origin);
          const targetGeo = enuToWgs84({ east: surfEast, north: surfNorth, up: 0 }, origin);
          const targetPoint: GeoPoint3D = {
            lng: targetGeo.lng,
            lat: targetGeo.lat,
            alt: Number(altM.toFixed(2)),
          };

          const idx = waypoints.length;
          waypoints.push({
            id: `si_v${vIdx}_l${lIdx}_e${eIdx}_c${c}`,
            index: idx,
            lng: wpGeo.lng,
            lat: wpGeo.lat,
            alt: Number(altM.toFixed(2)),
            speedMs,
            useGlobalSpeed: false,
            headingDeg: Number(headingDeg.toFixed(2)),
            headingMode: 'fixed',
            gimbalPitchDeg,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            useStraightLine: true,
            poiPoint: targetPoint,
            actions: createInspectionActions(
              idx,
              headingDeg,
              gimbalPitchDeg,
              targetPoint,
              params,
              drone,
            ),
            passIndex: vIdx,
            label: `${vol.name || `Structure ${vIdx + 1}`} L${lIdx + 1} F${eIdx + 1}`,
          });
        }

        // Exterior corner-clearance inspection station at vertex `edge.b` between adjacent faces
        // Guarantees the drone swings around building corners at >= standoffM * 1.25 clearance
        // instead of cutting diagonally across the building corner!
        if (!truncated && edges.length >= 2 && waypoints.length < MAX_PLANNED_WAYPOINTS) {
          const nextEdge = edges[(eIdx + 1) % edges.length];
          const bx = edge.nx + nextEdge.nx;
          const by = edge.ny + nextEdge.ny;
          const bLen = Math.hypot(bx, by);
          const dotN = edge.nx * nextEdge.nx + edge.ny * nextEdge.ny;
          const isLastEdgeOfFinalLayer = lIdx === layers - 1 && eIdx === edges.length - 1;
          if (!isLastEdgeOfFinalLayer && bLen > 0.2 && dotN < 0.96) {
            const ux = bx / bLen;
            const uy = by / bLen;
            const cornerScale = Math.min(1.6, Math.max(1.25, 1 / Math.max(0.55, bLen * 0.5)));
            const cEast = edge.b.east + ux * standoffM * cornerScale;
            const cNorth = edge.b.north + uy * standoffM * cornerScale;
            const cGeo = enuToWgs84({ east: cEast, north: cNorth, up: 0 }, origin);
            const cornerTargetGeo = enuToWgs84(
              { east: edge.b.east, north: edge.b.north, up: 0 },
              origin,
            );
            const cornerTarget: GeoPoint3D = {
              lng: cornerTargetGeo.lng,
              lat: cornerTargetGeo.lat,
              alt: Number(altM.toFixed(2)),
            };
            const cornerHeading = normalizeHeadingDeg(radToDeg(Math.atan2(-ux, -uy)));
            const cIdx = waypoints.length;
            waypoints.push({
              id: `si_v${vIdx}_l${lIdx}_corner${eIdx}`,
              index: cIdx,
              lng: cGeo.lng,
              lat: cGeo.lat,
              alt: Number(altM.toFixed(2)),
              speedMs,
              useGlobalSpeed: false,
              headingDeg: Number(cornerHeading.toFixed(2)),
              headingMode: 'fixed',
              gimbalPitchDeg,
              turnMode: 'toPointAndStopWithDiscontinuityCurvature',
              useStraightLine: true,
              poiPoint: cornerTarget,
              actions: createInspectionActions(
                cIdx,
                cornerHeading,
                gimbalPitchDeg,
                cornerTarget,
                params,
                drone,
              ),
              passIndex: vIdx,
              label: `${vol.name || `Structure ${vIdx + 1}`} L${lIdx + 1} C${eIdx + 1}`,
            });
          }
        }
      }
    }

    if (vol.inspectRoof && waypoints.length < MAX_PLANNED_WAYPOINTS) {
      const roofAlt = topH + standoffM;
      // Climb vertically outside the wall before moving over the roof!
      if (waypoints.length > segStart && waypoints.length + 2 <= MAX_PLANNED_WAYPOINTS) {
        const prevWp = waypoints[waypoints.length - 1]!;
        if (prevWp.alt < roofAlt - 1) {
          const climbTarget: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: topH };
          const climbIdx = waypoints.length;
          waypoints.push({
            id: `si_v${vIdx}_roof_climb`,
            index: climbIdx,
            lng: prevWp.lng,
            lat: prevWp.lat,
            alt: Number(roofAlt.toFixed(2)),
            speedMs,
            useGlobalSpeed: false,
            headingDeg: prevWp.headingDeg ?? 0,
            headingMode: 'fixed',
            gimbalPitchDeg: -45,
            turnMode: 'toPointAndStopWithDiscontinuityCurvature',
            useStraightLine: true,
            poiPoint: climbTarget,
            actions: createInspectionActions(
              climbIdx,
              prevWp.headingDeg ?? 0,
              -45,
              climbTarget,
              params,
              drone,
            ),
            passIndex: vIdx,
            label: `${vol.name || `Structure ${vIdx + 1}`} Roof Climb`,
          });
        }
      }

      let minE = Infinity;
      let maxE = -Infinity;
      let minN = Infinity;
      let maxN = -Infinity;
      for (const p of ccwEnu) {
        if (p.east < minE) minE = p.east;
        if (p.east > maxE) maxE = p.east;
        if (p.north < minN) minN = p.north;
        if (p.north > maxN) maxN = p.north;
      }
      const roofSpan = Math.max(maxE - minE, maxN - minN);
      const remaining = MAX_PLANNED_WAYPOINTS - waypoints.length;
      const roofPtsEnu: Point2D[] = [];

      if (roofSpan > hStep * 1.8 && remaining >= 2) {
        const { legs, truncated: roofTrunc } = generatePolygonSweepEnu(
          ccwEnu,
          0,
          hStep,
          hStep,
          remaining,
          false,
        );
        if (roofTrunc) truncated = true;
        for (const leg of legs) {
          for (const pt of leg) {
            roofPtsEnu.push(pt);
          }
        }
      }
      if (roofPtsEnu.length === 0) {
        roofPtsEnu.push({ east: 0, north: 0 });
      }

      for (let rIdx = 0; rIdx < roofPtsEnu.length && waypoints.length < MAX_PLANNED_WAYPOINTS; rIdx++) {
        const rp = roofPtsEnu[rIdx];
        const rGeo = enuToWgs84({ east: rp.east, north: rp.north, up: 0 }, origin);
        const targetGeo: GeoPoint3D = { lng: rGeo.lng, lat: rGeo.lat, alt: topH };
        const idx = waypoints.length;
        waypoints.push({
          id: `si_v${vIdx}_roof_${rIdx}`,
          index: idx,
          lng: rGeo.lng,
          lat: rGeo.lat,
          alt: Number(roofAlt.toFixed(2)),
          speedMs,
          useGlobalSpeed: false,
          headingDeg: 0,
          headingMode: 'fixed',
          gimbalPitchDeg: -90,
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          useStraightLine: true,
          poiPoint: targetGeo,
          actions: createInspectionActions(idx, 0, -90, targetGeo, params, drone),
          passIndex: vIdx,
          label: `${vol.name || `Structure ${vIdx + 1}`} Roof ${rIdx + 1}`,
        });
      }
    }

    prevVolTopH = topH;
    prevVolCenter = { lng: center.lng, lat: center.lat, alt: topH };

    if (waypoints.length > segStart) {
      segments.push({
        startIndex: segStart,
        endIndex: waypoints.length - 1,
        label: vol.name || `Inspect Volume ${vIdx + 1}`,
        passIndex: vIdx,
      });
    }
  }

  if (params.samplePoints && params.samplePoints.length > 0 && !truncated) {
    const segStart = waypoints.length;
    for (let i = 0; i < params.samplePoints.length; i++) {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        break;
      }
      const sp = params.samplePoints[i];
      if (
        !sp?.position ||
        !isValidWgs84Coord(sp.position.lng, sp.position.lat) ||
        !Number.isFinite(sp.position.alt)
      ) {
        warnings.push(`Ignored invalid surface sample point #${i + 1}.`);
        continue;
      }
      const nLen = Math.hypot(sp.normal.east, sp.normal.north, sp.normal.up);
      const nx = nLen > 1e-6 ? sp.normal.east / nLen : 0;
      const ny = nLen > 1e-6 ? sp.normal.north / nLen : 0;
      const nz = nLen > 1e-6 ? sp.normal.up / nLen : 1;

      const wpGeo = enuToWgs84(
        {
          east: nx * standoffM,
          north: ny * standoffM,
          up: nz * standoffM,
        },
        sp.position,
      );

      const lookE = -nx;
      const lookN = -ny;
      const lookU = -nz;
      const horizLen = Math.hypot(lookE, lookN);
      const headingDeg =
        horizLen > 1e-4 ? normalizeHeadingDeg(radToDeg(Math.atan2(lookE, lookN))) : 0;
      const rawPitch = radToDeg(Math.atan2(lookU, horizLen));
      const gimbalPitchDeg = Number(
        Math.max(drone.gimbal.minPitchDeg, Math.min(drone.gimbal.maxPitchDeg, rawPitch)).toFixed(2),
      );

      const idx = waypoints.length;
      waypoints.push({
        id: `si_pt_${i}`,
        index: idx,
        lng: wpGeo.lng,
        lat: wpGeo.lat,
        alt: Number(Math.max(2, wpGeo.alt).toFixed(2)),
        speedMs,
        useGlobalSpeed: false,
        headingDeg: Number(headingDeg.toFixed(2)),
        headingMode: 'fixed',
        gimbalPitchDeg,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        poiPoint: sp.position,
        actions: createInspectionActions(
          idx,
          headingDeg,
          gimbalPitchDeg,
          sp.position,
          params,
          drone,
        ),
        passIndex: segments.length,
        label: sp.label || `Surface Point ${i + 1}`,
      });
    }

    if (waypoints.length > segStart) {
      segments.push({
        startIndex: segStart,
        endIndex: waypoints.length - 1,
        label: 'Sampled Surface Inspection',
        passIndex: segments.length,
      });
    }
  }

  if (truncated) {
    warnings.push(
      `Surface inspection mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`,
    );
  }

  return { waypoints, segments, warnings };
}
