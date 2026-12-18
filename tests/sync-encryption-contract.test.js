import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALICE, BOB, CHANNEL, MARKER, WS, configureViewer, makeWorkspaceState, stateFor,
} from './helpers/sync-enc-fixture.js';
import {
  SyncEncryptionUnsupportedError, SyncKeyUnavailableError, SyncPlaintextRejectedError, absorbInviteRedemption,
  assertSyncEncryptedRequest, buildInviteRedeemBody, configureSyncEncryption, getSyncEncryptionStatus,
  guardSyncEncryptedRequest, newSyncRecordId, openProfile, openSyncEncryptedPayload, prepareInvite, prepareRotation,
  resetSyncEncryptionForTests, sealComment, sealDoc, sealFileMeta, sealFolder, sealMessage, sealProfile, sealReaction,
  sealThread, SYNC_UNREADABLE_BODY,
} from '../src/sync-encryption-runtime.js';
import { createMemoryKeyStore } from '../src/sync-encryption-keystore.js';
import { deriveInviteKeys, hexToBytes, npubToHex, rawSecretNip44 } from '../src/crypto/sync-encryption.js';
import { verifyEvent } from 'nostr-tools';

const path = (rest) => `https://tower.example/api/v4/flightdeck-pg/workspaces/${WS}${rest}`;
const rid = () => newSyncRecordId();
const enc = { v: 1, alg: 'A256GCM', epoch: 1, nonce: 'BwcHBwcHBwcHBwcH', ct: 'A8Arjo_AXtlBO4hJ_2EEKrAZW3Kv-AUEMj96ATpFfRhDhzoT3ZOF0t50Z6T48gUh5wveXU37xzr9eD7_BigiR47n5JLjXzXush8' };

describe('downgrade pin (a server can never make an encrypted workspace plaintext)', () => {
  it('refuses enabled:false and a lower epoch after an encrypted answer, and keeps the guard on', async () => {
    const world = await makeWorkspaceState({ epochs: [1, 2] });
    let answer = stateFor(world, ALICE, { epoch: 2 });
    configureViewer(ALICE, async () => answer);
    await getSyncEncryptionStatus(WS);
    answer = { enabled: false, epoch: null };
    await expect(getSyncEncryptionStatus(WS, { refresh: true })).rejects.toMatchObject({ code: 'sync_downgrade_refused' });
    answer = null; // the route disappears
    await expect(getSyncEncryptionStatus(WS, { refresh: true })).rejects.toMatchObject({ code: 'sync_downgrade_refused' });
    answer = stateFor(world, ALICE, { epoch: 1 }); // replay of an older epoch
    await expect(getSyncEncryptionStatus(WS, { refresh: true })).rejects.toMatchObject({ code: 'sync_downgrade_refused' });
    // Knowledge was not lowered: plaintext writes are still refused before any I/O.
    expect((await getSyncEncryptionStatus(WS)).enabled).toBe(true);
    await expect(guardSyncEncryptedRequest(path(`/channels/${CHANNEL}/messages`), 'POST', { body: MARKER })).rejects.toBeInstanceOf(SyncPlaintextRejectedError);
  });

  it('persists the pin so a fresh session that gets "not encrypted" or a 404 is refused, never plaintext', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    const store = createMemoryKeyStore();
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    configureSyncEncryption({ store });
    await getSyncEncryptionStatus(WS);
    expect(await store.getPin(`${ALICE.npub}|${WS}`)).toEqual({ enabled: true, epoch: 1 });

    for (const lie of [null, { enabled: false, epoch: null }]) {
      resetSyncEncryptionForTests(); // new page load: memory is empty, the store survives
      configureSyncEncryption({ store, fetchState: async () => lie });
      await expect(getSyncEncryptionStatus(WS)).rejects.toMatchObject({ code: 'sync_downgrade_refused' });
      expect(await getSyncEncryptionStatus(WS)).toMatchObject({ enabled: true, pinned: true });
      await expect(guardSyncEncryptedRequest(path(`/channels/${CHANNEL}/messages`), 'POST', { body: MARKER, create_thread: true })).rejects.toBeInstanceOf(SyncPlaintextRejectedError);
    }
  });

  it('keeps the pin when the state route is merely unreachable and never creates one for a legacy workspace', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    const store = createMemoryKeyStore();
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    configureSyncEncryption({ store });
    await getSyncEncryptionStatus(WS);
    resetSyncEncryptionForTests();
    configureSyncEncryption({ store, fetchState: async () => { throw new Error('offline'); } });
    await expect(getSyncEncryptionStatus(WS)).rejects.toThrow('offline');
    expect((await getSyncEncryptionStatus(WS)).enabled).toBe(true);

    const legacyStore = createMemoryKeyStore();
    configureViewer(ALICE, async () => null);
    configureSyncEncryption({ store: legacyStore });
    expect((await getSyncEncryptionStatus(WS)).enabled).toBe(false);
    expect(await legacyStore.getPin(`${ALICE.npub}|${WS}`)).toBeNull();
  });
});

describe('opening every record family before it reaches the local database', () => {
  beforeEach(async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
  });

  it('opens comments, threads, file records, folders, reactions and doc titles', async () => {
    const task = rid(); const comment = rid(); const thread = rid(); const file = rid(); const folder = rid(); const reaction = rid(); const doc = rid();
    const out = await openSyncEncryptedPayload(path('/sync'), {
      comment: { id: comment, task_id: task, workspace_id: WS, body: '[encrypted]', metadata: { sync_enc: await sealComment({ workspaceId: WS, parentId: task, commentId: comment, body: `c ${MARKER}`, metadata: { anchor_quote: MARKER, comment_status: 'open' } }) } },
      thread: { id: thread, channel_id: CHANNEL, title: '[encrypted]', metadata: { sync_enc: await sealThread({ workspaceId: WS, channelId: CHANNEL, threadId: thread, title: `t ${MARKER}` }) } },
      file: { id: file, channel_id: CHANNEL, display_name: '[encrypted]', metadata: { sync_enc: await sealFileMeta({ workspaceId: WS, channelId: CHANNEL, fileId: file, displayName: `${MARKER}.txt`, description: 'd', mime: 'text/plain', size: 24, metadata: { thread_id: 'x' } }) } },
      folder: { id: folder, channel_id: CHANNEL, title: '[encrypted]', metadata: { sync_enc: await sealFolder({ workspaceId: WS, channelId: CHANNEL, folderId: folder, title: `f ${MARKER}` }) } },
      reaction: { id: reaction, target_id: task, emoji: '[encrypted]', sync_enc: await sealReaction({ workspaceId: WS, targetId: task, reactionId: reaction, emoji: 'party' }) },
      doc: { id: doc, channel_id: CHANNEL, title: '[encrypted]', metadata: { sync_enc: await sealDoc({ workspaceId: WS, channelId: CHANNEL, docId: doc, title: `d ${MARKER}` }) } },
    });
    expect(out.comment).toMatchObject({ body: `c ${MARKER}`, metadata: { anchor_quote: MARKER } });
    expect(out.thread.title).toBe(`t ${MARKER}`);
    expect(out.file).toMatchObject({ display_name: `${MARKER}.txt`, description: 'd', content_type: 'text/plain', metadata: { thread_id: 'x', sync_enc_size: 24 } });
    expect(out.folder.title).toBe(`f ${MARKER}`);
    expect(out.reaction).toMatchObject({ emoji: 'party' });
    expect(out.doc.title).toBe(`d ${MARKER}`);
    expect(JSON.stringify(out)).not.toContain('"ct"');
    expect(JSON.stringify(out)).not.toContain('[encrypted]');
  });

  it('never lets a server placeholder in an uncovered column reach the local row', async () => {
    const doc = rid();
    const out = await openSyncEncryptedPayload(path('/docs'), { doc: {
      id: doc, channel_id: CHANNEL, title: '[encrypted]', summary: '[encrypted]', description: '[encrypted]',
      metadata: { sync_enc: await sealDoc({ workspaceId: WS, channelId: CHANNEL, docId: doc, title: `d ${MARKER}` }) },
    } });
    expect(out.doc).toMatchObject({ title: `d ${MARKER}`, summary: null, description: null });
    expect(JSON.stringify(out)).not.toContain('[encrypted]');
  });

  it('lets the server-side resolution of a comment win over the status sealed at creation', async () => {
    const doc = rid(); const comment = rid();
    const sealed = await sealComment({ workspaceId: WS, parentId: doc, commentId: comment, body: 'b', metadata: { comment_status: 'open' } });
    const out = await openSyncEncryptedPayload(path(`/docs/${doc}/comments`), { comments: [{ id: comment, doc_id: doc, body: '[encrypted]', metadata: { comment_status: 'resolved', sync_enc: sealed } }] });
    expect(out.comments[0].metadata.comment_status).toBe('resolved');
  });

  it('refuses to open a record under another parent, channel or workspace, replacing it with a neutral marker', async () => {
    const task = rid(); const comment = rid();
    const sealed = await sealComment({ workspaceId: WS, parentId: task, commentId: comment, body: `c ${MARKER}`, metadata: {} });
    const moved = await openSyncEncryptedPayload(path('/comments'), { c: { id: comment, task_id: rid(), body: '[encrypted]', metadata: { sync_enc: sealed } } });
    expect(moved.c.body).toBe(SYNC_UNREADABLE_BODY);
    expect(JSON.stringify(moved)).not.toContain(MARKER);
    expect(JSON.stringify(moved)).not.toContain('[encrypted]');
    // A reaction envelope cannot be replayed as a comment body or under a different target.
    const reaction = await sealReaction({ workspaceId: WS, targetId: task, reactionId: comment, emoji: 'party' });
    const replay = await openSyncEncryptedPayload(path('/comments'), { c: { id: comment, task_id: task, body: '[encrypted]', metadata: { sync_enc: reaction } } });
    expect(replay.c.body).not.toBe('party');
  });

  it('waits on a missing epoch key for any family', async () => {
    const reaction = rid();
    const forged = { ...(await sealReaction({ workspaceId: WS, targetId: rid(), reactionId: reaction, emoji: 'x' })), epoch: 9 };
    await expect(openSyncEncryptedPayload(path('/reactions'), { r: { id: reaction, target_id: rid(), sync_enc: forged } })).rejects.toBeInstanceOf(SyncKeyUnavailableError);
  });
});

describe('request guard for the contract 4.7 route table', () => {
  const id = rid();
  const parent = rid();
  const ok = (method, rest, body) => expect(() => assertSyncEncryptedRequest(method, rest, body)).not.toThrow();
  const refused = (method, rest, body, Type = SyncPlaintextRejectedError) => expect(() => assertSyncEncryptedRequest(method, rest, body)).toThrow(Type);

  it('accepts only sealed bodies on every content route and refuses clear fields', () => {
    ok('POST', `/tasks/${parent}/comments`, { id, enc, thread_id: null, mentions: [{ type: 'agent', npub: 'npub1x' }] });
    refused('POST', `/tasks/${parent}/comments`, { id, enc, body: MARKER });
    refused('POST', `/tasks/${parent}/comments`, { id, enc, metadata: { a: MARKER } });
    refused('POST', `/tasks/${parent}/comments`, { id, body: MARKER });
    for (const kind of ['docs', 'files']) {
      ok('POST', `/${kind}/${parent}/comments`, { id, enc, parent_comment_id: rid() });
      refused('POST', `/${kind}/${parent}/comments`, { id, enc, anchor_quote: MARKER });
      ok('PATCH', `/${kind}/${parent}/comments/${id}`, { comment_status: 'resolved', row_version: 2 });
      refused('PATCH', `/${kind}/${parent}/comments/${id}`, { enc, row_version: 2 }); // comment text is immutable
    }
    ok('POST', `/channels/${CHANNEL}/docs`, { id, enc, storage_object_id: rid(), mentions: [] });
    ok('PATCH', `/docs/${id}`, { enc, storage_object_id: rid(), row_version: 3, base_version_id: 'v', base_body_sha256_hex: 'a'.repeat(64), base_available: true, lease_token: 'l', editor_session_id: 'e', archived: false });
    refused('PATCH', `/docs/${id}`, { enc, row_version: 3, summary: MARKER });
    refused('PATCH', `/docs/${id}`, { enc, row_version: 3, channel_id: CHANNEL });
    ok('POST', `/channels/${CHANNEL}/files`, { id, enc, storage_object_id: rid(), folder_id: null });
    refused('POST', `/channels/${CHANNEL}/files`, { id, enc, display_name: MARKER, storage_object_id: rid() });
    ok('PATCH', `/files/${id}`, { enc, row_version: 2, folder_id: null });
    refused('PATCH', `/files/${id}`, { row_version: 2, display_name: MARKER });
    ok('POST', `/files/${id}/versions`, { base_version_id: 'v', storage_object_id: rid(), client_mutation_id: 'm' });
    refused('POST', `/files/${id}/versions`, { base_version_id: 'v', storage_object_id: rid(), summary: MARKER });
    ok('POST', `/channels/${CHANNEL}/file-folders`, { id, enc, parent_folder_id: null });
    ok('PATCH', `/file-folders/${id}`, { enc, expected_row_version: 2 });
    refused('POST', `/channels/${CHANNEL}/file-folders`, { id, title: MARKER });
    ok('POST', `/channels/${CHANNEL}/threads`, { id, enc, source_message_id: rid() });
    refused('POST', `/channels/${CHANNEL}/threads`, { id, enc, title: MARKER });
    ok('POST', '/reactions', { id, enc, target_type: 'task', target_id: rid() });
    refused('POST', '/reactions', { id, enc, target_type: 'task', target_id: rid(), emoji: MARKER });
    refused('POST', '/reactions', { target_type: 'task', target_id: rid(), emoji: MARKER });
    ok('DELETE', `/reactions/${id}`);
  });

  it('requires compare-and-set on every encrypted edit, and agrees with itself on the alias', () => {
    refused('PATCH', `/tasks/${id}`, { enc }); // no row_version
    ok('PATCH', `/tasks/${id}`, { enc, row_version: 2 });
    ok('PATCH', `/tasks/${id}`, { enc, expected_row_version: 2 });
    ok('PATCH', `/tasks/${id}`, { enc, row_version: 2, expected_row_version: 2 });
    refused('PATCH', `/tasks/${id}`, { enc, row_version: 2, expected_row_version: 3 });
    refused('PATCH', `/tasks/${id}`, { enc, row_version: 0 });
    refused('PATCH', `/tasks/${id}`, { enc, row_version: 'x' });
    ok('PATCH', `/tasks/${id}`, { priority: 'rock' }); // structural edit needs no envelope
    refused('PATCH', `/tasks/${id}`, { title: MARKER, row_version: 2 });
    ok('PATCH', `/threads/${id}`, { enc, row_version: 2 });
    refused('PATCH', `/threads/${id}`, { enc }); // thread title edit is always compare-and-set
    refused('PATCH', `/threads/${id}`, { title: MARKER, row_version: 2 });
    refused('PATCH', `/messages/${id}`, { enc, expected_row_version: 2 }); // messages: row_version only
  });

  it('keeps the structural routes available and refuses what would break the sealed binding or is unsupported', () => {
    ok('POST', `/tasks/${id}/state`, { state: 'done' });
    ok('POST', `/tasks/${id}/assignments`, { assigned_to_npub: 'npub1x' });
    ok('DELETE', `/tasks/${id}/assignments/${parent}`);
    ok('DELETE', `/docs/${parent}/comments/${id}`);
    ok('DELETE', `/files/${id}`);
    ok('DELETE', `/threads/${id}`);
    ok('PATCH', `/threads/${id}/archive`, { archived: true, row_version: 1 });
    ok('POST', `/docs/${id}/recoveries/${parent}/promote`, {});
    ok('POST', '/edit-leases/acquire', { entity_type: 'doc', entity_id: id, ttl_seconds: 60 });
    ok('POST', '/members', { member_npub: 'npub1x', kind: 'person', role: 'member' });
    refused('POST', '/members', { member_npub: 'npub1x', display_name: MARKER }); // use encrypted profiles (4.9)
    refused('POST', '/invites', { invitee_npub: 'npub1x', display_name: MARKER });
    // A move would orphan the sealed channel binding, so it is refused rather than corrupting the record.
    refused('POST', `/docs/${id}/move`, { destination_channel_id: CHANNEL }, SyncEncryptionUnsupportedError);
    refused('POST', `/tasks/${id}/move`, { destination_channel_id: CHANNEL }, SyncEncryptionUnsupportedError);
    // Not supported in v1: canvases, artefacts, scheduled work, branches, adoption.
    refused('POST', '/canvases', {}, SyncEncryptionUnsupportedError);
    refused('POST', `/channels/${CHANNEL}/threads/${id}/branches`, {}, SyncEncryptionUnsupportedError);
    refused('PATCH', `/members/${id}/profile`, { display_name: MARKER }, SyncEncryptionUnsupportedError);
    refused('PATCH', '/me', { display_name: MARKER }, SyncEncryptionUnsupportedError);
  });

  it('allows key publication, rotation, profiles and invites only with the exact structural shapes', () => {
    const wrapped = 'A'.repeat(140);
    ok('POST', '/sync-encryption/keys', { epoch: 1, keys: [{ npub: 'npub1x', wrapped_key: wrapped }] });
    ok('POST', '/sync-encryption/rotate', { expected_epoch: 1, epoch: 2, keys: [{ npub: 'npub1x', wrapped_key: wrapped }] });
    refused('POST', '/sync-encryption/keys', { epoch: 1, keys: [{ npub: 'npub1x', wrapped_key: wrapped, label: MARKER }] });
    ok('PUT', `/sync-encryption/profiles/${id}`, { enc });
    ok('PUT', `/sync-encryption/profiles/${id}`, { enc, row_version: 4 });
    refused('PUT', `/sync-encryption/profiles/${id}`, { display_name: MARKER });
    const invite = { invite_id: id, wrap_pubkey: 'a'.repeat(64), proof_pubkey: 'b'.repeat(64), wraps: [{ epoch: 1, wrapped_key: wrapped }] };
    ok('POST', '/sync-encryption/invites', invite);
    ok('POST', '/sync-encryption/invites', { ...invite, expires_at: '2026-12-25T00:00:00Z' });
    refused('POST', '/sync-encryption/invites', { ...invite, secret: 'c'.repeat(64) });
    refused('POST', '/sync-encryption/invites', { ...invite, label: MARKER });
    refused('POST', '/sync-encryption/invites', { ...invite, wrap_secret: 'c'.repeat(64) });
    ok('POST', `/sync-encryption/invites/${id}/revoke`, {});
    refused('POST', `/sync-encryption/invites/${id}/revoke`, { reason: MARKER });
  });

  it('lets a non-member redeem an invite without probing state, and refuses a malformed redeem body', async () => {
    const probe = vi.fn(async () => { throw new Error('non-member cannot read state'); });
    configureViewer(BOB, probe);
    const proof = { kind: 33361, content: '', tags: [] };
    await expect(guardSyncEncryptedRequest(path(`/sync-encryption/invites/${id}/redeem`), 'POST', { proof })).resolves.toBeNull();
    expect(probe).not.toHaveBeenCalled();
    await expect(guardSyncEncryptedRequest(path(`/sync-encryption/invites/${id}/redeem`), 'POST', { proof: { ...proof, content: MARKER } })).rejects.toBeInstanceOf(SyncPlaintextRejectedError);
    await expect(guardSyncEncryptedRequest(path(`/sync-encryption/invites/${id}/redeem`), 'POST', { proof, secret: 'x' })).rejects.toBeInstanceOf(SyncPlaintextRejectedError);
    await expect(guardSyncEncryptedRequest(path(`/sync-encryption/invites/${id}/redeem`), 'POST', JSON.stringify({ proof }), { rawBody: true })).rejects.toBeInstanceOf(SyncEncryptionUnsupportedError);
  });
});

describe('invitation round trip between two principals (secret never sent)', () => {
  it('Alice invites an unknown person; Bob redeems, opens every retained epoch and reads old and new content', async () => {
    const world = await makeWorkspaceState({ epochs: [1, 2], members: [ALICE] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    const oldId = rid();
    // Content written at epoch 1 (kept from the world's epoch 1 key) and epoch 2.
    const e1 = await (async () => {
      configureViewer(ALICE, async () => stateFor(world, ALICE, { epoch: 1, my_keys: world.wraps.get(ALICE.npub).filter((k) => k.epoch === 1) }));
      return sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: oldId, body: `old ${MARKER}`, metadata: {} });
    })();
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    const newId = rid();
    const e2 = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: newId, body: `new ${MARKER}`, metadata: {} });

    const invite = await prepareInvite(WS);
    expect(invite.body.wraps.map((w) => w.epoch)).toEqual([1, 2]); // exactly 1..current
    expect(Object.keys(invite.body).sort()).toEqual(['invite_id', 'proof_pubkey', 'wrap_pubkey', 'wraps']);
    const wire = JSON.stringify(invite.body);
    expect(wire).not.toContain(Buffer.from(invite.secret).toString('hex'));
    const { wrapSecret, proofSecret } = deriveInviteKeys(invite.secret, { workspaceId: WS, inviteId: invite.inviteId });
    for (const secretKey of [invite.secret, wrapSecret, proofSecret]) {
      expect(wire).not.toContain(Buffer.from(secretKey).toString('hex'));
      expect(wire).not.toContain(Buffer.from(secretKey).toString('base64'));
    }
    expect(invite.body.wrap_pubkey).toBe(deriveInviteKeys(invite.secret, { workspaceId: WS, inviteId: invite.inviteId }).wrapPubkey);

    // Bob is on another device with no key. He builds a verifiable proof from the secret alone.
    configureViewer(BOB, async () => stateFor(world, BOB, { my_keys: [] }));
    const redeem = buildInviteRedeemBody({ workspaceId: WS, inviteId: invite.inviteId, secret: invite.secret, actorNpub: BOB.npub });
    expect(verifyEvent(redeem.proof)).toBe(true);
    expect(redeem.proof.pubkey).toBe(invite.body.proof_pubkey);
    expect(redeem.proof.tags).toContainEqual(['actor_npub', BOB.npub]);
    expect(JSON.stringify(redeem)).not.toContain(Buffer.from(invite.secret).toString('hex'));

    // The server hands back the wraps and the wrapper npub; Bob opens them and self-wraps each epoch.
    const selfWraps = await absorbInviteRedemption({
      workspaceId: WS, inviteId: invite.inviteId, secret: invite.secret, selfNpub: BOB.npub,
      response: { wrapper_npub: ALICE.npub, wrap_pubkey: invite.body.wrap_pubkey, wraps: invite.body.wraps },
    });
    expect(selfWraps.map((w) => w.epoch)).toEqual([1, 2]);
    expect(selfWraps.every((w) => w.keys.length === 1 && w.keys[0].npub === BOB.npub)).toBe(true);
    // Each self-wrap opens with Bob's own key (so any device of Bob can fetch it later).
    const bob = rawSecretNip44(BOB.secret);
    for (const { epoch, keys } of selfWraps) {
      const text = await bob.decrypt(npubToHex(BOB.npub), keys[0].wrapped_key);
      expect(text.split('\n').slice(0, 3)).toEqual(['nstack-sync-v1-key', WS, String(epoch)]);
    }
    await getSyncEncryptionStatus(WS);
    const out = await openSyncEncryptedPayload(path('/messages'), { messages: [
      { id: oldId, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: e1.enc } },
      { id: newId, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: e2.enc } },
    ] });
    expect(out.messages.map((m) => m.body)).toEqual([`old ${MARKER}`, `new ${MARKER}`]);
  });

  it('refuses an invite whose wraps are bound to a different workspace or epoch, or that Bob cannot open', async () => {
    const world = await makeWorkspaceState({ epochs: [1], members: [ALICE] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    const invite = await prepareInvite(WS);
    configureViewer(BOB, async () => stateFor(world, BOB, { my_keys: [] }));
    const open = (overrides) => absorbInviteRedemption({
      workspaceId: WS, inviteId: invite.inviteId, secret: invite.secret, selfNpub: BOB.npub,
      response: { wrapper_npub: ALICE.npub, wraps: invite.body.wraps, ...overrides },
    });
    await expect(open({ wraps: [{ epoch: 2, wrapped_key: invite.body.wraps[0].wrapped_key }] })).rejects.toMatchObject({ code: 'invalid_wrapped_key' });
    await expect(open({ wrapper_npub: BOB.npub })).rejects.toMatchObject({ code: 'invalid_wrapped_key' });
    await expect(absorbInviteRedemption({ workspaceId: WS, inviteId: invite.inviteId, secret: new Uint8Array(32).fill(1), selfNpub: BOB.npub, response: { wrapper_npub: ALICE.npub, wraps: invite.body.wraps } }))
      .rejects.toMatchObject({ code: 'invalid_wrapped_key' });
  });

  it('will not create an invite while a rotation is pending', async () => {
    const world = await makeWorkspaceState({ epochs: [1], members: [ALICE] });
    configureViewer(ALICE, async () => stateFor(world, ALICE, { rotation_required: true }));
    await expect(prepareInvite(WS)).rejects.toMatchObject({ code: 'encryption_rotation_required', status: 409 });
  });
});

describe('profiles, rotation and removal', () => {
  it('seals a display name per workspace and actor; it opens only for that actor binding', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    const actor = rid();
    const sealed = await sealProfile({ workspaceId: WS, actorId: actor, displayName: `Name ${MARKER}` });
    expect(JSON.stringify(sealed)).not.toContain(MARKER);
    expect((await openProfile(WS, actor, sealed)).display_name).toBe(`Name ${MARKER}`);
    await expect(openProfile(WS, rid(), sealed)).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
  });

  it('after a removal blocks content until a rotation is published, then removed members cannot read the new epoch', async () => {
    const world = await makeWorkspaceState({ epochs: [1], members: [ALICE, BOB] });
    let state = stateFor(world, ALICE);
    configureViewer(ALICE, async () => state);
    await getSyncEncryptionStatus(WS);
    state = stateFor(world, ALICE, { rotation_required: true });
    await getSyncEncryptionStatus(WS, { refresh: true }); // learned on reconnect, SSE or a 409 from the server
    await expect(sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: rid(), body: MARKER, metadata: {} })).rejects.toMatchObject({ code: 'encryption_rotation_required' });
    const rotation = await prepareRotation(WS, [ALICE.npub]); // Bob removed: wrapped to the remaining member only
    expect(rotation).toMatchObject({ expected_epoch: 1, epoch: 2 });
    expect(rotation.keys.map((k) => k.npub)).toEqual([ALICE.npub]);
    await rotation.commit();
    state = { ...stateFor(world, ALICE, { epoch: 2 }), my_keys: [...world.wraps.get(ALICE.npub), { epoch: 2, wrapper_npub: ALICE.npub, wrapped_key: rotation.keys[0].wrapped_key }] };
    await getSyncEncryptionStatus(WS, { refresh: true });
    const id = rid();
    const sealed = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: `after ${MARKER}`, metadata: {} });
    expect(sealed.enc.epoch).toBe(2);
    // Bob still holds only epoch 1: new content waits for him (never shown, never decrypted).
    configureViewer(BOB, async () => stateFor(world, BOB, { epoch: 2 }));
    await getSyncEncryptionStatus(WS);
    await expect(openSyncEncryptedPayload(path('/messages'), { m: { id, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: sealed.enc } } })).rejects.toBeInstanceOf(SyncKeyUnavailableError);
  });

  it('does not accept a stale epoch silently: envelopes at an old epoch are never re-sent', async () => {
    const world = await makeWorkspaceState({ epochs: [1, 2], members: [ALICE] });
    let state = stateFor(world, ALICE, { epoch: 1, my_keys: world.wraps.get(ALICE.npub).filter((k) => k.epoch === 1) });
    configureViewer(ALICE, async () => state);
    const first = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: rid(), body: 'a', metadata: {} });
    state = stateFor(world, ALICE, { epoch: 2 });
    await getSyncEncryptionStatus(WS, { refresh: true });
    const second = await sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: rid(), body: 'b', metadata: {} });
    expect([first.enc.epoch, second.enc.epoch]).toEqual([1, 2]);
  });
});

void hexToBytes; void configureSyncEncryption;
