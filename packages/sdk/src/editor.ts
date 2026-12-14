/**
 * @open-wayline/sdk — Host-side OpenWaylineEditor class
 *
 * Mounts the OpenWayline 3D editor inside an iframe and communicates over an
 * origin-verified, correlated request/response + event postMessage bridge.
 */

import {
  BRIDGE_PROTOCOL_VERSION,
  type BasemapConfig,
  type BridgeErrorPayload,
  type BridgeMissionPayload,
  type BridgeNoFlyZone,
  type EditorEventPayloads,
  type EditorEventType,
  type EditorLocale,
  type EditorTheme,
  type ExportKmzOptions,
  type HostCommandPayloads,
  type HostCommandResults,
  type HostCommandType,
  type KmzBinaryData,
  asReceivedUint8Array,
  createRequestMessage,
  isBridgeEvent,
  isBridgeResponse,
  isOriginAllowed,
  normalizeOrigin,
  toTransferableArrayBuffer,
} from './protocol.js';

export class OpenWaylineBridgeError extends Error {
  readonly code: string;
  readonly command?: HostCommandType;
  readonly details?: unknown;

  constructor(code: string, message: string, command?: HostCommandType, details?: unknown) {
    super(message);
    this.name = 'OpenWaylineBridgeError';
    this.code = code;
    this.command = command;
    this.details = details;
  }
}

export type EventListener<E extends EditorEventType> = (payload: EditorEventPayloads[E]) => void;

export interface OpenWaylineEditorOptions {
  /**
   * Full http(s) URL of the hosted OpenWayline web editor
   * (e.g. "https://wayline.example.com" or "http://localhost:5173").
   */
  editorUrl: string;
  /**
   * Explicit strict origin for postMessage verification.
   * Defaults to the normalized origin derived from `editorUrl`.
   * Wildcard "*" is forbidden.
   */
  targetOrigin?: string;
  /** Initial UI theme passed via query param and applied upon ready */
  theme?: EditorTheme;
  /** Initial UI locale passed via query param and applied upon ready */
  locale?: EditorLocale;
  /** Default timeout in milliseconds for each host -> editor command (default: 15000) */
  requestTimeoutMs?: number;
  /** Timeout in milliseconds waiting for initial editor `ready` handshake (default: 20000) */
  readyTimeoutMs?: number;
  /** Optional custom iframe title attribute */
  iframeTitle?: string;
  /** Optional custom iframe className */
  iframeClassName?: string;
  /** Optional sandbox attribute string if host wants extra iframe sandboxing */
  sandbox?: string;
  /** Optional custom Window reference (for unit tests) */
  hostWindow?: Window;
  /** Optional initial event callbacks */
  onReady?: EventListener<'ready'>;
  onMissionChange?: EventListener<'missionChange'>;
  onSaveRequest?: EventListener<'saveRequest'>;
  onValidationChange?: EventListener<'validationChange'>;
  onError?: EventListener<'error'>;
}

interface PendingRequest<K extends HostCommandType = HostCommandType> {
  command: K;
  resolve: (value: HostCommandResults[K]) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let requestSequence = 0;

function generateRequestId(): string {
  requestSequence += 1;
  const rand = Math.random().toString(16).slice(2, 10);
  return `owl_${Date.now().toString(36)}_${requestSequence}_${rand}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
  private readyWaiters: Array<{
    resolve: (info: EditorEventPayloads['ready']) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners: { [K in EditorEventType]: Set<EventListener<K>> } = {
    ready: new Set(),
    missionChange: new Set(),
    saveRequest: new Set(),
    validationChange: new Set(),
    error: new Set(),
  };

  private readonly boundMessageHandler: (event: MessageEvent) => void;
  private readonly boundLoadHandler: () => void;

  constructor(options: OpenWaylineEditorOptions) {
    if (!options || !options.editorUrl) {
      throw new Error('OpenWaylineEditor requires an explicit `editorUrl` option.');
    }

    const win = options.hostWindow ?? (typeof window !== 'undefined' ? window : undefined);
    if (!win) {
      throw new Error('OpenWaylineEditor requires a browser Window environment.');
    }
    this.hostWindow = win;
    this.options = options;

    const resolvedUrl = new URL(options.editorUrl, win.location?.href || 'http://localhost');
    // Unconditionally validate editorUrl protocol/origin so javascript:/data:/file: are always blocked
    const editorOrigin = normalizeOrigin(resolvedUrl.href);
    this.targetOrigin = options.targetOrigin ? normalizeOrigin(options.targetOrigin) : editorOrigin;
    this.targetOriginSet = new Set([this.targetOrigin]);
    this.editorUrl = this.buildIframeSrc(resolvedUrl);

    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 20_000;

    if (options.onReady) this.listeners.ready.add(options.onReady);
    if (options.onMissionChange) this.listeners.missionChange.add(options.onMissionChange);
    if (options.onSaveRequest) this.listeners.saveRequest.add(options.onSaveRequest);
    if (options.onValidationChange) this.listeners.validationChange.add(options.onValidationChange);
    if (options.onError) this.listeners.error.add(options.onError);

    this.boundMessageHandler = (event: MessageEvent) => this.handleMessage(event);
    this.boundLoadHandler = () => this.handleIframeLoad();
  }

  get isMounted(): boolean {
    return this.mounted;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get iframeElement(): HTMLIFrameElement | null {
    return this.iframe;
  }

  get containerElement(): HTMLElement | null {
    return this.container;
  }

  /**
   * Mounts the OpenWayline editor iframe into the specified DOM element or CSS selector.
   */
  mount(container: HTMLElement | string): this {
    if (this.destroyed) {
      throw new OpenWaylineBridgeError(
        'ALREADY_DESTROYED',
        'Cannot mount an OpenWaylineEditor instance after destroy() was called.',
      );
    }
    if (this.mounted) {
      throw new OpenWaylineBridgeError(
        'ALREADY_MOUNTED',
        'OpenWaylineEditor is already mounted. Destroy this instance and create a new OpenWaylineEditor to mount again.',
      );
    }

    const doc = this.hostWindow.document;
    const targetEl =
      typeof container === 'string' ? doc.querySelector<HTMLElement>(container) : container;
    if (!targetEl) {
      throw new OpenWaylineBridgeError(
        'CONTAINER_NOT_FOUND',
        `Mount container not found: ${String(container)}`,
      );
    }

    const iframe = doc.createElement('iframe');
    iframe.src = this.editorUrl;
    iframe.title = this.options.iframeTitle ?? 'OpenWayline 3D Wayline Editor';
    iframe.setAttribute('allow', 'fullscreen');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    if (this.options.iframeClassName) {
      iframe.className = this.options.iframeClassName;
    }
    if (this.options.sandbox) {
      iframe.setAttribute('sandbox', this.options.sandbox);
    }

    // Attach to DOM before binding listeners so a throwing appendChild cannot leak listeners
    targetEl.appendChild(iframe);
    try {
      this.hostWindow.addEventListener('message', this.boundMessageHandler);
      iframe.addEventListener('load', this.boundLoadHandler);
    } catch (err) {
      this.hostWindow.removeEventListener('message', this.boundMessageHandler);
      iframe.removeEventListener('load', this.boundLoadHandler);
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
      throw err;
    }

    this.container = targetEl;
    this.iframe = iframe;
    this.mounted = true;

    return this;
  }

  /**
   * Resolves once the embedded editor announces readiness via the bridge handshake.
   */
  waitUntilReady(timeoutMs = this.readyTimeoutMs): Promise<EditorEventPayloads['ready']> {
    if (this.destroyed) {
      return Promise.reject(
        new OpenWaylineBridgeError('DESTROYED', 'Editor instance has been destroyed.'),
      );
    }
    if (!this.mounted) {
      return Promise.reject(
        new OpenWaylineBridgeError('NOT_MOUNTED', 'Call mount(container) before waiting for readiness.'),
      );
    }
    if (this.ready && this.readyInfo) {
      return Promise.resolve(this.readyInfo);
    }

    return new Promise<EditorEventPayloads['ready']>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w.timer !== timer);
        reject(
          new OpenWaylineBridgeError(
            'READY_TIMEOUT',
            `Timed out after ${timeoutMs}ms waiting for OpenWayline editor ready handshake.`,
          ),
        );
      }, timeoutMs);

      this.readyWaiters.push({ resolve, reject, timer });
    });
  }

  /**
   * Unmounts the iframe, detaches all listeners, and rejects any in-flight requests.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.mounted = false;
    this.ready = false;
    this.readyInfo = null;
    this.readinessProbeId = null;

    this.hostWindow.removeEventListener('message', this.boundMessageHandler);
    if (this.iframe) {
      this.iframe.removeEventListener('load', this.boundLoadHandler);
      if (this.iframe.parentNode) {
        this.iframe.parentNode.removeChild(this.iframe);
      }
    }
    this.iframe = null;
    this.container = null;

    const destroyError = new OpenWaylineBridgeError(
      'DESTROYED',
      'OpenWaylineEditor was destroyed while a request was pending.',
    );

    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(destroyError);
    }
    this.readyWaiters = [];

    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(destroyError);
    }
    this.pending.clear();

    for (const set of Object.values(this.listeners)) {
      set.clear();
    }
  }

  // ---- Event Subscriptions ----

  on<E extends EditorEventType>(event: E, listener: EventListener<E>): () => void {
    this.listeners[event].add(listener);
    return () => this.off(event, listener);
  }

  off<E extends EditorEventType>(event: E, listener: EventListener<E>): void {
    this.listeners[event].delete(listener);
  }

  onReady(listener: EventListener<'ready'>): () => void {
    return this.on('ready', listener);
  }

  onMissionChange(listener: EventListener<'missionChange'>): () => void {
    return this.on('missionChange', listener);
  }

  onSaveRequest(listener: EventListener<'saveRequest'>): () => void {
    return this.on('saveRequest', listener);
  }

  onValidationChange(listener: EventListener<'validationChange'>): () => void {
    return this.on('validationChange', listener);
  }

  onError(listener: EventListener<'error'>): () => void {
    return this.on('error', listener);
  }

  // ---- Host -> Editor Commands ----

  async ping(timeoutMs?: number): Promise<HostCommandResults['ping']> {
    return this.sendRawCommand('ping', {}, timeoutMs);
  }

  async loadMission(mission: BridgeMissionPayload): Promise<HostCommandResults['loadMission']> {
    await this.waitUntilReady();
    return this.sendRawCommand('loadMission', { mission });
  }

  async getMission(): Promise<HostCommandResults['getMission']> {
    await this.waitUntilReady();
    return this.sendRawCommand('getMission', {});
  }

  async importKmz(
    kmzBytes: KmzBinaryData,
    fileName?: string,
  ): Promise<HostCommandResults['importKmz']> {
    await this.waitUntilReady();
    const transferable = toTransferableArrayBuffer(kmzBytes);
    return this.sendRawCommand(
      'importKmz',
      { kmzBytes: transferable, fileName },
      this.requestTimeoutMs,
      [transferable],
    );
  }

  async exportKmz(options?: ExportKmzOptions): Promise<HostCommandResults['exportKmz']> {
    await this.waitUntilReady();
    const payload: HostCommandPayloads['exportKmz'] =
      options?.djiStrictMode !== undefined
        ? { djiStrictMode: Boolean(options.djiStrictMode) }
        : {};
    const result = await this.sendRawCommand('exportKmz', payload);
    if (!isPlainObject(result) || !('kmzBytes' in result)) {
      throw new OpenWaylineBridgeError(
        'INVALID_RESPONSE',
        'Malformed exportKmz response from editor.',
        'exportKmz',
      );
    }
    const bytes = asReceivedUint8Array(result.kmzBytes as KmzBinaryData | number[]);
    return {
      ...result,
      kmzBytes: bytes,
      sizeBytes: bytes.byteLength,
    };
  }

  async setTheme(theme: EditorTheme): Promise<HostCommandResults['setTheme']> {
    await this.waitUntilReady();
    return this.sendRawCommand('setTheme', { theme });
  }

  async setLocale(locale: EditorLocale): Promise<HostCommandResults['setLocale']> {
    await this.waitUntilReady();
    return this.sendRawCommand('setLocale', { locale });
  }

  async setBasemap(config: BasemapConfig): Promise<HostCommandResults['setBasemap']> {
    await this.waitUntilReady();
    return this.sendRawCommand('setBasemap', { config });
  }

  async load3DTiles(url: string, name?: string): Promise<HostCommandResults['load3DTiles']> {
    await this.waitUntilReady();
    return this.sendRawCommand('load3DTiles', { url, name });
  }

  async setNoFlyZones(nfzs: BridgeNoFlyZone[]): Promise<HostCommandResults['setNoFlyZones']> {
    await this.waitUntilReady();
    return this.sendRawCommand('setNoFlyZones', { nfzs });
  }

  // ---- Internals ----

  private buildIframeSrc(url: URL): string {
    const next = new URL(url.toString());
    if (!next.searchParams.has('embed')) {
      next.searchParams.set('embed', '1');
    }
    if (this.options.theme && !next.searchParams.has('theme')) {
      next.searchParams.set('theme', this.options.theme);
    }
    if (this.options.locale && !next.searchParams.has('locale')) {
      next.searchParams.set('locale', this.options.locale);
    }
    const hostOrigin = this.hostWindow.location?.origin;
    if (
      hostOrigin &&
      hostOrigin !== 'null' &&
      (hostOrigin.startsWith('http://') || hostOrigin.startsWith('https://')) &&
      !next.searchParams.has('parentOrigin')
    ) {
      next.searchParams.set('parentOrigin', hostOrigin);
    }
    return next.toString();
  }

  private handleIframeLoad(): void {
    if (this.ready || this.destroyed || !this.mounted) return;
    // Probe readiness in case the child emitted `ready` before host finished binding.
    // Suppress timeout error emission because the child may still be booting and will push `ready`.
    this.cancelReadinessProbe();
    this.sendRawCommand('ping', {}, 3_000, undefined, {
      silentTimeoutError: true,
      onRequestId: (id) => {
        this.readinessProbeId = id;
      },
    })
      .then((res) => {
        if (isPlainObject(res) && res.ready && !this.ready && !this.destroyed) {
          this.markReady({
            protocolVersion:
              typeof res.protocolVersion === 'string'
                ? res.protocolVersion
                : BRIDGE_PROTOCOL_VERSION,
          });
        }
      })
      .catch(() => {
        // Ignore probe timeout/cancellation — child will push the `ready` event once mounted
      });
  }

  private cancelReadinessProbe(): void {
    if (!this.readinessProbeId) return;
    const probeId = this.readinessProbeId;
    this.readinessProbeId = null;
    const pendingProbe = this.pending.get(probeId);
    if (pendingProbe) {
      clearTimeout(pendingProbe.timer);
      this.pending.delete(probeId);
      pendingProbe.reject(
        new OpenWaylineBridgeError(
          'PROBE_SUPERSEDED',
          'Internal readiness probe superseded by ready handshake.',
          'ping',
        ),
      );
    }
  }

  private handleMessage(event: MessageEvent): void {
    if (this.destroyed || !this.mounted || !this.iframe) return;

    // Strict O(1) origin & source validation on EVERY message (zero URL parsing per message)
    if (!isOriginAllowed(event.origin, this.targetOriginSet)) {
      return;
    }
    if (event.source !== this.iframe.contentWindow) {
      return;
    }

    const data = event.data;

    if (isBridgeResponse(data)) {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      if (pending.command !== data.command) return;

      clearTimeout(pending.timer);
      this.pending.delete(data.id);

      if (data.ok) {
        pending.resolve(data.result);
      } else {
        const errPayload = isPlainObject(data.error) ? data.error : null;
        const code =
          errPayload && typeof errPayload.code === 'string'
            ? errPayload.code
            : 'MALFORMED_ERROR_RESPONSE';
        const message =
          errPayload && typeof errPayload.message === 'string'
            ? errPayload.message
            : 'Editor returned a malformed error response.';
        const err = new OpenWaylineBridgeError(
          code,
          message,
          data.command,
          errPayload?.details,
        );
        pending.reject(err);
      }
      return;
    }

    if (isBridgeEvent(data)) {
      if (data.event === 'ready') {
        const raw = data.payload as Partial<EditorEventPayloads['ready']>;
        const protocolVersion =
          typeof raw.protocolVersion === 'string' && raw.protocolVersion
            ? raw.protocolVersion
            : BRIDGE_PROTOCOL_VERSION;
        const capabilities = Array.isArray(raw.capabilities)
          ? raw.capabilities.filter((item): item is string => typeof item === 'string')
          : undefined;
        this.markReady(capabilities ? { protocolVersion, capabilities } : { protocolVersion });
        return;
      }

      if (data.event === 'saveRequest') {
        const payload = data.payload as Partial<EditorEventPayloads['saveRequest']>;
        if (!isPlainObject(payload.mission)) {
          this.dispatchEvent('error', {
            code: 'MALFORMED_EVENT',
            message: 'Received malformed saveRequest event without mission payload.',
          });
          return;
        }
        let kmzBytes: Uint8Array | undefined;
        if (payload.kmzBytes !== undefined) {
          try {
            kmzBytes = asReceivedUint8Array(payload.kmzBytes as KmzBinaryData | number[]);
          } catch (err) {
            this.dispatchEvent('error', {
              code: 'MALFORMED_EVENT',
              message: err instanceof Error ? err.message : 'Invalid kmzBytes in saveRequest event.',
            });
            return;
          }
        }
        const normalized: EditorEventPayloads['saveRequest'] = {
          mission: payload.mission as unknown as BridgeMissionPayload,
          ...(kmzBytes ? { kmzBytes } : {}),
          ...(typeof payload.fileName === 'string' ? { fileName: payload.fileName } : {}),
        };
        this.dispatchEvent('saveRequest', normalized);
        return;
      }

      this.dispatchEvent(
        data.event,
        data.payload as EditorEventPayloads[typeof data.event],
      );
    }
  }

  private markReady(info: EditorEventPayloads['ready']): void {
    if (this.ready) return;
    this.ready = true;
    this.readyInfo = info;
    this.cancelReadinessProbe();

    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(info);
    }

    this.dispatchEvent('ready', info);
  }

  private dispatchEvent<E extends EditorEventType>(
    event: E,
    payload: EditorEventPayloads[E],
  ): void {
    for (const listener of this.listeners[event]) {
      try {
        listener(payload);
      } catch (err) {
        if (event !== 'error') {
          this.dispatchEvent('error', {
            code: 'LISTENER_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  private sendRawCommand<K extends HostCommandType>(
    command: K,
    payload: HostCommandPayloads[K],
    timeoutMs = this.requestTimeoutMs,
    transfer?: Transferable[],
    internalOptions?: {
      silentTimeoutError?: boolean;
      onRequestId?: (id: string) => void;
    },
  ): Promise<HostCommandResults[K]> {
    if (this.destroyed) {
      return Promise.reject(
        new OpenWaylineBridgeError('DESTROYED', 'Editor instance has been destroyed.', command),
      );
    }
    if (!this.mounted || !this.iframe?.contentWindow) {
      return Promise.reject(
        new OpenWaylineBridgeError(
          'NOT_MOUNTED',
          `Cannot execute "${command}" before mount(container) is called.`,
          command,
        ),
      );
    }

    const id = generateRequestId();
    internalOptions?.onRequestId?.(id);
    const message = createRequestMessage(id, command, payload);
    const targetWindow = this.iframe.contentWindow;

    return new Promise<HostCommandResults[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.readinessProbeId === id) {
          this.readinessProbeId = null;
        }
        const errorPayload: BridgeErrorPayload = {
          code: 'TIMEOUT',
          message: `Command "${command}" timed out after ${timeoutMs}ms.`,
        };
        const err = new OpenWaylineBridgeError(
          errorPayload.code,
          errorPayload.message,
          command,
        );
        if (!internalOptions?.silentTimeoutError) {
          this.dispatchEvent('error', errorPayload);
        }
        reject(err);
      }, timeoutMs);

      this.pending.set(id, {
        command,
        resolve: resolve as (value: HostCommandResults[HostCommandType]) => void,
        reject,
        timer,
      });

      try {
        if (transfer && transfer.length > 0) {
          targetWindow.postMessage(message, this.targetOrigin, transfer);
        } else {
          targetWindow.postMessage(message, this.targetOrigin);
        }
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new OpenWaylineBridgeError(
            'POST_MESSAGE_FAILED',
            err instanceof Error ? err.message : String(err),
            command,
          ),
        );
      }
    });
  }
}
