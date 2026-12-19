import * as Cesium from 'cesium';
import type { BasemapConfig, BuiltInBasemapId, EditorTheme } from '@open-wayline/sdk/protocol';

/** Clean-room 100% offline procedural canvas ImageryProvider (zero network tiles or Ion). */
export class OfflineTacticalImageryProvider {
  readonly tilingScheme = new Cesium.WebMercatorTilingScheme();
  readonly tileWidth = 256;
  readonly tileHeight = 256;
  readonly maximumLevel = 20;
  readonly minimumLevel = 0;
  readonly rectangle = this.tilingScheme.rectangle;
  readonly tileDiscardPolicy = undefined;
  readonly errorEvent = new Cesium.Event();
  readonly credit = new Cesium.Credit('OpenWayline Offline Tactical Grid');
  readonly proxy = undefined;
  readonly hasAlphaChannel = false;

  constructor(private readonly theme: EditorTheme = 'dark') {}
  getTileCredits(): Cesium.Credit[] { return []; }
  pickFeatures(): undefined { return undefined; }

  requestImage(x: number, y: number, level: number): Promise<HTMLCanvasElement> {
    const canvas = document.createElement('canvas');
    const w = (canvas.width = this.tileWidth);
    const h = (canvas.height = this.tileHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) return Promise.resolve(canvas);

    const dark = this.theme === 'dark';
    const checker = (x + y) % 2 === 0;
    ctx.fillStyle = dark ? (checker ? '#0c1524' : '#0d1728') : checker ? '#e9eff6' : '#e4ecf4';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(15, 23, 42, 0.055)';
    ctx.lineWidth = 1;
    const phaseX = ((x * 0.73 + level * 0.31) % 6.28) - 3.14;
    const phaseY = ((y * 0.59 + level * 0.17) % 6.28) - 3.14;
    for (let band = 0; band < 4; band += 1) {
      ctx.beginPath();
      for (let px = 0; px <= w; px += 16) {
        const py = 36 + band * 58 + Math.sin(phaseX + (px / w) * Math.PI * 2 + band * 0.9) * 14 + Math.cos(phaseY + (px / w) * Math.PI + band * 0.5) * 9;
        px === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(15, 23, 42, 0.07)';
    ctx.beginPath();
    for (let i = 64; i < w; i += 64) {
      ctx.moveTo(i + 0.5, 0); ctx.lineTo(i + 0.5, h);
      ctx.moveTo(0, i + 0.5); ctx.lineTo(w, i + 0.5);
    }
    ctx.stroke();

    ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.19)' : 'rgba(2, 132, 199, 0.18)';
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    if (level >= 12) {
      ctx.strokeStyle = dark ? 'rgba(56, 189, 248, 0.28)' : 'rgba(2, 132, 199, 0.25)';
      ctx.beginPath();
      ctx.moveTo(w / 2 - 6, h / 2 + 0.5); ctx.lineTo(w / 2 + 6, h / 2 + 0.5);
      ctx.moveTo(w / 2 + 0.5, h / 2 - 6); ctx.lineTo(w / 2 + 0.5, h / 2 + 6);
      ctx.stroke();
    }
    if (level >= 2 && level <= 18) {
      ctx.fillStyle = dark ? 'rgba(148, 163, 184, 0.28)' : 'rgba(51, 65, 85, 0.3)';
      ctx.font = '10px ui-monospace, Menlo, monospace';
      ctx.fillText(`Z${level} ${x}/${y}`, 8, 16);
    }
    return Promise.resolve(canvas);
  }
}

export const createOfflineImageryProvider = (theme: EditorTheme): Cesium.ImageryProvider =>
  new OfflineTacticalImageryProvider(theme) as unknown as Cesium.ImageryProvider;

export interface BasemapOptionMeta {
  id: BuiltInBasemapId;
  labelKey: 'basemapOffline' | 'basemapCartoDark' | 'basemapCartoLight' | 'basemapOsm' | 'basemapEsri' | 'basemapCustom';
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

const ONLINE_SPECS: Record<string, [url: string, credit: string, subdomains?: string[]]> = {
  'carto-dark': ['https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png', '© OpenStreetMap contributors © CARTO', ['a', 'b', 'c', 'd']],
  'carto-light': ['https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png', '© OpenStreetMap contributors © CARTO', ['a', 'b', 'c', 'd']],
  osm: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png', '© OpenStreetMap contributors'],
  'esri-imagery': ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', 'Tiles © Esri'],
};

function isValidCustomTileUrl(rawUrl: string): boolean {
  if (!rawUrl.includes('{z}') || !rawUrl.includes('{x}') || (!rawUrl.includes('{y}') && !rawUrl.includes('{reverseY}'))) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.replace(/\{[^}]+\}/g, 'x'));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const clampZoomLevel = (v: number | undefined, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(22, Math.floor(v))) : fallback;

export function createBasemapImageryProvider(config: BasemapConfig, theme: EditorTheme): Cesium.ImageryProvider | null {
  if (config.provider === 'custom') {
    const rawUrl = config.url?.trim();
    if (!rawUrl || !isValidCustomTileUrl(rawUrl)) return null;
    const rawMin = clampZoomLevel(config.minZoom, 0);
    const rawMax = clampZoomLevel(config.maxZoom, 20);
    return new Cesium.UrlTemplateImageryProvider({
      url: config.scheme === 'tms' ? rawUrl.replaceAll('{y}', '{reverseY}') : rawUrl,
      minimumLevel: Math.min(rawMin, rawMax),
      maximumLevel: Math.max(rawMin, rawMax),
      credit: config.attribution || 'Custom XYZ/TMS Imagery',
    });
  }
  const spec = ONLINE_SPECS[config.provider];
  return spec
    ? new Cesium.UrlTemplateImageryProvider({ url: spec[0], credit: spec[1], subdomains: spec[2], maximumLevel: 19 })
    : createOfflineImageryProvider(theme);
}
