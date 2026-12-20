import { computeCameraFootprintSize } from '../fov.js';
import {
  degToRad,
  enuToWgs84,
  normalizeHeadingDeg,
  radToDeg,
  wgs84ToEnu,
} from '../geodesy.js';
import type {
  DroneProfile,
  FacadeParams,
  GeoPoint3D,
  Mission,
  SegmentActionTrigger,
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

export function planFacadeMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: FacadeParams | undefined = mission.facadeParams;
  const baseline = filterValidGeoPoints(params?.baseline, 'facade baseline', warnings);
  if (!params || baseline.length < 2) {
    warnings.push('Facade mission requires a valid baseline with at least 2 points.');
    return { waypoints: [], segments: [], actionTriggers: [], warnings };
  }

  const standoffM = Math.max(
    3,
    Number.isFinite(params.standoffDistanceM) ? params.standoffDistanceM : 15,
  );
  const bottomH = Number.isFinite(params.bottomHeightM) ? params.bottomHeightM : 10;
  const topH = Math.max(
    bottomH + 2,
    Number.isFinite(params.topHeightM) ? params.topHeightM : bottomH + 20,
  );
  const wallHeight = topH - bottomH;
  const clampedIncDeg = Math.max(
    -45,
    Math.min(60, Number.isFinite(params.inclinationDeg) ? params.inclinationDeg : 0),
  );
  const inclinationRad = degToRad(clampedIncDeg);
  const cosInc = Math.max(0.2, Math.cos(inclinationRad));
  const sinInc = Math.sin(inclinationRad);
  const tanInc = Math.tan(inclinationRad);

  const frontOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 75),
  );
  const sideOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70),
  );

  // Swap along-track (frontOverlap) and cross-track (sideOverlap) axes when scanning vertically
  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const isVertical = params.scanPattern === 'vertical';
  const horizStepM = Math.max(
    1.5,
    footprint.widthM * (1 - (isVertical ? sideOverlap : frontOverlap) / 100),
  );
  const vertStepM = Math.max(
    1.5,
    footprint.heightM * (1 - (isVertical ? frontOverlap : sideOverlap) / 100),
  );
  const wallSlantLen = wallHeight / cosInc;

  const origin: GeoPoint3D = {
    lng: baseline[0].lng,
    lat: baseline[0].lat,
    alt: 0,
  };
  const enuBase = baseline.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const speedMs = sanitizePositiveSpeed(
    mission.config.globalSpeedMs,
    drone.flight.defaultSpeedMs,
    Math.min(6, drone.flight.maxHorizontalSpeedMs),
    warnings,
    'facade speed',
  );
  const extendM = Math.max(
    0,
    Number.isFinite(params.extendEndsM) ? (params.extendEndsM ?? 0) : 0,
  );

  // Aim perpendicular to inclined wall (-inclinationDeg) unless user sets explicit non-zero pitch
  const rawPitch =
    Number.isFinite(params.gimbalPitchDeg) && params.gimbalPitchDeg !== 0
      ? params.gimbalPitchDeg
      : -clampedIncDeg;
  const pitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, rawPitch),
  );

  const continuousCapture = !params.hoverAtWaypoints;
  const lensFormat =
    drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? 'visable';

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  const allTriggers: SegmentActionTrigger[] = [];
  let truncated = false;
  let prevOutNormal: { nx: number; ny: number } | null = null;

  for (let sIdx = 0; sIdx < enuBase.length - 1 && !truncated; sIdx++) {
    const pA = enuBase[sIdx];
    const pB = enuBase[sIdx + 1];
    const dx = pB.east - pA.east;
    const dy = pB.north - pA.north;
    const segLen = Math.hypot(dx, dy);
    if (segLen < 0.6) continue;

    const tx = dx / segLen;
    const ty = dy / segLen;
    const nx = params.side === 'left' ? -ty : ty;
    const ny = params.side === 'left' ? tx : -tx;
    const inwardHeadingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny)));

    // Insert exterior corner-bisector clearance waypoint between multi-segment wall faces
    if (prevOutNormal && waypoints.length > 0 && waypoints.length < MAX_PLANNED_WAYPOINTS) {
      const bx = prevOutNormal.nx + nx;
      const by = prevOutNormal.ny + ny;
      const bLen = Math.hypot(bx, by);
      const dotN = prevOutNormal.nx * nx + prevOutNormal.ny * ny;
      if (bLen > 0.2 && dotN < 0.96) {
        const lastWp = waypoints[waypoints.length - 1]!;
        const cornerScale = Math.min(1.8, Math.max(1.2, 1 / Math.max(0.5, bLen * 0.5)));
        const cEast = pA.east + (bx / bLen) * standoffM * cornerScale;
        const cNorth = pA.north + (by / bLen) * standoffM * cornerScale;
        const cGeo = enuToWgs84({ east: cEast, north: cNorth, up: 0 }, origin);
        const cornerHeading = normalizeHeadingDeg(radToDeg(Math.atan2(-bx, -by)));
        const idx = waypoints.length;
        waypoints.push({
          id: `facade_corner_${sIdx}`,
          index: idx,
          lng: cGeo.lng,
          lat: cGeo.lat,
          alt: lastWp.alt,
          speedMs,
          useGlobalSpeed: false,
          headingDeg: Number(cornerHeading.toFixed(2)),
          headingMode: 'fixed',
          gimbalPitchDeg: pitchDeg,
          turnMode: 'coordinateTurn',
          useStraightLine: true,
          actions: [],
          passIndex: sIdx,
          label: `Facade Corner ${sIdx}`,
        });
      }
    }
    prevOutNormal = { nx, ny };

    const totalSpan = segLen + extendM * 2;
    const numCols = Math.max(2, Math.min(2000, Math.ceil(totalSpan / horizStepM) + 1));
    const numRows = Math.max(2, Math.min(2000, Math.ceil(wallSlantLen / vertStepM) + 1));

    const segStartIdx = waypoints.length;
    const faceTriggers: SegmentActionTrigger[] = [];

    const pushStation = (
      u: number,
      wallH: number,
      tag: string,
      isFaceStart: boolean,
      isLineStart: boolean,
    ): boolean => {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        return false;
      }

      // True 3D unit outward normal offset from wall point at wallH:
      // Wall surface point: P_wall(wallH) = pA + u*t - ((wallH - bottomH)*tan(θ))*n + wallH*z
      // 3D normal N = (cos(θ)*nx, cos(θ)*ny, sin(θ))
      // Drone station: P_drone = P_wall + d*N => horiz = d*cos(θ) - (wallH - bottomH)*tan(θ), alt = wallH + d*sin(θ)
      const slopeShift = (wallH - bottomH) * tanInc;
      const effOffset = standoffM * cosInc - slopeShift;
      const droneAlt = Math.max(2, wallH + standoffM * sinInc);

      const east = pA.east + tx * u + nx * effOffset;
      const north = pA.north + ty * u + ny * effOffset;
      const geo = enuToWgs84({ east, north, up: 0 }, origin);
      const idx = waypoints.length;

      const actions: WaypointAction[] = [];
      if (isFaceStart || (continuousCapture && isLineStart)) {
        actions.push({
          id: `act_facade_gimbal_${idx}`,
          type: 'gimbalRotate',
          gimbalPitchDeg: pitchDeg,
        });
      }
      if (!continuousCapture) {
        actions.push({
          id: `act_facade_${idx}`,
          type: 'takePhoto',
          payloadLensIndex: lensFormat,
        });
      }

      waypoints.push({
        id: `facade_s${sIdx}_${tag}`,
        index: idx,
        lng: geo.lng,
        lat: geo.lat,
        alt: Number(droneAlt.toFixed(2)),
        speedMs,
        useGlobalSpeed: false,
        headingDeg: Number(inwardHeadingDeg.toFixed(2)),
        headingMode: 'fixed',
        gimbalPitchDeg: pitchDeg,
        turnMode: 'toPointAndStopWithDiscontinuityCurvature',
        useStraightLine: true,
        actions,
        passIndex: sIdx,
        label: `Facade W${sIdx + 1} ${tag}`,
      });
      return true;
    };

    if (continuousCapture) {
      if (isVertical) {
        for (let c = 0; c < numCols && !truncated; c++) {
          const u = (c / (numCols - 1)) * totalSpan - extendM;
          const ascending = c % 2 === 0;
          const hStart = ascending ? bottomH : topH;
          const hEnd = ascending ? topH : bottomH;
          const lineStartIdx = waypoints.length;
          if (!pushStation(u, hStart, `C${c + 1}a`, c === 0, true)) break;
          if (!pushStation(u, hEnd, `C${c + 1}b`, false, false)) break;
          const trig: SegmentActionTrigger = {
            startIndex: lineStartIdx,
            endIndex: waypoints.length - 1,
            triggerType: 'multipleDistance',
            triggerParam: Number(Math.max(1, vertStepM).toFixed(2)),
            action: {
              id: `trig_facade_s${sIdx}_c${c}`,
              type: 'takePhoto',
              payloadLensIndex: lensFormat,
            },
            passIndex: sIdx,
          };
          faceTriggers.push(trig);
          allTriggers.push(trig);
        }
      } else {
        for (let r = 0; r < numRows && !truncated; r++) {
          const h = bottomH + (r / (numRows - 1)) * wallHeight;
          const leftToRight = r % 2 === 0;
          const uStart = leftToRight ? -extendM : totalSpan - extendM;
          const uEnd = leftToRight ? totalSpan - extendM : -extendM;
          const lineStartIdx = waypoints.length;
          if (!pushStation(uStart, h, `L${r + 1}a`, r === 0, true)) break;
          if (!pushStation(uEnd, h, `L${r + 1}b`, false, false)) break;
          const trig: SegmentActionTrigger = {
            startIndex: lineStartIdx,
            endIndex: waypoints.length - 1,
            triggerType: 'multipleDistance',
            triggerParam: Number(Math.max(1, horizStepM).toFixed(2)),
            action: {
              id: `trig_facade_s${sIdx}_r${r}`,
              type: 'takePhoto',
              payloadLensIndex: lensFormat,
            },
            passIndex: sIdx,
          };
          faceTriggers.push(trig);
          allTriggers.push(trig);
        }
      }
    } else {
      if (isVertical) {
        for (let c = 0; c < numCols && !truncated; c++) {
          const ascending = c % 2 === 0;
          for (let rStep = 0; rStep < numRows && !truncated; rStep++) {
            const r = ascending ? rStep : numRows - 1 - rStep;
            const u = (c / (numCols - 1)) * totalSpan - extendM;
            const h = bottomH + (r / (numRows - 1)) * wallHeight;
            pushStation(u, h, `r${r}_c${c}`, c === 0 && rStep === 0, rStep === 0);
          }
        }
      } else {
        for (let r = 0; r < numRows && !truncated; r++) {
          const leftToRight = r % 2 === 0;
          for (let cStep = 0; cStep < numCols && !truncated; cStep++) {
            const c = leftToRight ? cStep : numCols - 1 - cStep;
            const u = (c / (numCols - 1)) * totalSpan - extendM;
            const h = bottomH + (r / (numRows - 1)) * wallHeight;
            pushStation(u, h, `r${r}_c${c}`, r === 0 && cStep === 0, cStep === 0);
          }
        }
      }
    }

    if (waypoints.length > segStartIdx) {
      segments.push({
        startIndex: segStartIdx,
        endIndex: waypoints.length - 1,
        label: `Facade Face ${sIdx + 1}`,
        passIndex: sIdx,
        actionTriggers: faceTriggers.length > 0 ? faceTriggers : undefined,
      });
    }
  }

  if (truncated) {
    warnings.push(
      `Facade mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase standoff distance or reduce overlap.`,
    );
  }

  return { waypoints, segments, actionTriggers: allTriggers, warnings };
}
