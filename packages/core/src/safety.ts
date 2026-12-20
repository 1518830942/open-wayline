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
  destinationPoint,
  enuToWgs84,
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeSignedAngleDeg,
  pointInPreparedPolygon,
  pointInPreparedPolygonAligned,
  preparePolygon2D,
  preparedPolygonSegmentIntervals,
  preparedPolygonSegmentIntervalsAligned,
  resolveAltitude,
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

  const pushIssue = (issue: Omit<SafetyIssue, 'id'>) => {
    issues.push({ id: `safety_${++seq}`, ...issue });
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

  for (const wp of waypoints) {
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
        message: `AMSL altitude (${amsl.toFixed(0)}m) exceeds ${drone.name} service ceiling (${drone.flight.maxServiceCeilingM}m).`,
        waypointIndex: wp.index,
        position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
        actualValue: Number(amsl.toFixed(0)),
        limitValue: drone.flight.maxServiceCeilingM,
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

  if (
    mission.config.heightMode === 'realTimeFollowSurface' &&
    drone.supportsRealtimeFollow === false
  ) {
    pushIssue({
      domain: 'TERRAIN_CLEARANCE',
      severity: 'warning',
      code: 'UNSUPPORTED_REALTIME_FOLLOW',
      title: 'Aircraft Lacks Real-Time Surface Follow Hardware',
      message: `${drone.name} does not support realTimeFollowSurface mode; KMZ export will fall back to DEM-baked WGS84 or relativeToStartPoint.`,
      suggestion:
        'Switch height mode to Above Ground Level (with GeoTIFF DEM) or Relative to Takeoff.',
    });
  }

  if (mission.config.heightMode === 'aboveGroundLevel' && waypoints.length > 0) {
    if (!dem) {
      pushIssue({
        domain: 'TERRAIN_CLEARANCE',
        severity: 'warning',
        code: 'AGL_MISSING_DEM',
        title: 'AGL Mode Active Without DEM Terrain Loaded',
        message:
          'Above-Ground-Level (AGL) mode is selected, but no GeoTIFF DEM is loaded. Terrain height is approximated as flat relative to takeoff.',
        suggestion:
          'Load a GeoTIFF DEM covering the mission area for accurate 3D terrain-following compilation.',
      });
    } else {
      let insideCount = 0;
      let firstOutsideWp: Waypoint | undefined;
      for (const wp of waypoints) {
        if (!isValidWgs84Coord(wp.lng, wp.lat)) continue;
        if (sampleElevationEgm96(dem, wp.lng, wp.lat) !== undefined) {
          insideCount += 1;
        } else if (!firstOutsideWp) {
          firstOutsideWp = wp;
        }
      }
      if (firstOutsideWp) {
        const mixed = insideCount > 0;
        pushIssue({
          domain: 'TERRAIN_CLEARANCE',
          severity: mixed ? 'error' : 'warning',
          code: 'WAYPOINT_OUTSIDE_DEM',
          title: mixed
            ? `Waypoint #${firstOutsideWp.index + 1} Outside Loaded DEM Coverage`
            : 'Route Lies Outside Loaded DEM Bounding Box',
          message: mixed
            ? `Waypoint #${firstOutsideWp.index + 1} falls outside the loaded DEM raster while other waypoints are inside, risking an abrupt WGS84 altitude drop at the DEM boundary.`
            : `All waypoints lie outside the loaded DEM bounding box (${dem.sourceName ?? 'DEM'}).`,
          waypointIndex: firstOutsideWp.index,
          position: {
            lng: firstOutsideWp.lng,
            lat: firstOutsideWp.lat,
            alt: firstOutsideWp.alt,
          },
          suggestion:
            'Import a GeoTIFF DEM that covers the entire route extent or move out-of-bounds waypoints inside the DEM.',
        });
      }
    }
  }

  if (dem && waypoints.length >= 2) {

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
        const pt = destinationPoint(a, horiz * frac, brng);
        const groundEgm96 = sampleElevationEgm96(dem, pt.lng, pt.lat);
        if (groundEgm96 === undefined) continue;
        const interpAlt = a.alt + (b.alt - a.alt) * frac;
        const resolved = resolveAltitude(interpAlt, mission.config.heightMode, {
          lat: pt.lat,
          lng: pt.lng,
          takeoffEgm96AltM: takeoffEgm96,
          groundEgm96AltM: groundEgm96,
        });
        if (
          resolved.aglAltM < minTerrainClearanceM &&
          (!worstTerrainSample || resolved.aglAltM < worstTerrainSample.aglM)
        ) {
          worstTerrainSample = {
            aglM: resolved.aglAltM,
            lng: pt.lng,
            lat: pt.lat,
            alt: resolved.egm96AltM,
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

  // Check 3D building/structure volume collisions for surfaceInspect & solid orbit missions
  const obstacleVolumes: Array<{
    name: string;
    polygon: GeoPoint2D[];
    topHeightM: number;
  }> = [];
  if (mission.type === 'surfaceInspect' && mission.surfaceInspectParams?.volumes) {
    for (const v of mission.surfaceInspectParams.volumes) {
      if (v.footprint && v.footprint.length >= 3 && Number.isFinite(v.topHeightM)) {
        obstacleVolumes.push({
          name: v.name || 'Building Volume',
          polygon: v.footprint,
          topHeightM: v.topHeightM,
        });
      }
    }
  } else if (
    (mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') &&
    mission.solidParams &&
    Number.isFinite(mission.solidParams.topHeightM)
  ) {
    const sp = mission.solidParams;
    if (
      mission.type === 'mappingPrism' &&
      sp.footprint &&
      sp.footprint.length >= 3
    ) {
      obstacleVolumes.push({
        name: 'Target Prism Structure',
        polygon: sp.footprint,
        topHeightM: sp.topHeightM,
      });
    } else if (
      mission.type === 'mappingCylinder' &&
      isValidWgs84Coord(sp.center.lng, sp.center.lat) &&
      Number.isFinite(sp.radiusM) &&
      sp.radiusM > 1
    ) {
      const cylPoly: GeoPoint2D[] = [];
      const rIn = sp.radiusM * 0.96;
      const orig = { lng: sp.center.lng, lat: sp.center.lat, alt: 0 };
      for (let k = 0; k < 16; k++) {
        const ang = (2 * Math.PI * k) / 16;
        const p = enuToWgs84(
          { east: rIn * Math.sin(ang), north: rIn * Math.cos(ang), up: 0 },
          orig,
        );
        cylPoly.push({ lng: p.lng, lat: p.lat });
      }
      obstacleVolumes.push({
        name: 'Target Cylinder Structure',
        polygon: cylPoly,
        topHeightM: sp.topHeightM,
      });
    }
  }

  for (const vol of obstacleVolumes) {
    const prepVol = preparePolygon2D(vol.polygon);
    const roofCeiling = vol.topHeightM + 1.0;
    let collided = false;
    for (let i = 0; i < waypoints.length && !collided; i++) {
      const wp = waypoints[i];
      if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) continue;
      if (wp.alt <= roofCeiling && pointInPreparedPolygon(wp.lng, wp.lat, prepVol)) {
        pushIssue({
          domain: 'TERRAIN_CLEARANCE',
          severity: 'error',
          code: 'BUILDING_COLLISION_RISK',
          title: `3D Structure Collision: ${vol.name}`,
          message: `Waypoint #${wp.index + 1} (${wp.alt.toFixed(1)}m) lies inside 3D structure "${vol.name}" (top ${vol.topHeightM.toFixed(1)}m).`,
          waypointIndex: wp.index,
          position: { lng: wp.lng, lat: wp.lat, alt: wp.alt },
          actualValue: Number(wp.alt.toFixed(1)),
          limitValue: Number(roofCeiling.toFixed(1)),
          unit: 'm',
          suggestion: 'Increase standoff distance or raise waypoint altitude above the roof.',
        });
        collided = true;
        break;
      }
      if (i < waypoints.length - 1) {
        const next = waypoints[i + 1];
        if (!isValidWgs84Coord(next.lng, next.lat) || !Number.isFinite(next.alt)) {
          continue;
        }
        if (Math.min(wp.alt, next.alt) > roofCeiling) continue;
        const intervals = preparedPolygonSegmentIntervals(wp, next, prepVol);
        for (const [t0, t1] of intervals) {
          if (t1 - t0 <= 1e-4) continue;
          const a0 = wp.alt + (next.alt - wp.alt) * t0;
          const a1 = wp.alt + (next.alt - wp.alt) * t1;
          if (Math.min(a0, a1) <= roofCeiling) {
            const tMid = (t0 + t1) * 0.5;
            pushIssue({
              domain: 'TERRAIN_CLEARANCE',
              severity: 'error',
              code: 'BUILDING_COLLISION_RISK',
              title: `Flight Leg Slices Through ${vol.name}`,
              message: `Flight leg WP #${wp.index + 1} -> #${next.index + 1} cuts through 3D structure "${vol.name}" below roof height (${vol.topHeightM.toFixed(1)}m).`,
              waypointIndex: wp.index,
              position: {
                lng: wrapLng180(wp.lng + wrapDeltaLngDeg(next.lng - wp.lng) * tMid),
                lat: wp.lat + (next.lat - wp.lat) * tMid,
                alt: wp.alt + (next.alt - wp.alt) * tMid,
              },
              suggestion:
                'Add an exterior corner clearance waypoint or climb above the roof before crossing.',
            });
            collided = true;
            break;
          }
        }
      }
    }
  }

  // 3. SHUTTER_MOTION_BLUR
  const maxSpeedUsed = waypoints.reduce((mx, wp) => {
    const s = wp.speedMs ?? mission.config.globalSpeedMs ?? drone.flight.defaultSpeedMs;
    return Number.isFinite(s) ? Math.max(mx, s) : mx;
  }, Number.isFinite(mission.config.globalSpeedMs) ? mission.config.globalSpeedMs : drone.flight.defaultSpeedMs);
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

  const mappingFmt =
    drone.camera.mappingImageFormat ?? drone.camera.defaultImageFormat ?? '';
  const effectiveMinShutterSec = Math.max(
    drone.camera.minShutterIntervalSec,
    mappingFmt.includes('ir')
      ? (drone.camera.thermalCamera?.minShutterIntervalSec ?? 1.0)
      : 0,
  );

  // Resolve GSD-driven altitude & check shutter cadence across area, strip, and facade modes (C-10)
  let requiredFrontStepM: number | null = null;
  if (
    (mission.type === 'mapping2d' || mission.type === 'mapping3d') &&
    mission.areaParams &&
    !mission.areaParams.hoverAtWaypoints
  ) {
    const ap = mission.areaParams;
    const alt =
      ap.useGsd && ap.targetGsdCm && Number.isFinite(ap.targetGsdCm) && ap.targetGsdCm > 0
        ? computeAltitudeForGsd(ap.targetGsdCm, drone.camera)
        : Math.max(5, ap.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    requiredFrontStepM =
      fp.heightM * (1 - Math.min(95, Math.max(10, ap.frontOverlapPct)) / 100);
  } else if (
    mission.type === 'mappingStrip' &&
    mission.stripParams &&
    !mission.stripParams.hoverAtWaypoints
  ) {
    const sp = mission.stripParams;
    const alt = Math.max(5, sp.altitudeM || mission.config.globalAltitudeM || 80);
    const fp = computeCameraFootprintSize(alt, drone.camera);
    requiredFrontStepM =
      fp.heightM * (1 - Math.min(95, Math.max(10, sp.frontOverlapPct)) / 100);
  } else if (
    mission.type === 'facade' &&
    mission.facadeParams &&
    !mission.facadeParams.hoverAtWaypoints
  ) {
    const fpParams = mission.facadeParams;
    const dist = Math.max(3, fpParams.standoffDistanceM || 15);
    const fp = computeCameraFootprintSize(dist, drone.camera);
    const alongDim =
      fpParams.scanPattern === 'vertical' ? fp.heightM : fp.widthM;
    requiredFrontStepM =
      alongDim * (1 - Math.min(95, Math.max(10, fpParams.frontOverlapPct)) / 100);
  }

  if (requiredFrontStepM !== null) {
    const triggerIntervalSec = requiredFrontStepM / Math.max(0.5, maxSpeedUsed);
    if (triggerIntervalSec < effectiveMinShutterSec) {
      pushIssue({
        domain: 'SHUTTER_MOTION_BLUR',
        severity: 'warning',
        code: 'SHUTTER_INTERVAL_EXCEEDED',
        title: 'Photo Trigger Cadence Exceeds Camera Minimum',
        message: `Required photo interval (${triggerIntervalSec.toFixed(2)}s) is faster than ${drone.name} minimum shutter interval (${effectiveMinShutterSec}s).`,
        actualValue: Number(triggerIntervalSec.toFixed(2)),
        limitValue: effectiveMinShutterSec,
        unit: 's',
        suggestion: `Reduce speed to <= ${(requiredFrontStepM / effectiveMinShutterSec).toFixed(1)} m/s or reduce front overlap.`,
      });
    }
  }

  if (
    drone.supportedMissionTypes &&
    !drone.supportedMissionTypes.includes(mission.type)
  ) {
    pushIssue({
      domain: 'GIMBAL_LIMIT',
      severity: 'warning',
      code: 'AIRCRAFT_TEMPLATE_LIMITED',
      title: `Template Compatibility Notice (${drone.name})`,
      message: `${drone.name} has limited native DJI FlightHub 2 template support for "${mission.type}".`,
      suggestion:
        'Verify controller firmware support or use universal Waypoint / compatible Enterprise & Dock series aircraft.',
    });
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
    return resolveAltitude(wp.alt, mission.config.heightMode, {
      lat: wp.lat,
      lng: wp.lng,
      takeoffEgm96AltM: takeoffEgm96,
      groundEgm96AltM: groundEgm96,
    }).aglAltM;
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

      const hasValidTakeoff =
        isValidWgs84Coord(takeoff.lng, takeoff.lat) &&
        Number.isFinite(takeoff.alt);

      for (const nfz of nfzs) {
        if (!nfz.polygon || nfz.polygon.length < 3) continue;
        const minAlt = nfz.minAltM ?? -Infinity;
        const maxAlt = nfz.maxAltM ?? Infinity;
        const prep = preparePolygon2D(nfz.polygon);
        const sev = nfz.severity === 'warning' ? 'warning' : 'error';
        let nfzReported = false;

        // Check main route envelope first
        const skipMainByAlt = !dem && (missionMaxAgl < minAlt || missionMinAgl > maxAlt);
        const skipMainByLat =
          prep.maxLat < missionMinLat - 1e-9 ||
          prep.minLat > missionMaxLat + 1e-9;
        const nfzLngSpan = prep.maxLng - prep.minLng;
        const skipMainByLng =
          Math.abs(wrapDeltaLngDeg(missionMidUnwrapped - prep.centerLng)) >
          (missionLngSpan + nfzLngSpan) * 0.5 + 1e-7;

        if (!skipMainByAlt && !skipMainByLat && !skipMainByLng) {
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
                nfzReported = true;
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
                    const midAgl = resolveAltitude(
                      wp.alt + (next.alt - wp.alt) * tSample,
                      mission.config.heightMode,
                      {
                        lat: midLat,
                        lng: midLng,
                        takeoffEgm96AltM: takeoffEgm96,
                        groundEgm96AltM: midGround,
                      },
                    ).aglAltM;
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
                nfzReported = true;
                break;
              }
            }
          }
        }

        // Also check Takeoff -> WP #1 approach leg and WP #N -> Takeoff RTH leg!
        if (!nfzReported && hasValidTakeoff) {
          const firstValidIdx = wpValid.findIndex((v) => v === 1);
          let lastValidIdx = -1;
          for (let k = nWp - 1; k >= 0; k--) {
            if (wpValid[k] === 1) {
              lastValidIdx = k;
              break;
            }
          }
          const transitLegs: Array<{
            from: GeoPoint2D;
            to: GeoPoint2D;
            a0: number;
            a1: number;
            wpIdx: number;
            label: string;
          }> = [];
          if (firstValidIdx >= 0) {
            const firstWp = waypoints[firstValidIdx];
            const distApp = haversineDistanceM(takeoff, firstWp);
            if (distApp > 2 && distApp < 50000) {
              const startAgl =
                mission.config.flyToWaylineMode === 'pointToPoint'
                  ? 0
                  : Math.max(mission.config.takeoffSecurityHeightM || 20, wpAglArr[firstValidIdx]);
              transitLegs.push({
                from: takeoff,
                to: firstWp,
                a0: startAgl,
                a1: wpAglArr[firstValidIdx],
                wpIdx: firstValidIdx,
                label: 'Takeoff approach leg to WP #1',
              });
            }
          }
          if (lastValidIdx >= 0 && mission.config.finishAction === 'goHome') {
            const lastWp = waypoints[lastValidIdx];
            const distRth = haversineDistanceM(lastWp, takeoff);
            if (distRth > 2 && distRth < 50000) {
              const rthAgl = Math.max(
                wpAglArr[lastValidIdx],
                mission.config.autoRthAltitudeM ?? 100,
              );
              transitLegs.push({
                from: lastWp,
                to: takeoff,
                a0: rthAgl,
                a1: rthAgl,
                wpIdx: lastValidIdx,
                label: `Return-to-Home (RTH) leg from WP #${lastValidIdx + 1}`,
              });
            }
          }

          for (const leg of transitLegs) {
            const intervals = preparedPolygonSegmentIntervals(leg.from, leg.to, prep);
            for (const [t0, t1] of intervals) {
              const z0 = leg.a0 + (leg.a1 - leg.a0) * t0;
              const z1 = leg.a0 + (leg.a1 - leg.a0) * t1;
              if (Math.max(z0, z1) >= minAlt && Math.min(z0, z1) <= maxAlt) {
                const tMid = (t0 + t1) * 0.5;
                pushIssue({
                  domain: 'NFZ_CONFLICT',
                  severity: sev,
                  code: 'TRANSIT_CROSSES_NFZ',
                  title: `Approach/RTH Crosses NFZ: ${nfz.name}`,
                  message: `${leg.label} intersects No-Fly Zone "${nfz.name}".`,
                  waypointIndex: leg.wpIdx,
                  position: {
                    lng: wrapLng180(
                      leg.from.lng + wrapDeltaLngDeg(leg.to.lng - leg.from.lng) * tMid,
                    ),
                    lat: leg.from.lat + (leg.to.lat - leg.from.lat) * tMid,
                    alt: leg.a0 + (leg.a1 - leg.a0) * tMid,
                  },
                  suggestion:
                    'Relocate the takeoff/home point or insert an entry/exit waypoint around the restricted airspace.',
                });
                nfzReported = true;
                break;
              }
            }
            if (nfzReported) break;
          }
        }
      }
    }
  }

  // 6. BATTERY_ENDURANCE & 1,000-WP Single-Folder Sortie Advisory
  if (mission.type === 'mapping3d') {
    const passCounts = new Map<number, number>();
    for (const wp of waypoints) {
      const p = wp.passIndex ?? 0;
      passCounts.set(p, (passCounts.get(p) ?? 0) + 1);
    }
    const maxPassCount = Math.max(0, ...passCounts.values());
    if (maxPassCount > 1000) {
      pushIssue({
        domain: 'BATTERY_ENDURANCE',
        severity: 'warning',
        code: 'WAYLINE_MULTI_FOLDER_CHUNKED',
        title: 'Pass Exceeds 1,000-Waypoint Single-Folder Limit',
        message: `Oblique pass contains ${maxPassCount} waypoints (> 1,000 DJI flight-controller limit per Folder) and will be auto-chunked into multiple sortie Folders.`,
        actualValue: maxPassCount,
        limitValue: 1000,
        unit: 'waypoints',
      });
    }
  } else if (waypoints.length > 1000) {
    pushIssue({
      domain: 'BATTERY_ENDURANCE',
      severity: 'warning',
      code: 'WAYLINE_MULTI_FOLDER_CHUNKED',
      title: 'Route Exceeds 1,000-Waypoint Single-Folder Limit',
      message: `Route contains ${waypoints.length} waypoints (> 1,000 DJI flight-controller limit per Folder) and will be auto-chunked into consecutive 950-waypoint sortie Folders on KMZ export.`,
      actualValue: waypoints.length,
      limitValue: 1000,
      unit: 'waypoints',
    });
  }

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
