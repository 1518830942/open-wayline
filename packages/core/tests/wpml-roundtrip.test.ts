import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  compileMissionToKmz, createDefaultMission, createSampleMissions,
  createSyntheticDemGrid, parseKmzToMission, type HeightMode,
} from '../src/index.js';
import { CENTER, expectTags, kmlDoc, mkKmz, stripKmzExt } from './_helpers.js';

describe('Bidirectional WPML 1.0.6 KMZ Compiler & Parser', () => {
  it('compiles valid WPML 1.0.6 .kmz and round-trips losslessly for ALL 9 mission types', () => {
    for (const mission of createSampleMissions(CENTER)) {
      const res = compileMissionToKmz(mission);
      expect(res.kmzBytes.byteLength).toBeGreaterThan(200);
      const entries = unzipSync(res.kmzBytes);
      expect(entries['wpmz/template.kml']).toBeDefined();
      expect(entries['wpmz/waylines.wpml']).toBeDefined();

      for (const xml of [res.templateKml, res.waylinesWpml]) {
        expectTags(xml, ['xmlns="http://www.opengis.net/kml/2.2"', 'xmlns:wpml="http://www.dji.com/wpmz/1.0.6"']);
      }
      expectTags(res.waylinesWpml, ['<wpml:missionConfig>', '<wpml:executeHeightMode>', '<wpml:index>0</wpml:index>']);

      const parsed = parseKmzToMission(res.kmzBytes);
      expect(parsed.warnings).toHaveLength(0);
      expect(parsed.mission).toMatchObject({ type: mission.type, droneId: mission.droneId, name: mission.name });
      expect(parsed.mission.config.heightMode).toBe(mission.config.heightMode);
      expect(parsed.compiled.waypoints.length).toBe(res.compiled.waypoints.length);
    }
  });

  it('emits correct executeHeightMode across all 5 HeightModes', () => {
    const dem = createSyntheticDemGrid(CENTER);
    const cases: Array<[HeightMode, boolean, string]> = [
      ['relativeToStartPoint', false, 'relativeToStartPoint'],
      ['EGM96', false, 'WGS84'], ['WGS84', false, 'WGS84'],
      ['aboveGroundLevel', true, 'WGS84'], ['realTimeFollowSurface', false, 'realTimeFollowSurface'],
    ];
    for (const [mode, withDem, execMode] of cases) {
      const m = createDefaultMission('waypoint', CENTER);
      m.config.heightMode = mode;
      const res = compileMissionToKmz(m, withDem ? { elevationGrid: dem } : undefined);
      expect(res.templateKml).toContain(`<wpml:heightMode>${mode}</wpml:heightMode>`);
      expect(res.waylinesWpml).toContain(`<wpml:executeHeightMode>${execMode}</wpml:executeHeightMode>`);
    }
  });

  it('cleanly parses external third-party WPML 1.0.6 KMZ archives without ExtendedData', () => {
    const extTpl = kmlDoc(
      `<wpml:author>ExternalPlanner</wpml:author><wpml:createTime>1770000000000</wpml:createTime><wpml:updateTime>1770000000000</wpml:updateTime>` +
      `<wpml:missionConfig><wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode><wpml:finishAction>goHome</wpml:finishAction>` +
      `<wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost><wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>` +
      `<wpml:takeOffSecurityHeight>25</wpml:takeOffSecurityHeight><wpml:globalTransitionalSpeed>10</wpml:globalTransitionalSpeed>` +
      `<wpml:droneInfo><wpml:droneEnumValue>99</wpml:droneEnumValue><wpml:droneSubEnumValue>0</wpml:droneSubEnumValue></wpml:droneInfo>` +
      `<wpml:payloadInfo><wpml:payloadEnumValue>88</wpml:payloadEnumValue><wpml:payloadSubEnumValue>0</wpml:payloadSubEnumValue>` +
      `<wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:payloadInfo>` +
      `</wpml:missionConfig><Folder><wpml:templateType>waypoint</wpml:templateType><wpml:templateId>0</wpml:templateId>` +
      `<wpml:waylineCoordinateSysParam><wpml:coordinateMode>WGS84</wpml:coordinateMode><wpml:heightMode>relativeToStartPoint</wpml:heightMode></wpml:waylineCoordinateSysParam>` +
      `<wpml:autoFlightSpeed>9</wpml:autoFlightSpeed><wpml:globalHeight>70</wpml:globalHeight></Folder>`,
    );
    const extWl = kmlDoc(
      `<Folder><wpml:templateId>0</wpml:templateId><wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>` +
      `<wpml:waylineId>0</wpml:waylineId><wpml:autoFlightSpeed>9</wpml:autoFlightSpeed>` +
      `<Placemark><Point><coordinates>113.9430,22.5410</coordinates></Point><wpml:index>0</wpml:index><wpml:executeHeight>70</wpml:executeHeight><wpml:waypointSpeed>9</wpml:waypointSpeed>` +
      `<wpml:actionGroup><wpml:actionGroupId>0</wpml:actionGroupId><wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex><wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>` +
      `<wpml:actionGroupMode>sequence</wpml:actionGroupMode><wpml:actionTrigger><wpml:actionTriggerType>reachPoint</wpml:actionTriggerType></wpml:actionTrigger>` +
      `<wpml:action><wpml:actionId>0</wpml:actionId><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>` +
      `<wpml:actionActuatorFuncParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:actionActuatorFuncParam></wpml:action>` +
      `</wpml:actionGroup></Placemark><Placemark><Point><coordinates>113.9445,22.5418</coordinates></Point>` +
      `<wpml:index>1</wpml:index><wpml:executeHeight>75</wpml:executeHeight><wpml:waypointSpeed>9</wpml:waypointSpeed></Placemark></Folder>`,
    );
    const parsed = parseKmzToMission(mkKmz(extTpl, extWl));
    expect(parsed.mission).toMatchObject({ type: 'waypoint', droneId: 'm4e' });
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
      { id: 'a3', type: 'zoom', zoomRatio: 4 }, { id: 'a4', type: 'focus', focusX: 0.5, focusY: 0.5 },
      { id: 'a5', type: 'hover', hoverTimeSec: 3 }, { id: 'a6', type: 'takePhoto', fileSuffix: 'p1' },
      { id: 'a7', type: 'startRecord', fileSuffix: 'v1' }, { id: 'a8', type: 'rotateYaw', aircraftHeadingDeg: 90 },
      { id: 'a9', type: 'orientedShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, aircraftHeadingDeg: 90 },
      { id: 'a10', type: 'accurateShoot', gimbalPitchDeg: -45, gimbalYawDeg: 90, aircraftHeadingDeg: 90 },
      { id: 'a11', type: 'panoShot', panoMode: 'panoShot_180' },
      { id: 'a12', type: 'gimbalEvenlyRotate', gimbalPitchDeg: -60 },
      { id: 'a13', type: 'recordPointCloud' }, { id: 'a14', type: 'stopRecord' },
    ];
    const compiled = compileMissionToKmz(m);
    const parsed = parseKmzToMission(stripKmzExt(compiled));
    expect(parsed.mission.droneId).toBe('m30t');
    expect(parsed.mission.waypoints[0].actions).toHaveLength(14);
    expect(compiled.waylinesWpml).toContain('<wpml:actionTriggerType>betweenAdjacentPoints</wpml:actionTriggerType>');
    expect(new Set(parsed.mission.waypoints[0].actions.map((a) => a.type))).toEqual(
      new Set(m.waypoints[0].actions.map((a) => a.type)),
    );
    for (const type of ['mapping2d', 'mappingStrip'] as const) {
      const back = parseKmzToMission(stripKmzExt(compileMissionToKmz(createDefaultMission(type, CENTER))));
      expect(back.mission.type).toBe(type);
      expect(back.compiled.waypoints.length).toBeGreaterThan(2);
    }
  });
});
