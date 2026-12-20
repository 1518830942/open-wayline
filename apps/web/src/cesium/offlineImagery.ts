import * as Cesium from 'cesium';
import type { BasemapConfig, BuiltInBasemapId, EditorTheme } from '@open-wayline/sdk/protocol';

/**
 * Clean-room 100% offline procedural canvas ImageryProvider.
 * Renders a crisp aerospace tactical grid with subtle deterministic elevation
 * contours so the 3D globe renders beautifully with ZERO external tile requests
 * and ZERO Cesium Ion tokens.
 */
export class OfflineTacticalImageryProvider {
  readonly tilingScheme: Cesium.WebMercatorTilingScheme;
  readonly tileWidth = 256;
  readonly tileHeight = 256;
  readonly maximumLevel = 20;
  readonly minimumLevel = 0;
  readonly rectangle: Cesium.Rectangle;
  readonly tileDiscardPolicy = undefined;
  readonly errorEvent: Cesium.Event;
  readonly credit: Cesium.Credit;
  readonly proxy = undefined;
  readonly hasAlphaChannel = false;

  private readonly theme: EditorTheme;

  constructor(theme: EditorTheme = 'dark') {
    this.theme = theme;
    this.tilingScheme = new Cesium.WebMercatorTilingScheme();
    this.rectangle = this.tilingScheme.rectangle;
    this.errorEvent = new Cesium.Event();
    this.credit = new Cesium.Credit('OpenWayline Offline Tactical Grid');
  }

  getTileCredits(_x: number, _y: number, _level: number): Cesium.Credit[] {
    return [];
  }

  requestImage(x: number, y: number, level: number): Promise<HTMLCanvasElement> {
    const canvas = document.createElement('canvas');
    canvas.width = this.tileWidth;
    canvas.height = this.tileHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return Promise.resolve(canvas);
    }

    const dark = this.theme === 'dark';
    const w = this.tileWidth;
    const h = this.tileHeight;

    // Base surface fill with subtle tile-to-tile tonal variation
    const checker = (x + y) % 2 === 0;
    ctx.fillStyle = dark ? (checker ? '#0c1524' : '#0d1728') : checker ? '#e9eff6' : '#e4ecf4';
    ctx.fillRect(0, 0, w, h);

    // Subtle deterministic topographic contour arcs
    ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(15, 23, 42, 0.055)';
    ctx.lineWidth = 1;
    const phaseX = ((x * 0.73 + level * 0.31) % 6.28) - 3.14;
    const phaseY = ((y * 0.59 + level * 0.17) % 6.28) - 3.14;
    for (let band = 0; band < 4; band += 1) {
      ctx.beginPath();
      const baseY = 36 + band * 58;
      for (let px = 0; px <= w; px += 16) {
        const wave =
          Math.sin(phaseX + (px / w) * Math.PI * 2 + band * 0.9) * 14 +
          Math.cos(phaseY + (px / w) * Math.PI + band * 0.5) * 9;
        const py = baseY + wave;
        if (px === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    // Minor sub-grid (64px)
    ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(15, 23, 42, 0.07)';
    ctx.lineWidth = 1;
    for (let i = 64; i < w; i += 64) {
      ctx.beginPath();
      ctx.moveTo(i + 0.5, 0);
      ctx.lineTo(i + 0.5, h);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, i + 0.5);
      ctx.lineTo(w, i + 0.5);
      ctx.stroke();
    }

    // Major tile border grid
    ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.19)' : 'rgba(2, 132, 199, 0.18)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    // Subtle precision crosshair at tile center for high zoom levels
    if (level >= 12) {
      ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.28)' : 'rgba(2, 132, 199, 0.25)';
      ctx.beginPath();
      ctx.moveTo(w / 2 - 6, h / 2 + 0.5);
      ctx.lineTo(w / 2 + 6, h / 2 + 0.5);
      ctx.moveTo(w / 2 + 0.5, h / 2 - 6);
      ctx.lineTo(w / 2 + 0.5, h / 2 + 6);
      ctx.stroke();
    }

    // Subtle coordinate label in corner
    if (level >= 2 && level <= 18) {
      ctx.fillStyle = dark ? 'rgba(148, 163, 184, 0.28)' : 'rgba(51, 65, 85, 0.3)';
      ctx.font = '10px ui-monospace, Menlo, monospace';
      ctx.fillText(`Z${level} ${x}/${y}`, 8, 16);
    }

    return Promise.resolve(canvas);
  }

  pickFeatures(): undefined {
    return undefined;
  }
}

export function createOfflineImageryProvider(theme: EditorTheme): Cesium.ImageryProvider {
  return new OfflineTacticalImageryProvider(theme) as unknown as Cesium.ImageryProvider;
}

export interface BasemapOptionMeta {
  id: BuiltInBasemapId;
  labelKey:
    | 'basemapOffline'
    | 'basemapAmapSat'
    | 'basemapAmapRoad'
    | 'basemapCartoDark'
    | 'basemapCartoLight'
    | 'basemapOsm'
    | 'basemapEsri'
    | 'basemapCustom';
  offline: boolean;
  domesticDirect?: boolean;
}

export const BASEMAP_OPTIONS: BasemapOptionMeta[] = [
  { id: 'offline-grid', labelKey: 'basemapOffline', offline: true },
  { id: 'amap-satellite', labelKey: 'basemapAmapSat', offline: false, domesticDirect: true },
  { id: 'amap-road', labelKey: 'basemapAmapRoad', offline: false, domesticDirect: true },
  { id: 'esri-imagery', labelKey: 'basemapEsri', offline: false },
  { id: 'osm', labelKey: 'basemapOsm', offline: false },
  { id: 'carto-dark', labelKey: 'basemapCartoDark', offline: false },
  { id: 'carto-light', labelKey: 'basemapCartoLight', offline: false },
  { id: 'custom', labelKey: 'basemapCustom', offline: false },
];

// ---- Clean-room GCJ-02 <-> WGS-84 WebMercator TilingScheme for Domestic China Basemaps ----
const KRASOVSKY_A = 6378245.0;
const KRASOVSKY_EE = 0.00669342162296594323;

function isOutOfChinaMainland(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformGcjLat(x: number, y: number): number {
  let ret =
    -100.0 +
    2.0 * x +
    3.0 * y +
    0.2 * y * y +
    0.1 * x * y +
    0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) /
    3.0;
  return ret;
}

function transformGcjLng(x: number, y: number): number {
  let ret =
    300.0 +
    x +
    2.0 * y +
    0.1 * x * x +
    0.1 * x * y +
    0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret +=
    ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) /
    3.0;
  return ret;
}

export function wgs84ToGcj02Deg(lng: number, lat: number): { lng: number; lat: number } {
  if (isOutOfChinaMainland(lng, lat)) return { lng, lat };
  let dLat = transformGcjLat(lng - 105.0, lat - 35.0);
  let dLng = transformGcjLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - KRASOVSKY_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((KRASOVSKY_A * (1 - KRASOVSKY_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180.0) / ((KRASOVSKY_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lng: lng + dLng, lat: lat + dLat };
}

export function gcj02ToWgs84Deg(lng: number, lat: number): { lng: number; lat: number } {
  if (isOutOfChinaMainland(lng, lat)) return { lng, lat };
  let wgsLng = lng;
  let wgsLat = lat;
  for (let i = 0; i < 2; i += 1) {
    const gcj = wgs84ToGcj02Deg(wgsLng, wgsLat);
    wgsLng = lng - (gcj.lng - wgsLng);
    wgsLat = lat - (gcj.lat - wgsLat);
  }
  return { lng: wgsLng, lat: wgsLat };
}

class Gcj02MercatorProjection extends Cesium.WebMercatorProjection {
  override project(
    cartographic: Cesium.Cartographic,
    result?: Cesium.Cartesian3,
  ): Cesium.Cartesian3 {
    const gcj = wgs84ToGcj02Deg(
      Cesium.Math.toDegrees(cartographic.longitude),
      Cesium.Math.toDegrees(cartographic.latitude),
    );
    return super.project(
      Cesium.Cartographic.fromDegrees(gcj.lng, gcj.lat, cartographic.height),
      result,
    );
  }

  override unproject(
    cartesian: Cesium.Cartesian3,
    result?: Cesium.Cartographic,
  ): Cesium.Cartographic {
    const gcjCarto = super.unproject(cartesian, result);
    const wgs = gcj02ToWgs84Deg(
      Cesium.Math.toDegrees(gcjCarto.longitude),
      Cesium.Math.toDegrees(gcjCarto.latitude),
    );
    if (result) {
      result.longitude = Cesium.Math.toRadians(wgs.lng);
      result.latitude = Cesium.Math.toRadians(wgs.lat);
      result.height = gcjCarto.height;
      return result;
    }
    return Cesium.Cartographic.fromDegrees(wgs.lng, wgs.lat, gcjCarto.height);
  }
}

function createGcj02WebMercatorTilingScheme(): Cesium.WebMercatorTilingScheme {
  const scheme = new Cesium.WebMercatorTilingScheme();
  (scheme as unknown as { _projection: Cesium.MapProjection })._projection =
    new Gcj02MercatorProjection(scheme.ellipsoid);
  return scheme;
}

export function createBasemapImageryProvider(
  config: BasemapConfig,
  theme: EditorTheme,
): Cesium.ImageryProvider | null {
  switch (config.provider) {
    case 'offline-grid':
      return createOfflineImageryProvider(theme);
    case 'amap-satellite':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
        subdomains: ['1', '2', '3', '4'],
        maximumLevel: 18,
        tilingScheme: createGcj02WebMercatorTilingScheme(),
        credit: '© AutoNavi Satellite Imagery (WGS-84 Aligned)',
      });
    case 'amap-road':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
        subdomains: ['1', '2', '3', '4'],
        maximumLevel: 18,
        tilingScheme: createGcj02WebMercatorTilingScheme(),
        credit: '© AutoNavi Road Map (WGS-84 Aligned)',
      });
    case 'carto-dark':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        subdomains: ['a', 'b', 'c', 'd'],
        maximumLevel: 19,
        credit: '© OpenStreetMap contributors © CARTO',
      });
    case 'carto-light':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
        subdomains: ['a', 'b', 'c', 'd'],
        maximumLevel: 19,
        credit: '© OpenStreetMap contributors © CARTO',
      });
    case 'osm':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        maximumLevel: 19,
        credit: '© OpenStreetMap contributors',
      });
    case 'esri-imagery':
      return new Cesium.UrlTemplateImageryProvider({
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        maximumLevel: 19,
        credit: 'Tiles © Esri',
      });
    case 'custom': {
      const rawUrl = config.url?.trim();
      if (!rawUrl) return null;
      const url = config.scheme === 'tms' ? rawUrl.replace('{y}', '{reverseY}') : rawUrl;
      return new Cesium.UrlTemplateImageryProvider({
        url,
        minimumLevel: config.minZoom ?? 0,
        maximumLevel: config.maxZoom ?? 20,
        credit: config.attribution || 'Custom XYZ/TMS Imagery',
      });
    }
    default:
      return createOfflineImageryProvider(theme);
  }
}
