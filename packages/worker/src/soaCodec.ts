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

// Bitmask layout: WP 0..7=WP_OPT_NUMS, 8..10=headingMode, 11..13=turnMode, 14..20=bools/meta
const WP = {
  hmShift: 8, tmShift: 11, enumBits: (7 << 8) | (7 << 11),
  hasGlobalSpeed: 1 << 14, valGlobalSpeed: 1 << 15, hasStraight: 1 << 16, valStraight: 1 << 17,
  hasPassIdx: 1 << 18, hasPoi: 1 << 19, hasLabel: 1 << 20, surveyMask: 0x3f | (1 << 18),
} as const;
// Action bits: 0..4=type, 5..11=ACT_OPT_NUMS, 12..13=useFocalFactor, 14..17=enums, 18=extra
const ACT = {
  typeMask: 31, numShift: 5, hasUseFocal: 1 << 12, valUseFocal: 1 << 13,
  panoShift: 14, orientedShift: 16, hasExtra: 1 << 18,
} as const;
const TRIG_TYPE_TIMING = 1 << 0;
const TRIG_HAS_PASS_INDEX = 1 << 1;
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
  actExtras: Array<Partial<WaypointAction>> | null;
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

/** Allocates or binds TypedArray views over one 8-byte-aligned ArrayBuffer slab (Float64s first). */
function bindSlab(wpCount: number, totalActions: number, totalTriggers: number, elevCount: number, existing?: ArrayBuffer) {
  const wpN = wpCount * STRIDE.wpN, actN = totalActions * STRIDE.actN, elevN = elevCount * ELEV_SAMPLE_STRIDE;
  const wpI = wpCount * STRIDE.wpI, trigI = totalTriggers * STRIDE.trigI;
  const slabBuffer = existing ?? new ArrayBuffer((wpN + actN + totalTriggers + elevN) * 8 + (wpI + totalActions + trigI) * 4);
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
  let actExtras: Array<Partial<WaypointAction>> | null = null, actCursor = 0;

  const packAction = (act: WaypointAction): void => {
    const aIdx = actCursor++;
    actIdPacker.push(aIdx, act.id);
    let af = (ACTION_ENUM.toCode[act.type] ?? 1)
      | packOptNums(act, ACT_OPT_NUMS, actNums, aIdx * STRIDE.actN, ACT.numShift)
      | packOptBool(act.useFocalFactor, ACT.hasUseFocal, ACT.valUseFocal);
    if (act.panoMode !== undefined) af |= (PANO_ENUM.toCode[act.panoMode] ?? 0) << ACT.panoShift;
    if (act.orientedPhotoMode !== undefined) af |= (ORIENTED_ENUM.toCode[act.orientedPhotoMode] ?? 0) << ACT.orientedShift;
    const extra = extractActionExtra(act);
    if (extra) { af |= ACT.hasExtra; (actExtras ??= []).push(extra); }
    actFlags[aIdx] = af;
  };

  for (let i = 0; i < wpCount; i += 1) {
    const wp = waypoints[i]!;
    const nBase = i * STRIDE.wpN, iBase = i * STRIDE.wpI;
    wpIdPacker.push(i, wp.id);
    wpNums[nBase] = wp.lng; wpNums[nBase + 1] = wp.lat; wpNums[nBase + 2] = wp.alt;

    let flags = packOptNums(wp, WP_OPT_NUMS, wpNums, nBase + 3, 0)
      | packOptBool(wp.useGlobalSpeed, WP.hasGlobalSpeed, WP.valGlobalSpeed)
      | packOptBool(wp.useStraightLine, WP.hasStraight, WP.valStraight);
    if (wp.headingMode !== undefined) flags |= (HEADING_ENUM.toCode[wp.headingMode] ?? 0) << WP.hmShift;
    if (wp.turnMode !== undefined) flags |= (TURN_ENUM.toCode[wp.turnMode] ?? 0) << WP.tmShift;
    if (wp.passIndex !== undefined) flags |= WP.hasPassIdx;
    if (wp.poiPoint !== undefined) { flags |= WP.hasPoi; (poiCoords ??= []).push(wp.poiPoint.lng, wp.poiPoint.lat, wp.poiPoint.alt); }
    if (wp.label !== undefined) { flags |= WP.hasLabel; (wpLabels ??= []).push(wp.label); }

    for (let j = 0; j < wp.actions.length; j += 1) packAction(wp.actions[j]!);
    wpInts[iBase] = wp.index; wpInts[iBase + 1] = wp.passIndex ?? 0; wpInts[iBase + 2] = flags; wpInts[iBase + 3] = actCursor;
  }

  let trigCursor = 0;
  const packTriggers = (list?: readonly SegmentActionTrigger[]): void => {
    if (!list?.length) return;
    for (let t = 0; t < list.length; t += 1) {
      const tr = list[t]!, tIdx = trigCursor++, b = tIdx * STRIDE.trigI;
      trigInts[b] = tr.startIndex; trigInts[b + 1] = tr.endIndex; trigInts[b + 2] = tr.passIndex ?? 0;
      trigInts[b + 3] = (tr.triggerType === 'multipleTiming' ? TRIG_TYPE_TIMING : 0) | (tr.passIndex !== undefined ? TRIG_HAS_PASS_INDEX : 0);
      trigParams[tIdx] = tr.triggerParam;
      packAction(tr.action);
    }
  };
  packTriggers(topTriggers);
  for (let s = 0; s < segments.length; s += 1) packTriggers(segments[s]!.actionTriggers);

  for (let e = 0; e < elevCount; e += 1) {
    const s = elevProfile[e]!, b = e * ELEV_SAMPLE_STRIDE;
    elevNums[b] = s.distanceM; elevNums[b + 1] = s.lng; elevNums[b + 2] = s.lat;
    elevNums[b + 3] = s.flightAltM; elevNums[b + 4] = s.flightEllipsoidAltM;
    elevNums[b + 5] = s.groundAltM; elevNums[b + 6] = s.aglM; elevNums[b + 7] = s.waypointIndex ?? Number.NaN;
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
      safety, warnings, wpIdSeq, wpIds, actIdSeq, actIds, poiCoords, wpLabels, actExtras,
    },
  };
}

export function decodePackedElevationProfile(elevNums: Float64Array): ElevationSample[] {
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
  const {
    waypointCount: wpCount, totalActionCount: totalActions, totalPackedTriggers: totalTriggers,
    missionId, missionType, wpmlTemplateType, drone, safety, warnings,
    wpIdSeq, wpIds, actIdSeq, actIds, poiCoords, wpLabels, actExtras,
  } = env;
  const { wpNums, actNums, trigParams, elevNums, wpInts, actFlags, trigInts } =
    bindSlab(wpCount, totalActions, totalTriggers, env.statsMeta.elevationSampleCount, env.slabBuffer);

  let poiCursor = 0, labelCursor = 0, actExtraCursor = 0, prevActEnd = 0;

  const decodeAction = (aIdx: number): WaypointAction => {
    const af = actFlags[aIdx]!;
    const act: WaypointAction = { id: decodeSeqId(actIdSeq, actIds, aIdx), type: ACTION_ENUM.list[af & ACT.typeMask]! };
    unpackOptNums(act, ACT_OPT_NUMS, actNums, aIdx * STRIDE.actN, af, ACT.numShift);
    if (af & ACT.hasUseFocal) act.useFocalFactor = Boolean(af & ACT.valUseFocal);
    const panoCode = (af >> ACT.panoShift) & 3;
    if (panoCode) act.panoMode = PANO_ENUM.list[panoCode];
    const orientedCode = (af >> ACT.orientedShift) & 3;
    if (orientedCode) act.orientedPhotoMode = ORIENTED_ENUM.list[orientedCode];
    if (af & ACT.hasExtra) {
      const ext = actExtras![actExtraCursor++]!;
      Object.assign(act, ext);
      if (ext.targetPoint) act.targetPoint = { ...ext.targetPoint };
    }
    return act;
  };

  const waypoints = new Array<Waypoint>(wpCount);
  for (let i = 0; i < wpCount; i += 1) {
    const nBase = i * STRIDE.wpN, iBase = i * STRIDE.wpI;
    const flags = wpInts[iBase + 2]!, actEnd = wpInts[iBase + 3]!;
    const actions = new Array<WaypointAction>(actEnd - prevActEnd);
    for (let j = 0; j < actions.length; j += 1) actions[j] = decodeAction(prevActEnd + j);
    prevActEnd = actEnd;

    const id = decodeSeqId(wpIdSeq, wpIds, i);
    const hmCode = (flags >> WP.hmShift) & 7, tmCode = (flags >> WP.tmShift) & 7;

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
    if (flags & WP.hasPoi) wp.poiPoint = { lng: poiCoords![poiCursor++]!, lat: poiCoords![poiCursor++]!, alt: poiCoords![poiCursor++]! };
    if (flags & WP.hasPassIdx) wp.passIndex = wpInts[iBase + 1]!;
    if (flags & WP.hasLabel) wp.label = wpLabels![labelCursor++]!;
    waypoints[i] = wp;
  }

  let trigActionSlot = prevActEnd, trigDecodeCursor = 0;
  const decodeTriggers = (count: number): SegmentActionTrigger[] =>
    Array.from({ length: count }, () => {
      const tIdx = trigDecodeCursor++, b = tIdx * STRIDE.trigI, tf = trigInts[b + 3]!;
      const tr: SegmentActionTrigger = {
        startIndex: trigInts[b]!, endIndex: trigInts[b + 1]!,
        triggerType: tf & TRIG_TYPE_TIMING ? 'multipleTiming' : 'multipleDistance',
        triggerParam: trigParams[tIdx]!, action: decodeAction(trigActionSlot++),
      };
      if (tf & TRIG_HAS_PASS_INDEX) tr.passIndex = trigInts[b + 2]!;
      return tr;
    });

  const topActionTriggers = env.topTriggerCount >= 0 ? decodeTriggers(env.topTriggerCount) : undefined;
  const segments = env.segmentsMeta.map((sm) => {
    const seg: WaylineSegment = { startIndex: sm.startIndex, endIndex: sm.endIndex };
    if (sm.label !== undefined) seg.label = sm.label;
    if (sm.passIndex !== undefined) seg.passIndex = sm.passIndex;
    if (sm.triggerCount >= 0) seg.actionTriggers = decodeTriggers(sm.triggerCount);
    return seg;
  });

  const { elevationSampleCount: _cnt, ...restStats } = env.statsMeta;
  const stats = { ...restStats } as FlightStats;
  Object.defineProperty(stats, PACKED_ELEVATION_PROFILE_SYMBOL, { value: elevNums, enumerable: false, configurable: true });
  const setElev = (value: ElevationSample[]) =>
    Object.defineProperty(stats, 'elevationProfile', { value, writable: true, enumerable: true, configurable: true });
  Object.defineProperty(stats, 'elevationProfile', {
    enumerable: true, configurable: true,
    get() { const d = decodePackedElevationProfile(elevNums); setElev(d); return d; },
    set: setElev,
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
  const b = res.kmzBytes;
  const kmzBytes = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : new Uint8Array(b);
  const { envelope: compiled, slabBuffer } = packCompiledWaylineToSoA(res.compiled);
  const { templateKml, waylinesWpml, djiCompliance } = res;
  return {
    envelope: { __owKmzSoA: 1, kmzBytes, templateKml, waylinesWpml, compiled, djiCompliance },
    transferables: [kmzBytes.buffer, slabBuffer],
  };
}

export function unpackCompileKmzResultFromSoA(env: PackedCompileKmzEnvelope): CompileKmzResult {
  const compiled = unpackCompiledWaylineFromSoA(env.compiled);
  const { kmzBytes, templateKml, waylinesWpml, djiCompliance } = env;
  return { kmzBytes, templateKml, waylinesWpml, compiled, stats: compiled.stats, safety: compiled.safety, djiCompliance };
}

const hasSoAMarker = (val: unknown, key: string): boolean =>
  Boolean(val) && typeof val === 'object' && (val as Record<string, unknown>)[key] === 1;
export const isPackedCompiledWaylineEnvelope = (val: unknown): val is PackedCompiledWaylineEnvelope => hasSoAMarker(val, '__owSoA');
export const isPackedCompileKmzEnvelope = (val: unknown): val is PackedCompileKmzEnvelope => hasSoAMarker(val, '__owKmzSoA');
