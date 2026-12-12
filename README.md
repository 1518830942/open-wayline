# OpenWayline

**100% Clean-Room, MIT-Licensed, Browser-First 3D Drone Wayline Workbench, WPML 1.0.6 Compiler & Embeddable SDK**

[English](#english) · [中文说明](#中文说明) · [Architecture](./docs/architecture.md) · [WPML 1.0.6 Spec](./docs/wpml-spec-coverage.md) · [SDK Embedding](./docs/sdk-embedding.md) · [Clean-Room Statement](./CLEAN_ROOM_STATEMENT.md)

[![Release v1.0.0](https://img.shields.io/badge/Release-v1.0.0-2563eb.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![WPML 1.0.6](https://img.shields.io/badge/Protocol-WPML%201.0.6-0ea5e9.svg)](./docs/wpml-spec-coverage.md)
[![CI](https://img.shields.io/badge/CI-GitHub%20Actions-16a34a.svg)](./.github/workflows/ci.yml)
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

OpenWayline is an open-source 3D drone mission planner built from scratch on open geospatial standards (**DJI Open WPML 1.0.6**, **OGC KML 2.2**, **OGC 3D Tiles**, **glTF 2.0**, **WGS84 / NGA EGM96**, and **GeoTIFF**).

- **Zero backend required to plan & export**: All 9 mission planners, 1°×1° NGA EGM96 geodesy, GeoTIFF terrain sampling, 6-domain safety checks, and `.kmz` compilation run locally inside a browser **Web Worker** at up to 60fps.
- **Zero Cesium Ion token required**: Works 100% offline out of the box with a procedural tactical grid basemap, a procedural **Demo 3D Architectural Campus**, and switchable open tile layers.
- **Single Source of Truth (`@open-wayline/core`)**: The exact same pure-TypeScript compiler runs in the browser Web Worker, automated tests, and the optional validation server—eliminating client/server schema drift.
- **Drop-in enterprise embedding (`@open-wayline/sdk`)**: Embed the full 3D workbench in Vue, React, Angular, plain HTML, or Java Spring Boot / Go portals via an origin-verified `iframe` `postMessage` bridge (`ESM` + `UMD` `window.OpenWayline`).
- **100% Clean-Room & Permissive OSS**: MIT-licensed original code with zero proprietary binaries, zero copied 3D models, and 100% permissive dependencies (see [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).

---

## Core Capabilities

| Area | What Is Included |
| :--- | :--- |
| **7 Mission Modes (9 Planner Templates)** | Waypoint (`waypoint`), Area 2D Ortho (`mapping2d`), Area 3D 5-Way Oblique (`mapping3d`), Corridor Strip (`mappingStrip`), Building/Dam Facade (`facade`), Solid Prism Orbit (`mappingPrism`), Solid Cylinder Orbit (`mappingCylinder`), 3D Surface Envelope Inspection (`surfaceInspect`, compiled to universal WPML `waypoint` with `orientedShoot`), and AI Patrol (`targetDetection`) |
| **Bidirectional WPML 1.0.6 `.kmz`** | Generates and round-trip parses standard `.kmz` ZIP archives (`wpmz/template.kml` + `wpmz/waylines.wpml`), including external third-party `.kmz` files, with streaming zip-bomb, entry-count, path-traversal, and XML validation guards |
| **14 Public Aircraft & Payload Profiles** | Matrice 30/30T, Mavic 3E/3T/3TA, Matrice 3D/3TD, Matrice 4E/4T, Matrice 4D/4TD, Matrice 350 RTK (H20 / P1), plus a vendor-neutral Generic Open Drone profile |
| **Geodesy, EGM96 & GeoTIFF DEM/DSM** | WGS84 ↔ ECEF ↔ ENU tangent transforms, embedded **1°×1° public-domain NGA EGM96** grid (`181×360`, Catmull-Rom bicubic interpolation, ~0.35 m global RMS), client-side GeoTIFF DEM/DSM parser with bounded allocation & NoData round-trip, 5-mode altitude datum converter (`relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, `realTimeFollowSurface`), and terrain-following waypoint densification |
| **3D Viewport & Building-Aware Tools** | CesiumJS (Apache-2.0) with offline procedural grid + Carto/OSM/Esri/custom XYZ basemaps, OGC 3D Tiles (`tileset.json`), local `.glb`/`.gltf` import, built-in procedural 3D Architectural Campus, `drillPick`-prioritized procedural **ENU 3D Gizmo**, live **Optical Camera FOV Frustum**, **FPV Virtual Drone View**, animated **3D Flight Playback**, Undo/Redo (`Cmd/Ctrl+Z`), and keyboard shortcuts (`Escape`/`Delete`) |
| **6-Domain Pre-Flight Safety Validator** | Full-segment checks for `ALTITUDE_LIMIT`, `TERRAIN_CLEARANCE` (every leg scanned against DEM), `SHUTTER_MOTION_BLUR`, `GIMBAL_LIMIT` (pitch & yaw), `NFZ_CONFLICT` (exact 2D segment-polygon interval + 3D altitude overlap), and `BATTERY_ENDURANCE`, plus interactive MSL Elevation Profile SVG, 3D NFZ volume editor, and capped-DOM Dual-File KMZ Inspector modal |
| **Persistence, Themes & i18n** | Browser IndexedDB local multi-mission storage (`openwayline_db`), 1-click sample mission presets (all 9 modes), optional REST server auto-probe sync, Dark Tactical & Light Clean themes, complete English / 中文 UI parity, and Desktop (`1440×900`), Laptop (`1280×720`) & Mobile (`390×844`) responsive layouts |
| **Embeddable SDK & Optional Server** | `@open-wayline/sdk` (`ESM` + `UMD` `window.OpenWayline`, zero external runtime deps) + `@open-wayline/server` zero-DB Node.js API (`/api/missions`, `/api/kmz/validate`, `/api/kmz/parse`, `/api/nfz`, `/api/models`), OpenAPI 3.1 contract, keyed concurrency mutex, and hardened AWS SigV4 S3 presigned URL adapter |

---

## Verified Performance & Quality (`v1.0.0`)

Measured against built production bundles in Node.js 22 and headless Chrome (`vite preview` + live `@open-wayline/server`):

| Metric | Measured Result |
| :--- | :--- |
| **`planMission()` @ 2,000 waypoints** | **`~6.0 ms`** (4,000 WPs in `~10.2 ms`) |
| **`validateMissionSafety()` @ 4,000 waypoints** | **`~1.5 ms`** (`O(N)` full-leg DEM + 3D NFZ scan) |
| **`compileMissionToKmz()` @ 2,000 waypoints** | **`~88 ms`** (streaming DEFLATE `.kmz`) |
| **839-WP DEM + AGL Slider Drag (Chrome)** | **`57.6–60.0 FPS`**, `p95 16.8 ms`, **`0` Long Tasks**, 100% Web Worker offload |
| **KMZ XML Inspector (`~1.7 MB` `waylines.wpml`)** | **`1,222` DOM spans**, **`0` Long Tasks** (capped preview + raw toggle) |
| **Embedded 1°×1° NGA EGM96 Geoid Grid** | **`~0.35 m`** global RMS error (~43 KB DEFLATE, zero external files) |
| **Automated Verification Suite** | **`66/66`** Vitest unit/integration tests + **`19/19`** live API & Chrome E2E checks + **`9/9`** independent Python WPML 1.0.6 KMZ checks |
| **Clean-Room & Dependency Hygiene** | **`303`** unique third-party packages — **100% permissive OSS**, **`0`** GPL/AGPL/proprietary packages, **`0`** binary blobs |

---

## Monorepo Layout

```text
open-wayline/
├── packages/
│   ├── core/          # @open-wayline/core   — Pure TS geodesy, 1°×1° EGM96, 14 drone profiles, 9 planners, WPML 1.0.6 KMZ compiler/parser, FOV math, 6-domain safety validator
│   ├── worker/        # @open-wayline/worker — Dedicated Web Worker runtime, microtask burst coalescing, Latest-Wins cancellation & resilient fallback
│   └── sdk/           # @open-wayline/sdk    — Zero-dependency ESM + UMD iframe postMessage embedding SDK & child bridge
├── apps/
│   ├── web/           # @open-wayline/web    — Vue 3 + TypeScript + CesiumJS 3D Wayline Workbench
│   └── server/        # @open-wayline/server — Optional lightweight Node.js mission & stateless KMZ validation server + OpenAPI 3.1
├── examples/
│   └── embed-host.html # Standalone vanilla HTML host demonstrating UMD SDK embedding
├── docs/
│   ├── architecture.md
│   ├── wpml-spec-coverage.md
│   ├── sdk-embedding.md
│   └── images/        # Verified v1.0.0 showcase screenshots
└── .github/
    ├── workflows/ci.yml # Node 20 & 22 build/test matrix + clean-room/SPDX license audit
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

### Optional: Start the Lightweight Validation & Mission Server

```bash
npm run dev:server
# -> Listens on http://localhost:3100/api (zero external DB; stores data in .openwayline-data/)
# -> Health check:  GET http://localhost:3100/api/health
# -> OpenAPI 3.1:   GET http://localhost:3100/api/openapi.yaml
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

### Typecheck & Run Automated Tests

```bash
npm run typecheck
npm test
```

---

## Documentation & Community Governance

- **System Architecture**: [`docs/architecture.md`](./docs/architecture.md)
- **WPML 1.0.6 Spec Coverage & Compiler Mapping**: [`docs/wpml-spec-coverage.md`](./docs/wpml-spec-coverage.md)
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

**OpenWayline `v1.0.0`** 是一个 **100% 净室（Clean-Room）自研、MIT 协议开源**的浏览器优先三维无人机航线规划工作台、WPML 1.0.6 `.kmz` 双向编译器与可嵌入 SDK。

### 核心设计特点

- **浏览器本地实时算力（零后端即可使用）**：全部 9 种航线几何规划、弓字形多边形切割、内置 **1°×1° NGA EGM96** 大地水准面插值（~0.35 m 全球 RMS）、GeoTIFF 仿地高程采样、六维飞行安全护栏与 `.kmz` 打包/解包均在独立 **Web Worker** 线程中运行（支持微任务突发合并、Latest-Wins 取消、Transferable 零拷贝与异常自动回退）。实测 839 航点叠加 DEM 仿地实时拖动滑块可达 **57.6–60.0 FPS、0 次主线程长任务**。
- **离线可用三维地球（无需 Cesium Ion Token）**：默认关闭 Cesium Ion 在线请求，内置离线程序化战术网格底图与多源图源切换，自带程序化生成的 **3D 建筑示范园区（Demo 3D Architectural Campus）**，同时支持加载外部 **OGC 3D Tiles (`tileset.json`)**、本地 **`.glb`/`.gltf`** 模型与 **GeoTIFF (`.tif`)** 高程栅格。
- **全系 7 大作业模式 / 9 种规划模板**：
  1. **航点航线 (`waypoint`)**：点击/拖拽布置航点、行内动作参数编辑（拍照、定向拍照、云台旋转、变焦、录屏、悬停、偏航、全景）与撤销/重做（`Cmd/Ctrl+Z`）。
  2. **面状测绘 (`mapping2d` / `mapping3d`)**：二维正射与五向倾斜摄影（支持凹多边形分段扫描），按 GSD / 重叠率 / 航向角自动计算航线间距与最高防模糊航速。
  3. **带状走廊 (`mappingStrip`)**：沿中心折线左右外扩缓冲并按 `cuttingDistance` 自动分段，适用于河道、公路与管线巡检。
  4. **立面/斜面扫描 (`facade`)**：沿建筑墙面或坝体基线生成水平/垂直扫描条带，支持正/负倾角法向等距贴面飞行。
  5. **几何体环绕 (`mappingPrism` / `mappingCylinder`)**：棱柱/圆柱分层环绕拍照并支持顶部补拍。
  6. **3D 表面包络精细巡检 (`surfaceInspect`)**：围绕 3D 建筑包络生成法向安全视角与标准 `orientedShoot` 动作，编译为通用 WPML `waypoint`，兼容所有标准 WPML 1.0.6 飞行器。
  7. **AI 目标巡逻 (`targetDetection`)**：支持配置巡检目标类型与悬停扫描动作。
- **三维交互与飞行预演**：内置基于 `scene.drillPick` 优先拾取的程序化 **ENU 局部三维拖拽手柄（Gizmo）**、真实 CMOS 传感器**相机光学视锥体（FOV Frustum）**、**第一视角虚拟无人机相机预览（FPV）**以及带实时遥测 HUD 的 **3D 航线飞行回放**。
- **安全加固与诊断工具**：
  - 流式 `.kmz` 解压校验（严格限制压缩/解压体积、条目数、压缩比防 ZIP 炸弹、路径穿越与 XML 合法性校验）；
  - 全航段 DEM 地形净空扫描（突破剖面图采样数限制）、精确二维线段-多边形交集 + 三维高度区间 NFZ 校验、云台俯仰/偏航双轴限位校验与 6 域全中文安全诊断；
  - 交互式 MSL 高程剖面图（SVG）、三维禁飞区编辑以及大文件无卡顿 `template.kml` / `waylines.wpml` 双文件源码检视器。
- **轻量可嵌入 SDK 与可选后端**：
  - `@open-wayline/sdk` 同时产出 ESM 与 UMD（`window.OpenWayline`）产物，零外部运行时依赖，基于严格 `targetOrigin` / `parentOrigin` 与 `event.source` 校验的 `iframe` `postMessage` 协议，可零侵入嵌入 Vue、React、纯 HTML 或 Java Spring Boot / Go 业务平台。
  - `@open-wayline/server` 基于零外部数据库的轻量 Node.js 服务，复用同一套 `@open-wayline/core` 内核实现无状态 `.kmz` 校验/解析与任务存储，具备请求体上限拦截、防原型污染、按 ID 互斥锁、完整 **OpenAPI 3.1** 契约（`apps/server/openapi.yaml`）以及经过官方向量验证的 AWS SigV4 S3 预签名适配器。

### 快速启动

需要 **Node.js `>= 20`** 与 `npm`：

```bash
# 1. 安装工作区全部依赖
npm install

# 2. 构建全部包与应用
npm run build

# 3. 启动三维航线工作台（无需启动后端）
npm run dev:web
# 浏览器访问 http://localhost:5173

# 4. （可选）启动本地任务管理与 KMZ 校验服务
npm run dev:server
# 默认监听 http://localhost:3100/api，数据保存在 .openwayline-data/

# 5. 运行全量类型检查与单元测试（66/66）
npm run typecheck
npm test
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
- **Compliance**: 100% original clean-room implementation based exclusively on public open specifications (DJI Open WPML 1.0.6, OGC KML 2.2, OGC 3D Tiles, glTF 2.0, WGS84 / NGA EGM96, GeoTIFF) and permissive open-source packages (MIT, Apache-2.0, BSD, ISC, CC0). See [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- **Non-Affiliation**: OpenWayline is an independent community open-source project and is not affiliated with, endorsed by, or sponsored by SZ DJI Technology Co., Ltd.
