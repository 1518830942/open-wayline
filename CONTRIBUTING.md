# Contributing to OpenWayline

Thank you for your interest in contributing to **OpenWayline**!
We welcome bug reports, documentation improvements, drone profile additions, geometric planner enhancements, and UI/UX refinements that keep OpenWayline fast, reliable, and **100% clean-room MIT-licensed**.

---

## 1. Clean-Room & Licensing Rules (Mandatory)

Before submitting any pull request, please review [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md). All contributions must strictly satisfy:

1. **Original Clean-Room Code Only**: Every contribution must be authored from scratch using publicly documented open standards (DJI Open WPML 1.0.6, OGC KML 2.2, OGC 3D Tiles, glTF 2.0, WGS84/EGM96, GeoTIFF, OpenAPI 3.1) and classical photogrammetry / geodesy mathematics. Never submit code, assets, strings, or binaries copied from proprietary software or closed-source SDKs.
2. **Zero Opaque Binaries**: Do not commit compiled `.wasm`, `.so`, `.dll`, `.exe`, or third-party `.glb`/`.gltf` binaries. All 3D viewport helpers (ENU gizmo, FOV frustum, drone markers, demo campus) are procedural.
3. **Permissive Dependencies Only**: Any new npm dependency must carry an OSI-approved permissive license compatible with MIT redistribution (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `CC0-1.0`). Copyleft (`GPL`, `AGPL`, `LGPL`) and source-available/proprietary packages are not accepted. Update [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) whenever `package-lock.json` changes.
4. **Offline-First & Zero Forced Cloud Tokens**: Never require a Cesium Ion token or hardcode private API keys or internal IP addresses.

---

## 2. Development Setup

**Requirements**: Node.js `>= 20` and `npm`.

```bash
# Install all workspace dependencies
npm install

# Build all packages and apps (core -> worker -> sdk -> server -> web)
npm run build

# Run TypeScript typechecks across all 5 workspaces
npm run typecheck

# Run all unit & API integration tests (106/106 across 5 workspaces)
npm test

# Run the full 7-gate deterministic verification harness
# (Doctor, Build/Typecheck/Artifacts, Tests, 288/288 DJI Matrix & Round-Trips,
#  250-iter Seeded Fuzzer, 4-package npm pack check, Clean-Room/SPDX/Links audit)
npm run verify

# Start the 3D Web Workbench locally (http://localhost:5173)
npm run dev:web

# (Optional) Start the lightweight local validation server (http://localhost:3100/api)
npm run dev:server
```

---

## 3. Monorepo Architecture & Package Boundaries

Respect package boundaries when making changes (see [`docs/architecture.md`](./docs/architecture.md)):

| Workspace | Package | Boundary Rules |
| :--- | :--- | :--- |
| `packages/core` | `@open-wayline/core` | **Single Source of Truth (SSOT)**. Pure TypeScript only — zero DOM, `window`, or Node-only APIs so it runs identically in Browser Web Workers, Node.js tests, and `@open-wayline/server`. |
| `packages/worker` | `@open-wayline/worker` | Dedicated Web Worker runtime + `WaylineWorkerClient` with Latest-Wins cancellation, Transferable buffers, and automatic synchronous fallback when `Worker` is unavailable. |
| `packages/sdk` | `@open-wayline/sdk` | Zero external runtime dependencies. Origin-verified `iframe` `postMessage` host SDK (`ESM` + `UMD`) and child bridge helper. |
| `apps/web` | `@open-wayline/web` | Vue 3 + TypeScript + CesiumJS (Apache-2.0) 3D workbench. Delegate planning, WPML compilation, and safety checks to `@open-wayline/worker` — do not duplicate geometry math in Vue components. Keep both **English** and **中文** i18n strings and **Dark / Light** themes in sync. |
| `apps/server` | `@open-wayline/server` | Optional zero-external-DB Node.js REST & stateless KMZ validation server. Keep `apps/server/openapi.yaml` synchronized with route handlers. |

---

## 4. Adding a New Drone / Payload Profile

1. Verify public hardware specifications (CMOS sensor physical width/height in `mm`, focal length, resolution, gimbal mechanical pitch/yaw bounds, max cruise/ascent/descent speeds, nominal endurance) and public WPML 1.0.6 `droneEnumValue` / `droneSubEnumValue` / `payloadEnumValue`.
2. Add the declarative profile entry to `packages/core/src/drones.ts` — avoid adding aircraft-specific `if/else` conditionals in planners, safety validators, or UI components.
3. Add or update unit tests in `packages/core/tests/` verifying GSD/FOV math and WPML `.kmz` round-trip serialization for the new profile.
4. Update the public enum table in [`docs/wpml-spec-coverage.md`](./docs/wpml-spec-coverage.md).

---

## 5. Commit & Pull Request Conventions

We use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(core): add terrain-aware ramp interpolation`
- `fix(web): prevent drawer overlap on narrow mobile viewports`
- `perf(web): reuse Cesium polyline primitives during slider drag`
- `docs(sdk): document S3 presigned URL upload flow`
- `test(server): add path traversal regression tests`

Before opening a Pull Request:
1. Run `npm run verify` (which executes `typecheck`, `build`, `test`, the 288-combo DJI hardware matrix, 250-case seeded fuzzer, `npm pack` exports check, and clean-room/SPDX/link audit) and confirm all 7 gates pass.
2. Add unit/integration tests covering bug fixes and new behaviors (especially WPML `.kmz` round-trips and safety edge cases).
3. If modifying `apps/web`, verify both **Dark** and **Light** themes, **EN** and **中文** UI labels, and Desktop (`1440x900`) + Mobile (`390x844`) viewports.
4. Confirm you have read and adhered to [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) and [`CLEAN_ROOM_STATEMENT.md`](./CLEAN_ROOM_STATEMENT.md).

---

## 中文贡献指南（简版）

欢迎向 **OpenWayline** 提交 Issue 和 Pull Request！提交前请确保满足以下要求：

1. **严格净室合规**：所有代码、文档与三维交互资产均为原创实现，仅依据公开标准协议（DJI Open WPML 1.0.6、OGC KML 2.2、OGC 3D Tiles、glTF 2.0、WGS84/EGM96、GeoTIFF）编写；严禁提交任何闭源二进制文件、第三方专有模型或非宽松协议（GPL/AGPL/LGPL）依赖。
2. **遵守模块边界**：所有几何规划、高程换算、WPML 编译与安全校验逻辑必须沉淀在纯 TypeScript 的 `packages/core` 中，供前端 Worker 与后端服务共享。
3. **验证通过**：提交 PR 前在仓库根目录执行 `npm run verify`（一键运行构建、类型检查、单元测试、288 项真机合规矩阵、250 次随机模糊测试、`npm pack` 产物校验与净室/协议审计共 7 道门禁），确保全量通过；如修改界面，请同时检查中英文文案、深浅色主题以及桌面端/平板/移动端布局。
