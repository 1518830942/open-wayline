import { getDroneProfile } from './drones.js';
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
  countDistinctExecutableWaypoints,
  destinationPointInto,
  getEgm96UndulationM,
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeSignedAngleDeg,
  pointInPreparedPolygon,
  pointInPreparedPolygonAligned,
  preparePolygon2D,
  preparedPolygonSegmentIntervals,
  preparedPolygonSegmentIntervalsAligned,
  resolveEgm96AltScalar,
  wrapDeltaLngDeg,
  wrapLng180,
} from './geodesy.js';
import { MAX_PLANNER_ALTITUDE_M, clamp, finiteOr, posFinite, sanitizeAltitudeM } from './planners/common.js';
import { getStatsHasCompiledTriggers } from './stats.js';
import type {
  ElevationSample,
  FlightStats,
  GeoPoint2D,
  GeoPoint3D,
  Mission,
  NoFlyZone,
  SafetyDomain,
  SafetyIssue,
  SafetyReport,
  SafetySeverity,
  SafetyValidatorOptions,
  Waypoint,
} from './types.js';

const wpPos = (wp: Waypoint): GeoPoint3D => ({ lng: wp.lng, lat: wp.lat, alt: wp.alt });
const wrapFastLng = (lng: number): number => (lng > 180 ? lng - 360 : lng < -180 ? lng + 360 : lng);

export function validateMissionSafety(
  mission: Mission,
  waypoints: Waypoint[],
  stats: FlightStats,
  options?: SafetyValidatorOptions,
): SafetyReport {
  const drone = getDroneProfile(mission.droneId);
  const issues: SafetyIssue[] = [];
  let seq = 0, errorCount = 0, warningCount = 0, infoCount = 0;
  const domainStatus: Record<SafetyDomain, 'pass' | 'warning' | 'error'> = {
    ALTITUDE_LIMIT: 'pass', TERRAIN_CLEARANCE: 'pass', SHUTTER_MOTION_BLUR: 'pass',
    GIMBAL_LIMIT: 'pass', NFZ_CONFLICT: 'pass', BATTERY_ENDURANCE: 'pass',
  };

  const addIssue = (
    domain: SafetyDomain, severity: SafetySeverity, code: string, title: string, message: string,
    extra?: Omit<SafetyIssue, 'id' | 'domain' | 'severity' | 'code' | 'title' | 'message'>,
  ): void => {
    issues.push({ id: `safety_${++seq}`, domain, severity, code, title, message, ...extra });
    if (severity === 'error') { errorCount++; domainStatus[domain] = 'error'; }
    else if (severity === 'warning') { warningCount++; if (domainStatus[domain] === 'pass') domainStatus[domain] = 'warning'; }
    else infoCount++;
  };

  const maxAltM = posFinite(options?.maxAltitudeM, 120);
  const minClearanceM = posFinite(options?.minTerrainClearanceM, 10);
  const maxBlurPx = posFinite(options?.maxBlurPixels, 1.0);
  const shutterSec = posFinite(options?.shutterSpeedSec, posFinite(mission.config.shutterSpeedSec, 0.001));
  const reservePct = clamp(finiteOr(options?.batteryReservePct, 20), 0, 95);

  const dem = options?.elevationGrid;
  const rawDem = prepareDemGrid(dem);
  const prepDem = rawDem && hasPreparedDemMissionCoverage(rawDem, waypoints) ? rawDem : null;
  const takeoffEgm96 = resolveTakeoffEgm96(mission.config.takeoffPoint, dem);
  const heightMode = mission.config.heightMode;
  const isRealTimeSurface = heightMode === 'realTimeFollowSurface';
  const demCellM = prepDem ? clamp(prepDem.cellM, 1, 25) : 25;

  const sampleWpGnd = (wp: Waypoint): number | undefined =>
    (Number.isFinite(wp.groundAlt) ? wp.groundAlt! : undefined) ??
    (prepDem ? samplePreparedDemEgm96(prepDem, wp.lng, wp.lat) : undefined);
  const resolveWpGnd = (wp: Waypoint): number => sampleWpGnd(wp) ?? takeoffEgm96;
  const resolveWpMsl = (wp: Waypoint, knownGnd?: number): number =>
    Number.isFinite(wp.egm96Alt)
      ? wp.egm96Alt!
      : resolveEgm96AltScalar(wp.alt, heightMode, takeoffEgm96, knownGnd ?? resolveWpGnd(wp), getEgm96UndulationM(wp.lat, wp.lng));

  // O(N) direct array lookup keyed by waypoint array index (matching stats.ts)
  const wpLen = waypoints.length;
  const profileByWp = new Array<ElevationSample | undefined>(wpLen);
  let profileOverflow: Map<number, ElevationSample> | null = null;
  for (let i = 0; i < stats.elevationProfile.length; i++) {
    const sample = stats.elevationProfile[i], wIdx = sample.waypointIndex;
    if (wIdx !== undefined) {
      if (wIdx >= 0 && wIdx < wpLen) profileByWp[wIdx] = sample;
      else (profileOverflow ??= new Map()).set(wIdx, sample);
    }
  }
  const getProfile = (idx: number): ElevationSample | undefined =>
    idx >= 0 && idx < wpLen ? profileByWp[idx] : profileOverflow?.get(idx);

  // 1. ALTITUDE_LIMIT + empty/insufficient wayline + global config sanity
  if (wpLen === 0) {
    addIssue('BATTERY_ENDURANCE', 'error', 'EMPTY_WAYLINE', 'Empty Flight Route (0 Waypoints)',
      'Mission contains zero executable waypoints. Add waypoints or draw valid survey geometry before flight or KMZ export.',
      { actualValue: 0, limitValue: 2, unit: 'waypoints', suggestion: 'Place at least 2 waypoints separated by >= 0.6 m or draw a valid polygon, corridor, or baseline.' });
  } else {
    const distinct = countDistinctExecutableWaypoints(waypoints, heightMode, 2);
    if (distinct < 2) {
      addIssue('BATTERY_ENDURANCE', 'error', 'INSUFFICIENT_WAYPOINTS', 'Insufficient Waypoints (Minimum 2 Required)',
        wpLen === 1
          ? 'Mission contains only 1 waypoint. DJI flight controllers require at least 2 distinct waypoints (>= 0.6 m apart) to execute a route.'
          : `Mission contains ${wpLen} waypoints, but consecutive points closer than 0.6 m merge into ${distinct} executable waypoint. Place at least 2 waypoints separated by >= 0.6 m.`,
        { actualValue: distinct, limitValue: 2, unit: 'waypoints', suggestion: 'Add a second waypoint at least 0.6 m away from the first waypoint before exporting or flying.' });
    }
  }

  if (!Number.isFinite(mission.config.takeoffSecurityHeightM) || mission.config.takeoffSecurityHeightM < 1.2) {
    addIssue('ALTITUDE_LIMIT', 'error', 'TAKEOFF_HEIGHT_TOO_LOW', 'Takeoff Security Height Too Low',
      `Takeoff security height (${mission.config.takeoffSecurityHeightM}m) is below the WPML minimum of 1.2m.`,
      { actualValue: mission.config.takeoffSecurityHeightM, limitValue: 1.2, unit: 'm', suggestion: 'Increase takeoffSecurityHeightM to at least 15m–20m.' });
  }
  if (!Number.isFinite(mission.config.globalSpeedMs) || mission.config.globalSpeedMs <= 0) {
    addIssue('GIMBAL_LIMIT', 'error', 'INVALID_FLIGHT_SPEED', 'Invalid Global Flight Speed',
      `Global flight speed (${String(mission.config.globalSpeedMs)} m/s) must be a positive number.`,
      { actualValue: mission.config.globalSpeedMs, limitValue: 0.5, unit: 'm/s', suggestion: 'Set globalSpeedMs between 0.5 m/s and aircraft maximum speed.' });
  }

  type AltSample = { val: number; lng: number; lat: number; alt: number; wpIdx?: number };
  let worstT: AltSample | null = null, worstHighAgl: AltSample | null = null, worstHighMsl: AltSample | null = null;
  const noteTerrain = (aglM: number, lng: number, lat: number, alt: number, wpIdx?: number): void => {
    if (Number.isFinite(aglM) && aglM < minClearanceM && (!worstT || aglM < worstT.val)) {
      worstT = { val: aglM, lng, lat, alt, wpIdx };
    }
  };
  const noteMidAlt = (aglM: number, mslM: number, lng: number, lat: number, wpIdx?: number): void => {
    if (Number.isFinite(aglM) && aglM > maxAltM && (!worstHighAgl || aglM > worstHighAgl.val)) {
      worstHighAgl = { val: aglM, lng, lat, alt: mslM, wpIdx };
    }
    if (Number.isFinite(mslM) && mslM > maxCeiling && (!worstHighMsl || mslM > worstHighMsl.val)) {
      worstHighMsl = { val: mslM, lng, lat, alt: mslM, wpIdx };
    }
  };

  const maxAltSugg = `Lower mission altitude to <= ${maxAltM}m or obtain airspace authorization.`;
  const maxCeiling = drone.flight.maxServiceCeilingM;
  let maxReportedAltM = -Infinity, maxReportedCeilingM = -Infinity;
  for (let i = 0; i < wpLen; i++) {
    const wp = waypoints[i], n = wp.index + 1;
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      addIssue('ALTITUDE_LIMIT', 'error', 'INVALID_COORDINATE', `Invalid Coordinate at WP #${n}`,
        `Waypoint #${n} has out-of-range or non-finite WGS84 coordinates (lng=${String(wp.lng)}, lat=${String(wp.lat)}, alt=${String(wp.alt)}).`,
        { waypointIndex: wp.index, suggestion: 'Correct waypoint latitude [-90, 90], longitude [-180, 180], and finite altitude.' });
      continue;
    }
    const prof = getProfile(i);
    const wpGnd = sampleWpGnd(wp);
    let agl: number | undefined;
    if (prepDem !== null) {
      if (wpGnd !== undefined) {
        agl = prof && Number.isFinite(prof.aglM) && Number.isFinite(prof.groundAltM) && Math.abs(prof.groundAltM - wpGnd) < 0.05
          ? prof.aglM
          : resolveWpMsl(wp, wpGnd) - wpGnd;
      }
    } else if (prof && Number.isFinite(prof.aglM)) {
      agl = prof.aglM;
    } else {
      const gnd = wpGnd ?? takeoffEgm96;
      agl = resolveWpMsl(wp, gnd) - gnd;
    }
    if (agl !== undefined && agl > maxAltM) {
      if (agl > maxReportedAltM) maxReportedAltM = agl;
      const f = agl.toFixed(1);
      addIssue('ALTITUDE_LIMIT', 'error', 'MAX_ALTITUDE_EXCEEDED', `Altitude Limit Exceeded at WP #${n}`,
        `Waypoint #${n} AGL altitude (${f}m) exceeds configured ceiling (${maxAltM}m).`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: +f, limitValue: maxAltM, unit: 'm', suggestion: maxAltSugg });
    }
    const amsl =
      (Number.isFinite(wp.egm96Alt) ? wp.egm96Alt! : undefined) ??
      (prof && Number.isFinite(prof.flightAltM) ? prof.flightAltM : undefined) ??
      resolveWpMsl(wp);
    if (agl !== undefined) noteTerrain(agl, wp.lng, wp.lat, amsl, wp.index);
    if (amsl > maxCeiling) {
      if (amsl > maxReportedCeilingM) maxReportedCeilingM = amsl;
      const f = amsl.toFixed(0);
      addIssue('ALTITUDE_LIMIT', 'error', 'SERVICE_CEILING_EXCEEDED', `Aircraft Service Ceiling Exceeded at WP #${n}`,
        `AMSL altitude (${f}m) exceeds ${drone.name} service ceiling (${maxCeiling}m).`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: +f, limitValue: maxCeiling, unit: 'm' });
    }
  }

  // 2. TERRAIN_CLEARANCE + mid-leg ALTITUDE_LIMIT canyon/ceiling scan
  for (let i = 0; i < stats.elevationProfile.length; i++) {
    const s = stats.elevationProfile[i];
    if (s.waypointIndex !== undefined && s.waypointIndex >= 0 && s.waypointIndex < wpLen) continue;
    noteTerrain(s.aglM, s.lng, s.lat, s.flightAltM, s.waypointIndex);
    if (s.waypointIndex === undefined) noteMidAlt(s.aglM, s.flightAltM, s.lng, s.lat);
  }

  if (prepDem && wpLen >= 2) {
    const scratch: GeoPoint2D = { lng: 0, lat: 0 };
    const legScan = createDemLegScanResult();
    let lowLimit = worstT ? (worstT as AltSample).val : minClearanceM;
    let highAglLimit = worstHighAgl ? (worstHighAgl as AltSample).val : maxAltM;
    let highMslLimit = worstHighMsl ? (worstHighMsl as AltSample).val : maxCeiling;

    for (let i = 0; i < wpLen - 1; i++) {
      const a = waypoints[i], b = waypoints[i + 1];
      if (!isValidWgs84Coord(a.lng, a.lat) || !isValidWgs84Coord(b.lng, b.lat) || !Number.isFinite(a.alt) || !Number.isFinite(b.alt)) continue;
      const horiz = haversineDistanceM(a, b);
      if (horiz < 0.6) continue;

      const useGreatCircle = !canUseLinearDemStep(a.lat, b.lat, horiz, prepDem.cellM);
      let dLng = b.lng - a.lng;
      if (dLng > 180) dLng -= 360;
      else if (dLng < -180) dLng += 360;
      const dLat = b.lat - a.lat;
      const lngShift = useGreatCircle ? 0 : findDemLegLngShift(a.lng, a.lat, b.lat, dLng, prepDem);
      if (!useGreatCircle && lngShift === null) continue;

      const steps = Math.min(1000, Math.max(2, Math.ceil(horiz / demCellM)));
      const invSteps = 1 / steps;
      const brng = useGreatCircle ? bearingDeg(a, b) : 0;
      const aAlt = a.alt, dAlt = b.alt - aAlt;
      const aMsl = isRealTimeSurface ? 0 : resolveWpMsl(a), dMsl = isRealTimeSurface ? 0 : resolveWpMsl(b) - aMsl;

      const aLngAligned = a.lng + (lngShift ?? 0);
      const endLngAligned = aLngAligned + dLng;
      const insideDem = !useGreatCircle &&
        aLngAligned >= prepDem.minLng && aLngAligned <= prepDem.maxLng &&
        endLngAligned >= prepDem.minLng && endLngAligned <= prepDem.maxLng &&
        a.lat >= prepDem.minLat && a.lat <= prepDem.maxLat &&
        b.lat >= prepDem.minLat && b.lat <= prepDem.maxLat;

      const u0 = insideDem ? lngToDemU(prepDem, aLngAligned) : 0;
      const dU = insideDem ? lngToDemU(prepDem, endLngAligned) - u0 : 0;
      const v0 = insideDem ? latToDemV(prepDem, a.lat) : 0;
      const dV = insideDem ? latToDemV(prepDem, b.lat) - v0 : 0;

      if (insideDem && !prepDem.isWgs84) {
        scanPreparedDemLegFastInto(
          prepDem, u0, dU, v0, dV, steps,
          isRealTimeSurface, isRealTimeSurface ? aAlt : aMsl, isRealTimeSurface ? dAlt : dMsl, legScan,
        );
        if (legScan.hasSample) {
          if (legScan.minAgl < lowLimit) {
            lowLimit = legScan.minAgl;
            const f = legScan.minAglStep * invSteps;
            worstT = { val: lowLimit, lng: wrapFastLng(a.lng + dLng * f), lat: a.lat + dLat * f, alt: legScan.minAglMsl, wpIdx: i };
          }
          if (legScan.maxAgl > highAglLimit) {
            highAglLimit = legScan.maxAgl;
            const f = legScan.maxAglStep * invSteps;
            worstHighAgl = { val: highAglLimit, lng: wrapFastLng(a.lng + dLng * f), lat: a.lat + dLat * f, alt: legScan.maxAglMsl, wpIdx: i };
          }
          if (legScan.maxMsl > highMslLimit) {
            highMslLimit = legScan.maxMsl;
            const f = legScan.maxMslStep * invSteps;
            worstHighMsl = { val: highMslLimit, lng: wrapFastLng(a.lng + dLng * f), lat: a.lat + dLat * f, alt: highMslLimit, wpIdx: i };
          }
        }
        continue;
      }

      for (let s = 1; s < steps; s++) {
        const f = s * invSteps;
        let sLng: number, sLat: number, gnd: number;
        if (insideDem) {
          const raw = samplePreparedDemAtUVOrNaN(prepDem, u0 + dU * f, v0 + dV * f);
          if (Number.isNaN(raw)) continue;
          sLng = wrapFastLng(a.lng + dLng * f);
          sLat = a.lat + dLat * f;
          gnd = raw - getEgm96UndulationM(sLat, sLng);
        } else {
          if (useGreatCircle) {
            destinationPointInto(a.lng, a.lat, horiz * f, brng, scratch);
            sLng = scratch.lng; sLat = scratch.lat;
          } else {
            sLng = wrapFastLng(a.lng + dLng * f);
            sLat = a.lat + dLat * f;
          }
          gnd = samplePreparedDemEgm96OrNaN(prepDem, sLng, sLat);
          if (Number.isNaN(gnd)) continue;
        }
        const egm = isRealTimeSurface ? gnd + aAlt + dAlt * f : aMsl + dMsl * f;
        const agl = egm - gnd;
        if (agl < lowLimit) { lowLimit = agl; worstT = { val: agl, lng: sLng, lat: sLat, alt: egm, wpIdx: i }; }
        if (agl > highAglLimit) { highAglLimit = agl; worstHighAgl = { val: agl, lng: sLng, lat: sLat, alt: egm, wpIdx: i }; }
        if (egm > highMslLimit) { highMslLimit = egm; worstHighMsl = { val: egm, lng: sLng, lat: sLat, alt: egm, wpIdx: i }; }
      }
    }
  }

  const highAgl = worstHighAgl as AltSample | null;
  if (highAgl && highAgl.val > maxReportedAltM + 0.5) {
    const f = highAgl.val.toFixed(1);
    addIssue('ALTITUDE_LIMIT', 'error', 'MAX_ALTITUDE_EXCEEDED', 'Mid-Leg Altitude Limit Exceeded',
      `Mid-leg AGL altitude (${f}m) over terrain exceeds configured ceiling (${maxAltM}m).`,
      { waypointIndex: highAgl.wpIdx, position: { lng: highAgl.lng, lat: highAgl.lat, alt: highAgl.alt }, actualValue: +f, limitValue: maxAltM, unit: 'm', suggestion: maxAltSugg });
  }
  const highMsl = worstHighMsl as AltSample | null;
  if (highMsl && highMsl.val > maxReportedCeilingM + 0.5) {
    const f = highMsl.val.toFixed(0);
    addIssue('ALTITUDE_LIMIT', 'error', 'SERVICE_CEILING_EXCEEDED', 'Mid-Leg Aircraft Service Ceiling Exceeded',
      `Mid-leg AMSL altitude (${f}m) exceeds ${drone.name} service ceiling (${maxCeiling}m).`,
      { waypointIndex: highMsl.wpIdx, position: { lng: highMsl.lng, lat: highMsl.lat, alt: highMsl.alt }, actualValue: +f, limitValue: maxCeiling, unit: 'm' });
  }

  const lowT = worstT as AltSample | null;
  if (lowT) {
    const col = lowT.val <= 2.0;
    addIssue('TERRAIN_CLEARANCE', col ? 'error' : 'warning', col ? 'TERRAIN_COLLISION_RISK' : 'LOW_TERRAIN_CLEARANCE',
      col ? 'Terrain Collision Detected' : 'Low Terrain Clearance',
      col ? `Flight path drops to ${lowT.val.toFixed(1)}m AGL (collision risk with terrain/DEM).`
          : `Minimum clearance above terrain (${lowT.val.toFixed(1)}m AGL) is below safety buffer (${minClearanceM}m).`,
      {
        waypointIndex: lowT.wpIdx, position: { lng: lowT.lng, lat: lowT.lat, alt: lowT.alt },
        actualValue: Number(lowT.val.toFixed(1)), limitValue: minClearanceM, unit: 'm',
        suggestion: 'Increase flight altitude or enable Above-Ground-Level / Terrain-Follow mode with DEM loaded.',
      });
  }

  // 3. SHUTTER_MOTION_BLUR
  const compiledHasTriggers = getStatsHasCompiledTriggers(stats);
  const hasContinuousTriggers = compiledHasTriggers !== undefined
    ? compiledHasTriggers
    : mission.type === 'waypoint' && Boolean(mission.actionTriggers && mission.actionTriggers.length > 0);
  const isHoverShootMission =
    mission.type === 'surfaceInspect' ||
    (!hasContinuousTriggers && (
      ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams?.hoverAtWaypoints === true) ||
      (mission.type === 'mappingStrip' && mission.stripParams?.hoverAtWaypoints === true) ||
      (mission.type === 'facade' && mission.facadeParams?.hoverAtWaypoints === true)
    ));
  if (wpLen > 0 && !isHoverShootMission) {
    const fbSpeed = posFinite(mission.config.globalSpeedMs, drone.flight.defaultSpeedMs);
    let maxSpeed = 0;
    for (let i = 0; i < wpLen; i++) {
      const wp = waypoints[i];
      const s = wp.useGlobalSpeed ? fbSpeed : (wp.speedMs ?? fbSpeed);
      if (Number.isFinite(s) && s > maxSpeed) maxSpeed = s;
    }
    if (maxSpeed <= 0) maxSpeed = fbSpeed;
    let gsdCm = stats.estimatedGsdCm || computeGsdCm(50, drone.camera);
    if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams?.useGsd) {
      gsdCm = Math.max(gsdCm, computeGsdCm(5, drone.camera));
    }
    const gsdM = Math.max(0.0005, gsdCm / 100);
    const blurPx = (Math.max(0, maxSpeed) * shutterSec) / gsdM;
    if (blurPx > maxBlurPx) {
      addIssue('SHUTTER_MOTION_BLUR', blurPx > maxBlurPx * 1.5 ? 'error' : 'warning', 'EXCESSIVE_MOTION_BLUR', 'Shutter Motion Blur Risk',
        `At ${maxSpeed.toFixed(1)} m/s and 1/${Math.round(1 / shutterSec)}s shutter, estimated motion smear is ${blurPx.toFixed(2)} px (limit ${maxBlurPx.toFixed(1)} px).`,
        { actualValue: Number(blurPx.toFixed(2)), limitValue: maxBlurPx, unit: 'px', suggestion: `Reduce flight speed below ${((maxBlurPx * gsdM) / shutterSec).toFixed(1)} m/s or use a faster shutter speed.` });
    }

    let cadenceStepM: number | null = null;
    if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
      const ap = mission.areaParams;
      const rawAlt = ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
        ? computeAltitudeForGsd(ap.targetGsdCm, drone.camera)
        : sanitizeAltitudeM(ap.altitudeM, mission.config.globalAltitudeM, 80);
      const alt = clamp(Number.isFinite(rawAlt) ? rawAlt : 80, 5, MAX_PLANNER_ALTITUDE_M);
      cadenceStepM = computeCameraFootprintSize(alt, drone.camera).heightM * (1 - clamp(finiteOr(ap.frontOverlapPct, 80), 10, 95) / 100);
    } else if (mission.type === 'mappingStrip' && mission.stripParams) {
      const sp = mission.stripParams;
      const alt = sanitizeAltitudeM(sp.altitudeM, mission.config.globalAltitudeM, 80);
      cadenceStepM = computeCameraFootprintSize(alt, drone.camera).heightM * (1 - clamp(finiteOr(sp.frontOverlapPct, 80), 10, 95) / 100);
    } else if (mission.type === 'facade' && mission.facadeParams) {
      const fpP = mission.facadeParams;
      const standoff = clamp(posFinite(fpP.standoffDistanceM, 15), 3, MAX_PLANNER_ALTITUDE_M);
      const fp = computeCameraFootprintSize(standoff, drone.camera);
      cadenceStepM = fpP.scanPattern === 'vertical'
        ? fp.heightM * (1 - clamp(finiteOr(fpP.sideOverlapPct, 70), 10, 95) / 100)
        : fp.widthM * (1 - clamp(finiteOr(fpP.frontOverlapPct, 75), 10, 95) / 100);
    }
    if (cadenceStepM !== null) {
      const interval = cadenceStepM / Math.max(0.5, maxSpeed);
      if (interval < drone.camera.minShutterIntervalSec) {
        addIssue('SHUTTER_MOTION_BLUR', 'warning', 'SHUTTER_INTERVAL_EXCEEDED', 'Photo Trigger Cadence Exceeds Camera Minimum',
          `Required photo interval (${interval.toFixed(2)}s) is faster than ${drone.name} minimum shutter interval (${drone.camera.minShutterIntervalSec}s).`,
          { actualValue: Number(interval.toFixed(2)), limitValue: drone.camera.minShutterIntervalSec, unit: 's', suggestion: `Reduce speed to <= ${(cadenceStepM / drone.camera.minShutterIntervalSec).toFixed(1)} m/s or reduce front overlap.` });
      }
    }
  }

  // 4. GIMBAL_LIMIT (guard bounds before formatting any issue strings)
  const { minPitchDeg, maxPitchDeg, minYawDeg, maxYawDeg, supportsFreeYaw } = drone.gimbal;
  const maxSpd = drone.flight.maxHorizontalSpeedMs, minZoom = drone.camera.minZoom, maxZoom = drone.camera.maxZoom;
  const inGimbalRange = (val: number, isYaw: boolean): boolean => {
    if (!Number.isFinite(val)) return false;
    const lo = isYaw ? minYawDeg : minPitchDeg, hi = isYaw ? maxYawDeg : maxPitchDeg;
    const cmp = isYaw && !supportsFreeYaw && val >= -180 && val <= 360 ? normalizeSignedAngleDeg(val) : val;
    return cmp >= lo && cmp <= hi;
  };
  const checkWpAngle = (val: number | undefined, isYaw: boolean, wp: Waypoint): void => {
    if (val === undefined || inGimbalRange(val, isYaw)) return;
    const lo = isYaw ? minYawDeg : minPitchDeg, hi = isYaw ? maxYawDeg : maxPitchDeg, n = wp.index + 1;
    addIssue(
      'GIMBAL_LIMIT', 'error',
      isYaw ? 'GIMBAL_YAW_OUT_OF_RANGE' : 'GIMBAL_PITCH_OUT_OF_RANGE',
      `Gimbal ${isYaw ? 'Yaw' : 'Pitch'} Out of Range at WP #${n}`,
      `Gimbal ${isYaw ? 'yaw' : 'pitch'} (${val}°) is outside ${drone.name} range [${lo}°, ${hi}°].`,
      {
        waypointIndex: wp.index, position: wpPos(wp), actualValue: val, limitValue: val < lo ? lo : hi, unit: '°',
        suggestion: isYaw
          ? `Rotate aircraft heading instead or keep gimbal yaw within [${lo}°, ${hi}°].`
          : `Clamp gimbal pitch within [${lo}°, ${hi}°].`,
      },
    );
  };
  const checkActAngle = (val: number | undefined, isYaw: boolean, wp: Waypoint, actType: string): void => {
    if (val === undefined || inGimbalRange(val, isYaw)) return;
    const lo = isYaw ? minYawDeg : minPitchDeg, hi = isYaw ? maxYawDeg : maxPitchDeg;
    addIssue(
      'GIMBAL_LIMIT', 'error',
      isYaw ? 'ACTION_GIMBAL_YAW_LIMIT' : 'ACTION_GIMBAL_PITCH_LIMIT',
      `Action Gimbal ${isYaw ? 'Yaw' : 'Pitch'} Out of Range at WP #${wp.index + 1}`,
      isYaw
        ? `Action '${actType}' gimbal yaw (${val}°) exceeds ${drone.name} range [${lo}°, ${hi}°].`
        : `Action '${actType}' gimbal pitch (${val}°) exceeds [${lo}°, ${hi}°].`,
      { waypointIndex: wp.index, position: wpPos(wp), actualValue: val, limitValue: val < lo ? lo : hi, unit: '°' },
    );
  };

  for (let i = 0; i < wpLen; i++) {
    const wp = waypoints[i];
    if (wp.gimbalPitchDeg !== undefined) checkWpAngle(wp.gimbalPitchDeg, false, wp);
    if (wp.gimbalYawDeg !== undefined) checkWpAngle(wp.gimbalYawDeg, true, wp);

    const sp = wp.useGlobalSpeed ? mission.config.globalSpeedMs : (wp.speedMs ?? mission.config.globalSpeedMs);
    if (!Number.isFinite(sp) || sp <= 0) {
      addIssue('GIMBAL_LIMIT', 'error', 'INVALID_FLIGHT_SPEED', `Invalid Flight Speed at WP #${wp.index + 1}`,
        `Waypoint speed (${String(sp)} m/s) must be greater than 0 m/s.`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: sp, limitValue: 0.5, unit: 'm/s' });
    } else if (sp > maxSpd) {
      addIssue('GIMBAL_LIMIT', 'error', 'AIRCRAFT_SPEED_EXCEEDED', `Flight Speed Exceeds Hardware Limit at WP #${wp.index + 1}`,
        `Waypoint speed (${sp} m/s) exceeds ${drone.name} max cruise speed (${maxSpd} m/s).`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: sp, limitValue: maxSpd, unit: 'm/s' });
    }

    const acts = wp.actions;
    for (let j = 0; j < acts.length; j++) {
      const act = acts[j];
      if (act.gimbalPitchDeg !== undefined) checkActAngle(act.gimbalPitchDeg, false, wp, act.type);
      if ((act.type === 'gimbalRotate' || act.type === 'gimbalEvenlyRotate') && act.gimbalYawDeg !== undefined) {
        checkActAngle(act.gimbalYawDeg, true, wp, act.type);
      } else if (
        (act.type === 'orientedShoot' || act.type === 'accurateShoot') &&
        act.gimbalYawDeg !== undefined &&
        (!Number.isFinite(act.gimbalYawDeg) || act.gimbalYawDeg < -360 || act.gimbalYawDeg > 360)
      ) {
        addIssue('GIMBAL_LIMIT', 'error', 'ACTION_GIMBAL_YAW_LIMIT', `Action Gimbal Yaw Out of Range at WP #${wp.index + 1}`,
          `Action '${act.type}' gimbal yaw (${String(act.gimbalYawDeg)}°) must be a finite angle within [-360°, 360°].`,
          { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.gimbalYawDeg, limitValue: 360, unit: '°' });
      }
      if (act.gimbalRollDeg !== undefined && (!Number.isFinite(act.gimbalRollDeg) || act.gimbalRollDeg < -45 || act.gimbalRollDeg > 45)) {
        addIssue('GIMBAL_LIMIT', 'error', 'ACTION_GIMBAL_ROLL_LIMIT', `Action Gimbal Roll Out of Range at WP #${wp.index + 1}`,
          `Action '${act.type}' gimbal roll (${String(act.gimbalRollDeg)}°) exceeds [-45°, 45°].`,
          { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.gimbalRollDeg, limitValue: act.gimbalRollDeg < -45 ? -45 : 45, unit: '°' });
      }
      if (act.type === 'zoom' && act.zoomRatio !== undefined) {
        if (!Number.isFinite(act.zoomRatio) || act.zoomRatio <= 0) {
          addIssue('GIMBAL_LIMIT', 'error', 'INVALID_ZOOM_RATIO', `Invalid Zoom Ratio at WP #${wp.index + 1}`,
            `Zoom ratio (${String(act.zoomRatio)}x) must be a finite positive number.`,
            { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.zoomRatio, limitValue: minZoom, unit: 'x' });
        } else if (act.zoomRatio < minZoom || act.zoomRatio > maxZoom) {
          addIssue('GIMBAL_LIMIT', 'warning', 'ZOOM_RATIO_EXCEEDED', `Zoom Exceeds Payload Limit at WP #${wp.index + 1}`,
            `Requested zoom (${act.zoomRatio}x) is outside ${drone.name} range [${minZoom}x, ${maxZoom}x].`,
            { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.zoomRatio, limitValue: act.zoomRatio < minZoom ? minZoom : maxZoom, unit: 'x' });
        }
      }
      if (act.type === 'hover' && act.hoverTimeSec !== undefined && (!Number.isFinite(act.hoverTimeSec) || act.hoverTimeSec <= 0)) {
        addIssue('GIMBAL_LIMIT', 'error', 'INVALID_HOVER_TIME', `Invalid Hover Duration at WP #${wp.index + 1}`,
          `Hover duration (${String(act.hoverTimeSec)}s) must be a finite positive number.`,
          { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.hoverTimeSec, limitValue: 1, unit: 's' });
      }
    }
  }

  // 5. NFZ_CONFLICT (unwrapped spatial index + exact 3D normalized AGL check)
  const nfzMap = new Map<string, NoFlyZone>();
  for (const n of mission.noFlyZones ?? []) nfzMap.set(n.id, n);
  for (const n of options?.noFlyZones ?? []) nfzMap.set(n.id, n);
  const nfzs = Array.from(nfzMap.values());

  if (nfzs.length > 0 && wpLen > 0) {
    const wpValid = new Uint8Array(wpLen), wpLat = new Float64Array(wpLen);
    const wpUnwrappedLng = new Float64Array(wpLen), wpAglArr = new Float64Array(wpLen), wpMslArr = new Float64Array(wpLen);
    let mMinLat = Infinity, mMaxLat = -Infinity, mMinLng = Infinity, mMaxLng = -Infinity;
    let mMinAgl = Infinity, mMaxAgl = -Infinity, validCount = 0, prevRawLng = 0, runLng = 0;

    for (let i = 0; i < wpLen; i++) {
      const wp = waypoints[i];
      if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) continue;
      wpValid[i] = 1; wpLat[i] = wp.lat;
      runLng = validCount === 0 ? wp.lng : runLng + wrapDeltaLngDeg(wp.lng - prevRawLng);
      prevRawLng = wp.lng; validCount++; wpUnwrappedLng[i] = runLng;

      const prof = getProfile(i);
      const msl = resolveWpMsl(wp);
      const agl = prof && Number.isFinite(prof.aglM) ? prof.aglM : msl - resolveWpGnd(wp);
      wpMslArr[i] = msl; wpAglArr[i] = agl;
      if (wp.lat < mMinLat) mMinLat = wp.lat; if (wp.lat > mMaxLat) mMaxLat = wp.lat;
      if (runLng < mMinLng) mMinLng = runLng; if (runLng > mMaxLng) mMaxLng = runLng;
      if (agl < mMinAgl) mMinAgl = agl; if (agl > mMaxAgl) mMaxAgl = agl;
    }

    if (validCount > 0) {
      const mMidLng = (mMinLng + mMaxLng) * 0.5, mLngSpan = mMaxLng - mMinLng, allValid = validCount === wpLen;
      for (const nfz of nfzs) {
        if (!nfz.polygon || nfz.polygon.length < 3) continue;
        const minAlt = Number.isFinite(nfz.minAltM) ? nfz.minAltM! : -Infinity;
        const maxAlt = Number.isFinite(nfz.maxAltM) ? nfz.maxAltM! : Infinity;
        if (minAlt > maxAlt) continue;
        if (!prepDem && (mMaxAgl < minAlt || mMinAgl > maxAlt)) continue;

        let poly = nfz.polygon;
        let hasBadVert = false;
        for (let k = 0; k < poly.length; k++) {
          const v = poly[k];
          if (!v || !isValidWgs84Coord(v.lng, v.lat)) { hasBadVert = true; break; }
        }
        if (hasBadVert) {
          poly = poly.filter((v) => v && isValidWgs84Coord(v.lng, v.lat));
          if (poly.length < 3) continue;
        }

        const prep = preparePolygon2D(poly);
        const nfzLngSpan = prep.maxLng - prep.minLng;
        if (
          prep.maxLat < mMinLat - 1e-9 || prep.minLat > mMaxLat + 1e-9 ||
          Math.abs(wrapDeltaLngDeg(mMidLng - prep.centerLng)) > (mLngSpan + nfzLngSpan) * 0.5 + 1e-7
        ) continue;

        const sev = nfz.severity === 'warning' ? 'warning' : 'error';
        const fastShift = allValid && mLngSpan + nfzLngSpan < 180;
        const shift = fastShift ? Math.round((prep.centerLng - mMidLng) / 360) * 360 : 0;

        for (let i = 0; i < wpLen; i++) {
          if (wpValid[i] === 0) continue;
          const wp = waypoints[i], wpAgl = wpAglArr[i], ay = wpLat[i];

          if (wpAgl >= minAlt && wpAgl <= maxAlt && ay >= prep.minLat - 1e-12 && ay <= prep.maxLat + 1e-12) {
            const hit = fastShift
              ? pointInPreparedPolygonAligned(wpUnwrappedLng[i] + shift, ay, prep)
              : pointInPreparedPolygon(wp.lng, ay, prep);
            if (hit) {
              addIssue('NFZ_CONFLICT', sev, 'WAYPOINT_IN_NFZ', `No-Fly Zone Intrusion: ${nfz.name}`,
                `Waypoint #${wp.index + 1} falls inside No-Fly Zone "${nfz.name}".`,
                { waypointIndex: wp.index, position: wpPos(wp), suggestion: 'Relocate waypoint or adjust polygon boundary outside the restricted airspace.' });
              break;
            }
          }

          if (i < wpLen - 1 && wpValid[i + 1] === 1) {
            const by = wpLat[i + 1], nextAgl = wpAglArr[i + 1];
            if (Math.max(ay, by) < prep.minLat - 1e-9 || Math.min(ay, by) > prep.maxLat + 1e-9) continue;
            if (!prepDem && (Math.max(wpAgl, nextAgl) < minAlt || Math.min(wpAgl, nextAgl) > maxAlt)) continue;

            const next = waypoints[i + 1];
            const intervals = fastShift
              ? preparedPolygonSegmentIntervalsAligned(wpUnwrappedLng[i] + shift, ay, wpUnwrappedLng[i + 1] + shift, by, prep)
              : preparedPolygonSegmentIntervals(wp, next, prep);

            let hitT = -1;
            if (intervals.length > 0) {
              const dLng = wrapDeltaLngDeg(next.lng - wp.lng);
              const sampleDemLeg = Boolean(prepDem) && !isRealTimeSurface;
              const legHoriz = sampleDemLeg ? haversineDistanceM(wp, next) : 0;
              const aMsl = wpMslArr[i], bMsl = wpMslArr[i + 1];
              for (const [t0, t1] of intervals) {
                if (!sampleDemLeg) {
                  const a0 = wpAgl + (nextAgl - wpAgl) * t0, a1 = wpAgl + (nextAgl - wpAgl) * t1;
                  if (Math.max(a0, a1) >= minAlt && Math.min(a0, a1) <= maxAlt) { hitT = (t0 + t1) * 0.5; break; }
                } else {
                  const subSteps = t1 > t0 ? Math.min(500, Math.max(2, Math.ceil((legHoriz * (t1 - t0)) / demCellM))) : 0;
                  let lo = Infinity, hi = -Infinity;
                  for (let k = 0; k <= subSteps; k++) {
                    const tk = subSteps === 0 ? t0 : t0 + ((t1 - t0) * k) / subSteps;
                    const sLng = wrapFastLng(wp.lng + dLng * tk), sLat = ay + (by - ay) * tk;
                    const sGnd = samplePreparedDemEgm96OrNaN(prepDem!, sLng, sLat);
                    const sAgl = !Number.isNaN(sGnd) ? (aMsl + (bMsl - aMsl) * tk) - sGnd : wpAgl + (nextAgl - wpAgl) * tk;
                    if (sAgl < lo) lo = sAgl;
                    if (sAgl > hi) hi = sAgl;
                    if (hi >= minAlt && lo <= maxAlt) { hitT = tk; break; }
                  }
                  if (hitT >= 0) break;
                }
              }
            }

            if (hitT >= 0) {
              addIssue('NFZ_CONFLICT', sev, 'SEGMENT_CROSSES_NFZ', `Flight Leg Crosses NFZ: ${nfz.name}`,
                `Flight leg from WP #${wp.index + 1} to WP #${next.index + 1} intersects No-Fly Zone "${nfz.name}".`,
                {
                  waypointIndex: wp.index,
                  position: { lng: wrapLng180(wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * hitT), lat: ay + (by - ay) * hitT, alt: wp.alt + (next.alt - wp.alt) * hitT },
                  suggestion: 'Insert detour waypoints or adjust altitude above/below the restricted zone.',
                });
              break;
            }
          }
        }
      }
    }
  }

  // 6. BATTERY_ENDURANCE
  const safePct = 100 - reservePct;
  const batPct = stats.estimatedBatteryPct;
  if (batPct > 100 || batPct === Infinity) {
    const splits = stats.batterySplitWaypointIndices;
    const shownSplits = splits.length > 8 ? `${splits.slice(0, 8).map((i) => `#${i + 1}`).join(', ')} (+${splits.length - 8} more)` : splits.map((i) => `#${i + 1}`).join(', ');
    const splitList = shownSplits || 'midpoint';
    const pctText = Number.isFinite(batPct) ? batPct.toFixed(1) : '>100';
    addIssue('BATTERY_ENDURANCE', 'error', 'BATTERY_CAPACITY_EXCEEDED', 'Multi-Battery Mission Required',
      `Estimated battery usage (${pctText}%) exceeds a single battery. Recommend ${stats.recommendedBatteries} batteries (split near WP ${splitList}).`,
      {
        waypointIndex: splits[0], actualValue: Number.isFinite(batPct) ? batPct : 1000, limitValue: 100, unit: '%',
        suggestion: `Split mission into ${stats.recommendedBatteries} sorties or plan battery swap at WP #${(splits[0] ?? Math.floor(wpLen / 2)) + 1}.`,
      });
  } else if (batPct > safePct) {
    addIssue('BATTERY_ENDURANCE', 'warning', 'BATTERY_RESERVE_LOW', 'Low Battery Safety Reserve',
      `Estimated battery consumption (${batPct.toFixed(1)}%) leaves less than ${reservePct}% safety reserve.`,
      { actualValue: batPct, limitValue: safePct, unit: '%', suggestion: 'Increase flight speed moderately or split into two sorties for safe RTH margin.' });
  }

  return { passed: errorCount === 0, errorCount, warningCount, infoCount, issues, domainStatus };
}
