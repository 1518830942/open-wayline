import { describe, expect, it } from 'vitest';
import {
  compileMissionToKmz,
  type MissionType,
  type SafetyDomain,
  type SafetyIssue,
} from '@open-wayline/core';
import {
  DEMO_CAMPUS_CENTER,
  DEMO_CAMPUS_VOLUMES,
  DEMO_MAIN_TOWER,
  DEMO_NFZ_POLYGON,
  offsetFromCampus,
} from '../cesium/demoCampus';
import { CAMPUS_SAMPLE_PRESETS, createCampusPresetMission } from '../data/sampleMissions';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from '../cesium/droneVisual';
import { resolveBridgeAllowedParentOrigins } from '../bridge/sdkBridge';
import { localizeSafetyIssue } from '../i18n/safetyI18n';
import {
  getAllowedGizmoAxesForMission,
  getWaypointVisualAlt,
} from '../cesium/sceneController';

const ALL_MISSION_TYPES: MissionType[] = [
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'facade',
  'mappingPrism',
  'mappingCylinder',
  'surfaceInspect',
  'targetDetection',
];

describe('OpenWayline Web Studio helpers & hardening', () => {
  it('generates valid campus coordinates and building volumes', () => {
    const northPt = offsetFromCampus(0, 100);
    expect(northPt.lat).toBeGreaterThan(DEMO_CAMPUS_CENTER.lat);
    expect(DEMO_MAIN_TOWER.footprint).toHaveLength(4);
    expect(DEMO_CAMPUS_VOLUMES.length).toBeGreaterThanOrEqual(2);
    expect(DEMO_NFZ_POLYGON).toHaveLength(4);
  });

  it('includes all 9 mission modes in 1-click campus presets with zero blocking safety errors', () => {
    expect(CAMPUS_SAMPLE_PRESETS).toHaveLength(9);
    const presetTypes = new Set(CAMPUS_SAMPLE_PRESETS.map((p) => p.type));
    for (const type of ALL_MISSION_TYPES) {
      expect(presetTypes.has(type), `Missing preset for ${type}`).toBe(true);
      const mission = createCampusPresetMission(type);
      const res = compileMissionToKmz(mission);
      expect(res.compiled.waypoints.length).toBeGreaterThan(0);
      expect(
        res.safety.errorCount,
        `Preset ${type} had safety errors: ${JSON.stringify(res.safety.issues)}`,
      ).toBe(0);
      expect(res.kmzBytes.byteLength).toBeGreaterThan(100);
      expect(res.templateKml).toContain('http://www.dji.com/wpmz/1.0.6');
      expect(res.waylinesWpml).toContain('waylineId');
    }
  });

  it('memoizes procedural SVG data URLs for drone and waypoint markers across themes', () => {
    const droneA = createDroneSvgDataUrl('#38bdf8');
    const droneB = createDroneSvgDataUrl('#38bdf8');
    expect(droneA.startsWith('data:image/svg+xml')).toBe(true);
    expect(droneA).toBe(droneB);

    const wpDark1 = createWaypointBadgeDataUrl(0, true, false, 'dark');
    const wpDark2 = createWaypointBadgeDataUrl(0, true, false, 'dark');
    const wpLight = createWaypointBadgeDataUrl(0, false, false, 'light');
    expect(wpDark1).toBe(wpDark2);
    expect(wpLight).not.toBe(wpDark1);
  });

  it('enforces S-01 strict allowedParentOrigins allowlist on embedded iframe bridge', () => {
    // 1. Explicit env allowlist overrides query hint and strips wildcards
    const explicit = resolveBridgeAllowedParentOrigins({
      envOrigins: 'https://portal.example.com, *, https://ops.example.com:8443',
      locationOrigin: 'https://editor.example.com',
      locationHostname: 'editor.example.com',
      search: '?embed=1&parentOrigin=https://untrusted.attacker.example',
    });
    expect(explicit).toEqual(['https://portal.example.com', 'https://ops.example.com:8443']);

    // 2. Production non-loopback host NEVER allows ?parentOrigin= spoofing
    const prod = resolveBridgeAllowedParentOrigins({
      envOrigins: '',
      locationOrigin: 'https://editor.example.com',
      locationHostname: 'editor.example.com',
      search: '?embed=1&parentOrigin=https://untrusted.attacker.example',
    });
    expect(prod).toEqual(['https://editor.example.com']);

    // 3. Loopback editor allows http loopback cross-port demo (embed-host.html), still blocks non-loopback attacker
    const localDemo = resolveBridgeAllowedParentOrigins({
      envOrigins: '',
      locationOrigin: 'http://localhost:4173',
      locationHostname: 'localhost',
      search: '?embed=1&parentOrigin=http://localhost:8080',
    });
    expect(localDemo).toEqual(['http://localhost:4173', 'http://localhost:8080']);

    const localSpoof = resolveBridgeAllowedParentOrigins({
      envOrigins: '',
      locationOrigin: 'http://localhost:4173',
      locationHostname: 'localhost',
      search: '?embed=1&parentOrigin=https://untrusted.attacker.example',
    });
    expect(localSpoof).toEqual(['http://localhost:4173']);
  });

  it('localizes all 6 safety domains cleanly in 中文 mode without leaking raw English domain codes', () => {
    const domains: SafetyDomain[] = [
      'ALTITUDE_LIMIT',
      'TERRAIN_CLEARANCE',
      'SHUTTER_MOTION_BLUR',
      'GIMBAL_LIMIT',
      'NFZ_CONFLICT',
      'BATTERY_ENDURANCE',
    ];
    for (const domain of domains) {
      const sample: SafetyIssue = {
        id: `test-${domain}`,
        domain,
        severity: 'error',
        code: `${domain}_ERR`,
        title: `English title: Zone A`,
        message: 'English message',
        waypointIndex: 2,
        actualValue: 120,
        limitValue: 100,
        unit: 'm',
      };
      const zh = localizeSafetyIssue(sample, 'zh');
      expect(zh.domainLabel).not.toBe(domain);
      expect(/[\u4e00-\u9fa5]/.test(zh.domainLabel)).toBe(true);
      expect(/[\u4e00-\u9fa5]/.test(zh.title)).toBe(true);
      expect(/[\u4e00-\u9fa5]/.test(zh.message)).toBe(true);
    }
  });

  it('resolves AGL visual display altitudes and parametric ENU gizmo axes accurately', () => {
    const wp = {
      id: 'w1',
      index: 0,
      lng: 113.94,
      lat: 22.53,
      alt: 80,
      groundAlt: 24.5,
      actions: [],
    };
    expect(getWaypointVisualAlt(wp, 'aboveGroundLevel')).toBeCloseTo(104.5, 4);
    expect(getWaypointVisualAlt(wp, 'realTimeFollowSurface')).toBeCloseTo(104.5, 4);
    expect(getWaypointVisualAlt(wp, 'relativeToStartPoint')).toBe(80);

    expect(getAllowedGizmoAxesForMission('waypoint')).toEqual(['east', 'north', 'up']);
    expect(getAllowedGizmoAxesForMission('mapping2d')).toEqual(['up']);
    expect(getAllowedGizmoAxesForMission('mapping3d')).toEqual(['up']);
    expect(getAllowedGizmoAxesForMission('facade')).toEqual([]);
    expect(getAllowedGizmoAxesForMission('surfaceInspect')).toEqual([]);
  });
});
