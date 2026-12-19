import { attachChildBridge, type ChildBridgeHandle } from '@open-wayline/sdk/child-bridge';
import { normalizeOrigin, type BridgeMissionPayload, type BridgeNoFlyZone } from '@open-wayline/sdk/protocol';
import type { Mission, MissionType, NoFlyZone } from '@open-wayline/core';
import { setLocale } from '../i18n';
import { createCampusPresetMission } from '../data/sampleMissions';
import { cloneMissionFast } from '../utils/missionClone';
import {
  applyTheme, compileKmzSnapshot, importKmzBytes, load3DTilesUrl, loadMissionIntoEditor,
  mission, sanitizeKmzFileName, setBasemap, setBridgeObserver, setNoFlyZones,
} from '../store/studioStore';

const VALID_TYPES = new Set<MissionType>([
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const isLoopback = (host: string): boolean => LOOPBACK_HOSTS.has(host.toLowerCase());

function normalizeBridgeMission(payload: BridgeMissionPayload): Mission {
  const safeType: MissionType = VALID_TYPES.has(payload.type as MissionType) ? (payload.type as MissionType) : 'waypoint';
  const base = createCampusPresetMission(safeType, payload.droneId || 'm4e');
  return {
    ...base, ...(payload as Partial<Mission>),
    id: payload.id || base.id, name: payload.name || base.name,
    type: safeType, droneId: payload.droneId || base.droneId,
    config: { ...base.config, ...((payload.config as Partial<Mission['config']>) ?? {}) },
    waypoints: Array.isArray(payload.waypoints) ? (payload.waypoints as Mission['waypoints']) : base.waypoints,
  };
}

const normalizeBridgeNfz = (z: BridgeNoFlyZone): NoFlyZone => ({
  id: z.id, name: z.name, polygon: z.polygon.map((p) => ({ lng: p.lng, lat: p.lat })),
  minAltM: z.minAltM, maxAltM: z.maxAltM, severity: z.severity, source: z.source ?? 'sdk-host',
});

/** Resolves strict `allowedParentOrigins`: env allowlist first, else same-origin (+ loopback http demo hint). */
export function resolveBridgeAllowedParentOrigins(options: {
  envOrigins?: string; locationOrigin: string; locationHostname: string; search: string;
}): string[] {
  const configured = (options.envOrigins ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (configured.length > 0) {
    const valid = configured.flatMap((c) => { try { return [normalizeOrigin(c)]; } catch { return []; } });
    if (valid.length > 0) return Array.from(new Set(valid));
  }
  const origins: string[] = [];
  if (options.locationOrigin && options.locationOrigin !== 'null') origins.push(normalizeOrigin(options.locationOrigin));
  if (isLoopback(options.locationHostname) && options.search) {
    const hint = new URLSearchParams(options.search).get('parentOrigin');
    if (hint) {
      try {
        const parsed = new URL(hint.trim());
        if (parsed.protocol === 'http:' && isLoopback(parsed.hostname)) origins.push(normalizeOrigin(parsed.origin));
      } catch { /* ignore invalid hint */ }
    }
  }
  return Array.from(new Set(origins));
}

export function resolveBridgeExportStrictMode(payload: unknown): boolean | undefined {
  return payload && typeof payload === 'object' && typeof (payload as { djiStrictMode?: unknown }).djiStrictMode === 'boolean'
    ? (payload as { djiStrictMode: boolean }).djiStrictMode
    : undefined;
}

let activeBridge: ChildBridgeHandle | null = null;

export function initSdkBridge(): ChildBridgeHandle | null {
  if (typeof window === 'undefined') return null;
  if (new URLSearchParams(window.location.search).get('embed') !== '1' && window.parent === window) return null;

  try {
    const allowedParentOrigins = resolveBridgeAllowedParentOrigins({
      envOrigins: import.meta.env.VITE_ALLOWED_PARENT_ORIGINS,
      locationOrigin: window.location.origin, locationHostname: window.location.hostname, search: window.location.search,
    });
    if (allowedParentOrigins.length === 0) return null;

    const bridge = attachChildBridge({
      allowedParentOrigins,
      capabilities: ['wpml-1.0.6', '3d-tiles', 'geotiff-dem', 'enu-gizmo', 'fov-frustum', 'fpv-simulator', 'offline-grid'],
      handlers: {
        loadMission: ({ mission: incoming }) => {
          const normalized = normalizeBridgeMission(incoming);
          loadMissionIntoEditor(normalized, true);
          return { loaded: true, missionId: normalized.id };
        },
        getMission: () => ({ mission: cloneMissionFast(mission.value) as BridgeMissionPayload }),
        importKmz: async ({ kmzBytes: bytes }) => {
          const res = await importKmzBytes(bytes);
          return { mission: cloneMissionFast(res.mission) as BridgeMissionPayload, warnings: res.warnings };
        },
        exportKmz: async (payload) => {
          const strict = resolveBridgeExportStrictMode(payload);
          const r = await compileKmzSnapshot(strict !== undefined ? { djiStrictMode: strict } : undefined);
          if (r.waypointCount === 0) throw new Error('EMPTY_WAYLINE: Cannot export KMZ when mission contains 0 waypoints');
          if (r.distinctWaypointCount < 2) {
            throw new Error('INSUFFICIENT_WAYPOINTS: Cannot export KMZ when mission has fewer than 2 distinct waypoints (>= 0.6m apart)');
          }
          return {
            kmzBytes: r.kmzBytes, fileName: r.fileName, sizeBytes: r.kmzBytes.byteLength,
            templateKml: r.templateKml, waylinesWpml: r.waylinesWpml, djiCompliance: r.djiCompliance,
          };
        },
        setTheme: ({ theme: t }) => (applyTheme(t), { theme: t }),
        setLocale: ({ locale: l }) => (setLocale(l), { locale: l }),
        setBasemap: ({ config }) => (setBasemap(config), { provider: config.provider }),
        load3DTiles: async ({ url, name }) => (await load3DTilesUrl(url, name, true), { loaded: true, url, name }),
        setNoFlyZones: ({ nfzs: incoming }) => {
          const mapped = incoming.map(normalizeBridgeNfz);
          setNoFlyZones(mapped);
          return { count: mapped.length };
        },
      },
    });

    setBridgeObserver({
      onMissionCompiled: (m, c) => {
        const s = c.stats;
        bridge.emit('missionChange', {
          mission: cloneMissionFast(m) as BridgeMissionPayload,
          stats: {
            totalDistanceM: s.totalDistanceM, horizontalDistanceM: s.horizontalDistanceM,
            verticalDistanceM: s.verticalDistanceM, estimatedDurationSec: s.estimatedDurationSec,
            waypointCount: s.waypointCount, photoCount: s.photoCount, estimatedGsdCm: s.estimatedGsdCm,
            areaSqm: s.areaSqm, minAltitudeM: s.minAltitudeM, maxAltitudeM: s.maxAltitudeM,
            minAglM: s.minAglM, estimatedBatteryPct: s.estimatedBatteryPct, recommendedBatteries: s.recommendedBatteries,
          },
        });
        bridge.emit('validationChange', {
          passed: c.safety.passed, errorCount: c.safety.errorCount, warningCount: c.safety.warningCount,
          infoCount: c.safety.infoCount, issues: c.safety.issues, domainStatus: c.safety.domainStatus,
        });
      },
      onSaveRequested: (m, bytes) => {
        bridge.emit('saveRequest', {
          mission: cloneMissionFast(m) as BridgeMissionPayload,
          kmzBytes: bytes ?? undefined,
          fileName: sanitizeKmzFileName(m.name),
        });
      },
    });
    bridge.emitReady();
    return (activeBridge = bridge);
  } catch { return null; }
}

export function destroySdkBridge(): void {
  setBridgeObserver(null);
  activeBridge?.destroy();
  activeBridge = null;
}
