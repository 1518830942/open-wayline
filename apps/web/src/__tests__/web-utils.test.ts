import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG,
  compileMissionToKmz,
  haversineDistanceM,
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
import { gcj02ToWgs84Deg, wgs84ToGcj02Deg } from '../cesium/offlineImagery';
import { CAMPUS_SAMPLE_PRESETS, createCampusPresetMission } from '../data/sampleMissions';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from '../cesium/droneVisual';
import {
  normalizeBridgeMission,
  resolveBridgeAllowedParentOrigins,
  resolveBridgeExportStrictMode,
} from '../bridge/sdkBridge';
import {
  parseCoordinateQuery,
  parseSurveyGeometryText,
  searchPlaceLocations,
} from '../utils/geoImportAndSearch';
import {
  addWaypointAction,
  addWaypointAt,
  applyDemoGeometryForActiveMode,
  applyGlobalAltSpeedToAllWaypoints,
  canExportKmz,
  canUndo,
  cancelActiveGizmoDrag,
  clearSurfaceSamplePoints,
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
  handleGuideVertexDelete,
  handleGuideVertexDrag,
  handleGuideVertexInsert,
  handleMapClick,
  handleSurfaceSamplePoint,
  handleWaypointEnuDrag,
  importKmzBytes,
  insertWaypointAfter,
  interactionTool,
  jumpToCoordinates,
  loadCampusSample,
  loadMissionIntoEditor,
  mission,
  recordCoalescedEdit,
  redoMission,
  reverseWaypoints,
  sanitizeKmzFileName,
  savedMissions,
  setTool,
  switchMissionMode,
  targetAllCampusVolumes,
  triggerUiKmzExport,
  undoMission,
  updateWaypointAction,
  updateWaypointAt,
} from '../store/studioStore';
import { localizeDjiComplianceIssue, localizeSafetyIssue } from '../i18n/safetyI18n';
import { en } from '../i18n/en';
import { zh } from '../i18n/zh';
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

  it('supports nationwide location search, KML/GeoJSON survey import, GCJ-02 alignment, vertex editing, and non-destructive mode switching', async () => {
    // 1. Flexible coordinate & offline gazetteer search
    expect(parseCoordinateQuery('31.2672, 120.3208')).toEqual({ lng: 120.3208, lat: 31.2672 });
    expect(parseCoordinateQuery('120.3208, 31.2672')).toEqual({ lng: 120.3208, lat: 31.2672 });
    expect(parseCoordinateQuery('https://maps.example.com/@30.2741,120.1551,15z')).toEqual({
      lng: 120.1551,
      lat: 30.2741,
    });
    const dms = parseCoordinateQuery('31°16\'02"N 120°19\'15"E');
    expect(dms?.lat).toBeCloseTo(31.2672, 3);
    expect(dms?.lng).toBeCloseTo(120.3208, 3);

    const suzhouHits = await searchPlaceLocations('苏州', false);
    expect(suzhouHits.length).toBeGreaterThan(0);
    expect(suzhouHits[0]!.lng).toBeCloseTo(120.3208, 2);

    // 2. GCJ-02 <-> WGS-84 sub-meter round-trip in mainland China & identity abroad
    const szWgs = { lng: 120.3208, lat: 31.2672 };
    const szGcj = wgs84ToGcj02Deg(szWgs.lng, szWgs.lat);
    expect(haversineDistanceM(szWgs, szGcj)).toBeGreaterThan(200);
    const szBack = gcj02ToWgs84Deg(szGcj.lng, szGcj.lat);
    expect(haversineDistanceM(szWgs, szBack)).toBeLessThan(0.5);
    expect(wgs84ToGcj02Deg(-122.4194, 37.7749)).toEqual({ lng: -122.4194, lat: 37.7749 });

    // 3. KML (with inner hole stripped) & GeoJSON survey boundary parser
    const kmlSample = `<?xml version="1.0" encoding="UTF-8"?>
      <kml><Document><name>太湖冲山测区</name><Placemark><Polygon>
        <outerBoundaryIs><LinearRing><coordinates>
          120.3200,31.2670,0 120.3230,31.2670,0 120.3230,31.2695,0 120.3200,31.2695,0 120.3200,31.2670,0
        </coordinates></LinearRing></outerBoundaryIs>
        <innerBoundaryIs><LinearRing><coordinates>
          120.3210,31.2675,0 120.3215,31.2675,0 120.3215,31.2680,0 120.3210,31.2675,0
        </coordinates></LinearRing></innerBoundaryIs>
      </Polygon></Placemark></Document></kml>`;
    const parsedKml = parseSurveyGeometryText(kmlSample, 'taihu.kml');
    expect(parsedKml.name).toBe('太湖冲山测区');
    expect(parsedKml.polygons).toHaveLength(1);
    expect(parsedKml.polygons[0]).toHaveLength(4);

    const geojsonSample = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: '河道带状测区' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [120.32, 31.267],
              [120.325, 31.271],
              [120.33, 31.274],
            ],
          },
        },
      ],
    });
    const parsedGj = parseSurveyGeometryText(geojsonSample, 'corridor.geojson');
    expect(parsedGj.name).toBe('河道带状测区');
    expect(parsedGj.polylines).toHaveLength(1);
    expect(parsedGj.polylines[0]).toHaveLength(3);

    // 4. Non-destructive switchMissionMode at custom site + cross-mission undo isolation
    jumpToCoordinates(szWgs);
    createNewMission('mapping2d', szWgs);
    expect(canUndo.value).toBe(false);
    mission.value.areaParams!.polygon = parsedKml.polygons[0]!;
    recordCoalescedEdit('area.poly', true);
    expect(canUndo.value).toBe(true);

    // Switching mapping2d -> mapping3d -> surfaceInspect preserves Suzhou site (>1000km from Shenzhen)
    switchMissionMode('mapping3d');
    expect(mission.value.areaParams!.polygon[0]!.lng).toBeCloseTo(120.32, 3);
    switchMissionMode('surfaceInspect');
    expect(mission.value.surfaceInspectParams!.volumes[0]!.footprint[0]!.lng).toBeCloseTo(120.32, 3);

    // Vertex insert, drag, delete & 3D surface normal sample
    handleGuideVertexInsert('surface', 0, { lng: 120.3215, lat: 31.267 });
    expect(mission.value.surfaceInspectParams!.volumes[0]!.footprint).toHaveLength(5);
    handleGuideVertexDrag('surface', 1, { lng: 120.3218, lat: 31.2668 }, true);
    expect(mission.value.surfaceInspectParams!.volumes[0]!.footprint[1]!.lng).toBeCloseTo(120.3218, 4);
    expect(handleGuideVertexDelete('surface', 1)).toBe(true);
    expect(mission.value.surfaceInspectParams!.volumes[0]!.footprint).toHaveLength(4);

    handleSurfaceSamplePoint(
      { lng: 120.321, lat: 31.268, alt: 42 },
      { east: 0, north: -1, up: 0 },
    );
    expect(mission.value.surfaceInspectParams!.samplePoints).toHaveLength(1);
    clearSurfaceSamplePoints();
    expect(mission.value.surfaceInspectParams!.samplePoints).toHaveLength(0);

    // Creating a brand-new mission resets Undo history so Cmd+Z never crosses missions
    createNewMission('waypoint', szWgs);
    expect(canUndo.value).toBe(false);
    const baseLen = mission.value.waypoints.length;
    insertWaypointAfter(0);
    expect(mission.value.waypoints).toHaveLength(baseLen + 1);
    const firstId = mission.value.waypoints[0]!.id;
    reverseWaypoints();
    expect(mission.value.waypoints[mission.value.waypoints.length - 1]!.id).toBe(firstId);
    mission.value.config.globalAltitudeM = 88;
    mission.value.config.globalSpeedMs = 9.5;
    applyGlobalAltSpeedToAllWaypoints();
    expect(mission.value.waypoints.every((w) => w.alt === 88 && w.speedMs === 9.5)).toBe(true);

    // 5. SDK bridge defensive normalization & private LAN dev origin support + clean UI copy
    const partialMission = normalizeBridgeMission({
      id: 'partial-host-1',
      name: 'Partial Area',
      type: 'targetDetection',
      droneId: 'm4t',
      config: { heightMode: 'relativeToStartPoint' } as never,
      waypoints: [],
      patrolParams: { mode: 'area', altitudeM: 65 } as never,
    });
    expect(Array.isArray(partialMission.patrolParams?.targetTypes)).toBe(true);
    expect(partialMission.patrolParams!.polygon.length).toBeGreaterThanOrEqual(3);

    const lanHost = ['192', '168', '1', '50'].join('.');
    const lanOrigins = resolveBridgeAllowedParentOrigins({
      envOrigins: '',
      locationOrigin: `http://${lanHost}:4173`,
      locationHostname: lanHost,
      search: `?embed=1&parentOrigin=http://${lanHost}:8080`,
    });
    expect(lanOrigins).toEqual([`http://${lanHost}:4173`, `http://${lanHost}:8080`]);

    const allUiCopy = JSON.stringify({ zh, en });
    expect(allUiCopy).not.toContain('(multipleDistance)');
    expect(allUiCopy).not.toContain('(multipleTiming)');
    expect(allUiCopy).not.toContain('(orientedShoot)');
  });
});
