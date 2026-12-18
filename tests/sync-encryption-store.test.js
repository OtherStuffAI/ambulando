import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE, BOB, MARKER, WS, configureViewer, makeWorkspaceState, stateFor } from './helpers/sync-enc-fixture.js';

const api = vi.hoisted(() => ({
  createTowerPgSyncEncryptionInvite: vi.fn(),
  getTowerPgSyncEncryptionProfiles: vi.fn(),
  putTowerPgSyncEncryptionProfile: vi.fn(),
  redeemTowerPgSyncEncryptionInvite: vi.fn(),
  revokeTowerPgSyncEncryptionInvite: vi.fn(),
  rotateTowerPgSyncEncryption: vi.fn(),
  shareTowerPgSyncEncryptionKeys: vi.fn(),
}));
vi.mock('../src/api.js', () => api);
vi.mock('../src/pg-workspace-context.js', () => ({
  resolveTowerPgWorkspaceContext: () => ({ workspaceId: WS, baseUrl: 'https://tower.example', appNpub: 'npub1app' }),
}));

import { syncEncryptionStoreMixin } from '../src/sync-encryption-store.js';
import { buildInviteFragment, randomInviteSecret } from '../src/crypto/sync-encryption.js';

const makeStore = (extra = {}) => {
  const store = {};
  Object.defineProperties(store, Object.getOwnPropertyDescriptors(syncEncryptionStoreMixin));
  Object.assign(store, { canAdminWorkspace: true, pgWorkspaceMembers: [], session: { npub: BOB.npub }, backendUrl: '', ...extra });
  store.syncEnc = { ...syncEncryptionStoreMixin.syncEnc };
  return store;
};

describe('sync encryption store actions', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { delete globalThis.window; });

  it('does nothing for a legacy workspace', async () => {
    configureViewer(ALICE, async () => null);
    const store = makeStore();
    await store.refreshSyncEncryption({ force: true });
    expect(store.syncEncEnabled).toBe(false);
    expect(store.syncEncCanManage).toBe(false);
    expect(await store.overlaySyncEncryptionDisplayNames([{ npub: ALICE.npub, display_name: 'Plain Name' }])).toEqual([{ npub: ALICE.npub, display_name: 'Plain Name' }]);
    expect(api.getTowerPgSyncEncryptionProfiles).not.toHaveBeenCalled();
  });

  it('shows who is waiting for the key and shares every retained epoch with them', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE, { members_missing_key: [BOB.npub] }));
    const store = makeStore({ pgWorkspaceMembers: [{ npub: ALICE.npub }, { npub: BOB.npub, kind: 'human' }] });
    await store.refreshSyncEncryption({ force: true });
    expect(store.syncEnc).toMatchObject({ enabled: true, epoch: 1, membersMissingKey: [BOB.npub], loaded: true });
    expect(store.syncEncMembersMissingKey.map((member) => member.npub)).toEqual([BOB.npub]);
    api.shareTowerPgSyncEncryptionKeys.mockResolvedValue([{ epoch: 1, stored: [BOB.npub] }]);
    expect(await store.shareSyncEncryptionKeys()).toBe(true);
    expect(api.shareTowerPgSyncEncryptionKeys).toHaveBeenCalledWith(WS, [BOB.npub], expect.objectContaining({ workspaceId: WS }));
    expect(store.syncEncNotice).toMatch(/Key shared/);
    api.shareTowerPgSyncEncryptionKeys.mockRejectedValue(Object.assign(new Error('boom'), { code: 'x' }));
    expect(await store.shareSyncEncryptionKeys([BOB.npub])).toBe(false);
    expect(store.syncEncError).toBe('boom');
  });

  it('rotates to exactly the current members and agents, and explains a refused rotation', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE, { rotation_required: true }));
    const members = [{ npub: ALICE.npub, kind: 'human' }, { npub: 'npub1agent', kind: 'agent' }];
    const store = makeStore({ pgWorkspaceMembers: members, refreshTowerPgWorkspaceMembers: vi.fn(async () => members) });
    await store.refreshSyncEncryption({ force: true });
    expect(store.syncEnc.rotationRequired).toBe(true);
    api.rotateTowerPgSyncEncryption.mockResolvedValue({});
    expect(await store.rotateSyncEncryption()).toBe(true);
    expect(api.rotateTowerPgSyncEncryption).toHaveBeenCalledWith(WS, [ALICE.npub, 'npub1agent'], expect.anything());
    api.rotateTowerPgSyncEncryption.mockRejectedValue(Object.assign(new Error('x'), { code: 'rotation_incomplete' }));
    expect(await store.rotateSyncEncryption()).toBe(false);
    expect(store.syncEncError).toMatch(/every current member and agent/);
  });

  it('surfaces a downgrade as an error and keeps the workspace treated as encrypted', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    let answer = stateFor(world, ALICE);
    configureViewer(ALICE, async () => answer);
    const store = makeStore();
    await store.refreshSyncEncryption({ force: true });
    answer = { enabled: false, epoch: null };
    await store.refreshSyncEncryption({ force: true });
    expect(store.syncEncEnabled).toBe(true);
    expect(store.syncEnc.pinned).toBe(true);
    expect(store.syncEncError).toMatch(/Nothing will be sent/);
  });

  it('creates a private invite link whose secret lives only in memory and the link', async () => {
    globalThis.window = { location: { origin: 'https://app.example', pathname: '/', search: '', hash: '' } };
    const secret = randomInviteSecret();
    const ids = { workspaceId: WS, inviteId: 'ffffffff-0000-4111-8222-333333333333' };
    api.createTowerPgSyncEncryptionInvite.mockResolvedValue({ ...ids, response: { expires_at: '2026-12-25T00:00:00Z' }, fragment: buildInviteFragment({ ...ids, secret, towerUrl: 'https://tower.example' }) });
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    const store = makeStore();
    const invite = await store.createSyncEncryptionInvite();
    expect(invite.link.startsWith('https://app.example/#nssync-invite=')).toBe(true);
    expect(JSON.stringify(localStorage)).not.toContain('nssync');
    api.revokeTowerPgSyncEncryptionInvite.mockResolvedValue({});
    await store.revokeSyncEncryptionInvite();
    expect(api.revokeTowerPgSyncEncryptionInvite).toHaveBeenCalledWith(WS, ids.inviteId, expect.anything());
    expect(store.syncEncInvite).toBeNull();
  });

  it('reads an invite fragment once, strips it from the address bar and redeems then connects', async () => {
    const secret = randomInviteSecret();
    const ids = { workspaceId: WS, inviteId: 'ffffffff-0000-4111-8222-333333333333' };
    const replaceState = vi.fn();
    globalThis.window = { location: { origin: 'https://app.example', pathname: '/app', search: '?x=1', hash: buildInviteFragment({ ...ids, secret, towerUrl: 'https://tower.example' }) }, history: { replaceState } };
    const connectSelectPgWorkspace = vi.fn(async () => ({}));
    const store = makeStore({ connectSelectPgWorkspace });
    expect(store.detectSyncEncryptionInviteLink()).toMatchObject({ ...ids, towerUrl: 'https://tower.example' });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/app?x=1'); // the secret is gone from the URL
    api.redeemTowerPgSyncEncryptionInvite.mockResolvedValue({ epochs: [1] });
    expect(await store.redeemPendingSyncEncryptionInvite()).toBe(true);
    expect(api.redeemTowerPgSyncEncryptionInvite).toHaveBeenCalledWith(expect.objectContaining({ ...ids, baseUrl: 'https://tower.example' }));
    expect(store.syncEncPendingInvite).toBeNull(); // spent secret dropped
    expect(connectSelectPgWorkspace).toHaveBeenCalledWith({ workspaceId: WS, directHttpsUrl: 'https://tower.example' });
  });

  it('keeps the invite for a retry on failure, requires sign-in and refuses an unknown host', async () => {
    const secret = randomInviteSecret();
    const ids = { workspaceId: WS, inviteId: 'ffffffff-0000-4111-8222-333333333333' };
    const store = makeStore({ session: null, syncEncPendingInvite: { ...ids, secret, towerUrl: '' } });
    expect(await store.redeemPendingSyncEncryptionInvite()).toBeNull();
    expect(store.syncEncRedeemError).toMatch(/Sign in/);
    store.session = { npub: BOB.npub };
    expect(await store.redeemPendingSyncEncryptionInvite()).toBeNull();
    expect(store.syncEncRedeemError).toMatch(/which server/);
    store.backendUrl = 'https://tower.example';
    api.redeemTowerPgSyncEncryptionInvite.mockRejectedValue(Object.assign(new Error('nope'), { code: 'invite_not_found' }));
    expect(await store.redeemPendingSyncEncryptionInvite()).toBeNull();
    expect(store.syncEncRedeemError).toMatch(/no longer valid/);
    expect(store.syncEncPendingInvite).not.toBeNull();
  });

  it('overlays encrypted display names on the directory and never shows the clear global name', async () => {
    const world = await makeWorkspaceState({ epochs: [1] });
    configureViewer(ALICE, async () => stateFor(world, ALICE));
    api.getTowerPgSyncEncryptionProfiles.mockResolvedValue([{ actor_id: 'a1', npub: ALICE.npub, display_name: `Alice ${MARKER}`, row_version: 2 }]);
    const store = makeStore();
    const out = await store.overlaySyncEncryptionDisplayNames([
      { npub: ALICE.npub, display_name: 'server value' }, { npub: BOB.npub, display_name: 'leaked global name' },
    ]);
    expect(out).toEqual([{ npub: ALICE.npub, display_name: `Alice ${MARKER}` }, { npub: BOB.npub, display_name: null }]);
    api.putTowerPgSyncEncryptionProfile.mockResolvedValue({ row_version: 3 });
    await store.saveSyncEncryptionProfile({ npub: ALICE.npub, actor_id: 'a1' }, 'New name');
    expect(api.putTowerPgSyncEncryptionProfile).toHaveBeenCalledWith(WS, 'a1', 'New name', expect.objectContaining({ rowVersion: 2 }));
    expect(store.syncEncProfiles[ALICE.npub]).toMatchObject({ display_name: 'New name', row_version: 3 });
  });
});
