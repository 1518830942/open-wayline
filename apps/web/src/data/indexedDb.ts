import type { ElevationGrid, Mission, NoFlyZone } from '@open-wayline/core';
import type { BasemapConfig } from '@open-wayline/sdk/protocol';

const DB_NAME = 'openwayline_db';
const DB_VERSION = 2;
const STORE_MISSIONS = 'missions';
const STORE_NFZ = 'no_fly_zones';
const STORE_STATE = 'studio_state';

const LS_MISSIONS_KEY = 'openwayline:missions:fallback';
const LS_NFZ_KEY = 'openwayline:nfz:fallback';
const LS_PREFS_KEY = 'openwayline:studio:prefs';
const IDB_ACTIVE_DEM_KEY = 'active_dem';

export interface Persisted3DTilesEntry {
  url: string;
  name: string;
  visible: boolean;
}

export interface PersistedStudioPrefs {
  activeMissionId?: string;
  basemapConfig?: BasemapConfig;
  djiStrictMode?: boolean;
  showDemoCampus?: boolean;
  tilesets?: Persisted3DTilesEntry[];
}

interface StoredDemRecord {
  id: string;
  width: number;
  height: number;
  bbox: [number, number, number, number];
  data: Float32Array | number[];
  noDataValue?: number;
  verticalDatum?: 'EGM96' | 'WGS84';
  sourceName?: string;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    const timer = globalThis.setTimeout(() => {
      dbPromise = null;
      finish(null);
    }, 1500);

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_MISSIONS)) {
          db.createObjectStore(STORE_MISSIONS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_NFZ)) {
          db.createObjectStore(STORE_NFZ, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_STATE)) {
          db.createObjectStore(STORE_STATE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        globalThis.clearTimeout(timer);
        finish(request.result);
      };
      request.onerror = () => {
        globalThis.clearTimeout(timer);
        dbPromise = null;
        finish(null);
      };
      request.onblocked = () => {
        globalThis.clearTimeout(timer);
        dbPromise = null;
        finish(null);
      };
    } catch {
      globalThis.clearTimeout(timer);
      dbPromise = null;
      finish(null);
    }
  });

  return dbPromise;
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export async function loadAllMissionsFromDb(): Promise<Mission[]> {
  const db = await openDb();
  if (!db) {
    try {
      const raw = localStorage.getItem(LS_MISSIONS_KEY);
      return raw ? (JSON.parse(raw) as Mission[]) : [];
    } catch {
      return [];
    }
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_MISSIONS, 'readonly');
      const req = tx.objectStore(STORE_MISSIONS).getAll();
      req.onsuccess = () => {
        const list = (req.result as Mission[]) ?? [];
        list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveMissionToDb(mission: Mission): Promise<void> {
  const plain = clonePlain(mission);
  const db = await openDb();
  if (!db) {
    try {
      const existing = await loadAllMissionsFromDb();
      const filtered = existing.filter((m) => m.id !== plain.id);
      filtered.unshift(plain);
      localStorage.setItem(LS_MISSIONS_KEY, JSON.stringify(filtered));
    } catch {
      // ignore quota errors
    }
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_MISSIONS, 'readwrite');
      tx.objectStore(STORE_MISSIONS).put(plain);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteMissionFromDb(id: string): Promise<void> {
  const db = await openDb();
  if (!db) {
    try {
      const existing = await loadAllMissionsFromDb();
      const filtered = existing.filter((m) => m.id !== id);
      localStorage.setItem(LS_MISSIONS_KEY, JSON.stringify(filtered));
    } catch {
      // ignore
    }
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_MISSIONS, 'readwrite');
      tx.objectStore(STORE_MISSIONS).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllMissionsFromDb(): Promise<void> {
  const db = await openDb();
  try {
    localStorage.removeItem(LS_MISSIONS_KEY);
  } catch {
    // ignore
  }
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_MISSIONS, 'readwrite');
      tx.objectStore(STORE_MISSIONS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadNfzsFromDb(): Promise<NoFlyZone[]> {
  const db = await openDb();
  if (!db) {
    try {
      const raw = localStorage.getItem(LS_NFZ_KEY);
      return raw ? (JSON.parse(raw) as NoFlyZone[]) : [];
    } catch {
      return [];
    }
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NFZ, 'readonly');
      const req = tx.objectStore(STORE_NFZ).getAll();
      req.onsuccess = () => resolve((req.result as NoFlyZone[]) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveNfzsToDb(nfzs: NoFlyZone[]): Promise<void> {
  const plain = clonePlain(nfzs);
  const db = await openDb();
  if (!db) {
    try {
      localStorage.setItem(LS_NFZ_KEY, JSON.stringify(plain));
    } catch {
      // ignore
    }
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NFZ, 'readwrite');
      const store = tx.objectStore(STORE_NFZ);
      store.clear();
      for (const z of plain) {
        store.put(z);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function saveDemToDb(grid: ElevationGrid | null): Promise<void> {
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_STATE)) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_STATE, 'readwrite');
      const store = tx.objectStore(STORE_STATE);
      if (!grid) {
        store.delete(IDB_ACTIVE_DEM_KEY);
      } else {
        const rec: StoredDemRecord = {
          id: IDB_ACTIVE_DEM_KEY,
          width: grid.width,
          height: grid.height,
          bbox: [...grid.bbox],
          data: new Float32Array(grid.data),
          noDataValue: grid.noDataValue,
          verticalDatum: grid.verticalDatum,
          sourceName: grid.sourceName,
        };
        store.put(rec);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadDemFromDb(): Promise<ElevationGrid | null> {
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_STATE)) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_STATE, 'readonly');
      const req = tx.objectStore(STORE_STATE).get(IDB_ACTIVE_DEM_KEY);
      req.onsuccess = () => {
        const rec = req.result as StoredDemRecord | undefined;
        if (
          !rec ||
          !Number.isInteger(rec.width) ||
          !Number.isInteger(rec.height) ||
          rec.width <= 0 ||
          rec.height <= 0 ||
          !Array.isArray(rec.bbox) ||
          rec.bbox.length < 4 ||
          !rec.data
        ) {
          resolve(null);
          return;
        }
        const floatData =
          rec.data instanceof Float32Array ? rec.data : new Float32Array(rec.data);
        if (floatData.length !== rec.width * rec.height) {
          resolve(null);
          return;
        }
        resolve({
          width: rec.width,
          height: rec.height,
          bbox: [rec.bbox[0], rec.bbox[1], rec.bbox[2], rec.bbox[3]],
          data: floatData,
          noDataValue: rec.noDataValue,
          verticalDatum: rec.verticalDatum ?? 'EGM96',
          sourceName: rec.sourceName,
        });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function loadStudioPrefs(): PersistedStudioPrefs {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(LS_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as PersistedStudioPrefs) : {};
  } catch {
    return {};
  }
}

export function saveStudioPrefs(patch: Partial<PersistedStudioPrefs>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const prev = loadStudioPrefs();
    const merged: PersistedStudioPrefs = { ...prev, ...patch };
    localStorage.setItem(LS_PREFS_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage quota errors
  }
}
