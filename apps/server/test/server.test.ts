import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compileMissionToKmz,
  createDefaultMission,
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
});

describe('S3PresignedStorageAdapter', () => {
  it('supports virtual-hosted-style URLs with STS session tokens', () => {
    const adapter = new S3PresignedStorageAdapter({
      endpoint: 'https://s3.ap-southeast-1.amazonaws.com',
      bucket: 'fleet-missions',
      region: 'ap-southeast-1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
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
});
