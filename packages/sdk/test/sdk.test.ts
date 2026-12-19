import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_CHANNEL, BRIDGE_PROTOCOL_VERSION, OpenWaylineBridgeError, OpenWaylineEditor,
  asReceivedUint8Array, attachChildBridge, createEventMessage, createRequestMessage, createSuccessResponse,
  isBridgeEvent, isBridgeMessage, isBridgeRequest, isBridgeResponse, isOriginAllowed,
  normalizeOrigin, toTransferableArrayBuffer, toUint8Array,
  type BridgeMessage, type BridgeMissionPayload,
} from '../src/index.js';

const HOST = 'https://platform.example.com';
const EDITOR = 'https://editor.openwayline.dev';

function createMockWindowPair(hostOrigin = HOST, editorOrigin = EDITOR) {
  const hostLs = new Set<(e: MessageEvent) => void>(), childLs = new Set<(e: MessageEvent) => void>();
  const iframeStub = document.createElement('iframe');
  const fire = (set: Set<(e: MessageEvent) => void>, data: unknown, origin: string, source: unknown) => {
    const ev = { data, origin, source } as unknown as MessageEvent;
    for (const fn of [...set]) fn(ev);
  };
  const mkHub = (ls: Set<(e: MessageEvent) => void>, senderOrigin: string, expectedTarget: string, getSource: () => unknown) => ({
    addEventListener: (t: string, fn: (e: MessageEvent) => void) => { if (t === 'message') ls.add(fn); },
    removeEventListener: (t: string, fn: (e: MessageEvent) => void) => { if (t === 'message') ls.delete(fn); },
    postMessage: (data: unknown, targetOrigin: string) => {
      if (targetOrigin === expectedTarget) queueMicrotask(() => fire(ls, data, senderOrigin, getSource()));
    },
  });
  const childWin: Record<string, unknown> = {
    location: new URL(`${editorOrigin}/?embed=1&parentOrigin=${encodeURIComponent(hostOrigin)}`),
    ...mkHub(childLs, hostOrigin, editorOrigin, () => hostWin),
  };
  const hostWin: Record<string, unknown> = {
    location: new URL(`${hostOrigin}/host.html`),
    document: { querySelector: (sel: string) => document.querySelector(sel), createElement: (tag: string) => (tag === 'iframe' ? iframeStub : document.createElement(tag)) },
    ...mkHub(hostLs, editorOrigin, hostOrigin, () => childWin),
  };
  childWin.parent = hostWin;
  Object.defineProperty(iframeStub, 'contentWindow', { value: childWin, configurable: true });
  return {
    hostWin: hostWin as unknown as Window, childWin: childWin as unknown as Window, iframeStub,
    dispatchToHost: (data: unknown, origin: string, source: unknown = childWin) => fire(hostLs, data, origin, source),
    dispatchToChild: (data: unknown, origin: string, source: unknown = hostWin) => fire(childLs, data, origin, source),
  };
}

const mkContainer = (id?: string) => {
  const el = document.createElement('div');
  if (id) el.id = id;
  document.body.appendChild(el);
  return el;
};
const DEMO_MISSION: BridgeMissionPayload = {
  id: 'mission-demo-01', name: 'Campus Inspection', type: 'waypoint', droneId: 'm3e',
  waypoints: [{ id: 'wp-1', index: 0, lng: 120.155, lat: 30.274, alt: 60, actions: [] }],
};
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
afterEach(() => { document.body.innerHTML = ''; });

describe('SDK protocol helpers & strict origin validation', () => {
  it('normalizes http/https origins and rejects wildcards and opaque origins', () => {
    expect(normalizeOrigin('https://editor.openwayline.org/app/?x=1')).toBe('https://editor.openwayline.org');
    expect(normalizeOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    for (const bad of ['*', '', 'javascript:alert(1)', 'file:///tmp/index.html']) expect(() => normalizeOrigin(bad)).toThrow();
  });

  it('enforces exact origin allowlists', () => {
    expect(isOriginAllowed('https://host.example.com', 'https://host.example.com')).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', 'https://host.example.com')).toBe(false);
    expect(isOriginAllowed('https://host.example.com', '*')).toBe(false);
    expect(isOriginAllowed('null', 'https://host.example.com')).toBe(false);
    expect(isOriginAllowed('http://localhost:8080', ['https://prod.example.com', 'http://localhost:8080/'])).toBe(true);
  });

  it('validates message type guards accurately', () => {
    const evt = createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION });
    expect([isBridgeMessage(evt), isBridgeEvent(evt), isBridgeRequest(evt), isBridgeResponse(evt)]).toEqual([true, true, false, false]);
    expect(isBridgeResponse(createSuccessResponse('req-1', 'setTheme', { theme: 'light' }))).toBe(true);
    expect(isBridgeMessage({ channel: 'wrong', version: '1.0.0', kind: 'event', event: 'ready' })).toBe(false);
  });

  it('clones binary KMZ inputs without mutating caller views', () => {
    const original = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const copy = toUint8Array(original);
    copy[0] = 0xff;
    expect(original[0]).toBe(0x50);
    const ab = toTransferableArrayBuffer(original);
    expect([ab.byteLength, new Uint8Array(ab)[0]]).toEqual([6, 0x50]);

    const originSet = new Set(['https://host.example.com', 'http://localhost:8080']);
    expect([isOriginAllowed('https://host.example.com', originSet), isOriginAllowed('https://evil.example.com', originSet), isOriginAllowed('*', originSet)]).toEqual([true, false, false]);
    expect(asReceivedUint8Array(original)).toBe(original);
    const wrappedSub = asReceivedUint8Array(original.subarray(1, 4));
    expect(wrappedSub.buffer).toBe(original.buffer);
    expect(Array.from(wrappedSub)).toEqual([0x4b, 0x03, 0x04]);
  });

  it('R3-C4: rejects spoofed Symbol.toStringTag / fake prototype / Proxy binary buffers while accepting real cross-realm ArrayBuffer and SharedArrayBuffer', () => {
    const spoofedInputs: unknown[] = [
      { [Symbol.toStringTag]: 'ArrayBuffer' },
      { [Symbol.toStringTag]: 'ArrayBuffer', length: 4, 0: 0x50, 1: 0x4b, 2: 0x03, 3: 0x04 },
      { [Symbol.toStringTag]: 'SharedArrayBuffer', length: 4, 0: 1, 1: 2, 2: 3, 3: 4 },
      Object.create(ArrayBuffer.prototype),
      Object.defineProperties(Object.create(ArrayBuffer.prototype), { byteLength: { value: 4 }, length: { value: 4 } }),
      Object.create(SharedArrayBuffer.prototype),
      new Proxy(new ArrayBuffer(4), {}),
      new Proxy(new SharedArrayBuffer(4), {}),
    ];
    for (const bad of spoofedInputs) {
      expect(() => asReceivedUint8Array(bad as Uint8Array)).toThrow(TypeError);
      expect(() => toTransferableArrayBuffer(bad as Uint8Array)).toThrow(TypeError);
      expect(() => toUint8Array(bad as Uint8Array)).toThrow(TypeError);
    }

    // Real cross-realm ArrayBuffer & SharedArrayBuffer still work cleanly
    const crossAb = vm.runInNewContext('Uint8Array.from([0x50, 0x4b, 0x03, 0x04]).buffer') as ArrayBuffer;
    const crossSab = vm.runInNewContext('(() => { const s = new SharedArrayBuffer(4); new Uint8Array(s).set([9, 8, 7, 6]); return s; })()') as unknown as ArrayBuffer;
    expect(Array.from(asReceivedUint8Array(crossAb))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(Array.from(new Uint8Array(toTransferableArrayBuffer(crossAb)))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(Array.from(toUint8Array(crossAb))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(Array.from(asReceivedUint8Array(crossSab))).toEqual([9, 8, 7, 6]);
    expect(Array.from(new Uint8Array(toTransferableArrayBuffer(crossSab)))).toEqual([9, 8, 7, 6]);
    expect(Array.from(toUint8Array(crossSab))).toEqual([9, 8, 7, 6]);
  });

  it('R4-C1: extracts exact bytes from proto-mutated & property-shadowed ArrayBufferView via internal-slot getters without truncation, corruption, or crash', () => {
    const sampleBytes = [0x50, 0x4b, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44];
    const mkVariants = (): unknown[] => {
      const u8Null = new Uint8Array(sampleBytes);
      Object.setPrototypeOf(u8Null, null);

      const i32AsU8 = new Int32Array(new Uint8Array(sampleBytes).buffer);
      Object.setPrototypeOf(i32AsU8, Uint8Array.prototype);

      const dvAsU8 = new DataView(new Uint8Array(sampleBytes).buffer);
      Object.setPrototypeOf(dvAsU8, Uint8Array.prototype);

      const u8AsAb = new Uint8Array(sampleBytes);
      Object.setPrototypeOf(u8AsAb, ArrayBuffer.prototype);

      const shadowedU8 = new Uint8Array(sampleBytes);
      Object.defineProperties(shadowedU8, {
        buffer: { value: new ArrayBuffer(0) },
        byteOffset: { value: 99 },
        byteLength: { value: 0 },
      });

      const padded = new Uint8Array([0xff, ...sampleBytes, 0xee]);
      const subNull = padded.subarray(1, 9);
      Object.setPrototypeOf(subNull, null);

      const dvSubAsU8 = new DataView(padded.buffer, 1, 8);
      Object.setPrototypeOf(dvSubAsU8, Uint8Array.prototype);

      const crossI32AsU8 = vm.runInNewContext(`new Int32Array(Uint8Array.from(${JSON.stringify(sampleBytes)}).buffer)`);
      Object.setPrototypeOf(crossI32AsU8, Uint8Array.prototype);

      const crossDvAsU8 = vm.runInNewContext(`new DataView(Uint8Array.from(${JSON.stringify(sampleBytes)}).buffer)`);
      Object.setPrototypeOf(crossDvAsU8, Uint8Array.prototype);

      return [u8Null, i32AsU8, dvAsU8, u8AsAb, shadowedU8, subNull, dvSubAsU8, crossI32AsU8, crossDvAsU8];
    };

    for (const variant of mkVariants()) {
      const received = asReceivedUint8Array(variant as Uint8Array);
      expect(received).toBeInstanceOf(Uint8Array);
      expect(Object.prototype.toString.call(received)).toBe('[object Uint8Array]');
      expect(Array.from(received)).toEqual(sampleBytes);

      const xfer = toTransferableArrayBuffer(variant as Uint8Array);
      expect(xfer).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(xfer))).toEqual(sampleBytes);

      const copied = toUint8Array(variant as Uint8Array);
      expect(copied).toBeInstanceOf(Uint8Array);
      expect(Array.from(copied)).toEqual(sampleBytes);
    }

    // Genuine full-buffer Uint8Array still preserves zero-copy identity fast path
    const genuine = new Uint8Array(sampleBytes);
    expect(asReceivedUint8Array(genuine)).toBe(genuine);

    // Detached ArrayBuffer and detached Uint8Array reject cleanly with TypeError
    const detachedAb = new ArrayBuffer(8);
    const detachedU8 = new Uint8Array(detachedAb);
    structuredClone(detachedAb, { transfer: [detachedAb] });
    expect(() => asReceivedUint8Array(detachedAb)).toThrow(TypeError);
    expect(() => asReceivedUint8Array(detachedU8)).toThrow(TypeError);
    expect(() => toTransferableArrayBuffer(detachedAb)).toThrow(TypeError);
    expect(() => toTransferableArrayBuffer(detachedU8)).toThrow(TypeError);
  });

  it('R4-C2: exposes proper CommonJS entry via require("@open-wayline/sdk") without globalThis.OpenWayline pollution while preserving ES & UMD builds', () => {
    const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
      main: string;
      exports: { '.': { import: string; require: string } };
    };
    expect(pkgJson.main).toBe('./dist/open-wayline-sdk.cjs');
    expect(pkgJson.exports['.'].require).toBe('./dist/open-wayline-sdk.cjs');
    expect(pkgJson.exports['.'].import).toBe('./dist/open-wayline-sdk.es.js');

    const cjsPath = path.join(pkgDir, 'dist/open-wayline-sdk.cjs');
    const esPath = path.join(pkgDir, 'dist/open-wayline-sdk.es.js');
    const umdPath = path.join(pkgDir, 'dist/open-wayline-sdk.umd.js');
    expect(fs.existsSync(cjsPath)).toBe(true);
    expect(fs.existsSync(esPath)).toBe(true);
    expect(fs.existsSync(umdPath)).toBe(true);

    const req = createRequire(import.meta.url);
    const resolved = req.resolve(pkgDir);
    expect(resolved).toBe(cjsPath);
    delete req.cache[resolved];
    const hadGlobal = Object.prototype.hasOwnProperty.call(globalThis, 'OpenWayline');
    const prevGlobal = (globalThis as Record<string, unknown>).OpenWayline;
    delete (globalThis as Record<string, unknown>).OpenWayline;
    try {
      const cjsSdk = req(pkgDir) as Record<string, unknown>;
      expect(Object.keys(cjsSdk).sort()).toHaveLength(18);
      expect(typeof cjsSdk.OpenWaylineEditor).toBe('function');
      expect(typeof cjsSdk.attachChildBridge).toBe('function');
      expect(typeof cjsSdk.asReceivedUint8Array).toBe('function');
      expect((globalThis as Record<string, unknown>).OpenWayline).toBeUndefined();

      // Verify UMD bundle still attaches window.OpenWayline in script contexts
      const sandbox = vm.createContext({ globalThis: {} as Record<string, unknown>, self: {} as Record<string, unknown> });
      sandbox.self = sandbox;
      sandbox.globalThis = sandbox;
      vm.runInContext(fs.readFileSync(umdPath, 'utf8'), sandbox);
      expect(Object.keys((sandbox.OpenWayline as Record<string, unknown>) ?? {}).sort()).toEqual(Object.keys(cjsSdk).sort());
    } finally {
      if (hadGlobal) (globalThis as Record<string, unknown>).OpenWayline = prevGlobal;
      else delete (globalThis as Record<string, unknown>).OpenWayline;
    }
  });
});

describe('OpenWaylineEditor <-> attachChildBridge full end-to-end handshake & RPC', () => {
  it('mounts iframe with embed & parentOrigin params, completes handshake, and executes all commands', async () => {
    const { hostWin, childWin, iframeStub } = createMockWindowPair();
    const container = mkContainer('editor-mount');
    let activeMission: BridgeMissionPayload | null = null;
    const [readySpy, missionChangeSpy, saveRequestSpy, validationChangeSpy, errorSpy] = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()];

    const childBridge = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: childWin, capabilities: ['wpml-1.0.6', '3d-tiles'],
      handlers: {
        loadMission: ({ mission }) => ((activeMission = mission), { loaded: true, missionId: mission.id }),
        getMission: () => ({ mission: activeMission }),
        importKmz: ({ kmzBytes, fileName }) => {
          expect(toUint8Array(kmzBytes).byteLength).toBe(4);
          return { mission: { id: 'imported-1', name: fileName ?? 'Imported Mission', type: 'waypoint' }, warnings: [] };
        },
        exportKmz: () => {
          const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xaa, 0xbb]);
          return { kmzBytes: bytes, fileName: 'campus.kmz', sizeBytes: bytes.byteLength, templateKml: '<kml/>', waylinesWpml: '<kml/>' };
        },
        setTheme: ({ theme }) => ({ theme }), setLocale: ({ locale }) => ({ locale }),
        setBasemap: ({ config }) => ({ provider: config.provider }),
        load3DTiles: ({ url, name }) => ({ loaded: true, url, name }),
        setNoFlyZones: ({ nfzs }) => ({ count: nfzs.length }),
      },
    });
    const editor = new OpenWaylineEditor({
      editorUrl: `${EDITOR}/studio`, theme: 'dark', locale: 'en', hostWindow: hostWin,
      onReady: readySpy, onMissionChange: missionChangeSpy, onSaveRequest: saveRequestSpy, onValidationChange: validationChangeSpy, onError: errorSpy,
    });
    editor.mount('#editor-mount');
    expect([editor.isMounted, container.contains(iframeStub)]).toEqual([true, true]);

    const src = new URL(iframeStub.src);
    expect([src.origin, src.searchParams.get('embed'), src.searchParams.get('theme'), src.searchParams.get('locale'), src.searchParams.get('parentOrigin')])
      .toEqual([EDITOR, '1', 'dark', 'en', HOST]);

    childBridge.emitReady();
    const readyPayload = await editor.waitUntilReady();
    expect(readyPayload.protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);
    expect(readyPayload.capabilities).toContain('wpml-1.0.6');
    expect(readySpy).toHaveBeenCalledTimes(1);

    expect(await editor.loadMission(DEMO_MISSION)).toEqual({ loaded: true, missionId: 'mission-demo-01' });
    expect((await editor.getMission()).mission?.name).toBe('Campus Inspection');

    const kmzIn = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    expect((await editor.importKmz(kmzIn, 'route.kmz')).mission.name).toBe('route.kmz');
    expect(kmzIn.byteLength).toBe(4);

    const exportRes = await editor.exportKmz();
    expect([exportRes.fileName, exportRes.sizeBytes, Array.from(exportRes.kmzBytes)]).toEqual(['campus.kmz', 6, [0x50, 0x4b, 0x03, 0x04, 0xaa, 0xbb]]);
    expect(await editor.setTheme('light')).toEqual({ theme: 'light' });
    expect(await editor.setLocale('zh')).toEqual({ locale: 'zh' });
    expect(await editor.setBasemap({ provider: 'carto-light' })).toEqual({ provider: 'carto-light' });
    expect(await editor.load3DTiles('https://assets.example.com/campus/tileset.json', 'Campus'))
      .toEqual({ loaded: true, url: 'https://assets.example.com/campus/tileset.json', name: 'Campus' });
    expect(await editor.setNoFlyZones([{
      id: 'nfz-1', name: 'Helipad', severity: 'prohibited',
      polygon: [{ lng: 120.1, lat: 30.2 }, { lng: 120.11, lat: 30.2 }, { lng: 120.11, lat: 30.21 }],
    }])).toEqual({ count: 1 });

    childBridge.emit('missionChange', { mission: DEMO_MISSION, stats: { totalDistanceM: 420, estimatedDurationSec: 95, waypointCount: 1, photoCount: 1 } });
    childBridge.emit('validationChange', {
      passed: false, errorCount: 1, warningCount: 0,
      issues: [{ id: 'iss-1', domain: 'NFZ_CONFLICT', severity: 'error', code: 'NFZ_INTERSECTION', title: 'NFZ Intersection', message: 'Route intersects Helipad NFZ' }],
    });
    childBridge.emit('saveRequest', { mission: DEMO_MISSION, kmzBytes: new Uint8Array([1, 2, 3]), fileName: 'saved.kmz' });
    childBridge.emit('error', { code: 'TILES_FAILED', message: '404 loading tileset' });
    await tick();
    expect([missionChangeSpy.mock.calls.length, validationChangeSpy.mock.calls.length, saveRequestSpy.mock.calls.length]).toEqual([1, 1, 1]);
    expect(saveRequestSpy.mock.calls[0]?.[0]?.fileName).toBe('saved.kmz');
    expect(errorSpy).toHaveBeenCalledWith({ code: 'TILES_FAILED', message: '404 loading tileset' });

    editor.destroy(); childBridge.destroy();
    expect([editor.isMounted, container.contains(iframeStub)]).toEqual([false, false]);
  });

  it('drops messages from untrusted origins or mismatched window sources', async () => {
    const { hostWin, dispatchToHost } = createMockWindowPair();
    const readySpy = vi.fn();
    const editor = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin, onReady: readySpy, onError: vi.fn() });
    editor.mount(mkContainer());
    const spoofed: BridgeMessage = { channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION, kind: 'event', event: 'ready', payload: { protocolVersion: BRIDGE_PROTOCOL_VERSION } };
    dispatchToHost(spoofed, 'https://attacker.example.com');
    dispatchToHost(spoofed, EDITOR, {} as Window);
    expect(readySpy).not.toHaveBeenCalled();
    expect(editor.isReady).toBe(false);
    editor.destroy();
  });

  it('times out unresponsive commands cleanly and rejects pending requests on destroy()', async () => {
    const { hostWin, dispatchToHost } = createMockWindowPair();
    const errorSpy = vi.fn();
    const editor = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin, requestTimeoutMs: 40, onError: errorSpy });
    editor.mount(mkContainer());
    dispatchToHost(createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION }), EDITOR);
    await editor.waitUntilReady();

    await expect(editor.setTheme('light')).rejects.toMatchObject({ name: 'OpenWaylineBridgeError', code: 'TIMEOUT', command: 'setTheme' });
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ code: 'TIMEOUT' }));
    const inFlight = editor.setLocale('en');
    editor.destroy();
    await expect(inFlight).rejects.toBeInstanceOf(OpenWaylineBridgeError);
    await expect(inFlight).rejects.toMatchObject({ code: 'DESTROYED' });
  });

  it('recovers readiness via ping probe on iframe load and supports dynamic event unsubscription', async () => {
    const hostOrigin = 'https://portal.example.org', editorOrigin = 'https://studio.openwayline.org';
    const { hostWin, childWin, iframeStub } = createMockWindowPair(hostOrigin, editorOrigin);
    const container = mkContainer();
    const childBridge = attachChildBridge({ allowedParentOrigins: [hostOrigin], targetWindow: childWin, handlers: { setTheme: ({ theme }) => ({ theme }) } });
    const editor = new OpenWaylineEditor({ editorUrl: editorOrigin, hostWindow: hostWin });
    const unsubReady = editor.onReady(vi.fn()), missionSpy = vi.fn(), unsubMission = editor.onMissionChange(missionSpy);
    editor.mount(container);
    expect(editor.containerElement).toBe(container);

    iframeStub.dispatchEvent(new Event('load'));
    expect((await editor.waitUntilReady(2000)).protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);
    unsubMission(); unsubReady();
    childBridge.emit('missionChange', { mission: DEMO_MISSION });
    await tick();
    expect(missionSpy).not.toHaveBeenCalled();
    await expect(editor.load3DTiles('https://example.com/tileset.json'))
      .rejects.toMatchObject({ name: 'OpenWaylineBridgeError', code: 'UNSUPPORTED_COMMAND', command: 'load3DTiles' });
    editor.destroy(); childBridge.destroy();
  });

  it('S-01: attachChildBridge never trusts ?parentOrigin= to expand allowlist and rejects empty allowlist', async () => {
    const attacker = 'https://untrusted.attacker.example', trusted = 'https://trusted.platform.example';
    const { childWin, dispatchToChild } = createMockWindowPair(attacker, EDITOR);
    expect(() => attachChildBridge({ allowedParentOrigins: [], targetWindow: childWin, handlers: {} })).toThrow(/at least one/i);

    const loadSpy = vi.fn(() => ({ loaded: true }));
    const childBridge = attachChildBridge({ targetWindow: childWin, handlers: { loadMission: loadSpy } });
    expect(childBridge.parentOrigin).toBe(EDITOR);
    dispatchToChild({ channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION, kind: 'request', id: 'atk-1', command: 'loadMission', payload: { mission: DEMO_MISSION } }, attacker);
    await tick(15);
    expect(loadSpy).not.toHaveBeenCalled();
    childBridge.destroy();

    const pair2 = createMockWindowPair(trusted, EDITOR);
    const bridge2 = attachChildBridge({ allowedParentOrigins: ['https://primary.example', trusted], targetWindow: pair2.childWin, handlers: {} });
    expect(bridge2.parentOrigin).toBe(trusted);
    bridge2.destroy();
  });

  it('S-02 & S-08: blocks javascript:/data: editorUrl even with explicit targetOrigin and avoids listener leaks on mount failure', () => {
    const { hostWin } = createMockWindowPair('https://host.example', 'https://editor.example');
    for (const badUrl of ['javascript:void(0)', 'data:text/html,<h1>bad</h1>']) {
      expect(() => new OpenWaylineEditor({ editorUrl: badUrl, targetOrigin: 'https://editor.example', hostWindow: hostWin })).toThrow(/Unsupported origin protocol/i);
    }
    const addSpy = vi.spyOn(hostWin, 'addEventListener');
    const editor = new OpenWaylineEditor({ editorUrl: 'https://editor.example', hostWindow: hostWin });
    expect(() => editor.mount({ appendChild() { throw new Error('DOM append blocked'); } } as unknown as HTMLElement)).toThrow('DOM append blocked');
    expect(editor.isMounted).toBe(false);
    expect(addSpy).not.toHaveBeenCalled();

    const realContainer = mkContainer();
    editor.mount(realContainer);
    expect(() => editor.mount(realContainer)).toThrow(/create a new OpenWaylineEditor/i);
    editor.destroy();
  });

  it('S-04: handles malformed postMessage responses and null event payloads without zombie promises or crashes', async () => {
    const { hostWin, dispatchToHost } = createMockWindowPair();
    const [errorSpy, saveSpy] = [vi.fn(), vi.fn()];
    const editor = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin, requestTimeoutMs: 60, onError: errorSpy, onSaveRequest: saveSpy });
    editor.mount(mkContainer());
    const rawMsg = (extra: Record<string, unknown>) => ({ channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION, ...extra });

    dispatchToHost(rawMsg({ kind: 'event', event: 'ready', payload: null }), EDITOR);
    expect(editor.isReady).toBe(false);
    dispatchToHost(createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION }), EDITOR);
    expect((await editor.waitUntilReady()).protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);

    expect(() => dispatchToHost(rawMsg({ kind: 'event', event: 'saveRequest', payload: null }), EDITOR)).not.toThrow();
    expect(() => dispatchToHost(rawMsg({ kind: 'event', event: 'saveRequest', payload: { mission: DEMO_MISSION, kmzBytes: 'not-bytes' } }), EDITOR)).not.toThrow();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ code: 'MALFORMED_EVENT' }));

    const rpcPromise = editor.setTheme('light');
    dispatchToHost(rawMsg({ kind: 'response', id: 'non-matching-or-malformed', command: 'setTheme', ok: false }), EDITOR);
    editor.destroy();
    await expect(rpcPromise).rejects.toMatchObject({ code: 'DESTROYED' });
  });

  it('v1.1.0: exportKmz forwards { djiStrictMode: true } and returns djiCompliance report', async () => {
    const { hostWin, childWin } = createMockWindowPair();
    const receivedOptions: Array<{ djiStrictMode?: boolean }> = [];
    const childBridge = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: childWin,
      handlers: {
        exportKmz: (payload) => {
          receivedOptions.push(payload);
          const strict = Boolean(payload?.djiStrictMode), rules = strict ? 19 : 18;
          const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, strict ? 0x01 : 0x00]);
          return {
            kmzBytes: bytes, fileName: strict ? 'campus-strict-dji.kmz' : 'campus.kmz',
            sizeBytes: bytes.byteLength, templateKml: strict ? '<kml/>' : '<kml><ExtendedData/></kml>', waylinesWpml: '<kml/>',
            djiCompliance: { compliant: true, score: 100, checkedRules: rules, passedRules: rules, strictTemplate: strict, issues: [], summary: `${rules}/${rules} checks passed` },
          };
        },
      },
    });
    const editor = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin });
    editor.mount(mkContainer());
    childBridge.emitReady();
    await editor.waitUntilReady();

    const standard = await editor.exportKmz();
    expect(standard).toMatchObject({ fileName: 'campus.kmz', djiCompliance: { strictTemplate: false, score: 100 } });
    const strictRes = await editor.exportKmz({ djiStrictMode: true });
    expect(receivedOptions).toEqual([{}, { djiStrictMode: true }]);
    expect(strictRes).toMatchObject({ fileName: 'campus-strict-dji.kmz', sizeBytes: 5, djiCompliance: { compliant: true, score: 100, checkedRules: 19, passedRules: 19, strictTemplate: true } });
    editor.destroy(); childBridge.destroy();
  });

  it('R1-S02: never emits spurious TIMEOUT error after ready handshake when iframe load precedes child bridge init', async () => {
    vi.useFakeTimers();
    try {
      const { hostWin, childWin, iframeStub } = createMockWindowPair();
      const [errorSpy, readySpy] = [vi.fn(), vi.fn()];
      const editor = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin, onError: errorSpy, onReady: readySpy });
      editor.mount(mkContainer());
      await vi.advanceTimersByTimeAsync(50);
      iframeStub.dispatchEvent(new Event('load'));
      await vi.advanceTimersByTimeAsync(20);
      const childBridge = attachChildBridge({ allowedParentOrigins: [HOST], targetWindow: childWin, handlers: {} });
      childBridge.emitReady();
      await vi.advanceTimersByTimeAsync(5);
      expect(editor.isReady).toBe(true);
      expect(readySpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(errorSpy).not.toHaveBeenCalled();
      editor.destroy(); childBridge.destroy();
    } finally { vi.useRealTimers(); }
  });

  it('D11 & D12: enforces strict http(s) origin checks on Sets and supports cross-realm & SharedArrayBuffer binary conversion', () => {
    // D11: Set & Array behave identically and never bypass http(s) scheme check
    expect(isOriginAllowed('javascript:alert(1)', new Set(['javascript:alert(1)']))).toBe(false);
    expect(isOriginAllowed('file://', new Set(['file://']))).toBe(false);
    expect(isOriginAllowed('ftp://example.com', new Set(['ftp://example.com']))).toBe(false);
    expect(isOriginAllowed('https://example.com', new Set(['https://example.com/']))).toBe(true);
    expect(isOriginAllowed('HTTPS://EXAMPLE.COM', 'https://example.com')).toBe(true);
    expect(isOriginAllowed('HTTPS://EXAMPLE.COM', new Set(['https://example.com/']))).toBe(true);

    // D12: SharedArrayBuffer views copy to fresh transferable ArrayBuffer; cross-realm typed arrays & buffers accepted
    const sabView = new Uint8Array(new SharedArrayBuffer(8), 2, 4);
    sabView.set([10, 20, 30, 40]);
    const transferable = toTransferableArrayBuffer(sabView);
    expect(transferable).toBeInstanceOf(ArrayBuffer);
    const cloned = structuredClone({ ab: transferable }, { transfer: [transferable] });
    expect(Array.from(new Uint8Array(cloned.ab))).toEqual([10, 20, 30, 40]);

    const crossU8 = vm.runInNewContext('new Uint8Array([1, 2, 3])') as Uint8Array;
    const crossAb = vm.runInNewContext('Uint8Array.from([4, 5]).buffer') as ArrayBuffer;
    expect(Array.from(asReceivedUint8Array(crossU8))).toEqual([1, 2, 3]);
    expect(Array.from(asReceivedUint8Array(crossAb))).toEqual([4, 5]);
    expect(Array.from(toUint8Array(crossU8))).toEqual([1, 2, 3]);
    expect(toTransferableArrayBuffer(crossAb)).toBeInstanceOf(ArrayBuffer);
  });

  it('D13, D14, D15, D17: snapshots listeners during dispatch, normalizes Infinity/NaN/overflow timeouts, rejects malformed error responses immediately, blocks credentialed URLs, and wraps exportKmz binary errors', async () => {
    // D17a: reject embedded URL credentials in editorUrl
    const { hostWin, childWin, dispatchToHost } = createMockWindowPair();
    expect(() => new OpenWaylineEditor({ editorUrl: 'https://user:secret@example.com/studio', hostWindow: hostWin }))
      .toThrow(/credentials/i);

    // D13: snapshot listener iteration during dispatchEvent
    const ed = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: hostWin, requestTimeoutMs: 500 });
    ed.mount(mkContainer());
    let addedFired = 0;
    ed.on('missionChange', () => { ed.on('missionChange', () => { addedFired++; }); });
    dispatchToHost(createEventMessage('missionChange', { mission: DEMO_MISSION }), EDITOR);
    expect(addedFired).toBe(0);
    let resubLoops = 0;
    const resub = () => { resubLoops++; ed.off('validationChange', resub); ed.on('validationChange', resub); };
    ed.on('validationChange', resub);
    dispatchToHost(createEventMessage('validationChange', { passed: true, errorCount: 0, warningCount: 0, issues: [] }), EDITOR);
    expect(resubLoops).toBe(1);

    // D15 & D17b: MALFORMED_ERROR_RESPONSE rejected immediately; malformed exportKmz throws OpenWaylineBridgeError
    let lastReqId = '';
    const origPost = childWin.postMessage;
    childWin.postMessage = ((data: unknown, targetOrigin: string) => {
      if (data && typeof data === 'object' && 'id' in data) lastReqId = String((data as { id: string }).id);
      origPost(data, targetOrigin);
    }) as Window['postMessage'];

    dispatchToHost(createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION }), EDITOR);
    await ed.waitUntilReady();

    const pBadErr = ed.setTheme('light');
    await tick(5);
    dispatchToHost({ channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION, kind: 'response', id: lastReqId, command: 'setTheme', ok: false, error: { code: 'BROKEN' } }, EDITOR);
    await expect(pBadErr).rejects.toMatchObject({ name: 'OpenWaylineBridgeError', code: 'MALFORMED_ERROR_RESPONSE', command: 'setTheme' });

    const pBadExport = ed.exportKmz();
    await tick(5);
    dispatchToHost({ channel: BRIDGE_CHANNEL, version: BRIDGE_PROTOCOL_VERSION, kind: 'response', id: lastReqId, command: 'exportKmz', ok: true, result: { kmzBytes: 'not-binary', fileName: 'a.kmz', sizeBytes: 1 } }, EDITOR);
    await expect(pBadExport).rejects.toMatchObject({ name: 'OpenWaylineBridgeError', code: 'INVALID_RESPONSE', command: 'exportKmz' });
    ed.destroy();

    // D14: Infinity (no timer), overflow clamp (> 2^31-1), and NaN / <= 0 fallback
    const pairInf = createMockWindowPair();
    const bridgeInf = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: pairInf.childWin,
      handlers: { setTheme: async ({ theme }) => { await tick(20); return { theme }; } },
    });
    const edInf = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: pairInf.hostWin, requestTimeoutMs: Number.POSITIVE_INFINITY, readyTimeoutMs: 60 });
    edInf.mount(mkContainer());
    const readyNanPromise = edInf.waitUntilReady(Number.NaN);
    await tick(15);
    bridgeInf.emitReady();
    expect((await readyNanPromise).protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);
    expect(await edInf.setTheme('dark')).toEqual({ theme: 'dark' });
    expect(await edInf.ping(5_000_000_000)).toMatchObject({ ready: true });
    edInf.destroy(); bridgeInf.destroy();

    const pairNan = createMockWindowPair();
    const edNan = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: pairNan.hostWin, readyTimeoutMs: 35 });
    edNan.mount(mkContainer());
    await expect(edNan.waitUntilReady(Number.NaN)).rejects.toMatchObject({ code: 'READY_TIMEOUT', message: expect.stringContaining('35ms') });
    await expect(edNan.waitUntilReady(-10)).rejects.toMatchObject({ code: 'READY_TIMEOUT', message: expect.stringContaining('35ms') });
    edNan.destroy();
  });

  it('D16: attachChildBridge preserves error.message & error.details and guards throwing parent.postMessage without unhandledRejection', async () => {
    const pair = createMockWindowPair();
    const bridge = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: pair.childWin,
      handlers: {
        setTheme: () => { throw new OpenWaylineBridgeError('E1', 'bad theme', 'setTheme', { k: 1 }); },
        setLocale: () => { throw { code: 'E2', message: 'readable msg', details: { k: 2 } }; },
      },
    });
    const ed = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: pair.hostWin });
    ed.mount(mkContainer());
    bridge.emitReady();
    await ed.waitUntilReady();

    await expect(ed.setTheme('dark')).rejects.toMatchObject({ code: 'E1', message: 'bad theme', details: { k: 1 } });
    await expect(ed.setLocale('en')).rejects.toMatchObject({ code: 'E2', message: 'readable msg', details: { k: 2 } });
    ed.destroy(); bridge.destroy();

    const pairDetached = createMockWindowPair();
    pairDetached.hostWin.postMessage = () => { throw new Error('Detached parent'); };
    const bridgeDetached = attachChildBridge({ allowedParentOrigins: [HOST], targetWindow: pairDetached.childWin, handlers: {} });
    let unhandled: unknown = null;
    const onUnhandled = (e: unknown) => { unhandled = e; };
    process.on('unhandledRejection', onUnhandled);
    pairDetached.dispatchToChild(createRequestMessage('p1', 'ping', {}), HOST);
    await tick(15);
    process.off('unhandledRejection', onUnhandled);
    bridgeDetached.destroy();
    expect(unhandled).toBeNull();
  });

  it('R2-D1 & R2-D5: rejects non-cloneable handler results immediately with COMMAND_FAILED, guards detached parent on handler success, and safely formats Object.create(null) / throwing toString errors', async () => {
    // R2-D1: non-cloneable handler success results (normal command & exportKmz) reply COMMAND_FAILED immediately instead of hanging until TIMEOUT
    const pairClone = createMockWindowPair();
    const rawHostPost = pairClone.hostWin.postMessage.bind(pairClone.hostWin);
    pairClone.hostWin.postMessage = ((data: unknown, targetOrigin: string, transfer?: Transferable[]) => {
      const cloned = structuredClone(data, transfer?.length ? { transfer } : undefined);
      rawHostPost(cloned, targetOrigin);
    }) as Window['postMessage'];

    const bridgeClone = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: pairClone.childWin,
      handlers: {
        setTheme: () => ({ theme: 'dark', nonCloneable: () => {} } as unknown as { theme: 'dark' }),
        exportKmz: () => ({
          kmzBytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]), fileName: 'a.kmz', sizeBytes: 4,
          nonCloneable: () => {},
        } as unknown as { kmzBytes: Uint8Array; fileName: string; sizeBytes: number }),
      },
    });
    const edClone = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: pairClone.hostWin, requestTimeoutMs: 3_000 });
    edClone.mount(mkContainer());
    bridgeClone.emitReady();
    await edClone.waitUntilReady();

    let unhandled: unknown = null;
    const onUnhandled = (e: unknown) => { unhandled = e; };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(edClone.setTheme('dark')).rejects.toMatchObject({
        name: 'OpenWaylineBridgeError', code: 'COMMAND_FAILED', command: 'setTheme',
      });
      await expect(edClone.exportKmz()).rejects.toMatchObject({
        name: 'OpenWaylineBridgeError', code: 'COMMAND_FAILED', command: 'exportKmz',
      });
    } finally {
      edClone.destroy();
      bridgeClone.destroy();
    }

    // R2-D1 detached parent during handler success response produces 0 unhandledRejection
    const pairDetachedSuccess = createMockWindowPair();
    pairDetachedSuccess.hostWin.postMessage = () => { throw new Error('Detached parent'); };
    const bridgeDetachedSuccess = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: pairDetachedSuccess.childWin,
      handlers: { setTheme: ({ theme }) => ({ theme }) },
    });
    pairDetachedSuccess.dispatchToChild(createRequestMessage('ok-detached', 'setTheme', { theme: 'dark' }), HOST);
    await tick(15);
    bridgeDetachedSuccess.destroy();

    // R2-D5: throwing Object.create(null) or objects with throwing toString() never throws inside catch
    const pairErr = createMockWindowPair();
    const bridgeErr = attachChildBridge({
      allowedParentOrigins: [HOST], targetWindow: pairErr.childWin,
      handlers: {
        setTheme: () => { throw Object.create(null); },
        setLocale: () => { throw { toString() { throw new Error('toString boom'); } }; },
        load3DTiles: () => { throw Object.assign(Object.create(null), { code: 'NULL_PROTO', message: 'clean msg' }); },
      },
    });
    const edErr = new OpenWaylineEditor({ editorUrl: EDITOR, hostWindow: pairErr.hostWin, requestTimeoutMs: 3_000 });
    edErr.mount(mkContainer());
    bridgeErr.emitReady();
    await edErr.waitUntilReady();
    try {
      await expect(edErr.setTheme('dark')).rejects.toMatchObject({
        name: 'OpenWaylineBridgeError', code: 'COMMAND_FAILED', command: 'setTheme', message: 'Unknown error',
      });
      await expect(edErr.setLocale('en')).rejects.toMatchObject({
        name: 'OpenWaylineBridgeError', code: 'COMMAND_FAILED', command: 'setLocale', message: 'Unknown error',
      });
      await expect(edErr.load3DTiles('https://example.com/tileset.json')).rejects.toMatchObject({
        name: 'OpenWaylineBridgeError', code: 'NULL_PROTO', command: 'load3DTiles', message: 'clean msg',
      });
    } finally {
      await tick(10);
      process.off('unhandledRejection', onUnhandled);
      edErr.destroy();
      bridgeErr.destroy();
    }
    expect(unhandled).toBeNull();
  });
});
