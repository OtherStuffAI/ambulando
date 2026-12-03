import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import Dexie from 'dexie';
import fixture from '../src/e1/vendor/workspace-e1-fixture-subset.json';
import { createWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { makeCustodyStore, makeCustodyWithWorkspace, rotateCustody, shareCustodyByBackup } from './helpers/e1-custody.js';
import { encodeBase64Url, parseInstructionEvent, verifyInstructionEvent, verifyWriteManifestEvent } from '../src/e1/sdk.js';
import { runE1DecryptPass, decryptE1DocumentForHydration, quarantineUnsignedE1Rows } from '../src/e1/materialize.js';
import { isE1WorkspaceExpectedSync, primeE1Expectations, primeE1ExpectationsForStore, resetE1ExpectationCacheForTests } from '../src/e1/workspace-mode.js';
import { runE1PassAfterMaterialization, resetE1WorkerPassForTests } from '../src/e1/worker-pass.js';
import { lockE1Custody, purgeE1PlaintextForStoreSignOut } from '../src/e1/purge.js';
import { reconcileE1InstructionReceipts } from '../src/e1/instruction-receipts.js';
import { mapPgDocToLocal, mapPgMessageToLocal, mapPgTaskToLocal } from '../src/pg-read-hydrator.js';
import { E1Refusal, E1_ROW_STATES, e1RowStateNotice } from '../src/e1/errors.js';

const C = fixture.constants;
const WS = C.workspace_uuid;
const SCOPE = C.scope_uuid;
const CHANNEL = C.channel_uuid;
const CANARY = 'CANARY-e1-9b1d-never-on-the-wire';
const PLACEHOLDER = '[encrypted]';

const runtime = vi.hoisted(() => ({ mode: { encrypted: false }, signer: null, refresh: null }));

// The verified refresh (syncE1WorkspaceAccess, covered in e1-governance tests) is a local double:
// by default it reports the device's verified active epoch; tests install a roll or a refusal.
vi.mock('../src/e1/runtime.js', () => ({
  resolveE1WriteMode: vi.fn(async () => runtime.mode),
  getE1Signer: vi.fn(async () => runtime.signer),
  refreshE1WriteAuthority: vi.fn(async (context, { keyring }) => {
    if (runtime.refresh) await runtime.refresh(context, keyring);
    return { status: await keyring.status(context.workspaceId), active: await keyring.getActiveEpoch(context.workspaceId) };
  }),
}));

vi.mock('../src/api.js', () => ({
  completeStorageObject: vi.fn(async () => ({})),
  createTowerPgChannelDoc: vi.fn(),
  createTowerPgChannelMessage: vi.fn(),
  createTowerPgChannelTask: vi.fn(),
  createTowerPgDocComment: vi.fn(),
  createTowerPgTaskComment: vi.fn(),
  createTowerPgChannelAudioNote: vi.fn(),
  createTowerPgChannelFile: vi.fn(),
  createTowerPgChannelFileFolder: vi.fn(),
  createTowerPgThreadBranch: vi.fn(),
  deleteTowerPgDoc: vi.fn(),
  deleteTowerPgMessage: vi.fn(),
  deleteTowerPgTask: vi.fn(),
  deleteTowerPgThread: vi.fn(),
  getTowerPgE1Receipt: vi.fn(),
  getTowerPgMessage: vi.fn(),
  submitTowerPgE1Instruction: vi.fn(),
  getTowerPgThread: vi.fn(),
  moveTowerPgDoc: vi.fn(),
  moveTowerPgTask: vi.fn(),
  prepareTowerPgStorageObject: vi.fn(),
  requestTowerPgContext: vi.fn(),
  updateTowerPgDoc: vi.fn(),
  updateTowerPgDocComment: vi.fn(),
  updateTowerPgFile: vi.fn(),
  updateTowerPgMessage: vi.fn(),
  updateTowerPgTask: vi.fn(),
  updateTowerPgTaskState: vi.fn(),
  updateTowerPgThread: vi.fn(),
  uploadStorageObject: vi.fn(async () => ({})),
}));

vi.mock('../src/message-instruction-signatures.js', () => ({
  buildAgentInstructionSignature: vi.fn(() => Promise.resolve({ signed_event_id: 'signature-1' })),
}));

const adapter = await import('../src/pg-write-adapter.js');
const api = await import('../src/api.js');

const docBody = (content) => JSON.stringify({ format: 'document_content_v1', content_model: { content, content_format: 'markdown', content_blocks: [] } });

function makeSigner() {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { pubkeyHex, npub: nip19.npubEncode(pubkeyHex), signEvent: async (template) => finalizeEvent(template, secret) };
}

let dbCounter = 0;
// One workspace created per test through a real shared-keyring genesis. Every
// member device receives the same keys through the supported recovery path.
const ISSUER = generateSecretKey();
let origin = null;
async function workspaceOrigin() {
  origin ||= await makeCustodyWithWorkspace(getPublicKey(ISSUER), WS, { issuerSecret: ISSUER });
  return origin;
}

async function keyStoreFor(identity, { keys = true, dbName = `e1-int-${Date.now()}-${dbCounter++}` } = {}) {
  if (keys) return shareCustodyByBackup(await workspaceOrigin(), WS, identity, { store: makeCustodyStore({ dbName }) });
  const store = makeCustodyStore({ dbName });
  await store.unlock(identity);
  await store.markEncryptedObserved(WS);
  return store;
}

function store(session) {
  return {
    backendUrl: 'https://tower.example',
    workspaceOwnerNpub: session.npub,
    session: { npub: session.npub },
    selectedChannelId: CHANNEL,
    channels: [{ record_id: CHANNEL, scope_id: SCOPE, scope_l1_id: SCOPE, record_state: 'active' }],
    currentWorkspace: {
      workspaceId: WS,
      workspaceOwnerNpub: session.npub,
      directHttpsUrl: 'https://tower.example',
      appNpub: 'flightdeck_pg',
      pgBackendMode: true,
    },
  };
}

// Emulates the ENC-03 draft admission echo: verifies M, stores placeholders and returns metadata.e1.
function serverEcho(family, body, extra = {}) {
  const manifest = verifyWriteManifestEvent(body.e1.m_event);
  const h = manifest.header;
  return {
    id: h.record_uuid,
    workspace_id: h.workspace_uuid,
    scope_id: h.scope_uuid,
    channel_id: h.channel_uuid,
    row_version: manifest.operation === 'create' ? 1 : Number(manifest.base_row_version) + 1,
    created_by_actor_npub: nip19.npubEncode(manifest.author_pubkey),
    metadata: {
      e1: {
        v: 1,
        family,
        record_uuid: h.record_uuid,
        revision_write_uuid: h.revision_write_uuid,
        content_digest: manifest.content_digest,
        epoch: h.epoch,
        key_id: h.key_id,
        policy_generation: h.policy_generation,
        m_event: body.e1.m_event,
        ...(body.e1.container_b64url ? { container_b64url: body.e1.container_b64url } : { storage_object_id: body.e1.storage_object_id }),
        notify_pubkeys: manifest.notify_pubkeys,
      },
    },
    ...extra,
  };
}

const allRequestText = () => JSON.stringify(Object.values(api).filter((fn) => fn?.mock).flatMap((fn) => fn.mock.calls));

describe('E1 pilot through the existing Tower write adapter', () => {
  let author;
  let keyring;

  beforeEach(async () => {
    const db = openWorkspaceDb(`e1-pg-int-${dbCounter++}`);
    await db.open();
    vi.clearAllMocks();
    // The mapper expectation cache is module state; every test starts from a fresh device.
    resetE1ExpectationCacheForTests();
    origin = null;
    author = makeSigner();
    keyring = await keyStoreFor(author.pubkeyHex);
    runtime.mode = { encrypted: true, keyring };
    runtime.signer = author;
    runtime.refresh = null;
  });

  it('sends encrypted messages with ciphertext only and keeps the plaintext locally', async () => {
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => {
      const message = serverEcho('message', body, { body: PLACEHOLDER, thread_id: verifyWriteManifestEvent(body.e1.m_event).header.thread_uuid });
      return { message, thread: { id: message.thread_id, source_message_id: message.id } };
    });
    const recordId = crypto.randomUUID();
    const accepted = await adapter.createTowerPgMessageFromLocal(store(author), {
      record_id: recordId, channel_id: CHANNEL, body: `Plan ${CANARY}`, pg_thread_title: `Title ${CANARY}`,
    });
    const [, , body] = api.createTowerPgChannelMessage.mock.calls[0];
    expect(Object.keys(body).sort()).toEqual(['create_thread', 'e1', 'expected_policy_generation']);
    expect(body.expected_policy_generation).toBe(1);
    expect(allRequestText()).not.toContain(CANARY);
    expect(allRequestText()).not.toContain('message_signature');
    expect(accepted).toMatchObject({ record_id: recordId, body: `Plan ${CANARY}`, e1_state: 'decrypted' });
    expect(accepted.title).toBe(`Title ${CANARY}`);
    expect(accepted.e1_revision.thread_mode).toBe('root');
  });

  it('freezes the encrypted outbox command and resends identical bytes after a lost ack', async () => {
    const db = openWorkspaceDb('e1-outbox');
    await db.open();
    const recordId = crypto.randomUUID();
    const pending = {
      record_id: recordId, channel_id: CHANNEL, body: `Draft ${CANARY}`, sender_npub: author.npub,
      pg_backend: true, pg_client_request_id: 'req-1', pg_workspace_id: WS, parent_message_id: null,
      pg_thread_id: null, thread_id: null, pg_client_record_id: recordId,
    };
    await db.chat_messages.put(pending);
    api.createTowerPgChannelMessage.mockRejectedValueOnce(Object.assign(new Error('network'), { status: 0 }));
    const s = store(author);
    await expect(adapter.createTowerPgMessageFromLocal(s, pending)).rejects.toThrow('network');
    const frozen = (await db.chat_messages.get(recordId)).pg_create_command;
    expect(frozen.e1.record_uuid).toBe(recordId);
    expect(frozen.json).not.toContain(CANARY);

    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({ message: serverEcho('message', body, { body: PLACEHOLDER }) }));
    await adapter.createTowerPgMessageFromLocal(s, pending);
    const [first, second] = api.createTowerPgChannelMessage.mock.calls.map((call) => JSON.stringify(call[2]));
    expect(second).toBe(first);

    // A changed local body can never be delivered under the frozen ciphertext.
    await db.chat_messages.update(recordId, { body: 'edited' });
    await expect(adapter.createTowerPgMessageFromLocal(s, { ...pending, body: 'edited' })).rejects.toThrow(/differs from its original message/);
  });

  it('re-encrypts a kept draft under the new epoch after a stale_epoch rejection', async () => {
    const db = openWorkspaceDb('e1-stale');
    await db.open();
    const recordId = crypto.randomUUID();
    const pending = {
      record_id: recordId, channel_id: CHANNEL, body: `Draft ${CANARY}`, sender_npub: author.npub,
      pg_backend: true, pg_client_request_id: 'req-stale', pg_workspace_id: WS, parent_message_id: null,
      pg_thread_id: null, thread_id: null, pg_client_record_id: recordId,
    };
    await db.chat_messages.put(pending);
    api.createTowerPgChannelMessage.mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409, code: 'stale_epoch' }));
    // Reconciliation first: the author-scoped receipt store has no receipt for this operation.
    api.getTowerPgE1Receipt.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 }));
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch', preserveDraft: true });
    const firstEvent = api.createTowerPgChannelMessage.mock.calls[0][2].e1.m_event;
    const firstM = verifyWriteManifestEvent(firstEvent);
    expect(api.getTowerPgE1Receipt).toHaveBeenCalledWith(WS, firstM.operation_uuid, expect.any(Object));
    const kept = await db.chat_messages.get(recordId);
    expect(kept.body).toBe(`Draft ${CANARY}`);
    expect(kept.pg_create_command).toBeNull();
    expect(kept.pg_e1_superseded).toEqual({ thread_uuid: firstM.header.thread_uuid, attempts: [{ m_event_id: firstEvent.id, operation_uuid: firstM.operation_uuid }] });

    // A verified roll moves to epoch 2; the retry seals fresh revision/operation ids under it.
    await rotateCustody(keyring, WS, ISSUER);
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({ message: serverEcho('message', body, { body: PLACEHOLDER }) }));
    await adapter.createTowerPgMessageFromLocal(store(author), { ...pending, pg_e1_superseded: kept.pg_e1_superseded });
    const [first, second] = api.createTowerPgChannelMessage.mock.calls.map((call) => verifyWriteManifestEvent(call[2].e1.m_event));
    expect(first.header.epoch).toBe('1');
    expect(second.header.epoch).toBe('2');
    expect(second.header.revision_write_uuid).not.toBe(first.header.revision_write_uuid);
    expect(second.operation_uuid).not.toBe(first.operation_uuid);
    expect(second.header.record_uuid).toBe(recordId);
    // Same record and thread ids, so a late-landing first attempt can only collide, never duplicate.
    expect(second.header.thread_uuid).toBe(first.header.thread_uuid);
  });

  function pendingMessage(body, extra = {}) {
    const recordId = crypto.randomUUID();
    return {
      record_id: recordId, channel_id: CHANNEL, body, sender_npub: author.npub,
      pg_backend: true, pg_client_request_id: `req-${recordId}`, pg_workspace_id: WS, parent_message_id: null,
      pg_thread_id: null, thread_id: null, pg_client_record_id: recordId, ...extra,
    };
  }

  // Emulates the ENC-03 server: records keyed by client-allocated id plus author-scoped receipts.
  function fakeMessageServer({ receiptFirst }) {
    const stored = new Map();
    const receipts = new Map();
    let epoch = '1';
    const server = {
      stored,
      roll: () => { epoch = '2'; },
      post: async (_ws, _channel, body) => {
        const manifest = verifyWriteManifestEvent(body.e1.m_event);
        const receipt = receipts.get(manifest.operation_uuid);
        if (receiptFirst && receipt?.m_event_id === body.e1.m_event.id) return { message: stored.get(receipt.record_uuid), e1_receipts: { content: { ...receipt, replayed: true } } };
        if (manifest.header.epoch !== epoch) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_epoch' });
        if (stored.has(manifest.header.record_uuid)) throw Object.assign(new Error('conflict'), { status: 409, code: 'record_id_conflict' });
        const message = serverEcho('message', body, { body: PLACEHOLDER, thread_id: manifest.header.thread_uuid });
        stored.set(message.id, message);
        receipts.set(manifest.operation_uuid, { status: 'accepted', operation_uuid: manifest.operation_uuid, m_event_id: body.e1.m_event.id, record_uuid: message.id });
        return { message, e1_receipts: { content: receipts.get(manifest.operation_uuid) } };
      },
      receipt: async (_ws, operationUuid) => {
        if (!receipts.has(operationUuid)) throw Object.assign(new Error('missing'), { status: 404 });
        return { content_receipt: receipts.get(operationUuid), instruction_receipt: null };
      },
      get: async (_ws, id) => {
        if (!stored.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
        return { message: stored.get(id) };
      },
    };
    return server;
  }

  for (const receiptFirst of [false, true]) {
    it(`accepted write with a lost ack, then an epoch roll: the retry reconciles the SAME operation (receiptFirst=${receiptFirst})`, async () => {
      const db = openWorkspaceDb(`e1-lostack-${receiptFirst}`);
      await db.open();
      const server = fakeMessageServer({ receiptFirst });
      const pending = pendingMessage(`Lost ack ${CANARY}`);
      await db.chat_messages.put(pending);
      api.createTowerPgChannelMessage.mockImplementationOnce(async (...args) => {
        await server.post(...args);
        throw Object.assign(new Error('network'), { status: 0 });
      });
      await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow('network');
      server.roll();
      api.createTowerPgChannelMessage.mockImplementation(server.post);
      api.getTowerPgMessage.mockImplementation(server.get);
      api.getTowerPgE1Receipt.mockImplementation(server.receipt);
      const accepted = await adapter.createTowerPgMessageFromLocal(store(author), pending);
      const sent = api.createTowerPgChannelMessage.mock.calls.map((call) => JSON.stringify(call[2]));
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(sent[0]);
      expect(server.stored.size).toBe(1);
      expect(api.getTowerPgE1Receipt).toHaveBeenCalledTimes(receiptFirst ? 0 : 1);
      expect(accepted).toMatchObject({ record_id: pending.record_id, e1_state: 'decrypted', body: `Lost ack ${CANARY}` });
    });
  }

  it('stale_epoch reconciliation keeps the command when uncertain and never adopts a different receipt', async () => {
    const db = openWorkspaceDb('e1-reconcile-negative');
    await db.open();
    const pending = pendingMessage(`Other ${CANARY}`);
    await db.chat_messages.put(pending);
    api.createTowerPgChannelMessage.mockRejectedValue(Object.assign(new Error('stale'), { status: 409, code: 'stale_epoch' }));
    api.getTowerPgE1Receipt.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 0 }));
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    expect((await db.chat_messages.get(pending.record_id)).pg_create_command).not.toBeNull();
    api.getTowerPgE1Receipt.mockResolvedValueOnce({ content_receipt: { m_event_id: 'f'.repeat(64), record_uuid: pending.record_id } });
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow(/Recovery is required/);
    expect((await db.chat_messages.get(pending.record_id)).pg_create_command).not.toBeNull();
    // A record_id_conflict with no receipt of ours is never treated as our message.
    api.createTowerPgChannelMessage.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409, code: 'record_id_conflict' }));
    api.getTowerPgE1Receipt.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 }));
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow(/already used/);
    expect(api.getTowerPgMessage).not.toHaveBeenCalled();
  });

  const agent = () => {
    const pubkeyHex = makeSigner().pubkeyHex;
    return { pubkeyHex, mention: `@[Bot](mention:agent:${nip19.npubEncode(pubkeyHex)})` };
  };

  it('signs the agent instruction at first transmission, not when the command is frozen, and resends identical I', async () => {
    const db = openWorkspaceDb('e1-deferred-i');
    await db.open();
    const bot = agent();
    const pending = pendingMessage(`${bot.mention} please ${CANARY}`);
    await db.chat_messages.put(pending);
    const t0 = Date.UTC(2026, 11, 2, 12, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(t0);
      await expect(adapter.createTowerPgMessageFromLocal(store(author), pending, { assertCanSend: async () => { throw new Error('consent pending'); } }))
        .rejects.toThrow('consent pending');
      const frozen = (await db.chat_messages.get(pending.record_id)).pg_create_command;
      expect(JSON.parse(frozen.json).e1.i_event).toBeUndefined();
      expect(frozen.e1.i_event).toBeNull();
      expect(frozen.e1.recipients).toEqual([['agent', bot.pubkeyHex, 'explicit_mention', '']]);

      vi.setSystemTime(t0 + 10 * 60 * 1000);
      api.createTowerPgChannelMessage.mockRejectedValueOnce(Object.assign(new Error('network'), { status: 0 }));
      await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow('network');
      const firstI = api.createTowerPgChannelMessage.mock.calls[0][2].e1.i_event;
      expect(Number(parseInstructionEvent(firstI).created_seconds)).toBe(Math.floor((t0 + 600000) / 1000));
      expect((await db.chat_messages.get(pending.record_id)).pg_create_command.e1.i_event.id).toBe(firstI.id);

      api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({ message: serverEcho('message', body, { body: PLACEHOLDER }) }));
      await adapter.createTowerPgMessageFromLocal(store(author), pending);
      const [first, second] = api.createTowerPgChannelMessage.mock.calls.map((call) => JSON.stringify(call[2]));
      expect(second).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a terminal stale instruction and allows only an explicit parent-bound same-author resend', async () => {
    const bot = agent();
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({
      message: serverEcho('message', body, { body: PLACEHOLDER }),
      // ENC-03 split receipts: M committed, I terminally stale.
      e1_receipts: { content: { status: 'accepted' }, instruction: { status: 'instruction_stale', i_event_id: body.e1.i_event.id, admitted_recipients: [] } },
    }));
    const accepted = await adapter.createTowerPgMessageFromLocal(store(author), { record_id: crypto.randomUUID(), channel_id: CHANNEL, body: `${bot.mention} go` });
    const sentI = api.createTowerPgChannelMessage.mock.calls[0][2].e1.i_event;
    expect(accepted.e1_instruction).toMatchObject({ state: 'stale', instruction_uuid: parseInstructionEvent(sentI).instruction_uuid });

    // The resend goes to POST /encryption/instructions with only the new I.
    api.submitTowerPgE1Instruction.mockImplementation(async (_ws, body) => ({ instruction: { status: 'admitted', i_event_id: body.i_event.id } }));
    const resent = await adapter.resendTowerPgMessageInstructionFromLocal(store(author), accepted);
    const [ws, input] = api.submitTowerPgE1Instruction.mock.calls[0];
    expect(ws).toBe(WS);
    // Wire shape of Tower's POST …/encryption/instructions: the I plus its required policy fence (= I[17]).
    expect(Object.keys(input).sort()).toEqual(['expected_policy_generation', 'i_event']);
    expect(input.expected_policy_generation).toBe(Number(JSON.parse(input.i_event.content)[17]));
    const resend = verifyInstructionEvent(input.i_event, { writeEvent: accepted.pg_e1.m_event, currentPolicyGeneration: '4' });
    expect(resend.parent_instruction_uuid).toBe(parseInstructionEvent(sentI).instruction_uuid);
    expect(resend.author_pubkey).toBe(author.pubkeyHex);
    expect(resend.instruction_uuid).not.toBe(resend.parent_instruction_uuid);
    expect(resent.e1_instruction.state).toBe('admitted');

    // A resend that is itself stale is reported terminal again (409 with its receipt).
    api.submitTowerPgE1Instruction.mockImplementationOnce(async (_ws, body) => {
      throw Object.assign(new Error('stale'), { status: 409, code: 'instruction_stale', payload: { code: 'instruction_stale', instruction: { status: 'instruction_stale', i_event_id: body.i_event.id } } });
    });
    expect((await adapter.resendTowerPgMessageInstructionFromLocal(store(author), accepted)).e1_instruction.state).toBe('stale');

    // Never for uncertain or admitted (possibly completed) instructions.
    api.submitTowerPgE1Instruction.mockClear();
    for (const state of ['unconfirmed', 'admitted']) {
      await expect(adapter.resendTowerPgMessageInstructionFromLocal(store(author), { ...accepted, e1_instruction: { ...accepted.e1_instruction, state } }))
        .rejects.toMatchObject({ code: 'instruction_stale' });
    }
    expect(api.submitTowerPgE1Instruction).not.toHaveBeenCalled();
  });

  it('a resynced row keeps the stale instruction state for its author only, and ignores an unbound I', async () => {
    const bot = agent();
    let stored = null;
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => {
      stored = serverEcho('message', body, { body: PLACEHOLDER, thread_id: verifyWriteManifestEvent(body.e1.m_event).header.thread_uuid });
      stored.metadata.e1 = { ...stored.metadata.e1, i_event: body.e1.i_event, instruction_status: 'instruction_stale' };
      return { message: stored };
    });
    await adapter.createTowerPgMessageFromLocal(store(author), { record_id: crypto.randomUUID(), channel_id: CHANNEL, body: `${bot.mention} go` });
    const threadById = new Map([[stored.thread_id, { id: stored.thread_id, source_message_id: stored.id }]]);
    const db = new Dexie(`e1-instr-${dbCounter++}`);
    db.version(1).stores({ chat_messages: 'record_id', tasks: 'record_id', documents: 'record_id' });
    await db.chat_messages.put(mapPgMessageToLocal(stored, { threadById }));
    await runE1DecryptPass({ db, keyring, workspaceId: WS, readerHex: author.pubkeyHex });
    expect((await db.chat_messages.get(stored.id)).e1_instruction).toMatchObject({ state: 'stale' });

    const member = await keyStoreFor(makeSigner().pubkeyHex);
    await db.chat_messages.put(mapPgMessageToLocal(stored, { threadById }));
    await runE1DecryptPass({ db, keyring: member, workspaceId: WS, readerHex: member.currentIdentity() });
    expect((await db.chat_messages.get(stored.id)).e1_instruction).toBeNull();

    // An I bound to another manifest is never shown as this message's instruction.
    const otherBody = api.createTowerPgChannelMessage.mock.calls[0][2];
    const foreign = { ...stored, metadata: { e1: { ...stored.metadata.e1, i_event: { ...otherBody.e1.i_event, sig: '0'.repeat(128) } } } };
    await db.chat_messages.put(mapPgMessageToLocal(foreign, { threadById }));
    await runE1DecryptPass({ db, keyring, workspaceId: WS, readerHex: author.pubkeyHex });
    expect((await db.chat_messages.get(stored.id)).e1_instruction).toBeNull();
  });

  it('without a row echo, the author restores a stale instruction from the receipt keyed by M.operation_uuid', async () => {
    const bot = agent();
    let stored = null;
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => {
      stored = serverEcho('message', body, { body: PLACEHOLDER, thread_id: verifyWriteManifestEvent(body.e1.m_event).header.thread_uuid });
      return { message: stored, e1_receipts: { instruction: { status: 'instruction_stale', i_event_id: body.e1.i_event.id } } };
    });
    await adapter.createTowerPgMessageFromLocal(store(author), { record_id: crypto.randomUUID(), channel_id: CHANNEL, body: `${bot.mention} go` });
    const sent = api.createTowerPgChannelMessage.mock.calls[0][2];
    const manifest = verifyWriteManifestEvent(sent.e1.m_event);
    const iUuid = parseInstructionEvent(sent.e1.i_event).instruction_uuid;
    const threadById = new Map([[stored.thread_id, { id: stored.thread_id, source_message_id: stored.id }]]);
    const db = openWorkspaceDb(`e1-receipt-lookup-${dbCounter++}`);
    await db.open();
    await db.chat_messages.put(mapPgMessageToLocal(stored, { threadById }));
    await runE1DecryptPass({ db, keyring, workspaceId: WS, readerHex: author.pubkeyHex });
    expect(await db.chat_messages.get(stored.id)).toMatchObject({ e1_instruction: null, e1_instruction_lookup: 'pending' });

    await primeE1Expectations(author.npub, { store: keyring });
    const getReceipt = vi.fn(async (operationUuid) => ({
      content_receipt: { m_event_id: sent.e1.m_event.id, operation_uuid: operationUuid },
      instruction_receipt: { status: 'instruction_stale', instruction_uuid: iUuid, i_event_id: sent.e1.i_event.id, m_event_id: sent.e1.m_event.id },
    }));
    expect(await reconcileE1InstructionReceipts(store(author), { getReceipt, db })).toBe(1);
    expect(getReceipt).toHaveBeenCalledWith(manifest.operation_uuid);
    expect(await db.chat_messages.get(stored.id)).toMatchObject({
      e1_instruction_lookup: null,
      e1_instruction: { state: 'stale', instruction_uuid: iUuid, recipients: [['agent', bot.pubkeyHex, 'explicit_mention', '']] },
    });
    // Resolved once: no further lookups.
    expect(await reconcileE1InstructionReceipts(store(author), { getReceipt, db })).toBe(0);

    // A receipt for another manifest, or none at all, never invents a resendable state.
    for (const answer of [
      async () => ({ content_receipt: { m_event_id: 'f'.repeat(64) }, instruction_receipt: { status: 'instruction_stale', m_event_id: 'f'.repeat(64) } }),
      async () => { throw Object.assign(new Error('missing'), { status: 404 }); },
    ]) {
      await db.chat_messages.update(stored.id, { e1_instruction: null, e1_instruction_lookup: 'pending' });
      await reconcileE1InstructionReceipts(store(author), { getReceipt: answer, db });
      expect(await db.chat_messages.get(stored.id)).toMatchObject({ e1_instruction: null, e1_instruction_lookup: null });
    }
    // Other readers never look up someone else's instruction receipts.
    const member = await keyStoreFor(makeSigner().pubkeyHex);
    await db.chat_messages.put(mapPgMessageToLocal(stored, { threadById }));
    await runE1DecryptPass({ db, keyring: member, workspaceId: WS, readerHex: member.currentIdentity() });
    expect((await db.chat_messages.get(stored.id)).e1_instruction_lookup).toBeNull();
  });

  it('marks an instruction unconfirmed when the stored row does not echo it', async () => {
    const bot = agent();
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({ message: serverEcho('message', body, { body: PLACEHOLDER }) }));
    const accepted = await adapter.createTowerPgMessageFromLocal(store(author), { record_id: crypto.randomUUID(), channel_id: CHANNEL, body: `${bot.mention} go` });
    expect(accepted.e1_instruction.state).toBe('unconfirmed');
  });

  // --- Key changed on another device while a message waited to send (WEB44) ---

  // Tower's fences in order: policy generation CAS (authority_changed), then the active epoch
  // (stale_epoch); author receipts answer lost acknowledgements.
  function fakeRotatingServer() {
    const stored = new Map();
    const receipts = new Map();
    const instructions = [];
    let generation = 1;
    const server = {
      stored, instructions,
      rollTo: (next) => { generation = next; },
      post: async (_ws, _channel, body) => {
        const manifest = verifyWriteManifestEvent(body.e1.m_event);
        if (body.expected_policy_generation !== generation) throw Object.assign(new Error('workspace encryption policy changed or writes are paused'), { status: 409, code: 'authority_changed' });
        if (manifest.header.policy_generation !== String(generation)) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_epoch' });
        if (stored.has(manifest.header.record_uuid)) throw Object.assign(new Error('conflict'), { status: 409, code: 'record_id_conflict' });
        const message = serverEcho('message', body, { body: PLACEHOLDER, thread_id: manifest.header.thread_uuid });
        stored.set(message.id, message);
        const content = { status: 'accepted', operation_uuid: manifest.operation_uuid, m_event_id: body.e1.m_event.id, record_uuid: message.id };
        receipts.set(manifest.operation_uuid, content);
        let instruction = null;
        if (body.e1.i_event) {
          const parsed = parseInstructionEvent(body.e1.i_event);
          instruction = { status: 'admitted', instruction_uuid: parsed.instruction_uuid, i_event_id: body.e1.i_event.id, m_event_id: body.e1.m_event.id };
          instructions.push(instruction);
        }
        return { message, e1_receipts: { content, instruction } };
      },
      submitInstruction: async (_ws, body) => {
        const parsed = parseInstructionEvent(body.i_event);
        const replay = instructions.find((entry) => entry.i_event_id === body.i_event.id);
        if (replay) return { instruction: { ...replay, replayed: true } };
        if (body.expected_policy_generation !== generation) throw Object.assign(new Error('workspace encryption policy changed or writes are paused'), { status: 409, code: 'authority_changed' });
        if (instructions.some((entry) => entry.m_event_id === parsed.m_event_id)) throw Object.assign(new Error('already'), { status: 409, code: 'idempotency_conflict' });
        const instruction = { status: 'admitted', instruction_uuid: parsed.instruction_uuid, i_event_id: body.i_event.id, m_event_id: parsed.m_event_id };
        instructions.push(instruction);
        return { instruction };
      },
      receipt: async (_ws, operationUuid) => {
        const content = receipts.get(operationUuid);
        if (!content) throw Object.assign(new Error('missing'), { status: 404 });
        return { content_receipt: content, instruction_receipt: instructions.find((entry) => entry.m_event_id === content.m_event_id) || null };
      },
      get: async (_ws, id) => ({ message: stored.get(id) }),
    };
    api.createTowerPgChannelMessage.mockImplementation(server.post);
    api.submitTowerPgE1Instruction.mockImplementation(server.submitInstruction);
    api.getTowerPgE1Receipt.mockImplementation(server.receipt);
    api.getTowerPgMessage.mockImplementation(server.get);
    return server;
  }

  // Offline compose at generation 1, then another device rolls the key (generation 2) and this device
  // reconnects: the first delivery attempt is definitely refused by the generation fence.
  async function composeThenRollElsewhere(db, server, body) {
    const pending = pendingMessage(body);
    await db.chat_messages.put(pending);
    api.createTowerPgChannelMessage.mockImplementationOnce(async () => { throw Object.assign(new Error('offline'), { status: 0 }); });
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow('offline');
    server.rollTo(2);
    return pending;
  }

  const sentBodies = () => api.createTowerPgChannelMessage.mock.calls.map((call) => call[2]);
  const retryFromRow = async (db, pending) => adapter.createTowerPgMessageFromLocal(store(author), { ...pending, ...(await db.chat_messages.get(pending.record_id)) });

  it('after another device rolls the key, the kept message is re-sealed once under the new key and its agent request is held back', async () => {
    const db = openWorkspaceDb(`e1-roll-elsewhere-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} summarise ${CANARY}`);
    const original = sentBodies()[0];
    expect(original.e1.i_event).toBeDefined();
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER);

    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch', preserveDraft: true });
    const kept = await db.chat_messages.get(pending.record_id);
    expect(kept.body).toBe(`${bot.mention} summarise ${CANARY}`);
    expect(kept.pg_create_command).toBeNull();
    const firstM = verifyWriteManifestEvent(original.e1.m_event);
    expect(kept.pg_e1_superseded.attempts).toEqual([{ m_event_id: original.e1.m_event.id, operation_uuid: firstM.operation_uuid }]);

    const accepted = await retryFromRow(db, pending);
    const resealed = sentBodies().at(-1);
    const m2 = verifyWriteManifestEvent(resealed.e1.m_event);
    expect(resealed.expected_policy_generation).toBe(2);
    expect(m2.header).toMatchObject({ epoch: '2', policy_generation: '2', record_uuid: pending.record_id, thread_uuid: firstM.header.thread_uuid });
    // Content only: no instruction is signed or sent with the re-sealed message, and the old I never runs.
    expect(resealed.e1.i_event).toBeUndefined();
    expect(server.instructions).toEqual([]);
    expect(server.stored.size).toBe(1);
    expect(allRequestText()).not.toContain(CANARY);
    expect(accepted).toMatchObject({ e1_state: 'decrypted', body: `${bot.mention} summarise ${CANARY}` });
    expect(accepted.e1_instruction).toEqual({ state: 'withheld', m_event_id: resealed.e1.m_event.id, recipients: [['agent', bot.pubkeyHex, 'explicit_mention', '']] });
    // Local and distinct from a server receipt: nothing claims an instruction id.
    expect(accepted.e1_instruction.i_event_id).toBeUndefined();
    const record = (await db.sync_state.get(`e1-withheld-instruction:${pending.record_id}`)).value;
    expect(record).toMatchObject({ m_event_id: resealed.e1.m_event.id, author_pubkey: author.pubkeyHex, i_event: null });
  });

  it('an ordinary message without an agent mention is re-sealed transparently with no notice', async () => {
    const db = openWorkspaceDb(`e1-roll-plain-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const pending = await composeThenRollElsewhere(db, server, `Plain ${CANARY}`);
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER);
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    const accepted = await retryFromRow(db, pending);
    expect(verifyWriteManifestEvent(sentBodies().at(-1).e1.m_event).header.epoch).toBe('2');
    expect(accepted.e1_instruction).toBeNull();
    expect(await db.sync_state.get(`e1-withheld-instruction:${pending.record_id}`)).toBeUndefined();
  });

  it('an original attempt accepted with a lost acknowledgement is adopted: no refresh, re-seal or second instruction', async () => {
    const db = openWorkspaceDb(`e1-roll-lostack-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = pendingMessage(`${bot.mention} go ${CANARY}`);
    await db.chat_messages.put(pending);
    api.createTowerPgChannelMessage.mockImplementationOnce(async (...args) => {
      await server.post(...args);
      throw Object.assign(new Error('network'), { status: 0 });
    });
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toThrow('network');
    server.rollTo(2);
    const refresh = vi.fn();
    runtime.refresh = refresh;
    const accepted = await adapter.createTowerPgMessageFromLocal(store(author), pending);
    expect(sentBodies()).toHaveLength(2);
    expect(JSON.stringify(sentBodies()[1])).toBe(JSON.stringify(sentBodies()[0]));
    expect(refresh).not.toHaveBeenCalled();
    expect(server.stored.size).toBe(1);
    expect(server.instructions).toHaveLength(1);
    expect(accepted.e1_instruction).toMatchObject({ state: 'admitted', i_event_id: sentBodies()[0].e1.i_event.id });
  });

  it('Ask again signs exactly one initial instruction at the current generation, persisted before sending and retried byte-identically', async () => {
    const db = openWorkspaceDb(`e1-roll-ask-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} please ${CANARY}`);
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER);
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    runtime.refresh = null;
    const accepted = await retryFromRow(db, pending);
    const row = { ...accepted, pg_workspace_id: WS };

    // Lost response on the first Ask again: the I was persisted before transmission.
    api.submitTowerPgE1Instruction.mockImplementationOnce(async (...args) => {
      await server.submitInstruction(...args);
      throw Object.assign(new Error('network'), { status: 0 });
    });
    await expect(adapter.resendTowerPgMessageInstructionFromLocal(store(author), row, { db })).rejects.toThrow('network');
    const persisted = (await db.sync_state.get(`e1-withheld-instruction:${pending.record_id}`)).value.i_event;
    const [, firstInput] = api.submitTowerPgE1Instruction.mock.calls[0];
    expect(firstInput.i_event.id).toBe(persisted.id);
    const instruction = verifyInstructionEvent(firstInput.i_event, { writeEvent: accepted.pg_e1.m_event });
    expect(instruction).toMatchObject({ parent_instruction_uuid: '', policy_generation: '2', author_pubkey: author.pubkeyHex });
    expect(firstInput.expected_policy_generation).toBe(2);

    const asked = await adapter.resendTowerPgMessageInstructionFromLocal(store(author), row, { db });
    const [, secondInput] = api.submitTowerPgE1Instruction.mock.calls[1];
    expect(JSON.stringify(secondInput)).toBe(JSON.stringify(firstInput));
    expect(server.instructions).toHaveLength(1);
    expect(asked.e1_instruction).toMatchObject({ state: 'admitted', i_event_id: persisted.id });
  });

  it('if the key changes again before Ask again, nothing is signed or sent and the message stays held back', async () => {
    const db = openWorkspaceDb(`e1-roll-again-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} later ${CANARY}`);
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER);
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    runtime.refresh = null;
    const accepted = await retryFromRow(db, pending);
    server.rollTo(3);
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER, { membershipRevision: 2 });
    await expect(adapter.resendTowerPgMessageInstructionFromLocal(store(author), { ...accepted, pg_workspace_id: WS }, { db }))
      .rejects.toMatchObject({ code: 'authority_changed', message: expect.stringMatching(/Send your request as a new message/) });
    expect(api.submitTowerPgE1Instruction).not.toHaveBeenCalled();
    expect((await db.sync_state.get(`e1-withheld-instruction:${pending.record_id}`)).value.i_event).toBeNull();
    // Ask again is only for this device's held-back state on the author's own verified row.
    const other = makeSigner();
    runtime.signer = other;
    await expect(adapter.resendTowerPgMessageInstructionFromLocal(store(other), { ...accepted, pg_workspace_id: WS }, { db })).rejects.toThrow();
    expect(api.submitTowerPgE1Instruction).not.toHaveBeenCalled();
  });

  it('paused, fenced, removed, rolled-back, unchanged or keyless states keep the frozen message and never fall back', async () => {
    const db = openWorkspaceDb(`e1-roll-refuse-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} wait ${CANARY}`);
    const frozen = (await db.chat_messages.get(pending.record_id)).pg_create_command;
    const refusals = [
      () => { throw new E1Refusal('authority_changed', 'This encrypted workspace is paused until a key holder rotates its key. Your draft has been kept.'); },
      () => { throw new E1Refusal('missing_epoch_key', 'This device does not hold the new workspace key yet. Your draft has been kept.'); },
      () => { throw new E1Refusal('stale_epoch', 'The server is behind the workspace state this device has verified. Writes stay paused.', { security_alert: true }); },
    ];
    for (const refusal of refusals) {
      runtime.refresh = refusal;
      await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ preserveDraft: true });
    }
    // A verified refresh that shows no newer generation keeps today's refusal.
    runtime.refresh = null;
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'authority_changed' });
    const row = await db.chat_messages.get(pending.record_id);
    expect(row.pg_create_command).toEqual(frozen);
    expect(row.pg_e1_superseded).toBeUndefined();
    expect(row.body).toBe(`${bot.mention} wait ${CANARY}`);
    expect(sentBodies().every((body) => JSON.stringify(body) === JSON.stringify(sentBodies()[0]))).toBe(true);
    expect(server.stored.size).toBe(0);
  });

  it('a workspace or account switch during the refresh stops the send and keeps the draft', async () => {
    const db = openWorkspaceDb(`e1-roll-switch-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} switch ${CANARY}`);
    const frozen = (await db.chat_messages.get(pending.record_id)).pg_create_command;
    const s = store(author);
    runtime.refresh = async (_context, custody) => {
      await rotateCustody(custody, WS, ISSUER);
      s.session = { npub: makeSigner().npub };
    };
    await expect(adapter.createTowerPgMessageFromLocal(s, pending)).rejects.toThrow(/Workspace changed/);
    const row = await db.chat_messages.get(pending.record_id);
    expect(row.pg_create_command).toEqual(frozen);
    expect(row.body).toBe(`${bot.mention} switch ${CANARY}`);
    expect(sentBodies()).toHaveLength(2);
  });

  it('a stale_epoch re-seal never re-signs the agent request either', async () => {
    const db = openWorkspaceDb(`e1-stale-withheld-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = pendingMessage(`${bot.mention} stale ${CANARY}`);
    await db.chat_messages.put(pending);
    // Generation unchanged but the epoch moved (e.g. this device already refreshed its fence).
    api.createTowerPgChannelMessage.mockImplementationOnce(async () => { throw Object.assign(new Error('stale'), { status: 409, code: 'stale_epoch' }); });
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    await rotateCustody(keyring, WS, ISSUER);
    server.rollTo(2);
    const accepted = await retryFromRow(db, pending);
    expect(sentBodies().at(-1).e1.i_event).toBeUndefined();
    expect(server.instructions).toEqual([]);
    expect(accepted.e1_instruction.state).toBe('withheld');
  });

  it('a resynced row restores the held-back state for its author from the local record, never as a server outcome', async () => {
    const db = openWorkspaceDb(`e1-roll-resync-${dbCounter++}`);
    await db.open();
    const server = fakeRotatingServer();
    const bot = agent();
    const pending = await composeThenRollElsewhere(db, server, `${bot.mention} resync ${CANARY}`);
    runtime.refresh = (_context, custody) => rotateCustody(custody, WS, ISSUER);
    await expect(adapter.createTowerPgMessageFromLocal(store(author), pending)).rejects.toMatchObject({ code: 'stale_epoch' });
    await retryFromRow(db, pending);
    const stored = server.stored.get(pending.record_id);
    const threadById = new Map([[stored.thread_id, { id: stored.thread_id, source_message_id: stored.id }]]);
    await db.chat_messages.put(mapPgMessageToLocal(stored, { threadById }));
    await runE1DecryptPass({ db, keyring, workspaceId: WS, readerHex: author.pubkeyHex });
    expect(await db.chat_messages.get(stored.id)).toMatchObject({ e1_instruction: null, e1_instruction_lookup: 'pending' });
    await primeE1Expectations(author.npub, { store: keyring });
    expect(await reconcileE1InstructionReceipts(store(author), { getReceipt: (op) => server.receipt(WS, op), db })).toBe(1);
    expect((await db.chat_messages.get(stored.id)).e1_instruction).toMatchObject({ state: 'withheld', m_event_id: stored.metadata.e1.m_event.id });
    // After an admitted Ask again, the server receipt wins over the local record.
    runtime.refresh = null;
    await adapter.resendTowerPgMessageInstructionFromLocal(store(author), { ...(await db.chat_messages.get(stored.id)), pg_workspace_id: WS }, { db });
    await db.chat_messages.update(stored.id, { e1_instruction: null, e1_instruction_lookup: 'pending' });
    await reconcileE1InstructionReceipts(store(author), { getReceipt: (op) => server.receipt(WS, op), db });
    expect((await db.chat_messages.get(stored.id)).e1_instruction.state).toBe('admitted');
  });

  it('refuses without a held key and never falls back to plaintext', async () => {
    runtime.mode = { encrypted: true, keyring: await keyStoreFor(author.pubkeyHex, { keys: false }) };
    await expect(adapter.createTowerPgMessageFromLocal(store(author), {
      record_id: crypto.randomUUID(), channel_id: CHANNEL, body: CANARY,
    })).rejects.toMatchObject({ code: 'missing_epoch_key', preserveDraft: true });
    expect(api.createTowerPgChannelMessage).not.toHaveBeenCalled();
  });

  it('refuses encrypted message edits and assignee changes (not qualified in the first pilot)', async () => {
    const s = store(author);
    await expect(adapter.updateTowerPgMessageFromLocal(s, { record_id: crypto.randomUUID(), channel_id: CHANNEL, version: 1 }, { body: CANARY }))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability', preserveDraft: true });
    await expect(adapter.syncTowerPgTaskAssignments(s, crypto.randomUUID(), [], [author.npub]))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    await expect(adapter.updateTowerPgTaskFromLocal(s, { record_id: crypto.randomUUID(), assigned_to_npubs: [author.npub] }, null, { assigned_to_npubs: [author.npub] }))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    expect(allRequestText()).toBe('[]');
  });

  it('task edits require a verified revision and bind it as the previous revision', async () => {
    await expect(adapter.updateTowerPgTaskFromLocal(store(author), { record_id: crypto.randomUUID(), title: 'x', version: 1 }, null, { title: true }))
      .rejects.toMatchObject({ code: 'stale_epoch', preserveDraft: true });
    expect(api.updateTowerPgTask).not.toHaveBeenCalled();
  });

  it('encrypts task titles, descriptions, priority and metadata; state stays structural', async () => {
    api.createTowerPgChannelTask.mockImplementation(async (_ws, _channel, body) => ({ task: serverEcho('task', body, { title: PLACEHOLDER, state: body.state }) }));
    const recordId = crypto.randomUUID();
    const task = await adapter.createTowerPgTaskFromLocal(store(author), {
      record_id: recordId, title: `Ship ${CANARY}`, description: `Details ${CANARY}`, priority: 'rock', state: 'doing',
      scope_id: SCOPE, pg_channel_id: CHANNEL, tags: `tag-${CANARY}`,
    });
    const [, , body] = api.createTowerPgChannelTask.mock.calls[0];
    expect(Object.keys(body).sort()).toEqual(['e1', 'expected_policy_generation', 'state']);
    expect(body.state).toBe('doing');
    expect(allRequestText()).not.toContain(CANARY);
    expect(task).toMatchObject({ title: `Ship ${CANARY}`, description: `Details ${CANARY}`, priority: 'rock', tags: `tag-${CANARY}`, e1_state: 'decrypted' });

    api.updateTowerPgTask.mockImplementation(async (_ws, _id, reqBody) => ({ task: serverEcho('task', reqBody, { title: PLACEHOLDER, state: 'doing' }) }));
    const updated = await adapter.updateTowerPgTaskFromLocal(store(author), { ...task, title: `Renamed ${CANARY}` }, task, { title: true });
    const [, , updateBody] = api.updateTowerPgTask.mock.calls[0];
    expect(Object.keys(updateBody).sort()).toEqual(['e1', 'expected_policy_generation']);
    expect(verifyWriteManifestEvent(updateBody.e1.m_event)).toMatchObject({ operation: 'update', previous_revision_id: task.e1_revision.revision_write_uuid, base_row_version: '1' });
    expect(updated.title).toBe(`Renamed ${CANARY}`);
    expect(allRequestText()).not.toContain(CANARY);

    // A state-only change is one re-encrypted revision carrying the structural state;
    // NStack blocks the clear state route in encrypted workspaces.
    api.updateTowerPgTask.mockClear();
    await adapter.updateTowerPgTaskFromLocal(store(author), { ...updated, state: 'done' }, updated, { state: true });
    expect(api.updateTowerPgTaskState).not.toHaveBeenCalled();
    const [, , stateBody] = api.updateTowerPgTask.mock.calls[0];
    expect(Object.keys(stateBody).sort()).toEqual(['e1', 'expected_policy_generation', 'state']);
    expect(stateBody.state).toBe('done');
    expect(allRequestText()).not.toContain(CANARY);
  });

  it('uploads only an opaque document container and never sends a summary or title', async () => {
    let uploaded = null;
    api.prepareTowerPgStorageObject.mockResolvedValue({ object_id: crypto.randomUUID(), upload_url: 'https://storage.example/put' });
    api.uploadStorageObject.mockImplementation(async (_prepared, bytes) => { uploaded = bytes; });
    api.createTowerPgChannelDoc.mockImplementation(async (_ws, _channel, body) => ({ doc: serverEcho('document', body, { title: PLACEHOLDER }) }));
    const recordId = crypto.randomUUID();
    const doc = await adapter.createTowerPgDocFromLocal(store(author), {
      record_id: recordId, title: `Secret plan ${CANARY}`, content: `preview ${CANARY}`,
      e1_document_body: docBody(`full body ${CANARY}`), scope_id: SCOPE, pg_channel_id: CHANNEL,
    });
    const [, prepareBody] = api.prepareTowerPgStorageObject.mock.calls[0];
    expect(prepareBody).toEqual({ owner_npub: author.npub, content_type: 'application/octet-stream', size_bytes: uploaded.byteLength, file_name: 'nstack-e1.bin' });
    expect(new TextDecoder('latin1').decode(uploaded)).not.toContain(CANARY);
    const [, , body] = api.createTowerPgChannelDoc.mock.calls[0];
    expect(Object.keys(body).sort()).toEqual(['e1', 'expected_policy_generation']);
    expect(allRequestText()).not.toContain(CANARY);
    expect(doc).toMatchObject({ title: `Secret plan ${CANARY}`, e1_state: 'decrypted' });

    api.updateTowerPgDoc.mockImplementation(async (_ws, _id, reqBody) => ({ doc: serverEcho('document', reqBody, { title: PLACEHOLDER }) }));
    await adapter.updateTowerPgDocFromLocal(store(author), {
      ...doc, version: 1, pg_save_requires_lease: false, e1_document_body: docBody(`v2 ${CANARY}`),
    }, doc);
    const [, , updateBody] = api.updateTowerPgDoc.mock.calls[0];
    // The base revision and row version are bound in the signed manifest, not sent clear.
    expect(Object.keys(updateBody).sort()).toEqual(['e1', 'expected_policy_generation']);
    expect(verifyWriteManifestEvent(updateBody.e1.m_event)).toMatchObject({ operation: 'update', previous_revision_id: doc.e1_revision.revision_write_uuid, base_row_version: '1' });
    expect(updateBody.summary).toBeUndefined();
    expect(allRequestText()).not.toContain(CANARY);
  });

  it('refuses unqualified encrypted operations before any request', async () => {
    const s = store(author);
    const cases = [
      // The encrypted task route has no clear thread link.
      () => adapter.createTowerPgTaskFromLocal(s, { record_id: crypto.randomUUID(), title: CANARY, scope_id: SCOPE, pg_channel_id: CHANNEL, pg_thread_id: crypto.randomUUID() }),
      () => adapter.createTowerPgTaskCommentFromLocal(s, { body: CANARY, task_id: crypto.randomUUID() }),
      () => adapter.createTowerPgDocCommentFromLocal(s, { body: CANARY }),
      () => adapter.createTowerPgFileFromLocal(s, { title: CANARY }),
      () => adapter.createTowerPgAudioNoteFromLocal(s, { title: CANARY }),
      () => adapter.deleteTowerPgMessageFromLocal(s, { record_id: crypto.randomUUID() }),
      () => adapter.moveTowerPgDocFromLocal(s, { record_id: crypto.randomUUID() }, CHANNEL),
      () => adapter.branchTowerPgThreadFromMessage(s, { record_id: crypto.randomUUID() }, { clientRequestId: 'x' }),
    ];
    for (const run of cases) {
      await expect(run()).rejects.toMatchObject({ code: 'unsupported_crypto_capability', preserveDraft: true });
    }
    expect(allRequestText()).toBe('[]');
  });

  it('leaves plaintext workspaces on the existing path', async () => {
    runtime.mode = { encrypted: false };
    api.createTowerPgChannelMessage.mockResolvedValue({ message: { id: 'm1', body: 'hello', channel_id: CHANNEL, workspace_id: WS } });
    const accepted = await adapter.createTowerPgMessageFromLocal(store(author), { record_id: 'm1', channel_id: CHANNEL, body: 'hello' });
    const [, , body] = api.createTowerPgChannelMessage.mock.calls[0];
    expect(body.body).toBe('hello');
    expect(body.e1).toBeUndefined();
    expect(accepted.body).toBe('hello');
    expect(accepted.e1_state).toBeUndefined();
  });
});

describe('E1 materialisation', () => {
  async function sealedServerRows(author, keyring) {
    runtime.mode = { encrypted: true, keyring };
    runtime.signer = author;
    api.createTowerPgChannelMessage.mockImplementation(async (_ws, _channel, body) => ({ message: serverEcho('message', body, { body: PLACEHOLDER }) }));
    api.createTowerPgChannelTask.mockImplementation(async (_ws, _channel, body) => ({ task: serverEcho('task', body, { title: PLACEHOLDER, state: 'new' }) }));
    await adapter.createTowerPgMessageFromLocal(store(author), { record_id: crypto.randomUUID(), channel_id: CHANNEL, body: `msg ${CANARY}` });
    await adapter.createTowerPgTaskFromLocal(store(author), { record_id: crypto.randomUUID(), title: `task ${CANARY}`, scope_id: SCOPE, pg_channel_id: CHANNEL });
    const [, , messageBody] = api.createTowerPgChannelMessage.mock.calls.at(-1);
    const [, , taskBody] = api.createTowerPgChannelTask.mock.calls.at(-1);
    const thread = verifyWriteManifestEvent(messageBody.e1.m_event).header.thread_uuid;
    const rawMessage = serverEcho('message', messageBody, { body: PLACEHOLDER, thread_id: thread });
    return {
      rawMessage,
      rawTask: serverEcho('task', taskBody, { title: PLACEHOLDER, state: 'new' }),
      threadById: new Map([[thread, { id: thread, source_message_id: rawMessage.id }]]),
    };
  }

  function mapRows({ rawMessage, rawTask, threadById }) {
    return {
      message: mapPgMessageToLocal(rawMessage, { workspaceOwnerNpub: 'x', threadById }),
      task: mapPgTaskToLocal({ ...rawTask, updated_by_actor_npub: rawTask.created_by_actor_npub }, { workspaceOwnerNpub: 'x' }),
    };
  }

  it('marks server rows fail-closed and never surfaces the placeholder', async () => {
    const author = makeSigner();
    const rows = mapRows(await sealedServerRows(author, await keyStoreFor(author.pubkeyHex)));
    expect(rows.message).toMatchObject({ e1_state: 'pending', body: e1RowStateNotice(E1_ROW_STATES.PENDING) });
    expect(rows.task).toMatchObject({ e1_state: 'pending', title: e1RowStateNotice(E1_ROW_STATES.PENDING) });
    expect(JSON.stringify(rows)).not.toContain(PLACEHOLDER);
    expect(rows.message.pg_metadata.e1).toBeUndefined();
    // Plaintext rows map exactly as before.
    expect(mapPgMessageToLocal({ id: 'p1', body: 'hello', metadata: { a: 1 } }, {})).not.toHaveProperty('e1_state');
  });

  it('decrypts for a second member holding the key and states missing keys for others', async () => {
    const author = makeSigner();
    const rows = mapRows(await sealedServerRows(author, await keyStoreFor(author.pubkeyHex)));
    const db = new Dexie(`e1-mat-${dbCounter++}`);
    db.version(1).stores({ chat_messages: 'record_id', tasks: 'record_id', documents: 'record_id' });
    await db.chat_messages.put(rows.message);
    await db.tasks.put(rows.task);

    const outsider = await keyStoreFor(makeSigner().pubkeyHex, { keys: false });
    expect(await runE1DecryptPass({ db, keyring: outsider, workspaceId: WS })).toEqual({ decrypted: 0, unavailable: 2 });
    expect((await db.chat_messages.get(rows.message.record_id))).toMatchObject({ e1_state: 'missing_key', body: e1RowStateNotice('missing_key') });

    const member = await keyStoreFor(makeSigner().pubkeyHex);
    expect(await runE1DecryptPass({ db, keyring: member, workspaceId: WS })).toEqual({ decrypted: 2, unavailable: 0 });
    const message = await db.chat_messages.get(rows.message.record_id);
    expect(message).toMatchObject({ e1_state: 'decrypted', body: `msg ${CANARY}`, title: `msg ${CANARY}` });
    expect((await db.tasks.get(rows.task.record_id))).toMatchObject({ e1_state: 'decrypted', title: `task ${CANARY}` });
    // Already-decrypted rows are not revisited.
    expect(await runE1DecryptPass({ db, keyring: member, workspaceId: WS })).toEqual({ decrypted: 0, unavailable: 0 });
  });

  it('hides tampered or rebound ciphertext as verify_failed', async () => {
    const author = makeSigner();
    const keyring = await keyStoreFor(author.pubkeyHex);
    const server = await sealedServerRows(author, keyring);
    const container = Uint8Array.from(atob(server.rawMessage.metadata.e1.container_b64url.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - server.rawMessage.metadata.e1.container_b64url.length % 4) % 4)), (c) => c.charCodeAt(0));
    container[container.length - 2] ^= 1;
    const tampered = { ...server.rawMessage, metadata: { e1: { ...server.rawMessage.metadata.e1, container_b64url: encodeBase64Url(container) } } };
    const moved = { ...server.rawTask, channel_id: crypto.randomUUID() };
    const db = new Dexie(`e1-tamper-${dbCounter++}`);
    db.version(1).stores({ chat_messages: 'record_id', tasks: 'record_id', documents: 'record_id' });
    await db.chat_messages.put(mapPgMessageToLocal(tampered, { threadById: server.threadById }));
    await db.tasks.put(mapPgTaskToLocal(moved, {}));
    await runE1DecryptPass({ db, keyring, workspaceId: WS });
    expect((await db.chat_messages.toArray())[0]).toMatchObject({ e1_state: 'verify_failed', body: e1RowStateNotice('verify_failed') });
    expect((await db.tasks.toArray())[0]).toMatchObject({ e1_state: 'verify_failed' });
    expect(JSON.stringify(await db.chat_messages.toArray())).not.toContain(CANARY);
  });

  it('binds the verified signed author: server sender mismatch fails, a forged label is replaced', async () => {
    const author = makeSigner();
    const keyring = await keyStoreFor(author.pubkeyHex);
    const server = await sealedServerRows(author, keyring);
    const impostor = makeSigner();
    const db = new Dexie(`e1-author-${dbCounter++}`);
    db.version(1).stores({ chat_messages: 'record_id', tasks: 'record_id', documents: 'record_id' });
    const mismatched = mapPgMessageToLocal({ ...server.rawMessage, created_by_actor_npub: impostor.npub }, { threadById: server.threadById });
    const forgedLabel = mapPgMessageToLocal({ ...server.rawMessage, id: server.rawMessage.id, created_by_actor_npub: undefined, metadata: { ...server.rawMessage.metadata, sender_npub: impostor.npub } }, { threadById: server.threadById });
    expect(forgedLabel.sender_npub).toBe(impostor.npub);
    const taskByImpostor = mapPgTaskToLocal({ ...server.rawTask, created_by_actor_npub: impostor.npub }, {});
    await db.chat_messages.put(mismatched);
    await db.tasks.put(taskByImpostor);
    await runE1DecryptPass({ db, keyring, workspaceId: WS });
    expect(await db.chat_messages.get(mismatched.record_id)).toMatchObject({ e1_state: 'verify_failed' });
    expect(await db.tasks.get(taskByImpostor.record_id)).toMatchObject({ e1_state: 'verify_failed' });
    await db.chat_messages.put(forgedLabel);
    await runE1DecryptPass({ db, keyring, workspaceId: WS, readerHex: author.pubkeyHex });
    expect(await db.chat_messages.get(forgedLabel.record_id)).toMatchObject({
      e1_state: 'decrypted', sender_npub: author.npub, e1_author_npub: author.npub, e1_reader: author.pubkeyHex,
    });
    // A task created by the real author shows the verified creator, not the server label.
    await db.tasks.put(mapPgTaskToLocal(server.rawTask, {}));
    await runE1DecryptPass({ db, keyring, workspaceId: WS });
    expect(await db.tasks.get(server.rawTask.id)).toMatchObject({ e1_state: 'decrypted', pg_created_by_actor_npub: author.npub });
  });

  it('quarantines unsigned plaintext rows of every qualified family in an expected-encrypted workspace', async () => {
    const reader = makeSigner();
    const keyring = await keyStoreFor(reader.pubkeyHex, { keys: false });
    const otherWs = crypto.randomUUID();
    const rawMessage = { id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, body: `Injected ${CANARY}`, sender_npub: reader.npub, metadata: { note: CANARY }, attachments: [{ name: CANARY }] };
    const rawTask = { id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, title: `Injected ${CANARY}`, description: CANARY, metadata: { tags: CANARY } };
    const rawDoc = { id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, title: `Injected ${CANARY}`, summary: CANARY, storage_object_id: crypto.randomUUID() };
    // Before any expectation the rows map unchanged (standard workspaces keep working).
    resetE1ExpectationCacheForTests();
    expect(mapPgMessageToLocal(rawMessage, {}).body).toBe(`Injected ${CANARY}`);
    await primeE1Expectations(reader.npub, { store: keyring });
    const rows = [mapPgMessageToLocal(rawMessage, {}), mapPgTaskToLocal(rawTask, {}), mapPgDocToLocal(rawDoc, {})];
    for (const row of rows) expect(row).toMatchObject({ e1_state: 'verify_failed', e1_unsigned: true, pg_e1: null });
    expect(JSON.stringify(rows)).not.toContain(CANARY);
    expect(rows[2].content_storage_object_id).toBeNull();
    expect(mapPgMessageToLocal({ ...rawMessage, workspace_id: otherWs }, {}).body).toBe(`Injected ${CANARY}`);

    // Rows stored before the expectation existed are swept, with search tokens recomputed.
    resetE1ExpectationCacheForTests();
    const db = openWorkspaceDb(`e1-sweep-${dbCounter++}`);
    await db.open();
    await db.chat_messages.put(mapPgMessageToLocal(rawMessage, {}));
    await db.tasks.put(mapPgTaskToLocal(rawTask, {}));
    expect((await db.tasks.get(rawTask.id)).cache_search_tokens).toContain('can');
    expect(await quarantineUnsignedE1Rows({ db, workspaceId: WS })).toBe(2);
    expect(JSON.stringify(await db.chat_messages.toArray())).not.toContain(CANARY);
    const task = await db.tasks.get(rawTask.id);
    expect(task).toMatchObject({ e1_state: 'verify_failed', description: '' });
    expect(task.cache_search_tokens).not.toContain('can');
  });

  it('a fresh device quarantines an unsigned row in the first bundle of a server-advertised encrypted workspace', async () => {
    const reader = makeSigner();
    const device = makeCustodyStore({ dbName: `e1-advertised-${dbCounter++}` });
    resetE1ExpectationCacheForTests();
    const { syncManagerMixin } = await import('../src/sync-manager.js');
    // The real worker snapshot must carry the advisory statement from the summary.
    const snapshot = syncManagerMixin.buildTowerPgMaterializationStoreSnapshot.call({
      backendUrl: 'https://tower.example', session: { npub: reader.npub }, workspaceHarnessAgents: [],
      currentWorkspace: {
        workspaceId: WS, workspaceOwnerNpub: reader.npub, directHttpsUrl: 'https://tower.example', appNpub: 'app',
        capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active', policy_generation: 1 },
      },
    });
    expect(snapshot.currentWorkspace.e1).toEqual({ mode: 'encrypted_active' });
    await primeE1ExpectationsForStore(snapshot, { store: device });
    const unsigned = mapPgMessageToLocal({ id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, body: `Forged ${CANARY}`, sender_npub: reader.npub }, {});
    expect(unsigned).toMatchObject({ e1_state: 'verify_failed', e1_unsigned: true });
    expect(JSON.stringify(unsigned)).not.toContain(CANARY);
    // The advertised statement is now sticky for this identity.
    expect(await device.expectsEncryption(reader.pubkeyHex, WS)).toBe(true);

    // The real bundle entry point primes from the same statement before it maps anything.
    resetE1ExpectationCacheForTests();
    expect(isE1WorkspaceExpectedSync(WS)).toBe(false);
    const { hydrateTowerPgSyncBundle } = await import('../src/pg-read-hydrator.js');
    await hydrateTowerPgSyncBundle({ ...snapshot, applyScopes: vi.fn(), applyChannels: vi.fn() }, { mode: 'delta', scopes: [], channels: [], channel_bundles: [], tombstones: [] }, {
      runWorkspaceSyncTransaction: vi.fn(async (callback) => callback()), deleteTowerPgSyncTombstones: vi.fn(), setSyncState: vi.fn(),
    });
    expect(isE1WorkspaceExpectedSync(WS)).toBe(true);
  });

  it('the worker pass makes observed E1 rows sticky and quarantines in flag-off builds, without decrypting', async () => {
    const author = makeSigner();
    const keyring = await keyStoreFor(author.pubkeyHex, { keys: false });
    const freshDevice = makeCustodyStore({ dbName: `e1-fresh-${dbCounter++}` });
    const server = await sealedServerRows(author, await keyStoreFor(author.pubkeyHex));
    resetE1ExpectationCacheForTests();
    resetE1WorkerPassForTests();
    const db = openWorkspaceDb(`e1-flagoff-${dbCounter++}`);
    await db.open();
    await db.chat_messages.put({ ...mapPgMessageToLocal({ id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, body: `Old ${CANARY}` }, {}) });
    await db.chat_messages.put(mapPgMessageToLocal(server.rawMessage, { threadById: server.threadById }));
    const s = { session: { npub: author.npub }, currentWorkspace: { workspaceId: WS } };
    const result = await runE1PassAfterMaterialization(s, { env: {}, keyring: freshDevice, db });
    expect(result).toMatchObject({ quarantined: 1, decrypted: 0 });
    expect(await freshDevice.expectsEncryption(author.pubkeyHex, WS)).toBe(true);
    expect(JSON.stringify(await db.chat_messages.toArray())).not.toContain(CANARY);
    // Sticky: a standard statement from the server no longer enables plaintext writes.
    const { resolveE1WriteMode } = await vi.importActual('../src/e1/runtime.js');
    await expect(resolveE1WriteMode({ workspaceId: WS, sessionNpub: author.npub, workspace: { capabilities: ['pg_workspace_sync'] } }, { env: {}, store: freshDevice }))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    expect(keyring).toBeTruthy();
  });

  it('purges decrypted plaintext and search tokens on lock, identity change, restart-while-locked and sign-out', async () => {
    const author = makeSigner();
    const dbName = `e1-custody-${dbCounter++}`;
    const keyring = await keyStoreFor(author.pubkeyHex, { dbName });
    const server = await sealedServerRows(author, keyring);
    const workspaceKey = `e1-purge-${dbCounter++}`;
    const db = openWorkspaceDb(workspaceKey);
    await db.open();
    const decryptAll = async () => {
      resetE1WorkerPassForTests();
      await db.chat_messages.put(mapPgMessageToLocal(server.rawMessage, { threadById: server.threadById }));
      await db.tasks.put(mapPgTaskToLocal(server.rawTask, {}));
      await runE1PassAfterMaterialization({ session: { npub: author.npub }, currentWorkspace: { workspaceId: WS } }, { env: { VITE_E1_PILOT: '1' }, keyring, db });
      expect(await db.tasks.get(server.rawTask.id)).toMatchObject({ e1_state: 'decrypted', e1_reader: author.pubkeyHex });
      expect((await db.tasks.get(server.rawTask.id)).cache_search_tokens).toContain('can');
    };
    const assertPurged = async () => {
      const rows = [...await db.chat_messages.toArray(), ...await db.tasks.toArray()];
      expect(rows.every((row) => row.e1_state === 'pending' && row.e1_reader === null)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(CANARY);
      expect((await db.tasks.get(server.rawTask.id)).cache_search_tokens).not.toContain('can');
    };

    await decryptAll();
    expect(await lockE1Custody({ keyring, db })).toBe(2);
    await assertPurged();

    // Restart while locked: a new custody instance (tab/worker) purges anything left behind.
    await keyring.unlock(author.pubkeyHex);
    await decryptAll();
    await keyring.lock();
    await db.tasks.update(server.rawTask.id, { e1_state: 'decrypted', title: `task ${CANARY}`, e1_reader: author.pubkeyHex });
    const restarted = makeCustodyStore({ dbName });
    resetE1WorkerPassForTests();
    await runE1PassAfterMaterialization({ session: { npub: author.npub }, currentWorkspace: { workspaceId: WS } }, { env: { VITE_E1_PILOT: '1' }, keyring: restarted, db });
    expect(JSON.stringify(await db.tasks.toArray())).not.toContain(CANARY);

    // Worker account switch: rows decrypted by the previous reader are purged for the new identity.
    await keyring.unlock(author.pubkeyHex);
    await decryptAll();
    const next = makeSigner();
    resetE1WorkerPassForTests();
    await runE1PassAfterMaterialization({ session: { npub: next.npub }, currentWorkspace: { workspaceId: WS } }, { env: {}, keyring: makeCustodyStore({ dbName }), db });
    await assertPurged();

    // Sign-out: every known expected workspace is purged and in-memory keys are forgotten.
    await decryptAll();
    const purged = await purgeE1PlaintextForStoreSignOut({ session: { npub: author.npub }, currentWorkspace: { workspaceId: WS, workspaceKey } }, { keyring, openDb: createWorkspaceDb });
    expect(purged).toBe(2);
    await assertPurged();
    await expect(keyring.getActiveEpoch(WS)).rejects.toMatchObject({ code: 'keyring_locked' });
    await expect(keyring.openContent({ workspace_uuid: WS, epoch: '1' })).rejects.toMatchObject({ code: 'keyring_locked' });
  });

  it('the service worker caches only the same-origin app shell and build assets, never API content', async () => {
    const { buildServiceWorkerSource } = await import('../vite.config.js');
    const source = buildServiceWorkerSource('test-build');
    expect(source).toContain("if (request.method !== 'GET') return;");
    expect(source).toContain('if (url.origin !== self.location.origin) return;');
    expect(source).toContain("if (url.pathname.startsWith('/assets/') || PRECACHE_URLS.includes(url.pathname))");
    expect(source).not.toMatch(/\/api\//);
  });

  it('decrypts documents on open from the body route bytes', async () => {
    const author = makeSigner();
    const keyring = await keyStoreFor(author.pubkeyHex);
    runtime.mode = { encrypted: true, keyring };
    runtime.signer = author;
    let uploaded = null;
    api.prepareTowerPgStorageObject.mockResolvedValue({ object_id: crypto.randomUUID() });
    api.uploadStorageObject.mockImplementation(async (_p, bytes) => { uploaded = bytes; });
    api.createTowerPgChannelDoc.mockImplementation(async (_ws, _c, body) => ({ doc: serverEcho('document', body, { title: PLACEHOLDER }) }));
    const bodyText = docBody(`# Doc ${CANARY}`);
    await adapter.createTowerPgDocFromLocal(store(author), { record_id: crypto.randomUUID(), title: `T ${CANARY}`, e1_document_body: bodyText, scope_id: SCOPE, pg_channel_id: CHANNEL });
    const [, , body] = api.createTowerPgChannelDoc.mock.calls.at(-1);
    const row = mapPgDocToLocal(serverEcho('document', body, { title: PLACEHOLDER }), {});
    expect(row).toMatchObject({ e1_state: 'pending', content_storage_object_id: null });
    const base64 = btoa(String.fromCharCode(...uploaded));
    const reader = await keyStoreFor(makeSigner().pubkeyHex);
    const opened = await decryptE1DocumentForHydration(row, { body: { base64_data: base64 } }, { e1Keyring: reader, env: { VITE_E1_PILOT: '1' } });
    expect(opened).toMatchObject({ e1_state: 'decrypted', title: `T ${CANARY}`, content: `# Doc ${CANARY}` });
  });
});
