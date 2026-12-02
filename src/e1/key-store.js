import { E1_ERROR_CODES, E1Error, E1WorkspaceKeyring } from './sdk.js';

// Device custody for E1 workspaces, built on the shared keyring (ENC-02).
//
// Key bytes live only inside `E1WorkspaceKeyring` instances: web code seals,
// opens and runs governance through the keyring's typed methods. There is no
// raw key getter, export or cache in this module.
//
// Persistence is the keyring's protected state: an opaque blob produced by
// `exportProtectedState` with a per-device, non-extractable AES-GCM key as the
// state protector. Its AAD binds (workspace, signed-in identity, device id,
// policy head). The blob lives in its own IndexedDB database, never in the
// workspace Dexie, so sync tables, diagnostics and exports hold no key material.
//
// Each realm (tab or worker) holds one keyring per (identity, workspace),
// imported from the stored blob with the stored generation floor. A newer head
// persisted by another realm is announced on a BroadcastChannel; receivers drop
// their instance and re-import, because the keyring itself refuses to import a
// newer head over a pinned one. Governance (prepare -> persist -> POST -> commit)
// runs under a Web Lock so two tabs never race the same workspace.
//
// The record also carries the sticky "expected encrypted" marker and the
// persisted user lock, which hold without any key material.

const E1_KEYSTORE_DB = 'wm-e1-keystore-v1';
const STORE = 'workspaces';
const DEVICE = 'device';
const SEALED = 'sealed';
const DEVICE_KEY_ID = 'wrap-key';
const DEVICE_ID = 'device-id';
const CUSTODY_CHANNEL = 'wm-e1-custody-v1';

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
  const request = indexedDb.open(name, 2);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
    if (!db.objectStoreNames.contains(DEVICE)) db.createObjectStore(DEVICE, { keyPath: 'id' });
    // Device-sealed governance records (outstanding invite secrets, joining pins).
    if (!db.objectStoreNames.contains(SEALED)) db.createObjectStore(SEALED, { keyPath: 'key' });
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

function recordKey(identity, workspaceId) {
  return `${identity}:${workspaceId}`;
}

function emptyRecord(identity, workspaceId) {
  return {
    key: recordKey(identity, workspaceId), identity, workspace_id: workspaceId, expectation_sources: [],
    state_blob: '', state_generation: 0, state_head: '', floor_generation: 0, updated_at: Date.now(),
  };
}

/** Non-secret header of a protected-state blob: [magic, version, ws, principal, device, generation, head]. */
function blobHeader(blob) {
  try {
    const header = JSON.parse(blob)?.[0];
    if (!Array.isArray(header) || header.length !== 7) throw new Error('shape');
    return { generation: Number(header[5]), head: String(header[6]) };
  } catch {
    throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Protected keyring state is malformed');
  }
}

function sealedAad(kind, identity, workspaceId, id) {
  return new TextEncoder().encode(JSON.stringify(['wm-e1-sealed-v1', kind, identity, workspaceId, id]));
}

/** In-process exclusive lock with the Web Locks `request` shape (tests and single-realm hosts). */
export function createMemoryLocks() {
  const tails = new Map();
  return {
    async request(name, options, callback) {
      const run = typeof options === 'function' ? options : callback;
      const previous = tails.get(name) || Promise.resolve();
      let release;
      const current = new Promise((resolve) => { release = resolve; });
      tails.set(name, previous.then(() => current));
      await previous;
      try {
        return await run({ name });
      } finally {
        release();
      }
    },
  };
}

export function createE1KeyStore({
  indexedDb = globalThis.indexedDB,
  subtle = globalThis.crypto?.subtle,
  dbName = E1_KEYSTORE_DB,
  locks = globalThis.navigator?.locks,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
  KeyringClass = E1WorkspaceKeyring,
} = {}) {
  let dbPromise = null;
  let identity = '';
  let unlocked = false;
  // workspaceId -> { keyring, generation, head } for the current identity.
  const loaded = new Map();
  let channel = null;

  const db = () => {
    if (!indexedDb || !subtle) throw keyringError(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'This browser cannot store workspace keys');
    dbPromise ||= openDb(indexedDb, dbName);
    return dbPromise;
  };

  function dropWorkspace(workspaceId) {
    const entry = loaded.get(workspaceId);
    if (!entry) return;
    entry.keyring.lock();
    loaded.delete(workspaceId);
  }

  function dropAll() {
    for (const workspaceId of [...loaded.keys()]) dropWorkspace(workspaceId);
  }

  function announce(message) {
    try {
      channel?.postMessage(message);
    } catch {
      // Best effort: other realms also re-import inside every governance lock.
    }
  }

  function listen() {
    if (channel || typeof BroadcastChannelImpl !== 'function') return;
    try {
      channel = new BroadcastChannelImpl(`${CUSTODY_CHANNEL}:${dbName}`);
      channel.onmessage = (event) => {
        const message = event?.data || {};
        if (message.identity !== identity) return;
        if (message.type === 'lock') {
          dropAll();
          unlocked = false;
        } else if (message.type === 'state' && message.workspaceId) {
          const entry = loaded.get(message.workspaceId);
          if (entry && (entry.generation !== message.generation || entry.head !== message.head)) dropWorkspace(message.workspaceId);
        }
      };
    } catch {
      channel = null;
    }
  }

  async function deviceKey(create) {
    const handle = await db();
    const existing = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_KEY_ID)));
    if (existing?.key) return existing.key;
    if (!create) return null;
    const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.add({ id: DEVICE_KEY_ID, key }))).catch(() => {});
    // A concurrent tab may have won; always use the stored key.
    const stored = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_KEY_ID)));
    return stored.key;
  }

  async function deviceId() {
    const handle = await db();
    const existing = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_ID)));
    if (existing?.value) return existing.value;
    await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.add({ id: DEVICE_ID, value: globalThis.crypto.randomUUID() }))).catch(() => {});
    const stored = await tx(handle, DEVICE, 'readonly', store => requestToPromise(store.get(DEVICE_ID)));
    return stored.value;
  }

  // Trusted custody: the protector key is non-extractable and never leaves WebCrypto.
  function protector(create) {
    return {
      async protect(plaintext, additionalData) {
        const key = await deviceKey(create);
        if (!key) throw lockedError();
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext));
        const out = new Uint8Array(12 + ct.length);
        out.set(iv, 0);
        out.set(ct, 12);
        return out;
      },
      async unprotect(ciphertext, additionalData) {
        const key = await deviceKey(false);
        if (!key) throw lockedError();
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ciphertext.subarray(0, 12), additionalData }, key, ciphertext.subarray(12)));
      },
    };
  }

  async function binding() {
    if (!identity) throw lockedError();
    return { principal_pubkey: identity, device_id: await deviceId() };
  }

  async function readRecord(workspaceId, identityHex = identity) {
    if (!identityHex) throw lockedError();
    const handle = await db();
    return tx(handle, STORE, 'readonly', store => requestToPromise(store.get(recordKey(identityHex, workspaceId))));
  }

  function requireUnlocked() {
    if (!unlocked || !identity) throw lockedError();
  }

  /** The realm's keyring for a workspace, imported from protected state; null when none is stored. */
  async function load(workspaceId) {
    requireUnlocked();
    const held = loaded.get(workspaceId);
    if (held) return held.keyring;
    const owner = identity;
    const record = await readRecord(workspaceId);
    if (!record?.state_blob) return null;
    const keyring = new KeyringClass();
    await keyring.importProtectedState({
      blob: record.state_blob,
      workspace_uuid: workspaceId,
      protector: protector(false),
      binding: await binding(),
      minimumPolicyGeneration: Number(record.floor_generation) || 0,
    });
    // Identity, lock or a concurrent load may have changed while importing.
    if (identity !== owner || !unlocked) {
      keyring.lock();
      throw lockedError();
    }
    const raced = loaded.get(workspaceId);
    if (raced) {
      keyring.lock();
      return raced.keyring;
    }
    loaded.set(workspaceId, { keyring, generation: Number(record.state_generation), head: record.state_head });
    return keyring;
  }

  async function requireKeyring(workspaceId) {
    const keyring = await load(workspaceId);
    if (!keyring) throw keyringError(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'No verified workspace key on this device');
    return keyring;
  }

  /**
   * Durably stores the keyring's protected state (including any prepared
   * candidate) with a monotonic generation floor. The write is a CAS: an older
   * generation, or the same generation under a different head, is refused.
   */
  async function persist(workspaceId, keyring) {
    requireUnlocked();
    const owner = identity;
    const current = keyring.getWorkspaceStatus(workspaceId);
    // A discarded genesis leaves nothing to protect: clear the stored candidate (never a committed head).
    const empty = current.mode === 'uninitialized' && !current.pending_candidate_id;
    const blob = empty ? '' : await keyring.exportProtectedState({ workspace_uuid: workspaceId, protector: protector(true), binding: await binding() });
    const { generation, head } = empty ? { generation: 0, head: '' } : blobHeader(blob);
    const handle = await db();
    const key = recordKey(owner, workspaceId);
    await tx(handle, STORE, 'readwrite', async (store) => {
      const existing = await requestToPromise(store.get(key));
      if (existing?.state_blob) {
        if (Number(existing.state_generation) > generation) {
          throw keyringError(E1_ERROR_CODES.STALE_EPOCH, 'A newer workspace key state is already stored on this device');
        }
        if (Number(existing.state_generation) === generation && existing.state_head && existing.state_head !== head && !empty) {
          throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Stored workspace key state forks this policy head');
        }
      }
      const base = existing || emptyRecord(owner, workspaceId);
      await requestToPromise(store.put({
        ...base,
        key,
        identity: owner,
        workspace_id: workspaceId,
        expectation_sources: [...new Set([...(base.expectation_sources || []), 'local_keyring'])].sort(),
        state_blob: blob,
        state_generation: generation,
        state_head: head,
        floor_generation: Math.max(Number(base.floor_generation) || 0, generation),
        updated_at: Date.now(),
      }));
    });
    if (loaded.get(workspaceId)?.keyring !== keyring) dropWorkspace(workspaceId);
    loaded.set(workspaceId, { keyring, generation, head });
    announce({ type: 'state', identity: owner, workspaceId, generation, head });
    return keyring.getWorkspaceStatus(workspaceId);
  }

  function publicStatus(workspaceId, record, keyringStatus) {
    if (!keyringStatus) {
      return { workspace_id: workspaceId, state: record?.state_blob ? 'locked' : (record ? 'missing_key' : 'not_enabled'), held_epochs: [] };
    }
    const fenced = keyringStatus.compromise_fence === 'fenced' || keyringStatus.mode === 'encrypted_paused';
    let state = 'missing_key';
    if (keyringStatus.lock_state === 'locked') state = 'locked';
    else if (keyringStatus.lock_state === 'unlocked') state = fenced ? 'fenced' : 'unlocked';
    return {
      workspace_id: workspaceId,
      state,
      mode: keyringStatus.mode,
      compromise_fence: keyringStatus.compromise_fence,
      active_epoch: keyringStatus.active_epoch ? String(keyringStatus.active_epoch) : '',
      active_key_id: keyringStatus.active_key_id,
      policy_generation: keyringStatus.policy_generation ? String(keyringStatus.policy_generation) : '',
      minimum_content_generation: keyringStatus.minimum_content_generation,
      held_epochs: keyringStatus.held_epochs,
      pending_candidate_id: keyringStatus.pending_candidate_id,
    };
  }

  return {
    /** Binds custody to the signed-in identity; keys for other identities stay inaccessible. */
    async unlock(identityHex) {
      if (!HEX64.test(identityHex || '')) throw keyringError(E1_ERROR_CODES.AUTHORITY_CHANGED, 'A signed-in identity is required');
      if (identity && identity !== identityHex) dropAll();
      identity = identityHex;
      unlocked = true;
      listen();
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
      if (identity && identity !== identityHex) dropAll();
      identity = identityHex;
      unlocked = !locked;
      if (locked) dropAll();
      listen();
      return unlocked;
    },

    async lock() {
      dropAll();
      unlocked = false;
      if (!identity) return;
      const handle = await db();
      await tx(handle, DEVICE, 'readwrite', store => requestToPromise(store.put({ id: `lock:${identity}`, at: Date.now() })));
      announce({ type: 'lock', identity });
    },

    /** Sign-out: drops in-memory keys and identity without persisting a lock. */
    forget() {
      dropAll();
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
      // Locked custody cannot tell "no key yet" from "key held": unlock comes first.
      if (!unlocked) return { workspace_id: workspaceId, state: record ? 'locked' : 'not_enabled', held_epochs: [] };
      if (!record?.state_blob) return publicStatus(workspaceId, record, null);
      try {
        const keyring = await load(workspaceId);
        return publicStatus(workspaceId, record, keyring?.getWorkspaceStatus(workspaceId) || null);
      } catch (error) {
        if (error?.code === 'keyring_locked') return publicStatus(workspaceId, record, null);
        return { workspace_id: workspaceId, state: 'verify_failed', held_epochs: [] };
      }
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
        await requestToPromise(store.put({ ...(existing || emptyRecord(identityHex, workspaceId)), expectation_sources: sources, updated_at: Date.now() }));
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

    /** True when this identity holds protected keyring state for the workspace. */
    async hasWorkspace(workspaceId) {
      if (!identity) return false;
      return Boolean((await readRecord(workspaceId))?.state_blob);
    },

    /** Public active epoch (epoch, key_id, generation); throws when no unlocked active key is held. */
    async getActiveEpoch(workspaceId) {
      const keyring = await requireKeyring(workspaceId);
      const status = keyring.getWorkspaceStatus(workspaceId);
      if (status.lock_state !== 'unlocked') throw keyringError(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Active epoch key is not held');
      return { epoch: String(status.active_epoch), key_id: status.active_key_id, policy_generation: String(status.policy_generation) };
    },

    /** Encrypts one revision under the verified active epoch (keyring-held key). */
    async sealContent(input) {
      const keyring = await requireKeyring(input.workspace_uuid);
      return keyring.encryptWithActiveEpoch(input);
    },

    /** Opens one container with the held key for its epoch; the signed digest is mandatory. */
    async openContent({ workspace_uuid: workspaceId, epoch, key_id: keyId = '', containerBytes, expectedContext, expectedContentDigest }) {
      const keyring = await requireKeyring(workspaceId);
      // Hygiene (G6): a container naming the active epoch must name the held active key id.
      const held = keyring.getWorkspaceStatus(workspaceId);
      if (keyId && String(held.active_epoch) === String(epoch) && held.active_key_id && held.active_key_id !== keyId) {
        throw keyringError(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Container key id does not match the held key for its epoch');
      }
      return keyring.decryptForWorkspace({ workspace_uuid: workspaceId, epoch: String(epoch), containerBytes, expectedContext, expectedContentDigest });
    },

    /**
     * Runs one governance operation for a workspace under an exclusive cross-tab
     * lock. `fn` receives the realm keyring (re-imported inside the lock; a fresh
     * one, or `adopt`, when nothing is stored yet) and `persist()`, which must be
     * awaited before any network POST of a prepared change and again after
     * commit or install.
     */
    async withGovernance(workspaceId, fn, { adopt = null } = {}) {
      requireUnlocked();
      if (!locks || typeof locks.request !== 'function') {
        throw keyringError(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'This browser cannot safely coordinate workspace keys across tabs');
      }
      const owner = identity;
      return locks.request(`wm-e1-governance:${dbName}:${owner}:${workspaceId}`, { mode: 'exclusive' }, async () => {
        if (identity !== owner) throw lockedError();
        dropWorkspace(workspaceId);
        const stored = await load(workspaceId);
        if (stored && adopt) throw keyringError(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'This device already holds keys for this workspace');
        const keyring = stored || adopt || new KeyringClass();
        return fn({
          keyring,
          identityHex: owner,
          persist: () => {
            if (identity !== owner) throw lockedError();
            return persist(workspaceId, keyring);
          },
        });
      });
    },

    /**
     * Device-sealed governance record (an outstanding invite secret or a joining
     * pin). Sealed with the non-extractable device key; AAD binds the identity,
     * workspace, kind and id. Never synced or exported.
     */
    async saveSealed(kind, workspaceId, id, value) {
      requireUnlocked();
      const ct = await protector(true).protect(new TextEncoder().encode(JSON.stringify(value)), sealedAad(kind, identity, workspaceId, id));
      const handle = await db();
      await tx(handle, SEALED, 'readwrite', store => requestToPromise(store.put({
        key: `${identity}:${workspaceId}:${kind}:${id}`, identity, workspace_id: workspaceId, kind, id, ct, updated_at: Date.now(),
      })));
    },

    async listSealed(kind, workspaceId) {
      requireUnlocked();
      const handle = await db();
      const rows = await tx(handle, SEALED, 'readonly', store => requestToPromise(store.getAll()));
      const out = [];
      for (const row of rows) {
        if (row?.identity !== identity || row.workspace_id !== workspaceId || row.kind !== kind) continue;
        try {
          const plain = await protector(false).unprotect(row.ct, sealedAad(kind, identity, workspaceId, row.id));
          out.push({ id: row.id, value: JSON.parse(new TextDecoder().decode(plain)) });
        } catch {
          // A record that does not open under this identity and device is ignored, never trusted.
        }
      }
      return out;
    },

    async deleteSealed(kind, workspaceId, id) {
      requireUnlocked();
      const handle = await db();
      await tx(handle, SEALED, 'readwrite', store => requestToPromise(store.delete(`${identity}:${workspaceId}:${kind}:${id}`)));
    },

    /** Passphrase-protected offline recovery backup of this workspace (shared keyring format). */
    async exportRecoveryBackup(workspaceId, passphrase) {
      const keyring = await requireKeyring(workspaceId);
      return keyring.exportOfflineRecoveryBackup(passphrase, workspaceId);
    },

    /**
     * Restores an offline recovery backup into this device's custody. A stored
     * floor above the backup's head, or keys already held, refuses the restore.
     */
    async importRecoveryBackup(blob, passphrase) {
      requireUnlocked();
      const keyring = new KeyringClass();
      const status = await keyring.importOfflineRecoveryBackup(blob, passphrase);
      const workspaceId = status.workspace_uuid;
      try {
        return await this.withGovernance(workspaceId, async ({ persist }) => {
          const record = await readRecord(workspaceId);
          if (Number(record?.floor_generation || 0) > Number(status.policy_generation)) {
            throw keyringError(E1_ERROR_CODES.STALE_EPOCH, 'This backup is older than the workspace state this device has already seen');
          }
          return { workspaceId, status: await persist() };
        }, { adopt: keyring });
      } finally {
        if (loaded.get(workspaceId)?.keyring !== keyring) keyring.lock();
      }
    },
  };
}
