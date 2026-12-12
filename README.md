# OpenWayline

**100% Clean-Room, MIT-Licensed, Browser-First 3D Drone Wayline Workbench, WPML 1.0.6 Compiler & Embeddable SDK**

[English](#english) · [中文说明](#中文说明) · [Architecture](./docs/architecture.md) · [WPML 1.0.6 Spec](./docs/wpml-spec-coverage.md) · [SDK Embedding](./docs/sdk-embedding.md) · [Clean-Room Statement](./CLEAN_ROOM_STATEMENT.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![WPML 1.0.6](https://img.shields.io/badge/Protocol-WPML%201.0.6-0ea5e9.svg)](./docs/wpml-spec-coverage.md)
[![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20-22c55e.svg)](#quick-start)

---

<a id="english"></a>

## Why OpenWayline?

OpenWayline is an open-source 3D drone mission planner built from scratch on open geospatial standards (**DJI Open WPML 1.0.6**, **OGC KML 2.2**, **OGC 3D Tiles**, **glTF 2.0**, **WGS84/EGM96**, and **GeoTIFF**).

- **Zero backend required to plan & export**: All mission planners, geodesy, GeoTIFF terrain sampling, 6-domain safety checks, and `.kmz` compilation run locally inside a browser **Web Worker** at 60fps.
- **Zero Cesium Ion token required**: Works fully offline out of the box with a built-in procedural tactical grid basemap, a procedural **Demo 3D Architectural Campus**, and switchable open tile layers.
- **Single Source of Truth (`@open-wayline/core`)**: The exact same pure-TypeScript compiler runs in the browser Web Worker, automated tests, and the optional validation server—eliminating client/server schema drift.
- **Drop-in enterprise embedding (`@open-wayline/sdk`)**: Embed the full 3D workbench in Vue, React, Angular, plain HTML, or Java Spring Boot / Go portals via an origin-verified `iframe` `postMessage` bridge (ESM + UMD `window.OpenWayline`).
- **100% Clean-Room & Permissive OSS**: MIT-licensed original code with zero proprietary binaries, zero copied 3D models, and 100% permissive dependencies (see [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)).

---

## Core Capabilities

| Area | What Is Included |
| :--- | :--- |
| **7 Mission Modes (9 Planner Templates)** | Waypoint (`waypoint`), Area 2D Ortho (`mapping2d`), Area 3D 5-Way Oblique (`mapping3d`), Corridor Strip (`mappingStrip`), Building/Dam Facade (`facade`), Solid Prism Orbit (`mappingPrism`), Solid Cylinder Orbit (`mappingCylinder`), 3D Surface Envelope Inspection (`surfaceInspect`, compiled to universal WPML `waypoint` with `orientedShoot`), and AI Patrol (`targetDetection`) |
| **Bidirectional WPML 1.0.6 `.kmz`** | Generates and round-trip parses standard `.kmz` ZIP archives (`wpmz/template.kml` + `wpmz/waylines.wpml`), including external third-party `.kmz` files |
| **14 Public Aircraft & Payload Profiles** | Matrice 30/30T, Mavic 3E/3T/3TA, Matrice 3D/3TD, Matrice 4E/4T, Matrice 4D/4TD, Matrice 350 RTK (H20 / P1), plus a vendor-neutral Generic Open Drone profile |
| **Geodesy, EGM96 & GeoTIFF DEM/DSM** | WGS84 ↔ ENU tangent transforms, embedded mathematical EGM96 geoid undulation model, client-side GeoTIFF DEM/DSM parser, 5-mode altitude datum converter (`relativeToStartPoint`, `EGM96`, `WGS84`, `aboveGroundLevel`, `realTimeFollowSurface`), and terrain-following waypoint densification |
| **3D Viewport & Building-Aware Tools** | CesiumJS (Apache-2.0) with offline procedural grid + Carto/OSM/Esri/custom XYZ basemaps, OGC 3D Tiles (`tileset.json`), local `.glb`/`.gltf` import, built-in procedural 3D Architectural Campus, procedural **ENU 3D Gizmo**, live **Optical Camera FOV Frustum**, **FPV Virtual Drone View**, and animated **3D Flight Playback** |
| **6-Domain Pre-Flight Safety Validator** | Real-time checks for `ALTITUDE_LIMIT`, `TERRAIN_CLEARANCE`, `SHUTTER_MOTION_BLUR`, `GIMBAL_LIMIT`, `NFZ_CONFLICT`, and `BATTERY_ENDURANCE`, plus interactive SVG Elevation Profile, 3D NFZ volume editor, and live Dual-File KMZ Inspector modal |
| **Persistence, Themes & i18n** | Browser IndexedDB local multi-mission storage, 1-click sample mission presets, optional REST server sync, Dark Tactical & Light Clean themes, English / 中文 UI switcher, desktop & mobile responsive layouts |
| **Embeddable SDK & Optional Server** | `@open-wayline/sdk` (`ESM` + `UMD` `window.OpenWayline`) + `@open-wayline/server` zero-DB Node.js API (`/api/missions`, `/api/kmz/validate`, `/api/kmz/parse`, `/api/nfz`, `/api/models`), OpenAPI 3.1 spec, and pluggable S3 SigV4 presigned URL adapter |

---

## Monorepo Layout

```text
open-wayline/
├── packages/
│   ├── core/          # @open-wayline/core   — Pure TS geodesy, 14 drone profiles, 9 planners, WPML 1.0.6 KMZ compiler/parser, FOV math, 6-domain safety validator
│   ├── worker/        # @open-wayline/worker — Dedicated Web Worker runtime & Latest-Wins WaylineWorkerClient (with sync fallback in Node/tests)
│   └── sdk/           # @open-wayline/sdk    — Zero-dependency ESM + UMD iframe postMessage embedding SDK & child bridge
├── apps/
│   ├── web/           # @open-wayline/web    — Vue 3 + TypeScript + CesiumJS 3D Wayline Workbench
│   └── server/        # @open-wayline/server — Optional lightweight Node.js mission & stateless KMZ validation server + OpenAPI 3.1
├── examples/
│   └── embed-host.html # Standalone vanilla HTML host demonstrating UMD SDK embedding
└── docs/
    ├── architecture.md
    ├── wpml-spec-coverage.md
    └── sdk-embedding.md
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

## Documentation

- **System Architecture**: [`docs/architecture.md`](./docs/architecture.md)
- **WPML 1.0.6 Spec Coverage & Compiler Mapping**: [`docs/wpml-spec-coverage.md`](./docs/wpml-spec-coverage.md)
- **SDK Embedding Guide (HTML / Vue / React / Java / Go)**: [`docs/sdk-embedding.md`](./docs/sdk-embedding.md)
- **REST API OpenAPI 3.1 Contract**: [`apps/server/openapi.yaml`](./apps/server/openapi.yaml)
- **Clean-Room Compliance Statement**: [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md)
- **Third-Party Open-Source Notices**: [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)
- **Changelog**: [`CHANGELOG.md`](./CHANGELOG.md)

---

<a id="中文说明"></a>

## 中文说明

**OpenWayline** 是一个 **100% 净室（Clean-Room）自研、MIT 协议开源**的浏览器优先三维无人机航线规划工作台、WPML 1.0.6 `.kmz` 双向编译器与可嵌入 SDK。

### 核心设计特点

- **浏览器本地实时算力（零后端即可使用）**：所有航线几何规划、弓字形多边形切割、EGM96/GeoTIFF 仿地高程采样、六维飞行安全护栏与 `.kmz` 打包/解包均运行在独立 **Web Worker** 线程中（支持 Latest-Wins 过期请求取消与 Transferable 零拷贝传输），拖拽编辑全程 0 网络延迟、保持 60fps 流畅体验。
- **离线可用三维地球（无需 Cesium Ion Token）**：默认关闭 Cesium Ion 在线请求，内置离线程序化战术网格底图与多源图源切换，并自带程序化生成的 **3D 建筑示范园区（Demo 3D Architectural Campus）**，同时支持加载外部 **OGC 3D Tiles (`tileset.json`)**、本地 **`.glb`/`.gltf`** 模型与 **GeoTIFF (`.tif`)** 高程栅格。
- **全系 7 大作业模式 / 9 种规划模板**：
  1. **航点航线 (`waypoint`)**：点击/拖拽布置航点、多动作组编排（拍照、定向拍照、云台旋转、变焦、录屏、悬停、偏航、全景）。
  2. **面状测绘 (`mapping2d` / `mapping3d`)**：二维正射与五向倾斜摄影，按 GSD / 重叠率 / 航向角自动计算航线间距与最高防模糊航速。
  3. **带状走廊 (`mappingStrip`)**：沿中心折线左右外扩缓冲并按 `cuttingDistance` 自动分段，适用于河道、公路与管线巡检。
  4. **立面/斜面扫描 (`facade`)**：沿建筑墙面或坝体基线生成水平/垂直扫描条带，镜头法向对准被测面。
  5. **几何体环绕 (`mappingPrism` / `mappingCylinder`)**：棱柱/圆柱分层环绕拍照并支持顶部补拍。
  6. **3D 表面包络精细巡检 (`surfaceInspect`)**：围绕 3D 建筑包络生成法向安全视角与 `orientedShoot` 动作，直接编译为通用 WPML `waypoint`，兼容所有标准 WPML 1.0.6 飞行器。
  7. **AI 目标巡逻 (`targetDetection`)**：支持配置巡检目标类型与悬停扫描动作。
- **三维交互与飞行预演**：内置纯程序化 **ENU 局部三维拖拽手柄（Gizmo）**、基于真实 CMOS 传感器与焦距计算的**相机光学视锥体（FOV Frustum）**、**第一视角虚拟无人机相机预览（FPV）**以及带实时遥测 HUD 的 **3D 航线飞行回放**。
- **六维航前安全护栏与诊断工具**：实时校验高度限制、地形净空、快门运动模糊、云台机械限位、禁飞区（NFZ）冲突与电池续航；提供交互式高程剖面图（SVG）、三维禁飞区编辑以及 `template.kml` / `waylines.wpml` 双文件源码检视器。
- **轻量可嵌入 SDK 与可选后端**：
  - `@open-wayline/sdk` 同时产出 ESM 与 UMD（`window.OpenWayline`）产物，基于严格 Origin 校验的 `iframe` `postMessage` 协议，可零侵入嵌入 Vue、React、纯 HTML 或 Java Spring Boot / Go 业务平台。
  - `@open-wayline/server` 基于零外部数据库的轻量 Node.js 服务，复用同一套 `@open-wayline/core` 内核实现无状态 `.kmz` 校验/解析与任务存储，附带完整的 **OpenAPI 3.1** 契约（`apps/server/openapi.yaml`）与可插拔 S3 SigV4 预签名直传适配器。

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

# 5. 运行全量类型检查与单元测试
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
- **Compliance**: 100% original clean-room implementation based exclusively on public open specifications (DJI Open WPML 1.0.6, OGC KML 2.2, OGC 3D Tiles, glTF 2.0, WGS84/EGM96, GeoTIFF) and permissive open-source packages (MIT, Apache-2.0, BSD, ISC, CC0). See [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- **Non-Affiliation**: OpenWayline is an independent community open-source project and is not affiliated with, endorsed by, or sponsored by SZ DJI Technology Co., Ltd.
