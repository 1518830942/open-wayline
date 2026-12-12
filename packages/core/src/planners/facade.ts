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
import type { PlannerOutput } from './waypoint.js';

export function planFacadeMission(
  mission: Mission,
  drone: DroneProfile,
): PlannerOutput {
  const warnings: string[] = [];
  const params: FacadeParams | undefined = mission.facadeParams;
  if (!params || params.baseline.length < 2) {
    warnings.push('Facade mission requires a baseline with at least 2 points.');
    return { waypoints: [], segments: [], warnings };
  }

  const standoffM = Math.max(3, params.standoffDistanceM);
  const bottomH = params.bottomHeightM;
  const topH = Math.max(bottomH + 2, params.topHeightM);
  const wallHeight = topH - bottomH;
  const inclinationRad = degToRad(Math.max(-45, Math.min(60, params.inclinationDeg || 0)));

  const frontOverlap = Math.min(95, Math.max(10, params.frontOverlapPct));
  const sideOverlap = Math.min(95, Math.max(10, params.sideOverlapPct));

  const footprint = computeCameraFootprintSize(standoffM, drone.camera);
  const horizStepM = Math.max(1.5, footprint.widthM * (1 - frontOverlap / 100));
  const vertStepM = Math.max(1.5, footprint.heightM * (1 - sideOverlap / 100));

  const origin: GeoPoint3D = {
    lng: params.baseline[0].lng,
    lat: params.baseline[0].lat,
    alt: 0,
  };
  const enuBase = params.baseline.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const speedMs = Math.min(
    mission.config.globalSpeedMs || drone.flight.defaultSpeedMs,
    6,
  );
  const extendM = Math.max(0, params.extendEndsM ?? 0);

  // Camera pitch perpendicular to inclined wall unless explicitly overridden
  const pitchDeg = Math.max(
    drone.gimbal.minPitchDeg,
    Math.min(drone.gimbal.maxPitchDeg, params.gimbalPitchDeg),
  );

  const waypoints: Waypoint[] = [];
  const segments: WaylineSegment[] = [];

  for (let sIdx = 0; sIdx < enuBase.length - 1; sIdx++) {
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
    const numCols = Math.max(2, Math.ceil(totalSpan / horizStepM) + 1);
    const numRows = Math.max(2, Math.ceil(wallHeight / vertStepM) + 1);

    const segStartIdx = waypoints.length;

    const pushStation = (colIdx: number, rowIdx: number) => {
      const u = (colIdx / (numCols - 1)) * totalSpan - extendM;
      const h = bottomH + (rowIdx / (numRows - 1)) * wallHeight;
      // If wall tilts backward by inclinationRad, shift flight plane along normal
      const slopeShift = (h - bottomH) * Math.tan(inclinationRad);
      const effOffset = standoffM + slopeShift;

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
    };

    if (params.scanPattern === 'vertical') {
      for (let c = 0; c < numCols; c++) {
        const ascending = c % 2 === 0;
        for (let rStep = 0; rStep < numRows; rStep++) {
          const r = ascending ? rStep : numRows - 1 - rStep;
          pushStation(c, r);
        }
      }
    } else {
      for (let r = 0; r < numRows; r++) {
        const leftToRight = r % 2 === 0;
        for (let cStep = 0; cStep < numCols; cStep++) {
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

  return { waypoints, segments, warnings };
}
