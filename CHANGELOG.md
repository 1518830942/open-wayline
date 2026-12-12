# Changelog

All notable changes to **OpenWayline** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.1.0] - 2026-12-12

Initial clean-room open-source release of **OpenWayline** under the MIT License.

### Added

#### Core Engine (`@open-wayline/core`)
- **14 Public Aircraft & Payload Profiles**: Matrice 30, Matrice 30T, Mavic 3E, Mavic 3T, Mavic 3TA, Matrice 3D, Matrice 3TD, Matrice 4E, Matrice 4T, Matrice 4D, Matrice 4TD, Matrice 350 RTK (H20 & P1), plus a vendor-neutral Generic Open Drone profile.
- **Geodesy, EGM96 & GeoTIFF DEM/DSM Engine**: WGS84 ↔ ECEF ↔ local ENU tangent transforms, Haversine & Vincenty distances, polygon area/centroid/winding/buffering, embedded mathematical EGM96 geoid undulation interpolation, pure-JS GeoTIFF DEM/DSM decoding (`geotiff` + Float32/Int16 raw TIFF fallback), 5-mode altitude datum converter (`relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, `realTimeFollowSurface`), and terrain-following waypoint densification.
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
