#!/usr/bin/env node
/** CLI entrypoint for `@open-wayline/server` (`npm run dev:server` / `npm start`). */

import { resolve } from 'node:path';
import { createOpenWaylineServer } from './server.js';
import { S3PresignedStorageAdapter } from './s3-adapter.js';
import { FileStorageAdapter, type StorageAdapter } from './storage.js';

function buildStorageFromEnv(): StorageAdapter {
  const e = process.env;
  if ((e.OPENWAYLINE_STORAGE ?? 'file').toLowerCase() === 's3') {
    const endpoint = e.OPENWAYLINE_S3_ENDPOINT, bucket = e.OPENWAYLINE_S3_BUCKET;
    const accessKeyId = e.OPENWAYLINE_S3_ACCESS_KEY_ID, secretAccessKey = e.OPENWAYLINE_S3_SECRET_ACCESS_KEY;
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('OPENWAYLINE_STORAGE=s3 requires OPENWAYLINE_S3_ENDPOINT, OPENWAYLINE_S3_BUCKET, OPENWAYLINE_S3_ACCESS_KEY_ID, and OPENWAYLINE_S3_SECRET_ACCESS_KEY.');
    }
    return new S3PresignedStorageAdapter({
      endpoint, bucket, accessKeyId, secretAccessKey,
      region: e.OPENWAYLINE_S3_REGION ?? 'us-east-1',
      sessionToken: e.OPENWAYLINE_S3_SESSION_TOKEN,
      forcePathStyle: e.OPENWAYLINE_S3_FORCE_PATH_STYLE !== 'false',
      keyPrefix: e.OPENWAYLINE_S3_PREFIX ?? 'openwayline/',
    });
  }
  return new FileStorageAdapter(e.OPENWAYLINE_DATA_DIR ? resolve(e.OPENWAYLINE_DATA_DIR) : resolve(process.cwd(), '.openwayline-data'));
}

async function main(): Promise<void> {
  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3100;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${process.env.PORT}". Expected an integer between 0 and 65535.`);
  }
  const storage = buildStorageFromEnv();
  const handle = createOpenWaylineServer({ storage, corsOrigin: process.env.OPENWAYLINE_CORS_ORIGIN ?? '*' });
  const info = await handle.listen(port, process.env.HOST?.trim() || undefined);
  console.log(`[open-wayline/server] Listening on ${info.url} (storage: ${storage.kind})`);

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      console.log(`[open-wayline/server] Received ${sig}, shutting down...`);
      void handle.close().then(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error('[open-wayline/server] Fatal startup error:', err);
  process.exit(1);
});
