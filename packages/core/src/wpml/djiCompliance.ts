import { findDroneByWpmlEnum, isKnownDronePayloadPairing } from '../drones.js';
import { haversineDistanceM, isValidWgs84Coord, normalizeSignedAngleDeg } from '../geodesy.js';
import type {
  CompiledWayline, DjiComplianceIssue, DjiComplianceOptions, DjiComplianceReport,
  DjiComplianceRuleId, DroneProfile, Mission, WaypointAction,
} from '../types.js';
import {
  clampSpeedForWpml, computeZoomFocalParam, normalizeWpmlToken, resolveExecuteHeightValue,
  safeInt, safeNum, type PreparedFolderWaypoints,
} from './compiler.js';
import {
  COMP_ACT_ACCURATE_SHOOT, COMP_ACT_GIMBAL_EVENLY, COMP_ACT_GIMBAL_ROTATE,
  COMP_ACT_ORIENTED_SHOOT, COMP_ACT_OTHER, COMP_ACT_OTHER_VALID, COMP_ACT_ZOOM,
  COMP_HEAD_INVALID, COMP_HEAD_TOWARD_POI, COMP_HEAD_TOWARDS_POI, COMP_HEAD_VALID,
  COMP_TRIG_BETWEEN, COMP_TRIG_EMPTY, COMP_TRIG_MULT_DIST, COMP_TRIG_MULT_TIME,
  COMP_TRIG_OTHER, COMP_TRIG_REACH, COMP_TURN_COORD, COMP_TURN_OTHER,
  COMP_TURN_PASS_CONT, COMP_TURN_STOP_CONT, COMP_TURN_STOP_DISCONT,
  decodeComplianceSpan, hasIllegalXml10Chars, hasIllegalXml10Utf8Bytes,
  parseStrictDecimal, parseStrictUnsignedInt, parseWaylinesForComplianceBytes, parseWpmlBytes,
  utf8Encoder, type ComplianceWaylinesFolder,
} from './fastXml.js';
import {
  VALID_EXIT_RC_LOST, VALID_FINISH_ACTIONS, VALID_FLY_TO_MODES, VALID_RC_LOST,
  findStrictWpmlEntry, parseLatLngAltTriplet, safeUnzipKmz,
} from './parser.js';

const KML_NS = 'http://www.opengis.net/kml/2.2';
const WPML_NS = 'http://www.dji.com/wpmz/1.0.6';
const wordSet = (s: string) => new Set(s.split(' '));
const OFFICIAL_STRICT_TEMPLATE_TYPES = wordSet('waypoint mapping2d mapping3d mappingStrip');
const VALID_EXECUTE_HEIGHT_MODES = wordSet('WGS84 relativeToStartPoint realTimeFollowSurface');

const indexMap = (labels: readonly string[]): Record<string, number> => {
  const m: Record<string, number> = Object.create(null);
  for (let i = 1; i < labels.length; i++) m[labels[i]] = i;
  return m;
};
const TURN_LABELS = [
  '', 'toPointAndStopWithDiscontinuityCurvature', 'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature', 'coordinateTurn',
];
const TRIG_LABELS = ['', 'reachPoint', 'betweenAdjacentPoints', 'multipleDistance', 'multipleTiming'];
const ACT_LABELS = ['', 'gimbalRotate', 'gimbalEvenlyRotate', 'orientedShoot', 'accurateShoot', 'zoom'];
const TURN_CODES = indexMap(TURN_LABELS);
const TRIG_CODES = indexMap(TRIG_LABELS);
const ACT_CODES: Record<string, number> = Object.assign(indexMap(ACT_LABELS), {
  takePhoto: COMP_ACT_OTHER_VALID, startRecord: COMP_ACT_OTHER_VALID, stopRecord: COMP_ACT_OTHER_VALID,
  focus: COMP_ACT_OTHER_VALID, customDirName: COMP_ACT_OTHER_VALID, rotateYaw: COMP_ACT_OTHER_VALID,
  hover: COMP_ACT_OTHER_VALID, panoShot: COMP_ACT_OTHER_VALID, recordPointCloud: COMP_ACT_OTHER_VALID,
});
const HEAD_CODES: Record<string, number> = Object.assign(Object.create(null), {
  towardPOI: COMP_HEAD_TOWARD_POI, towardsPOI: COMP_HEAD_TOWARDS_POI,
  followWayline: COMP_HEAD_VALID, manually: COMP_HEAD_VALID,
  fixed: COMP_HEAD_VALID, smoothTransition: COMP_HEAD_VALID,
});
const GIMBAL_ACT_MASK =
  (1 << COMP_ACT_GIMBAL_ROTATE) | (1 << COMP_ACT_GIMBAL_EVENLY) |
  (1 << COMP_ACT_ORIENTED_SHOOT) | (1 << COMP_ACT_ACCURATE_SHOOT);

const NON_FINITE_XML_LEAF_RE = /(?:^|[ \t\r\n,])(?:NaN|[+-]?Infinity)(?=$|[ \t\r\n,])/i;
const KNOWN_FINITE_ENUM_STRINGS = wordSet(
  'safely pointToPoint goHome noAction autoLand gotoFirstWaypoint goContinue executeLostAction ' +
    'goBack landing hover relativeToStartPoint EGM96 WGS84 aboveGroundLevel realTimeFollowSurface ' +
    'followWayline manually fixed smoothTransition towardPOI coordinateTurn ' +
    'toPointAndStopWithDiscontinuityCurvature toPointAndStopWithContinuityCurvature ' +
    'toPointAndPassWithContinuityCurvature manual usePointSetting waypoint mapping2d mapping3d ' +
    'mappingStrip facade mappingPrism mappingCylinder targetDetection time distance takePhoto ' +
    'startRecord stopRecord gimbalRotate gimbalEvenlyRotate zoom rotateYaw orientedShoot ' +
    'accurateShoot panoShot customDirName focus recordPointCloud normalPhoto lowLightSmartShooting ' +
    'panoShot_360 reachPoint betweenAdjacentPoints multipleDistance multipleTiming',
);

export interface CompiledComplianceInput {
  mission: Mission;
  compiled: CompiledWayline;
  emittedTemplateType: string;
  emitAsWaypointPlacemarks: boolean;
  preparedTpl: PreparedFolderWaypoints | undefined;
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface';
  preparedFolders: PreparedFolderWaypoints[];
  strictTemplate: boolean;
}

type IssueExtra = Omit<DjiComplianceIssue, 'ruleId' | 'severity' | 'message'> & {
  severity?: DjiComplianceIssue['severity'];
};
interface DroneBounds {
  name: string; maxHorizSpd: number;
  minPitch: number; maxPitch: number; minYaw: number; maxYaw: number; freeYaw: boolean;
  minZoomFocal: number; maxZoomFocal: number; maxZoomFactor: number;
}
interface ActionAuditSlot {
  fIdx: number; wpIdx: number | undefined; funcCode: number; trigCode: number;
  pitchEn: boolean; pAng: number; yawEn: boolean; yAng: number;
  focal: number | null; useFactor: boolean; md5Bad: boolean;
}

const round2 = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(2)) : Number.NaN);
const isNonNegInt = (v: number | null): v is number => v !== null && Number.isInteger(v) && v >= 0;
const parseStrictNumber = parseStrictDecimal;

const emptySlot = (): ActionAuditSlot => ({
  fIdx: 0, wpIdx: undefined, funcCode: 0, trigCode: 0,
  pitchEn: false, pAng: 0, yawEn: false, yAng: 0, focal: null, useFactor: false, md5Bad: false,
});

/**
 * Single-source-of-truth DJI WPML 1.0.6 rule evaluator shared by BOTH
 * zero-decode byte validation and zero-XML direct compile self-audit.
 */
class ComplianceAuditor {
  readonly checkedRules: number;
  readonly issues: DjiComplianceIssue[] = [];
  readonly failedRules = new Set<DjiComplianceRuleId>();
  bounds!: DroneBounds;

  constructor(readonly strictTemplate: boolean) {
    this.checkedRules = strictTemplate ? 19 : 18;
  }

  err(ruleId: DjiComplianceRuleId, message: string, extra?: IssueExtra): void {
    const severity = extra?.severity ?? 'error';
    this.issues.push({ ruleId, severity, file: 'waylines.wpml', ...extra, message });
    if (severity === 'error') this.failedRules.add(ruleId);
  }

  wpErr(
    ruleId: DjiComplianceRuleId, folderIndex: number, waypointIndex: number | undefined,
    message: string, actualValue?: number | string, expected?: string, severity?: DjiComplianceIssue['severity'],
  ): void {
    const extra: IssueExtra = { folderIndex, waypointIndex };
    if (actualValue !== undefined) extra.actualValue = actualValue;
    if (expected !== undefined) extra.expected = expected;
    if (severity !== undefined) extra.severity = severity;
    this.err(ruleId, message, extra);
  }

  finish(): DjiComplianceReport {
    return finalizeDjiComplianceReport(this.checkedRules, this.failedRules, this.issues, this.strictTemplate);
  }

  checkDroneAndPayload(
    dEnum: number | null, dSub: number, pEnum: number | null,
    tpl?: { dEnum: number | null; dSub: number; pEnum: number | null },
  ): DroneProfile {
    let profile: DroneProfile;
    if (dEnum === null || pEnum === null) {
      this.err('DRONE_PAYLOAD_PAIRING', 'Missing <wpml:droneEnumValue> or <wpml:payloadEnumValue> in waylines.wpml missionConfig.');
      profile = findDroneByWpmlEnum(0, 0, 0);
    } else {
      if (tpl && (tpl.dEnum !== dEnum || tpl.dSub !== dSub || tpl.pEnum !== pEnum)) {
        this.err('DRONE_PAYLOAD_PAIRING', 'droneInfo/payloadInfo mismatch between template.kml and waylines.wpml.', { file: 'template.kml' });
      }
      if (!isKnownDronePayloadPairing(dEnum, dSub, pEnum)) {
        this.err('DRONE_PAYLOAD_PAIRING', `Unknown or mismatched DJI drone/payload enum pairing (${dEnum}/${dSub}, payload ${pEnum}).`, {
          actualValue: `${dEnum}/${dSub}/${pEnum}`,
        });
      } else if (dEnum === 0 && pEnum === 0) {
        this.err(
          'DRONE_PAYLOAD_PAIRING',
          'Generic Open Drone enum (0/0/0) is not a DJI hardware profile and will be rejected by DJI Pilot 2 / Dock controllers.',
          { severity: this.strictTemplate ? 'error' : 'warning', actualValue: '0/0/0', expected: 'Real DJI aircraft/payload enum pairing' },
        );
      }
      profile = findDroneByWpmlEnum(dEnum, dSub, pEnum);
    }
    const focalMm = profile.camera.focalLengthMm, maxZoom = Math.max(1, profile.camera.maxZoom);
    this.bounds = {
      name: profile.name, maxHorizSpd: profile.flight.maxHorizontalSpeedMs,
      minPitch: profile.gimbal.minPitchDeg, maxPitch: profile.gimbal.maxPitchDeg,
      minYaw: profile.gimbal.minYawDeg, maxYaw: profile.gimbal.maxYawDeg, freeYaw: profile.gimbal.supportsFreeYaw,
      minZoomFocal: focalMm * 0.98, maxZoomFocal: focalMm * maxZoom * 1.01, maxZoomFactor: maxZoom * 1.01,
    };
    return profile;
  }

  checkMissionConfig(cfg: {
    checkNumeric: boolean; rawSecHeight?: string; rawTransSpeed?: string;
    rawRthHeight?: string; takeOffRefPoint?: string;
    flyToMode: string; finishAct: string; exitRc: string; execRc: string;
  }): void {
    if (cfg.checkNumeric) {
      const checkRange = (raw: string | undefined, name: string, min: number, max: number, unit: string, missing: string) => {
        const v = parseStrictNumber(raw);
        if (v === null || v < min || v > max) {
          this.err('MISSION_CONFIG_BOUNDS', `${name} (${String(raw)}) is outside WPML bounds [${min}, ${max}] ${unit}.`, {
            actualValue: v ?? missing, expected: `[${min}, ${max}]`,
          });
        }
      };
      checkRange(cfg.rawSecHeight, 'takeOffSecurityHeight', 1.2, 1500, 'm', 'missing');
      checkRange(cfg.rawTransSpeed, 'globalTransitionalSpeed', 1, 15, 'm/s', 'missing');
      if (cfg.rawRthHeight !== undefined) checkRange(cfg.rawRthHeight, 'globalRTHHeight', 20, 1500, 'm', 'invalid');
      if (cfg.takeOffRefPoint !== undefined && !parseLatLngAltTriplet(cfg.takeOffRefPoint, true)) {
        this.err('FINITE_NUMERIC_VALUES', `Invalid <wpml:takeOffRefPoint> value "${String(cfg.takeOffRefPoint)}".`, {
          actualValue: String(cfg.takeOffRefPoint), expected: 'lat,lng,alt (finite WGS84)',
        });
      }
    }
    const checks: Array<[string, Set<string>, string, string]> = [
      [cfg.flyToMode, VALID_FLY_TO_MODES, 'flyToWaylineMode', 'safely | pointToPoint'],
      [cfg.finishAct, VALID_FINISH_ACTIONS, 'finishAction', 'goHome | noAction | autoLand | gotoFirstWaypoint'],
      [cfg.exitRc, VALID_RC_LOST, 'exitOnRCLost', 'goContinue | executeLostAction'],
    ];
    if (cfg.exitRc === 'executeLostAction') checks.push([cfg.execRc, VALID_EXIT_RC_LOST, 'executeRCLostAction', 'goBack | landing | hover']);
    for (const [val, set, name, expected] of checks) {
      if (!set.has(val)) this.err('MISSION_CONFIG_BOUNDS', `Invalid ${name} "${val}".`, { actualValue: val, expected });
    }
  }

  checkFolderHeader(
    fIdx: number, execMode: string, autoSpeed: number | null, rawAutoSpeed: string | undefined, pmCount: number,
  ): boolean {
    if (!VALID_EXECUTE_HEIGHT_MODES.has(execMode)) {
      this.err('EXECUTE_HEIGHT_MODE', `Folder #${fIdx} has invalid executeHeightMode "${execMode}".`, {
        folderIndex: fIdx, actualValue: execMode, expected: 'WGS84 | relativeToStartPoint | realTimeFollowSurface',
      });
    }
    if (autoSpeed === null || autoSpeed < 1 || autoSpeed > this.bounds.maxHorizSpd) {
      this.err('WAYPOINT_SPEED_BOUNDS', `Folder #${fIdx} autoFlightSpeed (${String(rawAutoSpeed)}) outside [1, ${this.bounds.maxHorizSpd}] m/s.`, {
        folderIndex: fIdx, actualValue: autoSpeed ?? 'missing', expected: `[1, ${this.bounds.maxHorizSpd}]`,
      });
    }
    if (pmCount < 2) {
      this.err(
        'CONTIGUOUS_WAYPOINT_INDEX',
        pmCount === 0
          ? `Folder #${fIdx} contains zero waypoint <Placemark> elements (DJI WPML 1.0.6 requires at least 2 waypoints per executable wayline).`
          : `Folder #${fIdx} contains only 1 waypoint <Placemark>; DJI flight controllers require at least 2 distinct waypoints per executable wayline.`,
        { folderIndex: fIdx, actualValue: pmCount, expected: '>= 2' },
      );
      if (pmCount === 0) return false;
    }
    return true;
  }

  checkWaypointSpeed(fIdx: number, i: number, wpSpeed: number, getRawSpd: () => string | undefined): void {
    if (!Number.isFinite(wpSpeed) || wpSpeed < 1 || wpSpeed > this.bounds.maxHorizSpd) {
      this.wpErr(
        'WAYPOINT_SPEED_BOUNDS', fIdx, i,
        `Folder #${fIdx} WP #${i} speed (${String(getRawSpd())}) outside [1, ${this.bounds.maxHorizSpd}] m/s.`,
        Number.isFinite(wpSpeed) ? wpSpeed : 'missing', `[1, ${this.bounds.maxHorizSpd}]`,
      );
    }
  }

  checkWaypointTurn(fIdx: number, i: number, pmCount: number, turnCode: number, damping: number, getLabel: () => string): void {
    const finiteDamp = Number.isFinite(damping);
    if (!finiteDamp) {
      this.wpErr('FINITE_NUMERIC_VALUES', fIdx, i, `Folder #${fIdx} WP #${i} has non-numeric waypointTurnDampingDist.`, 'invalid', 'finite number >= 0');
    }
    if (i === 0 || i === pmCount - 1) {
      if (turnCode !== COMP_TURN_STOP_DISCONT || (finiteDamp && Math.abs(damping) > 1e-6)) {
        this.wpErr(
          'FIRST_LAST_STOP_TURN', fIdx, i,
          `Folder #${fIdx} ${i === 0 ? 'first' : 'last'} WP #${i} must use toPointAndStopWithDiscontinuityCurvature with dampingDist=0.`,
          `${getLabel()} (${finiteDamp ? damping : 'invalid'}m)`, 'toPointAndStopWithDiscontinuityCurvature (0m)',
        );
      }
    } else if (turnCode === COMP_TURN_OTHER) {
      const label = getLabel();
      this.wpErr(
        'TURN_DAMPING_INVARIANT', fIdx, i,
        `Folder #${fIdx} WP #${i} has invalid waypointTurnMode "${label || 'missing'}".`,
        label || 'missing',
        'toPointAndStopWithDiscontinuityCurvature | toPointAndStopWithContinuityCurvature | toPointAndPassWithContinuityCurvature | coordinateTurn',
      );
    } else if (finiteDamp && (turnCode === COMP_TURN_PASS_CONT || turnCode === COMP_TURN_COORD) && damping < 0.2) {
      this.wpErr(
        'TURN_DAMPING_INVARIANT', fIdx, i,
        `Folder #${fIdx} curved WP #${i} (${getLabel()}) has dampingDist ${damping}m < 0.2m minimum.`, damping, '>= 0.2 m',
      );
    } else if (finiteDamp && (turnCode === COMP_TURN_STOP_DISCONT || turnCode === COMP_TURN_STOP_CONT) && Math.abs(damping) > 1e-6) {
      this.wpErr(
        'TURN_DAMPING_INVARIANT', fIdx, i,
        `Folder #${fIdx} stop-turn WP #${i} (${getLabel()}) must have waypointTurnDampingDist = 0 (got ${damping}m).`,
        damping, '0 m (stop turn mode)',
      );
    }
  }

  checkWaypointHeading(
    fIdx: number, i: number, headCode: number, poiValid: boolean,
    getHeadLabel: () => string, getPoiRaw: () => string | undefined,
  ): void {
    if (headCode === COMP_HEAD_INVALID) {
      const label = getHeadLabel();
      this.wpErr(
        'TOWARD_POI_VALID', fIdx, i,
        `Folder #${fIdx} WP #${i} has invalid waypointHeadingMode "${label || 'missing'}".`,
        label || 'missing', 'followWayline | manually | fixed | smoothTransition | towardPOI',
      );
    } else if ((headCode === COMP_HEAD_TOWARD_POI || headCode === COMP_HEAD_TOWARDS_POI) && !poiValid) {
      const hMode = headCode === COMP_HEAD_TOWARD_POI ? 'towardPOI' : 'towardsPOI';
      this.wpErr(
        'TOWARD_POI_VALID', fIdx, i,
        `Folder #${fIdx} WP #${i} uses headingMode="${hMode}" without a valid <wpml:waypointPoiPoint>.`,
        getPoiRaw() || 'missing', 'lat,lng,alt',
      );
    }
  }

  checkActionGroupTrigger(
    fIdx: number, wpIdx: number | undefined, gId: number | null, trigCode: number,
    startIdx: number | null, endIdx: number | null, trigParam: number | null,
    boundsValid: boolean, getTrigLabel: () => string,
  ): void {
    if (trigCode === COMP_TRIG_EMPTY || trigCode === COMP_TRIG_OTHER) {
      const trig = getTrigLabel();
      this.wpErr(
        'ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx,
        `Folder #${fIdx} actionGroup #${String(gId)} has invalid actionTriggerType "${trig || 'missing'}".`,
        trig || 'missing', 'reachPoint | betweenAdjacentPoints | multipleDistance | multipleTiming',
      );
    } else if (trigCode === COMP_TRIG_REACH) {
      if (boundsValid && startIdx !== null && endIdx !== null && startIdx !== endIdx) {
        this.wpErr(
          'ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx,
          `Folder #${fIdx} reachPoint actionGroup #${String(gId)} must satisfy startIndex === endIndex (got ${startIdx}..${endIdx}).`,
          `${startIdx}..${endIdx}`, 'startIndex === endIndex',
        );
      }
    } else if (trigCode === COMP_TRIG_MULT_DIST || trigCode === COMP_TRIG_MULT_TIME) {
      const triggerType = TRIG_LABELS[trigCode];
      if (trigParam === null || trigParam <= 0) {
        this.wpErr(
          'CONTINUOUS_TRIGGER_PARAM', fIdx, wpIdx,
          `Folder #${fIdx} ${triggerType} actionGroup #${String(gId)} requires positive <wpml:actionTriggerParam>.`,
          trigParam ?? 'missing', '> 0',
        );
      }
      if (startIdx !== null && endIdx !== null && startIdx >= endIdx) {
        this.wpErr(
          'CONTINUOUS_TRIGGER_PARAM', fIdx, wpIdx,
          `Folder #${fIdx} ${triggerType} actionGroup #${String(gId)} must span at least two waypoints (startIndex < endIndex).`,
          `${startIdx}..${endIdx}`, 'startIndex < endIndex',
        );
      }
    } else if (trigCode === COMP_TRIG_BETWEEN && (startIdx === null || endIdx === null || startIdx >= endIdx)) {
      this.wpErr(
        'BETWEEN_POINTS_SPAN', fIdx, wpIdx,
        `Folder #${fIdx} betweenAdjacentPoints actionGroup #${String(gId)} must satisfy startIndex < endIndex.`,
        `${String(startIdx)}..${String(endIdx)}`, 'startIndex < endIndex',
      );
    }
  }

  checkGimbalAngles(
    fIdx: number, wpIdx: number | undefined, actionFunc: string | null,
    checkPitch: boolean, pAng: number, checkYaw: boolean, yAng: number,
  ): void {
    const b = this.bounds;
    const reportAxis = (raw: number, norm: number, min: number, max: number, axis: 'pitch' | 'yaw') => {
      if (!Number.isFinite(raw) || norm < min || norm > max) {
        const valLabel = Number.isFinite(raw) ? `${raw}°` : 'invalid/missing';
        const subject = actionFunc === null
          ? `WP #${wpIdx} gimbal ${axis} (${valLabel}) exceeds`
          : axis === 'pitch'
            ? `action '${actionFunc}' gimbal pitch (${valLabel}) outside`
            : `gimbalRotate yaw (${valLabel}) outside`;
        this.wpErr(
          'GIMBAL_ANGLE_BOUNDS', fIdx, wpIdx,
          `Folder #${fIdx} ${subject} ${b.name} limits.`,
          Number.isFinite(raw) ? raw : 'invalid', `[${min}, ${max}]`,
        );
      }
    };
    if (checkPitch) reportAxis(pAng, pAng, b.minPitch, b.maxPitch, 'pitch');
    if (checkYaw) reportAxis(yAng, b.freeYaw ? yAng : normalizeSignedAngleDeg(yAng), b.minYaw, b.maxYaw, 'yaw');
  }

  checkLeg(fIdx: number, i: number, dist3d: number, dampingSum: number): void {
    if (dist3d < 0.5) {
      this.wpErr(
        'MIN_WAYPOINT_SPACING', fIdx, i + 1,
        `Folder #${fIdx} consecutive waypoints #${i} -> #${i + 1} are only ${dist3d.toFixed(3)}m apart (< 0.5m DJI minimum).`,
        Number(dist3d.toFixed(3)), '>= 0.5 m',
      );
    }
    if (dampingSum > 0 && dampingSum >= dist3d) {
      this.wpErr(
        'TURN_DAMPING_INVARIANT', fIdx, i,
        `Folder #${fIdx} leg #${i}->#${i + 1} damping sum (${dampingSum.toFixed(2)}m) >= leg length (${dist3d.toFixed(2)}m).`,
        Number(dampingSum.toFixed(2)), `< ${dist3d.toFixed(2)} m`,
      );
    }
  }

  checkAction(
    s: ActionAuditSlot, getFuncLabel: () => string, getTrigLabel: () => string,
    getRawFocal: () => string | undefined, getMd5: () => string,
  ): void {
    const { fIdx, wpIdx, funcCode, trigCode } = s;
    if (funcCode === COMP_ACT_OTHER) {
      const fn = getFuncLabel();
      this.wpErr(
        'ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx,
        `Folder #${fIdx} action has invalid actionActuatorFunc "${fn || 'missing'}".`,
        fn || 'missing', 'Valid WPML 1.0.6 actionActuatorFunc',
      );
      return;
    }
    if (funcCode === COMP_ACT_OTHER_VALID) return;

    if (funcCode === COMP_ACT_GIMBAL_EVENLY && trigCode !== COMP_TRIG_BETWEEN) {
      const trig = getTrigLabel();
      this.wpErr(
        'BETWEEN_POINTS_SPAN', fIdx, wpIdx,
        `Folder #${fIdx} action 'gimbalEvenlyRotate' must use actionTriggerType="betweenAdjacentPoints" (got "${trig}").`,
        trig || 'missing', 'betweenAdjacentPoints',
      );
    }
    if (((1 << funcCode) & GIMBAL_ACT_MASK) !== 0) {
      this.checkGimbalAngles(
        fIdx, wpIdx, ACT_LABELS[funcCode] ?? '',
        funcCode !== COMP_ACT_GIMBAL_ROTATE || s.pitchEn, s.pAng,
        funcCode === COMP_ACT_GIMBAL_ROTATE && s.yawEn, s.yAng,
      );
    } else if (funcCode === COMP_ACT_ZOOM) {
      const minB = s.useFactor ? 1 : this.bounds.minZoomFocal;
      const maxB = s.useFactor ? this.bounds.maxZoomFactor : this.bounds.maxZoomFocal;
      if (s.focal === null || s.focal < minB || s.focal > maxB) {
        this.wpErr(
          'ZOOM_FOCAL_LENGTH_BOUNDS', fIdx, wpIdx,
          `Folder #${fIdx} zoom focalLength (${String(getRawFocal())}) outside ${this.bounds.name} physical range.`,
          s.focal ?? 'missing', `[${minB.toFixed(2)}, ${maxB.toFixed(2)}]`,
        );
      }
    }
    if ((funcCode === COMP_ACT_ORIENTED_SHOOT || funcCode === COMP_ACT_ACCURATE_SHOOT) && s.md5Bad) {
      this.wpErr(
        'ORIENTED_SHOOT_MD5', fIdx, wpIdx,
        `Folder #${fIdx} ${ACT_LABELS[funcCode]} has empty/invalid/zero orientedFileMD5; ` +
          'DJI Dock 2/3 and Pilot 2 may reject placeholder photo shoots without a valid 32-hex reference photo MD5.',
        getMd5() || 'missing',
        'Non-zero 32-hex reference photo MD5 (or use rotateYaw + gimbalRotate + takePhoto)',
        this.strictTemplate ? 'error' : 'warning',
      );
    }
  }
}

// --- Direct Compiled Wayline Compliance Evaluator (Zero-XML Re-Tokenization) ---

function isNonFiniteEmittedLeaf(raw: unknown): boolean {
  if (typeof raw === 'string' && KNOWN_FINITE_ENUM_STRINGS.has(raw)) return false;
  if (typeof raw === 'number') return !Number.isFinite(raw);
  const cleaned = normalizeWpmlToken(raw);
  return cleaned.length >= 3 && NON_FINITE_XML_LEAF_RE.test(cleaned);
}

const anyNonFinite = (...vals: unknown[]) => vals.some(isNonFiniteEmittedLeaf);

function hasNonFiniteInEmittedAction(act: WaypointAction): boolean {
  const normType = normalizeWpmlToken(act.type);
  if (isNonFiniteEmittedLeaf(normType)) return true;
  if (normType === 'orientedShoot' || normType === 'accurateShoot') return isNonFiniteEmittedLeaf(act.orientedPhotoMode ?? 'normalPhoto');
  return normType === 'panoShot' && isNonFiniteEmittedLeaf(act.panoMode ?? 'panoShot_360');
}

function hasNonFiniteInPreparedFolder(folder: PreparedFolderWaypoints, c: Mission['config']): boolean {
  const hasTriggers = folder.triggersByStartLocal.size > 0;
  for (let i = 0; i < folder.waypoints.length; i++) {
    const wp = folder.waypoints[i];
    if (isNonFiniteEmittedLeaf(wp.headingMode ?? c.globalHeadingMode) || isNonFiniteEmittedLeaf(wp.turnMode ?? c.globalTurnMode)) return true;
    for (let a = 0; a < wp.actions.length; a++) if (hasNonFiniteInEmittedAction(wp.actions[a])) return true;
    if (hasTriggers) {
      const trigs = folder.triggersByStartLocal.get(i);
      if (trigs) {
        for (const t of trigs) {
          if (t.endIndex > t.startIndex && t.triggerParam > 0 && (isNonFiniteEmittedLeaf(t.triggerType) || hasNonFiniteInEmittedAction(t.action))) return true;
        }
      }
    }
  }
  return false;
}

export function evaluateCompiledWaylinesCompliance(input: CompiledComplianceInput): DjiComplianceReport {
  const {
    mission, compiled, emittedTemplateType, emitAsWaypointPlacemarks,
    preparedTpl, executeHeightMode, preparedFolders, strictTemplate,
  } = input;
  const drone = compiled.drone, c = mission.config;
  const auditor = new ComplianceAuditor(strictTemplate);

  const cfgBad = anyNonFinite(c.flyToWaylineMode, c.finishAction, c.exitOnRcLost, c.executeRcLostAction);
  let tplBad = cfgBad || anyNonFinite(emittedTemplateType, c.heightMode, c.globalTurnMode, c.gimbalPitchMode);
  let tplFolderBad: boolean | undefined;
  if (!tplBad) {
    if (emitAsWaypointPlacemarks && preparedTpl) tplBad = tplFolderBad = hasNonFiniteInPreparedFolder(preparedTpl, c);
    else if ((compiled.wpmlTemplateType === 'mapping2d' || compiled.wpmlTemplateType === 'mapping3d') && mission.areaParams) {
      tplBad = isNonFiniteEmittedLeaf(mission.areaParams.shootMode);
    } else if (compiled.wpmlTemplateType === 'mappingStrip' && mission.stripParams) {
      tplBad = isNonFiniteEmittedLeaf(mission.stripParams.shootMode);
    }
  }
  let wlBad = cfgBad || isNonFiniteEmittedLeaf(executeHeightMode);
  if (!wlBad) {
    for (const folder of preparedFolders) {
      if (folder === preparedTpl && tplFolderBad !== undefined ? tplFolderBad : hasNonFiniteInPreparedFolder(folder, c)) { wlBad = true; break; }
    }
  }
  if (tplBad) auditor.err('FINITE_NUMERIC_VALUES', 'template.kml contains non-finite NaN or Infinity value.', { file: 'template.kml' });
  if (wlBad) auditor.err('FINITE_NUMERIC_VALUES', 'waylines.wpml contains non-finite NaN or Infinity value.');

  auditor.checkDroneAndPayload(safeInt(drone.droneEnumValue, 0), safeInt(drone.droneSubEnumValue, 0), safeInt(drone.payloadEnumValue, 0));
  auditor.checkMissionConfig({
    checkNumeric: false,
    flyToMode: normalizeWpmlToken(c.flyToWaylineMode),
    finishAct: normalizeWpmlToken(c.finishAction),
    exitRc: normalizeWpmlToken(c.exitOnRcLost),
    execRc: normalizeWpmlToken(c.executeRcLostAction),
  });
  if (preparedFolders.length === 0) {
    auditor.err('CONTIGUOUS_WAYPOINT_INDEX', 'waylines.wpml contains zero executable <Folder> elements.');
    return auditor.finish();
  }

  const autoSpeed = round2(clampSpeedForWpml(c.globalSpeedMs, drone.flight.defaultSpeedMs, drone));
  const autoSpeedStr = autoSpeed.toFixed(2);
  const ptA = { lng: 0, lat: 0 }, ptB = { lng: 0, lat: 0 };
  const slot = emptySlot();

  const auditAction = (act: WaypointAction, triggerType: string, fIdx: number, wpIdx: number) => {
    const rawFunc = normalizeWpmlToken(act.type);
    const funcCode = ACT_CODES[rawFunc] ?? COMP_ACT_OTHER;
    if (funcCode === COMP_ACT_OTHER_VALID) return;
    slot.fIdx = fIdx; slot.wpIdx = wpIdx; slot.funcCode = funcCode; slot.trigCode = TRIG_CODES[triggerType] ?? COMP_TRIG_OTHER;
    slot.pitchEn = act.gimbalPitchDeg !== undefined; slot.yawEn = act.gimbalYawDeg !== undefined;
    slot.pAng = Number.NaN; slot.yAng = Number.NaN; slot.focal = null; slot.useFactor = false;
    slot.md5Bad = funcCode === COMP_ACT_ORIENTED_SHOOT || funcCode === COMP_ACT_ACCURATE_SHOOT;
    let rawFocalStr = '';

    if (funcCode === COMP_ACT_ZOOM) {
      const z = computeZoomFocalParam(act, drone);
      slot.useFactor = z.useFactor; slot.focal = round2(z.focalVal); rawFocalStr = z.focalVal.toFixed(2);
    } else if (funcCode !== COMP_ACT_OTHER) {
      const fb = funcCode === COMP_ACT_ORIENTED_SHOOT || funcCode === COMP_ACT_ACCURATE_SHOOT ? -45 : 0;
      slot.pAng = round2(safeNum(act.gimbalPitchDeg, fb));
      if (funcCode === COMP_ACT_GIMBAL_ROTATE && slot.yawEn) slot.yAng = round2(normalizeSignedAngleDeg(safeNum(act.gimbalYawDeg, 0)));
    }
    auditor.checkAction(slot, () => rawFunc, () => triggerType, () => rawFocalStr, () => '00000000000000000000000000000000');
  };

  for (let fIdx = 0; fIdx < preparedFolders.length; fIdx++) {
    const folder = preparedFolders[fIdx], sliceWps = folder.waypoints, pmCount = sliceWps.length;
    if (!auditor.checkFolderHeader(fIdx, executeHeightMode, autoSpeed, autoSpeedStr, pmCount)) continue;

    for (let i = 0; i < pmCount; i++) {
      const wp = sliceWps[i];
      if (!Number.isFinite(resolveExecuteHeightValue(wp, executeHeightMode))) {
        auditor.wpErr('FINITE_NUMERIC_VALUES', fIdx, i, `Folder #${fIdx} WP #${i} has invalid coordinates or non-finite executeHeight.`);
      }
      const wpSpeed = round2(clampSpeedForWpml(wp.speedMs, autoSpeed, drone));
      auditor.checkWaypointSpeed(fIdx, i, wpSpeed, () => wpSpeed.toFixed(2));
      const turnMode = normalizeWpmlToken(wp.turnMode ?? c.globalTurnMode);
      auditor.checkWaypointTurn(fIdx, i, pmCount, TURN_CODES[turnMode] ?? COMP_TURN_OTHER, round2(safeNum(wp.turnDampingDistM, 0)), () => turnMode);
      const headMode = normalizeWpmlToken(wp.headingMode ?? c.globalHeadingMode);
      const headCode = HEAD_CODES[headMode] ?? COMP_HEAD_INVALID;
      const p = wp.poiPoint;
      const poiValid = Boolean(p && isValidWgs84Coord(p.lng, p.lat) && Number.isFinite(p.alt));
      auditor.checkWaypointHeading(
        fIdx, i, headCode, poiValid, () => headMode,
        () => (p && isValidWgs84Coord(p.lng, p.lat) ? `${p.lat.toFixed(7)},${p.lng.toFixed(7)},${safeNum(p.alt, 0).toFixed(2)}` : undefined),
      );
      if (wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined) {
        auditor.checkGimbalAngles(
          fIdx, i, null, true, round2(safeNum(wp.gimbalPitchDeg, 0)), true, round2(normalizeSignedAngleDeg(safeNum(wp.gimbalYawDeg, 0))),
        );
      }
    }

    for (let i = 0; i < pmCount - 1; i++) {
      const approxLen = folder.segLens[i];
      const dampingSum = round2(safeNum(sliceWps[i].turnDampingDistM, 0)) + round2(safeNum(sliceWps[i + 1].turnDampingDistM, 0));
      if (approxLen < 0.55 || (dampingSum > 0 && dampingSum >= approxLen - 0.05)) {
        ptA.lng = Number(sliceWps[i].lng.toFixed(7)); ptA.lat = Number(sliceWps[i].lat.toFixed(7));
        ptB.lng = Number(sliceWps[i + 1].lng.toFixed(7)); ptB.lat = Number(sliceWps[i + 1].lat.toFixed(7));
        const dz = resolveExecuteHeightValue(sliceWps[i + 1], executeHeightMode) - resolveExecuteHeightValue(sliceWps[i], executeHeightMode);
        auditor.checkLeg(fIdx, i, Math.hypot(haversineDistanceM(ptA, ptB), dz), dampingSum);
      }
    }

    const hasTriggers = folder.triggersByStartLocal.size > 0;
    let groupCounter = 0;
    for (let i = 0; i < pmCount; i++) {
      const acts = sliceWps[i].actions;
      let reachCount = 0, betweenCount = 0;
      for (const act of acts) if (normalizeWpmlToken(act.type) === 'gimbalEvenlyRotate') betweenCount++; else reachCount++;
      if (reachCount > 0) {
        groupCounter++;
        for (const act of acts) if (normalizeWpmlToken(act.type) !== 'gimbalEvenlyRotate') auditAction(act, 'reachPoint', fIdx, i);
      }
      if (betweenCount > 0) {
        groupCounter++;
        const trig = pmCount >= 2 ? 'betweenAdjacentPoints' : 'reachPoint';
        for (const act of acts) if (normalizeWpmlToken(act.type) === 'gimbalEvenlyRotate') auditAction(act, trig, fIdx, i);
      }
      if (hasTriggers) {
        const legTrigs = folder.triggersByStartLocal.get(i);
        if (legTrigs) {
          for (const t of legTrigs) {
            if (t.endIndex > t.startIndex && t.triggerParam > 0) {
              const gId = groupCounter++;
              const rawTrig = normalizeWpmlToken(t.triggerType);
              const trigCode = TRIG_CODES[rawTrig] ?? COMP_TRIG_OTHER;
              const trigParam = trigCode === COMP_TRIG_MULT_DIST || trigCode === COMP_TRIG_MULT_TIME
                ? round2(Math.max(0.1, safeNum(t.triggerParam, 5)))
                : null;
              auditor.checkActionGroupTrigger(fIdx, i, gId, trigCode, t.startIndex, t.endIndex, trigParam, true, () => rawTrig);
              auditAction(t.action, rawTrig, fIdx, i);
            }
          }
        }
      }
    }
  }
  return auditor.finish();
}

// --- Byte / XML / KMZ Compliance Validators ---

function resolveByteLabel(
  labels: readonly string[], code: number, buf: Uint8Array, folder: ComplianceWaylinesFolder, start: number, end: number,
): string {
  if (code === 0 && labels === TRIG_LABELS) return '';
  return (code > 0 && labels[code]) || decodeComplianceSpan(buf, folder, start, end) || '';
}

/**
 * Audits in-memory UTF-8 `template.kml` and `waylines.wpml` byte buffers directly
 * against all 18 (+1 strict template) DJI WPML 1.0.6 flight-controller rules.
 */
export function validateDjiWpmlBytesCompliance(
  tplBytes: Uint8Array, wlBytes: Uint8Array, options?: DjiComplianceOptions,
  prechecked?: { tplXml?: string; wlXml?: string; tplIllegal?: boolean; wlIllegal?: boolean },
): DjiComplianceReport {
  const strictTemplate = Boolean(options?.strictTemplate);
  const auditor = new ComplianceAuditor(strictTemplate);
  const tplParsed = parseWpmlBytes(tplBytes, { checkNonFiniteLeaves: true, skipPlacemarks: true, rawXmlForFallback: prechecked?.tplXml });
  const wlParsed = parseWaylinesForComplianceBytes(wlBytes, { checkNonFiniteLeaves: true, rawXmlForFallback: prechecked?.wlXml });

  for (const [file, illegal, parsed] of [
    ['template.kml', prechecked?.tplIllegal ?? hasIllegalXml10Utf8Bytes(tplBytes), tplParsed],
    ['waylines.wpml', prechecked?.wlIllegal ?? hasIllegalXml10Utf8Bytes(wlBytes), wlParsed],
  ] as const) {
    if (illegal) {
      auditor.err(
        'ARCHIVE_XML_NAMESPACE',
        `${file} contains illegal W3C XML 1.0 control or non-character code points rejected by DJI Expat XML parsers.`,
        { file },
      );
    }
    if (!parsed.ok) auditor.err('ARCHIVE_XML_NAMESPACE', `Malformed XML in ${file}: ${parsed.error}.`, { file });
    if (parsed.hasNonFiniteNumericLeaf) auditor.err('FINITE_NUMERIC_VALUES', `${file} contains non-finite NaN or Infinity value.`, { file });
  }
  if (!tplParsed.ok || !wlParsed.ok) return auditor.finish();

  const tplDoc = tplParsed.doc, wlDoc = wlParsed.doc;
  for (const [doc, file] of [[tplDoc, 'template.kml'], [wlDoc, 'waylines.wpml']] as const) {
    if (doc.rootTag !== 'kml' || doc.kmlXmlns !== KML_NS || doc.kmlXmlnsWpml !== WPML_NS) {
      auditor.err('ARCHIVE_XML_NAMESPACE', `${file} missing exact OGC KML 2.2 / DJI WPML 1.0.6 XML namespaces.`, {
        file, expected: `xmlns="${KML_NS}" xmlns:wpml="${WPML_NS}"`,
      });
    }
    if (doc.hasInvalidNesting) {
      auditor.err('ARCHIVE_XML_NAMESPACE', `${file} contains invalid nested or misplaced WPML container elements.`, { file });
    }
  }
  if (!tplDoc.hasDocument || !wlDoc.hasDocument) {
    auditor.err('ARCHIVE_XML_NAMESPACE', 'Missing <kml><Document> in template.kml or waylines.wpml.', { file: 'archive' });
    return auditor.finish();
  }

  if (strictTemplate) {
    if (tplDoc.hasExtendedData) {
      auditor.err('STRICT_TEMPLATE_SCHEMA', 'Strict DJI template mode forbids custom <ExtendedData> blocks in template.kml.', { file: 'template.kml' });
    }
    if (tplDoc.folders.length === 0) {
      auditor.err('STRICT_TEMPLATE_SCHEMA', 'template.kml contains zero <Folder> elements in strict DJI template mode.', {
        file: 'template.kml', actualValue: 0, expected: '>= 1',
      });
    }
    for (let f = 0; f < tplDoc.folders.length; f++) {
      const tf = tplDoc.folders[f], tt = tf.templateType ?? '';
      if (!OFFICIAL_STRICT_TEMPLATE_TYPES.has(tt)) {
        auditor.err('STRICT_TEMPLATE_SCHEMA', `Non-standard WPML templateType "${tt}" in strict DJI template mode.`, {
          file: 'template.kml', folderIndex: f, actualValue: tt, expected: 'waypoint | mapping2d | mapping3d | mappingStrip',
        });
      }
      if (tf.hasExtendedData) {
        auditor.err('STRICT_TEMPLATE_SCHEMA', 'Strict DJI template mode forbids <ExtendedData> inside <Folder>.', { file: 'template.kml', folderIndex: f });
      }
    }
  }

  for (let f = 0; f < tplDoc.folders.length; f++) {
    const tid = tplDoc.folders[f].templateId;
    if (tid !== undefined && parseStrictUnsignedInt(tid) === null) {
      auditor.err('ARCHIVE_XML_NAMESPACE', `template.kml Folder #${f} has invalid non-integer <wpml:templateId> "${tid}".`, {
        file: 'template.kml', folderIndex: f, actualValue: tid, expected: 'non-negative strict decimal integer',
      });
    }
  }

  const tplCfg = tplDoc.missionConfig, wlCfg = wlDoc.missionConfig;
  const parseSubEnum = (raw: string | undefined): number => (raw === undefined ? 0 : (parseStrictUnsignedInt(raw) ?? Number.NaN));
  auditor.checkDroneAndPayload(
    parseStrictUnsignedInt(wlCfg.droneEnumValue), parseSubEnum(wlCfg.droneSubEnumValue), parseStrictUnsignedInt(wlCfg.payloadEnumValue),
    {
      dEnum: parseStrictUnsignedInt(tplCfg.droneEnumValue),
      dSub: parseSubEnum(tplCfg.droneSubEnumValue),
      pEnum: parseStrictUnsignedInt(tplCfg.payloadEnumValue),
    },
  );
  for (const [file, cfg] of [['template.kml', tplCfg], ['waylines.wpml', wlCfg]] as const) {
    for (const key of ['payloadSubEnumValue', 'payloadPositionIndex'] as const) {
      if (cfg[key] !== undefined && parseStrictUnsignedInt(cfg[key]) === null) {
        auditor.err('DRONE_PAYLOAD_PAIRING', `Invalid non-integer <wpml:${key}> value "${cfg[key]}" in ${file}.`, {
          file, actualValue: cfg[key], expected: 'non-negative strict decimal integer',
        });
      }
    }
  }
  auditor.checkMissionConfig({
    checkNumeric: true,
    rawSecHeight: wlCfg.takeOffSecurityHeight, rawTransSpeed: wlCfg.globalTransitionalSpeed,
    rawRthHeight: wlCfg.globalRTHHeight, takeOffRefPoint: wlCfg.takeOffRefPoint,
    flyToMode: wlCfg.flyToWaylineMode ?? '', finishAct: wlCfg.finishAction ?? '',
    exitRc: wlCfg.exitOnRCLost ?? '', execRc: wlCfg.executeRCLostAction ?? '',
  });
  if (wlDoc.folders.length === 0) {
    auditor.err('CONTIGUOUS_WAYPOINT_INDEX', 'waylines.wpml contains zero executable <Folder> elements.');
    return auditor.finish();
  }

  const ptA = { lng: 0, lat: 0 }, ptB = { lng: 0, lat: 0 };
  const slot = emptySlot();

  for (let fIdx = 0; fIdx < wlDoc.folders.length; fIdx++) {
    const folder = wlDoc.folders[fIdx], pmCount = folder.pmCount;
    for (const [k, raw] of [['templateId', folder.templateId], ['waylineId', folder.waylineId]] as const) {
      if (raw !== undefined && parseStrictUnsignedInt(raw) === null) {
        auditor.err('ARCHIVE_XML_NAMESPACE', `Folder #${fIdx} has invalid non-integer <wpml:${k}> "${raw}".`, {
          folderIndex: fIdx, actualValue: raw, expected: 'non-negative strict decimal integer',
        });
      }
    }
    if (!auditor.checkFolderHeader(fIdx, folder.executeHeightMode ?? '', parseStrictNumber(folder.autoFlightSpeed), folder.autoFlightSpeed, pmCount)) continue;
    const span = (s: number, e: number) => decodeComplianceSpan(wlBytes, folder, s, e);

    const {
      wpIndexVals, wpCoordValid, wpLngs, wpLats, wpExecHeights, wpSpeeds,
      wpTurnModes, wpDampings, wpHeadingPoi, wpPoiValid, wpHasGimbalHeading, wpGimbalPitch, wpGimbalYaw,
    } = folder;

    for (let i = 0; i < pmCount; i++) {
      const wpIndex = wpIndexVals[i];
      if (wpIndex !== i) {
        auditor.wpErr(
          'CONTIGUOUS_WAYPOINT_INDEX', fIdx, i,
          `Folder #${fIdx} placemark #${i} has non-contiguous <wpml:index> (${String(span(folder.wpIndexStarts[i], folder.wpIndexEnds[i]))}).`,
          Number.isFinite(wpIndex) ? wpIndex : 'missing', String(i),
        );
      }
      if (wpCoordValid[i] === 0 || !Number.isFinite(wpExecHeights[i])) {
        auditor.wpErr('FINITE_NUMERIC_VALUES', fIdx, i, `Folder #${fIdx} WP #${i} has invalid coordinates or non-finite executeHeight.`);
      }
      auditor.checkWaypointSpeed(fIdx, i, wpSpeeds[i], () => span(folder.wpSpeedStarts[i], folder.wpSpeedEnds[i]));
      auditor.checkWaypointTurn(fIdx, i, pmCount, wpTurnModes[i], wpDampings[i], () =>
        resolveByteLabel(TURN_LABELS, wpTurnModes[i], wlBytes, folder, folder.wpTurnStarts[i], folder.wpTurnEnds[i]),
      );
      auditor.checkWaypointHeading(
        fIdx, i, wpHeadingPoi[i], wpPoiValid[i] !== 0,
        () => span(folder.wpHeadStarts[i], folder.wpHeadEnds[i]) ?? '',
        () => span(folder.wpPoiStarts[i], folder.wpPoiEnds[i]),
      );
      const ghMask = wpHasGimbalHeading[i];
      if (ghMask !== 0) {
        auditor.checkGimbalAngles(fIdx, i, null, (ghMask & 2) !== 0, wpGimbalPitch[i], (ghMask & 4) !== 0, wpGimbalYaw[i]);
      }
    }

    for (let i = 0; i < pmCount - 1; i++) {
      ptA.lng = wpLngs[i]; ptA.lat = wpLats[i]; ptB.lng = wpLngs[i + 1]; ptB.lat = wpLats[i + 1];
      const dz = (Number.isFinite(wpExecHeights[i + 1]) ? wpExecHeights[i + 1] : 0) - (Number.isFinite(wpExecHeights[i]) ? wpExecHeights[i] : 0);
      const d0 = Number.isFinite(wpDampings[i]) ? wpDampings[i] : 0;
      const d1 = Number.isFinite(wpDampings[i + 1]) ? wpDampings[i + 1] : 0;
      auditor.checkLeg(fIdx, i, Math.hypot(haversineDistanceM(ptA, ptB), dz), d0 + d1);
    }

    const {
      pmAgOrder, pmAgCount, folderAgOrder, agWpIdx, agIds, agStartIdx, agEndIdx,
      agTriggerCode, agTriggerParam, agActStart, agActCount, actFuncCode,
      actPitchEn, actPitchAng, actYawEn, actYawAng, actFocalVals, actUseFactor, actMd5ZeroOrEmpty,
    } = folder;
    const totalGroups = pmAgCount + folderAgOrder.length;
    let validGroupIdCount = 0, fastContiguous = true;

    for (let ordIdx = 0; ordIdx < totalGroups; ordIdx++) {
      const gi = ordIdx < pmAgCount ? pmAgOrder[ordIdx] : folderAgOrder[ordIdx - pmAgCount];
      const wpIdx = agWpIdx[gi] >= 0 ? agWpIdx[gi] : undefined;
      const gId = Number.isFinite(agIds[gi]) ? agIds[gi] : null;
      if (!isNonNegInt(gId)) {
        const idStr = String(span(folder.agIdStarts[gi], folder.agIdEnds[gi]) ?? 'missing');
        auditor.wpErr('CONTIGUOUS_ACTION_GROUP_ID', fIdx, wpIdx, `Folder #${fIdx} has invalid non-integer actionGroupId.`, idStr);
      } else {
        if (gId !== validGroupIdCount) fastContiguous = false;
        validGroupIdCount++;
      }

      const startIdx = Number.isFinite(agStartIdx[gi]) ? agStartIdx[gi] : null;
      const endIdx = Number.isFinite(agEndIdx[gi]) ? agEndIdx[gi] : null;
      const boundsValid = isNonNegInt(startIdx) && isNonNegInt(endIdx) && endIdx < pmCount && startIdx <= endIdx;
      if (!boundsValid) {
        auditor.wpErr(
          'ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx,
          `Folder #${fIdx} actionGroup #${String(gId)} index bounds [${String(startIdx)}, ${String(endIdx)}] out of range [0, ${pmCount - 1}].`,
          `${String(startIdx)}..${String(endIdx)}`, `0 <= start <= end < ${pmCount}`,
        );
      } else if (wpIdx !== undefined && startIdx !== wpIdx) {
        auditor.wpErr(
          'ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx,
          `Folder #${fIdx} Placemark #${wpIdx} contains actionGroup #${String(gId)} with mismatched ` +
            `actionGroupStartIndex=${startIdx} (must equal enclosing Placemark index).`,
          `Placemark #${wpIdx} != startIndex ${startIdx}`, `actionGroupStartIndex === ${wpIdx}`,
        );
      }

      const trigCode = agTriggerCode[gi];
      const trigParam = Number.isFinite(agTriggerParam[gi]) ? agTriggerParam[gi] : null;
      const getTrigLabel = () => resolveByteLabel(TRIG_LABELS, trigCode, wlBytes, folder, folder.agTriggerStarts[gi], folder.agTriggerEnds[gi]);
      auditor.checkActionGroupTrigger(fIdx, wpIdx, gId, trigCode, startIdx, endIdx, trigParam, boundsValid, getTrigLabel);

      slot.fIdx = fIdx; slot.wpIdx = wpIdx; slot.trigCode = trigCode;
      const actEnd = agActStart[gi] + agActCount[gi];
      for (let ai = agActStart[gi]; ai < actEnd; ai++) {
        if ((actUseFactor[ai] & 2) !== 0) {
          auditor.wpErr('ACTION_GROUP_INDEX_BOUNDS', fIdx, wpIdx, `Folder #${fIdx} action has invalid non-integer <wpml:actionId>.`, 'invalid', 'non-negative strict decimal integer');
        }
        slot.funcCode = actFuncCode[ai];
        const pMask = actPitchEn[ai], yMask = actYawEn[ai];
        slot.pitchEn = (pMask & 1) !== 0 || ((pMask & 2) === 0 && (pMask & 4) !== 0);
        slot.pAng = actPitchAng[ai];
        slot.yawEn = (yMask & 1) !== 0 || ((yMask & 2) === 0 && (yMask & 4) !== 0);
        slot.yAng = actYawAng[ai];
        slot.focal = Number.isFinite(actFocalVals[ai]) ? actFocalVals[ai] : null;
        slot.useFactor = (actUseFactor[ai] & 1) !== 0; slot.md5Bad = actMd5ZeroOrEmpty[ai] !== 0;
        auditor.checkAction(
          slot,
          () => span(folder.actFuncStarts[ai], folder.actFuncEnds[ai]) ?? '',
          getTrigLabel,
          () => span(folder.actFocalStarts[ai], folder.actFocalEnds[ai]),
          () => span(folder.actMd5Starts[ai], folder.actMd5Ends[ai]) ?? '',
        );
      }
    }

    if (folder.extraGimbalChecks !== null) {
      for (const [wpI, actI, isPitch, ang] of folder.extraGimbalChecks) {
        const wpIdx = wpI >= 0 ? wpI : undefined;
        if (actI < 0) {
          auditor.checkGimbalAngles(fIdx, wpIdx, null, isPitch, ang, !isPitch, ang);
        } else {
          const fc = actFuncCode[actI];
          if (((1 << fc) & GIMBAL_ACT_MASK) !== 0) {
            const enMask = isPitch ? actPitchEn[actI] : actYawEn[actI];
            const en = isPitch
              ? fc !== COMP_ACT_GIMBAL_ROTATE || (enMask & 1) !== 0 || (enMask & 2) === 0
              : fc === COMP_ACT_GIMBAL_ROTATE && ((enMask & 1) !== 0 || (enMask & 2) === 0);
            if (en) auditor.checkGimbalAngles(fIdx, wpIdx, ACT_LABELS[fc] ?? '', isPitch, ang, !isPitch, ang);
          }
        }
      }
    }

    if (validGroupIdCount > 0 && !fastContiguous) {
      const seen: number[] = [];
      for (let ordIdx = 0; ordIdx < totalGroups; ordIdx++) {
        const gId = agIds[ordIdx < pmAgCount ? pmAgOrder[ordIdx] : folderAgOrder[ordIdx - pmAgCount]];
        if (isNonNegInt(Number.isFinite(gId) ? gId : null)) seen.push(gId);
      }
      seen.sort((a, b) => a - b);
      const badIdx = seen.findIndex((v, idx) => v !== idx);
      if (badIdx !== -1) {
        auditor.err(
          'CONTIGUOUS_ACTION_GROUP_ID',
          `Folder #${fIdx} actionGroupId sequence [${seen.join(', ')}] is not contiguous 0-based (0..${seen.length - 1}).`,
          { folderIndex: fIdx, actualValue: seen.join(','), expected: `0..${seen.length - 1}` },
        );
      }
    }
  }
  return auditor.finish();
}

export function validateDjiWpmlXmlCompliance(tplXml: string, wlXml: string, options?: DjiComplianceOptions): DjiComplianceReport {
  return validateDjiWpmlBytesCompliance(utf8Encoder.encode(tplXml), utf8Encoder.encode(wlXml), options, {
    tplXml, wlXml, tplIllegal: hasIllegalXml10Chars(tplXml), wlIllegal: hasIllegalXml10Chars(wlXml),
  });
}

export function validateDjiWpmlCompliance(input: Uint8Array | ArrayBuffer, options?: DjiComplianceOptions): DjiComplianceReport {
  const auditor = new ComplianceAuditor(Boolean(options?.strictTemplate));
  let tplBytes: Uint8Array | undefined, wlBytes: Uint8Array | undefined;
  try {
    const entries = safeUnzipKmz(input instanceof Uint8Array ? input : new Uint8Array(input));
    tplBytes = findStrictWpmlEntry(entries, 'template.kml')?.bytes;
    wlBytes = findStrictWpmlEntry(entries, 'waylines.wpml')?.bytes;
  } catch (err) {
    auditor.err('ARCHIVE_XML_NAMESPACE', `KMZ archive failed ZIP decompression: ${err instanceof Error ? err.message : String(err)}`, { file: 'archive' });
    return auditor.finish();
  }
  if (!tplBytes) auditor.err('ARCHIVE_XML_NAMESPACE', 'Missing required archive entry wpmz/template.kml.', { file: 'archive', expected: 'wpmz/template.kml' });
  if (!wlBytes) auditor.err('ARCHIVE_XML_NAMESPACE', 'Missing required archive entry wpmz/waylines.wpml.', { file: 'archive', expected: 'wpmz/waylines.wpml' });
  return !tplBytes || !wlBytes ? auditor.finish() : validateDjiWpmlBytesCompliance(tplBytes, wlBytes, options);
}

export function finalizeDjiComplianceReport(
  checkedRules: number, failedRules: Set<DjiComplianceRuleId>,
  issues: DjiComplianceIssue[], strictTemplate: boolean,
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
  return { compliant, score, checkedRules, passedRules, strictTemplate, issues, summary };
}
