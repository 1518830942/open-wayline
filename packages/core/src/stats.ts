import { resolveTakeoffEgm96, sampleElevationEgm96 } from './elevation.js';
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

const finiteOr = (v: number | undefined, fb: number): number => (v !== undefined && Number.isFinite(v) ? v : fb);
const finiteNonNeg = (v: number | undefined, fb = 0): number => (v !== undefined && Number.isFinite(v) ? Math.max(0, v) : fb);
const posFinite = (v: number | undefined, fb: number): number => (v !== undefined && Number.isFinite(v) && v > 0 ? v : fb);
const isPhotoAction = (t: WaypointActionType): boolean =>
  t === 'takePhoto' || t === 'orientedShoot' || t === 'accurateShoot' || t === 'panoShot';

function estimateActionDurationSec(wp: Waypoint): number {
  let total = 0;
  for (const act of wp.actions) {
    if (act.type === 'hover') total += finiteNonNeg(act.hoverTimeSec, 2);
    else if (act.type === 'panoShot') total += 12;
    else if (act.type === 'orientedShoot' || act.type === 'accurateShoot') total += 1.5;
    else if (act.type === 'takePhoto') total += 0.3;
    else if (act.type === 'gimbalRotate' || act.type === 'rotateYaw' || act.type === 'zoom' || act.type === 'focus') total += 0.5;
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

function resolveAreaAlt(ap: AreaMappingParams, fallbackAlt: number, camera: CameraSpec): number {
  return ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
    ? computeAltitudeForGsd(ap.targetGsdCm, camera)
    : Math.max(5, fallbackAlt);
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
  if (waypoints.length === 0) {
    return {
      totalDistanceM: 0, horizontalDistanceM: 0, verticalDistanceM: 0, estimatedDurationSec: 0,
      waypointCount: 0, photoCount: 0, estimatedGsdCm: 0, areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
      minAltitudeM: 0, maxAltitudeM: 0, minAglM: 0, estimatedBatteryPct: 0,
      recommendedBatteries: 1, batterySplitWaypointIndices: [], elevationProfile: [],
    };
  }

  const takeoff = mission.config.takeoffPoint;
  const takeoffEgm96 = resolveTakeoffEgm96(takeoff, elevationGrid);
  const usableSec = Math.max(60, drone.flight.maxFlightTimeMin * 60 * drone.flight.usableBatteryRatio);
  const fullSec = Math.max(60, drone.flight.maxFlightTimeMin * 60);
  const heightMode = mission.config.heightMode;
  const maxAsc = Math.max(1, drone.flight.maxAscentSpeedMs);
  const maxDesc = Math.max(1, drone.flight.maxDescentSpeedMs);
  const transitSpeed = Math.max(1, posFinite(mission.config.transitionalSpeedMs, drone.flight.defaultSpeedMs));

  const firstWp = waypoints[0];
  const firstGnd = isValidWgs84Coord(firstWp.lng, firstWp.lat)
    ? preSampledGround
      ? (Number.isFinite(firstWp.groundAlt) ? firstWp.groundAlt : undefined)
      : sampleElevationEgm96(elevationGrid, firstWp.lng, firstWp.lat)
    : undefined;
  const firstEgm96 = firstWp.egm96Alt ?? resolveEgm96AltScalar(
    finiteOr(firstWp.alt, 0), heightMode, takeoffEgm96, firstGnd ?? takeoffEgm96, getEgm96UndulationM(firstWp.lat, firstWp.lng),
  );
  const approachHoriz = isValidWgs84Coord(takeoff.lng, takeoff.lat) && isValidWgs84Coord(firstWp.lng, firstWp.lat)
    ? haversineDistanceM(takeoff, firstWp) : 0;
  let estimatedDurationSec =
    (approachHoriz > 1 && approachHoriz < 50000
      ? Math.max(0, firstEgm96 - takeoffEgm96, finiteOr(mission.config.takeoffSecurityHeightM, 0)) / maxAsc + approachHoriz / transitSpeed
      : Math.max(0, firstEgm96 - takeoffEgm96) / maxAsc) + estimateActionDurationSec(firstWp);
  let legAccumSec = estimatedDurationSec;

  const elevationProfile: ElevationSample[] = [];
  const batterySplitWaypointIndices: number[] = [];
  let horizDistM = 0, vertDistM = 0, totalDistM = 0, cumDistM = 0, interCount = 0;
  let minAltM = Infinity, maxAltM = -Infinity, minAglM = Infinity;
  const MAX_INTER_SAMPLES = 360;

  const sampleAt = (lng: number, lat: number, alt: number, distM: number, wpIdx?: number): ElevationSample => {
    const wpGnd = wpIdx !== undefined && Number.isFinite(waypoints[wpIdx]?.groundAlt) ? waypoints[wpIdx]!.groundAlt : undefined;
    const gnd = preSampledGround && wpIdx !== undefined
      ? (wpGnd ?? takeoffEgm96)
      : ((isValidWgs84Coord(lng, lat) ? sampleElevationEgm96(elevationGrid, lng, lat) : undefined) ?? wpGnd ?? takeoffEgm96);
    const geoidN = getEgm96UndulationM(lat, lng);
    const flightMsl = resolveEgm96AltScalar(finiteOr(alt, 0), heightMode, takeoffEgm96, gnd, geoidN);
    const aglM = flightMsl - gnd;
    if (flightMsl < minAltM) minAltM = flightMsl;
    if (flightMsl > maxAltM) maxAltM = flightMsl;
    if (aglM < minAglM) minAglM = aglM;
    return {
      distanceM: Math.round(distM * 10) / 10, lng, lat,
      flightAltM: Math.round(flightMsl * 100) / 100,
      flightEllipsoidAltM: Math.round((flightMsl + geoidN) * 100) / 100,
      groundAltM: Math.round(gnd * 100) / 100,
      aglM: Math.round(aglM * 100) / 100,
      waypointIndex: wpIdx,
    };
  };

  elevationProfile.push(sampleAt(firstWp.lng, firstWp.lat, firstWp.alt, 0, 0));
  const hasTriggers = Boolean(actionTriggers && actionTriggers.length > 0);
  const cumDist3d = hasTriggers ? new Float64Array(waypoints.length) : null;
  const cumDurSec = hasTriggers ? new Float64Array(waypoints.length) : null;
  const fallbackSpeed = posFinite(mission.config.globalSpeedMs, drone.flight.defaultSpeedMs);
  const scratch: GeoPoint2D = { lng: 0, lat: 0 };

  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i], b = waypoints[i + 1];
    const validPair = isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat);
    const horiz = validPair ? haversineDistanceM(a, b) : 0;
    const dz = (b.egm96Alt ?? finiteOr(b.alt, 0)) - (a.egm96Alt ?? finiteOr(a.alt, 0));
    const dist3d = Math.hypot(horiz, dz);
    horizDistM += horiz; vertDistM += Math.abs(dz); totalDistM += dist3d;

    const segSpeed = Math.max(0.5, posFinite(a.speedMs, fallbackSpeed));
    if (cumDist3d && cumDurSec) {
      cumDist3d[i + 1] = cumDist3d[i] + dist3d;
      cumDurSec[i + 1] = cumDurSec[i] + dist3d / segSpeed;
    }

    const turnOverhead = b.turnMode === 'coordinateTurn' || b.turnMode === 'toPointAndPassWithContinuityCurvature' ? 0.4 : 1.4;
    const segDur = Math.max(horiz / segSpeed, dz >= 0 ? dz / maxAsc : Math.abs(dz) / maxDesc) + turnOverhead + estimateActionDurationSec(b);
    estimatedDurationSec += segDur;
    legAccumSec += segDur;
    if (legAccumSec >= usableSec) { batterySplitWaypointIndices.push(i + 1); legAccumSec = 0; }

    if (validPair && horiz > 25 && (elevationGrid || interCount < MAX_INTER_SAMPLES)) {
      const steps = Math.min(80, Math.ceil(horiz / 25)), brng = bearingDeg(a, b);
      const aAlt = finiteOr(a.alt, 0), dAlt = finiteOr(b.alt, 0) - aAlt;
      let worstLeg: ElevationSample | null = null;
      for (let s = 1; s < steps; s++) {
        const f = s / steps;
        destinationPointInto(a.lng, a.lat, horiz * f, brng, scratch);
        const prevMinAgl = minAglM;
        const sample = sampleAt(scratch.lng, scratch.lat, aAlt + dAlt * f, cumDistM + dist3d * f);
        if (interCount < MAX_INTER_SAMPLES) { elevationProfile.push(sample); interCount++; }
        else if ((sample.aglM < prevMinAgl || sample.aglM < 15) && (!worstLeg || sample.aglM < worstLeg.aglM)) worstLeg = sample;
      }
      if (worstLeg) elevationProfile.push(worstLeg);
    }

    cumDistM += dist3d;
    elevationProfile.push(sampleAt(b.lng, b.lat, b.alt, cumDistM, i + 1));
  }

  if (mission.config.finishAction === 'goHome') {
    const lastWp = waypoints[waypoints.length - 1];
    const rthH = isValidWgs84Coord(lastWp.lng, lastWp.lat) && isValidWgs84Coord(takeoff.lng, takeoff.lat) ? haversineDistanceM(lastWp, takeoff) : 0;
    estimatedDurationSec += rthH > 1 && rthH < 50000 ? rthH / transitSpeed + 12 : 12;
  }

  let explicitPhotos = 0;
  for (const wp of waypoints) for (const act of wp.actions) if (isPhotoAction(act.type)) explicitPhotos++;

  let photoCount = explicitPhotos;
  if (actionTriggers && actionTriggers.length > 0 && cumDist3d && cumDurSec) {
    for (const trig of actionTriggers) {
      if (!isPhotoAction(trig.action.type)) continue;
      const s = Math.max(0, Math.min(waypoints.length - 1, trig.startIndex));
      const e = Math.max(s, Math.min(waypoints.length - 1, trig.endIndex));
      const span = trig.triggerType === 'multipleDistance' ? cumDist3d[e] - cumDist3d[s] : cumDurSec[e] - cumDurSec[s];
      photoCount += Math.floor(span / Math.max(0.1, posFinite(trig.triggerParam, 10))) + 1;
    }
  } else if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    const ap = mission.areaParams;
    const alt = resolveAreaAlt(ap, posFinite(ap.altitudeM, posFinite(mission.config.globalAltitudeM, 80)), drone.camera);
    photoCount = estimateOverlapPhotos(alt, ap.frontOverlapPct, horizDistM, drone.camera, explicitPhotos);
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    const alt = Math.max(5, posFinite(mission.stripParams.altitudeM, posFinite(mission.config.globalAltitudeM, 80)));
    photoCount = estimateOverlapPhotos(alt, mission.stripParams.frontOverlapPct, horizDistM, drone.camera, explicitPhotos);
  }

  let gsdDistM: number;
  const standoffParam =
    mission.type === 'facade' ? mission.facadeParams?.standoffDistanceM
    : mission.type === 'mappingPrism' || mission.type === 'mappingCylinder' ? mission.solidParams?.standoffDistanceM
    : mission.type === 'surfaceInspect' ? mission.surfaceInspectParams?.standoffDistanceM
    : undefined;
  if (
    (mission.type === 'facade' && mission.facadeParams) ||
    ((mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') && mission.solidParams) ||
    (mission.type === 'surfaceInspect' && mission.surfaceInspectParams)
  ) {
    gsdDistM = Math.max(2, posFinite(standoffParam, 15));
  } else if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    gsdDistM = resolveAreaAlt(mission.areaParams, posFinite(firstWp.alt, posFinite(mission.areaParams.altitudeM, 80)), drone.camera);
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    gsdDistM = Math.max(5, posFinite(mission.stripParams.altitudeM, 80));
  } else {
    let aglSum = 0;
    for (let i = 0; i < elevationProfile.length; i++) aglSum += Math.max(1, elevationProfile[i].aglM);
    gsdDistM = aglSum / Math.max(1, elevationProfile.length);
  }

  const safeDur = finiteNonNeg(estimatedDurationSec);
  return {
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
}
