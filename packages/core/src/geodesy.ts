import {
  EGM96_GRID_COLS,
  EGM96_GRID_ROWS,
  EGM96_GRID_STEP_DEG,
  EGM96_QUANT_SCALE,
  getEgm96GridQuantized,
} from './egm96-data.js';
import type {
  EnuPoint,
  GeoPoint2D,
  GeoPoint3D,
  HeightMode,
  Waypoint,
} from './types.js';

export function isValidWgs84Coord(lng: number, lat: number): boolean {
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;
export const WGS84_B = WGS84_A * (1 - WGS84_F);
export const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;
export const EARTH_MEAN_RADIUS_M = 6371008.8;

const WGS84_ONE_MINUS_F = 1 - WGS84_F;
const WGS84_ONE_MINUS_E2 = 1 - WGS84_E2;
const WGS84_E2_A = WGS84_E2 * WGS84_A;
const WGS84_EP2_B = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / WGS84_B;
const EGM96_INV_STEP_DEG = 1 / EGM96_GRID_STEP_DEG;
const EGM96_INV_QUANT_SCALE = 1 / EGM96_QUANT_SCALE;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function degToRad(deg: number): number {
  return deg * DEG_TO_RAD;
}

export function radToDeg(rad: number): number {
  return rad * RAD_TO_DEG;
}

export function normalizeHeadingDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

export function normalizeSignedAngleDeg(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180 && deg > 0) a = 180;
  return a;
}

export interface EcefPoint {
  x: number;
  y: number;
  z: number;
}

export function wgs84ToEcef(pt: GeoPoint3D): EcefPoint {
  const latRad = pt.lat * DEG_TO_RAD;
  const lngRad = pt.lng * DEG_TO_RAD;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLng = Math.sin(lngRad);
  const cosLng = Math.cos(lngRad);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const rHoriz = (N + pt.alt) * cosLat;
  return {
    x: rHoriz * cosLng,
    y: rHoriz * sinLng,
    z: (N * WGS84_ONE_MINUS_E2 + pt.alt) * sinLat,
  };
}

/**
 * Closed-form Bowring (1985) ECEF -> WGS84 geodetic inversion (< 1e-10 m error
 * across terrestrial/airspace altitudes without iterative sin/atan2 loops).
 */
export function ecefToWgs84(ecef: EcefPoint): GeoPoint3D {
  const x = ecef.x;
  const y = ecef.y;
  const z = ecef.z;
  const p = Math.sqrt(x * x + y * y);
  if (p < 1e-10) {
    return {
      lng: 0,
      lat: z >= 0 ? 90 : -90,
      alt: Math.abs(z) - WGS84_B,
    };
  }
  const lng = Math.atan2(y, x) * RAD_TO_DEG;
  let u = z * WGS84_A;
  let v = p * WGS84_B;
  let invHyp = 1 / Math.sqrt(u * u + v * v);
  let sinT = u * invHyp;
  let cosT = v * invHyp;

  let numLat = z + WGS84_EP2_B * sinT * sinT * sinT;
  let denLat = p - WGS84_E2_A * cosT * cosT * cosT;

  // Algebraic reduced-latitude refinement: achieves IEEE-754 Float64 machine precision (~2e-9 m) up to 100 km
  u = numLat * WGS84_ONE_MINUS_F;
  v = denLat;
  invHyp = 1 / Math.sqrt(u * u + v * v);
  sinT = u * invHyp;
  cosT = v * invHyp;
  numLat = z + WGS84_EP2_B * sinT * sinT * sinT;
  denLat = p - WGS84_E2_A * cosT * cosT * cosT;

  const latRad = Math.atan2(numLat, denLat);

  let sinLat: number;
  let cosLat: number;
  if (denLat > 0) {
    const invLatHyp = 1 / Math.sqrt(numLat * numLat + denLat * denLat);
    sinLat = numLat * invLatHyp;
    cosLat = denLat * invLatHyp;
  } else {
    sinLat = Math.sin(latRad);
    cosLat = Math.cos(latRad);
  }

  const w = Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const alt = p * cosLat + z * sinLat - WGS84_A * w;

  return {
    lng,
    lat: latRad * RAD_TO_DEG,
    alt,
  };
}

export interface EnuFrame {
  readonly originLng: number;
  readonly originLat: number;
  readonly originAlt: number;
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
  readonly sinLat: number;
  readonly cosLat: number;
  readonly sinLng: number;
  readonly cosLng: number;
  toEnu(pt: GeoPoint3D): EnuPoint;
  toEnuXY(lng: number, lat: number, alt?: number): Point2D;
  toWgs84(enu: EnuPoint): GeoPoint3D;
  toWgs84XY(east: number, north: number): GeoPoint2D;
  toWgs84XYInto(east: number, north: number, out: GeoPoint2D): GeoPoint2D;
}

class CachedEnuFrame implements EnuFrame {
  readonly originLng: number;
  readonly originLat: number;
  readonly originAlt: number;
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
  readonly sinLat: number;
  readonly cosLat: number;
  readonly sinLng: number;
  readonly cosLng: number;
  private readonly sinLatCosLng: number;
  private readonly sinLatSinLng: number;
  private readonly cosLatCosLng: number;
  private readonly cosLatSinLng: number;

  constructor(origin: GeoPoint3D) {
    const lng = origin.lng;
    const lat = origin.lat;
    const alt = origin.alt;
    this.originLng = lng;
    this.originLat = lat;
    this.originAlt = alt;

    const latRad = lat * DEG_TO_RAD;
    const lngRad = lng * DEG_TO_RAD;
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const sinLng = Math.sin(lngRad);
    const cosLng = Math.cos(lngRad);
    this.sinLat = sinLat;
    this.cosLat = cosLat;
    this.sinLng = sinLng;
    this.cosLng = cosLng;
    this.sinLatCosLng = sinLat * cosLng;
    this.sinLatSinLng = sinLat * sinLng;
    this.cosLatCosLng = cosLat * cosLng;
    this.cosLatSinLng = cosLat * sinLng;

    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const rHoriz = (N + alt) * cosLat;
    this.ox = rHoriz * cosLng;
    this.oy = rHoriz * sinLng;
    this.oz = (N * WGS84_ONE_MINUS_E2 + alt) * sinLat;
  }

  toEnu(pt: GeoPoint3D): EnuPoint {
    const latRad = pt.lat * DEG_TO_RAD;
    const lngRad = pt.lng * DEG_TO_RAD;
    const sLat = Math.sin(latRad);
    const cLat = Math.cos(latRad);
    const sLng = Math.sin(lngRad);
    const cLng = Math.cos(lngRad);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sLat * sLat);
    const rHoriz = (N + pt.alt) * cLat;
    const dx = rHoriz * cLng - this.ox;
    const dy = rHoriz * sLng - this.oy;
    const dz = (N * WGS84_ONE_MINUS_E2 + pt.alt) * sLat - this.oz;

    return {
      east: -this.sinLng * dx + this.cosLng * dy,
      north: -this.sinLatCosLng * dx - this.sinLatSinLng * dy + this.cosLat * dz,
      up: this.cosLatCosLng * dx + this.cosLatSinLng * dy + this.sinLat * dz,
    };
  }

  toEnuXY(lng: number, lat: number, alt = 0): Point2D {
    const latRad = lat * DEG_TO_RAD;
    const lngRad = lng * DEG_TO_RAD;
    const sLat = Math.sin(latRad);
    const cLat = Math.cos(latRad);
    const sLng = Math.sin(lngRad);
    const cLng = Math.cos(lngRad);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sLat * sLat);
    const rHoriz = (N + alt) * cLat;
    const dx = rHoriz * cLng - this.ox;
    const dy = rHoriz * sLng - this.oy;
    const dz = (N * WGS84_ONE_MINUS_E2 + alt) * sLat - this.oz;

    return {
      east: -this.sinLng * dx + this.cosLng * dy,
      north: -this.sinLatCosLng * dx - this.sinLatSinLng * dy + this.cosLat * dz,
    };
  }

  toWgs84(enu: EnuPoint): GeoPoint3D {
    const e = enu.east;
    const n = enu.north;
    const u = enu.up;
    const x =
      this.ox - this.sinLng * e - this.sinLatCosLng * n + this.cosLatCosLng * u;
    const y =
      this.oy + this.cosLng * e - this.sinLatSinLng * n + this.cosLatSinLng * u;
    const z = this.oz + this.cosLat * n + this.sinLat * u;
    return ecefToWgs84({ x, y, z });
  }

  toWgs84XY(east: number, north: number): GeoPoint2D {
    return this.toWgs84XYInto(east, north, { lng: 0, lat: 0 });
  }

  toWgs84XYInto(east: number, north: number, out: GeoPoint2D): GeoPoint2D {
    const x = this.ox - this.sinLng * east - this.sinLatCosLng * north;
    const y = this.oy + this.cosLng * east - this.sinLatSinLng * north;
    const z = this.oz + this.cosLat * north;
    const p = Math.sqrt(x * x + y * y);
    if (p < 1e-10) {
      out.lng = 0;
      out.lat = z >= 0 ? 90 : -90;
      return out;
    }
    let u = z * WGS84_A;
    let v = p * WGS84_B;
    let invHyp = 1 / Math.sqrt(u * u + v * v);
    let sinT = u * invHyp;
    let cosT = v * invHyp;
    let numLat = z + WGS84_EP2_B * sinT * sinT * sinT;
    let denLat = p - WGS84_E2_A * cosT * cosT * cosT;
    u = numLat * WGS84_ONE_MINUS_F;
    v = denLat;
    invHyp = 1 / Math.sqrt(u * u + v * v);
    sinT = u * invHyp;
    cosT = v * invHyp;
    numLat = z + WGS84_EP2_B * sinT * sinT * sinT;
    denLat = p - WGS84_E2_A * cosT * cosT * cosT;
    out.lng = Math.atan2(y, x) * RAD_TO_DEG;
    out.lat = Math.atan2(numLat, denLat) * RAD_TO_DEG;
    return out;
  }
}

let lastEnuFrame: CachedEnuFrame | null = null;

export function createEnuFrame(origin: GeoPoint3D): EnuFrame {
  if (
    lastEnuFrame !== null &&
    lastEnuFrame.originLng === origin.lng &&
    lastEnuFrame.originLat === origin.lat &&
    lastEnuFrame.originAlt === origin.alt
  ) {
    return lastEnuFrame;
  }
  const frame = new CachedEnuFrame(origin);
  lastEnuFrame = frame;
  return frame;
}

export function wgs84ToEnu(pt: GeoPoint3D, origin: GeoPoint3D): EnuPoint {
  return createEnuFrame(origin).toEnu(pt);
}

export function enuToWgs84(enu: EnuPoint, origin: GeoPoint3D): GeoPoint3D {
  return createEnuFrame(origin).toWgs84(enu);
}

export function haversineDistanceM(a: GeoPoint2D, b: GeoPoint2D): number {
  const dLat = degToRad(b.lat - a.lat);
  const dLng = degToRad(b.lng - a.lng);
  const lat1 = degToRad(a.lat);
  const lat2 = degToRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_MEAN_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Vincenty inverse formula on WGS84 ellipsoid with Haversine fallback for
 * nearly antipodal or coincident coordinates.
 */
export function vincentyDistanceM(a: GeoPoint2D, b: GeoPoint2D): number {
  if (Math.abs(a.lat - b.lat) < 1e-12 && Math.abs(a.lng - b.lng) < 1e-12) {
    return 0;
  }
  const phi1 = degToRad(a.lat);
  const phi2 = degToRad(b.lat);
  const L = degToRad(b.lng - a.lng);
  const U1 = Math.atan((1 - WGS84_F) * Math.tan(phi1));
  const U2 = Math.atan((1 - WGS84_F) * Math.tan(phi2));
  const sinU1 = Math.sin(U1);
  const cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2);
  const cosU2 = Math.cos(U2);

  let lambda = L;
  let sinSigma = 0;
  let cosSigma = 0;
  let sigma = 0;
  let cosSqAlpha = 0;
  let cos2SigmaM = 0;
  let converged = false;

  for (let i = 0; i < 60; i++) {
    const sinLambda = Math.sin(lambda);
    const cosLambda = Math.cos(lambda);
    const t1 = cosU2 * sinLambda;
    const t2 = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda;
    sinSigma = Math.hypot(t1, t2);
    if (sinSigma === 0) return 0;
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    const sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM =
      cosSqAlpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha : 0;
    const C =
      (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha));
    const nextLambda =
      L +
      (1 - C) *
        WGS84_F *
        sinAlpha *
        (sigma +
          C *
            sinSigma *
            (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(nextLambda - lambda) < 1e-12) {
      lambda = nextLambda;
      converged = true;
      break;
    }
    lambda = nextLambda;
  }

  if (!converged) {
    return haversineDistanceM(a, b);
  }

  const uSq =
    (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) /
    (WGS84_B * WGS84_B);
  const A =
    1 +
    (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma =
    B *
    sinSigma *
    (cos2SigmaM +
      (B / 4) *
        (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
          (B / 6) *
            cos2SigmaM *
            (-3 + 4 * sinSigma * sinSigma) *
            (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  return WGS84_B * A * (sigma - deltaSigma);
}

/** Forward azimuth bearing in degrees [0, 360), clockwise from true North. */
export function bearingDeg(a: GeoPoint2D, b: GeoPoint2D): number {
  const lat1 = degToRad(a.lat);
  const lat2 = degToRad(b.lat);
  const dLng = degToRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return normalizeHeadingDeg(radToDeg(Math.atan2(y, x)));
}

/** Destination point given start, distance in meters, and bearing in degrees. */
export function destinationPoint(
  origin: GeoPoint2D,
  distanceM: number,
  bearingDegVal: number,
): GeoPoint2D {
  return destinationPointInto(origin.lng, origin.lat, distanceM, bearingDegVal, {
    lng: 0,
    lat: 0,
  });
}

/** Zero-allocation destination point writing into a caller-supplied `out` object. */
export function destinationPointInto(
  startLng: number,
  startLat: number,
  distanceM: number,
  bearingDegVal: number,
  out: GeoPoint2D,
): GeoPoint2D {
  const angularDist = distanceM / EARTH_MEAN_RADIUS_M;
  const brng = bearingDegVal * DEG_TO_RAD;
  const lat1 = startLat * DEG_TO_RAD;
  const lng1 = startLng * DEG_TO_RAD;

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAd = Math.sin(angularDist);
  const cosAd = Math.cos(angularDist);

  const sinLat2 = sinLat1 * cosAd + cosLat1 * sinAd * Math.cos(brng);
  const clampedSinLat2 = sinLat2 < -1 ? -1 : sinLat2 > 1 ? 1 : sinLat2;
  const lat2 = Math.asin(clampedSinLat2);
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(brng) * sinAd * cosLat1,
      cosAd - sinLat1 * Math.sin(lat2),
    );
  out.lng = ((lng2 * RAD_TO_DEG + 540) % 360) - 180;
  out.lat = lat2 * RAD_TO_DEG;
  return out;
}

export interface Point2D {
  east: number;
  north: number;
}

export function polygonSignedAreaEnu(ring: Point2D[]): number {
  if (ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a.east * b.north - b.east * a.north;
  }
  return sum / 2;
}

/**
 * Wraps a longitudinal difference into [-180, +180] along the shortest arc.
 */
export function wrapDeltaLngDeg(delta: number): number {
  if (!Number.isFinite(delta)) return 0;
  const w = ((((delta + 180) % 360) + 360) % 360) - 180;
  return w === -180 && delta > 0 ? 180 : w;
}

/**
 * Wraps any longitude in degrees into canonical [-180, +180].
 */
export function wrapLng180(lng: number): number {
  if (!Number.isFinite(lng)) return 0;
  const w = ((((lng + 180) % 360) + 360) % 360) - 180;
  return w === -180 && lng > 0 ? 180 : w;
}

export function polygonCentroid(polygon: GeoPoint2D[]): GeoPoint2D {
  if (polygon.length === 0) return { lng: 0, lat: 0 };
  if (polygon.length === 1) return { lng: polygon[0].lng, lat: polygon[0].lat };
  if (polygon.length === 2) {
    return {
      lng: wrapLng180(
        polygon[0].lng + wrapDeltaLngDeg(polygon[1].lng - polygon[0].lng) / 2,
      ),
      lat: (polygon[0].lat + polygon[1].lat) / 2,
    };
  }
  const ref: GeoPoint3D = { lng: polygon[0].lng, lat: polygon[0].lat, alt: 0 };
  const enu = polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, ref));
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < enu.length; i++) {
    const a = enu[i];
    const b = enu[(i + 1) % enu.length];
    const cross = a.east * b.north - b.east * a.north;
    area2 += cross;
    cx += (a.east + b.east) * cross;
    cy += (a.north + b.north) * cross;
  }
  if (Math.abs(area2) < 1e-9) {
    const avgE = enu.reduce((s, p) => s + p.east, 0) / enu.length;
    const avgN = enu.reduce((s, p) => s + p.north, 0) / enu.length;
    const geo = enuToWgs84({ east: avgE, north: avgN, up: 0 }, ref);
    return { lng: geo.lng, lat: geo.lat };
  }
  const geo = enuToWgs84(
    { east: cx / (3 * area2), north: cy / (3 * area2), up: 0 },
    ref,
  );
  return { lng: geo.lng, lat: geo.lat };
}

export function polygonAreaSqm(polygon: GeoPoint2D[]): number {
  if (polygon.length < 3) return 0;
  const center = polygonCentroid(polygon);
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const enu = polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  return Math.abs(polygonSignedAreaEnu(enu));
}

export function isClockwise(polygon: GeoPoint2D[]): boolean {
  if (polygon.length < 3) return false;
  const center = polygonCentroid(polygon);
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const enu = polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  return polygonSignedAreaEnu(enu) < 0;
}

export function ensureCounterClockwise(polygon: GeoPoint2D[]): GeoPoint2D[] {
  return isClockwise(polygon) ? [...polygon].reverse() : [...polygon];
}

/**
 * Precomputed antimeridian-unwrapped 2D polygon representation with flat
 * `Float64Array` coordinates and bounding box for zero-allocation spatial queries.
 */
export interface PreparedPolygon2D {
  readonly count: number;
  readonly lngs: Float64Array;
  readonly lats: Float64Array;
  readonly minLng: number;
  readonly maxLng: number;
  readonly minLat: number;
  readonly maxLat: number;
  readonly centerLng: number;
}

export function preparePolygon2D(polygon: readonly GeoPoint2D[]): PreparedPolygon2D {
  const n = polygon.length;
  if (n === 0) {
    return {
      count: 0,
      lngs: new Float64Array(0),
      lats: new Float64Array(0),
      minLng: 0,
      maxLng: 0,
      minLat: 0,
      maxLat: 0,
      centerLng: 0,
    };
  }
  const lngs = new Float64Array(n);
  const lats = new Float64Array(n);
  let currLng = polygon[0].lng;
  const firstLat = polygon[0].lat;
  let minLng = currLng;
  let maxLng = currLng;
  let minLat = firstLat;
  let maxLat = firstLat;
  lngs[0] = currLng;
  lats[0] = firstLat;

  for (let i = 1; i < n; i++) {
    currLng += wrapDeltaLngDeg(polygon[i].lng - polygon[i - 1].lng);
    const lat = polygon[i].lat;
    lngs[i] = currLng;
    lats[i] = lat;
    if (currLng < minLng) minLng = currLng;
    if (currLng > maxLng) maxLng = currLng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  return {
    count: n,
    lngs,
    lats,
    minLng,
    maxLng,
    minLat,
    maxLat,
    centerLng: (minLng + maxLng) * 0.5,
  };
}

export function pointInPreparedPolygonAligned(
  alignedLng: number,
  lat: number,
  prep: PreparedPolygon2D,
): boolean {
  const n = prep.count;
  if (
    n < 3 ||
    lat < prep.minLat - 1e-12 ||
    lat > prep.maxLat + 1e-12 ||
    alignedLng < prep.minLng - 1e-12 ||
    alignedLng > prep.maxLng + 1e-12
  ) {
    return false;
  }
  const lngs = prep.lngs;
  const lats = prep.lats;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const yi = lats[i];
    const yj = lats[j];
    if (yi > lat !== yj > lat) {
      const xi = lngs[i];
      const xj = lngs[j];
      if (alignedLng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-18) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

export function pointInPreparedPolygon(
  lng: number,
  lat: number,
  prep: PreparedPolygon2D,
): boolean {
  if (prep.count < 3 || lat < prep.minLat - 1e-12 || lat > prep.maxLat + 1e-12) {
    return false;
  }
  const alignedLng = prep.centerLng + wrapDeltaLngDeg(lng - prep.centerLng);
  return pointInPreparedPolygonAligned(alignedLng, lat, prep);
}

function pushEdgeIntersectionParams(
  ax: number,
  ay: number,
  rx: number,
  ry: number,
  r2: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  params: number[],
  boundaryHits: number[],
): void {
  const sx = dx - cx;
  const sy = dy - cy;
  const denom = rx * sy - ry * sx;
  const qpx = cx - ax;
  const qpy = cy - ay;

  if (Math.abs(denom) > 1e-14) {
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
      const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
      params.push(clamped);
      boundaryHits.push(clamped);
    }
    return;
  }

  const cross = qpx * ry - qpy * rx;
  if (Math.abs(cross) > 1e-12 || r2 < 1e-18) return;
  const t0 = (qpx * rx + qpy * ry) / r2;
  const t1 = ((dx - ax) * rx + (dy - ay) * ry) / r2;
  const lo = Math.max(0, Math.min(t0, t1));
  const hi = Math.min(1, Math.max(t0, t1));
  if (lo <= hi + 1e-9) {
    params.push(lo);
    boundaryHits.push(lo);
    if (hi > lo) {
      params.push(hi);
      boundaryHits.push(hi);
    }
  }
}

export function preparedPolygonSegmentIntervalsAligned(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  prep: PreparedPolygon2D,
): Array<[number, number]> {
  const n = prep.count;
  if (n < 3) return [];

  const segMinX = ax < bx ? ax : bx;
  const segMaxX = ax > bx ? ax : bx;
  const segMinY = ay < by ? ay : by;
  const segMaxY = ay > by ? ay : by;
  if (
    segMaxX < prep.minLng - 1e-9 ||
    segMinX > prep.maxLng + 1e-9 ||
    segMaxY < prep.minLat - 1e-9 ||
    segMinY > prep.maxLat + 1e-9
  ) {
    return [];
  }

  const rx = bx - ax;
  const ry = by - ay;
  const r2 = rx * rx + ry * ry;
  const params: number[] = [0, 1];
  const boundaryHits: number[] = [];
  const lngs = prep.lngs;
  const lats = prep.lats;

  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
    pushEdgeIntersectionParams(
      ax,
      ay,
      rx,
      ry,
      r2,
      lngs[i],
      lats[i],
      lngs[j],
      lats[j],
      params,
      boundaryHits,
    );
  }

  params.sort((x, y) => x - y);
  const uniq: number[] = [];
  for (let i = 0; i < params.length; i++) {
    const t = params[i];
    if (uniq.length === 0 || t - uniq[uniq.length - 1] > 1e-9) {
      uniq.push(t);
    }
  }

  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < uniq.length - 1; i++) {
    const t0 = uniq[i];
    const t1 = uniq[i + 1];
    const mid = (t0 + t1) * 0.5;
    if (pointInPreparedPolygonAligned(ax + rx * mid, ay + ry * mid, prep)) {
      if (
        intervals.length > 0 &&
        Math.abs(intervals[intervals.length - 1][1] - t0) < 1e-7
      ) {
        intervals[intervals.length - 1][1] = t1;
      } else {
        intervals.push([t0, t1]);
      }
    }
  }

  for (let i = 0; i < boundaryHits.length; i++) {
    const h = boundaryHits[i];
    let covered = false;
    for (let k = 0; k < intervals.length; k++) {
      if (h >= intervals[k][0] - 1e-7 && h <= intervals[k][1] + 1e-7) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      intervals.push([h, h]);
    }
  }

  if (intervals.length === 0 && pointInPreparedPolygonAligned(ax, ay, prep)) {
    intervals.push([0, 1]);
  }

  if (intervals.length > 1) {
    intervals.sort((x, y) => x[0] - y[0]);
  }
  return intervals;
}

export function preparedPolygonSegmentIntervals(
  a: GeoPoint2D,
  b: GeoPoint2D,
  prep: PreparedPolygon2D,
): Array<[number, number]> {
  if (prep.count < 3) return [];
  const segMinY = a.lat < b.lat ? a.lat : b.lat;
  const segMaxY = a.lat > b.lat ? a.lat : b.lat;
  if (segMaxY < prep.minLat - 1e-9 || segMinY > prep.maxLat + 1e-9) {
    return [];
  }
  const d = wrapDeltaLngDeg(b.lng - a.lng);
  const midAligned =
    prep.centerLng + wrapDeltaLngDeg(a.lng + d * 0.5 - prep.centerLng);
  const half = d * 0.5;
  return preparedPolygonSegmentIntervalsAligned(
    midAligned - half,
    a.lat,
    midAligned + half,
    b.lat,
    prep,
  );
}

function alignSegmentToRefLng(
  a: GeoPoint2D,
  b: GeoPoint2D,
  refLng: number,
): [GeoPoint2D, GeoPoint2D] {
  const d = wrapDeltaLngDeg(b.lng - a.lng);
  const midRaw = a.lng + d / 2;
  const midAligned = refLng + wrapDeltaLngDeg(midRaw - refLng);
  return [
    { lng: midAligned - d / 2, lat: a.lat },
    { lng: midAligned + d / 2, lat: b.lat },
  ];
}

export function pointInPolygon(pt: GeoPoint2D, polygon: GeoPoint2D[]): boolean {
  if (polygon.length < 3) return false;
  return pointInPreparedPolygon(pt.lng, pt.lat, preparePolygon2D(polygon));
}

function orient2d(a: GeoPoint2D, b: GeoPoint2D, c: GeoPoint2D): number {
  return (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng);
}

function onSegment(a: GeoPoint2D, b: GeoPoint2D, p: GeoPoint2D): boolean {
  return (
    p.lng <= Math.max(a.lng, b.lng) + 1e-12 &&
    p.lng + 1e-12 >= Math.min(a.lng, b.lng) &&
    p.lat <= Math.max(a.lat, b.lat) + 1e-12 &&
    p.lat + 1e-12 >= Math.min(a.lat, b.lat)
  );
}

export function segmentsIntersect(
  a1: GeoPoint2D,
  a2: GeoPoint2D,
  b1: GeoPoint2D,
  b2: GeoPoint2D,
): boolean {
  const dA = wrapDeltaLngDeg(a2.lng - a1.lng);
  const a1u: GeoPoint2D = { lng: a1.lng, lat: a1.lat };
  const a2u: GeoPoint2D = { lng: a1.lng + dA, lat: a2.lat };
  const aMid = a1.lng + dA / 2;
  const [b1u, b2u] = alignSegmentToRefLng(b1, b2, aMid);

  const o1 = orient2d(a1u, a2u, b1u);
  const o2 = orient2d(a1u, a2u, b2u);
  const o3 = orient2d(b1u, b2u, a1u);
  const o4 = orient2d(b1u, b2u, a2u);

  if (o1 * o2 < 0 && o3 * o4 < 0) return true;
  if (Math.abs(o1) < 1e-14 && onSegment(a1u, a2u, b1u)) return true;
  if (Math.abs(o2) < 1e-14 && onSegment(a1u, a2u, b2u)) return true;
  if (Math.abs(o3) < 1e-14 && onSegment(b1u, b2u, a1u)) return true;
  if (Math.abs(o4) < 1e-14 && onSegment(b1u, b2u, a2u)) return true;
  return false;
}

export function segmentIntersectsPolygon(
  a: GeoPoint2D,
  b: GeoPoint2D,
  polygon: GeoPoint2D[],
): boolean {
  return segmentPolygonIntersectionIntervals(a, b, polygon).length > 0;
}

export function segmentPolygonIntersectionIntervals(
  a: GeoPoint2D,
  b: GeoPoint2D,
  polygon: GeoPoint2D[],
): Array<[number, number]> {
  if (polygon.length < 3) return [];
  return preparedPolygonSegmentIntervals(a, b, preparePolygon2D(polygon));
}

/**
 * Offsets a simple 2D ENU polygon outward (offsetM > 0) or inward (offsetM < 0).
 * Uses outward edge normals with clamped miter intersections to prevent spikes.
 */
export function bufferPolygonEnu(
  polygon: Point2D[],
  offsetM: number,
): Point2D[] {
  if (polygon.length < 3 || !Number.isFinite(offsetM) || Math.abs(offsetM) < 1e-6) {
    return polygon.map((p) => ({ ...p }));
  }

  // Deduplicate consecutive coincident vertices (including closing wrap-around, R1-C05)
  const deduped: Point2D[] = [];
  for (const p of polygon) {
    if (!Number.isFinite(p.east) || !Number.isFinite(p.north)) continue;
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(p.east - prev.east, p.north - prev.north) >= 1e-6) {
      deduped.push({ east: p.east, north: p.north });
    }
  }
  while (
    deduped.length > 1 &&
    Math.hypot(
      deduped[deduped.length - 1].east - deduped[0].east,
      deduped[deduped.length - 1].north - deduped[0].north,
    ) < 1e-6
  ) {
    deduped.pop();
  }
  if (deduped.length < 3) {
    return polygon.map((p) => ({ ...p }));
  }

  const signedArea = polygonSignedAreaEnu(deduped);
  if (Math.abs(signedArea) < 1e-9) {
    return deduped.map((p) => ({ ...p }));
  }
  const ccw = signedArea >= 0 ? deduped : [...deduped].reverse();
  const n = ccw.length;

  // For CCW polygon, outward unit normal of edge (p_i -> p_{i+1}) is (dy, -dx) / len
  const edgeNormals: Point2D[] = [];
  for (let i = 0; i < n; i++) {
    const a = ccw[i];
    const b = ccw[(i + 1) % n];
    const dx = b.east - a.east;
    const dy = b.north - a.north;
    const len = Math.hypot(dx, dy);
    edgeNormals.push({ east: dy / len, north: -dx / len });
  }

  const out: Point2D[] = [];
  const miterLimit = 3.0;
  for (let i = 0; i < n; i++) {
    const nPrev = edgeNormals[(i - 1 + n) % n];
    const nCurr = edgeNormals[i];
    const bx = nPrev.east + nCurr.east;
    const by = nPrev.north + nCurr.north;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-6) {
      out.push({
        east: ccw[i].east + nCurr.east * offsetM,
        north: ccw[i].north + nCurr.north * offsetM,
      });
    } else {
      const ux = bx / bLen;
      const uy = by / bLen;
      const cosHalf = ux * nCurr.east + uy * nCurr.north;
      const scale =
        cosHalf > 1 / miterLimit
          ? Math.min(miterLimit, 1 / cosHalf)
          : miterLimit;
      out.push({
        east: ccw[i].east + ux * offsetM * scale,
        north: ccw[i].north + uy * offsetM * scale,
      });
    }
  }

  // Guard against degenerate single-axis or double-axis inverted inset (R1-C05)
  if (offsetM < 0) {
    const outArea = polygonSignedAreaEnu(out);
    let origMinE = Infinity;
    let origMaxE = -Infinity;
    let origMinN = Infinity;
    let origMaxN = -Infinity;
    let outMinE = Infinity;
    let outMaxE = -Infinity;
    let outMinN = Infinity;
    let outMaxN = -Infinity;
    let edgeDotSum = 0;

    for (let i = 0; i < n; i++) {
      const p = ccw[i];
      const q = out[i];
      if (p.east < origMinE) origMinE = p.east;
      if (p.east > origMaxE) origMaxE = p.east;
      if (p.north < origMinN) origMinN = p.north;
      if (p.north > origMaxN) origMaxN = p.north;
      if (q.east < outMinE) outMinE = q.east;
      if (q.east > outMaxE) outMaxE = q.east;
      if (q.north < outMinN) outMinN = q.north;
      if (q.north > outMaxN) outMaxN = q.north;

      const next = (i + 1) % n;
      const odx = ccw[next].east - p.east;
      const ody = ccw[next].north - p.north;
      const ndx = out[next].east - q.east;
      const ndy = out[next].north - q.north;
      edgeDotSum += odx * ndx + ody * ndy;
    }

    const escapedBbox =
      outMinE < origMinE - 1e-6 ||
      outMaxE > origMaxE + 1e-6 ||
      outMinN < origMinN - 1e-6 ||
      outMaxN > origMaxN + 1e-6;

    if (
      outArea <= 1e-6 ||
      outArea >= Math.abs(signedArea) ||
      escapedBbox ||
      edgeDotSum <= 0
    ) {
      return deduped.map((p) => ({ ...p }));
    }
  }

  return signedArea >= 0 ? out : out.reverse();
}

export function bufferPolygonGeo(
  polygon: GeoPoint2D[],
  offsetM: number,
): GeoPoint2D[] {
  if (polygon.length < 3 || Math.abs(offsetM) < 1e-6) {
    return polygon.map((p) => ({ ...p }));
  }
  const center = polygonCentroid(polygon);
  const origin: GeoPoint3D = { lng: center.lng, lat: center.lat, alt: 0 };
  const enu = polygon.map((p) => wgs84ToEnu({ ...p, alt: 0 }, origin));
  const buffered = bufferPolygonEnu(enu, offsetM);
  return buffered.map((p) => {
    const geo = enuToWgs84({ east: p.east, north: p.north, up: 0 }, origin);
    return { lng: geo.lng, lat: geo.lat };
  });
}

/**
 * Returns the EGM96 geoid undulation N(lat, lng) in meters, where:
 *   H_WGS84 (ellipsoidal) = H_EGM96 (orthometric) + N
 *
 * Uses an embedded full 15-arcminute (0.25°×0.25°, 721×1440) grid derived from
 * the public-domain U.S. NGA/NASA EGM96 geopotential model with standard bilinear
 * interpolation (~0.006 m RMS error vs official NGA/PROJ 15' reference,
 * zero external files required).
 * Returns 0 safely if non-finite coordinates are passed.
 */
export function getEgm96UndulationM(lat: number, lng: number): number {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return 0;
  }
  const grid = getEgm96GridQuantized();
  const clampedLat = lat < -90 ? -90 : lat > 90 ? 90 : lat;
  const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;

  const rowFloat = (90 - clampedLat) * EGM96_INV_STEP_DEG;
  const colFloat = (wrappedLng + 180) * EGM96_INV_STEP_DEG;

  const rFloor = Math.floor(rowFloat);
  const r0 = rFloor < 0 ? 0 : rFloor > EGM96_GRID_ROWS - 2 ? EGM96_GRID_ROWS - 2 : rFloor;
  const dr = rowFloat - r0;

  const cFloor = Math.floor(colFloat);
  const c0 = ((cFloor % EGM96_GRID_COLS) + EGM96_GRID_COLS) % EGM96_GRID_COLS;
  const c1 = c0 + 1 === EGM96_GRID_COLS ? 0 : c0 + 1;
  const dc = colFloat - cFloor;

  const row0Off = r0 * EGM96_GRID_COLS;
  const row1Off = row0Off + EGM96_GRID_COLS;
  const top = grid[row0Off + c0] * (1 - dc) + grid[row0Off + c1] * dc;
  const bottom = grid[row1Off + c0] * (1 - dc) + grid[row1Off + c1] * dc;
  return (top * (1 - dr) + bottom * dr) * EGM96_INV_QUANT_SCALE;
}

export interface AltitudeContext {
  lat: number;
  lng: number;
  /** Reference takeoff point elevation in EGM96 orthometric meters */
  takeoffEgm96AltM: number;
  /** Local terrain elevation in EGM96 orthometric meters (falls back to takeoffEgm96AltM) */
  groundEgm96AltM?: number;
}

export interface ResolvedAltitudes {
  relativeAltM: number;
  egm96AltM: number;
  wgs84AltM: number;
  aglAltM: number;
  geoidUndulationM: number;
}

/**
 * Zero-allocation scalar resolver returning EGM96 orthometric altitude in meters.
 */
export function resolveEgm96AltScalar(
  altitudeM: number,
  fromMode: HeightMode,
  takeoffEgm96AltM: number,
  groundEgm96AltM: number,
  geoidN: number,
): number {
  switch (fromMode) {
    case 'relativeToStartPoint':
      return takeoffEgm96AltM + altitudeM;
    case 'EGM96':
      return altitudeM;
    case 'WGS84':
      return altitudeM - geoidN;
    case 'aboveGroundLevel':
    case 'realTimeFollowSurface':
      return groundEgm96AltM + altitudeM;
  }
}

/**
 * Resolves an altitude value from any of the 5 OpenWayline/WPML height modes
 * into all vertical datums simultaneously.
 */
export function resolveAltitude(
  altitudeM: number,
  fromMode: HeightMode,
  ctx: AltitudeContext,
): ResolvedAltitudes {
  const N = getEgm96UndulationM(ctx.lat, ctx.lng);
  const groundEgm96 = ctx.groundEgm96AltM ?? ctx.takeoffEgm96AltM;
  const egm96AltM = resolveEgm96AltScalar(
    altitudeM,
    fromMode,
    ctx.takeoffEgm96AltM,
    groundEgm96,
    N,
  );

  return {
    egm96AltM,
    wgs84AltM: egm96AltM + N,
    relativeAltM: egm96AltM - ctx.takeoffEgm96AltM,
    aglAltM: egm96AltM - groundEgm96,
    geoidUndulationM: N,
  };
}

/**
 * Converts an altitude value between any two of the 5 vertical datum modes.
 */
export function convertAltitude(
  altitudeM: number,
  fromMode: HeightMode,
  toMode: HeightMode,
  ctx: AltitudeContext,
): number {
  if (fromMode === toMode) return altitudeM;
  const resolved = resolveAltitude(altitudeM, fromMode, ctx);
  switch (toMode) {
    case 'relativeToStartPoint':
      return resolved.relativeAltM;
    case 'EGM96':
      return resolved.egm96AltM;
    case 'WGS84':
      return resolved.wgs84AltM;
    case 'aboveGroundLevel':
    case 'realTimeFollowSurface':
      return resolved.aglAltM;
  }
}

/**
 * Minimum 3D spacing (meters) enforced by OpenWayline's DJI WPML 1.0.6 compiler
 * (above DJI's 0.5 m flight-controller floor with a 0.1 m safety margin).
 */
export const MIN_CONSECUTIVE_WP_SPACING_M = 0.6;

/**
 * Counts how many distinct executable `<Placemark>` waypoints remain after applying
 * DJI WPML 1.0.6 `< 0.6 m` 3D consecutive-waypoint deduplication (matching `buildWaylinesWpml`).
 * Real DJI Pilot 2 / FlightHub 2 / Dock flight controllers require at least 2 distinct
 * waypoints per executable `<Folder>`.
 */
export function countDistinctExecutableWaypoints(
  waypoints: readonly Pick<
    Waypoint,
    'lng' | 'lat' | 'alt' | 'ellipsoidAlt' | 'groundAlt'
  >[],
  heightMode: HeightMode = 'relativeToStartPoint',
  maxCount = Infinity,
): number {
  if (waypoints.length === 0 || maxCount <= 0) return 0;
  let hasDem = false;
  if (heightMode === 'aboveGroundLevel') {
    for (let i = 0; i < waypoints.length; i++) {
      if (waypoints[i].groundAlt !== undefined) {
        hasDem = true;
        break;
      }
    }
  }
  const useEllipsoid =
    heightMode === 'EGM96' ||
    heightMode === 'WGS84' ||
    (heightMode === 'aboveGroundLevel' && hasDem);

  const execH = (w: Pick<Waypoint, 'alt' | 'ellipsoidAlt'>): number => {
    const raw = useEllipsoid ? (w.ellipsoidAlt ?? w.alt) : w.alt;
    return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : 0;
  };

  let keptLast: Pick<Waypoint, 'lng' | 'lat' | 'alt' | 'ellipsoidAlt'> | null =
    null;
  let keptLastH = 0;
  let count = 0;

  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      continue;
    }
    const h = execH(wp);
    if (!keptLast) {
      keptLast = wp;
      keptLastH = h;
      count = 1;
      if (count >= maxCount) return count;
      continue;
    }
    const horiz = haversineDistanceM(keptLast, wp);
    const dz = h - keptLastH;
    if (Math.hypot(horiz, dz) >= MIN_CONSECUTIVE_WP_SPACING_M) {
      keptLast = wp;
      keptLastH = h;
      count += 1;
      if (count >= maxCount) return count;
    }
  }

  return count;
}
