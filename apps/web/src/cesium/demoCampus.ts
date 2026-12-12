import * as Cesium from 'cesium';
import type { GeoPoint2D, GeoPoint3D, InspectVolume } from '@open-wayline/core';
import type { EditorTheme } from '@open-wayline/sdk/protocol';

/**
 * Clean-room procedural 3D Architectural Campus built strictly with CesiumJS
 * opaque geometric entities. Gives every user and tester an instant, 100% offline,
 * pickable 3D urban campus for building-aware Facade, Solid Orbit, Surface
 * Envelope Inspection, and Oblique 3D mission planning.
 */

export const DEMO_CAMPUS_CENTER: GeoPoint3D = {
  lng: 113.9435,
  lat: 22.5328,
  alt: 0,
};

const METERS_PER_DEG_LAT = 111_320;

export function offsetFromCampus(eastM: number, northM: number): GeoPoint2D {
  const cosLat = Math.cos((DEMO_CAMPUS_CENTER.lat * Math.PI) / 180);
  return {
    lng: DEMO_CAMPUS_CENTER.lng + eastM / (METERS_PER_DEG_LAT * cosLat),
    lat: DEMO_CAMPUS_CENTER.lat + northM / METERS_PER_DEG_LAT,
  };
}

function rectFootprint(
  centerEastM: number,
  centerNorthM: number,
  widthM: number,
  depthM: number,
): GeoPoint2D[] {
  const hw = widthM / 2;
  const hd = depthM / 2;
  return [
    offsetFromCampus(centerEastM - hw, centerNorthM - hd),
    offsetFromCampus(centerEastM + hw, centerNorthM - hd),
    offsetFromCampus(centerEastM + hw, centerNorthM + hd),
    offsetFromCampus(centerEastM - hw, centerNorthM + hd),
  ];
}

export const DEMO_TAKEOFF_POINT: GeoPoint3D = {
  ...offsetFromCampus(-58, -52),
  alt: 0,
};

export const DEMO_MAIN_TOWER = {
  name: 'NorthGlass Tower A',
  center: offsetFromCampus(0, 8),
  widthM: 32,
  depthM: 24,
  baseHeightM: 0,
  topHeightM: 72,
  crownTopHeightM: 78,
  footprint: rectFootprint(0, 8, 32, 24),
  /** South-facing curtain wall baseline (west -> east) */
  southFacadeBaseline: [offsetFromCampus(-16, -4), offsetFromCampus(16, -4)] as GeoPoint2D[],
};

export const DEMO_PODIUM = {
  name: 'West Stepped Podium',
  center: offsetFromCampus(-36, -6),
  widthM: 34,
  depthM: 28,
  baseHeightM: 0,
  topHeightM: 24,
  footprint: rectFootprint(-36, -6, 34, 28),
};

export const DEMO_EAST_LAB = {
  name: 'East R&D Block',
  center: offsetFromCampus(40, -10),
  widthM: 28,
  depthM: 22,
  baseHeightM: 0,
  topHeightM: 38,
  footprint: rectFootprint(40, -10, 28, 22),
};

export const DEMO_SOLAR_CANOPY = {
  name: 'North Solar Canopy',
  center: offsetFromCampus(-6, 44),
  widthM: 44,
  depthM: 16,
  baseHeightM: 0,
  topHeightM: 12,
  footprint: rectFootprint(-6, 44, 44, 16),
};

export const DEMO_CAMPUS_VOLUMES: InspectVolume[] = [
  {
    id: 'vol-main-tower',
    name: DEMO_MAIN_TOWER.name,
    footprint: DEMO_MAIN_TOWER.footprint,
    baseHeightM: 0,
    topHeightM: DEMO_MAIN_TOWER.crownTopHeightM,
    inspectRoof: true,
  },
  {
    id: 'vol-east-lab',
    name: DEMO_EAST_LAB.name,
    footprint: DEMO_EAST_LAB.footprint,
    baseHeightM: 0,
    topHeightM: DEMO_EAST_LAB.topHeightM,
    inspectRoof: true,
  },
];

export const DEMO_SURVEY_POLYGON: GeoPoint2D[] = rectFootprint(0, 6, 170, 145);

export const DEMO_CORRIDOR_POLYLINE: GeoPoint2D[] = [
  offsetFromCampus(-95, -45),
  offsetFromCampus(-20, -32),
  offsetFromCampus(45, -28),
  offsetFromCampus(105, 18),
];

export const DEMO_PATROL_ROUTE: GeoPoint2D[] = [
  offsetFromCampus(-68, -46),
  offsetFromCampus(66, -46),
  offsetFromCampus(66, 58),
  offsetFromCampus(-68, 58),
  offsetFromCampus(-68, -46),
];

export const DEMO_NFZ_POLYGON: GeoPoint2D[] = rectFootprint(44, 34, 34, 28);

function toCartesianRing(points: GeoPoint2D[]): Cesium.Cartesian3[] {
  return points.map((p) => Cesium.Cartesian3.fromDegrees(p.lng, p.lat, 0));
}

function addOpaqueBlock(
  ds: Cesium.CustomDataSource,
  id: string,
  name: string,
  footprint: GeoPoint2D[],
  baseHeight: number,
  topHeight: number,
  fillHex: string,
  outlineHex: string,
  alpha = 1.0,
): void {
  const fillColor =
    alpha >= 1.0
      ? Cesium.Color.fromCssColorString(fillHex)
      : Cesium.Color.fromCssColorString(fillHex).withAlpha(alpha);
  ds.entities.add({
    id,
    name,
    polygon: {
      hierarchy: new Cesium.PolygonHierarchy(toCartesianRing(footprint)),
      height: baseHeight,
      extrudedHeight: topHeight,
      material: fillColor,
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString(outlineHex),
      outlineWidth: 1,
      closeTop: true,
      closeBottom: true,
    },
  });
}

/**
 * Populates a Cesium CustomDataSource with the complete procedural 3D Demo Campus.
 * Uses fully opaque solid geometry (alpha = 1.0) so Cesium depth-tests walls cleanly
 * without translucent X-ray bleed-through, and adapts cleanly to Dark & Light themes.
 */
export function populateDemoCampusDataSource(
  ds: Cesium.CustomDataSource,
  theme: EditorTheme = 'dark',
): void {
  ds.entities.removeAll();
  const isLight = theme === 'light';

  // 1. Campus concrete apron / plaza
  addOpaqueBlock(
    ds,
    'campus-plaza',
    'Campus Plaza Deck',
    rectFootprint(0, 6, 156, 132),
    0,
    0.5,
    isLight ? '#cbd5e1' : '#1b2538',
    isLight ? '#0284c7' : '#38bdf8',
    1.0,
  );

  // Courtyard green lawn accent
  addOpaqueBlock(
    ds,
    'campus-courtyard',
    'Central Courtyard',
    rectFootprint(-4, -22, 34, 22),
    0.5,
    0.9,
    isLight ? '#22c55e' : '#166534',
    isLight ? '#15803d' : '#4ade80',
    1.0,
  );

  // Takeoff Helipad in SW courtyard
  const padPos = Cesium.Cartesian3.fromDegrees(DEMO_TAKEOFF_POINT.lng, DEMO_TAKEOFF_POINT.lat, 0.7);
  ds.entities.add({
    id: 'campus-takeoff-pad',
    name: 'Drone Launch Pad (H)',
    position: padPos,
    cylinder: {
      length: 0.4,
      topRadius: 6.5,
      bottomRadius: 6.8,
      material: Cesium.Color.fromCssColorString(isLight ? '#334155' : '#1e293b'),
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString(isLight ? '#d97706' : '#f59e0b'),
    },
    label: {
      text: 'H  TAKEOFF',
      font: '700 11px Inter, sans-serif',
      fillColor: Cesium.Color.fromCssColorString(isLight ? '#ffffff' : '#fbbf24'),
      outlineColor: Cesium.Color.fromCssColorString('#0f172a'),
      outlineWidth: 4,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE,
      pixelOffset: new Cesium.Cartesian2(0, -18),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  // 2. Main Glass Tower (fully opaque solid curtain-wall facade + floor mullions)
  addOpaqueBlock(
    ds,
    'campus-tower-base',
    DEMO_MAIN_TOWER.name,
    DEMO_MAIN_TOWER.footprint,
    0.5,
    72,
    isLight ? '#35608a' : '#254263',
    isLight ? '#0f172a' : '#7dd3fc',
    1.0,
  );

  // Structural floor mullion bands along the tower every 18m
  for (const bandH of [18, 36, 54, 72]) {
    const ring = [...DEMO_MAIN_TOWER.footprint, DEMO_MAIN_TOWER.footprint[0]!].map((p) =>
      Cesium.Cartesian3.fromDegrees(p.lng, p.lat, bandH),
    );
    ds.entities.add({
      id: `campus-tower-band-${bandH}`,
      polyline: {
        positions: ring,
        width: 1.8,
        material: Cesium.Color.fromCssColorString(isLight ? '#bae6fd' : '#7dd3fc').withAlpha(0.85),
      },
    });
  }

  // Tower rooftop mechanical penthouse & crown
  addOpaqueBlock(
    ds,
    'campus-tower-penthouse',
    'Tower Rooftop Penthouse',
    rectFootprint(-4, 10, 16, 12),
    72,
    78,
    isLight ? '#475569' : '#334155',
    isLight ? '#1e293b' : '#94a3b8',
    1.0,
  );

  // Rooftop Helipad circle on Tower east roof
  const roofPadCenter = offsetFromCampus(9, 6);
  ds.entities.add({
    id: 'campus-tower-helipad',
    name: 'Tower Rooftop Helipad',
    position: Cesium.Cartesian3.fromDegrees(roofPadCenter.lng, roofPadCenter.lat, 72.3),
    cylinder: {
      length: 0.5,
      topRadius: 5.2,
      bottomRadius: 5.2,
      material: Cesium.Color.fromCssColorString('#1e293b'),
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString('#38bdf8'),
    },
  });

  // Communication mast on penthouse
  const mastPos = offsetFromCampus(-8, 12);
  ds.entities.add({
    id: 'campus-tower-mast',
    name: 'Rooftop Antenna Mast',
    position: Cesium.Cartesian3.fromDegrees(mastPos.lng, mastPos.lat, 82),
    cylinder: {
      length: 8,
      topRadius: 0.35,
      bottomRadius: 0.7,
      material: Cesium.Color.fromCssColorString(isLight ? '#334155' : '#e2e8f0'),
    },
  });

  // 3. West Stepped Podium (lower base + upper step + skylight)
  addOpaqueBlock(
    ds,
    'campus-podium-low',
    'West Podium Level 1',
    DEMO_PODIUM.footprint,
    0.5,
    15,
    isLight ? '#948d84' : '#57534e',
    isLight ? '#44403c' : '#d6d3d1',
    1.0,
  );
  addOpaqueBlock(
    ds,
    'campus-podium-high',
    'West Podium Level 2',
    rectFootprint(-34, -2, 22, 18),
    15,
    24,
    isLight ? '#ada69c' : '#78716c',
    isLight ? '#44403c' : '#e7e5e4',
    1.0,
  );
  addOpaqueBlock(
    ds,
    'campus-podium-skylight',
    'Atrium Skylight',
    rectFootprint(-34, -2, 12, 8),
    24,
    26.5,
    isLight ? '#0284c7' : '#0ea5e9',
    isLight ? '#0c4a6e' : '#bae6fd',
    1.0,
  );

  // 4. East R&D Block + HVAC Chillers
  addOpaqueBlock(
    ds,
    'campus-east-lab',
    DEMO_EAST_LAB.name,
    DEMO_EAST_LAB.footprint,
    0.5,
    38,
    isLight ? '#2c5f72' : '#1e3a4c',
    isLight ? '#0f172a' : '#5eead4',
    1.0,
  );
  addOpaqueBlock(
    ds,
    'campus-east-hvac-1',
    'HVAC Chiller Unit 1',
    rectFootprint(36, -8, 6, 4),
    38,
    41,
    isLight ? '#64748b' : '#64748b',
    isLight ? '#1e293b' : '#cbd5e1',
    1.0,
  );
  addOpaqueBlock(
    ds,
    'campus-east-hvac-2',
    'HVAC Chiller Unit 2',
    rectFootprint(45, -12, 6, 4),
    38,
    41,
    isLight ? '#64748b' : '#64748b',
    isLight ? '#1e293b' : '#cbd5e1',
    1.0,
  );

  // 5. North Solar Canopy Pavilion (structural columns + photovoltaic solar array deck)
  addOpaqueBlock(
    ds,
    'campus-solar-deck',
    DEMO_SOLAR_CANOPY.name,
    DEMO_SOLAR_CANOPY.footprint,
    9.5,
    12,
    isLight ? '#1e40af' : '#1d4ed8',
    isLight ? '#1e3a8a' : '#93c5fd',
    1.0,
  );
  for (const pierX of [-22, -6, 10]) {
    addOpaqueBlock(
      ds,
      `campus-solar-pier-${pierX}`,
      'Canopy Pier',
      rectFootprint(pierX, 44, 3.2, 3.2),
      0.5,
      9.5,
      '#475569',
      isLight ? '#1e293b' : '#94a3b8',
      1.0,
    );
  }
  for (let gx = -24; gx <= 12; gx += 6) {
    const p1 = offsetFromCampus(gx, 36);
    const p2 = offsetFromCampus(gx, 52);
    ds.entities.add({
      id: `campus-solar-grid-${gx}`,
      polyline: {
        positions: [
          Cesium.Cartesian3.fromDegrees(p1.lng, p1.lat, 12.15),
          Cesium.Cartesian3.fromDegrees(p2.lng, p2.lat, 12.15),
        ],
        width: 1.5,
        material: Cesium.Color.fromCssColorString('#bfdbfe').withAlpha(0.8),
      },
    });
  }
}

export function buildDemoCampusDataSource(theme: EditorTheme = 'dark'): Cesium.CustomDataSource {
  const ds = new Cesium.CustomDataSource('openwayline-demo-campus');
  populateDemoCampusDataSource(ds, theme);
  return ds;
}
