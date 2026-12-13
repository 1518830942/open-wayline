/**
 * Pluggable StorageAdapter abstraction + zero-DB FileStorageAdapter
 * storing atomic JSON records under `.openwayline-data/`.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { GeoPoint3D, Mission, NoFlyZone } from '@open-wayline/core';

export interface MissionRecord extends Mission {
  kmzUrl: string;
}

export interface NoFlyZoneRecord extends NoFlyZone {
  createdAt: string;
  updatedAt: string;
}

export type ModelAssetType = '3dtiles' | 'gltf' | 'glb' | 'geotiff-dem';

export interface ModelAssetRecord {
  id: string;
  name: string;
  assetType: ModelAssetType;
  url: string;
  description?: string;
  format?: string;
  bbox?: [number, number, number, number];
  center?: GeoPoint3D;
  verticalDatum?: 'EGM96' | 'WGS84';
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface StorageAdapter {
  readonly kind: 'file' | 's3';

  listMissions(): Promise<MissionRecord[]>;
  getMission(id: string): Promise<MissionRecord | null>;
  saveMission(mission: MissionRecord): Promise<MissionRecord>;
  deleteMission(id: string): Promise<boolean>;

  listNoFlyZones(): Promise<NoFlyZoneRecord[]>;
  getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null>;
  saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord>;
  deleteNoFlyZone(id: string): Promise<boolean>;

  listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]>;
  getModel(id: string): Promise<ModelAssetRecord | null>;
  saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord>;
  deleteModel(id: string): Promise<boolean>;
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function assertSafeResourceId(id: string): string {
  if (!SAFE_ID_REGEX.test(id)) {
    throw new Error(
      `Invalid resource ID "${id}". Only alphanumeric characters, hyphens, and underscores (1-128 chars) are allowed.`,
    );
  }
  return id;
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await writeFile(tempPath, serialized, 'utf8');
  await rename(tempPath, filePath);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  if (!raw.trim()) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.id !== 'string' || !parsed.id) {
      return null;
    }
    return parsed as T;
  } catch {
    // Isolate truncated or corrupted JSON files so a single bad file cannot take down listings or KMZ compilation
    return null;
  }
}

export class FileStorageAdapter implements StorageAdapter {
  readonly kind = 'file' as const;
  readonly baseDir: string;

  private readonly missionsDir: string;
  private readonly nfzDir: string;
  private readonly modelsDir: string;
  private initPromise: Promise<void> | null = null;

  constructor(baseDir: string = resolve(process.cwd(), '.openwayline-data')) {
    this.baseDir = resolve(baseDir);
    this.missionsDir = join(this.baseDir, 'missions');
    this.nfzDir = join(this.baseDir, 'nfz');
    this.modelsDir = join(this.baseDir, 'models');
  }

  private ensureDirs(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = Promise.all([
        mkdir(this.missionsDir, { recursive: true }),
        mkdir(this.nfzDir, { recursive: true }),
        mkdir(this.modelsDir, { recursive: true }),
      ]).then(() => undefined);
    }
    return this.initPromise;
  }

  private async listCollection<T extends { updatedAt?: string }>(dir: string): Promise<T[]> {
    await this.ensureDirs();
    const entries = await readdir(dir, { withFileTypes: true });
    const items: T[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<T>(join(dir, entry.name));
      if (item) items.push(item);
    }

    return items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  private async getById<T>(dir: string, id: string): Promise<T | null> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return readJsonFile<T>(join(dir, `${id}.json`));
  }

  private async deleteById(dir: string, id: string): Promise<boolean> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    try {
      await rm(join(dir, `${id}.json`));
      return true;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  // ---- Missions ----

  async listMissions(): Promise<MissionRecord[]> {
    return this.listCollection<MissionRecord>(this.missionsDir);
  }

  async getMission(id: string): Promise<MissionRecord | null> {
    return this.getById<MissionRecord>(this.missionsDir, id);
  }

  async saveMission(mission: MissionRecord): Promise<MissionRecord> {
    assertSafeResourceId(mission.id);
    await this.ensureDirs();
    await writeJsonAtomic(join(this.missionsDir, `${mission.id}.json`), mission);
    return mission;
  }

  async deleteMission(id: string): Promise<boolean> {
    return this.deleteById(this.missionsDir, id);
  }

  // ---- No-Fly Zones ----

  async listNoFlyZones(): Promise<NoFlyZoneRecord[]> {
    return this.listCollection<NoFlyZoneRecord>(this.nfzDir);
  }

  async getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> {
    return this.getById<NoFlyZoneRecord>(this.nfzDir, id);
  }

  async saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> {
    assertSafeResourceId(nfz.id);
    await this.ensureDirs();
    await writeJsonAtomic(join(this.nfzDir, `${nfz.id}.json`), nfz);
    return nfz;
  }

  async deleteNoFlyZone(id: string): Promise<boolean> {
    return this.deleteById(this.nfzDir, id);
  }

  // ---- 3D Models / DEM Catalog ----

  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    const all = await this.listCollection<ModelAssetRecord>(this.modelsDir);
    if (!assetType) return all;
    return all.filter((item) => item.assetType === assetType);
  }

  async getModel(id: string): Promise<ModelAssetRecord | null> {
    return this.getById<ModelAssetRecord>(this.modelsDir, id);
  }

  async saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> {
    assertSafeResourceId(model.id);
    await this.ensureDirs();
    await writeJsonAtomic(join(this.modelsDir, `${model.id}.json`), model);
    return model;
  }

  async deleteModel(id: string): Promise<boolean> {
    return this.deleteById(this.modelsDir, id);
  }
}
