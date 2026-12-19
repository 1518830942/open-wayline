import type { Mission, NoFlyZone } from '@open-wayline/core';
import { cloneMissionFast, cloneNfzListFast } from '../utils/missionClone';

const DB_NAME = 'openwayline_db';
const STORE_MISSIONS = 'missions';
const STORE_NFZ = 'no_fly_zones';
const LS_MISSIONS_KEY = 'openwayline:missions:fallback';
const LS_NFZ_KEY = 'openwayline:nfz:fallback';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => { if (!settled) { settled = true; resolve(db); } };
    const fail = () => { globalThis.clearTimeout(timer); dbPromise = null; finish(null); };
    const timer = globalThis.setTimeout(fail, 1500);
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        for (const name of [STORE_MISSIONS, STORE_NFZ]) {
          if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => { globalThis.clearTimeout(timer); finish(req.result); };
      req.onerror = req.onblocked = fail;
    } catch { fail(); }
  });
  return dbPromise;
}

function filterValidRecords<T extends { id: string }>(data: unknown): T[] {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (item): item is T => Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'),
  );
}

function lsRead<T extends { id: string }>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    return raw ? filterValidRecords<T>(JSON.parse(raw)) : [];
  } catch { return []; }
}

function lsWrite(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore quota errors */ }
}

async function idbReadAll<T extends { id: string }>(store: string, lsKey: string): Promise<T[]> {
  const db = await openDb();
  if (!db) return lsRead<T>(lsKey);
  return new Promise((resolve) => {
    try {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(filterValidRecords<T>(req.result));
      req.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}

async function idbWrite(store: string, mutate: (os: IDBObjectStore) => void, lsFallback?: () => void): Promise<void> {
  const db = await openDb();
  if (!db) return lsFallback?.();
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const tx = db.transaction(store, 'readwrite');
      mutate(tx.objectStore(store));
      tx.oncomplete = tx.onerror = tx.onabort = done;
    } catch { done(); }
  });
}

export async function loadAllMissionsFromDb(): Promise<Mission[]> {
  return (await idbReadAll<Mission>(STORE_MISSIONS, LS_MISSIONS_KEY))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export async function saveMissionToDb(mission: Mission): Promise<void> {
  const plain = cloneMissionFast(mission);
  await idbWrite(STORE_MISSIONS, (os) => os.put(plain), () => {
    lsWrite(LS_MISSIONS_KEY, [plain, ...lsRead<Mission>(LS_MISSIONS_KEY).filter((m) => m.id !== plain.id)]);
  });
}

export const deleteMissionFromDb = (id: string): Promise<void> =>
  idbWrite(STORE_MISSIONS, (os) => os.delete(id), () => {
    lsWrite(LS_MISSIONS_KEY, lsRead<Mission>(LS_MISSIONS_KEY).filter((m) => m.id !== id));
  });

export async function clearAllMissionsFromDb(): Promise<void> {
  try { localStorage.removeItem(LS_MISSIONS_KEY); } catch { /* ignore */ }
  await idbWrite(STORE_MISSIONS, (os) => os.clear());
}

export const loadNfzsFromDb = (): Promise<NoFlyZone[]> => idbReadAll<NoFlyZone>(STORE_NFZ, LS_NFZ_KEY);

export async function saveNfzsToDb(nfzs: NoFlyZone[]): Promise<void> {
  const plain = cloneNfzListFast(nfzs);
  await idbWrite(STORE_NFZ, (os) => { os.clear(); for (const z of plain) os.put(z); }, () => lsWrite(LS_NFZ_KEY, plain));
}
