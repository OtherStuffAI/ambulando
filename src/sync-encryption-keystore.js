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
const PIN_STORE = 'pins';

export function syncKeyCacheId(viewerNpub, workspaceId, epoch) {
  return `${viewerNpub}|${workspaceId}|${epoch}`;
}

export function createMemoryKeyStore() {
  const map = new Map();
  const pins = new Map();
  return {
    kind: 'memory',
    async getPin(id) { return pins.get(id) || null; },
    async putPin(id, pin) { const prior = pins.get(id); if (!prior || pin.epoch >= prior.epoch) pins.set(id, { enabled: true, epoch: pin.epoch }); },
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
      const req = factory.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const names = req.result.objectStoreNames;
        if (!names.contains(STORE)) req.result.createObjectStore(STORE);
        if (!names.contains(PIN_STORE)) req.result.createObjectStore(PIN_STORE);
      };
      req.onsuccess = () => {
        // Yield to a newer schema in another tab instead of blocking its upgrade.
        req.result.onversionchange = () => { req.result.close(); opened = null; };
        resolve(req.result);
      };
      req.onerror = () => { opened = null; reject(req.error); };
      // An older tab still holding v1 open must not hang status resolution; callers treat this as "no cache".
      req.onblocked = () => { opened = null; reject(new Error('sync key store upgrade is blocked by another tab')); };
    });
    return opened;
  };
  const tx = async (mode, fn, storeName = STORE) => {
    const db = await open();
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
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
    // "This workspace is encrypted" pins survive sign-out on purpose: a later server answer of
    // "not encrypted" must still be refused. They carry no key material.
    async getPin(id) {
      const pin = await tx('readonly', (store) => request(store.get(id)), PIN_STORE);
      return pin?.enabled === true && Number.isInteger(pin.epoch) ? pin : null;
    },
    async putPin(id, pin) {
      await tx('readwrite', async (store) => {
        const prior = await request(store.get(id));
        if (!prior || pin.epoch >= prior.epoch) await request(store.put({ enabled: true, epoch: pin.epoch }, id));
      }, PIN_STORE);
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
