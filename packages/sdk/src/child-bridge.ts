/**
 * Child-side (editor iframe) bridge helper for OpenWayline apps (`apps/web`).
 *
 * Enforces strict parent origin verification, handles request/response
 * correlation IDs, and provides typed event emission back to the host.
 *
 * SECURITY: Never trusts query parameters (`?parentOrigin=`) or `document.referrer`
 * to expand the origin allowlist. When `allowedParentOrigins` is omitted, defaults
 * strictly to same-origin (`window.location.origin`).
 */

import {
  BRIDGE_PROTOCOL_VERSION,
  type BridgeMessage,
  type EditorEventPayloads,
  type EditorEventType,
  type HostCommandPayloads,
  type HostCommandResults,
  type HostCommandType,
  asReceivedUint8Array,
  createErrorResponse,
  createEventMessage,
  createSuccessResponse,
  isBridgeRequest,
  isOriginAllowed,
  normalizeOrigin,
  toTransferableArrayBuffer,
} from './protocol.js';

export type ChildCommandHandlers = {
  [K in HostCommandType]?: (
    payload: HostCommandPayloads[K],
  ) => HostCommandResults[K] | Promise<HostCommandResults[K]>;
};

export interface AttachChildBridgeOptions {
  /**
   * Explicit allowed parent origin(s). Must be non-empty http(s) origins (no wildcards).
   * When omitted, defaults strictly to same-origin (`window.location.origin`).
   * Query parameter `?parentOrigin=` is NEVER added to the allowlist; it is only
   * used to select which already-allowed origin receives the initial `ready` event.
   */
  allowedParentOrigins?: string | readonly string[];
  /** Command handler implementations registered by the embedded editor */
  handlers: ChildCommandHandlers;
  /** Optional custom window object (useful for unit testing) */
  targetWindow?: Window;
  /** Optional capability strings advertised in the `ready` event */
  capabilities?: string[];
}

export interface ChildBridgeHandle {
  /** The resolved parent origin used as strict targetOrigin for outgoing messages */
  readonly parentOrigin: string;
  /** Push a typed event to the verified parent window */
  emit<E extends EditorEventType>(event: E, payload: EditorEventPayloads[E]): void;
  /** Announce editor readiness to the host */
  emitReady(capabilities?: string[]): void;
  /** Detach the message event listener */
  destroy(): void;
}

function resolveAllowedOrigins(
  explicit?: string | readonly string[],
  win?: Window,
): string[] {
  if (explicit !== undefined) {
    const raw = typeof explicit === 'string' ? [explicit] : [...explicit];
    if (raw.length === 0) {
      throw new Error(
        'allowedParentOrigins must contain at least one explicit http(s) origin.',
      );
    }
    const normalized = raw.map((origin) => normalizeOrigin(origin));
    return Array.from(new Set(normalized));
  }

  // Strictly default to same-origin only; NEVER trust ?parentOrigin or document.referrer
  const selfOrigin = win?.location?.origin;
  if (selfOrigin && selfOrigin !== 'null') {
    return [normalizeOrigin(selfOrigin)];
  }

  throw new Error(
    'Unable to determine a strict parent origin for the OpenWayline child bridge. Pass explicit `allowedParentOrigins`.',
  );
}

function resolveInitialParentOrigin(
  allowedOrigins: readonly string[],
  allowedOriginSet: ReadonlySet<string>,
  win: Window,
): string {
  // If ?parentOrigin=... is present AND already permitted by allowedOriginSet, target it first
  if (win.location?.search) {
    const params = new URLSearchParams(win.location.search);
    const hint = params.get('parentOrigin');
    if (hint) {
      try {
        const normalizedHint = normalizeOrigin(hint);
        if (isOriginAllowed(normalizedHint, allowedOriginSet)) {
          return normalizedHint;
        }
      } catch {
        // Ignore malformed hint
      }
    }
  }
  return allowedOrigins[0]!;
}

export function attachChildBridge(options: AttachChildBridgeOptions): ChildBridgeHandle {
  const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) {
    throw new Error('attachChildBridge requires a browser Window environment.');
  }

  const allowedOrigins = resolveAllowedOrigins(options.allowedParentOrigins, win);
  const allowedOriginSet: ReadonlySet<string> = new Set(allowedOrigins);
  let activeParentOrigin = resolveInitialParentOrigin(allowedOrigins, allowedOriginSet, win);
  let destroyed = false;

  const postToParent = (message: BridgeMessage, transfer?: Transferable[]): void => {
    if (destroyed) return;
    const parentWin = win.parent;
    if (!parentWin || parentWin === win) return;
    if (transfer && transfer.length > 0) {
      parentWin.postMessage(message, activeParentOrigin, transfer);
    } else {
      parentWin.postMessage(message, activeParentOrigin);
    }
  };

  const onMessage = async (event: MessageEvent): Promise<void> => {
    if (destroyed) return;
    if (!isOriginAllowed(event.origin, allowedOriginSet)) {
      return;
    }
    if (event.source !== win.parent) {
      return;
    }
    if (!isBridgeRequest(event.data)) {
      return;
    }

    activeParentOrigin = event.origin;
    const request = event.data;

    if (request.command === 'ping' && !options.handlers.ping) {
      postToParent(
        createSuccessResponse(request.id, 'ping', {
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          ready: true,
        }),
      );
      return;
    }

    const handler = options.handlers[request.command] as
      | ((
          payload: HostCommandPayloads[HostCommandType],
        ) => Promise<HostCommandResults[HostCommandType]> | HostCommandResults[HostCommandType])
      | undefined;

    if (!handler) {
      postToParent(
        createErrorResponse(
          request.id,
          request.command,
          'UNSUPPORTED_COMMAND',
          `Command "${request.command}" is not supported by this editor instance.`,
        ),
      );
      return;
    }

    try {
      let normalizedPayload = request.payload;
      if (request.command === 'importKmz') {
        const importPayload = request.payload as HostCommandPayloads['importKmz'];
        normalizedPayload = {
          ...importPayload,
          kmzBytes: asReceivedUint8Array(importPayload.kmzBytes),
        };
      }

      const result = await handler(normalizedPayload);
      if (destroyed) return;

      if (request.command === 'exportKmz') {
        const exportResult = result as HostCommandResults['exportKmz'];
        // Single isolated copy into transferable ArrayBuffer (never detaches editor's store buffer)
        const transferable = toTransferableArrayBuffer(exportResult.kmzBytes);
        const response = createSuccessResponse(request.id, 'exportKmz', {
          ...exportResult,
          kmzBytes: new Uint8Array(transferable),
          sizeBytes: transferable.byteLength,
        });
        postToParent(response, [transferable]);
        return;
      }

      postToParent(
        createSuccessResponse<HostCommandType>(
          request.id,
          request.command,
          result as HostCommandResults[HostCommandType],
        ),
      );
    } catch (err) {
      if (destroyed) return;
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err &&
        typeof err === 'object' &&
        'code' in err &&
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'COMMAND_FAILED';
      postToParent(createErrorResponse(request.id, request.command, code, message));
    }
  };

  win.addEventListener('message', onMessage);

  const emit = <E extends EditorEventType>(event: E, payload: EditorEventPayloads[E]): void => {
    if (event === 'saveRequest') {
      const savePayload = payload as EditorEventPayloads['saveRequest'];
      if (savePayload.kmzBytes) {
        const transferable = toTransferableArrayBuffer(savePayload.kmzBytes);
        const msg = createEventMessage('saveRequest', {
          ...savePayload,
          kmzBytes: new Uint8Array(transferable),
        });
        postToParent(msg, [transferable]);
        return;
      }
    }
    postToParent(createEventMessage(event, payload));
  };

  return {
    get parentOrigin() {
      return activeParentOrigin;
    },
    emit,
    emitReady(capabilities?: string[]) {
      emit('ready', {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        capabilities: capabilities ?? options.capabilities,
      });
    },
    destroy() {
      destroyed = true;
      win.removeEventListener('message', onMessage);
    },
  };
}
