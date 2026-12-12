import { isValidWgs84Coord } from '../geodesy.js';
import type { GeoPoint2D } from '../types.js';

/** Hard cap on planned waypoints per mission to prevent OOM / browser freeze on extreme inputs */
export const MAX_PLANNED_WAYPOINTS = 10_000;

/** Minimum allowed corridor cutting distance when segmentation is enabled (> 0) */
export const MIN_CUTTING_DISTANCE_M = 20;

export function sanitizePositiveSpeed(
  rawSpeed: number | undefined,
  fallbackMs: number,
  maxCapMs: number,
  warnings: string[],
  label = 'flight speed',
): number {
  if (rawSpeed === undefined) {
    return Math.max(0.5, Math.min(maxCapMs, fallbackMs));
  }
  if (!Number.isFinite(rawSpeed) || rawSpeed <= 0) {
    warnings.push(
      `Invalid ${label} (${String(rawSpeed)} m/s); clamped to minimum 0.5 m/s.`,
    );
    return 0.5;
  }
  return Math.max(0.5, Math.min(maxCapMs, rawSpeed));
}

export function filterValidGeoPoints(
  points: GeoPoint2D[] | undefined,
  label: string,
  warnings: string[],
): GeoPoint2D[] {
  if (!points) return [];
  const valid: GeoPoint2D[] = [];
  let dropped = 0;
  for (const p of points) {
    if (p && isValidWgs84Coord(p.lng, p.lat)) {
      valid.push(p);
    } else {
      dropped++;
    }
  }
  if (dropped > 0) {
    warnings.push(`Ignored ${dropped} invalid/out-of-range coordinate(s) in ${label}.`);
  }
  return valid;
}
