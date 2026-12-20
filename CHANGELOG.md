# Changelog

All notable changes to **OpenWayline** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.4.0] - 2026-12-20

**Authentic DJI FlightHub 2 / Pilot 2 Protocol Alignment, Anti-Collision 3D Planners, Nationwide Survey Workflow & Mobile Touch Hardening.** Restores a lean, maintainable core architecture while calibrating all 17 aircraft/payload profiles, WPML 1.0.6 XML wire details, and 3D geometric planners against 91 real DJI FlightHub 2 and Pilot 2 `.kmz` archives, and adds end-to-end nationwide field-survey tooling, China-direct WGS-84-aligned basemaps, persistent local terrain/preferences, and mobile touch safeguards.

### Protocol Truth, Aircraft Profiles & 3D Geometric Planners (`@open-wayline/core`)
- **Authentic WPML 1.0.6 Wire Output & 91-Archive FlightHub 2 Compatibility**:
  - Calibrated `<wpml:useStraightLine>` across all 4 turn modes (`1` for `toPointAndStopWithDiscontinuityCurvature` and `coordinateTurn`; `0` for `toPointAndStopWithContinuityCurvature` and `toPointAndPassWithContinuityCurvature`), `<wpml:imageFormat>` per payload lens layout (`visable`, `visable,ir`, `wide,ir`, `wide`), 35mm-equivalent `<wpml:focalLength>` with `<wpml:isUseFocalFactor>`, valid `template.kml` `<wpml:heightMode>` mapping (`WGS84` ellipsoidal execution height normalized to valid `EGM96` template metadata), and `<wpml:globalRTHHeight>` / `<wpml:takeOffRefPoint>` formatting.
  - Hardened KMZ import against real FlightHub 2 quirks (ignoring placeholder `0,0,0` POI tags unless `towardPOI` is active, preserving `-90°` nadir pitch on `startTimeLapse` / `startContinuousShooting` survey action groups, and recovering route-mode AI patrol missions under strict templates).
- **Calibrated 17-Aircraft & Payload Hardware Specs**:
  - Verified `droneEnumValue` / `droneSubEnumValue` / `payloadEnumValue` pairings (including RC vs Dock dual-enum compatibility on Matrice 3D/3TD `91/90`, Matrice 4E/4T `99`, Matrice 4D/4TD `100`, Mavic 3M `77/2` + `payload 68`, and Matrice 350 RTK + Zenmuse P1/H20/H20T/H30T), physical sensor dimensions, thermal sub-camera intrinsics, and Dock 3 `realTimeFollowSurface` hardware capability flags.
- **Building-Collision-Free 3D Planners & Safety Checks**:
  - **5-Way Oblique (`mapping3d`)**: Shifts all 4 oblique camera passes backward along the optical look vector by `H · cot(|pitch|)` so oblique passes frame the target survey polygon instead of shooting neighboring blocks.
  - **Building/Dam Facade (`facade`)**: Offsets inclined wall flights along the true 3D surface normal (`d·cos θ` horizontal, `+d·sin θ` vertical) with optional horizontal end extension.
  - **Prism, Cylinder & Surface Envelope Inspection (`mappingPrism`, `mappingCylinder`, `surfaceInspect`)**:Inserts exterior corner-detour waypoints between adjacent building faces and perimeter transition climbs before rooftop scans so flight segments never cut through 3D building volumes; supports direct 3D surface-normal click sampling (`samplePoints`).
  - **Thermal Dual-Sensor & Terrain/Hardware Safety**: Validates thermal IR shutter/overlap constraints alongside visible cameras, enforces real-time surface-follow altitude windows and hardware sensor availability, checks takeoff/RTH security heights, and flags steep inter-waypoint climb angles.

### Nationwide Field-Survey Workflow, China-Direct Basemaps & Persistence (`@open-wayline/web`)
- **Nationwide Location Search, Coordinate Jump & KML/GeoJSON Boundary Import**:
  - Added unified place-name & flexible coordinate search (`lat, lng`, `lng, lat`, DMS, map URL `@lat,lng`, offline city gazetteer + online fallback), browser GPS jump, **"New Mission Here"**, and direct `.kml` / `.geojson` / `.json` survey polygon, corridor centerline, and waypoint import (via sidebar, inspector, or viewport drag-and-drop).
  - Non-destructive mode switching preserves custom work sites and user-drawn boundaries nationwide instead of resetting back to the demo campus, and automatically synchronizes distant takeoff reference points.
- **China-Direct WGS-84-Aligned Satellite & Road Basemaps**:
  - Added China-direct AutoNavi Satellite (`amap-satellite`) and AutoNavi Road (`amap-road`) basemaps with built-in clean-room GCJ-02 ↔ WGS-84 WebMercator tile alignment (`< 0.5 m` round-trip error) so domestic imagery aligns directly with WGS-84 drone waypoints without proxy or token setup.
- **Interactive Map Vertex Editing, 3D Surface Sampling & Full Reload Persistence**:
  - Added draggable polygon/polyline/NFZ vertex handles, edge-midpoint insertion handles, right-click and inspector vertex deletion, interactive takeoff & POI map pickers, waypoint insertion/reversal/batch altitude-speed apply, and 3D building/tileset surface-normal click sampling.
  - Persisted active mission ID, loaded GeoTIFF/synthetic DEM elevation grids (`IndexedDB`), basemap config, strict DJI export mode, demo campus visibility, and external 3D Tiles URLs across full browser reloads; isolated Undo/Redo stacks across separate missions.

### Mobile Touch Hard Rules, Dual ESM/CJS/UMD SDK & Server (`@open-wayline/sdk`, `@open-wayline/server`)
- **Mobile & Touch Browser Hardening**:
  - Enforced `font-size >= 16px` across all touch/mobile `input`, `select`, and `textarea` controls (including compact action editors and embedded host controls) to prevent iOS Safari focus auto-zoom and horizontal viewport shake.
  - Eliminated Chinese IME `isComposing` button-click submission swallowing by decoupling live search/text inputs from IME-deferred bindings while protecting global keyboard shortcuts during IME composition.
  - Preserved `< 600px` mobile header `.kmz` import access, added a floating **"Undo Last Point"** button on the mobile drawing banner without overlapping the right tool rail, and capped safety/waypoint table DOM rows with expand toggles for smooth rendering on 4,000+ waypoint routes.
- **SDK CommonJS Support & Race-Free Host Handshake**:
  - Shipped a clean CommonJS bundle (`open-wayline-sdk.cjs`) alongside ESM (`open-wayline-sdk.es.js`) and UMD (`open-wayline-sdk.umd.js`) so `require('@open-wayline/sdk')` works natively in Node.js 20/22+.
  - Deferred iframe `ready` emission until IndexedDB studio initialization completes (eliminating `onReady -> loadMission` overwrite races), hardened partial mission payload normalization, and supported local private-LAN HTTP cross-port development origins.
- **Server CORS & Multipart Metadata Normalization**:
  - Normalized trailing slashes on configured `OPENWAYLINE_CORS_ORIGIN` entries and extracted multipart form metadata (`strictTemplate`, `options`, `safetyLimits`, `noFlyZones`) regardless of field ordering before `.kmz` file parts.

#### `v1.4.0` 中文更新摘要
- **大疆司空 2 / Pilot 2 协议真值校准与三维防穿模几何算法**：基于 91 份真实大疆航线包校准全部 17 款机型与负载枚举、`<wpml:useStraightLine>` 转弯直线标记、多镜头 `<wpml:imageFormat>`、35mm 等效变焦焦距及严格模式导入回显；补齐五向倾斜摄影 `H·cot(|pitch|)` 视线退后对准、斜面法线三维偏移、棱柱/贴近建筑转角外绕与上楼顶防穿模过渡航点，并新增三维模型表面点击法线采点与热红外双光重叠率/实时仿地硬件能力安全校验。
- **全国任意选址、KML/GeoJSON 测区导入、高德国内直连纠偏底图与刷新持久化**：支持全国城市地名与多格式经纬度跳转、浏览器定位、当前位置一键新建任务、`.kml`/`.geojson` 测区多边形与走廊中心线导入；切换航线模式完整保留当前作业选址与已绘测区；内置高德卫星影像与高德街道地图（国内直连免代理，自带 GCJ-02 ↔ WGS-84 亚米级瓦片对齐）；支持地图上直接拖拽顶点、拖拽边线中点插点与删除顶点；当前激活任务、GeoTIFF 高程数据、底图、严格导出开关与外部 3D Tiles 刷新页面后完整保留。
- **手机浏览器触屏硬规则、SDK CommonJS 兼容与服务端增强**：触屏与窄屏下全部 `input / select / textarea` 字号统一 `≥ 16px`（防止 iOS Safari 聚焦自动放大晃动）；彻底解决中文输入法组词未结束时点击「跳转」按钮被吞的问题；保留 `< 600px` 手机顶栏导入按钮并在地图绘区横幅提供「撤销上一点」触屏按钮；`@open-wayline/sdk` 新增 `.cjs` 原生 CommonJS 导出并消除宿主 `onReady` 加载竞态；服务端支持跨域地址尾斜杠自动兼容与多段表单附加参数解析。

---

## [1.3.0] - 2026-12-14

**High-Performance Release.** Planning, safety checking, KMZ export/import, 3D rendering, and the optional server are now an order of magnitude faster on large missions. Output is unchanged: the same WPML 1.0.6 bytes, the same 19 DJI hardware compliance rules, the same 6 safety domains, and the same EGM96 accuracy. The test suite grew from `91` to `101` tests, including equivalence, boundary, concurrency, and UI regression tests.

All numbers below were measured on an Apple M1 (Node.js 22, headless Chrome with WebGL 2.0) and independently re-measured on a clean rebuild of the whole monorepo.

### What you will notice

- **Large missions stay responsive while you edit.** On a 5,000-waypoint mission, the time from an edit to the updated 3D scene dropped from about `722 ms` to `30 ms` (`~24x`). On a 2,000-waypoint mission, releasing a slider no longer freezes the page for almost a second (`937 ms → 33 ms`).
- **Terrain-following surveys near no-fly zones re-plan almost instantly.** A 3,089-waypoint area survey that follows a `128×128` elevation model and checks 60 no-fly zones re-plans in `~12 ms` inside the browser worker instead of `~775 ms` (`~65x`).
- **KMZ export, import, and compliance checks finish in a fraction of the time.** A 5,000-waypoint mission (about 25 MB of XML) now compiles in `138 ms` instead of `1.65 s` and parses back in `109 ms` instead of `1.39 s`.
- **The browser stops drawing when nothing moves.** A stationary 3D scene now renders `0` frames per 2 seconds instead of `120`, which saves battery on laptops and tablets. Flight playback, FPV, gizmo drags, and 2D/3D switches still render at 60 FPS.
- **Long waypoint lists and tables open instantly.** The waypoint list and compiled-waypoint table only create the rows you can see, so a 5,000-waypoint mission adds about 266 DOM nodes instead of 90,000.

### Cold (uncached) algorithmic speedups

These measure real computation on fresh input every run. No caching is involved.

| Operation | Before | After | Speedup |
| :--- | :---: | :---: | :---: |
| Safety check: 4,000 waypoints against 60 no-fly zones (32 vertices each) | `484.7 ms` | `2.4 ms` | `~204x` |
| Plan a 3,089-waypoint terrain-following area survey (`128×128` DEM, 60 no-fly zones) | `380.1 ms` | `6.1 ms` | `~62x` |
| DJI compliance check, 5,000 waypoints (25.6 MiB XML) | `1,327.7 ms` | `80.9 ms` | `~16x` |
| Compile a KMZ end to end, 5,000 waypoints | `1,647.0 ms` | `137.6 ms` | `~12x` |
| Parse a strict DJI KMZ, 5,000 waypoints | `1,390.5 ms` | `108.5 ms` | `~13x` |
| Parse an OpenWayline KMZ with editable source data, 5,000 waypoints | `1,410.1 ms` | `91.9 ms` | `~15x` |
| Server: first compile of a strict DJI KMZ over HTTP (120 waypoints) | `45.2 ms` | `4.2 ms` | `~11x` |
| Plan 5-way oblique / prism orbit / corridor missions (2,100–4,400 waypoints) | `8.2–13.3 ms` | `3.7–7.0 ms` | `~2x` |
| 100,000 WGS84 ↔ local ENU coordinate round-trips | `31.6 ms` | `11.3 ms` | `~2.8x` |

### Warm-cache and interactive fast-path speedups

These come from avoiding repeated work (caching unchanged results, skipping KMZ generation until you open the inspector, drawing only visible rows). They are real user-facing gains but they depend on repeated or partially unchanged input.

| Operation | Before | After | Speedup |
| :--- | :---: | :---: | :---: |
| Server: repeat download of an unchanged KMZ under 20 concurrent clients | `844.4 ms` | `1.9 ms` | `~453x` |
| Server: list 60 missions (single client / 20 concurrent clients) | `19.2 / 341.7 ms` | `1.5 / 27.1 ms` | `~13x` |
| Server: list no-fly zones (single client / 20 concurrent clients) | `1.8 / 13.4 ms` | `0.3 / 1.7 ms` | `~6–8x` |
| Browser worker compute per edit, 5,000 waypoints | `543–1,247 ms` | `17–24 ms` | `~32–51x` |
| 3D scene update, 5,000 waypoints (95th percentile) | `161.3 ms` | `3.3 ms` | `~49x` |
| Open the compiled-waypoint table, 5,000 waypoints | `244.8 ms` | `18.7 ms` | `~13x` |
| Show the full raw XML in the KMZ inspector (10 MB) | `773.6 ms` | `10.4 ms` | `~74x` |
| Main-thread mission copying per edit (standalone / embedded SDK) | `144.2 / 186.6 ms` | `1.6 / 0.1 ms` | `~90x / ~1,800x` |

### How it was done

- **Core engine (`@open-wayline/core`)**: no-fly-zone polygons are prepared once and checked with fast bounding-box, altitude, and antimeridian-safe longitude filters before exact geometry tests. Coordinate conversion uses a closed-form ECEF-to-WGS84 solution (maximum error below `3e-9 m` up to 100 km altitude) and reuses the local ENU frame inside each planner. A new streaming XML engine builds and validates WPML directly from bytes with a 256-level nesting-depth cap, so a compiled KMZ is no longer zipped, unzipped, and re-parsed just to run the compliance check. ZIP compression uses Node's native zlib on the server (with prototype-isolated entry maps and exact-budget 0-byte entry handling) and falls back to the pure-JavaScript `fflate` path in browsers and workers.
- **Browser app and worker (`@open-wayline/web`, `@open-wayline/worker`)**: edits run a lightweight plan step in the worker; the full KMZ is generated only when you open the KMZ inspector or export (with generation-guarded writeback and disabled XML copy while compiling). Only one worker request is in flight at a time, the latest edit always wins, and staged DEM/NFZ context is preserved across fallback paths and client re-creation. The 3D scene uses pooled Cesium primitive collections instead of thousands of entities, with on-demand rendering. Long lists, fixed-column tables with sticky borders, dynamic-height raw XML previews, and the elevation chart render only what is visible, and altitude/GSD sliders stay synchronized across aircraft changes. Mission copies use typed field-by-field deep cloning instead of `JSON.parse(JSON.stringify(...))` round-trips. A duplicate ~900 KB worker bundle was removed.
- **Server and SDK (`@open-wayline/server`, `@open-wayline/sdk`)**: mission, no-fly-zone, and model listings are served from a write-through in-memory index with per-file write sequence guards and inode/size/nanosecond stat checks, so concurrent writes and out-of-band disk edits stay coherent. Compiled KMZ files are kept in a bounded LRU cache (128 entries / 64 MiB) invalidated on every mission or no-fly-zone mutation. The SDK checks message origins against a pre-built set and copies KMZ bytes once instead of three times, without detaching the caller's buffer.

### Verification

- `npm run verify` passes all 7 gates from a clean rebuild in `24.1 s` (previously `37.3 s`): `101/101` tests, `288/288` DJI hardware combinations at `100/100`, strict, legacy, and mountain-terrain round-trips, `250` seeded fuzz cases, `4` publishable package tarballs, and the clean-room and license audit.
- Real-Chrome checks confirm worker-side KMZ compile/parse/compliance with no runtime errors, correct 3D waypoint picking, drawing, and gizmo cancel with pooled primitives, 60 FPS playback with `0` idle frames, lossless KMZ export and re-import, synchronized altitude/GSD sliders, zero-jitter sticky virtualized tables, and responsive desktop (`1440×900`), tablet (`768×1024`), and mobile (`390×844`) layouts in both themes and both languages.

#### `v1.3.0` 中文更新摘要

**高性能版本。** 大型航线的规划、安全校验、KMZ 导出/导入、三维渲染与可选服务端均提速一个数量级以上，输出结果完全不变：同样的 WPML 1.0.6 文件内容、同样的 19 条大疆真机合规规则、同样的 6 个安全校验维度、同样的 EGM96 精度。测试由 `91` 项增至 `101` 项，覆盖等价性、边界安全、并发缓存与前端交互回归。以下数据均在 Apple M1（Node.js 22、开启 WebGL 2.0 的无头 Chrome）上测得，并在整个仓库干净重建后由独立验收复测。

- **大型航线编辑不再卡顿**：5,000 航点航线从修改到三维场景刷新由约 `722 ms` 降至 `30 ms`（约 `24` 倍）；2,000 航点航线松开滑块后的页面冻结由 `937 ms` 降至 `33 ms`。
- **禁飞区附近的仿地航线几乎即时重算**：3,089 航点、叠加 `128×128` 高程模型与 60 个禁飞区的面状航线，在浏览器 Worker 内重新规划由约 `775 ms` 降至约 `12 ms`（约 `65` 倍）。
- **KMZ 导出、导入与合规检查大幅提速**：5,000 航点（约 25 MB XML）航线编译由 `1.65 s` 降至 `138 ms`，解析由 `1.39 s` 降至 `109 ms`。
- **画面静止时不再持续绘制**：静止三维场景每 2 秒绘制帧数由 `120` 降为 `0`，笔记本与平板更省电；飞行回放、第一视角、手柄拖拽与 2D/3D 切换仍保持 60 FPS。
- **长列表即开即用**：航点列表与已编译航点表只渲染可见行，5,000 航点任务新增 DOM 节点由约 90,000 个降至约 266 个。

**冷启动（无缓存）算法提速**：4,000 航点对 60 个禁飞区安全校验 `484.7 → 2.4 ms`（约 `204` 倍）；3,089 航点仿地面状规划 `380.1 → 6.1 ms`（约 `62` 倍）；5,000 航点合规检查 `1,327.7 → 80.9 ms`（约 `16` 倍）、KMZ 编译 `1,647.0 → 137.6 ms`（约 `12` 倍）、严格模式解析 `1,390.5 → 108.5 ms`（约 `13` 倍）；服务端首次编译严格 KMZ `45.2 → 4.2 ms`（约 `11` 倍）。

**热缓存与交互快路径提速**（依赖重复或部分未变的输入）：服务端 20 并发重复下载未修改 KMZ `844.4 → 1.9 ms`（约 `453` 倍）；服务端任务列表约 `13` 倍；浏览器单次编辑 Worker 计算约 `32–51` 倍；5,000 航点三维场景更新（P95）`161.3 → 3.3 ms`；KMZ 检视器完整原始 XML（10 MB）显示 `773.6 → 10.4 ms`；主线程任务拷贝约 `90` 倍（独立页面）/ 约 `1,800` 倍（嵌入式 SDK）。

**验证**：`npm run verify` 7 道门禁在干净重建后 `24.1 s` 内全部通过（此前 `37.3 s`），含 `101/101` 测试、`288/288` 大疆真机组合 `100/100`、`250` 次确定性模糊测试、`4` 个可发布包产物检查与净室/许可证审计；真实 Chrome 中验证 Worker 内 KMZ 编译/解析/合规检查零运行时错误、池化图元下三维航点拾取/绘区与手柄取消正常、回放 60 FPS 且静止 0 帧、KMZ 导出再导入无损、高度与 GSD 滑块联动准确、虚拟列表与固定列宽表格在桌面（`1440×900`）、平板（`768×1024`）与移动端（`390×844`）、深浅主题、中英文下表现一致。

---

## [1.2.0] - 2026-12-13

**Zero-Defect Reliability, Cross-Version Strict Round-Trip Fidelity, 2D/Live-Sim UX & 7-Gate Verification Harness** release hardening cross-version & real-DJI hardware flight invariants, interactive 2D/3D editing, and introducing the deterministic `npm run verify` suite (`91/91` Vitest tests, `7/7` verification gates).

### Verification & CI Infrastructure
- **7-Gate Deterministic Verification Harness (`scripts/verify-all.mjs`, `npm run verify`, `.github/workflows/ci.yml`)**: One-command verification executing: (1) Doctor & manifest version parity check, (2) Topological build, typecheck & 8/8 artifact check, (3) Full 5-workspace Vitest suite (`91/91`), (4) `288/288` DJI strict hardware matrix (`100/100`) + `9/9` strict, `3/3` legacy `v1.1.0`-strict & `3/3` mountain-AGL round-trips, (5) `250`-iteration seeded property-based fuzzer + `9/9` empty & `<2`-waypoint blocking checks, (6) `4/4` publishable `npm pack` tarball & `.d.ts` exports check (`core`, `worker`, `sdk`, `server`), and (7) Clean-Room, binary, permissive SPDX license, and Markdown link audit.

### Core Geodesy, WPML 1.0.6 Round-Trip & Safety (`@open-wayline/core`)
- **Cross-Version (`v1.0.0`/`v1.1.0`/`v1.2.0`) Strict & Mountain-AGL KMZ Round-Trip Fidelity**: Reconciled authoritative survey flight altitudes directly against datum-normalized `waylines.wpml` execution heights when `<ExtendedData>` is absent so legacy `v1.1.0` strict-mode exports and external WPML survey archives (where `<wpml:globalHeight>` differs from actual survey `<wpml:executeHeight>`) import with zero waypoint, photo-count, or altitude drift; preserved baked 3D `WGS84` trajectories, multi-Folder `passIndex` segments, and continuous `actionTriggers` on external `aboveGroundLevel` mountain KMZs without an embedded DEM; reconstructed `facade` ENU scan geometry and stripped-`<ExtendedData>` `mappingPrism`/`mappingCylinder` top-caps accurately; honored `wpml:gimbal{Pitch,Yaw,Roll}RotateEnable` flags on `gimbalRotate` import.
- **Minimum 2-Waypoint Hardware Route Guard (`>= 0.6 m` Spacing)**: Enforced DJI flight-controller minimum route length (`>= 2` distinct `<Placemark>` waypoints separated by `>= 0.6 m`) across `validateDjiWpmlCompliance` (`CONTIGUOUS_WAYPOINT_INDEX`), `validateMissionSafety` (`INSUFFICIENT_WAYPOINTS` blocking error, alongside `EMPTY_WAYLINE` for `0` waypoints), and multi-segment `<Folder>` slicing (merging any `< 2`-waypoint trailing slice into its adjacent `<Folder>`) so unflyable single-point or `< 0.6 m` coincident-point routes never pass hardware inspection.
- **Antimeridian (`±180°`) Geodesy, Polygon Buffering & Normalized AGL NFZ**: Added shortest-arc longitude unwrapping across `pointInPolygon`, `segmentsIntersect`, `segmentPolygonIntersectionIntervals`, and `polygonCentroid`; stripped coincident consecutive/closing vertices in `bufferPolygonEnu` & `offsetPolylineEnu` and prevented single- and double-axis negative-offset polygon inversion; normalized 3D `NFZ_CONFLICT` waypoint and DEM-midpoint checks to consistent AGL clearance across all 5 height modes.
- **W3C XML 1.0 / Android `libexpat` Character Sanitization & `<ExtendedData>` Schema Guard**: Stripped illegal W3C XML 1.0 C0 control characters (`[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]` and unpaired UTF-16 surrogates) across XML text and CDATA serialization while flagging unstripped C0 control bytes in `validateDjiWpmlCompliance` (`ARCHIVE_XML_NAMESPACE`) so compiled KMZs always pass native C `libexpat` parsers on DJI RC Plus / RC Pro; added recursive `__proto__`/`constructor`/`prototype` key sanitization (`<= 32` depth) and full structural/enum validation on `openwayline:mission` `<ExtendedData>` JSON with graceful fallback to WPML 1.0.6 XML reconstruction; exempted free-text XML tags (`<name>`, `<wpml:author>`, `<wpml:fileSuffix>`, `<wpml:directoryName>`) in `FINITE_NUMERIC_VALUES`.

### Interactive 3D/2D Workbench UX (`@open-wayline/web`)
- **2D Orthographic ENU Editing & Safe Mid-Drag Cancellation**: Added accurate `SCENE2D` camera centering, ground picking over FOV overlays, orthographic Red `E` / Green `N` gizmo dragging (suppressing vertical `U` in 2D), synchronous `2D -> FPV` morph to `SCENE3D`, and `EnuGizmoController.cancelDrag()` + waypoint-ID drag locking so pressing `Escape`, `Delete`, or `Cmd+Z` mid-drag reverts cleanly without corrupting shifted waypoints or locking Cesium camera inputs.
- **Field-Coalesced Undo/Redo, Mid-Draw Vertex Pop & Interrupted-Draw Cleanup**: Coalesced rapid unblurred numeric/slider edits per field for intuitive 1-step `Cmd+Z` / `Cmd+Shift+Z`; enabled `Cmd+Z` during active polygon/polyline/NFZ drawing to pop the last placed vertex without exiting draw mode; guaranteed zero leaked draft/rubber-band geometry when switching presets or opening modals mid-draw.
- **Live-Sim FPV, Immediate IndexedDB Flush & Asset/Playback Controls**: Added 60fps **Live-Sim FPV** camera tracking during active flight playback (`LIVE SIM` badge + clean camera/billboard restoration on exit); flushed pending IndexedDB saves immediately before `+ New Mission` / preset switches; deduplicated sample presets and added `Clear Saved`; added 3D asset visibility/fly-to controls; disabled playback controls on `< 2` waypoints and added `1x/2x/4x/5x` speeds; wrapped long unbroken filenames inside mobile `390×844` toasts; achieved 0 English leaks in 中文 UI.
- **Unflyable Route Export Blocking (`< 2` Distinct Waypoints), Filename Sanitization & Server Mission Picker**: Disabled `.kmz` export buttons and blocked UI & SDK `exportKmz` RPCs whenever a mission has `0` waypoints (`EMPTY_WAYLINE`) or `< 2` distinct waypoints separated by `>= 0.6 m` (`INSUFFICIENT_WAYPOINTS`), with clear English & 中文 pre-flight diagnostics; normalized blank/whitespace mission names and sanitized symbol/emoji filenames (`openwayline-mission.kmz`); kept server status `Online` on HTTP `4xx` responses; added an interactive **Server Mission Picker** modal (desktop & mobile) with live `GET /api/missions/:id` fetch and automatic `404` stale-row eviction; recomputed `djiCompliance` on KMZ import and inherited active `djiStrictMode` when SDK `exportKmz()` omits options.

### Embeddable SDK, Optional Server & Packaging (`@open-wayline/sdk`, `@open-wayline/server`, `examples/`)
- **Dual-Stack Server, `400 EMPTY_WAYLINE` / `INSUFFICIENT_WAYPOINTS`, Corrupt-JSON Isolation & S3 RFC 3986 SigV4**: Defaulted `@open-wayline/server` to dual-stack binding (`[::1]` + `127.0.0.1` when `HOST` is unset); rejected `0`-waypoint and `< 2`-distinct-waypoint `GET /api/missions/:id/kmz` requests with `400 EMPTY_WAYLINE` / `400 INSUFFICIENT_WAYPOINTS`; isolated corrupt/empty `.json` files on disk so listings remain healthy and `POST`/`DELETE` self-heal; fixed pre-sort RFC 3986 query encoding and escaped endpoint paths in `S3PresignedStorageAdapter`; declared `"files": ["dist", "openapi.yaml"]` + `"bin"` in `apps/server/package.json`; synced `SegmentActionTrigger` (`endIndex > startIndex`) and error descriptions in `openapi.yaml`.
- **Silent SDK Probe Cancellation & Responsive Embed Host**: Cancelled internal `iframe.load` readiness `ping` probes silently upon `ready` (eliminating delayed `TIMEOUT` errors); fixed CSS Grid `minmax(0, 1fr)` / `overflow-wrap: anywhere` in `examples/embed-host.html` for zero horizontal blowout on `768×1024` tablets and `390×844` phones.

#### `v1.2.0` 中文更新摘要
- **新增 7 道门禁一键验证套件（`npm run verify` / `scripts/verify-all.mjs`）并接入 GitHub Actions CI**：涵盖环境与版本一致性、全量构建与产物检查、`91/91` 单元测试、`288/288` 大疆真机合规矩阵与跨版本严格模式往返重编译、`250` 次确定性随机模糊测试、`4` 包 `npm pack` 导出校验以及净室/SPDX 许可证/文档链接审计。
- **跨版本（`v1.0.0`/`v1.1.0`/`v1.2.0`）严格模式无损往返与真机至少 2 航点硬阻断**：导入无扩展元数据的旧版严格模式或外部测绘 `.kmz` 时，自动与 `waylines.wpml` 真实执行高度对齐，彻底消除跨版本测绘航线偏移与照片数漂移；无内置 DEM 时完整保留山地仿地三维 `WGS84` 轨迹与连续触发器；对 `0` 航点与少于 `2` 个有效航点（含间距 `< 0.6m` 合并为单点）的不可飞航线，在飞控合规体检、安全校验、前端导出按钮、SDK 桥接与服务端接口实现全链路阻断与中英双语明确提示；同时净化非法 XML 控制字符以兼容大疆遥控器原生 `libexpat` 解析器，并修复跨 `±180°` 日界线禁飞区判定。
- **三维/二维编辑体验与双栈服务升级**：支持 `2D` 正交视图 `E`/`N` 手柄拖拽与拖拽中途按键安全回滚、飞行回放实时第一视角追踪（`Live-Sim FPV`）、按字段合并的连续撤销/重做与绘制中途 `Cmd+Z` 逐点回退、服务端任务列表选择器（自动剔除已删记录），以及 `@open-wayline/server` 默认 IPv4/IPv6 双栈监听与磁盘损坏文件隔离自愈。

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
