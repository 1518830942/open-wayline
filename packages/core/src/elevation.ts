import { fromArrayBuffer } from 'geotiff';
import {
  bearingDeg,
  destinationPointInto,
  getEgm96UndulationM,
  haversineDistanceM,
  resolveEgm96AltScalar,
} from './geodesy.js';
import type {
  ElevationGrid,
  GeoPoint2D,
  MissionGlobalConfig,
  Waypoint,
} from './types.js';

/** Maximum GeoTIFF raster pixels allowed (64M pixels ≈ 256 MiB Float32) to prevent OOM DoS */
export const MAX_GEOTIFF_PIXELS = 64_000_000;

class GeoTiffLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeoTiffLimitError';
  }
}

function flipRowsInPlace(data: Float32Array, width: number, height: number): void {
  const half = Math.floor(height / 2);
  for (let r = 0; r < half; r++) {
    const topOff = r * width;
    const botOff = (height - 1 - r) * width;
    for (let c = 0; c < width; c++) {
      const tmp = data[topOff + c];
      data[topOff + c] = data[botOff + c];
      data[botOff + c] = tmp;
    }
  }
}

function flipColsInPlace(data: Float32Array, width: number, height: number): void {
  const half = Math.floor(width / 2);
  for (let r = 0; r < height; r++) {
    const rowOff = r * width;
    for (let c = 0; c < half; c++) {
      const tmp = data[rowOff + c];
      data[rowOff + c] = data[rowOff + width - 1 - c];
      data[rowOff + width - 1 - c] = tmp;
    }
  }
}

/**
 * Parses a GeoTIFF DEM/DSM file into a canonical ElevationGrid.
 * Uses the MIT-licensed `geotiff` library first, with a clean-room raw TIFF
 * fallback for uncompressed Float32 / Int16 / UInt16 GeoTIFFs.
 */
export async function parseGeoTiffDem(
  input: ArrayBuffer | Uint8Array,
  sourceName = 'dem.tif',
): Promise<ElevationGrid> {
  const arrayBuffer: ArrayBuffer =
    input instanceof ArrayBuffer
      ? input
      : (input.buffer.slice(
          input.byteOffset,
          input.byteOffset + input.byteLength,
        ) as ArrayBuffer);

  try {
    const tiff = await fromArrayBuffer(arrayBuffer);
    const image = await tiff.getImage();
    const width = image.getWidth();
    const height = image.getHeight();
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new GeoTiffLimitError('Invalid GeoTIFF: non-positive image dimensions');
    }
    if (width * height > MAX_GEOTIFF_PIXELS) {
      throw new GeoTiffLimitError(
        `GeoTIFF raster dimensions (${width}x${height} = ${width * height} pixels) exceed limit of ${MAX_GEOTIFF_PIXELS} pixels`,
      );
    }

    const bboxRaw = image.getBoundingBox();
    if (!bboxRaw || bboxRaw.length < 4 || bboxRaw.some((v) => !Number.isFinite(v))) {
      throw new Error('Invalid GeoTIFF: missing or non-finite bounding box');
    }

    const rasters = await image.readRasters({ samples: [0] });
    const band0 = Array.isArray(rasters) ? rasters[0] : rasters;
    const rawArr = band0 as ArrayLike<number>;

    const data = new Float32Array(width * height);
    for (let i = 0; i < data.length; i++) {
      data[i] = Number(rawArr[i] ?? NaN);
    }

    let [minLng, minLat, maxLng, maxLat] = [
      bboxRaw[0],
      bboxRaw[1],
      bboxRaw[2],
      bboxRaw[3],
    ];

    // Check pixel scale orientation (negative Y resolution means north-up in geotiff.js,
    // while positive Y resolution means south-up and requires vertical row flip)
    let resX = 0;
    let resY = 0;
    try {
      const res = image.getResolution();
      resX = res[0];
      resY = res[1];
    } catch {
      // ignore if resolution unavailable
    }

    if (minLng > maxLng) {
      [minLng, maxLng] = [maxLng, minLng];
      flipColsInPlace(data, width, height);
    } else if (resX < 0) {
      flipColsInPlace(data, width, height);
    }

    if (minLat > maxLat) {
      [minLat, maxLat] = [maxLat, minLat];
      flipRowsInPlace(data, width, height);
    } else if (resY > 0) {
      // geotiff.js negates ModelPixelScale[1] by default, so resY > 0 implies ModelPixelScale[1] < 0 (south-up)
      flipRowsInPlace(data, width, height);
    }

    const noDataVal = image.getGDALNoData();
    return {
      width,
      height,
      bbox: [minLng, minLat, maxLng, maxLat],
      data,
      noDataValue:
        noDataVal !== null && noDataVal !== undefined && Number.isFinite(Number(noDataVal))
          ? Number(noDataVal)
          : undefined,
      verticalDatum: 'EGM96',
      sourceName,
    };
  } catch (err) {
    if (err instanceof GeoTiffLimitError) {
      throw err;
    }
    return parseRawGeoTiffFallback(arrayBuffer, sourceName);
  }
}

/**
 * Clean-room pure-JS Baseline TIFF/GeoTIFF parser fallback for uncompressed
 * single-band Float32, Int16, or UInt16 elevation rasters.
 */
export function parseRawGeoTiffFallback(
  buffer: ArrayBuffer,
  sourceName = 'dem.tif',
): ElevationGrid {
  const byteLength = buffer.byteLength;
  const ensureBounds = (offset: number, length: number, context: string): void => {
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > byteLength
    ) {
      throw new Error(
        `Invalid GeoTIFF: out-of-bounds ${context} (offset=${offset}, length=${length}, buffer=${byteLength})`,
      );
    }
  };

  ensureBounds(0, 8, 'TIFF header');
  const view = new DataView(buffer);

  const byteOrder = view.getUint16(0, false);
  const littleEndian = byteOrder === 0x4949; // 'II'
  if (!littleEndian && byteOrder !== 0x4d4d) {
    throw new Error('Invalid TIFF byte order marker');
  }
  const magic = view.getUint16(2, littleEndian);
  if (magic !== 42) {
    throw new Error(`Unsupported TIFF magic number: ${magic}`);
  }

  const ifdOffset = view.getUint32(4, littleEndian);
  ensureBounds(ifdOffset, 2, 'IFD entry count');
  const entryCount = view.getUint16(ifdOffset, littleEndian);
  if (entryCount > 2048) {
    throw new Error(`Invalid GeoTIFF: excessive IFD entry count (${entryCount})`);
  }
  ensureBounds(ifdOffset + 2, entryCount * 12, 'IFD entries');

  let width = 0;
  let height = 0;
  let bitsPerSample = 32;
  let compression = 1;
  let sampleFormat = 3; // 1=uint, 2=int, 3=float
  let stripOffsets: number[] = [];
  let stripByteCounts: number[] = [];
  let pixelScale: number[] = [];
  let tiepoints: number[] = [];
  let noDataValue: number | undefined;

  const readNumericArray = (
    type: number,
    count: number,
    valueOffsetField: number,
    tagName: string,
  ): number[] => {
    const typeSizes: Record<number, number> = {
      1: 1,
      2: 1,
      3: 2,
      4: 4,
      5: 8,
      6: 1,
      8: 2,
      9: 4,
      11: 4,
      12: 8,
    };
    const size = typeSizes[type];
    if (!size) {
      throw new Error(`Invalid GeoTIFF: unsupported TIFF tag type ${type} for ${tagName}`);
    }
    if (count > 1_000_000) {
      throw new Error(`Invalid GeoTIFF: excessive tag value count (${count}) for ${tagName}`);
    }
    const totalBytes = size * count;
    const dataOffset =
      totalBytes <= 4
        ? valueOffsetField
        : view.getUint32(valueOffsetField, littleEndian);
    ensureBounds(dataOffset, totalBytes, `tag ${tagName}`);

    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const off = dataOffset + i * size;
      switch (type) {
        case 3:
          out.push(view.getUint16(off, littleEndian));
          break;
        case 4:
          out.push(view.getUint32(off, littleEndian));
          break;
        case 8:
          out.push(view.getInt16(off, littleEndian));
          break;
        case 9:
          out.push(view.getInt32(off, littleEndian));
          break;
        case 11:
          out.push(view.getFloat32(off, littleEndian));
          break;
        case 12:
          out.push(view.getFloat64(off, littleEndian));
          break;
        default:
          out.push(view.getUint8(off));
          break;
      }
    }
    return out;
  };

  for (let i = 0; i < entryCount; i++) {
    const entryOffset = ifdOffset + 2 + i * 12;
    const tag = view.getUint16(entryOffset, littleEndian);
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const count = view.getUint32(entryOffset + 4, littleEndian);
    const valueOffsetField = entryOffset + 8;

    switch (tag) {
      case 256:
        width = readNumericArray(type, count, valueOffsetField, 'ImageWidth')[0];
        break;
      case 257:
        height = readNumericArray(type, count, valueOffsetField, 'ImageLength')[0];
        break;
      case 258:
        bitsPerSample = readNumericArray(type, count, valueOffsetField, 'BitsPerSample')[0];
        break;
      case 259:
        compression = readNumericArray(type, count, valueOffsetField, 'Compression')[0];
        break;
      case 273:
        stripOffsets = readNumericArray(type, count, valueOffsetField, 'StripOffsets');
        break;
      case 279:
        stripByteCounts = readNumericArray(type, count, valueOffsetField, 'StripByteCounts');
        break;
      case 339:
        sampleFormat = readNumericArray(type, count, valueOffsetField, 'SampleFormat')[0];
        break;
      case 33550: // ModelPixelScaleTag
        pixelScale = readNumericArray(type, count, valueOffsetField, 'ModelPixelScale');
        break;
      case 33922: // ModelTiepointTag
        tiepoints = readNumericArray(type, count, valueOffsetField, 'ModelTiepoint');
        break;
      case 42113: {
        // GDAL_NODATA ASCII string
        const bytes = readNumericArray(1, count, valueOffsetField, 'GDAL_NODATA');
        const text = String.fromCharCode(...bytes).replace(/\0+$/, '').trim();
        const parsed = Number(text);
        if (Number.isFinite(parsed)) noDataValue = parsed;
        break;
      }
    }
  }

  if (width <= 0 || height <= 0) {
    throw new Error('Invalid GeoTIFF: missing width/height tags');
  }
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > MAX_GEOTIFF_PIXELS) {
    throw new GeoTiffLimitError(
      `GeoTIFF raster dimensions (${width}x${height} = ${pixelCount} pixels) exceed limit of ${MAX_GEOTIFF_PIXELS} pixels`,
    );
  }
  if (compression !== 1) {
    throw new Error(`Unsupported raw TIFF compression code: ${compression}`);
  }
  if (bitsPerSample !== 16 && bitsPerSample !== 32) {
    throw new Error(`Unsupported GeoTIFF BitsPerSample: ${bitsPerSample}`);
  }
  if (pixelScale.length < 2 || tiepoints.length < 6) {
    throw new Error('Invalid GeoTIFF: missing ModelPixelScale/ModelTiepoint tags');
  }

  const scaleX = pixelScale[0];
  const scaleY = pixelScale[1];
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX === 0 || scaleY === 0) {
    throw new Error('Invalid GeoTIFF: zero or non-finite ModelPixelScale');
  }

  const bytesPerPixel = bitsPerSample / 8;
  // Uncompressed TIFF cannot legitimately declare more pixel bytes than exist in the buffer
  if (pixelCount * bytesPerPixel > byteLength) {
    throw new Error(
      `Invalid GeoTIFF: declared raster size (${pixelCount * bytesPerPixel} bytes) exceeds buffer size (${byteLength} bytes)`,
    );
  }
  if (stripOffsets.length === 0) {
    throw new Error('Invalid GeoTIFF: missing StripOffsets');
  }

  const rawLngA = tiepoints[3] - tiepoints[0] * scaleX;
  const rawLngB = rawLngA + width * scaleX;
  const rawLatA = tiepoints[4] + tiepoints[1] * scaleY;
  const rawLatB = rawLatA - height * scaleY;

  const minLng = Math.min(rawLngA, rawLngB);
  const maxLng = Math.max(rawLngA, rawLngB);
  const minLat = Math.min(rawLatA, rawLatB);
  const maxLat = Math.max(rawLatA, rawLatB);

  const data = new Float32Array(pixelCount);
  let pixelCursor = 0;

  for (let s = 0; s < stripOffsets.length; s++) {
    const start = stripOffsets[s];
    const remainingPixels = pixelCount - pixelCursor;
    if (remainingPixels <= 0) break;
    const rawStripBytes = stripByteCounts[s] ?? remainingPixels * bytesPerPixel;
    const pixelsInStrip = Math.min(
      Math.floor(rawStripBytes / bytesPerPixel),
      remainingPixels,
    );
    ensureBounds(start, pixelsInStrip * bytesPerPixel, `strip #${s}`);

    for (let p = 0; p < pixelsInStrip; p++) {
      const off = start + p * bytesPerPixel;
      let val: number;
      if (bitsPerSample === 32 && sampleFormat === 3) {
        val = view.getFloat32(off, littleEndian);
      } else if (bitsPerSample === 16 && sampleFormat === 2) {
        val = view.getInt16(off, littleEndian);
      } else if (bitsPerSample === 16) {
        val = view.getUint16(off, littleEndian);
      } else if (bitsPerSample === 32 && sampleFormat === 2) {
        val = view.getInt32(off, littleEndian);
      } else {
        throw new Error(
          `Unsupported GeoTIFF pixel format: ${bitsPerSample}-bit format=${sampleFormat}`,
        );
      }
      data[pixelCursor++] = val;
    }
  }

  // Normalize raster orientation so row 0 = maxLat (north) and col 0 = minLng (west)
  if (scaleY < 0) {
    flipRowsInPlace(data, width, height);
  }
  if (scaleX < 0) {
    flipColsInPlace(data, width, height);
  }

  return {
    width,
    height,
    bbox: [minLng, minLat, maxLng, maxLat],
    data,
    noDataValue,
    verticalDatum: 'EGM96',
    sourceName,
  };
}

/**
 * Encodes an ElevationGrid into a valid uncompressed Float32 GeoTIFF byte array,
 * preserving GDAL_NODATA (tag 42113) when `grid.noDataValue` is set.
 */
export function encodeRawGeoTiffDem(grid: ElevationGrid): Uint8Array {
  const { width, height, bbox, data } = grid;
  const [minLng, minLat, maxLng, maxLat] = bbox;
  const scaleX = (maxLng - minLng) / Math.max(1, width);
  const scaleY = (maxLat - minLat) / Math.max(1, height);

  const hasNoData =
    grid.noDataValue !== undefined && Number.isFinite(grid.noDataValue);
  const noDataBytes = hasNoData
    ? Array.from(`${grid.noDataValue}\0`).map((ch) => ch.charCodeAt(0) & 0x7f)
    : [];
  // Pad external ASCII storage to 4-byte boundary for neat alignment
  const noDataExternalBytes =
    hasNoData && noDataBytes.length > 4
      ? Math.ceil(noDataBytes.length / 4) * 4
      : 0;

  const numEntries = hasNoData ? 13 : 12;
  const headerSize = 8;
  const ifdOffset = headerSize;
  const ifdSize = 2 + numEntries * 12 + 4;
  const pixelScaleOffset = ifdOffset + ifdSize; // 3 * 8 = 24 bytes
  const tiepointOffset = pixelScaleOffset + 24; // 6 * 8 = 48 bytes
  const noDataOffset = tiepointOffset + 48;
  const pixelDataOffset = noDataOffset + noDataExternalBytes;
  const pixelByteCount = width * height * 4;
  const totalBytes = pixelDataOffset + pixelByteCount;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // Little-endian TIFF header ('II', 42, ifdOffset)
  view.setUint16(0, 0x4949, false);
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  let cursor = ifdOffset;
  view.setUint16(cursor, numEntries, true);
  cursor += 2;

  const writeEntry = (tag: number, type: number, count: number, valueOrOffset: number) => {
    view.setUint16(cursor, tag, true);
    view.setUint16(cursor + 2, type, true);
    view.setUint32(cursor + 4, count, true);
    if (type === 3 && count === 1) {
      view.setUint16(cursor + 8, valueOrOffset, true);
      view.setUint16(cursor + 10, 0, true);
    } else {
      view.setUint32(cursor + 8, valueOrOffset, true);
    }
    cursor += 12;
  };

  // Tags MUST be sorted in ascending tag order per TIFF 6.0 spec
  writeEntry(256, 4, 1, width); // ImageWidth
  writeEntry(257, 4, 1, height); // ImageLength
  writeEntry(258, 3, 1, 32); // BitsPerSample
  writeEntry(259, 3, 1, 1); // Compression = None
  writeEntry(262, 3, 1, 1); // PhotometricInterpretation = BlackIsZero
  writeEntry(273, 4, 1, pixelDataOffset); // StripOffsets
  writeEntry(277, 3, 1, 1); // SamplesPerPixel
  writeEntry(278, 4, 1, height); // RowsPerStrip
  writeEntry(279, 4, 1, pixelByteCount); // StripByteCounts
  writeEntry(339, 3, 1, 3); // SampleFormat = IEEE Float
  writeEntry(33550, 12, 3, pixelScaleOffset); // ModelPixelScaleTag
  writeEntry(33922, 12, 6, tiepointOffset); // ModelTiepointTag

  if (hasNoData) {
    view.setUint16(cursor, 42113, true); // GDAL_NODATA
    view.setUint16(cursor + 2, 2, true); // ASCII
    view.setUint32(cursor + 4, noDataBytes.length, true);
    if (noDataBytes.length <= 4) {
      for (let i = 0; i < 4; i++) {
        u8[cursor + 8 + i] = noDataBytes[i] ?? 0;
      }
    } else {
      view.setUint32(cursor + 8, noDataOffset, true);
      for (let i = 0; i < noDataBytes.length; i++) {
        u8[noDataOffset + i] = noDataBytes[i];
      }
    }
    cursor += 12;
  }

  // Next IFD offset = 0
  view.setUint32(cursor, 0, true);

  // ModelPixelScale: [scaleX, scaleY, 0]
  view.setFloat64(pixelScaleOffset, scaleX, true);
  view.setFloat64(pixelScaleOffset + 8, scaleY, true);
  view.setFloat64(pixelScaleOffset + 16, 0, true);

  // ModelTiepoint: [0, 0, 0, minLng, maxLat, 0]
  view.setFloat64(tiepointOffset, 0, true);
  view.setFloat64(tiepointOffset + 8, 0, true);
  view.setFloat64(tiepointOffset + 16, 0, true);
  view.setFloat64(tiepointOffset + 24, minLng, true);
  view.setFloat64(tiepointOffset + 32, maxLat, true);
  view.setFloat64(tiepointOffset + 40, 0, true);

  // Raster pixels
  for (let i = 0; i < width * height; i++) {
    view.setFloat32(pixelDataOffset + i * 4, data[i], true);
  }

  return u8;
}

/**
 * Samples terrain elevation in meters using bilinear interpolation.
 * Returns `undefined` when outside the DEM bounding box or at a NoData cell.
 */
export function sampleElevation(
  grid: ElevationGrid | undefined,
  lng: number,
  lat: number,
): number | undefined {
  if (
    !grid ||
    grid.width <= 0 ||
    grid.height <= 0 ||
    !Number.isFinite(lng) ||
    !Number.isFinite(lat)
  ) {
    return undefined;
  }
  const bbox = grid.bbox;
  const minLng = bbox[0];
  const minLat = bbox[1];
  const maxLng = bbox[2];
  const maxLat = bbox[3];
  if (
    !Number.isFinite(minLng) ||
    !Number.isFinite(minLat) ||
    !Number.isFinite(maxLng) ||
    !Number.isFinite(maxLat) ||
    minLng > maxLng ||
    minLat > maxLat
  ) {
    return undefined;
  }
  if (lng < minLng || lng > maxLng || lat < minLat || lat > maxLat) {
    return undefined;
  }

  const lngSpan = maxLng - minLng;
  const latSpan = maxLat - minLat;
  const u =
    lngSpan === 0 || grid.width === 1
      ? 0
      : ((lng - minLng) / lngSpan) * (grid.width - 1);
  const v =
    latSpan === 0 || grid.height === 1
      ? 0
      : ((maxLat - lat) / latSpan) * (grid.height - 1);

  const x0 = Math.max(0, Math.min(grid.width - 1, Math.floor(u)));
  const x1 = Math.min(grid.width - 1, x0 + 1);
  const y0 = Math.max(0, Math.min(grid.height - 1, Math.floor(v)));
  const y1 = Math.min(grid.height - 1, y0 + 1);

  const fx = u - x0;
  const fy = v - y0;

  const width = grid.width;
  const v00 = grid.data[y0 * width + x0];
  const v10 = grid.data[y0 * width + x1];
  const v01 = grid.data[y1 * width + x0];
  const v11 = grid.data[y1 * width + x1];

  const noData = grid.noDataValue;
  const hasNoData = noData !== undefined;
  const ok00 =
    Number.isFinite(v00) && (!hasNoData || Math.abs(v00 - noData) > 1e-4);
  const ok10 =
    Number.isFinite(v10) && (!hasNoData || Math.abs(v10 - noData) > 1e-4);
  const ok01 =
    Number.isFinite(v01) && (!hasNoData || Math.abs(v01 - noData) > 1e-4);
  const ok11 =
    Number.isFinite(v11) && (!hasNoData || Math.abs(v11 - noData) > 1e-4);

  if (ok00 && ok10 && ok01 && ok11) {
    const top = v00 * (1 - fx) + v10 * fx;
    const bot = v01 * (1 - fx) + v11 * fx;
    return top * (1 - fy) + bot * fy;
  }

  let wSum = 0;
  let vSum = 0;
  let firstVal: number | undefined;
  if (ok00) {
    const w = (1 - fx) * (1 - fy);
    wSum += w;
    vSum += v00 * w;
    firstVal = v00;
  }
  if (ok10) {
    const w = fx * (1 - fy);
    wSum += w;
    vSum += v10 * w;
    if (firstVal === undefined) firstVal = v10;
  }
  if (ok01) {
    const w = (1 - fx) * fy;
    wSum += w;
    vSum += v01 * w;
    if (firstVal === undefined) firstVal = v01;
  }
  if (ok11) {
    const w = fx * fy;
    wSum += w;
    vSum += v11 * w;
    if (firstVal === undefined) firstVal = v11;
  }
  if (firstVal === undefined) return undefined;
  return wSum <= 0 ? firstVal : vSum / wSum;
}

/**
 * Samples terrain elevation converted to EGM96 orthometric meters.
 */
export function sampleElevationEgm96(
  grid: ElevationGrid | undefined,
  lng: number,
  lat: number,
): number | undefined {
  const raw = sampleElevation(grid, lng, lat);
  if (raw === undefined) return undefined;
  if (grid?.verticalDatum === 'WGS84') {
    return raw - getEgm96UndulationM(lat, lng);
  }
  return raw;
}

/**
 * Generates a synthetic hill/ridge ElevationGrid around a geographic center
 * for offline demos and automated terrain-following verification.
 */
export function createSyntheticDemGrid(
  center: GeoPoint2D,
  options?: {
    spanDeg?: number;
    resolution?: number;
    baseElevationM?: number;
    hillHeightM?: number;
    sourceName?: string;
  },
): ElevationGrid {
  const span = options?.spanDeg ?? 0.02;
  const size = options?.resolution ?? 64;
  const base = options?.baseElevationM ?? 20;
  const hill = options?.hillHeightM ?? 45;

  const minLng = center.lng - span / 2;
  const maxLng = center.lng + span / 2;
  const minLat = center.lat - span / 2;
  const maxLat = center.lat + span / 2;
  const data = new Float32Array(size * size);

  for (let row = 0; row < size; row++) {
    const ny = row / Math.max(1, size - 1) - 0.5;
    for (let col = 0; col < size; col++) {
      const nx = col / Math.max(1, size - 1) - 0.5;
      const gaussianHill =
        hill * Math.exp(-((nx - 0.1) ** 2 + (ny + 0.05) ** 2) * 18);
      const ridge =
        hill * 0.35 * Math.sin(nx * Math.PI * 2) * Math.cos(ny * Math.PI);
      data[row * size + col] = base + gaussianHill + ridge;
    }
  }

  return {
    width: size,
    height: size,
    bbox: [minLng, minLat, maxLng, maxLat],
    data,
    verticalDatum: 'EGM96',
    sourceName: options?.sourceName ?? 'synthetic-dem.tif',
  };
}

export interface TerrainFollowResult {
  waypoints: Waypoint[];
  /** Maps each original input waypoint index -> its new index after terrain densification */
  origToNewIndex: number[];
}

function enrichWaypointAltitudesInPlace(
  waypoints: Waypoint[],
  config: MissionGlobalConfig,
  takeoffEgm96: number,
  elevationGrid?: ElevationGrid,
): void {
  const heightMode = config.heightMode;
  for (let idx = 0; idx < waypoints.length; idx++) {
    const wp = waypoints[idx];
    const groundEgm96 =
      sampleElevationEgm96(elevationGrid, wp.lng, wp.lat) ??
      (Number.isFinite(wp.groundAlt) ? wp.groundAlt : undefined);
    const geoidN = getEgm96UndulationM(wp.lat, wp.lng);
    const egm96AltM = resolveEgm96AltScalar(
      wp.alt,
      heightMode,
      takeoffEgm96,
      groundEgm96 ?? takeoffEgm96,
      geoidN,
    );
    const wgs84AltM = egm96AltM + geoidN;
    wp.index = idx;
    wp.groundAlt = groundEgm96;
    wp.egm96Alt = Number.isFinite(egm96AltM)
      ? Math.round(egm96AltM * 1000) / 1000
      : undefined;
    wp.ellipsoidAlt = Number.isFinite(wgs84AltM)
      ? Math.round(wgs84AltM * 1000) / 1000
      : undefined;
  }
}

function densifyTerrainWaypoints(
  waypoints: Waypoint[],
  spacingM: number,
  takeoffEgm96: number,
  elevationGrid: ElevationGrid,
  cloneInputs: boolean,
): { densified: Waypoint[]; origToNewIndex: number[] } {
  const n = waypoints.length;
  const densified: Waypoint[] = [];
  const origToNewIndex: number[] = new Array(n);
  const scratchPt: GeoPoint2D = { lng: 0, lat: 0 };

  for (let i = 0; i < n; i++) {
    const curr = waypoints[i];
    origToNewIndex[i] = densified.length;
    if (cloneInputs) {
      const srcActs = curr.actions;
      densified.push({
        ...curr,
        actions:
          srcActs.length === 0 ? [] : srcActs.map((a) => ({ ...a })),
      });
    } else {
      densified.push(curr);
    }

    if (i < n - 1) {
      const next = waypoints[i + 1];
      // Do not densify inter-pass transit legs across distinct sub-waylines/passes (C-13)
      if ((curr.passIndex ?? 0) !== (next.passIndex ?? 0)) {
        continue;
      }
      const segDist = haversineDistanceM(curr, next);
      if (segDist > spacingM * 1.25) {
        const steps = Math.min(200, Math.ceil(segDist / spacingM));
        const brng = bearingDeg(curr, next);
        const gCurr =
          sampleElevationEgm96(elevationGrid, curr.lng, curr.lat) ?? takeoffEgm96;
        const gNext =
          sampleElevationEgm96(elevationGrid, next.lng, next.lat) ?? takeoffEgm96;

        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          destinationPointInto(curr.lng, curr.lat, segDist * t, brng, scratchPt);
          const gSample = sampleElevationEgm96(
            elevationGrid,
            scratchPt.lng,
            scratchPt.lat,
          );
          if (gSample === undefined) continue;
          const linearGround = gCurr + (gNext - gCurr) * t;
          if (Math.abs(gSample - linearGround) >= 0.5 || segDist > spacingM * 2) {
            densified.push({
              id: `${curr.id}_tf_${s}`,
              index: densified.length,
              lng: scratchPt.lng,
              lat: scratchPt.lat,
              alt: curr.alt + (next.alt - curr.alt) * t,
              speedMs: curr.speedMs,
              useGlobalSpeed: curr.useGlobalSpeed,
              headingDeg: curr.headingDeg,
              headingMode: curr.headingMode,
              gimbalPitchDeg: curr.gimbalPitchDeg,
              gimbalYawDeg: curr.gimbalYawDeg,
              turnMode: curr.turnMode,
              actions: [],
              passIndex: curr.passIndex,
              label: 'terrain-follow',
            });
          }
        }
      }
    }
  }

  return { densified, origToNewIndex };
}

/**
 * Internal fast path for `planMission` where `waypoints` was freshly constructed
 * by a geometric planner and is not shared with caller input.
 * Avoids redundant waypoint/action re-cloning and returns `origToNewIndex: null`
 * whenever waypoint indices are unchanged (skipping downstream segment/trigger `.map()`).
 */
export function applyElevationForPlanner(
  waypoints: Waypoint[],
  config: MissionGlobalConfig,
  elevationGrid?: ElevationGrid,
): { waypoints: Waypoint[]; origToNewIndex: number[] | null } {
  if (waypoints.length === 0) return { waypoints, origToNewIndex: null };

  const takeoffGround = sampleElevationEgm96(
    elevationGrid,
    config.takeoffPoint.lng,
    config.takeoffPoint.lat,
  );
  const takeoffEgm96 =
    Number.isFinite(config.takeoffPoint.alt) && config.takeoffPoint.alt !== 0
      ? config.takeoffPoint.alt
      : (takeoffGround ?? 0);

  const shouldDensify =
    Boolean(elevationGrid) &&
    (config.heightMode === 'aboveGroundLevel' ||
      config.heightMode === 'realTimeFollowSurface');

  if (!shouldDensify || !elevationGrid) {
    enrichWaypointAltitudesInPlace(waypoints, config, takeoffEgm96, elevationGrid);
    return { waypoints, origToNewIndex: null };
  }

  const spacingM = Math.max(5, config.terrainFollowSpacingM ?? 25);
  const { densified, origToNewIndex } = densifyTerrainWaypoints(
    waypoints,
    spacingM,
    takeoffEgm96,
    elevationGrid,
    false,
  );
  enrichWaypointAltitudesInPlace(densified, config, takeoffEgm96, elevationGrid);
  return {
    waypoints: densified,
    origToNewIndex: densified.length === waypoints.length ? null : origToNewIndex,
  };
}

/**
 * Enriches waypoints with resolved ground, EGM96, and WGS84 ellipsoidal altitudes,
 * returning both the densified waypoints and an exact original->new index map so
 * segment spans and continuous actionTriggers remain 1:1 aligned.
 */
export function applyElevationAndTerrainFollowWithMap(
  waypoints: Waypoint[],
  config: MissionGlobalConfig,
  elevationGrid?: ElevationGrid,
): TerrainFollowResult {
  if (waypoints.length === 0) return { waypoints: [], origToNewIndex: [] };

  const takeoffGround = sampleElevationEgm96(
    elevationGrid,
    config.takeoffPoint.lng,
    config.takeoffPoint.lat,
  );
  const takeoffEgm96 =
    Number.isFinite(config.takeoffPoint.alt) && config.takeoffPoint.alt !== 0
      ? config.takeoffPoint.alt
      : (takeoffGround ?? 0);

  const shouldDensify =
    Boolean(elevationGrid) &&
    (config.heightMode === 'aboveGroundLevel' ||
      config.heightMode === 'realTimeFollowSurface');

  if (!shouldDensify || !elevationGrid) {
    const n = waypoints.length;
    const cloned = new Array<Waypoint>(n);
    const origToNewIndex = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const curr = waypoints[i];
      const srcActs = curr.actions;
      origToNewIndex[i] = i;
      cloned[i] = {
        ...curr,
        actions: srcActs.length === 0 ? [] : srcActs.map((a) => ({ ...a })),
      };
    }
    enrichWaypointAltitudesInPlace(cloned, config, takeoffEgm96, elevationGrid);
    return { waypoints: cloned, origToNewIndex };
  }

  const spacingM = Math.max(5, config.terrainFollowSpacingM ?? 25);
  const { densified, origToNewIndex } = densifyTerrainWaypoints(
    waypoints,
    spacingM,
    takeoffEgm96,
    elevationGrid,
    true,
  );
  enrichWaypointAltitudesInPlace(densified, config, takeoffEgm96, elevationGrid);
  return { waypoints: densified, origToNewIndex };
}

/**
 * Enriches waypoints with resolved ground, EGM96, and WGS84 ellipsoidal altitudes.
 * When heightMode is `aboveGroundLevel` or `realTimeFollowSurface` and a DEM is provided,
 * automatically densifies long intra-pass segments so the trajectory follows terrain relief.
 */
export function applyElevationAndTerrainFollow(
  waypoints: Waypoint[],
  config: MissionGlobalConfig,
  elevationGrid?: ElevationGrid,
): Waypoint[] {
  return applyElevationAndTerrainFollowWithMap(waypoints, config, elevationGrid).waypoints;
}
