import { attachChildBridge, type ChildBridgeHandle } from '@open-wayline/sdk/child-bridge';
import {
  normalizeOrigin,
  type BridgeMissionPayload,
  type BridgeNoFlyZone,
} from '@open-wayline/sdk/protocol';
import type { Mission, MissionType, NoFlyZone } from '@open-wayline/core';
import { setLocale } from '../i18n';
import { createCampusPresetMission } from '../data/sampleMissions';
import {
  applyTheme,
  compileKmzSnapshot,
  importKmzBytes,
  load3DTilesUrl,
  loadMissionIntoEditor,
  mission,
  sanitizeKmzFileName,
  setBasemap,
  setBridgeObserver,
  setNoFlyZones,
} from '../store/studioStore';

const VALID_MISSION_TYPES = new Set<MissionType>([
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'facade',
  'mappingPrism',
  'mappingCylinder',
  'surfaceInspect',
  'targetDetection',
]);

export function normalizeBridgeMission(payload: BridgeMissionPayload): Mission {
  const rawType = payload.type as MissionType;
  const safeType: MissionType = VALID_MISSION_TYPES.has(rawType) ? rawType : 'waypoint';
  const base = createCampusPresetMission(safeType, payload.droneId || 'm4e');
  const incoming = payload as Partial<Mission>;

  const merged: Mission = {
    ...base,
    ...incoming,
    id: payload.id || base.id,
    name: payload.name || base.name,
    type: safeType,
    droneId: payload.droneId || base.droneId,
    config: {
      ...base.config,
      ...(incoming.config ?? {}),
      takeoffPoint: {
        ...base.config.takeoffPoint,
        ...(incoming.config?.takeoffPoint ?? {}),
      },
    },
    waypoints: Array.isArray(payload.waypoints)
      ? (payload.waypoints as Mission['waypoints']).map((wp, idx) => ({
          ...wp,
          id: wp.id || `wp_bridge_${idx}`,
          index: typeof wp.index === 'number' ? wp.index : idx,
          actions: Array.isArray(wp.actions) ? wp.actions : [],
        }))
      : base.waypoints,
  };

  if (base.areaParams || incoming.areaParams) {
    const baseArea = base.areaParams ?? createCampusPresetMission('mapping2d').areaParams!;
    merged.areaParams = {
      ...baseArea,
      ...(incoming.areaParams ?? {}),
      polygon: Array.isArray(incoming.areaParams?.polygon)
        ? incoming.areaParams!.polygon
        : baseArea.polygon,
    };
  }
  if (base.stripParams || incoming.stripParams) {
    const baseStrip = base.stripParams ?? createCampusPresetMission('mappingStrip').stripParams!;
    merged.stripParams = {
      ...baseStrip,
      ...(incoming.stripParams ?? {}),
      polyline: Array.isArray(incoming.stripParams?.polyline)
        ? incoming.stripParams!.polyline
        : baseStrip.polyline,
    };
  }
  if (base.facadeParams || incoming.facadeParams) {
    const baseFacade = base.facadeParams ?? createCampusPresetMission('facade').facadeParams!;
    merged.facadeParams = {
      ...baseFacade,
      ...(incoming.facadeParams ?? {}),
      baseline: Array.isArray(incoming.facadeParams?.baseline)
        ? incoming.facadeParams!.baseline
        : baseFacade.baseline,
    };
  }
  if (base.solidParams || incoming.solidParams) {
    const baseSolid = base.solidParams ?? createCampusPresetMission('mappingPrism').solidParams!;
    merged.solidParams = {
      ...baseSolid,
      ...(incoming.solidParams ?? {}),
      center: incoming.solidParams?.center ?? baseSolid.center,
    };
  }
  if (base.surfaceInspectParams || incoming.surfaceInspectParams) {
    const baseSurf =
      base.surfaceInspectParams ??
      createCampusPresetMission('surfaceInspect').surfaceInspectParams!;
    merged.surfaceInspectParams = {
      ...baseSurf,
      ...(incoming.surfaceInspectParams ?? {}),
      volumes: Array.isArray(incoming.surfaceInspectParams?.volumes)
        ? incoming.surfaceInspectParams!.volumes
        : baseSurf.volumes,
    };
  }
  if (base.patrolParams || incoming.patrolParams) {
    const basePatrol =
      base.patrolParams ?? createCampusPresetMission('targetDetection').patrolParams!;
    merged.patrolParams = {
      ...basePatrol,
      ...(incoming.patrolParams ?? {}),
      route: Array.isArray(incoming.patrolParams?.route)
        ? incoming.patrolParams!.route
        : basePatrol.route,
      polygon: Array.isArray(incoming.patrolParams?.polygon)
        ? incoming.patrolParams!.polygon
        : basePatrol.polygon,
      targetTypes: Array.isArray(incoming.patrolParams?.targetTypes)
        ? incoming.patrolParams!.targetTypes
        : basePatrol.targetTypes,
    };
  }

  return merged;
}

function normalizeBridgeNfz(z: BridgeNoFlyZone): NoFlyZone {
  return {
    id: z.id,
    name: z.name,
    polygon: z.polygon.map((p) => ({ lng: p.lng, lat: p.lat })),
    minAltM: z.minAltM,
    maxAltM: z.maxAltM,
    severity: z.severity,
    source: z.source ?? 'sdk-host',
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function isPrivateLanIpv4Hostname(hostname: string): boolean {
  const parts = hostname.trim().split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const a = octets[0]!;
  const b = octets[1]!;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function isLocalOrLanDevHostname(hostname: string): boolean {
  return isLoopbackHostname(hostname) || isPrivateLanIpv4Hostname(hostname);
}

/**
 * Resolves the strict `allowedParentOrigins` allowlist for the embedded iframe bridge.
 * 1. Explicit `VITE_ALLOWED_PARENT_ORIGINS` (comma-separated http(s) origins) takes full precedence.
 * 2. Otherwise defaults strictly to same-origin (`locationOrigin`), allowing an additional
 *    `http:` loopback `?parentOrigin=` ONLY when the editor itself is served on loopback
 *    (supports local cross-port demos such as `embed-host.html` without weakening production origin security).
 */
export function resolveBridgeAllowedParentOrigins(options: {
  envOrigins?: string;
  locationOrigin: string;
  locationHostname: string;
  search: string;
}): string[] {
  const configured = (options.envOrigins ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (configured.length > 0) {
    const valid: string[] = [];
    for (const candidate of configured) {
      try {
        valid.push(normalizeOrigin(candidate));
      } catch {
        // Ignore malformed or wildcard entries
      }
    }
    if (valid.length > 0) {
      return Array.from(new Set(valid));
    }
  }

  const origins: string[] = [];
  if (options.locationOrigin && options.locationOrigin !== 'null') {
    origins.push(normalizeOrigin(options.locationOrigin));
  }

  if (isLocalOrLanDevHostname(options.locationHostname) && options.search) {
    const hint = new URLSearchParams(options.search).get('parentOrigin');
    if (hint) {
      try {
        const parsed = new URL(hint.trim());
        if (parsed.protocol === 'http:' && isLocalOrLanDevHostname(parsed.hostname)) {
          origins.push(normalizeOrigin(parsed.origin));
        }
      } catch {
        // Ignore invalid parentOrigin query hint
      }
    }
  }

  return Array.from(new Set(origins));
}

/**
 * Extracts an explicit boolean `djiStrictMode` override from an SDK `exportKmz` payload.
 * Returns `undefined` when omitted (e.g. `{}`) so the editor inherits the active UI toggle.
 */
export function resolveBridgeExportStrictMode(payload: unknown): boolean | undefined {
  if (
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { djiStrictMode?: unknown }).djiStrictMode === 'boolean'
  ) {
    return (payload as { djiStrictMode: boolean }).djiStrictMode;
  }
  return undefined;
}

let activeBridge: ChildBridgeHandle | null = null;
let readyEmitted = false;

/**
 * Attaches the origin-verified `@open-wayline/sdk` iframe postMessage bridge
 * whenever OpenWayline is loaded in embedded mode (`?embed=1` or inside an iframe).
 */
export function initSdkBridge(options?: { deferReady?: boolean }): ChildBridgeHandle | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const embedded = params.get('embed') === '1' || window.parent !== window;
  if (!embedded) return null;

  try {
    const allowedParentOrigins = resolveBridgeAllowedParentOrigins({
      envOrigins: import.meta.env.VITE_ALLOWED_PARENT_ORIGINS,
      locationOrigin: window.location.origin,
      locationHostname: window.location.hostname,
      search: window.location.search,
    });
    if (allowedParentOrigins.length === 0) {
      return null;
    }

    const bridge = attachChildBridge({
      allowedParentOrigins,
      capabilities: [
        'wpml-1.0.6',
        '3d-tiles',
        'geotiff-dem',
        'enu-gizmo',
        'fov-frustum',
        'fpv-simulator',
        'offline-grid',
      ],
      handlers: {
        loadMission: ({ mission: incoming }) => {
          const normalized = normalizeBridgeMission(incoming);
          loadMissionIntoEditor(normalized, true);
          return { loaded: true, missionId: normalized.id };
        },
        getMission: () => ({
          mission: JSON.parse(JSON.stringify(mission.value)) as BridgeMissionPayload,
        }),
        importKmz: async ({ kmzBytes: bytes }) => {
          const res = await importKmzBytes(bytes);
          return {
            mission: JSON.parse(JSON.stringify(res.mission)) as BridgeMissionPayload,
            warnings: res.warnings,
          };
        },
        exportKmz: async (payload) => {
          const strict = resolveBridgeExportStrictMode(payload);
          const result = await compileKmzSnapshot(
            strict !== undefined ? { djiStrictMode: strict } : undefined,
          );
          if (result.waypointCount === 0) {
            throw new Error('EMPTY_WAYLINE: Cannot export KMZ when mission contains 0 waypoints');
          }
          if (result.distinctWaypointCount < 2) {
            throw new Error(
              'INSUFFICIENT_WAYPOINTS: Cannot export KMZ when mission has fewer than 2 distinct waypoints (>= 0.6m apart)',
            );
          }
          return {
            kmzBytes: result.kmzBytes,
            fileName: result.fileName,
            sizeBytes: result.kmzBytes.byteLength,
            templateKml: result.templateKml,
            waylinesWpml: result.waylinesWpml,
            djiCompliance: result.djiCompliance,
          };
        },
        setTheme: ({ theme: nextTheme }) => {
          applyTheme(nextTheme);
          return { theme: nextTheme };
        },
        setLocale: ({ locale: nextLocale }) => {
          setLocale(nextLocale);
          return { locale: nextLocale };
        },
        setBasemap: ({ config }) => {
          setBasemap(config);
          return { provider: config.provider };
        },
        load3DTiles: async ({ url, name }) => {
          await load3DTilesUrl(url, name, true);
          return { loaded: true, url, name };
        },
        setNoFlyZones: ({ nfzs: incoming }) => {
          const mapped = incoming.map(normalizeBridgeNfz);
          setNoFlyZones(mapped);
          return { count: mapped.length };
        },
      },
    });

    setBridgeObserver({
      onMissionCompiled: (m, c) => {
        bridge.emit('missionChange', {
          mission: JSON.parse(JSON.stringify(m)) as BridgeMissionPayload,
          stats: {
            totalDistanceM: c.stats.totalDistanceM,
            horizontalDistanceM: c.stats.horizontalDistanceM,
            verticalDistanceM: c.stats.verticalDistanceM,
            estimatedDurationSec: c.stats.estimatedDurationSec,
            waypointCount: c.stats.waypointCount,
            photoCount: c.stats.photoCount,
            estimatedGsdCm: c.stats.estimatedGsdCm,
            areaSqm: c.stats.areaSqm,
            minAltitudeM: c.stats.minAltitudeM,
            maxAltitudeM: c.stats.maxAltitudeM,
            minAglM: c.stats.minAglM,
            estimatedBatteryPct: c.stats.estimatedBatteryPct,
            recommendedBatteries: c.stats.recommendedBatteries,
          },
        });
        bridge.emit('validationChange', {
          passed: c.safety.passed,
          errorCount: c.safety.errorCount,
          warningCount: c.safety.warningCount,
          infoCount: c.safety.infoCount,
          issues: c.safety.issues,
          domainStatus: c.safety.domainStatus,
        });
      },
      onSaveRequested: (m, bytes) => {
        bridge.emit('saveRequest', {
          mission: JSON.parse(JSON.stringify(m)) as BridgeMissionPayload,
          kmzBytes: bytes ?? undefined,
          fileName: sanitizeKmzFileName(m.name),
        });
      },
    });

    activeBridge = bridge;
    readyEmitted = false;
    if (!options?.deferReady) {
      readyEmitted = true;
      bridge.emitReady();
    }
    return bridge;
  } catch {
    return null;
  }
}

export function emitSdkBridgeReady(): void {
  if (activeBridge && !readyEmitted) {
    readyEmitted = true;
    activeBridge.emitReady();
  }
}

export function destroySdkBridge(): void {
  setBridgeObserver(null);
  readyEmitted = false;
  if (activeBridge) {
    activeBridge.destroy();
    activeBridge = null;
  }
}
