/**
 * @open-wayline/server — Zero-External-DB Mission & KMZ Validation HTTP Server.
 * Implements `apps/server/openapi.yaml` using `node:http` and `@open-wayline/core`.
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileMissionToKmz, countDistinctExecutableWaypoints, parseKmzToMission,
  validateDjiWpmlCompliance, validateMissionSafety,
  type NoFlyZone, type SafetyValidatorOptions,
} from '@open-wayline/core';
import {
  DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES, HttpError,
  applyCorsHeaders, readJsonBody, readKmzUpload, sanitizeDownloadFilename,
  sendError, sendJson, sendJsonBuffer,
} from './http-utils.js';
import { FileStorageAdapter, type ModelAssetType, type NoFlyZoneRecord, type StorageAdapter } from './storage.js';
import {
  extractOptionalSafetyOptions, isValidModelAssetType, normalizeSafeId,
  validateMissionPayload, validateModelAssetPayload, validateNoFlyZonePayload,
} from './validators.js';

export const SERVER_VERSION = '1.3.1';

export interface OpenWaylineServerOptions {
  storage?: StorageAdapter; dataDir?: string; corsOrigin?: string; maxBodyBytes?: number;
}

export interface OpenWaylineServerHandle {
  readonly server: Server;
  readonly storage: StorageAdapter;
  listen(port?: number, host?: string): Promise<{ port: number; host: string; url: string }>;
  close(): Promise<void>;
}

const OPENAPI_PATH = resolve(fileURLToPath(new URL('..', import.meta.url)), 'openapi.yaml');
const isTruthy = (v: string | null | undefined): boolean => { const n = v?.trim().toLowerCase(); return n === 'true' || n === '1'; };
const hashJson = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Per-resource-key async mutex preventing TOCTOU races across POST / PUT / DELETE. */
class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>();
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = prev.then(() => new Promise<void>((r) => { release = r; }));
    this.chains.set(key, next);
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.chains.get(key) === next) this.chains.delete(key);
    }
  }
}

interface CachedKmz { kmzBuffer: Buffer; headers: ReadonlyArray<readonly [string, string]>; }

/** Bounded byte-aware LRU cache for compiled `.kmz` archives. */
class LruKmzCache {
  private readonly map = new Map<string, CachedKmz>();
  private totalBytes = 0;
  constructor(private readonly maxEntries = 128, private readonly maxBytes = 64 * 1024 * 1024) {}

  get(key: string): CachedKmz | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedKmz): void {
    const size = entry.kmzBuffer.byteLength;
    if (size > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) { this.totalBytes -= prev.kmzBuffer.byteLength; this.map.delete(key); }
    while (this.map.size > 0 && (this.map.size >= this.maxEntries || this.totalBytes + size > this.maxBytes)) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.map.get(oldest);
      this.map.delete(oldest);
      if (evicted) this.totalBytes -= evicted.kmzBuffer.byteLength;
    }
    this.map.set(key, entry);
    this.totalBytes += size;
  }
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Fast zero-URL-allocation parser for origin-form targets; never passes `//` to `new URL` or touches `Host` (S-07/D1). */
function parseRequestUrl(rawUrl: string): { pathname: string; sp: URLSearchParams | null } {
  if (rawUrl.startsWith('/')) {
    const q = rawUrl.indexOf('?'), h = rawUrl.indexOf('#');
    const end = q !== -1 && h !== -1 ? Math.min(q, h) : q !== -1 ? q : h !== -1 ? h : rawUrl.length;
    const rawPath = rawUrl.slice(0, end);
    const pathname = rawPath.length > 1 ? stripTrailingSlashes(rawPath) || '/' : rawPath || '/';
    const sp = q !== -1 && (h === -1 || q < h) ? new URLSearchParams(h !== -1 ? rawUrl.slice(q + 1, h) : rawUrl.slice(q + 1)) : null;
    return { pathname, sp };
  }
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
    return { pathname: stripTrailingSlashes(u.pathname) || '/', sp: u.searchParams };
  } catch { throw new HttpError(400, 'INVALID_URL', 'Malformed request target URL.'); }
}

function decodeSafeId(raw: string): string {
  try { return normalizeSafeId(decodeURIComponent(raw)); } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_PATH_PARAM', 'Malformed percent-encoding in resource ID.');
  }
}

function tryOr400<T>(code: string, prefix: string, fn: () => T): T {
  try { return fn(); } catch (err) {
    throw new HttpError(400, code, `${prefix}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface CollectionDef<T extends { id: string } = { id: string }> {
  prefix: string; label: string; conflictCode: string; notFoundCode: string;
  conflictMsg: (id: string) => string;
  validate: (body: unknown) => T;
  list: (sp: URLSearchParams | null) => Promise<{ buf?: Buffer; items?: T[] }>;
  get: (id: string) => Promise<T | null>;
  save: (rec: T) => Promise<T>;
  del: (id: string) => Promise<boolean>;
}

const listWithFastPath = <T>(bufFn: (() => Promise<Buffer>) | undefined, listFn: () => Promise<T[]>) =>
  async (): Promise<{ buf?: Buffer; items?: T[] }> => (bufFn ? { buf: await bufFn() } : { items: await listFn() });

export function createOpenWaylineServer(options: OpenWaylineServerOptions = {}): OpenWaylineServerHandle {
  const storage = options.storage ?? new FileStorageAdapter(options.dataDir);
  const corsOrigin = options.corsOrigin ?? '*';
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxJsonBodyBytes = Math.min(maxBodyBytes, DEFAULT_MAX_JSON_BODY_BYTES);
  const mutex = new KeyedMutex();
  const kmzCache = new LruKmzCache(128, 64 * 1024 * 1024);
  let cachedOpenApiBuf: Buffer | null = null;

  const collections: Record<string, CollectionDef<any>> = {
    missions: {
      prefix: 'mission', label: 'Mission', conflictCode: 'MISSION_ALREADY_EXISTS', notFoundCode: 'MISSION_NOT_FOUND',
      conflictMsg: (id) => `Mission "${id}" already exists. Use PUT /api/missions/${id} to update it.`,
      validate: validateMissionPayload,
      list: listWithFastPath(storage.listMissionsJsonBuffer?.bind(storage), () => storage.listMissions()),
      get: (id) => storage.getMission(id), save: (r) => storage.saveMission(r), del: (id) => storage.deleteMission(id),
    },
    nfz: {
      prefix: 'nfz', label: 'No-Fly Zone', conflictCode: 'NFZ_ALREADY_EXISTS', notFoundCode: 'NFZ_NOT_FOUND',
      conflictMsg: (id) => `No-Fly Zone "${id}" already exists.`,
      validate: validateNoFlyZonePayload,
      list: listWithFastPath(storage.listNoFlyZonesJsonBuffer?.bind(storage), () => storage.listNoFlyZones()),
      get: (id) => storage.getNoFlyZone(id), save: (r) => storage.saveNoFlyZone(r), del: (id) => storage.deleteNoFlyZone(id),
    },
    models: {
      prefix: 'model', label: 'Model asset', conflictCode: 'MODEL_ALREADY_EXISTS', notFoundCode: 'MODEL_NOT_FOUND',
      conflictMsg: (id) => `Model asset "${id}" already exists.`,
      validate: validateModelAssetPayload,
      list: async (sp) => {
        const rawType = sp?.get('assetType') ?? null;
        if (rawType && !isValidModelAssetType(rawType)) throw new HttpError(400, 'INVALID_ASSET_TYPE', `Invalid assetType filter "${rawType}".`);
        const t = rawType ? (rawType as ModelAssetType) : undefined;
        return storage.listModelsJsonBuffer ? { buf: await storage.listModelsJsonBuffer(t) } : { items: await storage.listModels(t) };
      },
      get: (id) => storage.getModel(id), save: (r) => storage.saveModel(r), del: (id) => storage.deleteModel(id),
    },
  };

  const writeKmz = (res: ServerResponse, entry: CachedKmz): void => {
    res.statusCode = 200;
    for (const [k, v] of entry.headers) res.setHeader(k, v);
    if (res.req?.method?.toUpperCase() === 'HEAD') res.end();
    else res.end(entry.kmzBuffer);
  };

  const handleMissionKmz = async (res: ServerResponse, id: string, sp: URLSearchParams | null) => {
    const mission = await storage.getMission(id);
    if (!mission) throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);

    const rawIncludeNfz = sp?.get('includeNfz')?.trim().toLowerCase();
    const includeNfz = rawIncludeNfz === undefined || !['false', '0'].includes(rawIncludeNfz);
    const djiStrictMode = isTruthy(sp?.get('djiStrict')) || isTruthy(sp?.get('djiStrictMode'));
    let storedNfzs: NoFlyZoneRecord[] = [], nfzKey = 'nfz:off';
    if (includeNfz) {
      if (storage.listNoFlyZonesWithRevision) {
        const state = await storage.listNoFlyZonesWithRevision();
        storedNfzs = state.items;
        nfzKey = `nfz:rev:${state.revision}`;
      } else {
        storedNfzs = await storage.listNoFlyZones();
        nfzKey = `nfz:hash:${hashJson(storedNfzs)}`;
      }
    }

    const missionToken = storage.getMissionCacheToken ? storage.getMissionCacheToken(mission) : `${mission.updatedAt}:${hashJson(mission)}`;
    const cacheKey = `${mission.id}\0${missionToken}\0${nfzKey}\0${djiStrictMode ? '1' : '0'}`;
    const cached = kmzCache.get(cacheKey);
    if (cached) return writeKmz(res, cached);

    const missionNfzIds = mission.noFlyZones?.length ? new Set(mission.noFlyZones.map((m) => m.id)) : null;
    const mergedNfzs: NoFlyZone[] = [
      ...(mission.noFlyZones ?? []),
      ...(missionNfzIds ? storedNfzs.filter((s) => !missionNfzIds.has(s.id)) : storedNfzs),
    ];

    const compiled = tryOr400('MISSION_COMPILE_FAILED', `Unable to compile mission "${id}" to KMZ`, () =>
      compileMissionToKmz(mission, { noFlyZones: mergedNfzs.length > 0 ? mergedNfzs : undefined, djiStrictMode }),
    );
    if (compiled.compiled.waypoints.length === 0) {
      throw new HttpError(400, 'EMPTY_WAYLINE', `Mission "${id}" contains zero executable waypoints and cannot be exported as a KMZ archive.`);
    }
    if (countDistinctExecutableWaypoints(compiled.compiled.waypoints, mission.config.heightMode) < 2) {
      throw new HttpError(400, 'INSUFFICIENT_WAYPOINTS', `Mission "${id}" compiles to fewer than 2 distinct waypoints (>= 0.6 m apart) and cannot be executed by DJI flight controllers.`);
    }

    const kmzBuffer = Buffer.from(compiled.kmzBytes.buffer, compiled.kmzBytes.byteOffset, compiled.kmzBytes.byteLength);
    const entry: CachedKmz = {
      kmzBuffer,
      headers: [
        ['Content-Type', 'application/vnd.google-earth.kmz'],
        ['Content-Disposition', `attachment; filename="${sanitizeDownloadFilename(mission.name, mission.id)}"`],
        ['Content-Length', String(kmzBuffer.byteLength)],
        ['X-OpenWayline-Waypoints', String(compiled.compiled.waypoints.length)],
        ['X-OpenWayline-Safety-Passed', String(compiled.safety.passed)],
        ['X-OpenWayline-Dji-Compliant', String(compiled.djiCompliance.compliant)],
        ['X-OpenWayline-Dji-Score', String(compiled.djiCompliance.score)],
      ],
    };
    kmzCache.set(cacheKey, entry);
    writeKmz(res, entry);
  };

  const handleKmzEndpoint = async (req: IncomingMessage, res: ServerResponse, sp: URLSearchParams | null, mode: 'validate' | 'parse') => {
    const { kmzBytes, extraJson } = await readKmzUpload(req, maxBodyBytes);
    const strictTemplate = isTruthy(sp?.get('strictTemplate')) || extraJson?.strictTemplate === true;
    const parsed = tryOr400('INVALID_KMZ', 'Failed to parse KMZ archive', () => parseKmzToMission(kmzBytes));
    const djiCompliance = validateDjiWpmlCompliance(kmzBytes, { strictTemplate });
    const { mission, compiled, warnings } = parsed;

    if (mode === 'parse') {
      return sendJson(res, 200, {
        mission, compiled, stats: compiled.stats, safety: compiled.safety, djiCompliance,
        templateKml: parsed.templateKml, waylinesWpml: parsed.waylinesWpml, warnings,
      });
    }

    const { noFlyZones: reqNfzs, safetyLimits } = extractOptionalSafetyOptions(extraJson);
    const storedNfzs = isTruthy(sp?.get('useStoredNfz')) ? await storage.listNoFlyZones() : [];
    const mergedNfzs: NoFlyZone[] = [...(mission.noFlyZones ?? []), ...(reqNfzs ?? []), ...storedNfzs];
    const opts: SafetyValidatorOptions = { ...safetyLimits, ...(mergedNfzs.length > 0 ? { noFlyZones: mergedNfzs } : {}) };
    const safety = mergedNfzs.length > 0 || safetyLimits
      ? validateMissionSafety(mission, compiled.waypoints, compiled.stats, opts) : compiled.safety;

    sendJson(res, 200, {
      valid: safety.passed && djiCompliance.compliant,
      safety, djiCompliance, issues: safety.issues, stats: compiled.stats, warnings,
      summary: {
        id: mission.id, name: mission.name, type: mission.type, wpmlTemplateType: compiled.wpmlTemplateType,
        droneId: mission.droneId, droneName: compiled.drone.name, heightMode: mission.config.heightMode,
        waypointCount: compiled.stats.waypointCount, photoCount: compiled.stats.photoCount,
        totalDistanceM: compiled.stats.totalDistanceM, estimatedDurationSec: compiled.stats.estimatedDurationSec,
      },
    });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyCorsHeaders(req, res, corsOrigin);
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
    const isRead = method === 'GET' || method === 'HEAD';

    const { pathname, sp } = parseRequestUrl(req.url ?? '/');
    if (isRead && pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', service: 'open-wayline-server', version: SERVER_VERSION, storage: storage.kind, timestamp: new Date().toISOString() });
    }
    if (isRead && pathname === '/api/openapi.yaml') {
      cachedOpenApiBuf ??= Buffer.from(await readFile(OPENAPI_PATH, 'utf8'), 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
      res.setHeader('Content-Length', String(cachedOpenApiBuf.byteLength));
      if (method === 'HEAD') res.end();
      else res.end(cachedOpenApiBuf);
      return;
    }
    if (method === 'POST' && (pathname === '/api/kmz/validate' || pathname === '/api/kmz/parse')) {
      return handleKmzEndpoint(req, res, sp, pathname.endsWith('parse') ? 'parse' : 'validate');
    }

    const parts = pathname.split('/');
    const col = parts[1] === 'api' && parts[2] && Object.hasOwn(collections, parts[2]) ? collections[parts[2]] : undefined;
    if (col) {
      if (parts.length === 3) {
        if (isRead) {
          const result = await col.list(sp);
          return result.buf ? sendJsonBuffer(res, 200, result.buf) : sendJson(res, 200, { items: result.items!, total: result.items!.length });
        }
        if (method === 'POST') {
          const record = col.validate(await readJsonBody(req, maxJsonBodyBytes));
          const saved = await mutex.run(`${col.prefix}:${record.id}`, async () => {
            if (await col.get(record.id)) throw new HttpError(409, col.conflictCode, col.conflictMsg(record.id));
            return col.save(record);
          });
          return sendJson(res, 201, saved);
        }
      }
      if (parts[2] === 'missions' && parts.length === 5 && parts[3] && parts[4] === 'kmz' && isRead) {
        return handleMissionKmz(res, decodeSafeId(parts[3]), sp);
      }
      if (parts.length === 4 && parts[3]) {
        if (method === 'DELETE') {
          const id = decodeSafeId(parts[3]);
          if (!(await mutex.run(`${col.prefix}:${id}`, () => col.del(id)))) {
            throw new HttpError(404, col.notFoundCode, `${col.label} "${id}" was not found.`);
          }
          return sendJson(res, 200, { deleted: true, id });
        }
        if (parts[2] === 'missions') {
          const id = decodeSafeId(parts[3]);
          if (isRead) {
            const payload = storage.getMissionJsonBuffer ? await storage.getMissionJsonBuffer(id) : await storage.getMission(id);
            if (!payload) throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
            return Buffer.isBuffer(payload) ? sendJsonBuffer(res, 200, payload) : sendJson(res, 200, payload);
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req, maxJsonBodyBytes); // Read & validate before per-ID lock (S-05)
            validateMissionPayload(body, { forcedId: id });
            const saved = await mutex.run(`mission:${id}`, async () => {
              const existing = await storage.getMission(id);
              if (!existing) throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
              return storage.saveMission(validateMissionPayload(body, { forcedId: id, existingCreatedAt: existing.createdAt }));
            });
            return sendJson(res, 200, saved);
          }
        }
      }
    }
    throw new HttpError(404, 'NOT_FOUND', `Route not found: ${method} ${pathname}`);
  };

  const server = createServer((req, res) => { handleRequest(req, res).catch((err) => { if (!res.writableEnded) sendError(res, err); }); });

  return {
    server, storage,
    listen(port = 3100, host?: string) {
      return new Promise((resolveListen, rejectListen) => {
        const onError = (err: Error) => { server.off('error', onError); rejectListen(err); };
        server.once('error', onError);
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const actualHost = typeof addr === 'object' && addr ? addr.address : (host ?? 'localhost');
          const display = actualHost === '::' || actualHost === '0.0.0.0' ? 'localhost' : actualHost.includes(':') ? `[${actualHost}]` : actualHost;
          resolveListen({ port: actualPort, host: actualHost, url: `http://${display}:${actualPort}` });
        };
        const cleanHost = host?.trim();
        if (cleanHost) server.listen(port, cleanHost, onListening);
        else server.listen(port, onListening); // Dual-stack bind for localhost (R3-06)
      });
    },
    close() { return new Promise((resClose, rejClose) => server.close((e) => (e ? rejClose(e) : resClose()))); },
  };
}
