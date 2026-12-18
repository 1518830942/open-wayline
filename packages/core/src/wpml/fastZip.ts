import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  zipSync,
} from 'fflate';
import { utf8Decoder, utf8Encoder } from './fastXml.js';

interface NodeZlibLike {
  deflateRawSync(
    buf: Uint8Array,
    options?: { level?: number },
  ): Uint8Array;
  inflateRawSync(
    buf: Uint8Array,
    options?: { maxOutputLength?: number },
  ): Uint8Array;
  crc32(data: Uint8Array): number;
}

function detectNodeZlib(): NodeZlibLike | null {
  const proc = (
    globalThis as unknown as {
      process?: { getBuiltinModule?: (id: string) => unknown };
    }
  ).process;
  if (!proc || typeof proc.getBuiltinModule !== 'function') {
    return null;
  }
  try {
    const mod = proc.getBuiltinModule('node:zlib') as Partial<NodeZlibLike> | undefined;
    if (
      mod &&
      typeof mod.deflateRawSync === 'function' &&
      typeof mod.inflateRawSync === 'function' &&
      typeof mod.crc32 === 'function'
    ) {
      return mod as NodeZlibLike;
    }
  } catch {
    // Fallback to pure-JS fflate in non-Node / restricted runtimes
  }
  return null;
}

const nodeZlib = detectNodeZlib();

/**
 * Packs a standard PKZIP `.kmz` archive (`DEFLATE` method 8, UTF-8 general-purpose flag).
 * Uses hardware-accelerated C `zlib` when available in Node.js (~15x faster on multi-MB XML),
 * and falls back seamlessly to pure-JS `fflate` in Browser and Web Worker runtimes.
 */
export function fastZipKmz(files: Record<string, Uint8Array>): Uint8Array {
  if (!nodeZlib) {
    // Profiled on repetitive WPML XML in Chrome V8: pure-JS fflate level 3 beats level 1
    // on both CPU time (~12% faster due to fewer literal bit-writer tokens) and KMZ size (~42% smaller).
    return zipSync(files, { level: 3 });
  }

  const names = Object.keys(files);
  interface PackedEntry {
    nameBytes: Uint8Array;
    compressed: Uint8Array;
    crc: number;
    uncompressedSize: number;
    localHeaderOffset: number;
  }

  const packed: PackedEntry[] = new Array(names.length);
  let localSectionBytes = 0;
  let centralDirBytes = 0;

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const raw = files[name];
    const nameBytes = utf8Encoder.encode(name);
    const crc = nodeZlib.crc32(raw) >>> 0;
    const compressed = nodeZlib.deflateRawSync(raw, { level: 1 });
    packed[i] = {
      nameBytes,
      compressed,
      crc,
      uncompressedSize: raw.byteLength,
      localHeaderOffset: localSectionBytes,
    };
    localSectionBytes += 30 + nameBytes.byteLength + compressed.byteLength;
    centralDirBytes += 46 + nameBytes.byteLength;
  }

  const totalBytes = localSectionBytes + centralDirBytes + 22;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // MS-DOS fixed valid date (1980-01-01 00:00:00 -> date 0x0021, time 0x0000), matching fflate
  const dosDateTime = 0x00210000;
  const utf8Flag = 0x0800;

  let cursor = 0;
  for (let i = 0; i < packed.length; i++) {
    const e = packed[i];
    const nLen = e.nameBytes.byteLength;
    const cLen = e.compressed.byteLength;

    view.setUint32(cursor, 0x04034b50, true); // Local file header signature
    view.setUint16(cursor + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(cursor + 6, utf8Flag, true); // General purpose bit flag (UTF-8)
    view.setUint16(cursor + 8, 8, true); // Compression method (8 = DEFLATE)
    view.setUint32(cursor + 10, dosDateTime, true); // Last mod time & date
    view.setUint32(cursor + 14, e.crc, true); // CRC-32
    view.setUint32(cursor + 18, cLen, true); // Compressed size
    view.setUint32(cursor + 22, e.uncompressedSize, true); // Uncompressed size
    view.setUint16(cursor + 26, nLen, true); // File name length
    view.setUint16(cursor + 28, 0, true); // Extra field length
    out.set(e.nameBytes, cursor + 30);
    out.set(e.compressed, cursor + 30 + nLen);
    cursor += 30 + nLen + cLen;
  }

  const cdStart = cursor;
  for (let i = 0; i < packed.length; i++) {
    const e = packed[i];
    const nLen = e.nameBytes.byteLength;
    const cLen = e.compressed.byteLength;

    view.setUint32(cursor, 0x02014b50, true); // Central directory file header signature
    view.setUint16(cursor + 4, 20, true); // Version made by
    view.setUint16(cursor + 6, 20, true); // Version needed to extract
    view.setUint16(cursor + 8, utf8Flag, true); // General purpose bit flag (UTF-8)
    view.setUint16(cursor + 10, 8, true); // Compression method (8 = DEFLATE)
    view.setUint32(cursor + 12, dosDateTime, true); // Last mod time & date
    view.setUint32(cursor + 16, e.crc, true); // CRC-32
    view.setUint32(cursor + 20, cLen, true); // Compressed size
    view.setUint32(cursor + 24, e.uncompressedSize, true); // Uncompressed size
    view.setUint16(cursor + 28, nLen, true); // File name length
    view.setUint16(cursor + 30, 0, true); // Extra field length
    view.setUint16(cursor + 32, 0, true); // File comment length
    view.setUint16(cursor + 34, 0, true); // Disk number start
    view.setUint16(cursor + 36, 0, true); // Internal file attributes
    view.setUint32(cursor + 38, 0, true); // External file attributes
    view.setUint32(cursor + 42, e.localHeaderOffset, true); // Relative offset of local header
    out.set(e.nameBytes, cursor + 46);
    cursor += 46 + nLen;
  }

  // End of Central Directory Record (EOCD)
  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 4, 0, true); // Number of this disk
  view.setUint16(cursor + 6, 0, true); // Disk with start of central directory
  view.setUint16(cursor + 8, packed.length, true); // Entries on this disk
  view.setUint16(cursor + 10, packed.length, true); // Total entries
  view.setUint32(cursor + 12, centralDirBytes, true); // Size of central directory
  view.setUint32(cursor + 16, cdStart, true); // Offset of start of central directory
  view.setUint16(cursor + 20, 0, true); // ZIP file comment length

  return out;
}

export interface SafeUnzipLimits {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxCompressionRatio: number;
}

/**
 * Hardened KMZ unzipper enforcing strict compressed size, entry count, path traversal,
 * cumulative uncompressed bytes, and zip-bomb expansion ratio caps (C-01).
 * Uses native `zlib.inflateRawSync` with C-level `maxOutputLength` cap when available,
 * falling back to streaming `fflate` `Unzip` in Browser/Worker or for streaming bit-3 archives.
 */
export function fastSafeUnzipKmz(
  bytes: Uint8Array,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> {
  if (bytes.byteLength === 0) {
    throw new Error('Failed to unzip KMZ archive: empty buffer');
  }
  if (bytes.byteLength > limits.maxCompressedBytes) {
    throw new Error(
      `KMZ archive exceeds maximum compressed size (${limits.maxCompressedBytes} bytes).`,
    );
  }

  if (nodeZlib && bytes.byteLength >= 22) {
    const fastResult = tryNativeUnzipKmz(bytes, nodeZlib, validatePath, limits);
    if (fastResult !== null) {
      return fastResult;
    }
  }

  return fflateStreamingUnzipKmz(bytes, validatePath, limits);
}

function tryNativeUnzipKmz(
  bytes: Uint8Array,
  zlib: NodeZlibLike,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> | null {
  const totalLen = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, totalLen);

  // Locate EOCD record (0x06054b50) near end of archive
  const minEocd = Math.max(0, totalLen - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = totalLen - 22; pos >= minEocd; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === totalLen) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    return null; // Let fflate produce canonical malformed-ZIP error or handle non-standard tail
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  // Defer ZIP64 markers to streaming fflate fallback
  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    return null;
  }
  if (entryCount > limits.maxEntries) {
    throw new Error(
      `KMZ archive rejected: exceeds maximum entry count (${limits.maxEntries}).`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    return null;
  }

  const entries: Record<string, Uint8Array> = Object.create(null);
  let totalUncompressedBytes = 0;
  let cdCursor = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (cdCursor + 46 > eocdOffset) return null;
    if (view.getUint32(cdCursor, true) !== 0x02014b50) return null;

    const flags = view.getUint16(cdCursor + 8, true);
    // Bit 0 = encrypted (unsupported); Bit 3 without known CD sizes handled carefully
    if ((flags & 0x0001) !== 0) return null;

    const method = view.getUint16(cdCursor + 10, true);
    if (method !== 0 && method !== 8) {
      return null;
    }

    const expectedCrc = view.getUint32(cdCursor + 16, true);
    const compSize = view.getUint32(cdCursor + 20, true);
    const uncompSize = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localOffset = view.getUint32(cdCursor + 42, true);

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      return null;
    }
    if (cdCursor + 46 + nameLen + extraLen + commentLen > eocdOffset) {
      return null;
    }

    const rawName = utf8Decoder.decode(
      bytes.subarray(cdCursor + 46, cdCursor + 46 + nameLen),
    );
    cdCursor += 46 + nameLen + extraLen + commentLen;

    const safeName = validatePath(rawName);
    if (safeName.endsWith('/')) {
      continue;
    }

    if (uncompSize > limits.maxUncompressedBytes) {
      throw new Error(
        `KMZ archive rejected: entry "${safeName}" exceeds uncompressed limit (${limits.maxUncompressedBytes} bytes).`,
      );
    }

    if (localOffset + 30 > totalLen) return null;
    if (view.getUint32(localOffset, true) !== 0x04034b50) return null;
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > totalLen) return null;

    const compSlice = bytes.subarray(dataStart, dataEnd);
    const remainingBudget =
      limits.maxUncompressedBytes - totalUncompressedBytes;
    if (remainingBudget < 0) {
      throw new Error(
        `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
      );
    }

    let out: Uint8Array;
    if (method === 0) {
      if (compSlice.byteLength > remainingBudget) {
        throw new Error(
          `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
        );
      }
      out = new Uint8Array(compSlice.byteLength);
      out.set(compSlice);
    } else {
      try {
        const inflated = zlib.inflateRawSync(compSlice, {
          maxOutputLength: Math.max(1, remainingBudget),
        });
        out = new Uint8Array(
          inflated.buffer,
          inflated.byteOffset,
          inflated.byteLength,
        );
        if (out.byteLength > remainingBudget) {
          throw new Error(
            `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
          );
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith('KMZ archive rejected:')
        ) {
          throw err;
        }
        const code = (err as { code?: string } | undefined)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(
            `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
          );
        }
        throw new Error(
          `Failed to unzip KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    totalUncompressedBytes += out.byteLength;
    if (totalUncompressedBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
      );
    }
    if (
      totalUncompressedBytes > 1024 * 1024 &&
      totalUncompressedBytes / Math.max(1, totalLen) >
        limits.maxCompressionRatio
    ) {
      throw new Error(
        'KMZ archive rejected: suspicious compression ratio (possible ZIP bomb).',
      );
    }

    const actualCrc = zlib.crc32(out) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `Failed to unzip KMZ archive: CRC-32 mismatch in "${safeName}"`,
      );
    }

    entries[safeName] = out;
  }

  return entries;
}

function fflateStreamingUnzipKmz(
  bytes: Uint8Array,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> {
  const entries: Record<string, Uint8Array> = Object.create(null);
  let entryCount = 0;
  let totalUncompressedBytes = 0;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  unzip.onfile = (file) => {
    entryCount += 1;
    if (entryCount > limits.maxEntries) {
      throw new Error(
        `KMZ archive rejected: exceeds maximum entry count (${limits.maxEntries}).`,
      );
    }

    const safeName = validatePath(file.name);
    if (safeName.endsWith('/')) {
      return;
    }

    if (
      typeof file.originalSize === 'number' &&
      file.originalSize > limits.maxUncompressedBytes
    ) {
      throw new Error(
        `KMZ archive rejected: entry "${safeName}" exceeds uncompressed limit (${limits.maxUncompressedBytes} bytes).`,
      );
    }

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    file.ondata = (err, chunk, final) => {
      if (err) {
        throw new Error(
          `Failed to decompress KMZ entry "${safeName}": ${err.message}`,
        );
      }
      fileBytes += chunk.byteLength;
      totalUncompressedBytes += chunk.byteLength;

      if (totalUncompressedBytes > limits.maxUncompressedBytes) {
        throw new Error(
          `KMZ archive rejected: uncompressed size exceeds limit (${limits.maxUncompressedBytes} bytes).`,
        );
      }
      if (
        totalUncompressedBytes > 1024 * 1024 &&
        totalUncompressedBytes / Math.max(1, bytes.byteLength) >
          limits.maxCompressionRatio
      ) {
        throw new Error(
          'KMZ archive rejected: suspicious compression ratio (possible ZIP bomb).',
        );
      }

      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
      if (final) {
        if (chunks.length === 1) {
          entries[safeName] = chunks[0];
        } else if (chunks.length === 0) {
          entries[safeName] = new Uint8Array(0);
        } else {
          const merged = new Uint8Array(fileBytes);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          entries[safeName] = merged;
        }
      }
    };

    file.start();
  };

  try {
    unzip.push(bytes, true);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('KMZ archive rejected:') ||
        err.message.startsWith('Invalid KMZ archive:'))
    ) {
      throw err;
    }
    throw new Error(
      `Failed to unzip KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return entries;
}
