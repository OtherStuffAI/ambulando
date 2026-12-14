import { bytesToHex } from '@noble/hashes/utils.js';
import { createBody, fileSlot, partSlot, PART, MAX } from './engine.js';

// Only consecutive dataavailable blobs from one uninterrupted Opus/WebM
// recorder are admitted. Never remux, rewrite the header or finalize here.
export function growingRecording(job, { client, persist, progress, discard, notice }) {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = [];
  let written = Promise.resolve();
  let captured = 0;
  let confirmed = 0;
  let sequence = 0;
  let active = false;
  let blocked = false;
  let stopped = false;
  let retry;
  let session;

  async function drain() {
    if (active || blocked || stopped || captured - confirmed <= PART) return;
    active = true;
    clearTimeout(retry);
    retry = null;
    try {
      await fileSlot(async () => {
        signal.throwIfAborted();
        const api = client(job, signal);
        const cap = await api.capability();
        if (!cap?.ready || cap.part_bytes !== PART || !Number.isSafeInteger(cap.max_bytes)) {
          blocked = true;
          return;
        }
        while (captured - confirmed > PART) {
          signal.throwIfAborted();
          if (captured > Math.min(MAX, cap.max_bytes)) { blocked = true; return; }
          if (!session) {
            await progress({ creating: true });
            signal.throwIfAborted();
            session = await api.create(createBody(job));
            if (!session?.object_id || session.state !== 'uploading' || session.part_bytes !== PART
                || session.size_bytes !== null) { blocked = true; return; }
            await progress({ object: session.object_id, creating: false });
          }
          await partSlot(async () => {
            signal.throwIfAborted();
            const body = new Blob(pending).slice(0, PART);
            const sha = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', await body.arrayBuffer())));
            signal.throwIfAborted();
            await api.put(session.object_id, { part_number: 1 + confirmed / PART,
              size_bytes: PART, sha256_hex: sha }, body, signal);
          });
          signal.throwIfAborted();
          let consumed = PART;
          while (consumed >= pending[0].size) consumed -= pending.shift().size;
          if (consumed) pending[0] = pending[0].slice(consumed);
          confirmed += PART;
          await progress({ bytes: confirmed });
          notice('Recording · ' + confirmed / 1048576 + ' MiB uploaded');
        }
      });
    } catch (error) {
      if (signal.aborted) return;
      blocked = !(error.retry || error instanceof TypeError || error.name === 'TimeoutError');
      if (!blocked) retry = setTimeout(drain, 15000);
    } finally {
      active = false;
      if (!stopped && (blocked || retry)) notice('Recording locally · Upload interrupted. Retry after Stop.');
    }
  }

  function stop() {
    stopped = true;
    controller.abort();
    clearTimeout(retry);
    return written;
  }
  return {
    id: job.id, name: job.name,
    append(blob) {
      if (stopped || !blob?.size) return;
      const index = sequence++;
      written = written.then(async () => {
        const header = bytesToHex(new Uint8Array(await blob.slice(0,4).arrayBuffer()));
        if ((index === 0) !== (header === '1a45dfa3')) blocked = true;
        await persist(index, blob, captured + blob.size);
        captured += blob.size;
        if (stopped) return;
        pending.push(blob);
        if (blocked) notice('Recording locally · Incremental upload unavailable.');
        else void drain();
      }).catch(() => {
        blocked = true;
        notice('Recording locally · Save a copy before closing. Recovery storage unavailable.');
      });
    },
    stop,
    cancel: () => stop().then(discard),
  };
}
