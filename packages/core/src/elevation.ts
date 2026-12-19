import { fromArrayBuffer } from 'geotiff';
import {
  EARTH_MEAN_RADIUS_M,
  bearingDeg,
  destinationPointInto,
  getEgm96UndulationM,
  haversineDistanceM,
  isValidWgs84Coord,
  resolveEgm96AltScalar,
} from './geodesy.js';
import { MAX_PLANNED_WAYPOINTS } from './planners/limits.js';
import type { ElevationGrid, GeoPoint2D, GeoPoint3D, MissionGlobalConfig, Waypoint } from './types.js';

export const MAX_GEOTIFF_PIXELS = 64_000_000;
const DEG_TO_RAD = Math.PI / 180;
const INV_8_EARTH_R = 1 / (8 * EARTH_MEAN_RADIUS_M);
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

function parseGdalNoDataStr(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 0) end -= 1;
  const trimmed = (end === raw.length ? raw : raw.slice(0, end)).trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function parseGeoTiffDem(input: ArrayBuffer | Uint8Array, sourceName = 'dem.tif'): Promise<ElevationGrid> {
  const isAb = input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]';
  const arrayBuffer: ArrayBuffer = isAb
    ? (input as ArrayBuffer)
    : new Uint8Array(input as Uint8Array).slice().buffer;

  try {
    const image = await (await fromArrayBuffer(arrayBuffer)).getImage();
    const width = image.getWidth(), height = image.getHeight();
    const pixelCount = assertRasterDimensions(width, height);
    const fd = (image as { fileDirectory?: Record<string, unknown> }).fileDirectory;
    const mt = fd?.ModelTransformation as ArrayLike<number> | undefined;
    const ps = fd?.ModelPixelScale as ArrayLike<number> | undefined;
    const tp = fd?.ModelTiepoint as ArrayLike<number> | undefined;

    let minLng: number, minLat: number, maxLng: number, maxLat: number;
    let flipX = false, flipY = false;

    if (mt && mt.length >= 16) {
      const m0 = Number(mt[0]), m1 = Number(mt[1]), m3 = Number(mt[3]);
      const m4 = Number(mt[4]), m5 = Number(mt[5]), m7 = Number(mt[7]);
      if (![m0, m1, m3, m4, m5, m7].every(Number.isFinite)) {
        throw new GeoTiffLimitError('Invalid GeoTIFF: non-finite ModelTransformation');
      }
      if (Math.abs(m1) > 1e-12 || Math.abs(m4) > 1e-12 || Math.abs(m0) < 1e-12 || Math.abs(m5) < 1e-12) {
        throw new GeoTiffLimitError('Unsupported GeoTIFF: rotated, skewed, or degenerate ModelTransformation matrix');
      }
      const x00 = m3, x10 = m0 * width + m3, x01 = m1 * height + m3, x11 = m0 * width + m1 * height + m3;
      const y00 = m7, y10 = m4 * width + m7, y01 = m5 * height + m7, y11 = m4 * width + m5 * height + m7;
      minLng = Math.min(x00, x10, x01, x11); maxLng = Math.max(x00, x10, x01, x11);
      minLat = Math.min(y00, y10, y01, y11); maxLat = Math.max(y00, y10, y01, y11);
      flipX = m0 < 0;
      flipY = m5 > 0;
    } else if (ps && ps.length >= 2 && tp && tp.length >= 6) {
      const scaleX = Number(ps[0]), scaleY = Number(ps[1]);
      const ti = Number(tp[0]), tj = Number(tp[1]), tx = Number(tp[3]), ty = Number(tp[4]);
      if (![scaleX, scaleY, ti, tj, tx, ty].every(Number.isFinite) || scaleX === 0 || scaleY === 0) {
        throw new GeoTiffLimitError('Invalid GeoTIFF: zero or non-finite ModelPixelScale/ModelTiepoint');
      }
      const lngA = tx - ti * scaleX, latA = ty + tj * scaleY;
      const lngB = lngA + width * scaleX, latB = latA - height * scaleY;
      minLng = Math.min(lngA, lngB); maxLng = Math.max(lngA, lngB);
      minLat = Math.min(latA, latB); maxLat = Math.max(latA, latB);
      flipX = scaleX < 0;
      flipY = scaleY < 0;
    } else {
      const bboxRaw = image.getBoundingBox();
      if (!bboxRaw || bboxRaw.length < 4 || bboxRaw.some((v) => !Number.isFinite(v))) {
        throw new Error('Invalid GeoTIFF: missing or non-finite bounding box');
      }
      [minLng, minLat, maxLng, maxLat] = [bboxRaw[0], bboxRaw[1], bboxRaw[2], bboxRaw[3]];
      let resX = 0, resY = 0;
      try { [resX, resY] = image.getResolution(); } catch { /* optional */ }
      if (minLng > maxLng || resX < 0) {
        if (minLng > maxLng) [minLng, maxLng] = [maxLng, minLng];
        flipX = true;
      }
      if (minLat > maxLat || resY > 0) {
        if (minLat > maxLat) [minLat, maxLat] = [maxLat, minLat];
        flipY = true;
      }
    }

    if (!Number.isFinite(minLng) || !Number.isFinite(minLat) || !Number.isFinite(maxLng) || !Number.isFinite(maxLat) || minLng >= maxLng || minLat >= maxLat) {
      throw new GeoTiffLimitError('Invalid GeoTIFF: degenerate zero-width or zero-height bounding box');
    }

    const rasters = await image.readRasters({ samples: [0] });
    const rawArr = (Array.isArray(rasters) ? rasters[0] : rasters) as ArrayLike<number>;
    if (!rawArr || rawArr.length < pixelCount) {
      throw new GeoTiffLimitError(`Invalid GeoTIFF: truncated raster data (${rawArr?.length ?? 0} of ${pixelCount} pixels)`);
    }
    const data = new Float32Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) data[i] = Number(rawArr[i] ?? NaN);
    if (flipX) flipGridInPlace(data, width, height, false);
    if (flipY) flipGridInPlace(data, width, height, true);

    let noDataValue: number | undefined;
    if (fd && 'GDAL_NODATA' in fd && fd.GDAL_NODATA !== undefined && fd.GDAL_NODATA !== null) {
      noDataValue = parseGdalNoDataStr(fd.GDAL_NODATA);
    } else {
      const nd = image.getGDALNoData();
      if (nd !== null && nd !== undefined && Number.isFinite(Number(nd))) noDataValue = Number(nd);
    }
    return { width, height, bbox: [minLng, minLat, maxLng, maxLat], data, noDataValue, verticalDatum: 'EGM96', sourceName };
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
      if (count > 1_000_000) throw new Error(`Invalid GeoTIFF: excessive tag value count (${count}) for GDAL_NODATA`);
      const dataOff = count <= 4 ? valOff : view.getUint32(valOff, le);
      ensureBounds(dataOff, count, 'tag GDAL_NODATA');
      let end = count;
      while (end > 0 && view.getUint8(dataOff + end - 1) === 0) end--;
      let start = 0;
      while (start < end && view.getUint8(dataOff + start) <= 0x20) start++;
      while (end > start && view.getUint8(dataOff + end - 1) <= 0x20) end--;
      let str = '';
      for (let k = start; k < end; k++) {
        const ch = view.getUint8(dataOff + k);
        if (ch === 0) break;
        str += String.fromCharCode(ch);
      }
      noDataValue = parseGdalNoDataStr(str);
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
  if (cursor < pixelCount) {
    throw new Error(`Invalid GeoTIFF: truncated raster strips (decoded ${cursor} of ${pixelCount} pixels)`);
  }
  if (scaleY < 0) flipGridInPlace(data, width, height, true);
  if (scaleX < 0) flipGridInPlace(data, width, height, false);

  const lngA = tiepoints[3] - tiepoints[0] * scaleX, latA = tiepoints[4] + tiepoints[1] * scaleY;
  const minLng = Math.min(lngA, lngA + width * scaleX), maxLng = Math.max(lngA, lngA + width * scaleX);
  const minLat = Math.min(latA, latA - height * scaleY), maxLat = Math.max(latA, latA - height * scaleY);
  if (!Number.isFinite(minLng) || !Number.isFinite(minLat) || !Number.isFinite(maxLng) || !Number.isFinite(maxLat) || minLng >= maxLng || minLat >= maxLat) {
    throw new Error('Invalid GeoTIFF: degenerate zero-width or zero-height bounding box');
  }
  return {
    width, height,
    bbox: [minLng, minLat, maxLng, maxLat],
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

export interface PreparedDemGrid {
  readonly width: number;
  readonly height: number;
  readonly wMinus1: number;
  readonly hMinus1: number;
  readonly minLng: number;
  readonly minLat: number;
  readonly maxLng: number;
  readonly maxLat: number;
  readonly scaleU: number;
  readonly scaleV: number;
  readonly epsU: number;
  readonly epsV: number;
  readonly data: Float32Array;
  readonly hasNoData: boolean;
  readonly nd: number;
  readonly ndF32: number;
  readonly ndTol: number;
  readonly isWgs84: boolean;
  readonly cellM: number;
}

export function prepareDemGrid(grid: ElevationGrid | undefined): PreparedDemGrid | null {
  if (!grid || grid.width <= 0 || grid.height <= 0) return null;
  const [minLng, minLat, maxLng, maxLat] = grid.bbox;
  if (
    !Number.isFinite(minLng) || !Number.isFinite(minLat) ||
    !Number.isFinite(maxLng) || !Number.isFinite(maxLat) ||
    minLng > maxLng || minLat > maxLat
  ) return null;
  const wMinus1 = grid.width - 1, hMinus1 = grid.height - 1;
  const scaleU = maxLng === minLng || wMinus1 === 0 ? 0 : wMinus1 / (maxLng - minLng);
  const scaleV = maxLat === minLat || hMinus1 === 0 ? 0 : hMinus1 / (maxLat - minLat);
  const epsU = Math.max(1e-12, wMinus1 * 1e-12);
  const epsV = Math.max(1e-12, hMinus1 * 1e-12);
  const hasNoData = grid.noDataValue !== undefined && Number.isFinite(grid.noDataValue);
  const nd = hasNoData ? grid.noDataValue! : 0;
  const ndF32 = hasNoData ? Math.fround(nd) : 0;
  const ndTol = hasNoData ? Math.max(1e-4, Math.abs(nd) * 1e-6) : 0;
  const midCos = Math.max(0.05, Math.cos(((minLat + maxLat) * 0.5) * (Math.PI / 180)));
  const cellLngM = wMinus1 > 0 ? ((maxLng - minLng) / wMinus1) * 111_320 * midCos : Infinity;
  const cellLatM = hMinus1 > 0 ? ((maxLat - minLat) / hMinus1) * 111_320 : Infinity;
  const cellM = Math.min(cellLngM, cellLatM);
  return {
    width: grid.width, height: grid.height, wMinus1, hMinus1,
    minLng, minLat, maxLng, maxLat, scaleU, scaleV, epsU, epsV,
    data: grid.data, hasNoData, nd, ndF32, ndTol,
    isWgs84: grid.verticalDatum === 'WGS84',
    cellM: Number.isFinite(cellM) && cellM > 0 ? cellM : 25,
  };
}

export const lngToDemU = (p: PreparedDemGrid, alignedLng: number): number =>
  alignedLng === p.maxLng ? p.wMinus1 : alignedLng === p.minLng ? 0 : (alignedLng - p.minLng) * p.scaleU;

export const latToDemV = (p: PreparedDemGrid, lat: number): number =>
  lat === p.minLat ? p.hMinus1 : lat === p.maxLat ? 0 : (p.maxLat - lat) * p.scaleV;

export function canUseLinearDemStep(aLat: number, bLat: number, horizM: number, cellM: number): boolean {
  if (horizM >= 5000) return false;
  const maxAbsLat = Math.max(Math.abs(aLat), Math.abs(bLat));
  if (maxAbsLat > 85) return false;
  const sagittaM = horizM * horizM * Math.tan(maxAbsLat * DEG_TO_RAD) * INV_8_EARTH_R;
  return sagittaM <= Math.max(0.25, cellM * 0.25);
}

export function findDemLegLngShift(
  aLng: number, aLat: number, bLat: number, dLng: number, p: PreparedDemGrid,
): number | null {
  const minLat = aLat < bLat ? aLat : bLat;
  const maxLat = aLat > bLat ? aLat : bLat;
  if (maxLat < p.minLat || minLat > p.maxLat) return null;
  const endLng = aLng + dLng;
  const legMinLng = aLng < endLng ? aLng : endLng;
  const legMaxLng = aLng > endLng ? aLng : endLng;
  if (legMaxLng >= p.minLng && legMinLng <= p.maxLng) return 0;
  if (legMaxLng + 360 >= p.minLng && legMinLng + 360 <= p.maxLng) return 360;
  if (legMaxLng - 360 >= p.minLng && legMinLng - 360 <= p.maxLng) return -360;
  return null;
}

export function hasPreparedDemMissionCoverage(
  p: PreparedDemGrid,
  waypoints: readonly Pick<Waypoint, 'lng' | 'lat'>[],
): boolean {
  const n = waypoints.length;
  for (let i = 0; i < n; i++) {
    const wp = waypoints[i];
    if (isValidWgs84Coord(wp.lng, wp.lat) && !Number.isNaN(samplePreparedDemEgm96OrNaN(p, wp.lng, wp.lat))) {
      return true;
    }
  }
  if (n < 2) return false;
  const stepM = Math.max(1, Math.min(25, p.cellM));
  const scratch: GeoPoint2D = { lng: 0, lat: 0 };
  for (let i = 0; i < n - 1; i++) {
    const a = waypoints[i], b = waypoints[i + 1];
    if (!isValidWgs84Coord(a.lng, a.lat) || !isValidWgs84Coord(b.lng, b.lat)) continue;
    const horiz = haversineDistanceM(a, b);
    if (horiz < 0.6) continue;
    const useGC = !canUseLinearDemStep(a.lat, b.lat, horiz, p.cellM);
    let dLng = b.lng - a.lng;
    if (dLng > 180) dLng -= 360;
    else if (dLng < -180) dLng += 360;
    if (!useGC) {
      if (findDemLegLngShift(a.lng, a.lat, b.lat, dLng, p) === null) continue;
    } else {
      const latReach = horiz / 111_000 + 0.1;
      if (a.lat + latReach < p.minLat || a.lat - latReach > p.maxLat) continue;
    }
    const steps = Math.max(2, Math.min(1000, Math.ceil(horiz / stepM)));
    const invSteps = 1 / steps;
    const dLat = b.lat - a.lat;
    const brng = useGC ? bearingDeg(a, b) : 0;
    for (let s = 1; s < steps; s++) {
      const f = s * invSteps;
      let lng: number, lat: number;
      if (useGC) {
        destinationPointInto(a.lng, a.lat, horiz * f, brng, scratch);
        lng = scratch.lng; lat = scratch.lat;
      } else {
        lng = a.lng + dLng * f;
        if (lng > 180) lng -= 360; else if (lng < -180) lng += 360;
        lat = a.lat + dLat * f;
      }
      if (!Number.isNaN(samplePreparedDemEgm96OrNaN(p, lng, lat))) return true;
    }
  }
  return false;
}

function samplePartialBilinearOrNaN(
  hasNoData: boolean, nd: number, ndF32: number, ndTol: number,
  v00: number, v10: number, v01: number, v11: number, fx: number, fy: number,
  epsU: number, epsV: number,
): number {
  const ux0 = 1 - fx > epsU ? 1 - fx : 0;
  const ux1 = fx > epsU ? fx : 0;
  const vy0 = 1 - fy > epsV ? 1 - fy : 0;
  const vy1 = fy > epsV ? fy : 0;
  let wSum = 0, vSum = 0;
  const w00 = ux0 * vy0;
  if (w00 > 1e-12 && Number.isFinite(v00) && (!hasNoData || (v00 !== ndF32 && Math.abs(v00 - nd) > ndTol))) {
    wSum += w00; vSum += v00 * w00;
  }
  const w10 = ux1 * vy0;
  if (w10 > 1e-12 && Number.isFinite(v10) && (!hasNoData || (v10 !== ndF32 && Math.abs(v10 - nd) > ndTol))) {
    wSum += w10; vSum += v10 * w10;
  }
  const w01 = ux0 * vy1;
  if (w01 > 1e-12 && Number.isFinite(v01) && (!hasNoData || (v01 !== ndF32 && Math.abs(v01 - nd) > ndTol))) {
    wSum += w01; vSum += v01 * w01;
  }
  const w11 = ux1 * vy1;
  if (w11 > 1e-12 && Number.isFinite(v11) && (!hasNoData || (v11 !== ndF32 && Math.abs(v11 - nd) > ndTol))) {
    wSum += w11; vSum += v11 * w11;
  }
  return wSum <= 1e-12 ? NaN : vSum / wSum;
}

export function samplePreparedDemAtUVOrNaN(p: PreparedDemGrid, u: number, v: number): number {
  const wM1 = p.wMinus1, hM1 = p.hMinus1, epsU = p.epsU, epsV = p.epsV;
  const uSnap = u >= wM1 - epsU ? wM1 : u <= epsU ? 0 : u;
  const vSnap = v >= hM1 - epsV ? hM1 : v <= epsV ? 0 : v;
  const x0 = uSnap | 0, y0 = vSnap | 0;
  const x1 = x0 < wM1 ? x0 + 1 : wM1;
  const y1 = y0 < hM1 ? y0 + 1 : hM1;
  const fx = uSnap - x0, fy = vSnap - y0;
  const w = p.width, data = p.data;
  const row0 = y0 * w, row1 = y1 * w;
  const v00 = data[row0 + x0], v10 = data[row0 + x1];
  const v01 = data[row1 + x0], v11 = data[row1 + x1];
  if (!p.hasNoData) {
    const res = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    if (Number.isFinite(res)) return res;
  } else {
    const ndF32 = p.ndF32, nd = p.nd, ndTol = p.ndTol;
    if (
      v00 !== ndF32 && v10 !== ndF32 && v01 !== ndF32 && v11 !== ndF32 &&
      Math.abs(v00 - nd) > ndTol && Math.abs(v10 - nd) > ndTol &&
      Math.abs(v01 - nd) > ndTol && Math.abs(v11 - nd) > ndTol
    ) {
      const res = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      if (Number.isFinite(res)) return res;
    }
  }
  return samplePartialBilinearOrNaN(p.hasNoData, p.nd, p.ndF32, p.ndTol, v00, v10, v01, v11, fx, fy, epsU, epsV);
}

export function samplePreparedDemEgm96OrNaN(p: PreparedDemGrid, lng: number, lat: number): number {
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || lat < p.minLat || lat > p.maxLat) return NaN;
  let qLng = lng;
  if (qLng < p.minLng || qLng > p.maxLng) {
    if (qLng + 360 >= p.minLng && qLng + 360 <= p.maxLng) qLng += 360;
    else if (qLng - 360 >= p.minLng && qLng - 360 <= p.maxLng) qLng -= 360;
    else return NaN;
  }
  const raw = samplePreparedDemAtUVOrNaN(p, lngToDemU(p, qLng), latToDemV(p, lat));
  return Number.isNaN(raw) ? NaN : p.isWgs84 ? raw - getEgm96UndulationM(lat, qLng) : raw;
}

export function samplePreparedDemEgm96(p: PreparedDemGrid, lng: number, lat: number): number | undefined {
  const v = samplePreparedDemEgm96OrNaN(p, lng, lat);
  return Number.isNaN(v) ? undefined : v;
}

export interface DemLegScanResult {
  hasSample: boolean;
  minMsl: number;
  maxMsl: number;
  maxMslStep: number;
  minAgl: number;
  minAglStep: number;
  minAglMsl: number;
  minAglGnd: number;
  maxAgl: number;
  maxAglStep: number;
  maxAglMsl: number;
}

export const createDemLegScanResult = (): DemLegScanResult => ({
  hasSample: false, minMsl: Infinity, maxMsl: -Infinity, maxMslStep: -1,
  minAgl: Infinity, minAglStep: -1, minAglMsl: 0, minAglGnd: 0,
  maxAgl: -Infinity, maxAglStep: -1, maxAglMsl: 0,
});

/** Monomorphic zero-alloc linear DEM scan for EGM96 legs strictly inside the DEM bbox. */
export function scanPreparedDemLegFastInto(
  p: PreparedDemGrid, u0: number, dU: number, v0: number, dV: number, steps: number,
  isRealTimeSurface: boolean, aVal: number, dVal: number, out: DemLegScanResult,
): void {
  const data = p.data, w = p.width, wM1 = p.wMinus1, hM1 = p.hMinus1;
  const epsU = p.epsU, epsV = p.epsV, uHi = wM1 - epsU, vHi = hM1 - epsV;
  const invSteps = 1 / steps;
  let hasSample = false;
  let minMsl = Infinity, maxMsl = -Infinity, maxMslStep = -1;
  let minAgl = Infinity, minAglStep = -1, minAglMsl = 0, minAglGnd = 0;
  let maxAgl = -Infinity, maxAglStep = -1, maxAglMsl = 0;

  if (!p.hasNoData) {
    for (let s = 1; s < steps; s++) {
      const f = s * invSteps;
      const u = u0 + dU * f, v = v0 + dV * f;
      const uSnap = u >= uHi ? wM1 : u <= epsU ? 0 : u;
      const vSnap = v >= vHi ? hM1 : v <= epsV ? 0 : v;
      const x0 = uSnap | 0, y0 = vSnap | 0;
      const x1 = x0 < wM1 ? x0 + 1 : wM1;
      const y1 = y0 < hM1 ? y0 + 1 : hM1;
      const fx = uSnap - x0, fy = vSnap - y0;
      const r0 = y0 * w, r1 = y1 * w;
      const v00 = data[r0 + x0], v10 = data[r0 + x1];
      const v01 = data[r1 + x0], v11 = data[r1 + x1];
      let gnd = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      if (!Number.isFinite(gnd)) {
        gnd = samplePartialBilinearOrNaN(false, 0, 0, 0, v00, v10, v01, v11, fx, fy, epsU, epsV);
        if (Number.isNaN(gnd)) continue;
      }
      hasSample = true;
      const val = aVal + dVal * f;
      const flightMsl = isRealTimeSurface ? gnd + val : val;
      const agl = isRealTimeSurface ? val : val - gnd;
      if (flightMsl < minMsl) minMsl = flightMsl;
      if (flightMsl > maxMsl) { maxMsl = flightMsl; maxMslStep = s; }
      if (agl < minAgl) { minAgl = agl; minAglStep = s; minAglMsl = flightMsl; minAglGnd = gnd; }
      if (agl > maxAgl) { maxAgl = agl; maxAglStep = s; maxAglMsl = flightMsl; }
    }
  } else {
    const nd = p.nd, ndF32 = p.ndF32, ndTol = p.ndTol;
    for (let s = 1; s < steps; s++) {
      const f = s * invSteps;
      const u = u0 + dU * f, v = v0 + dV * f;
      const uSnap = u >= uHi ? wM1 : u <= epsU ? 0 : u;
      const vSnap = v >= vHi ? hM1 : v <= epsV ? 0 : v;
      const x0 = uSnap | 0, y0 = vSnap | 0;
      const x1 = x0 < wM1 ? x0 + 1 : wM1;
      const y1 = y0 < hM1 ? y0 + 1 : hM1;
      const fx = uSnap - x0, fy = vSnap - y0;
      const r0 = y0 * w, r1 = y1 * w;
      const v00 = data[r0 + x0], v10 = data[r0 + x1];
      const v01 = data[r1 + x0], v11 = data[r1 + x1];
      let gnd: number;
      if (
        v00 !== ndF32 && v10 !== ndF32 && v01 !== ndF32 && v11 !== ndF32 &&
        Math.abs(v00 - nd) > ndTol && Math.abs(v10 - nd) > ndTol &&
        Math.abs(v01 - nd) > ndTol && Math.abs(v11 - nd) > ndTol
      ) {
        gnd = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
        if (!Number.isFinite(gnd)) gnd = samplePartialBilinearOrNaN(true, nd, ndF32, ndTol, v00, v10, v01, v11, fx, fy, epsU, epsV);
      } else {
        gnd = samplePartialBilinearOrNaN(true, nd, ndF32, ndTol, v00, v10, v01, v11, fx, fy, epsU, epsV);
      }
      if (Number.isNaN(gnd)) continue;
      hasSample = true;
      const val = aVal + dVal * f;
      const flightMsl = isRealTimeSurface ? gnd + val : val;
      const agl = isRealTimeSurface ? val : val - gnd;
      if (flightMsl < minMsl) minMsl = flightMsl;
      if (flightMsl > maxMsl) { maxMsl = flightMsl; maxMslStep = s; }
      if (agl < minAgl) { minAgl = agl; minAglStep = s; minAglMsl = flightMsl; minAglGnd = gnd; }
      if (agl > maxAgl) { maxAgl = agl; maxAglStep = s; maxAglMsl = flightMsl; }
    }
  }

  out.hasSample = hasSample;
  out.minMsl = minMsl; out.maxMsl = maxMsl; out.maxMslStep = maxMslStep;
  out.minAgl = minAgl; out.minAglStep = minAglStep; out.minAglMsl = minAglMsl; out.minAglGnd = minAglGnd;
  out.maxAgl = maxAgl; out.maxAglStep = maxAglStep; out.maxAglMsl = maxAglMsl;
}

export function sampleElevation(grid: ElevationGrid | undefined, lng: number, lat: number): number | undefined {
  if (!grid || grid.width <= 0 || grid.height <= 0 || !Number.isFinite(lng) || !Number.isFinite(lat)) return undefined;
  const [minLng, minLat, maxLng, maxLat] = grid.bbox;
  if (
    !Number.isFinite(minLng) || !Number.isFinite(minLat) || !Number.isFinite(maxLng) || !Number.isFinite(maxLat) ||
    minLng > maxLng || minLat > maxLat || lat < minLat || lat > maxLat
  ) return undefined;
  let queryLng = lng;
  if (queryLng < minLng || queryLng > maxLng) {
    if (queryLng + 360 >= minLng && queryLng + 360 <= maxLng) queryLng += 360;
    else if (queryLng - 360 >= minLng && queryLng - 360 <= maxLng) queryLng -= 360;
    else return undefined;
  }

  const w = grid.width, wM1 = w - 1, hM1 = grid.height - 1;
  const epsU = Math.max(1e-12, wM1 * 1e-12), epsV = Math.max(1e-12, hM1 * 1e-12);
  const uRaw = maxLng === minLng || wM1 === 0 ? 0 : queryLng === maxLng ? wM1 : queryLng === minLng ? 0 : ((queryLng - minLng) / (maxLng - minLng)) * wM1;
  const vRaw = maxLat === minLat || hM1 === 0 ? 0 : lat === minLat ? hM1 : lat === maxLat ? 0 : ((maxLat - lat) / (maxLat - minLat)) * hM1;
  const u = uRaw >= wM1 - epsU ? wM1 : uRaw <= epsU ? 0 : uRaw;
  const v = vRaw >= hM1 - epsV ? hM1 : vRaw <= epsV ? 0 : vRaw;
  const x0 = u | 0, x1 = x0 < wM1 ? x0 + 1 : wM1;
  const y0 = v | 0, y1 = y0 < hM1 ? y0 + 1 : hM1;
  const fx = u - x0, fy = v - y0;

  const v00 = grid.data[y0 * w + x0], v10 = grid.data[y0 * w + x1];
  const v01 = grid.data[y1 * w + x0], v11 = grid.data[y1 * w + x1];
  const hasNoData = grid.noDataValue !== undefined && Number.isFinite(grid.noDataValue);
  if (!hasNoData) {
    const res = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    if (Number.isFinite(res)) return res;
    const p = samplePartialBilinearOrNaN(false, 0, 0, 0, v00, v10, v01, v11, fx, fy, epsU, epsV);
    return Number.isNaN(p) ? undefined : p;
  }
  const nd = grid.noDataValue!;
  const ndF32 = Math.fround(nd);
  const ndTol = Math.max(1e-4, Math.abs(nd) * 1e-6);
  if (
    v00 !== ndF32 && v10 !== ndF32 && v01 !== ndF32 && v11 !== ndF32 &&
    Math.abs(v00 - nd) > ndTol && Math.abs(v10 - nd) > ndTol &&
    Math.abs(v01 - nd) > ndTol && Math.abs(v11 - nd) > ndTol
  ) {
    const res = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    if (Number.isFinite(res)) return res;
  }
  const p = samplePartialBilinearOrNaN(true, nd, ndF32, ndTol, v00, v10, v01, v11, fx, fy, epsU, epsV);
  return Number.isNaN(p) ? undefined : p;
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
  ...wp,
  poiPoint: wp.poiPoint ? { ...wp.poiPoint } : undefined,
  actions: wp.actions.length === 0 ? [] : wp.actions.map((a) => ({ ...a })),
});

function enrichWaypointAltitudesInPlace(
  waypoints: Waypoint[], config: MissionGlobalConfig, takeoffEgm96: number, prepDem?: PreparedDemGrid | null,
): void {
  const hm = config.heightMode;
  for (let idx = 0; idx < waypoints.length; idx++) {
    const wp = waypoints[idx];
    const groundEgm96 = (prepDem ? samplePreparedDemEgm96(prepDem, wp.lng, wp.lat) : undefined) ?? (Number.isFinite(wp.groundAlt) ? wp.groundAlt : undefined);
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
  const prepDem = prepareDemGrid(elevationGrid);
  const takeoffEgm96 = resolveTakeoffEgm96(config.takeoffPoint, elevationGrid);
  const shouldDensify = Boolean(prepDem) && (config.heightMode === 'aboveGroundLevel' || config.heightMode === 'realTimeFollowSurface');
  if (!shouldDensify || !prepDem) {
    const out = cloneInputs ? waypoints.map(cloneWaypoint) : waypoints;
    enrichWaypointAltitudesInPlace(out, config, takeoffEgm96, prepDem);
    return { waypoints: out, origToNewIndex: null };
  }

  let remainingInsertBudget = Math.max(0, MAX_PLANNED_WAYPOINTS - waypoints.length);
  if (remainingInsertBudget === 0) {
    const out = cloneInputs ? waypoints.map(cloneWaypoint) : waypoints;
    enrichWaypointAltitudesInPlace(out, config, takeoffEgm96, prepDem);
    return { waypoints: out, origToNewIndex: null };
  }

  const baseSpacingM = Number.isFinite(config.terrainFollowSpacingM) && config.terrainFollowSpacingM! > 0
    ? Math.max(5, config.terrainFollowSpacingM!)
    : 25;
  let estInserts = 0, totalEligibleDist = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const curr = waypoints[i], next = waypoints[i + 1];
    if ((curr.passIndex ?? 0) !== (next.passIndex ?? 0)) continue;
    const d = haversineDistanceM(curr, next);
    if (d > baseSpacingM * 1.25) {
      estInserts += Math.min(200, Math.ceil(d / baseSpacingM)) - 1;
      totalEligibleDist += d;
    }
  }
  const spacingM = estInserts > remainingInsertBudget
    ? Math.max(baseSpacingM, totalEligibleDist / Math.max(1, remainingInsertBudget))
    : baseSpacingM;

  const densified: Waypoint[] = [];
  const origToNewIndex = new Array<number>(waypoints.length);
  const scratch: GeoPoint2D = { lng: 0, lat: 0 };

  for (let i = 0; i < waypoints.length; i++) {
    const curr = waypoints[i];
    origToNewIndex[i] = densified.length;
    densified.push(cloneInputs ? cloneWaypoint(curr) : curr);
    if (i === waypoints.length - 1 || remainingInsertBudget <= 0) continue;
    const next = waypoints[i + 1];
    if ((curr.passIndex ?? 0) !== (next.passIndex ?? 0)) continue;
    const segDist = haversineDistanceM(curr, next);
    if (segDist <= spacingM * 1.25) continue;

    const steps = Math.min(200, Math.ceil(segDist / spacingM)), brng = bearingDeg(curr, next);
    const gCurr = samplePreparedDemEgm96(prepDem, curr.lng, curr.lat) ?? takeoffEgm96;
    const gNext = samplePreparedDemEgm96(prepDem, next.lng, next.lat) ?? takeoffEgm96;
    for (let s = 1; s < steps && remainingInsertBudget > 0; s++) {
      const t = s / steps;
      destinationPointInto(curr.lng, curr.lat, segDist * t, brng, scratch);
      const gSample = samplePreparedDemEgm96(prepDem, scratch.lng, scratch.lat);
      if (gSample === undefined) continue;
      if (Math.abs(gSample - (gCurr + (gNext - gCurr) * t)) >= 0.5 || segDist > spacingM * 2) {
        remainingInsertBudget--;
        densified.push({
          id: `${curr.id}_tf_${s}`, index: densified.length, lng: scratch.lng, lat: scratch.lat,
          alt: curr.alt + (next.alt - curr.alt) * t, speedMs: curr.speedMs, useGlobalSpeed: curr.useGlobalSpeed,
          headingDeg: curr.headingDeg, headingMode: curr.headingMode, gimbalPitchDeg: curr.gimbalPitchDeg,
          gimbalYawDeg: curr.gimbalYawDeg, turnMode: curr.turnMode,
          turnDampingDistM: curr.turnDampingDistM,
          useStraightLine: curr.useStraightLine,
          poiPoint: curr.poiPoint ? { ...curr.poiPoint } : undefined,
          actions: [], passIndex: curr.passIndex, label: 'terrain-follow',
        });
      }
    }
  }
  enrichWaypointAltitudesInPlace(densified, config, takeoffEgm96, prepDem);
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
