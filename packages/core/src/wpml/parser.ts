import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  strFromU8,
} from 'fflate';
import { findDroneByWpmlEnum, getDroneProfile } from '../drones.js';
import { getEgm96UndulationM, isValidWgs84Coord } from '../geodesy.js';
import { planMission } from '../planners/index.js';
import { computeFlightStats } from '../stats.js';
import type {
  ExitOnRcLostAction,
  FinishAction,
  FlyToWaylineMode,
  GeoPoint2D,
  GeoPoint3D,
  GimbalPitchMode,
  HeightMode,
  Mission,
  MissionGlobalConfig,
  MissionType,
  ParseKmzResult,
  RcLostAction,
  SegmentActionTrigger,
  Waypoint,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '../types.js';

/** Hard security limits against ZIP bombs and malformed archives (C-01) */
export const MAX_KMZ_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_KMZ_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_KMZ_ENTRIES = 256;
export const MAX_KMZ_COMPRESSION_RATIO = 200;

/** String-typed WPML/KML tags that must NEVER be coerced into JS numbers (e.g. "001" -> 1, C-08) */
const STRING_ONLY_TAGS = new Set([
  'name',
  'value',
  'wpml:author',
  'wpml:fileSuffix',
  'wpml:directoryName',
  'wpml:actionUUID',
  'wpml:orientedFilePath',
  'wpml:orientedFileMD5',
  'wpml:payloadLensIndex',
  'wpml:targetDetectionTypes',
  'wpml:takeOffRefPoint',
  'wpml:waypointPoiPoint',
  'coordinates',
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: true,
  trimValues: true,
  tagValueProcessor: (tagName, tagValue) => {
    if (STRING_ONLY_TAGS.has(tagName)) {
      return undefined; // Preserve raw string untouched
    }
    return tagValue;
  },
  isArray: (tagName) =>
    tagName === 'Folder' ||
    tagName === 'Placemark' ||
    tagName === 'Data' ||
    tagName === 'wpml:actionGroup' ||
    tagName === 'wpml:action',
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function num(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function safeIsoFromUnixMs(raw: unknown, fallbackIso: string): string {
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < -8.64e15 || ms > 8.64e15) {
    return fallbackIso;
  }
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : fallbackIso;
}

function parseLatLngAltTriplet(raw: unknown): GeoPoint3D | undefined {
  if (typeof raw !== 'string') return undefined;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length >= 2 && isValidWgs84Coord(parts[1], parts[0])) {
    return {
      lat: parts[0],
      lng: parts[1],
      alt: Number.isFinite(parts[2]) ? parts[2] : 0,
    };
  }
  return undefined;
}

/**
 * Parses a KML `<coordinates>` list (`lng,lat[,alt]`).
 * Only strips duplicate closing vertices when `isClosedRing` is true (Polygon LinearRing),
 * preserving closed LineString routes (C-08).
 */
function parseKmlCoordinatesList(
  raw: unknown,
  isClosedRing = false,
): GeoPoint2D[] {
  if (typeof raw !== 'string') return [];
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const pts: GeoPoint2D[] = [];
  for (const token of tokens) {
    const parts = token.split(',').map((s) => Number(s.trim()));
    if (parts.length >= 2 && isValidWgs84Coord(parts[0], parts[1])) {
      pts.push({ lng: parts[0], lat: parts[1] });
    }
  }
  if (
    isClosedRing &&
    pts.length > 3 &&
    Math.abs(pts[0].lng - pts[pts.length - 1].lng) < 1e-9 &&
    Math.abs(pts[0].lat - pts[pts.length - 1].lat) < 1e-9
  ) {
    pts.pop();
  }
  return pts;
}

function parseSingleActionGroup(
  grp: Record<string, unknown>,
  offset: number,
): WaypointAction[] {
  const actions: WaypointAction[] = [];
  for (const act of asArray<Record<string, unknown>>(
    grp['wpml:action'] as Record<string, unknown>[],
  )) {
    const func = String(act['wpml:actionActuatorFunc'] ?? '') as WaypointActionType;
    const param = (act['wpml:actionActuatorFuncParam'] ?? {}) as Record<
      string,
      unknown
    >;
    if (!func) continue;

    const parsed: WaypointAction = {
      id: String(param['wpml:actionUUID'] ?? `parsed_act_${offset + actions.length}`),
      type: func,
    };

    if (param['wpml:gimbalPitchRotateAngle'] !== undefined) {
      parsed.gimbalPitchDeg = num(param['wpml:gimbalPitchRotateAngle'], 0);
    }
    if (param['wpml:gimbalYawRotateAngle'] !== undefined) {
      parsed.gimbalYawDeg = num(param['wpml:gimbalYawRotateAngle'], 0);
    }
    if (param['wpml:gimbalRollRotateAngle'] !== undefined) {
      parsed.gimbalRollDeg = num(param['wpml:gimbalRollRotateAngle'], 0);
    }
    if (param['wpml:aircraftHeading'] !== undefined) {
      parsed.aircraftHeadingDeg = num(param['wpml:aircraftHeading'], 0);
    }
    if (param['wpml:focalLength'] !== undefined) {
      parsed.focalLengthMm = num(param['wpml:focalLength'], 0);
    }
    if (param['wpml:isUseFocalFactor'] !== undefined) {
      parsed.useFocalFactor = num(param['wpml:isUseFocalFactor'], 0) === 1;
      if (parsed.useFocalFactor && parsed.focalLengthMm !== undefined) {
        parsed.zoomRatio = parsed.focalLengthMm;
      }
    }
    if (param['wpml:hoverTime'] !== undefined) {
      parsed.hoverTimeSec = num(param['wpml:hoverTime'], 2);
    }
    if (param['wpml:fileSuffix'] !== undefined) {
      parsed.fileSuffix = String(param['wpml:fileSuffix']);
    }
    if (param['wpml:directoryName'] !== undefined) {
      parsed.directoryName = String(param['wpml:directoryName']);
    }
    if (param['wpml:payloadLensIndex'] !== undefined) {
      parsed.payloadLensIndex = String(param['wpml:payloadLensIndex']);
    }
    if (param['wpml:panoShotSubMode'] !== undefined) {
      parsed.panoMode = String(
        param['wpml:panoShotSubMode'],
      ) as WaypointAction['panoMode'];
    }
    if (param['wpml:orientedPhotoMode'] !== undefined) {
      parsed.orientedPhotoMode = String(
        param['wpml:orientedPhotoMode'],
      ) as WaypointAction['orientedPhotoMode'];
    }

    actions.push(parsed);
  }
  return actions;
}

function parseActionGroups(
  rawGroups: unknown,
  folderStartIdx: number,
  passIndex: number,
): { actions: WaypointAction[]; triggers: SegmentActionTrigger[] } {
  const actions: WaypointAction[] = [];
  const triggers: SegmentActionTrigger[] = [];
  for (const grp of asArray<Record<string, unknown>>(
    rawGroups as Record<string, unknown>[],
  )) {
    const trigger = (grp['wpml:actionTrigger'] ?? {}) as Record<string, unknown>;
    const triggerType = String(trigger['wpml:actionTriggerType'] ?? '');
    const parsed = parseSingleActionGroup(grp, actions.length);

    if (
      (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') &&
      parsed.length > 0
    ) {
      triggers.push({
        startIndex: folderStartIdx + Math.max(0, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
        endIndex: folderStartIdx + Math.max(0, Math.floor(num(grp['wpml:actionGroupEndIndex'], 0))),
        triggerType,
        triggerParam: Math.max(0.1, num(trigger['wpml:actionTriggerParam'], 10)),
        action: parsed[0],
        passIndex,
      });
    } else {
      actions.push(...parsed);
    }
  }
  return { actions, triggers };
}

function parseWaypointsFromFolders(
  folders: Array<Record<string, unknown>>,
  defaultSpeed: number,
  defaultTurnMode: WaypointTurnMode,
): { waypoints: Waypoint[]; actionTriggers: SegmentActionTrigger[] } {
  const waypoints: Waypoint[] = [];
  const actionTriggers: SegmentActionTrigger[] = [];

  for (let fIdx = 0; fIdx < folders.length; fIdx++) {
    const folder = folders[fIdx];
    const folderTurnMode =
      (folder['wpml:globalWaypointTurnMode'] as WaypointTurnMode) ??
      defaultTurnMode;
    const placemarks = asArray<Record<string, unknown>>(
      folder['Placemark'] as Record<string, unknown>[],
    );
    const folderStartIdx = waypoints.length;

    for (const pm of placemarks) {
      const pointObj = pm['Point'] as Record<string, unknown> | undefined;
      if (!pointObj || !pointObj['coordinates']) continue;
      const coords = parseKmlCoordinatesList(String(pointObj['coordinates']), false);
      if (coords.length === 0) continue;

      const headingParam = (pm['wpml:waypointHeadingParam'] ?? {}) as Record<
        string,
        unknown
      >;
      const turnParam = (pm['wpml:waypointTurnParam'] ?? {}) as Record<
        string,
        unknown
      >;
      const gimbalParam = (pm['wpml:waypointGimbalHeadingParam'] ?? {}) as Record<
        string,
        unknown
      >;

      const alt =
        pm['wpml:height'] !== undefined
          ? num(pm['wpml:height'], 50)
          : num(pm['wpml:executeHeight'], 50);

      const gimbalPitch =
        pm['wpml:gimbalPitchAngle'] !== undefined
          ? num(pm['wpml:gimbalPitchAngle'], -45)
          : gimbalParam['wpml:waypointGimbalPitchAngle'] !== undefined
            ? num(gimbalParam['wpml:waypointGimbalPitchAngle'], -45)
            : undefined;

      const gimbalYaw =
        gimbalParam['wpml:waypointGimbalYawAngle'] !== undefined
          ? num(gimbalParam['wpml:waypointGimbalYawAngle'], 0)
          : undefined;

      const poiPoint = parseLatLngAltTriplet(headingParam['wpml:waypointPoiPoint']);
      const rawHeadingMode = String(
        headingParam['wpml:waypointHeadingMode'] ?? 'followWayline',
      );
      const headingMode: WaypointHeadingMode =
        rawHeadingMode === 'towardsPOI'
          ? 'towardPOI'
          : (rawHeadingMode as WaypointHeadingMode);

      const pmGroups = parseActionGroups(pm['wpml:actionGroup'], folderStartIdx, fIdx);
      actionTriggers.push(...pmGroups.triggers);

      const idx = waypoints.length;
      waypoints.push({
        id: `wp_imported_${idx}`,
        index: idx,
        lng: coords[0].lng,
        lat: coords[0].lat,
        alt,
        ellipsoidAlt:
          pm['wpml:ellipsoidHeight'] !== undefined
            ? num(pm['wpml:ellipsoidHeight'], alt)
            : undefined,
        speedMs: num(pm['wpml:waypointSpeed'], defaultSpeed),
        useGlobalSpeed: pm['wpml:useGlobalSpeed'] === 1,
        headingDeg:
          headingParam['wpml:waypointHeadingAngle'] !== undefined
            ? num(headingParam['wpml:waypointHeadingAngle'], 0)
            : undefined,
        headingMode,
        poiPoint,
        turnMode:
          (turnParam['wpml:waypointTurnMode'] as WaypointTurnMode) ??
          folderTurnMode,
        turnDampingDistM:
          turnParam['wpml:waypointTurnDampingDist'] !== undefined
            ? num(turnParam['wpml:waypointTurnDampingDist'], 0)
            : undefined,
        useStraightLine: pm['wpml:useStraightLine'] !== 0,
        gimbalPitchDeg: gimbalPitch,
        gimbalYawDeg: gimbalYaw,
        actions: pmGroups.actions,
        passIndex: fIdx,
      });
    }

    // Also attach Folder-level `<wpml:actionGroup>` definitions (both discrete and continuous triggers)
    const folderCount = waypoints.length - folderStartIdx;
    if (folderCount > 0 && folder['wpml:actionGroup']) {
      for (const grp of asArray<Record<string, unknown>>(
        folder['wpml:actionGroup'] as Record<string, unknown>[],
      )) {
        const trigger = (grp['wpml:actionTrigger'] ?? {}) as Record<string, unknown>;
        const triggerType = String(trigger['wpml:actionTriggerType'] ?? '');
        const parsedActs = parseSingleActionGroup(grp, 0);
        if (
          (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') &&
          parsedActs.length > 0
        ) {
          actionTriggers.push({
            startIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
              ),
            endIndex:
              folderStartIdx +
              Math.max(
                0,
                Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupEndIndex'], 0))),
              ),
            triggerType,
            triggerParam: Math.max(0.1, num(trigger['wpml:actionTriggerParam'], 10)),
            action: parsedActs[0],
            passIndex: fIdx,
          });
          continue;
        }
        const startLocal = Math.max(
          0,
          Math.min(folderCount - 1, Math.floor(num(grp['wpml:actionGroupStartIndex'], 0))),
        );
        const targetWp = waypoints[folderStartIdx + startLocal];
        if (targetWp) {
          targetWp.actions.push(
            ...parseSingleActionGroup(grp, targetWp.actions.length),
          );
        }
      }
    }
  }

  return { waypoints, actionTriggers };
}

function validateSafeArchiveEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error('Invalid KMZ archive: empty or null-byte entry path');
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\') || rawName.includes('\\')) {
    throw new Error(`Invalid KMZ archive: unsafe path "${rawName}"`);
  }
  if (/^[a-zA-Z]:/.test(rawName)) {
    throw new Error(`Invalid KMZ archive: absolute drive path "${rawName}"`);
  }
  const segments = rawName.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Invalid KMZ archive: path traversal detected in "${rawName}"`);
    }
  }
  return rawName.replace(/^(?:\.\/)+/, '');
}

/**
 * Safely unzips a KMZ archive using streaming decompression with strict caps on:
 * - compressed payload size
 * - entry count
 * - path traversal
 * - cumulative uncompressed bytes & extreme zip-bomb expansion ratio (C-01)
 */
export function safeUnzipKmz(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.byteLength === 0) {
    throw new Error('Failed to unzip KMZ archive: empty buffer');
  }
  if (bytes.byteLength > MAX_KMZ_COMPRESSED_BYTES) {
    throw new Error(
      `KMZ archive exceeds maximum compressed size (${MAX_KMZ_COMPRESSED_BYTES} bytes).`,
    );
  }

  const entries: Record<string, Uint8Array> = {};
  let entryCount = 0;
  let totalUncompressedBytes = 0;

  const unzip = new Unzip();
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  unzip.onfile = (file) => {
    entryCount += 1;
    if (entryCount > MAX_KMZ_ENTRIES) {
      throw new Error(
        `KMZ archive rejected: exceeds maximum entry count (${MAX_KMZ_ENTRIES}).`,
      );
    }

    const safeName = validateSafeArchiveEntryPath(file.name);
    if (safeName.endsWith('/')) {
      return; // Directory entry
    }

    if (
      typeof file.originalSize === 'number' &&
      file.originalSize > MAX_KMZ_UNCOMPRESSED_BYTES
    ) {
      throw new Error(
        `KMZ archive rejected: entry "${safeName}" exceeds uncompressed limit (${MAX_KMZ_UNCOMPRESSED_BYTES} bytes).`,
      );
    }

    const chunks: Uint8Array[] = [];
    let fileBytes = 0;

    file.ondata = (err, chunk, final) => {
      if (err) {
        throw new Error(`Failed to decompress KMZ entry "${safeName}": ${err.message}`);
      }
      fileBytes += chunk.byteLength;
      totalUncompressedBytes += chunk.byteLength;

      if (totalUncompressedBytes > MAX_KMZ_UNCOMPRESSED_BYTES) {
        throw new Error(
          `KMZ archive rejected: uncompressed size exceeds limit (${MAX_KMZ_UNCOMPRESSED_BYTES} bytes).`,
        );
      }
      if (
        totalUncompressedBytes > 1024 * 1024 &&
        totalUncompressedBytes / Math.max(1, bytes.byteLength) >
          MAX_KMZ_COMPRESSION_RATIO
      ) {
        throw new Error(
          `KMZ archive rejected: suspicious compression ratio (possible ZIP bomb).`,
        );
      }

      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
      if (final) {
        const merged = new Uint8Array(fileBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        entries[safeName] = merged;
      }
    };

    file.start();
  };

  try {
    unzip.push(bytes, true);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('KMZ archive rejected:') ||
        err.message.startsWith('Invalid KMZ archive:'))
    ) {
      throw err;
    }
    throw new Error(
      `Failed to unzip KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return entries;
}

function findStrictWpmlEntry(
  entries: Record<string, Uint8Array>,
  expectedBaseName: 'template.kml' | 'waylines.wpml',
): { key: string; bytes: Uint8Array } | undefined {
  const allowedPaths = new Set([
    `wpmz/${expectedBaseName}`,
    expectedBaseName,
  ]);
  for (const [k, v] of Object.entries(entries)) {
    if (allowedPaths.has(k.toLowerCase())) {
      return { key: k, bytes: v };
    }
  }
  return undefined;
}

function parseValidatedXml(xml: string, label: string): Record<string, unknown> {
  const validation = XMLValidator.validate(xml);
  if (validation !== true) {
    throw new Error(
      `Malformed XML in ${label}: ${validation.err.msg} (line ${validation.err.line})`,
    );
  }
  return xmlParser.parse(xml) as Record<string, unknown>;
}

/**
 * Parses a WPML 1.0.6 `.kmz` archive back into a canonical OpenWayline `Mission`.
 * Restores OpenWayline missions losslessly via KML `<ExtendedData>`, and cleanly
 * parses external third-party WPML 1.0.6 `.kmz` files that lack `<ExtendedData>`.
 */
export function parseKmzToMission(
  input: Uint8Array | ArrayBuffer,
): ParseKmzResult {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const warnings: string[] = [];

  const entries = safeUnzipKmz(bytes);

  const templateEntry = findStrictWpmlEntry(entries, 'template.kml');
  const waylinesEntry = findStrictWpmlEntry(entries, 'waylines.wpml');

  if (!templateEntry && !waylinesEntry) {
    throw new Error(
      'Invalid WPML KMZ archive: neither wpmz/template.kml nor wpmz/waylines.wpml was found.',
    );
  }

  const templateKml = templateEntry ? strFromU8(templateEntry.bytes) : '';
  const waylinesWpml = waylinesEntry ? strFromU8(waylinesEntry.bytes) : '';

  if (!templateEntry) {
    warnings.push(
      'Archive is missing wpmz/template.kml; reconstructed from waylines.wpml.',
    );
  }
  if (!waylinesEntry) {
    warnings.push(
      'Archive is missing wpmz/waylines.wpml; compiled from template.kml.',
    );
  }

  const parsedTemplate = templateKml
    ? parseValidatedXml(templateKml, 'wpmz/template.kml')
    : null;
  const parsedWaylines = waylinesWpml
    ? parseValidatedXml(waylinesWpml, 'wpmz/waylines.wpml')
    : null;

  const tplDoc = (parsedTemplate?.kml as Record<string, unknown> | undefined)
    ?.Document as Record<string, unknown> | undefined;
  const wlDoc = (parsedWaylines?.kml as Record<string, unknown> | undefined)
    ?.Document as Record<string, unknown> | undefined;

  if (!tplDoc && !wlDoc) {
    throw new Error(
      'Invalid WPML XML: missing <kml><Document> root structure.',
    );
  }

  // 1. Check for lossless OpenWayline ExtendedData envelope
  const extData = tplDoc?.ExtendedData as Record<string, unknown> | undefined;
  if (extData) {
    const dataItems = asArray<Record<string, unknown>>(
      extData.Data as Record<string, unknown>[],
    );
    const missionData = dataItems.find(
      (d) => d['@_name'] === 'openwayline:mission',
    );
    if (missionData && typeof missionData.value === 'string') {
      try {
        const restored = JSON.parse(missionData.value) as Mission;
        if (restored && restored.type && restored.config) {
          const compiled = planMission(restored);
          return {
            mission: restored,
            templateKml,
            waylinesWpml,
            compiled,
            warnings,
          };
        }
      } catch {
        warnings.push(
          'Found openwayline:mission ExtendedData but failed to parse JSON; falling back to WPML XML reconstruction.',
        );
      }
    }
  }

  // 2. Clean external WPML 1.0.6 XML reconstruction (no ExtendedData required)
  const doc = tplDoc ?? wlDoc ?? {};
  const missionCfg = (doc['wpml:missionConfig'] ??
    wlDoc?.['wpml:missionConfig'] ??
    {}) as Record<string, unknown>;
  const droneInfo = (missionCfg['wpml:droneInfo'] ?? {}) as Record<
    string,
    unknown
  >;
  const payloadInfo = (missionCfg['wpml:payloadInfo'] ?? {}) as Record<
    string,
    unknown
  >;

  const drone =
    droneInfo['wpml:droneEnumValue'] !== undefined
      ? findDroneByWpmlEnum(
          num(droneInfo['wpml:droneEnumValue'], 0),
          num(droneInfo['wpml:droneSubEnumValue'], 0),
          payloadInfo['wpml:payloadEnumValue'] !== undefined
            ? num(payloadInfo['wpml:payloadEnumValue'], 0)
            : undefined,
        )
      : getDroneProfile('generic');

  const tplFolders = asArray<Record<string, unknown>>(
    tplDoc?.Folder as Record<string, unknown>[],
  );
  const wlFolders = asArray<Record<string, unknown>>(
    wlDoc?.Folder as Record<string, unknown>[],
  );
  const primaryFolder = tplFolders[0] ?? wlFolders[0] ?? {};
  const primaryWlFolder = wlFolders[0] ?? {};

  const coordSys = (primaryFolder['wpml:waylineCoordinateSysParam'] ??
    {}) as Record<string, unknown>;

  let rawTemplateType = String(primaryFolder['wpml:templateType'] ?? 'waypoint');
  // External DJI facade missions may use templateType=mapping2d + facadeWaylineEnable=1 (C-08)
  if (
    rawTemplateType === 'mapping2d' &&
    num(primaryFolder['wpml:facadeWaylineEnable'], 0) === 1
  ) {
    rawTemplateType = 'facade';
  }

  const allowedTypes: MissionType[] = [
    'waypoint',
    'mapping2d',
    'mapping3d',
    'mappingStrip',
    'facade',
    'mappingPrism',
    'mappingCylinder',
    'targetDetection',
  ];
  const missionType: MissionType = allowedTypes.includes(
    rawTemplateType as MissionType,
  )
    ? (rawTemplateType as MissionType)
    : 'waypoint';

  const allowedHeights: HeightMode[] = [
    'relativeToStartPoint',
    'EGM96',
    'WGS84',
    'aboveGroundLevel',
    'realTimeFollowSurface',
  ];

  const tplHeightModeRaw = String(coordSys['wpml:heightMode'] ?? '');
  const execHeightModeRaw = String(
    primaryWlFolder['wpml:executeHeightMode'] ??
      primaryFolder['wpml:executeHeightMode'] ??
      '',
  );

  const tplHeightMode: HeightMode | undefined = allowedHeights.includes(
    tplHeightModeRaw as HeightMode,
  )
    ? (tplHeightModeRaw as HeightMode)
    : undefined;
  const execHeightMode: HeightMode | undefined = allowedHeights.includes(
    execHeightModeRaw as HeightMode,
  )
    ? (execHeightModeRaw as HeightMode)
    : undefined;

  let heightMode: HeightMode =
    tplHeightMode ?? execHeightMode ?? 'relativeToStartPoint';

  const globalSpeedMs = num(
    primaryFolder['wpml:autoFlightSpeed'],
    drone.flight.defaultSpeedMs,
  );
  const globalAltitudeM = num(
    primaryFolder['wpml:globalHeight'] ?? coordSys['wpml:globalShootHeight'],
    60,
  );
  const globalTurnMode: WaypointTurnMode =
    (primaryFolder['wpml:globalWaypointTurnMode'] as WaypointTurnMode) ??
    'toPointAndStopWithDiscontinuityCurvature';

  const tplParsed =
    tplFolders.length > 0
      ? parseWaypointsFromFolders(tplFolders, globalSpeedMs, globalTurnMode)
      : { waypoints: [], actionTriggers: [] };
  const wlParsed =
    wlFolders.length > 0
      ? parseWaypointsFromFolders(wlFolders, globalSpeedMs, globalTurnMode)
      : { waypoints: [], actionTriggers: [] };
  const tplWaypoints = tplParsed.waypoints;
  const wlWaypoints = wlParsed.waypoints;
  const importedTriggers =
    wlParsed.actionTriggers.length > 0
      ? wlParsed.actionTriggers
      : tplParsed.actionTriggers;

  // Reconcile altitude datum between template.kml and waylines.wpml (C-04)
  let waylineWaypoints: Waypoint[];
  if (tplWaypoints.length > 0 && (missionType === 'waypoint' || wlWaypoints.length === 0)) {
    // Prefer template.kml heights (already expressed in tplHeightMode) and merge executable actions if missing
    waylineWaypoints = tplWaypoints.map((tw, i) => {
      const ww = wlWaypoints[i];
      if (!ww) return tw;
      return {
        ...tw,
        actions: tw.actions.length > 0 ? tw.actions : ww.actions,
        poiPoint: tw.poiPoint ?? ww.poiPoint,
        headingDeg: tw.headingDeg ?? ww.headingDeg,
        gimbalPitchDeg: tw.gimbalPitchDeg ?? ww.gimbalPitchDeg,
        gimbalYawDeg: tw.gimbalYawDeg ?? ww.gimbalYawDeg,
      };
    });
  } else {
    waylineWaypoints = wlWaypoints;
    if (
      waylineWaypoints.length > 0 &&
      tplHeightMode &&
      execHeightMode &&
      tplHeightMode !== execHeightMode
    ) {
      if (tplHeightMode === 'EGM96' && execHeightMode === 'WGS84') {
        // Convert WGS84 executeHeight back to EGM96 orthometric height to prevent double geoid shift
        waylineWaypoints = waylineWaypoints.map((wp) => ({
          ...wp,
          ellipsoidAlt: wp.alt,
          alt: Number((wp.alt - getEgm96UndulationM(wp.lat, wp.lng)).toFixed(3)),
        }));
      } else if (
        (tplHeightMode === 'aboveGroundLevel' ||
          tplHeightMode === 'relativeToStartPoint') &&
        execHeightMode === 'WGS84'
      ) {
        // Cannot invert WGS84 execution altitude back to AGL without the original DEM;
        // preserve exact 3D altitude by adopting WGS84 datum.
        heightMode = 'WGS84';
        warnings.push(
          `External KMZ had template heightMode="${tplHeightMode}" with waylines executeHeightMode="WGS84" and no template waypoint heights; imported using WGS84 datum to preserve exact 3D altitude.`,
        );
      }
    }
  }

  let takeoffPoint: GeoPoint3D = {
    lng: waylineWaypoints[0]?.lng ?? 0,
    lat: waylineWaypoints[0]?.lat ?? 0,
    alt: 0,
  };
  const parsedTakeoff = parseLatLngAltTriplet(missionCfg['wpml:takeOffRefPoint']);
  if (parsedTakeoff) {
    takeoffPoint = parsedTakeoff;
  }

  const config: MissionGlobalConfig = {
    takeoffPoint,
    heightMode,
    globalAltitudeM,
    globalSpeedMs,
    takeoffSecurityHeightM: num(missionCfg['wpml:takeOffSecurityHeight'], 20),
    transitionalSpeedMs: num(missionCfg['wpml:globalTransitionalSpeed'], 10),
    flyToWaylineMode:
      (missionCfg['wpml:flyToWaylineMode'] as FlyToWaylineMode) ?? 'safely',
    finishAction: (missionCfg['wpml:finishAction'] as FinishAction) ?? 'goHome',
    exitOnRcLost:
      (missionCfg['wpml:exitOnRCLost'] as RcLostAction) ?? 'executeLostAction',
    executeRcLostAction:
      (missionCfg['wpml:executeRCLostAction'] as ExitOnRcLostAction) ?? 'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode,
    gimbalPitchMode:
      (primaryFolder['wpml:gimbalPitchMode'] as GimbalPitchMode) ??
      'usePointSetting',
    autoRthAltitudeM: num(missionCfg['wpml:globalRTHHeight'], 100),
  };

  const nowIso = new Date().toISOString();
  const createIso =
    doc['wpml:createTime'] !== undefined
      ? safeIsoFromUnixMs(doc['wpml:createTime'], nowIso)
      : nowIso;
  const updateIso =
    doc['wpml:updateTime'] !== undefined
      ? safeIsoFromUnixMs(doc['wpml:updateTime'], createIso)
      : createIso;

  const docName =
    typeof doc['name'] === 'string' && doc['name'].trim().length > 0
      ? doc['name'].trim()
      : undefined;

  const mission: Mission = {
    id: `imported_${Date.now()}`,
    name:
      docName ??
      (doc['wpml:author']
        ? `Imported WPML (${missionType})`
        : 'Imported Mission'),
    type: missionType,
    droneId: drone.id,
    createdAt: createIso,
    updatedAt: updateIso,
    author: doc['wpml:author'] ? String(doc['wpml:author']) : 'Imported',
    config,
    waypoints: waylineWaypoints,
  };

  // Extract polygon/polyline template parameters when importing external template.kml
  const primaryPlacemarks = asArray<Record<string, unknown>>(
    primaryFolder['Placemark'] as Record<string, unknown>[],
  );
  const firstPm = primaryPlacemarks[0];

  if (missionType === 'mapping2d' || missionType === 'mapping3d') {
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates, true);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (polygon.length >= 3) {
      mission.areaParams = {
        polygon,
        altitudeM: globalAltitudeM,
        frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 80),
        sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
        flightAngleDeg: num(primaryFolder['wpml:direction'], 0),
        marginM: num(primaryFolder['wpml:margin'], 0),
        gimbalPitchDeg: missionType === 'mapping3d' ? -45 : -90,
        elevationOptimize: primaryFolder['wpml:elevationOptimizeEnable'] === 1,
        obliqueMode: missionType === 'mapping3d',
        obliqueGimbalPitchDeg: num(primaryFolder['wpml:inclinedGimbalPitch'], -45),
        obliqueSpeedMs: num(
          primaryFolder['wpml:inclinedFlightSpeed'],
          globalSpeedMs,
        ),
        shootMode:
          primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Area template lacked polygon coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'mappingStrip') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const polyline = parseKmlCoordinatesList(lineNode?.coordinates, false);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (polyline.length >= 2) {
      mission.stripParams = {
        polyline,
        leftExtendM: num(primaryFolder['wpml:leftExtend'], 50),
        rightExtendM: num(primaryFolder['wpml:rightExtend'], 50),
        altitudeM: globalAltitudeM,
        frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 80),
        sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
        cuttingDistanceM: num(primaryFolder['wpml:cuttingDistance'], 0),
        includeCenterLine: primaryFolder['wpml:includeCenterEnable'] === 1,
        gimbalPitchDeg: -90,
        shootMode:
          primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Strip template lacked polyline coordinates; imported as waypoint mission.',
      );
    }
  } else if (missionType === 'facade') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const baseline = lineNode?.coordinates
      ? parseKmlCoordinatesList(lineNode.coordinates, false)
      : parseKmlCoordinatesList(ring?.coordinates, true);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<
      string,
      unknown
    >;
    if (baseline.length >= 2) {
      mission.facadeParams = {
        baseline,
        standoffDistanceM: num(primaryFolder['wpml:standoffDistance'], 15),
        side: 'right',
        bottomHeightM: num(primaryFolder['wpml:bottomHeight'], 10),
        topHeightM: num(primaryFolder['wpml:topHeight'], 50),
        inclinationDeg: num(primaryFolder['wpml:inclinationAngle'], 0),
        frontOverlapPct: num(overlap['wpml:orthoCameraOverlapH'], 75),
        sideOverlapPct: num(overlap['wpml:orthoCameraOverlapW'], 70),
        scanPattern: 'horizontal',
        gimbalPitchDeg: 0,
      };
    } else {
      mission.type = 'waypoint';
      warnings.push(
        'Facade template lacked baseline; imported as waypoint mission.',
      );
    }
  } else if (
    missionType === 'mappingPrism' ||
    missionType === 'mappingCylinder'
  ) {
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const footprint = parseKmlCoordinatesList(ring?.coordinates, true);
    const ptNode = firstPm?.Point as Record<string, unknown> | undefined;
    const ptCoords = parseKmlCoordinatesList(ptNode?.coordinates, false);
    const center = ptCoords[0] ?? footprint[0] ?? takeoffPoint;
    mission.solidParams = {
      shape: missionType === 'mappingCylinder' ? 'cylinder' : 'prism',
      center: { lng: center.lng, lat: center.lat },
      radiusM: num(primaryFolder['wpml:radius'], 25),
      footprint: footprint.length >= 3 ? footprint : undefined,
      standoffDistanceM: num(primaryFolder['wpml:standoffDistance'], 15),
      bottomHeightM: num(primaryFolder['wpml:bottomHeight'], 15),
      topHeightM: num(primaryFolder['wpml:topHeight'], 60),
      frontOverlapPct: 75,
      sideOverlapPct: 70,
      clockwise: true,
      gimbalPitchDeg: -15,
      includeTopCap: false,
      topCapAltitudeOffsetM: 15,
    };
  } else if (missionType === 'targetDetection') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const route = parseKmlCoordinatesList(lineNode?.coordinates, false);
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as
      | Record<string, unknown>
      | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates, true);
    const rawTypes = String(
      primaryFolder['wpml:targetDetectionTypes'] ?? 'person,vehicle',
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    mission.patrolParams = {
      mode: polygon.length >= 3 ? 'area' : 'route',
      route,
      polygon,
      altitudeM: globalAltitudeM,
      speedMs: globalSpeedMs,
      gimbalPitchDeg: -45,
      targetTypes: rawTypes as NonNullable<Mission['patrolParams']>['targetTypes'],
      scanHoverSec: 2,
      captureOnDetect: true,
      recordVideo: true,
    };
  }

  if (missionType === 'waypoint' && importedTriggers.length > 0) {
    mission.actionTriggers = importedTriggers;
  }

  const compiled = planMission(mission);

  // Preserve parsed continuous triggers from external DJI waylines.wpml when planner didn't generate them
  if (
    (!compiled.actionTriggers || compiled.actionTriggers.length === 0) &&
    importedTriggers.length > 0 &&
    compiled.waypoints.length > 0
  ) {
    compiled.actionTriggers = importedTriggers;
    compiled.stats = computeFlightStats(
      mission,
      compiled.waypoints,
      compiled.drone,
      undefined,
      importedTriggers,
    );
  }

  return {
    mission,
    templateKml,
    waylinesWpml,
    compiled,
    warnings,
  };
}
