import type {
  CameraFrustum,
  CameraSpec,
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  ComputeFrustumOptions,
  ElevationGrid,
  GeoPoint3D,
  Mission,
  ParseKmzResult,
  PlanMissionOptions,
  SafetyReport,
} from '@open-wayline/core';
import {
  WorkerCancelledError,
  type WorkerMethod,
  type WorkerRequest,
  type WorkerRequestMap,
  type WorkerResponse,
  type WorkerResultMap,
} from './protocol.js';
import { executeWorkerTask } from './worker.js';

export interface WaylineWorkerClientOptions {
  /** Custom worker constructor (useful for bundler-specific worker URLs) */
  workerFactory?: () => Worker;
  /** Force synchronous/microtask in-thread execution (ideal for SSR/Node/tests) */
  useFallback?: boolean;
}

export interface RequestCallOptions {
  /**
   * Latest-Wins channel key. When a new call arrives on the same channel,
   * any in-flight call on that channel is cancelled immediately with WorkerCancelledError.
   * Pass `null` to disable cancellation for this call.
   */
  channel?: string | null;
}

interface PendingEntry {
  id: number;
  channel: string | null;
  cancelled: boolean;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

function toDedicatedArrayBuffer(input: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (input instanceof ArrayBuffer) {
    return input.slice(0);
  }
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy.buffer;
}

/**
 * Typed client for OpenWayline Web Worker computation with:
 * - Latest-Wins cancellation per operation channel (prevents slider/drag lag)
 * - Transferable ArrayBuffer zero-copy binary transport for KMZ and GeoTIFF
 * - Automatic graceful fallback to in-thread execution when Web Workers are unavailable
 */
export class WaylineWorkerClient {
  private worker: Worker | null = null;
  private usingWorker = false;
  private disposed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();
  private readonly latestByChannel = new Map<string, number>();

  constructor(options?: WaylineWorkerClientOptions) {
    if (!options?.useFallback && typeof Worker !== 'undefined') {
      try {
        this.worker = options?.workerFactory
          ? options.workerFactory()
          : new Worker(new URL('./worker.js', import.meta.url), {
              type: 'module',
            });
        this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
          this.handleWorkerMessage(event.data);
        };
        this.worker.onerror = () => {
          // If the worker fails to load (e.g. bundler/CSP quirk), fall back gracefully
          this.fallbackToInThread();
        };
        this.usingWorker = true;
      } catch {
        this.worker = null;
        this.usingWorker = false;
      }
    }
  }

  get isUsingWebWorker(): boolean {
    return this.usingWorker && this.worker !== null;
  }

  private fallbackToInThread(): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore termination errors
      }
      this.worker = null;
    }
    this.usingWorker = false;
  }

  private handleWorkerMessage(msg: WorkerResponse): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (entry.channel && this.latestByChannel.get(entry.channel) === msg.id) {
      this.latestByChannel.delete(entry.channel);
    }
    if (entry.cancelled) return;
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      entry.reject(new Error(msg.error));
    }
  }

  private call<M extends WorkerMethod>(
    method: M,
    payload: WorkerRequestMap[M],
    channel: string | null,
    transferables: Transferable[] = [],
  ): Promise<WorkerResultMap[M]> {
    if (this.disposed) {
      return Promise.reject(new Error('WaylineWorkerClient has been disposed'));
    }

    const id = this.nextId++;

    // Latest-Wins cancellation: supersede any pending call on the same channel
    if (channel !== null) {
      const prevId = this.latestByChannel.get(channel);
      if (prevId !== undefined) {
        const prevEntry = this.pending.get(prevId);
        if (prevEntry) {
          prevEntry.cancelled = true;
          this.pending.delete(prevId);
          prevEntry.reject(new WorkerCancelledError(prevId, channel));
        }
      }
      this.latestByChannel.set(channel, id);
    }

    return new Promise<WorkerResultMap[M]>((resolve, reject) => {
      const entry: PendingEntry = {
        id,
        channel,
        cancelled: false,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      this.pending.set(id, entry);

      if (this.usingWorker && this.worker) {
        const req: WorkerRequest<M> = { id, method, payload };
        try {
          this.worker.postMessage(req, transferables);
        } catch {
          // If postMessage fails (e.g. non-clonable proxy), fall back to in-thread
          this.runInThread(entry, method, payload);
        }
      } else {
        this.runInThread(entry, method, payload);
      }
    });
  }

  private runInThread<M extends WorkerMethod>(
    entry: PendingEntry,
    method: M,
    payload: WorkerRequestMap[M],
  ): void {
    // Schedule via microtask so rapid synchronous bursts cancel superseded calls before computing
    Promise.resolve().then(async () => {
      if (entry.cancelled || this.disposed) {
        this.pending.delete(entry.id);
        return;
      }
      try {
        const { result } = await executeWorkerTask(method, payload);
        if (entry.cancelled || this.disposed) return;
        this.pending.delete(entry.id);
        if (entry.channel && this.latestByChannel.get(entry.channel) === entry.id) {
          this.latestByChannel.delete(entry.channel);
        }
        entry.resolve(result);
      } catch (err) {
        if (entry.cancelled || this.disposed) return;
        this.pending.delete(entry.id);
        if (entry.channel && this.latestByChannel.get(entry.channel) === entry.id) {
          this.latestByChannel.delete(entry.channel);
        }
        entry.reject(err);
      }
    });
  }

  plan(
    mission: Mission,
    options?: PlanMissionOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompiledWayline> {
    const channel = callOptions?.channel === undefined ? 'plan' : callOptions.channel;
    return this.call('plan', { mission, options }, channel);
  }

  compileKmz(
    mission: Mission,
    options?: CompileKmzOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompileKmzResult> {
    const channel =
      callOptions?.channel === undefined ? 'compileKmz' : callOptions.channel;
    return this.call('compileKmz', { mission, options }, channel);
  }

  parseKmz(
    kmzBytes: Uint8Array | ArrayBuffer,
    callOptions?: RequestCallOptions,
  ): Promise<ParseKmzResult> {
    const channel = callOptions?.channel === undefined ? null : callOptions.channel;
    const kmzBuffer = toDedicatedArrayBuffer(kmzBytes);
    return this.call('parseKmz', { kmzBuffer }, channel, [kmzBuffer]);
  }

  validate(
    mission: Mission,
    options?: PlanMissionOptions,
    callOptions?: RequestCallOptions,
  ): Promise<SafetyReport> {
    const channel =
      callOptions?.channel === undefined ? 'validate' : callOptions.channel;
    return this.call('validate', { mission, options }, channel);
  }

  computeFrustum(
    origin: GeoPoint3D,
    yawDeg: number,
    pitchDeg: number,
    camera: CameraSpec,
    options?: ComputeFrustumOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CameraFrustum> {
    const channel =
      callOptions?.channel === undefined ? 'computeFrustum' : callOptions.channel;
    return this.call(
      'computeFrustum',
      { origin, yawDeg, pitchDeg, camera, options },
      channel,
    );
  }

  parseGeoTiff(
    input: Uint8Array | ArrayBuffer,
    sourceName?: string,
    callOptions?: RequestCallOptions,
  ): Promise<ElevationGrid> {
    const channel = callOptions?.channel === undefined ? null : callOptions.channel;
    const buffer = toDedicatedArrayBuffer(input);
    return this.call('parseGeoTiff', { buffer, sourceName }, channel, [buffer]);
  }

  /** Cancels all in-flight operations on a given channel (or all channels if omitted). */
  cancel(channel?: string): void {
    for (const [id, entry] of this.pending.entries()) {
      if (channel === undefined || entry.channel === channel) {
        entry.cancelled = true;
        this.pending.delete(id);
        entry.reject(new WorkerCancelledError(id, entry.channel ?? 'all'));
      }
    }
    if (channel === undefined) {
      this.latestByChannel.clear();
    } else {
      this.latestByChannel.delete(channel);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.usingWorker = false;
  }
}
