import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_CHANNEL, BRIDGE_PROTOCOL_VERSION, OpenWaylineBridgeError, OpenWaylineEditor,
  asReceivedUint8Array, attachChildBridge, createEventMessage, createSuccessResponse,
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
});
