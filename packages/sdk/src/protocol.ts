/**
 * @open-wayline/sdk — Origin-Verified Iframe PostMessage Bridge Protocol
 *
 * Clean-room, zero-dependency protocol definitions shared by both:
 * - Host pages embedding OpenWayline via `@open-wayline/sdk`
 * - The embedded OpenWayline web editor (`apps/web`)
 *
 * Structural payload shapes align 1:1 with `@open-wayline/core` domain types
 * (`Mission`, `NoFlyZone`, `FlightStats`, `SafetyReport`, `SafetyIssue`) so
 * TypeScript callers can pass core objects directly without runtime coupling.
 */

export const BRIDGE_PROTOCOL_VERSION = '1.0.0' as const;
export const BRIDGE_CHANNEL = 'open-wayline-bridge' as const;

export type EditorTheme = 'dark' | 'light';
export type EditorLocale = 'zh' | 'en';

export type BuiltInBasemapId =
  | 'carto-dark'
  | 'carto-light'
  | 'osm'
  | 'esri-imagery'
  | 'offline-grid'
  | 'custom';

export interface BasemapConfig {
  /** Built-in basemap identifier, or 'custom' when providing a custom XYZ/TMS URL */
  provider: BuiltInBasemapId;
  /** Custom tile template URL (e.g., https://tiles.example.com/{z}/{x}/{y}.png) */
  url?: string;
  /** Tile coordinate scheme for custom basemaps */
  scheme?: 'xyz' | 'tms';
  /** Attribution string shown on the viewport */
  attribution?: string;
  /** Optional zoom bounds */
  minZoom?: number;
  maxZoom?: number;
}

export interface BridgeGeoPoint2D {
  lng: number;
  lat: number;
}

export interface BridgeGeoPoint3D extends BridgeGeoPoint2D {
  alt: number;
}

/**
 * Matches `@open-wayline/core` `NoFlyZone` structurally in both directions.
 */
export interface BridgeNoFlyZone {
  id: string;
  name: string;
  polygon: BridgeGeoPoint2D[];
  minAltM?: number;
  maxAltM?: number;
  severity?: 'prohibited' | 'restricted' | 'warning';
  source?: string;
}

/**
 * Structural mission shape transferred across the iframe bridge.
 * Directly accepts `@open-wayline/core` `Mission` objects without requiring
 * runtime bundling of `@open-wayline/core` in the host SDK.
 */
export interface BridgeMissionPayload {
  id?: string;
  name: string;
  type: string;
  droneId?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  author?: string;
  config?: object;
  waypoints?: unknown[];
  areaParams?: object;
  stripParams?: object;
  facadeParams?: object;
  solidParams?: object;
  surfaceInspectParams?: object;
  patrolParams?: object;
  noFlyZones?: BridgeNoFlyZone[];
  metadata?: Record<string, unknown>;
}

/**
 * Matches `@open-wayline/core` `SafetyIssue` structurally.
 */
export interface BridgeSafetyIssue {
  id: string;
  domain: string;
  severity: 'error' | 'warning' | 'info';
  code: string;
  title: string;
  message: string;
  waypointIndex?: number;
  position?: BridgeGeoPoint3D;
  actualValue?: number;
  limitValue?: number;
  unit?: string;
  suggestion?: string;
}

/**
 * Matches `@open-wayline/core` `FlightStats` structurally.
 */
export interface BridgeFlightStats {
  totalDistanceM: number;
  horizontalDistanceM?: number;
  verticalDistanceM?: number;
  estimatedDurationSec: number;
  waypointCount: number;
  photoCount: number;
  estimatedGsdCm?: number;
  areaSqm?: number;
  minAltitudeM?: number;
  maxAltitudeM?: number;
  minAglM?: number;
  estimatedBatteryPct?: number;
  recommendedBatteries?: number;
}

/**
 * Matches `@open-wayline/core` `DjiComplianceIssue` structurally.
 */
export interface BridgeDjiComplianceIssue {
  ruleId: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  file?: 'archive' | 'template.kml' | 'waylines.wpml';
  folderIndex?: number;
  waypointIndex?: number;
  actualValue?: number | string;
  expected?: string;
}

/**
 * Matches `@open-wayline/core` `DjiComplianceReport` structurally.
 */
export interface BridgeDjiComplianceReport {
  compliant: boolean;
  score: number;
  checkedRules: number;
  passedRules: number;
  strictTemplate: boolean;
  issues: BridgeDjiComplianceIssue[];
  summary: string;
}

export interface ExportKmzOptions {
  /**
   * When true, strips `<ExtendedData>` from `template.kml` and emits strictly
   * official WPML 1.0.6 templateTypes for DJI Pilot 2 / FlightHub 2 / Dock 2 / Dock 3.
   */
  djiStrictMode?: boolean;
}

export interface BridgeErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export type KmzBinaryData = Uint8Array | ArrayBuffer;

/**
 * Request payloads sent from Host -> Editor iframe
 */
export interface HostCommandPayloads {
  ping: Record<string, never>;
  loadMission: {
    mission: BridgeMissionPayload;
  };
  getMission: Record<string, never>;
  importKmz: {
    /** Binary KMZ archive bytes (ArrayBuffer or Uint8Array) */
    kmzBytes: KmzBinaryData;
    fileName?: string;
  };
  exportKmz: {
    djiStrictMode?: boolean;
  };
  setTheme: {
    theme: EditorTheme;
  };
  setLocale: {
    locale: EditorLocale;
  };
  setBasemap: {
    config: BasemapConfig;
  };
  load3DTiles: {
    url: string;
    name?: string;
  };
  setNoFlyZones: {
    nfzs: BridgeNoFlyZone[];
  };
}

/**
 * Result payloads returned from Editor iframe -> Host for each command
 */
export interface HostCommandResults {
  ping: {
    protocolVersion: string;
    ready: boolean;
  };
  loadMission: {
    loaded: boolean;
    missionId?: string;
  };
  getMission: {
    mission: BridgeMissionPayload | null;
  };
  importKmz: {
    mission: BridgeMissionPayload;
    warnings?: string[];
  };
  exportKmz: {
    kmzBytes: Uint8Array;
    fileName: string;
    sizeBytes: number;
    templateKml?: string;
    waylinesWpml?: string;
    djiCompliance?: BridgeDjiComplianceReport;
  };
  setTheme: {
    theme: EditorTheme;
  };
  setLocale: {
    locale: EditorLocale;
  };
  setBasemap: {
    provider: BuiltInBasemapId;
  };
  load3DTiles: {
    loaded: boolean;
    url: string;
    name?: string;
  };
  setNoFlyZones: {
    count: number;
  };
}

export type HostCommandType = keyof HostCommandPayloads;

/**
 * Asynchronous event payloads pushed from Editor iframe -> Host
 */
export interface EditorEventPayloads {
  ready: {
    protocolVersion: string;
    capabilities?: string[];
  };
  missionChange: {
    mission: BridgeMissionPayload;
    stats?: BridgeFlightStats;
  };
  saveRequest: {
    mission: BridgeMissionPayload;
    kmzBytes?: Uint8Array;
    fileName?: string;
  };
  /** Matches `@open-wayline/core` `SafetyReport` structurally */
  validationChange: {
    passed: boolean;
    errorCount: number;
    warningCount: number;
    infoCount?: number;
    issues: BridgeSafetyIssue[];
    domainStatus?: Record<string, 'pass' | 'warning' | 'error'>;
  };
  error: BridgeErrorPayload;
}

export type EditorEventType = keyof EditorEventPayloads;

export interface BridgeRequestMessage<K extends HostCommandType = HostCommandType> {
  channel: typeof BRIDGE_CHANNEL;
  version: typeof BRIDGE_PROTOCOL_VERSION;
  kind: 'request';
  id: string;
  command: K;
  payload: HostCommandPayloads[K];
}

export type BridgeResponseMessage<K extends HostCommandType = HostCommandType> =
  | {
      channel: typeof BRIDGE_CHANNEL;
      version: typeof BRIDGE_PROTOCOL_VERSION;
      kind: 'response';
      id: string;
      command: K;
      ok: true;
      result: HostCommandResults[K];
    }
  | {
      channel: typeof BRIDGE_CHANNEL;
      version: typeof BRIDGE_PROTOCOL_VERSION;
      kind: 'response';
      id: string;
      command: K;
      ok: false;
      error: BridgeErrorPayload;
    };

export interface BridgeEventMessage<E extends EditorEventType = EditorEventType> {
  channel: typeof BRIDGE_CHANNEL;
  version: typeof BRIDGE_PROTOCOL_VERSION;
  kind: 'event';
  event: E;
  payload: EditorEventPayloads[E];
}

export type BridgeMessage =
  | BridgeRequestMessage
  | BridgeResponseMessage
  | BridgeEventMessage;

const VALID_COMMANDS = new Set<string>([
  'ping',
  'loadMission',
  'getMission',
  'importKmz',
  'exportKmz',
  'setTheme',
  'setLocale',
  'setBasemap',
  'load3DTiles',
  'setNoFlyZones',
]);

const VALID_EVENTS = new Set<string>([
  'ready',
  'missionChange',
  'saveRequest',
  'validationChange',
  'error',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isBridgeMessage(data: unknown): data is BridgeMessage {
  if (!isRecord(data)) return false;
  if (data.channel !== BRIDGE_CHANNEL) return false;
  if (typeof data.version !== 'string') return false;
  if (data.kind === 'request') {
    return (
      typeof data.id === 'string' &&
      data.id.length > 0 &&
      typeof data.command === 'string' &&
      VALID_COMMANDS.has(data.command) &&
      isRecord(data.payload)
    );
  }
  if (data.kind === 'response') {
    if (
      typeof data.id !== 'string' ||
      data.id.length === 0 ||
      typeof data.command !== 'string' ||
      !VALID_COMMANDS.has(data.command) ||
      typeof data.ok !== 'boolean'
    ) {
      return false;
    }
    if (data.ok) {
      return 'result' in data && data.result !== undefined;
    }
    return (
      isRecord(data.error) &&
      typeof data.error.code === 'string' &&
      typeof data.error.message === 'string'
    );
  }
  if (data.kind === 'event') {
    return (
      typeof data.event === 'string' &&
      VALID_EVENTS.has(data.event) &&
      isRecord(data.payload)
    );
  }
  return false;
}

export function isBridgeRequest(data: unknown): data is BridgeRequestMessage {
  return isBridgeMessage(data) && data.kind === 'request';
}

export function isBridgeResponse(data: unknown): data is BridgeResponseMessage {
  return isBridgeMessage(data) && data.kind === 'response';
}

export function isBridgeEvent(data: unknown): data is BridgeEventMessage {
  return isBridgeMessage(data) && data.kind === 'event';
}

/**
 * Extracts a strict normalized origin (e.g. "https://editor.example.com:8443")
 * from an origin or full URL string. Throws if the URL cannot yield a valid
 * non-opaque http/https origin.
 */
export function normalizeOrigin(urlOrOrigin: string): string {
  const trimmed = urlOrOrigin.trim();
  if (!trimmed || trimmed === '*') {
    throw new Error(
      'Wildcard or empty targetOrigin is forbidden; specify an explicit http(s) origin.',
    );
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported origin protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  if (!parsed.origin || parsed.origin === 'null') {
    throw new Error(`Opaque origin is not permitted: "${urlOrOrigin}".`);
  }
  return parsed.origin;
}

/**
 * Strict constant-shape origin match. Never accepts wildcard "*" or opaque "null".
 * When passed a pre-normalized `ReadonlySet<string>`, performs an O(1) lookup
 * with zero `new URL()` allocations on hot `postMessage` paths.
 */
export function isOriginAllowed(
  actualOrigin: string,
  expectedOrigins: string | readonly string[] | ReadonlySet<string>,
): boolean {
  if (!actualOrigin || actualOrigin === 'null' || actualOrigin === '*') {
    return false;
  }
  if (expectedOrigins instanceof Set) {
    return expectedOrigins.has(actualOrigin);
  }
  const list =
    typeof expectedOrigins === 'string'
      ? [expectedOrigins]
      : (expectedOrigins as readonly string[]);
  for (const candidate of list) {
    if (!candidate || candidate === '*' || candidate === 'null') {
      continue;
    }
    try {
      if (normalizeOrigin(candidate) === actualOrigin) {
        return true;
      }
    } catch {
      // Ignore malformed candidate origin
    }
  }
  return false;
}

/**
 * Wraps binary KMZ data already cloned/transferred by `postMessage` into a
 * `Uint8Array` view without performing an extra `ArrayBuffer.slice()` copy.
 */
export function asReceivedUint8Array(input: KmzBinaryData | number[]): Uint8Array {
  if (input instanceof Uint8Array) {
    return input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
      ? input
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input);
  }
  throw new TypeError('Expected Uint8Array or ArrayBuffer for binary KMZ data.');
}

/**
 * Safely converts an ArrayBuffer, Uint8Array, or byte array received via
 * postMessage into a standalone Uint8Array copy.
 */
export function toUint8Array(input: KmzBinaryData | number[]): Uint8Array {
  if (input instanceof Uint8Array) {
    return new Uint8Array(
      input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength),
    );
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input.slice(0));
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input);
  }
  throw new TypeError('Expected Uint8Array or ArrayBuffer for binary KMZ data.');
}

/**
 * Produces an isolated ArrayBuffer copy safe to pass in a postMessage
 * Transferable list without detaching caller-owned buffers.
 */
export function toTransferableArrayBuffer(input: KmzBinaryData | number[]): ArrayBuffer {
  if (input instanceof Uint8Array) {
    return input.buffer.slice(
      input.byteOffset,
      input.byteOffset + input.byteLength,
    ) as ArrayBuffer;
  }
  if (input instanceof ArrayBuffer) {
    return input.slice(0);
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input).buffer;
  }
  throw new TypeError('Expected Uint8Array or ArrayBuffer for transferable binary data.');
}

export function createRequestMessage<K extends HostCommandType>(
  id: string,
  command: K,
  payload: HostCommandPayloads[K],
): BridgeRequestMessage<K> {
  return {
    channel: BRIDGE_CHANNEL,
    version: BRIDGE_PROTOCOL_VERSION,
    kind: 'request',
    id,
    command,
    payload,
  };
}

export function createSuccessResponse<K extends HostCommandType>(
  id: string,
  command: K,
  result: HostCommandResults[K],
): BridgeResponseMessage<K> {
  return {
    channel: BRIDGE_CHANNEL,
    version: BRIDGE_PROTOCOL_VERSION,
    kind: 'response',
    id,
    command,
    ok: true,
    result,
  };
}

export function createErrorResponse<K extends HostCommandType>(
  id: string,
  command: K,
  code: string,
  message: string,
  details?: unknown,
): BridgeResponseMessage<K> {
  return {
    channel: BRIDGE_CHANNEL,
    version: BRIDGE_PROTOCOL_VERSION,
    kind: 'response',
    id,
    command,
    ok: false,
    error: { code, message, details },
  };
}

export function createEventMessage<E extends EditorEventType>(
  event: E,
  payload: EditorEventPayloads[E],
): BridgeEventMessage<E> {
  return {
    channel: BRIDGE_CHANNEL,
    version: BRIDGE_PROTOCOL_VERSION,
    kind: 'event',
    event,
    payload,
  };
}
