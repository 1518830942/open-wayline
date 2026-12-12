import { sampleElevationEgm96 } from './elevation.js';
import { computeCameraFootprintSize, computeGsdCm } from './fov.js';
import {
  bearingDeg,
  destinationPoint,
  haversineDistanceM,
  polygonAreaSqm,
  resolveAltitude,
} from './geodesy.js';
import type {
  DroneProfile,
  ElevationGrid,
  ElevationSample,
  FlightStats,
  Mission,
  Waypoint,
} from './types.js';

function estimateActionDurationSec(wp: Waypoint): number {
  let total = 0;
  for (const act of wp.actions) {
    switch (act.type) {
      case 'hover':
        total += Math.max(0, act.hoverTimeSec ?? 2);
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
  switch (mission.type) {
    case 'mapping2d':
    case 'mapping3d':
      return mission.areaParams ? polygonAreaSqm(mission.areaParams.polygon) : 0;
    case 'mappingStrip': {
      const sp = mission.stripParams;
      if (!sp || sp.polyline.length < 2) return 0;
      let len = 0;
      for (let i = 0; i < sp.polyline.length - 1; i++) {
        len += haversineDistanceM(sp.polyline[i], sp.polyline[i + 1]);
      }
      return len * (Math.max(0, sp.leftExtendM) + Math.max(0, sp.rightExtendM));
    }
    case 'facade': {
      const fp = mission.facadeParams;
      if (!fp || fp.baseline.length < 2) return 0;
      let len = 0;
      for (let i = 0; i < fp.baseline.length - 1; i++) {
        len += haversineDistanceM(fp.baseline[i], fp.baseline[i + 1]);
      }
      return len * Math.max(0, fp.topHeightM - fp.bottomHeightM);
    }
    case 'mappingCylinder': {
      const cp = mission.solidParams;
      if (!cp) return 0;
      return (
        2 *
        Math.PI *
        Math.max(0, cp.radiusM) *
        Math.max(0, cp.topHeightM - cp.bottomHeightM)
      );
    }
    case 'mappingPrism': {
      const pp = mission.solidParams;
      if (!pp || !pp.footprint || pp.footprint.length < 3) return 0;
      let perim = 0;
      for (let i = 0; i < pp.footprint.length; i++) {
        perim += haversineDistanceM(
          pp.footprint[i],
          pp.footprint[(i + 1) % pp.footprint.length],
        );
      }
      return perim * Math.max(0, pp.topHeightM - pp.bottomHeightM);
    }
    case 'targetDetection':
      return mission.patrolParams?.mode === 'area'
        ? polygonAreaSqm(mission.patrolParams.polygon)
        : 0;
    default:
      return 0;
  }
}

export function computeFlightStats(
  mission: Mission,
  waypoints: Waypoint[],
  drone: DroneProfile,
  elevationGrid?: ElevationGrid,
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
  const takeoffGround = sampleElevationEgm96(elevationGrid, takeoff.lng, takeoff.lat);
  const takeoffEgm96 = takeoff.alt !== 0 ? takeoff.alt : (takeoffGround ?? 0);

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

  // Takeoff climb + approach transit from takeoff point to first waypoint (if valid takeoff)
  const firstWp = waypoints[0];
  const approachHoriz = haversineDistanceM(takeoff, firstWp);
  const transitSpeed = Math.max(1, mission.config.transitionalSpeedMs || drone.flight.defaultSpeedMs);
  if (approachHoriz > 1 && approachHoriz < 50000) {
    const approachTime =
      Math.max(0, mission.config.takeoffSecurityHeightM) /
        Math.max(1, drone.flight.maxAscentSpeedMs) +
      approachHoriz / transitSpeed;
    estimatedDurationSec += approachTime;
    legAccumulatorSec += approachTime;
  } else {
    const climbTime =
      Math.max(0, firstWp.alt) / Math.max(1, drone.flight.maxAscentSpeedMs);
    estimatedDurationSec += climbTime;
    legAccumulatorSec += climbTime;
  }

  const elevationProfile: ElevationSample[] = [];
  let minAltitudeM = Infinity;
  let maxAltitudeM = -Infinity;
  let minAglM = Infinity;
  let cumulativeDistM = 0;

  const samplePointAt = (
    lng: number,
    lat: number,
    alt: number,
    distM: number,
    waypointIndex?: number,
  ): ElevationSample => {
    const groundEgm96 =
      sampleElevationEgm96(elevationGrid, lng, lat) ?? takeoffEgm96;
    const resolved = resolveAltitude(alt, mission.config.heightMode, {
      lat,
      lng,
      takeoffEgm96AltM: takeoffEgm96,
      groundEgm96AltM: groundEgm96,
    });
    const aglM = resolved.aglAltM;
    if (alt < minAltitudeM) minAltitudeM = alt;
    if (alt > maxAltitudeM) maxAltitudeM = alt;
    if (aglM < minAglM) minAglM = aglM;

    return {
      distanceM: Number(distM.toFixed(1)),
      lng,
      lat,
      flightAltM: Number(alt.toFixed(2)),
      flightEllipsoidAltM: Number(resolved.wgs84AltM.toFixed(2)),
      groundAltM: Number(groundEgm96.toFixed(2)),
      aglM: Number(aglM.toFixed(2)),
      waypointIndex,
    };
  };

  elevationProfile.push(
    samplePointAt(firstWp.lng, firstWp.lat, firstWp.alt, 0, 0),
  );
  const firstActSec = estimateActionDurationSec(firstWp);
  estimatedDurationSec += firstActSec;
  legAccumulatorSec += firstActSec;

  const profileSampleStepM = 25;

  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const horiz = haversineDistanceM(a, b);
    const aEgm = a.egm96Alt ?? a.alt;
    const bEgm = b.egm96Alt ?? b.alt;
    const dz = bEgm - aEgm;
    const dist3d = Math.hypot(horiz, dz);

    horizontalDistanceM += horiz;
    verticalDistanceM += Math.abs(dz);
    totalDistanceM += dist3d;

    const segSpeed = Math.max(
      0.5,
      a.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs,
    );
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

    // Add intermediate elevation profile samples on longer segments (keeps profile smooth & catches mid-segment terrain ridges)
    if (horiz > profileSampleStepM && elevationProfile.length < 300) {
      const steps = Math.min(12, Math.ceil(horiz / profileSampleStepM));
      const brng = bearingDeg(a, b);
      for (let s = 1; s < steps; s++) {
        const frac = s / steps;
        const pt = destinationPoint(a, horiz * frac, brng);
        const interpAlt = a.alt + (b.alt - a.alt) * frac;
        elevationProfile.push(
          samplePointAt(pt.lng, pt.lat, interpAlt, cumulativeDistM + dist3d * frac),
        );
      }
    }

    cumulativeDistM += dist3d;
    elevationProfile.push(
      samplePointAt(b.lng, b.lat, b.alt, cumulativeDistM, i + 1),
    );
  }

  // RTH return transit estimate
  if (mission.config.finishAction === 'goHome') {
    const lastWp = waypoints[waypoints.length - 1];
    const rthHoriz = haversineDistanceM(lastWp, takeoff);
    if (rthHoriz > 1 && rthHoriz < 50000) {
      estimatedDurationSec += rthHoriz / transitSpeed + 12;
    } else {
      estimatedDurationSec += 12;
    }
  }

  // Photo count estimation (combines explicit actions + photogrammetric overlap trigger calculation)
  const explicitPhotos = countExplicitPhotoActions(waypoints);
  let photogrammetryPhotos = explicitPhotos;
  if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams
  ) {
    const alt = Math.max(5, mission.areaParams.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const frontStep = Math.max(
      2,
      fp.heightM * (1 - Math.min(95, Math.max(10, mission.areaParams.frontOverlapPct)) / 100),
    );
    photogrammetryPhotos = Math.max(
      explicitPhotos,
      Math.ceil(horizontalDistanceM / frontStep) + 1,
    );
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    const alt = Math.max(5, mission.stripParams.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const frontStep = Math.max(
      2,
      fp.heightM * (1 - Math.min(95, Math.max(10, mission.stripParams.frontOverlapPct)) / 100),
    );
    photogrammetryPhotos = Math.max(
      explicitPhotos,
      Math.ceil(horizontalDistanceM / frontStep) + 1,
    );
  }

  // Representative optical standoff distance for GSD readout
  let gsdDistM = Math.max(1, mission.config.globalAltitudeM || firstWp.alt || 50);
  if (mission.type === 'facade' && mission.facadeParams) {
    gsdDistM = Math.max(2, mission.facadeParams.standoffDistanceM);
  } else if (
    (mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') &&
    mission.solidParams
  ) {
    gsdDistM = Math.max(2, mission.solidParams.standoffDistanceM);
  } else if (mission.type === 'surfaceInspect' && mission.surfaceInspectParams) {
    gsdDistM = Math.max(2, mission.surfaceInspectParams.standoffDistanceM);
  } else if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    gsdDistM = Math.max(5, firstWp.alt || mission.areaParams.altitudeM);
  } else if (mission.type === 'mappingStrip' && mission.stripParams) {
    gsdDistM = Math.max(5, mission.stripParams.altitudeM);
  } else {
    const avgAgl =
      elevationProfile.reduce((s, p) => s + Math.max(1, p.aglM), 0) /
      Math.max(1, elevationProfile.length);
    gsdDistM = avgAgl;
  }

  const estimatedGsdCm = computeGsdCm(gsdDistM, drone.camera);
  const estimatedBatteryPct = (estimatedDurationSec / fullFlightSec) * 100;
  const recommendedBatteries = Math.max(
    1,
    Math.ceil(estimatedDurationSec / usableFlightSec),
  );

  return {
    totalDistanceM: Number(totalDistanceM.toFixed(1)),
    horizontalDistanceM: Number(horizontalDistanceM.toFixed(1)),
    verticalDistanceM: Number(verticalDistanceM.toFixed(1)),
    estimatedDurationSec: Number(estimatedDurationSec.toFixed(1)),
    waypointCount: waypoints.length,
    photoCount: photogrammetryPhotos,
    estimatedGsdCm: Number(estimatedGsdCm.toFixed(2)),
    areaSqm: Number(estimateMissionAreaSqm(mission).toFixed(1)),
    minAltitudeM: Number((Number.isFinite(minAltitudeM) ? minAltitudeM : 0).toFixed(2)),
    maxAltitudeM: Number((Number.isFinite(maxAltitudeM) ? maxAltitudeM : 0).toFixed(2)),
    minAglM: Number((Number.isFinite(minAglM) ? minAglM : 0).toFixed(2)),
    estimatedBatteryPct: Number(estimatedBatteryPct.toFixed(1)),
    recommendedBatteries,
    batterySplitWaypointIndices,
    elevationProfile,
  };
}
