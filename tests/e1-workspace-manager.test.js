import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';

const net = { identity: null, created: [] };

vi.mock('../src/auth/nostr.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getE1IdentityProvider: async () => net.identity,
}));

vi.mock('../src/api.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTowerPgE1State: vi.fn(async () => ({ policies: net.created.slice(0, 1).map((body) => body.policy_event) })),
  getTowerPgWorkspaceDescriptor: vi.fn(async (workspaceId) => ({ identity: { workspace_id: workspaceId }, capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active' } })),
  createTowerPgEncryptedWorkspace: vi.fn(async (body) => {
    net.created.push(body);
    return {
      accepted_policy_event_id: body.policy_event.id,
      descriptor: { identity: { workspace_id: body.workspace_id }, capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active', policy_generation: 1 } },
    };
  }),
}));

const invites = vi.hoisted(() => ({ members: [], anchors: [] }));
vi.mock('../src/tower-command-intents.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createTowerPgWorkspaceMember: vi.fn(async (_store, workspaceId, body) => { invites.members.push({ workspaceId, body }); return {}; }),
}));
const governanceOverrides = vi.hoisted(() => ({ rotate: null }));
vi.mock('../src/e1/governance.js', async (importOriginal) => ({
  ...(await importOriginal()),
  rotateE1WorkspaceKey: vi.fn(async (input) => (governanceOverrides.rotate ? governanceOverrides.rotate(input) : (await importOriginal()).rotateE1WorkspaceKey(input))),
  createE1Invite: vi.fn(async (input) => { invites.anchors.push(input); return { invitationUuid: 'i-1', token: { workspace_id: input.workspaceId, inviter_pubkey: 'a'.repeat(64), anchor_event_id: 'b'.repeat(64), epoch_manifest_digest: 'c'.repeat(64), key_commitment: 'R'.repeat(42) + 'Q', invite_secret_b64url: 'V'.repeat(42) + 'U', tower_base_url: '' } }; }),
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

  it('a genesis 409 race is reconciled from server state and the workspace still opens', async () => {
    const api = await import('../src/api.js');
    api.createTowerPgEncryptedWorkspace.mockImplementationOnce(async (body) => { net.created.push(body); throw Object.assign(new Error('conflict'), { status: 409, code: 'record_id_conflict' }); });
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      connectHostUrl: 'https://tower.example',
      connectWithPgDescriptor: vi.fn(async () => ({})),
    });
    await store.connectCreateEncryptedWorkspace();
    expect(store.connectWorkspacesError).toBeFalsy();
    expect(api.getTowerPgWorkspaceDescriptor).toHaveBeenCalledWith(net.created[0].workspace_id, expect.any(Object));
    expect(store.connectWithPgDescriptor).toHaveBeenCalledTimes(1);
    expect(await getE1KeyStore().status(net.created[0].workspace_id)).toMatchObject({ state: 'unlocked', pending_candidate_id: null });
  });

  it('rotation is two steps: the first click only previews', async () => {
    const store = makeStore();
    store.previewE1KeyRotation = vi.fn(async () => { store.e1RotationPreview = { recipients: [], unverifiedMembers: [] }; });
    await store.rotateE1Key();
    expect(store.previewE1KeyRotation).toHaveBeenCalledTimes(1);
    store.cancelE1KeyRotation();
    expect(store.e1RotationPreview).toBeNull();
  });

  it("after a rotation, an undelivered grant to this account's other devices is not reported as another member", async () => {
    const store = makeStore({ session: { npub: nip19.npubEncode(net.identity.pubkeyHex) }, e1RotationPreview: { recipients: [], unverifiedMembers: [] } });
    store.refreshE1WorkspaceStatus = vi.fn(async () => null);
    const other = getPublicKey(generateSecretKey());
    try {
      governanceOverrides.rotate = async () => ({ status: {}, unshared: [{ recipientPubkey: net.identity.pubkeyHex, code: null }], unverifiedMembers: [] });
      await store.rotateE1Key();
      expect(store.e1PanelNotice).toMatch(/^Key rotated\. /);
      expect(store.e1PanelNotice).toContain('Your other devices have not received the new key yet.');
      expect(store.e1PanelNotice).not.toContain('member(s) have not received');
      store.e1RotationPreview = { recipients: [], unverifiedMembers: [] };
      governanceOverrides.rotate = async () => ({ status: {}, unshared: [{ recipientPubkey: other, code: null }, { recipientPubkey: net.identity.pubkeyHex, code: null }], unverifiedMembers: [] });
      await store.rotateE1Key();
      expect(store.e1PanelNotice).toContain('1 member(s) have not received the new key yet.');
      expect(store.e1PanelNotice).toContain('Your other devices have not received the new key yet.');
      store.e1RotationPreview = { recipients: [], unverifiedMembers: [] };
      governanceOverrides.rotate = async () => ({ status: {}, unshared: [], unverifiedMembers: [] });
      await store.rotateE1Key();
      expect(store.e1PanelNotice).toBe('Key rotated. New items use the new key; people who were removed cannot read them.');
    } finally {
      governanceOverrides.rotate = null;
    }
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

describe('explicit person or agent invitation (existing member kind)', () => {
  const botNpub = nip19.npubEncode('b'.repeat(64));
  function inviteStore(members = []) {
    const store = makeStore({
      session: { npub: nip19.npubEncode(net.identity.pubkeyHex) },
      currentWorkspace: { workspaceId: crypto.randomUUID(), directHttpsUrl: 'https://tower.example' },
      pgWorkspaceMembers: members,
      refreshTowerPgWorkspaceMembers: vi.fn(async () => {}),
    });
    store.e1Custody = async () => ({});
    store.e1Identity = async () => net.identity;
    return store;
  }
  beforeEach(() => { invites.members.length = 0; invites.anchors.length = 0; });

  it('adds a new bot as kind agent only when Agent is chosen, then refreshes members for mentions', async () => {
    const store = inviteStore();
    store.e1InviteNpub = botNpub;
    store.e1InviteKind = 'agent';
    await store.e1InviteMember();
    expect(store.e1PanelError).toBe('');
    expect(invites.members).toEqual([{ workspaceId: store.currentWorkspace.workspaceId, body: { member_npub: botNpub, role: 'member', kind: 'agent' } }]);
    expect(store.refreshTowerPgWorkspaceMembers).toHaveBeenCalledWith({ reason: 'mutation', force: true });
    expect(invites.anchors[0].recipientPubkey).toBe('b'.repeat(64));
    expect(store.e1InviteKind).toBe('human');
  });

  it('defaults to a person and never guesses agent from the npub', async () => {
    const store = inviteStore();
    store.e1InviteNpub = botNpub;
    await store.e1InviteMember();
    expect(invites.members[0].body.kind).toBe('human');
  });

  it('refuses a kind that contradicts the existing member instead of silently misclassifying', async () => {
    const store = inviteStore([{ npub: botNpub, kind: 'human' }]);
    store.e1InviteNpub = botNpub;
    store.e1InviteKind = 'agent';
    await store.e1InviteMember();
    expect(store.e1PanelError).toMatch(/already a member as a person/);
    expect(invites.members).toHaveLength(0);
    expect(invites.anchors).toHaveLength(0);
    const agentMember = inviteStore([{ npub: botNpub, kind: 'agent' }]);
    agentMember.e1InviteNpub = botNpub;
    agentMember.e1InviteKind = 'agent';
    await agentMember.e1InviteMember();
    expect(invites.members).toHaveLength(0);
    expect(invites.anchors).toHaveLength(1);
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
      'e1-stale-instruction', 'e1-ask-again', 'e1-withheld-instruction', 'e1-withheld-ask-again', 'e1-verify-failed', 'member-remove', 'global-search-input',
      'e1-rotation-preview', 'e1-rotation-recipients', 'e1-rotation-unverified', 'e1-rotate-confirm', 'e1-retry-sharing',
      'e1-reshare', 'e1-reshare-item', 'e1-share-current-key', 'settings-tab-encryption', 'settings-encryption',
      'command-palette-open', 'task-description-edit', 'doc-title-input', 'new-doc-button', 'new-doc-submit',
      'e1-invite-kind-person', 'e1-invite-kind-agent',
      'manage-workspace-open', 'task-description-input', 'task-save', 'new-doc-title-input', 'doc-edit-toggle', 'doc-body-input', 'e1-notice',
    ]) {
      expect(html, id).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain(':data-workspace-id=');
    expect(html).toContain(':data-recipient-npub=');
    expect(html).toContain(':data-member-npub="member.npub"');
    // Reactive projection (object x-bind is evaluated once by Alpine); see e1-row-markers-alpine.test.js.
    expect((html.match(/x-effect="\$store\.chat\.syncE1RowAttrs\(\$el, /g) || []).length).toBe(7);
    expect(html).not.toMatch(/x-bind="\$store\.chat\.e1RowAttrs\(/);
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

  it('the Encryption settings tab is reachable for non-admin members of an encrypted workspace only', async () => {
    const { workspaceManagerMixin } = await import('../src/workspace-manager.js');
    const store = makeStore();
    Object.defineProperties(store, { normalizeSettingsTab: Object.getOwnPropertyDescriptor(workspaceManagerMixin, 'normalizeSettingsTab') });
    Object.assign(store, { canAdminWorkspace: false, canAccessScopeSettings: false, workspaceAdvancedOptionsEnabled: false, settingsTab: 'encryption' });
    store.normalizeSettingsTab();
    expect(store.settingsTab).toBe('connection');
    store.e1CurrentState = 'encrypted';
    store.settingsTab = 'encryption';
    store.normalizeSettingsTab();
    expect(store.settingsTab).toBe('encryption');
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

describe('fresh device: a keyless encrypted workspace chosen from the access gate', () => {
  it('resolves encrypted and locked, reaches Settings > Encryption, refuses writes and keeps reads; holding the key unlocks it', async () => {
    const { workspaceManagerMixin } = await import('../src/workspace-manager.js');
    const { normalizeWorkspaceEntry } = await import('../src/workspaces.js');
    const { resolveE1WriteMode } = await import('../src/e1/runtime.js');
    const { assertE1RequestAllowed, wireE1RequestGateToStore } = await import('../src/e1/request-gate.js');
    const { makeCustodyWithWorkspace } = await import('./helpers/e1-custody.js');
    const sessionNpub = nip19.npubEncode(net.identity.pubkeyHex);
    const workspaceId = '6a1f2b3c-4d5e-4f60-8a1b-2c3d4e5f6a7b';
    // Shaped exactly as loadRemoteWorkspaces maps a Tower list summary (capabilities plus the e1 block).
    const workspace = normalizeWorkspaceEntry({
      identity: { tower_service_npub: nip19.npubEncode('51'.repeat(32)), workspace_service_npub: nip19.npubEncode('52'.repeat(32)), workspace_owner_npub: nip19.npubEncode('53'.repeat(32)), workspace_id: workspaceId },
      e1: { mode: 'encrypted_active', policy_generation: 1 },
      directHttpsUrl: 'https://tower.example',
      towerServiceNpub: nip19.npubEncode('51'.repeat(32)),
      workspaceServiceNpub: nip19.npubEncode('52'.repeat(32)),
      workspaceOwnerNpub: nip19.npubEncode('53'.repeat(32)),
      workspaceId,
      appNpub: nip19.npubEncode('54'.repeat(32)),
      pgSessionNpub: sessionNpub,
      name: 'ws-6a1f2b3c4d5e',
      capabilities: ['pg_workspace_sync', 'workspace_e1_v1'],
      pgBackendMode: true,
    });
    const store = makeStore({ session: { npub: sessionNpub }, currentWorkspace: workspace, knownWorkspaces: [workspace], backendUrl: 'https://tower.example',
      canAdminWorkspace: false, canAccessScopeSettings: false, workspaceAdvancedOptionsEnabled: false, settingsTab: 'encryption' });
    Object.defineProperties(store, { normalizeSettingsTab: Object.getOwnPropertyDescriptor(workspaceManagerMixin, 'normalizeSettingsTab') });

    await store.refreshE1WorkspaceStatus();
    expect(store.e1CurrentState).toBe('encrypted');
    expect(store.e1CurrentStatus?.state).not.toBe('unlocked');
    expect(store.e1ComposerLocked).toBe(true);
    store.normalizeSettingsTab();
    expect(store.settingsTab).toBe('encryption');

    const context = { workspaceId, sessionNpub, workspace };
    const { E1Refusal } = await import('../src/e1/errors.js');
    await expect(resolveE1WriteMode(context)).rejects.toBeInstanceOf(E1Refusal);
    wireE1RequestGateToStore(store);
    const base = `https://tower.example/api/v4/flightdeck-pg/workspaces/${workspaceId}`;
    await expect(assertE1RequestAllowed({ url: `${base}/descriptor`, method: 'GET', sessionNpub })).resolves.toBeUndefined();
    await expect(assertE1RequestAllowed({ url: `${base}/channels/${crypto.randomUUID()}/messages`, method: 'POST', body: JSON.stringify({ body: 'plaintext' }), sessionNpub }))
      .rejects.toThrow(/encrypt/i);

    // Restoring or receiving the key on this device (simulated by the shared keyring genesis) unlocks the same workspace.
    Object.assign(getE1KeyStore(), await makeCustodyWithWorkspace(net.identity.pubkeyHex, workspaceId));
    await store.refreshE1WorkspaceStatus();
    expect(store.e1CurrentStatus?.state).toBe('unlocked');
    expect(store.e1ComposerLocked).toBe(false);
    await expect(resolveE1WriteMode(context)).resolves.toMatchObject({ encrypted: true });
  });
});
