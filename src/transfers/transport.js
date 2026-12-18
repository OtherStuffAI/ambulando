import { requestTransfer } from '../api.js';
import { fail } from './engine.js';
import { getSyncEncryptionStatus } from '../sync-encryption-runtime.js';

function segment(value) {
  if (!value || value === '.' || value === '..') fail('Missing storage destination.');
  return encodeURIComponent(value);
}

export function routes(ctx, job) {
  const workspace = segment(ctx.workspaceId);
  if (ctx.pg) {
    const base = '/api/v4/flightdeck-pg/workspaces/' + workspace + '/channels/' + segment(job.channel) + '/objects';
    return { base, capabilities: base + '/capabilities' };
  }
  const root = '/api/v5/workspaces/' + workspace;
  return { base: root + '/apps/' + segment(ctx.options.appNpub) + '/tables/' + segment(job.table)
    + '/rows/' + segment(job.key) + '/objects', capabilities: root + '/capabilities' };
}

function check(response) {
  if (response.ok) return;
  if ([401,403].includes(response.status)) fail('Storage access denied.');
  if (response.status === 410) fail('Session expired. Start a new transfer.');
  if (response.status === 413) fail('Storage quota or file limit exceeded.');
  if (response.status === 422) fail('Integrity check failed.');
  if (response.status === 404) fail('Transfer unavailable for this destination.');
  fail('Storage request failed.', response.status >= 500 || [408,429].includes(response.status));
}

export function storageClient(ctx, job, signal, request = requestTransfer) {
  const { base, capabilities } = routes(ctx, job);
  const multipart = base + '/multipart';
  const object = id => multipart + '/' + segment(id);
  const json = async (path, body, method = body ? 'POST' : 'GET') => {
    // Multipart transfers upload plaintext parts straight to object storage; never for an encrypted workspace.
    if ((await getSyncEncryptionStatus(ctx.workspaceId)).enabled) fail('File transfers are not available in an encrypted workspace yet.');
    const response = await request(path, ctx, { body, method, signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]) });
    check(response);
    return response.json();
  };
  return {
    async capability() {
      const result = await json(capabilities);
      return result.features?.find(feature => feature.id === 'app-resource-multipart.v1'
        && feature.version === 1 && feature.ready === true);
    },
    create: body => json(multipart, body),
    status: id => json(object(id)),
    complete: (id, body) => json(object(id) + '/complete', body),
    abort: id => json(object(id), undefined, 'DELETE'),
    async put(id, info, body, partSignal) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const grant = await json(object(id) + '/parts', info);
        const url = new URL(grant.url);
        const checksum = grant.headers?.['x-amz-checksum-sha256'];
        if (url.protocol !== 'https:' || url.username || url.password
          || checksum !== btoa(String.fromCharCode(...info.sha256_hex.match(/../g).map(pair => parseInt(pair, 16)))))
          fail('Invalid storage grant.');
        ctx.assertCurrent();
        partSignal.throwIfAborted();
        const result = await fetch(url, { method: 'PUT', body, mode: 'cors', credentials: 'omit',
          signal: AbortSignal.any([partSignal, AbortSignal.timeout(300000)]),
          redirect: 'error', referrerPolicy: 'no-referrer', headers: { 'x-amz-checksum-sha256': checksum } });
        if (!attempt && [401,403].includes(result.status)) continue;
        check(result);
        return;
      }
    },
    async read(id, range) {
      const path = ctx.pg && job.audioNoteId
        ? '/api/v4/flightdeck-pg/workspaces/' + segment(ctx.workspaceId) + '/audio-notes/' + segment(job.audioNoteId) + '/media'
        : base + '/' + segment(id);
      const result = await request(path, ctx, { range, signal });
      check(result);
      if (!result.body || result.status !== (range ? 206 : 200)) {
        await result.body?.cancel();
        fail('Streaming unavailable.');
      }
      return result;
    },
  };
}
