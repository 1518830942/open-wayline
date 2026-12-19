import {
  canUseLinearDemStep,
  createDemLegScanResult,
  findDemLegLngShift,
  hasPreparedDemMissionCoverage,
  latToDemV,
  lngToDemU,
  prepareDemGrid,
  resolveTakeoffEgm96,
  samplePreparedDemAtUVOrNaN,
  samplePreparedDemEgm96,
  samplePreparedDemEgm96OrNaN,
  scanPreparedDemLegFastInto,
} from './elevation.js';
import { computeAltitudeForGsd, computeCameraFootprintSize, computeGsdCm } from './fov.js';
import {
  bearingDeg,
  destinationPointInto,
  getEgm96UndulationM,
  haversineDistanceM,
  isValidWgs84Coord,
  polygonAreaSqm,
  resolveEgm96AltScalar,
} from './geodesy.js';
import { MAX_PLANNER_ALTITUDE_M, clamp, finiteOr, posFinite, sanitizeAltitudeM } from './planners/common.js';
import type {
  AreaMappingParams,
  CameraSpec,
  DroneProfile,
  ElevationGrid,
  ElevationSample,
  FlightStats,
  GeoPoint2D,
  Mission,
  SegmentActionTrigger,
  Waypoint,
  WaypointActionType,
} from './types.js';

const MAX_DURATION_SEC = 1e9;
const STATS_COMPILED_TRIGGERS = new WeakMap<FlightStats, boolean>();
export const getStatsHasCompiledTriggers = (stats: FlightStats): boolean | undefined => STATS_COMPILED_TRIGGERS.get(stats);

const finiteNonNeg = (v: number | undefined, fb = 0): number => (v !== undefined && Number.isFinite(v) ? Math.max(0, v) : fb);
const clampDur = (v: number): number => (Number.isNaN(v) || v <= 0 ? 0 : v >= MAX_DURATION_SEC ? MAX_DURATION_SEC : v);
const addDur = (curr: number, delta: number): number => Math.min(MAX_DURATION_SEC, curr + clampDur(delta));
const wrapFastLng = (lng: number): number => (lng > 180 ? lng - 360 : lng < -180 ? lng + 360 : lng);
const isPhotoAction = (t: WaypointActionType): boolean =>
  t === 'takePhoto' || t === 'orientedShoot' || t === 'accurateShoot' || t === 'panoShot';

function estimateActionDurationSec(wp: Waypoint): number {
  let total = 0;
  for (const act of wp.actions) {
    if (act.type === 'hover') total = addDur(total, finiteNonNeg(act.hoverTimeSec, 2));
    else if (act.type === 'panoShot') total = addDur(total, 12);
    else if (act.type === 'orientedShoot' || act.type === 'accurateShoot') total = addDur(total, 1.5);
    else if (act.type === 'takePhoto') total = addDur(total, 0.3);
    else if (act.type === 'gimbalRotate' || act.type === 'rotateYaw' || act.type === 'zoom' || act.type === 'focus') total = addDur(total, 0.5);
    if (total >= MAX_DURATION_SEC) return MAX_DURATION_SEC;
  }
  return total;
}

function polylineLengthM(pts: readonly GeoPoint2D[], closed = false): number {
  const n = pts.length;
  if (n < 2) return 0;
  let len = 0;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    if (isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat)) len += haversineDistanceM(a, b);
  }
  return len;
}

function estimateMissionAreaSqm(mission: Mission): number {
  let raw = 0;
  if (mission.type === 'mapping2d' || mission.type === 'mapping3d') {
    raw = mission.areaParams ? polygonAreaSqm(mission.areaParams.polygon) : 0;
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    raw = polylineLengthM(mission.stripParams.polyline) * (finiteNonNeg(mission.stripParams.leftExtendM) + finiteNonNeg(mission.stripParams.rightExtendM));
  } else if (mission.type === 'facade' && mission.facadeParams) {
    raw = polylineLengthM(mission.facadeParams.baseline) * Math.max(0, finiteOr(mission.facadeParams.topHeightM, 0) - finiteOr(mission.facadeParams.bottomHeightM, 0));
  } else if (mission.type === 'mappingCylinder' && mission.solidParams) {
    raw = 2 * Math.PI * finiteNonNeg(mission.solidParams.radiusM) * Math.max(0, finiteOr(mission.solidParams.topHeightM, 0) - finiteOr(mission.solidParams.bottomHeightM, 0));
  } else if (mission.type === 'mappingPrism' && mission.solidParams?.footprint && mission.solidParams.footprint.length >= 3) {
    raw = polylineLengthM(mission.solidParams.footprint, true) * Math.max(0, finiteOr(mission.solidParams.topHeightM, 0) - finiteOr(mission.solidParams.bottomHeightM, 0));
  } else if (mission.type === 'targetDetection' && mission.patrolParams?.mode === 'area') {
    raw = polygonAreaSqm(mission.patrolParams.polygon);
  }
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function resolveAreaAlt(ap: AreaMappingParams, globalAlt: number | undefined, camera: CameraSpec, fallbackAlt = 80): number {
  const rawAlt = ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
    ? computeAltitudeForGsd(ap.targetGsdCm, camera)
    : sanitizeAltitudeM(ap.altitudeM, globalAlt, fallbackAlt);
  return clamp(Number.isFinite(rawAlt) ? rawAlt : fallbackAlt, 5, MAX_PLANNER_ALTITUDE_M);
}

function estimateOverlapPhotos(
  alt: number, overlapPct: number | undefined, horizDistM: number, camera: CameraSpec, explicit: number,
): number {
  const step = Math.max(2, computeCameraFootprintSize(alt, camera).heightM * (1 - Math.min(95, Math.max(10, finiteOr(overlapPct, 80))) / 100));
  return Math.max(explicit, Math.ceil(horizDistM / step) + 1);
}

export function computeFlightStats(
  mission: Mission,
  waypoints: Waypoint[],
  drone: DroneProfile,
  elevationGrid?: ElevationGrid,
  actionTriggers?: SegmentActionTrigger[],
  preSampledGround = false,
): FlightStats {
  const trackCompiledTriggers = preSampledGround || actionTriggers !== undefined;
  const hasCompiledTriggers = Boolean(actionTriggers && actionTriggers.length > 0);
  if (waypoints.length === 0) {
    const empty: FlightStats = {
      totalDistanceM: 0, horizontalDistanceM: 0, verticalDistanceM: 0, estimatedDurationSec: 0,
      waypointCount: 0, photoCount: 0, estimatedGsdCm: 0, areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
      minAltitudeM: 0, maxAltitudeM: 0, minAglM: 0, estimatedBatteryPct: 0,
      recommendedBatteries: 1, batterySplitWaypointIndices: [], elevationProfile: [],
    };
    if (trackCompiledTriggers) STATS_COMPILED_TRIGGERS.set(empty, hasCompiledTriggers);
    return empty;
  }

  const rawDem = prepareDemGrid(elevationGrid);
  const prepDem = rawDem && hasPreparedDemMissionCoverage(rawDem, waypoints) ? rawDem : null;
  const takeoff = mission.config.takeoffPoint;
  const takeoffEgm96 = resolveTakeoffEgm96(takeoff, elevationGrid);
  const flightMin = posFinite(drone.flight.maxFlightTimeMin, 30);
  const usableRatio = Math.min(1, posFinite(drone.flight.usableBatteryRatio, 0.8));
  const usableSec = Math.max(60, flightMin * 60 * usableRatio);
  const fullSec = Math.max(60, flightMin * 60);
  const heightMode = mission.config.heightMode;
  const isRealTimeSurface = heightMode === 'realTimeFollowSurface';
  const maxAsc = Math.max(1, posFinite(drone.flight.maxAscentSpeedMs, 5));
  const maxDesc = Math.max(1, posFinite(drone.flight.maxDescentSpeedMs, 4));
  const defaultSpeed = posFinite(drone.flight.defaultSpeedMs, 8);
  const transitSpeed = Math.max(1, posFinite(mission.config.transitionalSpeedMs, defaultSpeed));

  const elevationProfile: ElevationSample[] = [];
  const batterySplitWaypointIndices: number[] = [];
  let horizDistM = 0, vertDistM = 0, totalDistM = 0, cumDistM = 0, interCount = 0;
  let minAltM = Infinity, maxAltM = -Infinity, minAglM = Infinity;
  const MAX_INTER_SAMPLES = 360;

  const sampleWpGround = (lng: number, lat: number, wpIdx: number): number | undefined => {
    const wpGnd = Number.isFinite(waypoints[wpIdx]?.groundAlt) ? waypoints[wpIdx]!.groundAlt : undefined;
    if (preSampledGround) return wpGnd;
    return (prepDem && isValidWgs84Coord(lng, lat) ? samplePreparedDemEgm96(prepDem, lng, lat) : undefined) ?? wpGnd;
  };
  const noteAlt = (flightMsl: number): void => {
    if (flightMsl < minAltM) minAltM = flightMsl;
    if (flightMsl > maxAltM) maxAltM = flightMsl;
  };
  const noteExtremes = (flightMsl: number, aglM: number): void => {
    if (flightMsl < minAltM) minAltM = flightMsl;
    if (flightMsl > maxAltM) maxAltM = flightMsl;
    if (aglM < minAglM) minAglM = aglM;
  };
  const makeSample = (
    distM: number, lng: number, lat: number, flightMsl: number, geoidN: number, gnd: number, aglM: number, wpIdx?: number,
  ): ElevationSample => ({
    distanceM: Math.round(distM * 10) / 10, lng, lat,
    flightAltM: Math.round(flightMsl * 100) / 100,
    flightEllipsoidAltM: Math.round((flightMsl + geoidN) * 100) / 100,
    groundAltM: Math.round(gnd * 100) / 100,
    aglM: Math.round(aglM * 100) / 100,
    waypointIndex: wpIdx,
  });

  const firstWp = waypoints[0];
  const firstSampledGnd = sampleWpGround(firstWp.lng, firstWp.lat, 0);
  const firstHasGround = !prepDem || firstSampledGnd !== undefined;
  const firstGnd = firstSampledGnd ?? takeoffEgm96;
  const firstGeoidN = getEgm96UndulationM(firstWp.lat, firstWp.lng);
  let prevMsl = resolveEgm96AltScalar(finiteOr(firstWp.alt, 0), heightMode, takeoffEgm96, firstGnd, firstGeoidN);
  let prevGnd = firstGnd;
  let prevAgl = prevMsl - firstGnd;
  let prevHasGround = firstHasGround;
  if (firstHasGround) {
    noteExtremes(prevMsl, prevAgl);
    elevationProfile.push(makeSample(0, firstWp.lng, firstWp.lat, prevMsl, firstGeoidN, firstGnd, prevAgl, 0));
  } else {
    noteAlt(prevMsl);
  }

  const approachHoriz = isValidWgs84Coord(takeoff.lng, takeoff.lat) && isValidWgs84Coord(firstWp.lng, firstWp.lat)
    ? haversineDistanceM(takeoff, firstWp) : 0;
  const approachDur = approachHoriz > 1 && approachHoriz < 50000
    ? Math.max(0, prevMsl - takeoffEgm96, finiteOr(mission.config.takeoffSecurityHeightM, 0)) / maxAsc + approachHoriz / transitSpeed
    : Math.max(0, prevMsl - takeoffEgm96) / maxAsc;
  let estimatedDurationSec = addDur(addDur(0, approachDur), estimateActionDurationSec(firstWp));
  let legAccumSec = estimatedDurationSec;

  const recordSplits = (wpIdx: number): void => {
    if (!Number.isFinite(legAccumSec) || legAccumSec <= usableSec) return;
    const count = Math.ceil(legAccumSec / usableSec) - 1;
    legAccumSec = Math.max(0, legAccumSec - count * usableSec);
    const toPush = Math.min(count, Math.max(0, 256 - batterySplitWaypointIndices.length));
    for (let k = 0; k < toPush; k++) batterySplitWaypointIndices.push(wpIdx);
  };
  recordSplits(0);

  const demStepM = prepDem ? clamp(prepDem.cellM, 1, 25) : 25;
  const cumDist3d = hasCompiledTriggers ? new Float64Array(waypoints.length) : null;
  const cumDurSec = hasCompiledTriggers ? new Float64Array(waypoints.length) : null;
  const fallbackSpeed = posFinite(mission.config.globalSpeedMs, defaultSpeed);
  const scratch: GeoPoint2D = { lng: 0, lat: 0 };
  const legScan = createDemLegScanResult();

  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i], b = waypoints[i + 1];
    const validPair = isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat);
    const horiz = validPair ? haversineDistanceM(a, b) : 0;
    const bSampledGnd = sampleWpGround(b.lng, b.lat, i + 1);
    const bHasGround = !prepDem || bSampledGnd !== undefined;
    const bGnd = bSampledGnd ?? takeoffEgm96;
    const bGeoidN = getEgm96UndulationM(b.lat, b.lng);
    const bMsl = resolveEgm96AltScalar(finiteOr(b.alt, 0), heightMode, takeoffEgm96, bGnd, bGeoidN);
    const bAgl = bMsl - bGnd;
    const aMsl = prevMsl, aAgl = prevAgl, aGnd = prevGnd, aHasGround = prevHasGround;
    const dz = bMsl - aMsl;
    const dist3d = Math.hypot(horiz, dz);
    horizDistM += horiz; vertDistM += Math.abs(dz); totalDistM += dist3d;

    const segSpeed = Math.max(0.5, a.useGlobalSpeed ? fallbackSpeed : posFinite(a.speedMs, fallbackSpeed));
    if (cumDist3d && cumDurSec) {
      cumDist3d[i + 1] = cumDist3d[i] + dist3d;
      cumDurSec[i + 1] = cumDurSec[i] + dist3d / segSpeed;
    }

    const turnOverhead = b.turnMode === 'coordinateTurn' || b.turnMode === 'toPointAndPassWithContinuityCurvature' ? 0.4 : 1.4;
    const legTravel = Math.max(horiz / segSpeed, dz >= 0 ? dz / maxAsc : Math.abs(dz) / maxDesc) + turnOverhead;
    const actDur = estimateActionDurationSec(b);
    estimatedDurationSec = addDur(addDur(estimatedDurationSec, legTravel), actDur);
    legAccumSec = addDur(legAccumSec, legTravel);
    recordSplits(i);
    legAccumSec = addDur(legAccumSec, actDur);
    recordSplits(i + 1);

    if (validPair && ((prepDem !== null && horiz >= 0.6) || (horiz > 25 && interCount < MAX_INTER_SAMPLES))) {
      const useGreatCircle = !canUseLinearDemStep(a.lat, b.lat, horiz, prepDem ? prepDem.cellM : 25);
      let dLng = b.lng - a.lng;
      if (dLng > 180) dLng -= 360;
      else if (dLng < -180) dLng += 360;
      const dLat = b.lat - a.lat;
      const lngShift = prepDem !== null && !useGreatCircle
        ? findDemLegLngShift(a.lng, a.lat, b.lat, dLng, prepDem)
        : 0;

      if (prepDem === null || useGreatCircle || lngShift !== null) {
        const steps = prepDem !== null
          ? Math.max(2, Math.min(1000, Math.ceil(horiz / demStepM)))
          : Math.min(80, Math.ceil(horiz / 25));
        const brng = useGreatCircle ? bearingDeg(a, b) : 0;
        const aAlt = finiteOr(a.alt, 0), dAlt = finiteOr(b.alt, 0) - aAlt;
        const dMsl = bMsl - aMsl;
        const chartStride = Math.max(1, Math.floor(steps / 40));
        const emitChart = horiz > 25 && interCount < MAX_INTER_SAMPLES;
        const legStartIdx = elevationProfile.length;
        const endMinAgl = aHasGround && bHasGround ? Math.min(aAgl, bAgl) : aHasGround ? aAgl : bHasGround ? bAgl : Infinity;
        let worstAgl = Infinity, worstPushed = false;
        let wF = -1, wLng = 0, wLat = 0, wMsl = 0, wGnd = 0;

        const aLngAligned = a.lng + (lngShift ?? 0);
        const endLngAligned = aLngAligned + dLng;
        const insideDem = prepDem !== null && !useGreatCircle &&
          aLngAligned >= prepDem.minLng && aLngAligned <= prepDem.maxLng &&
          endLngAligned >= prepDem.minLng && endLngAligned <= prepDem.maxLng &&
          a.lat >= prepDem.minLat && a.lat <= prepDem.maxLat &&
          b.lat >= prepDem.minLat && b.lat <= prepDem.maxLat;
        const u0 = insideDem ? lngToDemU(prepDem!, aLngAligned) : 0;
        const dU = insideDem ? lngToDemU(prepDem!, endLngAligned) - u0 : 0;
        const v0 = insideDem ? latToDemV(prepDem!, a.lat) : 0;
        const dV = insideDem ? latToDemV(prepDem!, b.lat) - v0 : 0;
        const invSteps = 1 / steps;

        if (insideDem && !prepDem!.isWgs84 && !emitChart) {
          scanPreparedDemLegFastInto(
            prepDem!, u0, dU, v0, dV, steps, isRealTimeSurface,
            isRealTimeSurface ? aAlt : aMsl, isRealTimeSurface ? dAlt : dMsl, legScan,
          );
          if (legScan.hasSample) {
            if (legScan.minMsl < minAltM) minAltM = legScan.minMsl;
            if (legScan.maxMsl > maxAltM) maxAltM = legScan.maxMsl;
            if (legScan.minAgl < minAglM) minAglM = legScan.minAgl;
            worstAgl = legScan.minAgl;
            wF = legScan.minAglStep * invSteps;
            wMsl = legScan.minAglMsl;
            wGnd = legScan.minAglGnd;
          }
        } else {
          for (let s = 1; s < steps; s++) {
            const f = s * invSteps;
            let gnd: number;
            let sLng = 0, sLat = 0;
            if (insideDem) {
              const raw = samplePreparedDemAtUVOrNaN(prepDem!, u0 + dU * f, v0 + dV * f);
              if (Number.isNaN(raw)) continue;
              if (prepDem!.isWgs84) {
                sLng = wrapFastLng(a.lng + dLng * f);
                sLat = a.lat + dLat * f;
                gnd = raw - getEgm96UndulationM(sLat, sLng);
              } else {
                gnd = raw;
              }
            } else {
              if (useGreatCircle) {
                destinationPointInto(a.lng, a.lat, horiz * f, brng, scratch);
                sLng = scratch.lng; sLat = scratch.lat;
              } else {
                sLng = wrapFastLng(a.lng + dLng * f);
                sLat = a.lat + dLat * f;
              }
              if (prepDem !== null) {
                gnd = samplePreparedDemEgm96OrNaN(prepDem, sLng, sLat);
                if (Number.isNaN(gnd)) continue;
              } else {
                gnd = aGnd + (bGnd - aGnd) * f;
              }
            }

            const flightMsl = isRealTimeSurface ? gnd + aAlt + dAlt * f : aMsl + dMsl * f;
            const aglM = flightMsl - gnd;
            if (flightMsl < minAltM) minAltM = flightMsl;
            if (flightMsl > maxAltM) maxAltM = flightMsl;
            if (aglM < minAglM) minAglM = aglM;

            const pushChart = emitChart && interCount < MAX_INTER_SAMPLES && s % chartStride === 0;
            if (pushChart) {
              if (insideDem && !prepDem!.isWgs84) {
                sLng = wrapFastLng(a.lng + dLng * f);
                sLat = a.lat + dLat * f;
              }
              elevationProfile.push(
                makeSample(cumDistM + dist3d * f, sLng, sLat, flightMsl, getEgm96UndulationM(sLat, sLng), gnd, aglM),
              );
              interCount++;
            }
            if (aglM < worstAgl) {
              worstAgl = aglM;
              worstPushed = pushChart;
              if (!pushChart) {
                wF = f; wMsl = flightMsl; wGnd = gnd;
                if (!insideDem) { wLng = sLng; wLat = sLat; }
              }
            }
          }
        }
        if (!worstPushed && worstAgl < Infinity && (worstAgl < endMinAgl - 0.5 || worstAgl < 15)) {
          if (insideDem) {
            wLng = wrapFastLng(a.lng + dLng * wF);
            wLat = a.lat + dLat * wF;
          }
          const worstSample = makeSample(cumDistM + dist3d * wF, wLng, wLat, wMsl, getEgm96UndulationM(wLat, wLng), wGnd, worstAgl);
          let insertPos = elevationProfile.length;
          while (insertPos > legStartIdx && elevationProfile[insertPos - 1].distanceM > worstSample.distanceM) insertPos--;
          if (insertPos === elevationProfile.length) elevationProfile.push(worstSample);
          else elevationProfile.splice(insertPos, 0, worstSample);
        }
      }
    }

    cumDistM += dist3d;
    if (bHasGround) {
      noteExtremes(bMsl, bAgl);
      elevationProfile.push(makeSample(cumDistM, b.lng, b.lat, bMsl, bGeoidN, bGnd, bAgl, i + 1));
    } else {
      noteAlt(bMsl);
    }
    prevMsl = bMsl;
    prevGnd = bGnd;
    prevAgl = bAgl;
    prevHasGround = bHasGround;
  }

  if (mission.config.finishAction === 'goHome') {
    const lastWp = waypoints[waypoints.length - 1];
    const rthH = isValidWgs84Coord(lastWp.lng, lastWp.lat) && isValidWgs84Coord(takeoff.lng, takeoff.lat) ? haversineDistanceM(lastWp, takeoff) : 0;
    const rthDur = rthH > 1 && rthH < 50000 ? rthH / transitSpeed + 12 : 12;
    estimatedDurationSec = addDur(estimatedDurationSec, rthDur);
    legAccumSec = addDur(legAccumSec, rthDur);
    recordSplits(waypoints.length - 1);
  }

  let explicitPhotos = 0;
  for (const wp of waypoints) for (const act of wp.actions) if (isPhotoAction(act.type)) explicitPhotos++;

  let photoCount = explicitPhotos;
  if (actionTriggers && actionTriggers.length > 0 && cumDist3d && cumDurSec) {
    for (const trig of actionTriggers) {
      if (!trig?.action || !isPhotoAction(trig.action.type)) continue;
      if (!Number.isInteger(trig.startIndex) || !Number.isInteger(trig.endIndex)) continue;
      const s = Math.max(0, Math.min(waypoints.length - 1, trig.startIndex));
      const e = Math.max(s, Math.min(waypoints.length - 1, trig.endIndex));
      const span = trig.triggerType === 'multipleDistance' ? cumDist3d[e] - cumDist3d[s] : cumDurSec[e] - cumDurSec[s];
      if (!Number.isFinite(span) || span < 0) continue;
      photoCount += Math.floor(span / Math.max(0.1, posFinite(trig.triggerParam, 10))) + 1;
    }
  } else if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    const alt = resolveAreaAlt(mission.areaParams, mission.config.globalAltitudeM, drone.camera, 80);
    photoCount = estimateOverlapPhotos(alt, mission.areaParams.frontOverlapPct, horizDistM, drone.camera, explicitPhotos);
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    const alt = sanitizeAltitudeM(mission.stripParams.altitudeM, mission.config.globalAltitudeM, 80);
    photoCount = estimateOverlapPhotos(alt, mission.stripParams.frontOverlapPct, horizDistM, drone.camera, explicitPhotos);
  }

  let gsdDistM: number;
  if (mission.type === 'facade' && mission.facadeParams) {
    gsdDistM = clamp(posFinite(mission.facadeParams.standoffDistanceM, 15), 3, MAX_PLANNER_ALTITUDE_M);
  } else if ((mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') && mission.solidParams) {
    gsdDistM = clamp(posFinite(mission.solidParams.standoffDistanceM, 15), 3, MAX_PLANNER_ALTITUDE_M);
  } else if (mission.type === 'surfaceInspect' && mission.surfaceInspectParams) {
    const sp = mission.surfaceInspectParams;
    gsdDistM = clamp(Math.max(3, posFinite(sp.minClearanceM, 3), posFinite(sp.standoffDistanceM, 12)), 3, MAX_PLANNER_ALTITUDE_M);
  } else if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    gsdDistM = resolveAreaAlt(mission.areaParams, mission.config.globalAltitudeM, drone.camera, posFinite(firstWp.alt, 80));
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    gsdDistM = sanitizeAltitudeM(mission.stripParams.altitudeM, mission.config.globalAltitudeM, 80);
  } else if (elevationProfile.length > 0) {
    let aglSum = 0;
    for (let i = 0; i < elevationProfile.length; i++) aglSum += Math.max(1, elevationProfile[i].aglM);
    gsdDistM = aglSum / elevationProfile.length;
  } else {
    gsdDistM = posFinite(mission.config.globalAltitudeM, 50);
  }

  const safeDur = clampDur(estimatedDurationSec);
  const result: FlightStats = {
    totalDistanceM: Number(finiteNonNeg(totalDistM).toFixed(1)),
    horizontalDistanceM: Number(finiteNonNeg(horizDistM).toFixed(1)),
    verticalDistanceM: Number(finiteNonNeg(vertDistM).toFixed(1)),
    estimatedDurationSec: Number(safeDur.toFixed(1)),
    waypointCount: waypoints.length,
    photoCount,
    estimatedGsdCm: Number(finiteNonNeg(computeGsdCm(gsdDistM, drone.camera)).toFixed(2)),
    areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
    minAltitudeM: Number((Number.isFinite(minAltM) ? minAltM : 0).toFixed(2)),
    maxAltitudeM: Number((Number.isFinite(maxAltM) ? maxAltM : 0).toFixed(2)),
    minAglM: Number((Number.isFinite(minAglM) ? minAglM : 0).toFixed(2)),
    estimatedBatteryPct: Number(finiteNonNeg((safeDur / fullSec) * 100).toFixed(1)),
    recommendedBatteries: Math.max(1, Math.ceil(safeDur / usableSec)),
    batterySplitWaypointIndices,
    elevationProfile,
  };
  if (trackCompiledTriggers) STATS_COMPILED_TRIGGERS.set(result, hasCompiledTriggers);
  return result;
}
