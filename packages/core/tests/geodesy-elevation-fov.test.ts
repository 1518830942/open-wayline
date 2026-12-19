import { describe, expect, it } from 'vitest';
import {
  MAX_PLANNED_WAYPOINTS, applyElevationAndTerrainFollow, bearingDeg, bufferPolygonEnu,
  bufferPolygonGeo, canUseLinearDemStep, compileMissionToKmz, computeAltitudeForGsd,
  computeCameraFootprintSize, computeCameraFrustum, computeFlightStats, computeGsdCm,
  convertAltitude, countDistinctExecutableWaypoints, createDefaultMission, createEnuFrame,
  createSyntheticDemGrid, destinationPoint, encodeRawGeoTiffDem, enuToWgs84,
  getDroneProfile, getEgm96UndulationM, hasPreparedDemMissionCoverage, haversineDistanceM, normalizeHeadingDeg,
  parseGeoTiffDem, parseRawGeoTiffFallback, planMission, pointInPolygon, polygonAreaSqm,
  polygonCentroid, polygonSignedAreaEnu, prepareDemGrid, sampleElevation,
  sampleElevationEgm96, samplePreparedDemEgm96, segmentIntersectsPolygon,
  segmentPolygonIntersectionIntervals, vincentyDistanceM, wgs84ToEnu,
  type ElevationGrid,
} from '../src/index.js';
import { CENTER, ORIGIN, enuRect, mkNfz, mkWp } from './_helpers.js';

describe('Geodesy & EGM96 Altitude Engine', () => {
  it('converts WGS84 <-> ENU accurately to sub-millimeter precision', () => {
    const origin = { ...CENTER, alt: 12.5 };
    const enu = { east: 345.67, north: -218.43, up: 65.2 };
    const back = wgs84ToEnu(enuToWgs84(enu, origin), origin);
    expect(back.east).toBeCloseTo(enu.east, 3);
    expect(back.north).toBeCloseTo(enu.north, 3);
    expect(back.up).toBeCloseTo(enu.up, 3);
  });

  it('computes consistent Haversine, Vincenty, bearing, and destinationPoint', () => {
    const dest = destinationPoint(CENTER, 500, 62.5);
    const dHav = haversineDistanceM(CENTER, dest);
    expect(dHav).toBeCloseTo(500, 0);
    expect(Math.abs(vincentyDistanceM(CENTER, dest) - dHav)).toBeLessThan(2.5);
    expect(bearingDeg(CENTER, dest)).toBeCloseTo(62.5, 0);
  });

  it('computes polygon area, centroid, point-in-polygon, segment intersection, and inset/outset buffer', () => {
    const sqEnu = [{ east: 0, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 100 }, { east: 0, north: 100 }];
    const sqGeo = enuRect(0, 0, 100, 100);
    const area = polygonAreaSqm(sqGeo);
    expect(area).toBeGreaterThan(9950);
    expect(area).toBeLessThan(10050);

    expect(pointInPolygon(polygonCentroid(sqGeo), sqGeo)).toBe(true);
    const west = enuToWgs84({ east: -50, north: 50, up: 0 }, ORIGIN);
    const east = enuToWgs84({ east: 150, north: 50, up: 0 }, ORIGIN);
    expect(pointInPolygon(west, sqGeo)).toBe(false);
    expect(segmentIntersectsPolygon(west, east, sqGeo)).toBe(true);

    const span = (pts: Array<{ east: number }>) => Math.max(...pts.map((p) => p.east)) - Math.min(...pts.map((p) => p.east));
    expect(span(bufferPolygonEnu(sqEnu, 10))).toBeCloseTo(120, 1);
    expect(span(bufferPolygonEnu(sqEnu, -10))).toBeCloseTo(80, 1);
  });

  it('provides physically plausible EGM96 undulation and exact 5-mode altitude round-trip', () => {
    expect(getEgm96UndulationM(5, 78)).toBeLessThan(-35);
    expect(getEgm96UndulationM(48, 5)).toBeGreaterThan(25);
    expect(getEgm96UndulationM(38, -95)).toBeLessThan(-10);
    expect(Math.abs(getEgm96UndulationM(10, 179.9) - getEgm96UndulationM(10, -179.9))).toBeLessThan(1.0);

    const ctx = { ...CENTER, takeoffEgm96AltM: 35, groundEgm96AltM: 52 };
    const egm = convertAltitude(60, 'relativeToStartPoint', 'EGM96', ctx);
    const wgs = convertAltitude(egm, 'EGM96', 'WGS84', ctx);
    const agl = convertAltitude(wgs, 'WGS84', 'aboveGroundLevel', ctx);
    const rtf = convertAltitude(agl, 'aboveGroundLevel', 'realTimeFollowSurface', ctx);
    expect(egm).toBeCloseTo(95, 5);
    expect(agl).toBeCloseTo(43, 5);
    expect(convertAltitude(rtf, 'realTimeFollowSurface', 'relativeToStartPoint', ctx)).toBeCloseTo(60, 5);
  });
});

describe('GeoTIFF DEM Reader & Terrain Following', () => {
  it('encodes and parses a Float32 GeoTIFF via both geotiff library and raw TIFF fallback', async () => {
    const synthetic = createSyntheticDemGrid(CENTER, { resolution: 16, baseElevationM: 25, hillHeightM: 40 });
    const encoded = encodeRawGeoTiffDem(synthetic);
    const expected = sampleElevation(synthetic, CENTER.lng, CENTER.lat)!;
    expect(expected).toBeDefined();
    for (const grid of [await parseGeoTiffDem(encoded, 'test-dem.tif'), parseRawGeoTiffFallback(encoded.buffer as ArrayBuffer, 'raw-dem.tif')]) {
      expect([grid.width, grid.height]).toEqual([16, 16]);
      expect(sampleElevation(grid, CENTER.lng, CENTER.lat)!).toBeCloseTo(expected, 2);
      expect(sampleElevation(grid, 0, 0)).toBeUndefined();
    }
  });

  it('densifies waypoints along terrain relief in aboveGroundLevel mode', () => {
    const dem = createSyntheticDemGrid(CENTER, { spanDeg: 0.01, resolution: 32, baseElevationM: 20, hillHeightM: 50 });
    const mission = createDefaultMission('waypoint', CENTER);
    Object.assign(mission.config, { heightMode: 'aboveGroundLevel', terrainFollowSpacingM: 20 });
    const compiled = planMission(mission, { elevationGrid: dem });
    expect(compiled.waypoints.length).toBeGreaterThan(mission.waypoints.length);
    for (const wp of compiled.waypoints) {
      expect(wp.groundAlt !== undefined && wp.egm96Alt !== undefined && wp.ellipsoidAlt !== undefined).toBe(true);
    }
  });
});

describe('Optical Camera FOV & GSD Math', () => {
  it('computes exact GSD <-> altitude inverse and 3D frustum ground footprint', () => {
    const { camera } = getDroneProfile('m3e');
    const gsd = computeGsdCm(80, camera);
    expect(computeAltitudeForGsd(gsd, camera)).toBeCloseTo(80, 3);
    expect(gsd).toBeGreaterThan(1.5);
    expect(gsd).toBeLessThan(3.0);

    const fp = computeCameraFootprintSize(80, camera);
    expect(fp.widthM).toBeGreaterThan(fp.heightM);
    expect(fp.hfovDeg).toBeGreaterThan(60);
    expect(fp.hfovDeg).toBeLessThan(85);

    const nadir = computeCameraFrustum({ ...CENTER, alt: 80 }, 0, -90, camera, { groundElevationM: 0 });
    expect([nadir.nearCorners.length, nadir.farCorners.length, nadir.groundFootprint.length]).toEqual([4, 4, 4]);
    expect(nadir.centerRayGroundHit?.lng).toBeCloseTo(CENTER.lng, 5);
    expect(nadir.centerRayGroundHit?.lat).toBeCloseTo(CENTER.lat, 5);
    expect(nadir.gsdCm).toBeCloseTo(gsd, 1);

    const zoomed = computeCameraFrustum({ ...CENTER, alt: 80 }, 90, -45, camera, { zoomRatio: 4, groundElevationM: 0 });
    expect(zoomed.hfovDeg).toBeLessThan(nadir.hfovDeg / 2);
    expect(zoomed.centerRayGroundHit!.lng).toBeGreaterThan(CENTER.lng);
  });
});

function buildTestTiff(opts: {
  width?: number; height?: number; scaleX?: number; scaleY?: number; tiepoint?: number[];
  pixels?: number[]; noDataStr?: string; stripByteCountOverride?: number; modelTransform?: number[];
}): ArrayBuffer {
  const { width = 2, height = 2, scaleX = 0.01, scaleY = 0.01, tiepoint = [0, 0, 0, 120, 30.02, 0], pixels = [10, 20, 30, 40], noDataStr, stripByteCountOverride, modelTransform } = opts;
  const entries: Array<{ tag: number; type: number; count: number; val?: number; kind?: string }> = [
    { tag: 256, type: 4, count: 1, val: width }, { tag: 257, type: 4, count: 1, val: height },
    { tag: 258, type: 3, count: 1, val: 32 }, { tag: 259, type: 3, count: 1, val: 1 },
    { tag: 262, type: 3, count: 1, val: 1 }, { tag: 273, type: 4, count: 1, kind: 'stripOff' },
    { tag: 277, type: 3, count: 1, val: 1 }, { tag: 278, type: 4, count: 1, val: height },
    { tag: 279, type: 4, count: 1, kind: 'stripCount' }, { tag: 339, type: 3, count: 1, val: 3 },
  ];
  if (modelTransform) entries.push({ tag: 34264, type: 12, count: 16, kind: 'mt' });
  else entries.push({ tag: 33550, type: 12, count: 3, kind: 'scale' }, { tag: 33922, type: 12, count: 6, kind: 'tie' });
  if (noDataStr !== undefined) entries.push({ tag: 42113, type: 2, count: noDataStr.length, kind: 'nd' });
  entries.sort((a, b) => a.tag - b.tag);

  const pxBytes = pixels.length * 4;
  let ext = 8 + 2 + entries.length * 12 + 4;
  const mtOff = ext; if (modelTransform) ext += 128;
  const scaleOff = ext; if (!modelTransform) ext += 24;
  const tieOff = ext; if (!modelTransform) ext += 48;
  const ndOff = ext;
  const ndBytes = noDataStr !== undefined ? Array.from(noDataStr, (c) => c.charCodeAt(0) & 0x7f) : [];
  if (ndBytes.length > 4) ext += Math.ceil(ndBytes.length / 4) * 4;
  const pxOff = ext;

  const buf = new ArrayBuffer(pxOff + pxBytes);
  const v = new DataView(buf), u8 = new Uint8Array(buf);
  v.setUint16(0, 0x4949, false); v.setUint16(2, 42, true); v.setUint32(4, 8, true); v.setUint16(8, entries.length, true);
  let cur = 10;
  for (const e of entries) {
    v.setUint16(cur, e.tag, true); v.setUint16(cur + 2, e.type, true); v.setUint32(cur + 4, e.count, true);
    if (e.kind === 'stripOff') v.setUint32(cur + 8, pxOff, true);
    else if (e.kind === 'stripCount') v.setUint32(cur + 8, stripByteCountOverride ?? pxBytes, true);
    else if (e.kind === 'mt') v.setUint32(cur + 8, mtOff, true);
    else if (e.kind === 'scale') v.setUint32(cur + 8, scaleOff, true);
    else if (e.kind === 'tie') v.setUint32(cur + 8, tieOff, true);
    else if (e.kind === 'nd') {
      if (ndBytes.length <= 4) for (let i = 0; i < 4; i++) u8[cur + 8 + i] = ndBytes[i] ?? 0;
      else { v.setUint32(cur + 8, ndOff, true); for (let i = 0; i < ndBytes.length; i++) u8[ndOff + i] = ndBytes[i]; }
    } else if (e.type === 3 && e.count === 1) v.setUint16(cur + 8, e.val!, true);
    else v.setUint32(cur + 8, e.val!, true);
    cur += 12;
  }
  if (modelTransform) for (let i = 0; i < 16; i++) v.setFloat64(mtOff + i * 8, modelTransform[i], true);
  else {
    v.setFloat64(scaleOff, scaleX, true); v.setFloat64(scaleOff + 8, scaleY, true);
    for (let i = 0; i < 6; i++) v.setFloat64(tieOff + i * 8, tiepoint[i], true);
  }
  for (let i = 0; i < pixels.length; i++) v.setFloat32(pxOff + i * 4, pixels[i], true);
  return buf;
}

describe('Geodesy, Elevation, FOV & Stats Hardening Regressions (D1..D19)', () => {
  const m3e = getDroneProfile('m3e');

  it('D5, D11, D12, D14, D15, D16, D19: hardens geodesy edges, poles, centroids, buffers, ENU default alt, and heading/dedup guards', () => {
    // D5: collinear top/right edges detected; 2cm outside parallel segment rejected
    const box = [{ lng: 120, lat: 30 }, { lng: 120.01, lat: 30 }, { lng: 120.01, lat: 30.01 }, { lng: 120, lat: 30.01 }];
    expect(segmentPolygonIntersectionIntervals({ lng: 120, lat: 30.01 }, { lng: 120.01, lat: 30.01 }, box)).toEqual([[0, 1]]);
    expect(segmentPolygonIntersectionIntervals({ lng: 120.01, lat: 30 }, { lng: 120.01, lat: 30.01 }, box)).toEqual([[0, 1]]);
    const mNfz = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    mNfz.waypoints = [mkWp(0, 120, 30.01, 10), mkWp(1, 120.01, 30.01, 110)];
    expect(planMission(mNfz, { noFlyZones: [mkNfz('n1', 'NFZ', box, { minAltM: 40, maxAltM: 80 })] }).safety.domainStatus.NFZ_CONFLICT).toBe('error');
    const lPoly = [{ lng: 120, lat: 30 }, { lng: 120.01, lat: 30 }, { lng: 120.01, lat: 30.005 }, { lng: 120.005, lat: 30.005 }, { lng: 120.005, lat: 30.01 }, { lng: 120, lat: 30.01 }];
    expect(segmentIntersectsPolygon({ lng: 120.006, lat: 30.005 + 1.8e-7 }, { lng: 120.006 + 5.4e-6, lat: 30.005 + 1.8e-7 }, lPoly)).toBe(false);

    // D11: near-zero-area bowtie centroid falls back to vertex mean
    const bowtie = [{ lng: 120, lat: 30 }, { lng: 120.001, lat: 30.001 }, { lng: 120.001, lat: 30 }, { lng: 120, lat: 30.001 + 1e-12 }];
    expect(haversineDistanceM(bowtie[0], polygonCentroid(bowtie))).toBeLessThan(200);
    expect(haversineDistanceM(bowtie[0], bufferPolygonGeo(bowtie, 10)[0])).toBeLessThan(200);

    // D12: bufferPolygonEnu rejects edge reversal and self-intersection on inset & outset
    const hasSelfInt = (p: Array<{ east: number; north: number }>) => {
      const o = (a: { east: number; north: number }, b: { east: number; north: number }, c: { east: number; north: number }) =>
        (b.east - a.east) * (c.north - a.north) - (b.north - a.north) * (c.east - a.east);
      for (let i = 0; i < p.length; i++) for (let j = i + 2; j < p.length; j++) {
        if (i === 0 && j === p.length - 1) continue;
        const a1 = p[i], a2 = p[(i + 1) % p.length], b1 = p[j], b2 = p[(j + 1) % p.length];
        if (o(a1, a2, b1) * o(a1, a2, b2) < 0 && o(b1, b2, a1) * o(b1, b2, a2) < 0) return true;
      }
      return false;
    };
    const lOut = bufferPolygonEnu([{ east: 0, north: 0 }, { east: 200, north: 0 }, { east: 200, north: 200 }, { east: 100, north: 200 }, { east: 100, north: 20 }, { east: 0, north: 20 }], -15);
    const chOut = bufferPolygonEnu([{ east: 0, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 95 }, { east: 95, north: 100 }, { east: 0, north: 100 }], -15);
    const uOut = bufferPolygonEnu([{ east: 0, north: 0 }, { east: 100, north: 0 }, { east: 100, north: 100 }, { east: 60, north: 100 }, { east: 60, north: 20 }, { east: 40, north: 20 }, { east: 40, north: 100 }, { east: 0, north: 100 }], 25);
    expect([hasSelfInt(lOut), hasSelfInt(chOut), hasSelfInt(uOut)]).toEqual([false, false, false]);
    expect(polygonSignedAreaEnu(uOut)).toBeLessThanOrEqual(22500);

    // D14: pole-enclosing polygons (North & South)
    const nCap = [{ lng: 0, lat: 89 }, { lng: 90, lat: 89 }, { lng: 180, lat: 89 }, { lng: -90, lat: 89 }];
    const sCap = [{ lng: 0, lat: -89 }, { lng: 90, lat: -89 }, { lng: 180, lat: -89 }, { lng: -90, lat: -89 }];
    expect([pointInPolygon({ lng: 0, lat: 89.5 }, nCap), pointInPolygon({ lng: 0, lat: 90 }, nCap), pointInPolygon({ lng: 0, lat: 88.5 }, nCap)]).toEqual([true, true, false]);
    expect([pointInPolygon({ lng: 45, lat: -89.5 }, sCap), pointInPolygon({ lng: 0, lat: -90 }, sCap), pointInPolygon({ lng: 45, lat: -88.5 }, sCap)]).toEqual([true, true, false]);

    // D15, D16, D19: pole destination, wrapped lng, heading -1e-17 -> 0, NaN ellipsoidAlt, ENU default alt = originAlt
    const pPole = destinationPoint({ lng: 0, lat: 90 }, 100, 180);
    expect(Math.abs(pPole.lng)).toBeLessThan(1e-6);
    expect(pPole.lat).toBeLessThan(90);
    const pWrap = destinationPoint({ lng: -550, lat: 0 }, 100, 90);
    expect(pWrap.lng >= -180 && pWrap.lng <= 180).toBe(true);
    expect(normalizeHeadingDeg(-1e-17)).toBe(0);
    expect(countDistinctExecutableWaypoints([{ lng: 120, lat: 30, alt: 50, ellipsoidAlt: NaN }, { lng: 120, lat: 30, alt: 100, ellipsoidAlt: NaN }], 'EGM96')).toBe(2);
    const f3k = createEnuFrame({ lng: 120, lat: 30, alt: 3000 });
    const pt = { lng: 120.01, lat: 30.01 };
    const enuPt = f3k.toEnuXY(pt.lng, pt.lat);
    expect(haversineDistanceM(pt, f3k.toWgs84XY(enuPt.east, enuPt.north))).toBeLessThan(0.001);
  });

  it('D2, D3, D4, D6, D7, D8, D17: hardens GeoTIFF parsing, Float32/NaN/empty NoData, antimeridian DEM, and TF cap/preservation', async () => {
    // D2: Float32 NoData (-3.4028235e+38, -9999.9) & noDataValue: NaN
    const g1 = await parseGeoTiffDem(buildTestTiff({ pixels: [-3.4028235e+38, 100, 100, 100], noDataStr: '-3.4028235e+38\0' }));
    const g2 = await parseGeoTiffDem(buildTestTiff({ pixels: [-9999.9, 100, 100, 100], noDataStr: '-9999.9\0' }));
    expect(sampleElevation(g1, 120.01, 30.01)).toBeCloseTo(100, 2);
    expect(sampleElevation(g2, 120.01, 30.01)).toBeCloseTo(100, 2);
    expect(sampleElevation({ width: 2, height: 2, bbox: [120, 30, 121, 31], data: new Float32Array([100, 200, 300, 400]), noDataValue: NaN }, 120.5, 30.5)).toBeCloseTo(250, 2);

    // D3: ModelTransformationTag (34264) North-up preserved, South-up flipped
    const gMtN = await parseGeoTiffDem(buildTestTiff({ pixels: [10, 20, 30, 40], modelTransform: [0.01, 0, 0, 120, 0, -0.01, 0, 30.02, 0, 0, 0, 0, 0, 0, 0, 1] }));
    const gMtS = await parseGeoTiffDem(buildTestTiff({ pixels: [30, 40, 10, 20], modelTransform: [0.01, 0, 0, 120, 0, 0.01, 0, 30.00, 0, 0, 0, 0, 0, 0, 0, 1] }));
    expect(Array.from(gMtN.data)).toEqual([10, 20, 30, 40]);
    expect(Array.from(gMtS.data)).toEqual([10, 20, 30, 40]);

    // D7: antimeridian DEM sampling
    const antiDem = createSyntheticDemGrid({ lng: 179.99, lat: -17 }, { spanDeg: 0.04, resolution: 16 });
    expect(sampleElevation(antiDem, -179.995, -17)).toBeCloseTo(sampleElevation(antiDem, 180.005, -17)!, 5);

    // D8: empty GDAL_NODATA -> undefined & huge GDAL_NODATA no stack overflow
    expect((await parseGeoTiffDem(buildTestTiff({ pixels: [0, 100, 100, 100], noDataStr: '\0' }))).noDataValue).toBeUndefined();
    expect(parseRawGeoTiffFallback(buildTestTiff({ noDataStr: ' '.repeat(200_000) + '\0' })).noDataValue).toBeUndefined();

    // D17: truncated strip rejected, nonzero tiepoint matches raw fallback, scaleX=0 rejected
    expect(() => parseRawGeoTiffFallback(buildTestTiff({ width: 4, height: 4, pixels: new Array(16).fill(500), stripByteCountOverride: 4 }))).toThrow(/truncated/i);
    const gTie = await parseGeoTiffDem(buildTestTiff({ tiepoint: [0.5, 0.5, 0, 120.005, 30.015, 0] }));
    const rTie = parseRawGeoTiffFallback(buildTestTiff({ tiepoint: [0.5, 0.5, 0, 120.005, 30.015, 0] }));
    expect(gTie.bbox[0]).toBeCloseTo(rTie.bbox[0], 9);
    expect(gTie.bbox[1]).toBeCloseTo(rTie.bbox[1], 9);
    await expect(parseGeoTiffDem(buildTestTiff({ scaleX: 0, scaleY: 0.01 }))).rejects.toThrow();

    // D4 & D6: terrainFollowSpacingM=NaN fallback, MAX_PLANNED_WAYPOINTS cap, and poiPoint/turnDampingDistM/useStraightLine preservation
    const dem = createSyntheticDemGrid({ lng: 120, lat: 30 }, { spanDeg: 1.0, resolution: 64, baseElevationM: 100, hillHeightM: 200 });
    const mBase = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    const rNan = applyElevationAndTerrainFollow([mkWp(0, 119.995, 30, 50), mkWp(1, 120.005, 30, 50)], { ...mBase.config, heightMode: 'aboveGroundLevel', terrainFollowSpacingM: NaN }, dem);
    expect(rNan.length).toBeGreaterThan(20);
    const rPoi = applyElevationAndTerrainFollow([
      mkWp(0, 119.998, 30, 50, { headingMode: 'towardPOI', poiPoint: { lng: 120, lat: 30.002, alt: 120 }, turnDampingDistM: 3.5, useStraightLine: true }),
      mkWp(1, 120.002, 30, 50, { headingMode: 'towardPOI', poiPoint: { lng: 120, lat: 30.002, alt: 120 }, turnDampingDistM: 3.5, useStraightLine: true }),
    ], { ...mBase.config, heightMode: 'aboveGroundLevel', terrainFollowSpacingM: 25 }, dem);
    expect(rPoi.length).toBeGreaterThan(10);
    expect(rPoi.every((w) => w.poiPoint?.alt === 120 && w.turnDampingDistM === 3.5 && w.useStraightLine === true)).toBe(true);
    const mBig = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    Object.assign(mBig.config, { heightMode: 'aboveGroundLevel', terrainFollowSpacingM: 5 });
    mBig.waypoints = Array.from({ length: 500 }, (_, i) => mkWp(i, 119.8 + (i % 2 ? 0.01 : 0), 29.8 + Math.floor(i / 2) * 0.001, 50));
    const pBig = planMission(mBig, { elevationGrid: dem });
    expect(pBig.waypoints.length).toBeLessThanOrEqual(MAX_PLANNED_WAYPOINTS);
    expect(pBig.waypoints.length).toBeGreaterThan(500);
  });

  it('D1, D9, D10, D13, D18: hardens AGL mid-leg terrain detection, battery splits, AGL climb/GSD, FOV NaN/sensor guards, and NaN stats', () => {
    // D1: aboveGroundLevel mid-leg collision (short, normal, and 5km leg) vs realTimeFollowSurface
    const ridgeDem: ElevationGrid = { width: 3, height: 3, bbox: [120, 29.999, 120.002, 30.001], data: new Float32Array([0, 200, 0, 0, 200, 0, 0, 200, 0]), verticalDatum: 'EGM96' };
    const mRidge = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    Object.assign(mRidge.config, { heightMode: 'aboveGroundLevel', terrainFollowSpacingM: 300 });
    mRidge.waypoints = [mkWp(0, 120, 30, 50), mkWp(1, 120.002, 30, 50)];
    const cRidge = compileMissionToKmz(mRidge, { elevationGrid: ridgeDem });
    expect(cRidge.stats.minAglM).toBeLessThan(-100);
    expect(cRidge.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');

    const cols = 251;
    const longData = new Float32Array(cols * 3);
    for (let r = 0; r < 3; r++) { longData[r * cols + 125] = 200; longData[r * cols + 126] = 200; }
    const longDem: ElevationGrid = { width: cols, height: 3, bbox: [120, 29.999, 120.052, 30.001], data: longData, verticalDatum: 'EGM96' };
    expect(computeFlightStats({ ...mRidge, config: { ...mRidge.config, heightMode: 'EGM96' } }, [mkWp(0, 120, 30, 50), mkWp(1, 120.052, 30, 50)], m3e, longDem).minAglM).toBeLessThan(-100);
    expect(computeFlightStats({ ...mRidge, config: { ...mRidge.config, heightMode: 'realTimeFollowSurface' } }, mRidge.waypoints, m3e, ridgeDem).minAglM).toBeCloseTo(50, 1);

    // D9: batterySplitWaypointIndices pre-exceeding, overshoot carry, single-WP hover & RTH
    const sHover1 = computeFlightStats(mRidge, [mkWp(0, 120, 30, 50, { actions: [{ id: 'h', type: 'hover', hoverTimeSec: 10000 }] })], m3e);
    expect(sHover1.batterySplitWaypointIndices).toEqual([0, 0, 0, 0]);
    const wps5 = Array.from({ length: 6 }, (_, i) => mkWp(i, 120 + i * (1500 / (111320 * Math.cos(Math.PI / 6))), 30, 50, { speedMs: 1 }));
    const sLegs = computeFlightStats({ ...mRidge, config: { ...mRidge.config, heightMode: 'relativeToStartPoint', finishAction: 'noAction' } }, wps5, m3e);
    expect(sLegs.batterySplitWaypointIndices).toEqual([1, 2, 4]);
    const dLng = 7000 / (111320 * Math.cos(Math.PI / 6));
    const sRth = computeFlightStats({ ...mRidge, config: { ...mRidge.config, heightMode: 'relativeToStartPoint', finishAction: 'goHome' } }, [mkWp(0, 120, 30, 50, { speedMs: 3.35 }), mkWp(1, 120 + dLng, 30, 50, { speedMs: 3.35 })], m3e);
    expect(sRth.batterySplitWaypointIndices).toEqual([1]);

    // D10 & D18: un-enriched AGL verticalDistanceM, mapping2d EGM96 GSD, NaN trigger index & maxFlightTimeMin
    const cliffDem: ElevationGrid = { width: 2, height: 2, bbox: [120, 29.999, 120.002, 30.001], data: new Float32Array([0, 500, 0, 500]), verticalDatum: 'EGM96' };
    expect(computeFlightStats(mRidge, [mkWp(0, 120, 30, 50), mkWp(1, 120.002, 30, 50)], m3e, cliffDem).verticalDistanceM).toBeCloseTo(500, 1);
    const mMap = createDefaultMission('mapping2d', { lng: 120, lat: 30 });
    Object.assign(mMap.config, { heightMode: 'EGM96', takeoffPoint: { lng: 120, lat: 30, alt: 1500 } });
    mMap.areaParams!.altitudeM = 80;
    const sMap = computeFlightStats(mMap, [mkWp(0, 120, 30, 1580, { groundAlt: 1500, egm96Alt: 1580 }), mkWp(1, 120.002, 30, 1580, { groundAlt: 1500, egm96Alt: 1580 })], m3e);
    expect(sMap.estimatedGsdCm).toBeCloseTo(computeGsdCm(80, m3e.camera), 1);
    const sTrig = computeFlightStats(mRidge, [mkWp(0, 120, 30, 50), mkWp(1, 120.002, 30, 50)], m3e, undefined, [{ startIndex: NaN, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 10, action: { id: 'a1', type: 'takePhoto' } }]);
    const sBat = computeFlightStats(mRidge, [mkWp(0, 120, 30, 50)], { ...m3e, flight: { ...m3e.flight, maxFlightTimeMin: NaN } });
    expect([sTrig.photoCount, sBat.recommendedBatteries]).toEqual([0, 1]);

    // D13: FOV NaN pitch & invalid sensor dimensions
    const fr = computeCameraFrustum({ lng: 120, lat: 30, alt: 100 }, 0, NaN, m3e.camera, { groundElevationM: 0 });
    expect([fr.groundFootprint.length, fr.centerRayGroundHit]).toEqual([0, undefined]);
    const altSafe = computeAltitudeForGsd(2, { ...m3e.camera, sensorWidthMm: 0, sensorHeightMm: 0 });
    const gsdSafe = computeGsdCm(100, { ...m3e.camera, sensorWidthMm: -17.3, sensorHeightMm: -13.0 });
    expect(Number.isFinite(altSafe) && altSafe > 0 && Number.isFinite(gsdSafe) && gsdSafe > 0).toBe(true);
  });

  it('R2-D1, R2-D3, R2-D7: rejects rotated/skewed ModelTransformation, ignores NoData/out-of-DEM ground fallback, and saturates hover overflow', async () => {
    // R2-D1: reject 90-deg rotated, 45-deg skewed, and degenerate Tag 34264 matrices while keeping axis-aligned flipped transforms
    await expect(parseGeoTiffDem(buildTestTiff({
      pixels: [10, 500, 10, 500], modelTransform: [0, 0.01, 0, 120, 0.01, 0, 0, 30, 0, 0, 0, 0, 0, 0, 0, 1],
    }))).rejects.toThrow(/rotated|skewed|degenerate/i);
    const c45 = 0.01 * Math.SQRT1_2;
    await expect(parseGeoTiffDem(buildTestTiff({
      pixels: [100, 500, 100, 500], modelTransform: [c45, c45, 0, 120, c45, -c45, 0, 30.02, 0, 0, 0, 0, 0, 0, 0, 1],
    }))).rejects.toThrow(/rotated|skewed|degenerate/i);
    await expect(parseGeoTiffDem(buildTestTiff({
      pixels: [10, 20, 30, 40], modelTransform: [0, 0, 0, 120, 0, -0.01, 0, 30.02, 0, 0, 0, 0, 0, 0, 0, 1],
    }))).rejects.toThrow(/rotated|skewed|degenerate/i);
    const gEW = await parseGeoTiffDem(buildTestTiff({
      pixels: [20, 10, 40, 30], modelTransform: [-0.01, 0, 0, 120.02, 0, -0.01, 0, 30.02, 0, 0, 0, 0, 0, 0, 0, 1],
    }));
    const gBoth = await parseGeoTiffDem(buildTestTiff({
      pixels: [40, 30, 20, 10], modelTransform: [-0.01, 0, 0, 120.02, 0, 0.01, 0, 30.00, 0, 0, 0, 0, 0, 0, 0, 1],
    }));
    expect([Array.from(gEW.data), Array.from(gBoth.data)]).toEqual([[10, 20, 30, 40], [10, 20, 30, 40]]);

    // R2-D3: mid-leg NoData void & out-of-DEM endpoints must not fall back to takeoffEgm96
    const makeGrid = (bbox: [number, number, number, number], w: number, h: number, fn: (lng: number, lat: number) => number, noDataValue?: number): ElevationGrid => {
      const data = new Float32Array(w * h);
      for (let r = 0; r < h; r++) {
        const lat = bbox[3] - (r / Math.max(1, h - 1)) * (bbox[3] - bbox[1]);
        for (let c = 0; c < w; c++) data[r * w + c] = fn(bbox[0] + (c / Math.max(1, w - 1)) * (bbox[2] - bbox[0]), lat);
      }
      return { width: w, height: h, bbox, data, noDataValue, verticalDatum: 'EGM96' };
    };
    const valleyHole = makeGrid([120, 30, 120.02, 30.02], 41, 41, (lng, lat) =>
      Math.abs(lng - 120.01) < 0.001 && Math.abs(lat - 30.01) < 0.001 ? -9999 : 1000, -9999);

    const mHill = createDefaultMission('waypoint', { lng: 120.002, lat: 30.01 });
    Object.assign(mHill.config, { heightMode: 'aboveGroundLevel', takeoffPoint: { lng: 120.002, lat: 30.01, alt: 1500 } });
    mHill.waypoints = [mkWp(0, 120.005, 30.01, 50), mkWp(1, 120.015, 30.01, 50)];
    const rHill = planMission(mHill, { elevationGrid: valleyHole });
    expect(rHill.stats.minAglM).toBeCloseTo(50, 1);
    expect([rHill.safety.domainStatus.TERRAIN_CLEARANCE, rHill.safety.passed]).toEqual(['pass', true]);

    const mLow = createDefaultMission('waypoint', { lng: 119.5, lat: 30.0 });
    Object.assign(mLow.config, { heightMode: 'aboveGroundLevel', takeoffPoint: { lng: 119.5, lat: 30.0, alt: 0 } });
    mLow.waypoints = [mkWp(0, 120.005, 30.01, 50), mkWp(1, 120.015, 30.01, 50)];
    const rLow = planMission(mLow, { elevationGrid: valleyHole, safetyLimits: { maxAltitudeM: 120 } });
    expect(Math.max(...rLow.stats.elevationProfile.map((s) => s.aglM))).toBeCloseTo(50, 1);
    expect(rLow.safety.domainStatus.ALTITUDE_LIMIT).toBe('pass');

    const flatTile = makeGrid([120, 30, 120.008, 30.02], 21, 21, () => 1000);
    const mOut = createDefaultMission('waypoint', { lng: 120.002, lat: 30.01 });
    Object.assign(mOut.config, { heightMode: 'EGM96', takeoffPoint: { lng: 120.002, lat: 30.01, alt: 1500 } });
    mOut.waypoints = [mkWp(0, 120.004, 30.01, 1050), mkWp(1, 120.012, 30.01, 1050)];
    const rOut = planMission(mOut, { elevationGrid: flatTile });
    expect(rOut.stats.minAglM).toBeCloseTo(50, 1);
    expect([rOut.safety.domainStatus.TERRAIN_CLEARANCE, rOut.safety.domainStatus.ALTITUDE_LIMIT, rOut.safety.passed]).toEqual(['pass', 'pass', true]);

    // R2-D7: finite hoverTimeSec sum overflow saturates cleanly instead of collapsing duration/battery to 0
    const mHov = createDefaultMission('waypoint', { lng: 120, lat: 30 });
    mHov.waypoints = [
      mkWp(0, 120, 30, 50, { actions: [{ id: 'h1', type: 'hover', hoverTimeSec: 1e308 }, { id: 'h2', type: 'hover', hoverTimeSec: 1e308 }] }),
      mkWp(1, 120.002, 30, 50),
    ];
    const rHov = planMission(mHov);
    expect(rHov.stats.estimatedDurationSec).toBeGreaterThan(0);
    expect(Number.isFinite(rHov.stats.estimatedDurationSec)).toBe(true);
    expect(rHov.stats.estimatedBatteryPct).toBeGreaterThan(100);
    expect(Number.isFinite(rHov.stats.recommendedBatteries) && rHov.stats.recommendedBatteries >= 2).toBe(true);
    expect([rHov.safety.domainStatus.BATTERY_ENDURANCE, rHov.safety.passed]).toEqual(['error', false]);
  });

  it('R3-A1, R3-A3, R3-A4, R3-A5: remote/all-NoData DEM parity, relativeToStartPoint NoData holes, 1-ULP boundary parity, and high-latitude GC sagitta', () => {
    // R3-A1: remote DEM and all-NoData DEM must not silence ALTITUDE_LIMIT / TERRAIN_CLEARANCE or zero elevationProfile
    const remoteDem = createSyntheticDemGrid({ lng: 110, lat: 20 }, { spanDeg: 0.02, resolution: 16, baseElevationM: 500, hillHeightM: 50 });
    const allNoDataDem: ElevationGrid = {
      width: 8, height: 8, bbox: [119.99, 29.99, 120.01, 30.01],
      data: new Float32Array(64).fill(-9999), noDataValue: -9999, verticalDatum: 'EGM96',
    };
    const geoidN = getEgm96UndulationM(30, 120);
    for (const mode of ['EGM96', 'WGS84'] as const) {
      const shift = mode === 'WGS84' ? geoidN : 0;
      const mHigh = createDefaultMission('waypoint', { lng: 120, lat: 30 });
      Object.assign(mHigh.config, { heightMode: mode, takeoffPoint: { lng: 120, lat: 30, alt: 100 } });
      mHigh.waypoints = [mkWp(0, 120, 30, 600 + shift), mkWp(1, 120.002, 30, 600 + shift)];
      const mUnder = createDefaultMission('waypoint', { lng: 120, lat: 30 });
      Object.assign(mUnder.config, { heightMode: mode, takeoffPoint: { lng: 120, lat: 30, alt: 100 } });
      mUnder.waypoints = [mkWp(0, 120, 30, 50 + shift), mkWp(1, 120.002, 30, 50 + shift)];

      const baseHigh = planMission(mHigh);
      const baseUnder = planMission(mUnder);
      for (const nonCoveringDem of [remoteDem, allNoDataDem]) {
        const rHigh = planMission(mHigh, { elevationGrid: nonCoveringDem });
        const rUnder = planMission(mUnder, { elevationGrid: nonCoveringDem });
        expect(rHigh.stats.elevationProfile.length).toBe(baseHigh.stats.elevationProfile.length);
        expect(rHigh.stats.minAglM).toBeCloseTo(baseHigh.stats.minAglM, 2);
        expect([rHigh.safety.domainStatus.ALTITUDE_LIMIT, rHigh.safety.passed]).toEqual(['error', false]);
        expect(rUnder.stats.elevationProfile.length).toBe(baseUnder.stats.elevationProfile.length);
        expect(rUnder.stats.minAglM).toBeCloseTo(baseUnder.stats.minAglM, 2);
        expect([rUnder.safety.domainStatus.TERRAIN_CLEARANCE, rUnder.safety.passed]).toEqual(['error', false]);
      }
    }

    // R3-A3: relativeToStartPoint waypoint on NoData hole or exiting partial DEM must not fall back to takeoffEgm96
    const w = 21, h = 21, holeData = new Float32Array(w * h).fill(1000);
    for (let r = 9; r <= 11; r++) for (let c = 9; c <= 11; c++) holeData[r * w + c] = -9999;
    const holeDem: ElevationGrid = { width: w, height: h, bbox: [120.0, 30.0, 120.02, 30.02], data: holeData, noDataValue: -9999, verticalDatum: 'EGM96' };

    const mPeak = createDefaultMission('waypoint', { lng: 120.002, lat: 30.01 });
    Object.assign(mPeak.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: 120.002, lat: 30.01, alt: 1500 } });
    mPeak.waypoints = [mkWp(0, 120.004, 30.01, -450), mkWp(1, 120.01, 30.01, -450)];
    const rPeak = planMission(mPeak, { elevationGrid: holeDem });
    expect(rPeak.stats.minAglM).toBeCloseTo(50, 1);
    expect([rPeak.safety.domainStatus.TERRAIN_CLEARANCE, rPeak.safety.domainStatus.ALTITUDE_LIMIT, rPeak.safety.passed]).toEqual(['pass', 'pass', true]);

    const mVal = createDefaultMission('waypoint', { lng: 120.002, lat: 30.01 });
    Object.assign(mVal.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: 120.002, lat: 30.01, alt: 1 } });
    mVal.waypoints = [mkWp(0, 120.004, 30.01, 1050), mkWp(1, 120.01, 30.01, 1050)];
    const rVal = planMission(mVal, { elevationGrid: holeDem });
    expect(Math.max(...rVal.stats.elevationProfile.map((s) => s.aglM))).toBeCloseTo(51, 1);
    expect([rVal.safety.domainStatus.ALTITUDE_LIMIT, rVal.safety.domainStatus.TERRAIN_CLEARANCE, rVal.safety.passed]).toEqual(['pass', 'pass', true]);

    // Also verify distant takeoff (repro exact coordinates 119.5) produces zero altitude/terrain issues
    const mPeakFar = createDefaultMission('waypoint', { lng: 119.5, lat: 30.01 });
    Object.assign(mPeakFar.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: 119.5, lat: 30.01, alt: 1500 } });
    mPeakFar.waypoints = [mkWp(0, 120.004, 30.01, -450), mkWp(1, 120.01, 30.01, -450)];
    const rPeakFar = planMission(mPeakFar, { elevationGrid: holeDem });
    expect(rPeakFar.stats.minAglM).toBeCloseTo(50, 1);
    expect([rPeakFar.safety.domainStatus.TERRAIN_CLEARANCE, rPeakFar.safety.domainStatus.ALTITUDE_LIMIT]).toEqual(['pass', 'pass']);

    // Service ceiling & maxAltitudeM still enforced on NoData hole waypoint
    const mCeilHole = createDefaultMission('waypoint', { lng: 120.002, lat: 30.01 });
    Object.assign(mCeilHole.config, { heightMode: 'relativeToStartPoint', takeoffPoint: { lng: 120.002, lat: 30.01, alt: 1500 } });
    mCeilHole.waypoints = [mkWp(0, 120.004, 30.01, -450), mkWp(1, 120.01, 30.01, 5000)];
    const rCeilHole = planMission(mCeilHole, { elevationGrid: holeDem });
    expect(rCeilHole.stats.maxAltitudeM).toBeCloseTo(6500, 1);
    expect(rCeilHole.safety.issues.some((i) => i.code === 'SERVICE_CEILING_EXCEEDED')).toBe(true);

    // Mid-leg crossing a small DEM tile when both endpoints lie outside DEM still uses DEM and skips fabricated takeoffEgm96
    const midTile: ElevationGrid = { width: 11, height: 11, bbox: [120.005, 30.0, 120.015, 30.02], data: new Float32Array(121).fill(1000), verticalDatum: 'EGM96' };
    const mMidOnly = createDefaultMission('waypoint', { lng: 120.0, lat: 30.01 });
    Object.assign(mMidOnly.config, { heightMode: 'EGM96', takeoffPoint: { lng: 120.0, lat: 30.01, alt: 1500 } });
    mMidOnly.waypoints = [mkWp(0, 120.0, 30.01, 1050), mkWp(1, 120.02, 30.01, 1050)];
    const rMidOnly = planMission(mMidOnly, { elevationGrid: midTile });
    expect(rMidOnly.stats.minAglM).toBeCloseTo(50, 1);
    expect([rMidOnly.safety.domainStatus.TERRAIN_CLEARANCE, rMidOnly.safety.passed]).toEqual(['pass', true]);

    // R3-A4: PreparedDemGrid right/bottom boundary NoData parity vs sampleElevationEgm96 across 600 random bboxes
    const reproGrid: ElevationGrid = {
      width: 3, height: 3,
      bbox: [113.1234567, 22.1234567, 113.1234567 + 0.00731, 22.1234567 + 0.00619],
      data: new Float32Array([100, 100, -9999, 100, 100, -9999, -9999, -9999, -9999]),
      noDataValue: -9999, verticalDatum: 'EGM96',
    };
    const reproPrep = prepareDemGrid(reproGrid)!;
    const midLat = (reproGrid.bbox[1] + reproGrid.bbox[3]) * 0.5;
    expect(sampleElevationEgm96(reproGrid, reproGrid.bbox[2], midLat)).toBeUndefined();
    expect(samplePreparedDemEgm96(reproPrep, reproGrid.bbox[2], midLat)).toBeUndefined();

    let seed = 0x51a7c3d1;
    const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0) / 4294967296);
    for (let t = 0; t < 600; t++) {
      const minLng = -170 + rand() * 340, spanLng = 0.001 + rand() * 0.1;
      const minLat = -70 + rand() * 140, spanLat = 0.001 + rand() * 0.1;
      const maxLng = minLng + spanLng, maxLat = minLat + spanLat;
      const g: ElevationGrid = {
        width: 3, height: 3, bbox: [minLng, minLat, maxLng, maxLat],
        data: new Float32Array([100, 100, -9999, 100, 100, -9999, -9999, -9999, -9999]),
        noDataValue: -9999, verticalDatum: 'EGM96',
      };
      const p = prepareDemGrid(g)!;
      for (const [ql, qa] of [
        [maxLng, (minLat + maxLat) * 0.5],
        [(minLng + maxLng) * 0.5, minLat],
        [maxLng, minLat],
        [minLng, maxLat],
      ] as const) {
        const ref = sampleElevationEgm96(g, ql, qa);
        const got = samplePreparedDemEgm96(p, ql, qa);
        if (ref === undefined) expect(got).toBeUndefined();
        else expect(got).toBeCloseTo(ref, 6);
      }
    }

    // R3-A5: high-latitude 4990m vs 5010m EW leg both follow GC arc and catch narrow 300m ridge
    expect(canUseLinearDemStep(79.9, 79.9, 4990, 2)).toBe(false);
    expect(canUseLinearDemStep(60, 60, 800, 2)).toBe(true);
    const lat = 79.9;
    const dLng4990 = 4990 / (111320 * Math.cos((lat * Math.PI) / 180));
    const dLng5010 = 5010 / (111320 * Math.cos((lat * Math.PI) / 180));
    const aPt = { lng: 10.0, lat }, b4990 = { lng: 10.0 + dLng4990, lat }, b5010 = { lng: 10.0 + dLng5010, lat };
    const midGC = destinationPoint(aPt, haversineDistanceM(aPt, b4990) * 0.5, bearingDeg(aPt, b4990));
    const rw = 251, rh = 201, rBbox: [number, number, number, number] = [9.99, 79.899, 10.0 + dLng5010 + 0.01, 79.901];
    const rData = new Float32Array(rw * rh).fill(10);
    for (let r = 0; r < rh; r++) {
      const rLat = rBbox[3] - (r / (rh - 1)) * (rBbox[3] - rBbox[1]);
      for (let c = 0; c < rw; c++) {
        const cLng = rBbox[0] + (c / (rw - 1)) * (rBbox[2] - rBbox[0]);
        if (Math.abs(rLat - midGC.lat) < 0.000012 && Math.abs(cLng - midGC.lng) < 0.01) rData[r * rw + c] = 300;
      }
    }
    const ridgeDem: ElevationGrid = { width: rw, height: rh, bbox: rBbox, data: rData, verticalDatum: 'EGM96' };
    for (const endPt of [b4990, b5010]) {
      const m = createDefaultMission('waypoint', aPt);
      Object.assign(m.config, { heightMode: 'EGM96', takeoffPoint: { ...aPt, alt: 10 } });
      m.waypoints = [mkWp(0, aPt.lng, aPt.lat, 60), mkWp(1, endPt.lng, endPt.lat, 60)];
      const res = planMission(m, { elevationGrid: ridgeDem });
      expect(res.stats.minAglM).toBeLessThan(0);
      expect(res.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    }
  });

  it('R4-A2 & R4-A3: relative ULP snap on wide/tall DEM borders (20000..65537) and 0.8m leg DEM stats/safety parity', () => {
    // R4-A2a: 20000x4 wide DEM right-edge NoData border must stay undefined (zero false TERRAIN_COLLISION_RISK)
    const w = 20000, h = 4, wideData = new Float32Array(w * h).fill(1000);
    for (let r = 0; r < h; r++) wideData[r * w + (w - 1)] = -9999;
    const minLng = 113.1440067, maxLng = 113.15296670000001;
    const demWide: ElevationGrid = { width: w, height: h, bbox: [minLng, 22.1, maxLng, 22.11], data: wideData, noDataValue: -9999, verticalDatum: 'EGM96' };
    const prepWide = prepareDemGrid(demWide)!;
    expect(sampleElevationEgm96(demWide, maxLng, 22.1055)).toBeUndefined();
    expect(samplePreparedDemEgm96(prepWide, maxLng, 22.1055)).toBeUndefined();

    const mWide = createDefaultMission('waypoint', { lng: minLng, lat: 22.105 });
    Object.assign(mWide.config, { heightMode: 'EGM96', takeoffPoint: { lng: minLng, lat: 22.105, alt: 1000 } });
    mWide.waypoints = [
      mkWp(0, minLng, 22.105, 1050),
      mkWp(1, maxLng, 22.11, 1050),
      mkWp(2, maxLng, 22.101, 200),
    ];
    const rWide = planMission(mWide, { elevationGrid: demWide });
    expect(rWide.stats.minAglM).toBeCloseTo(50, 1);
    expect([rWide.safety.domainStatus.TERRAIN_CLEARANCE, rWide.safety.passed]).toEqual(['pass', true]);

    // R4-A2b: 4x20000 tall DEM bottom-edge NoData border (symmetric V-axis ULP snap)
    const tw = 4, th = 20000, tallData = new Float32Array(tw * th).fill(1000);
    for (let c = 0; c < tw; c++) tallData[(th - 1) * tw + c] = -9999;
    const minLat = 22.1000067, maxLat = 22.10896670000001;
    const demTall: ElevationGrid = { width: tw, height: th, bbox: [113.14, minLat, 113.15, maxLat], data: tallData, noDataValue: -9999, verticalDatum: 'EGM96' };
    const prepTall = prepareDemGrid(demTall)!;
    expect(sampleElevationEgm96(demTall, 113.145, minLat)).toBeUndefined();
    expect(samplePreparedDemEgm96(prepTall, 113.145, minLat)).toBeUndefined();

    const mTall = createDefaultMission('waypoint', { lng: 113.145, lat: maxLat });
    Object.assign(mTall.config, { heightMode: 'EGM96', takeoffPoint: { lng: 113.145, lat: maxLat, alt: 1000 } });
    mTall.waypoints = [
      mkWp(0, 113.145, maxLat, 1050),
      mkWp(1, 113.141, minLat, 1050),
      mkWp(2, 113.149, minLat, 200),
    ];
    const rTall = planMission(mTall, { elevationGrid: demTall });
    expect(rTall.stats.minAglM).toBeCloseTo(50, 1);
    expect([rTall.safety.domainStatus.TERRAIN_CLEARANCE, rTall.safety.passed]).toEqual(['pass', true]);

    // Parity across ultra-wide widths (32769, 65537) for both EGM96 and WGS84 verticalDatum
    for (const width of [32769, 65537]) {
      const d = new Float32Array(width * 2).fill(800);
      d[width - 1] = -9999; d[2 * width - 1] = -9999;
      for (const verticalDatum of ['EGM96', 'WGS84'] as const) {
        const g: ElevationGrid = { width, height: 2, bbox: [minLng, 22.1, maxLng, 22.11], data: d, noDataValue: -9999, verticalDatum };
        const p = prepareDemGrid(g)!;
        expect(sampleElevationEgm96(g, maxLng, 22.105)).toBeUndefined();
        expect(samplePreparedDemEgm96(p, maxLng, 22.105)).toBeUndefined();
      }
    }

    // R4-A3: 0.8m leg crossing DEM ridge must populate stats.elevationProfile & minAglM matching safety.ts
    const dLng08 = 0.8 / (111320 * Math.cos((30 * Math.PI) / 180));
    const tinyDem: ElevationGrid = {
      width: 5, height: 5,
      bbox: [120.0 + dLng08 * 0.25, 29.9999, 120.0 + dLng08 * 0.75, 30.0001],
      data: new Float32Array(25).fill(500), verticalDatum: 'EGM96',
    };
    const m08 = createDefaultMission('waypoint', { lng: 120.0, lat: 30.0 });
    Object.assign(m08.config, { heightMode: 'EGM96', takeoffPoint: { lng: 120.0, lat: 30.0, alt: 100 } });
    m08.waypoints = [mkWp(0, 120.0, 30.0, 150), mkWp(1, 120.0 + dLng08, 30.0, 150)];
    const r08 = planMission(m08, { elevationGrid: tinyDem });
    expect(r08.stats.elevationProfile.length).toBeGreaterThanOrEqual(1);
    expect(r08.stats.minAglM).toBeCloseTo(-350, 1);
    expect(r08.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    expect(r08.safety.issues.find((i) => i.domain === 'TERRAIN_CLEARANCE')?.actualValue).toBeCloseTo(-350, 1);
  });

  it('R5-A1: 1.0m DEM step parity between stats and safety (odd-meter wall & NoData-surrounded terrain strip)', () => {
    const mToDLng = (m: number) => m / (111320 * Math.cos((30 * Math.PI) / 180));
    const cellM = 1.0;
    const minLng = 120.0, minLat = 30.0;
    const h = 5;
    const spanLat = ((h - 1) * cellM) / 111320;
    const maxLat = minLat + spanLat, midLat = (minLat + maxLat) * 0.5;

    // Case A: 1.0m all-valid DEM with odd-meter 1m-wide 500m wall at x=37m on a 100m leg
    const w100 = 101;
    const spanLng100 = mToDLng((w100 - 1) * cellM);
    const data100 = new Float32Array(w100 * h).fill(100);
    for (let r = 0; r < h; r++) data100[r * w100 + 37] = 500;
    const dem1mWall: ElevationGrid = {
      width: w100, height: h, bbox: [minLng, minLat, minLng + spanLng100, maxLat],
      data: data100, verticalDatum: 'EGM96',
    };
    const m100 = createDefaultMission('waypoint', { lng: minLng, lat: midLat });
    Object.assign(m100.config, { heightMode: 'EGM96', takeoffPoint: { lng: minLng, lat: midLat, alt: 100 } });
    m100.waypoints = [mkWp(0, minLng, midLat, 150), mkWp(1, minLng + spanLng100, midLat, 150)];
    const r100 = planMission(m100, { elevationGrid: dem1mWall });
    expect(r100.stats.minAglM).toBe(-350);
    expect(r100.stats.elevationProfile.length).toBeGreaterThan(0);
    expect(Math.min(...r100.stats.elevationProfile.map((s) => s.aglM))).toBe(-350);
    expect(r100.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    expect(r100.safety.issues.find((i) => i.domain === 'TERRAIN_CLEARANCE')?.actualValue).toBe(-350);

    // Case B: 1.0m DEM with NoData surrounding a 1m-wide 500m terrain strip at x=1m on a 4m leg
    const w4 = 11;
    const spanLng4 = mToDLng((w4 - 1) * cellM);
    const dataNd = new Float32Array(w4 * h).fill(-9999);
    for (let r = 0; r < h; r++) dataNd[r * w4 + 1] = 500;
    const dem1mStrip: ElevationGrid = {
      width: w4, height: h, bbox: [minLng, minLat, minLng + spanLng4, maxLat],
      data: dataNd, noDataValue: -9999, verticalDatum: 'EGM96',
    };
    const m4 = createDefaultMission('waypoint', { lng: minLng, lat: midLat });
    Object.assign(m4.config, { heightMode: 'EGM96', takeoffPoint: { lng: minLng, lat: midLat, alt: 100 } });
    m4.waypoints = [mkWp(0, minLng, midLat, 150), mkWp(1, minLng + (4 / (w4 - 1)) * spanLng4, midLat, 150)];
    expect(hasPreparedDemMissionCoverage(prepareDemGrid(dem1mStrip)!, m4.waypoints)).toBe(true);
    const r4 = planMission(m4, { elevationGrid: dem1mStrip });
    expect(r4.stats.minAglM).toBe(-350);
    expect(r4.stats.elevationProfile.length).toBeGreaterThan(0);
    expect(Math.min(...r4.stats.elevationProfile.map((s) => s.aglM))).toBe(-350);
    expect(r4.safety.domainStatus.TERRAIN_CLEARANCE).toBe('error');
    expect(r4.safety.issues.find((i) => i.domain === 'TERRAIN_CLEARANCE')?.actualValue).toBe(-350);
  });
});
