import { strToU8, zipSync } from 'fflate';
import { haversineDistanceM, normalizeSignedAngleDeg } from '../geodesy.js';
import { planMission } from '../planners/index.js';
import type {
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  DroneProfile,
  GeoPoint2D,
  HeightMode,
  Mission,
  Waypoint,
  WaypointAction,
} from '../types.js';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtCoord(lng: number, lat: number): string {
  return `${lng.toFixed(7)},${lat.toFixed(7)}`;
}

function fmtPolygonCoords(ring: GeoPoint2D[]): string {
  if (ring.length === 0) return '';
  const closed =
    ring[0].lng === ring[ring.length - 1].lng &&
    ring[0].lat === ring[ring.length - 1].lat
      ? ring
      : [...ring, ring[0]];
  return closed.map((p) => `${p.lng.toFixed(7)},${p.lat.toFixed(7)},0`).join('\n            ');
}

function fmtLineCoords(line: GeoPoint2D[]): string {
  return line.map((p) => `${p.lng.toFixed(7)},${p.lat.toFixed(7)},0`).join('\n            ');
}

function resolveExecuteHeightMode(
  heightMode: HeightMode,
  hasDemSamples: boolean,
): 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface' {
  switch (heightMode) {
    case 'EGM96':
    case 'WGS84':
      return 'WGS84';
    case 'aboveGroundLevel':
      return hasDemSamples ? 'WGS84' : 'relativeToStartPoint';
    case 'realTimeFollowSurface':
      return 'realTimeFollowSurface';
    case 'relativeToStartPoint':
    default:
      return 'relativeToStartPoint';
  }
}

function resolveExecuteHeightValue(
  wp: Waypoint,
  heightMode: HeightMode,
  executeHeightMode: 'WGS84' | 'relativeToStartPoint' | 'realTimeFollowSurface',
): number {
  if (executeHeightMode === 'WGS84') {
    return Number((wp.ellipsoidAlt ?? wp.alt).toFixed(2));
  }
  if (heightMode === 'relativeToStartPoint' || executeHeightMode === 'realTimeFollowSurface') {
    return Number(wp.alt.toFixed(2));
  }
  return Number(wp.alt.toFixed(2));
}

function renderMissionConfigXml(mission: Mission, drone: DroneProfile): string {
  const c = mission.config;
  const rthHeight = c.autoRthAltitudeM ?? Math.max(50, Math.round(c.globalAltitudeM + 20));
  const takeoff = c.takeoffPoint;
  const takeoffTag =
    Number.isFinite(takeoff.lat) && Number.isFinite(takeoff.lng)
      ? `\n      <wpml:takeOffRefPoint>${takeoff.lat.toFixed(7)},${takeoff.lng.toFixed(7)},${(takeoff.alt ?? 0).toFixed(2)}</wpml:takeOffRefPoint>`
      : '';

  return `    <wpml:missionConfig>
      <wpml:flyToWaylineMode>${escapeXml(c.flyToWaylineMode)}</wpml:flyToWaylineMode>
      <wpml:finishAction>${escapeXml(c.finishAction)}</wpml:finishAction>
      <wpml:exitOnRCLost>${escapeXml(c.exitOnRcLost)}</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>${escapeXml(c.executeRcLostAction)}</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>${Number(c.takeoffSecurityHeightM).toFixed(2)}</wpml:takeOffSecurityHeight>${takeoffTag}
      <wpml:globalTransitionalSpeed>${Number(c.transitionalSpeedMs).toFixed(2)}</wpml:globalTransitionalSpeed>
      <wpml:globalRTHHeight>${Number(rthHeight).toFixed(2)}</wpml:globalRTHHeight>
      <wpml:droneInfo>
        <wpml:droneEnumValue>${drone.droneEnumValue}</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>${drone.droneSubEnumValue}</wpml:droneSubEnumValue>
      </wpml:droneInfo>
      <wpml:payloadInfo>
        <wpml:payloadEnumValue>${drone.payloadEnumValue}</wpml:payloadEnumValue>
        <wpml:payloadSubEnumValue>${drone.payloadSubEnumValue}</wpml:payloadSubEnumValue>
        <wpml:payloadPositionIndex>${drone.payloadPositionIndex}</wpml:payloadPositionIndex>
      </wpml:payloadInfo>
    </wpml:missionConfig>`;
}

function renderActionXml(
  action: WaypointAction,
  actionId: number,
  drone: DroneProfile,
  indent: string,
): string {
  const posIdx = drone.payloadPositionIndex;
  const lens = action.payloadLensIndex ?? 'wide';
  const useGlobalLens = action.useGlobalPayloadLensIndex === false ? 0 : 1;
  const lines: string[] = [];

  lines.push(`${indent}<wpml:action>`);
  lines.push(`${indent}  <wpml:actionId>${actionId}</wpml:actionId>`);
  lines.push(`${indent}  <wpml:actionActuatorFunc>${escapeXml(action.type)}</wpml:actionActuatorFunc>`);
  lines.push(`${indent}  <wpml:actionActuatorFuncParam>`);

  switch (action.type) {
    case 'takePhoto':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'startRecord':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'stopRecord':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      break;

    case 'gimbalRotate': {
      const pitchEn = action.gimbalPitchDeg !== undefined ? 1 : 0;
      const yawEn = action.gimbalYawDeg !== undefined ? 1 : 0;
      const rollEn = action.gimbalRollDeg !== undefined ? 1 : 0;
      lines.push(`${indent}    <wpml:gimbalHeadingYawBase>north</wpml:gimbalHeadingYawBase>`);
      lines.push(`${indent}    <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateEnable>${pitchEn}</wpml:gimbalPitchRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${(action.gimbalPitchDeg ?? 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateEnable>${rollEn}</wpml:gimbalRollRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${(action.gimbalRollDeg ?? 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateEnable>${yawEn}</wpml:gimbalYawRotateEnable>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${normalizeSignedAngleDeg(action.gimbalYawDeg ?? 0).toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>`);
      lines.push(`${indent}    <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'gimbalEvenlyRotate':
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${(action.gimbalPitchDeg ?? 0).toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalRollRotateAngle>${(action.gimbalRollDeg ?? 0).toFixed(2)}</wpml:gimbalRollRotateAngle>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;

    case 'zoom': {
      const focal =
        action.focalLengthMm ??
        Number((drone.camera.focalLengthMm * Math.max(1, action.zoomRatio ?? 1)).toFixed(2));
      lines.push(`${indent}    <wpml:focalLength>${focal.toFixed(2)}</wpml:focalLength>`);
      lines.push(`${indent}    <wpml:isUseFocalFactor>0</wpml:isUseFocalFactor>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'hover':
      lines.push(`${indent}    <wpml:hoverTime>${Math.max(0.5, action.hoverTimeSec ?? 2).toFixed(1)}</wpml:hoverTime>`);
      break;

    case 'rotateYaw':
      lines.push(`${indent}    <wpml:aircraftHeading>${normalizeSignedAngleDeg(action.aircraftHeadingDeg ?? 0).toFixed(2)}</wpml:aircraftHeading>`);
      lines.push(`${indent}    <wpml:aircraftPathMode>clockwise</wpml:aircraftPathMode>`);
      break;

    case 'orientedShoot':
    case 'accurateShoot': {
      const pitch = action.gimbalPitchDeg ?? -45;
      const yaw = normalizeSignedAngleDeg(action.gimbalYawDeg ?? 0);
      const heading = normalizeSignedAngleDeg(action.aircraftHeadingDeg ?? yaw);
      const focal = action.focalLengthMm ?? drone.camera.focalLengthMm;
      lines.push(`${indent}    <wpml:gimbalPitchRotateAngle>${pitch.toFixed(2)}</wpml:gimbalPitchRotateAngle>`);
      lines.push(`${indent}    <wpml:gimbalYawRotateAngle>${yaw.toFixed(2)}</wpml:gimbalYawRotateAngle>`);
      lines.push(`${indent}    <wpml:focusX>${action.focusX ?? 0}</wpml:focusX>`);
      lines.push(`${indent}    <wpml:focusY>${action.focusY ?? 0}</wpml:focusY>`);
      lines.push(`${indent}    <wpml:focusRegionWidth>0</wpml:focusRegionWidth>`);
      lines.push(`${indent}    <wpml:focusRegionHeight>0</wpml:focusRegionHeight>`);
      lines.push(`${indent}    <wpml:focalLength>${focal.toFixed(2)}</wpml:focalLength>`);
      lines.push(`${indent}    <wpml:aircraftHeading>${heading.toFixed(2)}</wpml:aircraftHeading>`);
      lines.push(`${indent}    <wpml:accurateFrameValid>0</wpml:accurateFrameValid>`);
      lines.push(`${indent}    <wpml:targetAngle>0</wpml:targetAngle>`);
      lines.push(`${indent}    <wpml:actionUUID>${escapeXml(action.id)}</wpml:actionUUID>`);
      lines.push(`${indent}    <wpml:imageWidth>${action.imageWidthPx ?? drone.camera.imageWidthPx}</wpml:imageWidth>`);
      lines.push(`${indent}    <wpml:imageHeight>${action.imageHeightPx ?? drone.camera.imageHeightPx}</wpml:imageHeight>`);
      lines.push(`${indent}    <wpml:AFPos>${action.afPos ?? 0}</wpml:AFPos>`);
      lines.push(`${indent}    <wpml:gimbalPort>${posIdx}</wpml:gimbalPort>`);
      lines.push(`${indent}    <wpml:orientedCameraType>${drone.payloadEnumValue}</wpml:orientedCameraType>`);
      lines.push(`${indent}    <wpml:orientedPhotoMode>${escapeXml(action.orientedPhotoMode ?? 'normalPhoto')}</wpml:orientedPhotoMode>`);
      if (action.fileSuffix) {
        lines.push(`${indent}    <wpml:fileSuffix>${escapeXml(action.fileSuffix)}</wpml:fileSuffix>`);
      }
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;
    }

    case 'panoShot':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:panoShotSubMode>${escapeXml(action.panoMode ?? 'panoShot_360')}</wpml:panoShotSubMode>`);
      lines.push(`${indent}    <wpml:payloadLensIndex>${escapeXml(lens)}</wpml:payloadLensIndex>`);
      lines.push(`${indent}    <wpml:useGlobalPayloadLensIndex>${useGlobalLens}</wpml:useGlobalPayloadLensIndex>`);
      break;

    case 'customDirName':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:directoryName>${escapeXml(action.directoryName ?? 'openwayline')}</wpml:directoryName>`);
      break;

    case 'focus':
      lines.push(`${indent}    <wpml:isPointFocus>1</wpml:isPointFocus>`);
      lines.push(`${indent}    <wpml:focusX>${action.focusX ?? 0.5}</wpml:focusX>`);
      lines.push(`${indent}    <wpml:focusY>${action.focusY ?? 0.5}</wpml:focusY>`);
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      break;

    case 'recordPointCloud':
      lines.push(`${indent}    <wpml:payloadPositionIndex>${posIdx}</wpml:payloadPositionIndex>`);
      lines.push(`${indent}    <wpml:recordPointCloudOperate>startRecord</wpml:recordPointCloudOperate>`);
      break;
  }

  lines.push(`${indent}  </wpml:actionActuatorFuncParam>`);
  lines.push(`${indent}</wpml:action>`);
  return lines.join('\n');
}

function renderActionGroupXml(
  actions: WaypointAction[],
  groupId: number,
  wpLocalIndex: number,
  drone: DroneProfile,
  indent = '        ',
): string {
  if (actions.length === 0) return '';
  const renderedActions = actions
    .map((act, idx) => renderActionXml(act, idx, drone, `${indent}  `))
    .join('\n');

  return `${indent}<wpml:actionGroup>
${indent}  <wpml:actionGroupId>${groupId}</wpml:actionGroupId>
${indent}  <wpml:actionGroupStartIndex>${wpLocalIndex}</wpml:actionGroupStartIndex>
${indent}  <wpml:actionGroupEndIndex>${wpLocalIndex}</wpml:actionGroupEndIndex>
${indent}  <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
${indent}  <wpml:actionTrigger>
${indent}    <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>
${indent}  </wpml:actionTrigger>
${renderedActions}
${indent}</wpml:actionGroup>`;
}

export function buildTemplateKml(
  mission: Mission,
  compiled: CompiledWayline,
  author?: string,
): string {
  const drone = compiled.drone;
  const c = mission.config;
  const createMs = Date.parse(mission.createdAt) || Date.now();
  const updateMs = Date.parse(mission.updatedAt) || createMs;
  const authorName = author ?? mission.author ?? 'OpenWayline';
  const surfaceFollow =
    c.heightMode === 'aboveGroundLevel' || c.heightMode === 'realTimeFollowSurface' ? 1 : 0;

  let templateBody = '';

  if (compiled.wpmlTemplateType === 'waypoint') {
    const placemarks = compiled.waypoints.map((wp, idx) => {
      const actionXml = renderActionGroupXml(wp.actions, idx, idx, drone, '        ');
      const useGlobalH = Math.abs(wp.alt - c.globalAltitudeM) < 0.01 ? 1 : 0;
      const useGlobalSpd = wp.useGlobalSpeed === false ? 0 : 1;
      const spd = wp.speedMs ?? c.globalSpeedMs;
      return `      <Placemark>
        <Point>
          <coordinates>${fmtCoord(wp.lng, wp.lat)}</coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:ellipsoidHeight>${(wp.ellipsoidAlt ?? wp.alt).toFixed(2)}</wpml:ellipsoidHeight>
        <wpml:height>${wp.alt.toFixed(2)}</wpml:height>
        <wpml:useGlobalHeight>${useGlobalH}</wpml:useGlobalHeight>
        <wpml:useGlobalSpeed>${useGlobalSpd}</wpml:useGlobalSpeed>
        <wpml:waypointSpeed>${spd.toFixed(2)}</wpml:waypointSpeed>
        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${escapeXml(wp.headingMode ?? c.globalHeadingMode)}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${normalizeSignedAngleDeg(wp.headingDeg ?? 0).toFixed(2)}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
        </wpml:waypointHeadingParam>
        <wpml:useGlobalTurnParam>1</wpml:useGlobalTurnParam>
        <wpml:gimbalPitchAngle>${(wp.gimbalPitchDeg ?? -45).toFixed(2)}</wpml:gimbalPitchAngle>${actionXml ? `\n${actionXml}` : ''}
      </Placemark>`;
    });
    templateBody = placemarks.join('\n');
  } else if (
    (compiled.wpmlTemplateType === 'mapping2d' || compiled.wpmlTemplateType === 'mapping3d') &&
    mission.areaParams
  ) {
    const ap = mission.areaParams;
    const obliqueBlock =
      compiled.wpmlTemplateType === 'mapping3d'
        ? `\n      <wpml:inclinedGimbalPitch>${(ap.obliqueGimbalPitchDeg ?? -45).toFixed(2)}</wpml:inclinedGimbalPitch>
      <wpml:inclinedFlightSpeed>${(ap.obliqueSpeedMs ?? c.globalSpeedMs).toFixed(2)}</wpml:inclinedFlightSpeed>`
        : '';
    templateBody = `      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(ap.frontOverlapPct)}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(ap.sideOverlapPct)}</wpml:orthoCameraOverlapW>${
          compiled.wpmlTemplateType === 'mapping3d'
            ? `\n        <wpml:inclinedCameraOverlapH>${Math.round(ap.frontOverlapPct)}</wpml:inclinedCameraOverlapH>
        <wpml:inclinedCameraOverlapW>${Math.round(ap.sideOverlapPct)}</wpml:inclinedCameraOverlapW>`
            : ''
        }
      </wpml:overlap>
      <wpml:direction>${Math.round(ap.flightAngleDeg)}</wpml:direction>
      <wpml:margin>${ap.marginM.toFixed(2)}</wpml:margin>
      <wpml:elevationOptimizeEnable>${ap.elevationOptimize ? 1 : 0}</wpml:elevationOptimizeEnable>
      <wpml:shootType>${escapeXml(ap.shootMode)}</wpml:shootType>${obliqueBlock}
      <Placemark>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(ap.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'mappingStrip' && mission.stripParams) {
    const sp = mission.stripParams;
    templateBody = `      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(sp.frontOverlapPct)}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(sp.sideOverlapPct)}</wpml:orthoCameraOverlapW>
      </wpml:overlap>
      <wpml:leftExtend>${sp.leftExtendM.toFixed(2)}</wpml:leftExtend>
      <wpml:rightExtend>${sp.rightExtendM.toFixed(2)}</wpml:rightExtend>
      <wpml:cuttingDistance>${sp.cuttingDistanceM.toFixed(2)}</wpml:cuttingDistance>
      <wpml:includeCenterEnable>${sp.includeCenterLine ? 1 : 0}</wpml:includeCenterEnable>
      <wpml:shootType>${escapeXml(sp.shootMode)}</wpml:shootType>
      <Placemark>
        <LineString>
          <coordinates>
            ${fmtLineCoords(sp.polyline)}
          </coordinates>
        </LineString>
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'facade' && mission.facadeParams) {
    const fp = mission.facadeParams;
    templateBody = `      <wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>
      <wpml:overlap>
        <wpml:orthoCameraOverlapH>${Math.round(fp.frontOverlapPct)}</wpml:orthoCameraOverlapH>
        <wpml:orthoCameraOverlapW>${Math.round(fp.sideOverlapPct)}</wpml:orthoCameraOverlapW>
      </wpml:overlap>
      <wpml:standoffDistance>${fp.standoffDistanceM.toFixed(2)}</wpml:standoffDistance>
      <wpml:bottomHeight>${fp.bottomHeightM.toFixed(2)}</wpml:bottomHeight>
      <wpml:topHeight>${fp.topHeightM.toFixed(2)}</wpml:topHeight>
      <wpml:inclinationAngle>${fp.inclinationDeg.toFixed(2)}</wpml:inclinationAngle>
      <Placemark>
        <LineString>
          <coordinates>
            ${fmtLineCoords(fp.baseline)}
          </coordinates>
        </LineString>
      </Placemark>`;
  } else if (
    (compiled.wpmlTemplateType === 'mappingPrism' || compiled.wpmlTemplateType === 'mappingCylinder') &&
    mission.solidParams
  ) {
    const sp = mission.solidParams;
    const geomXml =
      sp.shape === 'prism' && sp.footprint && sp.footprint.length >= 3
        ? `<Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(sp.footprint)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>`
        : `<Point>
          <coordinates>${fmtCoord(sp.center.lng, sp.center.lat)}</coordinates>
        </Point>`;
    templateBody = `      <wpml:standoffDistance>${sp.standoffDistanceM.toFixed(2)}</wpml:standoffDistance>
      <wpml:radius>${sp.radiusM.toFixed(2)}</wpml:radius>
      <wpml:bottomHeight>${sp.bottomHeightM.toFixed(2)}</wpml:bottomHeight>
      <wpml:topHeight>${sp.topHeightM.toFixed(2)}</wpml:topHeight>
      <Placemark>
        ${geomXml}
      </Placemark>`;
  } else if (compiled.wpmlTemplateType === 'targetDetection' && mission.patrolParams) {
    const pp = mission.patrolParams;
    const geomXml =
      pp.mode === 'area' && pp.polygon.length >= 3
        ? `<Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>
            ${fmtPolygonCoords(pp.polygon)}
              </coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>`
        : `<LineString>
          <coordinates>
            ${fmtLineCoords(pp.route)}
          </coordinates>
        </LineString>`;
    templateBody = `      <wpml:targetDetectionTypes>${escapeXml(pp.targetTypes.join(','))}</wpml:targetDetectionTypes>
      <Placemark>
        ${geomXml}
      </Placemark>`;
  }

  // Standard OGC KML 2.2 ExtendedData payload guarantees 100% lossless round-trip
  // while remaining safely ignored by external WPML flight controllers.
  const serializedMission = JSON.stringify(mission).replace(/\]\]>/g, ']]]]><![CDATA[>');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <wpml:author>${escapeXml(authorName)}</wpml:author>
    <wpml:createTime>${createMs}</wpml:createTime>
    <wpml:updateTime>${updateMs}</wpml:updateTime>
    <ExtendedData>
      <Data name="openwayline:schemaVersion">
        <value>1.0.0</value>
      </Data>
      <Data name="openwayline:mission">
        <value><![CDATA[${serializedMission}]]></value>
      </Data>
    </ExtendedData>
${renderMissionConfigXml(mission, drone)}
    <Folder>
      <wpml:templateType>${escapeXml(compiled.wpmlTemplateType)}</wpml:templateType>
      <wpml:templateId>0</wpml:templateId>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>${escapeXml(c.heightMode)}</wpml:heightMode>
        <wpml:positioningType>${drone.flight.rtkSupported ? 'RTKBaseStation' : 'GPS'}</wpml:positioningType>
        <wpml:globalShootHeight>${Number(c.globalAltitudeM).toFixed(2)}</wpml:globalShootHeight>
        <wpml:surfaceFollowModeEnable>${surfaceFollow}</wpml:surfaceFollowModeEnable>
        <wpml:surfaceRelativeHeight>${Number(c.globalAltitudeM).toFixed(2)}</wpml:surfaceRelativeHeight>
      </wpml:waylineCoordinateSysParam>
      <wpml:autoFlightSpeed>${Number(c.globalSpeedMs).toFixed(2)}</wpml:autoFlightSpeed>
      <wpml:globalHeight>${Number(c.globalAltitudeM).toFixed(2)}</wpml:globalHeight>
      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
      <wpml:gimbalPitchMode>${escapeXml(c.gimbalPitchMode)}</wpml:gimbalPitchMode>
${templateBody}
    </Folder>
  </Document>
</kml>
`;
}

export function buildWaylinesWpml(
  mission: Mission,
  compiled: CompiledWayline,
): string {
  const drone = compiled.drone;
  const c = mission.config;
  const hasDem = compiled.waypoints.some((w) => w.groundAlt !== undefined);
  const executeHeightMode = resolveExecuteHeightMode(c.heightMode, hasDem);
  const rtFollowFlag =
    c.heightMode === 'realTimeFollowSurface'
      ? '\n      <wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>'
      : '';

  const folderSlices =
    compiled.segments.length > 1
      ? compiled.segments
          .map((seg) => ({
            waypoints: compiled.waypoints.slice(seg.startIndex, seg.endIndex + 1),
            label: seg.label,
          }))
          .filter((f) => f.waypoints.length > 0)
      : [{ waypoints: compiled.waypoints, label: mission.name }];

  const foldersXml = folderSlices.map((slice, waylineId) => {
    const sliceWps = slice.waypoints;
    let sliceDistM = 0;
    let sliceDurSec = 0;
    for (let i = 0; i < sliceWps.length - 1; i++) {
      const a = sliceWps[i];
      const b = sliceWps[i + 1];
      const h = haversineDistanceM(a, b);
      const dz = (b.egm96Alt ?? b.alt) - (a.egm96Alt ?? a.alt);
      const d3 = Math.hypot(h, dz);
      sliceDistM += d3;
      const spd = Math.max(0.5, a.speedMs ?? c.globalSpeedMs ?? drone.flight.defaultSpeedMs);
      sliceDurSec += d3 / spd;
    }
    const folderDist = (
      folderSlices.length === 1 ? compiled.stats.totalDistanceM : sliceDistM
    ).toFixed(1);
    const folderDur = (
      folderSlices.length === 1 ? compiled.stats.estimatedDurationSec : Math.max(1, sliceDurSec)
    ).toFixed(1);

    let actionGroupCounter = 0;
    const placemarksXml = sliceWps
      .map((wp, localIdx) => {
        const execH = resolveExecuteHeightValue(wp, c.heightMode, executeHeightMode);
        const speed = wp.speedMs ?? c.globalSpeedMs;
        const headingMode = wp.headingMode ?? c.globalHeadingMode;
        const headingAngle = normalizeSignedAngleDeg(wp.headingDeg ?? 0);
        const turnMode = wp.turnMode ?? c.globalTurnMode;
        const turnDamp = wp.turnDampingDistM ?? 0;

        const poiXml = wp.poiPoint
          ? `\n          <wpml:waypointPoiPoint>${wp.poiPoint.lat.toFixed(7)},${wp.poiPoint.lng.toFixed(7)},${wp.poiPoint.alt.toFixed(2)}</wpml:waypointPoiPoint>`
          : '';

        const gimbalXml =
          wp.gimbalPitchDeg !== undefined || wp.gimbalYawDeg !== undefined
            ? `\n        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>${(wp.gimbalPitchDeg ?? 0).toFixed(2)}</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>${normalizeSignedAngleDeg(wp.gimbalYawDeg ?? 0).toFixed(2)}</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>`
            : '';

        const actionGroupXml =
          wp.actions.length > 0
            ? `\n${renderActionGroupXml(wp.actions, actionGroupCounter++, localIdx, drone, '        ')}`
            : '';

        return `      <Placemark>
        <Point>
          <coordinates>${fmtCoord(wp.lng, wp.lat)}</coordinates>
        </Point>
        <wpml:index>${localIdx}</wpml:index>
        <wpml:executeHeight>${execH.toFixed(2)}</wpml:executeHeight>
        <wpml:waypointSpeed>${speed.toFixed(2)}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>${escapeXml(headingMode)}</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${headingAngle.toFixed(2)}</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>${poiXml}
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${escapeXml(turnMode)}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>${turnDamp.toFixed(2)}</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>${wp.useStraightLine === false ? 0 : 1}</wpml:useStraightLine>${gimbalXml}${actionGroupXml}
      </Placemark>`;
      })
      .join('\n');

    return `    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>${executeHeightMode}</wpml:executeHeightMode>
      <wpml:waylineId>${waylineId}</wpml:waylineId>
      <wpml:distance>${folderDist}</wpml:distance>
      <wpml:duration>${folderDur}</wpml:duration>
      <wpml:autoFlightSpeed>${Number(c.globalSpeedMs).toFixed(2)}</wpml:autoFlightSpeed>${rtFollowFlag}
${placemarksXml}
    </Folder>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
${renderMissionConfigXml(mission, drone)}
${foldersXml.join('\n')}
  </Document>
</kml>
`;
}

/**
 * Compiles an OpenWayline Mission into a standard WPML 1.0.6 `.kmz` archive
 * containing `wpmz/template.kml` and `wpmz/waylines.wpml`.
 */
export function compileMissionToKmz(
  mission: Mission,
  options?: CompileKmzOptions,
): CompileKmzResult {
  const compiled = planMission(mission, options);
  const templateKml = buildTemplateKml(mission, compiled, options?.author);
  const waylinesWpml = buildWaylinesWpml(mission, compiled);

  const kmzBytes = zipSync(
    {
      'wpmz/template.kml': strToU8(templateKml),
      'wpmz/waylines.wpml': strToU8(waylinesWpml),
    },
    { level: 6 },
  );

  return {
    kmzBytes,
    templateKml,
    waylinesWpml,
    compiled,
    stats: compiled.stats,
    safety: compiled.safety,
  };
}
