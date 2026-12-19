import { attachChildBridge, type ChildBridgeHandle } from '@open-wayline/sdk/child-bridge';
import { normalizeOrigin, type BridgeMissionPayload, type BridgeNoFlyZone, type EditorTheme } from '@open-wayline/sdk/protocol';
import type { GeoPoint2D, GeoPoint3D, InspectVolume, Mission, MissionType, NoFlyZone, Waypoint, WaypointAction } from '@open-wayline/core';
import { setLocale, type Locale } from '../i18n';
import { createCampusPresetMission } from '../data/sampleMissions';
import { cloneMissionFast } from '../utils/missionClone';
import {
  applyTheme, compileKmzSnapshot, importKmzBytes, load3DTilesUrl, loadMissionIntoEditor,
  mission, nfzs, sanitizeKmzFileName, setBasemap, setBridgeObserver, setNoFlyZones,
} from '../store/studioStore';

const VALID_TYPES = new Set<MissionType>([
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
]);
const VALID_THEMES = new Set<EditorTheme>(['dark', 'light']);
const VALID_LOCALES = new Set<Locale>(['en', 'zh']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const isLoopback = (host: string): boolean => LOOPBACK_HOSTS.has(host.toLowerCase());

function omitUndefined<T extends object>(obj: Partial<T> | undefined | null): Partial<T> {
  if (!obj || typeof obj !== 'object') return {};
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

const isFinitePt2 = (p: unknown): p is GeoPoint2D =>
  Boolean(p && typeof p === 'object' && Number.isFinite((p as GeoPoint2D).lng) && Number.isFinite((p as GeoPoint2D).lat));

function mergePt2(base: GeoPoint2D, incoming: unknown): GeoPoint2D {
  if (!incoming || typeof incoming !== 'object') return { ...base };
  const p = incoming as Partial<GeoPoint2D>;
  return {
    lng: typeof p.lng === 'number' && Number.isFinite(p.lng) ? p.lng : base.lng,
    lat: typeof p.lat === 'number' && Number.isFinite(p.lat) ? p.lat : base.lat,
  };
}

function mergePt3(base: GeoPoint3D, incoming: unknown): GeoPoint3D {
  if (!incoming || typeof incoming !== 'object') return { ...base };
  const p = incoming as Partial<GeoPoint3D>;
  return {
    ...mergePt2(base, p),
    alt: typeof p.alt === 'number' && Number.isFinite(p.alt) ? p.alt : base.alt,
  };
}

function mergeSection<T extends object>(base: T | undefined, incoming: unknown): T | undefined {
  const inc = incoming && typeof incoming === 'object' ? omitUndefined(incoming as Partial<T>) : null;
  if (!base) return inc ? (inc as T) : undefined;
  return inc ? { ...base, ...inc } : { ...base };
}

function normalizeBridgeMission(payload: BridgeMissionPayload): Mission {
  if (!payload || typeof payload !== 'object') throw new Error('INVALID_MISSION: Mission payload must be an object');
  const safeType: MissionType = VALID_TYPES.has(payload.type as MissionType) ? (payload.type as MissionType) : 'waypoint';
  const safeDroneId = typeof payload.droneId === 'string' && payload.droneId.trim() ? payload.droneId : 'm4e';
  const base = createCampusPresetMission(safeType, safeDroneId);
  const cleanPayload = omitUndefined(payload as Partial<Mission>);
  const incomingCfg = omitUndefined(payload.config as Partial<Mission['config']>);
  const config: Mission['config'] = {
    ...base.config,
    ...incomingCfg,
    takeoffPoint: mergePt3(base.config.takeoffPoint, incomingCfg.takeoffPoint),
  };

  const defaultWp: Waypoint = {
    id: 'wp_1', index: 0,
    lng: base.waypoints[0]?.lng ?? config.takeoffPoint.lng,
    lat: base.waypoints[0]?.lat ?? config.takeoffPoint.lat,
    alt: config.globalAltitudeM, speedMs: config.globalSpeedMs,
    headingDeg: 0, headingMode: config.globalHeadingMode,
    gimbalPitchDeg: -25, turnMode: config.globalTurnMode, actions: [],
  };
  const waypoints: Waypoint[] = Array.isArray(payload.waypoints)
    ? payload.waypoints
        .filter((w): w is Partial<Waypoint> => Boolean(w && typeof w === 'object'))
        .map((w, i) => {
          const clean = omitUndefined(w);
          const actions = Array.isArray(clean.actions)
            ? clean.actions.filter((a): a is WaypointAction => Boolean(a && typeof a === 'object' && typeof a.type === 'string'))
            : [];
          return {
            ...defaultWp, ...clean,
            id: typeof clean.id === 'string' && clean.id ? clean.id : `wp_${i + 1}`,
            index: i, actions,
          };
        })
    : base.waypoints;

  const areaParams = mergeSection(base.areaParams, cleanPayload.areaParams);
  if (areaParams && !Array.isArray(areaParams.polygon)) areaParams.polygon = base.areaParams?.polygon ?? [];

  const stripParams = mergeSection(base.stripParams, cleanPayload.stripParams);
  if (stripParams && !Array.isArray(stripParams.polyline)) stripParams.polyline = base.stripParams?.polyline ?? [];

  const facadeParams = mergeSection(base.facadeParams, cleanPayload.facadeParams);
  if (facadeParams && !Array.isArray(facadeParams.baseline)) facadeParams.baseline = base.facadeParams?.baseline ?? [];

  const solidParams = mergeSection(base.solidParams, cleanPayload.solidParams);
  if (solidParams) {
    solidParams.center = mergePt2(base.solidParams?.center ?? config.takeoffPoint, solidParams.center);
    if (solidParams.footprint !== undefined && !Array.isArray(solidParams.footprint)) {
      solidParams.footprint = base.solidParams?.footprint;
    }
  }

  const surfaceInspectParams = mergeSection(base.surfaceInspectParams, cleanPayload.surfaceInspectParams);
  if (surfaceInspectParams) {
    surfaceInspectParams.volumes = Array.isArray(surfaceInspectParams.volumes)
      ? surfaceInspectParams.volumes
          .filter((v): v is InspectVolume => Boolean(v && typeof v === 'object' && Array.isArray(v.footprint)))
      : (base.surfaceInspectParams?.volumes ?? []);
  }

  const patrolParams = mergeSection(base.patrolParams, cleanPayload.patrolParams);
  if (patrolParams) {
    if (!Array.isArray(patrolParams.route)) patrolParams.route = base.patrolParams?.route ?? [];
    if (!Array.isArray(patrolParams.polygon)) patrolParams.polygon = base.patrolParams?.polygon ?? [];
    if (!Array.isArray(patrolParams.targetTypes)) patrolParams.targetTypes = base.patrolParams?.targetTypes ?? [];
  }

  return {
    ...base,
    ...cleanPayload,
    id: typeof cleanPayload.id === 'string' && cleanPayload.id ? cleanPayload.id : base.id,
    name: typeof cleanPayload.name === 'string' && cleanPayload.name ? cleanPayload.name : base.name,
    type: safeType,
    droneId: safeDroneId,
    config,
    waypoints,
    ...(areaParams ? { areaParams } : {}),
    ...(stripParams ? { stripParams } : {}),
    ...(facadeParams ? { facadeParams } : {}),
    ...(solidParams ? { solidParams } : {}),
    ...(surfaceInspectParams ? { surfaceInspectParams } : {}),
    ...(patrolParams ? { patrolParams } : {}),
    ...(cleanPayload.actionTriggers !== undefined ? { actionTriggers: Array.isArray(cleanPayload.actionTriggers) ? cleanPayload.actionTriggers : [] } : {}),
    ...(cleanPayload.noFlyZones !== undefined ? { noFlyZones: Array.isArray(cleanPayload.noFlyZones) ? cleanPayload.noFlyZones : [] } : {}),
  };
}

function normalizeBridgeNfz(z: BridgeNoFlyZone): NoFlyZone | null {
  if (!z || typeof z !== 'object' || typeof z.id !== 'string' || !z.id || !Array.isArray(z.polygon)) return null;
  const polygon = z.polygon
    .filter((p) => isFinitePt2(p) && p.lng >= -180 && p.lng <= 180 && p.lat >= -90 && p.lat <= 90)
    .map((p) => ({ lng: p.lng, lat: p.lat }));
  if (polygon.length < 3) return null;
  return {
    id: z.id, name: typeof z.name === 'string' && z.name ? z.name : z.id, polygon,
    minAltM: typeof z.minAltM === 'number' && Number.isFinite(z.minAltM) ? z.minAltM : 0,
    maxAltM: typeof z.maxAltM === 'number' && Number.isFinite(z.maxAltM) ? z.maxAltM : 140,
    severity: z.severity === 'warning' ? 'warning' : 'prohibited',
    source: z.source ?? 'sdk-host',
  };
}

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
          if (res.superseded) {
            throw Object.assign(new Error('KMZ import was superseded by a newer mission load.'), { code: 'IMPORT_SUPERSEDED' });
          }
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
        setTheme: ({ theme: t }) => {
          if (!VALID_THEMES.has(t)) throw new Error(`INVALID_THEME: Unsupported theme "${String(t)}"`);
          applyTheme(t);
          return { theme: t };
        },
        setLocale: ({ locale: l }) => {
          if (!VALID_LOCALES.has(l)) throw new Error(`INVALID_LOCALE: Unsupported locale "${String(l)}"`);
          setLocale(l);
          return { locale: l };
        },
        setBasemap: ({ config }) => (setBasemap(config), { provider: config.provider }),
        load3DTiles: async ({ url, name }) => (await load3DTilesUrl(url, name, true), { loaded: true, url, name }),
        setNoFlyZones: ({ nfzs: incoming }) => {
          const mapped = (Array.isArray(incoming) ? incoming : [])
            .map(normalizeBridgeNfz)
            .filter((z): z is NoFlyZone => z !== null);
          setNoFlyZones(mapped);
          return { count: nfzs.value.length };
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
