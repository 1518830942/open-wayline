import zlib from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEMO_CENTER, MAX_PLANNED_WAYPOINTS, bufferPolygonEnu, buildTemplateKml,
  buildWaylinesWpml, compileMissionToKmz, computeFlightStats, createDefaultMission,
  createSyntheticDemGrid, encodeRawGeoTiffDem, enuToWgs84, getDroneProfile,
  getEgm96UndulationM, haversineDistanceM, isClockwise, parseGeoTiffDem,
  parseKmzToMission, parseRawGeoTiffFallback, planMission, pointInPolygon,
  polygonSignedAreaEnu, sampleElevation, segmentIntersectsPolygon, segmentsIntersect,
  validateDjiWpmlCompliance, wgs84ToEnu, type ElevationGrid, type MissionType,
} from '../src/index.js';
import { decodeXmlEntities, utf8Encoder } from '../src/wpml/fastXml.js';
import { findStrictWpmlEntry, safeUnzipKmz } from '../src/wpml/parser.js';
import {
  ALL_MISSION_TYPES, CENTER, ORIGIN, enuPoly, enuRect, expectCompliant,
  expectTags, geoRect, hasCode, hasRule, kmlDoc, mkKmz, mkNfz, mkWp, stripExt, stripKmzExt,
} from './_helpers.js';

describe('Pre-Release Security & Protocol Hardening Regressions (C-01..C-14 + UX-04)', () => {
  it('C-01: rejects ZIP bombs, excessive entry counts, path traversal, malformed XML, and handles invalid dates', () => {
    expect(() => parseKmzToMission(mkKmz('<kml><Document/></kml>', undefined, { 'wpmz/pad.bin': new Uint8Array(4 * 1024 * 1024) }, 9))).toThrow(/ZIP bomb|uncompressed size/i);
    const many: Record<string, Uint8Array> = { 'wpmz/template.kml': strToU8('<kml><Document/></kml>') };
    for (let i = 0; i < 300; i++) many[`wpmz/f_${i}.txt`] = strToU8('x');
    expect(() => parseKmzToMission(zipSync(many))).toThrow(/entry count/i);
    expect(() => parseKmzToMission(zipSync({ '../../etc/template.kml': strToU8('<kml><Document/></kml>') }))).toThrow(/path traversal/i);
    expect(() => parseKmzToMission(mkKmz('<kml><Document><Folder><Placemark><Point><coordinates>113.9,22.5'))).toThrow(/Malformed XML/i);

    const hugeTimeKmz = mkKmz(kmlDoc(
      `<wpml:createTime>99999999999999999999</wpml:createTime><Folder><wpml:templateType>waypoint</wpml:templateType>` +
      `<Placemark><Point><coordinates>113.9432,22.5412</coordinates></Point><wpml:index>0</wpml:index><wpml:height>50</wpml:height></Placemark></Folder>`,
    ));
    expect(Number.isFinite(Date.parse(parseKmzToMission(hugeTimeKmz).mission.createdAt))).toBe(true);
  });

  it('C-02: prevents GeoTIFF OOM/OOB, normalizes negative pixelScale, preserves GDAL_NODATA, and handles zero-span bbox', async () => {
    const mkHdr = (size: number, ifdOff: number) => {
      const buf = new ArrayBuffer(size);
      const v = new DataView(buf);
      v.setUint16(0, 0x4949, false); v.setUint16(2, 42, true); v.setUint32(4, ifdOff, true);
      return { buf, v };
    };
    const { buf: tiny, v: view } = mkHdr(256, 8);
    view.setUint16(8, 4, true);
    [[256, 4, 50000], [257, 4, 50000], [258, 3, 32], [259, 3, 1]].forEach(([tag, type, val], i) => {
      const off = 10 + i * 12;
      view.setUint16(off, tag, true); view.setUint16(off + 2, type, true);
      view.setUint32(off + 4, 1, true); view.setUint32(off + 8, val, true);
    });
    expect(() => parseRawGeoTiffFallback(tiny)).toThrow(/exceed limit/i);
    await expect(parseGeoTiffDem(tiny)).rejects.toThrow(/exceed limit|Invalid GeoTIFF/i);
    expect(() => parseRawGeoTiffFallback(mkHdr(16, 999999).buf)).toThrow(/out-of-bounds/i);

    const noDataGrid: ElevationGrid = {
      width: 4, height: 4, bbox: [113.94, 22.54, 113.95, 22.55],
      data: new Float32Array([-9999, ...Array(15).fill(50)]), noDataValue: -9999, verticalDatum: 'EGM96',
    };
    const encoded = encodeRawGeoTiffDem(noDataGrid);
    const parsedGeo = await parseGeoTiffDem(encoded);
    expect([parsedGeo.noDataValue, parseRawGeoTiffFallback(encoded.buffer as ArrayBuffer).noDataValue]).toEqual([-9999, -9999]);
    expect(sampleElevation(parsedGeo, 113.941, 22.549)).toBeCloseTo(50, 2);

    const flippedBytes = encoded.slice();
    const fView = new DataView(flippedBytes.buffer);
    const scaleOff = fView.getUint32(10 + 10 * 12 + 8, true);
    fView.setFloat64(scaleOff + 8, -fView.getFloat64(scaleOff + 8, true), true);
    const flipped = parseRawGeoTiffFallback(flippedBytes.buffer);
    expect(flipped.bbox[1]).toBeLessThan(flipped.bbox[3]);
    expect(sampleElevation(flipped, (flipped.bbox[0] + flipped.bbox[2]) / 2, (flipped.bbox[1] + flipped.bbox[3]) / 2)).toBeCloseTo(50, 1);

    const singlePixel: ElevationGrid = { width: 1, height: 1, bbox: [113.94, 22.54, 113.94, 22.54], data: new Float32Array([42.5]) };
    expect(sampleElevation(singlePixel, 113.94, 22.54)).toBeCloseTo(42.5, 3);
  });

  it('C-03: detects mountain collision on a 307+ waypoint mission beyond 300 chart samples', () => {
    const dem = createSyntheticDemGrid(CENTER, { spanDeg: 0.03, resolution: 64, baseElevationM: 10, hillHeightM: 155 });
    const m = createDefaultMission('waypoint', CENTER);
    Object.assign(m.config, { heightMode: 'EGM96', takeoffPoint: { ...CENTER, alt: 10 } });
    m.waypoints = Array.from({ length: 305 }, (_, i) => {
      const p = enuToWgs84({ east: -800 + i * 2, north: -900, up: 0 }, ORIGIN);
      return mkWp(i, p.lng, p.lat, 80, { id: `v_${i}`, speedMs: 8 });
    });
    const [wStart, wEnd] = [enuToWgs84({ east: -700, north: 0, up: 0 }, ORIGIN), enuToWgs84({ east: 900, north: 0, up: 0 }, ORIGIN)];
    m.waypoints.push(mkWp(305, wStart.lng, wStart.lat, 80, { id: 'peak_a', speedMs: 8 }), mkWp(306, wEnd.lng, wEnd.lat, 80, { id: 'peak_b', speedMs: 8 }));
    const compiled = planMission(m, { elevationGrid: dem });
    expect(compiled.stats.minAglM).toBeLessThan(0);
    expect([compiled.safety.passed, compiled.safety.domainStatus.TERRAIN_CLEARANCE, hasCode(compiled.safety, 'TERRAIN_COLLISION_RISK')])
      .toEqual([false, 'error', true]);
  });

  it('C-04: imports external DJI KMZ without double geoid or double ground shift', () => {
    const mkExtKmz = (hm: string, lng: number, lat: number, execH: string) => mkKmz(
      kmlDoc(
        `<Folder><wpml:templateType>waypoint</wpml:templateType><wpml:waylineCoordinateSysParam>` +
        `<wpml:coordinateMode>WGS84</wpml:coordinateMode><wpml:heightMode>${hm}</wpml:heightMode></wpml:waylineCoordinateSysParam></Folder>`,
      ),
      kmlDoc(
        `<Folder><wpml:executeHeightMode>WGS84</wpml:executeHeightMode><Placemark><Point><coordinates>${lng},${lat}</coordinates></Point>` +
        `<wpml:index>0</wpml:index><wpml:executeHeight>${execH}</wpml:executeHeight><wpml:waypointSpeed>8</wpml:waypointSpeed></Placemark></Folder>`,
      ),
    );
    const tokyo = { lng: 139.77, lat: 35.68 };
    const wgsH = 100 + getEgm96UndulationM(tokyo.lat, tokyo.lng);
    const parsedEgm = parseKmzToMission(mkExtKmz('EGM96', tokyo.lng, tokyo.lat, wgsH.toFixed(2)));
    expect(parsedEgm.mission.config.heightMode).toBe('EGM96');
    expect(parsedEgm.mission.waypoints[0].alt).toBeCloseTo(100, 1);
    expect(parsedEgm.compiled.waypoints[0].ellipsoidAlt!).toBeCloseTo(wgsH, 1);

    const parsedAgl = parseKmzToMission(mkExtKmz('aboveGroundLevel', CENTER.lng, CENTER.lat, '567.43'));
    expect(parsedAgl.mission.config.heightMode).toBe('WGS84');
    expect(parsedAgl.compiled.waypoints[0].ellipsoidAlt!).toBeCloseTo(567.43, 1);
    expect(parsedAgl.warnings.length).toBeGreaterThan(0);
  });

  it('C-05: facade inclinationDeg moves backward on positive tilt and outward on negative overhang', () => {
    const baseline = enuPoly([[-20, 0], [20, 0]]);
    const planFacade = (inclinationDeg: number) => {
      const m = createDefaultMission('facade', CENTER);
      m.facadeParams = {
        baseline, standoffDistanceM: 15, side: 'right', bottomHeightM: 10, topHeightM: 50,
        inclinationDeg, frontOverlapPct: 75, sideOverlapPct: 70, scanPattern: 'horizontal', gimbalPitchDeg: 0,
      };
      const res = planMission(m);
      return [wgs84ToEnu(res.waypoints[0], ORIGIN), wgs84ToEnu(res.waypoints.at(-1)!, ORIGIN)] as const;
    };
    const [bBack, tBack] = planFacade(30);
    expect(tBack.north).toBeGreaterThan(bBack.north + 15);
    expect((40 * Math.tan(Math.PI / 6) - tBack.north) * Math.cos(Math.PI / 6)).toBeCloseTo(15, 0);
    const [bOver, tOver] = planFacade(-30);
    expect(tOver.north).toBeLessThan(bOver.north - 15);
    expect(tOver.north).toBeLessThan(-40 * Math.tan(Math.PI / 6) - 15);
  });

  it('C-06: embedded 1-deg NGA EGM96 geoid matches global reference within ~2m and guards NaN', () => {
    expect(getEgm96UndulationM(22.5412, 113.9432)).toBeCloseTo(-3.4, 0);
    expect(getEgm96UndulationM(35.68, 139.77)).toBeGreaterThan(35);
    expect(getEgm96UndulationM(35.68, 139.77)).toBeLessThan(39);
    expect(getEgm96UndulationM(6.93, 79.86)).toBeLessThan(-95);
    expect(getEgm96UndulationM(64.15, -21.94)).toBeGreaterThan(64);
    expect(getEgm96UndulationM(-9.44, 147.18)).toBeGreaterThan(72);
    expect(getEgm96UndulationM(40.71, -74.01)).toBeCloseTo(-32.7, 0);
    expect(getEgm96UndulationM(51.51, -0.13)).toBeCloseTo(46.0, 0);
    expect([getEgm96UndulationM(NaN, 113), getEgm96UndulationM(22.5, Infinity)]).toEqual([0, 0]);
  });

  it('C-07: caps extreme planner inputs, clamps tiny cuttingDistanceM, rejects invalid speeds & out-of-range coords', () => {
    const strip = createDefaultMission('mappingStrip', CENTER);
    strip.stripParams!.cuttingDistanceM = 0.5;
    const stripRes = planMission(strip);
    expect(stripRes.waypoints.length).toBeLessThan(2000);
    expect(stripRes.warnings.some((w) => /cuttingDistanceM/i.test(w))).toBe(true);

    const huge = createDefaultMission('mapping2d', CENTER);
    Object.assign(huge.areaParams!, { polygon: enuRect(-7500, -7500, 7500, 7500), altitudeM: 10, frontOverlapPct: 95, sideOverlapPct: 95 });
    const hugeRes = planMission(huge);
    expect(hugeRes.waypoints.length).toBeLessThanOrEqual(MAX_PLANNED_WAYPOINTS);
    expect(hugeRes.warnings.some((w) => /truncated/i.test(w))).toBe(true);

    const negFacade = createDefaultMission('facade', CENTER);
    negFacade.config.globalSpeedMs = -5;
    const negRes = planMission(negFacade);
    expect(negRes.waypoints[0].speedMs).toBeGreaterThanOrEqual(0.5);
    expect([negRes.safety.passed, hasCode(negRes.safety, 'INVALID_FLIGHT_SPEED')]).toEqual([false, true]);

    const badCoord = createDefaultMission('waypoint', CENTER);
    Object.assign(badCoord.waypoints[0], { lat: 999, lng: -999, alt: NaN });
    const badPlan = planMission(badCoord);
    expect([badPlan.safety.passed, hasCode(badPlan.safety, 'INVALID_COORDINATE')]).toEqual([false, true]);
    expect(() => compileMissionToKmz(badCoord)).toThrow(/invalid coordinates/i);
  });

  it('C-08: emits spec-compliant orientedShoot/gimbalEvenlyRotate/template.kml and parses external DJI KMZ faithfully', () => {
    const m = createDefaultMission('waypoint', CENTER);
    m.name = 'Protocol Fidelity Mission';
    Object.assign(m.waypoints[0], {
      poiPoint: { ...CENTER, alt: 25 }, turnMode: 'coordinateTurn',
      actions: [
        { id: 'act_si_shoot_0', type: 'orientedShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, fileSuffix: '001' },
        { id: 'act_even_0', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 },
      ],
    });
    const kmz = compileMissionToKmz(m);
    expectTags(kmz.waylinesWpml, [
      '<wpml:orientedFilePath>', '<wpml:orientedFileMD5>', '<wpml:orientedFileSize>',
      '<wpml:actionTriggerType>betweenAdjacentPoints</wpml:actionTriggerType>',
      '<wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>', '<wpml:actionGroupEndIndex>1</wpml:actionGroupEndIndex>',
    ]);
    expect(kmz.waylinesWpml).toMatch(/<wpml:actionUUID>[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}<\/wpml:actionUUID>/);
    expectTags(kmz.templateKml, ['<wpml:globalWaypointTurnMode>', '<wpml:waypointPoiPoint>', '<name>Protocol Fidelity Mission</name>']);

    const parsed = parseKmzToMission(stripKmzExt(kmz));
    expect(parsed.mission.name).toBe('Protocol Fidelity Mission');
    expect(parsed.mission.waypoints[0].poiPoint).toBeDefined();
    expect(parsed.mission.waypoints[0].actions[0].fileSuffix).toBe('001');
    expect(parseKmzToMission(stripKmzExt(compileMissionToKmz(createDefaultMission('targetDetection', CENTER)))).mission.patrolParams?.route).toHaveLength(5);

    const facadeExtKmz = mkKmz(kmlDoc(
      `<Folder><wpml:templateType>mapping2d</wpml:templateType><wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>` +
      `<Placemark><LineString><coordinates>113.9430,22.5410,0 113.9436,22.5410,0</coordinates></LineString></Placemark></Folder>`,
    ));
    expect(parseKmzToMission(facadeExtKmz).mission.type).toBe('facade');
  });

  it('C-10: validates gimbal yaw, exact 3D climbing-leg NFZ span, and useGsd shutter cadence', () => {
    const yawM = createDefaultMission('waypoint', CENTER, 'm3e');
    yawM.waypoints[0].gimbalYawDeg = 180;
    const yawRes = planMission(yawM);
    expect([yawRes.safety.domainStatus.GIMBAL_LIMIT, hasCode(yawRes.safety, 'GIMBAL_YAW_OUT_OF_RANGE')]).toEqual(['error', true]);

    const climb = createDefaultMission('waypoint', CENTER);
    const [pA, pB] = [enuToWgs84({ east: 0, north: 0, up: 0 }, ORIGIN), enuToWgs84({ east: 100, north: 0, up: 0 }, ORIGIN)];
    climb.waypoints = [mkWp(0, pA.lng, pA.lat, 10, { id: 'c0', speedMs: 6 }), mkWp(1, pB.lng, pB.lat, 110, { id: 'c1', speedMs: 6 })];
    expect(planMission(climb, { noFlyZones: [mkNfz('low_nfz', 'Low Tower 0-30m', enuRect(75, -20, 95, 20), { maxAltM: 30 })] }).safety.domainStatus.NFZ_CONFLICT).toBe('pass');

    const gsdArea = createDefaultMission('mapping2d', CENTER, 'm3e');
    Object.assign(gsdArea.areaParams!, { altitudeM: 100, useGsd: true, targetGsdCm: 0.5, frontOverlapPct: 85 });
    gsdArea.config.globalSpeedMs = 10;
    expect(hasCode(planMission(gsdArea).safety, 'SHUTTER_INTERVAL_EXCEEDED')).toBe(true);
  });

  it('C-11, C-12, C-13, C-14, UX-04: prism CW winding, Lhasa EGM96 duration, concave polygon, AGL MSL profile, and O(N) safety speed', () => {
    const cwFoot = enuPoly([[-20, 20], [20, 20], [20, -20], [-20, -20]]);
    expect(isClockwise(cwFoot)).toBe(true);
    const prism = createDefaultMission('mappingPrism', CENTER);
    Object.assign(prism.solidParams!, { footprint: cwFoot, clockwise: true, includeTopCap: false });
    expect(isClockwise(planMission(prism).waypoints.filter((w) => w.passIndex === 0))).toBe(true);

    const lhasa = createDefaultMission('waypoint', { lng: 91.11, lat: 29.65 });
    Object.assign(lhasa.config, { heightMode: 'EGM96', takeoffPoint: { lng: 91.11, lat: 29.65, alt: 3650 } });
    lhasa.waypoints = [mkWp(0, 91.11, 29.65, 3700, { id: 'l0', speedMs: 8 }), mkWp(1, 91.1105, 29.65, 3700, { id: 'l1', speedMs: 8 })];
    expect(planMission(lhasa).stats.estimatedDurationSec).toBeLessThan(80);

    const concave = createDefaultMission('mapping2d', CENTER);
    Object.assign(concave.areaParams!, {
      polygon: enuPoly([[0, 0], [120, 0], [120, 120], [90, 120], [90, 30], [30, 30], [30, 120], [0, 120]]),
      altitudeM: 30, marginM: 0, flightAngleDeg: 90, elevationOptimize: false,
    });
    expect(planMission(concave).waypoints.filter((w) => pointInPolygon(w, enuRect(35, 35, 85, 115)))).toHaveLength(0);

    const dem = createSyntheticDemGrid(CENTER, { spanDeg: 0.01, resolution: 32, baseElevationM: 20, hillHeightM: 50 });
    const aglM = createDefaultMission('mapping3d', CENTER);
    aglM.config.heightMode = 'aboveGroundLevel';
    const profile = planMission(aglM, { elevationGrid: dem }).stats.elevationProfile;
    for (const s of profile) expect(s.flightAltM - s.groundAltM).toBeCloseTo(s.aglM, 1);
    const vals = profile.map((s) => s.flightAltM);
    expect(Math.max(...vals) - Math.min(...vals)).toBeGreaterThan(5);

    const big = createDefaultMission('waypoint', CENTER);
    big.waypoints = Array.from({ length: 2000 }, (_, i) => {
      const p = enuToWgs84({ east: i * 1.5, north: (i % 10) * 5, up: 0 }, ORIGIN);
      return mkWp(i, p.lng, p.lat, 60, { id: `b_${i}`, speedMs: 8 });
    });
    const t0 = performance.now();
    expect(planMission(big).waypoints).toHaveLength(2000);
    expect(performance.now() - t0).toBeLessThan(150);
  });

  it('R1-C01, R1-C02, R1-C03: strict/external AGL+DEM mountain round-trip, survey/facade strict round-trip, and pitch-only gimbalRotate', () => {
    const hillDem = createSyntheticDemGrid(DEFAULT_DEMO_CENTER, { spanDeg: 0.02, resolution: 64, baseElevationM: 300, hillHeightM: 120 });
    for (const mType of ['mapping2d', 'mapping3d'] as const) {
      const m = createDefaultMission(mType, DEFAULT_DEMO_CENTER, 'm4e');
      Object.assign(m.config, { heightMode: 'aboveGroundLevel', globalAltitudeM: 60 });
      m.areaParams!.altitudeM = 60;
      const exp = compileMissionToKmz(m, { elevationGrid: hillDem, djiStrictMode: true });
      const parsed = parseKmzToMission(exp.kmzBytes);
      expect([parsed.mission.config.heightMode, parsed.compiled.waypoints.length, parsed.compiled.segments.length])
        .toEqual(['WGS84', exp.compiled.waypoints.length, exp.compiled.segments.length]);
      expect(parsed.compiled.waypoints[0].ellipsoidAlt).toBeCloseTo(exp.compiled.waypoints[0].ellipsoidAlt!, 1);
      expect(compileMissionToKmz(parsed.mission, { djiStrictMode: true }).djiCompliance.compliant).toBe(true);
    }

    const mAglWp = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mAglWp.config.heightMode = 'aboveGroundLevel';
    const expWp = compileMissionToKmz(mAglWp, { elevationGrid: hillDem, djiStrictMode: true });
    const execH = (xml: string) => Number(xml.match(/<wpml:executeHeight>([^<]+)<\/wpml:executeHeight>/)?.[1]);
    const origH0 = execH(expWp.waylinesWpml);
    expect(origH0).toBeGreaterThan(350);
    expect(execH(compileMissionToKmz(parseKmzToMission(expWp.kmzBytes).mission, { djiStrictMode: true }).waylinesWpml)).toBeCloseTo(origH0, 2);

    for (const mode of ALL_MISSION_TYPES) {
      const m = createDefaultMission(mode, DEFAULT_DEMO_CENTER, 'm4e');
      if (mode === 'mappingStrip') m.stripParams!.cuttingDistanceM = 120;
      if (mode === 'facade') Object.assign(m.facadeParams!, { side: 'left', standoffDistanceM: 28, bottomHeightM: 22, topHeightM: 78, inclinationDeg: 12, scanPattern: 'vertical' });
      const exp = compileMissionToKmz(m, { djiStrictMode: true });
      const parsed = parseKmzToMission(exp.kmzBytes);
      expect([parsed.compiled.waypoints.length, parsed.compiled.stats.photoCount]).toEqual([exp.compiled.waypoints.length, exp.stats.photoCount]);
      expect(haversineDistanceM(exp.compiled.waypoints[0], parsed.compiled.waypoints[0])).toBeLessThan(0.05);
      expect(Math.abs(exp.compiled.waypoints[0].alt - parsed.compiled.waypoints[0].alt)).toBeLessThan(0.05);
      expect(compileMissionToKmz(parsed.mission, { djiStrictMode: true }).djiCompliance.compliant).toBe(true);
      if (mode === 'facade') {
        expect(parsed.mission).toMatchObject({ type: 'facade', facadeParams: { side: 'left', scanPattern: 'vertical' } });
        expect(parsed.mission.facadeParams?.standoffDistanceM).toBeCloseTo(28, 1);
        expect(parsed.mission.facadeParams?.inclinationDeg).toBeCloseTo(12, 1);
      }
    }

    const mGimbal = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mGimbal.waypoints[0].actions = [{ id: 'pitch_only', type: 'gimbalRotate', gimbalPitchDeg: -65 }];
    const parsedG = parseKmzToMission(compileMissionToKmz(mGimbal, { djiStrictMode: true }).kmzBytes);
    const a0 = parsedG.mission.waypoints[0].actions[0];
    expect([a0.gimbalPitchDeg, a0.gimbalYawDeg, a0.gimbalRollDeg]).toEqual([-65, undefined, undefined]);
    expectTags(compileMissionToKmz(parsedG.mission, { djiStrictMode: true }).waylinesWpml, [
      '<wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>',
      '<wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>',
    ]);
  });

  it('R1-C04, R1-C05, R1-C06, R1-C07, R1-C08: antimeridian NFZ, duplicate/inverted bufferPolygonEnu, 3D NFZ datum, NaN stats guard, and free-text compliance', () => {
    const antiNfz = geoRect(179.99, -0.01, -179.99, 0.01);
    expect([pointInPolygon({ lng: 179.995, lat: 0 }, antiNfz), pointInPolygon({ lng: -179.995, lat: 0 }, antiNfz), pointInPolygon({ lng: 113.94, lat: 0 }, antiNfz)]).toEqual([true, true, false]);
    expect(segmentIntersectsPolygon({ lng: 179.995, lat: 22.54 }, { lng: -179.995, lat: 22.54 }, geoRect(113.93, 22.53, 113.95, 22.55))).toBe(false);
    expect(segmentIntersectsPolygon({ lng: 179.98, lat: 0 }, { lng: -179.98, lat: 0 }, antiNfz)).toBe(true);
    expect(segmentsIntersect({ lng: 179.99, lat: -0.01 }, { lng: -179.99, lat: 0.01 }, { lng: 179.99, lat: 0.01 }, { lng: -179.99, lat: -0.01 })).toBe(true);

    const rectDup = [{ east: 0, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 100 }, { east: 0, north: 100 }, { east: 0, north: 0 }];
    const bufDup = bufferPolygonEnu(rectDup, 10);
    expect(bufDup).toHaveLength(4);
    expect(Math.min(...bufDup.map((p) => p.north))).toBeCloseTo(-10, 4);
    expect(Math.max(...bufDup.map((p) => p.east))).toBeCloseTo(110, 4);

    const smallSq = [{ east: 0, north: 0 }, { east: 10, north: 0 }, { east: 10, north: 10 }, { east: 0, north: 10 }];
    for (const negOffset of [-6, -20]) {
      const area = Math.abs(polygonSignedAreaEnu(bufferPolygonEnu(smallSq, negOffset)));
      expect(area > 0 && area <= 100).toBe(true);
    }

    const highNfz = mkNfz('nfz_high_site', 'Helipad 0-120m AGL', geoRect(113.94, 22.54, 113.95, 22.55), { maxAltM: 120 });
    const checkNfz = (mode: 'relativeToStartPoint' | 'EGM96', alt: number) => {
      const m = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
      m.config.takeoffPoint.alt = 500; m.config.heightMode = mode;
      m.waypoints.forEach((w) => (w.alt = alt));
      return planMission(m, { noFlyZones: [highNfz] }).safety.domainStatus.NFZ_CONFLICT;
    };
    expect([checkNfz('relativeToStartPoint', 60), checkNfz('EGM96', 560), checkNfz('EGM96', 650)]).toEqual(['error', 'error', 'pass']);

    const mNan = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mNan.config.globalSpeedMs = NaN;
    mNan.waypoints.forEach((w) => { w.speedMs = undefined; });
    const nanStats = computeFlightStats(mNan, mNan.waypoints, getDroneProfile('m4e'), undefined, [
      { startIndex: 0, endIndex: 1, triggerType: 'multipleTiming', triggerParam: NaN, action: { id: 't_nan', type: 'takePhoto' } },
    ]);
    expect(Number.isFinite(nanStats.photoCount) && nanStats.photoCount > 0).toBe(true);

    const mInf = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    Object.assign(mInf, { name: 'Bridge to Infinity', author: 'NaN Robotics' });
    mInf.waypoints[0].actions = [{ id: 'p_inf', type: 'takePhoto', fileSuffix: 'Infinity_Span_NaN' }];
    const infKmz = compileMissionToKmz(mInf, { djiStrictMode: true });
    expectCompliant(infKmz.djiCompliance);
    const badWl = infKmz.waylinesWpml.replace(/<wpml:executeHeight>[^<]+<\/wpml:executeHeight>/, '<wpml:executeHeight>NaN</wpml:executeHeight>');
    const badLint = validateDjiWpmlCompliance(mkKmz(infKmz.templateKml, badWl), { strictTemplate: true });
    expect([badLint.compliant, hasRule(badLint, 'FINITE_NUMERIC_VALUES')]).toEqual([false, true]);
  });

  it('R3-01: flags 0-waypoint and empty-geometry missions as blocking EMPTY_WAYLINE safety errors while reporting non-compliant 0-Placemark KMZ', () => {
    const emptyCases: Array<[MissionType, (m: ReturnType<typeof createDefaultMission>) => void]> = [
      ['waypoint', (m) => { m.waypoints = []; }],
      ['mapping2d', (m) => { m.areaParams!.polygon = []; }],
      ['mapping3d', (m) => { m.areaParams!.polygon = []; }],
      ['mappingStrip', (m) => { m.stripParams!.polyline = []; }],
      ['facade', (m) => { m.facadeParams!.baseline = []; }],
      ['surfaceInspect', (m) => { m.surfaceInspectParams!.volumes = []; m.surfaceInspectParams!.samplePoints = []; }],
      ['targetDetection', (m) => { m.patrolParams!.route = []; m.patrolParams!.polygon = []; }],
    ];
    for (const [type, clear] of emptyCases) {
      const m = createDefaultMission(type, DEFAULT_DEMO_CENTER, 'm4e');
      clear(m);
      const planned = planMission(m);
      expect([planned.waypoints.length, planned.safety.passed, planned.safety.domainStatus.BATTERY_ENDURANCE, hasCode(planned.safety, 'EMPTY_WAYLINE')])
        .toEqual([0, false, 'error', true]);
      expect(planned.safety.errorCount).toBeGreaterThanOrEqual(1);
      const kmz = compileMissionToKmz(m, { djiStrictMode: true });
      expect([kmz.safety.passed, kmz.djiCompliance.compliant, hasRule(kmz.djiCompliance, 'CONTIGUOUS_WAYPOINT_INDEX')]).toEqual([false, false, true]);
    }
  });

  it('R4-C01 & R4-C02: rejects poisoned/malformed ExtendedData with prototype-safe XML fallback and enforces W3C XML 1.0 C0/non-char safety', () => {
    const base = compileMissionToKmz(createDefaultMission('mapping2d', DEFAULT_DEMO_CENTER, 'm4e'));
    const withCdata = (payload: string) => mkKmz(base.templateKml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/, `<![CDATA[${payload}]]>`), base.waylinesWpml);

    const parsedInc = parseKmzToMission(withCdata('{"type":"waypoint","config":{"takeoffPoint":{}}}'));
    expect(parsedInc.warnings.length).toBeGreaterThanOrEqual(1);
    expect(parsedInc.mission.id && parsedInc.mission.name).toBeTruthy();
    expect(parsedInc.mission.droneId).toBe('m4e');
    expect(parsedInc.compiled.waypoints).toHaveLength(base.compiled.waypoints.length);
    expect(() => compileMissionToKmz(parsedInc.mission)).not.toThrow();

    const parsedProto = parseKmzToMission(withCdata(
      '{"id":"proto","name":"Proto","type":"bogus","droneId":"__proto__","__proto__":{"polluted":true},"config":{"takeoffPoint":{"lng":113.94,"lat":22.54,"alt":0},"heightMode":"bogus"}}',
    ));
    expect(Object.prototype.hasOwnProperty.call(parsedProto.mission, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect([parsedProto.mission.type, parsedProto.mission.config.heightMode]).toEqual(['mapping2d', 'relativeToStartPoint']);
    expect(compileMissionToKmz(parsedProto.mission).djiCompliance.compliant).toBe(true);

    const c0Mission = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    c0Mission.name = 'Tower\x07Survey\uFFFF';
    c0Mission.waypoints[0].actions = [{ id: 'c0_shot', type: 'takePhoto', fileSuffix: 'shot\x0b1\x00' }];
    // eslint-disable-next-line no-control-regex
    const illegalRe = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
    for (const djiStrictMode of [false, true]) {
      const res = compileMissionToKmz(c0Mission, { djiStrictMode });
      expect(illegalRe.test(res.templateKml) || illegalRe.test(res.waylinesWpml)).toBe(false);
      expectCompliant(res.djiCompliance);
    }
    const illegalLint = validateDjiWpmlCompliance(mkKmz(base.templateKml.replace('<name>', '<name>Bad\x07'), base.waylinesWpml), { strictTemplate: true });
    expect([illegalLint.compliant, hasRule(illegalLint, 'ARCHIVE_XML_NAMESPACE')]).toEqual([false, true]);
  });

  it('D1 & D2: losslessly reconstructs legacy v1.1.0 strict-mode survey KMZs (globalHeight=60 vs executeHeight=80/75) and rejects <2 distinct waypoints across compliance & safety', () => {
    const rewriteH60 = (xml: string) => xml
      .replace(/<wpml:globalShootHeight>[^<]+<\/wpml:globalShootHeight>/, '<wpml:globalShootHeight>60.00</wpml:globalShootHeight>')
      .replace(/<wpml:surfaceRelativeHeight>[^<]+<\/wpml:surfaceRelativeHeight>/, '<wpml:surfaceRelativeHeight>60.00</wpml:surfaceRelativeHeight>')
      .replace(/<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/, '<wpml:globalHeight>60.00</wpml:globalHeight>');

    for (const datum of ['relativeToStartPoint', 'EGM96'] as const) {
      for (const mode of ['mapping2d', 'mapping3d', 'mappingStrip'] as MissionType[]) {
        const m = createDefaultMission(mode, DEFAULT_DEMO_CENTER, 'm30');
        m.config.heightMode = datum;
        if (mode === 'mappingStrip') m.stripParams!.cuttingDistanceM = 120;
        const cur = compileMissionToKmz(m, { djiStrictMode: true });
        const parsed = parseKmzToMission(mkKmz(rewriteH60(cur.templateKml), cur.waylinesWpml));
        expect([parsed.mission.type, parsed.compiled.waypoints.length, parsed.compiled.stats.photoCount])
          .toEqual([mode, cur.compiled.waypoints.length, cur.stats.photoCount]);
        let maxShift = 0, maxAltDiff = 0;
        cur.compiled.waypoints.forEach((a, i) => {
          const b = parsed.compiled.waypoints[i]!;
          maxShift = Math.max(maxShift, haversineDistanceM(a, b));
          maxAltDiff = Math.max(maxAltDiff, Math.abs(a.alt - b.alt));
        });
        expect(maxShift).toBeLessThan(0.02);
        expect(maxAltDiff).toBeLessThan(0.02);
        expectCompliant(compileMissionToKmz(parsed.mission, { djiStrictMode: true }).djiCompliance);
      }
    }

    for (const solidMode of ['mappingPrism', 'mappingCylinder'] as const) {
      const exp = compileMissionToKmz(createDefaultMission(solidMode, DEFAULT_DEMO_CENTER, 'm30'));
      const parsed = parseKmzToMission(mkKmz(rewriteH60(stripExt(exp.templateKml)), exp.waylinesWpml));
      expect(parsed.mission.solidParams?.includeTopCap).toBe(true);
      expect(parsed.compiled.waypoints.length).toBe(exp.compiled.waypoints.length);
    }

    const baseWp = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30').waypoints[0]!;
    const p1Near = enuToWgs84({ east: 0.0015, north: 0, up: 0 }, baseWp);
    for (const [isDup, wps] of [
      [false, [baseWp]],
      [true, [{ ...baseWp, index: 0 }, { ...baseWp, id: 'wp_dup_15mm', index: 1, lng: p1Near.lng, lat: p1Near.lat }]],
    ] as const) {
      const m = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
      m.waypoints = [...wps];
      const res = compileMissionToKmz(m, { djiStrictMode: true });
      if (isDup) expect((res.waylinesWpml.match(/<Placemark>/g) ?? []).length).toBe(1);
      expect(res.djiCompliance.compliant).toBe(false);
      expect(res.djiCompliance.score).toBeLessThan(100);
      expect(res.djiCompliance.issues.some((i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX' && i.actualValue === 1)).toBe(true);
      expect(res.safety.passed).toBe(false);
      expect(res.safety.issues.some((i) => i.code === 'INSUFFICIENT_WAYPOINTS' && i.severity === 'error')).toBe(true);
    }

    const twoValid = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    const p1Far = enuToWgs84({ east: 5, north: 0, up: 0 }, baseWp);
    twoValid.waypoints = [{ ...baseWp, index: 0 }, { ...baseWp, id: 'wp_valid_5m', index: 1, lng: p1Far.lng, lat: p1Far.lat }];
    const twoRes = compileMissionToKmz(twoValid, { djiStrictMode: true });
    expectCompliant(twoRes.djiCompliance);
    expect(twoRes.safety.passed).toBe(true);

    const multiPass = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    multiPass.waypoints.forEach((w, i) => { w.passIndex = i < 3 ? 0 : 1; });
    expectCompliant(compileMissionToKmz(multiPass, { djiStrictMode: true }).djiCompliance);

    // Post-refactor audit regressions: prototype lookups, DoS sides cap, toFixed(2) 3-way compliance parity
    expect(decodeXmlEntities('&toString;&constructor;&amp;')).toBe('&toString;&constructor;&');
    for (const badType of ['toString', 'constructor', 'hasOwnProperty'] as unknown as MissionType[]) {
      const pm = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
      pm.type = badType;
      const before = JSON.stringify(pm);
      const res = planMission(pm);
      expect(res.waypoints.length).toBe(4);
      expect(res.segments.length).toBe(1);
      expect(JSON.stringify(pm)).toBe(before);
    }
    const bigCyl = createDefaultMission('mappingCylinder', DEFAULT_DEMO_CENTER, 'm30');
    bigCyl.solidParams!.sides = 200000;
    const cylSeg0 = planMission(bigCyl).segments[0]!;
    expect(cylSeg0.endIndex - cylSeg0.startIndex + 1).toBeLessThanOrEqual(1000);

    const edgePitch = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm350_h20t');
    edgePitch.waypoints[0]!.gimbalPitchDeg = 30.005;
    const edgeExp = compileMissionToKmz(edgePitch, { djiStrictMode: true });
    expect(edgeExp.djiCompliance).toEqual(validateDjiWpmlCompliance(edgeExp.kmzBytes, { strictTemplate: true }));
    expectCompliant(edgeExp.djiCompliance);
  });

  it('Red-Team ZIP, ExtendedData, Parser & Compiler Hardening (F-02, F-04, F-08, F-09, F-11, F-12)', () => {
    const baseM = createDefaultMission('waypoint', CENTER, 'm3e');
    const baseS = compileMissionToKmz(baseM, { djiStrictMode: true });
    const baseNS = compileMissionToKmz(baseM, { djiStrictMode: false });

    const mkRawZip = (
      entries: Array<{ name?: string; localName?: string; cdName?: string; data: string | Uint8Array; gpFlag?: number; localCrc?: number; cdCrc?: number }>,
      trailing?: Uint8Array,
    ) => {
      const locals: Uint8Array[] = [], cds: Uint8Array[] = [];
      let off = 0;
      for (const e of entries) {
        const ln = utf8Encoder.encode(e.localName ?? e.name!), cn = utf8Encoder.encode(e.cdName ?? e.name!);
        const raw = typeof e.data === 'string' ? utf8Encoder.encode(e.data) : e.data;
        const comp = new Uint8Array(zlib.deflateRawSync(raw)), crc = zlib.crc32(raw) >>> 0, fl = e.gpFlag ?? 0x0800;
        const lh = new Uint8Array(30 + ln.length + comp.length), lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, fl, true); lv.setUint16(8, 8, true);
        lv.setUint32(14, e.localCrc ?? crc, true); lv.setUint32(18, comp.length, true); lv.setUint32(22, raw.length, true);
        lv.setUint16(26, ln.length, true); lh.set(ln, 30); lh.set(comp, 30 + ln.length); locals.push(lh);
        const cd = new Uint8Array(46 + cn.length), cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, fl, true); cv.setUint16(10, 8, true);
        cv.setUint32(16, e.cdCrc ?? crc, true); cv.setUint32(20, comp.length, true); cv.setUint32(24, raw.length, true);
        cv.setUint16(28, cn.length, true); cv.setUint32(42, off, true); cd.set(cn, 46); cds.push(cd);
        off += lh.length;
      }
      const cdSize = cds.reduce((s, p) => s + p.length, 0), eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, cds.length, true); ev.setUint16(10, cds.length, true);
      ev.setUint32(12, cdSize, true); ev.setUint32(16, off, true);
      const out = new Uint8Array(off + cdSize + 22 + (trailing?.length ?? 0));
      let p = 0;
      for (const b of [...locals, ...cds, eocd]) { out.set(b, p); p += b.length; }
      if (trailing) out.set(trailing, p);
      return out;
    };

    // F-02 & F-12: duplicate/case shadow, top-level conflict, LFH-vs-CD traversal, fallback CRC & encryption, non-ZIP garbage, wpmz/./ normalization
    const badWl = baseS.waylinesWpml.replace('<wpml:executeHeight>50.00</wpml:executeHeight>', '<wpml:executeHeight>NaN</wpml:executeHeight>');
    for (const badZip of [
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml }, { name: 'wpmz/waylines.wpml', data: badWl }, { name: 'wpmz/waylines.wpml', data: baseS.waylinesWpml }]),
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml }, { name: 'wpmz/waylines.wpml', data: baseS.waylinesWpml }, { name: 'WPMZ/WAYLINES.WPML', data: badWl }]),
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml }, { name: 'waylines.wpml', data: baseS.waylinesWpml }, { name: 'wpmz/waylines.wpml', data: badWl }]),
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml }, { localName: '../../etc/evil', cdName: 'wpmz/waylines.wpml', data: baseS.waylinesWpml }]),
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml }, { name: 'wpmz/waylines.wpml', data: baseS.waylinesWpml, cdCrc: 0xdeadbeef, localCrc: 0xdeadbeef }], new Uint8Array([0])),
      mkRawZip([{ name: 'wpmz/template.kml', data: baseS.templateKml, gpFlag: 1 }, { name: 'wpmz/waylines.wpml', data: baseS.waylinesWpml, gpFlag: 1 }]),
    ]) {
      expect(validateDjiWpmlCompliance(badZip, { strictTemplate: true }).compliant).toBe(false);
    }
    expect(() => safeUnzipKmz(new Uint8Array([0x50]))).toThrow(/invalid|truncated/i);
    expect(() => safeUnzipKmz(new Uint8Array(100))).toThrow(/invalid/i);
    const dotZip = mkRawZip([{ name: 'wpmz/./template.kml', data: baseS.templateKml }]);
    expect(findStrictWpmlEntry(safeUnzipKmz(dotZip), 'template.kml')?.key).toBe('wpmz/template.kml');

    // F-04: ExtendedData actionTrigger action fields & targetGsdCm bounds fall back safely
    const mkExt = (obj: unknown) => zipSync({
      'wpmz/template.kml': strToU8(baseNS.templateKml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/, `<![CDATA[${JSON.stringify(obj)}]]>`)),
      'wpmz/waylines.wpml': strToU8(baseNS.waylinesWpml),
    });
    const pExt1 = parseKmzToMission(mkExt({ ...baseM, actionTriggers: [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 5, action: { type: 'orientedShoot', fileSuffix: 12345 } }] }));
    expect(pExt1.warnings.some((w) => w.includes('failed JSON or schema validation'))).toBe(true);
    expect(() => compileMissionToKmz(pExt1.mission)).not.toThrow();
    const pExt2 = parseKmzToMission(mkExt({ ...baseM, type: 'mapping2d', areaParams: { polygon: [{ lng: 113.94, lat: 22.54 }, { lng: 113.95, lat: 22.54 }, { lng: 113.95, lat: 22.55 }], altitudeM: 60, useGsd: true, targetGsdCm: 1e307 } }));
    expect(pExt2.warnings.some((w) => w.includes('failed JSON or schema validation'))).toBe(true);
    expect(() => compileMissionToKmz(pExt2.mission)).not.toThrow();

    // F-08: parser fidelity (spaced <wpml:actionGroup >, multi-pass/useStraightLine, empty coords, ellipsoidHeight/AGL/mixed executeHeightMode)
    const noAgTpl = baseS.templateKml.replace(/<wpml:actionGroup>[\s\S]*?<\/wpml:actionGroup>/g, '');
    const spacedWl = baseS.waylinesWpml
      .replace(/<wpml:actionGroup>[\s\S]*?<\/wpml:actionGroup>/g, '')
      .replace('</Placemark>', '<wpml:actionGroup ><wpml:actionGroupId>0</wpml:actionGroupId><wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex><wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex><wpml:actionTrigger><wpml:actionTriggerType>reachPoint</wpml:actionTriggerType></wpml:actionTrigger><wpml:action><wpml:actionId>0</wpml:actionId><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc></wpml:action></wpml:actionGroup></Placemark>');
    expect(parseKmzToMission(mkKmz(noAgTpl, spacedWl)).mission.waypoints[0].actions).toHaveLength(1);

    const mp = createDefaultMission('waypoint', CENTER, 'm3e');
    mp.waypoints.forEach((w, i) => { w.passIndex = i < 2 ? 0 : 1; w.useStraightLine = false; });
    const mpKmz = compileMissionToKmz(mp, { djiStrictMode: true });
    const mpBack = parseKmzToMission(mpKmz.kmzBytes);
    expect(mpBack.mission.waypoints.map((w) => w.passIndex)).toEqual([0, 0, 1, 1]);
    expect(mpBack.mission.waypoints.map((w) => w.useStraightLine)).toEqual([false, false, false, false]);

    const badPoly = kmlDoc('<Folder><wpml:templateType>mapping2d</wpml:templateType><Placemark><Polygon><outerBoundaryIs><LinearRing><coordinates>113.943,22.541,0 ,22.542,0 113.944,,0 ,</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></Folder>');
    expect(parseKmzToMission(mkKmz(badPoly)).mission.areaParams).toBeUndefined();

    const ellipTpl = kmlDoc('<Folder><wpml:templateType>waypoint</wpml:templateType><wpml:waylineCoordinateSysParam><wpml:coordinateMode>WGS84</wpml:coordinateMode><wpml:heightMode>WGS84</wpml:heightMode></wpml:waylineCoordinateSysParam><Placemark><Point><coordinates>113.9432,22.5412</coordinates></Point><wpml:index>0</wpml:index><wpml:ellipsoidHeight>185.5</wpml:ellipsoidHeight></Placemark><Placemark><Point><coordinates>113.9442,22.5412</coordinates></Point><wpml:index>1</wpml:index><wpml:ellipsoidHeight>190.0</wpml:ellipsoidHeight></Placemark></Folder>');
    expect(parseKmzToMission(mkKmz(ellipTpl)).mission.waypoints.map((w) => w.alt)).toEqual([185.5, 190]);

    const mAgl = createDefaultMission('waypoint', CENTER, 'm3e');
    mAgl.config.heightMode = 'aboveGroundLevel'; mAgl.config.takeoffPoint.alt = 500;
    const pAglTpl = parseKmzToMission(mkKmz(compileMissionToKmz(mAgl, { djiStrictMode: true }).templateKml));
    expect([pAglTpl.mission.config.heightMode, pAglTpl.mission.waypoints[0].alt]).toEqual(['aboveGroundLevel', 50]);

    const mixedWl = mpKmz.waylinesWpml.replace('<wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>', '<wpml:executeHeightMode>WGS84</wpml:executeHeightMode>');
    expect(parseKmzToMission(mkKmz(mpKmz.templateKml, mixedWl)).warnings.some((w) => /executeHeightMode/i.test(w))).toBe(true);

    // F-09: cross-pass actionTriggers split cleanly per folder slice
    const mCross = createDefaultMission('waypoint', CENTER, 'm3e');
    mCross.waypoints.forEach((w, i) => { w.passIndex = i < 2 ? 0 : 1; });
    mCross.actionTriggers = [{ startIndex: 0, endIndex: 3, triggerType: 'multipleDistance', triggerParam: 5, action: { id: 'tc', type: 'takePhoto' } }];
    const rCross = compileMissionToKmz(mCross, { djiStrictMode: true });
    expect((rCross.waylinesWpml.match(/multipleDistance/g) ?? []).length).toBe(2);
    expectCompliant(rCross.djiCompliance);

    // F-11: invalid polygon vertex filtering, orientedShoot zoomRatio, prepared cache mutation invalidation
    const mArea = createDefaultMission('mapping2d', CENTER, 'm3e');
    mArea.areaParams!.polygon.push({ lng: 999, lat: 999 });
    expectCompliant(compileMissionToKmz(mArea, { djiStrictMode: true }).djiCompliance);

    const mOz = createDefaultMission('waypoint', CENTER, 'm3e');
    mOz.waypoints[1].actions = [{ id: 'oz', type: 'orientedShoot', gimbalPitchDeg: -45, gimbalYawDeg: 0, zoomRatio: 10 }];
    expect(compileMissionToKmz(mOz).waylinesWpml.match(/<wpml:focalLength>([^<]+)</)?.[1]).toBe('122.90');

    const mC = createDefaultMission('waypoint', CENTER, 'm3e');
    const compC = planMission(mC);
    buildTemplateKml(mC, compC);
    mC.config.globalSpeedMs = 14;
    compC.waypoints.forEach((w) => { w.speedMs = undefined; });
    const wlC = buildWaylinesWpml(mC, compC);
    expect([wlC.match(/<wpml:autoFlightSpeed>([^<]+)</)?.[1], wlC.match(/<wpml:waypointSpeed>([^<]+)</)?.[1]]).toEqual(['14.00', '14.00']);
  });

  it('Round-2 Red-Team ZIP, Compiler & Parser Hardening (D-02 native + fflate + GP Bit 3 streaming, D-07)', async () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    interface RawZipSpec {
      name: string;
      localName?: string;
      cdName?: string;
      data: string | Uint8Array;
      method?: number;
      gpFlag?: number;
      localFlag?: number;
      cdFlag?: number;
      localCrc?: number;
      cdCrc?: number;
      localOff?: number;
      omitCd?: boolean;
      ddWithSig?: boolean;
      lfhUncompOverride?: number;
    }
    const buildRawZip = (entries: RawZipSpec[], opts: { eocdCount?: number; trailing?: Uint8Array } = {}) => {
      const locals: Uint8Array[] = [], cds: Uint8Array[] = [];
      let off = 0;
      for (const e of entries) {
        const ln = utf8Encoder.encode(e.localName ?? e.name), cn = utf8Encoder.encode(e.cdName ?? e.name);
        const raw = typeof e.data === 'string' ? utf8Encoder.encode(e.data) : e.data;
        const method = e.method ?? 8;
        const comp = method === 0 ? raw : new Uint8Array(zlib.deflateRawSync(raw));
        const crc = zlib.crc32(raw) >>> 0;
        const lfl = e.localFlag ?? e.gpFlag ?? 0x0800, cfl = e.cdFlag ?? e.gpFlag ?? 0x0800;
        const isBit3 = (lfl & 8) !== 0;
        let dd = new Uint8Array(0);
        if (isBit3) {
          const withSig = e.ddWithSig !== false;
          dd = new Uint8Array(withSig ? 16 : 12);
          const dv = new DataView(dd.buffer);
          let dOff = 0;
          if (withSig) { dv.setUint32(0, 0x08074b50, true); dOff = 4; }
          dv.setUint32(dOff, e.cdCrc ?? crc, true);
          dv.setUint32(dOff + 4, comp.length, true);
          dv.setUint32(dOff + 8, raw.length, true);
        }
        const lh = new Uint8Array(30 + ln.length + comp.length + dd.length), lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, lfl, true); lv.setUint16(8, method, true);
        lv.setUint32(14, e.localCrc ?? (isBit3 ? 0 : crc), true);
        lv.setUint32(18, isBit3 ? 0 : comp.length, true);
        lv.setUint32(22, e.lfhUncompOverride ?? (isBit3 ? 0 : raw.length), true);
        lv.setUint16(26, ln.length, true); lh.set(ln, 30); lh.set(comp, 30 + ln.length); lh.set(dd, 30 + ln.length + comp.length);
        locals.push(lh);
        if (!e.omitCd) {
          const cd = new Uint8Array(46 + cn.length), cv = new DataView(cd.buffer);
          cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
          cv.setUint16(8, cfl, true); cv.setUint16(10, method, true);
          cv.setUint32(16, e.cdCrc ?? crc, true); cv.setUint32(20, comp.length, true); cv.setUint32(24, raw.length, true);
          cv.setUint16(28, cn.length, true); cv.setUint32(42, e.localOff ?? off, true); cd.set(cn, 46);
          cds.push(cd);
        }
        off += lh.length;
      }
      const cdSize = cds.reduce((s, p) => s + p.length, 0);
      const trailing = opts.trailing ?? new Uint8Array(0);
      const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, opts.eocdCount ?? cds.length, true);
      ev.setUint16(10, opts.eocdCount ?? cds.length, true);
      ev.setUint32(12, cdSize, true); ev.setUint32(16, off, true);
      const out = new Uint8Array(off + cdSize + 22 + trailing.length);
      let p = 0;
      for (const b of [...locals, ...cds, eocd]) { out.set(b, p); p += b.length; }
      out.set(trailing, p);
      return out;
    };

    const poisonedWl = base.waylinesWpml.replace('<wpml:executeHeight>50.00</wpml:executeHeight>', '<wpml:executeHeight>NaN</wpml:executeHeight>');
    const badZips: Array<[string, Uint8Array]> = [
      ['fake ZIP64 EOCD + bad CRC', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0x0808 },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0x0800, localCrc: 0xdeadbeef, cdCrc: 0xdeadbeef },
      ], { eocdCount: 0xffff })],
      ['fake ZIP64 EOCD + encrypted entry 2', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0x0808 },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0x0801 },
      ], { eocdCount: 0xffff })],
      ['OOB localOff + encrypted LFH', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, localFlag: 1, cdFlag: 0, localOff: 0x00ffffff },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, localFlag: 1, cdFlag: 0, localOff: 0x00ffffff },
      ])],
      ['0xffffffff localOff + encrypted LFH', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, localFlag: 1, cdFlag: 0, localOff: 0xffffffff },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, localFlag: 1, cdFlag: 0, localOff: 0xffffffff },
      ])],
      ['forged LFH CRC mismatch', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, localCrc: 0xdeadbeef },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ])],
      ['stored method 0 bad CRC', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, method: 0, localCrc: 0xdeadbeef, cdCrc: 0xdeadbeef },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, method: 0 },
      ])],
      ['hidden LFH shadow polyglot', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: poisonedWl, omitCd: true },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ])],
      ['hidden LFH shadow polyglot + trailing byte', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: poisonedWl, omitCd: true },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ], { trailing: new Uint8Array([0]) })],
    ];

    // Legitimate GP Flag Bit 3 streaming ZIPs (16-byte DD with sig, 12-byte DD without sig, macOS zip - style) MUST pass
    const validStreamingZips: Array<[string, Uint8Array]> = [
      ['GP Bit 3 with 16-byte DD sig', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0x0808, ddWithSig: true },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0x0808, ddWithSig: true },
      ])],
      ['GP Bit 3 with 12-byte signatureless DD', buildRawZip([
        { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0x0808, ddWithSig: false },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0x0808, ddWithSig: false },
      ])],
      ['macOS zip - style (GP Bit 3 + non-zero LFH uncompSize + dir)', buildRawZip([
        { name: 'wpmz/', data: new Uint8Array(0), method: 0, gpFlag: 0 },
        { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0x0008, ddWithSig: true, lfhUncompOverride: utf8Encoder.encode(base.templateKml).length },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0x0008, ddWithSig: true, lfhUncompOverride: utf8Encoder.encode(base.waylinesWpml).length },
      ])],
    ];

    // Verify on BOTH native Node zlib AND pure-JS fflate fallback paths
    for (const [label, z] of badZips) {
      expect(validateDjiWpmlCompliance(z, { strictTemplate: true }).compliant, `native: ${label}`).toBe(false);
    }
    for (const [label, z] of validStreamingZips) {
      expectCompliant(validateDjiWpmlCompliance(z, { strictTemplate: true }));
      expect(parseKmzToMission(z).mission.waypoints.length, `native valid: ${label}`).toBeGreaterThanOrEqual(2);
    }

    const origGetBuiltin = (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule;
    try {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = undefined;
      vi.resetModules();
      const { validateDjiWpmlCompliance: fflateValidate } = await import('../src/wpml/djiCompliance.js');
      const { parseKmzToMission: fflateParse } = await import('../src/wpml/parser.js');
      for (const [label, z] of badZips) {
        expect(fflateValidate(z, { strictTemplate: true }).compliant, `fflate: ${label}`).toBe(false);
      }
      for (const [label, z] of validStreamingZips) {
        expectCompliant(fflateValidate(z, { strictTemplate: true }));
        expect(fflateParse(z).mission.waypoints.length, `fflate valid: ${label}`).toBeGreaterThanOrEqual(2);
      }
    } finally {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin;
      vi.resetModules();
    }

    // D-07(a): Mutating compiled.waypoints[1..N-1] between buildTemplateKml and buildWaylinesWpml must not serve stale cache
    const mMut = createDefaultMission('waypoint', CENTER, 'm3e');
    const compMut = planMission(mMut);
    buildTemplateKml(mMut, compMut);
    compMut.waypoints[1].alt = 123;
    compMut.waypoints[1].speedMs = 13;
    const wlMut = buildWaylinesWpml(mMut, compMut);
    expect(wlMut).toContain('<wpml:executeHeight>123.00</wpml:executeHeight>');
    expect(wlMut).toContain('<wpml:waypointSpeed>13.00</wpml:waypointSpeed>');

    // D-07(b): canSkipWaylinesPlacemarksParse must not drop CDATA/entity/comment-encoded useStraightLine=0
    const mSl = createDefaultMission('waypoint', CENTER, 'm3e');
    mSl.waypoints.forEach((w) => { w.actions = []; w.headingDeg = 10; });
    const kmzSl = compileMissionToKmz(mSl, { djiStrictMode: true });
    const wlNoGimb = kmzSl.waylinesWpml.replace(/<wpml:waypointGimbalHeadingParam>[\s\S]*?<\/wpml:waypointGimbalHeadingParam>/g, '');
    for (const encodedZero of [
      '<wpml:useStraightLine><![CDATA[0]]></wpml:useStraightLine>',
      '<wpml:useStraightLine>&#48;</wpml:useStraightLine>',
      '<wpml:useStraightLine><!-- c -->0</wpml:useStraightLine>',
      '<wpml:useStraightLine >0</wpml:useStraightLine>',
    ]) {
      const wlZero = wlNoGimb.replace('<wpml:useStraightLine>1</wpml:useStraightLine>', encodedZero);
      const parsedSl = parseKmzToMission(mkKmz(kmzSl.templateKml, wlZero));
      expect(parsedSl.mission.waypoints[0].useStraightLine, encodedZero).toBe(false);
    }
  });

  it('Round-3 Red-Team ZIP & Parser Hardening (R3-B1 native + fflate parity, R3-B4 dir bomb, R3-B5 PI-split trigger)', async () => {
    const base = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });

    interface R3ZipEntry {
      name: string;
      data?: string | Uint8Array;
      comp?: Uint8Array;
      uLen?: number;
      crc?: number;
      method?: number;
      gpFlag?: number;
      ddWithSig?: boolean;
    }
    const mkR3Zip = (entries: R3ZipEntry[]) => {
      const locals: Uint8Array[] = [], cds: Uint8Array[] = [];
      let off = 0;
      for (const e of entries) {
        const n = utf8Encoder.encode(e.name);
        const raw = e.data === undefined ? new Uint8Array(0) : typeof e.data === 'string' ? utf8Encoder.encode(e.data) : e.data;
        const method = e.method ?? 8;
        const comp = e.comp ?? (method === 0 ? raw : new Uint8Array(zlib.deflateRawSync(raw)));
        const uLen = e.uLen ?? raw.length;
        const crc = e.crc ?? (zlib.crc32(raw) >>> 0);
        const fl = e.gpFlag ?? 0x0800;
        const isBit3 = (fl & 8) !== 0;
        let dd = new Uint8Array(0);
        if (isBit3) {
          const withSig = e.ddWithSig !== false;
          dd = new Uint8Array(withSig ? 16 : 12);
          const dv = new DataView(dd.buffer);
          let dOff = 0;
          if (withSig) { dv.setUint32(0, 0x08074b50, true); dOff = 4; }
          dv.setUint32(dOff, crc, true); dv.setUint32(dOff + 4, comp.length, true); dv.setUint32(dOff + 8, uLen, true);
        }
        const lh = new Uint8Array(30 + n.length + comp.length + dd.length), lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, fl, true); lv.setUint16(8, method, true);
        lv.setUint32(14, isBit3 ? 0 : crc, true); lv.setUint32(18, isBit3 ? 0 : comp.length, true); lv.setUint32(22, isBit3 ? 0 : uLen, true);
        lv.setUint16(26, n.length, true); lh.set(n, 30); lh.set(comp, 30 + n.length); lh.set(dd, 30 + n.length + comp.length);
        locals.push(lh);
        const cd = new Uint8Array(46 + n.length), cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
        cv.setUint16(8, fl, true); cv.setUint16(10, method, true);
        cv.setUint32(16, crc, true); cv.setUint32(20, comp.length, true); cv.setUint32(24, uLen, true);
        cv.setUint16(28, n.length, true); cv.setUint32(42, off, true); cd.set(n, 46);
        cds.push(cd);
        off += lh.length;
      }
      const cdSize = cds.reduce((s, p) => s + p.length, 0);
      const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, cds.length, true); ev.setUint16(10, cds.length, true);
      ev.setUint32(12, cdSize, true); ev.setUint32(16, off, true);
      const out = new Uint8Array(off + cdSize + 22);
      let p = 0;
      for (const b of [...locals, ...cds, eocd]) { out.set(b, p); p += b.length; }
      return out;
    };

    // R3-B1(a): UTF-8 non-ASCII resource filename with GP Bit 11 = 0 (macOS /usr/bin/zip & Finder ditto)
    const jpgStub = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const utf8NoBit11Zip = mkR3Zip([
      { name: 'wpmz/', method: 0, gpFlag: 0 },
      { name: 'wpmz/res/', method: 0, gpFlag: 0 },
      { name: 'wpmz/template.kml', data: base.templateKml, gpFlag: 0 },
      { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, gpFlag: 0 },
      { name: 'wpmz/res/航线_01.jpg', data: jpgStub, method: 0, gpFlag: 0 },
    ]);

    // R3-B1(b): Stored GP Bit 3 streaming archive with binary payload containing PK\x07\x08 (macOS zip -r -0 -q -)
    const binWithDdSig = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x50, 0x4b, 0x07, 0x08, 0x01, 0x02, 0x03, 0x04, 0xff, 0xd9]);
    const storedBit3SigZip = mkR3Zip([
      { name: 'wpmz/', method: 0, gpFlag: 0 },
      { name: 'wpmz/template.kml', data: base.templateKml, method: 0, gpFlag: 0x0008 },
      { name: 'wpmz/waylines.wpml', data: base.waylinesWpml, method: 0, gpFlag: 0x0008 },
      { name: 'wpmz/ref.jpg', data: binWithDdSig, method: 0, gpFlag: 0x0008 },
    ]);

    // R3-B4: Non-empty directory entry bombs (35MB deflate bomb, stored payload, GP-bit-3 non-zero CRC)
    const bomb35Mb = new Uint8Array(35 * 1024 * 1024);
    const bomb35Comp = new Uint8Array(zlib.deflateRawSync(bomb35Mb, { level: 9 }));
    const bomb35Crc = zlib.crc32(bomb35Mb) >>> 0;
    const dirBombZips: Array<[string, Uint8Array]> = [
      ['35MB deflate bomb in wpmz/', mkR3Zip([
        { name: 'wpmz/', comp: bomb35Comp, uLen: bomb35Mb.length, crc: bomb35Crc, method: 8 },
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ])],
      ['non-empty stored dir wpmz/', mkR3Zip([
        { name: 'wpmz/', data: 'hidden', method: 0 },
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ])],
      ['GP-bit-3 dir with non-zero CRC', mkR3Zip([
        { name: 'wpmz/', data: new Uint8Array(0), crc: 0x12345678, method: 0, gpFlag: 0x0008 },
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
      ])],
      ['forged uncompSize deflate bomb', mkR3Zip([
        { name: 'wpmz/template.kml', data: base.templateKml },
        { name: 'wpmz/waylines.wpml', data: base.waylinesWpml },
        { name: 'wpmz/bomb.bin', comp: bomb35Comp, uLen: 16, crc: bomb35Crc, method: 8 },
      ])],
    ];

    const nativeUtf8Entries = safeUnzipKmz(utf8NoBit11Zip);
    const nativeSigEntries = safeUnzipKmz(storedBit3SigZip);
    expect(Array.from(nativeUtf8Entries['wpmz/res/航线_01.jpg'])).toEqual(Array.from(jpgStub));
    expect(Array.from(nativeSigEntries['wpmz/ref.jpg'])).toEqual(Array.from(binWithDdSig));
    for (const [label, z] of [['utf8NoBit11', utf8NoBit11Zip], ['storedBit3Sig', storedBit3SigZip]] as const) {
      expectCompliant(validateDjiWpmlCompliance(z, { strictTemplate: true }));
      expect(parseKmzToMission(z).mission.waypoints.length, `native ${label}`).toBeGreaterThanOrEqual(2);
    }
    for (const [label, z] of dirBombZips) {
      expect(() => safeUnzipKmz(z), `native reject: ${label}`).toThrow(/KMZ archive rejected|Failed to unzip/i);
      expect(validateDjiWpmlCompliance(z, { strictTemplate: true }).compliant, `native lint: ${label}`).toBe(false);
    }

    const origGetBuiltin = (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule;
    try {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = undefined;
      vi.resetModules();
      const { validateDjiWpmlCompliance: fflateValidate } = await import('../src/wpml/djiCompliance.js');
      const { parseKmzToMission: fflateParse, safeUnzipKmz: fflateUnzip } = await import('../src/wpml/parser.js');
      const fflateUtf8Entries = fflateUnzip(utf8NoBit11Zip);
      const fflateSigEntries = fflateUnzip(storedBit3SigZip);
      expect(fflateUtf8Entries).toEqual(nativeUtf8Entries);
      expect(fflateSigEntries).toEqual(nativeSigEntries);
      for (const [label, z] of [['utf8NoBit11', utf8NoBit11Zip], ['storedBit3Sig', storedBit3SigZip]] as const) {
        expectCompliant(fflateValidate(z, { strictTemplate: true }));
        expect(fflateParse(z).mission.waypoints.length, `fflate ${label}`).toBeGreaterThanOrEqual(2);
      }
      for (const [label, z] of dirBombZips) {
        expect(() => fflateUnzip(z), `fflate reject: ${label}`).toThrow(/KMZ archive rejected|Failed to unzip/i);
        expect(fflateValidate(z, { strictTemplate: true }).compliant, `fflate lint: ${label}`).toBe(false);
      }
    } finally {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin;
      vi.resetModules();
    }

    // R3-B5: canSkipWaylinesPlacemarksParse must guard XML Processing Instructions (<?...?>)
    const mPi = createDefaultMission('waypoint', CENTER, 'm3e');
    mPi.waypoints.forEach((w) => { w.actions = [{ id: 'p', type: 'takePhoto' }]; w.headingDeg = 10; w.gimbalPitchDeg = -45; });
    const rPi = compileMissionToKmz(mPi, { djiStrictMode: true });
    const wlNoGimb = rPi.waylinesWpml.replace(/<wpml:waypointGimbalHeadingParam>[\s\S]*?<\/wpml:waypointGimbalHeadingParam>/g, '');
    const wlPi = wlNoGimb.replace(
      '</Folder>',
      '<wpml:actionGroup><wpml:actionGroupId>4</wpml:actionGroupId><wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>' +
      '<wpml:actionGroupEndIndex>1</wpml:actionGroupEndIndex><wpml:actionGroupMode>sequence</wpml:actionGroupMode>' +
      '<wpml:actionTrigger><wpml:actionTriggerType>multiple<?pi?>Distance</wpml:actionTriggerType>' +
      '<wpml:actionTriggerParam>5.00</wpml:actionTriggerParam></wpml:actionTrigger>' +
      '<wpml:action><wpml:actionId>0</wpml:actionId><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>' +
      '<wpml:actionActuatorFuncParam/></wpml:action></wpml:actionGroup></Folder>',
    );
    const kmzPi = mkKmz(rPi.templateKml, wlPi);
    expectCompliant(validateDjiWpmlCompliance(kmzPi, { strictTemplate: true }));
    expect(parseKmzToMission(kmzPi).mission.actionTriggers).toHaveLength(1);
    expect(parseKmzToMission(mkKmz(rPi.templateKml, wlPi + '<!-- full -->')).mission.actionTriggers).toHaveLength(1);
  });

  it('Round-4 Red-Team ZIP BOM Filenames, Doc-BOM Parsing & Parser Fast-Path Parity (R4-B3, R4-B5)', async () => {
    const baseStrict = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });
    const baseExt = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: false });

    const mkBomNameZip = (entries: Array<{ rawNameBytes?: Uint8Array; name: string; data: string | Uint8Array }>) => {
      const locals: Uint8Array[] = [], cds: Uint8Array[] = [];
      let off = 0;
      for (const e of entries) {
        const n = e.rawNameBytes ?? utf8Encoder.encode(e.name);
        const raw = typeof e.data === 'string' ? utf8Encoder.encode(e.data) : e.data;
        const comp = new Uint8Array(zlib.deflateRawSync(raw));
        const crc = zlib.crc32(raw) >>> 0;
        const lh = new Uint8Array(30 + n.length + comp.length), lv = new DataView(lh.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint16(8, 8, true);
        lv.setUint32(14, crc, true); lv.setUint32(18, comp.length, true); lv.setUint32(22, raw.length, true); lv.setUint16(26, n.length, true);
        lh.set(n, 30); lh.set(comp, 30 + n.length); locals.push(lh);
        const cd = new Uint8Array(46 + n.length), cv = new DataView(cd.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 8, true);
        cv.setUint32(16, crc, true); cv.setUint32(20, comp.length, true); cv.setUint32(24, raw.length, true);
        cv.setUint16(28, n.length, true); cv.setUint32(42, off, true); cd.set(n, 46); cds.push(cd);
        off += lh.length;
      }
      const cdSize = cds.reduce((s, p) => s + p.length, 0);
      const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, cds.length, true); ev.setUint16(10, cds.length, true);
      ev.setUint32(12, cdSize, true); ev.setUint32(16, off, true);
      const out = new Uint8Array(off + cdSize + 22);
      let p = 0;
      for (const b of [...locals, ...cds, eocd]) { out.set(b, p); p += b.length; }
      return out;
    };

    // R4-B3(a): BOM-prefixed ZIP entry filename must preserve U+FEFF & fail compliance (native + fflate)
    const bomNameZip = mkBomNameZip([
      { name: 'bom', rawNameBytes: new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encoder.encode('wpmz/template.kml')]), data: baseStrict.templateKml },
      { name: 'wpmz/waylines.wpml', data: baseStrict.waylinesWpml },
    ]);
    expect(Object.keys(safeUnzipKmz(bomNameZip))).toEqual(['\uFEFFwpmz/template.kml', 'wpmz/waylines.wpml']);
    expect(validateDjiWpmlCompliance(bomNameZip, { strictTemplate: true }).compliant).toBe(false);

    // R4-B3(b): Legitimate document-level UTF-8 BOM at byte 0 of template.kml/waylines.wpml still parses & passes
    const addBom = (s: string) => new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encoder.encode(s)]);
    const docBomStrictZip = mkBomNameZip([
      { name: 'wpmz/template.kml', data: addBom(baseStrict.templateKml) },
      { name: 'wpmz/waylines.wpml', data: addBom(baseStrict.waylinesWpml) },
    ]);
    const docBomExtZip = mkBomNameZip([
      { name: 'wpmz/template.kml', data: addBom(baseExt.templateKml) },
      { name: 'wpmz/waylines.wpml', data: addBom(baseExt.waylinesWpml) },
    ]);
    expectCompliant(validateDjiWpmlCompliance(docBomStrictZip, { strictTemplate: true }));
    const parsedDocBomStrict = parseKmzToMission(docBomStrictZip);
    expect(parsedDocBomStrict.mission.waypoints).toHaveLength(4);
    expect(parsedDocBomStrict.templateKml.startsWith('<?xml')).toBe(true);
    expect(parsedDocBomStrict.waylinesWpml.startsWith('<?xml')).toBe(true);
    const parsedDocBomExt = parseKmzToMission(docBomExtZip);
    expect(parsedDocBomExt.mission.waypoints).toHaveLength(4);
    expect(parsedDocBomExt.templateKml.startsWith('<?xml')).toBe(true);

    const origGetBuiltin = (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule;
    try {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = undefined;
      vi.resetModules();
      const { validateDjiWpmlCompliance: fflateValidate } = await import('../src/wpml/djiCompliance.js');
      const { safeUnzipKmz: fflateUnzip } = await import('../src/wpml/parser.js');
      expect(Object.keys(fflateUnzip(bomNameZip))).toEqual(['\uFEFFwpmz/template.kml', 'wpmz/waylines.wpml']);
      expect(fflateValidate(bomNameZip, { strictTemplate: true }).compliant).toBe(false);
    } finally {
      (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin;
      vi.resetModules();
    }

    // R4-B5(a): template placemarks with multipleDistance or empty actionGroup + waylines reachPoint actions
    const m5 = createDefaultMission('waypoint', CENTER, 'm3e');
    m5.waypoints.forEach((w) => { w.actions = [{ id: 'p', type: 'takePhoto' }]; w.headingDeg = 10; w.gimbalPitchDeg = -45; });
    const r5 = compileMissionToKmz(m5, { djiStrictMode: true });
    const wl5 = r5.waylinesWpml.replace(/<wpml:waypointGimbalHeadingParam>[\s\S]*?<\/wpml:waypointGimbalHeadingParam>/g, '');
    const tpl5Trig = r5.templateKml.replace(
      /<wpml:actionTriggerType>reachPoint<\/wpml:actionTriggerType>/g,
      '<wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType><wpml:actionTriggerParam>5.00</wpml:actionTriggerParam>',
    );
    const tpl5EmptyAg = r5.templateKml.replace(/<wpml:actionGroup>[\s\S]*?<\/wpml:actionGroup>/g, '<wpml:actionGroup></wpml:actionGroup>');
    for (const [label, tplVariant] of [['multipleDistance in template', tpl5Trig], ['empty actionGroup in template', tpl5EmptyAg]] as const) {
      const pFast = parseKmzToMission(mkKmz(tplVariant, wl5));
      const pFull = parseKmzToMission(mkKmz(tplVariant, `${wl5}<!--full-->`));
      expect(pFast.mission.waypoints.map((w) => w.actions.length), label).toEqual(pFull.mission.waypoints.map((w) => w.actions.length));
      expect(pFast.mission.waypoints[0].actions, label).toHaveLength(1);
    }

    // R4-B5(b): 2-folder template.kml + 1-folder waylines.wpml must preserve identical passIndex
    const m5Multi = createDefaultMission('waypoint', CENTER, 'm3e');
    m5Multi.waypoints.forEach((w) => { w.headingDeg = 10; w.gimbalPitchDeg = -45; });
    const r5Multi = compileMissionToKmz(m5Multi, { djiStrictMode: true });
    const wl5Single = r5Multi.waylinesWpml.replace(/<wpml:waypointGimbalHeadingParam>[\s\S]*?<\/wpml:waypointGimbalHeadingParam>/g, '');
    const pms = r5Multi.templateKml.match(/<Placemark>[\s\S]*?<\/Placemark>/g)!;
    expect(pms).toHaveLength(4);
    const fStart = r5Multi.templateKml.indexOf('<Folder>');
    const fEnd = r5Multi.templateKml.indexOf('</Folder>') + '</Folder>'.length;
    const fHead = r5Multi.templateKml.slice(fStart, r5Multi.templateKml.indexOf('<Placemark>'));
    const twoFolderTpl =
      r5Multi.templateKml.slice(0, fStart) +
      `${fHead}${pms[0]}\n${pms[1]}\n    </Folder>\n    ${fHead}${pms[2]}\n${pms[3]}\n    </Folder>` +
      r5Multi.templateKml.slice(fEnd);
    const p2Fast = parseKmzToMission(mkKmz(twoFolderTpl, wl5Single));
    const p2Full = parseKmzToMission(mkKmz(twoFolderTpl, `${wl5Single}<!--full-->`));
    expect(p2Fast.mission.waypoints.map((w) => w.passIndex)).toEqual(p2Full.mission.waypoints.map((w) => w.passIndex));
    expect(p2Fast.mission.waypoints.map((w) => w.passIndex)).toEqual([0, 0, 0, 0]);
  });

  it('Round-5 Red-Team Parser Fast-Path Coords & Double-BOM Sanitization Regressions (R5-B1, R5-B3)', () => {
    const baseStrict = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: true });
    const baseExt = compileMissionToKmz(createDefaultMission('waypoint', CENTER, 'm3e'), { djiStrictMode: false });
    const wlNoYaw = baseStrict.waylinesWpml.replace(/<wpml:waypointGimbalHeadingParam>[\s\S]*?<\/wpml:waypointGimbalHeadingParam>/g, '');

    // R5-B1: canSkipWaylinesPlacemarksParse must verify parseFirstKmlCoordScratch on every template placemark
    const tplEmptyCoords = baseStrict.templateKml.replace(/<coordinates>[^<]*<\/coordinates>/g, '<coordinates></coordinates>');
    const tplOobCoords = baseStrict.templateKml.replace(/<coordinates>[^<]*<\/coordinates>/g, '<coordinates>999,999</coordinates>');
    const tplSpacedCoords = baseStrict.templateKml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/g, '<coordinates>$1, $2</coordinates>');
    const wlSpacedCoords = baseStrict.waylinesWpml.replace(/<coordinates>([^,<]+),([^<]+)<\/coordinates>/g, '<coordinates>$1, $2</coordinates>');
    for (const [label, tplMut] of [
      ['empty coords in template', tplEmptyCoords],
      ['OOB coords in template', tplOobCoords],
      ['spaced coords in template', tplSpacedCoords],
    ] as const) {
      const fastWp = parseKmzToMission(mkKmz(tplMut, wlNoYaw)).mission.waypoints.length;
      const fullWp = parseKmzToMission(mkKmz(tplMut, `${wlNoYaw}<!--full-->`)).mission.waypoints.length;
      expect([fastWp, fullWp], label).toEqual([4, 4]);
    }
    const bothSpacedKmz = mkKmz(tplSpacedCoords, wlSpacedCoords);
    expect(validateDjiWpmlCompliance(bothSpacedKmz, { strictTemplate: true }).compliant).toBe(false);
    expect(parseKmzToMission(bothSpacedKmz).mission.waypoints).toHaveLength(0);

    // R5-B3: sanitizeUtf8BytesForXml10 must decode rawBytes (preserving BOMs) so scanXmlBytes is the sole BOM stripper
    const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
    const cat = (...arrs: Uint8Array[]) => {
      const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
      let p = 0;
      for (const a of arrs) { out.set(a, p); p += a.length; }
      return out;
    };
    const mkBytesKmz = (tpl: Uint8Array, wl: Uint8Array) => zipSync({ 'wpmz/template.kml': tpl, 'wpmz/waylines.wpml': wl });

    for (const [label, base] of [['strict', baseStrict], ['extendedData', baseExt]] as const) {
      const tplClean = utf8Encoder.encode(base.templateKml);
      const tplCtrl = utf8Encoder.encode(base.templateKml.replace('<name>', '<name>\x01'));
      const wlClean = utf8Encoder.encode(base.waylinesWpml);
      const wlCtrl = utf8Encoder.encode(base.waylinesWpml.replace('<Document>', '<Document><!--\x01-->'));
      expect(wlCtrl.includes(1)).toBe(true);
      expect(tplCtrl.includes(1)).toBe(true);

      // Single legitimate BOM + illegal XML 1.0 control char parses cleanly via sanitization (while compliance rejects \x01)
      const singleBomCtrl = mkBytesKmz(cat(BOM, tplCtrl), cat(BOM, wlClean));
      expect(parseKmzToMission(singleBomCtrl).mission.waypoints, `${label} single-BOM + ctrl`).toHaveLength(4);
      expect(validateDjiWpmlCompliance(singleBomCtrl, { strictTemplate: true }).compliant, `${label} single-BOM + ctrl lint`).toBe(false);

      // Double BOM (clean or with illegal control char) in template.kml OR waylines.wpml MUST be rejected
      for (const [caseName, z] of [
        ['double-BOM clean tpl', mkBytesKmz(cat(BOM, BOM, tplClean), wlClean)],
        ['double-BOM + ctrl tpl', mkBytesKmz(cat(BOM, BOM, tplCtrl), wlClean)],
        ['double-BOM + ctrl wl', mkBytesKmz(tplClean, cat(BOM, BOM, wlCtrl))],
      ] as const) {
        expect(() => parseKmzToMission(z), `${label} ${caseName} parse`).toThrow(/Malformed XML/i);
        expect(validateDjiWpmlCompliance(z, { strictTemplate: true }).compliant, `${label} ${caseName} lint`).toBe(false);
      }
    }
  });

  it('R6-B1: canSkipWaylinesPlacemarksParse does not drop passIndex on prefixed multi-folder <kml:Folder>', () => {
    const m = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm3e');
    m.waypoints = m.waypoints.slice(0, 4).map((wp, i) => ({ ...wp, index: i, passIndex: i < 2 ? 0 : 1 }));
    const exp = compileMissionToKmz(m, { djiStrictMode: true });
    // Replace Folder tags in waylines.wpml with namespace-prefixed <kml:Folder> and xmlns:kml
    const prefixedWl = exp.waylinesWpml
      .replace('<kml xmlns="http://www.opengis.net/kml/2.2"', '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:kml="http://www.opengis.net/kml/2.2"')
      .replace(/<Folder>/g, '<kml:Folder>')
      .replace(/<\/Folder>/g, '</kml:Folder>');
    const singleTpl = exp.templateKml;
    const kmz = zipSync({ 'wpmz/template.kml': strToU8(singleTpl), 'wpmz/waylines.wpml': strToU8(prefixedWl) });
    expect(validateDjiWpmlCompliance(kmz, { strictTemplate: true }).compliant).toBe(true);
    const parsedFast = parseKmzToMission(kmz);
    const kmzFull = zipSync({ 'wpmz/template.kml': strToU8(singleTpl), 'wpmz/waylines.wpml': strToU8(`${prefixedWl}<!--full-->`) });
    const parsedFull = parseKmzToMission(kmzFull);
    expect(parsedFast.mission.waypoints.map((w) => w.passIndex)).toEqual([0, 0, 1, 1]);
    expect(parsedFast.mission.waypoints.map((w) => w.passIndex)).toEqual(parsedFull.mission.waypoints.map((w) => w.passIndex));
    const recompiled = compileMissionToKmz(parsedFast.mission, { djiStrictMode: true });
    expect((recompiled.waylinesWpml.match(/<Folder>/g) ?? []).length).toBe(2);
  });
});
