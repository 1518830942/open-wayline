import { reactive } from 'vue';
import { describe, expect, it } from 'vitest';
import {
  DRONE_CATALOG, compileMissionToKmz,
  type DjiComplianceIssue, type MissionType, type SafetyDomain, type SafetyIssue,
} from '@open-wayline/core';
import { createRequestMessage } from '@open-wayline/sdk/protocol';
import {
  DEMO_CAMPUS_CENTER, DEMO_CAMPUS_VOLUMES, DEMO_MAIN_TOWER, DEMO_NFZ_POLYGON, offsetFromCampus,
} from '../cesium/demoCampus';
import { CAMPUS_SAMPLE_PRESETS, createCampusPresetMission } from '../data/sampleMissions';
import {
  deleteMissionFromDb, loadAllMissionsFromDb, loadNfzsFromDb, saveMissionToDb,
} from '../data/indexedDb';
import {
  ServerHttpError, fetchMissionByIdFromServer, fetchMissionsFromServer, fetchNfzFromServer,
} from '../data/serverSync';
import { createDroneSvgDataUrl, createWaypointBadgeDataUrl } from '../cesium/droneVisual';
import { createBasemapImageryProvider } from '../cesium/offlineImagery';
import {
  destroySdkBridge, initSdkBridge, resolveBridgeAllowedParentOrigins, resolveBridgeExportStrictMode,
} from '../bridge/sdkBridge';
import { cloneMissionFast } from '../utils/missionClone';
import {
  activeWaypoints, addDemoNfzNearCampus, addWaypointAction, addWaypointAt, applyAreaAltitudeM,
  applyDemoGeometryForActiveMode, applyTheme, canExportKmz, canUndo, cancelActiveGizmoDrag,
  clearUndoHistory, compileCurrentMission, compileKmzSnapshot, compiled, createNewMission,
  deleteSelectedWaypoint, deleteWaypoint, djiCompliance, djiStrictMode, draftVertices,
  endCoalescedUndo, ensureNonBlankMissionName, exportCurrentKmz, flushPendingAutoSave, fpvActive,
  handleMapClick, handleWaypointEnuDrag, importKmzBytes, initStudio, interactionTool, isCompiling,
  kmzBytes, kmzModalOpen, load3DTilesUrl, loadCampusSample, loadMissionIntoEditor,
  materializeKmzArtifacts, mission, nfzs, recordCoalescedEdit, redoMission,
  registerSceneController, removeSavedMission, sanitizeKmzFileName, savedMissions, selectWaypoint,
  selectedWaypointIndex, setBridgeObserver, setNoFlyZones, setSimulationProgress, setTool,
  simPlaying, simProgress, simTelemetry, stopSimulation, switchMissionMode,
  targetAllCampusVolumes, templateKml, theme, toasts, toggleFpv, toggleSimulationPlayback,
  triggerUiKmzExport, undoMission, updateWaypointAction, updateWaypointAt, workerClient,
} from '../store/studioStore';
import { locale, setLocale } from '../i18n';
import { localizeDjiComplianceIssue, localizeSafetyIssue } from '../i18n/safetyI18n';
import { zh } from '../i18n/zh';
import { getAllowedGizmoAxesForMission, getWaypointVisualAlt, partitionWaylinePolylines } from '../cesium/sceneController';

const ALL_MISSION_TYPES: MissionType[] = [
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
];
const CJK = /[\u4e00-\u9fa5]/;
const loadPreset = (type: MissionType = 'waypoint') => {
  loadMissionIntoEditor(createCampusPresetMission(type), false, false);
  clearUndoHistory();
};

describe('OpenWayline Web Studio helpers & hardening', () => {
  it('generates valid campus coordinates and building volumes', () => {
    expect(offsetFromCampus(0, 100).lat).toBeGreaterThan(DEMO_CAMPUS_CENTER.lat);
    expect([DEMO_MAIN_TOWER.footprint.length, DEMO_NFZ_POLYGON.length]).toEqual([4, 4]);
    expect(DEMO_CAMPUS_VOLUMES.length).toBeGreaterThanOrEqual(2);
  });

  it('includes all 9 mission modes in 1-click campus presets with zero blocking safety errors', () => {
    expect(CAMPUS_SAMPLE_PRESETS).toHaveLength(9);
    const presetTypes = new Set(CAMPUS_SAMPLE_PRESETS.map((p) => p.type));
    for (const type of ALL_MISSION_TYPES) {
      expect(presetTypes.has(type), `Missing preset for ${type}`).toBe(true);
      const m = createCampusPresetMission(type);
      const res = compileMissionToKmz(m);
      expect(res.compiled.waypoints.length).toBeGreaterThan(0);
      expect(res.safety.errorCount, `${type}: ${JSON.stringify(res.safety.issues)}`).toBe(0);
      expect(res.kmzBytes.byteLength).toBeGreaterThan(100);
      expect(res.templateKml).toContain('http://www.dji.com/wpmz/1.0.6');
      expect(res.waylinesWpml).toContain('waylineId');
      const strict = compileMissionToKmz(m, { djiStrictMode: true });
      expect(strict.djiCompliance, `${type}: ${JSON.stringify(strict.djiCompliance.issues)}`).toMatchObject({ compliant: true, score: 100 });
    }
  });

  it('memoizes procedural SVG data URLs for drone and waypoint markers across themes', () => {
    const droneA = createDroneSvgDataUrl('#38bdf8');
    expect(droneA.startsWith('data:image/svg+xml')).toBe(true);
    expect(droneA).toBe(createDroneSvgDataUrl('#38bdf8'));
    const wpDark = createWaypointBadgeDataUrl(0, true, false, 'dark');
    expect(wpDark).toBe(createWaypointBadgeDataUrl(0, true, false, 'dark'));
    expect(createWaypointBadgeDataUrl(0, false, false, 'light')).not.toBe(wpDark);
  });

  it('enforces S-01 strict allowedParentOrigins allowlist on embedded iframe bridge', () => {
    const prod = { locationOrigin: 'https://editor.example.com', locationHostname: 'editor.example.com' };
    const local = { locationOrigin: 'http://localhost:4173', locationHostname: 'localhost' };
    const spoof = '?embed=1&parentOrigin=https://untrusted.attacker.example';
    const cases = [
      [{ ...prod, envOrigins: 'https://portal.example.com, *, https://ops.example.com:8443', search: spoof }, ['https://portal.example.com', 'https://ops.example.com:8443']],
      [{ ...prod, envOrigins: '', search: spoof }, ['https://editor.example.com']],
      [{ ...local, envOrigins: '', search: '?embed=1&parentOrigin=http://localhost:8080' }, ['http://localhost:4173', 'http://localhost:8080']],
      [{ ...local, envOrigins: '', search: spoof }, ['http://localhost:4173']],
    ] as const;
    for (const [input, expected] of cases) expect(resolveBridgeAllowedParentOrigins(input)).toEqual(expected);
  });

  it('localizes all 6 safety domains cleanly in 中文 mode without leaking raw English domain codes', () => {
    const domains: SafetyDomain[] = ['ALTITUDE_LIMIT', 'TERRAIN_CLEARANCE', 'SHUTTER_MOTION_BLUR', 'GIMBAL_LIMIT', 'NFZ_CONFLICT', 'BATTERY_ENDURANCE'];
    for (const domain of domains) {
      const sample: SafetyIssue = {
        id: `test-${domain}`, domain, severity: 'error', code: `${domain}_ERR`,
        title: 'English title: Zone A', message: 'English message', waypointIndex: 2, actualValue: 120, limitValue: 100, unit: 'm',
      };
      const loc = localizeSafetyIssue(sample, 'zh');
      expect(loc.domainLabel).not.toBe(domain);
      expect(CJK.test(loc.domainLabel) && CJK.test(loc.title) && CJK.test(loc.message)).toBe(true);
    }
  });

  it('resolves AGL visual display altitudes and parametric ENU gizmo axes accurately', () => {
    const wp = { id: 'w1', index: 0, lng: 113.94, lat: 22.53, alt: 80, groundAlt: 24.5, actions: [] };
    expect(getWaypointVisualAlt(wp, 'aboveGroundLevel')).toBeCloseTo(104.5, 4);
    expect(getWaypointVisualAlt(wp, 'realTimeFollowSurface')).toBeCloseTo(104.5, 4);
    expect(getWaypointVisualAlt(wp, 'relativeToStartPoint')).toBe(80);
    expect([
      getAllowedGizmoAxesForMission('waypoint'), getAllowedGizmoAxesForMission('mapping2d'),
      getAllowedGizmoAxesForMission('mapping3d'), getAllowedGizmoAxesForMission('facade'), getAllowedGizmoAxesForMission('surfaceInspect'),
    ]).toEqual([['east', 'north', 'up'], ['up'], ['up'], [], []]);
  });

  it('exposes all 17 verified drones, continuous multipleTiming mode, and localized DJI compliance diagnostics', () => {
    expect(DRONE_CATALOG.length).toBeGreaterThanOrEqual(17);
    expect(DRONE_CATALOG.find((d) => d.id === 'm3ta')?.payloadEnumValue).toBe(129);
    expect(DRONE_CATALOG.filter((d) => d.isDockAircraft).map((d) => d.id)).toEqual(expect.arrayContaining(['m3d', 'm3td', 'm4d', 'm4td']));

    const areaMission = createCampusPresetMission('mapping2d');
    areaMission.areaParams!.shootMode = 'time';
    const timeRes = compileMissionToKmz(areaMission, { djiStrictMode: true });
    expect(timeRes.waylinesWpml).toContain('multipleTiming');
    expect(timeRes.templateKml).not.toContain('<ExtendedData>');
    expect(timeRes.djiCompliance).toMatchObject({ compliant: true, score: 100 });

    const issue: DjiComplianceIssue = { ruleId: 'DRONE_PAYLOAD_PAIRING', severity: 'error', message: 'Unrecognized drone/payload enum pairing', file: 'template.kml', actualValue: '0/0/0' };
    const loc = localizeDjiComplianceIssue(issue, 'zh');
    expect(CJK.test(loc.ruleLabel) && CJK.test(loc.message)).toBe(true);
    expect([
      resolveBridgeExportStrictMode({}), resolveBridgeExportStrictMode(undefined),
      resolveBridgeExportStrictMode({ djiStrictMode: true }), resolveBridgeExportStrictMode({ djiStrictMode: false }),
    ]).toEqual([undefined, undefined, true, false]);
  });

  it('recomputes djiCompliance on importKmzBytes so stale reports never persist (W11-01)', async () => {
    djiStrictMode.value = true;
    await compileCurrentMission();
    expect(djiCompliance.value).toMatchObject({ compliant: true, score: 100 });
    await importKmzBytes(compileMissionToKmz(createCampusPresetMission('waypoint', 'generic'), { djiStrictMode: true }).kmzBytes);
    expect(djiCompliance.value?.compliant).toBe(false);
    expect(djiCompliance.value?.score).toBeLessThan(100);
    expect((await compileKmzSnapshot()).djiCompliance.compliant).toBe(false);
    djiStrictMode.value = false;
  });

  it('coalesces continuous slider/input/action edits into single undo steps without wiping prior mode switches (R1-UX-02)', () => {
    loadPreset('waypoint');
    expect(canUndo.value).toBe(false);
    const origAlt = mission.value.waypoints[0]!.alt;
    updateWaypointAt(0, { alt: 8 }, false, { coalescedKey: 'wp:0:alt' });
    updateWaypointAt(0, { alt: 88 }, false, { coalescedKey: 'wp:0:alt' });
    endCoalescedUndo();
    expect([canUndo.value, mission.value.waypoints[0]!.alt]).toEqual([true, 88]);
    expect([undoMission(), mission.value.waypoints[0]!.alt, canUndo.value]).toEqual([true, origAlt, false]);

    const baseCnt = mission.value.waypoints[0]!.actions.length;
    addWaypointAction(0, 'hover');
    const added = mission.value.waypoints[0]!.actions[baseCnt]!;
    expect(added).toMatchObject({ type: 'hover', hoverTimeSec: 3 });
    const actKey = `act:0:${added.id}:hoverTimeSec`;
    updateWaypointAction(0, added.id, { hoverTimeSec: 2 }, { coalescedKey: actKey });
    updateWaypointAction(0, added.id, { hoverTimeSec: 25 }, { coalescedKey: actKey });
    endCoalescedUndo();
    expect(mission.value.waypoints[0]!.actions[baseCnt]!.hoverTimeSec).toBe(25);
    expect(undoMission()).toBe(true);
    expect([mission.value.waypoints[0]!.actions.length, mission.value.waypoints[0]!.actions[baseCnt]!.hoverTimeSec]).toEqual([baseCnt + 1, 3]);
    expect([undoMission(), mission.value.waypoints[0]!.actions.length]).toEqual([true, baseCnt]);

    switchMissionMode('mapping2d');
    expect([mission.value.type, mission.value.areaParams!.altitudeM]).toEqual(['mapping2d', 98]);
    for (let step = 1; step <= 15; step++) {
      mission.value.areaParams!.altitudeM = 98 + Math.round((72 * step) / 15);
      recordCoalescedEdit('area.altitudeM');
    }
    expect(mission.value.areaParams!.altitudeM).toBe(170);
    expect([undoMission(), mission.value.type, mission.value.areaParams!.altitudeM]).toEqual([true, 'mapping2d', 98]);
    expect([redoMission(), mission.value.type, mission.value.areaParams!.altitudeM]).toEqual([true, 'mapping2d', 170]);
    expect([undoMission() && undoMission(), mission.value.type]).toEqual([true, 'waypoint']);

    switchMissionMode('mapping2d');
    clearUndoHistory();
    addWaypointAt({ lng: 113.9435, lat: 22.5328, alt: 0 });
    expect(mission.value.type).toBe('waypoint');
    expect([undoMission(), mission.value.type, canUndo.value]).toEqual([true, 'mapping2d', false]);
  });

  it('clears active drawing tool & draft vertices on interrupted demo geometry or KMZ import (R1-UX-03)', async () => {
    const click = (lng: number, lat: number) => handleMapClick({ lng, lat, alt: 0 });
    switchMissionMode('mapping2d');
    setTool('drawPolygon');
    click(113.943, 22.532); click(113.944, 22.533);
    expect([interactionTool.value, draftVertices.value.length]).toEqual(['drawPolygon', 2]);
    applyDemoGeometryForActiveMode();
    expect([interactionTool.value, draftVertices.value.length]).toEqual(['select', 0]);

    switchMissionMode('surfaceInspect');
    setTool('drawPolygon'); click(113.943, 22.532);
    targetAllCampusVolumes();
    expect([interactionTool.value, draftVertices.value.length]).toEqual(['select', 0]);

    const strictFacade = compileMissionToKmz(createCampusPresetMission('facade'), { djiStrictMode: true });
    djiStrictMode.value = true;
    setTool('drawPolyline'); click(113.943, 22.532);
    await importKmzBytes(strictFacade.kmzBytes);
    expect([interactionTool.value, draftVertices.value.length]).toEqual(['select', 0]);
    expect(mission.value.facadeParams?.topHeightM).toBeCloseTo(70, 1);
    expect(djiCompliance.value).toMatchObject({ compliant: true, score: 100 });
    djiStrictMode.value = false;
  });

  it('flushes <450ms pending auto-save on fast mission switch and deduplicates deterministic demo presets (R1-UX-04, R1-UX-07, R1-UX-11)', () => {
    createNewMission('waypoint');
    const editedId = mission.value.id;
    mission.value.name = 'CRITICAL UNSAVED EDIT 999';
    recordCoalescedEdit('mission.name');
    createNewMission('waypoint');
    expect(mission.value.id).not.toBe(editedId);
    expect(savedMissions.value.find((m) => m.id === editedId)?.name).toBe('CRITICAL UNSAVED EDIT 999');

    for (let i = 0; i < 5; i++) { loadCampusSample('facade'); loadCampusSample('mappingPrism'); }
    expect(savedMissions.value.filter((m) => m.id === 'preset_campus_facade')).toHaveLength(1);
    expect(savedMissions.value.filter((m) => m.id === 'preset_campus_mappingPrism')).toHaveLength(1);
    expect(zh.bottom.domainStatusLabel).toEqual({ pass: '通过', warning: '警告', error: '错误' });
    for (const preset of CAMPUS_SAMPLE_PRESETS) expect(preset.tagZh.length).toBeGreaterThan(0);
    for (const aria of [zh.left.regionAria, zh.right.regionAria, zh.bottom.regionAria, zh.viewport.simScrubberAria]) expect(CJK.test(aria)).toBe(true);
  });

  it('guards 0-waypoint EMPTY_WAYLINE exports, sanitizes blank KMZ filenames, cancels mid-drag ENU state, and pops draft vertices on mid-draw Undo (R3-01..R3-05)', async () => {
    for (const [raw, expected] of [
      ['', 'openwayline-mission.kmz'], ['   ', 'openwayline-mission.kmz'], ['___', 'openwayline-mission.kmz'],
      ['🚁✨', 'openwayline-mission.kmz'], ['  Campus 3D!  ', 'Campus_3D.kmz'], ['园区三维航点', '园区三维航点.kmz'],
    ]) expect(sanitizeKmzFileName(raw)).toBe(expected);

    loadPreset('waypoint');
    mission.value.name = '   ';
    expect(ensureNonBlankMissionName().length > 0 && mission.value.name.trim().length > 0).toBe(true);

    mission.value.waypoints = [];
    await compileCurrentMission();
    expect([canExportKmz.value, compiled.value?.safety.passed]).toEqual([false, false]);
    const emptyIssue = compiled.value?.safety.issues.find((i) => i.code === 'EMPTY_WAYLINE');
    expect(emptyIssue).toBeDefined();
    expect(localizeSafetyIssue(emptyIssue!, 'zh').title).toContain('0 个航点');
    await expect(exportCurrentKmz()).rejects.toThrow(/EMPTY_WAYLINE/);
    expect(await triggerUiKmzExport()).toBe(false);

    const firstWp = createCampusPresetMission('waypoint').waypoints[0]!;
    for (const wps of [[firstWp], [firstWp, { ...firstWp, id: 'wp_coincident', index: 1, lng: firstWp.lng + 1e-8 }]]) {
      mission.value.waypoints = wps;
      await compileCurrentMission();
      expect([canExportKmz.value, compiled.value?.safety.passed, djiCompliance.value?.compliant]).toEqual([false, false, false]);
      const insIssue = compiled.value?.safety.issues.find((i) => i.code === 'INSUFFICIENT_WAYPOINTS');
      const djiIssue = djiCompliance.value?.issues.find((i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX');
      expect(insIssue && djiIssue).toBeTruthy();
      expect(localizeSafetyIssue(insIssue!, 'zh').title).toContain('至少需 2 个');
      expect(localizeDjiComplianceIssue(djiIssue!, 'zh').message).toContain('1 个有效航点');
      await expect(exportCurrentKmz()).rejects.toThrow(/INSUFFICIENT_WAYPOINTS/);
      expect(await triggerUiKmzExport()).toBe(false);
    }

    loadPreset('waypoint');
    const [wp0Alt, wp1Alt] = [mission.value.waypoints[0]!.alt, mission.value.waypoints[1]!.alt];
    const dragWp0 = (alt: number) => handleWaypointEnuDrag(0, { lng: mission.value.waypoints[0]!.lng, lat: mission.value.waypoints[0]!.lat, alt }, 'up', false);
    dragWp0(49.9);
    expect(mission.value.waypoints[0]!.alt).toBeCloseTo(49.9, 1);
    expect([cancelActiveGizmoDrag(true), mission.value.waypoints[0]!.alt]).toEqual([true, wp0Alt]);
    dragWp0(52.0);
    deleteWaypoint(0);
    expect(mission.value.waypoints[0]!.alt).toBe(wp1Alt);

    loadPreset('waypoint');
    switchMissionMode('mapping2d');
    setTool('drawPolygon');
    handleMapClick({ lng: 113.943, lat: 22.532, alt: 0 });
    handleMapClick({ lng: 113.944, lat: 22.533, alt: 0 });
    expect([draftVertices.value.length, canUndo.value]).toEqual([2, true]);
    for (const expectedLen of [1, 0]) {
      expect([undoMission(), draftVertices.value.length, interactionTool.value, mission.value.type]).toEqual([true, expectedLen, 'drawPolygon', 'mapping2d']);
    }
    setTool('select');
  });

  it('uses fast plan-only interactive compilation when KMZ modal is closed, lazily materializes KMZ on open/export, and deep-clones 5,000 WPs without JSON serialization', async () => {
    kmzModalOpen.value = false;
    loadMissionIntoEditor(createCampusPresetMission('mapping3d'), false, false);
    await compileCurrentMission();
    expect(compiled.value?.waypoints.length).toBeGreaterThan(20);
    expect([canExportKmz.value, kmzBytes.value, templateKml.value]).toEqual([true, null, '']);

    await materializeKmzArtifacts();
    expect(kmzBytes.value?.byteLength).toBeGreaterThan(200);
    expect(templateKml.value).toContain('<kml');
    expect(djiCompliance.value?.compliant).toBe(true);

    const big = createCampusPresetMission('waypoint');
    const baseWp = big.waypoints[0]!;
    big.waypoints = Array.from({ length: 5000 }, (_, i) => ({
      ...baseWp, id: `wp_${i}`, index: i, lng: baseWp.lng + i * 1e-5, actions: [{ id: `a_${i}`, type: 'takePhoto' as const }],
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
      { id: 'wp_poi_0', index: 0, lng: 113.94, lat: 22.53, alt: 50, headingMode: 'towardPOI', poiPoint: { lng: 113.941, lat: 22.531, alt: 12 }, actions: [{ id: 'a0', type: 'takePhoto' }] },
      { id: 'wp_poi_1', index: 1, lng: 113.942, lat: 22.532, alt: 55, actions: [] },
    ];
    base.actionTriggers = [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 10, action: { id: 'tr0', type: 'takePhoto', fileSuffix: 'orig' } }];
    base.surfaceInspectParams!.samplePoints = [{ position: { lng: 113.94, lat: 22.53, alt: 20 }, normal: { east: 1, north: 0, up: 0 } }];
    base.metadata = { tag: 'v1', nested: { flags: ['a', 'b'] } };

    const reactiveMission = reactive(base);
    const cloned = cloneMissionFast(reactiveMission);
    expect(() => structuredClone(cloned)).not.toThrow();

    cloned.waypoints[0]!.poiPoint!.alt = 999;
    cloned.actionTriggers![0]!.action.fileSuffix = 'changed';
    cloned.surfaceInspectParams!.samplePoints![0]!.position.alt = 888;
    cloned.surfaceInspectParams!.samplePoints![0]!.normal.east = -1;
    (cloned.metadata!.nested as { flags: string[] }).flags.push('c');
    expect([
      reactiveMission.waypoints[0]!.poiPoint!.alt, reactiveMission.actionTriggers![0]!.action.fileSuffix,
      reactiveMission.surfaceInspectParams!.samplePoints![0]!.position.alt, reactiveMission.surfaceInspectParams!.samplePoints![0]!.normal.east,
      (reactiveMission.metadata!.nested as { flags: string[] }).flags,
    ]).toEqual([12, 'orig', 20, 1, ['a', 'b']]);

    const followMission = createCampusPresetMission('waypoint');
    followMission.config.heightMode = 'realTimeFollowSurface';
    followMission.waypoints = [
      { id: 'f0', index: 0, lng: 113.94, lat: 22.53, alt: 50, groundAlt: 0, actions: [] },
      { id: 'f1', index: 1, lng: 113.94, lat: 22.53, alt: 50, groundAlt: 20, actions: [] },
    ];
    loadMissionIntoEditor(followMission, false, false);
    compiled.value = null;
    expect(canExportKmz.value).toBe(false);

    loadMissionIntoEditor(createCampusPresetMission('mapping2d'), false, false);
    applyAreaAltitudeM(25);
    expect(mission.value.areaParams?.altitudeM).toBe(25);
    expect(mission.value.areaParams?.targetGsdCm).toBeLessThan(1.5);
  });

  it('eliminates 2x duplicate spine polylines on single-pass missions and emits only 2-point inter-pass transition connectors on multi-pass missions', () => {
    const pts5k = Array.from({ length: 5000 }, (_, i) => i);
    const singleRes = partitionWaylinePolylines(pts5k, Array.from({ length: 5000 }, () => ({ passIndex: 0 })));
    expect([singleRes.passPolylines.length, singleRes.passPolylines[0]!.positions === pts5k, singleRes.transitionSegments.length]).toEqual([1, true, 0]);

    const multiRes = partitionWaylinePolylines(pts5k, Array.from({ length: 5000 }, (_, i) => ({ passIndex: Math.floor(i / 1000) })));
    expect(multiRes.passPolylines).toHaveLength(5);
    expect(multiRes.transitionSegments).toEqual([[999, 1000], [1999, 2000], [2999, 3000], [3999, 4000]]);

    const revisitRes = partitionWaylinePolylines(['p0', 'p1', 'p2', 'p3', 'p4', 'p5'], [0, 0, 1, 1, 0, 0].map((passIndex) => ({ passIndex })));
    expect(revisitRes.passPolylines).toEqual([{ passIndex: 0, positions: ['p0', 'p1'] }, { passIndex: 1, positions: ['p2', 'p3'] }, { passIndex: 0, positions: ['p4', 'p5'] }]);
    expect(revisitRes.transitionSegments).toEqual([['p1', 'p2'], ['p3', 'p4']]);

    const tpMission = reactive(createCampusPresetMission('waypoint'));
    tpMission.waypoints[0]!.actions = [{ id: 'a_tp', type: 'orientedShoot', targetPoint: { lng: 113.94, lat: 22.54, alt: 45 } }];
    tpMission.actionTriggers = [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 10, action: { id: 't_tp', type: 'orientedShoot', targetPoint: { lng: 113.94, lat: 22.54, alt: 45 } } }];
    const tpCloned = cloneMissionFast(tpMission);
    expect(() => structuredClone(tpCloned)).not.toThrow();
    tpCloned.waypoints[0]!.actions[0]!.targetPoint!.alt = 999;
    tpCloned.actionTriggers![0]!.action.targetPoint!.alt = 888;
    expect([tpMission.waypoints[0]!.actions[0]!.targetPoint!.alt, tpMission.actionTriggers![0]!.action.targetPoint!.alt]).toEqual([45, 45]);
  });

  it('invalidates KMZ cache on mission load/edit, prevents delete-vs-autosave/undo resurrection, and guards boot race & importKmz NFZ/async races (P0-1..P1-2)', async () => {
    const storage = new Map<string, string>();
    const prevLs = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => storage.clear(),
    };
    try {
      // P0-1: stale KMZ cache invalidated on loadMissionIntoEditor and scheduleCompile
      const mA = createCampusPresetMission('waypoint', 'm4e', 'cache_a');
      loadMissionIntoEditor(mA, false, false);
      await compileCurrentMission();
      const emptyB = createCampusPresetMission('waypoint', 'm4e', 'cache_empty_b');
      emptyB.waypoints = [];
      loadMissionIntoEditor(emptyB, false, false);
      expect((await compileKmzSnapshot()).waypointCount).toBe(0);
      loadMissionIntoEditor(mA, false, false);
      await compileCurrentMission();
      updateWaypointAt(0, { alt: 222 }, false);
      expect((await compileKmzSnapshot()).waylinesWpml).toContain('222');

      // P0-2: delete-vs-autosave + undo pruning
      createNewMission('waypoint');
      const delId = mission.value.id;
      await flushPendingAutoSave();
      mission.value.name = 'To Be Deleted';
      recordCoalescedEdit('mission.name');
      createNewMission('mapping2d');
      await removeSavedMission(delId);
      await flushPendingAutoSave();
      expect(savedMissions.value.some((m) => m.id === delId)).toBe(false);
      expect((await loadAllMissionsFromDb()).some((m) => m.id === delId)).toBe(false);
      undoMission();
      expect(mission.value.id).not.toBe(delId);

      // P0-3: embedded boot race does not overwrite host mission loaded before IDB resolves
      storage.clear();
      const oldDb = createCampusPresetMission('facade', 'm4e', 'old_db_boot');
      await saveMissionToDb(oldDb);
      const initP = initStudio();
      const hostM = createCampusPresetMission('waypoint', 'm4e', 'host_boot_mission');
      loadMissionIntoEditor(hostM, false, false);
      await initP;
      expect(mission.value.id).toBe('host_boot_mission');

      // P0-4 & P1-1: importKmzBytes validates active NFZs & supersedes in-flight compile
      const tour = createCampusPresetMission('waypoint', 'm4e', 'nfz_tour');
      const wp0 = tour.waypoints[0]!;
      const d = 0.001;
      setNoFlyZones([{
        id: 'nfz_test', name: 'Airport', minAltM: 0, maxAltM: 500, severity: 'prohibited', source: 'test',
        polygon: [{ lng: wp0.lng - d, lat: wp0.lat - d }, { lng: wp0.lng + d, lat: wp0.lat - d }, { lng: wp0.lng + d, lat: wp0.lat + d }, { lng: wp0.lng - d, lat: wp0.lat + d }],
      }]);
      const facadeKmz = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'imp_facade')).kmzBytes;
      const tourKmz = compileMissionToKmz(tour).kmzBytes;
      await importKmzBytes(tourKmz);
      expect(compiled.value?.safety.passed).toBe(false);
      expect(compiled.value?.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
      setNoFlyZones([]);

      loadMissionIntoEditor(mA, false, false);
      await compileCurrentMission();
      const origCompileKmz = workerClient.compileKmz.bind(workerClient);
      let releaseSlow!: () => void;
      let delayedOnce = false;
      (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = (m, opts, callOpts) => {
        const p = origCompileKmz(m, opts, callOpts);
        if (!delayedOnce) {
          delayedOnce = true;
          return new Promise((resolve, reject) => { void p.then((res) => { releaseSlow = () => resolve(res); }, reject); });
        }
        return p;
      };
      try {
        const slowCompile = compileCurrentMission();
        await new Promise((r) => setTimeout(r, 20));
        await importKmzBytes(facadeKmz);
        const importedCount = compiled.value?.waypoints.length ?? 0;
        releaseSlow?.();
        await slowCompile;
        expect([mission.value.type, compiled.value?.waypoints.length, isCompiling.value]).toEqual(['facade', importedCount, false]);
      } finally {
        (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = origCompileKmz;
      }

      // P1-2: materializeKmzArtifacts runs finalizeCompiledMission when superseding compileCurrentMission
      loadMissionIntoEditor(createCampusPresetMission('mapping3d'), false, false);
      await compileCurrentMission();
      selectWaypoint(activeWaypoints.value.length - 1);
      setSimulationProgress(0.5);
      simPlaying.value = true;
      let rendered = 0;
      let observed = 0;
      setBridgeObserver({ onMissionCompiled: () => { observed += 1; } });
      registerSceneController({
        setTheme() {}, setBasemap() {}, setDemoCampusVisible() {}, setGizmoVisible() {}, setFovVisible() {},
        setInteractionTool() {}, renderNoFlyZones() {}, renderFrustum() {}, updateSimulatedDrone() {},
        cancelGizmoDrag: () => false, exitFpvView() {}, renderDraftVertices() {}, updateSelectedWaypointVisual() {},
        setDragCancelHandler() {}, renderMission() { rendered += 1; },
      } as unknown as Parameters<typeof registerSceneController>[0]);
      rendered = 0;
      const oneWp = createCampusPresetMission('waypoint');
      oneWp.waypoints = [oneWp.waypoints[0]!];
      mission.value = oneWp;
      kmzModalOpen.value = false;
      await materializeKmzArtifacts();
      expect([selectedWaypointIndex.value, simPlaying.value, rendered >= 1, observed >= 1]).toEqual([0, false, true, true]);
    } finally {
      setBridgeObserver(null);
      registerSceneController(null);
      setNoFlyZones([]);
      stopSimulation();
      (globalThis as { localStorage?: unknown }).localStorage = prevLs;
    }
  });

  it('hardens sdkBridge payloads, theme/locale/NFZ sanitization, IndexedDB/serverSync parsing, simulation/FPV/ENU undo, imagery URLs, and 3D Tiles error formatting (P1-3..UI-D6)', async () => {
    const prevLs = (globalThis as { localStorage?: unknown }).localStorage;
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevFetch = globalThis.fetch;
    const storage = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => storage.clear(),
    };
    (globalThis as { document?: unknown }).document = { documentElement: { dataset: {}, lang: 'en' } };
    try {
      // P1-6: indexedDb resilient to corrupt non-array / [null] JSON
      for (const bad of ['{}', '123', '[null]']) {
        storage.set('openwayline:missions:fallback', bad);
        expect(await loadAllMissionsFromDb()).toEqual([]);
        await saveMissionToDb(createCampusPresetMission('waypoint', 'm4e', 'ok_id'));
        storage.set('openwayline:missions:fallback', bad);
        await deleteMissionFromDb('ok_id');
      }
      storage.set('openwayline:nfz:fallback', '{"bad":1}');
      expect(await loadNfzsFromDb()).toEqual([]);

      // P2-5: serverSync trimBase, invalid JSON in fetchNfz, null mission / null items
      const urls: string[] = [];
      globalThis.fetch = (async (u: RequestInfo | URL) => {
        urls.push(String(u));
        return new Response(JSON.stringify({ items: [null] }), { status: 200 });
      }) as typeof fetch;
      expect(await fetchMissionsFromServer('http://127.0.0.1:3100/api/ ')).toEqual([]);
      expect(urls[0]).toBe('http://127.0.0.1:3100/api/missions');
      globalThis.fetch = (async () => new Response('<html>502</html>', { status: 200 })) as typeof fetch;
      expect(await fetchNfzFromServer('http://127.0.0.1:3100/api')).toEqual([]);
      globalThis.fetch = (async () => new Response('null', { status: 200 })) as typeof fetch;
      await expect(fetchMissionByIdFromServer('m1', 'http://127.0.0.1:3100/api')).rejects.toBeInstanceOf(ServerHttpError);

      // P1-3, P1-4, P1-5: sdkBridge validation, deep-merge, NFZ dedup & monotonic demo IDs
      const listeners: Array<(ev: unknown) => Promise<void> | void> = [];
      const posted: Array<Record<string, unknown>> = [];
      const mockParent = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
      (globalThis as { window?: unknown }).window = {
        location: { origin: 'http://localhost:4173', hostname: 'localhost', search: '?embed=1' },
        parent: mockParent,
        addEventListener: (t: string, fn: (ev: unknown) => void) => { if (t === 'message') listeners.push(fn); },
        removeEventListener: (t: string, fn: (ev: unknown) => void) => {
          if (t === 'message') { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }
        },
      };
      expect(initSdkBridge()).not.toBeNull();
      const send = async (id: string, cmd: Parameters<typeof createRequestMessage>[1], payload: unknown) => {
        const before = posted.length;
        const req = createRequestMessage(id, cmd, payload as never);
        for (const fn of [...listeners]) await fn({ origin: 'http://localhost:4173', source: mockParent, data: req });
        return posted.slice(before).find((m) => m.kind === 'response' && m.id === id);
      };
      expect((await send('c1', 'loadMission', { mission: { type: 'mapping2d', areaParams: { altitudeM: 80 } } }))?.ok).toBe(true);
      expect(mission.value.areaParams?.polygon.length).toBeGreaterThanOrEqual(3);
      expect((await send('c2', 'loadMission', { mission: { type: 'mapping2d', areaParams: undefined } }))?.ok).toBe(true);
      expect(mission.value.areaParams).toBeDefined();
      expect((await send('c3', 'loadMission', { mission: { type: 'waypoint', config: { takeoffPoint: undefined }, waypoints: [{ lng: 113.94, lat: 22.53, alt: 50 }] } }))?.ok).toBe(true);
      expect(mission.value.config.takeoffPoint).toBeDefined();
      expect(mission.value.waypoints[0]?.actions).toEqual([]);
      expect((await send('c4', 'setTheme', { theme: 'invalid' }))?.ok).toBe(false);
      expect((await send('c5', 'setLocale', { locale: 'fr' }))?.ok).toBe(false);
      applyTheme('dark');
      applyTheme('invalid' as never);
      expect([theme.value, locale.value]).toEqual(['dark', 'en']);
      const nfzResp = await send('c6', 'setNoFlyZones', {
        nfzs: [
          { id: 'bad1', name: 'Bad', polygon: [{ lng: 113.9, lat: 22.5 }] },
          { id: 'bad2', name: 'NaN', polygon: [{ lng: NaN, lat: 22.5 }, { lng: 113.9, lat: 22.5 }, { lng: 113.9, lat: 22.6 }] },
          { id: 'dup', name: 'A', polygon: [{ lng: 113.9, lat: 22.5 }, { lng: 113.91, lat: 22.5 }, { lng: 113.91, lat: 22.51 }] },
          { id: 'dup', name: 'B', polygon: [{ lng: 113.92, lat: 22.5 }, { lng: 113.93, lat: 22.5 }, { lng: 113.93, lat: 22.51 }] },
        ],
      });
      expect([nfzResp?.ok, nfzs.value.length]).toEqual([true, 1]);
      setNoFlyZones([]);
      const origNow = Date.now;
      Date.now = () => 1700000123456;
      try {
        addDemoNfzNearCampus();
        addDemoNfzNearCampus();
        expect(nfzs.value).toHaveLength(2);
        expect(nfzs.value[0]!.id).not.toBe(nfzs.value[1]!.id);
      } finally { Date.now = origNow; setNoFlyZones([]); }
      destroySdkBridge();

      // P1-7, P2-1, P2-2, P2-3, UI-D6: simulation NaN/unmount, FPV exit on 0 WPs, updateWaypointAction/ENU undo, tilesError
      loadPreset('waypoint');
      await compileCurrentMission();
      const actId = mission.value.waypoints[0]!.actions[0]!.id;
      const origSuffix = mission.value.waypoints[0]!.actions[0]!.fileSuffix;
      updateWaypointAction(0, actId, { fileSuffix: 'changed_discrete' });
      expect([canUndo.value, undoMission(), mission.value.waypoints[0]!.actions[0]!.fileSuffix]).toEqual([true, true, origSuffix]);

      loadPreset('facade');
      await compileCurrentMission();
      clearUndoHistory();
      handleWaypointEnuDrag(0, { lng: 113.94, lat: 22.53, alt: 90 }, 'up', false);
      expect(canUndo.value).toBe(false);

      loadPreset('waypoint');
      mission.value.waypoints = mission.value.waypoints.slice(0, 1);
      await compileCurrentMission();
      let exitedFpv = 0;
      registerSceneController({
        setTheme() {}, setBasemap() {}, setDemoCampusVisible() {}, setGizmoVisible() {}, setFovVisible() {},
        setInteractionTool() {}, renderNoFlyZones() {}, renderFrustum() {}, updateSimulatedDrone() {},
        cancelGizmoDrag: () => false, renderDraftVertices() {}, renderMission() {}, updateSelectedWaypointVisual() {},
        enterFpvView() {}, enterFpvPose() {}, updateFpvPose() {}, setDragCancelHandler() {},
        exitFpvView() { exitedFpv += 1; },
        load3DTileset: async () => { throw { statusCode: 404 }; },
      } as unknown as Parameters<typeof registerSceneController>[0]);
      toggleFpv();
      expect(fpvActive.value).toBe(true);
      deleteSelectedWaypoint();
      await compileCurrentMission();
      expect([fpvActive.value, exitedFpv]).toEqual([false, 1]);

      expect(await load3DTilesUrl('http://invalid.test/tileset.json')).toBe(false);
      expect(toasts.value[toasts.value.length - 1]?.text).toContain('HTTP 404');

      loadPreset('waypoint');
      await compileCurrentMission();
      setSimulationProgress(Number.NaN);
      expect([simProgress.value, simTelemetry.value]).toEqual([0, null]);
      toggleSimulationPlayback();
      expect(simPlaying.value).toBe(true);
      registerSceneController(null);
      expect(simPlaying.value).toBe(false);

      // P1-8 & P2-4: offlineImagery URL/zoom/TMS + partitionWaylinePolylines + getWaypointVisualAlt + badge indices
      expect(createBasemapImageryProvider({ provider: 'custom', url: 'javascript:alert(1)' }, 'dark')).toBeNull();
      expect(createBasemapImageryProvider({ provider: 'custom', url: 'file:///etc/passwd/{z}/{x}/{y}.png' }, 'dark')).toBeNull();
      expect(createBasemapImageryProvider({ provider: 'custom', url: 'https://example.com/no-placeholders.png' }, 'dark')).toBeNull();
      const tms = createBasemapImageryProvider({
        provider: 'custom', url: 'https://tiles.example.com/{z}/{x}/{y}.png?row={y}', scheme: 'tms', minZoom: 18, maxZoom: 5,
      }, 'dark') as unknown as { url: string; minimumLevel: number; maximumLevel: number } | null;
      expect(tms).toMatchObject({ url: 'https://tiles.example.com/{z}/{x}/{reverseY}.png?row={reverseY}', minimumLevel: 5, maximumLevel: 18 });

      const sliced = partitionWaylinePolylines(['p0', 'p1', 'p2', 'p3'], [{ passIndex: 1.5 }, { passIndex: Number.POSITIVE_INFINITY }]);
      expect(sliced.passPolylines).toEqual([]);
      expect(sliced.transitionSegments).toEqual([['p0', 'p1']]);
      const singleSliced = partitionWaylinePolylines(['p0', 'p1', 'p2', 'p3'], [{ passIndex: Number.NaN }, { passIndex: Number.NaN }]);
      expect(singleSliced.passPolylines).toEqual([{ passIndex: 0, positions: ['p0', 'p1'] }]);
      expect(getWaypointVisualAlt({ id: 'w', index: 0, lng: 113.9, lat: 22.5, alt: Number.NaN, groundAlt: 20, actions: [] }, 'aboveGroundLevel')).toBe(20);
      expect(decodeURIComponent(createWaypointBadgeDataUrl(Number.NaN, false, false, 'dark'))).toContain('>1<');
    } finally {
      destroySdkBridge();
      registerSceneController(null);
      setLocale('en');
      applyTheme('dark');
      setNoFlyZones([]);
      globalThis.fetch = prevFetch;
      (globalThis as { localStorage?: unknown }).localStorage = prevLs;
      (globalThis as { window?: unknown }).window = prevWin;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
