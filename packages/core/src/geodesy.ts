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
  const latRad = degToRad(pt.lat);
  const lngRad = degToRad(pt.lng);
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLng = Math.sin(lngRad);
  const cosLng = Math.cos(lngRad);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return {
    x: (N + pt.alt) * cosLat * cosLng,
    y: (N + pt.alt) * cosLat * sinLng,
    z: (N * (1 - WGS84_E2) + pt.alt) * sinLat,
  };
}

export function ecefToWgs84(ecef: EcefPoint): GeoPoint3D {
  const { x, y, z } = ecef;
  const lng = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  if (p < 1e-10) {
    const lat = z >= 0 ? Math.PI / 2 : -Math.PI / 2;
    return { lng: 0, lat: radToDeg(lat), alt: Math.abs(z) - WGS84_B };
  }
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  let N = WGS84_A;
  for (let i = 0; i < 8; i++) {
    const sinLat = Math.sin(lat);
    N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const nextLat = Math.atan2(z + WGS84_E2 * N * sinLat, p);
    if (Math.abs(nextLat - lat) < 1e-13) {
      lat = nextLat;
      break;
    }
    lat = nextLat;
  }
  const cosLat = Math.cos(lat);
  const alt =
    Math.abs(cosLat) > 1e-10
      ? p / cosLat - N
      : Math.abs(z) / Math.abs(Math.sin(lat)) - N * (1 - WGS84_E2);
  return {
    lng: radToDeg(lng),
    lat: radToDeg(lat),
    alt,
  };
}

export function wgs84ToEnu(pt: GeoPoint3D, origin: GeoPoint3D): EnuPoint {
  const pEcef = wgs84ToEcef(pt);
  const oEcef = wgs84ToEcef(origin);
  const dx = pEcef.x - oEcef.x;
  const dy = pEcef.y - oEcef.y;
  const dz = pEcef.z - oEcef.z;

  const latRad = degToRad(origin.lat);
  const lngRad = degToRad(origin.lng);
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLng = Math.sin(lngRad);
  const cosLng = Math.cos(lngRad);

  return {
    east: -sinLng * dx + cosLng * dy,
    north: -sinLat * cosLng * dx - sinLat * sinLng * dy + cosLat * dz,
    up: cosLat * cosLng * dx + cosLat * sinLng * dy + sinLat * dz,
  };
}

export function enuToWgs84(enu: EnuPoint, origin: GeoPoint3D): GeoPoint3D {
  const oEcef = wgs84ToEcef(origin);
  const latRad = degToRad(origin.lat);
  const lngRad = degToRad(origin.lng);
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLng = Math.sin(lngRad);
  const cosLng = Math.cos(lngRad);

  const dx =
    -sinLng * enu.east -
    sinLat * cosLng * enu.north +
    cosLat * cosLng * enu.up;
  const dy =
    cosLng * enu.east -
    sinLat * sinLng * enu.north +
    cosLat * sinLng * enu.up;
  const dz = cosLat * enu.north + sinLat * enu.up;

  return ecefToWgs84({
    x: oEcef.x + dx,
    y: oEcef.y + dy,
    z: oEcef.z + dz,
  });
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
  const angularDist = distanceM / EARTH_MEAN_RADIUS_M;
  const brng = degToRad(bearingDegVal);
  const lat1 = degToRad(origin.lat);
  const lng1 = degToRad(origin.lng);

  const sinLat2 =
    Math.sin(lat1) * Math.cos(angularDist) +
    Math.cos(lat1) * Math.sin(angularDist) * Math.cos(brng);
  const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angularDist) * Math.cos(lat1),
      Math.cos(angularDist) - Math.sin(lat1) * Math.sin(lat2),
    );
  return {
    lng: ((radToDeg(lng2) + 540) % 360) - 180,
    lat: radToDeg(lat2),
  };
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

function unwrapPolygonLongitudes(polygon: GeoPoint2D[]): {
  points: GeoPoint2D[];
  centerLng: number;
} {
  if (polygon.length === 0) return { points: [], centerLng: 0 };
  const points: GeoPoint2D[] = new Array(polygon.length);
  let currLng = polygon[0].lng;
  let minLng = currLng;
  let maxLng = currLng;
  points[0] = { lng: currLng, lat: polygon[0].lat };
  for (let i = 1; i < polygon.length; i++) {
    currLng = currLng + wrapDeltaLngDeg(polygon[i].lng - polygon[i - 1].lng);
    if (currLng < minLng) minLng = currLng;
    if (currLng > maxLng) maxLng = currLng;
    points[i] = { lng: currLng, lat: polygon[i].lat };
  }
  return { points, centerLng: (minLng + maxLng) / 2 };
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

function pointInUnwrappedPolygon(
  pt: GeoPoint2D,
  unwrappedPoly: GeoPoint2D[],
): boolean {
  let inside = false;
  for (let i = 0, j = unwrappedPoly.length - 1; i < unwrappedPoly.length; j = i++) {
    const xi = unwrappedPoly[i].lng;
    const yi = unwrappedPoly[i].lat;
    const xj = unwrappedPoly[j].lng;
    const yj = unwrappedPoly[j].lat;
    const intersects =
      yi > pt.lat !== yj > pt.lat &&
      pt.lng < ((xj - xi) * (pt.lat - yi)) / (yj - yi + 1e-18) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function pointInPolygon(pt: GeoPoint2D, polygon: GeoPoint2D[]): boolean {
  if (polygon.length < 3) return false;
  const { points: poly, centerLng } = unwrapPolygonLongitudes(polygon);
  const alignedPt: GeoPoint2D = {
    lng: centerLng + wrapDeltaLngDeg(pt.lng - centerLng),
    lat: pt.lat,
  };
  return pointInUnwrappedPolygon(alignedPt, poly);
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

function segmentEdgeIntersectionParam(
  a: GeoPoint2D,
  b: GeoPoint2D,
  c: GeoPoint2D,
  d: GeoPoint2D,
): number[] {
  const rx = b.lng - a.lng;
  const ry = b.lat - a.lat;
  const sx = d.lng - c.lng;
  const sy = d.lat - c.lat;
  const denom = rx * sy - ry * sx;
  const qpx = c.lng - a.lng;
  const qpy = c.lat - a.lat;

  if (Math.abs(denom) > 1e-14) {
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
      return [Math.max(0, Math.min(1, t))];
    }
    return [];
  }

  // Collinear overlap check
  const cross = qpx * ry - qpy * rx;
  const r2 = rx * rx + ry * ry;
  if (Math.abs(cross) > 1e-12 || r2 < 1e-18) return [];
  const t0 = ((c.lng - a.lng) * rx + (c.lat - a.lat) * ry) / r2;
  const t1 = ((d.lng - a.lng) * rx + (d.lat - a.lat) * ry) / r2;
  const lo = Math.max(0, Math.min(t0, t1));
  const hi = Math.min(1, Math.max(t0, t1));
  if (lo <= hi + 1e-9) {
    return lo === hi ? [lo] : [lo, hi];
  }
  return [];
}

/**
 * Returns sorted parameter intervals [tStart, tEnd] within [0, 1] where
 * segment A -> B lies inside or touches the boundary of `polygon`.
 */
export function segmentPolygonIntersectionIntervals(
  a: GeoPoint2D,
  b: GeoPoint2D,
  polygon: GeoPoint2D[],
): Array<[number, number]> {
  if (polygon.length < 3) return [];
  const { points: poly, centerLng } = unwrapPolygonLongitudes(polygon);
  const [au, bu] = alignSegmentToRefLng(a, b, centerLng);

  const params: number[] = [0, 1];
  const boundaryHits: number[] = [];

  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    const hits = segmentEdgeIntersectionParam(au, bu, p1, p2);
    for (const h of hits) {
      params.push(h);
      boundaryHits.push(h);
    }
  }

  params.sort((x, y) => x - y);
  const uniq: number[] = [];
  for (const t of params) {
    if (uniq.length === 0 || t - uniq[uniq.length - 1] > 1e-9) {
      uniq.push(t);
    }
  }

  const intervals: Array<[number, number]> = [];
  const evalPt = (t: number): GeoPoint2D => ({
    lng: au.lng + (bu.lng - au.lng) * t,
    lat: au.lat + (bu.lat - au.lat) * t,
  });

  for (let i = 0; i < uniq.length - 1; i++) {
    const t0 = uniq[i];
    const t1 = uniq[i + 1];
    const mid = (t0 + t1) / 2;
    if (pointInUnwrappedPolygon(evalPt(mid), poly)) {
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

  // Include boundary grazes / vertex touches not already covered by an interior interval
  for (const h of boundaryHits) {
    const covered = intervals.some(([s, e]) => h >= s - 1e-7 && h <= e + 1e-7);
    if (!covered) {
      intervals.push([h, h]);
    }
  }

  // Handle zero-length segment (a == b) inside polygon
  if (intervals.length === 0 && pointInUnwrappedPolygon(au, poly)) {
    intervals.push([0, 1]);
  }

  intervals.sort((x, y) => x[0] - y[0]);
  return intervals;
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
  const clampedLat = Math.max(-90, Math.min(90, lat));
  const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;

  const rowFloat = (90 - clampedLat) / EGM96_GRID_STEP_DEG;
  const colFloat = (wrappedLng + 180) / EGM96_GRID_STEP_DEG;

  const r0 = Math.min(EGM96_GRID_ROWS - 2, Math.max(0, Math.floor(rowFloat)));
  const r1 = r0 + 1;
  const dr = rowFloat - r0;

  const c0 = ((Math.floor(colFloat) % EGM96_GRID_COLS) + EGM96_GRID_COLS) % EGM96_GRID_COLS;
  const c1 = (c0 + 1) % EGM96_GRID_COLS;
  const dc = colFloat - Math.floor(colFloat);

  const v00 = grid[r0 * EGM96_GRID_COLS + c0] / EGM96_QUANT_SCALE;
  const v01 = grid[r0 * EGM96_GRID_COLS + c1] / EGM96_QUANT_SCALE;
  const v10 = grid[r1 * EGM96_GRID_COLS + c0] / EGM96_QUANT_SCALE;
  const v11 = grid[r1 * EGM96_GRID_COLS + c1] / EGM96_QUANT_SCALE;

  const top = v00 * (1 - dc) + v01 * dc;
  const bottom = v10 * (1 - dc) + v11 * dc;
  return top * (1 - dr) + bottom * dr;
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

  let egm96AltM: number;
  switch (fromMode) {
    case 'relativeToStartPoint':
      egm96AltM = ctx.takeoffEgm96AltM + altitudeM;
      break;
    case 'EGM96':
      egm96AltM = altitudeM;
      break;
    case 'WGS84':
      egm96AltM = altitudeM - N;
      break;
    case 'aboveGroundLevel':
    case 'realTimeFollowSurface':
      egm96AltM = groundEgm96 + altitudeM;
      break;
  }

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
): number {
  if (waypoints.length === 0) return 0;
  const hasDem = waypoints.some((w) => w.groundAlt !== undefined);
  const useEllipsoid =
    heightMode === 'EGM96' ||
    heightMode === 'WGS84' ||
    (heightMode === 'aboveGroundLevel' && hasDem);

  const execH = (w: Pick<Waypoint, 'alt' | 'ellipsoidAlt'>): number => {
    const raw = useEllipsoid ? (w.ellipsoidAlt ?? w.alt) : w.alt;
    return Number.isFinite(raw) ? Number(raw.toFixed(2)) : 0;
  };

  let keptLast: Pick<Waypoint, 'lng' | 'lat' | 'alt' | 'ellipsoidAlt'> | null =
    null;
  let count = 0;

  for (const wp of waypoints) {
    if (!isValidWgs84Coord(wp.lng, wp.lat) || !Number.isFinite(wp.alt)) {
      continue;
    }
    if (!keptLast) {
      keptLast = wp;
      count = 1;
      continue;
    }
    const horiz = haversineDistanceM(keptLast, wp);
    const dz = execH(wp) - execH(keptLast);
    if (Math.hypot(horiz, dz) >= MIN_CONSECUTIVE_WP_SPACING_M) {
      keptLast = wp;
      count += 1;
    }
  }

  return count;
}
