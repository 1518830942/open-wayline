import { describe, expect, it } from 'vitest';
import {
  bufferPolygonEnu,
  computeAltitudeForGsd,
  computeCameraFootprintSize,
  computeCameraFrustum,
  computeGsdCm,
  convertAltitude,
  createDefaultMission,
  createSyntheticDemGrid,
  destinationPoint,
  encodeRawGeoTiffDem,
  enuToWgs84,
  getDroneProfile,
  getEgm96UndulationM,
  haversineDistanceM,
  parseGeoTiffDem,
  parseRawGeoTiffFallback,
  planMission,
  pointInPolygon,
  polygonAreaSqm,
  polygonCentroid,
  sampleElevation,
  segmentIntersectsPolygon,
  vincentyDistanceM,
  wgs84ToEnu,
  bearingDeg,
} from '../src/index.js';

describe('Geodesy & EGM96 Altitude Engine', () => {
  it('converts WGS84 <-> ENU accurately to sub-millimeter precision', () => {
    const origin = { lng: 113.9432, lat: 22.5412, alt: 12.5 };
    const enu = { east: 345.67, north: -218.43, up: 65.2 };
    const wgs = enuToWgs84(enu, origin);
    const back = wgs84ToEnu(wgs, origin);

    expect(back.east).toBeCloseTo(enu.east, 3);
    expect(back.north).toBeCloseTo(enu.north, 3);
    expect(back.up).toBeCloseTo(enu.up, 3);
  });

  it('computes consistent Haversine, Vincenty, bearing, and destinationPoint', () => {
    const start = { lng: 113.9432, lat: 22.5412 };
    const dest = destinationPoint(start, 500, 62.5);
    const dHav = haversineDistanceM(start, dest);
    const dVin = vincentyDistanceM(start, dest);
    const brng = bearingDeg(start, dest);

    expect(dHav).toBeCloseTo(500, 0);
    expect(Math.abs(dVin - dHav)).toBeLessThan(2.5);
    expect(brng).toBeCloseTo(62.5, 0);
  });

  it('computes polygon area, centroid, point-in-polygon, segment intersection, and inset/outset buffer', () => {
    const origin = { lng: 113.9432, lat: 22.5412, alt: 0 };
    const squareEnu = [
      { east: 0, north: 0 },
      { east: 100, north: 0 },
      { east: 100, north: 100 },
      { east: 0, north: 100 },
    ];
    const squareGeo = squareEnu.map((p) => {
      const g = enuToWgs84({ ...p, up: 0 }, origin);
      return { lng: g.lng, lat: g.lat };
    });

    const area = polygonAreaSqm(squareGeo);
    expect(area).toBeGreaterThan(9950);
    expect(area).toBeLessThan(10050);

    const centroid = polygonCentroid(squareGeo);
    expect(pointInPolygon(centroid, squareGeo)).toBe(true);

    const outsideWest = enuToWgs84({ east: -50, north: 50, up: 0 }, origin);
    const outsideEast = enuToWgs84({ east: 150, north: 50, up: 0 }, origin);
    expect(pointInPolygon(outsideWest, squareGeo)).toBe(false);
    expect(segmentIntersectsPolygon(outsideWest, outsideEast, squareGeo)).toBe(true);

    const outset = bufferPolygonEnu(squareEnu, 10);
    const inset = bufferPolygonEnu(squareEnu, -10);
    // Outset 100x100 by 10m -> 120x120 = 14400
    const outsetSpan = Math.max(...outset.map((p) => p.east)) - Math.min(...outset.map((p) => p.east));
    const insetSpan = Math.max(...inset.map((p) => p.east)) - Math.min(...inset.map((p) => p.east));
    expect(outsetSpan).toBeCloseTo(120, 1);
    expect(insetSpan).toBeCloseTo(80, 1);
  });

  it('provides physically plausible EGM96 undulation and exact 5-mode altitude round-trip', () => {
    // Indian Ocean geoid low (~ -70..-100m), Europe geoid high (~ +30..+50m), US negative
    const nIndia = getEgm96UndulationM(5, 78);
    const nEurope = getEgm96UndulationM(48, 5);
    const nUS = getEgm96UndulationM(38, -95);
    expect(nIndia).toBeLessThan(-35);
    expect(nEurope).toBeGreaterThan(25);
    expect(nUS).toBeLessThan(-10);

    // Continuity across +-180 dateline
    const nWest = getEgm96UndulationM(10, 179.9);
    const nEast = getEgm96UndulationM(10, -179.9);
    expect(Math.abs(nWest - nEast)).toBeLessThan(1.0);

    // Round-trip across all 5 modes
    const ctx = {
      lat: 22.5412,
      lng: 113.9432,
      takeoffEgm96AltM: 35,
      groundEgm96AltM: 52,
    };
    const rel = 60;
    const egm = convertAltitude(rel, 'relativeToStartPoint', 'EGM96', ctx);
    const wgs = convertAltitude(egm, 'EGM96', 'WGS84', ctx);
    const agl = convertAltitude(wgs, 'WGS84', 'aboveGroundLevel', ctx);
    const rtf = convertAltitude(agl, 'aboveGroundLevel', 'realTimeFollowSurface', ctx);
    const backRel = convertAltitude(rtf, 'realTimeFollowSurface', 'relativeToStartPoint', ctx);

    expect(egm).toBeCloseTo(95, 5);
    expect(agl).toBeCloseTo(43, 5);
    expect(backRel).toBeCloseTo(rel, 5);
  });
});

describe('GeoTIFF DEM Reader & Terrain Following', () => {
  it('encodes and parses a Float32 GeoTIFF via both geotiff library and raw TIFF fallback', async () => {
    const center = { lng: 113.9432, lat: 22.5412 };
    const synthetic = createSyntheticDemGrid(center, {
      resolution: 16,
      baseElevationM: 25,
      hillHeightM: 40,
    });
    const encoded = encodeRawGeoTiffDem(synthetic);

    const parsed = await parseGeoTiffDem(encoded, 'test-dem.tif');
    expect(parsed.width).toBe(16);
    expect(parsed.height).toBe(16);

    const rawParsed = parseRawGeoTiffFallback(encoded.buffer as ArrayBuffer, 'raw-dem.tif');
    expect(rawParsed.width).toBe(16);
    expect(rawParsed.height).toBe(16);

    const expectedVal = sampleElevation(synthetic, center.lng, center.lat);
    const parsedVal = sampleElevation(parsed, center.lng, center.lat);
    const rawVal = sampleElevation(rawParsed, center.lng, center.lat);
    expect(expectedVal).toBeDefined();
    expect(parsedVal!).toBeCloseTo(expectedVal!, 2);
    expect(rawVal!).toBeCloseTo(expectedVal!, 2);

    // Out-of-bounds returns undefined
    expect(sampleElevation(parsed, 0, 0)).toBeUndefined();
  });

  it('densifies waypoints along terrain relief in aboveGroundLevel mode', () => {
    const center = { lng: 113.9432, lat: 22.5412 };
    const dem = createSyntheticDemGrid(center, {
      spanDeg: 0.01,
      resolution: 32,
      baseElevationM: 20,
      hillHeightM: 50,
    });
    const mission = createDefaultMission('waypoint', center);
    mission.config.heightMode = 'aboveGroundLevel';
    mission.config.terrainFollowSpacingM = 20;

    const compiled = planMission(mission, { elevationGrid: dem });
    expect(compiled.waypoints.length).toBeGreaterThan(mission.waypoints.length);
    for (const wp of compiled.waypoints) {
      expect(wp.groundAlt).toBeDefined();
      expect(wp.egm96Alt).toBeDefined();
      expect(wp.ellipsoidAlt).toBeDefined();
    }
  });
});

describe('Optical Camera FOV & GSD Math', () => {
  it('computes exact GSD <-> altitude inverse and 3D frustum ground footprint', () => {
    const m3e = getDroneProfile('m3e');
    const gsdAt80m = computeGsdCm(80, m3e.camera);
    const altBack = computeAltitudeForGsd(gsdAt80m, m3e.camera);
    expect(altBack).toBeCloseTo(80, 3);
    // M3E 4/3 sensor at 80m is ~2.13 cm/px
    expect(gsdAt80m).toBeGreaterThan(1.5);
    expect(gsdAt80m).toBeLessThan(3.0);

    const fp = computeCameraFootprintSize(80, m3e.camera);
    expect(fp.widthM).toBeGreaterThan(fp.heightM);
    expect(fp.hfovDeg).toBeGreaterThan(60);
    expect(fp.hfovDeg).toBeLessThan(85);

    const frustumNadir = computeCameraFrustum(
      { lng: 113.9432, lat: 22.5412, alt: 80 },
      0,
      -90,
      m3e.camera,
      { groundElevationM: 0 },
    );
    expect(frustumNadir.nearCorners).toHaveLength(4);
    expect(frustumNadir.farCorners).toHaveLength(4);
    expect(frustumNadir.groundFootprint).toHaveLength(4);
    expect(frustumNadir.centerRayGroundHit).toBeDefined();
    expect(frustumNadir.centerRayGroundHit!.lng).toBeCloseTo(113.9432, 5);
    expect(frustumNadir.centerRayGroundHit!.lat).toBeCloseTo(22.5412, 5);
    expect(frustumNadir.gsdCm).toBeCloseTo(gsdAt80m, 1);

    // Zoomed oblique frustum has narrower FOV
    const frustumZoomed = computeCameraFrustum(
      { lng: 113.9432, lat: 22.5412, alt: 80 },
      90,
      -45,
      m3e.camera,
      { zoomRatio: 4, groundElevationM: 0 },
    );
    expect(frustumZoomed.hfovDeg).toBeLessThan(frustumNadir.hfovDeg / 2);
    expect(frustumZoomed.centerRayGroundHit!.lng).toBeGreaterThan(113.9432);
  });
});
