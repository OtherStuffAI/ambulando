import { beforeEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';
import { makeCustodyStore } from './helpers/e1-custody.js';
import { assertE1RequestAllowed, configureE1RequestGate, resetE1RequestGateForTests } from '../src/e1/request-gate.js';
import { acceptE1Invite, confirmE1Access, createE1Invite, createEncryptedWorkspace, rotateE1WorkspaceKey } from '../src/e1/governance.js';
import { parseRecipientProofEvent, verifyKeyGrantOuterEvent } from '../src/e1/sdk.js';

const BASE = 'https://tower.example';
const PG = `${BASE}/api/v4/flightdeck-pg`;
const ADVERTISED = { capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], pgDescriptor: { e1: { mode: 'encrypted_active' } } };

function identityFor(secret) {
  const pubkeyHex = getPublicKey(secret);
  return {
    pubkeyHex,
    npub: nip19.npubEncode(pubkeyHex),
    signEvent: async (template) => finalizeEvent({ ...template }, secret),
    nip44Encrypt: async (peer, plaintext) => nip44.encrypt(plaintext, nip44.getConversationKey(secret, peer)),
    nip44Decrypt: async (peer, ciphertext) => nip44.decrypt(ciphertext, nip44.getConversationKey(secret, peer)),
  };
}

const gate = (path, body, npub, method = 'POST') => assertE1RequestAllowed({ url: `${PG}${path}`, method, body, sessionNpub: npub });

/**
 * Minimal governance server that runs every body through the real request
 * gate as the signed-in caller before accepting it.
 */
function gatedTower() {
  const state = { policies: [], epochs: [], members: new Set(), revision: 1, anchors: [], proofs: [], grants: [] };
  const bodies = [];
  const snapshot = () => ({
    mode: 'encrypted_active', policy_generation: state.policies.length, policy_event_id: state.policies.at(-1)?.id,
    membership_revision: state.revision, current_member_pubkeys: [...state.members].sort(), epochs: [...state.epochs], policies: [...state.policies],
  });
  return {
    bodies,
    state,
    createWorkspace: (npub) => async (body) => {
      await assertE1RequestAllowed({ url: `${PG}/workspaces/encrypted`, method: 'POST', body, sessionNpub: npub });
      bodies.push(['genesis', body]);
      state.policies.push(body.policy_event);
      state.epochs.push(body.epoch_event);
      state.members.add(body.policy_event.pubkey);
      return { accepted_policy_event_id: body.policy_event.id };
    },
    transportFor: (identity, workspaceId) => ({
      getState: async () => snapshot(),
      submitPolicy: async (_id, body) => {
        await gate(`/workspaces/${workspaceId}/encryption/policy`, body, identity.npub);
        bodies.push(['policy', body]);
        state.policies.push(body.policy_event);
        if (body.epoch_event) state.epochs.push(body.epoch_event);
        return { accepted_policy_event_id: body.policy_event.id };
      },
      submitInviteAnchor: async (_id, body) => {
        await gate(`/workspaces/${workspaceId}/encryption/invite-anchors`, body, identity.npub);
        bodies.push(['anchor', body]);
        state.anchors.push(body.anchor_event);
        return {};
      },
      getInviteAnchor: async (_id, anchorId) => state.anchors.find((event) => event.id === anchorId),
      submitRecipientProof: async (_id, body) => {
        await gate(`/workspaces/${workspaceId}/encryption/recipient-proofs`, body, identity.npub);
        bodies.push(['proof', body]);
        state.proofs.push(body.proof_event);
        return {};
      },
      listRecipientProofs: async (_id, invitationUuid) => state.proofs.filter((event) => parseRecipientProofEvent(event).invitation_uuid === invitationUuid),
      submitGrant: async (_id, body) => {
        await gate(`/workspaces/${workspaceId}/encryption/grants`, body, identity.npub);
        bodies.push(['grant', body]);
        state.grants.push(body.grant_event);
        return {};
      },
      listGrantsForRecipient: async () => state.grants.filter((event) => verifyKeyGrantOuterEvent(event).recipient_pubkey === identity.pubkeyHex),
    }),
  };
}

describe('request gate: E1 governance and greenfield genesis', () => {
  let alice;
  let bob;
  let workspaceId;
  let tower;
  let bodies;

  beforeEach(async () => {
    resetE1RequestGateForTests();
    alice = identityFor(generateSecretKey());
    bob = identityFor(generateSecretKey());
    workspaceId = crypto.randomUUID();
    configureE1RequestGate({ activeContext: () => null, contextFor: (id) => ({ workspaceId: id, sessionNpub: '', workspace: ADVERTISED }) });
    tower = gatedTower();
    const aliceCustody = makeCustodyStore();
    await aliceCustody.unlock(alice.pubkeyHex);
    const bobCustody = makeCustodyStore();
    await bobCustody.unlock(bob.pubkeyHex);
    await createEncryptedWorkspace({ custody: aliceCustody, identity: alice, createWorkspace: tower.createWorkspace(alice.npub), workspaceId });
    tower.state.members.add(bob.pubkeyHex);
    tower.state.revision += 1;
    const aliceTransport = tower.transportFor(alice, workspaceId);
    const { token, invitationUuid } = await createE1Invite({ custody: aliceCustody, transport: aliceTransport, identity: alice, workspaceId, recipientPubkey: bob.pubkeyHex });
    await acceptE1Invite({ custody: bobCustody, transport: tower.transportFor(bob, workspaceId), identity: bob, token });
    await confirmE1Access({ custody: aliceCustody, transport: aliceTransport, identity: alice, workspaceId, invitationUuid, confirmedRecipientPubkey: bob.pubkeyHex });
    await rotateE1WorkspaceKey({ custody: aliceCustody, transport: aliceTransport, identity: alice, workspaceId });
    bodies = Object.fromEntries(tower.bodies.map(([kind, body]) => [kind, body]));
  });

  it('real governance bodies from the app flows pass the gate as their author', () => {
    expect(Object.keys(bodies).sort()).toEqual(['anchor', 'genesis', 'grant', 'policy', 'proof']);
  });

  it('refuses governance bodies sent by anyone other than the signing issuer', async () => {
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, bodies.policy, bob.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/invite-anchors`, bodies.anchor, bob.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/recipient-proofs`, bodies.proof, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/grants`, bodies.grant, bob.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('refuses a policy without an epoch event (fence shape) sent by a non-issuer', async () => {
    const fenceShaped = { expected_policy_generation: bodies.policy.expected_policy_generation, policy_event: bodies.policy.policy_event };
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, fenceShaped, alice.npub)).resolves.toBeUndefined();
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, fenceShaped, bob.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('refuses governance bodies bound to another workspace or carrying any extra field', async () => {
    const other = crypto.randomUUID();
    await expect(gate(`/workspaces/${other}/encryption/policy`, bodies.policy, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    for (const [path, body] of [
      ['policy', { ...bodies.policy, note: 'hello' }],
      ['invite-anchors', { ...bodies.anchor, label: 'Bob from accounting' }],
      ['recipient-proofs', { ...bodies.proof, display_name: 'Bob' }],
      ['grants', { ...bodies.grant, message: 'welcome' }],
      ['policy', { ...bodies.policy, expected_policy_generation: '1' }],
      ['grants', { grant_event: bodies.grant.grant_event }],
    ]) {
      await expect(gate(`/workspaces/${workspaceId}/encryption/${path}`, body, path === 'recipient-proofs' ? bob.npub : alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    }
    const tampered = { ...bodies.policy, policy_event: { ...bodies.policy.policy_event, content: bodies.policy.policy_event.content.replace('encrypted_active', 'encrypted_paused') } };
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, tampered, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    const swappedEpoch = { ...bodies.policy, epoch_event: bodies.genesis.epoch_event };
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, swappedEpoch, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('refuses governance events carrying extra keys', async () => {
    const withExtra = (event) => ({ ...event, label: 'Bob from accounting' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/grants`, { ...bodies.grant, grant_event: withExtra(bodies.grant.grant_event) }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/invite-anchors`, { anchor_event: withExtra(bodies.anchor.anchor_event) }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/recipient-proofs`, { proof_event: withExtra(bodies.proof.proof_event) }, bob.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/encryption/policy`, { ...bodies.policy, epoch_event: withExtra(bodies.policy.epoch_event) }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(assertE1RequestAllowed({ url: `${PG}/workspaces/encrypted`, method: 'POST', body: { ...bodies.genesis, policy_event: withExtra(bodies.genesis.policy_event) }, sessionNpub: alice.npub })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('genesis requires neutral names, no description and no service/app npubs', async () => {
    const genesis = (patch) => assertE1RequestAllowed({ url: `${PG}/workspaces/encrypted`, method: 'POST', body: { ...bodies.genesis, ...patch }, sessionNpub: alice.npub });
    await expect(genesis({})).resolves.toBeUndefined();
    for (const patch of [
      { name: 'Acme secret project' },
      { description: 'Our plans' },
      { initial_scope_name: 'Payroll' },
      { initial_channel_name: 'board-only' },
      { app_npub: alice.npub },
      { workspace_service_npub: alice.npub },
    ]) {
      await expect(genesis(patch)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    }
    // Only the policy issuer may create it, and only as generation 1.
    await expect(assertE1RequestAllowed({ url: `${PG}/workspaces/encrypted`, method: 'POST', body: bodies.genesis, sessionNpub: bob.npub })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(genesis({ policy_event: bodies.policy.policy_event, epoch_event: bodies.policy.epoch_event })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('membership administration in an encrypted workspace carries no profile text', async () => {
    await expect(gate(`/workspaces/${workspaceId}/members`, { member_npub: bob.npub, kind: 'human', role: 'member' }, alice.npub)).resolves.toBeUndefined();
    await expect(gate(`/workspaces/${workspaceId}/members`, { member_npub: bob.npub, display_name: 'Bob' }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    await expect(gate(`/workspaces/${workspaceId}/members`, { member_npub: bob.npub, role: 'admin' }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    const actor = crypto.randomUUID();
    await expect(gate(`/workspaces/${workspaceId}/members/${actor}/removal-preview`, {}, alice.npub)).resolves.toBeUndefined();
    await expect(gate(`/workspaces/${workspaceId}/members/${actor}/remove`, { confirmation_token: crypto.randomUUID(), confirm_npub: bob.npub }, alice.npub)).resolves.toBeUndefined();
    await expect(gate(`/workspaces/${workspaceId}/members/${actor}/remove`, { confirmation_token: crypto.randomUUID(), confirm_npub: bob.npub, reason: 'left' }, alice.npub)).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });
});
