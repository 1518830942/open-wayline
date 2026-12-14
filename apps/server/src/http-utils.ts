/**
 * Lightweight zero-dependency HTTP body readers, multipart KMZ extractor,
 * CORS headers, and structured JSON error helpers for Node `http`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_MAX_JSON_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  corsOrigin: string = '*',
): void {
  const trimmed = corsOrigin.trim();
  if (trimmed === '*') {
    // Emit literal "*" rather than reflecting untrusted Origin headers
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else {
    const allowed = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (requestOrigin && allowed.includes(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
    } else if (allowed.length === 1) {
      res.setHeader('Access-Control-Allow-Origin', allowed[0]!);
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Requested-With',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, X-OpenWayline-Waypoints, X-OpenWayline-Safety-Passed, X-OpenWayline-Dji-Compliant, X-OpenWayline-Dji-Score',
  );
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
    if (err.statusCode === 413) {
      res.setHeader('Connection', 'close');
    }
    sendJson(res, err.statusCode, {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  sendJson(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message,
    },
  });
}

export async function readRawBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<Buffer> {
  // Fast pre-check against Content-Length before allocating/reading chunks
  const rawContentLength = req.headers['content-length'];
  if (rawContentLength !== undefined) {
    const declared = Number(Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      // Drain silently or destroy stream to avoid leaving unread data hanging
      req.resume();
      throw new HttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request Content-Length (${declared} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds maximum allowed size of ${maxBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}

export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<T> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.byteLength === 0) {
    throw new HttpError(400, 'EMPTY_BODY', 'Expected a JSON request body.');
  }
  try {
    return JSON.parse(raw.toString('utf8')) as T;
  } catch (err) {
    throw new HttpError(
      400,
      'INVALID_JSON',
      `Malformed JSON body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface ExtractedKmzUpload {
  kmzBytes: Uint8Array;
  extraJson?: Record<string, unknown>;
}

/**
 * Extracts binary KMZ bytes from:
 * - `application/json` with `{ kmzBase64: "..." }`
 * - `multipart/form-data` (file part matching filename/filename* or field named "file" / "kmz")
 * - Raw binary (`application/vnd.google-earth.kmz`, `application/zip`, `application/octet-stream`, etc.)
 */
export async function readKmzUpload(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<ExtractedKmzUpload> {
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  const raw = await readRawBody(req, maxBytes);

  if (raw.byteLength === 0) {
    throw new HttpError(400, 'EMPTY_KMZ', 'KMZ upload body is empty.');
  }

  if (contentType.includes('application/json')) {
    let parsed: Record<string, unknown>;
    try {
      const jsonVal = JSON.parse(raw.toString('utf8'));
      if (typeof jsonVal !== 'object' || jsonVal === null || Array.isArray(jsonVal)) {
        throw new Error('Expected JSON object');
      }
      parsed = jsonVal as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'INVALID_JSON', 'Malformed JSON body for KMZ upload.');
    }
    if (typeof parsed.kmzBase64 !== 'string' || parsed.kmzBase64.trim() === '') {
      throw new HttpError(
        400,
        'MISSING_KMZ_BASE64',
        'JSON KMZ upload must include a non-empty base64 string field `kmzBase64`.',
      );
    }
    const decoded = Buffer.from(parsed.kmzBase64, 'base64');
    if (decoded.byteLength === 0) {
      throw new HttpError(400, 'INVALID_KMZ_BASE64', 'Decoded `kmzBase64` payload is empty.');
    }
    return {
      kmzBytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength),
      extraJson: parsed,
    };
  }

  if (contentType.includes('multipart/form-data')) {
    const boundaryMatch = (req.headers['content-type'] ?? '').match(
      /boundary=(?:"([^"]+)"|([^;\s]+))/i,
    );
    const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
    if (!boundary) {
      throw new HttpError(400, 'INVALID_MULTIPART', 'Missing multipart boundary parameter.');
    }
    const fileBuf = extractMultipartFileBytes(raw, boundary);
    if (!fileBuf || fileBuf.byteLength === 0) {
      throw new HttpError(
        400,
        'MISSING_MULTIPART_FILE',
        'No file part found in multipart/form-data upload.',
      );
    }
    return {
      kmzBytes: new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength),
    };
  }

  // Raw binary body
  return {
    kmzBytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
  };
}

/**
 * Pure-Buffer RFC 7578 multipart/form-data binary file extractor.
 * Supports quoted & unquoted `name=file|kmz`, `filename=...`, and RFC 5987 `filename*=...`.
 * Never decodes file bytes as UTF-8 so ZIP/KMZ payloads remain bit-exact.
 */
function extractMultipartFileBytes(body: Buffer, boundary: string): Buffer | null {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  let pos = body.indexOf(delimiter);
  let namedFallback: Buffer | null = null;
  let anyFallback: Buffer | null = null;

  while (pos !== -1) {
    const partStart = pos + delimiter.byteLength;
    // End boundary "--boundary--"
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) {
      break;
    }

    const nextBoundary = body.indexOf(delimiter, partStart);
    if (nextBoundary === -1) break;

    const headerEnd = body.indexOf(headerSep, partStart);
    if (headerEnd !== -1 && headerEnd < nextBoundary) {
      const headerText = body.subarray(partStart, headerEnd).toString('latin1');
      let dataEnd = nextBoundary;
      // Trim trailing CRLF before the next boundary delimiter
      if (dataEnd >= 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) {
        dataEnd -= 2;
      }
      const partData = body.subarray(headerEnd + 4, dataEnd);

      const dispositionLine = headerText
        .split(/\r?\n/)
        .find((line) => /^content-disposition\s*:/i.test(line));

      if (dispositionLine) {
        const hasFilename = /;\s*filename\*?\s*=/i.test(dispositionLine);
        const isFileField = /;\s*name\s*=\s*(?:"(file|kmz)"|(file|kmz)(?:\s*;|\s*$))/i.test(
          dispositionLine,
        );
        if (hasFilename && partData.byteLength > 0) {
          return partData;
        }
        if (isFileField && !namedFallback && partData.byteLength > 0) {
          namedFallback = partData;
        }
      }

      if (!anyFallback && partData.byteLength > 0) {
        anyFallback = partData;
      }
    }

    pos = nextBoundary;
  }

  return namedFallback ?? anyFallback;
}

export function sanitizeDownloadFilename(name: string, fallback: string = 'mission'): string {
  const cleaned = name
    .replace(/[^\w\-. ]+/g, '_')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80);
  const base = cleaned || fallback;
  return base.toLowerCase().endsWith('.kmz') ? base : `${base}.kmz`;
}
