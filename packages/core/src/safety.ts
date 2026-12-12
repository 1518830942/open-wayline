import { getDroneProfile } from './drones.js';
import { computeCameraFootprintSize, computeGsdCm } from './fov.js';
import { pointInPolygon, segmentIntersectsPolygon } from './geodesy.js';
import type {
  FlightStats,
  Mission,
  NoFlyZone,
  SafetyDomain,
  SafetyIssue,
  SafetyReport,
  SafetyValidatorOptions,
  Waypoint,
} from './types.js';

const ALL_DOMAINS: readonly SafetyDomain[] = [
  'ALTITUDE_LIMIT',
  'TERRAIN_CLEARANCE',
  'SHUTTER_MOTION_BLUR',
  'GIMBAL_LIMIT',
  'NFZ_CONFLICT',
  'BATTERY_ENDURANCE',
];

/**
 * 6-Domain Pre-Flight Safety Validator:
 * 1. ALTITUDE_LIMIT — Regulatory AGL ceiling & aircraft service ceiling
 * 2. TERRAIN_CLEARANCE — DEM / ground clearance along all waypoints and sampled legs
 * 3. SHUTTER_MOTION_BLUR — Motion blur pixel smear & minimum shutter cadence check
 * 4. GIMBAL_LIMIT — Gimbal pitch/yaw mechanical envelopes & aircraft max cruise speed
 * 5. NFZ_CONFLICT — Waypoint & flight-segment intersection against 3D No-Fly Zones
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

  const pushIssue = (issue: Omit<SafetyIssue, 'id'>) => {
    issues.push({ id: `safety_${++seq}`, ...issue });
  };

  const maxAltitudeM = options?.maxAltitudeM ?? 120;
  const minTerrainClearanceM = options?.minTerrainClearanceM ?? 10;
  const maxBlurPixels = options?.maxBlurPixels ?? 1.0;
  const shutterSpeedSec =
    options?.shutterSpeedSec ?? mission.config.shutterSpeedSec ?? 0.001;
  const batteryReservePct = options?.batteryReservePct ?? 20;

  // 1. ALTITUDE_LIMIT
  if (mission.config.takeoffSecurityHeightM < 1.2) {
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

  for (const wp of waypoints) {
    const profilePt = stats.elevationProfile.find((p) => p.waypointIndex === wp.index);
    const effectiveAgl = profilePt ? profilePt.aglM : wp.alt;
    if (effectiveAgl > maxAltitudeM) {
      pushIssue({
        domain: 'ALTITUDE_LIMIT',
        severity: 'error',
        code: 'MAX_ALTITUDE_EXCEEDED',
        title: `Altitude Limit Exceeded at WP #${wp.index + 1}`,
        message: `Waypoint #${wp.index + 1} AGL altitude (${effectiveAgl.toFixed(1)}m) exceeds configured ceiling (${maxAltitudeM}m).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: Number(effectiveAgl.toFixed(1)),
        limitValue: maxAltitudeM,
        unit: 'm',
        suggestion: `Lower mission altitude to <= ${maxAltitudeM}m or obtain airspace authorization.`,
      });
    }
    const amsl = wp.egm96Alt ?? wp.alt;
    if (amsl > drone.flight.maxServiceCeilingM) {
      pushIssue({
        domain: 'ALTITUDE_LIMIT',
        severity: 'error',
        code: 'SERVICE_CEILING_EXCEEDED',
        title: `Aircraft Service Ceiling Exceeded at WP #${wp.index + 1}`,
        message: `AMS altitude (${amsl.toFixed(0)}m) exceeds ${drone.name} service ceiling (${drone.flight.maxServiceCeilingM}m).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: Number(amsl.toFixed(0)),
        limitValue: drone.flight.maxServiceCeilingM,
        unit: 'm',
      });
    }
  }

  // 2. TERRAIN_CLEARANCE (check both waypoints and mid-segment profile samples)
  let worstTerrainSample: {
    aglM: number;
    lng: number;
    lat: number;
    alt: number;
    wpIdx?: number;
  } | null = null;

  for (const sample of stats.elevationProfile) {
    if (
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
  const maxSpeedUsed = waypoints.reduce(
    (mx, wp) => Math.max(mx, wp.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs),
    mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs,
  );
  const gsdM = Math.max(0.0005, (stats.estimatedGsdCm || computeGsdCm(50, drone.camera)) / 100);
  const motionBlurPx = (maxSpeedUsed * shutterSpeedSec) / gsdM;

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

  // Check shutter trigger cadence for continuous photogrammetry modes
  if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams
  ) {
    const alt = Math.max(5, mission.areaParams.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    const frontStep = fp.heightM * (1 - Math.min(95, mission.areaParams.frontOverlapPct) / 100);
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

  // 4. GIMBAL_LIMIT (and aircraft envelope)
  for (const wp of waypoints) {
    if (wp.gimbalPitchDeg !== undefined) {
      if (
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

    const wpSpeed = wp.speedMs ?? mission.config.globalSpeedMs;
    if (wpSpeed > drone.flight.maxHorizontalSpeedMs) {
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
        (act.gimbalPitchDeg < drone.gimbal.minPitchDeg ||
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

  // 5. NFZ_CONFLICT
  const nfzMap = new Map<string, NoFlyZone>();
  for (const n of mission.noFlyZones ?? []) nfzMap.set(n.id, n);
  for (const n of options?.noFlyZones ?? []) nfzMap.set(n.id, n);
  const nfzs = Array.from(nfzMap.values());

  for (const nfz of nfzs) {
    if (!nfz.polygon || nfz.polygon.length < 3) continue;
    const minAlt = nfz.minAltM ?? -Infinity;
    const maxAlt = nfz.maxAltM ?? Infinity;
    const sev = nfz.severity === 'warning' ? 'warning' : 'error';

    let reportedForNfz = false;

    for (let i = 0; i < waypoints.length; i++) {
      const wp = waypoints[i];
      const altConflict = wp.alt >= minAlt && wp.alt <= maxAlt;
      if (altConflict && pointInPolygon(wp, nfz.polygon)) {
        pushIssue({
          domain: 'NFZ_CONFLICT',
          severity: sev,
          code: 'WAYPOINT_IN_NFZ',
          title: `No-Fly Zone Intrusion: ${nfz.name}`,
          message: `Waypoint #${wp.index + 1} falls inside No-Fly Zone "${nfz.name}".`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          suggestion: 'Relocate waypoint or adjust polygon boundary outside the restricted airspace.',
        });
        reportedForNfz = true;
        break;
      }
      if (i < waypoints.length - 1) {
        const next = waypoints[i + 1];
        const segMinAlt = Math.min(wp.alt, next.alt);
        const segMaxAlt = Math.max(wp.alt, next.alt);
        const segAltOverlap = segMaxAlt >= minAlt && segMinAlt <= maxAlt;
        if (segAltOverlap && segmentIntersectsPolygon(wp, next, nfz.polygon)) {
          pushIssue({
            domain: 'NFZ_CONFLICT',
            severity: sev,
            code: 'SEGMENT_CROSSES_NFZ',
            title: `Flight Leg Crosses NFZ: ${nfz.name}`,
            message: `Flight leg from WP #${wp.index + 1} to WP #${next.index + 1} intersects No-Fly Zone "${nfz.name}".`,
            waypointIndex: wp.index,
            position: {
              lng: (wp.lng + next.lng) / 2,
              lat: (wp.lat + next.lat) / 2,
              alt: (wp.alt + next.alt) / 2,
            },
            suggestion: 'Insert detour waypoints around the restricted zone.',
          });
          reportedForNfz = true;
          break;
        }
      }
    }

    if (reportedForNfz) continue;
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
      suggestion: 'Increase flight speed moderately or split into two sorties for safe RTH margin.',
    });
  }

  const domainStatus = {} as Record<SafetyDomain, 'pass' | 'warning' | 'error'>;
  for (const domain of ALL_DOMAINS) {
    const domIssues = issues.filter((i) => i.domain === domain);
    if (domIssues.some((i) => i.severity === 'error')) {
      domainStatus[domain] = 'error';
    } else if (domIssues.some((i) => i.severity === 'warning')) {
      domainStatus[domain] = 'warning';
    } else {
      domainStatus[domain] = 'pass';
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;

  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issues,
    domainStatus,
  };
}
