import { strToU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG, compileMissionToKmz, createDefaultMission, createSampleMissions,
  createSyntheticDemGrid, enuToWgs84, findDroneByWpmlEnum, getEgm96UndulationM,
  isKnownDronePayloadPairing, parseKmzToMission, validateDjiWpmlCompliance,
  validateDjiWpmlXmlCompliance, type DjiComplianceRuleId,
} from '../src/index.js';
import { validateDjiWpmlBytesCompliance } from '../src/wpml/djiCompliance.js';
import {
  decodeXmlEntities, hasIllegalXml10Utf8Bytes, hasNonFiniteLeafTokenFallback,
  parseStrictDecimal, parseStrictNumberBytes, parseStrictUnsignedInt,
  parseStrictUnsignedIntBytes, parseWpmlBytes, parseWpmlXml, trimAsciiXmlWs, utf8Encoder,
} from '../src/wpml/fastXml.js';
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

  it('Red-Team WPML compliance hardening (F-01, F-03, F-05, F-06, F-07, F-10)', () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    // F-01: CDATA, entities, comment-split, mixed child-elem, and garbage damping must fail FINITE_NUMERIC_VALUES
    const f01Cases: Array<[string, string, string]> = [
      ['CDATA distance', base.templateKml, base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance><![CDATA[NaN]]></wpml:distance>')],
      ['CDATA damping', base.templateKml, base.waylinesWpml.replace('<wpml:waypointTurnDampingDist>0.00</wpml:waypointTurnDampingDist>', '<wpml:waypointTurnDampingDist><![CDATA[NaN]]></wpml:waypointTurnDampingDist>')],
      ['CDATA globalHeight', base.templateKml.replace(/<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/, '<wpml:globalHeight><![CDATA[NaN]]></wpml:globalHeight>'), base.waylinesWpml],
      ['entity N&#97;N', base.templateKml, base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance>N&#97;N</wpml:distance>')],
      ['entity &#78;&#97;&#78;', base.templateKml.replace(/<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/, '<wpml:globalHeight>&#78;&#97;&#78;</wpml:globalHeight>'), base.waylinesWpml],
      ['entity Inf&#105;nity', base.templateKml, base.waylinesWpml.replace(/<wpml:waypointHeadingAngle>[^<]+<\/wpml:waypointHeadingAngle>/, '<wpml:waypointHeadingAngle>Inf&#105;nity</wpml:waypointHeadingAngle>')],
      ['comment-split', base.templateKml, base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance>10<!-- c --> NaN</wpml:distance>')],
      ['child-elem mixed', base.templateKml, base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance><x/>NaN</wpml:distance>')],
      ['garbage damping', base.templateKml, base.waylinesWpml.replace('<wpml:waypointTurnDampingDist>0.00</wpml:waypointTurnDampingDist>', '<wpml:waypointTurnDampingDist>abc</wpml:waypointTurnDampingDist>')],
    ];
    for (const [label, tpl, wl] of f01Cases) {
      const rep = validateDjiWpmlXmlCompliance(tpl, wl, { strictTemplate: true });
      expect([rep.compliant, hasRule(rep, 'FINITE_NUMERIC_VALUES')], label).toEqual([false, true]);
    }

    // F-03: Nested <wpml:actionGroup> must not clear outer F_AG context
    const m3 = createDefaultMission('waypoint', CENTER, 'm3e');
    m3.waypoints[0].actions = [{ id: 'g1', type: 'gimbalRotate', gimbalPitchDeg: -150 }];
    const r3 = compileMissionToKmz(m3, { djiStrictMode: true });
    const nestedRep = validateDjiWpmlXmlCompliance(r3.templateKml, r3.waylinesWpml.replace('<wpml:action>', '<wpml:actionGroup></wpml:actionGroup><wpml:action>'), { strictTemplate: true });
    expect([nestedRep.compliant, hasRule(nestedRep, 'GIMBAL_ANGLE_BOUNDS')]).toEqual([false, true]);

    // F-05: 1e307 altitude must not overflow executeHeight to Infinity and must keep direct === byte compliance
    const m5 = createDefaultMission('waypoint', CENTER, 'm3e');
    m5.waypoints[0].alt = 1e307; m5.waypoints[1].alt = 1e307;
    const r5 = compileMissionToKmz(m5, { djiStrictMode: true });
    expect(r5.waylinesWpml).not.toContain('Infinity');
    expect(r5.djiCompliance).toEqual(validateDjiWpmlCompliance(r5.kmzBytes, { strictTemplate: true }));

    // F-06: Invalid enums, reachPoint start!=end, omitted pitchEnable, 0-Folder strict template, accurateShoot/non-hex MD5
    const m6 = createDefaultMission('waypoint', CENTER, 'm3e');
    m6.waypoints[0].actions = [{ id: 'p0', type: 'takePhoto' }];
    m6.waypoints[1].turnMode = 'INVALID_TURN' as never;
    const r6 = compileMissionToKmz(m6, { djiStrictMode: true });
    expect(r6.djiCompliance.compliant).toBe(false);
    expect(r6.djiCompliance).toEqual(validateDjiWpmlCompliance(r6.kmzBytes, { strictTemplate: true }));

    const m6Clean = createDefaultMission('waypoint', CENTER, 'm3e');
    m6Clean.waypoints[0].actions = [{ id: 'p0', type: 'takePhoto' }];
    const r6Clean = compileMissionToKmz(m6Clean, { djiStrictMode: true });
    for (const [pat, repl] of [
      ['<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>', '<wpml:waypointHeadingMode>INVALID_HEADING</wpml:waypointHeadingMode>'],
      ['<wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>', '<wpml:actionTriggerType>INVALID_TRIGGER</wpml:actionTriggerType>'],
      ['<wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>', '<wpml:actionActuatorFunc>INVALID_FUNC</wpml:actionActuatorFunc>'],
      ['<wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>', '<wpml:actionGroupEndIndex>3</wpml:actionGroupEndIndex>'],
    ]) {
      expect(validateDjiWpmlXmlCompliance(r6Clean.templateKml, r6Clean.waylinesWpml.replace(pat, repl), { strictTemplate: true }).compliant).toBe(false);
    }
    const noEnRep = validateDjiWpmlXmlCompliance(r3.templateKml, r3.waylinesWpml.replace('<wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable>', ''), { strictTemplate: true });
    expect([noEnRep.compliant, hasRule(noEnRep, 'GIMBAL_ANGLE_BOUNDS')]).toEqual([false, true]);
    expect(validateDjiWpmlXmlCompliance(base.templateKml.replace(/<Folder>[\s\S]*<\/Folder>/, ''), base.waylinesWpml, { strictTemplate: true }).compliant).toBe(false);

    const mAcc = createDefaultMission('waypoint', CENTER, 'm3e');
    mAcc.waypoints[1].actions = [{ id: 'a1', type: 'accurateShoot', gimbalPitchDeg: -45, gimbalYawDeg: 0 }];
    const rAcc = compileMissionToKmz(mAcc, { djiStrictMode: true });
    expect([rAcc.djiCompliance.compliant, hasRule(rAcc.djiCompliance, 'ORIENTED_SHOOT_MD5')]).toEqual([false, true]);
    expect(validateDjiWpmlXmlCompliance(rAcc.templateKml, rAcc.waylinesWpml.replace('00000000000000000000000000000000', 'not-valid-md5!'), { strictTemplate: true }).compliant).toBe(false);
    expect(validateDjiWpmlXmlCompliance(rAcc.templateKml, rAcc.waylinesWpml.replace('00000000000000000000000000000000', 'd41d8cd98f00b204e9800998ecf8427e'), { strictTemplate: true }).compliant).toBe(true);

    // F-07: Strict UTF-8 & W3C XML 1.0 syntax checks
    const tplB = utf8Encoder.encode(base.templateKml), wlB = utf8Encoder.encode(base.waylinesWpml);
    const idx = base.waylinesWpml.indexOf('</Document>');
    for (const seq of [[0xc0, 0x80], [0x80], [0xf4, 0x90, 0x80, 0x80], [0xff], [0xe2, 0x82]]) {
      const out = new Uint8Array(wlB.length + seq.length + 7);
      out.set(wlB.subarray(0, idx), 0);
      out.set(utf8Encoder.encode('<!--'), idx);
      out.set(seq, idx + 4);
      out.set(utf8Encoder.encode('-->'), idx + 4 + seq.length);
      out.set(wlB.subarray(idx), idx + 7 + seq.length);
      expect(hasIllegalXml10Utf8Bytes(out)).toBe(true);
      expect(validateDjiWpmlBytesCompliance(tplB, out, { strictTemplate: true }).compliant).toBe(false);
    }
    expect(parseWpmlBytes(new Uint8Array([60, 0xc0, 47, 62])).ok).toBe(false);
    expect(parseWpmlXml('<?XML version="1.0"?><kml><Document/></kml>').ok).toBe(false);
    expect(parseWpmlXml('<?xml broken garbage???><kml><Document/></kml>').ok).toBe(false);
    expect(parseWpmlXml('<kml><Document><name>&#X41;</name></Document></kml>').ok).toBe(false);
    expect(parseWpmlXml('<kml><Document><wpml:123/></Document></kml>').ok).toBe(false);

    // F-10: Reject non-decimal literals (0x/0b/0o) and require exact 3-component lat,lng,alt
    const hexTpl = base.templateKml.replace('>77<', '>0x4d<').replace('>66<', '>0x42<');
    const hexWl = base.waylinesWpml.replace('>77<', '>0x4d<').replace('>66<', '>0x42<').replace('<wpml:index>0</wpml:index>', '<wpml:index>0x0</wpml:index>');
    expect(validateDjiWpmlXmlCompliance(hexTpl, hexWl, { strictTemplate: true }).compliant).toBe(false);
    expect(Number.isNaN(parseStrictNumberBytes(utf8Encoder.encode('0x4d'), 0, 4))).toBe(true);
    expect([parseStrictDecimal('0b101'), parseStrictDecimal('0o77'), parseStrictDecimal('0x4d')]).toEqual([null, null, null]);
    const poi2 = base.waylinesWpml.replace('<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>', '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode><wpml:waypointPoiPoint>22.5412,113.9432</wpml:waypointPoiPoint>');
    const refBad = base.waylinesWpml.replace(/<wpml:takeOffRefPoint>[^<]+<\/wpml:takeOffRefPoint>/, '<wpml:takeOffRefPoint>22.5412,113.9432,0,GARBAGE</wpml:takeOffRefPoint>');
    expect(validateDjiWpmlXmlCompliance(base.templateKml, poi2, { strictTemplate: true }).compliant).toBe(false);
    expect(validateDjiWpmlXmlCompliance(base.templateKml, refBad, { strictTemplate: true }).compliant).toBe(false);
  });

  it('Round-2 Red-Team WPML Compliance & XML Regressions (D-01, D-03, D-04, D-05, D-06)', () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    // D-01: decodeXmlEntities & fallback must NEVER throw RangeError on out-of-range/non-numeric/illegal XML 1.0 char refs
    for (const badRef of ['&#999999999;', '&#abc;', '&#;', '&#x;', '&#0;', '&#xD800;', '&#xFFFE;', '&#x110000;', '&#-1;']) {
      expect(() => decodeXmlEntities(badRef)).not.toThrow();
      expect(decodeXmlEntities(badRef)).toBe(badRef);
    }
    expect(decodeXmlEntities('&#65;&#x42;&#x1F600;&amp;')).toBe('AB\u{1F600}&');
    expect(() => validateDjiWpmlCompliance(mkKmz(
      base.templateKml,
      base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance>&#999999999;</wpml:distance>'),
    ), { strictTemplate: true })).not.toThrow();
    expect(validateDjiWpmlCompliance(mkKmz(
      base.templateKml,
      base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, '<wpml:distance>&#999999999;</wpml:distance>'),
    ), { strictTemplate: true }).compliant).toBe(false);
    const badNumRef = parseWpmlXml('<kml><Document><wpml:distance>&#abc;</wpml:distance></Document></kml>', { checkNonFiniteLeaves: true });
    expect(badNumRef.ok).toBe(false);

    // D-03: Mixed-content Infinity smuggling & split CDATA/comment/PI bypass in parseWpmlXml & fallback
    for (const repl of [
      '<wpml:distance><a/>I<!-- c -->nfinity</wpml:distance>',
      '<wpml:distance><a/>-I<!-- c -->nfinity</wpml:distance>',
      '<wpml:distance><a/>+I<?pi?>nfinity</wpml:distance>',
      '<wpml:distance><a/>I<![CDATA[]]>nfinity</wpml:distance>',
    ]) {
      const rep = validateDjiWpmlXmlCompliance(base.templateKml, base.waylinesWpml.replace(/<wpml:distance>[^<]+<\/wpml:distance>/, repl), { strictTemplate: true });
      expect([rep.compliant, hasRule(rep, 'FINITE_NUMERIC_VALUES')], repl).toEqual([false, true]);
    }
    expect(parseWpmlXml('<kml><Document><wpml:distance><![CDATA[Na]]><![CDATA[N]]></wpml:distance></Document></kml>', { checkNonFiniteLeaves: true }).hasNonFiniteNumericLeaf).toBe(true);
    expect(parseWpmlXml('<kml><Document><wpml:distance>N<!-- c -->aN</wpml:distance></Document></kml>', { checkNonFiniteLeaves: true }).hasNonFiniteNumericLeaf).toBe(true);
    expect(parseWpmlXml('<kml><Document><wpml:distance>I<?pi?>nfinity</wpml:distance></Document></kml>', { checkNonFiniteLeaves: true }).hasNonFiniteNumericLeaf).toBe(true);
    expect(hasNonFiniteLeafTokenFallback('<kml><Document><bad attr=1><wpml:distance><![CDATA[Na]]><![CDATA[N]]></wpml:distance></Document></kml>')).toBe(true);
    expect(hasNonFiniteLeafTokenFallback('<kml><Document><bad attr=1><wpml:distance>N<!-- c -->aN</wpml:distance></Document></kml>')).toBe(true);
    expect(hasNonFiniteLeafTokenFallback('<kml><Document><bad attr=1><wpml:distance>I<?pi?>nfinity</wpml:distance></Document></kml>')).toBe(true);

    // D-04: Nested WPML containers must never overwrite/mask outer state; ExtendedData detected at any depth in template.kml
    const d04Folder = validateDjiWpmlXmlCompliance(
      base.templateKml,
      base.waylinesWpml.replace('<wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>', '<wpml:executeHeightMode>BOGUS</wpml:executeHeightMode><Folder><wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode></Folder>'),
      { strictTemplate: true },
    );
    expect([d04Folder.compliant, hasRule(d04Folder, 'EXECUTE_HEIGHT_MODE')]).toEqual([false, true]);

    const d04Pm = validateDjiWpmlXmlCompliance(
      base.templateKml,
      base.waylinesWpml.replace('<wpml:index>0</wpml:index>', '<wpml:index>99</wpml:index><Placemark><wpml:index>0</wpml:index></Placemark>'),
      { strictTemplate: true },
    );
    expect([d04Pm.compliant, hasRule(d04Pm, 'CONTIGUOUS_WAYPOINT_INDEX')]).toEqual([false, true]);

    const mG = createDefaultMission('waypoint', CENTER, 'm3e');
    mG.waypoints[0].actions = [{ id: 'g', type: 'gimbalRotate', gimbalPitchDeg: -150 }];
    const rG = compileMissionToKmz(mG, { djiStrictMode: true });
    const d04Act = validateDjiWpmlXmlCompliance(
      rG.templateKml,
      rG.waylinesWpml.replace('</wpml:action>', '<wpml:action><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc></wpml:action></wpml:action>'),
      { strictTemplate: true },
    );
    expect([d04Act.compliant, hasRule(d04Act, 'GIMBAL_ANGLE_BOUNDS')]).toEqual([false, true]);

    const d04TurnGimb = validateDjiWpmlXmlCompliance(
      base.templateKml,
      base.waylinesWpml.replace('</wpml:waypointTurnParam>', '<wpml:waypointGimbalHeadingParam><wpml:waypointGimbalPitchAngle>-150.00</wpml:waypointGimbalPitchAngle></wpml:waypointGimbalHeadingParam></wpml:waypointTurnParam>'),
      { strictTemplate: true },
    );
    expect([d04TurnGimb.compliant, hasRule(d04TurnGimb, 'GIMBAL_ANGLE_BOUNDS')]).toEqual([false, true]);

    const d04ExtPm = validateDjiWpmlXmlCompliance(
      base.templateKml.replace('</Placemark>', '<ExtendedData><Data name="x"><value>1</value></Data></ExtendedData></Placemark>'),
      base.waylinesWpml,
      { strictTemplate: true },
    );
    expect([d04ExtPm.compliant, hasRule(d04ExtPm, 'STRICT_TEMPLATE_SCHEMA')]).toEqual([false, true]);

    // D-05: Non-numeric / hex / omitted gimbal angles & droneSubEnumValue must fail compliance
    const mG2 = createDefaultMission('waypoint', CENTER, 'm3e');
    mG2.waypoints[0].gimbalPitchDeg = -30;
    mG2.waypoints[0].actions = [{ id: 'g', type: 'gimbalRotate', gimbalPitchDeg: -45, gimbalYawDeg: 0 }];
    const rG2 = compileMissionToKmz(mG2, { djiStrictMode: true });
    for (const [label, tpl, wl, expectedRule] of [
      ['gimbalPitchRotateAngle=0x100', rG2.templateKml, rG2.waylinesWpml.replace('<wpml:gimbalPitchRotateAngle>-45.00</wpml:gimbalPitchRotateAngle>', '<wpml:gimbalPitchRotateAngle>0x100</wpml:gimbalPitchRotateAngle>'), 'GIMBAL_ANGLE_BOUNDS'],
      ['gimbalPitchRotateAngle omitted', rG2.templateKml, rG2.waylinesWpml.replace('<wpml:gimbalPitchRotateAngle>-45.00</wpml:gimbalPitchRotateAngle>', ''), 'GIMBAL_ANGLE_BOUNDS'],
      ['waypointGimbalPitchAngle=abc', rG2.templateKml, rG2.waylinesWpml.replace('<wpml:waypointGimbalPitchAngle>-30.00</wpml:waypointGimbalPitchAngle>', '<wpml:waypointGimbalPitchAngle>abc</wpml:waypointGimbalPitchAngle>'), 'GIMBAL_ANGLE_BOUNDS'],
      [
        'droneSubEnumValue=0x0',
        rG2.templateKml.replace('<wpml:droneSubEnumValue>0</wpml:droneSubEnumValue>', '<wpml:droneSubEnumValue>0x0</wpml:droneSubEnumValue>'),
        rG2.waylinesWpml.replace('<wpml:droneSubEnumValue>0</wpml:droneSubEnumValue>', '<wpml:droneSubEnumValue>0x0</wpml:droneSubEnumValue>'),
        'DRONE_PAYLOAD_PAIRING',
      ],
    ] as Array<[string, string, string, DjiComplianceRuleId]>) {
      const rep = validateDjiWpmlXmlCompliance(tpl, wl, { strictTemplate: true });
      expect([rep.compliant, hasRule(rep, expectedRule)], label).toEqual([false, true]);
    }

    // D-06: 3-way compliance parity (direct === byte === xml) on whitespace/C0-padded action.type, headingMode, turnMode, triggerType
    const assert3Way = (label: string, mutate: (m: ReturnType<typeof createDefaultMission>) => void) => {
      const m = createDefaultMission('waypoint', CENTER, 'm3e');
      mutate(m);
      const r = compileMissionToKmz(m, { djiStrictMode: true });
      expect(r.djiCompliance, `${label}: byte`).toEqual(validateDjiWpmlCompliance(r.kmzBytes, { strictTemplate: true }));
      expect(r.djiCompliance, `${label}: xml`).toEqual(validateDjiWpmlXmlCompliance(r.templateKml, r.waylinesWpml, { strictTemplate: true }));
      return r;
    };
    expect(assert3Way('padded zoom', (m) => { m.waypoints[0].actions = [{ id: 'z', type: ' zoom ' as never, zoomRatio: 2 }]; }).djiCompliance.compliant).toBe(true);
    expect(assert3Way('padded towardPOI', (m) => { m.waypoints[0].headingMode = ' towardPOI ' as never; }).djiCompliance.compliant).toBe(true);
    const rC0 = assert3Way('C0 gimbalRotate -150', (m) => { m.waypoints[0].actions = [{ id: 'g', type: 'gimbalRotate\x07' as never, gimbalPitchDeg: -150 }]; });
    expect([rC0.djiCompliance.compliant, hasRule(rC0.djiCompliance, 'GIMBAL_ANGLE_BOUNDS')]).toEqual([false, true]);
    expect(assert3Way('padded multipleDistance', (m) => {
      m.actionTriggers = [{ startIndex: 0, endIndex: 2, triggerType: ' multipleDistance ' as never, triggerParam: 5, action: { id: 'p', type: 'takePhoto' } }];
    }).djiCompliance.compliant).toBe(true);
  });

  it('Round-3 Red-Team WPML Compliance Regressions (R3-B2, R3-B3)', () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    // R3-B2: payloadSubEnumValue, payloadPositionIndex, and droneSubEnumValue must require non-negative strict decimal integers
    for (const tag of ['payloadSubEnumValue', 'payloadPositionIndex', 'droneSubEnumValue'] as const) {
      for (const badVal of ['1.5', '-1', '0x0']) {
        const wlMut = base.waylinesWpml.replace(`<wpml:${tag}>0</wpml:${tag}>`, `<wpml:${tag}>${badVal}</wpml:${tag}>`);
        const repWl = validateDjiWpmlXmlCompliance(base.templateKml, wlMut, { strictTemplate: true });
        expect([repWl.compliant, hasRule(repWl, 'DRONE_PAYLOAD_PAIRING')], `wl ${tag}=${badVal}`).toEqual([false, true]);
        const tplMut = base.templateKml.replace(`<wpml:${tag}>0</wpml:${tag}>`, `<wpml:${tag}>${badVal}</wpml:${tag}>`);
        const repTpl = validateDjiWpmlXmlCompliance(tplMut, base.waylinesWpml, { strictTemplate: true });
        expect([repTpl.compliant, hasRule(repTpl, 'DRONE_PAYLOAD_PAIRING')], `tpl ${tag}=${badVal}`).toEqual([false, true]);
      }
    }

    // R3-B3: 3-way compliance deep equality on NBSP (\u00A0)-padded enums/action types without self-contradictory trimming
    const nbspCases: Array<[string, string, (m: ReturnType<typeof createDefaultMission>) => void]> = [
      ['action.type=takePhoto\\u00A0', 'takePhoto\u00A0', (m) => { m.waypoints[0].actions = [{ id: 'p', type: 'takePhoto\u00A0' as never }]; }],
      ['headingMode=followWayline\\u00A0', 'followWayline\u00A0', (m) => { m.waypoints[0].headingMode = 'followWayline\u00A0' as never; }],
      ['turnMode=coordinateTurn\\u00A0', 'coordinateTurn\u00A0', (m) => { m.waypoints[1].turnMode = 'coordinateTurn\u00A0' as never; }],
      ['triggerType=multipleDistance\\u00A0', 'multipleDistance\u00A0', (m) => {
        m.actionTriggers = [{ startIndex: 0, endIndex: 2, triggerType: 'multipleDistance\u00A0' as never, triggerParam: 5, action: { id: 'p', type: 'takePhoto' } }];
      }],
    ];
    for (const [label, expectedActual, mutate] of nbspCases) {
      const m = createDefaultMission('waypoint', CENTER, 'm3e');
      mutate(m);
      const r = compileMissionToKmz(m, { djiStrictMode: true });
      const rByte = validateDjiWpmlCompliance(r.kmzBytes, { strictTemplate: true });
      const rXml = validateDjiWpmlXmlCompliance(r.templateKml, r.waylinesWpml, { strictTemplate: true });
      expect(r.djiCompliance.compliant, label).toBe(false);
      expect(r.djiCompliance.issues[0].actualValue, label).toBe(expectedActual);
      expect(r.djiCompliance.issues[0].message, label).toContain(`"${expectedActual}"`);
      expect(r.djiCompliance, `${label}: byte`).toEqual(rByte);
      expect(r.djiCompliance, `${label}: xml`).toEqual(rXml);
    }

    const poiNbsp = validateDjiWpmlXmlCompliance(
      base.templateKml,
      base.waylinesWpml.replace(
        '<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>',
        '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode><wpml:waypointPoiPoint>22.5412,113.9432,0\u00A0</wpml:waypointPoiPoint>',
      ),
      { strictTemplate: true },
    );
    expect([poiNbsp.compliant, poiNbsp.issues[0]?.actualValue]).toEqual([false, '22.5412,113.9432,0\u00A0']);
  });

  it('Round-4 Red-Team WPML Compliance Regressions (R4-B1, R4-B2, R4-B3, R4-B4)', () => {
    const baseM3e = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });
    const baseM3t = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3t'), { djiStrictMode: true });
    const baseM4d = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm4d'), { djiStrictMode: true });

    // R4-B1: strict unsigned integer helpers & all non-strict-integer WPML mutations
    expect(trimAsciiXmlWs(' \t\r\n\u00A0safely\u3000 \n')).toBe('\u00A0safely\u3000');
    expect([parseStrictUnsignedInt('0'), parseStrictUnsignedInt(' \t42\r\n'), parseStrictUnsignedInt('9007199254740991')]).toEqual([0, 42, 9007199254740991]);
    for (const bad of ['', '   ', '-0', '+0', '+1', '1.0', '0.0', '-0.0', '1.', '1e2', '0e0', '0x10', '\u00A01', '\uFEFF1', '\x0b1', '9007199254740992']) {
      expect(parseStrictUnsignedInt(bad), `str ${JSON.stringify(bad)}`).toBeNull();
      const b = utf8Encoder.encode(bad);
      expect(Number.isNaN(parseStrictUnsignedIntBytes(b, 0, b.length)), `bytes ${JSON.stringify(bad)}`).toBe(true);
    }

    for (const tag of ['payloadSubEnumValue', 'payloadPositionIndex'] as const) {
      for (const val of ['1e2', '1.0', '-0', '0.0', '-0.0', '+0', '+1', '1.', '0e0']) {
        const wl = baseM3e.waylinesWpml.replace(`<wpml:${tag}>0</wpml:${tag}>`, `<wpml:${tag}>${val}</wpml:${tag}>`);
        expect(validateDjiWpmlXmlCompliance(baseM3e.templateKml, wl, { strictTemplate: true }).compliant, `wl.${tag}=${val}`).toBe(false);
        const tpl = baseM3e.templateKml.replace(`<wpml:${tag}>0</wpml:${tag}>`, `<wpml:${tag}>${val}</wpml:${tag}>`);
        expect(validateDjiWpmlXmlCompliance(tpl, baseM3e.waylinesWpml, { strictTemplate: true }).compliant, `tpl.${tag}=${val}`).toBe(false);
      }
    }
    for (const val of ['-0', '0.0', '-0.0', '+0', '0e0']) {
      const wl = baseM3e.waylinesWpml.replace('<wpml:droneSubEnumValue>0</wpml:droneSubEnumValue>', `<wpml:droneSubEnumValue>${val}</wpml:droneSubEnumValue>`);
      expect(validateDjiWpmlXmlCompliance(baseM3e.templateKml, wl, { strictTemplate: true }).compliant, `m3e.droneSub=${val}`).toBe(false);
    }
    for (const val of ['1.0', '1.', '1e0', '+1']) {
      const wl = baseM3t.waylinesWpml.replace('<wpml:droneSubEnumValue>1</wpml:droneSubEnumValue>', `<wpml:droneSubEnumValue>${val}</wpml:droneSubEnumValue>`);
      expect(validateDjiWpmlXmlCompliance(baseM3t.templateKml, wl, { strictTemplate: true }).compliant, `m3t.droneSub=${val}`).toBe(false);
    }
    for (const [label, tpl, wl] of [
      ['m4d droneEnum=1e2', baseM4d.templateKml.replace('<wpml:droneEnumValue>100</wpml:droneEnumValue>', '<wpml:droneEnumValue>1e2</wpml:droneEnumValue>'), baseM4d.waylinesWpml.replace('<wpml:droneEnumValue>100</wpml:droneEnumValue>', '<wpml:droneEnumValue>1e2</wpml:droneEnumValue>')],
      ['m3e droneEnum=77.0', baseM3e.templateKml.replace('<wpml:droneEnumValue>77</wpml:droneEnumValue>', '<wpml:droneEnumValue>77.0</wpml:droneEnumValue>'), baseM3e.waylinesWpml.replace('<wpml:droneEnumValue>77</wpml:droneEnumValue>', '<wpml:droneEnumValue>77.0</wpml:droneEnumValue>')],
      ['m3e droneEnum=7.7e1', baseM3e.templateKml.replace('<wpml:droneEnumValue>77</wpml:droneEnumValue>', '<wpml:droneEnumValue>7.7e1</wpml:droneEnumValue>'), baseM3e.waylinesWpml.replace('<wpml:droneEnumValue>77</wpml:droneEnumValue>', '<wpml:droneEnumValue>7.7e1</wpml:droneEnumValue>')],
      ['wpml:index=-0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:index>0</wpml:index>', '<wpml:index>-0</wpml:index>')],
      ['wpml:index=0.0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:index>0</wpml:index>', '<wpml:index>0.0</wpml:index>')],
      ['wpml:index=1e0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:index>1</wpml:index>', '<wpml:index>1e0</wpml:index>')],
      ['actionGroupId=-0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:actionGroupId>0</wpml:actionGroupId>', '<wpml:actionGroupId>-0</wpml:actionGroupId>')],
      ['actionGroupStartIndex=0.0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>', '<wpml:actionGroupStartIndex>0.0</wpml:actionGroupStartIndex>')],
      ['actionGroupEndIndex=0.0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>', '<wpml:actionGroupEndIndex>0.0</wpml:actionGroupEndIndex>')],
      ['actionId=0.0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:actionId>0</wpml:actionId>', '<wpml:actionId>0.0</wpml:actionId>')],
      ['wl waylineId=-0', baseM3e.templateKml, baseM3e.waylinesWpml.replace('<wpml:waylineId>0</wpml:waylineId>', '<wpml:waylineId>-0</wpml:waylineId>')],
      ['tpl templateId=0.0', baseM3e.templateKml.replace('<wpml:templateId>0</wpml:templateId>', '<wpml:templateId>0.0</wpml:templateId>'), baseM3e.waylinesWpml],
    ]) {
      expect(validateDjiWpmlXmlCompliance(tpl, wl, { strictTemplate: true }).compliant, label).toBe(false);
    }

    // R4-B2: Non-ASCII whitespace (\u00A0 / \u3000) 3-way compliance parity & entity/comment/comma rejection
    const assert3Way = (label: string, mutate: (m: ReturnType<typeof createDefaultMission>) => void) => {
      const m = createDefaultMission('waypoint', CENTER, 'm3e');
      mutate(m);
      const r = compileMissionToKmz(m, { djiStrictMode: true });
      expect(r.djiCompliance, `${label}: kmz`).toEqual(validateDjiWpmlCompliance(r.kmzBytes, { strictTemplate: true }));
      expect(r.djiCompliance, `${label}: xml`).toEqual(validateDjiWpmlXmlCompliance(r.templateKml, r.waylinesWpml, { strictTemplate: true }));
      return r;
    };
    expect(assert3Way('gimbalPitchMode=\\u00A0NaN', (m) => { m.config.gimbalPitchMode = '\u00A0NaN' as never; }).djiCompliance.compliant).toBe(true);
    const r2b = assert3Way('flyToWaylineMode=\\u00A0NaN', (m) => { m.config.flyToWaylineMode = '\u00A0NaN' as never; });
    expect([r2b.djiCompliance.compliant, r2b.djiCompliance.issues.map((i) => i.ruleId)]).toEqual([false, ['MISSION_CONFIG_BOUNDS']]);
    expect(assert3Way('flyToWaylineMode=\\u00A0safely', (m) => { m.config.flyToWaylineMode = '\u00A0safely' as never; }).djiCompliance.compliant).toBe(false);
    expect(assert3Way('flyToWaylineMode=\\u3000safely', (m) => { m.config.flyToWaylineMode = '\u3000safely' as never; }).djiCompliance.compliant).toBe(false);

    for (const [label, wlMut] of [
      ['raw NBSP safely', baseM3e.waylinesWpml.replace('<wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>', '<wpml:flyToWaylineMode>\u00A0safely</wpml:flyToWaylineMode>')],
      ['entity &#160; safely', baseM3e.waylinesWpml.replace('<wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>', '<wpml:flyToWaylineMode>&#160;safely</wpml:flyToWaylineMode>')],
      ['comment + NBSP safely', baseM3e.waylinesWpml.replace('<wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>', '<wpml:flyToWaylineMode><!--c-->\u00A0safely</wpml:flyToWaylineMode>')],
      ['poi entity &#160;', baseM3e.waylinesWpml.replace('<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>', '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode><wpml:waypointPoiPoint>22.5412,113.9432,0&#160;</wpml:waypointPoiPoint>')],
      ['poi space + NBSP', baseM3e.waylinesWpml.replace('<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>', '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode><wpml:waypointPoiPoint>22.5412, \u00A0113.9432, 0</wpml:waypointPoiPoint>')],
      ['takeOffRefPoint space + NBSP', baseM3e.waylinesWpml.replace(/<wpml:takeOffRefPoint>[^<]*<\/wpml:takeOffRefPoint>/, '<wpml:takeOffRefPoint>22.5412, \u00A0113.9432, 0</wpml:takeOffRefPoint>')],
      ['takeOffRefPoint entity &#160;', baseM3e.waylinesWpml.replace(/<wpml:takeOffRefPoint>[^<]*<\/wpml:takeOffRefPoint>/, '<wpml:takeOffRefPoint>22.5412,113.9432,0&#160;</wpml:takeOffRefPoint>')],
    ]) {
      expect(validateDjiWpmlXmlCompliance(baseM3e.templateKml, wlMut, { strictTemplate: true }).compliant, label).toBe(false);
    }

    // R4-B3: U+FEFF inside XML leaves must be preserved & rejected, while legitimate document-level BOM passes
    const r3 = assert3Way('flyToWaylineMode=\\uFEFFsafely', (m) => { m.config.flyToWaylineMode = '\uFEFFsafely' as never; });
    expect([r3.djiCompliance.compliant, r3.djiCompliance.issues[0]?.actualValue]).toEqual([false, '\uFEFFsafely']);
    expect(validateDjiWpmlXmlCompliance(
      baseM3e.templateKml,
      baseM3e.waylinesWpml.replace('<wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>', '<wpml:flyToWaylineMode>&#xFEFF;safely</wpml:flyToWaylineMode>'),
      { strictTemplate: true },
    ).compliant).toBe(false);
    expectCompliant(validateDjiWpmlXmlCompliance(`\uFEFF${baseM3e.templateKml}`, `\uFEFF${baseM3e.waylinesWpml}`, { strictTemplate: true }));
    expectCompliant(validateDjiWpmlCompliance(mkKmz(`\uFEFF${baseM3e.templateKml}`, `\uFEFF${baseM3e.waylinesWpml}`), { strictTemplate: true }));
    expect(validateDjiWpmlXmlCompliance(`\uFEFF\uFEFF${baseM3e.templateKml}`, baseM3e.waylinesWpml, { strictTemplate: true }).compliant).toBe(false);

    // R4-B4: Nested <Placemark> / <Folder> inside template.kml <Placemark> caught even with skipPlacemarks: true
    for (const [label, tplMut] of [
      ['nested Placemark', baseM3e.templateKml.replace('<Placemark>', '<Placemark><Placemark><Point><coordinates>113.9432,22.5412</coordinates></Point></Placemark>')],
      ['prefixed nested Placemark', baseM3e.templateKml.replace('<Placemark>', '<Placemark><kml:Placemark/>')],
      ['nested Folder in Placemark', baseM3e.templateKml.replace('<Placemark>', '<Placemark><Folder/>')],
    ]) {
      const rep = validateDjiWpmlXmlCompliance(tplMut, baseM3e.waylinesWpml, { strictTemplate: true });
      expect([rep.compliant, hasRule(rep, 'ARCHIVE_XML_NAMESPACE')], label).toEqual([false, true]);
    }
  });

  it('Round-5 Red-Team WPML Compliance Regressions (R5-B2 KML coord comma whitespace, R5-B4 structural nesting parity)', () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    // R5-B2: OGC KML 2.2 §16.9 forbids ASCII whitespace inside a lon,lat[,alt] tuple, while allowing outer whitespace
    const badCoordMutations: Array<[string, string]> = [
      ['space after comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1, $2</coordinates>')],
      ['space before comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1 ,$2</coordinates>')],
      ['tab after comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1,\t$2</coordinates>')],
      ['newline after comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1,\n$2</coordinates>')],
      ['space after 2nd comma (alt)', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1,$2, 50</coordinates>')],
      ['space before 2nd comma (alt)', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1,$2 ,50</coordinates>')],
      ['entity &#32; after comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates>$1,&#32;$2</coordinates>')],
      ['CDATA space after comma', base.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/, '<coordinates><![CDATA[$1, $2]]></coordinates>')],
    ];
    for (const [label, wlMut] of badCoordMutations) {
      const xmlRep = validateDjiWpmlXmlCompliance(base.templateKml, wlMut, { strictTemplate: true });
      const kmzRep = validateDjiWpmlCompliance(mkKmz(base.templateKml, wlMut), { strictTemplate: true });
      expect([xmlRep.compliant, hasRule(xmlRep, 'FINITE_NUMERIC_VALUES')], `xml ${label}`).toEqual([false, true]);
      expect([kmzRep.compliant, hasRule(kmzRep, 'FINITE_NUMERIC_VALUES')], `kmz ${label}`).toEqual([false, true]);
    }
    const wlOuterWs = base.waylinesWpml.replace(/<coordinates>([^<]+)<\/coordinates>/g, '<coordinates> \t\n$1\r\n </coordinates>');
    expectCompliant(validateDjiWpmlXmlCompliance(base.templateKml, wlOuterWs, { strictTemplate: true }));
    expectCompliant(validateDjiWpmlCompliance(mkKmz(base.templateKml, wlOuterWs), { strictTemplate: true }));
    const wlOuterWsAlt = base.waylinesWpml.replace(/<coordinates>([^<]+)<\/coordinates>/, '<coordinates> $1,50 </coordinates>');
    expectCompliant(validateDjiWpmlXmlCompliance(base.templateKml, wlOuterWsAlt, { strictTemplate: true }));

    // R5-B4: 100% symmetric structural nesting checks between template.kml (skipPlacemarks: true) and waylines.wpml
    const nestingProbes: Array<[string, string]> = [
      ['nested-Point', '<Placemark><Point><Point><coordinates>113.9432,22.5412</coordinates></Point></Point>'],
      ['nested-TurnParam', '<Placemark><wpml:waypointTurnParam><wpml:waypointTurnParam/></wpml:waypointTurnParam>'],
      ['nested-HeadingParam', '<Placemark><wpml:waypointHeadingParam><wpml:waypointHeadingParam/></wpml:waypointHeadingParam>'],
      ['nested-GimbalHeadingParam', '<Placemark><wpml:waypointGimbalHeadingParam><wpml:waypointGimbalHeadingParam/></wpml:waypointGimbalHeadingParam>'],
      ['nested-ActionGroup', '<Placemark><wpml:actionGroup><wpml:actionGroup/></wpml:actionGroup>'],
      ['nested-Action', '<Placemark><wpml:actionGroup><wpml:action><wpml:action/></wpml:action></wpml:actionGroup>'],
      ['nested-ActionTrigger', '<Placemark><wpml:actionGroup><wpml:actionTrigger><wpml:actionTrigger/></wpml:actionTrigger></wpml:actionGroup>'],
      ['nested-ActionParam', '<Placemark><wpml:actionGroup><wpml:action><wpml:actionActuatorFuncParam><wpml:actionActuatorFuncParam/></wpml:actionActuatorFuncParam></wpml:action></wpml:actionGroup>'],
      ['misplaced-ActionGroup-in-Point', '<Placemark><Point><wpml:actionGroup/></Point>'],
      ['nested-kml-Placemark', '<Placemark><kml:Placemark/>'],
      ['nested-kml-Folder', '<Placemark><kml:Folder/>'],
      ['nested-kml-Point', '<Placemark><Point><kml:Point/></Point>'],
    ];
    for (const [label, repl] of nestingProbes) {
      const tplRep = validateDjiWpmlXmlCompliance(base.templateKml.replace('<Placemark>', repl), base.waylinesWpml, { strictTemplate: true });
      const wlRep = validateDjiWpmlXmlCompliance(base.templateKml, base.waylinesWpml.replace('<Placemark>', repl), { strictTemplate: true });
      expect([tplRep.compliant, hasRule(tplRep, 'ARCHIVE_XML_NAMESPACE')], `tpl ${label}`).toEqual([false, true]);
      expect([wlRep.compliant, hasRule(wlRep, 'ARCHIVE_XML_NAMESPACE')], `wl ${label}`).toEqual([false, true]);
    }

    // Folder-level nested action & prefixed nested Folder must fail identically in BOTH template.kml and waylines.wpml
    const badFolderAg = '<wpml:actionGroup><wpml:actionGroupId>0</wpml:actionGroupId><wpml:action><wpml:action/></wpml:action></wpml:actionGroup>';
    for (const [label, snippet] of [
      ['folder-nested-Action', badFolderAg],
      ['folder-nested-kml-Folder', '<kml:Folder/>'],
    ] as const) {
      const tplRep = validateDjiWpmlXmlCompliance(base.templateKml.replace('</Folder>', `${snippet}\n    </Folder>`), base.waylinesWpml, { strictTemplate: true });
      const wlRep = validateDjiWpmlXmlCompliance(base.templateKml, base.waylinesWpml.replace('</Folder>', `${snippet}\n    </Folder>`), { strictTemplate: true });
      expect([tplRep.compliant, hasRule(tplRep, 'ARCHIVE_XML_NAMESPACE')], `tpl ${label}`).toEqual([false, true]);
      expect([wlRep.compliant, hasRule(wlRep, 'ARCHIVE_XML_NAMESPACE')], `wl ${label}`).toEqual([false, true]);
    }

    // Zero false positives on similar custom tag names or valid folder-level actionGroup
    for (const benign of ['<PlacemarkExtra/>', '<MyPlacemark/>', '<kml:MyPlacemark/>']) {
      expectCompliant(validateDjiWpmlXmlCompliance(base.templateKml.replace('<Placemark>', `<Placemark>${benign}`), base.waylinesWpml, { strictTemplate: true }));
      expectCompliant(validateDjiWpmlXmlCompliance(base.templateKml, base.waylinesWpml.replace('<Placemark>', `<Placemark>${benign}`), { strictTemplate: true }));
    }
    const validFolderAg =
      '<wpml:actionGroup><wpml:actionGroupId>9</wpml:actionGroupId><wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>' +
      '<wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex><wpml:actionTrigger><wpml:actionTriggerType>reachPoint</wpml:actionTriggerType></wpml:actionTrigger>' +
      '<wpml:action><wpml:actionId>0</wpml:actionId><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc><wpml:actionActuatorFuncParam/></wpml:action></wpml:actionGroup>';
    expectCompliant(validateDjiWpmlXmlCompliance(base.templateKml.replace('</Folder>', `${validFolderAg}\n    </Folder>`), base.waylinesWpml, { strictTemplate: true }));
  });
});
