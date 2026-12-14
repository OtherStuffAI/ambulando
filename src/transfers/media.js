import { storageClient } from './transport.js';

export function streamingSource(store, row, backend, client = storageClient) {
  const ctx = store.captureStorageUploadContext();
  const workspace = row.workspace_id || row.pg_workspace_id;
  if (!ctx.pg || (workspace && workspace !== ctx.workspaceId)
    || backend.replace(/\/+$/, '') !== ctx.options.baseUrl.replace(/\/+$/, ''))
    throw new Error('Open this file in its original workspace.');
  const channel = row.channel_id || row.pg_channel_id;
  const id = row.object_id || row.pg_storage_object_id;
  const controller = new AbortController();
  const api = client(ctx, { channel, audioNoteId: row.audioNoteId }, controller.signal);
  const token = crypto.randomUUID();
  const worker = navigator.serviceWorker;
  const respond = async event => {
    if (event.source !== worker.controller || event.data?.token !== token || !event.ports[0]) return;
    const port = event.ports[0];
    try {
      const result = await api.read(id, event.data.range);
      ctx.assertCurrent();
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      for (const key of ['Content-Type','Content-Length','Content-Range','Accept-Ranges']) {
        if (result.headers.has(key)) headers[key] = result.headers.get(key);
      }
      if (!/^(audio|video)\//i.test(headers['Content-Type'])) {
        await result.body.cancel();
        throw new Error();
      }
      port.postMessage({ status: result.status, headers, body: result.body }, [result.body]);
    } catch { port.postMessage(null); }
    finally { port.close(); }
  };
  const media = /^(audio|video)\//i.test(row.content_type || row.content_storage_content_type || '');
  if (media && worker?.controller) worker.addEventListener('message', respond);
  return {
    url: media && worker?.controller ? '/_transfer_media/' + token : '',
    async save(name) {
      if (!window.showSaveFilePicker) throw new Error('Use a browser with disk streaming support to save this large file.');
      const handle = await window.showSaveFilePicker({ suggestedName: name });
      const result = await api.read(id);
      ctx.assertCurrent();
      const output = await handle.createWritable();
      await result.body.pipeTo(output, { signal: controller.signal });
    },
    close() {
      worker?.removeEventListener('message', respond);
      controller.abort();
    },
  };
}
