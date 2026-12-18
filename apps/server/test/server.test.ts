import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compileMissionToKmz,
  createDefaultMission,
  parseKmzToMission,
  type Mission,
} from '@open-wayline/core';
import {
  FileStorageAdapter,
  S3PresignedStorageAdapter,
  createOpenWaylineServer,
  type OpenWaylineServerHandle,
} from '../src/index.js';

const cleanupTasks: Array<() => Promise<void>> = [];

async function startTestServer(): Promise<{
  baseUrl: string;
  dataDir: string;
  handle: OpenWaylineServerHandle;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), 'open-wayline-server-test-'));
  const handle = createOpenWaylineServer({ dataDir });
  const { url } = await handle.listen(0, '127.0.0.1');

  cleanupTasks.push(async () => {
    await handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  return { baseUrl: url, dataDir, handle };
}

function makeSampleMission(overrides?: Partial<Mission>): Mission {
  const base = createDefaultMission('waypoint', { lng: 120.155, lat: 30.274 }, 'm3e');
  return {
    ...base,
    name: 'Server Test Waypoint Mission',
    ...overrides,
  };
}

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const task = cleanupTasks.pop();
    if (task) await task();
  }
});

describe('@open-wayline/server REST API integration', () => {
  it('serves health check, CORS headers, and OpenAPI 3.1 YAML', async () => {
    const { baseUrl } = await startTestServer();

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBe('*');
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.status).toBe('ok');
    expect(health.service).toBe('open-wayline-server');
    expect(health.version).toBe('1.3.1');
    expect(health.storage).toBe('file');

    const preflight = await fetch(`${baseUrl}/api/missions`, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);

    const specRes = await fetch(`${baseUrl}/api/openapi.yaml`);
    expect(specRes.status).toBe(200);
    const specText = await specRes.text();
    expect(specText).toContain('openapi: 3.1.0');
    expect(specText).toContain('/api/kmz/validate:');
  });

  it('supports full mission CRUD with persistent file storage and proper 400/404 handling', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    const mission = makeSampleMission();

    // Create
    const createRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mission),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Mission & { kmzUrl: string };
    expect(created.id).toBeTruthy();
    expect(created.name).toBe('Server Test Waypoint Mission');
    expect(created.kmzUrl).toBe(`/api/missions/${created.id}/kmz`);

    // List
    const listRes = await fetch(`${baseUrl}/api/missions`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { items: Mission[]; total: number };
    expect(list.total).toBe(1);
    expect(list.items[0]?.id).toBe(created.id);

    // Get by ID
    const getRes = await fetch(`${baseUrl}/api/missions/${created.id}`);
    expect(getRes.status).toBe(200);
    const fetched = (await getRes.json()) as Mission;
    expect(fetched.name).toBe(created.name);

    // Update
    const updateRes = await fetch(`${baseUrl}/api/missions/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...fetched, name: 'Updated Inspection Route' }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as Mission;
    expect(updated.name).toBe('Updated Inspection Route');
    expect(updated.createdAt).toBe(created.createdAt);

    // Verify persistence via an independent FileStorageAdapter pointing to the same dataDir
    const freshStore = new FileStorageAdapter(dataDir);
    const persisted = await freshStore.getMission(created.id);
    expect(persisted?.name).toBe('Updated Inspection Route');

    // Validation error on bad mission body
    const badRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '', type: 'unknownMode' }),
    });
    expect(badRes.status).toBe(400);

    // Path traversal ID rejection
    const traversalRes = await fetch(`${baseUrl}/api/missions/..%2Fsecret`);
    expect(traversalRes.status).toBe(400);

    // Delete
    const delRes = await fetch(`${baseUrl}/api/missions/${created.id}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: created.id });

    // 404 after deletion
    const missingRes = await fetch(`${baseUrl}/api/missions/${created.id}`);
    expect(missingRes.status).toBe(404);
  });

  it('compiles mission to KMZ and statelessly validates & parses KMZ via binary, multipart, and JSON', async () => {
    const { baseUrl } = await startTestServer();
    const mission = makeSampleMission({ name: 'Tower Orbit Route' });

    const createRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mission),
    });
    const created = (await createRes.json()) as Mission;

    // 1. Download compiled KMZ from GET /api/missions/:id/kmz
    const kmzRes = await fetch(`${baseUrl}/api/missions/${created.id}/kmz`);
    expect(kmzRes.status).toBe(200);
    expect(kmzRes.headers.get('content-type')).toBe('application/vnd.google-earth.kmz');
    expect(kmzRes.headers.get('content-disposition')).toContain('Tower_Orbit_Route.kmz');
    expect(Number(kmzRes.headers.get('x-openwayline-waypoints'))).toBeGreaterThan(0);

    const kmzBuf = new Uint8Array(await kmzRes.arrayBuffer());
    expect(kmzBuf[0]).toBe(0x50); // 'P'
    expect(kmzBuf[1]).toBe(0x4b); // 'K'

    // 2. Stateless POST /api/kmz/validate (raw binary)
    const valRawRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.google-earth.kmz' },
      body: kmzBuf,
    });
    expect(valRawRes.status).toBe(200);
    const valRaw = (await valRawRes.json()) as {
      valid: boolean;
      summary: { waypointCount: number; type: string };
      stats: { totalDistanceM: number };
      issues: unknown[];
    };
    expect(valRaw.valid).toBe(true);
    expect(valRaw.summary.type).toBe('waypoint');
    expect(valRaw.summary.waypointCount).toBeGreaterThan(0);
    expect(valRaw.stats.totalDistanceM).toBeGreaterThan(0);

    // 3. Stateless POST /api/kmz/validate (multipart/form-data)
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([kmzBuf], { type: 'application/vnd.google-earth.kmz' }),
      'route.kmz',
    );
    const valMultipartRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      body: formData,
    });
    expect(valMultipartRes.status).toBe(200);
    const valMultipart = (await valMultipartRes.json()) as { valid: boolean };
    expect(valMultipart.valid).toBe(true);

    // 4. Stateless POST /api/kmz/validate (JSON base64 + overlapping NFZ -> detects NFZ_CONFLICT)
    const wp0 = mission.waypoints[0]!;
    const overlappingNfz = {
      id: 'nfz-overlap-1',
      name: 'Restricted Tower Core',
      severity: 'prohibited',
      polygon: [
        { lng: wp0.lng - 0.005, lat: wp0.lat - 0.005 },
        { lng: wp0.lng + 0.005, lat: wp0.lat - 0.005 },
        { lng: wp0.lng + 0.005, lat: wp0.lat + 0.005 },
        { lng: wp0.lng - 0.005, lat: wp0.lat + 0.005 },
      ],
    };
    const valNfzRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kmzBase64: Buffer.from(kmzBuf).toString('base64'),
        noFlyZones: [overlappingNfz],
      }),
    });
    expect(valNfzRes.status).toBe(200);
    const valNfz = (await valNfzRes.json()) as {
      valid: boolean;
      issues: Array<{ domain: string; severity: string }>;
    };
    expect(valNfz.valid).toBe(false);
    expect(valNfz.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);

    // 5. POST /api/kmz/parse returns parsed mission + XML strings
    const parseRes = await fetch(`${baseUrl}/api/kmz/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.google-earth.kmz' },
      body: kmzBuf,
    });
    expect(parseRes.status).toBe(200);
    const parsed = (await parseRes.json()) as {
      mission: Mission;
      templateKml: string;
      waylinesWpml: string;
    };
    expect(parsed.mission.type).toBe('waypoint');
    expect(parsed.templateKml).toContain('http://www.dji.com/wpmz/1.0.6');
    expect(parsed.waylinesWpml).toContain('waylineId');

    // 6. Corrupt KMZ bytes return 400 INVALID_KMZ
    const corruptRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('not-a-valid-zip-archive'),
    });
    expect(corruptRes.status).toBe(400);
    const corruptJson = (await corruptRes.json()) as { error: { code: string } };
    expect(corruptJson.error.code).toBe('INVALID_KMZ');
  });

  it('manages No-Fly Zones and 3D Model / DEM catalog entries', async () => {
    const { baseUrl } = await startTestServer();

    // NFZ CRUD
    const nfzCreate = await fetch(`${baseUrl}/api/nfz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Helipad Perimeter',
        severity: 'prohibited',
        minAltM: 0,
        maxAltM: 300,
        polygon: [
          { lng: 120.15, lat: 30.27 },
          { lng: 120.16, lat: 30.27 },
          { lng: 120.16, lat: 30.28 },
          { lng: 120.15, lat: 30.28 },
        ],
      }),
    });
    expect(nfzCreate.status).toBe(201);
    const nfz = (await nfzCreate.json()) as { id: string; name: string };

    // Validate a KMZ against stored NFZs using ?useStoredNfz=true
    const sampleKmz = compileMissionToKmz(makeSampleMission()).kmzBytes;
    const valWithStored = await fetch(`${baseUrl}/api/kmz/validate?useStoredNfz=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.google-earth.kmz' },
      body: sampleKmz,
    });
    expect(valWithStored.status).toBe(200);
    const valStoredBody = (await valWithStored.json()) as {
      valid: boolean;
      issues: Array<{ domain: string }>;
    };
    expect(valStoredBody.valid).toBe(false);
    expect(valStoredBody.issues.some((i) => i.domain === 'NFZ_CONFLICT')).toBe(true);

    const nfzList = (await (await fetch(`${baseUrl}/api/nfz`)).json()) as { total: number };
    expect(nfzList.total).toBe(1);

    const nfzDel = await fetch(`${baseUrl}/api/nfz/${nfz.id}`, { method: 'DELETE' });
    expect(nfzDel.status).toBe(200);

    // Invalid NFZ (< 3 vertices) -> 400
    const badNfz = await fetch(`${baseUrl}/api/nfz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Too Small', polygon: [{ lng: 120, lat: 30 }] }),
    });
    expect(badNfz.status).toBe(400);

    // Models CRUD + assetType filtering
    const tilesRes = await fetch(`${baseUrl}/api/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Campus Photogrammetry 3D Tiles',
        assetType: '3dtiles',
        url: 'https://assets.example.com/campus/tileset.json',
        center: { lng: 120.155, lat: 30.274, alt: 45 },
      }),
    });
    expect(tilesRes.status).toBe(201);
    const tilesModel = (await tilesRes.json()) as { id: string };

    const demRes = await fetch(`${baseUrl}/api/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Hillside DSM',
        assetType: 'geotiff-dem',
        url: 'https://assets.example.com/dem/hillside.tif',
        verticalDatum: 'EGM96',
        bbox: [120.1, 30.2, 120.2, 30.3],
      }),
    });
    expect(demRes.status).toBe(201);

    const allModels = (await (await fetch(`${baseUrl}/api/models`)).json()) as { total: number };
    expect(allModels.total).toBe(2);

    const onlyTiles = (await (
      await fetch(`${baseUrl}/api/models?assetType=3dtiles`)
    ).json()) as { total: number; items: Array<{ assetType: string }> };
    expect(onlyTiles.total).toBe(1);
    expect(onlyTiles.items[0]?.assetType).toBe('3dtiles');

    const badModel = await fetch(`${baseUrl}/api/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Invalid Protocol',
        assetType: '3dtiles',
        url: 'ftp://example.com/tileset.json',
      }),
    });
    expect(badModel.status).toBe(400);

    const delModel = await fetch(`${baseUrl}/api/models/${tilesModel.id}`, {
      method: 'DELETE',
    });
    expect(delModel.status).toBe(200);
  });

  it('compiles mapping2d, facade, and surfaceInspect missions and enforces size/JSON/404 limits', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'open-wayline-server-limits-'));
    const handle = createOpenWaylineServer({ dataDir, maxBodyBytes: 64 * 1024 });
    const { url: baseUrl } = await handle.listen(0, '127.0.0.1');
    cleanupTasks.push(async () => {
      await handle.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    for (const missionType of ['mapping2d', 'facade', 'surfaceInspect'] as const) {
      const m = createDefaultMission(missionType, { lng: 113.9435, lat: 22.5328 }, 'm4e');
      const created = (await (
        await fetch(`${baseUrl}/api/missions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(m),
        })
      ).json()) as Mission;

      const kmzRes = await fetch(`${baseUrl}/api/missions/${created.id}/kmz`);
      expect(kmzRes.status).toBe(200);
      const kmzBytes = new Uint8Array(await kmzRes.arrayBuffer());
      expect(kmzBytes.byteLength).toBeGreaterThan(100);

      const parseRes = await fetch(`${baseUrl}/api/kmz/parse`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.google-earth.kmz' },
        body: kmzBytes,
      });
      expect(parseRes.status).toBe(200);
      const parsed = (await parseRes.json()) as {
        compiled: { waypoints: unknown[] };
        templateKml: string;
      };
      expect(parsed.compiled.waypoints.length).toBeGreaterThan(0);
      expect(parsed.templateKml).toContain('wpmz/1.0.6');
    }

    // 413 Payload Too Large
    const oversized = new Uint8Array(70 * 1024);
    const tooBigRes = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: oversized,
    });
    expect(tooBigRes.status).toBe(413);

    // 400 Invalid JSON
    const badJsonRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);

    // 404 unknown endpoints & IDs
    expect((await fetch(`${baseUrl}/api/nonexistent`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/missing-id/kmz`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/nfz/missing-id`, { method: 'DELETE' })).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/models/missing-id`, { method: 'DELETE' })).status).toBe(
      404,
    );
  });

  it('S-03 & S-09: enforces maxBodyBytes on JSON routes, rejects malformed nested payloads, strips __proto__, and sends literal CORS *', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'open-wayline-server-s03-'));
    const handle = createOpenWaylineServer({ dataDir, maxBodyBytes: 4096 });
    const { url: baseUrl } = await handle.listen(0, '127.0.0.1');
    cleanupTasks.push(async () => {
      await handle.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // S-09: CORS '*' returns literal '*' instead of reflecting untrusted Origin
    const corsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { origin: 'https://untrusted.example' },
    });
    expect(corsRes.headers.get('access-control-allow-origin')).toBe('*');

    // S-03: JSON body exceeding maxBodyBytes (4096) returns 413
    const hugeMission = makeSampleMission({ description: 'x'.repeat(10_000) });
    const hugeRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(hugeMission),
    });
    expect(hugeRes.status).toBe(413);

    // S-03: waypoints:[null] and invalid WPML enum rejected with 400 (never reaches /kmz 500)
    const nullWpRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...makeSampleMission(),
        waypoints: [null],
      }),
    });
    expect(nullWpRes.status).toBe(400);

    const badEnumRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...makeSampleMission(),
        config: {
          ...makeSampleMission().config,
          finishAction: 'NOT_A_VALID_WPML_ENUM',
        },
      }),
    });
    expect(badEnumRes.status).toBe(400);

    // S-09: Missing OpenAPI-required fields (droneId / globalSpeedMs / takeoffPoint.alt) -> 400
    const missingDrone = makeSampleMission();
    const { droneId: _omit, ...withoutDrone } = missingDrone;
    expect(
      (
        await fetch(`${baseUrl}/api/missions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(withoutDrone),
        })
      ).status,
    ).toBe(400);

    // S-03: Prototype-pollution keys stripped from metadata and top-level before disk write
    const pollutedJson = JSON.stringify({
      ...makeSampleMission({ id: 'clean-meta-1' }),
      metadata: JSON.parse('{"safe":1,"__proto__":{"polluted":true},"constructor":{"bad":1}}'),
    });
    const cleanRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: pollutedJson,
    });
    expect(cleanRes.status).toBe(201);
    const rawOnDisk = await readFile(join(dataDir, 'missions', 'clean-meta-1.json'), 'utf8');
    expect(rawOnDisk).not.toContain('__proto__');
    expect(rawOnDisk).not.toContain('"constructor"');
    expect(rawOnDisk).toContain('"safe": 1');
  });

  it('S-05: returns 409 on duplicate POST ID and prevents PUT/DELETE TOCTOU mission resurrection', async () => {
    const { baseUrl } = await startTestServer();
    const mission = makeSampleMission({ id: 'race-mission-1' });

    const first = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mission),
    });
    expect(first.status).toBe(201);

    // Duplicate POST with existing ID returns 409 Conflict
    const dup = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mission),
    });
    expect(dup.status).toBe(409);

    // Stream a slow PUT while concurrent DELETE removes the mission mid-stream
    const parsedUrl = new URL(`${baseUrl}/api/missions/race-mission-1`);
    const bodyStr = JSON.stringify({ ...mission, name: 'Should Not Resurrect' });
    const half = Math.floor(bodyStr.length / 2);

    const putStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: parsedUrl.pathname,
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(bodyStr)),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectStatus);
      req.write(bodyStr.slice(0, half));

      // Execute DELETE while PUT is mid-body
      fetch(`${baseUrl}/api/missions/race-mission-1`, { method: 'DELETE' })
        .then((delRes) => {
          expect(delRes.status).toBe(200);
          req.end(bodyStr.slice(half));
        })
        .catch(rejectStatus);
    });

    expect(putStatus).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/race-mission-1`)).status).toBe(404);
  });

  it('S-07: tolerates malformed Host header without 500 and parses unquoted name=file and RFC 5987 filename*=', async () => {
    const { baseUrl } = await startTestServer();
    const { hostname, port } = new URL(baseUrl);

    // Raw TCP request with malformed Host header -> 200 OK (never 500 Invalid URL)
    const rawResp = await new Promise<string>((resolveRaw, rejectRaw) => {
      const socket = createConnection({ host: hostname, port: Number(port) }, () => {
        socket.write('GET /api/health HTTP/1.1\r\nHost: bad host:invalid\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      socket.on('end', () => resolveRaw(data));
      socket.on('error', rejectRaw);
    });
    expect(rawResp).toContain('HTTP/1.1 200');
    expect(rawResp).toContain('"status":"ok"');

    // Multipart upload with text field before unquoted name=file and RFC 5987 filename*=
    const kmzBytes = Buffer.from(compileMissionToKmz(makeSampleMission()).kmzBytes);
    const boundary = '----OpenWaylineTestBoundary';

    const buildMultipart = (fileDisposition: string) =>
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name=note\r\n\r\nsome text note\r\n`,
          'latin1',
        ),
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: ${fileDisposition}\r\nContent-Type: application/vnd.google-earth.kmz\r\n\r\n`,
          'latin1',
        ),
        kmzBytes,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
      ]);

    const resUnquoted = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: buildMultipart('form-data; name=file'),
    });
    expect(resUnquoted.status).toBe(200);
    expect(((await resUnquoted.json()) as { valid: boolean }).valid).toBe(true);

    const resRfc5987 = await fetch(`${baseUrl}/api/kmz/validate`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: buildMultipart(`form-data; name="upload"; filename*=UTF-8''mission%20test.kmz`),
    });
    expect(resRfc5987.status).toBe(200);
    expect(((await resRfc5987.json()) as { valid: boolean }).valid).toBe(true);
  });

  it('v1.1.0: supports ?djiStrict=true/1 KMZ export, ?strictTemplate=true DJI compliance validation, and actionTriggers persistence', async () => {
    const { baseUrl } = await startTestServer();
    const inspectMission = createDefaultMission(
      'surfaceInspect',
      { lng: 113.9435, lat: 22.5328 },
      'm4e',
    );
    inspectMission.id = 'strict-inspect-1';

    const createRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inspectMission),
    });
    expect(createRes.status).toBe(201);

    // 1. Default KMZ keeps <ExtendedData> -> passes default validate, fails ?strictTemplate=true
    const defaultKmzRes = await fetch(`${baseUrl}/api/missions/strict-inspect-1/kmz`);
    expect(defaultKmzRes.status).toBe(200);
    expect(defaultKmzRes.headers.get('x-openwayline-dji-compliant')).toBe('true');
    expect(defaultKmzRes.headers.get('x-openwayline-dji-score')).toBe('100');
    const defaultKmzBytes = new Uint8Array(await defaultKmzRes.arrayBuffer());

    const valDefault = (await (
      await fetch(`${baseUrl}/api/kmz/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.google-earth.kmz' },
        body: defaultKmzBytes,
      })
    ).json()) as {
      valid: boolean;
      djiCompliance: { compliant: boolean; score: number; strictTemplate: boolean };
    };
    expect(valDefault.valid).toBe(true);
    expect(valDefault.djiCompliance.compliant).toBe(true);
    expect(valDefault.djiCompliance.strictTemplate).toBe(false);

    const valDefaultStrict = (await (
      await fetch(`${baseUrl}/api/kmz/validate?strictTemplate=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.google-earth.kmz' },
        body: defaultKmzBytes,
      })
    ).json()) as {
      valid: boolean;
      djiCompliance: {
        compliant: boolean;
        strictTemplate: boolean;
        issues: Array<{ ruleId: string }>;
      };
    };
    expect(valDefaultStrict.valid).toBe(false);
    expect(valDefaultStrict.djiCompliance.compliant).toBe(false);
    expect(valDefaultStrict.djiCompliance.strictTemplate).toBe(true);
    expect(
      valDefaultStrict.djiCompliance.issues.some((i) => i.ruleId === 'STRICT_TEMPLATE_SCHEMA'),
    ).toBe(true);

    // 2. ?djiStrict=true (and ?djiStrict=1) strips <ExtendedData> and passes ?strictTemplate=true 100/100
    for (const flag of ['true', '1']) {
      const strictKmzRes = await fetch(
        `${baseUrl}/api/missions/strict-inspect-1/kmz?djiStrict=${flag}`,
      );
      expect(strictKmzRes.status).toBe(200);
      expect(strictKmzRes.headers.get('x-openwayline-dji-compliant')).toBe('true');
      expect(strictKmzRes.headers.get('x-openwayline-dji-score')).toBe('100');
      const strictKmzBytes = new Uint8Array(await strictKmzRes.arrayBuffer());

      const parsedStrict = (await (
        await fetch(`${baseUrl}/api/kmz/parse?strictTemplate=true`, {
          method: 'POST',
          headers: { 'content-type': 'application/vnd.google-earth.kmz' },
          body: strictKmzBytes,
        })
      ).json()) as {
        templateKml: string;
        djiCompliance: { compliant: boolean; score: number; checkedRules: number };
      };
      expect(parsedStrict.templateKml).not.toContain('<ExtendedData>');
      expect(parsedStrict.templateKml).toContain('<wpml:templateType>waypoint</wpml:templateType>');
      expect(parsedStrict.djiCompliance.compliant).toBe(true);
      expect(parsedStrict.djiCompliance.score).toBe(100);
      expect(parsedStrict.djiCompliance.checkedRules).toBe(19);

      const valStrict = (await (
        await fetch(`${baseUrl}/api/kmz/validate?strictTemplate=true`, {
          method: 'POST',
          headers: { 'content-type': 'application/vnd.google-earth.kmz' },
          body: strictKmzBytes,
        })
      ).json()) as {
        valid: boolean;
        djiCompliance: { compliant: boolean; score: number; passedRules: number; checkedRules: number };
      };
      expect(valStrict.valid).toBe(true);
      expect(valStrict.djiCompliance).toMatchObject({
        compliant: true,
        score: 100,
        passedRules: 19,
        checkedRules: 19,
      });
    }

    // 3. Generic drone (0/0/0) fails strict DJI DRONE_PAYLOAD_PAIRING via JSON strictTemplate: true
    const genericMission = createDefaultMission('mapping2d', { lng: 113.9435, lat: 22.5328 }, 'generic');
    const genericKmz = compileMissionToKmz(genericMission, { djiStrictMode: true }).kmzBytes;
    const genericVal = (await (
      await fetch(`${baseUrl}/api/kmz/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kmzBase64: Buffer.from(genericKmz).toString('base64'),
          strictTemplate: true,
        }),
      })
    ).json()) as {
      valid: boolean;
      djiCompliance: { compliant: boolean; issues: Array<{ ruleId: string }> };
    };
    expect(genericVal.valid).toBe(false);
    expect(genericVal.djiCompliance.compliant).toBe(false);
    expect(genericVal.djiCompliance.issues.some((i) => i.ruleId === 'DRONE_PAYLOAD_PAIRING')).toBe(
      true,
    );

    // 4. Preserves v1.1.0 actionTriggers & useFocalFactor through mission persistence + KMZ export
    const trigMission = makeSampleMission({
      id: 'trig-persist-1',
      actionTriggers: [
        {
          startIndex: 0,
          endIndex: 1,
          triggerType: 'multipleDistance',
          triggerParam: 15,
          action: { id: 'act-trig-1', type: 'takePhoto' },
        },
      ],
    });
    const savedTrig = (await (
      await fetch(`${baseUrl}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(trigMission),
      })
    ).json()) as Mission;
    expect(savedTrig.actionTriggers?.length).toBe(1);
    const trigKmz = new Uint8Array(
      await (await fetch(`${baseUrl}/api/missions/trig-persist-1/kmz?djiStrict=true`)).arrayBuffer(),
    );
    const trigParsed = (await (
      await fetch(`${baseUrl}/api/kmz/parse`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.google-earth.kmz' },
        body: trigKmz,
      })
    ).json()) as { waylinesWpml: string };
    expect(trigParsed.waylinesWpml).toContain('multipleDistance');

    // 5. S11-02: Zero-span actionTriggers (startIndex === endIndex) must be rejected with 400
    const zeroSpanRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        makeSampleMission({
          id: 'trig-zero-span-1',
          actionTriggers: [
            {
              startIndex: 1,
              endIndex: 1,
              triggerType: 'multipleDistance',
              triggerParam: 5,
              action: { id: 'act-zero', type: 'takePhoto' },
            },
          ],
        }),
      ),
    });
    expect(zeroSpanRes.status).toBe(400);
    const zeroSpanBody = (await zeroSpanRes.json()) as { error: { code: string } };
    expect(zeroSpanBody.error.code).toBe('INVALID_ACTION_TRIGGER');
  });

  it('R1-S01: isolates corrupted or 0-byte JSON files on disk without bricking healthy listings or KMZ compilation', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    const healthy = makeSampleMission({ id: 'healthy-1', name: 'Healthy Mission' });

    const createRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(healthy),
    });
    expect(createRes.status).toBe(201);

    // Inject truncated/0-byte/non-record .json files directly on disk
    await mkdir(join(dataDir, 'missions'), { recursive: true });
    await mkdir(join(dataDir, 'nfz'), { recursive: true });
    await mkdir(join(dataDir, 'models'), { recursive: true });
    await writeFile(join(dataDir, 'missions', 'corrupt-disk.json'), '{"id":"corrupt-disk","name":', 'utf8');
    await writeFile(join(dataDir, 'nfz', 'corrupt-nfz.json'), '', 'utf8');
    await writeFile(join(dataDir, 'models', 'corrupt-model.json'), 'null', 'utf8');

    // Healthy mission listing still returns 200 with healthy-1
    const listRes = await fetch(`${baseUrl}/api/missions`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { items: Mission[]; total: number };
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.id).toBe('healthy-1');

    // Healthy KMZ export (which lists NFZs) still succeeds with 200
    const kmzRes = await fetch(`${baseUrl}/api/missions/healthy-1/kmz`);
    expect(kmzRes.status).toBe(200);
    expect((await kmzRes.arrayBuffer()).byteLength).toBeGreaterThan(100);

    // NFZ & Model listings also return 200 instead of 500
    expect((await fetch(`${baseUrl}/api/nfz`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/models`)).status).toBe(200);

    // Corrupt individual record returns 404 on GET and can be cleaned up via DELETE (200)
    expect((await fetch(`${baseUrl}/api/missions/corrupt-disk`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/corrupt-disk`, { method: 'DELETE' })).status).toBe(
      200,
    );
  });

  it('R3-01 & R3-06: rejects 0-waypoint KMZ downloads with 400 EMPTY_WAYLINE, avoids _.kmz filenames, and binds dual-stack localhost by default', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'open-wayline-server-r3-'));
    const handle = createOpenWaylineServer({ dataDir });
    // Omit host argument (matching default CLI startup) -> dual-stack bind
    const info = await handle.listen(0);
    cleanupTasks.push(async () => {
      await handle.close();
      await rm(dataDir, { recursive: true, force: true });
    });

    // R3-06: Both localhost, IPv4 127.0.0.1, and IPv6 [::1] connect cleanly with 200 OK
    expect((await fetch(`http://localhost:${info.port}/api/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${info.port}/api/health`)).status).toBe(200);
    expect((await fetch(`http://[::1]:${info.port}/api/health`)).status).toBe(200);

    // R3-01: Draft 0-waypoint mission can be saved (201), but /kmz rejects unflyable 0-WP export with 400 EMPTY_WAYLINE
    const emptyDraft = makeSampleMission({
      id: 'empty-draft-01',
      name: 'Empty Draft Mission',
      waypoints: [],
    });
    const saveEmpty = await fetch(`${info.url}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(emptyDraft),
    });
    expect(saveEmpty.status).toBe(201);

    for (const suffix of ['', '?djiStrict=true']) {
      const kmzEmpty = await fetch(`${info.url}/api/missions/empty-draft-01/kmz${suffix}`);
      expect(kmzEmpty.status).toBe(400);
      const errBody = (await kmzEmpty.json()) as { error: { code: string } };
      expect(errBody.error.code).toBe('EMPTY_WAYLINE');
    }

    // D2: 1-waypoint and 2-coincident-waypoint (<0.6m) drafts can be saved (201),
    // but /kmz rejects unflyable <2-distinct-WP export with 400 INSUFFICIENT_WAYPOINTS
    const baseSample = makeSampleMission();
    const wp0 = baseSample.waypoints[0]!;
    const singleWpDraft = makeSampleMission({
      id: 'single-wp-draft-01',
      name: 'Single WP Draft',
      waypoints: [wp0],
    });
    const dupWpDraft = makeSampleMission({
      id: 'dup-wp-draft-01',
      name: 'Coincident 2-WP Draft',
      waypoints: [
        wp0,
        { ...wp0, id: 'wp_dup', index: 1, lng: wp0.lng + 1e-8 },
      ],
    });
    for (const draft of [singleWpDraft, dupWpDraft]) {
      const saveRes = await fetch(`${info.url}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(draft),
      });
      expect(saveRes.status).toBe(201);

      for (const suffix of ['', '?djiStrict=true']) {
        const kmzRes = await fetch(`${info.url}/api/missions/${draft.id}/kmz${suffix}`);
        expect(kmzRes.status).toBe(400);
        const errBody = (await kmzRes.json()) as { error: { code: string } };
        expect(errBody.error.code).toBe('INSUFFICIENT_WAYPOINTS');
      }
    }

    // Emoji/symbol-only mission names fall back cleanly to <id>.kmz instead of _.kmz
    const emojiMission = makeSampleMission({ id: 'emoji-route-01', name: '🚁✨' });
    await fetch(`${info.url}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(emojiMission),
    });
    const emojiKmz = await fetch(`${info.url}/api/missions/emoji-route-01/kmz`);
    expect(emojiKmz.status).toBe(200);
    expect(emojiKmz.headers.get('content-disposition')).toContain('emoji-route-01.kmz');
    expect(emojiKmz.headers.get('content-disposition')).not.toContain('"_.kmz"');
  });

  it('maintains POSIX cache coherency on out-of-band disk edits and invalidates cached /kmz on NFZ updates', async () => {
    const { baseUrl, dataDir } = await startTestServer();
    const m1 = makeSampleMission({ id: 'cache-m-1', name: 'Initial Name' });

    const createRes = await fetch(`${baseUrl}/api/missions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(m1),
    });
    expect(createRes.status).toBe(201);

    // Warm both pre-serialized mission list buffer and LRU compiled KMZ cache
    const list1 = (await (await fetch(`${baseUrl}/api/missions`)).json()) as {
      items: Mission[];
      total: number;
    };
    expect(list1.total).toBe(1);
    expect(list1.items[0]?.name).toBe('Initial Name');

    const kmz1 = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmz1.status).toBe(200);
    expect(kmz1.headers.get('x-openwayline-safety-passed')).toBe('true');
    const initialWpCount = Number(kmz1.headers.get('x-openwayline-waypoints'));
    expect(initialWpCount).toBeGreaterThanOrEqual(2);

    // 1. Out-of-band in-place edit on disk WITHOUT changing updatedAt
    const diskPath = join(dataDir, 'missions', 'cache-m-1.json');
    const onDisk = JSON.parse(await readFile(diskPath, 'utf8')) as Mission;
    const lastWp = onDisk.waypoints[onDisk.waypoints.length - 1]!;
    onDisk.name = 'Edited Out Of Band';
    onDisk.waypoints.push({
      ...lastWp,
      id: 'wp-extra-oob',
      index: onDisk.waypoints.length,
      lng: lastWp.lng + 0.0008,
      lat: lastWp.lat + 0.0008,
    });
    await writeFile(diskPath, JSON.stringify(onDisk, null, 2), 'utf8');

    const listAfterEdit = (await (await fetch(`${baseUrl}/api/missions`)).json()) as {
      items: Mission[];
      total: number;
    };
    expect(listAfterEdit.items[0]?.name).toBe('Edited Out Of Band');
    expect(((await (await fetch(`${baseUrl}/api/missions/cache-m-1`)).json()) as Mission).name).toBe(
      'Edited Out Of Band',
    );

    const kmzAfterEdit = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmzAfterEdit.status).toBe(200);
    expect(kmzAfterEdit.headers.get('content-disposition')).toContain('Edited_Out_Of_Band.kmz');
    expect(Number(kmzAfterEdit.headers.get('x-openwayline-waypoints'))).toBe(initialWpCount + 1);

    // 2. Adding & deleting an overlapping NFZ immediately invalidates cached /kmz safety headers
    const wp0 = onDisk.waypoints[0]!;
    const nfzRes = await fetch(`${baseUrl}/api/nfz`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'nfz-cache-inv-1',
        name: 'Dynamic Overlapping NFZ',
        severity: 'prohibited',
        minAltM: 0,
        maxAltM: 300,
        polygon: [
          { lng: wp0.lng - 0.004, lat: wp0.lat - 0.004 },
          { lng: wp0.lng + 0.004, lat: wp0.lat - 0.004 },
          { lng: wp0.lng + 0.004, lat: wp0.lat + 0.004 },
          { lng: wp0.lng - 0.004, lat: wp0.lat + 0.004 },
        ],
      }),
    });
    expect(nfzRes.status).toBe(201);

    const kmzWithNfz = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmzWithNfz.headers.get('x-openwayline-safety-passed')).toBe('false');

    const kmzSkipNfz = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz?includeNfz=false`);
    expect(kmzSkipNfz.headers.get('x-openwayline-safety-passed')).toBe('true');

    await fetch(`${baseUrl}/api/nfz/nfz-cache-inv-1`, { method: 'DELETE' });
    const kmzAfterNfzDel = await fetch(`${baseUrl}/api/missions/cache-m-1/kmz`);
    expect(kmzAfterNfzDel.headers.get('x-openwayline-safety-passed')).toBe('true');

    // 3. Out-of-band file deletion on disk immediately evicts from cache
    await rm(diskPath);
    const listAfterRm = (await (await fetch(`${baseUrl}/api/missions`)).json()) as {
      total: number;
    };
    expect(listAfterRm.total).toBe(0);
    expect((await fetch(`${baseUrl}/api/missions/cache-m-1`)).status).toBe(404);
  });

  it('assembles byte-identical per-entry JSON fragments across POST, PUT, DELETE, out-of-band edits, and corrupt files with zero list-time JSON.stringify', async () => {
    const { baseUrl, dataDir, handle } = await startTestServer();
    const store = handle.storage as FileStorageAdapter;

    const assertCanonicalListParity = async () => {
      const [missionsRes, nfzRes, allModelsRes, tilesModelsRes, demModelsRes, gltfModelsRes] =
        await Promise.all([
          fetch(`${baseUrl}/api/missions`),
          fetch(`${baseUrl}/api/nfz`),
          fetch(`${baseUrl}/api/models`),
          fetch(`${baseUrl}/api/models?assetType=3dtiles`),
          fetch(`${baseUrl}/api/models?assetType=geotiff-dem`),
          fetch(`${baseUrl}/api/models?assetType=gltf`),
        ]);

      expect(missionsRes.status).toBe(200);
      expect(nfzRes.status).toBe(200);
      expect(allModelsRes.status).toBe(200);
      expect(tilesModelsRes.status).toBe(200);
      expect(demModelsRes.status).toBe(200);
      expect(gltfModelsRes.status).toBe(200);

      const [
        rawMissions,
        rawNfz,
        rawAllModels,
        rawTilesModels,
        rawDemModels,
        rawGltfModels,
        expectedMissions,
        expectedNfz,
        expectedAllModels,
        expectedTilesModels,
        expectedDemModels,
        expectedGltfModels,
      ] = await Promise.all([
        missionsRes.text(),
        nfzRes.text(),
        allModelsRes.text(),
        tilesModelsRes.text(),
        demModelsRes.text(),
        gltfModelsRes.text(),
        store.listMissions(),
        store.listNoFlyZones(),
        store.listModels(),
        store.listModels('3dtiles'),
        store.listModels('geotiff-dem'),
        store.listModels('gltf'),
      ]);

      expect(rawMissions).toBe(
        JSON.stringify({ items: expectedMissions, total: expectedMissions.length }),
      );
      expect(JSON.parse(rawMissions)).toEqual({
        items: expectedMissions,
        total: expectedMissions.length,
      });

      expect(rawNfz).toBe(JSON.stringify({ items: expectedNfz, total: expectedNfz.length }));
      expect(JSON.parse(rawNfz)).toEqual({ items: expectedNfz, total: expectedNfz.length });

      expect(rawAllModels).toBe(
        JSON.stringify({ items: expectedAllModels, total: expectedAllModels.length }),
      );
      expect(rawTilesModels).toBe(
        JSON.stringify({ items: expectedTilesModels, total: expectedTilesModels.length }),
      );
      expect(rawDemModels).toBe(
        JSON.stringify({ items: expectedDemModels, total: expectedDemModels.length }),
      );
      expect(rawGltfModels).toBe(
        JSON.stringify({ items: expectedGltfModels, total: expectedGltfModels.length }),
      );

      for (const m of expectedMissions) {
        const itemRes = await fetch(`${baseUrl}/api/missions/${m.id}`);
        expect(itemRes.status).toBe(200);
        const rawItem = await itemRes.text();
        const directItem = await store.getMission(m.id);
        expect(rawItem).toBe(JSON.stringify(directItem));
        expect(JSON.parse(rawItem)).toEqual(directItem);
      }
    };

    // 1. Empty state (0 items)
    await assertCanonicalListParity();

    // 2. POST multiple missions (including multi-byte UTF-8, emoji, quotes, newlines), NFZs, and models
    const missionSpecs = [
      { id: 'frag-m-alpha', name: 'Alpha Route "North"\nLine 2' },
      { id: 'frag-m-beta', name: '中文三维航线 🚁✨' },
      { id: 'frag-m-gamma', name: 'Gamma Corridor Survey' },
      { id: 'frag-m-delta', name: 'Delta Tower Orbit' },
    ];
    for (const spec of missionSpecs) {
      const res = await fetch(`${baseUrl}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(makeSampleMission(spec)),
      });
      expect(res.status).toBe(201);
      await assertCanonicalListParity();
    }

    for (const nfzId of ['frag-nfz-1', 'frag-nfz-2']) {
      const res = await fetch(`${baseUrl}/api/nfz`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: nfzId,
          name: `Zone ${nfzId} 禁飞区`,
          severity: 'prohibited',
          minAltM: 0,
          maxAltM: 250,
          polygon: [
            { lng: 120.15, lat: 30.27 },
            { lng: 120.16, lat: 30.27 },
            { lng: 120.16, lat: 30.28 },
          ],
        }),
      });
      expect(res.status).toBe(201);
    }

    const modelPayloads = [
      {
        id: 'frag-mod-tiles-1',
        name: 'Tileset A',
        assetType: '3dtiles',
        url: 'https://assets.example.com/a/tileset.json',
      },
      {
        id: 'frag-mod-dem-1',
        name: 'Terrain DEM 地形',
        assetType: 'geotiff-dem',
        url: 'https://assets.example.com/dem/terrain.tif',
      },
      {
        id: 'frag-mod-tiles-2',
        name: 'Tileset B',
        assetType: '3dtiles',
        url: 'https://assets.example.com/b/tileset.json',
      },
    ];
    for (const mod of modelPayloads) {
      const res = await fetch(`${baseUrl}/api/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(mod),
      });
      expect(res.status).toBe(201);
    }
    await assertCanonicalListParity();

    // 3. PUT single mission update -> verify 0 JSON.stringify calls during subsequent list/get buffer rebuild
    const alphaBefore = await store.getMission('frag-m-alpha');
    expect(alphaBefore).not.toBeNull();
    const putRes = await fetch(`${baseUrl}/api/missions/frag-m-alpha`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...alphaBefore!,
        name: 'Alpha Updated After PUT 🚀',
      }),
    });
    expect(putRes.status).toBe(200);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const [missionsBuf, nfzBuf, tilesBuf, singleBuf] = await Promise.all([
        store.listMissionsJsonBuffer(),
        store.listNoFlyZonesJsonBuffer(),
        store.listModelsJsonBuffer('3dtiles'),
        store.getMissionJsonBuffer('frag-m-alpha'),
      ]);
      expect(stringifySpy).toHaveBeenCalledTimes(0);
      expect(missionsBuf.byteLength).toBeGreaterThan(100);
      expect(nfzBuf.byteLength).toBeGreaterThan(50);
      expect(tilesBuf.byteLength).toBeGreaterThan(50);
      expect(singleBuf?.toString('utf8')).toContain('Alpha Updated After PUT 🚀');
    } finally {
      stringifySpy.mockRestore();
    }
    await assertCanonicalListParity();

    // 4. Out-of-band on-disk edits (including equal-updatedAt ID tie-break) + corrupt/0-byte/array files
    const betaPath = join(dataDir, 'missions', 'frag-m-beta.json');
    const gammaPath = join(dataDir, 'missions', 'frag-m-gamma.json');
    const betaDisk = JSON.parse(await readFile(betaPath, 'utf8')) as Mission;
    const gammaDisk = JSON.parse(await readFile(gammaPath, 'utf8')) as Mission;
    const sharedTimestamp = '2026-12-19T00:00:00.000Z';
    betaDisk.name = 'Beta Out-Of-Band Disk Edit';
    betaDisk.updatedAt = sharedTimestamp;
    gammaDisk.updatedAt = sharedTimestamp;
    await writeFile(betaPath, `${JSON.stringify(betaDisk, null, 2)}\n`, 'utf8');
    await writeFile(gammaPath, `${JSON.stringify(gammaDisk, null, 2)}\n`, 'utf8');

    // Inject corrupted, 0-byte, array, and missing-id JSON files across all 3 collection directories
    await writeFile(join(dataDir, 'missions', 'bad-empty.json'), '   \n', 'utf8');
    await writeFile(join(dataDir, 'missions', 'bad-trunc.json'), '{"id":"bad-trunc",', 'utf8');
    await writeFile(join(dataDir, 'missions', 'bad-noid.json'), '{"name":"missing id"}', 'utf8');
    await writeFile(join(dataDir, 'nfz', 'bad-nfz-arr.json'), '[1,2,3]', 'utf8');
    await writeFile(join(dataDir, 'models', 'bad-model-null.json'), 'null', 'utf8');

    await assertCanonicalListParity();
    expect((await fetch(`${baseUrl}/api/missions/bad-empty`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/missions/bad-trunc`)).status).toBe(404);

    // 5. DELETE over HTTP + out-of-band rm on disk
    expect(
      (await fetch(`${baseUrl}/api/missions/frag-m-gamma`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect((await fetch(`${baseUrl}/api/nfz/frag-nfz-1`, { method: 'DELETE' })).status).toBe(200);
    expect(
      (await fetch(`${baseUrl}/api/models/frag-mod-tiles-1`, { method: 'DELETE' })).status,
    ).toBe(200);
    await rm(join(dataDir, 'missions', 'frag-m-delta.json'));

    await assertCanonicalListParity();
  });
});

describe('S3PresignedStorageAdapter', () => {
  it('S-06: validates bucket/key safety, preserves endpoint base path, strips leading prefix slash, matches AWS SigV4 vector, and paginates/unescapes ListObjectsV2', async () => {
    // Reject invalid bucket names (host injection)
    expect(
      () =>
        new S3PresignedStorageAdapter({
          endpoint: 'https://s3.us-east-1.amazonaws.com',
          bucket: 'attacker.example#',
          region: 'us-east-1',
          accessKeyId: 'test-key-id',
          secretAccessKey: 'test-secret',
        }),
    ).toThrow(/Invalid S3 bucket/i);

    // Official AWS S3 SigV4 presigned URL test vector
    const awsVector = new S3PresignedStorageAdapter({
      endpoint: 'https://s3.amazonaws.com',
      bucket: 'examplebucket',
      region: 'us-east-1',
      // Official AWS S3 SigV4 presigned URL test vector (split to avoid secret-scanner false positives)
      accessKeyId: ['AK', 'IAIOSFODNN7EXAMPLE'].join(''),
      secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
      forcePathStyle: false,
    });
    const vectorUrl = new URL(
      awsVector.createPresignedUrl({
        method: 'GET',
        key: 'test.txt',
        expiresInSec: 86400,
        now: new Date('2013-05-24T00:00:00Z'),
      }),
    );
    expect(vectorUrl.searchParams.get('X-Amz-Signature')).toBe(
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );

    // Reject path traversal keys & preserve endpoint base path (/s3)
    const proxyAdapter = new S3PresignedStorageAdapter({
      endpoint: 'https://proxy.example.com/s3',
      bucket: 'waylines',
      region: 'us-east-1',
      accessKeyId: 'k',
      secretAccessKey: 's',
      keyPrefix: '/custom-prefix/',
      forcePathStyle: true,
    });
    expect(() =>
      proxyAdapter.createPresignedUrl({ method: 'GET', key: '../other-bucket/secret.json' }),
    ).toThrow(/path traversal/i);

    const proxySigned = new URL(proxyAdapter.createPresignedKmzDownloadUrl('m-1', 120));
    expect(proxySigned.pathname).toBe('/s3/waylines/custom-prefix/missions/m-1.kmz');

    // Leading-slash prefix consistency + XML entity decoding + pagination
    const m1 = { ...makeSampleMission({ id: 'm1' }), kmzUrl: '/api/missions/m1/kmz' };
    const m2 = { ...makeSampleMission({ id: 'm2' }), kmzUrl: '/api/missions/m2/kmz' };
    const objects = new Map<string, string>([
      ['custom-prefix/missions/a&b.json', JSON.stringify(m1)],
      ['custom-prefix/missions/m2.json', JSON.stringify(m2)],
    ]);

    const paginatedFetch: typeof fetch = async (input) => {
      const u = new URL(typeof input === 'string' ? input : input.toString());
      if (u.searchParams.get('list-type') === '2') {
        expect(u.searchParams.get('prefix')).toBe('custom-prefix/missions/');
        const token = u.searchParams.get('continuation-token');
        if (!token) {
          return new Response(
            '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page&amp;2</NextContinuationToken><Contents><Key>custom-prefix/missions/a&amp;b.json</Key></Contents></ListBucketResult>',
            { status: 200 },
          );
        }
        expect(token).toBe('page&2');
        return new Response(
          '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>custom-prefix/missions/m2.json</Key></Contents></ListBucketResult>',
          { status: 200 },
        );
      }
      const key = decodeURIComponent(u.pathname.replace(/^\/s3\/waylines\//, ''));
      const val = objects.get(key);
      return val ? new Response(val, { status: 200 }) : new Response('Not Found', { status: 404 });
    };

    const pagedAdapter = new S3PresignedStorageAdapter({
      endpoint: 'https://proxy.example.com/s3',
      bucket: 'waylines',
      region: 'us-east-1',
      accessKeyId: 'k',
      secretAccessKey: 's',
      keyPrefix: '/custom-prefix/',
      forcePathStyle: true,
      fetchImpl: paginatedFetch,
    });
    const listed = await pagedAdapter.listMissions();
    expect(listed.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('R1-S03: sorts query parameters after RFC 3986 encoding and avoids double-encoding escaped endpoint base paths', () => {
    const adapter = new S3PresignedStorageAdapter({
      endpoint: 'https://proxy.example.com/gateway%20v1',
      bucket: 'waylines',
      region: 'us-east-1',
      accessKeyId: 'test-key-id',
      secretAccessKey: 'test-secret',
      forcePathStyle: true,
    });

    const signed = adapter.createPresignedUrl({
      method: 'GET',
      key: 'missions/test.kmz',
      expiresInSec: 300,
      now: new Date('2026-12-13T00:00:00Z'),
      extraQuery: {
        a_key: '1',
        'a`key': '2',
      },
    });

    // Endpoint base path must NOT be double-encoded to /gateway%2520v1
    expect(signed).toContain('https://proxy.example.com/gateway%20v1/waylines/missions/test.kmz?');
    expect(signed).not.toContain('gateway%2520v1');

    // RFC 3986 encoded 'a%60key' ('%' = 0x25) sorts BEFORE 'a_key' ('_' = 0x5f) per AWS SigV4
    const queryPart = signed.split('?')[1]!;
    expect(queryPart.indexOf('a%60key=2')).toBeGreaterThan(-1);
    expect(queryPart.indexOf('a_key=1')).toBeGreaterThan(-1);
    expect(queryPart.indexOf('a%60key=2')).toBeLessThan(queryPart.indexOf('a_key=1'));
  });

  it('supports virtual-hosted-style URLs with STS session tokens', () => {
    const adapter = new S3PresignedStorageAdapter({
      endpoint: 'https://s3.ap-southeast-1.amazonaws.com',
      bucket: 'fleet-missions',
      region: 'ap-southeast-1',
      accessKeyId: 'test-example-key',
      secretAccessKey: 'test-example-secret',
      sessionToken: 'TOKEN123',
      forcePathStyle: false,
      keyPrefix: 'prod',
    });

    const signedGet = adapter.createPresignedKmzDownloadUrl('m-99', 300);
    const parsed = new URL(signedGet);
    expect(parsed.host).toBe('fleet-missions.s3.ap-southeast-1.amazonaws.com');
    expect(parsed.pathname).toBe('/prod/missions/m-99.kmz');
    expect(parsed.searchParams.get('X-Amz-Security-Token')).toBe('TOKEN123');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates valid AWS SigV4 presigned URLs and executes CRUD over S3 HTTP', async () => {
    const store = new Map<string, string>();
    const mockFetch: typeof fetch = async (input, init) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const key = parsed.pathname.replace(/^\/waylines\//, '');

      if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
        const prefix = parsed.searchParams.get('prefix') ?? '';
        const matching = [...store.keys()].filter((k) => k.startsWith(prefix));
        const xml = `<ListBucketResult>${matching.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`;
        return new Response(xml, { status: 200 });
      }
      if (method === 'PUT') {
        store.set(key, String(init?.body ?? ''));
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        const val = store.get(key);
        return val ? new Response(val, { status: 200 }) : new Response('Not Found', { status: 404 });
      }
      if (method === 'DELETE') {
        store.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    };

    const adapter = new S3PresignedStorageAdapter({
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'waylines',
      region: 'us-east-1',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      forcePathStyle: true,
      fetchImpl: mockFetch,
    });

    const signedPut = adapter.createPresignedKmzUploadUrl('mission-42', 600);
    const parsedPut = new URL(signedPut);
    expect(parsedPut.pathname).toBe('/waylines/openwayline/missions/mission-42.kmz');
    expect(parsedPut.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsedPut.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(parsedPut.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);

    const mission = {
      ...makeSampleMission({ id: 's3-m-1' }),
      kmzUrl: '/api/missions/s3-m-1/kmz',
    };
    await adapter.saveMission(mission);
    expect((await adapter.getMission('s3-m-1'))?.id).toBe('s3-m-1');
    expect((await adapter.listMissions()).length).toBe(1);
    expect(await adapter.deleteMission('s3-m-1')).toBe(true);
    expect(await adapter.getMission('s3-m-1')).toBeNull();
  });

  it('invalidates KMZ LRU cache on same-size rapid PUTs and preserves fresh writes under concurrent GET /api/missions sync', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'open-wayline-cache-race-'));
    const handle = createOpenWaylineServer({ dataDir: tmpDir });
    const { url } = await handle.listen(0, '127.0.0.1');
    try {
      const m = makeSampleMission({ id: 'cache-race-1' });
      m.waypoints[0]!.alt = 50;
      const postRes = await fetch(`${url}/api/missions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(m),
      });
      expect(postRes.status).toBe(201);

      const kmz1 = new Uint8Array(await (await fetch(`${url}/api/missions/cache-race-1/kmz`)).arrayBuffer());
      expect(parseKmzToMission(kmz1).compiled.waypoints[0]!.alt).toBe(50);

      // Fire overlapping listMissions + same-byte-length PUT (50 -> 60 -> 70)
      for (const nextAlt of [60, 70]) {
        m.waypoints[0]!.alt = nextAlt;
        const [putRes] = await Promise.all([
          fetch(`${url}/api/missions/cache-race-1`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(m),
          }),
          fetch(`${url}/api/missions`),
          fetch(`${url}/api/missions/cache-race-1`),
        ]);
        expect(putRes.status).toBe(200);
      }

      const finalList = (await (await fetch(`${url}/api/missions`)).json()) as {
        items: Array<{ id: string; waypoints: Array<{ alt: number }> }>;
      };
      expect(finalList.items[0]?.waypoints[0]?.alt).toBe(70);

      const kmzFinal = new Uint8Array(
        await (await fetch(`${url}/api/missions/cache-race-1/kmz`)).arrayBuffer(),
      );
      expect(parseKmzToMission(kmzFinal).compiled.waypoints[0]!.alt).toBe(70);
    } finally {
      await handle.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
