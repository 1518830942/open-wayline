import type {
  CameraSpec, CompileKmzOptions, ComputeFrustumOptions, DjiComplianceOptions,
  GeoPoint3D, Mission, PlanMissionOptions,
} from '@open-wayline/core';
import {
  WorkerCancelledError, createWorkerContextState,
  type WorkerContextPayload, type WorkerMethod,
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
  buildFallbackPayload?: () => WorkerRequestMap[M];
  fallbackPayload?: WorkerRequestMap[M];
  priorContext?: WorkerContextPayload;
  stagedVersion?: number;
  cancelled: boolean; dispatchedInThread: boolean;
  resolve: (value: unknown) => void; reject: (reason?: unknown) => void;
}
interface ChannelState { latestId?: number; inFlightId?: number; queued?: () => void; }

const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const sharedArrayBufferByteLengthGetter = typeof SharedArrayBuffer !== 'undefined'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
  : undefined;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get as
  | ((this: ArrayBufferView) => ArrayBufferLike)
  | undefined;
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;
const typedArrayToStringTagGetter = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)?.get as
  | ((this: unknown) => string | undefined)
  | undefined;
const dataViewBufferGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get as
  | ((this: DataView) => ArrayBufferLike)
  | undefined;
const dataViewByteOffsetGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get as
  | ((this: DataView) => number)
  | undefined;
const dataViewByteLengthGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get as
  | ((this: DataView) => number)
  | undefined;

const isArrayBuffer = (value: unknown): value is ArrayBuffer => {
  if (!value || typeof value !== 'object') return false;
  if (!arrayBufferByteLengthGetter) return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
  try {
    arrayBufferByteLengthGetter.call(value);
    return true;
  } catch {
    return false;
  }
};

const isSharedArrayBuffer = (value: unknown): value is SharedArrayBuffer => {
  if (!sharedArrayBufferByteLengthGetter || !value || typeof value !== 'object') return false;
  try {
    sharedArrayBufferByteLengthGetter.call(value);
    return true;
  } catch {
    return false;
  }
};

const isDetachedArrayBuffer = (value: unknown): boolean => {
  if (!arrayBufferDetachedGetter || !value || typeof value !== 'object') return false;
  try { return Boolean(arrayBufferDetachedGetter.call(value)); } catch { return false; }
};

const extractArrayBufferView = (view: ArrayBufferView): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } => {
  const tag = typedArrayToStringTagGetter ? typedArrayToStringTagGetter.call(view) : undefined;
  if (tag !== undefined && typedArrayBufferGetter && typedArrayByteOffsetGetter && typedArrayByteLengthGetter) {
    return {
      buffer: typedArrayBufferGetter.call(view),
      byteOffset: typedArrayByteOffsetGetter.call(view),
      byteLength: typedArrayByteLengthGetter.call(view),
    };
  }
  if (dataViewBufferGetter && dataViewByteOffsetGetter && dataViewByteLengthGetter) {
    return {
      buffer: dataViewBufferGetter.call(view as DataView),
      byteOffset: dataViewByteOffsetGetter.call(view as DataView),
      byteLength: dataViewByteLengthGetter.call(view as DataView),
    };
  }
  return { buffer: view.buffer, byteOffset: view.byteOffset, byteLength: view.byteLength };
};

const toDedicatedArrayBuffer = (input: Uint8Array | ArrayBuffer): ArrayBuffer => {
  const raw: unknown = input;
  let view: Uint8Array;
  if (ArrayBuffer.isView(raw)) {
    const { buffer, byteOffset, byteLength } = extractArrayBufferView(raw);
    if (isDetachedArrayBuffer(buffer)) {
      throw new TypeError('Cannot read binary data from a detached ArrayBuffer.');
    }
    view = new Uint8Array(buffer, byteOffset, byteLength);
  } else if (isArrayBuffer(raw)) {
    if (isDetachedArrayBuffer(raw)) {
      throw new TypeError('Cannot read binary data from a detached ArrayBuffer.');
    }
    view = new Uint8Array(raw);
  } else if (isSharedArrayBuffer(raw)) {
    view = new Uint8Array(raw);
  } else {
    throw new TypeError('Expected ArrayBufferView, ArrayBuffer, or SharedArrayBuffer.');
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
};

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
  private committedWorkerContext: WorkerContextPayload | null = null;
  private stagedContextUpdate: WorkerContextPayload | null = null;
  private stagedVersion = 0;
  private lastPostedContextVersion = 0;
  private nextContextRevision = 0;
  private readonly fallbackContext = createWorkerContextState();

  constructor(options?: WaylineWorkerClientOptions) {
    if (!options?.useFallback && (options?.workerFactory || typeof Worker !== 'undefined')) {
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

  private getContextSummary(): WorkerResultMap['setContext'] {
    return {
      cachedDem: Boolean(this.lastContext.elevationGrid),
      cachedNfzCount: this.lastContext.noFlyZones?.length ?? 0,
      revision: this.lastContext.revision ?? 0,
    };
  }

  private syncFallbackContext(snapshot: WorkerContextPayload | null | undefined): void {
    if (!snapshot) return;
    const rev = snapshot.revision;
    if (typeof rev !== 'number' || !Number.isFinite(rev) || rev < this.fallbackContext.revision) return;
    this.fallbackContext.revision = rev;
    if ('elevationGrid' in snapshot) this.fallbackContext.elevationGrid = snapshot.elevationGrid ?? undefined;
    if ('noFlyZones' in snapshot) this.fallbackContext.noFlyZones = snapshot.noFlyZones;
  }

  private recordCommittedWorkerContext(ctx: WorkerContextPayload): void {
    const rev = ctx.revision;
    if (typeof rev !== 'number' || !Number.isFinite(rev)) return;
    if (this.committedWorkerContext && rev < (this.committedWorkerContext.revision ?? 0)) return;
    this.committedWorkerContext = {
      ...(this.committedWorkerContext ?? {}),
      ...('elevationGrid' in ctx ? { elevationGrid: ctx.elevationGrid } : {}),
      ...('noFlyZones' in ctx ? { noFlyZones: ctx.noFlyZones } : {}),
      revision: rev,
    };
  }

  private fallbackToInThread(): void {
    this.terminateWorker();
    if (this.disposed) return;
    if (this.hasCachedContext) this.syncFallbackContext(this.lastContext);
    for (const entry of Array.from(this.pending.values())) {
      if (entry.cancelled) this.cleanupEntry(entry);
      else if (!entry.dispatchedInThread) this.runInThread(entry);
    }
  }

  private cleanupEntry(entry: PendingEntry): void {
    this.pending.delete(entry.id);
    entry.fallbackPayload = undefined;
    entry.buildFallbackPayload = undefined;
    entry.priorContext = undefined;
    if (entry.channel !== null) {
      const st = this.channels.get(entry.channel);
      if (st?.latestId === entry.id) st.latestId = undefined;
      this.pruneChannel(entry.channel);
    }
  }

  private cancelEntry(entry: PendingEntry, reasonChannel: string): void {
    entry.cancelled = true;
    entry.fallbackPayload = undefined;
    entry.buildFallbackPayload = undefined;
    entry.priorContext = undefined;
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
    const basePayload = !forWorker && entry.fallbackPayload ? entry.fallbackPayload : entry.payload;
    if (!wantsCachedContext(entry.method, basePayload)) return { payload: basePayload, attached: false };
    if (forWorker) {
      if (!this.stagedContextUpdate) return { payload: basePayload, attached: false };
      return { payload: { ...(basePayload as object), contextUpdate: this.stagedContextUpdate } as WorkerRequestMap[M], attached: true };
    }
    if (!this.hasCachedContext) return { payload: basePayload, attached: false };
    const revision = this.lastContext.revision ?? ++this.nextContextRevision;
    if (!this.usingWorker) this.stagedContextUpdate = null;
    return {
      payload: {
        ...(basePayload as object),
        contextUpdate: {
          ...('elevationGrid' in this.lastContext ? { elevationGrid: this.lastContext.elevationGrid } : {}),
          ...('noFlyZones' in this.lastContext ? { noFlyZones: this.lastContext.noFlyZones } : {}),
          revision,
        },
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
      try {
        entry.resolve(
          isPackedCompiledWaylineEnvelope(raw) ? unpackCompiledWaylineFromSoA(raw)
            : isPackedCompileKmzEnvelope(raw) ? unpackCompileKmzResultFromSoA(raw) : raw,
        );
      } catch (err) {
        entry.reject(err);
      }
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
    if (method === 'setContext' && entry.stagedVersion !== undefined && entry.stagedVersion < this.lastPostedContextVersion) {
      this.cleanupEntry(entry as PendingEntry);
      entry.resolve(this.getContextSummary());
      if (channel !== null) this.flushChannel(channel);
      return;
    }
    if (channel !== null) {
      this.channelState(channel).inFlightId = id;
      this.inFlightChannel.set(id, channel);
    }
    if (entry.buildFallbackPayload && !entry.fallbackPayload) {
      entry.fallbackPayload = entry.buildFallbackPayload();
      entry.buildFallbackPayload = undefined;
    }
    const { payload, attached } = this.withContext(entry, true);
    const targetStagedVersion = attached ? this.stagedVersion : entry.stagedVersion;
    try {
      const req: WorkerRequest<M> = { id, method, payload };
      this.worker.postMessage(req, transferables);
      if (attached) {
        const ctx = (payload as { contextUpdate?: WorkerContextPayload }).contextUpdate;
        if (ctx) this.recordCommittedWorkerContext(ctx);
      } else if (method === 'setContext') {
        this.recordCommittedWorkerContext(payload as WorkerContextPayload);
      }
      if (targetStagedVersion !== undefined) {
        this.lastPostedContextVersion = Math.max(this.lastPostedContextVersion, targetStagedVersion);
        if (this.stagedVersion === targetStagedVersion) this.stagedContextUpdate = null;
      }
    } catch {
      this.releaseInFlight(id, false);
      // Transient DataCloneError / proxy: replay in-thread while keeping stagedContextUpdate intact
      if (method === 'setContext' && entry.stagedVersion !== undefined) {
        this.lastPostedContextVersion = Math.max(this.lastPostedContextVersion, entry.stagedVersion);
      }
      if (!entry.dispatchedInThread) this.runInThread(entry as PendingEntry);
      if (channel !== null) this.flushChannel(channel);
    }
  }

  private call<M extends WorkerMethod>(
    method: M, payload: WorkerRequestMap[M], channel: string | null,
    transferables: Transferable[] = [], buildFallbackPayload?: () => WorkerRequestMap[M],
    meta?: Pick<PendingEntry<M>, 'priorContext' | 'stagedVersion'>,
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
        id, channel, method, payload, buildFallbackPayload,
        priorContext: meta?.priorContext, stagedVersion: meta?.stagedVersion,
        cancelled: false, dispatchedInThread: false,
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
        if (entry.method === 'setContext') {
          if (entry.stagedVersion !== undefined && entry.stagedVersion < this.lastPostedContextVersion) {
            this.cleanupEntry(entry);
            entry.resolve(this.getContextSummary());
            return;
          }
          this.syncFallbackContext(this.committedWorkerContext);
          this.syncFallbackContext(entry.priorContext);
          if (entry.stagedVersion !== undefined) {
            this.lastPostedContextVersion = Math.max(this.lastPostedContextVersion, entry.stagedVersion);
          }
        }
        const { payload } = this.withContext(entry, false);
        const { result } = await executeTask(entry.method, payload, this.fallbackContext);
        if (!this.usingWorker && entry.stagedVersion !== undefined && this.stagedVersion === entry.stagedVersion) {
          this.stagedContextUpdate = null;
        }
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
    return this.call(method, build(buf), resolveChannel(callOptions, null), [buf], () => build(buf.slice(0)));
  }

  stageContext(context: WorkerContextPayload): number {
    if (typeof context.revision === 'number') {
      if (!Number.isFinite(context.revision)) return Number.NaN;
      if (context.revision < (this.lastContext.revision ?? 0)) return context.revision;
    }
    const revision = typeof context.revision === 'number'
      ? context.revision
      : Math.max(++this.nextContextRevision, (this.lastContext.revision ?? 0) + 1);
    this.nextContextRevision = Math.max(this.nextContextRevision, revision);
    this.hasCachedContext = true;
    if ('elevationGrid' in context) this.lastContext.elevationGrid = context.elevationGrid;
    if ('noFlyZones' in context) this.lastContext.noFlyZones = context.noFlyZones;
    this.lastContext.revision = revision;
    this.stagedContextUpdate = { ...(this.stagedContextUpdate ?? {}), ...context, revision };
    this.stagedVersion += 1;
    return revision;
  }

  setContext(context: WorkerContextPayload, callOptions?: RequestCallOptions) {
    if (this.disposed) return Promise.reject(new Error('WaylineWorkerClient has been disposed'));
    const prevRev = this.lastContext.revision ?? 0;
    const staleOrInvalid = typeof context.revision === 'number'
      && (!Number.isFinite(context.revision) || context.revision < prevRev);
    if (staleOrInvalid) return Promise.resolve(this.getContextSummary());
    const priorContext = this.hasCachedContext ? { ...this.lastContext } : undefined;
    const revision = this.stageContext(context);
    const payload: WorkerContextPayload = { ...(this.stagedContextUpdate ?? context), revision };
    return this.call(
      'setContext', payload, resolveChannel(callOptions, null), [], undefined,
      { priorContext, stagedVersion: this.stagedVersion },
    );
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
    this.committedWorkerContext = null;
    this.stagedContextUpdate = null;
    this.fallbackContext.elevationGrid = undefined;
    this.fallbackContext.noFlyZones = undefined;
  }
}
