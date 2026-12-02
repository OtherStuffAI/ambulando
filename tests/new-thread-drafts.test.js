import { afterEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { openWorkspaceDb, getWorkspaceDb, deleteWorkspaceDb } from '../src/db.js';
import { persistNewThreadDraft, restoreNewThreadDraft, clearNewThreadDraft } from '../src/new-thread-drafts.js';
const databases = [];
async function setup() {
  const key = `composer-${crypto.randomUUID()}`;
  databases.push(key);
  await openWorkspaceDb(key).open();
  return store();
}
function store() {
  const s = { session: { npub: 'actor' }, currentWorkspace: { workspaceId: 'workspace', directHttpsUrl: 'http://localhost:3100', appNpub: 'app' },
    deckThreadComposerOpen: true, threadInput: 'original', threadTitleDraft: 'Title', deckThreadTitleManuallyEdited: true,
    deckThreadCreateRequestId: 'request', threadFileDrafts: [], threadAudioDrafts: [], chatComposerDrafts: {},
    selectedAgentMentionsByComposer: { thread: [{ type: 'agent', npub: 'helper', label: 'Helper' }] },
    getChatComposerDraftKey: () => 'workspace:scope:channel:__new_thread__',
  };
  s.restoreChatComposerDraft = () => {
    const d = s.chatComposerDrafts[s.getChatComposerDraftKey()];
    Object.assign(s, { threadInput: d.value, threadTitleDraft: d.title, deckThreadCreateRequestId: d.requestId, threadFileDrafts: d.fileDrafts, threadAudioDrafts: d.audioDrafts });
  };
  return s;
}
afterEach(async () => { for (const key of databases.splice(0)) await deleteWorkspaceDb(key); });
describe('local new-thread recovery', () => {
  it('upgrades an existing version-48 database without losing messages or documents', async () => {
    const key = `migration-${crypto.randomUUID()}`; databases.push(key);
    const old = new Dexie(`wingman-fd-ws-${key}`);
    old.version(48).stores({ documents: 'record_id', chat_messages: 'record_id' });
    await old.open(); await old.documents.put({ record_id: 'doc', content: 'keep' });
    await old.chat_messages.put({ record_id: 'message', body: 'keep' }); old.close();
    const upgraded = openWorkspaceDb(key); await upgraded.open();
    expect(upgraded.verno).toBe(50);
    expect((await upgraded.documents.get('doc')).content).toBe('keep');
    expect((await upgraded.chat_messages.get('message')).body).toBe('keep');
    expect(await persistNewThreadDraft(store())).toBe(true);
  });
  it('orders a pending write before its matching clear without resurrecting it', async () => {
    const s = await setup();
    const writing = persistNewThreadDraft(s);
    const clearing = clearNewThreadDraft(s, { value: s.threadInput, title: s.threadTitleDraft, titleManuallyEdited: true,
      requestId: 'request', mentions: s.selectedAgentMentionsByComposer.thread, fileDrafts: [], audioDrafts: [] });
    s.deckThreadComposerOpen = false;
    expect(await writing).toBe(true); expect(await clearing).toBe(true);
    expect(await getWorkspaceDb().chat_composer_drafts.count()).toBe(0);
  });
  it('does not write after an account or workspace generation boundary', async () => {
    const s = await setup(); const writing = persistNewThreadDraft(s); s._workspaceSelectionGeneration = 2;
    expect(await writing).toBe(false); expect(await getWorkspaceDb().chat_composer_drafts.count()).toBe(0);
  });
  it('does not clear a newer draft saved by another window', async () => {
    const s = await setup(); await persistNewThreadDraft(s);
    const original = { value: s.threadInput, title: s.threadTitleDraft, titleManuallyEdited: true, requestId: 'request',
      mentions: s.selectedAgentMentionsByComposer.thread, fileDrafts: [], audioDrafts: [] };
    const second = store(); await restoreNewThreadDraft(second); second.threadInput = 'other window'; await persistNewThreadDraft(second);
    expect(await clearNewThreadDraft(s, original)).toBe(false);
    const fresh = store(); await restoreNewThreadDraft(fresh); expect(fresh.threadInput).toBe('other window');
  });

  it('restores text, title, mentions and request identity in a fresh store', async () => {
    const s = await setup();
    expect(await persistNewThreadDraft(s)).toBe(true);
    const fresh = store(); fresh.threadInput = ''; fresh.deckThreadCreateRequestId = 'new-id';
    expect(await restoreNewThreadDraft(fresh)).toBe(true);
    expect(fresh.threadInput).toBe('original');
    expect(fresh.threadTitleDraft).toBe('Title');
    expect(fresh.deckThreadCreateRequestId).toBe('request');
    expect(fresh.chatComposerDrafts[fresh.getChatComposerDraftKey()].mentions).toEqual(s.selectedAgentMentionsByComposer.thread);
  });
  it('finishes captured writes on modal dismissal and survives sync-state resets', async () => {
    const s = await setup(); const pending = persistNewThreadDraft(s); s.deckThreadComposerOpen = false;
    expect(await pending).toBe(true);
    await getWorkspaceDb().sync_state.clear();
    expect(await restoreNewThreadDraft(store())).toBe(true);
  });
  it.each(['sessionNpub', 'baseUrl', 'appNpub', 'workspaceId', 'channel'])('partitions %s', async field => {
    const s = await setup(); await persistNewThreadDraft(s);
    const fresh = store();
    if (field === 'sessionNpub') fresh.session.npub = 'other';
    else if (field === 'baseUrl') fresh.currentWorkspace.directHttpsUrl = 'http://localhost:3101';
    else if (field === 'appNpub') fresh.currentWorkspace.appNpub = 'other';
    else if (field === 'workspaceId') fresh.currentWorkspace.workspaceId = 'other';
    else fresh.getChatComposerDraftKey = () => 'other';
    expect(await restoreNewThreadDraft(fresh)).toBe(false);
    expect(fresh.chatComposerDrafts).toEqual({});
  });
  it('does not apply a late restore over newer typing or a changed account', async () => {
    const s = await setup(); await persistNewThreadDraft(s);
    const db = getWorkspaceDb(), originalGet = db.chat_composer_drafts.get.bind(db.chat_composer_drafts);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const spy = vi.spyOn(db.chat_composer_drafts, 'get').mockImplementation(async key => { await held; return originalGet(key); });
    const fresh = store(); const restoring = restoreNewThreadDraft(fresh);
    await Promise.resolve(); fresh.threadInput = 'newer'; release();
    expect(await restoring).toBe(false); expect(fresh.threadInput).toBe('newer');
    spy.mockRestore();
  });
  it('rejects stale independent composers instead of overwriting newer saved input', async () => {
    const s = await setup(); await persistNewThreadDraft(s);
    const second = store(); await restoreNewThreadDraft(second);
    s.threadInput = 'winner'; await persistNewThreadDraft(s);
    second.threadInput = 'stale'; expect(await persistNewThreadDraft(second)).toBe(false);
    expect(second.error).toContain('Another window');
    const fresh = store(); await restoreNewThreadDraft(fresh); expect(fresh.threadInput).toBe('winner');
  });
  it('clears only the accepted snapshot, preserves newer input and completes after dismissal', async () => {
    const s = await setup(); await persistNewThreadDraft(s);
    const draft = { value: 'original', title: 'Title', titleManuallyEdited: true, requestId: 'request', mentions: s.selectedAgentMentionsByComposer.thread, fileDrafts: [], audioDrafts: [] };
    s.threadInput = 'newer'; await persistNewThreadDraft(s);
    expect(await clearNewThreadDraft(s, draft)).toBe(false);
    draft.value = 'newer'; const clear = clearNewThreadDraft(s, draft); s.deckThreadComposerOpen = false;
    expect(await clear).toBe(true); expect(await getWorkspaceDb().chat_composer_drafts.count()).toBe(0);
  });
  it('stores only uploaded references and explicit missing-file/voice markers, never bytes or blob URLs', async () => {
    const s = await setup();
    s.threadFileDrafts = [{ draft_id: 'ready', status: 'ready', storage_object_id: 'object', filename: 'saved.txt', file: new Blob(['private']), preview_url: 'blob:private' },
      { draft_id: 'pending', status: 'uploading', filename: 'pending.txt', file: new Blob(['private']) }];
    s.threadAudioDrafts = [{ draft_id: 'voice', title: 'Voice note', blob: new Blob(['private']) }];
    await persistNewThreadDraft(s);
    const row = (await getWorkspaceDb().chat_composer_drafts.toArray())[0];
    expect(JSON.stringify(row)).not.toContain('private');
    const fresh = store(); await restoreNewThreadDraft(fresh);
    expect(fresh.threadFileDrafts[0]).toMatchObject({ status: 'ready', storage_object_id: 'object' });
    expect(fresh.threadFileDrafts.slice(1).every(file => file.status === 'error' && file.recovery_missing)).toBe(true);
    expect(fresh.error).toContain('not recovered');
  });
  it('reports storage failure without dropping the live draft', async () => {
    const s = await setup(); const spy = vi.spyOn(getWorkspaceDb().chat_composer_drafts, 'put').mockRejectedValue(Error('quota'));
    expect(await persistNewThreadDraft(s)).toBe(false); expect(s.threadInput).toBe('original'); expect(s.error).toContain('quota'); spy.mockRestore();
  });
});

it('coalesces a burst of snapshots to the newest queued value', async () => {
  const s = await setup();
  const writes = [];
  for (let index = 0; index < 74; index++) { s.threadInput = `typing-${index}`; writes.push(persistNewThreadDraft(s)); }
  expect((await Promise.all(writes)).every(Boolean)).toBe(true);
  const rows = await getWorkspaceDb().chat_composer_drafts.toArray(); expect(rows).toHaveLength(1); expect(rows[0].value.value).toBe('typing-73');
});

it('drains a dismissed composer write before its workspace database closes', async () => {
  const { flushNewThreadDrafts } = await import('../src/new-thread-drafts.js');
  const s = await setup(); const writing = persistNewThreadDraft(s); s.deckThreadComposerOpen = false;
  expect(await flushNewThreadDrafts(s)).toBe(true); expect(await writing).toBe(true);
  expect((await getWorkspaceDb().chat_composer_drafts.toArray())[0].value.value).toBe('original');
});

const uploadedVoice = () => ({ draft_id: '00000000-0000-4000-8000-000000000010', kind: 'audio', title: 'Reviewed recording',
  storage_object_id: '00000000-0000-4000-8000-000000000011', mime_type: 'audio/webm;codecs=opus',
  duration_seconds: 3.5, size_bytes: 1200, media_encryption: null, transcript_status: 'pending', transcript_preview: null });

it('recovers completed uploaded voice intent exactly, excluding transient fields', async () => {
  const s = await setup(); const voice = uploadedVoice();
  s.threadAudioDrafts = [{ ...voice, blob: new Blob(['private']), preview_url: 'blob:private', upload_url: 'https://private' }];
  await persistNewThreadDraft(s);
  const row = (await getWorkspaceDb().chat_composer_drafts.toArray())[0];
  expect(row.schemaVersion).toBe(2); expect(JSON.stringify(row)).not.toContain('private');
  const fresh = store(); expect(await restoreNewThreadDraft(fresh)).toBe(true);
  expect(fresh.threadAudioDrafts).toEqual([voice]); expect(fresh.threadFileDrafts).toEqual([]);
  expect(fresh.error).toBeUndefined();
  // Clearing is based on the exact recovered media, just like text/title.
  expect(await clearNewThreadDraft(fresh, fresh.chatComposerDrafts[fresh.getChatComposerDraftKey()])).toBe(true);
  expect(await getWorkspaceDb().chat_composer_drafts.count()).toBe(0);
});

it('retains known encrypted audio metadata without unknown nested fields', async () => {
  const s = await setup(); const encryption = { scheme: 'aes-gcm', key_b64: btoa('k'.repeat(32)), iv_b64: btoa('i'.repeat(12)) };
  s.threadAudioDrafts = [{ ...uploadedVoice(), media_encryption: { ...encryption, blob: 'private' } }];
  await persistNewThreadDraft(s); const fresh = store(); await restoreNewThreadDraft(fresh);
  expect(fresh.threadAudioDrafts[0].media_encryption).toEqual(encryption);
  expect(JSON.stringify((await getWorkspaceDb().chat_composer_drafts.toArray())[0])).not.toContain('private');
});

it.each([
  { storage_object_id: '' }, { storage_object_id: 'blob:invalid' }, { draft_id: null }, { kind: 'file' },
  { title: {} }, { mime_type: 'text/plain' }, { mime_type: 'audio/webm\n' },
  { size_bytes: 0 }, { size_bytes: '1200' }, { size_bytes: -1 }, { size_bytes: Infinity },
  { duration_seconds: -1 }, { duration_seconds: '3' }, { duration_seconds: NaN },
  { media_encryption: {} }, { media_encryption: { scheme: 'aes-gcm', key_b64: 'bad', iv_b64: 'bad' } },
  { transcript_status: 'uploading' }, { transcript_preview: {} }, { status: 'uploading' }, { recovery_missing: true },
])('keeps incomplete/corrupt media actionable rather than recoverable (%j)', async patch => {
  const s = await setup(); s.threadAudioDrafts = [{ ...uploadedVoice(), ...patch }];
  await persistNewThreadDraft(s); const fresh = store(); await restoreNewThreadDraft(fresh);
  expect(fresh.threadAudioDrafts).toEqual([]);
  expect(fresh.threadFileDrafts).toEqual([expect.objectContaining({ status: 'error', recovery_missing: true })]);
  expect(fresh.error).toContain('not recovered');
});

it('revalidates media corrupted on disk and preserves a legacy missing-voice marker', async () => {
  const s = await setup(); s.threadAudioDrafts = [uploadedVoice()]; await persistNewThreadDraft(s);
  const table = getWorkspaceDb().chat_composer_drafts; const row = (await table.toArray())[0];
  row.value.audioDrafts[0].size_bytes = null; await table.put(row);
  const fresh = store(); await restoreNewThreadDraft(fresh);
  expect(fresh.threadAudioDrafts).toEqual([]); expect(fresh.threadFileDrafts[0].recovery_missing).toBe(true);
  row.schemaVersion = 1; row.value.audioDrafts = []; row.value.fileDrafts = fresh.threadFileDrafts; await table.put(row);
  const legacy = store(); expect(await restoreNewThreadDraft(legacy)).toBe(true);
  expect(legacy.threadAudioDrafts).toEqual([]); expect(legacy.threadFileDrafts).toEqual(fresh.threadFileDrafts);
});

it('does not clear newer recordings or apply a late restore over a new recording', async () => {
  const s = await setup(); s.threadAudioDrafts = [uploadedVoice()]; await persistNewThreadDraft(s);
  const original = { ...s.chatComposerDrafts[s.getChatComposerDraftKey()], value: s.threadInput, title: s.threadTitleDraft,
    titleManuallyEdited: true, requestId: 'request', mentions: s.selectedAgentMentionsByComposer.thread,
    fileDrafts: [], audioDrafts: s.threadAudioDrafts };
  const other = store(); await restoreNewThreadDraft(other);
  other.threadAudioDrafts = [{ ...uploadedVoice(), draft_id: '00000000-0000-4000-8000-000000000012' }];
  await persistNewThreadDraft(other); expect(await clearNewThreadDraft(s, original)).toBe(false);
  const fresh = store(); const table = getWorkspaceDb().chat_composer_drafts;
  const get = table.get.bind(table); let release;
  const held = new Promise(resolve => { release = resolve; });
  const spy = vi.spyOn(table, 'get').mockImplementation(async key => { await held; return get(key); });
  const restoring = restoreNewThreadDraft(fresh); await Promise.resolve();
  fresh.threadAudioDrafts = [{ ...uploadedVoice(), title: 'New live recording' }]; release();
  expect(await restoring).toBe(false); expect(fresh.threadAudioDrafts[0].title).toBe('New live recording'); spy.mockRestore();
});
