import { Unzip, UnzipInflate, UnzipPassThrough, zipSync } from 'fflate';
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
const SIG_LOCAL = 0x04034b50, SIG_CD = 0x02014b50, SIG_EOCD = 0x06054b50;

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

function wrapUnzipErr(err: unknown, limits: SafeUnzipLimits, passthroughInvalid = false): never {
  if (err instanceof Error) {
    if (err.message.startsWith('KMZ archive rejected:') || (passthroughInvalid && err.message.startsWith('Invalid KMZ archive:'))) {
      throw err;
    }
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw errUncompLimit(limits);
    throw new Error(`Failed to unzip KMZ archive: ${err.message}`);
  }
  throw new Error(`Failed to unzip KMZ archive: ${String(err)}`);
}

/**
 * Hardened KMZ unzipper enforcing strict compressed size, entry count, path traversal,
 * cumulative uncompressed bytes, and zip-bomb expansion ratio caps (C-01).
 */
export function fastSafeUnzipKmz(
  bytes: Uint8Array,
  validatePath: (rawName: string) => string,
  limits: SafeUnzipLimits,
): Record<string, Uint8Array> {
  if (bytes.byteLength === 0) throw new Error('Failed to unzip KMZ archive: empty buffer');
  if (bytes.byteLength > limits.maxCompressedBytes) {
    throw new Error(`KMZ archive exceeds maximum compressed size (${limits.maxCompressedBytes} bytes).`);
  }
  if (nodeZlib && bytes.byteLength >= 22) {
    const fast = tryNativeUnzipKmz(bytes, nodeZlib, validatePath, limits);
    if (fast !== null) return fast;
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

  let eocdOff = -1;
  for (let pos = totalLen - 22, min = Math.max(0, totalLen - 65557); pos >= min; pos--) {
    if (view.getUint32(pos, true) === SIG_EOCD && pos + 22 + view.getUint16(pos + 20, true) === totalLen) {
      eocdOff = pos;
      break;
    }
  }
  if (eocdOff === -1) return null;

  const entryCount = view.getUint16(eocdOff + 10, true);
  const cdSize = view.getUint32(eocdOff + 12, true);
  const cdOffset = view.getUint32(eocdOff + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;
  assertEntryMeta(entryCount, limits);
  if (cdOffset + cdSize > eocdOff) return null;

  const entries: Record<string, Uint8Array> = Object.create(null);
  let totalUncomp = 0;
  for (let i = 0, cd = cdOffset; i < entryCount; i++) {
    if (cd + 46 > eocdOff || view.getUint32(cd, true) !== SIG_CD) return null;
    const method = view.getUint16(cd + 10, true);
    if ((view.getUint16(cd + 8, true) & 1) !== 0 || (method !== 0 && method !== 8)) return null;

    const crc = view.getUint32(cd + 16, true), compSize = view.getUint32(cd + 20, true), uncompSize = view.getUint32(cd + 24, true);
    const nameLen = view.getUint16(cd + 28, true), localOff = view.getUint32(cd + 42, true);
    const recLen = 46 + nameLen + view.getUint16(cd + 30, true) + view.getUint16(cd + 32, true);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff || cd + recLen > eocdOff) return null;

    const safeName = validatePath(utf8Decoder.decode(bytes.subarray(cd + 46, cd + 46 + nameLen)));
    cd += recLen;
    if (safeName.endsWith('/')) continue;
    assertEntryMeta(i + 1, limits, safeName, uncompSize);

    if (localOff + 30 > totalLen || view.getUint32(localOff, true) !== SIG_LOCAL) return null;
    const dataStart = localOff + 30 + view.getUint16(localOff + 26, true) + view.getUint16(localOff + 28, true);
    if (dataStart + compSize > totalLen) return null;

    const compSlice = bytes.subarray(dataStart, dataStart + compSize);
    const remaining = limits.maxUncompressedBytes - totalUncomp;
    if (remaining < 0) throw errUncompLimit(limits);

    let out: Uint8Array;
    if (method === 0) {
      if (compSlice.byteLength > remaining) throw errUncompLimit(limits);
      out = compSlice.slice();
    } else {
      try {
        const inf = zlib.inflateRawSync(compSlice, { maxOutputLength: Math.max(1, remaining) });
        out = new Uint8Array(inf.buffer, inf.byteOffset, inf.byteLength);
        if (out.byteLength > remaining) throw errUncompLimit(limits);
      } catch (err) {
        wrapUnzipErr(err, limits);
      }
    }

    totalUncomp += out.byteLength;
    assertLimits(totalUncomp, totalLen, limits);
    if ((zlib.crc32(out) >>> 0) !== crc) throw new Error(`Failed to unzip KMZ archive: CRC-32 mismatch in "${safeName}"`);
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
  let entryCount = 0, totalUncomp = 0;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  unzip.onfile = (file) => {
    assertEntryMeta(++entryCount, limits);
    const safeName = validatePath(file.name);
    if (safeName.endsWith('/')) return;
    if (typeof file.originalSize === 'number') assertEntryMeta(entryCount, limits, safeName, file.originalSize);

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    file.ondata = (err, chunk, final) => {
      if (err) throw new Error(`Failed to decompress KMZ entry "${safeName}": ${err.message}`);
      fileBytes += chunk.byteLength;
      totalUncomp += chunk.byteLength;
      assertLimits(totalUncomp, bytes.byteLength, limits);

      if (chunk.byteLength > 0) chunks.push(chunk);
      if (!final) return;
      if (chunks.length <= 1) {
        entries[safeName] = chunks[0] ?? new Uint8Array(0);
      } else {
        const merged = new Uint8Array(fileBytes);
        for (let off = 0, i = 0; i < chunks.length; i++) { merged.set(chunks[i], off); off += chunks[i].byteLength; }
        entries[safeName] = merged;
      }
    };
    file.start();
  };

  try { unzip.push(bytes, true); } catch (err) { wrapUnzipErr(err, limits, true); }
  return entries;
}
