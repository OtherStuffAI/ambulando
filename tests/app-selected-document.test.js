import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getE1KeyStore } from '../src/e1/gate.js';
import {
  applySelectedDocumentUpdate,
  documentLinkViewState,
  preserveHydratedDocumentContent,
} from '../src/document-selection.js';

function createStore(overrides = {}) {
  const store = {
    selectedDocId: 'doc-1',
    documents: [{
      record_id: 'doc-1',
      record_state: 'active',
      title: 'Original title',
    }],
    applyDocuments: vi.fn((documents) => {
      store.documents = documents;
    }),
    loadDocEditorFromSelection: vi.fn(),
    ...overrides,
  };

  Object.defineProperty(store, 'selectedDocument', {
    configurable: true,
    get() {
      return this.documents.find((item) => item.record_id === this.selectedDocId) ?? null;
    },
  });

  return store;
}

describe('applySelectedDocumentUpdate', () => {
  it('keeps the editor state intact when the selected doc refreshes in place', () => {
    const store = createStore();

    applySelectedDocumentUpdate(store, {
      record_id: 'doc-1',
      record_state: 'active',
      title: 'Updated title',
    });

    expect(store.applyDocuments).toHaveBeenCalledTimes(1);
    expect(store.selectedDocument?.title).toBe('Updated title');
    expect(store.loadDocEditorFromSelection).not.toHaveBeenCalled();
  });

  it('resets the editor when the selected doc disappears', () => {
    const store = createStore();

    applySelectedDocumentUpdate(store, {
      record_id: 'doc-1',
      record_state: 'deleted',
      title: 'Deleted title',
    });

    expect(store.applyDocuments).toHaveBeenCalledTimes(1);
    expect(store.selectedDocument).toBeNull();
    expect(store.loadDocEditorFromSelection).toHaveBeenCalledTimes(1);
  });
});

describe('preserveHydratedDocumentContent', () => {
  it('keeps a loaded body when a same-version collection refresh is less hydrated', () => {
    const loaded = {
      record_id: 'doc-1',
      version: 4,
      title: 'Loaded document',
      content: '# Stable body',
      content_blocks: [{ id: 'block-1', raw: '# Stable body' }],
      content_storage_object_id: 'object-1',
      content_storage_status: 'loaded',
      content_storage_error: null,
    };
    const remote = {
      record_id: 'doc-1',
      version: 4,
      title: 'Loaded document',
      content: '',
      content_blocks: [],
      content_storage_object_id: 'object-1',
      content_storage_status: 'remote',
    };

    expect(preserveHydratedDocumentContent(loaded, remote)).toMatchObject({
      content: '# Stable body',
      content_blocks: [{ id: 'block-1', raw: '# Stable body' }],
      content_storage_status: 'loaded',
    });
  });

  it('accepts a less-hydrated row when its version advances', () => {
    const current = {
      record_id: 'doc-1',
      version: 4,
      content: '# Old body',
      content_storage_object_id: 'object-1',
      content_storage_status: 'loaded',
    };
    const next = {
      record_id: 'doc-1',
      version: 5,
      content: '',
      content_storage_object_id: 'object-2',
      content_storage_status: 'remote',
    };

    expect(preserveHydratedDocumentContent(current, next)).toBe(next);
  });

  it('keeps a newer locally accepted canonical row when an older hydration arrives', () => {
    const accepted = {
      record_id: 'doc-1',
      version: 44,
      title: 'Accepted title',
      content: '# Accepted body',
      content_storage_status: 'remote',
    };
    const staleHydration = {
      record_id: 'doc-1',
      version: 43,
      title: 'Older title',
      content: '# Older body',
      content_storage_status: 'loaded',
    };

    expect(preserveHydratedDocumentContent(accepted, staleHydration)).toBe(accepted);
  });

  it('keeps complete accepted content identity when same-version hydration is sparse', () => {
    const accepted = {
      record_id: 'doc-1',
      version: 5,
      title: 'Accepted title',
      content: '# Accepted body',
      content_blocks: [{ id: 'block-1', raw: '# Accepted body' }],
      editor_state: { type: 'doc', content: [] },
      content_storage_object_id: 'object-5',
      content_storage_status: 'remote',
      content_sha256_hex: 'a'.repeat(64),
      pg_canonical_version_id: 'doc-1:5',
      pg_canonical_storage_object_id: 'object-5',
      pg_canonical_body_sha256_hex: 'a'.repeat(64),
    };
    const sparseHydration = {
      record_id: 'doc-1',
      version: 5,
      title: 'Accepted title',
      content: '# Accepted body',
      content_blocks: [],
      editor_state: null,
      content_storage_object_id: 'object-5',
      content_storage_status: 'remote',
      content_sha256_hex: null,
      pg_canonical_version_id: 'doc-1:5',
      pg_canonical_storage_object_id: 'object-5',
      pg_canonical_body_sha256_hex: null,
    };

    expect(preserveHydratedDocumentContent(accepted, sparseHydration)).toMatchObject({
      content_blocks: accepted.content_blocks,
      editor_state: accepted.editor_state,
      content_sha256_hex: 'a'.repeat(64),
      pg_canonical_body_sha256_hex: 'a'.repeat(64),
    });
  });
});

describe('documentLinkViewState', () => {
  it('opens an ordinary document link on the document pane', () => {
    expect(documentLinkViewState()).toEqual({
      commentId: null,
      showComments: false,
    });
  });

  it('opens an explicit document-comment link on the comments pane', () => {
    expect(documentLinkViewState('comment-1')).toEqual({
      commentId: 'comment-1',
      showComments: true,
    });
  });
});

describe('verified body cache safety', () => {
  it('retains complete body and hash across a metadata-only version advance', () => {
    const saved = { record_id: 'doc-cache', version: 2, content: 'Complete saved body',
      content_storage_object_id: 'same-object', content_storage_status: 'loaded',
      content_sha256_hex: 'a'.repeat(64), pg_canonical_version_id: 'doc-cache:2' };
    const metadata = { ...saved, version: 3, title: 'Renamed', content: 'Preview',
      content_storage_status: 'remote', content_sha256_hex: null, pg_canonical_version_id: null };
    expect(preserveHydratedDocumentContent(saved, metadata)).toMatchObject({ version: 3,
      title: 'Renamed', content: 'Complete saved body', content_storage_status: 'loaded',
      content_sha256_hex: 'a'.repeat(64), pg_canonical_version_id: 'doc-cache:3' });
  });
  it('never replaces a loaded body with failed hydration carrying preview editor blocks', () => {
    const saved = { record_id: 'doc-cache', version: 2, content: 'Complete body',
      content_storage_object_id: 'object', content_storage_status: 'loaded' };
    expect(preserveHydratedDocumentContent(saved, { ...saved, content: '',
      content_storage_status: 'error', content_blocks: [{ text: 'preview' }] })).toMatchObject({
      content: 'Complete body', content_storage_status: 'loaded' });
  });
});

describe('encrypted document rows', () => {
  // Unlocked custody of the reader that decrypted the copy (the reader-binding precondition).
  let custody;
  beforeEach(() => { custody = vi.spyOn(getE1KeyStore(), 'isUnlocked').mockReturnValue(true); vi.spyOn(getE1KeyStore(), 'currentIdentity').mockReturnValue('reader'); });
  afterEach(() => vi.restoreAllMocks());
  const revision = (id) => ({ v: 1, family: 'document', m_event: { id } });
  const decrypted = {
    record_id: 'doc-e1', version: 1, pg_e1: revision('m-1'), e1_state: 'decrypted', e1_revision: { revision_write_uuid: 'r-1', operation: 'create' },
    e1_author_npub: 'npub1author', e1_reader: 'reader', title: 'Plan', content: 'Body', content_blocks: [{ type: 'paragraph', text: 'Body' }],
    editor_state: { type: 'doc' }, content_storage_status: 'loaded', content_storage_object_id: null, pg_metadata: { mentions: [] },
    pg_created_by_actor_npub: 'npub1author',
  };
  const pending = {
    record_id: 'doc-e1', version: 1, pg_e1: revision('m-1'), e1_state: 'pending', e1_revision: null, title: 'Decrypting…', content: '',
    content_blocks: [], editor_state: null, content_storage_status: null, content_storage_object_id: null, pg_metadata: {}, pg_created_by_actor_npub: 'npub1claimed',
  };

  it('keeps the whole verified decrypt for a pending re-delivery of the same signed revision', () => {
    const merged = preserveHydratedDocumentContent(decrypted, { ...pending, version: 2 });
    expect(merged).toMatchObject({ version: 2, e1_state: 'decrypted', title: 'Plan', content: 'Body', content_storage_status: 'loaded',
      e1_author_npub: 'npub1author', e1_revision: decrypted.e1_revision, pg_created_by_actor_npub: 'npub1author' });
  });

  it('never mixes a decrypted body into a changed revision', () => {
    const merged = preserveHydratedDocumentContent(decrypted, { ...pending, version: 2, pg_e1: revision('m-2') });
    expect(merged).toMatchObject({ e1_state: 'pending', title: 'Decrypting…', content: '', content_storage_status: null, e1_revision: null });
  });

  it.each(['locked', 'verify_failed', 'missing_key', 'unsupported'])('an explicit %s outcome replaces a decrypted copy', (state) => {
    const merged = preserveHydratedDocumentContent(decrypted, { ...pending, e1_state: state });
    expect(merged).toMatchObject({ e1_state: state, content: '', content_storage_status: null });
  });

  it('never copies loaded storage fields onto a pending row (the mixed-row defect)', () => {
    const merged = preserveHydratedDocumentContent({ ...decrypted, pg_e1: null }, pending);
    expect(merged.content_storage_status).toBeNull();
    expect(merged.e1_state).toBe('pending');
  });
  // purgeE1Plaintext's document patch (src/e1/purge.js): lock, sign-out, identity change.
  const purged = { ...decrypted, title: 'Decrypting…', content: '', content_blocks: [], content_format: null, editor_state: null,
    editor_state_format: null, editor_state_version: null, content_storage_status: null, content_storage_error: null, pg_metadata: {},
    e1_state: 'pending', e1_revision: null, e1_reader: null, e1_purged: true };

  it('a purge outcome replaces the decrypted copy without any plaintext residue', () => {
    const merged = preserveHydratedDocumentContent(decrypted, purged);
    expect(merged).toMatchObject({ e1_state: 'pending', e1_revision: null, title: 'Decrypting…', content: '', content_storage_status: null, e1_purged: true });
    expect(JSON.stringify(merged)).not.toMatch(/Plan|Body/);
  });

  it('a re-delivery racing the purge stays purged, so a later merge with the old decrypted copy cannot restore it', () => {
    const redelivered = preserveHydratedDocumentContent(purged, { ...pending, version: 2 });
    expect(redelivered).toMatchObject({ e1_state: 'pending', e1_purged: true, version: 2 });
    expect(preserveHydratedDocumentContent(decrypted, redelivered)).toMatchObject({ e1_state: 'pending', title: 'Decrypting…', content: '' });
  });

  it('a new verified decrypt ends the purge', () => {
    const fresh = { ...decrypted, e1_purged: false };
    expect(preserveHydratedDocumentContent(purged, fresh)).toBe(fresh);
  });
  it('keeps a decrypted copy only for unlocked custody of the same reader', () => {
    const redelivery = { ...pending, version: 2 };
    expect(preserveHydratedDocumentContent(decrypted, redelivery).e1_state).toBe('decrypted');
    getE1KeyStore().currentIdentity.mockReturnValue('another-reader');
    expect(preserveHydratedDocumentContent(decrypted, redelivery)).toMatchObject({ e1_state: 'pending', content: '' });
    custody.mockReturnValue(false);
    getE1KeyStore().currentIdentity.mockReturnValue('reader');
    expect(preserveHydratedDocumentContent(decrypted, redelivery)).toMatchObject({ e1_state: 'pending', content: '' });
  });
});
