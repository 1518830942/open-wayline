import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG, createDefaultMission, createSampleMissions, createSyntheticDemGrid,
  enuToWgs84, findDroneByWpmlEnum, getDroneProfile, planMission,
  type Mission, type SafetyDomain,
} from '../src/index.js';
import { ALL_MISSION_TYPES, CENTER, ORIGIN, enuRect, hasCode, mkNfz } from './_helpers.js';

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
