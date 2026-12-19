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
const toU8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, corsOrigin = '*'): void {
  const trimmed = corsOrigin.trim();
  if (trimmed === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*'); // Literal "*" (never reflects untrusted Origin)
  } else {
    const allowed = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const matched = reqOrigin && allowed.includes(reqOrigin) ? reqOrigin : allowed.length === 1 ? allowed[0] : '';
    if (matched) {
      res.setHeader('Access-Control-Allow-Origin', matched);
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
}

export function sendJsonBuffer(res: ServerResponse, statusCode: number, body: Buffer): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(body.byteLength));
  res.end(body);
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
  sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Internal server error' } });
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
    if (typeof parsed.kmzBase64 !== 'string' || !parsed.kmzBase64.trim()) {
      throw new HttpError(400, 'MISSING_KMZ_BASE64', 'JSON KMZ upload must include a non-empty base64 string field `kmzBase64`.');
    }
    const decoded = Buffer.from(parsed.kmzBase64, 'base64');
    if (decoded.byteLength === 0) throw new HttpError(400, 'INVALID_KMZ_BASE64', 'Decoded `kmzBase64` payload is empty.');
    return { kmzBytes: toU8(decoded), extraJson: parsed };
  }

  if (ct.includes('multipart/form-data')) {
    const match = (req.headers['content-type'] ?? '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = match?.[1] ?? match?.[2];
    if (!boundary) throw new HttpError(400, 'INVALID_MULTIPART', 'Missing multipart boundary parameter.');
    const fileBuf = extractMultipartFileBytes(raw, boundary);
    if (!fileBuf || fileBuf.byteLength === 0) throw new HttpError(400, 'MISSING_MULTIPART_FILE', 'No file part found in multipart/form-data upload.');
    return { kmzBytes: toU8(fileBuf) };
  }

  return { kmzBytes: toU8(raw) };
}

/** Pure-Buffer RFC 7578 multipart binary file extractor (preserves bit-exact ZIP/KMZ bytes). */
function extractMultipartFileBytes(body: Buffer, boundary: string): Buffer | null {
  const delim = Buffer.from(`--${boundary}`, 'latin1');
  let pos = body.indexOf(delim);
  let namedFallback: Buffer | null = null, anyFallback: Buffer | null = null;

  while (pos !== -1) {
    const start = pos + delim.byteLength;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    const next = body.indexOf(delim, start);
    if (next === -1) break;
    const hEnd = body.indexOf(HEADER_SEP, start);
    if (hEnd !== -1 && hEnd < next) {
      const end = next >= 2 && body[next - 2] === 0x0d && body[next - 1] === 0x0a ? next - 2 : next;
      const part = body.subarray(hEnd + 4, end);
      if (part.byteLength > 0) {
        const disp = body.subarray(start, hEnd).toString('latin1').split(/\r?\n/).find((l) => /^content-disposition\s*:/i.test(l));
        if (disp) {
          if (/;\s*filename\*?\s*=/i.test(disp)) return part;
          if (!namedFallback && /;\s*name\s*=\s*(?:"(file|kmz)"|(file|kmz)(?:\s*;|\s*$))/i.test(disp)) namedFallback = part;
        }
        anyFallback ??= part;
      }
    }
    pos = next;
  }
  return namedFallback ?? anyFallback;
}

export function sanitizeDownloadFilename(name: string, fallback = 'mission'): string {
  const cleaned = name.replace(/[^\w\-. ]+/g, '_').trim().replace(/\s+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 80);
  const base = cleaned || fallback;
  return base.toLowerCase().endsWith('.kmz') ? base : `${base}.kmz`;
}
