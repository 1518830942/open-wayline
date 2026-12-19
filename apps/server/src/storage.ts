/**
 * Pluggable StorageAdapter + zero-DB FileStorageAdapter storing atomic JSON records
 * with a POSIX-coherent write-through cache and pre-serialized UTF-8 JSON fragment buffers.
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { GeoPoint3D, Mission, NoFlyZone } from '@open-wayline/core';

export interface MissionRecord extends Mission { kmzUrl: string; }
export interface NoFlyZoneRecord extends NoFlyZone { createdAt: string; updatedAt: string; }
export type ModelAssetType = '3dtiles' | 'gltf' | 'glb' | 'geotiff-dem';

export interface ModelAssetRecord {
  id: string; name: string; assetType: ModelAssetType; url: string;
  description?: string; format?: string; bbox?: [number, number, number, number];
  center?: GeoPoint3D; verticalDatum?: 'EGM96' | 'WGS84'; metadata?: Record<string, unknown>;
  createdAt: string; updatedAt: string;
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
  listMissionsJsonBuffer?(): Promise<Buffer>;
  getMissionJsonBuffer?(id: string): Promise<Buffer | null>;
  listNoFlyZonesJsonBuffer?(): Promise<Buffer>;
  listModelsJsonBuffer?(assetType?: ModelAssetType): Promise<Buffer>;
  listNoFlyZonesWithRevision?(): Promise<{ items: NoFlyZoneRecord[]; revision: number }>;
  getMissionCacheToken?(mission: MissionRecord): string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const LIST_PREFIX = Buffer.from('{"items":[', 'utf8');
const LIST_MID = Buffer.from('],"total":', 'utf8');
const LIST_EMPTY = Buffer.from('{"items":[],"total":0}', 'utf8');

export function assertSafeResourceId(id: string): string {
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid resource ID "${id}". Only alphanumeric characters, hyphens, and underscores (1-128 chars) are allowed.`);
  }
  return id;
}

const ISOLATED_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR', 'ELOOP']);
const getErrCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: string }).code : undefined;
const isEnoent = (err: unknown): boolean => getErrCode(err) === 'ENOENT';
const isIsolatedFsError = (err: unknown): boolean => { const c = getErrCode(err); return c !== undefined && ISOLATED_FS_CODES.has(c); };

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function statBigIntOrNull(filePath: string): Promise<BigIntStats | null> {
  try {
    const st = await lstat(filePath, { bigint: true });
    return st.isFile() && !st.isSymbolicLink() ? st : null;
  } catch (err) {
    if (isIsolatedFsError(err)) return null;
    throw err;
  }
}

async function readJsonFile<T>(filePath: string, expectedId?: string): Promise<T | null> {
  let raw: string;
  try {
    const fh = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try { raw = await fh.readFile('utf8'); } finally { await fh.close(); }
  } catch (err) {
    if (isIsolatedFsError(err)) return null;
    throw err;
  }
  if (!raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const id = (parsed as Record<string, unknown>).id;
    if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) return null;
    if (expectedId !== undefined && id !== expectedId) return null;
    return parsed as T;
  } catch { return null; } // Isolate truncated/corrupted JSON files (R1-S01)
}

interface CachedEntry<T> {
  ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint;
  token: string; item: T | null; jsonText: string | null; jsonBuffer: Buffer | null;
}
type ValidEntry<T> = CachedEntry<T> & { item: T; jsonText: string; jsonBuffer: Buffer };

function createCachedEntry<T>(st: BigIntStats, token: string, item: T | null, preJson?: string): CachedEntry<T> {
  const jsonText = item === null ? null : (preJson ?? JSON.stringify(item));
  return {
    ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs,
    token, item, jsonText, jsonBuffer: jsonText === null ? null : Buffer.from(jsonText, 'utf8'),
  };
}

function assembleListJsonBuffer(fragments: readonly Buffer[]): Buffer {
  const count = fragments.length;
  if (count === 0) return LIST_EMPTY;
  const tail = `${count}}`;
  let total = LIST_PREFIX.byteLength + LIST_MID.byteLength + tail.length + (count - 1);
  for (let i = 0; i < count; i++) total += fragments[i]!.byteLength;

  const out = Buffer.allocUnsafe(total);
  let off = 0;
  out.set(LIST_PREFIX, off);
  off += LIST_PREFIX.byteLength;
  for (let i = 0; i < count; i++) {
    if (i > 0) out[off++] = 0x2c;
    out.set(fragments[i]!, off);
    off += fragments[i]!.byteLength;
  }
  out.set(LIST_MID, off);
  out.write(tail, off + LIST_MID.byteLength, tail.length, 'ascii');
  return out;
}

const makeStatToken = (st: BigIntStats): string => `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const matchesStat = <T>(e: CachedEntry<T>, st: BigIntStats): boolean =>
  e.ino === st.ino && e.size === st.size && e.mtimeNs === st.mtimeNs && e.ctimeNs === st.ctimeNs;

function compareUpdatedAtDesc<T extends { updatedAt?: string; id?: string }>(a: ValidEntry<T>, b: ValidEntry<T>): number {
  const au = a.item.updatedAt ?? '', bu = b.item.updatedAt ?? '';
  if (bu !== au) return bu > au ? 1 : -1;
  const aid = a.item.id ?? '', bid = b.item.id ?? '';
  return aid < bid ? -1 : aid > bid ? 1 : 0;
}

class CoherentCollectionCache<T extends { id: string; updatedAt?: string }> {
  private readonly entries = new Map<string, CachedEntry<T>>();
  private readonly recordTokens = new WeakMap<object, string>();
  private readonly fileWriteSeq = new Map<string, number>();
  private readonly filteredBuffers = new Map<string, Buffer>();
  private sorted: { entries: ValidEntry<T>[]; items: T[]; fragmentBuffers: Buffer[] } | null = null;
  private listBuffer: Buffer | null = null;
  private revision = 0;
  private saveSeq = 0;
  private writeClock = 0;
  private activeReaders = 0;
  private activeWriters = 0;
  private syncInFlight: Promise<void> | null = null;

  constructor(readonly dir: string) {}

  getRecordToken(record: T): string {
    return this.recordTokens.get(record as unknown as object) ?? `${record.id}:${record.updatedAt ?? ''}`;
  }

  private invalidate(): void {
    this.sorted = null;
    this.listBuffer = null;
    this.filteredBuffers.clear();
    this.revision += 1;
  }

  private bumpSeq(name: string): void { this.fileWriteSeq.set(name, ++this.writeClock); }
  private maybePruneWriteSeq(): void {
    if (this.activeReaders === 0 && this.activeWriters === 0 && this.fileWriteSeq.size > 0) this.fileWriteSeq.clear();
  }

  private store(name: string, st: BigIntStats, item: T | null, opts?: { token?: string; jsonText?: string }): CachedEntry<T> {
    const token = opts?.token ?? makeStatToken(st);
    if (item !== null) this.recordTokens.set(item as unknown as object, token);
    const entry = createCachedEntry(st, token, item, opts?.jsonText);
    this.entries.set(name, entry);
    return entry;
  }

  private ensureSorted() {
    if (!this.sorted) {
      const entries: ValidEntry<T>[] = [];
      for (const e of this.entries.values()) {
        if (e.item !== null && e.jsonText !== null && e.jsonBuffer !== null) entries.push(e as ValidEntry<T>);
      }
      entries.sort(compareUpdatedAtDesc);
      const items = new Array<T>(entries.length);
      const fragmentBuffers = new Array<Buffer>(entries.length);
      for (let i = 0; i < entries.length; i++) {
        items[i] = entries[i]!.item;
        fragmentBuffers[i] = entries[i]!.jsonBuffer;
      }
      this.sorted = { entries, items, fragmentBuffers };
    }
    return this.sorted;
  }

  private syncFromDisk(): Promise<void> {
    if (this.syncInFlight) return this.syncInFlight;
    const run = this.performDiskSync().finally(() => { if (this.syncInFlight === run) this.syncInFlight = null; });
    return (this.syncInFlight = run);
  }

  private async performDiskSync(): Promise<void> {
    this.activeReaders += 1;
    try {
      const preSeq = new Map(this.fileWriteSeq);
      const dirents = await readdir(this.dir, { withFileTypes: true });
      const seen = new Set<string>();
      const jsonNames: string[] = [];
      for (const d of dirents) if (d.isFile() && d.name.endsWith('.json')) { seen.add(d.name); jsonNames.push(d.name); }

      let mutated = false;
      for (const existing of [...this.entries.keys()]) {
        if (!seen.has(existing) && (this.fileWriteSeq.get(existing) ?? 0) === (preSeq.get(existing) ?? 0)) {
          this.entries.delete(existing);
          mutated = true;
        }
      }

      if (jsonNames.length > 0) {
        const seqAtStart = jsonNames.map((n) => this.fileWriteSeq.get(n) ?? 0);
        const statResults = await Promise.allSettled(jsonNames.map((n) => statBigIntOrNull(join(this.dir, n))));
        const stats = statResults.map((r) => (r.status === 'fulfilled' ? r.value : null));
        const toRead: number[] = [];
        for (let i = 0; i < jsonNames.length; i++) {
          const name = jsonNames[i]!;
          if ((this.fileWriteSeq.get(name) ?? 0) !== seqAtStart[i]) continue;
          const st = stats[i];
          if (!st) { if (this.entries.delete(name)) mutated = true; continue; }
          const cached = this.entries.get(name);
          if (!cached || !matchesStat(cached, st)) toRead.push(i);
        }
        if (toRead.length > 0) {
          const readResults = await Promise.allSettled(
            toRead.map((idx) => {
              const name = jsonNames[idx]!;
              return readJsonFile<T>(join(this.dir, name), name.slice(0, -5));
            }),
          );
          for (let k = 0; k < toRead.length; k++) {
            const idx = toRead[k]!, name = jsonNames[idx]!;
            if ((this.fileWriteSeq.get(name) ?? 0) !== seqAtStart[idx]) continue;
            const r = readResults[k]!;
            this.store(name, stats[idx]!, r.status === 'fulfilled' ? (r.value ?? null) : null);
            mutated = true;
          }
        }
      }
      if (mutated) this.invalidate();
    } finally {
      this.activeReaders -= 1;
      this.maybePruneWriteSeq();
    }
  }

  async list(): Promise<T[]> { await this.syncFromDisk(); return this.ensureSorted().items.slice(); }
  async listWithRevision(): Promise<{ items: T[]; revision: number }> {
    await this.syncFromDisk();
    return { items: this.ensureSorted().items.slice(), revision: this.revision };
  }

  async listJsonBuffer(filterKey?: string, predicate?: (item: T) => boolean): Promise<Buffer> {
    await this.syncFromDisk();
    const { entries, fragmentBuffers } = this.ensureSorted();
    if (!filterKey || !predicate) return (this.listBuffer ??= assembleListJsonBuffer(fragmentBuffers));
    let cached = this.filteredBuffers.get(filterKey);
    if (!cached) {
      const matched: Buffer[] = [];
      for (let i = 0; i < entries.length; i++) if (predicate(entries[i]!.item)) matched.push(entries[i]!.jsonBuffer);
      this.filteredBuffers.set(filterKey, (cached = assembleListJsonBuffer(matched)));
    }
    return cached;
  }

  private async resolveById(id: string): Promise<CachedEntry<T> | null> {
    this.activeReaders += 1;
    try {
      const name = `${id}.json`, filePath = join(this.dir, name);
      const startSeq = this.fileWriteSeq.get(name) ?? 0;
      const st = await statBigIntOrNull(filePath);
      if (!st) {
        if ((this.fileWriteSeq.get(name) ?? 0) !== startSeq) return this.entries.get(name) ?? null;
        if (this.entries.delete(name)) this.invalidate();
        return null;
      }
      const cached = this.entries.get(name);
      if (cached && matchesStat(cached, st)) return cached;

      const item = await readJsonFile<T>(filePath, id);
      if ((this.fileWriteSeq.get(name) ?? 0) !== startSeq) {
        return this.entries.get(name) ?? (item !== null ? createCachedEntry(st, makeStatToken(st), item) : null);
      }
      const entry = this.store(name, st, item);
      this.invalidate();
      return entry;
    } finally {
      this.activeReaders -= 1;
      this.maybePruneWriteSeq();
    }
  }

  async getById(id: string): Promise<T | null> { return (await this.resolveById(id))?.item ?? null; }
  async getJsonBufferById(id: string): Promise<Buffer | null> { return (await this.resolveById(id))?.jsonBuffer ?? null; }

  async save(record: T): Promise<T> {
    const name = `${record.id}.json`, filePath = join(this.dir, name);
    const jsonText = JSON.stringify(record);
    this.activeWriters += 1;
    this.bumpSeq(name);
    try {
      await writeJsonAtomic(filePath, record);
      const st = await statBigIntOrNull(filePath);
      this.bumpSeq(name);
      if (st) this.store(name, st, record, { token: `${makeStatToken(st)}:${++this.saveSeq}`, jsonText });
      else this.entries.delete(name);
      this.invalidate();
      return record;
    } finally {
      this.activeWriters -= 1;
      this.maybePruneWriteSeq();
    }
  }

  async deleteById(id: string): Promise<boolean> {
    const name = `${id}.json`, filePath = join(this.dir, name);
    const st = await statBigIntOrNull(filePath);
    if (!st) {
      if (this.entries.delete(name)) this.invalidate();
      return false;
    }
    this.activeWriters += 1;
    this.bumpSeq(name);
    try {
      let existed = true;
      try { await unlink(filePath); } catch (err) {
        if (!isEnoent(err)) throw err;
        existed = false;
      }
      this.bumpSeq(name);
      if (this.entries.delete(name)) this.invalidate();
      return existed;
    } finally {
      this.activeWriters -= 1;
      this.maybePruneWriteSeq();
    }
  }
}

export class FileStorageAdapter implements StorageAdapter {
  readonly kind = 'file' as const;
  readonly baseDir: string;
  private readonly missions: CoherentCollectionCache<MissionRecord>;
  private readonly nfz: CoherentCollectionCache<NoFlyZoneRecord>;
  private readonly models: CoherentCollectionCache<ModelAssetRecord>;
  private initPromise: Promise<void> | null = null;

  constructor(baseDir: string = resolve(process.cwd(), '.openwayline-data')) {
    this.baseDir = resolve(baseDir);
    this.missions = new CoherentCollectionCache<MissionRecord>(join(this.baseDir, 'missions'));
    this.nfz = new CoherentCollectionCache<NoFlyZoneRecord>(join(this.baseDir, 'nfz'));
    this.models = new CoherentCollectionCache<ModelAssetRecord>(join(this.baseDir, 'models'));
  }

  private async run<T extends { id: string; updatedAt?: string }, R>(
    cache: CoherentCollectionCache<T>, fn: (c: CoherentCollectionCache<T>) => Promise<R>, id?: string,
  ): Promise<R> {
    if (id !== undefined) assertSafeResourceId(id);
    if (!this.initPromise) {
      const p = Promise.all([this.missions, this.nfz, this.models].map((c) => mkdir(c.dir, { recursive: true }))).then(
        () => undefined,
        (err) => { if (this.initPromise === p) this.initPromise = null; throw err; },
      );
      this.initPromise = p;
    }
    await this.initPromise;
    return fn(cache);
  }

  getMissionCacheToken(mission: MissionRecord): string { return this.missions.getRecordToken(mission); }
  listMissions(): Promise<MissionRecord[]> { return this.run(this.missions, (c) => c.list()); }
  listMissionsJsonBuffer(): Promise<Buffer> { return this.run(this.missions, (c) => c.listJsonBuffer()); }
  getMission(id: string): Promise<MissionRecord | null> { return this.run(this.missions, (c) => c.getById(id), id); }
  getMissionJsonBuffer(id: string): Promise<Buffer | null> { return this.run(this.missions, (c) => c.getJsonBufferById(id), id); }
  saveMission(m: MissionRecord): Promise<MissionRecord> { return this.run(this.missions, (c) => c.save(m), m.id); }
  deleteMission(id: string): Promise<boolean> { return this.run(this.missions, (c) => c.deleteById(id), id); }
  listNoFlyZones(): Promise<NoFlyZoneRecord[]> { return this.run(this.nfz, (c) => c.list()); }
  listNoFlyZonesWithRevision(): Promise<{ items: NoFlyZoneRecord[]; revision: number }> { return this.run(this.nfz, (c) => c.listWithRevision()); }
  listNoFlyZonesJsonBuffer(): Promise<Buffer> { return this.run(this.nfz, (c) => c.listJsonBuffer()); }
  getNoFlyZone(id: string): Promise<NoFlyZoneRecord | null> { return this.run(this.nfz, (c) => c.getById(id), id); }
  saveNoFlyZone(nfz: NoFlyZoneRecord): Promise<NoFlyZoneRecord> { return this.run(this.nfz, (c) => c.save(nfz), nfz.id); }
  deleteNoFlyZone(id: string): Promise<boolean> { return this.run(this.nfz, (c) => c.deleteById(id), id); }
  async listModels(assetType?: ModelAssetType): Promise<ModelAssetRecord[]> {
    const all = await this.run(this.models, (c) => c.list());
    return assetType ? all.filter((item) => item.assetType === assetType) : all;
  }
  listModelsJsonBuffer(assetType?: ModelAssetType): Promise<Buffer> {
    return this.run(this.models, (c) =>
      assetType ? c.listJsonBuffer(`type:${assetType}`, (item) => item.assetType === assetType) : c.listJsonBuffer(),
    );
  }
  getModel(id: string): Promise<ModelAssetRecord | null> { return this.run(this.models, (c) => c.getById(id), id); }
  saveModel(model: ModelAssetRecord): Promise<ModelAssetRecord> { return this.run(this.models, (c) => c.save(model), model.id); }
  deleteModel(id: string): Promise<boolean> { return this.run(this.models, (c) => c.deleteById(id), id); }
}
