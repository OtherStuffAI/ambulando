export const PART = 8 * 1024 * 1024;
export const MAX = 5 * 1024 ** 3;
export const fail = (message, retry = false) => {
  throw Object.assign(new Error(message), { transfer: true, retry });
};

function limit(count) {
  const pending = [];
  return async work => {
    if (count) count--;
    else await new Promise(resolve => pending.push(resolve));
    try { return await work(); }
    finally {
      if (pending.length) pending.shift()();
      else count++;
    }
  };
}

export const fileSlot = limit(3);
export const partSlot = limit(3);

const fingerprints = new WeakMap();
async function fingerprint(file, partBytes, signal) {
  if (fingerprints.has(file)) return fingerprints.get(file);
  signal.throwIfAborted();
  const worker = new Worker(new URL('./hash-worker.js', import.meta.url), { type: 'module' });
  const stop = () => worker.terminate();
  const result = await new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    worker.onmessage = ({ data }) => data ? resolve(data) : reject(new Error());
    worker.onerror = () => reject(new Error());
    worker.postMessage({ file, partBytes });
  }).finally(stop);
  fingerprints.set(file, result);
  return result;
}

function validateSession(job, session) {
  if (!session?.object_id || (job.object && session.object_id !== job.object)
    || session.part_bytes !== job.partBytes || (session.size_bytes !== job.size && !(job.growing && session.size_bytes === null && session.state === 'uploading'))
    || (session.sha256_hex && session.sha256_hex !== job.digest)) fail('Storage identity mismatch.');
  if (session.state === 'expired') fail('Session expired. Start a new transfer.');
  if (!['uploading', 'verifying', 'completed'].includes(session.state)) fail('Storage rejected this transfer.');
}

export function createBody(job) {
  return { client_mutation_id: job.id, file_name: job.name, content_type: job.type,
    size_bytes: job.growing ? null : job.size, sha256_hex: job.growing ? null : job.digest };
}

export async function transfer({ job, file, api, save, signal, hash = fingerprint }) {
  const capability = await api.capability();
  if (!capability?.ready || capability.part_bytes !== PART || !Number.isSafeInteger(capability.max_bytes))
    fail('Resumable uploads unavailable for this workspace.');
  if (!job.size || job.size > Math.min(MAX, capability.max_bytes)) fail('File exceeds the storage limit.');
  job.partBytes = capability.part_bytes;
  if (file) {
    if (file.size !== job.size || file.name !== job.name || (!job.digest && job.modified && file.lastModified !== job.modified)) fail('Choose the original file.');
    await save({ state: 'Checking file' });
    const { digest, parts } = await hash(file, job.partBytes, signal);
    if (job.digest && digest !== job.digest) fail('File changed. Choose the original file.');
    await save({ digest, parts });
  }
  if (!job.digest) fail('Choose the original file.');
  if (!job.object) {
    await save({ creating: true });
    const created = await api.create(createBody(job));
    validateSession(job, created);
    await save({ object: created.object_id, creating: false });
  }
  // A replayed create can refer to an older session. Only GET reconciles parts.
  const session = await api.status(job.object);
  validateSession(job, session);
  await save({ object: session.object_id, expires: session.expires_at });
  let current = session;
  if (session.state === 'uploading') {
    const confirmed = new Set();
    const sizeOf = n => Math.min(PART, job.size - (n - 1) * PART);
    let bytes = 0;
    for (const part of session.parts || []) {
      const n = part.part_number;
      if (!Number.isInteger(n) || n < 1 || n > job.parts.length || confirmed.has(n)
        || part.size_bytes !== sizeOf(n) || part.sha256_hex !== job.parts[n - 1]) fail('Stored part failed verification.');
      confirmed.add(n);
      bytes += part.size_bytes;
    }
    await save({ state: 'Uploading', bytes, speed: 0 });
    if (bytes < job.size && !file) return save({ state: 'Choose original file' });
    const initial = bytes;
    const start = performance.now();
    const missing = job.parts.map((_, i) => i + 1).filter(n => !confirmed.has(n));
    const group = new AbortController();
    const combined = AbortSignal.any([signal, group.signal]);
    const send = async () => {
      while (missing.length) {
        const n = missing.shift();
        await partSlot(async () => {
          combined.throwIfAborted();
          const body = file.slice((n - 1) * PART, n * PART);
          await api.put(job.object, { part_number: n, size_bytes: body.size, sha256_hex: job.parts[n - 1] }, body, combined);
          combined.throwIfAborted();
          bytes += body.size;
          await save({ bytes, speed: (bytes - initial) * 1000 / Math.max(performance.now() - start, 1) });
        });
      }
    };
    const workers = Array.from({ length: job.growing ? 1 : 3 }, send);
    try { await Promise.all(workers); }
    catch (error) {
      group.abort();
      await Promise.allSettled(workers);
      throw error;
    }
  }
  if (current.state !== 'completed') {
    await save({ state: 'Verifying', bytes: job.size, speed: 0 });
    current = await api.complete(job.object, { size_bytes: job.size, sha256_hex: job.digest });
    validateSession(job, current);
    if (current.state === 'verifying') fail('Verifying', true);
  }
  if (current.state !== 'completed' || current.sha256_hex !== job.digest) fail('Storage verification failed.');
  await save({ state: job.kind === 'files' ? 'Verified' : 'Ready', bytes: job.size, speed: 0, error: '' });
}
