import { fromArrayBuffer } from 'geotiff';
import {
  bearingDeg,
  destinationPointInto,
  getEgm96UndulationM,
  haversineDistanceM,
  isValidWgs84Coord,
  resolveEgm96AltScalar,
} from './geodesy.js';
import type { ElevationGrid, GeoPoint2D, GeoPoint3D, MissionGlobalConfig, Waypoint } from './types.js';

export const MAX_GEOTIFF_PIXELS = 64_000_000;
const TIFF_TYPE_SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 8: 2, 9: 4, 11: 4, 12: 8 };

class GeoTiffLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeoTiffLimitError';
  }
}

function assertRasterDimensions(width: number, height: number): number {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new GeoTiffLimitError('Invalid GeoTIFF: non-positive image dimensions');
  }
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels > MAX_GEOTIFF_PIXELS) {
    throw new GeoTiffLimitError(`GeoTIFF raster dimensions (${width}x${height} = ${pixels} pixels) exceed limit of ${MAX_GEOTIFF_PIXELS} pixels`);
  }
  return pixels;
}

function flipGridInPlace(data: Float32Array, width: number, height: number, rows: boolean): void {
  const outer = rows ? height >> 1 : height;
  const inner = rows ? width : width >> 1;
  for (let r = 0; r < outer; r++) {
    const aBase = r * width;
    const bBase = rows ? (height - 1 - r) * width : aBase;
    for (let c = 0; c < inner; c++) {
      const i = aBase + c, j = rows ? bBase + c : bBase + width - 1 - c;
      const tmp = data[i]; data[i] = data[j]; data[j] = tmp;
    }
  }
}

export async function parseGeoTiffDem(input: ArrayBuffer | Uint8Array, sourceName = 'dem.tif'): Promise<ElevationGrid> {
  const arrayBuffer: ArrayBuffer = input instanceof ArrayBuffer
    ? input
    : (input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer);

  try {
    const image = await (await fromArrayBuffer(arrayBuffer)).getImage();
    const width = image.getWidth(), height = image.getHeight();
    const pixelCount = assertRasterDimensions(width, height);
    const bboxRaw = image.getBoundingBox();
    if (!bboxRaw || bboxRaw.length < 4 || bboxRaw.some((v) => !Number.isFinite(v))) {
      throw new Error('Invalid GeoTIFF: missing or non-finite bounding box');
    }
    const rasters = await image.readRasters({ samples: [0] });
    const rawArr = (Array.isArray(rasters) ? rasters[0] : rasters) as ArrayLike<number>;
    const data = new Float32Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) data[i] = Number(rawArr[i] ?? NaN);

    let [minLng, minLat, maxLng, maxLat] = [bboxRaw[0], bboxRaw[1], bboxRaw[2], bboxRaw[3]];
    let resX = 0, resY = 0;
    try { [resX, resY] = image.getResolution(); } catch { /* optional */ }
    if (minLng > maxLng || resX < 0) {
      if (minLng > maxLng) [minLng, maxLng] = [maxLng, minLng];
      flipGridInPlace(data, width, height, false);
    }
    if (minLat > maxLat || resY > 0) {
      if (minLat > maxLat) [minLat, maxLat] = [maxLat, minLat];
      flipGridInPlace(data, width, height, true);
    }

    const nd = image.getGDALNoData();
    return {
      width, height, bbox: [minLng, minLat, maxLng, maxLat], data,
      noDataValue: nd !== null && nd !== undefined && Number.isFinite(Number(nd)) ? Number(nd) : undefined,
      verticalDatum: 'EGM96', sourceName,
    };
  } catch (err) {
    if (err instanceof GeoTiffLimitError) throw err;
    return parseRawGeoTiffFallback(arrayBuffer, sourceName);
  }
}

export function parseRawGeoTiffFallback(buffer: ArrayBuffer, sourceName = 'dem.tif'): ElevationGrid {
  const byteLength = buffer.byteLength;
  const ensureBounds = (offset: number, length: number, ctx: string): void => {
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || offset + length > byteLength) {
      throw new Error(`Invalid GeoTIFF: out-of-bounds ${ctx} (offset=${offset}, length=${length}, buffer=${byteLength})`);
    }
  };

  ensureBounds(0, 8, 'TIFF header');
  const view = new DataView(buffer);
  const byteOrder = view.getUint16(0, false);
  const le = byteOrder === 0x4949;
  if (!le && byteOrder !== 0x4d4d) throw new Error('Invalid TIFF byte order marker');
  const magic = view.getUint16(2, le);
  if (magic !== 42) throw new Error(`Unsupported TIFF magic number: ${magic}`);

  const ifdOff = view.getUint32(4, le);
  ensureBounds(ifdOff, 2, 'IFD entry count');
  const entryCount = view.getUint16(ifdOff, le);
  if (entryCount > 2048) throw new Error(`Invalid GeoTIFF: excessive IFD entry count (${entryCount})`);
  ensureBounds(ifdOff + 2, entryCount * 12, 'IFD entries');

  const readTag = (type: number, count: number, valOff: number, name: string): number[] => {
    const size = TIFF_TYPE_SIZES[type];
    if (!size) throw new Error(`Invalid GeoTIFF: unsupported TIFF tag type ${type} for ${name}`);
    if (count > 1_000_000) throw new Error(`Invalid GeoTIFF: excessive tag value count (${count}) for ${name}`);
    const total = size * count;
    const dataOff = total <= 4 ? valOff : view.getUint32(valOff, le);
    ensureBounds(dataOff, total, `tag ${name}`);
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const o = dataOff + i * size;
      out[i] = type === 3 ? view.getUint16(o, le) : type === 4 ? view.getUint32(o, le)
        : type === 8 ? view.getInt16(o, le) : type === 9 ? view.getInt32(o, le)
        : type === 11 ? view.getFloat32(o, le) : type === 12 ? view.getFloat64(o, le)
        : view.getUint8(o);
    }
    return out;
  };

  let width = 0, height = 0, bps = 32, compression = 1, fmt = 3;
  let stripOffsets: number[] = [], stripCounts: number[] = [], pixelScale: number[] = [], tiepoints: number[] = [];
  let noDataValue: number | undefined;

  for (let i = 0; i < entryCount; i++) {
    const off = ifdOff + 2 + i * 12;
    const tag = view.getUint16(off, le), type = view.getUint16(off + 2, le), count = view.getUint32(off + 4, le);
    const valOff = off + 8;
    if (tag === 256) width = readTag(type, count, valOff, 'ImageWidth')[0];
    else if (tag === 257) height = readTag(type, count, valOff, 'ImageLength')[0];
    else if (tag === 258) bps = readTag(type, count, valOff, 'BitsPerSample')[0];
    else if (tag === 259) compression = readTag(type, count, valOff, 'Compression')[0];
    else if (tag === 273) stripOffsets = readTag(type, count, valOff, 'StripOffsets');
    else if (tag === 279) stripCounts = readTag(type, count, valOff, 'StripByteCounts');
    else if (tag === 339) fmt = readTag(type, count, valOff, 'SampleFormat')[0];
    else if (tag === 33550) pixelScale = readTag(type, count, valOff, 'ModelPixelScale');
    else if (tag === 33922) tiepoints = readTag(type, count, valOff, 'ModelTiepoint');
    else if (tag === 42113) {
      const parsed = Number(String.fromCharCode(...readTag(1, count, valOff, 'GDAL_NODATA')).replace(/\0+$/, '').trim());
      if (Number.isFinite(parsed)) noDataValue = parsed;
    }
  }

  if (width <= 0 || height <= 0) throw new Error('Invalid GeoTIFF: missing width/height tags');
  const pixelCount = assertRasterDimensions(width, height);
  if (compression !== 1) throw new Error(`Unsupported raw TIFF compression code: ${compression}`);
  if (bps !== 16 && bps !== 32) throw new Error(`Unsupported GeoTIFF BitsPerSample: ${bps}`);
  if (pixelScale.length < 2 || tiepoints.length < 6) throw new Error('Invalid GeoTIFF: missing ModelPixelScale/ModelTiepoint tags');

  const [scaleX, scaleY] = pixelScale;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX === 0 || scaleY === 0) {
    throw new Error('Invalid GeoTIFF: zero or non-finite ModelPixelScale');
  }
  const bpp = bps / 8;
  if (pixelCount * bpp > byteLength) {
    throw new Error(`Invalid GeoTIFF: declared raster size (${pixelCount * bpp} bytes) exceeds buffer size (${byteLength} bytes)`);
  }
  if (stripOffsets.length === 0) throw new Error('Invalid GeoTIFF: missing StripOffsets');

  const readPx: (o: number) => number =
    bps === 32 && fmt === 3 ? (o) => view.getFloat32(o, le)
    : bps === 16 && fmt === 2 ? (o) => view.getInt16(o, le)
    : bps === 16 ? (o) => view.getUint16(o, le)
    : bps === 32 && fmt === 2 ? (o) => view.getInt32(o, le)
    : (() => { throw new Error(`Unsupported GeoTIFF pixel format: ${bps}-bit format=${fmt}`); })();

  const data = new Float32Array(pixelCount);
  let cursor = 0;
  for (let s = 0; s < stripOffsets.length && cursor < pixelCount; s++) {
    const start = stripOffsets[s], remaining = pixelCount - cursor;
    const count = Math.min(Math.floor((stripCounts[s] ?? remaining * bpp) / bpp), remaining);
    ensureBounds(start, count * bpp, `strip #${s}`);
    for (let p = 0; p < count; p++) data[cursor++] = readPx(start + p * bpp);
  }
  if (scaleY < 0) flipGridInPlace(data, width, height, true);
  if (scaleX < 0) flipGridInPlace(data, width, height, false);

  const lngA = tiepoints[3] - tiepoints[0] * scaleX, latA = tiepoints[4] + tiepoints[1] * scaleY;
  return {
    width, height,
    bbox: [Math.min(lngA, lngA + width * scaleX), Math.min(latA, latA - height * scaleY), Math.max(lngA, lngA + width * scaleX), Math.max(latA, latA - height * scaleY)],
    data, noDataValue, verticalDatum: 'EGM96', sourceName,
  };
}

export function encodeRawGeoTiffDem(grid: ElevationGrid): Uint8Array {
  const { width, height, bbox: [minLng, minLat, maxLng, maxLat], data } = grid;
  const scaleX = (maxLng - minLng) / Math.max(1, width), scaleY = (maxLat - minLat) / Math.max(1, height);
  const hasNd = grid.noDataValue !== undefined && Number.isFinite(grid.noDataValue);
  const ndBytes = hasNd ? Array.from(`${grid.noDataValue}\0`, (c) => c.charCodeAt(0) & 0x7f) : [];
  const ndExt = hasNd && ndBytes.length > 4 ? Math.ceil(ndBytes.length / 4) * 4 : 0;

  const numEntries = hasNd ? 13 : 12;
  const scaleOff = 8 + 2 + numEntries * 12 + 4, tieOff = scaleOff + 24, ndOff = tieOff + 48, pxOff = ndOff + ndExt;
  const pxBytes = width * height * 4;
  const buf = new ArrayBuffer(pxOff + pxBytes);
  const view = new DataView(buf), u8 = new Uint8Array(buf);
  view.setUint16(0, 0x4949, false); view.setUint16(2, 42, true); view.setUint32(4, 8, true); view.setUint16(8, numEntries, true);

  let cursor = 10;
  const tags: ReadonlyArray<readonly [number, number, number, number]> = [
    [256, 4, 1, width], [257, 4, 1, height], [258, 3, 1, 32], [259, 3, 1, 1],
    [262, 3, 1, 1], [273, 4, 1, pxOff], [277, 3, 1, 1], [278, 4, 1, height],
    [279, 4, 1, pxBytes], [339, 3, 1, 3], [33550, 12, 3, scaleOff], [33922, 12, 6, tieOff],
  ];
  for (const [tag, type, count, val] of tags) {
    view.setUint16(cursor, tag, true); view.setUint16(cursor + 2, type, true); view.setUint32(cursor + 4, count, true);
    if (type === 3 && count === 1) { view.setUint16(cursor + 8, val, true); view.setUint16(cursor + 10, 0, true); }
    else view.setUint32(cursor + 8, val, true);
    cursor += 12;
  }
  if (hasNd) {
    view.setUint16(cursor, 42113, true); view.setUint16(cursor + 2, 2, true); view.setUint32(cursor + 4, ndBytes.length, true);
    if (ndBytes.length <= 4) for (let i = 0; i < 4; i++) u8[cursor + 8 + i] = ndBytes[i] ?? 0;
    else { view.setUint32(cursor + 8, ndOff, true); for (let i = 0; i < ndBytes.length; i++) u8[ndOff + i] = ndBytes[i]; }
    cursor += 12;
  }
  view.setUint32(cursor, 0, true);
  const doubles = [scaleX, scaleY, 0, 0, 0, 0, minLng, maxLat, 0];
  for (let i = 0; i < doubles.length; i++) view.setFloat64(scaleOff + i * 8, doubles[i], true);
  for (let i = 0; i < width * height; i++) view.setFloat32(pxOff + i * 4, data[i], true);
  return u8;
}

export function sampleElevation(grid: ElevationGrid | undefined, lng: number, lat: number): number | undefined {
  if (!grid || grid.width <= 0 || grid.height <= 0 || !Number.isFinite(lng) || !Number.isFinite(lat)) return undefined;
  const [minLng, minLat, maxLng, maxLat] = grid.bbox;
  if (
    !Number.isFinite(minLng) || !Number.isFinite(minLat) || !Number.isFinite(maxLng) || !Number.isFinite(maxLat) ||
    minLng > maxLng || minLat > maxLat || lng < minLng || lng > maxLng || lat < minLat || lat > maxLat
  ) return undefined;

  const u = maxLng === minLng || grid.width === 1 ? 0 : ((lng - minLng) / (maxLng - minLng)) * (grid.width - 1);
  const v = maxLat === minLat || grid.height === 1 ? 0 : ((maxLat - lat) / (maxLat - minLat)) * (grid.height - 1);
  const x0 = Math.max(0, Math.min(grid.width - 1, Math.floor(u))), x1 = Math.min(grid.width - 1, x0 + 1);
  const y0 = Math.max(0, Math.min(grid.height - 1, Math.floor(v))), y1 = Math.min(grid.height - 1, y0 + 1);
  const fx = u - x0, fy = v - y0, w = grid.width;

  const v00 = grid.data[y0 * w + x0], v10 = grid.data[y0 * w + x1];
  const v01 = grid.data[y1 * w + x0], v11 = grid.data[y1 * w + x1];
  const nd = grid.noDataValue;
  const ok = (val: number) => Number.isFinite(val) && (nd === undefined || Math.abs(val - nd) > 1e-4);
  const ok00 = ok(v00), ok10 = ok(v10), ok01 = ok(v01), ok11 = ok(v11);
  if (ok00 && ok10 && ok01 && ok11) return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;

  let wSum = 0, vSum = 0, first: number | undefined;
  if (ok00) { const wt = (1 - fx) * (1 - fy); wSum += wt; vSum += v00 * wt; first = v00; }
  if (ok10) { const wt = fx * (1 - fy); wSum += wt; vSum += v10 * wt; if (first === undefined) first = v10; }
  if (ok01) { const wt = (1 - fx) * fy; wSum += wt; vSum += v01 * wt; if (first === undefined) first = v01; }
  if (ok11) { const wt = fx * fy; wSum += wt; vSum += v11 * wt; if (first === undefined) first = v11; }
  return first === undefined ? undefined : wSum <= 0 ? first : vSum / wSum;
}

export function sampleElevationEgm96(grid: ElevationGrid | undefined, lng: number, lat: number): number | undefined {
  const raw = sampleElevation(grid, lng, lat);
  return raw === undefined ? undefined : grid?.verticalDatum === 'WGS84' ? raw - getEgm96UndulationM(lat, lng) : raw;
}

export function resolveTakeoffEgm96(takeoff: GeoPoint3D, elevationGrid?: ElevationGrid): number {
  if (Number.isFinite(takeoff.alt) && takeoff.alt !== 0) return takeoff.alt;
  return elevationGrid && isValidWgs84Coord(takeoff.lng, takeoff.lat)
    ? (sampleElevationEgm96(elevationGrid, takeoff.lng, takeoff.lat) ?? 0)
    : 0;
}

export function createSyntheticDemGrid(
  center: GeoPoint2D,
  options?: { spanDeg?: number; resolution?: number; baseElevationM?: number; hillHeightM?: number; sourceName?: string },
): ElevationGrid {
  const span = options?.spanDeg ?? 0.02, size = options?.resolution ?? 64;
  const base = options?.baseElevationM ?? 20, hill = options?.hillHeightM ?? 45;
  const data = new Float32Array(size * size), denom = Math.max(1, size - 1);
  for (let row = 0; row < size; row++) {
    const ny = row / denom - 0.5;
    for (let col = 0; col < size; col++) {
      const nx = col / denom - 0.5;
      data[row * size + col] =
        base + hill * Math.exp(-((nx - 0.1) ** 2 + (ny + 0.05) ** 2) * 18) +
        hill * 0.35 * Math.sin(nx * Math.PI * 2) * Math.cos(ny * Math.PI);
    }
  }
  return {
    width: size, height: size,
    bbox: [center.lng - span / 2, center.lat - span / 2, center.lng + span / 2, center.lat + span / 2],
    data, verticalDatum: 'EGM96', sourceName: options?.sourceName ?? 'synthetic-dem.tif',
  };
}

export interface TerrainFollowResult { waypoints: Waypoint[]; origToNewIndex: number[] }

const cloneWaypoint = (wp: Waypoint): Waypoint => ({
  ...wp, actions: wp.actions.length === 0 ? [] : wp.actions.map((a) => ({ ...a })),
});

function enrichWaypointAltitudesInPlace(
  waypoints: Waypoint[], config: MissionGlobalConfig, takeoffEgm96: number, elevationGrid?: ElevationGrid,
): void {
  const hm = config.heightMode;
  for (let idx = 0; idx < waypoints.length; idx++) {
    const wp = waypoints[idx];
    const groundEgm96 = sampleElevationEgm96(elevationGrid, wp.lng, wp.lat) ?? (Number.isFinite(wp.groundAlt) ? wp.groundAlt : undefined);
    const geoidN = getEgm96UndulationM(wp.lat, wp.lng);
    const egm96AltM = resolveEgm96AltScalar(wp.alt, hm, takeoffEgm96, groundEgm96 ?? takeoffEgm96, geoidN);
    const wgs84AltM = egm96AltM + geoidN;
    wp.index = idx;
    wp.groundAlt = groundEgm96;
    wp.egm96Alt = Number.isFinite(egm96AltM) ? Math.round(egm96AltM * 1000) / 1000 : undefined;
    wp.ellipsoidAlt = Number.isFinite(wgs84AltM) ? Math.round(wgs84AltM * 1000) / 1000 : undefined;
  }
}

function applyElevationCore(
  waypoints: Waypoint[], config: MissionGlobalConfig, elevationGrid: ElevationGrid | undefined, cloneInputs: boolean,
): { waypoints: Waypoint[]; origToNewIndex: number[] | null } {
  if (waypoints.length === 0) return { waypoints: cloneInputs ? [] : waypoints, origToNewIndex: null };
  const takeoffEgm96 = resolveTakeoffEgm96(config.takeoffPoint, elevationGrid);
  const shouldDensify = Boolean(elevationGrid) && (config.heightMode === 'aboveGroundLevel' || config.heightMode === 'realTimeFollowSurface');
  if (!shouldDensify || !elevationGrid) {
    const out = cloneInputs ? waypoints.map(cloneWaypoint) : waypoints;
    enrichWaypointAltitudesInPlace(out, config, takeoffEgm96, elevationGrid);
    return { waypoints: out, origToNewIndex: null };
  }

  const spacingM = Math.max(5, config.terrainFollowSpacingM ?? 25);
  const densified: Waypoint[] = [];
  const origToNewIndex = new Array<number>(waypoints.length);
  const scratch: GeoPoint2D = { lng: 0, lat: 0 };

  for (let i = 0; i < waypoints.length; i++) {
    const curr = waypoints[i];
    origToNewIndex[i] = densified.length;
    densified.push(cloneInputs ? cloneWaypoint(curr) : curr);
    if (i === waypoints.length - 1) continue;
    const next = waypoints[i + 1];
    if ((curr.passIndex ?? 0) !== (next.passIndex ?? 0)) continue;
    const segDist = haversineDistanceM(curr, next);
    if (segDist <= spacingM * 1.25) continue;

    const steps = Math.min(200, Math.ceil(segDist / spacingM)), brng = bearingDeg(curr, next);
    const gCurr = sampleElevationEgm96(elevationGrid, curr.lng, curr.lat) ?? takeoffEgm96;
    const gNext = sampleElevationEgm96(elevationGrid, next.lng, next.lat) ?? takeoffEgm96;
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      destinationPointInto(curr.lng, curr.lat, segDist * t, brng, scratch);
      const gSample = sampleElevationEgm96(elevationGrid, scratch.lng, scratch.lat);
      if (gSample === undefined) continue;
      if (Math.abs(gSample - (gCurr + (gNext - gCurr) * t)) >= 0.5 || segDist > spacingM * 2) {
        densified.push({
          id: `${curr.id}_tf_${s}`, index: densified.length, lng: scratch.lng, lat: scratch.lat,
          alt: curr.alt + (next.alt - curr.alt) * t, speedMs: curr.speedMs, useGlobalSpeed: curr.useGlobalSpeed,
          headingDeg: curr.headingDeg, headingMode: curr.headingMode, gimbalPitchDeg: curr.gimbalPitchDeg,
          gimbalYawDeg: curr.gimbalYawDeg, turnMode: curr.turnMode, actions: [], passIndex: curr.passIndex, label: 'terrain-follow',
        });
      }
    }
  }
  enrichWaypointAltitudesInPlace(densified, config, takeoffEgm96, elevationGrid);
  return { waypoints: densified, origToNewIndex: !cloneInputs && densified.length === waypoints.length ? null : origToNewIndex };
}

export const applyElevationForPlanner = (
  waypoints: Waypoint[], config: MissionGlobalConfig, elevationGrid?: ElevationGrid,
): { waypoints: Waypoint[]; origToNewIndex: number[] | null } =>
  applyElevationCore(waypoints, config, elevationGrid, false);

export function applyElevationAndTerrainFollowWithMap(
  waypoints: Waypoint[], config: MissionGlobalConfig, elevationGrid?: ElevationGrid,
): TerrainFollowResult {
  const { waypoints: out, origToNewIndex } = applyElevationCore(waypoints, config, elevationGrid, true);
  return { waypoints: out, origToNewIndex: origToNewIndex ?? Array.from({ length: out.length }, (_, i) => i) };
}

export const applyElevationAndTerrainFollow = (
  waypoints: Waypoint[], config: MissionGlobalConfig, elevationGrid?: ElevationGrid,
): Waypoint[] => applyElevationAndTerrainFollowWithMap(waypoints, config, elevationGrid).waypoints;
