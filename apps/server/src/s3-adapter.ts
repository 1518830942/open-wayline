/**
 * Clean-room S3-Compatible Presigned URL Storage Adapter (pure `node:crypto` AWS SigV4).
 * Object layout: `${prefix}{missions|nfz|models}/${id}.json` (+ `missions/${id}.kmz`).
 */

import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import {
  assertSafeResourceId, type MissionRecord, type ModelAssetRecord,
  type ModelAssetType, type NoFlyZoneRecord, type StorageAdapter,
} from './storage.js';

export interface S3StorageConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  keyPrefix?: string;
  fetchImpl?: typeof fetch;
}

export interface PresignedUrlOptions {
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
  key: string;
  expiresInSec?: number;
  now?: Date;
  extraQuery?: Record<string, string>;
}

const VALID_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const VALID_REGION_RE = /^[a-z0-9-]+$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const XML_PREFIX_RE = /^[A-Za-z_][\w.-]*$/;
const MAX_LIST_PAGES = 1000;
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const isXmlWs = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

function stripLeadingSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s.charCodeAt(start) === 47) start++;
  return start === 0 ? s : s.slice(start);
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

function stripSlashes(s: string): string {
  let start = 0, end = s.length;
  while (start < end && s.charCodeAt(start) === 47) start++;
  while (end > start && s.charCodeAt(end - 1) === 47) end--;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

function assertSafeObjectKey(rawKey: string): string {
  if (/[\0\r\n\\]/.test(rawKey)) throw new Error(`Invalid S3 object key "${rawKey}": control characters and backslashes are forbidden.`);
  const trimmed = stripLeadingSlashes(rawKey);
  if (trimmed && trimmed.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Invalid S3 object key "${rawKey}": path traversal segments are forbidden.`);
  }
  return trimmed;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, e: string) => {
    if (e in XML_ENTITIES) return XML_ENTITIES[e]!;
    const cp = e.startsWith('#x') ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
      ? String.fromCodePoint(cp)
      : full;
  });
}

function matchesXmlLocalName(fullName: string, localName: string): boolean {
  if (fullName === localName) return true;
  const colon = fullName.length - localName.length - 1;
  return colon > 0 && fullName.charCodeAt(colon) === 58 && fullName.endsWith(localName) && XML_PREFIX_RE.test(fullName.slice(0, colon));
}

/** Linear O(n) XML tag-value extractor supporting namespaces, attributes, CDATA, and comments with zero backtracking. */
function extractXmlTagValues(xml: string, localName: string): string[] {
  const out: string[] = [];
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1 || lt + 1 >= len) break;
    const nextCh = xml.charCodeAt(lt + 1);

    if (nextCh === 33) { // '!'
      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4);
        if (end === -1) break;
        pos = end + 3;
      } else if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9);
        if (end === -1) break;
        pos = end + 3;
      } else {
        const end = xml.indexOf('>', lt + 2);
        if (end === -1) break;
        pos = end + 1;
      }
      continue;
    }
    if (nextCh === 63) { // '?'
      const end = xml.indexOf('?>', lt + 2);
      if (end === -1) break;
      pos = end + 2;
      continue;
    }
    if (nextCh === 47) { // '/'
      const end = xml.indexOf('>', lt + 2);
      if (end === -1) break;
      pos = end + 1;
      continue;
    }

    let i = lt + 1;
    while (i < len) {
      const c = xml.charCodeAt(i);
      if (isXmlWs(c) || c === 47 || c === 62 || c === 60) break;
      i++;
    }
    if (i >= len) break;
    const sepCh = xml.charCodeAt(i);
    if (sepCh === 60) { pos = i; continue; }
    const fullName = xml.slice(lt + 1, i);

    let tagEnd = i;
    let selfClosing = false;
    if (sepCh === 47) {
      if (i + 1 < len && xml.charCodeAt(i + 1) === 62) { pos = i + 2; continue; }
      pos = i + 1;
      continue;
    } else if (sepCh !== 62) {
      let quote = 0;
      while (tagEnd < len) {
        const c = xml.charCodeAt(tagEnd);
        if (quote !== 0) {
          if (c === quote) quote = 0;
        } else if (c === 34 || c === 39) {
          quote = c;
        } else if (c === 62 || c === 60) {
          break;
        }
        tagEnd++;
      }
      if (tagEnd >= len) break;
      if (xml.charCodeAt(tagEnd) === 60) { pos = tagEnd; continue; }
      selfClosing = tagEnd > i && xml.charCodeAt(tagEnd - 1) === 47;
    }

    if (selfClosing || !matchesXmlLocalName(fullName, localName)) {
      pos = tagEnd + 1;
      continue;
    }

    const closePrefix = `</${fullName}`;
    let cur = tagEnd + 1;
    let parts: string[] | null = null;
    let matched = false;

    while (cur < len) {
      const nextLt = xml.indexOf('<', cur);
      if (nextLt === -1) { pos = len; break; }

      if (xml.startsWith(closePrefix, nextLt)) {
        let c = nextLt + closePrefix.length;
        while (c < len && isXmlWs(xml.charCodeAt(c))) c++;
        if (c < len && xml.charCodeAt(c) === 62) {
          if (parts === null) {
            out.push(decodeXmlEntities(xml.slice(cur, nextLt)));
          } else {
            if (nextLt > cur) parts.push(decodeXmlEntities(xml.slice(cur, nextLt)));
            out.push(parts.join(''));
          }
          pos = c + 1;
          matched = true;
          break;
        }
      }

      if (xml.startsWith('<![CDATA[', nextLt)) {
        const end = xml.indexOf(']]>', nextLt + 9);
        if (end === -1) { pos = len; break; }
        parts ??= [];
        if (nextLt > cur) parts.push(decodeXmlEntities(xml.slice(cur, nextLt)));
        parts.push(xml.slice(nextLt + 9, end));
        cur = end + 3;
        continue;
      }

      if (xml.startsWith('<!--', nextLt)) {
        const end = xml.indexOf('-->', nextLt + 4);
        if (end === -1) { pos = len; break; }
        parts ??= [];
        if (nextLt > cur) parts.push(decodeXmlEntities(xml.slice(cur, nextLt)));
        cur = end + 3;
        continue;
      }

      pos = nextLt;
      break;
    }

    if (!matched && cur >= len) break;
  }
  return out;
}

const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmacSha256 = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();
const enc3986 = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (p: string): string => p.split('/').map(enc3986).join('/');

function normalizeEndpointBasePath(pathname: string): string {
  const trimmed = stripSlashes(pathname);
  if (!trimmed) return '';
  return `/${trimmed.split('/').map((seg) => {
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { throw new Error(`Invalid percent-encoding in S3 endpoint path: "${pathname}".`); }
    if (decoded === '..' || decoded === '.' || /[\0\r\n\\]/.test(decoded)) throw new Error(`Invalid S3 endpoint base path "${pathname}".`);
    return enc3986(decoded);
  }).join('/')}`;
}

export class S3PresignedStorageAdapter implements StorageAdapter {
  readonly kind = 's3' as const;
  private readonly cfg: S3StorageConfig & {
    endpointUrl: URL; basePath: string; forcePathStyle: boolean; keyPrefix: string; fetchImpl: typeof fetch;
  };

  constructor(config: S3StorageConfig) {
    const endpointUrl = new URL(stripTrailingSlashes(config.endpoint));
    if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
      throw new Error(`Unsupported S3 endpoint protocol "${endpointUrl.protocol}". Expected http: or https:.`);
    }
    if (!VALID_BUCKET_RE.test(config.bucket) || config.bucket.includes('..')) {
      throw new Error(`Invalid S3 bucket name "${config.bucket}". Bucket names must be 3-63 lowercase letters, digits, dots, or hyphens without consecutive dots.`);
    }
    if (!VALID_REGION_RE.test(config.region)) throw new Error(`Invalid S3 region "${config.region}".`);
    const rawPrefix = assertSafeObjectKey(config.keyPrefix ?? 'openwayline/');
    const isIpHost = isIP(endpointUrl.hostname.replace(/^\[|\]$/g, '')) !== 0;
    this.cfg = {
      ...config,
      endpointUrl,
      basePath: normalizeEndpointBasePath(endpointUrl.pathname),
      forcePathStyle: isIpHost ? true : (config.forcePathStyle ?? true),
      keyPrefix: rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix,
      fetchImpl: config.fetchImpl ?? globalThis.fetch,
    };
  }

  createPresignedUrl(options: PresignedUrlOptions): string {
    const { endpointUrl, basePath, bucket, region, accessKeyId, secretAccessKey, sessionToken, forcePathStyle } = this.cfg;
    const amzDate = (options.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const rawExpires = options.expiresInSec;
    const expires = typeof rawExpires === 'number' && Number.isFinite(rawExpires)
      ? Math.max(1, Math.min(604_800, Math.floor(rawExpires)))
      : 900;

    const cleanKey = assertSafeObjectKey(options.key);
    const host = forcePathStyle ? endpointUrl.host : `${bucket}.${endpointUrl.host}`;
    const canonicalUri = forcePathStyle
      ? `${basePath}/${enc3986(bucket)}${cleanKey ? `/${encPath(cleanKey)}` : ''}`
      : cleanKey ? `${basePath}/${encPath(cleanKey)}` : basePath || '/';

    const query: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${accessKeyId}/${scope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(expires)],
      ['X-Amz-SignedHeaders', 'host'],
      ...(sessionToken ? ([['X-Amz-Security-Token', sessionToken]] as Array<[string, string]>) : []),
    ];
    if (options.extraQuery) {
      for (const [k, v] of Object.entries(options.extraQuery)) {
        if (k.toLowerCase().startsWith('x-amz-')) {
          throw new Error(`Reserved SigV4 query parameter "${k}" is not allowed in extraQuery.`);
        }
        query.push([k, v]);
      }
    }

    // AWS SigV4 sorts query parameters AFTER RFC 3986 percent-encoding (R1-S03)
    const canonicalQuery = query
      .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
      .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
      .map(([ek, ev]) => `${ek}=${ev}`)
      .join('&');

    const canonicalReq = [options.method, canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n');
    const signingKey = [dateStamp, region, 's3', 'aws4_request'].reduce<string | Buffer>(hmacSha256, `AWS4${secretAccessKey}`);
    const sig = hmacSha256(signingKey, stringToSign).toString('hex');

    return `${endpointUrl.protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
  }

  private presignKmz(method: 'GET' | 'PUT', missionId: string, expiresInSec: number): string {
    return this.createPresignedUrl({ method, key: `${this.cfg.keyPrefix}missions/${assertSafeResourceId(missionId)}.kmz`, expiresInSec });
  }
  createPresignedKmzUploadUrl(missionId: string, expiresInSec = 900): string { return this.presignKmz('PUT', missionId, expiresInSec); }
  createPresignedKmzDownloadUrl(missionId: string, expiresInSec = 900): string { return this.presignKmz('GET', missionId, expiresInSec); }

  private keyFor(col: 'missions' | 'nfz' | 'models', id: string): string {
    return `${this.cfg.keyPrefix}${col}/${assertSafeResourceId(id)}.json`;
  }

  private signedFetch(method: 'GET' | 'HEAD' | 'PUT' | 'DELETE', key: string, opts?: { extraQuery?: Record<string, string>; body?: string }): Promise<Response> {
    const url = this.createPresignedUrl({ method, key, expiresInSec: 120, extraQuery: opts?.extraQuery });
    return this.cfg.fetchImpl(url, {
      method, ...(opts?.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: opts.body } : {}),
    });
  }

  private async getJson<T>(key: string, expectedId?: string): Promise<T | null> {
    const stem = expectedId ?? (key.endsWith('.json') ? key.slice(key.lastIndexOf('/') + 1, -5) : undefined);
    if (stem !== undefined && !SAFE_ID_RE.test(stem)) return null;
    const res = await this.signedFetch('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET ${key} failed with status ${res.status}`);
    const text = await res.text();
    if (!text.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const id = (parsed as Record<string, unknown>).id;
      if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) return null;
      if (stem !== undefined && id !== stem) return null;
      return parsed as T;
    } catch { return null; } // Isolate invalid JSON objects (matching R1-S01 / D12)
  }

  private async putJson<T>(key: string, payload: T): Promise<T> {
    const res = await this.signedFetch('PUT', key, { body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`S3 PUT ${key} failed with status ${res.status}`);
    return payload;
  }

  private async deleteObject(key: string): Promise<boolean> {
    let probe = await this.signedFetch('HEAD', key);
    if (probe.status === 405) probe = await this.signedFetch('GET', key);
    await probe.body?.cancel().catch(() => {});
    if (probe.status === 404) return false;
    if (!probe.ok) throw new Error(`S3 HEAD ${key} failed with status ${probe.status}`);
    const res = await this.signedFetch('DELETE', key);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`S3 DELETE ${key} failed with status ${res.status}`);
    return true;
  }

  private async listCollection<T extends { updatedAt?: string }>(col: 'missions' | 'nfz' | 'models'): Promise<T[]> {
    const prefix = `${this.cfg.keyPrefix}${col}/`;
    const keySet = new Set<string>();
    const seenTokens = new Set<string>();
    let token: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this.signedFetch('GET', '', { extraQuery: { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) } });
      if (!res.ok) throw new Error(`S3 ListObjectsV2 (${prefix}) failed with status ${res.status}`);
      const xml = await res.text();
      for (const key of extractXmlTagValues(xml, 'Key')) {
        if (key.startsWith(prefix) && key.endsWith('.json')) keySet.add(key);
      }
      const isTruncated = extractXmlTagValues(xml, 'IsTruncated').some((v) => v.trim().toLowerCase() === 'true');
      if (!isTruncated) break;
      const next = extractXmlTagValues(xml, 'NextContinuationToken')[0];
      if (!next || seenTokens.has(next)) {
        throw new Error(`S3 ListObjectsV2 (${prefix}) returned truncated response with ${next ? 'repeated' : 'missing'} NextContinuationToken.`);
      }
      if (page === MAX_LIST_PAGES - 1) {
        throw new Error(`S3 ListObjectsV2 (${prefix}) exceeded maximum page limit of ${MAX_LIST_PAGES}.`);
      }
      seenTokens.add(next);
      token = next;
    }

    const results = await Promise.all(
      [...keySet].map((k) => this.getJson<T>(k, k.slice(prefix.length, -5)).catch(() => null)),
    );
    return results.filter((x): x is Awaited<T> => x !== null).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  listMissions(): Promise<MissionRecord[]> { return this.listCollection('missions'); }
  getMission(id: string): Promise<MissionRecord | null> { return this.getJson(this.keyFor('missions', id), id); }
  saveMission(m: MissionRecord): Promise<MissionRecord> { return this.putJson(this.keyFor('missions', m.id), m); }
  deleteMission(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('missions', id)); }
  listNoFlyZones(): Promise<NoFlyZoneRecord[]> { return this.listCollection('nfz'); }
  getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> { return this.getJson(this.keyFor('nfz', id), id); }
  saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> { return this.putJson(this.keyFor('nfz', nfz.id), nfz); }
  deleteNoFlyZone(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('nfz', id)); }
  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    const items = await this.listCollection<ModelAssetRecord>('models');
    return assetType ? items.filter((item) => item.assetType === assetType) : items;
  }
  getModel(id: string): Promise<ModelAssetRecord | null> { return this.getJson(this.keyFor('models', id), id); }
  saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> { return this.putJson(this.keyFor('models', model.id), model); }
  deleteModel(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('models', id)); }
}
