import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { strFromU8 } from 'fflate';
import {
  findDroneByWpmlEnum,
  isKnownDronePayloadPairing,
} from '../drones.js';
import {
  haversineDistanceM,
  isValidWgs84Coord,
  normalizeSignedAngleDeg,
} from '../geodesy.js';
import type {
  DjiComplianceIssue,
  DjiComplianceOptions,
  DjiComplianceReport,
  DjiComplianceRuleId,
} from '../types.js';
import {
  MAX_DJI_WAYPOINTS_PER_FOLDER,
  isContinuityCurvatureTurnMode,
} from './compiler.js';
import { safeUnzipKmz } from './parser.js';

const KML_NS = 'http://www.opengis.net/kml/2.2';
const WPML_NS = 'http://www.dji.com/wpmz/1.0.6';

const OFFICIAL_STRICT_TEMPLATE_TYPES = new Set([
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'mappingPrism',
  'mappingCylinder',
  'targetdetection',
]);

const VALID_TEMPLATE_HEIGHT_MODES = new Set([
  'relativeToStartPoint',
  'EGM96',
  'aboveGroundLevel',
  'realTimeFollowSurface',
]);

const VALID_EXECUTE_HEIGHT_MODES = new Set([
  'WGS84',
  'relativeToStartPoint',
  'realTimeFollowSurface',
]);

const VALID_FLY_TO_MODES = new Set(['safely', 'pointToPoint']);
const VALID_FINISH_ACTIONS = new Set([
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
]);
const VALID_RC_LOST = new Set(['goContinue', 'executeLostAction']);
const VALID_EXEC_RC_LOST = new Set(['goBack', 'landing', 'hover']);

const CURVED_TURN_MODES = new Set([
  'coordinateTurn',
  'toPointAndPassWithContinuityCurvature',
]);

const complianceParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false, // Keep raw strings so we can inspect NaN/Infinity/leading zeros accurately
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

function parseStrictNumber(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const STOP_TURN_MODES = new Set([
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
]);

/**
 * Matches characters illegal in W3C XML 1.0 §2.2 `Char`, which C `libexpat`
 * (Android ExpatPullParser on DJI RC Plus / RC Pro) rejects as malformed XML (R4-C02).
 */
const ILLEGAL_XML10_CHAR_TEST_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const FREE_TEXT_STRING_TAGS = new Set([
  'name',
  'description',
  'wpml:author',
  'wpml:fileSuffix',
  'wpml:directoryName',
  'wpml:actionUUID',
  'wpml:orientedFilePath',
  'wpml:orientedFileMD5',
  'wpml:payloadLensIndex',
  'wpml:imageFormat',
  'wpml:targetDetectionTypes',
  'value',
]);

function hasNonFiniteTagToken(xml: string): boolean {
  // Strip CDATA payloads and XML comments before inspecting XML leaf tag text (V11-04, R1-C08)
  const withoutCdata = xml
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const leafTagRe =
    /<([A-Za-z_][\w:.-]*)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([^<]+)<\/\1>/g;
  const nonFiniteTokenRe = /(?:^|[\s,])(?:NaN|[+-]?Infinity)(?=$|[\s,])/i;
  let match: RegExpExecArray | null;
  while ((match = leafTagRe.exec(withoutCdata)) !== null) {
    if (FREE_TEXT_STRING_TAGS.has(match[1])) {
      continue;
    }
    if (nonFiniteTokenRe.test(match[2])) {
      return true;
    }
  }
  return false;
}

function findEntry(
  entries: Record<string, Uint8Array>,
  base: 'template.kml' | 'waylines.wpml',
): Uint8Array | undefined {
  for (const [k, v] of Object.entries(entries)) {
    const low = k.replace(/^(?:\.\/)+/, '').toLowerCase();
    if (low === `wpmz/${base}` || low === base) return v;
  }
  return undefined;
}

/**
 * Independently audits a compiled `.kmz` archive against 18 (+1 strict template)
 * real DJI Pilot 2 / FlightHub 2 / Dock 2 / Dock 3 WPML 1.0.6 flight-controller rules.
 */
export function validateDjiWpmlCompliance(
  input: Uint8Array | ArrayBuffer,
  options?: DjiComplianceOptions,
): DjiComplianceReport {
  const strictTemplate = Boolean(options?.strictTemplate);
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const issues: DjiComplianceIssue[] = [];
  const failedRules = new Set<DjiComplianceRuleId>();

  const checkedRules = strictTemplate ? 19 : 18;

  const fail = (issue: DjiComplianceIssue) => {
    issues.push(issue);
    if (issue.severity === 'error') {
      failedRules.add(issue.ruleId);
    }
  };

  let entries: Record<string, Uint8Array>;
  try {
    // Reuse hardened streaming ZIP decompressor (25MiB cap, 32MiB cap, <=256 entries, 200x ratio, path traversal, V11-02)
    entries = safeUnzipKmz(bytes);
  } catch (err) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'archive',
      message: `KMZ archive failed ZIP decompression: ${err instanceof Error ? err.message : String(err)}`,
    });
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  const tplBytes = findEntry(entries, 'template.kml');
  const wlBytes = findEntry(entries, 'waylines.wpml');

  if (!tplBytes) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'archive',
      message: 'Missing required archive entry wpmz/template.kml.',
      expected: 'wpmz/template.kml',
    });
  }
  if (!wlBytes) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'archive',
      message: 'Missing required archive entry wpmz/waylines.wpml.',
      expected: 'wpmz/waylines.wpml',
    });
  }

  if (!tplBytes || !wlBytes) {
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  const tplXml = strFromU8(tplBytes);
  const wlXml = strFromU8(wlBytes);

  // Rule 1: Valid W3C XML 1.0 & WPML 1.0.6 namespaces (including C0 control / U+FFFE-FFFF check for C libexpat, R4-C02)
  if (ILLEGAL_XML10_CHAR_TEST_RE.test(tplXml)) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message:
        'template.kml contains illegal W3C XML 1.0 control or non-character code points rejected by DJI Expat XML parsers.',
    });
  }
  if (ILLEGAL_XML10_CHAR_TEST_RE.test(wlXml)) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message:
        'waylines.wpml contains illegal W3C XML 1.0 control or non-character code points rejected by DJI Expat XML parsers.',
    });
  }

  const tplValid = XMLValidator.validate(tplXml);
  if (tplValid !== true) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message: `Malformed XML in template.kml: ${tplValid.err.msg} (line ${tplValid.err.line}).`,
    });
  }
  const wlValid = XMLValidator.validate(wlXml);
  if (wlValid !== true) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message: `Malformed XML in waylines.wpml: ${wlValid.err.msg} (line ${wlValid.err.line}).`,
    });
  }

  // Rule 18: Zero NaN / Infinity tokens anywhere in XML tags including compound coordinate triplets (V11-04)
  if (hasNonFiniteTagToken(tplXml)) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'template.kml',
      message: 'template.kml contains non-finite NaN or Infinity value.',
    });
  }
  if (hasNonFiniteTagToken(wlXml)) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains non-finite NaN or Infinity value.',
    });
  }

  if (tplValid !== true || wlValid !== true) {
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  const parsedTpl = complianceParser.parse(tplXml) as Record<string, unknown>;
  const parsedWl = complianceParser.parse(wlXml) as Record<string, unknown>;

  const tplKml = parsedTpl?.kml as Record<string, unknown> | undefined;
  const wlKml = parsedWl?.kml as Record<string, unknown> | undefined;

  if (tplKml?.['@_xmlns'] !== KML_NS || tplKml?.['@_xmlns:wpml'] !== WPML_NS) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message: 'template.kml missing exact OGC KML 2.2 / DJI WPML 1.0.6 XML namespaces.',
      expected: `xmlns="${KML_NS}" xmlns:wpml="${WPML_NS}"`,
    });
  }
  if (wlKml?.['@_xmlns'] !== KML_NS || wlKml?.['@_xmlns:wpml'] !== WPML_NS) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml missing exact OGC KML 2.2 / DJI WPML 1.0.6 XML namespaces.',
      expected: `xmlns="${KML_NS}" xmlns:wpml="${WPML_NS}"`,
    });
  }

  const tplDoc = tplKml?.Document as Record<string, unknown> | undefined;
  const wlDoc = wlKml?.Document as Record<string, unknown> | undefined;
  if (!tplDoc || !wlDoc) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'archive',
      message: 'Missing <kml><Document> in template.kml or waylines.wpml.',
    });
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  // Rule 19 (when strictTemplate): no <ExtendedData> and strictly official templateType
  if (strictTemplate) {
    if (tplDoc.ExtendedData !== undefined) {
      fail({
        ruleId: 'STRICT_TEMPLATE_SCHEMA',
        severity: 'error',
        file: 'template.kml',
        message: 'Strict DJI template mode forbids custom <ExtendedData> blocks in template.kml.',
      });
    }
    const tplFolders = asArray<Record<string, unknown>>(
      tplDoc.Folder as Record<string, unknown>[],
    );
    for (let f = 0; f < tplFolders.length; f++) {
      const tt = String(tplFolders[f]['wpml:templateType'] ?? '');
      if (!OFFICIAL_STRICT_TEMPLATE_TYPES.has(tt)) {
        fail({
          ruleId: 'STRICT_TEMPLATE_SCHEMA',
          severity: 'error',
          file: 'template.kml',
          folderIndex: f,
          actualValue: tt,
          expected:
            'waypoint | mapping2d | mapping3d | mappingStrip | mappingPrism | mappingCylinder | targetdetection',
          message: `Non-standard WPML templateType "${tt}" in strict DJI template mode.`,
        });
      }
      if (tplFolders[f].ExtendedData !== undefined) {
        fail({
          ruleId: 'STRICT_TEMPLATE_SCHEMA',
          severity: 'error',
          file: 'template.kml',
          folderIndex: f,
          message: 'Strict DJI template mode forbids <ExtendedData> inside <Folder>.',
        });
      }
      const tplPms = asArray<Record<string, unknown>>(
        tplFolders[f].Placemark as Record<string, unknown>[],
      );
      const firstPm = tplPms[0];
      if (tt !== 'waypoint' && OFFICIAL_STRICT_TEMPLATE_TYPES.has(tt)) {
        if (!firstPm) {
          fail({
            ruleId: 'STRICT_TEMPLATE_SCHEMA',
            severity: 'error',
            file: 'template.kml',
            folderIndex: f,
            message: `Template "${tt}" is missing its geometry <Placemark> in template.kml.`,
          });
        } else if (
          (tt === 'mapping2d' ||
            tt === 'mapping3d' ||
            tt === 'mappingPrism' ||
            tt === 'targetdetection') &&
          !firstPm.Polygon
        ) {
          fail({
            ruleId: 'STRICT_TEMPLATE_SCHEMA',
            severity: 'error',
            file: 'template.kml',
            folderIndex: f,
            message: `Template "${tt}" <Placemark> must contain <Polygon> geometry.`,
          });
        } else if (tt === 'mappingStrip' && !firstPm.LineString) {
          fail({
            ruleId: 'STRICT_TEMPLATE_SCHEMA',
            severity: 'error',
            file: 'template.kml',
            folderIndex: f,
            message: 'Template "mappingStrip" <Placemark> must contain <LineString> geometry.',
          });
        } else if (tt === 'mappingCylinder' && !firstPm.Point) {
          fail({
            ruleId: 'STRICT_TEMPLATE_SCHEMA',
            severity: 'error',
            file: 'template.kml',
            folderIndex: f,
            message: 'Template "mappingCylinder" <Placemark> must contain <Point> geometry.',
          });
        }
      }
    }
  }

  // Validate template.kml <wpml:heightMode> when present (WGS84 is an executeHeightMode, not a template heightMode)
  const allTplFolders = asArray<Record<string, unknown>>(
    tplDoc.Folder as Record<string, unknown>[],
  );
  for (let f = 0; f < allTplFolders.length; f++) {
    const cSys = (allTplFolders[f]['wpml:waylineCoordinateSysParam'] ?? {}) as Record<
      string,
      unknown
    >;
    const rawTplHm = cSys['wpml:heightMode'];
    if (rawTplHm !== undefined) {
      const tplHm = String(rawTplHm).trim();
      if (!VALID_TEMPLATE_HEIGHT_MODES.has(tplHm)) {
        fail({
          ruleId: 'EXECUTE_HEIGHT_MODE',
          severity: 'error',
          file: 'template.kml',
          folderIndex: f,
          actualValue: tplHm,
          expected:
            'EGM96 | relativeToStartPoint | aboveGroundLevel | realTimeFollowSurface',
          message: `template.kml Folder #${f} has invalid <wpml:heightMode> "${tplHm}".`,
        });
      }
    }
  }

  // Rule 2: Known drone / payload enum pairing & cross-file consistency
  const tplCfg = (tplDoc['wpml:missionConfig'] ?? {}) as Record<string, unknown>;
  const wlCfg = (wlDoc['wpml:missionConfig'] ?? {}) as Record<string, unknown>;

  const tplDrone = (tplCfg['wpml:droneInfo'] ?? {}) as Record<string, unknown>;
  const tplPayload = (tplCfg['wpml:payloadInfo'] ?? {}) as Record<string, unknown>;
  const wlDrone = (wlCfg['wpml:droneInfo'] ?? {}) as Record<string, unknown>;
  const wlPayload = (wlCfg['wpml:payloadInfo'] ?? {}) as Record<string, unknown>;

  const dEnum = parseStrictNumber(wlDrone['wpml:droneEnumValue']);
  const dSub = parseStrictNumber(wlDrone['wpml:droneSubEnumValue']) ?? 0;
  const pEnum = parseStrictNumber(wlPayload['wpml:payloadEnumValue']);
  const tdEnum = parseStrictNumber(tplDrone['wpml:droneEnumValue']);
  const tdSub = parseStrictNumber(tplDrone['wpml:droneSubEnumValue']) ?? 0;
  const tpEnum = parseStrictNumber(tplPayload['wpml:payloadEnumValue']);

  if (dEnum === null || pEnum === null) {
    fail({
      ruleId: 'DRONE_PAYLOAD_PAIRING',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'Missing <wpml:droneEnumValue> or <wpml:payloadEnumValue> in waylines.wpml missionConfig.',
    });
  } else {
    if (tdEnum !== dEnum || tdSub !== dSub || tpEnum !== pEnum) {
      fail({
        ruleId: 'DRONE_PAYLOAD_PAIRING',
        severity: 'error',
        file: 'template.kml',
        message: 'droneInfo/payloadInfo mismatch between template.kml and waylines.wpml.',
      });
    }
    if (!isKnownDronePayloadPairing(dEnum, dSub, pEnum)) {
      fail({
        ruleId: 'DRONE_PAYLOAD_PAIRING',
        severity: 'error',
        file: 'waylines.wpml',
        actualValue: `${dEnum}/${dSub}/${pEnum}`,
        message: `Unknown or mismatched DJI drone/payload enum pairing (${dEnum}/${dSub}, payload ${pEnum}).`,
      });
    } else if (dEnum === 0 && pEnum === 0) {
      fail({
        ruleId: 'DRONE_PAYLOAD_PAIRING',
        severity: strictTemplate ? 'error' : 'warning',
        file: 'waylines.wpml',
        actualValue: '0/0/0',
        expected: 'Real DJI aircraft/payload enum pairing',
        message:
          'Generic Open Drone enum (0/0/0) is not a DJI hardware profile and will be rejected by DJI Pilot 2 / Dock controllers.',
      });
    }
  }

  const droneProfile =
    dEnum !== null && pEnum !== null
      ? findDroneByWpmlEnum(dEnum, dSub, pEnum)
      : findDroneByWpmlEnum(0, 0, 0);

  // Rule 3: missionConfig parameter bounds
  const secHeight = parseStrictNumber(wlCfg['wpml:takeOffSecurityHeight']);
  if (secHeight === null || secHeight < 1.2 || secHeight > 1500) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: secHeight ?? 'missing',
      expected: '[1.2, 1500]',
      message: `takeOffSecurityHeight (${String(wlCfg['wpml:takeOffSecurityHeight'])}) is outside WPML bounds [1.2, 1500] m.`,
    });
  }
  const transSpeed = parseStrictNumber(wlCfg['wpml:globalTransitionalSpeed']);
  if (transSpeed === null || transSpeed < 1 || transSpeed > 15) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: transSpeed ?? 'missing',
      expected: '[1, 15]',
      message: `globalTransitionalSpeed (${String(wlCfg['wpml:globalTransitionalSpeed'])}) is outside WPML bounds [1, 15] m/s.`,
    });
  }
  if (wlCfg['wpml:globalRTHHeight'] !== undefined) {
    const rthH = parseStrictNumber(wlCfg['wpml:globalRTHHeight']);
    if (rthH === null || rthH < 20 || rthH > 1500) {
      fail({
        ruleId: 'MISSION_CONFIG_BOUNDS',
        severity: 'error',
        file: 'waylines.wpml',
        actualValue: rthH ?? 'invalid',
        expected: '[20, 1500]',
        message: `globalRTHHeight (${String(wlCfg['wpml:globalRTHHeight'])}) is outside WPML bounds [20, 1500] m.`,
      });
    }
  }
  if (wlCfg['wpml:takeOffRefPoint'] !== undefined) {
    const refParts = String(wlCfg['wpml:takeOffRefPoint'])
      .trim()
      .split(',')
      .map((s) => Number(s.trim()));
    if (
      refParts.length < 3 ||
      !isValidWgs84Coord(refParts[1], refParts[0]) ||
      !Number.isFinite(refParts[2])
    ) {
      fail({
        ruleId: 'FINITE_NUMERIC_VALUES',
        severity: 'error',
        file: 'waylines.wpml',
        actualValue: String(wlCfg['wpml:takeOffRefPoint']),
        expected: 'lat,lng,alt (finite WGS84)',
        message: `Invalid <wpml:takeOffRefPoint> value "${String(wlCfg['wpml:takeOffRefPoint'])}".`,
      });
    }
  }
  const flyToMode = String(wlCfg['wpml:flyToWaylineMode'] ?? '');
  if (!VALID_FLY_TO_MODES.has(flyToMode)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: flyToMode,
      expected: 'safely | pointToPoint',
      message: `Invalid flyToWaylineMode "${flyToMode}".`,
    });
  }
  const finishAct = String(wlCfg['wpml:finishAction'] ?? '');
  if (!VALID_FINISH_ACTIONS.has(finishAct)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: finishAct,
      expected: 'goHome | noAction | autoLand | gotoFirstWaypoint',
      message: `Invalid finishAction "${finishAct}".`,
    });
  }
  const exitRc = String(wlCfg['wpml:exitOnRCLost'] ?? '');
  if (!VALID_RC_LOST.has(exitRc)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: exitRc,
      expected: 'goContinue | executeLostAction',
      message: `Invalid exitOnRCLost "${exitRc}".`,
    });
  }
  const execRc = String(wlCfg['wpml:executeRCLostAction'] ?? '');
  if (exitRc === 'executeLostAction' && !VALID_EXEC_RC_LOST.has(execRc)) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: execRc,
      expected: 'goBack | landing | hover',
      message: `Invalid executeRCLostAction "${execRc}".`,
    });
  }

  // Inspect every executable <Folder> in waylines.wpml
  const wlFolders = asArray<Record<string, unknown>>(
    wlDoc.Folder as Record<string, unknown>[],
  );
  if (wlFolders.length === 0) {
    fail({
      ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains zero executable <Folder> elements.',
    });
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  for (let fIdx = 0; fIdx < wlFolders.length; fIdx++) {
    const folder = wlFolders[fIdx];

    // Rule 10: Valid executeHeightMode & aircraft real-time surface follow capability
    const execMode = String(folder['wpml:executeHeightMode'] ?? '');
    if (!VALID_EXECUTE_HEIGHT_MODES.has(execMode)) {
      fail({
        ruleId: 'EXECUTE_HEIGHT_MODE',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: execMode,
        expected: 'WGS84 | relativeToStartPoint | realTimeFollowSurface',
        message: `Folder #${fIdx} has invalid executeHeightMode "${execMode}".`,
      });
    } else if (
      execMode === 'realTimeFollowSurface' &&
      droneProfile.supportsRealtimeFollow === false
    ) {
      fail({
        ruleId: 'EXECUTE_HEIGHT_MODE',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: execMode,
        expected: 'WGS84 | relativeToStartPoint',
        message: `Folder #${fIdx} uses realTimeFollowSurface on ${droneProfile.name}, which lacks real-time terrain-follow hardware support.`,
      });
    }

    // Folder autoFlightSpeed check (Rule 6)
    const autoSpeed = parseStrictNumber(folder['wpml:autoFlightSpeed']);
    if (
      autoSpeed === null ||
      autoSpeed < 1 ||
      autoSpeed > droneProfile.flight.maxHorizontalSpeedMs
    ) {
      fail({
        ruleId: 'WAYPOINT_SPEED_BOUNDS',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: autoSpeed ?? 'missing',
        expected: `[1, ${droneProfile.flight.maxHorizontalSpeedMs}]`,
        message: `Folder #${fIdx} autoFlightSpeed (${String(folder['wpml:autoFlightSpeed'])}) outside [1, ${droneProfile.flight.maxHorizontalSpeedMs}] m/s.`,
      });
    }

    const placemarks = asArray<Record<string, unknown>>(
      folder.Placemark as Record<string, unknown>[],
    );
    if (placemarks.length < 2) {
      fail({
        ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: placemarks.length,
        expected: '>= 2',
        message:
          placemarks.length === 0
            ? `Folder #${fIdx} contains zero waypoint <Placemark> elements (DJI WPML 1.0.6 requires at least 2 waypoints per executable wayline).`
            : `Folder #${fIdx} contains only 1 waypoint <Placemark>; DJI flight controllers require at least 2 distinct waypoints per executable wayline.`,
      });
      if (placemarks.length === 0) {
        continue;
      }
    } else if (placemarks.length > MAX_DJI_WAYPOINTS_PER_FOLDER) {
      fail({
        ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: placemarks.length,
        expected: `<= ${MAX_DJI_WAYPOINTS_PER_FOLDER}`,
        message: `Folder #${fIdx} contains ${placemarks.length} waypoints, exceeding DJI flight-controller limit of ${MAX_DJI_WAYPOINTS_PER_FOLDER} waypoints per executable wayline.`,
      });
    }

    interface ParsedWp {
      lng: number;
      lat: number;
      alt: number;
      turnMode: string;
      dampingDist: number;
    }
    const parsedWps: ParsedWp[] = [];
    const folderActionGroups: Array<{ grp: Record<string, unknown>; wpIdx?: number }> = [];

    for (let i = 0; i < placemarks.length; i++) {
      const pm = placemarks[i];

      // Rule 4: Contiguous 0-based index
      const wpIndex = parseStrictNumber(pm['wpml:index']);
      if (wpIndex === null || wpIndex !== i) {
        fail({
          ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: wpIndex ?? 'missing',
          expected: String(i),
          message: `Folder #${fIdx} placemark #${i} has non-contiguous <wpml:index> (${String(pm['wpml:index'])}).`,
        });
      }

      // Coordinates & finite checks (Rule 18)
      const coordStr = String(
        ((pm.Point as Record<string, unknown> | undefined)?.coordinates) ?? '',
      ).trim();
      const coordParts = coordStr.split(',').map((s) => Number(s.trim()));
      const lng = coordParts[0];
      const lat = coordParts[1];
      const execH = parseStrictNumber(pm['wpml:executeHeight']);
      if (!isValidWgs84Coord(lng, lat) || execH === null) {
        fail({
          ruleId: 'FINITE_NUMERIC_VALUES',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          message: `Folder #${fIdx} WP #${i} has invalid coordinates or non-finite executeHeight.`,
        });
      }

      // Rule 6: Waypoint speed bounds
      const wpSpeed = parseStrictNumber(pm['wpml:waypointSpeed']);
      if (
        wpSpeed === null ||
        wpSpeed < 1 ||
        wpSpeed > droneProfile.flight.maxHorizontalSpeedMs
      ) {
        fail({
          ruleId: 'WAYPOINT_SPEED_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: wpSpeed ?? 'missing',
          expected: `[1, ${droneProfile.flight.maxHorizontalSpeedMs}]`,
          message: `Folder #${fIdx} WP #${i} speed (${String(pm['wpml:waypointSpeed'])}) outside [1, ${droneProfile.flight.maxHorizontalSpeedMs}] m/s.`,
        });
      }

      // Turn mode & damping
      const turnParam = (pm['wpml:waypointTurnParam'] ?? {}) as Record<string, unknown>;
      const turnMode = String(turnParam['wpml:waypointTurnMode'] ?? '');
      const dampingDist = parseStrictNumber(turnParam['wpml:waypointTurnDampingDist']) ?? 0;

      // Rule 7: First & Last stop turn invariant
      if (i === 0 || i === placemarks.length - 1) {
        if (
          turnMode !== 'toPointAndStopWithDiscontinuityCurvature' ||
          Math.abs(dampingDist) > 1e-6
        ) {
          fail({
            ruleId: 'FIRST_LAST_STOP_TURN',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: `${turnMode} (${dampingDist}m)`,
            expected: 'toPointAndStopWithDiscontinuityCurvature (0m)',
            message: `Folder #${fIdx} ${i === 0 ? 'first' : 'last'} WP #${i} must use toPointAndStopWithDiscontinuityCurvature with dampingDist=0.`,
          });
        }
      } else if (CURVED_TURN_MODES.has(turnMode) && dampingDist < 0.2) {
        fail({
          ruleId: 'TURN_DAMPING_INVARIANT',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: dampingDist,
          expected: '>= 0.2 m',
          message: `Folder #${fIdx} curved WP #${i} (${turnMode}) has dampingDist ${dampingDist}m < 0.2m minimum.`,
        });
      } else if (STOP_TURN_MODES.has(turnMode) && Math.abs(dampingDist) > 1e-6) {
        fail({
          ruleId: 'TURN_DAMPING_INVARIANT',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: dampingDist,
          expected: '0 m (stop turn mode)',
          message: `Folder #${fIdx} stop-turn WP #${i} (${turnMode}) must have waypointTurnDampingDist = 0 (got ${dampingDist}m).`,
        });
      }

      if (pm['wpml:useStraightLine'] !== undefined && turnMode) {
        const rawStraight = parseStrictNumber(pm['wpml:useStraightLine']);
        const expectedStraight = isContinuityCurvatureTurnMode(turnMode) ? 0 : 1;
        if (rawStraight !== expectedStraight) {
          fail({
            ruleId: 'TURN_DAMPING_INVARIANT',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: String(pm['wpml:useStraightLine']),
            expected: String(expectedStraight),
            message: `Folder #${fIdx} WP #${i} (${turnMode}) has mismatched <wpml:useStraightLine>=${String(pm['wpml:useStraightLine'])} (expected ${expectedStraight}).`,
          });
        }
      }

      // Rule 9: towardPOI / towardsPOI requires valid waypointPoiPoint
      const headingParam = (pm['wpml:waypointHeadingParam'] ?? {}) as Record<
        string,
        unknown
      >;
      const headingMode = String(headingParam['wpml:waypointHeadingMode'] ?? '');
      if (headingMode === 'towardPOI' || headingMode === 'towardsPOI') {
        const poiRaw = String(headingParam['wpml:waypointPoiPoint'] ?? '').trim();
        const poiParts = poiRaw.split(',').map((s) => Number(s.trim()));
        if (
          poiParts.length < 2 ||
          !isValidWgs84Coord(poiParts[1], poiParts[0]) ||
          (poiParts.length >= 3 && !Number.isFinite(poiParts[2]))
        ) {
          fail({
            ruleId: 'TOWARD_POI_VALID',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: poiRaw || 'missing',
            expected: 'lat,lng,alt',
            message: `Folder #${fIdx} WP #${i} uses headingMode="${headingMode}" without a valid <wpml:waypointPoiPoint>.`,
          });
        }
      }

      // Rule 15 (waypoint-level gimbal angles)
      const gimbalParam = pm['wpml:waypointGimbalHeadingParam'] as
        | Record<string, unknown>
        | undefined;
      if (gimbalParam) {
        const gPitch = parseStrictNumber(gimbalParam['wpml:waypointGimbalPitchAngle']);
        if (
          gPitch !== null &&
          (gPitch < droneProfile.gimbal.minPitchDeg ||
            gPitch > droneProfile.gimbal.maxPitchDeg)
        ) {
          fail({
            ruleId: 'GIMBAL_ANGLE_BOUNDS',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: gPitch,
            expected: `[${droneProfile.gimbal.minPitchDeg}, ${droneProfile.gimbal.maxPitchDeg}]`,
            message: `Folder #${fIdx} WP #${i} gimbal pitch (${gPitch}°) exceeds ${droneProfile.name} limits.`,
          });
        }
        const gYaw = parseStrictNumber(gimbalParam['wpml:waypointGimbalYawAngle']);
        if (gYaw !== null) {
          const normYaw = droneProfile.gimbal.supportsFreeYaw
            ? gYaw
            : normalizeSignedAngleDeg(gYaw);
          if (
            normYaw < droneProfile.gimbal.minYawDeg ||
            normYaw > droneProfile.gimbal.maxYawDeg
          ) {
            fail({
              ruleId: 'GIMBAL_ANGLE_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: i,
              actualValue: gYaw,
              expected: `[${droneProfile.gimbal.minYawDeg}, ${droneProfile.gimbal.maxYawDeg}]`,
              message: `Folder #${fIdx} WP #${i} gimbal yaw (${gYaw}°) exceeds ${droneProfile.name} limits.`,
            });
          }
        }
      }

      parsedWps.push({
        lng: Number.isFinite(lng) ? lng : 0,
        lat: Number.isFinite(lat) ? lat : 0,
        alt: execH ?? 0,
        turnMode,
        dampingDist,
      });

      for (const grp of asArray<Record<string, unknown>>(
        pm['wpml:actionGroup'] as Record<string, unknown>[],
      )) {
        folderActionGroups.push({ grp, wpIdx: i });
      }
    }

    // Include any Folder-level actionGroups too
    for (const grp of asArray<Record<string, unknown>>(
      folder['wpml:actionGroup'] as Record<string, unknown>[],
    )) {
      folderActionGroups.push({ grp });
    }

    // Rules 5 & 8: Consecutive waypoint spacing >= 0.5m AND damping sum < segmentLen
    for (let i = 0; i < parsedWps.length - 1; i++) {
      const a = parsedWps[i];
      const b = parsedWps[i + 1];
      const horiz = haversineDistanceM(a, b);
      const dz = b.alt - a.alt;
      const dist3d = Math.hypot(horiz, dz);

      if (dist3d < 0.5) {
        fail({
          ruleId: 'MIN_WAYPOINT_SPACING',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i + 1,
          actualValue: Number(dist3d.toFixed(3)),
          expected: '>= 0.5 m',
          message: `Folder #${fIdx} consecutive waypoints #${i} -> #${i + 1} are only ${dist3d.toFixed(3)}m apart (< 0.5m DJI minimum).`,
        });
      }

      const dampingSum = a.dampingDist + b.dampingDist;
      if (dampingSum > 0 && dampingSum >= dist3d) {
        fail({
          ruleId: 'TURN_DAMPING_INVARIANT',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: Number(dampingSum.toFixed(2)),
          expected: `< ${dist3d.toFixed(2)} m`,
          message: `Folder #${fIdx} leg #${i}->#${i + 1} damping sum (${dampingSum.toFixed(2)}m) >= leg length (${dist3d.toFixed(2)}m).`,
        });
      }
    }

    // Rules 11, 12, 13, 14, 15, 16, 17: Action groups & actuator parameters
    const seenGroupIds: number[] = [];
    for (const { grp, wpIdx } of folderActionGroups) {
      const gId = parseStrictNumber(grp['wpml:actionGroupId']);
      if (gId === null || !Number.isInteger(gId) || gId < 0) {
        fail({
          ruleId: 'CONTIGUOUS_ACTION_GROUP_ID',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: String(grp['wpml:actionGroupId'] ?? 'missing'),
          message: `Folder #${fIdx} has invalid non-integer actionGroupId.`,
        });
      } else {
        seenGroupIds.push(gId);
      }

      const startIdx = parseStrictNumber(grp['wpml:actionGroupStartIndex']);
      const endIdx = parseStrictNumber(grp['wpml:actionGroupEndIndex']);
      if (
        startIdx === null ||
        endIdx === null ||
        !Number.isInteger(startIdx) ||
        !Number.isInteger(endIdx) ||
        startIdx < 0 ||
        endIdx >= parsedWps.length ||
        startIdx > endIdx
      ) {
        fail({
          ruleId: 'ACTION_GROUP_INDEX_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: `${String(startIdx)}..${String(endIdx)}`,
          expected: `0 <= start <= end < ${parsedWps.length}`,
          message: `Folder #${fIdx} actionGroup #${String(gId)} index bounds [${String(startIdx)}, ${String(endIdx)}] out of range [0, ${parsedWps.length - 1}].`,
        });
      } else if (wpIdx !== undefined && startIdx !== wpIdx) {
        fail({
          ruleId: 'ACTION_GROUP_INDEX_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: `Placemark #${wpIdx} != startIndex ${startIdx}`,
          expected: `actionGroupStartIndex === ${wpIdx}`,
          message: `Folder #${fIdx} Placemark #${wpIdx} contains actionGroup #${String(gId)} with mismatched actionGroupStartIndex=${startIdx} (must equal enclosing Placemark index).`,
        });
      }

      const trigger = (grp['wpml:actionTrigger'] ?? {}) as Record<string, unknown>;
      const triggerType = String(trigger['wpml:actionTriggerType'] ?? '');

      if (triggerType === 'multipleDistance' || triggerType === 'multipleTiming') {
        const trigParam = parseStrictNumber(trigger['wpml:actionTriggerParam']);
        if (trigParam === null || trigParam <= 0) {
          fail({
            ruleId: 'CONTINUOUS_TRIGGER_PARAM',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: trigParam ?? 'missing',
            expected: '> 0',
            message: `Folder #${fIdx} ${triggerType} actionGroup #${String(gId)} requires positive <wpml:actionTriggerParam>.`,
          });
        }
        if (startIdx !== null && endIdx !== null && startIdx >= endIdx) {
          fail({
            ruleId: 'CONTINUOUS_TRIGGER_PARAM',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: `${startIdx}..${endIdx}`,
            expected: 'startIndex < endIndex',
            message: `Folder #${fIdx} ${triggerType} actionGroup #${String(gId)} must span at least two waypoints (startIndex < endIndex).`,
          });
        }
      }

      if (
        triggerType === 'betweenAdjacentPoints' ||
        triggerType === 'betweenAdjacentPointsIncludeFirstPoint'
      ) {
        if (startIdx === null || endIdx === null || startIdx >= endIdx) {
          fail({
            ruleId: 'BETWEEN_POINTS_SPAN',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: `${String(startIdx)}..${String(endIdx)}`,
            expected: 'startIndex < endIndex',
            message: `Folder #${fIdx} ${triggerType} actionGroup #${String(gId)} must satisfy startIndex < endIndex.`,
          });
        }
      }

      for (const act of asArray<Record<string, unknown>>(
        grp['wpml:action'] as Record<string, unknown>[],
      )) {
        const func = String(act['wpml:actionActuatorFunc'] ?? '');
        const param = (act['wpml:actionActuatorFuncParam'] ?? {}) as Record<
          string,
          unknown
        >;

        // Rule 14b: gimbalEvenlyRotate MUST use betweenAdjacentPoints (V11-03)
        if (func === 'gimbalEvenlyRotate' && triggerType !== 'betweenAdjacentPoints') {
          fail({
            ruleId: 'BETWEEN_POINTS_SPAN',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: triggerType || 'missing',
            expected: 'betweenAdjacentPoints',
            message: `Folder #${fIdx} action 'gimbalEvenlyRotate' must use actionTriggerType="betweenAdjacentPoints" (got "${triggerType}").`,
          });
        }

        // Rule 15: Action gimbal angle bounds
        if (
          func === 'gimbalRotate' ||
          func === 'gimbalEvenlyRotate' ||
          func === 'orientedShoot' ||
          func === 'accurateShoot'
        ) {
          const pitchEn =
            func !== 'gimbalRotate' ||
            parseStrictNumber(param['wpml:gimbalPitchRotateEnable']) === 1;
          const pAng = parseStrictNumber(param['wpml:gimbalPitchRotateAngle']);
          if (
            pitchEn &&
            pAng !== null &&
            (pAng < droneProfile.gimbal.minPitchDeg ||
              pAng > droneProfile.gimbal.maxPitchDeg)
          ) {
            fail({
              ruleId: 'GIMBAL_ANGLE_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: pAng,
              expected: `[${droneProfile.gimbal.minPitchDeg}, ${droneProfile.gimbal.maxPitchDeg}]`,
              message: `Folder #${fIdx} action '${func}' gimbal pitch (${pAng}°) outside ${droneProfile.name} limits.`,
            });
          }

          if (
            func === 'gimbalRotate' &&
            parseStrictNumber(param['wpml:gimbalYawRotateEnable']) === 1
          ) {
            const yAng = parseStrictNumber(param['wpml:gimbalYawRotateAngle']);
            if (yAng !== null) {
              const normYaw = droneProfile.gimbal.supportsFreeYaw
                ? yAng
                : normalizeSignedAngleDeg(yAng);
              if (
                normYaw < droneProfile.gimbal.minYawDeg ||
                normYaw > droneProfile.gimbal.maxYawDeg
              ) {
                fail({
                  ruleId: 'GIMBAL_ANGLE_BOUNDS',
                  severity: 'error',
                  file: 'waylines.wpml',
                  folderIndex: fIdx,
                  waypointIndex: wpIdx,
                  actualValue: yAng,
                  expected: `[${droneProfile.gimbal.minYawDeg}, ${droneProfile.gimbal.maxYawDeg}]`,
                  message: `Folder #${fIdx} gimbalRotate yaw (${yAng}°) outside ${droneProfile.name} limits.`,
                });
              }
            }
          }
        }

        // Rule 16: Zoom focalLength bounds (35mm-equivalent mm when isUseFocalFactor=0, zoom factor when 1)
        if (func === 'zoom') {
          const focal = parseStrictNumber(param['wpml:focalLength']);
          const useFactor = parseStrictNumber(param['wpml:isUseFocalFactor']) === 1;
          const baseEquiv = droneProfile.camera.equivFocalLengthMm ?? 24.0;
          const minZoom = Math.max(1, droneProfile.camera.minZoom ?? 1);
          const maxZoom = Math.max(minZoom, droneProfile.camera.maxZoom ?? 1);
          const minBound = useFactor
            ? minZoom * 0.98
            : baseEquiv * minZoom * 0.95;
          const maxBound = useFactor
            ? maxZoom * 1.02
            : baseEquiv * maxZoom * 1.02;
          if (focal === null || focal < minBound || focal > maxBound) {
            fail({
              ruleId: 'ZOOM_FOCAL_LENGTH_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: focal ?? 'missing',
              expected: `[${minBound.toFixed(2)}, ${maxBound.toFixed(2)}]`,
              message: `Folder #${fIdx} zoom focalLength (${String(param['wpml:focalLength'])}) outside ${droneProfile.name} ${useFactor ? 'zoom factor' : '35mm-equivalent focal'} range.`,
            });
          }
        }

        // Rule 17: Zero-MD5 orientedShoot detection
        if (func === 'orientedShoot') {
          const md5 = String(param['wpml:orientedFileMD5'] ?? '').trim();
          if (!md5 || /^0+$/.test(md5)) {
            fail({
              ruleId: 'ORIENTED_SHOOT_MD5',
              severity: strictTemplate ? 'error' : 'warning',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: md5 || 'missing',
              expected: 'Non-zero reference photo MD5 (or use rotateYaw + gimbalRotate + takePhoto)',
              message: `Folder #${fIdx} orientedShoot has empty/zero orientedFileMD5; DJI Dock 2/3 and Pilot 2 may reject placeholder orientedShoot without a reference photo.`,
            });
          }
        }
      }
    }

    // Rule 11: Verify contiguous 0..G-1 actionGroupIds within folder
    if (seenGroupIds.length > 0) {
      const sorted = [...seenGroupIds].sort((a, b) => a - b);
      for (let idx = 0; idx < sorted.length; idx++) {
        if (sorted[idx] !== idx) {
          fail({
            ruleId: 'CONTIGUOUS_ACTION_GROUP_ID',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            actualValue: sorted.join(','),
            expected: `0..${sorted.length - 1}`,
            message: `Folder #${fIdx} actionGroupId sequence [${sorted.join(', ')}] is not contiguous 0-based (0..${sorted.length - 1}).`,
          });
          break;
        }
      }
    }
  }

  return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
}

function finalizeReport(
  checkedRules: number,
  failedRules: Set<DjiComplianceRuleId>,
  issues: DjiComplianceIssue[],
  strictTemplate: boolean,
): DjiComplianceReport {
  const passedRules = Math.max(0, checkedRules - failedRules.size);
  const score = Math.round((passedRules / Math.max(1, checkedRules)) * 100);
  const compliant = failedRules.size === 0;
  const warnCount = issues.filter((i) => i.severity === 'warning').length;

  const summary = compliant
    ? warnCount > 0
      ? `DJI WPML 1.0.6 compliant (${passedRules}/${checkedRules} rules passed, ${warnCount} warning${warnCount === 1 ? '' : 's'})`
      : `DJI WPML 1.0.6 compliant (${passedRules}/${checkedRules} rules passed)`
    : `DJI WPML 1.0.6 non-compliant (${failedRules.size} failed rule${failedRules.size === 1 ? '' : 's'}, ${passedRules}/${checkedRules} passed)`;

  return {
    compliant,
    score,
    checkedRules,
    passedRules,
    strictTemplate,
    issues,
    summary,
  };
}
