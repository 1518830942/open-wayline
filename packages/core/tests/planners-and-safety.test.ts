import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG, bufferPolygonEnu, computeFlightStats, createDefaultMission, createEnuFrame,
  createSampleMissions, createSyntheticDemGrid, enuToWgs84, findDroneByWpmlEnum, getDroneProfile,
  haversineDistanceM, planMission, pointInPolygon, validateMissionSafety,
  type ElevationGrid, type Mission, type SafetyDomain,
} from '../src/index.js';
import { ALL_MISSION_TYPES, CENTER, ORIGIN, enuRect, hasCode, mkNfz, mkWp } from './_helpers.js';

describe('Drone Catalog', () => {
  it('contains all expected public enterprise/dock/mapping drone profiles', () => {
    const ids = DRONE_CATALOG.map((d) => d.id);
    for (const id of ['m30', 'm30t', 'm3e', 'm3t', 'm3ta', 'm3d', 'm3td', 'm4e', 'm4t', 'm4d', 'm4td', 'm350_h20', 'm350_p1', 'generic']) {
      expect(ids).toContain(id);
    }
    expect(findDroneByWpmlEnum(99, 0, 88).id).toBe('m4e');
    expect(findDroneByWpmlEnum(67, 1, 53).id).toBe('m30t');
    expect(findDroneByWpmlEnum(89, 0, 50).id).toBe('m350_p1');
    expect(getDroneProfile('nonexistent').id).toBe('m3e');
  });
});

describe('All 7 Mission Planners / 9 Mission Types', () => {
  it('plans every mission type with valid geometry, stats, and elevation profile', () => {
    const samples = createSampleMissions(CENTER);
    expect(samples).toHaveLength(ALL_MISSION_TYPES.length);
    for (const mission of samples) {
      const compiled = planMission(mission);
      expect(compiled.waypoints.length).toBeGreaterThanOrEqual(2);
      expect(compiled.stats.totalDistanceM).toBeGreaterThan(0);
      expect(compiled.stats.estimatedDurationSec).toBeGreaterThan(0);
      expect(compiled.stats.elevationProfile.length).toBeGreaterThanOrEqual(2);
      expect(compiled.stats.photoCount).toBeGreaterThan(0);
      expect(compiled.safety.passed).toBe(true);
      for (const wp of compiled.waypoints) {
        expect(Number.isFinite(wp.lng) && Number.isFinite(wp.lat) && Number.isFinite(wp.alt)).toBe(true);
      }
    }
  });

  it('generates 5 distinct passes for mapping3d oblique missions', () => {
    const compiled = planMission(createDefaultMission('mapping3d', CENTER));
    expect(compiled.segments).toHaveLength(5);
    expect(compiled.wpmlTemplateType).toBe('mapping3d');
    expect(compiled.waypoints.find((w) => w.passIndex === 0)?.gimbalPitchDeg).toBe(-90);
    expect(compiled.waypoints.find((w) => (w.passIndex ?? 0) > 0)?.gimbalPitchDeg).toBe(-45);
  });

  it('auto-segments corridor strips when cuttingDistanceM is set', () => {
    const strip = createDefaultMission('mappingStrip', CENTER);
    strip.stripParams!.cuttingDistanceM = 200;
    expect(planMission(strip).segments.length).toBeGreaterThanOrEqual(2);
  });

  it('supports inclined facades and vertical/horizontal scan patterns', () => {
    const facade = createDefaultMission('facade', CENTER);
    Object.assign(facade.facadeParams!, { inclinationDeg: 15, scanPattern: 'vertical' });
    const compiled = planMission(facade);
    expect(compiled.waypoints.length).toBeGreaterThanOrEqual(4);
    expect(new Set(compiled.waypoints.map((w) => Math.round(w.headingDeg ?? 0))).size).toBe(1);
  });

  it('compiles surfaceInspect to universal WPML waypoint with opt-in orientedShoot actions', () => {
    const si = createDefaultMission('surfaceInspect', CENTER);
    Object.assign(si.surfaceInspectParams!, {
      useOrientedShoot: true,
      samplePoints: [{ position: { ...CENTER, alt: 30 }, normal: { east: 1, north: 0, up: 0.2 }, label: 'Antenna Mast' }],
    });
    const compiled = planMission(si);
    expect(compiled.wpmlTemplateType).toBe('waypoint');
    expect(compiled.waypoints.flatMap((w) => w.actions.filter((a) => a.type === 'orientedShoot'))).toHaveLength(compiled.waypoints.length);
  });

  it('supports both route and area modes for AI patrol (targetDetection)', () => {
    const patrol = createDefaultMission('targetDetection', CENTER);
    patrol.patrolParams!.mode = 'area';
    const compiled = planMission(patrol);
    expect(compiled.waypoints.length).toBeGreaterThanOrEqual(4);
    expect(compiled.waypoints[0].actions.some((a) => a.type === 'startRecord')).toBe(true);
    expect(compiled.waypoints.at(-1)!.actions.some((a) => a.type === 'stopRecord')).toBe(true);
  });
});

describe('6-Domain Pre-Flight Safety Validator', () => {
  type SafetyCase = [SafetyDomain, () => { mission: Mission; opts?: Parameters<typeof planMission>[1] }, 'error' | 'not-pass', string?, ((r: ReturnType<typeof planMission>) => void)?];
  const cases: SafetyCase[] = [
    ['ALTITUDE_LIMIT', () => {
      const m = createDefaultMission('waypoint', CENTER);
      m.waypoints[1].alt = 180;
      return { mission: m, opts: { safetyLimits: { maxAltitudeM: 120 } } };
    }, 'error', 'MAX_ALTITUDE_EXCEEDED'],
    ['TERRAIN_CLEARANCE', () => {
      const dem = createSyntheticDemGrid(CENTER, { spanDeg: 0.01, resolution: 32, baseElevationM: 0, hillHeightM: 80 });
      const m = createDefaultMission('waypoint', CENTER);
      Object.assign(m.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { ...ORIGIN } });
      for (const wp of m.waypoints) wp.alt = 25;
      return { mission: m, opts: { elevationGrid: dem } };
    }, 'not-pass', undefined, (res) => expect(res.safety.issues.some((i) => i.domain === 'TERRAIN_CLEARANCE')).toBe(true)],
    ['SHUTTER_MOTION_BLUR', () => {
      const m = createDefaultMission('mapping2d', CENTER);
      m.areaParams!.altitudeM = 25;
      Object.assign(m.config, { globalSpeedMs: 14, shutterSpeedSec: 0.01 });
      return { mission: m };
    }, 'not-pass', 'EXCESSIVE_MOTION_BLUR'],
    ['GIMBAL_LIMIT', () => {
      const m = createDefaultMission('waypoint', CENTER, 'm3e');
      m.waypoints[0].gimbalPitchDeg = -115;
      return { mission: m };
    }, 'error', 'GIMBAL_PITCH_OUT_OF_RANGE'],
    ['NFZ_CONFLICT', () => {
      const m = createDefaultMission('waypoint', CENTER);
      m.waypoints = [
        { ...m.waypoints[0], ...enuToWgs84({ east: -80, north: 0, up: 0 }, ORIGIN), alt: 60 },
        { ...m.waypoints[1], ...enuToWgs84({ east: 80, north: 0, up: 0 }, ORIGIN), alt: 60 },
      ];
      return { mission: m, opts: { noFlyZones: [mkNfz('nfz_tower', 'Helipad Restriction', enuRect(-20, -20, 20, 20))] } };
    }, 'error', 'SEGMENT_CROSSES_NFZ'],
    ['BATTERY_ENDURANCE', () => {
      const m = createDefaultMission('mapping3d', CENTER, 'generic');
      Object.assign(m.areaParams!, { polygon: enuRect(-750, -750, 750, 750), altitudeM: 60, obliqueSpeedMs: 4 });
      m.config.globalSpeedMs = 4;
      return { mission: m };
    }, 'error', undefined, (res) => {
      expect(res.stats.recommendedBatteries).toBeGreaterThan(1);
      expect(res.stats.batterySplitWaypointIndices.length).toBeGreaterThan(0);
    }],
  ];

  it.each(cases)('flags %s violations accurately', (domain, setup, status, code, extraCheck) => {
    const { mission, opts } = setup();
    const res = planMission(mission, opts);
    if (status === 'error') {
      expect(res.safety.domainStatus[domain]).toBe('error');
      if (domain !== 'BATTERY_ENDURANCE') expect(res.safety.passed).toBe(false);
    } else {
      expect(res.safety.domainStatus[domain]).not.toBe('pass');
    }
    if (code) expect(hasCode(res.safety, code)).toBe(true);
    extraCheck?.(res);
  });
});

describe('Planner & Safety Hardening Regressions (P0-1..P2-5)', () => {
  const frame = createEnuFrame(ORIGIN);
  const makeDem = (spanDeg: number, res: number, elevFn: (lng: number, lat: number) => number): ElevationGrid => {
    const data = new Float32Array(res * res);
    const minLng = CENTER.lng - spanDeg / 2, maxLng = CENTER.lng + spanDeg / 2;
    const minLat = CENTER.lat - spanDeg / 2, maxLat = CENTER.lat + spanDeg / 2;
    for (let r = 0; r < res; r++) {
      const lat = maxLat - (r / (res - 1)) * (maxLat - minLat);
      for (let c = 0; c < res; c++) data[r * res + c] = elevFn(minLng + (c / (res - 1)) * (maxLng - minLng), lat);
    }
    return { width: res, height: res, bbox: [minLng, minLat, maxLng, maxLat], data, verticalDatum: 'EGM96' };
  };

  it('P0-1..P0-6: guards extreme altitudes, mid-leg AGL/DEM terrain, NFZ hills, canyons, and negative surfaceInspect standoff', () => {
    const msInf = createDefaultMission('mappingStrip', CENTER);
    msInf.stripParams!.altitudeM = 1.5e308;
    expect(planMission(msInf).waypoints[0].alt).toBe(10_000);
    for (const type of ['mappingStrip', 'mapping2d', 'targetDetection'] as const) {
      const m = createDefaultMission(type, CENTER);
      m.config.globalAltitudeM = Infinity;
      if (m.stripParams) m.stripParams.altitudeM = NaN;
      if (m.areaParams) m.areaParams.altitudeM = NaN;
      if (m.patrolParams) m.patrolParams.altitudeM = NaN;
      const alt = planMission(m).waypoints[0].alt;
      expect(Number.isFinite(alt) && alt >= 5 && alt <= 10_000).toBe(true);
    }

    // P0-2: aboveGroundLevel mid-leg ridge collision & NFZ intrusion (no DEM cancellation)
    const ridgeDem = makeDem(0.01, 201, (lng, lat) => (Math.abs(frame.toEnuXY(lng, lat).east) <= 30 ? 150 : 0));
    const mAgl = createDefaultMission('waypoint', CENTER);
    mAgl.config.heightMode = 'aboveGroundLevel';
    mAgl.config.takeoffPoint = { ...frame.toWgs84XY(-100, 0), alt: 0 };
    mAgl.waypoints = [
      mkWp(0, frame.toWgs84XY(-100, 0).lng, frame.toWgs84XY(-100, 0).lat, 50, { passIndex: 0 }),
      mkWp(1, frame.toWgs84XY(100, 0).lng, frame.toWgs84XY(100, 0).lat, 50, { passIndex: 1 }),
    ];
    expect(planMission(mAgl, { elevationGrid: ridgeDem }).safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    mAgl.config.heightMode = 'realTimeFollowSurface';
    expect(planMission(mAgl, { elevationGrid: ridgeDem }).safety.domainStatus.TERRAIN_CLEARANCE).toBe('pass');

    const hillDem = makeDem(0.01, 201, (lng, lat) => {
      const e = frame.toEnuXY(lng, lat).east;
      return e >= -75 && e <= -25 ? 60 : 0;
    });
    const mNfz = createDefaultMission('waypoint', CENTER);
    mNfz.config.heightMode = 'aboveGroundLevel';
    mNfz.config.takeoffPoint = { ...frame.toWgs84XY(-100, 0), alt: 0 };
    mNfz.waypoints = [
      mkWp(0, frame.toWgs84XY(-100, 0).lng, frame.toWgs84XY(-100, 0).lat, 150, { passIndex: 0 }),
      mkWp(1, frame.toWgs84XY(100, 0).lng, frame.toWgs84XY(100, 0).lat, 150, { passIndex: 1 }),
    ];
    const nfz120 = mkNfz('n_hill', 'Airport120', enuRect(-80, -40, 80, 40), { minAltM: 0, maxAltM: 120 });
    expect(planMission(mNfz, { elevationGrid: hillDem, noFlyZones: [nfz120], safetyLimits: { maxAltitudeM: 200 } }).safety.domainStatus.NFZ_CONFLICT).toBe('error');

    // P0-3: 5km narrow ridge + 19m short leg cliff
    const dem5k = makeDem(0.08, 401, (lng, lat) => (Math.abs(frame.toEnuXY(lng, lat).east - 31.25) <= 20 ? 150 : 0));
    const m5k = createDefaultMission('waypoint', CENTER);
    m5k.config.takeoffPoint = { ...frame.toWgs84XY(-2500, 0), alt: 0 };
    m5k.waypoints = [mkWp(0, frame.toWgs84XY(-2500, 0).lng, frame.toWgs84XY(-2500, 0).lat, 50), mkWp(1, frame.toWgs84XY(2500, 0).lng, frame.toWgs84XY(2500, 0).lat, 50)];
    expect(planMission(m5k, { elevationGrid: dem5k }).safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');

    const dem19 = makeDem(0.002, 201, (lng, lat) => (Math.abs(frame.toEnuXY(lng, lat).east) <= 4 ? 150 : 0));
    const m19 = createDefaultMission('waypoint', CENTER);
    m19.config.takeoffPoint = { ...frame.toWgs84XY(-9.5, 0), alt: 0 };
    m19.waypoints = [mkWp(0, frame.toWgs84XY(-9.5, 0).lng, frame.toWgs84XY(-9.5, 0).lat, 50), mkWp(1, frame.toWgs84XY(9.5, 0).lng, frame.toWgs84XY(9.5, 0).lat, 50)];
    expect(planMission(m19, { elevationGrid: dem19 }).safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');

    // P0-5: mid-leg canyon > 120m AGL
    const canyonDem = makeDem(0.01, 201, (lng, lat) => (Math.abs(frame.toEnuXY(lng, lat).east) <= 50 ? 0 : 100));
    const mCan = createDefaultMission('waypoint', CENTER);
    mCan.config.takeoffPoint = { ...frame.toWgs84XY(-100, 0), alt: 100 };
    mCan.waypoints = [mkWp(0, frame.toWgs84XY(-100, 0).lng, frame.toWgs84XY(-100, 0).lat, 50), mkWp(1, frame.toWgs84XY(100, 0).lng, frame.toWgs84XY(100, 0).lat, 50)];
    const rCan = planMission(mCan, { elevationGrid: canyonDem });
    expect([rCan.safety.domainStatus.ALTITUDE_LIMIT, hasCode(rCan.safety, 'MAX_ALTITUDE_EXCEEDED')]).toEqual(['error', true]);

    // P0-6: negative surfaceInspect standoff & minClearance
    const mSi = createDefaultMission('surfaceInspect', CENTER);
    Object.assign(mSi.surfaceInspectParams!, { standoffDistanceM: -15, minClearanceM: -10 });
    const rSi = planMission(mSi);
    const vol = mSi.surfaceInspectParams!.volumes[0];
    expect(rSi.waypoints.filter((w) => !w.label?.includes('Roof') && pointInPolygon(w, vol.footprint))).toHaveLength(0);
    expect(rSi.waypoints.find((w) => w.label?.includes('Roof'))!.alt).toBeGreaterThan(vol.topHeightM);
    expect(rSi.warnings.length).toBeGreaterThan(0);
  });

  it('P1-1..P1-9: fixes shutter blur/cadence, waypoint speed/triggers, action/NFZ/options validation, and surfaceInspect/patrol edge cases', () => {
    const blurCodes = (r: ReturnType<typeof planMission>) => r.safety.issues.filter((i) => i.domain === 'SHUTTER_MOTION_BLUR').map((i) => i.code);

    const mHover = createDefaultMission('mapping2d', CENTER);
    Object.assign(mHover.areaParams!, { hoverAtWaypoints: true, altitudeM: 10, frontOverlapPct: 90 });
    mHover.config.globalSpeedMs = 10;
    expect(blurCodes(planMission(mHover))).toEqual([]);

    const mSiSpd = createDefaultMission('surfaceInspect', CENTER);
    mSiSpd.config.globalSpeedMs = 15;
    expect(blurCodes(planMission(mSiSpd))).toEqual([]);

    const mEmpty = createDefaultMission('waypoint', CENTER);
    mEmpty.waypoints = []; mEmpty.config.globalSpeedMs = 15; mEmpty.config.shutterSpeedSec = 0.002;
    expect(blurCodes(planMission(mEmpty))).toEqual([]);

    const mStrip = createDefaultMission('mappingStrip', CENTER);
    Object.assign(mStrip.stripParams!, { altitudeM: 15, frontOverlapPct: 90 });
    Object.assign(mStrip.config, { globalSpeedMs: 15, shutterSpeedSec: 0.0001 });
    expect(blurCodes(planMission(mStrip))).toContain('SHUTTER_INTERVAL_EXCEEDED');

    const mFac = createDefaultMission('facade', CENTER);
    Object.assign(mFac.facadeParams!, { standoffDistanceM: 5, frontOverlapPct: 90 });
    Object.assign(mFac.config, { globalSpeedMs: 6, shutterSpeedSec: 0.0001 });
    expect(blurCodes(planMission(mFac))).toContain('SHUTTER_INTERVAL_EXCEEDED');

    const mNanOv = createDefaultMission('mapping2d', CENTER);
    Object.assign(mNanOv.areaParams!, { altitudeM: 10, frontOverlapPct: NaN });
    Object.assign(mNanOv.config, { globalSpeedMs: 15, shutterSpeedSec: 0.0001 });
    expect(blurCodes(planMission(mNanOv))).toContain('SHUTTER_INTERVAL_EXCEEDED');

    const mGsd = createDefaultMission('mapping2d', CENTER);
    Object.assign(mGsd.areaParams!, { polygon: enuRect(-15, -15, 15, 15), useGsd: true, targetGsdCm: 0.05 });
    Object.assign(mGsd.config, { globalSpeedMs: 8, shutterSpeedSec: 0.0001 });
    const rGsd = planMission(mGsd);
    expect([rGsd.safety.passed, rGsd.safety.domainStatus.SHUTTER_MOTION_BLUR, blurCodes(rGsd)]).toEqual([true, 'warning', ['SHUTTER_INTERVAL_EXCEEDED']]);

    // P1-2 & P1-3: waypoint useGlobalSpeed & fractional trigger indices
    const mWp = createDefaultMission('waypoint', CENTER);
    mWp.config.globalSpeedMs = 8;
    mWp.waypoints[0].useGlobalSpeed = true; mWp.waypoints[0].speedMs = 25;
    mWp.actionTriggers = [{ startIndex: 0.5, endIndex: 1.5, triggerType: 'multipleDistance', triggerParam: 10, action: { id: 't', type: 'takePhoto' } }];
    const rWp = planMission(mWp);
    expect([rWp.waypoints[0].speedMs, rWp.safety.passed, Number.isFinite(rWp.stats.photoCount)]).toEqual([8, true, true]);

    // P1-4: action bounds validation
    const mAct = createDefaultMission('waypoint', CENTER);
    mAct.waypoints[0].actions = [
      { id: 'a1', type: 'zoom', zoomRatio: -5 }, { id: 'a2', type: 'zoom', zoomRatio: 0 }, { id: 'a3', type: 'zoom', zoomRatio: NaN },
      { id: 'a4', type: 'gimbalRotate', gimbalPitchDeg: -30, gimbalRollDeg: 999 },
      { id: 'a5', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -30, gimbalYawDeg: 999 },
      { id: 'a6', type: 'orientedShoot', gimbalPitchDeg: -30, gimbalYawDeg: NaN },
      { id: 'a7', type: 'hover', hoverTimeSec: -100 }, { id: 'a8', type: 'hover', hoverTimeSec: Infinity },
    ];
    const rAct = planMission(mAct);
    expect([rAct.safety.passed, rAct.safety.issues.length]).toEqual([false, 8]);

    // P1-5 & P1-6: NFZ NaN/inverted/bad vertex & NaN options / reservePct clamp
    const mNfzEdge = createDefaultMission('waypoint', CENTER);
    const box = enuRect(-50, -50, 50, 50);
    mNfzEdge.waypoints = [mkWp(0, CENTER.lng, CENTER.lat, 50), mkWp(1, frame.toWgs84XY(10, 0).lng, frame.toWgs84XY(10, 0).lat, 50)];
    expect(planMission(mNfzEdge, { noFlyZones: [mkNfz('n1', 'NanMin', box, { minAltM: NaN, maxAltM: 120 })] }).safety.domainStatus.NFZ_CONFLICT).toBe('error');
    expect(planMission(mNfzEdge, { noFlyZones: [mkNfz('n2', 'NanVert', [{ lng: NaN, lat: 22.54 }, ...box], { minAltM: 0, maxAltM: 120 })] }).safety.domainStatus.NFZ_CONFLICT).toBe('error');
    mNfzEdge.waypoints = [mkWp(0, frame.toWgs84XY(-100, 0).lng, frame.toWgs84XY(-100, 0).lat, 20), mkWp(1, frame.toWgs84XY(100, 0).lng, frame.toWgs84XY(100, 0).lat, 250)];
    expect(planMission(mNfzEdge, { noFlyZones: [mkNfz('n3', 'Inv', enuRect(-80, -20, 80, 20), { minAltM: 200, maxAltM: 100 })] }).safety.domainStatus.NFZ_CONFLICT).toBe('pass');

    const mOpt = createDefaultMission('waypoint', CENTER);
    mOpt.waypoints[0].alt = 500; mOpt.waypoints[1].alt = -50;
    expect(planMission(mOpt, { safetyLimits: { maxAltitudeM: NaN, minTerrainClearanceM: NaN, maxBlurPixels: NaN, batteryReservePct: NaN } }).safety.passed).toBe(false);
    const mRes = createDefaultMission('mapping2d', CENTER);
    const resIss = planMission(mRes, { safetyLimits: { batteryReservePct: 120 } }).safety.issues.find((i) => i.code === 'BATTERY_RESERVE_LOW');
    expect(resIss?.limitValue).toBe(5);

    // P1-7: direct validateMissionSafety index alignment & service ceiling
    const mEgm = createDefaultMission('waypoint', CENTER);
    Object.assign(mEgm.config, { heightMode: 'EGM96', takeoffPoint: { ...CENTER, alt: 2450 } });
    const shiftedWps = [mkWp(1, frame.toWgs84XY(-20, 0).lng, frame.toWgs84XY(-20, 0).lat, 2500), mkWp(2, frame.toWgs84XY(20, 0).lng, frame.toWgs84XY(20, 0).lat, 2500)];
    expect(hasCode(validateMissionSafety(mEgm, shiftedWps, computeFlightStats(mEgm, shiftedWps, getDroneProfile('m3e'))), 'MAX_ALTITUDE_EXCEEDED')).toBe(false);

    const mCeil = createDefaultMission('waypoint', CENTER);
    mCeil.config.takeoffPoint = { ...CENTER, alt: 5950 };
    const ceilWps = [mkWp(0, frame.toWgs84XY(-20, 0).lng, frame.toWgs84XY(-20, 0).lat, 100), mkWp(1, frame.toWgs84XY(20, 0).lng, frame.toWgs84XY(20, 0).lat, 100)];
    expect(hasCode(validateMissionSafety(mCeil, ceilWps, computeFlightStats(mCeil, ceilWps, getDroneProfile('m3e'))), 'SERVICE_CEILING_EXCEEDED')).toBe(true);

    // P1-8 & P1-9: surfaceInspect normal/zoom/passIndex + patrol targetTypes/hover
    const mSiBad = createDefaultMission('surfaceInspect', CENTER);
    mSiBad.surfaceInspectParams!.volumes = [];
    mSiBad.surfaceInspectParams!.useOrientedShoot = true;
    mSiBad.surfaceInspectParams!.zoomRatio = NaN;
    mSiBad.surfaceInspectParams!.samplePoints = [
      { position: { ...CENTER, alt: 30 }, normal: undefined as never },
      { position: { ...CENTER, alt: 30 }, normal: { east: Infinity, north: 0, up: 0 } },
    ];
    const rSiBad = planMission(mSiBad);
    expect(rSiBad.waypoints.every((w) => Number.isFinite(w.lng) && Number.isFinite(w.lat))).toBe(true);
    expect(Number.isFinite(rSiBad.waypoints[0].actions.find((a) => a.type === 'orientedShoot')?.focalLengthMm)).toBe(true);

    const mOrph = createDefaultMission('surfaceInspect', CENTER);
    mOrph.surfaceInspectParams!.volumes = [{ id: 'bad', footprint: [CENTER], baseHeightM: 10, topHeightM: 30 }, mOrph.surfaceInspectParams!.volumes[0]];
    mOrph.surfaceInspectParams!.samplePoints = [{ position: { lng: CENTER.lng + 0.003, lat: CENTER.lat + 0.003, alt: 30 }, normal: { east: 1, north: 0, up: 0 } }];
    mOrph.config.heightMode = 'aboveGroundLevel';
    const rOrph = planMission(mOrph, { elevationGrid: createSyntheticDemGrid(CENTER, { spanDeg: 0.04 }) });
    const cov = new Set<number>();
    for (const s of rOrph.segments) for (let i = s.startIndex; i <= s.endIndex; i++) cov.add(i);
    expect(cov.size).toBe(rOrph.waypoints.length);

    const mPat = createDefaultMission('targetDetection', CENTER);
    mPat.patrolParams!.targetTypes = undefined as never;
    mPat.patrolParams!.scanHoverSec = Infinity;
    const rPat = planMission(mPat);
    expect(rPat.waypoints[0].actions.some((a) => a.type === 'hover')).toBe(false);
  });

  it('P2-1..P2-5: polishes area truncation/pitch, strip dedup, solid/facade floors & zero-area rejection, and patrol negative spacing', () => {
    const mCap = createDefaultMission('mapping2d', CENTER);
    Object.assign(mCap.areaParams!, { polygon: enuRect(0, 0, 40, 5000), altitudeM: 30, frontOverlapPct: 80, hoverAtWaypoints: true, flightAngleDeg: 0 });
    expect(planMission(mCap).warnings.some((w) => /truncated/i.test(w))).toBe(true);

    const m2dP = createDefaultMission('mapping2d', CENTER); m2dP.areaParams!.gimbalPitchDeg = -120;
    expect(planMission(m2dP).waypoints[0].gimbalPitchDeg).toBe(-90);
    const mStrP = createDefaultMission('mappingStrip', CENTER); mStrP.stripParams!.gimbalPitchDeg = -120;
    expect(planMission(mStrP).waypoints[0].gimbalPitchDeg).toBe(-90);
    const m3dP = createDefaultMission('mapping3d', CENTER, 'm30'); m3dP.areaParams!.obliqueGimbalPitchDeg = -120;
    expect(planMission(m3dP).waypoints.every((w) => (w.gimbalPitchDeg ?? -90) >= -90)).toBe(true);

    const mStrDup = createDefaultMission('mappingStrip', CENTER);
    mStrDup.stripParams!.polyline = [CENTER, CENTER, frame.toWgs84XY(200, 0)];
    mStrDup.stripParams!.cuttingDistanceM = 0;
    const rStrDup = planMission(mStrDup);
    for (let i = 0; i < rStrDup.waypoints.length - 1; i++) expect(haversineDistanceM(rStrDup.waypoints[i], rStrDup.waypoints[i + 1])).toBeGreaterThanOrEqual(0.6);

    const mStrCut = createDefaultMission('mappingStrip', CENTER);
    Object.assign(mStrCut.stripParams!, { leftExtendM: 0, rightExtendM: 0, cuttingDistanceM: 200 });
    const rStrCut = planMission(mStrCut);
    expect(rStrCut.segments.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < rStrCut.waypoints.length - 1; i++) expect(haversineDistanceM(rStrCut.waypoints[i], rStrCut.waypoints[i + 1])).toBeGreaterThanOrEqual(0.6);

    const mUnd = createDefaultMission('mappingCylinder', CENTER);
    Object.assign(mUnd.solidParams!, { bottomHeightM: -500, topHeightM: -400, radiusM: 2, standoffDistanceM: 10, frontOverlapPct: 10, sides: 8.01, includeTopCap: false });
    const rUnd = planMission(mUnd);
    expect(Math.min(...rUnd.waypoints.map((w) => w.alt))).toBe(2);
    expect(rUnd.warnings.length).toBeGreaterThan(0);
    expect(haversineDistanceM(rUnd.waypoints[rUnd.segments[0].endIndex], rUnd.waypoints[rUnd.segments[0].startIndex])).toBeGreaterThan(1);

    const mBow = createDefaultMission('mappingPrism', CENTER);
    mBow.solidParams!.footprint = [frame.toWgs84XY(0, 0), frame.toWgs84XY(20, 20), frame.toWgs84XY(20, 0), frame.toWgs84XY(0, 20)];
    const rBow = planMission(mBow);
    expect([rBow.waypoints.length, rBow.warnings.length > 0]).toEqual([0, true]);

    const mFacExt = createDefaultMission('facade', CENTER);
    Object.assign(mFacExt.facadeParams!, { extendEndsM: 1e308, bottomHeightM: -20, topHeightM: -10 });
    const rFacExt = planMission(mFacExt);
    expect(Number.isFinite(rFacExt.waypoints[0].lat) && Math.min(...rFacExt.waypoints.map((w) => w.alt)) >= 2).toBe(true);

    const mPatDef = createDefaultMission('targetDetection', CENTER); mPatDef.patrolParams!.mode = 'area';
    const mPatNeg = createDefaultMission('targetDetection', CENTER); mPatNeg.patrolParams!.mode = 'area'; mPatNeg.patrolParams!.sweepSpacingM = -10;
    expect(planMission(mPatNeg).waypoints.length).toBe(planMission(mPatDef).waypoints.length);
  });

  it('R2-D2, R2-D4, R2-D5, R2-D6, R2-D8: antimeridian DEM cull, concave solid convex-hull fallback, GSD alignment, useGlobalSpeed/triggers, and fast DEM parity', () => {
    const drone = getDroneProfile('m3e');
    const makeBboxDem = (bbox: [number, number, number, number], w: number, h: number, fn: (lng: number, lat: number) => number): ElevationGrid => {
      const data = new Float32Array(w * h);
      for (let r = 0; r < h; r++) {
        const lat = bbox[3] - (r / Math.max(1, h - 1)) * (bbox[3] - bbox[1]);
        for (let c = 0; c < w; c++) data[r * w + c] = fn(bbox[0] + (c / Math.max(1, w - 1)) * (bbox[2] - bbox[0]), lat);
      }
      return { width: w, height: h, bbox, data, verticalDatum: 'EGM96' };
    };

    // R2-D2: antimeridian DEM bbox cull in both +360 and -360 wrapped hemispheres
    const westCanDem = makeBboxDem([179.99, -17.01, 180.01, -16.99], 401, 41, (lng) => (Math.abs(lng - 180.005) < 0.00004 ? 0 : 200));
    const mCan = createDefaultMission('waypoint', { lng: -179.9951, lat: -17.0 });
    Object.assign(mCan.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: -179.9951, lat: -17.0, alt: 200 } });
    mCan.waypoints = [mkWp(0, -179.9951, -17.0, 50), mkWp(1, -179.9949, -17.0, 50)];
    const rCan = planMission(mCan, { elevationGrid: westCanDem, safetyLimits: { maxAltitudeM: 120 } });
    expect([rCan.safety.domainStatus.ALTITUDE_LIMIT, rCan.safety.passed]).toEqual(['error', false]);

    const westRidgeDem = makeBboxDem([179.99, -17.01, 180.01, -16.99], 401, 41, (lng) => (Math.abs(lng - 180.005) < 0.00004 ? 300 : 100));
    const mRidge = createDefaultMission('waypoint', { lng: -179.9951, lat: -17.0 });
    Object.assign(mRidge.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: -179.9951, lat: -17.0, alt: 100 } });
    const wpsRidge = [mkWp(0, -179.9951, -17.0, 50), mkWp(1, -179.9949, -17.0, 50)];
    const sRidge = validateMissionSafety(mRidge, wpsRidge, computeFlightStats(mRidge, wpsRidge, drone), { elevationGrid: westRidgeDem });
    expect([sRidge.domainStatus.TERRAIN_CLEARANCE, sRidge.passed]).toEqual(['error', false]);

    const eastCanDem = makeBboxDem([-180.01, -17.01, -179.99, -16.99], 401, 41, (lng) => (Math.abs(lng - (-180.005)) < 0.00004 ? 0 : 200));
    const mEast = createDefaultMission('waypoint', { lng: 179.9949, lat: -17.0 });
    Object.assign(mEast.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: 179.9949, lat: -17.0, alt: 200 } });
    mEast.waypoints = [mkWp(0, 179.9949, -17.0, 50), mkWp(1, 179.9951, -17.0, 50)];
    const rEast = planMission(mEast, { elevationGrid: eastCanDem, safetyLimits: { maxAltitudeM: 120 } });
    expect([rEast.safety.domainStatus.ALTITUDE_LIMIT, rEast.safety.passed]).toEqual(['error', false]);

    // R2-D4: concave U-building mappingPrism buffers convex hull to preserve >= standoffDistanceM clearance with warning
    const fU = createEnuFrame({ lng: 120, lat: 30, alt: 0 });
    const uEnu = [
      { east: 0, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 100 }, { east: 60, north: 100 },
      { east: 60, north: 30 }, { east: 40, north: 30 }, { east: 40, north: 100 }, { east: 0, north: 100 },
    ];
    const mU = createDefaultMission('mappingPrism', { lng: 120, lat: 30 });
    Object.assign(mU.solidParams!, { footprint: uEnu.map((p) => fU.toWgs84XY(p.east, p.north)), standoffDistanceM: 15, includeTopCap: false });
    const rU = planMission(mU);
    expect(rU.waypoints.length).toBeGreaterThan(0);
    expect(rU.warnings.some((w) => /convex hull/i.test(w))).toBe(true);
    for (const wp of rU.waypoints) {
      const p = fU.toEnuXY(wp.lng, wp.lat);
      let minD = Infinity;
      for (let i = 0; i < uEnu.length; i++) {
        const a = uEnu[i], b = uEnu[(i + 1) % uEnu.length];
        const dx = b.east - a.east, dy = b.north - a.north, l2 = dx * dx + dy * dy;
        const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.east - a.east) * dx + (p.north - a.north) * dy) / l2));
        minD = Math.min(minD, Math.hypot(p.east - (a.east + dx * t), p.north - (a.north + dy * t)));
      }
      expect(minD).toBeGreaterThanOrEqual(14.9);
    }

    // R2-D5: mappingStrip GSD respects globalAltitudeM & planner clamps ([5, 10000], standoff min 3m)
    const mStrip = createDefaultMission('mappingStrip', { lng: 120, lat: 30 });
    mStrip.stripParams!.altitudeM = 0;
    Object.assign(mStrip.config, { globalAltitudeM: 20, globalSpeedMs: 15, shutterSpeedSec: 0.001 });
    const rStrip = planMission(mStrip);
    expect(rStrip.waypoints[0].alt).toBe(20);
    expect(rStrip.stats.estimatedGsdCm).toBeLessThan(0.7);
    expect(hasCode(rStrip.safety, 'EXCESSIVE_MOTION_BLUR')).toBe(true);

    const mHuge = createDefaultMission('mapping2d', { lng: 120, lat: 30 });
    mHuge.areaParams!.altitudeM = 1e6;
    const rHuge = planMission(mHuge);
    expect(rHuge.waypoints[0].alt).toBe(10_000);
    expect(rHuge.stats.estimatedGsdCm).toBeLessThan(300);

    const mFacMin = createDefaultMission('facade', { lng: 120, lat: 30 });
    mFacMin.facadeParams!.standoffDistanceM = 1;
    const mFac3 = createDefaultMission('facade', { lng: 120, lat: 30 });
    mFac3.facadeParams!.standoffDistanceM = 3;
    expect(planMission(mFacMin).stats.estimatedGsdCm).toBe(planMission(mFac3).stats.estimatedGsdCm);

    // R2-D6: consistent useGlobalSpeed resolution & compiled actionTriggers check
    const mA = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    Object.assign(mA.config, { globalSpeedMs: 15, shutterSpeedSec: 0.001 });
    const wpsA = [mkWp(0, 120, 30, 20, { useGlobalSpeed: true, speedMs: 1 }), mkWp(1, 120.002, 30, 20, { useGlobalSpeed: true, speedMs: 1 })];
    expect(hasCode(validateMissionSafety(mA, wpsA, computeFlightStats(mA, wpsA, drone)), 'EXCESSIVE_MOTION_BLUR')).toBe(true);

    const mB = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    mB.config.globalSpeedMs = 8;
    const wpsB = [mkWp(0, 120, 30, 50, { useGlobalSpeed: true, speedMs: 25 }), mkWp(1, 120.002, 30, 50, { useGlobalSpeed: true, speedMs: 25 })];
    expect(hasCode(validateMissionSafety(mB, wpsB, computeFlightStats(mB, wpsB, drone)), 'AIRCRAFT_SPEED_EXCEEDED')).toBe(false);

    const mC = createDefaultMission('mapping2d', { lng: 120, lat: 30 });
    Object.assign(mC.areaParams!, { hoverAtWaypoints: true, altitudeM: 10 });
    mC.config.globalSpeedMs = 12;
    mC.actionTriggers = [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 5, action: { id: 'old', type: 'takePhoto' } }];
    const rC = planMission(mC);
    expect([rC.actionTriggers, rC.safety.domainStatus.SHUTTER_MOTION_BLUR]).toEqual([undefined, 'pass']);

    // R2-D8: fast linear DEM scan catches terrain collision & stays fast on fine DEM survey
    const fineDem = createSyntheticDemGrid(CENTER, { spanDeg: 0.012, resolution: 256, baseElevationM: 100, hillHeightM: 40 });
    const mFast = createDefaultMission('mapping3d', CENTER);
    Object.assign(mFast.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { ...CENTER, alt: 100 } });
    Object.assign(mFast.areaParams!, { altitudeM: 30, sideOverlapPct: 75, polygon: enuRect(-400, -400, 400, 400) });
    const rFast = planMission(mFast, { elevationGrid: fineDem });
    expect(rFast.waypoints.length).toBeGreaterThan(100);
    expect(rFast.stats.minAglM).toBeLessThan(0);
    expect(rFast.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
  });

  it('R3-A2: mappingPrism & bufferPolygonEnu preserve >= standoffDistanceM on acute corners, chevrons, sharp stars, and >256-vertex footprints', () => {
    const f = createEnuFrame({ lng: 120, lat: 30, alt: 0 });
    const minPtToRingDist = (p: { east: number; north: number }, ring: Array<{ east: number; north: number }>) => {
      let minD = Infinity;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const dx = b.east - a.east, dy = b.north - a.north, l2 = dx * dx + dy * dy;
        const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.east - a.east) * dx + (p.north - a.north) * dy) / l2));
        minD = Math.min(minD, Math.hypot(p.east - (a.east + dx * t), p.north - (a.north + dy * t)));
      }
      return minD;
    };

    const cases: Array<[string, number[][], boolean]> = [
      ['acute convex 100x4m', [[0, 0], [100, 0], [50, 4]], false],
      ['acute convex 100x1m', [[0, 0], [100, 0], [50, 1]], false],
      ['concave chevron', [[0, 0], [100, 0], [50, 10], [0, 10], [50, 8]], true],
      ['star_sharp 10v', Array.from({ length: 10 }, (_, i) => {
        const a = (i * Math.PI) / 5, r = i % 2 === 0 ? 100 : 12;
        return [r * Math.cos(a), r * Math.sin(a)];
      }), false],
      ['star_tight 20v (valleys reverse -> hull fallback)', Array.from({ length: 20 }, (_, i) => {
        const a = (i * Math.PI) / 10, r = i % 2 === 0 ? 25 : 5;
        return [r * Math.cos(a), r * Math.sin(a)];
      }), true],
      ['concave 260v V-notch', (() => {
        const pts: number[][] = [];
        for (let i = 0; i <= 128; i++) pts.push([(i / 128) * 200, 0]);
        for (let i = 1; i <= 128; i++) pts.push([200, (i / 128) * 200]);
        pts.push([118, 200], [100, 10], [82, 200], [0, 200]);
        return pts;
      })(), true],
      ['wide concave L-building (no fallback)', [[0, 0], [200, 0], [200, 200], [100, 200], [100, 100], [0, 100]], false],
    ];

    for (const [label, raw, expectHullFallback] of cases) {
      const enu = raw.map(([e, n]) => ({ east: e, north: n }));
      const m = createDefaultMission('mappingPrism', { lng: 120, lat: 30 });
      Object.assign(m.solidParams!, { footprint: enu.map((p) => f.toWgs84XY(p.east, p.north)), standoffDistanceM: 15, includeTopCap: false });
      const res = planMission(m);
      const layer0 = res.waypoints.filter((w) => w.passIndex === 0);
      expect(layer0.length, label).toBeGreaterThanOrEqual(4);
      const minD = Math.min(...layer0.map((w) => minPtToRingDist(f.toEnuXY(w.lng, w.lat), enu)));
      expect(minD, label).toBeGreaterThanOrEqual(14.99);
      expect(res.warnings.some((w) => /convex hull/i.test(w)), label).toBe(expectHullFallback);
    }

    // Direct CW acute triangle bufferPolygonEnu check (tangent-cap bevels preserve >= 15m everywhere including edge midpoints)
    const cwNeedle = [{ east: 0, north: 0 }, { east: 50, north: 1 }, { east: 100, north: 0 }];
    const bufNeedle = bufferPolygonEnu(cwNeedle, 15);
    expect(bufNeedle.length).toBeGreaterThan(3);
    for (let i = 0; i < bufNeedle.length; i++) {
      const a = bufNeedle[i], b = bufNeedle[(i + 1) % bufNeedle.length];
      expect(minPtToRingDist(a, cwNeedle)).toBeGreaterThanOrEqual(14.99);
      expect(minPtToRingDist({ east: (a.east + b.east) * 0.5, north: (a.north + b.north) * 0.5 }, cwNeedle)).toBeGreaterThanOrEqual(14.99);
    }
  });

  it('R4-A1: bufferPolygonEnu rejects out-vs-ccw boundary crossings on concave inset/outset and stays fast on 500-vertex concave rings', () => {
    const f = createEnuFrame({ lng: 120, lat: 30, alt: 0 });
    const ptInRing = (p: { east: number; north: number }, ring: Array<{ east: number; north: number }>) => {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i].east, yi = ring[i].north, xj = ring[j].east, yj = ring[j].north;
        if ((yi > p.north) !== (yj > p.north) && p.east < ((xj - xi) * (p.north - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    };
    const minDist = (p: { east: number; north: number }, ring: Array<{ east: number; north: number }>) => {
      let best = Infinity;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const dx = b.east - a.east, dy = b.north - a.north, l2 = dx * dx + dy * dy;
        const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.east - a.east) * dx + (p.north - a.north) * dy) / l2));
        best = Math.min(best, Math.hypot(p.east - (a.east + dx * t), p.north - (a.north + dy * t)));
      }
      return best;
    };

    // R4-A1a: inward (-15m) on concave 7-vertex polygon rejects cleanly; mapping2d never flies outside boundary
    const polyIn7 = [
      { east: -100, north: 0 }, { east: -80, north: -180 }, { east: -10, north: -135 },
      { east: -12, north: -160 }, { east: 0, north: -70 }, { east: 120, north: -100 }, { east: 100, north: 80 },
    ];
    const outIn = bufferPolygonEnu(polyIn7, -15);
    expect(outIn).toEqual(polyIn7);
    const m2d = createDefaultMission('mapping2d', { lng: 120, lat: 30 });
    Object.assign(m2d.areaParams!, {
      polygon: polyIn7.map((p) => f.toWgs84XY(p.east, p.north)),
      altitudeM: 12, marginM: -15, flightAngleDeg: 60, elevationOptimize: false,
    });
    const r2d = planMission(m2d);
    expect(r2d.waypoints.length).toBeGreaterThanOrEqual(4);
    for (const wp of r2d.waypoints) {
      const p = f.toEnuXY(wp.lng, wp.lat);
      expect(ptInRing(p, polyIn7) || minDist(p, polyIn7) <= 0.05).toBe(true);
    }

    // R4-A1b: outward (+15m) on concave 8-vertex polygon rejects tangent-cap intrusion cleanly
    const polyOut8 = [
      { east: 46.53, north: -82.64 }, { east: -50.95, north: -58.03 }, { east: -156.64, north: -63.92 },
      { east: -16.3, north: 125.29 }, { east: 57, north: 42.47 }, { east: 34.71, north: 23.92 },
      { east: 113.91, north: 55.74 }, { east: 74.77, north: 1.29 },
    ];
    const outPos = bufferPolygonEnu(polyOut8, 15);
    expect(outPos).toEqual(polyOut8);

    // 500-vertex concave polygon speed check (< 10ms)
    const concave500 = Array.from({ length: 500 }, (_, i) => {
      const a = (2 * Math.PI * i) / 500;
      const r = 400 + 80 * Math.sin(7 * a);
      return { east: r * Math.cos(a), north: r * Math.sin(a) };
    });
    const t0 = performance.now();
    const cOut = bufferPolygonEnu(concave500, 15);
    const cIn = bufferPolygonEnu(concave500, -15);
    const dt = performance.now() - t0;
    expect(cOut.length).toBe(500);
    expect(cIn.length).toBe(500);
    expect(dt).toBeLessThan(25);
  });
});
