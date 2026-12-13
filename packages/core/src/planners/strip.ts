import { computeCameraFootprintSize } from '../fov.js';
import {
  bearingDeg,
  enuToWgs84,
  normalizeHeadingDeg,
  wgs84ToEnu,
  type Point2D,
} from '../geodesy.js';
import type {
  DroneProfile,
  GeoPoint3D,
  Mission,
  SegmentActionTrigger,
  StripMappingParams,
  WaylineSegment,
  Waypoint,
  WaypointAction,
} from '../types.js';
import {
  MAX_PLANNED_WAYPOINTS,
  MIN_CUTTING_DISTANCE_M,
  filterValidGeoPoints,
  sanitizePositiveSpeed,
} from './limits.js';
import type { PlannerOutput } from './waypoint.js';

const MAX_STRIP_BLOCKS = 500;

function splitPolylineEnu(
  pts: Point2D[],
  cuttingDistanceM: number,
): { blocks: Point2D[][]; truncated: boolean } {
  if (pts.length < 2) return { blocks: [], truncated: false };
  if (cuttingDistanceM <= 0) return { blocks: [pts], truncated: false };

  const blocks: Point2D[][] = [];
  let current: Point2D[] = [{ ...pts[0] }];
  let accum = 0;
  let truncated = false;

  for (let i = 0; i < pts.length - 1 && !truncated; i++) {
    let a = pts[i];
    const b = pts[i + 1];
    let segLen = Math.hypot(b.east - a.east, b.north - a.north);
    if (segLen < 1e-6) continue;

    while (accum + segLen >= cuttingDistanceM) {
      if (blocks.length >= MAX_STRIP_BLOCKS) {
        truncated = true;
        break;
      }
      const remain = cuttingDistanceM - accum;
      const t = remain / segLen;
      const cutPt: Point2D = {
        east: a.east + (b.east - a.east) * t,
        north: a.north + (b.north - a.north) * t,
      };
      current.push(cutPt);
      blocks.push(current);
      current = [{ ...cutPt }];
      a = cutPt;
      segLen = Math.hypot(b.east - a.east, b.north - a.north);
      accum = 0;
      if (segLen < 1e-6) break;
    }

    if (!truncated && segLen >= 1e-6) {
      current.push({ ...b });
      accum += segLen;
    }
  }

  if (!truncated && current.length >= 2) {
    blocks.push(current);
  }
  return { blocks, truncated };
}

function offsetPolylineEnu(pts: Point2D[], offsetM: number): Point2D[] {
  if (pts.length < 2 || !Number.isFinite(offsetM) || Math.abs(offsetM) < 1e-6) {
    return pts.map((p) => ({ ...p }));
  }

  // Strip consecutive coincident vertices before computing segment normals (R1-C05)
  const deduped: Point2D[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.east) || !Number.isFinite(p.north)) continue;
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(p.east - prev.east, p.north - prev.north) >= 1e-6) {
      deduped.push({ east: p.east, north: p.north });
    }
  }
  if (deduped.length < 2) {
    return pts.map((p) => ({ ...p }));
  }

  const segNormals: Point2D[] = [];
  for (let i = 0; i < deduped.length - 1; i++) {
    const dx = deduped[i + 1].east - deduped[i].east;
    const dy = deduped[i + 1].north - deduped[i].north;
    const len = Math.hypot(dx, dy);
    segNormals.push({ east: dy / len, north: -dx / len });
  }

  const out: Point2D[] = [];
  for (let i = 0; i < deduped.length; i++) {
    if (i === 0) {
      const n = segNormals[0];
      out.push({
        east: deduped[0].east + n.east * offsetM,
        north: deduped[0].north + n.north * offsetM,
      });
    } else if (i === deduped.length - 1) {
      const n = segNormals[segNormals.length - 1];
      out.push({
        east: deduped[i].east + n.east * offsetM,
        north: deduped[i].north + n.north * offsetM,
      });
    } else {
      const n1 = segNormals[i - 1];
      const n2 = segNormals[i];
      const bx = n1.east + n2.east;
      const by = n1.north + n2.north;
      const bLen = Math.hypot(bx, by);
      if (bLen < 1e-6) {
        out.push({
          east: deduped[i].east + n2.east * offsetM,
          north: deduped[i].north + n2.north * offsetM,
        });
      } else {
        const ux = bx / bLen;
        const uy = by / bLen;
        const cosHalf = ux * n2.east + uy * n2.north;
        const scale = Math.min(2.5, 1 / Math.max(0.4, cosHalf));
        out.push({
          east: deduped[i].east + ux * offsetM * scale,
          north: deduped[i].north + uy * offsetM * scale,
        });
      }
    }
  }

  return out;
}

export function planStripMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: StripMappingParams | undefined = mission.stripParams;
  const polyline = filterValidGeoPoints(params?.polyline, 'strip polyline', warnings);
  if (!params || polyline.length < 2) {
    warnings.push('Corridor strip mission requires a valid polyline with at least 2 vertices.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const altitudeM = Math.max(
    5,
    Number.isFinite(params.altitudeM) && params.altitudeM > 0
      ? params.altitudeM
      : mission.config.globalAltitudeM || 80,
  );
  const frontOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 80),
  );
  const sideOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70),
  );
  const footprint = computeCameraFootprintSize(altitudeM, drone.camera);
  const trackSpacingM = Math.max(3, footprint.widthM * (1 - sideOverlap / 100));
  const photoSpacingM = Math.max(2, footprint.heightM * (1 - frontOverlap / 100));

  const leftExtend = Math.max(
    0,
    Math.min(2000, Number.isFinite(params.leftExtendM) ? params.leftExtendM : 0),
  );
  const rightExtend = Math.max(
    0,
    Math.min(2000, Number.isFinite(params.rightExtendM) ? params.rightExtendM : 0),
  );

  let cuttingDistanceM = Number.isFinite(params.cuttingDistanceM)
    ? Math.max(0, params.cuttingDistanceM)
    : 0;
  if (cuttingDistanceM > 0 && cuttingDistanceM < MIN_CUTTING_DISTANCE_M) {
    warnings.push(
      `Corridor cuttingDistanceM (${cuttingDistanceM}m) is below minimum ${MIN_CUTTING_DISTANCE_M}m; clamped to ${MIN_CUTTING_DISTANCE_M}m.`,
    );
    cuttingDistanceM = MIN_CUTTING_DISTANCE_M;
  }

  const offsets: number[] = [];
  if (params.includeCenterLine) {
    offsets.push(0);
    for (let d = trackSpacingM; d <= leftExtend + trackSpacingM * 0.25; d += trackSpacingM) {
      offsets.unshift(-Math.min(d, leftExtend));
    }
    for (let d = trackSpacingM; d <= rightExtend + trackSpacingM * 0.25; d += trackSpacingM) {
      offsets.push(Math.min(d, rightExtend));
    }
  } else {
    const totalWidth = leftExtend + rightExtend;
    const lines = Math.max(1, Math.min(200, Math.ceil(totalWidth / trackSpacingM) + 1));
    for (let i = 0; i < lines; i++) {
      const frac = lines === 1 ? 0.5 : i / (lines - 1);
      offsets.push(-leftExtend + frac * totalWidth);
    }
  }

  const uniqueOffsets = offsets.filter(
    (val, idx, arr) => idx === 0 || Math.abs(val - arr[idx - 1]) > 0.25,
  );

  const origin: GeoPoint3D = {
    lng: polyline[0].lng,
    lat: polyline[0].lat,
    alt: 0,
  };
  const enuLine = polyline.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const { blocks, truncated: blocksTruncated } = splitPolylineEnu(enuLine, cuttingDistanceM);

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  const allTriggers: SegmentActionTrigger[] = [];
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    drone.flight.maxHorizontalSpeedMs,
    warnings,
    'strip flight speed',
  );
  const gimbalPitchDeg = Number.isFinite(params.gimbalPitchDeg)
    ? params.gimbalPitchDeg
    : -90;
  const continuousCapture = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';
  let truncated = blocksTruncated;

  for (let bIdx = 0; bIdx < blocks.length && !truncated; bIdx++) {
    const block = blocks[bIdx];
    const segStartIdx = waypoints.length;
    const blockTriggers: SegmentActionTrigger[] = [];
    let forward = true;

    for (let oIdx = 0; oIdx < uniqueOffsets.length && !truncated; oIdx++) {
      const offsetM = uniqueOffsets[oIdx];
      let shifted = offsetPolylineEnu(block, offsetM);
      if (!forward) {
        shifted = [...shifted].reverse();
      }
      forward = !forward;

      const trackStartIdx = waypoints.length;

      for (let i = 0; i < shifted.length; i++) {
        if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
          truncated = true;
          break;
        }
        const pt = shifted[i];
        const geo = enuToWgs84({ east: pt.east, north: pt.north, up: 0 }, origin);
        const nextPt = shifted[i + 1];
        const prevPt = shifted[i - 1];
        let headingDeg = 0;
        if (nextPt) {
          const nextGeo = enuToWgs84(
            { east: nextPt.east, north: nextPt.north, up: 0 },
            origin,
          );
          headingDeg = bearingDeg(geo, nextGeo);
        } else if (prevPt) {
          const prevGeo = enuToWgs84(
            { east: prevPt.east, north: prevPt.north, up: 0 },
            origin,
          );
          headingDeg = bearingDeg(prevGeo, geo);
        }

        const idx = waypoints.length;
        const actions: WaypointAction[] = [];
        if (oIdx === 0 && i === 0) {
          actions.push({
            id: `act_strip_gimbal_b${bIdx}`,
            type: 'gimbalRotate',
            gimbalPitchDeg,
          });
        }
        if (!continuousCapture) {
          actions.push({
            id: `act_strip_${idx}`,
            type: 'takePhoto',
            payloadLensIndex: lensFormat,
          });
        }

        waypoints.push({
          id: `strip_b${bIdx}_l${oIdx}_w${idx}`,
          index: idx,
          lng: geo.lng,
          lat: geo.lat,
          alt: Number(altitudeM.toFixed(2)),
          speedMs,
          useGlobalSpeed: true,
          headingDeg: Number(normalizeHeadingDeg(headingDeg).toFixed(2)),
          headingMode: 'followWayline',
          gimbalPitchDeg,
          turnMode: params.hoverAtWaypoints
            ? 'toPointAndStopWithDiscontinuityCurvature'
            : 'coordinateTurn',
          useStraightLine: true,
          actions,
          passIndex: bIdx,
          label: `Strip Block ${bIdx + 1} Track ${oIdx + 1}`,
        });
      }

      const trackEndIdx = waypoints.length - 1;
      if (continuousCapture && trackEndIdx > trackStartIdx) {
        const isTiming = params.shootMode === 'time';
        const triggerParam = isTiming
          ? Number(
              Math.max(
                drone.camera.minShutterIntervalSec,
                photoSpacingM / Math.max(1, speedMs),
              ).toFixed(2),
            )
          : Number(Math.max(1, photoSpacingM).toFixed(2));
        const trig: SegmentActionTrigger = {
          startIndex: trackStartIdx,
          endIndex: trackEndIdx,
          triggerType: isTiming ? 'multipleTiming' : 'multipleDistance',
          triggerParam,
          action: {
            id: `trig_strip_b${bIdx}_l${oIdx}`,
            type: 'takePhoto',
            payloadLensIndex: lensFormat,
          },
          passIndex: bIdx,
        };
        blockTriggers.push(trig);
        allTriggers.push(trig);
      }
    }

    if (waypoints.length > segStartIdx) {
      segments.push({
        startIndex: segStartIdx,
        endIndex: waypoints.length - 1,
        label: `Corridor Segment ${bIdx + 1}`,
        passIndex: bIdx,
        actionTriggers: blockTriggers.length > 0 ? blockTriggers : undefined,
      });
    }
  }

  if (truncated) {
    warnings.push(
      `Strip mission exceeded waypoint/segment limits (${MAX_PLANNED_WAYPOINTS} wps / ${MAX_STRIP_BLOCKS} blocks) and was truncated.`,
    );
  }

  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
