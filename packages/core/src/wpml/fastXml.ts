/**
 * High-speed, zero-DOM-bloat single-pass W3C XML 1.0 + DJI WPML 1.0.6 streaming
 * validator and structured extractor operating directly on UTF-8 `Uint8Array` bytes.
 *
 * Combines hybrid short-hop JS + native `Uint8Array.prototype.indexOf` (`memchr`)
 * scanning, an `Int32Array` tag-offset stack, integer `TagId` dispatch, pre-interned
 * WPML token strings, inline W3C XML 1.0 C0 / UTF-8 non-character validation for
 * Android `libexpat` parity, and direct population of typed WPML structures.
 */

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8');

/**
 * Maximum permitted XML element nesting depth (defense against billion-laughs /
 * stack-exhaustion nesting bombs; valid DJI WPML 1.0.6 documents nest <= 12 levels).
 */
export const MAX_XML_NESTING_DEPTH = 256;

const FAST_SUSPECT_XML10_CHAR_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/;

export const ILLEGAL_XML10_CHAR_TEST_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function hasIllegalXml10Chars(str: string): boolean {
  if (!FAST_SUSPECT_XML10_CHAR_RE.test(str)) {
    return false;
  }
  return ILLEGAL_XML10_CHAR_TEST_RE.test(str);
}

const C0_ILLEGAL_TABLE = new Uint8Array(32);
for (let i = 0; i < 32; i++) {
  if (i !== 0x09 && i !== 0x0a && i !== 0x0d) {
    C0_ILLEGAL_TABLE[i] = 1;
  }
}

/**
 * Checks a UTF-8 byte buffer for illegal W3C XML 1.0 §2.2 characters using
 * 16-byte `Uint32Array` SWAR word loads (~5 GB/s, zero heap allocations):
 * - C0 controls < 0x20 except TAB (0x09), LF (0x0A), CR (0x0D)
 * - UTF-8 encoded U+FFFE (EF BF BE) and U+FFFF (EF BF BF)
 * - UTF-8 encoded unpaired surrogates U+D800..U+DFFF (ED A0..BF xx)
 */
export function hasIllegalXml10Utf8Bytes(buf: Uint8Array): boolean {
  const len = buf.length;
  let byteIdx = 0;
  if ((buf.byteOffset & 3) === 0 && len >= 16) {
    const u32Len = len >>> 2;
    const u32 = new Uint32Array(buf.buffer, buf.byteOffset, u32Len);
    let wIdx = 0;
    const wLim = u32Len - 3;
    while (wIdx < wLim) {
      const w0 = u32[wIdx];
      const w1 = u32[wIdx + 1];
      const w2 = u32[wIdx + 2];
      const w3 = u32[wIdx + 3];
      if (((w0 | w1 | w2 | w3) & 0x80808080) === 0) {
        const lo =
          ((w0 - 0x20202020) |
            (w1 - 0x20202020) |
            (w2 - 0x20202020) |
            (w3 - 0x20202020)) &
          0x80808080;
        if (lo === 0) {
          wIdx += 4;
          continue;
        }
        if (((w0 - 0x20202020) & 0x80808080) !== 0) {
          const b0 = w0 & 0xff;
          const b1 = (w0 >>> 8) & 0xff;
          const b2 = (w0 >>> 16) & 0xff;
          const b3 = w0 >>> 24;
          if (
            (b0 < 32 && C0_ILLEGAL_TABLE[b0]) ||
            (b1 < 32 && C0_ILLEGAL_TABLE[b1]) ||
            (b2 < 32 && C0_ILLEGAL_TABLE[b2]) ||
            (b3 < 32 && C0_ILLEGAL_TABLE[b3])
          ) {
            return true;
          }
        }
        if (((w1 - 0x20202020) & 0x80808080) !== 0) {
          const b0 = w1 & 0xff;
          const b1 = (w1 >>> 8) & 0xff;
          const b2 = (w1 >>> 16) & 0xff;
          const b3 = w1 >>> 24;
          if (
            (b0 < 32 && C0_ILLEGAL_TABLE[b0]) ||
            (b1 < 32 && C0_ILLEGAL_TABLE[b1]) ||
            (b2 < 32 && C0_ILLEGAL_TABLE[b2]) ||
            (b3 < 32 && C0_ILLEGAL_TABLE[b3])
          ) {
            return true;
          }
        }
        if (((w2 - 0x20202020) & 0x80808080) !== 0) {
          const b0 = w2 & 0xff;
          const b1 = (w2 >>> 8) & 0xff;
          const b2 = (w2 >>> 16) & 0xff;
          const b3 = w2 >>> 24;
          if (
            (b0 < 32 && C0_ILLEGAL_TABLE[b0]) ||
            (b1 < 32 && C0_ILLEGAL_TABLE[b1]) ||
            (b2 < 32 && C0_ILLEGAL_TABLE[b2]) ||
            (b3 < 32 && C0_ILLEGAL_TABLE[b3])
          ) {
            return true;
          }
        }
        if (((w3 - 0x20202020) & 0x80808080) !== 0) {
          const b0 = w3 & 0xff;
          const b1 = (w3 >>> 8) & 0xff;
          const b2 = (w3 >>> 16) & 0xff;
          const b3 = w3 >>> 24;
          if (
            (b0 < 32 && C0_ILLEGAL_TABLE[b0]) ||
            (b1 < 32 && C0_ILLEGAL_TABLE[b1]) ||
            (b2 < 32 && C0_ILLEGAL_TABLE[b2]) ||
            (b3 < 32 && C0_ILLEGAL_TABLE[b3])
          ) {
            return true;
          }
        }
        wIdx += 4;
        continue;
      }
      const base = wIdx << 2;
      const end16 = base + 16;
      for (let i = base; i < end16; i++) {
        const b = buf[i];
        if (b < 0x20) {
          if (C0_ILLEGAL_TABLE[b]) return true;
        } else if (b === 0xed && i + 2 < len) {
          const b1 = buf[i + 1];
          if (b1 >= 0xa0 && b1 <= 0xbf) return true;
        } else if (b === 0xef && i + 2 < len && buf[i + 1] === 0xbf) {
          const b2 = buf[i + 2];
          if (b2 === 0xbe || b2 === 0xbf) return true;
        }
      }
      wIdx += 4;
    }
    byteIdx = wIdx << 2;
  }
  for (let i = byteIdx; i < len; i++) {
    const b = buf[i];
    if (b < 0x20) {
      if (C0_ILLEGAL_TABLE[b]) return true;
    } else if (b === 0xed && i + 2 < len) {
      const b1 = buf[i + 1];
      if (b1 >= 0xa0 && b1 <= 0xbf) return true;
    } else if (b === 0xef && i + 2 < len && buf[i + 1] === 0xbf) {
      const b2 = buf[i + 2];
      if (b2 === 0xbe || b2 === 0xbf) return true;
    }
  }
  return false;
}

export const FREE_TEXT_STRING_TAGS = new Set([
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

export const QUICK_NON_FINITE_SUBSTR_RE = /nan|infinity/i;
const NON_FINITE_TOKEN_RE = /(?:^|[\s,])(?:NaN|[+-]?Infinity)(?=$|[\s,])/i;

export function hasNonFiniteLeafTokenFallback(xml: string): boolean {
  if (!QUICK_NON_FINITE_SUBSTR_RE.test(xml)) {
    return false;
  }
  const withoutCdata = xml
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const leafTagRe =
    /<([A-Za-z_][\w:.-]*)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([^<]+)<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = leafTagRe.exec(withoutCdata)) !== null) {
    if (FREE_TEXT_STRING_TAGS.has(match[1])) {
      continue;
    }
    if (NON_FINITE_TOKEN_RE.test(match[2])) {
      return true;
    }
  }
  return false;
}

export interface ParsedWpmlAction {
  func?: string;
  actionUUID?: string;
  gimbalPitchRotateEnable?: string;
  gimbalPitchRotateAngle?: string;
  gimbalYawRotateEnable?: string;
  gimbalYawRotateAngle?: string;
  gimbalRollRotateEnable?: string;
  gimbalRollRotateAngle?: string;
  aircraftHeading?: string;
  focalLength?: string;
  isUseFocalFactor?: string;
  hoverTime?: string;
  fileSuffix?: string;
  directoryName?: string;
  payloadLensIndex?: string;
  panoShotSubMode?: string;
  orientedPhotoMode?: string;
  orientedFileMD5?: string;
}

export interface ParsedWpmlActionGroup {
  actionGroupId?: string;
  actionGroupStartIndex?: string;
  actionGroupEndIndex?: string;
  actionTriggerType?: string;
  actionTriggerParam?: string;
  actions: ParsedWpmlAction[];
}

export interface ParsedWpmlPlacemark {
  index?: string;
  pointCoordinates?: string;
  polygonCoordinates?: string;
  lineStringCoordinates?: string;
  executeHeight?: string;
  height?: string;
  ellipsoidHeight?: string;
  waypointSpeed?: string;
  useGlobalSpeed?: string;
  useStraightLine?: string;
  turnMode?: string;
  turnDampingDist?: string;
  headingMode?: string;
  headingAngle?: string;
  poiPoint?: string;
  hasGimbalHeadingParam: boolean;
  gimbalPitchAngle?: string;
  gimbalYawAngle?: string;
  gimbalPitchAngleDirect?: string;
  actionGroups: ParsedWpmlActionGroup[];
}

export interface ParsedWpmlFolder {
  templateType?: string;
  hasExtendedData: boolean;
  executeHeightMode?: string;
  autoFlightSpeed?: string;
  facadeWaylineEnable?: string;
  globalHeight?: string;
  globalWaypointTurnMode?: string;
  gimbalPitchMode?: string;
  coordHeightMode?: string;
  globalShootHeight?: string;
  orthoCameraOverlapH?: string;
  orthoCameraOverlapW?: string;
  direction?: string;
  margin?: string;
  elevationOptimizeEnable?: string;
  inclinedGimbalPitch?: string;
  inclinedFlightSpeed?: string;
  shootType?: string;
  leftExtend?: string;
  rightExtend?: string;
  cuttingDistance?: string;
  includeCenterEnable?: string;
  standoffDistance?: string;
  bottomHeight?: string;
  topHeight?: string;
  inclinationAngle?: string;
  radius?: string;
  targetDetectionTypes?: string;
  placemarks: ParsedWpmlPlacemark[];
  folderActionGroups: ParsedWpmlActionGroup[];
}

export interface ParsedWpmlMissionConfig {
  flyToWaylineMode?: string;
  finishAction?: string;
  exitOnRCLost?: string;
  executeRCLostAction?: string;
  takeOffSecurityHeight?: string;
  globalTransitionalSpeed?: string;
  globalRTHHeight?: string;
  takeOffRefPoint?: string;
  droneEnumValue?: string;
  droneSubEnumValue?: string;
  payloadEnumValue?: string;
  payloadSubEnumValue?: string;
  payloadPositionIndex?: string;
}

export interface ParsedWpmlRoot {
  rootTag: string;
  kmlXmlns?: string;
  kmlXmlnsWpml?: string;
  hasDocument: boolean;
  hasExtendedData: boolean;
  extendedMissionJson?: string;
  name?: string;
  author?: string;
  createTime?: string;
  updateTime?: string;
  missionConfig: ParsedWpmlMissionConfig;
  folders: ParsedWpmlFolder[];
}

// Byte flag table (0..255):
// bit 0 (1): valid XML NameChar (ASCII or UTF-8 >= 0x80)
// bit 1 (2): valid QName start byte (A-Z, a-z, _, or UTF-8 >= 0xC0)
// bit 2 (4): ':'
// bit 3 (8): XML whitespace (' ', '\t', '\n', '\r')
const BYTE_FLAGS = new Uint8Array(256);
// QNAME_START[c] = 1 for valid QName start byte (excluding ':')
const QNAME_START = new Uint8Array(256);
// QNAME_NO_COLON[c] = 1 for valid QName continuation byte (excluding ':')
const QNAME_NO_COLON = new Uint8Array(256);
{
  BYTE_FLAGS[9] = 8;
  BYTE_FLAGS[10] = 8;
  BYTE_FLAGS[13] = 8;
  BYTE_FLAGS[32] = 8;
  for (let c = 65; c <= 90; c++) {
    BYTE_FLAGS[c] = 3; // A-Z
    QNAME_START[c] = 1;
    QNAME_NO_COLON[c] = 1;
  }
  for (let c = 97; c <= 122; c++) {
    BYTE_FLAGS[c] = 3; // a-z
    QNAME_START[c] = 1;
    QNAME_NO_COLON[c] = 1;
  }
  BYTE_FLAGS[95] = 3; // _
  QNAME_START[95] = 1;
  QNAME_NO_COLON[95] = 1;
  for (let c = 48; c <= 57; c++) {
    BYTE_FLAGS[c] = 1; // 0-9
    QNAME_NO_COLON[c] = 1;
  }
  BYTE_FLAGS[45] = 1; // -
  QNAME_NO_COLON[45] = 1;
  BYTE_FLAGS[46] = 1; // .
  QNAME_NO_COLON[46] = 1;
  BYTE_FLAGS[58] = 5; // :
  for (let c = 0x80; c <= 0xbf; c++) {
    BYTE_FLAGS[c] = 1; // UTF-8 continuation bytes
    QNAME_NO_COLON[c] = 1;
  }
  for (let c = 0xc0; c <= 0xf7; c++) {
    BYTE_FLAGS[c] = 3; // UTF-8 lead bytes
    QNAME_START[c] = 1;
    QNAME_NO_COLON[c] = 1;
  }
}

// Pre-interned integer strings "0".."9999" so indices/IDs/booleans allocate 0 strings
const SMALL_INT_STRINGS: string[] = new Array(10000);
for (let i = 0; i < 10000; i++) {
  SMALL_INT_STRINGS[i] = String(i);
}

// Pre-interned frequent WPML enum values keyed by byte length
const INTERNED_ENUMS_BY_LEN: Array<Array<{ bytes: Uint8Array; str: string }> | undefined> = [];
{
  const commonTokens = [
    '0.00',
    '1.00',
    '1.20',
    'wide',
    'zoom',
    'ir',
    'time',
    'safely',
    'goHome',
    'goBack',
    'manual',
    'hover',
    'WGS84',
    'EGM96',
    'waypoint',
    'mapping2d',
    'mapping3d',
    'takePhoto',
    'towardPOI',
    'reachPoint',
    'gimbalRotate',
    'mappingStrip',
    'followWayline',
    'coordinateTurn',
    'multipleTiming',
    'smoothTransition',
    'multipleDistance',
    'executeLostAction',
    'relativeToStartPoint',
    'betweenAdjacentPoints',
    'realTimeFollowSurface',
    'toPointAndPassWithContinuityCurvature',
    'toPointAndStopWithContinuityCurvature',
    'toPointAndStopWithDiscontinuityCurvature',
    '00000000000000000000000000000000',
  ];
  for (const s of commonTokens) {
    const b = utf8Encoder.encode(s);
    if (!INTERNED_ENUMS_BY_LEN[b.length]) {
      INTERNED_ENUMS_BY_LEN[b.length] = [];
    }
    INTERNED_ENUMS_BY_LEN[b.length]!.push({ bytes: b, str: s });
  }
}

function asciiFromBytesFast(
  buf: Uint8Array,
  start: number,
  len: number,
): string {
  switch (len) {
    case 1:
      return String.fromCharCode(buf[start]);
    case 2:
      return String.fromCharCode(buf[start], buf[start + 1]);
    case 3:
      return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2]);
    case 4:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
      );
    case 5:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4],
      );
    case 6:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4],
        buf[start + 5],
      );
    case 7:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4],
        buf[start + 5],
        buf[start + 6],
      );
    case 8:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4],
        buf[start + 5],
        buf[start + 6],
        buf[start + 7],
      );
    default: {
      let out = '';
      let i = start;
      const end = start + len;
      while (i + 8 <= end) {
        out += String.fromCharCode(
          buf[i],
          buf[i + 1],
          buf[i + 2],
          buf[i + 3],
          buf[i + 4],
          buf[i + 5],
          buf[i + 6],
          buf[i + 7],
        );
        i += 8;
      }
      const rem = end - i;
      if (rem > 0) {
        out += asciiFromBytesFast(buf, i, rem);
      }
      return out;
    }
  }
}

function decodeTrimmedLeafBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): string {
  while (start < end && buf[start] <= 32) start++;
  while (end > start && buf[end - 1] <= 32) end--;
  const len = end - start;
  if (len <= 0) return '';

  // Fast path 1: 1..4 digit unsigned integer ("0", "1", ..., "9999") -> 0 allocation!
  if (len <= 4) {
    const b0 = buf[start];
    if (b0 >= 48 && b0 <= 57) {
      if (len === 1) return SMALL_INT_STRINGS[b0 - 48];
      // Preserve leading-zero strings like "001" faithfully!
      if (b0 !== 48) {
        let val = b0 - 48;
        let allDigits = true;
        for (let i = 1; i < len; i++) {
          const d = buf[start + i];
          if (d < 48 || d > 57) {
            allDigits = false;
            break;
          }
          val = val * 10 + (d - 48);
        }
        if (allDigits) return SMALL_INT_STRINGS[val];
      }
    }
  }

  // Fast path 2: Common WPML enum / constant token -> 0 allocation!
  if (len < INTERNED_ENUMS_BY_LEN.length) {
    const bucket = INTERNED_ENUMS_BY_LEN[len];
    if (bucket !== undefined) {
      const first = buf[start];
      const last = buf[end - 1];
      outer: for (let i = 0; i < bucket.length; i++) {
        const cand = bucket[i];
        const cb = cand.bytes;
        if (cb[0] !== first || cb[len - 1] !== last) continue;
        for (let k = 1; k < len - 1; k++) {
          if (cb[k] !== buf[start + k]) continue outer;
        }
        return cand.str;
      }
    }
  }

  // Fast path 3: Short pure-ASCII string (<= 48 bytes, e.g. "60.00", "113.9432000,22.5412000")
  // Batched String.fromCharCode avoids 22x ConsString allocations and C++ TextDecoder overhead
  if (len <= 48) {
    let ascii = true;
    for (let i = start; i < end; i++) {
      if (buf[i] >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      return asciiFromBytesFast(buf, start, len);
    }
  }

  return utf8Decoder.decode(buf.subarray(start, end));
}

function isAllXmlWhitespaceBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): boolean {
  for (let i = start; i < end; i++) {
    if ((BYTE_FLAGS[buf[i]] & 8) === 0) {
      return false;
    }
  }
  return true;
}

function scanXmlQNameBytes(
  buf: Uint8Array,
  start: number,
  limit: number,
): number {
  if (start >= limit) return -1;
  if (QNAME_START[buf[start]] === 0) return -1;
  let i = start + 1;
  while (
    i + 4 <= limit &&
    (QNAME_NO_COLON[buf[i]] &
      QNAME_NO_COLON[buf[i + 1]] &
      QNAME_NO_COLON[buf[i + 2]] &
      QNAME_NO_COLON[buf[i + 3]]) !==
      0
  ) {
    i += 4;
  }
  while (i < limit && QNAME_NO_COLON[buf[i]] !== 0) i++;
  if (i < limit && buf[i] === 58) {
    i++;
    const afterColon = i;
    while (
      i + 4 <= limit &&
      (QNAME_NO_COLON[buf[i]] &
        QNAME_NO_COLON[buf[i + 1]] &
        QNAME_NO_COLON[buf[i + 2]] &
        QNAME_NO_COLON[buf[i + 3]]) !==
        0
    ) {
      i += 4;
    }
    while (i < limit && QNAME_NO_COLON[buf[i]] !== 0) i++;
    if (i === afterColon) return -1;
    if (i < limit && buf[i] === 58) return -1;
  }
  return i;
}

function matchLitBytes(
  buf: Uint8Array,
  start: number,
  len: number,
  lit: string,
): boolean {
  if (len !== lit.length) return false;
  for (let i = 0; i < len; i++) {
    if (buf[start + i] !== lit.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Anchors on `>` (byte 62) rather than `]` (byte 93) so JSON arrays inside
 * `<![CDATA[{"waypoints":[{"actions":[]},...]}]]>` produce zero false-positive stops.
 */
function findCdataCloseBytes(buf: Uint8Array, from: number): number {
  const len = buf.length;
  if (from + 2 >= len) return -1;
  let idx = buf.indexOf(62, from + 2); // '>'
  while (idx !== -1) {
    if (buf[idx - 1] === 93 && buf[idx - 2] === 93) {
      return idx - 2;
    }
    idx = buf.indexOf(62, idx + 1);
  }
  return -1;
}

// Character-data byte flags:
// bit 0 (1): '&' (38) — entity validation & decoding required
// bit 1 (2): ']' (93) — check for forbidden unescaped "]]>" in CharData
// bit 2 (4): 'n' (110) or 'N' (78) — present in every NaN / Infinity token
const CHAR_DATA_FLAGS = new Uint8Array(256);
CHAR_DATA_FLAGS[38] = 1;
CHAR_DATA_FLAGS[93] = 2;
CHAR_DATA_FLAGS[78] = 4;
CHAR_DATA_FLAGS[110] = 4;

let lastCharDataErr = '';

/**
 * Scans an L1-hot character-data span `buf[start..end)` (between `>` and `<`) for:
 * - Unescaped `]]>` sequences (W3C XML 1.0 §2.4)
 * - Entity / character references `&...;`
 * - Presence of `'n'`/`'N'` (`bit 2 = 4`) for zero-decode `NaN`/`Infinity` detection
 * Returns `-1` on syntax error (`lastCharDataErr` set), otherwise stack flag bits (`2` for `&`, `4` for `n`/`N`).
 */
function scanCharDataSpanBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): number {
  let acc = 0;
  let i = start;
  while (i + 4 <= end) {
    const f =
      CHAR_DATA_FLAGS[buf[i]] |
      CHAR_DATA_FLAGS[buf[i + 1]] |
      CHAR_DATA_FLAGS[buf[i + 2]] |
      CHAR_DATA_FLAGS[buf[i + 3]];
    if (f !== 0) {
      acc |= f;
      if ((f & 2) !== 0) {
        for (let k = i; k < i + 4; k++) {
          if (
            buf[k] === 93 &&
            k + 2 < end &&
            buf[k + 1] === 93 &&
            buf[k + 2] === 62
          ) {
            lastCharDataErr = 'Unescaped "]]>" sequence in character data';
            return -1;
          }
        }
      }
    }
    i += 4;
  }
  while (i < end) {
    const f = CHAR_DATA_FLAGS[buf[i]];
    if (f !== 0) {
      acc |= f;
      if (
        (f & 2) !== 0 &&
        i + 2 < end &&
        buf[i + 1] === 93 &&
        buf[i + 2] === 62
      ) {
        lastCharDataErr = 'Unescaped "]]>" sequence in character data';
        return -1;
      }
    }
    i++;
  }
  if ((acc & 1) !== 0) {
    const entErr = validateEntitiesInBytes(buf, start, end);
    if (entErr !== null) {
      lastCharDataErr = entErr;
      return -1;
    }
  }
  return ((acc & 1) << 1) | (acc & 4);
}

/**
 * Pure-byte exact matcher for `(?:^|[\s,])(?:NaN|[+-]?Infinity)(?=$|[\s,])/i`.
 * Allocates zero strings.
 */
function hasNonFiniteTokenInBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): boolean {
  let i = start;
  while (i < end) {
    while (i < end && (buf[i] <= 32 || buf[i] === 44)) i++;
    const tokStart = i;
    while (i < end && buf[i] > 32 && buf[i] !== 44) i++;
    const tokLen = i - tokStart;
    if (tokLen === 3) {
      if (
        (buf[tokStart] | 32) === 110 &&
        (buf[tokStart + 1] | 32) === 97 &&
        (buf[tokStart + 2] | 32) === 110
      ) {
        return true;
      }
    } else if (tokLen === 8 || tokLen === 9) {
      let p = tokStart;
      if (tokLen === 9) {
        const sign = buf[p];
        if (sign !== 43 && sign !== 45) continue;
        p++;
      }
      if (
        (buf[p] | 32) === 105 &&
        (buf[p + 1] | 32) === 110 &&
        (buf[p + 2] | 32) === 102 &&
        (buf[p + 3] | 32) === 105 &&
        (buf[p + 4] | 32) === 110 &&
        (buf[p + 5] | 32) === 105 &&
        (buf[p + 6] | 32) === 116 &&
        (buf[p + 7] | 32) === 121
      ) {
        return true;
      }
    }
  }
  return false;
}

function findDoubleDashBytes(buf: Uint8Array, from: number): number {
  const len = buf.length;
  let idx = buf.indexOf(45, from); // '-'
  while (idx !== -1 && idx + 1 < len) {
    if (buf[idx + 1] === 45) {
      return idx;
    }
    idx = buf.indexOf(45, idx + 1);
  }
  return -1;
}

function findPiCloseBytes(buf: Uint8Array, from: number): number {
  const len = buf.length;
  let idx = buf.indexOf(63, from); // '?'
  while (idx !== -1 && idx + 1 < len) {
    if (buf[idx + 1] === 62) {
      return idx;
    }
    idx = buf.indexOf(63, idx + 1);
  }
  return -1;
}

function isValidXml10CodePoint(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function validateEntitiesInBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): string | null {
  let idx = buf.indexOf(38, start); // '&'
  while (idx !== -1 && idx < end) {
    const semi = buf.indexOf(59, idx + 1); // ';'
    if (semi === -1 || semi >= end || semi === idx + 1) {
      return 'Unescaped "&" or unclosed entity reference';
    }
    if (buf[idx + 1] === 35) {
      const c2 = buf[idx + 2];
      let cp = 0;
      if (c2 === 120 || c2 === 88) {
        if (semi === idx + 3) return 'Empty hex character reference';
        for (let k = idx + 3; k < semi; k++) {
          const d = buf[k];
          let v: number;
          if (d >= 48 && d <= 57) v = d - 48;
          else if (d >= 65 && d <= 70) v = d - 55;
          else if (d >= 97 && d <= 102) v = d - 87;
          else return 'Invalid hex digit in character reference';
          cp = cp * 16 + v;
          if (cp > 0x10ffff) return 'Character reference out of Unicode range';
        }
      } else {
        if (semi === idx + 2) return 'Empty decimal character reference';
        for (let k = idx + 2; k < semi; k++) {
          const d = buf[k];
          if (d < 48 || d > 57) {
            return 'Invalid digit in decimal character reference';
          }
          cp = cp * 10 + (d - 48);
          if (cp > 0x10ffff) return 'Character reference out of Unicode range';
        }
      }
      if (!isValidXml10CodePoint(cp)) {
        return `Illegal XML 1.0 character reference &#${cp};`;
      }
    } else {
      const elen = semi - (idx + 1);
      let ok = false;
      if (elen === 2) {
        ok =
          matchLitBytes(buf, idx + 1, 2, 'lt') ||
          matchLitBytes(buf, idx + 1, 2, 'gt');
      } else if (elen === 3) {
        ok = matchLitBytes(buf, idx + 1, 3, 'amp');
      } else if (elen === 4) {
        ok =
          matchLitBytes(buf, idx + 1, 4, 'quot') ||
          matchLitBytes(buf, idx + 1, 4, 'apos');
      }
      if (!ok) {
        return `Unknown XML entity "&${utf8Decoder.decode(buf.subarray(idx + 1, semi))};"`;
      }
    }
    idx = buf.indexOf(38, semi + 1);
  }
  return null;
}

export function decodeXmlEntities(str: string): string {
  let amp = str.indexOf('&');
  if (amp === -1) return str;
  let out = '';
  let last = 0;
  while (amp !== -1) {
    out += str.slice(last, amp);
    const semi = str.indexOf(';', amp + 1);
    if (semi === -1) {
      out += str.slice(amp);
      return out;
    }
    if (str.charCodeAt(amp + 1) === 35) {
      const c2 = str.charCodeAt(amp + 2);
      const cp =
        c2 === 120 || c2 === 88
          ? parseInt(str.slice(amp + 3, semi), 16)
          : parseInt(str.slice(amp + 2, semi), 10);
      out += String.fromCodePoint(cp);
    } else {
      const name = str.slice(amp + 1, semi);
      switch (name) {
        case 'amp':
          out += '&';
          break;
        case 'lt':
          out += '<';
          break;
        case 'gt':
          out += '>';
          break;
        case 'quot':
          out += '"';
          break;
        case 'apos':
          out += "'";
          break;
        default:
          out += `&${name};`;
          break;
      }
    }
    last = semi + 1;
    amp = str.indexOf('&', last);
  }
  if (last < str.length) {
    out += str.slice(last);
  }
  return out;
}

// Integer Tag IDs for zero-allocation WPML tag dispatch
const TAG_OTHER = 0;
const TAG_KML = 1;
const TAG_DOCUMENT = 2;
const TAG_EXTENDED_DATA = 3;
const TAG_DATA = 4;
const TAG_FOLDER = 5;
const TAG_MISSION_CONFIG = 6;
const TAG_DRONE_INFO = 7;
const TAG_PAYLOAD_INFO = 8;
const TAG_COORD_SYS_PARAM = 9;
const TAG_OVERLAP = 10;
const TAG_PLACEMARK = 11;
const TAG_POINT = 12;
const TAG_LINE_STRING = 13;
const TAG_LINEAR_RING = 14;
const TAG_TURN_PARAM = 15;
const TAG_HEADING_PARAM = 16;
const TAG_GIMBAL_HEADING_PARAM = 17;
const TAG_ACTION_GROUP = 18;
const TAG_ACTION_TRIGGER = 19;
const TAG_ACTION = 20;
const TAG_ACTION_PARAM = 21;

// Leaf tags
const TAG_NAME = 22;
const TAG_VALUE = 23;
const TAG_AUTHOR = 24;
const TAG_CREATE_TIME = 25;
const TAG_UPDATE_TIME = 26;
const TAG_FLY_TO_MODE = 27;
const TAG_FINISH_ACTION = 28;
const TAG_EXIT_ON_RC_LOST = 29;
const TAG_EXEC_RC_LOST_ACTION = 30;
const TAG_TAKEOFF_SEC_HEIGHT = 31;
const TAG_GLOBAL_TRANS_SPEED = 32;
const TAG_GLOBAL_RTH_HEIGHT = 33;
const TAG_TAKEOFF_REF_POINT = 34;
const TAG_DRONE_ENUM = 35;
const TAG_DRONE_SUB_ENUM = 36;
const TAG_PAYLOAD_ENUM = 37;
const TAG_PAYLOAD_SUB_ENUM = 38;
const TAG_PAYLOAD_POS_INDEX = 39;
const TAG_HEIGHT_MODE = 40;
const TAG_GLOBAL_SHOOT_HEIGHT = 41;
const TAG_ORTHO_OVERLAP_H = 42;
const TAG_ORTHO_OVERLAP_W = 43;
const TAG_TEMPLATE_TYPE = 44;
const TAG_EXECUTE_HEIGHT_MODE = 45;
const TAG_AUTO_FLIGHT_SPEED = 46;
const TAG_FACADE_ENABLE = 47;
const TAG_GLOBAL_HEIGHT = 48;
const TAG_GLOBAL_TURN_MODE = 49;
const TAG_GIMBAL_PITCH_MODE = 50;
const TAG_DIRECTION = 51;
const TAG_MARGIN = 52;
const TAG_ELEV_OPT_ENABLE = 53;
const TAG_INCLINED_PITCH = 54;
const TAG_INCLINED_SPEED = 55;
const TAG_SHOOT_TYPE = 56;
const TAG_LEFT_EXTEND = 57;
const TAG_RIGHT_EXTEND = 58;
const TAG_CUTTING_DISTANCE = 59;
const TAG_INCLUDE_CENTER = 60;
const TAG_STANDOFF_DIST = 61;
const TAG_BOTTOM_HEIGHT = 62;
const TAG_TOP_HEIGHT = 63;
const TAG_INCLINATION_ANGLE = 64;
const TAG_RADIUS = 65;
const TAG_TARGET_DET_TYPES = 66;
const TAG_COORDINATES = 67;
const TAG_WP_TURN_MODE = 68;
const TAG_WP_TURN_DAMPING = 69;
const TAG_WP_HEADING_MODE = 70;
const TAG_WP_HEADING_ANGLE = 71;
const TAG_WP_POI_POINT = 72;
const TAG_WP_GIMBAL_PITCH = 73;
const TAG_WP_GIMBAL_YAW = 74;
const TAG_INDEX = 75;
const TAG_EXECUTE_HEIGHT = 76;
const TAG_HEIGHT = 77;
const TAG_ELLIPSOID_HEIGHT = 78;
const TAG_WAYPOINT_SPEED = 79;
const TAG_USE_GLOBAL_SPEED = 80;
const TAG_USE_STRAIGHT_LINE = 81;
const TAG_GIMBAL_PITCH_DIRECT = 82;
const TAG_ACTION_GROUP_ID = 83;
const TAG_ACTION_GROUP_START = 84;
const TAG_ACTION_GROUP_END = 85;
const TAG_ACTION_TRIGGER_TYPE = 86;
const TAG_ACTION_TRIGGER_PARAM = 87;
const TAG_ACTION_FUNC = 88;
const TAG_ACTION_UUID = 89;
const TAG_ACT_PITCH_EN = 90;
const TAG_ACT_PITCH_ANG = 91;
const TAG_ACT_YAW_EN = 92;
const TAG_ACT_YAW_ANG = 93;
const TAG_ACT_ROLL_EN = 94;
const TAG_ACT_ROLL_ANG = 95;
const TAG_ACT_AIRCRAFT_HEADING = 96;
const TAG_ACT_FOCAL_LEN = 97;
const TAG_ACT_USE_FOCAL_FACTOR = 98;
const TAG_ACT_HOVER_TIME = 99;
const TAG_ACT_FILE_SUFFIX = 100;
const TAG_ACT_DIR_NAME = 101;
const TAG_ACT_LENS_INDEX = 102;
const TAG_ACT_PANO_MODE = 103;
const TAG_ACT_ORIENTED_MODE = 104;
const TAG_ACT_ORIENTED_MD5 = 105;

interface TagByteEntry {
  readonly bytes: Uint8Array;
  readonly id: number;
  readonly c0: number;
  readonly cMid: number;
  readonly cEnd: number;
}

const TAGS_BY_LEN: Array<TagByteEntry[] | undefined> = [];
{
  const defs: Array<[string, number]> = [
    ['kml', TAG_KML],
    ['Document', TAG_DOCUMENT],
    ['ExtendedData', TAG_EXTENDED_DATA],
    ['Data', TAG_DATA],
    ['Folder', TAG_FOLDER],
    ['wpml:missionConfig', TAG_MISSION_CONFIG],
    ['wpml:droneInfo', TAG_DRONE_INFO],
    ['wpml:payloadInfo', TAG_PAYLOAD_INFO],
    ['wpml:waylineCoordinateSysParam', TAG_COORD_SYS_PARAM],
    ['wpml:overlap', TAG_OVERLAP],
    ['Placemark', TAG_PLACEMARK],
    ['Point', TAG_POINT],
    ['LineString', TAG_LINE_STRING],
    ['LinearRing', TAG_LINEAR_RING],
    ['wpml:waypointTurnParam', TAG_TURN_PARAM],
    ['wpml:waypointHeadingParam', TAG_HEADING_PARAM],
    ['wpml:waypointGimbalHeadingParam', TAG_GIMBAL_HEADING_PARAM],
    ['wpml:actionGroup', TAG_ACTION_GROUP],
    ['wpml:actionTrigger', TAG_ACTION_TRIGGER],
    ['wpml:action', TAG_ACTION],
    ['wpml:actionActuatorFuncParam', TAG_ACTION_PARAM],
    ['name', TAG_NAME],
    ['value', TAG_VALUE],
    ['wpml:author', TAG_AUTHOR],
    ['wpml:createTime', TAG_CREATE_TIME],
    ['wpml:updateTime', TAG_UPDATE_TIME],
    ['wpml:flyToWaylineMode', TAG_FLY_TO_MODE],
    ['wpml:finishAction', TAG_FINISH_ACTION],
    ['wpml:exitOnRCLost', TAG_EXIT_ON_RC_LOST],
    ['wpml:executeRCLostAction', TAG_EXEC_RC_LOST_ACTION],
    ['wpml:takeOffSecurityHeight', TAG_TAKEOFF_SEC_HEIGHT],
    ['wpml:globalTransitionalSpeed', TAG_GLOBAL_TRANS_SPEED],
    ['wpml:globalRTHHeight', TAG_GLOBAL_RTH_HEIGHT],
    ['wpml:takeOffRefPoint', TAG_TAKEOFF_REF_POINT],
    ['wpml:droneEnumValue', TAG_DRONE_ENUM],
    ['wpml:droneSubEnumValue', TAG_DRONE_SUB_ENUM],
    ['wpml:payloadEnumValue', TAG_PAYLOAD_ENUM],
    ['wpml:payloadSubEnumValue', TAG_PAYLOAD_SUB_ENUM],
    ['wpml:payloadPositionIndex', TAG_PAYLOAD_POS_INDEX],
    ['wpml:heightMode', TAG_HEIGHT_MODE],
    ['wpml:globalShootHeight', TAG_GLOBAL_SHOOT_HEIGHT],
    ['wpml:orthoCameraOverlapH', TAG_ORTHO_OVERLAP_H],
    ['wpml:orthoCameraOverlapW', TAG_ORTHO_OVERLAP_W],
    ['wpml:templateType', TAG_TEMPLATE_TYPE],
    ['wpml:executeHeightMode', TAG_EXECUTE_HEIGHT_MODE],
    ['wpml:autoFlightSpeed', TAG_AUTO_FLIGHT_SPEED],
    ['wpml:facadeWaylineEnable', TAG_FACADE_ENABLE],
    ['wpml:globalHeight', TAG_GLOBAL_HEIGHT],
    ['wpml:globalWaypointTurnMode', TAG_GLOBAL_TURN_MODE],
    ['wpml:gimbalPitchMode', TAG_GIMBAL_PITCH_MODE],
    ['wpml:direction', TAG_DIRECTION],
    ['wpml:margin', TAG_MARGIN],
    ['wpml:elevationOptimizeEnable', TAG_ELEV_OPT_ENABLE],
    ['wpml:inclinedGimbalPitch', TAG_INCLINED_PITCH],
    ['wpml:inclinedFlightSpeed', TAG_INCLINED_SPEED],
    ['wpml:shootType', TAG_SHOOT_TYPE],
    ['wpml:leftExtend', TAG_LEFT_EXTEND],
    ['wpml:rightExtend', TAG_RIGHT_EXTEND],
    ['wpml:cuttingDistance', TAG_CUTTING_DISTANCE],
    ['wpml:includeCenterEnable', TAG_INCLUDE_CENTER],
    ['wpml:standoffDistance', TAG_STANDOFF_DIST],
    ['wpml:bottomHeight', TAG_BOTTOM_HEIGHT],
    ['wpml:topHeight', TAG_TOP_HEIGHT],
    ['wpml:inclinationAngle', TAG_INCLINATION_ANGLE],
    ['wpml:radius', TAG_RADIUS],
    ['wpml:targetDetectionTypes', TAG_TARGET_DET_TYPES],
    ['coordinates', TAG_COORDINATES],
    ['wpml:waypointTurnMode', TAG_WP_TURN_MODE],
    ['wpml:waypointTurnDampingDist', TAG_WP_TURN_DAMPING],
    ['wpml:waypointHeadingMode', TAG_WP_HEADING_MODE],
    ['wpml:waypointHeadingAngle', TAG_WP_HEADING_ANGLE],
    ['wpml:waypointPoiPoint', TAG_WP_POI_POINT],
    ['wpml:waypointGimbalPitchAngle', TAG_WP_GIMBAL_PITCH],
    ['wpml:waypointGimbalYawAngle', TAG_WP_GIMBAL_YAW],
    ['wpml:index', TAG_INDEX],
    ['wpml:executeHeight', TAG_EXECUTE_HEIGHT],
    ['wpml:height', TAG_HEIGHT],
    ['wpml:ellipsoidHeight', TAG_ELLIPSOID_HEIGHT],
    ['wpml:waypointSpeed', TAG_WAYPOINT_SPEED],
    ['wpml:useGlobalSpeed', TAG_USE_GLOBAL_SPEED],
    ['wpml:useStraightLine', TAG_USE_STRAIGHT_LINE],
    ['wpml:gimbalPitchAngle', TAG_GIMBAL_PITCH_DIRECT],
    ['wpml:actionGroupId', TAG_ACTION_GROUP_ID],
    ['wpml:actionGroupStartIndex', TAG_ACTION_GROUP_START],
    ['wpml:actionGroupEndIndex', TAG_ACTION_GROUP_END],
    ['wpml:actionTriggerType', TAG_ACTION_TRIGGER_TYPE],
    ['wpml:actionTriggerParam', TAG_ACTION_TRIGGER_PARAM],
    ['wpml:actionActuatorFunc', TAG_ACTION_FUNC],
    ['wpml:actionUUID', TAG_ACTION_UUID],
    ['wpml:gimbalPitchRotateEnable', TAG_ACT_PITCH_EN],
    ['wpml:gimbalPitchRotateAngle', TAG_ACT_PITCH_ANG],
    ['wpml:gimbalYawRotateEnable', TAG_ACT_YAW_EN],
    ['wpml:gimbalYawRotateAngle', TAG_ACT_YAW_ANG],
    ['wpml:gimbalRollRotateEnable', TAG_ACT_ROLL_EN],
    ['wpml:gimbalRollRotateAngle', TAG_ACT_ROLL_ANG],
    ['wpml:aircraftHeading', TAG_ACT_AIRCRAFT_HEADING],
    ['wpml:focalLength', TAG_ACT_FOCAL_LEN],
    ['wpml:isUseFocalFactor', TAG_ACT_USE_FOCAL_FACTOR],
    ['wpml:hoverTime', TAG_ACT_HOVER_TIME],
    ['wpml:fileSuffix', TAG_ACT_FILE_SUFFIX],
    ['wpml:directoryName', TAG_ACT_DIR_NAME],
    ['wpml:payloadLensIndex', TAG_ACT_LENS_INDEX],
    ['wpml:panoShotSubMode', TAG_ACT_PANO_MODE],
    ['wpml:orientedPhotoMode', TAG_ACT_ORIENTED_MODE],
    ['wpml:orientedFileMD5', TAG_ACT_ORIENTED_MD5],
  ];
  for (const [name, id] of defs) {
    const bytes = utf8Encoder.encode(name);
    const l = bytes.length;
    if (!TAGS_BY_LEN[l]) TAGS_BY_LEN[l] = [];
    TAGS_BY_LEN[l]!.push({
      bytes,
      id,
      c0: bytes[0],
      cMid: bytes[l >> 1],
      cEnd: bytes[l - 1],
    });
  }
}

function classifyWpmlTagBytes(
  buf: Uint8Array,
  nameStart: number,
  nameLen: number,
): number {
  if (nameLen >= TAGS_BY_LEN.length) return TAG_OTHER;
  const bucket = TAGS_BY_LEN[nameLen];
  if (bucket === undefined) return TAG_OTHER;
  const c0 = buf[nameStart];
  const cMid = buf[nameStart + (nameLen >> 1)];
  const cEnd = buf[nameStart + nameLen - 1];
  outer: for (let b = 0; b < bucket.length; b++) {
    const entry = bucket[b];
    if (entry.c0 !== c0 || entry.cEnd !== cEnd || entry.cMid !== cMid) {
      continue;
    }
    const tb = entry.bytes;
    for (let k = 1; k < nameLen - 1; k++) {
      if (buf[nameStart + k] !== tb[k]) {
        continue outer;
      }
    }
    return entry.id;
  }
  return TAG_OTHER;
}

export type WpmlWellFormedResult =
  | { ok: true; hasKmlDocument: boolean; extendedMissionJson?: string }
  | { ok: false; error: string };

export type WpmlParseResult =
  | {
      ok: true;
      doc: ParsedWpmlRoot;
      hasNonFiniteNumericLeaf: boolean;
    }
  | {
      ok: false;
      error: string;
      hasNonFiniteNumericLeaf: boolean;
    };

/**
 * Finds the next `<` (byte 60) starting at `pos`:
 * Uses 4x8-byte unrolled pure-JS loads first (covering 99.99% of WPML whitespace/leaf spans
 * with zero JS->C++ transition), falling back to SIMD `Uint8Array.prototype.indexOf` for >32B spans.
 */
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
    while (p < len) {
      if (buf[p] === 60) return p;
      p++;
    }
    return -1;
  }
  return buf.indexOf(60, p);
}

function bytesEqualFast(
  buf: Uint8Array,
  a: number,
  b: number,
  len: number,
): boolean {
  let k = 0;
  while (
    k + 4 <= len &&
    ((buf[a + k] ^ buf[b + k]) |
      (buf[a + k + 1] ^ buf[b + k + 1]) |
      (buf[a + k + 2] ^ buf[b + k + 2]) |
      (buf[a + k + 3] ^ buf[b + k + 3])) ===
      0
  ) {
    k += 4;
  }
  while (k < len) {
    if (buf[a + k] !== buf[b + k]) return false;
    k++;
  }
  return true;
}

/**
 * Zero-allocation UTF-8 `Uint8Array` W3C XML 1.0 well-formedness & `<kml><Document>`
 * validator. Optionally extracts `<Data name="openwayline:mission"><value>...</value></Data>`.
 */
export function validateWpmlBytesWellFormed(
  buf: Uint8Array,
  extractExtendedMission = false,
): WpmlWellFormedResult {
  const len = buf.length;
  if (len === 0) {
    return { ok: false, error: 'Empty XML document' };
  }

  // Optional UTF-8 BOM (EF BB BF)
  const bomEnd =
    len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let pos = bomEnd;
  let hasSeenRoot = false;
  let rootIsKml = false;
  let hasKmlDocument = false;

  let stackCap = 64;
  let stackStarts = new Int32Array(stackCap);
  let stackLens = new Int32Array(stackCap);
  let depth = 0;

  let inDocument = false;
  let inDocExtendedData = false;
  let inMissionData = false;
  let captureValue = false;
  let valueStart = 0;
  let valueBuf: string | null = null;
  let extendedMissionJson: string | undefined;

  while (pos < len) {
    const lt = findNextLtByte(buf, pos, len);

    if (lt === -1) {
      if (depth > 0) {
        const s = stackStarts[depth - 1];
        const l = stackLens[depth - 1];
        return {
          ok: false,
          error: `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
        };
      }
      if (!isAllXmlWhitespaceBytes(buf, pos, len)) {
        return {
          ok: false,
          error: 'Unexpected trailing character data after root element',
        };
      }
      pos = len;
      break;
    }

    if (lt > pos) {
      if (depth === 0) {
        if (!isAllXmlWhitespaceBytes(buf, pos, lt)) {
          return {
            ok: false,
            error: 'Unexpected character data outside root element',
          };
        }
      } else if (scanCharDataSpanBytes(buf, pos, lt) === -1) {
        return { ok: false, error: lastCharDataErr };
      }
    }

    if (lt + 1 >= len) {
      return { ok: false, error: 'Unexpected "<" at end of XML' };
    }
    const c1 = buf[lt + 1];

    // 1. Closing tag </name>
    if (c1 === 47) {
      if (depth === 0) {
        return { ok: false, error: 'Unexpected closing tag outside root' };
      }
      const expStart = stackStarts[depth - 1];
      const expLen = stackLens[depth - 1];
      const closeStart = lt + 2;
      const afterExp = closeStart + expLen;
      let gt = -1;

      if (
        afterExp < len &&
        buf[afterExp] === 62 &&
        bytesEqualFast(buf, expStart, closeStart, expLen)
      ) {
        gt = afterExp;
      }

      if (gt === -1) {
        const slowGt = buf.indexOf(62, closeStart);
        if (slowGt === -1) {
          return { ok: false, error: 'Unclosed closing tag' };
        }
        const nameEnd = scanXmlQNameBytes(buf, closeStart, slowGt);
        if (nameEnd === -1 || !isAllXmlWhitespaceBytes(buf, nameEnd, slowGt)) {
          return { ok: false, error: 'Malformed closing tag syntax' };
        }
        let match = nameEnd - closeStart === expLen;
        if (match) {
          for (let k = 0; k < expLen; k++) {
            if (buf[expStart + k] !== buf[closeStart + k]) {
              match = false;
              break;
            }
          }
        }
        if (!match) {
          return {
            ok: false,
            error: `Mismatched closing tag </${utf8Decoder.decode(buf.subarray(closeStart, nameEnd))}> (expected </${utf8Decoder.decode(buf.subarray(expStart, expStart + expLen))}>)`,
          };
        }
        gt = slowGt;
      }

      if (captureValue && depth === 5) {
        const tail = decodeXmlEntities(
          utf8Decoder.decode(buf.subarray(valueStart, lt)),
        );
        const full = valueBuf !== null ? valueBuf + tail : tail;
        extendedMissionJson = full.trim();
        captureValue = false;
        valueBuf = null;
      } else if (inMissionData && depth === 4) {
        inMissionData = false;
      } else if (inDocExtendedData && depth === 3) {
        inDocExtendedData = false;
      } else if (inDocument && depth === 2) {
        inDocument = false;
      }

      depth--;
      pos = gt + 1;
      continue;
    }

    // 2. Comment <!--...--> or CDATA <![CDATA[...]]>
    if (c1 === 33) {
      if (lt + 3 < len && buf[lt + 2] === 45 && buf[lt + 3] === 45) {
        const dd = findDoubleDashBytes(buf, lt + 4);
        if (dd === -1 || dd + 2 >= len || buf[dd + 2] !== 62) {
          return {
            ok: false,
            error: 'Malformed XML comment (unclosed or contains "--")',
          };
        }
        if (captureValue) {
          const seg = decodeXmlEntities(
            utf8Decoder.decode(buf.subarray(valueStart, lt)),
          );
          valueBuf = valueBuf !== null ? valueBuf + seg : seg;
          valueStart = dd + 3;
        }
        pos = dd + 3;
        continue;
      }
      if (lt + 9 <= len && matchLitBytes(buf, lt + 1, 8, '![CDATA[')) {
        if (depth === 0) {
          return { ok: false, error: 'CDATA section outside root element' };
        }
        const cdEnd = findCdataCloseBytes(buf, lt + 9);
        if (cdEnd === -1) {
          return { ok: false, error: 'Unclosed CDATA section' };
        }
        if (captureValue) {
          const before =
            lt > valueStart
              ? decodeXmlEntities(
                  utf8Decoder.decode(buf.subarray(valueStart, lt)),
                )
              : '';
          const cdataContent = utf8Decoder.decode(buf.subarray(lt + 9, cdEnd));
          valueBuf =
            (valueBuf !== null ? valueBuf : '') + before + cdataContent;
          valueStart = cdEnd + 3;
        }
        pos = cdEnd + 3;
        continue;
      }
      return {
        ok: false,
        error: 'Unsupported or malformed XML declaration ("<!")',
      };
    }

    // 3. Processing instruction / XML declaration <?...?>
    if (c1 === 63) {
      const piEnd = findPiCloseBytes(buf, lt + 2);
      if (piEnd === -1) {
        return { ok: false, error: 'Unclosed processing instruction' };
      }
      const targetEnd = scanXmlQNameBytes(buf, lt + 2, piEnd);
      if (
        targetEnd === -1 ||
        (targetEnd < piEnd && (BYTE_FLAGS[buf[targetEnd]] & 8) === 0)
      ) {
        return { ok: false, error: 'Malformed processing instruction target' };
      }
      if (
        targetEnd - (lt + 2) === 3 &&
        (buf[lt + 2] | 32) === 120 &&
        (buf[lt + 3] | 32) === 109 &&
        (buf[lt + 4] | 32) === 108 &&
        lt !== bomEnd
      ) {
        return {
          ok: false,
          error: 'XML declaration is only allowed at the start of the document',
        };
      }
      if (captureValue) {
        const seg = decodeXmlEntities(
          utf8Decoder.decode(buf.subarray(valueStart, lt)),
        );
        valueBuf = valueBuf !== null ? valueBuf + seg : seg;
        valueStart = piEnd + 2;
      }
      pos = piEnd + 2;
      continue;
    }

    // 4. Opening or self-closing element tag
    if (depth === 0 && hasSeenRoot) {
      return { ok: false, error: 'Multiple root elements in XML document' };
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlQNameBytes(buf, nameStart, len);
    if (nameEnd === -1 || nameEnd >= len) {
      return { ok: false, error: 'Malformed XML element tag name' };
    }
    const nameLen = nameEnd - nameStart;
    let gt = -1;
    let selfClosing = false;
    let dataNameAttr: string | undefined;

    const afterNameCode = buf[nameEnd];
    if (afterNameCode === 62) {
      gt = nameEnd;
    } else if (
      afterNameCode === 47 &&
      nameEnd + 1 < len &&
      buf[nameEnd + 1] === 62
    ) {
      gt = nameEnd + 1;
      selfClosing = true;
    } else if ((BYTE_FLAGS[afterNameCode] & 8) !== 0) {
      let cur = nameEnd + 1;
      let seenAttrs: Set<string> | null = null;
      const wantDataAttr =
        extractExtendedMission &&
        inDocExtendedData &&
        depth === 3 &&
        matchLitBytes(buf, nameStart, nameLen, 'Data');

      while (cur < len) {
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const cc = buf[cur];
        if (cc === 62) {
          gt = cur;
          break;
        }
        if (cc === 47) {
          if (cur + 1 >= len || buf[cur + 1] !== 62) {
            return { ok: false, error: 'Malformed self-closing tag "/>"' };
          }
          gt = cur + 1;
          selfClosing = true;
          break;
        }
        const aEnd = scanXmlQNameBytes(buf, cur, len);
        if (aEnd === -1) {
          return { ok: false, error: 'Invalid XML attribute name' };
        }
        const attrName = utf8Decoder.decode(buf.subarray(cur, aEnd));
        if (seenAttrs === null) seenAttrs = new Set();
        if (seenAttrs.has(attrName)) {
          return {
            ok: false,
            error: `Duplicate XML attribute "${attrName}"`,
          };
        }
        seenAttrs.add(attrName);

        cur = aEnd;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len || buf[cur] !== 61) {
          return { ok: false, error: `Missing "=" after attribute "${attrName}"` };
        }
        cur++;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const qCode = buf[cur];
        if (qCode !== 34 && qCode !== 39) {
          return {
            ok: false,
            error: `Unquoted value for attribute "${attrName}"`,
          };
        }
        const valStart = cur + 1;
        const qEnd = buf.indexOf(qCode, valStart);
        if (qEnd === -1) {
          return {
            ok: false,
            error: `Unclosed attribute quote for "${attrName}"`,
          };
        }
        let attrHasAmp = false;
        for (let k = valStart; k < qEnd; k++) {
          const vc = buf[k];
          if (vc === 60) {
            return {
              ok: false,
              error: `Illegal "<" inside attribute "${attrName}"`,
            };
          }
          if (vc === 38) attrHasAmp = true;
        }
        if (attrHasAmp) {
          const entErr = validateEntitiesInBytes(buf, valStart, qEnd);
          if (entErr !== null) {
            return { ok: false, error: entErr };
          }
        }
        if (wantDataAttr && attrName === 'name') {
          const rawVal = utf8Decoder.decode(buf.subarray(valStart, qEnd));
          dataNameAttr = attrHasAmp ? decodeXmlEntities(rawVal) : rawVal;
        }

        cur = qEnd + 1;
        if (cur < len) {
          const nextC = buf[cur];
          if (nextC !== 62 && nextC !== 47 && (BYTE_FLAGS[nextC] & 8) === 0) {
            return {
              ok: false,
              error: 'Missing whitespace between XML attributes',
            };
          }
        }
      }
      if (gt === -1) {
        return {
          ok: false,
          error: `Unclosed opening tag <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
        };
      }
    } else {
      return {
        ok: false,
        error: `Unexpected character after tag name <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
      };
    }

    if (captureValue) {
      captureValue = false;
      valueBuf = null;
    }

    if (depth === 0) {
      hasSeenRoot = true;
      rootIsKml = matchLitBytes(buf, nameStart, nameLen, 'kml');
    } else if (
      depth === 1 &&
      rootIsKml &&
      matchLitBytes(buf, nameStart, nameLen, 'Document')
    ) {
      hasKmlDocument = true;
      if (!selfClosing) inDocument = true;
    } else if (
      extractExtendedMission &&
      inDocument &&
      depth === 2 &&
      matchLitBytes(buf, nameStart, nameLen, 'ExtendedData') &&
      !selfClosing
    ) {
      inDocExtendedData = true;
    } else if (
      extractExtendedMission &&
      inDocExtendedData &&
      depth === 3 &&
      dataNameAttr === 'openwayline:mission' &&
      !selfClosing
    ) {
      inMissionData = true;
    } else if (
      extractExtendedMission &&
      inMissionData &&
      depth === 4 &&
      matchLitBytes(buf, nameStart, nameLen, 'value')
    ) {
      if (selfClosing) {
        extendedMissionJson = '';
      } else {
        captureValue = true;
        valueStart = gt + 1;
        valueBuf = null;
      }
    }

    if (!selfClosing) {
      if (depth >= MAX_XML_NESTING_DEPTH) {
        return {
          ok: false,
          error: `Maximum XML nesting depth (${MAX_XML_NESTING_DEPTH}) exceeded`,
        };
      }
      if (depth >= stackCap) {
        stackCap = Math.min(MAX_XML_NESTING_DEPTH, stackCap * 2);
        const ns = new Int32Array(stackCap);
        ns.set(stackStarts);
        stackStarts = ns;
        const nl = new Int32Array(stackCap);
        nl.set(stackLens);
        stackLens = nl;
      }
      stackStarts[depth] = nameStart;
      stackLens[depth] = nameLen;
      depth++;
    }

    pos = gt + 1;
  }

  if (!hasSeenRoot) {
    return { ok: false, error: 'Empty XML document: missing root element' };
  }
  if (depth > 0) {
    const s = stackStarts[depth - 1];
    const l = stackLens[depth - 1];
    return {
      ok: false,
      error: `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
    };
  }
  return { ok: true, hasKmlDocument, extendedMissionJson };
}

export function validateWpmlXmlWellFormed(
  xml: string,
  extractExtendedMission = false,
): WpmlWellFormedResult {
  return validateWpmlBytesWellFormed(
    utf8Encoder.encode(xml),
    extractExtendedMission,
  );
}

/**
 * Full single-pass UTF-8 `Uint8Array` W3C XML 1.0 validator + DJI WPML 1.0.6
 * Document / Folder / Placemark / ActionGroup structured builder.
 */
export function parseWpmlBytes(
  buf: Uint8Array,
  options?: {
    checkNonFiniteLeaves?: boolean;
    hasSuspectNonFinite?: boolean;
    skipPlacemarks?: boolean;
    rawXmlForFallback?: string;
  },
): WpmlParseResult {
  const checkNonFinite =
    Boolean(options?.checkNonFiniteLeaves) &&
    (options?.hasSuspectNonFinite ?? true);
  const skipPlacemarks = Boolean(options?.skipPlacemarks);
  let hasNonFiniteNumericLeaf = false;

  const failResult = (error: string): WpmlParseResult => ({
    ok: false,
    error,
    hasNonFiniteNumericLeaf:
      hasNonFiniteNumericLeaf ||
      (Boolean(options?.checkNonFiniteLeaves) &&
        hasNonFiniteLeafTokenFallback(
          options?.rawXmlForFallback ?? utf8Decoder.decode(buf),
        )),
  });

  const len = buf.length;
  if (len === 0) {
    return failResult('Empty XML document');
  }

  const doc: ParsedWpmlRoot = {
    rootTag: '',
    hasDocument: false,
    hasExtendedData: false,
    missionConfig: {},
    folders: [],
  };

  const bomEnd =
    len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let pos = bomEnd;
  let hasSeenRoot = false;

  let stackCap = 64;
  let stackStarts = new Int32Array(stackCap);
  let stackLens = new Int32Array(stackCap);
  let stackIds = new Int32Array(stackCap);
  let stackRawStarts = new Int32Array(stackCap);
  let stackFlags = new Uint8Array(stackCap);
  const stackValueBufs: Array<string | null> = new Array(stackCap).fill(null);
  const stackNonCdataBufs: Array<string | null> = new Array(stackCap).fill(null);
  let depth = 0;

  let inDocument = false;
  let inMissionConfig = false;
  let inDroneInfo = false;
  let inPayloadInfo = false;
  let inDocExtendedData = false;
  let currentDataName: string | undefined;

  let currentFolder: ParsedWpmlFolder | null = null;
  let inCoordSysParam = false;
  let inOverlap = false;
  let skippedPlacemarkDepth = -1;

  let currentPlacemark: ParsedWpmlPlacemark | null = null;
  let inPoint = false;
  let inLineString = false;
  let inLinearRing = false;
  let inTurnParam = false;
  let inHeadingParam = false;
  let inGimbalHeadingParam = false;

  let currentActionGroup: ParsedWpmlActionGroup | null = null;
  let inActionTrigger = false;
  let currentAction: ParsedWpmlAction | null = null;
  let inActionParam = false;

  const assignLeafById = (
    tagId: number,
    val: string,
    parentDepth: number,
  ): void => {
    if (inActionParam && currentAction !== null) {
      switch (tagId) {
        case TAG_ACTION_UUID:
          currentAction.actionUUID = val;
          break;
        case TAG_ACT_PITCH_EN:
          currentAction.gimbalPitchRotateEnable = val;
          break;
        case TAG_ACT_PITCH_ANG:
          currentAction.gimbalPitchRotateAngle = val;
          break;
        case TAG_ACT_YAW_EN:
          currentAction.gimbalYawRotateEnable = val;
          break;
        case TAG_ACT_YAW_ANG:
          currentAction.gimbalYawRotateAngle = val;
          break;
        case TAG_ACT_ROLL_EN:
          currentAction.gimbalRollRotateEnable = val;
          break;
        case TAG_ACT_ROLL_ANG:
          currentAction.gimbalRollRotateAngle = val;
          break;
        case TAG_ACT_AIRCRAFT_HEADING:
          currentAction.aircraftHeading = val;
          break;
        case TAG_ACT_FOCAL_LEN:
          currentAction.focalLength = val;
          break;
        case TAG_ACT_USE_FOCAL_FACTOR:
          currentAction.isUseFocalFactor = val;
          break;
        case TAG_ACT_HOVER_TIME:
          currentAction.hoverTime = val;
          break;
        case TAG_ACT_FILE_SUFFIX:
          currentAction.fileSuffix = val;
          break;
        case TAG_ACT_DIR_NAME:
          currentAction.directoryName = val;
          break;
        case TAG_ACT_LENS_INDEX:
          currentAction.payloadLensIndex = val;
          break;
        case TAG_ACT_PANO_MODE:
          currentAction.panoShotSubMode = val;
          break;
        case TAG_ACT_ORIENTED_MODE:
          currentAction.orientedPhotoMode = val;
          break;
        case TAG_ACT_ORIENTED_MD5:
          currentAction.orientedFileMD5 = val;
          break;
      }
      return;
    }

    if (currentAction !== null) {
      if (tagId === TAG_ACTION_FUNC) {
        currentAction.func = val;
      }
      return;
    }

    if (currentActionGroup !== null) {
      if (inActionTrigger) {
        if (tagId === TAG_ACTION_TRIGGER_TYPE) {
          currentActionGroup.actionTriggerType = val;
        } else if (tagId === TAG_ACTION_TRIGGER_PARAM) {
          currentActionGroup.actionTriggerParam = val;
        }
        return;
      }
      switch (tagId) {
        case TAG_ACTION_GROUP_ID:
          currentActionGroup.actionGroupId = val;
          break;
        case TAG_ACTION_GROUP_START:
          currentActionGroup.actionGroupStartIndex = val;
          break;
        case TAG_ACTION_GROUP_END:
          currentActionGroup.actionGroupEndIndex = val;
          break;
      }
      return;
    }

    if (currentPlacemark !== null) {
      if (tagId === TAG_COORDINATES) {
        if (inPoint) currentPlacemark.pointCoordinates = val;
        else if (inLinearRing) currentPlacemark.polygonCoordinates = val;
        else if (inLineString) currentPlacemark.lineStringCoordinates = val;
        return;
      }
      if (inTurnParam) {
        if (tagId === TAG_WP_TURN_MODE) {
          currentPlacemark.turnMode = val;
        } else if (tagId === TAG_WP_TURN_DAMPING) {
          currentPlacemark.turnDampingDist = val;
        }
        return;
      }
      if (inHeadingParam) {
        if (tagId === TAG_WP_HEADING_MODE) {
          currentPlacemark.headingMode = val;
        } else if (tagId === TAG_WP_HEADING_ANGLE) {
          currentPlacemark.headingAngle = val;
        } else if (tagId === TAG_WP_POI_POINT) {
          currentPlacemark.poiPoint = val;
        }
        return;
      }
      if (inGimbalHeadingParam) {
        if (tagId === TAG_WP_GIMBAL_PITCH) {
          currentPlacemark.gimbalPitchAngle = val;
        } else if (tagId === TAG_WP_GIMBAL_YAW) {
          currentPlacemark.gimbalYawAngle = val;
        }
        return;
      }
      switch (tagId) {
        case TAG_INDEX:
          currentPlacemark.index = val;
          break;
        case TAG_EXECUTE_HEIGHT:
          currentPlacemark.executeHeight = val;
          break;
        case TAG_HEIGHT:
          currentPlacemark.height = val;
          break;
        case TAG_ELLIPSOID_HEIGHT:
          currentPlacemark.ellipsoidHeight = val;
          break;
        case TAG_WAYPOINT_SPEED:
          currentPlacemark.waypointSpeed = val;
          break;
        case TAG_USE_GLOBAL_SPEED:
          currentPlacemark.useGlobalSpeed = val;
          break;
        case TAG_USE_STRAIGHT_LINE:
          currentPlacemark.useStraightLine = val;
          break;
        case TAG_GIMBAL_PITCH_DIRECT:
          currentPlacemark.gimbalPitchAngleDirect = val;
          break;
      }
      return;
    }

    if (currentFolder !== null) {
      if (inCoordSysParam) {
        if (tagId === TAG_HEIGHT_MODE) {
          currentFolder.coordHeightMode = val;
        } else if (tagId === TAG_GLOBAL_SHOOT_HEIGHT) {
          currentFolder.globalShootHeight = val;
        }
        return;
      }
      if (inOverlap) {
        if (tagId === TAG_ORTHO_OVERLAP_H) {
          currentFolder.orthoCameraOverlapH = val;
        } else if (tagId === TAG_ORTHO_OVERLAP_W) {
          currentFolder.orthoCameraOverlapW = val;
        }
        return;
      }
      switch (tagId) {
        case TAG_TEMPLATE_TYPE:
          currentFolder.templateType = val;
          break;
        case TAG_EXECUTE_HEIGHT_MODE:
          currentFolder.executeHeightMode = val;
          break;
        case TAG_AUTO_FLIGHT_SPEED:
          currentFolder.autoFlightSpeed = val;
          break;
        case TAG_FACADE_ENABLE:
          currentFolder.facadeWaylineEnable = val;
          break;
        case TAG_GLOBAL_HEIGHT:
          currentFolder.globalHeight = val;
          break;
        case TAG_GLOBAL_TURN_MODE:
          currentFolder.globalWaypointTurnMode = val;
          break;
        case TAG_GIMBAL_PITCH_MODE:
          currentFolder.gimbalPitchMode = val;
          break;
        case TAG_DIRECTION:
          currentFolder.direction = val;
          break;
        case TAG_MARGIN:
          currentFolder.margin = val;
          break;
        case TAG_ELEV_OPT_ENABLE:
          currentFolder.elevationOptimizeEnable = val;
          break;
        case TAG_INCLINED_PITCH:
          currentFolder.inclinedGimbalPitch = val;
          break;
        case TAG_INCLINED_SPEED:
          currentFolder.inclinedFlightSpeed = val;
          break;
        case TAG_SHOOT_TYPE:
          currentFolder.shootType = val;
          break;
        case TAG_LEFT_EXTEND:
          currentFolder.leftExtend = val;
          break;
        case TAG_RIGHT_EXTEND:
          currentFolder.rightExtend = val;
          break;
        case TAG_CUTTING_DISTANCE:
          currentFolder.cuttingDistance = val;
          break;
        case TAG_INCLUDE_CENTER:
          currentFolder.includeCenterEnable = val;
          break;
        case TAG_STANDOFF_DIST:
          currentFolder.standoffDistance = val;
          break;
        case TAG_BOTTOM_HEIGHT:
          currentFolder.bottomHeight = val;
          break;
        case TAG_TOP_HEIGHT:
          currentFolder.topHeight = val;
          break;
        case TAG_INCLINATION_ANGLE:
          currentFolder.inclinationAngle = val;
          break;
        case TAG_RADIUS:
          currentFolder.radius = val;
          break;
        case TAG_TARGET_DET_TYPES:
          currentFolder.targetDetectionTypes = val;
          break;
      }
      return;
    }

    if (inMissionConfig) {
      const cfg = doc.missionConfig;
      if (inDroneInfo) {
        if (tagId === TAG_DRONE_ENUM) cfg.droneEnumValue = val;
        else if (tagId === TAG_DRONE_SUB_ENUM) cfg.droneSubEnumValue = val;
        return;
      }
      if (inPayloadInfo) {
        if (tagId === TAG_PAYLOAD_ENUM) cfg.payloadEnumValue = val;
        else if (tagId === TAG_PAYLOAD_SUB_ENUM) cfg.payloadSubEnumValue = val;
        else if (tagId === TAG_PAYLOAD_POS_INDEX) {
          cfg.payloadPositionIndex = val;
        }
        return;
      }
      switch (tagId) {
        case TAG_FLY_TO_MODE:
          cfg.flyToWaylineMode = val;
          break;
        case TAG_FINISH_ACTION:
          cfg.finishAction = val;
          break;
        case TAG_EXIT_ON_RC_LOST:
          cfg.exitOnRCLost = val;
          break;
        case TAG_EXEC_RC_LOST_ACTION:
          cfg.executeRCLostAction = val;
          break;
        case TAG_TAKEOFF_SEC_HEIGHT:
          cfg.takeOffSecurityHeight = val;
          break;
        case TAG_GLOBAL_TRANS_SPEED:
          cfg.globalTransitionalSpeed = val;
          break;
        case TAG_GLOBAL_RTH_HEIGHT:
          cfg.globalRTHHeight = val;
          break;
        case TAG_TAKEOFF_REF_POINT:
          cfg.takeOffRefPoint = val;
          break;
      }
      return;
    }

    if (inDocExtendedData) {
      if (tagId === TAG_VALUE && currentDataName === 'openwayline:mission') {
        doc.extendedMissionJson = val;
      }
      return;
    }

    if (inDocument && parentDepth === 2) {
      switch (tagId) {
        case TAG_NAME:
          doc.name = val;
          break;
        case TAG_AUTHOR:
          doc.author = val;
          break;
        case TAG_CREATE_TIME:
          doc.createTime = val;
          break;
        case TAG_UPDATE_TIME:
          doc.updateTime = val;
          break;
      }
    }
  };

  while (pos < len) {
    const lt = findNextLtByte(buf, pos, len);

    if (lt === -1) {
      if (depth > 0) {
        const s = stackStarts[depth - 1];
        const l = stackLens[depth - 1];
        return failResult(
          `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
        );
      }
      if (!isAllXmlWhitespaceBytes(buf, pos, len)) {
        return failResult(
          'Unexpected trailing character data after root element',
        );
      }
      pos = len;
      break;
    }

    if (lt > pos) {
      if (depth === 0) {
        if (!isAllXmlWhitespaceBytes(buf, pos, lt)) {
          return failResult('Unexpected character data outside root element');
        }
      } else {
        const spanFlags = scanCharDataSpanBytes(buf, pos, lt);
        if (spanFlags === -1) {
          return failResult(lastCharDataErr);
        }
        if (spanFlags !== 0) {
          stackFlags[depth - 1] |= spanFlags;
        }
      }
    }

    if (lt + 1 >= len) {
      return failResult('Unexpected "<" at end of XML');
    }
    const c1 = buf[lt + 1];

    // 1. Closing tag </name>
    if (c1 === 47) {
      if (depth === 0) {
        return failResult('Unexpected closing tag outside root');
      }
      const topIdx = depth - 1;
      const expStart = stackStarts[topIdx];
      const expLen = stackLens[topIdx];
      const tagId = stackIds[topIdx];
      const closeStart = lt + 2;
      const afterExp = closeStart + expLen;
      let gt = -1;

      if (
        afterExp < len &&
        buf[afterExp] === 62 &&
        bytesEqualFast(buf, expStart, closeStart, expLen)
      ) {
        gt = afterExp;
      }

      if (gt === -1) {
        const slowGt = buf.indexOf(62, closeStart);
        if (slowGt === -1) {
          return failResult('Unclosed closing tag');
        }
        const nameEnd = scanXmlQNameBytes(buf, closeStart, slowGt);
        if (nameEnd === -1 || !isAllXmlWhitespaceBytes(buf, nameEnd, slowGt)) {
          return failResult('Malformed closing tag syntax');
        }
        let match = nameEnd - closeStart === expLen;
        if (match) {
          for (let k = 0; k < expLen; k++) {
            if (buf[expStart + k] !== buf[closeStart + k]) {
              match = false;
              break;
            }
          }
        }
        if (!match) {
          return failResult(
            `Mismatched closing tag </${utf8Decoder.decode(buf.subarray(closeStart, nameEnd))}> (expected </${utf8Decoder.decode(buf.subarray(expStart, expStart + expLen))}>)`,
          );
        }
        gt = slowGt;
      }

      const flags = stackFlags[topIdx];
      if ((flags & 1) === 0) {
        const rawStart = stackRawStarts[topIdx];
        const vBuf = stackValueBufs[topIdx];
        const ncBuf = stackNonCdataBufs[topIdx];

        if (checkNonFinite && !hasNonFiniteNumericLeaf && (flags & 4) !== 0) {
          let foundNonFinite = false;
          if (ncBuf === null) {
            foundNonFinite = hasNonFiniteTokenInBytes(buf, rawStart, lt);
          } else {
            const rawTail = decodeTrimmedLeafBytes(buf, rawStart, lt);
            const nonCdataText = ncBuf + rawTail;
            foundNonFinite =
              nonCdataText.length >= 3 && NON_FINITE_TOKEN_RE.test(nonCdataText);
          }
          if (
            foundNonFinite &&
            !FREE_TEXT_STRING_TAGS.has(
              utf8Decoder.decode(buf.subarray(expStart, expStart + expLen)),
            )
          ) {
            hasNonFiniteNumericLeaf = true;
          }
        }

        if (tagId >= TAG_NAME && skippedPlacemarkDepth === -1) {
          let val: string;
          if (vBuf !== null) {
            const tail = utf8Decoder.decode(buf.subarray(rawStart, lt));
            const decTail = (flags & 2) !== 0 ? decodeXmlEntities(tail) : tail;
            val = (vBuf + decTail).trim();
          } else if ((flags & 2) !== 0) {
            val = decodeXmlEntities(
              decodeTrimmedLeafBytes(buf, rawStart, lt),
            ).trim();
          } else {
            val = decodeTrimmedLeafBytes(buf, rawStart, lt);
          }
          assignLeafById(tagId, val, topIdx);
        }
      }

      if (stackValueBufs[topIdx] !== null || stackNonCdataBufs[topIdx] !== null) {
        stackValueBufs[topIdx] = null;
        stackNonCdataBufs[topIdx] = null;
      }

      if (skippedPlacemarkDepth === topIdx) {
        skippedPlacemarkDepth = -1;
      } else if (skippedPlacemarkDepth === -1) {
        switch (tagId) {
          case TAG_ACTION_PARAM:
            inActionParam = false;
            break;
          case TAG_ACTION:
            currentAction = null;
            break;
          case TAG_ACTION_TRIGGER:
            inActionTrigger = false;
            break;
          case TAG_ACTION_GROUP:
            currentActionGroup = null;
            break;
          case TAG_POINT:
            inPoint = false;
            break;
          case TAG_LINE_STRING:
            inLineString = false;
            break;
          case TAG_LINEAR_RING:
            inLinearRing = false;
            break;
          case TAG_TURN_PARAM:
            inTurnParam = false;
            break;
          case TAG_HEADING_PARAM:
            inHeadingParam = false;
            break;
          case TAG_GIMBAL_HEADING_PARAM:
            inGimbalHeadingParam = false;
            break;
          case TAG_PLACEMARK:
            if (depth === 4) currentPlacemark = null;
            break;
          case TAG_COORD_SYS_PARAM:
            inCoordSysParam = false;
            break;
          case TAG_OVERLAP:
            inOverlap = false;
            break;
          case TAG_FOLDER:
            if (depth === 3) currentFolder = null;
            break;
          case TAG_DRONE_INFO:
            inDroneInfo = false;
            break;
          case TAG_PAYLOAD_INFO:
            inPayloadInfo = false;
            break;
          case TAG_MISSION_CONFIG:
            inMissionConfig = false;
            break;
          case TAG_DATA:
            if (inDocExtendedData) currentDataName = undefined;
            break;
          case TAG_EXTENDED_DATA:
            if (depth === 3) inDocExtendedData = false;
            break;
          case TAG_DOCUMENT:
            if (depth === 2) inDocument = false;
            break;
        }
      }

      depth--;
      pos = gt + 1;
      continue;
    }

    // 2. Comment <!--...--> or CDATA <![CDATA[...]]>
    if (c1 === 33) {
      if (lt + 3 < len && buf[lt + 2] === 45 && buf[lt + 3] === 45) {
        const dd = findDoubleDashBytes(buf, lt + 4);
        if (dd === -1 || dd + 2 >= len || buf[dd + 2] !== 62) {
          return failResult(
            'Malformed XML comment (unclosed or contains "--")',
          );
        }
        if (depth > 0) {
          const topIdx = depth - 1;
          const flags = stackFlags[topIdx];
          if ((flags & 1) === 0) {
            const rawSeg = utf8Decoder.decode(
              buf.subarray(stackRawStarts[topIdx], lt),
            );
            const decSeg =
              (flags & 2) !== 0 ? decodeXmlEntities(rawSeg) : rawSeg;
            const prev = stackValueBufs[topIdx];
            stackValueBufs[topIdx] = prev !== null ? prev + decSeg : decSeg;
            if (checkNonFinite) {
              const prevNc = stackNonCdataBufs[topIdx];
              stackNonCdataBufs[topIdx] =
                prevNc !== null ? prevNc + rawSeg : rawSeg;
            }
            stackRawStarts[topIdx] = dd + 3;
            stackFlags[topIdx] = flags & ~2;
          }
        }
        pos = dd + 3;
        continue;
      }
      if (lt + 9 <= len && matchLitBytes(buf, lt + 1, 8, '![CDATA[')) {
        if (depth === 0) {
          return failResult('CDATA section outside root element');
        }
        const cdEnd = findCdataCloseBytes(buf, lt + 9);
        if (cdEnd === -1) {
          return failResult('Unclosed CDATA section');
        }
        const topIdx = depth - 1;
        const flags = stackFlags[topIdx];
        if ((flags & 1) === 0) {
          const rStart = stackRawStarts[topIdx];
          const rawBefore =
            lt > rStart ? utf8Decoder.decode(buf.subarray(rStart, lt)) : '';
          const decBefore =
            (flags & 2) !== 0 ? decodeXmlEntities(rawBefore) : rawBefore;
          const cdataContent = utf8Decoder.decode(buf.subarray(lt + 9, cdEnd));
          const prev = stackValueBufs[topIdx];
          stackValueBufs[topIdx] =
            (prev !== null ? prev : '') + decBefore + cdataContent;
          if (checkNonFinite) {
            const prevNc = stackNonCdataBufs[topIdx];
            stackNonCdataBufs[topIdx] =
              prevNc !== null ? prevNc + rawBefore : rawBefore;
          }
          stackRawStarts[topIdx] = cdEnd + 3;
          stackFlags[topIdx] = flags & ~2;
        }
        pos = cdEnd + 3;
        continue;
      }
      return failResult('Unsupported or malformed XML declaration ("<!")');
    }

    // 3. Processing instruction / XML declaration <?...?>
    if (c1 === 63) {
      const piEnd = findPiCloseBytes(buf, lt + 2);
      if (piEnd === -1) {
        return failResult('Unclosed processing instruction');
      }
      const targetEnd = scanXmlQNameBytes(buf, lt + 2, piEnd);
      if (
        targetEnd === -1 ||
        (targetEnd < piEnd && (BYTE_FLAGS[buf[targetEnd]] & 8) === 0)
      ) {
        return failResult('Malformed processing instruction target');
      }
      if (
        targetEnd - (lt + 2) === 3 &&
        (buf[lt + 2] | 32) === 120 &&
        (buf[lt + 3] | 32) === 109 &&
        (buf[lt + 4] | 32) === 108 &&
        lt !== bomEnd
      ) {
        return failResult(
          'XML declaration is only allowed at the start of the document',
        );
      }
      if (depth > 0) {
        const topIdx = depth - 1;
        const flags = stackFlags[topIdx];
        if ((flags & 1) === 0) {
          const rawSeg = utf8Decoder.decode(
            buf.subarray(stackRawStarts[topIdx], lt),
          );
          const decSeg = (flags & 2) !== 0 ? decodeXmlEntities(rawSeg) : rawSeg;
          const prev = stackValueBufs[topIdx];
          stackValueBufs[topIdx] = prev !== null ? prev + decSeg : decSeg;
          if (checkNonFinite) {
            const prevNc = stackNonCdataBufs[topIdx];
            stackNonCdataBufs[topIdx] =
              prevNc !== null ? prevNc + rawSeg : rawSeg;
          }
          stackRawStarts[topIdx] = piEnd + 2;
          stackFlags[topIdx] = flags & ~2;
        }
      }
      pos = piEnd + 2;
      continue;
    }

    // 4. Opening or self-closing element tag
    if (depth === 0 && hasSeenRoot) {
      return failResult('Multiple root elements in XML document');
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlQNameBytes(buf, nameStart, len);
    if (nameEnd === -1 || nameEnd >= len) {
      return failResult('Malformed XML element tag name');
    }
    const nameLen = nameEnd - nameStart;
    const tagId =
      skippedPlacemarkDepth !== -1
        ? TAG_OTHER
        : classifyWpmlTagBytes(buf, nameStart, nameLen);

    let gt = -1;
    let selfClosing = false;
    let attrXmlns: string | undefined;
    let attrXmlnsWpml: string | undefined;
    let attrNameVal: string | undefined;

    const afterNameCode = buf[nameEnd];
    if (afterNameCode === 62) {
      gt = nameEnd;
    } else if (
      afterNameCode === 47 &&
      nameEnd + 1 < len &&
      buf[nameEnd + 1] === 62
    ) {
      gt = nameEnd + 1;
      selfClosing = true;
    } else if ((BYTE_FLAGS[afterNameCode] & 8) !== 0) {
      let cur = nameEnd + 1;
      let seenAttrs: Set<string> | null = null;
      while (cur < len) {
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const cc = buf[cur];
        if (cc === 62) {
          gt = cur;
          break;
        }
        if (cc === 47) {
          if (cur + 1 >= len || buf[cur + 1] !== 62) {
            return failResult('Malformed self-closing tag "/>"');
          }
          gt = cur + 1;
          selfClosing = true;
          break;
        }
        const aEnd = scanXmlQNameBytes(buf, cur, len);
        if (aEnd === -1) {
          return failResult('Invalid XML attribute name');
        }
        const attrName = utf8Decoder.decode(buf.subarray(cur, aEnd));
        if (seenAttrs === null) seenAttrs = new Set();
        if (seenAttrs.has(attrName)) {
          return failResult(`Duplicate XML attribute "${attrName}"`);
        }
        seenAttrs.add(attrName);

        cur = aEnd;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len || buf[cur] !== 61) {
          return failResult(`Missing "=" after attribute "${attrName}"`);
        }
        cur++;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const qCode = buf[cur];
        if (qCode !== 34 && qCode !== 39) {
          return failResult(`Unquoted value for attribute "${attrName}"`);
        }
        const valStart = cur + 1;
        const qEnd = buf.indexOf(qCode, valStart);
        if (qEnd === -1) {
          return failResult(`Unclosed attribute quote for "${attrName}"`);
        }
        let attrHasAmp = false;
        for (let k = valStart; k < qEnd; k++) {
          const vc = buf[k];
          if (vc === 60) {
            return failResult(`Illegal "<" inside attribute "${attrName}"`);
          }
          if (vc === 38) attrHasAmp = true;
        }
        if (attrHasAmp) {
          const entErr = validateEntitiesInBytes(buf, valStart, qEnd);
          if (entErr !== null) {
            return failResult(entErr);
          }
        }
        if (depth === 0) {
          if (attrName === 'xmlns') {
            const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
            attrXmlns = attrHasAmp ? decodeXmlEntities(raw) : raw;
          } else if (attrName === 'xmlns:wpml') {
            const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
            attrXmlnsWpml = attrHasAmp ? decodeXmlEntities(raw) : raw;
          }
        } else if (tagId === TAG_DATA && attrName === 'name') {
          const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
          attrNameVal = attrHasAmp ? decodeXmlEntities(raw) : raw;
        }

        cur = qEnd + 1;
        if (cur < len) {
          const nextC = buf[cur];
          if (nextC !== 62 && nextC !== 47 && (BYTE_FLAGS[nextC] & 8) === 0) {
            return failResult('Missing whitespace between XML attributes');
          }
        }
      }
      if (gt === -1) {
        return failResult(
          `Unclosed opening tag <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
        );
      }
    } else {
      return failResult(
        `Unexpected character after tag name <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
      );
    }

    if (depth > 0) {
      stackFlags[depth - 1] |= 1;
    }

    // Enter element state
    if (depth === 0) {
      hasSeenRoot = true;
      doc.rootTag =
        tagId === TAG_KML
          ? 'kml'
          : utf8Decoder.decode(buf.subarray(nameStart, nameEnd));
      doc.kmlXmlns = attrXmlns;
      doc.kmlXmlnsWpml = attrXmlnsWpml;
    } else if (skippedPlacemarkDepth === -1) {
      if (depth === 1 && doc.rootTag === 'kml' && tagId === TAG_DOCUMENT) {
        doc.hasDocument = true;
        if (!selfClosing) inDocument = true;
      } else if (inDocument) {
        if (depth === 2) {
          switch (tagId) {
            case TAG_EXTENDED_DATA:
              doc.hasExtendedData = true;
              if (!selfClosing) inDocExtendedData = true;
              break;
            case TAG_MISSION_CONFIG:
              if (!selfClosing) inMissionConfig = true;
              break;
            case TAG_FOLDER: {
              const folder: ParsedWpmlFolder = {
                hasExtendedData: false,
                placemarks: [],
                folderActionGroups: [],
              };
              doc.folders.push(folder);
              if (!selfClosing) currentFolder = folder;
              break;
            }
          }
        } else if (inDocExtendedData && depth === 3 && tagId === TAG_DATA) {
          if (!selfClosing) currentDataName = attrNameVal;
        } else if (inMissionConfig && depth === 3) {
          if (tagId === TAG_DRONE_INFO && !selfClosing) {
            inDroneInfo = true;
          } else if (tagId === TAG_PAYLOAD_INFO && !selfClosing) {
            inPayloadInfo = true;
          }
        } else if (currentFolder !== null) {
          if (currentActionGroup !== null) {
            if (tagId === TAG_ACTION_TRIGGER && !selfClosing) {
              inActionTrigger = true;
            } else if (tagId === TAG_ACTION) {
              const act: ParsedWpmlAction = {};
              currentActionGroup.actions.push(act);
              if (!selfClosing) currentAction = act;
            } else if (
              currentAction !== null &&
              tagId === TAG_ACTION_PARAM &&
              !selfClosing
            ) {
              inActionParam = true;
            }
          } else if (currentPlacemark !== null) {
            switch (tagId) {
              case TAG_POINT:
                if (!selfClosing) inPoint = true;
                break;
              case TAG_LINE_STRING:
                if (!selfClosing) inLineString = true;
                break;
              case TAG_LINEAR_RING:
                if (!selfClosing) inLinearRing = true;
                break;
              case TAG_TURN_PARAM:
                if (!selfClosing) inTurnParam = true;
                break;
              case TAG_HEADING_PARAM:
                if (!selfClosing) inHeadingParam = true;
                break;
              case TAG_GIMBAL_HEADING_PARAM:
                currentPlacemark.hasGimbalHeadingParam = true;
                if (!selfClosing) inGimbalHeadingParam = true;
                break;
              case TAG_ACTION_GROUP: {
                const grp: ParsedWpmlActionGroup = { actions: [] };
                currentPlacemark.actionGroups.push(grp);
                if (!selfClosing) currentActionGroup = grp;
                break;
              }
            }
          } else if (depth === 3) {
            switch (tagId) {
              case TAG_EXTENDED_DATA:
                currentFolder.hasExtendedData = true;
                break;
              case TAG_COORD_SYS_PARAM:
                if (!selfClosing) inCoordSysParam = true;
                break;
              case TAG_OVERLAP:
                if (!selfClosing) inOverlap = true;
                break;
              case TAG_PLACEMARK: {
                if (skipPlacemarks) {
                  if (!selfClosing) skippedPlacemarkDepth = depth;
                } else {
                  const pm: ParsedWpmlPlacemark = {
                    hasGimbalHeadingParam: false,
                    actionGroups: [],
                  };
                  currentFolder.placemarks.push(pm);
                  if (!selfClosing) currentPlacemark = pm;
                }
                break;
              }
              case TAG_ACTION_GROUP: {
                if (!skipPlacemarks) {
                  const grp: ParsedWpmlActionGroup = { actions: [] };
                  currentFolder.folderActionGroups.push(grp);
                  if (!selfClosing) currentActionGroup = grp;
                }
                break;
              }
            }
          }
        }
      }
    }

    if (selfClosing) {
      if (tagId >= TAG_NAME && skippedPlacemarkDepth === -1) {
        assignLeafById(tagId, '', depth);
      }
    } else {
      if (depth >= MAX_XML_NESTING_DEPTH) {
        return failResult(
          `Maximum XML nesting depth (${MAX_XML_NESTING_DEPTH}) exceeded`,
        );
      }
      if (depth >= stackCap) {
        const oldCap = stackCap;
        stackCap = Math.min(MAX_XML_NESTING_DEPTH, stackCap * 2);
        const ns = new Int32Array(stackCap);
        ns.set(stackStarts);
        stackStarts = ns;
        const nl = new Int32Array(stackCap);
        nl.set(stackLens);
        stackLens = nl;
        const ni = new Int32Array(stackCap);
        ni.set(stackIds);
        stackIds = ni;
        const nr = new Int32Array(stackCap);
        nr.set(stackRawStarts);
        stackRawStarts = nr;
        const nf = new Uint8Array(stackCap);
        nf.set(stackFlags);
        stackFlags = nf;
        for (let k = oldCap; k < stackCap; k++) {
          stackValueBufs.push(null);
          stackNonCdataBufs.push(null);
        }
      }
      stackStarts[depth] = nameStart;
      stackLens[depth] = nameLen;
      stackIds[depth] = tagId;
      stackRawStarts[depth] = gt + 1;
      stackFlags[depth] = 0;
      stackValueBufs[depth] = null;
      stackNonCdataBufs[depth] = null;
      depth++;
    }

    pos = gt + 1;
  }

  if (!hasSeenRoot) {
    return failResult('Empty XML document: missing root element');
  }
  if (depth > 0) {
    const s = stackStarts[depth - 1];
    const l = stackLens[depth - 1];
    return failResult(
      `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
    );
  }
  return {
    ok: true,
    doc,
    hasNonFiniteNumericLeaf,
  };
}

export function parseWpmlXml(
  xml: string,
  options?: { checkNonFiniteLeaves?: boolean; skipPlacemarks?: boolean },
): WpmlParseResult {
  const hasSuspectNonFinite = Boolean(options?.checkNonFiniteLeaves)
    ? QUICK_NON_FINITE_SUBSTR_RE.test(xml)
    : false;
  return parseWpmlBytes(utf8Encoder.encode(xml), {
    ...options,
    hasSuspectNonFinite,
    rawXmlForFallback: xml,
  });
}

const POW10_TABLE = [
  1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000,
  10000000000,
];

/**
 * Zero-allocation IEEE-754 exact ASCII byte float parser matching `+str.trim()`.
 * Returns `NaN` on empty, non-numeric, or non-finite values.
 */
export function parseStrictNumberBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): number {
  while (start < end && buf[start] <= 32) start++;
  while (end > start && buf[end - 1] <= 32) end--;
  const len = end - start;
  if (len <= 0) return NaN;

  let i = start;
  let neg = false;
  const first = buf[i];
  if (first === 45) {
    neg = true;
    i++;
  } else if (first === 43) {
    i++;
  }
  if (i >= end) return NaN;

  let mantissa = 0;
  let digits = 0;
  let fracDigits = 0;
  let seenDot = false;

  while (i < end) {
    const c = buf[i];
    if (c >= 48 && c <= 57) {
      digits++;
      if (digits > 14) {
        // Fallback to native V8 StringToDouble for >14 significant digits
        const s = decodeTrimmedLeafBytes(buf, start, end);
        const n = +s;
        return Number.isFinite(n) ? n : NaN;
      }
      mantissa = mantissa * 10 + (c - 48);
      if (seenDot) {
        fracDigits++;
      }
    } else if (c === 46 && !seenDot) {
      seenDot = true;
    } else {
      // Scientific notation ('e'/'E'), hex ('0x'), or invalid chars -> exact JS fallback
      if (c === 101 || c === 69 || c === 120 || c === 88) {
        const s = decodeTrimmedLeafBytes(buf, start, end);
        const n = +s;
        return Number.isFinite(n) ? n : NaN;
      }
      return NaN;
    }
    i++;
  }

  if (digits === 0) return NaN;
  if (fracDigits > 10) {
    const s = decodeTrimmedLeafBytes(buf, start, end);
    const n = +s;
    return Number.isFinite(n) ? n : NaN;
  }
  const val = fracDigits === 0 ? mantissa : mantissa / POW10_TABLE[fracDigits];
  return neg ? -val : val;
}

function parseLngLatPairBytes(
  buf: Uint8Array,
  start: number,
  end: number,
  outPair: Float64Array,
): boolean {
  let c1 = -1;
  for (let i = start; i < end; i++) {
    if (buf[i] === 44) {
      c1 = i;
      break;
    }
  }
  if (c1 === -1) return false;
  let c2 = end;
  for (let i = c1 + 1; i < end; i++) {
    if (buf[i] === 44) {
      c2 = i;
      break;
    }
  }
  const lng = parseStrictNumberBytes(buf, start, c1);
  const lat = parseStrictNumberBytes(buf, c1 + 1, c2);
  if (
    !Number.isFinite(lng) ||
    !Number.isFinite(lat) ||
    lng < -180 ||
    lng > 180 ||
    lat < -90 ||
    lat > 90
  ) {
    return false;
  }
  outPair[0] = lng;
  outPair[1] = lat;
  return true;
}

function isValidLatLngAltBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): boolean {
  while (start < end && buf[start] <= 32) start++;
  while (end > start && buf[end - 1] <= 32) end--;
  if (start >= end) return false;
  let c1 = -1;
  for (let i = start; i < end; i++) {
    if (buf[i] === 44) {
      c1 = i;
      break;
    }
  }
  if (c1 === -1) return false;
  let c2 = -1;
  for (let i = c1 + 1; i < end; i++) {
    if (buf[i] === 44) {
      c2 = i;
      break;
    }
  }
  const lat = parseStrictNumberBytes(buf, start, c1);
  const lng = parseStrictNumberBytes(buf, c1 + 1, c2 === -1 ? end : c2);
  if (
    !Number.isFinite(lng) ||
    !Number.isFinite(lat) ||
    lng < -180 ||
    lng > 180 ||
    lat < -90 ||
    lat > 90
  ) {
    return false;
  }
  if (c2 !== -1) {
    let c3 = end;
    for (let i = c2 + 1; i < end; i++) {
      if (buf[i] === 44) {
        c3 = i;
        break;
      }
    }
    const alt = parseStrictNumberBytes(buf, c2 + 1, c3);
    if (!Number.isFinite(alt)) return false;
  }
  return true;
}

// Turn mode codes for zero-string compliance scan
export const COMP_TURN_OTHER = 0;
export const COMP_TURN_STOP_DISCONT = 1; // toPointAndStopWithDiscontinuityCurvature (len 40)
export const COMP_TURN_STOP_CONT = 2; // toPointAndStopWithContinuityCurvature (len 37)
export const COMP_TURN_PASS_CONT = 3; // toPointAndPassWithContinuityCurvature (len 37)
export const COMP_TURN_COORD = 4; // coordinateTurn (len 14)

// Trigger type codes
export const COMP_TRIG_EMPTY = 0;
export const COMP_TRIG_REACH = 1; // reachPoint (len 10)
export const COMP_TRIG_BETWEEN = 2; // betweenAdjacentPoints (len 21)
export const COMP_TRIG_MULT_DIST = 3; // multipleDistance (len 16)
export const COMP_TRIG_MULT_TIME = 4; // multipleTiming (len 14)
export const COMP_TRIG_OTHER = 5;

// Action func codes
export const COMP_ACT_OTHER = 0;
export const COMP_ACT_GIMBAL_ROTATE = 1; // gimbalRotate (len 12)
export const COMP_ACT_GIMBAL_EVENLY = 2; // gimbalEvenlyRotate (len 18)
export const COMP_ACT_ORIENTED_SHOOT = 3; // orientedShoot (len 13)
export const COMP_ACT_ACCURATE_SHOOT = 4; // accurateShoot (len 13)
export const COMP_ACT_ZOOM = 5; // zoom (len 4)

const BYTES_STOP_DISCONT = utf8Encoder.encode(
  'toPointAndStopWithDiscontinuityCurvature',
);
const BYTES_STOP_CONT = utf8Encoder.encode(
  'toPointAndStopWithContinuityCurvature',
);
const BYTES_PASS_CONT = utf8Encoder.encode(
  'toPointAndPassWithContinuityCurvature',
);
const BYTES_COORD_TURN = utf8Encoder.encode('coordinateTurn');
const BYTES_TOWARD_POI = utf8Encoder.encode('towardPOI');
const BYTES_TOWARDS_POI = utf8Encoder.encode('towardsPOI');
const BYTES_REACH_POINT = utf8Encoder.encode('reachPoint');
const BYTES_BETWEEN_ADJ = utf8Encoder.encode('betweenAdjacentPoints');
const BYTES_MULT_DIST = utf8Encoder.encode('multipleDistance');
const BYTES_MULT_TIME = utf8Encoder.encode('multipleTiming');
const BYTES_GIMBAL_ROT = utf8Encoder.encode('gimbalRotate');
const BYTES_GIMBAL_EVEN = utf8Encoder.encode('gimbalEvenlyRotate');
const BYTES_ORIENTED = utf8Encoder.encode('orientedShoot');
const BYTES_ACCURATE = utf8Encoder.encode('accurateShoot');
const BYTES_ZOOM = utf8Encoder.encode('zoom');

function matchPatternBytes(
  buf: Uint8Array,
  start: number,
  len: number,
  pat: Uint8Array,
): boolean {
  if (len !== pat.length) return false;
  for (let i = 0; i < len; i++) {
    if (buf[start + i] !== pat[i]) return false;
  }
  return true;
}

export interface ComplianceWaylinesFolder {
  executeHeightMode?: string;
  autoFlightSpeed?: string;
  pmCount: number;
  wpIndexVals: Float64Array;
  wpIndexStarts: Int32Array;
  wpIndexEnds: Int32Array;
  wpCoordValid: Uint8Array;
  wpLngs: Float64Array;
  wpLats: Float64Array;
  wpExecHeights: Float64Array;
  wpSpeeds: Float64Array;
  wpSpeedStarts: Int32Array;
  wpSpeedEnds: Int32Array;
  wpTurnModes: Uint8Array;
  wpTurnStarts: Int32Array;
  wpTurnEnds: Int32Array;
  wpDampings: Float64Array;
  wpHeadingPoi: Uint8Array;
  wpPoiValid: Uint8Array;
  wpPoiStarts: Int32Array;
  wpPoiEnds: Int32Array;
  wpHasGimbalHeading: Uint8Array;
  wpGimbalPitch: Float64Array;
  wpGimbalYaw: Float64Array;

  agCount: number;
  pmAgOrder: Int32Array;
  pmAgCount: number;
  folderAgOrder: number[];
  agWpIdx: Int32Array;
  agIds: Float64Array;
  agIdStarts: Int32Array;
  agIdEnds: Int32Array;
  agStartIdx: Float64Array;
  agEndIdx: Float64Array;
  agTriggerCode: Uint8Array;
  agTriggerStarts: Int32Array;
  agTriggerEnds: Int32Array;
  agTriggerParam: Float64Array;
  agActStart: Int32Array;
  agActCount: Int32Array;

  actCount: number;
  actFuncCode: Uint8Array;
  actPitchEn: Uint8Array;
  actPitchAng: Float64Array;
  actYawEn: Uint8Array;
  actYawAng: Float64Array;
  actFocalVals: Float64Array;
  actFocalStarts: Int32Array;
  actFocalEnds: Int32Array;
  actUseFactor: Uint8Array;
  actMd5ZeroOrEmpty: Uint8Array;
  actMd5Starts: Int32Array;
  actMd5Ends: Int32Array;

  decodedOverrides: string[] | null;
}

export interface ComplianceWaylinesDoc {
  rootTag: string;
  kmlXmlns?: string;
  kmlXmlnsWpml?: string;
  hasDocument: boolean;
  missionConfig: ParsedWpmlMissionConfig;
  folders: ComplianceWaylinesFolder[];
}

export type WpmlComplianceParseResult =
  | {
      ok: true;
      doc: ComplianceWaylinesDoc;
      hasNonFiniteNumericLeaf: boolean;
    }
  | {
      ok: false;
      error: string;
      hasNonFiniteNumericLeaf: boolean;
    };

export function decodeComplianceSpan(
  buf: Uint8Array,
  folder: ComplianceWaylinesFolder,
  start: number,
  end: number,
): string | undefined {
  if (start === -1) return undefined;
  if (start <= -2) {
    return folder.decodedOverrides ? folder.decodedOverrides[-start - 2] : '';
  }
  return decodeTrimmedLeafBytes(buf, start, end);
}

function growF64(arr: Float64Array, newCap: number, fillVal: number): Float64Array {
  const next = new Float64Array(newCap);
  next.set(arr);
  if (fillVal !== 0) next.fill(fillVal, arr.length);
  return next;
}

function growI32(arr: Int32Array, newCap: number, fillVal: number): Int32Array {
  const next = new Int32Array(newCap);
  next.set(arr);
  if (fillVal !== 0) next.fill(fillVal, arr.length);
  return next;
}

function growU8(arr: Uint8Array, newCap: number, fillVal = 0): Uint8Array {
  const next = new Uint8Array(newCap);
  next.set(arr);
  if (fillVal !== 0) next.fill(fillVal, arr.length);
  return next;
}

function createComplianceFolder(initWpCap = 128): ComplianceWaylinesFolder {
  const agCap = initWpCap * 2;
  const actCap = initWpCap * 2;
  return {
    pmCount: 0,
    wpIndexVals: new Float64Array(initWpCap).fill(NaN),
    wpIndexStarts: new Int32Array(initWpCap).fill(-1),
    wpIndexEnds: new Int32Array(initWpCap),
    wpCoordValid: new Uint8Array(initWpCap),
    wpLngs: new Float64Array(initWpCap),
    wpLats: new Float64Array(initWpCap),
    wpExecHeights: new Float64Array(initWpCap).fill(NaN),
    wpSpeeds: new Float64Array(initWpCap).fill(NaN),
    wpSpeedStarts: new Int32Array(initWpCap).fill(-1),
    wpSpeedEnds: new Int32Array(initWpCap),
    wpTurnModes: new Uint8Array(initWpCap),
    wpTurnStarts: new Int32Array(initWpCap).fill(-1),
    wpTurnEnds: new Int32Array(initWpCap),
    wpDampings: new Float64Array(initWpCap),
    wpHeadingPoi: new Uint8Array(initWpCap),
    wpPoiValid: new Uint8Array(initWpCap),
    wpPoiStarts: new Int32Array(initWpCap).fill(-1),
    wpPoiEnds: new Int32Array(initWpCap),
    wpHasGimbalHeading: new Uint8Array(initWpCap),
    wpGimbalPitch: new Float64Array(initWpCap).fill(NaN),
    wpGimbalYaw: new Float64Array(initWpCap).fill(NaN),

    agCount: 0,
    pmAgOrder: new Int32Array(agCap),
    pmAgCount: 0,
    folderAgOrder: [],
    agWpIdx: new Int32Array(agCap).fill(-1),
    agIds: new Float64Array(agCap).fill(NaN),
    agIdStarts: new Int32Array(agCap).fill(-1),
    agIdEnds: new Int32Array(agCap),
    agStartIdx: new Float64Array(agCap).fill(NaN),
    agEndIdx: new Float64Array(agCap).fill(NaN),
    agTriggerCode: new Uint8Array(agCap),
    agTriggerStarts: new Int32Array(agCap).fill(-1),
    agTriggerEnds: new Int32Array(agCap),
    agTriggerParam: new Float64Array(agCap).fill(NaN),
    agActStart: new Int32Array(agCap),
    agActCount: new Int32Array(agCap),

    actCount: 0,
    actFuncCode: new Uint8Array(actCap),
    actPitchEn: new Uint8Array(actCap),
    actPitchAng: new Float64Array(actCap).fill(NaN),
    actYawEn: new Uint8Array(actCap),
    actYawAng: new Float64Array(actCap).fill(NaN),
    actFocalVals: new Float64Array(actCap).fill(NaN),
    actFocalStarts: new Int32Array(actCap).fill(-1),
    actFocalEnds: new Int32Array(actCap),
    actUseFactor: new Uint8Array(actCap),
    actMd5ZeroOrEmpty: new Uint8Array(actCap).fill(1),
    actMd5Starts: new Int32Array(actCap).fill(-1),
    actMd5Ends: new Int32Array(actCap),

    decodedOverrides: null,
  };
}

function ensureWpCap(f: ComplianceWaylinesFolder, idx: number): void {
  const cap = f.wpIndexVals.length;
  if (idx < cap) return;
  const next = cap * 2;
  f.wpIndexVals = growF64(f.wpIndexVals, next, NaN);
  f.wpIndexStarts = growI32(f.wpIndexStarts, next, -1);
  f.wpIndexEnds = growI32(f.wpIndexEnds, next, 0);
  f.wpCoordValid = growU8(f.wpCoordValid, next);
  f.wpLngs = growF64(f.wpLngs, next, 0);
  f.wpLats = growF64(f.wpLats, next, 0);
  f.wpExecHeights = growF64(f.wpExecHeights, next, NaN);
  f.wpSpeeds = growF64(f.wpSpeeds, next, NaN);
  f.wpSpeedStarts = growI32(f.wpSpeedStarts, next, -1);
  f.wpSpeedEnds = growI32(f.wpSpeedEnds, next, 0);
  f.wpTurnModes = growU8(f.wpTurnModes, next);
  f.wpTurnStarts = growI32(f.wpTurnStarts, next, -1);
  f.wpTurnEnds = growI32(f.wpTurnEnds, next, 0);
  f.wpDampings = growF64(f.wpDampings, next, 0);
  f.wpHeadingPoi = growU8(f.wpHeadingPoi, next);
  f.wpPoiValid = growU8(f.wpPoiValid, next);
  f.wpPoiStarts = growI32(f.wpPoiStarts, next, -1);
  f.wpPoiEnds = growI32(f.wpPoiEnds, next, 0);
  f.wpHasGimbalHeading = growU8(f.wpHasGimbalHeading, next);
  f.wpGimbalPitch = growF64(f.wpGimbalPitch, next, NaN);
  f.wpGimbalYaw = growF64(f.wpGimbalYaw, next, NaN);
}

function ensureAgCap(f: ComplianceWaylinesFolder, idx: number): void {
  const cap = f.agIds.length;
  if (idx < cap) return;
  const next = cap * 2;
  f.pmAgOrder = growI32(f.pmAgOrder, next, 0);
  f.agWpIdx = growI32(f.agWpIdx, next, -1);
  f.agIds = growF64(f.agIds, next, NaN);
  f.agIdStarts = growI32(f.agIdStarts, next, -1);
  f.agIdEnds = growI32(f.agIdEnds, next, 0);
  f.agStartIdx = growF64(f.agStartIdx, next, NaN);
  f.agEndIdx = growF64(f.agEndIdx, next, NaN);
  f.agTriggerCode = growU8(f.agTriggerCode, next);
  f.agTriggerStarts = growI32(f.agTriggerStarts, next, -1);
  f.agTriggerEnds = growI32(f.agTriggerEnds, next, 0);
  f.agTriggerParam = growF64(f.agTriggerParam, next, NaN);
  f.agActStart = growI32(f.agActStart, next, 0);
  f.agActCount = growI32(f.agActCount, next, 0);
}

function ensureActCap(f: ComplianceWaylinesFolder, idx: number): void {
  const cap = f.actFuncCode.length;
  if (idx < cap) return;
  const next = cap * 2;
  f.actFuncCode = growU8(f.actFuncCode, next);
  f.actPitchEn = growU8(f.actPitchEn, next);
  f.actPitchAng = growF64(f.actPitchAng, next, NaN);
  f.actYawEn = growU8(f.actYawEn, next);
  f.actYawAng = growF64(f.actYawAng, next, NaN);
  f.actFocalVals = growF64(f.actFocalVals, next, NaN);
  f.actFocalStarts = growI32(f.actFocalStarts, next, -1);
  f.actFocalEnds = growI32(f.actFocalEnds, next, 0);
  f.actUseFactor = growU8(f.actUseFactor, next);
  f.actMd5ZeroOrEmpty = growU8(f.actMd5ZeroOrEmpty, next, 1);
  f.actMd5Starts = growI32(f.actMd5Starts, next, -1);
  f.actMd5Ends = growI32(f.actMd5Ends, next, 0);
}

/**
 * Zero-object streaming W3C XML 1.0 validator + flat TypedArray `waylines.wpml`
 * compliance extractor. Eliminates 40,000+ Placemark/ActionGroup/Action object
 * allocations and 70,000+ numeric string allocations on 5,000-waypoint archives.
 */
export function parseWaylinesForComplianceBytes(
  buf: Uint8Array,
  options?: {
    checkNonFiniteLeaves?: boolean;
    hasSuspectNonFinite?: boolean;
    rawXmlForFallback?: string;
  },
): WpmlComplianceParseResult {
  const checkNonFinite =
    Boolean(options?.checkNonFiniteLeaves) &&
    (options?.hasSuspectNonFinite ?? true);
  let hasNonFiniteNumericLeaf = false;

  const failResult = (error: string): WpmlComplianceParseResult => ({
    ok: false,
    error,
    hasNonFiniteNumericLeaf:
      hasNonFiniteNumericLeaf ||
      (Boolean(options?.checkNonFiniteLeaves) &&
        hasNonFiniteLeafTokenFallback(
          options?.rawXmlForFallback ?? utf8Decoder.decode(buf),
        )),
  });

  const len = buf.length;
  if (len === 0) {
    return failResult('Empty XML document');
  }

  const doc: ComplianceWaylinesDoc = {
    rootTag: '',
    hasDocument: false,
    missionConfig: {},
    folders: [],
  };

  const bomEnd =
    len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  let pos = bomEnd;
  let hasSeenRoot = false;

  let stackCap = 64;
  let stackStarts = new Int32Array(stackCap);
  let stackLens = new Int32Array(stackCap);
  let stackIds = new Int32Array(stackCap);
  let stackRawStarts = new Int32Array(stackCap);
  let stackFlags = new Uint8Array(stackCap);
  const stackValueBufs: Array<string | null> = new Array(stackCap).fill(null);
  const stackNonCdataBufs: Array<string | null> = new Array(stackCap).fill(null);
  let depth = 0;

  let inDocument = false;
  let inMissionConfig = false;
  let inDroneInfo = false;
  let inPayloadInfo = false;

  let curFolder: ComplianceWaylinesFolder | null = null;
  let curPmIdx = -1;
  let inPoint = false;
  let inTurnParam = false;
  let inHeadingParam = false;
  let inGimbalHeadingParam = false;

  let curAgIdx = -1;
  let inActionTrigger = false;
  let curActIdx = -1;
  let inActionParam = false;

  const scratchPair = new Float64Array(2);

  const recordOverrideSpan = (
    f: ComplianceWaylinesFolder,
    overrideStr: string,
  ): number => {
    if (f.decodedOverrides === null) f.decodedOverrides = [];
    const id = f.decodedOverrides.length;
    f.decodedOverrides.push(overrideStr);
    return -id - 2;
  };

  const assignComplianceBytes = (
    tagId: number,
    srcBuf: Uint8Array,
    rawStart: number,
    rawEnd: number,
    overrideStr: string | null,
  ): void => {
    if (inActionParam && curActIdx !== -1 && curFolder !== null) {
      const f = curFolder;
      const ai = curActIdx;
      switch (tagId) {
        case TAG_ACT_PITCH_EN:
          f.actPitchEn[ai] =
            parseStrictNumberBytes(srcBuf, rawStart, rawEnd) === 1 ? 1 : 0;
          break;
        case TAG_ACT_PITCH_ANG:
          f.actPitchAng[ai] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          break;
        case TAG_ACT_YAW_EN:
          f.actYawEn[ai] =
            parseStrictNumberBytes(srcBuf, rawStart, rawEnd) === 1 ? 1 : 0;
          break;
        case TAG_ACT_YAW_ANG:
          f.actYawAng[ai] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          break;
        case TAG_ACT_FOCAL_LEN:
          f.actFocalVals[ai] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          if (overrideStr !== null) {
            f.actFocalStarts[ai] = recordOverrideSpan(f, overrideStr);
          } else {
            f.actFocalStarts[ai] = rawStart;
            f.actFocalEnds[ai] = rawEnd;
          }
          break;
        case TAG_ACT_USE_FOCAL_FACTOR:
          f.actUseFactor[ai] =
            parseStrictNumberBytes(srcBuf, rawStart, rawEnd) === 1 ? 1 : 0;
          break;
        case TAG_ACT_ORIENTED_MD5: {
          let s = rawStart;
          let e = rawEnd;
          while (s < e && srcBuf[s] <= 32) s++;
          while (e > s && srcBuf[e - 1] <= 32) e--;
          let allZeros = 1;
          for (let k = s; k < e; k++) {
            if (srcBuf[k] !== 48) {
              allZeros = 0;
              break;
            }
          }
          f.actMd5ZeroOrEmpty[ai] = allZeros;
          if (overrideStr !== null) {
            f.actMd5Starts[ai] = recordOverrideSpan(f, overrideStr);
          } else {
            f.actMd5Starts[ai] = rawStart;
            f.actMd5Ends[ai] = rawEnd;
          }
          break;
        }
      }
      return;
    }

    if (curActIdx !== -1 && curFolder !== null) {
      if (tagId === TAG_ACTION_FUNC) {
        let s = rawStart;
        let e = rawEnd;
        while (s < e && srcBuf[s] <= 32) s++;
        while (e > s && srcBuf[e - 1] <= 32) e--;
        const l = e - s;
        let code = COMP_ACT_OTHER;
        if (l === 18 && matchPatternBytes(srcBuf, s, l, BYTES_GIMBAL_EVEN)) {
          code = COMP_ACT_GIMBAL_EVENLY;
        } else if (l === 12 && matchPatternBytes(srcBuf, s, l, BYTES_GIMBAL_ROT)) {
          code = COMP_ACT_GIMBAL_ROTATE;
        } else if (l === 4 && matchPatternBytes(srcBuf, s, l, BYTES_ZOOM)) {
          code = COMP_ACT_ZOOM;
        } else if (l === 13) {
          if (matchPatternBytes(srcBuf, s, l, BYTES_ORIENTED)) {
            code = COMP_ACT_ORIENTED_SHOOT;
          } else if (matchPatternBytes(srcBuf, s, l, BYTES_ACCURATE)) {
            code = COMP_ACT_ACCURATE_SHOOT;
          }
        }
        curFolder.actFuncCode[curActIdx] = code;
      }
      return;
    }

    if (curAgIdx !== -1 && curFolder !== null) {
      const f = curFolder;
      const gi = curAgIdx;
      if (inActionTrigger) {
        if (tagId === TAG_ACTION_TRIGGER_TYPE) {
          let s = rawStart;
          let e = rawEnd;
          while (s < e && srcBuf[s] <= 32) s++;
          while (e > s && srcBuf[e - 1] <= 32) e--;
          const l = e - s;
          let code = COMP_TRIG_EMPTY;
          if (l > 0) {
            if (l === 10 && matchPatternBytes(srcBuf, s, l, BYTES_REACH_POINT)) {
              code = COMP_TRIG_REACH;
            } else if (
              l === 21 &&
              matchPatternBytes(srcBuf, s, l, BYTES_BETWEEN_ADJ)
            ) {
              code = COMP_TRIG_BETWEEN;
            } else if (
              l === 16 &&
              matchPatternBytes(srcBuf, s, l, BYTES_MULT_DIST)
            ) {
              code = COMP_TRIG_MULT_DIST;
            } else if (
              l === 14 &&
              matchPatternBytes(srcBuf, s, l, BYTES_MULT_TIME)
            ) {
              code = COMP_TRIG_MULT_TIME;
            } else {
              code = COMP_TRIG_OTHER;
            }
          }
          f.agTriggerCode[gi] = code;
          if (overrideStr !== null) {
            f.agTriggerStarts[gi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.agTriggerStarts[gi] = rawStart;
            f.agTriggerEnds[gi] = rawEnd;
          }
        } else if (tagId === TAG_ACTION_TRIGGER_PARAM) {
          f.agTriggerParam[gi] = parseStrictNumberBytes(
            srcBuf,
            rawStart,
            rawEnd,
          );
        }
        return;
      }
      switch (tagId) {
        case TAG_ACTION_GROUP_ID:
          f.agIds[gi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          if (overrideStr !== null) {
            f.agIdStarts[gi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.agIdStarts[gi] = rawStart;
            f.agIdEnds[gi] = rawEnd;
          }
          break;
        case TAG_ACTION_GROUP_START:
          f.agStartIdx[gi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          break;
        case TAG_ACTION_GROUP_END:
          f.agEndIdx[gi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          break;
      }
      return;
    }

    if (curPmIdx !== -1 && curFolder !== null) {
      const f = curFolder;
      const pi = curPmIdx;
      if (tagId === TAG_COORDINATES) {
        if (inPoint) {
          if (parseLngLatPairBytes(srcBuf, rawStart, rawEnd, scratchPair)) {
            f.wpCoordValid[pi] = 1;
            f.wpLngs[pi] = scratchPair[0];
            f.wpLats[pi] = scratchPair[1];
          } else {
            f.wpCoordValid[pi] = 0;
          }
        }
        return;
      }
      if (inTurnParam) {
        if (tagId === TAG_WP_TURN_MODE) {
          let s = rawStart;
          let e = rawEnd;
          while (s < e && srcBuf[s] <= 32) s++;
          while (e > s && srcBuf[e - 1] <= 32) e--;
          const l = e - s;
          let code = COMP_TURN_OTHER;
          if (l === 40 && matchPatternBytes(srcBuf, s, l, BYTES_STOP_DISCONT)) {
            code = COMP_TURN_STOP_DISCONT;
          } else if (l === 37) {
            if (matchPatternBytes(srcBuf, s, l, BYTES_PASS_CONT)) {
              code = COMP_TURN_PASS_CONT;
            } else if (matchPatternBytes(srcBuf, s, l, BYTES_STOP_CONT)) {
              code = COMP_TURN_STOP_CONT;
            }
          } else if (
            l === 14 &&
            matchPatternBytes(srcBuf, s, l, BYTES_COORD_TURN)
          ) {
            code = COMP_TURN_COORD;
          }
          f.wpTurnModes[pi] = code;
          if (overrideStr !== null) {
            f.wpTurnStarts[pi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.wpTurnStarts[pi] = rawStart;
            f.wpTurnEnds[pi] = rawEnd;
          }
        } else if (tagId === TAG_WP_TURN_DAMPING) {
          const d = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          f.wpDampings[pi] = Number.isFinite(d) ? d : 0;
        }
        return;
      }
      if (inHeadingParam) {
        if (tagId === TAG_WP_HEADING_MODE) {
          let s = rawStart;
          let e = rawEnd;
          while (s < e && srcBuf[s] <= 32) s++;
          while (e > s && srcBuf[e - 1] <= 32) e--;
          const l = e - s;
          if (l === 9 && matchPatternBytes(srcBuf, s, l, BYTES_TOWARD_POI)) {
            f.wpHeadingPoi[pi] = 1;
          } else if (
            l === 10 &&
            matchPatternBytes(srcBuf, s, l, BYTES_TOWARDS_POI)
          ) {
            f.wpHeadingPoi[pi] = 2;
          } else {
            f.wpHeadingPoi[pi] = 0;
          }
        } else if (tagId === TAG_WP_POI_POINT) {
          f.wpPoiValid[pi] = isValidLatLngAltBytes(srcBuf, rawStart, rawEnd)
            ? 1
            : 0;
          if (overrideStr !== null) {
            f.wpPoiStarts[pi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.wpPoiStarts[pi] = rawStart;
            f.wpPoiEnds[pi] = rawEnd;
          }
        }
        return;
      }
      if (inGimbalHeadingParam) {
        if (tagId === TAG_WP_GIMBAL_PITCH) {
          f.wpGimbalPitch[pi] = parseStrictNumberBytes(
            srcBuf,
            rawStart,
            rawEnd,
          );
        } else if (tagId === TAG_WP_GIMBAL_YAW) {
          f.wpGimbalYaw[pi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
        }
        return;
      }
      switch (tagId) {
        case TAG_INDEX:
          f.wpIndexVals[pi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          if (overrideStr !== null) {
            f.wpIndexStarts[pi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.wpIndexStarts[pi] = rawStart;
            f.wpIndexEnds[pi] = rawEnd;
          }
          break;
        case TAG_EXECUTE_HEIGHT:
          f.wpExecHeights[pi] = parseStrictNumberBytes(
            srcBuf,
            rawStart,
            rawEnd,
          );
          break;
        case TAG_WAYPOINT_SPEED:
          f.wpSpeeds[pi] = parseStrictNumberBytes(srcBuf, rawStart, rawEnd);
          if (overrideStr !== null) {
            f.wpSpeedStarts[pi] = recordOverrideSpan(f, overrideStr);
          } else {
            f.wpSpeedStarts[pi] = rawStart;
            f.wpSpeedEnds[pi] = rawEnd;
          }
          break;
      }
      return;
    }

    if (curFolder !== null) {
      if (
        tagId === TAG_EXECUTE_HEIGHT_MODE ||
        tagId === TAG_AUTO_FLIGHT_SPEED
      ) {
        const val =
          overrideStr !== null
            ? overrideStr
            : decodeTrimmedLeafBytes(srcBuf, rawStart, rawEnd);
        if (tagId === TAG_EXECUTE_HEIGHT_MODE) {
          curFolder.executeHeightMode = val;
        } else {
          curFolder.autoFlightSpeed = val;
        }
      }
      return;
    }

    if (inMissionConfig) {
      const cfg = doc.missionConfig;
      const val =
        overrideStr !== null
          ? overrideStr
          : decodeTrimmedLeafBytes(srcBuf, rawStart, rawEnd);
      if (inDroneInfo) {
        if (tagId === TAG_DRONE_ENUM) cfg.droneEnumValue = val;
        else if (tagId === TAG_DRONE_SUB_ENUM) cfg.droneSubEnumValue = val;
        return;
      }
      if (inPayloadInfo) {
        if (tagId === TAG_PAYLOAD_ENUM) cfg.payloadEnumValue = val;
        else if (tagId === TAG_PAYLOAD_SUB_ENUM) cfg.payloadSubEnumValue = val;
        else if (tagId === TAG_PAYLOAD_POS_INDEX) {
          cfg.payloadPositionIndex = val;
        }
        return;
      }
      switch (tagId) {
        case TAG_FLY_TO_MODE:
          cfg.flyToWaylineMode = val;
          break;
        case TAG_FINISH_ACTION:
          cfg.finishAction = val;
          break;
        case TAG_EXIT_ON_RC_LOST:
          cfg.exitOnRCLost = val;
          break;
        case TAG_EXEC_RC_LOST_ACTION:
          cfg.executeRCLostAction = val;
          break;
        case TAG_TAKEOFF_SEC_HEIGHT:
          cfg.takeOffSecurityHeight = val;
          break;
        case TAG_GLOBAL_TRANS_SPEED:
          cfg.globalTransitionalSpeed = val;
          break;
        case TAG_GLOBAL_RTH_HEIGHT:
          cfg.globalRTHHeight = val;
          break;
        case TAG_TAKEOFF_REF_POINT:
          cfg.takeOffRefPoint = val;
          break;
      }
    }
  };

  while (pos < len) {
    const lt = findNextLtByte(buf, pos, len);

    if (lt === -1) {
      if (depth > 0) {
        const s = stackStarts[depth - 1];
        const l = stackLens[depth - 1];
        return failResult(
          `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
        );
      }
      if (!isAllXmlWhitespaceBytes(buf, pos, len)) {
        return failResult(
          'Unexpected trailing character data after root element',
        );
      }
      pos = len;
      break;
    }

    if (lt > pos) {
      if (depth === 0) {
        if (!isAllXmlWhitespaceBytes(buf, pos, lt)) {
          return failResult('Unexpected character data outside root element');
        }
      } else {
        const spanFlags = scanCharDataSpanBytes(buf, pos, lt);
        if (spanFlags === -1) {
          return failResult(lastCharDataErr);
        }
        if (spanFlags !== 0) {
          stackFlags[depth - 1] |= spanFlags;
        }
      }
    }

    if (lt + 1 >= len) {
      return failResult('Unexpected "<" at end of XML');
    }
    const c1 = buf[lt + 1];

    // 1. Closing tag </name>
    if (c1 === 47) {
      if (depth === 0) {
        return failResult('Unexpected closing tag outside root');
      }
      const topIdx = depth - 1;
      const expStart = stackStarts[topIdx];
      const expLen = stackLens[topIdx];
      const tagId = stackIds[topIdx];
      const closeStart = lt + 2;
      const afterExp = closeStart + expLen;
      let gt = -1;

      if (
        afterExp < len &&
        buf[afterExp] === 62 &&
        bytesEqualFast(buf, expStart, closeStart, expLen)
      ) {
        gt = afterExp;
      }

      if (gt === -1) {
        const slowGt = buf.indexOf(62, closeStart);
        if (slowGt === -1) {
          return failResult('Unclosed closing tag');
        }
        const nameEnd = scanXmlQNameBytes(buf, closeStart, slowGt);
        if (nameEnd === -1 || !isAllXmlWhitespaceBytes(buf, nameEnd, slowGt)) {
          return failResult('Malformed closing tag syntax');
        }
        let match = nameEnd - closeStart === expLen;
        if (match) {
          for (let k = 0; k < expLen; k++) {
            if (buf[expStart + k] !== buf[closeStart + k]) {
              match = false;
              break;
            }
          }
        }
        if (!match) {
          return failResult(
            `Mismatched closing tag </${utf8Decoder.decode(buf.subarray(closeStart, nameEnd))}> (expected </${utf8Decoder.decode(buf.subarray(expStart, expStart + expLen))}>)`,
          );
        }
        gt = slowGt;
      }

      const flags = stackFlags[topIdx];
      if ((flags & 1) === 0) {
        const rawStart = stackRawStarts[topIdx];
        const vBuf = stackValueBufs[topIdx];
        const ncBuf = stackNonCdataBufs[topIdx];

        if (checkNonFinite && !hasNonFiniteNumericLeaf && (flags & 4) !== 0) {
          let foundNonFinite = false;
          if (ncBuf === null) {
            foundNonFinite = hasNonFiniteTokenInBytes(buf, rawStart, lt);
          } else {
            const rawTail = decodeTrimmedLeafBytes(buf, rawStart, lt);
            const nonCdataText = ncBuf + rawTail;
            foundNonFinite =
              nonCdataText.length >= 3 && NON_FINITE_TOKEN_RE.test(nonCdataText);
          }
          if (
            foundNonFinite &&
            !FREE_TEXT_STRING_TAGS.has(
              utf8Decoder.decode(buf.subarray(expStart, expStart + expLen)),
            )
          ) {
            hasNonFiniteNumericLeaf = true;
          }
        }

        if (tagId >= TAG_NAME) {
          if (vBuf === null && (flags & 2) === 0) {
            assignComplianceBytes(tagId, buf, rawStart, lt, null);
          } else {
            let val: string;
            if (vBuf !== null) {
              const tail = utf8Decoder.decode(buf.subarray(rawStart, lt));
              const decTail =
                (flags & 2) !== 0 ? decodeXmlEntities(tail) : tail;
              val = (vBuf + decTail).trim();
            } else {
              val = decodeXmlEntities(
                decodeTrimmedLeafBytes(buf, rawStart, lt),
              ).trim();
            }
            const enc = utf8Encoder.encode(val);
            assignComplianceBytes(tagId, enc, 0, enc.length, val);
          }
        }
      }

      if (
        stackValueBufs[topIdx] !== null ||
        stackNonCdataBufs[topIdx] !== null
      ) {
        stackValueBufs[topIdx] = null;
        stackNonCdataBufs[topIdx] = null;
      }

      switch (tagId) {
        case TAG_ACTION_PARAM:
          inActionParam = false;
          break;
        case TAG_ACTION:
          curActIdx = -1;
          break;
        case TAG_ACTION_TRIGGER:
          inActionTrigger = false;
          break;
        case TAG_ACTION_GROUP:
          curAgIdx = -1;
          break;
        case TAG_POINT:
          inPoint = false;
          break;
        case TAG_TURN_PARAM:
          inTurnParam = false;
          break;
        case TAG_HEADING_PARAM:
          inHeadingParam = false;
          break;
        case TAG_GIMBAL_HEADING_PARAM:
          inGimbalHeadingParam = false;
          break;
        case TAG_PLACEMARK:
          if (depth === 4) curPmIdx = -1;
          break;
        case TAG_FOLDER:
          if (depth === 3) curFolder = null;
          break;
        case TAG_DRONE_INFO:
          inDroneInfo = false;
          break;
        case TAG_PAYLOAD_INFO:
          inPayloadInfo = false;
          break;
        case TAG_MISSION_CONFIG:
          inMissionConfig = false;
          break;
        case TAG_DOCUMENT:
          if (depth === 2) inDocument = false;
          break;
      }

      depth--;
      pos = gt + 1;
      continue;
    }

    // 2. Comment <!--...--> or CDATA <![CDATA[...]]>
    if (c1 === 33) {
      if (lt + 3 < len && buf[lt + 2] === 45 && buf[lt + 3] === 45) {
        const dd = findDoubleDashBytes(buf, lt + 4);
        if (dd === -1 || dd + 2 >= len || buf[dd + 2] !== 62) {
          return failResult(
            'Malformed XML comment (unclosed or contains "--")',
          );
        }
        if (depth > 0) {
          const topIdx = depth - 1;
          const flags = stackFlags[topIdx];
          if ((flags & 1) === 0) {
            const rawSeg = utf8Decoder.decode(
              buf.subarray(stackRawStarts[topIdx], lt),
            );
            const decSeg =
              (flags & 2) !== 0 ? decodeXmlEntities(rawSeg) : rawSeg;
            const prev = stackValueBufs[topIdx];
            stackValueBufs[topIdx] = prev !== null ? prev + decSeg : decSeg;
            if (checkNonFinite) {
              const prevNc = stackNonCdataBufs[topIdx];
              stackNonCdataBufs[topIdx] =
                prevNc !== null ? prevNc + rawSeg : rawSeg;
            }
            stackRawStarts[topIdx] = dd + 3;
            stackFlags[topIdx] = flags & ~2;
          }
        }
        pos = dd + 3;
        continue;
      }
      if (lt + 9 <= len && matchLitBytes(buf, lt + 1, 8, '![CDATA[')) {
        if (depth === 0) {
          return failResult('CDATA section outside root element');
        }
        const cdEnd = findCdataCloseBytes(buf, lt + 9);
        if (cdEnd === -1) {
          return failResult('Unclosed CDATA section');
        }
        const topIdx = depth - 1;
        const flags = stackFlags[topIdx];
        if ((flags & 1) === 0) {
          const rStart = stackRawStarts[topIdx];
          const rawBefore =
            lt > rStart ? utf8Decoder.decode(buf.subarray(rStart, lt)) : '';
          const decBefore =
            (flags & 2) !== 0 ? decodeXmlEntities(rawBefore) : rawBefore;
          const cdataContent = utf8Decoder.decode(buf.subarray(lt + 9, cdEnd));
          const prev = stackValueBufs[topIdx];
          stackValueBufs[topIdx] =
            (prev !== null ? prev : '') + decBefore + cdataContent;
          if (checkNonFinite) {
            const prevNc = stackNonCdataBufs[topIdx];
            stackNonCdataBufs[topIdx] =
              prevNc !== null ? prevNc + rawBefore : rawBefore;
          }
          stackRawStarts[topIdx] = cdEnd + 3;
          stackFlags[topIdx] = flags & ~2;
        }
        pos = cdEnd + 3;
        continue;
      }
      return failResult('Unsupported or malformed XML declaration ("<!")');
    }

    // 3. Processing instruction / XML declaration <?...?>
    if (c1 === 63) {
      const piEnd = findPiCloseBytes(buf, lt + 2);
      if (piEnd === -1) {
        return failResult('Unclosed processing instruction');
      }
      const targetEnd = scanXmlQNameBytes(buf, lt + 2, piEnd);
      if (
        targetEnd === -1 ||
        (targetEnd < piEnd && (BYTE_FLAGS[buf[targetEnd]] & 8) === 0)
      ) {
        return failResult('Malformed processing instruction target');
      }
      if (
        targetEnd - (lt + 2) === 3 &&
        (buf[lt + 2] | 32) === 120 &&
        (buf[lt + 3] | 32) === 109 &&
        (buf[lt + 4] | 32) === 108 &&
        lt !== bomEnd
      ) {
        return failResult(
          'XML declaration is only allowed at the start of the document',
        );
      }
      if (depth > 0) {
        const topIdx = depth - 1;
        const flags = stackFlags[topIdx];
        if ((flags & 1) === 0) {
          const rawSeg = utf8Decoder.decode(
            buf.subarray(stackRawStarts[topIdx], lt),
          );
          const decSeg = (flags & 2) !== 0 ? decodeXmlEntities(rawSeg) : rawSeg;
          const prev = stackValueBufs[topIdx];
          stackValueBufs[topIdx] = prev !== null ? prev + decSeg : decSeg;
          if (checkNonFinite) {
            const prevNc = stackNonCdataBufs[topIdx];
            stackNonCdataBufs[topIdx] =
              prevNc !== null ? prevNc + rawSeg : rawSeg;
          }
          stackRawStarts[topIdx] = piEnd + 2;
          stackFlags[topIdx] = flags & ~2;
        }
      }
      pos = piEnd + 2;
      continue;
    }

    // 4. Opening or self-closing element tag
    if (depth === 0 && hasSeenRoot) {
      return failResult('Multiple root elements in XML document');
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlQNameBytes(buf, nameStart, len);
    if (nameEnd === -1 || nameEnd >= len) {
      return failResult('Malformed XML element tag name');
    }
    const nameLen = nameEnd - nameStart;
    const tagId = classifyWpmlTagBytes(buf, nameStart, nameLen);

    let gt = -1;
    let selfClosing = false;
    let attrXmlns: string | undefined;
    let attrXmlnsWpml: string | undefined;

    const afterNameCode = buf[nameEnd];
    if (afterNameCode === 62) {
      gt = nameEnd;
    } else if (
      afterNameCode === 47 &&
      nameEnd + 1 < len &&
      buf[nameEnd + 1] === 62
    ) {
      gt = nameEnd + 1;
      selfClosing = true;
    } else if ((BYTE_FLAGS[afterNameCode] & 8) !== 0) {
      let cur = nameEnd + 1;
      let seenAttrs: Set<string> | null = null;
      while (cur < len) {
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const cc = buf[cur];
        if (cc === 62) {
          gt = cur;
          break;
        }
        if (cc === 47) {
          if (cur + 1 >= len || buf[cur + 1] !== 62) {
            return failResult('Malformed self-closing tag "/>"');
          }
          gt = cur + 1;
          selfClosing = true;
          break;
        }
        const aEnd = scanXmlQNameBytes(buf, cur, len);
        if (aEnd === -1) {
          return failResult('Invalid XML attribute name');
        }
        const attrName = utf8Decoder.decode(buf.subarray(cur, aEnd));
        if (seenAttrs === null) seenAttrs = new Set();
        if (seenAttrs.has(attrName)) {
          return failResult(`Duplicate XML attribute "${attrName}"`);
        }
        seenAttrs.add(attrName);

        cur = aEnd;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len || buf[cur] !== 61) {
          return failResult(`Missing "=" after attribute "${attrName}"`);
        }
        cur++;
        while (cur < len && (BYTE_FLAGS[buf[cur]] & 8) !== 0) cur++;
        if (cur >= len) break;
        const qCode = buf[cur];
        if (qCode !== 34 && qCode !== 39) {
          return failResult(`Unquoted value for attribute "${attrName}"`);
        }
        const valStart = cur + 1;
        const qEnd = buf.indexOf(qCode, valStart);
        if (qEnd === -1) {
          return failResult(`Unclosed attribute quote for "${attrName}"`);
        }
        let attrHasAmp = false;
        for (let k = valStart; k < qEnd; k++) {
          const vc = buf[k];
          if (vc === 60) {
            return failResult(`Illegal "<" inside attribute "${attrName}"`);
          }
          if (vc === 38) attrHasAmp = true;
        }
        if (attrHasAmp) {
          const entErr = validateEntitiesInBytes(buf, valStart, qEnd);
          if (entErr !== null) {
            return failResult(entErr);
          }
        }
        if (depth === 0) {
          if (attrName === 'xmlns') {
            const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
            attrXmlns = attrHasAmp ? decodeXmlEntities(raw) : raw;
          } else if (attrName === 'xmlns:wpml') {
            const raw = utf8Decoder.decode(buf.subarray(valStart, qEnd));
            attrXmlnsWpml = attrHasAmp ? decodeXmlEntities(raw) : raw;
          }
        }

        cur = qEnd + 1;
        if (cur < len) {
          const nextC = buf[cur];
          if (nextC !== 62 && nextC !== 47 && (BYTE_FLAGS[nextC] & 8) === 0) {
            return failResult('Missing whitespace between XML attributes');
          }
        }
      }
      if (gt === -1) {
        return failResult(
          `Unclosed opening tag <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
        );
      }
    } else {
      return failResult(
        `Unexpected character after tag name <${utf8Decoder.decode(buf.subarray(nameStart, nameEnd))}>`,
      );
    }

    if (depth > 0) {
      stackFlags[depth - 1] |= 1;
    }

    // Enter element state
    if (depth === 0) {
      hasSeenRoot = true;
      doc.rootTag =
        tagId === TAG_KML
          ? 'kml'
          : utf8Decoder.decode(buf.subarray(nameStart, nameEnd));
      doc.kmlXmlns = attrXmlns;
      doc.kmlXmlnsWpml = attrXmlnsWpml;
    } else if (depth === 1 && doc.rootTag === 'kml' && tagId === TAG_DOCUMENT) {
      doc.hasDocument = true;
      if (!selfClosing) inDocument = true;
    } else if (inDocument) {
      if (depth === 2) {
        if (tagId === TAG_MISSION_CONFIG) {
          if (!selfClosing) inMissionConfig = true;
        } else if (tagId === TAG_FOLDER) {
          const folder = createComplianceFolder(128);
          doc.folders.push(folder);
          if (!selfClosing) curFolder = folder;
        }
      } else if (inMissionConfig && depth === 3) {
        if (tagId === TAG_DRONE_INFO && !selfClosing) {
          inDroneInfo = true;
        } else if (tagId === TAG_PAYLOAD_INFO && !selfClosing) {
          inPayloadInfo = true;
        }
      } else if (curFolder !== null) {
        if (curAgIdx !== -1) {
          if (tagId === TAG_ACTION_TRIGGER && !selfClosing) {
            inActionTrigger = true;
          } else if (tagId === TAG_ACTION) {
            const ai = curFolder.actCount;
            ensureActCap(curFolder, ai);
            curFolder.actCount = ai + 1;
            curFolder.agActCount[curAgIdx]++;
            if (!selfClosing) curActIdx = ai;
          } else if (
            curActIdx !== -1 &&
            tagId === TAG_ACTION_PARAM &&
            !selfClosing
          ) {
            inActionParam = true;
          }
        } else if (curPmIdx !== -1) {
          switch (tagId) {
            case TAG_POINT:
              if (!selfClosing) inPoint = true;
              break;
            case TAG_TURN_PARAM:
              if (!selfClosing) inTurnParam = true;
              break;
            case TAG_HEADING_PARAM:
              if (!selfClosing) inHeadingParam = true;
              break;
            case TAG_GIMBAL_HEADING_PARAM:
              curFolder.wpHasGimbalHeading[curPmIdx] = 1;
              if (!selfClosing) inGimbalHeadingParam = true;
              break;
            case TAG_ACTION_GROUP: {
              const gi = curFolder.agCount;
              ensureAgCap(curFolder, gi);
              curFolder.agCount = gi + 1;
              curFolder.agWpIdx[gi] = curPmIdx;
              curFolder.agActStart[gi] = curFolder.actCount;
              curFolder.pmAgOrder[curFolder.pmAgCount++] = gi;
              if (!selfClosing) curAgIdx = gi;
              break;
            }
          }
        } else if (depth === 3) {
          if (tagId === TAG_PLACEMARK) {
            const pi = curFolder.pmCount;
            ensureWpCap(curFolder, pi);
            curFolder.pmCount = pi + 1;
            if (!selfClosing) curPmIdx = pi;
          } else if (tagId === TAG_ACTION_GROUP) {
            const gi = curFolder.agCount;
            ensureAgCap(curFolder, gi);
            curFolder.agCount = gi + 1;
            curFolder.agWpIdx[gi] = -1;
            curFolder.agActStart[gi] = curFolder.actCount;
            curFolder.folderAgOrder.push(gi);
            if (!selfClosing) curAgIdx = gi;
          }
        }
      }
    }

    if (selfClosing) {
      if (tagId >= TAG_NAME) {
        assignComplianceBytes(tagId, buf, gt, gt, '');
      }
    } else {
      if (depth >= MAX_XML_NESTING_DEPTH) {
        return failResult(
          `Maximum XML nesting depth (${MAX_XML_NESTING_DEPTH}) exceeded`,
        );
      }
      if (depth >= stackCap) {
        const oldCap = stackCap;
        stackCap = Math.min(MAX_XML_NESTING_DEPTH, stackCap * 2);
        const ns = new Int32Array(stackCap);
        ns.set(stackStarts);
        stackStarts = ns;
        const nl = new Int32Array(stackCap);
        nl.set(stackLens);
        stackLens = nl;
        const ni = new Int32Array(stackCap);
        ni.set(stackIds);
        stackIds = ni;
        const nr = new Int32Array(stackCap);
        nr.set(stackRawStarts);
        stackRawStarts = nr;
        const nf = new Uint8Array(stackCap);
        nf.set(stackFlags);
        stackFlags = nf;
        for (let k = oldCap; k < stackCap; k++) {
          stackValueBufs.push(null);
          stackNonCdataBufs.push(null);
        }
      }
      stackStarts[depth] = nameStart;
      stackLens[depth] = nameLen;
      stackIds[depth] = tagId;
      stackRawStarts[depth] = gt + 1;
      stackFlags[depth] = 0;
      stackValueBufs[depth] = null;
      stackNonCdataBufs[depth] = null;
      depth++;
    }

    pos = gt + 1;
  }

  if (!hasSeenRoot) {
    return failResult('Empty XML document: missing root element');
  }
  if (depth > 0) {
    const s = stackStarts[depth - 1];
    const l = stackLens[depth - 1];
    return failResult(
      `Unclosed XML element <${utf8Decoder.decode(buf.subarray(s, s + l))}>`,
    );
  }
  return {
    ok: true,
    doc,
    hasNonFiniteNumericLeaf,
  };
}
