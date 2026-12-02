import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

// Feed activation across the real E1 resolver lifecycle. Only the device key
// store is faked (no local E1 state unless a test says so) and the network is a
// spy that must stay untouched while the workspace is not positively standard.
const keys = { encrypted: new Set() };
vi.mock('../src/e1/gate.js', () => ({
  isE1PilotEnabled: () => true,
  getE1KeyStore: () => ({
    listExpectedWorkspaces: async () => [...keys.encrypted],
    expectsEncryption: async (_identity, workspaceId) => keys.encrypted.has(workspaceId),
    markEncryptedExpected: async (_identity, workspaceId) => { keys.encrypted.add(workspaceId); },
  }),
}));

const { subscribedReaderMixin } = await import('../src/feed/reader-manager.js');
const { workspaceManagerMixin } = await import('../src/workspace-manager.js');
const { FEEDS_UNAVAILABLE_ENCRYPTED } = await import('../src/feed/tower.js');
const { resetE1ExpectationCacheForTests } = await import('../src/e1/workspace-mode.js');
const { normalizeWorkspaceEntry } = await import('../src/workspaces.js');

const reader = nip19.npubEncode('41'.repeat(32));
const owner = nip19.npubEncode('42'.repeat(32));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function coldStore(workspaceId) {
  // Cold start: the persisted entry carries no capability statement yet (unknown).
  const entry = normalizeWorkspaceEntry({ workspaceId, workspaceOwnerNpub: owner, directHttpsUrl: 'https://tower.example', pgBackendMode: true,
    towerServiceNpub: nip19.npubEncode('43'.repeat(32)), workspaceServiceNpub: nip19.npubEncode('44'.repeat(32)), appNpub: nip19.npubEncode('45'.repeat(32)),
    pgSessionNpub: reader, pgMe: { actor: { actor_id: 'reader-actor', npub: reader } } });
  const store = { session: { npub: reader }, backendUrl: 'https://tower.example', knownWorkspaces: [entry], selectedWorkspaceKey: entry.workspaceKey, _workspaceSelectionGeneration: 1 };
  Object.defineProperties(store, Object.getOwnPropertyDescriptors(subscribedReaderMixin));
  Object.defineProperty(store, 'mergeKnownWorkspaces', { value: workspaceManagerMixin.mergeKnownWorkspaces, writable: true });
  Object.defineProperty(store, 'currentWorkspace', { get() { return this.knownWorkspaces.find((w) => w.workspaceKey === this.selectedWorkspaceKey) || null; } });
  if (!entry.workspaceKey) throw new Error('fixture workspace key missing');
  store.syncWorkspaceProfileDraft = vi.fn();
  store.startSubscribedReader = vi.fn();
  store.disposeSubscribedReader = vi.fn(async () => {});
  store.requestTowerSyncFamily = vi.fn(async () => {});
  return { store, entry };
}

describe('feed reader across the workspace encryption lifecycle', () => {
  let fetch;
  beforeEach(() => { keys.encrypted.clear(); resetE1ExpectationCacheForTests(); fetch = vi.fn(); vi.stubGlobal('fetch', fetch); });
  afterEach(() => vi.unstubAllGlobals());

  it('cold unknown standard workspace: neutral wait with no requests, then activates when metadata resolves standard', async () => {
    const workspaceId = crypto.randomUUID();
    const { store, entry } = coldStore(workspaceId);
    await store.activateFeeds();
    expect(store.subscribedFeedError).toBe('');
    expect(store.feedsAwaitingWorkspaceState).not.toBe('');
    expect(store.startSubscribedReader).not.toHaveBeenCalled();
    expect(store.requestTowerSyncFamily).not.toHaveBeenCalled();

    // Unrelated metadata that still leaves the state unknown keeps waiting, without requests.
    store.mergeKnownWorkspaces([{ ...entry, name: 'Renamed' }]);
    await flush();
    expect(store.startSubscribedReader).not.toHaveBeenCalled();
    expect(store.feedsAwaitingWorkspaceState).not.toBe('');

    // The workspace summary arrives with a positive standard statement.
    store.mergeKnownWorkspaces([{ ...entry, capabilities: ['pg_workspace_sync'] }]);
    await flush();
    expect(store.startSubscribedReader).toHaveBeenCalledTimes(1);
    expect(store.requestTowerSyncFamily).toHaveBeenCalledWith('feed-reader');
    expect(store.subscribedFeedError).toBe('');
    expect(store.feedsAwaitingWorkspaceState).toBe('');
    // Later merges do not re-activate.
    store.mergeKnownWorkspaces([{ ...entry, capabilities: ['pg_workspace_sync'], name: 'Again' }]);
    await flush();
    expect(store.startSubscribedReader).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('unknown that resolves encrypted shows the encrypted copy and never loads', async () => {
    const { store, entry } = coldStore(crypto.randomUUID());
    await store.activateFeeds();
    store.mergeKnownWorkspaces([{ ...entry, capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active' } }]);
    await flush();
    expect(store.subscribedFeedError).toBe(FEEDS_UNAVAILABLE_ENCRYPTED);
    expect(store.feedsAwaitingWorkspaceState).toBe('');
    expect(store.startSubscribedReader).not.toHaveBeenCalled();
    expect(store.requestTowerSyncFamily).not.toHaveBeenCalled();
  });

  it('a device holding E1 state never activates even if the server later says standard', async () => {
    const workspaceId = crypto.randomUUID();
    keys.encrypted.add(workspaceId);
    const { store, entry } = coldStore(workspaceId);
    await store.activateFeeds();
    expect(store.subscribedFeedError).toBe(FEEDS_UNAVAILABLE_ENCRYPTED);
    store.mergeKnownWorkspaces([{ ...entry, capabilities: ['pg_workspace_sync'] }]);
    await flush();
    expect(store.startSubscribedReader).not.toHaveBeenCalled();
  });

  it('a waiting activation is dropped when the workspace selection changes', async () => {
    const { store, entry } = coldStore(crypto.randomUUID());
    await store.activateFeeds();
    store._workspaceSelectionGeneration += 1;
    store.mergeKnownWorkspaces([{ ...entry, capabilities: ['pg_workspace_sync'] }]);
    await flush();
    expect(store.startSubscribedReader).not.toHaveBeenCalled();
    expect(store.feedsAwaitingWorkspaceState).toBe('');
  });

  it('a selection change while resolving discards the stale result', async () => {
    const { store } = coldStore(crypto.randomUUID());
    const pending = store.activateFeeds();
    store._workspaceSelectionGeneration += 1;
    await pending;
    expect(store.disposeSubscribedReader).not.toHaveBeenCalled();
    expect(store.feedsAwaitingWorkspaceState).toBe('');
    expect(store.subscribedFeedError).toBe('');
  });

  it('a positively standard workspace activates immediately', async () => {
    const { store, entry } = coldStore(crypto.randomUUID());
    store.knownWorkspaces = [{ ...entry, capabilities: ['pg_workspace_sync'] }];
    await store.activateFeeds();
    expect(store.startSubscribedReader).toHaveBeenCalledTimes(1);
    expect(store.feedsAwaitingWorkspaceState).toBe('');
  });
});
