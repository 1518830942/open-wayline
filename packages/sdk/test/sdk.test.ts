import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  BRIDGE_CHANNEL,
  BRIDGE_PROTOCOL_VERSION,
  OpenWaylineBridgeError,
  OpenWaylineEditor,
  asReceivedUint8Array,
  attachChildBridge,
  createEventMessage,
  createSuccessResponse,
  isBridgeEvent,
  isBridgeMessage,
  isBridgeRequest,
  isBridgeResponse,
  isOriginAllowed,
  normalizeOrigin,
  toTransferableArrayBuffer,
  toUint8Array,
  type BridgeMessage,
  type BridgeMissionPayload,
} from '../src/index.js';

/**
 * Creates a pair of mock Window event hubs simulating strict cross-origin
 * host <-> iframe postMessage routing with origin & source checks.
 */
function createMockWindowPair(hostOrigin: string, editorOrigin: string) {
  const hostListeners = new Set<(event: MessageEvent) => void>();
  const childListeners = new Set<(event: MessageEvent) => void>();

  const childWin: Record<string, unknown> = {
    location: new URL(`${editorOrigin}/?embed=1&parentOrigin=${encodeURIComponent(hostOrigin)}`),
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') childListeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') childListeners.delete(fn);
    },
    postMessage(data: unknown, targetOrigin: string) {
      // Simulate browser targetOrigin check on Host -> Child messages
      if (targetOrigin !== editorOrigin) {
        return;
      }
      const event = {
        data,
        origin: hostOrigin,
        source: hostWin,
      } as unknown as MessageEvent;
      queueMicrotask(() => {
        for (const fn of [...childListeners]) {
          fn(event);
        }
      });
    },
  };

  const iframeStub = document.createElement('iframe');
  Object.defineProperty(iframeStub, 'contentWindow', {
    value: childWin,
    configurable: true,
  });

  const hostDoc = {
    querySelector: (selector: string) => document.querySelector(selector),
    createElement: (tag: string) => {
      if (tag === 'iframe') return iframeStub;
      return document.createElement(tag);
    },
  };

  const hostWin: Record<string, unknown> = {
    location: new URL(`${hostOrigin}/host.html`),
    document: hostDoc,
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') hostListeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') hostListeners.delete(fn);
    },
    postMessage(data: unknown, targetOrigin: string) {
      // Simulate browser targetOrigin check on Child -> Host messages
      if (targetOrigin !== hostOrigin) {
        return;
      }
      const event = {
        data,
        origin: editorOrigin,
        source: childWin,
      } as unknown as MessageEvent;
      queueMicrotask(() => {
        for (const fn of [...hostListeners]) {
          fn(event);
        }
      });
    },
  };

  childWin.parent = hostWin;

  const dispatchToHost = (data: unknown, origin: string, source: unknown = childWin) => {
    const event = { data, origin, source } as unknown as MessageEvent;
    for (const fn of [...hostListeners]) {
      fn(event);
    }
  };

  const dispatchToChild = (data: unknown, origin: string, source: unknown = hostWin) => {
    const event = { data, origin, source } as unknown as MessageEvent;
    for (const fn of [...childListeners]) {
      fn(event);
    }
  };

  return {
    hostWin: hostWin as unknown as Window,
    childWin: childWin as unknown as Window,
    iframeStub,
    dispatchToHost,
    dispatchToChild,
  };
}

const DEMO_MISSION: BridgeMissionPayload = {
  id: 'mission-demo-01',
  name: 'Campus Inspection',
  type: 'waypoint',
  droneId: 'm3e',
  waypoints: [{ id: 'wp-1', index: 0, lng: 120.155, lat: 30.274, alt: 60, actions: [] }],
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('SDK protocol helpers & strict origin validation', () => {
  it('normalizes http/https origins and rejects wildcards and opaque origins', () => {
    expect(normalizeOrigin('https://editor.openwayline.org/app/?x=1')).toBe(
      'https://editor.openwayline.org',
    );
    expect(normalizeOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    expect(() => normalizeOrigin('*')).toThrow();
    expect(() => normalizeOrigin('')).toThrow();
    expect(() => normalizeOrigin('javascript:alert(1)')).toThrow();
    expect(() => normalizeOrigin('file:///tmp/index.html')).toThrow();
  });

  it('enforces exact origin allowlists', () => {
    expect(isOriginAllowed('https://host.example.com', 'https://host.example.com')).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', 'https://host.example.com')).toBe(false);
    expect(isOriginAllowed('https://host.example.com', '*')).toBe(false);
    expect(isOriginAllowed('null', 'https://host.example.com')).toBe(false);
    expect(
      isOriginAllowed('http://localhost:8080', [
        'https://prod.example.com',
        'http://localhost:8080/',
      ]),
    ).toBe(true);
  });

  it('validates message type guards accurately', () => {
    const evt = createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION });
    expect(isBridgeMessage(evt)).toBe(true);
    expect(isBridgeEvent(evt)).toBe(true);
    expect(isBridgeRequest(evt)).toBe(false);
    expect(isBridgeResponse(evt)).toBe(false);

    const res = createSuccessResponse('req-1', 'setTheme', { theme: 'light' });
    expect(isBridgeResponse(res)).toBe(true);
    expect(isBridgeMessage({ channel: 'wrong', version: '1.0.0', kind: 'event', event: 'ready' })).toBe(
      false,
    );
  });

  it('clones binary KMZ inputs without mutating caller views', () => {
    const original = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const copy = toUint8Array(original);
    copy[0] = 0xff;
    expect(original[0]).toBe(0x50);

    const ab = toTransferableArrayBuffer(original);
    expect(ab.byteLength).toBe(6);
    expect(new Uint8Array(ab)[0]).toBe(0x50);

    // O(1) Set allowlist & zero-copy received view
    const originSet = new Set(['https://host.example.com', 'http://localhost:8080']);
    expect(isOriginAllowed('https://host.example.com', originSet)).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', originSet)).toBe(false);
    expect(isOriginAllowed('*', originSet)).toBe(false);

    const zeroCopy = asReceivedUint8Array(original);
    expect(zeroCopy).toBe(original);
    const subView = original.subarray(1, 4);
    const wrappedSub = asReceivedUint8Array(subView);
    expect(wrappedSub.buffer).toBe(original.buffer);
    expect(Array.from(wrappedSub)).toEqual([0x4b, 0x03, 0x04]);
  });
});

describe('OpenWaylineEditor <-> attachChildBridge full end-to-end handshake & RPC', () => {
  it('mounts iframe with embed & parentOrigin params, completes handshake, and executes all commands', async () => {
    const hostOrigin = 'https://platform.example.com';
    const editorOrigin = 'https://editor.openwayline.dev';
    const { hostWin, childWin, iframeStub } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    container.id = 'editor-mount';
    document.body.appendChild(container);

    let activeMission: BridgeMissionPayload | null = null;
    const readySpy = vi.fn();
    const missionChangeSpy = vi.fn();
    const saveRequestSpy = vi.fn();
    const validationChangeSpy = vi.fn();
    const errorSpy = vi.fn();

    const childBridge = attachChildBridge({
      allowedParentOrigins: [hostOrigin],
      targetWindow: childWin,
      capabilities: ['wpml-1.0.6', '3d-tiles'],
      handlers: {
        loadMission: ({ mission }) => {
          activeMission = mission;
          return { loaded: true, missionId: mission.id };
        },
        getMission: () => ({ mission: activeMission }),
        importKmz: ({ kmzBytes, fileName }) => {
          const bytes = toUint8Array(kmzBytes);
          expect(bytes.byteLength).toBe(4);
          return {
            mission: {
              id: 'imported-1',
              name: fileName ?? 'Imported Mission',
              type: 'waypoint',
            },
            warnings: [],
          };
        },
        exportKmz: () => {
          const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xaa, 0xbb]);
          return {
            kmzBytes: bytes,
            fileName: 'campus.kmz',
            sizeBytes: bytes.byteLength,
            templateKml: '<kml/>',
            waylinesWpml: '<kml/>',
          };
        },
        setTheme: ({ theme }) => ({ theme }),
        setLocale: ({ locale }) => ({ locale }),
        setBasemap: ({ config }) => ({ provider: config.provider }),
        load3DTiles: ({ url, name }) => ({ loaded: true, url, name }),
        setNoFlyZones: ({ nfzs }) => ({ count: nfzs.length }),
      },
    });

    const editor = new OpenWaylineEditor({
      editorUrl: `${editorOrigin}/studio`,
      theme: 'dark',
      locale: 'en',
      hostWindow: hostWin,
      onReady: readySpy,
      onMissionChange: missionChangeSpy,
      onSaveRequest: saveRequestSpy,
      onValidationChange: validationChangeSpy,
      onError: errorSpy,
    });

    editor.mount('#editor-mount');
    expect(editor.isMounted).toBe(true);
    expect(container.contains(iframeStub)).toBe(true);

    const parsedSrc = new URL(iframeStub.src);
    expect(parsedSrc.origin).toBe(editorOrigin);
    expect(parsedSrc.searchParams.get('embed')).toBe('1');
    expect(parsedSrc.searchParams.get('theme')).toBe('dark');
    expect(parsedSrc.searchParams.get('locale')).toBe('en');
    expect(parsedSrc.searchParams.get('parentOrigin')).toBe(hostOrigin);

    childBridge.emitReady();
    const readyPayload = await editor.waitUntilReady();
    expect(readyPayload.protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);
    expect(readyPayload.capabilities).toContain('wpml-1.0.6');
    expect(readySpy).toHaveBeenCalledTimes(1);

    const loadRes = await editor.loadMission(DEMO_MISSION);
    expect(loadRes).toEqual({ loaded: true, missionId: 'mission-demo-01' });

    const getRes = await editor.getMission();
    expect(getRes.mission?.name).toBe('Campus Inspection');

    const kmzIn = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const importRes = await editor.importKmz(kmzIn, 'route.kmz');
    expect(importRes.mission.name).toBe('route.kmz');
    expect(kmzIn.byteLength).toBe(4); // caller buffer not detached

    const exportRes = await editor.exportKmz();
    expect(exportRes.fileName).toBe('campus.kmz');
    expect(exportRes.sizeBytes).toBe(6);
    expect(Array.from(exportRes.kmzBytes)).toEqual([0x50, 0x4b, 0x03, 0x04, 0xaa, 0xbb]);

    expect(await editor.setTheme('light')).toEqual({ theme: 'light' });
    expect(await editor.setLocale('zh')).toEqual({ locale: 'zh' });
    expect(
      await editor.setBasemap({ provider: 'carto-light' }),
    ).toEqual({ provider: 'carto-light' });
    expect(
      await editor.load3DTiles('https://assets.example.com/campus/tileset.json', 'Campus'),
    ).toEqual({
      loaded: true,
      url: 'https://assets.example.com/campus/tileset.json',
      name: 'Campus',
    });
    expect(
      await editor.setNoFlyZones([
        {
          id: 'nfz-1',
          name: 'Helipad',
          polygon: [
            { lng: 120.1, lat: 30.2 },
            { lng: 120.11, lat: 30.2 },
            { lng: 120.11, lat: 30.21 },
          ],
          severity: 'prohibited',
        },
      ]),
    ).toEqual({ count: 1 });

    // Push async events from child -> host
    childBridge.emit('missionChange', {
      mission: DEMO_MISSION,
      stats: { totalDistanceM: 420, estimatedDurationSec: 95, waypointCount: 1, photoCount: 1 },
    });
    childBridge.emit('validationChange', {
      passed: false,
      errorCount: 1,
      warningCount: 0,
      issues: [
        {
          id: 'iss-1',
          domain: 'NFZ_CONFLICT',
          severity: 'error',
          code: 'NFZ_INTERSECTION',
          title: 'NFZ Intersection',
          message: 'Route intersects Helipad NFZ',
        },
      ],
    });
    childBridge.emit('saveRequest', {
      mission: DEMO_MISSION,
      kmzBytes: new Uint8Array([1, 2, 3]),
      fileName: 'saved.kmz',
    });
    childBridge.emit('error', { code: 'TILES_FAILED', message: '404 loading tileset' });

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(missionChangeSpy).toHaveBeenCalledTimes(1);
    expect(validationChangeSpy).toHaveBeenCalledTimes(1);
    expect(saveRequestSpy).toHaveBeenCalledTimes(1);
    expect(saveRequestSpy.mock.calls[0]?.[0]?.fileName).toBe('saved.kmz');
    expect(errorSpy).toHaveBeenCalledWith({ code: 'TILES_FAILED', message: '404 loading tileset' });

    editor.destroy();
    childBridge.destroy();
    expect(editor.isMounted).toBe(false);
    expect(container.contains(iframeStub)).toBe(false);
  });

  it('drops messages from untrusted origins or mismatched window sources', async () => {
    const hostOrigin = 'https://platform.example.com';
    const editorOrigin = 'https://editor.openwayline.dev';
    const { hostWin, dispatchToHost } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    document.body.appendChild(container);

    const readySpy = vi.fn();
    const errorSpy = vi.fn();
    const editor = new OpenWaylineEditor({
      editorUrl: editorOrigin,
      hostWindow: hostWin,
      onReady: readySpy,
      onError: errorSpy,
    });
    editor.mount(container);

    const spoofedReady: BridgeMessage = {
      channel: BRIDGE_CHANNEL,
      version: BRIDGE_PROTOCOL_VERSION,
      kind: 'event',
      event: 'ready',
      payload: { protocolVersion: BRIDGE_PROTOCOL_VERSION },
    };

    // Wrong origin
    dispatchToHost(spoofedReady, 'https://attacker.example.com');
    expect(readySpy).not.toHaveBeenCalled();
    expect(editor.isReady).toBe(false);

    // Right origin, wrong Window source
    dispatchToHost(spoofedReady, editorOrigin, {} as Window);
    expect(readySpy).not.toHaveBeenCalled();
    expect(editor.isReady).toBe(false);

    editor.destroy();
  });

  it('times out unresponsive commands cleanly and rejects pending requests on destroy()', async () => {
    const hostOrigin = 'https://platform.example.com';
    const editorOrigin = 'https://editor.openwayline.dev';
    const { hostWin, dispatchToHost } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    document.body.appendChild(container);

    const errorSpy = vi.fn();
    const editor = new OpenWaylineEditor({
      editorUrl: editorOrigin,
      hostWindow: hostWin,
      requestTimeoutMs: 40,
      onError: errorSpy,
    });
    editor.mount(container);

    dispatchToHost(
      createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION }),
      editorOrigin,
    );
    await editor.waitUntilReady();

    await expect(editor.setTheme('light')).rejects.toMatchObject({
      name: 'OpenWaylineBridgeError',
      code: 'TIMEOUT',
      command: 'setTheme',
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'TIMEOUT' }),
    );

    const inFlight = editor.setLocale('en');
    editor.destroy();
    await expect(inFlight).rejects.toBeInstanceOf(OpenWaylineBridgeError);
    await expect(inFlight).rejects.toMatchObject({ code: 'DESTROYED' });
  });

  it('recovers readiness via ping probe on iframe load and supports dynamic event unsubscription', async () => {
    const hostOrigin = 'https://portal.example.org';
    const editorOrigin = 'https://studio.openwayline.org';
    const { hostWin, childWin, iframeStub } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    document.body.appendChild(container);

    // Child attaches bridge WITHOUT emitting ready (simulates missed initial event)
    const childBridge = attachChildBridge({
      allowedParentOrigins: [hostOrigin],
      targetWindow: childWin,
      handlers: {
        setTheme: ({ theme }) => ({ theme }),
      },
    });

    const editor = new OpenWaylineEditor({
      editorUrl: editorOrigin,
      hostWindow: hostWin,
    });
    const unsubReady = editor.onReady(vi.fn());
    const missionSpy = vi.fn();
    const unsubMission = editor.onMissionChange(missionSpy);

    editor.mount(container);
    expect(editor.containerElement).toBe(container);

    // Trigger iframe load -> triggers ping probe -> resolves readiness
    iframeStub.dispatchEvent(new Event('load'));
    const info = await editor.waitUntilReady(2000);
    expect(info.protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);

    // Unsubscribe works cleanly
    unsubMission();
    unsubReady();
    childBridge.emit('missionChange', { mission: DEMO_MISSION });
    await new Promise((r) => setTimeout(r, 10));
    expect(missionSpy).not.toHaveBeenCalled();

    // Unsupported command returns structured OpenWaylineBridgeError
    await expect(editor.load3DTiles('https://example.com/tileset.json')).rejects.toMatchObject({
      name: 'OpenWaylineBridgeError',
      code: 'UNSUPPORTED_COMMAND',
      command: 'load3DTiles',
    });

    editor.destroy();
    childBridge.destroy();
  });

  it('S-01: attachChildBridge never trusts ?parentOrigin= to expand allowlist and rejects empty allowlist', async () => {
    const editorOrigin = 'https://editor.openwayline.dev';
    const attackerOrigin = 'https://untrusted.attacker.example';
    const trustedOrigin = 'https://trusted.platform.example';
    const { childWin, dispatchToChild } = createMockWindowPair(attackerOrigin, editorOrigin);

    // Empty allowlist must throw
    expect(() =>
      attachChildBridge({
        allowedParentOrigins: [],
        targetWindow: childWin,
        handlers: {},
      }),
    ).toThrow(/at least one/i);

    // Omitting allowedParentOrigins defaults strictly to same-origin even when ?parentOrigin=attacker is in URL
    const loadSpy = vi.fn(() => ({ loaded: true }));
    const childBridge = attachChildBridge({
      targetWindow: childWin,
      handlers: { loadMission: loadSpy },
    });
    expect(childBridge.parentOrigin).toBe(editorOrigin);

    dispatchToChild(
      {
        channel: BRIDGE_CHANNEL,
        version: BRIDGE_PROTOCOL_VERSION,
        kind: 'request',
        id: 'atk-1',
        command: 'loadMission',
        payload: { mission: DEMO_MISSION },
      },
      attackerOrigin,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(loadSpy).not.toHaveBeenCalled();
    childBridge.destroy();

    // Explicit multi-origin allowlist honors ?parentOrigin ONLY when it is in the allowlist
    const pair2 = createMockWindowPair(trustedOrigin, editorOrigin);
    const bridge2 = attachChildBridge({
      allowedParentOrigins: ['https://primary.example', trustedOrigin],
      targetWindow: pair2.childWin,
      handlers: {},
    });
    expect(bridge2.parentOrigin).toBe(trustedOrigin);
    bridge2.destroy();
  });

  it('S-02 & S-08: blocks javascript:/data: editorUrl even with explicit targetOrigin and avoids listener leaks on mount failure', () => {
    const { hostWin } = createMockWindowPair('https://host.example', 'https://editor.example');

    expect(
      () =>
        new OpenWaylineEditor({
          editorUrl: 'javascript:void(0)',
          targetOrigin: 'https://editor.example',
          hostWindow: hostWin,
        }),
    ).toThrow(/Unsupported origin protocol/i);

    expect(
      () =>
        new OpenWaylineEditor({
          editorUrl: 'data:text/html,<h1>bad</h1>',
          targetOrigin: 'https://editor.example',
          hostWindow: hostWin,
        }),
    ).toThrow(/Unsupported origin protocol/i);

    // Throwing appendChild must not leak window message listeners
    const addSpy = vi.spyOn(hostWin, 'addEventListener');
    const throwingContainer = {
      appendChild() {
        throw new Error('DOM append blocked');
      },
    } as unknown as HTMLElement;

    const editor = new OpenWaylineEditor({
      editorUrl: 'https://editor.example',
      hostWindow: hostWin,
    });
    expect(() => editor.mount(throwingContainer)).toThrow('DOM append blocked');
    expect(editor.isMounted).toBe(false);
    expect(addSpy).not.toHaveBeenCalled();

    // ALREADY_MOUNTED error message does not claim the same instance can be remounted after destroy
    const realContainer = document.createElement('div');
    document.body.appendChild(realContainer);
    editor.mount(realContainer);
    expect(() => editor.mount(realContainer)).toThrow(/create a new OpenWaylineEditor/i);
    editor.destroy();
  });

  it('S-04: handles malformed postMessage responses and null event payloads without zombie promises or crashes', async () => {
    const hostOrigin = 'https://platform.example.com';
    const editorOrigin = 'https://editor.openwayline.dev';
    const { hostWin, dispatchToHost } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    document.body.appendChild(container);

    const errorSpy = vi.fn();
    const saveSpy = vi.fn();
    const editor = new OpenWaylineEditor({
      editorUrl: editorOrigin,
      hostWindow: hostWin,
      requestTimeoutMs: 60,
      onError: errorSpy,
      onSaveRequest: saveSpy,
    });
    editor.mount(container);

    // Malformed ready event with payload: null must be ignored, NOT poison ready state
    dispatchToHost(
      {
        channel: BRIDGE_CHANNEL,
        version: BRIDGE_PROTOCOL_VERSION,
        kind: 'event',
        event: 'ready',
        payload: null,
      },
      editorOrigin,
    );
    expect(editor.isReady).toBe(false);

    // Valid ready event resolves waitUntilReady
    dispatchToHost(
      createEventMessage('ready', { protocolVersion: BRIDGE_PROTOCOL_VERSION }),
      editorOrigin,
    );
    const info = await editor.waitUntilReady();
    expect(info.protocolVersion).toBe(BRIDGE_PROTOCOL_VERSION);

    // Malformed saveRequest events (null payload or non-binary kmzBytes) must not crash listener
    expect(() =>
      dispatchToHost(
        {
          channel: BRIDGE_CHANNEL,
          version: BRIDGE_PROTOCOL_VERSION,
          kind: 'event',
          event: 'saveRequest',
          payload: null,
        },
        editorOrigin,
      ),
    ).not.toThrow();

    expect(() =>
      dispatchToHost(
        {
          channel: BRIDGE_CHANNEL,
          version: BRIDGE_PROTOCOL_VERSION,
          kind: 'event',
          event: 'saveRequest',
          payload: { mission: DEMO_MISSION, kmzBytes: 'not-bytes' },
        },
        editorOrigin,
      ),
    ).not.toThrow();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ code: 'MALFORMED_EVENT' }));

    // Malformed ok:false response missing error must NOT leave a zombie unsettled promise
    const rpcPromise = editor.setTheme('light');
    // Dispatch malformed error response (missing `error` object)
    dispatchToHost(
      {
        channel: BRIDGE_CHANNEL,
        version: BRIDGE_PROTOCOL_VERSION,
        kind: 'response',
        id: 'non-matching-or-malformed',
        command: 'setTheme',
        ok: false,
      },
      editorOrigin,
    );
    // Destroy must cleanly settle rpcPromise rather than leaving a zombie
    editor.destroy();
    await expect(rpcPromise).rejects.toMatchObject({ code: 'DESTROYED' });
  });

  it('v1.1.0: exportKmz forwards { djiStrictMode: true } and returns djiCompliance report', async () => {
    const hostOrigin = 'https://platform.example.com';
    const editorOrigin = 'https://editor.openwayline.dev';
    const { hostWin, childWin } = createMockWindowPair(hostOrigin, editorOrigin);

    const container = document.createElement('div');
    document.body.appendChild(container);

    const receivedOptions: Array<{ djiStrictMode?: boolean }> = [];
    const childBridge = attachChildBridge({
      allowedParentOrigins: [hostOrigin],
      targetWindow: childWin,
      handlers: {
        exportKmz: (payload) => {
          receivedOptions.push(payload);
          const strict = Boolean(payload?.djiStrictMode);
          const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, strict ? 0x01 : 0x00]);
          return {
            kmzBytes: bytes,
            fileName: strict ? 'campus-strict-dji.kmz' : 'campus.kmz',
            sizeBytes: bytes.byteLength,
            templateKml: strict ? '<kml/>' : '<kml><ExtendedData/></kml>',
            waylinesWpml: '<kml/>',
            djiCompliance: {
              compliant: true,
              score: 100,
              checkedRules: strict ? 19 : 18,
              passedRules: strict ? 19 : 18,
              strictTemplate: strict,
              issues: [],
              summary: strict ? '19/19 strict DJI checks passed' : '18/18 checks passed',
            },
          };
        },
      },
    });

    const editor = new OpenWaylineEditor({
      editorUrl: editorOrigin,
      hostWindow: hostWin,
    });
    editor.mount(container);
    childBridge.emitReady();
    await editor.waitUntilReady();

    // Default call (backward-compatible)
    const standard = await editor.exportKmz();
    expect(standard.fileName).toBe('campus.kmz');
    expect(standard.djiCompliance?.strictTemplate).toBe(false);
    expect(standard.djiCompliance?.score).toBe(100);

    // Strict DJI Mode call
    const strictRes = await editor.exportKmz({ djiStrictMode: true });
    expect(receivedOptions).toEqual([{}, { djiStrictMode: true }]);
    expect(strictRes.fileName).toBe('campus-strict-dji.kmz');
    expect(strictRes.sizeBytes).toBe(5);
    expect(strictRes.djiCompliance).toMatchObject({
      compliant: true,
      score: 100,
      checkedRules: 19,
      passedRules: 19,
      strictTemplate: true,
    });

    editor.destroy();
    childBridge.destroy();
  });

  it('R1-S02: never emits spurious TIMEOUT error after ready handshake when iframe load precedes child bridge init', async () => {
    vi.useFakeTimers();
    try {
      const hostOrigin = 'https://platform.example.com';
      const editorOrigin = 'https://editor.openwayline.dev';
      const { hostWin, childWin, iframeStub } = createMockWindowPair(hostOrigin, editorOrigin);

      const container = document.createElement('div');
      document.body.appendChild(container);

      const errorSpy = vi.fn();
      const readySpy = vi.fn();
      const editor = new OpenWaylineEditor({
        editorUrl: editorOrigin,
        hostWindow: hostWin,
        onError: errorSpy,
        onReady: readySpy,
      });
      editor.mount(container);

      // t = 50ms: iframe 'load' fires BEFORE child bridge has attached its message listener
      await vi.advanceTimersByTimeAsync(50);
      iframeStub.dispatchEvent(new Event('load'));

      // t = 70ms: child bridge initializes and emits `ready`
      await vi.advanceTimersByTimeAsync(20);
      const childBridge = attachChildBridge({
        allowedParentOrigins: [hostOrigin],
        targetWindow: childWin,
        handlers: {},
      });
      childBridge.emitReady();
      await vi.advanceTimersByTimeAsync(5);

      expect(editor.isReady).toBe(true);
      expect(readySpy).toHaveBeenCalledTimes(1);

      // Advance well past the 3000ms internal ping probe window -> ZERO spurious onError calls
      await vi.advanceTimersByTimeAsync(5_000);
      expect(errorSpy).not.toHaveBeenCalled();

      editor.destroy();
      childBridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
