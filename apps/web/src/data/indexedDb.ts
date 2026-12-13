import type { Mission, NoFlyZone } from '@open-wayline/core';

const DB_NAME = 'openwayline_db';
const DB_VERSION = 1;
const STORE_MISSIONS = 'missions';
const STORE_NFZ = 'no_fly_zones';

const LS_MISSIONS_KEY = 'openwayline:missions:fallback';
const LS_NFZ_KEY = 'openwayline:nfz:fallback';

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

    const timer = window.setTimeout(() => {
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
      };
      request.onsuccess = () => {
        window.clearTimeout(timer);
        finish(request.result);
      };
      request.onerror = () => {
        window.clearTimeout(timer);
        dbPromise = null;
        finish(null);
      };
      request.onblocked = () => {
        window.clearTimeout(timer);
        dbPromise = null;
        finish(null);
      };
    } catch {
      window.clearTimeout(timer);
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
