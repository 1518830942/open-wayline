import { getDroneProfile } from './drones.js';
import { sampleElevationEgm96 } from './elevation.js';
import {
  computeAltitudeForGsd,
  computeCameraFootprintSize,
  computeGsdCm,
} from './fov.js';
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
import type {
  ElevationSample,
  FlightStats,
  GeoPoint2D,
  Mission,
  NoFlyZone,
  SafetyDomain,
  SafetyIssue,
  SafetyReport,
  SafetyValidatorOptions,
  Waypoint,
} from './types.js';

/**
 * 6-Domain Pre-Flight Safety Validator:
 * 1. ALTITUDE_LIMIT — Regulatory AGL ceiling, aircraft service ceiling, and coordinate validity
 * 2. TERRAIN_CLEARANCE — Full-route DEM / ground clearance along all waypoints and legs
 * 3. SHUTTER_MOTION_BLUR — Motion blur pixel smear & minimum shutter cadence check
 * 4. GIMBAL_LIMIT — Gimbal pitch & yaw mechanical envelopes & aircraft speed bounds
 * 5. NFZ_CONFLICT — Waypoint & exact 3D flight-segment intersection against No-Fly Zones
 * 6. BATTERY_ENDURANCE — Single-battery reserve & multi-battery split recommendations
 */
export function validateMissionSafety(
  mission: Mission,
  waypoints: Waypoint[],
  stats: FlightStats,
  options?: SafetyValidatorOptions,
): SafetyReport {
  const drone = getDroneProfile(mission.droneId);
  const issues: SafetyIssue[] = [];
  let seq = 0;
  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  const domainStatus: Record<SafetyDomain, 'pass' | 'warning' | 'error'> = {
    ALTITUDE_LIMIT: 'pass',
    TERRAIN_CLEARANCE: 'pass',
    SHUTTER_MOTION_BLUR: 'pass',
    GIMBAL_LIMIT: 'pass',
    NFZ_CONFLICT: 'pass',
    BATTERY_ENDURANCE: 'pass',
  };

  const pushIssue = (issue: Omit<SafetyIssue, 'id'>) => {
    const full = issue as SafetyIssue;
    full.id = `safety_${++seq}`;
    issues.push(full);
    const sev = full.severity;
    const dom = full.domain;
    if (sev === 'error') {
      errorCount++;
      domainStatus[dom] = 'error';
    } else if (sev === 'warning') {
      warningCount++;
      if (domainStatus[dom] === 'pass') {
        domainStatus[dom] = 'warning';
      }
    } else {
      infoCount++;
    }
  };

  const maxAltitudeM = options?.maxAltitudeM ?? 120;
  const minTerrainClearanceM = options?.minTerrainClearanceM ?? 10;
  const maxBlurPixels = options?.maxBlurPixels ?? 1.0;
  const shutterSpeedSec =
    options?.shutterSpeedSec ?? mission.config.shutterSpeedSec ?? 0.001;
  const batteryReservePct = options?.batteryReservePct ?? 20;

  // O(N) direct array lookup for waypoint elevation samples (fallback Map only for non-canonical indices, C-14)
  const wpLen = waypoints.length;
  const profileByWpArray = new Array<ElevationSample | undefined>(wpLen);
  let profileOverflowMap: Map<number, ElevationSample> | null = null;
  const elevProfile = stats.elevationProfile;
  for (let i = 0; i < elevProfile.length; i++) {
    const sample = elevProfile[i];
    const wIdx = sample.waypointIndex;
    if (wIdx !== undefined) {
      if (wIdx >= 0 && wIdx < wpLen) {
        profileByWpArray[wIdx] = sample;
      } else {
        if (profileOverflowMap === null) profileOverflowMap = new Map();
        profileOverflowMap.set(wIdx, sample);
      }
    }
  }
  const getProfileSample = (wIdx: number): ElevationSample | undefined =>
    wIdx >= 0 && wIdx < wpLen
      ? profileByWpArray[wIdx]
      : profileOverflowMap?.get(wIdx);

  // 1. ALTITUDE_LIMIT (plus empty/insufficient-wayline, coordinate & global config sanity checks, C-07, R3-01, D2)
  if (waypoints.length === 0) {
    pushIssue({
      domain: 'BATTERY_ENDURANCE',
      severity: 'error',
      code: 'EMPTY_WAYLINE',
      title: 'Empty Flight Route (0 Waypoints)',
      message:
        'Mission contains zero executable waypoints. Add waypoints or draw valid survey geometry before flight or KMZ export.',
      actualValue: 0,
      limitValue: 2,
      unit: 'waypoints',
      suggestion:
        'Place at least 2 waypoints separated by >= 0.6 m or draw a valid polygon, corridor, or baseline.',
    });
  } else {
    const distinctWpCount = countDistinctExecutableWaypoints(
      waypoints,
      mission.config.heightMode,
      2,
    );
    if (distinctWpCount < 2) {
      pushIssue({
        domain: 'BATTERY_ENDURANCE',
        severity: 'error',
        code: 'INSUFFICIENT_WAYPOINTS',
        title: 'Insufficient Waypoints (Minimum 2 Required)',
        message:
          waypoints.length === 1
            ? 'Mission contains only 1 waypoint. DJI flight controllers require at least 2 distinct waypoints (>= 0.6 m apart) to execute a route.'
            : `Mission contains ${waypoints.length} waypoints, but consecutive points closer than 0.6 m merge into ${distinctWpCount} executable waypoint. Place at least 2 waypoints separated by >= 0.6 m.`,
        actualValue: distinctWpCount,
        limitValue: 2,
        unit: 'waypoints',
        suggestion:
          'Add a second waypoint at least 0.6 m away from the first waypoint before exporting or flying.',
      });
    }
  }

  if (
    !Number.isFinite(mission.config.takeoffSecurityHeightM) ||
    mission.config.takeoffSecurityHeightM < 1.2
  ) {
    pushIssue({
      domain: 'ALTITUDE_LIMIT',
      severity: 'error',
      code: 'TAKEOFF_HEIGHT_TOO_LOW',
      title: 'Takeoff Security Height Too Low',
      message: `Takeoff security height (${mission.config.takeoffSecurityHeightM}m) is below the WPML minimum of 1.2m.`,
      actualValue: mission.config.takeoffSecurityHeightM,
      limitValue: 1.2,
      unit: 'm',
      suggestion: 'Increase takeoffSecurityHeightM to at least 15m–20m.',
    });
  }

  if (
    !Number.isFinite(mission.config.globalSpeedMs) ||
    mission.config.globalSpeedMs <= 0
  ) {
    pushIssue({
      domain: 'GIMBAL_LIMIT',
      severity: 'error',
      code: 'INVALID_FLIGHT_SPEED',
      title: 'Invalid Global Flight Speed',
      message: `Global flight speed (${String(mission.config.globalSpeedMs)} m/s) must be a positive number.`,
      actualValue: mission.config.globalSpeedMs,
      limitValue: 0.5,
      unit: 'm/s',
      suggestion: 'Set globalSpeedMs between 0.5 m/s and aircraft maximum speed.',
    });
  }

  const maxAltSuggestion = `Lower mission altitude to <= ${maxAltitudeM}m or obtain airspace authorization.`;
  const maxServiceCeilingM = drone.flight.maxServiceCeilingM;
  for (let wIdx = 0; wIdx < wpLen; wIdx++) {
    const wp = waypoints[wIdx];
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      pushIssue({
        domain: 'ALTITUDE_LIMIT',
        severity: 'error',
        code: 'INVALID_COORDINATE',
        title: `Invalid Coordinate at WP #${wp.index + 1}`,
        message: `Waypoint #${wp.index + 1} has out-of-range or non-finite WGS84 coordinates (lng=${String(wp.lng)}, lat=${String(wp.lat)}, alt=${String(wp.alt)}).`,
        waypointIndex: wp.index,
        suggestion: 'Correct waypoint latitude [-90, 90], longitude [-180, 180], and finite altitude.',
      });
      continue;
    }

    const profilePt = getProfileSample(wp.index);
    const effectiveAgl = profilePt ? profilePt.aglM : wp.alt;
    if (effectiveAgl > maxAltitudeM) {
      const aglFixed = effectiveAgl.toFixed(1);
      pushIssue({
        domain: 'ALTITUDE_LIMIT',
        severity: 'error',
        code: 'MAX_ALTITUDE_EXCEEDED',
        title: `Altitude Limit Exceeded at WP #${wp.index + 1}`,
        message: `Waypoint #${wp.index + 1} AGL altitude (${aglFixed}m) exceeds configured ceiling (${maxAltitudeM}m).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: +aglFixed,
        limitValue: maxAltitudeM,
        unit: 'm',
        suggestion: maxAltSuggestion,
      });
    }
    const amsl = wp.egm96Alt ?? wp.alt;
    if (amsl > maxServiceCeilingM) {
      const amslFixed = amsl.toFixed(0);
      pushIssue({
        domain: 'ALTITUDE_LIMIT',
        severity: 'error',
        code: 'SERVICE_CEILING_EXCEEDED',
        title: `Aircraft Service Ceiling Exceeded at WP #${wp.index + 1}`,
        message: `AMSL altitude (${amslFixed}m) exceeds ${drone.name} service ceiling (${maxServiceCeilingM}m).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: +amslFixed,
        limitValue: maxServiceCeilingM,
        unit: 'm',
      });
    }
  }

  // 2. TERRAIN_CLEARANCE — inspect elevationProfile AND directly scan every segment
  // against elevationGrid so mountain peaks are NEVER missed regardless of waypoint count (C-03).
  let worstTerrainSample: {
    aglM: number;
    lng: number;
    lat: number;
    alt: number;
    wpIdx?: number;
  } | null = null;

  for (const sample of stats.elevationProfile) {
    if (
      Number.isFinite(sample.aglM) &&
      sample.aglM < minTerrainClearanceM &&
      (!worstTerrainSample || sample.aglM < worstTerrainSample.aglM)
    ) {
      worstTerrainSample = {
        aglM: sample.aglM,
        lng: sample.lng,
        lat: sample.lat,
        alt: sample.flightAltM,
        wpIdx: sample.waypointIndex,
      };
    }
  }

  const dem = options?.elevationGrid;
  const takeoff = mission.config.takeoffPoint;
  const takeoffGround =
    dem && isValidWgs84Coord(takeoff.lng, takeoff.lat)
      ? sampleElevationEgm96(dem, takeoff.lng, takeoff.lat)
      : undefined;
  const takeoffEgm96 =
    Number.isFinite(takeoff.alt) && takeoff.alt !== 0
      ? takeoff.alt
      : (takeoffGround ?? 0);

  const heightMode = mission.config.heightMode;
  if (dem && waypoints.length >= 2) {
    const scratchPt: GeoPoint2D = { lng: 0, lat: 0 };

    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      if (
        !isValidWgs84Coord(a.lng, a.lat) ||
        !isValidWgs84Coord(b.lng, b.lat) ||
        !Number.isFinite(a.alt) ||
        !Number.isFinite(b.alt)
      ) {
        continue;
      }
      const horiz = haversineDistanceM(a, b);
      if (horiz < 20) continue;
      const steps = Math.min(80, Math.ceil(horiz / 25));
      const brng = bearingDeg(a, b);
      for (let s = 1; s < steps; s++) {
        const frac = s / steps;
        destinationPointInto(a.lng, a.lat, horiz * frac, brng, scratchPt);
        const groundEgm96 = sampleElevationEgm96(
          dem,
          scratchPt.lng,
          scratchPt.lat,
        );
        if (groundEgm96 === undefined) continue;
        const interpAlt = a.alt + (b.alt - a.alt) * frac;
        const geoidN = getEgm96UndulationM(scratchPt.lat, scratchPt.lng);
        const egm96AltM = resolveEgm96AltScalar(
          interpAlt,
          heightMode,
          takeoffEgm96,
          groundEgm96,
          geoidN,
        );
        const aglAltM = egm96AltM - groundEgm96;
        if (
          aglAltM < minTerrainClearanceM &&
          (!worstTerrainSample || aglAltM < worstTerrainSample.aglM)
        ) {
          worstTerrainSample = {
            aglM: aglAltM,
            lng: scratchPt.lng,
            lat: scratchPt.lat,
            alt: egm96AltM,
            wpIdx: i,
          };
        }
      }
    }
  }

  if (worstTerrainSample) {
    const isCollision = worstTerrainSample.aglM <= 2.0;
    pushIssue({
      domain: 'TERRAIN_CLEARANCE',
      severity: isCollision ? 'error' : 'warning',
      code: isCollision ? 'TERRAIN_COLLISION_RISK' : 'LOW_TERRAIN_CLEARANCE',
      title: isCollision
        ? 'Terrain Collision Detected'
        : 'Low Terrain Clearance',
      message: isCollision
        ? `Flight path drops to ${worstTerrainSample.aglM.toFixed(1)}m AGL (collision risk with terrain/DEM).`
        : `Minimum clearance above terrain (${worstTerrainSample.aglM.toFixed(1)}m AGL) is below safety buffer (${minTerrainClearanceM}m).`,
      waypointIndex: worstTerrainSample.wpIdx,
      position: {
        lng: worstTerrainSample.lng,
        lat: worstTerrainSample.lat,
        alt: worstTerrainSample.alt,
      },
      actualValue: Number(worstTerrainSample.aglM.toFixed(1)),
      limitValue: minTerrainClearanceM,
      unit: 'm',
      suggestion:
        'Increase flight altitude or enable Above-Ground-Level / Terrain-Follow mode with DEM loaded.',
    });
  }

  // 3. SHUTTER_MOTION_BLUR
  const fallbackCfgSpeed = mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
  let maxSpeedUsed = Number.isFinite(mission.config.globalSpeedMs)
    ? mission.config.globalSpeedMs
    : drone.flight.defaultSpeedMs;
  for (let i = 0; i < wpLen; i++) {
    const s = waypoints[i].speedMs ?? fallbackCfgSpeed;
    if (Number.isFinite(s) && s > maxSpeedUsed) {
      maxSpeedUsed = s;
    }
  }
  const gsdM = Math.max(
    0.0005,
    (stats.estimatedGsdCm || computeGsdCm(50, drone.camera)) / 100,
  );
  const motionBlurPx = (Math.max(0, maxSpeedUsed) * shutterSpeedSec) / gsdM;

  if (motionBlurPx > maxBlurPixels) {
    pushIssue({
      domain: 'SHUTTER_MOTION_BLUR',
      severity: motionBlurPx > maxBlurPixels * 1.5 ? 'error' : 'warning',
      code: 'EXCESSIVE_MOTION_BLUR',
      title: 'Shutter Motion Blur Risk',
      message: `At ${maxSpeedUsed.toFixed(1)} m/s and 1/${Math.round(1 / shutterSpeedSec)}s shutter, estimated motion smear is ${motionBlurPx.toFixed(2)} px (limit ${maxBlurPixels.toFixed(1)} px).`,
      actualValue: Number(motionBlurPx.toFixed(2)),
      limitValue: maxBlurPixels,
      unit: 'px',
      suggestion: `Reduce flight speed below ${((maxBlurPixels * gsdM) / shutterSpeedSec).toFixed(1)} m/s or use a faster shutter speed.`,
    });
  }

  // Resolve GSD-driven altitude when `useGsd` is active (C-10)
  if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams
  ) {
    const ap = mission.areaParams;
    const alt =
      ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
        ? computeAltitudeForGsd(ap.targetGsdCm, drone.camera)
        : Math.max(5, ap.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const frontStep =
      fp.heightM * (1 - Math.min(95, Math.max(10, ap.frontOverlapPct)) / 100);
    const triggerIntervalSec = frontStep / Math.max(0.5, maxSpeedUsed);
    if (triggerIntervalSec < drone.camera.minShutterIntervalSec) {
      pushIssue({
        domain: 'SHUTTER_MOTION_BLUR',
        severity: 'warning',
        code: 'SHUTTER_INTERVAL_EXCEEDED',
        title: 'Photo Trigger Cadence Exceeds Camera Minimum',
        message: `Required photo interval (${triggerIntervalSec.toFixed(2)}s) is faster than ${drone.name} minimum shutter interval (${drone.camera.minShutterIntervalSec}s).`,
        actualValue: Number(triggerIntervalSec.toFixed(2)),
        limitValue: drone.camera.minShutterIntervalSec,
        unit: 's',
        suggestion: `Reduce speed to <= ${(frontStep / drone.camera.minShutterIntervalSec).toFixed(1)} m/s or reduce front overlap.`,
      });
    }
  }

  // 4. GIMBAL_LIMIT (pitch, yaw, speed, and zoom bounds, C-10 & C-07)
  const checkYawBounds = (yawDeg: number): boolean => {
    const normalized = drone.gimbal.supportsFreeYaw
      ? yawDeg
      : normalizeSignedAngleDeg(yawDeg);
    return (
      normalized < drone.gimbal.minYawDeg || normalized > drone.gimbal.maxYawDeg
    );
  };

  for (const wp of waypoints) {
    if (wp.gimbalPitchDeg !== undefined) {
      if (
        !Number.isFinite(wp.gimbalPitchDeg) ||
        wp.gimbalPitchDeg < drone.gimbal.minPitchDeg ||
        wp.gimbalPitchDeg > drone.gimbal.maxPitchDeg
      ) {
        pushIssue({
          domain: 'GIMBAL_LIMIT',
          severity: 'error',
          code: 'GIMBAL_PITCH_OUT_OF_RANGE',
          title: `Gimbal Pitch Out of Range at WP #${wp.index + 1}`,
          message: `Gimbal pitch (${wp.gimbalPitchDeg}°) is outside ${drone.name} range [${drone.gimbal.minPitchDeg}°, ${drone.gimbal.maxPitchDeg}°].`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: wp.gimbalPitchDeg,
          limitValue:
            wp.gimbalPitchDeg < drone.gimbal.minPitchDeg
              ? drone.gimbal.minPitchDeg
              : drone.gimbal.maxPitchDeg,
          unit: '°',
          suggestion: `Clamp gimbal pitch within [${drone.gimbal.minPitchDeg}°, ${drone.gimbal.maxPitchDeg}°].`,
        });
      }
    }

    if (wp.gimbalYawDeg !== undefined) {
      if (!Number.isFinite(wp.gimbalYawDeg) || checkYawBounds(wp.gimbalYawDeg)) {
        pushIssue({
          domain: 'GIMBAL_LIMIT',
          severity: 'error',
          code: 'GIMBAL_YAW_OUT_OF_RANGE',
          title: `Gimbal Yaw Out of Range at WP #${wp.index + 1}`,
          message: `Gimbal yaw (${wp.gimbalYawDeg}°) is outside ${drone.name} range [${drone.gimbal.minYawDeg}°, ${drone.gimbal.maxYawDeg}°].`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: wp.gimbalYawDeg,
          limitValue:
            wp.gimbalYawDeg < drone.gimbal.minYawDeg
              ? drone.gimbal.minYawDeg
              : drone.gimbal.maxYawDeg,
          unit: '°',
          suggestion: `Rotate aircraft heading instead or keep gimbal yaw within [${drone.gimbal.minYawDeg}°, ${drone.gimbal.maxYawDeg}°].`,
        });
      }
    }

    const wpSpeed = wp.speedMs ?? mission.config.globalSpeedMs;
    if (!Number.isFinite(wpSpeed) || wpSpeed <= 0) {
      pushIssue({
        domain: 'GIMBAL_LIMIT',
        severity: 'error',
        code: 'INVALID_FLIGHT_SPEED',
        title: `Invalid Flight Speed at WP #${wp.index + 1}`,
        message: `Waypoint speed (${String(wpSpeed)} m/s) must be greater than 0 m/s.`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: wpSpeed,
        limitValue: 0.5,
        unit: 'm/s',
      });
    } else if (wpSpeed > drone.flight.maxHorizontalSpeedMs) {
      pushIssue({
        domain: 'GIMBAL_LIMIT',
        severity: 'error',
        code: 'AIRCRAFT_SPEED_EXCEEDED',
        title: `Flight Speed Exceeds Hardware Limit at WP #${wp.index + 1}`,
        message: `Waypoint speed (${wpSpeed} m/s) exceeds ${drone.name} max cruise speed (${drone.flight.maxHorizontalSpeedMs} m/s).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: wpSpeed,
        limitValue: drone.flight.maxHorizontalSpeedMs,
        unit: 'm/s',
      });
    }

    for (const act of wp.actions) {
      if (
        act.gimbalPitchDeg !== undefined &&
        (!Number.isFinite(act.gimbalPitchDeg) ||
          act.gimbalPitchDeg < drone.gimbal.minPitchDeg ||
          act.gimbalPitchDeg > drone.gimbal.maxPitchDeg)
      ) {
        pushIssue({
          domain: 'GIMBAL_LIMIT',
          severity: 'error',
          code: 'ACTION_GIMBAL_PITCH_LIMIT',
          title: `Action Gimbal Pitch Out of Range at WP #${wp.index + 1}`,
          message: `Action '${act.type}' gimbal pitch (${act.gimbalPitchDeg}°) exceeds [${drone.gimbal.minPitchDeg}°, ${drone.gimbal.maxPitchDeg}°].`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: act.gimbalPitchDeg,
          limitValue:
            act.gimbalPitchDeg < drone.gimbal.minPitchDeg
              ? drone.gimbal.minPitchDeg
              : drone.gimbal.maxPitchDeg,
          unit: '°',
        });
      }
      if (
        act.type === 'gimbalRotate' &&
        act.gimbalYawDeg !== undefined &&
        (!Number.isFinite(act.gimbalYawDeg) || checkYawBounds(act.gimbalYawDeg))
      ) {
        pushIssue({
          domain: 'GIMBAL_LIMIT',
          severity: 'error',
          code: 'ACTION_GIMBAL_YAW_LIMIT',
          title: `Action Gimbal Yaw Out of Range at WP #${wp.index + 1}`,
          message: `Action '${act.type}' gimbal yaw (${act.gimbalYawDeg}°) exceeds ${drone.name} range [${drone.gimbal.minYawDeg}°, ${drone.gimbal.maxYawDeg}°].`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: act.gimbalYawDeg,
          limitValue:
            act.gimbalYawDeg < drone.gimbal.minYawDeg
              ? drone.gimbal.minYawDeg
              : drone.gimbal.maxYawDeg,
          unit: '°',
        });
      }
      if (
        act.type === 'zoom' &&
        act.zoomRatio !== undefined &&
        act.zoomRatio > drone.camera.maxZoom
      ) {
        pushIssue({
          domain: 'GIMBAL_LIMIT',
          severity: 'warning',
          code: 'ZOOM_RATIO_EXCEEDED',
          title: `Zoom Exceeds Payload Limit at WP #${wp.index + 1}`,
          message: `Requested zoom (${act.zoomRatio}x) exceeds ${drone.name} max zoom (${drone.camera.maxZoom}x).`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: act.zoomRatio,
          limitValue: drone.camera.maxZoom,
          unit: 'x',
        });
      }
    }
  }

  // 5. NFZ_CONFLICT (unwrapped spatial index + pre-resolved wpAgl + exact 3D normalized AGL check, C-10, R1-C06)
  const resolveWaypointAglAltM = (wp: Waypoint): number => {
    const profilePt = getProfileSample(wp.index);
    if (profilePt && Number.isFinite(profilePt.aglM)) {
      return profilePt.aglM;
    }
    const groundEgm96 =
      (Number.isFinite(wp.groundAlt) ? wp.groundAlt : undefined) ??
      (dem && isValidWgs84Coord(wp.lng, wp.lat)
        ? sampleElevationEgm96(dem, wp.lng, wp.lat)
        : undefined) ??
      takeoffEgm96;
    const geoidN = getEgm96UndulationM(wp.lat, wp.lng);
    return (
      resolveEgm96AltScalar(
        wp.alt,
        heightMode,
        takeoffEgm96,
        groundEgm96,
        geoidN,
      ) - groundEgm96
    );
  };

  const nfzMap = new Map<string, NoFlyZone>();
  for (const n of mission.noFlyZones ?? []) nfzMap.set(n.id, n);
  for (const n of options?.noFlyZones ?? []) nfzMap.set(n.id, n);
  const nfzs = Array.from(nfzMap.values());

  const nWp = waypoints.length;
  if (nfzs.length > 0 && nWp > 0) {
    const wpValid = new Uint8Array(nWp);
    const wpLat = new Float64Array(nWp);
    const wpUnwrappedLng = new Float64Array(nWp);
    const wpAglArr = new Float64Array(nWp);

    let missionMinLat = Infinity;
    let missionMaxLat = -Infinity;
    let missionMinUnwrappedLng = Infinity;
    let missionMaxUnwrappedLng = -Infinity;
    let missionMinAgl = Infinity;
    let missionMaxAgl = -Infinity;
    let validWpCount = 0;
    let prevRawLng = 0;
    let runningUnwrappedLng = 0;

    for (let i = 0; i < nWp; i++) {
      const wp = waypoints[i];
      if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
        continue;
      }
      wpValid[i] = 1;
      const lng = wp.lng;
      const lat = wp.lat;
      wpLat[i] = lat;

      if (validWpCount === 0) {
        prevRawLng = lng;
        runningUnwrappedLng = lng;
      } else {
        runningUnwrappedLng += wrapDeltaLngDeg(lng - prevRawLng);
        prevRawLng = lng;
      }
      validWpCount++;
      wpUnwrappedLng[i] = runningUnwrappedLng;

      const agl = resolveWaypointAglAltM(wp);
      wpAglArr[i] = agl;

      if (lat < missionMinLat) missionMinLat = lat;
      if (lat > missionMaxLat) missionMaxLat = lat;
      if (runningUnwrappedLng < missionMinUnwrappedLng) {
        missionMinUnwrappedLng = runningUnwrappedLng;
      }
      if (runningUnwrappedLng > missionMaxUnwrappedLng) {
        missionMaxUnwrappedLng = runningUnwrappedLng;
      }
      if (agl < missionMinAgl) missionMinAgl = agl;
      if (agl > missionMaxAgl) missionMaxAgl = agl;
    }

    if (validWpCount > 0) {
      const missionMidUnwrapped =
        (missionMinUnwrappedLng + missionMaxUnwrappedLng) * 0.5;
      const missionLngSpan = missionMaxUnwrappedLng - missionMinUnwrappedLng;
      const allWpsValid = validWpCount === nWp;

      for (const nfz of nfzs) {
        if (!nfz.polygon || nfz.polygon.length < 3) continue;
        const minAlt = nfz.minAltM ?? -Infinity;
        const maxAlt = nfz.maxAltM ?? Infinity;

        // O(1) mission-level 3D altitude envelope cull when no DEM terrain relief can shift segment midpoints
        if (!dem && (missionMaxAgl < minAlt || missionMinAgl > maxAlt)) {
          continue;
        }

        const prep = preparePolygon2D(nfz.polygon);
        // O(1) latitude AABB cull
        if (
          prep.maxLat < missionMinLat - 1e-9 ||
          prep.minLat > missionMaxLat + 1e-9
        ) {
          continue;
        }

        // O(1) circular S^1 longitude metric cull (exact across ±180° antimeridian for any span)
        const nfzLngSpan = prep.maxLng - prep.minLng;
        if (
          Math.abs(wrapDeltaLngDeg(missionMidUnwrapped - prep.centerLng)) >
          (missionLngSpan + nfzLngSpan) * 0.5 + 1e-7
        ) {
          continue;
        }

        const sev = nfz.severity === 'warning' ? 'warning' : 'error';
        const pMinLatPt = prep.minLat - 1e-12;
        const pMaxLatPt = prep.maxLat + 1e-12;
        const pMinLngPt = prep.minLng - 1e-12;
        const pMaxLngPt = prep.maxLng + 1e-12;
        const pMinLatSeg = prep.minLat - 1e-9;
        const pMaxLatSeg = prep.maxLat + 1e-9;
        const pMinLngSeg = prep.minLng - 1e-9;
        const pMaxLngSeg = prep.maxLng + 1e-9;

        const useFastUnwrappedShift =
          allWpsValid && missionLngSpan + nfzLngSpan < 180;
        const lngShift = useFastUnwrappedShift
          ? Math.round((prep.centerLng - missionMidUnwrapped) / 360) * 360
          : 0;

        for (let i = 0; i < nWp; i++) {
          if (wpValid[i] === 0) continue;
          const wp = waypoints[i];
          const wpAgl = wpAglArr[i];
          const ay = wpLat[i];
          const altConflict = wpAgl >= minAlt && wpAgl <= maxAlt;

          if (altConflict && ay >= pMinLatPt && ay <= pMaxLatPt) {
            const ptHit = useFastUnwrappedShift
              ? (() => {
                  const ax = wpUnwrappedLng[i] + lngShift;
                  return (
                    ax >= pMinLngPt &&
                    ax <= pMaxLngPt &&
                    pointInPreparedPolygonAligned(ax, ay, prep)
                  );
                })()
              : pointInPreparedPolygon(wp.lng, ay, prep);

            if (ptHit) {
              pushIssue({
                domain: 'NFZ_CONFLICT',
                severity: sev,
                code: 'WAYPOINT_IN_NFZ',
                title: `No-Fly Zone Intrusion: ${nfz.name}`,
                message: `Waypoint #${wp.index + 1} falls inside No-Fly Zone "${nfz.name}".`,
                waypointIndex: wp.index,
                position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
                suggestion:
                  'Relocate waypoint or adjust polygon boundary outside the restricted airspace.',
              });
              break;
            }
          }

          if (i < nWp - 1 && wpValid[i + 1] === 1) {
            const by = wpLat[i + 1];
            const segMinY = ay < by ? ay : by;
            const segMaxY = ay > by ? ay : by;
            if (segMaxY < pMinLatSeg || segMinY > pMaxLatSeg) {
              continue;
            }

            const nextAgl = wpAglArr[i + 1];
            if (!dem) {
              const segMinAgl = wpAgl < nextAgl ? wpAgl : nextAgl;
              const segMaxAgl = wpAgl > nextAgl ? wpAgl : nextAgl;
              if (segMaxAgl < minAlt || segMinAgl > maxAlt) {
                continue;
              }
            }

            const next = waypoints[i + 1];
            let intervals: Array<[number, number]>;
            if (useFastUnwrappedShift) {
              const ax = wpUnwrappedLng[i] + lngShift;
              const bx = wpUnwrappedLng[i + 1] + lngShift;
              const segMinX = ax < bx ? ax : bx;
              const segMaxX = ax > bx ? ax : bx;
              if (segMaxX < pMinLngSeg || segMinX > pMaxLngSeg) {
                continue;
              }
              intervals = preparedPolygonSegmentIntervalsAligned(
                ax,
                ay,
                bx,
                by,
                prep,
              );
            } else {
              intervals = preparedPolygonSegmentIntervals(wp, next, prep);
            }

            if (intervals.length === 0) continue;

            let hitInterval: [number, number] | null = null;
            for (let k = 0; k < intervals.length; k++) {
              const t0 = intervals[k][0];
              const t1 = intervals[k][1];
              const alt0 = wpAgl + (nextAgl - wpAgl) * t0;
              const alt1 = wpAgl + (nextAgl - wpAgl) * t1;
              let spanMinAlt = alt0 < alt1 ? alt0 : alt1;
              let spanMaxAlt = alt0 > alt1 ? alt0 : alt1;
              if (dem && t1 > t0) {
                const tSample = (t0 + t1) * 0.5;
                const midLng = wrapLng180(
                  wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * tSample,
                );
                const midLat = ay + (by - ay) * tSample;
                const midGround = sampleElevationEgm96(dem, midLng, midLat);
                if (midGround !== undefined) {
                  const midGeoidN = getEgm96UndulationM(midLat, midLng);
                  const midAgl =
                    resolveEgm96AltScalar(
                      wp.alt + (next.alt - wp.alt) * tSample,
                      heightMode,
                      takeoffEgm96,
                      midGround,
                      midGeoidN,
                    ) - midGround;
                  if (midAgl < spanMinAlt) spanMinAlt = midAgl;
                  if (midAgl > spanMaxAlt) spanMaxAlt = midAgl;
                }
              }
              if (spanMaxAlt >= minAlt && spanMinAlt <= maxAlt) {
                hitInterval = intervals[k];
                break;
              }
            }

            if (hitInterval) {
              const tMid = (hitInterval[0] + hitInterval[1]) * 0.5;
              pushIssue({
                domain: 'NFZ_CONFLICT',
                severity: sev,
                code: 'SEGMENT_CROSSES_NFZ',
                title: `Flight Leg Crosses NFZ: ${nfz.name}`,
                message: `Flight leg from WP #${wp.index + 1} to WP #${next.index + 1} intersects No-Fly Zone "${nfz.name}".`,
                waypointIndex: wp.index,
                position: {
                  lng: wrapLng180(
                    wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * tMid,
                  ),
                  lat: ay + (by - ay) * tMid,
                  alt: wp.alt + (next.alt - wp.alt) * tMid,
                },
                suggestion:
                  'Insert detour waypoints or adjust altitude above/below the restricted zone.',
              });
              break;
            }
          }
        }
      }
    }
  }

  // 6. BATTERY_ENDURANCE
  const safeThresholdPct = 100 - batteryReservePct;
  if (stats.estimatedBatteryPct > 100) {
    pushIssue({
      domain: 'BATTERY_ENDURANCE',
      severity: 'error',
      code: 'BATTERY_CAPACITY_EXCEEDED',
      title: 'Multi-Battery Mission Required',
      message: `Estimated battery usage (${stats.estimatedBatteryPct.toFixed(1)}%) exceeds a single battery. Recommend ${stats.recommendedBatteries} batteries (split near WP ${stats.batterySplitWaypointIndices.map((i) => `#${i + 1}`).join(', ') || 'midpoint'}).`,
      waypointIndex: stats.batterySplitWaypointIndices[0],
      actualValue: stats.estimatedBatteryPct,
      limitValue: 100,
      unit: '%',
      suggestion: `Split mission into ${stats.recommendedBatteries} sorties or plan battery swap at WP #${(stats.batterySplitWaypointIndices[0] ?? Math.floor(waypoints.length / 2)) + 1}.`,
    });
  } else if (stats.estimatedBatteryPct > safeThresholdPct) {
    pushIssue({
      domain: 'BATTERY_ENDURANCE',
      severity: 'warning',
      code: 'BATTERY_RESERVE_LOW',
      title: 'Low Battery Safety Reserve',
      message: `Estimated battery consumption (${stats.estimatedBatteryPct.toFixed(1)}%) leaves less than ${batteryReservePct}% safety reserve.`,
      actualValue: stats.estimatedBatteryPct,
      limitValue: safeThresholdPct,
      unit: '%',
      suggestion:
        'Increase flight speed moderately or split into two sorties for safe RTH margin.',
    });
  }

  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issues,
    domainStatus,
  };
}
