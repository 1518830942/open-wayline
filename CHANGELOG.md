# Changelog

All notable changes to **OpenWayline** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.3.1] - 2026-12-19

**Profile-Guided Optimization Release.** Following real `200 µs` V8 CPU/Heap/GC sampling in Node.js 22 and Chrome DevTools Protocol profiling in WebGL 2.0 headless Chrome (Apple M1), `v1.3.1` removes the top remaining CPU, heap-churn, GC, and worker-IPC bottlenecks left after `v1.3.0` while keeping WPML 1.0.6 output, compliance rules, safety checks, and geodetic accuracy identical. The automated suite grew from `101` to **`106/106`** tests (`53 core + 7 worker + 13 sdk + 18 server + 15 web`).

### Six profile-guided optimizations

1. **Zero-copy Transferable Structure-of-Arrays (SoA) worker codec (`@open-wayline/worker`, `@open-wayline/web`)**: Packed waypoint, action, trigger, and elevation numeric columns into a single 8-byte-aligned `ArrayBuffer` slab transferred zero-copy across `postMessage` (`packages/worker/src/soaCodec.ts`), with pattern-compressed sequential IDs and direct typed-array reads inside the Elevation Profile chart (`BottomDrawer.vue`, zero intermediate elevation sample allocations during slider scrubs). In 60 rapid edits on a 4,951-waypoint 3D oblique mission, Main-Thread worker-receive CPU fell **`-81.3%`** (`448.6 → 83.9 ms`, or **`-73.2%`** including flyweight unpacking) with **`-71.6%`** less heap, Worker send CPU fell **`-72.6%`** (`372.6 → 102.1 ms`), and total active CPU dropped **`-28.8%`** on the main thread and **`-38.2%`** in the worker.
2. **Zero-decode byte-level WPML compliance & 16-byte SWAR UTF-8 validator (`@open-wayline/core`)**: Eliminated upfront UTF-16 `TextDecoder.decode` copies and regex pre-scans from `validateDjiWpmlCompliance` in favor of a 16-byte word-at-a-time UTF-8 XML 1.0 validator (`hasIllegalXml10Utf8Bytes`) and lazy CDATA/entity scanning. Compliance heap churn dropped **`-94.8%`** on 5,000-waypoint archives (`26.50 → 1.38 MB`, peak heap `-81.1%`) and **`-92.1%`** on 10,000-waypoint archives (`21.54 → 1.71 MB`, peak heap `-81.5%`), while strict compliance runtime improved **`1.43x`** (`90.3 → 63.4 ms` at 5,000 WPs) and **`1.37x`** (`78.2 → 56.9 ms` at 10,000 WPs).
3. **Direct structural self-audit inside `compileMissionToKmz` (`@open-wayline/core`)**: Added `verifyCompiledWaylinesDjiCompliance` so `compileMissionToKmz` audits compiled folder/waypoint structures directly instead of re-tokenizing 20–25 MiB of freshly emitted XML bytes, producing 100% deep-equal compliance reports (verified across 128 adversarial equivalence checks, including hardened non-finite duration/image-dimension parity). Strict KMZ compile speed roughly **doubled**—**`2.07x`** at 5,000 WPs (`144.9 → 70.1 ms`) and **`1.84x`** at 10,000 WPs (`128.9 → 70.1 ms`), pushing native C `node:zlib` DEFLATE into the `#1` CPU spot.
4. **Reduced young-generation GC churn in cold mission planning (`@open-wayline/core`)**: Removed tuple-iterator destructuring in DEM raster sampling, added zero-allocation geodetic/altitude helpers (`EnuFrame.toWgs84XYInto`, `destinationPointInto`, `resolveEgm96AltScalar`), eliminated duplicate waypoint DEM lookups in flight stats, and replaced multi-pass filter/spread allocations in `validateMissionSafety` with incremental counters. Cold planning heap dropped **`-35%` to `-41%`** per mission, speeds rose **`1.29x–1.49x`** (5,000-WP terrain-following survey `4.11 → 2.88 ms`; 5,000-WP prism orbit `5.78 → 3.89 ms`; 10,000-WP 3D oblique `10.11 → 7.87 ms`), and max young-gen GC pauses dropped sharply (`9.58 → 1.38 ms` on 5,000-WP terrain-following surveys).
5. **Deduplicated CesiumJS polyline geometry & lazy ground positions (`@open-wayline/web`)**: Added `partitionWaylinePolylines` to omit duplicate full-spine polylines on single-pass routes and emit only 2-point inter-pass connectors on multi-pass routes (cutting encoded vertices by `49.9%`, `9,902 → 4,959` on 5-way oblique surveys), and made ground `Cartesian3` positions lazy (`getWaypointGroundPosition`). Reduced `PolylineCollection.update` CPU by **`-38.1%`** (`274.7 → 170.0 ms`), `renderMission` CPU by **`-29.9%`** (live-scrub `Scene.render` p95 `10.8 → 6.7 ms`), and scene coordinate heap by **`-36.8%`**.
6. **Per-entry UTF-8 JSON fragment cache on the optional server (`@open-wayline/server`)**: Cached each mission, no-fly zone, and 3D model's canonical UTF-8 JSON fragment once on save/load and assembled list buffers directly with `TypedArray.prototype.set` without re-stringifying unchanged items (plus direct buffered reads on `GET /api/missions/:id`). Nearly **doubled** 20-way concurrent mixed read/write/KMZ HTTP throughput (**`1.93x`**, `439.3 → 849.1 req/s`), halved concurrent HTTP latencies (`GET /api/missions` p50 `39.2 → 20.0 ms`, `PUT`/`POST` p50 `55.1 → 26.1 ms`), cut per-request listing heap by **`~568x`**, and moved the server bottleneck down to OS TCP `writev` (`20.3%`) and native C `zlib` (`11.6%`).

> **Note on browser pure-JS ZIP compression level**: Chrome V8 sampling showed that lowering the browser/worker `fflate` fallback from `level: 3` to `level: 1` was actually slower (`620.8 ms` vs `549.1 ms` across 5× 5k-WP compiles) and produced 71% larger `.kmz` files (`1,042.8 KB` vs `609.0 KB`) due to extra literal bit-writer overhead on repetitive WPML XML, so `level: 3` was kept.

### Measured `v1.3.0` → `v1.3.1` summary (Apple M1, Node 22 & Chrome WebGL 2.0)

| Workload | `v1.3.0` | `v1.3.1` | Improvement |
| :--- | :---: | :---: | :---: |
| Cold strict KMZ compile (5,000 / 10,000 WPs, Node) | `144.9 / 128.9 ms` | **`70.1 / 70.1 ms`** | **`2.07x / 1.84x`** (native `zlib` `#1`) |
| Cold strict compliance check (5,000 WPs: time / heap) | `90.3 ms` / `26.50 MB` | **`63.4 ms` / `1.38 MB`** | **`1.43x` faster / `-94.8%` heap** |
| Cold `planMission` (5k AGL+DEM+60 NFZ / 5k Prism / 10k 3D) | `4.11 / 5.78 / 10.11 ms` | **`2.88 / 3.89 / 7.87 ms`** | **`1.43x / 1.49x / 1.29x` (`-35%` to `-41%` heap)** |
| Optional server 20-way concurrent mixed HTTP storm | `439.3 req/s` | **`849.1 req/s`** | **`1.93x`** (OS `writev` `#1`) |
| Chrome rapid edits (4,951-WP 3D): Main / Worker active CPU | `2,270.6 / 904.3 ms` | **`1,617.2 / 559.2 ms`** | **`-28.8%` / `-38.2%`** (`0` memory leaks) |
| Chrome KMZ modal open + compile (5,000 WPs) | `541.6 ms` | **`406.8 ms`** | **`1.33x` (`-24.9%`)** |

#### `v1.3.1` 中文更新摘要

**基于真实采样剖析的性能优化版本。** 基于 Node.js 22 的 `200 µs` V8 CPU/堆/GC 采样与 Chrome WebGL 2.0 CDP 实测剖析，精准消除了 `v1.3.0` 之后的 6 大核心热点，输出结果与 WPML 1.0.6 规范、19 项真机合规规则及 EGM96 精度 100% 等价；自动化测试增至 **`106/106`** 项，并在 27 次模式切换 + 5 次 KMZ 检视 + 4 次主题切换的 Chrome 压力测试中验证 **0 内存泄漏**。

1. **Web Worker 零拷贝 SoA 二进制传输协议**：将航点、动作、触发器与高程剖面打包为单个 8 字节对齐的 `ArrayBuffer` 零拷贝传递，高程图直接读取类型化数组（零临时对象分配）。主线程接收 Worker 消息 CPU 降低 **`81.3%`**、堆分配降低 **`71.6%`**，Worker 发送 CPU 降低 **`72.6%`**，60 次高频编辑主线程/Worker 活跃 CPU 分别降低 **`28.8%`** 与 **`38.2%`**。
2. **零解码字节级合规校验与 16 字节 SWAR UTF-8 扫描**：移除合规检查前的整段 UTF-16 解码与正则预扫描，改用 16 字节并行字节校验与惰性 CDATA 扫描。5,000 / 10,000 航点合规检查堆分配直降 **`94.8%` / `92.1%`**（峰值堆降低 **`81%`**），耗时提速 **`1.43x` / `1.37x`**。
3. **`compileMissionToKmz` 结构化直检自审**：编译期直接对准备好的结构化航点执行等价合规检查，免去对 20–25 MiB 新生成 XML 的重复分词扫描（通过 128 组对抗等价测试验证）。5,000 / 10,000 航点严格模式编译提速 **`2.07x` / `1.84x`**（`144.9 → 70.1 ms`），当前首要开销已触及原生 C `node:zlib` 压缩底线。
4. **冷启动规划器新生代 GC 减负**：消除 DEM 采样迭代器分配、引入零分配坐标/高程写入辅助函数与安全校验增量计数，规划堆分配降低 **`35%–41%`**，冷启动规划提速 **`1.29x–1.49x`**，5,000 航点仿地规划最大 GC 停顿由 `9.58 ms` 降至 `1.38 ms`。
5. **CesiumJS 折线顶点去重与地面坐标惰性计算**：单程任务移除重复主干折线、多程任务仅绘制 2 点跨程连接段（五向倾斜折线顶点减半 `9,902 → 4,959`），`PolylineCollection.update` CPU 降低 **`38.1%`**，拖动时 `Scene.render` P95 由 `10.8 ms` 降至 `6.7 ms`。
6. **可选服务端单条 UTF-8 JSON 片段缓存**：保存或加载时缓存单条资源的 UTF-8 片段，列表响应直接字节拼接免重复序列化。20 并发混合读写与 KMZ 请求吞吐翻倍（**`1.93x`**，`439.3 → 849.1 req/s`），列表堆分配每请求降低约 **`568x`**，瓶颈已下沉至操作系统 TCP `writev` 与原生 C `zlib`。

> **关于浏览器纯 JS ZIP 压缩等级的实测说明**：Chrome V8 采样证明，在重复度极高的 WPML XML 上将浏览器端 `fflate` 回退压缩等级从 `level: 3` 降至 `level: 1` 反而更慢（`620.8 ms` 对比 `549.1 ms`）且 `.kmz` 体积增大 71%（`1,042.8 KB` 对比 `609.0 KB`），因此最终保留了综合速度与体积双优的 `level: 3`。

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
