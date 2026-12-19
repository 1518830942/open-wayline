import * as Cesium from 'cesium';
import type { GeoPoint2D, GeoPoint3D, InspectVolume } from '@open-wayline/core';
import type { EditorTheme } from '@open-wayline/sdk/protocol';

/** Clean-room procedural 3D Architectural Campus built with opaque CesiumJS geometry. */
export const DEMO_CAMPUS_CENTER: GeoPoint3D = { lng: 113.9435, lat: 22.5328, alt: 0 };
const METERS_PER_DEG_LAT = 111_320;

export function offsetFromCampus(eastM: number, northM: number): GeoPoint2D {
  const cosLat = Math.cos((DEMO_CAMPUS_CENTER.lat * Math.PI) / 180);
  return {
    lng: DEMO_CAMPUS_CENTER.lng + eastM / (METERS_PER_DEG_LAT * cosLat),
    lat: DEMO_CAMPUS_CENTER.lat + northM / METERS_PER_DEG_LAT,
  };
}

function rectFootprint(cx: number, cy: number, widthM: number, depthM: number): GeoPoint2D[] {
  const hw = widthM / 2;
  const hd = depthM / 2;
  return [
    offsetFromCampus(cx - hw, cy - hd),
    offsetFromCampus(cx + hw, cy - hd),
    offsetFromCampus(cx + hw, cy + hd),
    offsetFromCampus(cx - hw, cy + hd),
  ];
}

function makeBuilding(name: string, cx: number, cy: number, widthM: number, depthM: number, topHeightM: number) {
  return { name, center: offsetFromCampus(cx, cy), widthM, depthM, baseHeightM: 0, topHeightM, footprint: rectFootprint(cx, cy, widthM, depthM) };
}

export const DEMO_TAKEOFF_POINT: GeoPoint3D = { ...offsetFromCampus(-58, -52), alt: 0 };

export const DEMO_MAIN_TOWER = {
  ...makeBuilding('NorthGlass Tower A', 0, 8, 32, 24, 72),
  crownTopHeightM: 78,
  southFacadeBaseline: [offsetFromCampus(-16, -4), offsetFromCampus(16, -4)] as GeoPoint2D[],
};
export const DEMO_PODIUM = makeBuilding('West Stepped Podium', -36, -6, 34, 28, 24);
export const DEMO_EAST_LAB = makeBuilding('East R&D Block', 40, -10, 28, 22, 38);
export const DEMO_SOLAR_CANOPY = makeBuilding('North Solar Canopy', -6, 44, 44, 16, 12);

export const DEMO_CAMPUS_VOLUMES: InspectVolume[] = [
  { id: 'vol-main-tower', name: DEMO_MAIN_TOWER.name, footprint: DEMO_MAIN_TOWER.footprint, baseHeightM: 0, topHeightM: DEMO_MAIN_TOWER.crownTopHeightM, inspectRoof: true },
  { id: 'vol-east-lab', name: DEMO_EAST_LAB.name, footprint: DEMO_EAST_LAB.footprint, baseHeightM: 0, topHeightM: DEMO_EAST_LAB.topHeightM, inspectRoof: true },
];

export const DEMO_SURVEY_POLYGON: GeoPoint2D[] = rectFootprint(0, 6, 170, 145);
export const DEMO_NFZ_POLYGON: GeoPoint2D[] = rectFootprint(44, 34, 34, 28);
export const DEMO_CORRIDOR_POLYLINE: GeoPoint2D[] = [
  offsetFromCampus(-95, -45), offsetFromCampus(-20, -32), offsetFromCampus(45, -28), offsetFromCampus(105, 18),
];
export const DEMO_PATROL_ROUTE: GeoPoint2D[] = [
  offsetFromCampus(-68, -46), offsetFromCampus(66, -46), offsetFromCampus(66, 58), offsetFromCampus(-68, 58), offsetFromCampus(-68, -46),
];

type BlockSpec = [id: string, name: string, fp: GeoPoint2D[], baseH: number, topH: number, dFill: string, dOut: string, lFill: string, lOut: string];

const CAMPUS_BLOCKS: readonly BlockSpec[] = [
  ['campus-plaza', 'Campus Plaza Deck', rectFootprint(0, 6, 156, 132), 0, 0.5, '#1b2538', '#38bdf8', '#cbd5e1', '#0284c7'],
  ['campus-courtyard', 'Central Courtyard', rectFootprint(-4, -22, 34, 22), 0.5, 0.9, '#166534', '#4ade80', '#22c55e', '#15803d'],
  ['campus-tower-base', DEMO_MAIN_TOWER.name, DEMO_MAIN_TOWER.footprint, 0.5, 72, '#254263', '#7dd3fc', '#35608a', '#0f172a'],
  ['campus-tower-penthouse', 'Tower Rooftop Penthouse', rectFootprint(-4, 10, 16, 12), 72, 78, '#334155', '#94a3b8', '#475569', '#1e293b'],
  ['campus-podium-low', 'West Podium Level 1', DEMO_PODIUM.footprint, 0.5, 15, '#57534e', '#d6d3d1', '#948d84', '#44403c'],
  ['campus-podium-high', 'West Podium Level 2', rectFootprint(-34, -2, 22, 18), 15, 24, '#78716c', '#e7e5e4', '#ada69c', '#44403c'],
  ['campus-podium-skylight', 'Atrium Skylight', rectFootprint(-34, -2, 12, 8), 24, 26.5, '#0ea5e9', '#bae6fd', '#0284c7', '#0c4a6e'],
  ['campus-east-lab', DEMO_EAST_LAB.name, DEMO_EAST_LAB.footprint, 0.5, 38, '#1e3a4c', '#5eead4', '#2c5f72', '#0f172a'],
  ['campus-east-hvac-1', 'HVAC Chiller Unit 1', rectFootprint(36, -8, 6, 4), 38, 41, '#64748b', '#cbd5e1', '#64748b', '#1e293b'],
  ['campus-east-hvac-2', 'HVAC Chiller Unit 2', rectFootprint(45, -12, 6, 4), 38, 41, '#64748b', '#cbd5e1', '#64748b', '#1e293b'],
  ['campus-solar-deck', DEMO_SOLAR_CANOPY.name, DEMO_SOLAR_CANOPY.footprint, 9.5, 12, '#1d4ed8', '#93c5fd', '#1e40af', '#1e3a8a'],
  ...([-22, -6, 10] as const).map(
    (x): BlockSpec => [`campus-solar-pier-${x}`, 'Canopy Pier', rectFootprint(x, 44, 3.2, 3.2), 0.5, 9.5, '#475569', '#94a3b8', '#475569', '#1e293b'],
  ),
];

type CylSpec = [id: string, name: string, pt: GeoPoint2D, alt: number, len: number, rTop: number, rBot: number, dFill: string, lFill: string, dOut?: string, lOut?: string, label?: string];

const CAMPUS_CYLINDERS: readonly CylSpec[] = [
  ['campus-takeoff-pad', 'Drone Launch Pad (H)', DEMO_TAKEOFF_POINT, 0.7, 0.4, 6.5, 6.8, '#1e293b', '#334155', '#f59e0b', '#d97706', 'H  TAKEOFF'],
  ['campus-tower-helipad', 'Tower Rooftop Helipad', offsetFromCampus(9, 6), 72.3, 0.5, 5.2, 5.2, '#1e293b', '#1e293b', '#38bdf8', '#38bdf8'],
  ['campus-tower-mast', 'Rooftop Antenna Mast', offsetFromCampus(-8, 12), 82, 8, 0.35, 0.7, '#e2e8f0', '#334155'],
];

const css = (hex: string) => Cesium.Color.fromCssColorString(hex);

export function populateDemoCampusDataSource(
  ds: Cesium.CustomDataSource,
  theme: EditorTheme = 'dark',
): void {
  ds.entities.removeAll();
  const isLight = theme === 'light';

  for (const [id, name, fp, baseH, topH, dFill, dOut, lFill, lOut] of CAMPUS_BLOCKS) {
    ds.entities.add({
      id,
      name,
      polygon: {
        hierarchy: new Cesium.PolygonHierarchy(fp.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 0))),
        height: baseH,
        extrudedHeight: topH,
        material: css(isLight ? lFill : dFill),
        outline: true,
        outlineColor: css(isLight ? lOut : dOut),
        outlineWidth: 1,
        closeTop: true,
        closeBottom: true,
      },
    });
  }

  for (const [id, name, pt, alt, length, topRadius, bottomRadius, dFill, lFill, dOut, lOut, label] of CAMPUS_CYLINDERS) {
    const outHex = isLight ? lOut : dOut;
    ds.entities.add({
      id,
      name,
      position: Cesium.Cartesian3.fromDegrees(pt.lng, pt.lat, alt),
      cylinder: {
        length,
        topRadius,
        bottomRadius,
        material: css(isLight ? lFill : dFill),
        ...(outHex ? { outline: true, outlineColor: css(outHex) } : {}),
      },
      ...(label
        ? {
            label: {
              text: label,
              font: '700 11px Inter, sans-serif',
              fillColor: css(isLight ? '#ffffff' : '#fbbf24'),
              outlineColor: css('#0f172a'),
              outlineWidth: 4,
              style: Cesium.LabelStyle.FILL_AND_OUTLINE,
              pixelOffset: new Cesium.Cartesian2(0, -18),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          }
        : {}),
    });
  }

  const mullionMat = css(isLight ? '#bae6fd' : '#7dd3fc').withAlpha(0.85);
  for (const bandH of [18, 36, 54, 72]) {
    ds.entities.add({
      id: `campus-tower-band-${bandH}`,
      polyline: {
        positions: [...DEMO_MAIN_TOWER.footprint, DEMO_MAIN_TOWER.footprint[0]!].map((p) =>
          Cesium.Cartesian3.fromDegrees(p.lng, p.lat, bandH),
        ),
        width: 1.8,
        material: mullionMat,
      },
    });
  }
  const solarMat = css('#bfdbfe').withAlpha(0.8);
  for (let gx = -24; gx <= 12; gx += 6) {
    const p1 = offsetFromCampus(gx, 36);
    const p2 = offsetFromCampus(gx, 52);
    ds.entities.add({
      id: `campus-solar-grid-${gx}`,
      polyline: {
        positions: [Cesium.Cartesian3.fromDegrees(p1.lng, p1.lat, 12.15), Cesium.Cartesian3.fromDegrees(p2.lng, p2.lat, 12.15)],
        width: 1.5,
        material: solarMat,
      },
    });
  }
}

export function buildDemoCampusDataSource(theme: EditorTheme = 'dark'): Cesium.CustomDataSource {
  const ds = new Cesium.CustomDataSource('openwayline-demo-campus');
  populateDemoCampusDataSource(ds, theme);
  return ds;
}
