// WEB46: a key rotation on one device reaches the same account's other, already-unlocked device through the
// shared keyring's self-device epoch_roll grant. Real pilot identity path: getE1IdentityProvider / signNostrEvent
// over an injected NIP-07 provider (nostr-tools NIP-44 inside the fake extension); real shared keyring custody on
// fake IndexedDB; Tower is a local double of the tested governance routes. Synthetic identities only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const creds = vi.hoisted(() => ({ value: null }));
vi.mock('../src/auth/secure-store.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getStoredCredentials: vi.fn(async () => creds.value),
}));

const { getE1IdentityProvider } = await import('../src/auth/nostr.js');
const { countPendingE1RollGrants, createEncryptedWorkspace, rotateE1WorkspaceKey, syncE1WorkspaceAccess } = await import('../src/e1/governance.js');
const { openE1Record, sealE1Write } = await import('../src/e1/content.js');
const { encodeBase64Url, parsePolicyManifestEvent, verifyKeyGrantOuterEvent } = await import('../src/e1/sdk.js');
const { makeCustodyStore, shareCustodyByBackup } = await import('./helpers/e1-custody.js');

const CANARY = 'CANARY-web46-self-device-never-server-visible';
// One synthetic account for the file: the auth module keeps the extension's public key in memory.
const ACCOUNT_SECRET = generateSecretKey();

function httpError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

/** Governance routes the rotation and sync use, with Tower's admission rules (member recipient, exact replay, CAS). */
function fakeTower() {
  const ws = new Map();
  const requests = [];
  const stateOf = (entry) => {
    const head = entry.policies.at(-1);
    const p = parsePolicyManifestEvent(head);
    return {
      mode: p.mode, policy_generation: Number(p.generation), active_epoch: Number(p.active_epoch), key_id: p.key_id,
      membership_revision: entry.membershipRevision, current_member_pubkeys: [...entry.members].sort(),
      epochs: [...entry.epochs], policies: [...entry.policies],
    };
  };
  return {
    ws,
    requests,
    createWorkspace: async (body) => {
      requests.push(JSON.stringify(body));
      ws.set(body.workspace_id, { policies: [body.policy_event], epochs: [body.epoch_event], members: new Set([parsePolicyManifestEvent(body.policy_event).issuer_pubkey]), membershipRevision: 1, grants: [] });
      return { workspace_id: body.workspace_id, accepted_policy_event_id: body.policy_event.id, created: true };
    },
    transportFor(callerPubkey, overrides = {}) {
      const base = {
        getState: async (id) => stateOf(ws.get(id)),
        submitPolicy: async (id, body) => {
          requests.push(JSON.stringify(body));
          const entry = ws.get(id);
          if (entry.policies.some((event) => event.id === body.policy_event.id)) return { accepted_policy_event_id: body.policy_event.id, replayed: true };
          const state = stateOf(entry);
          if (body.expected_policy_generation !== state.policy_generation || body.expected_membership_revision !== state.membership_revision) throw httpError(409, 'authority_changed');
          entry.policies.push(body.policy_event);
          if (body.epoch_event) entry.epochs.push(body.epoch_event);
          return { accepted_policy_event_id: body.policy_event.id, created: true };
        },
        submitGrant: async (id, body) => {
          requests.push(JSON.stringify(body));
          const entry = ws.get(id);
          if (entry.grants.some((event) => event.id === body.grant_event.id)) return { replayed: true };
          if (body.expected_membership_revision !== entry.membershipRevision) throw httpError(409, 'authority_changed');
          if (!entry.members.has(verifyKeyGrantOuterEvent(body.grant_event).recipient_pubkey)) throw httpError(403, 'recipient_not_workspace_member');
          entry.grants.push(body.grant_event);
          return { created: true };
        },
        listGrantsForRecipient: async (id) => ws.get(id).grants.filter((event) => verifyKeyGrantOuterEvent(event).recipient_pubkey === callerPubkey),
      };
      return { ...base, ...overrides };
    },
  };
}

/** The NIP-07 extension the pilot talks to (window.nostr), backed by a synthetic secret; records NIP-44 peers. */
function installExtension(secret) {
  const pubkey = getPublicKey(secret);
  const peers = { encrypt: [], decrypt: [] };
  globalThis.window = {
    nostr: {
      getPublicKey: async () => pubkey,
      signEvent: async (template) => finalizeEvent({ ...template }, secret),
      nip44: {
        encrypt: async (peer, plaintext) => { peers.encrypt.push(peer); return nip44.encrypt(plaintext, nip44.getConversationKey(secret, peer)); },
        decrypt: async (peer, ciphertext) => { peers.decrypt.push(peer); return nip44.decrypt(ciphertext, nip44.getConversationKey(secret, peer)); },
      },
    },
  };
  creds.value = { method: 'extension', pubkey };
  return { pubkey, peers };
}

async function seal(custody, identity, workspaceId, body) {
  return sealE1Write({
    family: 'message', workspaceId, recordUuid: crypto.randomUUID(), operation: 'create', channelUuid: crypto.randomUUID(),
    scopeUuid: crypto.randomUUID(), threadMode: 'none', payload: { body, mentions: [] }, keyring: custody,
    signer: { pubkeyHex: identity.pubkeyHex, signEvent: identity.signEvent },
  });
}

async function open(custody, sealed) {
  const h = sealed.header;
  return openE1Record({
    family: 'message',
    metadataE1: { m_event: sealed.mEvent, container_b64url: encodeBase64Url(sealed.containerBytes), content_digest: sealed.contentDigest },
    route: { workspaceId: h.workspace_uuid, recordId: h.record_uuid, channelId: h.channel_uuid, scopeId: h.scope_uuid, threadId: h.thread_uuid, threadMode: h.thread_mode },
    keyring: custody,
  });
}

describe('rotation reaches the same account on its other unlocked device', () => {
  let tower;
  let ext;
  let identity;
  let device1;
  let device2;
  let workspaceId;
  const sync = (custody, transport = tower.transportFor(identity.pubkeyHex)) => syncE1WorkspaceAccess({ custody, transport, identity, workspaceId });
  const selfRollGrants = () => tower.ws.get(workspaceId).grants.filter((event) => {
    const outer = verifyKeyGrantOuterEvent(event);
    return outer.grant_reason === 'epoch_roll' && outer.recipient_pubkey === identity.pubkeyHex;
  });

  beforeEach(async () => {
    tower = fakeTower();
    ext = installExtension(ACCOUNT_SECRET);
    identity = await getE1IdentityProvider();
    expect(identity.pubkeyHex).toBe(ext.pubkey);
    workspaceId = crypto.randomUUID();
    device1 = makeCustodyStore();
    await device1.unlock(identity.pubkeyHex);
    await createEncryptedWorkspace({ custody: device1, identity, createWorkspace: tower.createWorkspace, workspaceId });
    // A second device of the same account, enabled through the supported recovery backup.
    device2 = await shareCustodyByBackup(device1, workspaceId, identity.pubkeyHex);
    expect(await device2.status(workspaceId)).toMatchObject({ state: 'unlocked', active_epoch: '1' });
  });

  afterEach(() => {
    delete globalThis.window;
    creds.value = null;
  });

  it('device 1 rotates; device 2 installs the new key from its self grant (NIP-44 to self through the extension) and reads new items', async () => {
    const rolled = await rotateE1WorkspaceKey({ custody: device1, transport: tower.transportFor(identity.pubkeyHex), identity, workspaceId });
    expect(rolled.status).toMatchObject({ active_epoch: 2, policy_generation: 2 });
    expect(rolled.unshared).toEqual([]);
    expect(selfRollGrants().map((event) => verifyKeyGrantOuterEvent(event).epoch_entries.map((entry) => entry[0]))).toEqual([['2']]);
    expect(ext.peers.encrypt).toContain(identity.pubkeyHex);

    const sealed = await seal(device1, identity, workspaceId, `after rotation ${CANARY}`);
    expect(sealed.header.epoch).toBe('2');
    ext.peers.decrypt.length = 0;
    expect(await sync(device2)).toMatchObject({ state: 'current' });
    expect(await device2.status(workspaceId)).toMatchObject({ state: 'unlocked', active_epoch: '2', policy_generation: '2' });
    expect(ext.peers.decrypt).toContain(identity.pubkeyHex);
    expect((await open(device2, sealed)).payload.body).toBe(`after rotation ${CANARY}`);
    expect(tower.requests.join('\n')).not.toContain(CANARY);
  });

  it("the rotating device's later sync changes nothing and leaves no phantom Retry sharing", async () => {
    await rotateE1WorkspaceKey({ custody: device1, transport: tower.transportFor(identity.pubkeyHex), identity, workspaceId });
    const before = JSON.stringify(await device1.status(workspaceId));
    expect(await countPendingE1RollGrants({ custody: device1, workspaceId })).toBe(0);
    const again = await sync(device1);
    expect(again).toMatchObject({ state: 'current', delivery: { delivered: [], remaining: [] } });
    expect(JSON.stringify(await device1.status(workspaceId))).toBe(before);
    expect(await countPendingE1RollGrants({ custody: device1, workspaceId })).toBe(0);
    expect(selfRollGrants()).toHaveLength(1);
  });

  it('an undelivered self grant stays durable, is redelivered exactly once, and only then reaches device 2', async () => {
    const flaky = tower.transportFor(identity.pubkeyHex, { submitGrant: async () => { throw httpError(503, null); } });
    const rolled = await rotateE1WorkspaceKey({ custody: device1, transport: flaky, identity, workspaceId });
    expect(rolled.unshared).toEqual([{ recipientPubkey: identity.pubkeyHex, code: null }]);
    expect(await countPendingE1RollGrants({ custody: device1, workspaceId })).toBe(1);
    expect(await sync(device2)).toMatchObject({ state: 'waiting_for_key' });
    expect((await sync(device1)).delivery).toMatchObject({ delivered: [identity.pubkeyHex], remaining: [] });
    expect((await sync(device1)).delivery).toMatchObject({ delivered: [] });
    expect(await sync(device2)).toMatchObject({ state: 'current' });
    expect(await device2.status(workspaceId)).toMatchObject({ active_epoch: '2' });
    expect(selfRollGrants()).toHaveLength(1);
  });
});
