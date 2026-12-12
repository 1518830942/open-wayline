# Changelog

All notable changes to **OpenWayline** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.1.0] - 2026-12-12

**DJI Real-Hardware & Dock WPML 1.0.6 Precision** release upgrading geoid accuracy, aircraft/payload coverage, flight-controller kinematic invariants, continuous capture triggers, strict export mode, and an independent 18+1-rule hardware compliance linter across all 5 workspaces.

### Added
- **18+1-Rule Real-Hardware WPML Compliance Linter (`@open-wayline/core`, `@open-wayline/worker`)**: Added `validateDjiWpmlCompliance(kmzBytes, { strictTemplate? })` independently auditing compiled `.kmz` archives across 18 core DJI Pilot 2 / Dock 2 / Dock 3 rules (`ARCHIVE_XML_NAMESPACE`, `DRONE_PAYLOAD_PAIRING`, `MISSION_CONFIG_BOUNDS`, `CONTIGUOUS_WAYPOINT_INDEX`, `MIN_WAYPOINT_SPACING`, `WAYPOINT_SPEED_BOUNDS`, `FIRST_LAST_STOP_TURN`, `TURN_DAMPING_INVARIANT`, `TOWARD_POI_VALID`, `EXECUTE_HEIGHT_MODE`, `CONTIGUOUS_ACTION_GROUP_ID`, `ACTION_GROUP_INDEX_BOUNDS`, `CONTINUOUS_TRIGGER_PARAM`, `BETWEEN_POINTS_SPAN`, `GIMBAL_ANGLE_BOUNDS`, `ZOOM_FOCAL_LENGTH_BOUNDS`, `ORIENTED_SHOOT_MD5`, `FINITE_NUMERIC_VALUES`) plus `STRICT_TEMPLATE_SCHEMA` (`19` rules total in strict mode). Verified **288/288** hardware matrix combinations (16 DJI aircraft × 9 mission modes × default/strict).
- **Strict DJI Export Mode (`djiStrictMode`)**: Available across `compileMissionToKmz`, `@open-wayline/sdk` `exportKmz({ djiStrictMode: true })`, `@open-wayline/server` (`GET /api/missions/:id/kmz?djiStrict=true` emitting `X-OpenWayline-Dji-Compliant` & `X-OpenWayline-Dji-Score` headers, `POST /api/kmz/validate?strictTemplate=true`), `apps/web` KMZ Inspector modal toggle & live EN/中文 compliance panel, and `examples/embed-host.html` (`Export Strict DJI .kmz`). Strips `<ExtendedData>` and maps extended templates cleanly to official WPML 1.0.6 `<wpml:templateType>` schemas.
- **Expanded 17-Profile Aircraft & Dock Catalog (`@open-wayline/core`, `@open-wayline/web`)**: Added **Mavic 3 Multispectral (`m3m`: `77/2, 68`)**, **Matrice 350 RTK + Zenmuse H20T (`m350_h20t`: `89/0, 43`)**, and **Matrice 350 RTK + Zenmuse H30T (`m350_h30t`: `89/0, 83`)**; corrected **Mavic 3 Thermal Advanced (`m3ta`)** `payloadEnumValue` to `129`; added `isDockAircraft` Dock 2 / Dock 3 flagging (rendered with `Dock` / `机场` badge in UI) and per-payload `defaultImageFormat` (`<wpml:payloadParam>`).
- **Continuous Capture Trigger Controls (`@open-wayline/core`, `@open-wayline/web`, `@open-wayline/server`)**: Added `multipleDistance` (equal distance) and `multipleTiming` (equal time) `<wpml:actionTriggerParam>` capture triggers plus `Hover & Stop at Waypoints` (`hoverAtWaypoints`) toggles for Area 2D/3D and Corridor Strip missions, persisted via `Mission.actionTriggers`.

### Changed & Improved
- **15-Arcminute (`0.25°`) Public-Domain U.S. NGA EGM96 Geoid Grid (`@open-wayline/core`)**: Upgraded embedded geoid undulation model from 1°×1° to the official **15-arcminute (`721 × 1440`) U.S. NGA / NASA EGM96 grid** (`us_nga_egm96_15.tif`, Public Domain `17 U.S.C. § 105`, ~468 KB DEFLATE, Catmull-Rom bicubic interpolation) reducing global RMS error from `~0.35 m` to **`0.0058 m`** (`0.01 m` max).
- **Strict Real-Hardware Kinematic & XML Compiler Invariants (`@open-wayline/core`)**: Enforced `>= 0.6 m` 3D consecutive waypoint deduplication (preserving actions & remapping trigger spans), stop turn mode with `waypointTurnDampingDist = 0` on first/last waypoints, pairwise curved damping `< segmentLength3D`, speed clamping to `[1, maxHorizontalSpeedMs]`, `<wpml:isRisky>0</wpml:isRisky>` on every executable `Placemark`, `<wpml:payloadParam>` emission, official `mapping2d + facadeWaylineEnable=1` for `facade`, `useFocalFactor` on `zoom`, and universal `gimbalRotate` + `takePhoto` defaults on `surfaceInspect` (`useOrientedShoot: false`, zero external reference images required).
- **SDK, Server & OpenAPI 3.1 Alignment**: Synchronized all 5 workspaces, `package-lock.json`, `apps/server/openapi.yaml`, and `/api/health` to `1.1.0`; added `ExportKmzOptions`, `BridgeDjiComplianceReport`, and `BridgeDjiComplianceIssue` exports to `@open-wayline/sdk`.

---

## [1.0.0] - 2026-12-12

Production-ready GitHub release of **OpenWayline** (`v1.0.0`) following full adversarial security, protocol, accuracy, UX, and real-browser performance hardening.

### Security & Robustness
- **Streaming KMZ Parser Hardening (`@open-wayline/core`)**: Replaced unbounded archive extraction with streaming `fflate.Unzip` enforcing strict compressed (`25 MiB`), uncompressed (`32 MiB`), entry count (`<= 256`), and decompression-ratio (`<= 200×` above `1 MiB`) zip-bomb caps, rejecting path traversal (`..`, leading `/` or `\`, drive paths), running `XMLValidator.validate()` on both `template.kml` and `waylines.wpml`, and guarding Unix millisecond timestamps against `RangeError`.
- **GeoTIFF Allocation & Bounds Safety (`@open-wayline/core`)**: Enforced `MAX_GEOTIFF_PIXELS` (`64,000,000`) and buffer-size verification before allocation, strict DataView bounds checking, negative `ModelPixelScale` row/column normalization, tag `42113` (`GDAL_NODATA`) round-trip preservation, and safe single-pixel / zero-span sampling.
- **Iframe Bridge Hardening (`@open-wayline/sdk`, `@open-wayline/web`)**: Enforced strict `parentOrigin` allowlisting, blocked `javascript:` and wildcard/opaque origins even with explicit `targetOrigin`, guarded malformed `postMessage` response/event payloads against zombie promises or uncaught exceptions, and eliminated listener leaks on mount errors.
- **REST Server & S3 Adapter Hardening (`@open-wayline/server`)**: Enforced JSON body size caps (`Content-Length` pre-check + streaming limit) and field-allowlist sanitization (stripping `__proto__`/`constructor`/`prototype`), added `KeyedMutex` per-ID write/delete serialization to eliminate PUT/DELETE TOCTOU races, returned `409 Conflict` on duplicate `POST` IDs, fixed malformed `Host` header crashes and RFC 5987 / unquoted multipart parsing, validated S3 bucket names & rejected `..` key traversal, preserved endpoint base paths, unescaped XML entities, and added `NextContinuationToken` pagination.

### Geodesy, WPML 1.0.6 Fidelity & Safety Accuracy
- **1°×1° Embedded NGA EGM96 Geoid Grid (`@open-wayline/core`)**: Upgraded geoid separation modeling from a coarse table to an embedded 1°×1° public-domain U.S. NGA EGM96 grid (`181×360`, ~43 KB DEFLATE) with Catmull-Rom bicubic interpolation (~0.35 m global RMS) and `NaN`/`Infinity` input guards.
- **Full-Leg DEM Terrain Clearance & Exact 3D NFZ Validation (`@open-wayline/core`)**: Decoupled safety DEM scanning from the 300-point elevation chart downsample so every flight leg is checked against loaded terrain; added exact 2D segment-polygon intersection intervals before 3D altitude overlap testing; added `gimbalYawDeg` envelope checks and `useGsd` shutter-blur altitude resolution.
- **Planner & External WPML 1.0.6 Fixes (`@open-wayline/core`)**: Fixed `facade` `inclinationDeg` sign so overhangs push outward while backward tilts follow the wall; fixed external DJI `.kmz` altitude datum parsing (zero double-geoid/double-ground shift); added `MIN_CUTTING_DISTANCE_M` (`20 m`) and `MAX_PLANNED_WAYPOINTS` (`10,000`) caps; emitted RFC 4122 UUIDs on `orientedShoot`, `betweenAdjacentPoints` on `gimbalEvenlyRotate`, and full concave-polygon interval pairing; fixed high-altitude takeoff climb duration calculation and prism clockwise orientation.

### Performance & Interactive UX
- **60fps DEM + AGL Slider Responsiveness (`@open-wayline/web`, `@open-wayline/worker`)**: Fixed reactive proxy `DataCloneError` so 100% of planning tasks execute in the Dedicated Web Worker; added microtask burst coalescing (50-call burst posts 1 worker message) and automatic in-thread replay on `worker.onerror`; moved Cesium `removeAll()` before `suspendEvents()` to prevent stale entity retention across mode switches; added incremental selection updates and SVG badge memoization (`57.6–60.0 FPS`, `0` Long Tasks on an 839-WP DEM+AGL mission).
- **O(N) Safety Validation & Capped KMZ Inspector**: Replaced O(N²) profile lookups with `Map` indexing (`validateMissionSafety` @ 4,000 WPs in `~1.5 ms`); capped KMZ XML Inspector syntax-highlighted DOM preview (`1,222` spans, `0` Long Tasks on `~1.7 MB` XML) with a `Show Full Raw` toggle and intact full Copy/Download.
- **3D Editing, Keyboard & i18n Polish (`@open-wayline/web`)**: Upgraded ENU 3D Gizmo picking to `scene.drillPick(pos, 10)` so drag handles always win over crossing waylines/buildings; added live rubber-band drawing + double-click polygon completion, unified MSL elevation profile curves, FPV `flyToMission` cancellation, inline waypoint action parameter editors, Undo/Redo (`Cmd/Ctrl+Z`), `Escape`/`Delete` shortcuts, `step="any"` numeric inputs (zero false `:invalid` states), localized error toasts on corrupt files, opaque Light Clean 3D buildings, auto-probing local server sync, and 100% 中文 UI parity (0 English leaks across panels, turn modes, and all 6 safety domains).

### Governance, CI & Documentation
- Added `.github/workflows/ci.yml` (Node 20 & 22 matrix + automated clean-room, binary, SPDX license, and doc-link audit), `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/{bug_report,feature_request}.yml`, `.github/PULL_REQUEST_TEMPLATE.md`, and `.editorconfig`.
- Synchronized all 5 workspaces, `package-lock.json`, `apps/server/openapi.yaml`, and `/api/health` to `1.0.0`.
- Added 3 verified `1440×900` showcase screenshots in `docs/images/` and updated `README.md`, `docs/architecture.md`, `SECURITY.md`, and `THIRD_PARTY_NOTICES.md`.

---

## [0.1.0] - 2026-12-12

Initial clean-room open-source release of **OpenWayline** under the MIT License.

### Added

#### Core Engine (`@open-wayline/core`)
- **14 Public Aircraft & Payload Profiles**: Matrice 30, Matrice 30T, Mavic 3E, Mavic 3T, Mavic 3TA, Matrice 3D, Matrice 3TD, Matrice 4E, Matrice 4T, Matrice 4D, Matrice 4TD, Matrice 350 RTK (H20 & P1), plus a vendor-neutral Generic Open Drone profile.
- **Geodesy, EGM96 & GeoTIFF DEM/DSM Engine**: WGS84 ↔ ECEF ↔ local ENU tangent transforms, Haversine & Vincenty distances, polygon area/centroid/winding/buffering, embedded EGM96 geoid undulation interpolation, pure-JS GeoTIFF DEM/DSM decoding (`geotiff` + Float32/Int16 raw TIFF fallback), 5-mode altitude datum converter (`relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, `realTimeFollowSurface`), and terrain-following waypoint densification.
- **7 Mission Modes / 9 Planners**: `waypoint`, `mapping2d`, `mapping3d` (5-way oblique), `mappingStrip` (corridor buffer + `cuttingDistance` segmentation), `facade` (vertical/inclined wall scan), `mappingPrism` & `mappingCylinder` (layered 3D orbit + roof scan), `surfaceInspect` (building/surface-normal envelope compiling to universal WPML `waypoint` with `orientedShoot`), and `targetDetection` (AI patrol).
- **Bidirectional WPML 1.0.6 `.kmz` Compiler & Parser**: Compiles missions to standard DEFLATE `.kmz` archives containing `wpmz/template.kml` and `wpmz/waylines.wpml` (`xmlns="http://www.opengis.net/kml/2.2"`, `xmlns:wpml="http://www.dji.com/wpmz/1.0.6"`), and round-trip parses both OpenWayline and external third-party `.kmz` files.
- **Optical Camera FOV Frustum Math & Flight Statistics**: Pure geometric 3D camera frustum & ground footprint calculation, GSD/altitude solvers, distance/duration/photo/battery estimation, and elevation profile sampling.
- **6-Domain Pre-Flight Safety Validator**: Deterministic checks for `ALTITUDE_LIMIT`, `TERRAIN_CLEARANCE`, `SHUTTER_MOTION_BLUR`, `GIMBAL_LIMIT`, `NFZ_CONFLICT`, and `BATTERY_ENDURANCE`.

#### Web Worker Runtime (`@open-wayline/worker`)
- Dedicated Web Worker wrapper around `@open-wayline/core` with `WaylineWorkerClient`, Latest-Wins cancellation for stale requests, Transferable `ArrayBuffer` transfers for `.kmz` and GeoTIFF payloads, and transparent synchronous fallback in Node.js and test environments.

#### Embeddable SDK (`@open-wayline/sdk` & `examples/embed-host.html`)
- Zero-dependency ESM and UMD (`window.OpenWayline`) host SDK (`OpenWaylineEditor`) and child bridge helper (`attachChildBridge`) over an origin-verified `iframe` `postMessage` protocol (`BRIDGE_CHANNEL = 'open-wayline-bridge'`, `BRIDGE_PROTOCOL_VERSION = '1.0.0'`).
- Full host RPC command set (`ping`, `loadMission`, `getMission`, `importKmz`, `exportKmz`, `setTheme`, `setLocale`, `setBasemap`, `load3DTiles`, `setNoFlyZones`) and lifecycle events (`ready`, `missionChange`, `saveRequest`, `validationChange`, `error`).
- Standalone vanilla HTML integration demo in `examples/embed-host.html`.

#### 3D Web Workbench (`@open-wayline/web`)
- Vue 3 + TypeScript + CesiumJS (Apache-2.0) 3D workbench running zero-backend in the browser with Cesium Ion explicitly disabled (zero 401 errors) and static Cesium assets bundled cleanly for both dev and production builds.
- Multi-basemap switcher (Offline Procedural Tactical Grid, Carto Dark Matter, Carto Positron Light, OpenStreetMap, Esri World Imagery, custom XYZ/TMS URL).
- Built-in procedural **Demo 3D Architectural Campus**, external OGC 3D Tiles (`tileset.json`) loader, local `.glb`/`.gltf` loader, and drag-and-drop GeoTIFF DEM/DSM loader.
- Procedural **ENU 3D Manipulation Gizmo**, live **Optical Camera FOV Frustum**, **FPV Virtual Drone View**, and animated **3D Flight Playback** with live telemetry HUD.
- Collapsible **Safety Diagnostics Strip**, interactive **SVG Elevation Profile Chart**, 3D **No-Fly Zone (NFZ) Manager**, **Dual-File KMZ Inspector Modal**, IndexedDB local multi-mission persistence, optional REST server sync, **Dark Tactical** & **Light Clean** themes, **English / 中文** localization, and desktop + mobile responsive layouts.

#### Optional Lightweight Server (`@open-wayline/server`)
- Zero-external-DB Node.js TypeScript HTTP server (`http://localhost:3100/api`) with local JSON/file persistence under `.openwayline-data/`, pluggable `StorageAdapter` interface, and an AWS SigV4 S3-compatible presigned URL adapter.
- Endpoints for health, OpenAPI 3.1 YAML, Mission CRUD & `.kmz` download, stateless `.kmz` validation & parsing (raw binary, multipart, or JSON), NFZ management, and 3D model catalog metadata (`apps/server/openapi.yaml`).

#### Documentation & Clean-Room Compliance
- Authored `README.md` (bilingual English + 中文), `CLEAN_ROOM_STATEMENT.md`, `THIRD_PARTY_NOTICES.md` (303 resolved third-party permissive OSS packages, zero copyleft/proprietary dependencies), `docs/architecture.md`, `docs/wpml-spec-coverage.md`, and `docs/sdk-embedding.md`.
