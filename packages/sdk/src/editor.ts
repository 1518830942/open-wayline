/** @open-wayline/sdk — Host-side OpenWaylineEditor class */

import {
  BRIDGE_PROTOCOL_VERSION,
  type BasemapConfig, type BridgeMissionPayload, type BridgeNoFlyZone,
  type EditorEventPayloads, type EditorEventType, type EditorLocale, type EditorTheme,
  type ExportKmzOptions, type HostCommandPayloads, type HostCommandResults,
  type HostCommandType, type KmzBinaryData,
  asReceivedUint8Array, createRequestMessage, isBridgeEvent, isBridgeResponseEnvelope,
  isOriginAllowed, normalizeOrigin, toTransferableArrayBuffer,
} from './protocol.js';

export class OpenWaylineBridgeError extends Error {
  constructor(readonly code: string, message: string, readonly command?: HostCommandType, readonly details?: unknown) {
    super(message);
    this.name = 'OpenWaylineBridgeError';
  }
}

export type EventListener<E extends EditorEventType> = (payload: EditorEventPayloads[E]) => void;

export interface OpenWaylineEditorOptions {
  editorUrl: string;
  targetOrigin?: string;
  theme?: EditorTheme; locale?: EditorLocale;
  requestTimeoutMs?: number; readyTimeoutMs?: number;
  iframeTitle?: string; iframeClassName?: string; sandbox?: string;
  hostWindow?: Window;
  onReady?: EventListener<'ready'>;
  onMissionChange?: EventListener<'missionChange'>;
  onSaveRequest?: EventListener<'saveRequest'>;
  onValidationChange?: EventListener<'validationChange'>;
  onError?: EventListener<'error'>;
}

interface PendingRequest<K extends HostCommandType = HostCommandType> {
  command: K; resolve: (value: HostCommandResults[K]) => void; reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ReadyWaiter {
  resolve: (info: EditorEventPayloads['ready']) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(value, MAX_TIMEOUT_MS);
}

let requestSequence = 0;
const generateRequestId = (): string =>
  `owl_${Date.now().toString(36)}_${++requestSequence}_${Math.random().toString(16).slice(2, 10)}`;
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const bridgeError = (code: string, message: string, command?: HostCommandType, details?: unknown) =>
  new OpenWaylineBridgeError(code, message, command, details);

export class OpenWaylineEditor {
  static readonly PROTOCOL_VERSION = BRIDGE_PROTOCOL_VERSION;

  readonly editorUrl: string;
  readonly targetOrigin: string;

  private readonly targetOriginSet: ReadonlySet<string>;
  private readonly options: OpenWaylineEditorOptions;
  private readonly hostWindow: Window;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;

  private iframe: HTMLIFrameElement | null = null;
  private container: HTMLElement | null = null;
  private mounted = false;
  private destroyed = false;
  private ready = false;
  private readyInfo: EditorEventPayloads['ready'] | null = null;
  private readinessProbeId: string | null = null;
  private readyWaiters: ReadyWaiter[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners: { [K in EditorEventType]: Set<EventListener<K>> } = {
    ready: new Set(), missionChange: new Set(), saveRequest: new Set(), validationChange: new Set(), error: new Set(),
  };
  private readonly boundMessageHandler = (e: MessageEvent) => this.handleMessage(e);
  private readonly boundLoadHandler = () => this.handleIframeLoad();

  constructor(options: OpenWaylineEditorOptions) {
    if (!options?.editorUrl) throw new Error('OpenWaylineEditor requires an explicit `editorUrl` option.');
    const win = options.hostWindow ?? (typeof window !== 'undefined' ? window : undefined);
    if (!win) throw new Error('OpenWaylineEditor requires a browser Window environment.');
    this.hostWindow = win;
    this.options = options;

    const resolvedUrl = new URL(options.editorUrl, win.location?.href || 'http://localhost');
    // Unconditionally validate editorUrl protocol/origin so javascript:/data:/file: are blocked
    const editorOrigin = normalizeOrigin(resolvedUrl.href);
    if (resolvedUrl.username || resolvedUrl.password) {
      throw new Error('editorUrl must not contain embedded URL credentials (username/password).');
    }
    this.targetOrigin = options.targetOrigin ? normalizeOrigin(options.targetOrigin) : editorOrigin;
    this.targetOriginSet = new Set([this.targetOrigin]);
    this.editorUrl = this.buildIframeSrc(resolvedUrl);
    this.requestTimeoutMs = normalizeTimeoutMs(options.requestTimeoutMs, 15_000);
    this.readyTimeoutMs = normalizeTimeoutMs(options.readyTimeoutMs, 20_000);

    if (options.onReady) this.listeners.ready.add(options.onReady);
    if (options.onMissionChange) this.listeners.missionChange.add(options.onMissionChange);
    if (options.onSaveRequest) this.listeners.saveRequest.add(options.onSaveRequest);
    if (options.onValidationChange) this.listeners.validationChange.add(options.onValidationChange);
    if (options.onError) this.listeners.error.add(options.onError);
  }

  get isMounted(): boolean { return this.mounted; }
  get isReady(): boolean { return this.ready; }
  get iframeElement(): HTMLIFrameElement | null { return this.iframe; }
  get containerElement(): HTMLElement | null { return this.container; }

  mount(container: HTMLElement | string): this {
    if (this.destroyed) throw bridgeError('ALREADY_DESTROYED', 'Cannot mount an OpenWaylineEditor instance after destroy() was called.');
    if (this.mounted) {
      throw bridgeError('ALREADY_MOUNTED', 'OpenWaylineEditor is already mounted. Destroy this instance and create a new OpenWaylineEditor to mount again.');
    }

    const doc = this.hostWindow.document;
    const targetEl = typeof container === 'string' ? doc.querySelector<HTMLElement>(container) : container;
    if (!targetEl) throw bridgeError('CONTAINER_NOT_FOUND', `Mount container not found: ${String(container)}`);

    const iframe = doc.createElement('iframe');
    iframe.src = this.editorUrl;
    iframe.title = this.options.iframeTitle ?? 'OpenWayline 3D Wayline Editor';
    iframe.setAttribute('allow', 'fullscreen');
    Object.assign(iframe.style, { width: '100%', height: '100%', border: '0', display: 'block' });
    if (this.options.iframeClassName) iframe.className = this.options.iframeClassName;
    if (this.options.sandbox) iframe.setAttribute('sandbox', this.options.sandbox);

    // Attach to DOM before binding listeners so a throwing appendChild cannot leak listeners
    targetEl.appendChild(iframe);
    try {
      this.hostWindow.addEventListener('message', this.boundMessageHandler);
      iframe.addEventListener('load', this.boundLoadHandler);
    } catch (err) {
      this.detachIframe(iframe);
      throw err;
    }

    this.container = targetEl;
    this.iframe = iframe;
    this.mounted = true;
    return this;
  }

  waitUntilReady(timeoutMs = this.readyTimeoutMs): Promise<EditorEventPayloads['ready']> {
    const stateErr = this.checkActiveState('Call mount(container) before waiting for readiness.');
    if (stateErr) return Promise.reject(stateErr);
    if (this.ready && this.readyInfo) return Promise.resolve(this.readyInfo);

    const effectiveTimeout = normalizeTimeoutMs(timeoutMs, this.readyTimeoutMs);
    return new Promise((resolve, reject) => {
      const waiter: ReadyWaiter = { resolve, reject, timer: null };
      if (Number.isFinite(effectiveTimeout)) {
        waiter.timer = setTimeout(() => {
          this.readyWaiters = this.readyWaiters.filter((w) => w !== waiter);
          reject(bridgeError('READY_TIMEOUT', `Timed out after ${effectiveTimeout}ms waiting for OpenWayline editor ready handshake.`));
        }, effectiveTimeout);
      }
      this.readyWaiters.push(waiter);
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.mounted = false;
    this.ready = false;
    this.readyInfo = this.readinessProbeId = null;

    this.detachIframe(this.iframe);
    this.iframe = this.container = null;

    const err = bridgeError('DESTROYED', 'OpenWaylineEditor was destroyed while a request was pending.');
    for (const w of this.readyWaiters.splice(0)) { if (w.timer !== null) clearTimeout(w.timer); w.reject(err); }
    for (const p of this.pending.values()) { if (p.timer !== null) clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    for (const set of Object.values(this.listeners)) set.clear();
  }

  // ---- Event Subscriptions ----

  on<E extends EditorEventType>(event: E, listener: EventListener<E>): () => void {
    this.listeners[event].add(listener);
    return () => this.off(event, listener);
  }
  off<E extends EditorEventType>(event: E, listener: EventListener<E>): void { this.listeners[event].delete(listener); }
  onReady(listener: EventListener<'ready'>) { return this.on('ready', listener); }
  onMissionChange(listener: EventListener<'missionChange'>) { return this.on('missionChange', listener); }
  onSaveRequest(listener: EventListener<'saveRequest'>) { return this.on('saveRequest', listener); }
  onValidationChange(listener: EventListener<'validationChange'>) { return this.on('validationChange', listener); }
  onError(listener: EventListener<'error'>) { return this.on('error', listener); }

  // ---- Host -> Editor Commands ----

  ping(timeoutMs?: number) { return this.sendRawCommand('ping', {}, timeoutMs); }
  loadMission(mission: BridgeMissionPayload) { return this.sendCommand('loadMission', { mission }); }
  getMission() { return this.sendCommand('getMission', {}); }
  setTheme(theme: EditorTheme) { return this.sendCommand('setTheme', { theme }); }
  setLocale(locale: EditorLocale) { return this.sendCommand('setLocale', { locale }); }
  setBasemap(config: BasemapConfig) { return this.sendCommand('setBasemap', { config }); }
  load3DTiles(url: string, name?: string) { return this.sendCommand('load3DTiles', { url, name }); }
  setNoFlyZones(nfzs: BridgeNoFlyZone[]) { return this.sendCommand('setNoFlyZones', { nfzs }); }

  async importKmz(kmzBytes: KmzBinaryData, fileName?: string): Promise<HostCommandResults['importKmz']> {
    await this.waitUntilReady();
    const transferable = toTransferableArrayBuffer(kmzBytes);
    return this.sendRawCommand('importKmz', { kmzBytes: transferable, fileName }, this.requestTimeoutMs, [transferable]);
  }

  async exportKmz(options?: ExportKmzOptions): Promise<HostCommandResults['exportKmz']> {
    const payload: HostCommandPayloads['exportKmz'] =
      options?.djiStrictMode !== undefined ? { djiStrictMode: Boolean(options.djiStrictMode) } : {};
    const result = await this.sendCommand('exportKmz', payload);
    if (!isPlainObject(result) || !('kmzBytes' in result)) {
      throw bridgeError('INVALID_RESPONSE', 'Malformed exportKmz response from editor.', 'exportKmz');
    }
    let bytes: Uint8Array;
    try {
      bytes = asReceivedUint8Array(result.kmzBytes as KmzBinaryData | number[]);
    } catch (err) {
      throw bridgeError(
        'INVALID_RESPONSE',
        err instanceof Error ? err.message : 'Malformed binary kmzBytes in exportKmz response.',
        'exportKmz',
      );
    }
    return { ...result, kmzBytes: bytes, sizeBytes: bytes.byteLength };
  }

  // ---- Internals ----

  private detachIframe(iframe: HTMLIFrameElement | null): void {
    this.hostWindow.removeEventListener('message', this.boundMessageHandler);
    if (iframe) {
      iframe.removeEventListener('load', this.boundLoadHandler);
      iframe.parentNode?.removeChild(iframe);
    }
  }

  private checkActiveState(notMountedMsg: string, command?: HostCommandType): OpenWaylineBridgeError | null {
    if (this.destroyed) return bridgeError('DESTROYED', 'Editor instance has been destroyed.', command);
    if (!this.mounted || (command && !this.iframe?.contentWindow)) return bridgeError('NOT_MOUNTED', notMountedMsg, command);
    return null;
  }

  private emitError(code: string, message: string): void { this.dispatchEvent('error', { code, message }); }

  private takePending(id: string): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    if (entry.timer !== null) clearTimeout(entry.timer);
    this.pending.delete(id);
    if (this.readinessProbeId === id) this.readinessProbeId = null;
    return entry;
  }

  private async sendCommand<K extends HostCommandType>(command: K, payload: HostCommandPayloads[K], transfer?: Transferable[]) {
    await this.waitUntilReady();
    return this.sendRawCommand(command, payload, this.requestTimeoutMs, transfer);
  }

  private buildIframeSrc(url: URL): string {
    const next = new URL(url.toString());
    const set = (k: string, v?: string) => { if (v && !next.searchParams.has(k)) next.searchParams.set(k, v); };
    set('embed', '1'); set('theme', this.options.theme); set('locale', this.options.locale);
    const origin = this.hostWindow.location?.origin;
    if (origin && (origin.startsWith('http://') || origin.startsWith('https://'))) set('parentOrigin', origin);
    return next.toString();
  }

  private handleIframeLoad(): void {
    if (this.ready || this.destroyed || !this.mounted) return;
    this.cancelReadinessProbe();
    this.sendRawCommand('ping', {}, 3_000, undefined, { silentTimeoutError: true, onRequestId: (id) => { this.readinessProbeId = id; } })
      .then((res) => {
        if (isPlainObject(res) && res.ready && !this.ready && !this.destroyed) {
          this.markReady({ protocolVersion: typeof res.protocolVersion === 'string' ? res.protocolVersion : BRIDGE_PROTOCOL_VERSION });
        }
      })
      .catch(() => {});
  }

  private cancelReadinessProbe(): void {
    if (!this.readinessProbeId) return;
    this.takePending(this.readinessProbeId)?.reject(
      bridgeError('PROBE_SUPERSEDED', 'Internal readiness probe superseded by ready handshake.', 'ping'),
    );
  }

  private handleMessage(event: MessageEvent): void {
    if (this.destroyed || !this.mounted || !this.iframe) return;
    if (!isOriginAllowed(event.origin, this.targetOriginSet) || event.source !== this.iframe.contentWindow) return;

    const data = event.data;
    if (isBridgeResponseEnvelope(data)) {
      const pending = this.pending.get(data.id);
      if (!pending || pending.command !== data.command) return;
      this.takePending(data.id);
      if (data.ok) {
        if ('result' in data && data.result !== undefined) return pending.resolve(data.result as HostCommandResults[HostCommandType]);
        return pending.reject(bridgeError('INVALID_RESPONSE', 'Editor returned a malformed success response.', data.command));
      }
      const ep = isPlainObject(data.error) ? data.error : null;
      if (ep && typeof ep.code === 'string' && typeof ep.message === 'string') {
        return pending.reject(bridgeError(ep.code, ep.message, data.command, ep.details));
      }
      return pending.reject(bridgeError('MALFORMED_ERROR_RESPONSE', 'Editor returned a malformed error response.', data.command, data.error));
    }

    if (!isBridgeEvent(data)) return;
    if (data.event === 'ready') {
      const raw = data.payload as Partial<EditorEventPayloads['ready']>;
      const protocolVersion = typeof raw.protocolVersion === 'string' && raw.protocolVersion ? raw.protocolVersion : BRIDGE_PROTOCOL_VERSION;
      const capabilities = Array.isArray(raw.capabilities)
        ? raw.capabilities.filter((item): item is string => typeof item === 'string') : undefined;
      return this.markReady(capabilities ? { protocolVersion, capabilities } : { protocolVersion });
    }
    if (data.event === 'saveRequest') {
      const payload = data.payload as Partial<EditorEventPayloads['saveRequest']>;
      if (!isPlainObject(payload.mission)) return this.emitError('MALFORMED_EVENT', 'Received malformed saveRequest event without mission payload.');
      let kmzBytes: Uint8Array | undefined;
      if (payload.kmzBytes !== undefined) {
        try { kmzBytes = asReceivedUint8Array(payload.kmzBytes as KmzBinaryData | number[]); }
        catch (err) { return this.emitError('MALFORMED_EVENT', err instanceof Error ? err.message : 'Invalid kmzBytes in saveRequest event.'); }
      }
      return this.dispatchEvent('saveRequest', {
        mission: payload.mission as unknown as BridgeMissionPayload,
        ...(kmzBytes ? { kmzBytes } : {}),
        ...(typeof payload.fileName === 'string' ? { fileName: payload.fileName } : {}),
      });
    }
    this.dispatchEvent(data.event, data.payload as EditorEventPayloads[typeof data.event]);
  }

  private markReady(info: EditorEventPayloads['ready']): void {
    if (this.ready) return;
    this.ready = true;
    this.readyInfo = info;
    this.cancelReadinessProbe();
    for (const w of this.readyWaiters.splice(0)) { if (w.timer !== null) clearTimeout(w.timer); w.resolve(info); }
    this.dispatchEvent('ready', info);
  }

  private dispatchEvent<E extends EditorEventType>(event: E, payload: EditorEventPayloads[E]): void {
    for (const listener of [...this.listeners[event]]) {
      try { listener(payload); }
      catch (err) { if (event !== 'error') this.emitError('LISTENER_ERROR', err instanceof Error ? err.message : String(err)); }
    }
  }

  private sendRawCommand<K extends HostCommandType>(
    command: K, payload: HostCommandPayloads[K], timeoutMs = this.requestTimeoutMs,
    transfer?: Transferable[], internalOptions?: { silentTimeoutError?: boolean; onRequestId?: (id: string) => void },
  ): Promise<HostCommandResults[K]> {
    const stateErr = this.checkActiveState(`Cannot execute "${command}" before mount(container) is called.`, command);
    if (stateErr) return Promise.reject(stateErr);

    const id = generateRequestId();
    internalOptions?.onRequestId?.(id);
    const message = createRequestMessage(id, command, payload);
    const targetWindow = this.iframe!.contentWindow!;
    const effectiveTimeout = normalizeTimeoutMs(timeoutMs, this.requestTimeoutMs);

    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(effectiveTimeout)
        ? setTimeout(() => {
            this.takePending(id);
            const msg = `Command "${command}" timed out after ${effectiveTimeout}ms.`;
            if (!internalOptions?.silentTimeoutError) this.emitError('TIMEOUT', msg);
            reject(bridgeError('TIMEOUT', msg, command));
          }, effectiveTimeout)
        : null;

      this.pending.set(id, { command, resolve: resolve as (v: HostCommandResults[HostCommandType]) => void, reject, timer });
      try {
        if (transfer?.length) targetWindow.postMessage(message, this.targetOrigin, transfer);
        else targetWindow.postMessage(message, this.targetOrigin);
      } catch (err) {
        this.takePending(id);
        reject(bridgeError('POST_MESSAGE_FAILED', err instanceof Error ? err.message : String(err), command));
      }
    });
  }
}
