import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { makeCustodyStore } from './helpers/e1-custody.js';
import { closeWorkspaceDb, deleteDocumentDraft, getDocumentDraft, getPreservedDocumentDraftCopies, openWorkspaceDb, preserveDocumentDraftCopy, upsertDocumentDraft } from '../src/db.js';
import { getE1KeyStore } from '../src/e1/gate.js';
import { lockE1Custody } from '../src/e1/purge.js';
import { DOC_DRAFT_SEALED_KIND, sealLegacyE1DocumentDrafts } from '../src/e1/document-drafts.js';

// Real custody (fake IndexedDB, WebCrypto) and a real workspace Dexie; only the ordering of a
// migration's saveSealed relative to a concurrent draft write is controlled.
let db, identity, ws, doc, key, keyring;

function legacyRow(fields = {}) {
  return { draft_key: key, workspace_id: ws, document_id: doc, title: 'OLD-legacy', content: 'OLD-body', draft_revision: 'r0', updated_at: '2026-01-01T00:00:00.000Z',
    base_document: { pg_e1: { m_event: { id: 'a'.repeat(64) } }, e1_state: 'decrypted', e1_reader: identity }, ...fields };
}

function userDraft(fields = {}) {
  return { workspace_id: ws, document_id: doc, e1_document: true, title: 'NEW-user-edit', content: 'NEW-body', editor_state: { type: 'doc', marker: 'NEW' },
    base_document: { pg_e1: { m_event: { id: 'a'.repeat(64) } }, e1_state: 'decrypted', e1_reader: identity }, ...fields };
}

// A keyring whose saveSealed for the legacy row waits until released.
function gatedKeyring() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const inside = new Promise((resolve) => { entered = resolve; });
  const realSave = keyring.saveSealed.bind(keyring);
  const gated = Object.assign(Object.create(Object.getPrototypeOf(keyring)), keyring, {
    saveSealed: async (kind, workspaceId, id, value) => {
      if (value?.title === 'OLD-legacy') { entered(); await gate; }
      return realSave(kind, workspaceId, id, value);
    },
  });
  return { gated, release, inside };
}

const sealedRecords = async () => (await keyring.listSealed(DOC_DRAFT_SEALED_KIND, ws)).filter((entry) => entry.id.startsWith(`${doc}:`));

beforeEach(async () => {
  identity = getPublicKey(generateSecretKey());
  Object.assign(getE1KeyStore(), makeCustodyStore());
  keyring = getE1KeyStore();
  await keyring.unlock(identity);
  db = openWorkspaceDb(`e1-drafts-${crypto.randomUUID()}`);
  await db.open();
  ws = crypto.randomUUID();
  doc = crypto.randomUUID();
  key = `${ws}:${doc}`;
});

afterEach(() => closeWorkspaceDb());

describe('sealed encrypted-document drafts: revision-safe sealing', () => {
  it('worker migration racing a normal upsert never replaces the newer draft (exact restore, one record left)', async () => {
    await db.document_drafts.put(legacyRow());
    const { gated, release, inside } = gatedKeyring();
    const migration = sealLegacyE1DocumentDrafts({ db, keyring: gated });
    await inside;
    const written = await upsertDocumentDraft(userDraft());
    release();
    expect(await migration).toMatchObject({ sealed: 0, unmigrated: 0, superseded: 1 });
    const restored = await getDocumentDraft(ws, doc);
    expect(restored).toMatchObject({ title: 'NEW-user-edit', content: 'NEW-body', draft_revision: written.draft_revision });
    expect(restored.editor_state).toEqual({ type: 'doc', marker: 'NEW' });
    expect(await sealedRecords()).toHaveLength(1);
  });

  it('Lock migration racing a normal upsert: after unlock the newer draft restores exactly', async () => {
    await db.document_drafts.put(legacyRow());
    const { gated, release, inside } = gatedKeyring();
    const locking = lockE1Custody({ keyring: gated, db });
    await inside;
    const written = await upsertDocumentDraft(userDraft());
    release();
    await locking;
    expect(await getDocumentDraft(ws, doc)).toBeNull();
    await keyring.unlock(identity);
    expect(await getDocumentDraft(ws, doc)).toMatchObject({ title: 'NEW-user-edit', draft_revision: written.draft_revision });
    expect(await sealedRecords()).toHaveLength(1);
  });

  it('logout-style migration that wins publishes the legacy draft; a later upsert supersedes it and cleans up', async () => {
    await db.document_drafts.put(legacyRow());
    expect(await sealLegacyE1DocumentDrafts({ db, keyring })).toMatchObject({ sealed: 1 });
    expect(await getDocumentDraft(ws, doc)).toMatchObject({ title: 'OLD-legacy', draft_revision: 'r0' });
    await upsertDocumentDraft(userDraft());
    expect((await getDocumentDraft(ws, doc)).title).toBe('NEW-user-edit');
    expect(await sealedRecords()).toHaveLength(1);
  });

  it('preserve and repeated upserts keep exactly one current record with the preserved copies', async () => {
    await upsertDocumentDraft(userDraft({ content: 'first' }));
    await preserveDocumentDraftCopy({ ...(await getDocumentDraft(ws, doc)) });
    await upsertDocumentDraft(userDraft({ content: 'second' }));
    expect((await getDocumentDraft(ws, doc)).content).toBe('second');
    expect((await getPreservedDocumentDraftCopies(ws, doc)).map((copy) => copy.content)).toEqual(['first']);
    expect(await sealedRecords()).toHaveLength(1);
    expect(Object.keys(await db.document_drafts.get(key))).not.toContain('content');
  });

  it('a stub whose record is another revision never opens, is never replaced or discarded, and the record stays', async () => {
    await upsertDocumentDraft(userDraft());
    const stub = await db.document_drafts.get(key);
    await db.document_drafts.put({ ...stub, draft_revision: 'tampered-revision' });
    expect(await getDocumentDraft(ws, doc)).toBeNull();
    await expect(upsertDocumentDraft(userDraft({ content: 'overwrite' }))).rejects.toThrow(/kept unchanged/);
    expect(await deleteDocumentDraft(ws, doc)).toBe(false);
    expect((await db.document_drafts.get(key)).draft_revision).toBe('tampered-revision');
    expect(await sealedRecords()).toHaveLength(1);
  });

  it('another account cannot open, replace or discard the draft', async () => {
    await upsertDocumentDraft(userDraft());
    const stub = await db.document_drafts.get(key);
    keyring.forget();
    await keyring.unlock(getPublicKey(generateSecretKey()));
    expect(await getDocumentDraft(ws, doc)).toBeNull();
    await expect(upsertDocumentDraft(userDraft({ content: 'other account' }))).rejects.toThrow(/kept unchanged/);
    expect(await deleteDocumentDraft(ws, doc)).toBe(false);
    expect(await db.document_drafts.get(key)).toEqual(stub);
    keyring.forget();
    await keyring.unlock(identity);
    expect((await getDocumentDraft(ws, doc)).title).toBe('NEW-user-edit');
  });

  it('a failed seal leaves the legacy row and the current stub unchanged (fail closed, nothing deleted)', async () => {
    await db.document_drafts.put(legacyRow());
    const failing = Object.assign(Object.create(Object.getPrototypeOf(keyring)), keyring, { saveSealed: async () => { throw new Error('seal failed'); } });
    expect(await sealLegacyE1DocumentDrafts({ db, keyring: failing })).toMatchObject({ sealed: 0, unmigrated: 1 });
    expect(await db.document_drafts.get(key)).toEqual(legacyRow());
    await db.document_drafts.delete(key);
    await upsertDocumentDraft(userDraft());
    const stub = await db.document_drafts.get(key);
    const saveSealed = keyring.saveSealed;
    keyring.saveSealed = async () => { throw new Error('seal failed'); };
    try {
      await expect(upsertDocumentDraft(userDraft({ content: 'lost?' }))).rejects.toThrow('seal failed');
    } finally { keyring.saveSealed = saveSealed; }
    expect(await db.document_drafts.get(key)).toEqual(stub);
    expect((await getDocumentDraft(ws, doc)).content).toBe('NEW-body');
  });
  it('a draft delete followed at once by a new upsert never removes the new sealed record', async () => {
    await upsertDocumentDraft(userDraft({ content: 'first' }));
    const deleting = deleteDocumentDraft(ws, doc);
    const writing = upsertDocumentDraft(userDraft({ content: 'SECOND_BODY_MUST_SURVIVE' }));
    expect(await deleting).toBe(true);
    const written = await writing;
    expect(await getDocumentDraft(ws, doc)).toMatchObject({ content: 'SECOND_BODY_MUST_SURVIVE', draft_revision: written.draft_revision });
    expect(await sealedRecords()).toHaveLength(1);
  });
});
