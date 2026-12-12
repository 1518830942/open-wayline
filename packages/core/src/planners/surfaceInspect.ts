import {
  enuToWgs84,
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
    actions.push({
      id: `act_si_gimbal_${index}`,
      type: 'gimbalRotate',
      gimbalPitchDeg,
      gimbalYawDeg: headingDeg,
    });
    actions.push({
      id: `act_si_photo_${index}`,
      type: 'takePhoto',
      fileSuffix: `inspect_${String(index + 1).padStart(3, '0')}`,
    });
  }

  return actions;
}

/**
 * 3D Building Envelope & Surface-Normal Inspection Planner.
 * Generates normal-oriented viewpoints around building volumes and/or explicit
 * sampled surface points, compiling cleanly to universal WPML `waypoint` missions
 * with `orientedShoot` actions.
 */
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

  const standoffM = Math.max(params.minClearanceM || 3, params.standoffDistanceM || 12);
  const hStep = Math.max(2, params.horizontalSpacingM || 10);
  const vStep = Math.max(2, params.verticalSpacingM || 8);
  const speedMs = Math.min(mission.config.globalSpeedMs || 5, 5);

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];

  // 1. Building / 3D volume envelope inspection
  for (let vIdx = 0; vIdx < (params.volumes ?? []).length; vIdx++) {
    const vol = params.volumes[vIdx];
    if (!vol.footprint || vol.footprint.length < 3) continue;

    const center = polygonCentroid(vol.footprint);
    const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
    const rawEnu = vol.footprint.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
    // Ensure CCW winding so outward edge normal of (a -> b) is (dy, -dx) / len
    const ccwEnu = polygonSignedAreaEnu(rawEnu) >= 0 ? rawEnu : [...rawEnu].reverse();

    const baseH = Math.max(2, vol.baseHeightM);
    const topH = Math.max(baseH + 2, vol.topHeightM);
    const layers = Math.max(2, Math.ceil((topH - baseH) / vStep) + 1);

    const segStart = waypoints.length;

    for (let lIdx = 0; lIdx < layers; lIdx++) {
      const altM = baseH + (lIdx / (layers - 1)) * (topH - baseH);

      for (let eIdx = 0; eIdx < ccwEnu.length; eIdx++) {
        const a = ccwEnu[eIdx];
        const b = ccwEnu[(eIdx + 1) % ccwEnu.length];
        const dx = b.east - a.east;
        const dy = b.north - a.north;
        const edgeLen = Math.hypot(dx, dy);
        if (edgeLen < 0.5) continue;

        const nx = dy / edgeLen;
        const ny = -dx / edgeLen;
        // Camera looks along -normal into the building face
        const headingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny)));
        const gimbalPitchDeg = Math.max(
          drone.gimbal.minPitchDeg,
          Math.min(drone.gimbal.maxPitchDeg, -5),
        );

        const cols = Math.max(1, Math.ceil(edgeLen / hStep));
        for (let c = 0; c < cols; c++) {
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

    // Optional rooftop nadir inspection points
    if (vol.inspectRoof) {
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

  // 2. Arbitrary 3D surface sample points with outward normals
  if (params.samplePoints && params.samplePoints.length > 0) {
    const segStart = waypoints.length;
    for (let i = 0; i < params.samplePoints.length; i++) {
      const sp = params.samplePoints[i];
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

      // Camera looks along -normal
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

  return { waypoints, segments, warnings };
}
