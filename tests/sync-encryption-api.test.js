import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE, BOB, CHANNEL, MARKER, WS, configureViewer, makeWorkspaceState, stateFor } from './helpers/sync-enc-fixture.js';

vi.mock('../src/auth/nostr.js', () => ({
  createNip98AuthHeader: vi.fn(async (requestUrl, method) => `NIP98 ${method} ${requestUrl}`),
  createNip98AuthHeaderForSecret: vi.fn(async (requestUrl, method) => `NIP98-SECRET ${method} ${requestUrl}`),
  personalEncryptForNpub: vi.fn(), personalDecryptFromNpub: vi.fn(),
}));
vi.mock('../src/crypto/workspace-keys.js', () => ({
  getActiveWorkspaceKeySecretForAuth: vi.fn(() => null),
  getActiveWorkspaceKeyNpub: vi.fn(() => 'npub1workspacekey'),
}));
vi.mock('../src/crypto/group-keys.js', () => ({ getActiveSessionNpub: vi.fn(() => 'npub1session') }));

const BASE = 'https://tower.example';
const originalFetch = globalThis.fetch;
const reply = (status, body) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) });

/** Minimal NStack stand-in: stores ciphertext rows the way the contract describes (body '[encrypted]'). */
function fakeServer({ world, epoch = world.epoch, viewer = ALICE }) {
  const wire = []; // every request leaving the client: method, url, headers, body
  const rows = new Map();
  const handler = vi.fn(async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? init.body : undefined;
    wire.push({ method, url, headers: JSON.stringify(init.headers || {}), body });
    const u = new URL(url);
    if (u.pathname.endsWith('/sync-encryption') && method === 'GET') return reply(200, stateFor(world, viewer, { epoch }));
    const data = body ? JSON.parse(body) : {};
    const created = u.pathname.match(/\/channels\/([^/]+)\/(messages|tasks)$/);
    if (created && method === 'POST') {
      const row = { id: data.id, workspace_id: WS, scope_id: 's', channel_id: created[1], thread_id: 't1', body: '[encrypted]', title: '[encrypted]',
        metadata: { sync_enc: data.enc }, row_version: 1, created_at: 'x', updated_at: 'x', state: data.state };
      rows.set(data.id, row);
      return reply(201, created[2] === 'messages' ? { message: row, thread: null } : { task: row });
    }
    if (/\/channels\/[^/]+\/messages$/.test(u.pathname) && method === 'GET') return reply(200, { messages: [...rows.values()] });
    if (/storage\/prepare$/.test(u.pathname)) return reply(200, { object_id: '99999999-8888-4777-8666-555555555555', upload_url: '' });
    if (/\/api\/v4\/storage\//.test(u.pathname)) return reply(200, { ok: true });
    return reply(200, {});
  });
  return { handler, wire, rows };
}

describe('encrypted workspace through the Tower API layer', () => {
  let api; let world; let server;
  beforeEach(async () => {
    vi.resetModules();
    globalThis.fetch = originalFetch;
    world = await makeWorkspaceState({ epochs: [1] });
    server = fakeServer({ world });
    globalThis.fetch = server.handler;
    api = await import('../src/api.js');
    const fixture = await import('./helpers/sync-enc-fixture.js');
    // Same module instances as api.js imported (resetModules affects both): reconfigure after import.
    const runtime = await import('../src/sync-encryption-runtime.js');
    const { rawSecretNip44, npubToHex } = await import('../src/crypto/sync-encryption.js');
    const { createMemoryKeyStore } = await import('../src/sync-encryption-keystore.js');
    const nip = rawSecretNip44(ALICE.secret);
    runtime.configureSyncEncryption({
      viewerNpub: () => ALICE.npub, store: createMemoryKeyStore(),
      nip44Encrypt: async (npub, t) => nip.encrypt(npubToHex(npub), t),
      nip44Decrypt: async (npub, p) => nip.decrypt(npubToHex(npub), p),
    });
    void fixture;
    api.setBaseUrl(BASE);
  });
  afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

  const wireText = () => JSON.stringify(server.wire);

  it('never puts the marker on the wire, returns plaintext to callers, and keeps ciphertext in server rows', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    const id = runtime.newSyncRecordId();
    const sealed = await runtime.sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: `msg ${MARKER}`, metadata: { note: MARKER } });
    const created = await api.createTowerPgChannelMessage(WS, CHANNEL, { id, enc: sealed.enc, create_thread: true, client_request_id: 'r1' }, { baseUrl: BASE });
    expect(created.message.body).toBe(`msg ${MARKER}`);
    expect(created.message.metadata.note).toBe(MARKER);
    const list = await api.getTowerPgChannelMessages(WS, CHANNEL, { baseUrl: BASE });
    expect(list.messages[0].body).toBe(`msg ${MARKER}`);
    expect(JSON.stringify([...server.rows.values()])).not.toContain(MARKER);
    expect(wireText()).not.toContain(MARKER);

    const taskId = runtime.newSyncRecordId();
    const enc = await runtime.sealTask({ workspaceId: WS, channelId: CHANNEL, taskId, title: `task ${MARKER}`, description: MARKER, metadata: {} });
    const task = await api.createTowerPgChannelTask(WS, CHANNEL, { id: taskId, enc, state: 'new', priority: 'sand' }, { baseUrl: BASE });
    expect(task.task).toMatchObject({ title: `task ${MARKER}`, description: MARKER });
    expect(wireText()).not.toContain(MARKER);
  });

  it('rejects plaintext writes and unsupported routes before any request leaves the client', async () => {
    await api.getTowerPgSyncEncryptionState(WS, { baseUrl: BASE }); // prime
    const before = server.handler.mock.calls.length;
    await expect(api.createTowerPgChannelMessage(WS, CHANNEL, { body: MARKER, create_thread: true }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(api.createTowerPgChannelTask(WS, CHANNEL, { title: MARKER, state: 'new' }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(api.createTowerPgDocComment(WS, 'd', { body: MARKER }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(api.createTowerPgWorkspaceGroup(WS, { name: 'Secret' }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    await expect(api.createTowerPgWorkspaceGroup(WS, { name: `Secret ${MARKER}` }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    expect(before).toBeGreaterThan(0);
    // Only state reads (GET) reached the server; no write of any kind left the client.
    expect(server.wire.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(wireText()).not.toContain(MARKER);
  });

  it('turns real file names into neutral storage metadata, seals on upload and opens on download', async () => {
    const objectId = '99999999-8888-4777-8666-555555555555';
    const stored = new Map();
    const base = server.handler.getMockImplementation();
    server.handler.mockImplementation(async (url, init = {}) => {
      const u = new URL(url);
      if (init.method === 'PUT' && u.pathname === `/api/v4/storage/${objectId}`) {
        server.wire.push({ method: 'PUT', url, body: init.body });
        stored.set(objectId, Uint8Array.from(atob(JSON.parse(init.body).base64_data), (c) => c.charCodeAt(0)));
        return reply(200, { ok: true });
      }
      if (u.pathname === `/api/v4/storage/${objectId}/content`) {
        server.wire.push({ method: 'GET', url });
        const bytes = stored.get(objectId);
        return { ...reply(200, {}), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), blob: async () => new Blob([bytes]) };
      }
      return base(url, init);
    });
    // A caller that knows nothing about encryption prepares with the real name and type...
    const prepared = await api.prepareTowerPgStorageObject(WS, { file_name: `${MARKER}.png`, content_type: 'image/png', size_bytes: 3 }, { baseUrl: BASE });
    const prepareWire = server.wire.find((r) => r.url.endsWith('/storage/prepare'));
    expect(JSON.parse(prepareWire.body)).toEqual({ file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', size_bytes: 43 });
    // ...and uploads plaintext, which is sealed here, bound to the object id.
    await api.uploadStorageObject(prepared, new TextEncoder().encode(`file ${MARKER}`), 'image/png');
    await api.completeStorageObject(prepared.object_id, { size_bytes: 3, sha256_hex: 'ab'.repeat(32) });
    const upload = server.wire.find((r) => r.method === 'PUT' && r.url.includes('/api/v4/storage/'));
    expect(atob(JSON.parse(upload.body).base64_data).startsWith('NSSYNC1\0')).toBe(true);
    const complete = server.wire.find((r) => r.url.endsWith('/complete'));
    expect(JSON.parse(complete.body)).toEqual({});
    expect(wireText()).not.toContain(MARKER);
    // Every download path opens the container before the caller sees bytes.
    expect(new TextDecoder().decode(await api.downloadStorageObject(prepared.object_id))).toBe(`file ${MARKER}`);
    expect(await (await api.downloadStorageObjectBlob(prepared.object_id)).text()).toBe(`file ${MARKER}`);
    expect(new TextDecoder().decode(await api.downloadTowerPgSyncEncryptedFile(WS, prepared.object_id))).toBe(`file ${MARKER}`);
    // A sealed object never opens for a different object id (AAD binds the id).
    stored.set('11111111-2222-4333-8444-000000000000', stored.get(objectId));
    const runtime = await import('../src/sync-encryption-runtime.js');
    await expect(runtime.openSealedObjectBytes('11111111-2222-4333-8444-000000000000', stored.get(objectId))).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    // The one-call helper takes the same path.
    const result = await api.uploadTowerPgSyncEncryptedFile(WS, new TextEncoder().encode(`again ${MARKER}`), { baseUrl: BASE });
    expect(result.storage_object_id).toBe(objectId);
    expect(wireText()).not.toContain(MARKER);
  });

  it('refuses server-side search and waits for a missing key instead of exposing ciphertext', async () => {
    await expect(api.searchTowerPgWorkspace(WS, { query: MARKER, baseUrl: BASE })).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    const runtime = await import('../src/sync-encryption-runtime.js');
    const id = runtime.newSyncRecordId();
    const { enc } = await runtime.sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: 'x', metadata: {} });
    server.rows.set(id, { id, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: { ...enc, epoch: 7 } }, row_version: 1 });
    await expect(api.getTowerPgChannelMessages(WS, CHANNEL, { baseUrl: BASE })).rejects.toMatchObject({ code: 'sync_key_unavailable' });
    expect(server.wire.some((r) => r.url.includes('/search'))).toBe(false);
  });

  it('refuses multipart transfers, including a direct call that skips the transfer client', async () => {
    const { storageClient } = await import('../src/transfers/transport.js');
    const request = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    const client = storageClient({ workspaceId: WS, pg: true, options: {}, assertCurrent() {} }, { channel: CHANNEL }, new AbortController().signal, request);
    await expect(client.create({ name: MARKER })).rejects.toThrow(/encrypted workspace/);
    expect(request).not.toHaveBeenCalled();
    // The module-level fetch guard is the backstop for any other direct call site.
    await expect(api.requestTransfer(`/api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/objects/multipart`, { pg: true, options: { baseUrl: BASE }, assertCurrent() {} }, { body: { name: MARKER }, method: 'POST', signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    expect(wireText()).not.toContain(MARKER);
  });

  it('leaves legacy workspaces untouched (no state route => plaintext, byte-identical writes)', async () => {
    const legacy = '7e57ed00-0000-4000-8000-000000000001';
    server.handler.mockImplementation(async (url, init = {}) => {
      server.wire.push({ method: init.method || 'GET', url, body: init.body });
      if (String(url).endsWith('/sync-encryption')) return reply(404, { code: 'not_found' });
      return reply(201, { message: { id: 'm1', body: MARKER } });
    });
    const body = { body: MARKER, create_thread: true };
    const result = await api.createTowerPgChannelMessage(legacy, CHANNEL, body, { baseUrl: BASE });
    expect(result.message.body).toBe(MARKER);
    const post = server.wire.find((r) => r.method === 'POST');
    expect(post.body).toBe(JSON.stringify(body));
  });

  it('PATCH: sends only sealed bodies with compare-and-set and refuses the wrong alias or missing version before any I/O', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    const id = runtime.newSyncRecordId();
    const sealed = await runtime.sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: `edit ${MARKER}`, metadata: {} });
    await api.getTowerPgSyncEncryptionState(WS, { baseUrl: BASE });
    const writesBefore = server.wire.filter((r) => r.method !== 'GET').length;
    await expect(api.updateTowerPgMessage(WS, id, { enc: sealed.enc, expected_row_version: 2, message_signature: {} }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(api.updateTowerPgMessage(WS, id, { enc: sealed.enc, message_signature: {} }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(api.updateTowerPgMessage(WS, id, { body: MARKER, row_version: 2 }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    expect(server.wire.filter((r) => r.method !== 'GET').length).toBe(writesBefore);
    await api.updateTowerPgMessage(WS, id, { enc: sealed.enc, row_version: 2, message_signature: {} }, { baseUrl: BASE });
    const patch = server.wire.filter((r) => r.method === 'PATCH').at(-1);
    expect(JSON.parse(patch.body)).toMatchObject({ row_version: 2 });
    expect(wireText()).not.toContain(MARKER);
  });

  it('downgrade: a server that stops reporting encryption cannot turn a later plaintext write into a request', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    await api.getTowerPgSyncEncryptionState(WS, { baseUrl: BASE });
    await runtime.getSyncEncryptionStatus(WS, { baseUrl: BASE }); // observed encrypted: pinned
    // New session on the same profile: memory is gone, the pin remains; the server now answers 404.
    const pinStore = (await import('../src/sync-encryption-keystore.js')).createMemoryKeyStore();
    await pinStore.putPin(`${ALICE.npub}|${WS}`, { enabled: true, epoch: 1 });
    runtime.resetSyncEncryptionForTests();
    runtime.configureSyncEncryption({ store: pinStore });
    server.handler.mockImplementation(async (url, init = {}) => {
      server.wire.push({ method: init.method || 'GET', url, body: init.body });
      return reply(404, { code: 'not_found' });
    });
    const before = server.wire.length;
    await expect(api.createTowerPgChannelMessage(WS, CHANNEL, { body: MARKER, create_thread: true }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'sync_downgrade_refused' });
    // Only the state probe left the client; no write of any kind, and no marker.
    expect(server.wire.slice(before).filter((r) => r.method !== 'GET')).toEqual([]);
    expect(wireText()).not.toContain(MARKER);
    // A second attempt does not re-learn "plaintext" either.
    await expect(api.createTowerPgChannelTask(WS, CHANNEL, { title: MARKER }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('reactions: the emoji is sealed, the server row carries only the envelope, and the caller reads the real emoji', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    const target = runtime.newSyncRecordId(); const id = runtime.newSyncRecordId();
    const enc = await runtime.sealReaction({ workspaceId: WS, targetId: target, reactionId: id, emoji: `party ${MARKER}` });
    server.handler.mockImplementation(async (url, init = {}) => {
      server.wire.push({ method: init.method || 'GET', url, body: init.body });
      if (String(url).endsWith('/sync-encryption')) return reply(200, stateFor(world, ALICE));
      const data = JSON.parse(init.body);
      return reply(201, { reaction: { id: data.id, target_id: data.target_id, emoji: '[encrypted]', sync_enc: data.enc, row_version: 1 } });
    });
    const result = await api.createTowerPgReaction(WS, { id, enc, target_type: 'task', target_id: target }, { baseUrl: BASE });
    expect(result.reaction.emoji).toBe(`party ${MARKER}`);
    expect(wireText()).not.toContain(MARKER);
    await expect(api.createTowerPgReaction(WS, { target_type: 'task', target_id: target, emoji: MARKER }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('invites: create publishes public keys and wraps only; a second person redeems with the secret and reads history', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    const { rawSecretNip44, npubToHex, bytesToHex } = await import('../src/crypto/sync-encryption.js');
    const { createMemoryKeyStore } = await import('../src/sync-encryption-keystore.js');
    const groupKeys = await import('../src/crypto/group-keys.js');
    const id = runtime.newSyncRecordId();
    const old = await runtime.sealMessage({ workspaceId: WS, channelId: CHANNEL, messageId: id, body: `history ${MARKER}`, metadata: {} });
    const serverInvites = new Map(); const keyPosts = [];
    const redeemBodies = [];
    const handler = async (url, init = {}) => {
      const u = new URL(url); const method = init.method || 'GET';
      server.wire.push({ method, url, body: init.body });
      if (u.pathname.endsWith('/sync-encryption') && method === 'GET') return reply(200, stateFor(world, ALICE));
      const inviteMatch = u.pathname.match(/\/sync-encryption\/invites(?:\/([^/]+)\/(redeem|revoke))?$/);
      if (inviteMatch && method === 'POST') {
        const data = JSON.parse(init.body);
        if (!inviteMatch[1]) { serverInvites.set(data.invite_id, data); return reply(201, { invite_id: data.invite_id, expires_at: '2026-12-25T00:00:00Z' }); }
        if (inviteMatch[2] === 'revoke') return reply(200, { revoked: true });
        redeemBodies.push(data);
        const invite = serverInvites.get(inviteMatch[1]);
        return reply(200, { wrapper_npub: ALICE.npub, wrap_pubkey: invite.wrap_pubkey, wraps: invite.wraps });
      }
      if (u.pathname.endsWith('/sync-encryption/keys') && method === 'POST') { keyPosts.push(JSON.parse(init.body)); return reply(200, { stored: [] }); }
      return reply(200, {});
    };
    server.handler.mockImplementation(handler);

    const created = await api.createTowerPgSyncEncryptionInvite(WS, { baseUrl: BASE });
    const secretHex = bytesToHex(created.secret);
    expect(created.fragment).toMatch(/^#nssync-invite=/);
    const posted = JSON.parse(server.wire.find((r) => r.url.endsWith('/sync-encryption/invites') && r.method === 'POST').body);
    expect(Object.keys(posted).sort()).toEqual(['invite_id', 'proof_pubkey', 'wrap_pubkey', 'wraps']);
    // Neither the secret (hex or fragment form) nor the fragment ever appears in any request to the server.
    expect(wireText()).not.toContain(secretHex);
    expect(wireText()).not.toContain(created.fragment.match(/\.([A-Za-z0-9_-]{43})(?:&|$)/)[1]);
    expect(created.fragment).toContain('&tower=');

    // Bob: another browser profile, signed in as Bob, with no keys at all.
    runtime.resetSyncEncryptionForTests();
    const bobNip = rawSecretNip44(BOB.secret);
    runtime.configureSyncEncryption({
      viewerNpub: () => BOB.npub, store: createMemoryKeyStore(),
      nip44Encrypt: async (npub, t) => bobNip.encrypt(npubToHex(npub), t),
      nip44Decrypt: async (npub, p) => bobNip.decrypt(npubToHex(npub), p),
    });
    groupKeys.getActiveSessionNpub.mockReturnValue(BOB.npub);
    const stateCalls = server.wire.filter((r) => r.url.endsWith('/sync-encryption') && r.method === 'GET').length;
    const redeemed = await api.redeemTowerPgSyncEncryptionInvite({ workspaceId: WS, inviteId: created.inviteId, secret: created.secret, baseUrl: BASE });
    expect(redeemed.epochs).toEqual([1]);
    // Redeeming did not need the (member-only) state route, and sent a signed proof, never the secret.
    expect(server.wire.filter((r) => r.url.endsWith('/sync-encryption') && r.method === 'GET').length).toBe(stateCalls);
    expect(redeemBodies[0].proof.content).toBe('');
    expect(JSON.stringify(redeemBodies)).not.toContain(secretHex);
    // Bob published a self wrap for each epoch so any of his devices can fetch it.
    expect(keyPosts).toHaveLength(1);
    expect(keyPosts[0].keys.map((k) => k.npub)).toEqual([BOB.npub]);
    // And Bob can now read history written before he joined (state lists no wraps for him yet: the cache holds the keys).
    server.handler.mockImplementation(async (url, init = {}) => {
      server.wire.push({ method: init.method || 'GET', url, body: init.body });
      if (String(url).endsWith('/sync-encryption')) return reply(200, stateFor(world, BOB, { my_keys: [] }));
      return reply(200, { messages: [{ id, channel_id: CHANNEL, body: '[encrypted]', metadata: { sync_enc: old.enc }, row_version: 1 }] });
    });
    const history = await api.getTowerPgChannelMessages(WS, CHANNEL, { baseUrl: BASE });
    expect(history.messages[0].body).toBe(`history ${MARKER}`);
    expect(wireText()).not.toContain(MARKER);
  });

  it('invites: revoke and profiles use their structural and sealed shapes', async () => {
    const runtime = await import('../src/sync-encryption-runtime.js');
    const actor = runtime.newSyncRecordId();
    const sealed = await runtime.sealProfile({ workspaceId: WS, actorId: actor, displayName: `Name ${MARKER}` });
    server.handler.mockImplementation(async (url, init = {}) => {
      const u = new URL(url); const method = init.method || 'GET';
      server.wire.push({ method, url, body: init.body });
      if (u.pathname.endsWith('/sync-encryption') && method === 'GET') return reply(200, stateFor(world, ALICE));
      if (u.pathname.endsWith('/sync-encryption/profiles') && method === 'GET') return reply(200, { profiles: [{ actor_id: actor, npub: ALICE.npub, enc: sealed, row_version: 3, updated_at: 'x' }] });
      return reply(200, { ok: true });
    });
    const profiles = await api.getTowerPgSyncEncryptionProfiles(WS, { baseUrl: BASE });
    expect(profiles).toEqual([expect.objectContaining({ actor_id: actor, display_name: `Name ${MARKER}`, row_version: 3 })]);
    await api.putTowerPgSyncEncryptionProfile(WS, actor, `Other ${MARKER}`, { rowVersion: 3, baseUrl: BASE });
    const put = server.wire.find((r) => r.method === 'PUT');
    expect(put.url).toContain(`/sync-encryption/profiles/${actor}`);
    expect(Object.keys(JSON.parse(put.body)).sort()).toEqual(['enc', 'row_version']);
    await api.revokeTowerPgSyncEncryptionInvite(WS, runtime.newSyncRecordId(), { baseUrl: BASE });
    expect(wireText()).not.toContain(MARKER);
  });

  it('sharing keys for a new member publishes every retained epoch, one request per epoch', async () => {
    const twoEpochs = await makeWorkspaceState({ epochs: [1, 2], members: [ALICE] });
    const posts = [];
    server.handler.mockImplementation(async (url, init = {}) => {
      const u = new URL(url); const method = init.method || 'GET';
      server.wire.push({ method, url, body: init.body });
      if (u.pathname.endsWith('/sync-encryption') && method === 'GET') return reply(200, stateFor(twoEpochs, ALICE));
      if (u.pathname.endsWith('/sync-encryption/keys') && method === 'POST') { posts.push(JSON.parse(init.body)); return reply(200, { stored: [BOB.npub] }); }
      return reply(200, {});
    });
    await api.shareTowerPgSyncEncryptionKeys(WS, [BOB.npub], { baseUrl: BASE });
    expect(posts.map((post) => post.epoch)).toEqual([1, 2]);
    expect(posts.every((post) => post.keys.length === 1 && post.keys[0].npub === BOB.npub)).toBe(true);
  });
});
