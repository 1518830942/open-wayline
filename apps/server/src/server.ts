/**
 * @open-wayline/server — Zero-External-DB Lightweight Mission & KMZ Validation HTTP Server
 *
 * Implements the OpenAPI 3.1 contract in `apps/server/openapi.yaml` using Node's
 * built-in `node:http` module and `@open-wayline/core`.
 */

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
} from './http-utils.js';
import { FileStorageAdapter, type StorageAdapter } from './storage.js';
import {
  extractOptionalSafetyOptions,
  isValidModelAssetType,
  normalizeSafeId,
  validateMissionPayload,
  validateModelAssetPayload,
  validateNoFlyZonePayload,
} from './validators.js';

export const SERVER_VERSION = '1.4.0';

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

  let cachedOpenApiYaml: string | null = null;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyCorsHeaders(req, res, corsOrigin);

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Parse request target against static origin so malformed Host headers never cause 500s
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      throw new HttpError(400, 'INVALID_URL', 'Malformed request target URL.');
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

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
      if (!cachedOpenApiYaml) {
        cachedOpenApiYaml = await readFile(OPENAPI_PATH, 'utf8');
      }
      const buf = Buffer.from(cachedOpenApiYaml, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/yaml; charset=utf-8');
      res.setHeader('Content-Length', String(buf.byteLength));
      res.end(buf);
      return;
    }

    // ---- Missions CRUD ----

    if (pathname === '/api/missions') {
      if (method === 'GET') {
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

      const includeNfz = url.searchParams.get('includeNfz') !== 'false';
      const djiStrictMode =
        isTruthyQueryFlag(url.searchParams.get('djiStrict')) ||
        isTruthyQueryFlag(url.searchParams.get('djiStrictMode'));
      const storedNfzs = includeNfz ? await storage.listNoFlyZones() : [];
      const mergedNfzs: NoFlyZone[] = [
        ...(mission.noFlyZones ?? []),
        ...storedNfzs.filter((s) => !(mission.noFlyZones ?? []).some((m) => m.id === s.id)),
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

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', String(kmzBuffer.byteLength));
      res.setHeader('X-OpenWayline-Waypoints', String(compiled.compiled.waypoints.length));
      res.setHeader('X-OpenWayline-Safety-Passed', String(compiled.safety.passed));
      res.setHeader('X-OpenWayline-Dji-Compliant', String(compiled.djiCompliance.compliant));
      res.setHeader('X-OpenWayline-Dji-Score', String(compiled.djiCompliance.score));
      res.end(kmzBuffer);
      return;
    }

    const missionByIdMatch = matchPath(pathname, /^\/api\/missions\/([^/]+)$/);
    if (missionByIdMatch) {
      const id = normalizeSafeId(decodePathParam(missionByIdMatch[1]!));

      if (method === 'GET') {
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
        isTruthyQueryFlag(url.searchParams.get('strictTemplate')) ||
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

      const useStoredNfz = isTruthyQueryFlag(url.searchParams.get('useStoredNfz'));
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
        isTruthyQueryFlag(url.searchParams.get('strictTemplate')) ||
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
        const assetTypeParam = url.searchParams.get('assetType');
        if (assetTypeParam && !isValidModelAssetType(assetTypeParam)) {
          throw new HttpError(
            400,
            'INVALID_ASSET_TYPE',
            `Invalid assetType filter "${assetTypeParam}".`,
          );
        }
        const items = await storage.listModels(
          assetTypeParam ? (assetTypeParam as Parameters<typeof storage.listModels>[0]) : undefined,
        );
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
