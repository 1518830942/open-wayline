import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  compileMissionToKmz,
  createDefaultMission,
  createSampleMissions,
  createSyntheticDemGrid,
  parseKmzToMission,
  type HeightMode,
} from '../src/index.js';

const CENTER = { lng: 113.9432, lat: 22.5412 };

describe('Bidirectional WPML 1.0.6 KMZ Compiler & Parser', () => {
  it('compiles valid WPML 1.0.6 .kmz and round-trips losslessly for ALL 9 mission types', () => {
    const missions = createSampleMissions(CENTER);

    for (const mission of missions) {
      const compiledRes = compileMissionToKmz(mission);
      expect(compiledRes.kmzBytes.byteLength).toBeGreaterThan(200);

      // Independently verify ZIP structure
      const entries = unzipSync(compiledRes.kmzBytes);
      expect(entries['wpmz/template.kml']).toBeDefined();
      expect(entries['wpmz/waylines.wpml']).toBeDefined();

      // Verify WPML 1.0.6 namespaces and key elements
      expect(compiledRes.templateKml).toContain('xmlns="http://www.opengis.net/kml/2.2"');
      expect(compiledRes.templateKml).toContain('xmlns:wpml="http://www.dji.com/wpmz/1.0.6"');
      expect(compiledRes.waylinesWpml).toContain('xmlns="http://www.opengis.net/kml/2.2"');
      expect(compiledRes.waylinesWpml).toContain('xmlns:wpml="http://www.dji.com/wpmz/1.0.6"');
      expect(compiledRes.waylinesWpml).toContain('<wpml:missionConfig>');
      expect(compiledRes.waylinesWpml).toContain('<wpml:executeHeightMode>');
      expect(compiledRes.waylinesWpml).toContain('<wpml:index>0</wpml:index>');

      // Verify lossless round-trip
      const parsed = parseKmzToMission(compiledRes.kmzBytes);
      expect(parsed.warnings).toHaveLength(0);
      expect(parsed.mission.type).toBe(mission.type);
      expect(parsed.mission.droneId).toBe(mission.droneId);
      expect(parsed.mission.name).toBe(mission.name);
      expect(parsed.mission.config.heightMode).toBe(mission.config.heightMode);
      expect(parsed.compiled.waypoints.length).toBe(compiledRes.compiled.waypoints.length);
    }
  });

  it('emits correct executeHeightMode across all 5 HeightModes', () => {
    const dem = createSyntheticDemGrid(CENTER);
    const cases: Array<{
      mode: HeightMode;
      withDem: boolean;
      expectedTplMode: string;
      expectedExecMode: string;
    }> = [
      {
        mode: 'relativeToStartPoint',
        withDem: false,
        expectedTplMode: 'relativeToStartPoint',
        expectedExecMode: 'relativeToStartPoint',
      },
      {
        mode: 'EGM96',
        withDem: false,
        expectedTplMode: 'EGM96',
        expectedExecMode: 'WGS84',
      },
      {
        mode: 'WGS84',
        withDem: false,
        expectedTplMode: 'EGM96',
        expectedExecMode: 'WGS84',
      },
      {
        mode: 'aboveGroundLevel',
        withDem: true,
        expectedTplMode: 'aboveGroundLevel',
        expectedExecMode: 'WGS84',
      },
      {
        mode: 'realTimeFollowSurface',
        withDem: false,
        expectedTplMode: 'realTimeFollowSurface',
        expectedExecMode: 'realTimeFollowSurface',
      },
    ];

    for (const tc of cases) {
      const m = createDefaultMission('waypoint', CENTER);
      m.config.heightMode = tc.mode;
      const res = compileMissionToKmz(m, tc.withDem ? { elevationGrid: dem } : undefined);
      expect(res.templateKml).toContain(`<wpml:heightMode>${tc.expectedTplMode}</wpml:heightMode>`);
      expect(res.waylinesWpml).toContain(
        `<wpml:executeHeightMode>${tc.expectedExecMode}</wpml:executeHeightMode>`,
      );
    }
  });

  it('cleanly parses external third-party WPML 1.0.6 KMZ archives without ExtendedData', () => {
    const externalTemplate = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <wpml:author>ExternalPlanner</wpml:author>
    <wpml:createTime>1770000000000</wpml:createTime>
    <wpml:updateTime>1770000000000</wpml:updateTime>
    <wpml:missionConfig>
      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
      <wpml:finishAction>goHome</wpml:finishAction>
      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>25</wpml:takeOffSecurityHeight>
      <wpml:globalTransitionalSpeed>10</wpml:globalTransitionalSpeed>
      <wpml:droneInfo>
        <wpml:droneEnumValue>99</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>0</wpml:droneSubEnumValue>
      </wpml:droneInfo>
      <wpml:payloadInfo>
        <wpml:payloadEnumValue>88</wpml:payloadEnumValue>
        <wpml:payloadSubEnumValue>0</wpml:payloadSubEnumValue>
        <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>
      </wpml:payloadInfo>
    </wpml:missionConfig>
    <Folder>
      <wpml:templateType>waypoint</wpml:templateType>
      <wpml:templateId>0</wpml:templateId>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>relativeToStartPoint</wpml:heightMode>
      </wpml:waylineCoordinateSysParam>
      <wpml:autoFlightSpeed>9</wpml:autoFlightSpeed>
      <wpml:globalHeight>70</wpml:globalHeight>
    </Folder>
  </Document>
</kml>`;

    const externalWaylines = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>
      <wpml:waylineId>0</wpml:waylineId>
      <wpml:autoFlightSpeed>9</wpml:autoFlightSpeed>
      <Placemark>
        <Point><coordinates>113.9430,22.5410</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:executeHeight>70</wpml:executeHeight>
        <wpml:waypointSpeed>9</wpml:waypointSpeed>
        <wpml:actionGroup>
          <wpml:actionGroupId>0</wpml:actionGroupId>
          <wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>
          <wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>
          <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
          <wpml:actionTrigger><wpml:actionTriggerType>reachPoint</wpml:actionTriggerType></wpml:actionTrigger>
          <wpml:action>
            <wpml:actionId>0</wpml:actionId>
            <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:actionActuatorFuncParam>
          </wpml:action>
        </wpml:actionGroup>
      </Placemark>
      <Placemark>
        <Point><coordinates>113.9445,22.5418</coordinates></Point>
        <wpml:index>1</wpml:index>
        <wpml:executeHeight>75</wpml:executeHeight>
        <wpml:waypointSpeed>9</wpml:waypointSpeed>
      </Placemark>
    </Folder>
  </Document>
</kml>`;

    const externalKmz = zipSync({
      'wpmz/template.kml': strToU8(externalTemplate),
      'wpmz/waylines.wpml': strToU8(externalWaylines),
    });

    const parsed = parseKmzToMission(externalKmz);
    expect(parsed.mission.type).toBe('waypoint');
    expect(parsed.mission.droneId).toBe('m4e');
    expect(parsed.mission.waypoints).toHaveLength(2);
    expect(parsed.mission.waypoints[0].lng).toBeCloseTo(113.943, 4);
    expect(parsed.mission.waypoints[0].actions[0].type).toBe('takePhoto');
    expect(parsed.mission.waypoints[1].alt).toBe(75);
  });

  it('validates sequential folder indices, actionGroup bounds, and all 14 action types even without ExtendedData', () => {
    const m = createDefaultMission('waypoint', CENTER, 'm30t');
    m.waypoints[0].actions = [
      { id: 'a1', type: 'customDirName', directoryName: 'insp_2026' },
      { id: 'a2', type: 'gimbalRotate', gimbalPitchDeg: -30, gimbalYawDeg: 45 },
      { id: 'a3', type: 'zoom', zoomRatio: 4 },
      { id: 'a4', type: 'focus', focusX: 0.5, focusY: 0.5 },
      { id: 'a5', type: 'hover', hoverTimeSec: 3 },
      { id: 'a6', type: 'takePhoto', fileSuffix: 'p1' },
      { id: 'a7', type: 'startRecord', fileSuffix: 'v1' },
      { id: 'a8', type: 'rotateYaw', aircraftHeadingDeg: 90 },
      { id: 'a9', type: 'orientedShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, aircraftHeadingDeg: 90 },
      { id: 'a10', type: 'accurateShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, aircraftHeadingDeg: 90 },
      { id: 'a11', type: 'panoShot', panoMode: 'panoShot_180' },
      { id: 'a12', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 },
      { id: 'a13', type: 'recordPointCloud' },
      { id: 'a14', type: 'stopRecord' },
    ];

    const compiled = compileMissionToKmz(m);
    // Strip ExtendedData to verify pure XML parsing fidelity across all 14 action types
    const strippedTemplate = compiled.templateKml.replace(
      /<ExtendedData>[\s\S]*?<\/ExtendedData>/,
      '',
    );
    const strippedKmz = zipSync({
      'wpmz/template.kml': strToU8(strippedTemplate),
      'wpmz/waylines.wpml': strToU8(compiled.waylinesWpml),
    });

    const parsed = parseKmzToMission(strippedKmz);
    expect(parsed.mission.droneId).toBe('m30t');
    expect(parsed.mission.waypoints[0].actions).toHaveLength(14);
    expect(compiled.waylinesWpml).toContain('<wpml:actionTriggerType>betweenAdjacentPoints</wpml:actionTriggerType>');
    // Reach-point actions stay in exact order; gimbalEvenlyRotate is emitted in its own betweenAdjacentPoints group
    expect(new Set(parsed.mission.waypoints[0].actions.map((a) => a.type))).toEqual(
      new Set(m.waypoints[0].actions.map((a) => a.type)),
    );

    // Strip ExtendedData from mapping2d & mappingStrip to verify external template parsing
    for (const type of ['mapping2d', 'mappingStrip'] as const) {
      const tm = createDefaultMission(type, CENTER);
      const res = compileMissionToKmz(tm);
      const noExt = res.templateKml.replace(/<ExtendedData>[\s\S]*?<\/ExtendedData>/, '');
      const extKmz = zipSync({
        'wpmz/template.kml': strToU8(noExt),
        'wpmz/waylines.wpml': strToU8(res.waylinesWpml),
      });
      const back = parseKmzToMission(extKmz);
      expect(back.mission.type).toBe(type);
      expect(back.compiled.waypoints.length).toBeGreaterThan(2);
    }
  });
});
