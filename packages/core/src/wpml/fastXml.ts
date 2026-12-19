/**
 * Single-pass W3C XML 1.0 + DJI WPML 1.0.6 streaming validator and structured
 * extractor operating directly on UTF-8 `Uint8Array` bytes.
 */

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
export const MAX_XML_NESTING_DEPTH = 256;

const isAsciiXmlWsCode = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Trims ONLY W3C XML 1.0 ASCII whitespace (SP, HTAB, LF, CR); preserves non-ASCII whitespace & U+FEFF. */
export function trimAsciiXmlWs(str: string): string {
  const len = str.length;
  let start = 0, end = len;
  while (start < end && isAsciiXmlWsCode(str.charCodeAt(start))) start++;
  while (end > start && isAsciiXmlWsCode(str.charCodeAt(end - 1))) end--;
  return start === 0 && end === len ? str : str.slice(start, end);
}

const FAST_SUSPECT_XML10_CHAR_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/;

export const ILLEGAL_XML10_CHAR_TEST_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function hasIllegalXml10Chars(str: string): boolean {
  return FAST_SUSPECT_XML10_CHAR_RE.test(str) && ILLEGAL_XML10_CHAR_TEST_RE.test(str);
}

const C0_ILLEGAL_TABLE = new Uint8Array(32);
for (let i = 0; i < 32; i++) if (i !== 0x09 && i !== 0x0a && i !== 0x0d) C0_ILLEGAL_TABLE[i] = 1;

function hasIllegalC0Word(w: number): boolean {
  if (((w - 0x20202020) & 0x80808080) === 0) return false;
  const b0 = w & 0xff, b1 = (w >>> 8) & 0xff, b2 = (w >>> 16) & 0xff, b3 = w >>> 24;
  return Boolean(
    (b0 < 32 && C0_ILLEGAL_TABLE[b0]) || (b1 < 32 && C0_ILLEGAL_TABLE[b1]) ||
    (b2 < 32 && C0_ILLEGAL_TABLE[b2]) || (b3 < 32 && C0_ILLEGAL_TABLE[b3]),
  );
}

function validateUtf8Range(buf: Uint8Array, start: number, end: number, len: number): number {
  let i = start;
  while (i < end) {
    const b0 = buf[i];
    if (b0 < 0x80) {
      if (b0 < 0x20 && C0_ILLEGAL_TABLE[b0]) return -1;
      i++;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (buf[i + 1] & 0xc0) !== 0x80) return -1;
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return -1;
      const b1 = buf[i + 1], b2 = buf[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return -1;
      if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) return -1;
      if (b0 === 0xef && b1 === 0xbf && (b2 === 0xbe || b2 === 0xbf)) return -1;
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return -1;
      const b1 = buf[i + 1], b2 = buf[i + 2], b3 = buf[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
      if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 >= 0x90)) return -1;
      i += 4;
    } else {
      return -1;
    }
  }
  return i;
}

/** 16-byte SWAR `Uint32Array` W3C XML 1.0 §2.2 + RFC 3629 UTF-8 byte validator (~5 GB/s, zero allocations). */
export function hasIllegalXml10Utf8Bytes(buf: Uint8Array): boolean {
  const len = buf.length;
  let byteIdx = 0;
  if ((buf.byteOffset & 3) === 0 && len >= 16) {
    const u32Len = len >>> 2;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, u32Len);
    let wIdx = 0;
    const wLim = u32Len - 3;
    const wLimBytes = wLim << 2;
    while (wIdx < wLim) {
      const w0 = u32[wIdx], w1 = u32[wIdx + 1], w2 = u32[wIdx + 2], w3 = u32[wIdx + 3];
      if (((w0 | w1 | w2 | w3) & 0x80808080) === 0) {
        const lo = ((w0 - 0x20202020) | (w1 - 0x20202020) | (w2 - 0x20202020) | (w3 - 0x20202020)) & 0x80808080;
        if (lo !== 0 && (hasIllegalC0Word(w0) || hasIllegalC0Word(w1) || hasIllegalC0Word(w2) || hasIllegalC0Word(w3))) return true;
        wIdx += 4;
      } else {
        let cur = validateUtf8Range(buf, wIdx << 2, (wIdx + 4) << 2, len);
        if (cur === -1) return true;
        while (cur < wLimBytes && (cur & 15) !== 0) {
          cur = validateUtf8Range(buf, cur, Math.min(len, (cur + 15) & ~15), len);
          if (cur === -1) return true;
        }
        if (cur >= wLimBytes) { byteIdx = cur; return validateUtf8Range(buf, byteIdx, len, len) === -1; }
        wIdx = cur >>> 2;
      }
    }
    byteIdx = wIdx << 2;
  }
  return validateUtf8Range(buf, byteIdx, len, len) === -1;
}

export const FREE_TEXT_STRING_TAGS = new Set([
  'name', 'description', 'wpml:author', 'wpml:fileSuffix', 'wpml:directoryName',
  'wpml:actionUUID', 'wpml:orientedFilePath', 'wpml:orientedFileMD5',
  'wpml:payloadLensIndex', 'wpml:imageFormat', 'wpml:targetDetectionTypes', 'value',
]);

export const QUICK_NON_FINITE_SUBSTR_RE = /nan|infinity/i;
const NON_FINITE_TOKEN_RE = /(?:^|[ \t\r\n,])(?:NaN|[+-]?Infinity)(?=$|[ \t\r\n,])/i;

export function hasNonFiniteLeafTokenFallback(xml: string): boolean {
  if (
    !QUICK_NON_FINITE_SUBSTR_RE.test(xml) &&
    !xml.includes('&') && !xml.includes('<![CDATA[') &&
    !xml.includes('<!--') && !xml.includes('<?')
  ) return false;
  const cleaned = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, (m) =>
    m.startsWith('<![CDATA[') ? m : '',
  );
  const leafTagRe = /<([A-Za-z_][\w:.-]*)(?:[ \t\r\n](?:[^>"']|"[^"]*"|'[^']*')*)?>((?:<!\[CDATA\[[\s\S]*?\]\]>|[^<])+)<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = leafTagRe.exec(cleaned)) !== null) {
    if (FREE_TEXT_STRING_TAGS.has(m[1])) continue;
    const raw = m[2];
    const text = raw.includes('<![CDATA[')
      ? raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g, (_, cd: string | undefined, txt: string | undefined) =>
        cd !== undefined ? cd : decodeXmlEntities(txt ?? ''))
      : decodeXmlEntities(raw);
    if (NON_FINITE_TOKEN_RE.test(text)) return true;
  }
  return false;
}

type OptStr<K extends string> = Partial<Record<K, string>>;

export interface ParsedWpmlAction extends OptStr<
  | 'func' | 'actionUUID' | 'gimbalPitchRotateEnable' | 'gimbalPitchRotateAngle'
  | 'gimbalYawRotateEnable' | 'gimbalYawRotateAngle' | 'gimbalRollRotateEnable'
  | 'gimbalRollRotateAngle' | 'aircraftHeading' | 'focalLength' | 'isUseFocalFactor'
  | 'hoverTime' | 'fileSuffix' | 'directoryName' | 'payloadLensIndex'
  | 'panoShotSubMode' | 'orientedPhotoMode' | 'orientedFileMD5'
> {}

export interface ParsedWpmlActionGroup extends OptStr<
  'actionGroupId' | 'actionGroupStartIndex' | 'actionGroupEndIndex' | 'actionTriggerType' | 'actionTriggerParam'
> {
  actions: ParsedWpmlAction[];
}

export interface ParsedWpmlPlacemark extends OptStr<
  | 'index' | 'pointCoordinates' | 'polygonCoordinates' | 'lineStringCoordinates'
  | 'executeHeight' | 'height' | 'ellipsoidHeight' | 'waypointSpeed'
  | 'useGlobalSpeed' | 'useStraightLine' | 'turnMode' | 'turnDampingDist'
  | 'headingMode' | 'headingAngle' | 'poiPoint' | 'gimbalPitchAngle'
  | 'gimbalYawAngle' | 'gimbalPitchAngleDirect'
> {
  hasGimbalHeadingParam: boolean;
  actionGroups: ParsedWpmlActionGroup[];
}

export interface ParsedWpmlFolder extends OptStr<
  | 'templateType' | 'templateId' | 'executeHeightMode' | 'autoFlightSpeed' | 'facadeWaylineEnable'
  | 'globalHeight' | 'globalWaypointTurnMode' | 'gimbalPitchMode' | 'coordHeightMode'
  | 'globalShootHeight' | 'orthoCameraOverlapH' | 'orthoCameraOverlapW' | 'direction'
  | 'margin' | 'elevationOptimizeEnable' | 'inclinedGimbalPitch' | 'inclinedFlightSpeed'
  | 'shootType' | 'leftExtend' | 'rightExtend' | 'cuttingDistance'
  | 'includeCenterEnable' | 'standoffDistance' | 'bottomHeight' | 'topHeight'
  | 'inclinationAngle' | 'radius' | 'targetDetectionTypes'
> {
  hasExtendedData: boolean;
  placemarks: ParsedWpmlPlacemark[];
  folderActionGroups: ParsedWpmlActionGroup[];
}

export interface ParsedWpmlMissionConfig extends OptStr<
  | 'flyToWaylineMode' | 'finishAction' | 'exitOnRCLost' | 'executeRCLostAction'
  | 'takeOffSecurityHeight' | 'globalTransitionalSpeed' | 'globalRTHHeight'
  | 'takeOffRefPoint' | 'droneEnumValue' | 'droneSubEnumValue'
  | 'payloadEnumValue' | 'payloadSubEnumValue' | 'payloadPositionIndex'
> {}

interface WpmlDocBase {
  rootTag: string;
  kmlXmlns?: string;
  kmlXmlnsWpml?: string;
  hasDocument: boolean;
  hasInvalidNesting?: boolean;
  missionConfig: ParsedWpmlMissionConfig;
}

export interface ParsedWpmlRoot extends WpmlDocBase {
  hasExtendedData: boolean;
  extendedMissionJson?: string;
  name?: string;
  author?: string;
  createTime?: string;
  updateTime?: string;
  folders: ParsedWpmlFolder[];
}

type ScanParseResult<TDoc> =
  | { ok: true; doc: TDoc; hasNonFiniteNumericLeaf: boolean }
  | { ok: false; error: string; hasNonFiniteNumericLeaf: boolean };

export type WpmlWellFormedResult =
  | { ok: true; hasKmlDocument: boolean; extendedMissionJson?: string }
  | { ok: false; error: string };

export type WpmlParseResult = ScanParseResult<ParsedWpmlRoot>;

export const COMP_TURN_OTHER = 0, COMP_TURN_STOP_DISCONT = 1, COMP_TURN_STOP_CONT = 2, COMP_TURN_PASS_CONT = 3, COMP_TURN_COORD = 4;
export const COMP_HEAD_NONE = 0, COMP_HEAD_TOWARD_POI = 1, COMP_HEAD_TOWARDS_POI = 2, COMP_HEAD_VALID = 3, COMP_HEAD_INVALID = 4;
export const COMP_TRIG_EMPTY = 0, COMP_TRIG_REACH = 1, COMP_TRIG_BETWEEN = 2, COMP_TRIG_MULT_DIST = 3, COMP_TRIG_MULT_TIME = 4, COMP_TRIG_OTHER = 5;
export const COMP_ACT_OTHER = 0, COMP_ACT_GIMBAL_ROTATE = 1, COMP_ACT_GIMBAL_EVENLY = 2, COMP_ACT_ORIENTED_SHOOT = 3, COMP_ACT_ACCURATE_SHOOT = 4, COMP_ACT_ZOOM = 5, COMP_ACT_OTHER_VALID = 6;

type CompF64Field =
  | 'wpIndexVals' | 'wpLngs' | 'wpLats' | 'wpExecHeights' | 'wpSpeeds' | 'wpDampings'
  | 'wpGimbalPitch' | 'wpGimbalYaw' | 'agIds' | 'agStartIdx' | 'agEndIdx'
  | 'agTriggerParam' | 'actPitchAng' | 'actYawAng' | 'actFocalVals';

type CompI32Field =
  | 'wpIndexStarts' | 'wpIndexEnds' | 'wpSpeedStarts' | 'wpSpeedEnds'
  | 'wpTurnStarts' | 'wpTurnEnds' | 'wpHeadStarts' | 'wpHeadEnds' | 'wpPoiStarts' | 'wpPoiEnds'
  | 'pmAgOrder' | 'agWpIdx' | 'agIdStarts' | 'agIdEnds'
  | 'agTriggerStarts' | 'agTriggerEnds' | 'agActStart' | 'agActCount'
  | 'actFuncStarts' | 'actFuncEnds' | 'actFocalStarts' | 'actFocalEnds' | 'actMd5Starts' | 'actMd5Ends';

type CompU8Field =
  | 'wpCoordValid' | 'wpTurnModes' | 'wpHeadingPoi' | 'wpPoiValid' | 'wpHasGimbalHeading'
  | 'agTriggerCode' | 'actFuncCode' | 'actPitchEn' | 'actYawEn'
  | 'actUseFactor' | 'actMd5ZeroOrEmpty';

export interface ComplianceWaylinesFolder
  extends Record<CompF64Field, Float64Array>,
    Record<CompI32Field, Int32Array>,
    Record<CompU8Field, Uint8Array> {
  templateId?: string;
  waylineId?: string;
  executeHeightMode?: string;
  autoFlightSpeed?: string;
  pmCount: number;
  agCount: number;
  pmAgCount: number;
  folderAgOrder: number[];
  actCount: number;
  decodedOverrides: string[] | null;
  extraGimbalChecks: Array<readonly [number, number, boolean, number]> | null;
}

export interface ComplianceWaylinesDoc extends WpmlDocBase {
  folders: ComplianceWaylinesFolder[];
}

export type WpmlComplianceParseResult = ScanParseResult<ComplianceWaylinesDoc>;

// Byte tables (BYTE_FLAGS: bit 0 NameChar, bit 1 QNameStart, bit 2 ':', bit 3 whitespace; ASCII-only in fast tables)
const BYTE_FLAGS = new Uint8Array(256);
const QNAME_START = new Uint8Array(256);
const QNAME_NO_COLON = new Uint8Array(256);
for (const ws of [9, 10, 13, 32]) BYTE_FLAGS[ws] = 8;
for (const [lo, hi, isStart] of [
  [65, 90, 1], [97, 122, 1], [95, 95, 1], [48, 57, 0], [45, 46, 0],
] as const) {
  for (let c = lo; c <= hi; c++) {
    BYTE_FLAGS[c] = isStart ? 3 : 1;
    if (isStart) QNAME_START[c] = 1;
    QNAME_NO_COLON[c] = 1;
  }
}
BYTE_FLAGS[58] = 5;

const SMALL_INT_STRINGS: string[] = Array.from({ length: 10000 }, (_, i) => String(i));
const INTERNED_ENUMS_BY_LEN: Array<Array<{ bytes: Uint8Array; str: string }> | undefined> = [];
for (const s of [
  '0.00', '1.00', '1.20', 'wide', 'zoom', 'ir', 'time', 'safely', 'goHome', 'goBack',
  'manual', 'hover', 'WGS84', 'EGM96', 'waypoint', 'mapping2d', 'mapping3d', 'takePhoto',
  'towardPOI', 'reachPoint', 'gimbalRotate', 'mappingStrip', 'followWayline', 'coordinateTurn',
  'multipleTiming', 'smoothTransition', 'multipleDistance', 'executeLostAction',
  'relativeToStartPoint', 'betweenAdjacentPoints', 'realTimeFollowSurface',
  'toPointAndPassWithContinuityCurvature', 'toPointAndStopWithContinuityCurvature',
  'toPointAndStopWithDiscontinuityCurvature', '00000000000000000000000000000000',
]) {
  const b = utf8Encoder.encode(s);
  (INTERNED_ENUMS_BY_LEN[b.length] ??= []).push({ bytes: b, str: s });
}

function asciiFromBytesFast(buf: Uint8Array, s: number, len: number): string {
  switch (len) {
    case 1: return String.fromCharCode(buf[s]);
    case 2: return String.fromCharCode(buf[s], buf[s + 1]);
    case 3: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2]);
    case 4: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2], buf[s + 3]);
    case 5: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2], buf[s + 3], buf[s + 4]);
    case 6: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2], buf[s + 3], buf[s + 4], buf[s + 5]);
    case 7: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2], buf[s + 3], buf[s + 4], buf[s + 5], buf[s + 6]);
    case 8: return String.fromCharCode(buf[s], buf[s + 1], buf[s + 2], buf[s + 3], buf[s + 4], buf[s + 5], buf[s + 6], buf[s + 7]);
    default: {
      let out = '', i = s;
      const end = s + len;
      while (i + 8 <= end) {
        out += String.fromCharCode(buf[i], buf[i + 1], buf[i + 2], buf[i + 3], buf[i + 4], buf[i + 5], buf[i + 6], buf[i + 7]);
        i += 8;
      }
      return i < end ? out + asciiFromBytesFast(buf, i, end - i) : out;
    }
  }
}

function decodeTrimmedLeafBytes(buf: Uint8Array, start: number, end: number): string {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  const len = end - start;
  if (len <= 0) return '';

  if (len <= 4) {
    const b0 = buf[start];
    if (b0 >= 48 && b0 <= 57) {
      if (len === 1) return SMALL_INT_STRINGS[b0 - 48];
      if (b0 !== 48) {
        let val = b0 - 48, allDigits = true;
        for (let i = 1; i < len; i++) {
          const d = buf[start + i];
          if (d < 48 || d > 57) { allDigits = false; break; }
          val = val * 10 + (d - 48);
        }
        if (allDigits) return SMALL_INT_STRINGS[val];
      }
    }
  }

  if (len < INTERNED_ENUMS_BY_LEN.length) {
    const bucket = INTERNED_ENUMS_BY_LEN[len];
    if (bucket !== undefined) {
      const first = buf[start], last = buf[end - 1];
      outer: for (let i = 0; i < bucket.length; i++) {
        const cb = bucket[i].bytes;
        if (cb[0] !== first || cb[len - 1] !== last) continue;
        for (let k = 1; k < len - 1; k++) if (cb[k] !== buf[start + k]) continue outer;
        return bucket[i].str;
      }
    }
  }

  if (len <= 48) {
    let ascii = true;
    for (let i = start; i < end; i++) if (buf[i] >= 0x80) { ascii = false; break; }
    if (ascii) return asciiFromBytesFast(buf, start, len);
  }
  return utf8Decoder.decode(buf.subarray(start, end));
}

function decodeLeafValue(buf: Uint8Array, s: number, e: number, flags: number, vBuf: string | null): string {
  if (vBuf !== null) {
    const tail = utf8Decoder.decode(buf.subarray(s, e));
    return trimAsciiXmlWs(vBuf + ((flags & 2) !== 0 ? decodeXmlEntities(tail) : tail));
  }
  return (flags & 2) !== 0
    ? trimAsciiXmlWs(decodeXmlEntities(decodeTrimmedLeafBytes(buf, s, e)))
    : decodeTrimmedLeafBytes(buf, s, e);
}

const isAllXmlWhitespaceBytes = (buf: Uint8Array, start: number, end: number): boolean => {
  for (let i = start; i < end; i++) if ((BYTE_FLAGS[buf[i]] & 8) === 0) return false;
  return true;
};

const skipWs = (buf: Uint8Array, cur: number, len: number): number => {
  while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
  return cur;
};

function isXml10NonAsciiNameCp(cp: number, isStart: boolean): boolean {
  if (
    (cp >= 0xc0 && cp <= 0xd6) || (cp >= 0xd8 && cp <= 0xf6) || (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) || (cp >= 0x37f && cp <= 0x1fff) || cp === 0x200c || cp === 0x200d ||
    (cp >= 0x2070 && cp <= 0x218f) || (cp >= 0x2c00 && cp <= 0x2fef) || (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) || (cp >= 0xfdf0 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0xeffff)
  ) return true;
  return !isStart && (cp === 0xb7 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x203f || cp === 0x2040);
}

function scanNonAsciiNameChar(buf: Uint8Array, i: number, limit: number, isStart: boolean): number {
  const b0 = buf[i];
  let cp: number, next: number;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (i + 1 >= limit || (buf[i + 1] & 0xc0) !== 0x80) return -1;
    cp = ((b0 & 0x1f) << 6) | (buf[i + 1] & 0x3f);
    next = i + 2;
  } else if (b0 >= 0xe0 && b0 <= 0xef) {
    if (i + 2 >= limit) return -1;
    const b1 = buf[i + 1], b2 = buf[i + 2];
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return -1;
    if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) return -1;
    cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    next = i + 3;
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (i + 3 >= limit) return -1;
    const b1 = buf[i + 1], b2 = buf[i + 2], b3 = buf[i + 3];
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
    if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 >= 0x90)) return -1;
    cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    next = i + 4;
  } else {
    return -1;
  }
  return isXml10NonAsciiNameCp(cp, isStart) ? next : -1;
}

function scanQNameSegment(buf: Uint8Array, i: number, limit: number): number {
  for (;;) {
    while (
      i + 4 <= limit &&
      (QNAME_NO_COLON[buf[i]] & QNAME_NO_COLON[buf[i + 1]] & QNAME_NO_COLON[buf[i + 2]] & QNAME_NO_COLON[buf[i + 3]]) !== 0
    ) i += 4;
    while (i < limit && QNAME_NO_COLON[buf[i]] !== 0) i++;
    if (i < limit && buf[i] >= 0x80) {
      const next = scanNonAsciiNameChar(buf, i, limit, false);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    return i;
  }
}

function scanNcNameBytes(buf: Uint8Array, start: number, limit: number): number {
  if (start >= limit) return -1;
  const c0 = buf[start];
  let i: number;
  if (c0 < 0x80) {
    if (QNAME_START[c0] === 0) return -1;
    i = start + 1;
  } else {
    i = scanNonAsciiNameChar(buf, start, limit, true);
    if (i === -1) return -1;
  }
  return scanQNameSegment(buf, i, limit);
}

function scanXmlQNameBytes(buf: Uint8Array, start: number, limit: number): number {
  let i = scanNcNameBytes(buf, start, limit);
  if (i === -1) return -1;
  if (i < limit && buf[i] === 58) {
    i = scanNcNameBytes(buf, i + 1, limit);
    if (i === -1 || (i < limit && buf[i] === 58)) return -1;
  }
  return i;
}

function matchLitBytes(buf: Uint8Array, start: number, len: number, lit: string): boolean {
  if (len !== lit.length) return false;
  for (let i = 0; i < len; i++) if (buf[start + i] !== lit.charCodeAt(i)) return false;
  return true;
}

function bytesEqualFast(buf: Uint8Array, a: number, b: number, len: number): boolean {
  let k = 0;
  while (
    k + 4 <= len &&
    ((buf[a + k] ^ buf[b + k]) | (buf[a + k + 1] ^ buf[b + k + 1]) |
      (buf[a + k + 2] ^ buf[b + k + 2]) | (buf[a + k + 3] ^ buf[b + k + 3])) === 0
  ) k += 4;
  while (k < len) { if (buf[a + k] !== buf[b + k]) return false; k++; }
  return true;
}

/** 4x8-byte unrolled short-hop `<` scan with SIMD `indexOf` fallback for >32B spans. */
function findNextLtByte(buf: Uint8Array, pos: number, len: number): number {
  let p = pos;
  const fastLim = pos + 32 <= len ? pos + 32 : len - 7;
  while (p < fastLim) {
    if (buf[p] === 60) return p;
    if (buf[p + 1] === 60) return p + 1;
    if (buf[p + 2] === 60) return p + 2;
    if (buf[p + 3] === 60) return p + 3;
    if (buf[p + 4] === 60) return p + 4;
    if (buf[p + 5] === 60) return p + 5;
    if (buf[p + 6] === 60) return p + 6;
    if (buf[p + 7] === 60) return p + 7;
    p += 8;
  }
  if (pos + 32 >= len) {
    while (p < len) { if (buf[p] === 60) return p; p++; }
    return -1;
  }
  return buf.indexOf(60, p);
}

function findTwoByteSeq(buf: Uint8Array, from: number, b0: number, b1: number): number {
  let idx = buf.indexOf(b0, from);
  while (idx !== -1 && idx + 1 < buf.length) {
    if (buf[idx + 1] === b1) return idx;
    idx = buf.indexOf(b0, idx + 1);
  }
  return -1;
}

function findCdataCloseBytes(buf: Uint8Array, from: number): number {
  if (from + 2 >= buf.length) return -1;
  let idx = buf.indexOf(62, from + 2);
  while (idx !== -1) {
    if (buf[idx - 1] === 93 && buf[idx - 2] === 93) return idx - 2;
    idx = buf.indexOf(62, idx + 1);
  }
  return -1;
}

// bit 0: '&', bit 1: ']', bit 2: 'n'/'N' (present in NaN/Infinity)
const CHAR_DATA_FLAGS = new Uint8Array(256);
CHAR_DATA_FLAGS[38] = 1; CHAR_DATA_FLAGS[93] = 2; CHAR_DATA_FLAGS[78] = 4; CHAR_DATA_FLAGS[110] = 4;
let lastCharDataErr = '';

const hasCdataCloseAt = (buf: Uint8Array, k: number, end: number): boolean =>
  buf[k] === 93 && k + 2 < end && buf[k + 1] === 93 && buf[k + 2] === 62;

function scanCharDataSpanBytes(buf: Uint8Array, start: number, end: number): number {
  let acc = 0, i = start;
  while (i + 4 <= end) {
    const f = CHAR_DATA_FLAGS[buf[i]] | CHAR_DATA_FLAGS[buf[i + 1]] | CHAR_DATA_FLAGS[buf[i + 2]] | CHAR_DATA_FLAGS[buf[i + 3]];
    if (f !== 0) {
      acc |= f;
      if ((f & 2) !== 0) {
        for (let k = i; k < i + 4; k++) {
          if (hasCdataCloseAt(buf, k, end)) { lastCharDataErr = 'Unescaped "]]>" sequence in character data'; return -1; }
        }
      }
    }
    i += 4;
  }
  while (i < end) {
    const f = CHAR_DATA_FLAGS[buf[i]];
    if (f !== 0) {
      acc |= f;
      if ((f & 2) !== 0 && hasCdataCloseAt(buf, i, end)) { lastCharDataErr = 'Unescaped "]]>" sequence in character data'; return -1; }
    }
    i++;
  }
  if ((acc & 1) !== 0) {
    const entErr = validateEntitiesInBytes(buf, start, end);
    if (entErr !== null) { lastCharDataErr = entErr; return -1; }
  }
  return ((acc & 1) << 1) | (acc & 4);
}

function matchAsciiLower(buf: Uint8Array, start: number, lit: string): boolean {
  for (let i = 0; i < lit.length; i++) if ((buf[start + i] | 32) !== lit.charCodeAt(i)) return false;
  return true;
}

/** Zero-alloc exact matcher for `(?:^|[ \t\r\n,])(?:NaN|[+-]?Infinity)(?=$|[ \t\r\n,])/i`. */
function hasNonFiniteTokenInBytes(buf: Uint8Array, start: number, end: number): boolean {
  let i = start;
  while (i < end) {
    while (i < end && ((BYTE_FLAGS[buf[i]] & 8) !== 0 || buf[i] === 44)) i++;
    const tokStart = i;
    while (i < end && (BYTE_FLAGS[buf[i]] & 8) === 0 && buf[i] !== 44) i++;
    const tokLen = i - tokStart;
    if (tokLen === 3 && matchAsciiLower(buf, tokStart, 'nan')) return true;
    if (tokLen === 8 || tokLen === 9) {
      let p = tokStart;
      if (tokLen === 9) { if (buf[p] !== 43 && buf[p] !== 45) continue; p++; }
      if (matchAsciiLower(buf, p, 'infinity')) return true;
    }
  }
  return false;
}

const isLegalXml10Cp = (cp: number): boolean =>
  cp === 0x9 || cp === 0xa || cp === 0xd ||
  (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) ||
  (cp >= 0x10000 && cp <= 0x10ffff);

function validateEntitiesInBytes(buf: Uint8Array, start: number, end: number): string | null {
  let idx = buf.indexOf(38, start);
  while (idx !== -1 && idx < end) {
    const semi = buf.indexOf(59, idx + 1);
    if (semi === -1 || semi >= end || semi === idx + 1) return 'Unescaped "&" or unclosed entity reference';
    if (buf[idx + 1] === 35) {
      const isHex = buf[idx + 2] === 120;
      const digStart = idx + (isHex ? 3 : 2);
      if (semi === digStart) return isHex ? 'Empty hex character reference' : 'Empty decimal character reference';
      let cp = 0;
      const base = isHex ? 16 : 10;
      for (let k = digStart; k < semi; k++) {
        const d = buf[k];
        const v = d >= 48 && d <= 57 ? d - 48 : isHex && d >= 65 && d <= 70 ? d - 55 : isHex && d >= 97 && d <= 102 ? d - 87 : -1;
        if (v === -1) return isHex ? 'Invalid hex digit in character reference' : 'Invalid digit in decimal character reference';
        if ((cp = cp * base + v) > 0x10ffff) return 'Character reference out of Unicode range';
      }
      if (!isLegalXml10Cp(cp)) return `Illegal XML 1.0 character reference &#${cp};`;
    } else {
      const elen = semi - (idx + 1);
      const ok =
        (elen === 2 && (matchLitBytes(buf, idx + 1, 2, 'lt') || matchLitBytes(buf, idx + 1, 2, 'gt'))) ||
        (elen === 3 && matchLitBytes(buf, idx + 1, 3, 'amp')) ||
        (elen === 4 && (matchLitBytes(buf, idx + 1, 4, 'quot') || matchLitBytes(buf, idx + 1, 4, 'apos')));
      if (!ok) return `Unknown XML entity "&${utf8Decoder.decode(buf.subarray(idx + 1, semi))};"`;
    }
    idx = buf.indexOf(38, semi + 1);
  }
  return null;
}

const NAMED_XML_ENTITIES: Record<string, string> = Object.assign(Object.create(null), { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });

export function decodeXmlEntities(str: string): string {
  let amp = str.indexOf('&');
  if (amp === -1) return str;
  let out = '', last = 0;
  while (amp !== -1) {
    out += str.slice(last, amp);
    const semi = str.indexOf(';', amp + 1);
    if (semi === -1) return out + str.slice(amp);
    const nextAmp = str.indexOf('&', amp + 1);
    if (nextAmp !== -1 && nextAmp < semi) {
      out += str.slice(amp, nextAmp);
      last = nextAmp;
      amp = nextAmp;
      continue;
    }
    if (str.charCodeAt(amp + 1) === 35) {
      const isHex = str.charCodeAt(amp + 2) === 120;
      const digStart = amp + (isHex ? 3 : 2);
      let cp = 0, valid = digStart < semi;
      const base = isHex ? 16 : 10;
      for (let k = digStart; valid && k < semi; k++) {
        const d = str.charCodeAt(k);
        const v = d >= 48 && d <= 57 ? d - 48 : isHex && d >= 65 && d <= 70 ? d - 55 : isHex && d >= 97 && d <= 102 ? d - 87 : -1;
        if (v === -1 || (cp = cp * base + v) > 0x10ffff) valid = false;
      }
      out += valid && isLegalXml10Cp(cp) ? String.fromCodePoint(cp) : str.slice(amp, semi + 1);
    } else {
      const name = str.slice(amp + 1, semi);
      out += NAMED_XML_ENTITIES[name] ?? `&${name};`;
    }
    last = semi + 1;
    amp = str.indexOf('&', last);
  }
  return last < str.length ? out + str.slice(last) : out;
}

const POW10_TABLE = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10];
export const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseStrictDecimal(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = trimAsciiXmlWs(raw);
  if (!s || !STRICT_DECIMAL_RE.test(s)) return null;
  const n = +s;
  return Number.isFinite(n) ? n : null;
}

/** Strict XML 1.0 unsigned decimal integer parser: ASCII digits `'0'..'9'` only after XML 1.0 WS trim. */
export function parseStrictUnsignedInt(raw: string | undefined): number | null {
  if (!raw) return null;
  let start = 0, end = raw.length;
  while (start < end && isAsciiXmlWsCode(raw.charCodeAt(start))) start++;
  while (end > start && isAsciiXmlWsCode(raw.charCodeAt(end - 1))) end--;
  if (start >= end) return null;
  let val = 0;
  for (let i = start; i < end; i++) {
    const c = raw.charCodeAt(i);
    if (c < 48 || c > 57) return null;
    val = val * 10 + (c - 48);
    if (!Number.isSafeInteger(val)) return null;
  }
  return val;
}

/** Zero-allocation strict unsigned decimal integer byte parser returning `NaN` on any invalid token. */
export function parseStrictUnsignedIntBytes(buf: Uint8Array, start: number, end: number): number {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  if (start >= end) return NaN;
  let val = 0;
  for (let i = start; i < end; i++) {
    const c = buf[i];
    if (c < 48 || c > 57) return NaN;
    val = val * 10 + (c - 48);
    if (!Number.isSafeInteger(val)) return NaN;
  }
  return val;
}

function parseStrictNumberFallback(buf: Uint8Array, start: number, end: number): number {
  const s = decodeTrimmedLeafBytes(buf, start, end);
  if (!STRICT_DECIMAL_RE.test(s)) return NaN;
  const n = +s;
  return Number.isFinite(n) ? n : NaN;
}

/** Zero-allocation IEEE-754 strict XML decimal/scientific ASCII byte float parser. */
export function parseStrictNumberBytes(buf: Uint8Array, start: number, end: number): number {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  if (end <= start) return NaN;
  let i = start, neg = false;
  if (buf[i] === 45) { neg = true; i++; }
  else if (buf[i] === 43) i++;
  if (i >= end) return NaN;

  let mantissa = 0, digits = 0, fracDigits = 0, seenDot = false;
  while (i < end) {
    const c = buf[i++];
    if (c >= 48 && c <= 57) {
      if (++digits > 14) return parseStrictNumberFallback(buf, start, end);
      mantissa = mantissa * 10 + (c - 48);
      if (seenDot) fracDigits++;
    } else if (c === 46 && !seenDot) {
      seenDot = true;
    } else if (c === 101 || c === 69) {
      return parseStrictNumberFallback(buf, start, end);
    } else {
      return NaN;
    }
  }
  if (digits === 0) return NaN;
  if (fracDigits > 10) return parseStrictNumberFallback(buf, start, end);
  const val = fracDigits === 0 ? mantissa : mantissa / POW10_TABLE[fracDigits];
  return neg ? -val : val;
}

function findByteInRange(buf: Uint8Array, byte: number, start: number, end: number): number {
  for (let i = start; i < end; i++) if (buf[i] === byte) return i;
  return -1;
}

function isValidLngLat(lng: number, lat: number): boolean {
  return Number.isFinite(lng) && Number.isFinite(lat) && lng >= -180 && lng <= 180 && lat >= -90 && lat <= 90;
}

/** Parses `a,b[,...]` into `out[0..1]`; returns index of 2nd comma (-1 if absent) or -2 on syntax failure. */
function parseCommaPair(buf: Uint8Array, start: number, end: number, out: Float64Array, forbidCommaWs = false): number {
  const c1 = findByteInRange(buf, 44, start, end);
  if (c1 === -1) return -2;
  if (
    forbidCommaWs &&
    (c1 <= start || c1 + 1 >= end || (BYTE_FLAGS[buf[c1 - 1]] & 8) !== 0 || (BYTE_FLAGS[buf[c1 + 1]] & 8) !== 0)
  ) {
    return -2;
  }
  const c2 = findByteInRange(buf, 44, c1 + 1, end);
  if (
    forbidCommaWs && c2 !== -1 &&
    (c2 <= c1 + 1 || c2 + 1 >= end || (BYTE_FLAGS[buf[c2 - 1]] & 8) !== 0 || (BYTE_FLAGS[buf[c2 + 1]] & 8) !== 0)
  ) {
    return -2;
  }
  out[0] = parseStrictNumberBytes(buf, start, c1);
  out[1] = parseStrictNumberBytes(buf, c1 + 1, c2 === -1 ? end : c2);
  return c2;
}

function parseLngLatPairBytes(buf: Uint8Array, start: number, end: number, outPair: Float64Array): boolean {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  if (start >= end) return false;
  const c2 = parseCommaPair(buf, start, end, outPair, true);
  if (c2 === -2 || !isValidLngLat(outPair[0], outPair[1])) return false;
  if (c2 !== -1 && (findByteInRange(buf, 44, c2 + 1, end) !== -1 || !Number.isFinite(parseStrictNumberBytes(buf, c2 + 1, end)))) {
    return false;
  }
  return true;
}

function isValidLatLngAltBytes(buf: Uint8Array, start: number, end: number, scratch: Float64Array): boolean {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  if (start >= end) return false;
  const c2 = parseCommaPair(buf, start, end, scratch);
  if (c2 < 0 || !isValidLngLat(scratch[1], scratch[0])) return false;
  return findByteInRange(buf, 44, c2 + 1, end) === -1 && Number.isFinite(parseStrictNumberBytes(buf, c2 + 1, end));
}

// Data-driven WPML Tag Registry: O(1) length-bucketed byte matching + scope/property dispatch
const SC_NONE = 0, SC_DOC = 1, SC_MISSION_CFG = 2, SC_DRONE = 3, SC_PAYLOAD = 4, SC_COORD = 5;
const SC_OVERLAP = 6, SC_FOLDER = 7, SC_TURN = 8, SC_HEADING = 9, SC_GIMBAL = 10, SC_PM = 11;
const SC_ACT_GRP = 12, SC_ACT_TRIG = 13, SC_ACT = 14, SC_ACT_PARAM = 15;

// Sub-container bitmask flags shared by parseWpmlBytes & parseWaylinesForComplianceBytes
const F_DOC = 1, F_MCFG = 2, F_DRONE = 4, F_PAYLOAD = 8, F_EXT = 16;
const F_COORD = 32, F_OVERLAP = 64, F_POINT = 128, F_LINE = 256, F_RING = 512;
const F_TURN = 1024, F_HEAD = 2048, F_GIMB = 4096, F_TRIG = 8192, F_APARAM = 16384;
const F_FOLDER = 32768, F_PM = 65536, F_AG = 131072, F_ACT = 262144;
const PM_SUB_MASK = F_POINT | F_LINE | F_RING | F_TURN | F_HEAD | F_GIMB;
const SKIP_CONTAINER_MASK = F_FOLDER | F_PM | F_AG | F_ACT | F_TRIG | F_APARAM | PM_SUB_MASK;

interface TagByteEntry { readonly bytes: Uint8Array; readonly id: number; readonly c0: number; readonly cMid: number; readonly cEnd: number; }
const TAGS_BY_LEN: Array<TagByteEntry[] | undefined> = [];
const CONTAINER_TAGS_BY_LEN: Array<TagByteEntry[] | undefined> = [];
const TAG_SCOPE = new Uint8Array(128);
const TAG_PROP: string[] = [''];
const TAG_CTX_BIT = new Uint32Array(32);
let nextTagId = 1;

function regTag(name: string, scope = SC_NONE, prop?: string, ctxBit = 0): number {
  const id = nextTagId++;
  const bytes = utf8Encoder.encode(name);
  const l = bytes.length;
  const entry: TagByteEntry = { bytes, id, c0: bytes[0], cMid: bytes[l >> 1], cEnd: bytes[l - 1] };
  (TAGS_BY_LEN[l] ??= []).push(entry);
  if ((ctxBit & SKIP_CONTAINER_MASK) !== 0) (CONTAINER_TAGS_BY_LEN[l] ??= []).push(entry);
  TAG_SCOPE[id] = scope;
  TAG_PROP[id] = prop ?? (scope === SC_NONE ? '' : name.startsWith('wpml:') ? name.slice(5) : name);
  if (ctxBit !== 0) TAG_CTX_BIT[id] = ctxBit;
  return id;
}

function regWpmlLeaves(scope: number, spec: string): number[] {
  return spec.split(' ').map((tok) => {
    const c = tok.indexOf(':');
    const local = c === -1 ? tok : tok.slice(0, c);
    return regTag(`wpml:${local}`, scope, c === -1 ? local : tok.slice(c + 1));
  });
}

// Structural container tags (1..21)
const TAG_OTHER = 0;
const [TAG_KML, TAG_DOCUMENT, TAG_EXTENDED_DATA, TAG_DATA, TAG_FOLDER, TAG_PLACEMARK, TAG_ACTION_GROUP, TAG_ACTION] = (
  [
    ['kml', 0], ['Document', F_DOC], ['ExtendedData', F_EXT], ['Data', 0],
    ['Folder', F_FOLDER], ['Placemark', F_PM], ['wpml:actionGroup', F_AG], ['wpml:action', F_ACT],
  ] as const
).map(([n, bit]) => regTag(n, SC_NONE, '', bit));
const [
  TAG_MISSION_CONFIG, TAG_DRONE_INFO, TAG_PAYLOAD_INFO, TAG_COORD_SYS_PARAM, TAG_OVERLAP,
  TAG_POINT, TAG_LINE_STRING, TAG_LINEAR_RING, TAG_TURN_PARAM, TAG_HEADING_PARAM,
  TAG_GIMBAL_HEADING_PARAM, TAG_ACTION_TRIGGER, TAG_ACTION_PARAM,
] = (
  [
    ['wpml:missionConfig', F_MCFG], ['wpml:droneInfo', F_DRONE], ['wpml:payloadInfo', F_PAYLOAD],
    ['wpml:waylineCoordinateSysParam', F_COORD], ['wpml:overlap', F_OVERLAP], ['Point', F_POINT],
    ['LineString', F_LINE], ['LinearRing', F_RING], ['wpml:waypointTurnParam', F_TURN],
    ['wpml:waypointHeadingParam', F_HEAD], ['wpml:waypointGimbalHeadingParam', F_GIMB],
    ['wpml:actionTrigger', F_TRIG], ['wpml:actionActuatorFuncParam', F_APARAM],
  ] as const
).map(([n, bit]) => regTag(n, SC_NONE, '', bit));

const FIRST_LEAF_TAG_ID = nextTagId;

// Named leaf tags referenced directly by validator/compliance/coordinates
const TAG_VALUE = regTag('value');
const TAG_COORDINATES = regTag('coordinates');
const [TAG_TEMPLATE_ID, TAG_WAYLINE_ID, TAG_EXECUTE_HEIGHT_MODE, TAG_AUTO_FLIGHT_SPEED] = regWpmlLeaves(
  SC_FOLDER,
  'templateId waylineId executeHeightMode autoFlightSpeed',
);
const [TAG_WP_TURN_MODE, TAG_WP_TURN_DAMPING] = regWpmlLeaves(SC_TURN, 'waypointTurnMode:turnMode waypointTurnDampingDist:turnDampingDist');
const [TAG_WP_HEADING_MODE, TAG_WP_POI_POINT] = regWpmlLeaves(SC_HEADING, 'waypointHeadingMode:headingMode waypointPoiPoint:poiPoint');
const [TAG_WP_GIMBAL_PITCH, TAG_WP_GIMBAL_YAW] = regWpmlLeaves(SC_GIMBAL, 'waypointGimbalPitchAngle:gimbalPitchAngle waypointGimbalYawAngle:gimbalYawAngle');
const [TAG_INDEX, TAG_EXECUTE_HEIGHT, TAG_WAYPOINT_SPEED] = regWpmlLeaves(SC_PM, 'index executeHeight waypointSpeed');
const [TAG_ACTION_GROUP_ID, TAG_ACTION_GROUP_START, TAG_ACTION_GROUP_END] = regWpmlLeaves(SC_ACT_GRP, 'actionGroupId actionGroupStartIndex actionGroupEndIndex');
const [TAG_ACTION_TRIGGER_TYPE, TAG_ACTION_TRIGGER_PARAM] = regWpmlLeaves(SC_ACT_TRIG, 'actionTriggerType actionTriggerParam');
const [TAG_ACTION_ID, TAG_ACTION_FUNC] = regWpmlLeaves(SC_ACT, 'actionId actionActuatorFunc:func');
const [
  TAG_ACT_PITCH_EN, TAG_ACT_PITCH_ANG, TAG_ACT_YAW_EN, TAG_ACT_YAW_ANG,
  TAG_ACT_FOCAL_LEN, TAG_ACT_USE_FOCAL_FACTOR, TAG_ACT_ORIENTED_MD5,
] = regWpmlLeaves(
  SC_ACT_PARAM,
  'gimbalPitchRotateEnable gimbalPitchRotateAngle gimbalYawRotateEnable gimbalYawRotateAngle focalLength isUseFocalFactor orientedFileMD5',
);

// Remaining WPML leaf tags registered declaratively
regTag('name', SC_DOC, 'name');
for (const [scope, spec] of [
  [SC_DOC, 'author createTime updateTime'],
  [SC_MISSION_CFG, 'flyToWaylineMode finishAction exitOnRCLost executeRCLostAction takeOffSecurityHeight globalTransitionalSpeed globalRTHHeight takeOffRefPoint'],
  [SC_DRONE, 'droneEnumValue droneSubEnumValue'],
  [SC_PAYLOAD, 'payloadEnumValue payloadSubEnumValue payloadPositionIndex'],
  [SC_COORD, 'heightMode:coordHeightMode globalShootHeight'],
  [SC_OVERLAP, 'orthoCameraOverlapH orthoCameraOverlapW'],
  [SC_FOLDER, 'templateType facadeWaylineEnable globalHeight globalWaypointTurnMode gimbalPitchMode direction margin elevationOptimizeEnable inclinedGimbalPitch inclinedFlightSpeed shootType leftExtend rightExtend cuttingDistance includeCenterEnable standoffDistance bottomHeight topHeight inclinationAngle radius targetDetectionTypes'],
  [SC_HEADING, 'waypointHeadingAngle:headingAngle'],
  [SC_PM, 'height ellipsoidHeight useGlobalSpeed useStraightLine gimbalPitchAngle:gimbalPitchAngleDirect'],
  [SC_ACT_PARAM, 'actionUUID gimbalRollRotateEnable gimbalRollRotateAngle aircraftHeading hoverTime fileSuffix directoryName payloadLensIndex panoShotSubMode orientedPhotoMode'],
] as const) {
  regWpmlLeaves(scope, spec);
}

function matchPrefixedKmlContainer(buf: Uint8Array, s: number, len: number): number {
  const last = buf[s + len - 1];
  if (last === 107) {
    if (len > 10 && buf[s + len - 10] === 58 && buf[s + len - 9] === 80 && matchLitBytes(buf, s + len - 9, 9, 'Placemark')) return TAG_PLACEMARK;
  } else if (last === 114) {
    if (len > 7 && buf[s + len - 7] === 58 && buf[s + len - 6] === 70 && matchLitBytes(buf, s + len - 6, 6, 'Folder')) return TAG_FOLDER;
  } else if (last === 116) {
    if (len > 6 && buf[s + len - 6] === 58 && buf[s + len - 5] === 80 && matchLitBytes(buf, s + len - 5, 5, 'Point')) return TAG_POINT;
  } else if (last === 103 && len > 11 && buf[s + len - 11] === 58 && buf[s + len - 10] === 76) {
    if (matchLitBytes(buf, s + len - 10, 10, 'LineString')) return TAG_LINE_STRING;
    if (matchLitBytes(buf, s + len - 10, 10, 'LinearRing')) return TAG_LINEAR_RING;
  }
  return TAG_OTHER;
}

function lookupTagTable(table: Array<TagByteEntry[] | undefined>, buf: Uint8Array, nameStart: number, nameLen: number): number {
  if (nameLen < table.length) {
    const bucket = table[nameLen];
    if (bucket !== undefined) {
      const c0 = buf[nameStart], cMid = buf[nameStart + (nameLen >> 1)], cEnd = buf[nameStart + nameLen - 1];
      outer: for (let b = 0; b < bucket.length; b++) {
        const entry = bucket[b];
        if (entry.c0 !== c0 || entry.cEnd !== cEnd || entry.cMid !== cMid) continue;
        const tb = entry.bytes;
        for (let k = 1; k < nameLen - 1; k++) if (buf[nameStart + k] !== tb[k]) continue outer;
        return entry.id;
      }
    }
  }
  return matchPrefixedKmlContainer(buf, nameStart, nameLen);
}

const classifyWpmlTagBytes = (buf: Uint8Array, nameStart: number, nameLen: number): number =>
  lookupTagTable(TAGS_BY_LEN, buf, nameStart, nameLen);

const classifyContainerTagBytes = (buf: Uint8Array, nameStart: number, nameLen: number): number =>
  lookupTagTable(CONTAINER_TAGS_BY_LEN, buf, nameStart, nameLen);

const assignScopedProp = (target: object, scope: number, tagId: number, val: string): void => {
  if (TAG_SCOPE[tagId] === scope) (target as Record<string, string>)[TAG_PROP[tagId]] = val;
};

// Unified byte-level W3C XML 1.0 streaming scanner shared by validator, parser, and compliance
interface XmlScanHooks {
  maxTrackDepth: number;
  readonly checkNonFinite: boolean;
  readonly trackLeafBufs: boolean;
  readonly wantRootAttrs: boolean;
  readonly wantDataName: boolean;
  readonly detectExtendedData: boolean;
  skipDepth: number;
  hasNonFinite: boolean;
  hasAnyExtendedData: boolean;
  onOpen(buf: Uint8Array, tagId: number, nameStart: number, nameLen: number, depth: number, selfClosing: boolean, aXmlns: string | undefined, aXmlnsWpml: string | undefined, aName: string | undefined): void;
  onClose(tagId: number, depth: number): void;
  onLeaf(buf: Uint8Array, tagId: number, rawStart: number, rawEnd: number, flags: number, vBuf: string | null, depth: number): void;
}

const createScanHooks = (
  maxTrackDepth: number, checkNonFinite: boolean, trackLeafBufs: boolean, wantRootAttrs: boolean, wantDataName: boolean,
  detectExtendedData: boolean,
  onOpen: XmlScanHooks['onOpen'], onClose: XmlScanHooks['onClose'], onLeaf: XmlScanHooks['onLeaf'],
): XmlScanHooks => ({
  maxTrackDepth, checkNonFinite, trackLeafBufs, wantRootAttrs, wantDataName, detectExtendedData,
  skipDepth: -1, hasNonFinite: false, hasAnyExtendedData: false, onOpen, onClose, onLeaf,
});

const attrScratch: { gt: number; selfClosing: boolean; xmlns?: string; xmlnsWpml?: string; dataName?: string } = { gt: -1, selfClosing: false };

function parseOpenTagAttrs(
  buf: Uint8Array, nameStart: number, nameEnd: number, len: number, wantRootAttrs: boolean, wantDataName: boolean,
): string | null {
  attrScratch.gt = -1;
  attrScratch.selfClosing = false;
  attrScratch.xmlns = attrScratch.xmlnsWpml = attrScratch.dataName = undefined;

  let cur = nameEnd + 1;
  let seenAttrs: Set<string> | null = null;
  while ((cur = skipWs(buf, cur, len)) < len) {
    const cc = buf[cur];
    if (cc === 62) { attrScratch.gt = cur; return null; }
    if (cc === 47) {
      if (cur + 1 >= len || buf[cur + 1] !== 62) return 'Malformed self-closing tag "/>"';
      attrScratch.gt = cur + 1; attrScratch.selfClosing = true;
      return null;
    }
    const aEnd = scanXmlQNameBytes(buf, cur, len);
    if (aEnd === -1) return 'Invalid XML attribute name';
    const attrName = utf8Decoder.decode(buf.subarray(cur, aEnd));
    seenAttrs ??= new Set();
    if (seenAttrs.has(attrName)) return `Duplicate XML attribute "${attrName}"`;
    seenAttrs.add(attrName);

    cur = skipWs(buf, aEnd, len);
    if (cur >= len || buf[cur] !== 61) return `Missing "=" after attribute "${attrName}"`;
    cur = skipWs(buf, cur + 1, len);
    if (cur >= len) break;
    const qCode = buf[cur];
    if (qCode !== 34 && qCode !== 39) return `Unquoted value for attribute "${attrName}"`;
    const valStart = cur + 1, qEnd = buf.indexOf(qCode, valStart);
    if (qEnd === -1) return `Unclosed attribute quote for "${attrName}"`;

    let attrHasAmp = false;
    for (let k = valStart; k < qEnd; k++) {
      if (buf[k] === 60) return `Illegal "<" inside attribute "${attrName}"`;
      if (buf[k] === 38) attrHasAmp = true;
    }
    if (attrHasAmp) {
      const entErr = validateEntitiesInBytes(buf, valStart, qEnd);
      if (entErr !== null) return entErr;
    }
    const needRoot = wantRootAttrs && (attrName === 'xmlns' || attrName === 'xmlns:wpml');
    const needData = wantDataName && attrName === 'name';
    if (needRoot || needData) {
      const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
      const val = attrHasAmp ? decodeXmlEntities(raw) : raw;
      if (needData) attrScratch.dataName = val;
      else if (attrName === 'xmlns') attrScratch.xmlns = val;
      else attrScratch.xmlnsWpml = val;
    }
    cur = qEnd + 1;
    if (cur < len && buf[cur] !== 62 && buf[cur] !== 47 && (BYTE_FLAGS[buf[cur]] & 8) === 0) {
      return 'Missing whitespace between XML attributes';
    }
  }
  return `Unclosed opening tag <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`;
}

const growTyped = <T extends Int32Array | Float64Array | Uint8Array>(arr: T, newCap: number, fillVal = 0): T => {
  const next = new (arr.constructor as new (n: number) => T)(newCap);
  next.set(arr);
  if (fillVal !== 0) next.fill(fillVal, arr.length);
  return next;
};

const growNullArray = (arr: Array<string | null> | null, oldCap: number, newCap: number): void => {
  if (arr !== null) for (let k = oldCap; k < newCap; k++) arr.push(null);
};

const XML_DECL_BODY_RE =
  /^[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*$/;

/** Core single-pass W3C XML 1.0 byte scanner returning `null` on success or an error string. */
function scanXmlBytes(buf: Uint8Array, hooks: XmlScanHooks): string | null {
  const len = buf.length;
  if (len === 0) return 'Empty XML document';

  const bomEnd = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let pos = bomEnd, hasSeenRoot = false, stackCap = 64, depth = 0;
  const { checkNonFinite, trackLeafBufs } = hooks;

  let stackStarts: Int32Array = new Int32Array(stackCap), stackLens: Int32Array = new Int32Array(stackCap);
  let stackIds: Int32Array = new Int32Array(stackCap), stackRawStarts: Int32Array = new Int32Array(stackCap);
  // stackFlags: bit 0 hasChildElem, bit 1 currentSegHasAmp, bit 2 currentSegHasN, bit 3 multiSegBuffered
  let stackFlags: Uint8Array = new Uint8Array(stackCap);
  let stackValueBufs: Array<string | null> | null = null;

  const checkDirectNonFinite = (topIdx: number, segEnd: number, vBuf: string | null): void => {
    const flags = stackFlags[topIdx];
    if (!checkNonFinite || hooks.hasNonFinite || ((flags & 14) === 0 && vBuf === null)) return;
    const rawStart = stackRawStarts[topIdx];
    if (vBuf === null && (flags & 2) === 0) {
      if (
        hasNonFiniteTokenInBytes(buf, rawStart, segEnd) &&
        !FREE_TEXT_STRING_TAGS.has(utf8Decoder.decode(buf.subarray(stackStarts[topIdx], stackStarts[topIdx] + stackLens[topIdx])))
      ) hooks.hasNonFinite = true;
      return;
    }
    if (FREE_TEXT_STRING_TAGS.has(utf8Decoder.decode(buf.subarray(stackStarts[topIdx], stackStarts[topIdx] + stackLens[topIdx])))) return;
    const rawTail = segEnd > rawStart ? utf8Decoder.decode(buf.subarray(rawStart, segEnd)) : '';
    const decTail = (flags & 2) !== 0 ? decodeXmlEntities(rawTail) : rawTail;
    const full = vBuf !== null ? vBuf + decTail : decTail;
    if (full.length >= 3 && NON_FINITE_TOKEN_RE.test(full)) hooks.hasNonFinite = true;
  };

  const resetParentSeg = (parentIdx: number, afterPos: number): void => {
    stackRawStarts[parentIdx] = afterPos;
    stackFlags[parentIdx] &= ~14;
    if (stackValueBufs !== null && stackValueBufs[parentIdx] !== null) stackValueBufs[parentIdx] = null;
  };

  const flushLeafSeg = (lt: number, afterPos: number, cdataStr: string): void => {
    if (depth === 0) return;
    const topIdx = depth - 1;
    const flags = stackFlags[topIdx];
    const isMixed = (flags & 1) !== 0;
    const rStart = stackRawStarts[topIdx];
    const wantTrack = !isMixed && trackLeafBufs && hooks.skipDepth === -1 && topIdx <= hooks.maxTrackDepth;
    const wantNf =
      checkNonFinite && !hooks.hasNonFinite &&
      (cdataStr.length > 0 || (flags & 14) !== 0 || !isMixed || (lt > rStart && !isAllXmlWhitespaceBytes(buf, rStart, lt)));
    if (!wantTrack && !wantNf) {
      stackRawStarts[topIdx] = afterPos;
      return;
    }
    const rawSeg = lt > rStart ? utf8Decoder.decode(buf.subarray(rStart, lt)) : '';
    const decSeg = (flags & 2) !== 0 ? decodeXmlEntities(rawSeg) : rawSeg;
    stackValueBufs ??= new Array<string | null>(stackCap).fill(null);
    stackValueBufs[topIdx] = (stackValueBufs[topIdx] ?? '') + decSeg + cdataStr;
    stackRawStarts[topIdx] = afterPos;
    stackFlags[topIdx] = (flags & ~2) | 8;
  };

  const unclosedErr = (): string => {
    const s = stackStarts[depth - 1];
    return `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + stackLens[depth - 1]))}>`;
  };

  while (pos < len) {
    const lt = findNextLtByte(buf, pos, len);
    if (lt === -1) {
      if (depth > 0) return unclosedErr();
      if (!isAllXmlWhitespaceBytes(buf, pos, len)) return 'Unexpected trailing character data after root element';
      break;
    }

    if (lt > pos) {
      if (depth === 0) {
        if (!isAllXmlWhitespaceBytes(buf, pos, lt)) return 'Unexpected character data outside root element';
      } else {
        const spanFlags = scanCharDataSpanBytes(buf, pos, lt);
        if (spanFlags === -1) return lastCharDataErr;
        if (spanFlags !== 0) stackFlags[depth - 1] |= spanFlags;
      }
    }

    if (lt + 1 >= len) return 'Unexpected "<" at end of XML';
    const c1 = buf[lt + 1];

    // 1. Closing tag </name>
    if (c1 === 47) {
      if (depth === 0) return 'Unexpected closing tag outside root';
      const topIdx = depth - 1;
      const expStart = stackStarts[topIdx], expLen = stackLens[topIdx], tagId = stackIds[topIdx];
      const closeStart = lt + 2, afterExp = closeStart + expLen;
      let gt = -1;

      if (afterExp < len && buf[afterExp] === 62 && bytesEqualFast(buf, expStart, closeStart, expLen)) {
        gt = afterExp;
      } else {
        const slowGt = buf.indexOf(62, closeStart);
        if (slowGt === -1) return 'Unclosed closing tag';
        const nameEnd = scanXmlQNameBytes(buf, closeStart, slowGt);
        if (nameEnd === -1 || !isAllXmlWhitespaceBytes(buf, nameEnd, slowGt)) return 'Malformed closing tag syntax';
        if (nameEnd - closeStart !== expLen || !bytesEqualFast(buf, expStart, closeStart, expLen)) {
          return `Mismatched closing tag </${utf8Decoder.decode(buf.subarray(closeStart, nameEnd))}> (expected </${utf8Decoder.decode(buf.subarray(expStart, expStart + expLen))}>)`;
        }
        gt = slowGt;
      }

      const flags = stackFlags[topIdx];
      const vBufs = stackValueBufs as Array<string | null> | null;
      const vBuf = vBufs !== null ? vBufs[topIdx] : null;
      if (vBuf !== null) vBufs![topIdx] = null;

      checkDirectNonFinite(topIdx, lt, vBuf);
      if ((flags & 1) === 0 && tagId >= FIRST_LEAF_TAG_ID && hooks.skipDepth === -1) {
        hooks.onLeaf(buf, tagId, stackRawStarts[topIdx], lt, flags, vBuf, topIdx);
      }

      if (tagId > 0 && tagId < FIRST_LEAF_TAG_ID) hooks.onClose(tagId, topIdx);
      if (hooks.skipDepth === topIdx) hooks.skipDepth = -1;
      depth--;
      if (depth > 0) resetParentSeg(depth - 1, gt + 1);
      pos = gt + 1;
      continue;
    }

    // 2. Comment <!--...--> or CDATA <![CDATA[...]]>
    if (c1 === 33) {
      if (lt + 3 < len && buf[lt + 2] === 45 && buf[lt + 3] === 45) {
        const dd = findTwoByteSeq(buf, lt + 4, 45, 45);
        if (dd === -1 || dd + 2 >= len || buf[dd + 2] !== 62) return 'Malformed XML comment (unclosed or contains "--")';
        flushLeafSeg(lt, dd + 3, '');
        pos = dd + 3;
        continue;
      }
      if (lt + 9 <= len && matchLitBytes(buf, lt + 1, 8, '![CDATA[')) {
        if (depth === 0) return 'CDATA section outside root element';
        const cdEnd = findCdataCloseBytes(buf, lt + 9);
        if (cdEnd === -1) return 'Unclosed CDATA section';
        const topIdx = depth - 1;
        if ((trackLeafBufs && topIdx <= hooks.maxTrackDepth && (stackFlags[topIdx] & 1) === 0) || (checkNonFinite && !hooks.hasNonFinite)) {
          flushLeafSeg(lt, cdEnd + 3, utf8Decoder.decode(buf.subarray(lt + 9, cdEnd)));
        }
        pos = cdEnd + 3;
        continue;
      }
      return 'Unsupported or malformed XML declaration ("<!")';
    }

    // 3. Processing instruction / XML declaration <?...?>
    if (c1 === 63) {
      const piEnd = findTwoByteSeq(buf, lt + 2, 63, 62);
      if (piEnd === -1) return 'Unclosed processing instruction';
      const targetEnd = scanXmlQNameBytes(buf, lt + 2, piEnd);
      if (targetEnd === -1 || (targetEnd < piEnd && (BYTE_FLAGS[buf[targetEnd]] & 8) === 0)) {
        return 'Malformed processing instruction target';
      }
      if (targetEnd - (lt + 2) === 3 && matchAsciiLower(buf, lt + 2, 'xml')) {
        if (lt !== bomEnd) return 'XML declaration is only allowed at the start of the document';
        if (!matchLitBytes(buf, lt + 2, 3, 'xml')) return 'XML declaration target must be lowercase "xml"';
        if (!XML_DECL_BODY_RE.test(utf8Decoder.decode(buf.subarray(targetEnd, piEnd)))) return 'Malformed XML declaration';
      }
      flushLeafSeg(lt, piEnd + 2, '');
      pos = piEnd + 2;
      continue;
    }

    // 4. Opening or self-closing element tag
    if (depth === 0 && hasSeenRoot) return 'Multiple root elements in XML document';
    const nameStart = lt + 1;
    const nameEnd = scanXmlQNameBytes(buf, nameStart, len);
    if (nameEnd === -1 || nameEnd >= len) return 'Malformed XML element tag name';
    const nameLen = nameEnd - nameStart;
    if (
      hooks.detectExtendedData && !hooks.hasAnyExtendedData &&
      nameLen >= 12 && buf[nameStart + nameLen - 1] === 97 && buf[nameStart + nameLen - 12] === 69 &&
      (nameLen === 12 || buf[nameStart + nameLen - 13] === 58) &&
      matchLitBytes(buf, nameStart + nameLen - 12, 12, 'ExtendedData')
    ) {
      hooks.hasAnyExtendedData = true;
    }
    let tagId = TAG_OTHER;
    if (depth <= hooks.maxTrackDepth) {
      tagId = hooks.skipDepth === -1
        ? classifyWpmlTagBytes(buf, nameStart, nameLen)
        : classifyContainerTagBytes(buf, nameStart, nameLen);
    }

    let gt: number, selfClosing = false;
    let aXmlns: string | undefined, aXmlnsWpml: string | undefined, aName: string | undefined;
    const afterName = buf[nameEnd];

    if (afterName === 62) {
      gt = nameEnd;
    } else if (afterName === 47 && nameEnd + 1 < len && buf[nameEnd + 1] === 62) {
      gt = nameEnd + 1;
      selfClosing = true;
    } else if ((BYTE_FLAGS[afterName] & 8) !== 0) {
      const attrErr = parseOpenTagAttrs(buf, nameStart, nameEnd, len, depth === 0 && hooks.wantRootAttrs, tagId === TAG_DATA && depth === 3 && hooks.wantDataName);
      if (attrErr !== null) return attrErr;
      gt = attrScratch.gt; selfClosing = attrScratch.selfClosing;
      aXmlns = attrScratch.xmlns; aXmlnsWpml = attrScratch.xmlnsWpml; aName = attrScratch.dataName;
    } else {
      return `Unexpected character after tag name <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`;
    }

    if (depth > 0) {
      const parentIdx = depth - 1;
      const pv = stackValueBufs !== null ? stackValueBufs[parentIdx] : null;
      checkDirectNonFinite(parentIdx, lt, pv);
      stackFlags[parentIdx] |= 1;
      resetParentSeg(parentIdx, gt + 1);
    }
    if (depth === 0) hasSeenRoot = true;

    if (depth === 0 || (tagId > 0 && tagId < FIRST_LEAF_TAG_ID)) {
      hooks.onOpen(buf, tagId, nameStart, nameLen, depth, selfClosing, aXmlns, aXmlnsWpml, aName);
    }

    if (selfClosing) {
      if (tagId >= FIRST_LEAF_TAG_ID && hooks.skipDepth === -1) hooks.onLeaf(buf, tagId, gt, gt, 0, '', depth);
    } else {
      if (depth >= MAX_XML_NESTING_DEPTH) return `Maximum XML nesting depth (${MAX_XML_NESTING_DEPTH}) exceeded`;
      if (depth >= stackCap) {
        const oldCap = stackCap;
        stackCap = Math.min(MAX_XML_NESTING_DEPTH, stackCap * 2);
        stackStarts = growTyped(stackStarts, stackCap); stackLens = growTyped(stackLens, stackCap);
        stackIds = growTyped(stackIds, stackCap); stackRawStarts = growTyped(stackRawStarts, stackCap);
        stackFlags = growTyped(stackFlags, stackCap);
        growNullArray(stackValueBufs as Array<string | null> | null, oldCap, stackCap);
      }
      stackStarts[depth] = nameStart; stackLens[depth] = nameLen; stackIds[depth] = tagId;
      stackRawStarts[depth] = gt + 1; stackFlags[depth] = 0;
      depth++;
    }
    pos = gt + 1;
  }

  if (!hasSeenRoot) return 'Empty XML document: missing root element';
  return depth > 0 ? unclosedErr() : null;
}

interface StructuredScanOptions {
  checkNonFiniteLeaves?: boolean;
  hasSuspectNonFinite?: boolean;
  rawXmlForFallback?: string;
}

interface WpmlDocScanState {
  ctx: number;
  readonly ctxOpenDepth: Int16Array;
  activePmSubTag: number;
  activePmSubDepth: number;
  hooks: XmlScanHooks;
  enterCtx(tagId: number, bit: number, depth: number): void;
  setOpenDepth(tagId: number, depth: number): void;
}

interface WpmlTreeAdapter {
  wantDataName: boolean;
  detectExtendedData: boolean;
  pmSubMask: number;
  skipPlacemarks: boolean;
  onFolder(selfClosing: boolean): void;
  onPlacemark(selfClosing: boolean): void;
  onActionGroup(inPm: boolean, selfClosing: boolean): void;
  onAction(selfClosing: boolean): void;
  onGimbalHeading(): void;
  onExtraOpen?: (st: WpmlDocScanState, tagId: number, depth: number, selfClosing: boolean, aName: string | undefined) => void;
  onExtraClose?: (st: WpmlDocScanState, tagId: number, depth: number) => void;
  onLeaf(st: WpmlDocScanState, srcBuf: Uint8Array, tagId: number, rawStart: number, rawEnd: number, flags: number, vBuf: string | null, elemDepth: number): void;
  onDone?: (st: WpmlDocScanState) => void;
}

/** Shared wrapper handling root, `<Document>`, `<wpml:missionConfig>`, Folder/Placemark/ActionGroup/Action depth-tracked nesting, and error fallback. */
function runWpmlDocScan<TDoc extends WpmlDocBase>(
  buf: Uint8Array,
  doc: TDoc,
  options: StructuredScanOptions | undefined,
  a: WpmlTreeAdapter,
): ScanParseResult<TDoc> {
  const ctxOpenDepth = new Int16Array(FIRST_LEAF_TAG_ID).fill(-1);
  let pmSubStack: number[] | null = null;
  const st: WpmlDocScanState = {
    ctx: 0,
    ctxOpenDepth,
    activePmSubTag: 0,
    activePmSubDepth: -1,
    hooks: null as unknown as XmlScanHooks,
    enterCtx(tagId: number, bit: number, depth: number) {
      if ((st.ctx & bit) === 0) { st.ctx |= bit; ctxOpenDepth[tagId] = depth; }
    },
    setOpenDepth(tagId: number, depth: number) {
      if (ctxOpenDepth[tagId] === -1) ctxOpenDepth[tagId] = depth;
    },
  };
  st.hooks = createScanHooks(
    MAX_XML_NESTING_DEPTH,
    Boolean(options?.checkNonFiniteLeaves) && (options?.hasSuspectNonFinite ?? true),
    true, true, a.wantDataName, a.detectExtendedData,
    (srcBuf, tagId, nameStart, nameLen, depth, selfClosing, aXmlns, aXmlnsWpml, aName) => {
      if (depth === 0) {
        doc.rootTag = tagId === TAG_KML ? 'kml' : utf8Decoder.decode(srcBuf.subarray(nameStart, nameStart + nameLen));
        doc.kmlXmlns = aXmlns; doc.kmlXmlnsWpml = aXmlnsWpml;
        return;
      }
      if (depth === 1) {
        if (doc.rootTag === 'kml' && tagId === TAG_DOCUMENT) { doc.hasDocument = true; if (!selfClosing) st.enterCtx(tagId, F_DOC, depth); }
        return;
      }
      if ((st.ctx & F_DOC) === 0) return;
      if (depth === 2) {
        if (tagId === TAG_MISSION_CONFIG) { if (!selfClosing) st.enterCtx(tagId, F_MCFG, depth); return; }
        if (tagId === TAG_FOLDER) { a.onFolder(selfClosing); if (!selfClosing) st.enterCtx(tagId, F_FOLDER, depth); return; }
      }
      if ((st.ctx & F_MCFG) !== 0) {
        if (tagId === TAG_MISSION_CONFIG) { doc.hasInvalidNesting = true; return; }
        if (depth === 3) {
          const bit = TAG_CTX_BIT[tagId] & (F_DRONE | F_PAYLOAD);
          if (bit !== 0 && !selfClosing) st.enterCtx(tagId, bit, depth);
        } else if (tagId === TAG_DRONE_INFO || tagId === TAG_PAYLOAD_INFO) {
          doc.hasInvalidNesting = true;
        }
        return;
      }
      if ((st.ctx & F_FOLDER) !== 0) {
        if (tagId === TAG_FOLDER) { doc.hasInvalidNesting = true; return; }
        if ((st.ctx & F_AG) !== 0) {
          if (tagId === TAG_ACTION_GROUP || tagId === TAG_PLACEMARK) { doc.hasInvalidNesting = true; return; }
          if ((st.ctx & F_ACT) !== 0) {
            if (tagId === TAG_ACTION || tagId === TAG_ACTION_TRIGGER) { doc.hasInvalidNesting = true; return; }
            if (tagId === TAG_ACTION_PARAM) {
              if ((st.ctx & F_APARAM) !== 0 || depth !== ctxOpenDepth[TAG_ACTION] + 1) doc.hasInvalidNesting = true;
              else if (!selfClosing) st.enterCtx(tagId, F_APARAM, depth);
            }
          } else if ((st.ctx & F_TRIG) !== 0) {
            if (tagId === TAG_ACTION_TRIGGER || tagId === TAG_ACTION) doc.hasInvalidNesting = true;
          } else if (depth === ctxOpenDepth[TAG_ACTION_GROUP] + 1) {
            if (tagId === TAG_ACTION_TRIGGER) {
              if (!selfClosing) st.enterCtx(tagId, F_TRIG, depth);
            } else if (tagId === TAG_ACTION) {
              if (!a.skipPlacemarks) a.onAction(selfClosing);
              if (!selfClosing) st.enterCtx(tagId, F_ACT, depth);
            }
          } else if (tagId === TAG_ACTION_TRIGGER || tagId === TAG_ACTION) {
            doc.hasInvalidNesting = true;
          }
          return;
        }
        if ((st.ctx & F_PM) !== 0) {
          if (tagId === TAG_PLACEMARK) { doc.hasInvalidNesting = true; return; }
          const pmBit = TAG_CTX_BIT[tagId] & a.pmSubMask;
          if (pmBit !== 0) {
            if ((st.ctx & pmBit) !== 0) {
              doc.hasInvalidNesting = true;
              return;
            }
            if (st.activePmSubTag !== 0 || (tagId !== TAG_LINEAR_RING && depth !== 4)) {
              doc.hasInvalidNesting = true;
            }
            if (tagId === TAG_GIMBAL_HEADING_PARAM && !a.skipPlacemarks) a.onGimbalHeading();
            if (!selfClosing) {
              if (st.activePmSubTag !== 0) {
                (pmSubStack ??= []).push(st.activePmSubTag, st.activePmSubDepth);
              }
              st.activePmSubTag = tagId;
              st.activePmSubDepth = depth;
              st.enterCtx(tagId, pmBit, depth);
            }
          } else if (tagId === TAG_ACTION_GROUP) {
            if (st.activePmSubTag === 0 && depth === 4) {
              if (!a.skipPlacemarks) a.onActionGroup(true, selfClosing);
              if (!selfClosing) st.enterCtx(tagId, F_AG, depth);
            } else {
              doc.hasInvalidNesting = true;
            }
          }
          return;
        }
        if (depth === 3) {
          if (tagId === TAG_PLACEMARK) {
            if (a.skipPlacemarks) { if (!selfClosing) { st.hooks.skipDepth = depth; st.enterCtx(tagId, F_PM, depth); } }
            else { a.onPlacemark(selfClosing); if (!selfClosing) st.enterCtx(tagId, F_PM, depth); }
            return;
          }
          if (tagId === TAG_ACTION_GROUP) {
            if (a.skipPlacemarks) { if (!selfClosing) { st.hooks.skipDepth = depth; st.enterCtx(tagId, F_AG, depth); } }
            else { a.onActionGroup(false, selfClosing); if (!selfClosing) st.enterCtx(tagId, F_AG, depth); }
            return;
          }
        } else if (tagId === TAG_PLACEMARK || tagId === TAG_ACTION_GROUP) {
          doc.hasInvalidNesting = true;
          return;
        }
      }
      a.onExtraOpen?.(st, tagId, depth, selfClosing, aName);
    },
    (tagId, depth) => {
      if (tagId < FIRST_LEAF_TAG_ID && ctxOpenDepth[tagId] === depth) {
        ctxOpenDepth[tagId] = -1;
        st.ctx &= ~TAG_CTX_BIT[tagId];
        if (st.activePmSubTag === tagId && st.activePmSubDepth === depth) {
          if (pmSubStack !== null && pmSubStack.length > 0) {
            st.activePmSubDepth = pmSubStack.pop()!;
            st.activePmSubTag = pmSubStack.pop()!;
          } else {
            st.activePmSubTag = 0;
            st.activePmSubDepth = -1;
          }
        }
        a.onExtraClose?.(st, tagId, depth);
      }
    },
    (srcBuf, tagId, rawStart, rawEnd, flags, vBuf, elemDepth) => {
      if ((st.ctx & F_MCFG) !== 0) {
        if ((st.ctx & F_DRONE) !== 0) {
          if (elemDepth === ctxOpenDepth[TAG_DRONE_INFO] + 1) {
            assignScopedProp(doc.missionConfig, SC_DRONE, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
          }
        } else if ((st.ctx & F_PAYLOAD) !== 0) {
          if (elemDepth === ctxOpenDepth[TAG_PAYLOAD_INFO] + 1) {
            assignScopedProp(doc.missionConfig, SC_PAYLOAD, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
          }
        } else if (elemDepth === ctxOpenDepth[TAG_MISSION_CONFIG] + 1) {
          assignScopedProp(doc.missionConfig, SC_MISSION_CFG, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
        }
        return;
      }
      a.onLeaf(st, srcBuf, tagId, rawStart, rawEnd, flags, vBuf, elemDepth);
    },
  );
  const err = scanXmlBytes(buf, st.hooks);
  if (err !== null) {
    const nf = st.hooks.hasNonFinite || (Boolean(options?.checkNonFiniteLeaves) && hasNonFiniteLeafTokenFallback(options?.rawXmlForFallback ?? utf8Decoder.decode(buf)));
    return { ok: false, error: err, hasNonFiniteNumericLeaf: nf };
  }
  a.onDone?.(st);
  return { ok: true, doc, hasNonFiniteNumericLeaf: st.hooks.hasNonFinite };
}

/** Zero-allocation W3C XML 1.0 well-formedness & `<kml><Document>` validator. */
export function validateWpmlBytesWellFormed(buf: Uint8Array, extractExtendedMission = false): WpmlWellFormedResult {
  let rootIsKml = false, hasKmlDocument = false, inDocument = false, inDocExt = false, inMissionData = false;
  let extendedMissionJson: string | undefined;

  const hooks = createScanHooks(
    extractExtendedMission ? 2 : 1, false, extractExtendedMission, false, extractExtendedMission, false,
    (_buf, tagId, _ns, _nl, depth, selfClosing, _x, _xw, aName) => {
      if (depth === 0) rootIsKml = tagId === TAG_KML;
      else if (depth === 1 && rootIsKml && tagId === TAG_DOCUMENT) {
        hasKmlDocument = true;
        if (!selfClosing) inDocument = true;
      } else if (extractExtendedMission && inDocument && !selfClosing) {
        if (depth === 2 && tagId === TAG_EXTENDED_DATA) { inDocExt = true; hooks.maxTrackDepth = 3; }
        else if (depth === 3 && inDocExt && tagId === TAG_DATA && aName === 'openwayline:mission') {
          inMissionData = true; hooks.maxTrackDepth = 4;
        }
      }
    },
    (_tagId, depth) => {
      if (depth === 3 && inMissionData) { inMissionData = false; hooks.maxTrackDepth = 3; }
      else if (depth === 2 && inDocExt) { inDocExt = false; hooks.maxTrackDepth = 2; }
      else if (depth === 1) inDocument = false;
    },
    (srcBuf, tagId, rawStart, rawEnd, flags, vBuf, depth) => {
      if (tagId === TAG_VALUE && inMissionData && depth === 4) {
        extendedMissionJson = decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf);
      }
    },
  );
  const err = scanXmlBytes(buf, hooks);
  return err !== null ? { ok: false, error: err } : { ok: true, hasKmlDocument, extendedMissionJson };
}

export function validateWpmlXmlWellFormed(xml: string, extractExtendedMission = false): WpmlWellFormedResult {
  return validateWpmlBytesWellFormed(utf8Encoder.encode(xml), extractExtendedMission);
}

/** Full single-pass UTF-8 `Uint8Array` W3C XML 1.0 validator + DJI WPML 1.0.6 structured builder. */
export function parseWpmlBytes(
  buf: Uint8Array,
  options?: StructuredScanOptions & { skipPlacemarks?: boolean },
): WpmlParseResult {
  const doc: ParsedWpmlRoot = { rootTag: '', hasDocument: false, hasExtendedData: false, missionConfig: {}, folders: [] };
  let currentDataName: string | undefined;
  let curFolder: ParsedWpmlFolder | null = null;
  let curPm: ParsedWpmlPlacemark | null = null;
  let curAg: ParsedWpmlActionGroup | null = null;
  let curAct: ParsedWpmlAction | null = null;

  return runWpmlDocScan(buf, doc, options, {
    wantDataName: true,
    detectExtendedData: true,
    pmSubMask: PM_SUB_MASK,
    skipPlacemarks: Boolean(options?.skipPlacemarks),
    onFolder(sc) {
      const f: ParsedWpmlFolder = { hasExtendedData: false, placemarks: [], folderActionGroups: [] };
      doc.folders.push(f);
      if (!sc) curFolder = f;
    },
    onPlacemark(sc) {
      const pm: ParsedWpmlPlacemark = { hasGimbalHeadingParam: false, actionGroups: [] };
      curFolder!.placemarks.push(pm);
      if (!sc) curPm = pm;
    },
    onActionGroup(inPm, sc) {
      const grp: ParsedWpmlActionGroup = { actions: [] };
      (inPm ? curPm!.actionGroups : curFolder!.folderActionGroups).push(grp);
      if (!sc) curAg = grp;
    },
    onAction(sc) {
      const act: ParsedWpmlAction = {};
      curAg!.actions.push(act);
      if (!sc) curAct = act;
    },
    onGimbalHeading() { curPm!.hasGimbalHeadingParam = true; },
    onExtraOpen(st, tagId, depth, sc, aName) {
      if (depth === 2 && tagId === TAG_EXTENDED_DATA) { doc.hasExtendedData = true; if (!sc) st.enterCtx(tagId, F_EXT, depth); }
      else if ((st.ctx & F_EXT) !== 0 && depth === 3 && tagId === TAG_DATA) { if (!sc) { currentDataName = aName; st.setOpenDepth(tagId, depth); } }
      else if ((st.ctx & F_FOLDER) !== 0 && depth === 3) {
        if (tagId === TAG_EXTENDED_DATA) curFolder!.hasExtendedData = true;
        else if (tagId === TAG_COORD_SYS_PARAM || tagId === TAG_OVERLAP) { if (!sc) st.enterCtx(tagId, TAG_CTX_BIT[tagId], depth); }
      }
    },
    onExtraClose(st, tagId) {
      if (tagId === TAG_DATA && (st.ctx & F_EXT) !== 0) currentDataName = undefined;
    },
    onLeaf(st, srcBuf, tagId, rawStart, rawEnd, flags, vBuf, elemDepth) {
      const ctx = st.ctx, od = st.ctxOpenDepth;
      if ((ctx & F_ACT) !== 0) {
        const expDepth = (ctx & F_APARAM) !== 0 ? od[TAG_ACTION_PARAM] + 1 : od[TAG_ACTION] + 1;
        if (elemDepth === expDepth) {
          assignScopedProp(curAct!, (ctx & F_APARAM) !== 0 ? SC_ACT_PARAM : SC_ACT, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
        }
      } else if ((ctx & F_AG) !== 0) {
        const expDepth = (ctx & F_TRIG) !== 0 ? od[TAG_ACTION_TRIGGER] + 1 : od[TAG_ACTION_GROUP] + 1;
        if (elemDepth === expDepth) {
          assignScopedProp(curAg!, (ctx & F_TRIG) !== 0 ? SC_ACT_TRIG : SC_ACT_GRP, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
        }
      } else if ((ctx & F_PM) !== 0) {
        const sub = st.activePmSubTag;
        if (sub !== 0) {
          if (elemDepth !== st.activePmSubDepth + 1) return;
          const val = decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf);
          if (tagId === TAG_COORDINATES) {
            if (sub === TAG_POINT) curPm!.pointCoordinates = val;
            else if (sub === TAG_LINEAR_RING) curPm!.polygonCoordinates = val;
            else if (sub === TAG_LINE_STRING) curPm!.lineStringCoordinates = val;
          } else {
            const sc = sub === TAG_TURN_PARAM ? SC_TURN : sub === TAG_HEADING_PARAM ? SC_HEADING : sub === TAG_GIMBAL_HEADING_PARAM ? SC_GIMBAL : SC_NONE;
            if (sc !== SC_NONE) assignScopedProp(curPm!, sc, tagId, val);
          }
        } else if (elemDepth === od[TAG_PLACEMARK] + 1) {
          assignScopedProp(curPm!, SC_PM, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
        }
      } else if ((ctx & F_FOLDER) !== 0) {
        const expDepth = (ctx & F_COORD) !== 0 ? od[TAG_COORD_SYS_PARAM] + 1 : (ctx & F_OVERLAP) !== 0 ? od[TAG_OVERLAP] + 1 : od[TAG_FOLDER] + 1;
        if (elemDepth === expDepth) {
          assignScopedProp(
            curFolder!, (ctx & F_COORD) !== 0 ? SC_COORD : (ctx & F_OVERLAP) !== 0 ? SC_OVERLAP : SC_FOLDER,
            tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf),
          );
        }
      } else if ((ctx & F_EXT) !== 0) {
        if (tagId === TAG_VALUE && currentDataName === 'openwayline:mission' && elemDepth === od[TAG_DATA] + 1) {
          doc.extendedMissionJson = decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf);
        }
      } else if ((ctx & F_DOC) !== 0 && elemDepth === 2) {
        assignScopedProp(doc, SC_DOC, tagId, decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf));
      }
    },
    onDone(st) {
      if (st.hooks.hasAnyExtendedData && !doc.hasExtendedData && !doc.folders.some((f) => f.hasExtendedData)) {
        doc.hasExtendedData = true;
      }
    },
  });
}

export function parseWpmlXml(xml: string, options?: { checkNonFiniteLeaves?: boolean; skipPlacemarks?: boolean }): WpmlParseResult {
  const hasSuspectNonFinite = Boolean(options?.checkNonFiniteLeaves)
    ? (QUICK_NON_FINITE_SUBSTR_RE.test(xml) || xml.includes('&') || xml.includes('<![CDATA[') || xml.includes('<!--') || xml.includes('<?'))
    : false;
  return parseWpmlBytes(utf8Encoder.encode(xml), { ...options, hasSuspectNonFinite, rawXmlForFallback: xml });
}

// Zero-string compliance token lookup & declarative SoA TypedArray storage
interface TokenCodeEntry { readonly bytes: Uint8Array; readonly len: number; readonly c0: number; readonly code: number; }
const makeTokenTable = (defs: ReadonlyArray<readonly [string, number]>): TokenCodeEntry[] =>
  defs.map(([str, code]) => { const bytes = utf8Encoder.encode(str); return { bytes, len: bytes.length, c0: bytes[0], code }; });

const TURN_TOKENS = makeTokenTable([
  ['toPointAndStopWithDiscontinuityCurvature', COMP_TURN_STOP_DISCONT],
  ['toPointAndPassWithContinuityCurvature', COMP_TURN_PASS_CONT],
  ['toPointAndStopWithContinuityCurvature', COMP_TURN_STOP_CONT],
  ['coordinateTurn', COMP_TURN_COORD],
]);
const HEADING_MODE_TOKENS = makeTokenTable([
  ['towardPOI', COMP_HEAD_TOWARD_POI], ['towardsPOI', COMP_HEAD_TOWARDS_POI],
  ['followWayline', COMP_HEAD_VALID], ['manually', COMP_HEAD_VALID],
  ['fixed', COMP_HEAD_VALID], ['smoothTransition', COMP_HEAD_VALID],
]);
const TRIG_TOKENS = makeTokenTable([
  ['reachPoint', COMP_TRIG_REACH], ['betweenAdjacentPoints', COMP_TRIG_BETWEEN],
  ['multipleDistance', COMP_TRIG_MULT_DIST], ['multipleTiming', COMP_TRIG_MULT_TIME],
]);
const ACT_FUNC_TOKENS = makeTokenTable([
  ['gimbalEvenlyRotate', COMP_ACT_GIMBAL_EVENLY], ['gimbalRotate', COMP_ACT_GIMBAL_ROTATE],
  ['zoom', COMP_ACT_ZOOM], ['orientedShoot', COMP_ACT_ORIENTED_SHOOT], ['accurateShoot', COMP_ACT_ACCURATE_SHOOT],
  ['takePhoto', COMP_ACT_OTHER_VALID], ['startRecord', COMP_ACT_OTHER_VALID], ['stopRecord', COMP_ACT_OTHER_VALID],
  ['focus', COMP_ACT_OTHER_VALID], ['customDirName', COMP_ACT_OTHER_VALID], ['rotateYaw', COMP_ACT_OTHER_VALID],
  ['hover', COMP_ACT_OTHER_VALID], ['panoShot', COMP_ACT_OTHER_VALID], ['recordPointCloud', COMP_ACT_OTHER_VALID],
]);

function matchTrimmedTokenCode(
  buf: Uint8Array, start: number, end: number, table: TokenCodeEntry[], emptyCode: number, fallbackCode: number,
): number {
  while (start < end && (BYTE_FLAGS[buf[start]] & 8) !== 0) start++;
  while (end > start && (BYTE_FLAGS[buf[end - 1]] & 8) !== 0) end--;
  const l = end - start;
  if (l <= 0) return emptyCode;
  const c0 = buf[start];
  outer: for (let i = 0; i < table.length; i++) {
    const entry = table[i];
    if (entry.len !== l || entry.c0 !== c0) continue;
    for (let k = 1; k < l; k++) if (buf[start + k] !== entry.bytes[k]) continue outer;
    return entry.code;
  }
  return fallbackCode;
}

export function decodeComplianceSpan(buf: Uint8Array, folder: ComplianceWaylinesFolder, start: number, end: number): string | undefined {
  if (start === -1) return undefined;
  if (start <= -2) return folder.decodedOverrides ? folder.decodedOverrides[-start - 2] : '';
  return decodeTrimmedLeafBytes(buf, start, end);
}

type SoaField = CompF64Field | CompI32Field | CompU8Field;
type SoaSpec = readonly [SoaField, 0 | 1 | 2, number];
const parseSoa = (groups: ReadonlyArray<readonly [0 | 1 | 2, number, string]>): SoaSpec[] =>
  groups.flatMap(([k, f, s]) => s.split(' ').map((n) => [n as SoaField, k, f] as const));

const WP_SOA = parseSoa([
  [0, NaN, 'wpIndexVals wpExecHeights wpSpeeds wpGimbalPitch wpGimbalYaw'],
  [0, 0, 'wpLngs wpLats wpDampings'],
  [1, -1, 'wpIndexStarts wpSpeedStarts wpTurnStarts wpHeadStarts wpPoiStarts'],
  [1, 0, 'wpIndexEnds wpSpeedEnds wpTurnEnds wpHeadEnds wpPoiEnds'],
  [2, 0, 'wpCoordValid wpTurnModes wpHeadingPoi wpPoiValid wpHasGimbalHeading'],
]);
const AG_SOA = parseSoa([
  [0, NaN, 'agIds agStartIdx agEndIdx agTriggerParam'],
  [1, -1, 'agWpIdx agIdStarts agTriggerStarts'],
  [1, 0, 'pmAgOrder agIdEnds agTriggerEnds agActStart agActCount'],
  [2, 0, 'agTriggerCode'],
]);
const ACT_SOA = parseSoa([
  [0, NaN, 'actPitchAng actYawAng actFocalVals'],
  [1, -1, 'actFuncStarts actFocalStarts actMd5Starts'],
  [1, 0, 'actFuncEnds actFocalEnds actMd5Ends'],
  [2, 0, 'actFuncCode actUseFactor actPitchEn actYawEn'],
  [2, 1, 'actMd5ZeroOrEmpty'],
]);

function initOrGrowSoa(target: Record<string, unknown>, specs: readonly SoaSpec[], cap: number, grow: boolean): void {
  for (let i = 0; i < specs.length; i++) {
    const [key, kind, fill] = specs[i];
    if (grow) {
      target[key] = growTyped(target[key] as Int32Array | Float64Array | Uint8Array, cap, fill);
    } else {
      const arr = kind === 0 ? new Float64Array(cap) : kind === 1 ? new Int32Array(cap) : new Uint8Array(cap);
      if (fill !== 0) arr.fill(fill);
      target[key] = arr;
    }
  }
}

function createComplianceFolder(initWpCap = 128): ComplianceWaylinesFolder {
  const f: Record<string, unknown> = { pmCount: 0, agCount: 0, pmAgCount: 0, folderAgOrder: [], actCount: 0, decodedOverrides: null, extraGimbalChecks: null };
  initOrGrowSoa(f, WP_SOA, initWpCap, false);
  initOrGrowSoa(f, AG_SOA, initWpCap * 2, false);
  initOrGrowSoa(f, ACT_SOA, initWpCap * 2, false);
  return f as unknown as ComplianceWaylinesFolder;
}

function ensureSoaCap(f: ComplianceWaylinesFolder, idx: number, curLen: number, specs: readonly SoaSpec[]): void {
  if (idx >= curLen) initOrGrowSoa(f as unknown as Record<string, unknown>, specs, curLen * 2, true);
}

function allocCompAg(f: ComplianceWaylinesFolder, wpIdx: number): number {
  const gi = f.agCount;
  ensureSoaCap(f, gi, f.agIds.length, AG_SOA);
  f.agCount = gi + 1;
  f.agWpIdx[gi] = wpIdx;
  f.agActStart[gi] = f.actCount;
  if (wpIdx >= 0) f.pmAgOrder[f.pmAgCount++] = gi;
  else f.folderAgOrder.push(gi);
  return gi;
}

function setCompSpan(
  f: ComplianceWaylinesFolder, starts: Int32Array, ends: Int32Array, idx: number,
  rawStart: number, rawEnd: number, overrideStr: string | null,
): void {
  if (overrideStr !== null) {
    f.decodedOverrides ??= [];
    starts[idx] = -f.decodedOverrides.length - 2;
    f.decodedOverrides.push(overrideStr);
  } else {
    starts[idx] = rawStart;
    ends[idx] = rawEnd;
  }
}

function setCompNumSpan(
  f: ComplianceWaylinesFolder, vals: Float64Array, starts: Int32Array, ends: Int32Array, idx: number,
  buf: Uint8Array, s: number, e: number, ov: string | null, strictUint = false,
): void {
  vals[idx] = strictUint ? parseStrictUnsignedIntBytes(buf, s, e) : parseStrictNumberBytes(buf, s, e);
  setCompSpan(f, starts, ends, idx, s, e, ov);
}

function isInvalidOrZeroMd5Bytes(buf: Uint8Array, s: number, e: number): number {
  while (s < e && (BYTE_FLAGS[buf[s]] & 8) !== 0) s++;
  while (e > s && (BYTE_FLAGS[buf[e - 1]] & 8) !== 0) e--;
  if (e - s !== 32) return 1;
  let allZero = true;
  for (let k = s; k < e; k++) {
    const c = buf[k];
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) return 1;
    if (c !== 48) allZero = false;
  }
  return allZero ? 1 : 0;
}

const isOneByteNum = (b: Uint8Array, s: number, e: number): number => (parseStrictUnsignedIntBytes(b, s, e) === 1 ? 1 : 0);
const isNonZeroEnableNum = (b: Uint8Array, s: number, e: number): number => (parseStrictUnsignedIntBytes(b, s, e) === 0 ? 0 : 1);
const EMPTY_U8 = new Uint8Array(0);

/** Zero-object streaming W3C XML 1.0 validator + flat TypedArray `waylines.wpml` compliance extractor. */
export function parseWaylinesForComplianceBytes(
  buf: Uint8Array,
  options?: StructuredScanOptions,
): WpmlComplianceParseResult {
  const doc: ComplianceWaylinesDoc = { rootTag: '', hasDocument: false, missionConfig: {}, folders: [] };
  let curPmIdx = -1, curAgIdx = -1, curActIdx = -1;
  let curFolder: ComplianceWaylinesFolder | null = null;
  const scratchPair = new Float64Array(2);

  const assignComp = (st: WpmlDocScanState, tagId: number, b: Uint8Array, s: number, e: number, ov: string | null, elemDepth: number): void => {
    const ctx = st.ctx, od = st.ctxOpenDepth;
    if ((ctx & F_FOLDER) === 0) return;
    const f = curFolder!;
    if ((ctx & F_ACT) !== 0) {
      const ai = curActIdx;
      if ((ctx & F_APARAM) !== 0) {
        if (elemDepth !== od[TAG_ACTION_PARAM] + 1) return;
        switch (tagId) {
          case TAG_ACT_PITCH_EN: f.actPitchEn[ai] = (f.actPitchEn[ai] & ~3) | (isNonZeroEnableNum(b, s, e) ? 1 : 2); break;
          case TAG_ACT_PITCH_ANG: {
            const v = parseStrictNumberBytes(b, s, e);
            if ((f.actPitchEn[ai] & 4) !== 0) (f.extraGimbalChecks ??= []).push([f.agWpIdx[curAgIdx], ai, true, v]);
            else { f.actPitchEn[ai] |= 4; f.actPitchAng[ai] = v; }
            break;
          }
          case TAG_ACT_YAW_EN: f.actYawEn[ai] = (f.actYawEn[ai] & ~3) | (isNonZeroEnableNum(b, s, e) ? 1 : 2); break;
          case TAG_ACT_YAW_ANG: {
            const v = parseStrictNumberBytes(b, s, e);
            if ((f.actYawEn[ai] & 4) !== 0) (f.extraGimbalChecks ??= []).push([f.agWpIdx[curAgIdx], ai, false, v]);
            else { f.actYawEn[ai] |= 4; f.actYawAng[ai] = v; }
            break;
          }
          case TAG_ACT_FOCAL_LEN: setCompNumSpan(f, f.actFocalVals, f.actFocalStarts, f.actFocalEnds, ai, b, s, e, ov); break;
          case TAG_ACT_USE_FOCAL_FACTOR: f.actUseFactor[ai] = (f.actUseFactor[ai] & ~1) | isOneByteNum(b, s, e); break;
          case TAG_ACT_ORIENTED_MD5:
            f.actMd5ZeroOrEmpty[ai] = isInvalidOrZeroMd5Bytes(b, s, e);
            setCompSpan(f, f.actMd5Starts, f.actMd5Ends, ai, s, e, ov);
            break;
        }
      } else if (elemDepth === od[TAG_ACTION] + 1) {
        if (tagId === TAG_ACTION_FUNC) {
          f.actFuncCode[ai] = matchTrimmedTokenCode(b, s, e, ACT_FUNC_TOKENS, COMP_ACT_OTHER, COMP_ACT_OTHER);
          setCompSpan(f, f.actFuncStarts, f.actFuncEnds, ai, s, e, ov);
        } else if (tagId === TAG_ACTION_ID && Number.isNaN(parseStrictUnsignedIntBytes(b, s, e))) {
          f.actUseFactor[ai] |= 2;
        }
      }
      return;
    }

    if ((ctx & F_AG) !== 0) {
      const gi = curAgIdx;
      if ((ctx & F_TRIG) !== 0) {
        if (elemDepth !== od[TAG_ACTION_TRIGGER] + 1) return;
        if (tagId === TAG_ACTION_TRIGGER_TYPE) {
          f.agTriggerCode[gi] = matchTrimmedTokenCode(b, s, e, TRIG_TOKENS, COMP_TRIG_EMPTY, COMP_TRIG_OTHER);
          setCompSpan(f, f.agTriggerStarts, f.agTriggerEnds, gi, s, e, ov);
        } else if (tagId === TAG_ACTION_TRIGGER_PARAM) f.agTriggerParam[gi] = parseStrictNumberBytes(b, s, e);
      } else if (elemDepth === od[TAG_ACTION_GROUP] + 1) {
        if (tagId === TAG_ACTION_GROUP_ID) setCompNumSpan(f, f.agIds, f.agIdStarts, f.agIdEnds, gi, b, s, e, ov, true);
        else if (tagId === TAG_ACTION_GROUP_START) f.agStartIdx[gi] = parseStrictUnsignedIntBytes(b, s, e);
        else if (tagId === TAG_ACTION_GROUP_END) f.agEndIdx[gi] = parseStrictUnsignedIntBytes(b, s, e);
      }
      return;
    }

    if ((ctx & F_PM) !== 0) {
      const pi = curPmIdx;
      const sub = st.activePmSubTag;
      if (sub !== 0) {
        if (elemDepth !== st.activePmSubDepth + 1) return;
        if (sub === TAG_POINT) {
          if (tagId === TAG_COORDINATES) {
            if (parseLngLatPairBytes(b, s, e, scratchPair)) {
              f.wpCoordValid[pi] = 1; f.wpLngs[pi] = scratchPair[0]; f.wpLats[pi] = scratchPair[1];
            } else { f.wpCoordValid[pi] = 0; }
          }
        } else if (sub === TAG_TURN_PARAM) {
          if (tagId === TAG_WP_TURN_MODE) {
            f.wpTurnModes[pi] = matchTrimmedTokenCode(b, s, e, TURN_TOKENS, COMP_TURN_OTHER, COMP_TURN_OTHER);
            setCompSpan(f, f.wpTurnStarts, f.wpTurnEnds, pi, s, e, ov);
          } else if (tagId === TAG_WP_TURN_DAMPING) {
            f.wpDampings[pi] = parseStrictNumberBytes(b, s, e);
          }
        } else if (sub === TAG_HEADING_PARAM) {
          if (tagId === TAG_WP_HEADING_MODE) {
            f.wpHeadingPoi[pi] = matchTrimmedTokenCode(b, s, e, HEADING_MODE_TOKENS, COMP_HEAD_INVALID, COMP_HEAD_INVALID);
            setCompSpan(f, f.wpHeadStarts, f.wpHeadEnds, pi, s, e, ov);
          } else if (tagId === TAG_WP_POI_POINT) {
            f.wpPoiValid[pi] = isValidLatLngAltBytes(b, s, e, scratchPair) ? 1 : 0;
            setCompSpan(f, f.wpPoiStarts, f.wpPoiEnds, pi, s, e, ov);
          }
        } else if (sub === TAG_GIMBAL_HEADING_PARAM) {
          if (tagId === TAG_WP_GIMBAL_PITCH) {
            const v = parseStrictNumberBytes(b, s, e);
            if ((f.wpHasGimbalHeading[pi] & 2) !== 0) (f.extraGimbalChecks ??= []).push([pi, -1, true, v]);
            else { f.wpHasGimbalHeading[pi] |= 2; f.wpGimbalPitch[pi] = v; }
          } else if (tagId === TAG_WP_GIMBAL_YAW) {
            const v = parseStrictNumberBytes(b, s, e);
            if ((f.wpHasGimbalHeading[pi] & 4) !== 0) (f.extraGimbalChecks ??= []).push([pi, -1, false, v]);
            else { f.wpHasGimbalHeading[pi] |= 4; f.wpGimbalYaw[pi] = v; }
          }
        }
      } else if (elemDepth === od[TAG_PLACEMARK] + 1) {
        if (tagId === TAG_INDEX) setCompNumSpan(f, f.wpIndexVals, f.wpIndexStarts, f.wpIndexEnds, pi, b, s, e, ov, true);
        else if (tagId === TAG_EXECUTE_HEIGHT) f.wpExecHeights[pi] = parseStrictNumberBytes(b, s, e);
        else if (tagId === TAG_WAYPOINT_SPEED) setCompNumSpan(f, f.wpSpeeds, f.wpSpeedStarts, f.wpSpeedEnds, pi, b, s, e, ov);
      }
      return;
    }

    if (
      elemDepth === od[TAG_FOLDER] + 1 &&
      (tagId === TAG_EXECUTE_HEIGHT_MODE || tagId === TAG_AUTO_FLIGHT_SPEED || tagId === TAG_TEMPLATE_ID || tagId === TAG_WAYLINE_ID)
    ) {
      assignScopedProp(f, SC_FOLDER, tagId, ov ?? decodeTrimmedLeafBytes(b, s, e));
    }
  };

  return runWpmlDocScan(buf, doc, options, {
    wantDataName: false,
    detectExtendedData: false,
    pmSubMask: PM_SUB_MASK,
    skipPlacemarks: false,
    onFolder(sc) {
      const f = createComplianceFolder(128);
      doc.folders.push(f);
      if (!sc) curFolder = f;
    },
    onPlacemark(sc) {
      const pi = curFolder!.pmCount;
      ensureSoaCap(curFolder!, pi, curFolder!.wpIndexVals.length, WP_SOA);
      curFolder!.pmCount = pi + 1;
      if (!sc) curPmIdx = pi;
    },
    onActionGroup(inPm, sc) {
      const gi = allocCompAg(curFolder!, inPm ? curPmIdx : -1);
      if (!sc) curAgIdx = gi;
    },
    onAction(sc) {
      const ai = curFolder!.actCount;
      ensureSoaCap(curFolder!, ai, curFolder!.actFuncCode.length, ACT_SOA);
      curFolder!.actCount = ai + 1;
      curFolder!.agActCount[curAgIdx]++;
      if (!sc) curActIdx = ai;
    },
    onGimbalHeading() { curFolder!.wpHasGimbalHeading[curPmIdx] |= 1; },
    onLeaf(st, srcBuf, tagId, rawStart, rawEnd, flags, vBuf, elemDepth) {
      if (vBuf === null && (flags & 2) === 0) {
        assignComp(st, tagId, srcBuf, rawStart, rawEnd, null, elemDepth);
      } else {
        const val = decodeLeafValue(srcBuf, rawStart, rawEnd, flags, vBuf);
        const enc = val.length === 0 ? EMPTY_U8 : utf8Encoder.encode(val);
        assignComp(st, tagId, enc, 0, enc.length, val, elemDepth);
      }
    },
  });
}
