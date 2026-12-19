import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileMissionToKmz, createDefaultMission, parseKmzToMission, type Mission } from '@open-wayline/core';
import { FileStorageAdapter, S3PresignedStorageAdapter, createOpenWaylineServer, type OpenWaylineServerHandle } from '../src/index.js';
import { sanitizeDownloadFilename } from '../src/http-utils.js';

const execFileAsync = promisify(execFile);
const cleanupTasks: Array<() => Promise<void>> = [];

async function startTestServer(opts?: { maxBodyBytes?: number; dualStack?: boolean; corsOrigin?: string }): Promise<{ baseUrl: string; port: number; dataDir: string; handle: OpenWaylineServerHandle }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'open-wayline-server-test-'));
  const handle = createOpenWaylineServer({ dataDir, maxBodyBytes: opts?.maxBodyBytes, corsOrigin: opts?.corsOrigin });
  const info = opts?.dualStack ? await handle.listen(0) : await handle.listen(0, '127.0.0.1');
  cleanupTasks.push(async () => { await handle.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { baseUrl: info.url, port: info.port, dataDir, handle };
}

const makeSampleMission = (overrides?: Partial<Mission>): Mission => ({
  ...createDefaultMission('waypoint', { lng: 120.155, lat: 30.274 }, 'm3e'),
  name: 'Server Test Waypoint Mission',
  ...overrides,
});
const reqJson = (baseUrl: string, path: string, body: unknown, method = 'POST') =>
  fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const reqKmz = (baseUrl: string, path: string, body: Uint8Array | Buffer, ct = 'application/vnd.google-earth.kmz') =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': ct }, body: body as BodyInit });
const getJson = async <T>(url: string): Promise<T> => (await (await fetch(url)).json()) as T;
const boxPoly = (lng: number, lat: number, d: number) => [
  { lng: lng - d, lat: lat - d }, { lng: lng + d, lat: lat - d },
  { lng: lng + d, lat: lat + d }, { lng: lng - d, lat: lat + d },
];

afterEach(async () => { while (cleanupTasks.length > 0) await cleanupTasks.pop()?.(); });

describe('@open-wayline/server REST API integration', () => {
  it('serves health check, CORS headers, and OpenAPI 3.1 YAML', async () => {
    const { baseUrl } = await startTestServer();
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect([healthRes.status, healthRes.headers.get('access-control-allow-origin')]).toEqual([200, '*']);
    expect(await healthRes.json()).toMatchObject({ status: 'ok', service: 'open-wayline-server', version: '1.3.1', storage: 'file' });
    expect((await fetch(`${baseUrl}/api/missions`, { method: 'OPTIONS' })).status).toBe(204);
    const specRes = await fetch(`${baseUrl}/api/openapi.yaml`);
    expect(specRes.status).toBe(200);
    const specText = await specRes.text();
    expect(specText).toContain('openapi: 3.1.0');
    expect(specText).toContain('/api/kmz/validate:');
  });

  it('supports full mission CRUD with persistent file storage and proper 400/404 handling', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    const createRes = await reqJson(baseUrl, '/api/missions', makeSampleMission());
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Mission & { kmzUrl: string };
    expect(created.id).toBeTruthy();
    expect(created).toMatchObject({ name: 'Server Test Waypoint Mission', kmzUrl: `/api/missions/${created.id}/kmz` });

    const list = await getJson<{ items: Mission[]; total: number }>(`${baseUrl}/api/missions`);
    expect([list.total, list.items[0]?.id]).toEqual([1, created.id]);
    const fetched = await getJson<Mission>(`${baseUrl}/api/missions/${created.id}`);
    expect(fetched.name).toBe(created.name);

    const updateRes = await reqJson(baseUrl, `/api/missions/${created.id}`, { ...fetched, name: 'Updated Inspection Route' }, 'PUT');
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toMatchObject({ name: 'Updated Inspection Route', createdAt: created.createdAt });
    expect((await new FileStorageAdapter(dataDir).getMission(created.id))?.name).toBe('Updated Inspection Route');
    expect((await reqJson(baseUrl, '/api/missions', { name: '', type: 'unknownMode' })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/missions/..%2Fsecret`)).status).toBe(400);

    const delRes = await fetch(`${baseUrl}/api/missions/${created.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: created.id });
    expect((await fetch(`${baseUrl}/api/missions/${created.id}`)).status).toBe(404);
  });

  it('compiles mission to KMZ and statelessly validates & parses KMZ via binary, multipart, and JSON', async () => {
    const { baseUrl } = await startTestServer();
    const mission = makeSampleMission({ name: 'Tower Orbit Route' });
    const created = (await (await reqJson(baseUrl, '/api/missions', mission)).json()) as Mission;

    const kmzRes = await fetch(`${baseUrl}/api/missions/${created.id}/kmz`);
    expect([kmzRes.status, kmzRes.headers.get('content-type')]).toEqual([200, 'application/vnd.google-earth.kmz']);
    expect(kmzRes.headers.get('content-disposition')).toContain('Tower_Orbit_Route.kmz');
    expect(Number(kmzRes.headers.get('x-openwayline-waypoints'))).toBeGreaterThan(0);
    const kmzBuf = new Uint8Array(await kmzRes.arrayBuffer());
    expect([kmzBuf[0], kmzBuf[1]]).toEqual([0x50, 0x4b]);

    const valRawRes = await reqKmz(baseUrl, '/api/kmz/validate', kmzBuf);
    expect(valRawRes.status).toBe(200);
    const valRaw = (await valRawRes.json()) as { valid: boolean; summary: { waypointCount: number; type: string }; stats: { totalDistanceM: number } };
    expect([valRaw.valid, valRaw.summary.type]).toEqual([true, 'waypoint']);
    expect(valRaw.summary.waypointCount > 0 && valRaw.stats.totalDistanceM > 0).toBe(true);

    const formData = new FormData();
    formData.append('file', new Blob([kmzBuf], { type: 'application/vnd.google-earth.kmz' }), 'route.kmz');
    const valMpRes = await fetch(`${baseUrl}/api/kmz/validate`, { method: 'POST', body: formData });
    expect(valMpRes.status).toBe(200);
    expect(((await valMpRes.json()) as { valid: boolean }).valid).toBe(true);

    const wp0 = mission.waypoints[0]!;
    const valNfzRes = await reqJson(baseUrl, '/api/kmz/validate', {
      kmzBase64: Buffer.from(kmzBuf).toString('base64'),
      noFlyZones: [{ id: 'nfz-overlap-1', name: 'Restricted Tower Core', severity: 'prohibited', polygon: boxPoly(wp0.lng, wp0.lat, 0.005) }],
    });
    expect(valNfzRes.status).toBe(200);
    const valNfz = (await valNfzRes.json()) as { valid: boolean; issues: Array<{ domain: string }> };
    expect([valNfz.valid, valNfz.issues.some((i) => i.domain === 'NFZ_CONFLICT')]).toEqual([false, true]);

    const parseRes = await reqKmz(baseUrl, '/api/kmz/parse', kmzBuf);
    expect(parseRes.status).toBe(200);
    const parsed = (await parseRes.json()) as { mission: Mission; templateKml: string; waylinesWpml: string };
    expect(parsed.mission.type).toBe('waypoint');
    expect(parsed.templateKml).toContain('http://www.dji.com/wpmz/1.0.6');
    expect(parsed.waylinesWpml).toContain('waylineId');

    const corruptRes = await reqKmz(baseUrl, '/api/kmz/validate', Buffer.from('not-a-valid-zip-archive'), 'application/octet-stream');
    expect(corruptRes.status).toBe(400);
    expect(((await corruptRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_KMZ');
  });

  it('manages No-Fly Zones and 3D Model / DEM catalog entries', async () => {
    const { baseUrl } = await startTestServer();
    const nfzRes = await reqJson(baseUrl, '/api/nfz', { name: 'Helipad Perimeter', severity: 'prohibited', minAltM: 0, maxAltM: 300, polygon: boxPoly(120.155, 30.275, 0.005) });
    expect(nfzRes.status).toBe(201);
    const nfz = (await nfzRes.json()) as { id: string };

    const sampleKmz = compileMissionToKmz(makeSampleMission()).kmzBytes;
    const valStored = (await (await reqKmz(baseUrl, '/api/kmz/validate?useStoredNfz=true', sampleKmz)).json()) as { valid: boolean; issues: Array<{ domain: string }> };
    expect([valStored.valid, valStored.issues.some((i) => i.domain === 'NFZ_CONFLICT')]).toEqual([false, true]);
    expect((await getJson<{ total: number }>(`${baseUrl}/api/nfz`)).total).toBe(1);
    expect((await fetch(`${baseUrl}/api/nfz/${nfz.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await reqJson(baseUrl, '/api/nfz', { name: 'Too Small', polygon: [{ lng: 120, lat: 30 }] })).status).toBe(400);

    const tilesRes = await reqJson(baseUrl, '/api/models', {
      name: 'Campus Photogrammetry 3D Tiles', assetType: '3dtiles',
      url: 'https://assets.example.com/campus/tileset.json', center: { lng: 120.155, lat: 30.274, alt: 45 },
    });
    expect(tilesRes.status).toBe(201);
    const tilesModel = (await tilesRes.json()) as { id: string };
    expect((await reqJson(baseUrl, '/api/models', {
      name: 'Hillside DSM', assetType: 'geotiff-dem',
      url: 'https://assets.example.com/dem/hillside.tif', verticalDatum: 'EGM96', bbox: [120.1, 30.2, 120.2, 30.3],
    })).status).toBe(201);

    expect((await getJson<{ total: number }>(`${baseUrl}/api/models`)).total).toBe(2);
    const onlyTiles = await getJson<{ total: number; items: Array<{ assetType: string }> }>(`${baseUrl}/api/models?assetType=3dtiles`);
    expect([onlyTiles.total, onlyTiles.items[0]?.assetType]).toEqual([1, '3dtiles']);
    expect((await reqJson(baseUrl, '/api/models', { name: 'Invalid Protocol', assetType: '3dtiles', url: 'ftp://example.com/tileset.json' })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/models/${tilesModel.id}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('compiles mapping2d, facade, and surfaceInspect missions and enforces size/JSON/404 limits', async () => {
    const { baseUrl } = await startTestServer({ maxBodyBytes: 64 * 1024 });
    for (const missionType of ['mapping2d', 'facade', 'surfaceInspect'] as const) {
      const created = (await (await reqJson(baseUrl, '/api/missions', createDefaultMission(missionType, { lng: 113.9435, lat: 22.5328 }, 'm4e'))).json()) as Mission;
      const kmzRes = await fetch(`${baseUrl}/api/missions/${created.id}/kmz`);
      expect(kmzRes.status).toBe(200);
      const kmzBytes = new Uint8Array(await kmzRes.arrayBuffer());
      expect(kmzBytes.byteLength).toBeGreaterThan(100);
      const parseRes = await reqKmz(baseUrl, '/api/kmz/parse', kmzBytes);
      expect(parseRes.status).toBe(200);
      const parsed = (await parseRes.json()) as { compiled: { waypoints: unknown[] }; templateKml: string };
      expect(parsed.compiled.waypoints.length).toBeGreaterThan(0);
      expect(parsed.templateKml).toContain('wpmz/1.0.6');
    }
    expect((await reqKmz(baseUrl, '/api/kmz/validate', new Uint8Array(70 * 1024), 'application/octet-stream')).status).toBe(413);
    expect((await reqJson(baseUrl, '/api/missions', '{invalid-json')).status).toBe(400);
    for (const [p, method] of [['/api/nonexistent', 'GET'], ['/api/missions/missing-id/kmz', 'GET'], ['/api/nfz/missing-id', 'DELETE'], ['/api/models/missing-id', 'DELETE']] as const) {
      expect((await fetch(`${baseUrl}${p}`, { method })).status).toBe(404);
    }
  });

  it('S-03 & S-09: enforces maxBodyBytes on JSON routes, rejects malformed nested payloads, strips __proto__, and sends literal CORS *', async () => {
    const { baseUrl, dataDir } = await startTestServer({ maxBodyBytes: 4096 });
    expect((await fetch(`${baseUrl}/api/health`, { headers: { origin: 'https://untrusted.example' } })).headers.get('access-control-allow-origin')).toBe('*');
    expect((await reqJson(baseUrl, '/api/missions', makeSampleMission({ description: 'x'.repeat(10_000) }))).status).toBe(413);
    expect((await reqJson(baseUrl, '/api/missions', { ...makeSampleMission(), waypoints: [null] })).status).toBe(400);
    expect((await reqJson(baseUrl, '/api/missions', { ...makeSampleMission(), config: { ...makeSampleMission().config, finishAction: 'NOT_A_VALID_WPML_ENUM' } })).status).toBe(400);
    const { droneId: _omit, ...withoutDrone } = makeSampleMission();
    expect((await reqJson(baseUrl, '/api/missions', withoutDrone)).status).toBe(400);

    const polluted = { ...makeSampleMission({ id: 'clean-meta-1' }), metadata: JSON.parse('{"safe":1,"__proto__":{"polluted":true},"constructor":{"bad":1}}') };
    expect((await reqJson(baseUrl, '/api/missions', polluted)).status).toBe(201);
    const rawOnDisk = await readFile(join(dataDir, 'missions', 'clean-meta-1.json'), 'utf8');
    expect(rawOnDisk).not.toContain('__proto__');
    expect(rawOnDisk).not.toContain('"constructor"');
    expect(rawOnDisk).toContain('"safe": 1');
  });

  it('S-05: returns 409 on duplicate POST ID and prevents PUT/DELETE TOCTOU mission resurrection', async () => {
    const { baseUrl } = await startTestServer();
    const mission = makeSampleMission({ id: 'race-mission-1' });
    expect((await reqJson(baseUrl, '/api/missions', mission)).status).toBe(201);
    expect((await reqJson(baseUrl, '/api/missions', mission)).status).toBe(409);

    const u = new URL(`${baseUrl}/api/missions/race-mission-1`);
    const bodyStr = JSON.stringify({ ...mission, name: 'Should Not Resurrect' }), half = Math.floor(bodyStr.length / 2);
    const putStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { hostname: u.hostname, port: u.port, path: u.pathname, method: 'PUT', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyStr)) } },
        (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); },
      );
      req.on('error', reject);
      req.write(bodyStr.slice(0, half));
      fetch(`${baseUrl}/api/missions/race-mission-1`, { method: 'DELETE' })
        .then((delRes) => { expect(delRes.status).toBe(200); req.end(bodyStr.slice(half)); })
        .catch(reject);
    });
    expect(putStatus).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/race-mission-1`)).status).toBe(404);
  });

  it('S-07: tolerates malformed Host header without 500 and parses unquoted name=file and RFC 5987 filename*=', async () => {
    const { baseUrl } = await startTestServer();
    const { hostname, port } = new URL(baseUrl);
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: hostname, port: Number(port) }, () => sock.write('GET /api/health HTTP/1.1\r\nHost: bad host:invalid\r\nConnection: close\r\n\r\n'));
      let data = '';
      sock.on('data', (c) => { data += c.toString('utf8'); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    expect(rawResp).toContain('HTTP/1.1 200');
    expect(rawResp).toContain('"status":"ok"');

    const kmzBytes = Buffer.from(compileMissionToKmz(makeSampleMission()).kmzBytes), b = '----OpenWaylineTestBoundary';
    for (const disp of ['form-data; name=file', `form-data; name="upload"; filename*=UTF-8''mission%20test.kmz`]) {
      const body = Buffer.concat([
        Buffer.from(
          `--${b}\r\nContent-Disposition: form-data; name=note\r\n\r\nsome text note\r\n` +
          `--${b}\r\nContent-Disposition: ${disp}\r\nContent-Type: application/vnd.google-earth.kmz\r\n\r\n`,
          'latin1',
        ),
        kmzBytes, Buffer.from(`\r\n--${b}--\r\n`, 'latin1'),
      ]);
      const res = await fetch(`${baseUrl}/api/kmz/validate`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${b}` }, body });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { valid: boolean }).valid).toBe(true);
    }
  });

  it('v1.1.0: supports ?djiStrict=true/1 KMZ export, ?strictTemplate=true DJI compliance validation, and actionTriggers persistence', async () => {
    const { baseUrl } = await startTestServer();
    expect((await reqJson(baseUrl, '/api/missions', { ...createDefaultMission('surfaceInspect', { lng: 113.9435, lat: 22.5328 }, 'm4e'), id: 'strict-inspect-1' })).status).toBe(201);

    const defKmzRes = await fetch(`${baseUrl}/api/missions/strict-inspect-1/kmz`);
    expect([defKmzRes.status, defKmzRes.headers.get('x-openwayline-dji-compliant'), defKmzRes.headers.get('x-openwayline-dji-score')]).toEqual([200, 'true', '100']);
    const defKmz = new Uint8Array(await defKmzRes.arrayBuffer());
    expect(await (await reqKmz(baseUrl, '/api/kmz/validate', defKmz)).json()).toMatchObject({ valid: true, djiCompliance: { compliant: true, strictTemplate: false } });

    type ValResp = { valid: boolean; djiCompliance: { compliant: boolean; strictTemplate: boolean; issues: Array<{ ruleId: string }> } };
    const valDefStrict = (await (await reqKmz(baseUrl, '/api/kmz/validate?strictTemplate=true', defKmz)).json()) as ValResp;
    expect(valDefStrict).toMatchObject({ valid: false, djiCompliance: { compliant: false, strictTemplate: true } });
    expect(valDefStrict.djiCompliance.issues.some((i) => i.ruleId === 'STRICT_TEMPLATE_SCHEMA')).toBe(true);

    for (const flag of ['true', '1']) {
      const strictRes = await fetch(`${baseUrl}/api/missions/strict-inspect-1/kmz?djiStrict=${flag}`);
      expect([strictRes.status, strictRes.headers.get('x-openwayline-dji-compliant'), strictRes.headers.get('x-openwayline-dji-score')]).toEqual([200, 'true', '100']);
      const strictBytes = new Uint8Array(await strictRes.arrayBuffer());
      const parsed = (await (await reqKmz(baseUrl, '/api/kmz/parse?strictTemplate=true', strictBytes)).json()) as { templateKml: string; djiCompliance: Record<string, unknown> };
      expect(parsed.templateKml).not.toContain('<ExtendedData>');
      expect(parsed.templateKml).toContain('<wpml:templateType>waypoint</wpml:templateType>');
      expect(parsed.djiCompliance).toMatchObject({ compliant: true, score: 100, checkedRules: 19 });
      expect(await (await reqKmz(baseUrl, '/api/kmz/validate?strictTemplate=true', strictBytes)).json())
        .toMatchObject({ valid: true, djiCompliance: { compliant: true, score: 100, passedRules: 19, checkedRules: 19 } });
    }

    const genKmz = compileMissionToKmz(createDefaultMission('mapping2d', { lng: 113.9435, lat: 22.5328 }, 'generic'), { djiStrictMode: true }).kmzBytes;
    const genVal = (await (await reqJson(baseUrl, '/api/kmz/validate', {
      kmzBase64: Buffer.from(genKmz).toString('base64'), strictTemplate: true,
    })).json()) as ValResp;
    expect([genVal.valid, genVal.djiCompliance.compliant, genVal.djiCompliance.issues.some((i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING')]).toEqual([false, false, true]);

    const trigMission = makeSampleMission({
      id: 'trig-persist-1',
      actionTriggers: [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 15, action: { id: 'act-trig-1', type: 'takePhoto' } }],
    });
    expect(((await (await reqJson(baseUrl, '/api/missions', trigMission)).json()) as Mission).actionTriggers?.length).toBe(1);
    const trigKmz = new Uint8Array(await (await fetch(`${baseUrl}/api/missions/trig-persist-1/kmz?djiStrict=true`)).arrayBuffer());
    expect(((await (await reqKmz(baseUrl, '/api/kmz/parse', trigKmz)).json()) as { waylinesWpml: string }).waylinesWpml).toContain('multipleDistance');

    const zeroSpanRes = await reqJson(baseUrl, '/api/missions', makeSampleMission({
      id: 'trig-zero-span-1',
      actionTriggers: [{ startIndex: 1, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 5, action: { id: 'act-zero', type: 'takePhoto' } }],
    }));
    expect(zeroSpanRes.status).toBe(400);
    expect(((await zeroSpanRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_ACTION_TRIGGER');
  });

  it('R1-S01: isolates corrupted or 0-byte JSON files on disk without bricking healthy listings or KMZ compilation', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    expect((await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'healthy-1', name: 'Healthy Mission' }))).status).toBe(201);
    for (const dir of ['missions', 'nfz', 'models']) await mkdir(join(dataDir, dir), { recursive: true });
    await writeFile(join(dataDir, 'missions', 'corrupt-disk.json'), '{"id":"corrupt-disk","name":', 'utf8');
    await writeFile(join(dataDir, 'nfz', 'corrupt-nfz.json'), '', 'utf8');
    await writeFile(join(dataDir, 'models', 'corrupt-model.json'), 'null', 'utf8');

    const listed = await getJson<{ items: Mission[]; total: number }>(`${baseUrl}/api/missions`);
    expect([listed.total, listed.items[0]?.id]).toEqual([1, 'healthy-1']);
    const kmzRes = await fetch(`${baseUrl}/api/missions/healthy-1/kmz`);
    expect(kmzRes.status).toBe(200);
    expect((await kmzRes.arrayBuffer()).byteLength).toBeGreaterThan(100);
    expect([
      (await fetch(`${baseUrl}/api/nfz`)).status,
      (await fetch(`${baseUrl}/api/models`)).status,
      (await fetch(`${baseUrl}/api/missions/corrupt-disk`)).status,
      (await fetch(`${baseUrl}/api/missions/corrupt-disk`, { method: 'DELETE' })).status,
    ]).toEqual([200, 200, 404, 200]);
  });

  it('R3-01 & R3-06: rejects 0-waypoint KMZ downloads with 400 EMPTY_WAYLINE, avoids _.kmz filenames, and binds dual-stack localhost by default', async () => {
    const { baseUrl, port } = await startTestServer({ dualStack: true });
    for (const host of ['localhost', '127.0.0.1', '[::1]']) expect((await fetch(`http://${host}:${port}/api/health`)).status).toBe(200);

    const wp0 = makeSampleMission().waypoints[0]!;
    const badDrafts: Array<[Mission, string]> = [
      [makeSampleMission({ id: 'empty-draft-01', name: 'Empty Draft Mission', waypoints: [] }), 'EMPTY_WAYLINE'],
      [makeSampleMission({ id: 'single-wp-draft-01', name: 'Single WP Draft', waypoints: [wp0] }), 'INSUFFICIENT_WAYPOINTS'],
      [makeSampleMission({ id: 'dup-wp-draft-01', name: 'Coincident 2-WP Draft', waypoints: [wp0, { ...wp0, id: 'wp_dup', index: 1, lng: wp0.lng + 1e-8 }] }), 'INSUFFICIENT_WAYPOINTS'],
    ];
    for (const [draft, expectedCode] of badDrafts) {
      expect((await reqJson(baseUrl, '/api/missions', draft)).status).toBe(201);
      for (const suffix of ['', '?djiStrict=true']) {
        const kmzRes = await fetch(`${baseUrl}/api/missions/${draft.id}/kmz${suffix}`);
        expect(kmzRes.status).toBe(400);
        expect(((await kmzRes.json()) as { error: { code: string } }).error.code).toBe(expectedCode);
      }
    }
    await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'emoji-route-01', name: '🚁✨' }));
    const emojiKmz = await fetch(`${baseUrl}/api/missions/emoji-route-01/kmz`);
    expect(emojiKmz.status).toBe(200);
    expect(emojiKmz.headers.get('content-disposition')).toContain('emoji-route-01.kmz');
    expect(emojiKmz.headers.get('content-disposition')).not.toContain('"_.kmz"');
  });

  it('maintains POSIX cache coherency on out-of-band disk edits and invalidates cached /kmz on NFZ updates', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    expect((await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'cache-m-1', name: 'Initial Name' }))).status).toBe(201);
    const list1 = await getJson<{ items: Mission[]; total: number }>(`${baseUrl}/api/missions`);
    expect([list1.total, list1.items[0]?.name]).toEqual([1, 'Initial Name']);

    const kmz1 = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmz1.headers.get('x-openwayline-safety-passed')).toBe('true');
    const initCount = Number(kmz1.headers.get('x-openwayline-waypoints'));
    expect(initCount).toBeGreaterThanOrEqual(2);

    const diskPath = join(dataDir, 'missions', 'cache-m-1.json');
    const onDisk = JSON.parse(await readFile(diskPath, 'utf8')) as Mission;
    const lastWp = onDisk.waypoints.at(-1)!;
    onDisk.name = 'Edited Out Of Band';
    onDisk.waypoints.push({ ...lastWp, id: 'wp-extra-oob', index: onDisk.waypoints.length, lng: lastWp.lng + 0.0008, lat: lastWp.lat + 0.0008 });
    await writeFile(diskPath, JSON.stringify(onDisk, null, 2), 'utf8');

    expect((await getJson<{ items: Mission[] }>(`${baseUrl}/api/missions`)).items[0]?.name).toBe('Edited Out Of Band');
    expect((await getJson<Mission>(`${baseUrl}/api/missions/cache-m-1`)).name).toBe('Edited Out Of Band');
    const kmzEdit = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmzEdit.headers.get('content-disposition')).toContain('Edited_Out_Of_Band.kmz');
    expect(Number(kmzEdit.headers.get('x-openwayline-waypoints'))).toBe(initCount + 1);

    const wp0 = onDisk.waypoints[0]!;
    expect((await reqJson(baseUrl, '/api/nfz', {
      id: 'nfz-cache-inv-1', name: 'Dynamic Overlapping NFZ', severity: 'prohibited',
      minAltM: 0, maxAltM: 300, polygon: boxPoly(wp0.lng, wp0.lat, 0.004),
    })).status).toBe(201);
    expect((await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`)).headers.get('x-openwayline-safety-passed')).toBe('false');
    expect((await fetch(`${baseUrl}/api/missions/cache-m-1/kmz?includeNfz=false`)).headers.get('x-openwayline-safety-passed')).toBe('true');
    await fetch(`${baseUrl}/api/nfz/nfz-cache-inv-1`, { method: 'DELETE' });
    expect((await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`)).headers.get('x-openwayline-safety-passed')).toBe('true');

    await rm(diskPath);
    expect([(await getJson<{ total: number }>(`${baseUrl}/api/missions`)).total, (await fetch(`${baseUrl}/api/missions/cache-m-1`)).status]).toEqual([0, 404]);
  });

  it('assembles byte-identical per-entry JSON fragments across POST, PUT, DELETE, out-of-band edits, and corrupt files with zero list-time JSON.stringify', async () => {
    const { baseUrl, dataDir, handle } = await startTestServer();
    const store = handle.storage as FileStorageAdapter;

    const assertCanonicalListParity = async () => {
      const checks: Array<[string, () => Promise<unknown[]>]> = [
        ['/api/missions', () => store.listMissions()], ['/api/nfz', () => store.listNoFlyZones()],
        ['/api/models', () => store.listModels()], ['/api/models?assetType=3dtiles', () => store.listModels('3dtiles')],
        ['/api/models?assetType=geotiff-dem', () => store.listModels('geotiff-dem')], ['/api/models?assetType=gltf', () => store.listModels('gltf')],
      ];
      const results = await Promise.all(checks.map(async ([path, fn]) => {
        const [res, expected] = await Promise.all([fetch(`${baseUrl}${path}`), fn()]);
        expect(res.status).toBe(200);
        const raw = await res.text();
        expect(raw).toBe(JSON.stringify({ items: expected, total: expected.length }));
        expect(JSON.parse(raw)).toEqual({ items: expected, total: expected.length });
        return expected;
      }));
      for (const m of results[0] as Mission[]) {
        const res = await fetch(`${baseUrl}/api/missions/${m.id}`);
        expect(res.status).toBe(200);
        const rawItem = await res.text(), directItem = await store.getMission(m.id);
        expect(rawItem).toBe(JSON.stringify(directItem));
        expect(JSON.parse(rawItem)).toEqual(directItem);
      }
    };

    await assertCanonicalListParity();
    for (const spec of [
      { id: 'frag-m-alpha', name: 'Alpha Route "North"\nLine 2' }, { id: 'frag-m-beta', name: '中文三维航线 🚁✨' },
      { id: 'frag-m-gamma', name: 'Gamma Corridor Survey' }, { id: 'frag-m-delta', name: 'Delta Tower Orbit' },
    ]) {
      expect((await reqJson(baseUrl, '/api/missions', makeSampleMission(spec))).status).toBe(201);
      await assertCanonicalListParity();
    }
    for (const id of ['frag-nfz-1', 'frag-nfz-2']) {
      expect((await reqJson(baseUrl, '/api/nfz', {
        id, name: `Zone ${id} 禁飞区`, severity: 'prohibited', minAltM: 0, maxAltM: 250,
        polygon: [{ lng: 120.15, lat: 30.27 }, { lng: 120.16, lat: 30.27 }, { lng: 120.16, lat: 30.28 }],
      })).status).toBe(201);
    }
    for (const mod of [
      { id: 'frag-mod-tiles-1', name: 'Tileset A', assetType: '3dtiles', url: 'https://assets.example.com/a/tileset.json' },
      { id: 'frag-mod-dem-1', name: 'Terrain DEM 地形', assetType: 'geotiff-dem', url: 'https://assets.example.com/dem/terrain.tif' },
      { id: 'frag-mod-tiles-2', name: 'Tileset B', assetType: '3dtiles', url: 'https://assets.example.com/b/tileset.json' },
    ]) expect((await reqJson(baseUrl, '/api/models', mod)).status).toBe(201);
    await assertCanonicalListParity();

    const alpha = await store.getMission('frag-m-alpha');
    expect(alpha).not.toBeNull();
    expect((await reqJson(baseUrl, '/api/missions/frag-m-alpha', { ...alpha!, name: 'Alpha Updated After PUT 🚀' }, 'PUT')).status).toBe(200);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const [mBuf, nBuf, tBuf, sBuf] = await Promise.all([
        store.listMissionsJsonBuffer(), store.listNoFlyZonesJsonBuffer(),
        store.listModelsJsonBuffer('3dtiles'), store.getMissionJsonBuffer('frag-m-alpha'),
      ]);
      expect(stringifySpy).toHaveBeenCalledTimes(0);
      expect(mBuf.byteLength > 100 && nBuf.byteLength > 50 && tBuf.byteLength > 50).toBe(true);
      expect(sBuf?.toString('utf8')).toContain('Alpha Updated After PUT 🚀');
    } finally { stringifySpy.mockRestore(); }
    await assertCanonicalListParity();

    const sharedTs = '2026-12-19T00:00:00.000Z';
    for (const [id, name] of [['frag-m-beta', 'Beta Out-Of-Band Disk Edit'], ['frag-m-gamma', undefined]] as const) {
      const p = join(dataDir, 'missions', `${id}.json`), rec = JSON.parse(await readFile(p, 'utf8')) as Mission;
      if (name) rec.name = name;
      rec.updatedAt = sharedTs;
      await writeFile(p, `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
    }
    for (const [dir, file, content] of [
      ['missions', 'bad-empty.json', '   \n'], ['missions', 'bad-trunc.json', '{"id":"bad-trunc",'],
      ['missions', 'bad-noid.json', '{"name":"missing id"}'], ['nfz', 'bad-nfz-arr.json', '[1,2,3]'], ['models', 'bad-model-null.json', 'null'],
    ]) await writeFile(join(dataDir, dir, file), content, 'utf8');
    await assertCanonicalListParity();
    expect([(await fetch(`${baseUrl}/api/missions/bad-empty`)).status, (await fetch(`${baseUrl}/api/missions/bad-trunc`)).status]).toEqual([404, 404]);

    for (const p of ['/api/missions/frag-m-gamma', '/api/nfz/frag-nfz-1', '/api/models/frag-mod-tiles-1']) {
      expect((await fetch(`${baseUrl}${p}`, { method: 'DELETE' })).status).toBe(200);
    }
    await rm(join(dataDir, 'missions', 'frag-m-delta.json'));
    await assertCanonicalListParity();
  });
});

describe('S3PresignedStorageAdapter', () => {
  const mkS3 = (overrides: Partial<ConstructorParameters<typeof S3PresignedStorageAdapter>[0]> = {}) =>
    new S3PresignedStorageAdapter({
      endpoint: 'https://proxy.example.com/s3', bucket: 'waylines', region: 'us-east-1',
      accessKeyId: 'test-key-id', secretAccessKey: 'test-secret', forcePathStyle: true, ...overrides,
    });

  it('S-06: validates bucket/key safety, preserves endpoint base path, strips leading prefix slash, matches AWS SigV4 vector, and paginates/unescapes ListObjectsV2', async () => {
    expect(() => mkS3({ endpoint: 'https://s3.us-east-1.amazonaws.com', bucket: 'attacker.example#', forcePathStyle: undefined })).toThrow(/Invalid S3 bucket/i);

    const awsVector = mkS3({
      endpoint: 'https://s3.amazonaws.com', bucket: 'examplebucket', forcePathStyle: false,
      accessKeyId: ['AK', 'IAIOSFODNN7EXAMPLE'].join(''),
      secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
    });
    expect(new URL(awsVector.createPresignedUrl({ method: 'GET', key: 'test.txt', expiresInSec: 86400, now: new Date('2013-05-24T00:00:00Z') })).searchParams.get('X-Amz-Signature'))
      .toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');

    const proxyAdapter = mkS3({ accessKeyId: 'k', secretAccessKey: 's', keyPrefix: '/custom-prefix/' });
    expect(() => proxyAdapter.createPresignedUrl({ method: 'GET', key: '../other-bucket/secret.json' })).toThrow(/path traversal/i);
    expect(new URL(proxyAdapter.createPresignedKmzDownloadUrl('m-1', 120)).pathname).toBe('/s3/waylines/custom-prefix/missions/m-1.kmz');

    const objects = new Map<string, string>([
      ['custom&prefix/missions/m1.json', JSON.stringify({ ...makeSampleMission({ id: 'm1' }), kmzUrl: '/api/missions/m1/kmz' })],
      ['custom&prefix/missions/m2.json', JSON.stringify({ ...makeSampleMission({ id: 'm2' }), kmzUrl: '/api/missions/m2/kmz' })],
    ]);
    const paginatedFetch: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      if (u.searchParams.get('list-type') === '2') {
        expect(u.searchParams.get('prefix')).toBe('custom&prefix/missions/');
        const token = u.searchParams.get('continuation-token');
        if (!token) {
          return new Response(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page&amp;2</NextContinuationToken>' +
            '<Contents><Key>custom&amp;prefix/missions/m1.json</Key></Contents></ListBucketResult>',
            { status: 200 },
          );
        }
        expect(token).toBe('page&2');
        return new Response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>custom&amp;prefix/missions/m2.json</Key></Contents></ListBucketResult>', { status: 200 });
      }
      const val = objects.get(decodeURIComponent(u.pathname.replace(/^\/s3\/waylines\//, '')));
      return val ? new Response(val, { status: 200 }) : new Response('Not Found', { status: 404 });
    };
    const listed = await mkS3({ accessKeyId: 'k', secretAccessKey: 's', keyPrefix: '/custom&prefix/', fetchImpl: paginatedFetch }).listMissions();
    expect(listed.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('R1-S03: sorts query parameters after RFC 3986 encoding and avoids double-encoding escaped endpoint base paths', () => {
    const signed = mkS3({ endpoint: 'https://proxy.example.com/gateway%20v1' }).createPresignedUrl({
      method: 'GET', key: 'missions/test.kmz', expiresInSec: 300, now: new Date('2026-12-13T00:00:00Z'), extraQuery: { a_key: '1', 'a`key': '2' },
    });
    expect(signed).toContain('https://proxy.example.com/gateway%20v1/waylines/missions/test.kmz?');
    expect(signed).not.toContain('gateway%2520v1');
    const q = signed.split('?')[1]!;
    expect(q.indexOf('a%60key=2') > -1 && q.indexOf('a_key=1') > -1 && q.indexOf('a%60key=2') < q.indexOf('a_key=1')).toBe(true);
  });

  it('supports virtual-hosted-style URLs with STS session tokens', () => {
    const parsed = new URL(mkS3({
      endpoint: 'https://s3.ap-southeast-1.amazonaws.com', bucket: 'fleet-missions', region: 'ap-southeast-1',
      accessKeyId: 'test-example-key', secretAccessKey: 'test-example-secret', sessionToken: 'TOKEN123', forcePathStyle: false, keyPrefix: 'prod',
    }).createPresignedKmzDownloadUrl('m-99', 300));
    expect([parsed.host, parsed.pathname, parsed.searchParams.get('X-Amz-Security-Token')]).toEqual(['fleet-missions.s3.ap-southeast-1.amazonaws.com', '/prod/missions/m-99.kmz', 'TOKEN123']);
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates valid AWS SigV4 presigned URLs and executes CRUD over S3 HTTP', async () => {
    const store = new Map<string, string>();
    const mockFetch: typeof fetch = async (input, init) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase(), key = parsed.pathname.replace(/^\/waylines\//, '');
      if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
        const matching = [...store.keys()].filter((k) => k.startsWith(parsed.searchParams.get('prefix') ?? ''));
        return new Response(`<ListBucketResult>${matching.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`, { status: 200 });
      }
      if (method === 'PUT') { store.set(key, String(init?.body ?? '')); return new Response(null, { status: 200 }); }
      if (method === 'HEAD') return new Response(null, { status: store.has(key) ? 200 : 404 });
      if (method === 'GET') { const v = store.get(key); return v ? new Response(v, { status: 200 }) : new Response('Not Found', { status: 404 }); }
      if (method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
      return new Response('Method Not Allowed', { status: 405 });
    };
    const adapter = mkS3({ endpoint: 'http://127.0.0.1:9000', accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key', fetchImpl: mockFetch });
    const parsedPut = new URL(adapter.createPresignedKmzUploadUrl('mission-42', 600));
    expect([parsedPut.pathname, parsedPut.searchParams.get('X-Amz-Algorithm'), parsedPut.searchParams.get('X-Amz-Expires')])
      .toEqual(['/waylines/openwayline/missions/mission-42.kmz', 'AWS4-HMAC-SHA256', '600']);
    expect(parsedPut.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);

    await adapter.saveMission({ ...makeSampleMission({ id: 's3-m-1' }), kmzUrl: '/api/missions/s3-m-1/kmz' });
    expect((await adapter.getMission('s3-m-1'))?.id).toBe('s3-m-1');
    expect((await adapter.listMissions()).length).toBe(1);
    expect([await adapter.deleteMission('s3-m-1'), await adapter.getMission('s3-m-1')]).toEqual([true, null]);
  });

  it('invalidates KMZ LRU cache on same-size rapid PUTs and preserves fresh writes under concurrent GET /api/missions sync', async () => {
    const { baseUrl } = await startTestServer();
    const m = makeSampleMission({ id: 'cache-race-1' });
    m.waypoints[0]!.alt = 50;
    expect((await reqJson(baseUrl, '/api/missions', m)).status).toBe(201);
    expect(parseKmzToMission(new Uint8Array(await (await fetch(`${baseUrl}/api/missions/cache-race-1/kmz`)).arrayBuffer())).compiled.waypoints[0]!.alt).toBe(50);

    for (const nextAlt of [60, 70]) {
      m.waypoints[0]!.alt = nextAlt;
      const [putRes] = await Promise.all([reqJson(baseUrl, '/api/missions/cache-race-1', m, 'PUT'), fetch(`${baseUrl}/api/missions`), fetch(`${baseUrl}/api/missions/cache-race-1`)]);
      expect(putRes.status).toBe(200);
    }
    expect((await getJson<{ items: Array<{ waypoints: Array<{ alt: number }> }> }>(`${baseUrl}/api/missions`)).items[0]?.waypoints[0]?.alt).toBe(70);
    expect(parseKmzToMission(new Uint8Array(await (await fetch(`${baseUrl}/api/missions/cache-race-1/kmz`)).arrayBuffer())).compiled.waypoints[0]!.alt).toBe(70);

    for (const [method, path, body] of [['GET', '/api/toString', undefined], ['POST', '/api/constructor', '{}'], ['DELETE', '/api/__proto__/abc', undefined]] as const) {
      const r = await fetch(`${baseUrl}${path}`, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body } : {}) });
      expect(r.status).toBe(404);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    }
  });
});

describe('Red-Team Hardening Regressions (D1..D16)', () => {
  const rawHttpGet = (baseUrl: string, target: string) =>
    new Promise<string>((resolveSock, rejectSock) => {
      const { hostname, port } = new URL(baseUrl);
      const sock = createConnection({ host: hostname, port: Number(port) }, () =>
        sock.write(`GET ${target} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`),
      );
      let data = '';
      sock.on('data', (c) => { data += c.toString('utf8'); });
      sock.on('end', () => resolveSock(data));
      sock.on('error', rejectSock);
    });

  it('D1: blocks // scheme-relative path confusion and dot-segment traversal without calling new URL', async () => {
    const { baseUrl } = await startTestServer();
    for (const target of ['//evil.com/api/missions', '//evil.com/api/health', '//x/pub/../api/health', '///api/health']) {
      const resp = await rawHttpGet(baseUrl, target);
      expect(resp).toContain('HTTP/1.1 404');
      expect(resp).toContain('"code":"NOT_FOUND"');
    }
    const bsResp = await rawHttpGet(baseUrl, '\\\\evil.com/api/health');
    expect(bsResp).toContain('HTTP/1.1 400');
  });

  it('D2, D4, D5, D10, D11, D12: prevents fileWriteSeq leak, blocks symlinks, isolates FS faults/orphan tmp/500 paths, recovers initPromise, protects listWithRevision, validates on-disk IDs', async () => {
    const { baseUrl, dataDir, handle } = await startTestServer();
    const store = handle.storage as FileStorageAdapter;
    const okMission = makeSampleMission({ id: 'healthy-fs-1', name: 'Healthy Mission' });
    expect((await reqJson(baseUrl, '/api/missions', okMission)).status).toBe(201);

    // D2: 50,000 404 deletes must leave fileWriteSeq.size === 0
    for (let i = 0; i < 50_000; i += 250) {
      const batch: Array<Promise<boolean>> = [];
      for (let j = 0; j < 250; j++) batch.push(store.deleteMission(`nonexistent-id-${i + j}`));
      await Promise.all(batch);
    }
    const seqMap = (store as unknown as { missions: { fileWriteSeq: Map<string, number> } }).missions.fileWriteSeq;
    expect(seqMap.size).toBe(0);

    // D4: symlink outside dataDir is invisible to list, get, buffer, and delete
    const outsideDir = await mkdtemp(join(tmpdir(), 'open-wayline-outside-'));
    cleanupTasks.push(() => rm(outsideDir, { recursive: true, force: true }));
    const outsideFile = join(outsideDir, 'secret.json');
    await writeFile(outsideFile, JSON.stringify({ ...okMission, id: 'sym-escape', kmzUrl: '/api/missions/sym-escape/kmz' }), 'utf8');
    await symlink(outsideFile, join(dataDir, 'missions', 'sym-escape.json'));
    expect((await getJson<{ items: Mission[]; total: number }>(`${baseUrl}/api/missions`)).total).toBe(1);
    expect((await fetch(`${baseUrl}/api/missions/sym-escape`)).status).toBe(404);
    expect(await store.getMissionJsonBuffer('sym-escape')).toBeNull();
    expect((await fetch(`${baseUrl}/api/missions/sym-escape`, { method: 'DELETE' })).status).toBe(404);
    expect(await readFile(outsideFile, 'utf8')).toContain('sym-escape');

    // D5: unreadable file + <id>.json/ subdir isolated; failed rename cleans .tmp & hides host path in 500
    const lockedPath = join(dataDir, 'missions', 'locked-file.json');
    await writeFile(lockedPath, JSON.stringify({ ...okMission, id: 'locked-file' }), 'utf8');
    await chmod(lockedPath, 0o000);
    cleanupTasks.push(() => chmod(lockedPath, 0o644).catch(() => {}));
    const subDirPath = join(dataDir, 'missions', 'subdir-trap.json');
    await mkdir(subDirPath);

    expect((await getJson<{ items: Mission[]; total: number }>(`${baseUrl}/api/missions`)).total).toBe(1);
    expect((await fetch(`${baseUrl}/api/missions/healthy-fs-1/kmz`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/missions/locked-file`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/subdir-trap`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/subdir-trap`, { method: 'DELETE' })).status).toBe(404);

    const failSave = await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'subdir-trap' }));
    expect(failSave.status).toBe(500);
    const failBody = (await failSave.json()) as { error: { code: string; message: string } };
    expect(failBody.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
    expect(JSON.stringify(failBody)).not.toContain(dataDir);
    expect((await readdir(join(dataDir, 'missions'))).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    // D10: transient mkdir rejection does not poison initPromise
    const blockedPath = join(outsideDir, 'transient-base');
    await writeFile(blockedPath, 'not-a-dir', 'utf8');
    const recStore = new FileStorageAdapter(blockedPath);
    await expect(recStore.listMissions()).rejects.toThrow();
    await rm(blockedPath);
    expect(await recStore.listMissions()).toEqual([]);

    // D11: listWithRevision returns defensive copy
    expect((await reqJson(baseUrl, '/api/nfz', { id: 'nfz-iso-1', name: 'Z', polygon: boxPoly(120, 30, 0.01) })).status).toBe(201);
    const rev1 = await store.listNoFlyZonesWithRevision();
    expect(rev1.items.length).toBe(1);
    rev1.items.length = 0;
    expect((await store.listNoFlyZonesWithRevision()).items.length).toBe(1);

    // D12: sanitizeDownloadFilename sanitizes fallback & readJsonFile validates id/stem match
    expect(sanitizeDownloadFilename('🚁✨', 'evil"\r\nX-Injected: 1')).toBe('evil_X-Injected_1.kmz');
    expect(sanitizeDownloadFilename('🚁✨', '"""\r\n')).toBe('wayline.kmz');
    await writeFile(join(dataDir, 'missions', 'forged-stem.json'), JSON.stringify({ ...okMission, id: 'healthy-fs-1' }), 'utf8');
    await writeFile(join(dataDir, 'missions', 'forged-bad-id.json'), JSON.stringify({ ...okMission, id: 'bad"\r\nid' }), 'utf8');
    expect((await getJson<{ total: number }>(`${baseUrl}/api/missions`)).total).toBe(1);
    expect((await fetch(`${baseUrl}/api/missions/forged-stem`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/forged-bad-id`)).status).toBe(404);
  });

  it('D3 & D14: enforces DoS array caps, physical altitude/speed/bbox bounds, URL control chars, integer passIndex, and case-insensitive includeNfz', async () => {
    const { baseUrl } = await startTestServer();
    const base = makeSampleMission();
    const wp0 = base.waypoints[0]!;
    const expectCode = async (res: Response, expectedCode: string) => {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(expectedCode);
    };

    // D3 array caps -> 400 VALIDATION_ERROR
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, waypoints: Array.from({ length: 10_001 }, () => wp0) }), 'VALIDATION_ERROR');
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, waypoints: [{ ...wp0, actions: Array.from({ length: 65 }, () => ({ type: 'takePhoto' })) }] }), 'VALIDATION_ERROR');
    await expectCode(await reqJson(baseUrl, '/api/nfz', { name: 'Huge Poly', polygon: Array.from({ length: 2_001 }, () => ({ lng: 120, lat: 30 })) }), 'VALIDATION_ERROR');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...base,
      actionTriggers: Array.from({ length: 10_001 }, () => ({ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 5, action: { type: 'takePhoto' } })),
    }), 'VALIDATION_ERROR');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...base,
      noFlyZones: Array.from({ length: 501 }, (_, i) => ({ id: `z-${i}`, name: 'Z', polygon: boxPoly(120, 30, 0.01) })),
    }), 'VALIDATION_ERROR');
    const surf = createDefaultMission('surfaceInspect', { lng: 120, lat: 30 }, 'm4e');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...surf,
      surfaceInspectParams: { ...surf.surfaceInspectParams!, volumes: Array.from({ length: 201 }, () => surf.surfaceInspectParams!.volumes[0]!) },
    }), 'VALIDATION_ERROR');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...surf,
      surfaceInspectParams: {
        ...surf.surfaceInspectParams!,
        samplePoints: Array.from({ length: 5_001 }, () => ({ position: { lng: 120, lat: 30, alt: 10 }, normal: { east: 1, north: 0, up: 0 } })),
      },
    }), 'VALIDATION_ERROR');

    // D14 physical bounds, bbox, URL control chars, passIndex, includeNfz
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, config: { ...base.config, globalAltitudeM: 20_000 } }), 'INVALID_ALTITUDE');
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, config: { ...base.config, globalAltitudeM: -1500 } }), 'INVALID_ALTITUDE');
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, config: { ...base.config, globalSpeedMs: 120 } }), 'INVALID_SPEED');
    await expectCode(await reqJson(baseUrl, '/api/missions', { ...base, waypoints: [{ ...wp0, speedMs: 101 }] }), 'INVALID_SPEED');
    await expectCode(await reqJson(baseUrl, '/api/nfz', { name: 'High NFZ', minAltM: 0, maxAltM: 25_000, polygon: boxPoly(120, 30, 0.01) }), 'INVALID_ALTITUDE');
    await expectCode(await reqJson(baseUrl, '/api/models', { name: 'Bad BBox', assetType: '3dtiles', url: 'https://example.com/t.json', bbox: [120.5, 30, 120.1, 31] }), 'INVALID_BBOX');
    await expectCode(await reqJson(baseUrl, '/api/models', { name: 'Bad BBox Lat', assetType: '3dtiles', url: 'https://example.com/t.json', bbox: [120, 31, 121, 30] }), 'INVALID_BBOX');
    await expectCode(await reqJson(baseUrl, '/api/models', { name: 'OOB BBox', assetType: '3dtiles', url: 'https://example.com/t.json', bbox: [-181, 0, 0, 10] }), 'INVALID_BBOX');
    await expectCode(await reqJson(baseUrl, '/api/models', { name: 'Ctrl URL', assetType: '3dtiles', url: 'https://exa\nmple.com/t.json' }), 'INVALID_URL');
    await expectCode(await reqJson(baseUrl, '/api/models', { name: 'Tab URL', assetType: '3dtiles', url: '\thttps://example.com/t.json' }), 'INVALID_URL');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...base, actionTriggers: [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 10, passIndex: -1, action: { type: 'takePhoto' } }],
    }), 'INVALID_ACTION_TRIGGER');
    await expectCode(await reqJson(baseUrl, '/api/missions', {
      ...base, actionTriggers: [{ startIndex: 0, endIndex: 1, triggerType: 'multipleDistance', triggerParam: 10, passIndex: 1.5, action: { type: 'takePhoto' } }],
    }), 'INVALID_ACTION_TRIGGER');

    expect((await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'nfz-case-m1' }))).status).toBe(201);
    expect((await reqJson(baseUrl, '/api/nfz', { id: 'nfz-case-1', name: 'Block', polygon: boxPoly(wp0.lng, wp0.lat, 0.005) })).status).toBe(201);
    expect((await fetch(`${baseUrl}/api/missions/nfz-case-m1/kmz`)).headers.get('x-openwayline-safety-passed')).toBe('false');
    for (const q of ['FALSE', 'False', '0']) {
      expect((await fetch(`${baseUrl}/api/missions/nfz-case-m1/kmz?includeNfz=${q}`)).headers.get('x-openwayline-safety-passed')).toBe('true');
    }
  });

  it('D6, D13, D15, D16: emits Vary: Origin on non-* CORS, hardens multipart/base64, validates CLI PORT, and supports HEAD on all GET routes', async () => {
    // D6: Vary: Origin always emitted when corsOrigin !== '*'
    const corsSrv = await startTestServer({ corsOrigin: 'https://a.example, https://b.example' });
    const noOrigin = await fetch(`${corsSrv.baseUrl}/api/health`);
    expect([noOrigin.headers.get('vary'), noOrigin.headers.get('access-control-allow-origin')]).toEqual(['Origin', null]);
    const badOrigin = await fetch(`${corsSrv.baseUrl}/api/health`, { headers: { origin: 'https://evil.example' } });
    expect([badOrigin.headers.get('vary'), badOrigin.headers.get('access-control-allow-origin')]).toEqual(['Origin', null]);
    const okOrigin = await fetch(`${corsSrv.baseUrl}/api/health`, { headers: { origin: 'https://a.example' } });
    expect([okOrigin.headers.get('vary'), okOrigin.headers.get('access-control-allow-origin')]).toEqual(['Origin', 'https://a.example']);

    // D13: anchored boundary, empty boundary="", preferred kmz/file part, strict base64
    const { baseUrl } = await startTestServer();
    const kmzBytes = Buffer.from(compileMissionToKmz(makeSampleMission()).kmzBytes);
    const emptyB = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=""' }, body: kmzBytes,
    });
    expect(emptyB.status).toBe(400);
    expect(((await emptyB.json()) as { error: { code: string } }).error.code).toBe('INVALID_MULTIPART');

    const b = 'RealBoundary42';
    const multiPartBody = Buffer.concat([
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="thumbnail"; filename="preview.png"\r\n\r\nNOT-A-KMZ\r\n` +
        `--${b}\r\nContent-Disposition: form-data; name="file"; filename="route.kmz"\r\n\r\n`, 'latin1'),
      kmzBytes, Buffer.from(`\r\n--${b}--\r\n`, 'latin1'),
    ]);
    const mpRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST', headers: { 'content-type': `multipart/form-data; x-boundary=fake; boundary=${b}` }, body: multiPartBody,
    });
    expect(mpRes.status).toBe(200);
    expect(((await mpRes.json()) as { valid: boolean }).valid).toBe(true);

    for (const badB64 of ['!!!not-base64!!!', 'SGVs$G8=', 'SGVs=G8=', 'A']) {
      const r = await reqJson(baseUrl, '/api/kmz/validate', { kmzBase64: badB64 });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('INVALID_KMZ_BASE64');
    }

    // D15: CLI rejects invalid PORT fast
    const cliDist = resolve(import.meta.dirname, '../dist/cli.js');
    for (const badPort of ['abc', '-1', '65536', '3100.5']) {
      await expect(execFileAsync(process.execPath, [cliDist], { env: { ...process.env, PORT: badPort } })).rejects.toThrow(/Invalid PORT/i);
    }

    // D16: HEAD on /api/health, /api/openapi.yaml, and all GET routes
    expect((await reqJson(baseUrl, '/api/missions', makeSampleMission({ id: 'head-m-1' }))).status).toBe(201);
    for (const path of ['/api/health', '/api/openapi.yaml', '/api/missions', '/api/nfz', '/api/models', '/api/missions/head-m-1', '/api/missions/head-m-1/kmz']) {
      const [getRes, headRes] = await Promise.all([fetch(`${baseUrl}${path}`), fetch(`${baseUrl}${path}`, { method: 'HEAD' })]);
      const getBytes = new Uint8Array(await getRes.arrayBuffer());
      const headBytes = new Uint8Array(await headRes.arrayBuffer());
      expect(headRes.status).toBe(200);
      expect(headBytes.byteLength).toBe(0);
      if (path !== '/api/health') expect(Number(headRes.headers.get('content-length'))).toBe(getBytes.byteLength);
      else expect(Number(headRes.headers.get('content-length'))).toBeGreaterThan(0);
    }
    const head404 = await fetch(`${baseUrl}/api/missions/does-not-exist`, { method: 'HEAD' });
    expect([head404.status, (await head404.arrayBuffer()).byteLength]).toEqual([404, 0]);
  });

  it('D7, D8, D9: hardens S3 XML parsing/pagination/dedup, isolates corrupt JSON & uses HEAD delete, clamps non-finite expires, forces path-style on IP, and rejects x-amz-* extraQuery', async () => {
    const mkS3 = (overrides: Partial<ConstructorParameters<typeof S3PresignedStorageAdapter>[0]> = {}) =>
      new S3PresignedStorageAdapter({
        endpoint: 'https://s3.example.com', bucket: 'waylines', region: 'us-east-1',
        accessKeyId: 'k', secretAccessKey: 's', ...overrides,
      });

    // D9: non-finite expiresInSec, IPv4/IPv6 forced path-style, reserved x-amz-* rejection
    for (const badExp of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(new URL(mkS3().createPresignedUrl({ method: 'GET', key: 'a.json', expiresInSec: badExp })).searchParams.get('X-Amz-Expires')).toBe('900');
    }
    expect(new URL(mkS3().createPresignedUrl({ method: 'GET', key: 'a.json', expiresInSec: 0 })).searchParams.get('X-Amz-Expires')).toBe('1');
    expect(new URL(mkS3().createPresignedUrl({ method: 'GET', key: 'a.json', expiresInSec: 999_999 })).searchParams.get('X-Amz-Expires')).toBe('604800');

    const v4 = new URL(mkS3({ endpoint: 'http://127.0.0.1:9000', forcePathStyle: false }).createPresignedUrl({ method: 'GET', key: 'a.json' }));
    expect([v4.host, v4.pathname]).toEqual(['127.0.0.1:9000', '/waylines/a.json']);
    const v6 = new URL(mkS3({ endpoint: 'http://[::1]:9000', forcePathStyle: false }).createPresignedUrl({ method: 'GET', key: 'a.json' }));
    expect([v6.host, v6.pathname]).toEqual(['[::1]:9000', '/waylines/a.json']);

    expect(() => mkS3().createPresignedUrl({ method: 'GET', key: 'a.json', extraQuery: { 'X-Amz-Signature': 'forged' } })).toThrow(/Reserved SigV4/i);
    expect(() => mkS3().createPresignedUrl({ method: 'GET', key: 'a.json', extraQuery: { 'x-amz-expires': '1' } })).toThrow(/Reserved SigV4/i);

    // D7: XML namespace prefixes, attributes, CDATA, key dedup, out-of-range numeric entity guard, loop detection
    const objects = new Map<string, string>([
      ['open&wayline/missions/m1.json', JSON.stringify({ ...makeSampleMission({ id: 'm1' }), kmzUrl: '/api/missions/m1/kmz' })],
      ['open&wayline/missions/m2.json', JSON.stringify({ ...makeSampleMission({ id: 'm2' }), kmzUrl: '/api/missions/m2/kmz' })],
      ['open&wayline/missions/corrupt.json', '{"id":"corrupt",'],
      ['open&wayline/missions/nullobj.json', 'null'],
    ]);
    const getHits: string[] = [];
    const nsFetch: typeof fetch = async (input, init) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && u.searchParams.get('list-type') === '2') {
        const tok = u.searchParams.get('continuation-token');
        if (!tok) {
          return new Response(
            '<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">' +
            '<s3:IsTruncated attr="1"> true </s3:IsTruncated>' +
            '<s3:NextContinuationToken xml:space="preserve"><![CDATA[tok-2]]></s3:NextContinuationToken>' +
            '<s3:Contents><s3:Key xml:space="preserve">open&amp;wayline/missions/m1.json</s3:Key></s3:Contents>' +
            '<s3:Contents><s3:Key><![CDATA[open&wayline/missions/m2.json]]></s3:Key></s3:Contents>' +
            '<s3:Contents><s3:Key>open&amp;wayline/missions/bad&#x110000;.json</s3:Key></s3:Contents>' +
            '<s3:Contents><s3:Key>open&amp;wayline/missions/corrupt.json</s3:Key></s3:Contents>' +
            '</s3:ListBucketResult>',
            { status: 200 },
          );
        }
        return new Response(
          '<s3:ListBucketResult><s3:IsTruncated>false</s3:IsTruncated>' +
          '<s3:Contents><s3:Key>open&amp;wayline/missions/m1.json</s3:Key></s3:Contents></s3:ListBucketResult>',
          { status: 200 },
        );
      }
      const key = decodeURIComponent(u.pathname.replace(/^\/waylines\//, ''));
      if (method === 'HEAD') return new Response(null, { status: objects.has(key) ? 200 : 404 });
      if (method === 'GET') {
        getHits.push(key);
        const val = objects.get(key);
        return val !== undefined ? new Response(val, { status: 200 }) : new Response('Not Found', { status: 404 });
      }
      if (method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
      return new Response('Method Not Allowed', { status: 405 });
    };
    const s3 = mkS3({ keyPrefix: 'open&wayline/', fetchImpl: nsFetch });
    const listed = await s3.listMissions();
    expect(listed.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
    expect(getHits.filter((k) => k === 'open&wayline/missions/m1.json').length).toBe(1);

    // D8: corrupt & "null" objects return null on getMission, and deleteMission uses HEAD (no GET) to delete them
    expect(await s3.getMission('corrupt')).toBeNull();
    expect(await s3.getMission('nullobj')).toBeNull();
    const beforeGets = getHits.length;
    expect(await s3.deleteMission('corrupt')).toBe(true);
    expect(await s3.deleteMission('nullobj')).toBe(true);
    expect(await s3.deleteMission('corrupt')).toBe(false);
    expect(getHits.length).toBe(beforeGets); // HEAD used, zero GET calls!

    // D7: repeated / missing continuation token aborts immediately
    let loopCalls = 0;
    const loopS3 = mkS3({
      fetchImpl: async () => {
        loopCalls += 1;
        return new Response('<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same-tok</NextContinuationToken></ListBucketResult>', { status: 200 });
      },
    });
    await expect(loopS3.listMissions()).rejects.toThrow(/repeated NextContinuationToken/i);
    expect(loopCalls).toBe(2);

    const missingTokS3 = mkS3({
      fetchImpl: async () => new Response('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>', { status: 200 }),
    });
    await expect(missingTokS3.listMissions()).rejects.toThrow(/missing NextContinuationToken/i);
  });

  it('R2-D1..R2-D3: eliminates ReDoS in S3 XML extraction, filename sanitization, and trailing-slash stripping', async () => {
    // R2-D1: exponential O(2^n) ReDoS in extractXmlTagValues + XML comment handling
    const okRec = JSON.stringify({ ...makeSampleMission({ id: 'ok1' }), kmzUrl: '/api/missions/ok1/kmz' });
    const okHits: string[] = [];
    for (const n of [28, 50_000]) {
      const hostileXml =
        `<ListBucketResult><IsTruncated>false</IsTruncated>` +
        `<!-- <Key>openwayline/missions/commented-out.json</Key> -->` +
        `<Contents><Key>${'a'.repeat(n)}<</Contents>` +
        `<Contents><Key>openwayline/missions/<!--inline-->ok1.json</Key></Contents>` +
        `</ListBucketResult>`;
      const s3 = new S3PresignedStorageAdapter({
        endpoint: 'https://s3.example.com', bucket: 'waylines', region: 'us-east-1',
        accessKeyId: 'k', secretAccessKey: 's',
        fetchImpl: async (input) => {
          const u = new URL(typeof input === 'string' ? input : input.toString());
          if (u.searchParams.get('list-type') === '2') return new Response(hostileXml, { status: 200 });
          const key = decodeURIComponent(u.pathname.replace(/^\/waylines\//, ''));
          okHits.push(key);
          return key === 'openwayline/missions/ok1.json' ? new Response(okRec, { status: 200 }) : new Response('Not Found', { status: 404 });
        },
      });
      const t0 = performance.now();
      const items = await s3.listMissions();
      const elapsed = performance.now() - t0;
      expect(items.map((m) => m.id)).toEqual(['ok1']);
      expect(elapsed).toBeLessThan(100);
    }
    expect(okHits).not.toContain('openwayline/missions/commented-out.json');

    // R2-D2: quadratic O(n^2) ReDoS in cleanFilenameStem / sanitizeDownloadFilename
    const tFn0 = performance.now();
    const sanitized = sanitizeDownloadFilename(`a${'.'.repeat(30_000)}b`);
    const fnElapsed = performance.now() - tFn0;
    expect(sanitized).toBe(`a${'.'.repeat(79)}.kmz`);
    expect(sanitizeDownloadFilename('.'.repeat(30_000))).toBe('wayline.kmz');
    expect(fnElapsed).toBeLessThan(25);

    // R2-D3: quadratic O(n^2) ReDoS in /\/+$/ in server.ts and s3-adapter.ts
    const { baseUrl } = await startTestServer();
    expect((await fetch(`${baseUrl}/api/health///`)).status).toBe(200);
    const longSlashPath = `/a${'/'.repeat(14_000)}b`;
    const tHttp0 = performance.now();
    const rawResp = await rawHttpGet(baseUrl, longSlashPath);
    const httpElapsed = performance.now() - tHttp0;
    expect(rawResp).toContain('HTTP/1.1 404');
    expect(httpElapsed).toBeLessThan(100);

    const absResp = await rawHttpGet(baseUrl, `${baseUrl}${longSlashPath}`);
    expect(absResp).toContain('HTTP/1.1 404');

    const tS30 = performance.now();
    const slashS3 = new S3PresignedStorageAdapter({
      endpoint: `https://s3.example.com/a${'/'.repeat(20_000)}b`,
      bucket: 'waylines', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's',
    });
    const s3Elapsed = performance.now() - tS30;
    expect(s3Elapsed).toBeLessThan(50);
    expect(new URL(slashS3.createPresignedKmzDownloadUrl('m-1')).pathname).toContain('/waylines/openwayline/missions/m-1.kmz');
  });

  it('R2-D4 & R2-D5: blocks surrogate/NUL XML entities, isolates bad S3 keys on list, and enforces D12 id/key-stem parity', async () => {
    const healthy = { ...makeSampleMission({ id: 'healthy-s3-1' }), kmzUrl: '/api/missions/healthy-s3-1/kmz' };
    const { id: _dropId, ...noIdMission } = healthy;
    const healthyNfz = { id: 'nfz-ok-1', name: 'Zone 1', severity: 'prohibited', polygon: boxPoly(120, 30, 0.01), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
    const healthyModel = { id: 'model-ok-1', name: 'Tile 1', assetType: '3dtiles', url: 'https://example.com/tileset.json', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };

    const objects = new Map<string, string>([
      ['openwayline/missions/healthy-s3-1.json', JSON.stringify(healthy)],
      ['openwayline/missions/forged.json', JSON.stringify(healthy)], // stem !== id
      ['openwayline/missions/noid.json', JSON.stringify(noIdMission)], // missing id
      ['openwayline/missions/badid.json', JSON.stringify({ ...healthy, id: 'bad"\r\nid' })], // unsafe id
      ['openwayline/missions/nested/healthy-s3-1.json', JSON.stringify(healthy)], // nested sub-path
      ['openwayline/nfz/nfz-ok-1.json', JSON.stringify(healthyNfz)],
      ['openwayline/nfz/nfz-forged.json', JSON.stringify(healthyNfz)],
      ['openwayline/models/model-ok-1.json', JSON.stringify(healthyModel)],
      ['openwayline/models/model-forged.json', JSON.stringify(healthyModel)],
    ]);

    const s3 = new S3PresignedStorageAdapter({
      endpoint: 'https://s3.example.com', bucket: 'waylines', region: 'us-east-1',
      accessKeyId: 'k', secretAccessKey: 's',
      fetchImpl: async (input) => {
        const u = new URL(typeof input === 'string' ? input : input.toString());
        if (u.searchParams.get('list-type') === '2') {
          const pfx = u.searchParams.get('prefix') ?? '';
          const tok = u.searchParams.get('continuation-token');
          if (pfx === 'openwayline/missions/') {
            if (!tok) {
              return new Response(
                '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&#xD800;2</NextContinuationToken>' +
                '<Contents><Key>openwayline/missions/healthy-s3-1.json</Key></Contents>' +
                '<Contents><Key>openwayline/missions/sur&#xD800;gate.json</Key></Contents>' +
                '<Contents><Key>openwayline/missions/sur&#55296;dec.json</Key></Contents>' +
                '<Contents><Key>openwayline/missions/nul&#0;key.json</Key></Contents>' +
                '<Contents><Key>openwayline/missions/raw\uD800key.json</Key></Contents>' +
                '<Contents><Key>openwayline/missions/boom-500.json</Key></Contents>' +
                '</ListBucketResult>',
                { status: 200 },
              );
            }
            expect(tok).toBe('tok&#xD800;2');
            return new Response(
              '<ListBucketResult><IsTruncated>false</IsTruncated>' +
              '<Contents><Key>openwayline/missions/forged.json</Key></Contents>' +
              '<Contents><Key>openwayline/missions/noid.json</Key></Contents>' +
              '<Contents><Key>openwayline/missions/badid.json</Key></Contents>' +
              '<Contents><Key>openwayline/missions/nested/healthy-s3-1.json</Key></Contents>' +
              '</ListBucketResult>',
              { status: 200 },
            );
          }
          if (pfx === 'openwayline/nfz/') {
            return new Response(
              '<ListBucketResult><IsTruncated>false</IsTruncated>' +
              '<Contents><Key>openwayline/nfz/nfz-ok-1.json</Key></Contents>' +
              '<Contents><Key>openwayline/nfz/nfz-forged.json</Key></Contents>' +
              '<Contents><Key>openwayline/nfz/bad&#xDFFF;.json</Key></Contents>' +
              '<Contents><Key>openwayline/nfz/boom-500.json</Key></Contents>' +
              '</ListBucketResult>',
              { status: 200 },
            );
          }
          return new Response(
            '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            '<Contents><Key>openwayline/models/model-ok-1.json</Key></Contents>' +
            '<Contents><Key>openwayline/models/model-forged.json</Key></Contents>' +
            '<Contents><Key>openwayline/models/bad&#0;.json</Key></Contents>' +
            '<Contents><Key>openwayline/models/boom-500.json</Key></Contents>' +
            '</ListBucketResult>',
            { status: 200 },
          );
        }
        const key = decodeURIComponent(u.pathname.replace(/^\/waylines\//, ''));
        if (key.endsWith('boom-500.json')) return new Response('Internal S3 Error', { status: 500 });
        const val = objects.get(key);
        return val !== undefined ? new Response(val, { status: 200 }) : new Response('Not Found', { status: 404 });
      },
    });

    const handle = createOpenWaylineServer({ storage: s3 });
    const info = await handle.listen(0, '127.0.0.1');
    cleanupTasks.push(() => handle.close());

    // Listing must return 200 with only healthy records (never 500 on surrogate/NUL/bad keys or forged stems)
    const mList = await fetch(`${info.url}/api/missions`);
    expect(mList.status).toBe(200);
    expect(((await mList.json()) as { items: Mission[]; total: number })).toMatchObject({ total: 1 });

    const nfzList = await fetch(`${info.url}/api/nfz`);
    expect(nfzList.status).toBe(200);
    expect(((await nfzList.json()) as { items: Array<{ id: string }>; total: number }).items.map((x) => x.id)).toEqual(['nfz-ok-1']);

    const modList = await fetch(`${info.url}/api/models`);
    expect(modList.status).toBe(200);
    expect(((await modList.json()) as { items: Array<{ id: string }>; total: number }).items.map((x) => x.id)).toEqual(['model-ok-1']);

    // Direct GET & /kmz enforce D12 id/stem parity
    expect((await fetch(`${info.url}/api/missions/healthy-s3-1`)).status).toBe(200);
    expect((await fetch(`${info.url}/api/missions/forged`)).status).toBe(404);
    expect((await fetch(`${info.url}/api/missions/forged/kmz`)).status).toBe(404);
    expect((await fetch(`${info.url}/api/missions/noid`)).status).toBe(404);
    expect((await fetch(`${info.url}/api/missions/noid/kmz`)).status).toBe(404);
    expect((await fetch(`${info.url}/api/missions/badid`)).status).toBe(404);
    expect(await s3.getNoFlyZone('nfz-forged')).toBeNull();
    expect(await s3.getModel('model-forged')).toBeNull();
  });

  it('R2-D6: parses quoted Content-Type params ignoring fake boundary and enforces RFC 2046 delimiter framing over inline boundary text', async () => {
    const { baseUrl } = await startTestServer();
    const kmzBytes = Buffer.from(compileMissionToKmz(makeSampleMission()).kmzBytes);
    const b = 'RealBnd123';

    // Quoted param containing `; boundary=fake` + preamble & text part containing inline `--RealBnd123--`
    const crlfBody = Buffer.concat([
      Buffer.from(
        `Preamble mentioning --${b}-- inline\r\n` +
        `--${b}\r\n` +
        `Content-Disposition: form-data; name="note"\r\n\r\n` +
        `See --${b}-- inline\r\n` +
        `And --${b} inline without newline\r\n` +
        `--${b}-- followed by text on same line\r\n` +
        `--${b}\r\n` +
        `Content-Disposition: form-data; name="tricky; filename=fake.kmz"\r\n\r\n` +
        `NOT-A-KMZ-FILE\r\n` +
        `--${b}  \t\r\n` +
        `Content-Disposition: form-data; name="file"; filename="route.kmz"\r\n` +
        `Content-Type: application/vnd.google-earth.kmz\r\n\r\n`,
        'latin1',
      ),
      kmzBytes,
      Buffer.from(`\r\n--${b}--\r\n`, 'latin1'),
    ]);
    const res = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; foo="x; boundary=fake"; esc="a\\"; boundary=fake2"; boundary=${b}` },
      body: crlfBody,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { valid: boolean }).valid).toBe(true);

    // LF-only multipart framing with transport-padding spaces
    const lfBody = Buffer.concat([
      Buffer.from(
        `--${b} \n` +
        `Content-Disposition: form-data; name="note"\n\n` +
        `See --${b}-- inline\n` +
        `--${b}\n` +
        `Content-Disposition: form-data; name="file"; filename="lf-route.kmz"\n\n`,
        'latin1',
      ),
      kmzBytes,
      Buffer.from(`\n--${b}--`, 'latin1'),
    ]);
    const lfRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary="${b}"` },
      body: lfBody,
    });
    expect(lfRes.status).toBe(200);
    expect(((await lfRes.json()) as { valid: boolean }).valid).toBe(true);

    // Unclosed quoted param before boundary fails cleanly with 400 INVALID_MULTIPART
    const unclosedRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; foo="unclosed; boundary=${b}` },
      body: crlfBody,
    });
    expect(unclosedRes.status).toBe(400);
    expect(((await unclosedRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_MULTIPART');
  });

  it('R3-D1: parses high-part-count CRLF and LF-only multipart payloads in strictly linear O(N) time without O(N^2) header rescans', async () => {
    const { baseUrl } = await startTestServer();
    const b = 'R3D1LinearBoundary';

    // 1. 20,000 empty CRLF parts + 4 MB tail (previously ~4,012ms quadratic scan)
    const crlfParts = Buffer.from(`--${b}\r\n`.repeat(20_000), 'latin1');
    const crlfTail = Buffer.alloc(4 * 1024 * 1024, 0x41);
    const crlfClose = Buffer.from(`\r\n--${b}--\r\n`, 'latin1');
    const crlfBody = Buffer.concat([crlfParts, crlfTail, crlfClose]);

    const tCrlf0 = performance.now();
    const crlfRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${b}` },
      body: crlfBody,
    });
    const crlfElapsed = performance.now() - tCrlf0;
    expect(crlfRes.status).toBe(400);
    expect(((await crlfRes.json()) as { error: { code: string } }).error.code).toBe('MISSING_MULTIPART_FILE');
    expect(crlfElapsed).toBeLessThan(150);

    // 2. 20,000 valid LF-only parts + 2 MB tail (previously ~1,194ms quadratic scan)
    const lfParts = Buffer.from(`--${b}\nContent-Disposition: form-data; name="empty"\n\n\n`.repeat(20_000), 'latin1');
    const lfTail = Buffer.concat([Buffer.from(`--${b}\n`, 'latin1'), Buffer.alloc(2 * 1024 * 1024, 0x42)]);
    const lfClose = Buffer.from(`\n--${b}--\n`, 'latin1');
    const lfBody = Buffer.concat([lfParts, lfTail, lfClose]);

    const tLf0 = performance.now();
    const lfRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${b}` },
      body: lfBody,
    });
    const lfElapsed = performance.now() - tLf0;
    expect(lfRes.status).toBe(400);
    expect(((await lfRes.json()) as { error: { code: string } }).error.code).toBe('MISSING_MULTIPART_FILE');
    expect(lfElapsed).toBeLessThan(150);

    // 3. 20,000 non-empty LF-only parts + 2 MB non-file part + trailing valid KMZ still validates in linear time
    const kmzBytes = Buffer.from(compileMissionToKmz(makeSampleMission()).kmzBytes);
    const lfValidBody = Buffer.concat([
      Buffer.from(`--${b}\nContent-Disposition: form-data; name="meta"\n\nx\n`.repeat(20_000), 'latin1'),
      Buffer.from(`--${b}\nContent-Disposition: form-data; name="blob"\n\n`, 'latin1'),
      Buffer.alloc(2 * 1024 * 1024, 0x43),
      Buffer.from(`\n--${b}\nContent-Disposition: form-data; name="file"; filename="linear.kmz"\n\n`, 'latin1'),
      kmzBytes,
      lfClose,
    ]);
    const tLfValid0 = performance.now();
    const lfValidRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${b}` },
      body: lfValidBody,
    });
    const lfValidElapsed = performance.now() - tLfValid0;
    expect(lfValidRes.status).toBe(200);
    expect(((await lfValidRes.json()) as { valid: boolean }).valid).toBe(true);
    expect(lfValidElapsed).toBeLessThan(150);

    // 4. Adversarial repetitive boundary does not trigger O(N^2) boundary rescanning
    const repBoundary = '-'.repeat(4_000);
    const repBody = Buffer.alloc(200_000, 0x2d);
    const tRep0 = performance.now();
    const repRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${repBoundary}` },
      body: repBody,
    });
    const repElapsed = performance.now() - tRep0;
    expect(repRes.status).toBe(400);
    expect(((await repRes.json()) as { error: { code: string } }).error.code).toBe('MISSING_MULTIPART_FILE');
    expect(repElapsed).toBeLessThan(150);
  });

  it('R4-D1: validates >= 3.4 MB JSON kmzBase64 uploads and 4.6 MB malformed base64 with O(1) stack (no V8 RangeError)', async () => {
    const { baseUrl } = await startTestServer();
    const compiled = compileMissionToKmz(makeSampleMission());
    const buildStoredZip = (files: Array<[string, Buffer]>): Buffer => {
      const entries = files.map(([name, data]) => ({ name: Buffer.from(name, 'utf8'), data, crc: crc32(data) >>> 0, off: 0 }));
      let localBytes = 0, cdBytes = 0;
      for (const e of entries) { e.off = localBytes; localBytes += 30 + e.name.byteLength + e.data.byteLength; cdBytes += 46 + e.name.byteLength; }
      const out = Buffer.alloc(localBytes + cdBytes + 22);
      let p = 0;
      for (const e of entries) {
        out.writeUInt32LE(0x04034b50, p); out.writeUInt16LE(20, p + 4); out.writeUInt16LE(0x0800, p + 6);
        out.writeUInt32LE(0x00210000, p + 10); out.writeUInt32LE(e.crc, p + 14);
        out.writeUInt32LE(e.data.byteLength, p + 18); out.writeUInt32LE(e.data.byteLength, p + 22);
        out.writeUInt16LE(e.name.byteLength, p + 26);
        e.name.copy(out, p + 30); e.data.copy(out, p + 30 + e.name.byteLength);
        p += 30 + e.name.byteLength + e.data.byteLength;
      }
      const cdStart = p;
      for (const e of entries) {
        out.writeUInt32LE(0x02014b50, p); out.writeUInt16LE(20, p + 4); out.writeUInt16LE(20, p + 6);
        out.writeUInt16LE(0x0800, p + 8); out.writeUInt32LE(0x00210000, p + 12); out.writeUInt32LE(e.crc, p + 16);
        out.writeUInt32LE(e.data.byteLength, p + 20); out.writeUInt32LE(e.data.byteLength, p + 24);
        out.writeUInt16LE(e.name.byteLength, p + 28); out.writeUInt32LE(e.off, p + 42);
        e.name.copy(out, p + 46);
        p += 46 + e.name.byteLength;
      }
      out.writeUInt32LE(0x06054b50, p); out.writeUInt16LE(entries.length, p + 8); out.writeUInt16LE(entries.length, p + 10);
      out.writeUInt32LE(cdBytes, p + 12); out.writeUInt32LE(cdStart, p + 16);
      return out;
    };

    const largeKmz = buildStoredZip([
      ['wpmz/template.kml', Buffer.from(compiled.templateKml, 'utf8')],
      ['wpmz/waylines.wpml', Buffer.from(compiled.waylinesWpml, 'utf8')],
      ['wpmz/res/preview.bin', Buffer.alloc(Math.ceil(3.4 * 1024 * 1024), 0x5a)],
    ]);
    expect(largeKmz.byteLength).toBeGreaterThanOrEqual(Math.ceil(3.4 * 1024 * 1024));
    const largeB64 = largeKmz.toString('base64');
    expect(largeB64.length).toBeGreaterThan(4_600_000);

    const okRes = await reqJson(baseUrl, '/api/kmz/validate', { kmzBase64: largeB64 });
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { valid: boolean }).valid).toBe(true);

    const malformedLargePayloads = [
      `${'A'.repeat(4_600_000 - 4)}A===`,
      `${'A'.repeat(2_300_000)}=${'A'.repeat(2_299_999)}`,
      'A'.repeat(4_600_001),
      `${'A'.repeat(4_600_000 - 1)}!`,
    ];
    for (const badB64 of malformedLargePayloads) {
      const badRes = await reqJson(baseUrl, '/api/kmz/validate', { kmzBase64: badB64 });
      expect(badRes.status).toBe(400);
      expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_KMZ_BASE64');
    }

    for (const badShort of ['====', 'A===', 'A=AA', 'ABC']) {
      const res = await reqJson(baseUrl, '/api/kmz/validate', { kmzBase64: badShort });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_KMZ_BASE64');
    }
    for (const validPad of ['AA==', 'AAA=']) {
      const res = await reqJson(baseUrl, '/api/kmz/validate', { kmzBase64: validPad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INVALID_KMZ');
    }
  });
});
