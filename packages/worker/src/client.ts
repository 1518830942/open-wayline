import type {
  CameraFrustum,
  CameraSpec,
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  ComputeFrustumOptions,
  DjiComplianceOptions,
  DjiComplianceReport,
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

interface PendingEntry<M extends WorkerMethod = WorkerMethod> {
  id: number;
  channel: string | null;
  method: M;
  payload: WorkerRequestMap[M];
  cancelled: boolean;
  dispatchedInThread: boolean;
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
 * - Latest-Wins cancellation per operation channel + microtask coalescing (prevents burst queue waste)
 * - Transferable ArrayBuffer zero-copy binary transport for KMZ and GeoTIFF
 * - Automatic graceful fallback (and in-flight replay) when Web Workers fail or are unavailable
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
          this.handleWorkerMessage(event?.data);
        };
        this.worker.onerror = () => {
          // Worker crashed or failed to boot: gracefully switch to in-thread and replay in-flight work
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
      } finally {
        this.worker = null;
      }
    }
    this.usingWorker = false;

    if (this.disposed) return;

    // Replay all non-cancelled in-flight requests in-thread so promises never hang or leak (C-09)
    const inflight = Array.from(this.pending.values());
    for (const entry of inflight) {
      if (entry.cancelled) {
        this.cleanupEntry(entry);
        continue;
      }
      if (!entry.dispatchedInThread) {
        this.runInThread(entry);
      }
    }
  }

  private cleanupEntry(entry: PendingEntry): void {
    this.pending.delete(entry.id);
    if (entry.channel && this.latestByChannel.get(entry.channel) === entry.id) {
      this.latestByChannel.delete(entry.channel);
    }
  }

  private handleWorkerMessage(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const response = msg as Partial<WorkerResponse>;
    if (typeof response.id !== 'number') return;

    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.cleanupEntry(entry);
    if (entry.cancelled || this.disposed) return;

    if (response.ok === true) {
      entry.resolve(response.result);
    } else {
      const errMsg =
        typeof (response as { error?: unknown }).error === 'string'
          ? (response as { error: string }).error
          : 'Worker returned malformed error response';
      entry.reject(new Error(errMsg));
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
      const entry: PendingEntry<M> = {
        id,
        channel,
        method,
        payload,
        cancelled: false,
        dispatchedInThread: false,
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      this.pending.set(id, entry as PendingEntry);

      if (this.usingWorker && this.worker) {
        const dispatchToWorker = () => {
          if (entry.cancelled || this.disposed) {
            this.cleanupEntry(entry as PendingEntry);
            return;
          }
          if (!this.usingWorker || !this.worker) {
            if (!entry.dispatchedInThread) {
              this.runInThread(entry as PendingEntry);
            }
            return;
          }
          const req: WorkerRequest<M> = { id, method, payload };
          try {
            this.worker.postMessage(req, transferables);
          } catch {
            // Non-clonable proxy or detached buffer: fall back cleanly in-thread
            if (!entry.dispatchedInThread) {
              this.runInThread(entry as PendingEntry);
            }
          }
        };

        // Microtask-coalesce Latest-Wins channels so rapid synchronous bursts post only the latest request (C-14)
        if (channel !== null) {
          Promise.resolve().then(dispatchToWorker);
        } else {
          dispatchToWorker();
        }
      } else {
        this.runInThread(entry as PendingEntry);
      }
    });
  }

  private runInThread(entry: PendingEntry): void {
    entry.dispatchedInThread = true;
    // Schedule via microtask so rapid synchronous bursts cancel superseded calls before computing
    Promise.resolve().then(async () => {
      if (entry.cancelled || this.disposed) {
        this.cleanupEntry(entry);
        return;
      }
      try {
        const { result } = await executeWorkerTask(entry.method, entry.payload);
        if (entry.cancelled || this.disposed) {
          this.cleanupEntry(entry);
          return;
        }
        this.cleanupEntry(entry);
        entry.resolve(result);
      } catch (err) {
        if (entry.cancelled || this.disposed) {
          this.cleanupEntry(entry);
          return;
        }
        this.cleanupEntry(entry);
        entry.reject(err);
      }
    });
  }

  plan(
    mission: Mission,
    options?: PlanMissionOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompiledWayline> {
    const channel =
      callOptions?.channel === undefined ? 'plan' : callOptions.channel;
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
    const channel =
      callOptions?.channel === undefined ? null : callOptions.channel;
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

  validateDjiCompliance(
    kmzBytes: Uint8Array | ArrayBuffer,
    options?: DjiComplianceOptions,
    callOptions?: RequestCallOptions,
  ): Promise<DjiComplianceReport> {
    const channel = callOptions?.channel === undefined ? null : callOptions.channel;
    const kmzBuffer = toDedicatedArrayBuffer(kmzBytes);
    return this.call('validateDjiCompliance', { kmzBuffer, options }, channel, [
      kmzBuffer,
    ]);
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
      callOptions?.channel === undefined
        ? 'computeFrustum'
        : callOptions.channel;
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
    const channel =
      callOptions?.channel === undefined ? null : callOptions.channel;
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
      try {
        this.worker.terminate();
      } catch {
        // ignore termination errors so cleanup always finishes (C-09)
      } finally {
        this.worker = null;
        this.usingWorker = false;
      }
    } else {
      this.usingWorker = false;
    }
  }
}
