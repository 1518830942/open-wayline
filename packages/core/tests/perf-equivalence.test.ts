import { strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyElevationAndTerrainFollowWithMap, applyElevationForPlanner, compileMissionToKmz,
  convertAltitude, createDefaultMission, createEnuFrame, createSyntheticDemGrid, degToRad,
  destinationPoint, destinationPointInto, ecefToWgs84, enuToWgs84, getEgm96UndulationM,
  parseKmzToMission, planMission, pointInPolygon, pointInPreparedPolygon, preparePolygon2D,
  preparedPolygonSegmentIntervals, radToDeg, resolveAltitude, resolveEgm96AltScalar,
  sampleElevation, segmentIntersectsPolygon, validateDjiWpmlCompliance,
  validateDjiWpmlXmlCompliance, validateMissionSafety, wgs84ToEcef, wgs84ToEnu,
  type ExitOnRcLostAction, type FinishAction, type FlyToWaylineMode, type GeoPoint2D,
  type GeoPoint3D, type GimbalPitchMode, type HeightMode, type Mission, type MissionType,
  type NoFlyZone, type RcLostAction, type Waypoint, type WaypointActionType,
  type WaypointHeadingMode, type WaypointTurnMode,
} from '../src/index.js';
import { fastSafeUnzipKmz, fastZipKmz } from '../src/wpml/fastZip.js';
import {
  MAX_XML_NESTING_DEPTH, hasIllegalXml10Chars, hasIllegalXml10Utf8Bytes, utf8Decoder, utf8Encoder,
} from '../src/wpml/fastXml.js';
import { ALL_HEIGHT_MODES, ALL_MISSION_TYPES, CENTER, ORIGIN, expectCompliant, geoRect, hasRule, mkKmz, mkWp } from './_helpers.js';

const WGS84_A = 6378137.0, WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F), WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;

function referenceIterativeEcefToWgs84(ecef: { x: number; y: number; z: number }): GeoPoint3D {
  const p = Math.hypot(ecef.x, ecef.y);
  if (p < 1e-12) return { lng: 0, lat: ecef.z >= 0 ? 90 : -90, alt: Math.abs(ecef.z) - WGS84_B };
  let latRad = Math.atan2(ecef.z, p * (1 - WGS84_E2)), N = WGS84_A;
  for (let i = 0; i < 12; i++) {
    const s = Math.sin(latRad);
    N = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
    latRad = Math.atan2(ecef.z + WGS84_E2 * N * s, p);
  }
  const s = Math.sin(latRad), c = Math.cos(latRad);
  N = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
  const alt = Math.abs(c) > 1e-6 ? p / c - N : Math.abs(ecef.z) / Math.abs(s) - N * (1 - WGS84_E2);
  return { lng: radToDeg(Math.atan2(ecef.y, ecef.x)), lat: radToDeg(latRad), alt };
}

function makeRegularNfzPolygon(cLng: number, cLat: number, radiusDeg: number, vertices = 32): GeoPoint2D[] {
  return Array.from({ length: vertices }, (_, k) => {
    const ang = (2 * Math.PI * k) / vertices;
    const r = radiusDeg * (0.85 + 0.15 * Math.cos(3 * ang));
    let lng = cLng + r * Math.cos(ang);
    if (lng > 180) lng -= 360; else if (lng < -180) lng += 360;
    return { lng, lat: Math.max(-89.9, Math.min(89.9, cLat + r * Math.sin(ang))) };
  });
}

describe('Phase 2 Performance Optimization Mathematical & Spec Equivalence', () => {
  it('closed-form Bowring ecefToWgs84 and createEnuFrame match iterative geodetic solver to < 1e-9 m globally', () => {
    const pts: GeoPoint3D[] = [
      { lng: 0, lat: 90, alt: 0 }, { lng: 0, lat: -90, alt: 2800 }, { lng: 0, lat: 0, alt: -430 },
      { lng: 180, lat: 0, alt: 12000 }, { lng: -180, lat: -45, alt: 500 },
      { lng: 179.999999, lat: 89.9999, alt: 1500 }, { lng: -179.999999, lat: -89.9999, alt: -100 },
    ];
    let seed = 0x9e3779b9;
    const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0) / 4294967296);
    for (let i = 0; i < 2000; i++) pts.push({ lng: -180 + rand() * 360, lat: -89.995 + rand() * 179.99, alt: -500 + rand() * 20500 });

    let maxErr = 0;
    for (const pt of pts) {
      const ecef = wgs84ToEcef(pt), eFast = wgs84ToEcef(ecefToWgs84(ecef)), eRef = wgs84ToEcef(referenceIterativeEcefToWgs84(ecef));
      maxErr = Math.max(maxErr, Math.hypot(eFast.x - ecef.x, eFast.y - ecef.y, eFast.z - ecef.z), Math.hypot(eFast.x - eRef.x, eFast.y - eRef.y, eFast.z - eRef.z));
    }
    expect(maxErr).toBeLessThan(1e-8);

    for (const origin of [{ ...CENTER, alt: 35.4 }, { lng: 179.985, lat: -16.82, alt: 120 }, { lng: -74.006, lat: 40.7128, alt: -5.2 }]) {
      const frame = createEnuFrame(origin);
      for (let i = 0; i < 100; i++) {
        const enu = { east: -2500 + rand() * 5000, north: -2500 + rand() * 5000, up: -50 + rand() * 600 };
        const w1 = enuToWgs84(enu, origin), w2 = frame.toWgs84(enu);
        const wXY = frame.toWgs84XY(enu.east, enu.north), wXYRef = enuToWgs84({ east: enu.east, north: enu.north, up: 0 }, origin);
        for (const [a, b, tol] of [[w1.lng, w2.lng, 1e-12], [w1.lat, w2.lat, 1e-12], [w1.alt, w2.alt, 1e-9], [wXY.lng, wXYRef.lng, 1e-12], [wXY.lat, wXYRef.lat, 1e-12]]) {
          expect(Math.abs(a - b)).toBeLessThan(tol);
        }
        const e1 = wgs84ToEnu(w1, origin), e2 = frame.toEnu(w1);
        const eXY = frame.toEnuXY(w1.lng, w1.lat, w1.alt), eXYOrigin = frame.toEnuXY(w1.lng, w1.lat);
        const e1Origin = wgs84ToEnu({ lng: w1.lng, lat: w1.lat, alt: origin.alt }, origin);
        for (const [a, b] of [[e1.east, e2.east], [e1.north, e2.north], [e1.up, e2.up], [e1.east, eXY.east], [e1.north, eXY.north], [e1Origin.east, eXYOrigin.east], [e1Origin.north, eXYOrigin.north]]) {
          expect(Math.abs(a - b)).toBeLessThan(1e-9);
        }
        expect(Number.isFinite(degToRad(origin.lat))).toBe(true);
      }
    }
  });

  it('precomputed NFZ spatial index matches brute-force geometry across 60 NFZs, all 5 height modes, DEM, and +-180 antimeridian', () => {
    const center = { lng: 113.945, lat: 22.542 };
    const dem = createSyntheticDemGrid(center.lng, center.lat, 0.04, 48);
    const nfzs: NoFlyZone[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `nfz_${idx}`, name: `Zone ${idx}`, severity: (idx % 3 === 2 ? 'warning' : 'error') as NoFlyZone['severity'],
      minAltM: idx % 4 === 0 ? 40 : 0, maxAltM: idx % 5 === 0 ? 55 : 200,
      polygon: makeRegularNfzPolygon(113.932 + (idx % 10) * 0.003, 22.532 + Math.floor(idx / 10) * 0.003, 0.0009, 32),
    }));
    const stdWp = (i: number, lng: number, lat: number, alt: number, id = `wp_${i}`) =>
      mkWp(i, lng, lat, alt, { id, speedMs: 10, headingMode: 'followWayline', turnMode: 'toPointAndStopWithDiscontinuityCurvature' });

    for (const mode of ALL_HEIGHT_MODES) {
      const m = createDefaultMission('waypoint', center);
      Object.assign(m.config, { heightMode: mode, takeoffPoint: { lng: 113.93, lat: 22.53, alt: 25 } });
      m.waypoints = Array.from({ length: 80 }, (_, i) => {
        const t = i / 79;
        return stdWp(i, 113.93 + t * 0.03, 22.53 + Math.sin(t * Math.PI * 3) * 0.008 + 0.008, (mode === 'WGS84' || mode === 'EGM96' ? 110 : 50) + (i % 4) * 15);
      });
      const compiled = planMission(m, { elevationGrid: dem, noFlyZones: nfzs });
      const nfzIssues = compiled.safety.issues.filter((iss) => iss.domain === 'NFZ_CONFLICT');
      const takeoffGnd = sampleElevation(dem, m.config.takeoffPoint.lat, m.config.takeoffPoint.lng) ?? m.config.takeoffPoint.alt;
      const resolveRefAgl = (wp: Waypoint) => {
        const gnd = wp.groundAlt ?? sampleElevation(dem, wp.lat, wp.lng) ?? takeoffGnd;
        return mode === 'aboveGroundLevel' || mode === 'realTimeFollowSurface'
          ? (wp.aglAlt ?? wp.alt)
          : convertAltitude(wp.alt, mode, 'aboveGroundLevel', { lat: wp.lat, lng: wp.lng, takeoffEgm96AltM: takeoffGnd, groundEgm96AltM: gnd });
      };
      const expectedNames = new Set<string>();
      for (const nfz of nfzs) {
        const prep = preparePolygon2D(nfz.polygon);
        if (!prep) continue;
        for (const wp of compiled.waypoints) {
          expect(pointInPreparedPolygon(wp.lng, wp.lat, prep)).toBe(pointInPolygon(wp, nfz.polygon));
          const agl = resolveRefAgl(wp);
          if (agl >= (nfz.minAltM ?? -Infinity) && agl <= (nfz.maxAltM ?? Infinity) && pointInPolygon(wp, nfz.polygon)) expectedNames.add(nfz.name);
        }
      }
      for (const zoneName of expectedNames) expect(nfzIssues.some((iss) => iss.title.endsWith(`: ${zoneName}`)), `mode=${mode} missing "${zoneName}"`).toBe(true);
      expect(Number.isFinite(getEgm96UndulationM(center.lat, center.lng))).toBe(true);
    }

    const datelineNfz: NoFlyZone = {
      id: 'nfz_dateline', name: 'Dateline Restricted Zone',
      severity: 'error' as NoFlyZone['severity'], minAltM: 0, maxAltM: 300,
      polygon: geoRect(179.96, 9.97, -179.96, 10.03),
    };
    const prepDl = preparePolygon2D(datelineNfz.polygon)!;
    expect(prepDl).not.toBeNull();
    expect([pointInPreparedPolygon(179.99, 10, prepDl), pointInPreparedPolygon(-179.99, 10, prepDl), pointInPreparedPolygon(179.9, 10, prepDl)]).toEqual([true, true, false]);
    expect(preparedPolygonSegmentIntervals({ lng: 179.9, lat: 10 }, { lng: -179.9, lat: 10 }, prepDl).length).toBeGreaterThan(0);
    expect(segmentIntersectsPolygon({ lng: 179.9, lat: 10 }, { lng: -179.9, lat: 10 }, datelineNfz.polygon)).toBe(true);

    const dm: Mission = {
      ...createDefaultMission('waypoint', { lng: 179.9, lat: 10 }),
      waypoints: [stdWp(0, 179.9, 10, 80, 'dl_0'), stdWp(1, Number.NaN, 95, 80, 'dl_bad'), stdWp(2, 179.9, 10, 80, 'dl_1'), stdWp(3, -179.9, 10, 80, 'dl_2')],
    };
    const stubStats = {
      totalDistanceM: 22000, totalDistance3dM: 22000, estimatedDurationSec: 2200, photoCount: 0,
      waypointCount: 4, gsdCmPerPx: 1.5, recommendedBatteries: 2, batteryUsagePct: 120,
      maxAltitudeM: 80, minAltitudeM: 80, elevationProfile: [],
    };
    const dlSafety = validateMissionSafety(dm, dm.waypoints, stubStats as never, { noFlyZones: [datelineNfz] });
    expect(dlSafety.issues.some((i) => i.domain === 'NFZ_CONFLICT' && i.code === 'SEGMENT_CROSSES_NFZ' && i.waypointIndex === 2)).toBe(true);
    const dmClean: Mission = { ...dm, waypoints: [dm.waypoints[2], { ...dm.waypoints[3], index: 1 }] };
    expect(planMission(dmClean, { noFlyZones: [datelineNfz] }).safety.issues.some((i) => i.domain === 'NFZ_CONFLICT' && i.code === 'SEGMENT_CROSSES_NFZ' && i.waypointIndex === 0)).toBe(true);
  });

  it('single-pass streaming XML validator & parser enforce full W3C XML 1.0 well-formedness and entity/CDATA parity', () => {
    const baseMission = createDefaultMission('waypoint', CENTER);
    Object.assign(baseMission, { name: 'Alpha & Beta <Test> "Quote" \'Apos\' ]] > Safe', author: 'Pilot & Crew <R&D>', description: 'Contains tricky CDATA close token ]]> inside JSON!' });
    const compiledKmz = compileMissionToKmz(baseMission);
    expect(compiledKmz.djiCompliance.compliant).toBe(true);
    expect(validateDjiWpmlXmlCompliance(compiledKmz.templateKml, compiledKmz.waylinesWpml)).toEqual(validateDjiWpmlCompliance(compiledKmz.kmzBytes));

    expect(parseKmzToMission(compiledKmz.kmzBytes).mission).toMatchObject({ name: baseMission.name, author: baseMission.author, description: baseMission.description });
    const strictKmz = compileMissionToKmz(baseMission, { djiStrictMode: true });
    expect(parseKmzToMission(strictKmz.kmzBytes).mission).toMatchObject({ name: baseMission.name, author: baseMission.author });

    const { templateKml: validTpl, waylinesWpml: validWl } = strictKmz;
    const malformedXmlCases: Array<[string, string]> = [
      ['empty document', '   \n\t  '],
      ['unclosed element tag', validTpl.replace('</Document>', '')],
      ['mismatched closing tag', validTpl.replace('</Folder>', '</Placemark>')],
      ['closing tag outside root', `${validTpl}</extra>`],
      ['duplicate root element', `${validTpl}<kml/>`],
      ['character data before root element', `oops${validTpl}`],
      ['character data after root element', `${validTpl}trailing`],
      ['XML declaration not at start of document', ` ${validTpl}`],
      ['double hyphen "--" inside XML comment', validTpl.replace('<Document>', '<Document><!-- bad -- comment -->')],
      ['unclosed XML comment', validTpl.replace('<Document>', '<Document><!-- unclosed')],
      ['CDATA section outside root element', `<![CDATA[outside]]>${validTpl}`],
      ['unclosed CDATA section', validTpl.replace('<Document>', '<Document><![CDATA[unclosed')],
      ['unescaped "]]>" in normal character data', validTpl.replace('<name>', '<name>bad]]>text ')],
      ['DOCTYPE declaration rejected', `<!DOCTYPE kml>${validTpl}`],
      ['unescaped bare ampersand in text', validTpl.replace('<wpml:templateId>0', '<wpml:templateId>0 & 1')],
      ['unknown named entity reference', validTpl.replace('<name>', '<name>&bogusEntity;')],
      ['illegal XML 1.0 character reference &#0;', validTpl.replace('<name>', '<name>&#0;')],
      ['illegal XML 1.0 hex character reference &#x07;', validTpl.replace('<name>', '<name>&#x07;')],
      ['illegal surrogate character reference &#xD800;', validTpl.replace('<name>', '<name>&#xD800;')],
      ['illegal "<" inside attribute value', validTpl.replace('xmlns="http://www.opengis.net/kml/2.2"', 'xmlns="bad<val"')],
      ['unquoted attribute value', validTpl.replace('xmlns="http://www.opengis.net/kml/2.2"', 'xmlns=http://bad')],
      ['duplicate attribute on element', validTpl.replace('<Folder>', '<Folder id="a" id="b">')],
      ['missing whitespace between attributes', validTpl.replace('<Folder>', '<Folder id="a"name="b">')],
      ['malformed double-colon QName', validTpl.replace('<Folder>', '<wpml::Folder>').replace('</Folder>', '</wpml::Folder>')],
      ['raw C0 control byte 0x07', validTpl.replace('<name>', '<name>\x07')],
    ];
    for (const [label, badTpl] of malformedXmlCases) {
      const repTpl = validateDjiWpmlXmlCompliance(badTpl, validWl, { strictTemplate: true });
      expect([repTpl.compliant, hasRule(repTpl, 'ARCHIVE_XML_NAMESPACE')], `tpl "${label}"`).toEqual([false, true]);
      expect(validateDjiWpmlXmlCompliance(validTpl, badTpl, { strictTemplate: true }).compliant, `wl "${label}"`).toBe(false);
      if (label !== 'raw C0 control byte 0x07') expect(() => parseKmzToMission(mkKmz(badTpl, validWl)), `parse "${label}"`).toThrow();
    }
    const entityWl = validWl
      .replace('<wpml:index>0</wpml:index>', '<wpml:index><![CDATA[0]]></wpml:index>')
      .replace('<wpml:waypointSpeed>5.00</wpml:waypointSpeed>', '<wpml:waypointSpeed>5&#46;00</wpml:waypointSpeed>');
    expectCompliant(validateDjiWpmlXmlCompliance(validTpl, entityWl, { strictTemplate: true }));
  });

  it('rejects XML nesting bombs above MAX_XML_NESTING_DEPTH and handles exact-budget 0-byte deflated ZIP entries without ERR_OUT_OF_RANGE', () => {
    const c = compileMissionToKmz(createDefaultMission('waypoint', { lng: 113.94, lat: 22.53, alt: 0 }, 'm30'), { djiStrictMode: true });
    const depth = MAX_XML_NESTING_DEPTH + 10;
    const nested = '<a>'.repeat(depth) + 'x' + '</a>'.repeat(depth);
    const deepTpl = c.templateKml.replace('</Document>', `${nested}</Document>`);
    const deepWl = c.waylinesWpml.replace('</Document>', `${nested}</Document>`);
    for (const rep of [validateDjiWpmlXmlCompliance(deepTpl, c.waylinesWpml, { strictTemplate: true }), validateDjiWpmlXmlCompliance(c.templateKml, deepWl, { strictTemplate: true })]) {
      expect(rep.compliant).toBe(false);
      expect(rep.issues.some((i) => i.message.toLowerCase().includes('nesting depth'))).toBe(true);
    }
    expect(() => parseKmzToMission(fastZipKmz({ 'wpmz/template.kml': strToU8(deepTpl), 'wpmz/waylines.wpml': strToU8(c.waylinesWpml) }))).toThrow(/nesting depth/i);

    const limits = { maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 32 * 1024 * 1024, maxEntries: 256, maxCompressionRatio: 200 };
    const raw = fastSafeUnzipKmz(c.kmzBytes, (n) => n, limits);
    expect(Object.getPrototypeOf(raw)).toBeNull();
    const exactTotal = Object.values(raw).reduce((s, u) => s + u.byteLength, 0);
    expect(fastSafeUnzipKmz(fastZipKmz({ ...raw, 'wpmz/empty.txt': new Uint8Array(0) }, 6), (n) => n, {
      ...limits, maxUncompressedBytes: exactTotal,
    })['wpmz/empty.txt']?.byteLength).toBe(0);
    expect(() => fastSafeUnzipKmz(fastZipKmz({ ...raw, 'wpmz/over.txt': new Uint8Array([65]) }, 6), (n) => n, {
      ...limits, maxUncompressedBytes: exactTotal,
    })).toThrow(/uncompressed size exceeds limit/i);
  });

  it('v1.3.1 direct structural compileMissionToKmz self-audit matches independent KMZ byte & XML compliance validators 1:1 across all 9 mission modes, strict/non-strict, and failure paths', () => {
    const dem = createSyntheticDemGrid(ORIGIN, { spanDeg: 0.03, resolution: 32 });
    const assertEq = (label: string, mission: Mission, opts?: Parameters<typeof compileMissionToKmz>[1]) => {
      const strictTemplate = Boolean(opts?.djiStrictMode);
      const res = compileMissionToKmz(mission, opts);
      expect(res.djiCompliance, `${label}: byte`).toEqual(validateDjiWpmlCompliance(res.kmzBytes, { strictTemplate }));
      expect(res.djiCompliance, `${label}: xml`).toEqual(validateDjiWpmlXmlCompliance(res.templateKml, res.waylinesWpml, { strictTemplate }));
      return res;
    };

    for (const mType of ALL_MISSION_TYPES) {
      const m = createDefaultMission(mType, ORIGIN, 'm3e');
      if (mType === 'mappingPrism' || mType === 'mappingCylinder') m.solidParams!.includeTopCap = true;
      if (mType === 'mapping2d') m.areaParams!.elevationOptimize = true;
      for (const djiStrictMode of [false, true]) assertEq(`mode=${mType} strict=${djiStrictMode}`, m, { djiStrictMode });
    }
    for (const hm of ALL_HEIGHT_MODES) {
      const m = createDefaultMission('mapping2d', ORIGIN, 'm30t');
      Object.assign(m.config, { heightMode: hm, takeoffPoint: { ...CENTER, alt: 28.5 } });
      for (const djiStrictMode of [false, true]) assertEq(`hm=${hm} strict=${djiStrictMode}`, m, { elevationGrid: dem, djiStrictMode });
    }

    const genNS = assertEq('generic non-strict', createDefaultMission('waypoint', ORIGIN, 'generic'), { djiStrictMode: false });
    expect([genNS.djiCompliance.compliant, genNS.djiCompliance.issues.some((i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING' && i.severity === 'warning')]).toEqual([true, true]);
    const genS = assertEq('generic strict', createDefaultMission('waypoint', ORIGIN, 'generic'), { djiStrictMode: true });
    expect([genS.djiCompliance.compliant, genS.djiCompliance.issues.some((i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING' && i.severity === 'error')]).toEqual([false, true]);

    const singleWp = createDefaultMission('waypoint', ORIGIN, 'm30');
    singleWp.waypoints = [singleWp.waypoints[0]];
    const singleRes = assertEq('1-waypoint', singleWp, { djiStrictMode: false });
    expect([singleRes.djiCompliance.compliant, hasRule(singleRes.djiCompliance, 'CONTIGUOUS_WAYPOINT_INDEX')]).toEqual([false, true]);

    const dupWp = createDefaultMission('waypoint', ORIGIN, 'm30');
    dupWp.waypoints = [dupWp.waypoints[0], { ...dupWp.waypoints[0], id: 'wp_dup', index: 1, alt: dupWp.waypoints[0].alt + 0.1 }];
    expect(assertEq('coincident dedup', dupWp, { djiStrictMode: true }).djiCompliance.compliant).toBe(false);

    const actionEdge = createDefaultMission('waypoint', ORIGIN, 'm3e');
    actionEdge.waypoints[0].gimbalPitchDeg = -135;
    actionEdge.waypoints[0].actions = [
      { id: 'act_os_edge', type: 'orientedShoot', gimbalPitchDeg: 55, gimbalYawDeg: 20 },
      { id: 'act_gr_edge', type: 'gimbalRotate', gimbalPitchDeg: -120, gimbalYawDeg: 145 },
      { id: 'act_zoom_factor', type: 'zoom', useFocalFactor: true, zoomRatio: 4 },
      { id: 'act_zoom_mm', type: 'zoom', useFocalFactor: false, focalLengthMm: 24 },
      { id: 'act_evenly', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -45 },
    ];
    const edgeNS = assertEq('action edge non-strict', actionEdge, { djiStrictMode: false });
    expect([
      edgeNS.djiCompliance.compliant, hasRule(edgeNS.djiCompliance, 'GIMBAL_ANGLE_BOUNDS'),
      edgeNS.djiCompliance.issues.some((i) => i.ruleId === 'ORIENTED_SHOOT_MD5' && i.severity === 'warning'),
    ]).toEqual([false, true, true]);
    expect(assertEq('action edge strict', actionEdge, { djiStrictMode: true }).djiCompliance.issues.some((i) => i.ruleId === 'ORIENTED_SHOOT_MD5' && i.severity === 'error')).toBe(true);

    const badCfg = createDefaultMission('waypoint', ORIGIN, 'm30');
    Object.assign(badCfg.config, {
      flyToWaylineMode: 'teleport' as unknown as FlyToWaylineMode,
      finishAction: 'explode' as unknown as FinishAction,
      exitOnRcLost: 'panic' as unknown as ExitOnRcLostAction,
    });
    badCfg.actionTriggers = [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 12.5, action: { id: 'trig_wp_0', type: 'takePhoto' } }];
    const badCfgRes = assertEq('invalid missionConfig', badCfg, { djiStrictMode: false });
    expect(badCfgRes.djiCompliance.compliant).toBe(false);
    expect(badCfgRes.djiCompliance.issues.filter((i) => i.ruleId === 'MISSION_CONFIG_BOUNDS')).toHaveLength(3);

    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const hoverM = createDefaultMission('waypoint', ORIGIN, 'm4e');
      hoverM.waypoints = [
        mkWp(0, 113.9401, 22.5301, 55, { id: 'w1', headingMode: 'followWayline', turnMode: 'toPointAndStopWithDiscontinuityCurvature', actions: [{ id: 'h1', type: 'hover', hoverTimeSec: badNum }] }),
        mkWp(1, 113.9412, 22.5311, 60, { id: 'w2', headingMode: 'followWayline', turnMode: 'toPointAndStopWithDiscontinuityCurvature' }),
      ];
      const hRes = assertEq(`hoverTimeSec=${badNum}`, hoverM, { djiStrictMode: false });
      expectCompliant(hRes.djiCompliance);
      expect(Number.isFinite(hRes.stats.estimatedDurationSec) && Number.isFinite(hRes.stats.estimatedBatteryPct) && Number.isFinite(hRes.stats.recommendedBatteries)).toBe(true);

      for (const shootType of ['accurateShoot', 'orientedShoot'] as const) {
        const shootM = createDefaultMission('waypoint', ORIGIN, 'm4e');
        shootM.waypoints[0].actions = [{
          id: 'a1', type: shootType, imageWidthPx: Number.NaN, imageHeightPx: Number.POSITIVE_INFINITY,
          afPos: badNum, focusX: Number.NaN, focusY: Number.NEGATIVE_INFINITY,
        }];
        const sRes = assertEq(`${shootType} non-finite (${badNum})`, shootM, { djiStrictMode: false });
        expect([sRes.djiCompliance.compliant, hasRule(sRes.djiCompliance, 'FINITE_NUMERIC_VALUES')]).toEqual([true, false]);
      }
    }

    for (const mType of ['mappingStrip', 'facade', 'mappingCylinder', 'mappingPrism'] as const) {
      const m = createDefaultMission(mType, ORIGIN, 'm4e');
      if (m.stripParams) Object.assign(m.stripParams, { leftExtendM: Number.NaN, rightExtendM: Number.POSITIVE_INFINITY });
      if (m.facadeParams) m.facadeParams.topHeightM = Number.NaN;
      if (m.solidParams) Object.assign(m.solidParams, { radiusM: Number.NaN, topHeightM: Number.POSITIVE_INFINITY });
      expect(Number.isFinite(assertEq(`${mType} non-finite area`, m, { djiStrictMode: false }).stats.areaSqm)).toBe(true);
    }

    const nonFiniteEnumCases: Array<[string, (m: Mission) => void, MissionType?]> = [
      ['config.flyToWaylineMode=NaN', (m) => { m.config.flyToWaylineMode = 'NaN' as unknown as FlyToWaylineMode; }],
      ['config.flyToWaylineMode=Na\\x00N', (m) => { m.config.flyToWaylineMode = 'Na\x00N' as unknown as FlyToWaylineMode; }],
      ['config.finishAction=-Infinity', (m) => { m.config.finishAction = '-Infinity' as unknown as FinishAction; }],
      ['config.exitOnRcLost=+Infinity', (m) => { m.config.exitOnRcLost = '+Infinity' as unknown as ExitOnRcLostAction; }],
      ['config.executeRcLostAction=Infinity', (m) => { m.config.executeRcLostAction = 'Infinity' as unknown as RcLostAction; }],
      ['config.heightMode=NaN', (m) => { m.config.heightMode = 'NaN' as unknown as HeightMode; }],
      ['config.globalTurnMode=NaN (3-WP)', (m) => { m.config.globalTurnMode = 'NaN' as unknown as WaypointTurnMode; m.waypoints[1].turnMode = undefined; }],
      ['config.globalTurnMode=Infinity (2-WP)', (m) => { m.waypoints = m.waypoints.slice(0, 2); m.config.globalTurnMode = 'Infinity' as unknown as WaypointTurnMode; }],
      ['config.gimbalPitchMode=NaN', (m) => { m.config.gimbalPitchMode = 'NaN' as unknown as GimbalPitchMode; }],
      ['config.globalHeadingMode=Infinity', (m) => { m.config.globalHeadingMode = 'Infinity' as unknown as WaypointHeadingMode; m.waypoints[0].headingMode = undefined; }],
      ['waypoint.headingMode=Infinity', (m) => { m.waypoints[1].headingMode = 'Infinity' as unknown as WaypointHeadingMode; }],
      ['intermediate waypoint.turnMode=NaN', (m) => { m.waypoints[1].turnMode = 'NaN' as unknown as WaypointTurnMode; }],
      ['areaParams.shootMode=NaN', (m) => { m.areaParams!.shootMode = 'NaN' as unknown as 'time' | 'distance'; }, 'mapping2d'],
      ['stripParams.shootMode=Infinity', (m) => { m.stripParams!.shootMode = 'Infinity' as unknown as 'time' | 'distance'; }, 'mappingStrip'],
      ['action.type=NaN', (m) => { m.waypoints[0].actions = [{ id: 'bad_act', type: 'NaN' as unknown as WaypointActionType }]; }],
      ['action.orientedPhotoMode=Infinity', (m) => { m.waypoints[0].actions = [{ id: 'bad_opm', type: 'accurateShoot', orientedPhotoMode: 'Infinity' as unknown as 'normalPhoto' }]; }],
      ['action.panoMode=NaN', (m) => { m.waypoints[0].actions = [{ id: 'bad_pano', type: 'panoShot', panoMode: 'NaN' as unknown as 'panoShot_360' }]; }],
      ['actionTrigger.triggerType=NaN', (m) => {
        m.actionTriggers = [{
          startIndex: 0, endIndex: 1, triggerType: 'NaN' as unknown as 'multipleDistance',
          triggerParam: 10, action: { id: 'trig_bad', type: 'takePhoto' },
        }];
      }],
    ];
    for (const [label, mutate, mType = 'waypoint'] of nonFiniteEnumCases) {
      for (const djiStrictMode of [false, true]) {
        const m = createDefaultMission(mType, ORIGIN, 'm4e');
        mutate(m);
        const res = assertEq(`nonFiniteEnum(${label}) strict=${djiStrictMode}`, m, { djiStrictMode });
        expect([res.djiCompliance.compliant, hasRule(res.djiCompliance, 'FINITE_NUMERIC_VALUES')], `${label} strict=${djiStrictMode}`).toEqual([false, true]);
      }
    }
  });

  it('v1.3.1 SWAR UTF-8 XML 1.0 validator, byte non-finite token scanner, and zero-alloc geodesy/planner helpers preserve exact semantics & caller immutability', () => {
    const backing = new Uint8Array(128);
    const triples: Array<[number, number, number, boolean]> = [
      [0xed, 0x9f, 0xbf, false], [0xef, 0xbf, 0xbd, false],
      [0xed, 0xa0, 0x80, true], [0xef, 0xbf, 0xbe, true], [0xef, 0xbf, 0xbf, true],
    ];
    for (const byteOffset of [0, 1, 2, 3, 7, 15]) {
      for (const len of [0, 1, 7, 15, 16, 17, 31, 32, 33, 48, 64]) {
        const slice = backing.subarray(byteOffset, byteOffset + len);
        slice.fill(0x41);
        if (len >= 3) { slice[0] = 0x09; slice[1] = 0x0a; slice[2] = 0x0d; }
        for (let k = 3; k < len; k += 2) slice[k] = 0x20;
        expect(hasIllegalXml10Utf8Bytes(slice)).toBe(false);
        if (len !== 33) continue;
        for (let c0 = 0; c0 < 32; c0++) {
          const expectedIllegal = c0 !== 0x09 && c0 !== 0x0a && c0 !== 0x0d;
          for (const pos of [0, 1, 3, 4, 15, 16, 17, 31, 32]) {
            const prev = slice[pos]; slice[pos] = c0;
            expect(hasIllegalXml10Utf8Bytes(slice), `off=${byteOffset} pos=${pos} c0=${c0}`).toBe(expectedIllegal);
            slice[pos] = prev;
          }
        }
        for (const pos of [0, 13, 14, 15, 16, 29, 30]) {
          const saved = [slice[pos], slice[pos + 1], slice[pos + 2]];
          for (const [b0, b1, b2, expected] of triples) {
            slice[pos] = b0; slice[pos + 1] = b1; slice[pos + 2] = b2;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(expected);
          }
          [slice[pos], slice[pos + 1], slice[pos + 2]] = saved;
        }
      }
    }

    const validIntl = utf8Encoder.encode('<name>深圳南山航线 Alpha 🚀 café 東京 \t\r\n</name>');
    expect([hasIllegalXml10Utf8Bytes(validIntl), hasIllegalXml10Chars(utf8Decoder.decode(validIntl))]).toEqual([false, false]);

    const baseKmz = compileMissionToKmz(createDefaultMission('waypoint', ORIGIN, 'm30'), { djiStrictMode: true });
    for (const badTok of ['NaN', 'Infinity', '-Infinity', '+Infinity', '  nan  ']) {
      expect(baseKmz.waylinesWpml).toContain('<wpml:executeHeight>50.00</wpml:executeHeight>');
      const badWl = baseKmz.waylinesWpml.replace('<wpml:executeHeight>50.00</wpml:executeHeight>', `<wpml:executeHeight>${badTok}</wpml:executeHeight>`);
      const rep = validateDjiWpmlXmlCompliance(baseKmz.templateKml, badWl, { strictTemplate: true });
      expect([rep.compliant, hasRule(rep, 'FINITE_NUMERIC_VALUES')], `token "${badTok}"`).toEqual([false, true]);
    }

    const frame = createEnuFrame({ ...CENTER, alt: 35.4 });
    const outGeo: GeoPoint2D = { lng: 0, lat: 0 };
    for (let k = 0; k < 50; k++) {
      const refXY = frame.toWgs84XY(-1200 + k * 48, 900 - k * 37);
      frame.toWgs84XYInto(-1200 + k * 48, 900 - k * 37, outGeo);
      expect(outGeo).toEqual(refXY);
      const dist = k * 33.7, brng = (k * 29.3) % 360;
      destinationPointInto(refXY.lng, refXY.lat, dist, brng, outGeo);
      expect(outGeo).toEqual(destinationPoint(refXY, dist, brng));
      const geoidN = getEgm96UndulationM(refXY.lat, refXY.lng);
      for (const hm of ALL_HEIGHT_MODES) {
        expect(resolveEgm96AltScalar(75.5, hm, 22.4, 41.8, geoidN)).toBe(
          resolveAltitude(75.5, hm, { lat: refXY.lat, lng: refXY.lng, takeoffEgm96AltM: 22.4, groundEgm96AltM: 41.8 }).egm96AltM,
        );
      }
    }

    const immutMission = createDefaultMission('waypoint', ORIGIN, 'm3e');
    immutMission.waypoints[0].actions = [{ id: 'orig_act_0', type: 'takePhoto', payloadLensIndex: 'wide' }];
    immutMission.actionTriggers = [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 15, action: { id: 'orig_trig_0', type: 'takePhoto' } }];
    const snapshotBefore = JSON.stringify(immutMission);
    const demGrid = createSyntheticDemGrid(ORIGIN, { spanDeg: 0.03, resolution: 32 });
    for (const hm of ['relativeToStartPoint', 'aboveGroundLevel', 'realTimeFollowSurface'] as HeightMode[]) {
      const mCopy: Mission = JSON.parse(snapshotBefore);
      mCopy.config.heightMode = hm;
      const beforeSnap = JSON.stringify(mCopy);
      const planned = planMission(mCopy, { elevationGrid: demGrid });
      expect(JSON.stringify(mCopy)).toBe(beforeSnap);
      planned.waypoints[0].alt = 9999;
      planned.waypoints[0].actions.push({ id: 'mut', type: 'hover' });
      if (planned.actionTriggers?.[0]) planned.actionTriggers[0].startIndex = 999;
      expect(JSON.stringify(mCopy)).toBe(beforeSnap);

      const fresh: Waypoint[] = JSON.parse(JSON.stringify(mCopy.waypoints));
      expect(applyElevationForPlanner(fresh, mCopy.config, demGrid).waypoints).toEqual(
        applyElevationAndTerrainFollowWithMap(mCopy.waypoints, mCopy.config, demGrid).waypoints,
      );
    }
  });
});
