import { XMLParser } from 'fast-xml-parser';
import { strFromU8, unzipSync } from 'fflate';
import { findDroneByWpmlEnum, getDroneProfile } from '../drones.js';
import { planMission } from '../planners/index.js';
import type {
  ExitOnRcLostAction,
  FinishAction,
  FlyToWaylineMode,
  GeoPoint2D,
  GimbalPitchMode,
  HeightMode,
  Mission,
  MissionGlobalConfig,
  MissionType,
  ParseKmzResult,
  RcLostAction,
  Waypoint,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '../types.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: true,
  trimValues: true,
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

function parseKmlCoordinatesList(raw: unknown): GeoPoint2D[] {
  if (typeof raw !== 'string') return [];
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const pts: GeoPoint2D[] = [];
  for (const token of tokens) {
    const parts = token.split(',').map((s) => Number(s.trim()));
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      pts.push({ lng: parts[0], lat: parts[1] });
    }
  }
  // Remove closing duplicate vertex for rings when present
  if (
    pts.length > 3 &&
    Math.abs(pts[0].lng - pts[pts.length - 1].lng) < 1e-9 &&
    Math.abs(pts[0].lat - pts[pts.length - 1].lat) < 1e-9
  ) {
    pts.pop();
  }
  return pts;
}

function parseActionGroups(rawGroups: unknown): WaypointAction[] {
  const actions: WaypointAction[] = [];
  for (const grp of asArray<Record<string, unknown>>(rawGroups as Record<string, unknown>[])) {
    for (const act of asArray<Record<string, unknown>>(grp['wpml:action'] as Record<string, unknown>[])) {
      const func = String(act['wpml:actionActuatorFunc'] ?? '') as WaypointActionType;
      const param = (act['wpml:actionActuatorFuncParam'] ?? {}) as Record<string, unknown>;
      if (!func) continue;

      const parsed: WaypointAction = {
        id: String(param['wpml:actionUUID'] ?? `parsed_act_${actions.length}`),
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
        parsed.panoMode = String(param['wpml:panoShotSubMode']) as WaypointAction['panoMode'];
      }
      if (param['wpml:orientedPhotoMode'] !== undefined) {
        parsed.orientedPhotoMode = String(
          param['wpml:orientedPhotoMode'],
        ) as WaypointAction['orientedPhotoMode'];
      }

      actions.push(parsed);
    }
  }
  return actions;
}

function parseWaypointsFromFolders(
  folders: Array<Record<string, unknown>>,
  defaultSpeed: number,
): Waypoint[] {
  const waypoints: Waypoint[] = [];

  for (let fIdx = 0; fIdx < folders.length; fIdx++) {
    const folder = folders[fIdx];
    const placemarks = asArray<Record<string, unknown>>(
      folder['Placemark'] as Record<string, unknown>[],
    );

    for (const pm of placemarks) {
      const pointObj = pm['Point'] as Record<string, unknown> | undefined;
      if (!pointObj || !pointObj['coordinates']) continue;
      const coords = parseKmlCoordinatesList(String(pointObj['coordinates']));
      if (coords.length === 0) continue;

      const headingParam = (pm['wpml:waypointHeadingParam'] ?? {}) as Record<string, unknown>;
      const turnParam = (pm['wpml:waypointTurnParam'] ?? {}) as Record<string, unknown>;
      const gimbalParam = (pm['wpml:waypointGimbalHeadingParam'] ?? {}) as Record<string, unknown>;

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
        headingMode: (headingParam['wpml:waypointHeadingMode'] as WaypointHeadingMode) ?? 'followWayline',
        turnMode:
          (turnParam['wpml:waypointTurnMode'] as WaypointTurnMode) ??
          'toPointAndStopWithDiscontinuityCurvature',
        turnDampingDistM:
          turnParam['wpml:waypointTurnDampingDist'] !== undefined
            ? num(turnParam['wpml:waypointTurnDampingDist'], 0)
            : undefined,
        useStraightLine: pm['wpml:useStraightLine'] !== 0,
        gimbalPitchDeg: gimbalPitch,
        gimbalYawDeg: gimbalYaw,
        actions: parseActionGroups(pm['wpml:actionGroup']),
        passIndex: fIdx,
      });
    }
  }

  return waypoints;
}

function findEntryBySuffix(
  entries: Record<string, Uint8Array>,
  preferredPath: string,
  suffix: string,
): { key: string; bytes: Uint8Array } | undefined {
  if (entries[preferredPath]) {
    return { key: preferredPath, bytes: entries[preferredPath] };
  }
  const lowerSuffix = suffix.toLowerCase();
  for (const [k, v] of Object.entries(entries)) {
    if (k.toLowerCase().endsWith(lowerSuffix)) {
      return { key: k, bytes: v };
    }
  }
  return undefined;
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

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes);
  } catch (err) {
    throw new Error(
      `Failed to unzip KMZ archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const templateEntry = findEntryBySuffix(entries, 'wpmz/template.kml', 'template.kml');
  const waylinesEntry = findEntryBySuffix(entries, 'wpmz/waylines.wpml', 'waylines.wpml');

  if (!templateEntry && !waylinesEntry) {
    throw new Error(
      'Invalid WPML KMZ archive: neither wpmz/template.kml nor wpmz/waylines.wpml was found.',
    );
  }

  const templateKml = templateEntry ? strFromU8(templateEntry.bytes) : '';
  const waylinesWpml = waylinesEntry ? strFromU8(waylinesEntry.bytes) : '';

  if (!templateEntry) {
    warnings.push('Archive is missing wpmz/template.kml; reconstructed from waylines.wpml.');
  }
  if (!waylinesEntry) {
    warnings.push('Archive is missing wpmz/waylines.wpml; compiled from template.kml.');
  }

  const parsedTemplate = templateKml ? (xmlParser.parse(templateKml) as Record<string, unknown>) : null;
  const parsedWaylines = waylinesWpml ? (xmlParser.parse(waylinesWpml) as Record<string, unknown>) : null;

  const tplDoc = (parsedTemplate?.kml as Record<string, unknown> | undefined)?.Document as
    | Record<string, unknown>
    | undefined;
  const wlDoc = (parsedWaylines?.kml as Record<string, unknown> | undefined)?.Document as
    | Record<string, unknown>
    | undefined;

  // 1. Check for lossless OpenWayline ExtendedData envelope
  const extData = tplDoc?.ExtendedData as Record<string, unknown> | undefined;
  if (extData) {
    const dataItems = asArray<Record<string, unknown>>(extData.Data as Record<string, unknown>[]);
    const missionData = dataItems.find((d) => d['@_name'] === 'openwayline:mission');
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
  const missionCfg = (doc['wpml:missionConfig'] ?? wlDoc?.['wpml:missionConfig'] ?? {}) as Record<
    string,
    unknown
  >;
  const droneInfo = (missionCfg['wpml:droneInfo'] ?? {}) as Record<string, unknown>;
  const payloadInfo = (missionCfg['wpml:payloadInfo'] ?? {}) as Record<string, unknown>;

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

  const tplFolders = asArray<Record<string, unknown>>(tplDoc?.Folder as Record<string, unknown>[]);
  const wlFolders = asArray<Record<string, unknown>>(wlDoc?.Folder as Record<string, unknown>[]);
  const primaryFolder = tplFolders[0] ?? wlFolders[0] ?? {};

  const coordSys = (primaryFolder['wpml:waylineCoordinateSysParam'] ?? {}) as Record<
    string,
    unknown
  >;
  const rawTemplateType = String(primaryFolder['wpml:templateType'] ?? 'waypoint');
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
  const missionType: MissionType = allowedTypes.includes(rawTemplateType as MissionType)
    ? (rawTemplateType as MissionType)
    : 'waypoint';

  const heightModeRaw = String(
    coordSys['wpml:heightMode'] ??
      primaryFolder['wpml:executeHeightMode'] ??
      'relativeToStartPoint',
  );
  const allowedHeights: HeightMode[] = [
    'relativeToStartPoint',
    'EGM96',
    'WGS84',
    'aboveGroundLevel',
    'realTimeFollowSurface',
  ];
  const heightMode: HeightMode = allowedHeights.includes(heightModeRaw as HeightMode)
    ? (heightModeRaw as HeightMode)
    : 'relativeToStartPoint';

  const globalSpeedMs = num(primaryFolder['wpml:autoFlightSpeed'], drone.flight.defaultSpeedMs);
  const globalAltitudeM = num(
    primaryFolder['wpml:globalHeight'] ?? coordSys['wpml:globalShootHeight'],
    60,
  );

  // Parse waypoints from waylines.wpml (preferred executable waypoints) or template.kml
  const waylineWaypoints =
    wlFolders.length > 0
      ? parseWaypointsFromFolders(wlFolders, globalSpeedMs)
      : parseWaypointsFromFolders(tplFolders, globalSpeedMs);

  let takeoffPoint = {
    lng: waylineWaypoints[0]?.lng ?? 0,
    lat: waylineWaypoints[0]?.lat ?? 0,
    alt: 0,
  };
  if (typeof missionCfg['wpml:takeOffRefPoint'] === 'string') {
    const parts = missionCfg['wpml:takeOffRefPoint'].split(',').map((s) => Number(s.trim()));
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      // WPML takeOffRefPoint order is lat,lon,alt
      takeoffPoint = {
        lat: parts[0],
        lng: parts[1],
        alt: Number.isFinite(parts[2]) ? parts[2] : 0,
      };
    }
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
    exitOnRcLost: (missionCfg['wpml:exitOnRCLost'] as RcLostAction) ?? 'executeLostAction',
    executeRcLostAction:
      (missionCfg['wpml:executeRCLostAction'] as ExitOnRcLostAction) ?? 'goBack',
    globalHeadingMode: 'followWayline',
    globalTurnMode: 'toPointAndStopWithDiscontinuityCurvature',
    gimbalPitchMode:
      (primaryFolder['wpml:gimbalPitchMode'] as GimbalPitchMode) ?? 'usePointSetting',
    autoRthAltitudeM: num(missionCfg['wpml:globalRTHHeight'], 100),
  };

  const nowIso = new Date().toISOString();
  const createIso = doc['wpml:createTime']
    ? new Date(num(doc['wpml:createTime'], Date.now())).toISOString()
    : nowIso;
  const updateIso = doc['wpml:updateTime']
    ? new Date(num(doc['wpml:updateTime'], Date.now())).toISOString()
    : createIso;

  const mission: Mission = {
    id: `imported_${Date.now()}`,
    name: String(doc['wpml:author'] ? `Imported WPML (${missionType})` : `Imported Mission`),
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
    const outer = polyNode?.outerBoundaryIs as Record<string, unknown> | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<string, unknown>;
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
        obliqueSpeedMs: num(primaryFolder['wpml:inclinedFlightSpeed'], globalSpeedMs),
        shootMode: primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
      };
    } else {
      mission.type = 'waypoint';
      warnings.push('Area template lacked polygon coordinates; imported as waypoint mission.');
    }
  } else if (missionType === 'mappingStrip') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const polyline = parseKmlCoordinatesList(lineNode?.coordinates);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<string, unknown>;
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
        shootMode: primaryFolder['wpml:shootType'] === 'distance' ? 'distance' : 'time',
      };
    } else {
      mission.type = 'waypoint';
      warnings.push('Strip template lacked polyline coordinates; imported as waypoint mission.');
    }
  } else if (missionType === 'facade') {
    const lineNode = firstPm?.LineString as Record<string, unknown> | undefined;
    const baseline = parseKmlCoordinatesList(lineNode?.coordinates);
    const overlap = (primaryFolder['wpml:overlap'] ?? {}) as Record<string, unknown>;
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
      warnings.push('Facade template lacked baseline; imported as waypoint mission.');
    }
  } else if (missionType === 'mappingPrism' || missionType === 'mappingCylinder') {
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as Record<string, unknown> | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const footprint = parseKmlCoordinatesList(ring?.coordinates);
    const ptNode = firstPm?.Point as Record<string, unknown> | undefined;
    const ptCoords = parseKmlCoordinatesList(ptNode?.coordinates);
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
    const route = parseKmlCoordinatesList(lineNode?.coordinates);
    const polyNode = firstPm?.Polygon as Record<string, unknown> | undefined;
    const outer = polyNode?.outerBoundaryIs as Record<string, unknown> | undefined;
    const ring = outer?.LinearRing as Record<string, unknown> | undefined;
    const polygon = parseKmlCoordinatesList(ring?.coordinates);
    const rawTypes = String(primaryFolder['wpml:targetDetectionTypes'] ?? 'person,vehicle')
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
      targetTypes: rawTypes as Mission['patrolParams'] extends { targetTypes: infer T } ? T : never,
      scanHoverSec: 2,
      captureOnDetect: true,
      recordVideo: true,
    };
  }

  const compiled = planMission(mission);

  return {
    mission,
    templateKml,
    waylinesWpml,
    compiled,
    warnings,
  };
}
