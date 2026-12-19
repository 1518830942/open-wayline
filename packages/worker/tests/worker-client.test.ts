import vm from 'node:vm';
import {
  createDefaultMission, createSyntheticDemGrid, encodeRawGeoTiffDem,
  getDroneProfile, planMission, type MissionType, type WaypointActionType,
} from '@open-wayline/core';
import { describe, expect, it } from 'vitest';
import {
  ELEV_SAMPLE_STRIDE, PACKED_ELEVATION_PROFILE_SYMBOL, WaylineWorkerClient, WorkerCancelledError,
  createWorkerContextState, decodePackedElevationProfile, executeWorkerTask, isWorkerCancelledError,
  packCompileKmzResultToSoA, packCompiledWaylineToSoA, unpackCompiledWaylineFromSoA, type WorkerRequest,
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
    private readonly workerCtx = createWorkerContextState();
    constructor() { latest = this; }
    postMessage(data: WorkerRequest, transfer?: Transferable[]) {
      if (opts.onPost?.(data, transfer ?? [], this) === false) return;
      const req = opts.soaWire ? structuredClone(data, { transfer: transfer ?? [] }) : data;
      const delay = typeof opts.delayMs === 'function' ? opts.delayMs(req) : (opts.delayMs ?? 5);
      setTimeout(async () => {
        if (this.terminated) return;
        const { result, transferables } = await executeWorkerTask(req.method, req.payload, this.workerCtx);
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
    // D6: empty-string channel '' prunes cleanly
    await c.plan(m, undefined, { channel: '' });
    expect((c as unknown as { channels: Map<string, unknown> }).channels.size).toBe(0);
    c.dispose();
    expect((c as unknown as { channels: Map<string, unknown> }).channels.size).toBe(0);
  });

  it('D1, D4, D7: replays detached-buffer tasks intact on worker.onerror, rejects malformed SoA without hanging, and honors workerFactory without global Worker', async () => {
    // D1: parseKmz, validateDjiCompliance, parseGeoTiff survive worker crash after ArrayBuffer transfer
    const kmz = (await executeWorkerTask('compileKmz', { mission: mkMission('mapping2d', 'd1_kmz'), options: { djiStrictMode: true } })).result.kmzBytes;
    const dem = encodeRawGeoTiffDem(createSyntheticDemGrid(CENTER, { resolution: 8 }));
    const runWithPostTransferCrash = async <T>(fn: (c: WaylineWorkerClient) => Promise<T>): Promise<T> =>
      withMockWorker({
        soaWire: true,
        onPost: (req, xfer, w) => {
          structuredClone(req, { transfer: xfer });
          setTimeout(() => w.onerror?.(new Event('error')), 2);
          return false;
        },
      }, (c) => fn(c));

    const parsed = await runWithPostTransferCrash((c) => c.parseKmz(kmz));
    expect(parsed.compiled.waypoints.length).toBeGreaterThan(2);
    const compliance = await runWithPostTransferCrash((c) => c.validateDjiCompliance(kmz, { strictTemplate: true }));
    expect(compliance).toMatchObject({ compliant: true, score: 100 });
    const grid = await runWithPostTransferCrash((c) => c.parseGeoTiff(dem, 'd1.tif'));
    expect([grid.width, grid.height]).toEqual([8, 8]);

    // D4: malformed SoA response rejects cleanly instead of throwing uncaught & hanging forever
    await withMockWorker({
      onPost: (req, _xfer, w) => {
        setTimeout(() => {
          w.onmessage?.({
            data: {
              id: req.id, ok: true,
              result: { __owSoA: 1, slabBuffer: new ArrayBuffer(0), statsMeta: { elevationSampleCount: 1 }, segmentsMeta: [], waypointCount: 1, totalActionCount: 0, topTriggerCount: -1, totalPackedTriggers: 0 },
            },
          } as MessageEvent);
        }, 2);
        return false;
      },
    }, async (c) => {
      await expect(c.plan(mkMission('waypoint', 'd4_bad'))).rejects.toThrow(RangeError);
    });

    // D7: custom workerFactory works when globalThis.Worker is undefined
    const origWorker = globalThis.Worker;
    (globalThis as unknown as { Worker: unknown }).Worker = undefined;
    try {
      let called = false;
      const c = new WaylineWorkerClient({
        workerFactory: () => {
          called = true;
          return { onmessage: null, onerror: null, postMessage() {}, terminate() {} } as unknown as Worker;
        },
      });
      expect(called).toBe(true);
      expect(c.isUsingWebWorker).toBe(true);
      c.dispose();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
    }
  });

  it('D2, D3, D5: maintains revision monotonicity, preserves staged context across setContext & postMessage throws, and isolates per-client fallback state', async () => {
    // D2: high explicit revision advances monotonic generator; stale revision never corrupts lastContext
    const nfz = mkBoxNfz('nfz_d2', 'NFZ D2', 500);
    const dem = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 120 });
    const cD2 = new WaylineWorkerClient({ useFallback: true });
    expect(await cD2.setContext({ revision: 500, noFlyZones: [nfz] })).toMatchObject({ cachedNfzCount: 1, revision: 500 });
    expect(await cD2.setContext({ revision: 1, noFlyZones: [] })).toMatchObject({ cachedNfzCount: 1, revision: 500 });
    expect((cD2 as unknown as { lastContext: { noFlyZones?: unknown[]; revision?: number } }).lastContext).toMatchObject({ noFlyZones: [nfz], revision: 500 });
    const cleared = await cD2.setContext({ noFlyZones: [] });
    expect(cleared.cachedNfzCount).toBe(0);
    expect(cleared.revision).toBeGreaterThan(500);
    cD2.dispose();

    // D3: setContext merges prior stagedContextUpdate and retains staged state if postMessage throws
    const workerCtx = createWorkerContextState();
    let failSetOnce = true;
    const origWorker = globalThis.Worker;
    class IsolatedWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      terminated = false;
      postMessage(data: WorkerRequest) {
        if (data.method === 'setContext' && failSetOnce) { failSetOnce = false; throw new Error('DataCloneError'); }
        const req = structuredClone(data);
        setTimeout(async () => {
          if (this.terminated) return;
          const { result } = await executeWorkerTask(req.method, req.payload, workerCtx);
          this.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
        }, 2);
      }
      terminate() { this.terminated = true; }
    }
    (globalThis as unknown as { Worker: unknown }).Worker = IsolatedWorker;
    try {
      const cD3 = new WaylineWorkerClient({ workerFactory: () => new IsolatedWorker() as unknown as Worker });
      cD3.stageContext({ elevationGrid: dem });
      // First setContext throws synchronously on postMessage -> runs in-thread, but staged DEM+NFZ stays queued for Worker
      const ack = await cD3.setContext({ noFlyZones: [nfz] });
      expect(ack).toMatchObject({ cachedDem: true, cachedNfzCount: 1 });
      const planned = await cD3.plan(mkMission('waypoint', 'd3_after_throw'), undefined, { useCachedContext: true });
      expect(workerCtx.elevationGrid).toBeDefined();
      expect(workerCtx.noFlyZones).toHaveLength(1);
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
      cD3.dispose();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
    }

    // D5: fallback clients have isolated context states (no cross-instance bleed)
    const c1 = new WaylineWorkerClient({ useFallback: true });
    const c2 = new WaylineWorkerClient({ useFallback: true });
    await c1.setContext({ revision: 9_000_000, noFlyZones: [mkBoxNfz('nfz_bleed', 'Bleed', 500)] });
    c1.dispose();
    const cleanRes = await c2.plan(mkMission('waypoint', 'c2_isolated'), undefined, { useCachedContext: true });
    expect(cleanRes.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(false);
    c2.dispose();
  });

  it('D8, D9, D10: invalidates packed elevation symbol on setter, preserves unknown enums & non-Int32 indices, rejects malformed SoA envelopes, and safely transfers SAB kmzBytes', () => {
    // D8: assigning elevationProfile invalidates PACKED_ELEVATION_PROFILE_SYMBOL (both before & after getter read)
    const orig = planMission(mkMission('mapping2d'));
    const u1 = unpackCompiledWaylineFromSoA(packCompiledWaylineToSoA(orig).envelope);
    u1.stats.elevationProfile = [];
    expect((u1.stats as unknown as Record<symbol, unknown>)[PACKED_ELEVATION_PROFILE_SYMBOL]).toBeUndefined();
    const u2 = unpackCompiledWaylineFromSoA(packCompiledWaylineToSoA(orig).envelope);
    expect(u2.stats.elevationProfile.length).toBeGreaterThan(0);
    u2.stats.elevationProfile = [];
    expect((u2.stats as unknown as Record<symbol, unknown>)[PACKED_ELEVATION_PROFILE_SYMBOL]).toBeUndefined();

    // D9: unknown enum values and non-Int32/NaN/fractional indices round-trip losslessly
    const custom = planMission(mkMission('waypoint'));
    custom.waypoints = [{
      id: 'wp_0', index: 2_147_483_648, passIndex: Number.NaN, lng: 1, lat: 2, alt: 50,
      headingMode: 'futureHeading' as never, turnMode: 'futureTurn' as never,
      actions: [{ id: 'a_0', type: 'futureAction' as never, panoMode: 'pano_3d' as never, orientedPhotoMode: 'hdr' as never }],
    }, {
      id: 'wp_1', index: 1.5, passIndex: -2_147_483_649, lng: 1.001, lat: 2.001, alt: 55, actions: [],
    }];
    custom.actionTriggers = [{
      startIndex: 0, endIndex: 2_147_483_648, passIndex: 2.5, triggerType: 'futureTrigger' as never,
      triggerParam: 5, action: { id: 'a_1', type: 'takePhoto' },
    }];
    custom.stats.elevationProfile = [
      { distanceM: 0, lng: 1, lat: 2, flightAltM: 50, flightEllipsoidAltM: 50, groundAltM: 0, aglM: 50, waypointIndex: Number.NaN },
      { distanceM: 10, lng: 1, lat: 2, flightAltM: 50, flightEllipsoidAltM: 50, groundAltM: 0, aglM: 50, waypointIndex: 2_147_483_648 },
    ];
    const unpackedCustom = unpackCompiledWaylineFromSoA(packCompiledWaylineToSoA(custom).envelope);
    expect(unpackedCustom.waypoints[0]!.index).toBe(2_147_483_648);
    expect(Number.isNaN(unpackedCustom.waypoints[0]!.passIndex)).toBe(true);
    expect(unpackedCustom.waypoints[0]!.headingMode).toBe('futureHeading');
    expect(unpackedCustom.waypoints[0]!.turnMode).toBe('futureTurn');
    expect(unpackedCustom.waypoints[0]!.actions[0]).toMatchObject({ type: 'futureAction', panoMode: 'pano_3d', orientedPhotoMode: 'hdr' });
    expect([unpackedCustom.waypoints[1]!.index, unpackedCustom.waypoints[1]!.passIndex]).toEqual([1.5, -2_147_483_649]);
    expect(unpackedCustom.actionTriggers![0]).toMatchObject({ endIndex: 2_147_483_648, passIndex: 2.5, triggerType: 'futureTrigger' });
    expect(Number.isNaN(unpackedCustom.stats.elevationProfile[0]!.waypointIndex)).toBe(true);
    expect(unpackedCustom.stats.elevationProfile[1]!.waypointIndex).toBe(2_147_483_648);

    // D10: misaligned elevation array, OOB actEnd/enum/poiCoords, and SharedArrayBuffer kmzBytes transfer
    expect(() => decodePackedElevationProfile(new Float64Array(5))).toThrow(new RegExp(`multiple of ${ELEV_SAMPLE_STRIDE}`));

    const base = planMission(mkMission('waypoint'));
    base.waypoints = [{ id: 'wp_0', index: 0, lng: 1, lat: 2, alt: 50, poiPoint: { lng: 1, lat: 2, alt: 3 }, actions: [{ id: 'a_0', type: 'takePhoto' }] }];
    const wpIntsOff = (11 + 7 + base.stats.elevationProfile.length * ELEV_SAMPLE_STRIDE) * 8;

    const envOobAct = packCompiledWaylineToSoA(base).envelope;
    new Int32Array(envOobAct.slabBuffer, wpIntsOff, 4)[3] = 3;
    expect(() => unpackCompiledWaylineFromSoA(envOobAct)).toThrow(RangeError);

    const envBadEnum = packCompiledWaylineToSoA(base).envelope;
    new Int32Array(envBadEnum.slabBuffer, wpIntsOff, 4)[2] |= (7 << 8);
    expect(() => unpackCompiledWaylineFromSoA(envBadEnum)).toThrow(RangeError);

    const envShortPoi = packCompiledWaylineToSoA(base).envelope;
    envShortPoi.poiCoords = [1];
    expect(() => unpackCompiledWaylineFromSoA(envShortPoi)).toThrow(RangeError);

    const sabView = new Uint8Array(new SharedArrayBuffer(4));
    sabView.set([0x50, 0x4b, 0x03, 0x04]);
    const packedKmz = packCompileKmzResultToSoA({
      kmzBytes: sabView, templateKml: '', waylinesWpml: '', compiled: base, stats: base.stats, safety: base.safety,
      djiCompliance: { compliant: true, score: 100, checkedRules: 1, passedRules: 1, strictTemplate: false, issues: [], summary: 'ok' },
    });
    const clonedKmz = structuredClone(packedKmz.envelope, { transfer: packedKmz.transferables });
    expect(Array.from(clonedKmz.kmzBytes)).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  it('R2-D2 & R2-D6: accepts cross-realm ArrayBuffers in SoA bindSlab without detaching caller buffers and still rejects SAB/spoofed tags', async () => {
    const toCrossRealmArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
      const ab = vm.runInNewContext(`new ArrayBuffer(${bytes.byteLength})`) as ArrayBuffer;
      new Uint8Array(ab).set(bytes);
      return ab;
    };

    // R2-D2: bindSlab accepts cross-realm ArrayBuffer (vm/jsdom/iframe), still rejects SAB & spoofed Symbol.toStringTag
    const orig = planMission(mkMission('mapping2d'));
    const { envelope, slabBuffer } = packCompiledWaylineToSoA(orig);
    const crossSlab = toCrossRealmArrayBuffer(new Uint8Array(slabBuffer));
    expect(crossSlab instanceof ArrayBuffer).toBe(false);
    expect(unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: crossSlab })).toEqual(orig);

    const sab = new SharedArrayBuffer(slabBuffer.byteLength);
    new Uint8Array(sab).set(new Uint8Array(slabBuffer));
    expect(() => unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: sab as unknown as ArrayBuffer })).toThrow(RangeError);

    const spoofed = { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: slabBuffer.byteLength + 1024 };
    expect(() => unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: spoofed as unknown as ArrayBuffer })).toThrow(RangeError);

    const kmzCompiled = (await executeWorkerTask('compileKmz', { mission: mkMission('waypoint', 'r2_d2_kmz') })).result;
    const crossKmzAbForPack = toCrossRealmArrayBuffer(kmzCompiled.kmzBytes);
    const packedCrossKmz = packCompileKmzResultToSoA({ ...kmzCompiled, kmzBytes: new Uint8Array(crossKmzAbForPack) });
    const clonedCrossKmz = structuredClone(packedCrossKmz.envelope, { transfer: packedCrossKmz.transferables });
    expect(clonedCrossKmz.kmzBytes.byteLength).toBe(kmzCompiled.kmzBytes.byteLength);

    // R2-D6: toDedicatedArrayBuffer clones cross-realm ArrayBuffer instead of wrapping & detaching caller buffer
    const kmzBytes = kmzCompiled.kmzBytes;
    const crossKmzAb = toCrossRealmArrayBuffer(kmzBytes);
    const demBytes = encodeRawGeoTiffDem(createSyntheticDemGrid(CENTER, { resolution: 8 }));
    const crossDemAb = toCrossRealmArrayBuffer(demBytes);
    expect(crossKmzAb instanceof ArrayBuffer).toBe(false);
    expect(crossDemAb instanceof ArrayBuffer).toBe(false);

    await withMockWorker({ delayMs: 1, soaWire: true }, async (client) => {
      const parsed = await client.parseKmz(crossKmzAb);
      expect(parsed.compiled.waypoints.length).toBeGreaterThan(0);
      expect(crossKmzAb.byteLength).toBe(kmzBytes.byteLength);
      expect(Array.from(new Uint8Array(crossKmzAb, 0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

      const compliance = await client.validateDjiCompliance(crossKmzAb, { strictTemplate: false });
      expect(compliance.compliant).toBe(true);
      expect(crossKmzAb.byteLength).toBe(kmzBytes.byteLength);
    });

    await withMockWorker({
      onPost: (req, xfer, w) => {
        expect(xfer).toHaveLength(1);
        expect(xfer[0]).not.toBe(crossDemAb);
        const cloned = structuredClone(req, { transfer: xfer }) as WorkerRequest<'parseGeoTiff'>;
        // Detaching xfer[0] must NOT detach caller's cross-realm ArrayBuffer
        expect(crossDemAb.byteLength).toBe(demBytes.byteLength);
        const workerRealmBuf = new Uint8Array(cloned.payload.buffer).slice().buffer;
        setTimeout(async () => {
          if (w.terminated) return;
          const { result } = await executeWorkerTask('parseGeoTiff', { ...cloned.payload, buffer: workerRealmBuf });
          w.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
        }, 1);
        return false;
      },
    }, async (client) => {
      const grid = await client.parseGeoTiff(crossDemAb, 'cross-realm.tif');
      expect([grid.width, grid.height]).toEqual([8, 8]);
      expect(crossDemAb.byteLength).toBe(demBytes.byteLength);
    });
  });

  it('R2-D3 & R2-D4: syncs fallbackContext on setContext DataCloneError (high & stale revisions) and keeps same-revision stagedContextUpdate across queued setContext', async () => {
    const dem = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 120 });
    const nfz = mkBoxNfz('nfz_r2_d34', 'NFZ R2', 500);

    const withIsolatedCloneWorker = async <T>(
      fn: (client: WaylineWorkerClient, workerCtx: ReturnType<typeof createWorkerContextState>, getWorker: () => { onerror: ((e: Event) => void) | null }) => Promise<T>,
    ): Promise<T> => {
      const workerCtx = createWorkerContextState();
      let latest!: { onerror: ((e: Event) => void) | null };
      const origWorker = globalThis.Worker;
      class CloneWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: Event) => void) | null = null;
        terminated = false;
        constructor() { latest = this; }
        postMessage(data: WorkerRequest) {
          const req = structuredClone(data);
          setTimeout(async () => {
            if (this.terminated) return;
            const { result } = await executeWorkerTask(req.method, req.payload, workerCtx);
            this.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
          }, 2);
        }
        terminate() { this.terminated = true; }
      }
      (globalThis as unknown as { Worker: unknown }).Worker = CloneWorker;
      const client = new WaylineWorkerClient({ workerFactory: () => new CloneWorker() as unknown as Worker });
      try {
        return await fn(client, workerCtx, () => latest);
      } finally {
        client.dispose();
        (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
      }
    };

    // R2-D3a: valid higher-revision setContext falling back on Proxy DataCloneError preserves prior cachedDem
    await withIsolatedCloneWorker(async (client) => {
      expect(await client.setContext({ revision: 10, elevationGrid: dem })).toEqual({
        cachedDem: true, cachedNfzCount: 0, revision: 10,
      });
      const proxyNfz = new Proxy(nfz, {});
      const fallbackAck = await client.setContext({ revision: 11, noFlyZones: [proxyNfz] });
      expect(fallbackAck).toEqual({ cachedDem: true, cachedNfzCount: 1, revision: 11 });
    });

    // R2-D3b: stale lower-revision setContext falling back on Proxy DataCloneError is rejected without poisoning fallbackContext
    await withIsolatedCloneWorker(async (client, _workerCtx, getWorker) => {
      expect(await client.setContext({ revision: 20, elevationGrid: dem, noFlyZones: [] })).toEqual({
        cachedDem: true, cachedNfzCount: 0, revision: 20,
      });
      const staleProxyNfz = new Proxy(mkBoxNfz('nfz_phantom', 'Phantom NFZ', 500), {});
      const staleAck = await client.setContext({ revision: 5, noFlyZones: [staleProxyNfz] });
      expect(staleAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 20 });

      // Force fallback to in-thread and verify fallbackContext was NOT poisoned with phantom NFZ
      getWorker().onerror?.(new Event('error'));
      const m = mkMission('waypoint', 'r2_d3_after_stale');
      const planned = await client.plan(m, undefined, { useCachedContext: true });
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(false);
    });

    // R2-D4: same-revision setContext(ctx, { channel }) followed synchronously by stageContext(same rev) must not wipe stagedContextUpdate
    await withIsolatedCloneWorker(async (client, workerCtx) => {
      const setPromise = client.setContext({ revision: 10, elevationGrid: dem }, { channel: 'ctx' });
      client.stageContext({ revision: 10, noFlyZones: [nfz] });
      const ack = await setPromise;
      expect(ack).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 10 });

      const planned = await client.plan(mkMission('waypoint', 'r2_d4_plan'), undefined, { useCachedContext: true });
      expect(workerCtx.noFlyZones).toHaveLength(1);
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);
    });
  });

  it('R3-C1 & R3-C2: rejects stale setContext without poisoning Worker/fallbackContext or cancelling pending channels, and prevents out-of-order same-rev channeled setContext resurrection', async () => {
    const dem1 = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 120 });
    const dem2 = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 250 });
    const phantom = mkBoxNfz('nfz_r3_phantom', 'Phantom R3', 500);

    const withCloneWorker = async <T>(
      fn: (client: WaylineWorkerClient, workerCtx: ReturnType<typeof createWorkerContextState>) => Promise<T>,
    ): Promise<T> => {
      const workerCtx = createWorkerContextState();
      const origWorker = globalThis.Worker;
      class CloneWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: Event) => void) | null = null;
        terminated = false;
        postMessage(data: WorkerRequest, transfer?: Transferable[]) {
          const req = structuredClone(data, transfer?.length ? { transfer } : undefined);
          setTimeout(async () => {
            if (this.terminated) return;
            const { result } = await executeWorkerTask(req.method, req.payload, workerCtx);
            this.onmessage?.({ data: { id: req.id, ok: true, result } } as MessageEvent);
          }, 2);
        }
        terminate() { this.terminated = true; }
      }
      (globalThis as unknown as { Worker: unknown }).Worker = CloneWorker;
      const client = new WaylineWorkerClient({ workerFactory: () => new CloneWorker() as unknown as Worker });
      try { return await fn(client, workerCtx); } finally {
        client.dispose();
        (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
      }
    };

    // R3-C1a: stageContext(6, dem1) -> stale setContext(4, [phantom]) must not poison Worker, stagedContextUpdate, or fallbackContext
    await withCloneWorker(async (client, workerCtx) => {
      client.stageContext({ revision: 6, elevationGrid: dem1 });
      const staleAck = await client.setContext({ revision: 4, noFlyZones: [phantom] });
      expect(staleAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 6 });
      expect(workerCtx.noFlyZones).toBeUndefined();

      const planned = await client.plan(mkMission('waypoint', 'r3_c1a'), undefined, { useCachedContext: true });
      expect(workerCtx.elevationGrid).toBeDefined();
      expect(workerCtx.noFlyZones).toBeUndefined();
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(false);

      const proxyAck = await client.setContext({ revision: 7, elevationGrid: new Proxy(dem2, {}) });
      expect(proxyAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 7 });
    });

    // R3-C1b: setContext(5, []) -> stageContext(7, dem1) -> stale setContext(6, [phantom])
    await withCloneWorker(async (client, workerCtx) => {
      await client.setContext({ revision: 5, noFlyZones: [] });
      client.stageContext({ revision: 7, elevationGrid: dem1 });
      const staleAck = await client.setContext({ revision: 6, noFlyZones: [phantom] });
      expect(staleAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 7 });

      const planned = await client.plan(mkMission('waypoint', 'r3_c1b'), undefined, { useCachedContext: true });
      expect(workerCtx.noFlyZones).toEqual([]);
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(false);
    });

    // R3-C1c: setContext(5, dem1) -> Proxy setContext(7, dem2) -> stale setContext(6, [phantom]) -> setContext(8, dem2)
    await withCloneWorker(async (client, workerCtx) => {
      await client.setContext({ revision: 5, elevationGrid: dem1 });
      await client.setContext({ revision: 7, elevationGrid: new Proxy(dem2, {}) });
      const staleAck = await client.setContext({ revision: 6, noFlyZones: [phantom] });
      expect(staleAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 7 });

      const ack8 = await client.setContext({ revision: 8, elevationGrid: dem2 });
      expect(ack8).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 8 });
      const planned = await client.plan(mkMission('waypoint', 'r3_c1c'), undefined, { useCachedContext: true });
      expect(workerCtx.noFlyZones).toBeUndefined();
      expect(planned.safety.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(false);
    });

    // R3-C1d: stale setContext on same channel must NOT cancel pending newer channeled setContext, and disposed client still rejects
    await withCloneWorker(async (client, workerCtx) => {
      const pendingNewer = client.setContext({ revision: 10, elevationGrid: dem1 }, { channel: 'ctx' });
      const staleOnSameChannel = client.setContext({ revision: 4, noFlyZones: [phantom] }, { channel: 'ctx' });
      const [newerAck, staleAck] = await Promise.all([pendingNewer, staleOnSameChannel]);
      expect(newerAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 10 });
      expect(staleAck).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 10 });
      expect(workerCtx.elevationGrid).toBeDefined();
      expect(workerCtx.noFlyZones).toBeUndefined();

      client.dispose();
      await expect(client.setContext({ revision: 1, noFlyZones: [phantom] })).rejects.toThrow(/disposed/);
    });

    // R3-C2: same-revision channeled setContext followed synchronously by unchanneled setContext must never resurrect cleared DEM
    await withCloneWorker(async (client, workerCtx) => {
      const p1 = client.setContext({ revision: 10, elevationGrid: dem1 }, { channel: 'ctx' });
      const p2 = client.setContext({ revision: 10, elevationGrid: null });
      const [ack1, ack2] = await Promise.all([p1, p2]);
      expect(ack1).toEqual({ cachedDem: false, cachedNfzCount: 0, revision: 10 });
      expect(ack2).toEqual({ cachedDem: false, cachedNfzCount: 0, revision: 10 });
      expect(workerCtx.elevationGrid).toBeUndefined();
      expect((client as unknown as { channels: Map<string, unknown> }).channels.size).toBe(0);
    });

    // R3-C2 fallback parity: useFallback:true leaves cleared DEM cleared
    const fb = new WaylineWorkerClient({ useFallback: true });
    try {
      const fp1 = fb.setContext({ revision: 10, elevationGrid: dem1 }, { channel: 'ctx' });
      const fp2 = fb.setContext({ revision: 10, elevationGrid: null });
      const [fack1, fack2] = await Promise.all([fp1, fp2]);
      expect(fack1).toEqual({ cachedDem: true, cachedNfzCount: 0, revision: 10 });
      expect(fack2).toEqual({ cachedDem: false, cachedNfzCount: 0, revision: 10 });
      expect((fb as unknown as { fallbackContext: { elevationGrid?: unknown } }).fallbackContext.elevationGrid).toBeUndefined();
    } finally {
      fb.dispose();
    }
  });

  it('R3-C3: enforces ArrayBuffer internal-slot brand check in SoA codec and client without instanceof short-circuit', async () => {
    const orig = planMission(mkMission('waypoint', 'r3_c3'));
    const { envelope } = packCompiledWaylineToSoA(orig);

    // Object.create(ArrayBuffer.prototype) must throw RangeError, never silently unpack NaN coordinates
    const fakeAb = Object.defineProperties(Object.create(ArrayBuffer.prototype), {
      byteLength: { value: 999999 },
      length: { value: 100 },
    });
    expect(() => unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: fakeAb as ArrayBuffer })).toThrow(RangeError);

    // SharedArrayBuffer with prototype mutated to ArrayBuffer.prototype must throw RangeError in bindSlab
    const sab = new SharedArrayBuffer(envelope.slabBuffer.byteLength);
    new Uint8Array(sab).set(new Uint8Array(envelope.slabBuffer));
    Object.setPrototypeOf(sab, ArrayBuffer.prototype);
    expect(() => unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: sab as unknown as ArrayBuffer })).toThrow(RangeError);

    // Proxy wrapping a real ArrayBuffer must throw RangeError in bindSlab (not TypeError)
    const proxyAb = new Proxy(envelope.slabBuffer.slice(0), {});
    expect(() => unpackCompiledWaylineFromSoA({ ...envelope, slabBuffer: proxyAb })).toThrow(RangeError);

    // packCompileKmzResultToSoA with Uint8Array backed by SAB(proto=ArrayBuffer.prototype) copies safely to transferable ArrayBuffer
    const kmzRes = (await executeWorkerTask('compileKmz', { mission: mkMission('waypoint', 'r3_c3_kmz') })).result;
    const kmzSab = new SharedArrayBuffer(kmzRes.kmzBytes.byteLength);
    new Uint8Array(kmzSab).set(kmzRes.kmzBytes);
    Object.setPrototypeOf(kmzSab, ArrayBuffer.prototype);
    const packed = packCompileKmzResultToSoA({ ...kmzRes, kmzBytes: new Uint8Array(kmzSab) });
    const cloned = structuredClone(packed.envelope, { transfer: packed.transferables });
    expect(cloned.kmzBytes.byteLength).toBe(kmzRes.kmzBytes.byteLength);
    expect(Array.from(cloned.kmzBytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);

    // client.parseKmz safely handles SAB with mutated ArrayBuffer.prototype without crashing on ArrayBuffer.prototype.slice
    await withMockWorker({ delayMs: 1, soaWire: true }, async (client) => {
      const parsed = await client.parseKmz(kmzSab as unknown as ArrayBuffer);
      expect(parsed.compiled.waypoints.length).toBeGreaterThan(0);
    });
  });

  it('R4-C1, R4-C3, R4-C4: handles proto-mutated ArrayBufferView without corruption/crash, isolates per-instance context revisions, and rejects detached SoA buffers', async () => {
    const sampleBytes = [0x50, 0x4b, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44];

    // R4-C1: proto-mutated & property-shadowed ArrayBufferView inputs preserve exact bytes in toDedicatedArrayBuffer
    const captured: number[][] = [];
    await withMockWorker({
      onPost: (req, _xfer, w) => {
        if (req.method === 'parseKmz') {
          captured.push(Array.from(new Uint8Array((req.payload as { kmzBuffer: ArrayBuffer }).kmzBuffer)));
          setTimeout(() => w.onmessage?.({ data: { id: req.id, ok: false, error: 'captured' } } as MessageEvent), 1);
          return false;
        }
        return undefined;
      },
    }, async (client) => {
      const u8Null = new Uint8Array(sampleBytes);
      Object.setPrototypeOf(u8Null, null);
      await client.parseKmz(u8Null).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);

      const i32AsU8 = new Int32Array(new Uint8Array(sampleBytes).buffer);
      Object.setPrototypeOf(i32AsU8, Uint8Array.prototype);
      await client.parseKmz(i32AsU8 as unknown as Uint8Array).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);

      const dvAsU8 = new DataView(new Uint8Array(sampleBytes).buffer);
      Object.setPrototypeOf(dvAsU8, Uint8Array.prototype);
      await client.parseKmz(dvAsU8 as unknown as Uint8Array).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);

      const u8AsAb = new Uint8Array(sampleBytes);
      Object.setPrototypeOf(u8AsAb, ArrayBuffer.prototype);
      await client.parseKmz(u8AsAb).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);

      const shadowedU8 = new Uint8Array(sampleBytes);
      Object.defineProperties(shadowedU8, {
        buffer: { value: new ArrayBuffer(0) },
        byteOffset: { value: 99 },
        byteLength: { value: 0 },
      });
      await client.parseKmz(shadowedU8).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);

      const padded = new Uint8Array([0xff, ...sampleBytes, 0xee]);
      const subNull = padded.subarray(1, 9);
      Object.setPrototypeOf(subNull, null);
      await client.parseKmz(subNull).catch(() => {});
      expect(captured.at(-1)).toEqual(sampleBytes);
    });

    // R4-C3: independent WaylineWorkerClient instances never bleed nextContextRevision into each other
    const dem1 = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 120 });
    const dem2 = createSyntheticDemGrid(CENTER, { resolution: 8, baseElevationM: 280 });
    const c1 = new WaylineWorkerClient({ useFallback: true });
    const c2 = new WaylineWorkerClient({ useFallback: true });
    try {
      await c1.setContext({ revision: 9_000_000, elevationGrid: dem1 });
      c1.dispose();

      const ack1 = await c2.setContext({ elevationGrid: dem1 });
      expect(ack1.revision).toBe(1);
      const ack2 = await c2.setContext({ revision: 10, elevationGrid: dem2 });
      expect(ack2.revision).toBe(10);

      const m = mkMission('mapping2d', 'r4_c3_dem2');
      m.config.heightMode = 'aboveGroundLevel';
      const planned = await c2.plan(m, undefined, { useCachedContext: true });
      expect(planned.waypoints[0]!.groundAlt).toBeGreaterThan(240);
    } finally {
      c2.dispose();
    }

    // R4-C4: detached slabBuffer throws RangeError even for 0-WP envelopes (requiredBytes === 0)
    const base = planMission(mkMission('waypoint', 'r4_c4'));
    const empty = { ...base, waypoints: [], segments: [], actionTriggers: undefined, stats: { ...base.stats, elevationProfile: [] } };
    const { envelope: emptyEnv } = packCompiledWaylineToSoA(empty);
    const detachedSlab = new ArrayBuffer(16);
    structuredClone(detachedSlab, { transfer: [detachedSlab] });
    expect(() => unpackCompiledWaylineFromSoA({ ...emptyEnv, slabBuffer: detachedSlab })).toThrow(RangeError);
    // Valid non-detached 0-byte slabBuffer still unpacks cleanly
    expect(unpackCompiledWaylineFromSoA({ ...emptyEnv, slabBuffer: new ArrayBuffer(0) }).waypoints).toEqual([]);

    // Detached kmzBytes never enters transferables in packCompileKmzResultToSoA
    const detachedKmzAb = new ArrayBuffer(0);
    const detachedKmz = new Uint8Array(detachedKmzAb);
    structuredClone(detachedKmzAb, { transfer: [detachedKmzAb] });
    expect(() => packCompileKmzResultToSoA({
      kmzBytes: detachedKmz, templateKml: '', waylinesWpml: '', compiled: empty, stats: empty.stats, safety: empty.safety,
      djiCompliance: { compliant: true, score: 100, checkedRules: 1, passedRules: 1, strictTemplate: false, issues: [], summary: 'ok' },
    })).toThrow(TypeError);

    // Proto-mutated kmzBytes is copied safely into a transferable ArrayBuffer
    const protoMutKmz = new Uint8Array(sampleBytes);
    Object.setPrototypeOf(protoMutKmz, null);
    const packedMut = packCompileKmzResultToSoA({
      kmzBytes: protoMutKmz, templateKml: '', waylinesWpml: '', compiled: empty, stats: empty.stats, safety: empty.safety,
      djiCompliance: { compliant: true, score: 100, checkedRules: 1, passedRules: 1, strictTemplate: false, issues: [], summary: 'ok' },
    });
    const clonedMut = structuredClone(packedMut.envelope, { transfer: packedMut.transferables });
    expect(Array.from(clonedMut.kmzBytes)).toEqual(sampleBytes);
  });

  it('R5-C1 & R5-C2: rejects Proxy/non-buffer inputs in client toDedicatedArrayBuffer and handles DataView/detached/non-view kmzBytes in packCompileKmzResultToSoA', async () => {
    const sampleBytes = [0x50, 0x4b, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44];
    const kmzRes = (await executeWorkerTask('compileKmz', { mission: mkMission('waypoint', 'r5_c1_kmz') })).result;
    const kmzBytes = kmzRes.kmzBytes;

    // R5-C1: Proxy(DataView/ArrayBuffer/SharedArrayBuffer/Uint8Array) & invalid inputs must throw TypeError synchronously
    const proxyDv = new Proxy(new DataView(kmzBytes.buffer, kmzBytes.byteOffset, kmzBytes.byteLength), {});
    const proxyAb = new Proxy(kmzBytes.buffer.slice(kmzBytes.byteOffset, kmzBytes.byteOffset + kmzBytes.byteLength), {});
    const proxySab = new Proxy(new SharedArrayBuffer(8), {});
    const proxyU8 = new Proxy(new Uint8Array(sampleBytes), {});
    const detAb = new ArrayBuffer(8);
    const detU8 = new Uint8Array(detAb);
    const detDv = new DataView(detAb);
    structuredClone(detAb, { transfer: [detAb] });

    const invalidInputs: unknown[] = [
      proxyDv, proxyAb, proxySab, proxyU8,
      null, undefined, {}, [], 1e8, 'not-binary',
      Object.create(ArrayBuffer.prototype),
      Object.create(SharedArrayBuffer.prototype),
      Object.create(Uint8Array.prototype),
      Object.create(DataView.prototype),
      detAb, detU8, detDv,
    ];

    let postedCount = 0;
    await withMockWorker({ onPost: () => { postedCount += 1; return false; } }, async (workerClient) => {
      for (const bad of invalidInputs) {
        expect(() => workerClient.parseKmz(bad as Uint8Array)).toThrow(TypeError);
        expect(() => workerClient.validateDjiCompliance(bad as Uint8Array)).toThrow(TypeError);
        expect(() => workerClient.parseGeoTiff(bad as Uint8Array)).toThrow(TypeError);
      }
      expect(postedCount).toBe(0);
    });

    const fallbackClient = new WaylineWorkerClient({ useFallback: true });
    try {
      for (const bad of invalidInputs) {
        expect(() => fallbackClient.parseKmz(bad as Uint8Array)).toThrow(TypeError);
        expect(() => fallbackClient.validateDjiCompliance(bad as Uint8Array)).toThrow(TypeError);
        expect(() => fallbackClient.parseGeoTiff(bad as Uint8Array)).toThrow(TypeError);
      }

      // Genuine SharedArrayBuffer (plain & null-proto) and DataView still work cleanly
      const kmzSab = new SharedArrayBuffer(kmzBytes.byteLength);
      new Uint8Array(kmzSab).set(kmzBytes);
      expect((await fallbackClient.parseKmz(kmzSab as unknown as ArrayBuffer)).compiled.waypoints.length).toBeGreaterThan(0);

      const kmzSabNull = new SharedArrayBuffer(kmzBytes.byteLength);
      new Uint8Array(kmzSabNull).set(kmzBytes);
      Object.setPrototypeOf(kmzSabNull, null);
      expect((await fallbackClient.validateDjiCompliance(kmzSabNull as unknown as ArrayBuffer, { strictTemplate: false })).compliant).toBe(true);
    } finally {
      fallbackClient.dispose();
    }

    // R5-C2: packCompileKmzResultToSoA handles all DataView variants, rejects detached/non-view, keeps dedicated Uint8Array zero-copy
    const base = planMission(mkMission('waypoint', 'r5_c2'));
    const empty = { ...base, waypoints: [], segments: [], actionTriggers: undefined, stats: { ...base.stats, elevationProfile: [] } };
    const mkRes = (bytes: unknown) => ({
      kmzBytes: bytes as Uint8Array, templateKml: '', waylinesWpml: '', compiled: empty,
      stats: empty.stats, safety: empty.safety,
      djiCompliance: { compliant: true, score: 100, checkedRules: 1, passedRules: 1, strictTemplate: false, issues: [], summary: 'ok' },
    });

    const dvAsU8 = new DataView(new Uint8Array(sampleBytes).buffer);
    Object.setPrototypeOf(dvAsU8, Uint8Array.prototype);

    const dvNull = new DataView(new Uint8Array(sampleBytes).buffer);
    Object.setPrototypeOf(dvNull, null);

    const padded = new Uint8Array([0xff, 0xee, ...sampleBytes, 0xdd, 0xcc]);
    const subDv = new DataView(padded.buffer, 2, 8);

    const dvPlainBuf = new Uint8Array(sampleBytes).buffer;
    const dvPlain = new DataView(dvPlainBuf);

    const shadowedDv = new DataView(new Uint8Array(sampleBytes).buffer);
    Object.defineProperties(shadowedDv, {
      buffer: { value: new ArrayBuffer(0) },
      byteOffset: { value: 99 },
      byteLength: { value: 0 },
    });

    const sabPadded = new SharedArrayBuffer(12);
    new Uint8Array(sabPadded).set([0xff, 0xee, ...sampleBytes, 0xdd, 0xcc]);
    const sabSubDv = new DataView(sabPadded, 2, 8);
    Object.setPrototypeOf(sabSubDv, null);

    const crossDv = vm.runInNewContext(`(() => { const u = new Uint8Array(${JSON.stringify(sampleBytes)}); return new DataView(u.buffer); })()`) as DataView;

    for (const view of [dvAsU8, dvNull, subDv, dvPlain, shadowedDv, sabSubDv, crossDv]) {
      const packed = packCompileKmzResultToSoA(mkRes(view));
      expect(packed.envelope.kmzBytes).toBeInstanceOf(Uint8Array);
      expect(Object.getPrototypeOf(packed.envelope.kmzBytes)).toBe(Uint8Array.prototype);
      const cloned = structuredClone(packed.envelope, { transfer: packed.transferables });
      expect(ArrayBuffer.isView(cloned.kmzBytes)).toBe(true);
      expect(Object.prototype.toString.call(cloned.kmzBytes)).toBe('[object Uint8Array]');
      expect(Array.from(cloned.kmzBytes)).toEqual(sampleBytes);
    }
    // Plain DataView was copied rather than transferring caller's buffer directly
    expect(dvPlainBuf.byteLength).toBe(sampleBytes.length);

    // Detached DataView, detached Uint8Array, and non-ArrayBufferView inputs throw TypeError
    const detKmzAb = new ArrayBuffer(8);
    const detKmzDv = new DataView(detKmzAb);
    structuredClone(detKmzAb, { transfer: [detKmzAb] });
    for (const badView of [detKmzDv, proxyDv, proxyU8, new ArrayBuffer(8), new SharedArrayBuffer(8), null, {}, 1e8, Object.create(Uint8Array.prototype)]) {
      expect(() => packCompileKmzResultToSoA(mkRes(badView))).toThrow(TypeError);
    }

    // Authentic dedicated Uint8Array still uses zero-copy fast path
    const dedicated = new Uint8Array(sampleBytes);
    const fastPacked = packCompileKmzResultToSoA(mkRes(dedicated));
    expect(fastPacked.envelope.kmzBytes).toBe(dedicated);
    expect(fastPacked.transferables[0]).toBe(dedicated.buffer);
  });

  it('R6-C1: unpackCompiledWaylineFromSoA rejects undefined/omitted slabBuffer with RangeError instead of allocating zeroed waypoints', () => {
    const m = createDefaultMission('waypoint', CENTER, 'm3e');
    const compiled = planMission(m);
    const packed = packCompiledWaylineToSoA(compiled);
    const missingSlab = { ...packed.envelope, slabBuffer: undefined as unknown as ArrayBuffer };
    expect(() => unpackCompiledWaylineFromSoA(missingSlab)).toThrow(RangeError);
    const omittedSlab = { ...packed.envelope } as Record<string, unknown>;
    delete omittedSlab.slabBuffer;
    expect(() => unpackCompiledWaylineFromSoA(omittedSlab as unknown as typeof packed.envelope)).toThrow(RangeError);

    // 0-waypoint envelope with undefined slabBuffer also throws RangeError
    const emptyCompiled = planMission({ ...m, waypoints: [] });
    const emptyPacked = packCompiledWaylineToSoA(emptyCompiled);
    expect(() => unpackCompiledWaylineFromSoA({ ...emptyPacked.envelope, slabBuffer: undefined as unknown as ArrayBuffer })).toThrow(RangeError);
  });
});
