import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { closeWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { normalizeWorkspaceEntry } from '../src/workspaces.js';
import { applyPgRecordChanges } from '../src/pg-record-delta.js';
import fixture from './fixtures/flightdeck-record-delta-v1.json';

// Encrypted tasks on the full app store after main-thread typed reads: real write adapter, src/api.js,
// E1 request gate and runtime (M is really signed), real tasks live query and the real materialisation
// worker module (driven in-process). Only the network transport, NIP-98 signer and identity provider are stubbed.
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


// The real materialisation worker module, driven in-process through its message protocol.
const worker = { dispatch: null, replies: new Map(), nextId: 1, requests: [], contexts: [] };
globalThis.self = {
  addEventListener(type, listener) { if (type === 'message') worker.dispatch = (data) => listener({ data }); },
  postMessage(message) { worker.replies.get(message.id)?.(message); },
};
await import('../src/worker/tower-pg-materialization-worker.js');
function bridgeWorker() {
  store.getTowerPgMaterializationWorker = () => ({
    materialize: ({ workspaceDbKey, store: snapshot, bundle }) => new Promise((resolve, reject) => {
      const id = worker.nextId++;
      worker.requests.push(bundle);
      worker.contexts.push({ generation: snapshot?._workspaceSelectionGeneration, reader: snapshot?.session?.npub || '' });
      worker.replies.set(id, (message) => {
        worker.replies.delete(id);
        if (message.ok) resolve(message.value); else reject(new Error(message.error?.message || 'worker failed'));
      });
      worker.dispatch({ type: 'tower-pg-materializer:request', id, workspaceKey: 'e2e-workspace', workspaceDbKey, store: snapshot, bundle });
    }),
  });
}

function rowFromTowerTask(init, previous = null) {
  const body = JSON.parse(init.body);
  const m = verifyWriteManifestEvent(body.e1.m_event);
  const h = m.header;
  const now = new Date().toISOString();
  return { id: h.record_uuid, workspace_id: h.workspace_uuid, scope_id: h.scope_uuid, channel_id: h.channel_uuid, thread_id: null,
    title: '[encrypted]', description: null, state: body.state || previous?.state || 'new', priority: 'sand',
    row_version: previous ? previous.row_version + 1 : 1, activity_version: 0, created_by_actor_npub: nip19.npubEncode(m.author_pubkey),
    created_at: previous?.created_at || now, updated_at: now, deleted_at: null,
    metadata: { e1: { v: 1, family: 'task', record_uuid: h.record_uuid, revision_write_uuid: h.revision_write_uuid, content_digest: m.content_digest,
      epoch: h.epoch, key_id: h.key_id, policy_generation: h.policy_generation, m_event: body.e1.m_event, container_b64url: body.e1.container_b64url, notify_pubkeys: m.notify_pubkeys } } };
}

// Tower: task create/update echo the stored E1 row; typed channel task reads list the current row.
function towerTasks() {
  const tower = { current: null, revisions: [] };
  const base = net.fetch;
  net.fetch = vi.fn(async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = new URL(String(url)).pathname;
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && /\/channels\/[^/]+\/tasks$/.test(path)) {
      tower.current = rowFromTowerTask(init); tower.revisions.push(tower.current);
      return json({ task: tower.current }, 201);
    }
    if (method === 'PATCH' && tower.current && path.endsWith(`/tasks/${tower.current.id}`)) {
      tower.current = rowFromTowerTask(init, tower.current); tower.revisions.push(tower.current);
      return json({ task: tower.current });
    }
    if (method === 'GET' && tower.current && /\/channels\/[^/]+\/tasks$/.test(path)) return json({ tasks: [tower.current], next_cursor: null });
    return base(url, init);
  });
  return tower;
}

async function encryptedTaskBoard() {
  await setup({ encrypted: true });
  bridgeWorker();
  const tower = towerTasks();
  Object.assign(store, { navSection: 'tasks', selectedBoardId: SCOPE, selectedChannelId: CHANNEL });
  const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
  store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
  store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
  store.startWorkspaceLiveQueries();
  await settle();
  store.newTaskTitle = `Task ${CANARY}`;
  expect(await store.addTask({ scopeId: SCOPE, channelId: CHANNEL })).toBeTruthy();
  await settle();
  return tower;
}

// Dexie row, store row and the rendered board column copy for one task (state, verified revision, canary).
async function taskCopies(id) {
  const row = await getWorkspaceDb().tasks.get(id);
  const inStore = store.tasks.find((task) => task.record_id === id);
  const onBoard = store.boardColumns.flatMap((column) => column.tasks).find((task) => task.record_id === id);
  return [row, inStore, onBoard].map((copy) => ({ state: copy?.e1_state, revision: copy?.e1_revision?.revision_write_uuid || null,
    canary: String(copy?.title || '').includes(CANARY) }));
}
const decryptedAt = (revision) => ({ state: 'decrypted', revision: revision.metadata.e1.revision_write_uuid, canary: true });
const notReadable = (state) => ({ state, revision: null, canary: false });
async function untilTask(id, expected, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await taskCopies(id);
    if (last.every((copy) => JSON.stringify(copy) === JSON.stringify(expected))) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

describe('Encrypted tasks follow the worker E1 pass after main-thread typed reads', () => {
  it('a typed channel task read of the same revision, with no record-sync bundle after it, ends decrypted', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    expect(await taskCopies(id)).toEqual(Array(3).fill(decryptedAt(tower.current)));
    worker.requests = [];
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgChannelTasks(store, CHANNEL);
    expect((await getWorkspaceDb().tasks.get(id)).e1_state).toBe('pending');
    expect(await untilTask(id, decryptedAt(tower.current))).toEqual(Array(3).fill(decryptedAt(tower.current)));
    expect(worker.requests.every((bundle) => bundle.e1_decrypt_pass === true && Object.keys(bundle).length === 1)).toBe(true);
  });

  it('a newer revision written pending while a pass over the older one is in flight is decrypted without waiting for a bundle', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    for (const priority of ['rock', 'pebble']) expect(await store.applyTaskPatch(id, { priority }, {})).toBeTruthy();
    const [, older, newer] = tower.revisions;
    const { mapPgTaskToLocal } = await import('../src/pg-read-hydrator.js');
    const { replacePgTasksForChannel } = await import('../src/db.js');
    const local = (row) => mapPgTaskToLocal(row, { workspaceOwnerNpub: npub });
    // The device holds revision N pending (Tower's typed read) and a pass over it is in flight.
    await getWorkspaceDb().tasks.delete(id);
    const keyring = getE1KeyStore();
    const openContent = keyring.openContent;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    keyring.openContent = async function gated(...args) { entered(); await gate; return openContent.apply(this, args); };
    try {
      await replacePgTasksForChannel(CHANNEL, [local(older)]);
      const { runE1PassAfterMaterialization } = await import('../src/e1/worker-pass.js');
      const bundlePass = runE1PassAfterMaterialization(store.buildTowerPgMaterializationStoreSnapshot());
      await inFlight;
      // N+1 lands pending through the same typed-read writer while N is being opened.
      await replacePgTasksForChannel(CHANNEL, [local(newer)]);
      keyring.openContent = openContent;
      release();
      await bundlePass;
    } finally {
      keyring.openContent = openContent;
      release();
    }
    expect(await untilTask(id, decryptedAt(newer))).toEqual(Array(3).fill(decryptedAt(newer)));
    expect((await getWorkspaceDb().tasks.get(id)).version).toBe(newer.row_version);
  });

  it('locked custody: the scheduled pass shows the locked state and no plaintext comes back', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const { lockE1Workspaces } = store;
    await lockE1Workspaces.call(store);
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgChannelTasks(store, CHANNEL);
    expect(await untilTask(id, notReadable('locked'))).toEqual(Array(3).fill(notReadable('locked')));
  });

  it('another signed-in identity: the scheduled pass never decrypts for the wrong reader', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' };
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgChannelTasks(store, CHANNEL);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const copies = await taskCopies(id);
    expect(copies.every((copy) => copy.state !== 'decrypted' && copy.canary === false)).toBe(true);
  });

  it('standard workspace: typed task reads request no worker pass', { timeout: 40000 }, async () => {
    await setup({ encrypted: false });
    bridgeWorker();
    const tower = towerTasks();
    store.newTaskTitle = 'standard task';
    expect(await store.addTask({ scopeId: SCOPE, channelId: CHANNEL })).toBeTruthy();
    tower.current = { ...fixture.canonical_upserts.changes.find((change) => change.family === 'task').row, id: crypto.randomUUID(), channel_id: CHANNEL, scope_id: SCOPE, workspace_id: WS, title: 'standard listed' };
    worker.requests = [];
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgChannelTasks(store, CHANNEL);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(worker.requests).toEqual([]);
  });

  it('an aborted transaction that wrote a pending encrypted row requests no pass', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const row = await getWorkspaceDb().tasks.get(id);
    worker.requests = [];
    const db = getWorkspaceDb();
    await expect(db.transaction('rw', db.tasks, async () => {
      await db.tasks.put({ ...row, e1_state: 'pending', e1_revision: null, title: 'Decrypting…' });
      throw new Error('abort');
    })).rejects.toThrow('abort');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(worker.requests).toEqual([]);
    expect(await taskCopies(id)).toEqual(Array(3).fill(decryptedAt(tower.current)));
  });

  // A pass is held in flight inside the worker; `change` runs meanwhile and another pending write asks again.
  async function changeWhilePassInFlight(change) {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const keyring = getE1KeyStore();
    const openContent = keyring.openContent;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    keyring.openContent = async function gated(...args) { entered(); await gate; return openContent.apply(this, args); };
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    const { mapPgTaskToLocal } = await import('../src/pg-read-hydrator.js');
    const { replacePgTasksForChannel } = await import('../src/db.js');
    try {
      worker.contexts = [];
      await hydrateTowerPgChannelTasks(store, CHANNEL);
      await inFlight;
      const before = { generation: Number(store._workspaceSelectionGeneration || 0), reader: store.session.npub };
      await change();
      // Another pending revision of the row lands while the first pass is still opening the old one.
      await getWorkspaceDb().tasks.update(id, { e1_state: 'decrypted' });
      await replacePgTasksForChannel(CHANNEL, [mapPgTaskToLocal({ ...tower.current, row_version: tower.current.row_version + 1 }, { workspaceOwnerNpub: npub })]);
      keyring.openContent = openContent;
      release();
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return { id, before, contexts: worker.contexts };
    } finally {
      keyring.openContent = openContent;
      release();
    }
  }

  it('a workspace switch during an in-flight pass never repeats the old context', { timeout: 40000 }, async () => {
    const { before, contexts } = await changeWhilePassInFlight(async () => { store._workspaceSelectionGeneration = Number(store._workspaceSelectionGeneration || 0) + 1; });
    expect(contexts[0]).toEqual(before);
    expect(contexts.length).toBeGreaterThan(1);
    expect(contexts.slice(1).every((context) => context.generation === before.generation + 1)).toBe(true);
  });

  it('an identity change during an in-flight pass never decrypts for the new reader with the old request', { timeout: 40000 }, async () => {
    const other = nip19.npubEncode(getPublicKey(generateSecretKey()));
    const { id, before, contexts } = await changeWhilePassInFlight(async () => { store.session = { npub: other, method: 'extension' }; });
    expect(contexts[0]).toEqual(before);
    expect(contexts.length).toBeGreaterThan(1);
    expect(contexts.slice(1).every((context) => context.reader === other)).toBe(true);
    expect((await taskCopies(id)).every((copy) => copy.canary === false)).toBe(true);
  });

  it('a lock during an in-flight pass leaves no plaintext', { timeout: 40000 }, async () => {
    const { id } = await changeWhilePassInFlight(async () => { await store.lockE1Workspaces(); });
    expect((await taskCopies(id)).every((copy) => copy.canary === false && copy.state !== 'decrypted')).toBe(true);
  });

  it('pilot off: a pending encrypted row requests no worker pass', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    vi.stubEnv('VITE_E1_PILOT', '0');
    worker.requests = [];
    const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgChannelTasks(store, CHANNEL);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await getWorkspaceDb().tasks.get(tower.current.id)).e1_state).toBe('pending');
    expect(worker.requests).toEqual([]);
  });

  it('a same-version E1 downgrade with an unchanged board order replaces the store copy', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const row = await getWorkspaceDb().tasks.get(id);
    const { e1NoticeFields } = await import('../src/e1/row-fields.js');
    await getWorkspaceDb().tasks.put({ ...row, ...e1NoticeFields('task', 'verify_failed'), board_order: row.board_order, e1_state: 'verify_failed', e1_revision: null, e1_reader: null, e1_author_npub: null });
    expect(await untilTask(id, notReadable('verify_failed'))).toEqual(Array(3).fill(notReadable('verify_failed')));
  });
});
