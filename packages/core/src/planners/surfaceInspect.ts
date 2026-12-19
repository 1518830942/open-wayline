import {
  createEnuFrame, enuToWgs84, isValidWgs84Coord, normalizeHeadingDeg,
  polygonCentroid, polygonSignedAreaEnu, radToDeg,
} from '../geodesy.js';
import type { DroneProfile, GeoPoint3D, Mission, SurfaceInspectParams, WaylineSegment, Waypoint, WaypointAction } from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS, MAX_PLANNER_ALTITUDE_M, clamp, clampPitch, filterValidGeoPoints, finiteOr,
  posFinite, pushCappedWaypoint, pushSegmentIfNonEmpty, round2, sanitizePositiveSpeed, type PlannerOutput,
} from './common.js';

function createInspectionActions(
  index: number, headingDeg: number, gimbalPitchDeg: number, targetPoint: GeoPoint3D,
  params: SurfaceInspectParams, drone: DroneProfile,
): WaypointAction[] {
  const actions: WaypointAction[] = [];
  const fileSuffix = `inspect_${String(index + 1).padStart(3, '0')}`;
  const safeZoom = clamp(posFinite(params.zoomRatio, 1), 1, 1000);
  const safeHover = params.hoverTimeSec !== undefined && Number.isFinite(params.hoverTimeSec) && params.hoverTimeSec > 0
    ? Math.min(3600, params.hoverTimeSec)
    : 0;
  if (safeZoom > 1) {
    actions.push({ id: `act_si_zoom_${index}`, type: 'zoom', zoomRatio: safeZoom, focalLengthMm: round2(drone.camera.focalLengthMm * safeZoom) });
  }
  if (safeHover > 0) {
    actions.push({ id: `act_si_hover_${index}`, type: 'hover', hoverTimeSec: safeHover });
  }
  if (params.useOrientedShoot) {
    actions.push({
      id: `act_si_shoot_${index}`, type: 'orientedShoot', gimbalPitchDeg, gimbalYawDeg: headingDeg,
      aircraftHeadingDeg: headingDeg, focalLengthMm: round2(drone.camera.focalLengthMm * safeZoom),
      targetPoint, imageWidthPx: drone.camera.imageWidthPx, imageHeightPx: drone.camera.imageHeightPx,
      orientedPhotoMode: 'normalPhoto', fileSuffix,
    });
  } else {
    actions.push(
      { id: `act_si_yaw_${index}`, type: 'rotateYaw', aircraftHeadingDeg: headingDeg },
      { id: `act_si_gimbal_${index}`, type: 'gimbalRotate', gimbalPitchDeg },
      { id: `act_si_photo_${index}`, type: 'takePhoto', payloadLensIndex: drone.camera.defaultImageFormat ?? 'wide', fileSuffix },
    );
  }
  return actions;
}

export function planSurfaceInspectMission(mission: Mission, drone: DroneProfile): PlannerOutput {
  const warnings: string[] = [];
  const params = mission.surfaceInspectParams;
  if (!params || (!params.volumes?.length && !params.samplePoints?.length)) {
    warnings.push('Surface inspection mission requires at least one 3D building volume or sampled surface point.');
    return { waypoints: [], segments: [], warnings };
  }

  if (
    (params.standoffDistanceM !== undefined && (!Number.isFinite(params.standoffDistanceM) || params.standoffDistanceM <= 0)) ||
    (params.minClearanceM !== undefined && (!Number.isFinite(params.minClearanceM) || params.minClearanceM <= 0))
  ) {
    warnings.push('Invalid non-positive standoffDistanceM/minClearanceM; sanitized to safe positive clearance.');
  }
  const standoffM = clamp(
    Math.max(3, posFinite(params.minClearanceM, 3), posFinite(params.standoffDistanceM, 12)),
    3, MAX_PLANNER_ALTITUDE_M,
  );
  const hStep = clamp(Math.max(2, posFinite(params.horizontalSpacingM, 10)), 2, MAX_PLANNER_ALTITUDE_M);
  const vStep = clamp(Math.max(2, posFinite(params.verticalSpacingM, 8)), 2, MAX_PLANNER_ALTITUDE_M);
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs, 5, Math.min(5, drone.flight.maxHorizontalSpeedMs), warnings, 'surface inspection speed',
  );

  const waypoints: Waypoint[] = [], segments: WaylineSegment[] = [];
  let truncated = false;

  const pushInspectWp = (
    id: string, lng: number, lat: number, alt: number, headingDeg: number,
    gimbalPitchDeg: number, poiPoint: GeoPoint3D, passIndex: number, label: string,
  ): boolean => {
    const idx = waypoints.length;
    const ok = pushCappedWaypoint(waypoints, {
      id, lng, lat, alt: round2(alt), speedMs, headingDeg: round2(headingDeg),
      headingMode: 'fixed', gimbalPitchDeg, poiPoint,
      actions: createInspectionActions(idx, headingDeg, gimbalPitchDeg, poiPoint, params, drone),
      passIndex, label,
    });
    if (!ok) truncated = true;
    return ok;
  };

  const volumes = params.volumes ?? [];
  for (let vIdx = 0; vIdx < volumes.length && !truncated; vIdx++) {
    const vol = volumes[vIdx];
    const footprint = filterValidGeoPoints(vol?.footprint, `volume ${vIdx + 1} footprint`, warnings);
    if (!vol || footprint.length < 3) continue;

    const probeFrame = createEnuFrame({ lng: footprint[0].lng, lat: footprint[0].lat, alt: 0 });
    if (Math.abs(polygonSignedAreaEnu(footprint.map((p) => probeFrame.toEnuXY(p.lng, p.lat)))) < 1e-3) {
      warnings.push(`Ignored degenerate zero-area footprint for volume ${vIdx + 1}.`);
      continue;
    }

    const center = polygonCentroid(footprint);
    const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });
    const rawEnu = footprint.map((p) => frame.toEnuXY(p.lng, p.lat));
    const ccwEnu = polygonSignedAreaEnu(rawEnu) >= 0 ? rawEnu : [...rawEnu].reverse();
    const baseH = clamp(finiteOr(vol.baseHeightM, 10), 2, MAX_PLANNER_ALTITUDE_M - 2);
    const topH = clamp(Math.max(baseH + 2, finiteOr(vol.topHeightM, baseH + 20)), baseH + 2, MAX_PLANNER_ALTITUDE_M);
    const layers = clamp(Math.ceil((topH - baseH) / vStep) + 1, 2, 500);
    const segStart = waypoints.length, wallPitch = clampPitch(-5, -5, drone);
    const volLabel = vol.name || `Structure ${vIdx + 1}`;

    for (let lIdx = 0; lIdx < layers && !truncated; lIdx++) {
      const altM = baseH + (lIdx / (layers - 1)) * (topH - baseH);
      for (let eIdx = 0; eIdx < ccwEnu.length && !truncated; eIdx++) {
        const a = ccwEnu[eIdx], b = ccwEnu[(eIdx + 1) % ccwEnu.length];
        const dx = b.east - a.east, dy = b.north - a.north, edgeLen = Math.hypot(dx, dy);
        if (edgeLen < 0.5) continue;
        const nx = dy / edgeLen, ny = -dx / edgeLen;
        const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny)));
        const cols = clamp(Math.ceil(edgeLen / hStep), 1, 1000);
        for (let c = 0; c < cols; c++) {
          const f = (c + 0.5) / cols, sE = a.east + dx * f, sN = a.north + dy * f;
          const wpGeo = frame.toWgs84XY(sE + nx * standoffM, sN + ny * standoffM);
          const tGeo = frame.toWgs84XY(sE, sN);
          if (!pushInspectWp(
            `si_v${vIdx}_l${lIdx}_e${eIdx}_c${c}`, wpGeo.lng, wpGeo.lat, altM, headingDeg, wallPitch,
            { lng: tGeo.lng, lat: tGeo.lat, alt: round2(altM) }, vIdx, `${volLabel} L${lIdx + 1} F${eIdx + 1}`,
          )) break;
        }
      }
    }
    if (vol.inspectRoof && !truncated) {
      pushInspectWp(`si_v${vIdx}_roof`, center.lng, center.lat, topH + standoffM, 0, -90,
        { lng: center.lng, lat: center.lat, alt: topH }, vIdx, `${volLabel} Roof`);
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, vol.name || `Inspect Volume ${vIdx + 1}`, vIdx);
  }

  if (params.samplePoints?.length && !truncated) {
    const segStart = waypoints.length, passIdx = volumes.length;
    for (let i = 0; i < params.samplePoints.length; i++) {
      const sp = params.samplePoints[i];
      if (!sp?.position || !isValidWgs84Coord(sp.position.lng, sp.position.lat) || !Number.isFinite(sp.position.alt)) {
        warnings.push(`Ignored invalid surface sample point #${i + 1}.`);
        continue;
      }
      const rawN = sp.normal;
      const nValid = rawN && Number.isFinite(rawN.east) && Number.isFinite(rawN.north) && Number.isFinite(rawN.up);
      const nLen = nValid ? Math.hypot(rawN.east, rawN.north, rawN.up) : 0;
      const nx = nLen > 1e-6 ? rawN!.east / nLen : 0;
      const ny = nLen > 1e-6 ? rawN!.north / nLen : 0;
      const nz = nLen > 1e-6 ? rawN!.up / nLen : 1;
      const wpGeo = enuToWgs84({ east: nx * standoffM, north: ny * standoffM, up: nz * standoffM }, sp.position);
      const horizLen = Math.hypot(-nx, -ny);
      const headingDeg = horizLen > 1e-4 ? normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny))) : 0;
      const pitch = round2(clampPitch(radToDeg(Math.atan2(-nz, horizLen)), 0, drone));
      if (!pushInspectWp(`si_pt_${i}`, wpGeo.lng, wpGeo.lat, Math.max(2, wpGeo.alt), headingDeg, pitch, sp.position, passIdx, sp.label || `Surface Point ${i + 1}`)) break;
    }
    pushSegmentIfNonEmpty(segments, segStart, waypoints.length, 'Sampled Surface Inspection', passIdx);
  }

  if (truncated) warnings.push(`Surface inspection mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated.`);
  return { waypoints, segments, warnings };
}
