# Clean-Room Provenance & Open-Source Compliance Statement

**OpenWayline** is an independent, **100% clean-room**, MIT-licensed open-source 3D drone wayline planning workbench, compiler, and embeddable SDK.

Every line of source code, mathematical algorithm, procedural 3D asset, UI component, schema, and documentation in this repository has been authored originally from scratch using only **publicly documented open standards**, **classical geodesy and photogrammetry mathematics**, and **permissively licensed open-source dependencies**.

---

## 1. Clean-Room Engineering Methodology

OpenWayline follows strict two-room clean-room development practices to ensure indisputable intellectual property cleanliness and open-source distributability:

1. **Specification-Only Interoperability**: Interoperability with enterprise drone flight controllers and ground control stations is achieved exclusively through publicly documented wire formats (principally the open WPML 1.0.6 XML/KMZ schema) and public hardware datasheets (camera CMOS sensor dimensions, focal lengths, mechanical gimbal angle bounds, and airframe flight envelopes).
2. **Independent Original Implementation**: All mission planners (sweep-line photogrammetry, corridor buffering, vertical/inclined facade projection, solid wrap-around orbits, surface-normal inspection envelopes, and patrol routing), geodetic projections, EGM96 undulation interpolation, GeoTIFF elevation sampling, optical camera FOV frustum math, safety guardrails, WPML XML serialization/deserialization, and 3D viewport interactions are implemented from first principles in original TypeScript.
3. **Zero Proprietary Code or Assets**: This repository contains:
   - **Zero** third-party proprietary source code, decompiled code, or copied snippets.
   - **Zero** proprietary compiled binaries (`.wasm`, `.so`, `.dll`, `.dylib`, or closed-source SDK bundles).
   - **Zero** third-party proprietary 3D models (`.glb` / `.gltf`), icons, sprite sheets, stylesheets, shaders, or custom map builds. All 3D manipulation gizmos, optical FOV frustums, drone markers, and the built-in 3D architectural demo campus are generated procedurally at runtime using standard CesiumJS primitives and inline SVG.
   - **Zero** proprietary licensing wrappers, hardware dongle checks, encrypted tile decoders, private API keys, internal hostnames, or enterprise platform internals.

---

## 2. Public Open Standards & Mathematical References

OpenWayline implements and interoperates with the following publicly documented specifications and open standards:

| Standard / Reference | Scope in OpenWayline | Specification Source |
| :--- | :--- | :--- |
| **DJI Open WPML 1.0.6** | Dual-file `.kmz` mission package (`wpmz/template.kml` + `wpmz/waylines.wpml`), XML namespace `http://www.dji.com/wpmz/1.0.6`, mission config, templates, waypoints, and action groups | Public DJI Cloud API Developer Documentation |
| **OGC KML 2.2** | Base XML namespace `http://www.opengis.net/kml/2.2`, `Document`, `Folder`, `Placemark`, `Point`, `Polygon`, `LineString` | Open Geospatial Consortium (OGC 07-147r2) |
| **PKWARE ZIP / RFC 1951** | Standard DEFLATE `.kmz` archive container | PKWARE APPNOTE / IETF RFC 1951 |
| **WGS84 & NGA EGM96** | Ellipsoidal coordinates, local East-North-Up (ENU) tangent frames, Haversine/Vincenty geodesy, and embedded 15-arcminute (`0.25°`, `721×1440`) NGA/NASA EGM96 geoid undulation grid (`us_nga_egm96_15.tif`, distributed via OSGeo PROJ-data) | NGA Standardization Documents (WGS84 / EGM96); U.S. Federal Government work in the Public Domain (`17 U.S.C. § 105`) |
| **OGC GeoTIFF 1.1** | Client-side DEM/DSM raster terrain elevation sampling for terrain-following flights and ground clearance checks | Open Geospatial Consortium (OGC 19-008r4) |
| **OGC 3D Tiles 1.0 / 1.1** | Streaming photogrammetry meshes and urban building datasets in CesiumJS (`tileset.json`) | Open Geospatial Consortium (OGC 18-053r2) |
| **Khronos glTF 2.0** | Local 3D model loading (`.glb` / `.gltf`) for inspection planning | Khronos Group glTF 2.0 Specification |
| **OpenAPI 3.1** | REST API contract for the optional stateless mission & KMZ validation server | OpenAPI Initiative |
| **HTML5 Web Standards** | Dedicated Web Workers, Transferable `ArrayBuffer`, IndexedDB, `Window.postMessage`, SVG, WebGL | W3C / WHATWG Living Standards |

---

## 3. Open-Source License Policy

- **Project License**: All original OpenWayline source code and documentation are released under the **MIT License** (see [`LICENSE`](./LICENSE)).
- **Dependency License Policy**: Every third-party package installed across the monorepo MUST carry an OSI-approved permissive license compatible with MIT redistribution (such as **MIT**, **Apache-2.0**, **BSD-2-Clause**, **BSD-3-Clause**, **ISC**, or **CC0-1.0**).
- **Zero Copyleft Contamination**: GPL, AGPL, and non-commercial / source-available licenses are strictly excluded from all runtime and build dependency trees.
- **Public-Domain Geodetic Data**: The embedded 15-arcminute (`0.25° × 0.25°`, `721 × 1440`) EGM96 geoid undulation grid in `packages/core/src/egm96-data.ts` is derived from the official U.S. National Geospatial-Intelligence Agency (NGA) / NASA EGM96 15-arcminute dataset (`us_nga_egm96_15.tif`, distributed via OSGeo PROJ-data), a U.S. Federal Government work in the Public Domain under **17 U.S.C. § 105**.
- **Third-Party Attribution**: Exact dependency versions and license texts/notices are maintained in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- **Zero Forced Cloud Dependencies**: The 3D viewport runs fully offline with CesiumJS (Apache-2.0) and disables default proprietary token/cloud imagery requests by default, providing an offline procedural canvas imagery provider alongside configurable open tile layers.

---

## 4. Trademarks & Non-Affiliation Notice

DJI, Matrice, Mavic, Zenmuse, Pilot, Terra, and WPML are trademarks or registered trademarks of SZ DJI Technology Co., Ltd. All other product names, logos, and brands referenced for hardware interoperability are property of their respective owners.

OpenWayline is an independent community open-source project and is **not** affiliated with, endorsed by, sponsored by, or officially connected to SZ DJI Technology Co., Ltd. or any commercial drone manufacturer.

---

## 5. Contributor & Automated Audit Gate

All contributions to OpenWayline must satisfy the following automated verification gates prior to release:

1. **Original Authorship**: Contributors certify that submitted code is original work or derived solely from permissively licensed open-source software with proper attribution.
2. **Binary & Asset Hygiene**: No opaque third-party binary blobs (`.wasm`, `.so`, `.dll`, `.exe`, or copied `.glb` assets) may be committed to the repository.
3. **Dependency License Audit**: All entries in `package-lock.json` must resolve to permissive licenses (MIT / Apache-2.0 / BSD / ISC / CC0 / 0BSD / Unlicense).
4. **Protocol Conformance**: Generated `.kmz` archives are verified against public WPML 1.0.6 schemas via automated compile-and-parse round-trip tests across every supported mission mode.
