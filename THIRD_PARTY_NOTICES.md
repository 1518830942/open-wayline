# Third-Party Open-Source Notices

OpenWayline (`v1.3.0`) is licensed under the **MIT License** (see [`LICENSE`](./LICENSE)).
All third-party packages resolved in `package-lock.json` are permissively licensed open-source software compatible with MIT redistribution. Zero GPL, LGPL, AGPL, source-available, or proprietary packages are included.

## 1. Dependency License Summary

- **Total resolved third-party `package@version` entries**: **303** (74 runtime + 229 development/build-only; excludes the 5 local `@open-wayline/*` workspace symlinks)
- **Unknown or copyleft licenses**: **0**
- **Dual-license election**: `dompurify` (transitive dependency of `cesium`) is dual-licensed under `MPL-2.0 OR Apache-2.0` and is used under **Apache-2.0**.

| SPDX License Expression | Resolved Entries |
| :--- | ---: |
| `MIT` | 261 |
| `Apache-2.0` | 15 |
| `ISC` | 12 |
| `BSD-3-Clause` | 4 |
| `BSD-2-Clause` | 3 |
| `(MIT AND Zlib)` | 2 |
| `MIT-0` | 1 |
| `(MPL-2.0 OR Apache-2.0)` | 1 |
| `BlueOak-1.0.0` | 1 |
| `0BSD` | 1 |
| `CC0-1.0` | 1 |
| `MIT AND BSD-3-Clause` | 1 |

## 2. Direct Runtime Dependencies

| Package | Resolved Version | License | Workspace | Role |
| :--- | :--- | :--- | :--- | :--- |
| `cesium` | `1.148.1` | `Apache-2.0` | `@open-wayline/web` | 3D globe, terrain, 3D Tiles, glTF, procedural scene rendering |
| `vue` | `3.5.47` | `MIT` | `@open-wayline/web` | Reactive UI framework for the 3D workbench |
| `fast-xml-parser` | `5.12.1` | `MIT` | `@open-wayline/core` | WPML 1.0.6 & OGC KML 2.2 XML parsing and serialization |
| `fflate` | `0.8.4` | `MIT` | `@open-wayline/core` | Fast DEFLATE ZIP compression/decompression for `.kmz` archives |
| `geotiff` | `2.1.3` | `MIT` | `@open-wayline/core` | Client-side GeoTIFF DEM/DSM elevation raster decoding |

> Note: `@open-wayline/worker`, `@open-wayline/sdk`, and `@open-wayline/server` have **zero** third-party runtime dependencies beyond `@open-wayline/core` and standard Browser / Node.js APIs.

## 3. Direct Development & Build Dependencies

| Package | Resolved Version | License | Workspace | Role |
| :--- | :--- | :--- | :--- | :--- |
| `typescript` | `5.9.3` | `Apache-2.0` | Root & all workspaces | TypeScript compiler and typechecking |
| `vitest` | `3.2.7` | `MIT` | Root & all workspaces | Unit and API integration test runner |
| `vite` | `6.4.6` | `MIT` | `@open-wayline/web`, `@open-wayline/sdk` | Frontend dev server and ESM/UMD library bundler |
| `@vitejs/plugin-vue` | `5.2.4` | `MIT` | `@open-wayline/web` | Vue 3 SFC compiler plugin for Vite |
| `vite-plugin-static-copy` | `2.3.2` | `MIT` | `@open-wayline/web` | Copies CesiumJS Workers/Assets/ThirdParty/Widgets into `dist/cesium/` |
| `vue-tsc` | `2.2.12` | `MIT` | `@open-wayline/web` | Vue SFC TypeScript checker |
| `jsdom` | `25.0.1` | `MIT` | `@open-wayline/sdk` | DOM & `postMessage` environment for SDK bridge unit tests |
| `tsx` | `4.23.15` | `MIT` | `@open-wayline/server` | TypeScript execution runtime for development server |
| `@types/node` | `22.20.8` | `MIT` | `@open-wayline/server` | Node.js TypeScript type definitions |

## 4. Key Third-Party Attribution Notices

### CesiumJS (`cesium`, `@cesium/*`) — Apache License 2.0
```text
Copyright 2011-2026 CesiumJS Contributors
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
```
CesiumJS bundles additional permissive open-source subcomponents documented in `node_modules/cesium/ThirdParty.json` and `node_modules/cesium/LICENSE.md`.

### Vue 3 (`vue`, `@vue/*`) — MIT License
```text
Copyright (c) 2018-present, Yuxi (Evan) You and Vue contributors
Licensed under the MIT License.
```

### Core Compiler Libraries — MIT License
- **`fast-xml-parser`** — Copyright (c) Amit Kumar Gupta — MIT License
- **`fflate`** — Copyright (c) Arjun Barrett — MIT License
- **`geotiff`** — Copyright (c) Fabian Schindler — MIT License

### Public-Domain Geodetic Dataset — U.S. NGA / NASA EGM96 15-Arcminute Grid
- **`packages/core/src/egm96-data.ts`** embeds a quantized, DEFLATE-compressed derivative of the official U.S. National Geospatial-Intelligence Agency (NGA) / NASA EGM96 15-arcminute (`0.25°`) geoid undulation grid (`us_nga_egm96_15.tif`, distributed via OSGeo PROJ-data). U.S. Federal Government work in the Public Domain under **17 U.S.C. § 105**.

## 5. Complete Runtime Dependency Inventory (74 Entries)

| Package | Version | License |
| :--- | :--- | :--- |
| `@babel/helper-string-parser` | `7.29.17` | `MIT` |
| `@babel/helper-validator-identifier` | `7.29.17` | `MIT` |
| `@babel/parser` | `7.29.19` | `MIT` |
| `@babel/types` | `7.29.18` | `MIT` |
| `@cesium/core` | `0.1.3` | `Apache-2.0` |
| `@cesium/engine` | `26.7.0` | `Apache-2.0` |
| `@cesium/gltf` | `0.2.1` | `Apache-2.0` |
| `@cesium/wasm-splats` | `0.1.0-alpha.2` | `Apache-2.0` |
| `@cesium/widgets` | `16.3.3` | `Apache-2.0` |
| `@jridgewell/sourcemap-codec` | `1.6.0` | `MIT` |
| `@nodable/entities` | `3.1.0` | `MIT` |
| `@petamoriken/float16` | `3.9.3` | `MIT` |
| `@spz-loader/core` | `0.3.1` | `Apache-2.0` |
| `@tweenjs/tween.js` | `25.0.0` | `MIT` |
| `@types/trusted-types` | `2.0.7` | `MIT` |
| `@vue/compiler-core` | `3.5.47` | `MIT` |
| `@vue/compiler-dom` | `3.5.47` | `MIT` |
| `@vue/compiler-sfc` | `3.5.47` | `MIT` |
| `@vue/compiler-ssr` | `3.5.47` | `MIT` |
| `@vue/reactivity` | `3.5.47` | `MIT` |
| `@vue/runtime-core` | `3.5.47` | `MIT` |
| `@vue/runtime-dom` | `3.5.47` | `MIT` |
| `@vue/server-renderer` | `3.5.47` | `MIT` |
| `@vue/shared` | `3.5.47` | `MIT` |
| `@zip.js/zip.js` | `2.25.1` | `BSD-3-Clause` |
| `anynum` | `1.0.1` | `MIT` |
| `autolinker` | `4.1.5` | `MIT` |
| `bitmap-sdf` | `1.0.4` | `MIT` |
| `cesium` | `1.148.1` | `Apache-2.0` |
| `commander` | `2.20.3` | `MIT` |
| `csstype` | `3.2.4` | `MIT` |
| `dompurify` | `3.5.1` | `(MPL-2.0 OR Apache-2.0)` |
| `draco3d` | `1.5.9` | `Apache-2.0` |
| `earcut` | `3.0.2` | `ISC` |
| `entities` | `7.0.1` | `BSD-2-Clause` |
| `estree-walker` | `2.0.2` | `MIT` |
| `fast-xml-builder` | `1.3.2` | `MIT` |
| `fast-xml-parser` | `5.12.1` | `MIT` |
| `fflate` | `0.8.4` | `MIT` |
| `geotiff` | `2.1.3` | `MIT` |
| `grapheme-splitter` | `1.0.4` | `MIT` |
| `is-unsafe` | `2.0.3` | `MIT` |
| `jsep` | `1.6.0` | `MIT` |
| `kdbush` | `4.1.0` | `ISC` |
| `ktx-parse` | `2.0.0` | `MIT` |
| `lerc` | `2.0.0` | `Apache-2.0` |
| `lerc` | `3.0.0` | `Apache-2.0` |
| `long` | `5.3.2` | `Apache-2.0` |
| `magic-string` | `0.30.21` | `MIT` |
| `mersenne-twister` | `1.1.0` | `MIT` |
| `meshoptimizer` | `1.3.0` | `MIT` |
| `nanoid` | `3.3.20` | `MIT` |
| `nosleep.js` | `0.12.0` | `MIT` |
| `pako` | `2.2.0` | `(MIT AND Zlib)` |
| `pako` | `3.0.3` | `(MIT AND Zlib)` |
| `parse-headers` | `2.0.6` | `MIT` |
| `path-expression-matcher` | `1.6.2` | `MIT` |
| `picocolors` | `1.1.1` | `ISC` |
| `postcss` | `8.5.35` | `MIT` |
| `protobufjs` | `8.8.1` | `BSD-3-Clause` |
| `quick-lru` | `6.1.2` | `MIT` |
| `quickselect` | `3.0.0` | `ISC` |
| `rbush` | `4.0.1` | `MIT` |
| `source-map-js` | `1.3.0` | `BSD-3-Clause` |
| `strnum` | `2.5.1` | `MIT` |
| `topojson-client` | `3.1.0` | `ISC` |
| `tslib` | `2.9.1` | `0BSD` |
| `typescript` | `5.9.3` | `Apache-2.0` |
| `urijs` | `1.19.11` | `MIT` |
| `vue` | `3.5.47` | `MIT` |
| `web-worker` | `1.5.0` | `Apache-2.0` |
| `xml-naming` | `0.3.1` | `MIT` |
| `xml-utils` | `1.10.2` | `CC0-1.0` |
| `zstddec` | `0.1.0` | `MIT AND BSD-3-Clause` |

## 6. Complete Development & Build Dependency Inventory (229 Entries)

| Package | Version | License |
| :--- | :--- | :--- |
| `@asamuzakjp/css-color` | `3.2.0` | `MIT` |
| `@csstools/color-helpers` | `5.1.0` | `MIT-0` |
| `@csstools/css-calc` | `2.1.4` | `MIT` |
| `@csstools/css-color-parser` | `3.1.0` | `MIT` |
| `@csstools/css-parser-algorithms` | `3.0.5` | `MIT` |
| `@csstools/css-tokenizer` | `3.0.4` | `MIT` |
| `@esbuild/aix-ppc64` | `0.25.12` | `MIT` |
| `@esbuild/aix-ppc64` | `0.28.2` | `MIT` |
| `@esbuild/android-arm` | `0.25.12` | `MIT` |
| `@esbuild/android-arm` | `0.28.2` | `MIT` |
| `@esbuild/android-arm64` | `0.25.12` | `MIT` |
| `@esbuild/android-arm64` | `0.28.2` | `MIT` |
| `@esbuild/android-x64` | `0.25.12` | `MIT` |
| `@esbuild/android-x64` | `0.28.2` | `MIT` |
| `@esbuild/darwin-arm64` | `0.25.12` | `MIT` |
| `@esbuild/darwin-arm64` | `0.28.2` | `MIT` |
| `@esbuild/darwin-x64` | `0.25.12` | `MIT` |
| `@esbuild/darwin-x64` | `0.28.2` | `MIT` |
| `@esbuild/freebsd-arm64` | `0.25.12` | `MIT` |
| `@esbuild/freebsd-arm64` | `0.28.2` | `MIT` |
| `@esbuild/freebsd-x64` | `0.25.12` | `MIT` |
| `@esbuild/freebsd-x64` | `0.28.2` | `MIT` |
| `@esbuild/linux-arm` | `0.25.12` | `MIT` |
| `@esbuild/linux-arm` | `0.28.2` | `MIT` |
| `@esbuild/linux-arm64` | `0.25.12` | `MIT` |
| `@esbuild/linux-arm64` | `0.28.2` | `MIT` |
| `@esbuild/linux-ia32` | `0.25.12` | `MIT` |
| `@esbuild/linux-ia32` | `0.28.2` | `MIT` |
| `@esbuild/linux-loong64` | `0.25.12` | `MIT` |
| `@esbuild/linux-loong64` | `0.28.2` | `MIT` |
| `@esbuild/linux-mips64el` | `0.25.12` | `MIT` |
| `@esbuild/linux-mips64el` | `0.28.2` | `MIT` |
| `@esbuild/linux-ppc64` | `0.25.12` | `MIT` |
| `@esbuild/linux-ppc64` | `0.28.2` | `MIT` |
| `@esbuild/linux-riscv64` | `0.25.12` | `MIT` |
| `@esbuild/linux-riscv64` | `0.28.2` | `MIT` |
| `@esbuild/linux-s390x` | `0.25.12` | `MIT` |
| `@esbuild/linux-s390x` | `0.28.2` | `MIT` |
| `@esbuild/linux-x64` | `0.25.12` | `MIT` |
| `@esbuild/linux-x64` | `0.28.2` | `MIT` |
| `@esbuild/netbsd-arm64` | `0.25.12` | `MIT` |
| `@esbuild/netbsd-arm64` | `0.28.2` | `MIT` |
| `@esbuild/netbsd-x64` | `0.25.12` | `MIT` |
| `@esbuild/netbsd-x64` | `0.28.2` | `MIT` |
| `@esbuild/openbsd-arm64` | `0.25.12` | `MIT` |
| `@esbuild/openbsd-arm64` | `0.28.2` | `MIT` |
| `@esbuild/openbsd-x64` | `0.25.12` | `MIT` |
| `@esbuild/openbsd-x64` | `0.28.2` | `MIT` |
| `@esbuild/openharmony-arm64` | `0.25.12` | `MIT` |
| `@esbuild/openharmony-arm64` | `0.28.2` | `MIT` |
| `@esbuild/sunos-x64` | `0.25.12` | `MIT` |
| `@esbuild/sunos-x64` | `0.28.2` | `MIT` |
| `@esbuild/win32-arm64` | `0.25.12` | `MIT` |
| `@esbuild/win32-arm64` | `0.28.2` | `MIT` |
| `@esbuild/win32-ia32` | `0.25.12` | `MIT` |
| `@esbuild/win32-ia32` | `0.28.2` | `MIT` |
| `@esbuild/win32-x64` | `0.25.12` | `MIT` |
| `@esbuild/win32-x64` | `0.28.2` | `MIT` |
| `@nodelib/fs.scandir` | `2.1.5` | `MIT` |
| `@nodelib/fs.stat` | `2.0.5` | `MIT` |
| `@nodelib/fs.walk` | `1.2.8` | `MIT` |
| `@rollup/rollup-android-arm-eabi` | `4.70.2` | `MIT` |
| `@rollup/rollup-android-arm64` | `4.70.2` | `MIT` |
| `@rollup/rollup-android-x64` | `4.70.2` | `MIT` |
| `@rollup/rollup-darwin-arm64` | `4.70.2` | `MIT` |
| `@rollup/rollup-darwin-x64` | `4.70.2` | `MIT` |
| `@rollup/rollup-freebsd-arm64` | `4.70.2` | `MIT` |
| `@rollup/rollup-freebsd-x64` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-arm-gnueabihf` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-arm-musleabihf` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-arm64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-arm64-musl` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-loong64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-loong64-musl` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-ppc64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-ppc64-musl` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-riscv64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-riscv64-musl` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-s390x-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-x64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-linux-x64-musl` | `4.70.2` | `MIT` |
| `@rollup/rollup-openbsd-x64` | `4.70.2` | `MIT` |
| `@rollup/rollup-openharmony-arm64` | `4.70.2` | `MIT` |
| `@rollup/rollup-win32-arm64-msvc` | `4.70.2` | `MIT` |
| `@rollup/rollup-win32-ia32-msvc` | `4.70.2` | `MIT` |
| `@rollup/rollup-win32-x64-gnu` | `4.70.2` | `MIT` |
| `@rollup/rollup-win32-x64-msvc` | `4.70.2` | `MIT` |
| `@types/chai` | `5.2.3` | `MIT` |
| `@types/deep-eql` | `4.0.2` | `MIT` |
| `@types/estree` | `1.0.11` | `MIT` |
| `@types/node` | `22.20.8` | `MIT` |
| `@vitejs/plugin-vue` | `5.2.4` | `MIT` |
| `@vitest/expect` | `3.2.7` | `MIT` |
| `@vitest/mocker` | `3.2.7` | `MIT` |
| `@vitest/pretty-format` | `3.2.7` | `MIT` |
| `@vitest/runner` | `3.2.7` | `MIT` |
| `@vitest/snapshot` | `3.2.7` | `MIT` |
| `@vitest/spy` | `3.2.7` | `MIT` |
| `@vitest/utils` | `3.2.7` | `MIT` |
| `@volar/language-core` | `2.4.15` | `MIT` |
| `@volar/source-map` | `2.4.15` | `MIT` |
| `@volar/typescript` | `2.4.15` | `MIT` |
| `@vue/compiler-vue2` | `2.7.16` | `MIT` |
| `@vue/language-core` | `2.2.12` | `MIT` |
| `agent-base` | `7.1.4` | `MIT` |
| `alien-signals` | `1.0.13` | `MIT` |
| `anymatch` | `3.1.3` | `ISC` |
| `assertion-error` | `2.0.1` | `MIT` |
| `asynckit` | `0.4.0` | `MIT` |
| `balanced-match` | `1.0.2` | `MIT` |
| `binary-extensions` | `2.3.0` | `MIT` |
| `brace-expansion` | `2.1.8` | `MIT` |
| `braces` | `3.0.3` | `MIT` |
| `cac` | `6.7.14` | `MIT` |
| `call-bind-apply-helpers` | `1.0.2` | `MIT` |
| `chai` | `5.3.3` | `MIT` |
| `check-error` | `2.1.3` | `MIT` |
| `chokidar` | `3.6.0` | `MIT` |
| `combined-stream` | `1.0.8` | `MIT` |
| `cssstyle` | `4.6.0` | `MIT` |
| `data-urls` | `5.0.0` | `MIT` |
| `de-indent` | `1.0.2` | `MIT` |
| `debug` | `4.4.3` | `MIT` |
| `decimal.js` | `10.6.0` | `MIT` |
| `deep-eql` | `5.0.2` | `MIT` |
| `delayed-stream` | `1.0.0` | `MIT` |
| `dunder-proto` | `1.0.1` | `MIT` |
| `entities` | `6.0.1` | `BSD-2-Clause` |
| `es-define-property` | `1.0.1` | `MIT` |
| `es-errors` | `1.3.0` | `MIT` |
| `es-module-lexer` | `1.7.0` | `MIT` |
| `es-object-atoms` | `1.1.2` | `MIT` |
| `es-set-tostringtag` | `2.1.0` | `MIT` |
| `esbuild` | `0.25.12` | `MIT` |
| `esbuild` | `0.28.2` | `MIT` |
| `estree-walker` | `3.0.3` | `MIT` |
| `expect-type` | `1.4.0` | `Apache-2.0` |
| `fast-glob` | `3.3.3` | `MIT` |
| `fastq` | `1.20.3` | `ISC` |
| `fdir` | `6.5.0` | `MIT` |
| `fill-range` | `7.1.1` | `MIT` |
| `form-data` | `4.0.7` | `MIT` |
| `fs-extra` | `11.4.1` | `MIT` |
| `fsevents` | `2.3.3` | `MIT` |
| `function-bind` | `1.1.2` | `MIT` |
| `get-intrinsic` | `1.3.0` | `MIT` |
| `get-proto` | `1.0.1` | `MIT` |
| `glob-parent` | `5.1.2` | `ISC` |
| `gopd` | `1.2.0` | `MIT` |
| `graceful-fs` | `4.2.12` | `BlueOak-1.0.0` |
| `has-symbols` | `1.1.0` | `MIT` |
| `has-tostringtag` | `1.0.2` | `MIT` |
| `hasown` | `2.0.4` | `MIT` |
| `he` | `1.2.0` | `MIT` |
| `html-encoding-sniffer` | `4.0.0` | `MIT` |
| `http-proxy-agent` | `7.0.2` | `MIT` |
| `https-proxy-agent` | `7.0.6` | `MIT` |
| `iconv-lite` | `0.6.3` | `MIT` |
| `is-binary-path` | `2.1.0` | `MIT` |
| `is-extglob` | `2.1.1` | `MIT` |
| `is-glob` | `4.0.3` | `MIT` |
| `is-number` | `7.0.0` | `MIT` |
| `is-potential-custom-element-name` | `1.0.1` | `MIT` |
| `js-tokens` | `9.0.1` | `MIT` |
| `jsdom` | `25.0.1` | `MIT` |
| `jsonfile` | `6.2.1` | `MIT` |
| `loupe` | `3.2.1` | `MIT` |
| `lru-cache` | `10.4.3` | `ISC` |
| `math-intrinsics` | `1.1.0` | `MIT` |
| `merge2` | `1.4.1` | `MIT` |
| `micromatch` | `4.0.8` | `MIT` |
| `mime-db` | `1.52.0` | `MIT` |
| `mime-types` | `2.1.35` | `MIT` |
| `minimatch` | `9.0.9` | `ISC` |
| `ms` | `2.1.3` | `MIT` |
| `muggle-string` | `0.4.1` | `MIT` |
| `normalize-path` | `3.0.0` | `MIT` |
| `nwsapi` | `2.2.28` | `MIT` |
| `p-map` | `7.1.2` | `MIT` |
| `parse5` | `7.3.0` | `MIT` |
| `path-browserify` | `1.0.1` | `MIT` |
| `pathe` | `2.0.3` | `MIT` |
| `pathval` | `2.0.1` | `MIT` |
| `picomatch` | `2.3.2` | `MIT` |
| `picomatch` | `4.0.7` | `MIT` |
| `punycode` | `2.3.1` | `MIT` |
| `queue-microtask` | `1.2.3` | `MIT` |
| `readdirp` | `3.6.0` | `MIT` |
| `reusify` | `1.1.0` | `MIT` |
| `rollup` | `4.70.2` | `MIT` |
| `rrweb-cssom` | `0.7.1` | `MIT` |
| `rrweb-cssom` | `0.8.0` | `MIT` |
| `run-parallel` | `1.2.0` | `MIT` |
| `safer-buffer` | `2.1.2` | `MIT` |
| `saxes` | `6.0.0` | `ISC` |
| `siginfo` | `2.0.0` | `ISC` |
| `stackback` | `0.0.2` | `MIT` |
| `std-env` | `3.10.0` | `MIT` |
| `strip-literal` | `3.1.0` | `MIT` |
| `symbol-tree` | `3.2.4` | `MIT` |
| `tinybench` | `2.9.0` | `MIT` |
| `tinyexec` | `0.3.2` | `MIT` |
| `tinyglobby` | `0.2.17` | `MIT` |
| `tinypool` | `1.1.1` | `MIT` |
| `tinyrainbow` | `2.0.0` | `MIT` |
| `tinyspy` | `4.0.6` | `MIT` |
| `tldts` | `6.1.86` | `MIT` |
| `tldts-core` | `6.1.86` | `MIT` |
| `to-regex-range` | `5.0.1` | `MIT` |
| `tough-cookie` | `5.1.2` | `BSD-3-Clause` |
| `tr46` | `5.1.1` | `MIT` |
| `tsx` | `4.23.15` | `MIT` |
| `undici-types` | `6.21.0` | `MIT` |
| `universalify` | `2.0.1` | `MIT` |
| `vite` | `6.4.6` | `MIT` |
| `vite-node` | `3.2.4` | `MIT` |
| `vite-plugin-static-copy` | `2.3.2` | `MIT` |
| `vitest` | `3.2.7` | `MIT` |
| `vscode-uri` | `3.2.0` | `MIT` |
| `vue-tsc` | `2.2.12` | `MIT` |
| `w3c-xmlserializer` | `5.0.0` | `MIT` |
| `webidl-conversions` | `7.0.0` | `BSD-2-Clause` |
| `whatwg-encoding` | `3.1.1` | `MIT` |
| `whatwg-mimetype` | `4.0.0` | `MIT` |
| `whatwg-url` | `14.2.0` | `MIT` |
| `why-is-node-running` | `2.3.0` | `MIT` |
| `ws` | `8.23.2` | `MIT` |
| `xml-name-validator` | `5.0.0` | `Apache-2.0` |
| `xmlchars` | `2.2.0` | `MIT` |
