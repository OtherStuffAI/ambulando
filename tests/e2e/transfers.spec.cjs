const { test, expect } = require('playwright/test');
const fs = require('node:fs/promises');

test.use({ trace: 'off', video: 'off' });

async function queuePage(page, scope) {
  await page.goto('/__transfer_fixture');
  await page.evaluate(async scope => {
    const { createQueue } = await import('/src/transfers/queue.js');
    const { PART } = await import('/src/transfers/engine.js');
    const session = job => ({
      object_id: job.id, part_bytes: PART, size_bytes: job.growing ? null : job.size, sha256_hex: job.growing ? null : job.digest,
      state: 'uploading', parts: JSON.parse(localStorage.getItem(job.id) || '[]'),
    });
    window.rows = [];
    window.peak = window.active = window.largest = 0;
    window.queue = createQueue({
      scope, render: data => window.rows = data,
      onError: () => window.failure = true,
      publish: async (job, signal, explicit) => !job.recording || explicit,
      client: (job, signal) => ({
        capability: async () => ({ ready: true, part_bytes: PART, max_bytes: 5 * 1024 ** 3 }),
        create: async body => { window.created = body; return session(job); }, status: async () => session(job),
        async put(id, part, body, combined) {
          window.peak = Math.max(window.peak, ++window.active);
          try {
            if (window.interrupt && part.part_number > 40) {
              await new Promise(resolve => combined.addEventListener('abort', resolve));
              combined.throwIfAborted();
            }
            window.largest = Math.max(window.largest, (await body.arrayBuffer()).byteLength);
            await new Promise(resolve => setTimeout(resolve, 5));
            const parts = session(job).parts;
            if (parts.some(p => p.part_number === part.part_number)) window.duplicate = true;
            localStorage.setItem(id, JSON.stringify([...parts, part]));
          } finally { window.active--; }
        },
        async complete() {
          if (session(job).parts.reduce((a,p) => a + p.size_bytes, 0) !== job.size) throw new Error();
          return { ...session(job), size_bytes:job.size, sha256_hex:job.digest, state: 'completed' };
        },
        async abort(id) { localStorage.removeItem(id); window.aborted = id; },
      }),
    });
  }, scope);
}

test('700 MiB disk file resumes after page loss and safe reselection with bounded slices', async ({page}, info) => {
  await page.route('**/__transfer_fixture', r => r.fulfill({ contentType: 'text/html', body: '<input type=file>' }));
  const path = info.outputPath('episode.bin');
  await fs.mkdir(info.outputDir, {recursive:true});
  const file = await fs.open(path,'w');
  await file.truncate(700 * 1024 ** 2);
  await file.close();
  try {
    await queuePage(page, 'original');
    await page.locator('input').setInputFiles(path);
    await page.evaluate(() => {
      window.interrupt = true;
      return queue.add(document.querySelector('input').files[0], {id:'episode', kind:'files'});
    });
    await page.waitForFunction(() => rows[0]?.bytes === 40 * 8388608 && active === 3);
    await queuePage(page, 'other account');
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => rows.length)).toBe(0);
    await queuePage(page, 'original');
    await page.waitForFunction(() => rows[0]?.state === 'Choose original file');
    await page.locator('input').setInputFiles(path);
    await page.evaluate(() => queue.action('episode','Retry',document.querySelector('input').files[0]));
    await page.waitForFunction(() => rows[0]?.state === 'Done');
    expect(await page.evaluate(() => [largest, peak, !!window.duplicate, !!window.failure, rows[0].bytes]))
      .toEqual([8388608,3,false,false,700 * 1024 ** 2]);
  } finally { await fs.unlink(path); }
});

test('ten simultaneous selections share three part slots and cancellation cleans up', async ({page}) => {
  await page.route('**/__transfer_fixture', r => r.fulfill({ contentType: 'text/html', body: '<input type=file>' }));
  await queuePage(page, 'batch');
  await page.evaluate(async () => {
    const bytes = new Uint8Array(8388609);
    await Promise.all(Array.from({length:10}, (_,i) => queue.add(new File([bytes], 'batch.bin'), {id:String(i),kind:'files'})));
  });
  await page.waitForFunction(() => rows.length === 10 && rows.every(r => r.state === 'Done'));
  expect(await page.evaluate(() => peak)).toBeLessThanOrEqual(3);
  await page.evaluate(async () => {
    window.interrupt = true;
    const blob = new Blob([new Uint8Array(8388608)]);
    await queue.add(new File(Array(45).fill(blob),'cancel.bin'), {id:'cancel',kind:'files'});
  });
  await page.waitForFunction(() => rows[0]?.bytes === 40 * 8388608);
  await page.evaluate(() => queue.action('cancel','Pause'));
  await page.waitForFunction(() => rows[0]?.state === 'Paused' && active === 0);
  await page.evaluate(() => queue.action('cancel','Cancel'));
  await page.waitForFunction(() => window.aborted === 'cancel' && rows.length === 10);
  expect(await page.evaluate(() => localStorage.getItem('cancel'))).toBeNull();
});

test('built service worker plays and seeks a private audio stream without caching it', async ({page}) => {
  await page.route('**/dist/__media_fixture', r => r.fulfill({contentType:'text/html', body:'<video muted controls></video>'}));
  await page.goto('/dist/__media_fixture');
  await page.evaluate(async () => {
    window.__FLIGHT_DECK_PG_APP_NPUB__ = "npub1test";
    const { streamingSource } = await import('/src/transfers/media.js');
    const registration = await navigator.serviceWorker.register('/dist/service-worker.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve =>
      navigator.serviceWorker.addEventListener('controllerchange', resolve, {once:true}));
    const wav = new Uint8Array(16000 * 600 + 44);
    const view = new DataView(wav.buffer);
    const tag = (offset, value) => wav.set(new TextEncoder().encode(value),offset);
    tag(0,'RIFF'); tag(8,'WAVEfmt '); tag(36,'data');
    for (const [i,v] of [[4,wav.length-8],[16,16],[24,8000],[28,16000],[40,wav.length-44]]) view.setUint32(i,v,true);
    for (const [i,v] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(i,v,true);
    window.ranges = [];
    const ctx = { pg:true, options:{baseUrl:location.origin}, assertCurrent(){} };
    const source = streamingSource({ captureStorageUploadContext: () => ctx },
      {content_type:'audio/wav',object_id:'episode',channel_id:'channel'}, location.origin, () => ({
        async read(id, range) {
          ranges.push(range);
          const start = Number(range?.match(/bytes=(\d+)/)?.[1] || 0);
          const end = Math.min(Number(range?.split('-')[1] || wav.length-1), wav.length-1);
          const headers = { 'Content-Type':'audio/wav', 'Content-Length':String(end-start+1), 'Accept-Ranges':'bytes' };
          if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + wav.length;
          return new Response(wav.slice(start,end+1), {status:range ? 206 : 200,headers});
        },
      }));
    const player = document.querySelector('video');
    player.src = source.url;
    await player.play();
    player.currentTime = 550;
    window.dispose = async () => {
      const cached = await caches.match(source.url);
      source.close();
      await registration.unregister();
      return !!cached;
    };
  });
  await page.waitForFunction(() => document.querySelector('video').currentTime > 550.1);
  expect(await page.evaluate(() => ranges.some(r => r?.startsWith('bytes=')))).toBeTruthy();
  expect(await page.evaluate(() => dispose())).toBeFalsy();
});

test('Transfers indicator opens progress and controls on the app shell', async ({page}) => {
  await page.route('**/api/**', route => route.fulfill({status:503,body:'{}'}));
  await page.goto('/');
  await page.waitForFunction(() => window.$store?.transfers);
  await page.evaluate(() => {
    window.$store.transfers.rows = [{id:'test',name:'Episode',state:'Uploading',bytes:8388608,size:16777216,speed:1048576}];
  });
  await page.getByRole('button',{name:'Transfers · 1'}).click();
  await expect(page.locator('.transfer-panel article')).toContainText('8.0 MiB / 16.0 MiB · 1.0 MiB/s · 8s left');
  await expect(page.locator('.transfer-panel').getByRole('button',{name:'Pause'})).toBeVisible();
});

test('Files and chat use the original channel, renew grants and never automatically send', async ({page}) => {
  const { createHash, randomUUID } = require('node:crypto');
  const { verifyEvent } = await import('nostr-tools/pure');
  const records = new Map();
  let grants = 0;
  let puts = 0;
  let signed = 0;
  let valid = true;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/v4/flightdeck-pg/workspaces/w/channels/c/objects/'))
      return route.fulfill({status:503,body:'{}'});
    const auth = request.headers().authorization;
    const event = JSON.parse(Buffer.from(auth.slice(6),'base64').toString());
    const tags = Object.fromEntries(event.tags);
    const body = request.postData();
    valid &&= verifyEvent(event) && event.kind === 27235 && tags.u === request.url()
      && tags.method === request.method() && (!body || tags.payload === createHash('sha256').update(body).digest('hex'));
    signed++;
    if (path.endsWith('/capabilities')) return route.fulfill({json:{features:[
      {id:'app-resource-multipart.v1',version:1,ready:true,part_bytes:8388608,max_bytes:5368709120},
    ]}});
    if (path.endsWith('/multipart')) {
      const session = {...JSON.parse(body),state:'uploading',object_id:randomUUID(),part_bytes:8388608,parts:[]};
      records.set(session.object_id,session);
      return route.fulfill({json:session});
    }
    if (path.endsWith('/parts')) {
      grants++;
      return route.fulfill({json:{url:'https://provider.invalid/put',
        headers:{'x-amz-checksum-sha256':Buffer.from(JSON.parse(body).sha256_hex,'hex').toString('base64')}}});
    }
    if (path.endsWith('/complete')) return route.fulfill({json:{...records.get(path.split('/').at(-2)),state:'completed'}});
    return route.fulfill({json:records.get(path.split('/').at(-1))});
  });
  await page.route('https://provider.invalid/**', async route => {
    const request = route.request();
    const headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'PUT',
      'Access-Control-Allow-Headers':'x-amz-checksum-sha256'};
    if (request.method() === 'OPTIONS') return route.fulfill({status:204,headers});
    valid &&= !request.headers().authorization && !request.headers().cookie && !request.headers().referer
      && request.method() === 'PUT' && Boolean(request.headers()['x-amz-checksum-sha256']);
    return route.fulfill({status:++puts === 1 ? 403 : 200,headers});
  });
  await page.goto('/');
  await page.waitForFunction(() => window.$store?.transfers);
  await page.evaluate(async () => {
    const { signLoginEvent } = await import('/src/auth/nostr.js');
    await signLoginEvent('ephemeral');
    const store = window.$store.chat;
    window.published = [];
    store.session = {npub:'npub1test'};
    store.isTowerPgMode = true;
    store.captureStorageUploadContext = () => ({workspaceId:'w',pg:true,options:{baseUrl:location.origin},assertCurrent(){}});
    store.selectedChannelId = 'c';
    store.getChatComposerDraftKey = () => 'w:s:c:__channel__';
    store.resolvePgWriteContext = () => ({channelId:'c',scopeId:'s'});
    store.publishTransferFile = async job => published.push(job.object);
    store.showConnectModal = false;
    await new Promise(resolve => setTimeout(resolve,0));
    const file = new File([new Uint8Array(8388609)],'show.mp3',{type:'audio/mpeg'});
    await store.enqueueFileUploads([file]);
    store.addChatFileDraft(file,'message');
  });
  await page.waitForFunction(() => $store.transfers.rows.length === 2 && $store.transfers.rows.every(r=>r.state === 'Done'));
  expect(await page.evaluate(() => [published.length, $store.chat.messageFileDrafts[0].status])).toEqual([1,'ready']);
  expect([valid,signed,grants,puts]).toEqual([true,13,5,5]);
  await page.evaluate(async () => {
    const store = $store.chat;
    store.audioRecorderContext = 'chat';
    store._recordingDestination = store.getChatComposerDraftKey('message');
    store._audioRecorderBlob = new Blob([new Uint8Array(8388609)], {type:'audio/webm;codecs=opus'});
    store.audioRecorderDurationSeconds = 123;
    store.audioRecorderTitle = 'Recorded episode';
    await store.attachRecordedAudioDraft();
  });
  await page.waitForFunction(() => $store.transfers.rows.some(r=>r.recording && r.state === 'Ready'));
  await page.evaluate(() => $store.transfers.action($store.transfers.rows.find(r=>r.recording).id, 'Attach'));
  expect(await page.evaluate(() => {
    const note = $store.chat.messageAudioDrafts[0];
    return [note.kind, note.mime_type, note.duration_seconds, note.transcript_status, !!note.storage_object_id];
  })).toEqual(['audio','audio/webm',123,'pending',true]);
  expect([valid,signed,grants,puts]).toEqual([true,19,7,7]);
});

test('a stopped recording survives offline reload and waits for explicit attachment', async ({ page }) => {
  await page.route('**/__transfer_fixture', r => r.fulfill({contentType:'text/html',body:'<main></main>'}));
  await queuePage(page, 'recordings');
  await page.evaluate(async () => {
    Object.defineProperty(navigator, 'onLine', {value:false,configurable:true});
    const file = new File([new Uint8Array(8388609)], 'local.webm', {type:'audio/webm'});
    await queue.add(file, {id:'clip',kind:'chat',recording:true});
  });
  await page.waitForFunction(() => rows[0]?.state === 'Queued');
  await queuePage(page, 'recordings');
  await page.waitForFunction(() => rows[0]?.state === 'Ready');
  expect(await page.evaluate(() => rows[0].bytes)).toBe(8388609);
  await page.evaluate(() => queue.action('clip','Attach'));
  await page.waitForFunction(() => rows[0]?.state === 'Done');
  await page.evaluate(() => queue.action('clip','Dismiss'));
  await page.waitForFunction(() => !rows.length);
});

test('streaming download writes to a browser disk handle', async ({page}) => {
  await page.route('**/__transfer_fixture', r => r.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.goto('/__transfer_fixture');
  expect(await page.evaluate(async () => {
    window.__FLIGHT_DECK_PG_APP_NPUB__ = 'npub1test';
    const { streamingSource } = await import('/src/transfers/media.js');
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('download.bin',{create:true});
    window.showSaveFilePicker = async () => handle;
    const ctx = {pg:true, options:{baseUrl:location.origin}, assertCurrent(){}};
    const source = streamingSource({ captureStorageUploadContext: () => ctx },
      {object_id:'o',channel_id:'c'},location.origin,()=>({
        async read() {
          let count = 0;
          return new Response(new ReadableStream({
            pull(controller) {
              if (count++ === 12) return controller.close();
              controller.enqueue(new Uint8Array(1048576).fill(count));
            },
          }));
        },
      }));
    try {
      await source.save('download.bin');
      const file = await handle.getFile();
      return [file.size, ...new Uint8Array(await file.slice(-1).arrayBuffer())];
    } finally { source.close(); await root.removeEntry('download.bin'); }
  })).toEqual([12 * 1048576,12]);
});

test('opted-in WebM uses a real recorder prefix, full ordered parts and one final tail', async ({ page }) => {
  await page.route('**/__transfer_fixture', r => r.fulfill({contentType:'text/html',body:'<main></main>'}));
  await queuePage(page,'live');
  await page.evaluate(async () => {
    const context = new AudioContext();
    const sink = context.createMediaStreamDestination();
    const tone = context.createOscillator();
    tone.connect(sink);
    tone.start();
    await context.resume();
    const recorder = new MediaRecorder(sink.stream,{mimeType:'audio/webm;codecs=opus'});
    window.clips = [];
    window.streamJob = queue.capture({name:'show.webm',channel:'c',kind:'chat'},text=>window.notice=text);
    await new Promise(resolve => {
      recorder.ondataavailable = e => {
        if (e.data.size) { clips.push(e.data); streamJob.append(e.data); }
        if (clips.length >= 2 && recorder.state === 'recording') recorder.stop();
      };
      recorder.onstop = resolve;
      recorder.start(150);
    });
    tone.stop();
    await context.close();
    // Accelerate the byte boundary with synthetic payload after real recorder events.
    const padding = new Blob([new Uint8Array(2 * 8388608)]);
    clips.push(padding);
    streamJob.append(padding);
  });
  await page.waitForFunction(() => (rows[0]?.bytes === 16777216 && window.notice === 'Recording · 16 MiB uploaded') || window.notice?.includes('locally'));
  expect(await page.evaluate(() => [window.notice, rows[0]?.bytes])).toEqual(['Recording · 16 MiB uploaded',16777216]);
  expect(await page.evaluate(() => [created.size_bytes, created.sha256_hex, rows[0].state,
    JSON.parse(localStorage.getItem(streamJob.id)).map(p => [p.part_number,p.size_bytes])]))
    .toEqual([null,null,'Recording',[[1,8388608],[2,8388608]]]);
  await page.evaluate(async () => {
    await streamJob.stop();
    await queue.add(new File(clips,streamJob.name,{type:'audio/webm'}),
      {id:streamJob.id,growing:true,kind:'chat',recording:true});
  });
  await page.waitForFunction(() => rows[0]?.state === 'Ready' || rows[0]?.state === 'Failed');
  expect(await page.evaluate(() => [rows[0].state,!!window.duplicate,!!window.failure,
    JSON.parse(localStorage.getItem(streamJob.id)).length])).toEqual(['Ready',false,false,3]);
});
