/**
 * Secure workspace-key cache for sync encryption.
 *
 * Only NON-extractable AES-GCM CryptoKey objects are stored: IndexedDB structured clone keeps them
 * usable for encrypt/decrypt in the main thread and workers while the raw bytes can never be read
 * back by script. Wrapped keys remain on the server; raw key bytes are never persisted.
 *
 * Entries are scoped by viewer npub + workspace + epoch so a different account on the same
 * browser profile cannot use another account's cache.
 */

const DB_NAME = 'flightdeck-sync-enc-keys-v1';
const STORE = 'keys';

export function syncKeyCacheId(viewerNpub, workspaceId, epoch) {
  return `${viewerNpub}|${workspaceId}|${epoch}`;
}

export function createMemoryKeyStore() {
  const map = new Map();
  return {
    kind: 'memory',
    async get(id) { return map.get(id) || null; },
    async put(id, key) { map.set(id, key); },
    async delete(id) { map.delete(id); },
    async clearViewer(viewerNpub) {
      for (const id of [...map.keys()]) if (id.startsWith(`${viewerNpub}|`)) map.delete(id);
    },
    async clearAll() { map.clear(); },
  };
}

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function createIndexedDbKeyStore(factory = globalThis.indexedDB) {
  if (!factory) return createMemoryKeyStore();
  let opened = null;
  const open = () => {
    opened ||= new Promise((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return opened;
  };
  const tx = async (mode, fn) => {
    const db = await open();
    const transaction = db.transaction(STORE, mode);
    const store = transaction.objectStore(STORE);
    const result = await fn(store);
    await new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    return result;
  };
  return {
    kind: 'indexeddb',
    async get(id) {
      const key = await tx('readonly', (store) => request(store.get(id)));
      return key?.type === 'secret' && key.extractable === false ? key : null;
    },
    async put(id, key) {
      if (key?.extractable !== false) throw new Error('Only non-extractable workspace keys may be cached');
      await tx('readwrite', (store) => request(store.put(key, id)));
    },
    async delete(id) { await tx('readwrite', (store) => request(store.delete(id))); },
    async clearViewer(viewerNpub) {
      await tx('readwrite', async (store) => {
        const ids = await request(store.getAllKeys());
        await Promise.all(ids.filter((id) => String(id).startsWith(`${viewerNpub}|`)).map((id) => request(store.delete(id))));
      });
    },
    async clearAll() { await tx('readwrite', (store) => request(store.clear())); },
  };
}
