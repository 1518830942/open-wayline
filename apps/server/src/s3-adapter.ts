/**
 * Clean-room S3-Compatible Presigned URL Storage Adapter
 *
 * Uses pure Node.js `node:crypto` AWS Signature Version 4 (HMAC-SHA256) so teams
 * deploying against MinIO, RustFS, AWS S3, or Cloudflare R2 can plug in object
 * storage without pulling in heavyweight cloud SDK dependency trees.
 *
 * Object key layout:
 * - `${prefix}missions/${id}.json`
 * - `${prefix}missions/${id}.kmz` (optional binary artifact)
 * - `${prefix}nfz/${id}.json`
 * - `${prefix}models/${id}.json`
 */

import { createHash, createHmac } from 'node:crypto';
import {
  assertSafeResourceId,
  type MissionRecord,
  type ModelAssetRecord,
  type ModelAssetType,
  type NoFlyZoneRecord,
  type StorageAdapter,
} from './storage.js';

export interface S3StorageConfig {
  /** S3-compatible endpoint URL (e.g. "https://s3.us-east-1.amazonaws.com" or "http://127.0.0.1:9000") */
  endpoint: string;
  /** Target bucket name (must obey S3 bucket naming rules) */
  bucket: string;
  /** AWS region (e.g. "us-east-1") */
  region: string;
  /** Access key ID */
  accessKeyId: string;
  /** Secret access key */
  secretAccessKey: string;
  /** Optional session token for STS credentials */
  sessionToken?: string;
  /** Use path-style URLs (`endpoint/bucket/key`), recommended for MinIO/local S3 (default: true) */
  forcePathStyle?: boolean;
  /** Optional key prefix (default: "openwayline/"; leading slashes are stripped) */
  keyPrefix?: string;
  /** Optional custom fetch implementation for unit testing */
  fetchImpl?: typeof fetch;
}

export interface PresignedUrlOptions {
  method: 'GET' | 'PUT' | 'DELETE';
  key: string;
  expiresInSec?: number;
  now?: Date;
  extraQuery?: Record<string, string>;
}

const VALID_BUCKET_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const VALID_REGION_REGEX = /^[a-z0-9-]+$/;
const MAX_LIST_PAGES = 1000;

function assertValidBucket(bucket: string): string {
  if (!VALID_BUCKET_REGEX.test(bucket) || bucket.includes('..')) {
    throw new Error(
      `Invalid S3 bucket name "${bucket}". Bucket names must be 3-63 lowercase letters, digits, dots, or hyphens without consecutive dots.`,
    );
  }
  return bucket;
}

function assertValidRegion(region: string): string {
  if (!VALID_REGION_REGEX.test(region)) {
    throw new Error(`Invalid S3 region "${region}".`);
  }
  return region;
}

function assertSafeObjectKey(rawKey: string): string {
  if (/[\0\r\n\\]/.test(rawKey)) {
    throw new Error(`Invalid S3 object key "${rawKey}": control characters and backslashes are forbidden.`);
  }
  const trimmed = rawKey.replace(/^\/+/, '');
  if (!trimmed) return '';
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '..' || segment === '.') {
      throw new Error(`Invalid S3 object key "${rawKey}": path traversal segments are forbidden.`);
    }
  }
  return trimmed;
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : full;
      }
    }
  });
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function normalizeEndpointBasePath(pathname: string): string {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const encodedSegments = trimmed.split('/').map((rawSegment) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new Error(`Invalid percent-encoding in S3 endpoint path: "${pathname}".`);
    }
    if (decoded === '..' || decoded === '.' || /[\0\r\n\\]/.test(decoded)) {
      throw new Error(`Invalid S3 endpoint base path "${pathname}".`);
    }
    return encodeRfc3986(decoded);
  });
  return `/${encodedSegments.join('/')}`;
}
function encodeS3Path(pathStr: string): string {
  return pathStr
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

export class S3PresignedStorageAdapter implements StorageAdapter {
  readonly kind = 's3' as const;
  private readonly config: Required<
    Pick<
      S3StorageConfig,
      'endpoint' | 'bucket' | 'region' | 'accessKeyId' | 'secretAccessKey' | 'forcePathStyle' | 'keyPrefix'
    >
  > & { sessionToken?: string; fetchImpl: typeof fetch };

  constructor(config: S3StorageConfig) {
    const endpointUrl = new URL(config.endpoint);
    if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
      throw new Error(`Unsupported S3 endpoint protocol "${endpointUrl.protocol}". Expected http: or https:.`);
    }
    normalizeEndpointBasePath(endpointUrl.pathname);

    const bucket = assertValidBucket(config.bucket);
    const region = assertValidRegion(config.region);

    const rawPrefix = assertSafeObjectKey(config.keyPrefix ?? 'openwayline/');
    const normalizedPrefix =
      rawPrefix === '' ? '' : rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;

    this.config = {
      endpoint: config.endpoint.replace(/\/+$/, ''),
      bucket,
      region,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      sessionToken: config.sessionToken,
      forcePathStyle: config.forcePathStyle ?? true,
      keyPrefix: normalizedPrefix,
      fetchImpl: config.fetchImpl ?? globalThis.fetch,
    };
  }

  /**
   * Generates a standards-compliant AWS Signature V4 presigned URL for direct
   * client or server GET / PUT / DELETE access against any S3-compatible store.
   */
  createPresignedUrl(options: PresignedUrlOptions): string {
    const now = options.now ?? new Date();
    const expiresInSec = Math.max(1, Math.min(604_800, Math.floor(options.expiresInSec ?? 900)));
    const { amzDate, dateStamp } = formatAmzDate(now);
    const credentialScope = `${dateStamp}/${this.config.region}/s3/aws4_request`;

    const endpointUrl = new URL(this.config.endpoint);
    const basePath = normalizeEndpointBasePath(endpointUrl.pathname);
    const cleanKey = assertSafeObjectKey(options.key);

    let host: string;
    let canonicalUri: string;
    if (this.config.forcePathStyle) {
      host = endpointUrl.host;
      canonicalUri = cleanKey
        ? `${basePath}/${encodeRfc3986(this.config.bucket)}/${encodeS3Path(cleanKey)}`
        : `${basePath}/${encodeRfc3986(this.config.bucket)}`;
    } else {
      host = `${this.config.bucket}.${endpointUrl.host}`;
      canonicalUri = cleanKey
        ? `${basePath}/${encodeS3Path(cleanKey)}`
        : basePath || '/';
    }

    const queryEntries: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.config.accessKeyId}/${credentialScope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(expiresInSec)],
      ['X-Amz-SignedHeaders', 'host'],
    ];

    if (this.config.sessionToken) {
      queryEntries.push(['X-Amz-Security-Token', this.config.sessionToken]);
    }
    if (options.extraQuery) {
      for (const [k, v] of Object.entries(options.extraQuery)) {
        queryEntries.push([k, v]);
      }
    }

    // AWS SigV4 requires sorting query parameters AFTER RFC 3986 percent-encoding
    const encodedQueryEntries = queryEntries
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
      .sort(([ak, av], [bk, bv]) =>
        ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
      );

    const canonicalQueryString = encodedQueryEntries
      .map(([ek, ev]) => `${ek}=${ev}`)
      .join('&');

    const canonicalHeaders = `host:${host}\n`;
    const canonicalRequest = [
      options.method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const signingKey = deriveSigningKey(
      this.config.secretAccessKey,
      dateStamp,
      this.config.region,
    );
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    return `${endpointUrl.protocol}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  }

  createPresignedKmzUploadUrl(missionId: string, expiresInSec = 900): string {
    assertSafeResourceId(missionId);
    return this.createPresignedUrl({
      method: 'PUT',
      key: `${this.config.keyPrefix}missions/${missionId}.kmz`,
      expiresInSec,
    });
  }

  createPresignedKmzDownloadUrl(missionId: string, expiresInSec = 900): string {
    assertSafeResourceId(missionId);
    return this.createPresignedUrl({
      method: 'GET',
      key: `${this.config.keyPrefix}missions/${missionId}.kmz`,
      expiresInSec,
    });
  }

  private keyFor(collection: 'missions' | 'nfz' | 'models', id: string): string {
    assertSafeResourceId(id);
    return `${this.config.keyPrefix}${collection}/${id}.json`;
  }

  private async getJson<T>(key: string): Promise<T | null> {
    const url = this.createPresignedUrl({ method: 'GET', key, expiresInSec: 120 });
    const res = await this.config.fetchImpl(url, { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`S3 GET ${key} failed with status ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async putJson<T>(key: string, payload: T): Promise<T> {
    const url = this.createPresignedUrl({ method: 'PUT', key, expiresInSec: 120 });
    const res = await this.config.fetchImpl(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`S3 PUT ${key} failed with status ${res.status}`);
    }
    return payload;
  }

  private async deleteObject(key: string): Promise<boolean> {
    const existing = await this.getJson<unknown>(key);
    if (!existing) return false;
    const url = this.createPresignedUrl({ method: 'DELETE', key, expiresInSec: 120 });
    const res = await this.config.fetchImpl(url, { method: 'DELETE' });
    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`S3 DELETE ${key} failed with status ${res.status}`);
    }
    return true;
  }

  private async listCollection<T extends { updatedAt?: string }>(
    collection: 'missions' | 'nfz' | 'models',
  ): Promise<T[]> {
    const prefix = `${this.config.keyPrefix}${collection}/`;
    const keys: string[] = [];
    let continuationToken: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const extraQuery: Record<string, string> = {
        'list-type': '2',
        prefix,
      };
      if (continuationToken) {
        extraQuery['continuation-token'] = continuationToken;
      }

      const listUrl = this.createPresignedUrl({
        method: 'GET',
        key: '',
        expiresInSec: 120,
        extraQuery,
      });
      const res = await this.config.fetchImpl(listUrl, { method: 'GET' });
      if (!res.ok) {
        throw new Error(`S3 ListObjectsV2 (${prefix}) failed with status ${res.status}`);
      }
      const xml = await res.text();
      const keyRegex = /<Key>([^<]+)<\/Key>/g;
      let match = keyRegex.exec(xml);
      while (match) {
        const decodedKey = decodeXmlEntities(match[1]!);
        if (decodedKey.endsWith('.json')) {
          keys.push(decodedKey);
        }
        match = keyRegex.exec(xml);
      }

      const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const tokenMatch = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      if (isTruncated && tokenMatch?.[1]) {
        continuationToken = decodeXmlEntities(tokenMatch[1]);
      } else {
        break;
      }
    }

    const items: T[] = [];
    const results = await Promise.all(keys.map((k) => this.getJson<T>(k)));
    for (const item of results) {
      if (item !== null) {
        items.push(item as T);
      }
    }
    return items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  listMissions(): Promise<MissionRecord[]> {
    return this.listCollection<MissionRecord>('missions');
  }

  getMission(id: string): Promise<MissionRecord | null> {
    return this.getJson<MissionRecord>(this.keyFor('missions', id));
  }

  saveMission(mission: MissionRecord): Promise<MissionRecord> {
    return this.putJson(this.keyFor('missions', mission.id), mission);
  }

  deleteMission(id: string): Promise<boolean> {
    return this.deleteObject(this.keyFor('missions', id));
  }

  listNoFlyZones(): Promise<NoFlyZoneRecord[]> {
    return this.listCollection<NoFlyZoneRecord>('nfz');
  }

  getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> {
    return this.getJson<NoFlyZoneRecord>(this.keyFor('nfz', id));
  }

  saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> {
    return this.putJson(this.keyFor('nfz', nfz.id), nfz);
  }

  deleteNoFlyZone(id: string): Promise<boolean> {
    return this.deleteObject(this.keyFor('nfz', id));
  }

  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    const items = await this.listCollection<ModelAssetRecord>('models');
    if (!assetType) return items;
    return items.filter((item) => item.assetType === assetType);
  }

  getModel(id: string): Promise<ModelAssetRecord | null> {
    return this.getJson<ModelAssetRecord>(this.keyFor('models', id));
  }

  saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> {
    return this.putJson(this.keyFor('models', model.id), model);
  }

  deleteModel(id: string): Promise<boolean> {
    return this.deleteObject(this.keyFor('models', id));
  }
}
