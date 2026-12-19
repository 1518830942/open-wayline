/** Lightweight zero-dependency HTTP body readers, multipart KMZ extractor, CORS & JSON helpers. */

import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = 'HttpError';
  }
}

export const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

const EXPOSE_HEADERS =
  'Content-Disposition, X-OpenWayline-Waypoints, X-OpenWayline-Safety-Passed, X-OpenWayline-Dji-Compliant, X-OpenWayline-Dji-Score';
const HEADER_SEP = Buffer.from('\r\n\r\n', 'latin1');
const HEADER_SEP_LF = Buffer.from('\n\n', 'latin1');
const toU8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, corsOrigin = '*'): void {
  const trimmed = corsOrigin.trim();
  if (trimmed === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*'); // Literal "*" (never reflects untrusted Origin)
  } else {
    res.setHeader('Vary', 'Origin');
    const allowed = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const matched = reqOrigin && allowed.includes(reqOrigin) ? reqOrigin : allowed.length === 1 ? allowed[0] : '';
    if (matched) res.setHeader('Access-Control-Allow-Origin', matched);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
}

export function sendJsonBuffer(res: ServerResponse, statusCode: number, body: Buffer): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.byteLength));
  if (res.req?.method?.toUpperCase() === 'HEAD') res.end();
  else res.end(body);
}

export function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  sendJsonBuffer(res, statusCode, Buffer.from(JSON.stringify(payload), 'utf8'));
}

export function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpError) {
    if (err.statusCode === 413) res.setHeader('Connection', 'close');
    return sendJson(res, err.statusCode, {
      error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
    });
  }
  sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.' } });
}

export async function readRawBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
  const rawLen = req.headers['content-length'];
  if (rawLen !== undefined) {
    const declared = Number(Array.isArray(rawLen) ? rawLen[0] : rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `Request Content-Length (${declared} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds maximum allowed size of ${maxBytes} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonBody<T = unknown>(req: IncomingMessage, maxBytes = DEFAULT_MAX_JSON_BODY_BYTES): Promise<T> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.byteLength === 0) throw new HttpError(400, 'EMPTY_BODY', 'Expected a JSON request body.');
  try { return JSON.parse(raw.toString('utf8')) as T; } catch (err) {
    throw new HttpError(400, 'INVALID_JSON', `Malformed JSON body: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface ExtractedKmzUpload { kmzBytes: Uint8Array; extraJson?: Record<string, unknown>; }

export async function readKmzUpload(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<ExtractedKmzUpload> {
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  const raw = await readRawBody(req, maxBytes);
  if (raw.byteLength === 0) throw new HttpError(400, 'EMPTY_KMZ', 'KMZ upload body is empty.');

  if (ct.includes('application/json')) {
    let parsed: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(raw.toString('utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
      parsed = v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'INVALID_JSON', 'Malformed JSON body for KMZ upload.'); }
    const rawB64 = typeof parsed.kmzBase64 === 'string' ? parsed.kmzBase64.trim() : '';
    if (!rawB64) {
      throw new HttpError(400, 'MISSING_KMZ_BASE64', 'JSON KMZ upload must include a non-empty base64 string field `kmzBase64`.');
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(rawB64)) {
      throw new HttpError(400, 'INVALID_KMZ_BASE64', 'Invalid base64 characters in `kmzBase64`.');
    }
    const compactB64 = rawB64.replace(/\s+/g, '');
    if (compactB64.length === 0 || compactB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compactB64)) {
      throw new HttpError(400, 'INVALID_KMZ_BASE64', 'Malformed base64 encoding in `kmzBase64`.');
    }
    const decoded = Buffer.from(compactB64, 'base64');
    if (decoded.byteLength === 0) throw new HttpError(400, 'INVALID_KMZ_BASE64', 'Decoded `kmzBase64` payload is empty.');
    return { kmzBytes: toU8(decoded), extraJson: parsed };
  }

  if (ct.includes('multipart/form-data')) {
    const boundary = parseHeaderParams(req.headers['content-type'] ?? '').get('boundary') ?? '';
    if (!boundary.trim() || /[\r\n]/.test(boundary)) {
      throw new HttpError(400, 'INVALID_MULTIPART', 'Missing or empty multipart boundary parameter.');
    }
    const fileBuf = extractMultipartFileBytes(raw, boundary);
    if (!fileBuf || fileBuf.byteLength === 0) throw new HttpError(400, 'MISSING_MULTIPART_FILE', 'No file part found in multipart/form-data upload.');
    return { kmzBytes: toU8(fileBuf) };
  }

  return { kmzBytes: toU8(raw) };
}

/** Linear O(n) quote-aware RFC 9110 / RFC 2045 parameter scanner for Content-Type & Content-Disposition. */
function parseHeaderParams(header: string): Map<string, string> {
  const params = new Map<string, string>();
  const len = header.length;
  let i = header.indexOf(';');
  if (i === -1) return params;

  while (i < len) {
    while (i < len && (header.charCodeAt(i) === 59 || header.charCodeAt(i) === 32 || header.charCodeAt(i) === 9)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && header.charCodeAt(i) !== 61 && header.charCodeAt(i) !== 59) i++;
    const name = header.slice(nameStart, i).trim().toLowerCase();
    if (i >= len || header.charCodeAt(i) === 59) continue;
    i++; // skip '='
    while (i < len && (header.charCodeAt(i) === 32 || header.charCodeAt(i) === 9)) i++;

    let value = '';
    if (i < len && header.charCodeAt(i) === 34) {
      i++; // skip opening '"'
      let chunkStart = i;
      let buf = '';
      let closed = false;
      while (i < len) {
        const ch = header.charCodeAt(i);
        if (ch === 92 && i + 1 < len) {
          buf += header.slice(chunkStart, i) + header[i + 1]!;
          i += 2;
          chunkStart = i;
        } else if (ch === 34) {
          buf += header.slice(chunkStart, i);
          i++;
          closed = true;
          break;
        } else {
          i++;
        }
      }
      if (!closed) break;
      value = buf;
      while (i < len && header.charCodeAt(i) !== 59) i++;
    } else {
      const valStart = i;
      while (i < len && header.charCodeAt(i) !== 59) i++;
      value = header.slice(valStart, i).trim();
    }
    if (name && !params.has(name)) params.set(name, value);
  }
  return params;
}

interface FramedBoundary { pos: number; lineBreakBefore: number; isClose: boolean; headersStart: number; }

function matchBoundaryAt(body: Buffer, pos: number, lineBreakBefore: number, delimLen: number): { found: FramedBoundary | null; resumeFrom: number } {
  const len = body.byteLength;
  const after = pos + delimLen;
  if (after + 1 < len && body[after] === 0x2d && body[after + 1] === 0x2d) {
    let p = after + 2;
    while (p < len && (body[p] === 0x20 || body[p] === 0x09)) p++;
    if (p === len || body[p] === 0x0a || (p + 1 < len && body[p] === 0x0d && body[p + 1] === 0x0a)) {
      return { found: { pos, lineBreakBefore, isClose: true, headersStart: p }, resumeFrom: p };
    }
    return { found: null, resumeFrom: p + 1 };
  }

  let p = after;
  while (p < len && (body[p] === 0x20 || body[p] === 0x09)) p++;
  if (p + 1 < len && body[p] === 0x0d && body[p + 1] === 0x0a) {
    return { found: { pos, lineBreakBefore, isClose: false, headersStart: p + 2 }, resumeFrom: p + 2 };
  }
  if (p < len && body[p] === 0x0a) {
    return { found: { pos, lineBreakBefore, isClose: false, headersStart: p + 1 }, resumeFrom: p + 1 };
  }
  return { found: null, resumeFrom: p + 1 };
}

function findFramedBoundary(
  body: Buffer,
  delim: Buffer,
  lfDelim: Buffer,
  from: number,
  allowOffsetZero: boolean,
): FramedBoundary | null {
  const len = body.byteLength;
  const delimLen = delim.byteLength;
  let searchFrom = from > 0 ? from - 1 : 0;

  if (allowOffsetZero && from === 0 && len >= delimLen && body.compare(delim, 0, delimLen, 0, delimLen) === 0) {
    const res = matchBoundaryAt(body, 0, 0, delimLen);
    if (res.found) return res.found;
    searchFrom = res.resumeFrom;
  }

  const lfDelimLen = lfDelim.byteLength;
  while (searchFrom <= len - lfDelimLen) {
    const nlPos = body.indexOf(lfDelim, searchFrom);
    if (nlPos === -1) return null;
    const lineBreakBefore = nlPos >= 1 && body[nlPos - 1] === 0x0d ? 2 : 1;
    const res = matchBoundaryAt(body, nlPos + 1, lineBreakBefore, delimLen);
    if (res.found) return res.found;
    searchFrom = res.resumeFrom;
  }
  return null;
}

/** Pure-Buffer RFC 7578 / RFC 2046 multipart binary file extractor (preserves bit-exact ZIP/KMZ bytes). */
function extractMultipartFileBytes(body: Buffer, boundary: string): Buffer | null {
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  const lfDelim = Buffer.from(`\n--${boundary}`, 'latin1');
  let cur = findFramedBoundary(body, delim, lfDelim, 0, true);
  let bestPart: Buffer | null = null, bestRank = 0;

  while (cur && !cur.isClose) {
    const next = findFramedBoundary(body, delim, lfDelim, cur.headersStart, false);
    if (!next) break;
    const end = next.pos - next.lineBreakBefore;
    if (end <= cur.headersStart) {
      cur = next;
      continue;
    }
    const partSlice = body.subarray(cur.headersStart, end);
    const relCrlf = partSlice.indexOf(HEADER_SEP);
    const lfLimit = relCrlf !== -1 ? relCrlf : partSlice.length;
    const relLf = partSlice.subarray(0, lfLimit).indexOf(HEADER_SEP_LF);
    const relEnd = relLf !== -1 ? relLf : relCrlf;
    const sepLen = relLf !== -1 ? 2 : 4;

    if (relEnd !== -1 && relEnd + sepLen < partSlice.length) {
      const part = partSlice.subarray(relEnd + sepLen);
      const disp = partSlice.subarray(0, relEnd).toString('latin1').split(/\r?\n/).find((l) => /^content-disposition\s*:/i.test(l)) ?? '';
      const dp = parseHeaderParams(disp);
      const partName = (dp.get('name') ?? '').toLowerCase();
      const prefName = partName === 'file' || partName === 'kmz';
      const kmzFile = (dp.get('filename') ?? '').toLowerCase().endsWith('.kmz')
        || (dp.get('filename*') ?? '').toLowerCase().endsWith('.kmz');
      const anyFile = kmzFile || dp.has('filename') || dp.has('filename*');
      const rank = prefName && kmzFile ? 5 : kmzFile ? 4 : prefName ? 3 : anyFile ? 2 : 1;
      if (rank > bestRank) {
        bestPart = part;
        bestRank = rank;
        if (bestRank === 5) return bestPart;
      }
    }
    cur = next;
  }
  return bestPart;
}

const isFilenameTrimChar = (c: number): boolean => c === 46 || c === 95 || c === 45; // . _ -

function cleanFilenameStem(raw: string): string {
  const normalized = raw.replace(/[^\w\-.]+/g, '_');
  let start = 0, end = normalized.length;
  while (start < end && isFilenameTrimChar(normalized.charCodeAt(start))) start++;
  while (end > start && isFilenameTrimChar(normalized.charCodeAt(end - 1))) end--;
  return normalized.slice(start, Math.min(end, start + 80));
}

export function sanitizeDownloadFilename(name: string, fallback = 'wayline'): string {
  const base = cleanFilenameStem(typeof name === 'string' ? name : '')
    || cleanFilenameStem(typeof fallback === 'string' ? fallback : '')
    || 'wayline';
  return base.toLowerCase().endsWith('.kmz') ? base : `${base}.kmz`;
}
