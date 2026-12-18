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
  type WorkerContextPayload,
  type WorkerMethod,
  type WorkerRequest,
  type WorkerRequestMap,
  type WorkerResponse,
  type WorkerResultMap,
} from './protocol.js';
import {
  isPackedCompileKmzEnvelope,
  isPackedCompiledWaylineEnvelope,
  unpackCompileKmzResultFromSoA,
  unpackCompiledWaylineFromSoA,
} from './soaCodec.js';

type ExecuteWorkerTaskFn = typeof import('./executor.js').executeWorkerTask;
let lazyExecuteTaskPromise: Promise<ExecuteWorkerTaskFn> | null = null;

function getExecuteWorkerTask(): Promise<ExecuteWorkerTaskFn> {
  if (!lazyExecuteTaskPromise) {
    lazyExecuteTaskPromise = import('./executor.js').then((mod) => mod.executeWorkerTask);
  }
  return lazyExecuteTaskPromise;
}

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
  /**
   * When true, instructs the Worker to merge any DEM/NFZ previously stored via `setContext()`
   * so large `Float32Array` DEM grids do not need to be structured-cloned on every slider tick.
   */
  useCachedContext?: boolean;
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

let nextGlobalContextRevision = 0;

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
  /** Tracks at most 1 currently executing Worker message ID per channel (prevents Worker queue pileup). */
  private readonly inFlightByChannel = new Map<string, number>();
  private readonly inFlightIdToChannel = new Map<number, string>();
  /** Holds at most 1 newest deferred dispatch callback per channel while the Worker is busy on that channel. */
  private readonly queuedDispatchByChannel = new Map<string, () => void>();
  private contextRevision = 0;
  private hasCachedContext = false;
  private lastContext: WorkerContextPayload = {};
  private stagedContextUpdate: WorkerContextPayload | null = null;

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
    this.inFlightByChannel.clear();
    this.inFlightIdToChannel.clear();
    this.queuedDispatchByChannel.clear();

    if (this.disposed) return;

    if (this.hasCachedContext) {
      const snapshot = { ...this.lastContext };
      void getExecuteWorkerTask().then((exec) => exec('setContext', snapshot)).catch(() => {});
    }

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

    // Release per-channel single-in-flight gate and immediately flush the single newest queued request (if any)
    const finishedChannel = this.inFlightIdToChannel.get(response.id);
    if (finishedChannel !== undefined) {
      this.inFlightIdToChannel.delete(response.id);
      if (this.inFlightByChannel.get(finishedChannel) === response.id) {
        this.inFlightByChannel.delete(finishedChannel);
      }
      const queuedNext = this.queuedDispatchByChannel.get(finishedChannel);
      if (queuedNext && !this.disposed && this.usingWorker && this.worker) {
        this.queuedDispatchByChannel.delete(finishedChannel);
        queuedNext();
      }
    }

    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.cleanupEntry(entry);
    if (entry.cancelled || this.disposed) return;

    if (response.ok === true) {
      const rawRes = response.result as unknown;
      if (isPackedCompiledWaylineEnvelope(rawRes)) {
        entry.resolve(unpackCompiledWaylineFromSoA(rawRes));
      } else if (isPackedCompileKmzEnvelope(rawRes)) {
        entry.resolve(unpackCompileKmzResultFromSoA(rawRes));
      } else {
        entry.resolve(rawRes);
      }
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
        const postNow = () => {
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
          if (channel !== null) {
            this.inFlightByChannel.set(channel, id);
            this.inFlightIdToChannel.set(id, channel);
          }
          let finalPayload = payload;
          let attachedContextUpdate = false;
          if (
            this.stagedContextUpdate &&
            (method === 'plan' || method === 'compileKmz' || method === 'validate') &&
            (payload as { useCachedContext?: boolean }).useCachedContext
          ) {
            finalPayload = {
              ...(payload as object),
              contextUpdate: this.stagedContextUpdate,
            } as WorkerRequestMap[M];
            attachedContextUpdate = true;
          }
          const req: WorkerRequest<M> = { id, method, payload: finalPayload };
          try {
            this.worker.postMessage(req, transferables);
            if (attachedContextUpdate) {
              this.stagedContextUpdate = null;
            }
          } catch {
            if (channel !== null) {
              this.inFlightByChannel.delete(channel);
              this.inFlightIdToChannel.delete(id);
            }
            // Non-clonable proxy or detached buffer: fall back cleanly in-thread while
            // keeping stagedContextUpdate intact for future Worker posts
            if (!entry.dispatchedInThread) {
              this.runInThread(entry as PendingEntry);
            }
            if (channel !== null) {
              const queued = this.queuedDispatchByChannel.get(channel);
              if (queued) {
                this.queuedDispatchByChannel.delete(channel);
                queued();
              }
            }
          }
        };

        const scheduleDispatch = () => {
          if (entry.cancelled || this.disposed) {
            this.cleanupEntry(entry as PendingEntry);
            return;
          }
          if (channel !== null && this.inFlightByChannel.has(channel)) {
            // Worker is currently busy on this channel: hold newest request on main thread (zero queue pileup!)
            this.queuedDispatchByChannel.set(channel, postNow);
            return;
          }
          postNow();
        };

        // Microtask-coalesce Latest-Wins channels so rapid synchronous bursts post only the latest request (C-14)
        if (channel !== null) {
          Promise.resolve().then(scheduleDispatch);
        } else {
          postNow();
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
        const executeTask = await getExecuteWorkerTask();
        if (entry.cancelled || this.disposed) {
          this.cleanupEntry(entry);
          return;
        }
        let finalPayload = entry.payload;
        if (
          this.hasCachedContext &&
          (entry.method === 'plan' ||
            entry.method === 'compileKmz' ||
            entry.method === 'validate') &&
          (entry.payload as { useCachedContext?: boolean }).useCachedContext
        ) {
          const rev = ++nextGlobalContextRevision;
          this.contextRevision = rev;
          finalPayload = {
            ...(entry.payload as object),
            contextUpdate: {
              elevationGrid: this.lastContext.elevationGrid,
              noFlyZones: this.lastContext.noFlyZones,
              revision: rev,
            },
          } as typeof entry.payload;
          if (!this.usingWorker) {
            this.stagedContextUpdate = null;
          }
        }
        const { result } = await executeTask(entry.method, finalPayload);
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

  /**
   * Stages DEM / NFZ context updates to piggyback inline onto the next outgoing
   * `plan` / `compileKmz` / `validate` request with `{ useCachedContext: true }`.
   * Eliminates both extra `setContext` RPC round-trips and repeated DEM structured clones!
   */
  stageContext(context: WorkerContextPayload): number {
    const revision =
      typeof context.revision === 'number'
        ? Math.max(context.revision, ++nextGlobalContextRevision)
        : ++nextGlobalContextRevision;
    if (revision >= this.contextRevision) {
      this.contextRevision = revision;
    }
    this.hasCachedContext = true;
    if ('elevationGrid' in context) {
      this.lastContext.elevationGrid = context.elevationGrid;
    }
    if ('noFlyZones' in context) {
      this.lastContext.noFlyZones = context.noFlyZones;
    }
    this.lastContext.revision = revision;
    this.stagedContextUpdate = {
      ...(this.stagedContextUpdate ?? {}),
      ...context,
      revision,
    };
    return revision;
  }

  setContext(
    context: WorkerContextPayload,
    callOptions?: RequestCallOptions,
  ): Promise<{ cachedDem: boolean; cachedNfzCount: number; revision: number }> {
    const revision = this.stageContext(context);
    this.stagedContextUpdate = null;
    const payload: WorkerContextPayload = { ...context, revision };
    const channel = callOptions?.channel === undefined ? null : callOptions.channel;
    return this.call('setContext', payload, channel);
  }

  plan(
    mission: Mission,
    options?: PlanMissionOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompiledWayline> {
    const channel =
      callOptions?.channel === undefined ? 'plan' : callOptions.channel;
    return this.call(
      'plan',
      {
        mission,
        options,
        ...(callOptions?.useCachedContext ? { useCachedContext: true } : {}),
      },
      channel,
    );
  }

  planMission(
    mission: Mission,
    options?: PlanMissionOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompiledWayline> {
    return this.plan(mission, options, callOptions);
  }

  compileKmz(
    mission: Mission,
    options?: CompileKmzOptions,
    callOptions?: RequestCallOptions,
  ): Promise<CompileKmzResult> {
    const channel =
      callOptions?.channel === undefined ? 'compileKmz' : callOptions.channel;
    return this.call(
      'compileKmz',
      {
        mission,
        options,
        ...(callOptions?.useCachedContext ? { useCachedContext: true } : {}),
      },
      channel,
    );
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
    return this.call(
      'validate',
      {
        mission,
        options,
        ...(callOptions?.useCachedContext ? { useCachedContext: true } : {}),
      },
      channel,
    );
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
      this.queuedDispatchByChannel.clear();
    } else {
      this.latestByChannel.delete(channel);
      this.queuedDispatchByChannel.delete(channel);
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
    this.inFlightByChannel.clear();
    this.inFlightIdToChannel.clear();
    this.queuedDispatchByChannel.clear();
  }
}
