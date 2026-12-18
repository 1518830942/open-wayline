import { reactive } from 'vue';
import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG,
  compileMissionToKmz,
  type DjiComplianceIssue,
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
import {
  resolveBridgeAllowedParentOrigins,
  resolveBridgeExportStrictMode,
} from '../bridge/sdkBridge';
import { cloneMissionFast } from '../utils/missionClone';
import {
  addWaypointAction,
  addWaypointAt,
  applyAreaAltitudeM,
  applyDemoGeometryForActiveMode,
  canExportKmz,
  canUndo,
  cancelActiveGizmoDrag,
  clearUndoHistory,
  compileCurrentMission,
  compileKmzSnapshot,
  compiled,
  createNewMission,
  deleteWaypoint,
  djiCompliance,
  djiStrictMode,
  draftVertices,
  endCoalescedUndo,
  ensureNonBlankMissionName,
  exportCurrentKmz,
  handleMapClick,
  handleWaypointEnuDrag,
  importKmzBytes,
  interactionTool,
  kmzBytes,
  kmzModalOpen,
  loadCampusSample,
  loadMissionIntoEditor,
  materializeKmzArtifacts,
  mission,
  recordCoalescedEdit,
  redoMission,
  sanitizeKmzFileName,
  savedMissions,
  setTool,
  switchMissionMode,
  targetAllCampusVolumes,
  templateKml,
  triggerUiKmzExport,
  undoMission,
  updateWaypointAction,
  updateWaypointAt,
} from '../store/studioStore';
import { localizeDjiComplianceIssue, localizeSafetyIssue } from '../i18n/safetyI18n';
import { zh } from '../i18n/zh';
import {
  getAllowedGizmoAxesForMission,
  getWaypointVisualAlt,
  partitionWaylinePolylines,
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

      const strictRes = compileMissionToKmz(mission, { djiStrictMode: true });
      expect(
        strictRes.djiCompliance.compliant,
        `Preset ${type} failed strict DJI compliance: ${JSON.stringify(strictRes.djiCompliance.issues)}`,
      ).toBe(true);
      expect(strictRes.djiCompliance.score).toBe(100);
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

  it('exposes all 17 verified drones, continuous multipleTiming mode, and localized DJI compliance diagnostics', () => {
    expect(DRONE_CATALOG.length).toBeGreaterThanOrEqual(17);
    const m3ta = DRONE_CATALOG.find((d) => d.id === 'm3ta');
    expect(m3ta?.payloadEnumValue).toBe(129);
    const dockIds = DRONE_CATALOG.filter((d) => d.isDockAircraft).map((d) => d.id);
    expect(dockIds).toEqual(expect.arrayContaining(['m3d', 'm3td', 'm4d', 'm4td']));

    // Area 2D switching from distance -> time emits multipleTiming
    const areaMission = createCampusPresetMission('mapping2d');
    areaMission.areaParams!.shootMode = 'time';
    const timeRes = compileMissionToKmz(areaMission, { djiStrictMode: true });
    expect(timeRes.waylinesWpml).toContain('multipleTiming');
    expect(timeRes.templateKml).not.toContain('<ExtendedData>');
    expect(timeRes.djiCompliance.compliant).toBe(true);
    expect(timeRes.djiCompliance.score).toBe(100);

    // Localizes DJI compliance issues cleanly in 中文 mode
    const issue: DjiComplianceIssue = {
      ruleId: 'DRONE_PAYLOAD_PAIRING',
      severity: 'error',
      message: 'Unrecognized drone/payload enum pairing',
      file: 'template.kml',
      actualValue: '0/0/0',
    };
    const zh = localizeDjiComplianceIssue(issue, 'zh');
    expect(/[\u4e00-\u9fa5]/.test(zh.ruleLabel)).toBe(true);
    expect(/[\u4e00-\u9fa5]/.test(zh.message)).toBe(true);

    // W11-02: Omitted exportKmz({}) returns undefined (inherits UI toggle); explicit booleans override
    expect(resolveBridgeExportStrictMode({})).toBeUndefined();
    expect(resolveBridgeExportStrictMode(undefined)).toBeUndefined();
    expect(resolveBridgeExportStrictMode({ djiStrictMode: true })).toBe(true);
    expect(resolveBridgeExportStrictMode({ djiStrictMode: false })).toBe(false);
  });

  it('recomputes djiCompliance on importKmzBytes so stale reports never persist (W11-01)', async () => {
    djiStrictMode.value = true;
    await compileCurrentMission();
    expect(djiCompliance.value?.compliant).toBe(true);
    expect(djiCompliance.value?.score).toBe(100);

    // Import a non-DJI generic KMZ under strict mode -> compliance MUST flip to false (95/100)
    const genericKmz = compileMissionToKmz(createCampusPresetMission('waypoint', 'generic'), {
      djiStrictMode: true,
    }).kmzBytes;
    await importKmzBytes(genericKmz);
    expect(djiCompliance.value?.compliant).toBe(false);
    expect(djiCompliance.value?.score).toBeLessThan(100);

    const snap = await compileKmzSnapshot();
    expect(snap.djiCompliance.compliant).toBe(false);
    djiStrictMode.value = false;
  });

  it('coalesces continuous slider/input/action edits into single undo steps without wiping prior mode switches (R1-UX-02)', () => {
    loadMissionIntoEditor(createCampusPresetMission('waypoint'), false, false);
    clearUndoHistory();
    expect(canUndo.value).toBe(false);

    // 1. Waypoint number input typing coalesces into 1 undo step
    const origAlt = mission.value.waypoints[0]!.alt;
    updateWaypointAt(0, { alt: 8 }, false, { coalescedKey: 'wp:0:alt' });
    updateWaypointAt(0, { alt: 88 }, false, { coalescedKey: 'wp:0:alt' });
    endCoalescedUndo();
    expect(canUndo.value).toBe(true);
    expect(mission.value.waypoints[0]!.alt).toBe(88);
    expect(undoMission()).toBe(true);
    expect(mission.value.waypoints[0]!.alt).toBe(origAlt);
    expect(canUndo.value).toBe(false);

    // 2. Add Hover action (3s), edit 3s -> 25s: 1st Undo restores 3s (keeps Hover), 2nd Undo removes Hover
    const baseActionCount = mission.value.waypoints[0]!.actions.length;
    addWaypointAction(0, 'hover');
    const addedHover = mission.value.waypoints[0]!.actions[baseActionCount]!;
    expect(addedHover.type).toBe('hover');
    expect(addedHover.hoverTimeSec).toBe(3);

    updateWaypointAction(
      0,
      addedHover.id,
      { hoverTimeSec: 2 },
      { coalescedKey: `act:0:${addedHover.id}:hoverTimeSec` },
    );
    updateWaypointAction(
      0,
      addedHover.id,
      { hoverTimeSec: 25 },
      { coalescedKey: `act:0:${addedHover.id}:hoverTimeSec` },
    );
    endCoalescedUndo();
    expect(mission.value.waypoints[0]!.actions[baseActionCount]!.hoverTimeSec).toBe(25);

    expect(undoMission()).toBe(true);
    expect(mission.value.waypoints[0]!.actions).toHaveLength(baseActionCount + 1);
    expect(mission.value.waypoints[0]!.actions[baseActionCount]!.hoverTimeSec).toBe(3);

    expect(undoMission()).toBe(true);
    expect(mission.value.waypoints[0]!.actions).toHaveLength(baseActionCount);

    // 3. Switch to Area 2D (98m), drag slider 15 steps to 170m: 1st Undo reverts 170m -> 98m in Area 2D!
    switchMissionMode('mapping2d');
    expect(mission.value.type).toBe('mapping2d');
    const initialAreaAlt = mission.value.areaParams!.altitudeM;
    expect(initialAreaAlt).toBe(98);

    for (let step = 1; step <= 15; step += 1) {
      // Simulate Vue v-model.number mutating before @input handler runs
      mission.value.areaParams!.altitudeM = 98 + Math.round((72 * step) / 15);
      recordCoalescedEdit('area.altitudeM');
    }
    expect(mission.value.areaParams!.altitudeM).toBe(170);

    expect(undoMission()).toBe(true);
    expect(mission.value.type).toBe('mapping2d');
    expect(mission.value.areaParams!.altitudeM).toBe(98);

    expect(redoMission()).toBe(true);
    expect(mission.value.type).toBe('mapping2d');
    expect(mission.value.areaParams!.altitudeM).toBe(170);

    // Undo slider (170 -> 98), then Undo mode switch (mapping2d -> waypoint)
    expect(undoMission()).toBe(true);
    expect(undoMission()).toBe(true);
    expect(mission.value.type).toBe('waypoint');

    // 4. addWaypointAt from non-waypoint mode commits 1 single undo snapshot (no double-snapshot)
    switchMissionMode('mapping2d');
    clearUndoHistory();
    addWaypointAt({ lng: 113.9435, lat: 22.5328, alt: 0 });
    expect(mission.value.type).toBe('waypoint');
    expect(undoMission()).toBe(true);
    expect(mission.value.type).toBe('mapping2d');
    expect(canUndo.value).toBe(false);
  });

  it('clears active drawing tool & draft vertices on interrupted demo geometry or KMZ import (R1-UX-03)', async () => {
    switchMissionMode('mapping2d');
    setTool('drawPolygon');
    handleMapClick({ lng: 113.943, lat: 22.532, alt: 0 });
    handleMapClick({ lng: 113.944, lat: 22.533, alt: 0 });
    expect(interactionTool.value).toBe('drawPolygon');
    expect(draftVertices.value).toHaveLength(2);

    applyDemoGeometryForActiveMode();
    expect(interactionTool.value).toBe('select');
    expect(draftVertices.value).toHaveLength(0);

    switchMissionMode('surfaceInspect');
    setTool('drawPolygon');
    handleMapClick({ lng: 113.943, lat: 22.532, alt: 0 });
    targetAllCampusVolumes();
    expect(interactionTool.value).toBe('select');
    expect(draftVertices.value).toHaveLength(0);

    // Strict facade KMZ export -> importKmzBytes cancels drawing AND preserves all 26 facade waypoints (U-03 / R1-C02)
    const facadePreset = createCampusPresetMission('facade');
    const strictFacade = compileMissionToKmz(facadePreset, { djiStrictMode: true });
    djiStrictMode.value = true;
    setTool('drawPolyline');
    handleMapClick({ lng: 113.943, lat: 22.532, alt: 0 });
    await importKmzBytes(strictFacade.kmzBytes);
    expect(interactionTool.value).toBe('select');
    expect(draftVertices.value).toHaveLength(0);
    expect(mission.value.facadeParams?.topHeightM).toBeCloseTo(70, 1);
    expect(djiCompliance.value?.compliant).toBe(true);
    expect(djiCompliance.value?.score).toBe(100);
    djiStrictMode.value = false;
  });

  it('flushes <450ms pending auto-save on fast mission switch and deduplicates deterministic demo presets (R1-UX-04, R1-UX-07, R1-UX-11)', () => {
    createNewMission('waypoint');
    const editedId = mission.value.id;
    mission.value.name = 'CRITICAL UNSAVED EDIT 999';
    recordCoalescedEdit('mission.name');

    // Immediately switch within 0ms (<450ms debounce) by creating a new mission
    createNewMission('waypoint');
    expect(mission.value.id).not.toBe(editedId);
    const preserved = savedMissions.value.find((m) => m.id === editedId);
    expect(preserved?.name).toBe('CRITICAL UNSAVED EDIT 999');

    // Clicking demo presets repeatedly reuses deterministic slot IDs without duplicating rows
    for (let i = 0; i < 5; i += 1) {
      loadCampusSample('facade');
      loadCampusSample('mappingPrism');
    }
    expect(savedMissions.value.filter((m) => m.id === 'preset_campus_facade')).toHaveLength(1);
    expect(savedMissions.value.filter((m) => m.id === 'preset_campus_mappingPrism')).toHaveLength(1);

    // Chinese locale completeness (no raw pass/warning/error or English preset tags)
    expect(zh.bottom.domainStatusLabel).toEqual({
      pass: '通过',
      warning: '警告',
      error: '错误',
    });
    for (const preset of CAMPUS_SAMPLE_PRESETS) {
      expect(preset.tagZh.length).toBeGreaterThan(0);
    }
    expect(/[\u4e00-\u9fa5]/.test(zh.left.regionAria)).toBe(true);
    expect(/[\u4e00-\u9fa5]/.test(zh.right.regionAria)).toBe(true);
    expect(/[\u4e00-\u9fa5]/.test(zh.bottom.regionAria)).toBe(true);
    expect(/[\u4e00-\u9fa5]/.test(zh.viewport.simScrubberAria)).toBe(true);
  });

  it('guards 0-waypoint EMPTY_WAYLINE exports, sanitizes blank KMZ filenames, cancels mid-drag ENU state, and pops draft vertices on mid-draw Undo (R3-01..R3-05)', async () => {
    // R3-03: KMZ filename sanitization & blank mission name normalization
    expect(sanitizeKmzFileName('')).toBe('openwayline-mission.kmz');
    expect(sanitizeKmzFileName('   ')).toBe('openwayline-mission.kmz');
    expect(sanitizeKmzFileName('___')).toBe('openwayline-mission.kmz');
    expect(sanitizeKmzFileName('🚁✨')).toBe('openwayline-mission.kmz');
    expect(sanitizeKmzFileName('  Campus 3D!  ')).toBe('Campus_3D.kmz');
    expect(sanitizeKmzFileName('园区三维航点')).toBe('园区三维航点.kmz');

    loadMissionIntoEditor(createCampusPresetMission('waypoint'), false, false);
    mission.value.name = '   ';
    expect(ensureNonBlankMissionName().length).toBeGreaterThan(0);
    expect(mission.value.name.trim().length).toBeGreaterThan(0);

    // R3-01: 0-waypoint mission flags EMPTY_WAYLINE safety error & rejects KMZ download cleanly
    mission.value.waypoints = [];
    await compileCurrentMission();
    expect(canExportKmz.value).toBe(false);
    expect(compiled.value?.safety.passed).toBe(false);
    const emptyIssue = compiled.value?.safety.issues.find((i) => i.code === 'EMPTY_WAYLINE');
    expect(emptyIssue).toBeDefined();
    const zhEmpty = localizeSafetyIssue(emptyIssue!, 'zh');
    expect(zhEmpty.title).toContain('0 个航点');
    await expect(exportCurrentKmz()).rejects.toThrow(/EMPTY_WAYLINE/);
    expect(await triggerUiKmzExport()).toBe(false);

    // D2: 1-waypoint and 2-coincident-waypoint (<0.6m) missions flag INSUFFICIENT_WAYPOINTS & block KMZ export
    const preset2 = createCampusPresetMission('waypoint');
    const firstWp = preset2.waypoints[0]!;
    for (const wps of [
      [firstWp],
      [firstWp, { ...firstWp, id: 'wp_coincident', index: 1, lng: firstWp.lng + 1e-8 }],
    ]) {
      mission.value.waypoints = wps;
      await compileCurrentMission();
      expect(canExportKmz.value).toBe(false);
      expect(compiled.value?.safety.passed).toBe(false);
      expect(djiCompliance.value?.compliant).toBe(false);
      const insIssue = compiled.value?.safety.issues.find(
        (i) => i.code === 'INSUFFICIENT_WAYPOINTS',
      );
      expect(insIssue).toBeDefined();
      expect(localizeSafetyIssue(insIssue!, 'zh').title).toContain('至少需 2 个');
      const djiOneIssue = djiCompliance.value?.issues.find(
        (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX',
      );
      expect(djiOneIssue).toBeDefined();
      expect(localizeDjiComplianceIssue(djiOneIssue!, 'zh').message).toContain('1 个有效航点');
      await expect(exportCurrentKmz()).rejects.toThrow(/INSUFFICIENT_WAYPOINTS/);
      expect(await triggerUiKmzExport()).toBe(false);
    }

    // R3-02: Mid-drag Escape reverts pre-drag altitude; mid-drag Delete cancels drag without touching WP #2
    loadMissionIntoEditor(createCampusPresetMission('waypoint'), false, false);
    clearUndoHistory();
    const wp0StartAlt = mission.value.waypoints[0]!.alt; // 36
    const wp1StartAlt = mission.value.waypoints[1]!.alt; // 48
    handleWaypointEnuDrag(
      0,
      { lng: mission.value.waypoints[0]!.lng, lat: mission.value.waypoints[0]!.lat, alt: 49.9 },
      'up',
      false,
    );
    expect(mission.value.waypoints[0]!.alt).toBeCloseTo(49.9, 1);
    expect(cancelActiveGizmoDrag(true)).toBe(true);
    expect(mission.value.waypoints[0]!.alt).toBe(wp0StartAlt);

    handleWaypointEnuDrag(
      0,
      { lng: mission.value.waypoints[0]!.lng, lat: mission.value.waypoints[0]!.lat, alt: 52.0 },
      'up',
      false,
    );
    deleteWaypoint(0);
    expect(mission.value.waypoints[0]!.alt).toBe(wp1StartAlt);

    // R3-05: Mid-draw Undo pops last draft vertex without reverting Area 2D -> Waypoint
    loadMissionIntoEditor(createCampusPresetMission('waypoint'), false, false);
    clearUndoHistory();
    switchMissionMode('mapping2d');
    setTool('drawPolygon');
    handleMapClick({ lng: 113.943, lat: 22.532, alt: 0 });
    handleMapClick({ lng: 113.944, lat: 22.533, alt: 0 });
    expect(draftVertices.value).toHaveLength(2);
    expect(canUndo.value).toBe(true);

    expect(undoMission()).toBe(true);
    expect(draftVertices.value).toHaveLength(1);
    expect(interactionTool.value).toBe('drawPolygon');
    expect(mission.value.type).toBe('mapping2d');

    expect(undoMission()).toBe(true);
    expect(draftVertices.value).toHaveLength(0);
    expect(interactionTool.value).toBe('drawPolygon');
    expect(mission.value.type).toBe('mapping2d');
    setTool('select');
  });

  it('uses fast plan-only interactive compilation when KMZ modal is closed, lazily materializes KMZ on open/export, and deep-clones 5,000 WPs without JSON serialization', async () => {
    kmzModalOpen.value = false;
    loadMissionIntoEditor(createCampusPresetMission('mapping3d'), false, false);
    await compileCurrentMission();

    // Interactive edit with KMZ modal closed skips multi-MB XML/ZIP build
    expect(compiled.value?.waypoints.length).toBeGreaterThan(20);
    expect(canExportKmz.value).toBe(true);
    expect(kmzBytes.value).toBeNull();
    expect(templateKml.value).toBe('');

    // Opening KMZ modal / calling materializeKmzArtifacts lazily builds valid KMZ + compliance
    await materializeKmzArtifacts();
    expect(kmzBytes.value?.byteLength).toBeGreaterThan(200);
    expect(templateKml.value).toContain('<kml');
    expect(djiCompliance.value?.compliant).toBe(true);

    // 5,000-WP cloneMissionFast benchmark & deep-isolation check (zero JSON.stringify/parse)
    const big = createCampusPresetMission('waypoint');
    const baseWp = big.waypoints[0]!;
    big.waypoints = Array.from({ length: 5000 }, (_, i) => ({
      ...baseWp,
      id: `wp_${i}`,
      index: i,
      lng: baseWp.lng + i * 1e-5,
      actions: [{ id: `a_${i}`, type: 'takePhoto' as const }],
    }));
    const cloned = cloneMissionFast(big);
    expect(cloned.waypoints).toHaveLength(5000);
    cloned.waypoints[0]!.alt = 333;
    cloned.waypoints[0]!.actions[0]!.fileSuffix = 'mutated';
    expect(big.waypoints[0]!.alt).not.toBe(333);
    expect(big.waypoints[0]!.actions[0]!.fileSuffix).toBeUndefined();
  });

  it('deep-clones and unwraps reactive poiPoint, actionTriggers, samplePoints, and metadata, and keeps canExportKmz & area GSD synced', () => {
    const base = createCampusPresetMission('surfaceInspect');
    base.waypoints = [
      {
        id: 'wp_poi_0',
        index: 0,
        lng: 113.94,
        lat: 22.53,
        alt: 50,
        headingMode: 'towardPOI',
        poiPoint: { lng: 113.941, lat: 22.531, alt: 12 },
        actions: [{ id: 'a0', type: 'takePhoto' }],
      },
      {
        id: 'wp_poi_1',
        index: 1,
        lng: 113.942,
        lat: 22.532,
        alt: 55,
        actions: [],
      },
    ];
    base.actionTriggers = [
      {
        startIndex: 0,
        endIndex: 1,
        triggerType: 'multipleDistance',
        triggerParam: 10,
        action: { id: 'tr0', type: 'takePhoto', fileSuffix: 'orig' },
      },
    ];
    base.surfaceInspectParams!.samplePoints = [
      {
        position: { lng: 113.94, lat: 22.53, alt: 20 },
        normal: { east: 1, north: 0, up: 0 },
      },
    ];
    base.metadata = { tag: 'v1', nested: { flags: ['a', 'b'] } };

    const reactiveMission = reactive(base);
    const cloned = cloneMissionFast(reactiveMission);

    // Must be 100% structuredClone-safe (zero leaked Vue Proxies)
    expect(() => structuredClone(cloned)).not.toThrow();

    // Mutating cloned nested fields must NEVER alias back into original
    cloned.waypoints[0]!.poiPoint!.alt = 999;
    cloned.actionTriggers![0]!.action.fileSuffix = 'changed';
    cloned.surfaceInspectParams!.samplePoints![0]!.position.alt = 888;
    cloned.surfaceInspectParams!.samplePoints![0]!.normal.east = -1;
    (cloned.metadata!.nested as { flags: string[] }).flags.push('c');

    expect(reactiveMission.waypoints[0]!.poiPoint!.alt).toBe(12);
    expect(reactiveMission.actionTriggers![0]!.action.fileSuffix).toBe('orig');
    expect(reactiveMission.surfaceInspectParams!.samplePoints![0]!.position.alt).toBe(20);
    expect(reactiveMission.surfaceInspectParams!.samplePoints![0]!.normal.east).toBe(1);
    expect((reactiveMission.metadata!.nested as { flags: string[] }).flags).toEqual(['a', 'b']);

    // canExportKmz must match compiler executeHeightMode (realTimeFollowSurface uses wp.alt, NOT groundAlt + alt)
    const followMission = createCampusPresetMission('waypoint');
    followMission.config.heightMode = 'realTimeFollowSurface';
    followMission.waypoints = [
      { id: 'f0', index: 0, lng: 113.94, lat: 22.53, alt: 50, groundAlt: 0, actions: [] },
      { id: 'f1', index: 1, lng: 113.94, lat: 22.53, alt: 50, groundAlt: 20, actions: [] },
    ];
    loadMissionIntoEditor(followMission, false, false);
    compiled.value = null;
    expect(canExportKmz.value).toBe(false);

    // applyAreaAltitudeM syncs targetGsdCm with altitudeM
    loadMissionIntoEditor(createCampusPresetMission('mapping2d'), false, false);
    applyAreaAltitudeM(25);
    expect(mission.value.areaParams?.altitudeM).toBe(25);
    expect(mission.value.areaParams?.targetGsdCm).toBeLessThan(1.5);
  });

  it('eliminates 2x duplicate spine polylines on single-pass missions and emits only 2-point inter-pass transition connectors on multi-pass missions', () => {
    // 1. Single-pass 5,000-WP mission -> 1 passPolyline, 0 transitionSegments (cuts polyline VBO vertices in half!)
    const pts5k = Array.from({ length: 5000 }, (_, i) => i);
    const wpsSingle = Array.from({ length: 5000 }, () => ({ passIndex: 0 }));
    const singleRes = partitionWaylinePolylines(pts5k, wpsSingle);
    expect(singleRes.passPolylines).toHaveLength(1);
    expect(singleRes.passPolylines[0]!.positions).toBe(pts5k);
    expect(singleRes.transitionSegments).toHaveLength(0);

    // 2. 5-way oblique (5 passes x 1,000 WPs = 5,000 WPs) -> 5 passPolylines + 4 two-point connectors (5,008 total vertices vs 10,000!)
    const wps5Way = Array.from({ length: 5000 }, (_, i) => ({
      passIndex: Math.floor(i / 1000),
    }));
    const multiRes = partitionWaylinePolylines(pts5k, wps5Way);
    expect(multiRes.passPolylines).toHaveLength(5);
    expect(multiRes.transitionSegments).toEqual([
      [999, 1000],
      [1999, 2000],
      [2999, 3000],
      [3999, 4000],
    ]);

    // 3. Non-monotonic pass revisit (0 -> 0 -> 1 -> 1 -> 0 -> 0) stays contiguous without false cross-map chords
    const pts6 = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];
    const wpsRevisit = [
      { passIndex: 0 },
      { passIndex: 0 },
      { passIndex: 1 },
      { passIndex: 1 },
      { passIndex: 0 },
      { passIndex: 0 },
    ];
    const revisitRes = partitionWaylinePolylines(pts6, wpsRevisit);
    expect(revisitRes.passPolylines).toEqual([
      { passIndex: 0, positions: ['p0', 'p1'] },
      { passIndex: 1, positions: ['p2', 'p3'] },
      { passIndex: 0, positions: ['p4', 'p5'] },
    ]);
    expect(revisitRes.transitionSegments).toEqual([
      ['p1', 'p2'],
      ['p3', 'p4'],
    ]);
  });
});
