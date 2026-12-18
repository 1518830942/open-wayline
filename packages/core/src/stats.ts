import { sampleElevationEgm96 } from './elevation.js';
import {
  computeAltitudeForGsd,
  computeCameraFootprintSize,
  computeGsdCm,
} from './fov.js';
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
  DroneProfile,
  ElevationGrid,
  ElevationSample,
  FlightStats,
  GeoPoint2D,
  Mission,
  SegmentActionTrigger,
  Waypoint,
} from './types.js';

function finiteOr(val: number | undefined, fallback: number): number {
  return val !== undefined && Number.isFinite(val) ? val : fallback;
}

function finiteNonNeg(val: number | undefined, fallback = 0): number {
  return val !== undefined && Number.isFinite(val) ? Math.max(0, val) : fallback;
}

function estimateActionDurationSec(wp: Waypoint): number {
  let total = 0;
  for (const act of wp.actions) {
    switch (act.type) {
      case 'hover':
        total += finiteNonNeg(act.hoverTimeSec, 2);
        break;
      case 'panoShot':
        total += 12;
        break;
      case 'orientedShoot':
      case 'accurateShoot':
        total += 1.5;
        break;
      case 'takePhoto':
        total += 0.3;
        break;
      case 'gimbalRotate':
      case 'rotateYaw':
      case 'zoom':
      case 'focus':
        total += 0.5;
        break;
      default:
        break;
    }
  }
  return total;
}

function countExplicitPhotoActions(waypoints: Waypoint[]): number {
  let count = 0;
  for (const wp of waypoints) {
    for (const act of wp.actions) {
      if (
        act.type === 'takePhoto' ||
        act.type === 'orientedShoot' ||
        act.type === 'accurateShoot' ||
        act.type === 'panoShot'
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function estimateMissionAreaSqm(mission: Mission): number {
  let rawArea = 0;
  switch (mission.type) {
    case 'mapping2d':
    case 'mapping3d':
      rawArea = mission.areaParams ? polygonAreaSqm(mission.areaParams.polygon) : 0;
      break;
    case 'mappingStrip': {
      const sp = mission.stripParams;
      if (!sp || sp.polyline.length < 2) return 0;
      let len = 0;
      for (let i = 0; i < sp.polyline.length - 1; i++) {
        const a = sp.polyline[i];
        const b = sp.polyline[i + 1];
        if (isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat)) {
          len += haversineDistanceM(a, b);
        }
      }
      rawArea = len * (finiteNonNeg(sp.leftExtendM) + finiteNonNeg(sp.rightExtendM));
      break;
    }
    case 'facade': {
      const fp = mission.facadeParams;
      if (!fp || fp.baseline.length < 2) return 0;
      let len = 0;
      for (let i = 0; i < fp.baseline.length - 1; i++) {
        const a = fp.baseline[i];
        const b = fp.baseline[i + 1];
        if (isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat)) {
          len += haversineDistanceM(a, b);
        }
      }
      rawArea =
        len *
        Math.max(0, finiteOr(fp.topHeightM, 0) - finiteOr(fp.bottomHeightM, 0));
      break;
    }
    case 'mappingCylinder': {
      const cp = mission.solidParams;
      if (!cp) return 0;
      rawArea =
        2 *
        Math.PI *
        finiteNonNeg(cp.radiusM) *
        Math.max(0, finiteOr(cp.topHeightM, 0) - finiteOr(cp.bottomHeightM, 0));
      break;
    }
    case 'mappingPrism': {
      const pp = mission.solidParams;
      if (!pp || !pp.footprint || pp.footprint.length < 3) return 0;
      let perim = 0;
      for (let i = 0; i < pp.footprint.length; i++) {
        const a = pp.footprint[i];
        const b = pp.footprint[(i + 1) % pp.footprint.length];
        if (isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat)) {
          perim += haversineDistanceM(a, b);
        }
      }
      rawArea =
        perim *
        Math.max(0, finiteOr(pp.topHeightM, 0) - finiteOr(pp.bottomHeightM, 0));
      break;
    }
    case 'targetDetection':
      rawArea =
        mission.patrolParams?.mode === 'area'
          ? polygonAreaSqm(mission.patrolParams.polygon)
          : 0;
      break;
    default:
      return 0;
  }
  return Number.isFinite(rawArea) && rawArea >= 0 ? rawArea : 0;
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
      totalDistanceM: 0,
      horizontalDistanceM: 0,
      verticalDistanceM: 0,
      estimatedDurationSec: 0,
      waypointCount: 0,
      photoCount: 0,
      estimatedGsdCm: 0,
      areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
      minAltitudeM: 0,
      maxAltitudeM: 0,
      minAglM: 0,
      estimatedBatteryPct: 0,
      recommendedBatteries: 1,
      batterySplitWaypointIndices: [],
      elevationProfile: [],
    };
  }

  const takeoff = mission.config.takeoffPoint;
  const takeoffGround = isValidWgs84Coord(takeoff.lng, takeoff.lat)
    ? sampleElevationEgm96(elevationGrid, takeoff.lng, takeoff.lat)
    : undefined;
  const takeoffEgm96 =
    Number.isFinite(takeoff.alt) && takeoff.alt !== 0
      ? takeoff.alt
      : (takeoffGround ?? 0);

  const usableFlightSec = Math.max(
    60,
    drone.flight.maxFlightTimeMin * 60 * drone.flight.usableBatteryRatio,
  );
  const fullFlightSec = Math.max(60, drone.flight.maxFlightTimeMin * 60);

  let horizontalDistanceM = 0;
  let verticalDistanceM = 0;
  let totalDistanceM = 0;
  let estimatedDurationSec = 0;
  let legAccumulatorSec = 0;
  const batterySplitWaypointIndices: number[] = [];

  const heightMode = mission.config.heightMode;
  const firstWp = waypoints[0];
  const firstGround =
    preSampledGround && isValidWgs84Coord(firstWp.lng, firstWp.lat)
      ? Number.isFinite(firstWp.groundAlt)
        ? firstWp.groundAlt
        : undefined
      : isValidWgs84Coord(firstWp.lng, firstWp.lat)
        ? sampleElevationEgm96(elevationGrid, firstWp.lng, firstWp.lat)
        : undefined;
  const firstGeoidN = getEgm96UndulationM(firstWp.lat, firstWp.lng);
  const firstResolvedEgm96 = resolveEgm96AltScalar(
    Number.isFinite(firstWp.alt) ? firstWp.alt : 0,
    heightMode,
    takeoffEgm96,
    firstGround ?? takeoffEgm96,
    firstGeoidN,
  );
  const firstEgm96 = firstWp.egm96Alt ?? firstResolvedEgm96;
  // Relative vertical climb above takeoff elevation (fixes high-altitude EGM96/WGS84 fake sea-level climb, C-12)
  const relativeTakeoffClimbM = Math.max(
    0,
    firstEgm96 - takeoffEgm96,
    Number.isFinite(mission.config.takeoffSecurityHeightM)
      ? mission.config.takeoffSecurityHeightM
      : 0,
  );

  const approachHoriz =
    isValidWgs84Coord(takeoff.lng, takeoff.lat) &&
    isValidWgs84Coord(firstWp.lng, firstWp.lat)
      ? haversineDistanceM(takeoff, firstWp)
      : 0;
  const transitSpeed = Math.max(
    1,
    Number.isFinite(mission.config.transitionalSpeedMs) &&
      mission.config.transitionalSpeedMs > 0
      ? mission.config.transitionalSpeedMs
      : drone.flight.defaultSpeedMs,
  );
  if (approachHoriz > 1 && approachHoriz < 50000) {
    const approachTime =
      relativeTakeoffClimbM / Math.max(1, drone.flight.maxAscentSpeedMs) +
      approachHoriz / transitSpeed;
    estimatedDurationSec += approachTime;
    legAccumulatorSec += approachTime;
  } else {
    const climbTime =
      Math.max(0, firstEgm96 - takeoffEgm96) /
      Math.max(1, drone.flight.maxAscentSpeedMs);
    estimatedDurationSec += climbTime;
    legAccumulatorSec += climbTime;
  }

  const elevationProfile: ElevationSample[] = [];
  let minAltitudeM = Infinity;
  let maxAltitudeM = -Infinity;
  let minAglM = Infinity;
  let cumulativeDistM = 0;
  let intermediateProfileCount = 0;
  const MAX_INTERMEDIATE_CHART_SAMPLES = 360;

  /**
   * Computes a consistent MSL-aligned elevation sample where:
   * - `groundAltM` is EGM96 MSL terrain elevation
   * - `flightAltM` is EGM96 MSL flight elevation (= groundAltM + aglM),
   *   so flight curve and ground curve share the EXACT same vertical datum (UX-04)
   * - `aglM` is true clearance above local terrain
   */
  const computeSampleAt = (
    lng: number,
    lat: number,
    alt: number,
    distM: number,
    waypointIndex?: number,
  ): ElevationSample => {
    const safeAlt = Number.isFinite(alt) ? alt : 0;
    const wpGround =
      waypointIndex !== undefined &&
      Number.isFinite(waypoints[waypointIndex]?.groundAlt)
        ? waypoints[waypointIndex]!.groundAlt
        : undefined;
    const groundEgm96 =
      preSampledGround && waypointIndex !== undefined
        ? (wpGround ?? takeoffEgm96)
        : ((isValidWgs84Coord(lng, lat)
            ? sampleElevationEgm96(elevationGrid, lng, lat)
            : undefined) ??
          wpGround ??
          takeoffEgm96);
    const geoidN = getEgm96UndulationM(lat, lng);
    const flightMsl = resolveEgm96AltScalar(
      safeAlt,
      heightMode,
      takeoffEgm96,
      groundEgm96,
      geoidN,
    );
    const flightWgs84 = flightMsl + geoidN;
    const aglM = flightMsl - groundEgm96;
    if (flightMsl < minAltitudeM) minAltitudeM = flightMsl;
    if (flightMsl > maxAltitudeM) maxAltitudeM = flightMsl;
    if (aglM < minAglM) minAglM = aglM;

    return {
      distanceM: Math.round(distM * 10) / 10,
      lng,
      lat,
      flightAltM: Math.round(flightMsl * 100) / 100,
      flightEllipsoidAltM: Math.round(flightWgs84 * 100) / 100,
      groundAltM: Math.round(groundEgm96 * 100) / 100,
      aglM: Math.round(aglM * 100) / 100,
      waypointIndex,
    };
  };

  elevationProfile.push(
    computeSampleAt(firstWp.lng, firstWp.lat, firstWp.alt, 0, 0),
  );
  const firstActSec = estimateActionDurationSec(firstWp);
  estimatedDurationSec += firstActSec;
  legAccumulatorSec += firstActSec;

  const profileSampleStepM = 25;
  const hasActionTriggers = Boolean(actionTriggers && actionTriggers.length > 0);
  const cumTriggerDist3d = hasActionTriggers
    ? new Float64Array(waypoints.length)
    : null;
  const cumTriggerDurSec = hasActionTriggers
    ? new Float64Array(waypoints.length)
    : null;
  const fallbackGlobalTriggerSpeed =
    Number.isFinite(mission.config.globalSpeedMs) &&
    mission.config.globalSpeedMs > 0
      ? mission.config.globalSpeedMs
      : drone.flight.defaultSpeedMs;

  const scratchPt: GeoPoint2D = { lng: 0, lat: 0 };

  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const validPair =
      isValidWgs84Coord(a.lng, a.lat) && isValidWgs84Coord(b.lng, b.lat);
    const horiz = validPair ? haversineDistanceM(a, b) : 0;
    const aEgm = a.egm96Alt ?? (Number.isFinite(a.alt) ? a.alt : 0);
    const bEgm = b.egm96Alt ?? (Number.isFinite(b.alt) ? b.alt : 0);
    const dz = bEgm - aEgm;
    const dist3d = Math.hypot(horiz, dz);

    horizontalDistanceM += horiz;
    verticalDistanceM += Math.abs(dz);
    totalDistanceM += dist3d;

    if (cumTriggerDist3d && cumTriggerDurSec) {
      const trigRawSpd =
        Number.isFinite(a.speedMs) && a.speedMs! > 0
          ? a.speedMs!
          : fallbackGlobalTriggerSpeed;
      const trigSpd = Math.max(0.5, trigRawSpd);
      cumTriggerDist3d[i + 1] = cumTriggerDist3d[i] + dist3d;
      cumTriggerDurSec[i + 1] = cumTriggerDurSec[i] + dist3d / trigSpd;
    }

    const rawSpeed =
      a.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
    const segSpeed =
      Number.isFinite(rawSpeed) && rawSpeed > 0
        ? Math.max(0.5, rawSpeed)
        : Math.max(0.5, drone.flight.defaultSpeedMs);
    const horizTime = horiz / segSpeed;
    const vertTime =
      dz >= 0
        ? dz / Math.max(1, drone.flight.maxAscentSpeedMs)
        : Math.abs(dz) / Math.max(1, drone.flight.maxDescentSpeedMs);
    const turnOverhead =
      b.turnMode === 'coordinateTurn' ||
      b.turnMode === 'toPointAndPassWithContinuityCurvature'
        ? 0.4
        : 1.4;
    const actTime = estimateActionDurationSec(b);
    const segDuration = Math.max(horizTime, vertTime) + turnOverhead + actTime;

    estimatedDurationSec += segDuration;
    legAccumulatorSec += segDuration;

    if (legAccumulatorSec >= usableFlightSec) {
      batterySplitWaypointIndices.push(i + 1);
      legAccumulatorSec = 0;
    }

    // Always sample every segment against DEM (independent of UI chart cap!) so minAglM
    // and critical low-clearance peaks are NEVER missed even on >300-waypoint missions (C-03).
    if (validPair && horiz > profileSampleStepM && (elevationGrid || intermediateProfileCount < MAX_INTERMEDIATE_CHART_SAMPLES)) {
      const steps = Math.min(80, Math.ceil(horiz / profileSampleStepM));
      const brng = bearingDeg(a, b);
      let worstLegSample: ElevationSample | null = null;

      const aSafeAlt = Number.isFinite(a.alt) ? a.alt : 0;
      const dSafeAlt = (Number.isFinite(b.alt) ? b.alt : 0) - aSafeAlt;

      for (let s = 1; s < steps; s++) {
        const frac = s / steps;
        destinationPointInto(a.lng, a.lat, horiz * frac, brng, scratchPt);
        const interpAlt = aSafeAlt + dSafeAlt * frac;
        const prevMinAgl = minAglM;
        const sample = computeSampleAt(
          scratchPt.lng,
          scratchPt.lat,
          interpAlt,
          cumulativeDistM + dist3d * frac,
        );

        if (intermediateProfileCount < MAX_INTERMEDIATE_CHART_SAMPLES) {
          elevationProfile.push(sample);
          intermediateProfileCount++;
        } else if (
          sample.aglM < prevMinAgl ||
          sample.aglM < 15
        ) {
          if (!worstLegSample || sample.aglM < worstLegSample.aglM) {
            worstLegSample = sample;
          }
        }
      }

      // Preserve the worst low-clearance peak on long missions beyond chart budget
      if (worstLegSample) {
        elevationProfile.push(worstLegSample);
      }
    }

    cumulativeDistM += dist3d;
    elevationProfile.push(
      computeSampleAt(b.lng, b.lat, b.alt, cumulativeDistM, i + 1),
    );
  }

  // RTH return transit estimate
  if (mission.config.finishAction === 'goHome') {
    const lastWp = waypoints[waypoints.length - 1];
    const rthHoriz =
      isValidWgs84Coord(lastWp.lng, lastWp.lat) &&
      isValidWgs84Coord(takeoff.lng, takeoff.lat)
        ? haversineDistanceM(lastWp, takeoff)
        : 0;
    if (rthHoriz > 1 && rthHoriz < 50000) {
      estimatedDurationSec += rthHoriz / transitSpeed + 12;
    } else {
      estimatedDurationSec += 12;
    }
  }

  const explicitPhotos = countExplicitPhotoActions(waypoints);
  let photogrammetryPhotos = explicitPhotos;

  // Compute exact hardware captures from WPML multipleDistance / multipleTiming triggers (v1.1.0)
  if (actionTriggers && actionTriggers.length > 0 && cumTriggerDist3d && cumTriggerDurSec) {
    let triggerPhotos = 0;
    for (const trig of actionTriggers) {
      if (
        trig.action.type !== 'takePhoto' &&
        trig.action.type !== 'orientedShoot' &&
        trig.action.type !== 'accurateShoot' &&
        trig.action.type !== 'panoShot'
      ) {
        continue;
      }
      const s = Math.max(0, Math.min(waypoints.length - 1, trig.startIndex));
      const e = Math.max(s, Math.min(waypoints.length - 1, trig.endIndex));
      const legDistM = cumTriggerDist3d[e] - cumTriggerDist3d[s];
      const legDurSec = cumTriggerDurSec[e] - cumTriggerDurSec[s];
      const param = Math.max(
        0.1,
        Number.isFinite(trig.triggerParam) && trig.triggerParam > 0
          ? trig.triggerParam
          : 10,
      );
      if (trig.triggerType === 'multipleDistance') {
        triggerPhotos += Math.floor(legDistM / param) + 1;
      } else {
        triggerPhotos += Math.floor(legDurSec / param) + 1;
      }
    }
    photogrammetryPhotos = explicitPhotos + triggerPhotos;
  } else if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams
  ) {
    const areaAltRaw =
      Number.isFinite(mission.areaParams.altitudeM) &&
      mission.areaParams.altitudeM > 0
        ? mission.areaParams.altitudeM
        : Number.isFinite(mission.config.globalAltitudeM) &&
            mission.config.globalAltitudeM > 0
          ? mission.config.globalAltitudeM
          : 80;
    const alt =
      mission.areaParams.useGsd &&
      mission.areaParams.targetGsdCm &&
      Number.isFinite(mission.areaParams.targetGsdCm) &&
      mission.areaParams.targetGsdCm > 0
        ? computeAltitudeForGsd(mission.areaParams.targetGsdCm, drone.camera)
        : Math.max(5, areaAltRaw);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const areaOverlap = Number.isFinite(mission.areaParams.frontOverlapPct)
      ? mission.areaParams.frontOverlapPct
      : 80;
    const frontStep = Math.max(
      2,
      fp.heightM * (1 - Math.min(95, Math.max(10, areaOverlap)) / 100),
    );
    photogrammetryPhotos = Math.max(
      explicitPhotos,
      Math.ceil(horizontalDistanceM / frontStep) + 1,
    );
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    const stripAltRaw =
      Number.isFinite(mission.stripParams.altitudeM) &&
      mission.stripParams.altitudeM > 0
        ? mission.stripParams.altitudeM
        : Number.isFinite(mission.config.globalAltitudeM) &&
            mission.config.globalAltitudeM > 0
          ? mission.config.globalAltitudeM
          : 80;
    const alt = Math.max(5, stripAltRaw);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const stripOverlap = Number.isFinite(mission.stripParams.frontOverlapPct)
      ? mission.stripParams.frontOverlapPct
      : 80;
    const frontStep = Math.max(
      2,
      fp.heightM * (1 - Math.min(95, Math.max(10, stripOverlap)) / 100),
    );
    photogrammetryPhotos = Math.max(
      explicitPhotos,
      Math.ceil(horizontalDistanceM / frontStep) + 1,
    );
  }

  // Representative optical standoff distance for GSD readout
  let gsdDistM = Math.max(
    1,
    Number.isFinite(mission.config.globalAltitudeM) &&
      mission.config.globalAltitudeM > 0
      ? mission.config.globalAltitudeM
      : Number.isFinite(firstWp.alt) && firstWp.alt > 0
        ? firstWp.alt
        : 50,
  );
  if (mission.type === 'facade' && mission.facadeParams) {
    gsdDistM = Math.max(
      2,
      Number.isFinite(mission.facadeParams.standoffDistanceM) &&
        mission.facadeParams.standoffDistanceM > 0
        ? mission.facadeParams.standoffDistanceM
        : 15,
    );
  } else if (
    (mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') &&
    mission.solidParams
  ) {
    gsdDistM = Math.max(
      2,
      Number.isFinite(mission.solidParams.standoffDistanceM) &&
        mission.solidParams.standoffDistanceM > 0
        ? mission.solidParams.standoffDistanceM
        : 15,
    );
  } else if (mission.type === 'surfaceInspect' && mission.surfaceInspectParams) {
    gsdDistM = Math.max(
      2,
      Number.isFinite(mission.surfaceInspectParams.standoffDistanceM) &&
        mission.surfaceInspectParams.standoffDistanceM > 0
        ? mission.surfaceInspectParams.standoffDistanceM
        : 15,
    );
  } else if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams
  ) {
    const areaFallbackAlt =
      Number.isFinite(firstWp.alt) && firstWp.alt > 0
        ? firstWp.alt
        : Number.isFinite(mission.areaParams.altitudeM) &&
            mission.areaParams.altitudeM > 0
          ? mission.areaParams.altitudeM
          : 80;
    gsdDistM =
      mission.areaParams.useGsd &&
      mission.areaParams.targetGsdCm &&
      Number.isFinite(mission.areaParams.targetGsdCm) &&
      mission.areaParams.targetGsdCm > 0
        ? computeAltitudeForGsd(mission.areaParams.targetGsdCm, drone.camera)
        : Math.max(5, areaFallbackAlt);
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    gsdDistM = Math.max(
      5,
      Number.isFinite(mission.stripParams.altitudeM) &&
        mission.stripParams.altitudeM > 0
        ? mission.stripParams.altitudeM
        : 80,
    );
  } else {
    let aglSum = 0;
    for (let i = 0; i < elevationProfile.length; i++) {
      const agl = elevationProfile[i].aglM;
      aglSum += agl > 1 ? agl : 1;
    }
    gsdDistM = aglSum / Math.max(1, elevationProfile.length);
  }

  const safeDurSec = finiteNonNeg(estimatedDurationSec);
  const safeTotalDistM = finiteNonNeg(totalDistanceM);
  const safeHorizDistM = finiteNonNeg(horizontalDistanceM);
  const safeVertDistM = finiteNonNeg(verticalDistanceM);
  const estimatedGsdCm = finiteNonNeg(computeGsdCm(gsdDistM, drone.camera));
  const estimatedBatteryPct = finiteNonNeg((safeDurSec / fullFlightSec) * 100);
  const recommendedBatteries = Math.max(
    1,
    Math.ceil(safeDurSec / usableFlightSec),
  );

  return {
    totalDistanceM: Number(safeTotalDistM.toFixed(1)),
    horizontalDistanceM: Number(safeHorizDistM.toFixed(1)),
    verticalDistanceM: Number(safeVertDistM.toFixed(1)),
    estimatedDurationSec: Number(safeDurSec.toFixed(1)),
    waypointCount: waypoints.length,
    photoCount: photogrammetryPhotos,
    estimatedGsdCm: Number(estimatedGsdCm.toFixed(2)),
    areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
    minAltitudeM: Number(
      (Number.isFinite(minAltitudeM) ? minAltitudeM : 0).toFixed(2),
    ),
    maxAltitudeM: Number(
      (Number.isFinite(maxAltitudeM) ? maxAltitudeM : 0).toFixed(2),
    ),
    minAglM: Number((Number.isFinite(minAglM) ? minAglM : 0).toFixed(2)),
    estimatedBatteryPct: Number(estimatedBatteryPct.toFixed(1)),
    recommendedBatteries,
    batterySplitWaypointIndices,
    elevationProfile,
  };
}
