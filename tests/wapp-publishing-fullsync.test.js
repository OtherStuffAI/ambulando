import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

// Manual full sync for an encrypted-workspace admin on the full app store: real
// performTowerPgFullSync and refreshWappPublishingGrants, with the grants family going
// through the real src/api.js and E1 request gate. Only transport and signer are stubbed.
const net = vi.hoisted(() => ({ stores: new Map(), fetch: null }));
vi.mock('alpinejs', () => ({ default: { start: vi.fn(), store: vi.fn((name, value) => {
  if (value) net.stores.set(name, value);
  return net.stores.get(name);
}) } }));
vi.mock('../src/tower-transport.js', async (importOriginal) => ({ ...(await importOriginal()),
  towerFetch: (...args) => net.fetch(...args),
  resolveTowerSigningUrl: (value) => String(value),
  getTowerTransport: () => ({ mode: 'public' }),
}));
vi.mock('../src/auth/nostr.js', async (importOriginal) => ({ ...(await importOriginal()),
  createNip98AuthHeader: async () => 'Nostr test',
  createNip98AuthHeaderForSecret: async () => 'Nostr test',
}));

const { setActiveSessionNpub } = await import('../src/crypto/group-keys.js');
const { configureE1RequestGate, resetE1RequestGateForTests } = await import('../src/e1/request-gate.js');
const { resetE1ExpectationCacheForTests } = await import('../src/e1/workspace-mode.js');
const { getE1KeyStore } = await import('../src/e1/gate.js');
const { makeCustodyStore } = await import('./helpers/e1-custody.js');
const { hydrateTowerPgWappPublishingGrants } = await import('../src/pg-read-hydrator.js');
const { normalizeWorkspaceEntry } = await import('../src/workspaces.js');

const WS = '8b3c4d5e-6f70-4a1b-9c2d-3e4f5a6b7c8d';
let store;

beforeEach(async () => {
  const pubkey = getPublicKey(generateSecretKey());
  const npub = nip19.npubEncode(pubkey);
  setActiveSessionNpub(npub);
  resetE1ExpectationCacheForTests();
  const keys = makeCustodyStore();
  await keys.unlock(pubkey);
  await keys.markEncryptedExpected(pubkey, WS, 'local_pin');
  Object.assign(getE1KeyStore(), keys);
  net.fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  const { initApp } = await import('../src/app.js');
  initApp();
  store = net.stores.get('chat');
  const entry = normalizeWorkspaceEntry({ workspaceId: WS, workspaceOwnerNpub: npub, directHttpsUrl: 'https://tower.example', pgBackendMode: true, pgSessionNpub: npub,
    towerServiceNpub: nip19.npubEncode('81'.repeat(32)), workspaceServiceNpub: nip19.npubEncode('82'.repeat(32)), appNpub: nip19.npubEncode('83'.repeat(32)),
    capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active', policy_generation: 1 } });
  Object.assign(store, { session: { npub, method: 'extension' }, knownWorkspaces: [entry], selectedWorkspaceKey: entry.workspaceKey,
    currentWorkspaceOwnerNpub: npub, backendUrl: 'https://tower.example', navSection: 'settings' });
  Object.defineProperty(store, 'canAdminWorkspace', { configurable: true, get: () => true });
  for (const name of ['loadLocalWorkspaceCoreData', 'validateSelectedBoardId', 'retryDeferredTowerPgSSEHydrations', 'markTowerReachabilityRecovered', 'refreshStatusRecentChanges']) store[name] = vi.fn();
  store.requestTowerSyncFamily = vi.fn(async (family) => {
    if (family === 'workspace-bootstrap') return { applied: 0 };
    if (family === 'wapp-publishing-grants') return hydrateTowerPgWappPublishingGrants(store, { replaceWappPublishingGrants: async () => {} });
    return [];
  });
  configureE1RequestGate({
    activeContext: () => ({ workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace }),
    contextFor: (id) => (id === WS ? { workspaceId: WS, sessionNpub: npub, workspace: store.currentWorkspace } : null),
  });
});
afterEach(() => resetE1RequestGateForTests());

it('an encrypted admin full sync completes without requesting publishing grants', async () => {
  const result = await store.performTowerPgFullSync({ manual: true });
  expect(result).toMatchObject({ pgMode: true });
  expect(store.error).toBeNull();
  expect(store.syncSession).toMatchObject({ phase: 'done', state: 'synced' });
  expect(store.syncFamilyProgress.every((step) => step.status === 'done')).toBe(true);
  expect(store.requestTowerSyncFamily.mock.calls.map(([family]) => family)).not.toContain('wapp-publishing-grants');
  expect(net.fetch).not.toHaveBeenCalled();
  expect(store.wappPublishingUnavailable).toBe('encrypted');
});

it('the awaited Settings-bootstrap refresh resolves quietly for an encrypted admin', async () => {
  await expect(store.refreshWappPublishingGrants()).resolves.toEqual([]);
  expect(net.fetch).not.toHaveBeenCalled();
});
