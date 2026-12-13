# WPML 1.0.6 Protocol Coverage & Real-Hardware Compiler Specification

This document defines the exact public **DJI Open WPML 1.0.6** (`http://www.dji.com/wpmz/1.0.6`) and **OGC KML 2.2** (`http://www.opengis.net/kml/2.2`) schema implemented by `@open-wayline/core` (`v1.1.0`), verified by the built-in 18+1-rule `validateDjiWpmlCompliance` hardware linter, and exposed by `@open-wayline/server` and `@open-wayline/sdk`.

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

## 3. Public Drone & Payload Enum Catalog (17 Verified Profiles)

All integer enum values, Dock flags, and optical constants below are sourced from public WPML 1.0.6 documentation and published hardware datasheets (`packages/core/src/drones.ts`).

| Profile ID | Aircraft / Payload | Dock | `droneEnumValue` | `droneSubEnumValue` | `payloadEnumValue` | `payloadPositionIndex` | Primary Wide Sensor (`mm`) | Focal Length (`mm`) | Gimbal Pitch / Yaw (`°`) | `defaultImageFormat` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `m3e` | Mavic 3 Enterprise (M3E) | No | `77` | `0` | `66` | `0` | `17.3 × 13.0` | `12.29` | `-90..+35` / `-20..+20` | `wide` |
| `m3t` | Mavic 3 Thermal (M3T) | No | `77` | `1` | `67` | `0` | `6.4 × 4.8` | `4.4` | `-90..+35` / `-20..+20` | `wide,ir` |
| `m3m` | Mavic 3 Multispectral (M3M) | No | `77` | `2` | `68` | `0` | `17.3 × 13.0` | `12.29` | `-90..+35` / `-20..+20` | `wide` |
| `m3ta` | Mavic 3 Thermal Advanced (M3TA) | No | `77` | `3` | `129` | `0` | `6.4 × 4.8` | `4.4` | `-90..+35` / `-20..+20` | `wide,ir` |
| `m30` | Matrice 30 (M30) | No | `67` | `0` | `52` | `0` | `6.4 × 4.8` | `4.5` | `-120..+45` / `-90..+90` | `wide,zoom` |
| `m30t` | Matrice 30T (M30T) | No | `67` | `1` | `53` | `0` | `6.4 × 4.8` | `4.5` | `-120..+45` / `-90..+90` | `wide,zoom,ir` |
| `m3d` | Matrice 3D (Dock 2) | **Yes** | `91` | `0` | `80` | `0` | `17.3 × 13.0` | `12.29` | `-90..+35` / `-20..+20` | `wide` |
| `m3td` | Matrice 3TD (Dock 2) | **Yes** | `91` | `1` | `81` | `0` | `9.6 × 7.2` | `6.78` | `-90..+35` / `-20..+20` | `wide,ir` |
| `m4e` | Matrice 4E (M4E) | No | `99` | `0` | `88` | `0` | `17.3 × 13.0` | `12.29` | `-90..+35` / `-25..+25` | `wide` |
| `m4t` | Matrice 4T (M4T) | No | `99` | `1` | `89` | `0` | `9.6 × 7.2` | `6.72` | `-90..+35` / `-25..+25` | `wide,zoom,ir` |
| `m4d` | Matrice 4D (Dock 3) | **Yes** | `100` | `0` | `98` | `0` | `17.3 × 13.0` | `12.29` | `-90..+35` / `-25..+25` | `wide` |
| `m4td` | Matrice 4TD (Dock 3) | **Yes** | `100` | `1` | `99` | `0` | `9.6 × 7.2` | `6.72` | `-90..+35` / `-25..+25` | `wide,zoom,ir` |
| `m350_h20` | Matrice 350 RTK + Zenmuse H20 | No | `89` | `0` | `42` | `0` | `6.17 × 4.55` | `4.5` | `-120..+30` / `-320..+320` | `wide,zoom` |
| `m350_h20t` | Matrice 350 RTK + Zenmuse H20T | No | `89` | `0` | `43` | `0` | `6.17 × 4.55` | `4.5` | `-120..+30` / `-320..+320` | `wide,zoom,ir` |
| `m350_h30t` | Matrice 350 RTK + Zenmuse H30T | No | `89` | `0` | `83` | `0` | `9.6 × 7.2` | `6.7` | `-120..+40` / `-320..+320` | `wide,zoom,ir` |
| `m350_p1` | Matrice 350 RTK + Zenmuse P1 (35mm) | No | `89` | `0` | `50` | `0` | `35.9 × 24.0` | `35.0` | `-130..+40` / `-320..+320` | `wide` |
| `generic` | Generic Open Drone *(open fallback)* | No | `0` | `0` | `0` | `0` | `13.2 × 8.8` | `8.8` | `-90..+30` / `-180..+180` | `wide` |

> **Payload Parameter Block (`<wpml:payloadParam>`)**: `template.kml` emits `<wpml:payloadParam>` with `<wpml:payloadPositionIndex>` and `<wpml:imageFormat>` derived from `drone.camera.defaultImageFormat` (e.g., `wide`, `wide,zoom`, `wide,zoom,ir`). On parse, OpenWayline accepts both modern tokens (`wide`, `zoom`, `ir`) and legacy WPML tokens (`visable`). Under strict DJI hardware compliance (`strictTemplate: true`), `generic` (`0/0/0`) is flagged as a non-DJI pairing so operators remember to select an actual target airframe before flight.

---

## 4. Mission Modes, Template Mapping & `djiStrictMode`

OpenWayline presents **7 ergonomic mission modes (9 planners)** that compile into deterministic `waylines.wpml` flight plans. Each mode supports two export profiles:

- **Default (Lossless Round-Trip)**: Emits standard WPML elements AND embeds canonical OpenWayline JSON source parameters inside an OGC KML 2.2 `<ExtendedData><Data name="openwayline:mission">` block in `template.kml` for 100% lossless re-import.
- **Strict DJI Export (`djiStrictMode: true`)**: Strips `<ExtendedData>`, emits only official Pilot 2 / Dock 2 / Dock 3 `<wpml:templateType>` values (`waypoint`, `mapping2d`, `mapping3d`, `mappingStrip`), and omits non-standard template tags for maximum flight-controller acceptance.

| UI Mode | `MissionType` | `template.kml` (`default`) | `template.kml` (`djiStrictMode: true`) | Compiled `waylines.wpml` Output |
| :--- | :--- | :--- | :--- | :--- |
| **1. Waypoint** | `waypoint` | `waypoint` | `waypoint` | 1 executable `<Folder>` (`waylineId=0`) with ordered waypoints & action groups |
| **2. Area 2D** | `mapping2d` | `mapping2d` | `mapping2d` | 1 executable `<Folder>` with boustrophedon sweep legs + continuous `multipleDistance` / `multipleTiming` capture (or discrete `takePhoto` when `hoverAtWaypoints` is enabled) |
| **2. Area 3D Oblique** | `mapping3d` | `mapping3d` | `mapping3d` | 1–5 executable `<Folder>` passes (1 nadir + 4 orthogonal oblique legs) with gimbal pitch & continuous or discrete capture |
| **3. Corridor Strip** | `mappingStrip` | `mappingStrip` | `mappingStrip` | 1+ executable `<Folder>` segments clipped by `cuttingDistance`, sweeping buffered corridor legs with continuous `multipleDistance` / `multipleTiming` or hover-stop `takePhoto` |
| **4. Facade / Slope** | `facade` | `mapping2d` + `<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>` | `mapping2d` + `<wpml:facadeWaylineEnable>1</wpml:facadeWaylineEnable>` | 1 executable `<Folder>` sweeping vertical or horizontal wall strips with camera aimed perpendicular to the facade |
| **5. Solid Orbit (Prism)** | `mappingPrism` | `mappingPrism` + `<ExtendedData>` | `waypoint` (no `<ExtendedData>`) | 1 executable `<Folder>` orbiting prism perimeter layer-by-layer + optional top nadir cap |
| **5. Solid Orbit (Cylinder)** | `mappingCylinder` | `mappingCylinder` + `<ExtendedData>` | `waypoint` (no `<ExtendedData>`) | 1 executable `<Folder>` orbiting circular rings facing center + optional top nadir cap |
| **6. Surface Inspect** | `surfaceInspect` | `waypoint` + `<ExtendedData>` | `waypoint` (no `<ExtendedData>`) | 1 universal WPML `waypoint` `<Folder>` with normal-oriented viewpoints; defaults to `useOrientedShoot: false` (universal `gimbalRotate` + `takePhoto` requiring zero reference image files) with optional `orientedShoot` toggle |
| **7. AI Patrol** | `targetDetection` | `targetDetection` + `<ExtendedData>` | `waypoint` (no `<ExtendedData>`) | 1 executable `<Folder>` covering patrol route/area with hover and scan/capture actions |

---

## 5. 5-Mode Altitude Datum Matrix & 15-Arcminute NGA EGM96 Geoid

OpenWayline embeds the official **15-arcminute (`0.25° × 0.25°`, `721 × 1440`) public-domain U.S. NGA / NASA EGM96 geoid grid** (`us_nga_egm96_15.tif`, distributed via OSGeo PROJ-data, U.S. Federal Government work in the Public Domain under `17 U.S.C. § 105`), quantized to `0.02 m`, 2D-predicted, ZigZag-varint encoded, and DEFLATE-compressed (~468 KB) with Catmull-Rom bicubic interpolation (**`0.0058 m` global RMS**, `0.01 m` max vs. the full NGA 15' grid).

| `HeightMode` | `template.kml` `<wpml:heightMode>` | `waylines.wpml` `<wpml:executeHeightMode>` | Execution Height Formula (`executeHeight`) |
| :--- | :--- | :--- | :--- |
| **`relativeToStartPoint`** | `relativeToStartPoint` | `relativeToStartPoint` | $h_{\text{exec}} = h_{\text{rel}}$ (meters above takeoff elevation) |
| **`EGM96`** | `EGM96` | `WGS84` | $h_{\text{exec}} = H_{\text{EGM96}} + N_{\text{EGM96}}(\text{lon}, \text{lat})$ |
| **`WGS84`** | `WGS84` | `WGS84` | $h_{\text{exec}} = h_{\text{WGS84}}$ (ellipsoid height directly) |
| **`aboveGroundLevel`** | `aboveGroundLevel` | `WGS84` *(when DEM loaded)* or `relativeToStartPoint` | $h_{\text{exec}} = H_{\text{DEM}}(\text{lon}, \text{lat}) + h_{\text{AGL}} + N_{\text{EGM96}}(\text{lon}, \text{lat})$ (with full-leg terrain densification) |
| **`realTimeFollowSurface`** | `realTimeFollowSurface` | `realTimeFollowSurface` *(with `<wpml:realtimeFollowSurfaceEnable>1</wpml:realtimeFollowSurfaceEnable>`)* | $h_{\text{exec}} = h_{\text{AGL\_target}}$ (onboard terrain sensor maintains clearance in real time) |

---

## 6. Executable Wayline Schema & Real-Hardware Kinematic Invariants (`waylines.wpml`)

### 6.1 Strict Flight-Controller Invariants Enforced on Compile

Before emitting `waylines.wpml`, `compileMissionToKmz()` deterministically enforces the kinematic constraints required by DJI Pilot 2, Dock 2, and Dock 3 firmware so exported routes are never rejected on import or takeoff:

1. **Minimum Consecutive Waypoint Spacing (`>= 0.6 m` 3D)**: Consecutive waypoints closer than `0.6 m` in 3D space are deduplicated while merging actions and remapping contiguous waypoint/trigger indices (`0..N-1`).
2. **First & Last Waypoint Stop Turn**: Waypoint `0` and waypoint `N - 1` of every executable wayline always emit a stop turn mode (`toPointAndStopWithDiscontinuityCurvature`) with `<wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>`.
3. **Pairwise Curved Damping Invariant**: For any adjacent curved waypoints `(i, i + 1)` using `coordinateTurn` or `toPointAndPassWithContinuityCurvature`, the compiler guarantees `dampingDist[i] + dampingDist[i + 1] < segmentLength3D(i, i + 1)` (shrinking proportionally if necessary).
4. **Hardware Speed Envelope**: Every `<wpml:waypointSpeed>` and `<wpml:autoFlightSpeed>` is clamped within `[1, drone.flight.maxHorizontalSpeedMs]` (`m/s`).
5. **Risk Flag & Finite Numerics**: Every `<Placemark>` emits `<wpml:isRisky>0</wpml:isRisky>`, and all numeric tags are validated finite (zero `NaN` or `Infinity` tokens).

### 6.2 `<Folder>` & `<Placemark>` Elements

| XML Element | Type / Enum | Description |
| :--- | :--- | :--- |
| `<wpml:templateId>` | `integer` | Links back to source template folder (`0`, `1`, ...) |
| `<wpml:executeHeightMode>` | `WGS84` \| `relativeToStartPoint` \| `realTimeFollowSurface` | Execution altitude datum for all `<wpml:executeHeight>` values |
| `<wpml:waylineId>` | `integer` | Sequential executable route index (`0`, `1`, ...) |
| `<wpml:distance>` / `<wpml:duration>` | `number` (`m` / `s`) | Compiled 3D route length and estimated flight duration |
| `<wpml:autoFlightSpeed>` | `number` (`m/s`) | Default cruise speed along this wayline |
| `<Point><coordinates>` | `"lon,lat"` | Strict OGC KML order: `longitude,latitude` (WGS84 decimal degrees) |
| `<wpml:index>` | `integer` | Contiguous zero-based waypoint index (`0..N-1`) |
| `<wpml:executeHeight>` | `number` (`m`) | Compiled altitude in the folder's `executeHeightMode` |
| `<wpml:waypointSpeed>` | `number` (`m/s`) | Segment speed departing this waypoint (`[1, maxHorizontalSpeedMs]`) |
| `<wpml:waypointHeadingParam>` | Complex | `waypointHeadingMode` (`followWayline` \| `manually` \| `fixed` \| `smoothTransition` \| `towardPOI`), `waypointHeadingAngle` (`-180..180`), `waypointHeadingPathMode`, optional `waypointPoiPoint` (`"lat,lon,alt"`) |
| `<wpml:waypointTurnParam>` | Complex | `waypointTurnMode` (`coordinateTurn` \| `toPointAndStopWithDiscontinuityCurvature` \| `toPointAndStopWithContinuityCurvature` \| `toPointAndPassWithContinuityCurvature`), `waypointTurnDampingDist` (`m`) |
| `<wpml:useStraightLine>` | `0` \| `1` | `1` enforces linear interpolation between waypoints; `0` allows curved transition |
| `<wpml:isRisky>` | `0` \| `1` | WPML 1.0.6 waypoint risk flag (emitted as `0`) |
| `<wpml:waypointGimbalHeadingParam>` | Complex (optional) | `waypointGimbalPitchAngle`, `waypointGimbalYawAngle` |
| `<wpml:actionGroup>` | Complex (`0..M`) | Contiguously numbered (`actionGroupId = 0..M-1`) action sequences |

---

## 7. Action Groups, Continuous Triggers & Actuator Functions

Each `<wpml:actionGroup>` declares contiguous `<wpml:actionGroupId>`, inclusive `<wpml:actionGroupStartIndex>` / `<wpml:actionGroupEndIndex>`, `<wpml:actionGroupMode>sequence</wpml:actionGroupMode>`, and `<wpml:actionTrigger>`:

| `<wpml:actionTriggerType>` | `<wpml:actionTriggerParam>` | Span Constraint | Usage |
| :--- | :--- | :--- | :--- |
| `reachPoint` | Omitted | `startIndex === endIndex` | Discrete actions executed upon reaching a waypoint |
| `betweenAdjacentPoints` | Omitted | `endIndex === startIndex + 1` | Smooth interpolation between adjacent waypoints (e.g., `gimbalEvenlyRotate`) |
| `multipleDistance` | Positive meters (`m`) | `0 <= startIndex < endIndex < N` | Continuous equal-distance shutter capture along Area 2D/3D and Corridor Strip legs |
| `multipleTiming` | Positive seconds (`s`) | `0 <= startIndex < endIndex < N` | Continuous equal-time shutter capture along Area 2D/3D and Corridor Strip legs |
| `manual` | Omitted | `0 <= startIndex <= endIndex < N` | Operator-triggered action group |

### Supported `<wpml:actionActuatorFunc>` Table

| `actionActuatorFunc` | Key `<wpml:actionActuatorFuncParam>` Child Elements | Purpose |
| :--- | :--- | :--- |
| `takePhoto` | `payloadPositionIndex`, `fileSuffix`, `payloadLensIndex`, `useGlobalPayloadLensIndex` | Capture still image (single or under `multipleDistance` / `multipleTiming`) |
| `orientedShoot` | `gimbalPitchRotateAngle`, `gimbalYawRotateAngle`, `focusX`, `focusY`, `focusRegionWidth`, `focusRegionHeight`, `focalLength`, `aircraftHeading`, `accurateFrameValid`, `targetAngle`, `actionUUID` (RFC 4122 UUID v4), `imageWidth`, `imageHeight`, `AFPos`, `gimbalPort`, `orientedCameraType`, `orientedFilePath`, `orientedFileMD5`, `orientedFileSize`, `orientedPhotoMode`, `payloadPositionIndex` | Precision angle-locked inspection capture |
| `gimbalRotate` | `gimbalHeadingYawBase`, `gimbalRotateMode`, `gimbalPitchRotateEnable`, `gimbalPitchRotateAngle`, `gimbalRollRotateEnable`, `gimbalRollRotateAngle`, `gimbalYawRotateEnable`, `gimbalYawRotateAngle`, `gimbalRotateTimeEnable`, `gimbalRotateTime`, `payloadPositionIndex` | Command gimbal orientation |
| `gimbalEvenlyRotate` | `gimbalPitchRotateAngle`, `gimbalRollRotateAngle`, `payloadPositionIndex` | Smoothly interpolate gimbal pitch between adjacent waypoints |
| `zoom` | `focalLength` (`mm`), `isUseFocalFactor` (`0` \| `1`), `payloadPositionIndex` | Adjust camera focal length or zoom factor |
| `startRecord` / `stopRecord` | `payloadPositionIndex`, `fileSuffix`, `payloadLensIndex`, `useGlobalPayloadLensIndex` | Start or stop video recording |
| `hover` | `hoverTime` (`s`, positive float) | Hover stationary at waypoint |
| `rotateYaw` | `aircraftHeading` (`-180..180°`), `aircraftPathMode` (`clockwise` \| `counterClockwise`) | Rotate aircraft yaw in place |
| `panoShot` | `payloadPositionIndex`, `panoShotSubMode` (`panoShot_360` \| `panoShot_180` \| `panoShot_3x3`), `payloadLensIndex`, `useGlobalPayloadLensIndex` | Capture automated panorama sequence |
| `recordPointCloud` | `payloadPositionIndex`, `recordPointCloudOperate` (`startRecord` \| `pauseRecord` \| `resumeRecord` \| `stopRecord`) | Control LiDAR point cloud recording |
| `customDirName` | `payloadPositionIndex`, `directoryName` | Set media folder name on aircraft storage |

---

## 8. 18+1-Rule Real-Hardware Compliance Linter (`validateDjiWpmlCompliance`)

`@open-wayline/core` ships an independent archive linter `validateDjiWpmlCompliance(kmzBytes, { strictTemplate? })` that inspects raw `.kmz` ZIP/XML bytes (completely independent of the compiler) against **18 core hardware rules** plus **1 strict template rule** (`19` total when `strictTemplate: true`), returning `{ compliant, score, checkedRules, passedRules, issues }`:

| # | `DjiComplianceRuleId` | What It Audits |
| :---: | :--- | :--- |
| 1 | `ARCHIVE_XML_NAMESPACE` | Valid ZIP with `wpmz/template.kml` & `wpmz/waylines.wpml`, strict W3C XML 1.0 well-formedness (zero illegal C0 control bytes / `U+FFFE` / `U+FFFF` so native C `libexpat` parsers never fail), and exact KML 2.2 + WPML 1.0.6 namespaces |
| 2 | `DRONE_PAYLOAD_PAIRING` | Valid `(droneEnumValue, droneSubEnumValue, payloadEnumValue)` pairing (and non-generic DJI hardware pairing under strict mode) |
| 3 | `MISSION_CONFIG_BOUNDS` | Valid `flyToWaylineMode`, `finishAction`, `exitOnRCLost`, `executeRCLostAction`, `takeOffSecurityHeight` (`1.2..1500 m`), `globalTransitionalSpeed` (`1..15 m/s`), `globalRTHHeight` (`20..1500 m`) |
| 4 | `CONTIGUOUS_WAYPOINT_INDEX` | Every `<Folder>` in `waylines.wpml` has sequential zero-based `<wpml:index>` (`0..N-1`) and valid WGS84 coordinates |
| 5 | `MIN_WAYPOINT_SPACING` | No two consecutive waypoints are closer than `0.6 m` in 3D space |
| 6 | `WAYPOINT_SPEED_BOUNDS` | Every `waypointSpeed` and `autoFlightSpeed` sits within `[1, drone.flight.maxHorizontalSpeedMs]` |
| 7 | `FIRST_LAST_STOP_TURN` | First (`0`) and last (`N-1`) waypoints use a stop turn mode with `waypointTurnDampingDist = 0` |
| 8 | `TURN_DAMPING_INVARIANT` | Pairwise `dampingDist[i] + dampingDist[i + 1] < segmentLength3D` for curved turn transitions |
| 9 | `TOWARD_POI_VALID` | Any `towardPOI` heading mode provides a valid `lat,lon,alt` `<wpml:waypointPoiPoint>` |
| 10 | `EXECUTE_HEIGHT_MODE` | Valid `<wpml:executeHeightMode>` (`WGS84`, `relativeToStartPoint`, or `realTimeFollowSurface`) and finite `<wpml:executeHeight>` |
| 11 | `CONTIGUOUS_ACTION_GROUP_ID` | Action groups within each wayline have contiguous zero-based `<wpml:actionGroupId>` (`0..M-1`) |
| 12 | `ACTION_GROUP_INDEX_BOUNDS` | Every `actionGroup` satisfies `0 <= startIndex <= endIndex < waypointCount` |
| 13 | `CONTINUOUS_TRIGGER_PARAM` | `multipleDistance` and `multipleTiming` triggers have `startIndex < endIndex` and a positive finite `<wpml:actionTriggerParam>` |
| 14 | `BETWEEN_POINTS_SPAN` | `betweenAdjacentPoints` triggers satisfy `endIndex === startIndex + 1` |
| 15 | `GIMBAL_ANGLE_BOUNDS` | Waypoint and `gimbalRotate` pitch/yaw commands stay within the target payload's mechanical limits |
| 16 | `ZOOM_FOCAL_LENGTH_BOUNDS` | `zoom` `focalLength` stays within the payload's optical/hybrid focal range |
| 17 | `ORIENTED_SHOOT_MD5` | `orientedShoot` actions include valid RFC 4122 `actionUUID` and valid 32-hex MD5 when reference media is declared |
| 18 | `FINITE_NUMERIC_VALUES` | Zero `NaN` or `±Infinity` tokens in numeric/coordinate XML leaf tags (exempting free-text string tags such as `<name>`, `<wpml:author>`, `<wpml:fileSuffix>`, and `<wpml:directoryName>` so mission names like `"Bridge to Infinity"` pass `100/100`) |
| 19* | `STRICT_TEMPLATE_SCHEMA` *(strictTemplate)* | `template.kml` uses only official `<wpml:templateType>` values (`waypoint`, `mapping2d`, `mapping3d`, `mappingStrip`) and contains zero `<ExtendedData>` |

---

## 9. Verification & Round-Trip Acceptance Criteria

Every mission type supported by `@open-wayline/core` is verified against the following contract tests:

1. **288-Combo Hardware Matrix**: All 16 DJI aircraft/payload profiles × all 9 mission modes × default & `djiStrictMode` compile with `validateDjiWpmlCompliance(..., { strictTemplate: true })` scoring **100/100 (19/19 rules)**.
2. **Valid ZIP & Security Guards**: `.kmz` extraction uses streaming `fflate.Unzip` enforcing compressed (`25 MiB`), uncompressed (`32 MiB`), entry-count (`<= 256`), zip-bomb ratio, path-traversal, W3C XML 1.0 C0 character sanitization, and recursive `__proto__`/`constructor`/`prototype` stripping + structural schema validation on `<ExtendedData>` JSON (falling back gracefully to WPML 1.0.6 XML reconstruction if malformed).
3. **Lossless Normal & Strict Round-Trip**:
   - Default `.kmz` round-trip (`parseKmzToMission(compileMissionToKmz(mission).kmzBytes)`) reconstructs mission type, aircraft/payload profile, height mode, coordinates, template parameters, continuous triggers, and waypoint action sequences without data loss.
   - Strict `.kmz` round-trip (`djiStrictMode: true`, zero `<ExtendedData>`) preserves active `<wpml:globalShootHeight>` / `<wpml:surfaceRelativeHeight>` / `<wpml:globalHeight>` survey altitudes, multi-Folder `waylines.wpml` `passIndex` segments and continuous `multipleDistance`/`multipleTiming` triggers, `wpml:gimbal{Pitch,Yaw,Roll}RotateEnable` flags, and reconstructs `facade` ENU scan parameters (`side`, `scanPattern`, `bottomHeightM`, `topHeightM`, `inclinationDeg`, `standoffDistanceM`, `extendEndsM`, `hoverAtWaypoints`) directly from compiled waypoint geometry.
4. **External & Mountain-AGL KMZ Tolerance**: `parseKmzToMission` cleanly parses third-party WPML 1.0.6 `.kmz` files without `<ExtendedData>`, preserving baked 3D `WGS84` trajectories on `aboveGroundLevel` mountain missions when no DEM raster is attached—avoiding double-geoid, double-ground, or sea-level flattening errors.
5. **Zero-Waypoint Blocking Guard (`EMPTY_WAYLINE`)**: Unflyable `0`-waypoint missions fail `validateMissionSafety` (`EMPTY_WAYLINE` under `BATTERY_ENDURANCE`), fail `validateDjiWpmlCompliance` (`CONTIGUOUS_WAYPOINT_INDEX`), disable UI `.kmz` export buttons, reject SDK `exportKmz` RPCs, and return `400 EMPTY_WAYLINE` on `GET /api/missions/:id/kmz`.
