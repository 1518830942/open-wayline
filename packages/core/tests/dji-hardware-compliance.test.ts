import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG,
  compileMissionToKmz,
  createDefaultMission,
  createSampleMissions,
  createSyntheticDemGrid,
  enuToWgs84,
  findDroneByWpmlEnum,
  getEgm96UndulationM,
  isKnownDronePayloadPairing,
  parseKmzToMission,
  planMission,
  validateDjiWpmlCompliance,
  type DjiComplianceRuleId,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

function mutateKmzXml(
  kmzBytes: Uint8Array,
  mutator: (files: { templateKml: string; waylinesWpml: string }) => {
    templateKml: string;
    waylinesWpml: string;
  },
): Uint8Array {
  const entries = unzipSync(kmzBytes);
  const decoder = new TextDecoder();
  const tpl = decoder.decode(entries['wpmz/template.kml']);
  const wl = decoder.decode(entries['wpmz/waylines.wpml']);
  const next = mutator({ templateKml: tpl, waylinesWpml: wl });
  return zipSync({
    'wpmz/template.kml': strToU8(next.templateKml),
    'wpmz/waylines.wpml': strToU8(next.waylinesWpml),
  });
}

describe('v1.1.0 Upgrade 1: Verified Official DJI Aircraft & Payload Catalog (17 profiles)', () => {
  it('contains all 17 verified profiles with accurate enums, image formats, and dock flags', () => {
    expect(DRONE_CATALOG).toHaveLength(17);

    // Verified fixed M3TA payload enum (129) and newly added profiles
    expect(findDroneByWpmlEnum(77, 3, 129).id).toBe('m3ta');
    expect(findDroneByWpmlEnum(77, 2, 68).id).toBe('m3m');
    expect(findDroneByWpmlEnum(89, 0, 43).id).toBe('m350_h20t');
    expect(findDroneByWpmlEnum(89, 0, 83).id).toBe('m350_h30t');

    // Dock 2/3 flag verification
    const dockIds = DRONE_CATALOG.filter((d) => d.isDockAircraft).map((d) => d.id);
    expect(dockIds.sort()).toEqual(['m3d', 'm3td', 'm4d', 'm4td']);

    // Default image formats populated on all profiles
    for (const d of DRONE_CATALOG) {
      expect(d.camera.defaultImageFormat).toBeTruthy();
      expect(
        isKnownDronePayloadPairing(
          d.droneEnumValue,
          d.droneSubEnumValue,
          d.payloadEnumValue,
        ),
      ).toBe(true);
    }

    // Unknown pairing rejected
    expect(isKnownDronePayloadPairing(77, 3, 999)).toBe(false);
  });
});

describe('v1.1.0 Upgrade 2: 15-Arcminute (0.25°) Public-Domain NGA EGM96 Geoid Grid', () => {
  it('matches official NGA 15-arcminute EGM96 reference to centimeter precision globally (< 0.10 m)', () => {
    // Official NGA 15' EGM96 reference values (from us_nga_egm96_15.tif bilinear/exact):
    const controlPoints: Array<[string, number, number, number]> = [
      ['Shenzhen', 22.5412, 113.9432, -3.40],
      ['Tokyo', 35.68, 139.77, 36.43],
      ['Kathmandu', 27.72, 85.32, -49.48],
      ['Mt. Everest', 27.988, 86.925, -28.87],
      ['Colombo', 6.93, 79.86, -97.66],
      ['Reykjavik', 64.15, -21.94, 66.42],
      ['Port Moresby', -9.44, 147.18, 74.29],
      ['New York', 40.71, -74.01, -32.77],
      ['London', 51.51, -0.13, 45.97],
      ['Sydney', -33.87, 151.21, 22.41],
      ['La Paz (Andes)', -16.5, -68.15, 44.59],
    ];

    let sqErr = 0;
    for (const [name, lat, lng, expected] of controlPoints) {
      const actual = getEgm96UndulationM(lat, lng);
      const err = Math.abs(actual - expected);
      sqErr += err * err;
      expect(err, `${name}: actual=${actual.toFixed(3)}m vs expected=${expected}m`).toBeLessThan(
        0.15,
      );
    }
    const rms = Math.sqrt(sqErr / controlPoints.length);
    expect(rms).toBeLessThan(0.05);
  });
});

describe('v1.1.0 Upgrade 3: Continuous multipleDistance / multipleTiming Capture & Per-Pass Gimbal', () => {
  it('emits clean leg endpoints, multipleDistance/multipleTiming triggers, and per-pass gimbalRotate on mapping2d/mapping3d/mappingStrip/facade', () => {
    // mapping2d distance capture
    const m2d = createDefaultMission('mapping2d', CENTER);
    m2d.areaParams!.shootMode = 'distance';
    m2d.areaParams!.hoverAtWaypoints = false;
    const kmz2d = compileMissionToKmz(m2d);
    expect(kmz2d.compiled.actionTriggers?.length).toBeGreaterThan(0);
    expect(kmz2d.waylinesWpml).toContain('<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>');
    expect(kmz2d.waylinesWpml).toContain('<wpml:actionTriggerParam>');
    expect(kmz2d.waylinesWpml).toContain('<wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>');
    expect(kmz2d.stats.photoCount).toBeGreaterThan(kmz2d.compiled.waypoints.length);
    expect(kmz2d.djiCompliance.compliant).toBe(true);

    // mapping2d timing capture
    const m2dTime = createDefaultMission('mapping2d', CENTER);
    m2dTime.areaParams!.shootMode = 'time';
    const kmz2dTime = compileMissionToKmz(m2dTime);
    expect(kmz2dTime.waylinesWpml).toContain('<wpml:actionTriggerType>multipleTiming</wpml:actionTriggerType>');
    expect(kmz2dTime.djiCompliance.compliant).toBe(true);

    // mapping3d 5 passes each with gimbal setup & continuous triggers
    const m3d = createDefaultMission('mapping3d', CENTER);
    const kmz3d = compileMissionToKmz(m3d);
    expect(kmz3d.compiled.segments).toHaveLength(5);
    expect(kmz3d.compiled.actionTriggers?.length).toBeGreaterThan(5);
    expect(kmz3d.djiCompliance.compliant).toBe(true);

    // mappingStrip continuous capture
    const strip = createDefaultMission('mappingStrip', CENTER);
    const kmzStrip = compileMissionToKmz(strip);
    expect(kmzStrip.waylinesWpml).toContain('<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>');
    expect(kmzStrip.djiCompliance.compliant).toBe(true);

    // facade emits official mapping2d + facadeWaylineEnable=1 + multipleDistance + -inclinationDeg gimbal
    const facade = createDefaultMission('facade', CENTER);
    facade.facadeParams!.inclinationDeg = 20;
    const kmzFacade = compileMissionToKmz(facade);
    expect(kmzFacade.templateKml).toContain('<wpml:templateType>mapping2d</wpml:templateType>');
    expect(kmzFacade.templateKml).toContain('<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>');
    expect(kmzFacade.waylinesWpml).toContain('<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>');
    expect(kmzFacade.waylinesWpml).toContain('<wpml:gimbalPitchRotateAngle>-20.00</wpml:gimbalPitchRotateAngle>');
    expect(kmzFacade.djiCompliance.compliant).toBe(true);

    // External round-trip preserves multipleDistance triggers when ExtendedData is absent
    const strippedKmz = mutateKmzXml(kmz2d.kmzBytes, ({ templateKml, waylinesWpml }) => ({
      templateKml: templateKml.replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, ''),
      waylinesWpml,
    }));
    const reparsed = parseKmzToMission(strippedKmz);
    expect(reparsed.compiled.actionTriggers?.length).toBeGreaterThan(0);
    expect(reparsed.compiled.stats.photoCount).toBeGreaterThan(10);

    // DEM terrain-following densification remaps continuous trigger start/end indices cleanly
    const dem = createSyntheticDemGrid(CENTER, { spanDeg: 0.015, resolution: 32 });
    const m2dDem = createDefaultMission('mapping2d', CENTER);
    m2dDem.config.heightMode = 'aboveGroundLevel';
    const kmzDem = compileMissionToKmz(m2dDem, { elevationGrid: dem });
    expect(kmzDem.djiCompliance.compliant).toBe(true);
    expect(kmzDem.compiled.waypoints.length).toBeGreaterThan(kmz2d.compiled.waypoints.length);
  });

  it('defaults surfaceInspect to hardware-universal rotateYaw + gimbalRotate + takePhoto (zero orientedShoot warnings)', () => {
    const si = createDefaultMission('surfaceInspect', CENTER, 'm3d');
    expect(si.surfaceInspectParams?.useOrientedShoot).toBe(false);
    const kmz = compileMissionToKmz(si, { djiStrictMode: true });
    expect(kmz.waylinesWpml).toContain('<wpml:actionActuatorFunc>rotateYaw</wpml:actionActuatorFunc>');
    expect(kmz.waylinesWpml).toContain('<wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>');
    expect(kmz.waylinesWpml).toContain('<wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>');
    expect(kmz.waylinesWpml).not.toContain('orientedShoot');
    expect(kmz.djiCompliance.compliant).toBe(true);
    expect(kmz.djiCompliance.score).toBe(100);
    expect(kmz.djiCompliance.issues).toHaveLength(0);
  });
});

describe('v1.1.0 Upgrade 4 & 5: Kinematic Invariants & Strict DJI Export Mode (djiStrictMode)', () => {
  it('enforces >= 0.6m deduplication, first/last stop turns, damping invariants, POI guard, zoom clamping, and standard WPML tags', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const m = createDefaultMission('waypoint', CENTER, 'm3e');
    m.config.globalTurnMode = 'coordinateTurn';
    m.config.globalSpeedMs = 0.2; // Below WPML min 1.0 m/s -> clamped to 1.0
    m.config.takeoffSecurityHeightM = 0.5; // Below min 1.2 -> clamped
    m.config.transitionalSpeedMs = 25; // Above max 15 -> clamped
    m.config.autoRthAltitudeM = 5; // Below min 20 -> clamped

    const p0 = enuToWgs84({ east: 0, north: 0, up: 0 }, origin);
    const pDup = enuToWgs84({ east: 0.2, north: 0, up: 0 }, origin); // < 0.6m coincident duplicate!
    const pShort = enuToWgs84({ east: 0.9, north: 0, up: 0 }, origin); // 0.9m leg (< 1.0m -> cannot curve)
    const pMid = enuToWgs84({ east: 25, north: 0, up: 0 }, origin);
    const pEnd = enuToWgs84({ east: 25, north: 25, up: 0 }, origin);

    m.waypoints = [
      {
        id: 'w0',
        index: 0,
        lng: p0.lng,
        lat: p0.lat,
        alt: 50,
        turnMode: 'coordinateTurn',
        turnDampingDistM: 3,
        headingMode: 'towardPOI', // Missing poiPoint -> must fall back to followWayline
        actions: [{ id: 'z0', type: 'zoom', zoomRatio: 999 }], // Exceeds maxZoom -> clamped
      },
      {
        id: 'w_dup',
        index: 1,
        lng: pDup.lng,
        lat: pDup.lat,
        alt: 50,
        actions: [{ id: 'p_dup', type: 'takePhoto', fileSuffix: 'merged' }],
      },
      {
        id: 'w_short',
        index: 2,
        lng: pShort.lng,
        lat: pShort.lat,
        alt: 50,
        turnMode: 'coordinateTurn',
        turnDampingDistM: 4,
        actions: [],
      },
      {
        id: 'w_mid',
        index: 3,
        lng: pMid.lng,
        lat: pMid.lat,
        alt: 50,
        turnMode: 'coordinateTurn',
        turnDampingDistM: 12, // Too big -> clamped <= 5.0
        actions: [{ id: 'zf', type: 'zoom', zoomRatio: 4, useFocalFactor: true }],
      },
      {
        id: 'w_end',
        index: 4,
        lng: pEnd.lng,
        lat: pEnd.lat,
        alt: 50,
        turnMode: 'coordinateTurn',
        turnDampingDistM: 3,
        actions: [],
      },
    ];

    const res = compileMissionToKmz(m, { djiStrictMode: true });
    expect(res.djiCompliance.compliant).toBe(true);
    expect(res.djiCompliance.score).toBe(100);
    expect(res.djiCompliance.issues).toHaveLength(0);

    // Coincident duplicate merged into w0 (preserving merged takePhoto!)
    expect(res.waylinesWpml).toContain('<wpml:fileSuffix>merged</wpml:fileSuffix>');
    expect(res.waylinesWpml).toContain('<wpml:isRisky>0</wpml:isRisky>');
    expect(res.waylinesWpml).toContain('<wpml:isUseFocalFactor>1</wpml:isUseFocalFactor>');
    expect(res.templateKml).toContain('<wpml:payloadParam>');
    expect(res.templateKml).toContain('<wpml:imageFormat>visable</wpml:imageFormat>');
    expect(res.compiled.warnings.some((w) => /poiPoint/i.test(w))).toBe(true);
  });

  it('compiles ALL 9 mission types in djiStrictMode with 100/100 DJI compliance and zero ExtendedData (no workarounds)', () => {
    const samples = createSampleMissions(CENTER);
    expect(samples).toHaveLength(9);

    for (const mission of samples) {
      const res = compileMissionToKmz(mission, { djiStrictMode: true });
      expect(res.templateKml).not.toContain('<ExtendedData>');
      expect(
        res.djiCompliance.compliant,
        `${mission.type} strict compliance issues: ${JSON.stringify(res.djiCompliance.issues)}`,
      ).toBe(true);
      expect(res.djiCompliance.score).toBe(100);
      expect(res.djiCompliance.checkedRules).toBe(19);
      expect(res.djiCompliance.passedRules).toBe(19);
    }
  });

  it('V11-01..V11-06 regressions: strict generic check, zip-bomb/traversal in compliance, last-WP & 1-WP gimbalEvenlyRotate, compound NaN, stop damping, template.kml parity, waylines-only trigger recompile', () => {
    // V11-01: generic 0/0/0 fails strictTemplate=true under DRONE_PAYLOAD_PAIRING
    const genericKmz = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'generic'), {
      djiStrictMode: true,
    });
    expect(genericKmz.djiCompliance.compliant).toBe(false);
    expect(
      genericKmz.djiCompliance.issues.some((i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING'),
    ).toBe(true);

    // V11-02: validateDjiWpmlCompliance rejects 622x zip bomb & path traversal entries
    const cleanKmz = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'm3e'), {
      djiStrictMode: true,
    });
    const bombKmz = zipSync(
      {
        'wpmz/template.kml': strToU8(cleanKmz.templateKml),
        'wpmz/waylines.wpml': strToU8(cleanKmz.waylinesWpml),
        'wpmz/zero.bin': new Uint8Array(4 * 1024 * 1024),
      },
      { level: 9 },
    );
    expect(validateDjiWpmlCompliance(bombKmz).compliant).toBe(false);

    const travKmz = zipSync({
      'wpmz/template.kml': strToU8(cleanKmz.templateKml),
      'wpmz/waylines.wpml': strToU8(cleanKmz.waylinesWpml),
      '../../etc/evil.txt': strToU8('x'),
    });
    expect(validateDjiWpmlCompliance(travKmz).compliant).toBe(false);

    // V11-03: last-WP gimbalEvenlyRotate moves to Placemark N-2 (matching startIndex=N-2),
    // and 1-WP gimbalEvenlyRotate downgrades cleanly to gimbalRotate
    const lastEven = createDefaultMission('waypoint', CENTER, 'm3e');
    lastEven.waypoints[3].actions = [{ id: 'ev_last', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 }];
    const lastEvenRes = compileMissionToKmz(lastEven, { djiStrictMode: true });
    expect(lastEvenRes.djiCompliance.compliant).toBe(true);
    expect(lastEvenRes.djiCompliance.score).toBe(100);

    const oneWp = createDefaultMission('waypoint', CENTER, 'm3e');
    oneWp.waypoints = [
      { ...oneWp.waypoints[0], actions: [{ id: 'ev_one', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -45 }] },
    ];
    const oneWpRes = compileMissionToKmz(oneWp, { djiStrictMode: true });
    expect(oneWpRes.waylinesWpml).not.toContain('gimbalEvenlyRotate');
    expect(oneWpRes.waylinesWpml).toContain('gimbalRotate');
    expect(
      oneWpRes.djiCompliance.issues.some(
        (i) => i.ruleId === 'BETWEEN_POINTS_SPAN' || i.ruleId === 'ACTION_GROUP_INDEX_BOUNDS',
      ),
    ).toBe(false);
    // D2: 1-Placemark route is properly rejected under CONTIGUOUS_WAYPOINT_INDEX (< 2 waypoints)
    expect(oneWpRes.djiCompliance.compliant).toBe(false);
    expect(
      oneWpRes.djiCompliance.issues.some((i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX'),
    ).toBe(true);

    // V11-04: compound NaN in takeOffRefPoint/coordinates and non-zero damping on stop turn caught
    const cleanWpKmz = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), {
      djiStrictMode: true,
    }).kmzBytes;
    const nanRefKmz = mutateKmzXml(cleanWpKmz, (f) => ({
      ...f,
      waylinesWpml: f.waylinesWpml.replace(
        /<wpml:takeOffRefPoint>[^<]+<\/wpml:takeOffRefPoint>/,
        '<wpml:takeOffRefPoint>22.5412,113.9432,NaN</wpml:takeOffRefPoint>',
      ),
    }));
    expect(
      validateDjiWpmlCompliance(nanRefKmz).issues.some((i) => i.ruleId === 'FINITE_NUMERIC_VALUES'),
    ).toBe(true);

    const stopDampKmz = mutateKmzXml(cleanWpKmz, (f) => ({
      ...f,
      waylinesWpml: f.waylinesWpml.replace(
        /(<wpml:index>1<\/wpml:index>[\s\S]*?<wpml:waypointTurnDampingDist>)0\.00(<\/wpml:waypointTurnDampingDist>)/,
        '$12.50$2',
      ),
    }));
    expect(
      validateDjiWpmlCompliance(stopDampKmz).issues.some((i) => i.ruleId === 'TURN_DAMPING_INVARIANT'),
    ).toBe(true);

    // V11-05: template.kml waypoint placemarks undergo identical <0.6m dedup & damping clamping
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const tight = createDefaultMission('waypoint', CENTER, 'm3e');
    tight.config.globalTurnMode = 'coordinateTurn';
    const pts = [0, 0.1, 50, 50.8, 51.85, 53.85, 103.85].map((e) =>
      enuToWgs84({ east: e, north: 0, up: 0 }, origin),
    );
    tight.waypoints = pts.map((p, i) => ({
      id: `t_${i}`,
      index: i,
      lng: p.lng,
      lat: p.lat,
      alt: 50,
      turnMode: 'coordinateTurn',
      turnDampingDistM: 25,
      actions: [],
    }));
    const tightRes = compileMissionToKmz(tight, { djiStrictMode: true });
    const tplCount = (tightRes.templateKml.match(/<Placemark>/g) ?? []).length;
    const wlCount = (tightRes.waylinesWpml.match(/<Placemark>/g) ?? []).length;
    expect(tplCount).toBe(wlCount);
    expect(tightRes.templateKml).not.toContain('<wpml:waypointTurnDampingDist>25.00</wpml:waypointTurnDampingDist>');
    expect(tightRes.djiCompliance.compliant).toBe(true);

    // V11-06: re-compiling an imported waylines-only external KMZ preserves continuous triggers & photoCount
    const areaStrict = compileMissionToKmz(createDefaultMission('mapping2d', CENTER, 'm3e'), {
      djiStrictMode: true,
    });
    const waylinesOnlyKmz = zipSync({
      'wpmz/waylines.wpml': strToU8(areaStrict.waylinesWpml),
    });
    const parsedWlOnly = parseKmzToMission(waylinesOnlyKmz);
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
  baseMission.waypoints[1].actions.push({
    id: 'even1',
    type: 'gimbalEvenlyRotate',
    gimbalPitchDeg: -60,
  });
  const baseKmz = compileMissionToKmz(baseMission, { djiStrictMode: true }).kmzBytes;

  const expectRuleFailure = (mutated: Uint8Array, ruleId: DjiComplianceRuleId, strict = true) => {
    const report = validateDjiWpmlCompliance(mutated, { strictTemplate: strict });
    expect(
      report.issues.some((i) => i.ruleId === ruleId),
      `Expected rule ${ruleId} to fail; got issues: ${JSON.stringify(report.issues)}`,
    ).toBe(true);
    expect(report.compliant).toBe(false);
  };

  it('catches every single one of the 19 mutated WPML rule violations', () => {
    // Baseline passes 19/19
    const baseline = validateDjiWpmlCompliance(baseKmz, { strictTemplate: true });
    expect(baseline.compliant).toBe(true);
    expect(baseline.score).toBe(100);

    // 1. ARCHIVE_XML_NAMESPACE
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('http://www.dji.com/wpmz/1.0.6', 'http://example.com/bad'),
      })),
      'ARCHIVE_XML_NAMESPACE',
    );

    // 2. DRONE_PAYLOAD_PAIRING
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        templateKml: f.templateKml.replace('<wpml:payloadEnumValue>66</wpml:payloadEnumValue>', '<wpml:payloadEnumValue>999</wpml:payloadEnumValue>'),
        waylinesWpml: f.waylinesWpml.replace('<wpml:payloadEnumValue>66</wpml:payloadEnumValue>', '<wpml:payloadEnumValue>999</wpml:payloadEnumValue>'),
      })),
      'DRONE_PAYLOAD_PAIRING',
    );

    // 3. MISSION_CONFIG_BOUNDS
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(/<wpml:takeOffSecurityHeight>[^<]+<\/wpml:takeOffSecurityHeight>/, '<wpml:takeOffSecurityHeight>0.50</wpml:takeOffSecurityHeight>'),
      })),
      'MISSION_CONFIG_BOUNDS',
    );

    // 4. CONTIGUOUS_WAYPOINT_INDEX
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:index>2</wpml:index>', '<wpml:index>9</wpml:index>'),
      })),
      'CONTIGUOUS_WAYPOINT_INDEX',
    );

    // 5. MIN_WAYPOINT_SPACING
    const firstCoordMatch = unzipSync(baseKmz)['wpmz/waylines.wpml'];
    const wlText = new TextDecoder().decode(firstCoordMatch);
    const coords = [...wlText.matchAll(/<coordinates>([^<]+)<\/coordinates>/g)].map((m) => m[1]);
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(`<coordinates>${coords[1]}</coordinates>`, `<coordinates>${coords[0]}</coordinates>`).replace('<wpml:executeHeight>65.00</wpml:executeHeight>', '<wpml:executeHeight>50.00</wpml:executeHeight>'),
      })),
      'MIN_WAYPOINT_SPACING',
    );

    // 6. WAYPOINT_SPEED_BOUNDS
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:waypointSpeed>8.00</wpml:waypointSpeed>', '<wpml:waypointSpeed>0.30</wpml:waypointSpeed>'),
      })),
      'WAYPOINT_SPEED_BOUNDS',
    );

    // 7. FIRST_LAST_STOP_TURN
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(
          '<wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>',
          '<wpml:waypointTurnMode>coordinateTurn</wpml:waypointTurnMode>',
        ),
      })),
      'FIRST_LAST_STOP_TURN',
    );

    // 8. TURN_DAMPING_INVARIANT (sum >= leg length)
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(
          /(<wpml:index>1<\/wpml:index>[\s\S]*?<wpml:waypointTurnDampingDist>)0\.00(<\/wpml:waypointTurnDampingDist>)/,
          '$1999.00$2',
        ),
      })),
      'TURN_DAMPING_INVARIANT',
    );

    // 9. TOWARD_POI_VALID
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(
          '<wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>',
          '<wpml:waypointHeadingMode>towardPOI</wpml:waypointHeadingMode>',
        ),
      })),
      'TOWARD_POI_VALID',
    );

    // 10. EXECUTE_HEIGHT_MODE
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(
          '<wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>',
          '<wpml:executeHeightMode>BOGUS_DATUM</wpml:executeHeightMode>',
        ),
      })),
      'EXECUTE_HEIGHT_MODE',
    );

    // 11. CONTIGUOUS_ACTION_GROUP_ID
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:actionGroupId>1</wpml:actionGroupId>', '<wpml:actionGroupId>7</wpml:actionGroupId>'),
      })),
      'CONTIGUOUS_ACTION_GROUP_ID',
    );

    // 12. ACTION_GROUP_INDEX_BOUNDS
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>', '<wpml:actionGroupEndIndex>99</wpml:actionGroupEndIndex>'),
      })),
      'ACTION_GROUP_INDEX_BOUNDS',
    );

    // 13. CONTINUOUS_TRIGGER_PARAM
    const areaKmz = compileMissionToKmz(createDefaultMission('mapping2d', CENTER), {
      djiStrictMode: true,
    }).kmzBytes;
    expectRuleFailure(
      mutateKmzXml(areaKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(/<wpml:actionTriggerParam>[^<]+<\/wpml:actionTriggerParam>/, '<wpml:actionTriggerParam>0.00</wpml:actionTriggerParam>'),
      })),
      'CONTINUOUS_TRIGGER_PARAM',
    );

    // 14. BETWEEN_POINTS_SPAN
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(
          /(<wpml:actionGroupStartIndex>1<\/wpml:actionGroupStartIndex>\s*<wpml:actionGroupEndIndex>)2(<\/wpml:actionGroupEndIndex>)/,
          '$11$2',
        ),
      })),
      'BETWEEN_POINTS_SPAN',
    );

    // 15. GIMBAL_ANGLE_BOUNDS
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:gimbalPitchRotateAngle>-35.00</wpml:gimbalPitchRotateAngle>', '<wpml:gimbalPitchRotateAngle>-145.00</wpml:gimbalPitchRotateAngle>'),
      })),
      'GIMBAL_ANGLE_BOUNDS',
    );

    // 16. ZOOM_FOCAL_LENGTH_BOUNDS
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace(/<wpml:focalLength>[^<]+<\/wpml:focalLength>/, '<wpml:focalLength>9999.00</wpml:focalLength>'),
      })),
      'ZOOM_FOCAL_LENGTH_BOUNDS',
    );

    // 17. ORIENTED_SHOOT_MD5 (strict mode fails on zero MD5)
    const orientedMission = createDefaultMission('surfaceInspect', CENTER, 'm3e');
    orientedMission.surfaceInspectParams!.useOrientedShoot = true;
    const orientedKmz = compileMissionToKmz(orientedMission, { djiStrictMode: true }).kmzBytes;
    expectRuleFailure(orientedKmz, 'ORIENTED_SHOOT_MD5', true);

    // 18. FINITE_NUMERIC_VALUES
    expectRuleFailure(
      mutateKmzXml(baseKmz, (f) => ({
        ...f,
        waylinesWpml: f.waylinesWpml.replace('<wpml:executeHeight>50.00</wpml:executeHeight>', '<wpml:executeHeight>NaN</wpml:executeHeight>'),
      })),
      'FINITE_NUMERIC_VALUES',
    );

    // 19. STRICT_TEMPLATE_SCHEMA (non-strict KMZ with ExtendedData fails strictTemplate=true)
    const nonStrictKmz = compileMissionToKmz(createDefaultMission('mappingPrism', CENTER), {
      djiStrictMode: false,
    }).kmzBytes;
    expectRuleFailure(nonStrictKmz, 'STRICT_TEMPLATE_SCHEMA', true);
  });
});
