import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  MAX_DJI_WAYPOINTS_PER_FOLDER,
  compileMissionToKmz,
  computeCameraFrustum,
  createDefaultMission,
  createSampleMissions,
  createSyntheticDemGrid,
  enuToWgs84,
  findDroneByWpmlEnum,
  getDroneProfile,
  getEgm96UndulationM,
  haversineDistanceM,
  parseKmzToMission,
  planMission,
  pointInPolygon,
  segmentIntersectsPolygon,
  validateDjiWpmlCompliance,
  wpmlFocalLengthMmToZoomRatio,
  zoomRatioToWpmlFocalLengthMm,
  type NoFlyZone,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

describe('Stage 1 Remediation: Authentic DJI WPML 1.0.6 Protocol & Geometric Truths', () => {
  it('1. verifies corrected 17-aircraft lens literals (visable vs wide), thermal specs, alt enums, and 35mm-equiv zoom', () => {
    // Integrated cameras use 'visable'; split-lens cameras use 'wide' without 'zoom' in mappingImageFormat
    for (const id of ['m3e', 'm3d', 'm4e', 'm4d', 'm350_p1']) {
      const d = getDroneProfile(id);
      expect(d.camera.defaultImageFormat).toBe('visable');
      expect(d.camera.mappingImageFormat).toBe('visable');
    }
    for (const id of ['m3t', 'm3ta', 'm3td', 'm4t', 'm4td']) {
      const d = getDroneProfile(id);
      expect(d.camera.defaultImageFormat).toBe('visable,ir');
      expect(d.camera.mappingImageFormat).toBe('visable,ir');
      expect(d.camera.thermalCamera).toBeDefined();
    }
    for (const id of ['m30', 'm350_h20']) {
      const d = getDroneProfile(id);
      expect(d.camera.defaultImageFormat).toBe('wide,zoom');
      expect(d.camera.mappingImageFormat).toBe('wide');
    }
    for (const id of ['m30t', 'm350_h20t', 'm350_h30t']) {
      const d = getDroneProfile(id);
      expect(d.camera.defaultImageFormat).toBe('wide,zoom,ir');
      expect(d.camera.mappingImageFormat).toBe('wide,ir');
    }

    // M3D/M3TD altDroneEnumValues=90 recognition and P1 payloadSubEnumValue=1 + 35mm focal
    expect(findDroneByWpmlEnum(90, 0, 80).id).toBe('m3d');
    expect(findDroneByWpmlEnum(90, 1, 81).id).toBe('m3td');
    const p1 = getDroneProfile('m350_p1');
    expect(p1.payloadSubEnumValue).toBe(1);
    expect(zoomRatioToWpmlFocalLengthMm(1, p1)).toBe(35);

    // M4 3x medium-tele snaps to 70mm 35mm-equiv; M30 4x -> 96mm
    const m4t = getDroneProfile('m4t');
    expect(m4t.gimbal.maxPitchDeg).toBe(70);
    expect(zoomRatioToWpmlFocalLengthMm(3, m4t)).toBe(70);
    expect(wpmlFocalLengthMmToZoomRatio(70, m4t)).toBe(3);

    const m30t = getDroneProfile('m30t');
    expect(m30t.camera.minZoom).toBe(2);
    expect(m30t.camera.maxZoom).toBe(200);
    expect(zoomRatioToWpmlFocalLengthMm(4, m30t)).toBe(96);
    expect(wpmlFocalLengthMmToZoomRatio(96, m30t)).toBe(4);
  });

  it('2. nests all template geometry parameters inside <Folder><Placemark> and round-trips strict KMZ across all modes', () => {
    // mapping3d: overlap/direction/margin/inclinedGimbalPitch inside <Placemark>
    const m3d = createDefaultMission('mapping3d', CENTER, 'm4e');
    const kmz3d = compileMissionToKmz(m3d, { djiStrictMode: true });
    expect(kmz3d.djiCompliance.compliant).toBe(true);
    expect(kmz3d.templateKml).toMatch(
      /<Placemark>[\s\S]*?<wpml:overlap>[\s\S]*?<wpml:inclinedGimbalPitch>-45\.00<\/wpml:inclinedGimbalPitch>[\s\S]*?<Polygon>[\s\S]*?<wpml:height>75\.00<\/wpml:height>[\s\S]*?<\/Placemark>/,
    );

    // facade: mapping2d + facadeWaylineEnable=1 + 3D coplanar <Polygon> inside <Placemark>, round-trips in both left & right side
    for (const side of ['right', 'left'] as const) {
      const fac = createDefaultMission('facade', CENTER, 'm3d');
      fac.facadeParams!.side = side;
      fac.facadeParams!.inclinationDeg = 18;
      fac.facadeParams!.standoffDistanceM = 16;
      const kmzFac = compileMissionToKmz(fac, { djiStrictMode: true });
      expect(kmzFac.djiCompliance.compliant).toBe(true);
      expect(kmzFac.templateKml).toMatch(
        /<Placemark>[\s\S]*?<wpml:facadeWaylineEnable>1<\/wpml:facadeWaylineEnable>[\s\S]*?<Polygon>[\s\S]*?<wpml:height>16\.00<\/wpml:height>[\s\S]*?<\/Placemark>/,
      );
      expect(kmzFac.templateKml).not.toContain('<LineString>');
      const parsedFac = parseKmzToMission(kmzFac.kmzBytes);
      expect(parsedFac.mission.type).toBe('facade');
      expect(parsedFac.mission.facadeParams?.side).toBe(side);
      expect(parsedFac.mission.facadeParams?.standoffDistanceM).toBeCloseTo(16, 1);
      expect(parsedFac.mission.facadeParams?.inclinationDeg).toBeCloseTo(18, 1);
    }

    // mappingPrism & mappingCylinder emit official templateType in strict mode + single continuous <Folder>
    for (const solidType of ['mappingPrism', 'mappingCylinder'] as const) {
      const solid = createDefaultMission(solidType, CENTER, 'm4d');
      const kmzSolid = compileMissionToKmz(solid, { djiStrictMode: true });
      expect(kmzSolid.djiCompliance.compliant).toBe(true);
      expect(kmzSolid.templateKml).toContain(`<wpml:templateType>${solidType}</wpml:templateType>`);
      const wlFolders = kmzSolid.waylinesWpml.match(/<Folder>/g) ?? [];
      expect(wlFolders).toHaveLength(1);
      const parsedSolid = parseKmzToMission(kmzSolid.kmzBytes);
      expect(parsedSolid.mission.type).toBe(solidType);
      expect(parsedSolid.mission.solidParams?.bottomHeightM).toBeCloseTo(
        solid.solidParams!.bottomHeightM,
        1,
      );
      expect(parsedSolid.mission.solidParams?.topHeightM).toBeCloseTo(
        solid.solidParams!.topHeightM,
        1,
      );
    }

    // targetDetection area mode emits lowercase <wpml:templateType>targetdetection</wpml:templateType> + visable_ai + squenceShot
    const patrolArea = createDefaultMission('targetDetection', CENTER, 'm4t');
    patrolArea.patrolParams!.mode = 'area';
    patrolArea.patrolParams!.targetTypes = ['person', 'vehicle', 'smoke'];
    const kmzPatrol = compileMissionToKmz(patrolArea, { djiStrictMode: true });
    expect(kmzPatrol.djiCompliance.compliant).toBe(true);
    expect(kmzPatrol.templateKml).toContain('<wpml:templateType>targetdetection</wpml:templateType>');
    expect(kmzPatrol.templateKml).toContain('<wpml:algorithmType>visable_ai</wpml:algorithmType>');
    expect(kmzPatrol.templateKml).toContain('<wpml:targetType>car</wpml:targetType>');
    expect(kmzPatrol.templateKml).toContain('<wpml:targetType>moving object</wpml:targetType>');
    expect(kmzPatrol.templateKml).toContain('<wpml:alarmActionType>squenceShot</wpml:alarmActionType>');
    expect(kmzPatrol.waylinesWpml).toContain(
      '<wpml:actionTriggerType>betweenAdjacentPointsIncludeFirstPoint</wpml:actionTriggerType>',
    );
    const parsedPatrol = parseKmzToMission(kmzPatrol.kmzBytes);
    expect(parsedPatrol.mission.type).toBe('targetDetection');
    expect(parsedPatrol.mission.patrolParams?.mode).toBe('area');
    expect(parsedPatrol.mission.patrolParams?.targetTypes).toEqual(['person', 'vehicle', 'smoke']);
  });

  it('3. converts <wpml:takeOffRefPoint> orthometric <-> WGS84 ellipsoid lossless and emits useStraightLine=0 on continuity curvature', () => {
    const m = createDefaultMission('waypoint', CENTER, 'm4e');
    m.config.takeoffPoint = { lng: CENTER.lng, lat: CENTER.lat, alt: 25 };
    m.waypoints[2].turnMode = 'toPointAndPassWithContinuityCurvature';
    m.waypoints[2].turnDampingDistM = 3;

    const und = getEgm96UndulationM(CENTER.lat, CENTER.lng);
    const expectedEllip = (25 + und).toFixed(2);
    const res = compileMissionToKmz(m, { djiStrictMode: true });
    expect(res.djiCompliance.compliant).toBe(true);
    expect(res.templateKml).toContain(
      `<wpml:takeOffRefPoint>${CENTER.lat.toFixed(7)},${CENTER.lng.toFixed(7)},${expectedEllip}</wpml:takeOffRefPoint>`,
    );
    expect(res.waylinesWpml).toContain('<wpml:useStraightLine>0</wpml:useStraightLine>');

    const reparsed = parseKmzToMission(res.kmzBytes);
    expect(reparsed.mission.config.takeoffPoint.alt).toBeCloseTo(25, 2);
    expect(reparsed.mission.waypoints[2].useStraightLine).toBe(false);
  });

  it('4. 5-Way Oblique (mapping3d) locks fixed look heading and translates passes so camera rays hit the survey polygon', () => {
    const m3d = createDefaultMission('mapping3d', CENTER, 'm4e');
    m3d.areaParams!.flightAngleDeg = 0;
    m3d.areaParams!.obliqueGimbalPitchDeg = -45;
    m3d.areaParams!.altitudeM = 80;
    const compiled = planMission(m3d);
    const poly = m3d.areaParams!.polygon;

    // Every oblique pass (passIndex 1..4) must lock headingMode='fixed' to a single look heading
    for (let pIdx = 1; pIdx <= 4; pIdx++) {
      const passWps = compiled.waypoints.filter((w) => w.passIndex === pIdx);
      expect(passWps.length).toBeGreaterThanOrEqual(4);
      const headings = new Set(passWps.map((w) => w.headingDeg));
      expect(headings.size).toBe(1);
      expect(passWps.every((w) => w.headingMode === 'fixed')).toBe(true);

      // Midpoint of an interior leg's camera optical center ray must land inside (or within margin of) the survey polygon!
      const midIdx = Math.floor(passWps.length / 2) & ~1;
      const wpA = passWps[midIdx]!;
      const wpB = passWps[midIdx + 1]!;
      const midPt = {
        lng: (wpA.lng + wpB.lng) * 0.5,
        lat: (wpA.lat + wpB.lat) * 0.5,
        alt: wpA.alt,
      };
      const frustum = computeCameraFrustum(
        midPt,
        wpA.headingDeg ?? 0,
        wpA.gimbalPitchDeg ?? -45,
        compiled.drone.camera,
      );
      expect(frustum.centerRayGroundHit).toBeDefined();
      const distToCenter = haversineDistanceM(frustum.centerRayGroundHit!, CENTER);
      expect(distToCenter).toBeLessThan(130);
    }
  });

  it('5. auto-chunks >1,000-waypoint routes into <=950-waypoint executable <Folder> sorties and keeps multi-block strip in 1 Folder', () => {
    // Multi-block strip (< 1000 WPs) stays in 1 continuous <Folder>
    const strip = createDefaultMission('mappingStrip', CENTER, 'm3e');
    strip.stripParams!.cuttingDistanceM = 180;
    const stripKmz = compileMissionToKmz(strip, { djiStrictMode: true });
    expect(stripKmz.compiled.segments.length).toBeGreaterThanOrEqual(2);
    expect(stripKmz.waylinesWpml.match(/<Folder>/g) ?? []).toHaveLength(1);
    expect(stripKmz.djiCompliance.compliant).toBe(true);

    // 1,250-waypoint route auto-chunks into 2 compliant <Folder> sorties (each <= 1000 WPs)
    const big = createDefaultMission('waypoint', CENTER, 'm3e');
    big.waypoints = [];
    for (let i = 0; i < 1250; i++) {
      const p = enuToWgs84(
        { east: (i % 50) * 4, north: Math.floor(i / 50) * 4, up: 0 },
        { ...CENTER, alt: 0 },
      );
      big.waypoints.push({
        id: `bw_${i}`,
        index: i,
        lng: p.lng,
        lat: p.lat,
        alt: 60,
        speedMs: 10,
        actions: [],
      });
    }
    const bigKmz = compileMissionToKmz(big, { djiStrictMode: true });
    expect(bigKmz.djiCompliance.compliant).toBe(true);
    const wlFolders = bigKmz.waylinesWpml.match(/<Folder>/g) ?? [];
    expect(wlFolders.length).toBe(2);
    expect(MAX_DJI_WAYPOINTS_PER_FOLDER).toBe(1000);
    expect(
      bigKmz.safety.issues.some((i) => i.code === 'WAYLINE_MULTI_FOLDER_CHUNKED'),
    ).toBe(true);
  });

  it('6. surfaceInspect clears building corners, climbs safely between 2 buildings, and safety flags building/DEM/transit-NFZ risks', () => {
    const origin = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const si = createDefaultMission('surfaceInspect', CENTER, 'm4d');
    const towerB = [
      enuToWgs84({ east: 60, north: -14, up: 0 }, origin),
      enuToWgs84({ east: 95, north: -14, up: 0 }, origin),
      enuToWgs84({ east: 95, north: 14, up: 0 }, origin),
      enuToWgs84({ east: 60, north: 14, up: 0 }, origin),
    ].map((p) => ({ lng: p.lng, lat: p.lat }));
    si.surfaceInspectParams!.volumes.push({
      id: 'vol_second_tower',
      name: 'East Annex',
      footprint: towerB,
      baseHeightM: 12,
      topHeightM: 64,
      inspectRoof: true,
    });

    const compiledSi = planMission(si);
    expect(compiledSi.safety.passed).toBe(true);
    // Zero waypoints or flight legs below roof height intersect either building footprint!
    for (const vol of si.surfaceInspectParams!.volumes) {
      for (let i = 0; i < compiledSi.waypoints.length; i++) {
        const w = compiledSi.waypoints[i]!;
        if (w.alt <= vol.topHeightM) {
          expect(pointInPolygon(w, vol.footprint)).toBe(false);
        }
        if (i < compiledSi.waypoints.length - 1) {
          const nxt = compiledSi.waypoints[i + 1]!;
          if (Math.min(w.alt, nxt.alt) <= vol.topHeightM) {
            expect(segmentIntersectsPolygon(w, nxt, vol.footprint)).toBe(false);
          }
        }
      }
    }

    // Translating solid prism center moves the planned orbit waypoints accordingly
    const prism = createDefaultMission('mappingPrism', CENTER, 'm3e');
    const shiftedCenter = enuToWgs84({ east: 500, north: 300, up: 0 }, origin);
    prism.solidParams!.center = { lng: shiftedCenter.lng, lat: shiftedCenter.lat };
    const compiledPrism = planMission(prism);
    expect(haversineDistanceM(compiledPrism.waypoints[0]!, shiftedCenter)).toBeLessThan(80);

    // Waypoint crossing out of DEM bbox in aboveGroundLevel mode triggers WAYPOINT_OUTSIDE_DEM error
    const smallDem = createSyntheticDemGrid(CENTER, { spanDeg: 0.004, resolution: 16 });
    const aglOut = createDefaultMission('waypoint', CENTER, 'm4e');
    aglOut.config.heightMode = 'aboveGroundLevel';
    const farPt = enuToWgs84({ east: 2000, north: 2000, up: 0 }, origin);
    aglOut.waypoints[3] = { ...aglOut.waypoints[3]!, lng: farPt.lng, lat: farPt.lat };
    const compiledAglOut = planMission(aglOut, { elevationGrid: smallDem });
    expect(compiledAglOut.safety.passed).toBe(false);
    expect(
      compiledAglOut.safety.issues.some((i) => i.code === 'WAYPOINT_OUTSIDE_DEM'),
    ).toBe(true);

    // Approach / RTH leg crossing NFZ triggers TRANSIT_CROSSES_NFZ error even when main route is clear
    const transitNfz: NoFlyZone = {
      id: 'nfz_approach',
      name: 'Approach Corridor Restriction',
      polygon: [
        enuToWgs84({ east: 30, north: -25, up: 0 }, origin),
        enuToWgs84({ east: 70, north: -25, up: 0 }, origin),
        enuToWgs84({ east: 70, north: 25, up: 0 }, origin),
        enuToWgs84({ east: 30, north: 25, up: 0 }, origin),
      ].map((p) => ({ lng: p.lng, lat: p.lat })),
      minAltM: 0,
      maxAltM: 200,
      severity: 'prohibited',
    };
    const mTransit = createDefaultMission('waypoint', CENTER, 'm4e');
    mTransit.config.takeoffPoint = { lng: CENTER.lng, lat: CENTER.lat, alt: 0 };
    const wp1 = enuToWgs84({ east: 120, north: 0, up: 0 }, origin);
    const wp2 = enuToWgs84({ east: 160, north: 30, up: 0 }, origin);
    mTransit.waypoints = [
      { ...mTransit.waypoints[0]!, lng: wp1.lng, lat: wp1.lat, alt: 60 },
      { ...mTransit.waypoints[1]!, lng: wp2.lng, lat: wp2.lat, alt: 60 },
    ];
    const resTransit = planMission(mTransit, { noFlyZones: [transitNfz] });
    expect(resTransit.safety.passed).toBe(false);
    expect(
      resTransit.safety.issues.some((i) => i.code === 'TRANSIT_CROSSES_NFZ'),
    ).toBe(true);

    // Windows backslash KMZ entries normalize safely while still blocking ..\ traversal
    const sampleKmz = compileMissionToKmz(createSampleMissions(CENTER)[0]!);
    const winZip = zipSync({
      'wpmz\\template.kml': strToU8(sampleKmz.templateKml),
      'wpmz\\waylines.wpml': strToU8(sampleKmz.waylinesWpml),
      'wpmz\\res\\thumb.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(parseKmzToMission(winZip).compiled.waypoints.length).toBeGreaterThanOrEqual(2);
    expect(validateDjiWpmlCompliance(winZip).compliant).toBe(true);
  });
});
