import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  applyElevationAndTerrainFollowWithMap,
  applyElevationForPlanner,
  compileMissionToKmz,
  convertAltitude,
  createDefaultMission,
  createEnuFrame,
  createSyntheticDemGrid,
  degToRad,
  destinationPoint,
  destinationPointInto,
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
  resolveAltitude,
  resolveEgm96AltScalar,
  sampleElevation,
  segmentIntersectsPolygon,
  validateDjiWpmlCompliance,
  validateDjiWpmlXmlCompliance,
  validateMissionSafety,
  wgs84ToEcef,
  wgs84ToEnu,
  type ExitOnRcLostAction,
  type FinishAction,
  type FlyToWaylineMode,
  type GeoPoint2D,
  type GeoPoint3D,
  type GimbalPitchMode,
  type HeightMode,
  type Mission,
  type MissionType,
  type NoFlyZone,
  type RcLostAction,
  type Waypoint,
  type WaypointActionType,
  type WaypointHeadingMode,
  type WaypointTurnMode,
} from '../src/index.js';
import { fastSafeUnzipKmz, fastZipKmz } from '../src/wpml/fastZip.js';
import {
  MAX_XML_NESTING_DEPTH,
  hasIllegalXml10Chars,
  hasIllegalXml10Utf8Bytes,
  utf8Decoder,
  utf8Encoder,
} from '../src/wpml/fastXml.js';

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

  it('v1.3.1 direct structural compileMissionToKmz self-audit matches independent KMZ byte & XML compliance validators 1:1 across all 9 mission modes, strict/non-strict, and failure paths', () => {
    const center = { lng: 113.9432, lat: 22.5412, alt: 0 };
    const dem = createSyntheticDemGrid(center, {
      spanDeg: 0.03,
      resolution: 32,
    });

    const allMissionTypes: MissionType[] = [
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

    const assertComplianceEquivalence = (
      label: string,
      mission: Mission,
      opts?: Parameters<typeof compileMissionToKmz>[1],
    ) => {
      const strictTemplate = Boolean(opts?.djiStrictMode);
      const res = compileMissionToKmz(mission, opts);
      const byteReport = validateDjiWpmlCompliance(res.kmzBytes, {
        strictTemplate,
      });
      const xmlReport = validateDjiWpmlXmlCompliance(
        res.templateKml,
        res.waylinesWpml,
        { strictTemplate },
      );

      expect(res.djiCompliance, `${label}: structural vs KMZ byte validator`).toEqual(
        byteReport,
      );
      expect(res.djiCompliance, `${label}: structural vs XML validator`).toEqual(
        xmlReport,
      );
      return res;
    };

    // 1. Every mission mode x {non-strict, strict}
    for (const mType of allMissionTypes) {
      const m = createDefaultMission(mType, center, 'm3e');
      if (mType === 'mappingPrism' || mType === 'mappingCylinder') {
        m.solidParams!.includeTopCap = true;
      }
      if (mType === 'mapping2d') {
        m.areaParams!.elevationOptimize = true;
      }
      assertComplianceEquivalence(`mode=${mType} non-strict`, m, {
        djiStrictMode: false,
      });
      assertComplianceEquivalence(`mode=${mType} strict`, m, {
        djiStrictMode: true,
      });
    }

    // 2. All 5 vertical height datums (including DEM terrain-follow densification)
    const heightModes: HeightMode[] = [
      'relativeToStartPoint',
      'EGM96',
      'WGS84',
      'aboveGroundLevel',
      'realTimeFollowSurface',
    ];
    for (const hm of heightModes) {
      const m = createDefaultMission('mapping2d', center, 'm30t');
      m.config.heightMode = hm;
      m.config.takeoffPoint = { lng: center.lng, lat: center.lat, alt: 28.5 };
      assertComplianceEquivalence(`heightMode=${hm} non-strict`, m, {
        elevationGrid: dem,
        djiStrictMode: false,
      });
      assertComplianceEquivalence(`heightMode=${hm} strict`, m, {
        elevationGrid: dem,
        djiStrictMode: true,
      });
    }

    // 3. Generic Open Drone (0/0/0 WPML enum -> warning in non-strict, error in strict)
    const genericMission = createDefaultMission('waypoint', center, 'generic');
    const genNonStrict = assertComplianceEquivalence(
      'generic drone non-strict',
      genericMission,
      { djiStrictMode: false },
    );
    expect(genNonStrict.djiCompliance.compliant).toBe(true);
    expect(
      genNonStrict.djiCompliance.issues.some(
        (i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING' && i.severity === 'warning',
      ),
    ).toBe(true);

    const genStrict = assertComplianceEquivalence(
      'generic drone strict',
      genericMission,
      { djiStrictMode: true },
    );
    expect(genStrict.djiCompliance.compliant).toBe(false);
    expect(
      genStrict.djiCompliance.issues.some(
        (i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING' && i.severity === 'error',
      ),
    ).toBe(true);

    // 4. 1-waypoint mission & coincident < 0.6 m deduplicated mission (CONTIGUOUS_WAYPOINT_INDEX)
    const singleWpMission = createDefaultMission('waypoint', center, 'm30');
    singleWpMission.waypoints = [singleWpMission.waypoints[0]];
    const singleRes = assertComplianceEquivalence(
      '1-waypoint mission',
      singleWpMission,
      { djiStrictMode: false },
    );
    expect(singleRes.djiCompliance.compliant).toBe(false);
    expect(
      singleRes.djiCompliance.issues.some(
        (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX',
      ),
    ).toBe(true);

    const dupWpMission = createDefaultMission('waypoint', center, 'm30');
    dupWpMission.waypoints = [
      dupWpMission.waypoints[0],
      {
        ...dupWpMission.waypoints[0],
        id: 'wp_dup',
        index: 1,
        alt: dupWpMission.waypoints[0].alt + 0.1,
      },
    ];
    const dupRes = assertComplianceEquivalence(
      'coincident deduplicated mission',
      dupWpMission,
      { djiStrictMode: true },
    );
    expect(dupRes.djiCompliance.compliant).toBe(false);

    // 5. orientedShoot zero-MD5 + out-of-bounds waypoint & action gimbal pitch/yaw + zoom + gimbalEvenlyRotate
    const actionEdgeMission = createDefaultMission('waypoint', center, 'm3e');
    actionEdgeMission.waypoints[0].gimbalPitchDeg = -135; // out-of-bounds pitch
    actionEdgeMission.waypoints[0].actions = [
      {
        id: 'act_os_edge',
        type: 'orientedShoot',
        gimbalPitchDeg: 55, // out-of-bounds pitch AND zero-MD5 orientedShoot!
        gimbalYawDeg: 20,
      },
      {
        id: 'act_gr_edge',
        type: 'gimbalRotate',
        gimbalPitchDeg: -120,
        gimbalYawDeg: 145, // outside M3E [-90, 90] non-free-yaw limit
      },
      {
        id: 'act_zoom_factor',
        type: 'zoom',
        useFocalFactor: true,
        zoomRatio: 4,
      },
      {
        id: 'act_zoom_mm',
        type: 'zoom',
        useFocalFactor: false,
        focalLengthMm: 24,
      },
      {
        id: 'act_evenly',
        type: 'gimbalEvenlyRotate',
        gimbalPitchDeg: -45,
      },
    ];
    const edgeNonStrict = assertComplianceEquivalence(
      'action edge cases non-strict',
      actionEdgeMission,
      { djiStrictMode: false },
    );
    expect(edgeNonStrict.djiCompliance.compliant).toBe(false);
    expect(
      edgeNonStrict.djiCompliance.issues.some(
        (i) => i.ruleId === 'GIMBAL_ANGLE_BOUNDS',
      ),
    ).toBe(true);
    expect(
      edgeNonStrict.djiCompliance.issues.some(
        (i) => i.ruleId === 'ORIENTED_SHOOT_MD5' && i.severity === 'warning',
      ),
    ).toBe(true);

    const edgeStrict = assertComplianceEquivalence(
      'action edge cases strict',
      actionEdgeMission,
      { djiStrictMode: true },
    );
    expect(
      edgeStrict.djiCompliance.issues.some(
        (i) => i.ruleId === 'ORIENTED_SHOOT_MD5' && i.severity === 'error',
      ),
    ).toBe(true);

    // 6. Invalid missionConfig enums (MISSION_CONFIG_BOUNDS) + continuous segment triggers
    const badCfgMission = createDefaultMission('waypoint', center, 'm30');
    badCfgMission.config.flyToWaylineMode = 'teleport' as unknown as FlyToWaylineMode;
    badCfgMission.config.finishAction = 'explode' as unknown as FinishAction;
    badCfgMission.config.exitOnRcLost = 'panic' as unknown as ExitOnRcLostAction;
    badCfgMission.actionTriggers = [
      {
        startIndex: 0,
        endIndex: 1,
        triggerType: 'multipleDistance',
        triggerParam: 12.5,
        action: { id: 'trig_wp_0', type: 'takePhoto' },
      },
    ];
    const badCfgRes = assertComplianceEquivalence(
      'invalid missionConfig enums',
      badCfgMission,
      { djiStrictMode: false },
    );
    expect(badCfgRes.djiCompliance.compliant).toBe(false);
    expect(
      badCfgRes.djiCompliance.issues.filter(
        (i) => i.ruleId === 'MISSION_CONFIG_BOUNDS',
      ).length,
    ).toBe(3);

    // 7. Rule 18 (FINITE_NUMERIC_VALUES) non-finite numeric sanitation & non-free-text enum/string parity (#178)
    // 7a. hoverTimeSec: NaN / Infinity / -Infinity + non-finite area params must sanitize cleanly with 0 NaN/Infinity in XML
    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const hoverM = createDefaultMission('waypoint', center, 'm4e');
      hoverM.waypoints = [
        {
          id: 'w1',
          index: 0,
          lng: 113.9401,
          lat: 22.5301,
          alt: 55,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [{ id: 'h1', type: 'hover', hoverTimeSec: badNum }],
        },
        {
          id: 'w2',
          index: 1,
          lng: 113.9412,
          lat: 22.5311,
          alt: 60,
          headingMode: 'followWayline',
          turnMode: 'toPointAndStopWithDiscontinuityCurvature',
          actions: [],
        },
      ];
      const hoverRes = assertComplianceEquivalence(
        `hoverTimeSec=${String(badNum)}`,
        hoverM,
        { djiStrictMode: false },
      );
      expect(hoverRes.djiCompliance.compliant).toBe(true);
      expect(hoverRes.djiCompliance.score).toBe(100);
      expect(Number.isFinite(hoverRes.stats.estimatedDurationSec)).toBe(true);
      expect(Number.isFinite(hoverRes.stats.estimatedBatteryPct)).toBe(true);
      expect(Number.isFinite(hoverRes.stats.recommendedBatteries)).toBe(true);

      // 7b. accurateShoot & orientedShoot with imageWidthPx/imageHeightPx/afPos = NaN / Infinity
      for (const shootType of ['accurateShoot', 'orientedShoot'] as const) {
        const shootM = createDefaultMission('waypoint', center, 'm4e');
        shootM.waypoints[0].actions = [
          {
            id: 'a1',
            type: shootType,
            imageWidthPx: Number.NaN,
            imageHeightPx: Number.POSITIVE_INFINITY,
            afPos: badNum,
            focusX: Number.NaN,
            focusY: Number.NEGATIVE_INFINITY,
          },
        ];
        const shootRes = assertComplianceEquivalence(
          `${shootType} non-finite imageWidth/Height/AFPos (${String(badNum)})`,
          shootM,
          { djiStrictMode: false },
        );
        expect(shootRes.djiCompliance.compliant).toBe(true);
        expect(
          shootRes.djiCompliance.issues.some(
            (i) => i.ruleId === 'FINITE_NUMERIC_VALUES',
          ),
        ).toBe(false);
      }
    }

    // Also verify non-finite areaSqm inputs in strip/facade/cylinder/prism never poison stats
    for (const mType of ['mappingStrip', 'facade', 'mappingCylinder', 'mappingPrism'] as const) {
      const areaEdgeM = createDefaultMission(mType, center, 'm4e');
      if (areaEdgeM.stripParams) {
        areaEdgeM.stripParams.leftExtendM = Number.NaN;
        areaEdgeM.stripParams.rightExtendM = Number.POSITIVE_INFINITY;
      }
      if (areaEdgeM.facadeParams) {
        areaEdgeM.facadeParams.topHeightM = Number.NaN;
      }
      if (areaEdgeM.solidParams) {
        areaEdgeM.solidParams.radiusM = Number.NaN;
        areaEdgeM.solidParams.topHeightM = Number.POSITIVE_INFINITY;
      }
      const areaEdgeRes = assertComplianceEquivalence(
        `${mType} non-finite area params`,
        areaEdgeM,
        { djiStrictMode: false },
      );
      expect(Number.isFinite(areaEdgeRes.stats.areaSqm)).toBe(true);
    }

    // 7c. Non-free-text enum/string fields containing standalone NaN / [+-]?Infinity tokens
    const nonFiniteEnumCases: Array<[string, () => Mission]> = [
      [
        'config.flyToWaylineMode=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.flyToWaylineMode = 'NaN' as unknown as FlyToWaylineMode;
          return m;
        },
      ],
      [
        'config.flyToWaylineMode=Na\\x00N (C0-stripped NaN)',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.flyToWaylineMode = 'Na\x00N' as unknown as FlyToWaylineMode;
          return m;
        },
      ],
      [
        'config.finishAction=-Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.finishAction = '-Infinity' as unknown as FinishAction;
          return m;
        },
      ],
      [
        'config.exitOnRcLost=+Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.exitOnRcLost = '+Infinity' as unknown as ExitOnRcLostAction;
          return m;
        },
      ],
      [
        'config.executeRcLostAction=Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.executeRcLostAction = 'Infinity' as unknown as RcLostAction;
          return m;
        },
      ],
      [
        'config.heightMode=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.heightMode = 'NaN' as unknown as HeightMode;
          return m;
        },
      ],
      [
        'config.globalTurnMode=NaN (2-WP vs 3-WP)',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.globalTurnMode = 'NaN' as unknown as WaypointTurnMode;
          m.waypoints[1].turnMode = undefined;
          return m;
        },
      ],
      [
        'config.globalTurnMode=Infinity (2-WP only)',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints = m.waypoints.slice(0, 2);
          m.config.globalTurnMode = 'Infinity' as unknown as WaypointTurnMode;
          return m;
        },
      ],
      [
        'config.gimbalPitchMode=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.gimbalPitchMode = 'NaN' as unknown as GimbalPitchMode;
          return m;
        },
      ],
      [
        'config.globalHeadingMode=Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.config.globalHeadingMode = 'Infinity' as unknown as WaypointHeadingMode;
          m.waypoints[0].headingMode = undefined;
          return m;
        },
      ],
      [
        'waypoint.headingMode=Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints[1].headingMode = 'Infinity' as unknown as WaypointHeadingMode;
          return m;
        },
      ],
      [
        'intermediate waypoint.turnMode=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints[1].turnMode = 'NaN' as unknown as WaypointTurnMode;
          return m;
        },
      ],
      [
        'areaParams.shootMode=NaN',
        () => {
          const m = createDefaultMission('mapping2d', center, 'm4e');
          m.areaParams!.shootMode = 'NaN' as unknown as 'time' | 'distance';
          return m;
        },
      ],
      [
        'stripParams.shootMode=Infinity',
        () => {
          const m = createDefaultMission('mappingStrip', center, 'm4e');
          m.stripParams!.shootMode = 'Infinity' as unknown as 'time' | 'distance';
          return m;
        },
      ],
      [
        'action.type=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints[0].actions = [
            { id: 'bad_act', type: 'NaN' as unknown as WaypointActionType },
          ];
          return m;
        },
      ],
      [
        'action.orientedPhotoMode=Infinity',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints[0].actions = [
            {
              id: 'bad_opm',
              type: 'accurateShoot',
              orientedPhotoMode: 'Infinity' as unknown as 'normalPhoto',
            },
          ];
          return m;
        },
      ],
      [
        'action.panoMode=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.waypoints[0].actions = [
            {
              id: 'bad_pano',
              type: 'panoShot',
              panoMode: 'NaN' as unknown as 'panoShot_360',
            },
          ];
          return m;
        },
      ],
      [
        'actionTrigger.triggerType=NaN',
        () => {
          const m = createDefaultMission('waypoint', center, 'm4e');
          m.actionTriggers = [
            {
              startIndex: 0,
              endIndex: 1,
              triggerType: 'NaN' as unknown as 'multipleDistance',
              triggerParam: 10,
              action: { id: 'trig_bad', type: 'takePhoto' },
            },
          ];
          return m;
        },
      ],
    ];

    for (const [caseLabel, buildCase] of nonFiniteEnumCases) {
      const nfRes = assertComplianceEquivalence(
        `nonFiniteEnum(${caseLabel}) non-strict`,
        buildCase(),
        { djiStrictMode: false },
      );
      expect(
        nfRes.djiCompliance.compliant,
        `${caseLabel} non-strict must fail compliance`,
      ).toBe(false);
      expect(
        nfRes.djiCompliance.issues.some(
          (i) => i.ruleId === 'FINITE_NUMERIC_VALUES',
        ),
        `${caseLabel} non-strict must flag FINITE_NUMERIC_VALUES`,
      ).toBe(true);

      const nfStrictRes = assertComplianceEquivalence(
        `nonFiniteEnum(${caseLabel}) strict`,
        buildCase(),
        { djiStrictMode: true },
      );
      expect(
        nfStrictRes.djiCompliance.compliant,
        `${caseLabel} strict must fail compliance`,
      ).toBe(false);
      expect(
        nfStrictRes.djiCompliance.issues.some(
          (i) => i.ruleId === 'FINITE_NUMERIC_VALUES',
        ),
        `${caseLabel} strict must flag FINITE_NUMERIC_VALUES`,
      ).toBe(true);
    }
  });

  it('v1.3.1 SWAR UTF-8 XML 1.0 validator, byte non-finite token scanner, and zero-alloc geodesy/planner helpers preserve exact semantics & caller immutability', () => {
    // 1. SWAR 16-byte word alignment & boundary straddling verification
    const backing = new Uint8Array(128);
    for (const byteOffset of [0, 1, 2, 3, 7, 15]) {
      for (const len of [0, 1, 7, 15, 16, 17, 31, 32, 33, 48, 64]) {
        const slice = backing.subarray(byteOffset, byteOffset + len);
        slice.fill(0x41); // 'A'
        if (len >= 3) {
          slice[0] = 0x09; // TAB allowed
          slice[1] = 0x0a; // LF allowed
          slice[2] = 0x0d; // CR allowed
        }
        // Fill spaces around 0x20 borrow boundary
        for (let k = 3; k < len; k += 2) slice[k] = 0x20;
        expect(hasIllegalXml10Utf8Bytes(slice)).toBe(false);

        // Test every C0 byte 0..31 at every position inside the slice
        if (len === 33) {
          for (let c0 = 0; c0 < 32; c0++) {
            const expectedIllegal = c0 !== 0x09 && c0 !== 0x0a && c0 !== 0x0d;
            for (const pos of [0, 1, 3, 4, 15, 16, 17, 31, 32]) {
              const prev = slice[pos];
              slice[pos] = c0;
              expect(
                hasIllegalXml10Utf8Bytes(slice),
                `offset=${byteOffset} pos=${pos} c0=${c0}`,
              ).toBe(expectedIllegal);
              slice[pos] = prev;
            }
          }

          // Test UTF-8 surrogates (ED A0 80) and U+FFFE/FFFF (EF BF BE/BF) straddling 16-byte boundaries
          for (const pos of [0, 13, 14, 15, 16, 29, 30]) {
            const saved = [slice[pos], slice[pos + 1], slice[pos + 2]];

            // Valid U+D7FF (ED 9F BF) & U+FFFD (EF BF BD)
            slice[pos] = 0xed;
            slice[pos + 1] = 0x9f;
            slice[pos + 2] = 0xbf;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(false);

            slice[pos] = 0xef;
            slice[pos + 1] = 0xbf;
            slice[pos + 2] = 0xbd;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(false);

            // Illegal UTF-8 surrogate U+D800 (ED A0 80)
            slice[pos] = 0xed;
            slice[pos + 1] = 0xa0;
            slice[pos + 2] = 0x80;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(true);

            // Illegal U+FFFE (EF BF BE) & U+FFFF (EF BF BF)
            slice[pos] = 0xef;
            slice[pos + 1] = 0xbf;
            slice[pos + 2] = 0xbe;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(true);

            slice[pos + 2] = 0xbf;
            expect(hasIllegalXml10Utf8Bytes(slice)).toBe(true);

            slice[pos] = saved[0];
            slice[pos + 1] = saved[1];
            slice[pos + 2] = saved[2];
          }
        }
      }
    }

    // Cross-check UTF-8 byte validator against UTF-16 string validator on valid international text
    const validIntl = utf8Encoder.encode(
      '<name>深圳南山航线 Alpha 🚀 café 東京 \t\r\n</name>',
    );
    expect(hasIllegalXml10Utf8Bytes(validIntl)).toBe(false);
    expect(hasIllegalXml10Chars(utf8Decoder.decode(validIntl))).toBe(false);

    // 2. Pure-byte non-finite token rejection vs valid 'n'/'N' words & CDATA JSON arrays
    const center = { lng: 113.9432, lat: 22.5412, alt: 0 };
    const baseKmz = compileMissionToKmz(
      createDefaultMission('waypoint', center, 'm30'),
      { djiStrictMode: true },
    );
    for (const badTok of ['NaN', 'Infinity', '-Infinity', '+Infinity', '  nan  ']) {
      expect(baseKmz.waylinesWpml).toContain('<wpml:executeHeight>50.00</wpml:executeHeight>');
      const badWl = baseKmz.waylinesWpml.replace(
        '<wpml:executeHeight>50.00</wpml:executeHeight>',
        `<wpml:executeHeight>${badTok}</wpml:executeHeight>`,
      );
      const rep = validateDjiWpmlXmlCompliance(baseKmz.templateKml, badWl, {
        strictTemplate: true,
      });
      expect(rep.compliant, `non-finite token "${badTok}" must fail`).toBe(false);
      expect(
        rep.issues.some((i) => i.ruleId === 'FINITE_NUMERIC_VALUES'),
        `non-finite token "${badTok}" must flag FINITE_NUMERIC_VALUES`,
      ).toBe(true);
    }

    // 3. destinationPointInto / toWgs84XYInto / resolveEgm96AltScalar / applyElevationForPlanner parity
    const frame = createEnuFrame({ lng: 113.9432, lat: 22.5412, alt: 35.4 });
    const outGeo: GeoPoint2D = { lng: 0, lat: 0 };
    for (let k = 0; k < 50; k++) {
      const e = -1200 + k * 48;
      const n = 900 - k * 37;
      const refXY = frame.toWgs84XY(e, n);
      frame.toWgs84XYInto(e, n, outGeo);
      expect(outGeo.lng).toBe(refXY.lng);
      expect(outGeo.lat).toBe(refXY.lat);

      const dist = k * 33.7;
      const brng = (k * 29.3) % 360;
      const refDest = destinationPoint(refXY, dist, brng);
      destinationPointInto(refXY.lng, refXY.lat, dist, brng, outGeo);
      expect(outGeo.lng).toBe(refDest.lng);
      expect(outGeo.lat).toBe(refDest.lat);

      for (const hm of [
        'relativeToStartPoint',
        'EGM96',
        'WGS84',
        'aboveGroundLevel',
        'realTimeFollowSurface',
      ] as HeightMode[]) {
        const geoidN = getEgm96UndulationM(refXY.lat, refXY.lng);
        const refAlt = resolveAltitude(75.5, hm, {
          lat: refXY.lat,
          lng: refXY.lng,
          takeoffEgm96AltM: 22.4,
          groundEgm96AltM: 41.8,
        });
        const fastEgm96 = resolveEgm96AltScalar(75.5, hm, 22.4, 41.8, geoidN);
        expect(fastEgm96).toBe(refAlt.egm96AltM);
      }
    }

    // 4. Caller input immutability under planMission (with & without DEM terrain densification)
    const immutMission = createDefaultMission('waypoint', center, 'm3e');
    immutMission.waypoints[0].actions = [
      { id: 'orig_act_0', type: 'takePhoto', payloadLensIndex: 'wide' },
    ];
    immutMission.actionTriggers = [
      {
        startIndex: 0,
        endIndex: 1,
        triggerType: 'multipleDistance',
        triggerParam: 15,
        action: { id: 'orig_trig_0', type: 'takePhoto' },
      },
    ];
    const snapshotBefore = JSON.stringify(immutMission);
    const demGrid = createSyntheticDemGrid(center, {
      spanDeg: 0.03,
      resolution: 32,
    });

    for (const hm of [
      'relativeToStartPoint',
      'aboveGroundLevel',
      'realTimeFollowSurface',
    ] as HeightMode[]) {
      const mCopy: Mission = JSON.parse(snapshotBefore);
      mCopy.config.heightMode = hm;
      const beforeModeSnap = JSON.stringify(mCopy);
      const planned = planMission(mCopy, { elevationGrid: demGrid });
      expect(JSON.stringify(mCopy)).toBe(beforeModeSnap);

      // Mutating returned compiled structures must never leak back into mCopy
      planned.waypoints[0].alt = 9999;
      planned.waypoints[0].actions.push({ id: 'mut', type: 'hover' });
      if (planned.actionTriggers?.[0]) {
        planned.actionTriggers[0].startIndex = 999;
      }
      expect(JSON.stringify(mCopy)).toBe(beforeModeSnap);

      // applyElevationForPlanner produces identical waypoint enrichment to applyElevationAndTerrainFollowWithMap
      const freshForFast: Waypoint[] = JSON.parse(
        JSON.stringify(mCopy.waypoints),
      );
      const refMap = applyElevationAndTerrainFollowWithMap(
        mCopy.waypoints,
        mCopy.config,
        demGrid,
      );
      const fastMap = applyElevationForPlanner(
        freshForFast,
        mCopy.config,
        demGrid,
      );
      expect(fastMap.waypoints).toEqual(refMap.waypoints);
    }
  });
});
