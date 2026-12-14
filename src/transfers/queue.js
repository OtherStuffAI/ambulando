import { growingRecording } from './growing.js';
import Dexie, { liveQuery } from 'dexie';
import { createBody, fileSlot, transfer } from './engine.js';

const db = new Dexie('ambulando-transfers');
db.version(1).stores({ jobs: 'id,scope', handles: 'id' });
db.version(2).stores({ chunks: '[id+sequence],id' });
const stopped = new Set(['Unfinished recording', 'Paused', 'Failed', 'Done', 'Choose original file', 'Ready', 'Check Files', 'Cleanup failed']);
export const handles = new WeakMap();

export function createQueue({ scope, client, publish, render, onError }) {
  const sources = new Map();
  const running = new Map();
  const captures = new Map();
  const jobs = db.jobs;
  let closed = false;
  let timer;
  let rows = [];
  const wifiBlocked = job => job.wifi && !job.cancel && navigator.connection?.type !== 'wifi';

  async function change(id, patch) {
    await db.transaction('rw', jobs, async () => {
      const job = await jobs.get(id);
      if (job?.scope === scope && !closed) await jobs.update(id, patch);
    });
  }

  async function remove(id) {
    await db.transaction('rw', jobs, db.handles, db.chunks, async () => {
      if ((await jobs.get(id))?.scope !== scope) return;
      await db.handles.delete(id);
      await db.chunks.where('id').equals(id).delete();
      await jobs.delete(id);
    });
    sources.delete(id);
  }

  async function run(id, signal) {
    const job = await jobs.get(id);
    if (signal.aborted || closed || !job || wifiBlocked(job) || job.scope !== scope || stopped.has(job.state) || job.next > Date.now()) return;
    const save = async patch => {
      signal.throwIfAborted();
      Object.assign(job, patch);
      await db.transaction('rw', jobs, async () => {
        const current = await jobs.get(id);
        signal.throwIfAborted();
        if (!current || current.scope !== scope || current.control !== job.control
          || current.state === 'Done' || (current.state === 'Check Files' && patch.state !== 'Done')) throw new DOMException('Changed', 'AbortError');
        await jobs.update(id, { ...patch, partBytes: job.partBytes });
      });
    };
    try {
      const api = client(job, signal);
      if (job.cancel) {
        // Resolve an ambiguous create with exactly the same mutation before aborting.
        if (!job.object && job.creating) {
          const created = await api.create(createBody(job));
          if (!created?.object_id) throw new Error();
          await save({ object: created.object_id, creating: false });
        }
        if (job.object) await api.abort(job.object);
        return await remove(id);
      }
      let file = sources.get(id);
      if (!file && !['Verifying','Verified'].includes(job.state)) {
        const { handle, recording } = await db.handles.get(id) || {};
        if (recording) file = recording;
        if (handle) file = await handle.getFile().catch(() => null);
        if (!file && !job.digest) return await save({ state: 'Choose original file' });
      }
      await transfer({ job, file, api, save, signal });
      if (!['Ready', 'Verified'].includes(job.state)) return;
      signal.throwIfAborted();
      sources.delete(id);
      if (!job.recording) await db.handles.delete(id);
      // Typed file creation has no replay guarantee. Persist the uncertain
      // boundary before handing off, including across tab/process termination.
      if (job.kind === 'files') await save({ state: 'Check Files', error: 'Check the destination before trying again.' });
      if (await publish(job, signal)) await save({ state: 'Done', parts: [], error: '' });
    } catch (error) {
      if (closed || signal.aborted || error.name === 'AbortError') return;
      if (job.state === 'Check Files' || job.state === 'Ready') return;
      const attempts = (job.attempts || 0) + 1;
      const retry = error.retry || error instanceof TypeError || error.name === 'TimeoutError';
      const verifying = error.transfer && error.message === 'Verifying';
      await save({
        speed: 0, attempts, next: Date.now() + Math.min(60000, 1000 * 2 ** Math.min(attempts, 6)),
        state: verifying ? 'Verifying' : retry && attempts <= 8 ? 'Retrying' : job.cancel ? 'Cleanup failed' : 'Failed',
        error: error.transfer ? error.message : 'Transfer interrupted. Check the connection or reselect the file.',
      });
    }
  }

  function pump() {
    clearTimeout(timer);
    if (closed) return;
    let wait = Infinity;
    for (const job of rows) {
      const active = running.get(job.id);
      if (active) {
        if (active.control !== job.control || wifiBlocked(job)) active.abort();
        continue;
      }
      if (stopped.has(job.state) || wifiBlocked(job) || navigator.onLine === false && !(job.cancel && !job.object)) continue;
      if (job.next > Date.now()) {
        wait = Math.min(wait, job.next - Date.now());
        continue;
      }
      if (running.size >= 3) continue;
      const controller = new AbortController();
      controller.control = job.control;
      running.set(job.id, controller);
      const work = () => fileSlot(() => run(job.id, controller.signal));
      const task = navigator.locks
        ? navigator.locks.request('transfer-' + job.id, { ifAvailable: true }, lock => lock && work())
        : work();
      task.catch(error => { if (!controller.signal.aborted) onError(error); }).finally(() => {
        running.delete(job.id);
        if (!closed) setTimeout(pump, 350);
      });
    }
    if (Number.isFinite(wait)) timer = setTimeout(pump, Math.max(1, wait));
  }

  const refresh = () => render(rows.map(row => captures.has(row.id) ? { ...row, state: 'Recording' }
    : wifiBlocked(row) && !stopped.has(row.state)
    ? { ...row, state: 'Waiting for Wi-Fi', speed: 0 } : row));
  const subscription = liveQuery(() => jobs.where('scope').equals(scope).toArray()).subscribe({
    next(data) {
      if (closed) return;
      rows = data.sort((a,b) => b.created - a.created);
      refresh();
      pump();
    },
    error: onError,
  });
  const reconnect = () => {
    if (closed) return;
    refresh();
    for (const row of rows) if (row.state === 'Retrying') void change(row.id, { next: 0 }).catch(onError);
    pump();
  };
  window.addEventListener('online', reconnect);
  navigator.connection?.addEventListener?.('change', reconnect);
  return {
    capture(destination, notice) {
      const id = crypto.randomUUID();
      const job = { ...destination, id, scope, type: 'audio/webm', growing: true, recording: true,
        created: Date.now(), control: 0, bytes: 0, state: 'Unfinished recording' };
      const capture = growingRecording(job, {
        client, notice,
        persist: (sequence, blob, size) => db.transaction('rw', jobs, db.chunks, async () => {
          if (closed) throw new Error();
          if (!sequence) await jobs.add({ ...job, size });
          else if (!await jobs.update(id, { size })) throw new Error();
          await db.chunks.add({ id, sequence, blob });
        }),
        progress: patch => db.transaction('rw', jobs, async () => {
          const current = await jobs.get(id);
          if (closed || current?.state !== 'Unfinished recording') throw new Error();
          await jobs.update(id, patch);
        }),
        async discard() {
          captures.delete(id);
          if (closed) return;
          const record = await jobs.get(id);
          if (record?.object || record?.creating) await change(id, { cancel: true, state: 'Cancelling' });
          else await remove(id);
        },
      });
      captures.set(id, capture);
      return capture;
    },
    async add(file, destination) {
      if (closed) throw new Error();
      const { id } = destination;
      sources.set(id, file);
      await db.transaction('rw', jobs, db.handles, db.chunks, async () => {
        if (destination.recording) await db.handles.put({ id, recording: file });
        else if (handles.has(file)) await db.handles.put({ id, handle: handles.get(file) });
        const prior = destination.growing ? await jobs.get(id) : null;
        if (prior && (prior.scope !== scope || prior.state !== 'Unfinished recording')) throw new Error();
        if (destination.growing) await db.chunks.where('id').equals(id).delete();
        const enqueue = prior ? jobs.put.bind(jobs) : jobs.add.bind(jobs);
        await enqueue({ ...prior, ...destination, scope, created: Date.now(), control: 0,
          name: file.name, modified: file.lastModified, type: file.type?.split(';')[0] || 'application/octet-stream', size: file.size, bytes: 0, state: 'Queued' });
      }).catch(error => { sources.delete(id); throw error; });
      captures.delete(id);
    },
    async action(id, action, file) {
      const row = rows.find(item => item.id === id);
      if (!row || closed) return;
      if (action === 'Wi-Fi') return change(id, { wifi: !row.wifi });
      if (action === 'Save recording') {
        const local = await db.handles.get(id);
        const recording = local?.recording || new Blob((await db.chunks.where('id').equals(id).sortBy('sequence'))
          .map(part => part.blob), { type: 'audio/webm' });
        if (!recording.size || closed) return;
        const link = document.createElement('a');
        link.download = row.name;
        link.href = URL.createObjectURL(recording);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        return;
      }
      if (action === 'Dismiss') return remove(id);
      if (action === 'Cancel' && row.cancel) return;
      if (action === 'Attach') {
        if (row.kind === 'chat' && ['Ready', 'Done'].includes(row.state) && await publish(row, new AbortController().signal, true))
          await change(id, { state: 'Done', parts: [] });
        return;
      }
      if (['Done','Check Files','Ready'].includes(row.state)) return;
      if (file) sources.set(id, file);
      running.get(id)?.abort();
      const cancel = action === 'Cancel' || row.cancel;
      if (cancel) sources.delete(id);
      await change(id, { state: cancel ? 'Cancelling' : action === 'Pause' ? 'Paused' : 'Queued',
        cancel, control: row.control + 1, speed: 0, next: 0, error: '', attempts: 0 });
    },
    close() {
      closed = true;
      subscription.unsubscribe();
      clearTimeout(timer);
      window.removeEventListener('online', reconnect);
      navigator.connection?.removeEventListener?.('change', reconnect);
      for (const controller of running.values()) controller.abort();
      for (const capture of captures.values()) void capture.stop();
      captures.clear();
      sources.clear();
    },
  };
}
