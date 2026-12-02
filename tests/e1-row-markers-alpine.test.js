// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Alpine from 'alpinejs';
import { nip19 } from 'nostr-tools';
import { e1WorkspaceManagerMixin } from '../src/e1/e1-workspace-manager.js';

// The verification markers of encrypted rows, rendered by the real Alpine with the exact binding each
// index.html site uses, while the row's E1 state changes under the same element (x-for keeps keyed nodes).
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
const MARKERS = ['data-record-id', 'data-e1-state', 'data-author-npub', 'data-creator-npub', 'data-creator-verified'];
const A = nip19.npubEncode('a1'.repeat(32));
const B = nip19.npubEncode('b2'.repeat(32));

// Each site: a unique anchor in the opening tag and the row expression it binds.
const SITES = [
  { name: 'kanban card', anchor: 'class="kanban-card"', row: 'task' },
  { name: 'task list row', anchor: 'class="task-list-row"', row: 'task' },
  { name: 'task detail', anchor: 'class="task-detail-panel"', row: '$store.chat.editingTask' },
  { name: 'channel thread card', anchor: 'class="chat-post channel-thread-card"', row: 'msg' },
  { name: 'thread parent', anchor: '$store.chat.getThreadParentMessage())', row: '$store.chat.getThreadParentMessage()' },
  { name: 'thread reply', anchor: 'data-thread-reply', row: 'reply' },
  { name: 'document header', anchor: 'class="doc-editor-header"', row: '$store.chat.selectedDocument' },
];

/** The E1 marker binding attribute exactly as written in the opening tag that contains the anchor. */
function siteBinding(anchor) {
  const at = html.indexOf(anchor);
  expect(at, anchor).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  const tag = html.slice(start, end);
  const match = /\s(x-bind|x-effect)="([^"]*e1RowAttrs[^"]*|[^"]*syncE1RowAttrs[^"]*)"/.exec(tag);
  expect(match, anchor).toBeTruthy();
  return { directive: match[1], expression: match[2] };
}

const decrypted = (author, operation = 'create') => ({ e1_state: 'decrypted', e1_author_npub: author, pg_created_by_actor_npub: author, e1_revision: { operation } });

let root;
let store;
beforeEach(() => {
  store = Alpine.reactive({ rows: [], editingTask: null, selectedDocument: null, threadParent: null });
  Object.defineProperties(store, Object.getOwnPropertyDescriptors(e1WorkspaceManagerMixin));
  store.getThreadParentMessage = function getThreadParentMessage() { return this.threadParent; };
  Alpine.store('chat', store);
  window.Alpine = Alpine;
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { Alpine.destroyTree(root); root.remove(); });

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const markers = (el) => Object.fromEntries(MARKERS.map((name) => [name, el.getAttribute(name)]));

async function mount(site) {
  const { directive, expression } = siteBinding(site.anchor);
  const binding = `${directive}="${expression}"`;
  const listed = ['task', 'msg', 'reply'].includes(site.row);
  root.innerHTML = listed
    ? `<div x-data><template x-for="${site.row} in $store.chat.rows" :key="${site.row}.record_id"><div class="row" ${binding}></div></template></div>`
    : `<div x-data><div class="row" ${binding}></div></div>`;
  Alpine.initTree(root);
  await tick();
  return () => root.querySelector('.row');
}

function setRow(site, row) {
  if (['task', 'msg', 'reply'].includes(site.row)) store.rows = row ? [row] : [];
  else if (site.row === '$store.chat.editingTask') store.editingTask = row;
  else if (site.row === '$store.chat.selectedDocument') store.selectedDocument = row;
  else store.threadParent = row;
}

describe('E1 verification markers follow the row through every transition on every index.html site', () => {
  for (const site of SITES) {
    it(site.name, async () => {
      setRow(site, { record_id: 'r1', title: 'local draft' });
      const el = await mount(site);
      expect(markers(el())).toMatchObject({ 'data-record-id': 'r1', 'data-e1-state': null, 'data-author-npub': null });

      // Accepted / decrypted by A: genuine verified author.
      setRow(site, { record_id: 'r1', title: 'decrypted', ...decrypted(A) });
      await tick();
      expect(markers(el())).toEqual({ 'data-record-id': 'r1', 'data-e1-state': 'verified', 'data-author-npub': A, 'data-creator-npub': A, 'data-creator-verified': 'true' });

      // A later verified revision by B: author follows the verified M, creator binding is not re-asserted.
      setRow(site, { record_id: 'r1', title: 'edited', ...decrypted(B, 'update'), pg_created_by_actor_npub: A });
      await tick();
      expect(markers(el())).toEqual({ 'data-record-id': 'r1', 'data-e1-state': 'verified', 'data-author-npub': B, 'data-creator-npub': A, 'data-creator-verified': 'false' });

      // Locked: no verified state and no author.
      setRow(site, { record_id: 'r1', title: 'Locked', e1_state: 'locked', e1_author_npub: B, pg_created_by_actor_npub: A });
      await tick();
      expect(markers(el())).toMatchObject({ 'data-e1-state': 'locked', 'data-author-npub': '', 'data-creator-npub': '', 'data-creator-verified': 'false' });

      // Verification failure: unverifiable, never verified, author never shown.
      setRow(site, { record_id: 'r1', title: '', e1_state: 'verify_failed', e1_author_npub: A });
      await tick();
      expect(markers(el())).toMatchObject({ 'data-e1-state': 'unverifiable', 'data-author-npub': '' });

      // Back to a plain row (no E1 state): every E1 marker is removed, not left behind.
      setRow(site, { record_id: 'r1', title: 'plain' });
      await tick();
      expect(markers(el())).toEqual({ 'data-record-id': 'r1', 'data-e1-state': null, 'data-author-npub': null, 'data-creator-npub': null, 'data-creator-verified': null });

      // Removal: a row without an id carries no markers at all (single-row sites) / the node goes (lists).
      setRow(site, null);
      await tick();
      const gone = el();
      if (gone) expect(markers(gone)).toEqual(Object.fromEntries(MARKERS.map((name) => [name, null])));
    });
  }
});

describe('marker projection: markup sites, unchanged semantics, no loop', () => {
  it('all 7 sites use the reactive projection, with no object e1RowAttrs binding left and one x-effect per tag', () => {
    const sites = [...html.matchAll(/x-effect="\$store\.chat\.syncE1RowAttrs\(\$el, [^"]+\)"/g)];
    expect(sites).toHaveLength(7);
    expect(html).not.toMatch(/x-bind="\$store\.chat\.e1RowAttrs\(/);
    for (const match of sites) {
      const tag = html.slice(html.lastIndexOf('<', match.index), html.indexOf('>', match.index));
      expect((tag.match(/x-effect=/g) || []).length).toBe(1);
    }
    for (const site of SITES) expect(siteBinding(site.anchor)).toEqual({ directive: 'x-effect', expression: `$store.chat.syncE1RowAttrs($el, ${site.row})` });
  });

  it('mirrors e1RowAttrs exactly: no verified fallback and no fabricated author', () => {
    const el = document.createElement('div');
    const rows = [
      null,
      { title: 'no id' },
      { record_id: 'p' },
      { record_id: 'v', ...decrypted(A) },
      { record_id: 'noauthor', e1_state: 'decrypted' },
      { record_id: 'string-verified', e1_state: 'verified', e1_author_npub: A },
      { record_id: 'pending', e1_state: 'pending', e1_author_npub: A },
      { record_id: 'locked', e1_state: 'locked', e1_author_npub: A, pg_created_by_actor_npub: A },
    ];
    for (const row of rows) {
      expect(store.syncE1RowAttrs(el, row)).toEqual(store.e1RowAttrs(row));
      for (const name of MARKERS) {
        const expected = store.e1RowAttrs(row)[name];
        expect(el.getAttribute(name)).toBe(expected === undefined ? null : String(expected));
      }
    }
    store.syncE1RowAttrs(el, { record_id: 'noauthor', e1_state: 'decrypted' });
    expect(el.getAttribute('data-author-npub')).toBe('');
    store.syncE1RowAttrs(el, { record_id: 'string-verified', e1_state: 'verified', e1_author_npub: A });
    expect(el.getAttribute('data-e1-state')).toBe('unverifiable');
    expect(el.getAttribute('data-author-npub')).toBe('');
  });

  it('the effect writes only DOM attributes, so one row change runs it a bounded number of times', async () => {
    let runs = 0;
    const original = store.syncE1RowAttrs;
    store.syncE1RowAttrs = function counted(el, row) { runs += 1; return original.call(this, el, row); };
    const site = SITES[0];
    setRow(site, { record_id: 'r1', title: 'draft' });
    const el = await mount(site);
    const afterMount = runs;
    setRow(site, { record_id: 'r1', title: 'decrypted', ...decrypted(A) });
    await tick();
    await tick();
    expect(el().getAttribute('data-e1-state')).toBe('verified');
    expect(runs - afterMount).toBeGreaterThan(0);
    expect(runs - afterMount).toBeLessThanOrEqual(2);
    // No self-trigger: with no further row change the effect does not run again.
    const settled = runs;
    await tick();
    await tick();
    expect(runs).toBe(settled);
  });
});
