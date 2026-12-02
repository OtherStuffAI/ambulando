import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

// WApp publishing grants through the real src/api.js and the real E1 request gate. Only the
// network transport and NIP-98 signer are replaced, so a refused read never reaches them.
const net = vi.hoisted(() => ({ fetch: null }));
vi.mock('../src/tower-transport.js', async (importOriginal) => ({
  ...(await importOriginal()),
  towerFetch: (...args) => net.fetch(...args),
  resolveTowerSigningUrl: (value) => String(value),
  getTowerTransport: () => ({ mode: 'public' }),
}));
vi.mock('../src/auth/nostr.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createNip98AuthHeader: async () => 'Nostr test',
  createNip98AuthHeaderForSecret: async () => 'Nostr test',
}));
vi.mock('../src/backend-mode.js', async (importOriginal) => ({ ...(await importOriginal()), isTowerPgBackendMode: () => true }));

const { setActiveSessionNpub } = await import('../src/crypto/group-keys.js');
const { configureE1RequestGate, resetE1RequestGateForTests } = await import('../src/e1/request-gate.js');
const { resetE1ExpectationCacheForTests } = await import('../src/e1/workspace-mode.js');
const { getE1KeyStore } = await import('../src/e1/gate.js');
const { makeCustodyStore } = await import('./helpers/e1-custody.js');
const { hydrateTowerPgWappPublishingGrants } = await import('../src/pg-read-hydrator.js');
const { wappPublishingManagerMixin } = await import('../src/wapp-publishing-manager.js');
const { workspaceManagerMixin } = await import('../src/workspace-manager.js');
const { normalizeWorkspaceEntry } = await import('../src/workspaces.js');

const BASE = 'https://tower.example';
const WS = '7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
const grantsPath = `/api/v4/flightdeck-pg/workspaces/${WS}/wapp-publishing-grants`;
let npub, pubkey, keys;

function okJson(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}
const requestedPaths = () => net.fetch.mock.calls.map(([url]) => new URL(String(url)).pathname);

function makeStore(workspace) {
  const store = { session: { npub }, backendUrl: BASE, knownWorkspaces: [workspace], selectedWorkspaceKey: workspace.workspaceKey, _workspaceSelectionGeneration: 1 };
  Object.defineProperties(store, Object.getOwnPropertyDescriptors(wappPublishingManagerMixin));
  Object.defineProperty(store, 'mergeKnownWorkspaces', { value: workspaceManagerMixin.mergeKnownWorkspaces, writable: true });
  Object.defineProperty(store, 'currentWorkspace', { get() { return this.knownWorkspaces.find((w) => w.workspaceKey === this.selectedWorkspaceKey) || null; } });
  store.canAdminWorkspace = true;
  store.syncWorkspaceProfileDraft = vi.fn();
  // The real family load, with grants applied in memory instead of Dexie.
  store.requestTowerSyncFamily = vi.fn((family) => (family === 'wapp-publishing-grants'
    ? hydrateTowerPgWappPublishingGrants(store, { replaceWappPublishingGrants: async (grants) => store.applyWappPublishingGrants(grants) })
    : Promise.resolve([])));
  configureE1RequestGate({
    activeContext: () => ({ workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace }),
    contextFor: (id) => (id === WS ? { workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace } : null),
  });
  return store;
}
const entry = (extra = {}) => normalizeWorkspaceEntry({
  workspaceId: WS, workspaceOwnerNpub: npub, directHttpsUrl: BASE, pgBackendMode: true, pgSessionNpub: npub,
  towerServiceNpub: nip19.npubEncode('71'.repeat(32)), workspaceServiceNpub: nip19.npubEncode('72'.repeat(32)), appNpub: nip19.npubEncode('73'.repeat(32)),
  ...extra,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  pubkey = getPublicKey(generateSecretKey());
  npub = nip19.npubEncode(pubkey);
  setActiveSessionNpub(npub);
  resetE1ExpectationCacheForTests();
  keys = makeCustodyStore();
  await keys.unlock(pubkey);
  Object.assign(getE1KeyStore(), keys);
  net.fetch = vi.fn(async () => okJson({ grants: [{ wapp_installation_id: 'install-1', display_name: 'Publisher', status: 'active' }] }));
});
afterEach(() => resetE1RequestGateForTests());

describe('WApp publishing grants load only in a positively standard workspace', () => {
  it('encrypted admin workspace: no grants request, stale grants and editor cleared, explicit unavailable state', async () => {
    await keys.markEncryptedExpected(pubkey, WS, 'local_pin');
    const store = makeStore(entry({ capabilities: ['pg_workspace_sync', 'workspace_e1_v1'] }));
    store.wappPublishingGrants = [{ wapp_installation_id: 'stale' }];
    store.wappPublishingSelectedInstallationId = 'stale';
    store.wappPublishingEditorOpen = true;
    await expect(store.refreshWappPublishingGrants()).resolves.toEqual([]);
    expect(net.fetch).not.toHaveBeenCalled();
    expect(store.requestTowerSyncFamily).not.toHaveBeenCalled();
    expect(store.wappPublishingUnavailable).toBe('encrypted');
    expect(store.wappPublishingGrants).toEqual([]);
    expect(store.wappPublishingSelectedInstallationId).toBe('');
    expect(store.wappPublishingEditorOpen).toBe(false);
  });

  it('the old path was a refused read: the grants request itself fails the real gate in an encrypted workspace', async () => {
    await keys.markEncryptedExpected(pubkey, WS, 'local_pin');
    const store = makeStore(entry({ capabilities: ['pg_workspace_sync', 'workspace_e1_v1'] }));
    await expect(store.requestTowerSyncFamily('wapp-publishing-grants')).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('standard admin workspace: grants still load through the real gate', async () => {
    const store = makeStore(entry({ capabilities: ['pg_workspace_sync'] }));
    const grants = await store.refreshWappPublishingGrants();
    expect(requestedPaths()).toEqual([grantsPath]);
    expect(grants).toHaveLength(1);
    expect(store.wappPublishingUnavailable).toBe('');
    expect(store.wappPublishingGrants[0]).toMatchObject({ wapp_installation_id: 'install-1' });
  });

  it('unknown workspace: no request, then loads automatically once metadata resolves it standard', async () => {
    const store = makeStore(entry());
    await store.refreshWappPublishingGrants();
    expect(net.fetch).not.toHaveBeenCalled();
    expect(store.wappPublishingUnavailable).toBe('unknown');
    store.mergeKnownWorkspaces([entry({ capabilities: ['pg_workspace_sync'] })]);
    await vi.waitFor(() => expect(requestedPaths()).toEqual([grantsPath]));
    await flush();
    expect(store.wappPublishingUnavailable).toBe('');
  });

  it('a workspace or signer switch while resolving or loading never applies the old result', async () => {
    const store = makeStore(entry({ capabilities: ['pg_workspace_sync'] }));
    const resolving = store.refreshWappPublishingGrants();
    store._workspaceSelectionGeneration += 1;
    await expect(resolving).resolves.toEqual([]);
    expect(net.fetch).not.toHaveBeenCalled();
    let release;
    net.fetch = vi.fn(() => new Promise((resolve) => { release = () => resolve(okJson({ grants: [{ wapp_installation_id: 'old' }] })); }));
    const loading = store.refreshWappPublishingGrants();
    await vi.waitFor(() => expect(net.fetch).toHaveBeenCalledTimes(1));
    store.session = { npub: nip19.npubEncode(getPublicKey(generateSecretKey())) };
    release();
    // The existing hydrator guard rejects a load whose workspace context changed; either way nothing old is applied.
    const settled = await loading.then((value) => ({ value }), (error) => ({ error }));
    expect(settled.value ?? []).toEqual([]);
    expect(store.wappPublishingGrants.some((grant) => grant.wapp_installation_id === 'old')).toBe(false);
  });

  it('an unknown wait is dropped when the workspace context changes', async () => {
    const store = makeStore(entry());
    await store.refreshWappPublishingGrants();
    store._workspaceSelectionGeneration += 1;
    store.mergeKnownWorkspaces([entry({ capabilities: ['pg_workspace_sync'] })]);
    await flush();
    expect(net.fetch).not.toHaveBeenCalled();
    expect(store.wappPublishingAwaitingContext).toBe('');
  });
});
