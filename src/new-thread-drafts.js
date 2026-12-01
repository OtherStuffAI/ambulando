// Local recovery only: never sync composer drafts or reuse them as commands.
import { getWorkspaceDb } from './db.js';
import { resolveTowerPgWorkspaceContext } from './pg-workspace-context.js';
import { readLiveChatDraft } from './chat-composer-draft.js';

const journals = new WeakMap();
const missingMessage = 'This attachment was not recovered after reload. Remove it and attach the original again before sending.';
function capture(store) {
  if (!store.deckThreadComposerOpen) return null;
  const context = resolveTowerPgWorkspaceContext(store);
  if (!context.sessionNpub || !context.workspaceId || !context.baseUrl) return null;
  let db;
  try { db = getWorkspaceDb(); } catch { return null; }
  const draftKey = store.getChatComposerDraftKey('thread');
  if (!draftKey) return null;
  const key = JSON.stringify([db.name, context.baseUrl, context.appNpub, context.workspaceId, context.sessionNpub, draftKey]);
  let states = journals.get(store);
  if (!states) journals.set(store, states = new Map());
  if (!states.has(key)) states.set(key, { revision: null, tail: Promise.resolve(), sequence: 0, writeSequence: 0 });
  const captured = { db, key, draftKey, context, generation: context.generation, state: states.get(key) };
  captured.state.captured = captured;
  return captured;
}
function current(store, captured) {
  const now = capture(store);
  return now?.db === captured.db && now.key === captured.key && now.generation === captured.generation;
}
function fileReference(file, index) {
  const fields = ['draft_id', 'kind', 'filename', 'content_type', 'size_bytes', 'storage_object_id', 'sha256_hex', 'text_attachment', 'composer_draft_key', 'created_at'];
  const result = Object.fromEntries(fields.filter(key => file[key] !== undefined).map(key => [key, file[key]]));
  if (file.status === 'ready' && file.storage_object_id && !file.recovery_missing) return { ...result, draft_id: file.draft_id || `saved-file-${index}`, status: 'ready', preview_url: '' };
  return { ...result, draft_id: file.draft_id || `missing-file-${index}`, status: 'error', error: missingMessage, recovery_missing: true };
}
// Only completed uploads enter the audio draft list. Recover their reference,
// never recorder bytes, upload URLs or arbitrary extension fields.
function audioReference(note) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!note || note.kind !== 'audio' || !uuid.test(note.draft_id) || !uuid.test(note.storage_object_id)
    || typeof note.title !== 'string' || typeof note.mime_type !== 'string'
    || !/^audio\/[a-z0-9.+-]+(?:;[a-z0-9= .,+-]+)?$/i.test(note.mime_type)
    || !Number.isSafeInteger(note.size_bytes) || note.size_bytes <= 0
    || !(note.duration_seconds === null || (Number.isFinite(note.duration_seconds) && note.duration_seconds > 0))
    || note.transcript_status !== 'pending' || note.transcript_preview !== null
    || (note.status !== undefined && note.status !== 'ready') || note.recovery_missing) return null;
  const encryption = note.media_encryption;
  if (encryption !== null && (!encryption || encryption.scheme !== 'aes-gcm'
    || typeof encryption.key_b64 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encryption.key_b64)
    || typeof encryption.iv_b64 !== 'string' || !/^[A-Za-z0-9+/]{16}$/.test(encryption.iv_b64))) return null;
  return {
    draft_id: note.draft_id, kind: 'audio', title: note.title, storage_object_id: note.storage_object_id,
    mime_type: note.mime_type, duration_seconds: note.duration_seconds, size_bytes: note.size_bytes,
    media_encryption: encryption === null ? null : { scheme: 'aes-gcm', key_b64: encryption.key_b64, iv_b64: encryption.iv_b64 },
    transcript_status: note.transcript_status, transcript_preview: null,
  };
}
function missingAudio(note, index) {
  return { draft_id: typeof note?.draft_id === 'string' ? note.draft_id : `missing-voice-${index}`,
    kind: 'file', filename: typeof note?.title === 'string' ? note.title : 'Voice recording',
    status: 'error', error: missingMessage, recovery_missing: true };
}
function snapshot(store, draft = null) {
  const live = draft ? null : readLiveChatDraft(store, 'thread', store.getChatComposerDraftKey('thread'));
  const source = draft || {
    value: live?.value ?? store.threadInput ?? '', mentions: live?.actorMentions ?? store.selectedAgentMentionsByComposer?.thread ?? [],
    title: store.threadTitleDraft, titleManuallyEdited: store.deckThreadTitleManuallyEdited,
    requestId: store.deckThreadCreateRequestId, fileDrafts: store.threadFileDrafts, audioDrafts: store.threadAudioDrafts,
  };
  return {
    value: String(source.value || ''), title: String(source.title || ''), titleManuallyEdited: Boolean(source.titleManuallyEdited),
    requestId: String(source.requestId || ''),
    mentions: (source.mentions || []).map(({ type, npub, label }) => ({ type, npub, label })),
    fileDrafts: [...(source.fileDrafts || []).map(fileReference), ...(source.audioDrafts || []).flatMap((note, index) =>
      audioReference(note) ? [] : [missingAudio(note, index)])],
    audioDrafts: (source.audioDrafts || []).map(audioReference).filter(Boolean),
  };
}
function report(store, captured, error) {
  if (current(store, captured)) store.error = `Could not save the new-thread draft on this device. Keep this window open: ${error.message}`;
}
function enqueue(store, captured, operation) {
  const state = captured.state;
  const work = state.tail.catch(() => {}).then(async () => {
    // Never reopen an old account/database after a boundary change.
    const now = resolveTowerPgWorkspaceContext(store);
    let db;
    try { db = getWorkspaceDb(); } catch { return false; }
    if (db !== captured.db || !db.isOpen() || ['workspaceId', 'sessionNpub', 'baseUrl', 'appNpub', 'generation'].some(key => now[key] !== captured.context[key])) return false;
    return captured.db.transaction('rw', captured.db.chat_composer_drafts, operation);
  });
  state.tail = work;
  return work.catch(error => { report(store, captured, error); return false; });
}
export function persistNewThreadDraft(store) {
  const c = capture(store);
  if (!c) return Promise.resolve(false);
  const value = snapshot(store);
  c.state.sequence++;
  const writeSequence = ++c.state.writeSequence;
  const writing = enqueue(store, c, async () => {
    if (writeSequence !== c.state.writeSequence) return true;
    const prior = await c.db.chat_composer_drafts.get(c.key);
    if ((prior?.revision || null) !== c.state.revision) throw Error('Another window has a newer saved draft. Reopen it before replacing it.');
    const revision = crypto.randomUUID();
    await c.db.chat_composer_drafts.put({ key: c.key, revision, schemaVersion: 2, value });
    c.state.revision = revision;
    return true;
  });
  c.state.writing = writing;
  return writing;
}
export async function restoreNewThreadDraft(store) {
  const c = capture(store);
  if (!c) return false;
  const sequence = c.state.sequence;
  const before = JSON.stringify(snapshot(store));
  try {
    await c.state.tail.catch(() => {});
    if (!current(store, c)) return false;
    const row = await c.db.chat_composer_drafts.get(c.key);
    if (!current(store, c) || c.state.sequence !== sequence || JSON.stringify(snapshot(store)) !== before) return false;
    const memory = store.chatComposerDrafts?.[c.draftKey];
    if (memory && row && JSON.stringify(snapshot(store, memory)) !== JSON.stringify(row.value) && row.revision !== c.state.revision) throw Error('Another window has a newer saved draft. Your current edits are kept here.');
    c.state.revision = row?.revision || null;
    if (!row) return false;
    if (![1, 2].includes(row.schemaVersion) || !row.value || typeof row.value.value !== 'string' || typeof row.value.title !== 'string'
      || typeof row.value.requestId !== 'string' || !row.value.requestId || !Array.isArray(row.value.mentions)
      || !Array.isArray(row.value.fileDrafts) || row.value.fileDrafts.some(file => !file || typeof file.draft_id !== 'string'
        || !['ready', 'error'].includes(file.status)) || !Array.isArray(row.value.audioDrafts)) throw Error('The saved draft format is unavailable. Keep this window open.');
    // A dismissed/reopened modal already has a newer in-memory draft.
    if (store.chatComposerDrafts?.[c.draftKey]) return false;
    // Revalidate durable media at read time too. Legacy journals contain only
    // missing-voice markers; they cannot establish a completed audio upload.
    const recovered = snapshot(store, { ...row.value, audioDrafts: row.schemaVersion === 2 ? row.value.audioDrafts : [] });
    if (row.schemaVersion === 1 && row.value.audioDrafts.length) throw Error('The saved draft format is unavailable. Keep this window open.');
    store.chatComposerDrafts = { ...(store.chatComposerDrafts || {}), [c.draftKey]: recovered };
    store.restoreChatComposerDraft('thread');
    if (recovered.fileDrafts.some(file => file.recovery_missing)) store.error = missingMessage;
    return true;
  } catch (error) { report(store, c, error); return false; }
}
export function prepareNewThreadDraftClear(store, draft) {
  const c = capture(store);
  if (!c || !draft) return () => Promise.resolve(false);
  const expected = JSON.stringify(snapshot(store, draft));
  return () => {
  c.state.sequence++;
  return enqueue(store, c, async () => {
    const prior = await c.db.chat_composer_drafts.get(c.key);
    if (!prior || prior.revision !== c.state.revision || JSON.stringify(prior.value) !== expected) return false;
    await c.db.chat_composer_drafts.delete(c.key);
    c.state.revision = null;
    return true;
  });
  };
}

export function clearNewThreadDraft(store, draft) { return prepareNewThreadDraftClear(store, draft)(); }

// Dismissed composers still own queued writes. Drain only the outgoing account's
// journal before workspace selection closes its database.
export async function flushNewThreadDrafts(store) {
  let db;
  try { db = getWorkspaceDb(); } catch { return true; }
  const context = resolveTowerPgWorkspaceContext(store);
  const pending = [...(journals.get(store)?.values() || [])].filter(state => state.captured.db === db
    && ['workspaceId', 'sessionNpub', 'baseUrl', 'appNpub', 'generation'].every(key => state.captured.context[key] === context[key]));
  const results = await Promise.all(pending.map(state => state.writing || true));
  return results.every(result => result !== false);
}
