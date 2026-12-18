import { finalizeEvent, getPublicKey } from 'nostr-tools';
import './setup.js';
import { expect, it, vi } from 'vitest';
import { attachCanvasChatSigner } from '../src/canvas/chat-signer.js';
import { ALICE, MARKER, WS, configureViewer, makeWorkspaceState, stateFor } from './helpers/sync-enc-fixture.js';

const origin = 'http://localhost';
const secret = new Uint8Array(32).fill(1);
const pubkey = getPublicKey(secret);
const state = { workspaceKey: 'key', workspaceId: WS, pubkey, npub: 'npub', method: 'extension', workspaceSessionNpub: 'npub', baseUrl: 'http://tower' };
const target = () => { const h = new Map(); return { addEventListener: (n, f) => { if (!h.has(n)) h.set(n, new Set()); h.get(n).add(f); }, removeEventListener: (n, f) => h.get(n)?.delete(f), emit: (n, d) => Promise.all([...h.get(n) || []].map((f) => f(d))) }; };
const request = (method, suffix) => ({ kind: 27235, pubkey, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['u', `http://tower/api/v4/flightdeck-pg/workspaces/${WS}${suffix}`], ['method', method]] });

async function run(event, enabled) {
  const world = await makeWorkspaceState();
  configureViewer(ALICE, async () => (enabled ? stateFor(world, ALICE) : null));
  const host = { ...target(), location: { origin }, nostr: {} };
  const src = `${origin}/flight-deck?canvaschat=1&workspacekey=key&canvaskey=chat`;
  const source = { location: { href: src }, postMessage: vi.fn() };
  const element = { ...target(), isConnected: true, src, dataset: { canvasChatFrame: 'chat' }, contentWindow: source, contentDocument: {} };
  const sign = vi.fn(async (e, opts) => { await opts.assertCurrent(); return finalizeEvent(e, secret); });
  const dispose = attachCanvasChatSigner({ host, element, context: () => ({ ...state }), signEvent: sign, getPublicKey: async () => pubkey, getSession: async () => ({ method: 'extension', pubkey }) });
  await host.emit('message', { origin, source, data: { type: 'ambulando-canvas-chat-sign', id: crypto.randomUUID(), workspaceKey: 'key', pubkey, key: 'chat', method: 'signEvent', event }, });
  dispose();
  return { sign, reply: source.postMessage.mock.calls[0]?.[0] };
}

it('embedded chat may read but never sign a plaintext write in an encrypted workspace', async () => {
  const write = await run(request('POST', '/channels/c/messages'), true);
  expect(write.sign).not.toHaveBeenCalled();
  expect(write.reply.error.message).toMatch(/encrypted workspace/);
  expect(JSON.stringify(write)).not.toContain(MARKER);
  const read = await run(request('GET', '/channels'), true);
  expect(read.sign).toHaveBeenCalledTimes(1);
});

it('still signs ordinary chat writes in a legacy workspace', async () => {
  const write = await run(request('POST', '/channels/c/messages'), false);
  expect(write.sign).toHaveBeenCalledTimes(1);
});
