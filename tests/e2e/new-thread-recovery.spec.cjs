const { test, expect } = require('playwright/test');
const { build } = require('esbuild');
const fs = require('node:fs/promises');
const path = require('node:path');
const { openFixture } = require('./fixtures/mobile-chat.cjs');
const { serveBuiltFlightDeck } = require('./fixtures/serve-built-flightdeck.cjs');
test.use({ serviceWorkers: 'block' });
test.setTimeout(45000);
let source, html;
test.beforeAll(async () => {
  // Actual app source and template, with test-only database access in the same
  // module graph. Transport/identity are synthetic; no live account is used.
  const result = await build({ bundle: true, write: false, format: 'esm', logLevel: 'silent', loader: { '.css': 'empty', '.html': 'text' },
    plugins: [{ name: 'unused-editor-asset', setup(build) {
      build.onResolve({ filter: /^virtual:document-editor-asset$/ }, () => ({ path: 'editor', namespace: 'unused-editor' }));
      build.onLoad({ filter: /.*/, namespace: 'unused-editor' }, () => ({ contents: 'export default "";' }));
    } }],
    define: { __FLIGHT_DECK_PG_APP_NPUB__: JSON.stringify('npub1test'), 'import.meta.env': JSON.stringify({ DEV: false, MODE: 'production' }) },
    stdin: { resolveDir: path.resolve(__dirname, '../..'), contents: `
      import './src/main.js';
      import { openWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb } from './src/db.js';
      window.draftTestDb = { open: async key => openWorkspaceDb(key).open(), remove: deleteWorkspaceDb,
        rows: () => getWorkspaceDb().chat_composer_drafts.toArray() };
    ` } });
  source = result.outputFiles[0].text;
  html = (await fs.readFile(path.resolve(__dirname, '../../dist/index.html'), 'utf8')).replace(/(<script[^>]+type="module"[^>]+src=")[^"]+(")/, '$1/__composer-ui.js$2');
});
for (const width of [390, 1120]) test(`new-thread composer recovers after actual reload at ${width}px`, async ({ page, browser }) => {
  const cdp = await browser.newBrowserCDPSession();
  try { console.log(`DRAFT_RESOURCES ${JSON.stringify((await cdp.send('SystemInfo.getProcessInfo')).processInfo)}`); } finally { await cdp.detach(); }
  page.on('pageerror', error => console.log('DRAFT_PAGE_ERROR', error.message));
  await page.setViewportSize({ width, height: 844 });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    if (route.request().isNavigationRequest() && route.request().frame() !== page.mainFrame()) return route.fulfill({ contentType: 'text/html', body: '<title>Unused fixture frame</title>' });
    if (url.pathname === '/__composer-ui.js') return route.fulfill({ contentType: 'text/javascript', body: source });
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    // Source styles are supplied from the existing configured local runtime.
    if (url.pathname.startsWith('/src/')) return route.fulfill({ contentType: 'text/css', body: '' });
    return serveBuiltFlightDeck(route);
  });
  const key = `new-thread-reload-${width}`;
  const initialize = async () => {
    await openFixture(page, true);
    await page.evaluate(async key => {
      await window.draftTestDb.open(key);
      const s = Alpine.store('chat');
      s.closeThread({ syncRoute: false });
      s.knownWorkspaces = [{ workspaceKey: key, workspaceId: 'draft-workspace', directHttpsUrl: 'http://127.0.0.1:3100', appNpub: 'npub1test', workspaceOwnerNpub: 'npub1solfixture' }];
      s.selectedWorkspaceKey = key; s.currentWorkspaceOwnerNpub = 'npub1solfixture';
      s.channels[0].scope_id = 'scope-a';
      s.prepareDeckComposerChannel = async id => { s.selectedChannelId = id; return true; };
      s.resolvePgWriteContext = () => ({ scopeId: 'scope-a', channelId: 'sol-channel' });
      s.openDeckThread = async () => {};
      await s.openDeckThreadComposer();
    }, key);
  };
  await initialize();
  const dialog = page.getByRole('dialog', { name: 'Create thread', exact: true });
  const editor = dialog.locator('[data-chat-composer="thread"]');
  const typing = 'new thread journal keeps every character while typing quickly 0123456789.';
  await editor.evaluate(el => {
    window.draftTyping = { inputs: [], renders: [], longTasks: [], before: 0, input: 0 };
    let start = 0;
    el.addEventListener('keydown', () => { start = performance.now(); });
    el.addEventListener('beforeinput', () => { window.draftTyping.before++; });
    el.addEventListener('input', () => {
      window.draftTyping.input++; window.draftTyping.inputs.push(performance.now() - start);
      const began = start; requestAnimationFrame(() => window.draftTyping.renders.push(performance.now() - began));
    });
    window.draftTypingObserver = new PerformanceObserver(list => window.draftTyping.longTasks.push(...list.getEntries().map(entry => entry.duration)));
    window.draftTypingObserver.observe({ type: 'longtask' });
  });
  await editor.pressSequentially(typing, { delay: 0 });
  await expect(editor).toHaveText(typing);
  await expect.poll(() => page.evaluate(async () => (await window.draftTestDb.rows())[0]?.value.value)).toBe(typing);
  await page.waitForFunction(count => window.draftTyping.renders.length === count, typing.length);
  const metric = await editor.evaluate(el => {
    window.draftTypingObserver.disconnect();
    return { ...window.draftTyping, rendered: el.textContent };
  });
  expect(metric.input).toBe(typing.length); expect(metric.before).toBe(typing.length);
  expect(metric.longTasks.filter(duration => duration > 50)).toHaveLength(0);
  const p95 = values => values.sort((a, b) => a - b)[Math.floor(values.length * .95)];
  console.log(`DRAFT_TYPING ${JSON.stringify({ width, exact: metric.rendered === typing, characters: typing.length, before: metric.before, input: metric.input, inputP95: p95(metric.inputs), renderP95: p95(metric.renders), longTasks: metric.longTasks })}`);
  const body = 'Retain @[Helper](mention:agent:npub1helper) after reload';
  await editor.fill(body);
  await dialog.getByPlaceholder('Thread title').fill('Recovered title');
  const requestId = await page.evaluate(() => Alpine.store('chat').deckThreadCreateRequestId);
  await expect.poll(() => page.evaluate(async () => (await window.draftTestDb.rows())[0]?.value.value)).toBe(body);
  // Reload re-creates the real Alpine store and composer, retaining IndexedDB.
  await initialize();
  await expect(editor).toContainText('Retain');
  await expect(editor.locator('[data-mention-token]')).toHaveCount(1);
  await expect(dialog.getByPlaceholder('Thread title')).toHaveValue('Recovered title');
  expect(await page.evaluate(() => Alpine.store('chat').deckThreadCreateRequestId)).toBe(requestId);
  // Completed voice uploads recover as the same ready recording, without
  // retaining recorder bytes or origin-bound object URLs.
  const voice = { draft_id: '00000000-0000-4000-8000-000000000010', kind: 'audio', title: 'Uploaded voice review',
    storage_object_id: '00000000-0000-4000-8000-000000000011', mime_type: 'audio/webm;codecs=opus',
    duration_seconds: 3.5, size_bytes: 1200, media_encryption: null, transcript_status: 'pending', transcript_preview: null };
  await page.evaluate(async voice => {
    const s = Alpine.store('chat');
    s.setAudioDraftsForContext('thread', [{ ...voice, blob: new Blob(['private']), preview_url: 'blob:private' }]);
    await s.persistNewThreadDraft();
  }, voice);
  await initialize();
  await expect(dialog.getByText(voice.title, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => Alpine.store('chat').threadAudioDrafts)).toEqual([voice]);
  expect(await page.evaluate(async () => JSON.stringify(await window.draftTestDb.rows()))).not.toContain('private');
  await expect(dialog.getByRole('button', { name: 'Start thread', exact: true })).toBeEnabled();
  await dialog.locator('.audio-card-remove').click();
  await expect(dialog.getByText(voice.title, { exact: true })).toBeHidden();
  await expect.poll(() => page.evaluate(async () => (await window.draftTestDb.rows())[0]?.value.audioDrafts.length)).toBe(0);
  await initialize();
  await expect(dialog.getByText(voice.title, { exact: true })).toBeHidden();
  // A missing raw attachment remains an actionable item and blocks Start.
  await page.evaluate(async () => {
    const s = Alpine.store('chat');
    s.setChatFileDrafts('thread', [{ draft_id: 'missing', kind: 'file', filename: 'Original.pdf', status: 'uploading', file: new File(['private'], 'Original.pdf') }]);
    await s.persistNewThreadDraft();
  });
  await initialize();
  await expect(dialog.getByText('Original.pdf', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Start thread', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Remove attachment' }).click();
  await expect(dialog.getByRole('button', { name: 'Start thread', exact: true })).toBeEnabled();
  // Simulated acceptance exercises production modal cleanup, not live delivery.
  await page.evaluate(async () => {
    const s = Alpine.store('chat');
    s.sendMessage = async () => { s.saveChatComposerDraft('thread'); return { record_id: 'accepted', pg_thread_id: 'accepted-thread' }; };
    await s.sendDeckThread();
  });
  await expect(dialog).toBeHidden();
  await expect.poll(() => page.evaluate(async () => (await window.draftTestDb.rows()).length)).toBe(0);
  await initialize();
  await expect(editor).toBeEmpty();
  await page.evaluate(async key => { Alpine.store('chat').closeDeckThreadComposer(); await window.draftTestDb.remove(key); }, key);
});
