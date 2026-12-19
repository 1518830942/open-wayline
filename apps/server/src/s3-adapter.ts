/**
 * Clean-room S3-Compatible Presigned URL Storage Adapter (pure `node:crypto` AWS SigV4).
 * Object layout: `${prefix}{missions|nfz|models}/${id}.json` (+ `missions/${id}.kmz`).
 */

import { createHash, createHmac } from 'node:crypto';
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
  method: 'GET' | 'PUT' | 'DELETE';
  key: string;
  expiresInSec?: number;
  now?: Date;
  extraQuery?: Record<string, string>;
}

const VALID_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const VALID_REGION_RE = /^[a-z0-9-]+$/;
const MAX_LIST_PAGES = 1000;
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function assertSafeObjectKey(rawKey: string): string {
  if (/[\0\r\n\\]/.test(rawKey)) throw new Error(`Invalid S3 object key "${rawKey}": control characters and backslashes are forbidden.`);
  const trimmed = rawKey.replace(/^\/+/, '');
  if (trimmed && trimmed.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Invalid S3 object key "${rawKey}": path traversal segments are forbidden.`);
  }
  return trimmed;
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, e: string) => {
    if (e in XML_ENTITIES) return XML_ENTITIES[e]!;
    const cp = e.startsWith('#x') ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
  });
}

const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmacSha256 = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();
const enc3986 = (v: string): string => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encPath = (p: string): string => p.split('/').map(enc3986).join('/');

function normalizeEndpointBasePath(pathname: string): string {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '');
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
    const endpointUrl = new URL(config.endpoint.replace(/\/+$/, ''));
    if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
      throw new Error(`Unsupported S3 endpoint protocol "${endpointUrl.protocol}". Expected http: or https:.`);
    }
    if (!VALID_BUCKET_RE.test(config.bucket) || config.bucket.includes('..')) {
      throw new Error(`Invalid S3 bucket name "${config.bucket}". Bucket names must be 3-63 lowercase letters, digits, dots, or hyphens without consecutive dots.`);
    }
    if (!VALID_REGION_RE.test(config.region)) throw new Error(`Invalid S3 region "${config.region}".`);
    const rawPrefix = assertSafeObjectKey(config.keyPrefix ?? 'openwayline/');
    this.cfg = {
      ...config,
      endpointUrl,
      basePath: normalizeEndpointBasePath(endpointUrl.pathname),
      forcePathStyle: config.forcePathStyle ?? true,
      keyPrefix: rawPrefix && !rawPrefix.endsWith('/') ? `${rawPrefix}/` : rawPrefix,
      fetchImpl: config.fetchImpl ?? globalThis.fetch,
    };
  }

  createPresignedUrl(options: PresignedUrlOptions): string {
    const { endpointUrl, basePath, bucket, region, accessKeyId, secretAccessKey, sessionToken, forcePathStyle } = this.cfg;
    const amzDate = (options.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const expires = Math.max(1, Math.min(604_800, Math.floor(options.expiresInSec ?? 900)));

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
      ...(options.extraQuery ? Object.entries(options.extraQuery) : []),
    ];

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

  private signedFetch(method: 'GET' | 'PUT' | 'DELETE', key: string, opts?: { extraQuery?: Record<string, string>; body?: string }): Promise<Response> {
    const url = this.createPresignedUrl({ method, key, expiresInSec: 120, extraQuery: opts?.extraQuery });
    return this.cfg.fetchImpl(url, {
      method, ...(opts?.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: opts.body } : {}),
    });
  }

  private async getJson<T>(key: string): Promise<T | null> {
    const res = await this.signedFetch('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET ${key} failed with status ${res.status}`);
    return (await res.json()) as T;
  }

  private async putJson<T>(key: string, payload: T): Promise<T> {
    const res = await this.signedFetch('PUT', key, { body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`S3 PUT ${key} failed with status ${res.status}`);
    return payload;
  }

  private async deleteObject(key: string): Promise<boolean> {
    if (!(await this.getJson<unknown>(key))) return false;
    const res = await this.signedFetch('DELETE', key);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`S3 DELETE ${key} failed with status ${res.status}`);
    return true;
  }

  private async listCollection<T extends { updatedAt?: string }>(col: 'missions' | 'nfz' | 'models'): Promise<T[]> {
    const prefix = `${this.cfg.keyPrefix}${col}/`;
    const keys: string[] = [];
    let token: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await this.signedFetch('GET', '', { extraQuery: { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) } });
      if (!res.ok) throw new Error(`S3 ListObjectsV2 (${prefix}) failed with status ${res.status}`);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        const decoded = decodeXmlEntities(m[1]!);
        if (decoded.endsWith('.json')) keys.push(decoded);
      }
      const next = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
      if (/<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml) && next) token = decodeXmlEntities(next);
      else break;
    }

    const results = await Promise.all(keys.map((k) => this.getJson<T>(k)));
    return results.filter((x): x is Awaited<T> => x !== null).sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  listMissions(): Promise<MissionRecord[]> { return this.listCollection('missions'); }
  getMission(id: string): Promise<MissionRecord | null> { return this.getJson(this.keyFor('missions', id)); }
  saveMission(m: MissionRecord): Promise<MissionRecord> { return this.putJson(this.keyFor('missions', m.id), m); }
  deleteMission(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('missions', id)); }
  listNoFlyZones(): Promise<NoFlyZoneRecord[]> { return this.listCollection('nfz'); }
  getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> { return this.getJson(this.keyFor('nfz', id)); }
  saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> { return this.putJson(this.keyFor('nfz', nfz.id), nfz); }
  deleteNoFlyZone(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('nfz', id)); }
  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    const items = await this.listCollection<ModelAssetRecord>('models');
    return assetType ? items.filter((item) => item.assetType === assetType) : items;
  }
  getModel(id: string): Promise<ModelAssetRecord | null> { return this.getJson(this.keyFor('models', id)); }
  saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> { return this.putJson(this.keyFor('models', model.id), model); }
  deleteModel(id: string): Promise<boolean> { return this.deleteObject(this.keyFor('models', id)); }
}
