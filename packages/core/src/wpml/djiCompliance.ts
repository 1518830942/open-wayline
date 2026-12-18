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
  COMP_ACT_ACCURATE_SHOOT,
  COMP_ACT_GIMBAL_EVENLY,
  COMP_ACT_GIMBAL_ROTATE,
  COMP_ACT_ORIENTED_SHOOT,
  COMP_ACT_ZOOM,
  COMP_TRIG_BETWEEN,
  COMP_TRIG_MULT_DIST,
  COMP_TRIG_MULT_TIME,
  COMP_TRIG_REACH,
  COMP_TURN_COORD,
  COMP_TURN_PASS_CONT,
  COMP_TURN_STOP_CONT,
  COMP_TURN_STOP_DISCONT,
  decodeComplianceSpan,
  hasIllegalXml10Chars,
  hasIllegalXml10Utf8Bytes,
  parseWaylinesForComplianceBytes,
  parseWpmlBytes,
  utf8Encoder,
  type ComplianceWaylinesFolder,
} from './fastXml.js';
import { safeUnzipKmz } from './parser.js';

const KML_NS = 'http://www.opengis.net/kml/2.2';
const WPML_NS = 'http://www.dji.com/wpmz/1.0.6';

const OFFICIAL_STRICT_TEMPLATE_TYPES = new Set([
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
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

function resolveTurnModeLabel(
  buf: Uint8Array,
  folder: ComplianceWaylinesFolder,
  i: number,
  code: number,
): string {
  switch (code) {
    case COMP_TURN_STOP_DISCONT:
      return 'toPointAndStopWithDiscontinuityCurvature';
    case COMP_TURN_STOP_CONT:
      return 'toPointAndStopWithContinuityCurvature';
    case COMP_TURN_PASS_CONT:
      return 'toPointAndPassWithContinuityCurvature';
    case COMP_TURN_COORD:
      return 'coordinateTurn';
    default:
      return (
        decodeComplianceSpan(
          buf,
          folder,
          folder.wpTurnStarts[i],
          folder.wpTurnEnds[i],
        ) ?? ''
      );
  }
}

function resolveTriggerTypeLabel(
  buf: Uint8Array,
  folder: ComplianceWaylinesFolder,
  gi: number,
  code: number,
): string {
  switch (code) {
    case COMP_TRIG_REACH:
      return 'reachPoint';
    case COMP_TRIG_BETWEEN:
      return 'betweenAdjacentPoints';
    case COMP_TRIG_MULT_DIST:
      return 'multipleDistance';
    case COMP_TRIG_MULT_TIME:
      return 'multipleTiming';
    case 0:
      return '';
    default:
      return (
        decodeComplianceSpan(
          buf,
          folder,
          folder.agTriggerStarts[gi],
          folder.agTriggerEnds[gi],
        ) ?? ''
      );
  }
}

function resolveActFuncLabel(code: number): string {
  switch (code) {
    case COMP_ACT_GIMBAL_ROTATE:
      return 'gimbalRotate';
    case COMP_ACT_GIMBAL_EVENLY:
      return 'gimbalEvenlyRotate';
    case COMP_ACT_ORIENTED_SHOOT:
      return 'orientedShoot';
    case COMP_ACT_ACCURATE_SHOOT:
      return 'accurateShoot';
    case COMP_ACT_ZOOM:
      return 'zoom';
    default:
      return '';
  }
}

function parseStrictNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.length === 0) return null;
  const s =
    raw.charCodeAt(0) <= 32 || raw.charCodeAt(raw.length - 1) <= 32
      ? raw.trim()
      : raw;
  if (s.length === 0) return null;
  const n = +s;
  return Number.isFinite(n) ? n : null;
}

function isValidLatLngAltTriplet(
  raw: string | undefined,
  requireThird: boolean,
): boolean {
  if (!raw) return false;
  const s = raw.trim();
  if (!s) return false;
  const c1 = s.indexOf(',');
  if (c1 === -1) return false;
  const c2 = s.indexOf(',', c1 + 1);
  if (requireThird && c2 === -1) return false;
  const sLat = s.slice(0, c1).trim();
  const sLng = (c2 === -1 ? s.slice(c1 + 1) : s.slice(c1 + 1, c2)).trim();
  if (!sLat || !sLng) return false;
  const lat = +sLat;
  const lng = +sLng;
  if (!isValidWgs84Coord(lng, lat)) return false;
  if (c2 !== -1) {
    const c3 = s.indexOf(',', c2 + 1);
    const sAlt = (c3 === -1 ? s.slice(c2 + 1) : s.slice(c2 + 1, c3)).trim();
    if (!sAlt || !Number.isFinite(+sAlt)) return false;
  }
  return true;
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
 * Audits in-memory UTF-8 `template.kml` and `waylines.wpml` byte buffers directly
 * against all 18 (+1 strict template) DJI WPML 1.0.6 flight-controller rules.
 */
export function validateDjiWpmlBytesCompliance(
  tplBytes: Uint8Array,
  wlBytes: Uint8Array,
  options?: DjiComplianceOptions,
  prechecked?: {
    tplXml?: string;
    wlXml?: string;
    tplIllegal?: boolean;
    wlIllegal?: boolean;
  },
): DjiComplianceReport {
  const strictTemplate = Boolean(options?.strictTemplate);
  const issues: DjiComplianceIssue[] = [];
  const failedRules = new Set<DjiComplianceRuleId>();
  const checkedRules = strictTemplate ? 19 : 18;

  const fail = (issue: DjiComplianceIssue) => {
    issues.push(issue);
    if (issue.severity === 'error') {
      failedRules.add(issue.ruleId);
    }
  };

  // Rule 1: Valid W3C XML 1.0 & WPML 1.0.6 namespaces (zero-decode SWAR UTF-8 C0 / U+FFFE-FFFF / surrogate check for C libexpat, R4-C02)
  const tplIllegal =
    prechecked?.tplIllegal !== undefined
      ? prechecked.tplIllegal
      : hasIllegalXml10Utf8Bytes(tplBytes);
  const wlIllegal =
    prechecked?.wlIllegal !== undefined
      ? prechecked.wlIllegal
      : hasIllegalXml10Utf8Bytes(wlBytes);

  if (tplIllegal) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message:
        'template.kml contains illegal W3C XML 1.0 control or non-character code points rejected by DJI Expat XML parsers.',
    });
  }
  if (wlIllegal) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message:
        'waylines.wpml contains illegal W3C XML 1.0 control or non-character code points rejected by DJI Expat XML parsers.',
    });
  }

  const tplParsed = parseWpmlBytes(tplBytes, {
    checkNonFiniteLeaves: true,
    skipPlacemarks: true,
    rawXmlForFallback: prechecked?.tplXml,
  });
  if (!tplParsed.ok) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message: `Malformed XML in template.kml: ${tplParsed.error}.`,
    });
  }
  const wlParsed = parseWaylinesForComplianceBytes(wlBytes, {
    checkNonFiniteLeaves: true,
    rawXmlForFallback: prechecked?.wlXml,
  });
  if (!wlParsed.ok) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message: `Malformed XML in waylines.wpml: ${wlParsed.error}.`,
    });
  }

  // Rule 18: Zero NaN / Infinity tokens anywhere in numeric XML leaf tags including compound coordinate triplets (V11-04, R1-C08)
  if (tplParsed.hasNonFiniteNumericLeaf) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'template.kml',
      message: 'template.kml contains non-finite NaN or Infinity value.',
    });
  }
  if (wlParsed.hasNonFiniteNumericLeaf) {
    fail({
      ruleId: 'FINITE_NUMERIC_VALUES',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains non-finite NaN or Infinity value.',
    });
  }

  if (!tplParsed.ok || !wlParsed.ok) {
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  const tplDoc = tplParsed.doc;
  const wlDoc = wlParsed.doc;

  if (
    tplDoc.rootTag !== 'kml' ||
    tplDoc.kmlXmlns !== KML_NS ||
    tplDoc.kmlXmlnsWpml !== WPML_NS
  ) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'template.kml',
      message:
        'template.kml missing exact OGC KML 2.2 / DJI WPML 1.0.6 XML namespaces.',
      expected: `xmlns="${KML_NS}" xmlns:wpml="${WPML_NS}"`,
    });
  }
  if (
    wlDoc.rootTag !== 'kml' ||
    wlDoc.kmlXmlns !== KML_NS ||
    wlDoc.kmlXmlnsWpml !== WPML_NS
  ) {
    fail({
      ruleId: 'ARCHIVE_XML_NAMESPACE',
      severity: 'error',
      file: 'waylines.wpml',
      message:
        'waylines.wpml missing exact OGC KML 2.2 / DJI WPML 1.0.6 XML namespaces.',
      expected: `xmlns="${KML_NS}" xmlns:wpml="${WPML_NS}"`,
    });
  }

  if (!tplDoc.hasDocument || !wlDoc.hasDocument) {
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
    if (tplDoc.hasExtendedData) {
      fail({
        ruleId: 'STRICT_TEMPLATE_SCHEMA',
        severity: 'error',
        file: 'template.kml',
        message:
          'Strict DJI template mode forbids custom <ExtendedData> blocks in template.kml.',
      });
    }
    const tplFolders = tplDoc.folders;
    for (let f = 0; f < tplFolders.length; f++) {
      const tt = tplFolders[f].templateType ?? '';
      if (!OFFICIAL_STRICT_TEMPLATE_TYPES.has(tt)) {
        fail({
          ruleId: 'STRICT_TEMPLATE_SCHEMA',
          severity: 'error',
          file: 'template.kml',
          folderIndex: f,
          actualValue: tt,
          expected: 'waypoint | mapping2d | mapping3d | mappingStrip',
          message: `Non-standard WPML templateType "${tt}" in strict DJI template mode.`,
        });
      }
      if (tplFolders[f].hasExtendedData) {
        fail({
          ruleId: 'STRICT_TEMPLATE_SCHEMA',
          severity: 'error',
          file: 'template.kml',
          folderIndex: f,
          message:
            'Strict DJI template mode forbids <ExtendedData> inside <Folder>.',
        });
      }
    }
  }

  // Rule 2: Known drone / payload enum pairing & cross-file consistency
  const tplCfg = tplDoc.missionConfig;
  const wlCfg = wlDoc.missionConfig;

  const dEnum = parseStrictNumber(wlCfg.droneEnumValue);
  const dSub = parseStrictNumber(wlCfg.droneSubEnumValue) ?? 0;
  const pEnum = parseStrictNumber(wlCfg.payloadEnumValue);
  const tdEnum = parseStrictNumber(tplCfg.droneEnumValue);
  const tdSub = parseStrictNumber(tplCfg.droneSubEnumValue) ?? 0;
  const tpEnum = parseStrictNumber(tplCfg.payloadEnumValue);

  if (dEnum === null || pEnum === null) {
    fail({
      ruleId: 'DRONE_PAYLOAD_PAIRING',
      severity: 'error',
      file: 'waylines.wpml',
      message:
        'Missing <wpml:droneEnumValue> or <wpml:payloadEnumValue> in waylines.wpml missionConfig.',
    });
  } else {
    if (tdEnum !== dEnum || tdSub !== dSub || tpEnum !== pEnum) {
      fail({
        ruleId: 'DRONE_PAYLOAD_PAIRING',
        severity: 'error',
        file: 'template.kml',
        message:
          'droneInfo/payloadInfo mismatch between template.kml and waylines.wpml.',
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
  const secHeight = parseStrictNumber(wlCfg.takeOffSecurityHeight);
  if (secHeight === null || secHeight < 1.2 || secHeight > 1500) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: secHeight ?? 'missing',
      expected: '[1.2, 1500]',
      message: `takeOffSecurityHeight (${String(wlCfg.takeOffSecurityHeight)}) is outside WPML bounds [1.2, 1500] m.`,
    });
  }
  const transSpeed = parseStrictNumber(wlCfg.globalTransitionalSpeed);
  if (transSpeed === null || transSpeed < 1 || transSpeed > 15) {
    fail({
      ruleId: 'MISSION_CONFIG_BOUNDS',
      severity: 'error',
      file: 'waylines.wpml',
      actualValue: transSpeed ?? 'missing',
      expected: '[1, 15]',
      message: `globalTransitionalSpeed (${String(wlCfg.globalTransitionalSpeed)}) is outside WPML bounds [1, 15] m/s.`,
    });
  }
  if (wlCfg.globalRTHHeight !== undefined) {
    const rthH = parseStrictNumber(wlCfg.globalRTHHeight);
    if (rthH === null || rthH < 20 || rthH > 1500) {
      fail({
        ruleId: 'MISSION_CONFIG_BOUNDS',
        severity: 'error',
        file: 'waylines.wpml',
        actualValue: rthH ?? 'invalid',
        expected: '[20, 1500]',
        message: `globalRTHHeight (${String(wlCfg.globalRTHHeight)}) is outside WPML bounds [20, 1500] m.`,
      });
    }
  }
  if (wlCfg.takeOffRefPoint !== undefined) {
    if (!isValidLatLngAltTriplet(wlCfg.takeOffRefPoint, true)) {
      fail({
        ruleId: 'FINITE_NUMERIC_VALUES',
        severity: 'error',
        file: 'waylines.wpml',
        actualValue: String(wlCfg.takeOffRefPoint),
        expected: 'lat,lng,alt (finite WGS84)',
        message: `Invalid <wpml:takeOffRefPoint> value "${String(wlCfg.takeOffRefPoint)}".`,
      });
    }
  }
  const flyToMode = wlCfg.flyToWaylineMode ?? '';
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
  const finishAct = wlCfg.finishAction ?? '';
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
  const exitRc = wlCfg.exitOnRCLost ?? '';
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
  const execRc = wlCfg.executeRCLostAction ?? '';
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
  const wlFolders = wlDoc.folders;
  if (wlFolders.length === 0) {
    fail({
      ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
      severity: 'error',
      file: 'waylines.wpml',
      message: 'waylines.wpml contains zero executable <Folder> elements.',
    });
    return finalizeReport(checkedRules, failedRules, issues, strictTemplate);
  }

  const maxHorizSpd = droneProfile.flight.maxHorizontalSpeedMs;
  const minGimbalPitch = droneProfile.gimbal.minPitchDeg;
  const maxGimbalPitch = droneProfile.gimbal.maxPitchDeg;
  const minGimbalYaw = droneProfile.gimbal.minYawDeg;
  const maxGimbalYaw = droneProfile.gimbal.maxYawDeg;
  const supportsFreeYaw = droneProfile.gimbal.supportsFreeYaw;
  const focalMm = droneProfile.camera.focalLengthMm;
  const maxZoom = Math.max(1, droneProfile.camera.maxZoom);

  for (let fIdx = 0; fIdx < wlFolders.length; fIdx++) {
    const folder = wlFolders[fIdx];

    // Rule 10: Valid executeHeightMode
    const execMode = folder.executeHeightMode ?? '';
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
    }

    // Folder autoFlightSpeed check (Rule 6)
    const autoSpeed = parseStrictNumber(folder.autoFlightSpeed);
    if (autoSpeed === null || autoSpeed < 1 || autoSpeed > maxHorizSpd) {
      fail({
        ruleId: 'WAYPOINT_SPEED_BOUNDS',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: autoSpeed ?? 'missing',
        expected: `[1, ${maxHorizSpd}]`,
        message: `Folder #${fIdx} autoFlightSpeed (${String(folder.autoFlightSpeed)}) outside [1, ${maxHorizSpd}] m/s.`,
      });
    }

    const pmCount = folder.pmCount;
    if (pmCount < 2) {
      fail({
        ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
        severity: 'error',
        file: 'waylines.wpml',
        folderIndex: fIdx,
        actualValue: pmCount,
        expected: '>= 2',
        message:
          pmCount === 0
            ? `Folder #${fIdx} contains zero waypoint <Placemark> elements (DJI WPML 1.0.6 requires at least 2 waypoints per executable wayline).`
            : `Folder #${fIdx} contains only 1 waypoint <Placemark>; DJI flight controllers require at least 2 distinct waypoints per executable wayline.`,
      });
      if (pmCount === 0) {
        continue;
      }
    }

    const {
      wpIndexVals,
      wpCoordValid,
      wpLngs,
      wpLats,
      wpExecHeights,
      wpSpeeds,
      wpTurnModes,
      wpDampings,
      wpHeadingPoi,
      wpPoiValid,
      wpHasGimbalHeading,
      wpGimbalPitch,
      wpGimbalYaw,
    } = folder;

    for (let i = 0; i < pmCount; i++) {
      // Rule 4: Contiguous 0-based index
      const wpIndex = wpIndexVals[i];
      if (wpIndex !== i) {
        const rawIdx = decodeComplianceSpan(
          wlBytes,
          folder,
          folder.wpIndexStarts[i],
          folder.wpIndexEnds[i],
        );
        fail({
          ruleId: 'CONTIGUOUS_WAYPOINT_INDEX',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: Number.isFinite(wpIndex) ? wpIndex : 'missing',
          expected: String(i),
          message: `Folder #${fIdx} placemark #${i} has non-contiguous <wpml:index> (${String(rawIdx)}).`,
        });
      }

      // Coordinates & finite checks (Rule 18)
      const execH = wpExecHeights[i];
      if (wpCoordValid[i] === 0 || !Number.isFinite(execH)) {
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
      const wpSpeed = wpSpeeds[i];
      if (!Number.isFinite(wpSpeed) || wpSpeed < 1 || wpSpeed > maxHorizSpd) {
        const rawSpd = decodeComplianceSpan(
          wlBytes,
          folder,
          folder.wpSpeedStarts[i],
          folder.wpSpeedEnds[i],
        );
        fail({
          ruleId: 'WAYPOINT_SPEED_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: i,
          actualValue: Number.isFinite(wpSpeed) ? wpSpeed : 'missing',
          expected: `[1, ${maxHorizSpd}]`,
          message: `Folder #${fIdx} WP #${i} speed (${String(rawSpd)}) outside [1, ${maxHorizSpd}] m/s.`,
        });
      }

      // Turn mode & damping
      const turnCode = wpTurnModes[i];
      const dampingDist = wpDampings[i];

      // Rule 7: First & Last stop turn invariant
      if (i === 0 || i === pmCount - 1) {
        if (
          turnCode !== COMP_TURN_STOP_DISCONT ||
          Math.abs(dampingDist) > 1e-6
        ) {
          const turnMode = resolveTurnModeLabel(wlBytes, folder, i, turnCode);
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
      } else if (
        (turnCode === COMP_TURN_PASS_CONT || turnCode === COMP_TURN_COORD) &&
        dampingDist < 0.2
      ) {
        const turnMode = resolveTurnModeLabel(wlBytes, folder, i, turnCode);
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
      } else if (
        (turnCode === COMP_TURN_STOP_DISCONT ||
          turnCode === COMP_TURN_STOP_CONT) &&
        Math.abs(dampingDist) > 1e-6
      ) {
        const turnMode = resolveTurnModeLabel(wlBytes, folder, i, turnCode);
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

      // Rule 9: towardPOI / towardsPOI requires valid waypointPoiPoint
      const poiMode = wpHeadingPoi[i];
      if (poiMode !== 0 && wpPoiValid[i] === 0) {
        const headingMode = poiMode === 1 ? 'towardPOI' : 'towardsPOI';
        const poiRaw =
          decodeComplianceSpan(
            wlBytes,
            folder,
            folder.wpPoiStarts[i],
            folder.wpPoiEnds[i],
          )?.trim() ?? '';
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

      // Rule 15 (waypoint-level gimbal angles)
      if (wpHasGimbalHeading[i] !== 0) {
        const gPitch = wpGimbalPitch[i];
        if (
          Number.isFinite(gPitch) &&
          (gPitch < minGimbalPitch || gPitch > maxGimbalPitch)
        ) {
          fail({
            ruleId: 'GIMBAL_ANGLE_BOUNDS',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: i,
            actualValue: gPitch,
            expected: `[${minGimbalPitch}, ${maxGimbalPitch}]`,
            message: `Folder #${fIdx} WP #${i} gimbal pitch (${gPitch}°) exceeds ${droneProfile.name} limits.`,
          });
        }
        const gYaw = wpGimbalYaw[i];
        if (Number.isFinite(gYaw)) {
          const normYaw = supportsFreeYaw ? gYaw : normalizeSignedAngleDeg(gYaw);
          if (normYaw < minGimbalYaw || normYaw > maxGimbalYaw) {
            fail({
              ruleId: 'GIMBAL_ANGLE_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: i,
              actualValue: gYaw,
              expected: `[${minGimbalYaw}, ${maxGimbalYaw}]`,
              message: `Folder #${fIdx} WP #${i} gimbal yaw (${gYaw}°) exceeds ${droneProfile.name} limits.`,
            });
          }
        }
      }
    }

    // Rules 5 & 8: Consecutive waypoint spacing >= 0.5m AND damping sum < segmentLen
    const ptA = { lng: 0, lat: 0 };
    const ptB = { lng: 0, lat: 0 };
    for (let i = 0; i < pmCount - 1; i++) {
      ptA.lng = wpLngs[i];
      ptA.lat = wpLats[i];
      ptB.lng = wpLngs[i + 1];
      ptB.lat = wpLats[i + 1];
      const horiz = haversineDistanceM(ptA, ptB);
      const a0 = Number.isFinite(wpExecHeights[i]) ? wpExecHeights[i] : 0;
      const a1 = Number.isFinite(wpExecHeights[i + 1])
        ? wpExecHeights[i + 1]
        : 0;
      const dz = a1 - a0;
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

      const dampingSum = wpDampings[i] + wpDampings[i + 1];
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
    const totalGroups = folder.pmAgCount + folder.folderAgOrder.length;
    const {
      pmAgOrder,
      pmAgCount,
      folderAgOrder,
      agWpIdx,
      agIds,
      agStartIdx,
      agEndIdx,
      agTriggerCode,
      agTriggerParam,
      agActStart,
      agActCount,
      actFuncCode,
      actPitchEn,
      actPitchAng,
      actYawEn,
      actYawAng,
      actFocalVals,
      actUseFactor,
      actMd5ZeroOrEmpty,
    } = folder;

    const minZoomFocal = focalMm * 0.98;
    const maxZoomFocal = focalMm * maxZoom * 1.01;
    const maxZoomFactor = maxZoom * 1.01;

    let validGroupIdCount = 0;
    let fastContiguousGroupIds = true;

    for (let ordIdx = 0; ordIdx < totalGroups; ordIdx++) {
      const gi =
        ordIdx < pmAgCount
          ? pmAgOrder[ordIdx]
          : folderAgOrder[ordIdx - pmAgCount];
      const rawWpIdx = agWpIdx[gi];
      const wpIdx = rawWpIdx >= 0 ? rawWpIdx : undefined;

      const rawGId = agIds[gi];
      const gId = Number.isFinite(rawGId) ? rawGId : null;
      if (gId === null || !Number.isInteger(gId) || gId < 0) {
        const idStr = decodeComplianceSpan(
          wlBytes,
          folder,
          folder.agIdStarts[gi],
          folder.agIdEnds[gi],
        );
        fail({
          ruleId: 'CONTIGUOUS_ACTION_GROUP_ID',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: String(idStr ?? 'missing'),
          message: `Folder #${fIdx} has invalid non-integer actionGroupId.`,
        });
      } else {
        if (gId !== validGroupIdCount) {
          fastContiguousGroupIds = false;
        }
        validGroupIdCount++;
      }

      const rawStart = agStartIdx[gi];
      const rawEnd = agEndIdx[gi];
      const startIdx = Number.isFinite(rawStart) ? rawStart : null;
      const endIdx = Number.isFinite(rawEnd) ? rawEnd : null;
      if (
        startIdx === null ||
        endIdx === null ||
        !Number.isInteger(startIdx) ||
        !Number.isInteger(endIdx) ||
        startIdx < 0 ||
        endIdx >= pmCount ||
        startIdx > endIdx
      ) {
        fail({
          ruleId: 'ACTION_GROUP_INDEX_BOUNDS',
          severity: 'error',
          file: 'waylines.wpml',
          folderIndex: fIdx,
          waypointIndex: wpIdx,
          actualValue: `${String(startIdx)}..${String(endIdx)}`,
          expected: `0 <= start <= end < ${pmCount}`,
          message: `Folder #${fIdx} actionGroup #${String(gId)} index bounds [${String(startIdx)}, ${String(endIdx)}] out of range [0, ${pmCount - 1}].`,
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

      const trigCode = agTriggerCode[gi];

      if (
        trigCode === COMP_TRIG_MULT_DIST ||
        trigCode === COMP_TRIG_MULT_TIME
      ) {
        const triggerType =
          trigCode === COMP_TRIG_MULT_DIST
            ? 'multipleDistance'
            : 'multipleTiming';
        const rawTrigParam = agTriggerParam[gi];
        const trigParam = Number.isFinite(rawTrigParam) ? rawTrigParam : null;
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

      if (trigCode === COMP_TRIG_BETWEEN) {
        if (startIdx === null || endIdx === null || startIdx >= endIdx) {
          fail({
            ruleId: 'BETWEEN_POINTS_SPAN',
            severity: 'error',
            file: 'waylines.wpml',
            folderIndex: fIdx,
            waypointIndex: wpIdx,
            actualValue: `${String(startIdx)}..${String(endIdx)}`,
            expected: 'startIndex < endIndex',
            message: `Folder #${fIdx} betweenAdjacentPoints actionGroup #${String(gId)} must satisfy startIndex < endIndex.`,
          });
        }
      }

      const actStart = agActStart[gi];
      const actEnd = actStart + agActCount[gi];
      for (let ai = actStart; ai < actEnd; ai++) {
        const funcCode = actFuncCode[ai];
        if (funcCode === 0) continue;

        // Rule 14b: gimbalEvenlyRotate MUST use betweenAdjacentPoints (V11-03)
        if (
          funcCode === COMP_ACT_GIMBAL_EVENLY &&
          trigCode !== COMP_TRIG_BETWEEN
        ) {
          const triggerType = resolveTriggerTypeLabel(
            wlBytes,
            folder,
            gi,
            trigCode,
          );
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
          funcCode === COMP_ACT_GIMBAL_ROTATE ||
          funcCode === COMP_ACT_GIMBAL_EVENLY ||
          funcCode === COMP_ACT_ORIENTED_SHOOT ||
          funcCode === COMP_ACT_ACCURATE_SHOOT
        ) {
          const pitchEn =
            funcCode !== COMP_ACT_GIMBAL_ROTATE || actPitchEn[ai] === 1;
          const pAng = actPitchAng[ai];
          if (
            pitchEn &&
            Number.isFinite(pAng) &&
            (pAng < minGimbalPitch || pAng > maxGimbalPitch)
          ) {
            const func = resolveActFuncLabel(funcCode);
            fail({
              ruleId: 'GIMBAL_ANGLE_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: pAng,
              expected: `[${minGimbalPitch}, ${maxGimbalPitch}]`,
              message: `Folder #${fIdx} action '${func}' gimbal pitch (${pAng}°) outside ${droneProfile.name} limits.`,
            });
          }

          if (funcCode === COMP_ACT_GIMBAL_ROTATE && actYawEn[ai] === 1) {
            const yAng = actYawAng[ai];
            if (Number.isFinite(yAng)) {
              const normYaw = supportsFreeYaw
                ? yAng
                : normalizeSignedAngleDeg(yAng);
              if (normYaw < minGimbalYaw || normYaw > maxGimbalYaw) {
                fail({
                  ruleId: 'GIMBAL_ANGLE_BOUNDS',
                  severity: 'error',
                  file: 'waylines.wpml',
                  folderIndex: fIdx,
                  waypointIndex: wpIdx,
                  actualValue: yAng,
                  expected: `[${minGimbalYaw}, ${maxGimbalYaw}]`,
                  message: `Folder #${fIdx} gimbalRotate yaw (${yAng}°) outside ${droneProfile.name} limits.`,
                });
              }
            }
          }
        }

        // Rule 16: Zoom focalLength bounds
        if (funcCode === COMP_ACT_ZOOM) {
          const rawFocal = actFocalVals[ai];
          const focal = Number.isFinite(rawFocal) ? rawFocal : null;
          const useFactor = actUseFactor[ai] === 1;
          const minBound = useFactor ? 1 : minZoomFocal;
          const maxBound = useFactor ? maxZoomFactor : maxZoomFocal;
          if (focal === null || focal < minBound || focal > maxBound) {
            const rawFocalStr = decodeComplianceSpan(
              wlBytes,
              folder,
              folder.actFocalStarts[ai],
              folder.actFocalEnds[ai],
            );
            fail({
              ruleId: 'ZOOM_FOCAL_LENGTH_BOUNDS',
              severity: 'error',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: focal ?? 'missing',
              expected: `[${minBound.toFixed(2)}, ${maxBound.toFixed(2)}]`,
              message: `Folder #${fIdx} zoom focalLength (${String(rawFocalStr)}) outside ${droneProfile.name} physical range.`,
            });
          }
        }

        // Rule 17: Zero-MD5 orientedShoot detection
        if (funcCode === COMP_ACT_ORIENTED_SHOOT) {
          if (actMd5ZeroOrEmpty[ai] !== 0) {
            const md5 =
              decodeComplianceSpan(
                wlBytes,
                folder,
                folder.actMd5Starts[ai],
                folder.actMd5Ends[ai],
              )?.trim() ?? '';
            fail({
              ruleId: 'ORIENTED_SHOOT_MD5',
              severity: strictTemplate ? 'error' : 'warning',
              file: 'waylines.wpml',
              folderIndex: fIdx,
              waypointIndex: wpIdx,
              actualValue: md5 || 'missing',
              expected:
                'Non-zero reference photo MD5 (or use rotateYaw + gimbalRotate + takePhoto)',
              message: `Folder #${fIdx} orientedShoot has empty/zero orientedFileMD5; DJI Dock 2/3 and Pilot 2 may reject placeholder orientedShoot without a reference photo.`,
            });
          }
        }
      }
    }

    // Rule 11: Verify contiguous 0..G-1 actionGroupIds within folder
    if (validGroupIdCount > 0 && !fastContiguousGroupIds) {
      const seenGroupIds: number[] = [];
      for (let ordIdx = 0; ordIdx < totalGroups; ordIdx++) {
        const gi =
          ordIdx < pmAgCount
            ? pmAgOrder[ordIdx]
            : folderAgOrder[ordIdx - pmAgCount];
        const gId = agIds[gi];
        if (Number.isFinite(gId) && Number.isInteger(gId) && gId >= 0) {
          seenGroupIds.push(gId);
        }
      }
      const sorted = seenGroupIds.sort((a, b) => a - b);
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

/**
 * Audits in-memory `template.kml` and `waylines.wpml` XML strings directly against
 * all 18 (+1 strict template) DJI Pilot 2 / FlightHub 2 / Dock 2 / Dock 3 WPML 1.0.6
 * flight-controller rules in a single zero-DOM streaming pass.
 */
export function validateDjiWpmlXmlCompliance(
  tplXml: string,
  wlXml: string,
  options?: DjiComplianceOptions,
): DjiComplianceReport {
  const tplIllegal = hasIllegalXml10Chars(tplXml);
  const wlIllegal = hasIllegalXml10Chars(wlXml);
  return validateDjiWpmlBytesCompliance(
    utf8Encoder.encode(tplXml),
    utf8Encoder.encode(wlXml),
    options,
    { tplXml, wlXml, tplIllegal, wlIllegal },
  );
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

  return validateDjiWpmlBytesCompliance(tplBytes, wlBytes, options);
}

export function finalizeDjiComplianceReport(
  checkedRules: number,
  failedRules: Set<DjiComplianceRuleId>,
  issues: DjiComplianceIssue[],
  strictTemplate: boolean,
): DjiComplianceReport {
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
