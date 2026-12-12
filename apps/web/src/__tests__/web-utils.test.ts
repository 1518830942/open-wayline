import { describe, expect, it } from 'vitest';
import { compileMissionToKmz, type MissionType } from '@open-wayline/core';
import {
  DEMO_CAMPUS_CENTER,
  DEMO_CAMPUS_VOLUMES,
  DEMO_MAIN_TOWER,
  DEMO_NFZ_POLYGON,
  offsetFromCampus,
} from '../cesium/demoCampus';
import { CAMPUS_SAMPLE_PRESETS, createCampusPresetMission } from '../data/sampleMissions';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from '../cesium/droneVisual';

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

describe('OpenWayline Web Studio helpers', () => {
  it('generates valid campus coordinates and building volumes', () => {
    const northPt = offsetFromCampus(0, 100);
    expect(northPt.lat).toBeGreaterThan(DEMO_CAMPUS_CENTER.lat);
    expect(DEMO_MAIN_TOWER.footprint).toHaveLength(4);
    expect(DEMO_CAMPUS_VOLUMES.length).toBeGreaterThanOrEqual(2);
    expect(DEMO_NFZ_POLYGON).toHaveLength(4);
  });

  it('compiles every campus preset mission type to valid WPML 1.0.6 KMZ with zero blocking safety errors', () => {
    expect(CAMPUS_SAMPLE_PRESETS.length).toBeGreaterThanOrEqual(8);
    for (const type of ALL_MISSION_TYPES) {
      const mission = createCampusPresetMission(type);
      const res = compileMissionToKmz(mission);
      expect(res.compiled.waypoints.length).toBeGreaterThan(0);
      expect(res.safety.errorCount, `Preset ${type} had safety errors: ${JSON.stringify(res.safety.issues)}`).toBe(0);
      expect(res.kmzBytes.byteLength).toBeGreaterThan(100);
      expect(res.templateKml).toContain('http://www.dji.com/wpmz/1.0.6');
      expect(res.waylinesWpml).toContain('waylineId');
    }
  });

  it('creates clean procedural SVG data URLs for drone and waypoint markers', () => {
    const droneUrl = createDroneSvgDataUrl('#38bdf8');
    expect(droneUrl.startsWith('data:image/svg+xml')).toBe(true);
    const wpUrl = createWaypointBadgeDataUrl(0, true, false);
    expect(wpUrl.startsWith('data:image/svg+xml')).toBe(true);
  });
});
