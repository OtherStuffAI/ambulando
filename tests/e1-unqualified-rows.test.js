import { beforeEach, describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { makeCustodyStore } from './helpers/e1-custody.js';
import { primeE1ExpectationsForStore, resetE1ExpectationCacheForTests } from '../src/e1/workspace-mode.js';
import {
  mapPgAudioNoteToLocal,
  mapPgDocCommentToLocal,
  mapPgFileToLocalDocument,
  mapPgReactionToLocal,
  mapPgTaskCommentToLocal,
  mapPgThreadToLocal,
} from '../src/pg-read-hydrator.js';

const CANARY = 'CANARY-unqualified-7d1e-never-trusted';
const WS = crypto.randomUUID();
const STANDARD_WS = crypto.randomUUID();

const raw = (extra) => ({ id: crypto.randomUUID(), workspace_id: WS, created_at: '2026-12-02T00:00:00Z', ...extra });
const MAPPERS = [
  ['task comment', () => mapPgTaskCommentToLocal(raw({ task_id: crypto.randomUUID(), body: CANARY, metadata: { note: CANARY } }))],
  ['doc comment', () => mapPgDocCommentToLocal(raw({ document_id: crypto.randomUUID(), body: CANARY, mentions: [{ label: CANARY }] }))],
  ['file', () => mapPgFileToLocalDocument(raw({ display_name: `${CANARY}.pdf`, description: CANARY, storage_object_id: crypto.randomUUID() }))],
  ['audio note', () => mapPgAudioNoteToLocal(raw({ title: CANARY, transcript: CANARY, storage_object_id: crypto.randomUUID() }))],
  ['reaction', () => mapPgReactionToLocal(raw({ emoji: CANARY, target_type: 'message', target_id: crypto.randomUUID() }))],
];

describe('unqualified families in an encrypted workspace', () => {
  beforeEach(async () => {
    resetE1ExpectationCacheForTests();
    const identity = getPublicKey(generateSecretKey());
    const custody = makeCustodyStore();
    await custody.unlock(identity);
    await primeE1ExpectationsForStore({
      session: { npub: nip19.npubEncode(identity) },
      currentWorkspace: { workspaceId: WS, capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], e1: { mode: 'encrypted_active' } },
    }, { store: custody });
  });

  for (const [name, map] of MAPPERS) {
    it(`${name} rows are hidden with their text cleared before Dexie`, () => {
      const row = map();
      expect(row).toMatchObject({ record_state: 'deleted', e1_state: 'unsupported', e1_unqualified: true });
      expect(JSON.stringify(row)).not.toContain(CANARY);
    });
  }

  it('thread rows remain structural, with server titles never shown', () => {
    const row = mapPgThreadToLocal(raw({ channel_id: crypto.randomUUID(), title: CANARY, metadata: { topic: CANARY } }));
    expect(row).toMatchObject({ title: 'Thread', body: 'Thread', pg_thread_has_explicit_title: false, e1_unqualified: true, record_state: 'active' });
    expect(JSON.stringify(row)).not.toContain(CANARY);
  });

  it('standard workspaces are unchanged', () => {
    const row = mapPgTaskCommentToLocal({ ...raw({ task_id: crypto.randomUUID(), body: 'hello' }), workspace_id: STANDARD_WS });
    expect(row.body).toBe('hello');
    expect(row.record_state).toBe('active');
    expect(row.e1_unqualified).toBeUndefined();
  });
});
