import type {
  CompileKmzResult, CompiledWayline, ElevationSample, FlightStats,
  SegmentActionTrigger, WaylineSegment, Waypoint, WaypointAction,
  WaypointActionType, WaypointHeadingMode, WaypointTurnMode,
} from '@open-wayline/core';

export const PACKED_ELEVATION_PROFILE_SYMBOL = Symbol.for('openwayline.packedElevationProfileF64');
export const ELEV_SAMPLE_STRIDE = 8;

function makeEnum<T extends string>(items: readonly T[]) {
  const toCode = Object.create(null) as Record<T, number>;
  for (let i = 0; i < items.length; i += 1) toCode[items[i]!] = i + 1;
  return { list: [undefined, ...items] as readonly (T | undefined)[], toCode };
}

const HEADING_ENUM = makeEnum<WaypointHeadingMode>(['followWayline', 'manually', 'fixed', 'smoothTransition', 'towardPOI']);
const TURN_ENUM = makeEnum<WaypointTurnMode>([
  'toPointAndStopWithDiscontinuityCurvature', 'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature', 'coordinateTurn',
]);
const ACTION_ENUM = makeEnum<WaypointActionType>([
  'takePhoto', 'startRecord', 'stopRecord', 'focus', 'zoom', 'customDirName',
  'gimbalRotate', 'gimbalEvenlyRotate', 'rotateYaw', 'hover',
  'accurateShoot', 'orientedShoot', 'panoShot', 'recordPointCloud',
]);
const PANO_ENUM = makeEnum<NonNullable<WaypointAction['panoMode']>>(['panoShot_360', 'panoShot_180', 'panoShot_wide']);
const ORIENTED_ENUM = makeEnum<NonNullable<WaypointAction['orientedPhotoMode']>>(['normalPhoto', 'lowLightSmartShooting']);

// Declarative optional field tables mapped 1:1 to contiguous bitmask bits and Float64 slots
const WP_OPT_NUMS = [
  'ellipsoidAlt', 'egm96Alt', 'groundAlt', 'speedMs',
  'headingDeg', 'gimbalPitchDeg', 'gimbalYawDeg', 'turnDampingDistM',
] as const;
const ACT_OPT_NUMS = [
  'gimbalPitchDeg', 'gimbalYawDeg', 'gimbalRollDeg',
  'aircraftHeadingDeg', 'focalLengthMm', 'zoomRatio', 'hoverTimeSec',
] as const;
const ACT_EXTRA_KEYS = [
  'fileSuffix', 'directoryName', 'payloadLensIndex', 'useGlobalPayloadLensIndex',
  'imageWidthPx', 'imageHeightPx', 'afPos', 'focusX', 'focusY',
] as const;

// Bitmask layout: WP 0..7=WP_OPT_NUMS, 8..10=headingMode, 11..13=turnMode, 14..21=bools/meta/extra
const WP = {
  hmShift: 8, tmShift: 11, enumBits: (7 << 8) | (7 << 11),
  hasGlobalSpeed: 1 << 14, valGlobalSpeed: 1 << 15, hasStraight: 1 << 16, valStraight: 1 << 17,
  hasPassIdx: 1 << 18, hasPoi: 1 << 19, hasLabel: 1 << 20, hasExtra: 1 << 21, surveyMask: 0x3f | (1 << 18),
} as const;
// Action bits: 0..4=type, 5..11=ACT_OPT_NUMS, 12..13=useFocalFactor, 14..17=enums, 18=extra
const ACT = {
  typeMask: 31, numShift: 5, hasUseFocal: 1 << 12, valUseFocal: 1 << 13,
  panoShift: 14, orientedShift: 16, hasExtra: 1 << 18,
} as const;
const TRIG_TYPE_TIMING = 1 << 0;
const TRIG_HAS_PASS_INDEX = 1 << 1;
const TRIG_HAS_EXTRA = 1 << 2;
const TRIG_VALID_MASK = TRIG_TYPE_TIMING | TRIG_HAS_PASS_INDEX | TRIG_HAS_EXTRA;
const STRIDE = { wpN: 11, wpI: 4, actN: 7, trigI: 4 } as const;

export interface SequentialIdPattern { prefix: string; start: number; }
export interface PackedWaylineSegmentMeta {
  startIndex: number; endIndex: number; label?: string; passIndex?: number; triggerCount: number;
}
export interface PackedFlightStatsMeta extends Omit<FlightStats, 'elevationProfile'> { elevationSampleCount: number; }
export interface PackedCompiledWaylineEnvelope
  extends Pick<CompiledWayline, 'missionId' | 'missionType' | 'wpmlTemplateType' | 'drone' | 'safety' | 'warnings'> {
  __owSoA: 1;
  slabBuffer: ArrayBuffer;
  waypointCount: number;
  waypoints: { length: number };
  totalActionCount: number;
  topTriggerCount: number;
  totalPackedTriggers: number;
  segmentsMeta: PackedWaylineSegmentMeta[];
  statsMeta: PackedFlightStatsMeta;
  wpIdSeq: SequentialIdPattern | null; wpIds: string[] | null;
  actIdSeq: SequentialIdPattern | null; actIds: string[] | null;
  poiCoords: number[] | null; wpLabels: string[] | null;
  wpExtras?: Array<Partial<Waypoint>> | null;
  actExtras: Array<Partial<WaypointAction>> | null;
  trigExtras?: Array<Partial<SegmentActionTrigger>> | null;
  elevNaNWaypointIndices?: number[] | null;
}
export interface PackedCompileKmzEnvelope
  extends Pick<CompileKmzResult, 'kmzBytes' | 'templateKml' | 'waylinesWpml' | 'djiCompliance'> {
  __owKmzSoA: 1;
  compiled: PackedCompiledWaylineEnvelope;
}

const packOptBool = (val: boolean | undefined, hasBit: number, valBit: number): number =>
  val !== undefined ? hasBit | (val ? valBit : 0) : 0;

const decodeSeqId = (seq: SequentialIdPattern | null, ids: string[] | null, idx: number): string =>
  seq ? seq.prefix + (seq.start + idx) : ids![idx]!;

function packOptNums(src: unknown, keys: readonly string[], dst: Float64Array, base: number, shift: number): number {
  const rec = src as Record<string, number | undefined>;
  let bits = 0;
  for (let k = 0; k < keys.length; k += 1) {
    const val = rec[keys[k]!];
    if (val !== undefined) { bits |= 1 << (shift + k); dst[base + k] = val; }
  }
  return bits;
}

function unpackOptNums(dst: unknown, keys: readonly string[], src: Float64Array, base: number, flags: number, shift: number): void {
  const rec = dst as Record<string, number>;
  for (let k = 0; k < keys.length; k += 1) {
    if (flags & (1 << (shift + k))) rec[keys[k]!] = src[base + k]!;
  }
}

const isInt32 = (n: number): boolean => (n | 0) === n && !Object.is(n, -0);
const isNonNegInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const sharedArrayBufferByteLengthGetter = typeof SharedArrayBuffer !== 'undefined'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
  : undefined;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get as
  | ((this: ArrayBufferView) => ArrayBufferLike)
  | undefined;
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;
const typedArrayToStringTagGetter = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)?.get as
  | ((this: unknown) => string | undefined)
  | undefined;
const dataViewBufferGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get as
  | ((this: DataView) => ArrayBufferLike)
  | undefined;
const dataViewByteOffsetGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get as
  | ((this: DataView) => number)
  | undefined;
const dataViewByteLengthGetter = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get as
  | ((this: DataView) => number)
  | undefined;
const isSharedArrayBuffer = (value: unknown): value is SharedArrayBuffer => {
  if (!sharedArrayBufferByteLengthGetter || !value || typeof value !== 'object') return false;
  try {
    sharedArrayBufferByteLengthGetter.call(value);
    return true;
  } catch {
    return false;
  }
};
const getArrayBufferByteLength = (value: unknown): number => {
  if (!value || typeof value !== 'object') return -1;
  if (!arrayBufferByteLengthGetter) {
    if (Object.prototype.toString.call(value) !== '[object ArrayBuffer]') return -1;
    try {
      new Uint8Array(value as ArrayBuffer, 0, 0);
      return (value as ArrayBuffer).byteLength;
    } catch {
      return -1;
    }
  }
  try {
    const byteLength = arrayBufferByteLengthGetter.call(value);
    if (arrayBufferDetachedGetter) {
      if (arrayBufferDetachedGetter.call(value)) return -1;
    } else {
      new Uint8Array(value as ArrayBuffer, 0, 0);
    }
    return byteLength;
  } catch {
    return -1;
  }
};

function validateSeqIdSource(seq: SequentialIdPattern | null, ids: string[] | null, count: number, label: string): void {
  if (count === 0) return;
  if (seq !== null) {
    if (typeof seq !== 'object' || typeof seq.prefix !== 'string' || !Number.isSafeInteger(seq.start)) {
      throw new RangeError(`Malformed SoA envelope: invalid ${label} sequential ID pattern`);
    }
    return;
  }
  if (!Array.isArray(ids) || ids.length < count) {
    throw new RangeError(`Malformed SoA envelope: ${label} ID array length ${Array.isArray(ids) ? ids.length : 0} < ${count}`);
  }
}

/** Allocates or binds TypedArray views over one 8-byte-aligned ArrayBuffer slab (Float64s first). */
function bindSlab(wpCount: number, totalActions: number, totalTriggers: number, elevCount: number, existing?: ArrayBuffer) {
  const wpN = wpCount * STRIDE.wpN, actN = totalActions * STRIDE.actN, elevN = elevCount * ELEV_SAMPLE_STRIDE;
  const wpI = wpCount * STRIDE.wpI, trigI = totalTriggers * STRIDE.trigI;
  const requiredBytes = (wpN + actN + totalTriggers + elevN) * 8 + (wpI + totalActions + trigI) * 4;
  if (existing !== undefined) {
    const existingByteLength = getArrayBufferByteLength(existing);
    if (existingByteLength < 0) {
      throw new RangeError('Malformed SoA envelope: slabBuffer must be an ArrayBuffer');
    }
    if (existingByteLength < requiredBytes) {
      throw new RangeError(`Malformed SoA envelope: slabBuffer too small (${existingByteLength} < ${requiredBytes} bytes)`);
    }
  }
  const slabBuffer = existing ?? new ArrayBuffer(requiredBytes);
  let off = 0;
  const f64 = (n: number) => { const v = new Float64Array(slabBuffer, off, n); off += n * 8; return v; };
  const i32 = (n: number) => { const v = new Int32Array(slabBuffer, off, n); off += n * 4; return v; };
  return {
    slabBuffer,
    wpNums: f64(wpN), actNums: f64(actN), trigParams: f64(totalTriggers), elevNums: f64(elevN),
    wpInts: i32(wpI), actFlags: i32(totalActions), trigInts: i32(trigI),
  };
}

function tryParseTrailingIntId(id: string): SequentialIdPattern | null {
  let d = id.length;
  while (d > 0 && id.charCodeAt(d - 1) >= 48 && id.charCodeAt(d - 1) <= 57) d -= 1;
  const dLen = id.length - d;
  if (dLen === 0 || dLen > 9 || (dLen > 1 && id.charCodeAt(d) === 48)) return null;
  const start = Number(id.slice(d));
  return Number.isSafeInteger(start) ? { prefix: id.slice(0, d), start } : null;
}

function createSeqIdPacker(total: number) {
  let seq: SequentialIdPattern | null = null;
  let ids: string[] | null = null;
  return {
    push(idx: number, id: string): void {
      if (idx === 0) {
        seq = tryParseTrailingIntId(id);
        if (!seq) { ids = new Array<string>(total); ids[0] = id; }
      } else if (seq) {
        if (id !== seq.prefix + (seq.start + idx)) {
          ids = new Array<string>(total);
          for (let k = 0; k < idx; k += 1) ids[k] = seq.prefix + (seq.start + k);
          seq = null;
          ids[idx] = id;
        }
      } else if (ids) {
        ids[idx] = id;
      }
    },
    finish: () => ({ seq, ids }),
  };
}

function extractActionExtra(act: WaypointAction): Partial<WaypointAction> | null {
  let extra: Record<string, unknown> | null = null;
  for (let k = 0; k < ACT_EXTRA_KEYS.length; k += 1) {
    const key = ACT_EXTRA_KEYS[k]!;
    if (act[key] !== undefined) (extra ??= {})[key] = act[key];
  }
  if (act.targetPoint !== undefined) (extra ??= {}).targetPoint = { ...act.targetPoint };
  return extra as Partial<WaypointAction> | null;
}

export function packCompiledWaylineToSoA(compiled: CompiledWayline): {
  envelope: PackedCompiledWaylineEnvelope;
  slabBuffer: ArrayBuffer;
} {
  const { waypoints, segments, actionTriggers: topTriggers, missionId, missionType, wpmlTemplateType, drone, safety, warnings } = compiled;
  const wpCount = waypoints.length;
  const elevProfile = compiled.stats.elevationProfile;
  const elevCount = elevProfile.length;

  let wpActionCount = 0;
  for (let i = 0; i < wpCount; i += 1) wpActionCount += waypoints[i]!.actions.length;

  const topTriggerCount = topTriggers !== undefined ? topTriggers.length : -1;
  let totalTriggers = topTriggers?.length ?? 0;
  const segmentsMeta = segments.map((seg) => {
    const triggerCount = seg.actionTriggers !== undefined ? seg.actionTriggers.length : -1;
    if (triggerCount > 0) totalTriggers += triggerCount;
    const meta: PackedWaylineSegmentMeta = { startIndex: seg.startIndex, endIndex: seg.endIndex, triggerCount };
    if (seg.label !== undefined) meta.label = seg.label;
    if (seg.passIndex !== undefined) meta.passIndex = seg.passIndex;
    return meta;
  });

  const totalActions = wpActionCount + totalTriggers;
  const { slabBuffer, wpNums, actNums, trigParams, elevNums, wpInts, actFlags, trigInts } =
    bindSlab(wpCount, totalActions, totalTriggers, elevCount);

  const wpIdPacker = createSeqIdPacker(wpCount);
  const actIdPacker = createSeqIdPacker(totalActions);
  let poiCoords: number[] | null = null, wpLabels: string[] | null = null;
  let wpExtras: Array<Partial<Waypoint>> | null = null;
  let actExtras: Array<Partial<WaypointAction>> | null = null, actCursor = 0;
  let trigExtras: Array<Partial<SegmentActionTrigger>> | null = null;

  const packAction = (act: WaypointAction): void => {
    const aIdx = actCursor++;
    actIdPacker.push(aIdx, act.id);
    const typeCode = ACTION_ENUM.toCode[act.type] ?? 0;
    let af = typeCode
      | packOptNums(act, ACT_OPT_NUMS, actNums, aIdx * STRIDE.actN, ACT.numShift)
      | packOptBool(act.useFocalFactor, ACT.hasUseFocal, ACT.valUseFocal);
    let extra = extractActionExtra(act);
    if (typeCode === 0) (extra ??= {}).type = act.type;
    if (act.panoMode !== undefined) {
      const pc = PANO_ENUM.toCode[act.panoMode];
      if (pc) af |= pc << ACT.panoShift;
      else (extra ??= {}).panoMode = act.panoMode;
    }
    if (act.orientedPhotoMode !== undefined) {
      const oc = ORIENTED_ENUM.toCode[act.orientedPhotoMode];
      if (oc) af |= oc << ACT.orientedShift;
      else (extra ??= {}).orientedPhotoMode = act.orientedPhotoMode;
    }
    if (extra) { af |= ACT.hasExtra; (actExtras ??= []).push(extra); }
    actFlags[aIdx] = af;
  };

  for (let i = 0; i < wpCount; i += 1) {
    const wp = waypoints[i]!;
    const nBase = i * STRIDE.wpN, iBase = i * STRIDE.wpI;
    wpIdPacker.push(i, wp.id);
    wpNums[nBase] = wp.lng; wpNums[nBase + 1] = wp.lat; wpNums[nBase + 2] = wp.alt;

    let wpExtra: Partial<Waypoint> | null = null;
    let flags = packOptNums(wp, WP_OPT_NUMS, wpNums, nBase + 3, 0)
      | packOptBool(wp.useGlobalSpeed, WP.hasGlobalSpeed, WP.valGlobalSpeed)
      | packOptBool(wp.useStraightLine, WP.hasStraight, WP.valStraight);
    if (wp.headingMode !== undefined) {
      const hc = HEADING_ENUM.toCode[wp.headingMode];
      if (hc) flags |= hc << WP.hmShift;
      else (wpExtra ??= {}).headingMode = wp.headingMode;
    }
    if (wp.turnMode !== undefined) {
      const tc = TURN_ENUM.toCode[wp.turnMode];
      if (tc) flags |= tc << WP.tmShift;
      else (wpExtra ??= {}).turnMode = wp.turnMode;
    }
    const idxInt32 = isInt32(wp.index);
    if (!idxInt32) (wpExtra ??= {}).index = wp.index;
    let passInt32Val = 0;
    if (wp.passIndex !== undefined) {
      if (isInt32(wp.passIndex)) { flags |= WP.hasPassIdx; passInt32Val = wp.passIndex; }
      else (wpExtra ??= {}).passIndex = wp.passIndex;
    }
    if (wp.poiPoint !== undefined) { flags |= WP.hasPoi; (poiCoords ??= []).push(wp.poiPoint.lng, wp.poiPoint.lat, wp.poiPoint.alt); }
    if (wp.label !== undefined) { flags |= WP.hasLabel; (wpLabels ??= []).push(wp.label); }
    if (wpExtra) { flags |= WP.hasExtra; (wpExtras ??= []).push(wpExtra); }

    for (let j = 0; j < wp.actions.length; j += 1) packAction(wp.actions[j]!);
    wpInts[iBase] = idxInt32 ? wp.index : 0;
    wpInts[iBase + 1] = passInt32Val;
    wpInts[iBase + 2] = flags;
    wpInts[iBase + 3] = actCursor;
  }

  let trigCursor = 0;
  const packTriggers = (list?: readonly SegmentActionTrigger[]): void => {
    if (!list?.length) return;
    for (let t = 0; t < list.length; t += 1) {
      const tr = list[t]!, tIdx = trigCursor++, b = tIdx * STRIDE.trigI;
      let trigExtra: Partial<SegmentActionTrigger> | null = null;
      const startOk = isInt32(tr.startIndex), endOk = isInt32(tr.endIndex);
      if (!startOk) (trigExtra ??= {}).startIndex = tr.startIndex;
      if (!endOk) (trigExtra ??= {}).endIndex = tr.endIndex;
      let tf = 0, passVal = 0;
      if (tr.triggerType === 'multipleTiming') tf |= TRIG_TYPE_TIMING;
      else if (tr.triggerType !== 'multipleDistance') (trigExtra ??= {}).triggerType = tr.triggerType;
      if (tr.passIndex !== undefined) {
        if (isInt32(tr.passIndex)) { tf |= TRIG_HAS_PASS_INDEX; passVal = tr.passIndex; }
        else (trigExtra ??= {}).passIndex = tr.passIndex;
      }
      if (trigExtra) { tf |= TRIG_HAS_EXTRA; (trigExtras ??= []).push(trigExtra); }
      trigInts[b] = startOk ? tr.startIndex : 0;
      trigInts[b + 1] = endOk ? tr.endIndex : 0;
      trigInts[b + 2] = passVal;
      trigInts[b + 3] = tf;
      trigParams[tIdx] = tr.triggerParam;
      packAction(tr.action);
    }
  };
  packTriggers(topTriggers);
  for (let s = 0; s < segments.length; s += 1) packTriggers(segments[s]!.actionTriggers);

  let elevNaNWaypointIndices: number[] | null = null;
  for (let e = 0; e < elevCount; e += 1) {
    const s = elevProfile[e]!, b = e * ELEV_SAMPLE_STRIDE;
    elevNums[b] = s.distanceM; elevNums[b + 1] = s.lng; elevNums[b + 2] = s.lat;
    elevNums[b + 3] = s.flightAltM; elevNums[b + 4] = s.flightEllipsoidAltM;
    elevNums[b + 5] = s.groundAltM; elevNums[b + 6] = s.aglM;
    if (s.waypointIndex !== undefined && Number.isNaN(s.waypointIndex)) {
      (elevNaNWaypointIndices ??= []).push(e);
      elevNums[b + 7] = Number.NaN;
    } else {
      elevNums[b + 7] = s.waypointIndex ?? Number.NaN;
    }
  }

  const { elevationProfile: _elev, ...restStats } = compiled.stats;
  const { seq: wpIdSeq, ids: wpIds } = wpIdPacker.finish();
  const { seq: actIdSeq, ids: actIds } = actIdPacker.finish();
  return {
    slabBuffer,
    envelope: {
      __owSoA: 1, slabBuffer, waypointCount: wpCount, waypoints: { length: wpCount },
      totalActionCount: totalActions, topTriggerCount, totalPackedTriggers: totalTriggers,
      missionId, missionType, wpmlTemplateType, drone, segmentsMeta,
      statsMeta: { ...restStats, elevationSampleCount: elevCount },
      safety, warnings, wpIdSeq, wpIds, actIdSeq, actIds, poiCoords, wpLabels,
      wpExtras, actExtras, trigExtras, elevNaNWaypointIndices,
    },
  };
}

export function decodePackedElevationProfile(elevNums: Float64Array): ElevationSample[] {
  if (elevNums.length % ELEV_SAMPLE_STRIDE !== 0) {
    throw new RangeError(
      `Invalid packed elevation profile length ${elevNums.length}: must be a multiple of ${ELEV_SAMPLE_STRIDE}.`,
    );
  }
  const count = elevNums.length / ELEV_SAMPLE_STRIDE;
  const out = new Array<ElevationSample>(count);
  for (let e = 0; e < count; e += 1) {
    const b = e * ELEV_SAMPLE_STRIDE, wpIdx = elevNums[b + 7]!;
    const sample: ElevationSample = {
      distanceM: elevNums[b]!, lng: elevNums[b + 1]!, lat: elevNums[b + 2]!,
      flightAltM: elevNums[b + 3]!, flightEllipsoidAltM: elevNums[b + 4]!,
      groundAltM: elevNums[b + 5]!, aglM: elevNums[b + 6]!,
    };
    if (!Number.isNaN(wpIdx)) sample.waypointIndex = wpIdx;
    out[e] = sample;
  }
  return out;
}

export function unpackCompiledWaylineFromSoA(env: PackedCompiledWaylineEnvelope): CompiledWayline {
  if (!env || typeof env !== 'object' || !env.statsMeta || typeof env.statsMeta !== 'object' || !Array.isArray(env.segmentsMeta)) {
    throw new RangeError('Malformed SoA envelope: missing required metadata');
  }
  const {
    waypointCount: wpCount, totalActionCount: totalActions, totalPackedTriggers: totalTriggers,
    missionId, missionType, wpmlTemplateType, drone, safety, warnings,
    wpIdSeq, wpIds, actIdSeq, actIds, poiCoords, wpLabels, wpExtras, actExtras, trigExtras, elevNaNWaypointIndices,
  } = env;
  const elevCount = env.statsMeta.elevationSampleCount;
  if (
    !isNonNegInt(wpCount) || !isNonNegInt(totalActions) || !isNonNegInt(totalTriggers) || !isNonNegInt(elevCount)
    || typeof env.topTriggerCount !== 'number' || !Number.isInteger(env.topTriggerCount) || env.topTriggerCount < -1
  ) {
    throw new RangeError('Malformed SoA envelope: invalid section counts');
  }
  validateSeqIdSource(wpIdSeq, wpIds, wpCount, 'waypoint');
  validateSeqIdSource(actIdSeq, actIds, totalActions, 'action');

  if (env.slabBuffer === undefined) {
    throw new RangeError('Malformed SoA envelope: slabBuffer must be an ArrayBuffer');
  }
  const { wpNums, actNums, trigParams, elevNums, wpInts, actFlags, trigInts } =
    bindSlab(wpCount, totalActions, totalTriggers, elevCount, env.slabBuffer);

  let poiCursor = 0, labelCursor = 0, wpExtraCursor = 0, actExtraCursor = 0, trigExtraCursor = 0, prevActEnd = 0;

  const decodeAction = (aIdx: number): WaypointAction => {
    if (aIdx < 0 || aIdx >= totalActions) {
      throw new RangeError(`Malformed SoA envelope: action index ${aIdx} out of bounds [0, ${totalActions})`);
    }
    const af = actFlags[aIdx]!;
    const typeCode = af & ACT.typeMask;
    if (typeCode >= ACTION_ENUM.list.length) {
      throw new RangeError(`Malformed SoA envelope: invalid action type code ${typeCode}`);
    }
    if (typeCode === 0 && !(af & ACT.hasExtra)) {
      throw new RangeError('Malformed SoA envelope: action type code 0 without extra payload');
    }
    const panoCode = (af >> ACT.panoShift) & 3;
    if (panoCode >= PANO_ENUM.list.length) {
      throw new RangeError(`Malformed SoA envelope: invalid panoMode code ${panoCode}`);
    }
    const orientedCode = (af >> ACT.orientedShift) & 3;
    if (orientedCode >= ORIENTED_ENUM.list.length) {
      throw new RangeError(`Malformed SoA envelope: invalid orientedPhotoMode code ${orientedCode}`);
    }
    const act: WaypointAction = { id: decodeSeqId(actIdSeq, actIds, aIdx), type: ACTION_ENUM.list[typeCode]! };
    unpackOptNums(act, ACT_OPT_NUMS, actNums, aIdx * STRIDE.actN, af, ACT.numShift);
    if (af & ACT.hasUseFocal) act.useFocalFactor = Boolean(af & ACT.valUseFocal);
    if (panoCode) act.panoMode = PANO_ENUM.list[panoCode];
    if (orientedCode) act.orientedPhotoMode = ORIENTED_ENUM.list[orientedCode];
    if (af & ACT.hasExtra) {
      if (!actExtras || actExtraCursor >= actExtras.length) {
        throw new RangeError('Malformed SoA envelope: truncated actExtras');
      }
      const ext = actExtras[actExtraCursor++];
      if (!ext || typeof ext !== 'object') {
        throw new RangeError('Malformed SoA envelope: invalid actExtras entry');
      }
      Object.assign(act, ext);
      if (ext.targetPoint) act.targetPoint = { ...ext.targetPoint };
    }
    if (typeCode === 0 && typeof act.type !== 'string') {
      throw new RangeError('Malformed SoA envelope: missing action type in extra payload');
    }
    return act;
  };

  const waypoints = new Array<Waypoint>(wpCount);
  for (let i = 0; i < wpCount; i += 1) {
    const nBase = i * STRIDE.wpN, iBase = i * STRIDE.wpI;
    const flags = wpInts[iBase + 2]!, actEnd = wpInts[iBase + 3]!;
    if (actEnd < prevActEnd || actEnd > totalActions) {
      throw new RangeError(`Malformed SoA envelope: waypoint ${i} action range [${prevActEnd}, ${actEnd}) exceeds totalActionCount ${totalActions}`);
    }
    const actions = new Array<WaypointAction>(actEnd - prevActEnd);
    for (let j = 0; j < actions.length; j += 1) actions[j] = decodeAction(prevActEnd + j);
    prevActEnd = actEnd;

    const id = decodeSeqId(wpIdSeq, wpIds, i);
    const hmCode = (flags >> WP.hmShift) & 7, tmCode = (flags >> WP.tmShift) & 7;
    if (hmCode >= HEADING_ENUM.list.length) {
      throw new RangeError(`Malformed SoA envelope: invalid headingMode code ${hmCode}`);
    }
    if (tmCode >= TURN_ENUM.list.length) {
      throw new RangeError(`Malformed SoA envelope: invalid turnMode code ${tmCode}`);
    }

    // Monomorphic V8 hidden-class fast path for standard planned survey/corridor/orbit waypoints
    if ((flags & ~WP.enumBits) === WP.surveyMask && hmCode && tmCode) {
      waypoints[i] = {
        id, index: wpInts[iBase]!, lng: wpNums[nBase]!, lat: wpNums[nBase + 1]!, alt: wpNums[nBase + 2]!,
        ellipsoidAlt: wpNums[nBase + 3]!, egm96Alt: wpNums[nBase + 4]!, groundAlt: wpNums[nBase + 5]!,
        speedMs: wpNums[nBase + 6]!, headingDeg: wpNums[nBase + 7]!, headingMode: HEADING_ENUM.list[hmCode]!,
        gimbalPitchDeg: wpNums[nBase + 8]!, turnMode: TURN_ENUM.list[tmCode]!, actions, passIndex: wpInts[iBase + 1]!,
      };
      continue;
    }

    const wp: Waypoint = {
      id, index: wpInts[iBase]!, lng: wpNums[nBase]!, lat: wpNums[nBase + 1]!, alt: wpNums[nBase + 2]!, actions,
    };
    unpackOptNums(wp, WP_OPT_NUMS, wpNums, nBase + 3, flags, 0);
    if (flags & WP.hasGlobalSpeed) wp.useGlobalSpeed = Boolean(flags & WP.valGlobalSpeed);
    if (hmCode) wp.headingMode = HEADING_ENUM.list[hmCode];
    if (tmCode) wp.turnMode = TURN_ENUM.list[tmCode];
    if (flags & WP.hasStraight) wp.useStraightLine = Boolean(flags & WP.valStraight);
    if (flags & WP.hasPoi) {
      if (!poiCoords || poiCursor + 3 > poiCoords.length) {
        throw new RangeError('Malformed SoA envelope: truncated poiCoords');
      }
      wp.poiPoint = { lng: poiCoords[poiCursor++]!, lat: poiCoords[poiCursor++]!, alt: poiCoords[poiCursor++]! };
    }
    if (flags & WP.hasPassIdx) wp.passIndex = wpInts[iBase + 1]!;
    if (flags & WP.hasLabel) {
      if (!wpLabels || labelCursor >= wpLabels.length) {
        throw new RangeError('Malformed SoA envelope: truncated wpLabels');
      }
      wp.label = wpLabels[labelCursor++]!;
    }
    if (flags & WP.hasExtra) {
      if (!wpExtras || wpExtraCursor >= wpExtras.length) {
        throw new RangeError('Malformed SoA envelope: truncated wpExtras');
      }
      const ext = wpExtras[wpExtraCursor++];
      if (!ext || typeof ext !== 'object') {
        throw new RangeError('Malformed SoA envelope: invalid wpExtras entry');
      }
      Object.assign(wp, ext);
    }
    waypoints[i] = wp;
  }

  let trigActionSlot = prevActEnd, trigDecodeCursor = 0;
  const decodeTriggers = (count: number): SegmentActionTrigger[] => {
    if (count < 0 || trigDecodeCursor + count > totalTriggers || trigActionSlot + count > totalActions) {
      throw new RangeError(`Malformed SoA envelope: trigger slice count ${count} exceeds packed bounds`);
    }
    return Array.from({ length: count }, () => {
      const tIdx = trigDecodeCursor++, b = tIdx * STRIDE.trigI, tf = trigInts[b + 3]!;
      if ((tf & ~TRIG_VALID_MASK) !== 0) {
        throw new RangeError(`Malformed SoA envelope: invalid trigger flags ${tf}`);
      }
      const tr: SegmentActionTrigger = {
        startIndex: trigInts[b]!, endIndex: trigInts[b + 1]!,
        triggerType: tf & TRIG_TYPE_TIMING ? 'multipleTiming' : 'multipleDistance',
        triggerParam: trigParams[tIdx]!, action: decodeAction(trigActionSlot++),
      };
      if (tf & TRIG_HAS_PASS_INDEX) tr.passIndex = trigInts[b + 2]!;
      if (tf & TRIG_HAS_EXTRA) {
        if (!trigExtras || trigExtraCursor >= trigExtras.length) {
          throw new RangeError('Malformed SoA envelope: truncated trigExtras');
        }
        const ext = trigExtras[trigExtraCursor++];
        if (!ext || typeof ext !== 'object') {
          throw new RangeError('Malformed SoA envelope: invalid trigExtras entry');
        }
        Object.assign(tr, ext);
      }
      return tr;
    });
  };

  const topActionTriggers = env.topTriggerCount >= 0 ? decodeTriggers(env.topTriggerCount) : undefined;
  const segments = env.segmentsMeta.map((sm) => {
    if (!sm || typeof sm !== 'object' || typeof sm.triggerCount !== 'number' || !Number.isInteger(sm.triggerCount) || sm.triggerCount < -1) {
      throw new RangeError('Malformed SoA envelope: invalid segment metadata');
    }
    const seg: WaylineSegment = { startIndex: sm.startIndex, endIndex: sm.endIndex };
    if (sm.label !== undefined) seg.label = sm.label;
    if (sm.passIndex !== undefined) seg.passIndex = sm.passIndex;
    if (sm.triggerCount >= 0) seg.actionTriggers = decodeTriggers(sm.triggerCount);
    return seg;
  });

  const { elevationSampleCount: _cnt, ...restStats } = env.statsMeta;
  const stats = { ...restStats } as FlightStats;
  Object.defineProperty(stats, PACKED_ELEVATION_PROFILE_SYMBOL, { value: elevNums, enumerable: false, configurable: true });
  let cachedProfile: ElevationSample[] | null = null;
  Object.defineProperty(stats, 'elevationProfile', {
    enumerable: true, configurable: true,
    get() {
      if (cachedProfile === null) {
        cachedProfile = decodePackedElevationProfile(elevNums);
        if (elevNaNWaypointIndices?.length) {
          for (const idx of elevNaNWaypointIndices) {
            if (idx >= 0 && idx < cachedProfile.length) cachedProfile[idx]!.waypointIndex = Number.NaN;
          }
        }
      }
      return cachedProfile;
    },
    set(value: ElevationSample[]) {
      delete (stats as unknown as Record<symbol, unknown>)[PACKED_ELEVATION_PROFILE_SYMBOL];
      Object.defineProperty(stats, 'elevationProfile', { value, writable: true, enumerable: true, configurable: true });
    },
  });

  return {
    missionId, missionType, wpmlTemplateType, drone, waypoints, segments,
    ...(topActionTriggers !== undefined ? { actionTriggers: topActionTriggers } : {}),
    stats, safety, warnings,
  };
}

export function packCompileKmzResultToSoA(res: CompileKmzResult): {
  envelope: PackedCompileKmzEnvelope; transferables: Transferable[];
} {
  const b: unknown = res.kmzBytes;
  if (!ArrayBuffer.isView(b)) {
    throw new TypeError('Expected ArrayBufferView for kmzBytes.');
  }
  const tag = typedArrayToStringTagGetter ? typedArrayToStringTagGetter.call(b) : undefined;
  let buffer: ArrayBufferLike;
  let byteOffset: number;
  let byteLength: number;
  if (tag !== undefined && typedArrayBufferGetter && typedArrayByteOffsetGetter && typedArrayByteLengthGetter) {
    buffer = typedArrayBufferGetter.call(b);
    byteOffset = typedArrayByteOffsetGetter.call(b);
    byteLength = typedArrayByteLengthGetter.call(b);
  } else if (dataViewBufferGetter && dataViewByteOffsetGetter && dataViewByteLengthGetter) {
    buffer = dataViewBufferGetter.call(b as DataView);
    byteOffset = dataViewByteOffsetGetter.call(b as DataView);
    byteLength = dataViewByteLengthGetter.call(b as DataView);
  } else {
    buffer = b.buffer;
    byteOffset = b.byteOffset;
    byteLength = b.byteLength;
  }
  const bufByteLength = getArrayBufferByteLength(buffer);
  if (bufByteLength < 0 && !isSharedArrayBuffer(buffer)) {
    throw new TypeError('Cannot pack detached kmzBytes ArrayBuffer');
  }
  let kmzBytes: Uint8Array;
  let kmzBuffer: ArrayBuffer;
  if (
    tag === 'Uint8Array'
    && b instanceof Uint8Array
    && Object.getPrototypeOf(b) === Uint8Array.prototype
    && !Object.prototype.hasOwnProperty.call(b, 'buffer')
    && !Object.prototype.hasOwnProperty.call(b, 'byteOffset')
    && !Object.prototype.hasOwnProperty.call(b, 'byteLength')
    && bufByteLength >= 0
    && byteOffset === 0
    && byteLength === bufByteLength
  ) {
    kmzBytes = b;
    kmzBuffer = buffer as ArrayBuffer;
  } else {
    const view = new Uint8Array(buffer, byteOffset, byteLength);
    kmzBytes = new Uint8Array(byteLength);
    kmzBytes.set(view);
    kmzBuffer = kmzBytes.buffer as ArrayBuffer;
  }
  const { envelope: compiled, slabBuffer } = packCompiledWaylineToSoA(res.compiled);
  const { templateKml, waylinesWpml, djiCompliance } = res;
  return {
    envelope: { __owKmzSoA: 1, kmzBytes, templateKml, waylinesWpml, compiled, djiCompliance },
    transferables: [kmzBuffer, slabBuffer],
  };
}

export function unpackCompileKmzResultFromSoA(env: PackedCompileKmzEnvelope): CompileKmzResult {
  if (!env || typeof env !== 'object' || !env.compiled) {
    throw new RangeError('Malformed KMZ SoA envelope');
  }
  const compiled = unpackCompiledWaylineFromSoA(env.compiled);
  const { kmzBytes, templateKml, waylinesWpml, djiCompliance } = env;
  return { kmzBytes, templateKml, waylinesWpml, compiled, stats: compiled.stats, safety: compiled.safety, djiCompliance };
}

const hasSoAMarker = (val: unknown, key: string): boolean =>
  Boolean(val) && typeof val === 'object' && (val as Record<string, unknown>)[key] === 1;
export const isPackedCompiledWaylineEnvelope = (val: unknown): val is PackedCompiledWaylineEnvelope => hasSoAMarker(val, '__owSoA');
export const isPackedCompileKmzEnvelope = (val: unknown): val is PackedCompileKmzEnvelope => hasSoAMarker(val, '__owKmzSoA');
