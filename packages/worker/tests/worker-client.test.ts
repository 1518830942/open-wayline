import {
  createDefaultMission, createSyntheticDemGrid, encodeRawGeoTiffDem,
  getDroneProfile, planMission, type MissionType, type WaypointActionType,
} from '@open-wayline/core';
import { describe, expect, it } from 'vitest';
import {
  PACKED_ELEVATION_PROFILE_SYMBOL, WaylineWorkerClient, WorkerCancelledError,
  executeWorkerTask, isWorkerCancelledError, packCompileKmzResultToSoA,
  packCompiledWaylineToSoA, unpackCompiledWaylineFromSoA, type WorkerRequest,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };
const ALL_MODES: MissionType[] = [
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
];
const ALL_ACTIONS: WaypointActionType[] = [
  'takePhoto', 'startRecord', 'stopRecord', 'focus', 'zoom', 'customDirName',
  'gimbalRotate', 'gimbalEvenlyRotate', 'rotateYaw', 'hover',
  'accurateShoot', 'orientedShoot', 'panoShot', 'recordPointCloud',
];
const mkMission = (type: MissionType, id?: string) => {
  const m = createDefaultMission(type, CENTER);
  if (id) m.id = id;
  return m;
};
const mkBoxNfz = (id: string, name: string, maxAltM = 300) => ({
  id, name, minAltM: 0, maxAltM, severity: 'prohibited' as const,
  polygon: [
    { lng: CENTER.lng - 0.005, lat: CENTER.lat - 0.005 }, { lng: CENTER.lng + 0.005, lat: CENTER.lat - 0.005 },
    { lng: CENTER.lng + 0.005, lat: CENTER.lat + 0.005 }, { lng: CENTER.lng - 0.005, lat: CENTER.lat + 0.005 },
  ],
});

interface MockWorkerLike {
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  terminated: boolean;
  throwOnTerminate: boolean;
  postMessage(data: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}
interface MockWorkerOpts {
  delayMs?: number | ((req: WorkerRequest) => number);
  onPost?: (req: WorkerRequest, transfer: Transferable[], w: MockWorkerLike) => boolean | void;
  soaWire?: boolean;
}

async function withMockWorker<T>(opts: MockWorkerOpts, fn: (client: WaylineWorkerClient, getWorker: () => MockWorkerLike) => Promise<T>): Promise<T> {
  let latest!: MockWorkerLike;
  class FakeWorker implements MockWorkerLike {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    terminated = false;
    throwOnTerminate = false;
    constructor() { latest = this; }
    postMessage(data: WorkerRequest, transfer?: Transferable[]) {
      if (opts.onPost?.(data, transfer ?? [], this) === false) return;
      const req = opts.soaWire ? structuredClone(data, { transfer: transfer ?? [] }) : data;
      const delay = typeof opts.delayMs === 'function' ? opts.delayMs(req) : (opts.delayMs ?? 5);
      setTimeout(async () => {
        if (this.terminated) return;
        const { result, transferables } = await executeWorkerTask(req.method, req.payload);
        if (!opts.soaWire) {
          this.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
          return;
        }
        let payloadResult: unknown = result, xfer: Transferable[] = transferables;
        if (req.method === 'plan') {
          const p = packCompiledWaylineToSoA(result as Awaited<ReturnType<typeof executeWorkerTask<'plan'>>>['result']);
          payloadResult = p.envelope; xfer = [p.slabBuffer];
        } else if (req.method === 'compileKmz') {
          const pk = packCompileKmzResultToSoA(result as Awaited<ReturnType<typeof executeWorkerTask<'compileKmz'>>>['result']);
          payloadResult = pk.envelope; xfer = pk.transferables;
        }
        this.onmessage?.({ data: structuredClone({ id: req.id, ok: true, result: payloadResult }, { transfer: xfer }) } as MessageEvent);
      }, delay);
    }
    terminate() { this.terminated = true; if (this.throwOnTerminate) throw new Error('terminate boom'); }
  }
  const orig = globalThis.Worker;
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
  const client = new WaylineWorkerClient({ workerFactory: () => new FakeWorker() as unknown as Worker });
  try { return await fn(client, () => latest); } finally {
    try { client.dispose(); } catch { /* already disposed */ }
    (globalThis as unknown as { Worker: unknown }).Worker = orig;
  }
}

describe('WaylineWorkerClient (Fallback & Latest-Wins Cancellation)', () => {
  it('plans, compiles KMZ, parses KMZ, validates, computes frustum, and parses GeoTIFF', async () => {
    const client = new WaylineWorkerClient({ useFallback: true });
    expect(client.isUsingWebWorker).toBe(false);
    const mission = mkMission('mapping2d');
    const compiled = await client.plan(mission);
    expect(compiled.waypoints.length).toBeGreaterThan(2);
    const kmzRes = await client.compileKmz(mission);
    expect(kmzRes.kmzBytes.byteLength).toBeGreaterThan(200);
    const parsed = await client.parseKmz(kmzRes.kmzBytes);
    expect([parsed.mission.type, parsed.compiled.waypoints.length]).toEqual(['mapping2d', compiled.waypoints.length]);
    expect((await client.validate(mission)).passed).toBe(true);
    expect(await client.validateDjiCompliance(kmzRes.kmzBytes, { strictTemplate: false })).toMatchObject({ compliant: true, score: 100 });

    const strictKmz = await client.compileKmz(mission, { djiStrictMode: true });
    expect(await client.validateDjiCompliance(strictKmz.kmzBytes, { strictTemplate: true })).toMatchObject({ compliant: true, checkedRules: 19, passedRules: 19 });
    expect((await client.computeFrustum({ ...CENTER, alt: 80 }, 0, -90, getDroneProfile('m3e').camera)).groundFootprint).toHaveLength(4);
    const grid = await client.parseGeoTiff(encodeRawGeoTiffDem(createSyntheticDemGrid(CENTER, { resolution: 8 })), 'worker-dem.tif');
    expect([grid.width, grid.height]).toEqual([8, 8]);
    client.dispose();
  });

  it('enforces Latest-Wins cancellation on rapid bursts sharing the same channel', async () => {
    const client = new WaylineWorkerClient({ useFallback: true });
    const results = await Promise.allSettled(['m1', 'm2', 'm3'].map((id) => client.plan(mkMission('mapping2d', id))));
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
    if (results[0].status === 'rejected') {
      expect(results[0].reason).toBeInstanceOf(WorkerCancelledError);
      expect(isWorkerCancelledError(results[0].reason)).toBe(true);
    }
    if (results[2].status === 'fulfilled') expect(results[2].value.missionId).toBe('m3');
    client.dispose();
  });

  it('allows concurrent calls when channel is null and transfers ArrayBuffers with a mock Worker', async () => {
    const transferredLog: Transferable[][] = [];
    await withMockWorker({ onPost: (_req, xfer) => { transferredLog.push(xfer); } }, async (client) => {
      expect(client.isUsingWebWorker).toBe(true);
      const m1 = mkMission('waypoint', 'concurrent_1'), m2 = mkMission('facade', 'concurrent_2');
      const [r1, r2] = await Promise.all([client.plan(m1, undefined, { channel: null }), client.plan(m2, undefined, { channel: null })]);
      expect([r1.missionId, r2.missionId]).toEqual(['concurrent_1', 'concurrent_2']);
      const kmz = await client.compileKmz(m1);
      expect((await client.parseKmz(kmz.kmzBytes)).mission.id).toBe('concurrent_1');
      expect(transferredLog.some((t) => t.length === 1 && t[0] instanceof ArrayBuffer)).toBe(true);
      client.dispose();
      await expect(client.plan(m1)).rejects.toThrow(/disposed/);
    });
  });

  it('C-09 & C-14: recovers in-flight promises on worker.onerror, survives malformed messages & throwing terminate, and microtask-coalesces 50-call bursts', async () => {
    let postCount = 0;
    await withMockWorker({ onPost: () => { postCount++; } }, async (burstClient, getWorker) => {
      const settled = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => burstClient.plan(mkMission('waypoint', `burst_${i}`))));
      expect(postCount).toBe(1);
      expect(settled.slice(0, 49).every((r) => r.status === 'rejected')).toBe(true);
      expect(settled[49].status).toBe('fulfilled');
      if (settled[49].status === 'fulfilled') expect(settled[49].value.missionId).toBe('burst_49');
      expect(() => getWorker().onmessage?.({ data: null } as MessageEvent)).not.toThrow();
      expect(() => getWorker().onmessage?.({ data: {} } as MessageEvent)).not.toThrow();
      getWorker().throwOnTerminate = true;
      expect(() => burstClient.dispose()).not.toThrow();
      expect(burstClient.isUsingWebWorker).toBe(false);
    });
    await withMockWorker({ onPost: (_r, _t, w) => { setTimeout(() => w.onerror?.(new Event('error')), 2); return false; } }, async (crashClient) => {
      expect((await crashClient.plan(mkMission('waypoint', 'recovered_after_crash'))).missionId).toBe('recovered_after_crash');
      expect(crashClient.isUsingWebWorker).toBe(false);
    });
  });

  it('gates Worker queue to single-in-flight per channel across staggered slider scrubs and reuses setContext DEM/NFZ cache', async () => {
    const posted: Array<{ method: string; missionId?: string }> = [];
    await withMockWorker({
      delayMs: (req) => (req.method === 'setContext' ? 1 : 90),
      onPost: (req) => { posted.push({ method: req.method, missionId: (req.payload as { mission?: { id?: string } })?.mission?.id }); },
    }, async (client) => {
      const ctxAck = await client.setContext({ elevationGrid: createSyntheticDemGrid(CENTER, { resolution: 8 }), noFlyZones: [mkBoxNfz('nfz_cached', 'Cached NFZ')] });
      expect(ctxAck).toMatchObject({ cachedDem: true, cachedNfzCount: 1 });
      expect(ctxAck.revision).toBeGreaterThanOrEqual(1);

      const scrubPromises: Array<Promise<{ status: 'fulfilled'; value: Awaited<ReturnType<typeof client.plan>> } | { status: 'rejected'; reason: unknown }>> = [];
      for (let i = 0; i < 8; i++) {
        const m = mkMission('mapping2d', `scrub_${i}`);
        m.config.heightMode = 'aboveGroundLevel';
        scrubPromises.push(client.planMission(m, undefined, { useCachedContext: true }).then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason) => ({ status: 'rejected' as const, reason }),
        ));
        if (i < 7) await new Promise((r) => setTimeout(r, 4));
      }
      const settled = await Promise.all(scrubPromises);
      expect(posted.filter((p) => p.method === 'plan').map((p) => p.missionId)).toEqual(['scrub_0', 'scrub_7']);
      expect(settled[7].status).toBe('fulfilled');
      if (settled[7].status === 'fulfilled') {
        expect(settled[7].value.missionId).toBe('scrub_7');
        expect(settled[7].value.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
      }
      expect(await client.setContext({ elevationGrid: null, noFlyZones: [] })).toMatchObject({ cachedDem: false, cachedNfzCount: 0 });
    });
  });

  it('preserves stagedContextUpdate across postMessage throws both in-thread and on subsequent Worker calls', async () => {
    let throwNext = true;
    const workerPayloads: WorkerRequest[] = [];
    await withMockWorker({
      delayMs: 2,
      onPost: (req) => { if (throwNext) { throwNext = false; throw new Error('Simulated transient DataCloneError'); } workerPayloads.push(req); },
    }, async (client) => {
      client.stageContext({ elevationGrid: null, noFlyZones: [mkBoxNfz('nfz_flaky_fallback', 'Fallback NFZ', 500)] });
      const res1 = await client.plan(mkMission('waypoint', 'fallback_1'), undefined, { useCachedContext: true });
      expect(res1.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
      const res2 = await client.plan(mkMission('waypoint', 'worker_after_fallback_2'), undefined, { useCachedContext: true });
      expect(res2.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
      expect(workerPayloads.some((r) => r.method === 'plan' && Boolean((r.payload as { contextUpdate?: unknown }).contextUpdate))).toBe(true);
    });
  });

  it('losslessly packs & transfers CompiledWayline and CompileKmzResult via zero-copy SoA ArrayBuffer across all 9 mission modes and edge cases', async () => {
    const dem = createSyntheticDemGrid(CENTER, { resolution: 12 });
    for (const mode of ALL_MODES) {
      const m = mkMission(mode);
      if (mode === 'mapping2d') m.config.heightMode = 'aboveGroundLevel';
      const original = planMission(m, { elevationGrid: dem });
      const { envelope, slabBuffer } = packCompiledWaylineToSoA(original);
      expect(slabBuffer.byteLength).toBeGreaterThan(0);
      expect(envelope.waypoints.length).toBe(original.waypoints.length);
      const transferred = structuredClone(envelope, { transfer: [slabBuffer] });
      expect(slabBuffer.byteLength).toBe(0);
      const unpacked = unpackCompiledWaylineFromSoA(transferred);
      expect((unpacked.stats as unknown as Record<symbol, unknown>)[PACKED_ELEVATION_PROFILE_SYMBOL]).toBeInstanceOf(Float64Array);
      expect(unpacked).toEqual(original);
    }

    const baseCompiled = planMission(mkMission('waypoint'));
    baseCompiled.waypoints = [
      {
        id: 'wp_01', index: 0, lng: CENTER.lng, lat: CENTER.lat, alt: 45.5, ellipsoidAlt: 0,
        useGlobalSpeed: false, useStraightLine: true, headingMode: 'towardPOI', turnMode: 'coordinateTurn',
        turnDampingDistM: 8.4, gimbalYawDeg: 0, label: 'Tower Crown A',
        poiPoint: { lng: CENTER.lng + 0.001, lat: CENTER.lat - 0.001, alt: 12.3 },
        actions: ALL_ACTIONS.map((type, idx) => ({
          id: idx === 0 ? 'act_01' : `custom_act_${type}`, type,
          ...(idx % 2 === 0 ? {
            gimbalPitchDeg: -35, gimbalYawDeg: 0, gimbalRollDeg: 0, aircraftHeadingDeg: 180,
            focalLengthMm: 24, zoomRatio: 2.5, useFocalFactor: idx % 4 === 0, hoverTimeSec: 4,
            fileSuffix: 'north_wall', directoryName: 'facade_dir', payloadLensIndex: 'wide,ir',
            useGlobalPayloadLensIndex: true, targetPoint: { lng: 113.94, lat: 22.54, alt: 30 },
            panoMode: 'panoShot_180' as const, orientedPhotoMode: 'lowLightSmartShooting' as const,
            imageWidthPx: 5280, imageHeightPx: 3956, afPos: 120, focusX: 0.5, focusY: 0.5,
          } : {}),
        })),
      },
      { id: 'uuid-custom-second', index: 7, lng: CENTER.lng + 0.0008, lat: CENTER.lat + 0.0008, alt: 60, useGlobalSpeed: true, useStraightLine: false, actions: [] },
      { id: 'uuid-custom-third', index: 9, lng: CENTER.lng + 0.0015, lat: CENTER.lat + 0.0012, alt: 62, actions: [] },
    ];
    const { envelope: edgeEnv, slabBuffer: edgeSlab } = packCompiledWaylineToSoA(baseCompiled);
    const edgeUnpacked = unpackCompiledWaylineFromSoA(structuredClone(edgeEnv, { transfer: [edgeSlab] }));
    expect(edgeUnpacked).toEqual(baseCompiled);
    expect(['egm96Alt' in edgeUnpacked.waypoints[0]!, 'poiPoint' in edgeUnpacked.waypoints[1]!]).toEqual([false, false]);
    edgeUnpacked.waypoints[1]!.actions.push({ id: 'mut_1', type: 'takePhoto' });
    expect(edgeUnpacked.waypoints[2]!.actions).toHaveLength(0);

    await withMockWorker({ delayMs: 1, soaWire: true }, async (soaClient) => {
      const fbClient = new WaylineWorkerClient({ useFallback: true });
      const testMission = mkMission('mapping3d');
      const [soaPlanned, fbPlanned] = await Promise.all([soaClient.plan(testMission), fbClient.plan(testMission)]);
      expect(soaPlanned).toEqual(fbPlanned);
      const [soaKmz, fbKmz] = await Promise.all([soaClient.compileKmz(testMission, { djiStrictMode: true }), fbClient.compileKmz(testMission, { djiStrictMode: true })]);
      expect(soaKmz.compiled).toEqual(fbKmz.compiled);
      expect(soaKmz.djiCompliance).toEqual(fbKmz.djiCompliance);
      expect(soaKmz.kmzBytes.byteLength).toBeGreaterThan(200);
      fbClient.dispose();
    });
  });

  it('ignores NaN context revisions and prunes completed dynamic channel entries without leaks', async () => {
    const nfz = mkBoxNfz('nfz_nan_rev');
    const c = new WaylineWorkerClient({ useFallback: true });
    expect(await c.setContext({ revision: 100, noFlyZones: [nfz] })).toEqual({ cachedDem: false, cachedNfzCount: 1, revision: 100 });
    expect(await c.setContext({ revision: Number.NaN, noFlyZones: [] })).toEqual({ cachedDem: false, cachedNfzCount: 1, revision: 100 });
    expect(await c.setContext({ revision: 1, noFlyZones: [] })).toEqual({ cachedDem: false, cachedNfzCount: 1, revision: 100 });
    const m = mkMission('waypoint');
    for (let i = 0; i < 64; i++) await c.validate(m, undefined, { channel: `dyn_ch_${i}` });
    expect((c as unknown as { channels: Map<string, unknown> }).channels.size).toBe(0);
    c.dispose();
    expect((c as unknown as { channels: Map<string, unknown> }).channels.size).toBe(0);
  });
});
