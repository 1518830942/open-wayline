import { getDroneProfile } from './drones.js';
import { resolveTakeoffEgm96, sampleElevationEgm96 } from './elevation.js';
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

  const maxAltM = options?.maxAltitudeM ?? 120;
  const minClearanceM = options?.minTerrainClearanceM ?? 10;
  const maxBlurPx = options?.maxBlurPixels ?? 1.0;
  const shutterSec = options?.shutterSpeedSec ?? mission.config.shutterSpeedSec ?? 0.001;
  const reservePct = options?.batteryReservePct ?? 20;

  // O(N) direct array lookup for waypoint elevation samples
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
  const getProfile = (wIdx: number): ElevationSample | undefined =>
    wIdx >= 0 && wIdx < wpLen ? profileByWp[wIdx] : profileOverflow?.get(wIdx);

  // 1. ALTITUDE_LIMIT + empty/insufficient wayline + global config sanity
  if (wpLen === 0) {
    addIssue('BATTERY_ENDURANCE', 'error', 'EMPTY_WAYLINE', 'Empty Flight Route (0 Waypoints)',
      'Mission contains zero executable waypoints. Add waypoints or draw valid survey geometry before flight or KMZ export.',
      { actualValue: 0, limitValue: 2, unit: 'waypoints', suggestion: 'Place at least 2 waypoints separated by >= 0.6 m or draw a valid polygon, corridor, or baseline.' });
  } else {
    const distinct = countDistinctExecutableWaypoints(waypoints, mission.config.heightMode, 2);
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

  const maxAltSugg = `Lower mission altitude to <= ${maxAltM}m or obtain airspace authorization.`;
  const maxCeiling = drone.flight.maxServiceCeilingM;
  for (let i = 0; i < wpLen; i++) {
    const wp = waypoints[i], n = wp.index + 1;
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      addIssue('ALTITUDE_LIMIT', 'error', 'INVALID_COORDINATE', `Invalid Coordinate at WP #${n}`,
        `Waypoint #${n} has out-of-range or non-finite WGS84 coordinates (lng=${String(wp.lng)}, lat=${String(wp.lat)}, alt=${String(wp.alt)}).`,
        { waypointIndex: wp.index, suggestion: 'Correct waypoint latitude [-90, 90], longitude [-180, 180], and finite altitude.' });
      continue;
    }
    const agl = getProfile(wp.index)?.aglM ?? wp.alt;
    if (agl > maxAltM) {
      const f = agl.toFixed(1);
      addIssue('ALTITUDE_LIMIT', 'error', 'MAX_ALTITUDE_EXCEEDED', `Altitude Limit Exceeded at WP #${n}`,
        `Waypoint #${n} AGL altitude (${f}m) exceeds configured ceiling (${maxAltM}m).`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: +f, limitValue: maxAltM, unit: 'm', suggestion: maxAltSugg });
    }
    const amsl = wp.egm96Alt ?? wp.alt;
    if (amsl > maxCeiling) {
      const f = amsl.toFixed(0);
      addIssue('ALTITUDE_LIMIT', 'error', 'SERVICE_CEILING_EXCEEDED', `Aircraft Service Ceiling Exceeded at WP #${n}`,
        `AMSL altitude (${f}m) exceeds ${drone.name} service ceiling (${maxCeiling}m).`,
        { waypointIndex: wp.index, position: wpPos(wp), actualValue: +f, limitValue: maxCeiling, unit: 'm' });
    }
  }

  // 2. TERRAIN_CLEARANCE — profile + direct DEM leg scan
  let worstT: { aglM: number; lng: number; lat: number; alt: number; wpIdx?: number } | null = null;
  const noteTerrain = (aglM: number, lng: number, lat: number, alt: number, wpIdx?: number): void => {
    if (Number.isFinite(aglM) && aglM < minClearanceM && (!worstT || aglM < worstT.aglM)) {
      worstT = { aglM, lng, lat, alt, wpIdx };
    }
  };
  for (const s of stats.elevationProfile) noteTerrain(s.aglM, s.lng, s.lat, s.flightAltM, s.waypointIndex);

  const dem = options?.elevationGrid;
  const takeoffEgm96 = resolveTakeoffEgm96(mission.config.takeoffPoint, dem);
  const heightMode = mission.config.heightMode;
  if (dem && wpLen >= 2) {
    const scratch: GeoPoint2D = { lng: 0, lat: 0 };
    for (let i = 0; i < wpLen - 1; i++) {
      const a = waypoints[i], b = waypoints[i + 1];
      if (!isValidWgs84Coord(a.lng, a.lat) || !isValidWgs84Coord(b.lng, b.lat) || !Number.isFinite(a.alt) || !Number.isFinite(b.alt)) continue;
      const horiz = haversineDistanceM(a, b);
      if (horiz < 20) continue;
      const steps = Math.min(80, Math.ceil(horiz / 25)), brng = bearingDeg(a, b);
      for (let s = 1; s < steps; s++) {
        const f = s / steps;
        destinationPointInto(a.lng, a.lat, horiz * f, brng, scratch);
        const gnd = sampleElevationEgm96(dem, scratch.lng, scratch.lat);
        if (gnd === undefined) continue;
        const egm = resolveEgm96AltScalar(a.alt + (b.alt - a.alt) * f, heightMode, takeoffEgm96, gnd, getEgm96UndulationM(scratch.lat, scratch.lng));
        noteTerrain(egm - gnd, scratch.lng, scratch.lat, egm, i);
      }
    }
  }
  if (worstT) {
    const t = worstT as { aglM: number; lng: number; lat: number; alt: number; wpIdx?: number };
    const col = t.aglM <= 2.0;
    addIssue('TERRAIN_CLEARANCE', col ? 'error' : 'warning', col ? 'TERRAIN_COLLISION_RISK' : 'LOW_TERRAIN_CLEARANCE',
      col ? 'Terrain Collision Detected' : 'Low Terrain Clearance',
      col ? `Flight path drops to ${t.aglM.toFixed(1)}m AGL (collision risk with terrain/DEM).`
          : `Minimum clearance above terrain (${t.aglM.toFixed(1)}m AGL) is below safety buffer (${minClearanceM}m).`,
      {
        waypointIndex: t.wpIdx, position: { lng: t.lng, lat: t.lat, alt: t.alt },
        actualValue: Number(t.aglM.toFixed(1)), limitValue: minClearanceM, unit: 'm',
        suggestion: 'Increase flight altitude or enable Above-Ground-Level / Terrain-Follow mode with DEM loaded.',
      });
  }

  // 3. SHUTTER_MOTION_BLUR
  const fbSpeed = mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
  let maxSpeed = Number.isFinite(mission.config.globalSpeedMs) ? mission.config.globalSpeedMs : drone.flight.defaultSpeedMs;
  for (let i = 0; i < wpLen; i++) {
    const s = waypoints[i].speedMs ?? fbSpeed;
    if (Number.isFinite(s) && s > maxSpeed) maxSpeed = s;
  }
  const gsdM = Math.max(0.0005, (stats.estimatedGsdCm || computeGsdCm(50, drone.camera)) / 100);
  const blurPx = (Math.max(0, maxSpeed) * shutterSec) / gsdM;
  if (blurPx > maxBlurPx) {
    addIssue('SHUTTER_MOTION_BLUR', blurPx > maxBlurPx * 1.5 ? 'error' : 'warning', 'EXCESSIVE_MOTION_BLUR', 'Shutter Motion Blur Risk',
      `At ${maxSpeed.toFixed(1)} m/s and 1/${Math.round(1 / shutterSec)}s shutter, estimated motion smear is ${blurPx.toFixed(2)} px (limit ${maxBlurPx.toFixed(1)} px).`,
      { actualValue: Number(blurPx.toFixed(2)), limitValue: maxBlurPx, unit: 'px', suggestion: `Reduce flight speed below ${((maxBlurPx * gsdM) / shutterSec).toFixed(1)} m/s or use a faster shutter speed.` });
  }
  if ((mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams) {
    const ap = mission.areaParams;
    const alt = ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
      ? computeAltitudeForGsd(ap.targetGsdCm, drone.camera)
      : Math.max(5, ap.altitudeM || mission.config.globalAltitudeM || 80);
    const frontStep = computeCameraFootprintSize(alt, drone.camera).heightM * (1 - Math.min(95, Math.max(10, ap.frontOverlapPct)) / 100);
    const interval = frontStep / Math.max(0.5, maxSpeed);
    if (interval < drone.camera.minShutterIntervalSec) {
      addIssue('SHUTTER_MOTION_BLUR', 'warning', 'SHUTTER_INTERVAL_EXCEEDED', 'Photo Trigger Cadence Exceeds Camera Minimum',
        `Required photo interval (${interval.toFixed(2)}s) is faster than ${drone.name} minimum shutter interval (${drone.camera.minShutterIntervalSec}s).`,
        { actualValue: Number(interval.toFixed(2)), limitValue: drone.camera.minShutterIntervalSec, unit: 's', suggestion: `Reduce speed to <= ${(frontStep / drone.camera.minShutterIntervalSec).toFixed(1)} m/s or reduce front overlap.` });
    }
  }

  // 4. GIMBAL_LIMIT (guard bounds before formatting any issue strings)
  const { minPitchDeg, maxPitchDeg, minYawDeg, maxYawDeg, supportsFreeYaw } = drone.gimbal;
  const maxSpd = drone.flight.maxHorizontalSpeedMs, maxZoom = drone.camera.maxZoom;
  const checkWpAngle = (val: number | undefined, isYaw: boolean, wp: Waypoint): void => {
    if (val === undefined) return;
    const lo = isYaw ? minYawDeg : minPitchDeg, hi = isYaw ? maxYawDeg : maxPitchDeg;
    const cmp = isYaw && !supportsFreeYaw ? normalizeSignedAngleDeg(val) : val;
    if (Number.isFinite(val) && cmp >= lo && cmp <= hi) return;
    const n = wp.index + 1;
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
    if (val === undefined) return;
    const lo = isYaw ? minYawDeg : minPitchDeg, hi = isYaw ? maxYawDeg : maxPitchDeg;
    const cmp = isYaw && !supportsFreeYaw ? normalizeSignedAngleDeg(val) : val;
    if (Number.isFinite(val) && cmp >= lo && cmp <= hi) return;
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

  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (wp.gimbalPitchDeg !== undefined) checkWpAngle(wp.gimbalPitchDeg, false, wp);
    if (wp.gimbalYawDeg !== undefined) checkWpAngle(wp.gimbalYawDeg, true, wp);

    const sp = wp.speedMs ?? mission.config.globalSpeedMs;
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
      if (act.type === 'gimbalRotate' && act.gimbalYawDeg !== undefined) checkActAngle(act.gimbalYawDeg, true, wp, act.type);
      if (act.type === 'zoom' && act.zoomRatio !== undefined && act.zoomRatio > maxZoom) {
        addIssue('GIMBAL_LIMIT', 'warning', 'ZOOM_RATIO_EXCEEDED', `Zoom Exceeds Payload Limit at WP #${wp.index + 1}`,
          `Requested zoom (${act.zoomRatio}x) exceeds ${drone.name} max zoom (${maxZoom}x).`,
          { waypointIndex: wp.index, position: wpPos(wp), actualValue: act.zoomRatio, limitValue: maxZoom, unit: 'x' });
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
    const wpUnwrappedLng = new Float64Array(wpLen), wpAglArr = new Float64Array(wpLen);
    let mMinLat = Infinity, mMaxLat = -Infinity, mMinLng = Infinity, mMaxLng = -Infinity;
    let mMinAgl = Infinity, mMaxAgl = -Infinity, validCount = 0, prevRawLng = 0, runLng = 0;

    for (let i = 0; i < wpLen; i++) {
      const wp = waypoints[i];
      if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) continue;
      wpValid[i] = 1; wpLat[i] = wp.lat;
      runLng = validCount === 0 ? wp.lng : runLng + wrapDeltaLngDeg(wp.lng - prevRawLng);
      prevRawLng = wp.lng; validCount++; wpUnwrappedLng[i] = runLng;

      const prof = getProfile(wp.index);
      const agl = prof && Number.isFinite(prof.aglM) ? prof.aglM : (() => {
        const gnd = (Number.isFinite(wp.groundAlt) ? wp.groundAlt : undefined) ??
          (dem ? sampleElevationEgm96(dem, wp.lng, wp.lat) : undefined) ?? takeoffEgm96;
        return resolveEgm96AltScalar(wp.alt, heightMode, takeoffEgm96, gnd, getEgm96UndulationM(wp.lat, wp.lng)) - gnd;
      })();
      wpAglArr[i] = agl;
      if (wp.lat < mMinLat) mMinLat = wp.lat; if (wp.lat > mMaxLat) mMaxLat = wp.lat;
      if (runLng < mMinLng) mMinLng = runLng; if (runLng > mMaxLng) mMaxLng = runLng;
      if (agl < mMinAgl) mMinAgl = agl; if (agl > mMaxAgl) mMaxAgl = agl;
    }

    if (validCount > 0) {
      const mMidLng = (mMinLng + mMaxLng) * 0.5, mLngSpan = mMaxLng - mMinLng, allValid = validCount === wpLen;
      for (const nfz of nfzs) {
        if (!nfz.polygon || nfz.polygon.length < 3) continue;
        const minAlt = nfz.minAltM ?? -Infinity, maxAlt = nfz.maxAltM ?? Infinity;
        if (!dem && (mMaxAgl < minAlt || mMinAgl > maxAlt)) continue;

        const prep = preparePolygon2D(nfz.polygon);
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
            if (!dem && (Math.max(wpAgl, nextAgl) < minAlt || Math.min(wpAgl, nextAgl) > maxAlt)) continue;

            const next = waypoints[i + 1];
            const intervals = fastShift
              ? preparedPolygonSegmentIntervalsAligned(wpUnwrappedLng[i] + shift, ay, wpUnwrappedLng[i + 1] + shift, by, prep)
              : preparedPolygonSegmentIntervals(wp, next, prep);

            let hitIv: [number, number] | null = null;
            for (const iv of intervals) {
              const [t0, t1] = iv;
              const a0 = wpAgl + (nextAgl - wpAgl) * t0, a1 = wpAgl + (nextAgl - wpAgl) * t1;
              let lo = Math.min(a0, a1), hi = Math.max(a0, a1);
              if (dem && t1 > t0) {
                const tm = (t0 + t1) * 0.5;
                const mLng = wrapLng180(wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * tm);
                const mLat = ay + (by - ay) * tm;
                const mGnd = sampleElevationEgm96(dem, mLng, mLat);
                if (mGnd !== undefined) {
                  const midAgl = resolveEgm96AltScalar(wp.alt + (next.alt - wp.alt) * tm, heightMode, takeoffEgm96, mGnd, getEgm96UndulationM(mLat, mLng)) - mGnd;
                  lo = Math.min(lo, midAgl); hi = Math.max(hi, midAgl);
                }
              }
              if (hi >= minAlt && lo <= maxAlt) { hitIv = iv; break; }
            }

            if (hitIv) {
              const tm = (hitIv[0] + hitIv[1]) * 0.5;
              addIssue('NFZ_CONFLICT', sev, 'SEGMENT_CROSSES_NFZ', `Flight Leg Crosses NFZ: ${nfz.name}`,
                `Flight leg from WP #${wp.index + 1} to WP #${next.index + 1} intersects No-Fly Zone "${nfz.name}".`,
                {
                  waypointIndex: wp.index,
                  position: { lng: wrapLng180(wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * tm), lat: ay + (by - ay) * tm, alt: wp.alt + (next.alt - wp.alt) * tm },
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
  if (stats.estimatedBatteryPct > 100) {
    const splitList = stats.batterySplitWaypointIndices.map((i) => `#${i + 1}`).join(', ') || 'midpoint';
    addIssue('BATTERY_ENDURANCE', 'error', 'BATTERY_CAPACITY_EXCEEDED', 'Multi-Battery Mission Required',
      `Estimated battery usage (${stats.estimatedBatteryPct.toFixed(1)}%) exceeds a single battery. Recommend ${stats.recommendedBatteries} batteries (split near WP ${splitList}).`,
      {
        waypointIndex: stats.batterySplitWaypointIndices[0], actualValue: stats.estimatedBatteryPct, limitValue: 100, unit: '%',
        suggestion: `Split mission into ${stats.recommendedBatteries} sorties or plan battery swap at WP #${(stats.batterySplitWaypointIndices[0] ?? Math.floor(wpLen / 2)) + 1}.`,
      });
  } else if (stats.estimatedBatteryPct > safePct) {
    addIssue('BATTERY_ENDURANCE', 'warning', 'BATTERY_RESERVE_LOW', 'Low Battery Safety Reserve',
      `Estimated battery consumption (${stats.estimatedBatteryPct.toFixed(1)}%) leaves less than ${reservePct}% safety reserve.`,
      { actualValue: stats.estimatedBatteryPct, limitValue: safePct, unit: '%', suggestion: 'Increase flight speed moderately or split into two sorties for safe RTH margin.' });
  }

  return { passed: errorCount === 0, errorCount, warningCount, infoCount, issues, domainStatus };
}
