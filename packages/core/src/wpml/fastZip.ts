import { Inflate, zipSync } from 'fflate';
import { utf8Decoder, utf8Encoder } from './fastXml.js';

interface NodeZlibLike {
  deflateRawSync(buf: Uint8Array, options?: { level?: number }): Uint8Array;
  inflateRawSync(buf: Uint8Array, options?: { maxOutputLength?: number }): Uint8Array;
  crc32(data: Uint8Array): number;
}

function detectNodeZlib(): NodeZlibLike | null {
  const getMod = (globalThis as unknown as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule;
  if (typeof getMod !== 'function') return null;
  try {
    const mod = getMod('node:zlib') as Partial<NodeZlibLike> | undefined;
    if (typeof mod?.deflateRawSync === 'function' && typeof mod.inflateRawSync === 'function' && typeof mod.crc32 === 'function') {
      return mod as NodeZlibLike;
    }
  } catch { /* Fallback to pure-JS fflate */ }
  return null;
}

const nodeZlib = detectNodeZlib();
const SIG_LOCAL = 0x04034b50, SIG_CD = 0x02014b50, SIG_EOCD = 0x06054b50, SIG_DD = 0x08074b50;
let crc32Table: Uint32Array | null = null;

function computeCrc32(data: Uint8Array): number {
  if (nodeZlib) return nodeZlib.crc32(data) >>> 0;
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crc32Table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function bytesEqualSlice(buf: Uint8Array, offA: number, offB: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (buf[offA + i] !== buf[offB + i]) return false;
  return true;
}

function assertUniqueLower(seenLower: Set<string>, safeName: string): string {
  const lower = safeName.toLowerCase();
  if (seenLower.has(lower)) throw new Error(`KMZ archive rejected: duplicate archive entry "${safeName}".`);
  seenLower.add(lower);
  return lower;
}

function writeZipCore(v: DataView, off: number, crc: number, cLen: number, uLen: number, nLen: number): void {
  v.setUint16(off, 20, true); v.setUint16(off + 2, 0x0800, true); v.setUint16(off + 4, 8, true);
  v.setUint32(off + 6, 0x00210000, true); // DOS 1980-01-01
  v.setUint32(off + 10, crc, true); v.setUint32(off + 14, cLen, true);
  v.setUint32(off + 18, uLen, true); v.setUint16(off + 22, nLen, true);
}

/**
 * Packs a standard PKZIP `.kmz` archive (`DEFLATE` method 8, UTF-8 flag).
 * Uses native Node `zlib` when available, falling back to `fflate` (`level: 3`) in browsers/workers.
 */
export function fastZipKmz(files: Record<string, Uint8Array>): Uint8Array {
  if (!nodeZlib) return zipSync(files, { level: 3 });

  const names = Object.keys(files);
  const packed: Array<{ name: Uint8Array; data: Uint8Array; crc: number; uLen: number; off: number }> = new Array(names.length);
  let localBytes = 0, cdBytes = 0;
  for (let i = 0; i < names.length; i++) {
    const raw = files[names[i]];
    const name = utf8Encoder.encode(names[i]);
    const data = nodeZlib.deflateRawSync(raw, { level: 1 });
    packed[i] = { name, data, crc: nodeZlib.crc32(raw) >>> 0, uLen: raw.byteLength, off: localBytes };
    localBytes += 30 + name.byteLength + data.byteLength;
    cdBytes += 46 + name.byteLength;
  }

  const out = new Uint8Array(localBytes + cdBytes + 22);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let cur = 0;
  for (const e of packed) {
    const nLen = e.name.byteLength;
    view.setUint32(cur, SIG_LOCAL, true);
    writeZipCore(view, cur + 4, e.crc, e.data.byteLength, e.uLen, nLen);
    out.set(e.name, cur + 30);
    out.set(e.data, cur + 30 + nLen);
    cur += 30 + nLen + e.data.byteLength;
  }
  const cdStart = cur;
  for (const e of packed) {
    const nLen = e.name.byteLength;
    view.setUint32(cur, SIG_CD, true);
    view.setUint16(cur + 4, 20, true);
    writeZipCore(view, cur + 6, e.crc, e.data.byteLength, e.uLen, nLen);
    view.setUint32(cur + 42, e.off, true);
    out.set(e.name, cur + 46);
    cur += 46 + nLen;
  }
  view.setUint32(cur, SIG_EOCD, true);
  view.setUint16(cur + 8, packed.length, true);
  view.setUint16(cur + 10, packed.length, true);
  view.setUint32(cur + 12, cdBytes, true);
  view.setUint32(cur + 16, cdStart, true);
  return out;
}

export interface SafeUnzipLimits {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxCompressionRatio: number;
}

const errUncompLimit = (l: SafeUnzipLimits) =>
  new Error(`KMZ archive rejected: uncompressed size exceeds limit (${l.maxUncompressedBytes} bytes).`);

function assertLimits(totalUncomp: number, compLen: number, l: SafeUnzipLimits): void {
  if (totalUncomp > l.maxUncompressedBytes) throw errUncompLimit(l);
  if (totalUncomp > 1024 * 1024 && totalUncomp / Math.max(1, compLen) > l.maxCompressionRatio) {
    throw new Error('KMZ archive rejected: suspicious compression ratio (possible ZIP bomb).');
  }
}

function assertEntryMeta(count: number, l: SafeUnzipLimits, safeName?: string, size?: number): void {
  if (count > l.maxEntries) throw new Error(`KMZ archive rejected: exceeds maximum entry count (${l.maxEntries}).`);
  if (safeName !== undefined && size !== undefined && size > l.maxUncompressedBytes) {
    throw new Error(`KMZ archive rejected: entry "${safeName}" exceeds uncompressed limit (${l.maxUncompressedBytes} bytes).`);
  }
}

function wrapUnzipErr(err: unknown, limits: SafeUnzipLimits): never {
  if (err instanceof Error) {
    if (err.message.startsWith('KMZ archive rejected:')) throw err;
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw errUncompLimit(limits);
    throw new Error(`Failed to unzip KMZ archive: ${err.message}`);
  }
  throw new Error(`Failed to unzip KMZ archive: ${String(err)}`);
}

interface ParsedZipEntry {
  safeName: string;
  isDir: boolean;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localOff: number;
  dataStart: number;
  lfhFlag: number;
}

/**
 * Fail-closed PKZIP structural validator shared by both native Node zlib and pure-JS fflate paths.
 * Enforces exact EOCD, non-ZIP64 bounds, encryption rejection, LFH-vs-CD parity (name, method,
 * CRC-32, sizes), GP Bit 3 Data Descriptor parity, empty directory entries, and 1-to-1 contiguous LFH coverage.
 */
function parseAndValidateZipLayout(
  bytes: Uint8Array,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): ParsedZipEntry[] {
  const totalLen = bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, totalLen);

  let eocdOff = -1;
  for (let pos = totalLen - 22, min = Math.max(0, totalLen - 65557); pos >= min; pos--) {
    if (view.getUint32(pos, true) === SIG_EOCD && pos + 22 + view.getUint16(pos + 20, true) === totalLen) {
      eocdOff = pos;
      break;
    }
  }
  if (eocdOff === -1) throw new Error('Failed to unzip KMZ archive: invalid or truncated ZIP archive.');

  const diskNum = view.getUint16(eocdOff + 4, true);
  const cdDisk = view.getUint16(eocdOff + 6, true);
  const diskEntries = view.getUint16(eocdOff + 8, true);
  const entryCount = view.getUint16(eocdOff + 10, true);
  const cdSize = view.getUint32(eocdOff + 12, true);
  const cdOffset = view.getUint32(eocdOff + 16, true);
  if (entryCount === 0xffff || diskEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('KMZ archive rejected: ZIP64 or sentinel EOCD headers are not supported.');
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== entryCount) {
    throw new Error('KMZ archive rejected: multi-disk ZIP archives are not supported.');
  }
  assertEntryMeta(entryCount, limits);
  if (cdOffset > eocdOff || cdSize > eocdOff - cdOffset || cdOffset + cdSize !== eocdOff) {
    throw new Error('Failed to unzip KMZ archive: Central Directory out of bounds or corrupt.');
  }

  const cdEnd = cdOffset + cdSize;
  const entries: ParsedZipEntry[] = new Array(entryCount);
  const seenLower = new Set<string>();
  let cd = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (cd + 46 > cdEnd || view.getUint32(cd, true) !== SIG_CD) {
      throw new Error('Failed to unzip KMZ archive: corrupt Central Directory entry.');
    }
    const cdFlag = view.getUint16(cd + 8, true);
    if ((cdFlag & 1) !== 0) throw new Error('KMZ archive rejected: encrypted ZIP entries are not supported.');
    const method = view.getUint16(cd + 10, true);
    if (method !== 0 && method !== 8) {
      throw new Error(`KMZ archive rejected: unsupported compression method (${method}).`);
    }
    const crc = view.getUint32(cd + 16, true);
    const compSize = view.getUint32(cd + 20, true);
    const uncompSize = view.getUint32(cd + 24, true);
    const nameLen = view.getUint16(cd + 28, true);
    const extraLen = view.getUint16(cd + 30, true);
    const commentLen = view.getUint16(cd + 32, true);
    const localOff = view.getUint32(cd + 42, true);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      throw new Error('KMZ archive rejected: ZIP64 entry headers are not supported.');
    }
    const recLen = 46 + nameLen + extraLen + commentLen;
    if (cd + recLen > cdEnd) throw new Error('Failed to unzip KMZ archive: truncated Central Directory entry.');

    const cdNameOff = cd + 46;
    const safeName = validatePath(utf8Decoder.decode(bytes.subarray(cdNameOff, cdNameOff + nameLen)));
    const isDir = safeName.endsWith('/');

    if (localOff + 30 > cdOffset) {
      throw new Error(`KMZ archive rejected: local file header out of bounds for "${safeName}".`);
    }
    if (view.getUint32(localOff, true) !== SIG_LOCAL) {
      throw new Error(`KMZ archive rejected: invalid local file header signature for "${safeName}".`);
    }
    const lfhFlag = view.getUint16(localOff + 6, true);
    if ((lfhFlag & 1) !== 0) throw new Error('KMZ archive rejected: encrypted ZIP entries are not supported.');
    if (view.getUint16(localOff + 8, true) !== method) {
      throw new Error(`KMZ archive rejected: local file header compression method mismatch for "${safeName}".`);
    }
    const lfhCrc = view.getUint32(localOff + 14, true);
    const lfhCompSize = view.getUint32(localOff + 18, true);
    const lfhUncompSize = view.getUint32(localOff + 22, true);
    const lfhNameLen = view.getUint16(localOff + 26, true);
    const lfhExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart > cdOffset || dataStart + compSize > cdOffset) {
      throw new Error(`KMZ archive rejected: entry payload out of bounds for "${safeName}".`);
    }
    if (lfhNameLen !== nameLen || !bytesEqualSlice(bytes, localOff + 30, cdNameOff, nameLen)) {
      validatePath(utf8Decoder.decode(bytes.subarray(localOff + 30, localOff + 30 + lfhNameLen)));
      throw new Error(`KMZ archive rejected: local file header filename mismatch for "${safeName}".`);
    }
    if (method === 0 && compSize !== uncompSize) {
      throw new Error(`KMZ archive rejected: stored entry size mismatch for "${safeName}".`);
    }
    if ((lfhFlag & 8) === 0) {
      if (lfhCrc !== crc) throw new Error(`Failed to unzip KMZ archive: CRC-32 mismatch in "${safeName}"`);
      if (lfhCompSize !== compSize || lfhUncompSize !== uncompSize) {
        throw new Error(`KMZ archive rejected: local file header size mismatch for "${safeName}".`);
      }
    } else if (
      (lfhCrc !== 0 && lfhCrc !== crc) ||
      (lfhCompSize !== 0 && lfhCompSize !== compSize) ||
      (lfhUncompSize !== 0 && lfhUncompSize !== uncompSize)
    ) {
      throw new Error(`KMZ archive rejected: inconsistent streaming local file header for "${safeName}".`);
    }

    if (isDir) {
      if (method !== 0 || compSize !== 0 || uncompSize !== 0 || crc !== 0) {
        throw new Error(`KMZ archive rejected: directory entry "${safeName}" must be empty.`);
      }
    } else {
      assertUniqueLower(seenLower, safeName);
      assertEntryMeta(i + 1, limits, safeName, uncompSize);
    }
    entries[i] = { safeName, isDir, method, crc, compSize, uncompSize, localOff, dataStart, lfhFlag };
    cd += recLen;
  }
  if (cd !== cdEnd) throw new Error('Failed to unzip KMZ archive: Central Directory size mismatch.');

  // Verify 1-to-1 contiguous LFH coverage against CD entries (zero hidden/shadowing LFHs or overlaps)
  if (entries.length === 0) {
    if (cdOffset !== 0) throw new Error('KMZ archive rejected: unlisted data before Central Directory.');
  } else {
    let byOff = entries;
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].localOff < entries[i - 1].localOff) {
        byOff = [...entries].sort((a, b) => a.localOff - b.localOff);
        break;
      }
    }
    if (byOff[0].localOff !== 0) {
      throw new Error('KMZ archive rejected: unlisted data or hidden local file header before first entry.');
    }
    for (let i = 0; i < byOff.length; i++) {
      const e = byOff[i];
      const payloadEnd = e.dataStart + e.compSize;
      const nextOff = i + 1 < byOff.length ? byOff[i + 1].localOff : cdOffset;
      if (nextOff < payloadEnd) {
        throw new Error('KMZ archive rejected: overlapping local file entries detected.');
      }
      if ((e.lfhFlag & 8) === 0) {
        if (nextOff !== payloadEnd) {
          throw new Error('KMZ archive rejected: unexpected gap or hidden local file header between ZIP entries.');
        }
      } else {
        const gap = nextOff - payloadEnd;
        const ddOk =
          (gap === 16 &&
            view.getUint32(payloadEnd, true) === SIG_DD &&
            view.getUint32(payloadEnd + 4, true) === e.crc &&
            view.getUint32(payloadEnd + 8, true) === e.compSize &&
            view.getUint32(payloadEnd + 12, true) === e.uncompSize) ||
          (gap === 12 &&
            view.getUint32(payloadEnd, true) === e.crc &&
            view.getUint32(payloadEnd + 4, true) === e.compSize &&
            view.getUint32(payloadEnd + 8, true) === e.uncompSize);
        if (!ddOk) {
          throw new Error(`KMZ archive rejected: invalid Data Descriptor or hidden local file header after "${e.safeName}".`);
        }
      }
    }
  }

  return entries;
}

const FFLATE_INFLATE_CHUNK = 4096;

/**
 * Hardened KMZ unzipper enforcing strict compressed size, entry count, path traversal,
 * cumulative uncompressed bytes, zip-bomb expansion ratio caps (C-01), and LFH/CD integrity.
 */
export function fastSafeUnzipKmz(
  bytes: Uint8Array,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> {
  if (bytes.byteLength === 0) throw new Error('Failed to unzip KMZ archive: empty buffer');
  if (bytes.byteLength < 22) throw new Error('Failed to unzip KMZ archive: invalid or truncated ZIP archive');
  if (bytes.byteLength > limits.maxCompressedBytes) {
    throw new Error(`KMZ archive exceeds maximum compressed size (${limits.maxCompressedBytes} bytes).`);
  }
  return extractEntriesFromLayout(bytes, parseAndValidateZipLayout(bytes, validatePath, limits), limits);
}

function inflateWithFflate(
  compSlice: Uint8Array,
  safeName: string,
  totalLen: number,
  startTotalUncomp: number,
  limits: SafeUnzipLimits,
): Uint8Array {
  if (compSlice.byteLength === 0) {
    throw new Error(`Failed to decompress KMZ entry "${safeName}": unexpected EOF`);
  }
  const chunks: Uint8Array[] = [];
  let fileBytes = 0;
  let runningTotal = startTotalUncomp;
  const inflater = new Inflate((chunk) => {
    fileBytes += chunk.byteLength;
    runningTotal += chunk.byteLength;
    assertLimits(runningTotal, totalLen, limits);
    if (chunk.byteLength > 0) chunks.push(chunk);
  });
  try {
    for (let off = 0; off < compSlice.byteLength; off += FFLATE_INFLATE_CHUNK) {
      const end = Math.min(compSlice.byteLength, off + FFLATE_INFLATE_CHUNK);
      inflater.push(compSlice.subarray(off, end), end === compSlice.byteLength);
    }
  } catch (err) {
    wrapUnzipErr(err, limits);
  }
  if (chunks.length <= 1) return chunks[0] ?? new Uint8Array(0);
  const merged = new Uint8Array(fileBytes);
  for (let off = 0, i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return merged;
}

function extractEntriesFromLayout(
  bytes: Uint8Array,
  entries: ParsedZipEntry[],
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> {
  const totalLen = bytes.byteLength;
  const outEntries: Record<string, Uint8Array> = Object.create(null);
  let totalUncomp = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.isDir) continue;
    const compSlice = bytes.subarray(e.dataStart, e.dataStart + e.compSize);
    const remaining = limits.maxUncompressedBytes - totalUncomp;
    if (remaining < 0) throw errUncompLimit(limits);

    let out: Uint8Array;
    if (e.method === 0) {
      if (compSlice.byteLength > remaining) throw errUncompLimit(limits);
      out = compSlice.slice();
    } else if (nodeZlib) {
      try {
        const inf = nodeZlib.inflateRawSync(compSlice, { maxOutputLength: Math.max(1, remaining) });
        out = new Uint8Array(inf.buffer, inf.byteOffset, inf.byteLength);
        if (out.byteLength > remaining) throw errUncompLimit(limits);
      } catch (err) {
        wrapUnzipErr(err, limits);
      }
    } else {
      out = inflateWithFflate(compSlice, e.safeName, totalLen, totalUncomp, limits);
    }

    totalUncomp += out.byteLength;
    assertLimits(totalUncomp, totalLen, limits);
    if (out.byteLength !== e.uncompSize) {
      throw new Error(`Failed to unzip KMZ archive: uncompressed size mismatch in "${e.safeName}"`);
    }
    if (computeCrc32(out) !== e.crc) {
      throw new Error(`Failed to unzip KMZ archive: CRC-32 mismatch in "${e.safeName}"`);
    }
    outEntries[e.safeName] = out;
  }
  return outEntries;
}
