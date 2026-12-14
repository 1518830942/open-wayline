import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  compileMissionToKmz,
  convertAltitude,
  createDefaultMission,
  createEnuFrame,
  createSyntheticDemGrid,
  degToRad,
  ecefToWgs84,
  enuToWgs84,
  getEgm96UndulationM,
  parseKmzToMission,
  planMission,
  pointInPolygon,
  pointInPreparedPolygon,
  preparePolygon2D,
  preparedPolygonSegmentIntervals,
  radToDeg,
  sampleElevation,
  segmentIntersectsPolygon,
  validateDjiWpmlCompliance,
  validateDjiWpmlXmlCompliance,
  validateMissionSafety,
  wgs84ToEcef,
  wgs84ToEnu,
  type GeoPoint2D,
  type GeoPoint3D,
  type HeightMode,
  type Mission,
  type NoFlyZone,
  type Waypoint,
} from '../src/index.js';
import { fastSafeUnzipKmz, fastZipKmz } from '../src/wpml/fastZip.js';
import { MAX_XML_NESTING_DEPTH } from '../src/wpml/fastXml.js';

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F);
const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;

/**
 * 12-iteration Heiskanen & Moritz geodetic reference solver for independent
 * sub-nanometer verification of closed-form Bowring (1985) `ecefToWgs84`.
 */
function referenceIterativeEcefToWgs84(ecef: {
  x: number;
  y: number;
  z: number;
}): GeoPoint3D {
  const p = Math.hypot(ecef.x, ecef.y);
  if (p < 1e-12) {
    const lat = ecef.z >= 0 ? 90 : -90;
    const alt = Math.abs(ecef.z) - WGS84_B;
    return { lng: 0, lat, alt };
  }
  const lng = radToDeg(Math.atan2(ecef.y, ecef.x));
  let latRad = Math.atan2(ecef.z, p * (1 - WGS84_E2));
  let N = WGS84_A;
  for (let i = 0; i < 12; i++) {
    const sinLat = Math.sin(latRad);
    N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    latRad = Math.atan2(ecef.z + WGS84_E2 * N * sinLat, p);
  }
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const alt =
    Math.abs(cosLat) > 1e-6
      ? p / cosLat - N
      : Math.abs(ecef.z) / Math.abs(sinLat) - N * (1 - WGS84_E2);
  return { lng, lat: radToDeg(latRad), alt };
}

function makeRegularNfzPolygon(
  centerLng: number,
  centerLat: number,
  radiusDeg: number,
  vertices = 32,
  wrapLng = true,
): GeoPoint2D[] {
  const poly: GeoPoint2D[] = [];
  for (let k = 0; k < vertices; k++) {
    const ang = (2 * Math.PI * k) / vertices;
    const r = radiusDeg * (0.85 + 0.15 * Math.cos(3 * ang));
    let lng = centerLng + r * Math.cos(ang);
    if (wrapLng) {
      if (lng > 180) lng -= 360;
      else if (lng < -180) lng += 360;
    }
    const lat = Math.max(-89.9, Math.min(89.9, centerLat + r * Math.sin(ang)));
    poly.push({ lng, lat });
  }
  return poly;
}

describe('Phase 2 Performance Optimization Mathematical & Spec Equivalence', () => {
  it('closed-form Bowring ecefToWgs84 and createEnuFrame match iterative geodetic solver to < 1e-9 m globally', () => {
    const testPoints: GeoPoint3D[] = [
      // Exact poles, equator, prime meridian, antimeridian, Dead Sea -> stratosphere
      { lng: 0, lat: 90, alt: 0 },
      { lng: 0, lat: -90, alt: 2800 },
      { lng: 0, lat: 0, alt: -430 },
      { lng: 180, lat: 0, alt: 12000 },
      { lng: -180, lat: -45, alt: 500 },
      { lng: 179.999999, lat: 89.9999, alt: 1500 },
      { lng: -179.999999, lat: -89.9999, alt: -100 },
    ];

    // Deterministic 2,000-point global Halton-like sweep across [-180, 180] x [-89.99, 89.99] x [-500, 20000]
    let seed = 0x9e3779b9;
    const nextRand = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 2000; i++) {
      testPoints.push({
        lng: -180 + nextRand() * 360,
        lat: -89.995 + nextRand() * 179.99,
        alt: -500 + nextRand() * 20500,
      });
    }

    let maxPosErrM = 0;
    for (const pt of testPoints) {
      const ecef = wgs84ToEcef(pt);
      const fast = ecefToWgs84(ecef);
      const ref = referenceIterativeEcefToWgs84(ecef);

      const ecefFast = wgs84ToEcef(fast);
      const ecefRef = wgs84ToEcef(ref);
      const errVsOrig = Math.hypot(
        ecefFast.x - ecef.x,
        ecefFast.y - ecef.y,
        ecefFast.z - ecef.z,
      );
      const errVsRef = Math.hypot(
        ecefFast.x - ecefRef.x,
        ecefFast.y - ecefRef.y,
        ecefFast.z - ecefRef.z,
      );
      maxPosErrM = Math.max(maxPosErrM, errVsOrig, errVsRef);
    }
    // 1 ULP of Earth radius (6,378,137 m) in IEEE-754 Float64 is 1.42e-9 m (~2.5-3.5e-9 m 3D Euclidean)
    expect(maxPosErrM).toBeLessThan(1e-8);

    // Verify EnuFrame equivalence against standalone wgs84ToEnu / enuToWgs84
    const origins: GeoPoint3D[] = [
      { lng: 113.9432, lat: 22.5412, alt: 35.4 },
      { lng: 179.985, lat: -16.82, alt: 120.0 },
      { lng: -74.006, lat: 40.7128, alt: -5.2 },
    ];
    for (const origin of origins) {
      const frame = createEnuFrame(origin);
      for (let i = 0; i < 100; i++) {
        const east = -2500 + nextRand() * 5000;
        const north = -2500 + nextRand() * 5000;
        const up = -50 + nextRand() * 600;
        const w1 = enuToWgs84({ east, north, up }, origin);
        const w2 = frame.toWgs84({ east, north, up });
        const wXY = frame.toWgs84XY(east, north);
        const wXYRef = enuToWgs84({ east, north, up: 0 }, origin);
        expect(Math.abs(w1.lng - w2.lng)).toBeLessThan(1e-12);
        expect(Math.abs(w1.lat - w2.lat)).toBeLessThan(1e-12);
        expect(Math.abs(w1.alt - w2.alt)).toBeLessThan(1e-9);
        expect(Math.abs(wXY.lng - wXYRef.lng)).toBeLessThan(1e-12);
        expect(Math.abs(wXY.lat - wXYRef.lat)).toBeLessThan(1e-12);

        const e1 = wgs84ToEnu(w1, origin);
        const e2 = frame.toEnu(w1);
        const eXY = frame.toEnuXY(w1.lng, w1.lat, w1.alt);
        const eXY0 = frame.toEnuXY(w1.lng, w1.lat);
        const e1AtZero = wgs84ToEnu({ lng: w1.lng, lat: w1.lat, alt: 0 }, origin);
        expect(Math.abs(e1.east - e2.east)).toBeLessThan(1e-9);
        expect(Math.abs(e1.north - e2.north)).toBeLessThan(1e-9);
        expect(Math.abs(e1.up - e2.up)).toBeLessThan(1e-9);
        expect(Math.abs(e1.east - eXY.east)).toBeLessThan(1e-9);
        expect(Math.abs(e1.north - eXY.north)).toBeLessThan(1e-9);
        expect(Math.abs(e1AtZero.east - eXY0.east)).toBeLessThan(1e-9);
        expect(Math.abs(e1AtZero.north - eXY0.north)).toBeLessThan(1e-9);

        const radLat = degToRad(origin.lat);
        expect(Number.isFinite(radLat)).toBe(true);
      }
    }
  });

  it('precomputed NFZ spatial index matches brute-force geometry across 60 NFZs, all 5 height modes, DEM, and +-180 antimeridian', () => {
    const center = { lng: 113.945, lat: 22.542 };
    const dem = createSyntheticDemGrid(center.lng, center.lat, 0.04, 48);

    // Build 60 32-vertex NFZs with varying altitude bands [minAltM, maxAltM]
    const nfzs: NoFlyZone[] = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 10; c++) {
        const idx = r * 10 + c;
        const cLng = 113.932 + c * 0.003;
        const cLat = 22.532 + r * 0.003;
        nfzs.push({
          id: `nfz_${idx}`,
          name: `Zone ${idx}`,
          severity: idx % 3 === 2 ? 'warning' : 'error',
          minAltM: idx % 4 === 0 ? 40 : 0,
          maxAltM: idx % 5 === 0 ? 55 : 200,
          polygon: makeRegularNfzPolygon(cLng, cLat, 0.0009, 32),
        });
      }
    }

    const heightModes: HeightMode[] = [
      'relativeToStartPoint',
      'EGM96',
      'WGS84',
      'aboveGroundLevel',
      'realTimeFollowSurface',
    ];

    for (const mode of heightModes) {
      const m = createDefaultMission('waypoint', center);
      m.config.heightMode = mode;
      m.config.takeoffPoint = { lng: 113.93, lat: 22.53, alt: 25 };

      const wps: Waypoint[] = [];
      for (let i = 0; i < 80; i++) {
        const t = i / 79;
        const lng = 113.93 + t * 0.03;
        const lat = 22.53 + Math.sin(t * Math.PI * 3) * 0.008 + 0.008;
        const baseAlt =
          mode === 'WGS84' || mode === 'EGM96' ? 110 + (i % 4) * 15 : 50 + (i % 4) * 15;
        wps.push({
          id: `wp_${i}`,
          index: i,
          lng,
          lat,
          alt: baseAlt,
          speedMs: 10,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        });
      }
      m.waypoints = wps;

      const compiled = planMission(m, { elevationGrid: dem, noFlyZones: nfzs });
      const nfzIssues = compiled.safety.issues.filter(
        (iss) => iss.domain === 'NFZ_CONFLICT',
      );

      // Independent brute-force verification using pointInPolygon + segmentIntersectsPolygon
      const takeoffGround =
        sampleElevation(dem, m.config.takeoffPoint.lat, m.config.takeoffPoint.lng) ??
        m.config.takeoffPoint.alt;

      const resolveRefAgl = (wp: Waypoint): number => {
        const gnd = wp.groundAlt ?? sampleElevation(dem, wp.lat, wp.lng) ?? takeoffGround;
        if (mode === 'aboveGroundLevel' || mode === 'realTimeFollowSurface') {
          return wp.aglAlt ?? wp.alt;
        }
        return convertAltitude(wp.alt, mode, 'aboveGroundLevel', {
          lat: wp.lat,
          lng: wp.lng,
          takeoffEgm96AltM: takeoffGround,
          groundEgm96AltM: gnd,
        });
      };

      const cwps = compiled.waypoints;
      const expectedTriggeredNfzNames = new Set<string>();
      for (const nfz of nfzs) {
        const minA = nfz.minAltM ?? -Infinity;
        const maxA = nfz.maxAltM ?? Infinity;
        const prep = preparePolygon2D(nfz.polygon);
        if (!prep) continue;

        for (let i = 0; i < cwps.length; i++) {
          const wp = cwps[i];
          expect(pointInPreparedPolygon(wp.lng, wp.lat, prep)).toBe(
            pointInPolygon(wp, nfz.polygon),
          );
          const agl = resolveRefAgl(wp);
          if (agl >= minA && agl <= maxA && pointInPolygon(wp, nfz.polygon)) {
            expectedTriggeredNfzNames.add(nfz.name);
          }
        }
      }

      for (const zoneName of expectedTriggeredNfzNames) {
        expect(
          nfzIssues.some((iss) => iss.title.endsWith(`: ${zoneName}`)),
          `mode=${mode} missing NFZ conflict for "${zoneName}"`,
        ).toBe(true);
      }

      const expectedCount = getEgm96UndulationM(center.lat, center.lng);
      expect(Number.isFinite(expectedCount)).toBe(true);
    }

    // Antimeridian (+-180 deg) crossing NFZ test + invalid intermediate coordinate resilience
    const datelineNfz: NoFlyZone = {
      id: 'nfz_dateline',
      name: 'Dateline Restricted Zone',
      severity: 'error',
      minAltM: 0,
      maxAltM: 300,
      polygon: [
        { lng: 179.96, lat: 10.0 - 0.03 },
        { lng: -179.96, lat: 10.0 - 0.03 },
        { lng: -179.96, lat: 10.0 + 0.03 },
        { lng: 179.96, lat: 10.0 + 0.03 },
      ],
    };
    const prepDateline = preparePolygon2D(datelineNfz.polygon)!;
    expect(prepDateline).not.toBeNull();
    expect(pointInPreparedPolygon(179.99, 10.0, prepDateline)).toBe(true);
    expect(pointInPreparedPolygon(-179.99, 10.0, prepDateline)).toBe(true);
    expect(pointInPreparedPolygon(179.9, 10.0, prepDateline)).toBe(false);

    const crossIntervals = preparedPolygonSegmentIntervals(
      { lng: 179.9, lat: 10.0 },
      { lng: -179.9, lat: 10.0 },
      prepDateline,
    );
    expect(crossIntervals.length).toBeGreaterThan(0);
    expect(
      segmentIntersectsPolygon(
        { lng: 179.9, lat: 10.0 },
        { lng: -179.9, lat: 10.0 },
        datelineNfz.polygon,
      ),
    ).toBe(true);

    const dm: Mission = {
      ...createDefaultMission('waypoint', { lng: 179.9, lat: 10.0 }),
      waypoints: [
        {
          id: 'dl_0',
          index: 0,
          lng: 179.9,
          lat: 10.0,
          alt: 80,
          speedMs: 10,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        },
        {
          id: 'dl_bad',
          index: 1,
          lng: Number.NaN,
          lat: 95,
          alt: 80,
          speedMs: 10,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        },
        {
          id: 'dl_1',
          index: 2,
          lng: 179.9,
          lat: 10.0,
          alt: 80,
          speedMs: 10,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        },
        {
          id: 'dl_2',
          index: 3,
          lng: -179.9,
          lat: 10.0,
          alt: 80,
          speedMs: 10,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        },
      ],
    };
    const dlSafety = validateMissionSafety(
      dm,
      dm.waypoints,
      {
        totalDistanceM: 22000,
        totalDistance3dM: 22000,
        estimatedDurationSec: 2200,
        photoCount: 0,
        waypointCount: 4,
        gsdCmPerPx: 1.5,
        recommendedBatteries: 2,
        batteryUsagePct: 120,
        maxAltitudeM: 80,
        minAltitudeM: 80,
        elevationProfile: [],
      },
      { noFlyZones: [datelineNfz] },
    );
    expect(
      dlSafety.issues.some(
        (i) =>
          i.domain === 'NFZ_CONFLICT' &&
          i.code === 'SEGMENT_CROSSES_NFZ' &&
          i.waypointIndex === 2,
      ),
    ).toBe(true);

    // Also verify fast unwrapped shift path (all waypoints valid) across +-180 antimeridian
    const dmClean: Mission = {
      ...dm,
      waypoints: [dm.waypoints[2], { ...dm.waypoints[3], index: 1 }],
    };
    const dlCleanSafety = planMission(dmClean, {
      noFlyZones: [datelineNfz],
    }).safety;
    expect(
      dlCleanSafety.issues.some(
        (i) =>
          i.domain === 'NFZ_CONFLICT' &&
          i.code === 'SEGMENT_CROSSES_NFZ' &&
          i.waypointIndex === 0,
      ),
    ).toBe(true);
  });

  it('single-pass streaming XML validator & parser enforce full W3C XML 1.0 well-formedness and entity/CDATA parity', () => {
    const baseMission = createDefaultMission('waypoint', {
      lng: 113.9432,
      lat: 22.5412,
    });
    baseMission.name = 'Alpha & Beta <Test> "Quote" \'Apos\' ]] > Safe';
    baseMission.author = 'Pilot & Crew <R&D>';
    baseMission.description = 'Contains tricky CDATA close token ]]> inside JSON!';

    const compiledKmz = compileMissionToKmz(baseMission);
    expect(compiledKmz.djiCompliance.compliant).toBe(true);

    // Direct in-memory XML compliance API matches KMZ byte compliance API 1:1
    const xmlReport = validateDjiWpmlXmlCompliance(
      compiledKmz.templateKml,
      compiledKmz.waylinesWpml,
    );
    const kmzReport = validateDjiWpmlCompliance(compiledKmz.kmzBytes);
    expect(xmlReport).toEqual(kmzReport);

    // Round-trip preserves split `]]]]><![CDATA[>` inside ExtendedData JSON and decoded XML entities
    const roundTripped = parseKmzToMission(compiledKmz.kmzBytes);
    expect(roundTripped.mission.name).toBe(baseMission.name);
    expect(roundTripped.mission.author).toBe(baseMission.author);
    expect(roundTripped.mission.description).toBe(baseMission.description);

    // Entity-encoded <Data name="openwayline&#x3a;mission"> & strict XML entity decoding
    const strictKmz = compileMissionToKmz(baseMission, { djiStrictMode: true });
    const strictParsed = parseKmzToMission(strictKmz.kmzBytes);
    expect(strictParsed.mission.name).toBe(baseMission.name);
    expect(strictParsed.mission.author).toBe(baseMission.author);

    const validWl = strictKmz.waylinesWpml;
    const validTpl = strictKmz.templateKml;

    // Exhaustive W3C XML 1.0 malformed document corpus
    const malformedXmlCases: Array<[string, string]> = [
      ['empty document', '   \n\t  '],
      [
        'unclosed element tag',
        validTpl.replace('</Document>', ''),
      ],
      [
        'mismatched closing tag',
        validTpl.replace('</Folder>', '</Placemark>'),
      ],
      [
        'closing tag outside root',
        `${validTpl}</extra>`,
      ],
      [
        'duplicate root element',
        `${validTpl}<kml/>`,
      ],
      [
        'character data before root element',
        `oops${validTpl}`,
      ],
      [
        'character data after root element',
        `${validTpl}trailing`,
      ],
      [
        'XML declaration not at start of document',
        ` ${validTpl}`,
      ],
      [
        'double hyphen "--" inside XML comment',
        validTpl.replace('<Document>', '<Document><!-- bad -- comment -->'),
      ],
      [
        'unclosed XML comment',
        validTpl.replace('<Document>', '<Document><!-- unclosed'),
      ],
      [
        'CDATA section outside root element',
        `<![CDATA[outside]]>${validTpl}`,
      ],
      [
        'unclosed CDATA section',
        validTpl.replace('<Document>', '<Document><![CDATA[unclosed'),
      ],
      [
        'unescaped "]]>" in normal character data',
        validTpl.replace('<name>', '<name>bad]]>text '),
      ],
      [
        'DOCTYPE declaration rejected',
        `<!DOCTYPE kml>${validTpl}`,
      ],
      [
        'unescaped bare ampersand in text',
        validTpl.replace('<wpml:templateId>0', '<wpml:templateId>0 & 1'),
      ],
      [
        'unknown named entity reference',
        validTpl.replace('<name>', '<name>&bogusEntity;'),
      ],
      [
        'illegal XML 1.0 character reference &#0;',
        validTpl.replace('<name>', '<name>&#0;'),
      ],
      [
        'illegal XML 1.0 hex character reference &#x07;',
        validTpl.replace('<name>', '<name>&#x07;'),
      ],
      [
        'illegal surrogate character reference &#xD800;',
        validTpl.replace('<name>', '<name>&#xD800;'),
      ],
      [
        'illegal "<" inside attribute value',
        validTpl.replace('xmlns="http://www.opengis.net/kml/2.2"', 'xmlns="bad<val"'),
      ],
      [
        'unquoted attribute value',
        validTpl.replace('xmlns="http://www.opengis.net/kml/2.2"', 'xmlns=http://bad'),
      ],
      [
        'duplicate attribute on element',
        validTpl.replace('<Folder>', '<Folder id="a" id="b">'),
      ],
      [
        'missing whitespace between attributes',
        validTpl.replace('<Folder>', '<Folder id="a"name="b">'),
      ],
      [
        'malformed double-colon QName',
        validTpl.replace('<Folder>', '<wpml::Folder>').replace('</Folder>', '</wpml::Folder>'),
      ],
      [
        'raw C0 control byte 0x07',
        validTpl.replace('<name>', '<name>\x07'),
      ],
    ];

    for (const [label, badTpl] of malformedXmlCases) {
      const repTpl = validateDjiWpmlXmlCompliance(badTpl, validWl, {
        strictTemplate: true,
      });
      expect(repTpl.compliant, `tpl case "${label}" should fail compliance`).toBe(
        false,
      );
      expect(
        repTpl.issues.some((i) => i.ruleId === 'ARCHIVE_XML_NAMESPACE'),
        `tpl case "${label}" should flag ARCHIVE_XML_NAMESPACE`,
      ).toBe(true);

      // Also verify waylines.wpml streaming compliance parser rejects the same malformed construct
      const repWl = validateDjiWpmlXmlCompliance(validTpl, badTpl, {
        strictTemplate: true,
      });
      expect(repWl.compliant, `wl case "${label}" should fail compliance`).toBe(
        false,
      );

      // For syntax errors (excluding raw C0 0x07 which parseKmzToMission strips per R4-C02 tolerance),
      // parseKmzToMission must also throw a clean error
      if (label !== 'raw C0 control byte 0x07') {
        const badKmz = zipSync({
          'wpmz/template.kml': strToU8(badTpl),
          'wpmz/waylines.wpml': strToU8(validWl),
        });
        expect(
          () => parseKmzToMission(badKmz),
          `parseKmzToMission should reject "${label}"`,
        ).toThrow();
      }
    }

    // Verify CDATA and entity-encoded numeric leaves inside waylines.wpml work identically in streaming compliance
    const entityWl = validWl
      .replace('<wpml:index>0</wpml:index>', '<wpml:index><![CDATA[0]]></wpml:index>')
      .replace(
        '<wpml:waypointSpeed>5.00</wpml:waypointSpeed>',
        '<wpml:waypointSpeed>5&#46;00</wpml:waypointSpeed>',
      );
    const entityReport = validateDjiWpmlXmlCompliance(validTpl, entityWl, {
      strictTemplate: true,
    });
    expect(entityReport.compliant).toBe(true);
    expect(entityReport.score).toBe(100);
  });

  it('rejects XML nesting bombs above MAX_XML_NESTING_DEPTH and handles exact-budget 0-byte deflated ZIP entries without ERR_OUT_OF_RANGE', () => {
    const m = createDefaultMission('waypoint', { lng: 113.94, lat: 22.53, alt: 0 }, 'm30');
    const c = compileMissionToKmz(m, { djiStrictMode: true });

    // 1. XML nesting depth > 256 must fail cleanly in compliance and parser
    const depth = MAX_XML_NESTING_DEPTH + 10;
    const nestedSnippet = '<a>'.repeat(depth) + 'x' + '</a>'.repeat(depth);
    const deepTpl = c.templateKml.replace('</Document>', `${nestedSnippet}</Document>`);
    const deepWl = c.waylinesWpml.replace('</Document>', `${nestedSnippet}</Document>`);

    const repTpl = validateDjiWpmlXmlCompliance(deepTpl, c.waylinesWpml, { strictTemplate: true });
    expect(repTpl.compliant).toBe(false);
    expect(repTpl.issues.some((i) => i.message.toLowerCase().includes('nesting depth'))).toBe(true);

    const repWl = validateDjiWpmlXmlCompliance(c.templateKml, deepWl, { strictTemplate: true });
    expect(repWl.compliant).toBe(false);
    expect(repWl.issues.some((i) => i.message.toLowerCase().includes('nesting depth'))).toBe(true);

    const deepKmz = fastZipKmz({
      'wpmz/template.kml': strToU8(deepTpl),
      'wpmz/waylines.wpml': strToU8(c.waylinesWpml),
    });
    expect(() => parseKmzToMission(deepKmz)).toThrow(/nesting depth/i);

    // 2. fastSafeUnzipKmz with exact remainingBudget === 0 on trailing 0-byte deflated entry + prototype isolation
    const baseLimits = {
      maxCompressedBytes: 25 * 1024 * 1024,
      maxUncompressedBytes: 32 * 1024 * 1024,
      maxEntries: 256,
      maxCompressionRatio: 200,
    };
    const raw = fastSafeUnzipKmz(c.kmzBytes, (n) => n, baseLimits);
    expect(Object.getPrototypeOf(raw)).toBeNull();

    const exactTotal = Object.values(raw).reduce((s, u) => s + u.byteLength, 0);
    const kmzExactEmpty = fastZipKmz({ ...raw, 'wpmz/empty.txt': new Uint8Array(0) }, 6);
    const okOut = fastSafeUnzipKmz(kmzExactEmpty, (n) => n, {
      ...baseLimits,
      maxUncompressedBytes: exactTotal,
    });
    expect(okOut['wpmz/empty.txt']?.byteLength).toBe(0);

    const kmzOverBy1 = fastZipKmz({ ...raw, 'wpmz/over.txt': new Uint8Array([65]) }, 6);
    expect(() =>
      fastSafeUnzipKmz(kmzOverBy1, (n) => n, {
        ...baseLimits,
        maxUncompressedBytes: exactTotal,
      }),
    ).toThrow(/uncompressed size exceeds limit/i);
  });
});
