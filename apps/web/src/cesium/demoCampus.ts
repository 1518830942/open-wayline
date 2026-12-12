import * as Cesium from 'cesium';
import type { GeoPoint2D, GeoPoint3D, InspectVolume } from '@open-wayline/core';

/**
 * Clean-room procedural 3D Architectural Campus built strictly with CesiumJS
 * geometric entities. Gives every user and tester an instant, 100% offline,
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

function addExtrudedBlock(
  ds: Cesium.CustomDataSource,
  id: string,
  name: string,
  footprint: GeoPoint2D[],
  baseHeight: number,
  topHeight: number,
  fillHex: string,
  outlineHex: string,
  alpha = 0.96,
): void {
  ds.entities.add({
    id,
    name,
    polygon: {
      hierarchy: new Cesium.PolygonHierarchy(toCartesianRing(footprint)),
      height: baseHeight,
      extrudedHeight: topHeight,
      material: Cesium.Color.fromCssColorString(fillHex).withAlpha(alpha),
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString(outlineHex).withAlpha(0.75),
      outlineWidth: 1,
      closeTop: true,
      closeBottom: true,
    },
  });
}

/**
 * Populates a Cesium CustomDataSource with the complete procedural 3D Demo Campus.
 */
export function buildDemoCampusDataSource(): Cesium.CustomDataSource {
  const ds = new Cesium.CustomDataSource('openwayline-demo-campus');

  // 1. Campus concrete apron / plaza
  addExtrudedBlock(
    ds,
    'campus-plaza',
    'Campus Plaza Deck',
    rectFootprint(0, 6, 156, 132),
    0,
    0.5,
    '#1f2a3d',
    '#38bdf8',
    0.92,
  );

  // Courtyard green lawn accent
  addExtrudedBlock(
    ds,
    'campus-courtyard',
    'Central Courtyard',
    rectFootprint(-4, -22, 34, 22),
    0.5,
    0.9,
    '#14532d',
    '#22c55e',
    0.92,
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
      material: Cesium.Color.fromCssColorString('#1e293b'),
      outline: true,
      outlineColor: Cesium.Color.fromCssColorString('#f59e0b'),
    },
    label: {
      text: 'H  TAKEOFF',
      font: '600 11px Inter, sans-serif',
      fillColor: Cesium.Color.fromCssColorString('#fbbf24'),
      outlineColor: Cesium.Color.fromCssColorString('#090e17'),
      outlineWidth: 3,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE,
      pixelOffset: new Cesium.Cartesian2(0, -18),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  // 2. Main Glass Tower (stepped architectural tiers + floor bands + rooftop equipment)
  addExtrudedBlock(
    ds,
    'campus-tower-base',
    DEMO_MAIN_TOWER.name,
    DEMO_MAIN_TOWER.footprint,
    0.5,
    72,
    '#254263',
    '#7dd3fc',
    0.97,
  );

  // Structural glass mullion bands along the tower every 18m
  for (const bandH of [18, 36, 54, 72]) {
    const ring = [...DEMO_MAIN_TOWER.footprint, DEMO_MAIN_TOWER.footprint[0]!].map((p) =>
      Cesium.Cartesian3.fromDegrees(p.lng, p.lat, bandH),
    );
    ds.entities.add({
      id: `campus-tower-band-${bandH}`,
      polyline: {
        positions: ring,
        width: 1.8,
        material: Cesium.Color.fromCssColorString('#7dd3fc').withAlpha(0.65),
      },
    });
  }

  // Tower rooftop mechanical penthouse & crown
  addExtrudedBlock(
    ds,
    'campus-tower-penthouse',
    'Tower Rooftop Penthouse',
    rectFootprint(-4, 10, 16, 12),
    72,
    78,
    '#334155',
    '#94a3b8',
    0.98,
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
      material: Cesium.Color.fromCssColorString('#0f172a'),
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
      material: Cesium.Color.fromCssColorString('#e2e8f0'),
    },
  });

  // 3. West Stepped Podium (lower base + upper step + skylight)
  addExtrudedBlock(
    ds,
    'campus-podium-low',
    'West Podium Level 1',
    DEMO_PODIUM.footprint,
    0.5,
    15,
    '#57534e',
    '#d6d3d1',
    0.97,
  );
  addExtrudedBlock(
    ds,
    'campus-podium-high',
    'West Podium Level 2',
    rectFootprint(-34, -2, 22, 18),
    15,
    24,
    '#78716c',
    '#e7e5e4',
    0.97,
  );
  addExtrudedBlock(
    ds,
    'campus-podium-skylight',
    'Atrium Skylight',
    rectFootprint(-34, -2, 12, 8),
    24,
    26.5,
    '#0ea5e9',
    '#bae6fd',
    0.72,
  );

  // 4. East R&D Block + HVAC Chillers
  addExtrudedBlock(
    ds,
    'campus-east-lab',
    DEMO_EAST_LAB.name,
    DEMO_EAST_LAB.footprint,
    0.5,
    38,
    '#1e3a4c',
    '#5eead4',
    0.97,
  );
  addExtrudedBlock(
    ds,
    'campus-east-hvac-1',
    'HVAC Chiller Unit 1',
    rectFootprint(36, -8, 6, 4),
    38,
    41,
    '#64748b',
    '#cbd5e1',
    0.98,
  );
  addExtrudedBlock(
    ds,
    'campus-east-hvac-2',
    'HVAC Chiller Unit 2',
    rectFootprint(45, -12, 6, 4),
    38,
    41,
    '#64748b',
    '#cbd5e1',
    0.98,
  );

  // 5. North Solar Canopy Pavilion (structural columns + photovoltaic solar array deck)
  addExtrudedBlock(
    ds,
    'campus-solar-deck',
    DEMO_SOLAR_CANOPY.name,
    DEMO_SOLAR_CANOPY.footprint,
    9.5,
    12,
    '#1d4ed8',
    '#93c5fd',
    0.95,
  );
  // Structural support piers beneath the solar canopy
  for (const pierX of [-22, -6, 10]) {
    addExtrudedBlock(
      ds,
      `campus-solar-pier-${pierX}`,
      'Canopy Pier',
      rectFootprint(pierX, 44, 3.2, 3.2),
      0.5,
      9.5,
      '#475569',
      '#94a3b8',
      0.98,
    );
  }
  // Solar panel grid divider lines on top of canopy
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
        material: Cesium.Color.fromCssColorString('#bfdbfe').withAlpha(0.7),
      },
    });
  }

  return ds;
}
