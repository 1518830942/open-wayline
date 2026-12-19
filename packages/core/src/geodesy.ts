import {
  EGM96_GRID_COLS,
  EGM96_GRID_ROWS,
  EGM96_GRID_STEP_DEG,
  EGM96_QUANT_SCALE,
  getEgm96GridQuantized,
} from './egm96-data.js';
import type { EnuPoint, GeoPoint2D, GeoPoint3D, HeightMode, Waypoint } from './types.js';

export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;
export const WGS84_B = WGS84_A * (1 - WGS84_F);
export const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;
export const EARTH_MEAN_RADIUS_M = 6371008.8;
export const MIN_CONSECUTIVE_WP_SPACING_M = 0.6;

const WGS84_ONE_MINUS_F = 1 - WGS84_F;
const WGS84_ONE_MINUS_E2 = 1 - WGS84_E2;
const WGS84_E2_A = WGS84_E2 * WGS84_A;
const WGS84_EP2_B = (WGS84_A * WGS84_A - WGS84_B * WGS84_B) / WGS84_B;
const EGM96_INV_STEP_DEG = 1 / EGM96_GRID_STEP_DEG;
const EGM96_INV_QUANT_SCALE = 1 / EGM96_QUANT_SCALE;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export const isValidWgs84Coord = (lng: number, lat: number): boolean =>
  Number.isFinite(lng) && Number.isFinite(lat) && lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;
export const degToRad = (deg: number): number => deg * DEG_TO_RAD;
export const radToDeg = (rad: number): number => rad * RAD_TO_DEG;
export const normalizeHeadingDeg = (deg: number): number => {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
};
export const normalizeSignedAngleDeg = (deg: number): number => {
  const a = ((((deg + 180) % 360) + 360) % 360) - 180;
  return a === -180 && deg > 0 ? 180 : a;
};
export const wrapDeltaLngDeg = (delta: number): number =>
  Number.isFinite(delta) ? normalizeSignedAngleDeg(delta) : 0;
export const wrapLng180 = wrapDeltaLngDeg;

export interface EcefPoint { x: number; y: number; z: number }
export interface Point2D { east: number; north: number }

export function wgs84ToEcef(pt: GeoPoint3D): EcefPoint {
  const sinLat = Math.sin(pt.lat * DEG_TO_RAD), cosLat = Math.cos(pt.lat * DEG_TO_RAD);
  const sinLng = Math.sin(pt.lng * DEG_TO_RAD), cosLng = Math.cos(pt.lng * DEG_TO_RAD);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const rHoriz = (N + pt.alt) * cosLat;
  return { x: rHoriz * cosLng, y: rHoriz * sinLng, z: (N * WGS84_ONE_MINUS_E2 + pt.alt) * sinLat };
}

/** Two-pass algebraic Bowring (1985) reduced-latitude inversion (Float64 precision, zero-alloc). */
function bowringLatRad(p: number, z: number): number {
  let u = z * WGS84_A, v = p * WGS84_B, num = 0, den = 0;
  for (let pass = 0; pass < 2; pass++) {
    const inv = 1 / Math.sqrt(u * u + v * v), s = u * inv, c = v * inv;
    num = z + WGS84_EP2_B * s * s * s;
    den = p - WGS84_E2_A * c * c * c;
    u = num * WGS84_ONE_MINUS_F;
    v = den;
  }
  return Math.atan2(num, den);
}

export function ecefToWgs84(ecef: EcefPoint): GeoPoint3D {
  const { x, y, z } = ecef;
  const p = Math.sqrt(x * x + y * y);
  if (p < 1e-10) return { lng: 0, lat: z >= 0 ? 90 : -90, alt: Math.abs(z) - WGS84_B };
  const latRad = bowringLatRad(p, z);
  const sinLat = Math.sin(latRad), cosLat = Math.cos(latRad);
  const alt = p * cosLat + z * sinLat - WGS84_A * Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return { lng: Math.atan2(y, x) * RAD_TO_DEG, lat: latRad * RAD_TO_DEG, alt };
}

export interface EnuFrame {
  readonly originLng: number; readonly originLat: number; readonly originAlt: number;
  readonly ox: number; readonly oy: number; readonly oz: number;
  readonly sinLat: number; readonly cosLat: number; readonly sinLng: number; readonly cosLng: number;
  toEnu(pt: GeoPoint3D): EnuPoint;
  toEnuXY(lng: number, lat: number, alt?: number): Point2D;
  toWgs84(enu: EnuPoint): GeoPoint3D;
  toWgs84XY(east: number, north: number): GeoPoint2D;
  toWgs84XYInto(east: number, north: number, out: GeoPoint2D): GeoPoint2D;
}

let lastEnuFrame: EnuFrame | null = null;

export function createEnuFrame(origin: GeoPoint3D): EnuFrame {
  if (
    lastEnuFrame !== null &&
    lastEnuFrame.originLng === origin.lng &&
    lastEnuFrame.originLat === origin.lat &&
    lastEnuFrame.originAlt === origin.alt
  ) {
    return lastEnuFrame;
  }
  const { lng: originLng, lat: originLat, alt: originAlt } = origin;
  const sinLat = Math.sin(originLat * DEG_TO_RAD), cosLat = Math.cos(originLat * DEG_TO_RAD);
  const sinLng = Math.sin(originLng * DEG_TO_RAD), cosLng = Math.cos(originLng * DEG_TO_RAD);
  const sLcL = sinLat * cosLng, sLsL = sinLat * sinLng, cLcL = cosLat * cosLng, cLsL = cosLat * sinLng;
  const { x: ox, y: oy, z: oz } = wgs84ToEcef(origin);

  const toEnu = (pt: GeoPoint3D): EnuPoint => {
    const sLat = Math.sin(pt.lat * DEG_TO_RAD), cLat = Math.cos(pt.lat * DEG_TO_RAD);
    const sLng = Math.sin(pt.lng * DEG_TO_RAD), cLng = Math.cos(pt.lng * DEG_TO_RAD);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sLat * sLat);
    const rH = (N + pt.alt) * cLat;
    const dx = rH * cLng - ox, dy = rH * sLng - oy, dz = (N * WGS84_ONE_MINUS_E2 + pt.alt) * sLat - oz;
    return {
      east: -sinLng * dx + cosLng * dy,
      north: -sLcL * dx - sLsL * dy + cosLat * dz,
      up: cLcL * dx + cLsL * dy + sinLat * dz,
    };
  };

  const toWgs84XYInto = (east: number, north: number, out: GeoPoint2D): GeoPoint2D => {
    const x = ox - sinLng * east - sLcL * north;
    const y = oy + cosLng * east - sLsL * north;
    const z = oz + cosLat * north;
    const p = Math.sqrt(x * x + y * y);
    if (p < 1e-10) {
      out.lng = 0;
      out.lat = z >= 0 ? 90 : -90;
      return out;
    }
    out.lng = Math.atan2(y, x) * RAD_TO_DEG;
    out.lat = bowringLatRad(p, z) * RAD_TO_DEG;
    return out;
  };

  return (lastEnuFrame = {
    originLng, originLat, originAlt, ox, oy, oz, sinLat, cosLat, sinLng, cosLng,
    toEnu,
    toEnuXY(lng, lat, alt = 0) {
      const { east, north } = toEnu({ lng, lat, alt });
      return { east, north };
    },
    toWgs84({ east: e, north: n, up: u }) {
      return ecefToWgs84({
        x: ox - sinLng * e - sLcL * n + cLcL * u,
        y: oy + cosLng * e - sLsL * n + cLsL * u,
        z: oz + cosLat * n + sinLat * u,
      });
    },
    toWgs84XY(east, north) {
      return toWgs84XYInto(east, north, { lng: 0, lat: 0 });
    },
    toWgs84XYInto,
  });
}

export const wgs84ToEnu = (pt: GeoPoint3D, origin: GeoPoint3D): EnuPoint => createEnuFrame(origin).toEnu(pt);
export const enuToWgs84 = (enu: EnuPoint, origin: GeoPoint3D): GeoPoint3D => createEnuFrame(origin).toWgs84(enu);

export function haversineDistanceM(a: GeoPoint2D, b: GeoPoint2D): number {
  const sLat = Math.sin((b.lat - a.lat) * DEG_TO_RAD * 0.5);
  const sLng = Math.sin((b.lng - a.lng) * DEG_TO_RAD * 0.5);
  const h = sLat * sLat + Math.cos(a.lat * DEG_TO_RAD) * Math.cos(b.lat * DEG_TO_RAD) * sLng * sLng;
  return 2 * EARTH_MEAN_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function vincentyDistanceM(a: GeoPoint2D, b: GeoPoint2D): number {
  if (Math.abs(a.lat - b.lat) < 1e-12 && Math.abs(a.lng - b.lng) < 1e-12) return 0;
  const L = (b.lng - a.lng) * DEG_TO_RAD;
  const U1 = Math.atan(WGS84_ONE_MINUS_F * Math.tan(a.lat * DEG_TO_RAD));
  const U2 = Math.atan(WGS84_ONE_MINUS_F * Math.tan(b.lat * DEG_TO_RAD));
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1), sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);

  let lambda = L, sinS = 0, cosS = 0, sigma = 0, cos2A = 0, cos2Sm = 0, converged = false;
  for (let i = 0; i < 60; i++) {
    const sinL = Math.sin(lambda), cosL = Math.cos(lambda);
    sinS = Math.hypot(cosU2 * sinL, cosU1 * sinU2 - sinU1 * cosU2 * cosL);
    if (sinS === 0) return 0;
    cosS = sinU1 * sinU2 + cosU1 * cosU2 * cosL;
    sigma = Math.atan2(sinS, cosS);
    const sinA = (cosU1 * cosU2 * sinL) / sinS;
    cos2A = 1 - sinA * sinA;
    cos2Sm = cos2A !== 0 ? cosS - (2 * sinU1 * sinU2) / cos2A : 0;
    const C = (WGS84_F / 16) * cos2A * (4 + WGS84_F * (4 - 3 * cos2A));
    const next = L + (1 - C) * WGS84_F * sinA * (sigma + C * sinS * (cos2Sm + C * cosS * (-1 + 2 * cos2Sm * cos2Sm)));
    if (Math.abs(next - lambda) < 1e-12) { lambda = next; converged = true; break; }
    lambda = next;
  }
  if (!converged) return haversineDistanceM(a, b);
  const uSq = (cos2A * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B);
  const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const dSigma = B * sinS * (cos2Sm + (B / 4) * (cosS * (-1 + 2 * cos2Sm * cos2Sm) - (B / 6) * cos2Sm * (-3 + 4 * sinS * sinS) * (-3 + 4 * cos2Sm * cos2Sm)));
  return WGS84_B * A * (sigma - dSigma);
}

export function bearingDeg(a: GeoPoint2D, b: GeoPoint2D): number {
  const lat1 = a.lat * DEG_TO_RAD, lat2 = b.lat * DEG_TO_RAD, dLng = (b.lng - a.lng) * DEG_TO_RAD;
  return normalizeHeadingDeg(
    Math.atan2(Math.sin(dLng) * Math.cos(lat2), Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng)) * RAD_TO_DEG,
  );
}

export const destinationPoint = (origin: GeoPoint2D, distanceM: number, bearingDegVal: number): GeoPoint2D =>
  destinationPointInto(origin.lng, origin.lat, distanceM, bearingDegVal, { lng: 0, lat: 0 });

export function destinationPointInto(
  startLng: number, startLat: number, distanceM: number, bearingDegVal: number, out: GeoPoint2D,
): GeoPoint2D {
  const ad = distanceM / EARTH_MEAN_RADIUS_M, brng = bearingDegVal * DEG_TO_RAD, lat1 = startLat * DEG_TO_RAD;
  const sinL1 = Math.sin(lat1), cosL1 = Math.cos(lat1), sinAd = Math.sin(ad), cosAd = Math.cos(ad);
  const sinL2 = sinL1 * cosAd + cosL1 * sinAd * Math.cos(brng);
  const lat2 = Math.asin(sinL2 < -1 ? -1 : sinL2 > 1 ? 1 : sinL2);
  const lng2 = startLng * DEG_TO_RAD + Math.atan2(Math.sin(brng) * sinAd * cosL1, cosAd - sinL1 * Math.sin(lat2));
  out.lng = ((lng2 * RAD_TO_DEG + 540) % 360) - 180;
  out.lat = lat2 * RAD_TO_DEG;
  return out;
}

export function polygonSignedAreaEnu(ring: Point2D[]): number {
  if (ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    sum += a.east * b.north - b.east * a.north;
  }
  return sum * 0.5;
}

export function polygonCentroid(polygon: GeoPoint2D[]): GeoPoint2D {
  if (polygon.length === 0) return { lng: 0, lat: 0 };
  if (polygon.length === 1) return { lng: polygon[0].lng, lat: polygon[0].lat };
  if (polygon.length === 2) {
    return {
      lng: wrapLng180(polygon[0].lng + wrapDeltaLngDeg(polygon[1].lng - polygon[0].lng) * 0.5),
      lat: (polygon[0].lat + polygon[1].lat) * 0.5,
    };
  }
  const frame = createEnuFrame({ lng: polygon[0].lng, lat: polygon[0].lat, alt: 0 });
  const enu = polygon.map((p) => frame.toEnuXY(p.lng, p.lat));
  let area2 = 0, cx = 0, cy = 0, sumE = 0, sumN = 0;
  for (let i = 0; i < enu.length; i++) {
    const a = enu[i], b = enu[(i + 1) % enu.length];
    const cross = a.east * b.north - b.east * a.north;
    area2 += cross; cx += (a.east + b.east) * cross; cy += (a.north + b.north) * cross;
    sumE += a.east; sumN += a.north;
  }
  return Math.abs(area2) < 1e-9
    ? frame.toWgs84XY(sumE / enu.length, sumN / enu.length)
    : frame.toWgs84XY(cx / (3 * area2), cy / (3 * area2));
}

function projectPolygonEnu(polygon: GeoPoint2D[]): { frame: EnuFrame; enu: Point2D[] } {
  const center = polygonCentroid(polygon);
  const frame = createEnuFrame({ lng: center.lng, lat: center.lat, alt: 0 });
  return { frame, enu: polygon.map((p) => frame.toEnuXY(p.lng, p.lat)) };
}

export const polygonAreaSqm = (polygon: GeoPoint2D[]): number =>
  polygon.length < 3 ? 0 : Math.abs(polygonSignedAreaEnu(projectPolygonEnu(polygon).enu));
export const isClockwise = (polygon: GeoPoint2D[]): boolean =>
  polygon.length >= 3 && polygonSignedAreaEnu(projectPolygonEnu(polygon).enu) < 0;
export const ensureCounterClockwise = (polygon: GeoPoint2D[]): GeoPoint2D[] =>
  isClockwise(polygon) ? [...polygon].reverse() : [...polygon];

export interface PreparedPolygon2D {
  readonly count: number; readonly lngs: Float64Array; readonly lats: Float64Array;
  readonly minLng: number; readonly maxLng: number; readonly minLat: number; readonly maxLat: number;
  readonly centerLng: number;
}

export function preparePolygon2D(polygon: readonly GeoPoint2D[]): PreparedPolygon2D {
  const n = polygon.length;
  if (n === 0) {
    return { count: 0, lngs: new Float64Array(0), lats: new Float64Array(0), minLng: 0, maxLng: 0, minLat: 0, maxLat: 0, centerLng: 0 };
  }
  const lngs = new Float64Array(n), lats = new Float64Array(n);
  let currLng = polygon[0].lng, minLng = currLng, maxLng = currLng;
  let minLat = polygon[0].lat, maxLat = polygon[0].lat;
  lngs[0] = currLng; lats[0] = minLat;
  for (let i = 1; i < n; i++) {
    currLng += wrapDeltaLngDeg(polygon[i].lng - polygon[i - 1].lng);
    const lat = polygon[i].lat;
    lngs[i] = currLng; lats[i] = lat;
    if (currLng < minLng) minLng = currLng;
    if (currLng > maxLng) maxLng = currLng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { count: n, lngs, lats, minLng, maxLng, minLat, maxLat, centerLng: (minLng + maxLng) * 0.5 };
}

export function pointInPreparedPolygonAligned(alignedLng: number, lat: number, prep: PreparedPolygon2D): boolean {
  const n = prep.count;
  if (
    n < 3 ||
    lat < prep.minLat - 1e-12 || lat > prep.maxLat + 1e-12 ||
    alignedLng < prep.minLng - 1e-12 || alignedLng > prep.maxLng + 1e-12
  ) return false;
  const { lngs, lats } = prep;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const yi = lats[i], yj = lats[j];
    if (yi > lat !== yj > lat && alignedLng < ((lngs[j] - lngs[i]) * (lat - yi)) / (yj - yi + 1e-18) + lngs[i]) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInPreparedPolygon(lng: number, lat: number, prep: PreparedPolygon2D): boolean {
  if (prep.count < 3 || lat < prep.minLat - 1e-12 || lat > prep.maxLat + 1e-12) return false;
  return pointInPreparedPolygonAligned(prep.centerLng + wrapDeltaLngDeg(lng - prep.centerLng), lat, prep);
}

export function preparedPolygonSegmentIntervalsAligned(
  ax: number, ay: number, bx: number, by: number, prep: PreparedPolygon2D,
): Array<[number, number]> {
  const n = prep.count;
  if (
    n < 3 ||
    Math.max(ax, bx) < prep.minLng - 1e-9 || Math.min(ax, bx) > prep.maxLng + 1e-9 ||
    Math.max(ay, by) < prep.minLat - 1e-9 || Math.min(ay, by) > prep.maxLat + 1e-9
  ) return [];

  const rx = bx - ax, ry = by - ay, r2 = rx * rx + ry * ry;
  const params: number[] = [0, 1], hits: number[] = [];
  const { lngs, lats } = prep;

  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
    const cx = lngs[i], cy = lats[i], sx = lngs[j] - cx, sy = lats[j] - cy;
    const denom = rx * sy - ry * sx, qpx = cx - ax, qpy = cy - ay;
    if (Math.abs(denom) > 1e-14) {
      const t = (qpx * sy - qpy * sx) / denom, u = (qpx * ry - qpy * rx) / denom;
      if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
        const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
        params.push(clamped); hits.push(clamped);
      }
    } else if (Math.abs(qpx * ry - qpy * rx) <= 1e-12 && r2 >= 1e-18) {
      const t0 = (qpx * rx + qpy * ry) / r2, t1 = ((lngs[j] - ax) * rx + (lats[j] - ay) * ry) / r2;
      const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(1, Math.max(t0, t1));
      if (lo <= hi + 1e-9) {
        params.push(lo); hits.push(lo);
        if (hi > lo) { params.push(hi); hits.push(hi); }
      }
    }
  }

  params.sort((x, y) => x - y);
  const uniq: number[] = [];
  for (const t of params) if (uniq.length === 0 || t - uniq[uniq.length - 1] > 1e-9) uniq.push(t);

  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < uniq.length - 1; i++) {
    const t0 = uniq[i], t1 = uniq[i + 1], mid = (t0 + t1) * 0.5;
    if (pointInPreparedPolygonAligned(ax + rx * mid, ay + ry * mid, prep)) {
      if (intervals.length > 0 && Math.abs(intervals[intervals.length - 1][1] - t0) < 1e-7) {
        intervals[intervals.length - 1][1] = t1;
      } else {
        intervals.push([t0, t1]);
      }
    }
  }
  for (const h of hits) {
    if (!intervals.some(([t0, t1]) => h >= t0 - 1e-7 && h <= t1 + 1e-7)) intervals.push([h, h]);
  }
  if (intervals.length === 0 && pointInPreparedPolygonAligned(ax, ay, prep)) intervals.push([0, 1]);
  if (intervals.length > 1) intervals.sort((x, y) => x[0] - y[0]);
  return intervals;
}

export function preparedPolygonSegmentIntervals(
  a: GeoPoint2D, b: GeoPoint2D, prep: PreparedPolygon2D,
): Array<[number, number]> {
  if (prep.count < 3 || Math.max(a.lat, b.lat) < prep.minLat - 1e-9 || Math.min(a.lat, b.lat) > prep.maxLat + 1e-9) return [];
  const half = wrapDeltaLngDeg(b.lng - a.lng) * 0.5;
  const mid = prep.centerLng + wrapDeltaLngDeg(a.lng + half - prep.centerLng);
  return preparedPolygonSegmentIntervalsAligned(mid - half, a.lat, mid + half, b.lat, prep);
}

export const pointInPolygon = (pt: GeoPoint2D, polygon: GeoPoint2D[]): boolean =>
  polygon.length >= 3 && pointInPreparedPolygon(pt.lng, pt.lat, preparePolygon2D(polygon));

const orient2d = (a: GeoPoint2D, b: GeoPoint2D, c: GeoPoint2D): number =>
  (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng);
const onSegment = (a: GeoPoint2D, b: GeoPoint2D, p: GeoPoint2D): boolean =>
  p.lng <= Math.max(a.lng, b.lng) + 1e-12 && p.lng + 1e-12 >= Math.min(a.lng, b.lng) &&
  p.lat <= Math.max(a.lat, b.lat) + 1e-12 && p.lat + 1e-12 >= Math.min(a.lat, b.lat);

export function segmentsIntersect(a1: GeoPoint2D, a2: GeoPoint2D, b1: GeoPoint2D, b2: GeoPoint2D): boolean {
  const dA = wrapDeltaLngDeg(a2.lng - a1.lng), dB = wrapDeltaLngDeg(b2.lng - b1.lng);
  const a1u: GeoPoint2D = { lng: a1.lng, lat: a1.lat }, a2u: GeoPoint2D = { lng: a1.lng + dA, lat: a2.lat };
  const bMid = a1.lng + dA * 0.5 + wrapDeltaLngDeg(b1.lng + dB * 0.5 - (a1.lng + dA * 0.5));
  const b1u: GeoPoint2D = { lng: bMid - dB * 0.5, lat: b1.lat }, b2u: GeoPoint2D = { lng: bMid + dB * 0.5, lat: b2.lat };
  const o1 = orient2d(a1u, a2u, b1u), o2 = orient2d(a1u, a2u, b2u);
  const o3 = orient2d(b1u, b2u, a1u), o4 = orient2d(b1u, b2u, a2u);
  return (
    (o1 * o2 < 0 && o3 * o4 < 0) ||
    (Math.abs(o1) < 1e-14 && onSegment(a1u, a2u, b1u)) ||
    (Math.abs(o2) < 1e-14 && onSegment(a1u, a2u, b2u)) ||
    (Math.abs(o3) < 1e-14 && onSegment(b1u, b2u, a1u)) ||
    (Math.abs(o4) < 1e-14 && onSegment(b1u, b2u, a2u))
  );
}

export const segmentPolygonIntersectionIntervals = (
  a: GeoPoint2D, b: GeoPoint2D, polygon: GeoPoint2D[],
): Array<[number, number]> => (polygon.length < 3 ? [] : preparedPolygonSegmentIntervals(a, b, preparePolygon2D(polygon)));

export const segmentIntersectsPolygon = (a: GeoPoint2D, b: GeoPoint2D, polygon: GeoPoint2D[]): boolean =>
  segmentPolygonIntersectionIntervals(a, b, polygon).length > 0;

function dedupEnuPoints(pts: Point2D[], closed: boolean): Point2D[] {
  const out: Point2D[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.east) || !Number.isFinite(p.north)) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p.east - prev.east, p.north - prev.north) >= 1e-6) {
      out.push({ east: p.east, north: p.north });
    }
  }
  while (closed && out.length > 1 && Math.hypot(out[out.length - 1].east - out[0].east, out[out.length - 1].north - out[0].north) < 1e-6) {
    out.pop();
  }
  return out;
}

function edgeNormalsEnu(pts: Point2D[], closed: boolean): Point2D[] {
  const count = closed ? pts.length : pts.length - 1;
  const normals: Point2D[] = [];
  for (let i = 0; i < count; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const dx = b.east - a.east, dy = b.north - a.north, len = Math.hypot(dx, dy);
    normals.push({ east: dy / len, north: -dx / len });
  }
  return normals;
}

function miterOffsetPoint(pt: Point2D, nPrev: Point2D, nCurr: Point2D, offsetM: number, miterLimit: number): Point2D {
  const bx = nPrev.east + nCurr.east, by = nPrev.north + nCurr.north, bLen = Math.hypot(bx, by);
  if (bLen < 1e-6) return { east: pt.east + nCurr.east * offsetM, north: pt.north + nCurr.north * offsetM };
  const ux = bx / bLen, uy = by / bLen;
  const cosHalf = ux * nCurr.east + uy * nCurr.north;
  const scale = cosHalf > 1 / miterLimit ? Math.min(miterLimit, 1 / cosHalf) : miterLimit;
  return { east: pt.east + ux * offsetM * scale, north: pt.north + uy * offsetM * scale };
}

export function offsetPolylineEnu(pts: Point2D[], offsetM: number): Point2D[] {
  if (pts.length < 2 || !Number.isFinite(offsetM) || Math.abs(offsetM) < 1e-6) return pts.map((p) => ({ ...p }));
  const deduped = dedupEnuPoints(pts, false);
  if (deduped.length < 2) return pts.map((p) => ({ ...p }));
  const normals = edgeNormalsEnu(deduped, false);
  return deduped.map((pt, i) =>
    i === 0 || i === deduped.length - 1
      ? { east: pt.east + normals[i === 0 ? 0 : normals.length - 1].east * offsetM, north: pt.north + normals[i === 0 ? 0 : normals.length - 1].north * offsetM }
      : miterOffsetPoint(pt, normals[i - 1], normals[i], offsetM, 2.5),
  );
}

export function bufferPolygonEnu(polygon: Point2D[], offsetM: number): Point2D[] {
  if (polygon.length < 3 || !Number.isFinite(offsetM) || Math.abs(offsetM) < 1e-6) return polygon.map((p) => ({ ...p }));
  const deduped = dedupEnuPoints(polygon, true);
  if (deduped.length < 3) return polygon.map((p) => ({ ...p }));
  const signedArea = polygonSignedAreaEnu(deduped);
  if (Math.abs(signedArea) < 1e-9) return deduped.map((p) => ({ ...p }));

  const ccw = signedArea >= 0 ? deduped : [...deduped].reverse();
  const n = ccw.length;
  const normals = edgeNormalsEnu(ccw, true);
  const out = ccw.map((pt, i) => miterOffsetPoint(pt, normals[(i - 1 + n) % n], normals[i], offsetM, 3.0));

  if (offsetM < 0) {
    const outArea = polygonSignedAreaEnu(out);
    let oMinE = Infinity, oMaxE = -Infinity, oMinN = Infinity, oMaxN = -Infinity;
    let nMinE = Infinity, nMaxE = -Infinity, nMinN = Infinity, nMaxN = -Infinity;
    let edgeDotSum = 0;
    for (let i = 0; i < n; i++) {
      const p = ccw[i], q = out[i], next = (i + 1) % n;
      oMinE = Math.min(oMinE, p.east); oMaxE = Math.max(oMaxE, p.east);
      oMinN = Math.min(oMinN, p.north); oMaxN = Math.max(oMaxN, p.north);
      nMinE = Math.min(nMinE, q.east); nMaxE = Math.max(nMaxE, q.east);
      nMinN = Math.min(nMinN, q.north); nMaxN = Math.max(nMaxN, q.north);
      edgeDotSum += (ccw[next].east - p.east) * (out[next].east - q.east) + (ccw[next].north - p.north) * (out[next].north - q.north);
    }
    const escaped = nMinE < oMinE - 1e-6 || nMaxE > oMaxE + 1e-6 || nMinN < oMinN - 1e-6 || nMaxN > oMaxN + 1e-6;
    if (outArea <= 1e-6 || outArea >= Math.abs(signedArea) || escaped || edgeDotSum <= 0) {
      return deduped.map((p) => ({ ...p }));
    }
  }
  return signedArea >= 0 ? out : out.reverse();
}

export function bufferPolygonGeo(polygon: GeoPoint2D[], offsetM: number): GeoPoint2D[] {
  if (polygon.length < 3 || Math.abs(offsetM) < 1e-6) return polygon.map((p) => ({ ...p }));
  const { frame, enu } = projectPolygonEnu(polygon);
  return bufferPolygonEnu(enu, offsetM).map((p) => frame.toWgs84XY(p.east, p.north));
}

export function getEgm96UndulationM(lat: number, lng: number): number {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return 0;
  const grid = getEgm96GridQuantized();
  const rowFloat = (90 - (lat < -90 ? -90 : lat > 90 ? 90 : lat)) * EGM96_INV_STEP_DEG;
  const colFloat = (((((lng + 180) % 360) + 360) % 360)) * EGM96_INV_STEP_DEG;
  const rFloor = Math.floor(rowFloat);
  const r0 = rFloor < 0 ? 0 : rFloor > EGM96_GRID_ROWS - 2 ? EGM96_GRID_ROWS - 2 : rFloor;
  const dr = rowFloat - r0;
  const cFloor = Math.floor(colFloat);
  const c0 = ((cFloor % EGM96_GRID_COLS) + EGM96_GRID_COLS) % EGM96_GRID_COLS;
  const c1 = c0 + 1 === EGM96_GRID_COLS ? 0 : c0 + 1;
  const dc = colFloat - cFloor;
  const row0 = r0 * EGM96_GRID_COLS, row1 = row0 + EGM96_GRID_COLS;
  const top = grid[row0 + c0] * (1 - dc) + grid[row0 + c1] * dc;
  const bot = grid[row1 + c0] * (1 - dc) + grid[row1 + c1] * dc;
  return (top * (1 - dr) + bot * dr) * EGM96_INV_QUANT_SCALE;
}

export interface AltitudeContext { lat: number; lng: number; takeoffEgm96AltM: number; groundEgm96AltM?: number }
export interface ResolvedAltitudes { relativeAltM: number; egm96AltM: number; wgs84AltM: number; aglAltM: number; geoidUndulationM: number }

export function resolveEgm96AltScalar(
  altitudeM: number, fromMode: HeightMode, takeoffEgm96AltM: number, groundEgm96AltM: number, geoidN: number,
): number {
  if (fromMode === 'relativeToStartPoint') return takeoffEgm96AltM + altitudeM;
  if (fromMode === 'EGM96') return altitudeM;
  if (fromMode === 'WGS84') return altitudeM - geoidN;
  return groundEgm96AltM + altitudeM;
}

export function resolveAltitude(altitudeM: number, fromMode: HeightMode, ctx: AltitudeContext): ResolvedAltitudes {
  const N = getEgm96UndulationM(ctx.lat, ctx.lng);
  const groundEgm96 = ctx.groundEgm96AltM ?? ctx.takeoffEgm96AltM;
  const egm96AltM = resolveEgm96AltScalar(altitudeM, fromMode, ctx.takeoffEgm96AltM, groundEgm96, N);
  return { egm96AltM, wgs84AltM: egm96AltM + N, relativeAltM: egm96AltM - ctx.takeoffEgm96AltM, aglAltM: egm96AltM - groundEgm96, geoidUndulationM: N };
}

export function convertAltitude(altitudeM: number, fromMode: HeightMode, toMode: HeightMode, ctx: AltitudeContext): number {
  if (fromMode === toMode) return altitudeM;
  const r = resolveAltitude(altitudeM, fromMode, ctx);
  return toMode === 'relativeToStartPoint' ? r.relativeAltM
    : toMode === 'EGM96' ? r.egm96AltM
    : toMode === 'WGS84' ? r.wgs84AltM
    : r.aglAltM;
}

export function countDistinctExecutableWaypoints(
  waypoints: readonly Pick<Waypoint, 'lng' | 'lat' | 'alt' | 'ellipsoidAlt' | 'groundAlt'>[],
  heightMode: HeightMode = 'relativeToStartPoint',
  maxCount = Infinity,
): number {
  if (waypoints.length === 0 || maxCount <= 0) return 0;
  const useEllipsoid =
    heightMode === 'EGM96' || heightMode === 'WGS84' ||
    (heightMode === 'aboveGroundLevel' && waypoints.some((w) => w.groundAlt !== undefined));
  let keptLast: Pick<Waypoint, 'lng' | 'lat'> | null = null, keptLastH = 0, count = 0;
  for (let i = 0; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) continue;
    const raw = useEllipsoid ? (wp.ellipsoidAlt ?? wp.alt) : wp.alt;
    const h = Number.isFinite(raw) ? Math.round(raw * 100) / 100 : 0;
    if (!keptLast || Math.hypot(haversineDistanceM(keptLast, wp), h - keptLastH) >= MIN_CONSECUTIVE_WP_SPACING_M) {
      keptLast = wp; keptLastH = h;
      if (++count >= maxCount) return count;
    }
  }
  return count;
}
