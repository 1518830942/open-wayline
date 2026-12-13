#!/usr/bin/env node
/**
 * CLI entrypoint for `@open-wayline/server` (`npm run dev:server` / `npm start`).
 */

import { resolve } from 'node:path';
import { createOpenWaylineServer } from './server.js';
import { S3PresignedStorageAdapter } from './s3-adapter.js';
import { FileStorageAdapter, type StorageAdapter } from './storage.js';

function buildStorageFromEnv(): StorageAdapter {
  const mode = (process.env.OPENWAYLINE_STORAGE ?? 'file').toLowerCase();
  if (mode === 's3') {
    const endpoint = process.env.OPENWAYLINE_S3_ENDPOINT;
    const bucket = process.env.OPENWAYLINE_S3_BUCKET;
    const region = process.env.OPENWAYLINE_S3_REGION ?? 'us-east-1';
    const accessKeyId = process.env.OPENWAYLINE_S3_ACCESS_KEY_ID;
    const secretAccessKey = process.env.OPENWAYLINE_S3_SECRET_ACCESS_KEY;

    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        'OPENWAYLINE_STORAGE=s3 requires OPENWAYLINE_S3_ENDPOINT, OPENWAYLINE_S3_BUCKET, OPENWAYLINE_S3_ACCESS_KEY_ID, and OPENWAYLINE_S3_SECRET_ACCESS_KEY.',
      );
    }

    return new S3PresignedStorageAdapter({
      endpoint,
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      sessionToken: process.env.OPENWAYLINE_S3_SESSION_TOKEN,
      forcePathStyle: process.env.OPENWAYLINE_S3_FORCE_PATH_STYLE !== 'false',
      keyPrefix: process.env.OPENWAYLINE_S3_PREFIX ?? 'openwayline/',
    });
  }

  const dataDir = process.env.OPENWAYLINE_DATA_DIR
    ? resolve(process.env.OPENWAYLINE_DATA_DIR)
    : resolve(process.cwd(), '.openwayline-data');
  return new FileStorageAdapter(dataDir);
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3100);
  const host = process.env.HOST?.trim() || undefined;
  const corsOrigin = process.env.OPENWAYLINE_CORS_ORIGIN ?? '*';
  const storage = buildStorageFromEnv();

  const handle = createOpenWaylineServer({
    storage,
    corsOrigin,
  });

  const info = await handle.listen(port, host);
  console.log(
    `[open-wayline/server] Listening on ${info.url} (storage: ${storage.kind})`,
  );

  const shutdown = async (signal: string) => {
    console.log(`[open-wayline/server] Received ${signal}, shutting down...`);
    await handle.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[open-wayline/server] Fatal startup error:', err);
  process.exit(1);
});
