import { E1_ERROR_CODES, E1Error, computeKeyCommitment, constantTimeStringEqual } from './sdk.js';

// Device custody for E1 workspace epoch keys. Lives in its own IndexedDB
// database so the shared workspace Dexie schema, sync tables, diagnostics and
// exports never contain key material. Each epoch key is wrapped with AES-GCM
// under a per-device non-extractable CryptoKey; additional data binds the
// wrapped key to (identity, workspace, epoch, key_id). Plaintext keys exist
// only inside `withEpochKey` callbacks and the in-memory unwrap cache, which
// `lock()` zeroes.
//
// Keys only arrive through `installVerifiedEpochKeys`, which the governance
// adapter calls after the shared keyring verifies grants/epochs/policy. This
// module re-checks commit(K) but is not itself a trust decision.

const E1_KEYSTORE_DB = 'wm-e1-keystore-v1';
const STORE = 'workspaces';
const DEVICE = 'device';
const DEVICE_KEY_ID = 'wrap-key';
const WRAP_LABEL = 'wm-e1-device-wrap-v1';

const HEX64 = /^[0-9a-f]{64}$/;

function keyringError(code, message) {
  return new E1Error(code, message);
}

function lockedError() {
  const error = new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keys are locked on this device');
  // Distinguishes "unlock needed" from "never granted" for row states.
  Object.defineProperty(error, 'code', { value: 'keyring_locked' });
  return error;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDb(indexedDb, name) {
  const request = indexedDb.open(name, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
    if (!db.objectStoreNames.contains(DEVICE)) db.createObjectStore(DEVICE, { keyPath: 'id' });
  };
  return requestToPromise(request);
}

async function tx(db, storeName, mode, fn) {
  const transaction = db.transaction(storeName, mode);
  const done = new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('E1 key store transaction aborted'));
  });
  const result = await fn(transaction.objectStore(storeName));
  await done;
  return result;
}

function aad(identity, workspaceId, epoch, keyId) {
  return new TextEncoder().encode(JSON.stringify([WRAP_LABEL, identity, workspaceId, String(epoch), keyId]));
}

function recordKey(identity, workspaceId) {
  return `${identity}:${workspaceId}`;
}

function publicEpoch(entry) {
  return { epoch: entry.epoch, key_id: entry.key_id, key_commitment: entry.key_commitment, epoch_manifest_digest: entry.epoch_manifest_digest };
}

export function createE1KeyStore({ indexedDb = globalThis.indexedDB, subtle = globalThis.crypto?.subtle, dbName = E1_KEYSTORE_DB } = {}) {
  let dbPromise = null;
  let identity = '';
  let unlocked = false;
  const cache = new Map();

  const db = () => {
    if (!indexedDb || !subtle) throw keyringError(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'This browser cannot store workspace keys');
    dbPromise ||= openDb(indexedDb, dbName);
    return dbPromise;
  };

  async function deviceKey(create) {
    const handle = await db();
    const existing = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_KEY_ID)));
    if (existing?.key) return existing.key;
    if (!create) return null;
    const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.add({ id: DEVICE_KEY_ID, key })));
    // A concurrent tab may have won; always use the stored key.
    const stored = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_KEY_ID)));
    return stored.key;
  }

  async function readRecord(workspaceId) {
    if (!identity) throw lockedError();
    const handle = await db();
    return tx(handle, STORE, 'readonly', store => requestToPromise(store.get(recordKey(identity, workspaceId))));
  }

  function requireUnlocked() {
    if (!unlocked || !identity) throw lockedError();
  }

  function zeroCache() {
    for (const bytes of cache.values()) bytes.fill(0);
    cache.clear();
  }

  return {
    /** Binds custody to the signed-in identity; keys for other identities stay inaccessible. */
    async unlock(identityHex) {
      if (!HEX64.test(identityHex || '')) throw keyringError(E1_ERROR_CODES.AUTHORITY_CHANGED, 'A signed-in identity is required');
      if (identity && identity !== identityHex) zeroCache();
      identity = identityHex;
      unlocked = true;
      const handle = await db();
      await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.delete(`lock:${identityHex}`)));
    },

    /**
     * Session binding: unlocks for the signed-in identity unless the user locked
     * custody. The lock is persisted so every tab and worker honours it.
     */
    async ensureIdentity(identityHex) {
      if (!HEX64.test(identityHex || '')) return false;
      const handle = await db();
      const locked = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(`lock:${identityHex}`)));
      if (identity && identity !== identityHex) zeroCache();
      identity = identityHex;
      unlocked = !locked;
      if (locked) zeroCache();
      return unlocked;
    },

    async lock() {
      zeroCache();
      unlocked = false;
      if (!identity) return;
      const handle = await db();
      await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.put({ id: `lock:${identity}`, at: Date.now() })));
    },

    /** Sign-out: drops in-memory keys and identity without persisting a lock. */
    forget() {
      zeroCache();
      identity = '';
      unlocked = false;
    },

    /** Identity this custody instance is bound to (public key hex, not secret). */
    currentIdentity() {
      return identity;
    },

    isUnlocked() {
      return unlocked && Boolean(identity);
    },

    /** Public status only: never key bytes. */
    async status(workspaceId) {
      if (!identity) return { workspace_id: workspaceId, state: 'locked', held_epochs: [] };
      const record = await readRecord(workspaceId);
      if (!record) return { workspace_id: workspaceId, state: 'not_enabled', held_epochs: [] };
      return {
        workspace_id: workspaceId,
        state: !record.active ? 'missing_key' : (unlocked ? 'unlocked' : 'locked'),
        active_epoch: record.active?.epoch || '',
        policy_generation: record.active?.policy_generation || '',
        held_epochs: Object.keys(record.epochs).sort((a, b) => Number(a) - Number(b)),
        pins: record.pins,
      };
    },

    /**
     * Records that the server returned encrypted rows for this workspace. With no
     * keys held, writes then refuse (missing key) instead of sending plaintext.
     */
    async markEncryptedObserved(workspaceId) {
      if (!identity) return;
      await this.markEncryptedExpected(identity, workspaceId, 'observed_row');
    },

    /**
     * Sticky expectation for (identity, workspace) from any encrypted signal: a
     * local pin, an invite anchor, an observed E1 row or a server-advertised
     * encrypted mode. Independent of custody lock and build flags; only an
     * explicit local leave-and-wipe may remove it.
     */
    async markEncryptedExpected(identityHex, workspaceId, source) {
      if (!HEX64.test(identityHex || '') || !workspaceId) throw keyringError(E1_ERROR_CODES.AUTHORITY_CHANGED, 'A signed-in identity is required');
      const handle = await db();
      const key = recordKey(identityHex, workspaceId);
      await tx(handle, STORE, 'readwrite', async (store) => {
        const existing = await requestToPromise(store.get(key));
        const sources = [...new Set([...(existing?.expectation_sources || []), String(source || 'unspecified')])].sort();
        if (existing && sources.length === (existing.expectation_sources || []).length) return;
        await requestToPromise(store.put(existing ? { ...existing, expectation_sources: sources } : {
          key, identity: identityHex, workspace_id: workspaceId, active: null, pins: null, holders: [], epochs: {},
          expectation_sources: sources, updated_at: Date.now(),
        }));
      });
    },

    /** True when this device holds any E1 state for any identity (cheap guard for scans). */
    async hasAnyState() {
      if (!indexedDb || !subtle) return false;
      const handle = await db();
      return (await tx(handle, STORE, 'readonly', store => requestToPromise(store.count()))) > 0;
    },

    /** Workspace ids this identity expects to be encrypted (no key material). */
    async listExpectedWorkspaces(identityHex) {
      if (!HEX64.test(identityHex || '') || !indexedDb || !subtle) return [];
      const handle = await db();
      const records = await tx(handle, STORE, 'readonly', store => requestToPromise(store.getAll()));
      return records.filter((record) => record?.identity === identityHex).map((record) => record.workspace_id).sort();
    },

    /**
     * Expected encryption for (identity, workspace), independent of lock state or
     * build flags: once pinned or observed, a workspace never reverts to plaintext.
     */
    async expectsEncryption(identityHex, workspaceId) {
      // Without IndexedDB/WebCrypto this device can hold no E1 state at all.
      if (!HEX64.test(identityHex || '') || !workspaceId || !indexedDb || !subtle) return false;
      const handle = await db();
      return Boolean(await tx(handle, STORE, 'readonly', store => requestToPromise(store.get(recordKey(identityHex, workspaceId)))));
    },

    async hasWorkspace(workspaceId) {
      if (!identity) return false;
      return Boolean(await readRecord(workspaceId));
    },

    async getActiveEpoch(workspaceId) {
      requireUnlocked();
      const record = await readRecord(workspaceId);
      if (!record?.active) throw keyringError(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No verified workspace key on this device');
      if (!record.epochs[record.active.epoch]) throw keyringError(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Active epoch key is not held');
      return { ...record.active };
    },

    async withEpochKey(workspaceId, epoch, keyId, fn) {
      requireUnlocked();
      const cacheKey = `${identity}:${workspaceId}:${epoch}:${keyId}`;
      let bytes = cache.get(cacheKey);
      if (!bytes) {
        const record = await readRecord(workspaceId);
        const entry = record?.epochs?.[String(epoch)];
        if (!entry) throw keyringError(E1_ERROR_CODES.MISSING_EPOCH_KEY, `Epoch ${epoch} key is not held`);
        if (entry.key_id !== keyId) throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'key_id does not match the held epoch key');
        const wrapKey = await deviceKey(false);
        if (!wrapKey) throw lockedError();
        const plain = await subtle.decrypt(
          { name: 'AES-GCM', iv: entry.wrapped.iv, additionalData: aad(identity, workspaceId, epoch, keyId) },
          wrapKey,
          entry.wrapped.ct,
        );
        bytes = new Uint8Array(plain);
        cache.set(cacheKey, bytes);
      }
      // Hand the callback a copy so it cannot corrupt or retain the cached key.
      const copy = bytes.slice();
      try {
        return await fn(copy);
      } finally {
        copy.fill(0);
      }
    },

    /**
     * Persists keys and pins produced by verified keyring operations. Each key's
     * commitment is recomputed; any mismatch rejects the whole install.
     */
    async installVerifiedEpochKeys(workspaceId, { active, pins, epochs, holders = [] }) {
      requireUnlocked();
      if (!active?.epoch || !active?.key_id || !Array.isArray(epochs) || !epochs.length) {
        throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Verified install requires an active epoch and keys');
      }
      const wrapKey = await deviceKey(true);
      const wrappedEntries = {};
      for (const entry of epochs) {
        const commitment = await computeKeyCommitment(entry.keyBytes, workspaceId, String(entry.epoch), entry.key_id);
        if (!constantTimeStringEqual(commitment, entry.key_commitment)) {
          throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Key commitment mismatch for epoch ${entry.epoch}`);
        }
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const ct = await subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: aad(identity, workspaceId, entry.epoch, entry.key_id) },
          wrapKey,
          entry.keyBytes,
        );
        wrappedEntries[String(entry.epoch)] = { ...publicEpoch(entry), epoch: String(entry.epoch), wrapped: { iv, ct: new Uint8Array(ct) } };
      }
      const handle = await db();
      const key = recordKey(identity, workspaceId);
      await tx(handle, STORE, 'readwrite', async (store) => {
        const existing = await requestToPromise(store.get(key));
        const merged = { ...(existing?.epochs || {}) };
        for (const [epoch, entry] of Object.entries(wrappedEntries)) {
          const held = merged[epoch];
          if (held && (held.key_id !== entry.key_id || held.epoch_manifest_digest !== entry.epoch_manifest_digest)) {
            throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Equivocation: epoch ${epoch} already pinned to a different key`);
          }
          merged[epoch] = held || entry;
        }
        if (existing?.active && Number(active.epoch) < Number(existing.active.epoch)) {
          throw keyringError(E1_ERROR_CODES.STALE_EPOCH, 'Active epoch cannot move backwards');
        }
        await requestToPromise(store.put({
          key,
          identity,
          workspace_id: workspaceId,
          active: { epoch: String(active.epoch), key_id: active.key_id, policy_generation: String(active.policy_generation) },
          pins: pins || existing?.pins || null,
          holders: [...new Set([...(existing?.holders || []), ...holders])].sort(),
          epochs: merged,
          updated_at: Date.now(),
        }));
      });
      for (const entry of epochs) entry.keyBytes.fill(0);
      return this.status(workspaceId);
    },
  };
}
