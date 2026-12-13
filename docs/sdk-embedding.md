# Embedding OpenWayline SDK (`@open-wayline/sdk`)

`@open-wayline/sdk` lets any web application—Vue, React, Angular, plain HTML, or server-rendered Java Spring Boot / Go management portals—embed the full OpenWayline 3D Wayline Workbench with zero framework coupling.

Communication runs over an **origin-verified `iframe` + `Window.postMessage` RPC bridge** (`BRIDGE_CHANNEL = 'open-wayline-bridge'`, `BRIDGE_PROTOCOL_VERSION = '1.0.0'`) so CesiumJS WebGL contexts, Web Workers, and styles stay cleanly isolated from the host page.

---

## 1. Quick Start

### 1.1 Vanilla HTML / UMD Script (`window.OpenWayline`)

Include the built UMD bundle from `packages/sdk/dist/` (see [`examples/embed-host.html`](../examples/embed-host.html)):

```html
<div id="wayline-container" style="width: 100%; height: 720px;"></div>
<script src="/sdk/open-wayline-sdk.umd.js"></script>
<script>
  const editor = new window.OpenWayline.OpenWaylineEditor({
    editorUrl: 'http://localhost:5173/',
    targetOrigin: 'http://localhost:5173',
    theme: 'dark',
    locale: 'zh',
    onReady: ({ protocolVersion }) => {
      console.log('OpenWayline embedded editor ready, protocol', protocolVersion);
    },
    onMissionChange: ({ mission, stats }) => {
      console.log('Mission updated:', mission.name, stats);
    },
    onSaveRequest: async ({ mission, kmzBytes, fileName }) => {
      // Validate & upload compiled .kmz directly to your Java/Go/S3 backend
      await fetch('/api/kmz/validate?strictTemplate=true', {
        method: 'POST',
        body: kmzBytes,
        headers: { 'Content-Type': 'application/vnd.google-earth.kmz' }
      });
    },
    onValidationChange: (report) => {
      console.log('Safety passed:', report.passed, 'errors:', report.errorCount);
    },
    onError: (err) => {
      console.error('OpenWayline SDK error:', err.code, err.message);
    }
  });

  editor.mount('#wayline-container');
</script>
```

### 1.2 Modern ESM / TypeScript (Vue, React, Angular)

```ts
import { OpenWaylineEditor } from '@open-wayline/sdk';

const editor = new OpenWaylineEditor({
  editorUrl: 'https://wayline.example.com/',
  targetOrigin: 'https://wayline.example.com',
  theme: 'dark',
  locale: 'en',
  requestTimeoutMs: 15_000,
  readyTimeoutMs: 20_000,
  onMissionChange: ({ mission, stats }) => {
    // Sync draft state or update host breadcrumb
  },
  onSaveRequest: async ({ mission, kmzBytes, fileName }) => {
    // Persist mission JSON and compiled .kmz bytes
  },
  onValidationChange: (report) => {
    // Gate host "Dispatch to Drone" button if report.errorCount > 0
  }
});

editor.mount(containerElement);
await editor.waitUntilReady();

await editor.loadMission(initialMission);

// Export compiled WPML 1.0.6 .kmz in Strict DJI Mode (strips <ExtendedData>, official templates)
const {
  kmzBytes,
  fileName,
  sizeBytes,
  templateKml,
  waylinesWpml,
  djiCompliance
} = await editor.exportKmz({ djiStrictMode: true });

console.log('DJI compliance:', djiCompliance?.compliant, djiCompliance?.score);

// Clean teardown on unmount
editor.destroy();
```

---

## 2. Public SDK API Reference

### 2.1 Constructor Options (`OpenWaylineEditorOptions`)

| Option | Type | Required | Description |
| :--- | :--- | :---: | :--- |
| `editorUrl` | `string` | Yes | Base URL of the hosted OpenWayline web app (`embed=1`, `parentOrigin`, and initial `theme`/`locale` query params are appended automatically; `javascript:` and non-HTTP(S) schemes are rejected) |
| `targetOrigin` | `string` | Recommended | Explicit strict origin (e.g. `'https://wayline.example.com'`); defaults to normalized `new URL(editorUrl).origin`. Wildcard `'*'` and opaque `'null'` origins are rejected |
| `theme` | `'dark' \| 'light'` | No | Initial UI theme passed to the embedded editor |
| `locale` | `'zh' \| 'en'` | No | Initial UI language passed to the embedded editor |
| `requestTimeoutMs` | `number` | No | Per-command RPC timeout in milliseconds (default `15000`) |
| `readyTimeoutMs` | `number` | No | Initial handshake timeout in milliseconds (default `20000`) |
| `iframeTitle` | `string` | No | Custom accessible `title` attribute on the created `<iframe>` |
| `iframeClassName` | `string` | No | Custom CSS class name applied to the created `<iframe>` |
| `sandbox` | `string` | No | Optional `sandbox` attribute applied to the `<iframe>` |
| `onReady` | `(payload) => void` | No | Fired when the embedded editor completes the bridge handshake (`{ protocolVersion, capabilities? }`) |
| `onMissionChange` | `(payload) => void` | No | Fired when mission parameters, waypoints, or compiled stats update (`{ mission, stats? }`) |
| `onSaveRequest` | `(payload) => void` | No | Fired when the operator triggers **Save** inside the embedded workbench (`{ mission, kmzBytes?, fileName? }`) |
| `onValidationChange` | `(report) => void` | No | Fired when the 6-domain pre-flight safety check updates (`{ passed, errorCount, warningCount, infoCount?, issues, domainStatus? }`) |
| `onError` | `(error) => void` | No | Fired on bridge protocol errors, timeouts, or listener failures (`{ code, message, details? }`) |

### 2.2 Instance Methods

| Method | Signature | Description |
| :--- | :--- | :--- |
| `mount` | `mount(container: HTMLElement \| string): this` | Creates and mounts the `iframe` into a DOM element or CSS selector and attaches origin-verified listeners |
| `waitUntilReady` | `waitUntilReady(timeoutMs?): Promise<{ protocolVersion, capabilities? }>` | Resolves once the embedded editor announces readiness via `ready` event or `ping` probe |
| `destroy` | `destroy(): void` | Removes listeners, rejects any pending RPC calls, and removes the `iframe` from DOM |
| `ping` | `ping(timeoutMs?): Promise<{ protocolVersion, ready }>` | Checks child bridge liveness and protocol version |
| `loadMission` | `loadMission(mission): Promise<{ loaded, missionId? }>` | Loads a canonical `@open-wayline/core` `Mission` payload into the 3D workbench |
| `getMission` | `getMission(): Promise<{ mission }>` | Fetches the active mission state from the embedded workbench |
| `importKmz` | `importKmz(kmzBytes, fileName?): Promise<{ mission, warnings? }>` | Transfers binary `.kmz` bytes (`Uint8Array` or `ArrayBuffer`) as a Transferable buffer and parses it in the workbench |
| `exportKmz` | `exportKmz(options?: ExportKmzOptions): Promise<ExportKmzResult>` | Compiles the active mission to a standard WPML 1.0.6 `.kmz` archive and returns `{ kmzBytes, fileName, sizeBytes, templateKml?, waylinesWpml?, djiCompliance? }`. Pass `{ djiStrictMode: true | false }` to override strict export (`19/19` rules, no `<ExtendedData>`), or omit options to inherit the active workbench toggle. Rejects with `EMPTY_WAYLINE` if the active mission has `0` executable waypoints |
| `setTheme` | `setTheme(theme: 'dark' \| 'light'): Promise<{ theme }>` | Switches workbench theme dynamically at runtime |
| `setLocale` | `setLocale(locale: 'zh' \| 'en'): Promise<{ locale }>` | Switches workbench UI language dynamically at runtime |
| `setBasemap` | `setBasemap(config: BasemapConfig): Promise<{ provider }>` | Selects built-in basemap (`carto-dark`, `carto-light`, `osm`, `esri-imagery`, `offline-grid`) or `'custom'` with XYZ/TMS `url` |
| `load3DTiles` | `load3DTiles(url: string, name?): Promise<{ loaded, url, name? }>` | Streams an OGC 3D Tiles (`tileset.json`) dataset into the 3D viewport |
| `setNoFlyZones` | `setNoFlyZones(nfzs): Promise<{ count }>` | Replaces active No-Fly Zones for 3D rendering and live safety validation |
| `on` / `off` | `on(event, listener): () => void` | Subscribes/unsubscribes to `ready`, `missionChange`, `saveRequest`, `validationChange`, or `error` (shorthand `onReady()`, `onMissionChange()`, etc. also return unsubscribe functions) |

---

## 3. Bridge Wire Protocol (`@open-wayline/sdk/protocol` & `@open-wayline/sdk/child-bridge`)

Both the host SDK (`OpenWaylineEditor`) and the embedded editor (`apps/web`, wired via `attachChildBridge`) share exact wire definitions from `packages/sdk/src/protocol.ts` (including `ExportKmzOptions`, `BridgeDjiComplianceReport`, and `BridgeDjiComplianceIssue`).

```mermaid
sequenceDiagram
    participant Host as Host Page (@open-wayline/sdk)
    participant Iframe as Embedded Workbench (apps/web?embed=1)

    Host->>Iframe: Mount <iframe src="...?embed=1&parentOrigin=...">
    Iframe-->>Host: event "ready" (protocolVersion="1.0.0")
    Host->>Iframe: request (id=owl_1): command="setTheme" { theme: "dark" }
    Iframe-->>Host: response (id=owl_1): ok=true, result={ theme: "dark" }
    Host->>Iframe: request (id=owl_2): command="loadMission" { mission }
    Iframe-->>Host: response (id=owl_2): ok=true, result={ loaded: true }
    Iframe-->>Host: event "missionChange" { mission, stats }
    Iframe-->>Host: event "validationChange" { passed, errorCount, issues }
    Host->>Iframe: request (id=owl_3): command="exportKmz" { djiStrictMode: true }
    Iframe-->>Host: response (id=owl_3): ok=true, result={ kmzBytes, fileName, sizeBytes, djiCompliance }
```

Every `postMessage` envelope is validated before dispatch:
- **`channel`**: `'open-wayline-bridge'` (ignores unrelated messages on the window).
- **`version`**: `'1.0.0'` (`BRIDGE_PROTOCOL_VERSION`).
- **`kind`**: `'request'` | `'response'` | `'event'`.
- **`id`**: unique correlation ID linking `'request'` and `'response'` pairs with deterministic timeout rejection (`OpenWaylineBridgeError` with code `'TIMEOUT'`); internal `iframe.load` readiness probes cancel silently upon `ready` so slow network boots never emit spurious timeout errors.
- **`command`** (requests/responses) or **`event`** (pushed notifications): strictly allowlisted against `VALID_COMMANDS` and `VALID_EVENTS`, with defensive error/payload validation so malformed frames never leave unsettled promises or uncaught exceptions.
- **Origin & Source Check**: Both ends enforce `isOriginAllowed(event.origin, expectedOrigin)` AND `event.source === expectedWindow` on every single message.

---

## 4. Integrating with Java Spring Boot / Go Backends

Because OpenWayline executes all geometry planning, hardware compliance linting, and WPML `.kmz` compilation inside the browser's Web Worker, **your Java or Go backend does not need to re-implement polygon sweeping, DEM sampling, or 3D projections**.

### Recommended Enterprise Integration Pattern

```mermaid
flowchart LR
    Portal["Enterprise Web Portal (Spring Boot / Go / Vue / React)"]
    Iframe["Embedded OpenWayline Editor (iframe)"]
    BizAPI["Your Java / Go Mission Service"]
    ValSvc["Optional @open-wayline/server (Stateless KMZ + DJI Linter)"]
    ObjStore["S3 / MinIO Object Storage"]
    Fleet["Drone / Dock Fleet Gateway"]

    Portal -->|"Embed via @open-wayline/sdk"| Iframe
    Iframe -->|"exportKmz({ djiStrictMode: true }) / onSaveRequest"| Portal
    Portal -->|"1. Request Presigned PUT URL"| BizAPI
    Portal -.->|"2. Direct PUT .kmz"| ObjStore
    Portal -->|"3. Commit mission metadata + objectKey"| BizAPI
    BizAPI -->|"4. POST /api/kmz/validate?strictTemplate=true"| ValSvc
    BizAPI -->|"5. Dispatch signed .kmz URL"| Fleet
```

1. **Direct Object Storage Upload**: When `onSaveRequest` fires or `exportKmz({ djiStrictMode: true })` resolves, request a short-lived S3/MinIO presigned PUT URL from your Java/Go API and upload `.kmz` directly from the browser so large archives never saturate backend JVM/Go heap memory.
2. **Authoritative Server-Side Validation & Strict Export**:
   - **`POST /api/kmz/validate?strictTemplate=true`** (accepts raw binary `.kmz`, `multipart/form-data`, or JSON): executes BOTH `validateMissionSafety` (6 domains) and `validateDjiWpmlCompliance` (19 hardware rules), returning `{ valid, safety, djiCompliance, stats }` where `valid = safety.passed && djiCompliance.compliant`.
   - **`GET /api/missions/:id/kmz?djiStrict=true`**: compiles and downloads a strict DJI `.kmz` and attaches CORS-exposed headers `X-OpenWayline-Dji-Compliant` and `X-OpenWayline-Dji-Score` (returns `400 EMPTY_WAYLINE` if a saved draft mission currently compiles to `0` executable waypoints).
   - Default `@open-wayline/server` listener binds dual-stack (`[::1]` and `127.0.0.1`) when `HOST` is unset so both `http://localhost:3100` and `http://127.0.0.1:3100` connect reliably across macOS, Linux, and Windows.
   - Or implement the exact OpenAPI 3.1 contract documented in [`apps/server/openapi.yaml`](../apps/server/openapi.yaml) on your existing Java/Go backend.
3. **Fleet Dispatch**: Persist the compiled `.kmz` URL, checksum, `djiCompliance.score`, and flight statistics (`totalDistanceM`, `estimatedDurationSec`, `photoCount`) in your mission database and dispatch the standard WPML 1.0.6 `.kmz` package to aircraft or automated docks.

---

## 5. Production Security Checklist

- **Always Specify Exact `targetOrigin`**: Wildcard `'*'`, opaque `'null'`, and non-HTTP(S) schemes (such as `javascript:`) are rejected by `OpenWaylineEditor` and `attachChildBridge`.
- **Restrict Framing with CSP**: Serve `apps/web` with an explicit `Content-Security-Policy: frame-ancestors https://your-portal.example.com;` header so unauthorized third-party sites cannot frame your workbench deployment.
- **Avoid Sensitive Tokens in URLs**: Keep auth tokens in your host application session and perform authenticated uploads in `onSaveRequest` rather than putting bearer tokens into the `iframe` query string.
- **Server-Side Safety & Hardware Compliance Re-Check**: Treat browser-side safety and DJI compliance checks as instant operator guidance and always re-validate `.kmz` packages via `POST /api/kmz/validate?strictTemplate=true` before automated fleet or dock dispatch.
