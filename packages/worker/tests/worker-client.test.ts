import {
  createDefaultMission,
  createSyntheticDemGrid,
  encodeRawGeoTiffDem,
  getDroneProfile,
} from '@open-wayline/core';
import { describe, expect, it } from 'vitest';
import {
  WaylineWorkerClient,
  WorkerCancelledError,
  executeWorkerTask,
  isWorkerCancelledError,
  type WorkerRequest,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

describe('WaylineWorkerClient (Fallback & Latest-Wins Cancellation)', () => {
  it('plans, compiles KMZ, parses KMZ, validates, computes frustum, and parses GeoTIFF', async () => {
    const client = new WaylineWorkerClient({ useFallback: true });
    expect(client.isUsingWebWorker).toBe(false);

    const mission = createDefaultMission('mapping2d', CENTER);
    const compiled = await client.plan(mission);
    expect(compiled.waypoints.length).toBeGreaterThan(2);

    const kmzRes = await client.compileKmz(mission);
    expect(kmzRes.kmzBytes.byteLength).toBeGreaterThan(200);

    const parsed = await client.parseKmz(kmzRes.kmzBytes);
    expect(parsed.mission.type).toBe('mapping2d');
    expect(parsed.compiled.waypoints.length).toBe(compiled.waypoints.length);

    const safety = await client.validate(mission);
    expect(safety.passed).toBe(true);

    const djiReport = await client.validateDjiCompliance(kmzRes.kmzBytes, {
      strictTemplate: false,
    });
    expect(djiReport.compliant).toBe(true);
    expect(djiReport.score).toBe(100);

    const strictKmz = await client.compileKmz(mission, { djiStrictMode: true });
    const strictReport = await client.validateDjiCompliance(strictKmz.kmzBytes, {
      strictTemplate: true,
    });
    expect(strictReport.compliant).toBe(true);
    expect(strictReport.checkedRules).toBe(19);
    expect(strictReport.passedRules).toBe(19);

    const frustum = await client.computeFrustum(
      { lng: CENTER.lng, lat: CENTER.lat, alt: 80 },
      0,
      -90,
      getDroneProfile('m3e').camera,
    );
    expect(frustum.groundFootprint).toHaveLength(4);

    const demBytes = encodeRawGeoTiffDem(createSyntheticDemGrid(CENTER, { resolution: 8 }));
    const grid = await client.parseGeoTiff(demBytes, 'worker-dem.tif');
    expect(grid.width).toBe(8);
    expect(grid.height).toBe(8);

    client.dispose();
  });

  it('enforces Latest-Wins cancellation on rapid bursts sharing the same channel', async () => {
    const client = new WaylineWorkerClient({ useFallback: true });
    const m1 = createDefaultMission('mapping2d', CENTER);
    m1.id = 'm1';
    const m2 = createDefaultMission('mapping2d', CENTER);
    m2.id = 'm2';
    const m3 = createDefaultMission('mapping2d', CENTER);
    m3.id = 'm3';

    const p1 = client.plan(m1);
    const p2 = client.plan(m2);
    const p3 = client.plan(m3);

    const results = await Promise.allSettled([p1, p2, p3]);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect(results[2].status).toBe('fulfilled');

    if (results[0].status === 'rejected') {
      expect(results[0].reason).toBeInstanceOf(WorkerCancelledError);
      expect(isWorkerCancelledError(results[0].reason)).toBe(true);
    }
    if (results[2].status === 'fulfilled') {
      expect(results[2].value.missionId).toBe('m3');
    }

    client.dispose();
  });

  it('allows concurrent calls when channel is null and transfers ArrayBuffers with a mock Worker', async () => {
    const transferredLog: Transferable[][] = [];

    class MockWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      terminated = false;

      postMessage(data: WorkerRequest, transfer?: Transferable[]) {
        transferredLog.push(transfer ?? []);
        // Simulate async worker response
        setTimeout(async () => {
          if (this.terminated) return;
          const { result } = await executeWorkerTask(data.method, data.payload);
          this.onmessage?.({
            data: { id: data.id, ok: true, result },
          } as MessageEvent);
        }, 5);
      }

      terminate() {
        this.terminated = true;
      }
    }

    // Temporarily define global Worker so constructor uses our mock
    const origWorker = globalThis.Worker;
    (globalThis as unknown as { Worker: unknown }).Worker = MockWorker;
    try {
      const client = new WaylineWorkerClient({
        workerFactory: () => new MockWorker() as unknown as Worker,
      });
      expect(client.isUsingWebWorker).toBe(true);

      const m1 = createDefaultMission('waypoint', CENTER);
      m1.id = 'concurrent_1';
      const m2 = createDefaultMission('facade', CENTER);
      m2.id = 'concurrent_2';

      const [r1, r2] = await Promise.all([
        client.plan(m1, undefined, { channel: null }),
        client.plan(m2, undefined, { channel: null }),
      ]);
      expect(r1.missionId).toBe('concurrent_1');
      expect(r2.missionId).toBe('concurrent_2');

      const kmz = await client.compileKmz(m1);
      const parsed = await client.parseKmz(kmz.kmzBytes);
      expect(parsed.mission.id).toBe('concurrent_1');
      // Verify parseKmz transferred an ArrayBuffer
      expect(transferredLog.some((t) => t.length === 1 && t[0] instanceof ArrayBuffer)).toBe(
        true,
      );

      client.dispose();
      await expect(client.plan(m1)).rejects.toThrow(/disposed/);
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
    }
  });

  it('C-09 & C-14: recovers in-flight promises on worker.onerror, survives malformed messages & throwing terminate, and microtask-coalesces 50-call bursts', async () => {
    let postCount = 0;
    let activeWorker: CrashableMockWorker | null = null;

    class CrashableMockWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: Event) => void) | null = null;
      throwOnTerminate = false;

      constructor() {
        activeWorker = this;
      }

      postMessage(data: WorkerRequest) {
        postCount++;
        setTimeout(async () => {
          const { result } = await executeWorkerTask(data.method, data.payload);
          this.onmessage?.({
            data: { id: data.id, ok: true, result },
          } as MessageEvent);
        }, 5);
      }

      terminate() {
        if (this.throwOnTerminate) {
          throw new Error('terminate boom');
        }
      }
    }

    const origWorker = globalThis.Worker;
    (globalThis as unknown as { Worker: unknown }).Worker = CrashableMockWorker;
    try {
      // 1. 50-call synchronous burst coalesces into ONLY 1 Worker postMessage (C-14)
      const burstClient = new WaylineWorkerClient({
        workerFactory: () => new CrashableMockWorker() as unknown as Worker,
      });
      const promises = Array.from({ length: 50 }, (_, i) => {
        const m = createDefaultMission('waypoint', CENTER);
        m.id = `burst_${i}`;
        return burstClient.plan(m);
      });
      const settled = await Promise.allSettled(promises);
      expect(postCount).toBe(1);
      expect(settled.slice(0, 49).every((r) => r.status === 'rejected')).toBe(true);
      expect(settled[49].status).toBe('fulfilled');
      if (settled[49].status === 'fulfilled') {
        expect(settled[49].value.missionId).toBe('burst_49');
      }

      // 2. Malformed/null worker messages never throw uncaught TypeError (C-09)
      expect(() => activeWorker!.onmessage?.({ data: null } as MessageEvent)).not.toThrow();
      expect(() => activeWorker!.onmessage?.({ data: {} } as MessageEvent)).not.toThrow();

      // 3. dispose() survives throwing worker.terminate() and clears state (C-09)
      activeWorker!.throwOnTerminate = true;
      expect(() => burstClient.dispose()).not.toThrow();
      expect(burstClient.isUsingWebWorker).toBe(false);

      // 4. worker.onerror mid-flight replays cleanly in-thread instead of hanging forever (C-09)
      class HangingCrashWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: Event) => void) | null = null;
        postMessage() {
          // Simulate worker crash right after receiving message
          setTimeout(() => {
            this.onerror?.(new Event('error'));
          }, 2);
        }
        terminate() {}
      }
      const crashClient = new WaylineWorkerClient({
        workerFactory: () => new HangingCrashWorker() as unknown as Worker,
      });
      const mCrash = createDefaultMission('waypoint', CENTER);
      mCrash.id = 'recovered_after_crash';
      const recovered = await crashClient.plan(mCrash);
      expect(recovered.missionId).toBe('recovered_after_crash');
      expect(crashClient.isUsingWebWorker).toBe(false);
      crashClient.dispose();
    } finally {
      (globalThis as unknown as { Worker: unknown }).Worker = origWorker;
    }
  });
});
