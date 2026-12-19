import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compileMissionToKmz, createSyntheticDemGrid, parseKmzToMission, planMission,
  type CompiledWayline, type ElevationGrid, type Mission, type NoFlyZone,
} from '@open-wayline/core';
import { OpenWaylineEditor } from '@open-wayline/sdk';
import { createRequestMessage } from '@open-wayline/sdk/protocol';
import { DEMO_CAMPUS_CENTER } from '../cesium/demoCampus';
import { createCampusPresetMission, getDeterministicPresetId } from '../data/sampleMissions';
import { loadAllMissionsFromDb, saveMissionToDb } from '../data/indexedDb';
import {
  addWaypointAt, clearElevationGrid, clearInactiveSavedMissions, clearUndoHistory,
  compileCurrentMission, compileKmzSnapshot, compiled, createNewMission, djiCompliance,
  djiStrictMode, elevationGrid, flushPendingAutoSave, fpvActive, importKmzBytes, importKmzFile,
  importNfzGeoJsonFile, initStudio, interactionTool, isCompiling, kmzModalOpen, loadGeoTiffFile,
  loadMissionIntoEditor, loadSampleCampusDem, mission, nfzs, pullMissionsFromLocalServer,
  recordCoalescedEdit, registerSceneController, removeSavedMission, saveAllServerMissionsLocally,
  savedMissions, selectServerMission, serverMissions, setBridgeObserver, setDjiStrictMode,
  setNoFlyZones, setTool, toasts, toggleFpv, waylinesWpml, workerClient,
} from '../store/studioStore';
import { destroySdkBridge, initSdkBridge } from '../bridge/sdkBridge';
import type { WaylineSceneController } from '../cesium/sceneController';
import { messages } from '../i18n';
import { parseValidNumber, syncInputValue } from '../components/RightInspector.vue';

const LS_MISSIONS_KEY = 'openwayline:missions:fallback';
const LS_NFZ_KEY = 'openwayline:nfz:fallback';

// Shared controllable async IndexedDB mock (indexedDb.ts caches dbPromise once opened).
// When useIdbBacking is false, delegates to activeStorage so Round-2 tests using storage.clear() stay order-independent.
let useIdbBacking = false;
let activeStorage = new Map<string, string>();
const idbMissions = new Map<string, Mission>();
const idbNfzs = new Map<string, unknown>();
let onPutHook: ((val: Mission, complete: () => void) => boolean) | null = null;
let onGetAllHook: ((storeName: string, finish: (items: unknown[]) => void) => boolean) | null = null;

function readStorageList(storeName: string): Array<{ id: string }> {
  const key = storeName === 'no_fly_zones' ? LS_NFZ_KEY : LS_MISSIONS_KEY;
  try {
    const raw = activeStorage.get(key);
    return raw ? (JSON.parse(raw) as Array<{ id: string }>) : [];
  } catch { return []; }
}

function writeStorageList(storeName: string, items: Array<{ id: string }>): void {
  const key = storeName === 'no_fly_zones' ? LS_NFZ_KEY : LS_MISSIONS_KEY;
  activeStorage.set(key, JSON.stringify(items));
}

const mockDb = {
  objectStoreNames: { contains: () => true },
  createObjectStore: () => {},
  transaction: (storeName: string) => {
    const backing = storeName === 'no_fly_zones' ? idbNfzs : idbMissions;
    const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: () => unknown } = {
      objectStore: () => ({
        getAll: () => {
          const req: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
          const finish = (items: unknown[]) => { req.result = items; req.onsuccess?.(); };
          if (useIdbBacking && onGetAllHook && onGetAllHook(storeName, finish)) return req;
          queueMicrotask(() => finish(useIdbBacking ? Array.from(backing.values()) : readStorageList(storeName)));
          return req;
        },
        put: (val: { id: string }) => {
          if (useIdbBacking) {
            backing.set(val.id, val as Mission);
            if (storeName === 'missions' && onPutHook && onPutHook(val as Mission, () => tx.oncomplete?.())) return;
          } else {
            const list = readStorageList(storeName).filter((m) => m.id !== val.id);
            writeStorageList(storeName, [val, ...list]);
          }
          queueMicrotask(() => tx.oncomplete?.());
        },
        delete: (id: string) => {
          if (useIdbBacking) backing.delete(id);
          else writeStorageList(storeName, readStorageList(storeName).filter((m) => m.id !== id));
          queueMicrotask(() => tx.oncomplete?.());
        },
        clear: () => {
          if (useIdbBacking) backing.clear();
          else activeStorage.delete(storeName === 'no_fly_zones' ? LS_NFZ_KEY : LS_MISSIONS_KEY);
          queueMicrotask(() => tx.oncomplete?.());
        },
      }),
    };
    return tx;
  },
};

const prevGlobalIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;
(globalThis as { indexedDB?: unknown }).indexedDB = {
  open: () => {
    const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = { result: mockDb };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  },
};

afterAll(() => {
  (globalThis as { indexedDB?: unknown }).indexedDB = prevGlobalIndexedDb;
});

function makeFakeSceneCtrl() {
  const renderedMissions: string[] = [];
  let flyToCalls = 0;
  const ctrl = {
    setDragCancelHandler: () => {},
    setTheme: () => {},
    setBasemap: () => {},
    setDemoCampusVisible: () => {},
    setGizmoVisible: () => {},
    setFovVisible: () => {},
    setInteractionTool: () => {},
    renderNoFlyZones: () => {},
    renderMission: (m: Mission) => { renderedMissions.push(m.id); },
    renderFrustum: () => {},
    renderDraftVertices: () => {},
    updateSimulatedDrone: () => {},
    updateSelectedWaypointVisual: () => {},
    cancelGizmoDrag: () => false,
    enterFpvView: () => {},
    enterFpvPose: () => {},
    updateFpvPose: () => {},
    exitFpvView: () => {},
    flyToMission: () => { flyToCalls += 1; },
  } as unknown as WaylineSceneController;
  return { ctrl, renderedMissions, getFlyToCalls: () => flyToCalls };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockTextFile(name: string, content: string): File {
  return { name, text: async () => content } as unknown as File;
}

function makeMockBinaryFile(name: string, bytes: Uint8Array): File {
  return {
    name,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as File;
}

function makeInputEvent(value: string, badInput = false) {
  const target = { value, validity: { badInput } };
  return { target, event: { target } as unknown as Event };
}

describe('studioStore & RightInspector Round-2 regression tests', () => {
  let prevLs: unknown;
  let prevFetch: typeof globalThis.fetch;
  let storage: Map<string, string>;

  beforeEach(() => {
    useIdbBacking = false;
    onPutHook = null;
    onGetAllHook = null;
    prevLs = (globalThis as { localStorage?: unknown }).localStorage;
    prevFetch = globalThis.fetch;
    storage = new Map<string, string>();
    activeStorage = storage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => storage.clear(),
    };
    toasts.value = [];
    setNoFlyZones([]);
    setTool('select');
    clearUndoHistory();
  });

  afterEach(async () => {
    await flushPendingAutoSave();
    setNoFlyZones([]);
    setTool('select');
    toasts.value = [];
    globalThis.fetch = prevFetch;
    (globalThis as { localStorage?: unknown }).localStorage = prevLs;
  });

  it('Defect 1: saveAllServerMissionsLocally() re-imports previously deleted mission IDs instead of silently dropping them', async () => {
    const targetMission = createCampusPresetMission('facade', 'm4e', 'srv_reimport_deleted_1');
    const siblingMission = createCampusPresetMission('mapping2d', 'm4e', 'srv_reimport_other_2');
    const activeMission = createCampusPresetMission('waypoint', 'm4e', 'srv_active_keep');

    loadMissionIntoEditor(targetMission, false, false, true);
    await flushPendingAutoSave();
    loadMissionIntoEditor(activeMission, false, false, true);
    await flushPendingAutoSave();

    await removeSavedMission(targetMission.id);
    expect(savedMissions.value.some((m) => m.id === targetMission.id)).toBe(false);
    expect((await loadAllMissionsFromDb()).some((m) => m.id === targetMission.id)).toBe(false);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ missions: [targetMission, siblingMission] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await saveAllServerMissionsLocally();

    expect(savedMissions.value.some((m) => m.id === targetMission.id)).toBe(true);
    expect(savedMissions.value.some((m) => m.id === siblingMission.id)).toBe(true);
    const dbMissions = await loadAllMissionsFromDb();
    expect(dbMissions.some((m) => m.id === targetMission.id)).toBe(true);
    expect(dbMissions.some((m) => m.id === siblingMission.id)).toBe(true);
    expect(toasts.value[toasts.value.length - 1]).toMatchObject({
      kind: 'success',
      text: `${messages.value.toast.serverLoaded} (2)`,
    });

    // Verify editing and auto-saving the re-imported mission works again (not permanently tombstoned)
    loadMissionIntoEditor(targetMission, false, false);
    mission.value.name = 'Re-imported & Editable';
    recordCoalescedEdit('mission.name');
    await flushPendingAutoSave();
    expect((await loadAllMissionsFromDb()).find((m) => m.id === targetMission.id)?.name).toBe('Re-imported & Editable');
  });

  it('Defect 2: importNfzGeoJsonFile() rejects out-of-range coordinates (EPSG:3857) and reports exact sanitized counts', async () => {
    setTool('drawPolygon');
    const epsg3857GeoJson = JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { name: 'WebMercator NFZ' },
        geometry: {
          type: 'Polygon',
          coordinates: [[[12684000, 2576000], [12685000, 2576000], [12685000, 2577000], [12684000, 2576000]]],
        },
      }],
    });

    const rejected = await importNfzGeoJsonFile(makeMockTextFile('epsg3857.geojson', epsg3857GeoJson));
    expect(rejected).toBe(false);
    expect(nfzs.value).toHaveLength(0);
    expect(interactionTool.value).toBe('drawPolygon');
    expect(toasts.value[toasts.value.length - 1]).toMatchObject({
      kind: 'error',
      text: messages.value.toast.nfzEmptyError,
    });

    const mixedGeoJson = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'Bad Projected Zone' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[12684000, 2576000], [12685000, 2576000], [12685000, 2577000], [12684000, 2576000]]],
          },
        },
        {
          type: 'Feature',
          properties: { name: 'Valid WGS84 Zone', maxAltM: 180 },
          geometry: {
            type: 'Polygon',
            coordinates: [[[113.94, 22.53], [113.942, 22.53], [113.942, 22.532], [113.94, 22.53]]],
          },
        },
        {
          type: 'Feature',
          properties: { name: 'Out-of-range Latitude' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[113.94, 120], [113.95, 120], [113.95, 121], [113.94, 120]]],
          },
        },
      ],
    });

    const accepted = await importNfzGeoJsonFile(makeMockTextFile('mixed.geojson', mixedGeoJson));
    expect(accepted).toBe(true);
    expect(nfzs.value).toHaveLength(1);
    expect(nfzs.value[0]?.name).toBe('Valid WGS84 Zone');
    expect(interactionTool.value).toBe('select');
    expect(toasts.value[toasts.value.length - 1]).toMatchObject({
      kind: 'success',
      text: `${messages.value.toast.nfzImported} (1)`,
    });
  });

  it('Defect 3: non-active removeSavedMission() during initStudio() boot never resurrects deleted mission or breaks auto-save', async () => {
    const deletedDuringBoot = createCampusPresetMission('facade', 'm4e', 'boot_del_newest');
    deletedDuringBoot.updatedAt = '2026-12-20T12:00:00.000Z';
    const survivingStored = createCampusPresetMission('mapping2d', 'm4e', 'boot_surviving_older');
    survivingStored.updatedAt = '2026-12-19T12:00:00.000Z';

    await saveMissionToDb(survivingStored);
    await saveMissionToDb(deletedDuringBoot);

    const activeBeforeBoot = createCampusPresetMission('waypoint', 'm4e', 'boot_active_current');
    loadMissionIntoEditor(activeBeforeBoot, false, false);
    savedMissions.value = [];

    // Start boot and delete the newest (non-active) stored mission while initStudio() is awaiting DB load
    const initPromise = initStudio();
    const removePromise = removeSavedMission(deletedDuringBoot.id);
    await Promise.all([initPromise, removePromise]);

    expect(mission.value.id).not.toBe(deletedDuringBoot.id);
    expect(savedMissions.value.some((m) => m.id === deletedDuringBoot.id)).toBe(false);
    expect(savedMissions.value.some((m) => m.id === survivingStored.id)).toBe(true);

    // Active mission auto-save must remain completely functional
    mission.value.name = 'Boot Survivor AutoSave OK';
    recordCoalescedEdit('mission.name');
    await flushPendingAutoSave();
    expect((await loadAllMissionsFromDb()).find((m) => m.id === mission.value.id)?.name).toBe('Boot Survivor AutoSave OK');

    // Even if a deleted ID lingers as the newest DB entry on an unmodified boot, survivingStored filters it out
    storage.clear();
    await saveMissionToDb(survivingStored);
    await saveMissionToDb(deletedDuringBoot);
    savedMissions.value = [];
    await initStudio();
    expect(mission.value.id).toBe(survivingStored.id);
    expect(savedMissions.value.some((m) => m.id === deletedDuringBoot.id)).toBe(false);

    // And when the ONLY stored mission in DB is deleted during boot, boot keeps current mission without resurrecting it
    storage.clear();
    const onlyStored = createCampusPresetMission('mappingPrism', 'm4e', 'boot_only_deleted');
    await saveMissionToDb(onlyStored);
    loadMissionIntoEditor(activeBeforeBoot, false, false);
    savedMissions.value = [];
    const initOnlyP = initStudio();
    const removeOnlyP = removeSavedMission(onlyStored.id);
    await Promise.all([initOnlyP, removeOnlyP]);
    expect(mission.value.id).toBe(activeBeforeBoot.id);
    expect(savedMissions.value.some((m) => m.id === onlyStored.id)).toBe(false);
  });

  it('Defect 4: slow importKmzBytes() / importKmzFile() never clobbers newer loadMissionIntoEditor(), newer importKmzBytes(), or createNewMission()', async () => {
    const facadeKmz = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'race_imp_facade')).kmzBytes;
    const prismKmz = compileMissionToKmz(createCampusPresetMission('mappingPrism', 'm4e', 'race_imp_prism')).kmzBytes;
    const stripKmz = compileMissionToKmz(createCampusPresetMission('mappingStrip', 'm4e', 'race_imp_strip')).kmzBytes;

    // 4a: Slow parseKmz superseded by loadMissionIntoEditor()
    const origParseKmz = workerClient.parseKmz.bind(workerClient);
    const parseStarted = createDeferred<void>();
    const releaseParse = createDeferred<void>();
    let delayParseOnce = true;
    (workerClient as unknown as { parseKmz: typeof workerClient.parseKmz }).parseKmz = (buf, opts) => {
      const p = origParseKmz(buf, opts);
      if (!delayParseOnce) return p;
      delayParseOnce = false;
      parseStarted.resolve();
      return releaseParse.promise.then(() => p);
    };

    try {
      const slowImportP = importKmzBytes(facadeKmz);
      await parseStarted.promise;

      const newerMission = createCampusPresetMission('mapping2d', 'm4e', 'race_newer_editor_load');
      loadMissionIntoEditor(newerMission, false, false);
      await compileCurrentMission();
      const toastCountBeforeRelease = toasts.value.length;

      releaseParse.resolve();
      const slowRes = await slowImportP;

      expect(slowRes.superseded).toBe(true);
      expect(mission.value.id).toBe(newerMission.id);
      expect(mission.value.type).toBe('mapping2d');
      expect(toasts.value.length).toBe(toastCountBeforeRelease);
    } finally {
      (workerClient as unknown as { parseKmz: typeof workerClient.parseKmz }).parseKmz = origParseKmz;
    }

    // 4b: Slow validateDjiCompliance superseded by a newer importKmzBytes()
    const origValidate = workerClient.validateDjiCompliance.bind(workerClient);
    const validateStarted = createDeferred<void>();
    const releaseValidate = createDeferred<void>();
    let delayValidateOnce = true;
    (workerClient as unknown as { validateDjiCompliance: typeof workerClient.validateDjiCompliance }).validateDjiCompliance = (buf, opts, callOpts) => {
      const p = origValidate(buf, opts, callOpts);
      if (!delayValidateOnce) return p;
      delayValidateOnce = false;
      validateStarted.resolve();
      return releaseValidate.promise.then(() => p);
    };

    try {
      const slowFirstP = importKmzBytes(facadeKmz);
      await validateStarted.promise;

      const newerRes = await importKmzBytes(prismKmz);
      expect(newerRes.superseded).toBeUndefined();
      expect(mission.value.type).toBe('mappingPrism');
      const prismWpCount = compiled.value?.waypoints.length;

      releaseValidate.resolve();
      const slowFirstRes = await slowFirstP;

      expect(slowFirstRes.superseded).toBe(true);
      expect(mission.value.type).toBe('mappingPrism');
      expect(compiled.value?.waypoints.length).toBe(prismWpCount);
    } finally {
      (workerClient as unknown as { validateDjiCompliance: typeof workerClient.validateDjiCompliance }).validateDjiCompliance = origValidate;
    }

    // 4c: Slow plan (when NFZ active) inside importKmzFile() superseded by createNewMission() -> returns false
    setNoFlyZones([{
      id: 'nfz_race', name: 'Race NFZ', minAltM: 0, maxAltM: 200, severity: 'prohibited', source: 'test',
      polygon: [{ lng: 113.9, lat: 22.5 }, { lng: 113.91, lat: 22.5 }, { lng: 113.91, lat: 22.51 }],
    }]);
    const origPlan = workerClient.plan.bind(workerClient);
    const planStarted = createDeferred<void>();
    const releasePlan = createDeferred<void>();
    let delayPlanOnce = true;
    (workerClient as unknown as { plan: typeof workerClient.plan }).plan = (m, opts, callOpts) => {
      const p = origPlan(m, opts, callOpts);
      if (!delayPlanOnce || callOpts?.channel !== null) return p;
      delayPlanOnce = false;
      planStarted.resolve();
      return releasePlan.promise.then(() => p);
    };

    try {
      const slowFileP = importKmzFile(makeMockBinaryFile('slow-strip.kmz', stripKmz));
      await planStarted.promise;

      createNewMission('waypoint');
      const createdId = mission.value.id;

      releasePlan.resolve();
      const imported = await slowFileP;

      expect(imported).toBe(false);
      expect(mission.value.id).toBe(createdId);
      expect(mission.value.type).toBe('waypoint');
    } finally {
      (workerClient as unknown as { plan: typeof workerClient.plan }).plan = origPlan;
      setNoFlyZones([]);
    }

    // 4d: Single non-superseded importKmzFile() still commits cleanly and returns true
    const ok = await importKmzFile(makeMockBinaryFile('clean-strip.kmz', stripKmz));
    expect(ok).toBe(true);
    expect(mission.value.type).toBe('mappingStrip');
  });

  it('Defect 5: RightInspector parseValidNumber rejects non-integers for step=1 fields (solid.sides) and syncInputValue restores valid DOM value', () => {
    // Reject non-integer input on step=1 integer field (solid.sides: min=4, max=36, step=1)
    const decimal = makeInputEvent('6.5');
    expect(parseValidNumber(decimal.event, 4, 36, 1)).toBeNull();
    // On blur/change, syncInputValue resets DOM input back to committed valid integer
    syncInputValue(decimal.event, 8);
    expect(decimal.target.value).toBe('8');

    // Boundary & invalid checks for step=1
    for (const bad of ['4.1', '35.9', '3', '37', '', '   ', 'NaN', 'Infinity']) {
      expect(parseValidNumber(makeInputEvent(bad).event, 4, 36, 1)).toBeNull();
    }

    // Valid integers work smoothly (including multi-digit typing & boundaries)
    for (const [raw, expected] of [['4', 4], ['8', 8], ['12', 12], ['36', 36], [' 16 ', 16], ['8.0', 8]] as const) {
      expect(parseValidNumber(makeInputEvent(raw).event, 4, 36, 1)).toBe(expected);
    }

    // Normalizes '-0' to +0 and still allows decimals for step='any' fields
    expect(Object.is(parseValidNumber(makeInputEvent('-0').event, -10, 10, 1), 0)).toBe(true);
    expect(parseValidNumber(makeInputEvent('6.5').event, 4, 36, 'any')).toBe(6.5);
    expect(parseValidNumber(makeInputEvent('6.5').event, 4, 36)).toBe(6.5);

    // badInput clears and resyncs back to committed value
    const badInputEv = makeInputEvent('', true);
    syncInputValue(badInputEv.event, 12);
    expect(badInputEv.target.value).toBe('12');
  });
});

describe('studioStore & sdkBridge Round-3 regression tests', () => {
  let prevFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    prevFetch = globalThis.fetch;
    useIdbBacking = true;
    onPutHook = null;
    onGetAllHook = null;
    idbMissions.clear();
    idbNfzs.clear();
    serverMissions.value = [];
    toasts.value = [];
    setNoFlyZones([]);
    setTool('select');
    setBridgeObserver(null);
    registerSceneController(null);
    clearUndoHistory();
    await flushPendingAutoSave();
  });

  afterEach(async () => {
    onPutHook = null;
    onGetAllHook = null;
    await flushPendingAutoSave();
    setBridgeObserver(null);
    registerSceneController(null);
    serverMissions.value = [];
    toasts.value = [];
    globalThis.fetch = prevFetch;
    useIdbBacking = false;
  });

  it('Defect 1A: runImportKmzBytes() commits atomically even when a corrupt 2nd importKmzBytes() fails during persistCurrentMissionLocally()', async () => {
    const scene = makeFakeSceneCtrl();
    registerSceneController(scene.ctrl);
    const bridgeCompiledIds: string[] = [];
    setBridgeObserver({ onMissionCompiled: (m) => bridgeCompiledIds.push(m.id) });

    const initial = createCampusPresetMission('waypoint', 'm4e', 'r3_d1a_initial');
    loadMissionIntoEditor(initial, false, false, true);
    await flushPendingAutoSave();
    await compileCurrentMission();
    scene.renderedMissions.length = 0;
    bridgeCompiledIds.length = 0;
    const flyCallsBefore = scene.getFlyToCalls();

    const kmz1 = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'r3_d1a_kmz1')).kmzBytes;
    const corruptKmz2 = new Uint8Array([0x00, 0x01, 0x02, 0x03]);

    const putStarted = createDeferred<void>();
    const releasePut = createDeferred<void>();
    onPutHook = (val, complete) => {
      if (val.type !== 'facade') return false;
      putStarted.resolve();
      void releasePut.promise.then(complete);
      return true;
    };

    const imp1P = importKmzBytes(kmz1);
    await putStarted.promise;

    const committedId = mission.value.id;
    expect(mission.value.type).toBe('facade');
    // Scene, bridge observer, camera fly-to, and success toast must ALREADY be synced atomically before persist completes
    expect(scene.renderedMissions).toContain(committedId);
    expect(bridgeCompiledIds).toContain(committedId);
    expect(scene.getFlyToCalls()).toBe(flyCallsBefore + 1);
    expect(toasts.value.some((t) => t.kind === 'success' && t.text.includes(messages.value.toast.kmzImported))).toBe(true);

    // 2nd corrupt import fails after bumping missionSwitchGeneration
    await expect(importKmzBytes(corruptKmz2)).rejects.toThrow();

    releasePut.resolve();
    const imp1Res = await imp1P;

    expect(mission.value.id).toBe(committedId);
    expect(imp1Res.superseded).toBeUndefined();
    expect(savedMissions.value.some((m) => m.id === committedId)).toBe(true);
    expect((await loadAllMissionsFromDb()).some((m) => m.id === committedId)).toBe(true);
  });

  it('Defect 1B: importKmzFile() commits atomically and returns true even when selectServerMission() hits 404 during persistCurrentMissionLocally()', async () => {
    const scene = makeFakeSceneCtrl();
    registerSceneController(scene.ctrl);
    const bridgeCompiledIds: string[] = [];
    setBridgeObserver({ onMissionCompiled: (m) => bridgeCompiledIds.push(m.id) });

    const initial = createCampusPresetMission('waypoint', 'm4e', 'r3_d1b_initial');
    loadMissionIntoEditor(initial, false, false, true);
    await flushPendingAutoSave();
    await compileCurrentMission();
    scene.renderedMissions.length = 0;
    bridgeCompiledIds.length = 0;

    const kmz1 = compileMissionToKmz(createCampusPresetMission('mappingPrism', 'm4e', 'r3_d1b_prism')).kmzBytes;
    const putStarted = createDeferred<void>();
    const releasePut = createDeferred<void>();
    onPutHook = (val, complete) => {
      if (val.type !== 'mappingPrism') return false;
      putStarted.resolve();
      void releasePut.promise.then(complete);
      return true;
    };

    const fileP = importKmzFile(makeMockBinaryFile('prism.kmz', kmz1));
    await putStarted.promise;

    const committedId = mission.value.id;
    expect(mission.value.type).toBe('mappingPrism');
    expect(scene.renderedMissions).toContain(committedId);
    expect(bridgeCompiledIds).toContain(committedId);

    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })) as typeof fetch;
    const selOk = await selectServerMission(createCampusPresetMission('mapping2d', 'm4e', 'r3_d1b_missing_404'));
    expect(selOk).toBe(false);

    releasePut.resolve();
    const fileOk = await fileP;

    expect(mission.value.id).toBe(committedId);
    expect(fileOk).toBe(true);
    expect(scene.renderedMissions).toContain(committedId);
    expect(bridgeCompiledIds).toContain(committedId);
  });

  it('Defect 2: pullMissionsFromLocalServer() 1-mission catalog skips auto-load if a newer mission switch or edit occurred during fetch', async () => {
    const staleSrvMission = createCampusPresetMission('facade', 'm4e', 'r3_d2_srv_stale_only');
    const fetchStarted = createDeferred<void>();
    const releaseFetch = createDeferred<void>();
    globalThis.fetch = (async () => {
      fetchStarted.resolve();
      await releaseFetch.promise;
      return new Response(JSON.stringify({ missions: [staleSrvMission] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const pullP = pullMissionsFromLocalServer();
    await fetchStarted.promise;

    const newerUserMission = createCampusPresetMission('mappingPrism', 'm4e', 'r3_d2_user_newer');
    loadMissionIntoEditor(newerUserMission, false, false);
    expect(mission.value.id).toBe(newerUserMission.id);

    releaseFetch.resolve();
    await pullP;

    // Must keep the newer user mission untouched while still populating serverMissions catalog
    expect(mission.value.id).toBe(newerUserMission.id);
    expect(mission.value.type).toBe('mappingPrism');
    expect(serverMissions.value.map((m) => m.id)).toEqual([staleSrvMission.id]);
    expect(toasts.value[toasts.value.length - 1]).toMatchObject({
      kind: 'info',
      text: `${messages.value.toast.serverCatalogFetched} (1)`,
    });

    // When no switch or edit occurs during fetch, 1-mission catalog still auto-loads normally
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ missions: [staleSrvMission] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    await pullMissionsFromLocalServer();
    expect(mission.value.id).toBe(staleSrvMission.id);
    expect(mission.value.type).toBe('facade');
  });

  it('Defect 3: sdkBridge importKmz rejects with IMPORT_SUPERSEDED when superseded by a newer loadMission and resolves ok:true otherwise', async () => {
    const listeners: Array<(ev: MessageEvent) => void> = [];
    const posted: Array<Record<string, unknown>> = [];
    const fakeParent = { postMessage: (msg: Record<string, unknown>) => { posted.push(msg); } };
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://localhost:4208', hostname: 'localhost', search: '?embed=1' },
      parent: fakeParent,
      innerWidth: 1440,
      addEventListener: (t: string, fn: (ev: MessageEvent) => void) => { if (t === 'message') listeners.push(fn); },
      removeEventListener: (t: string, fn: (ev: MessageEvent) => void) => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
    };

    const kmzSlow = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'r3_d3_slow_kmz')).kmzBytes;
    const kmzClean = compileMissionToKmz(createCampusPresetMission('mappingPrism', 'm4e', 'r3_d3_clean_kmz')).kmzBytes;
    const origParse = workerClient.parseKmz.bind(workerClient);
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    let holdOnce = true;
    (workerClient as unknown as { parseKmz: typeof workerClient.parseKmz }).parseKmz = (b, o) => {
      const p = origParse(b, o);
      if (!holdOnce) return p;
      holdOnce = false;
      started.resolve();
      return release.promise.then(() => p);
    };

    try {
      initSdkBridge();
      const send = (msg: unknown) => {
        for (const fn of [...listeners]) {
          fn({ origin: 'http://localhost:4208', source: fakeParent, data: msg } as unknown as MessageEvent);
        }
      };

      send(createRequestMessage('r_imp_superseded', 'importKmz', { kmzBytes: kmzSlow }));
      await started.promise;

      const newer = createCampusPresetMission('mapping2d', 'm4e', 'r3_d3_newer_load');
      send(createRequestMessage('r_load', 'loadMission', { mission: newer }));
      await new Promise((r) => setTimeout(r, 20));

      release.resolve();
      await new Promise((r) => setTimeout(r, 50));

      const impResp = posted.find((m) => m.kind === 'response' && m.id === 'r_imp_superseded') as {
        ok?: boolean; error?: { code?: string; message?: string }; result?: unknown;
      } | undefined;
      expect(impResp).toBeDefined();
      expect(impResp?.ok).toBe(false);
      expect(impResp?.error?.code).toBe('IMPORT_SUPERSEDED');
      expect(impResp?.result).toBeUndefined();
      expect(mission.value.id).toBe('r3_d3_newer_load');
      expect(mission.value.type).toBe('mapping2d');

      // Non-superseded importKmz via SDK bridge still resolves ok:true
      send(createRequestMessage('r_imp_ok', 'importKmz', { kmzBytes: kmzClean }));
      await new Promise((r) => setTimeout(r, 50));
      const okResp = posted.find((m) => m.kind === 'response' && m.id === 'r_imp_ok') as {
        ok?: boolean; result?: { mission?: Mission; warnings?: string[] };
      } | undefined;
      expect(okResp?.ok).toBe(true);
      expect(okResp?.result?.mission?.type).toBe('mappingPrism');
      expect(mission.value.type).toBe('mappingPrism');
    } finally {
      (workerClient as unknown as { parseKmz: typeof workerClient.parseKmz }).parseKmz = origParse;
      destroySdkBridge();
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('Defect 4A: clearInactiveSavedMissions() during slow initStudio() boot never resurrects pre-clear DB missions', async () => {
    const old1 = createCampusPresetMission('facade', 'm4e', 'r3_d4a_old_1');
    old1.updatedAt = '2026-12-20T10:00:00.000Z';
    const old2 = createCampusPresetMission('mapping2d', 'm4e', 'r3_d4a_old_2');
    old2.updatedAt = '2026-12-19T10:00:00.000Z';
    idbMissions.set(old1.id, old1);
    idbMissions.set(old2.id, old2);

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      const snap = Array.from(idbMissions.values());
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish(snap));
      return true;
    };

    const initP = initStudio();
    await getAllStarted.promise;

    createNewMission('waypoint');
    createNewMission('mappingPrism');
    const activeId = mission.value.id;
    expect(savedMissions.value.length).toBeGreaterThanOrEqual(2);
    await clearInactiveSavedMissions();
    expect(savedMissions.value.map((m) => m.id)).toEqual([activeId]);

    releaseGetAll.resolve();
    await initP;

    const finalIds = savedMissions.value.map((m) => m.id);
    const dbIds = (await loadAllMissionsFromDb()).map((m) => m.id);
    expect(finalIds).toEqual([activeId]);
    expect(finalIds).not.toContain(old1.id);
    expect(finalIds).not.toContain(old2.id);
    expect(dbIds).toEqual([activeId]);
  });

  it('Defect 4B: direct mission edit (addWaypointAt) during slow initStudio() boot is never overwritten when IDB resolves', async () => {
    const oldStored = createCampusPresetMission('mapping3d', 'm4e', 'r3_d4b_old_stored');
    oldStored.updatedAt = '2026-12-20T10:00:00.000Z';
    idbMissions.set(oldStored.id, oldStored);

    const initialWp = createCampusPresetMission('waypoint', 'm4e', 'r3_d4b_boot_default');
    loadMissionIntoEditor(initialWp, false, false);
    savedMissions.value = [];

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      const snap = Array.from(idbMissions.values());
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish(snap));
      return true;
    };

    const initP = initStudio();
    await getAllStarted.promise;

    addWaypointAt({ lng: 113.946, lat: 22.536, alt: 45 });
    expect(mission.value.waypoints.length).toBe(6);

    releaseGetAll.resolve();
    await initP;

    expect(mission.value.id).toBe(initialWp.id);
    expect(mission.value.type).toBe('waypoint');
    expect(mission.value.waypoints.length).toBe(6);
    expect(savedMissions.value.some((m) => m.id === oldStored.id)).toBe(true);

    // Control check: an unmodified boot still loads the newest stored mission from IDB
    onGetAllHook = null;
    loadMissionIntoEditor(createCampusPresetMission('waypoint', 'm4e', 'r3_d4b_unmodified_boot'), false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(oldStored.id, oldStored);
    savedMissions.value = [];
    await initStudio();
    expect(mission.value.id).toBe(oldStored.id);
    expect(mission.value.type).toBe('mapping3d');
  });
});

function createSdkEditorHarness(origin = 'http://localhost:4209') {
  const childListeners: Array<(ev: MessageEvent) => void> = [];
  const hostListeners: Array<(ev: MessageEvent) => void> = [];
  const fakeIframeWindow = {
    postMessage: (msg: unknown) => {
      queueMicrotask(() => {
        for (const fn of [...childListeners]) {
          fn({ origin, source: fakeHostWindow, data: msg } as unknown as MessageEvent);
        }
      });
    },
  };
  const fakeHostWindow = {
    location: { href: `${origin}/host`, origin, hostname: 'localhost', search: '' },
    document: { querySelector: () => fakeContainer, createElement: () => fakeIframeEl },
    postMessage: (msg: unknown) => {
      queueMicrotask(() => {
        for (const fn of [...hostListeners]) {
          fn({ origin, source: fakeIframeWindow, data: msg } as unknown as MessageEvent);
        }
      });
    },
    addEventListener: (t: string, fn: (ev: MessageEvent) => void) => { if (t === 'message') hostListeners.push(fn); },
    removeEventListener: (t: string, fn: (ev: MessageEvent) => void) => {
      const i = hostListeners.indexOf(fn);
      if (i >= 0) hostListeners.splice(i, 1);
    },
  };
  const fakeIframeEl = {
    src: '', title: '', style: {}, className: '',
    contentWindow: fakeIframeWindow,
    parentNode: { removeChild: () => {} },
    setAttribute: () => {}, addEventListener: () => {}, removeEventListener: () => {},
  };
  const fakeContainer = { appendChild: () => {} };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin, hostname: 'localhost', search: '?embed=1' },
    parent: fakeHostWindow,
    innerWidth: 1440,
    addEventListener: (t: string, fn: (ev: MessageEvent) => void) => { if (t === 'message') childListeners.push(fn); },
    removeEventListener: (t: string, fn: (ev: MessageEvent) => void) => {
      const i = childListeners.indexOf(fn);
      if (i >= 0) childListeners.splice(i, 1);
    },
  };
  const editor = new OpenWaylineEditor({
    editorUrl: `${origin}/`,
    targetOrigin: origin,
    hostWindow: fakeHostWindow as unknown as Window,
    requestTimeoutMs: 5000,
    readyTimeoutMs: 5000,
  });
  return {
    editor,
    fakeContainer,
    cleanup: () => {
      editor.destroy();
      destroySdkBridge();
      (globalThis as { window?: unknown }).window = prevWindow;
    },
  };
}

describe('studioStore Round-4 regression tests', () => {
  let prevFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    prevFetch = globalThis.fetch;
    useIdbBacking = true;
    onPutHook = null;
    onGetAllHook = null;
    idbMissions.clear();
    idbNfzs.clear();
    serverMissions.value = [];
    savedMissions.value = [];
    toasts.value = [];
    fpvActive.value = false;
    clearElevationGrid();
    setDjiStrictMode(false);
    setNoFlyZones([]);
    setTool('select');
    setBridgeObserver(null);
    registerSceneController(null);
    clearUndoHistory();
    await flushPendingAutoSave();
    toasts.value = [];
  });

  afterEach(async () => {
    onPutHook = null;
    onGetAllHook = null;
    fpvActive.value = false;
    clearElevationGrid();
    setDjiStrictMode(false);
    setNoFlyZones([]);
    await flushPendingAutoSave();
    setBridgeObserver(null);
    registerSceneController(null);
    destroySdkBridge();
    serverMissions.value = [];
    toasts.value = [];
    globalThis.fetch = prevFetch;
    useIdbBacking = false;
  });

  it('DEFECT-R4-1A: SDK setNoFlyZones during boot uses context recompile without clobbering saved preset_campus_waypoint or host NFZs', async () => {
    const presetId = getDeterministicPresetId('waypoint');
    const userSaved = createCampusPresetMission('waypoint', 'm4e', presetId);
    userSaved.name = 'USER SAVED CUSTOM PATROL';
    userSaved.waypoints.push({ ...userSaved.waypoints[0]!, id: 'wp_custom_6', index: 5, alt: 99 });
    userSaved.updatedAt = '2026-12-19T12:00:00.000Z';

    const factoryDefault = createCampusPresetMission('waypoint', 'm4e', presetId);
    loadMissionIntoEditor(factoryDefault, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(userSaved.id, userSaved);
    idbNfzs.set('stale_db_nfz', {
      id: 'stale_db_nfz', name: 'Old DB NFZ', minAltM: 0, maxAltM: 120, severity: 'prohibited', source: 'db',
      polygon: [{ lng: 113.9, lat: 22.5 }, { lng: 113.902, lat: 22.5 }, { lng: 113.902, lat: 22.502 }],
    });
    savedMissions.value = [];

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      const snap = Array.from(idbMissions.values());
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish(snap));
      return true;
    };

    const h = createSdkEditorHarness();
    try {
      h.editor.mount(h.fakeContainer as unknown as HTMLElement);
      initSdkBridge();
      const initP = initStudio();
      await h.editor.waitUntilReady();
      await getAllStarted.promise;

      await h.editor.setNoFlyZones([{
        id: 'host_nfz_1',
        name: 'Airport Buffer',
        polygon: [{ lng: 113.94, lat: 22.53 }, { lng: 113.942, lat: 22.53 }, { lng: 113.942, lat: 22.532 }],
      }]);

      releaseGetAll.resolve();
      await initP;
      await flushPendingAutoSave();

      const dbSaved = (await loadAllMissionsFromDb()).find((m) => m.id === presetId);
      expect(mission.value.name).toBe('USER SAVED CUSTOM PATROL');
      expect(mission.value.waypoints.length).toBe(6);
      expect(dbSaved?.name).toBe('USER SAVED CUSTOM PATROL');
      expect(dbSaved?.waypoints.length).toBe(6);
      expect(nfzs.value.map((z) => z.id)).toEqual(['host_nfz_1']);
    } finally {
      h.cleanup();
    }
  });

  it('DEFECT-R4-1B: context-only DEM and strict-mode updates during boot do not block restoring saved mapping3d mission or mutate updatedAt', async () => {
    const savedMapping = createCampusPresetMission('mapping3d', 'm4e', 'r4_d1b_saved_mapping3d');
    savedMapping.name = 'USER SAVED MAPPING 3D';
    savedMapping.updatedAt = '2026-12-19T10:00:00.000Z';

    const factoryDefault = createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint'));
    loadMissionIntoEditor(factoryDefault, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(savedMapping.id, savedMapping);
    savedMissions.value = [];

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      const snap = Array.from(idbMissions.values());
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish(snap));
      return true;
    };

    const initP = initStudio();
    await getAllStarted.promise;
    loadSampleCampusDem();
    setDjiStrictMode(true);
    releaseGetAll.resolve();
    await initP;

    expect(mission.value.id).toBe(savedMapping.id);
    expect(mission.value.type).toBe('mapping3d');
    expect(mission.value.updatedAt).toBe('2026-12-19T10:00:00.000Z');
    expect(elevationGrid.value).not.toBeNull();
    expect(djiStrictMode.value).toBe(true);

    // Clearing DEM after boot is also context-only (must not mutate updatedAt)
    clearElevationGrid();
    expect(elevationGrid.value).toBeNull();
    expect(mission.value.updatedAt).toBe('2026-12-19T10:00:00.000Z');
  });

  it('DEFECT-R4-2: initStudio() clears cached KMZ artifacts before replacing mission.value with stored mission', async () => {
    const savedFacade = createCampusPresetMission('facade', 'm4e', 'r4_d2_saved_facade');
    savedFacade.name = 'Saved Facade Mission';
    const expectedFacadeWpCount = planMission(savedFacade).waypoints.length;
    expect(expectedFacadeWpCount).toBeGreaterThan(10);

    const bootWp = createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint'));
    bootWp.name = 'Default Campus Tour';
    loadMissionIntoEditor(bootWp, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(savedFacade.id, savedFacade);
    savedMissions.value = [];

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      const snap = Array.from(idbMissions.values());
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish(snap));
      return true;
    };

    const origPlan = workerClient.plan.bind(workerClient);
    const planStarted = createDeferred<void>();
    const releasePlan = createDeferred<void>();
    (workerClient as unknown as { plan: typeof workerClient.plan }).plan = (m, opts, callOpts) => {
      const p = origPlan(m, opts, callOpts);
      if (m.id === savedFacade.id) {
        planStarted.resolve();
        return releasePlan.promise.then(() => p);
      }
      return p;
    };

    try {
      const initP = initStudio();
      await getAllStarted.promise;
      await new Promise((r) => setTimeout(r, 80));

      releaseGetAll.resolve();
      await planStarted.promise;

      expect(mission.value.id).toBe(savedFacade.id);
      const snap = await compileKmzSnapshot();
      const reparsed = parseKmzToMission(snap.kmzBytes);

      releasePlan.resolve();
      await initP;
      expect(compiled.value?.waypoints.length).toBe(expectedFacadeWpCount);
      expect(snap.fileName).toBe('Saved_Facade_Mission.kmz');
      expect(reparsed.compiled.waypoints.length).toBe(expectedFacadeWpCount);
      expect(reparsed.mission.type).toBe('facade');
    } finally {
      (workerClient as unknown as { plan: typeof workerClient.plan }).plan = origPlan;
    }
  });

  it('DEFECT-R4-3: re-entrant onMissionCompiled switching mission or entering FPV suppresses stale flyToMission / toast in runImportKmzBytes()', async () => {
    const scene = makeFakeSceneCtrl();
    registerSceneController(scene.ctrl);
    const kmzImported = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'r4_d3_imported')).kmzBytes;
    const overrideMission = createCampusPresetMission('mapping2d', 'm4e', 'r4_d3_override');
    let switchedOnce = false;

    setBridgeObserver({
      onMissionCompiled: (m) => {
        if (m.type === 'facade' && !switchedOnce) {
          switchedOnce = true;
          loadMissionIntoEditor(overrideMission, false, false);
        }
      },
    });

    const flyBefore = scene.getFlyToCalls();
    toasts.value = [];
    await importKmzBytes(kmzImported);

    expect(mission.value.id).toBe(overrideMission.id);
    expect(scene.getFlyToCalls()).toBe(flyBefore);
    expect(toasts.value.filter((t) => t.kind === 'success')).toHaveLength(0);

    // Subcase: onMissionCompiled enters FPV without switching mission -> skips flyToMission, keeps success toast
    let enteredFpvOnce = false;
    setBridgeObserver({
      onMissionCompiled: (m) => {
        if (m.type === 'facade' && !enteredFpvOnce) {
          enteredFpvOnce = true;
          toggleFpv();
        }
      },
    });
    const flyBeforeFpv = scene.getFlyToCalls();
    toasts.value = [];
    await importKmzBytes(kmzImported);
    expect(mission.value.type).toBe('facade');
    expect(fpvActive.value).toBe(true);
    expect(scene.getFlyToCalls()).toBe(flyBeforeFpv);
    expect(toasts.value.filter((t) => t.kind === 'success')).toHaveLength(1);
  });

  it('DEFECT-R4-4: concurrent/overlapping initStudio() calls preserve boot edit baselines regardless of completion order, while sequential boots still restore DB', async () => {
    const oldStored = createCampusPresetMission('facade', 'm4e', 'r4_d4_old_stored');
    const bootWp = createCampusPresetMission('waypoint', 'm4e', 'r4_d4_boot_wp');
    loadMissionIntoEditor(bootWp, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(oldStored.id, oldStored);
    savedMissions.value = [];

    const getAllCalls: Array<{ finish: (items: unknown[]) => void; snap: Mission[] }> = [];
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      getAllCalls.push({ finish, snap: Array.from(idbMissions.values()) });
      return true;
    };

    // Order A: init1 resolves before init2
    const init1 = initStudio();
    await new Promise((r) => setTimeout(r, 10));
    addWaypointAt({ lng: 113.946, lat: 22.536, alt: 55 });
    expect(mission.value.waypoints.length).toBe(6);

    const init2 = initStudio();
    await new Promise((r) => setTimeout(r, 10));
    expect(getAllCalls.length).toBe(2);

    getAllCalls[0]!.finish(getAllCalls[0]!.snap);
    getAllCalls[1]!.finish(getAllCalls[1]!.snap);
    await Promise.all([init1, init2]);

    expect(mission.value.id).toBe(bootWp.id);
    expect(mission.value.waypoints.length).toBe(6);

    // Order B: init2 resolves BEFORE init1
    getAllCalls.length = 0;
    const bootWp2 = createCampusPresetMission('waypoint', 'm4e', 'r4_d4_boot_wp_rev');
    loadMissionIntoEditor(bootWp2, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(oldStored.id, oldStored);
    savedMissions.value = [];

    const initA = initStudio();
    await new Promise((r) => setTimeout(r, 10));
    addWaypointAt({ lng: 113.947, lat: 22.537, alt: 60 });
    const initB = initStudio();
    await new Promise((r) => setTimeout(r, 10));
    expect(getAllCalls.length).toBe(2);

    getAllCalls[1]!.finish(getAllCalls[1]!.snap);
    getAllCalls[0]!.finish(getAllCalls[0]!.snap);
    await Promise.all([initA, initB]);

    expect(mission.value.id).toBe(bootWp2.id);
    expect(mission.value.waypoints.length).toBe(6);

    // Sequential control: after activeBootCount returns to 0, a fresh unmodified initStudio() restores oldStored
    onGetAllHook = null;
    loadMissionIntoEditor(createCampusPresetMission('waypoint', 'm4e', 'r4_d4_fresh_boot'), false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbMissions.set(oldStored.id, oldStored);
    savedMissions.value = [];
    await initStudio();
    expect(mission.value.id).toBe(oldStored.id);
    expect(mission.value.type).toBe('facade');
  });
});

function makeCampusBlockingNfz(id = 'nfz_campus_block'): NoFlyZone {
  const c = DEMO_CAMPUS_CENTER;
  return {
    id,
    name: 'Campus Full Block NFZ',
    minAltM: 0,
    maxAltM: 500,
    severity: 'prohibited',
    source: 'test-block',
    polygon: [
      { lng: c.lng - 0.01, lat: c.lat - 0.01 },
      { lng: c.lng + 0.01, lat: c.lat - 0.01 },
      { lng: c.lng + 0.01, lat: c.lat + 0.01 },
      { lng: c.lng - 0.01, lat: c.lat + 0.01 },
    ],
  };
}

describe('studioStore Round-5 regression tests', () => {
  let prevFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    prevFetch = globalThis.fetch;
    useIdbBacking = true;
    onPutHook = null;
    onGetAllHook = null;
    idbMissions.clear();
    idbNfzs.clear();
    serverMissions.value = [];
    savedMissions.value = [];
    toasts.value = [];
    fpvActive.value = false;
    kmzModalOpen.value = false;
    clearElevationGrid();
    setDjiStrictMode(false);
    setNoFlyZones([]);
    setTool('select');
    setBridgeObserver(null);
    registerSceneController(null);
    clearUndoHistory();
    await flushPendingAutoSave();
    await compileCurrentMission();
    toasts.value = [];
  });

  afterEach(async () => {
    onPutHook = null;
    onGetAllHook = null;
    fpvActive.value = false;
    kmzModalOpen.value = false;
    clearElevationGrid();
    setDjiStrictMode(false);
    setNoFlyZones([]);
    await flushPendingAutoSave();
    setBridgeObserver(null);
    registerSceneController(null);
    destroySdkBridge();
    serverMissions.value = [];
    toasts.value = [];
    globalThis.fetch = prevFetch;
    useIdbBacking = false;
  });

  it('DEFECT-R5-1A: concurrent SDK setNoFlyZones() while importKmz() is replanning triggers recompile so NFZ_CONFLICT=error is never bypassed', async () => {
    setNoFlyZones([{
      id: 'nfz_far_away',
      name: 'Far Away NFZ',
      minAltM: 0,
      maxAltM: 200,
      severity: 'prohibited',
      source: 'test',
      polygon: [{ lng: 114.5, lat: 23.0 }, { lng: 114.51, lat: 23.0 }, { lng: 114.51, lat: 23.01 }],
    }]);
    await compileCurrentMission();

    const importedKmz = compileMissionToKmz(createCampusPresetMission('facade', 'm4e', 'r5_reg_1a_facade')).kmzBytes;
    const origPlan = workerClient.plan.bind(workerClient);
    const planStarted = createDeferred<void>();
    const releasePlan = createDeferred<void>();
    let heldOnce = false;
    (workerClient as unknown as { plan: typeof workerClient.plan }).plan = (m, opts, callOpts) => {
      const p = origPlan(m, opts, callOpts);
      if (callOpts?.channel === null && !heldOnce) {
        heldOnce = true;
        planStarted.resolve();
        return releasePlan.promise.then(() => p);
      }
      return p;
    };

    const h = createSdkEditorHarness('http://localhost:4211');
    try {
      h.editor.mount(h.fakeContainer as unknown as HTMLElement);
      initSdkBridge();
      await h.editor.waitUntilReady();

      const impP = h.editor.importKmz(importedKmz);
      await planStarted.promise;

      await h.editor.setNoFlyZones([makeCampusBlockingNfz('nfz_r5_1a_block')]);
      releasePlan.resolve();
      await impP;
      await new Promise((r) => setTimeout(r, 80));

      expect(nfzs.value.map((z) => z.id)).toEqual(['nfz_r5_1a_block']);
      expect(isCompiling.value).toBe(false);
      expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('error');
    } finally {
      (workerClient as unknown as { plan: typeof workerClient.plan }).plan = origPlan;
      h.cleanup();
    }
  });

  it('DEFECT-R5-1B: NFZ, DEM, and djiStrictMode updates during importKmzBytes() flushPendingAutoSave() recompile cleanly', async () => {
    const prior = createCampusPresetMission('waypoint', 'm4e', 'r5_reg_1b_prior');
    loadMissionIntoEditor(prior, false, false);
    addWaypointAt({ lng: 113.946, lat: 22.536, alt: 55 });

    const imported = createCampusPresetMission('waypoint', 'm4e', 'r5_reg_1b_imported');
    imported.config.heightMode = 'aboveGroundLevel';
    const importedKmz = compileMissionToKmz(imported, { djiStrictMode: false }).kmzBytes;

    const putStarted = createDeferred<void>();
    const releasePut = createDeferred<void>();
    onPutHook = (val, complete) => {
      if (val.id !== prior.id) return false;
      putStarted.resolve();
      void releasePut.promise.then(complete);
      return true;
    };

    const importP = importKmzBytes(importedKmz);
    await putStarted.promise;

    setNoFlyZones([makeCampusBlockingNfz('nfz_r5_1b_block')]);
    loadSampleCampusDem();
    setDjiStrictMode(true);

    releasePut.resolve();
    await importP;
    await new Promise((r) => setTimeout(r, 80));

    expect(isCompiling.value).toBe(false);
    expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('error');
    expect(compiled.value?.waypoints.some((w) => typeof w.groundAlt === 'number' && w.groundAlt > 0)).toBe(true);
    expect(djiCompliance.value?.strictTemplate).toBe(true);
  });

  it('DEFECT-R5-1C: setDjiStrictMode(true) during validateDjiCompliance() invalidates KMZ cache and recompiles strict compliance', async () => {
    const importedKmz = compileMissionToKmz(createCampusPresetMission('waypoint', 'm4e', 'r5_reg_1c_wp'), { djiStrictMode: false }).kmzBytes;
    const origValidate = workerClient.validateDjiCompliance.bind(workerClient);
    const valStarted = createDeferred<void>();
    const releaseVal = createDeferred<void>();
    let heldOnce = false;
    (workerClient as unknown as { validateDjiCompliance: typeof workerClient.validateDjiCompliance }).validateDjiCompliance = (b, o, co) => {
      const p = origValidate(b, o, co);
      if (!heldOnce) {
        heldOnce = true;
        valStarted.resolve();
        return releaseVal.promise.then(() => p);
      }
      return p;
    };

    try {
      const importP = importKmzBytes(importedKmz);
      await valStarted.promise;
      setDjiStrictMode(true);

      releaseVal.resolve();
      await importP;
      await new Promise((r) => setTimeout(r, 60));

      expect(djiStrictMode.value).toBe(true);
      expect(isCompiling.value).toBe(false);
      const snap = await compileKmzSnapshot();
      expect(djiCompliance.value?.strictTemplate).toBe(true);
      expect(snap.djiCompliance.strictTemplate).toBe(true);
    } finally {
      (workerClient as unknown as { validateDjiCompliance: typeof workerClient.validateDjiCompliance }).validateDjiCompliance = origValidate;
    }
  });

  it('DEFECT-R5-2: initStudio() with 0 saved missions completes mid-boot DEM & chained context recompiles before resolving', async () => {
    const bootWp = createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint'));
    bootWp.config.heightMode = 'aboveGroundLevel';
    loadMissionIntoEditor(bootWp, false, false);
    await flushPendingAutoSave();
    idbMissions.clear();
    idbNfzs.clear();
    savedMissions.value = [];
    compiled.value = null;

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish([]));
      return true;
    };

    const origCompileKmz = workerClient.compileKmz.bind(workerClient);
    const compile2Started = createDeferred<void>();
    const releaseCompile2 = createDeferred<void>();
    let compileCallNum = 0;
    (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = (m, opts, callOpts) => {
      compileCallNum += 1;
      const p = origCompileKmz(m, opts, callOpts);
      if (compileCallNum === 2) {
        compile2Started.resolve();
        return releaseCompile2.promise.then(() => p);
      }
      return p;
    };

    try {
      const initP = initStudio();
      await getAllStarted.promise;

      loadSampleCampusDem();
      await compile2Started.promise;

      releaseGetAll.resolve();
      await initP;

      const afterInit = compiled.value as CompiledWayline | null;
      expect(isCompiling.value).toBe(false);
      expect(afterInit).not.toBeNull();
      expect(afterInit?.waypoints.some((w) => typeof w.groundAlt === 'number' && w.groundAlt > 0)).toBe(true);

      releaseCompile2.resolve();
      await new Promise((r) => setTimeout(r, 40));
      const afterRelease = compiled.value as CompiledWayline | null;
      expect(isCompiling.value).toBe(false);
      expect(afterRelease?.waypoints.some((w) => typeof w.groundAlt === 'number' && w.groundAlt > 0)).toBe(true);
    } finally {
      (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = origCompileKmz;
    }
  });

  it('DEFECT-R5-3: initStudio() transitioning nfzs non-empty -> [] always recompiles and clears stale NFZ_CONFLICT error', async () => {
    const bootWp = createCampusPresetMission('waypoint', 'm4e', getDeterministicPresetId('waypoint'));
    loadMissionIntoEditor(bootWp, false, false);
    await flushPendingAutoSave();
    setNoFlyZones([makeCampusBlockingNfz('nfz_r5_3_pre_boot')]);
    await compileCurrentMission();
    expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('error');

    // Case A: 0 saved missions, unmodified boot
    idbMissions.clear();
    idbNfzs.clear();
    savedMissions.value = [];
    await initStudio();
    expect(nfzs.value).toHaveLength(0);
    expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('pass');

    // Case B: mission modified mid-boot while DB NFZs transition non-empty -> []
    setNoFlyZones([makeCampusBlockingNfz('nfz_r5_3_pre_boot_b')]);
    await compileCurrentMission();
    expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('error');
    idbMissions.clear();
    idbNfzs.clear();

    const getAllStarted = createDeferred<void>();
    const releaseGetAll = createDeferred<void>();
    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'no_fly_zones') return false;
      getAllStarted.resolve();
      void releaseGetAll.promise.then(() => finish([]));
      return true;
    };
    const initP = initStudio();
    await getAllStarted.promise;
    addWaypointAt({ lng: 113.946, lat: 22.536, alt: 55 });
    releaseGetAll.resolve();
    await initP;
    expect(nfzs.value).toHaveLength(0);
    expect(compiled.value?.safety.domainStatus.NFZ_CONFLICT).toBe('pass');
  });

  it('DEFECT-R5-4: stale async loadGeoTiffFile() cannot resurrect cleared/replaced DEM or emit stale error toast', async () => {
    const staleDem: ElevationGrid = createSyntheticDemGrid(DEMO_CAMPUS_CENTER, {
      spanDeg: 0.008, resolution: 16, baseElevationM: 99, hillHeightM: 5, sourceName: 'stale.tif',
    });
    const freshDem: ElevationGrid = createSyntheticDemGrid(DEMO_CAMPUS_CENTER, {
      spanDeg: 0.008, resolution: 16, baseElevationM: 42, hillHeightM: 5, sourceName: 'fresh.tif',
    });

    const origParseGeoTiff = workerClient.parseGeoTiff.bind(workerClient);
    try {
      // 4a: superseded during parseGeoTiff by clearElevationGrid()
      const parseStarted = createDeferred<void>();
      const releaseParse = createDeferred<void>();
      (workerClient as unknown as { parseGeoTiff: typeof workerClient.parseGeoTiff }).parseGeoTiff = () => {
        parseStarted.resolve();
        return releaseParse.promise.then(() => staleDem);
      };
      const loadClearP = loadGeoTiffFile({ name: 'stale.tif', arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File);
      await parseStarted.promise;
      clearElevationGrid();
      releaseParse.resolve();
      expect(await loadClearP).toBe(false);
      expect(elevationGrid.value).toBeNull();

      // 4b: superseded during arrayBuffer() by loadSampleCampusDem() -> never calls parseGeoTiff or overwrites sample DEM
      let parseCalled = false;
      (workerClient as unknown as { parseGeoTiff: typeof workerClient.parseGeoTiff }).parseGeoTiff = async () => {
        parseCalled = true;
        return staleDem;
      };
      const releaseBuf = createDeferred<ArrayBuffer>();
      const loadBufP = loadGeoTiffFile({ name: 'slow-buf.tif', arrayBuffer: () => releaseBuf.promise } as unknown as File);
      loadSampleCampusDem();
      const sampleSource = elevationGrid.value?.sourceName;
      releaseBuf.resolve(new ArrayBuffer(8));
      expect(await loadBufP).toBe(false);
      expect(parseCalled).toBe(false);
      expect(elevationGrid.value?.sourceName).toBe(sampleSource);

      // 4c: superseded error rejects silently without emitting stale error toast
      const errStarted = createDeferred<void>();
      const releaseErr = createDeferred<void>();
      (workerClient as unknown as { parseGeoTiff: typeof workerClient.parseGeoTiff }).parseGeoTiff = () => {
        errStarted.resolve();
        return releaseErr.promise.then(() => { throw new Error('corrupt stale geotiff'); });
      };
      const loadErrP = loadGeoTiffFile({ name: 'corrupt.tif', arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File);
      await errStarted.promise;
      toasts.value = [];
      clearElevationGrid();
      releaseErr.resolve();
      expect(await loadErrP).toBe(false);
      expect(toasts.value.filter((t) => t.kind === 'error')).toHaveLength(0);

      // 4d: newer loadGeoTiffFile() wins cleanly over older pending load
      const slowStarted = createDeferred<void>();
      const releaseSlow = createDeferred<void>();
      (workerClient as unknown as { parseGeoTiff: typeof workerClient.parseGeoTiff }).parseGeoTiff = (_buf, name) => {
        if (name === 'old.tif') {
          slowStarted.resolve();
          return releaseSlow.promise.then(() => staleDem);
        }
        return Promise.resolve(freshDem);
      };
      const oldP = loadGeoTiffFile({ name: 'old.tif', arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File);
      await slowStarted.promise;
      expect(await loadGeoTiffFile({ name: 'fresh.tif', arrayBuffer: async () => new ArrayBuffer(8) } as unknown as File)).toBe(true);
      expect(elevationGrid.value?.sourceName).toBe('fresh.tif');
      releaseSlow.resolve();
      expect(await oldP).toBe(false);
      expect(elevationGrid.value?.sourceName).toBe('fresh.tif');
    } finally {
      (workerClient as unknown as { parseGeoTiff: typeof workerClient.parseGeoTiff }).parseGeoTiff = origParseGeoTiff;
    }
  });

  it('R6-1 & R6-2: marks DEM-replanned KMZ imports dirty for fresh WGS84 export and drains latestCompilePromise across all initStudio exit paths', async () => {
    const flushTicks = async (n = 8) => {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    };
    // R6-1: importing a flat AGL KMZ while DEM is active replans to terrain-following waypoints and MUST NOT serve stale pre-DEM rawBytes from cache
    const aglMission = createCampusPresetMission('waypoint', 'm30', 'r6_agl_import');
    aglMission.config.heightMode = 'aboveGroundLevel';
    const flatKmz = compileMissionToKmz(aglMission, { djiStrictMode: false }).kmzBytes;
    const flatCount = parseKmzToMission(flatKmz).compiled.waypoints.length;

    loadSampleCampusDem();
    await flushTicks();
    await importKmzBytes(flatKmz);
    const replannedCount = compiled.value?.waypoints.length ?? 0;
    expect(replannedCount).toBeGreaterThan(flatCount);

    const snap = await compileKmzSnapshot();
    expect(snap.waypointCount).toBe(replannedCount);
    expect((snap.waylinesWpml.match(/<Placemark>/g) ?? []).length).toBe(replannedCount);
    expect(snap.waylinesWpml).toContain('<wpml:executeHeightMode>WGS84</wpml:executeHeightMode>');
    const strictSnap = await compileKmzSnapshot({ djiStrictMode: true });
    expect(parseKmzToMission(strictSnap.kmzBytes).compiled.waypoints.length).toBe(replannedCount);
    expect(strictSnap.waylinesWpml).toContain('<wpml:executeHeightMode>WGS84</wpml:executeHeightMode>');

    // R7-1: dropping a flat AGL KMZ into an ALREADY-OPEN KmzInspectorModal while DEM is active immediately refreshes live modal XML & kmzBytes
    kmzModalOpen.value = true;
    await flushTicks();
    await importKmzBytes(flatKmz);
    for (let i = 0; i < 40 && isCompiling.value; i += 1) await new Promise((r) => setTimeout(r, 10));
    await flushTicks();
    expect((waylinesWpml.value.match(/<Placemark>/g) ?? []).length).toBe(replannedCount);
    expect(waylinesWpml.value).toContain('<wpml:executeHeightMode>WGS84</wpml:executeHeightMode>');
    kmzModalOpen.value = false;
    clearElevationGrid();
    await flushTicks();

    // R6-2: initStudio() with mid-boot loadMissionIntoEditor() (missionModified && !nfzsChanged) drains latestCompilePromise before resolving
    const stored = createCampusPresetMission('waypoint', 'm4e', 'r6_stored_m');
    stored.name = 'Stored R6';
    const midboot = createCampusPresetMission('waypoint', 'm4e', 'r6_midboot_load');
    midboot.name = 'Midboot Load';
    useIdbBacking = true;
    idbMissions.clear();
    idbMissions.set(stored.id, stored);
    const origPlan = workerClient.plan.bind(workerClient);
    const origCompileKmz = workerClient.compileKmz.bind(workerClient);
    const pendingGetAllReleases: Array<() => void> = [];
    const compile2Started = createDeferred<void>();
    const releaseCompile2 = createDeferred<void>();
    let compileSeq = 0;

    onGetAllHook = (storeName, finish) => {
      if (storeName !== 'missions') return false;
      pendingGetAllReleases.push(() => finish([stored]));
      return true;
    };
    (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = async (...args) => {
      compileSeq += 1;
      if (compileSeq === 2) {
        compile2Started.resolve();
        await releaseCompile2.promise;
      }
      return origCompileKmz(...args);
    };
    (workerClient as unknown as { plan: typeof workerClient.plan }).plan = async (...args) => {
      compileSeq += 1;
      if (compileSeq === 2) {
        compile2Started.resolve();
        await releaseCompile2.promise;
      }
      return origPlan(...args);
    };

    try {
      compiled.value = null;
      const initP = initStudio();
      let initSettled = false;
      void initP.then(() => { initSettled = true; });
      loadMissionIntoEditor(midboot, false, false, false);
      await compile2Started.promise;
      for (const fn of pendingGetAllReleases.splice(0)) fn();
      await flushTicks(20);
      expect(initSettled).toBe(false);
      releaseCompile2.resolve();
      await initP;
      expect(initSettled).toBe(true);
      expect(isCompiling.value).toBe(false);
      expect(compiled.value).not.toBeNull();
    } finally {
      onGetAllHook = null;
      useIdbBacking = false;
      (workerClient as unknown as { plan: typeof workerClient.plan }).plan = origPlan;
      (workerClient as unknown as { compileKmz: typeof workerClient.compileKmz }).compileKmz = origCompileKmz;
    }
  });
});
