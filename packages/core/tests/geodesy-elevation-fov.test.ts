import { describe, expect, it } from 'vitest';
import {
  bearingDeg, bufferPolygonEnu, computeAltitudeForGsd, computeCameraFootprintSize,
  computeCameraFrustum, computeGsdCm, convertAltitude, createDefaultMission,
  createSyntheticDemGrid, destinationPoint, encodeRawGeoTiffDem, enuToWgs84,
  getDroneProfile, getEgm96UndulationM, haversineDistanceM, parseGeoTiffDem,
  parseRawGeoTiffFallback, planMission, pointInPolygon, polygonAreaSqm,
  polygonCentroid, sampleElevation, segmentIntersectsPolygon, vincentyDistanceM, wgs84ToEnu,
} from '../src/index.js';
import { CENTER, ORIGIN, enuRect } from './_helpers.js';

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
