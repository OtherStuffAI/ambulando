import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE, CHANNEL, MARKER, WS, configureViewer, makeWorkspaceState, stateFor } from './helpers/sync-enc-fixture.js';

const mock = vi.hoisted(() => {
  const names = ['createTowerPgTaskComment', 'createTowerPgDocComment', 'updateTowerPgDocComment', 'updateTowerPgThread',
    'getTowerPgThread', 'createTowerPgChannelDoc', 'updateTowerPgDoc', 'createTowerPgChannelFile', 'updateTowerPgFile',
    'createTowerPgChannelFileFolder', 'getTowerPgChannelDocs', 'moveTowerPgDoc'];
  return Object.fromEntries(names.map((name) => [name, vi.fn()]));
});

vi.mock('../src/api.js', async (importOriginal) => ({ ...(await importOriginal()), ...mock }));
vi.mock('../src/docs/publication-holds.js', async (importOriginal) => ({ ...(await importOriginal()), readPublicationHold: vi.fn(async () => null) }));
vi.mock('../src/db.js', async (importOriginal) => ({ ...(await importOriginal()), getWorkspaceDb: vi.fn(() => ({})) }));
vi.mock('../src/auth/nostr.js', async (importOriginal) => ({
  ...(await importOriginal()),
  signNostrEvent: vi.fn(async (template) => ({ ...template, id: '2'.repeat(64), pubkey: '1'.repeat(64), sig: '3'.repeat(128) })),
}));

import {
  createTowerPgDocCommentFromLocal, createTowerPgDocFromLocal, createTowerPgFileFolderFromLocal, createTowerPgFileFromLocal,
  createTowerPgTaskCommentFromLocal, updateTowerPgDocCommentFromLocal, updateTowerPgDocFromLocal, updateTowerPgFileFromLocal,
  updateTowerPgThreadTitleFromLocal,
} from '../src/pg-write-adapter.js';
import { assertSyncEncryptedRequest, newSyncRecordId, openSyncEncryptedPayload } from '../src/sync-encryption-runtime.js';

const TASK = newSyncRecordId();
const DOC = newSyncRecordId();
const THREAD = newSyncRecordId();
const OBJECT = newSyncRecordId();
const path = (rest) => `https://tower.example.com/api/v4/flightdeck-pg/workspaces/${WS}${rest}`;

const store = () => ({
  backendUrl: 'https://tower.example.com', session: { npub: ALICE.npub },
  currentWorkspace: { workspaceId: WS, workspaceOwnerNpub: 'npub1workspace', appNpub: 'npub1app' },
  channels: [{ record_id: CHANNEL, scope_id: 'scope-1', scope_l1_id: 'scope-1' }], selectedChannelId: CHANNEL,
});
const row = (id, extra = {}) => ({
  id, workspace_id: WS, scope_id: 'scope-1', channel_id: CHANNEL, row_version: 1, created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-18T00:00:00Z', ...extra,
});
const noMarker = (value) => expect(JSON.stringify(value)).not.toContain(MARKER);

describe('adapter sealing for comments, threads, docs, files and folders in an encrypted workspace', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    configureViewer(ALICE, async () => stateFor(await makeWorkspaceState(), ALICE));
    mock.getTowerPgChannelDocs.mockResolvedValue({ docs: [] });
  });

  it('seals a task comment: id and envelope bind the task, and no plaintext field is sent', async () => {
    mock.createTowerPgTaskComment.mockImplementation(async (_w, _t, body) => ({ comment: row(body.id, { task_id: TASK, body: '[encrypted]', metadata: { sync_enc: body.enc } }) }));
    const accepted = await createTowerPgTaskCommentFromLocal(store(), {
      record_id: 'local-c', target_record_id: TASK, body: `reply ${MARKER}`, pg_thread_id: THREAD, pg_metadata: { note: MARKER },
    });
    const [, taskId, sent] = mock.createTowerPgTaskComment.mock.calls[0];
    expect(taskId).toBe(TASK);
    expect(Object.keys(sent).sort()).toEqual(['enc', 'id', 'mentions', 'thread_id']);
    noMarker(sent);
    expect(() => assertSyncEncryptedRequest('POST', `/tasks/${TASK}/comments`, sent)).not.toThrow();
    // The server echoes ciphertext; reading it back opens under the same binding.
    const [open] = [await openSyncEncryptedPayload(path(`/tasks/${TASK}/comments`), { comment: row(sent.id, { task_id: TASK, body: '[encrypted]', metadata: { sync_enc: sent.enc } }) })];
    expect(open.comment.body).toBe(`reply ${MARKER}`);
    expect(accepted.record_id).toBe(sent.id);
  });

  it('seals a document comment with anchors inside the envelope and resolves with a structural patch only', async () => {
    mock.createTowerPgDocComment.mockImplementation(async (_w, _d, body) => ({ comment: row(body.id, { doc_id: DOC, body: '[encrypted]', metadata: { sync_enc: body.enc } }) }));
    await createTowerPgDocCommentFromLocal(store(), {
      record_id: 'local-d', target_record_id: DOC, body: `note ${MARKER}`, anchor_quote: `quote ${MARKER}`, anchor_line_number: 4, parent_comment_id: newSyncRecordId(),
    });
    const [, , sent] = mock.createTowerPgDocComment.mock.calls[0];
    expect(Object.keys(sent).sort()).toEqual(['enc', 'id', 'mentions', 'parent_comment_id']);
    noMarker(sent);
    expect(() => assertSyncEncryptedRequest('POST', `/docs/${DOC}/comments`, sent)).not.toThrow();

    mock.updateTowerPgDocComment.mockImplementation(async (_w, _d, id, body) => ({ comment: row(id, { doc_id: DOC, body: '[encrypted]', metadata: { comment_status: body.comment_status, sync_enc: sent.enc } }) }));
    await updateTowerPgDocCommentFromLocal(store(), { record_id: sent.id, target_record_id: DOC, body: MARKER, comment_status: 'resolved', version: 1 });
    const [, , , patch] = mock.updateTowerPgDocComment.mock.calls[0];
    expect(patch).toEqual({ comment_status: 'resolved', row_version: 1 });
    expect(() => assertSyncEncryptedRequest('PATCH', `/docs/${DOC}/comments/${sent.id}`, patch)).not.toThrow();
  });

  it('seals a thread title edit as a compare-and-set and recovers from a stale row version without plaintext', async () => {
    const stale = Object.assign(new Error('stale'), { status: 409, code: 'stale_row_version' });
    mock.updateTowerPgThread.mockRejectedValueOnce(stale).mockImplementation(async (_w, id, body) => ({ thread: row(id, { title: '[encrypted]', metadata: { sync_enc: body.enc }, row_version: body.row_version + 1 }) }));
    mock.getTowerPgThread.mockResolvedValue({ thread: row(THREAD, { row_version: 5 }) });
    const result = await updateTowerPgThreadTitleFromLocal(store(), { record_id: THREAD, pg_thread_id: THREAD, channel_id: CHANNEL, pg_thread_version: 2 }, `Title ${MARKER}`);
    expect(mock.updateTowerPgThread).toHaveBeenCalledTimes(2);
    for (const [, , sent] of mock.updateTowerPgThread.mock.calls) {
      expect(Object.keys(sent).sort()).toEqual(['enc', 'row_version']);
      noMarker(sent);
      expect(() => assertSyncEncryptedRequest('PATCH', `/threads/${THREAD}`, sent)).not.toThrow();
    }
    expect(mock.updateTowerPgThread.mock.calls.map(([, , sent]) => sent.row_version)).toEqual([2, 5]);
    expect(result.pg_thread_version).toBe(6);
  });

  it('refuses a thread rename without a revision rather than sending an unconditional write', async () => {
    await expect(updateTowerPgThreadTitleFromLocal(store(), { record_id: THREAD, pg_thread_id: THREAD, channel_id: CHANNEL }, 'x')).rejects.toThrow(/revision/);
    expect(mock.updateTowerPgThread).not.toHaveBeenCalled();
  });

  it('creates and revises a document with a sealed title and the sealed body object only', async () => {
    mock.createTowerPgChannelDoc.mockImplementation(async (_w, _c, body) => ({ doc: row(body.id, { title: '[encrypted]', storage_object_id: body.storage_object_id, metadata: { sync_enc: body.enc } }) }));
    await createTowerPgDocFromLocal(store(), { title: `Doc ${MARKER}`, content: `body ${MARKER}`, content_storage_object_id: OBJECT, pg_channel_id: CHANNEL, scope_id: 'scope-1' });
    const [, channelId, created] = mock.createTowerPgChannelDoc.mock.calls[0];
    expect(channelId).toBe(CHANNEL);
    expect(Object.keys(created).sort()).toEqual(['enc', 'id', 'mentions', 'storage_object_id']);
    noMarker(created);
    expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/docs`, created)).not.toThrow();

    mock.updateTowerPgDoc.mockImplementation(async (_w, id, body) => ({ doc: row(id, { title: '[encrypted]', metadata: { sync_enc: body.enc }, row_version: 4 }) }));
    await updateTowerPgDocFromLocal(store(), {
      record_id: DOC, title: `Doc ${MARKER}`, content: `body ${MARKER}`, content_storage_object_id: newSyncRecordId(), pg_channel_id: CHANNEL,
      pg_save_base_row_version: 3, pg_save_base_version_id: 'v1', pg_save_base_body_sha256_hex: 'a'.repeat(64), pg_save_requires_lease: false,
    });
    const [, , revision] = mock.updateTowerPgDoc.mock.calls[0];
    expect(Object.keys(revision).sort()).toEqual(['base_available', 'base_body_sha256_hex', 'base_version_id', 'enc', 'mentions', 'row_version', 'storage_object_id']);
    expect(revision.row_version).toBe(3);
    noMarker(revision);
    expect(() => assertSyncEncryptedRequest('PATCH', `/docs/${DOC}`, revision)).not.toThrow();
  });

  it('creates and edits a library file and folder with sealed names; only structure travels in clear', async () => {
    mock.createTowerPgChannelFile.mockImplementation(async (_w, _c, body) => ({ file: row(body.id, { display_name: '[encrypted]', storage_object_id: body.storage_object_id, metadata: { sync_enc: body.enc } }) }));
    await createTowerPgFileFromLocal(store(), { storage_object_id: OBJECT, display_name: `${MARKER}.txt`, description: MARKER, content_type: 'text/plain', size_bytes: 24, scope_id: 'scope-1', pg_channel_id: CHANNEL, pg_folder_id: newSyncRecordId() });
    const [, , file] = mock.createTowerPgChannelFile.mock.calls[0];
    expect(Object.keys(file).sort()).toEqual(['enc', 'folder_id', 'id', 'storage_object_id']);
    noMarker(file);
    expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/files`, file)).not.toThrow();
    const opened = await openSyncEncryptedPayload(path(`/channels/${CHANNEL}/files`), { file: row(file.id, { display_name: '[encrypted]', metadata: { sync_enc: file.enc } }) });
    expect(opened.file).toMatchObject({ display_name: `${MARKER}.txt`, description: MARKER, content_type: 'text/plain' });

    mock.updateTowerPgFile.mockImplementation(async (_w, id, body) => ({ file: row(id, { display_name: '[encrypted]', metadata: { sync_enc: body.enc } }) }));
    await updateTowerPgFileFromLocal(store(), { record_id: file.id, display_name: `${MARKER}-renamed.txt`, version: 2, scope_id: 'scope-1', pg_channel_id: CHANNEL });
    const [, , edit] = mock.updateTowerPgFile.mock.calls[0];
    expect(Object.keys(edit).sort()).toEqual(['enc', 'folder_id', 'row_version']);
    noMarker(edit);
    expect(() => assertSyncEncryptedRequest('PATCH', `/files/${file.id}`, edit)).not.toThrow();

    mock.createTowerPgChannelFileFolder.mockImplementation(async (_w, _c, body) => ({ folder: row(body.id, { title: '[encrypted]', metadata: { sync_enc: body.enc } }) }));
    await createTowerPgFileFolderFromLocal(store(), { title: `Folder ${MARKER}`, scope_id: 'scope-1', channel_id: CHANNEL });
    const [, , folder] = mock.createTowerPgChannelFileFolder.mock.calls[0];
    expect(Object.keys(folder).sort()).toEqual(['enc', 'id', 'parent_folder_id']);
    noMarker(folder);
    expect(() => assertSyncEncryptedRequest('POST', `/channels/${CHANNEL}/file-folders`, folder)).not.toThrow();
  });
});

describe('legacy workspaces are byte-identical (no encryption state)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureViewer(ALICE, async () => null);
    mock.getTowerPgChannelDocs.mockResolvedValue({ docs: [] });
  });

  it('still sends plaintext comments, thread titles and folders exactly as before', async () => {
    mock.createTowerPgTaskComment.mockResolvedValue({ comment: row('c1', { task_id: TASK, body: 'hi' }) });
    await createTowerPgTaskCommentFromLocal(store(), { record_id: 'l', target_record_id: TASK, body: `hi ${MARKER}` });
    const [, , comment] = mock.createTowerPgTaskComment.mock.calls[0];
    expect(comment).toMatchObject({ body: `hi ${MARKER}` });
    expect(comment).not.toHaveProperty('enc');
    expect(comment).not.toHaveProperty('id');

    mock.updateTowerPgThread.mockResolvedValue({ thread: row(THREAD, { title: 'T' }) });
    await updateTowerPgThreadTitleFromLocal(store(), { record_id: THREAD, pg_thread_id: THREAD, channel_id: CHANNEL, pg_thread_version: 2 }, 'T');
    expect(mock.updateTowerPgThread.mock.calls[0][2]).toEqual({ title: 'T', row_version: 2 });

    mock.createTowerPgChannelFileFolder.mockResolvedValue({ folder: row('f1', { title: 'F' }) });
    await createTowerPgFileFolderFromLocal(store(), { title: 'F', scope_id: 'scope-1', channel_id: CHANNEL });
    expect(mock.createTowerPgChannelFileFolder.mock.calls[0][2]).toMatchObject({ title: 'F' });
    expect(mock.createTowerPgChannelFileFolder.mock.calls[0][2]).not.toHaveProperty('enc');
  });
});
