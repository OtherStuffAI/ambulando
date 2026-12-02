import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { normalizeWorkspaceEntry } from '../src/workspaces.js';
import { applyPgRecordChanges } from '../src/pg-record-delta.js';
import fixture from './fixtures/flightdeck-record-delta-v1.json';

// Deck "New thread" routed from the All board, on the full app store: real mixins, getters,
// write-context modal, prepareDeckComposerChannel and selectChannel over Dexie. Only the
// Tower message create is a spy, so a client-side refusal is visible before any request.
const { stores, create } = vi.hoisted(() => ({ stores: new Map(), create: vi.fn() }));
vi.mock('alpinejs', () => ({ default: { start: vi.fn(), store: vi.fn((name, value) => {
  if (value) stores.set(name, value);
  return stores.get(name);
}) } }));
vi.mock('../src/pg-write-adapter.js', async original => ({ ...(await original()), createTowerPgMessageFromLocal: create }));

const workspaceId = fixture.one_message_delta.changes[0].workspace_id;
const SCOPE = fixture.canonical_upserts.changes.find(change => change.family === 'scope').id;
const CHANNEL = fixture.canonical_upserts.changes.find(change => change.family === 'channel').id;
const entry = normalizeWorkspaceEntry({
  workspaceId, towerServiceNpub: 'npub1tower', workspaceServiceNpub: 'npub1workspace',
  workspaceOwnerNpub: 'npub1owner', appNpub: 'flightdeck_pg', pgSessionNpub: 'npub1alice',
  pgBackendMode: true, directHttpsUrl: 'http://127.0.0.1:3100', name: 'Deck test',
});
let store;

async function assemble() {
  const { initApp } = await import('../src/app.js');
  initApp();
  const value = stores.get('chat');
  for (const name of ['stopDrive', 'startSharedLiveQueries', 'stopWorkspaceLiveQueries', 'stopExtensionSignerWatch',
    'clearDocCommentConnector', 'revokeStorageImageObjectUrls', 'resolveChatProfile', 'rememberPeople',
    'updateWorkspaceBootstrapPrompt', 'persistWorkspaceSettings', 'syncRoute', 'ensureBackgroundSync',
    'refreshUnreadFlags', 'disconnectSSEStream', 'requestTowerSyncFamily', 'scheduleChatFeedScrollToBottom']) value[name] = vi.fn();
  value.startWorkspaceLiveQueries = vi.fn();
  return value;
}

beforeEach(async () => {
  create.mockReset();
  store = await assemble();
  Object.assign(store, { session: { npub: 'npub1alice', method: 'extension' }, knownWorkspaces: [entry],
    selectedWorkspaceKey: entry.workspaceKey, currentWorkspaceOwnerNpub: entry.workspaceOwnerNpub,
    ownerNpub: entry.workspaceOwnerNpub, backendUrl: entry.directHttpsUrl });
  const db = openWorkspaceDb(entry.workspaceKey); await db.open();
  await Promise.all(db.tables.map(table => table.clear()));
  await applyPgRecordChanges(store, { ...fixture.one_message_delta, changes: fixture.canonical_upserts.changes, next_cursor: 'c', has_more: false });
  store.scopes = await getWorkspaceDb().scopes.toArray();
  store.channels = await getWorkspaceDb().channels.toArray();
  // Deck home: the All board, as selectWorkspace({ openWorkspaceHome }) leaves it.
  store.navSection = 'status';
  store.selectedBoardId = '__all__';
  store.selectedChannelId = null;
});
afterEach(async () => {
  // Opening the sent thread records its view state asynchronously; let it finish before closing the partition.
  await new Promise((resolve) => setTimeout(resolve, 100));
  closeWorkspaceDb(); await deleteWorkspaceDb(entry.workspaceKey);
});

async function routeNewThreadFromAll() {
  await store.openDeckThreadComposer();
  expect(store.showWriteContextModal).toBe(true);
  store.selectWriteContextScope(SCOPE);
  store.selectWriteContextChannel(CHANNEL);
  await store.confirmWriteContextModal();
  expect(store.deckThreadComposerOpen).toBe(true);
  expect(store.deckThreadComposerChannelId).toBe(CHANNEL);
  expect(store.selectedChannelId).toBe(CHANNEL);
  // The Deck view behind the composer keeps the All board.
  expect(store.selectedBoardId).toBe('__all__');
  expect(store.canComposeInThreadDestination).toBe(true);
}

it('REGRESSION: a thread routed from the All board is sent, not refused as a read-only rollup', async () => {
  await routeNewThreadFromAll();
  store.threadInput = 'hello thread';
  create.mockImplementation(async (_store, row) => ({ ...row, pg_thread_id: crypto.randomUUID(), sync_status: 'synced' }));
  const sent = await store.sendDeckThread();
  expect(store.error).toBeNull();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][1]).toMatchObject({ channel_id: CHANNEL, pg_thread_title: expect.any(String) });
  expect(sent).toBe(true);
});

it('an ordinary message on the All board stays a read-only rollup', async () => {
  store.selectedChannelId = CHANNEL;
  store.messageInput = 'plain chat';
  await store.sendMessage();
  expect(store.error).toContain('read-only rollup');
  expect(create).not.toHaveBeenCalled();
});

it('a thread create is refused unless it targets exactly the open composer\'s writable channel', async () => {
  await routeNewThreadFromAll();
  store.threadInput = 'bound thread';
  const other = { ...store.channels[0], record_id: crypto.randomUUID() };
  store.channels = [...store.channels, other];
  // Drift: the selected channel is no longer the composer's channel.
  store.selectedChannelId = other.record_id;
  expect(await store.sendMessage({ composerContext: 'thread-create', threadTitle: 't', returnMessage: true })).toBe(false);
  // Not writable: the composer's channel lost write access.
  store.selectedChannelId = CHANNEL;
  store.channels = store.channels.map((channel) => (channel.record_id === CHANNEL ? { ...channel, can_write: false } : channel));
  expect(await store.sendMessage({ composerContext: 'thread-create', threadTitle: 't', returnMessage: true })).toBe(false);
  // Composer closed.
  store.channels = store.channels.map((channel) => (channel.record_id === CHANNEL ? { ...channel, can_write: true } : channel));
  store.deckThreadComposerOpen = false;
  expect(await store.sendMessage({ composerContext: 'thread-create', threadTitle: 't', returnMessage: true })).toBe(false);
  expect(store.error).toBeTruthy();
  expect(create).not.toHaveBeenCalled();
});

it('an open Deck composer never makes an ordinary All-board message writable', async () => {
  await routeNewThreadFromAll();
  store.messageInput = 'plain chat while composing';
  await store.sendMessage();
  expect(store.error).toContain('read-only rollup');
  expect(create).not.toHaveBeenCalled();
});

it('a thread create needs the Deck composer itself to be open, even with an active thread in that channel', async () => {
  await routeNewThreadFromAll();
  store.threadInput = 'bound thread';
  store.deckThreadComposerOpen = false;
  store.activeThreadId = crypto.randomUUID();
  expect(store.canComposeInThreadDestination).toBe(true);
  expect(await store.sendMessage({ composerContext: 'thread-create', threadTitle: 't', returnMessage: true })).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

describe('the routed Deck composer stays bound to its channel across live channel projections', () => {
  globalThis.requestAnimationFrame ||= (fn) => setTimeout(fn, 0);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  const channelChange = (patch = {}) => {
    const ch = fixture.canonical_upserts.changes.find((change) => change.family === 'channel');
    return { ...ch, version: String((Number(ch.version) || 1) + 1), ...patch, row: { ...ch.row, row_version: (Number(ch.row?.row_version) || 1) + 1, ...(patch.row || {}) } };
  };
  afterEach(async () => {
    // Real live queries hold the partition open; stop them before the shared teardown deletes it.
    const { sectionLiveQueryMixin } = await import('../src/section-live-queries.js');
    sectionLiveQueryMixin.stopWorkspaceLiveQueries?.call(store);
    sectionLiveQueryMixin.stopSharedLiveQueries?.call(store);
  });
  async function startRealLiveQueries() {
    store.startWorkspaceLiveQueries = (await import('../src/section-live-queries.js')).sectionLiveQueryMixin.startWorkspaceLiveQueries;
    store.startWorkspaceLiveQueries();
    await settle();
  }
  async function materializeContext(change) {
    // The composer's own background refresh: record-sync/context materialized through hydrateTowerPgSyncBundle.
    const { materializeAuxiliaryChanges } = await import('../src/pg-priority-sync.js');
    const { resolveTowerPgWorkspaceContext } = await import('../src/pg-read-hydrator.js');
    await materializeAuxiliaryChanges(store, [change], { context: resolveTowerPgWorkspaceContext(store), materializationPriority: 'foreground' });
    await settle();
  }

  it('REGRESSION: a context projection after routing from All keeps the composer ready, and the thread still sends', async () => {
    await startRealLiveQueries();
    await routeNewThreadFromAll();
    await materializeContext(channelChange());
    expect(store.selectedBoardId).toBe('__all__');
    expect(store.selectedChannelId).toBe(CHANNEL);
    expect(store.canComposeInThreadDestination).toBe(true);
    store.threadInput = 'after projection';
    create.mockImplementation(async (_store, row) => ({ ...row, pg_thread_id: crypto.randomUUID(), sync_status: 'synced' }));
    expect(await store.sendDeckThread()).toBe(true);
    expect(create.mock.calls[0][1]).toMatchObject({ channel_id: CHANNEL });
  });

  it('a channel that is deleted while composing is not kept', async () => {
    await startRealLiveQueries();
    await routeNewThreadFromAll();
    const ch = fixture.canonical_upserts.changes.find((change) => change.family === 'channel');
    await materializeContext({ family: 'channel', id: ch.id, operation: 'delete', version: String((Number(ch.version) || 1) + 1),
      workspace_id: ch.workspace_id, scope_id: ch.scope_id, channel_id: ch.id, row: null });
    expect(store.canComposeInThreadDestination).toBe(false);
    store.threadInput = 'gone';
    expect(await store.sendDeckThread()).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  async function addSecondChannel() {
    const ch = fixture.canonical_upserts.changes.find((change) => change.family === 'channel');
    const id = '30000000-0000-4000-8000-000000000099';
    await applyPgRecordChanges(store, { ...fixture.one_message_delta, changes: [{ ...ch, id, channel_id: id, row: { ...ch.row, id, name: 'second' } }], next_cursor: 'c-second', has_more: false });
    await settle();
    return id;
  }

  it('a closed composer with a stale channel id does not keep the selection', async () => {
    await startRealLiveQueries();
    await routeNewThreadFromAll();
    store.deckThreadComposerOpen = false;
    await materializeContext(channelChange());
    expect(store.selectedChannelId).toBeNull();
  });

  it('only the composer channel itself is kept, not a different selected channel', async () => {
    await startRealLiveQueries();
    const second = await addSecondChannel();
    await routeNewThreadFromAll();
    store.selectedChannelId = second;
    await materializeContext(channelChange());
    expect(store.selectedChannelId).not.toBe(second);
    expect(store.canComposeInThreadDestination && store.deckThreadCreateDestinationReady).toBeFalsy();
  });

  it('when the composer channel is deleted the selection clears instead of moving to another channel', async () => {
    await startRealLiveQueries();
    const second = await addSecondChannel();
    await routeNewThreadFromAll();
    // Record every selection, so even a transient move to the other channel is visible.
    const selections = [];
    let selected = store.selectedChannelId;
    Object.defineProperty(store, 'selectedChannelId', { configurable: true, get: () => selected, set: (value) => { selections.push(value); selected = value; } });
    const ch = fixture.canonical_upserts.changes.find((change) => change.family === 'channel');
    await materializeContext({ family: 'channel', id: ch.id, operation: 'delete', version: String((Number(ch.version) || 1) + 1),
      workspace_id: ch.workspace_id, scope_id: ch.scope_id, channel_id: ch.id, row: null });
    expect(selections).not.toContain(second);
    expect(store.selectedChannelId).not.toBe(second);
    expect(store.deckThreadCreateDestinationReady).toBe(false);
  });

  it('without an open Deck composer, the All board keeps its existing channel projection behaviour', async () => {
    await startRealLiveQueries();
    store.selectedChannelId = CHANNEL;
    await materializeContext(channelChange());
    expect(store.selectedChannelId).toBeNull();
  });
});
