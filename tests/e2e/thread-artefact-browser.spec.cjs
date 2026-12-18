const { test, expect } = require('playwright/test');
const { build } = require('esbuild');
const fs = require('node:fs/promises');
const path = require('node:path');
const { openFixture } = require('./fixtures/mobile-chat.cjs');
const { serveBuiltFlightDeck } = require('./fixtures/serve-built-flightdeck.cjs');
test.use({ serviceWorkers: 'block', trace: 'off' });
test.afterEach(async ({page})=>{ await page.evaluate(async()=> { const s=window.Alpine?.store('chat');s?.closeThreadArtefactBrowser(false);for(const key of ['thread-artefacts-390','thread-artefacts-1440'])await window.artefactFixture?.deleteWorkspaceDb(key); }).catch(()=>{}); });
test.setTimeout(45000);
const doc = 'aaaaaaaa-0000-4000-8000-000000000001', board = 'bbbbbbbb-0000-4000-8000-000000000002', htmlId = 'cccccccc-0000-4000-8000-000000000003';
const members = [{ kind: 'doc', id: doc }, { kind: 'file', id: board }, { kind: 'file', id: htmlId }];
const metadata = items => ({ ambulando_thread_artefacts: { version: 1, items } });
let source, template;
test.beforeAll(async () => {
  const version = JSON.parse(await fs.readFile(path.resolve(__dirname, '../../dist/version.json'), 'utf8'));
  const result = await build({ bundle: true, write: false, format: 'esm', logLevel: 'silent', loader: { '.css': 'empty', '.html': 'text' },
    plugins: [{ name: 'unused-editor-asset', setup(build) {
      build.onResolve({ filter: /^virtual:document-editor-asset$/ }, () => ({ path: 'editor', namespace: 'unused-editor' }));
      build.onLoad({ filter: /.*/, namespace: 'unused-editor' }, () => ({ contents: 'export default "";' }));
    } }], define: { __APP_BUILD_ID__: JSON.stringify(version.buildId), __APP_BUILD_NUMBER__: String(version.buildNumber), __FLIGHT_DECK_PG_APP_NPUB__: JSON.stringify('npub1test'), 'import.meta.env': JSON.stringify({ DEV: false, MODE: 'production' }) },
    stdin: { resolveDir: path.resolve(__dirname, '../..'), contents: `
      import './src/main.js';
      import { signLoginEvent } from './src/auth/nostr.js';
      import { openWorkspaceDb, deleteWorkspaceDb, createWorkspaceDb, getWorkspaceDb } from './src/db.js';
      import { hydrateTowerPgThreadMetadata } from './src/pg-read-hydrator.js';
      window.artefactFixture = { signLoginEvent, openWorkspaceDb, deleteWorkspaceDb, createWorkspaceDb, getWorkspaceDb,
        refresh: (s,id,options) => hydrateTowerPgThreadMetadata(s,options.threadId,{...options,getTowerPgThread: async()=> {
          const response=await fetch('/__thread-metadata'); if(!response.ok)throw new Error(response.status+' denied'); return response.json();
        }}) };
    ` } }); source = result.outputFiles[0].text;
  template = (await fs.readFile(path.resolve(__dirname, '../../dist/index.html'), 'utf8')).replace(/(<script[^>]+type="module"[^>]+src=")[^"]+(")/, '$1/__artefact-ui.js$2');
});
async function setup(page, width, state, preserveRouting = false) {
  await page.setViewportSize({ width, height: 844 });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    if (url.pathname.endsWith('/threads/sol-thread')) {
      if (state.mutationWait) await state.mutationWait;
      const request = route.request();
      if (request.method() === 'PATCH') {
        state.writes = (state.writes || 0) + 1;
        const body = request.postDataJSON();
        state.lastWrite = body;
        if (state.writeDenied) return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({error:'denied'}) });
        if (state.conflict) { state.conflict = false; state.version++; state.metadata = {...state.metadata, ...metadata(members), concurrent:'preserved'}; return route.fulfill({status:409,contentType:'application/json',body:'{}'}); }
        if (body.row_version !== state.version) return route.fulfill({status:409,contentType:'application/json',body:'{}'});
        state.version++; state.metadata = body.metadata;
      }
      return route.fulfill({contentType:'application/json',body:JSON.stringify({thread:{id:'sol-thread',workspace_id:'artefact-workspace',channel_id:'sol-channel',row_version:state.version,metadata:state.metadata}})});
    }
    if (url.pathname === '/__thread-metadata') {
      state.reads++;
      if (state.wait) await state.wait;
      return route.fulfill({ status: state.denied ? 403 : 200, contentType: 'application/json', body: JSON.stringify({ thread: {
        id: 'sol-thread', workspace_id: 'artefact-workspace', channel_id: 'sol-channel', row_version: state.version, metadata: state.metadata,
      } }) });
    }
    if (route.request().isNavigationRequest() && route.request().frame() !== page.mainFrame()) return route.fulfill({ contentType: 'text/html', body: '<title>Unused fixture frame</title>' });
    if (url.pathname === '/__artefact-ui.js') return route.fulfill({ contentType: 'text/javascript', body: source });
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: template });
    if (url.pathname.startsWith('/src/')) return route.fulfill({ contentType: 'text/css', body: '' });
    return serveBuiltFlightDeck(route);
  });
  await openFixture(page, true, preserveRouting);
  const key = `thread-artefacts-${width}`;
  await page.evaluate(async ({key,doc,board,htmlId}) => {
    const f=window.artefactFixture; await f.signLoginEvent('ephemeral'); await f.openWorkspaceDb(key).open(); const s=Alpine.store('chat');
    s.knownWorkspaces=[{workspaceKey:key,workspaceId:'artefact-workspace',directHttpsUrl:'http://127.0.0.1:3100',appNpub:'npub1test',workspaceOwnerNpub:'npub1solfixture'}];
    s.selectedWorkspaceKey=key; s.currentWorkspaceOwnerNpub='npub1solfixture'; s.isTowerPgMode=true;
    // Alpine wraps nested message metadata; raw IndexedDB requires plain data.
    const row={...JSON.parse(JSON.stringify(s.messages[0])),record_id:'sol-thread',channel_id:'sol-channel',pg_thread_id:'sol-thread',version:1,sync_status:'synced',record_state:'active',pg_record_type:'thread',pg_workspace_id:'artefact-workspace',pg_metadata:{ambulando_thread_artefacts:{version:1,items:[]}}};
    s.messages=[row,...s.messages.slice(1)]; try { await f.getWorkspaceDb().chat_messages.put(row); } catch(e) { throw new Error('seed thread: '+e.name+': '+e.message); }
    try { await f.getWorkspaceDb().documents.bulkPut([
      {record_id:doc,pg_workspace_id:'artefact-workspace',pg_backend:true,title:'Shared document'},
      {record_id:board,pg_workspace_id:'artefact-workspace',pg_record_type:'file',title:'Shared whiteboard'},
      {record_id:htmlId,pg_workspace_id:'artefact-workspace',pg_record_type:'file',title:'Shared HTML'},
    ]); } catch(e) { throw new Error('seed sources: '+e.name+': '+e.message); }
    s.requestTowerSyncFamily=async(family,id,options)=> {
      if(family==='thread-metadata')return f.refresh(s,id,options);
      if(family==='document')throw new Error('403 source denied');
    };
    s.threadInput='Keep this unsent conversation';
  },{key,doc,board,htmlId});
  return key;
}
for(const width of [390,1440]) test(`top artefact list and existing source routing at ${width}px`,async({page,browser})=>{
  const cdp=await browser.newBrowserCDPSession(); try{console.log('ARTEFACT_RESOURCES '+JSON.stringify((await cdp.send('SystemInfo.getProcessInfo')).processInfo));}finally{await cdp.detach();}
  const state={reads:0,version:2,metadata:metadata([])}; const key=await setup(page,width,state);
  const toggle=page.getByRole('button',{name:'Thread artefacts',exact:true}); const list=page.getByRole('region',{name:'Thread artefacts',exact:true});
  await toggle.click(); await expect(list).toBeVisible(); await expect(page.locator('#thread-artefacts-heading')).toBeFocused(); await expect(list).toContainText('Thread attachments refreshed'); await expect(list).toContainText('No shared attachments');
  expect(state.reads).toBe(1); await expect(toggle).toHaveAttribute('aria-expanded','true');
  state.version=3;state.metadata=metadata(members);await list.getByRole('button',{name:'Refresh attachments'}).click();
  await expect(list.getByRole('button',{name:/^Shared document/})).toBeVisible();await expect(list).toContainText('Shared whiteboard');await expect(list).toContainText('Shared HTML');
  expect(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  expect(await toggle.evaluate(el=>{const r=el.getBoundingClientRect();return r.x>=0&&r.right<=innerWidth;})).toBe(true);
  await list.getByRole('button',{name:'Close artefact list'}).click();await expect(toggle).toBeFocused();
  // An independent local store observes canonical shared membership without opening references.
  await page.evaluate(async key=>{const db=window.artefactFixture.createWorkspaceDb(key);await db.open();await db.chat_messages.update('sol-thread',{version:4,pg_metadata:{ambulando_thread_artefacts:{version:1,items:[{kind:'doc',id:'aaaaaaaa-0000-4000-8000-000000000001'}]}}});db.close();},key);
  state.denied=true;await toggle.click();await expect(list).toContainText('403 denied');await expect(list.getByRole('button',{name:/^Shared document/})).toBeVisible();await expect(list).not.toContainText('Shared whiteboard');
  // Denied source read is surfaced by the existing guarded route, without dropping the composer.
  await page.evaluate(async id=>{const s=Alpine.store('chat');s.documents=[];await window.artefactFixture.getWorkspaceDb().documents.delete(id);},doc);
  const missingSource = list.getByRole('button',{name:'Document 1 Document',exact:true});
  await expect(missingSource).toBeVisible();
  await missingSource.click();await expect(list).toContainText('403 source denied');
  expect(await page.evaluate(()=>Alpine.store('chat').threadInput)).toBe('Keep this unsent conversation');
  state.denied=false;state.version=5;state.metadata={ambulando_thread_artefacts:{version:2,items:[]}};await list.getByRole('button',{name:'Refresh attachments'}).click();await expect(list).toContainText('unsupported attachment format');await expect(list.locator('.thread-artefact-open')).toHaveCount(0);
  state.version=6;state.metadata=metadata([]);await list.getByRole('button',{name:'Refresh attachments'}).click();await expect(list).toContainText('Thread attachments refreshed');
  await list.getByRole('button',{name:'Refresh attachments'}).focus();await page.keyboard.press('Escape');await expect(list).toBeHidden();await expect(page.locator('.chat-thread-panel')).toBeVisible();await expect(toggle).toBeFocused();

});
for(const width of [390,1440]) test(`late refresh and offline cache at ${width}px`,async({page})=>{
 const state={reads:0,version:2,metadata:metadata(members)};const key=await setup(page,width,state);
 const toggle=page.getByRole('button',{name:'Thread artefacts',exact:true});await toggle.click();const list=page.getByRole('region',{name:'Thread artefacts',exact:true});await expect(list).toContainText('Thread attachments refreshed');
 // Offline does not turn a cached read into canonical success.
 await page.evaluate(()=>Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false}));await list.getByRole('button',{name:'Refresh attachments'}).click();await expect(list).toContainText('Offline');await expect(list).toContainText('Shared whiteboard');
 await page.evaluate(()=>delete navigator.onLine);
 let release;state.wait=new Promise(resolve=>{release=resolve;});state.version=9;state.metadata=metadata([]);await list.getByRole('button',{name:'Refresh attachments'}).click();await expect.poll(()=>state.reads).toBe(2);
 await page.evaluate(()=>{const s=Alpine.store('chat');s.activeThreadId='other-thread';});await expect(list).toBeHidden();release();
 await expect.poll(()=>page.evaluate(async()=> (await window.artefactFixture.getWorkspaceDb().chat_messages.get('sol-thread')).version)).toBe(2);

});

for (const width of [390, 1440]) test(`cached document opens through guarded viewer and Back preserves composer at ${width}px`, async ({ page }) => {
  const state = { reads: 0, version: 2, metadata: metadata([{ kind: 'doc', id: doc }]) };
  await setup(page, width, state, true);
  await page.evaluate(async id => {
    const s = Alpine.store('chat');
    // Cached source content and read-only dependencies; navigation/viewer stay production.
    await window.artefactFixture.getWorkspaceDb().documents.update(id, {
      content: 'Shared source body from the local store', version: 1,
      record_state: 'active', sync_status: 'synced', owner_npub: 'npub1solfixture',
      pg_channel_id: 'sol-channel', content_blocks: [], shares: [], group_ids: [],
    });
    s.documents = [];
    s.documentOpeningMode = 'preview';
    s.hydrateSelectedDocWithRetry = async () => null;
    s.inspectSelectedDocEditLease = async () => null;
    s.loadDocComments = async () => [];
    s.startDocCommentsLiveQuery = () => {};
    s.ensureBackgroundSync = () => {};
    s.markDocRead = () => {};
    s.syncRoute(true);
  }, doc);
  const origin = page.url();
  await page.getByRole('button', { name: 'Thread artefacts', exact: true }).click();
  const list = page.getByRole('region', { name: 'Thread artefacts', exact: true });
  await expect(list).toContainText('Thread attachments refreshed');
  await list.getByRole('button', { name: /^Shared document/ }).click();
  await expect(page.locator('.doc-preview-surface')).toContainText('Shared source body from the local store');
  await expect.poll(() => page.evaluate(() => Alpine.store('chat').selectedDocId)).toBe(doc);
  await expect(page.locator('.doc-back-btn')).toBeVisible();
  await page.locator('.doc-back-btn').click();
  await expect(page).toHaveURL(origin);
  await expect(page.locator('.chat-thread-panel')).toBeVisible();
  expect(await page.evaluate(() => Alpine.store('chat').threadInput)).toBe('Keep this unsent conversation');
  await expect(page.locator('.chat-thread-panel [data-chat-composer=thread]')).toContainText('Keep this unsent conversation');
});

for (const width of [390,1440]) test(`Remove from thread preserves sources and composer at ${width}px`, async ({page}) => {
  const state = {reads:0,version:2,metadata:{...metadata(members),unrelated:{keep:true}}};
  await setup(page,width,state);
  await page.getByRole('button',{name:'Thread artefacts',exact:true}).click();
  const list=page.getByRole('region',{name:'Thread artefacts',exact:true});
  await expect(list).toContainText('Thread attachments refreshed');
  state.writeDenied=true;
  await list.getByRole('button',{name:'Remove from thread: Shared document',exact:true}).click();
  await expect(list).toContainText('Removal not confirmed'); await expect.poll(()=>state.writes).toBe(1); await expect(list).toContainText('403');
  await expect(list.locator('.thread-artefact-open')).toHaveCount(3);
  state.writeDenied=false;
  await page.evaluate(()=>Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false}));
  await list.getByRole('button',{name:'Remove from thread: Shared document',exact:true}).click();
  await expect(list).toContainText('Offline'); expect(state.writes).toBe(1);
  await page.evaluate(()=>delete navigator.onLine);
  state.conflict=true;
  await list.getByRole('button',{name:'Remove from thread: Shared document',exact:true}).click();
  await expect(list).toContainText('Removed from thread');
  await expect(list.locator('.thread-artefact-open')).toHaveCount(2);
  expect(state.metadata.concurrent).toBe('preserved'); expect(state.metadata.unrelated).toEqual({keep:true});
  await expect(page.locator('#thread-artefacts-heading')).toBeFocused();
  for (const title of ['Shared whiteboard','Shared HTML']) {
    await list.getByRole('button',{name:'Remove from thread: '+title,exact:true}).click();
    await expect(list.getByRole('button',{name:'Remove from thread: '+title,exact:true})).toHaveCount(0);
    await expect(list).toContainText('Removed from thread');
  }
  expect(state.metadata.ambulando_thread_artefacts.items).toEqual([]);
  expect(state.metadata.concurrent).toBe('preserved'); expect(state.metadata.unrelated).toEqual({keep:true});
  expect(await page.evaluate(async()=>({sources:await window.artefactFixture.getWorkspaceDb().documents.count(),draft:Alpine.store('chat').threadInput}))).toEqual({sources:3,draft:'Keep this unsent conversation'});
  await expect(list).toContainText('No shared attachments');
  await list.getByRole('button',{name:'Close artefact list'}).click();
  await expect(page.getByRole('button',{name:'Thread artefacts',exact:true})).toBeVisible();
});
for (const width of [390,1440]) test(`late Remove read cannot write after account switch at ${width}px`, async ({page}) => {
  const state={reads:0,version:2,metadata:metadata(members)};
  await setup(page,width,state);
  await page.getByRole('button',{name:'Thread artefacts',exact:true}).click();
  const list=page.getByRole('region',{name:'Thread artefacts',exact:true});
  await expect(list).toContainText('Thread attachments refreshed');
  let release; state.mutationWait=new Promise(resolve=>{release=resolve;});
  const read=page.waitForRequest(request=>request.url().endsWith('/threads/sol-thread'));
  await list.getByRole('button',{name:'Remove from thread: Shared document',exact:true}).click();
  await read;
  await page.evaluate(()=>{Alpine.store('chat').session={npub:'other-account'};});
  await expect(list).toBeHidden(); release();
  await expect.poll(()=>page.evaluate(async()=> (await window.artefactFixture.getWorkspaceDb().chat_messages.get('sol-thread')).version)).toBe(2);
  expect(state.writes||0).toBe(0);
});
