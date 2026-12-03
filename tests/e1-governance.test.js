import { beforeEach, describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { makeCustodyStore } from './helpers/e1-custody.js';
import { createMemoryLocks } from '../src/e1/key-store.js';
import {
  acceptE1Invite,
  confirmE1Access,
  createE1Invite,
  createEncryptedWorkspace,
  decodeE1InviteToken,
  encodeE1InviteToken,
  inviteLinkFor,
  inviteTokenFromHash,
  listPendingE1Access,
  neutralWorkspaceName,
  countPendingE1RollGrants,
  previewE1Rotation,
  retryPendingE1Change,
  rotateE1WorkspaceKey,
  shareE1CurrentKey,
  syncE1WorkspaceAccess,
} from '../src/e1/governance.js';
import { openE1Record, sealE1Write } from '../src/e1/content.js';
import { E1_ROW_STATES } from '../src/e1/errors.js';
import {
  encodeBase64Url,
  parseEpochManifestEvent,
  parsePolicyManifestEvent,
  parseRecipientProofEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
} from '../src/e1/sdk.js';

const CANARY = 'CANARY-gov-91c2-never-server-visible';

function identityFor(secret) {
  const pubkeyHex = getPublicKey(secret);
  return {
    pubkeyHex,
    signEvent: async (template) => finalizeEvent({ ...template }, secret),
    nip44Encrypt: async (peer, plaintext) => nip44.encrypt(plaintext, nip44.getConversationKey(secret, peer)),
    nip44Decrypt: async (peer, ciphertext) => nip44.decrypt(ciphertext, nip44.getConversationKey(secret, peer)),
  };
}

function httpError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

/**
 * In-memory stand-in for the tested ENC-03 governance routes: atomic state,
 * exact-replay before CAS, membership and generation CAS, per-caller lists.
 * It never sees keys or plaintext; every request body is recorded for leak checks.
 */
function fakeTower() {
  const ws = new Map();
  const requests = [];
  const record = (route, body) => requests.push(JSON.stringify({ route, body }));
  const get = (id) => {
    const entry = ws.get(id);
    if (!entry) throw httpError(404, 'not_found');
    return entry;
  };
  const stateOf = (entry) => {
    const head = entry.policies.at(-1);
    const p = parsePolicyManifestEvent(head);
    return {
      mode: p.mode, policy_generation: Number(p.generation), active_epoch: Number(p.active_epoch), key_id: p.key_id,
      policy_event_id: head.id, policy_event: head, epoch_event: entry.epochs.at(-1),
      membership_revision: entry.membershipRevision, current_member_pubkeys: [...entry.members].sort(),
      epochs: [...entry.epochs], policies: [...entry.policies],
    };
  };
  const server = {
    requests,
    ws,
    failNext: null,
    createWorkspace: async (body) => {
      record('genesis', body);
      if (server.failNext) { const error = server.failNext; server.failNext = null; throw error; }
      const existing = ws.get(body.workspace_id);
      if (existing) {
        if (existing.policies[0].id === body.policy_event.id) return { workspace_id: body.workspace_id, accepted_policy_event_id: body.policy_event.id, created: false, replayed: true };
        throw httpError(409, 'record_id_conflict');
      }
      const p = parsePolicyManifestEvent(body.policy_event);
      ws.set(body.workspace_id, {
        policies: [body.policy_event], epochs: [body.epoch_event], members: new Set([p.issuer_pubkey]), membershipRevision: 1,
        anchors: [], proofs: [], grants: [],
      });
      return { workspace_id: body.workspace_id, accepted_policy_event_id: body.policy_event.id, created: true, replayed: false };
    },
    addMember(id, pubkey) {
      const entry = get(id);
      entry.members.add(pubkey);
      entry.membershipRevision += 1;
    },
    removeMember(id, pubkey) {
      const entry = get(id);
      entry.members.delete(pubkey);
      entry.membershipRevision += 1;
    },
    transportFor(callerPubkey) {
      return {
        getState: async (id) => {
          const entry = get(id);
          if (!entry.members.has(callerPubkey)) throw httpError(403, 'forbidden');
          return stateOf(entry);
        },
        submitPolicy: async (id, body) => {
          record('policy', body);
          const entry = get(id);
          if (server.failNext) { const error = server.failNext; server.failNext = null; throw error; }
          if (entry.policies.some((event) => event.id === body.policy_event.id)) return { accepted_policy_event_id: body.policy_event.id, replayed: true };
          const state = stateOf(entry);
          if (body.expected_policy_generation !== state.policy_generation || body.expected_membership_revision !== state.membership_revision) {
            throw httpError(409, 'authority_changed');
          }
          entry.policies.push(body.policy_event);
          if (body.epoch_event) entry.epochs.push(body.epoch_event);
          return { accepted_policy_event_id: body.policy_event.id, created: true };
        },
        submitInviteAnchor: async (id, body) => {
          record('anchor', body);
          get(id).anchors.push(body.anchor_event);
          return { anchor_event: body.anchor_event };
        },
        getInviteAnchor: async (id, anchorEventId) => {
          const anchor = get(id).anchors.find((event) => event.id === anchorEventId);
          if (!anchor) throw httpError(404, 'invite_anchor_not_found');
          return anchor;
        },
        submitRecipientProof: async (id, body) => {
          record('proof', body);
          const entry = get(id);
          if (!entry.members.has(callerPubkey)) throw httpError(403, 'not_member');
          entry.proofs.push(body.proof_event);
          return {};
        },
        listRecipientProofs: async (id, invitationUuid) => get(id).proofs.filter((event) => {
          const proof = parseRecipientProofEvent(event);
          return proof.inviter_pubkey === callerPubkey && proof.invitation_uuid === invitationUuid;
        }),
        submitGrant: async (id, body) => {
          record('grant', body);
          const entry = get(id);
          if (entry.grants.some((event) => event.id === body.grant_event.id)) return { replayed: true };
          if (body.expected_membership_revision !== entry.membershipRevision) throw httpError(409, 'authority_changed');
          const grant = verifyKeyGrantOuterEvent(body.grant_event);
          if (!entry.members.has(grant.recipient_pubkey)) throw httpError(403, 'recipient_not_workspace_member');
          entry.grants.push(body.grant_event);
          return { created: true };
        },
        listGrantsForRecipient: async (id) => {
          const entry = get(id);
          if (!entry.members.has(callerPubkey)) throw httpError(403, 'forbidden');
          // A hostile server may return anything; the client must verify every item.
          return entry.grants.filter((event) => {
            try {
              return verifyKeyGrantOuterEvent(event).recipient_pubkey === callerPubkey;
            } catch {
              return true;
            }
          });
        },
      };
    },
  };
  return server;
}

async function device(secret) {
  const identity = identityFor(secret);
  const custody = makeCustodyStore();
  await custody.unlock(identity.pubkeyHex);
  return { identity, custody };
}

async function seal(dev, workspaceId, body) {
  const signer = { pubkeyHex: dev.identity.pubkeyHex, signEvent: dev.identity.signEvent };
  return sealE1Write({
    family: 'message', workspaceId, recordUuid: crypto.randomUUID(), operation: 'create', channelUuid: crypto.randomUUID(),
    scopeUuid: crypto.randomUUID(), threadMode: 'none', payload: { body, mentions: [] }, keyring: dev.custody, signer,
  });
}

async function open(dev, sealed) {
  const h = sealed.header;
  return openE1Record({
    family: 'message',
    metadataE1: { m_event: sealed.mEvent, container_b64url: encodeBase64Url(sealed.containerBytes), content_digest: sealed.contentDigest },
    route: { workspaceId: h.workspace_uuid, recordId: h.record_uuid, channelId: h.channel_uuid, scopeId: h.scope_uuid, threadId: h.thread_uuid, threadMode: h.thread_mode },
    keyring: dev.custody,
  });
}

describe('encrypted workspace creation', () => {
  let tower;
  let alice;
  beforeEach(async () => {
    tower = fakeTower();
    alice = await device(generateSecretKey());
  });

  it('persists the protected candidate before the genesis POST, then commits on acceptance', async () => {
    const workspaceId = crypto.randomUUID();
    const createWorkspace = async (body) => {
      // The candidate is durable before any byte leaves: a fresh realm already sees it.
      expect((await alice.custody.status(workspaceId)).pending_candidate_id).toBe(body.policy_event.id);
      return tower.createWorkspace(body);
    };
    const { response } = await createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace, workspaceId });
    expect(response.created).toBe(true);
    expect(await alice.custody.status(workspaceId)).toMatchObject({ state: 'unlocked', policy_generation: '1', active_epoch: '1', pending_candidate_id: null });
    const [genesis] = tower.requests.map((entry) => JSON.parse(entry).body);
    expect(genesis).toMatchObject({ workspace_id: workspaceId, name: neutralWorkspaceName(workspaceId), description: null, initial_scope_name: 'Scope 1', initial_channel_name: 'general' });
    expect(Object.keys(genesis).sort()).toEqual(['description', 'epoch_event', 'initial_channel_name', 'initial_scope_name', 'name', 'policy_event', 'workspace_id']);
    expect(await alice.custody.expectsEncryption(alice.identity.pubkeyHex, workspaceId)).toBe(true);
  });

  it('keeps the candidate on an unconfirmed outcome and retries the exact frozen bytes', async () => {
    const workspaceId = crypto.randomUUID();
    tower.failNext = httpError(0, null);
    await expect(createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId }))
      .rejects.toMatchObject({ code: 'e1_outcome_unconfirmed', preserveDraft: true });
    const pending = (await alice.custody.status(workspaceId)).pending_candidate_id;
    expect(pending).toMatch(/^[0-9a-f]{64}$/);
    // A reload (fresh custody instance on the same device) still holds and retries it.
    const result = await retryPendingE1Change({ custody: alice.custody, transport: tower.transportFor(alice.identity.pubkeyHex), identity: alice.identity, workspaceId, createWorkspace: tower.createWorkspace });
    expect(result.state).toBe('committed');
    const genesisBodies = tower.requests.filter((entry) => JSON.parse(entry).route === 'genesis');
    expect(genesisBodies).toHaveLength(2);
    expect(genesisBodies[1]).toBe(genesisBodies[0]);
    expect(await alice.custody.status(workspaceId)).toMatchObject({ state: 'unlocked', pending_candidate_id: null });
  });

  it('a lost acceptance (accepted, then network error) commits on retry through exact replay', async () => {
    const workspaceId = crypto.randomUUID();
    const lossy = async (body) => {
      await tower.createWorkspace(body);
      throw httpError(503, null);
    };
    await expect(createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace: lossy, workspaceId })).rejects.toMatchObject({ code: 'e1_outcome_unconfirmed' });
    await retryPendingE1Change({ custody: alice.custody, transport: tower.transportFor(alice.identity.pubkeyHex), identity: alice.identity, workspaceId, createWorkspace: tower.createWorkspace });
    expect(await alice.custody.status(workspaceId)).toMatchObject({ state: 'unlocked', policy_generation: '1' });
  });

  it('discards the candidate only on a definitive fresh rejection', async () => {
    const workspaceId = crypto.randomUUID();
    tower.failNext = httpError(422, 'plaintext_write_rejected');
    await expect(createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId }))
      .rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    expect((await alice.custody.status(workspaceId)).pending_candidate_id ?? null).toBeNull();
    // The expectation stays: this workspace id never resolves as plaintext on this device.
    expect(await alice.custody.expectsEncryption(alice.identity.pubkeyHex, workspaceId)).toBe(true);
  });

  it('a lock during genesis preparation fails closed and posts nothing', async () => {
    const workspaceId = crypto.randomUUID();
    const slowIdentity = { ...alice.identity, signEvent: async (template) => { await alice.custody.lock(); return alice.identity.signEvent(template); } };
    await expect(createEncryptedWorkspace({ custody: alice.custody, identity: slowIdentity, createWorkspace: tower.createWorkspace, workspaceId })).rejects.toThrow();
    expect(tower.requests).toHaveLength(0);
  });
});

describe('device custody rollback protection', () => {
  function idb(dbName) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function rawRecord(dbName, key, value) {
    const db = await idb(dbName);
    const store = db.transaction('workspaces', value ? 'readwrite' : 'readonly').objectStore('workspaces');
    const result = await new Promise((resolve, reject) => {
      const request = value ? store.put(value) : store.get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return result;
  }

  it('an older protected-state blob written back into storage is refused by the generation floor', async () => {
    const tower = fakeTower();
    const identity = identityFor(generateSecretKey());
    const dbName = `e1-gov-rollback-${crypto.randomUUID()}`;
    const custody = makeCustodyStore({ dbName });
    await custody.unlock(identity.pubkeyHex);
    const workspaceId = crypto.randomUUID();
    await createEncryptedWorkspace({ custody, identity, createWorkspace: tower.createWorkspace, workspaceId });
    const key = `${identity.pubkeyHex}:${workspaceId}`;
    const atGeneration1 = await rawRecord(dbName, key);
    await rotateE1WorkspaceKey({ custody, transport: tower.transportFor(identity.pubkeyHex), identity, workspaceId });
    const atGeneration2 = await rawRecord(dbName, key);
    expect(atGeneration2.floor_generation).toBe(2);
    // Roll the stored blob back while keeping the floor (storage tampering or a stale tab write).
    await rawRecord(dbName, key, { ...atGeneration2, state_blob: atGeneration1.state_blob, state_generation: 1, state_head: atGeneration1.state_head });
    const reopened = makeCustodyStore({ dbName });
    await reopened.unlock(identity.pubkeyHex);
    await expect(reopened.getActiveEpoch(workspaceId)).rejects.toMatchObject({ code: 'stale_epoch' });
    expect((await reopened.status(workspaceId)).state).toBe('verify_failed');
  });
});

describe('invite, history, rotation and removal between two devices', () => {
  let tower;
  let alice;
  let bob;
  let workspaceId;
  beforeEach(async () => {
    tower = fakeTower();
    alice = await device(generateSecretKey());
    bob = await device(generateSecretKey());
    workspaceId = crypto.randomUUID();
    await createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId });
  });

  async function inviteBob() {
    tower.addMember(workspaceId, bob.identity.pubkeyHex);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const bobTransport = tower.transportFor(bob.identity.pubkeyHex);
    const { token, invitationUuid } = await createE1Invite({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, recipientPubkey: bob.identity.pubkeyHex, towerBaseUrl: 'https://tower.test' });
    // The token travels out of band in a URL fragment and round-trips exactly.
    const link = inviteLinkFor('https://app.test/', token);
    const parsedToken = decodeE1InviteToken(inviteTokenFromHash(new URL(link).hash));
    expect(parsedToken).toEqual(token);
    expect(tower.requests.join('\n')).not.toContain(token.invite_secret_b64url);
    const joined = await acceptE1Invite({ custody: bob.custody, transport: bobTransport, identity: bob.identity, token: parsedToken });
    expect(joined.state).toBe('waiting_for_access');
    expect(await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId })).toMatchObject({ state: 'waiting_for_access' });
    const pending = await listPendingE1Access({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId });
    expect(pending).toMatchObject([{ invitationUuid, recipientPubkey: bob.identity.pubkeyHex }]);
    expect(pending[0].proofEvent).toBeTruthy();
    await confirmE1Access({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, invitationUuid, confirmedRecipientPubkey: bob.identity.pubkeyHex });
    return { aliceTransport, bobTransport };
  }

  it('a holder shares access deliberately; history opens by default and nothing private reaches the server', async () => {
    const before = await seal(alice, workspaceId, `before invite ${CANARY}`);
    const { bobTransport } = await inviteBob();
    expect(await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId })).toMatchObject({ state: 'current' });
    expect(await bob.custody.status(workspaceId)).toMatchObject({ state: 'unlocked', active_epoch: '1' });
    const opened = await open(bob, before);
    expect(opened.state).toBe(E1_ROW_STATES.DECRYPTED);
    expect(opened.payload.body).toBe(`before invite ${CANARY}`);
    expect(tower.requests.join('\n')).not.toContain(CANARY);
    // Bob, now a verified holder, can share onward: no separate key-admin role exists.
    const carol = await device(generateSecretKey());
    tower.addMember(workspaceId, carol.identity.pubkeyHex);
    await expect(createE1Invite({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId, recipientPubkey: carol.identity.pubkeyHex })).resolves.toMatchObject({ invitationUuid: expect.any(String) });
  });

  it('the confirmed recipient must be the invited member, and a proof is required', async () => {
    tower.addMember(workspaceId, bob.identity.pubkeyHex);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const { invitationUuid } = await createE1Invite({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, recipientPubkey: bob.identity.pubkeyHex });
    await expect(confirmE1Access({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, invitationUuid, confirmedRecipientPubkey: bob.identity.pubkeyHex }))
      .rejects.toMatchObject({ code: 'recipient_unverified' });
    await expect(confirmE1Access({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, invitationUuid, confirmedRecipientPubkey: 'f'.repeat(64) }))
      .rejects.toMatchObject({ code: 'recipient_unverified' });
  });

  it('an invite link for another account, or a mismatched pin, is refused before any proof is signed', async () => {
    tower.addMember(workspaceId, bob.identity.pubkeyHex);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const { token } = await createE1Invite({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, recipientPubkey: bob.identity.pubkeyHex });
    const mallory = await device(generateSecretKey());
    tower.addMember(workspaceId, mallory.identity.pubkeyHex);
    await expect(acceptE1Invite({ custody: mallory.custody, transport: tower.transportFor(mallory.identity.pubkeyHex), identity: mallory.identity, token }))
      .rejects.toMatchObject({ code: 'recipient_unverified' });
    const forgedPin = { ...token, key_commitment: encodeBase64Url(new Uint8Array(32)) };
    await expect(acceptE1Invite({ custody: bob.custody, transport: tower.transportFor(bob.identity.pubkeyHex), identity: bob.identity, token: forgedPin }))
      .rejects.toMatchObject({ code: 'recipient_unverified' });
    expect(tower.requests.filter((entry) => JSON.parse(entry).route === 'proof')).toHaveLength(0);
    expect(() => decodeE1InviteToken(`${encodeE1InviteToken(token)}x`)).toThrow();
  });

  it('manual rotation re-keys current verified holders; a removed member cannot read new writes without forced rotation', async () => {
    const { aliceTransport, bobTransport } = await inviteBob();
    await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId });

    // Rotation with Bob still a member: Bob receives the new epoch through his roll grant.
    const rolled = await rotateE1WorkspaceKey({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId });
    expect(rolled.status).toMatchObject({ active_epoch: 2, policy_generation: 2 });
    expect(rolled.unshared).toEqual([]);
    const epoch2 = await seal(alice, workspaceId, `epoch two ${CANARY}`);
    expect(epoch2.header.epoch).toBe('2');
    expect(await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId })).toMatchObject({ state: 'current' });
    expect((await open(bob, epoch2)).payload.body).toBe(`epoch two ${CANARY}`);

    // Removing access is the normal API removal; no rotation is forced.
    tower.removeMember(workspaceId, bob.identity.pubkeyHex);
    await expect(syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId })).rejects.toMatchObject({ status: 403 });
    // Bob keeps what he already decrypted (limit of revocation), but a later manual roll protects future writes.
    await rotateE1WorkspaceKey({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId });
    const epoch3 = await seal(alice, workspaceId, `after removal ${CANARY}`);
    expect(epoch3.header.epoch).toBe('3');
    expect((await open(bob, epoch3)).state).toBe(E1_ROW_STATES.MISSING_KEY);
    const grantsToBob = tower.ws.get(workspaceId).grants.filter((event) => verifyKeyGrantOuterEvent(event).recipient_pubkey === bob.identity.pubkeyHex);
    expect(grantsToBob.map((event) => verifyKeyGrantOuterEvent(event).epoch_entries.map((entry) => entry[0])).flat()).not.toContain('3');
    expect(tower.requests.join('\n')).not.toContain(CANARY);
  });

  it('a stale membership revision is a definitive rejection: the roll is discarded and nothing is applied', async () => {
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const racing = {
      ...aliceTransport,
      submitPolicy: async (id, body) => {
        tower.addMember(workspaceId, bob.identity.pubkeyHex);
        return aliceTransport.submitPolicy(id, body);
      },
    };
    await expect(rotateE1WorkspaceKey({ custody: alice.custody, transport: racing, identity: alice.identity, workspaceId })).rejects.toMatchObject({ code: 'authority_changed' });
    expect(await alice.custody.status(workspaceId)).toMatchObject({ active_epoch: '1', policy_generation: '1' });
    expect((await alice.custody.status(workspaceId)).pending_candidate_id ?? null).toBeNull();
  });

  it('an unconfirmed roll is kept, reconciled against server state and committed without a duplicate', async () => {
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const lossy = { ...aliceTransport, submitPolicy: async (id, body) => { await aliceTransport.submitPolicy(id, body); throw httpError(504, null); } };
    await expect(rotateE1WorkspaceKey({ custody: alice.custody, transport: lossy, identity: alice.identity, workspaceId })).rejects.toMatchObject({ code: 'e1_outcome_unconfirmed' });
    expect((await alice.custody.status(workspaceId)).pending_candidate_id).toBe(tower.ws.get(workspaceId).policies.at(-1).id);
    expect(await retryPendingE1Change({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId })).toMatchObject({ state: 'committed' });
    expect(tower.ws.get(workspaceId).policies).toHaveLength(2);
    expect(await alice.custody.status(workspaceId)).toMatchObject({ active_epoch: '2', pending_candidate_id: null });
  });

  it('after losing manage permission, an unconfirmed roll is reconciled from state instead of re-posted', async () => {
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const lossy = { ...aliceTransport, submitPolicy: async (id, body) => { await aliceTransport.submitPolicy(id, body); throw httpError(0, null); } };
    await expect(rotateE1WorkspaceKey({ custody: alice.custody, transport: lossy, identity: alice.identity, workspaceId })).rejects.toMatchObject({ code: 'e1_outcome_unconfirmed' });
    // ENC-03 §7: exact replay runs after the live permission check, so a re-post now gets 403.
    const demoted = { ...aliceTransport, submitPolicy: async () => { throw httpError(403, 'forbidden'); } };
    expect(await retryPendingE1Change({ custody: alice.custody, transport: demoted, identity: alice.identity, workspaceId })).toMatchObject({ state: 'committed' });
    expect(await alice.custody.status(workspaceId)).toMatchObject({ active_epoch: '2', pending_candidate_id: null });
  });

  it('custody lock zeroes every held keyring in this realm', async () => {
    const locked = [];
    const { E1WorkspaceKeyring } = await import('../src/e1/sdk.js');
    class SpyKeyring extends E1WorkspaceKeyring {
      lock() {
        locked.push(this.getWorkspaceStatus(workspaceId).held_epochs.length);
        super.lock();
      }
    }
    const dbName = `e1-gov-spy-${crypto.randomUUID()}`;
    const owner = makeCustodyStore({ dbName, KeyringClass: SpyKeyring });
    await owner.unlock(alice.identity.pubkeyHex);
    const spyWorkspace = crypto.randomUUID();
    await createEncryptedWorkspace({ custody: owner, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId: spyWorkspace });
    await owner.getActiveEpoch(spyWorkspace);
    locked.length = 0;
    await owner.lock();
    expect(locked.length).toBeGreaterThan(0);
    await expect(owner.getActiveEpoch(spyWorkspace)).rejects.toMatchObject({ code: 'keyring_locked' });
  });

  it('a server head behind the verified local head is a security alert, never adopted', async () => {
    const { bobTransport } = await inviteBob();
    await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId });
    await rotateE1WorkspaceKey({ custody: alice.custody, transport: tower.transportFor(alice.identity.pubkeyHex), identity: alice.identity, workspaceId });
    await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId });
    const replaying = { ...bobTransport, getState: async (id) => { const state = await bobTransport.getState(id); return { ...state, policies: state.policies.slice(0, 1), epochs: state.epochs.slice(0, 1) }; } };
    await expect(syncE1WorkspaceAccess({ custody: bob.custody, transport: replaying, identity: bob.identity, workspaceId }))
      .rejects.toMatchObject({ code: 'stale_epoch', details: { security_alert: true } });
    expect(await bob.custody.status(workspaceId)).toMatchObject({ active_epoch: '2' });
  });

  it('a forged grant (wrong lineage) never installs; the device stays waiting', async () => {
    tower.addMember(workspaceId, bob.identity.pubkeyHex);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const bobTransport = tower.transportFor(bob.identity.pubkeyHex);
    const { token } = await createE1Invite({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId, recipientPubkey: bob.identity.pubkeyHex });
    await acceptE1Invite({ custody: bob.custody, transport: bobTransport, identity: bob.identity, token });
    // A server-substituted grant event (an anchor from another inviter) is not an invite grant for this pin.
    const mallory = identityFor(generateSecretKey());
    const forged = await mallory.signEvent({ kind: 9340, created_at: Math.floor(Date.now() / 1000), tags: [['protocol', 'nstack-key-grant-v1']], content: '[]' });
    tower.ws.get(workspaceId).grants.push(forged);
    expect(await syncE1WorkspaceAccess({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId })).toMatchObject({ state: 'waiting_for_access' });
    expect((await bob.custody.status(workspaceId)).state).not.toBe('unlocked');
    expect(verifyInviteAnchorEvent(tower.ws.get(workspaceId).anchors[0]).recipient_pubkey).toBe(bob.identity.pubkeyHex);
    expect(parseEpochManifestEvent(tower.ws.get(workspaceId).epochs[0]).epoch).toBe('1');
  });

  it('two tabs rotating at once are serialised: the second re-imports and builds on the first head', async () => {
    const dbName = `e1-gov-tabs-${crypto.randomUUID()}`;
    const locks = createMemoryLocks();
    const tab1 = makeCustodyStore({ dbName, locks });
    const tab2 = makeCustodyStore({ dbName, locks });
    await tab1.unlock(alice.identity.pubkeyHex);
    await tab2.unlock(alice.identity.pubkeyHex);
    const tabWorkspace = crypto.randomUUID();
    await createEncryptedWorkspace({ custody: tab1, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId: tabWorkspace });
    expect(await tab2.getActiveEpoch(tabWorkspace)).toMatchObject({ epoch: '1' });
    const transport = tower.transportFor(alice.identity.pubkeyHex);
    const [first, second] = await Promise.all([
      rotateE1WorkspaceKey({ custody: tab1, transport, identity: alice.identity, workspaceId: tabWorkspace }),
      rotateE1WorkspaceKey({ custody: tab2, transport, identity: alice.identity, workspaceId: tabWorkspace }),
    ]);
    expect([first.status.active_epoch, second.status.active_epoch].sort()).toEqual([2, 3]);
    expect(tower.ws.get(tabWorkspace).policies).toHaveLength(3);
    // Each tab reads the newest head from protected state.
    const fresh = makeCustodyStore({ dbName, locks });
    await fresh.unlock(alice.identity.pubkeyHex);
    expect(await fresh.getActiveEpoch(tabWorkspace)).toMatchObject({ epoch: '3' });
  });
});

describe('review fixes F1-F4', () => {
  let tower;
  let alice;
  let bob;
  let workspaceId;
  beforeEach(async () => {
    tower = fakeTower();
    alice = await device(generateSecretKey());
    bob = await device(generateSecretKey());
    workspaceId = crypto.randomUUID();
    await createEncryptedWorkspace({ custody: alice.custody, identity: alice.identity, createWorkspace: tower.createWorkspace, workspaceId });
  });

  async function invite(inviter, invitee) {
    tower.addMember(workspaceId, invitee.identity.pubkeyHex);
    const inviterTransport = tower.transportFor(inviter.identity.pubkeyHex);
    const inviteeTransport = tower.transportFor(invitee.identity.pubkeyHex);
    const { token, invitationUuid } = await createE1Invite({ custody: inviter.custody, transport: inviterTransport, identity: inviter.identity, workspaceId, recipientPubkey: invitee.identity.pubkeyHex });
    await acceptE1Invite({ custody: invitee.custody, transport: inviteeTransport, identity: invitee.identity, token });
    await confirmE1Access({ custody: inviter.custody, transport: inviterTransport, identity: inviter.identity, workspaceId, invitationUuid, confirmedRecipientPubkey: invitee.identity.pubkeyHex });
    expect((await syncE1WorkspaceAccess({ custody: invitee.custody, transport: inviteeTransport, identity: invitee.identity, workspaceId })).state).toBe('current');
    return inviteeTransport;
  }
  const sync = (dev) => syncE1WorkspaceAccess({ custody: dev.custody, transport: tower.transportFor(dev.identity.pubkeyHex), identity: dev.identity, workspaceId });

  it('F1: roll grants are sealed before the policy POST and delivered by Retry after a lost ack', async () => {
    await invite(alice, bob);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const lossy = {
      ...aliceTransport,
      submitPolicy: async (id, body) => {
        // bob's grant plus the self-device grant to alice's own account.
        expect(await countPendingE1RollGrants({ custody: alice.custody, workspaceId })).toBe(2);
        await aliceTransport.submitPolicy(id, body);
        throw httpError(504, null);
      },
    };
    await expect(rotateE1WorkspaceKey({ custody: alice.custody, transport: lossy, identity: alice.identity, workspaceId })).rejects.toMatchObject({ code: 'e1_outcome_unconfirmed' });
    const retried = await retryPendingE1Change({ custody: alice.custody, transport: aliceTransport, identity: alice.identity, workspaceId });
    expect(retried).toMatchObject({ state: 'committed', delivery: { delivered: [bob.identity.pubkeyHex, alice.identity.pubkeyHex], remaining: [] } });
    expect(await countPendingE1RollGrants({ custody: alice.custody, workspaceId })).toBe(0);
    expect((await sync(bob)).state).toBe('current');
    expect(await bob.custody.status(workspaceId)).toMatchObject({ active_epoch: '2' });
  });

  it('F1: a grant POST failing after commit stays durable and is redelivered by the holder\'s next sync, exactly once', async () => {
    await invite(alice, bob);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const flaky = { ...aliceTransport, submitGrant: async () => { throw httpError(503, null); } };
    const rolled = await rotateE1WorkspaceKey({ custody: alice.custody, transport: flaky, identity: alice.identity, workspaceId });
    expect(rolled.unshared).toEqual([{ recipientPubkey: bob.identity.pubkeyHex, code: null }, { recipientPubkey: alice.identity.pubkeyHex, code: null }]);
    expect(await countPendingE1RollGrants({ custody: alice.custody, workspaceId })).toBe(2);
    expect((await sync(bob)).state).toBe('waiting_for_key');
    expect((await sync(alice)).delivery).toMatchObject({ delivered: [bob.identity.pubkeyHex, alice.identity.pubkeyHex] });
    expect((await sync(alice)).delivery).toMatchObject({ delivered: [] });
    expect((await sync(bob)).state).toBe('current');
    const rollGrantsToBob = tower.ws.get(workspaceId).grants.filter((event) => {
      const outer = verifyKeyGrantOuterEvent(event);
      return outer.recipient_pubkey === bob.identity.pubkeyHex && outer.grant_reason === 'epoch_roll';
    });
    expect(rollGrantsToBob).toHaveLength(1);
  });

  it('F1: an undelivered grant for someone removed meanwhile is dropped, never forced', async () => {
    await invite(alice, bob);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    await rotateE1WorkspaceKey({ custody: alice.custody, transport: { ...aliceTransport, submitGrant: async () => { throw httpError(503, null); } }, identity: alice.identity, workspaceId });
    tower.removeMember(workspaceId, bob.identity.pubkeyHex);
    // alice's own self-device grant is still delivered; only the removed member's grant is dropped.
    expect((await sync(alice)).delivery).toMatchObject({ delivered: [alice.identity.pubkeyHex], dropped: [bob.identity.pubkeyHex], remaining: [] });
    expect(await countPendingE1RollGrants({ custody: alice.custody, workspaceId })).toBe(0);
  });

  it('F1: a definitively rejected roll deletes its sealed grants', async () => {
    await invite(alice, bob);
    const aliceTransport = tower.transportFor(alice.identity.pubkeyHex);
    const rejecting = { ...aliceTransport, submitPolicy: async () => { throw httpError(409, 'authority_changed'); } };
    await expect(rotateE1WorkspaceKey({ custody: alice.custody, transport: rejecting, identity: alice.identity, workspaceId })).rejects.toMatchObject({ code: 'authority_changed' });
    expect(await countPendingE1RollGrants({ custody: alice.custody, workspaceId })).toBe(0);
  });

  it('F2: a genesis 409 race is reconciled from server state and keeps K(1)', async () => {
    const creator = await device(generateSecretKey());
    const id = crypto.randomUUID();
    const racing = async (body) => { await tower.createWorkspace(body); throw httpError(409, 'record_id_conflict'); };
    const out = await createEncryptedWorkspace({ custody: creator.custody, identity: creator.identity, createWorkspace: racing, getState: (wid) => tower.transportFor(creator.identity.pubkeyHex).getState(wid), workspaceId: id });
    expect(out.response).toMatchObject({ reconciled: true });
    expect(await creator.custody.status(id)).toMatchObject({ state: 'unlocked', policy_generation: '1', pending_candidate_id: null });
  });

  it('F2: without readable state the 409 candidate is kept; a different server genesis discards it', async () => {
    const creator = await device(generateSecretKey());
    const id = crypto.randomUUID();
    const conflict = async () => { throw httpError(409, 'record_id_conflict'); };
    await expect(createEncryptedWorkspace({ custody: creator.custody, identity: creator.identity, createWorkspace: conflict, getState: async () => { throw httpError(403, 'forbidden'); }, workspaceId: id }))
      .rejects.toMatchObject({ code: 'e1_outcome_unconfirmed' });
    expect((await creator.custody.status(id)).pending_candidate_id).toMatch(/^[0-9a-f]{64}$/);
    // Someone else's genesis now holds the id: provably different, so the candidate is discarded.
    const other = await device(generateSecretKey());
    await createEncryptedWorkspace({ custody: other.custody, identity: other.identity, createWorkspace: tower.createWorkspace, workspaceId: id });
    const otherState = tower.transportFor(other.identity.pubkeyHex);
    await expect(retryPendingE1Change({ custody: creator.custody, transport: { getState: otherState.getState }, identity: creator.identity, workspaceId: id, createWorkspace: conflict }))
      .rejects.toMatchObject({ code: 'record_id_conflict' });
    expect((await creator.custody.status(id)).pending_candidate_id ?? null).toBeNull();
  });

  it('F3: the rotation preview lists unverified members, and a verified holder can re-share the current key', async () => {
    const carol = await device(generateSecretKey());
    await invite(alice, bob);
    await invite(alice, carol);
    // Bob rotates: he verified Alice, not Carol (Alice invited her).
    const bobTransport = tower.transportFor(bob.identity.pubkeyHex);
    const preview = await previewE1Rotation({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId });
    expect(preview.recipients).toEqual([alice.identity.pubkeyHex]);
    expect(preview.unverifiedMembers).toEqual([carol.identity.pubkeyHex]);
    await rotateE1WorkspaceKey({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId });
    expect((await sync(carol)).state).toBe('waiting_for_key');
    expect((await sync(alice)).state).toBe('current');
    // Alice verified Carol and deliberately shares the current key; nobody is auto-shared.
    await shareE1CurrentKey({ custody: alice.custody, transport: tower.transportFor(alice.identity.pubkeyHex), identity: alice.identity, workspaceId, recipientPubkey: carol.identity.pubkeyHex });
    expect((await sync(carol)).state).toBe('current');
    expect(await carol.custody.status(workspaceId)).toMatchObject({ active_epoch: '2' });
    // Re-share is refused for someone this device has not verified.
    const dave = await device(generateSecretKey());
    tower.addMember(workspaceId, dave.identity.pubkeyHex);
    await expect(shareE1CurrentKey({ custody: bob.custody, transport: bobTransport, identity: bob.identity, workspaceId, recipientPubkey: dave.identity.pubkeyHex })).rejects.toMatchObject({ code: 'recipient_unverified' });
  });

  it('F4: a different policy at the verified generation raises a security alert', async () => {
    await invite(alice, bob);
    const forkTower = fakeTower();
    const mallory = await device(generateSecretKey());
    await createEncryptedWorkspace({ custody: mallory.custody, identity: mallory.identity, createWorkspace: forkTower.createWorkspace, workspaceId });
    const real = tower.transportFor(bob.identity.pubkeyHex);
    const forked = { ...real, getState: async (id) => ({ ...(await real.getState(id)), policies: forkTower.ws.get(workspaceId).policies, epochs: forkTower.ws.get(workspaceId).epochs }) };
    await expect(syncE1WorkspaceAccess({ custody: bob.custody, transport: forked, identity: bob.identity, workspaceId }))
      .rejects.toMatchObject({ details: { security_alert: true } });
  });
});
