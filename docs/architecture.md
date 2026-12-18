# OpenWayline System Architecture

OpenWayline is a browser-first, clean-room 3D drone wayline editor, WPML 1.0.6 compiler, embeddable SDK, and optional validation server. Its architecture is built around three core engineering principles:

1. **Zero-Latency Browser Compute**: All mission planning, polygon sweep-line cutting, terrain elevation sampling, safety validation, and `.kmz` compilation run locally inside a Dedicated Web Worker so 3D manipulation remains at 60fps with zero network round-trips during editing.
2. **Single Source of Truth (SSOT) Core**: `@open-wayline/core` is written in pure, zero-DOM TypeScript that executes identically inside the Browser Web Worker, Node.js test runners, and the optional validation server—eliminating client/server schema drift.
3. **Dual-File WPML 1.0.6 Compilation**: Every mission compiles cleanly into a standard `.kmz` ZIP archive containing both editable high-level intent (`wpmz/template.kml`) and deterministic flight-controller execution instructions (`wpmz/waylines.wpml`).

---

## 1. Monorepo Package Topology

```text
open-wayline/
├── packages/
│   ├── core/          # @open-wayline/core   — Pure TS geodesy, 15' NGA EGM96, 17 profiles, 9 planners, WPML 1.0.6 compiler/parser, 18+1-rule DJI linter, FOV math, 6-domain safety validator
│   ├── worker/        # @open-wayline/worker — Dedicated Web Worker runtime + Latest-Wins WaylineWorkerClient (with sync Node fallback)
│   └── sdk/           # @open-wayline/sdk    — Embeddable ESM + UMD (window.OpenWayline) iframe postMessage bridge SDK
├── apps/
│   ├── web/           # @open-wayline/web    — Vue 3 + TypeScript + CesiumJS 3D Wayline Workbench (zero-backend capable)
│   └── server/        # @open-wayline/server — Optional lightweight Node.js REST & stateless KMZ validation/storage server + OpenAPI 3.1
├── examples/
│   └── embed-host.html # Standalone vanilla HTML host demonstrating SDK embedding
├── scripts/
│   └── verify-all.mjs  # 7-gate deterministic verification harness (npm run verify)
└── docs/
    ├── architecture.md
    ├── wpml-spec-coverage.md
    └── sdk-embedding.md
```

---

## 2. Layered System Architecture

```mermaid
flowchart TD
    subgraph Host["Third-Party Host Platform (Vue / React / Java / Go / Vanilla HTML)"]
        HostApp["Host Web Application"]
        SDK["@open-wayline/sdk (ESM & UMD window.OpenWayline)"]
    end

    subgraph Browser["Browser Runtime (Zero-Backend Editing Loop)"]
        subgraph MainThread["Main Thread — apps/web (Vue 3 + CesiumJS)"]
            UI["Mission Workbench UI (7 Modes, Safety Strip, Elevation Chart, KMZ Inspector)"]
            Cesium["CesiumJS 3D Viewport (Offline Canvas + Multi-Basemap + 3D Tiles + glTF + Demo Campus)"]
            Gizmo["Procedural ENU 3D Gizmo + Optical FOV Frustum + FPV Simulator + Flight Playback"]
            IDB["Browser IndexedDB (Local Multi-Mission Persistence)"]
            ChildBridge["Embedded postMessage Child Bridge (?embed=1)"]
        end

        subgraph WorkerThread["Dedicated Web Worker — @open-wayline/worker"]
            WorkerClient["WaylineWorkerClient (Burst Coalescing + Latest-Wins + Transferable ArrayBuffer)"]
            CoreEngine["@open-wayline/core (Planners + 15' EGM96/GeoTIFF + WPML Compiler + 18+1 DJI Linter + Safety)"]
        end
    end

    subgraph Server["Optional Lightweight Backend — apps/server"]
        RestAPI["REST API (/api/missions, /api/kmz/validate, /api/kmz/parse, /api/nfz, /api/models)"]
        CoreServer["@open-wayline/core (Same SSOT Compiler & Validator)"]
        Storage["Pluggable StorageAdapter (Local JSON/File Store or S3 Presigned URLs)"]
    end

    HostApp --> SDK
    SDK <-->|"Origin-Verified postMessage"| ChildBridge
    ChildBridge <--> UI
    UI <--> Cesium
    UI <--> Gizmo
    UI <--> IDB
    UI -->|"Structured Mission Payload"| WorkerClient
    WorkerClient <--> CoreEngine
    CoreEngine -->|"Compiled Waylines + Stats + Safety + KMZ Bytes"| WorkerClient
    WorkerClient --> UI
    UI -.->|"Optional Sync / Server Validation"| RestAPI
    RestAPI --> CoreServer
    RestAPI --> Storage
```

---

## 3. Dual-Phase Data Flow: Editing vs. Export & Validation

Separating interactive geometry recomputation from persistence guarantees smooth 3D editing even on modest laptops and offline field networks.

```mermaid
sequenceDiagram
    participant User as Pilot / Operator
    participant UI as Vue 3 UI + CesiumJS
    participant Worker as Web Worker (@open-wayline/core)
    participant IDB as Browser IndexedDB
    participant Server as Optional Server (@open-wayline/server)

    Note over User,Worker: Phase 1 — Interactive Editing Loop (0 HTTP Requests, 60fps UI)
    User->>UI: Drag ENU Gizmo / Edit Polygon / Adjust GSD or Overlap
    UI->>Worker: planAndCompile(mission, elevationGrid, nfzs) [reqId = N]
    Note right of Worker: Latest-Wins cancels stale reqId < N
    Worker->>Worker: Geodesy + Planner + Altitude Datum + 6-Domain Safety Check
    Worker-->>UI: CompiledWayline + FlightStats + ElevationProfile + SafetyIssues
    UI->>UI: Update 3D Route, Optical FOV Frustum, Elevation SVG & Safety Strip
    UI->>IDB: Debounced local auto-save

    Note over User,Server: Phase 2 — Export / Optional Server Validation
    User->>UI: Click Export .kmz (or Save to Server / Host SDK)
    UI->>Worker: compileMissionToKmz(mission)
    Worker-->>UI: Transferable ArrayBuffer (.kmz) + template.kml + waylines.wpml
    alt Local Browser Export
        UI->>User: Download standard or Strict DJI WPML 1.0.6 .kmz archive
    else Optional Server Sync & Stateless Verification
        UI->>Server: POST /api/kmz/validate?strictTemplate=true or PUT /api/missions/:id
        Server->>Server: Verify 6-domain safety + 19-rule DJI compliance via @open-wayline/core
        Server-->>UI: Authoritative validation + djiCompliance score + stored mission ID
    end
```

---

## 4. Core Engine Architecture (`@open-wayline/core`)

`@open-wayline/core` is organized into pure, deterministic modules with zero runtime dependency on DOM globals or Node-specific I/O:

### 4.1 Drone & Payload Catalog (17 Verified Profiles)
A declarative registry of 17 public hardware profiles (including 4 Dock 2 / Dock 3 aircraft flagged with `isDockAircraft`) and verified WPML integer identifiers (`droneEnumValue`, `droneSubEnumValue`, `payloadEnumValue`, `payloadPositionIndex`). Each profile captures:
- CMOS sensor physical width/height (`mm`), image resolution (`px`), physical focal length (`mm`), optical/hybrid zoom bounds, and default `<wpml:imageFormat>`.
- Mechanical gimbal pitch and yaw limits (`deg`), minimum shutter interval (`s`), max horizontal/ascent/descent speeds (`m/s`), and nominal hover/cruise endurance (`min`).
- Mission planners, FOV frustum math, safety guardrails, and the DJI hardware linter query the active `DroneProfile` dynamically—avoiding hardcoded per-aircraft conditionals across business logic.

### 4.2 Geodesy, 15-Arcminute NGA EGM96 & GeoTIFF Elevation Engine
- **Local ENU Tangent Projection**: Converts `(lon, lat, alt)` geodesics to local East-North-Up Cartesian meters centered at a mission reference origin so polygon offsetting, sweep-line clipping, facade planes, and 3D orbits operate in exact Euclidean geometry before projecting back to WGS84.
- **Distance, Area, Antimeridian & Polygon Math**: Great-circle Haversine/Vincenty distances, forward/reverse bearings, shortest-arc antimeridian (`±180°`) longitude unwrapping across point-in-polygon and segment-intersection queries, signed shoelace area, winding normalization, centroid extraction, and duplicate-safe miter-clamped polygon inset/outset buffering (with negative-offset double-axis inversion protection).
- **Embedded 15-Arcminute NGA EGM96 Geoid Undulation**: Embedded `0.25° × 0.25°` (`721 × 1440`) public-domain U.S. NGA / NASA EGM96 grid (`us_nga_egm96_15.tif`, 17 U.S.C. § 105, quantized to `0.02 m` and DEFLATE-compressed ~468 KB, lazy-decoded on first query) with Catmull-Rom bicubic interpolation delivering **`0.0058 m` global RMS** geoid separation (`N`, where `h_WGS84 = H_EGM96 + N`) with zero external data files required.
- **Client-Side GeoTIFF DEM/DSM Parser**: Uses `geotiff` (MIT) with a direct Float32/Int16 raw TIFF fallback to build an in-memory `ElevationGrid` supporting bilinear ground sampling at any `(lon, lat)`.
- **5-Mode Altitude Datum Conversion**: Cleanly maps between `relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, and `realTimeFollowSurface`, plus terrain-following waypoint densification when DEM data is supplied.

### 4.3 7 Mission Modes → 8 WPML Templates

```mermaid
flowchart LR
    M1["1. Waypoint"] --> T0["waypoint"]
    M2["2. Area Mapping"] --> T1["mapping2d (Ortho / Smart Oblique)"]
    M2 --> T2["mapping3d (5-Way Oblique)"]
    M3["3. Corridor Strip"] --> T3["mappingStrip"]
    M4["4. Facade Scan"] --> T4["facade"]
    M5["5. Solid Orbit"] --> T5["mappingPrism"]
    M5 --> T6["mappingCylinder"]
    M6["6. Surface Inspect"] --> T7["surfaceInspect -> compiles to WPML waypoint"]
    M7["7. AI Patrol"] --> T8["targetDetection"]
```

- **Photogrammetry GSD & Overlap Math**:
  - $\text{GSD} = \frac{H \cdot W_{\text{sensor}}}{f \cdot W_{\text{image}}}$
  - Ground footprint $F_w = \frac{H \cdot W_{\text{sensor}}}{f}$, $F_h = \frac{H \cdot H_{\text{sensor}}}{f}$
  - Parallel line spacing $d_{\text{side}} = F_w \cdot (1 - r_{\text{side}})$, forward capture spacing $d_{\text{front}} = F_h \cdot (1 - r_{\text{front}})$
  - Motion-blur safe speed limit $v_{\max} = \frac{d_{\text{front}}}{t_{\text{shutter\_min}}}$
- **Surface Inspection Universal Compilation**: `surfaceInspect` generates normal-oriented camera viewpoints around a 3D building bounding volume or sampled surface geometry with `orientedShoot` actions and compiles cleanly into standard WPML `waypoint` execution paths so any WPML 1.0.6-compatible aircraft can fly it without proprietary extensions.

### 4.4 Bidirectional WPML 1.0.6 Compiler, Parser & 18+1-Rule Hardware Linter
- Uses `fast-xml-parser` (MIT) and streaming `fflate` (MIT) to compile `Mission` objects into compressed `.kmz` archives (`wpmz/template.kml` + `wpmz/waylines.wpml`), enforcing real flight-controller kinematic invariants (`>= 0.6 m` 3D consecutive spacing deduplication, first/last stop turn with `dampingDist=0`, pairwise curved damping `< segLen`, hardware speed clamping, `<wpml:isRisky>0</wpml:isRisky>`, continuous `multipleDistance` / `multipleTiming` capture triggers, and optional `djiStrictMode` stripping `<ExtendedData>`).
- Includes an independent archive linter `validateDjiWpmlCompliance(kmzBytes, { strictTemplate? })` that verifies raw `.kmz` bytes against 18 (+1 strict template) real-hardware DJI Pilot 2 / Dock 2 / Dock 3 WPML 1.0.6 rules.
- See [`docs/wpml-spec-coverage.md`](./wpml-spec-coverage.md) for the complete element-by-element wire specification and 19-rule linter table.

### 4.5 Camera Optical FOV Frustum Math
Pure trigonometry computing the 4 optical pyramid rays from sensor dimensions, focal length, zoom factor, aircraft heading (`yaw`), and gimbal `pitch`, intersecting them with the local ground plane (or target distance) to output 3D frustum vertices and ground footprint coordinates for Cesium rendering.

### 4.6 6-Domain Pre-Flight Safety Validator
Every plan update runs deterministic safety checks across 6 domains:
1. **`ALTITUDE_LIMIT`**: Enforces configurable maximum legal flight ceiling and minimum positive clearance.
2. **`TERRAIN_CLEARANCE`**: Samples loaded GeoTIFF DEM/DSM along dense route segments to flag terrain collision risks or insufficient AGL buffer.
3. **`SHUTTER_MOTION_BLUR`**: Verifies that cruise speed does not exceed maximum speed dictated by overlap distance and camera `minShootInterval`.
4. **`GIMBAL_LIMIT`**: Validates every waypoint's gimbal pitch/yaw command against the selected payload's mechanical limits.
5. **`NFZ_CONFLICT`**: Performs antimeridian-aware 2D segment-polygon intersection and normalized AGL 3D altitude envelope checks against user-defined or GeoJSON-imported No-Fly Zones.
6. **`BATTERY_ENDURANCE`**: Blocks unflyable 0-waypoint routes (`EMPTY_WAYLINE`) and estimates total flight time (including climb/descent, hover actions, and turn deceleration) against the aircraft's usable battery endurance, recommending battery swap split points when exceeded.

---

## 5. Web Worker Runtime (`@open-wayline/worker`)

- Wraps `@open-wayline/core` inside a Dedicated Web Worker so high-density boustrophedon sweeps, GeoTIFF sampling, and DEFLATE `.kmz` compression never block the browser's 16.6ms frame budget.
- **Latest-Wins Cancellation & Burst Coalescing**: Rapid slider drags or ENU gizmo moves coalesce microtask bursts and tag each request with a monotonically increasing ID; obsolete in-flight requests are dropped so the UI always renders the freshest state without worker queue pileup.
- **Resilient Fallback & Transferable Buffers**: Compiled `.kmz` `ArrayBuffer` payloads and GeoTIFF buffers transfer across thread boundaries without expensive memory copies. If `typeof Worker === 'undefined'` (e.g., Node.js tests or SSR) or a worker crashes unexpectedly (`onerror`), `WaylineWorkerClient` transparently replays in-flight tasks in-thread against `@open-wayline/core`.

---

## 6. 3D Workbench Application (`apps/web`)

Built with **Vue 3 + TypeScript + Vite + CesiumJS (Apache-2.0)**:

- **Offline-Resilient Viewport**: Explicitly sets `Cesium.Ion.defaultAccessToken = ''` and `baseLayer: false` to guarantee zero 401 Ion network errors. Includes a basemap switcher (Carto Dark Matter, Carto Positron Light, OpenStreetMap, Esri World Imagery, custom XYZ/TMS URL) plus an **Offline Procedural Canvas ImageryProvider** that renders a clean geospatial graticule completely offline.
- **3D Model & Building-Aware Planning**:
  - Built-in **Demo 3D Architectural Campus**: procedurally constructed multi-building campus (main tower, stepped podium, rooftop equipment, solar canopy) with pickable Cesium geometry so users can test Facade, Solid Orbit, and Surface Inspection immediately offline.
  - External **OGC 3D Tiles (`tileset.json`)** streaming and local **`.glb`/`.gltf`** model upload.
  - Local **GeoTIFF DEM/DSM (`.tif`)** drag-and-drop import wired directly into terrain-following compilation and ground clearance checks.
- **Procedural 3D Interaction Tools**:
  - **ENU 3D & 2D Gizmo**: Red (East), Green (North), and Blue (Up) procedural Cesium axes with `scene.drillPick` prioritized drag handles attached to the active waypoint's local tangent frame (`Cesium.Transforms.eastNorthUpToFixedFrame`), supporting orthographic `E`/`N` dragging in `2D` (`SCENE2D`) mode and safe mid-drag `Escape`/`Delete`/`Cmd+Z` cancellation with waypoint-ID locking.
  - **Live Optical FOV Frustum**: Real-time camera pyramid and footprint rendered from `@open-wayline/core`.
  - **FPV Virtual Drone View & Live-Sim FPV**: Positions Cesium's camera at the selected waypoint's exact position, heading, gimbal pitch, and matching optical FOV—or locks first-person camera tracking onto the live animated simulation drone during **Flight Playback** (`LIVE SIM`).
  - **Flight Playback Simulator**: Smoothly interpolates an animated procedural drone marker along the mission (`1x`/`2x`/`4x`/`5x` speeds) with a live telemetry HUD.
- **Diagnostics, Undo/Redo, Persistence & Responsive UX**:
  - Field-coalesced **Undo/Redo (`Cmd/Ctrl+Z`)** across rapid unblurred form/slider edits, plus mid-draw `Cmd+Z` single-vertex pop without exiting polygon/polyline drawing.
  - Interactive SVG Elevation Profile chart (ground vs. flight altitude), clickable Safety Diagnostics strip (including zero-waypoint `EMPTY_WAYLINE` export blocking), NFZ 3D extruded volume editor, and live KMZ Dual-File Inspector modal (`template.kml` + `waylines.wpml` + Strict DJI Compliance panel).
  - Immediate-flush Browser **IndexedDB** (`openwayline_db`) multi-mission auto-save + deduplicated sample presets, optional dual-stack server sync (`http://localhost:3100/api`) with an interactive **Server Mission Picker** (and `404` stale-row eviction), **Dark Tactical** & **Light Clean** themes, **中文 / English** localization, and responsive desktop (`1440×900`), tablet (`768×1024`) & mobile (`390×844`) layouts.

---

## 7. Embeddable SDK & Optional Backend (`packages/sdk` & `apps/server`)

- **`@open-wayline/sdk`**: Publishes both ESM and UMD (`window.OpenWayline`) bundles so any web app (Vue, React, Angular, or server-rendered Java Spring Boot / Go portals) can embed the full 3D workbench inside an origin-verified `iframe` with typed methods and event callbacks. See [`docs/sdk-embedding.md`](./sdk-embedding.md).
- **`@open-wayline/server`**: A zero-external-database, dual-stack (`[::1]` + `127.0.0.1`) Node.js TypeScript service using `@open-wayline/core` for authoritative server-side `.kmz` safety + DJI hardware compliance validation (`POST /api/kmz/validate?strictTemplate=true`), strict DJI `.kmz` compilation (`GET /api/missions/:id/kmz?djiStrict=true` with `X-OpenWayline-Dji-Compliant` & `X-OpenWayline-Dji-Score` headers and `400 EMPTY_WAYLINE` rejection on 0-waypoint drafts), corrupt-JSON-resilient mission CRUD, NFZ storage, and 3D model catalog metadata. Ships with a local JSON/file `StorageAdapter` (`.openwayline-data/`), a keyed per-ID write/delete concurrency mutex, an RFC 3986 AWS SigV4 S3-compatible presigned URL adapter, publishable `npm pack` metadata (`dist/` + `openapi.yaml`), and an **OpenAPI 3.1** specification (`apps/server/openapi.yaml`).

---

## 8. Performance Architecture (`v1.3.0` – `v1.3.1`)

`v1.3.0` and `v1.3.1` speed up large missions by an order of magnitude while lowering CPU, heap churn, GC pauses, and worker IPC overhead without changing any output byte, compliance rule, safety rule, or geodetic result. Equivalence tests in `packages/core/tests/perf-equivalence.test.ts` verify each fast path against the reference implementation.

```mermaid
flowchart LR
    Edit["User edit (slider / gizmo / form)"] --> Plan["Worker: plan only -> Transferable SoA slab"]
    Plan --> Scene["Pooled deduplicated Cesium primitives + on-demand render"]
    Plan --> Lists["Virtualized waypoint list / table / typed-array chart"]
    Open["Open KMZ inspector or Export"] --> Compile["Worker: streaming WPML + direct self-audit + KMZ zip"]
    Server["Server request"] --> Index["Write-through UTF-8 fragment cache (inode/size/ns-mtime checks)"]
    Server --> Lru["Bounded LRU KMZ cache (128 entries / 64 MiB)"]
```

- **Core engine**: no-fly-zone polygons are prepared once (`preparePolygon2D`) and filtered by bounding box, altitude envelope, and antimeridian-safe longitude before exact segment tests. `ecefToWgs84` uses a closed-form solution (max error `< 3e-9 m` up to 100 km), and planners reuse a per-origin ENU frame (`createEnuFrame`) with zero-allocation scalar/coordinate helpers to minimize young-generation GC churn. `wpml/fastXml.ts` validates UTF-8 XML 1.0 bytes directly with a 16-byte SWAR scanner (`hasIllegalXml10Utf8Bytes`) and lazy CDATA/entity byte scanning—avoiding full UTF-16 string decoding during compliance checks—while `compileMissionToKmz` audits compiled folder/waypoint structures directly (`verifyCompiledWaylinesDjiCompliance`) instead of re-tokenizing freshly generated XML bytes. `wpml/fastZip.ts` uses Node's native zlib (`level: 1`) when available and falls back to `fflate` (`level: 3`) in browsers and workers.
- **Worker & web app**: interactive edits call the lightweight `plan` path and return results across `postMessage` in a single 8-byte-aligned Transferable Structure-of-Arrays (SoA) `ArrayBuffer` slab (`packages/worker/src/soaCodec.ts`); `BottomDrawer.vue` reads packed elevation samples directly (`PACKED_ELEVATION_PROFILE_SYMBOL`) without allocating per-sample objects. Full KMZ compilation runs lazily on inspector open or export, with single-in-flight latest-wins scheduling. The 3D scene uses pooled `PolylineCollection` / `PointPrimitiveCollection` / `BillboardCollection` objects with deduplicated pass polylines (`partitionWaylinePolylines`), lazy ground positions (`getWaypointGroundPosition`), and `requestRenderMode: true`, drawing `0` idle frames while keeping playback, FPV, gizmo drags, and view morphs at 60 FPS. Long lists and tables render only visible rows, and mission copies use typed field-by-field cloning (`apps/web/src/utils/missionClone.ts`).
- **Server & SDK**: `CoherentCollectionCache` caches each stored record's canonical UTF-8 JSON fragment once on save/load and assembles listing buffers directly via `assembleListJsonBuffer` (with direct buffered single-mission reads via `getMissionJsonBuffer`), checking file inode, size, and nanosecond timestamps on each sync so out-of-band disk edits are still detected immediately. Compiled KMZ responses are cached in a bounded LRU (128 entries / 64 MiB) keyed by mission state, no-fly-zone revision, and strict mode. The SDK validates message origins against a pre-built set and copies KMZ bytes once without detaching caller buffers.
