import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE, CHANNEL, MARKER, WS, configureViewer, makeWorkspaceState, stateFor } from './helpers/sync-enc-fixture.js';

const mock = vi.hoisted(() => ({
  createTowerPgChannelMessage: vi.fn(),
  updateTowerPgMessage: vi.fn(),
  createTowerPgChannelTask: vi.fn(),
  updateTowerPgTask: vi.fn(),
  updateTowerPgTaskState: vi.fn(),
}));

vi.mock('../src/api.js', () => ({
  createTowerPgChannelAudioNote: vi.fn(), createTowerPgChannelDoc: vi.fn(), createTowerPgChannelFile: vi.fn(),
  createTowerPgChannelMessage: mock.createTowerPgChannelMessage,
  createTowerPgChannelTask: mock.createTowerPgChannelTask,
  createTowerPgTaskComment: vi.fn(), deleteTowerPgDoc: vi.fn(), updateTowerPgDoc: vi.fn(),
  updateTowerPgTask: mock.updateTowerPgTask, updateTowerPgTaskState: mock.updateTowerPgTaskState,
  updateTowerPgMessage: mock.updateTowerPgMessage,
}));
vi.mock('../src/auth/nostr.js', () => ({
  signNostrEvent: vi.fn(async (template) => ({ ...template, id: '2'.repeat(64), pubkey: '1'.repeat(64), sig: '3'.repeat(128) })),
}));

import { createTowerPgMessageFromLocal, createTowerPgTaskFromLocal, updateTowerPgMessageFromLocal, updateTowerPgTaskFromLocal } from '../src/pg-write-adapter.js';

const store = (workspaceId = WS) => ({
  backendUrl: 'https://tower.example.com', session: { npub: ALICE.npub },
  currentWorkspace: { workspaceId, workspaceOwnerNpub: 'npub1workspace', appNpub: 'npub1app' },
  channels: [{ record_id: CHANNEL, scope_id: 'scope-1', scope_l1_id: 'scope-1' }], selectedChannelId: CHANNEL,
});
const serverRow = (id, extra = {}) => ({ id, workspace_id: WS, scope_id: 'scope-1', channel_id: CHANNEL, thread_id: 'thread-1', body: '[encrypted]', row_version: 1, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-18T00:00:00Z', ...extra });

describe('adapter sealing in an encrypted workspace', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const world = await makeWorkspaceState();
    configureViewer(ALICE, async () => stateFor(world, ALICE));
  });

  it('seals a new message, signs the envelope digest not the plaintext, and sends no plaintext field', async () => {
    mock.createTowerPgChannelMessage.mockImplementation(async (_w, _c, body) => ({ message: serverRow(body.id, { metadata: { sync_enc: body.enc } }), thread: null }));
    await createTowerPgMessageFromLocal(store(), {
      channel_id: CHANNEL, body: `secret ${MARKER}`, pg_client_request_id: 'req-1',
      pg_metadata: { mentions: [{ type: 'agent', npub: 'npub1agent', label: `Agent ${MARKER}` }] },
      pg_thread_title: `title ${MARKER}`,
    }, {});
    const [, , sent] = mock.createTowerPgChannelMessage.mock.calls[0];
    expect(JSON.stringify(sent)).not.toContain(MARKER);
    expect(sent).not.toHaveProperty('body');
    expect(sent).not.toHaveProperty('metadata');
    expect(sent).not.toHaveProperty('thread_title');
    expect(sent.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.mentions).toEqual([{ type: 'agent', npub: 'npub1agent' }]);
    expect(sent.message_signature.nostr_event.content).toMatch(/^nstack-sync-v1:[0-9a-f]{64}$/);
    expect(sent.create_thread).toBe(true);
  });

  it('freezes the sealed command so a retry resends the same envelope and id', async () => {
    const calls = [];
    mock.createTowerPgChannelMessage.mockImplementation(async (_w, _c, body) => { calls.push(body); return { message: serverRow(body.id, { metadata: { sync_enc: body.enc } }), thread: null }; });
    const row = { record_id: 'local-1', channel_id: CHANNEL, body: MARKER, pg_client_request_id: 'req-2' };
    await createTowerPgMessageFromLocal(store(), row, {});
    await createTowerPgMessageFromLocal(store(), { ...row, pg_create_command: undefined }, {});
    expect(calls).toHaveLength(2);
    expect(calls[0].id).not.toBe(calls[1].id); // independent logical sends differ
    // a persisted command is replayed byte for byte
    const frozen = { version: 1, workspaceId: WS, channelId: CHANNEL, baseUrl: 'https://tower.example.com', appNpub: 'npub1app', sessionNpub: ALICE.npub, json: JSON.stringify(calls[0]) };
    await createTowerPgMessageFromLocal(store(), { ...row, pg_create_command: frozen }, {});
    expect(calls[2]).toEqual(calls[0]);
  });

  it('refuses a frozen plaintext command for an encrypted workspace', async () => {
    const frozen = { version: 1, workspaceId: WS, channelId: CHANNEL, baseUrl: 'https://tower.example.com', appNpub: 'npub1app', sessionNpub: ALICE.npub,
      json: JSON.stringify({ body: MARKER, message_signature: {}, client_request_id: 'req-3', create_thread: true }) };
    await expect(createTowerPgMessageFromLocal(store(), { record_id: 'l', channel_id: CHANNEL, body: MARKER, pg_client_request_id: 'req-3', pg_create_command: frozen }, {}))
      .rejects.toThrow(/does not match this workspace encryption/);
    expect(mock.createTowerPgChannelMessage).not.toHaveBeenCalled();
  });

  it('re-seals an edit with existing private metadata and the expected row version', async () => {
    mock.updateTowerPgMessage.mockImplementation(async (_w, id, body) => ({ message: serverRow(id, { metadata: { sync_enc: body.enc }, row_version: body.row_version + 1 }) }));
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await updateTowerPgMessageFromLocal(store(), { record_id: id, channel_id: CHANNEL, pg_thread_id: 'thread-1', version: 4, pg_metadata: { attachments: [{ name: MARKER }] } }, { body: `edit ${MARKER}` });
    const [, , sent] = mock.updateTowerPgMessage.mock.calls[0];
    expect(Object.keys(sent).sort()).toEqual(['enc', 'message_signature', 'row_version']);
    expect(JSON.stringify(sent)).not.toContain(MARKER);
    expect(sent.row_version).toBe(4); // messages accept row_version only
    expect(sent.message_signature.nostr_event.tags).toEqual(expect.arrayContaining([['revision', '5']]));
  });

  it('seals task title, description and metadata together and keeps only structure in clear', async () => {
    mock.createTowerPgChannelTask.mockImplementation(async (_w, _c, body) => ({ task: serverRow(body.id, { title: '[encrypted]', state: body.state, metadata: { sync_enc: body.enc } }) }));
    const created = await createTowerPgTaskFromLocal(store(), { title: `Do ${MARKER}`, description: `why ${MARKER}`, state: 'new', priority: 'sand', scope_id: 'scope-1', channel_id: CHANNEL, tags: MARKER });
    const [, , sent] = mock.createTowerPgChannelTask.mock.calls[0];
    expect(JSON.stringify(sent)).not.toContain(MARKER);
    expect(Object.keys(sent).sort()).toEqual(['enc', 'id', 'mentions', 'priority', 'state', 'thread_id']);
    expect(created.title).toBe('[encrypted]'); // the mock server row is not opened here; opening happens at the API layer

    mock.updateTowerPgTask.mockImplementation(async (_w, id, body) => ({ task: serverRow(id, { metadata: { sync_enc: body.enc }, state: 'new' }) }));
    await updateTowerPgTaskFromLocal(store(), { record_id: sent.id, channel_id: CHANNEL, pg_channel_id: CHANNEL, title: `New ${MARKER}`, description: MARKER, version: 2, state: 'new' },
      { version: 2 }, { title: true });
    const [, , patch] = mock.updateTowerPgTask.mock.calls[0];
    expect(Object.keys(patch).sort()).toEqual(['enc', 'expected_row_version']);
    expect(patch.expected_row_version).toBe(2);
    expect(JSON.stringify(patch)).not.toContain(MARKER);
  });

  it('leaves plaintext legacy workspaces byte-identical (non-UUID and 404-state ids)', async () => {
    mock.createTowerPgChannelMessage.mockImplementation(async (_w, _c, body) => ({ message: serverRow('m1', { body: body.body }), thread: null }));
    await createTowerPgMessageFromLocal(store('workspace-1'), { channel_id: CHANNEL, body: 'plain' }, {});
    expect(mock.createTowerPgChannelMessage.mock.calls[0][2]).toMatchObject({ body: 'plain' });
    expect(mock.createTowerPgChannelMessage.mock.calls[0][2]).not.toHaveProperty('enc');
    configureViewer(ALICE, async () => null);
    await createTowerPgMessageFromLocal(store(WS), { channel_id: CHANNEL, body: 'plain2' }, {});
    expect(mock.createTowerPgChannelMessage.mock.calls[1][2]).toMatchObject({ body: 'plain2' });
  });

  it('does not send anything when the workspace status cannot be determined', async () => {
    configureViewer(ALICE, async () => { throw new Error('offline'); });
    await expect(createTowerPgMessageFromLocal(store(), { channel_id: CHANNEL, body: MARKER }, {})).rejects.toThrow('offline');
    expect(mock.createTowerPgChannelMessage).not.toHaveBeenCalled();
  });
});
