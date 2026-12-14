import { APP_NPUB } from '../app-identity.js';
import { createQueue, handles } from './queue.js';
import { PART, fileSlot } from './engine.js';
import { storageClient } from './transport.js';
import './panel.css';

const amount = size => size >= 1048576 ? (size / 1048576).toFixed(1) + ' MiB' : Math.round(size / 1024) + ' KiB';
function summary(rows) {
  const total = rows.reduce((a, r) => a + r.size, 0);
  const bytes = rows.reduce((a, r) => a + r.bytes, 0);
  const rate = rows.reduce((a, r) => a + (r.state === 'Uploading' ? r.speed || 0 : 0), 0);
  return amount(bytes) + ' / ' + amount(total) + (rate && bytes < total
    ? ' · ' + amount(rate) + '/s · ' + Math.ceil((total - bytes) / rate) + 's left' : '');
}

function boundary(store) {
  const ctx = store.captureStorageUploadContext();
  if (!store.session?.npub || !ctx.workspaceId || !ctx.options.baseUrl || !store.workspaceOwnerNpub) return '';
  let url;
  try { url = new URL(ctx.options.baseUrl, location.origin); }
  catch { return ''; }
  if (url.search || url.hash || url.username || url.password) return '';
  return JSON.stringify([url.href, store.session.npub, store.workspaceOwnerNpub, ctx.workspaceId,
    store.currentWorkspaceKey, ctx.options.appNpub || APP_NPUB, Boolean(ctx.pg)]);
}

export function installTransfers(Alpine) {
  const store = Alpine.store('chat');
  let queue;
  let scope;
  const error = () => { store.error = 'Transfers could not save progress. Check local storage and the selected workspace.'; };
  const action = (id, command, file) => {
    if (['Cancel','Dismiss'].includes(command) && ui.rows.find(row => row.id === id)?.recording
      && !window.confirm('Delete the local recording? Save a copy first if you need it.')) return;
    return queue?.action(id, command, file).catch(error);
  };
  const ui = Alpine.reactive({
    rows: [], open: false, action, summary,
    wifiSupported: Boolean(navigator.connection?.type),
    controls(row) {
      if (row.state === 'Recording') return [];
      if (row.state === 'Unfinished recording') return ['Cancel'];
      if (row.state === 'Done' && row.kind === 'chat' && !row.recording) return ['Attach', 'Dismiss'];
      if (['Check Files', 'Done'].includes(row.state)) return ['Dismiss'];
      if (row.state === 'Ready') return ['Attach', 'Dismiss'];
      if (row.cancel) return row.state === 'Cleanup failed' ? ['Retry', 'Dismiss'] : [];
      if (row.state === 'Choose original file') return ['Cancel'];
      return [row.state === 'Paused' ? 'Resume' : row.state === 'Failed' ? 'Retry' : 'Pause', 'Cancel'];
    },
    async pick(input, context = '') {
      const original = scope;
      const composer = context && store.getChatComposerDraftKey(context);
      if (!window.showOpenFilePicker) return input.click();
      try {
        const chosen = await window.showOpenFilePicker({ multiple: true });
        const files = await Promise.all(chosen.map(async handle => {
          const file = await handle.getFile();
          handles.set(file, handle);
          return file;
        }));
        if (scope !== original || (context && composer !== store.getChatComposerDraftKey(context))) {
          store.error = 'Destination changed. Select the files again.';
          return;
        }
        if (context) {
          for (const file of files) store.addChatFileDraftAtCaret(file, context);
        } else await store.enqueueFileUploads(files);
      } catch (e) { if (e.name !== 'AbortError') store.error = 'Could not open the selected files. Try dropping them instead.'; }
    },
  });
  Alpine.store('transfers', ui);
  store.withUploadSlot = fileSlot;
  store.beginRecordingTransfer = (destination, notice) => {
    if (!queue || scope !== boundary(store) || !destination.channel || !destination.key) return null;
    return queue.capture(destination, notice);
  };
  store.cancelTransfer = id => action(id, 'Cancel');
  store.retryTransfer = id => action(id, 'Retry');
  store.queueTransfer = async (file, destination) => {
    if (file.size <= PART) return false;
    if (!queue || !store.captureStorageUploadContext().pg || scope !== boundary(store) || !destination.channel) throw new Error('Select a connected workspace and channel.');
    await queue.add(file, destination);
    ui.open = true;
    return true;
  };
  Alpine.effect(() => {
    const next = boundary(store);
    if (scope === next) return;
    if (scope) store.stopAudioPlayback?.();
    queue?.close();
    queue = null;
    scope = next;
    ui.rows = [];
    ui.open = false;
    if (!scope || !store.captureStorageUploadContext().pg) return;
    const check = () => {
      if (next !== boundary(store)) throw new DOMException('Workspace changed', 'AbortError');
    };
    queue = createQueue({
      scope, onError: error,
      client(job, signal) {
        check();
        const ctx = store.captureStorageUploadContext();
        return storageClient(ctx, job, signal);
      },
      render(rows) {
        ui.rows = rows;
        for (const row of rows) {
          if (row.kind !== 'chat' || store.getChatComposerDraftKey(row.context) !== row.key) continue;
          const drafts = store.getChatFileDrafts(row.context);
          const draft = drafts.find(d => d.draft_id === row.id);
          if (!draft || draft.status === 'ready') continue;
          if (row.cancel) {
            draft.transfer = false;
            store.removeChatFileDraft(row.id, row.context);
          }
          else if (row.state === 'Failed') Object.assign(draft, { status: 'error', error: row.error });
          else Object.assign(draft, { status: 'uploading', error: '' });
        }
      },
      async publish(job, signal, explicit) {
        check();
        signal.throwIfAborted();
        if (job.recording && !explicit) return false;
        if (job.kind === 'files') {
          await store.publishTransferFile(job, check);
          return true;
        }
        const context = job.context;
        if (store.getChatComposerDraftKey(context) !== job.key) {
          if (explicit) store.error = 'Open the original conversation to attach this file.';
          return false;
        }
        if (job.recording) {
          const destination = context === 'thread' ? 'thread' : 'chat';
          const voiceDrafts = store.getAudioDraftsForContext(destination);
          if (!voiceDrafts.some(d => d.draft_id === job.id)) {
            store.setAudioDraftsForContext(destination, [...voiceDrafts, {
              draft_id: job.id, kind: 'audio', title: job.title, storage_object_id: job.object,
              mime_type: job.type, duration_seconds: job.duration, size_bytes: job.size,
              media_encryption: null, transcript_status: 'pending', transcript_preview: null,
            }]);
          }
          return true;
        }
        const drafts = store.getChatFileDrafts(context);
        const draft = drafts.find(d => d.draft_id === job.id);
        if (draft?.status === 'ready') return true;
        if (!draft && !explicit) return false;
        const ready = { ...draft, draft_id: job.id, composer_draft_key: job.key,
          kind: draft?.kind || 'file', filename: job.name, content_type: job.type, size_bytes: job.size,
          storage_object_id: job.object, sha256_hex: job.digest, status: 'ready', error: '', upload_inflight: false };
        delete ready.transfer;
        store.setChatFileDrafts(context, draft ? drafts.map(d => d.draft_id === job.id ? ready : d) : [...drafts, ready]);
        store.resolveChatFileDraftInlineToken(job.id, context, store.createStorageMarkdown(job.object, job.name), ready);
        return true;
      },
    });
  });
}
