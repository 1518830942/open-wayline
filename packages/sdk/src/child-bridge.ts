/**
 * Child-side (editor iframe) origin-verified postMessage bridge helper.
 * SECURITY: Never trusts `?parentOrigin=` or `document.referrer` to expand the allowlist.
 */

import {
  BRIDGE_PROTOCOL_VERSION,
  type BridgeMessage, type EditorEventPayloads, type EditorEventType,
  type HostCommandPayloads, type HostCommandResults, type HostCommandType, type KmzBinaryData,
  asReceivedUint8Array, createErrorResponse, createEventMessage, createSuccessResponse,
  isBridgeRequest, isOriginAllowed, normalizeOrigin, toTransferableArrayBuffer,
} from './protocol.js';

export type ChildCommandHandlers = {
  [K in HostCommandType]?: (payload: HostCommandPayloads[K]) => HostCommandResults[K] | Promise<HostCommandResults[K]>;
};
export interface AttachChildBridgeOptions {
  allowedParentOrigins?: string | readonly string[];
  handlers: ChildCommandHandlers;
  targetWindow?: Window;
  capabilities?: string[];
}
export interface ChildBridgeHandle {
  readonly parentOrigin: string;
  emit<E extends EditorEventType>(event: E, payload: EditorEventPayloads[E]): void;
  emitReady(capabilities?: string[]): void;
  destroy(): void;
}

function resolveAllowedOrigins(explicit?: string | readonly string[], win?: Window): string[] {
  if (explicit !== undefined) {
    const raw = typeof explicit === 'string' ? [explicit] : [...explicit];
    if (!raw.length) throw new Error('allowedParentOrigins must contain at least one explicit http(s) origin.');
    return Array.from(new Set(raw.map(normalizeOrigin)));
  }
  const selfOrigin = win?.location?.origin;
  if (selfOrigin && selfOrigin !== 'null') return [normalizeOrigin(selfOrigin)];
  throw new Error('Unable to determine a strict parent origin for the OpenWayline child bridge. Pass explicit `allowedParentOrigins`.');
}

function resolveInitialParentOrigin(allowed: readonly string[], allowedSet: ReadonlySet<string>, win: Window): string {
  const hint = win.location?.search ? new URLSearchParams(win.location.search).get('parentOrigin') : null;
  if (hint) {
    try {
      const normalized = normalizeOrigin(hint);
      if (isOriginAllowed(normalized, allowedSet)) return normalized;
    } catch { /* ignore malformed hint */ }
  }
  return allowed[0]!;
}

function formatUnknownError(err: unknown): string {
  try {
    return String(err);
  } catch {
    return 'Unknown error';
  }
}

function extractErrorInfo(err: unknown): { code: string; message: string; details?: unknown } {
  let code = 'COMMAND_FAILED';
  let message: string | undefined;
  let details: unknown;
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown; details?: unknown };
    try { if (typeof rec.code === 'string') code = rec.code; } catch { /* ignore */ }
    try { if (typeof rec.message === 'string') message = rec.message; } catch { /* ignore */ }
    try { if ('details' in rec) details = rec.details; } catch { /* ignore */ }
  }
  return { code, message: message ?? formatUnknownError(err), details };
}

function packKmzTransfer(kmzBytes: KmzBinaryData): { bytes: Uint8Array; transfer: [ArrayBuffer] } {
  const buf = toTransferableArrayBuffer(kmzBytes);
  return { bytes: new Uint8Array(buf), transfer: [buf] };
}

export function attachChildBridge(options: AttachChildBridgeOptions): ChildBridgeHandle {
  const win = options.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) throw new Error('attachChildBridge requires a browser Window environment.');

  const allowedOrigins = resolveAllowedOrigins(options.allowedParentOrigins, win);
  const allowedOriginSet: ReadonlySet<string> = new Set(allowedOrigins);
  let activeParentOrigin = resolveInitialParentOrigin(allowedOrigins, allowedOriginSet, win);
  let destroyed = false;

  const postToParent = (message: BridgeMessage, transfer?: Transferable[]): void => {
    if (destroyed || !win.parent || win.parent === win) return;
    if (transfer?.length) win.parent.postMessage(message, activeParentOrigin, transfer);
    else win.parent.postMessage(message, activeParentOrigin);
  };

  const safePostToParent = (message: BridgeMessage, transfer?: Transferable[]): void => {
    try { postToParent(message, transfer); } catch { /* detached parent or uncloneable payload */ }
  };

  const onMessage = async (event: MessageEvent): Promise<void> => {
    if (destroyed || !isOriginAllowed(event.origin, allowedOriginSet) || event.source !== win.parent || !isBridgeRequest(event.data)) return;
    activeParentOrigin = normalizeOrigin(event.origin);
    const { id, command, payload } = event.data;

    if (command === 'ping' && !options.handlers.ping) {
      return safePostToParent(createSuccessResponse(id, 'ping', { protocolVersion: BRIDGE_PROTOCOL_VERSION, ready: true }));
    }
    const handler = options.handlers[command] as
      | ((p: HostCommandPayloads[HostCommandType]) => Promise<HostCommandResults[HostCommandType]> | HostCommandResults[HostCommandType])
      | undefined;
    if (!handler) {
      return safePostToParent(createErrorResponse(id, command, 'UNSUPPORTED_COMMAND', `Command "${command}" is not supported by this editor instance.`));
    }

    try {
      const normalized = command === 'importKmz'
        ? { ...(payload as HostCommandPayloads['importKmz']), kmzBytes: asReceivedUint8Array((payload as HostCommandPayloads['importKmz']).kmzBytes) }
        : payload;
      const result = await handler(normalized);
      if (destroyed) return;

      if (command === 'exportKmz') {
        const exportRes = result as HostCommandResults['exportKmz'];
        const { bytes, transfer } = packKmzTransfer(exportRes.kmzBytes);
        return postToParent(createSuccessResponse(id, 'exportKmz', { ...exportRes, kmzBytes: bytes, sizeBytes: bytes.byteLength }), transfer);
      }
      postToParent(createSuccessResponse<HostCommandType>(id, command, result as HostCommandResults[HostCommandType]));
    } catch (err) {
      if (destroyed) return;
      const { code, message, details } = extractErrorInfo(err);
      try {
        postToParent(createErrorResponse(id, command, code, message, details));
      } catch {
        if (details !== undefined) safePostToParent(createErrorResponse(id, command, code, message));
      }
    }
  };

  win.addEventListener('message', onMessage);

  const emit = <E extends EditorEventType>(event: E, payload: EditorEventPayloads[E]): void => {
    if (event === 'saveRequest') {
      const savePayload = payload as EditorEventPayloads['saveRequest'];
      if (savePayload.kmzBytes) {
        const { bytes, transfer } = packKmzTransfer(savePayload.kmzBytes);
        return postToParent(createEventMessage('saveRequest', { ...savePayload, kmzBytes: bytes }), transfer);
      }
    }
    postToParent(createEventMessage(event, payload));
  };

  return {
    get parentOrigin() { return activeParentOrigin; },
    emit,
    emitReady(capabilities?: string[]) {
      emit('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION, capabilities: capabilities ?? options.capabilities });
    },
    destroy() { destroyed = true; win.removeEventListener('message', onMessage); },
  };
}
