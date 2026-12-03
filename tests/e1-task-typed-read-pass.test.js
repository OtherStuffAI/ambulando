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

async function encryptedTaskBoard(title = `Task ${CANARY}`) {
  await setup({ encrypted: true });
  bridgeWorker();
  const tower = towerTasks();
  Object.assign(store, { navSection: 'tasks', selectedBoardId: SCOPE, selectedChannelId: CHANNEL });
  const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
  store.startWorkspaceLiveQueries = sectionLiveQueryMixin.startWorkspaceLiveQueries;
  store.stopWorkspaceLiveQueries = sectionLiveQueryMixin.stopWorkspaceLiveQueries;
  store.startWorkspaceLiveQueries();
  await settle();
  store.newTaskTitle = title;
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

// A pending copy of an encrypted task carries the state notice as its title. An edit opened or kept on that copy must
// never sign the notice as the task's real title (M1-21: own create, then the record-sync page of the same revision).
describe('Encrypted task edits never take a pending copy as content', () => {
  const sameRevision = (row) => ({ family: 'task', id: row.id, operation: 'upsert', version: String(row.row_version),
    workspace_id: WS, scope_id: SCOPE, channel_id: CHANNEL, row });
  const redeliver = (row) => applyPgRecordChanges(store, { ...fixture.one_message_delta, changes: [sameRevision(row)], next_cursor: 'd', has_more: false });
  const patches = () => net.fetch.mock.calls.filter(([url, init]) => init?.method === 'PATCH' && String(url).includes('/tasks/')).length;

  // Holds every E1 open in the worker pass until released, so a pending copy stays pending.
  function holdPass() {
    const keyring = getE1KeyStore();
    const openContent = keyring.openContent;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    keyring.openContent = async function held(...args) { await gate; return openContent.apply(this, args); };
    return () => { keyring.openContent = openContent; release(); };
  }

  async function openEditableTask() {
    const tower = await encryptedTaskBoard();
    store.openTaskDetail(tower.current.id);
    await settle();
    return tower;
  }

  it('a record-sync page re-delivering the revision already decrypted keeps it decrypted', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const release = holdPass();
    try {
      await redeliver(tower.current);
      expect(await taskCopies(id)).toEqual(Array(3).fill(decryptedAt(tower.current)));
    } finally { release(); }
  });

  // Same record and (except where changed) same M id: anything but the exact verified envelope is not preserved.
  const flip = (value) => `${value.slice(0, -4)}${value.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
  const variants = {
    'altered M signature': (e1) => ({ ...e1, m_event: { ...e1.m_event, sig: flip(e1.m_event.sig) } }),
    'altered M tags': (e1) => ({ ...e1, m_event: { ...e1.m_event, tags: [...e1.m_event.tags, ['x', 'tampered']] } }),
    'altered container': (e1) => ({ ...e1, container_b64url: flip(e1.container_b64url) }),
    'altered digest': (e1) => ({ ...e1, content_digest: flip(e1.content_digest) }),
    'a new M': (e1) => ({ ...e1, revision_write_uuid: crypto.randomUUID(), m_event: { ...e1.m_event, id: 'e'.repeat(64) } }),
  };
  for (const [name, change] of Object.entries(variants)) {
    it(`a re-delivery with ${name} is not preserved and goes pending for the pass to verify`, { timeout: 40000 }, async () => {
      const tower = await encryptedTaskBoard();
      const release = holdPass();
      try {
        await redeliver({ ...tower.current, metadata: { e1: change(tower.current.metadata.e1) } });
        const row = await getWorkspaceDb().tasks.get(tower.current.id);
        expect(row.e1_state).toBe('pending');
        expect(row.title.includes(CANARY)).toBe(false);
      } finally { release(); }
    });
  }

  it('a re-delivery claiming another author is not preserved', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const release = holdPass();
    try {
      await redeliver({ ...tower.current, created_by_actor_npub: nip19.npubEncode(getPublicKey(generateSecretKey())) });
      expect((await getWorkspaceDb().tasks.get(tower.current.id)).e1_state).toBe('pending');
    } finally { release(); }
  });

  it('the shared task write seam refuses a pending row over a decrypted base: nothing is sealed or sent', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const id = tower.current.id;
    const decrypted = await getWorkspaceDb().tasks.get(id);
    const { mapPgTaskToLocal } = await import('../src/pg-read-hydrator.js');
    const pendingCopy = mapPgTaskToLocal(tower.current, { workspaceOwnerNpub: npub });
    expect(pendingCopy.e1_state).toBe('pending');
    const { updateTowerPgTaskFromLocal } = await import('../src/pg-write-adapter.js');
    const before = patches();
    await expect(updateTowerPgTaskFromLocal(store, { ...pendingCopy, state: 'done' }, decrypted, { state: 'done' })).rejects.toThrow(/Refresh this task/);
    await expect(updateTowerPgTaskFromLocal(store, { ...pendingCopy, title: pendingCopy.title }, decrypted, { title: pendingCopy.title })).rejects.toThrow(/Refresh this task/);
    expect(patches()).toBe(before);
  });

  it('a state change from a pending copy sends nothing', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const release = holdPass();
    try {
      const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
      await hydrateTowerPgChannelTasks(store, CHANNEL);
      await settle();
      const before = patches();
      await store.applyTaskPatch(tower.current.id, { state: 'done' }, { rollbackOnFailure: true });
      await settle();
      expect(patches()).toBe(before);
    } finally { release(); }
  });

  it('a task the user named "Decrypting…" is edited and saved normally', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard('Decrypting…');
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    store.editingTask.description = 'Edited body';
    store.handleEditingTaskDraftChanged();
    const before = patches();
    await store.saveEditingTask();
    await settle();
    expect(patches()).toBe(before + 1);
    const row = await getWorkspaceDb().tasks.get(tower.current.id);
    expect(row).toMatchObject({ title: 'Decrypting…', description: 'Edited body', e1_state: 'decrypted' });
    expect(row.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
  });

  const patchBodies = () => net.fetch.mock.calls.filter(([url, init]) => init?.method === 'PATCH' && String(url).includes('/tasks/'))
    .map(([, init]) => JSON.parse(init.body));

  // One editor save that changes the state and a field. Tower's row version may be ahead of the local copy
  // (for example after a clear-field change elsewhere), so the accepted version differs from the local one.
  async function saveStateAndDescription(tower, { towerAhead = false, assign = false, title = null } = {}) {
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    if (towerAhead) tower.current = { ...tower.current, row_version: tower.current.row_version + 1 };
    store.editingTask.state = 'ready';
    store.editingTask.description = 'Edited body';
    if (title) store.editingTask.title = title;
    if (assign) store.editingTask = store.withTaskAssigneeNpubs(store.editingTask, [npub]);
    store.handleEditingTaskDraftChanged();
    const before = patchBodies().length;
    await store.saveEditingTask();
    await settle();
    return patchBodies().slice(before);
  }

  for (const [label, options] of [['', {}], [' (Tower row version ahead)', { towerAhead: true }], [' with a title change', { title: `Renamed ${CANARY}` }]]) {
    it(`state and description saved together are one encrypted revision${label}`, { timeout: 40000 }, async () => {
      const tower = await encryptedTaskBoard();
      const sent = await saveStateAndDescription(tower, options);
      expect(sent).toHaveLength(1);
      expect(sent[0].state).toBe('ready');
      expect(store.error || '').toBe('');
      expect(tower.revisions).toHaveLength(2);
      const row = await getWorkspaceDb().tasks.get(tower.current.id);
      expect(row).toMatchObject({ title: options.title || `Task ${CANARY}`, description: 'Edited body', state: 'ready', e1_state: 'decrypted', sync_status: 'synced' });
      expect(row.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
      expect(store.taskDraftDirty).toBe(false);
    });
  }

  it('a save with no change sends nothing', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    const before = patchBodies().length;
    await store.saveEditingTask();
    await settle();
    expect(patchBodies().length).toBe(before);
    expect(tower.revisions).toHaveLength(1);
  });

  it('state with an unsupported assignment change is refused before anything is sent', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    const sent = await saveStateAndDescription(tower, { assign: true });
    expect(sent).toHaveLength(0);
    expect(store.error).toMatch(/Assigning encrypted tasks/);
    // Nothing was written or committed, and the draft stays open.
    const row = await getWorkspaceDb().tasks.get(tower.current.id);
    expect(row).toMatchObject({ state: 'new', sync_status: 'synced' });
    expect(row.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
    expect(tower.revisions).toHaveLength(1);
    expect(store.editingTask).toMatchObject({ state: 'ready', description: 'Edited body' });
    expect(store.taskDraftDirty).toBe(true);
  });

  it('another signed-in identity: a re-delivery of the decrypted revision is not preserved', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' };
    const release = holdPass();
    try {
      await redeliver(tower.current);
      const row = await getWorkspaceDb().tasks.get(tower.current.id);
      expect(row.e1_state).toBe('pending');
      expect(row.title.includes(CANARY)).toBe(false);
    } finally { release(); }
  });

  it('locked custody: a re-delivery of the decrypted revision is not preserved', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    await store.lockE1Workspaces();
    await settle();
    await redeliver(tower.current);
    const row = await getWorkspaceDb().tasks.get(tower.current.id);
    expect(row.e1_state).not.toBe('decrypted');
    expect(row.title.includes(CANARY)).toBe(false);
  });

  // A refusal raised inside the encrypted write, after Save's own checks passed. Each fails once, then a retry is allowed.
  const insideWriteFailures = {
    'Tower refuses a stale base (409)': () => failNextTaskPatch(409, { error: 'stale_row_version', code: 'stale_row_version' }),
    'Tower rejects the write (422)': () => failNextTaskPatch(422, { error: 'invalid', code: 'invalid_e1_envelope' }),
    'sealing is refused (custody unavailable)': () => {
      const keyring = getE1KeyStore();
      const sealContent = keyring.sealContent;
      keyring.sealContent = async function refused() { keyring.sealContent = sealContent; throw Object.assign(new Error('locked'), { code: 'keyring_locked' }); };
    },
  };
  function failNextTaskPatch(status, body) {
    const base = net.fetch.getMockImplementation();
    net.fetch.mockImplementation(async (url, init = {}) => {
      if (init.method === 'PATCH' && String(url).includes('/tasks/')) {
        net.fetch.mockImplementation(base);
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      }
      return base(url, init);
    });
  }

  for (const [name, failOnce] of Object.entries(insideWriteFailures)) {
    it(`${name}: nothing is accepted, the stored row stays the base and the typed edit stays open for a retry`, { timeout: 40000 }, async () => {
      const tower = await encryptedTaskBoard();
      const id = tower.current.id;
      store.openTaskDetail(id);
      await settle();
      expect(await store.enterTaskDetailEditMode()).toBe(true);
      store.editingTask.title = `Renamed ${CANARY}`;
      store.editingTask.description = 'Edited body';
      store.handleEditingTaskDraftChanged();
      failOnce();
      await store.saveEditingTask();
      await settle();
      expect(store.error).toBeTruthy();
      expect(tower.revisions).toHaveLength(1);
      const base = await getWorkspaceDb().tasks.get(id);
      expect(base).toMatchObject({ title: `Task ${CANARY}`, description: '', e1_state: 'decrypted' });
      expect(base.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
      expect(store.editingTask).toMatchObject({ title: `Renamed ${CANARY}`, description: 'Edited body' });
      expect(store.taskDraftDirty).toBe(true);
      expect(store.taskDraftRemoteChanged).toBe(false);
      expect(store.isTaskDetailEditing()).toBe(true);

      await store.saveEditingTask();
      await settle();
      expect(tower.revisions).toHaveLength(2);
      const saved = await getWorkspaceDb().tasks.get(id);
      expect(saved).toMatchObject({ title: `Renamed ${CANARY}`, description: 'Edited body', e1_state: 'decrypted', sync_status: 'synced' });
      expect(saved.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
      expect(store.taskDraftDirty).toBe(false);
    });
  }

  it('a newer revision arriving during an edit: the save refuses and keeps the draft', { timeout: 40000 }, async () => {
    const tower = await openEditableTask();
    const id = tower.current.id;
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    store.editingTask.description = 'Edited body';
    store.handleEditingTaskDraftChanged();
    const row = await getWorkspaceDb().tasks.get(id);
    await getWorkspaceDb().tasks.put({ ...row, version: row.version + 1, e1_revision: { ...row.e1_revision, revision_write_uuid: crypto.randomUUID() } });
    await settle();
    const before = patches();
    await store.saveEditingTask();
    expect(patches()).toBe(before);
    expect(store.error).toMatch(/changed while you were editing/);
    expect(store.editingTask.description).toBe('Edited body');
  });

  it('own create, then the record-sync page of the same revision while editing: the save keeps the real title', { timeout: 40000 }, async () => {
    const tower = await openEditableTask();
    const id = tower.current.id;
    const release = holdPass();
    try {
      await redeliver(tower.current);
      await settle();
      expect(await store.enterTaskDetailEditMode()).toBe(true);
      store.editingTask.description = 'Edited body';
      store.handleEditingTaskDraftChanged();
    } finally { release(); }
    await settle();
    await store.saveEditingTask();
    await settle();
    const row = await getWorkspaceDb().tasks.get(id);
    expect(row.title).toBe(`Task ${CANARY}`);
    expect(row.description).toBe('Edited body');
    expect(row.e1_revision.revision_write_uuid).toBe(tower.current.metadata.e1.revision_write_uuid);
  });

  it('a typed read turns the stored row pending during an open edit: the edit keeps verified text and saves the real title', { timeout: 40000 }, async () => {
    const tower = await openEditableTask();
    const id = tower.current.id;
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    const release = holdPass();
    let before;
    try {
      const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
      await hydrateTowerPgChannelTasks(store, CHANNEL);
      await settle();
      expect((await getWorkspaceDb().tasks.get(id)).e1_state).toBe('pending');
      expect(store.editingTask.title).toBe(`Task ${CANARY}`);
      store.editingTask.description = 'Edited body';
      store.handleEditingTaskDraftChanged();
      before = patches();
      await store.saveEditingTask();
      expect(patches()).toBe(before);
      expect(store.error).toMatch(/still decrypting/);
    } finally { release(); }
    await settle();
    await store.saveEditingTask();
    await settle();
    expect(patches()).toBe(before + 1);
    const row = await getWorkspaceDb().tasks.get(id);
    expect(row.title).toBe(`Task ${CANARY}`);
    expect(row.description).toBe('Edited body');
  });

  it('edit cannot start from a pending copy', { timeout: 40000 }, async () => {
    const tower = await openEditableTask();
    const release = holdPass();
    try {
      const { hydrateTowerPgChannelTasks } = await import('../src/pg-read-hydrator.js');
      await hydrateTowerPgChannelTasks(store, CHANNEL);
      await settle();
      expect(await store.enterTaskDetailEditMode()).toBe(false);
      expect(store.error).toMatch(/still decrypting/);
    } finally { release(); }
    expect(await untilTask(tower.current.id, decryptedAt(tower.current))).toEqual(Array(3).fill(decryptedAt(tower.current)));
    expect(await store.enterTaskDetailEditMode()).toBe(true);
  });
});

// Encrypted task detail drafts are stored only sealed for the unlocked identity; no task text stays at rest as plaintext
// after lock, sign-out or a later startup sweep, and a draft never opens for another identity, task or revision.
describe('Encrypted task drafts are sealed, never plaintext at rest', () => {
  const SECRET = 'draft-secret-7c1d-never-at-rest';
  const draftKey = (id) => `pg_task_detail_draft:v1:${id}`;
  const atRest = async () => JSON.stringify(await getWorkspaceDb().sync_state.toArray());
  const sealedDrafts = () => getE1KeyStore().listSealed('task_draft', WS);

  async function editingDraft() {
    const tower = await encryptedTaskBoard();
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    store.editingTask.title = `Draft ${CANARY}`;
    store.editingTask.description = SECRET;
    store.refreshTaskDraftDirtyState();
    return tower;
  }
  async function plantLegacyDraft(id) {
    await getWorkspaceDb().sync_state.put({ key: draftKey(id), value: { record_id: id, base_version: 1, saved_at: new Date().toISOString(),
      draft: { title: `Legacy ${CANARY}`, description: SECRET } } });
    expect(await atRest()).toContain(SECRET);
  }

  it('autosave seals the draft: sync_state holds a content-free stub', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    expect(await store.persistTaskLocalDraft()).toBe(true);
    const stub = (await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).value;
    expect(stub).toMatchObject({ e1_sealed: true, record_id: tower.current.id, workspace_id: WS,
      base_revision_uuid: tower.current.metadata.e1.revision_write_uuid });
    const rest = await atRest();
    expect(rest.includes(SECRET) || rest.includes(CANARY)).toBe(false);
    expect((await sealedDrafts()).map((entry) => entry.value.draft.description)).toEqual([SECRET]);
  });

  it('close and reopen restores the sealed draft for the same identity; saving clears it', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    store.handleEditingTaskDraftChanged();
    await store.closeTaskDetail();
    expect((await atRest()).includes(SECRET)).toBe(false);
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(store.editingTask).toMatchObject({ title: `Draft ${CANARY}`, description: SECRET });
    expect(store.taskDraftDirty).toBe(true);
    expect(await store.enterTaskDetailEditMode()).toBe(true);
    store.editingTask.title = `Draft ${CANARY}`;
    store.editingTask.description = SECRET;
    store.handleEditingTaskDraftChanged();
    await store.saveEditingTask();
    await settle();
    expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
    expect(await sealedDrafts()).toEqual([]);
  });

  it('lock leaves no draft text at rest; the same identity unlocking can restore it', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    await store.persistTaskLocalDraft();
    await store.lockE1Workspaces();
    const rest = await atRest();
    expect(rest.includes(SECRET) || rest.includes(CANARY)).toBe(false);
    await getE1KeyStore().unlock(net.identity.pubkeyHex);
    const { openTaskDraft } = await import('../src/e1/task-drafts.js');
    const stub = (await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).value;
    expect((await openTaskDraft(stub))?.draft?.description).toBe(SECRET);
  });

  it('another identity cannot open the sealed draft', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    await store.persistTaskLocalDraft();
    const stub = (await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).value;
    expect(stub.e1_sealed).toBe(true);
    const keyring = getE1KeyStore();
    await keyring.lock();
    await keyring.unlock(getPublicKey(generateSecretKey()));
    const { openTaskDraft } = await import('../src/e1/task-drafts.js');
    expect(await openTaskDraft(stub)).toBeNull();
  });

  it('a stub naming another task or revision never opens or restores the draft', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    await store.persistTaskLocalDraft();
    const stub = (await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).value;
    const { openTaskDraft } = await import('../src/e1/task-drafts.js');
    expect(await openTaskDraft({ ...stub, record_id: crypto.randomUUID() })).toBeNull();
    expect(await openTaskDraft({ ...stub, base_revision_uuid: crypto.randomUUID() })).toBeNull();
    expect(await openTaskDraft({ ...stub, workspace_id: crypto.randomUUID() })).toBeNull();
    // The open edit is not replaced by a draft of another revision.
    await getWorkspaceDb().sync_state.put({ key: draftKey(tower.current.id), value: { ...stub, base_revision_uuid: crypto.randomUUID() } });
    await store.closeTaskDetail();
    await getWorkspaceDb().sync_state.put({ key: draftKey(tower.current.id), value: { ...stub, base_revision_uuid: crypto.randomUUID() } });
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(store.editingTask.title).toBe(`Task ${CANARY}`);
  });

  // The seal is held in flight; `change` runs meanwhile. A late completion publishes nothing and leaves no record.
  const lateChanges = {
    'a workspace selection change': () => { store._workspaceSelectionGeneration = Number(store._workspaceSelectionGeneration || 0) + 1; },
    'another signed-in identity': () => { store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())), method: 'extension' }; },
    'a lock': () => getE1KeyStore().lock(),
  };
  for (const [name, change] of Object.entries(lateChanges)) {
    it(`a seal that completes after ${name} publishes no stub and keeps no sealed record`, { timeout: 40000 }, async () => {
      const tower = await editingDraft();
      const keyring = getE1KeyStore();
      const saveSealed = keyring.saveSealed;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let entered;
      const inFlight = new Promise((resolve) => { entered = resolve; });
      keyring.saveSealed = async function held(...args) { entered(); await gate; return saveSealed.apply(this, args); };
      try {
        const persisting = store.persistTaskLocalDraft();
        await inFlight;
        await change();
        release();
        expect(await persisting).toBe(false);
      } finally {
        keyring.saveSealed = saveSealed;
        release();
      }
      expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
      expect((await atRest()).includes(SECRET)).toBe(false);
      if (keyring.isUnlocked()) expect(await sealedDrafts()).toEqual([]);
    });
  }

  it('a stub naming another workspace is not restored even when its sealed record opens', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    const other = crypto.randomUUID();
    const { sealTaskDraft, openTaskDraft } = await import('../src/e1/task-drafts.js');
    const stub = await sealTaskDraft({ record_id: tower.current.id, workspace_id: other, base_revision_uuid: tower.current.metadata.e1.revision_write_uuid,
      saved_at: new Date().toISOString(), draft: { title: `Foreign ${CANARY}`, description: SECRET } });
    expect((await openTaskDraft(stub))?.draft?.description).toBe(SECRET);
    await store.closeTaskDetail();
    await getWorkspaceDb().sync_state.put({ key: draftKey(tower.current.id), value: stub });
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(store.editingTask).toMatchObject({ title: `Task ${CANARY}`, description: '' });
    expect(store.taskDraftDirty).toBe(false);
  });

  it('an autosave that completes after another task opened does not mark that editor saved', { timeout: 40000 }, async () => {
    await editingDraft();
    const keyring = getE1KeyStore();
    const saveSealed = keyring.saveSealed;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let entered;
    const inFlight = new Promise((resolve) => { entered = resolve; });
    keyring.saveSealed = async function held(...args) { entered(); await gate; return saveSealed.apply(this, args); };
    try {
      const persisting = store.persistTaskLocalDraft();
      await inFlight;
      store.editingTask = { ...store.editingTask, record_id: crypto.randomUUID() };
      store.taskDraftSaveState = 'pending';
      release();
      await persisting;
    } finally {
      keyring.saveSealed = saveSealed;
      release();
    }
    expect(store.taskDraftSaveState).toBe('pending');
  });

  it('locked custody: autosave stores nothing and the open edit stays in memory', { timeout: 40000 }, async () => {
    const tower = await editingDraft();
    await getE1KeyStore().lock();
    expect(await store.persistTaskLocalDraft()).toBe(false);
    expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
    expect(store.editingTask).toMatchObject({ title: `Draft ${CANARY}`, description: SECRET });
    expect(store.taskDraftSaveState).toBe('');
  });

  // An old plaintext draft carries no authenticated owner: the task's current reader (A) proves nothing about who typed it
  // (it may be B's text from an earlier session on this device). It is deleted, never sealed to A or restored.
  const countSeals = () => {
    const keyring = getE1KeyStore();
    const saveSealed = keyring.saveSealed;
    const seals = [];
    keyring.saveSealed = async function counted(kind, ...args) { seals.push(kind); return saveSealed.call(this, kind, ...args); };
    return { seals: () => seals.filter((kind) => kind === 'task_draft'), restore: () => { keyring.saveSealed = saveSealed; } };
  };

  it('an earlier plaintext draft of a task this reader decrypted is deleted at lock, never sealed to this reader', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    expect((await getWorkspaceDb().tasks.get(tower.current.id)).e1_reader).toBe(net.identity.pubkeyHex);
    await plantLegacyDraft(tower.current.id);
    const counter = countSeals();
    try {
      await store.lockE1Workspaces();
    } finally { counter.restore(); }
    expect(counter.seals()).toEqual([]);
    expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
    expect((await atRest()).includes(SECRET)).toBe(false);
  });

  it('another identity\'s earlier draft is never adopted: the unlocked startup sweep deletes it and opening restores nothing', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    await plantLegacyDraft(tower.current.id);
    store.openTaskDetail(tower.current.id);
    await settle();
    expect(store.editingTask.description).toBe('');
    expect(store.taskDraftDirty).toBe(false);
    const counter = countSeals();
    try {
      const { runE1PassAfterMaterialization, resetE1WorkerPassForTests } = await import('../src/e1/worker-pass.js');
      resetE1WorkerPassForTests();
      await runE1PassAfterMaterialization({ session: { npub }, currentWorkspace: { workspaceId: WS } }, { db: getWorkspaceDb() });
    } finally { counter.restore(); }
    expect(counter.seals()).toEqual([]);
    expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
    expect(await sealedDrafts()).toEqual([]);
  });

  it('an earlier plaintext draft for a task with no local row is removed at lock', { timeout: 40000 }, async () => {
    await encryptedTaskBoard();
    const orphan = crypto.randomUUID();
    await plantLegacyDraft(orphan);
    await store.lockE1Workspaces();
    expect(await getWorkspaceDb().sync_state.get(draftKey(orphan))).toBeUndefined();
    expect((await atRest()).includes(SECRET)).toBe(false);
  });

  it('sign-out leaves no earlier plaintext task draft', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    await plantLegacyDraft(tower.current.id);
    const { purgeE1PlaintextForStoreSignOut } = await import('../src/e1/purge.js');
    const { createWorkspaceDb } = await import('../src/db.js');
    await purgeE1PlaintextForStoreSignOut(store, { openDb: (key) => createWorkspaceDb(key) });
    expect((await atRest()).includes(SECRET)).toBe(false);
  });

  it('the startup sweep removes an earlier plaintext task draft while custody is locked', { timeout: 40000 }, async () => {
    const tower = await encryptedTaskBoard();
    await plantLegacyDraft(tower.current.id);
    await getE1KeyStore().lock();
    const { runE1PassAfterMaterialization, resetE1WorkerPassForTests } = await import('../src/e1/worker-pass.js');
    resetE1WorkerPassForTests();
    await runE1PassAfterMaterialization({ session: { npub }, currentWorkspace: { workspaceId: WS } }, { db: getWorkspaceDb() });
    expect(await getWorkspaceDb().sync_state.get(draftKey(tower.current.id))).toBeUndefined();
    expect((await atRest()).includes(SECRET)).toBe(false);
  });
});
