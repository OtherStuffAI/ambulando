const { test, expect } = require('playwright/test');
const { build } = require('esbuild');
const path = require('node:path');
const { createHash } = require('node:crypto');

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ browser }, testInfo) => {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    console.log(`FROZEN_COMMAND_RESOURCES ${JSON.stringify({ test: testInfo.title, processes: processInfo.map(({ id, type }) => ({ id, type })), context: 'isolated Playwright context; runner closes after test', geometry: 'headless viewport only' })}`);
  } finally { await cdp.detach(); }
});
let moduleText;
test.beforeAll(async () => {
  const result = await build({ bundle: true, write: false, format: 'esm', logLevel: 'silent',
    define: { __FLIGHT_DECK_PG_APP_NPUB__: JSON.stringify('npub1test') },
    stdin: { resolveDir: path.resolve(__dirname, '../..'), contents: `
      export { audioRecordingManagerMixin } from './src/audio-recording-manager.js';
      export { chatMessageManagerMixin } from './src/chat-message-manager.js';
      export { createTowerPgMessageFromLocal } from './src/pg-write-adapter.js';
      export { openWorkspaceDb, deleteWorkspaceDb, upsertMessage, getMessageById } from './src/db.js';
      export { storeCredentials } from './src/auth/secure-store.js';
      export { setMemorySecret } from './src/auth/nostr.js';
      export { getPublicKey, nip19 } from 'nostr-tools';
    ` } });
  moduleText = result.outputFiles[0].text;
});

for (const width of [390, 1440]) for (const create of [false, true]) test(`signed browser command survives reload and lost response at ${width}px (new thread=${create})`, async ({ page, baseURL }) => {
  const { verifyEvent } = await import('nostr-tools');
  const origin = new URL(baseURL).origin;
  const requests = [];
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const json = request.postData();
      const payload = JSON.parse(json);
      const auth = JSON.parse(Buffer.from(request.headers().authorization.replace(/^Nostr /, ''), 'base64').toString());
      expect(verifyEvent(auth)).toBe(true);
      expect(auth.kind).toBe(27235);
      expect(auth.tags).toContainEqual(['u', request.url()]);
      expect(auth.tags).toContainEqual(['method', 'POST']);
      expect(auth.tags).toContainEqual(['payload', createHash('sha256').update(json).digest('hex')]);
      expect(verifyEvent(payload.message_signature.nostr_event)).toBe(true);
      expect(payload.message_signature.nostr_event.content).toBe('Discuss this saved revision');
      requests.push(json);
      // Simulate a committed request whose successful response was lost.
      return route.fulfill({ status: requests.length === 1 ? 503 : 200, contentType: 'application/json',
        body: JSON.stringify(requests.length === 1 ? { code: 'response_lost' } : { message: {
          id: 'accepted', workspace_id: '00000000-0000-4000-8000-000000000001', channel_id: '00000000-0000-4000-8000-000000000002', thread_id: '00000000-0000-4000-8000-000000000003',
          body: payload.body, metadata: payload.metadata, row_version: 1,
        } }) });
    }
    return route.fulfill({ contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html',
      body: url.pathname.endsWith('.js') ? moduleText : '<title>Synthetic local frozen-command probe</title>' });
  });
  const initialize = async () => page.evaluate(async ({ width, create }) => {
    const m = await import('/__frozen-command.js');
    const secret = new Uint8Array(32); secret[31] = 1;
    await m.storeCredentials({ method: 'ephemeral', pubkey: m.getPublicKey(secret) });
    m.setMemorySecret(secret);
    await m.openWorkspaceDb(`browser-frozen-${width}`).open();
    window.probe = { m, store: { session: { npub: m.nip19.npubEncode(m.getPublicKey(secret)) },
      currentWorkspace: { workspaceId: '00000000-0000-4000-8000-000000000001', directHttpsUrl: location.origin, appNpub: 'npub1test' } } };
    if (create) {
      const store = window.probe.store;
      Object.defineProperties(store, Object.getOwnPropertyDescriptors(m.chatMessageManagerMixin));
      Object.assign(store, { currentWorkspaceKey: `browser-frozen-${width}`, selectedChannelId: '00000000-0000-4000-8000-000000000002',
        channels: [{ record_id: '00000000-0000-4000-8000-000000000002' }],
        threadInput: 'Discuss this saved revision', threadTitleDraft: 'Original title', threadFileDrafts: [], threadAudioDrafts: [],
        selectedAgentMentionsByComposer: { thread: [] }, messages: [], chatComposerDrafts: {},
        containsInlineImageUploadToken: () => false,
      });
      for (const key of ['scheduleChatFeedScrollToBottom', 'scheduleComposerAutosize', 'syncChatPreviewState',
        'scheduleChatPreviewMeasurement', 'scheduleStorageImageHydration', 'reconcileOpenThreadIdentity']) store[key] = () => {};
      store.refreshMessages = async () => {};
    }
  }, { width, create });
  await page.goto(`${origin}/__frozen-command`);
  await initialize();
  const first = await page.evaluate(async create => {
    const { m, store } = window.probe;
    if (create) {
      const result = await store.sendMessage({ composerContext: 'thread-create', clientRequestId: 'pending', threadTitle: 'Original title', returnMessage: true });
      const row = await m.getMessageById('pending');
      return { failed: result === false, snapshot: row?.pg_create_command?.json, error: store.error };
    }
    const row = { record_id: 'pending', pg_client_request_id: 'pending', pg_workspace_id: '00000000-0000-4000-8000-000000000001',
      channel_id: '00000000-0000-4000-8000-000000000002', parent_message_id: 'root', pg_thread_id: '00000000-0000-4000-8000-000000000003', pg_backend: true,
      sender_npub: store.session.npub, body: 'Discuss this saved revision', sync_status: 'failed',
      pg_metadata: { ambulando_artefact_context: { schemaVersion: 1, workspaceID: '00000000-0000-4000-8000-000000000001',
        channelID: '00000000-0000-4000-8000-000000000002', threadID: '00000000-0000-4000-8000-000000000003', workspaceVisible: false, visibleRecordID: '00000000-0000-4000-8000-000000000004',
        open: [{ kind: 'doc', recordID: '00000000-0000-4000-8000-000000000004', revision: '7', revisionKind: 'doc_versions.row_version', historical: true, digest: 'a'.repeat(64) }] } } };
    await m.upsertMessage(row);
    try { await m.createTowerPgMessageFromLocal(store, row); return { failed: false }; }
    catch { return { failed: true, snapshot: (await m.getMessageById('pending')).pg_create_command.json }; }
  }, create);
  expect(first.failed).toBe(true);
  expect(first.snapshot).toBe(requests[0]);
  await page.reload();
  await initialize();
  const accepted = await page.evaluate(async ({ width, create }) => {
    const { m, store } = window.probe;
    if (create) {
      const options = { composerContext: 'thread-create', clientRequestId: 'pending', threadTitle: 'Original title', returnMessage: true };
      store.threadInput = 'Newer draft must not be sent';
      if (await store.sendMessage(options) !== false || !store.error.includes('original thread send is retained')) throw new Error('Changed draft was not blocked');
      let result;
      if (width === 1440) {
        if (!await store.resendFailedMessage('pending')) throw new Error('Explicit original resend failed');
        if (store.threadInput !== 'Newer draft must not be sent') throw new Error('Explicit resend changed the current draft');
        result = await m.getMessageById('accepted');
      } else {
        store.threadInput = 'Discuss this saved revision';
        result = await store.sendMessage(options);
      }
      await m.deleteWorkspaceDb(`browser-frozen-${width}`);
      return result.record_id;
    }
    const row = await m.getMessageById('pending');
    row.pg_metadata.ambulando_artefact_context.open[0].revision = '99';
    const result = await m.createTowerPgMessageFromLocal(store, row);
    await m.deleteWorkspaceDb(`browser-frozen-${width}`);
    return result.record_id;
  }, { width, create });
  expect(accepted).toBe('accepted');
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  console.log(JSON.stringify({ scenario: 'browser-frozen-command', width, newThread: create, requests: requests.length, bytes: Buffer.byteLength(requests[0]), exactReplay: true }));
});


for (const width of [390, 1440]) test(`recovered uploaded voice uses real signed Send and audio materialization at ${width}px`, async ({ page, baseURL }) => {
  const { verifyEvent } = await import('nostr-tools');
  const origin = new URL(baseURL).origin, requests = [];
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html',
      body: url.pathname.endsWith('.js') ? moduleText : '<title>Synthetic uploaded voice recovery</title>' });
    const json = req.postData(), payload = JSON.parse(json);
    const auth = JSON.parse(Buffer.from(req.headers().authorization.replace(/^Nostr /, ''), 'base64').toString());
    expect(verifyEvent(auth)).toBe(true); expect(auth.tags).toContainEqual(['u', req.url()]);
    expect(auth.tags).toContainEqual(['payload', createHash('sha256').update(json).digest('hex')]);
    requests.push({ path: url.pathname, payload, json });
    const audio = url.pathname.endsWith('/audio-notes');
    if (requests.length === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'response_lost' }) });
    if (!audio) { expect(verifyEvent(payload.message_signature.nostr_event)).toBe(true); expect(payload.body).toBe('Discuss recording'); }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(audio ? { audio_note: {
      ...payload, id: '00000000-0000-4000-8000-000000000005', workspace_id: 'workspace', channel_id: 'channel', row_version: 1,
    } } : { message: { id: 'accepted', workspace_id: 'workspace', channel_id: 'channel', thread_id: 'created-thread', body: payload.body, row_version: 1 } }) });
  });
  const initialize = async () => {
    await page.goto(`${origin}/__voice-recovery`);
    await page.evaluate(async width => {
      const m = await import('/__voice.js'); const secret = new Uint8Array(32); secret[31] = 1;
      await m.storeCredentials({ method: 'ephemeral', pubkey: m.getPublicKey(secret) }); m.setMemorySecret(secret);
      await m.openWorkspaceDb(`browser-voice-${width}`).open();
      const npub = m.nip19.npubEncode(m.getPublicKey(secret));
      const store = { session: { npub }, workspaceOwnerNpub: npub,
        currentWorkspace: { workspaceId: 'workspace', workspaceOwnerNpub: npub, directHttpsUrl: location.origin, appNpub: 'npub1test' } };
      Object.defineProperties(store, Object.getOwnPropertyDescriptors(m.chatMessageManagerMixin));
      Object.defineProperties(store, Object.getOwnPropertyDescriptors(m.audioRecordingManagerMixin));
      Object.assign(store, { currentWorkspaceKey: `browser-voice-${width}`, selectedChannelId: 'channel',
        channels: [{ record_id: 'channel', scope_id: 'scope' }], deckThreadComposerOpen: true, deckThreadComposerChannelId: 'channel',
        threadInput: '', threadTitleDraft: '', deckThreadCreateRequestId: 'request', threadFileDrafts: [], threadAudioDrafts: [],
        selectedAgentMentionsByComposer: { thread: [] }, messages: [], audioNotes: [], chatComposerDrafts: {}, containsInlineImageUploadToken: () => false });
      for (const key of ['scheduleChatFeedScrollToBottom', 'scheduleComposerAutosize', 'syncChatPreviewState',
        'scheduleChatPreviewMeasurement', 'scheduleStorageImageHydration', 'reconcileOpenThreadIdentity']) store[key] = () => {};
      store.refreshMessages = async () => {};
      window.voiceProbe = { m, store };
    }, width);
  };
  await initialize();
  await page.evaluate(async () => {
    const { store } = window.voiceProbe;
    store.threadInput = 'Discuss recording'; store.threadTitleDraft = 'Voice title';
    store.setAudioDraftsForContext('thread', [{ draft_id: '00000000-0000-4000-8000-000000000010', kind: 'audio', title: 'Voice intent',
      storage_object_id: '00000000-0000-4000-8000-000000000011', mime_type: 'audio/webm;codecs=opus', duration_seconds: 3.5,
      size_bytes: 1200, media_encryption: null, transcript_status: 'pending', transcript_preview: null }]);
    await store.persistNewThreadDraft();
  });
  await initialize();
  expect(await page.evaluate(async () => {
    const { store } = window.voiceProbe;
    if (!await store.restoreNewThreadDraft()) throw Error('No recovered draft');
    return await store.sendMessage({ composerContext: 'thread-create', clientRequestId: store.deckThreadCreateRequestId, threadTitle: store.threadTitleDraft, returnMessage: true });
  })).toBe(false);
  await initialize();
  const result = await page.evaluate(async width => {
    const { m, store } = window.voiceProbe;
    if (!await store.restoreNewThreadDraft()) throw Error('No recovered draft');
    if (store.threadAudioDrafts.length !== 1) throw Error('No recovered voice');
    const result = await store.sendMessage({ composerContext: 'thread-create', clientRequestId: store.deckThreadCreateRequestId, threadTitle: store.threadTitleDraft, returnMessage: true });
    const kept = store.threadAudioDrafts.length;
    const reloaded = await store.restoreNewThreadDraft();
    await m.deleteWorkspaceDb(`browser-voice-${width}`);
    return { result, kept, reloaded, error: store.error };
  }, width);
  expect(result.error).toBeNull(); expect(result.kept).toBe(0); expect(result.reloaded).toBe(false);
  expect(result.result.attachments).toContainEqual(expect.objectContaining({ kind: 'audio', audio_note_record_id: '00000000-0000-4000-8000-000000000005' }));
  expect(requests).toHaveLength(3); expect(requests[1].json).toBe(requests[0].json);
  expect(requests[2].payload).toMatchObject({ storage_object_id: '00000000-0000-4000-8000-000000000011', target_type: 'message', target_id: 'accepted',
    thread_id: 'created-thread', mime_type: 'audio/webm;codecs=opus', duration_seconds: 3.5, size_bytes: 1200, title: 'Voice intent', transcript_status: 'pending' });
});
