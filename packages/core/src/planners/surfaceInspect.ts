import {
  enuToWgs84,
  isValidWgs84Coord,
  normalizeHeadingDeg,
  polygonCentroid,
  polygonSignedAreaEnu,
  radToDeg,
  wgs84ToEnu,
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

  if (params.zoomRatio && params.zoomRatio > 1) {
    actions.push({
      id: `act_si_zoom_${index}`,
      type: 'zoom',
      zoomRatio: params.zoomRatio,
      focalLengthMm: Number((drone.camera.focalLengthMm * params.zoomRatio).toFixed(2)),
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
      focalLengthMm: Number(
        (drone.camera.focalLengthMm * Math.max(1, params.zoomRatio ?? 1)).toFixed(2),
      ),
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
      payloadLensIndex: drone.camera.defaultImageFormat ?? 'wide',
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
  const hStep = Math.max(2, Number.isFinite(params.horizontalSpacingM) ? (params.horizontalSpacingM || 10) : 10);
  const vStep = Math.max(2, Number.isFinite(params.verticalSpacingM) ? (params.verticalSpacingM || 8) : 8);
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

    for (let lIdx = 0; lIdx < layers && !truncated; lIdx++) {
      const altM = baseH + (lIdx / (layers - 1)) * (topH - baseH);

      for (let eIdx = 0; eIdx < ccwEnu.length && !truncated; eIdx++) {
        const a = ccwEnu[eIdx];
        const b = ccwEnu[(eIdx + 1) % ccwEnu.length];
        const dx = b.east - a.east;
        const dy = b.north - a.north;
        const edgeLen = Math.hypot(dx, dy);
        if (edgeLen < 0.5) continue;

        const nx = dy / edgeLen;
        const ny = -dx / edgeLen;
        const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny)));
        const gimbalPitchDeg = Math.max(
          drone.gimbal.minPitchDeg,
          Math.min(drone.gimbal.maxPitchDeg, -5),
        );

        const cols = Math.max(1, Math.min(1000, Math.ceil(edgeLen / hStep)));
        for (let c = 0; c < cols; c++) {
          if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
            truncated = true;
            break;
          }
          const frac = (c + 0.5) / cols;
          const surfEast = a.east + dx * frac;
          const surfNorth = a.north + dy * frac;

          const wpEast = surfEast + nx * standoffM;
          const wpNorth = surfNorth + ny * standoffM;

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
      }
    }

    if (vol.inspectRoof && waypoints.length < MAX_PLANNED_WAYPOINTS) {
      const roofAlt = topH + standoffM;
      const targetGeo: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: topH };
      const idx = waypoints.length;
      waypoints.push({
        id: `si_v${vIdx}_roof`,
        index: idx,
        lng: center.lng,
        lat: center.lat,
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
        label: `${vol.name || `Structure ${vIdx + 1}`} Roof`,
      });
    }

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
      if (!sp?.position || !isValidWgs84Coord(sp.position.lng, sp.position.lat) || !Number.isFinite(sp.position.alt)) {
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
