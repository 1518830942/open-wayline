import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG,
  createDefaultMission,
  createSampleMissions,
  createSyntheticDemGrid,
  enuToWgs84,
  findDroneByWpmlEnum,
  getDroneProfile,
  planMission,
  type MissionType,
  type NoFlyZone,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

describe('Drone Catalog', () => {
  it('contains all expected public enterprise/dock/mapping drone profiles', () => {
    const ids = DRONE_CATALOG.map((d) => d.id);
    for (const expected of [
      'm30',
      'm30t',
      'm3e',
      'm3t',
      'm3ta',
      'm3d',
      'm3td',
      'm4e',
      'm4t',
      'm4d',
      'm4td',
      'm350_h20',
      'm350_p1',
      'generic',
    ]) {
      expect(ids).toContain(expected);
    }

    expect(findDroneByWpmlEnum(99, 0, 88).id).toBe('m4e');
    expect(findDroneByWpmlEnum(67, 1, 53).id).toBe('m30t');
    expect(findDroneByWpmlEnum(89, 0, 50).id).toBe('m350_p1');
    expect(getDroneProfile('nonexistent').id).toBe('m3e');
  });
});

describe('All 7 Mission Planners / 9 Mission Types', () => {
  const allTypes: MissionType[] = [
    'waypoint',
    'mapping2d',
    'mapping3d',
    'mappingStrip',
    'facade',
    'mappingPrism',
    'mappingCylinder',
    'surfaceInspect',
    'targetDetection',
  ];

  it('plans every mission type with valid geometry, stats, and elevation profile', () => {
    const samples = createSampleMissions(CENTER);
    expect(samples).toHaveLength(allTypes.length);

    for (const mission of samples) {
      const compiled = planMission(mission);
      expect(compiled.waypoints.length).toBeGreaterThanOrEqual(2);
      expect(compiled.stats.totalDistanceM).toBeGreaterThan(0);
      expect(compiled.stats.estimatedDurationSec).toBeGreaterThan(0);
      expect(compiled.stats.elevationProfile.length).toBeGreaterThanOrEqual(2);
      expect(compiled.stats.photoCount).toBeGreaterThan(0);
      expect(compiled.safety.passed).toBe(true);

      for (const wp of compiled.waypoints) {
        expect(Number.isFinite(wp.lng)).toBe(true);
        expect(Number.isFinite(wp.lat)).toBe(true);
        expect(Number.isFinite(wp.alt)).toBe(true);
      }
    }
  });

  it('generates 5 distinct passes for mapping3d oblique missions', () => {
    const m3d = createDefaultMission('mapping3d', CENTER);
    const compiled = planMission(m3d);
    expect(compiled.segments).toHaveLength(5);
    expect(compiled.wpmlTemplateType).toBe('mapping3d');
    const nadirWps = compiled.waypoints.filter((w) => w.passIndex === 0);
    const obliqueWps = compiled.waypoints.filter((w) => (w.passIndex ?? 0) > 0);
    expect(nadirWps[0].gimbalPitchDeg).toBe(-90);
    expect(obliqueWps[0].gimbalPitchDeg).toBe(-45);
  });

  it('auto-segments corridor strips when cuttingDistanceM is set', () => {
    const strip = createDefaultMission('mappingStrip', CENTER);
    strip.stripParams!.cuttingDistanceM = 200;
    const compiled = planMission(strip);
    expect(compiled.segments.length).toBeGreaterThanOrEqual(2);
  });

  it('supports inclined facades and vertical/horizontal scan patterns', () => {
    const facade = createDefaultMission('facade', CENTER);
    facade.facadeParams!.inclinationDeg = 15;
    facade.facadeParams!.scanPattern = 'vertical';
    const compiled = planMission(facade);
    expect(compiled.waypoints.length).toBeGreaterThanOrEqual(4);
    // All waypoints face inward toward the facade
    const headings = new Set(compiled.waypoints.map((w) => Math.round(w.headingDeg ?? 0)));
    expect(headings.size).toBe(1);
  });

  it('compiles surfaceInspect to universal WPML waypoint with opt-in orientedShoot actions', () => {
    const si = createDefaultMission('surfaceInspect', CENTER);
    si.surfaceInspectParams!.useOrientedShoot = true;
    si.surfaceInspectParams!.samplePoints = [
      {
        position: { lng: CENTER.lng, lat: CENTER.lat, alt: 30 },
        normal: { east: 1, north: 0, up: 0.2 },
        label: 'Antenna Mast',
      },
    ];
    const compiled = planMission(si);
    expect(compiled.wpmlTemplateType).toBe('waypoint');
    const oriented = compiled.waypoints.flatMap((w) =>
      w.actions.filter((a) => a.type === 'orientedShoot'),
    );
    expect(oriented.length).toBe(compiled.waypoints.length);
  });

  it('supports both route and area modes for AI patrol (targetDetection)', () => {
    const patrol = createDefaultMission('targetDetection', CENTER);
    patrol.patrolParams!.mode = 'area';
    const compiled = planMission(patrol);
    expect(compiled.waypoints.length).toBeGreaterThanOrEqual(4);
    expect(compiled.waypoints[0].actions.some((a) => a.type === 'startRecord')).toBe(true);
    expect(
      compiled.waypoints[compiled.waypoints.length - 1].actions.some(
        (a) => a.type === 'stopRecord',
      ),
    ).toBe(true);
  });
});

describe('6-Domain Pre-Flight Safety Validator', () => {
  it('flags ALTITUDE_LIMIT when waypoint exceeds ceiling', () => {
    const m = createDefaultMission('waypoint', CENTER);
    m.waypoints[1].alt = 180;
    const res = planMission(m, { safetyLimits: { maxAltitudeM: 120 } });
    expect(res.safety.passed).toBe(false);
    expect(res.safety.domainStatus.ALTITUDE_LIMIT).toBe('error');
    expect(res.safety.issues.some((i) => i.code === 'MAX_ALTITUDE_EXCEEDED')).toBe(true);
  });

  it('flags TERRAIN_CLEARANCE when flight path intersects a DEM hill', () => {
    const dem = createSyntheticDemGrid(CENTER, {
      spanDeg: 0.01,
      resolution: 32,
      baseElevationM: 0,
      hillHeightM: 80,
    });
    const m = createDefaultMission('waypoint', CENTER);
    m.config.heightMode = 'relativeToStartPoint';
    m.config.takeoffPoint = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    for (const wp of m.waypoints) wp.alt = 25;

    const res = planMission(m, { elevationGrid: dem });
    expect(res.safety.domainStatus.TERRAIN_CLEARANCE).not.toBe('pass');
    expect(
      res.safety.issues.some((i) => i.domain === 'TERRAIN_CLEARANCE'),
    ).toBe(true);
  });

  it('flags SHUTTER_MOTION_BLUR at high speed with slow shutter', () => {
    const m = createDefaultMission('mapping2d', CENTER);
    m.areaParams!.altitudeM = 25;
    m.config.globalSpeedMs = 14;
    m.config.shutterSpeedSec = 0.01; // 1/100s slow shutter
    const res = planMission(m);
    expect(res.safety.domainStatus.SHUTTER_MOTION_BLUR).not.toBe('pass');
    expect(
      res.safety.issues.some((i) => i.code === 'EXCESSIVE_MOTION_BLUR'),
    ).toBe(true);
  });

  it('flags GIMBAL_LIMIT when pitch exceeds drone mechanical bounds', () => {
    const m = createDefaultMission('waypoint', CENTER, 'm3e'); // M3E pitch min = -90, max = +35
    m.waypoints[0].gimbalPitchDeg = -115;
    const res = planMission(m);
    expect(res.safety.passed).toBe(false);
    expect(res.safety.domainStatus.GIMBAL_LIMIT).toBe('error');
    expect(
      res.safety.issues.some((i) => i.code === 'GIMBAL_PITCH_OUT_OF_RANGE'),
    ).toBe(true);
  });

  it('flags NFZ_CONFLICT for waypoint inside NFZ and flight leg crossing NFZ', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const nfzPoly = [
      enuToWgs84({ east: -20, north: -20, up: 0 }, origin),
      enuToWgs84({ east: 20, north: -20, up: 0 }, origin),
      enuToWgs84({ east: 20, north: 20, up: 0 }, origin),
      enuToWgs84({ east: -20, north: 20, up: 0 }, origin),
    ].map((p) => ({ lng: p.lng, lat: p.lat }));

    const nfz: NoFlyZone = {
      id: 'nfz_tower',
      name: 'Helipad Restriction',
      polygon: nfzPoly,
      minAltM: 0,
      maxAltM: 300,
      severity: 'prohibited',
    };

    const m = createDefaultMission('waypoint', CENTER);
    // Leg goes straight through center (-70,-50) -> (70,60)
    m.waypoints = [
      { ...m.waypoints[0], ...enuToWgs84({ east: -80, north: 0, up: 0 }, origin), alt: 60 },
      { ...m.waypoints[1], ...enuToWgs84({ east: 80, north: 0, up: 0 }, origin), alt: 60 },
    ];
    const res = planMission(m, { noFlyZones: [nfz] });
    expect(res.safety.passed).toBe(false);
    expect(res.safety.domainStatus.NFZ_CONFLICT).toBe('error');
    expect(res.safety.issues.some((i) => i.code === 'SEGMENT_CROSSES_NFZ')).toBe(true);
  });

  it('flags BATTERY_ENDURANCE and suggests split indices on huge long-duration missions', () => {
    const m = createDefaultMission('mapping3d', CENTER, 'generic');
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    // Create a large 1.5km x 1.5km oblique survey at slow speed -> exceeds 35 min battery
    m.areaParams!.polygon = [
      enuToWgs84({ east: -750, north: -750, up: 0 }, origin),
      enuToWgs84({ east: 750, north: -750, up: 0 }, origin),
      enuToWgs84({ east: 750, north: 750, up: 0 }, origin),
      enuToWgs84({ east: -750, north: 750, up: 0 }, origin),
    ].map((p) => ({ lng: p.lng, lat: p.lat }));
    m.areaParams!.altitudeM = 60;
    m.config.globalSpeedMs = 4;
    m.areaParams!.obliqueSpeedMs = 4;

    const res = planMission(m);
    expect(res.stats.recommendedBatteries).toBeGreaterThan(1);
    expect(res.stats.batterySplitWaypointIndices.length).toBeGreaterThan(0);
    expect(res.safety.domainStatus.BATTERY_ENDURANCE).toBe('error');
  });
});
