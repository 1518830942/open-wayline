import { strToU8, unzipSync, zipSync } from 'fflate';
import { expect } from 'vitest';
import {
  enuToWgs84, type DjiComplianceRuleId, type GeoPoint2D, type GeoPoint3D,
  type HeightMode, type MissionType, type NoFlyZone, type Waypoint,
  type planMission, type validateDjiWpmlCompliance,
} from '../src/index.js';

type ComplianceReport = ReturnType<typeof validateDjiWpmlCompliance>;
type SafetyReport = ReturnType<typeof planMission>['safety'];

export const CENTER = { lng: 113.9432, lat: 22.5412 };
export const ORIGIN: GeoPoint3D = { ...CENTER, alt: 0 };
export const ALL_MISSION_TYPES: MissionType[] = [
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
];
export const ALL_HEIGHT_MODES: HeightMode[] = [
  'relativeToStartPoint', 'EGM96', 'WGS84', 'aboveGroundLevel', 'realTimeFollowSurface',
];
export const WPML_NS = 'xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6"';
export const kmlDoc = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<kml ${WPML_NS}><Document>${body}</Document></kml>`;
export const stripExt = (xml: string) => xml.replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, '');

export function mkKmz(tpl?: string, wl?: string, extra?: Record<string, Uint8Array>, level?: 0 | 6 | 9): Uint8Array {
  const files: Record<string, Uint8Array> = { ...extra };
  if (tpl !== undefined) files['wpmz/template.kml'] = strToU8(tpl);
  if (wl !== undefined) files['wpmz/waylines.wpml'] = strToU8(wl);
  return level !== undefined ? zipSync(files, { level }) : zipSync(files);
}

export const stripKmzExt = (res: { templateKml: string; waylinesWpml: string }) =>
  mkKmz(stripExt(res.templateKml), res.waylinesWpml);

export function mutateKmzXml(
  kmzBytes: Uint8Array,
  fn: (f: { templateKml: string; waylinesWpml: string }) => { templateKml: string; waylinesWpml: string },
): Uint8Array {
  const entries = unzipSync(kmzBytes);
  const dec = new TextDecoder();
  const next = fn({
    templateKml: dec.decode(entries['wpmz/template.kml']),
    waylinesWpml: dec.decode(entries['wpmz/waylines.wpml']),
  });
  return mkKmz(next.templateKml, next.waylinesWpml);
}

export const enuPoly = (pts: Array<[number, number]>, origin: GeoPoint3D = ORIGIN): GeoPoint2D[] =>
  pts.map(([east, north]) => {
    const g = enuToWgs84({ east, north, up: 0 }, origin);
    return { lng: g.lng, lat: g.lat };
  });

export const enuRect = (x0: number, y0: number, x1: number, y1: number, origin: GeoPoint3D = ORIGIN) =>
  enuPoly([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], origin);

export const geoRect = (w: number, s: number, e: number, n: number): GeoPoint2D[] => [
  { lng: w, lat: s }, { lng: e, lat: s }, { lng: e, lat: n }, { lng: w, lat: n },
];

export const mkWp = (index: number, lng: number, lat: number, alt: number, extra: Partial<Waypoint> = {}): Waypoint =>
  ({ id: `wp_${index}`, index, lng, lat, alt, actions: [], ...extra });

export const mkNfz = (id: string, name: string, polygon: GeoPoint2D[], extra: Partial<NoFlyZone> = {}): NoFlyZone =>
  ({ id, name, polygon, minAltM: 0, maxAltM: 300, severity: 'prohibited', ...extra });

export const hasRule = (r: ComplianceReport, ruleId: DjiComplianceRuleId) => r.issues.some((i) => i.ruleId === ruleId);
export const hasCode = (s: SafetyReport, code: string) => s.issues.some((i) => i.code === code);
export const expectTags = (xml: string, tags: string[]) => { for (const t of tags) expect(xml).toContain(t); };

export function expectCompliant(r: ComplianceReport, rules?: number) {
  expect(r.compliant).toBe(true);
  expect(r.score).toBe(100);
  if (rules !== undefined) expect([r.checkedRules, r.passedRules]).toEqual([rules, rules]);
}
