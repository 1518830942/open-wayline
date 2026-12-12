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
  WaylineSegment,
  Waypoint,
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
    return { waypoints: [], segments: [], warnings };
  }

  const standoffM = Math.max(3, Number.isFinite(params.standoffDistanceM) ? params.standoffDistanceM : 15);
  const bottomH = Number.isFinite(params.bottomHeightM) ? params.bottomHeightM : 10;
  const topH = Math.max(bottomH + 2, Number.isFinite(params.topHeightM) ? params.topHeightM : bottomH + 20);
  const wallHeight = topH - bottomH;
  const clampedIncDeg = Math.max(
    -45,
    Math.min(60, Number.isFinite(params.inclinationDeg) ? params.inclinationDeg : 0),
  );
  const inclinationRad = degToRad(clampedIncDeg);
  const cosInc = Math.max(0.2, Math.cos(inclinationRad));
  const tanInc = Math.tan(inclinationRad);

  const frontOverlap = Math.min(95, Math.max(10, Number.isFinite(params.frontOverlapPct) ? params.frontOverlapPct : 75));
  const sideOverlap = Math.min(95, Math.max(10, Number.isFinite(params.sideOverlapPct) ? params.sideOverlapPct : 70));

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
  const extendM = Math.max(0, Number.isFinite(params.extendEndsM) ? (params.extendEndsM ?? 0) : 0);

  const rawPitch = Number.isFinite(params.gimbalPitchDeg) ? params.gimbalPitchDeg : 0;
  const pitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, rawPitch),
  );

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];
  let truncated = false;

  for (let sIdx = 0; sIdx < enuBase.length - 1 && !truncated; sIdx++) {
    const pA = enuBase[sIdx];
    const pB = enuBase[sIdx + 1];
    const dx = pB.east - pA.east;
    const dy = pB.north - pA.north;
    const segLen = Math.hypot(dx, dy);
    if (segLen < 0.5) continue;

    // Unit tangent along baseline
    const tx = dx / segLen;
    const ty = dy / segLen;

    // Outward unit normal depending on side ('left' = (-ty, tx), 'right' = (ty, -tx))
    const nx = params.side === 'left' ? -ty : ty;
    const ny = params.side === 'left' ? tx : -tx;

    // Camera looks directly back into the wall: inward direction = (-nx, -ny)
    const inwardHeadingDeg = normalizeHeadingDeg(radToDeg(Math.atan2(-nx, -ny)));

    const totalSpan = segLen + extendM * 2;
    const numCols = Math.max(2, Math.min(2000, Math.ceil(totalSpan / horizStepM) + 1));
    const numRows = Math.max(2, Math.min(2000, Math.ceil(wallHeight / vertStepM) + 1));

    const segStartIdx = waypoints.length;

    const pushStation = (colIdx: number, rowIdx: number): boolean => {
      if (waypoints.length >= MAX_PLANNED_WAYPOINTS) {
        truncated = true;
        return false;
      }
      const u = (colIdx / (numCols - 1)) * totalSpan - extendM;
      const h = bottomH + (rowIdx / (numRows - 1)) * wallHeight;

      // Positive inclinationDeg = wall tilts backward away from drone (-n direction),
      // so the flight plane moves inward (-n) as height increases.
      // Negative inclinationDeg = wall overhangs toward drone (+n direction),
      // so the flight plane moves outward (+n) to maintain constant perpendicular clearance.
      const slopeShift = (h - bottomH) * tanInc;
      const effOffset = standoffM / cosInc - slopeShift;

      const east = pA.east + tx * u + nx * effOffset;
      const north = pA.north + ty * u + ny * effOffset;
      const geo = enuToWgs84({ east, north, up: 0 }, origin);
      const idx = waypoints.length;

      waypoints.push({
        id: `facade_s${sIdx}_r${rowIdx}_c${colIdx}`,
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
        actions: [
          {
            id: `act_facade_${idx}`,
            type: 'takePhoto',
          },
        ],
        passIndex: sIdx,
        label: `Facade W${sIdx + 1} L${rowIdx + 1}`,
      });
      return true;
    };

    if (params.scanPattern === 'vertical') {
      for (let c = 0; c < numCols && !truncated; c++) {
        const ascending = c % 2 === 0;
        for (let rStep = 0; rStep < numRows && !truncated; rStep++) {
          const r = ascending ? rStep : numRows - 1 - rStep;
          pushStation(c, r);
        }
      }
    } else {
      for (let r = 0; r < numRows && !truncated; r++) {
        const leftToRight = r % 2 === 0;
        for (let cStep = 0; cStep < numCols && !truncated; cStep++) {
          const c = leftToRight ? cStep : numCols - 1 - cStep;
          pushStation(c, r);
        }
      }
    }

    if (waypoints.length > segStartIdx) {
      segments.push({
        startIndex: segStartIdx,
        endIndex: waypoints.length - 1,
        label: `Facade Face ${sIdx + 1}`,
        passIndex: sIdx,
      });
    }
  }

  if (truncated) {
    warnings.push(
      `Facade mission exceeded the ${MAX_PLANNED_WAYPOINTS}-waypoint limit and was truncated. Increase standoff distance or reduce overlap.`,
    );
  }

  return { waypoints, segments, warnings };
}
