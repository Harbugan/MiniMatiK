/**
 * MiniMatik — Reliable Local Project Storage (IndexedDB + In-Memory Test Adapter)
 *
 * Stores named MiniMatik projects locally as validated `.mmt` binary archives
 * using IndexedDB (avoids localStorage's ~5MB UTF-16 limit for audio samples).
 *
 * Explicit reliability & honesty guarantees:
 * - Maps QuotaExceededError, Safari private-browsing/disabled IndexedDB, and
 *   I/O errors into structured, actionable ProjectStorageError messages.
 * - Reports honest browser storage persistence/quota health and explicitly warns
 *   that Safari may evict local browser storage — always recommends `.mmt` export
 *   for archival backup.
 */

const DB_NAME = 'minimatik_projects_v1';
const DB_VERSION = 1;
const STORE_NAME = 'projects';

export class ProjectStorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectStorageError';
    this.code = code;
  }
}

export function mapStorageError(err, fallbackMsg = 'Local storage operation failed.') {
  if (err instanceof ProjectStorageError) return err;
  const name = err?.name || '';
  const msg = String(err?.message || '');
  if (name === 'QuotaExceededError' || /quota|storage full|disk full/i.test(msg)) {
    return new ProjectStorageError(
      'QUOTA_EXCEEDED',
      'Local browser storage is full. Export a .mmt backup file or delete older local projects.'
    );
  }
  if (name === 'SecurityError' || name === 'InvalidStateError' || /private|disabled|blocked/i.test(msg)) {
    return new ProjectStorageError(
      'STORAGE_UNAVAILABLE',
      'Local storage is unavailable in this browser context (e.g. Private Browsing). Use EXPORT .MMT to save safely.'
    );
  }
  return new ProjectStorageError('STORAGE_ERROR', msg || fallbackMsg);
}

/**
 * In-memory storage adapter with optional simulated quota/failure injection for automated tests.
 */
export function createMemoryStorageAdapter({ maxBytes = Infinity, failMode = null } = {}) {
  const map = new Map();
  let currentFailMode = failMode;

  function totalUsedBytes(excludeId = null) {
    let total = 0;
    for (const [k, rec] of map.entries()) {
      if (k === excludeId) continue;
      total += rec.byteSize || rec.mmtBytes?.byteLength || 0;
    }
    return total;
  }

  return {
    setFailMode(mode) {
      currentFailMode = mode;
    },
    isSupported() {
      return currentFailMode !== 'UNAVAILABLE';
    },
    async put(record) {
      if (currentFailMode === 'UNAVAILABLE') {
        const e = new Error('IndexedDB disabled');
        e.name = 'SecurityError';
        throw e;
      }
      const nextBytes = record.byteSize || record.mmtBytes?.byteLength || 0;
      if (currentFailMode === 'QUOTA' || totalUsedBytes(record.id) + nextBytes > maxBytes) {
        const e = new Error('QuotaExceededError');
        e.name = 'QuotaExceededError';
        throw e;
      }
      map.set(record.id, {
        ...record,
        mmtBytes: record.mmtBytes instanceof Uint8Array ? record.mmtBytes.slice() : record.mmtBytes
      });
      return record;
    },
    async get(id) {
      if (currentFailMode === 'UNAVAILABLE') {
        const e = new Error('IndexedDB disabled');
        e.name = 'SecurityError';
        throw e;
      }
      const rec = map.get(id);
      if (!rec) return null;
      return {
        ...rec,
        mmtBytes: rec.mmtBytes instanceof Uint8Array ? rec.mmtBytes.slice() : rec.mmtBytes
      };
    },
    async getAll() {
      if (currentFailMode === 'UNAVAILABLE') {
        const e = new Error('IndexedDB disabled');
        e.name = 'SecurityError';
        throw e;
      }
      return Array.from(map.values()).map((rec) => ({
        id: rec.id,
        name: rec.name,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        byteSize: rec.byteSize,
        loadedSampleCount: rec.loadedSampleCount,
        songBlockCount: rec.songBlockCount,
        bpm: rec.bpm
      }));
    },
    async delete(id) {
      if (currentFailMode === 'UNAVAILABLE') {
        const e = new Error('IndexedDB disabled');
        e.name = 'SecurityError';
        throw e;
      }
      return map.delete(id);
    },
    async getHealth() {
      return {
        supported: currentFailMode !== 'UNAVAILABLE',
        persisted: false,
        usageBytes: totalUsedBytes(),
        quotaBytes: Number.isFinite(maxBytes) ? maxBytes : null
      };
    }
  };
}

/**
 * Browser IndexedDB adapter for local project persistence.
 */
function createIndexedDbAdapter() {
  let dbPromise = null;

  function isSupported() {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  }

  function openDb() {
    if (!isSupported()) {
      return Promise.reject(
        new ProjectStorageError(
          'STORAGE_UNAVAILABLE',
          'IndexedDB is not supported in this browser. Use EXPORT .MMT to save files.'
        )
      );
    }
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(mapStorageError(req.error, 'Could not open local project database.'));
        };
      } catch (err) {
        dbPromise = null;
        reject(mapStorageError(err, 'Could not open local project database.'));
      }
    });

    return dbPromise;
  }

  async function runTx(mode, executor) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);
        let result;
        const req = executor(store);
        if (req) {
          req.onsuccess = () => { result = req.result; };
          req.onerror = () => reject(mapStorageError(req.error));
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(mapStorageError(tx.error));
        tx.onabort = () => reject(mapStorageError(tx.error || new Error('Transaction aborted')));
      } catch (err) {
        reject(mapStorageError(err));
      }
    });
  }

  return {
    isSupported,
    async put(record) {
      await runTx('readwrite', (store) => store.put(record));
      return record;
    },
    async get(id) {
      const rec = await runTx('readonly', (store) => store.get(id));
      if (!rec) return null;
      const bytes = rec.mmtBytes instanceof Uint8Array
        ? rec.mmtBytes
        : (rec.mmtBytes instanceof ArrayBuffer ? new Uint8Array(rec.mmtBytes) : null);
      return { ...rec, mmtBytes: bytes };
    },
    async getAll() {
      const all = await runTx('readonly', (store) => store.getAll());
      if (!Array.isArray(all)) return [];
      return all.map((rec) => ({
        id: rec.id,
        name: rec.name,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        byteSize: rec.byteSize || rec.mmtBytes?.byteLength || 0,
        loadedSampleCount: rec.loadedSampleCount || 0,
        songBlockCount: rec.songBlockCount || 0,
        bpm: rec.bpm || 120
      }));
    },
    async delete(id) {
      await runTx('readwrite', (store) => store.delete(id));
      return true;
    },
    async getHealth() {
      let persisted = false;
      let usageBytes = null;
      let quotaBytes = null;
      try {
        if (typeof navigator !== 'undefined' && navigator.storage) {
          if (typeof navigator.storage.persisted === 'function') {
            persisted = await navigator.storage.persisted();
          }
          if (typeof navigator.storage.estimate === 'function') {
            const est = await navigator.storage.estimate();
            usageBytes = Number.isFinite(est?.usage) ? est.usage : null;
            quotaBytes = Number.isFinite(est?.quota) ? est.quota : null;
          }
        }
      } catch (_) {}
      return {
        supported: isSupported(),
        persisted,
        usageBytes,
        quotaBytes
      };
    }
  };
}

export function createProjectStorage({ adapter = null } = {}) {
  const backend = adapter || createIndexedDbAdapter();

  async function listProjects() {
    try {
      const items = await backend.getAll();
      return items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    } catch (err) {
      throw mapStorageError(err, 'Could not list local projects.');
    }
  }

  async function saveProject({ id = null, name, mmtBytes, manifest = null }) {
    if (!(mmtBytes instanceof Uint8Array) || mmtBytes.byteLength === 0) {
      throw new ProjectStorageError('INVALID_PAYLOAD', 'Cannot save an empty project archive.');
    }
    const now = Date.now();
    const recordId = id || `proj_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const existing = id ? await backend.get(id).catch(() => null) : null;

    const record = {
      id: recordId,
      name: (name && String(name).trim()) || 'Untitled Project',
      createdAt: existing?.createdAt || manifest?.createdAt || now,
      updatedAt: now,
      byteSize: mmtBytes.byteLength,
      loadedSampleCount: manifest?.loadedSampleCount ?? 0,
      songBlockCount: manifest?.songBlockCount ?? 0,
      bpm: manifest?.bpm ?? 120,
      mmtBytes: mmtBytes.slice()
    };

    try {
      await backend.put(record);
    } catch (err) {
      throw mapStorageError(err, 'Failed to save project locally.');
    }

    return {
      id: record.id,
      name: record.name,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      byteSize: record.byteSize,
      loadedSampleCount: record.loadedSampleCount,
      songBlockCount: record.songBlockCount,
      bpm: record.bpm
    };
  }

  async function loadProject(id) {
    if (!id) {
      throw new ProjectStorageError('INVALID_ID', 'No project ID specified.');
    }
    try {
      const rec = await backend.get(id);
      if (!rec || !(rec.mmtBytes instanceof Uint8Array)) {
        throw new ProjectStorageError(
          'NOT_FOUND',
          'Project was not found in local storage (it may have been deleted or evicted by Safari).'
        );
      }
      return rec;
    } catch (err) {
      throw mapStorageError(err, 'Could not load project from local storage.');
    }
  }

  async function deleteProject(id) {
    if (!id) return false;
    try {
      return await backend.delete(id);
    } catch (err) {
      throw mapStorageError(err, 'Could not delete local project.');
    }
  }

  async function getStorageHealth() {
    try {
      const health = await backend.getHealth();
      return {
        ...health,
        evictionNotice: health.persisted
          ? 'Browser persistent storage granted · still export .mmt backups.'
          : 'Safari/browser may evict local storage · export .mmt files for backup.'
      };
    } catch (_) {
      return {
        supported: false,
        persisted: false,
        usageBytes: null,
        quotaBytes: null,
        evictionNotice: 'Local storage unavailable · use EXPORT .MMT.'
      };
    }
  }

  return {
    listProjects,
    saveProject,
    loadProject,
    deleteProject,
    getStorageHealth
  };
}
