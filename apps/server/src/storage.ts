/**
 * Pluggable StorageAdapter abstraction + zero-DB FileStorageAdapter
 * storing atomic JSON records under `.openwayline-data/` with a POSIX-coherent
 * write-through in-memory index and pre-serialized UTF-8 listing buffers.
 */

import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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

  /** Optional fast-path returning a pre-serialized UTF-8 JSON buffer for `{ items, total }` */
  listMissionsJsonBuffer?(): Promise<Buffer>;
  /** Optional fast-path returning a pre-serialized UTF-8 JSON buffer for a single mission record */
  getMissionJsonBuffer?(id: string): Promise<Buffer | null>;
  /** Optional fast-path returning a pre-serialized UTF-8 JSON buffer for `{ items, total }` */
  listNoFlyZonesJsonBuffer?(): Promise<Buffer>;
  /** Optional fast-path returning a pre-serialized UTF-8 JSON buffer for `{ items, total }` */
  listModelsJsonBuffer?(assetType?: ModelAssetType): Promise<Buffer>;
  /** Optional fast-path returning both the current NFZ list and a monotonic revision token */
  listNoFlyZonesWithRevision?(): Promise<{ items: NoFlyZoneRecord[]; revision: number }>;
  /** Optional fingerprint token for an individual mission record (detects out-of-band edits) */
  getMissionCacheToken?(mission: MissionRecord): string;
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

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'ENOENT'
  );
}

async function statBigIntOrNull(filePath: string): Promise<BigIntStats | null> {
  try {
    return await stat(filePath, { bigint: true });
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) {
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

interface CachedEntry<T> {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  token: string;
  /** Null when the file on disk is corrupt/empty (`R1-S01`), avoiding repeated failed parses */
  item: T | null;
  /** Canonical compact `JSON.stringify(item)` fragment (null when `item` is null) */
  jsonText: string | null;
  /** Pre-encoded UTF-8 buffer of `jsonText` for zero-transcode list & single-record responses */
  jsonBuffer: Buffer | null;
}

interface ValidCachedEntry<T> extends CachedEntry<T> {
  item: T;
  jsonText: string;
  jsonBuffer: Buffer;
}

const LIST_JSON_PREFIX = Buffer.from('{"items":[', 'utf8');
const LIST_JSON_MIDDLE = Buffer.from('],"total":', 'utf8');
const LIST_JSON_EMPTY = Buffer.from('{"items":[],"total":0}', 'utf8');

function createCachedEntry<T>(
  st: BigIntStats,
  token: string,
  item: T | null,
  precomputedJsonText?: string,
): CachedEntry<T> {
  if (item === null) {
    return {
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      token,
      item: null,
      jsonText: null,
      jsonBuffer: null,
    };
  }
  const jsonText = precomputedJsonText ?? JSON.stringify(item);
  return {
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    token,
    item,
    jsonText,
    jsonBuffer: Buffer.from(jsonText, 'utf8'),
  };
}

function assembleListJsonBuffer(fragments: readonly Buffer[]): Buffer {
  const count = fragments.length;
  if (count === 0) {
    return LIST_JSON_EMPTY;
  }

  const tailText = `${count}}`;
  const tailLen = tailText.length;
  let totalBytes =
    LIST_JSON_PREFIX.byteLength + LIST_JSON_MIDDLE.byteLength + tailLen + (count - 1);

  for (let i = 0; i < count; i++) {
    totalBytes += fragments[i]!.byteLength;
  }

  const out = Buffer.allocUnsafe(totalBytes);
  let offset = 0;

  out.set(LIST_JSON_PREFIX, offset);
  offset += LIST_JSON_PREFIX.byteLength;

  for (let i = 0; i < count; i++) {
    if (i > 0) {
      out[offset] = 0x2c; // ','
      offset += 1;
    }
    const frag = fragments[i]!;
    out.set(frag, offset);
    offset += frag.byteLength;
  }

  out.set(LIST_JSON_MIDDLE, offset);
  offset += LIST_JSON_MIDDLE.byteLength;

  out.write(tailText, offset, tailLen, 'ascii');

  return out;
}

function makeStatToken(st: BigIntStats): string {
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function matchesStat<T>(entry: CachedEntry<T>, st: BigIntStats): boolean {
  return (
    entry.ino === st.ino &&
    entry.size === st.size &&
    entry.mtimeNs === st.mtimeNs &&
    entry.ctimeNs === st.ctimeNs
  );
}

function compareUpdatedAtDesc<T extends { updatedAt?: string; id?: string }>(a: T, b: T): number {
  const au = a.updatedAt ?? '';
  const bu = b.updatedAt ?? '';
  if (bu > au) return 1;
  if (bu < au) return -1;
  const aid = a.id ?? '';
  const bid = b.id ?? '';
  return aid < bid ? -1 : aid > bid ? 1 : 0;
}

function compareEntriesUpdatedAtDesc<T extends { updatedAt?: string; id?: string }>(
  a: ValidCachedEntry<T>,
  b: ValidCachedEntry<T>,
): number {
  return compareUpdatedAtDesc(a.item, b.item);
}

/**
 * Per-directory coherent write-through cache.
 *
 * Uses nanosecond + inode `stat` checks (`ino`, `size`, `mtimeNs`, `ctimeNs`) with
 * single-flight coalescing so unchanged `.json` files are never re-read or re-parsed,
 * while out-of-band disk additions, deletions, or in-place corruptions (`R1-S01`) are
 * detected immediately with zero stale window.
 */
class CoherentCollectionCache<T extends { id: string; updatedAt?: string }> {
  private readonly dir: string;
  private readonly entries = new Map<string, CachedEntry<T>>();
  private readonly recordTokens = new WeakMap<object, string>();
  private readonly fileWriteSeq = new Map<string, number>();
  private sortedEntries: ValidCachedEntry<T>[] = [];
  private sortedItems: T[] = [];
  private sortedFragmentBuffers: Buffer[] = [];
  private dirtySort = true;
  private listBuffer: Buffer | null = null;
  private readonly filteredBuffers = new Map<string, Buffer>();
  private revision = 0;
  private saveSeq = 0;
  private syncInFlight: Promise<void> | null = null;

  constructor(dir: string) {
    this.dir = dir;
  }

  get currentRevision(): number {
    return this.revision;
  }

  getRecordToken(record: T): string {
    return this.recordTokens.get(record as unknown as object) ?? `${record.id}:${record.updatedAt ?? ''}`;
  }

  private invalidateDerived(): void {
    this.dirtySort = true;
    this.listBuffer = null;
    this.filteredBuffers.clear();
    this.revision += 1;
  }

  private ensureSortedState(): {
    entries: ValidCachedEntry<T>[];
    items: T[];
    fragmentBuffers: Buffer[];
  } {
    if (this.dirtySort) {
      const validEntries: ValidCachedEntry<T>[] = [];
      for (const entry of this.entries.values()) {
        if (entry.item !== null && entry.jsonText !== null && entry.jsonBuffer !== null) {
          validEntries.push(entry as ValidCachedEntry<T>);
        }
      }
      validEntries.sort(compareEntriesUpdatedAtDesc);
      const count = validEntries.length;
      const items = new Array<T>(count);
      const fragmentBuffers = new Array<Buffer>(count);
      for (let i = 0; i < count; i++) {
        const entry = validEntries[i]!;
        items[i] = entry.item;
        fragmentBuffers[i] = entry.jsonBuffer;
      }
      this.sortedEntries = validEntries;
      this.sortedItems = items;
      this.sortedFragmentBuffers = fragmentBuffers;
      this.dirtySort = false;
    }
    return {
      entries: this.sortedEntries,
      items: this.sortedItems,
      fragmentBuffers: this.sortedFragmentBuffers,
    };
  }

  private syncFromDisk(): Promise<void> {
    if (this.syncInFlight) {
      return this.syncInFlight;
    }
    const run = this.performDiskSync().finally(() => {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    });
    this.syncInFlight = run;
    return run;
  }

  private bumpFileWriteSeq(fileName: string): number {
    const next = (this.fileWriteSeq.get(fileName) ?? 0) + 1;
    this.fileWriteSeq.set(fileName, next);
    return next;
  }

  private async performDiskSync(): Promise<void> {
    const preSeqSnapshot = new Map(this.fileWriteSeq);
    const dirents = await readdir(this.dir, { withFileTypes: true });
    const seenFiles = new Set<string>();
    const jsonNames: string[] = [];

    for (const d of dirents) {
      if (d.isFile() && d.name.endsWith('.json')) {
        seenFiles.add(d.name);
        jsonNames.push(d.name);
      }
    }

    let mutated = false;

    // Evict deleted files (skip files concurrently modified by in-process save/delete)
    for (const existingName of [...this.entries.keys()]) {
      if (!seenFiles.has(existingName)) {
        if ((this.fileWriteSeq.get(existingName) ?? 0) !== (preSeqSnapshot.get(existingName) ?? 0)) {
          continue;
        }
        this.entries.delete(existingName);
        mutated = true;
      }
    }

    if (jsonNames.length > 0) {
      const fileSeqAtStart = jsonNames.map((name) => this.fileWriteSeq.get(name) ?? 0);
      const stats = await Promise.all(
        jsonNames.map((name) => statBigIntOrNull(join(this.dir, name))),
      );

      const toReadIndices: number[] = [];
      for (let i = 0; i < jsonNames.length; i++) {
        const name = jsonNames[i]!;
        if ((this.fileWriteSeq.get(name) ?? 0) !== fileSeqAtStart[i]) {
          continue;
        }
        const st = stats[i];
        if (!st) {
          if (this.entries.delete(name)) {
            mutated = true;
          }
          continue;
        }
        const cached = this.entries.get(name);
        if (!cached || !matchesStat(cached, st)) {
          toReadIndices.push(i);
        }
      }

      if (toReadIndices.length > 0) {
        const loaded = await Promise.all(
          toReadIndices.map((idx) => readJsonFile<T>(join(this.dir, jsonNames[idx]!))),
        );
        for (let k = 0; k < toReadIndices.length; k++) {
          const idx = toReadIndices[k]!;
          const name = jsonNames[idx]!;
          if ((this.fileWriteSeq.get(name) ?? 0) !== fileSeqAtStart[idx]) {
            continue;
          }
          const st = stats[idx]!;
          const item = loaded[k] ?? null;
          const token = makeStatToken(st);
          if (item !== null) {
            this.recordTokens.set(item as unknown as object, token);
          }
          this.entries.set(name, createCachedEntry(st, token, item));
          mutated = true;
        }
      }
    }

    if (mutated) {
      this.invalidateDerived();
    }
  }

  async list(): Promise<T[]> {
    await this.syncFromDisk();
    return this.ensureSortedState().items.slice();
  }

  async listWithRevision(): Promise<{ items: T[]; revision: number }> {
    await this.syncFromDisk();
    return {
      items: this.ensureSortedState().items,
      revision: this.revision,
    };
  }

  async listJsonBuffer(filterKey?: string, predicate?: (item: T) => boolean): Promise<Buffer> {
    await this.syncFromDisk();
    const { entries, fragmentBuffers } = this.ensureSortedState();

    if (!filterKey || !predicate) {
      if (!this.listBuffer) {
        this.listBuffer = assembleListJsonBuffer(fragmentBuffers);
      }
      return this.listBuffer;
    }

    let cachedBuf = this.filteredBuffers.get(filterKey);
    if (!cachedBuf) {
      const matchedBuffers: Buffer[] = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (predicate(entry.item)) {
          matchedBuffers.push(entry.jsonBuffer);
        }
      }
      cachedBuf = assembleListJsonBuffer(matchedBuffers);
      this.filteredBuffers.set(filterKey, cachedBuf);
    }
    return cachedBuf;
  }

  private async resolveEntryById(id: string): Promise<CachedEntry<T> | null> {
    const fileName = `${id}.json`;
    const filePath = join(this.dir, fileName);
    const startSeq = this.fileWriteSeq.get(fileName) ?? 0;
    const st = await statBigIntOrNull(filePath);
    if (!st) {
      if ((this.fileWriteSeq.get(fileName) ?? 0) === startSeq) {
        if (this.entries.delete(fileName)) {
          this.invalidateDerived();
        }
        return null;
      }
      return this.entries.get(fileName) ?? null;
    }

    const cached = this.entries.get(fileName);
    if (cached && matchesStat(cached, st)) {
      return cached;
    }

    const item = await readJsonFile<T>(filePath);
    if ((this.fileWriteSeq.get(fileName) ?? 0) !== startSeq) {
      const current = this.entries.get(fileName);
      if (current) {
        return current;
      }
      return item !== null ? createCachedEntry(st, makeStatToken(st), item) : null;
    }
    const token = makeStatToken(st);
    if (item !== null) {
      this.recordTokens.set(item as unknown as object, token);
    }
    const entry = createCachedEntry(st, token, item);
    this.entries.set(fileName, entry);
    this.invalidateDerived();
    return entry;
  }

  async getById(id: string): Promise<T | null> {
    const entry = await this.resolveEntryById(id);
    return entry?.item ?? null;
  }

  async getJsonBufferById(id: string): Promise<Buffer | null> {
    const entry = await this.resolveEntryById(id);
    return entry?.jsonBuffer ?? null;
  }

  async save(record: T): Promise<T> {
    const fileName = `${record.id}.json`;
    const filePath = join(this.dir, fileName);
    const jsonText = JSON.stringify(record);
    this.bumpFileWriteSeq(fileName);
    await writeJsonAtomic(filePath, record);
    const st = await statBigIntOrNull(filePath);
    this.bumpFileWriteSeq(fileName);
    if (st) {
      this.saveSeq += 1;
      const token = `${makeStatToken(st)}:${this.saveSeq}`;
      this.recordTokens.set(record as unknown as object, token);
      this.entries.set(fileName, createCachedEntry(st, token, record, jsonText));
    } else {
      this.entries.delete(fileName);
    }
    this.invalidateDerived();
    return record;
  }

  async deleteById(id: string): Promise<boolean> {
    const fileName = `${id}.json`;
    const filePath = join(this.dir, fileName);
    this.bumpFileWriteSeq(fileName);
    try {
      await rm(filePath);
      this.bumpFileWriteSeq(fileName);
      if (this.entries.delete(fileName)) {
        this.invalidateDerived();
      }
      return true;
    } catch (err) {
      if (isEnoent(err)) {
        this.bumpFileWriteSeq(fileName);
        if (this.entries.delete(fileName)) {
          this.invalidateDerived();
        }
        return false;
      }
      throw err;
    }
  }
}

export class FileStorageAdapter implements StorageAdapter {
  readonly kind = 'file' as const;
  readonly baseDir: string;

  private readonly missionsDir: string;
  private readonly nfzDir: string;
  private readonly modelsDir: string;
  private readonly missionsCache: CoherentCollectionCache<MissionRecord>;
  private readonly nfzCache: CoherentCollectionCache<NoFlyZoneRecord>;
  private readonly modelsCache: CoherentCollectionCache<ModelAssetRecord>;
  private initPromise: Promise<void> | null = null;

  constructor(baseDir: string = resolve(process.cwd(), '.openwayline-data')) {
    this.baseDir = resolve(baseDir);
    this.missionsDir = join(this.baseDir, 'missions');
    this.nfzDir = join(this.baseDir, 'nfz');
    this.modelsDir = join(this.baseDir, 'models');
    this.missionsCache = new CoherentCollectionCache<MissionRecord>(this.missionsDir);
    this.nfzCache = new CoherentCollectionCache<NoFlyZoneRecord>(this.nfzDir);
    this.modelsCache = new CoherentCollectionCache<ModelAssetRecord>(this.modelsDir);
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

  getMissionCacheToken(mission: MissionRecord): string {
    return this.missionsCache.getRecordToken(mission);
  }

  // ---- Missions ----

  async listMissions(): Promise<MissionRecord[]> {
    await this.ensureDirs();
    return this.missionsCache.list();
  }

  async listMissionsJsonBuffer(): Promise<Buffer> {
    await this.ensureDirs();
    return this.missionsCache.listJsonBuffer();
  }

  async getMission(id: string): Promise<MissionRecord | null> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.missionsCache.getById(id);
  }

  async getMissionJsonBuffer(id: string): Promise<Buffer | null> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.missionsCache.getJsonBufferById(id);
  }

  async saveMission(mission: MissionRecord): Promise<MissionRecord> {
    assertSafeResourceId(mission.id);
    await this.ensureDirs();
    return this.missionsCache.save(mission);
  }

  async deleteMission(id: string): Promise<boolean> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.missionsCache.deleteById(id);
  }

  // ---- No-Fly Zones ----

  async listNoFlyZones(): Promise<NoFlyZoneRecord[]> {
    await this.ensureDirs();
    return this.nfzCache.list();
  }

  async listNoFlyZonesWithRevision(): Promise<{ items: NoFlyZoneRecord[]; revision: number }> {
    await this.ensureDirs();
    return this.nfzCache.listWithRevision();
  }

  async listNoFlyZonesJsonBuffer(): Promise<Buffer> {
    await this.ensureDirs();
    return this.nfzCache.listJsonBuffer();
  }

  async getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.nfzCache.getById(id);
  }

  async saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> {
    assertSafeResourceId(nfz.id);
    await this.ensureDirs();
    return this.nfzCache.save(nfz);
  }

  async deleteNoFlyZone(id: string): Promise<boolean> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.nfzCache.deleteById(id);
  }

  // ---- 3D Models / DEM Catalog ----

  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    await this.ensureDirs();
    const all = await this.modelsCache.list();
    if (!assetType) return all;
    return all.filter((item) => item.assetType === assetType);
  }

  async listModelsJsonBuffer(assetType?: ModelAssetType): Promise<Buffer> {
    await this.ensureDirs();
    if (!assetType) {
      return this.modelsCache.listJsonBuffer();
    }
    return this.modelsCache.listJsonBuffer(
      `type:${assetType}`,
      (item) => item.assetType === assetType,
    );
  }

  async getModel(id: string): Promise<ModelAssetRecord | null> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.modelsCache.getById(id);
  }

  async saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> {
    assertSafeResourceId(model.id);
    await this.ensureDirs();
    return this.modelsCache.save(model);
  }

  async deleteModel(id: string): Promise<boolean> {
    assertSafeResourceId(id);
    await this.ensureDirs();
    return this.modelsCache.deleteById(id);
  }
}
