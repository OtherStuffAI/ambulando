import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';

const net = { identity: null, created: [] };

vi.mock('../src/auth/nostr.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getE1IdentityProvider: async () => net.identity,
}));

vi.mock('../src/api.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createTowerPgEncryptedWorkspace: vi.fn(async (body) => {
    net.created.push(body);
    return {
      accepted_policy_event_id: body.policy_event.id,
      descriptor: { identity: { workspace_id: body.workspace_id }, capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active', policy_generation: 1 } },
    };
  }),
}));

vi.mock('../src/backend-mode.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isTowerPgBackendMode: () => true,
}));

const { e1WorkspaceManagerMixin } = await import('../src/e1/e1-workspace-manager.js');
const { connectSettingsManagerMixin } = await import('../src/connect-settings-manager.js');
const { getE1KeyStore } = await import('../src/e1/gate.js');
const { makeCustodyStore } = await import('./helpers/e1-custody.js');
const { encodeE1InviteToken } = await import('../src/e1/governance.js');

function identityFor(secret) {
  const pubkeyHex = getPublicKey(secret);
  return {
    pubkeyHex,
    signEvent: async (template) => finalizeEvent({ ...template }, secret),
    nip44Encrypt: async (peer, plaintext) => nip44.encrypt(plaintext, nip44.getConversationKey(secret, peer)),
    nip44Decrypt: async (peer, ciphertext) => nip44.decrypt(ciphertext, nip44.getConversationKey(secret, peer)),
  };
}

function makeStore(overrides = {}) {
  const store = {};
  for (const mixin of [connectSettingsManagerMixin, e1WorkspaceManagerMixin]) Object.defineProperties(store, Object.getOwnPropertyDescriptors(mixin));
  return Object.assign(store, overrides);
}

beforeEach(() => {
  vi.stubEnv('VITE_E1_PILOT', '1');
  net.identity = identityFor(generateSecretKey());
  net.created = [];
  // Route the shared custody singleton to an isolated device store.
  Object.assign(getE1KeyStore(), makeCustodyStore());
});

describe('existing-app encrypted workspace UI', () => {
  it('creates a new encrypted workspace from the Connect form with neutral names and opens it', async () => {
    const opened = [];
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      connectHostUrl: 'https://tower.example',
      connectCreateEncrypted: true,
      connectNewWorkspaceName: 'Secret plans',
      connectNewWorkspaceDescription: 'Do not leak',
      connectWithPgDescriptor: vi.fn(async (descriptor) => { opened.push(JSON.parse(descriptor)); return { workspaceId: JSON.parse(descriptor).identity.workspace_id }; }),
      currentWorkspace: null,
    });
    expect(store.e1PilotEnabled).toBe(true);
    await store.connectCreateEncryptedWorkspace();
    expect(store.connectWorkspacesError).toBeFalsy();
    expect(net.created).toHaveLength(1);
    const body = net.created[0];
    expect(JSON.stringify(body)).not.toMatch(/Secret plans|Do not leak/);
    expect(body).toMatchObject({ description: null, initial_scope_name: 'Scope 1', initial_channel_name: 'general' });
    expect(opened[0]).toMatchObject({ tower_base_url: 'https://tower.example', e1: { mode: 'encrypted_active' } });
    const status = await getE1KeyStore().status(body.workspace_id);
    expect(status).toMatchObject({ state: 'unlocked', policy_generation: '1', pending_candidate_id: null });
  });

  it('the PG Connect wizard creates an encrypted workspace directly from step 2, and is unchanged when unticked', async () => {
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      connectHostUrl: 'https://tower.example',
      connectPgOnboardingStep: 2,
      connectCreateEncrypted: true,
      connectNewWorkspaceName: '',
      connectWithPgDescriptor: vi.fn(async () => ({})),
    });
    expect(store.connectPgCanContinue()).toBe(true);
    await store.connectPgNext();
    expect(net.created).toHaveLength(1);
    expect(store.connectPgOnboardingStep).toBe(2);
    const plain = makeStore({ connectPgOnboardingStep: 2, connectCreateEncrypted: false, connectNewWorkspaceName: '' });
    expect(plain.connectPgCanContinue()).toBe(false);
    plain.connectNewWorkspaceName = 'Team';
    plain.connectPgNext();
    expect(plain.connectPgOnboardingStep).toBe(3);
    expect(net.created).toHaveLength(1);
  });

  it('the existing Connect create form routes to the encrypted path only when the pilot choice is ticked', async () => {
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      connectHostUrl: 'https://tower.example',
      connectCreateEncrypted: true,
      connectNewWorkspaceName: '',
      connectWithPgDescriptor: vi.fn(async () => ({})),
    });
    await store.connectCreateWorkspace();
    expect(net.created).toHaveLength(1);
    expect(store.connectWithPgDescriptor).toHaveBeenCalledTimes(1);
  });

  it('retries an unconfirmed genesis with the same workspace id and frozen bytes', async () => {
    const api = await import('../src/api.js');
    api.createTowerPgEncryptedWorkspace.mockImplementationOnce(async (body) => { net.created.push(body); throw Object.assign(new Error('timeout'), { status: 504 }); });
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      connectHostUrl: 'https://tower.example',
      connectWithPgDescriptor: vi.fn(async () => ({})),
    });
    await store.connectCreateEncryptedWorkspace();
    expect(store.connectWorkspacesError).toMatch(/kept on this device/);
    expect(store.e1PendingGenesisWorkspaceId).toBe(net.created[0].workspace_id);
    await store.connectCreateEncryptedWorkspace();
    expect(net.created).toHaveLength(2);
    expect(JSON.stringify(net.created[1])).toBe(JSON.stringify(net.created[0]));
    expect(store.e1PendingGenesisWorkspaceId).toBe('');
    expect(store.connectWithPgDescriptor).toHaveBeenCalledTimes(1);
  });

  it('refuses when the signer is not the signed-in account', async () => {
    const store = makeStore({
      session: { npub: nip19.npubEncode(getPublicKey(generateSecretKey())) },
      connectHostUrl: 'https://tower.example',
      connectWithPgDescriptor: vi.fn(),
    });
    await store.connectCreateEncryptedWorkspace();
    expect(store.connectWorkspacesError).toMatch(/not the signed-in account/);
    expect(net.created).toHaveLength(0);
    expect(store.connectWithPgDescriptor).not.toHaveBeenCalled();
  });

  it('captures an invite fragment once and removes it from the address bar', () => {
    const token = {
      tower_base_url: 'https://tower.example', workspace_id: crypto.randomUUID(), inviter_pubkey: 'a'.repeat(64), anchor_event_id: 'b'.repeat(64),
      epoch_manifest_digest: 'c'.repeat(64), key_commitment: 'R'.repeat(42) + 'Q', invite_secret_b64url: 'V'.repeat(42) + 'U',
    };
    const replaceState = vi.fn();
    vi.stubGlobal('location', { hash: `#e1-invite=${encodeE1InviteToken(token)}`, pathname: '/app', search: '?x=1' });
    vi.stubGlobal('history', { replaceState });
    const store = makeStore();
    expect(store.captureE1InviteFromLocation()).toEqual(token);
    expect(store.e1JoinState).toBe('ready');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/app?x=1');
    vi.stubGlobal('location', { hash: '#e1-invite=not-a-token', pathname: '/app', search: '' });
    expect(store.captureE1InviteFromLocation()).toBeNull();
    expect(store.e1JoinState).toBe('invalid');
    vi.unstubAllGlobals();
  });

  it('names unsupported actions clearly only in encrypted workspaces', () => {
    const store = makeStore();
    expect(store.e1ActionUnavailable('comment')).toBe('');
    store.e1CurrentState = 'encrypted';
    expect(store.e1ActionUnavailable('comment')).toBe('Comments are not available in encrypted workspaces yet.');
    expect(store.e1ActionUnavailable('audio')).toBe('Voice notes are not available in encrypted workspaces yet.');
    expect(store.e1ActionUnavailable('message')).toBe('');
  });
});

describe('stable harness hooks (ENC12 selector contract S1-S12)', () => {
  it('index.html exposes every agreed test id on the normal UI', async () => {
    const { readFileSync } = await import('node:fs');
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of [
      'connect-create-encrypted', 'e1-join-banner', 'e1-accept-invite', 'e1-check-access', 'e1-access-card', 'e1-status', 'e1-sync',
      'e1-unlock', 'e1-lock', 'e1-rotate', 'e1-retry', 'e1-invite-form', 'e1-invite-npub', 'e1-invite-submit', 'e1-invite-link',
      'e1-refresh-pending', 'e1-pending-item', 'e1-share-history', 'e1-confirm-access', 'e1-backup-passphrase', 'e1-backup-text',
      'e1-export-backup', 'e1-restore-text', 'e1-restore-backup', 'e1-unsupported', 'e1-pending-change', 'e1-composer-locked',
      'e1-stale-instruction', 'e1-ask-again', 'e1-verify-failed', 'member-remove', 'global-search-input',
    ]) {
      expect(html, id).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain(':data-workspace-id=');
    expect(html).toContain(':data-recipient-npub=');
    expect(html).toContain(':data-member-npub="member.npub"');
    expect((html.match(/x-bind="\$store\.chat\.e1RowAttrs\(/g) || []).length).toBeGreaterThanOrEqual(6);
  });

  it('row hooks expose only verified authorship and a coarse state', () => {
    const store = makeStore();
    expect(store.e1RowAttrs({ record_id: 'r1', sender_npub: 'npub1x' })).toEqual({ 'data-record-id': 'r1' });
    expect(store.e1RowAttrs({ record_id: 'r2', e1_state: 'decrypted', e1_author_npub: 'npub1a', pg_created_by_actor_npub: 'npub1c', e1_revision: { operation: 'update' } }))
      .toEqual({ 'data-record-id': 'r2', 'data-e1-state': 'verified', 'data-author-npub': 'npub1a', 'data-creator-npub': 'npub1c', 'data-creator-verified': 'false' });
    expect(store.e1RowAttrs({ record_id: 'r3', e1_state: 'verify_failed', sender_npub: 'npub1forged', pg_created_by_actor_npub: 'npub1forged' }))
      .toEqual({ 'data-record-id': 'r3', 'data-e1-state': 'unverifiable', 'data-author-npub': '', 'data-creator-npub': '', 'data-creator-verified': 'false' });
    expect(store.e1RowAttrs({ record_id: 'r4', e1_state: 'locked' })['data-e1-state']).toBe('locked');
  });

  it('composers lock in an encrypted workspace until the current key is held', () => {
    const store = makeStore();
    expect(store.e1ComposerLocked).toBe(false);
    store.e1CurrentState = 'encrypted';
    store.e1CurrentStatus = { state: 'missing_key' };
    expect(store.e1ComposerLocked).toBe(true);
    store.e1CurrentStatus = { state: 'unlocked' };
    expect(store.e1ComposerLocked).toBe(false);
  });
});
