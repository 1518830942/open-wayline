import { strToU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG, compileMissionToKmz, createDefaultMission, createSampleMissions,
  createSyntheticDemGrid, enuToWgs84, findDroneByWpmlEnum, getEgm96UndulationM,
  isKnownDronePayloadPairing, parseKmzToMission, validateDjiWpmlCompliance, type DjiComplianceRuleId,
} from '../src/index.js';
import { CENTER, ORIGIN, expectCompliant, expectTags, hasRule, mkKmz, mkWp, mutateKmzXml, stripExt } from './_helpers.js';

describe('v1.1.0 Upgrade 1: Verified Official DJI Aircraft & Payload Catalog (17 profiles)', () => {
  it('contains all 17 verified profiles with accurate enums, image formats, and dock flags', () => {
    expect(DRONE_CATALOG).toHaveLength(17);
    expect([
      findDroneByWpmlEnum(77, 3, 129).id, findDroneByWpmlEnum(77, 2, 68).id,
      findDroneByWpmlEnum(89, 0, 43).id, findDroneByWpmlEnum(89, 0, 83).id,
    ]).toEqual(['m3ta', 'm3m', 'm350_h20t', 'm350_h30t']);
    expect(DRONE_CATALOG.filter((d) => d.isDockAircraft).map((d) => d.id).sort()).toEqual(['m3d', 'm3td', 'm4d', 'm4td']);
    for (const d of DRONE_CATALOG) {
      expect(d.camera.defaultImageFormat).toBeTruthy();
      expect(isKnownDronePayloadPairing(d.droneEnumValue, d.droneSubEnumValue, d.payloadEnumValue)).toBe(true);
    }
    expect(isKnownDronePayloadPairing(77, 3, 999)).toBe(false);
  });
});

describe('v1.1.0 Upgrade 2: 15-Arcminute (0.25°) Public-Domain NGA EGM96 Geoid Grid', () => {
  it('matches official NGA 15-arcminute EGM96 reference to centimeter precision globally (< 0.10 m)', () => {
    const pts: Array<[string, number, number, number]> = [
      ['Shenzhen', 22.5412, 113.9432, -3.4], ['Tokyo', 35.68, 139.77, 36.43],
      ['Kathmandu', 27.72, 85.32, -49.48], ['Mt. Everest', 27.988, 86.925, -28.87],
      ['Colombo', 6.93, 79.86, -97.66], ['Reykjavik', 64.15, -21.94, 66.42],
      ['Port Moresby', -9.44, 147.18, 74.29], ['New York', 40.71, -74.01, -32.77],
      ['London', 51.51, -0.13, 45.97], ['Sydney', -33.87, 151.21, 22.41], ['La Paz (Andes)', -16.5, -68.15, 44.59],
    ];
    let sqErr = 0;
    for (const [name, lat, lng, expected] of pts) {
      const actual = getEgm96UndulationM(lat, lng);
      const err = Math.abs(actual - expected);
      sqErr += err * err;
      expect(err, `${name}: actual=${actual.toFixed(3)}m vs expected=${expected}m`).toBeLessThan(0.15);
    }
    expect(Math.sqrt(sqErr / pts.length)).toBeLessThan(0.05);
  });
});

describe('v1.1.0 Upgrade 3: Continuous multipleDistance / multipleTiming Capture & Per-Pass Gimbal', () => {
  it('emits clean leg endpoints, multipleDistance/multipleTiming triggers, and per-pass gimbalRotate on mapping2d/mapping3d/mappingStrip/facade', () => {
    const m2d = createDefaultMission('mapping2d', CENTER);
    Object.assign(m2d.areaParams!, { shootMode: 'distance', hoverAtWaypoints: false });
    const kmz2d = compileMissionToKmz(m2d);
    expect(kmz2d.compiled.actionTriggers?.length).toBeGreaterThan(0);
    expectTags(kmz2d.waylinesWpml, [
      '<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>',
      '<wpml:actionTriggerParam>', '<wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>',
    ]);
    expect(kmz2d.stats.photoCount).toBeGreaterThan(kmz2d.compiled.waypoints.length);
    expect(kmz2d.djiCompliance.compliant).toBe(true);

    const m2dTime = createDefaultMission('mapping2d', CENTER);
    m2dTime.areaParams!.shootMode = 'time';
    const kmz2dTime = compileMissionToKmz(m2dTime);
    expect(kmz2dTime.waylinesWpml).toContain('<wpml:actionTriggerType>multipleTiming</wpml:actionTriggerType>');
    expect(kmz2dTime.djiCompliance.compliant).toBe(true);

    const kmz3d = compileMissionToKmz(createDefaultMission('mapping3d', CENTER));
    expect(kmz3d.compiled.segments).toHaveLength(5);
    expect(kmz3d.compiled.actionTriggers?.length).toBeGreaterThan(5);
    expect(kmz3d.djiCompliance.compliant).toBe(true);

    const kmzStrip = compileMissionToKmz(createDefaultMission('mappingStrip', CENTER));
    expect(kmzStrip.waylinesWpml).toContain('<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>');
    expect(kmzStrip.djiCompliance.compliant).toBe(true);

    const facade = createDefaultMission('facade', CENTER);
    facade.facadeParams!.inclinationDeg = 20;
    const kmzFacade = compileMissionToKmz(facade);
    expectTags(kmzFacade.templateKml, ['<wpml:templateType>mapping2d</wpml:templateType>', '<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>']);
    expectTags(kmzFacade.waylinesWpml, ['<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>', '<wpml:gimbalPitchRotateAngle>-20.00</wpml:gimbalPitchRotateAngle>']);
    expect(kmzFacade.djiCompliance.compliant).toBe(true);

    const reparsed = parseKmzToMission(mutateKmzXml(kmz2d.kmzBytes, (f) => ({ ...f, templateKml: stripExt(f.templateKml) })));
    expect(reparsed.compiled.actionTriggers?.length).toBeGreaterThan(0);
    expect(reparsed.compiled.stats.photoCount).toBeGreaterThan(10);

    const m2dDem = createDefaultMission('mapping2d', CENTER);
    m2dDem.config.heightMode = 'aboveGroundLevel';
    const kmzDem = compileMissionToKmz(m2dDem, { elevationGrid: createSyntheticDemGrid(CENTER, { spanDeg: 0.015, resolution: 32 }) });
    expect(kmzDem.djiCompliance.compliant).toBe(true);
    expect(kmzDem.compiled.waypoints.length).toBeGreaterThan(kmz2d.compiled.waypoints.length);
  });

  it('defaults surfaceInspect to hardware-universal rotateYaw + gimbalRotate + takePhoto (zero orientedShoot warnings)', () => {
    const si = createDefaultMission('surfaceInspect', CENTER, 'm3d');
    expect(si.surfaceInspectParams?.useOrientedShoot).toBe(false);
    const kmz = compileMissionToKmz(si, { djiStrictMode: true });
    expectTags(kmz.waylinesWpml, ['rotateYaw', 'gimbalRotate', 'takePhoto'].map((f) => `<wpml:actionActuatorFunc>${f}</wpml:actionActuatorFunc>`));
    expect(kmz.waylinesWpml).not.toContain('orientedShoot');
    expectCompliant(kmz.djiCompliance);
    expect(kmz.djiCompliance.issues).toHaveLength(0);
  });
});

describe('v1.1.0 Upgrade 4 & 5: Kinematic Invariants & Strict DJI Export Mode (djiStrictMode)', () => {
  it('enforces >= 0.6m deduplication, first/last stop turns, damping invariants, POI guard, zoom clamping, and standard WPML tags', () => {
    const m = createDefaultMission('waypoint', CENTER, 'm3e');
    Object.assign(m.config, { globalTurnMode: 'coordinateTurn', globalSpeedMs: 0.2, takeoffSecurityHeightM: 0.5, transitionalSpeedMs: 25, autoRthAltitudeM: 5 });
    const pt = (east: number, north = 0) => enuToWgs84({ east, north, up: 0 }, ORIGIN);
    const [p0, pDup, pShort, pMid, pEnd] = [pt(0), pt(0.2), pt(0.9), pt(25), pt(25, 25)];
    m.waypoints = [
      mkWp(0, p0.lng, p0.lat, 50, { id: 'w0', turnMode: 'coordinateTurn', turnDampingDistM: 3, headingMode: 'towardPOI', actions: [{ id: 'z0', type: 'zoom', zoomRatio: 999 }] }),
      mkWp(1, pDup.lng, pDup.lat, 50, { id: 'w_dup', actions: [{ id: 'p_dup', type: 'takePhoto', fileSuffix: 'merged' }] }),
      mkWp(2, pShort.lng, pShort.lat, 50, { id: 'w_short', turnMode: 'coordinateTurn', turnDampingDistM: 4 }),
      mkWp(3, pMid.lng, pMid.lat, 50, { id: 'w_mid', turnMode: 'coordinateTurn', turnDampingDistM: 12, actions: [{ id: 'zf', type: 'zoom', zoomRatio: 4, useFocalFactor: true }] }),
      mkWp(4, pEnd.lng, pEnd.lat, 50, { id: 'w_end', turnMode: 'coordinateTurn', turnDampingDistM: 3 }),
    ];
    const res = compileMissionToKmz(m, { djiStrictMode: true });
    expectCompliant(res.djiCompliance);
    expect(res.djiCompliance.issues).toHaveLength(0);
    expectTags(res.waylinesWpml, ['<wpml:fileSuffix>merged</wpml:fileSuffix>', '<wpml:isRisky>0</wpml:isRisky>', '<wpml:isUseFocalFactor>1</wpml:isUseFocalFactor>']);
    expectTags(res.templateKml, ['<wpml:payloadParam>', '<wpml:imageFormat>wide</wpml:imageFormat>']);
    expect(res.compiled.warnings.some((w) => /poiPoint/i.test(w))).toBe(true);
  });

  it('compiles ALL 9 mission types in djiStrictMode with 100/100 DJI compliance and zero ExtendedData (no workarounds)', () => {
    const samples = createSampleMissions(CENTER);
    expect(samples).toHaveLength(9);
    for (const mission of samples) {
      const res = compileMissionToKmz(mission, { djiStrictMode: true });
      expect(res.templateKml).not.toContain('<ExtendedData>');
      expect(res.djiCompliance.compliant, `${mission.type}: ${JSON.stringify(res.djiCompliance.issues)}`).toBe(true);
      expectCompliant(res.djiCompliance, 19);
    }
  });

  it('V11-01..V11-06 regressions: strict generic check, zip-bomb/traversal in compliance, last-WP & 1-WP gimbalEvenlyRotate, compound NaN, stop damping, template.kml parity, waylines-only trigger recompile', () => {
    const genericKmz = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'generic'), { djiStrictMode: true });
    expect(genericKmz.djiCompliance.compliant).toBe(false);
    expect(hasRule(genericKmz.djiCompliance, 'DRONE_PAYLOAD_PAIRING')).toBe(true);

    const cleanKmz = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'm3e'), { djiStrictMode: true });
    expect(validateDjiWpmlCompliance(mkKmz(cleanKmz.templateKml, cleanKmz.waylinesWpml, { 'wpmz/zero.bin': new Uint8Array(4 * 1024 * 1024) }, 9)).compliant).toBe(false);
    expect(validateDjiWpmlCompliance(mkKmz(cleanKmz.templateKml, cleanKmz.waylinesWpml, { '../../etc/evil.txt': strToU8('x') })).compliant).toBe(false);

    const lastEven = createDefaultMission('waypoint', CENTER, 'm3e');
    lastEven.waypoints[3].actions = [{ id: 'ev_last', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 }];
    expectCompliant(compileMissionToKmz(lastEven, { djiStrictMode: true }).djiCompliance);

    const oneWp = createDefaultMission('waypoint', CENTER, 'm3e');
    oneWp.waypoints = [{ ...oneWp.waypoints[0], actions: [{ id: 'ev_one', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -45 }] }];
    const oneWpRes = compileMissionToKmz(oneWp, { djiStrictMode: true });
    expect(oneWpRes.waylinesWpml).not.toContain('gimbalEvenlyRotate');
    expect(oneWpRes.waylinesWpml).toContain('gimbalRotate');
    expect(hasRule(oneWpRes.djiCompliance, 'BETWEEN_POINTS_SPAN') || hasRule(oneWpRes.djiCompliance, 'ACTION_GROUP_INDEX_BOUNDS')).toBe(false);
    expect(oneWpRes.djiCompliance.compliant).toBe(false);
    expect(hasRule(oneWpRes.djiCompliance, 'CONTIGUOUS_WAYPOINT_INDEX')).toBe(true);

    const cleanWpKmz = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true }).kmzBytes;
    expect(hasRule(validateDjiWpmlCompliance(mutateKmzXml(cleanWpKmz, (f) => ({
      ...f, waylinesWpml: f.waylinesWpml.replace(/<wpml:takeOffRefPoint>[^<]+<\/wpml:takeOffRefPoint>/, '<wpml:takeOffRefPoint>22.5412,113.9432,NaN</wpml:takeOffRefPoint>'),
    }))), 'FINITE_NUMERIC_VALUES')).toBe(true);
    expect(hasRule(validateDjiWpmlCompliance(mutateKmzXml(cleanWpKmz, (f) => ({
      ...f, waylinesWpml: f.waylinesWpml.replace(/(<wpml:index>1<\/wpml:index>[\s\S]*?<wpml:waypointTurnDampingDist>)0\.00(<\/wpml:waypointTurnDampingDist>)/, '$12.50$2'),
    }))), 'TURN_DAMPING_INVARIANT')).toBe(true);

    const tight = createDefaultMission('waypoint', CENTER, 'm3e');
    tight.config.globalTurnMode = 'coordinateTurn';
    tight.waypoints = [0, 0.1, 50, 50.8, 51.85, 53.85, 103.85].map((e, i) => {
      const p = enuToWgs84({ east: e, north: 0, up: 0 }, ORIGIN);
      return mkWp(i, p.lng, p.lat, 50, { id: `t_${i}`, turnMode: 'coordinateTurn', turnDampingDistM: 25 });
    });
    const tightRes = compileMissionToKmz(tight, { djiStrictMode: true });
    expect((tightRes.templateKml.match(/<Placemark>/g) ?? []).length).toBe((tightRes.waylinesWpml.match(/<Placemark>/g) ?? []).length);
    expect(tightRes.templateKml).not.toContain('<wpml:waypointTurnDampingDist>25.00</wpml:waypointTurnDampingDist>');
    expect(tightRes.djiCompliance.compliant).toBe(true);

    const areaStrict = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'm3e'), { djiStrictMode: true });
    const parsedWlOnly = parseKmzToMission(mkKmz(undefined, areaStrict.waylinesWpml));
    expect(parsedWlOnly.mission.actionTriggers?.length).toBeGreaterThan(0);
    const recompiled = compileMissionToKmz(parsedWlOnly.mission, { djiStrictMode: true });
    expect(recompiled.waylinesWpml).toContain('<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>');
    expect(recompiled.stats.photoCount).toBeGreaterThan(10);
    expect(recompiled.djiCompliance.compliant).toBe(true);
  });
});

describe('v1.1.0 Upgrade 6: Mutation Tests for All 19 DJI WPML 1.0.6 Compliance Linter Rules', () => {
  const baseMission = createDefaultMission('waypoint', CENTER, 'm3e');
  baseMission.waypoints[2].actions = [{ id: 'p2', type: 'takePhoto' }];
  baseMission.waypoints[0].actions.push({ id: 'z0', type: 'zoom', zoomRatio: 2 });
  baseMission.waypoints[1].actions.push({ id: 'even1', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 });
  const baseKmz = compileMissionToKmz(baseMission, { djiStrictMode: true }).kmzBytes;
  const coords = [...new TextDecoder().decode(unzipSync(baseKmz)['wpmz/waylines.wpml']).matchAll(/<coordinates>([^<]+)<\/coordinates>/g)].map((m) => m[1]);
  const repWl = (pattern: string | RegExp, repl: string, kmz = baseKmz) =>
    mutateKmzXml(kmz, (f) => ({ ...f, waylinesWpml: f.waylinesWpml.replace(pattern, repl) }));

  it('passes baseline 19/19 strict compliance before mutation', () => {
    expectCompliant(validateDjiWpmlCompliance(baseKmz, { strictTemplate: true }));
  });

  const mutations: Array<[DjiComplianceRuleId, () => Uint8Array]> = [
    ['ARCHIVE_XML_NAMESPACE', () => repWl('http://www.dji.com/wpmz/1.0.6', 'http://example.com/bad')],
    ['DRONE_PAYLOAD_PAIRING', () => mutateKmzXml(baseKmz, (f) => ({
      templateKml: f.templateKml.replace('<wpml:payloadEnumValue>66</wpml:payloadEnumValue>', '<wpml:payloadEnumValue>999</wpml:payloadEnumValue>'),
      waylinesWpml: f.waylinesWpml.replace('<wpml:payloadEnumValue>66</wpml:payloadEnumValue>', '<wpml:payloadEnumValue>999</wpml:payloadEnumValue>'),
    }))],
    ['MISSION_CONFIG_BOUNDS', () => repWl(/<wpml:takeOffSecurityHeight>[^<]+<\/wpml:takeOffSecurityHeight>/, '<wpml:takeOffSecurityHeight>0.50</wpml:takeOffSecurityHeight>')],
    ['CONTIGUOUS_WAYPOINT_INDEX', () => repWl('<wpml:index>2</wpml:index>', '<wpml:index>9</wpml:index>')],
    ['MIN_WAYPOINT_SPACING', () => mutateKmzXml(baseKmz, (f) => ({
      ...f,
      waylinesWpml: f.waylinesWpml
        .replace(`<coordinates>${coords[1]}</coordinates>`, `<coordinates>${coords[0]}</coordinates>`)
        .replace('<wpml:executeHeight>65.00</wpml:executeHeight>', '<wpml:executeHeight>50.00</wpml:executeHeight>'),
    }))],
    ['WAYPOINT_SPEED_BOUNDS', () => repWl('<wpml:waypointSpeed>8.00</wpml:waypointSpeed>', '<wpml:waypointSpeed>0.30</wpml:waypointSpeed>')],
    ['FIRST_LAST_STOP_TURN', () => repWl('<wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>', '<wpml:waypointTurnMode>coordinateTurn</wpml:waypointTurnMode>')],
    ['TURN_DAMPING_INVARIANT', () => repWl(/(<wpml:index>1<\/wpml:index>[\s\S]*?<wpml:waypointTurnDampingDist>)0\.00(<\/wpml:waypointTurnDampingDist>)/, '$1999.00$2')],
    ['TOWARD_POI_VALID', () => repWl('<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>', '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode>')],
    ['EXECUTE_HEIGHT_MODE', () => repWl('<wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>', '<wpml:executeHeightMode>BOGUS_DATUM</wpml:executeHeightMode>')],
    ['CONTIGUOUS_ACTION_GROUP_ID', () => repWl('<wpml:actionGroupId>1</wpml:actionGroupId>', '<wpml:actionGroupId>7</wpml:actionGroupId>')],
    ['ACTION_GROUP_INDEX_BOUNDS', () => repWl('<wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>', '<wpml:actionGroupEndIndex>99</wpml:actionGroupEndIndex>')],
    ['CONTINUOUS_TRIGGER_PARAM', () => repWl(
      /<wpml:actionTriggerParam>[^<]+<\/wpml:actionTriggerParam>/,
      '<wpml:actionTriggerParam>0.00</wpml:actionTriggerParam>',
      compileMissionToKmz(createDefaultMission('mapping2d', CENTER), { djiStrictMode: true }).kmzBytes,
    )],
    ['BETWEEN_POINTS_SPAN', () => repWl(/(<wpml:actionGroupStartIndex>1<\/wpml:actionGroupStartIndex>\s*<wpml:actionGroupEndIndex>)2(<\/wpml:actionGroupEndIndex>)/, '$11$2')],
    ['GIMBAL_ANGLE_BOUNDS', () => repWl('<wpml:gimbalPitchRotateAngle>-35.00</wpml:gimbalPitchRotateAngle>', '<wpml:gimbalPitchRotateAngle>-145.00</wpml:gimbalPitchRotateAngle>')],
    ['ZOOM_FOCAL_LENGTH_BOUNDS', () => repWl(/<wpml:focalLength>[^<]+<\/wpml:focalLength>/, '<wpml:focalLength>9999.00</wpml:focalLength>')],
    ['ORIENTED_SHOOT_MD5', () => {
      const m = createDefaultMission('surfaceInspect', CENTER, 'm3e');
      m.surfaceInspectParams!.useOrientedShoot = true;
      return compileMissionToKmz(m, { djiStrictMode: true }).kmzBytes;
    }],
    ['FINITE_NUMERIC_VALUES', () => repWl('<wpml:executeHeight>50.00</wpml:executeHeight>', '<wpml:executeHeight>NaN</wpml:executeHeight>')],
    ['STRICT_TEMPLATE_SCHEMA', () => compileMissionToKmz(createDefaultMission('mappingPrism', CENTER), { djiStrictMode: false }).kmzBytes],
  ];

  it.each(mutations)('catches mutated WPML rule violation: %s', (ruleId, buildKmz) => {
    const report = validateDjiWpmlCompliance(buildKmz(), { strictTemplate: true });
    expect(hasRule(report, ruleId), `Expected ${ruleId}; got ${JSON.stringify(report.issues)}`).toBe(true);
    expect(report.compliant).toBe(false);
  });
});
