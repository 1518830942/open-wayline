# Security Policy

## Supported Versions

OpenWayline follows [Semantic Versioning](https://semver.org/). Security fixes are provided for the latest minor release line:

| Version | Supported |
| :--- | :---: |
| `1.2.x` | Yes |
| `< 1.2.0` | No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub Issues or Pull Requests.**

If you discover a security issue in OpenWayline, please report it privately using **GitHub Security Advisories (Private Vulnerability Reporting)** on this repository (`Security` → `Advisories` → `Report a vulnerability`).

Please include as much of the following information as possible so maintainers can reproduce and resolve the issue quickly:

- Affected package(s) (`@open-wayline/core`, `@open-wayline/worker`, `@open-wayline/sdk`, `@open-wayline/web`, or `@open-wayline/server`) and version / commit.
- Concrete reproduction steps, minimal proof-of-concept input (e.g., malformed `.kmz`, `.tif`, HTTP request, or `postMessage` snippet), and observed vs. expected behavior.
- Potential security or safety impact assessment.

### Response & Disclosure Timeline

- **Acknowledgment**: Within **3 business days** of receipt.
- **Initial Triage & Severity Assessment**: Within **7 business days**.
- **Coordinated Disclosure**: Maintainers will work with reporters to ship a fix and publish an advisory before public details are disclosed.

---

## Security-Sensitive Components

We particularly welcome security reports covering:

1. **Archive & Raster Parsing (`@open-wayline/core`)**: Streaming ZIP decompression with strict compressed/uncompressed size, entry-count, zip-bomb ratio, and path-traversal limits, strict W3C XML 1.0 C0 control-character sanitization and `<!ENTITY>` protection for `template.kml` / `waylines.wpml`, recursive prototype-pollution stripping & schema validation on `<ExtendedData>` JSON, independent 18+1-rule WPML hardware compliance linting (`validateDjiWpmlCompliance`), and bounded GeoTIFF pixel allocation and DataView checks.
2. **Cross-Origin Iframe Bridge (`@open-wayline/sdk` & `apps/web`)**: Strict `targetOrigin` / `parentOrigin` allowlist verification, `event.source` checking, `javascript:`/wildcard/opaque origin rejection, and defensive `postMessage` envelope validation.
3. **Optional REST Server (`@open-wayline/server`)**: Dual-stack local binding, request body size enforcement (both `Content-Length` pre-check and chunked streaming), route parameter validation, field-allowlist JSON sanitization against prototype pollution, corrupt on-disk JSON isolation, keyed write/delete serialization, `400 EMPTY_WAYLINE` blocking on 0-waypoint `.kmz` exports, multipart upload handling, CORS headers, and RFC 3986 S3 bucket/key validation & SigV4 signing.
4. **Pre-Flight Safety Validator (`@open-wayline/core`)**: Blocking `EMPTY_WAYLINE` (`0`-waypoint) guard, full-segment DEM terrain clearance scanning, antimeridian-aware (`±180°`) 2D segment-polygon intersection and normalized AGL 3D NFZ altitude overlap checks, altitude/speed/coordinate bounds, gimbal mechanical limits, and shutter motion-blur validation.

---

## Flight Safety Disclaimer

OpenWayline's pre-flight safety guardrails, altitude conversions, terrain-following interpolation, and WPML `.kmz` compiler are engineering planning aids provided **"AS IS"** under the MIT License without warranty of any kind.

Automated software checks **never** replace pilot-in-command judgment, local civil aviation regulations, visual line-of-sight rules, airspace authorization checks, physical obstacle inspection, or pre-flight aircraft/firmware verification. Always inspect exported `.kmz` routes in your ground control station before flight.
