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
    | 'basemapCartoDark'
    | 'basemapCartoLight'
    | 'basemapOsm'
    | 'basemapEsri'
    | 'basemapCustom';
  offline: boolean;
}

export const BASEMAP_OPTIONS: BasemapOptionMeta[] = [
  { id: 'offline-grid', labelKey: 'basemapOffline', offline: true },
  { id: 'carto-dark', labelKey: 'basemapCartoDark', offline: false },
  { id: 'carto-light', labelKey: 'basemapCartoLight', offline: false },
  { id: 'osm', labelKey: 'basemapOsm', offline: false },
  { id: 'esri-imagery', labelKey: 'basemapEsri', offline: false },
  { id: 'custom', labelKey: 'basemapCustom', offline: false },
];

export function createBasemapImageryProvider(
  config: BasemapConfig,
  theme: EditorTheme,
): Cesium.ImageryProvider | null {
  switch (config.provider) {
    case 'offline-grid':
      return createOfflineImageryProvider(theme);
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
