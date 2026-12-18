import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALICE, BOB, CHANNEL, MARKER, WS, configureViewer, makeWorkspaceState, stateFor,
} from './helpers/sync-enc-fixture.js';
import {
  SYNC_UNREADABLE_BODY, SyncEncryptionUnsupportedError, SyncKeyUnavailableError, SyncPlaintextRejectedError,
  assertSyncEncryptedRequest, assertSyncUploadBytes, buildKeyWraps, clearSyncEncryptionKeys, containsUnopenedSyncRecord,
  getSyncEncryptionStatus, getWorkspaceKey, guardSyncEncryptedRequest, newSyncRecordId, openSyncEncryptedPayload,
  prepareRotation, registerSyncPreparedObject, sealDoc, sealFileBytes, sealMessage, sealTask, openFileBytes,
  syncStoragePrepareBody,
} from '../src/sync-encryption-runtime.js';
import { createIndexedDbKeyStore, createMemoryKeyStore } from '../src/sync-encryption-keystore.js';
import { importWorkspaceKey, hasSyncBlobMagic } from '../src/crypto/sync-encryption.js';

const path = (rest) => `https://tower.example/api/v4/flightdeck-pg/workspaces/${WS}${rest}`;

describe('sync encryption runtime', () => {
  let world;
  beforeEach(async () => {
    world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
  });

  it('treats an absent route (null) as plaintext legacy and non-UUID ids without probing', async () => {
    const probe = vi.fn(async () => null);
    configureViewer(ALICE, probe);
    expect((await getSyncEncryptionStatus(WS)).enabled).toBe(false);
    expect((await getSyncEncryptionStatus('workspace-1')).enabled).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1); // only the UUID id probed; legacy result is then cached
    await getSyncEncryptionStatus(WS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await guardSyncEncryptedRequest(path('/channels/c/messages'), 'POST', { body: MARKER })).toMatchObject({ enabled: false });
  });

  it('propagates a state failure instead of assuming plaintext', async () => {
    configureViewer(ALICE, async () => { throw new Error('offline'); });
    await expect(getSyncEncryptionStatus(WS)).rejects.toThrow('offline');
    await expect(guardSyncEncryptedRequest(path('/channels/c/messages'), 'POST', { body: MARKER })).rejects.toThrow('offline');
  });

  it('unwraps keys into non-extractable CryptoKeys and persists only those', async () => {
    const status = await getSyncEncryptionStatus(WS);
    expect(status).toMatchObject({ enabled: true, epoch: 1 });
    const key = await getWorkspaceKey(WS, 1);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    const idb = createIndexedDbKeyStore(indexedDB);
    await idb.put('v|w|1', key);
    expect((await idb.get('v|w|1')).extractable).toBe(false);
    await expect(idb.put('x', await crypto.subtle.importKey('raw', world.keyBytes.get(1), { name: 'AES-GCM' }, true, ['encrypt']))).rejects.toThrow();
  });

  it('isolates cached keys per viewer and clears them on sign-out', async () => {
    await getSyncEncryptionStatus(WS);
    await getWorkspaceKey(WS, 1);
    await clearSyncEncryptionKeys(ALICE.npub);
    configureViewer(BOB, async () => stateFor(world, BOB, { my_keys: [] }));
    await getSyncEncryptionStatus(WS);
    await expect(getWorkspaceKey(WS, 1, { allowRefresh: false })).rejects.toBeInstanceOf(SyncKeyUnavailableError);
  });

  it('seals a message so the marker is absent, and opens it for another member', async () => {
    const sealed = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: newSyncRecordId(), body: `hello ${MARKER}`, metadata: { label: MARKER } });
    expect(JSON.stringify(sealed)).not.toContain(MARKER);
    expect(sealed.signedBody).toMatch(/^nstack-sync-v1:[0-9a-f]{64}$/);
    const id = newSyncRecordId();
    const s2 = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: `hello ${MARKER}`, metadata: { a: 1 } });
    const row = { id, channel_id: CHANNEL, workspace_id: WS, body: '[encrypted]', metadata: { sync_enc: s2.enc, server: true }, row_version: 3 };
    configureViewer(BOB, async () => stateFor(world, BOB));
    const opened = await openSyncEncryptedPayload(path('/channels/' + CHANNEL + '/messages'), { messages: [row] });
    expect(opened.messages[0]).toMatchObject({ body: `hello ${MARKER}`, sync_enc_state: 'open', row_version: 3 });
    expect(opened.messages[0].metadata).toEqual({ server: true, a: 1 });
    expect(containsUnopenedSyncRecord(opened)).toBe(false);
  });

  it('opens docs and tasks by trying types, and refuses an envelope moved to another record', async () => {
    const taskId = newSyncRecordId(); const docId = newSyncRecordId();
    const task = await sealTask({ workspaceId: WS, channelId: CHANNEL, taskId, title: `T ${MARKER}`, description: 'd', metadata: { board_order: 2 } });
    const doc = await sealDoc({ workspaceId: WS, channelId: CHANNEL, docId, title: `D ${MARKER}` });
    const out = await openSyncEncryptedPayload(path('/sync'), {
      tasks: [{ id: taskId, channel_id: CHANNEL, title: '[encrypted]', metadata: { sync_enc: task } }],
      docs: [{ id: docId, channel_id: CHANNEL, title: '[encrypted]', metadata: { sync_enc: doc } }],
      moved: [{ id: newSyncRecordId(), channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: task } }],
    });
    expect(out.tasks[0]).toMatchObject({ title: `T ${MARKER}`, description: 'd', metadata: { board_order: 2 } });
    expect(out.docs[0]).toMatchObject({ title: `D ${MARKER}` });
    expect(out.docs[0].summary).toBeUndefined(); // the body is a separate sealed blob (contract 4.7.1)
    expect(out.moved[0]).toMatchObject({ body: SYNC_UNREADABLE_BODY, sync_enc_state: 'unreadable' });
    expect(JSON.stringify(out.moved)).not.toContain('"ct"');
  });

  it('waits (throws) when the epoch key is missing and never returns ciphertext or plaintext', async () => {
    const world2 = await makeWorkspaceState({ epochs: [1, 2], members: [ALICE] });
    const id = newSyncRecordId();
    configureViewer(ALICE, async () => stateFor(world2, ALICE, { epoch: 1, my_keys: world2.wraps.get(ALICE.npub).filter((k) => k.epoch === 1) }));
    await getSyncEncryptionStatus(WS);
    const { enc } = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: 'x', metadata: {} });
    const forged = { ...enc, epoch: 2 }; // sealed for an epoch this member holds no key for
    await expect(openSyncEncryptedPayload(path('/messages'), { message: { id, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: forged } } }))
      .rejects.toBeInstanceOf(SyncKeyUnavailableError);
  });

  it('keeps historical keys readable after rotation and seals new content at the new epoch', async () => {
    const w = await makeWorkspaceState({ epochs: [1, 2], members: [ALICE] });
    let state = stateFor(w, ALICE, { epoch: 1, my_keys: w.wraps.get(ALICE.npub).filter((k) => k.epoch === 1) });
    configureViewer(ALICE, async () => state);
    const id1 = newSyncRecordId();
    const old = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id1, body: `old ${MARKER}`, metadata: {} });
    state = stateFor(w, ALICE, { epoch: 2 });
    await getSyncEncryptionStatus(WS, { refresh: true });
    const id2 = newSyncRecordId();
    const fresh = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id2, body: `new ${MARKER}`, metadata: {} });
    expect(fresh.enc.epoch).toBe(2);
    const read = await openSyncEncryptedPayload(path('/messages'), { rows: [
      { id: id1, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: old.enc } },
      { id: id2, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: fresh.enc } },
    ] });
    expect(read.rows.map((r) => r.body)).toEqual([`old ${MARKER}`, `new ${MARKER}`]);
  });

  it('refuses to seal while rotation is required and never produces plaintext', async () => {
    configureViewer(ALICE, async () => stateFor(world, ALICE, { rotation_required: true }));
    await expect(sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: newSyncRecordId(), body: MARKER, metadata: {} }))
      .rejects.toMatchObject({ code: 'encryption_rotation_required' });
  });

  it('builds wraps for added members and a rotation whose key opens for each recipient', async () => {
    const wraps = await buildKeyWraps(WS, 1, [BOB.npub]);
    expect(wraps).toHaveLength(1);
    expect(wraps[0].wrapped_key).not.toContain(MARKER);
    const rotation = await prepareRotation(WS, [ALICE.npub, BOB.npub]);
    expect(rotation).toMatchObject({ expected_epoch: 1, epoch: 2 });
    expect(rotation.keys.map((k) => k.npub).sort()).toEqual([ALICE.npub, BOB.npub].sort());
    expect(JSON.stringify(rotation.keys)).not.toMatch(/"key"|secret/);
  });

  it('seals and opens file blobs bound to the prepared object id', async () => {
    const objectId = newSyncRecordId();
    const bytes = new TextEncoder().encode(`file ${MARKER}`);
    const blob = await sealFileBytes(WS, objectId, bytes);
    expect(hasSyncBlobMagic(blob)).toBe(true);
    expect(new TextDecoder('latin1').decode(blob)).not.toContain(MARKER);
    expect(new TextDecoder().decode(await openFileBytes(WS, objectId, blob))).toBe(`file ${MARKER}`);
    await expect(openFileBytes(WS, newSyncRecordId(), blob)).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    registerSyncPreparedObject(objectId, WS);
    expect(() => assertSyncUploadBytes(objectId, bytes)).toThrow(SyncPlaintextRejectedError);
    expect(() => assertSyncUploadBytes(objectId, blob)).not.toThrow();
  });

  describe('fail-closed request guard', () => {
    const enc = { v: 1, alg: 'A256GCM', epoch: 1, nonce: 'BwcHBwcHBwcHBwcH', ct: 'A8Arjo_AXtlBO4hJ_2EEKrAZW3Kv-AUEMj96ATpFfRhDhzoT3ZOF0t50Z6T48gUh5wveXU37xzr9eD7_BigiR47n5JLjXzXush8' };
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const refused = (method, rest, body, ErrorType = SyncPlaintextRejectedError) =>
      expect(() => assertSyncEncryptedRequest(method, rest, body)).toThrow(ErrorType);

    it('accepts only sealed messages with allowed structural fields', () => {
      expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/messages`, { id, enc, message_signature: {}, mentions: [{ type: 'agent', npub: 'npub1x' }], attachments: [{ storage_object_id: id }], client_request_id: 'r', create_thread: true })).not.toThrow();
      refused('POST', `/channels/${CHANNEL}/messages`, { id, enc, body: MARKER });
      refused('POST', `/channels/${CHANNEL}/messages`, { id, enc, metadata: { a: MARKER } });
      refused('POST', `/channels/${CHANNEL}/messages`, { id, enc, thread_title: MARKER });
      refused('POST', `/channels/${CHANNEL}/messages`, { body: MARKER });
      refused('POST', `/channels/${CHANNEL}/messages`, { id: 'not-a-uuid', enc });
      refused('POST', `/channels/${CHANNEL}/messages`, { id, enc, mentions: [{ type: 'agent', npub: 'n', label: MARKER }] });
      refused('POST', `/channels/${CHANNEL}/messages`, { id, enc, attachments: [{ storage_object_id: id, name: MARKER }] });
      refused('PATCH', `/messages/${id}`, { enc, row_version: 1, body: MARKER });
      expect(() => assertSyncEncryptedRequest('PATCH', `/messages/${id}`, { enc, row_version: 1 })).not.toThrow();
      // Messages accept only row_version (interop review: the server rejects the expected_ alias here).
      refused('PATCH', `/messages/${id}`, { enc, expected_row_version: 1 });
      refused('PATCH', `/messages/${id}`, { enc });
    });

    it('requires sealed docs and tasks and rejects plaintext content fields', () => {
      expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/tasks`, { id, enc, state: 'new', priority: 'sand' })).not.toThrow();
      refused('POST', `/channels/${CHANNEL}/tasks`, { id, enc, title: MARKER });
      refused('POST', `/channels/${CHANNEL}/tasks`, { id, enc, description: MARKER });
      refused('POST', `/channels/${CHANNEL}/tasks`, { title: MARKER, state: 'new' });
      refused('PATCH', `/docs/${id}`, { title: MARKER, row_version: 1 });
      expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/docs`, { id, enc, storage_object_id: id })).not.toThrow();
      refused('POST', `/channels/${CHANNEL}/docs`, { id, enc, storage_object_id: id, title: MARKER });
      refused('POST', `/channels/${CHANNEL}/docs`, { id, storage_object_id: id });
    });

    it('allows only neutral blob preparation', () => {
      expect(() => assertSyncEncryptedRequest('POST', '/storage/prepare', syncStoragePrepareBody(100))).not.toThrow();
      refused('POST', '/storage/prepare', { ...syncStoragePrepareBody(100), file_name: `${MARKER}.png` });
      refused('POST', '/storage/prepare', { ...syncStoragePrepareBody(100), metadata: { a: 1 } });
      refused('POST', '/storage/prepare', { file_name: 'a.png', content_type: 'image/png', size_bytes: 1 });
    });

    it('refuses everything not explicitly supported, including search and raw v5 writes', () => {
      for (const [method, rest] of [
        ['POST', `/messages/${id}/reactions`],
        ['POST', `/channels/${CHANNEL}/audio-notes`], ['POST', '/daily-notes'],
        ['POST', '/canvases'], ['PATCH', `/members/${id}/profile`], ['POST', '/groups'],
        ['POST', '/wapps'], ['PUT', '/anything'],
      ]) refused(method, rest, { text: MARKER }, SyncEncryptionUnsupportedError);
      refused('GET', '/search', undefined, SyncEncryptionUnsupportedError);
      expect(() => assertSyncEncryptedRequest('POST', '/anything', {}, { rawBody: true })).toThrow(SyncEncryptionUnsupportedError);
    });

    it('requires neutral structural names for scopes and channels', () => {
      expect(() => assertSyncEncryptedRequest('POST', `/scopes/${id}/channels`, { name: 'Channel 2' })).not.toThrow();
      refused('POST', `/scopes/${id}/channels`, { name: `Secret ${MARKER}` });
      refused('PATCH', `/channels/${id}`, { name: MARKER });
    });
  });
});

describe('key store', () => {
  it('memory store scopes by viewer', async () => {
    const store = createMemoryKeyStore();
    const key = await importWorkspaceKey(new Uint8Array(32).fill(1));
    await store.put('a|w|1', key); await store.put('b|w|1', key);
    await store.clearViewer('a');
    expect(await store.get('a|w|1')).toBeNull();
    expect(await store.get('b|w|1')).toBe(key);
  });
});
