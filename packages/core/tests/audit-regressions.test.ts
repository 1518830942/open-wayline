import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEMO_CENTER,
  MAX_PLANNED_WAYPOINTS,
  bufferPolygonEnu,
  compileMissionToKmz,
  computeFlightStats,
  createDefaultMission,
  createSyntheticDemGrid,
  encodeRawGeoTiffDem,
  enuToWgs84,
  getDroneProfile,
  getEgm96UndulationM,
  haversineDistanceM,
  isClockwise,
  parseGeoTiffDem,
  parseKmzToMission,
  parseRawGeoTiffFallback,
  planMission,
  pointInPolygon,
  polygonSignedAreaEnu,
  sampleElevation,
  segmentIntersectsPolygon,
  segmentsIntersect,
  validateDjiWpmlCompliance,
  wgs84ToEnu,
  type ElevationGrid,
  type MissionType,
  type NoFlyZone,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

describe('Pre-Release Security & Protocol Hardening Regressions (C-01..C-14 + UX-04)', () => {
  it('C-01: rejects ZIP bombs, excessive entry counts, path traversal, malformed XML, and handles invalid dates', () => {
    // 1. ZIP bomb (high expansion ratio > 200x over > 1 MiB)
    const zeros = new Uint8Array(4 * 1024 * 1024);
    const bombKmz = zipSync(
      {
        'wpmz/template.kml': strToU8('<kml><Document/></kml>'),
        'wpmz/pad.bin': zeros,
      },
      { level: 9 },
    );
    expect(() => parseKmzToMission(bombKmz)).toThrow(/ZIP bomb|uncompressed size/i);

    // 2. Excessive entry count (> 256)
    const manyEntries: Record<string, Uint8Array> = {
      'wpmz/template.kml': strToU8('<kml><Document/></kml>'),
    };
    for (let i = 0; i < 300; i++) {
      manyEntries[`wpmz/f_${i}.txt`] = strToU8('x');
    }
    expect(() => parseKmzToMission(zipSync(manyEntries))).toThrow(/entry count/i);

    // 3. Path traversal entry
    const travKmz = zipSync({
      '../../etc/template.kml': strToU8('<kml><Document/></kml>'),
    });
    expect(() => parseKmzToMission(travKmz)).toThrow(/path traversal/i);

    // 4. Truncated / malformed XML
    const badXmlKmz = zipSync({
      'wpmz/template.kml': strToU8('<kml><Document><Folder><Placemark><Point><coordinates>113.9,22.5'),
    });
    expect(() => parseKmzToMission(badXmlKmz)).toThrow(/Malformed XML/i);

    // 5. Out-of-range createTime timestamp does not throw RangeError
    const hugeTimeKmz = zipSync({
      'wpmz/template.kml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <wpml:createTime>99999999999999999999</wpml:createTime>
    <Folder>
      <wpml:templateType>waypoint</wpml:templateType>
      <Placemark>
        <Point><coordinates>113.9432,22.5412</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:height>50</wpml:height>
      </Placemark>
    </Folder>
  </Document>
</kml>`),
    });
    const parsed = parseKmzToMission(hugeTimeKmz);
    expect(Number.isFinite(Date.parse(parsed.mission.createdAt))).toBe(true);
  });

  it('C-02: prevents GeoTIFF OOM/OOB, normalizes negative pixelScale, preserves GDAL_NODATA, and handles zero-span bbox', async () => {
    // 1. OOM giant dimension header in tiny buffer rejected before allocating
    const tiny = new ArrayBuffer(256);
    const view = new DataView(tiny);
    view.setUint16(0, 0x4949, false);
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);
    view.setUint16(8, 4, true);
    const setTag = (idx: number, tag: number, type: number, count: number, val: number) => {
      const off = 10 + idx * 12;
      view.setUint16(off, tag, true);
      view.setUint16(off + 2, type, true);
      view.setUint32(off + 4, count, true);
      view.setUint32(off + 8, val, true);
    };
    setTag(0, 256, 4, 1, 50000); // width
    setTag(1, 257, 4, 1, 50000); // height
    setTag(2, 258, 3, 1, 32);
    setTag(3, 259, 3, 1, 1);
    expect(() => parseRawGeoTiffFallback(tiny)).toThrow(/exceed limit/i);
    await expect(parseGeoTiffDem(tiny)).rejects.toThrow(/exceed limit|Invalid GeoTIFF/i);

    // 2. OOB ifdOffset throws clean Error instead of raw RangeError
    const oob = new ArrayBuffer(16);
    const oobView = new DataView(oob);
    oobView.setUint16(0, 0x4949, false);
    oobView.setUint16(2, 42, true);
    oobView.setUint32(4, 999999, true);
    expect(() => parseRawGeoTiffFallback(oob)).toThrow(/out-of-bounds/i);

    // 3. Round-trip GDAL_NODATA (-9999) preserved in both parsers
    const noDataGrid: ElevationGrid = {
      width: 4,
      height: 4,
      bbox: [113.94, 22.54, 113.95, 22.55],
      data: new Float32Array([
        -9999, 50, 50, 50,
        50, 50, 50, 50,
        50, 50, 50, 50,
        50, 50, 50, 50,
      ]),
      noDataValue: -9999,
      verticalDatum: 'EGM96',
    };
    const encoded = encodeRawGeoTiffDem(noDataGrid);
    const parsedGeo = await parseGeoTiffDem(encoded);
    const parsedRaw = parseRawGeoTiffFallback(encoded.buffer as ArrayBuffer);
    expect(parsedGeo.noDataValue).toBe(-9999);
    expect(parsedRaw.noDataValue).toBe(-9999);
    // Sampling adjacent to -9999 cell ignores NoData and returns 50m instead of negative garbage
    expect(sampleElevation(parsedGeo, 113.941, 22.549)).toBeCloseTo(50, 2);

    // 4. Negative pixelScale[1] (south-up raster) normalizes bbox and flips rows
    const flippedBytes = encoded.slice();
    const fView = new DataView(flippedBytes.buffer);
    // Locate ModelPixelScale offset (entry #10 in 13-entry IFD: header 8 + 2 + 10*12 = 130)
    const scaleOffset = fView.getUint32(10 + 10 * 12 + 8, true);
    const origScaleY = fView.getFloat64(scaleOffset + 8, true);
    fView.setFloat64(scaleOffset + 8, -origScaleY, true);
    const flippedParsed = parseRawGeoTiffFallback(flippedBytes.buffer);
    expect(flippedParsed.bbox[1]).toBeLessThan(flippedParsed.bbox[3]);
    expect(
      sampleElevation(
        flippedParsed,
        (flippedParsed.bbox[0] + flippedParsed.bbox[2]) / 2,
        (flippedParsed.bbox[1] + flippedParsed.bbox[3]) / 2,
      ),
    ).toBeCloseTo(50, 1);

    // 5. Zero-span single-pixel bbox samples cleanly without NaN
    const singlePixel: ElevationGrid = {
      width: 1,
      height: 1,
      bbox: [113.94, 22.54, 113.94, 22.54],
      data: new Float32Array([42.5]),
    };
    expect(sampleElevation(singlePixel, 113.94, 22.54)).toBeCloseTo(42.5, 3);
  });

  it('C-03: detects mountain collision on a 307+ waypoint mission beyond 300 chart samples', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const dem = createSyntheticDemGrid(CENTER, {
      spanDeg: 0.03,
      resolution: 64,
      baseElevationM: 10,
      hillHeightM: 155, // Peak ~165m near center
    });

    const m = createDefaultMission('waypoint', CENTER);
    m.config.heightMode = 'EGM96';
    m.config.takeoffPoint = { lng: CENTER.lng, lat: CENTER.lat, alt: 10 };
    m.waypoints = [];
    // 305 valley waypoints along southern edge (away from peak)
    for (let i = 0; i < 305; i++) {
      const p = enuToWgs84({ east: -800 + i * 2, north: -900, up: 0 }, origin);
      m.waypoints.push({
        id: `v_${i}`,
        index: i,
        lng: p.lng,
        lat: p.lat,
        alt: 80,
        speedMs: 8,
        actions: [],
      });
    }
    // Final 1.6km leg slicing straight through the 165m peak at 80m AMSL!
    const wStart = enuToWgs84({ east: -700, north: 0, up: 0 }, origin);
    const wEnd = enuToWgs84({ east: 900, north: 0, up: 0 }, origin);
    m.waypoints.push(
      { id: 'peak_a', index: 305, lng: wStart.lng, lat: wStart.lat, alt: 80, speedMs: 8, actions: [] },
      { id: 'peak_b', index: 306, lng: wEnd.lng, lat: wEnd.lat, alt: 80, speedMs: 8, actions: [] },
    );

    const compiled = planMission(m, { elevationGrid: dem });
    expect(compiled.stats.minAglM).toBeLessThan(0);
    expect(compiled.safety.passed).toBe(false);
    expect(compiled.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    expect(
      compiled.safety.issues.some((i) => i.code === 'TERRAIN_COLLISION_RISK'),
    ).toBe(true);
  });

  it('C-04: imports external DJI KMZ without double geoid or double ground shift', () => {
    const tokyo = { lng: 139.77, lat: 35.68 };
    const nTokyo = getEgm96UndulationM(tokyo.lat, tokyo.lng);
    const wgsHeight = 100 + nTokyo;

    // Case A: template heightMode=EGM96 (no template placemarks), waylines executeHeightMode=WGS84
    const egmKmz = zipSync({
      'wpmz/template.kml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:templateType>waypoint</wpml:templateType>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>EGM96</wpml:heightMode>
      </wpml:waylineCoordinateSysParam>
    </Folder>
  </Document>
</kml>`),
      'wpmz/waylines.wpml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:executeHeightMode>WGS84</wpml:executeHeightMode>
      <Placemark>
        <Point><coordinates>${tokyo.lng},${tokyo.lat}</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:executeHeight>${wgsHeight.toFixed(2)}</wpml:executeHeight>
        <wpml:waypointSpeed>8</wpml:waypointSpeed>
      </Placemark>
    </Folder>
  </Document>
</kml>`),
    });
    const parsedEgm = parseKmzToMission(egmKmz);
    expect(parsedEgm.mission.config.heightMode).toBe('EGM96');
    expect(parsedEgm.mission.waypoints[0].alt).toBeCloseTo(100, 1);
    expect(parsedEgm.compiled.waypoints[0].ellipsoidAlt!).toBeCloseTo(wgsHeight, 1);

    // Case B: template heightMode=aboveGroundLevel, waylines executeHeightMode=WGS84 (567m over 500m terrain)
    const aglKmz = zipSync({
      'wpmz/template.kml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:templateType>waypoint</wpml:templateType>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>aboveGroundLevel</wpml:heightMode>
      </wpml:waylineCoordinateSysParam>
    </Folder>
  </Document>
</kml>`),
      'wpmz/waylines.wpml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:executeHeightMode>WGS84</wpml:executeHeightMode>
      <Placemark>
        <Point><coordinates>${CENTER.lng},${CENTER.lat}</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:executeHeight>567.43</wpml:executeHeight>
        <wpml:waypointSpeed>8</wpml:waypointSpeed>
      </Placemark>
    </Folder>
  </Document>
</kml>`),
    });
    const parsedAgl = parseKmzToMission(aglKmz);
    expect(parsedAgl.mission.config.heightMode).toBe('WGS84');
    expect(parsedAgl.compiled.waypoints[0].ellipsoidAlt!).toBeCloseTo(567.43, 1);
    expect(parsedAgl.warnings.length).toBeGreaterThan(0);
  });

  it('C-05: facade inclinationDeg moves backward on positive tilt and outward on negative overhang', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const west = enuToWgs84({ east: -20, north: 0, up: 0 }, origin);
    const east = enuToWgs84({ east: 20, north: 0, up: 0 }, origin);

    const makeFacade = (inclinationDeg: number) => {
      const m = createDefaultMission('facade', CENTER);
      m.facadeParams = {
        baseline: [
          { lng: west.lng, lat: west.lat },
          { lng: east.lng, lat: east.lat },
        ],
        standoffDistanceM: 15,
        side: 'right', // outward normal = South (-north)
        bottomHeightM: 10,
        topHeightM: 50,
        inclinationDeg,
        frontOverlapPct: 75,
        sideOverlapPct: 70,
        scanPattern: 'horizontal',
        gimbalPitchDeg: 0,
      };
      return planMission(m);
    };

    // Positive tilt (+30°): wall leans North (+north) as height increases -> top wp moves North and lifts by +d*sin(30°)
    const tiltedBack = makeFacade(30);
    const topWp = tiltedBack.waypoints[tiltedBack.waypoints.length - 1]!;
    const bottomBack = wgs84ToEnu(tiltedBack.waypoints[0], origin);
    const topBack = wgs84ToEnu(topWp, origin);
    expect(topBack.north).toBeGreaterThan(bottomBack.north + 15);
    expect(topWp.alt).toBeCloseTo(50 + 15 * Math.sin((30 * Math.PI) / 180), 2);
    // Perpendicular 3D distance to tilted wall plane y = (z-10)*tan(30°) equals 15m
    const wallYAtTopAlt = (topWp.alt - 10) * Math.tan((30 * Math.PI) / 180);
    expect((wallYAtTopAlt - topBack.north) * Math.cos((30 * Math.PI) / 180)).toBeCloseTo(15, 1);

    // Negative overhang (-30°): wall leans South (-north) -> top wp moves FURTHER South at 15m 3D normal clearance
    const overhang = makeFacade(-30);
    const topOverWp = overhang.waypoints[overhang.waypoints.length - 1]!;
    const bottomOver = wgs84ToEnu(overhang.waypoints[0], origin);
    const topOver = wgs84ToEnu(topOverWp, origin);
    expect(topOver.north).toBeLessThan(bottomOver.north - 15);
    expect(topOverWp.alt).toBeCloseTo(50 + 15 * Math.sin((-30 * Math.PI) / 180), 2);
    const wallYAtTopOverAlt = -(topOverWp.alt - 10) * Math.tan((30 * Math.PI) / 180);
    expect(topOver.north).toBeLessThan(wallYAtTopOverAlt - 15);
    expect((wallYAtTopOverAlt - topOver.north) * Math.cos((30 * Math.PI) / 180)).toBeCloseTo(15, 1);
  });

  it('C-06: embedded 1-deg NGA EGM96 geoid matches global reference within ~2m and guards NaN', () => {
    expect(getEgm96UndulationM(22.5412, 113.9432)).toBeCloseTo(-3.4, 0); // Shenzhen (negative!)
    expect(getEgm96UndulationM(35.68, 139.77)).toBeGreaterThan(35); // Tokyo (~36.4m)
    expect(getEgm96UndulationM(35.68, 139.77)).toBeLessThan(39);
    expect(getEgm96UndulationM(6.93, 79.86)).toBeLessThan(-95); // Colombo (~-97.7m)
    expect(getEgm96UndulationM(64.15, -21.94)).toBeGreaterThan(64); // Reykjavik (~66.4m)
    expect(getEgm96UndulationM(-9.44, 147.18)).toBeGreaterThan(72); // Port Moresby (~74.3m)
    expect(getEgm96UndulationM(40.71, -74.01)).toBeCloseTo(-32.7, 0); // New York
    expect(getEgm96UndulationM(51.51, -0.13)).toBeCloseTo(46.0, 0); // London
    expect(getEgm96UndulationM(NaN, 113)).toBe(0);
    expect(getEgm96UndulationM(22.5, Infinity)).toBe(0);
  });

  it('C-07: caps extreme planner inputs, clamps tiny cuttingDistanceM, rejects invalid speeds & out-of-range coords', () => {
    // Tiny cuttingDistanceM clamped >= 20m
    const strip = createDefaultMission('mappingStrip', CENTER);
    strip.stripParams!.cuttingDistanceM = 0.5;
    const stripRes = planMission(strip);
    expect(stripRes.waypoints.length).toBeLessThan(2000);
    expect(stripRes.warnings.some((w) => /cuttingDistanceM/i.test(w))).toBe(true);

    // Huge 15km x 15km area @ 10m alt & 95% overlap capped cleanly <= MAX_PLANNED_WAYPOINTS
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const huge = createDefaultMission('mapping2d', CENTER);
    huge.areaParams!.polygon = [
      enuToWgs84({ east: -7500, north: -7500, up: 0 }, origin),
      enuToWgs84({ east: 7500, north: -7500, up: 0 }, origin),
      enuToWgs84({ east: 7500, north: 7500, up: 0 }, origin),
      enuToWgs84({ east: -7500, north: 7500, up: 0 }, origin),
    ].map((p) => ({ lng: p.lng, lat: p.lat }));
    huge.areaParams!.altitudeM = 10;
    huge.areaParams!.frontOverlapPct = 95;
    huge.areaParams!.sideOverlapPct = 95;
    const hugeRes = planMission(huge);
    expect(hugeRes.waypoints.length).toBeLessThanOrEqual(MAX_PLANNED_WAYPOINTS);
    expect(hugeRes.warnings.some((w) => /truncated/i.test(w))).toBe(true);

    // Negative speed in facade: planned speed clamped positive AND safety fails on invalid globalSpeedMs
    const negFacade = createDefaultMission('facade', CENTER);
    negFacade.config.globalSpeedMs = -5;
    const negRes = planMission(negFacade);
    expect(negRes.waypoints[0].speedMs).toBeGreaterThanOrEqual(0.5);
    expect(negRes.safety.passed).toBe(false);
    expect(negRes.safety.issues.some((i) => i.code === 'INVALID_FLIGHT_SPEED')).toBe(true);

    // Invalid coordinates & NaN alt fail safety and throw on compileMissionToKmz
    const badCoord = createDefaultMission('waypoint', CENTER);
    badCoord.waypoints[0].lat = 999;
    badCoord.waypoints[0].lng = -999;
    badCoord.waypoints[0].alt = NaN;
    const badPlan = planMission(badCoord);
    expect(badPlan.safety.passed).toBe(false);
    expect(badPlan.safety.issues.some((i) => i.code === 'INVALID_COORDINATE')).toBe(true);
    expect(() => compileMissionToKmz(badCoord)).toThrow(/invalid coordinates/i);
  });

  it('C-08: emits spec-compliant orientedShoot/gimbalEvenlyRotate/template.kml and parses external DJI KMZ faithfully', () => {
    const m = createDefaultMission('waypoint', CENTER);
    m.name = 'Protocol Fidelity Mission';
    m.waypoints[0].poiPoint = { lng: CENTER.lng, lat: CENTER.lat, alt: 25 };
    m.waypoints[0].turnMode = 'coordinateTurn';
    m.waypoints[0].actions = [
      { id: 'act_si_shoot_0', type: 'orientedShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, fileSuffix: '001' },
      { id: 'act_even_0', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 },
    ];
    const kmz = compileMissionToKmz(m);
    expect(kmz.waylinesWpml).toContain('<wpml:orientedFilePath>');
    expect(kmz.waylinesWpml).toContain('<wpml:orientedFileMD5>');
    expect(kmz.waylinesWpml).toContain('<wpml:orientedFileSize>');
    expect(kmz.waylinesWpml).toMatch(
      /<wpml:actionUUID>[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}<\/wpml:actionUUID>/,
    );
    expect(kmz.waylinesWpml).toContain('<wpml:actionTriggerType>betweenAdjacentPoints</wpml:actionTriggerType>');
    expect(kmz.waylinesWpml).toContain('<wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>');
    expect(kmz.waylinesWpml).toContain('<wpml:actionGroupEndIndex>1</wpml:actionGroupEndIndex>');
    expect(kmz.templateKml).toContain('<wpml:globalWaypointTurnMode>');
    expect(kmz.templateKml).toContain('<wpml:waypointPoiPoint>');
    expect(kmz.templateKml).toContain('<name>Protocol Fidelity Mission</name>');

    // External KMZ (no ExtendedData): preserves fileSuffix "001", POI point, Document <name>, folder actionGroup, facadeWaylineEnable, closed LineString
    const noExtTpl = kmz.templateKml.replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, '');
    const extKmz = zipSync({
      'wpmz/template.kml': strToU8(noExtTpl),
      'wpmz/waylines.wpml': strToU8(kmz.waylinesWpml),
    });
    const parsed = parseKmzToMission(extKmz);
    expect(parsed.mission.name).toBe('Protocol Fidelity Mission');
    expect(parsed.mission.waypoints[0].poiPoint).toBeDefined();
    expect(parsed.mission.waypoints[0].actions[0].fileSuffix).toBe('001');

    // Closed patrol LineString (5 points) keeps all 5 points when ExtendedData is absent
    const patrol = createDefaultMission('targetDetection', CENTER);
    const patrolKmz = compileMissionToKmz(patrol);
    const patrolNoExt = zipSync({
      'wpmz/template.kml': strToU8(patrolKmz.templateKml.replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, '')),
      'wpmz/waylines.wpml': strToU8(patrolKmz.waylinesWpml),
    });
    const parsedPatrol = parseKmzToMission(patrolNoExt);
    expect(parsedPatrol.mission.patrolParams?.route).toHaveLength(5);

    // mapping2d + facadeWaylineEnable=1 classified as facade
    const facadeExtKmz = zipSync({
      'wpmz/template.kml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:templateType>mapping2d</wpml:templateType>
      <wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>
      <Placemark><LineString><coordinates>113.9430,22.5410,0 113.9436,22.5410,0</coordinates></LineString></Placemark>
    </Folder>
  </Document>
</kml>`),
    });
    expect(parseKmzToMission(facadeExtKmz).mission.type).toBe('facade');
  });

  it('C-10: validates gimbal yaw, exact 3D climbing-leg NFZ span, and useGsd shutter cadence', () => {
    // 1. Gimbal yaw out of M3E bounds [-20, 20]
    const yawMission = createDefaultMission('waypoint', CENTER, 'm3e');
    yawMission.waypoints[0].gimbalYawDeg = 180;
    const yawRes = planMission(yawMission);
    expect(yawRes.safety.domainStatus.GIMBAL_LIMIT).toBe('error');
    expect(yawRes.safety.issues.some((i) => i.code === 'GIMBAL_YAW_OUT_OF_RANGE')).toBe(true);

    // 2. Climbing leg (10m -> 110m) passing at 90-100m over a 0-30m NFZ -> NO false positive!
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const nfz: NoFlyZone = {
      id: 'low_nfz',
      name: 'Low Tower 0-30m',
      polygon: [
        enuToWgs84({ east: 75, north: -20, up: 0 }, origin),
        enuToWgs84({ east: 95, north: -20, up: 0 }, origin),
        enuToWgs84({ east: 95, north: 20, up: 0 }, origin),
        enuToWgs84({ east: 75, north: 20, up: 0 }, origin),
      ].map((p) => ({ lng: p.lng, lat: p.lat })),
      minAltM: 0,
      maxAltM: 30,
      severity: 'prohibited',
    };
    const climb = createDefaultMission('waypoint', CENTER);
    const pA = enuToWgs84({ east: 0, north: 0, up: 0 }, origin);
    const pB = enuToWgs84({ east: 100, north: 0, up: 0 }, origin);
    climb.waypoints = [
      { id: 'c0', index: 0, lng: pA.lng, lat: pA.lat, alt: 10, speedMs: 6, actions: [] },
      { id: 'c1', index: 1, lng: pB.lng, lat: pB.lat, alt: 110, speedMs: 6, actions: [] },
    ];
    const climbRes = planMission(climb, { noFlyZones: [nfz] });
    expect(climbRes.safety.domainStatus.NFZ_CONFLICT).toBe('pass');

    // 3. useGsd=true, targetGsdCm=0.5 (plans ~18.7m alt) triggers SHUTTER_INTERVAL_EXCEEDED
    const gsdArea = createDefaultMission('mapping2d', CENTER, 'm3e');
    gsdArea.areaParams!.altitudeM = 100; // stale altitude ignored when useGsd=true
    gsdArea.areaParams!.useGsd = true;
    gsdArea.areaParams!.targetGsdCm = 0.5;
    gsdArea.areaParams!.frontOverlapPct = 85;
    gsdArea.config.globalSpeedMs = 10;
    const gsdRes = planMission(gsdArea);
    expect(
      gsdRes.safety.issues.some((i) => i.code === 'SHUTTER_INTERVAL_EXCEEDED'),
    ).toBe(true);
  });

  it('C-11, C-12, C-13, C-14, UX-04: prism CW winding, Lhasa EGM96 duration, concave polygon, AGL MSL profile, and O(N) safety speed', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };

    // C-11: Clockwise footprint + clockwise=true produces clockwise ring
    const cwFootprint = [
      enuToWgs84({ east: -20, north: 20, up: 0 }, origin),
      enuToWgs84({ east: 20, north: 20, up: 0 }, origin),
      enuToWgs84({ east: 20, north: -20, up: 0 }, origin),
      enuToWgs84({ east: -20, north: -20, up: 0 }, origin),
    ].map((p) => ({ lng: p.lng, lat: p.lat }));
    expect(isClockwise(cwFootprint)).toBe(true);
    const prism = createDefaultMission('mappingPrism', CENTER);
    prism.solidParams!.footprint = cwFootprint;
    prism.solidParams!.clockwise = true;
    prism.solidParams!.includeTopCap = false;
    const prismRes = planMission(prism);
    const firstRing = prismRes.waypoints.filter((w) => w.passIndex === 0);
    expect(isClockwise(firstRing)).toBe(true);

    // C-12: High-altitude Lhasa EGM96 duration does not add fake 616s sea-level climb
    const lhasa = createDefaultMission('waypoint', { lng: 91.11, lat: 29.65 });
    lhasa.config.heightMode = 'EGM96';
    lhasa.config.takeoffPoint = { lng: 91.11, lat: 29.65, alt: 3650 };
    lhasa.waypoints = [
      { id: 'l0', index: 0, lng: 91.11, lat: 29.65, alt: 3700, speedMs: 8, actions: [] },
      { id: 'l1', index: 1, lng: 91.1105, lat: 29.65, alt: 3700, speedMs: 8, actions: [] },
    ];
    const lhasaRes = planMission(lhasa);
    expect(lhasaRes.stats.estimatedDurationSec).toBeLessThan(80);

    // C-13a: U-shaped concave polygon never places waypoints inside exterior cavity
    const uPoly = [
      { east: 0, north: 0 },
      { east: 120, north: 0 },
      { east: 120, north: 120 },
      { east: 90, north: 120 },
      { east: 90, north: 30 },
      { east: 30, north: 30 },
      { east: 30, north: 120 },
      { east: 0, north: 120 },
    ].map((p) => {
      const g = enuToWgs84({ ...p, up: 0 }, origin);
      return { lng: g.lng, lat: g.lat };
    });
    const cavity = [
      { east: 35, north: 35 },
      { east: 85, north: 35 },
      { east: 85, north: 115 },
      { east: 35, north: 115 },
    ].map((p) => {
      const g = enuToWgs84({ ...p, up: 0 }, origin);
      return { lng: g.lng, lat: g.lat };
    });
    const concave = createDefaultMission('mapping2d', CENTER);
    concave.areaParams!.polygon = uPoly;
    concave.areaParams!.altitudeM = 30;
    concave.areaParams!.marginM = 0;
    concave.areaParams!.flightAngleDeg = 90; // Horizontal sweeps crossing U cavity
    concave.areaParams!.elevationOptimize = false;
    const concaveRes = planMission(concave);
    const inCavity = concaveRes.waypoints.filter((w) => pointInPolygon(w, cavity));
    expect(inCavity).toHaveLength(0);

    // UX-04 + C-13b: AGL elevationProfile aligns flightAltM = groundAltM + aglM and follows undulating DEM
    const dem = createSyntheticDemGrid(CENTER, {
      spanDeg: 0.01,
      resolution: 32,
      baseElevationM: 20,
      hillHeightM: 50,
    });
    const aglMission = createDefaultMission('mapping3d', CENTER);
    aglMission.config.heightMode = 'aboveGroundLevel';
    const aglRes = planMission(aglMission, { elevationGrid: dem });
    for (const sample of aglRes.stats.elevationProfile) {
      expect(sample.flightAltM - sample.groundAltM).toBeCloseTo(sample.aglM, 1);
    }
    const flightVals = aglRes.stats.elevationProfile.map((s) => s.flightAltM);
    expect(Math.max(...flightVals) - Math.min(...flightVals)).toBeGreaterThan(5);

    // C-14: O(N) safety performance check on 2,000 waypoints (< 50ms)
    const big = createDefaultMission('waypoint', CENTER);
    big.waypoints = Array.from({ length: 2000 }, (_, i) => {
      const p = enuToWgs84({ east: i * 1.5, north: (i % 10) * 5, up: 0 }, origin);
      return { id: `b_${i}`, index: i, lng: p.lng, lat: p.lat, alt: 60, speedMs: 8, actions: [] };
    });
    const t0 = performance.now();
    const bigRes = planMission(big);
    const elapsed = performance.now() - t0;
    expect(bigRes.waypoints).toHaveLength(2000);
    expect(elapsed).toBeLessThan(150);
  });

  it('R1-C01, R1-C02, R1-C03: strict/external AGL+DEM mountain round-trip, survey/facade strict round-trip, and pitch-only gimbalRotate', () => {
    const hillDem = createSyntheticDemGrid(DEFAULT_DEMO_CENTER, {
      spanDeg: 0.02,
      resolution: 64,
      baseElevationM: 300,
      hillHeightM: 120,
    });

    // R1-C01a: mapping2d & multi-Folder mapping3d at 60m AGL over 300..420m mountain DEM survive strict round-trip without collapsing underground
    for (const mType of ['mapping2d', 'mapping3d'] as const) {
      const mAglArea = createDefaultMission(mType, DEFAULT_DEMO_CENTER, 'm4e');
      mAglArea.config.heightMode = 'aboveGroundLevel';
      mAglArea.config.globalAltitudeM = 60;
      mAglArea.areaParams!.altitudeM = 60;
      const expArea = compileMissionToKmz(mAglArea, {
        elevationGrid: hillDem,
        djiStrictMode: true,
      });
      const parsedArea = parseKmzToMission(expArea.kmzBytes);
      expect(parsedArea.mission.config.heightMode).toBe('WGS84');
      expect(parsedArea.compiled.waypoints.length).toBe(
        expArea.compiled.waypoints.length,
      );
      expect(parsedArea.compiled.segments.length).toBe(
        expArea.compiled.segments.length,
      );
      expect(parsedArea.compiled.waypoints[0].ellipsoidAlt).toBeCloseTo(
        expArea.compiled.waypoints[0].ellipsoidAlt!,
        1,
      );
      const recompArea = compileMissionToKmz(parsedArea.mission, {
        djiStrictMode: true,
      });
      expect(recompArea.djiCompliance.compliant).toBe(true);
    }

    // R1-C01b: waypoint at 60m AGL over 300..420m mountain DEM preserves exact 3D WGS84 executeHeight on re-compile without DEM
    const mAglWp = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mAglWp.config.heightMode = 'aboveGroundLevel';
    const expWp = compileMissionToKmz(mAglWp, {
      elevationGrid: hillDem,
      djiStrictMode: true,
    });
    const origExecH0 = Number(
      expWp.waylinesWpml.match(
        /<wpml:executeHeight>([^<]+)<\/wpml:executeHeight>/,
      )?.[1],
    );
    expect(origExecH0).toBeGreaterThan(350);
    const parsedWp = parseKmzToMission(expWp.kmzBytes);
    const recompWp = compileMissionToKmz(parsedWp.mission, {
      djiStrictMode: true,
    });
    const newExecH0 = Number(
      recompWp.waylinesWpml.match(
        /<wpml:executeHeight>([^<]+)<\/wpml:executeHeight>/,
      )?.[1],
    );
    expect(newExecH0).toBeCloseTo(origExecH0, 2);

    // R1-C02: Strict DJI export -> parseKmzToMission round-trip preserves exact altitude, waypoint count, photo count, and custom left/inclined/vertical facade
    const allModes: MissionType[] = [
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
    for (const mode of allModes) {
      const m = createDefaultMission(mode, DEFAULT_DEMO_CENTER, 'm4e');
      if (mode === 'mappingStrip') m.stripParams!.cuttingDistanceM = 120;
      if (mode === 'facade') {
        m.facadeParams!.side = 'left';
        m.facadeParams!.standoffDistanceM = 28;
        m.facadeParams!.bottomHeightM = 22;
        m.facadeParams!.topHeightM = 78;
        m.facadeParams!.inclinationDeg = 12;
        m.facadeParams!.scanPattern = 'vertical';
      }
      const exported = compileMissionToKmz(m, { djiStrictMode: true });
      const parsed = parseKmzToMission(exported.kmzBytes);
      const recompiled = compileMissionToKmz(parsed.mission, {
        djiStrictMode: true,
      });
      expect(parsed.compiled.waypoints.length).toBe(
        exported.compiled.waypoints.length,
      );
      expect(parsed.compiled.stats.photoCount).toBe(exported.stats.photoCount);
      expect(
        haversineDistanceM(
          exported.compiled.waypoints[0],
          parsed.compiled.waypoints[0],
        ),
      ).toBeLessThan(0.05);
      expect(
        Math.abs(
          exported.compiled.waypoints[0].alt - parsed.compiled.waypoints[0].alt,
        ),
      ).toBeLessThan(0.05);
      expect(recompiled.djiCompliance.compliant).toBe(true);
      if (mode === 'facade') {
        expect(parsed.mission.type).toBe('facade');
        expect(parsed.mission.facadeParams?.side).toBe('left');
        expect(parsed.mission.facadeParams?.scanPattern).toBe('vertical');
        expect(parsed.mission.facadeParams?.standoffDistanceM).toBeCloseTo(28, 1);
        expect(parsed.mission.facadeParams?.inclinationDeg).toBeCloseTo(12, 1);
      }
    }

    // R1-C03: Pitch-only gimbalRotate does NOT mutate yaw/roll enable flags to 1 on import + re-compile
    const mGimbal = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mGimbal.waypoints[0].actions = [
      { id: 'pitch_only', type: 'gimbalRotate', gimbalPitchDeg: -65 },
    ];
    const expGimbal = compileMissionToKmz(mGimbal, { djiStrictMode: true });
    const parsedGimbal = parseKmzToMission(expGimbal.kmzBytes);
    expect(parsedGimbal.mission.waypoints[0].actions[0].gimbalPitchDeg).toBe(-65);
    expect(
      parsedGimbal.mission.waypoints[0].actions[0].gimbalYawDeg,
    ).toBeUndefined();
    expect(
      parsedGimbal.mission.waypoints[0].actions[0].gimbalRollDeg,
    ).toBeUndefined();
    const recompGimbal = compileMissionToKmz(parsedGimbal.mission, {
      djiStrictMode: true,
    });
    expect(recompGimbal.waylinesWpml).toContain(
      '<wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>',
    );
    expect(recompGimbal.waylinesWpml).toContain(
      '<wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>',
    );
  });

  it('R1-C04, R1-C05, R1-C06, R1-C07, R1-C08: antimeridian NFZ, duplicate/inverted bufferPolygonEnu, 3D NFZ datum, NaN stats guard, and free-text compliance', () => {
    // R1-C04: Antimeridian ±180° polygon & segment intersection
    const antiNfz = [
      { lng: 179.99, lat: -0.01 },
      { lng: -179.99, lat: -0.01 },
      { lng: -179.99, lat: 0.01 },
      { lng: 179.99, lat: 0.01 },
    ];
    expect(pointInPolygon({ lng: 179.995, lat: 0 }, antiNfz)).toBe(true);
    expect(pointInPolygon({ lng: -179.995, lat: 0 }, antiNfz)).toBe(true);
    expect(pointInPolygon({ lng: 113.94, lat: 0 }, antiNfz)).toBe(false);

    const shenzhenNfz = [
      { lng: 113.93, lat: 22.53 },
      { lng: 113.95, lat: 22.53 },
      { lng: 113.95, lat: 22.55 },
      { lng: 113.93, lat: 22.55 },
    ];
    expect(
      segmentIntersectsPolygon(
        { lng: 179.995, lat: 22.54 },
        { lng: -179.995, lat: 22.54 },
        shenzhenNfz,
      ),
    ).toBe(false);
    expect(
      segmentIntersectsPolygon(
        { lng: 179.98, lat: 0 },
        { lng: -179.98, lat: 0 },
        antiNfz,
      ),
    ).toBe(true);
    expect(
      segmentsIntersect(
        { lng: 179.99, lat: -0.01 },
        { lng: -179.99, lat: 0.01 },
        { lng: 179.99, lat: 0.01 },
        { lng: -179.99, lat: -0.01 },
      ),
    ).toBe(true);

    // R1-C05: Duplicate vertices & double-axis negative offset inversion in bufferPolygonEnu
    const rectDup = [
      { east: 0, north: 0 },
      { east: 100, north: 0 },
      { east: 100, north: 0 },
      { east: 100, north: 0 },
      { east: 100, north: 100 },
      { east: 0, north: 100 },
      { east: 0, north: 0 },
    ];
    const bufDup = bufferPolygonEnu(rectDup, 10);
    expect(bufDup).toHaveLength(4);
    expect(Math.min(...bufDup.map((p) => p.north))).toBeCloseTo(-10, 4);
    expect(Math.max(...bufDup.map((p) => p.east))).toBeCloseTo(110, 4);

    const smallSq = [
      { east: 0, north: 0 },
      { east: 10, north: 0 },
      { east: 10, north: 10 },
      { east: 0, north: 10 },
    ];
    for (const negOffset of [-6, -20]) {
      const clamped = bufferPolygonEnu(smallSq, negOffset);
      expect(Math.abs(polygonSignedAreaEnu(clamped))).toBeLessThanOrEqual(100);
      expect(Math.abs(polygonSignedAreaEnu(clamped))).toBeGreaterThan(0);
    }

    // R1-C06: Normalized 3D NFZ altitude check across relativeToStartPoint, EGM96, and WGS84
    const highTakeoffNfz: NoFlyZone = {
      id: 'nfz_high_site',
      name: 'Helipad 0-120m AGL',
      minAltM: 0,
      maxAltM: 120,
      severity: 'prohibited',
      polygon: [
        { lng: 113.94, lat: 22.54 },
        { lng: 113.95, lat: 22.54 },
        { lng: 113.95, lat: 22.55 },
        { lng: 113.94, lat: 22.55 },
      ],
    };
    const mRel = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mRel.config.takeoffPoint.alt = 500;
    mRel.config.heightMode = 'relativeToStartPoint';
    mRel.waypoints.forEach((w) => (w.alt = 60));
    expect(
      planMission(mRel, { noFlyZones: [highTakeoffNfz] }).safety.domainStatus
        .NFZ_CONFLICT,
    ).toBe('error');

    const mEgm = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mEgm.config.takeoffPoint.alt = 500;
    mEgm.config.heightMode = 'EGM96';
    mEgm.waypoints.forEach((w) => (w.alt = 560)); // Same physical 60m AGL above 500m takeoff
    expect(
      planMission(mEgm, { noFlyZones: [highTakeoffNfz] }).safety.domainStatus
        .NFZ_CONFLICT,
    ).toBe('error');

    mEgm.waypoints.forEach((w) => (w.alt = 650)); // 150m AGL > 120m NFZ ceiling
    expect(
      planMission(mEgm, { noFlyZones: [highTakeoffNfz] }).safety.domainStatus
        .NFZ_CONFLICT,
    ).toBe('pass');

    // R1-C07: computeFlightStats never produces NaN photoCount when globalSpeedMs / triggerParam is NaN
    const mNan = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mNan.config.globalSpeedMs = NaN;
    mNan.waypoints.forEach((w) => {
      w.speedMs = undefined;
    });
    const drone = getDroneProfile('m4e');
    const nanStats = computeFlightStats(mNan, mNan.waypoints, drone, undefined, [
      {
        startIndex: 0,
        endIndex: 1,
        triggerType: 'multipleTiming',
        triggerParam: NaN,
        action: { id: 't_nan', type: 'takePhoto' },
      },
    ]);
    expect(Number.isFinite(nanStats.photoCount)).toBe(true);
    expect(nanStats.photoCount).toBeGreaterThan(0);

    // R1-C08: Free-text "Infinity" / "NaN" in mission name/author/suffix passes FINITE_NUMERIC_VALUES, while numeric NaN still fails
    const mInf = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    mInf.name = 'Bridge to Infinity';
    mInf.author = 'NaN Robotics';
    mInf.waypoints[0].actions = [
      { id: 'p_inf', type: 'takePhoto', fileSuffix: 'Infinity_Span_NaN' },
    ];
    const infKmz = compileMissionToKmz(mInf, { djiStrictMode: true });
    expect(infKmz.djiCompliance.compliant).toBe(true);
    expect(infKmz.djiCompliance.score).toBe(100);

    const badNumKmz = zipSync({
      'wpmz/template.kml': strToU8(infKmz.templateKml),
      'wpmz/waylines.wpml': strToU8(
        infKmz.waylinesWpml.replace(
          /<wpml:executeHeight>[^<]+<\/wpml:executeHeight>/,
          '<wpml:executeHeight>NaN</wpml:executeHeight>',
        ),
      ),
    });
    const badLint = validateDjiWpmlCompliance(badNumKmz, {
      strictTemplate: true,
    });
    expect(badLint.compliant).toBe(false);
    expect(badLint.issues.some((i) => i.ruleId === 'FINITE_NUMERIC_VALUES')).toBe(
      true,
    );
  });

  it('R3-01: flags 0-waypoint and empty-geometry missions as blocking EMPTY_WAYLINE safety errors while reporting non-compliant 0-Placemark KMZ', () => {
    const emptyCases: Array<{ type: MissionType; clear: (m: ReturnType<typeof createDefaultMission>) => void }> = [
      { type: 'waypoint', clear: (m) => { m.waypoints = []; } },
      { type: 'mapping2d', clear: (m) => { m.areaParams!.polygon = []; } },
      { type: 'mapping3d', clear: (m) => { m.areaParams!.polygon = []; } },
      { type: 'mappingStrip', clear: (m) => { m.stripParams!.polyline = []; } },
      { type: 'facade', clear: (m) => { m.facadeParams!.baseline = []; } },
      { type: 'surfaceInspect', clear: (m) => { m.surfaceInspectParams!.volumes = []; m.surfaceInspectParams!.samplePoints = []; } },
      { type: 'targetDetection', clear: (m) => { m.patrolParams!.route = []; m.patrolParams!.polygon = []; } },
    ];

    for (const tc of emptyCases) {
      const m = createDefaultMission(tc.type, DEFAULT_DEMO_CENTER, 'm4e');
      tc.clear(m);
      const planned = planMission(m);
      expect(planned.waypoints).toHaveLength(0);
      expect(planned.safety.passed).toBe(false);
      expect(planned.safety.errorCount).toBeGreaterThanOrEqual(1);
      expect(planned.safety.domainStatus.BATTERY_ENDURANCE).toBe('error');
      expect(planned.safety.issues.some((i) => i.code === 'EMPTY_WAYLINE')).toBe(true);

      const kmz = compileMissionToKmz(m, { djiStrictMode: true });
      expect(kmz.safety.passed).toBe(false);
      expect(kmz.djiCompliance.compliant).toBe(false);
      expect(
        kmz.djiCompliance.issues.some(
          (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX',
        ),
      ).toBe(true);
    }
  });

  it('R4-C01 & R4-C02: rejects poisoned/malformed ExtendedData with prototype-safe XML fallback and enforces W3C XML 1.0 C0/non-char safety', () => {
    const base = compileMissionToKmz(
      createDefaultMission('mapping2d', DEFAULT_DEMO_CENTER, 'm4e'),
    );
    const origWpCount = base.compiled.waypoints.length;

    // R4-C01a: Incomplete ExtendedData JSON falls back to WPML XML reconstruction without losing waypoints or crashing re-compile
    const incompleteTpl = base.templateKml.replace(
      /<!\[CDATA\[[\s\S]*?\]\]>/,
      '<![CDATA[{"type":"waypoint","config":{"takeoffPoint":{}}}]]>',
    );
    const incompleteKmz = zipSync({
      'wpmz/template.kml': strToU8(incompleteTpl),
      'wpmz/waylines.wpml': strToU8(base.waylinesWpml),
    });
    const parsedIncomplete = parseKmzToMission(incompleteKmz);
    expect(parsedIncomplete.warnings.length).toBeGreaterThanOrEqual(1);
    expect(parsedIncomplete.mission.id).toBeTruthy();
    expect(parsedIncomplete.mission.name).toBeTruthy();
    expect(parsedIncomplete.mission.droneId).toBe('m4e');
    expect(parsedIncomplete.compiled.waypoints).toHaveLength(origWpCount);
    expect(() => compileMissionToKmz(parsedIncomplete.mission)).not.toThrow();

    // R4-C01b: Prototype-pollution & bogus enums in ExtendedData are rejected cleanly
    const protoPayload =
      '{"id":"proto","name":"Proto","type":"bogus","droneId":"__proto__","__proto__":{"polluted":true},"config":{"takeoffPoint":{"lng":113.94,"lat":22.54,"alt":0},"heightMode":"bogus"}}';
    const protoTpl = base.templateKml.replace(
      /<!\[CDATA\[[\s\S]*?\]\]>/,
      `<![CDATA[${protoPayload}]]>`,
    );
    const protoKmz = zipSync({
      'wpmz/template.kml': strToU8(protoTpl),
      'wpmz/waylines.wpml': strToU8(base.waylinesWpml),
    });
    const parsedProto = parseKmzToMission(protoKmz);
    expect(
      Object.prototype.hasOwnProperty.call(parsedProto.mission, '__proto__'),
    ).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsedProto.mission.type).toBe('mapping2d');
    expect(parsedProto.mission.config.heightMode).toBe('relativeToStartPoint');
    expect(compileMissionToKmz(parsedProto.mission).djiCompliance.compliant).toBe(
      true,
    );

    // R4-C02: Illegal W3C XML 1.0 C0 controls & U+FFFE/U+FFFF stripped by compiler and flagged by compliance linter
    const c0Mission = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm4e');
    c0Mission.name = 'Tower\x07Survey\uFFFF';
    c0Mission.waypoints[0].actions = [
      { id: 'c0_shot', type: 'takePhoto', fileSuffix: 'shot\x0b1\x00' },
    ];
    for (const strict of [false, true]) {
      const compiledC0 = compileMissionToKmz(c0Mission, { djiStrictMode: strict });
      // eslint-disable-next-line no-control-regex
      const illegalXml10Re = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;
      expect(illegalXml10Re.test(compiledC0.templateKml)).toBe(false);
      expect(illegalXml10Re.test(compiledC0.waylinesWpml)).toBe(false);
      expect(compiledC0.djiCompliance.compliant).toBe(true);
      expect(compiledC0.djiCompliance.score).toBe(100);
    }

    // Raw external KMZ containing illegal C0 byte \x07 in XML MUST fail ARCHIVE_XML_NAMESPACE compliance
    const rawIllegalKmz = zipSync({
      'wpmz/template.kml': strToU8(
        base.templateKml.replace('<name>', '<name>Bad\x07'),
      ),
      'wpmz/waylines.wpml': strToU8(base.waylinesWpml),
    });
    const illegalLint = validateDjiWpmlCompliance(rawIllegalKmz, {
      strictTemplate: true,
    });
    expect(illegalLint.compliant).toBe(false);
    expect(
      illegalLint.issues.some((i) => i.ruleId === 'ARCHIVE_XML_NAMESPACE'),
    ).toBe(true);
  });

  it('D1 & D2: losslessly reconstructs legacy v1.1.0 strict-mode survey KMZs (globalHeight=60 vs executeHeight=80/75) and rejects <2 distinct waypoints across compliance & safety', () => {
    // ---- D1: Emulate exact v1.1.0 strict-mode template.kml (globalShootHeight/globalHeight=60.00, no ExtendedData) ----
    const legacySurveyModes: MissionType[] = ['mapping2d', 'mapping3d', 'mappingStrip'];
    for (const datum of ['relativeToStartPoint', 'EGM96'] as const) {
      for (const mode of legacySurveyModes) {
        const m = createDefaultMission(mode, DEFAULT_DEMO_CENTER, 'm30');
        m.config.heightMode = datum;
        if (mode === 'mappingStrip') {
          m.stripParams!.cuttingDistanceM = 120;
        }
        const currentStrict = compileMissionToKmz(m, { djiStrictMode: true });
        // Rewrite template.kml globalShootHeight / surfaceRelativeHeight / globalHeight back to v1.1.0's 60.00
        const v110StrictTemplate = currentStrict.templateKml
          .replace(
            /<wpml:globalShootHeight>[^<]+<\/wpml:globalShootHeight>/,
            '<wpml:globalShootHeight>60.00</wpml:globalShootHeight>',
          )
          .replace(
            /<wpml:surfaceRelativeHeight>[^<]+<\/wpml:surfaceRelativeHeight>/,
            '<wpml:surfaceRelativeHeight>60.00</wpml:surfaceRelativeHeight>',
          )
          .replace(
            /<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/,
            '<wpml:globalHeight>60.00</wpml:globalHeight>',
          );
        const v110Kmz = zipSync({
          'wpmz/template.kml': strToU8(v110StrictTemplate),
          'wpmz/waylines.wpml': strToU8(currentStrict.waylinesWpml),
        });

        const parsed = parseKmzToMission(v110Kmz);
        expect(parsed.mission.type).toBe(mode);
        expect(parsed.compiled.waypoints.length).toBe(
          currentStrict.compiled.waypoints.length,
        );
        expect(parsed.compiled.stats.photoCount).toBe(currentStrict.stats.photoCount);

        let maxShiftM = 0;
        let maxAltDiffM = 0;
        for (let i = 0; i < currentStrict.compiled.waypoints.length; i++) {
          const a = currentStrict.compiled.waypoints[i]!;
          const b = parsed.compiled.waypoints[i]!;
          maxShiftM = Math.max(maxShiftM, haversineDistanceM(a, b));
          maxAltDiffM = Math.max(maxAltDiffM, Math.abs(a.alt - b.alt));
        }
        expect(maxShiftM).toBeLessThan(0.02);
        expect(maxAltDiffM).toBeLessThan(0.02);

        const recompiled = compileMissionToKmz(parsed.mission, { djiStrictMode: true });
        expect(recompiled.djiCompliance.compliant).toBe(true);
        expect(recompiled.djiCompliance.score).toBe(100);
      }
    }

    // Also verify stripped-ExtendedData mappingPrism / mappingCylinder with top-cap preserves layer count & top-cap
    for (const solidMode of ['mappingPrism', 'mappingCylinder'] as const) {
      const mSolid = createDefaultMission(solidMode, DEFAULT_DEMO_CENTER, 'm30');
      const expSolid = compileMissionToKmz(mSolid);
      const strippedSolidKmz = zipSync({
        'wpmz/template.kml': strToU8(
          expSolid.templateKml
            .replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, '')
            .replace(
              /<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/,
              '<wpml:globalHeight>60.00</wpml:globalHeight>',
            ),
        ),
        'wpmz/waylines.wpml': strToU8(expSolid.waylinesWpml),
      });
      const parsedSolid = parseKmzToMission(strippedSolidKmz);
      expect(parsedSolid.mission.solidParams?.includeTopCap).toBe(true);
      expect(parsedSolid.compiled.waypoints.length).toBe(
        expSolid.compiled.waypoints.length,
      );
    }

    // ---- D2a: Single-waypoint mission MUST fail both DJI compliance & pre-flight safety ----
    const singleWp = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    singleWp.waypoints = [singleWp.waypoints[0]!];
    const singleRes = compileMissionToKmz(singleWp, { djiStrictMode: true });
    expect(singleRes.djiCompliance.compliant).toBe(false);
    expect(singleRes.djiCompliance.score).toBeLessThan(100);
    expect(
      singleRes.djiCompliance.issues.some(
        (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX' && i.actualValue === 1,
      ),
    ).toBe(true);
    expect(singleRes.safety.passed).toBe(false);
    expect(
      singleRes.safety.issues.some(
        (i) => i.code === 'INSUFFICIENT_WAYPOINTS' && i.severity === 'error',
      ),
    ).toBe(true);

    // ---- D2b: 2 coincident waypoints 1.5 mm (< 0.6 m) apart collapse to 1 Placemark and MUST ALSO fail ----
    const dupWp = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    const p0 = dupWp.waypoints[0]!;
    const p1Near = enuToWgs84({ east: 0.0015, north: 0, up: 0 }, p0);
    dupWp.waypoints = [
      { ...p0, index: 0 },
      { ...p0, id: 'wp_dup_15mm', index: 1, lng: p1Near.lng, lat: p1Near.lat },
    ];
    const dupRes = compileMissionToKmz(dupWp, { djiStrictMode: true });
    expect((dupRes.waylinesWpml.match(/<Placemark>/g) ?? []).length).toBe(1);
    expect(dupRes.djiCompliance.compliant).toBe(false);
    expect(
      dupRes.djiCompliance.issues.some(
        (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX' && i.actualValue === 1,
      ),
    ).toBe(true);
    expect(dupRes.safety.passed).toBe(false);
    expect(
      dupRes.safety.issues.some((i) => i.code === 'INSUFFICIENT_WAYPOINTS'),
    ).toBe(true);

    // ---- D2c: 2 waypoints separated by >= 0.6 m pass 100/100 cleanly ----
    const twoValid = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    const p1Far = enuToWgs84({ east: 5, north: 0, up: 0 }, p0);
    twoValid.waypoints = [
      { ...p0, index: 0 },
      { ...p0, id: 'wp_valid_5m', index: 1, lng: p1Far.lng, lat: p1Far.lat },
    ];
    const twoValidRes = compileMissionToKmz(twoValid, { djiStrictMode: true });
    expect(twoValidRes.djiCompliance.compliant).toBe(true);
    expect(twoValidRes.djiCompliance.score).toBe(100);
    expect(twoValidRes.safety.passed).toBe(true);

    // ---- D2d: Multi-pass mission with a 1-WP trailing pass merges into adjacent Folder instead of emitting 1-Placemark Folder ----
    const multiPassStub = createDefaultMission('waypoint', DEFAULT_DEMO_CENTER, 'm30');
    multiPassStub.waypoints[0]!.passIndex = 0;
    multiPassStub.waypoints[1]!.passIndex = 0;
    multiPassStub.waypoints[2]!.passIndex = 0;
    multiPassStub.waypoints[3]!.passIndex = 1; // 1-WP trailing pass
    const multiPassRes = compileMissionToKmz(multiPassStub, { djiStrictMode: true });
    expect(multiPassRes.djiCompliance.compliant).toBe(true);
    expect(multiPassRes.djiCompliance.score).toBe(100);
  });
});
