import type {
  CompileKmzResult,
  CompiledWayline,
  DjiComplianceReport,
  DroneProfile,
  ElevationSample,
  FlightStats,
  MissionType,
  SafetyReport,
  SegmentActionTrigger,
  WaylineSegment,
  Waypoint,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
  WpmlTemplateType,
} from '@open-wayline/core';

export const PACKED_ELEVATION_PROFILE_SYMBOL = Symbol.for(
  'openwayline.packedElevationProfileF64',
);

const HEADING_MODES: readonly (WaypointHeadingMode | undefined)[] = [
  undefined,
  'followWayline',
  'manually',
  'fixed',
  'smoothTransition',
  'towardPOI',
];

const HEADING_MODE_TO_CODE: Record<WaypointHeadingMode, number> = {
  followWayline: 1,
  manually: 2,
  fixed: 3,
  smoothTransition: 4,
  towardPOI: 5,
};

const TURN_MODES: readonly (WaypointTurnMode | undefined)[] = [
  undefined,
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'coordinateTurn',
];

const TURN_MODE_TO_CODE: Record<WaypointTurnMode, number> = {
  toPointAndStopWithDiscontinuityCurvature: 1,
  toPointAndStopWithContinuityCurvature: 2,
  toPointAndPassWithContinuityCurvature: 3,
  coordinateTurn: 4,
};

const ACTION_TYPES: readonly (WaypointActionType | undefined)[] = [
  undefined,
  'takePhoto',
  'startRecord',
  'stopRecord',
  'focus',
  'zoom',
  'customDirName',
  'gimbalRotate',
  'gimbalEvenlyRotate',
  'rotateYaw',
  'hover',
  'accurateShoot',
  'orientedShoot',
  'panoShot',
  'recordPointCloud',
];

const ACTION_TYPE_TO_CODE: Record<WaypointActionType, number> = {
  takePhoto: 1,
  startRecord: 2,
  stopRecord: 3,
  focus: 4,
  zoom: 5,
  customDirName: 6,
  gimbalRotate: 7,
  gimbalEvenlyRotate: 8,
  rotateYaw: 9,
  hover: 10,
  accurateShoot: 11,
  orientedShoot: 12,
  panoShot: 13,
  recordPointCloud: 14,
};

type PanoMode = NonNullable<WaypointAction['panoMode']>;
const PANO_MODES: readonly (PanoMode | undefined)[] = [
  undefined,
  'panoShot_360',
  'panoShot_180',
  'panoShot_wide',
];
const PANO_MODE_TO_CODE: Record<PanoMode, number> = {
  panoShot_360: 1,
  panoShot_180: 2,
  panoShot_wide: 3,
};

type OrientedPhotoMode = NonNullable<WaypointAction['orientedPhotoMode']>;
const ORIENTED_MODES: readonly (OrientedPhotoMode | undefined)[] = [
  undefined,
  'normalPhoto',
  'lowLightSmartShooting',
];
const ORIENTED_MODE_TO_CODE: Record<OrientedPhotoMode, number> = {
  normalPhoto: 1,
  lowLightSmartShooting: 2,
};

// Waypoint bitmask flags (fits inside 22 bits of int32)
const WP_HAS_ELLIPSOID_ALT = 1 << 0;
const WP_HAS_EGM96_ALT = 1 << 1;
const WP_HAS_GROUND_ALT = 1 << 2;
const WP_HAS_SPEED_MS = 1 << 3;
const WP_HAS_USE_GLOBAL_SPEED = 1 << 4;
const WP_VAL_USE_GLOBAL_SPEED = 1 << 5;
const WP_HAS_HEADING_DEG = 1 << 6;
// bits 7..9: headingMode code (0..5)
const WP_HEADING_MODE_SHIFT = 7;
const WP_HAS_GIMBAL_PITCH = 1 << 10;
const WP_HAS_GIMBAL_YAW = 1 << 11;
// bits 12..14: turnMode code (0..4)
const WP_TURN_MODE_SHIFT = 12;
const WP_HAS_TURN_DAMPING = 1 << 15;
const WP_HAS_USE_STRAIGHT = 1 << 16;
const WP_VAL_USE_STRAIGHT = 1 << 17;
const WP_HAS_PASS_INDEX = 1 << 18;
const WP_HAS_POI = 1 << 19;
const WP_HAS_LABEL = 1 << 20;

const WP_ENUM_BITS_MASK = (7 << WP_HEADING_MODE_SHIFT) | (7 << WP_TURN_MODE_SHIFT);
const WP_COMMON_SURVEY_MASK =
  WP_HAS_ELLIPSOID_ALT |
  WP_HAS_EGM96_ALT |
  WP_HAS_GROUND_ALT |
  WP_HAS_SPEED_MS |
  WP_HAS_HEADING_DEG |
  WP_HAS_GIMBAL_PITCH |
  WP_HAS_PASS_INDEX;

// Action bitmask flags
const ACT_TYPE_MASK = 31;
const ACT_HAS_PITCH = 1 << 5;
const ACT_HAS_YAW = 1 << 6;
const ACT_HAS_ROLL = 1 << 7;
const ACT_HAS_HEADING = 1 << 8;
const ACT_HAS_FOCAL = 1 << 9;
const ACT_HAS_ZOOM = 1 << 10;
const ACT_HAS_HOVER = 1 << 11;
const ACT_HAS_USE_FOCAL = 1 << 12;
const ACT_VAL_USE_FOCAL = 1 << 13;
const ACT_PANO_SHIFT = 14; // 2 bits (14..15)
const ACT_ORIENTED_SHIFT = 16; // 2 bits (16..17)
const ACT_HAS_EXTRA = 1 << 18;

// Trigger flags
const TRIG_TYPE_TIMING = 1 << 0; // 0 = multipleDistance, 1 = multipleTiming
const TRIG_HAS_PASS_INDEX = 1 << 1;

const WP_NUM_STRIDE = 11;
const WP_INT_STRIDE = 4;
const ACT_NUM_STRIDE = 7;
const TRIG_INT_STRIDE = 4; // [startIndex, endIndex, passIndex, trigFlags]
export const ELEV_SAMPLE_STRIDE = 8;

export interface SequentialIdPattern {
  prefix: string;
  start: number;
}

export interface PackedWaylineSegmentMeta {
  startIndex: number;
  endIndex: number;
  label?: string;
  passIndex?: number;
  /** -1 when segment.actionTriggers is undefined; >= 0 count of packed triggers for this segment */
  triggerCount: number;
}

export interface PackedFlightStatsMeta {
  totalDistanceM: number;
  horizontalDistanceM: number;
  verticalDistanceM: number;
  estimatedDurationSec: number;
  waypointCount: number;
  photoCount: number;
  estimatedGsdCm: number;
  areaSqm: number;
  minAltitudeM: number;
  maxAltitudeM: number;
  minAglM: number;
  estimatedBatteryPct: number;
  recommendedBatteries: number;
  batterySplitWaypointIndices: number[];
  elevationSampleCount: number;
}

export interface PackedCompiledWaylineEnvelope {
  __owSoA: 1;
  slabBuffer: ArrayBuffer;
  waypointCount: number;
  /** Lightweight length descriptor (`{ length: waypointCount }`) for zero-array wire telemetry compatibility */
  waypoints: { length: number };
  totalActionCount: number;
  topTriggerCount: number; // -1 when compiled.actionTriggers is undefined
  totalPackedTriggers: number;
  missionId: string;
  missionType: MissionType;
  wpmlTemplateType: WpmlTemplateType;
  drone: DroneProfile;
  segmentsMeta: PackedWaylineSegmentMeta[];
  statsMeta: PackedFlightStatsMeta;
  safety: SafetyReport;
  warnings: string[];
  wpIdSeq: SequentialIdPattern | null;
  wpIds: string[] | null;
  actIdSeq: SequentialIdPattern | null;
  actIds: string[] | null;
  poiCoords: number[] | null;
  wpLabels: string[] | null;
  actExtras: Array<Partial<WaypointAction>> | null;
}

export interface PackedCompileKmzEnvelope {
  __owKmzSoA: 1;
  kmzBytes: Uint8Array;
  templateKml: string;
  waylinesWpml: string;
  compiled: PackedCompiledWaylineEnvelope;
  djiCompliance: DjiComplianceReport;
}

function tryParseTrailingIntId(id: string): SequentialIdPattern | null {
  const len = id.length;
  if (len === 0) return null;
  let digitStart = len;
  while (digitStart > 0) {
    const ch = id.charCodeAt(digitStart - 1);
    if (ch < 48 || ch > 57) break;
    digitStart -= 1;
  }
  if (digitStart === len) return null;
  const digitLen = len - digitStart;
  if (digitLen > 1 && id.charCodeAt(digitStart) === 48) return null;
  if (digitLen > 9) return null;
  const start = Number(id.slice(digitStart));
  if (!Number.isSafeInteger(start)) return null;
  return {
    prefix: id.slice(0, digitStart),
    start,
  };
}

function extractActionExtra(act: WaypointAction): Partial<WaypointAction> | null {
  let extra: Partial<WaypointAction> | null = null;
  if (act.fileSuffix !== undefined) {
    extra = extra ?? {};
    extra.fileSuffix = act.fileSuffix;
  }
  if (act.directoryName !== undefined) {
    extra = extra ?? {};
    extra.directoryName = act.directoryName;
  }
  if (act.payloadLensIndex !== undefined) {
    extra = extra ?? {};
    extra.payloadLensIndex = act.payloadLensIndex;
  }
  if (act.useGlobalPayloadLensIndex !== undefined) {
    extra = extra ?? {};
    extra.useGlobalPayloadLensIndex = act.useGlobalPayloadLensIndex;
  }
  if (act.targetPoint !== undefined) {
    extra = extra ?? {};
    extra.targetPoint = {
      lng: act.targetPoint.lng,
      lat: act.targetPoint.lat,
      alt: act.targetPoint.alt,
    };
  }
  if (act.imageWidthPx !== undefined) {
    extra = extra ?? {};
    extra.imageWidthPx = act.imageWidthPx;
  }
  if (act.imageHeightPx !== undefined) {
    extra = extra ?? {};
    extra.imageHeightPx = act.imageHeightPx;
  }
  if (act.afPos !== undefined) {
    extra = extra ?? {};
    extra.afPos = act.afPos;
  }
  if (act.focusX !== undefined) {
    extra = extra ?? {};
    extra.focusX = act.focusX;
  }
  if (act.focusY !== undefined) {
    extra = extra ?? {};
    extra.focusY = act.focusY;
  }
  return extra;
}

/**
 * Packs a `CompiledWayline` (waypoints, actions, segment actionTriggers, and elevationProfile)
 * into a single contiguous 8-byte-aligned `ArrayBuffer` slab (`Transferable` zero-copy across
 * Worker `postMessage`) + tiny O(1)-sized metadata envelope.
 */
export function packCompiledWaylineToSoA(compiled: CompiledWayline): {
  envelope: PackedCompiledWaylineEnvelope;
  slabBuffer: ArrayBuffer;
} {
  const waypoints = compiled.waypoints;
  const wpCount = waypoints.length;
  const elevProfile = compiled.stats.elevationProfile;
  const elevCount = elevProfile.length;

  let wpActionCount = 0;
  for (let i = 0; i < wpCount; i += 1) {
    wpActionCount += waypoints[i]!.actions.length;
  }

  const topTriggers = compiled.actionTriggers;
  const topTriggerCount = topTriggers !== undefined ? topTriggers.length : -1;
  let totalPackedTriggers = topTriggers !== undefined ? topTriggers.length : 0;

  const segments = compiled.segments;
  const segLen = segments.length;
  const segmentsMeta = new Array<PackedWaylineSegmentMeta>(segLen);
  for (let s = 0; s < segLen; s += 1) {
    const seg = segments[s]!;
    const st = seg.actionTriggers;
    const tCount = st !== undefined ? st.length : -1;
    if (tCount > 0) {
      totalPackedTriggers += tCount;
    }
    const meta: PackedWaylineSegmentMeta = {
      startIndex: seg.startIndex,
      endIndex: seg.endIndex,
      triggerCount: tCount,
    };
    if (seg.label !== undefined) meta.label = seg.label;
    if (seg.passIndex !== undefined) meta.passIndex = seg.passIndex;
    segmentsMeta[s] = meta;
  }

  const totalActions = wpActionCount + totalPackedTriggers;

  // Single contiguous ArrayBuffer slab (all Float64Arrays first for guaranteed 8-byte alignment)
  const wpNumsByteLen = wpCount * WP_NUM_STRIDE * 8;
  const actNumsByteLen = totalActions * ACT_NUM_STRIDE * 8;
  const trigParamsByteLen = totalPackedTriggers * 8;
  const elevNumsByteLen = elevCount * ELEV_SAMPLE_STRIDE * 8;
  const wpIntsByteLen = wpCount * WP_INT_STRIDE * 4;
  const actFlagsByteLen = totalActions * 4;
  const trigIntsByteLen = totalPackedTriggers * TRIG_INT_STRIDE * 4;

  const totalByteLen =
    wpNumsByteLen +
    actNumsByteLen +
    trigParamsByteLen +
    elevNumsByteLen +
    wpIntsByteLen +
    actFlagsByteLen +
    trigIntsByteLen;
  const slabBuffer = new ArrayBuffer(totalByteLen);

  let byteCursor = 0;
  const wpNums = new Float64Array(slabBuffer, byteCursor, wpCount * WP_NUM_STRIDE);
  byteCursor += wpNumsByteLen;

  const actNums = new Float64Array(slabBuffer, byteCursor, totalActions * ACT_NUM_STRIDE);
  byteCursor += actNumsByteLen;

  const trigParams = new Float64Array(slabBuffer, byteCursor, totalPackedTriggers);
  byteCursor += trigParamsByteLen;

  const elevNums = new Float64Array(slabBuffer, byteCursor, elevCount * ELEV_SAMPLE_STRIDE);
  byteCursor += elevNumsByteLen;

  const wpInts = new Int32Array(slabBuffer, byteCursor, wpCount * WP_INT_STRIDE);
  byteCursor += wpIntsByteLen;

  const actFlags = new Int32Array(slabBuffer, byteCursor, totalActions);
  byteCursor += actFlagsByteLen;

  const trigInts = new Int32Array(
    slabBuffer,
    byteCursor,
    totalPackedTriggers * TRIG_INT_STRIDE,
  );

  let wpIdSeq: SequentialIdPattern | null =
    wpCount > 0 ? tryParseTrailingIntId(waypoints[0]!.id) : null;
  let wpIds: string[] | null = wpCount > 0 && !wpIdSeq ? new Array<string>(wpCount) : null;

  let actIdSeq: SequentialIdPattern | null = null;
  let actSeqCheckedFirst = false;
  let actIds: string[] | null = null;

  let poiCoords: number[] | null = null;
  let wpLabels: string[] | null = null;
  let actExtras: Array<Partial<WaypointAction>> | null = null;

  let actCursor = 0;

  const appendPackedAction = (act: WaypointAction): void => {
    const aIdx = actCursor++;
    const aBase = aIdx * ACT_NUM_STRIDE;

    if (!actSeqCheckedFirst) {
      actSeqCheckedFirst = true;
      actIdSeq = tryParseTrailingIntId(act.id);
      if (!actIdSeq) {
        actIds = new Array<string>(totalActions);
        actIds[0] = act.id;
      }
    } else if (actIdSeq) {
      if (act.id !== actIdSeq.prefix + (actIdSeq.start + aIdx)) {
        actIds = new Array<string>(totalActions);
        for (let k = 0; k < aIdx; k += 1) {
          actIds[k] = actIdSeq.prefix + (actIdSeq.start + k);
        }
        actIdSeq = null;
        actIds[aIdx] = act.id;
      }
    } else if (actIds) {
      actIds[aIdx] = act.id;
    }

    let af = ACTION_TYPE_TO_CODE[act.type] ?? 1;
    if (act.gimbalPitchDeg !== undefined) {
      af |= ACT_HAS_PITCH;
      actNums[aBase] = act.gimbalPitchDeg;
    }
    if (act.gimbalYawDeg !== undefined) {
      af |= ACT_HAS_YAW;
      actNums[aBase + 1] = act.gimbalYawDeg;
    }
    if (act.gimbalRollDeg !== undefined) {
      af |= ACT_HAS_ROLL;
      actNums[aBase + 2] = act.gimbalRollDeg;
    }
    if (act.aircraftHeadingDeg !== undefined) {
      af |= ACT_HAS_HEADING;
      actNums[aBase + 3] = act.aircraftHeadingDeg;
    }
    if (act.focalLengthMm !== undefined) {
      af |= ACT_HAS_FOCAL;
      actNums[aBase + 4] = act.focalLengthMm;
    }
    if (act.zoomRatio !== undefined) {
      af |= ACT_HAS_ZOOM;
      actNums[aBase + 5] = act.zoomRatio;
    }
    if (act.hoverTimeSec !== undefined) {
      af |= ACT_HAS_HOVER;
      actNums[aBase + 6] = act.hoverTimeSec;
    }
    if (act.useFocalFactor !== undefined) {
      af |= ACT_HAS_USE_FOCAL;
      if (act.useFocalFactor) af |= ACT_VAL_USE_FOCAL;
    }
    if (act.panoMode !== undefined) {
      af |= (PANO_MODE_TO_CODE[act.panoMode] ?? 0) << ACT_PANO_SHIFT;
    }
    if (act.orientedPhotoMode !== undefined) {
      af |= (ORIENTED_MODE_TO_CODE[act.orientedPhotoMode] ?? 0) << ACT_ORIENTED_SHIFT;
    }
    const extra = extractActionExtra(act);
    if (extra) {
      af |= ACT_HAS_EXTRA;
      if (!actExtras) actExtras = [];
      actExtras.push(extra);
    }
    actFlags[aIdx] = af;
  };

  for (let i = 0; i < wpCount; i += 1) {
    const wp = waypoints[i]!;
    const nBase = i * WP_NUM_STRIDE;
    const iBase = i * WP_INT_STRIDE;

    if (wpIdSeq) {
      if (i > 0 && wp.id !== wpIdSeq.prefix + (wpIdSeq.start + i)) {
        wpIds = new Array<string>(wpCount);
        for (let k = 0; k < i; k += 1) {
          wpIds[k] = wpIdSeq.prefix + (wpIdSeq.start + k);
        }
        wpIdSeq = null;
        wpIds[i] = wp.id;
      }
    } else if (wpIds) {
      wpIds[i] = wp.id;
    }

    wpNums[nBase] = wp.lng;
    wpNums[nBase + 1] = wp.lat;
    wpNums[nBase + 2] = wp.alt;

    let flags = 0;

    if (wp.ellipsoidAlt !== undefined) {
      flags |= WP_HAS_ELLIPSOID_ALT;
      wpNums[nBase + 3] = wp.ellipsoidAlt;
    }
    if (wp.egm96Alt !== undefined) {
      flags |= WP_HAS_EGM96_ALT;
      wpNums[nBase + 4] = wp.egm96Alt;
    }
    if (wp.groundAlt !== undefined) {
      flags |= WP_HAS_GROUND_ALT;
      wpNums[nBase + 5] = wp.groundAlt;
    }
    if (wp.speedMs !== undefined) {
      flags |= WP_HAS_SPEED_MS;
      wpNums[nBase + 6] = wp.speedMs;
    }
    if (wp.useGlobalSpeed !== undefined) {
      flags |= WP_HAS_USE_GLOBAL_SPEED;
      if (wp.useGlobalSpeed) flags |= WP_VAL_USE_GLOBAL_SPEED;
    }
    if (wp.headingDeg !== undefined) {
      flags |= WP_HAS_HEADING_DEG;
      wpNums[nBase + 7] = wp.headingDeg;
    }
    if (wp.headingMode !== undefined) {
      const hmCode = HEADING_MODE_TO_CODE[wp.headingMode] ?? 0;
      flags |= hmCode << WP_HEADING_MODE_SHIFT;
    }
    if (wp.gimbalPitchDeg !== undefined) {
      flags |= WP_HAS_GIMBAL_PITCH;
      wpNums[nBase + 8] = wp.gimbalPitchDeg;
    }
    if (wp.gimbalYawDeg !== undefined) {
      flags |= WP_HAS_GIMBAL_YAW;
      wpNums[nBase + 9] = wp.gimbalYawDeg;
    }
    if (wp.turnMode !== undefined) {
      const tmCode = TURN_MODE_TO_CODE[wp.turnMode] ?? 0;
      flags |= tmCode << WP_TURN_MODE_SHIFT;
    }
    if (wp.turnDampingDistM !== undefined) {
      flags |= WP_HAS_TURN_DAMPING;
      wpNums[nBase + 10] = wp.turnDampingDistM;
    }
    if (wp.useStraightLine !== undefined) {
      flags |= WP_HAS_USE_STRAIGHT;
      if (wp.useStraightLine) flags |= WP_VAL_USE_STRAIGHT;
    }
    if (wp.passIndex !== undefined) {
      flags |= WP_HAS_PASS_INDEX;
    }
    if (wp.poiPoint !== undefined) {
      flags |= WP_HAS_POI;
      if (!poiCoords) poiCoords = [];
      poiCoords.push(wp.poiPoint.lng, wp.poiPoint.lat, wp.poiPoint.alt);
    }
    if (wp.label !== undefined) {
      flags |= WP_HAS_LABEL;
      if (!wpLabels) wpLabels = [];
      wpLabels.push(wp.label);
    }

    const actions = wp.actions;
    const actLen = actions.length;
    for (let j = 0; j < actLen; j += 1) {
      appendPackedAction(actions[j]!);
    }

    wpInts[iBase] = wp.index;
    wpInts[iBase + 1] = wp.passIndex ?? 0;
    wpInts[iBase + 2] = flags;
    wpInts[iBase + 3] = actCursor;
  }

  // Pack top-level actionTriggers + segment actionTriggers into the same slab
  let trigCursor = 0;
  const appendPackedTriggers = (list: readonly SegmentActionTrigger[]): void => {
    for (let t = 0; t < list.length; t += 1) {
      const tr = list[t]!;
      const tIdx = trigCursor++;
      const tBase = tIdx * TRIG_INT_STRIDE;
      let tf = tr.triggerType === 'multipleTiming' ? TRIG_TYPE_TIMING : 0;
      if (tr.passIndex !== undefined) {
        tf |= TRIG_HAS_PASS_INDEX;
      }
      trigInts[tBase] = tr.startIndex;
      trigInts[tBase + 1] = tr.endIndex;
      trigInts[tBase + 2] = tr.passIndex ?? 0;
      trigInts[tBase + 3] = tf;
      trigParams[tIdx] = tr.triggerParam;
      appendPackedAction(tr.action);
    }
  };

  if (topTriggers && topTriggers.length > 0) {
    appendPackedTriggers(topTriggers);
  }
  for (let s = 0; s < segLen; s += 1) {
    const st = segments[s]!.actionTriggers;
    if (st && st.length > 0) {
      appendPackedTriggers(st);
    }
  }

  for (let e = 0; e < elevCount; e += 1) {
    const s = elevProfile[e]!;
    const eBase = e * ELEV_SAMPLE_STRIDE;
    elevNums[eBase] = s.distanceM;
    elevNums[eBase + 1] = s.lng;
    elevNums[eBase + 2] = s.lat;
    elevNums[eBase + 3] = s.flightAltM;
    elevNums[eBase + 4] = s.flightEllipsoidAltM;
    elevNums[eBase + 5] = s.groundAltM;
    elevNums[eBase + 6] = s.aglM;
    elevNums[eBase + 7] = s.waypointIndex !== undefined ? s.waypointIndex : Number.NaN;
  }

  const st = compiled.stats;
  const statsMeta: PackedFlightStatsMeta = {
    totalDistanceM: st.totalDistanceM,
    horizontalDistanceM: st.horizontalDistanceM,
    verticalDistanceM: st.verticalDistanceM,
    estimatedDurationSec: st.estimatedDurationSec,
    waypointCount: st.waypointCount,
    photoCount: st.photoCount,
    estimatedGsdCm: st.estimatedGsdCm,
    areaSqm: st.areaSqm,
    minAltitudeM: st.minAltitudeM,
    maxAltitudeM: st.maxAltitudeM,
    minAglM: st.minAglM,
    estimatedBatteryPct: st.estimatedBatteryPct,
    recommendedBatteries: st.recommendedBatteries,
    batterySplitWaypointIndices: st.batterySplitWaypointIndices,
    elevationSampleCount: elevCount,
  };

  const envelope: PackedCompiledWaylineEnvelope = {
    __owSoA: 1,
    slabBuffer,
    waypointCount: wpCount,
    waypoints: { length: wpCount },
    totalActionCount: totalActions,
    topTriggerCount,
    totalPackedTriggers,
    missionId: compiled.missionId,
    missionType: compiled.missionType,
    wpmlTemplateType: compiled.wpmlTemplateType,
    drone: compiled.drone,
    segmentsMeta,
    statsMeta,
    safety: compiled.safety,
    warnings: compiled.warnings,
    wpIdSeq,
    wpIds,
    actIdSeq,
    actIds,
    poiCoords,
    wpLabels,
    actExtras,
  };

  return { envelope, slabBuffer };
}

export function decodePackedElevationProfile(elevNums: Float64Array): ElevationSample[] {
  const sampleCount = elevNums.length / ELEV_SAMPLE_STRIDE;
  const out = new Array<ElevationSample>(sampleCount);
  for (let e = 0; e < sampleCount; e += 1) {
    const eBase = e * ELEV_SAMPLE_STRIDE;
    const wpIdx = elevNums[eBase + 7]!;
    if (!Number.isNaN(wpIdx)) {
      out[e] = {
        distanceM: elevNums[eBase]!,
        lng: elevNums[eBase + 1]!,
        lat: elevNums[eBase + 2]!,
        flightAltM: elevNums[eBase + 3]!,
        flightEllipsoidAltM: elevNums[eBase + 4]!,
        groundAltM: elevNums[eBase + 5]!,
        aglM: elevNums[eBase + 6]!,
        waypointIndex: wpIdx,
      };
    } else {
      out[e] = {
        distanceM: elevNums[eBase]!,
        lng: elevNums[eBase + 1]!,
        lat: elevNums[eBase + 2]!,
        flightAltM: elevNums[eBase + 3]!,
        flightEllipsoidAltM: elevNums[eBase + 4]!,
        groundAltM: elevNums[eBase + 5]!,
        aglM: elevNums[eBase + 6]!,
      };
    }
  }
  return out;
}

/**
 * Unpacks a `PackedCompiledWaylineEnvelope` back into a 100% lossless `CompiledWayline`.
 */
export function unpackCompiledWaylineFromSoA(
  env: PackedCompiledWaylineEnvelope,
): CompiledWayline {
  const slabBuffer = env.slabBuffer;
  const wpCount = env.waypointCount;
  const totalActions = env.totalActionCount;
  const totalPackedTriggers = env.totalPackedTriggers;
  const elevCount = env.statsMeta.elevationSampleCount;

  const wpNumsByteLen = wpCount * WP_NUM_STRIDE * 8;
  const actNumsByteLen = totalActions * ACT_NUM_STRIDE * 8;
  const trigParamsByteLen = totalPackedTriggers * 8;
  const elevNumsByteLen = elevCount * ELEV_SAMPLE_STRIDE * 8;
  const wpIntsByteLen = wpCount * WP_INT_STRIDE * 4;
  const actFlagsByteLen = totalActions * 4;

  let byteCursor = 0;
  const wpNums = new Float64Array(slabBuffer, byteCursor, wpCount * WP_NUM_STRIDE);
  byteCursor += wpNumsByteLen;

  const actNums = new Float64Array(slabBuffer, byteCursor, totalActions * ACT_NUM_STRIDE);
  byteCursor += actNumsByteLen;

  const trigParams = new Float64Array(slabBuffer, byteCursor, totalPackedTriggers);
  byteCursor += trigParamsByteLen;

  const elevNums = new Float64Array(slabBuffer, byteCursor, elevCount * ELEV_SAMPLE_STRIDE);
  byteCursor += elevNumsByteLen;

  const wpInts = new Int32Array(slabBuffer, byteCursor, wpCount * WP_INT_STRIDE);
  byteCursor += wpIntsByteLen;

  const actFlags = new Int32Array(slabBuffer, byteCursor, totalActions);
  byteCursor += actFlagsByteLen;

  const trigInts = new Int32Array(
    slabBuffer,
    byteCursor,
    totalPackedTriggers * TRIG_INT_STRIDE,
  );

  const wpIdSeq = env.wpIdSeq;
  const wpIdPrefix = wpIdSeq ? wpIdSeq.prefix : '';
  const wpIdStart = wpIdSeq ? wpIdSeq.start : 0;
  const wpIds = env.wpIds;

  const actIdSeq = env.actIdSeq;
  const actIdPrefix = actIdSeq ? actIdSeq.prefix : '';
  const actIdStart = actIdSeq ? actIdSeq.start : 0;
  const actIds = env.actIds;

  const poiCoords = env.poiCoords;
  const wpLabels = env.wpLabels;
  const actExtras = env.actExtras;

  let poiCursor = 0;
  let labelCursor = 0;
  let actExtraCursor = 0;
  let prevActEnd = 0;

  const decodeActionAt = (aIdx: number): WaypointAction => {
    const aBase = aIdx * ACT_NUM_STRIDE;
    const af = actFlags[aIdx]!;
    const actId = actIdSeq ? actIdPrefix + (actIdStart + aIdx) : actIds![aIdx]!;
    const actType = ACTION_TYPES[af & ACT_TYPE_MASK]!;

    const act: WaypointAction = {
      id: actId,
      type: actType,
    };
    if (af & ACT_HAS_PITCH) act.gimbalPitchDeg = actNums[aBase]!;
    if (af & ACT_HAS_YAW) act.gimbalYawDeg = actNums[aBase + 1]!;
    if (af & ACT_HAS_ROLL) act.gimbalRollDeg = actNums[aBase + 2]!;
    if (af & ACT_HAS_HEADING) act.aircraftHeadingDeg = actNums[aBase + 3]!;
    if (af & ACT_HAS_FOCAL) act.focalLengthMm = actNums[aBase + 4]!;
    if (af & ACT_HAS_ZOOM) act.zoomRatio = actNums[aBase + 5]!;
    if (af & ACT_HAS_HOVER) act.hoverTimeSec = actNums[aBase + 6]!;
    if (af & ACT_HAS_USE_FOCAL) act.useFocalFactor = Boolean(af & ACT_VAL_USE_FOCAL);
    const panoCode = (af >> ACT_PANO_SHIFT) & 3;
    if (panoCode !== 0) act.panoMode = PANO_MODES[panoCode];
    const orientedCode = (af >> ACT_ORIENTED_SHIFT) & 3;
    if (orientedCode !== 0) act.orientedPhotoMode = ORIENTED_MODES[orientedCode];
    if (af & ACT_HAS_EXTRA) {
      const ext = actExtras![actExtraCursor++]!;
      if (ext.targetPoint) {
        Object.assign(act, ext, {
          targetPoint: {
            lng: ext.targetPoint.lng,
            lat: ext.targetPoint.lat,
            alt: ext.targetPoint.alt,
          },
        });
      } else {
        Object.assign(act, ext);
      }
    }
    return act;
  };

  const waypoints = new Array<Waypoint>(wpCount);

  for (let i = 0; i < wpCount; i += 1) {
    const nBase = i * WP_NUM_STRIDE;
    const iBase = i * WP_INT_STRIDE;
    const flags = wpInts[iBase + 2]!;
    const actEnd = wpInts[iBase + 3]!;
    const actCount = actEnd - prevActEnd;

    let actions: WaypointAction[];
    if (actCount === 0) {
      actions = [];
    } else {
      actions = new Array<WaypointAction>(actCount);
      for (let j = 0; j < actCount; j += 1) {
        actions[j] = decodeActionAt(prevActEnd + j);
      }
    }
    prevActEnd = actEnd;

    const id = wpIdSeq ? wpIdPrefix + (wpIdStart + i) : wpIds![i]!;
    const hmCode = (flags >> WP_HEADING_MODE_SHIFT) & 7;
    const tmCode = (flags >> WP_TURN_MODE_SHIFT) & 7;

    // Monomorphic V8 hidden-class fast path for standard planned survey/corridor/orbit waypoints
    if (
      (flags & ~WP_ENUM_BITS_MASK) === WP_COMMON_SURVEY_MASK &&
      hmCode !== 0 &&
      tmCode !== 0
    ) {
      waypoints[i] = {
        id,
        index: wpInts[iBase]!,
        lng: wpNums[nBase]!,
        lat: wpNums[nBase + 1]!,
        alt: wpNums[nBase + 2]!,
        ellipsoidAlt: wpNums[nBase + 3]!,
        egm96Alt: wpNums[nBase + 4]!,
        groundAlt: wpNums[nBase + 5]!,
        speedMs: wpNums[nBase + 6]!,
        headingDeg: wpNums[nBase + 7]!,
        headingMode: HEADING_MODES[hmCode]!,
        gimbalPitchDeg: wpNums[nBase + 8]!,
        turnMode: TURN_MODES[tmCode]!,
        actions,
        passIndex: wpInts[iBase + 1]!,
      };
      continue;
    }

    const wp: Waypoint = {
      id,
      index: wpInts[iBase]!,
      lng: wpNums[nBase]!,
      lat: wpNums[nBase + 1]!,
      alt: wpNums[nBase + 2]!,
      actions,
    };
    if (flags & WP_HAS_ELLIPSOID_ALT) wp.ellipsoidAlt = wpNums[nBase + 3]!;
    if (flags & WP_HAS_EGM96_ALT) wp.egm96Alt = wpNums[nBase + 4]!;
    if (flags & WP_HAS_GROUND_ALT) wp.groundAlt = wpNums[nBase + 5]!;
    if (flags & WP_HAS_SPEED_MS) wp.speedMs = wpNums[nBase + 6]!;
    if (flags & WP_HAS_USE_GLOBAL_SPEED) {
      wp.useGlobalSpeed = Boolean(flags & WP_VAL_USE_GLOBAL_SPEED);
    }
    if (flags & WP_HAS_HEADING_DEG) wp.headingDeg = wpNums[nBase + 7]!;
    if (hmCode !== 0) wp.headingMode = HEADING_MODES[hmCode];
    if (flags & WP_HAS_GIMBAL_PITCH) wp.gimbalPitchDeg = wpNums[nBase + 8]!;
    if (flags & WP_HAS_GIMBAL_YAW) wp.gimbalYawDeg = wpNums[nBase + 9]!;
    if (tmCode !== 0) wp.turnMode = TURN_MODES[tmCode];
    if (flags & WP_HAS_TURN_DAMPING) wp.turnDampingDistM = wpNums[nBase + 10]!;
    if (flags & WP_HAS_USE_STRAIGHT) {
      wp.useStraightLine = Boolean(flags & WP_VAL_USE_STRAIGHT);
    }
    if (flags & WP_HAS_POI) {
      wp.poiPoint = {
        lng: poiCoords![poiCursor++]!,
        lat: poiCoords![poiCursor++]!,
        alt: poiCoords![poiCursor++]!,
      };
    }
    if (flags & WP_HAS_PASS_INDEX) wp.passIndex = wpInts[iBase + 1]!;
    if (flags & WP_HAS_LABEL) wp.label = wpLabels![labelCursor++]!;

    waypoints[i] = wp;
  }

  let trigActionSlot = prevActEnd;
  let trigDecodeCursor = 0;

  const decodeTriggerSlice = (count: number): SegmentActionTrigger[] => {
    const out = new Array<SegmentActionTrigger>(count);
    for (let k = 0; k < count; k += 1) {
      const tIdx = trigDecodeCursor++;
      const tBase = tIdx * TRIG_INT_STRIDE;
      const tf = trigInts[tBase + 3]!;
      const action = decodeActionAt(trigActionSlot++);
      if (tf & TRIG_HAS_PASS_INDEX) {
        out[k] = {
          startIndex: trigInts[tBase]!,
          endIndex: trigInts[tBase + 1]!,
          triggerType: tf & TRIG_TYPE_TIMING ? 'multipleTiming' : 'multipleDistance',
          triggerParam: trigParams[tIdx]!,
          action,
          passIndex: trigInts[tBase + 2]!,
        };
      } else {
        out[k] = {
          startIndex: trigInts[tBase]!,
          endIndex: trigInts[tBase + 1]!,
          triggerType: tf & TRIG_TYPE_TIMING ? 'multipleTiming' : 'multipleDistance',
          triggerParam: trigParams[tIdx]!,
          action,
        };
      }
    }
    return out;
  };

  let topActionTriggers: SegmentActionTrigger[] | undefined;
  if (env.topTriggerCount >= 0) {
    topActionTriggers =
      env.topTriggerCount === 0 ? [] : decodeTriggerSlice(env.topTriggerCount);
  }

  const segMetas = env.segmentsMeta;
  const segments = new Array<WaylineSegment>(segMetas.length);
  for (let s = 0; s < segMetas.length; s += 1) {
    const sm = segMetas[s]!;
    const seg: WaylineSegment = {
      startIndex: sm.startIndex,
      endIndex: sm.endIndex,
    };
    if (sm.label !== undefined) seg.label = sm.label;
    if (sm.passIndex !== undefined) seg.passIndex = sm.passIndex;
    if (sm.triggerCount >= 0) {
      seg.actionTriggers =
        sm.triggerCount === 0 ? [] : decodeTriggerSlice(sm.triggerCount);
    }
    segments[s] = seg;
  }

  const sm = env.statsMeta;
  const stats = {
    totalDistanceM: sm.totalDistanceM,
    horizontalDistanceM: sm.horizontalDistanceM,
    verticalDistanceM: sm.verticalDistanceM,
    estimatedDurationSec: sm.estimatedDurationSec,
    waypointCount: sm.waypointCount,
    photoCount: sm.photoCount,
    estimatedGsdCm: sm.estimatedGsdCm,
    areaSqm: sm.areaSqm,
    minAltitudeM: sm.minAltitudeM,
    maxAltitudeM: sm.maxAltitudeM,
    minAglM: sm.minAglM,
    estimatedBatteryPct: sm.estimatedBatteryPct,
    recommendedBatteries: sm.recommendedBatteries,
    batterySplitWaypointIndices: sm.batterySplitWaypointIndices,
  } as FlightStats;

  Object.defineProperty(stats, PACKED_ELEVATION_PROFILE_SYMBOL, {
    value: elevNums,
    enumerable: false,
    configurable: true,
  });

  Object.defineProperty(stats, 'elevationProfile', {
    enumerable: true,
    configurable: true,
    get(): ElevationSample[] {
      const decoded = decodePackedElevationProfile(elevNums);
      Object.defineProperty(stats, 'elevationProfile', {
        value: decoded,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return decoded;
    },
    set(next: ElevationSample[]) {
      Object.defineProperty(stats, 'elevationProfile', {
        value: next,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  });

  const result: CompiledWayline = {
    missionId: env.missionId,
    missionType: env.missionType,
    wpmlTemplateType: env.wpmlTemplateType,
    drone: env.drone,
    waypoints,
    segments,
    ...(topActionTriggers !== undefined ? { actionTriggers: topActionTriggers } : {}),
    stats,
    safety: env.safety,
    warnings: env.warnings,
  };

  return result;
}

export function packCompileKmzResultToSoA(res: CompileKmzResult): {
  envelope: PackedCompileKmzEnvelope;
  transferables: Transferable[];
} {
  const bytes = res.kmzBytes;
  const dedicated =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : new Uint8Array(bytes);
  const { envelope: compiled, slabBuffer } = packCompiledWaylineToSoA(res.compiled);
  return {
    envelope: {
      __owKmzSoA: 1,
      kmzBytes: dedicated,
      templateKml: res.templateKml,
      waylinesWpml: res.waylinesWpml,
      compiled,
      djiCompliance: res.djiCompliance,
    },
    transferables: [dedicated.buffer, slabBuffer],
  };
}

export function unpackCompileKmzResultFromSoA(
  env: PackedCompileKmzEnvelope,
): CompileKmzResult {
  const compiled = unpackCompiledWaylineFromSoA(env.compiled);
  return {
    kmzBytes: env.kmzBytes,
    templateKml: env.templateKml,
    waylinesWpml: env.waylinesWpml,
    compiled,
    stats: compiled.stats,
    safety: compiled.safety,
    djiCompliance: env.djiCompliance,
  };
}

export function isPackedCompiledWaylineEnvelope(
  val: unknown,
): val is PackedCompiledWaylineEnvelope {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    (val as { __owSoA?: unknown }).__owSoA === 1
  );
}

export function isPackedCompileKmzEnvelope(
  val: unknown,
): val is PackedCompileKmzEnvelope {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    (val as { __owKmzSoA?: unknown }).__owKmzSoA === 1
  );
}
