import type {
  CameraSpec, CompileKmzOptions, ComputeFrustumOptions, DjiComplianceOptions,
  GeoPoint3D, Mission, PlanMissionOptions,
} from '@open-wayline/core';
import {
  WorkerCancelledError, type WorkerContextPayload, type WorkerMethod,
  type WorkerRequest, type WorkerRequestMap, type WorkerResponse, type WorkerResultMap,
} from './protocol.js';
import {
  isPackedCompileKmzEnvelope, isPackedCompiledWaylineEnvelope,
  unpackCompileKmzResultFromSoA, unpackCompiledWaylineFromSoA,
} from './soaCodec.js';

type ExecuteWorkerTaskFn = typeof import('./executor.js').executeWorkerTask;
let lazyExecuteTaskPromise: Promise<ExecuteWorkerTaskFn> | null = null;
const getExecuteWorkerTask = (): Promise<ExecuteWorkerTaskFn> =>
  (lazyExecuteTaskPromise ??= import('./executor.js').then((m) => m.executeWorkerTask));

export interface WaylineWorkerClientOptions { workerFactory?: () => Worker; useFallback?: boolean; }
export interface RequestCallOptions { channel?: string | null; useCachedContext?: boolean; }

interface PendingEntry<M extends WorkerMethod = WorkerMethod> {
  id: number; channel: string | null; method: M; payload: WorkerRequestMap[M];
  cancelled: boolean; dispatchedInThread: boolean;
  resolve: (value: unknown) => void; reject: (reason?: unknown) => void;
}
interface ChannelState { latestId?: number; inFlightId?: number; queued?: () => void; }

let nextGlobalContextRevision = 0;

const toDedicatedArrayBuffer = (input: Uint8Array | ArrayBuffer): ArrayBuffer =>
  input instanceof ArrayBuffer ? input.slice(0) : new Uint8Array(input).buffer;

const wantsCachedContext = (m: WorkerMethod, payload: unknown): boolean =>
  (m === 'plan' || m === 'compileKmz' || m === 'validate') && Boolean((payload as { useCachedContext?: boolean }).useCachedContext);

const resolveChannel = (opts: RequestCallOptions | undefined, fallback: string | null): string | null =>
  opts?.channel === undefined ? fallback : opts.channel;

/**
 * Typed client for OpenWayline Web Worker computation with Latest-Wins cancellation,
 * microtask coalescing, Transferable zero-copy transport, and automatic in-thread fallback.
 */
export class WaylineWorkerClient {
  private worker: Worker | null = null;
  private usingWorker = false;
  private disposed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();
  private readonly channels = new Map<string, ChannelState>();
  private readonly inFlightChannel = new Map<number, string>();
  private hasCachedContext = false;
  private lastContext: WorkerContextPayload = {};
  private stagedContextUpdate: WorkerContextPayload | null = null;

  constructor(options?: WaylineWorkerClientOptions) {
    if (!options?.useFallback && typeof Worker !== 'undefined') {
      try {
        this.worker = options?.workerFactory
          ? options.workerFactory()
          : new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handleWorkerMessage(e?.data);
        this.worker.onerror = () => this.fallbackToInThread();
        this.usingWorker = true;
      } catch {
        this.worker = null;
        this.usingWorker = false;
      }
    }
  }

  get isUsingWebWorker(): boolean { return this.usingWorker && this.worker !== null; }

  private channelState(ch: string): ChannelState {
    let st = this.channels.get(ch);
    if (!st) { st = {}; this.channels.set(ch, st); }
    return st;
  }

  private pruneChannel(ch: string): void {
    const st = this.channels.get(ch);
    if (st && st.latestId === undefined && st.inFlightId === undefined && st.queued === undefined) {
      this.channels.delete(ch);
    }
  }

  private terminateWorker(): void {
    if (this.worker) {
      try { this.worker.terminate(); } catch { /* ignore */ } finally { this.worker = null; }
    }
    this.usingWorker = false;
    this.inFlightChannel.clear();
    for (const [ch, st] of this.channels) {
      st.inFlightId = undefined;
      st.queued = undefined;
      if (st.latestId === undefined) this.channels.delete(ch);
    }
  }

  private fallbackToInThread(): void {
    this.terminateWorker();
    if (this.disposed) return;
    if (this.hasCachedContext) {
      const snapshot = { ...this.lastContext };
      void getExecuteWorkerTask().then((exec) => exec('setContext', snapshot)).catch(() => {});
    }
    for (const entry of Array.from(this.pending.values())) {
      if (entry.cancelled) this.cleanupEntry(entry);
      else if (!entry.dispatchedInThread) this.runInThread(entry);
    }
  }

  private cleanupEntry(entry: PendingEntry): void {
    this.pending.delete(entry.id);
    if (entry.channel) {
      const st = this.channels.get(entry.channel);
      if (st?.latestId === entry.id) st.latestId = undefined;
      this.pruneChannel(entry.channel);
    }
  }

  private cancelEntry(entry: PendingEntry, reasonChannel: string): void {
    entry.cancelled = true;
    this.pending.delete(entry.id);
    entry.reject(new WorkerCancelledError(entry.id, reasonChannel));
  }

  private flushChannel(ch: string): void {
    const st = this.channels.get(ch);
    if (st?.queued && !this.disposed && this.usingWorker && this.worker) {
      const next = st.queued;
      st.queued = undefined;
      next();
    }
    this.pruneChannel(ch);
  }

  private releaseInFlight(id: number, flush: boolean): void {
    const ch = this.inFlightChannel.get(id);
    if (ch === undefined) return;
    this.inFlightChannel.delete(id);
    const st = this.channels.get(ch);
    if (st?.inFlightId === id) st.inFlightId = undefined;
    if (flush) this.flushChannel(ch);
    else this.pruneChannel(ch);
  }

  private withContext<M extends WorkerMethod>(entry: PendingEntry<M>, forWorker: boolean): { payload: WorkerRequestMap[M]; attached: boolean } {
    if (!wantsCachedContext(entry.method, entry.payload)) return { payload: entry.payload, attached: false };
    if (forWorker) {
      if (!this.stagedContextUpdate) return { payload: entry.payload, attached: false };
      return { payload: { ...(entry.payload as object), contextUpdate: this.stagedContextUpdate } as WorkerRequestMap[M], attached: true };
    }
    if (!this.hasCachedContext) return { payload: entry.payload, attached: false };
    const revision = ++nextGlobalContextRevision;
    if (!this.usingWorker) this.stagedContextUpdate = null;
    return {
      payload: {
        ...(entry.payload as object),
        contextUpdate: { elevationGrid: this.lastContext.elevationGrid, noFlyZones: this.lastContext.noFlyZones, revision },
      } as WorkerRequestMap[M],
      attached: true,
    };
  }

  private handleWorkerMessage(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const response = msg as Partial<WorkerResponse>;
    if (typeof response.id !== 'number') return;
    this.releaseInFlight(response.id, true);

    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.cleanupEntry(entry);
    if (entry.cancelled || this.disposed) return;

    if (response.ok === true) {
      const raw = response.result as unknown;
      entry.resolve(
        isPackedCompiledWaylineEnvelope(raw) ? unpackCompiledWaylineFromSoA(raw)
          : isPackedCompileKmzEnvelope(raw) ? unpackCompileKmzResultFromSoA(raw) : raw,
      );
    } else {
      const err = (response as { error?: unknown }).error;
      entry.reject(new Error(typeof err === 'string' ? err : 'Worker returned malformed error response'));
    }
  }

  private postToWorker<M extends WorkerMethod>(entry: PendingEntry<M>, transferables: Transferable[]): void {
    if (entry.cancelled || this.disposed) return this.cleanupEntry(entry as PendingEntry);
    if (!this.usingWorker || !this.worker) {
      if (!entry.dispatchedInThread) this.runInThread(entry as PendingEntry);
      return;
    }
    const { id, method, channel } = entry;
    if (channel !== null) {
      this.channelState(channel).inFlightId = id;
      this.inFlightChannel.set(id, channel);
    }
    const { payload, attached } = this.withContext(entry, true);
    try {
      const req: WorkerRequest<M> = { id, method, payload };
      this.worker.postMessage(req, transferables);
      if (attached) this.stagedContextUpdate = null;
    } catch {
      this.releaseInFlight(id, false);
      // Transient DataCloneError / proxy: replay in-thread while keeping stagedContextUpdate intact
      if (!entry.dispatchedInThread) this.runInThread(entry as PendingEntry);
      if (channel !== null) this.flushChannel(channel);
    }
  }

  private call<M extends WorkerMethod>(
    method: M, payload: WorkerRequestMap[M], channel: string | null, transferables: Transferable[] = [],
  ): Promise<WorkerResultMap[M]> {
    if (this.disposed) return Promise.reject(new Error('WaylineWorkerClient has been disposed'));
    const id = this.nextId++;
    if (channel !== null) {
      const st = this.channelState(channel);
      if (st.latestId !== undefined) {
        const prev = this.pending.get(st.latestId);
        if (prev) this.cancelEntry(prev, channel);
      }
      st.latestId = id;
    }

    return new Promise<WorkerResultMap[M]>((resolve, reject) => {
      const entry: PendingEntry<M> = {
        id, channel, method, payload, cancelled: false, dispatchedInThread: false,
        resolve: resolve as (v: unknown) => void, reject,
      };
      this.pending.set(id, entry as PendingEntry);
      if (!this.usingWorker || !this.worker) return this.runInThread(entry as PendingEntry);
      if (channel === null) return this.postToWorker(entry, transferables);

      // Microtask-coalesce Latest-Wins channels and enforce single-in-flight per channel
      Promise.resolve().then(() => {
        if (entry.cancelled || this.disposed) return this.cleanupEntry(entry as PendingEntry);
        const st = this.channelState(channel);
        if (st.inFlightId !== undefined) st.queued = () => this.postToWorker(entry, transferables);
        else this.postToWorker(entry, transferables);
      });
    });
  }

  private runInThread(entry: PendingEntry): void {
    entry.dispatchedInThread = true;
    Promise.resolve().then(async () => {
      if (entry.cancelled || this.disposed) return this.cleanupEntry(entry);
      try {
        const executeTask = await getExecuteWorkerTask();
        if (entry.cancelled || this.disposed) return this.cleanupEntry(entry);
        const { result } = await executeTask(entry.method, this.withContext(entry, false).payload);
        this.cleanupEntry(entry);
        if (!entry.cancelled && !this.disposed) entry.resolve(result);
      } catch (err) {
        this.cleanupEntry(entry);
        if (!entry.cancelled && !this.disposed) entry.reject(err);
      }
    });
  }

  private callMission<M extends 'plan' | 'compileKmz' | 'validate'>(
    method: M, mission: Mission, options: WorkerRequestMap[M]['options'], callOptions?: RequestCallOptions,
  ) {
    return this.call(
      method,
      { mission, options, ...(callOptions?.useCachedContext ? { useCachedContext: true } : {}) } as WorkerRequestMap[M],
      resolveChannel(callOptions, method),
    );
  }

  private callWithBuffer<M extends 'parseKmz' | 'validateDjiCompliance' | 'parseGeoTiff'>(
    method: M, input: Uint8Array | ArrayBuffer, build: (buf: ArrayBuffer) => WorkerRequestMap[M], callOptions?: RequestCallOptions,
  ) {
    const buf = toDedicatedArrayBuffer(input);
    return this.call(method, build(buf), resolveChannel(callOptions, null), [buf]);
  }

  stageContext(context: WorkerContextPayload): number {
    if (typeof context.revision === 'number' && !Number.isFinite(context.revision)) return Number.NaN;
    const revision = typeof context.revision === 'number'
      ? Math.max(context.revision, ++nextGlobalContextRevision)
      : ++nextGlobalContextRevision;
    this.hasCachedContext = true;
    if ('elevationGrid' in context) this.lastContext.elevationGrid = context.elevationGrid;
    if ('noFlyZones' in context) this.lastContext.noFlyZones = context.noFlyZones;
    this.lastContext.revision = revision;
    this.stagedContextUpdate = { ...(this.stagedContextUpdate ?? {}), ...context, revision };
    return revision;
  }

  setContext(context: WorkerContextPayload, callOptions?: RequestCallOptions) {
    const revision = this.stageContext(context);
    if (Number.isFinite(revision)) this.stagedContextUpdate = null;
    return this.call('setContext', { ...context, revision }, resolveChannel(callOptions, null));
  }

  plan(mission: Mission, options?: PlanMissionOptions, callOptions?: RequestCallOptions) { return this.callMission('plan', mission, options, callOptions); }
  planMission(mission: Mission, options?: PlanMissionOptions, callOptions?: RequestCallOptions) { return this.plan(mission, options, callOptions); }
  compileKmz(mission: Mission, options?: CompileKmzOptions, callOptions?: RequestCallOptions) { return this.callMission('compileKmz', mission, options, callOptions); }
  validate(mission: Mission, options?: PlanMissionOptions, callOptions?: RequestCallOptions) { return this.callMission('validate', mission, options, callOptions); }
  parseKmz(kmzBytes: Uint8Array | ArrayBuffer, callOptions?: RequestCallOptions) {
    return this.callWithBuffer('parseKmz', kmzBytes, (kmzBuffer) => ({ kmzBuffer }), callOptions);
  }
  validateDjiCompliance(kmzBytes: Uint8Array | ArrayBuffer, options?: DjiComplianceOptions, callOptions?: RequestCallOptions) {
    return this.callWithBuffer('validateDjiCompliance', kmzBytes, (kmzBuffer) => ({ kmzBuffer, options }), callOptions);
  }
  computeFrustum(origin: GeoPoint3D, yawDeg: number, pitchDeg: number, camera: CameraSpec, options?: ComputeFrustumOptions, callOptions?: RequestCallOptions) {
    return this.call('computeFrustum', { origin, yawDeg, pitchDeg, camera, options }, resolveChannel(callOptions, 'computeFrustum'));
  }
  parseGeoTiff(input: Uint8Array | ArrayBuffer, sourceName?: string, callOptions?: RequestCallOptions) {
    return this.callWithBuffer('parseGeoTiff', input, (buffer) => ({ buffer, sourceName }), callOptions);
  }

  cancel(channel?: string): void {
    for (const entry of Array.from(this.pending.values())) {
      if (channel === undefined || entry.channel === channel) this.cancelEntry(entry, entry.channel ?? 'all');
    }
    if (channel === undefined) {
      for (const [ch, st] of this.channels) {
        st.latestId = undefined;
        st.queued = undefined;
        if (st.inFlightId === undefined) this.channels.delete(ch);
      }
    } else {
      const st = this.channels.get(channel);
      if (st) { st.latestId = undefined; st.queued = undefined; this.pruneChannel(channel); }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    this.terminateWorker();
    this.channels.clear();
  }
}
