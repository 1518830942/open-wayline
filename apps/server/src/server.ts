/**
 * @open-wayline/server — Zero-External-DB Lightweight Mission & KMZ Validation HTTP Server
 *
 * Implements the OpenAPI 3.1 contract in `apps/server/openapi.yaml` using Node's
 * built-in `node:http` module and `@open-wayline/core`.
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileMissionToKmz,
  countDistinctExecutableWaypoints,
  parseKmzToMission,
  validateDjiWpmlCompliance,
  validateMissionSafety,
  type NoFlyZone,
  type SafetyValidatorOptions,
} from '@open-wayline/core';
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_JSON_BODY_BYTES,
  HttpError,
  applyCorsHeaders,
  readJsonBody,
  readKmzUpload,
  sanitizeDownloadFilename,
  sendError,
  sendJson,
  sendJsonBuffer,
} from './http-utils.js';
import { FileStorageAdapter, type NoFlyZoneRecord, type StorageAdapter } from './storage.js';
import {
  extractOptionalSafetyOptions,
  isValidModelAssetType,
  normalizeSafeId,
  validateMissionPayload,
  validateModelAssetPayload,
  validateNoFlyZonePayload,
} from './validators.js';

export const SERVER_VERSION = '1.3.1';

function isTruthyQueryFlag(value: string | null): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

export interface OpenWaylineServerOptions {
  /** Custom StorageAdapter (defaults to FileStorageAdapter under `.openwayline-data/`) */
  storage?: StorageAdapter;
  /** Data directory when using the default FileStorageAdapter */
  dataDir?: string;
  /** CORS Access-Control-Allow-Origin policy (default: "*") */
  corsOrigin?: string;
  /** Maximum upload payload size in bytes (default: 50 MiB) */
  maxBodyBytes?: number;
}

export interface OpenWaylineServerHandle {
  readonly server: Server;
  readonly storage: StorageAdapter;
  listen(port?: number, host?: string): Promise<{ port: number; host: string; url: string }>;
  close(): Promise<void>;
}

const OPENAPI_PATH = resolve(fileURLToPath(new URL('..', import.meta.url)), 'openapi.yaml');

/**
 * Per-resource-key async mutex preventing TOCTOU races between concurrent
 * POST / PUT / DELETE calls targeting the same resource ID.
 */
class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    const nextChain = prev.then(() => current);
    this.chains.set(key, nextChain);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === nextChain) {
        this.chains.delete(key);
      }
    }
  }
}

interface CachedCompiledKmz {
  kmzBuffer: Buffer;
  contentDisposition: string;
  contentLength: string;
  waypointsHeader: string;
  safetyPassedHeader: string;
  djiCompliantHeader: string;
  djiScoreHeader: string;
}

/**
 * Bounded byte-aware LRU cache for compiled `.kmz` archives.
 */
class LruKmzCache {
  private readonly map = new Map<string, CachedCompiledKmz>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;

  constructor(maxEntries = 128, maxBytes = 64 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get(key: string): CachedCompiledKmz | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used tail
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedCompiledKmz): void {
    const size = entry.kmzBuffer.byteLength;
    if (size > this.maxBytes) return;

    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.kmzBuffer.byteLength;
      this.map.delete(key);
    }

    while (
      this.map.size > 0 &&
      (this.map.size >= this.maxEntries || this.totalBytes + size > this.maxBytes)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (evicted) {
        this.totalBytes -= evicted.kmzBuffer.byteLength;
      }
    }

    this.map.set(key, entry);
    this.totalBytes += size;
  }
}

function hashJsonPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function matchPath(pathname: string, pattern: RegExp): RegExpMatchArray | null {
  return pathname.match(pattern);
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'INVALID_PATH_PARAM', 'Malformed percent-encoding in resource ID.');
  }
}

export function createOpenWaylineServer(
  options: OpenWaylineServerOptions = {},
): OpenWaylineServerHandle {
  const storage = options.storage ?? new FileStorageAdapter(options.dataDir);
  const corsOrigin = options.corsOrigin ?? '*';
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxJsonBodyBytes = Math.min(maxBodyBytes, DEFAULT_MAX_JSON_BODY_BYTES);
  const mutex = new KeyedMutex();
  const kmzCache = new LruKmzCache(128, 64 * 1024 * 1024);

  let cachedOpenApiBuf: Buffer | null = null;

  const writeCachedKmzResponse = (res: ServerResponse, entry: CachedCompiledKmz): void => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
    res.setHeader('Content-Disposition', entry.contentDisposition);
    res.setHeader('Content-Length', entry.contentLength);
    res.setHeader('X-OpenWayline-Waypoints', entry.waypointsHeader);
    res.setHeader('X-OpenWayline-Safety-Passed', entry.safetyPassedHeader);
    res.setHeader('X-OpenWayline-Dji-Compliant', entry.djiCompliantHeader);
    res.setHeader('X-OpenWayline-Dji-Score', entry.djiScoreHeader);
    res.end(entry.kmzBuffer);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyCorsHeaders(req, res, corsOrigin);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Fast zero-URL-allocation path parsing for standard origin-form targets;
    // falls back to WHATWG URL parser for absolute-form targets (never touches Host header — S-07)
    const rawUrl = req.url ?? '/';
    let pathname: string;
    let searchParams: URLSearchParams | null = null;
    if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) {
      const qIdx = rawUrl.indexOf('?');
      const hIdx = rawUrl.indexOf('#');
      const pathEnd =
        qIdx !== -1 && hIdx !== -1
          ? Math.min(qIdx, hIdx)
          : qIdx !== -1
            ? qIdx
            : hIdx !== -1
              ? hIdx
              : rawUrl.length;
      const rawPath = rawUrl.slice(0, pathEnd);
      pathname = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') || '/' : rawPath || '/';
      if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
        const querySlice = hIdx !== -1 ? rawUrl.slice(qIdx + 1, hIdx) : rawUrl.slice(qIdx + 1);
        searchParams = new URLSearchParams(querySlice);
      }
    } else {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        throw new HttpError(400, 'INVALID_URL', 'Malformed request target URL.');
      }
      pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
      searchParams = parsedUrl.searchParams;
    }

    // ---- Health & OpenAPI ----

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        status: 'ok',
        service: 'open-wayline-server',
        version: SERVER_VERSION,
        storage: storage.kind,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/openapi.yaml') {
      if (!cachedOpenApiBuf) {
        const yamlText = await readFile(OPENAPI_PATH, 'utf8');
        cachedOpenApiBuf = Buffer.from(yamlText, 'utf8');
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
      res.setHeader('Content-Length', String(cachedOpenApiBuf.byteLength));
      res.end(cachedOpenApiBuf);
      return;
    }

    // ---- Missions CRUD ----

    if (pathname === '/api/missions') {
      if (method === 'GET') {
        if (storage.listMissionsJsonBuffer) {
          const buf = await storage.listMissionsJsonBuffer();
          sendJsonBuffer(res, 200, buf);
          return;
        }
        const items = await storage.listMissions();
        sendJson(res, 200, { items, total: items.length });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, maxJsonBodyBytes);
        const record = validateMissionPayload(body);
        const saved = await mutex.run(`mission:${record.id}`, async () => {
          const existing = await storage.getMission(record.id);
          if (existing) {
            throw new HttpError(
              409,
              'MISSION_ALREADY_EXISTS',
              `Mission "${record.id}" already exists. Use PUT /api/missions/${record.id} to update it.`,
            );
          }
          return storage.saveMission(record);
        });
        sendJson(res, 201, saved);
        return;
      }
    }

    const missionKmzMatch = matchPath(pathname, /^\/api\/missions\/([^/]+)\/kmz$/);
    if (missionKmzMatch && method === 'GET') {
      const id = normalizeSafeId(decodePathParam(missionKmzMatch[1]!));
      const mission = await storage.getMission(id);
      if (!mission) {
        throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
      }

      const includeNfz = searchParams?.get('includeNfz') !== 'false';
      const djiStrictMode =
        isTruthyQueryFlag(searchParams?.get('djiStrict') ?? null) ||
        isTruthyQueryFlag(searchParams?.get('djiStrictMode') ?? null);

      let storedNfzs: NoFlyZoneRecord[] = [];
      let nfzCacheKey = 'nfz:off';
      if (includeNfz) {
        if (storage.listNoFlyZonesWithRevision) {
          const nfzState = await storage.listNoFlyZonesWithRevision();
          storedNfzs = nfzState.items;
          nfzCacheKey = `nfz:rev:${nfzState.revision}`;
        } else {
          storedNfzs = await storage.listNoFlyZones();
          nfzCacheKey = `nfz:hash:${hashJsonPayload(storedNfzs)}`;
        }
      }

      const missionToken = storage.getMissionCacheToken
        ? storage.getMissionCacheToken(mission)
        : `${mission.updatedAt}:${hashJsonPayload(mission)}`;
      const cacheKey = `${mission.id}\0${missionToken}\0${nfzCacheKey}\0${djiStrictMode ? '1' : '0'}`;

      const cachedKmz = kmzCache.get(cacheKey);
      if (cachedKmz) {
        writeCachedKmzResponse(res, cachedKmz);
        return;
      }

      const missionNfzIds = mission.noFlyZones?.length
        ? new Set(mission.noFlyZones.map((m) => m.id))
        : null;
      const mergedNfzs: NoFlyZone[] = [
        ...(mission.noFlyZones ?? []),
        ...(missionNfzIds ? storedNfzs.filter((s) => !missionNfzIds.has(s.id)) : storedNfzs),
      ];

      let compiled;
      try {
        compiled = compileMissionToKmz(mission, {
          noFlyZones: mergedNfzs.length > 0 ? mergedNfzs : undefined,
          djiStrictMode,
        });
      } catch (err) {
        throw new HttpError(
          400,
          'MISSION_COMPILE_FAILED',
          `Unable to compile mission "${id}" to KMZ: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (compiled.compiled.waypoints.length === 0) {
        throw new HttpError(
          400,
          'EMPTY_WAYLINE',
          `Mission "${id}" contains zero executable waypoints and cannot be exported as a KMZ archive.`,
        );
      }

      if (
        countDistinctExecutableWaypoints(
          compiled.compiled.waypoints,
          mission.config.heightMode,
        ) < 2
      ) {
        throw new HttpError(
          400,
          'INSUFFICIENT_WAYPOINTS',
          `Mission "${id}" compiles to fewer than 2 distinct waypoints (>= 0.6 m apart) and cannot be executed by DJI flight controllers.`,
        );
      }

      const fileName = sanitizeDownloadFilename(mission.name, mission.id);
      const kmzBuffer = Buffer.from(
        compiled.kmzBytes.buffer,
        compiled.kmzBytes.byteOffset,
        compiled.kmzBytes.byteLength,
      );

      const cacheEntry: CachedCompiledKmz = {
        kmzBuffer,
        contentDisposition: `attachment; filename="${fileName}"`,
        contentLength: String(kmzBuffer.byteLength),
        waypointsHeader: String(compiled.compiled.waypoints.length),
        safetyPassedHeader: String(compiled.safety.passed),
        djiCompliantHeader: String(compiled.djiCompliance.compliant),
        djiScoreHeader: String(compiled.djiCompliance.score),
      };
      kmzCache.set(cacheKey, cacheEntry);
      writeCachedKmzResponse(res, cacheEntry);
      return;
    }

    const missionByIdMatch = matchPath(pathname, /^\/api\/missions\/([^/]+)$/);
    if (missionByIdMatch) {
      const id = normalizeSafeId(decodePathParam(missionByIdMatch[1]!));

      if (method === 'GET') {
        if (storage.getMissionJsonBuffer) {
          const buf = await storage.getMissionJsonBuffer(id);
          if (!buf) {
            throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
          }
          sendJsonBuffer(res, 200, buf);
          return;
        }
        const mission = await storage.getMission(id);
        if (!mission) {
          throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
        }
        sendJson(res, 200, mission);
        return;
      }

      if (method === 'PUT') {
        // Read & validate request body BEFORE acquiring per-ID lock to eliminate TOCTOU races
        const body = await readJsonBody(req, maxJsonBodyBytes);
        validateMissionPayload(body, { forcedId: id });

        const saved = await mutex.run(`mission:${id}`, async () => {
          const existing = await storage.getMission(id);
          if (!existing) {
            throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
          }
          const updated = validateMissionPayload(body, {
            forcedId: id,
            existingCreatedAt: existing.createdAt,
          });
          return storage.saveMission(updated);
        });
        sendJson(res, 200, saved);
        return;
      }

      if (method === 'DELETE') {
        const deleted = await mutex.run(`mission:${id}`, () => storage.deleteMission(id));
        if (!deleted) {
          throw new HttpError(404, 'MISSION_NOT_FOUND', `Mission "${id}" was not found.`);
        }
        sendJson(res, 200, { deleted: true, id });
        return;
      }
    }

    // ---- Stateless KMZ Validation & Parsing ----

    if (pathname === '/api/kmz/validate' && method === 'POST') {
      const { kmzBytes, extraJson } = await readKmzUpload(req, maxBodyBytes);
      const { noFlyZones: requestNfzs, safetyLimits } = extractOptionalSafetyOptions(extraJson);
      const strictTemplate =
        isTruthyQueryFlag(searchParams?.get('strictTemplate') ?? null) ||
        extraJson?.strictTemplate === true;

      let parsed;
      try {
        parsed = parseKmzToMission(kmzBytes);
      } catch (err) {
        throw new HttpError(
          400,
          'INVALID_KMZ',
          `Failed to parse KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const useStoredNfz = isTruthyQueryFlag(searchParams?.get('useStoredNfz') ?? null);
      const storedNfzs = useStoredNfz ? await storage.listNoFlyZones() : [];
      const mergedNfzs: NoFlyZone[] = [
        ...(parsed.mission.noFlyZones ?? []),
        ...(requestNfzs ?? []),
        ...storedNfzs,
      ];

      const validatorOptions: SafetyValidatorOptions = {
        ...safetyLimits,
        ...(mergedNfzs.length > 0 ? { noFlyZones: mergedNfzs } : {}),
      };

      const safety =
        mergedNfzs.length > 0 || safetyLimits
          ? validateMissionSafety(
              parsed.mission,
              parsed.compiled.waypoints,
              parsed.compiled.stats,
              validatorOptions,
            )
          : parsed.compiled.safety;

      const djiCompliance = validateDjiWpmlCompliance(kmzBytes, { strictTemplate });

      sendJson(res, 200, {
        valid: safety.passed && djiCompliance.compliant,
        safety,
        djiCompliance,
        issues: safety.issues,
        stats: parsed.compiled.stats,
        summary: {
          id: parsed.mission.id,
          name: parsed.mission.name,
          type: parsed.mission.type,
          wpmlTemplateType: parsed.compiled.wpmlTemplateType,
          droneId: parsed.mission.droneId,
          droneName: parsed.compiled.drone.name,
          heightMode: parsed.mission.config.heightMode,
          waypointCount: parsed.compiled.stats.waypointCount,
          photoCount: parsed.compiled.stats.photoCount,
          totalDistanceM: parsed.compiled.stats.totalDistanceM,
          estimatedDurationSec: parsed.compiled.stats.estimatedDurationSec,
        },
        warnings: parsed.warnings,
      });
      return;
    }

    if (pathname === '/api/kmz/parse' && method === 'POST') {
      const { kmzBytes, extraJson } = await readKmzUpload(req, maxBodyBytes);
      const strictTemplate =
        isTruthyQueryFlag(searchParams?.get('strictTemplate') ?? null) ||
        extraJson?.strictTemplate === true;

      let parsed;
      try {
        parsed = parseKmzToMission(kmzBytes);
      } catch (err) {
        throw new HttpError(
          400,
          'INVALID_KMZ',
          `Failed to parse KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const djiCompliance = validateDjiWpmlCompliance(kmzBytes, { strictTemplate });

      sendJson(res, 200, {
        mission: parsed.mission,
        compiled: parsed.compiled,
        stats: parsed.compiled.stats,
        safety: parsed.compiled.safety,
        djiCompliance,
        templateKml: parsed.templateKml,
        waylinesWpml: parsed.waylinesWpml,
        warnings: parsed.warnings,
      });
      return;
    }

    // ---- No-Fly Zones ----

    if (pathname === '/api/nfz') {
      if (method === 'GET') {
        if (storage.listNoFlyZonesJsonBuffer) {
          const buf = await storage.listNoFlyZonesJsonBuffer();
          sendJsonBuffer(res, 200, buf);
          return;
        }
        const items = await storage.listNoFlyZones();
        sendJson(res, 200, { items, total: items.length });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, maxJsonBodyBytes);
        const record = validateNoFlyZonePayload(body);
        const saved = await mutex.run(`nfz:${record.id}`, async () => {
          const existing = await storage.getNoFlyZone(record.id);
          if (existing) {
            throw new HttpError(
              409,
              'NFZ_ALREADY_EXISTS',
              `No-Fly Zone "${record.id}" already exists.`,
            );
          }
          return storage.saveNoFlyZone(record);
        });
        sendJson(res, 201, saved);
        return;
      }
    }

    const nfzByIdMatch = matchPath(pathname, /^\/api\/nfz\/([^/]+)$/);
    if (nfzByIdMatch && method === 'DELETE') {
      const id = normalizeSafeId(decodePathParam(nfzByIdMatch[1]!));
      const deleted = await mutex.run(`nfz:${id}`, () => storage.deleteNoFlyZone(id));
      if (!deleted) {
        throw new HttpError(404, 'NFZ_NOT_FOUND', `No-Fly Zone "${id}" was not found.`);
      }
      sendJson(res, 200, { deleted: true, id });
      return;
    }

    // ---- 3D Models / DEM Catalog ----

    if (pathname === '/api/models') {
      if (method === 'GET') {
        const assetTypeParam = searchParams?.get('assetType') ?? null;
        if (assetTypeParam && !isValidModelAssetType(assetTypeParam)) {
          throw new HttpError(
            400,
            'INVALID_ASSET_TYPE',
            `Invalid assetType filter "${assetTypeParam}".`,
          );
        }
        const validType = assetTypeParam
          ? (assetTypeParam as Parameters<typeof storage.listModels>[0])
          : undefined;
        if (storage.listModelsJsonBuffer) {
          const buf = await storage.listModelsJsonBuffer(validType);
          sendJsonBuffer(res, 200, buf);
          return;
        }
        const items = await storage.listModels(validType);
        sendJson(res, 200, { items, total: items.length });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, maxJsonBodyBytes);
        const record = validateModelAssetPayload(body);
        const saved = await mutex.run(`model:${record.id}`, async () => {
          const existing = await storage.getModel(record.id);
          if (existing) {
            throw new HttpError(
              409,
              'MODEL_ALREADY_EXISTS',
              `Model asset "${record.id}" already exists.`,
            );
          }
          return storage.saveModel(record);
        });
        sendJson(res, 201, saved);
        return;
      }
    }

    const modelByIdMatch = matchPath(pathname, /^\/api\/models\/([^/]+)$/);
    if (modelByIdMatch && method === 'DELETE') {
      const id = normalizeSafeId(decodePathParam(modelByIdMatch[1]!));
      const deleted = await mutex.run(`model:${id}`, () => storage.deleteModel(id));
      if (!deleted) {
        throw new HttpError(404, 'MODEL_NOT_FOUND', `Model asset "${id}" was not found.`);
      }
      sendJson(res, 200, { deleted: true, id });
      return;
    }

    throw new HttpError(404, 'NOT_FOUND', `Route not found: ${method} ${pathname}`);
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.writableEnded) {
        sendError(res, err);
      }
    });
  });

  return {
    server,
    storage,
    listen(port = 3100, host?: string) {
      return new Promise((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          server.off('error', onError);
          rejectListen(err);
        };
        server.once('error', onError);
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          const actualHost =
            typeof addr === 'object' && addr ? addr.address : (host ?? 'localhost');
          const displayHost =
            actualHost === '::' || actualHost === '0.0.0.0'
              ? 'localhost'
              : actualHost.includes(':')
                ? `[${actualHost}]`
                : actualHost;
          resolveListen({
            port: actualPort,
            host: actualHost,
            url: `http://${displayHost}:${actualPort}`,
          });
        };
        const cleanHost = host?.trim();
        if (cleanHost) {
          server.listen(port, cleanHost, onListening);
        } else {
          // Dual-stack bind (accepts both IPv6 [::1] and IPv4 127.0.0.1 for `localhost`)
          server.listen(port, onListening);
        }
      });
    },
    close() {
      return new Promise((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}
