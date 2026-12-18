# OpenWayline

**100% Clean-Room, MIT-Licensed, Browser-First 3D Drone Wayline Workbench, Real-Hardware WPML 1.0.6 Compiler & Embeddable SDK**

[English](#english) · [中文说明](#中文说明) · [Architecture](./docs/architecture.md) · [WPML 1.0.6 Spec](./docs/wpml-spec-coverage.md) · [SDK Embedding](./docs/sdk-embedding.md) · [Clean-Room Statement](./CLEAN_ROOM_STATEMENT.md)

[![Release v1.3.1](https://img.shields.io/badge/Release-v1.3.1-2563eb.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![WPML 1.0.6](https://img.shields.io/badge/Protocol-WPML%201.0.6-0ea5e9.svg)](./docs/wpml-spec-coverage.md)
[![CI](https://img.shields.io/badge/CI-7--Gate%20Verified-16a34a.svg)](./.github/workflows/ci.yml)
[![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20-22c55e.svg)](#quick-start)

---

## Showcase

### Dark Tactical Theme — Building-Aware 3D Facade Scan (104 Waypoints)
![OpenWayline Dark Tactical 3D Campus Facade Scan](./docs/images/desktop-dark-campus-facade.png)

### Light Clean Theme — Area 2D Orthophoto Survey & DEM Elevation Profile
![OpenWayline Light Clean Area 2D Survey and Elevation Profile](./docs/images/desktop-light-area2d.png)

### Embeddable UMD SDK — Host Portal Integration & Live RPC Bridge Log
![OpenWayline Embeddable UMD SDK Host Portal](./docs/images/embed-sdk-host.png)

---

<a id="english"></a>

## Why OpenWayline?

OpenWayline is an open-source 3D drone mission planner built from scratch on open geospatial standards (**DJI Open WPML 1.0.6**, **OGC KML 2.2**, **OGC 3D Tiles**, **glTF 2.0**, **WGS84 / 15-arcminute U.S. NGA EGM96**, and **GeoTIFF**).

- **High Performance at Scale (`v1.3.1`)**: Profile-guided optimization keeps large missions fast with byte-identical WPML output: a 4,000-waypoint safety check against 60 no-fly zones runs in `~2.4 ms`, a 5,000-waypoint strict KMZ compiles in `~70 ms` (native C `zlib` floor), compliance checks use `~1.4 MB` heap (`-95%`), 20-way concurrent server throughput reaches `849 req/s`, zero-copy SoA worker IPC cuts edit-loop CPU by up to `-38%`, and a stationary 3D view draws `0` idle frames with `0` memory leaks.
- **Real-Hardware & Dock WPML 1.0.6 Precision**: Enforces flight-controller kinematic invariants (`>= 0.6 m` spacing deduplication, first/last stop turns, pairwise curved damping `< segLen`, hardware speed bounds, `<wpml:isRisky>`, continuous `multipleDistance` / `multipleTiming` capture), ships a **Strict DJI Export** mode (`djiStrictMode`) with full multi-Folder / mountain-AGL / facade round-trip recovery, and includes an independent **18+1-rule `validateDjiWpmlCompliance`** hardware linter verified across **288/288** aircraft × mission combinations.
- **Zero backend required to plan & export**: All 9 mission planners, **15-arcminute (`0.25°`, `0.0058 m` RMS)** public-domain U.S. NGA EGM96 geodesy, antimeridian-safe (`±180°`) geometry, GeoTIFF terrain sampling, 6-domain safety checks, hardware compliance linting, and `.kmz` compilation run locally inside a browser **Web Worker** at up to 60fps.
- **Zero Cesium Ion token required**: Works 100% offline out of the box with a procedural tactical grid basemap, a procedural **Demo 3D Architectural Campus**, and switchable open tile layers.
- **Single Source of Truth (`@open-wayline/core`)**: The exact same pure-TypeScript compiler and hardware linter run in the browser Web Worker, automated tests, and the optional dual-stack validation server—eliminating client/server schema drift.
- **Drop-in enterprise embedding (`@open-wayline/sdk`)**: Embed the full 3D workbench in Vue, React, Angular, plain HTML, or Java Spring Boot / Go portals via an origin-verified `iframe` `postMessage` bridge (`ESM` + `UMD` `window.OpenWayline`).
- **100% Clean-Room & Permissive OSS**: MIT-licensed original code with zero proprietary binaries, zero copied 3D models, and 100% permissive dependencies (see [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).

---

## Core Capabilities

| Area | What Is Included |
| :--- | :--- |
| **7 Mission Modes (9 Planner Templates)** | Waypoint (`waypoint`), Area 2D Ortho (`mapping2d`), Area 3D 5-Way Oblique (`mapping3d`), Corridor Strip (`mappingStrip`), Building/Dam Facade (`facade` → official `mapping2d + facadeWaylineEnable=1`), Solid Prism Orbit (`mappingPrism`), Solid Cylinder Orbit (`mappingCylinder`), 3D Surface Envelope Inspection (`surfaceInspect`, universal `gimbalRotate` + `takePhoto` default or optional `orientedShoot`), and AI Patrol (`targetDetection`) |
| **Real-Hardware WPML 1.0.6 & Strict Export** | Bidirectional `.kmz` compiler/parser (`wpmz/template.kml` + `wpmz/waylines.wpml`) with continuous `multipleDistance` / `multipleTiming` triggers + `Hover & Stop` toggles, strict kinematic enforcement, **Strict DJI Export (`djiStrictMode`)** stripping `<ExtendedData>` (with full strict/mountain-AGL/facade round-trip reconstruction), live **18+1-rule `validateDjiWpmlCompliance`** hardware linter, `0`-waypoint `EMPTY_WAYLINE` export blocking, and streaming zip-bomb / path-traversal / XML guards |
| **17 Verified Aircraft & Dock Profiles** | Mavic 3E / 3T / **3M** / **3TA (`payload=129`)**, Matrice 30 / 30T, **Matrice 3D / 3TD (Dock 2)**, Matrice 4E / 4T, **Matrice 4D / 4TD (Dock 3)**, Matrice 350 RTK (**H20 / H20T / H30T / P1**), plus a vendor-neutral Generic Open Drone profile |
| **Geodesy, 15' NGA EGM96 & GeoTIFF DEM/DSM** | WGS84 ↔ ECEF ↔ ENU tangent transforms, antimeridian (`±180°`) shortest-arc unwrapping, embedded **15-arcminute (`0.25°`, `721×1440`) public-domain U.S. NGA EGM96** grid (`17 U.S.C. § 105`, Catmull-Rom bicubic, **`0.0058 m` RMS**), client-side GeoTIFF DEM/DSM parser with bounded allocation & NoData round-trip, 5-mode altitude datum converter (`relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, `realTimeFollowSurface`), and full-leg terrain-following densification |
| **3D/2D Viewport & Flight Simulation** | CesiumJS (Apache-2.0) with `3D` / `2D` (`SCENE2D`) / `Top` views, offline procedural grid + Carto/OSM/Esri/custom XYZ basemaps, OGC 3D Tiles (`tileset.json`), local `.glb`/`.gltf` import (with visibility & fly-to controls), built-in procedural 3D Architectural Campus, `drillPick`-prioritized **ENU 3D & 2D Gizmo** (with safe mid-drag `Escape`/`Delete`/`Cmd+Z` cancel), live **Optical Camera FOV Frustum**, **FPV & Live-Sim FPV** flight camera, animated **3D Flight Playback** (`1x`–`5x`), field-coalesced **Undo/Redo (`Cmd/Ctrl+Z`)**, and mid-draw `Cmd+Z` vertex pop |
| **6-Domain Safety & Hardware Diagnostics** | Blocking `EMPTY_WAYLINE` (`0` WPs) + full-segment checks for `ALTITUDE_LIMIT`, `TERRAIN_CLEARANCE`, `SHUTTER_MOTION_BLUR`, `GIMBAL_LIMIT` (pitch & yaw), `NFZ_CONFLICT` (antimeridian-safe 2D segment-polygon interval + normalized AGL 3D overlap), and `BATTERY_ENDURANCE`, plus live 18/19-rule DJI Compliance Panel, interactive MSL Elevation Profile SVG, 3D NFZ volume editor, and capped-DOM Dual-File KMZ Inspector modal |
| **Persistence, Server Picker, Themes & i18n** | Immediate-flush Browser IndexedDB local multi-mission storage (`openwayline_db`), deduplicated 1-click sample presets (all 9 modes), optional REST server sync with interactive **Server Mission Picker** (and `404` stale-row eviction), Dark Tactical & Light Clean themes, complete English / 中文 UI parity, and Desktop (`1440×900`), Laptop (`1280×720`), Tablet (`768×1024`) & Mobile (`390×844`) responsive layouts |
| **Embeddable SDK & Dual-Stack Server** | `@open-wayline/sdk` (`ESM` + `UMD` `window.OpenWayline`, `exportKmz({ djiStrictMode })`, zero external runtime deps) + `@open-wayline/server` zero-DB dual-stack (`[::1]` + `127.0.0.1`) Node.js API (`/api/missions`, `/api/missions/:id/kmz?djiStrict=true`, `/api/kmz/validate?strictTemplate=true`, `/api/kmz/parse`, `/api/nfz`, `/api/models`), OpenAPI 3.1 contract, corrupt-JSON isolation, keyed concurrency mutex, and RFC 3986 AWS SigV4 S3 presigned URL adapter |

---

## Verified Performance & Quality (`v1.3.1`)

Verified automatically via `npm run verify` (`scripts/verify-all.mjs`, 7 end-to-end gates), `200 µs` V8 CPU/Heap/GC sampling, and Chrome WebGL 2.0 profiling on an Apple M1 (Node.js 22). See [`CHANGELOG.md`](./CHANGELOG.md) for full `v1.2.0 → v1.3.0 → v1.3.1` tables.

**Cold (uncached) computation**

| Operation | `v1.2.0` | `v1.3.1` | Speedup |
| :--- | :---: | :---: | :---: |
| Safety check: 4,000 waypoints × 60 no-fly zones | `484.7 ms` | **`2.4 ms`** | `~204x` |
| Plan 5,000-waypoint terrain-following survey (`128×128` DEM, 60 NFZs) | `380.1 ms` *(3k)* | **`2.9 ms`** *(5k)* | `>60x` (`-40%` heap vs `v1.3.0`) |
| DJI 19-rule strict compliance check, 5,000 waypoints (25.6 MiB XML) | `1,327.7 ms` | **`63.4 ms`** | `~21x` (`1.38 MB` heap, `-95%`) |
| Compile strict KMZ end to end, 5,000 waypoints | `1,647.0 ms` | **`70.1 ms`** | `~23x` (native `zlib` `#1`) |
| Parse strict DJI KMZ, 5,000 waypoints | `1,390.5 ms` | **`114.5 ms`** | `~12x` |

**Interactive, browser & server paths**

| Operation | `v1.2.0` / `v1.3.0` | `v1.3.1` | Improvement |
| :--- | :---: | :---: | :---: |
| Chrome rapid edits (4,951-WP 3D): Main / Worker active CPU | `2,271 / 904 ms` *(v1.3.0)* | **`1,617 / 559 ms`** | `-29% / -38%` (SoA zero-copy IPC) |
| Chrome `Scene.render` live-scrub p95 (4,951-WP 3D) | `10.8 ms` *(v1.3.0)* | **`6.7 ms`** | `-38%` (deduplicated VBOs) |
| Idle WebGL frames while the scene is stationary (2 s) | `120` *(v1.2.0)* | **`0`** | 100% saved (`0` memory leaks) |
| Waypoint list DOM nodes, 5,000 waypoints | `+90,013` *(v1.2.0)* | **`+266`** | `~338x` fewer |
| Optional server 20-way concurrent mixed HTTP storm | `439.3 req/s` *(v1.3.0)* | **`849.1 req/s`** | `1.93x` (OS TCP `writev` `#1`) |
| Optional server repeat KMZ download, 20 concurrent clients | `844.4 ms` *(v1.2.0)* | **`1.9 ms`** | `~453x` (coherent LRU cache) |

**Quality gates**

| Metric | Measured Result |
| :--- | :--- |
| **7-Gate `npm run verify` Harness** | **`7/7` gates PASS** in `~23.4 s` from a clean rebuild (Doctor, Build/Typecheck/8 Artifacts, `106/106` Vitest, `288/288` DJI Matrix + Round-Trips, `250`-case Seeded Fuzzer, `4`-package `npm pack` check, Clean-Room/SPDX/Links audit) |
| **DJI Real-Hardware Compliance Matrix** | **`288/288` PASS (`100/100`, `18/18` & `19/19` rules)** + strict, legacy & mountain-AGL round-trips |
| **Embedded 15' U.S. NGA EGM96 Geoid Grid** | **`0.0058 m`** global RMS (`0.01 m` max, `721×1440` `0.25°`, ~468 KB DEFLATE, Public Domain `17 U.S.C. § 105`) |
| **Workspace Unit & Integration Suite** | **`106/106` PASS** (`53 core + 7 worker + 13 sdk + 18 server + 15 web`) |
| **Clean-Room & Dependency Hygiene** | **`303`** unique third-party packages — **100% permissive OSS**, **`0`** GPL/AGPL/proprietary packages, **`0`** binary blobs |

---

## Monorepo Layout

```text
open-wayline/
├── packages/
│   ├── core/          # @open-wayline/core   — Pure TS geodesy, 15' NGA EGM96, 17 profiles, 9 planners, WPML 1.0.6 compiler/parser, 18+1-rule DJI linter, FOV math, 6-domain safety validator
│   ├── worker/        # @open-wayline/worker — Dedicated Web Worker runtime, microtask burst coalescing, Latest-Wins cancellation & resilient fallback
│   └── sdk/           # @open-wayline/sdk    — Zero-dependency ESM + UMD iframe postMessage embedding SDK & child bridge
├── apps/
│   ├── web/           # @open-wayline/web    — Vue 3 + TypeScript + CesiumJS 3D/2D Wayline Workbench
│   └── server/        # @open-wayline/server — Optional dual-stack Node.js mission & stateless KMZ/DJI validation server + OpenAPI 3.1
├── examples/
│   └── embed-host.html # Standalone vanilla HTML host demonstrating UMD SDK & Strict DJI KMZ export
├── scripts/
│   └── verify-all.mjs  # 7-gate deterministic verification suite (`npm run verify`)
├── docs/
│   ├── architecture.md
│   ├── wpml-spec-coverage.md
│   ├── sdk-embedding.md
│   └── images/        # Verified showcase screenshots
└── .github/
    ├── workflows/ci.yml # Node 20 & 22 build/test/verify matrix + clean-room/SPDX license audit
    ├── ISSUE_TEMPLATE/
    └── PULL_REQUEST_TEMPLATE.md
```

---

## Quick Start

**Requirements**: Node.js `>= 20` and `npm`.

```bash
# 1. Install all workspace dependencies
npm install

# 2. Build all packages and applications (core, worker, sdk, server, web)
npm run build

# 3. Launch the 3D Web Workbench (zero backend required)
npm run dev:web
# -> Open http://localhost:5173
```

### Optional: Start the Dual-Stack Validation & Mission Server

```bash
npm run dev:server
# -> Listens dual-stack on http://localhost:3100/api (both [::1] and 127.0.0.1; stores data in .openwayline-data/)
# -> Health check:       GET  http://localhost:3100/api/health
# -> OpenAPI 3.1:        GET  http://localhost:3100/api/openapi.yaml
# -> Strict DJI KMZ:     GET  http://localhost:3100/api/missions/:id/kmz?djiStrict=true
# -> Strict KMZ Linter:  POST http://localhost:3100/api/kmz/validate?strictTemplate=true
```

### Try the Embeddable SDK Demo (`examples/embed-host.html`)

```bash
# Terminal 1: Preview the built 3D workbench on port 4173
npm run preview --workspace=@open-wayline/web

# Terminal 2: Serve the repository root on port 8080 (Python or any static HTTP server)
python3 -m http.server 8080

# Open in browser:
# http://localhost:8080/examples/embed-host.html?editorUrl=http://localhost:4173/
```

### Typecheck, Test & Run the 7-Gate Verification Suite

```bash
npm run typecheck
npm test          # Runs 106/106 Vitest unit & integration tests across all 5 workspaces
npm run verify    # Runs all 7 deterministic release gates (build, tests, 288 DJI matrix, 250 fuzzer, npm pack, clean-room/SPDX audit)
```

---

## Documentation & Community Governance

- **System Architecture**: [`docs/architecture.md`](./docs/architecture.md)
- **WPML 1.0.6 Spec Coverage & 18+1-Rule Hardware Linter**: [`docs/wpml-spec-coverage.md`](./docs/wpml-spec-coverage.md)
- **SDK Embedding Guide (HTML / Vue / React / Java / Go)**: [`docs/sdk-embedding.md`](./docs/sdk-embedding.md)
- **REST API OpenAPI 3.1 Contract**: [`apps/server/openapi.yaml`](./apps/server/openapi.yaml)
- **Clean-Room Compliance Statement**: [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md)
- **Third-Party Open-Source Notices**: [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)
- **Contributing Guide**: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- **Security Policy**: [`SECURITY.md`](./SECURITY.md)
- **Code of Conduct**: [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)
- **Changelog**: [`CHANGELOG.md`](./CHANGELOG.md)

---

<a id="中文说明"></a>

## 中文说明

**OpenWayline `v1.3.1`** 是一个 **100% 净室（Clean-Room）自研、MIT 协议开源**的浏览器优先三维无人机航线规划工作台、真机级 WPML 1.0.6 `.kmz` 双向编译器与可嵌入 SDK。

### 核心设计特点

- **大规模航线高性能（`v1.3.1`）**：基于真实 V8 采样剖析与 Chrome WebGL 2.0 实测优化，在输出完全等价的前提下大幅压低 CPU、堆内存与 GC 开销—4,000 航点对 60 个禁飞区安全校验约 `2.4 ms`，5,000 航点严格模式 KMZ 编译约 `70 ms`（已触及原生 C `zlib` 底线），合规检查堆内存直降 `95%`（仅 `1.38 MB`），可选服务端 20 并发混合吞吐达 `849 req/s`，Worker 零拷贝 SoA 传输显著降低高频编辑 CPU，静止三维画面 0 帧耗电且 0 内存泄漏。
- **真机与无人值守机场 WPML 1.0.6 精度与无损往返**：
  - 覆盖 **17 款已验证机型与载荷**（含 **Mavic 3E/3T/3M/3TA(`payload=129`)**、**Matrice 30/30T**、**Matrice 3D/3TD（机场 2）**、**Matrice 4E/4T**、**Matrice 4D/4TD（机场 3）**、**Matrice 350 RTK + H20/H20T/H30T/P1** 及开放通用机型），机场机型界面带 `机场 / Dock` 标识；
  - 内置公有领域 **15 角分（`0.25°`，`721×1440`）美国 NGA EGM96** 高精度大地水准面模型（`17 U.S.C. § 105`，全局 RMS 误差仅 **`0.0058 m`**，零外部文件离线可用）与跨 **`±180°` 日界线**球面几何支持；
  - 编译期严格执行真机运动学不变量（`>= 0.6 m` 三维相邻航点去重、首尾航点停顿转弯且阻尼为 `0`、相邻曲线转弯阻尼之和 `< 航段长度`、`[1, maxSpeed]` 航速钳位、`<wpml:isRisky>0</wpml:isRisky>` 与 `<wpml:payloadParam>`）；
  - 内置独立 **18+1 项真机合规校验器（`validateDjiWpmlCompliance`）** 与 **严格大疆导出模式（`djiStrictMode`，去除 `<ExtendedData>`、仅输出官方模板）**，通过 **288/288** 机型×航线严格合规矩阵以及全 9 类航线（含山地 `aboveGroundLevel` 与立面 `facade` 几何参数反推）严格模式往返重编译验证。
- **浏览器本地实时算力（零后端即可使用）**：全部 9 种航线几何规划、弓字形多边形切割、15' EGM96 / GeoTIFF 仿地高程采样、六维飞行安全护栏、真机合规检视与 `.kmz` 打包/解包均运行在独立 **Web Worker** 线程中（支持微任务突发合并、Latest-Wins 取消、Transferable 零拷贝与异常自动回退）。编辑时仅在 Worker 中执行轻量规划，完整 KMZ 只在打开检视器或导出时生成；三维场景采用池化图元与按需渲染，长列表与表格仅渲染可见行。实测 5,000 航点编辑到画面刷新约 **30 ms**，3,089 航点仿地 + 60 禁飞区重新规划约 **12 ms**。
- **离线可用三维/二维地球（无需 Cesium Ion Token）**：默认关闭 Cesium Ion 在线请求，支持 `3D` / `2D` 正交 / `Top` 俯视切换，内置离线程序化战术网格底图与多源图源切换，自带程序化生成的 **3D 建筑示范园区（Demo 3D Architectural Campus）**，同时支持加载外部 **OGC 3D Tiles (`tileset.json`)**、本地 **`.glb`/`.gltf`** 模型（支持显隐切换与一键定位）与 **GeoTIFF (`.tif`)** 高程栅格。
- **全系 7 大作业模式 / 9 种规划模板**：
  1. **航点航线 (`waypoint`)**：点击/拖拽布置航点、行内动作参数编辑（拍照、定向拍照、云台旋转、变焦、录屏、悬停、偏航、全景）与按字段合并的连续撤销/重做（`Cmd/Ctrl+Z`）。
  2. **面状测绘 (`mapping2d` / `mapping3d`)**：二维正射与五向倾斜摄影（支持凹多边形分段扫描与绘制中途 `Cmd+Z` 逐顶点回退），支持 **等距连拍 (`multipleDistance`) / 定时连拍 (`multipleTiming`)** 与 **航点悬停拍照 (`Hover & Stop`)** 实时切换。
  3. **带状走廊 (`mappingStrip`)**：沿中心折线左右外扩缓冲并按 `cuttingDistance` 自动分段，支持等距/定时连拍与悬停切换。
  4. **立面/斜面扫描 (`facade`)**：输出官方 `mapping2d + facadeWaylineEnable=1`，支持正/负倾角法向等距贴面飞行与严格 KMZ 往返反推。
  5. **几何体环绕 (`mappingPrism` / `mappingCylinder`)**：棱柱/圆柱分层环绕拍照并支持顶部补拍。
  6. **3D 表面包络精细巡检 (`surfaceInspect`)**：默认生成通用 `gimbalRotate` + `takePhoto`（无需外部参考图，所有 WPML 1.0.6 机型直接执飞），亦支持按需开启 `orientedShoot`。
  7. **AI 目标巡逻 (`targetDetection`)**：支持配置巡检目标类型与悬停扫描动作。
- **三维/二维精细交互、空航线保护与双栈可嵌入后端**：
  - 程序化 `scene.drillPick` 优先拾取 **ENU 三维与 `2D` 正交拖拽手柄（Gizmo）**（支持拖拽中途按 `Escape`/`Delete`/`Cmd+Z` 安全回滚）、相机光学视锥体（FOV）、**飞行回放实时第一视角追踪（Live-Sim FPV）**与 `1x–5x` 3D 飞行回放；
  - `0` 航点空航线（`EMPTY_WAYLINE`）全链路导出/执飞阻断保护、流式 `.kmz` 解压防 ZIP 炸弹/路径穿越校验、全航段 DEM 地形净空扫描、跨日界线 + 统一 AGL 禁飞区三维高度校验、大文件无卡顿源码检视器与实时中文真机合规面板；
  - `@open-wayline/sdk`（ESM + UMD `window.OpenWayline`，支持 `exportKmz({ djiStrictMode: true })`）与 `@open-wayline/server`（默认 IPv4 `127.0.0.1` + IPv6 `[::1]` 双栈监听、磁盘损坏 JSON 隔离自愈、服务端任务选择器与 `404` 自动剔除、OpenAPI 3.1、RFC 3986 S3 SigV4 预签名直传）。

### 快速启动与一键 7 门禁验证

需要 **Node.js `>= 20`** 与 `npm`：

```bash
# 1. 安装工作区全部依赖
npm install

# 2. 构建全部包与应用
npm run build

# 3. 启动三维航线工作台（无需启动后端）
npm run dev:web
# 浏览器访问 http://localhost:5173

# 4. （可选）启动本地双栈任务管理与 KMZ/DJI 合规校验服务
npm run dev:server
# 默认同时监听 http://localhost:3100/api ([::1] 与 127.0.0.1)，数据保存在 .openwayline-data/

# 5. 运行全量类型检查、106 项测试与 7 道发布验证门禁
npm run typecheck
npm test
npm run verify
```

### 第三方平台嵌入示例

```bash
# 终端 1：启动构建后的前端预览服务（端口 4173）
npm run preview --workspace=@open-wayline/web

# 终端 2：以静态 HTTP 服务暴露仓库根目录（端口 8080）
python3 -m http.server 8080

# 浏览器访问：
# http://localhost:8080/examples/embed-host.html?editorUrl=http://localhost:4173/
```

---

## Clean-Room Provenance & License

- **License**: [MIT License](./LICENSE) — Copyright © 2026 OpenWayline Contributors.
- **Compliance**: 100% original clean-room implementation based exclusively on public open specifications (DJI Open WPML 1.0.6, OGC KML 2.2, OGC 3D Tiles, glTF 2.0, WGS84 / Public-Domain 15' U.S. NGA EGM96 `17 U.S.C. § 105`, GeoTIFF) and permissive open-source packages (MIT, Apache-2.0, BSD, ISC, CC0). See [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- **Non-Affiliation**: OpenWayline is an independent community open-source project and is not affiliated with, endorsed by, or sponsored by SZ DJI Technology Co., Ltd.
