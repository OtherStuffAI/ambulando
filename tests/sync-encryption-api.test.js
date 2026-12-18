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
    await expect(api.createTowerPgDocComment(WS, 'd', { body: MARKER }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    await expect(api.prepareTowerPgStorageObject(WS, { file_name: `${MARKER}.png`, content_type: 'image/png', size_bytes: 3 }, { baseUrl: BASE })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    expect(before).toBeGreaterThan(0);
    // Only state reads (GET) reached the server; no write of any kind left the client.
    expect(server.wire.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(wireText()).not.toContain(MARKER);
  });

  it('uploads files only as sealed containers and refuses plaintext uploads and generic downloads of them', async () => {
    const result = await api.uploadTowerPgSyncEncryptedFile(WS, new TextEncoder().encode(`file ${MARKER}`), { baseUrl: BASE });
    expect(result.storage_object_id).toBe('99999999-8888-4777-8666-555555555555');
    const upload = server.wire.find((r) => r.method === 'PUT' && r.url.includes('/api/v4/storage/'));
    expect(upload).toBeTruthy();
    const prepare = server.wire.find((r) => r.url.endsWith('/storage/prepare'));
    expect(JSON.parse(prepare.body)).toEqual({ file_name: 'nstack-sync.bin', content_type: 'application/octet-stream', size_bytes: `file ${MARKER}`.length + 40 });
    const sentBytes = atob(JSON.parse(upload.body).base64_data);
    expect(sentBytes.startsWith('NSSYNC1\0')).toBe(true);
    expect(wireText()).not.toContain(MARKER);
    await expect(api.uploadStorageObject({ object_id: '99999999-8888-4777-8666-555555555555' }, new TextEncoder().encode(MARKER)))
      .rejects.toMatchObject({ code: 'plaintext_write_rejected' });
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
});
