import { isValidWgs84Coord, type GeoPoint2D, type GeoPoint3D } from '@open-wayline/core';

export interface PlaceSearchResult {
  nameZh: string;
  nameEn: string;
  lng: number;
  lat: number;
  source: 'coords' | 'offline' | 'online';
}

const OFFLINE_GAZETTEER: ReadonlyArray<{
  nameZh: string;
  nameEn: string;
  keywords: string[];
  lng: number;
  lat: number;
}> = [
  { nameZh: '北京 · 天安门/中轴线', nameEn: 'Beijing Central', keywords: ['beijing', '北京', 'peking'], lng: 116.3974, lat: 39.9087 },
  { nameZh: '上海 · 陆家嘴/浦东', nameEn: 'Shanghai Pudong', keywords: ['shanghai', '上海', 'pudong', '浦东'], lng: 121.4998, lat: 31.2397 },
  { nameZh: '广州 · 珠江新城', nameEn: 'Guangzhou Zhujiang', keywords: ['guangzhou', '广州'], lng: 113.3245, lat: 23.1191 },
  { nameZh: '深圳 · 南山科技园', nameEn: 'Shenzhen Nanshan', keywords: ['shenzhen', '深圳', 'nanshan', '南山'], lng: 113.9432, lat: 22.5412 },
  { nameZh: '杭州 · 钱江新城/西湖', nameEn: 'Hangzhou West Lake', keywords: ['hangzhou', '杭州', '西湖'], lng: 120.1551, lat: 30.2741 },
  { nameZh: '苏州 · 太湖冲山', nameEn: 'Suzhou Taihu Lake', keywords: ['suzhou', '苏州', 'taihu', '太湖', '冲山'], lng: 120.3208, lat: 31.2672 },
  { nameZh: '南京 · 河西新城', nameEn: 'Nanjing Hexi', keywords: ['nanjing', '南京'], lng: 118.7325, lat: 32.0036 },
  { nameZh: '成都 · 天府新区', nameEn: 'Chengdu Tianfu', keywords: ['chengdu', '成都', '天府'], lng: 104.0665, lat: 30.5728 },
  { nameZh: '重庆 · 两江交汇', nameEn: 'Chongqing Yuzhong', keywords: ['chongqing', '重庆'], lng: 106.5835, lat: 29.5635 },
  { nameZh: '武汉 · 东湖光谷', nameEn: 'Wuhan Optics Valley', keywords: ['wuhan', '武汉', '光谷'], lng: 114.4052, lat: 30.5055 },
  { nameZh: '西安 · 高新区/大雁塔', nameEn: "Xi'an Hi-Tech", keywords: ['xian', "xi'an", '西安'], lng: 108.9642, lat: 34.2182 },
  { nameZh: '天津 · 滨海新区', nameEn: 'Tianjin Binhai', keywords: ['tianjin', '天津'], lng: 117.7016, lat: 39.0085 },
  { nameZh: '长沙 · 湘江新区', nameEn: 'Changsha Xiangjiang', keywords: ['changsha', '长沙'], lng: 112.9388, lat: 28.2282 },
  { nameZh: '郑州 · 郑东新区', nameEn: 'Zhengzhou East', keywords: ['zhengzhou', '郑州'], lng: 113.7267, lat: 34.7736 },
  { nameZh: '青岛 · 浮山湾', nameEn: 'Qingdao Bay', keywords: ['qingdao', '青岛'], lng: 120.3826, lat: 36.0671 },
  { nameZh: '济南 · 汉峪金谷', nameEn: 'Jinan High-Tech', keywords: ['jinan', '济南'], lng: 117.1201, lat: 36.6512 },
  { nameZh: '厦门 · 环岛路', nameEn: 'Xiamen Island', keywords: ['xiamen', '厦门'], lng: 118.0894, lat: 24.4798 },
  { nameZh: '福州 · 闽江新城', nameEn: 'Fuzhou Minjiang', keywords: ['fuzhou', '福州', '福建'], lng: 119.2965, lat: 26.0745 },
  { nameZh: '合肥 · 巢湖新区', nameEn: 'Hefei Binhu', keywords: ['hefei', '合肥'], lng: 117.2917, lat: 31.7165 },
  { nameZh: '昆明 · 滇池海埂', nameEn: 'Kunming Dianchi', keywords: ['kunming', '昆明', '云南'], lng: 102.6625, lat: 24.9602 },
  { nameZh: '贵阳 · 观山湖', nameEn: 'Guiyang Guanshanhu', keywords: ['guiyang', '贵阳', '贵州'], lng: 106.6254, lat: 26.647 },
  { nameZh: '南宁 · 五象新区', nameEn: 'Nanning Wuxiang', keywords: ['nanning', '南宁'], lng: 108.3661, lat: 22.7615 },
  { nameZh: '三亚 · 海棠湾', nameEn: 'Sanya Haitang Bay', keywords: ['sanya', '三亚', '海南'], lng: 109.7422, lat: 18.3346 },
  { nameZh: '沈阳 · 浑南新城', nameEn: 'Shenyang Hunnan', keywords: ['shenyang', '沈阳'], lng: 123.4512, lat: 41.7186 },
  { nameZh: '大连 · 星海湾', nameEn: 'Dalian Xinghai', keywords: ['dalian', '大连'], lng: 121.5872, lat: 38.8814 },
  { nameZh: '哈尔滨 · 松花江畔', nameEn: 'Harbin Songhua', keywords: ['harbin', '哈尔滨'], lng: 126.6125, lat: 45.7732 },
  { nameZh: '包头 · 阴山高原测区', nameEn: 'Baotou Plateau', keywords: ['baotou', '包头', '内蒙古'], lng: 110.188, lat: 40.713 },
  { nameZh: '拉萨 · 河谷高原测区', nameEn: 'Lhasa Plateau', keywords: ['lhasa', '拉萨', '西藏'], lng: 91.1409, lat: 29.6456 },
  { nameZh: '乌鲁木齐 · 天山北麓', nameEn: 'Urumqi Tianshan', keywords: ['urumqi', '乌鲁木齐', '新疆'], lng: 87.6168, lat: 43.8256 },
  { nameZh: '香港 · 维多利亚港', nameEn: 'Hong Kong Harbour', keywords: ['hongkong', 'hong kong', '香港'], lng: 114.1694, lat: 22.3193 },
  { nameZh: '台北 · 信义区', nameEn: 'Taipei Xinyi', keywords: ['taipei', '台北'], lng: 121.5645, lat: 25.033 },
  { nameZh: '东京 · 东京湾', nameEn: 'Tokyo Bay', keywords: ['tokyo', '东京'], lng: 139.7671, lat: 35.6812 },
  { nameZh: '新加坡 · 滨海湾', nameEn: 'Singapore Marina Bay', keywords: ['singapore', '新加坡'], lng: 103.8585, lat: 1.2838 },
  { nameZh: '旧金山 · 湾区', nameEn: 'San Francisco Bay', keywords: ['san francisco', 'sf', '旧金山'], lng: -122.4194, lat: 37.7749 },
  { nameZh: '伦敦 · 泰晤士河', nameEn: 'London Thames', keywords: ['london', '伦敦'], lng: -0.1276, lat: 51.5072 },
];

/**
 * Parses flexible coordinate input strings into `{ lng, lat }`:
 * - `"22.5412, 113.9432"` (`lat, lng`) or `"113.9432, 22.5412"` (`lng, lat`)
 * - `"31.2672°N, 120.3208°E"` / `"120°19'15"E 31°16'02"N"`
 * - Google/OSM URL fragments `@22.5412,113.9432`
 */
export function parseCoordinateQuery(raw: string): GeoPoint2D | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Map URL `@lat,lng` pattern
  const atMatch = trimmed.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (atMatch) {
    const lat = Number(atMatch[1]);
    const lng = Number(atMatch[2]);
    if (isValidWgs84Coord(lng, lat)) return { lng, lat };
  }

  // DMS pattern e.g. 22°32'28.3"N 113°56'35.5"E
  const dmsRe =
    /(\d{1,3})\s*[°度]\s*(\d{1,2})?\s*['′分]?\s*(\d{1,2}(?:\.\d+)?)?\s*["″秒]?\s*([NSEW北南东西])/gi;
  const dmsMatches = [...trimmed.matchAll(dmsRe)];
  if (dmsMatches.length === 2) {
    let lat: number | null = null;
    let lng: number | null = null;
    for (const m of dmsMatches) {
      const deg = Number(m[1] ?? 0);
      const min = Number(m[2] ?? 0);
      const sec = Number(m[3] ?? 0);
      const dir = (m[4] ?? '').toUpperCase();
      let val = deg + min / 60 + sec / 3600;
      if (dir === 'S' || dir === 'W' || dir === '南' || dir === '西') val = -val;
      if (dir === 'N' || dir === 'S' || dir === '北' || dir === '南') lat = val;
      else lng = val;
    }
    if (lat !== null && lng !== null && isValidWgs84Coord(lng, lat)) {
      return { lng: Number(lng.toFixed(7)), lat: Number(lat.toFixed(7)) };
    }
  }

  // Decimal pair with optional N/S/E/W markers
  const pairRe =
    /^\s*([NSEW]?)\s*(-?\d{1,3}(?:\.\d+)?)\s*[°]?\s*([NSEW]?)\s*[,，;\s/]+\s*([NSEW]?)\s*(-?\d{1,3}(?:\.\d+)?)\s*[°]?\s*([NSEW]?)\s*$/i;
  const m = trimmed.match(pairRe);
  if (!m) return null;

  const dirA = ((m[1] || m[3]) ?? '').toUpperCase();
  const dirB = ((m[4] || m[6]) ?? '').toUpperCase();
  let a = Number(m[2]);
  let b = Number(m[5]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;

  if (dirA === 'S' || dirA === 'W') a = -Math.abs(a);
  if (dirB === 'S' || dirB === 'W') b = -Math.abs(b);

  if (dirA === 'N' || dirA === 'S' || dirB === 'E' || dirB === 'W') {
    return isValidWgs84Coord(b, a) ? { lng: b, lat: a } : null;
  }
  if (dirA === 'E' || dirA === 'W' || dirB === 'N' || dirB === 'S') {
    return isValidWgs84Coord(a, b) ? { lng: a, lat: b } : null;
  }

  // Unlabeled numeric pair: if |a| > 90 and |b| <= 90, `a` is unambiguously longitude (`lng, lat`)!
  if (Math.abs(a) > 90 && Math.abs(b) <= 90 && isValidWgs84Coord(a, b)) {
    return { lng: a, lat: b };
  }
  if (Math.abs(b) > 90 && Math.abs(a) <= 90 && isValidWgs84Coord(b, a)) {
    return { lng: b, lat: a };
  }
  // When both <= 90, check western China (lng 73..90, lat 18..54) or default to standard `lat, lng`
  if (a >= 73 && a <= 90 && b >= 15 && b <= 55) {
    return { lng: a, lat: b };
  }
  if (isValidWgs84Coord(b, a)) {
    return { lng: b, lat: a };
  }
  return null;
}

export async function searchPlaceLocations(
  query: string,
  enableOnlineFallback = true,
): Promise<PlaceSearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const results: PlaceSearchResult[] = [];
  const coords = parseCoordinateQuery(q);
  if (coords) {
    results.push({
      nameZh: `坐标定位 (${coords.lat.toFixed(5)}°, ${coords.lng.toFixed(5)}°)`,
      nameEn: `Coordinates (${coords.lat.toFixed(5)}°, ${coords.lng.toFixed(5)}°)`,
      lng: coords.lng,
      lat: coords.lat,
      source: 'coords',
    });
  }

  const lower = q.toLowerCase();
  for (const item of OFFLINE_GAZETTEER) {
    if (
      item.nameZh.toLowerCase().includes(lower) ||
      item.nameEn.toLowerCase().includes(lower) ||
      item.keywords.some((k) => k.includes(lower) || lower.includes(k))
    ) {
      results.push({
        nameZh: item.nameZh,
        nameEn: item.nameEn,
        lng: item.lng,
        lat: item.lat,
        source: 'offline',
      });
    }
  }

  if (results.length > 0 || !enableOnlineFallback || typeof fetch === 'undefined') {
    return results.slice(0, 8);
  }

  // Online place-name search fallback with strict timeout
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 3800);
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as Array<{
        display_name?: string;
        lat?: string;
        lon?: string;
      }>;
      for (const row of data) {
        const lat = Number(row.lat);
        const lng = Number(row.lon);
        if (isValidWgs84Coord(lng, lat)) {
          const label = (row.display_name || q).split(',').slice(0, 3).join(' · ');
          results.push({
            nameZh: label,
            nameEn: label,
            lng,
            lat,
            source: 'online',
          });
        }
      }
    }
  } catch {
    // Offline or blocked network: fail gracefully without noisy console errors
  } finally {
    globalThis.clearTimeout(timer);
  }

  return results.slice(0, 8);
}

export interface ImportedSurveyGeometry {
  name?: string;
  polygons: GeoPoint2D[][];
  polylines: GeoPoint2D[][];
  points: GeoPoint3D[];
}

function cleanPolygonRing(coords: GeoPoint2D[]): GeoPoint2D[] {
  const valid = coords.filter((p) => isValidWgs84Coord(p.lng, p.lat));
  if (
    valid.length > 3 &&
    Math.abs(valid[0]!.lng - valid[valid.length - 1]!.lng) < 1e-8 &&
    Math.abs(valid[0]!.lat - valid[valid.length - 1]!.lat) < 1e-8
  ) {
    valid.pop();
  }
  return valid;
}

function parseKmlCoordText(raw: string): GeoPoint3D[] {
  const pts: GeoPoint3D[] = [];
  for (const tok of raw.trim().split(/\s+/).filter(Boolean)) {
    const parts = tok.split(',').map((s) => Number(s.trim()));
    if (parts.length >= 2 && isValidWgs84Coord(parts[0]!, parts[1]!)) {
      pts.push({
        lng: parts[0]!,
        lat: parts[1]!,
        alt: parts.length >= 3 && Number.isFinite(parts[2]) ? parts[2]! : 0,
      });
    }
  }
  return pts;
}

/**
 * Parses standard GeoJSON (.geojson/.json) or OGC KML (.kml) survey boundary,
 * corridor centerline, or waypoint files cleanly without external heavy GIS libs.
 */
export function parseSurveyGeometryText(
  rawText: string,
  fileName = '',
): ImportedSurveyGeometry {
  const trimmed = rawText.trim();
  const polygons: GeoPoint2D[][] = [];
  const polylines: GeoPoint2D[][] = [];
  const points: GeoPoint3D[] = [];
  let name = fileName ? fileName.replace(/\.[^.]+$/, '') : undefined;

  if (!trimmed) {
    return { name, polygons, polylines, points };
  }

  // 1. KML XML format
  if (trimmed.startsWith('<')) {
    const nameMatch = trimmed.match(/<name>\s*([^<]+?)\s*<\/name>/i);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim();
    }
    // Strip <innerBoundaryIs>...</innerBoundaryIs> so hole rings never overwrite outer survey boundaries
    const withoutHoles = trimmed.replace(
      /<innerBoundaryIs>[\s\S]*?<\/innerBoundaryIs>/gi,
      '',
    );

    const polyRe = /<Polygon[\s>][\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/Polygon>/gi;
    for (const m of withoutHoles.matchAll(polyRe)) {
      const ring = cleanPolygonRing(
        parseKmlCoordText(m[1] ?? '').map((p) => ({ lng: p.lng, lat: p.lat })),
      );
      if (ring.length >= 3) polygons.push(ring);
    }

    const lineRe =
      /<LineString[\s>][\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/LineString>/gi;
    for (const m of withoutHoles.matchAll(lineRe)) {
      const line = parseKmlCoordText(m[1] ?? '').map((p) => ({ lng: p.lng, lat: p.lat }));
      if (line.length >= 2) polylines.push(line);
    }

    const ptRe = /<Point[\s>][\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/Point>/gi;
    for (const m of withoutHoles.matchAll(ptRe)) {
      const pts = parseKmlCoordText(m[1] ?? '');
      if (pts[0]) points.push(pts[0]);
    }

    return { name, polygons, polylines, points };
  }

  // 2. GeoJSON format
  const parsed = JSON.parse(trimmed) as Record<string, unknown>;
  const inspectGeometry = (geom: unknown): void => {
    if (!geom || typeof geom !== 'object') return;
    const g = geom as { type?: string; coordinates?: unknown; geometries?: unknown[] };
    if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
      for (const sub of g.geometries) inspectGeometry(sub);
      return;
    }
    if (g.type === 'Polygon' && Array.isArray(g.coordinates)) {
      const outer = (g.coordinates as number[][][])[0];
      if (Array.isArray(outer)) {
        const ring = cleanPolygonRing(
          outer
            .filter((c) => Array.isArray(c) && c.length >= 2)
            .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) })),
        );
        if (ring.length >= 3) polygons.push(ring);
      }
    } else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
      for (const poly of g.coordinates as number[][][][]) {
        const outer = poly?.[0];
        if (Array.isArray(outer)) {
          const ring = cleanPolygonRing(
            outer
              .filter((c) => Array.isArray(c) && c.length >= 2)
              .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) })),
          );
          if (ring.length >= 3) polygons.push(ring);
        }
      }
    } else if (g.type === 'LineString' && Array.isArray(g.coordinates)) {
      const line = (g.coordinates as number[][])
        .filter((c) => Array.isArray(c) && c.length >= 2 && isValidWgs84Coord(Number(c[0]), Number(c[1])))
        .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) }));
      if (line.length >= 2) polylines.push(line);
    } else if (g.type === 'MultiLineString' && Array.isArray(g.coordinates)) {
      for (const sub of g.coordinates as number[][][]) {
        if (!Array.isArray(sub)) continue;
        const line = sub
          .filter((c) => Array.isArray(c) && c.length >= 2 && isValidWgs84Coord(Number(c[0]), Number(c[1])))
          .map((c) => ({ lng: Number(c[0]), lat: Number(c[1]) }));
        if (line.length >= 2) polylines.push(line);
      }
    } else if (g.type === 'Point' && Array.isArray(g.coordinates)) {
      const c = g.coordinates as number[];
      const lng = Number(c[0]);
      const lat = Number(c[1]);
      const alt = c.length >= 3 && Number.isFinite(Number(c[2])) ? Number(c[2]) : 0;
      if (isValidWgs84Coord(lng, lat)) points.push({ lng, lat, alt });
    }
  };

  if (parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
    let firstFeatureName: string | undefined;
    for (const feat of parsed.features as Array<Record<string, unknown>>) {
      const props = feat?.properties as Record<string, unknown> | undefined;
      if (!firstFeatureName && typeof props?.name === 'string' && props.name.trim()) {
        firstFeatureName = props.name.trim();
      }
      inspectGeometry(feat?.geometry);
    }
    if (firstFeatureName) {
      name = firstFeatureName;
    }
  } else if (parsed.type === 'Feature') {
    const props = parsed.properties as Record<string, unknown> | undefined;
    if (typeof props?.name === 'string' && props.name.trim()) {
      name = props.name.trim();
    }
    inspectGeometry(parsed.geometry);
  } else {
    inspectGeometry(parsed);
  }

  return { name, polygons, polylines, points };
}
