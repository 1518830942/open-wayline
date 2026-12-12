# WPML 1.0.6 Protocol Coverage & Compiler Specification

This document defines the exact public **DJI Open WPML 1.0.6** (`http://www.dji.com/wpmz/1.0.6`) and **OGC KML 2.2** (`http://www.opengis.net/kml/2.2`) schema implemented by `@open-wayline/core` and verified by `@open-wayline/server` and automated round-trip tests.

---

## 1. Archive Container Structure (`.kmz`)

A compiled OpenWayline mission is a standard RFC 1951 DEFLATE-compressed ZIP archive with the `.kmz` extension:

```text
mission.kmz
└── wpmz/
    ├── template.kml      # Editable mission intent (parameters, polygons, height mode, template config)
    ├── waylines.wpml     # Compiled deterministic flight plan (ordered waypoints, speeds, turns, action groups)
    └── res/              # (Optional) Auxiliary mission media referenced by action groups
```

Both XML files share the exact root declaration:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    ...
  </Document>
</kml>
```

---

## 2. Document Metadata & `<wpml:missionConfig>`

### 2.1 Top-Level Metadata (`template.kml`)

| XML Element | Type | Description |
| :--- | :--- | :--- |
| `<wpml:author>` | `string` | Mission author name (default `"OpenWayline"`) |
| `<wpml:createTime>` | `integer` | Creation timestamp in Unix milliseconds |
| `<wpml:updateTime>` | `integer` | Last modification timestamp in Unix milliseconds |

### 2.2 `<wpml:missionConfig>` (Required in BOTH `template.kml` and `waylines.wpml`)

| XML Element | Allowed Values / Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `<wpml:flyToWaylineMode>` | `safely` \| `pointToPoint` | `safely` | Approach trajectory from takeoff point to first waypoint |
| `<wpml:finishAction>` | `goHome` \| `noAction` \| `autoLand` \| `gotoFirstWaypoint` | `goHome` | Aircraft behavior after completing the final waypoint |
| `<wpml:exitOnRCLost>` | `goContinue` \| `executeLostAction` | `executeLostAction` | Whether to continue mission or trigger failsafe upon RC signal loss |
| `<wpml:executeRCLostAction>` | `goBack` \| `landing` \| `hover` | `goBack` | Action executed when `exitOnRCLost = executeLostAction` |
| `<wpml:takeOffSecurityHeight>` | `number` (`m`, `1.2`–`1500`) | `20` | Safe vertical climb height before horizontal transit (`safely` mode) |
| `<wpml:takeOffRefPoint>` | `"lat,lon,alt"` (optional) | — | Reference takeoff point (WGS84 latitude, longitude, ellipsoid altitude in meters) |
| `<wpml:takeOffRefPointAGLHeight>` | `number` (`m`, optional) | — | Reference takeoff point altitude relative to ground |
| `<wpml:globalTransitionalSpeed>` | `number` (`m/s`, `1`–`15`) | `10` | Speed used when flying to start point and between disconnected segments |
| `<wpml:globalRTHHeight>` | `number` (`m`, `20`–`1500`) | `100` | Return-to-Home transit altitude |
| `<wpml:droneInfo>` | Complex element | — | Target aircraft model (`droneEnumValue`, `droneSubEnumValue`) |
| `<wpml:payloadInfo>` | Complex element | — | Target payload/camera (`payloadEnumValue`, `payloadSubEnumValue`, `payloadPositionIndex`) |

---

## 3. Public Drone & Payload Enum Catalog

All integer enum values and optical constants below are sourced from public WPML 1.0.6 documentation and published hardware specifications.

| Profile ID | Aircraft / Payload | `droneEnumValue` | `droneSubEnumValue` | `payloadEnumValue` | `payloadSubEnumValue` | `payloadPositionIndex` | Primary Wide Sensor (`mm`) | Focal Length (`mm`) | Gimbal Pitch (`°`) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `m30` | Matrice 30 | `67` | `0` | `52` | `0` | `0` | `6.4 × 4.8` (1/2") | `4.5` (24mm eq) | `-120` to `+45` |
| `m30t` | Matrice 30T | `67` | `1` | `53` | `0` | `0` | `6.4 × 4.8` (1/2") | `4.5` (24mm eq) | `-120` to `+45` |
| `m3e` | Mavic 3E | `77` | `0` | `66` | `0` | `0` | `17.3 × 13.0` (4/3") | `12.29` (24mm eq) | `-90` to `+35` |
| `m3t` | Mavic 3T | `77` | `1` | `67` | `0` | `0` | `6.4 × 4.8` (1/2") | `4.4` (24mm eq) | `-90` to `+35` |
| `m3ta` | Mavic 3TA | `77` | `3` | `98` | `0` | `0` | `6.4 × 4.8` (1/2") | `4.4` (24mm eq) | `-90` to `+35` |
| `m3d` | Matrice 3D | `91` | `0` | `80` | `0` | `0` | `17.3 × 13.0` (4/3") | `12.29` (24mm eq) | `-90` to `+35` |
| `m3td` | Matrice 3TD | `91` | `1` | `81` | `0` | `0` | `9.6 × 7.2` (1/1.32") | `6.78` (24mm eq) | `-90` to `+35` |
| `m4e` | Matrice 4E | `99` | `0` | `88` | `0` | `0` | `17.3 × 13.0` (4/3") | `12.29` (24mm eq) | `-90` to `+35` |
| `m4t` | Matrice 4T | `99` | `1` | `89` | `0` | `0` | `9.6 × 7.2` (1/1.3") | `6.72` (24mm eq) | `-90` to `+35` |
| `m4d` | Matrice 4D | `100` | `0` | `98` | `0` | `0` | `17.3 × 13.0` (4/3") | `12.29` (24mm eq) | `-90` to `+35` |
| `m4td` | Matrice 4TD | `100` | `1` | `99` | `0` | `0` | `9.6 × 7.2` (1/1.3") | `6.72` (24mm eq) | `-90` to `+35` |
| `m350_h20` | Matrice 350 RTK + H20 | `89` | `0` | `42` | `0` | `0` | `6.17 × 4.55` (1/2.3") | `4.5` (24mm eq) | `-120` to `+30` |
| `m350_p1` | Matrice 350 RTK + P1 (35mm) | `89` | `0` | `50` | `0` | `0` | `35.9 × 24.0` (Full Frame) | `35.0` (35mm eq) | `-130` to `+40` |
| `generic` | Generic Open Drone *(OpenWayline open fallback)* | `0` | `0` | `0` | `0` | `0` | `13.2 × 8.8` (1") | `8.8` (24mm eq) | `-90` to `+30` |

> **Note on `<wpml:imageFormat>`**: WPML 1.0.6 historically uses the literal token `visable` alongside `wide`, `zoom`, `ir`, and `narrow_band` depending on payload generation. OpenWayline accepts both `visable` and `wide` on parse and emits the appropriate public token per profile.

---

## 4. Mission Modes & Template Mapping (`template.kml` → `waylines.wpml`)

OpenWayline presents **7 ergonomic mission modes** in the UI that compile across **8 underlying WPML template models** into deterministic `waylines.wpml` flight plans:

| UI Mode | OpenWayline `MissionType` | `template.kml` `<wpml:templateType>` | Key `template.kml` Elements | Compiled `waylines.wpml` Output |
| :--- | :--- | :--- | :--- | :--- |
| **1. Waypoint** | `waypoint` | `waypoint` | `<Placemark>` list with `Point`, `height`, `ellipsoidHeight`, `waypointSpeed`, `waypointHeadingParam`, `waypointTurnParam`, `actionGroup` | 1 executable `<Folder>` (`waylineId=0`) containing ordered waypoints & action groups (plus terrain-densified points if DEM follow enabled) |
| **2. Area 2D** | `mapping2d` | `mapping2d` | `<Polygon>`, `<wpml:overlap>` (`orthoCameraOverlapH`/`W`), `<wpml:direction>`, `<wpml:margin>`, `<wpml:elevationOptimizeEnable>`, `<wpml:shootType>` | 1 executable `<Folder>` with boustrophedon sweep waypoints, turn transitions, and photo capture actions |
| **2. Area 3D Oblique** | `mapping3d` | `mapping3d` | `<Polygon>`, `<wpml:overlap>` (`ortho*` + `inclined*`), `<wpml:inclinedGimbalPitch>`, `<wpml:inclinedFlightSpeed>`, `<wpml:direction>` | Up to 5 executable `<Folder>` sub-waylines (1 nadir + 4 orthogonal oblique passes) or combined sequential pass with gimbal pitch & heading per leg |
| **3. Corridor Strip** | `mappingStrip` | `mappingStrip` | `<LineString>`, `<wpml:leftExtend>`, `<wpml:rightExtend>`, `<wpml:cuttingDistance>`, `<wpml:includeCenterEnable>`, `<wpml:singleLineEnable>` | 1+ executable `<Folder>` segments clipped by `cuttingDistance`, sweeping left/right buffered corridor polygons |
| **4. Facade / Slope** | `facade` | `mapping2d` *(with `<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>`)* or `facade` metadata | Baseline `<LineString>`, stand-off distance, bottom/top height, vertical/horizontal overlap, facade normal side | 1 executable `<Folder>` sweeping vertical or horizontal strips parallel to the wall with camera aimed perpendicular to the facade |
| **5. Solid Orbit (Prism)** | `mappingPrism` | `mappingPrism` *(editable template + ExtendedData)* | Base `<Polygon>`, bottom/top height, horizontal stand-off distance, layer interval, roof scan flag | 1 executable `<Folder>` orbiting the polygonal prism perimeter layer-by-layer (facing inward normal) + optional top nadir cap |
| **5. Solid Orbit (Cylinder)** | `mappingCylinder` | `mappingCylinder` *(editable template + ExtendedData)* | Center `<Point>`, radius, bottom/top height, angular step / overlap, layer interval, roof scan flag | 1 executable `<Folder>` orbiting circular rings facing center + optional top nadir cap |
| **6. Surface Inspect** | `surfaceInspect` | `waypoint` *(with OpenWayline `<ExtendedData>` source intent)* | Target bounding volume / sampled surface points, stand-off distance, pitch/yaw bounds | 1 universal WPML `waypoint` `<Folder>` with normal-oriented waypoints and `orientedShoot` actions (executable on every WPML 1.0.6 aircraft) |
| **7. AI Patrol** | `targetDetection` | `targetDetection` *(editable template + ExtendedData)* | Route `<LineString>` or area `<Polygon>`, target classes (`person`, `vehicle`, `vessel`, `thermalAnomaly`), hover scan duration | 1 executable `<Folder>` covering patrol path/grid with gimbal sweep, hover, and capture/detection trigger actions |

> **Round-Trip Fidelity Guarantee**: For extended parametric modes (`facade`, `mappingPrism`, `mappingCylinder`, `surfaceInspect`, `targetDetection`), OpenWayline writes standard WPML elements AND preserves canonical OpenWayline JSON source parameters inside a standard KML `<ExtendedData><Data name="openwayline:mission">` block in `template.kml`. External WPML flight controllers safely ignore `<ExtendedData>` per OGC KML 2.2, while OpenWayline re-imports every mission with 100% lossless editability!

---

## 5. 5-Mode Altitude Datum Matrix

OpenWayline supports all 5 standard altitude reference modes and deterministically converts between editing height (`template.kml`) and execution height (`waylines.wpml`):

| `HeightMode` | `template.kml` `<wpml:heightMode>` | `waylines.wpml` `<wpml:executeHeightMode>` | Execution Height Formula (`executeHeight`) |
| :--- | :--- | :--- | :--- |
| **`relativeToStartPoint`** | `relativeToStartPoint` | `relativeToStartPoint` | $h_{\text{exec}} = h_{\text{rel}}$ (meters above takeoff elevation) |
| **`EGM96`** | `EGM96` | `WGS84` | $h_{\text{exec}} = H_{\text{EGM96}} + N_{\text{EGM96}}(\text{lon}, \text{lat})$ |
| **`WGS84`** | `WGS84` *(or `EGM96` converted)* | `WGS84` | $h_{\text{exec}} = h_{\text{WGS84}}$ (ellipsoid height directly) |
| **`aboveGroundLevel`** | `aboveGroundLevel` | `WGS84` *(when DEM loaded)* or `relativeToStartPoint` | $h_{\text{exec}} = H_{\text{DEM}}(\text{lon}, \text{lat}) + h_{\text{AGL}} + N_{\text{EGM96}}(\text{lon}, \text{lat})$ (with segment densification) |
| **`realTimeFollowSurface`** | `realTimeFollowSurface` | `relativeToStartPoint` *(with `<wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>`)* | $h_{\text{exec}} = h_{\text{AGL\_target}}$ (onboard terrain sensor maintains clearance in real time) |

`<wpml:waylineCoordinateSysParam>` in `template.kml`:
- `<wpml:coordinateMode>`: `WGS84`
- `<wpml:heightMode>`: one of the 5 modes above
- `<wpml:positioningType>`: `GPS` | `RTKBaseStation` | `QianXun` | `Custom` (optional, default `GPS`)
- `<wpml:globalShootHeight>`: nominal mission shoot altitude (`m`)
- `<wpml:surfaceFollowModeEnable>`: `0` | `1`
- `<wpml:surfaceRelativeHeight>`: relative AGL offset (`m`) when surface-following is enabled

---

## 6. Executable Wayline Schema (`waylines.wpml`)

### 6.1 `<Folder>` Header Elements

| XML Element | Type / Enum | Description |
| :--- | :--- | :--- |
| `<wpml:templateId>` | `integer` | Links back to source template folder (`0`, `1`, ...) |
| `<wpml:executeHeightMode>` | `WGS84` \| `relativeToStartPoint` \| `realTimeFollowSurface` | Execution altitude datum for all `<wpml:executeHeight>` values in this folder |
| `<wpml:waylineId>` | `integer` | Sequential executable route index (`0`, `1`, ...) |
| `<wpml:distance>` | `number` (`m`) | Compiled total 3D route length |
| `<wpml:duration>` | `number` (`s`) | Estimated flight duration |
| `<wpml:autoFlightSpeed>` | `number` (`m/s`) | Default cruise speed along this wayline |

### 6.2 `<Placemark>` Waypoint Elements

| XML Element | Type / Enum | Description |
| :--- | :--- | :--- |
| `<Point><coordinates>` | `"lon,lat"` | **KML order is strictly `longitude,latitude`** (decimal degrees, WGS84) |
| `<wpml:index>` | `integer` | Zero-based sequential waypoint index (`0..N-1`) |
| `<wpml:executeHeight>` | `number` (`m`) | Compiled altitude in the folder's `executeHeightMode` |
| `<wpml:waypointSpeed>` | `number` (`m/s`) | Segment speed departing this waypoint |
| `<wpml:waypointHeadingParam>` | Complex | `waypointHeadingMode` (`followWayline` \| `manually` \| `fixed` \| `smoothTransition` \| `towardPOI`), `waypointHeadingAngle` (`-180..180`), `waypointHeadingPathMode` (`clockwise` \| `counterClockwise` \| `followBadArc`), optional `waypointPoiPoint` (`"lat,lon,alt"`) |
| `<wpml:waypointTurnParam>` | Complex | `waypointTurnMode` (`coordinateTurn` \| `toPointAndStopWithDiscontinuityCurvature` \| `toPointAndStopWithContinuityCurvature` \| `toPointAndPassWithContinuityCurvature`), `waypointTurnDampingDist` (`m`) |
| `<wpml:useStraightLine>` | `0` \| `1` | `1` enforces linear interpolation between waypoints; `0` allows curved transition |
| `<wpml:waypointGimbalHeadingParam>` | Complex (optional) | `waypointGimbalPitchAngle`, `waypointGimbalYawAngle` |
| `<wpml:actionGroup>` | Complex (0..M) | Ordered hardware/camera action sequences triggered at or between waypoints |

---

## 7. Action Groups & Actuator Functions

Each `<wpml:actionGroup>` declares:
- `<wpml:actionGroupId>`: unique integer ID within the wayline
- `<wpml:actionGroupStartIndex>` / `<wpml:actionGroupEndIndex>`: inclusive waypoint index span
- `<wpml:actionGroupMode>`: `sequence`
- `<wpml:actionTrigger>`:
  - `<wpml:actionTriggerType>`: `reachPoint` | `betweenAdjacentPoints` | `multipleTiming` | `multipleDistance` | `manual`
  - `<wpml:actionTriggerParam>`: interval in seconds (`multipleTiming`) or meters (`multipleDistance`) when applicable

### Supported `<wpml:actionActuatorFunc>` Table

| `actionActuatorFunc` | Key `<wpml:actionActuatorFuncParam>` Child Elements | Purpose |
| :--- | :--- | :--- |
| `takePhoto` | `payloadPositionIndex`, `fileSuffix`, `payloadLensIndex`, `useGlobalPayloadLensIndex` | Capture a single still image |
| `orientedShoot` | `gimbalPitchRotateAngle`, `gimbalYawRotateAngle`, `focusX`, `focusY`, `focusRegionWidth`, `focusRegionHeight`, `focalLength`, `aircraftHeading`, `accurateFrameValid`, `targetAngle`, `actionUUID`, `imageWidth`, `imageHeight`, `AFPos`, `gimbalPort`, `orientedCameraType`, `orientedFilePath`, `orientedFileMD5`, `orientedFileSize`, `orientedPhotoMode`, `payloadPositionIndex` | Precision angle-locked inspection capture (used by Waypoint & Surface Inspect) |
| `gimbalRotate` | `gimbalHeadingYawBase` (`north`\|`aircraft`), `gimbalRotateMode` (`absoluteAngle`\|`relativeAngle`), `gimbalPitchRotateEnable` (`0`\|`1`), `gimbalPitchRotateAngle`, `gimbalRollRotateEnable`, `gimbalRollRotateAngle`, `gimbalYawRotateEnable`, `gimbalYawRotateAngle`, `gimbalRotateTimeEnable`, `gimbalRotateTime`, `payloadPositionIndex` | Command gimbal orientation |
| `gimbalEvenlyRotate` | `gimbalPitchRotateAngle`, `gimbalRollRotateAngle`, `payloadPositionIndex` | Smoothly interpolate gimbal pitch between adjacent waypoints (`betweenAdjacentPoints`) |
| `zoom` | `focalLength` (`mm`), `isUseFocalFactor`, `payloadPositionIndex` | Adjust camera optical/hybrid zoom |
| `startRecord` | `payloadPositionIndex`, `fileSuffix`, `payloadLensIndex`, `useGlobalPayloadLensIndex` | Start video recording |
| `stopRecord` | `payloadPositionIndex`, `payloadLensIndex` | Stop video recording |
| `hover` | `hoverTime` (`s`, positive float) | Hover stationary at waypoint |
| `rotateYaw` | `aircraftHeading` (`-180..180°`), `aircraftPathMode` (`clockwise`\|`counterClockwise`) | Rotate aircraft yaw in place |
| `panoShot` | `payloadPositionIndex`, `panoShotSubMode` (`panoShot_360`\|`panoShot_180`\|`panoShot_3x3`), `payloadLensIndex`, `useGlobalPayloadLensIndex` | Capture automated panorama sequence |
| `recordPointCloud` | `payloadPositionIndex`, `recordPointCloudOperate` (`startRecord`\|`pauseRecord`\|`resumeRecord`\|`stopRecord`) | Control LiDAR point cloud recording |
| `customDirName` | `payloadPositionIndex`, `directoryName` | Set media folder name on aircraft storage |

---

## 8. Minimal Reference XML Examples

### 8.1 `wpmz/template.kml` (Waypoint Template Excerpt)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <wpml:author>OpenWayline</wpml:author>
    <wpml:createTime>1770000000000</wpml:createTime>
    <wpml:updateTime>1770000000000</wpml:updateTime>
    <wpml:missionConfig>
      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
      <wpml:finishAction>goHome</wpml:finishAction>
      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>20</wpml:takeOffSecurityHeight>
      <wpml:globalTransitionalSpeed>10</wpml:globalTransitionalSpeed>
      <wpml:globalRTHHeight>100</wpml:globalRTHHeight>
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
      <wpml:autoFlightSpeed>8</wpml:autoFlightSpeed>
      <wpml:globalHeight>60</wpml:globalHeight>
      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
      <wpml:gimbalPitchMode>usePointSetting</wpml:gimbalPitchMode>
      <Placemark>
        <Point><coordinates>113.943210,22.541230</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:ellipsoidHeight>60</wpml:ellipsoidHeight>
        <wpml:height>60</wpml:height>
        <wpml:useGlobalHeight>1</wpml:useGlobalHeight>
        <wpml:useGlobalSpeed>1</wpml:useGlobalSpeed>
        <wpml:useGlobalHeadingParam>1</wpml:useGlobalHeadingParam>
        <wpml:useGlobalTurnParam>1</wpml:useGlobalTurnParam>
        <wpml:gimbalPitchAngle>-45</wpml:gimbalPitchAngle>
      </Placemark>
    </Folder>
  </Document>
</kml>
```

### 8.2 `wpmz/waylines.wpml` (Executable Wayline Excerpt)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.6">
  <Document>
    <wpml:missionConfig>
      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
      <wpml:finishAction>goHome</wpml:finishAction>
      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>20</wpml:takeOffSecurityHeight>
      <wpml:globalTransitionalSpeed>10</wpml:globalTransitionalSpeed>
      <wpml:globalRTHHeight>100</wpml:globalRTHHeight>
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
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>
      <wpml:waylineId>0</wpml:waylineId>
      <wpml:distance>120.5</wpml:distance>
      <wpml:duration>21.4</wpml:duration>
      <wpml:autoFlightSpeed>8</wpml:autoFlightSpeed>
      <Placemark>
        <Point><coordinates>113.943210,22.541230</coordinates></Point>
        <wpml:index>0</wpml:index>
        <wpml:executeHeight>60</wpml:executeHeight>
        <wpml:waypointSpeed>8</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>1</wpml:useStraightLine>
        <wpml:actionGroup>
          <wpml:actionGroupId>0</wpml:actionGroupId>
          <wpml:actionGroupStartIndex>0</wpml:actionGroupStartIndex>
          <wpml:actionGroupEndIndex>0</wpml:actionGroupEndIndex>
          <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
          <wpml:actionTrigger>
            <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>
          </wpml:actionTrigger>
          <wpml:action>
            <wpml:actionId>0</wpml:actionId>
            <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>
            </wpml:actionActuatorFuncParam>
          </wpml:action>
        </wpml:actionGroup>
      </Placemark>
    </Folder>
  </Document>
</kml>
```

---

## 9. Verification & Round-Trip Acceptance Criteria

Every mission type supported by `@open-wayline/core` must pass the following contract tests:

1. **Valid ZIP Container**: `.kmz` decompresses cleanly with standard ZIP tooling and contains both `wpmz/template.kml` and `wpmz/waylines.wpml`.
2. **Valid WPML 1.0.6 XML**: Both files declare `xmlns="http://www.opengis.net/kml/2.2"` and `xmlns:wpml="http://www.dji.com/wpmz/1.0.6"`, contain well-formed `<wpml:missionConfig>` with valid `droneInfo` and `payloadInfo`, and encode coordinates in strict `lon,lat` order with finite numeric values.
3. **Executable Waypoint Integrity**: `waylines.wpml` contains $\ge 1$ `<Folder>` with sequential `0..N-1` `<wpml:index>` placemarks, positive speeds, valid `executeHeightMode`, and well-formed `actionGroup` start/end index bounds (`0 <= startIndex <= endIndex < N`).
4. **Lossless Round-Trip**: `parseKmzToMission(compileMissionToKmz(mission).kmzBytes)` reconstructs mission type, aircraft/payload profile, height mode, coordinates, template parameters, and waypoint action sequences without data loss.
5. **External KMZ Tolerance**: `parseKmzToMission` cleanly parses third-party WPML 1.0.6 `.kmz` files that lack `<ExtendedData>`, falling back gracefully to `template.kml` and `waylines.wpml` fields with non-fatal warnings where optional fields are omitted.
