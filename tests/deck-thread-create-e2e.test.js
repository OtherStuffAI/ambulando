import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { closeWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { normalizeWorkspaceEntry } from '../src/workspaces.js';
import { applyPgRecordChanges } from '../src/pg-record-delta.js';
import fixture from './fixtures/flightdeck-record-delta-v1.json';

// Deck "New thread" routed from the All board, end to end on the full app store: real write
// adapter, real src/api.js and the real E1 request gate and runtime (M is really signed).
// Only the network transport, NIP-98 header signer and the browser identity provider are stubbed.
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

const WS = fixture.one_message_delta.changes[0].workspace_id;
const SCOPE = fixture.canonical_upserts.changes.find(change => change.family === 'scope').id;
const CHANNEL = fixture.canonical_upserts.changes.find(change => change.family === 'channel').id;
const CANARY = 'CANARY-deck-thread-7f3e-never-on-the-wire';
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

async function setup({ encrypted }) {
  vi.stubEnv('VITE_E1_PILOT', '1');
  secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  npub = nip19.npubEncode(pubkey);
  net.identity = { pubkeyHex: pubkey, signEvent: async (template) => finalizeEvent({ ...template }, secret) };
  net.fetch = vi.fn(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = new URL(String(url)).pathname;
    if (method === 'POST' && /\/channels\/[^/]+\/messages$/.test(path)) {
      const echoed = echo(url, init);
      net.last = echoed;
      return new Response(JSON.stringify(echoed), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && net.last && path.endsWith(`/threads/${net.last.thread.id}`)) {
      return new Response(JSON.stringify({ thread: { id: net.last.thread.id, workspace_id: WS, scope_id: SCOPE, channel_id: CHANNEL, source_message_id: net.last.message.id,
        row_version: 1, title: '', created_at: net.last.message.created_at, updated_at: net.last.message.created_at } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && net.last && /\/channels\/[^/]+\/threads$/.test(path)) {
      const thread = { id: net.last.thread.id, workspace_id: WS, scope_id: SCOPE, channel_id: CHANNEL, source_message_id: net.last.message.id, row_version: 1, title: '', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      return new Response(JSON.stringify({ threads: [thread], next_cursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'GET' && net.last && /\/channels\/[^/]+\/messages$/.test(path)) {
      return new Response(JSON.stringify({ messages: [net.last.message], next_cursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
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
    capabilities: encrypted ? ['pg_workspace_sync', 'workspace_e1_v1'] : ['pg_workspace_sync'],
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

async function routeFromAll() {
  await store.openDeckThreadComposer();
  store.selectWriteContextScope(SCOPE);
  store.selectWriteContextChannel(CHANNEL);
  await store.confirmWriteContextModal();
  expect(store.deckThreadComposerOpen).toBe(true);
  expect(store.selectedBoardId).toBe('__all__');
}

globalThis.requestAnimationFrame ||= (fn) => setTimeout(fn, 0);
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

// The composer's own background refresh after routing: real live queries plus a record-sync/context
// materialization, which publishes a navigation projection before the user presses Enter.
async function projectChannelAfterRouting(rowPatch = {}) {
  const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
  store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
  store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
  store.startWorkspaceLiveQueries();
  await settle();
  const { materializeAuxiliaryChanges } = await import('../src/pg-priority-sync.js');
  const { resolveTowerPgWorkspaceContext } = await import('../src/pg-read-hydrator.js');
  const ch = fixture.canonical_upserts.changes.find((change) => change.family === 'channel');
  await materializeAuxiliaryChanges(store, [{ ...ch, version: String((Number(ch.version) || 1) + 1),
    row: { ...ch.row, row_version: (Number(ch.row?.row_version) || 1) + 1, ...rowPatch } }],
  { context: resolveTowerPgWorkspaceContext(store), materializationPriority: 'foreground' });
  await settle();
}

afterEach(async () => {
  store?.stopWorkspaceLiveQueries?.();
  // Opening the sent thread records its view state asynchronously; let it finish before closing the partition.
  await new Promise((resolve) => setTimeout(resolve, 100));
  vi.unstubAllEnvs(); resetE1RequestGateForTests(); closeWorkspaceDb(); if (entry) await deleteWorkspaceDb(entry.workspaceKey);
});

describe('Deck new thread from the All board, end to end', () => {
  it('encrypted workspace: M is signed for the chosen channel and only ciphertext passes the real gate', async () => {
    await setup({ encrypted: true });
    await routeFromAll();
    store.threadInput = `Plan ${CANARY}`;
    expect(await store.sendDeckThread()).toBe(true);
    expect(store.error).toBeNull();
    const sent = posts();
    expect(sent.map((call) => call.path)).toEqual([`/api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/messages`]);
    const body = JSON.parse(sent[0].body);
    expect(Object.keys(body).sort()).toEqual(['create_thread', 'e1', 'expected_policy_generation']);
    const manifest = verifyWriteManifestEvent(body.e1.m_event);
    expect(manifest.author_pubkey).toBe(getPublicKey(secret));
    expect(manifest.header).toMatchObject({ workspace_uuid: WS, channel_uuid: CHANNEL, family: 'message', thread_mode: 'root' });
    expect(sent[0].body).not.toContain(CANARY);
  });

  it('encrypted workspace with locked custody: nothing is signed or sent and the error is shown', async () => {
    await setup({ encrypted: true });
    await routeFromAll();
    await getE1KeyStore().lock?.();
    store.threadInput = `Plan ${CANARY}`;
    expect(await store.sendDeckThread()).toBe(false);
    expect(posts()).toEqual([]);
    expect(store.error).toBeTruthy();
    expect(JSON.stringify(net.fetch.mock.calls)).not.toContain(CANARY);
  });

  for (const encrypted of [true, false]) {
    it(`${encrypted ? 'encrypted' : 'standard'} workspace: a live channel projection after the chooser keeps the composer bound and the thread sends`, async () => {
      await setup({ encrypted });
      await routeFromAll();
      await projectChannelAfterRouting();
      expect(store.selectedBoardId).toBe('__all__');
      expect(store.selectedChannelId).toBe(CHANNEL);
      expect(store.canComposeInThreadDestination).toBe(true);
      store.threadInput = encrypted ? `Plan ${CANARY}` : 'standard after projection';
      expect(await store.sendDeckThread()).toBe(true);
      expect(store.error).toBeNull();
      const sent = posts();
      expect(sent.map((call) => call.path)).toEqual([`/api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/messages`]);
      if (encrypted) {
        const body = JSON.parse(sent[0].body);
        expect(verifyWriteManifestEvent(body.e1.m_event).header).toMatchObject({ workspace_uuid: WS, channel_uuid: CHANNEL, scope_uuid: SCOPE, thread_mode: 'root' });
        expect(sent[0].body).not.toContain(CANARY);
      }
    });
  }

  it('a projection that revokes read access to the channel is not kept and nothing is sent', async () => {
    await setup({ encrypted: true });
    await routeFromAll();
    await projectChannelAfterRouting({ can_read: false });
    expect(store.deckThreadCreateDestinationReady).toBe(false);
    store.threadInput = `Plan ${CANARY}`;
    expect(await store.sendDeckThread()).toBe(false);
    expect(posts()).toEqual([]);
  });

  it('standard workspace: the routed thread is created in the chosen channel', async () => {
    await setup({ encrypted: false });
    await routeFromAll();
    store.threadInput = 'standard thread';
    expect(await store.sendDeckThread()).toBe(true);
    expect(store.error).toBeNull();
    const sent = posts();
    expect(sent.map((call) => call.path)).toEqual([`/api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/messages`]);
    expect(JSON.parse(sent[0].body)).toMatchObject({ body: 'standard thread', create_thread: true });
  });
});

describe('Deck new thread: the open thread root follows the E1 pass after a typed thread read', () => {
  // Field 2799 M1.2: the accepted root was decrypted, then the thread transcript read (threads/:id +
  // effective_transcript) replaced it with Tower's pending E1 row. The worker E1 pass decrypted Dexie
  // again, but the store kept the pending copy because its presentation signature ignored E1 state.
  async function sendAndStartLiveQueries() {
    await setup({ encrypted: true });
    await routeFromAll();
    store.threadInput = `Plan ${CANARY}`;
    expect(await store.sendDeckThread()).toBe(true);
    const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
    store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
    store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
    store.startWorkspaceLiveQueries();
    await settle();
    return net.last.message.id;
  }
  const copies = (id) => [store.getThreadParentMessage(), store.messages.find((m) => m.record_id === id), (store.mainFeedMessages || []).find((m) => m.record_id === id)];
  const shown = (row) => ({ state: row?.e1_state, author: row?.e1_author_npub === npub, canary: String(row?.body || '').includes(CANARY) });

  it('a reconciled typed thread read leaves the root pending; the real E1 pass refreshes messages, the main feed and the modal parent', { timeout: 30000 }, async () => {
    const id = await sendAndStartLiveQueries();
    expect(store.activeThreadId).toBe(id);
    for (const row of copies(id)) expect(shown(row)).toEqual({ state: 'decrypted', author: true, canary: true });
    // Record-sync acknowledged the command and the accepted row is reconciled (the run's state before its typed read).
    await getWorkspaceDb().pending_writes.where('record_id').equals(id).delete();
    await getWorkspaceDb().chat_messages.update(id, { pg_reconciliation_pending: false });
    const { hydrateTowerPgThreadMessages } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgThreadMessages(store, CHANNEL, net.last.thread.id);
    await settle();
    expect((await getWorkspaceDb().chat_messages.get(id)).e1_state).toBe('pending');
    for (const row of copies(id)) expect(shown(row)).toEqual({ state: 'pending', author: false, canary: false });
    const { runE1PassAfterMaterialization } = await import('../src/e1/worker-pass.js');
    expect((await runE1PassAfterMaterialization({ session: store.session, currentWorkspace: store.currentWorkspace })).decrypted).toBeGreaterThanOrEqual(1);
    await settle();
    expect((await getWorkspaceDb().chat_messages.get(id)).e1_state).toBe('decrypted');
    for (const row of copies(id)) expect(shown(row)).toEqual({ state: 'decrypted', author: true, canary: true });
  });

  for (const outcome of ['pending', 'verify_failed']) {
    it(`a decrypted root that becomes ${outcome} in Dexie at the same version leaves no plaintext in the store`, { timeout: 30000 }, async () => {
      const id = await sendAndStartLiveQueries();
      const row = await getWorkspaceDb().chat_messages.get(id);
      const { e1NoticeFields } = await import('../src/e1/row-fields.js');
      await getWorkspaceDb().chat_messages.put({ ...row, ...e1NoticeFields('message', outcome), e1_state: outcome, e1_revision: null, e1_reader: null, e1_author_npub: null });
      await settle();
      for (const copy of copies(id)) expect(shown(copy)).toEqual({ state: outcome, author: false, canary: false });
    });
  }

  it('standard workspace: the sent root presentation is unchanged by a same-version Dexie write', { timeout: 30000 }, async () => {
    await setup({ encrypted: false });
    await routeFromAll();
    store.threadInput = 'standard thread';
    expect(await store.sendDeckThread()).toBe(true);
    const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
    store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
    store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
    store.startWorkspaceLiveQueries();
    await settle();
    const id = net.last.message.id;
    const before = store.messages.find((m) => m.record_id === id);
    const revision = store.messageCollectionRevision;
    const row = await getWorkspaceDb().chat_messages.get(id);
    await getWorkspaceDb().chat_messages.put({ ...row });
    await settle();
    expect(store.messages.find((m) => m.record_id === id)).toBe(before);
    expect(store.messageCollectionRevision).toBe(revision);
    expect(store.getThreadParentMessage()?.body).toBe('standard thread');
  });
});
