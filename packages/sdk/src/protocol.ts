/** @open-wayline/sdk — Origin-Verified Iframe PostMessage Bridge Protocol */

export const BRIDGE_PROTOCOL_VERSION = '1.0.0' as const;
export const BRIDGE_CHANNEL = 'open-wayline-bridge' as const;

export type EditorTheme = 'dark' | 'light';
export type EditorLocale = 'zh' | 'en';
export type BuiltInBasemapId = 'carto-dark' | 'carto-light' | 'osm' | 'esri-imagery' | 'offline-grid' | 'custom';

export interface BasemapConfig {
  provider: BuiltInBasemapId; url?: string; scheme?: 'xyz' | 'tms';
  attribution?: string; minZoom?: number; maxZoom?: number;
}
export interface BridgeGeoPoint2D { lng: number; lat: number; }
export interface BridgeGeoPoint3D extends BridgeGeoPoint2D { alt: number; }
export interface BridgeNoFlyZone {
  id: string; name: string; polygon: BridgeGeoPoint2D[];
  minAltM?: number; maxAltM?: number; severity?: 'prohibited' | 'restricted' | 'warning'; source?: string;
}
export interface BridgeMissionPayload {
  id?: string; name: string; type: string; droneId?: string; description?: string;
  createdAt?: string; updatedAt?: string; author?: string;
  config?: object; waypoints?: unknown[];
  areaParams?: object; stripParams?: object; facadeParams?: object;
  solidParams?: object; surfaceInspectParams?: object; patrolParams?: object;
  noFlyZones?: BridgeNoFlyZone[]; metadata?: Record<string, unknown>;
}
export interface BridgeSafetyIssue {
  id: string; domain: string; severity: 'error' | 'warning' | 'info';
  code: string; title: string; message: string;
  waypointIndex?: number; position?: BridgeGeoPoint3D;
  actualValue?: number; limitValue?: number; unit?: string; suggestion?: string;
}
export interface BridgeFlightStats {
  totalDistanceM: number; horizontalDistanceM?: number; verticalDistanceM?: number;
  estimatedDurationSec: number; waypointCount: number; photoCount: number;
  estimatedGsdCm?: number; areaSqm?: number;
  minAltitudeM?: number; maxAltitudeM?: number; minAglM?: number;
  estimatedBatteryPct?: number; recommendedBatteries?: number;
}
export interface BridgeDjiComplianceIssue {
  ruleId: string; severity: 'error' | 'warning' | 'info'; message: string;
  file?: 'archive' | 'template.kml' | 'waylines.wpml';
  folderIndex?: number; waypointIndex?: number; actualValue?: number | string; expected?: string;
}
export interface BridgeDjiComplianceReport {
  compliant: boolean; score: number; checkedRules: number; passedRules: number;
  strictTemplate: boolean; issues: BridgeDjiComplianceIssue[]; summary: string;
}
export interface ExportKmzOptions { djiStrictMode?: boolean; }
export interface BridgeErrorPayload { code: string; message: string; details?: unknown; }
export type KmzBinaryData = Uint8Array | ArrayBuffer;

export interface HostCommandPayloads {
  ping: Record<string, never>;
  loadMission: { mission: BridgeMissionPayload };
  getMission: Record<string, never>;
  importKmz: { kmzBytes: KmzBinaryData; fileName?: string };
  exportKmz: { djiStrictMode?: boolean };
  setTheme: { theme: EditorTheme };
  setLocale: { locale: EditorLocale };
  setBasemap: { config: BasemapConfig };
  load3DTiles: { url: string; name?: string };
  setNoFlyZones: { nfzs: BridgeNoFlyZone[] };
}

export interface HostCommandResults {
  ping: { protocolVersion: string; ready: boolean };
  loadMission: { loaded: boolean; missionId?: string };
  getMission: { mission: BridgeMissionPayload | null };
  importKmz: { mission: BridgeMissionPayload; warnings?: string[] };
  exportKmz: {
    kmzBytes: Uint8Array; fileName: string; sizeBytes: number;
    templateKml?: string; waylinesWpml?: string; djiCompliance?: BridgeDjiComplianceReport;
  };
  setTheme: { theme: EditorTheme };
  setLocale: { locale: EditorLocale };
  setBasemap: { provider: BuiltInBasemapId };
  load3DTiles: { loaded: boolean; url: string; name?: string };
  setNoFlyZones: { count: number };
}

export type HostCommandType = keyof HostCommandPayloads;

export interface EditorEventPayloads {
  ready: { protocolVersion: string; capabilities?: string[] };
  missionChange: { mission: BridgeMissionPayload; stats?: BridgeFlightStats };
  saveRequest: { mission: BridgeMissionPayload; kmzBytes?: Uint8Array; fileName?: string };
  validationChange: {
    passed: boolean; errorCount: number; warningCount: number; infoCount?: number;
    issues: BridgeSafetyIssue[]; domainStatus?: Record<string, 'pass' | 'warning' | 'error'>;
  };
  error: BridgeErrorPayload;
}

export type EditorEventType = keyof EditorEventPayloads;

interface BridgeEnvelope { channel: typeof BRIDGE_CHANNEL; version: typeof BRIDGE_PROTOCOL_VERSION; }

export interface BridgeRequestMessage<K extends HostCommandType = HostCommandType> extends BridgeEnvelope {
  kind: 'request'; id: string; command: K; payload: HostCommandPayloads[K];
}
export type BridgeResponseMessage<K extends HostCommandType = HostCommandType> = BridgeEnvelope & (
  | { kind: 'response'; id: string; command: K; ok: true; result: HostCommandResults[K] }
  | { kind: 'response'; id: string; command: K; ok: false; error: BridgeErrorPayload }
);
export interface BridgeEventMessage<E extends EditorEventType = EditorEventType> extends BridgeEnvelope {
  kind: 'event'; event: E; payload: EditorEventPayloads[E];
}
export type BridgeMessage = BridgeRequestMessage | BridgeResponseMessage | BridgeEventMessage;

const VALID_COMMANDS = new Set<string>([
  'ping', 'loadMission', 'getMission', 'importKmz', 'exportKmz',
  'setTheme', 'setLocale', 'setBasemap', 'load3DTiles', 'setNoFlyZones',
]);
const VALID_EVENTS = new Set<string>(['ready', 'missionChange', 'saveRequest', 'validationChange', 'error']);
const ENVELOPE_BASE: BridgeEnvelope = { channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const hasCmdHeader = (d: Record<string, unknown>): boolean =>
  typeof d.id === 'string' && d.id.length > 0 && typeof d.command === 'string' && VALID_COMMANDS.has(d.command);

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (!isRecord(data) || data.channel !== BRIDGE_CHANNEL || typeof data.version !== 'string') return false;
  if (data.kind === 'request') return hasCmdHeader(data) && isRecord(data.payload);
  if (data.kind === 'response') {
    if (!hasCmdHeader(data) || typeof data.ok !== 'boolean') return false;
    return data.ok
      ? 'result' in data && data.result !== undefined
      : isRecord(data.error) && typeof data.error.code === 'string' && typeof data.error.message === 'string';
  }
  return data.kind === 'event' && typeof data.event === 'string' && VALID_EVENTS.has(data.event) && isRecord(data.payload);
}

export const isBridgeRequest = (d: unknown): d is BridgeRequestMessage => isBridgeMessage(d) && d.kind === 'request';
export const isBridgeResponse = (d: unknown): d is BridgeResponseMessage => isBridgeMessage(d) && d.kind === 'response';
export const isBridgeEvent = (d: unknown): d is BridgeEventMessage => isBridgeMessage(d) && d.kind === 'event';

export function normalizeOrigin(urlOrOrigin: string): string {
  const trimmed = urlOrOrigin.trim();
  if (!trimmed || trimmed === '*') {
    throw new Error('Wildcard or empty targetOrigin is forbidden; specify an explicit http(s) origin.');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported origin protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  if (!parsed.origin || parsed.origin === 'null') throw new Error(`Opaque origin is not permitted: "${urlOrOrigin}".`);
  return parsed.origin;
}

export function isOriginAllowed(
  actualOrigin: string,
  expectedOrigins: string | readonly string[] | ReadonlySet<string>,
): boolean {
  if (!actualOrigin || actualOrigin === 'null' || actualOrigin === '*') return false;
  if (expectedOrigins instanceof Set) return expectedOrigins.has(actualOrigin);
  const list = typeof expectedOrigins === 'string' ? [expectedOrigins] : expectedOrigins;
  for (const candidate of list) {
    if (!candidate || candidate === '*' || candidate === 'null') continue;
    try { if (normalizeOrigin(candidate) === actualOrigin) return true; } catch { /* ignore */ }
  }
  return false;
}

export function asReceivedUint8Array(input: KmzBinaryData | number[]): Uint8Array {
  if (input instanceof Uint8Array) {
    return input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
      ? input : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('Expected Uint8Array or ArrayBuffer for binary KMZ data.');
}

export function toTransferableArrayBuffer(input: KmzBinaryData | number[]): ArrayBuffer {
  if (input instanceof Uint8Array) {
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
  }
  if (input instanceof ArrayBuffer) return input.slice(0);
  if (Array.isArray(input)) return Uint8Array.from(input).buffer;
  throw new TypeError('Expected Uint8Array or ArrayBuffer for transferable binary data.');
}

export const toUint8Array = (input: KmzBinaryData | number[]): Uint8Array =>
  new Uint8Array(toTransferableArrayBuffer(input));

export const createRequestMessage = <K extends HostCommandType>(
  id: string, command: K, payload: HostCommandPayloads[K],
): BridgeRequestMessage<K> => ({ ...ENVELOPE_BASE, kind: 'request', id, command, payload });

export const createSuccessResponse = <K extends HostCommandType>(
  id: string, command: K, result: HostCommandResults[K],
): BridgeResponseMessage<K> => ({ ...ENVELOPE_BASE, kind: 'response', id, command, ok: true, result });

export const createErrorResponse = <K extends HostCommandType>(
  id: string, command: K, code: string, message: string, details?: unknown,
): BridgeResponseMessage<K> => ({ ...ENVELOPE_BASE, kind: 'response', id, command, ok: false, error: { code, message, details } });

export const createEventMessage = <E extends EditorEventType>(
  event: E, payload: EditorEventPayloads[E],
): BridgeEventMessage<E> => ({ ...ENVELOPE_BASE, kind: 'event', event, payload });
