import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { closeWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { normalizeWorkspaceEntry } from '../src/workspaces.js';
import { applyPgRecordChanges } from '../src/pg-record-delta.js';
import fixture from './fixtures/flightdeck-record-delta-v1.json';

// Encrypted document create -> open -> edit access, end to end on the full app store: real write
// adapter, real src/api.js, the real E1 request gate and runtime (M is really signed) and the real
// lease session. Only the network transport, NIP-98 header signer and identity provider are stubbed.
// Tower's lease inspection advertises both document protocols, exactly as NStack serves it.
const net = vi.hoisted(() => ({ stores: new Map(), fetch: null, identity: null }));
vi.mock('alpinejs', () => ({ default: { start: vi.fn(), store: vi.fn((name, value) => {
  if (value) net.stores.set(name, value);
  return net.stores.get(name);
}) } }));
vi.mock('../src/tower-transport.js', async original => ({ ...(await original()),
  towerFetch: (...args) => net.fetch(...args),
  resolveTowerSigningUrl: (value) => String(value),
  getTowerTransport: () => ({ mode: 'public' }),
}));
vi.mock('../src/auth/nostr.js', async original => ({ ...(await original()),
  // A test can sign in as another identity through the real login path.
  signLoginEvent: async (...args) => (net.signLogin ? net.signLogin(...args) : (await original()).signLoginEvent(...args)),
  createNip98AuthHeader: async () => 'Nostr test',
  createNip98AuthHeaderForSecret: async () => 'Nostr test',
  getE1IdentityProvider: async () => net.identity,
  signNostrEvent: async (template) => net.identity.signEvent(template),
}));
vi.mock('../src/message-instruction-signatures.js', () => ({ buildAgentInstructionSignature: vi.fn(async () => ({ signed_event_id: 'standard-signature' })) }));

const { configureE1RequestGate, resetE1RequestGateForTests } = await import('../src/e1/request-gate.js');
const { verifyWriteManifestEvent } = await import('../src/e1/sdk.js');
const { getE1KeyStore } = await import('../src/e1/gate.js');
const { makeCustodyWithWorkspace, makeCustodyStore } = await import('./helpers/e1-custody.js');
const { resetE1ExpectationCacheForTests } = await import('../src/e1/workspace-mode.js');
const { setActiveSessionNpub } = await import('../src/crypto/group-keys.js');
const { e1PlaintextCacheEntries, e1PlaintextCachesHolding, registeredE1PlaintextCaches } = await import('../src/e1/memory-caches.js');

const WS = fixture.one_message_delta.changes[0].workspace_id;
const SCOPE = fixture.canonical_upserts.changes.find(change => change.family === 'scope').id;
const CHANNEL = fixture.canonical_upserts.changes.find(change => change.family === 'channel').id;
const CANARY = 'CANARY-doc-lease-91c2-never-on-the-wire';
let store, entry, secret, npub;

const posts = () => net.fetch.mock.calls.filter(([, init]) => (init?.method || 'GET') !== 'GET')
  .map(([url, init]) => ({ path: new URL(String(url)).pathname, body: typeof init?.body === 'string' ? init.body : '' }));

function echo(url, init) {
  const body = JSON.parse(init.body);
  const id = crypto.randomUUID();
  if (body.e1) {
    const m = verifyWriteManifestEvent(body.e1.m_event);
    const h = m.header;
    const message = { id: h.record_uuid, workspace_id: h.workspace_uuid, scope_id: h.scope_uuid, channel_id: h.channel_uuid, thread_id: h.thread_uuid,
      body: '[encrypted]', row_version: 1, created_by_actor_npub: nip19.npubEncode(m.author_pubkey),
      metadata: { e1: { v: 1, family: 'message', record_uuid: h.record_uuid, revision_write_uuid: h.revision_write_uuid, content_digest: m.content_digest,
        epoch: h.epoch, key_id: h.key_id, policy_generation: h.policy_generation, m_event: body.e1.m_event, container_b64url: body.e1.container_b64url, notify_pubkeys: m.notify_pubkeys } } };
    return { message, thread: { id: message.thread_id, source_message_id: message.id } };
  }
  const threadId = crypto.randomUUID();
  return { message: { id, workspace_id: WS, scope_id: SCOPE, channel_id: CHANNEL, thread_id: threadId, body: body.body, row_version: 1, created_by_actor_npub: npub, metadata: body.metadata || {} },
    thread: { id: threadId, source_message_id: id } };
}

async function setup({ encrypted, unknown = false }) {
  vi.stubEnv('VITE_E1_PILOT', '1');
  secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  npub = nip19.npubEncode(pubkey);
  net.identity = { pubkeyHex: pubkey, signEvent: async (template) => finalizeEvent({ ...template }, secret) };
  net.fetch = vi.fn(async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'POST' && /\/channels\/[^/]+\/messages$/.test(new URL(String(url)).pathname)) {
      return new Response(JSON.stringify(echo(url, init)), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  resetE1ExpectationCacheForTests();
  Object.assign(getE1KeyStore(), encrypted ? await makeCustodyWithWorkspace(pubkey, WS) : makeCustodyStore());
  const { initApp } = await import('../src/app.js');
  initApp();
  store = net.stores.get('chat');
  for (const name of ['stopDrive', 'startSharedLiveQueries', 'stopWorkspaceLiveQueries', 'resolveChatProfile', 'rememberPeople',
    'updateWorkspaceBootstrapPrompt', 'persistWorkspaceSettings', 'syncRoute', 'ensureBackgroundSync', 'refreshUnreadFlags',
    'requestTowerSyncFamily', 'scheduleChatFeedScrollToBottom', 'startWorkspaceLiveQueries']) store[name] = vi.fn();
  entry = normalizeWorkspaceEntry({
    workspaceId: WS, towerServiceNpub: nip19.npubEncode('61'.repeat(32)), workspaceServiceNpub: nip19.npubEncode('62'.repeat(32)),
    workspaceOwnerNpub: npub, appNpub: nip19.npubEncode('63'.repeat(32)), pgSessionNpub: npub, pgBackendMode: true,
    directHttpsUrl: 'https://tower.example', name: 'Deck e2e',
    // An unknown workspace carries no server capability statement and no local E1 state.
    ...(unknown ? {} : { capabilities: encrypted ? ['pg_workspace_sync', 'workspace_e1_v1'] : ['pg_workspace_sync'] }),
    ...(encrypted ? { e1: { mode: 'encrypted_active', policy_generation: 1 } } : {}),
  });
  Object.assign(store, { session: { npub, method: 'extension' }, knownWorkspaces: [entry], selectedWorkspaceKey: entry.workspaceKey,
    currentWorkspaceOwnerNpub: npub, ownerNpub: npub, backendUrl: entry.directHttpsUrl });
  setActiveSessionNpub(npub);
  configureE1RequestGate({
    activeContext: () => ({ workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace }),
    contextFor: (id) => (id === WS ? { workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace } : null),
  });
  const db = openWorkspaceDb(entry.workspaceKey); await db.open();
  await Promise.all(db.tables.map(table => table.clear()));
  await applyPgRecordChanges(store, { ...fixture.one_message_delta, changes: fixture.canonical_upserts.changes, next_cursor: 'c', has_more: false });
  store.scopes = await getWorkspaceDb().scopes.toArray();
  store.channels = await getWorkspaceDb().channels.toArray();
  Object.assign(store, { navSection: 'status', selectedBoardId: '__all__', selectedChannelId: null });
}


globalThis.requestAnimationFrame ||= (fn) => setTimeout(fn, 0);
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const TWO_PROTOCOLS = { lease: null, document_edit_protocol: 'document_edit_session_v1', document_edit_protocols: ['document_edit_session_v1', 'document_concurrent_edit_v1'] };
let tower;

function towerFetch() {
  tower = { calls: [], container: null, doc: null, leases: 0, bodyReads: 0, patches: [], tamper: false, objects: new Map() };
  let objectId = crypto.randomUUID();
  net.fetch = vi.fn(async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    tower.calls.push({ method, path: u.pathname, body: typeof init.body === 'string' ? init.body : '' });
    if (u.pathname.endsWith('/storage/prepare')) {
      objectId = crypto.randomUUID();
      return json({ object_id: objectId, upload_url: `https://tower.example/api/v4/storage/${objectId}`, method: 'PUT' }, 201);
    }
    if (u.pathname.startsWith('/api/v4/storage/') && method === 'PUT') {
      const raw = new Uint8Array(await new Response(init.body).arrayBuffer());
      // The JSON upload fallback wraps the container as { base64_data }.
      let bytes = raw;
      try { const wrapped = JSON.parse(new TextDecoder().decode(raw)); if (wrapped?.base64_data) bytes = Uint8Array.from(atob(wrapped.base64_data), (c) => c.charCodeAt(0)); } catch {}
      tower.objects.set(u.pathname.split('/')[4], bytes);
      tower.container = bytes;
      return json({ ok: true });
    }
    if (u.pathname.endsWith('/complete')) return json({ ok: true });
    if (/\/channels\/[^/]+\/docs$/.test(u.pathname) && method === 'POST') {
      const sent = JSON.parse(init.body);
      const manifest = verifyWriteManifestEvent(sent.e1.m_event);
      const h = manifest.header;
      tower.doc = { id: h.record_uuid, workspace_id: WS, scope_id: h.scope_uuid, channel_id: h.channel_uuid, title: '[encrypted]', row_version: 1, created_by_actor_npub: npub,
        storage_object_id: sent.e1.storage_object_id, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        metadata: { e1: { v: 1, family: 'document', record_uuid: h.record_uuid, revision_write_uuid: h.revision_write_uuid, content_digest: manifest.content_digest,
          epoch: h.epoch, key_id: h.key_id, policy_generation: h.policy_generation, m_event: sent.e1.m_event, storage_object_id: sent.e1.storage_object_id, notify_pubkeys: manifest.notify_pubkeys } } };
      return json({ doc: tower.doc }, 201);
    }
    if (u.pathname.endsWith('/edit-leases') && method === 'GET') return json(TWO_PROTOCOLS);
    if (u.pathname.endsWith('/edit-leases/acquire')) {
      const sent = JSON.parse(init.body);
      tower.leases += 1;
      return json({ document_edit_protocol: sent.document_edit_protocol,
        lease: { id: crypto.randomUUID(), lease_token: crypto.randomUUID(), editor_session_id: sent.editor_session_id, entity_type: 'document', entity_id: sent.entity_id,
          holder_actor_npub: npub, expires_at: new Date(Date.now() + 120000).toISOString() },
        doc: tower.doc, canonical_version: null });
    }
    if (u.pathname.endsWith('/release')) return json({ released: true });
    if (tower.doc && u.pathname.endsWith(`/docs/${tower.doc.id}/body`)) {
      tower.bodyReads += 1;
      const bytes = tower.tamper ? tower.container.map((byte, index) => (index === tower.container.length - 1 ? byte ^ 1 : byte)) : tower.container;
      const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', tower.container))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      return json({ doc: tower.doc,
        canonical_version: { version_id: `${tower.doc.id}:${tower.doc.row_version}`, row_version: tower.doc.row_version, storage_object_id: tower.doc.storage_object_id, body_sha256_hex: sha, size_bytes: tower.container.length },
        body: { object_id: tower.doc.storage_object_id, content_type: 'application/octet-stream', size_bytes: tower.container.length, sha256_hex: sha, encoding: 'base64', base64_data: btoa(String.fromCharCode(...bytes)) } });
    }
    if (tower.doc && u.pathname.endsWith(`/docs/${tower.doc.id}`) && method === 'PATCH') {
      const sent = JSON.parse(init.body);
      tower.patches.push(sent);
      const manifest = verifyWriteManifestEvent(sent.e1.m_event);
      const h = manifest.header;
      tower.doc = { ...tower.doc, row_version: tower.doc.row_version + 1, storage_object_id: sent.e1.storage_object_id, updated_at: new Date().toISOString(),
        metadata: { e1: { ...tower.doc.metadata.e1, revision_write_uuid: h.revision_write_uuid, content_digest: manifest.content_digest, m_event: sent.e1.m_event, storage_object_id: sent.e1.storage_object_id } } };
      return json({ doc: tower.doc });
    }
    if (tower.doc && u.pathname.endsWith(`/docs/${tower.doc.id}`) && method === 'GET') return json({ doc: tower.doc });
    return json({});
  });
}

const acquires = () => tower.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/edit-leases/acquire')).map((call) => JSON.parse(call.body));
const docCreates = () => tower.calls.filter((call) => call.method === 'POST' && /\/channels\/[^/]+\/docs$/.test(call.path));
const waitForAccess = () => vi.waitFor(() => expect(['editing', 'blocked']).toContain(store.docEditAccessState), { timeout: 3000 });

function pendingFields() {
  return { e1_state: 'pending', title: 'Decrypting…', content: '', content_blocks: [], editor_state: null, content_storage_object_id: null, content_storage_status: null, e1_revision: null, e1_author_npub: null };
}

// The next sync page brings Tower's server row (pending until opened); the live query then applies Dexie to the store.
async function redeliver() {
  const { materializeAuxiliaryChanges } = await import('../src/pg-priority-sync.js');
  const { resolveTowerPgWorkspaceContext } = await import('../src/pg-read-hydrator.js');
  await materializeAuxiliaryChanges(store, [{ family: 'doc', id: tower.doc.id, operation: 'upsert', version: String(tower.doc.row_version), workspace_id: WS,
    scope_id: SCOPE, channel_id: CHANNEL, row: tower.doc }], { context: resolveTowerPgWorkspaceContext(store), materializationPriority: 'foreground' });
  store.applyDocuments(await getWorkspaceDb().documents.toArray());
}

// A page reload: nothing in memory; Dexie holds the row as the server delivered it (pending until opened).
async function reload(id) {
  await redeliver();
  await getWorkspaceDb().documents.put({ ...(await getWorkspaceDb().documents.get(id)), ...pendingFields() });
  store.documents = [];
  store.applyDocuments(await getWorkspaceDb().documents.toArray());
  expect(store.documents.find((row) => row.record_id === id)?.e1_state).toBe('pending');
}

async function openFromList(id) {
  await store.handleDocBrowserRowClick('document', id);
  await vi.waitFor(() => expect(store.selectedDocId).toBe(id), { timeout: 3000 });
}

async function createEncryptedDoc() {
  await setup({ encrypted: true });
  (await import('../src/api.js')).setBaseUrl('https://tower.example');
  towerFetch();
  // The document family loads through the real loader (hydrateTowerPgDoc); the documents live query is
  // stubbed in this harness, so its store update is applied after each load.
  store.requestTowerSyncFamily = vi.fn(async (family, id, options) => {
    if (family !== 'document') return null;
    const row = await store.loadTowerSyncTarget('document', id, options);
    store.applyDocuments(await getWorkspaceDb().documents.toArray());
    return row;
  });
  store.navSection = 'docs';
  const created = await store.createDocument(`Doc ${CANARY}`, { scopeId: SCOPE, channelId: CHANNEL });
  expect(created?.record_id).toBeTruthy();
  await waitForAccess();
  return created.record_id;
}

afterEach(async () => {
  store?.closeDocument?.();
  await new Promise((resolve) => setTimeout(resolve, 150));
  vi.unstubAllEnvs(); resetE1RequestGateForTests(); closeWorkspaceDb(); if (entry) await deleteWorkspaceDb(entry.workspaceKey);
});

describe('encrypted document edit access, end to end', () => {
  it('a new encrypted document acquires an exclusive lease through the real gate and opens an editable body', async () => {
    const id = await createEncryptedDoc();
    expect(store.selectedDocId).toBe(id);
    expect(acquires()).toHaveLength(1);
    expect(acquires()[0]).toMatchObject({ entity_type: 'document', entity_id: id, document_edit_protocol: 'document_edit_session_v1', editor_session_id: expect.any(String) });
    expect(store.docEditAccessState).toBe('editing');
    expect(store.docEditAccessMessage).not.toMatch(/unencrypted/);
    expect(store.isSelectedDocContentReadyForEditor()).toBe(true);
    expect(store.isSelectedDocDraftReadyForPersistence()).toBe(true);
    expect(store.pgEditLeaseSessions[`document:${id}`]).toMatchObject({ acquireState: 'held', documentProtocol: 'document_edit_session_v1', lease: { lease_token: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(JSON.stringify(tower.calls)).not.toContain(CANARY);
  });

  it('Retry on an existing blocked encrypted document recovers edit access without a new document', async () => {
    const id = await createEncryptedDoc();
    const documentsBefore = (await getWorkspaceDb().documents.toArray()).map((row) => row.record_id).sort();
    expect(documentsBefore).toContain(id);
    // The pre-fix state of an existing document: blocked by the client gate before any acquire.
    await store.releaseSelectedDocCheckout?.();
    store.pgEditLeaseSessions = { ...store.pgEditLeaseSessions, [`document:${id}`]: { ...store.pgEditLeaseSessions[`document:${id}`],
      acquireState: 'blocked', lease: null, documentProtocol: null, message: 'This action would send unencrypted content to an encrypted workspace.' } };
    Object.assign(store, { docEditAccessState: 'blocked', docEditAccessMessage: 'This action would send unencrypted content to an encrypted workspace.' });
    const before = acquires().length;
    expect(store.retrySelectedDocEditAccess()).toBe(true);
    await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
    expect(store.selectedDocId).toBe(id);
    expect(acquires().slice(before)).toEqual([expect.objectContaining({ entity_id: id, document_edit_protocol: 'document_edit_session_v1' })]);
    expect(docCreates()).toHaveLength(1);
    expect((await getWorkspaceDb().documents.toArray()).map((row) => row.record_id).sort()).toEqual(documentsBefore);
  });
  it('an unknown workspace takes only an exclusive lease and its content stays fail-closed', async () => {
    await setup({ encrypted: false, unknown: true });
    (await import('../src/api.js')).setBaseUrl('https://tower.example');
    towerFetch();
    const { resolveWorkspaceE1State } = await import('../src/e1/workspace-mode.js');
    const { resolveTowerPgWorkspaceContext } = await import('../src/pg-read-hydrator.js');
    expect((await resolveWorkspaceE1State(resolveTowerPgWorkspaceContext(store))).state).toBe('unknown');
    store.navSection = 'docs';
    await store.createDocument(`Doc ${CANARY}`, { scopeId: SCOPE, channelId: CHANNEL, throwOnError: true }).catch(() => null);
    expect(docCreates()).toEqual([]);
    expect(tower.calls.filter((call) => call.method === 'PUT')).toEqual([]);
    const { acquirePgEditLeaseForRecord } = await import('../src/pg-edit-session.js');
    const { updateTowerPgDocFromLocal } = await import('../src/pg-write-adapter.js');
    const row = { record_id: crypto.randomUUID(), pg_backend: true, sync_status: 'synced', record_state: 'active', version: 1, title: 'Existing', content: '',
      scope_id: SCOPE, pg_channel_id: CHANNEL, channel_id: CHANNEL };
    await acquirePgEditLeaseForRecord(store, row, 'document');
    expect(acquires()).toEqual([expect.objectContaining({ entity_id: row.record_id, document_edit_protocol: 'document_edit_session_v1' })]);
    const before = tower.calls.length;
    await expect(updateTowerPgDocFromLocal(store, { ...row, content: `Body ${CANARY}` }, row)).rejects.toMatchObject({ code: 'e1_state_unknown' });
    expect(tower.calls.slice(before).filter((call) => call.method !== 'GET')).toEqual([]);
    expect(JSON.stringify(tower.calls)).not.toContain(CANARY);
  });
  it('reload: a pending re-delivery never short-circuits open; the body is fetched, decrypted, leased exclusively, edited and saved under the fences', async () => {
    const id = await createEncryptedDoc();
    await store.closeDocument?.();
    // Reload: the server row is pending; the open hydrates and decrypts it.
    await reload(id);
    const firstReads = tower.bodyReads;
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    expect(tower.bodyReads).toBeGreaterThan(firstReads);
    await store.closeDocument?.();
    // Same signed revision re-delivered pending while the decrypted copy is held: kept whole, never a mixed row.
    await redeliver();
    const kept = store.documents.find((row) => row.record_id === id);
    expect(kept).toMatchObject({ e1_state: 'decrypted', content_storage_status: 'loaded', e1_author_npub: npub });
    expect(kept.title).toContain(CANARY);
    // Another reload: opening must fetch and decrypt the body again.
    await reload(id);
    const reads = tower.bodyReads;
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    expect(tower.bodyReads).toBeGreaterThan(reads);
    expect(store.e1RowAttrs(store.selectedDocument)).toMatchObject({ 'data-e1-state': 'verified', 'data-author-npub': npub });
    expect(store.isSelectedDocContentReadyForEditor()).toBe(true);
    // The post-acquire fresh head read (requireFresh) opens the container through the verified path.
    const fresh = await store.hydrateSelectedDocWithRetry(id, { requireFresh: true, requireComplete: true });
    expect(fresh).toMatchObject({ record_id: id, e1_state: 'decrypted', e1_author_npub: npub, content_storage_status: 'loaded' });
    expect(fresh.title).toContain(CANARY);
    expect(fresh.e1_revision.revision_write_uuid).toBe(tower.doc.metadata.e1.revision_write_uuid);
    expect(store.beginSelectedDocLeaseAcquisition()).toBeTruthy();
    await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
    expect(acquires().at(-1)).toMatchObject({ entity_id: id, document_edit_protocol: 'document_edit_session_v1' });
    const lease = store.pgEditLeaseSessions[`document:${id}`].lease;
    const before = tower.doc.metadata.e1.revision_write_uuid;
    Object.assign(store, { docEditorMode: 'source', docEditorContent: `Edited ${CANARY}`, docEditDraftDirty: true });
    await store.saveSelectedDocItem();
    expect(tower.patches).toHaveLength(1);
    const patch = tower.patches[0];
    expect(Object.keys(patch).sort()).toEqual(['e1', 'expected_policy_generation', 'lease_token']);
    expect(patch.lease_token).toBe(lease.lease_token);
    const manifest = verifyWriteManifestEvent(patch.e1.m_event);
    // Tower's exclusive E1 fence: a valid lease token plus previous_revision_id/base_row_version equal to the current head.
    expect(manifest).toMatchObject({ operation: 'update', previous_revision_id: before, base_row_version: '1', author_pubkey: getPublicKey(secret) });
    expect(JSON.stringify(tower.calls)).not.toContain(CANARY);
  });

  it.each([
    ['locked custody', async () => { await getE1KeyStore().lock?.(); }, 'locked'],
    ['a tampered container', async () => { tower.tamper = true; }, 'verify_failed'],
  ])('reload with %s: the document stays fail-closed and no lease is requested', async (_label, arrange, state) => {
    const id = await createEncryptedDoc();
    await store.closeDocument?.();
    await reload(id);
    await arrange();
    const before = acquires().length;
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe(state), { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(store.isSelectedDocContentReadyForEditor()).toBe(false);
    expect(store.isSelectedDocDraftReadyForPersistence()).toBe(false);
    expect(await store.beginSelectedDocLeaseAcquisition()).toBe(false);
    expect(acquires().length).toBe(before);
    expect(store.docEditAccessState).not.toBe('editing');
    expect(store.e1RowAttrs(store.selectedDocument)['data-author-npub']).toBe('');
  });
  it('an existing document persisted as a mixed pending/loaded row recovers on open with the same id', async () => {
    const id = await createEncryptedDoc();
    await store.closeDocument?.();
    await reload(id);
    // What an earlier build could persist: pending E1 fields with copied loaded storage status.
    const mixed = { ...(await getWorkspaceDb().documents.get(id)), content_storage_status: 'loaded', content: '', content_blocks: [] };
    await getWorkspaceDb().documents.put(mixed);
    store.documents = [mixed];
    // Any prefetch (mention or link hydration, not only the open retry) must not treat it as loaded.
    const prefetchReads = tower.bodyReads;
    await store.prefetchFlightDeckDoc(id);
    expect(tower.bodyReads).toBe(prefetchReads + 1);
    await getWorkspaceDb().documents.put(mixed);
    store.documents = [mixed];
    const reads = tower.bodyReads;
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    expect(tower.bodyReads).toBeGreaterThan(reads);
    expect(store.selectedDocument.title).toContain(CANARY);
    expect(store.selectedDocId).toBe(id);
    expect(docCreates()).toHaveLength(1);
  });
  it('a verified-state change with identical text and version still replaces the in-memory author and base revision', async () => {
    const id = await createEncryptedDoc();
    const current = store.documents.find((row) => row.record_id === id);
    expect(current.e1_state).toBe('decrypted');
    const other = nip19.npubEncode('77'.repeat(32));
    const next = { ...current, pg_e1: { ...current.pg_e1, m_event: { ...current.pg_e1.m_event, id: 'b'.repeat(64) } },
      e1_author_npub: other, e1_revision: { ...current.e1_revision, revision_write_uuid: crypto.randomUUID(), author_pubkey: '77'.repeat(32), operation: 'update' } };
    store.applyDocuments(store.documents.map((row) => (row.record_id === id ? next : row)));
    const applied = store.documents.find((row) => row.record_id === id);
    expect(applied.e1_author_npub).toBe(other);
    expect(applied.e1_revision.revision_write_uuid).toBe(next.e1_revision.revision_write_uuid);
  });
  describe('purge never resurrects plaintext through the live query', () => {
    // Real section live queries: Dexie changes reach the store through applyDocuments, as in the app.
    async function openDecryptedWithLiveQueries() {
      const id = await createEncryptedDoc();
      await store.closeDocument?.();
      await reload(id);
      await openFromList(id);
      await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
      const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
      store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
      store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
      store.startWorkspaceLiveQueries();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(store.documents.find((row) => row.record_id === id)?.e1_state).toBe('decrypted');
      // Editing with an unsaved plaintext buffer when the purge arrives.
      expect(store.beginSelectedDocLeaseAcquisition()).toBeTruthy();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      Object.assign(store, { docEditorMode: 'source', docEditorContent: `Unsaved ${CANARY}`, docEditDraftDirty: true });
      expect(JSON.stringify(store.docEditorBlocks) + store.docEditorTitle).toContain(CANARY);
      return id;
    }
    function expectEditorClear() {
      const buffers = JSON.stringify([store.docEditorTitle, store.docEditorContent, store.docEditorBlocks, store.docEditorProseMirrorState,
        store.docEditorContentModel, store.docSavedSnapshot, store.docLocalDraft, store.docRecovery]);
      expect(buffers).not.toContain(CANARY);
      expect(store.docEditDraftDirty).toBe(false);
      expect(store.docEditAccessState).not.toBe('editing');
      expect(store.isSelectedDocDraftReadyForPersistence()).toBe(false);
    }
    function expectNoPlaintext(id) {
      const row = store.documents.find((item) => item.record_id === id);
      expect(row).toBeTruthy();
      expect(row.e1_state).not.toBe('decrypted');
      expect(JSON.stringify(row)).not.toContain(CANARY);
      expect(store.e1RowAttrs(row)['data-e1-state']).not.toBe('verified');
      expect(store.e1RowAttrs(row)['data-author-npub']).toBe('');
      expect(store.isSelectedDocContentReadyForEditor()).toBe(false);
    }

    it('Lock: the open document returns to the cleared state in memory, list and markers', async () => {
      const id = await openDecryptedWithLiveQueries();
      expect(await store.lockE1Workspaces()).toBe(true);
      await vi.waitFor(() => expect(store.documents.find((row) => row.record_id === id)?.e1_state).not.toBe('decrypted'), { timeout: 3000 });
      expectNoPlaintext(id);
      expectEditorClear();
      // A same-revision re-delivery after the purge keeps it cleared.
      await redeliver();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expectNoPlaintext(id);
      expect(await getWorkspaceDb().documents.get(id)).toMatchObject({ e1_purged: true, e1_author_npub: null, e1_reader: null, e1_revision: null });
    });

    it('sign-out: the real logout purges Dexie and leaves no plaintext or document in memory', async () => {
      const id = await openDecryptedWithLiveQueries();
      await store.logout();
      expect(store.documents).toEqual([]);
      expect(store.selectedDocId).toBeNull();
      expect(store.docEditorContent).toBe('');
      const db = openWorkspaceDb(entry.workspaceKey); await db.open();
      const row = await db.documents.get(id);
      expect(row).toMatchObject({ e1_state: 'pending', e1_purged: true, content: '' });
      expect(JSON.stringify(row)).not.toContain(CANARY);
    });

    it('identity change: rows decrypted by the previous reader are cleared in memory', async () => {
      const id = await openDecryptedWithLiveQueries();
      const { purgeE1Plaintext } = await import('../src/e1/purge.js');
      expect(await purgeE1Plaintext(getWorkspaceDb(), { keepReader: '88'.repeat(32) })).toBeGreaterThan(0);
      await vi.waitFor(() => expect(store.documents.find((row) => row.record_id === id)?.e1_state).not.toBe('decrypted'), { timeout: 3000 });
      expectNoPlaintext(id);
      expectEditorClear();
    });

    it('workspace switch: the other workspace never shows this workspace\'s decrypted document', async () => {
      const id = await openDecryptedWithLiveQueries();
      const other = normalizeWorkspaceEntry({ ...entry, workspaceId: crypto.randomUUID(), workspaceKey: undefined, name: 'Other', capabilities: ['pg_workspace_sync'], e1: undefined });
      store.knownWorkspaces = [...store.knownWorkspaces, other];
      // The other workspace's access is already verified here; this checks only what the switch leaves in memory.
      await store.selectWorkspace(other.workspaceKey, { refresh: false, pgVerified: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(store.selectedWorkspaceKey).toBe(other.workspaceKey);
      expect(store.documents.some((row) => row.record_id === id)).toBe(false);
      expect(JSON.stringify(store.documents)).not.toContain(CANARY);
      expect(store.selectedDocId).not.toBe(id);
      await deleteWorkspaceDb(other.workspaceKey).catch(() => {});
    });

    it('locked custody before any purge: a full hydrate rewriting the row pending does not keep the decrypted copy', async () => {
      const id = await openDecryptedWithLiveQueries();
      await getE1KeyStore().lock();
      // replaceDocumentsForOwner (full hydrate) writes the server row without merging.
      await getWorkspaceDb().documents.put({ ...(await getWorkspaceDb().documents.get(id)), ...pendingFields(), e1_reader: null });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expectNoPlaintext(id);
      expectEditorClear();
    });

    it('unlocked: a genuine same-revision re-delivery still keeps the verified decrypt', async () => {
      const id = await openDecryptedWithLiveQueries();
      await redeliver();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const row = store.documents.find((item) => item.record_id === id);
      expect(row).toMatchObject({ e1_state: 'decrypted', e1_author_npub: npub });
      expect(row.title).toContain(CANARY);
      expect(store.isSelectedDocContentReadyForEditor()).toBe(true);
    });
  });
  describe('encrypted document drafts are sealed; no server plaintext survives Lock, sign-out or identity change', () => {
    const SERVER = 'SRVCANARY-4e1d';
    const USER = 'USRCANARY-77ab';
    // Every IndexedDB database and object store on this origin.
    async function scanAllDatabases() {
      const hits = [];
      for (const { name } of await indexedDB.databases()) {
        const request = indexedDB.open(name);
        const db = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        for (const storeName of [...db.objectStoreNames]) {
          const rows = await new Promise((resolve) => {
            const all = db.transaction(storeName).objectStore(storeName).getAll();
            all.onsuccess = () => resolve(all.result); all.onerror = () => resolve([]);
          });
          for (const row of rows) {
            let serialized = '';
            try { serialized = JSON.stringify(row); } catch { serialized = String(row); }
            for (const [label, canary] of [['SERVER', SERVER], ['USER', USER]]) if (serialized.includes(canary)) hits.push(`${storeName}:${label}`);
          }
        }
        db.close();
      }
      return [...new Set(hits)];
    }
    // Walks every store data property, including nested objects, Map and Set values, the closure
    // presentation cache (via peek) and the registered store-keyed caches (WeakMaps cannot be
    // enumerated, so any entry they still hold for this store is reported as `<name>:CACHED`).
    function scanMemory() {
      const hits = new Set();
      const seen = new WeakSet();
      const visit = (value, path, depth) => {
        if (value == null) return;
        if (typeof value === 'string') {
          if (value.includes(SERVER)) hits.add(`${path}:SERVER`);
          if (value.includes(USER)) hits.add(`${path}:USER`);
          return;
        }
        if (typeof value !== 'object' || depth > 12 || seen.has(value)) return;
        seen.add(value);
        if (value instanceof Map) { for (const [entryKey, entry] of value) { visit(entryKey, path, depth + 1); visit(entry, path, depth + 1); } return; }
        if (value instanceof Set) { for (const entry of value) visit(entry, path, depth + 1); return; }
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
        for (const key of Object.keys(value)) {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (descriptor && 'value' in descriptor) visit(descriptor.value, path, depth + 1);
        }
      };
      for (const key of Object.keys(store)) {
        const descriptor = Object.getOwnPropertyDescriptor(store, key);
        if (descriptor && 'value' in descriptor) visit(descriptor.value, key, 0);
      }
      for (const cacheKey of store.chatPresentationCache?.keys?.() || []) visit(store.chatPresentationCache.peek(cacheKey), 'chatPresentationCache', 0);
      // Registered store-keyed caches (WeakMaps): their entry for this store is walked too.
      for (const [name, value] of e1PlaintextCacheEntries(store)) visit(value, name, 0);
      return [...hits];
    }
    async function autosavedDraft() {
      await setup({ encrypted: true });
      (await import('../src/api.js')).setBaseUrl('https://tower.example');
      towerFetch();
      store.requestTowerSyncFamily = vi.fn(async (family, id, options) => {
        if (family !== 'document') return null;
        const row = await store.loadTowerSyncTarget('document', id, options);
        store.applyDocuments(await getWorkspaceDb().documents.toArray());
        return row;
      });
      store.navSection = 'docs';
      const created = await store.createDocument(`Doc ${SERVER}`, { scopeId: SCOPE, channelId: CHANNEL, initialContent: `Body ${SERVER}` });
      await waitForAccess();
      const id = created.record_id;
      await store.closeDocument?.();
      await reload(id);
      await openFromList(id);
      await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
      const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
      store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
      store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
      store.startWorkspaceLiveQueries();
      await store.refreshMentionDocumentIndex?.();
      store.beginSelectedDocLeaseAcquisition();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      Object.assign(store, { docEditorMode: 'source', docEditorContent: `Edit ${USER}`, docEditDraftDirty: true });
      const persisted = await store.persistSelectedDocDraft({ immediate: true });
      expect(JSON.stringify(persisted)).toContain(USER);
      await new Promise((resolve) => setTimeout(resolve, 200));
      store.renderMarkdown(`Rendered ${SERVER}`);
      expect(scanMemory()).toEqual(expect.arrayContaining(['mentionDocumentIndex:SERVER', 'docLocalDraft:USER', 'markdown-render:SERVER']));
      // Before any action, the draft is already sealed: only the document row holds plaintext.
      expect(await scanAllDatabases()).toEqual(['documents:SERVER']);
      const stub = await getWorkspaceDb().document_drafts.get(`${WS}:${id}`);
      expect(stub).toMatchObject({ e1_sealed: true, workspace_id: WS, document_id: id });
      expect(Object.keys(stub)).not.toContain('base_document');
      return { id, draftEditorState: JSON.stringify(persisted.editor_state), draftContent: persisted.content };
    }

    for (const action of ['lock', 'logout', 'identity']) {
      it(`${action}: zero server or draft canaries in any IndexedDB store or the store memory`, { timeout: 20000 }, async () => {
        await autosavedDraft();
        if (action === 'lock') expect(await store.lockE1Workspaces()).toBe(true);
        if (action === 'logout') await store.logout();
        if (action === 'identity') {
          // The worker purge for the new reader, and the real login as that identity.
          const other = generateSecretKey();
          const { purgeE1Plaintext } = await import('../src/e1/purge.js');
          await purgeE1Plaintext(getWorkspaceDb(), { keepReader: getPublicKey(other) });
          net.signLogin = async () => finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [], content: '' }, other);
          // The real login waits on profile/relay lookups in this harness (about 5 s).
          try { await store.login('extension'); } finally { net.signLogin = null; }
          expect(store.session.npub).toBe(nip19.npubEncode(getPublicKey(other)));
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(await scanAllDatabases()).toEqual([]);
        expect(scanMemory()).toEqual([]);
      });
    }

    it('Lock from Settings (no record live queries): memory and every store are cleared immediately', async () => {
      const { id } = await autosavedDraft();
      // Settings subscribes to no record live queries; Lock must not depend on them.
      store.stopWorkspaceLiveQueries();
      store.navSection = 'settings';
      store.startWorkspaceLiveQueries();
      // Decrypted encrypted message and task rows held in memory alongside the document.
      const e1 = { pg_e1: { m_event: { id: 'd'.repeat(64) } }, e1_state: 'decrypted', e1_revision: { revision_write_uuid: crypto.randomUUID() }, e1_reader: getPublicKey(secret) };
      store.messages = [...(store.messages || []), { record_id: crypto.randomUUID(), pg_record_type: 'message', body: `Msg ${SERVER}`, ...e1 }];
      store.tasks = [...(store.tasks || []), { record_id: crypto.randomUUID(), pg_record_type: 'task', title: `Task ${SERVER}`, description: SERVER, ...e1 }];
      expect(scanMemory()).toEqual(expect.arrayContaining(['documents:SERVER', 'mentionDocumentIndex:SERVER', 'docEditorContent:USER', 'messages:SERVER', 'tasks:SERVER']));
      expect(await store.lockE1Workspaces()).toBe(true);
      expect(scanMemory()).toEqual([]);
      expect(await scanAllDatabases()).toEqual([]);
      expect(store.selectedDocId).toBe(id);
      expect(store.docEditAccessState).not.toBe('editing');
    });

    it('Lock from Settings clears a cached channel presentation and rendered markdown; reopening the channel shows no plaintext', async () => {
      await autosavedDraft();
      const e1 = { pg_e1: { m_event: { id: 'e'.repeat(64) } }, e1_state: 'decrypted', e1_revision: { revision_write_uuid: crypto.randomUUID() }, e1_reader: getPublicKey(secret) };
      const message = { record_id: crypto.randomUUID(), pg_record_type: 'message', channel_id: CHANNEL, body: `Msg ${SERVER}`, created_at: new Date().toISOString(), ...e1 };
      Object.assign(store, { selectedChannelId: CHANNEL, messages: [message] });
      store.saveCurrentChatPresentation();
      store.renderMarkdown(`Rendered ${SERVER}`);
      store.stopWorkspaceLiveQueries();
      store.navSection = 'settings';
      store.startWorkspaceLiveQueries();
      store.selectedChannelId = null;
      store.messages = [];
      expect(scanMemory()).toEqual(expect.arrayContaining(['chatPresentationCache:SERVER', 'markdown-render:SERVER']));
      expect(registeredE1PlaintextCaches().sort()).toEqual(['autopilot-overview-projection', 'channel-sidebar-projection', 'chat-derived', 'file-browser-rows', 'markdown-render', 'task-board-derived']);
      expect(await store.lockE1Workspaces()).toBe(true);
      expect(scanMemory()).toEqual([]);
      expect(e1PlaintextCachesHolding(store)).not.toContain('markdown-render');
      expect(store.chatPresentationCache.peek(`channel:${CHANNEL}`)).toBeNull();
      store.navSection = 'chat';
      await store.selectChannel(CHANNEL);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(JSON.stringify(store.messages)).not.toContain(SERVER);
      expect(scanMemory()).toEqual([]);
    });

    it('Lock with the restore-choice prompt open clears the opened draft from memory; the sealed draft is offered again after unlock', async () => {
      const { id, draftContent } = await autosavedDraft();
      await store.closeDocument?.();
      await openFromList(id);
      await vi.waitFor(() => expect(store.docDraftChoice?.document_id).toBe(id), { timeout: 3000 });
      store.stopWorkspaceLiveQueries();
      store.navSection = 'settings';
      store.startWorkspaceLiveQueries();
      expect(scanMemory()).toEqual(expect.arrayContaining(['docDraftChoice:USER', 'docDraftChoice:SERVER']));
      expect(await store.lockE1Workspaces()).toBe(true);
      expect(store.docDraftChoice).toBeNull();
      expect(scanMemory()).toEqual([]);
      expect(await scanAllDatabases()).toEqual([]);
      await getE1KeyStore().unlock(getPublicKey(secret));
      const { getDocumentDraft } = await import('../src/db.js');
      expect((await getDocumentDraft(WS, id)).content).toBe(draftContent);
    });

    it('the sealed draft restores exactly after unlocking as the same identity, and never for another identity', async () => {
      const { id, draftEditorState, draftContent } = await autosavedDraft();
      const { getDocumentDraft } = await import('../src/db.js');
      expect(await store.lockE1Workspaces()).toBe(true);
      expect(await getDocumentDraft(WS, id)).toBeNull();
      const keys = getE1KeyStore();
      await keys.unlock(getPublicKey(secret));
      const restored = await getDocumentDraft(WS, id);
      expect(JSON.stringify(restored.editor_state)).toBe(draftEditorState);
      expect(restored.content).toBe(draftContent);
      expect(restored.base_document.title).toContain(SERVER);
      keys.forget();
      await keys.unlock('99'.repeat(32));
      expect(await getDocumentDraft(WS, id)).toBeNull();
    });

    it('a draft write while custody is locked is refused and stores nothing', async () => {
      const { id } = await autosavedDraft();
      expect(await store.lockE1Workspaces()).toBe(true);
      const before = await getWorkspaceDb().document_drafts.get(`${WS}:${id}`);
      const { upsertDocumentDraft } = await import('../src/db.js');
      await expect(upsertDocumentDraft({ workspace_id: WS, document_id: id, e1_document: true, content: `Locked ${USER}` })).rejects.toThrow();
      expect(await getWorkspaceDb().document_drafts.get(`${WS}:${id}`)).toEqual(before);
      expect(await scanAllDatabases()).toEqual([]);
    });

    it('earlier-build plaintext drafts: this reader\'s are sealed before the lock; unattributable ones are kept and reported', async () => {
      const { id } = await autosavedDraft();
      const reader = getPublicKey(secret);
      const legacy = (documentId, baseReader) => ({ draft_key: `${WS}:${documentId}`, workspace_id: WS, document_id: documentId, draft_revision: crypto.randomUUID(),
        updated_at: new Date().toISOString(), dirty_at: new Date().toISOString(), draft_status: 'dirty', title: `Doc ${SERVER}`, content: `Edit ${USER}`,
        base_document: { record_id: documentId, title: `Doc ${SERVER}`, pg_e1: { m_event: { id: 'c'.repeat(64) } }, e1_state: 'decrypted', ...(baseReader ? { e1_reader: baseReader } : {}) } });
      const mine = crypto.randomUUID();
      const unknown = crypto.randomUUID();
      await getWorkspaceDb().document_drafts.bulkPut([legacy(mine, reader), legacy(unknown, null)]);
      expect(await store.lockE1Workspaces()).toBe(true);
      expect(store.e1PanelNotice).toMatch(/1 unsaved document draft\(s\) from an earlier version could not be protected/);
      expect(await getWorkspaceDb().document_drafts.get(`${WS}:${mine}`)).toMatchObject({ e1_sealed: true });
      const kept = await getWorkspaceDb().document_drafts.get(`${WS}:${unknown}`);
      expect(kept.content).toBe(`Edit ${USER}`);
      await getWorkspaceDb().document_drafts.delete(`${WS}:${unknown}`);
      expect(await scanAllDatabases()).toEqual([]);
      await getE1KeyStore().unlock(reader);
      const { getDocumentDraft } = await import('../src/db.js');
      expect((await getDocumentDraft(WS, mine)).content).toBe(`Edit ${USER}`);
      expect(id).toBeTruthy();
    });
  });
  describe('the Edit chip on a document opened in View', () => {
    // The chip's real @click expression from index.html, evaluated against the store.
    const chipClick = async () => {
      const { readFileSync } = await import('node:fs');
      const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
      const tag = html.slice(html.indexOf('data-testid="doc-edit-toggle"'));
      const expression = /@click="([^"]+)"/.exec(tag)[1];
      return new Function('$store', `return (${expression});`)({ chat: store });
    };

    async function openedInView({ acquire } = {}) {
      const id = await createEncryptedDoc();
      await store.closeDocument?.();
      await reload(id);
      if (acquire) {
        const base = net.fetch;
        net.fetch = vi.fn(async (url, init = {}) => (new URL(String(url)).pathname.endsWith('/edit-leases/acquire') ? acquire(url, init) : base(url, init)));
      }
      await openFromList(id);
      await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
      await vi.waitFor(() => expect(store.isSelectedDocDraftReadyForPersistence()).toBe(true), { timeout: 3000 });
      expect(store.docEditorMode).toBe('preview');
      expect(store.docEditAccessState).toBe('ready');
      return id;
    }

    it('enters the rich editor under the exclusive lease, and the edit saves through the encrypted update', async () => {
      const id = await openedInView();
      const before = acquires().length;
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      expect(store.docEditorMode).toBe('rich');
      expect(store.isSelectedDocRichEditorEditable()).toBe(true);
      expect(acquires().slice(before)).toEqual([expect.objectContaining({ entity_id: id, document_edit_protocol: 'document_edit_session_v1' })]);
      // The rich editor's content model (no TipTap DOM in node), then the chip saves and exits.
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `Chip edit ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
      const head = tower.doc.metadata.e1.revision_write_uuid;
      await chipClick();
      await vi.waitFor(() => expect(tower.patches).toHaveLength(1), { timeout: 3000 });
      const manifest = verifyWriteManifestEvent(tower.patches[0].e1.m_event);
      expect(manifest).toMatchObject({ operation: 'update', previous_revision_id: head, base_row_version: '1' });
      expect(Object.keys(tower.patches[0]).sort()).toEqual(['e1', 'expected_policy_generation', 'lease_token']);
      expect(JSON.stringify(tower.calls)).not.toContain(CANARY);
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('ready'), { timeout: 3000 });
    });

    it('standard workspace: the chip still enters the rich editor and negotiates the concurrent session', async () => {
      await setup({ encrypted: false });
      (await import('../src/api.js')).setBaseUrl('https://tower.example');
      towerFetch();
      const id = crypto.randomUUID();
      await getWorkspaceDb().documents.put({ record_id: id, owner_npub: npub, title: 'Plain doc', content: 'Plain body', content_blocks: [], pg_backend: true,
        pg_record_type: 'doc', sync_status: 'synced', record_state: 'active', version: 1, scope_id: SCOPE, pg_channel_id: CHANNEL, channel_id: CHANNEL,
        pg_workspace_id: WS, updated_at: new Date().toISOString() });
      store.navSection = 'docs';
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      await openFromList(id);
      await vi.waitFor(() => expect(store.isSelectedDocDraftReadyForPersistence()).toBe(true), { timeout: 3000 });
      expect(store.docEditorMode).toBe('preview');
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      expect(store.docEditorMode).toBe('rich');
      expect(acquires().at(-1)).toMatchObject({ entity_id: id, document_edit_protocol: 'document_concurrent_edit_v1' });
    });

    it('a second save after the first is not a false conflict (accepted row keeps the verified body identity)', async () => {
      await openedInView();
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      for (const [round, text] of [[1, 'First'], [2, 'Second']]) {
        await chipClick();
        await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
        Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `${text} ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
        await chipClick();
        await vi.waitFor(() => expect(tower.patches.length === round || store.docEditAccessState === 'conflict').toBe(true), { timeout: 3000 });
        expect(store.docEditAccessMessage).not.toMatch(/Newer version available/);
        expect(tower.patches).toHaveLength(round);
        await vi.waitFor(() => expect(store.docEditAccessState).toBe('ready'), { timeout: 3000 });
      }
      expect(verifyWriteManifestEvent(tower.patches[1].e1.m_event)).toMatchObject({ operation: 'update', base_row_version: '2' });
    });

    it('a persisted decrypted row without a stored body hash opens without a body read and still saves (verified digest identity)', async () => {
      const id = await openedInView();
      await store.closeDocument?.();
      // What a same-revision sync merge or an accepted save leaves: decrypted, loaded, body hash fields empty.
      const row = { ...(await getWorkspaceDb().documents.get(id)), pg_canonical_body_sha256_hex: null, content_sha256_hex: '', pg_canonical_storage_object_id: null };
      await getWorkspaceDb().documents.put(row);
      store.documents = [row];
      const reads = tower.bodyReads;
      await openFromList(id);
      await vi.waitFor(() => expect(store.isSelectedDocDraftReadyForPersistence()).toBe(true), { timeout: 3000 });
      expect(tower.bodyReads).toBe(reads);
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `Persisted ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
      await chipClick();
      await vi.waitFor(() => expect(tower.patches.length === 1 || store.docEditAccessState === 'conflict').toBe(true), { timeout: 3000 });
      expect(store.docEditAccessMessage).not.toMatch(/Newer version available/);
      expect(tower.patches).toHaveLength(1);
    });

    it('a cached decrypted row without a verified digest is read and verified again on open, then saves', async () => {
      const id = await openedInView();
      await store.closeDocument?.();
      const cached = await getWorkspaceDb().documents.get(id);
      const row = { ...cached, e1_revision: { ...cached.e1_revision, content_digest: undefined } };
      await getWorkspaceDb().documents.put(row);
      store.documents = [row];
      const reads = tower.bodyReads;
      await openFromList(id);
      await vi.waitFor(() => expect(tower.bodyReads).toBeGreaterThan(reads), { timeout: 3000 });
      await vi.waitFor(() => expect(store.selectedDocument?.e1_revision?.content_digest).toMatch(/^[0-9a-f]{64}$/), { timeout: 3000 });
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `Reverified ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
      await chipClick();
      await vi.waitFor(() => expect(tower.patches.length === 1 || store.docEditAccessState === 'conflict').toBe(true), { timeout: 3000 });
      expect(tower.patches).toHaveLength(1);
    });

    it('a real newer server revision still stops the save with the conflict (fence unchanged)', async () => {
      await openedInView();
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      // Another writer advanced the head on the server.
      tower.doc = { ...tower.doc, row_version: 2 };
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `Stale ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
      await chipClick();
      await vi.waitFor(() => expect(['conflict', 'recovery']).toContain(store.docEditAccessState), { timeout: 3000 });
      expect(tower.patches).toHaveLength(0);
    });

    // A pre-fix sealed draft: base unavailable, null base hash, correct v1 ids, no content signature.
    async function sealOldDraft(id, head, baseOverrides = {}, draftOverrides = {}) {
      const { upsertDocumentDraft } = await import('../src/db.js');
      return upsertDocumentDraft({ workspace_id: WS, document_id: id, e1_document: true, title: head.title, content: 'OLD-DRAFT-USER-TEXT', content_blocks: [], editor_state: null,
        editor_mode: 'rich', draft_status: 'dirty', base_available: false, base_row_version: 1, base_version_id: `${id}:1`,
        base_storage_object_id: head.pg_canonical_storage_object_id, base_body_sha256_hex: null,
        base_document: { ...head, pg_canonical_body_sha256_hex: null, content_sha256_hex: '', ...baseOverrides }, needs_head_check: false,
        dirty_at: new Date().toISOString(), ...draftOverrides });
    }
    async function resumeAndSave(id) {
      await openFromList(id);
      await vi.waitFor(() => expect(store.docDraftChoice?.document_id).toBe(id), { timeout: 3000 });
      await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
      await store.resumeSelectedDocDraft();
      expect(store.docEditorContent).toBe('OLD-DRAFT-USER-TEXT');
      // Wait for the Resume acquisition to settle, then exactly ONE chip click (no retry that could mask a skipped save).
      await vi.waitFor(() => expect(store.docEditAccessState).not.toBe('acquiring'), { timeout: 3000 });
      const resumed = { state: store.docEditAccessState, mode: store.docEditorMode, baseAvailable: store.docEditBaseAvailable };
      const before = tower.calls.length;
      await chipClick();
      await new Promise((resolve) => setTimeout(resolve, 600));
      resumed.writes = tower.calls.slice(before).filter((call) => call.method !== 'GET')
        .map((call) => `${call.method} ${call.path.replace(/[0-9a-f-]{36}/g, ':u').replace('/api/v4/flightdeck-pg/workspaces/:u', '')}`);
      return resumed;
    }

    it('an old sealed draft of the same signed revision resumes with a repaired base and saves once', async () => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head);
      const resumed = await resumeAndSave(id);
      // Resume opens the real editor under the lease: the single chip click is a real save.
      expect(resumed).toMatchObject({ baseAvailable: true, state: 'editing', mode: 'rich' });
      expect(tower.patches).toHaveLength(1);
      const patchAt = resumed.writes.indexOf('PATCH /docs/:u');
      expect(patchAt).toBeGreaterThanOrEqual(0);
      expect(resumed.writes.slice(0, patchAt)).not.toContain('POST /edit-leases/:u/release');
      expect(verifyWriteManifestEvent(tower.patches[0].e1.m_event)).toMatchObject({ operation: 'update', previous_revision_id: head.e1_revision.revision_write_uuid, base_row_version: '1' });
    });

    it.each([
      ['a base manifest that is not the head revision', (head) => ({ pg_e1: { ...head.pg_e1, m_event: { ...head.pg_e1.m_event, id: 'f'.repeat(64) } } }), () => {}],
      ['a tampered base manifest signature', (head) => ({ pg_e1: { ...head.pg_e1, m_event: { ...head.pg_e1.m_event, sig: '0'.repeat(128) } } }), () => {}],
      ['a base claiming decrypted without a signed manifest', () => ({ pg_e1: null }), () => {}],
    ])('no repair for %s: recovery, 0 PATCH, draft preserved', async (_label, baseOverrides, arrange) => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head, baseOverrides(head));
      arrange();
      const resumed = await resumeAndSave(id);
      expect(resumed).toMatchObject({ state: 'recovery', baseAvailable: false });
      expect(tower.patches).toHaveLength(0);
      expect(store.docEditorContent).toBe('OLD-DRAFT-USER-TEXT');
    });

    it('a newer server head is still caught by the strict pre-save head check: conflict, 0 PATCH, draft preserved', async () => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head);
      tower.doc = { ...tower.doc, row_version: 2 };
      await resumeAndSave(id);
      expect(tower.patches).toHaveLength(0);
      expect(['conflict', 'recovery']).toContain(store.docEditAccessState);
      expect(store.docEditorContent).toBe('OLD-DRAFT-USER-TEXT');
    });

    it('the proof uses only the signed manifest: an unsigned base digest field is ignored', async () => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head, { e1_revision: { ...head.e1_revision, content_digest: 'ab'.repeat(32) } });
      const resumed = await resumeAndSave(id);
      expect(resumed.baseAvailable).toBe(true);
      expect(tower.patches).toHaveLength(1);
    });

    it.each([
      ['a different storage object', (head) => ({ base_storage_object_id: crypto.randomUUID() })],
      ['a different base row version', () => ({ base_row_version: 2, base_version_id: undefined })],
    ])('no repair for %s', async (_label, draftOverrides) => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head, {}, draftOverrides(head));
      const resumed = await resumeAndSave(id);
      expect(resumed.baseAvailable).toBe(false);
      expect(tower.patches).toHaveLength(0);
    });

    it('after an in-place autosave the editor base stays verified, so a sealed draft written next resumes and saves', async () => {
      const id = await openedInView();
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      const { createDocumentEditorState } = await import('../src/docs/editor/document-editor-store.js');
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: `Autosave one ${CANARY}`, content_blocks: [] }).contentModel, docEditDraftDirty: true });
      await store.saveSelectedDocItem({ autosave: true });
      expect(tower.patches).toHaveLength(1);
      expect(store.docEditAccessState).toBe('editing');
      const digest = verifyWriteManifestEvent(tower.patches[0].e1.m_event).content_digest;
      // Immediately after the accepted save, before any later repair: verified base at v2.
      expect(store.docEditBaseAvailable).toBe(true);
      expect(store.docEditBaseRowVersion).toBe(2);
      expect(store.docEditBaseBodySha256Hex).toBe(digest);
      // The user keeps typing; the sealed local draft records that verified base.
      Object.assign(store, { docEditorContentModel: createDocumentEditorState({ content: 'AFTER-AUTOSAVE-USER-TEXT', content_blocks: [] }).contentModel, docEditDraftDirty: true });
      const draft = await store.persistSelectedDocDraft({ immediate: true });
      expect(draft).toMatchObject({ base_available: true, base_row_version: 2, base_body_sha256_hex: digest });
      // Reload: the draft is offered, resumes on the verified base and saves once more.
      await store.releaseSelectedDocCheckout?.();
      await store.closeDocument?.();
      store.documents = [];
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      await openFromList(id);
      await vi.waitFor(() => expect(store.docDraftChoice?.document_id).toBe(id), { timeout: 3000 });
      await store.resumeSelectedDocDraft();
      expect(store.docEditAccessState).not.toBe('recovery');
      expect(store.docEditBaseAvailable).toBe(true);
      for (let click = 0; click < 2 && tower.patches.length === 1; click += 1) {
        await chipClick();
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      expect(tower.patches).toHaveLength(2);
      expect(verifyWriteManifestEvent(tower.patches[1].e1.m_event)).toMatchObject({ operation: 'update', base_row_version: '2' });
    });

    it('Resume with a refused lease stays in preview, not editable, with no save and the draft preserved', async () => {
      const id = await openedInView();
      const head = store.selectedDocument;
      await store.closeDocument?.();
      await sealOldDraft(id, head);
      const base = net.fetch;
      net.fetch = vi.fn(async (url, init = {}) => (new URL(String(url)).pathname.endsWith('/edit-leases/acquire')
        ? json({ error: { code: 'edit_lease_held', message: 'Another editor holds this document' } }, 409) : base(url, init)));
      await openFromList(id);
      await vi.waitFor(() => expect(store.docDraftChoice?.document_id).toBe(id), { timeout: 3000 });
      await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
      await store.resumeSelectedDocDraft();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('blocked'), { timeout: 3000 });
      expect(store.docEditorMode).toBe('preview');
      expect(store.isSelectedDocRichEditorEditable()).toBe(false);
      expect(store.docEditorContent).toBe('OLD-DRAFT-USER-TEXT');
      expect(tower.patches).toHaveLength(0);
      const { getDocumentDraft } = await import('../src/db.js');
      expect(await getDocumentDraft(WS, id)).toBeTruthy();
    });

    it.each([
      ['editing (lease held)', 'editing', true],
      ['recovery (lease released)', 'recovery', false],
    ])('Save and exit on a dirty draft shown in preview changes nothing and sends nothing: %s', async (_label, state, leaseHeld) => {
      const id = await openedInView();
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('editing'), { timeout: 3000 });
      if (!leaseHeld) {
        const { setPgEditLeaseSession } = await import('../src/pg-edit-session.js');
        setPgEditLeaseSession(store, 'document', id, { lease: null, acquireState: null });
      }
      const recoveryMessage = 'The saved version this draft began from could not be verified. Your draft is preserved locally; saving will keep it as a separate recovery draft.';
      Object.assign(store, { docEditAccessState: state, docEditorMode: 'preview', docEditorContent: 'UNSAVED-IN-PREVIEW', docEditDraftDirty: true,
        ...(state === 'recovery' ? { docEditAccessMessage: recoveryMessage } : {}) });
      const lease = store.pgEditLeaseSessions[`document:${id}`]?.lease || null;
      const before = tower.calls.length;
      expect(await store.saveAndExitSelectedDocEditMode()).toBe(false);
      expect(tower.calls.slice(before).filter((call) => call.method !== 'GET')).toEqual([]);
      expect(store).toMatchObject({ docEditAccessState: state, docEditorMode: 'preview', docEditorContent: 'UNSAVED-IN-PREVIEW', docEditDraftDirty: true });
      expect(store.pgEditLeaseSessions[`document:${id}`]?.lease || null).toEqual(lease);
      expect(store.docEditAccessMessage).toBe(state === 'recovery' ? recoveryMessage : 'Your draft is not saved yet. Open the editor to review and save it.');
    });

    it('standard workspace: Resume of a plain draft also opens the real editor under the concurrent session', async () => {
      await setup({ encrypted: false });
      (await import('../src/api.js')).setBaseUrl('https://tower.example');
      towerFetch();
      const id = crypto.randomUUID();
      await getWorkspaceDb().documents.put({ record_id: id, owner_npub: npub, title: 'Plain doc', content: 'Plain body', content_blocks: [], pg_backend: true,
        pg_record_type: 'doc', sync_status: 'synced', record_state: 'active', version: 1, scope_id: SCOPE, pg_channel_id: CHANNEL, channel_id: CHANNEL,
        pg_workspace_id: WS, updated_at: new Date().toISOString() });
      const { upsertDocumentDraft } = await import('../src/db.js');
      await upsertDocumentDraft({ workspace_id: WS, document_id: id, title: 'Plain doc', content: 'PLAIN-DRAFT', content_blocks: [], draft_status: 'dirty',
        base_available: true, base_row_version: 1, base_version_id: `${id}:1`, dirty_at: new Date().toISOString() });
      store.navSection = 'docs';
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      await openFromList(id);
      await vi.waitFor(() => expect(store.docDraftChoice?.document_id).toBe(id), { timeout: 3000 });
      const before = tower.calls.length;
      await store.resumeSelectedDocDraft();
      await vi.waitFor(() => expect(store.docEditAccessState).not.toBe('acquiring'), { timeout: 3000 });
      expect(store.docEditorContent).toBe('PLAIN-DRAFT');
      expect(store.docEditorMode).toBe('rich');
      expect(acquires().at(-1)).toMatchObject({ entity_id: id, document_edit_protocol: 'document_concurrent_edit_v1' });
      expect(tower.calls.slice(before).some((call) => call.path.endsWith('/release'))).toBe(false);
    });

    it('a refused lease leaves the document in View and not editable', async () => {
      await openedInView({ acquire: async () => json({ error: { code: 'edit_lease_held', message: 'Another editor holds this document' } }, 409) });
      await chipClick();
      await vi.waitFor(() => expect(store.docEditAccessState).toBe('blocked'), { timeout: 3000 });
      expect(store.docEditorMode).toBe('preview');
      expect(store.isSelectedDocRichEditorEditable()).toBe(false);
      expect(tower.patches).toHaveLength(0);
    });
  });
});

// Encrypted documents decrypt only when opened. While A reads an open document, another member (B) saves a newer signed
// revision; A's record-sync page then brings it as a pending copy. The open document must be read and decrypted again at
// that revision without Try again (M1-23), and never while locked, for another identity, over a user's edits, or stale.
describe('an open encrypted document follows another member\'s newer revision', () => {
  const B_TEXT = 'Remote edit 5d7e by another member';
  let other;

  async function makeOtherMember() {
    const { shareCustodyByBackup } = await import('./helpers/e1-custody.js');
    const otherSecret = generateSecretKey();
    const hex = getPublicKey(otherSecret);
    other = { hex, npub: nip19.npubEncode(hex), keys: await shareCustodyByBackup(getE1KeyStore(), WS, hex),
      signer: { pubkeyHex: hex, npub: nip19.npubEncode(hex), signEvent: async (template) => finalizeEvent({ ...template }, otherSecret) } };
  }

  // B saves through the real E1 document write path and B's own request-gate context; A's context is restored after.
  async function remoteEdit(id, text = B_TEXT) {
    const { writeE1Document } = await import('../src/e1/pg-writes.js');
    const gateFor = (sessionNpub) => ({
      activeContext: () => ({ workspaceId: WS, sessionNpub, workspace: store.currentWorkspace }),
      contextFor: (workspaceId) => (workspaceId === WS ? { workspaceId: WS, sessionNpub, workspace: store.currentWorkspace } : null),
    });
    // B edits Tower's current head (B's own device has it decrypted).
    const head = { record_id: id, e1_revision: { revision_write_uuid: tower.doc.metadata.e1.revision_write_uuid } };
    configureE1RequestGate(gateFor(other.npub));
    try {
      await writeE1Document({
        context: { workspaceId: WS, workspaceOwnerNpub: npub, baseUrl: 'https://tower.example', appNpub: entry.appNpub },
        channel: { record_id: CHANNEL, scope_id: SCOPE },
        document: { record_id: id, title: `Doc ${CANARY}`, e1_revision: head.e1_revision,
          e1_document_body: JSON.stringify({ format: 'document_content_v1', content_model: { content: text, content_format: 'markdown' } }) },
        previousDocument: head, operation: 'update', mentions: [], metadata: {}, saveFields: { row_version: tower.doc.row_version },
        keyring: other.keys, signer: other.signer, requestOptions: { baseUrl: 'https://tower.example' },
      });
    } finally {
      configureE1RequestGate(gateFor(npub));
    }
  }

  // A opens the document for reading; B's save lands while A's body read is in flight, and A gets the older body.
  async function openWhileRemoteEditLands() {
    const id = await createEncryptedDoc();
    await makeOtherMember();
    await store.closeDocument?.();
    await reload(id);
    const base = net.fetch.getMockImplementation();
    let held = false;
    net.fetch.mockImplementation(async (url, init = {}) => {
      if (!held && new URL(String(url)).pathname.endsWith(`/docs/${id}/body`)) {
        held = true;
        const before = { doc: tower.doc, container: tower.container };
        await remoteEdit(id);
        tower.bodyReads += 1;
        return bodyResponseFor(before);
      }
      return base(url, init);
    });
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    expect(held).toBe(true);
    // Tower's head is now B's revision; A shows its own older revision.
    expect(tower.doc.metadata.e1.m_event.pubkey).toBe(other.hex);
    expect(store.selectedDocument.e1_author_npub).toBe(npub);
    expect(store.docEditAccessState).not.toBe('editing');
    net.fetch.mockImplementation(base);
    return id;
  }

  // Tower's body response for a captured revision (same shape as the stub), so a held read never touches live state.
  async function bodyResponseFor({ doc, container }) {
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', container))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return json({ doc,
      canonical_version: { version_id: `${doc.id}:${doc.row_version}`, row_version: doc.row_version, storage_object_id: doc.storage_object_id, body_sha256_hex: sha, size_bytes: container.length },
      body: { object_id: doc.storage_object_id, content_type: 'application/octet-stream', size_bytes: container.length, sha256_hex: sha, encoding: 'base64',
        base64_data: btoa(String.fromCharCode(...container)) } });
  }

  const shown = () => ({ state: store.selectedDocument?.e1_state, author: store.selectedDocument?.e1_author_npub || '',
    revision: store.selectedDocument?.e1_revision?.revision_write_uuid || null, remoteText: JSON.stringify(store.selectedDocument || {}).includes(B_TEXT) });

  it('the record-sync page with the newer revision is read and decrypted again: verified, by the other member, no Try again', { timeout: 40000 }, async () => {
    const id = await openWhileRemoteEditLands();
    const reads = tower.bodyReads;
    await redeliver();
    await vi.waitFor(async () => {
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      expect(shown()).toEqual({ state: 'decrypted', author: other.npub, revision: tower.doc.metadata.e1.revision_write_uuid, remoteText: true });
    }, { timeout: 5000 });
    expect(tower.bodyReads).toBe(reads + 1);
    expect(store.e1RowAttrs(store.selectedDocument)).toMatchObject({ 'data-record-id': id, 'data-e1-state': 'verified', 'data-author-npub': other.npub });
    expect(JSON.stringify(tower.calls.slice(-3))).not.toContain(B_TEXT);
  });

  const negatives = {
    'locked custody': async () => { await getE1KeyStore().lock(); },
    'another signed-in identity': async () => { store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' }; },
    'unsaved edits in the open editor': async () => { store.docEditDraftDirty = true; },
  };
  for (const [name, arrange] of Object.entries(negatives)) {
    it(`${name}: the newer revision is not read automatically`, { timeout: 40000 }, async () => {
      await openWhileRemoteEditLands();
      await arrange();
      const reads = tower.bodyReads;
      await redeliver();
      await new Promise((resolve) => setTimeout(resolve, 400));
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      expect(tower.bodyReads).toBe(reads);
      expect(shown().remoteText).toBe(false);
    });
  }

  it('a failed read keeps Try again and is not retried automatically for the same revision', { timeout: 40000 }, async () => {
    await openWhileRemoteEditLands();
    const base = net.fetch.getMockImplementation();
    net.fetch.mockImplementation(async (url, init = {}) => (new URL(String(url)).pathname.endsWith('/body')
      ? new Response(JSON.stringify({ error: 'unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } })
      : base(url, init)));
    const calls = () => tower.calls.length + net.fetch.mock.calls.filter(([url]) => String(url).endsWith('/body')).length;
    const before = net.fetch.mock.calls.filter(([url]) => String(url).endsWith('/body')).length;
    await redeliver();
    await new Promise((resolve) => setTimeout(resolve, 400));
    for (let i = 0; i < 3; i += 1) store.applyDocuments(await getWorkspaceDb().documents.toArray());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(net.fetch.mock.calls.filter(([url]) => String(url).endsWith('/body')).length).toBe(before + 1);
    expect(shown().state).toBe('pending');
    expect(calls()).toBeGreaterThan(0);
  });

  it('a body read that answers after a still newer revision arrived is not applied; the newest revision is decrypted', { timeout: 40000 }, async () => {
    const id = await openWhileRemoteEditLands();
    const base = net.fetch.getMockImplementation();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let first = true;
    net.fetch.mockImplementation(async (url, init = {}) => {
      if (first && new URL(String(url)).pathname.endsWith(`/docs/${id}/body`)) {
        first = false;
        const snapshot = { doc: tower.doc, container: tower.container };
        await gate;
        tower.bodyReads += 1;
        return bodyResponseFor(snapshot);
      }
      return base(url, init);
    });
    await redeliver();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // While that read is held, B saves again and A's next page brings the newest revision.
    await remoteEdit(id, `${B_TEXT} again`);
    await redeliver();
    expect(first).toBe(false);
    release();
    await vi.waitFor(async () => {
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      expect(shown()).toMatchObject({ state: 'decrypted', author: other.npub, revision: tower.doc.metadata.e1.revision_write_uuid });
    }, { timeout: 5000 });
    expect(JSON.stringify(store.selectedDocument)).toContain(`${B_TEXT} again`);
    net.fetch.mockImplementation(base);
  });

  // M1-26: the stored row and header reach B's verified revision, but the open editor must also show it. The pending copy
  // first clears the editor to the notice at the new row version; the decrypted copy of that same row version must then
  // fill the editor state and the rendered title and body (index.html markup, mounted by the real Alpine on this store).
  it('the editor title and body show the newer revision once it is decrypted (editor state and rendered DOM)', { timeout: 40000 }, async () => {
    await openWhileRemoteEditLands();
    await redeliver();
    await vi.waitFor(async () => {
      store.applyDocuments(await getWorkspaceDb().documents.toArray());
      expect(shown()).toEqual({ state: 'decrypted', author: other.npub, revision: tower.doc.metadata.e1.revision_write_uuid, remoteText: true });
    }, { timeout: 5000 });
    store.applyDocuments(await getWorkspaceDb().documents.toArray());
    await new Promise((resolve) => setTimeout(resolve, 100));

    const editor = { title: store.docEditorTitle === `Doc ${CANARY}`, bodyLoaded: store.docEditorBodyLoaded === true,
      content: String(store.docEditorContent || '').includes(B_TEXT), blocks: JSON.stringify(store.docEditorBlocks || []).includes(B_TEXT) };

    const { readFileSync } = await import('node:fs');
    const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
    const markup = (anchor, tag) => {
      const start = html.lastIndexOf(`<${tag}`, html.indexOf(anchor));
      const pattern = new RegExp(`<${tag}[\\s>]|</${tag}>`, 'g');
      pattern.lastIndex = start;
      let depth = 0;
      for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
        depth += match[0].startsWith('</') ? -1 : 1;
        if (depth === 0) return html.slice(start, match.index + match[0].length);
      }
      throw new Error(`no markup for ${anchor}`);
    };
    // This file runs in node: a jsdom window (the browser globals Alpine needs) for this render only.
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><body></body>');
    const saved = {};
    for (const key of ['window', 'document', 'MutationObserver', 'Element', 'HTMLElement', 'Node', 'CustomEvent', 'ShadowRoot', 'HTMLTemplateElement', 'Event', 'requestAnimationFrame']) {
      saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true,
        value: key === 'window' ? dom.window : key === 'requestAnimationFrame' ? ((callback) => setTimeout(callback, 0)) : dom.window[key] });
    }
    const RealAlpine = (await vi.importActual('alpinejs')).default;
    const container = document.createElement('div');
    container.innerHTML = `${markup('class="doc-title-display"', 'h1')}${markup('<div class="doc-block-editor-surface">', 'div')}`;
    document.body.appendChild(container);
    // The real store, read through (Alpine's store registration would otherwise walk the whole cyclic app state).
    RealAlpine.store('chat', new Proxy(store, { ownKeys: () => [], getOwnPropertyDescriptor: () => undefined }));
    RealAlpine.initTree(container);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rendered = { title: container.querySelector('.doc-title-display')?.textContent === `Doc ${CANARY}`,
      body: (container.querySelector('.doc-block-editor-surface')?.textContent || '').includes(B_TEXT),
      placeholder: Boolean(container.querySelector('.doc-placeholder')) };
    RealAlpine.destroyTree?.(container);
    container.remove();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    expect({ editor, rendered }).toEqual({ editor: { title: true, bodyLoaded: true, content: true, blocks: true },
      rendered: { title: true, body: true, placeholder: false } });
  });

  // The editor is cleared to the pending notice at B's row version; the decrypted copy then reaches the database only
  // (the WEB39 read writes Dexie, never the editor). Each guard is arranged before that copy reaches the open editor.
  async function clearedThenDecryptedInDb() {
    const id = await openWhileRemoteEditLands();
    await redeliver();
    store.applyDocuments(await getWorkspaceDb().documents.toArray());
    expect({ pending: store.selectedDocument?.e1_state, bodyLoaded: store.docEditorBodyLoaded, remote: String(store.docEditorContent || '').includes(B_TEXT) })
      .toEqual({ pending: 'pending', bodyLoaded: false, remote: false });
    await vi.waitFor(async () => {
      const row = await getWorkspaceDb().documents.get(id);
      expect({ state: row?.e1_state, author: row?.e1_author_npub }).toEqual({ state: 'decrypted', author: other.npub });
    }, { timeout: 5000 });
    return id;
  }
  const filled = () => ({ title: store.docEditorTitle === `Doc ${CANARY}`, bodyLoaded: store.docEditorBodyLoaded === true,
    remote: String(store.docEditorContent || '').includes(B_TEXT) });

  const completionGuards = {
    'unsaved edits in the open editor': { arrange: () => { store.docEditDraftDirty = true; store.docEditorContent = 'My unsaved words'; }, buffer: 'My unsaved words' },
    'a local draft': { arrange: () => { store.docLocalDraft = { record_id: store.selectedDocId, content: 'Draft words' }; } },
    'an open restore choice': { arrange: () => { store.docDraftChoice = { record_id: store.selectedDocId }; } },
    'the user\'s own edit lease (editing)': { arrange: () => { store.docEditAccessState = 'editing'; } },
    'acquiring the edit lease': { arrange: () => { store.docEditAccessState = 'acquiring'; } },
    'locked custody': { arrange: async () => { await getE1KeyStore().lock(); } },
    'another signed-in identity': { arrange: () => { store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' }; } },
    'a purged copy': { row: (row) => ({ ...row, e1_purged: true }) },
    'a copy decrypted for another reader': { row: (row) => ({ ...row, e1_reader: getPublicKey(generateSecretKey()) }) },
    'an older row version': { row: (row) => ({ ...row, version: Number(row.version) - 1 }) },
  };
  it('control: with no guard the decrypted copy fills the cleared editor', { timeout: 40000 }, async () => {
    await clearedThenDecryptedInDb();
    store.applyDocuments(await getWorkspaceDb().documents.toArray());
    expect(filled()).toEqual({ title: true, bodyLoaded: true, remote: true });
  });
  for (const [name, guard] of Object.entries(completionGuards)) {
    it(`${name}: the decrypted copy does not fill the cleared editor`, { timeout: 40000 }, async () => {
      const id = await clearedThenDecryptedInDb();
      await guard.arrange?.();
      const rows = await getWorkspaceDb().documents.toArray();
      store.applyDocuments(guard.row ? rows.map((row) => (row.record_id === id ? guard.row(row) : row)) : rows);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(filled().remote).toBe(false);
      expect(store.docEditorBodyLoaded).toBe(false);
      if (guard.buffer) expect(store.docEditorContent).toBe(guard.buffer);
    });
  }
});

// M1-25: a record-sync page (the worker's applyPgRecordChanges path) re-delivers the SAME exact signed revision of an
// encrypted document this reader already holds decrypted. It must stay decrypted and verified (no pending downgrade).
describe('worker re-delivery of a decrypted encrypted document revision', () => {
  // The journal brings the document again at a new position (as in M1-25, where the page arrived after A had read the body
  // directly); the row is the same signed revision A already decrypted.
  async function samePageThroughWorker(row = tower.doc) {
    const journal = (await getWorkspaceDb().pg_record_rows.toArray()).find((entry) => entry.family === 'doc' && entry.id === tower.doc.id);
    const version = String(BigInt(journal?.version || '0') + 1n);
    await applyPgRecordChanges(store, { ...fixture.one_message_delta, next_cursor: 'm1-25', has_more: false,
      changes: [{ family: 'doc', id: tower.doc.id, operation: 'upsert', version, workspace_id: WS,
        scope_id: SCOPE, channel_id: row.channel_id, row }] });
    store.applyDocuments(await getWorkspaceDb().documents.toArray());
  }
  const facts = (row) => ({ state: row?.e1_state, revision: row?.e1_revision?.revision_write_uuid || null,
    m: row?.pg_e1?.m_event?.id || null, canary: String(row?.title || '').includes(CANARY), purged: row?.e1_purged === true });

  it('the same exact revision through applyPgRecordChanges keeps the decrypted, verified document', { timeout: 40000 }, async () => {
    const id = await createEncryptedDoc();
    await store.closeDocument?.();
    await reload(id);
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    const held = facts(await getWorkspaceDb().documents.get(id));
    expect(held).toEqual({ state: 'decrypted', revision: tower.doc.metadata.e1.revision_write_uuid, m: tower.doc.metadata.e1.m_event.id, canary: true, purged: false });

    await samePageThroughWorker();

    expect(facts(await getWorkspaceDb().documents.get(id))).toEqual(held);
    expect(facts(store.selectedDocument)).toEqual(held);
    expect(store.e1RowAttrs(store.selectedDocument)).toMatchObject({ 'data-record-id': id, 'data-e1-state': 'verified', 'data-author-npub': npub });
  });

  async function heldDecrypted() {
    const id = await createEncryptedDoc();
    await store.closeDocument?.();
    await reload(id);
    await openFromList(id);
    await vi.waitFor(() => expect(store.selectedDocument?.e1_state).toBe('decrypted'), { timeout: 3000 });
    await store.closeDocument?.();
    return id;
  }
  const flip = (value) => `${String(value).slice(0, -4)}${String(value).slice(-4) === 'aaaa' ? 'bbbb' : 'aaaa'}`;
  const withE1 = (change) => ({ ...tower.doc, metadata: { ...tower.doc.metadata, e1: change(tower.doc.metadata.e1) } });
  const negatives = {
    'an altered M signature': () => withE1((e1) => ({ ...e1, m_event: { ...e1.m_event, sig: flip(e1.m_event.sig) } })),
    'altered M tags': () => withE1((e1) => ({ ...e1, m_event: { ...e1.m_event, tags: [...e1.m_event.tags, ['x', 'tampered']] } })),
    'another storage object': () => withE1((e1) => ({ ...e1, storage_object_id: crypto.randomUUID() })),
    'an altered digest': () => withE1((e1) => ({ ...e1, content_digest: flip(e1.content_digest) })),
    'a new M': () => withE1((e1) => ({ ...e1, revision_write_uuid: crypto.randomUUID(), m_event: { ...e1.m_event, id: 'e'.repeat(64) } })),
    'another claimed author': () => ({ ...tower.doc, created_by_actor_npub: nip19.npubEncode(getPublicKey(generateSecretKey())) }),
    'another channel route': () => ({ ...tower.doc, channel_id: crypto.randomUUID() }),
  };
  for (const [name, row] of Object.entries(negatives)) {
    it(`a re-delivery with ${name} is not kept: the row goes pending for its own verification`, { timeout: 40000 }, async () => {
      const id = await heldDecrypted();
      await samePageThroughWorker(row());
      const stored = facts(await getWorkspaceDb().documents.get(id));
      expect(stored.state).toBe('pending');
      expect(stored.canary).toBe(false);
    });
  }

  const contexts = {
    'locked custody': async () => { await getE1KeyStore().lock(); },
    'another signed-in identity': async () => { store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' }; },
    'a purged prior copy': async (id) => { await getWorkspaceDb().documents.update(id, { e1_purged: true }); },
  };
  for (const [name, arrange] of Object.entries(contexts)) {
    it(`${name}: the exact revision is not kept`, { timeout: 40000 }, async () => {
      const id = await heldDecrypted();
      await arrange(id);
      await samePageThroughWorker();
      const stored = facts(await getWorkspaceDb().documents.get(id));
      expect(stored.state).toBe('pending');
      expect(stored.canary).toBe(false);
    });
  }
});
