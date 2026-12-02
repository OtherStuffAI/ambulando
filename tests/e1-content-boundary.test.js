import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import fixture from '../src/e1/vendor/workspace-e1-fixture-subset.json';
import { BACKUP_PASSPHRASE, makeCustodyWithWorkspace, rotateCustody, shareCustodyByBackup } from './helpers/e1-custody.js';
import {
  e1RequestEnvelope,
  openE1Record,
  sealE1Write,
  signE1Instruction,
} from '../src/e1/content.js';
import { E1_ROW_STATES } from '../src/e1/errors.js';
import { decodeBase64Url, decryptE1Content, encodeBase64Url, verifyWriteManifestEvent } from '../src/e1/sdk.js';
import { signE1EventWithSigner } from '../src/e1/signer.js';

const C = fixture.constants;
const WS = C.workspace_uuid;
const CANARY = 'CANARY-7f3a-plaintext-must-not-leak';

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g).map((byte) => parseInt(byte, 16)));
}

function makeSigner() {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { pubkeyHex, npub: nip19.npubEncode(pubkeyHex), signEvent: async (template) => finalizeEvent(template, secret) };
}

// Shared-vector double for the fixture compatibility checks only: the public test
// vector key is not custody material, so it opens through the SDK directly.
function fixtureVectorKeyring() {
  return {
    async getActiveEpoch() { return { epoch: '2', key_id: C.epoch_2.key_id, policy_generation: '4' }; },
    async sealContent() { throw new Error('fixture double never seals'); },
    async openContent({ containerBytes, expectedContext, expectedContentDigest }) {
      return decryptE1Content({ epochKey: hexToBytes(C.epoch_2.key_hex), containerBytes, expectedContext, expectedContentDigest });
    },
  };
}

// Real device custody holding WS through a shared-keyring genesis.
const makeKeyStore = (identity, options) => makeCustodyWithWorkspace(identity, WS, options);

function routeFor(sealed) {
  return {
    workspaceId: sealed.header.workspace_uuid,
    recordId: sealed.header.record_uuid,
    channelId: sealed.header.channel_uuid,
    scopeId: sealed.header.scope_uuid,
    threadId: sealed.header.thread_uuid,
    threadMode: sealed.header.thread_mode,
  };
}

function metadataFor(sealed) {
  return {
    v: 1,
    m_event: sealed.mEvent,
    container_b64url: encodeBase64Url(sealed.containerBytes),
    content_digest: sealed.contentDigest,
    revision_write_uuid: sealed.revisionWriteUuid,
  };
}

const baseMessage = (signer, keyring, overrides = {}) => ({
  family: 'message',
  workspaceId: WS,
  recordUuid: crypto.randomUUID(),
  operation: 'create',
  channelUuid: C.channel_uuid,
  scopeUuid: C.scope_uuid,
  threadMode: 'root',
  threadUuid: crypto.randomUUID(),
  payload: { body: `hello ${CANARY}`, mentions: [] },
  keyring,
  signer,
  ...overrides,
});

describe('E1 shared fixture compatibility', () => {
  it('opens the shared inline_message_root vector through the web boundary', async () => {
    const vector = fixture.inline_message_root;
    const signerPubkey = vector.m_event.pubkey;
    expect(signerPubkey).toMatch(/^[0-9a-f]{64}$/);
    const store = fixtureVectorKeyring();
    const manifest = verifyWriteManifestEvent(vector.m_event);
    const container = new TextEncoder().encode(vector.container_utf8);
    // The vector plaintext is not a web payload object; verify the SDK path directly.
    const opened = await decryptE1Content({
      epochKey: hexToBytes(C.epoch_2.key_hex),
      containerBytes: container,
      expectedContentDigest: manifest.content_digest,
      expectedContext: { ...manifest.header, purpose: 'record' },
    });
    expect(new TextDecoder().decode(opened.plaintext)).toBe(vector.plaintext_utf8);
    // The web reader binds the same vector to its route and reports a payload-format refusal,
    // proving verification passed and only the app payload schema differs.
    const result = await openE1Record({
      family: 'message',
      metadataE1: { m_event: vector.m_event, container_b64url: encodeBase64Url(container), content_digest: vector.content_digest },
      route: { workspaceId: WS, recordId: manifest.header.record_uuid, channelId: C.channel_uuid, threadId: C.thread_uuid, threadMode: 'root' },
      keyring: store,
    });
    expect(result.state).toBe(E1_ROW_STATES.VERIFY_FAILED);
  });

  it('rejects the shared tampered and foreign-workspace doc-body negatives', async () => {
    const vector = fixture.binary_doc_body;
    const header = JSON.parse(vector.header_j);
    const context = {
      workspace_uuid: header[3], app_namespace: header[4], family: header[5], record_uuid: header[6],
      revision_write_uuid: header[7], purpose: 'doc-body', channel_uuid: header[12], thread_uuid: header[13],
      scope_uuid: header[16], parent_family: header[17], parent_record_uuid: header[18], thread_mode: header[19],
    };
    const open = (bytes, ctx = context, digest = vector.content_digest) => (
      decryptE1Content({ epochKey: hexToBytes(C.epoch_2.key_hex), containerBytes: bytes, expectedContext: ctx, expectedContentDigest: digest })
    );
    const good = await open(decodeBase64Url(vector.container_b64url));
    expect(new TextDecoder().decode(good.plaintext)).toBe(vector.plaintext_utf8);
    const tampered = decodeBase64Url(fixture.named_negatives.neg_tampered_ciphertext_bit.container_b64url);
    await expect(open(tampered)).rejects.toMatchObject({ code: 'invalid_e1_envelope' });
    const wrongWs = { ...context, workspace_uuid: fixture.named_negatives.neg_wrong_workspace_context.wrong_workspace_uuid };
    await expect(open(decodeBase64Url(vector.container_b64url), wrongWs)).rejects.toMatchObject({ code: 'invalid_e1_envelope' });
  });
});

describe('E1 web write boundary', () => {
  it('sends ciphertext only: the canary never appears in the request envelope', async () => {
    const signer = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const sealed = await sealE1Write(baseMessage(signer, keyring));
    const envelope = e1RequestEnvelope(sealed);
    const wire = JSON.stringify({ client_request_id: 'r1', create_thread: true, e1: envelope });
    expect(wire).not.toContain(CANARY);
    expect(wire).not.toContain('hello');
    expect(envelope.m_event.kind).toBe(9338);
    expect(envelope.m_event.pubkey).toBe(signer.pubkeyHex);
    const manifest = verifyWriteManifestEvent(envelope.m_event);
    expect(manifest.header.thread_mode).toBe('root');
    expect(manifest.header.epoch).toBe('1');
    expect(manifest.header.policy_generation).toBe('1');
  });

  it('round-trips through verify/decrypt for an authorised reader holding the epoch key', async () => {
    const signer = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const sealed = await sealE1Write(baseMessage(signer, keyring));
    // The reader holds the same workspace keys through the supported recovery path.
    const readerKeys = await shareCustodyByBackup(keyring, WS, 'e'.repeat(64));
    const result = await openE1Record({
      family: 'message', metadataE1: metadataFor(sealed), route: routeFor(sealed), keyring: readerKeys, expectedAuthorPubkey: signer.pubkeyHex,
    });
    expect(result.state).toBe(E1_ROW_STATES.DECRYPTED);
    expect(result.payload.body).toBe(`hello ${CANARY}`);
  });

  it('reports missing_key, locked and verify_failed without returning plaintext', async () => {
    const signer = makeSigner();
    const issuerSecret = generateSecretKey();
    const keyring = await makeKeyStore(signer.pubkeyHex, { issuerSecret });
    // A device that only saw epoch 1, before a roll to epoch 2.
    const noEpoch2 = await shareCustodyByBackup(keyring, WS, 'd'.repeat(64));
    await rotateCustody(keyring, WS, issuerSecret);
    const sealed = await sealE1Write(baseMessage(signer, keyring));
    expect(sealed.header.epoch).toBe('2');
    const meta = metadataFor(sealed);
    expect((await openE1Record({ family: 'message', metadataE1: meta, route: routeFor(sealed), keyring: noEpoch2 })).state).toBe(E1_ROW_STATES.MISSING_KEY);

    const locked = await shareCustodyByBackup(keyring, WS, 'c'.repeat(64));
    await locked.lock();
    const lockedResult = await openE1Record({ family: 'message', metadataE1: meta, route: routeFor(sealed), keyring: locked });
    expect(lockedResult).toEqual({ state: E1_ROW_STATES.LOCKED, payload: null, revision: null });

    const bytes = decodeBase64Url(meta.container_b64url);
    bytes[bytes.length - 3] ^= 1;
    const tampered = { ...meta, container_b64url: encodeBase64Url(bytes) };
    expect((await openE1Record({ family: 'message', metadataE1: tampered, route: routeFor(sealed), keyring })).state).toBe(E1_ROW_STATES.VERIFY_FAILED);

    const otherRecord = { ...routeFor(sealed), recordId: crypto.randomUUID() };
    expect((await openE1Record({ family: 'message', metadataE1: meta, route: otherRecord, keyring })).state).toBe(E1_ROW_STATES.VERIFY_FAILED);

    const otherChannel = { ...routeFor(sealed), channelId: crypto.randomUUID() };
    expect((await openE1Record({ family: 'message', metadataE1: meta, route: otherChannel, keyring })).state).toBe(E1_ROW_STATES.VERIFY_FAILED);

    const forgedAuthor = await openE1Record({ family: 'message', metadataE1: meta, route: routeFor(sealed), keyring, expectedAuthorPubkey: 'b'.repeat(64) });
    expect(forgedAuthor.state).toBe(E1_ROW_STATES.VERIFY_FAILED);

    const serverDigestSwap = { ...meta, content_digest: '0'.repeat(64) };
    expect((await openE1Record({ family: 'message', metadataE1: serverDigestSwap, route: routeFor(sealed), keyring })).state).toBe(E1_ROW_STATES.VERIFY_FAILED);
  });

  it('rejects a re-signed manifest from a different author swapped onto valid ciphertext', async () => {
    const signer = makeSigner();
    const attacker = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const sealed = await sealE1Write(baseMessage(signer, keyring));
    const original = verifyWriteManifestEvent(sealed.mEvent);
    const forged = await signE1EventWithSigner(attacker, 'nstack-write-v1', JSON.parse(sealed.mEvent.content).map((v, i) => (i === 4 ? attacker.pubkeyHex : v)), sealed.mEvent.created_at);
    expect(verifyWriteManifestEvent(forged).content_digest).toBe(original.content_digest);
    const result = await openE1Record({
      family: 'message', metadataE1: { ...metadataFor(sealed), m_event: forged }, route: routeFor(sealed), keyring, expectedAuthorPubkey: signer.pubkeyHex,
    });
    expect(result.state).toBe(E1_ROW_STATES.VERIFY_FAILED);
  });

  it('refuses stale epochs: sealing uses the active epoch, history stays readable and custody never rolls back', async () => {
    const signer = makeSigner();
    const issuerSecret = generateSecretKey();
    const keyring = await makeKeyStore(signer.pubkeyHex, { issuerSecret });
    const historical = await sealE1Write(baseMessage(signer, keyring));
    expect(historical.header.epoch).toBe('1');
    const backupAtEpoch1 = await keyring.exportRecoveryBackup(WS, BACKUP_PASSPHRASE);
    await rotateCustody(keyring, WS, issuerSecret);
    const sealed = await sealE1Write(baseMessage(signer, keyring));
    expect(sealed.header).toMatchObject({ epoch: '2', policy_generation: '2' });
    expect(sealed.header.key_id).not.toBe(historical.header.key_id);
    // History stays readable: an epoch-1 write still opens after rotation to epoch 2.
    expect((await openE1Record({ family: 'message', metadataE1: metadataFor(historical), route: routeFor(historical), keyring })).state).toBe(E1_ROW_STATES.DECRYPTED);
    // Custody refuses to restore an older head over the verified floor.
    await expect(keyring.importRecoveryBackup(backupAtEpoch1, BACKUP_PASSPHRASE)).rejects.toMatchObject({ code: expect.stringMatching(/stale_epoch|idempotency_conflict/) });
    expect(await keyring.getActiveEpoch(WS)).toMatchObject({ epoch: '2' });
  });

  it('custody refuses a container whose key id does not match the held key for the active epoch (G6)', async () => {
    const keyring = await makeKeyStore('b'.repeat(64));
    const context = {
      workspace_uuid: WS, app_namespace: 'flightdeck', family: 'message', record_uuid: crypto.randomUUID(), revision_write_uuid: crypto.randomUUID(),
      purpose: 'record', channel_uuid: C.channel_uuid, thread_uuid: '', scope_uuid: C.scope_uuid, parent_family: '', parent_record_uuid: '', thread_mode: 'none',
    };
    const sealed = await keyring.sealContent({ ...context, plaintext: new TextEncoder().encode('{}') });
    const open = (keyId) => keyring.openContent({ workspace_uuid: WS, epoch: sealed.header.epoch, key_id: keyId, containerBytes: sealed.containerBytes, expectedContext: context, expectedContentDigest: sealed.contentDigest });
    expect((await open(sealed.header.key_id)).plaintext).toBeInstanceOf(Uint8Array);
    await expect(open(crypto.randomUUID())).rejects.toMatchObject({ code: 'invalid_e1_envelope' });
  });

  it('device custody never exposes key bytes, binds keys to the identity and refuses tampered backups', async () => {
    const held = await makeKeyStore('b'.repeat(64));
    const status = await held.status(WS);
    expect(status).toMatchObject({ state: 'unlocked', active_epoch: '1', held_epochs: ['1'] });
    expect(Object.keys(status)).not.toContain('keyBytes');
    expect(typeof held.withEpochKey).toBe('undefined');
    expect(typeof held.installVerifiedEpochKeys).toBe('undefined');
    const backup = await held.exportRecoveryBackup(WS, BACKUP_PASSPHRASE);
    const [header, ct] = JSON.parse(backup);
    const flipped = ct.slice(0, -2) + (ct.at(-2) === 'A' ? 'B' : 'A') + ct.at(-1);
    const fresh = await shareCustodyByBackup(held, WS, 'd'.repeat(64));
    await fresh.unlock('e'.repeat(64));
    await expect(fresh.importRecoveryBackup(JSON.stringify([header, flipped]), BACKUP_PASSPHRASE)).rejects.toThrow();
    await expect(fresh.importRecoveryBackup(backup, 'wrong passphrase!!')).rejects.toThrow();
    // Another identity on the same device cannot use the first identity's keys.
    await held.unlock('c'.repeat(64));
    await expect(held.getActiveEpoch(WS)).rejects.toMatchObject({ code: 'missing_epoch_key' });
  });

  it('a bot mentioned as a person gets no instruction; the same bot as an agent gets exactly one recipient', async () => {
    const signer = makeSigner();
    const bot = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const asPerson = await sealE1Write(baseMessage(signer, keyring, {
      payload: { body: `hi @[Bot](mention:person:${bot.npub})`, mentions: [{ type: 'person', npub: bot.npub, label: 'Bot' }] },
    }));
    expect(asPerson.recipients).toEqual([]);
    expect(verifyWriteManifestEvent(asPerson.mEvent).notify_pubkeys).toEqual([bot.pubkeyHex]);
    const asAgent = await sealE1Write(baseMessage(signer, keyring, {
      payload: { body: `hi @[Bot](mention:agent:${bot.npub})`, mentions: [{ type: 'agent', npub: bot.npub, label: 'Bot' }] },
    }));
    expect(asAgent.recipients).toEqual([['agent', bot.pubkeyHex, 'explicit_mention', '']]);
    expect(verifyWriteManifestEvent(asAgent.mEvent).notify_pubkeys).toEqual([]);
  });

  it('notifies humans label-free via M[10] and instructs agents only through same-author explicit mentions', async () => {
    const signer = makeSigner();
    const human = makeSigner();
    const agent = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const sealed = await sealE1Write(baseMessage(signer, keyring, {
      payload: {
        body: `ping @[Helper](mention:agent:${agent.npub}) and @[Pal](mention:person:${human.npub})`,
        mentions: [{ type: 'person', npub: human.npub, label: 'Pal' }, { type: 'agent', npub: agent.npub, label: 'Helper' }],
      },
    }));
    const manifest = verifyWriteManifestEvent(sealed.mEvent);
    expect(manifest.notify_pubkeys).toEqual([human.pubkeyHex]);
    expect(sealed.recipients).toEqual([['agent', agent.pubkeyHex, 'explicit_mention', '']]);
    expect(sealed.mEvent.content).not.toContain('Pal');
    const iEvent = await signE1Instruction({ mEvent: sealed.mEvent, recipients: sealed.recipients, signer });
    expect(iEvent.kind).toBe(9339);
    expect(JSON.parse(iEvent.content)[25]).toBe('');
    await expect(signE1Instruction({ mEvent: sealed.mEvent, recipients: sealed.recipients, signer: human })).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
  });

  it('refuses unsupported families and attachments before any send', async () => {
    const signer = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    await expect(sealE1Write(baseMessage(signer, keyring, { family: 'comment' }))).rejects.toMatchObject({ code: 'unsupported_crypto_capability', preserveDraft: true });
    await expect(sealE1Write(baseMessage(signer, keyring, { payload: { body: 'x', attachments: [{ id: 'f' }] } }))).rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
  });

  it('rejects a signer that returns another identity or alters the template', async () => {
    const signer = makeSigner();
    const other = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const swapped = { pubkeyHex: signer.pubkeyHex, signEvent: other.signEvent };
    await expect(sealE1Write(baseMessage(swapped, keyring))).rejects.toMatchObject({ code: 'authority_changed' });
    const altering = { pubkeyHex: signer.pubkeyHex, signEvent: (t) => signer.signEvent({ ...t, content: t.content.replace('create', 'update') }) };
    await expect(sealE1Write(baseMessage(altering, keyring))).rejects.toMatchObject({ code: 'invalid_e1_envelope' });
  });

  it('seals documents as binary doc-body containers that require an uploaded object', async () => {
    const signer = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const sealed = await sealE1Write({
      family: 'document', workspaceId: WS, recordUuid: crypto.randomUUID(), operation: 'create',
      channelUuid: C.channel_uuid, scopeUuid: C.scope_uuid, threadMode: 'none',
      payload: { title: `Plan ${CANARY}`, body: `# Heading\n${CANARY}` }, keyring, signer,
    });
    expect(sealed.header.purpose).toBe('doc-body');
    expect(new TextDecoder('latin1').decode(sealed.containerBytes.slice(0, 8))).toBe('NSTKE1B!');
    expect(new TextDecoder('latin1').decode(sealed.containerBytes)).not.toContain(CANARY);
    expect(() => e1RequestEnvelope(sealed)).toThrow(/uploaded first/);
    const envelope = e1RequestEnvelope(sealed, { storageObjectId: crypto.randomUUID() });
    expect(envelope.container_b64url).toBeUndefined();
    const opened = await openE1Record({
      family: 'document', metadataE1: { m_event: sealed.mEvent, storage_object_id: envelope.storage_object_id }, route: routeFor(sealed), keyring, containerBytes: sealed.containerBytes,
    });
    expect(opened.payload).toMatchObject({ title: `Plan ${CANARY}`, body: `# Heading\n${CANARY}` });
  });

  it('updates bind the previous revision and base row version', async () => {
    const signer = makeSigner();
    const keyring = await makeKeyStore(signer.pubkeyHex);
    const first = await sealE1Write(baseMessage(signer, keyring, { family: 'task', threadMode: 'none', threadUuid: '', payload: { title: 'T', description: '' } }));
    const second = await sealE1Write({
      ...baseMessage(signer, keyring, { family: 'task', threadMode: 'none', threadUuid: '' }),
      recordUuid: first.header.record_uuid, operation: 'update', previousRevisionId: first.revisionWriteUuid, baseRowVersion: 3,
      payload: { title: 'T2', description: 'more' },
    });
    const manifest = verifyWriteManifestEvent(second.mEvent);
    expect(manifest).toMatchObject({ operation: 'update', previous_revision_id: first.revisionWriteUuid, base_row_version: '3' });
    expect(second.revisionWriteUuid).not.toBe(first.revisionWriteUuid);
  });
});
