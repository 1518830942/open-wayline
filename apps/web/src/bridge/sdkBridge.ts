import { attachChildBridge, type ChildBridgeHandle } from '@open-wayline/sdk/child-bridge';
import type { BridgeMissionPayload, BridgeNoFlyZone } from '@open-wayline/sdk/protocol';
import type { Mission, MissionType, NoFlyZone } from '@open-wayline/core';
import { setLocale } from '../i18n';
import { createCampusPresetMission } from '../data/sampleMissions';
import {
  applyTheme,
  compileCurrentMission,
  importKmzBytes,
  kmzBytes,
  load3DTilesUrl,
  loadMissionIntoEditor,
  mission,
  setBasemap,
  setBridgeObserver,
  setNoFlyZones,
  templateKml,
  waylinesWpml,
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

function normalizeBridgeMission(payload: BridgeMissionPayload): Mission {
  const rawType = payload.type as MissionType;
  const safeType: MissionType = VALID_MISSION_TYPES.has(rawType) ? rawType : 'waypoint';
  const base = createCampusPresetMission(safeType, payload.droneId || 'm4e');

  return {
    ...base,
    ...(payload as Partial<Mission>),
    id: payload.id || base.id,
    name: payload.name || base.name,
    type: safeType,
    droneId: payload.droneId || base.droneId,
    config: {
      ...base.config,
      ...((payload.config as Partial<Mission['config']>) ?? {}),
    },
    waypoints: Array.isArray(payload.waypoints)
      ? (payload.waypoints as Mission['waypoints'])
      : base.waypoints,
  };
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

let activeBridge: ChildBridgeHandle | null = null;

/**
 * Attaches the origin-verified `@open-wayline/sdk` iframe postMessage bridge
 * whenever OpenWayline is loaded in embedded mode (`?embed=1` or inside an iframe).
 */
export function initSdkBridge(): ChildBridgeHandle | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const embedded = params.get('embed') === '1' || window.parent !== window;
  if (!embedded) return null;

  try {
    const bridge = attachChildBridge({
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
        exportKmz: async () => {
          await compileCurrentMission();
          const bytes = kmzBytes.value ?? new Uint8Array();
          const safeName = (mission.value.name || 'openwayline-mission')
            .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_')
            .slice(0, 64);
          return {
            kmzBytes: bytes,
            fileName: `${safeName}.kmz`,
            sizeBytes: bytes.byteLength,
            templateKml: templateKml.value,
            waylinesWpml: waylinesWpml.value,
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
          await load3DTilesUrl(url, name);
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
          fileName: `${(m.name || 'mission').replace(/[^a-zA-Z0-9_-]+/g, '_')}.kmz`,
        });
      },
    });

    bridge.emitReady();
    activeBridge = bridge;
    return bridge;
  } catch {
    return null;
  }
}

export function destroySdkBridge(): void {
  setBridgeObserver(null);
  if (activeBridge) {
    activeBridge.destroy();
    activeBridge = null;
  }
}
