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
  const tanInc = Math.tan(inclinationRad);

  const frontOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 75),
  );
  const sideOverlap = Math.min(
    95,
    Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70),
  );

  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(1.5, footprint.widthM * (1 - frontOverlap / 100));
  const vertStepM = Math.max(1.5, footprint.heightM * (1 - sideOverlap / 100));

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

  // Use explicit gimbalPitchDeg when specified non-zero; otherwise aim perpendicular (-inclinationDeg)
  const rawPitch =
    Number.isFinite(params.gimbalPitchDeg) && params.gimbalPitchDeg !== 0
      ? params.gimbalPitchDeg
      : -clampedIncDeg;
  const pitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, rawPitch),
  );

  const continuousCapture = !params.hoverAtWaypoints;
  const lensFormat = drone.camera.defaultImageFormat ?? 'wide';

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  const allTriggers: SegmentActionTrigger[] = [];
  let truncated = false;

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

    const totalSpan = segLen + extendM * 2;
    const numCols = Math.max(2, Math.min(2000, Math.ceil(totalSpan / horizStepM) + 1));
    const numRows = Math.max(2, Math.min(2000, Math.ceil(wallHeight / vertStepM) + 1));

    const segStartIdx = waypoints.length;
    const faceTriggers: SegmentActionTrigger[] = [];

    const pushStation = (
      u: number,
      h: number,
      tag: string,
      isFaceStart: boolean,
      isLineStart: boolean,
    ): boolean => {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        return false;
      }

      const slopeShift = (h - bottomH) * tanInc;
      const effOffset = standoffM / cosInc - slopeShift;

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
        alt: Number(h.toFixed(2)),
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
      // Continuous WPML multipleDistance scan lines (2 endpoints per horizontal row or vertical column)
      if (params.scanPattern === 'vertical') {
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
      // Discrete hover-and-shoot grid stations
      if (params.scanPattern === 'vertical') {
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
