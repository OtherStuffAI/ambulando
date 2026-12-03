import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Pre-E1 suite: every workspace here is an explicitly resolved standard workspace.
// E1 state resolution and the central request gate are covered by tests/e1-*.test.js.
vi.mock('../src/e1/workspace-mode.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveWorkspaceE1State: async () => ({ state: 'standard', source: 'test_standard_workspace' }),
}));
import { Schema } from '@tiptap/pm/model';
import { shortRichDocumentFixture } from './fixtures/short-rich-document.js';
import { richBreakDocumentFixture } from './fixtures/rich-break-document.js';
import { validateDocumentContentModelRoundTrip } from '../src/docs/editor/document-content-integrity.js';

const {
  acquireRecordCheckoutMock,
  completeStorageObjectMock,
  createTowerPgChannelDocMock,
  deleteTowerPgDocCommentMock,
  createTowerPgDocCommentMock,
  downloadStorageObjectMock,
  getTowerPgDocVersionsMock,
  getTowerPgDocBodyMock,
  getTowerPgDocRecoveriesMock,
  getTowerPgDocRecoveryMock,
  getTowerPgDocRecoveryBodyMock,
  getTowerPgChannelDocsMock,
  promoteTowerPgDocRecoveryMock,
  discardTowerPgDocRecoveryMock,
  getTowerPgEditLeaseMock,
  isTowerPgBackendModeMock,
  prepareStorageObjectMock,
  prepareTowerPgStorageObjectMock,
  releaseRecordCheckoutMock,
  acquireTowerPgEditLeaseMock,
  releaseTowerPgEditLeaseMock,
  updateTowerPgDocMock,
  updateTowerPgDocCommentMock,
  uploadStorageObjectMock,
} = vi.hoisted(() => ({
  acquireRecordCheckoutMock: vi.fn(),
  acquireTowerPgEditLeaseMock: vi.fn(),
  completeStorageObjectMock: vi.fn(),
  createTowerPgChannelDocMock: vi.fn(),
  createTowerPgDocCommentMock: vi.fn(),
  deleteTowerPgDocCommentMock: vi.fn(),
  downloadStorageObjectMock: vi.fn(),
  getTowerPgDocVersionsMock: vi.fn(),
  getTowerPgDocBodyMock: vi.fn(),
  getTowerPgDocRecoveriesMock: vi.fn(),
  getTowerPgDocRecoveryMock: vi.fn(),
  getTowerPgDocRecoveryBodyMock: vi.fn(),
  getTowerPgChannelDocsMock: vi.fn(),
  promoteTowerPgDocRecoveryMock: vi.fn(),
  discardTowerPgDocRecoveryMock: vi.fn(),
  getTowerPgEditLeaseMock: vi.fn(),
  isTowerPgBackendModeMock: vi.fn(() => false),
  prepareStorageObjectMock: vi.fn(),
  prepareTowerPgStorageObjectMock: vi.fn(),
  releaseRecordCheckoutMock: vi.fn(),
  releaseTowerPgEditLeaseMock: vi.fn(),
  updateTowerPgDocMock: vi.fn(),
  updateTowerPgDocCommentMock: vi.fn(),
  uploadStorageObjectMock: vi.fn(),
}));

vi.mock('../src/api.js', () => ({
  acquireRecordCheckout: acquireRecordCheckoutMock,
  acquireTowerPgEditLease: acquireTowerPgEditLeaseMock,
  completeStorageObject: completeStorageObjectMock,
  createTowerPgChannelAudioNote: vi.fn(),
  createTowerPgChannelDoc: createTowerPgChannelDocMock,
  createTowerPgDocComment: createTowerPgDocCommentMock,
  deleteTowerPgDocComment: deleteTowerPgDocCommentMock,
  createTowerPgChannelFile: vi.fn(),
  createTowerPgChannelMessage: vi.fn(),
  createTowerPgChannelTask: vi.fn(),
  downloadStorageObject: downloadStorageObjectMock,
  fetchRecordHistory: vi.fn(),
  getTowerPgChannelAudioNotes: vi.fn(),
  getTowerPgChannelDocs: getTowerPgChannelDocsMock,
  getTowerPgChannelFiles: vi.fn(),
  getTowerPgChannelMessages: vi.fn(),
  getTowerPgChannelTasks: vi.fn(),
  getTowerPgChannelThreads: vi.fn(),
  getTowerPgDocVersions: getTowerPgDocVersionsMock,
  getTowerPgDocBody: getTowerPgDocBodyMock,
  getTowerPgDocRecoveries: getTowerPgDocRecoveriesMock,
  getTowerPgDocRecovery: getTowerPgDocRecoveryMock,
  getTowerPgDocRecoveryBody: getTowerPgDocRecoveryBodyMock,
  getTowerPgEditLease: getTowerPgEditLeaseMock,
  getTowerPgScopeChannels: vi.fn(),
  getTowerPgScopeTasks: vi.fn(),
  getTowerPgWorkspaceScopes: vi.fn(),
  prepareStorageObject: prepareStorageObjectMock,
  prepareTowerPgStorageObject: prepareTowerPgStorageObjectMock,
  promoteTowerPgDocRecovery: promoteTowerPgDocRecoveryMock,
  discardTowerPgDocRecovery: discardTowerPgDocRecoveryMock,
  releaseRecordCheckout: releaseRecordCheckoutMock,
  releaseTowerPgEditLease: releaseTowerPgEditLeaseMock,
  renewTowerPgEditLease: vi.fn(),
  updateTowerPgDoc: updateTowerPgDocMock,
  updateTowerPgDocComment: updateTowerPgDocCommentMock,
  updateTowerPgTask: vi.fn(),
  updateTowerPgTaskState: vi.fn(),
  uploadStorageObject: uploadStorageObjectMock,
}));

vi.mock('../src/backend-mode.js', () => ({
  isTowerPgBackendMode: isTowerPgBackendModeMock,
}));

import {
  DOCUMENT_LOCAL_DRAFT_DELAY_MS,
  DOCUMENT_REMOTE_AUTOSAVE_DELAY_MS,
  docsManagerMixin,
  documentContentSignature,
  isDocumentContentReadyForEditor,
  documentEditorBaseIdentity,
  mergeDocumentSaveReferences,
} from '../src/docs-manager.js';
import {
  getDocumentById,
  openWikiCreationJournal,
  captureDocumentUpsert,
  getDocumentDraft,
  getPreservedDocumentDraftCopies,
  getPendingWrites,
  openWorkspaceDb,
  upsertDocumentDraft,
  upsertDocument,
} from '../src/db.js';
import { isCheckoutHeld } from '../src/lock-managed-records.js';
import {
  DOCUMENT_CONTENT_STORAGE_FORMAT,
  DOCUMENT_CONTENT_STORAGE_MIME,
} from '../src/translators/docs.js';
import { FLIGHTDECK_PROSEMIRROR_CONTENT_FORMAT } from '../src/docs/editor/prosemirror-flightdeck-schema.js';
import { createDocumentEditorState } from '../src/docs/editor/document-editor-store.js';
import { markdownToProseMirrorDoc } from '../src/docs/editor/markdown-to-prosemirror.js';
import { prosemirrorToFlightDeckContentModel } from '../src/docs/editor/prosemirror-to-flightdeck.js';
import { buildSyntheticLongDocumentFixture } from './fixtures/synthetic-long-document.js';
import {
  cacheGroupKey,
  clearCryptoContext,
  createGroupIdentity,
} from '../src/crypto/group-keys.js';
import { recordFamilyHash } from '../src/translators/chat.js';
import { prepareTowerWorkspaceCommand } from '../src/tower-command-port.js';
import { TowerSyncService } from '../src/tower-sync-service.js';
import { createTowerPgDocFromLocal } from '../src/pg-write-adapter.js';

const testStores = new Set();
afterEach(() => {
  for (const store of testStores) {
    store.cancelDocAutosave?.();
    store.cancelDocLocalDraftPersistence?.();
  }
  testStores.clear();
});

function createStore(overrides = {}) {
  const store = {
    ...docsManagerMixin,
    lockManagedCheckoutSessions: {},
    documents: [],
    selectedDocType: null,
    selectedDocId: null,
    selectedDocCommentId: null,
    navSection: 'docs',
    mobileNavOpen: false,
    currentFolderId: null,
    docCommentBackfillAttemptsByDocId: {},
    session: { npub: 'npub1owner' },
    currentWorkspace: { creatorNpub: 'npub1owner' },
    docAutosaveState: 'saved',
    docEditAccessGeneration: 0,
    docEditAccessState: 'ready',
    docEditAccessMessage: '',
    docEditDraftDirty: false,
    docEditAcquirePromise: null,
    pgEditLeaseSessions: {},
    error: '',
    loadDocEditorFromSelection: vi.fn(),
    loadDocComments: vi.fn(),
    stopDocCommentsLiveQuery: vi.fn(),
    clearDocCommentConnector: vi.fn(),
    scheduleDocCommentConnectorUpdate: vi.fn(),
    scheduleStorageImageHydration: vi.fn(),
    syncRoute: vi.fn(),
    ensureBackgroundSync: vi.fn(),
    containsInlineImageUploadToken: vi.fn(() => false),
    resolvePgWriteContext: vi.fn((context = {}) => {
      const channelId = context.channelId || store.selectedChannelId || store.selectedChannel?.record_id || null;
      const channel = channelId
        ? (store.channels || []).find((item) => item.record_id === channelId) || null
        : null;
      const scopeId = context.scopeId || channel?.scope_id || channel?.scope_l1_id || null;
      if (!scopeId || !channelId) return null;
      return {
        scopeId,
        channelId,
        threadId: context.threadId || null,
        channel,
      };
    }),
    patchDocumentLocal: vi.fn(function patchDocumentLocal(nextDocument) {
      const index = this.documents.findIndex((item) => item.record_id === nextDocument.record_id);
      if (index >= 0) {
        this.documents.splice(index, 1, { ...this.documents[index], ...nextDocument });
      } else {
        this.documents = [...this.documents, nextDocument];
      }
    }),
    buildLockManagedCheckoutIdentityContext: vi.fn(() => ({
      workspaceServiceNpub: 'npub1workspace',
      userNpub: 'npub1owner',
      workspaceUserKeyNpub: 'npub1workspacekey',
      signerNpub: 'npub1workspacekey',
    })),
    ...overrides,
  };

  Object.defineProperty(store, 'selectedDocument', {
    configurable: true,
    get() {
      return store.documents.find((item) => item.record_id === store.selectedDocId) || null;
    },
  });

  Object.defineProperty(store, 'selectedDocComment', {
    configurable: true,
    get() {
      return (store.docComments || []).find((comment) => comment.record_id === store.selectedDocCommentId) || null;
    },
  });

  testStores.add(store);
  return store;
}

beforeEach(() => {
  isTowerPgBackendModeMock.mockReturnValue(false);
  createTowerPgChannelDocMock.mockReset();
  createTowerPgDocCommentMock.mockReset();
  updateTowerPgDocCommentMock.mockReset();
  deleteTowerPgDocCommentMock.mockReset();
  getTowerPgDocBodyMock.mockReset();
  getTowerPgDocBodyMock.mockImplementation(async (_workspaceId, id) => {
    const store = [...testStores].reverse().find(s => s.selectedDocId === id);
    const row = store?.selectedDocument;
    if (!row) return null;
    return {
      doc: { id, workspace_id: row.pg_workspace_id || 'workspace-1', channel_id: row.pg_channel_id,
        title: row.title, row_version: row.version, storage_object_id: row.content_storage_object_id,
        scope_id: row.scope_id, record_state: row.record_state || 'active' },
      canonical_version: { row_version: row.version, version_id: row.pg_canonical_version_id || `${id}:${row.version}`,
        body_sha256_hex: row.pg_canonical_body_sha256_hex || row.content_sha256_hex || 'b'.repeat(64), storage_object_id: row.content_storage_object_id },
      body: { base64_data: Buffer.from(JSON.stringify({ format: 'document_content_v1', content_model: row })).toString('base64') },
    };
  });
  getTowerPgDocVersionsMock.mockReset();
  getTowerPgDocRecoveriesMock.mockReset();
  getTowerPgDocRecoveryMock.mockReset();
  getTowerPgDocRecoveryBodyMock.mockReset();
  getTowerPgChannelDocsMock.mockReset();
  getTowerPgChannelDocsMock.mockResolvedValue({ docs: [] });
  promoteTowerPgDocRecoveryMock.mockReset();
  discardTowerPgDocRecoveryMock.mockReset();
  getTowerPgEditLeaseMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true },
  });
  vi.unstubAllGlobals();
});

describe('docsManagerMixin record link save references', () => {
  it('preserves existing generic references when autosave adds parsed mentions', () => {
    const references = mergeDocumentSaveReferences({
      record_id: 'doc-1',
      source_links: [{ type: 'task', id: 'task-source' }],
      references: [
        { type: 'scope', id: 'scope-existing' },
        { type: 'task', id: 'task-source' },
      ],
      deliverable_links: [{ type: 'doc', id: 'doc-output' }],
    }, [
      { type: 'task', id: 'task-mentioned' },
      { type: 'scope', id: 'scope-existing' },
      { type: 'doc', id: 'doc-output' },
    ]);

    expect(references).toEqual([
      { type: 'scope', id: 'scope-existing' },
      { type: 'task', id: 'task-mentioned' },
    ]);
  });
});

describe('docsManagerMixin.getMissingDocGroupRefs', () => {
  beforeEach(() => {
    acquireRecordCheckoutMock.mockReset();
    releaseRecordCheckoutMock.mockReset();
    acquireTowerPgEditLeaseMock.mockReset();
    releaseTowerPgEditLeaseMock.mockReset();
  });

  afterEach(() => {
    clearCryptoContext();
    vi.restoreAllMocks();
  });

  it('returns missing group refs even when at least one group key is loaded', () => {
    const loadedIdentity = createGroupIdentity();
    cacheGroupKey({
      group_id: 'group-loaded',
      group_npub: 'npub1loadedgroup',
      nsec: loadedIdentity.nsec,
    });

    const store = createStore();

    const missing = docsManagerMixin.getMissingDocGroupRefs.call(store, {
      group_ids: ['group-loaded', 'group-missing'],
    });

    expect(missing).toEqual(['group-missing']);
  });

  it('allows write flow to proceed when at least one delivery group key is loaded', async () => {
    const loadedIdentity = createGroupIdentity();
    cacheGroupKey({
      group_id: 'group-loaded',
      group_npub: 'npub1loadedgroup',
      nsec: loadedIdentity.nsec,
    });

    const store = createStore();
    const missing = await docsManagerMixin.ensureDocGroupKeysLoaded.call(store, {
      group_ids: ['group-loaded', 'group-missing'],
    });

    expect(missing).toEqual([]);
  });

  it('fails write flow when no delivery group keys are loaded', async () => {
    const store = createStore();
    const missing = await docsManagerMixin.ensureDocGroupKeysLoaded.call(store, {
      group_ids: ['group-a', 'group-b'],
    });

    expect(missing).toEqual(['group-a', 'group-b']);
  });

  it('fails doc comment payload targets when any document group key is missing', () => {
    const loadedIdentity = createGroupIdentity();
    cacheGroupKey({
      group_id: 'group-loaded',
      group_npub: 'npub1loadedgroup',
      nsec: loadedIdentity.nsec,
    });

    const store = createStore();
    const groupIds = docsManagerMixin.getEncryptableDocCommentGroupIds.call(store, {
      group_ids: ['group-loaded', 'group-missing'],
    });

    expect(groupIds).toBeNull();
    expect(store.error).toContain('group-missing');
  });

  it('fails doc comment payload targets when no group keys are loaded', () => {
    const store = createStore();
    const groupIds = docsManagerMixin.getEncryptableDocCommentGroupIds.call(store, {
      group_ids: ['group-a', 'group-b'],
    });

    expect(groupIds).toBeNull();
    expect(store.error).toContain('Document comment write is missing group keys');
  });

  it('refreshes group keys before choosing doc comment payload targets', async () => {
    const loadedIdentity = createGroupIdentity();
    cacheGroupKey({
      group_id: 'group-loaded',
      group_npub: 'npub1loadedgroup',
      nsec: loadedIdentity.nsec,
    });

    const refreshedIdentity = createGroupIdentity();
    const refreshGroups = vi.fn(async () => {
      cacheGroupKey({
        group_id: 'group-refreshed',
        group_npub: 'npub1refreshedgroup',
        nsec: refreshedIdentity.nsec,
      });
    });
    const store = createStore({ refreshGroups });

    const groupIds = await docsManagerMixin.getEncryptableDocCommentGroupIdsForWrite.call(store, {
      group_ids: ['group-loaded', 'group-refreshed'],
    });

    expect(refreshGroups).toHaveBeenCalledWith({ force: true });
    expect(groupIds).toEqual(['group-loaded', 'group-refreshed']);
  });
});

describe('docsManagerMixin comment loading', () => {
  beforeEach(() => {
    acquireRecordCheckoutMock.mockReset();
    releaseRecordCheckoutMock.mockReset();
  });

  afterEach(() => {
    clearCryptoContext();
    vi.restoreAllMocks();
  });

  it('applies comments returned by an explicit backfill from the live-query path', async () => {
    const backfilledComment = {
      record_id: 'comment-1',
      target_record_id: 'doc-1',
      target_record_family_hash: recordFamilyHash('document'),
      parent_comment_id: null,
      body: 'Visible after backfill',
      sender_npub: 'npub1other',
      record_state: 'active',
      version: 1,
      updated_at: '2026-04-26T00:00:00.000Z',
    };
    const store = createStore({
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      docComments: [],
      rememberPeople: vi.fn(async () => {}),
      scheduleDocCommentConnectorUpdate: vi.fn(),
      scheduleStorageImageHydration: vi.fn(),
      backfillDocCommentsFromBackend: vi.fn(async () => [backfilledComment]),
    });

    await store.applyDocComments([], { allowBackfill: true });

    expect(store.backfillDocCommentsFromBackend).toHaveBeenCalledWith('doc-1', recordFamilyHash('document'));
    expect(store.docComments).toEqual([backfilledComment]);
  });

  it('mounts the PG live query before forcing authoritative comment hydration', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const calls = [];
    const store = createStore({
      loadDocComments: docsManagerMixin.loadDocComments,
      startDocCommentsLiveQuery: vi.fn(() => calls.push('live-query')),
      requestTowerSyncFamily: vi.fn(async (...args) => calls.push(['hydrate', ...args])),
    });

    await store.loadDocComments('doc-1', { force: true });

    expect(calls).toEqual([
      'live-query',
      ['hydrate', 'document-comments', 'doc-1', { force: true }],
    ]);
  });

  it('keeps a populated PG comment tree when refresh fails', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const existing = [{ record_id: 'comment-1', target_record_id: 'doc-1' }];
    const store = createStore({
      loadDocComments: docsManagerMixin.loadDocComments,
      docComments: existing,
      startDocCommentsLiveQuery: vi.fn(),
      requestTowerSyncFamily: vi.fn(async () => {
        throw new Error('temporary read failure');
      }),
      applyDocComments: vi.fn(),
    });

    await store.loadDocComments('doc-1', { force: true });

    expect(store.docComments).toBe(existing);
    expect(store.applyDocComments).not.toHaveBeenCalled();
    expect(store.error).toBe('temporary read failure');
  });
});

describe('docsManagerMixin comment drawer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts the doc comments drawer collapsed when opening a document normally', () => {
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: 'dir-1' }],
      docCommentsVisible: true,
    });

    store.openDoc('doc-1');

    expect(store.docCommentsVisible).toBe(false);
    expect(store.docMobilePane).toBe('document');
    expect(store.selectedDocCommentId).toBeNull();
  });

  it('loads the hydrated body on first navigation even while the selected collection row is stale', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const prefetchFlightDeckDoc = vi.fn(async () => ({
      record_id: 'doc-1',
      title: 'Fresh doc',
      content: '# Fresh',
      content_blocks: [],
      record_state: 'active',
    }));
    const store = createStore({
      documents: [{ record_id: 'doc-1', title: 'Cached doc', content: '', record_state: 'active' }],
      prefetchFlightDeckDoc,
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      getEffectiveDocShares: vi.fn(() => []),
      destroyDocRichEditor: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
      scheduleStorageImageHydration: vi.fn(),
    });

    store.openDoc('doc-1');
    await Promise.resolve();
    await Promise.resolve();

    expect(prefetchFlightDeckDoc).toHaveBeenCalledWith('doc-1');
    expect(store.selectedDocument.content).toBe('');
    await vi.waitFor(() => expect(store.docEditorTitle).toBe('Fresh doc'));
    expect(store.docEditorContent).toBe('# Fresh');
    expect(store.docEditorBlocks).toMatchObject([{ raw: '# Fresh' }]);
  });

  it('does not mistake a deferred sync acknowledgement for a complete document body', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const remote = { record_id: 'deferred-doc', content: '', content_storage_object_id: 'object', content_storage_status: 'remote' };
    const complete = { ...remote, content: 'Authoritative body', content_storage_status: 'loaded' };
    const store = createStore({ documents: [remote], selectedDocType: 'document', selectedDocId: remote.record_id,
      prefetchFlightDeckDoc: vi.fn().mockResolvedValueOnce({ deferred: true, family: 'document', id: remote.record_id }).mockResolvedValueOnce(complete) });
    await expect(store.hydrateSelectedDocWithRetry(remote.record_id, { delays: [0, 0] })).resolves.toEqual(complete);
  });

  it('observes a same-version body arriving after metadata without waiting for another open', () => {
    const complete = { record_id: 'same-version', version: 1, content: 'Hydrated body', content_storage_status: 'loaded', content_storage_object_id: 'object' };
    const store = createStore({ documents: [complete], selectedDocType: 'document', selectedDocId: complete.record_id,
      docEditBaseRecordId: complete.record_id, docEditBaseRowVersion: 1, docEditorBodyLoaded: false,
      getEffectiveDocShares: () => [] });
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(true);
    expect(store.docEditorContent).toBe('Hydrated body');
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(false);
  });

  it('rejects a late hydration from an earlier visit to the same page or another workspace', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const replies = [];
    const store = createStore({
      documents: [{ record_id: 'a' }, { record_id: 'b' }],
      currentWorkspace: { workspaceId: 'one' },
      hydrateSelectedDocWithRetry: vi.fn(() => new Promise(resolve => replies.push(resolve))),
      applySelectedDocAuthoritativeContent: vi.fn(),
    });
    store.openDoc('a'); store.openDoc('b'); store.openDoc('a');
    replies[0]({ record_id: 'a', content: 'Old visit' });
    replies[1]({ record_id: 'b', content: 'Wrong page' });
    await Promise.resolve(); await Promise.resolve();
    expect(store.applySelectedDocAuthoritativeContent).not.toHaveBeenCalled();
    store.currentWorkspace = { workspaceId: 'two' };
    replies[2]({ record_id: 'a', content: 'Wrong workspace' });
    await Promise.resolve(); await Promise.resolve();
    expect(store.applySelectedDocAuthoritativeContent).not.toHaveBeenCalled();
  });

  it('refreshes a clean local page in place without remounting and waits for local draft restoration', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    let restore;
    const draftRestore = new Promise(resolve => { restore = resolve; });
    const store = createStore({
      documents: [{ record_id: 'a', content: 'Cached' }],
      docDraftRestorePromise: draftRestore,
      hydrateSelectedDocWithRetry: vi.fn(async () => ({ record_id: 'a', content: 'Fresh' })),
      applySelectedDocAuthoritativeContent: vi.fn(),
    });
    store.openDoc('a');
    await Promise.resolve();
    expect(store.applySelectedDocAuthoritativeContent).not.toHaveBeenCalled();
    restore();
    await vi.waitFor(() => expect(store.applySelectedDocAuthoritativeContent).toHaveBeenCalledOnce());
    expect(store.loadDocEditorFromSelection).toHaveBeenCalledOnce();
  });

  it('keeps an inline storage preview read-only while the typed body is still hydrating', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    acquireTowerPgEditLeaseMock.mockClear();
    updateTowerPgDocMock.mockClear();
    const preview = 'x'.repeat(8_192);
    let resolvePrefetch;
    const prefetchFlightDeckDoc = vi.fn(() => new Promise((resolve) => {
      resolvePrefetch = resolve;
    }));
    const remote = {
      record_id: 'doc-storage-preview',
      title: 'Storage preview',
      content: preview,
      content_blocks: [],
      editor_state: null,
      content_storage_object_id: 'object-storage-preview',
      content_storage_status: 'remote',
      content_size_bytes: 12_000,
      pg_backend: true,
      pg_record_type: 'doc',
      sync_status: 'synced',
      scope_id: 'scope-1',
      record_state: 'active',
      version: 7,
    };
    const store = createStore({
      documents: [remote],
      prefetchFlightDeckDoc,
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      getEffectiveDocShares: vi.fn(() => []),
      destroyDocRichEditor: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
      scheduleStorageImageHydration: vi.fn(),
      inspectSelectedDocEditLease: vi.fn(),
      docEditorRichFeatureEnabled: true,
      workspaceOwnerNpub: 'npub1owner',
    });

    store.openDoc(remote.record_id);

    expect(store.docEditorContent).toBe(preview);
    expect(store.isSelectedDocContentReadyForEditor()).toBe(false);
    expect(store.isSelectedDocDraftReadyForPersistence()).toBe(false);
    expect(store.isSelectedDocRichEditorEditable()).toBe(false);
    await expect(store.beginSelectedDocLeaseAcquisition()).resolves.toBe(false);
    await expect(store.saveSelectedPgDocItem(remote, 'npub1owner', { autosave: false })).resolves.toBeNull();
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();

    resolvePrefetch(null);
    await Promise.resolve();
  });

  it('keeps exhausted body hydration read-only without writing an error row', async () => {
    const wsDb = openWorkspaceDb('doc-hydration-retry');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    const remote = {
      record_id: 'doc-retry',
      title: 'Retry body',
      content: 'Inline preview',
      content_blocks: [],
      editor_state: null,
      content_storage_object_id: 'storage-retry',
      content_storage_status: 'remote',
      pg_backend: true,
      pg_record_type: 'doc',
      sync_status: 'synced',
      version: 3,
    };
    const prefetchFlightDeckDoc = vi.fn().mockResolvedValue(null);
    const store = createStore({
      documents: [remote],
      selectedDocType: 'document',
      selectedDocId: remote.record_id,
      prefetchFlightDeckDoc,
    });

    await expect(store.hydrateSelectedDocWithRetry(remote.record_id, { delays: [0, 0] })).resolves.toMatchObject({
      content_storage_status: 'remote',
    });

    expect(prefetchFlightDeckDoc).toHaveBeenCalledTimes(2);
    expect(prefetchFlightDeckDoc).toHaveBeenNthCalledWith(1, remote.record_id);
    expect(prefetchFlightDeckDoc).toHaveBeenNthCalledWith(2, remote.record_id, { force: true });
    expect(store.selectedDocument.content_storage_status).toBe('remote');
    expect(store.isSelectedDocDraftReadyForPersistence()).toBe(false);
    expect(await getDocumentById(remote.record_id)).toBeUndefined();
  });

  it('does not replace an active pasted draft when document hydration finishes late', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    let resolvePrefetch;
    const prefetchFlightDeckDoc = vi.fn(() => new Promise((resolve) => {
      resolvePrefetch = resolve;
    }));
    const store = createStore({
      documents: [{ record_id: 'doc-1', title: 'New doc', content: '', record_state: 'active' }],
      prefetchFlightDeckDoc,
      docEditorMode: 'preview',
      docEditorContent: '',
      docEditorBlocks: [],
    });

    store.openDoc('doc-1');
    store.docEditorMode = 'rich';
    store.docEditorContent = '# Pasted update';
    store.docEditorBlocks = [{ id: 'draft-block', raw: '# Pasted update' }];

    resolvePrefetch({
      record_id: 'doc-1',
      title: 'New doc',
      content: '',
      content_blocks: [],
      record_state: 'active',
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.docEditorMode).toBe('rich');
    expect(store.docEditorContent).toBe('# Pasted update');
    expect(store.docEditorBlocks).toEqual([{ id: 'draft-block', raw: '# Pasted update' }]);
  });

  it('clears previous document comments immediately when switching documents', () => {
    const store = createStore({
      documents: [
        { record_id: 'doc-1', parent_directory_id: 'dir-1' },
        { record_id: 'doc-2', parent_directory_id: 'dir-2' },
      ],
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      selectedDocCommentId: 'comment-1',
      docComments: [{
        record_id: 'comment-1',
        target_record_id: 'doc-1',
        target_record_family_hash: recordFamilyHash('document'),
        body: 'Previous doc comment',
        record_state: 'active',
      }],
      docCommentAudioDrafts: [{ draft_id: 'audio-1' }],
      docCommentReplyAudioDrafts: [{ draft_id: 'audio-2' }],
      stopDocCommentsLiveQuery: vi.fn(),
      clearDocCommentConnector: vi.fn(),
    });

    store.openDoc('doc-2');

    expect(store.docComments).toEqual([]);
    expect(store.selectedDocCommentId).toBeNull();
    expect(store.docCommentAudioDrafts).toEqual([]);
    expect(store.docCommentReplyAudioDrafts).toEqual([]);
    expect(store.stopDocCommentsLiveQuery).toHaveBeenCalled();
    expect(store.clearDocCommentConnector).toHaveBeenCalled();
    expect(store.loadDocComments).toHaveBeenCalledWith('doc-2', { allowBackfill: true, force: true });
  });

  it('retains a populated tree while the same document remounts and refreshes it', () => {
    const existing = [{
      record_id: 'reply-1',
      target_record_id: 'doc-1',
      parent_comment_id: 'root-1',
      record_state: 'active',
    }];
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: 'dir-1' }],
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      docComments: existing,
    });

    store.openDoc('doc-1');

    expect(store.docComments).toBe(existing);
    expect(store.stopDocCommentsLiveQuery).not.toHaveBeenCalled();
    expect(store.loadDocComments).toHaveBeenCalledWith('doc-1', { allowBackfill: true, force: true });
  });

  it('opens the doc comments drawer when routing directly to a comment', () => {
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: 'dir-1' }],
      docCommentsVisible: false,
    });

    store.openDoc('doc-1', { commentId: 'comment-1' });

    expect(store.docCommentsVisible).toBe(true);
    expect(store.docMobilePane).toBe('comments');
    expect(store.selectedDocCommentId).toBe('comment-1');
  });

  it('does not reopen comments when late hydration arrives after selecting Doc', () => {
    const store = createStore({
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      selectedDocCommentId: 'comment-1',
      docCommentsVisible: false,
      docMobilePane: 'document',
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      getEffectiveDocShares: vi.fn(() => []),
      destroyDocRichEditor: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
      scheduleStorageImageHydration: vi.fn(),
    });

    store.loadDocEditorFromSelection({
      record_id: 'doc-1',
      title: 'Hydrated',
      content: '# Stable body',
      content_blocks: [],
      record_state: 'active',
    });

    expect(store.docEditorContent).toBe('# Stable body');
    expect(store.docCommentsVisible).toBe(false);
    expect(store.docMobilePane).toBe('document');
  });

  it('always opens a document on the full-page docs section', () => {
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: 'dir-1' }],
      navSection: 'chat',
      docCommentsVisible: false,
    });

    store.openDoc('doc-1', {
      syncRoute: false,
      navigate: false,
      ensureSync: false,
      allowCommentBackfill: false,
      showComments: true,
    });

    expect(store.navSection).toBe('docs');
    expect(store.docCommentsVisible).toBe(true);
    expect(store.docMobilePane).toBe('comments');
    expect(store.syncRoute).not.toHaveBeenCalled();
    expect(store.ensureBackgroundSync).not.toHaveBeenCalled();
    expect(store.loadDocComments).toHaveBeenCalledWith('doc-1', { allowBackfill: false, force: true });
  });

  it('captures the caller route and returns through matching browser history', async () => {
    const back = vi.fn();
    vi.stubGlobal('window', {
      location: { pathname: '/flight-deck/chat', search: '?channelid=channel-1&threadid=thread-1' },
      history: { state: {}, length: 3, back },
    });
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: 'dir-1' }],
      navigateTo: vi.fn(),
    });

    store.openDoc('doc-1');
    window.history.state.docDetailOriginRoute = store.docDetailOriginRoute;
    await store.returnFromDoc();

    expect(store.docDetailOriginRoute).toBe('');
    expect(back).toHaveBeenCalledTimes(1);
    expect(store.navigateTo).not.toHaveBeenCalled();
  });

  it('checkpoints the effective thread route before opening a document', () => {
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { pathname: '/flight-deck/chat', search: '?channelid=channel-1' },
      history: { state: { section: 'chat' }, replaceState },
    });
    const store = createStore({
      navSection: 'chat',
      activeThreadId: 'thread-1',
      documents: [{ record_id: 'doc-1', parent_directory_id: null }],
      buildRouteUrl: vi.fn(() => '/flight-deck/chat?channelid=channel-1&threadid=thread-1'),
    });

    store.openDoc('doc-1');

    expect(store.docDetailOriginRoute).toContain('threadid=thread-1');
    expect(replaceState).toHaveBeenCalledWith(
      { section: 'chat' },
      '',
      '/flight-deck/chat?channelid=channel-1&threadid=thread-1',
    );
  });

  it('returns a direct document link to the docs fallback', async () => {
    vi.stubGlobal('window', {
      history: { state: { section: 'docs' }, length: 2, back: vi.fn() },
    });
    const store = createStore({
      documents: [{ record_id: 'doc-1', parent_directory_id: null }],
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      docDetailOriginRoute: '',
      navigateTo: vi.fn(),
    });

    await store.returnFromDoc();

    expect(window.history.back).not.toHaveBeenCalled();
    expect(store.navigateTo).toHaveBeenCalledWith('docs', { syncRoute: false });
    expect(store.syncRoute).toHaveBeenCalledWith(true);
  });

  it('opens an inline anchored composer instead of the legacy modal', () => {
    const store = createStore({
      selectedDocId: 'doc-1',
      docCommentsVisible: false,
      selectedDocCommentId: 'comment-1',
      showDocCommentModal: false,
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    store.openDocCommentModal({ id: 'block-1-3', start_line: 3 });

    expect(store.docCommentsVisible).toBe(true);
    expect(store.docCommentAnchorLine).toBe(3);
    expect(store.docCommentAnchorBlockId).toBe('block-1-3');
    expect(store.selectedDocCommentId).toBeNull();
    expect(store.showDocCommentModal).toBe(false);
  });

  it('uses the selected read-mode block when the drawer plus starts a comment', () => {
    const blocks = [
      { id: 'block-1-1', start_line: 1, raw: 'First' },
      { id: 'block-1-4', start_line: 4, raw: 'Second' },
    ];
    const store = createStore({
      selectedDocId: 'doc-1',
      docEditorMode: 'preview',
      docEditorBlocks: blocks,
      docSelectedBlockId: null,
      scheduleDocCommentConnectorUpdate: vi.fn(),
      syncRoute: vi.fn(),
      clearDocCommentConnector: vi.fn(),
    });

    store.selectDocBlockForComment(blocks[1], 1);
    store.startDocCommentPlacement();

    expect(store.docCommentsVisible).toBe(true);
    expect(store.docSelectedBlockId).toBe('block-1-4');
    expect(store.docCommentAnchorLine).toBe(4);
    expect(store.docCommentAnchorBlockId).toBe('block-1-4');
    expect(store.selectedDocCommentId).toBeNull();
  });

  it('uses the active edit-mode block when the drawer plus starts a comment', () => {
    const blocks = [
      { id: 'block-1-1', start_line: 1, raw: 'First' },
      { id: 'block-1-6', start_line: 6, raw: 'Editing' },
    ];
    const store = createStore({
      selectedDocId: 'doc-1',
      docEditorMode: 'block',
      docEditorBlocks: blocks,
      docEditingBlockIndex: 1,
      docSelectedBlockId: null,
      scheduleDocCommentConnectorUpdate: vi.fn(),
      syncRoute: vi.fn(),
      clearDocCommentConnector: vi.fn(),
    });

    store.startDocCommentPlacement();

    expect(store.docSelectedBlockId).toBe('block-1-6');
    expect(store.docCommentAnchorLine).toBe(6);
    expect(store.docCommentAnchorBlockId).toBe('block-1-6');
  });

  it('keeps rich edit state intact while comments open, select, and close', () => {
    const editorAdapter = { marker: 'mounted-rich-editor' };
    const editorState = { selection: { anchor: 17, head: 24 }, scrollTop: 318 };
    const leaseState = { lease: { lease_token: 'lease-1' }, acquireState: 'held' };
    const store = createStore({
      docEditorMode: 'rich',
      docEditorContent: 'Unsaved editor content',
      docEditorProseMirrorState: editorState,
      docRichEditorAdapter: editorAdapter,
      selectedDocCheckoutSessionState: leaseState,
      docCommentsVisible: false,
      docMobilePane: 'document',
      docComments: [{
        record_id: 'root-1',
        parent_comment_id: null,
        record_state: 'active',
      }],
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    store.toggleDocCommentsVisible();
    store.selectDocCommentThread('root-1');
    store.closeDocCommentThread();
    store.toggleDocCommentsVisible();

    expect(store.docCommentsVisible).toBe(false);
    expect(store.docMobilePane).toBe('document');
    expect(store.docEditorMode).toBe('rich');
    expect(store.docEditorContent).toBe('Unsaved editor content');
    expect(store.docEditorProseMirrorState).toBe(editorState);
    expect(store.docRichEditorAdapter).toBe(editorAdapter);
    expect(store.selectedDocCheckoutSessionState).toBe(leaseState);
  });

  it('opens a general comment composer in rich edit mode without reusing a stale block anchor', () => {
    const editorState = { selection: { anchor: 9, head: 9 } };
    const store = createStore({
      selectedDocId: 'doc-1',
      docEditorMode: 'rich',
      docEditorContent: 'Unsaved rich content',
      docEditorProseMirrorState: editorState,
      docEditorBlocks: [{ id: 'block-1-4', start_line: 4, raw: 'Earlier block' }],
      docSelectedBlockId: 'block-1-4',
      docCommentsVisible: false,
      showDocCommentModal: false,
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    store.startDocCommentPlacement();

    expect(store.docCommentsVisible).toBe(true);
    expect(store.docMobilePane).toBe('comments');
    expect(store.showDocCommentModal).toBe(true);
    expect(store.docCommentAnchorBlockId).toBeNull();
    expect(store.docCommentAnchorLine).toBeNull();
    expect(store.docEditorMode).toBe('rich');
    expect(store.docEditorContent).toBe('Unsaved rich content');
    expect(store.docEditorProseMirrorState).toBe(editorState);
    expect(store.getPendingDocCommentAnchorLabel()).toBe('New general comment');
  });

  it('captures a rich-editor selection without changing mode, editor identity, content, or selection', () => {
    const schema = new Schema({
      nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'text*', group: 'block' },
        text: { group: 'inline' },
      },
    });
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, schema.text('Select this text')),
    ]);
    const selection = { from: 1, to: 7 };
    const editor = { state: { doc, selection } };
    const adapter = { editor, marker: 'same-editor' };
    const store = createStore({
      selectedDocId: 'doc-1',
      docEditorMode: 'rich',
      docEditorContent: 'Unsaved rich content',
      docEditorProseMirrorState: { marker: 'unsaved-state' },
      docRichEditorAdapter: adapter,
      docCommentsVisible: false,
      showDocCommentModal: false,
      scheduleDocCommentConnectorUpdate: vi.fn(),
      clearDocCommentConnector: vi.fn(),
    });

    store.startDocCommentPlacement();

    expect(store.docCommentsVisible).toBe(true);
    expect(store.showDocCommentModal).toBe(false);
    expect(store.docCommentAnchorQuote).toBe('Select');
    expect(store.docCommentAnchorLine).toBe(1);
    expect(store.docCommentAnchorStartOffset).toBe(1);
    expect(store.docCommentAnchorEndOffset).toBe(7);
    expect(store.docRichEditorAdapter).toBe(adapter);
    expect(store.docRichEditorAdapter.editor.state.selection).toBe(selection);
    expect(store.docEditorMode).toBe('rich');
    expect(store.docEditorContent).toBe('Unsaved rich content');
  });

  it('labels unanchored document threads as general comments', () => {
    const store = createStore();

    expect(store.getDocCommentAnchorLabel({ anchor_block_id: null, anchor_line_number: null })).toBe('General');
    expect(store.getDocCommentAnchorLabel({ anchor_line_number: 8 })).toBe('Line 8');
    expect(store.getDocCommentAnchorLabel({ anchor_line_number: 8, anchor_end_line_number: 10 })).toBe('Lines 8–10');
  });

  it('lists root comments and replies separately for the drawer', () => {
    const store = createStore({
      docComments: [
        { record_id: 'reply-1', parent_comment_id: 'root-1', record_state: 'active', updated_at: '2026-01-01T00:02:00Z' },
        { record_id: 'root-2', parent_comment_id: null, record_state: 'deleted', updated_at: '2026-01-01T00:03:00Z' },
        { record_id: 'root-1', parent_comment_id: null, record_state: 'active', updated_at: '2026-01-01T00:01:00Z' },
      ],
    });

    expect(store.getRootDocComments().map((comment) => comment.record_id)).toEqual(['root-1']);
    expect(store.getDocCommentReplies('root-1').map((comment) => comment.record_id)).toEqual(['reply-1']);
  });

  it('renders the authoritative root, sibling replies, and nested agent reply as one inline conversation', () => {
    const rootId = '5f147de0-482b-4088-96d8-1ac0b1d5cb2a';
    const firstReplyId = '90d5da56-5e79-4ef2-9117-59026d4be5e0';
    const followUpId = '47c0b44a-2ad9-4cad-8947-a53cfcca63d7';
    const nestedReplyId = 'cc9854b8-ccbf-4347-96b8-2e477d38be9a';
    const store = createStore({
      docComments: [
        { record_id: nestedReplyId, parent_comment_id: followUpId, record_state: 'active', updated_at: '2026-08-05T00:04:00Z' },
        { record_id: rootId, parent_comment_id: null, record_state: 'active', updated_at: '2026-08-05T00:01:00Z' },
        { record_id: followUpId, parent_comment_id: rootId, record_state: 'active', updated_at: '2026-08-05T00:03:00Z' },
        { record_id: firstReplyId, parent_comment_id: rootId, record_state: 'active', updated_at: '2026-08-05T00:02:00Z' },
      ],
    });

    expect(store.getDocCommentReplies(rootId).map((comment) => comment.record_id)).toEqual([
      firstReplyId,
      followUpId,
      nestedReplyId,
    ]);
    expect(store.getDocCommentReplyDepth(firstReplyId, rootId)).toBe(1);
    expect(store.getDocCommentReplyDepth(followUpId, rootId)).toBe(1);
    expect(store.getDocCommentReplyDepth(nestedReplyId, rootId)).toBe(2);
  });

  it('counts block comments from root threads without double-counting replies', () => {
    const store = createStore({
      docEditorBlocks: [{ id: 'block-1', start_line: 1 }],
      docComments: [
        {
          record_id: 'root-1',
          parent_comment_id: null,
          anchor_block_id: 'block-1',
          anchor_line_number: 1,
          record_state: 'active',
          comment_status: 'open',
          updated_at: '2026-01-01T00:01:00Z',
        },
        {
          record_id: 'reply-1',
          parent_comment_id: 'root-1',
          anchor_block_id: 'block-1',
          anchor_line_number: 1,
          record_state: 'active',
          comment_status: 'open',
          updated_at: '2026-01-01T00:02:00Z',
        },
      ],
    });

    expect(store.getDocCommentsForBlock(store.docEditorBlocks[0]).map((comment) => comment.record_id)).toEqual(['root-1']);
    expect(store.getDocBlockCommentCount(store.docEditorBlocks[0])).toBe(2);
  });

  it('orders root comment threads by document block position before timestamp', () => {
    const store = createStore({
      docEditorBlocks: [
        { id: 'block-1', start_line: 1 },
        { id: 'block-2', start_line: 8 },
        { id: 'block-3', start_line: 14 },
      ],
      docComments: [
        {
          record_id: 'late-block-1',
          parent_comment_id: null,
          anchor_block_id: 'block-1',
          anchor_line_number: 1,
          record_state: 'active',
          created_at: '2026-01-01T00:04:00Z',
          updated_at: '2026-01-01T00:04:00Z',
        },
        {
          record_id: 'early-block-3',
          parent_comment_id: null,
          anchor_block_id: 'block-3',
          anchor_line_number: 14,
          record_state: 'active',
          created_at: '2026-01-01T00:01:00Z',
          updated_at: '2026-01-01T00:01:00Z',
        },
        {
          record_id: 'line-fallback-block-2',
          parent_comment_id: null,
          anchor_block_id: null,
          anchor_line_number: 8,
          record_state: 'active',
          created_at: '2026-01-01T00:03:00Z',
          updated_at: '2026-01-01T00:03:00Z',
        },
      ],
    });

    expect(store.getRootDocComments().map((comment) => comment.record_id)).toEqual([
      'late-block-1',
      'line-fallback-block-2',
      'early-block-3',
    ]);
  });
});

describe('docsManagerMixin checkout orchestration', () => {
  const documentFamilyHash = recordFamilyHash('document');

  beforeEach(() => {
    acquireRecordCheckoutMock.mockReset();
    releaseRecordCheckoutMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('releases the previous document checkout when switching records', () => {
    const previousRecord = { record_id: 'doc-a', parent_directory_id: 'dir-a', sync_status: 'synced' };
    const nextRecord = { record_id: 'doc-b', parent_directory_id: 'dir-b', sync_status: 'synced' };
    const store = createStore({
      documents: [previousRecord, nextRecord],
      selectedDocType: 'document',
      selectedDocId: 'doc-a',
      releaseLockManagedCheckout: vi.fn(async () => true),
    });

    store.openDoc('doc-b');

    expect(store.releaseLockManagedCheckout).toHaveBeenCalledWith(
      previousRecord,
      documentFamilyHash,
      { reportError: false },
    );
    expect(store.selectedDocId).toBe('doc-b');
    expect(store.currentFolderId).toBe('dir-b');
  });

  it('releases the previous PG document lease when switching records', () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    releaseTowerPgEditLeaseMock.mockResolvedValueOnce({ released: true });
    const previousRecord = { record_id: 'doc-a', parent_directory_id: 'dir-a', pg_backend: true, sync_status: 'synced' };
    const nextRecord = { record_id: 'doc-b', parent_directory_id: 'dir-b', pg_backend: true, sync_status: 'synced' };
    const store = createStore({
      documents: [previousRecord, nextRecord],
      selectedDocType: 'document',
      selectedDocId: 'doc-a',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
        pgBackendMode: true,
      },
      pgEditLeaseSessions: {
        'document:doc-a': { lease: { id: 'lease-doc-a', lease_token: 'token-doc-a' } },
      },
      releaseLockManagedCheckout: vi.fn(async () => true),
    });

    store.openDoc('doc-b');

    expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledWith('workspace-1', 'lease-doc-a', {
      lease_token: 'token-doc-a',
    }, { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(store.releaseLockManagedCheckout).not.toHaveBeenCalled();
    expect(store.selectedDocId).toBe('doc-b');
    expect(store.currentFolderId).toBe('dir-b');
  });

  it('persists a recovery draft and waits for an in-flight PG save before releasing on close', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    releaseTowerPgEditLeaseMock.mockResolvedValueOnce({ released: true });
    let finishSave;
    const pendingSave = new Promise((resolve) => { finishSave = resolve; });
    const record = { record_id: 'doc-leaving', pg_backend: true, sync_status: 'synced' };
    const persistSelectedDocDraft = vi.fn(async () => ({ document_id: record.record_id }));
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditDraftDirty: true,
      persistSelectedDocDraft,
      pgDocSavePromises: { [record.record_id]: pendingSave },
      currentWorkspace: {
        workspaceId: 'workspace-1',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      pgEditLeaseSessions: {
        [`document:${record.record_id}`]: { lease: { id: 'lease-leaving', lease_token: 'token-leaving' } },
      },
    });

    store.closeDocEditor({ syncRoute: false });
    await vi.waitFor(() => expect(persistSelectedDocDraft).toHaveBeenCalledWith({ immediate: true }));
    expect(store.selectedDocId).toBeNull();
    expect(releaseTowerPgEditLeaseMock).not.toHaveBeenCalled();

    delete store.pgDocSavePromises[record.record_id];
    finishSave(record);
    await vi.waitFor(() => expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledTimes(1));
  });

  it('releases on hidden lifecycle after checkpointing the draft and stops editing', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    releaseTowerPgEditLeaseMock.mockResolvedValueOnce({ released: true });
    const record = { record_id: 'doc-hidden', pg_backend: true, sync_status: 'synced' };
    const adapter = { setEditable: vi.fn() };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditDraftDirty: true,
      docRichEditorAdapter: adapter,
      persistSelectedDocDraft: vi.fn(async () => ({ document_id: record.record_id })),
      currentWorkspace: {
        workspaceId: 'workspace-1',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      pgEditLeaseSessions: {
        [`document:${record.record_id}`]: { lease: { id: 'lease-hidden', lease_token: 'token-hidden' } },
      },
      pgEditLeaseRenewalTimers: { [`document:${record.record_id}`]: 99 },
    });

    expect(store.handleDocEditLeaseLifecycleExit()).toBe(true);

    await vi.waitFor(() => expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledTimes(1));
    expect(store.persistSelectedDocDraft).toHaveBeenCalledWith({ immediate: true });
    expect(store.pgEditLeaseRenewalTimers[`document:${record.record_id}`]).toBeUndefined();
    expect(store.docEditAccessState).toBe('ready');
    expect(adapter.setEditable).toHaveBeenCalledWith(false);
  });

  it('does not release a held checkout while a local write is still pending', async () => {
    const store = createStore();
    store.setLockManagedCheckoutSession('doc-a', documentFamilyHash, {
      acquireState: 'held',
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const released = await store.releaseLockManagedCheckout(
      { record_id: 'doc-a', sync_status: 'pending' },
      documentFamilyHash,
    );

    expect(released).toBe(false);
    expect(releaseRecordCheckoutMock).not.toHaveBeenCalled();
    expect(store.getLockManagedCheckoutSession('doc-a', documentFamilyHash)?.checkout?.checkout_id).toBe('checkout-1');
  });

  it('reuses the same idempotency key across acquire retries for the same edit intent', async () => {
    vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('edit-session-1');
    const conflict = new Error('conflict');
    conflict.classification = 'checkout_conflict';
    acquireRecordCheckoutMock
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({
        checkout: {
          state: 'checked_out',
          checkout_id: 'checkout-2',
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      });

    const store = createStore();
    const record = { record_id: 'doc-a', sync_status: 'synced', version: 1 };

    await expect(
      store.ensureLockManagedCheckout(record, documentFamilyHash, { intent: 'edit', reportError: false }),
    ).rejects.toMatchObject({ classification: 'checkout_conflict' });

    const checkout = await store.ensureLockManagedCheckout(record, documentFamilyHash, {
      intent: 'edit',
      reportError: false,
    });

    expect(checkout?.checkout_id).toBe('checkout-2');
    expect(acquireRecordCheckoutMock).toHaveBeenCalledTimes(2);
    expect(acquireRecordCheckoutMock.mock.calls[0][0].idempotencyKey).toBe('edit-session-1');
    expect(acquireRecordCheckoutMock.mock.calls[1][0].idempotencyKey).toBe('edit-session-1');
  });

  it('acquires checkout before entering document edit mode', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-doc-edit-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const record = { record_id: 'doc-a', sync_status: 'synced', version: 1 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-a',
      setDocEditorMode: vi.fn(),
    });

    const entered = await store.enterSelectedDocEditMode('block');

    expect(entered).toBe(true);
    expect(acquireRecordCheckoutMock).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'doc-a',
      recordFamilyHash: documentFamilyHash,
    }));
    expect(store.setDocEditorMode).toHaveBeenCalledWith('block');
  });

  it('uses the rich Tiptap editor as the default document edit mode', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-doc-rich-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const record = { record_id: 'doc-rich', sync_status: 'synced', version: 1 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-rich',
      setDocEditorMode: vi.fn(),
    });

    const entered = await store.enterSelectedDocEditMode();

    expect(entered).toBe(true);
    expect(store.setDocEditorMode).toHaveBeenCalledWith('rich');
  });

  it('acquires a PG edit lease before entering synced PG document edit mode', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue('doc-renew-timer');
    acquireTowerPgEditLeaseMock.mockResolvedValueOnce({
      lease: { id: 'lease-doc-1', lease_token: 'doc-token-1' },
    });

    const record = { record_id: 'doc-pg', pg_backend: true, sync_status: 'synced', version: 1 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-pg',
      pgEditLeaseSessions: {},
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
        pgBackendMode: true,
      },
      setDocEditorMode: vi.fn(),
    });

    const entered = await store.enterSelectedDocEditMode('block');

    expect(entered).toBe(true);
    expect(acquireTowerPgEditLeaseMock).toHaveBeenCalledWith('workspace-1', expect.objectContaining({
      entity_type: 'document',
      entity_id: 'doc-pg',
    }), { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(acquireRecordCheckoutMock).not.toHaveBeenCalled();
    expect(store.pgEditLeaseSessions['document:doc-pg'].lease.lease_token).toBe('doc-token-1');
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(store.setDocEditorMode).toHaveBeenCalledWith('block');
  });

  it('opens an unset document in View while lease inspection stays non-blocking', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    let resolveInspection;
    getTowerPgEditLeaseMock.mockReturnValueOnce(new Promise((resolve) => { resolveInspection = resolve; }));
    const record = {
      record_id: 'doc-ready',
      pg_backend: true,
      sync_status: 'synced',
      version: 4,
      content: 'Authoritative body',
      content_blocks: [],
    };
    const store = createStore({
      documents: [record],
      docEditorRichFeatureEnabled: true,
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      prefetchFlightDeckDoc: vi.fn(() => new Promise(() => {})),
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
    });

    store.openDoc(record.record_id);

    expect(store.docEditorMode).toBe('preview');
    expect(store.docEditorContent).toBe('Authoritative body');
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
    expect(store.docEditLeaseInfo).toBeNull();

    resolveInspection({ lease: { id: 'lease-other', holder_actor_npub: 'npub1other' } });
    await vi.waitFor(() => expect(store.docEditLeaseInfo?.id).toBe('lease-other'));
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
  });

  it.each(['view', 'edit'])('uses explicit %s preference through the permission gate on reopening', async mode => {
    const record = { record_id: 'preferred-doc', content: 'Saved body', content_blocks: [] };
    const enter = vi.fn(async () => false); // permission denied: remain in View
    const store = createStore({ documents: [record], documentOpeningMode: mode,
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      enterSelectedDocEditMode: enter });
    store.openDoc(record.record_id);
    await store.docDraftRestorePromise;
    await Promise.resolve();
    expect(enter).toHaveBeenCalledTimes(mode === 'edit' ? 1 : 0);
    expect(store.docEditorMode).toBe('preview');
    store.docEditorMode = 'rich'; // incidental manual mode is not a preference
    store.openDoc(record.record_id);
    await store.docDraftRestorePromise;
    await Promise.resolve();
    expect(enter).toHaveBeenCalledTimes(mode === 'edit' ? 2 : 0);
    expect(store.docEditorMode).toBe('preview');
  });

  it('preserves explicit creation/edit intent while the preference is View', async () => {
    const record = { record_id: 'new-doc', content: '', content_blocks: [] };
    const enter = vi.fn(async () => true);
    const store = createStore({ documents: [record], documentOpeningMode: 'view',
      loadDocEditorFromSelection: docsManagerMixin.loadDocEditorFromSelection,
      enterSelectedDocEditMode: enter });
    store.openDoc(record.record_id, { edit: true });
    await store.docDraftRestorePromise;
    await Promise.resolve();
    expect(enter).toHaveBeenCalledOnce();
    expect(store.documentOpeningMode).toBe('view');
  });

  it('keeps acquisition typing ephemeral, deduplicates intent races, and continues without remounting after success', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue('renew-doc-delayed');
    let resolveAcquire;
    acquireTowerPgEditLeaseMock.mockReturnValueOnce(new Promise((resolve) => { resolveAcquire = resolve; }));
    const record = {
      record_id: 'doc-delayed',
      pg_backend: true,
      sync_status: 'synced',
      version: 7,
      content: 'Base',
    };
    const adapter = {
      setEditable: vi.fn(),
      getContentModel: vi.fn(() => ({ content: 'BaseABC' })),
    };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditorMode: 'rich',
      docEditAccessGeneration: 3,
      docEditBaseRecordId: record.record_id,
      docEditBaseRowVersion: 7,
      docRichEditorAdapter: adapter,
      scheduleDocAutosave: vi.fn(),
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
    });

    const first = store.beginSelectedDocLeaseAcquisition();
    const second = store.beginSelectedDocLeaseAcquisition();
    store.docEditorContent = 'BaseABC';
    store.handleDocRichEditorUpdate();
    await Promise.resolve();

    expect(store.docEditAccessState).toBe('acquiring');
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditorContent).toBe('BaseABC');
    await vi.waitFor(() => expect(acquireTowerPgEditLeaseMock).toHaveBeenCalledTimes(1));
    expect(store.scheduleDocAutosave).not.toHaveBeenCalled();

    resolveAcquire({ lease: { id: 'lease-delayed', lease_token: 'token-delayed' } });
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

    expect(store.docEditAccessState).toBe('editing');
    expect(store.docEditorContent).toBe('BaseABC');
    expect(store.docRichEditorAdapter).toBe(adapter);
    expect(adapter.setEditable).toHaveBeenLastCalledWith(true);
    expect(store.scheduleDocAutosave).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
  });

  it('preserves an acquisition draft when Tower denies the lease', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const denial = Object.assign(new Error('edit lease is held'), {
      status: 409,
      holder_actor_npub: 'npub1holder',
      expires_at: '2026-08-25T13:00:00.000Z',
    });
    acquireTowerPgEditLeaseMock.mockRejectedValueOnce(denial);
    const record = { record_id: 'doc-denied', pg_backend: true, sync_status: 'synced', version: 2, content: 'Base' };
    const adapter = { setEditable: vi.fn(), getContentModel: () => ({ content: 'Base draft' }) };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditorMode: 'rich',
      docEditorContent: 'Base draft',
      docEditDraftDirty: true,
      docEditBaseRecordId: record.record_id,
      docEditBaseRowVersion: 2,
      docRichEditorAdapter: adapter,
      scheduleDocAutosave: vi.fn(),
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
    });

    await expect(store.beginSelectedDocLeaseAcquisition()).resolves.toBe(false);

    expect(store.docEditAccessState).toBe('blocked');
    expect(store.docEditorContent).toBe('Base draft');
    expect(store.docEditLeaseInfo).toMatchObject({ holder_actor_npub: 'npub1holder' });
    expect(adapter.setEditable).toHaveBeenLastCalledWith(false);
    expect(store.scheduleDocAutosave).not.toHaveBeenCalled();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('releases a delayed lease that resolves after document navigation without touching the next document', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    releaseTowerPgEditLeaseMock.mockResolvedValueOnce({ released: true });
    let resolveAcquire;
    acquireTowerPgEditLeaseMock.mockReturnValueOnce(new Promise((resolve) => { resolveAcquire = resolve; }));
    const firstRecord = { record_id: 'doc-first', pg_backend: true, sync_status: 'synced', version: 1 };
    const secondRecord = { record_id: 'doc-second', pg_backend: true, sync_status: 'synced', version: 9 };
    const store = createStore({
      documents: [firstRecord, secondRecord],
      selectedDocType: 'document',
      selectedDocId: firstRecord.record_id,
      docEditorMode: 'rich',
      docEditAccessGeneration: 1,
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
    });

    const acquiring = store.beginSelectedDocLeaseAcquisition();
    store.selectedDocId = secondRecord.record_id;
    store.docEditAccessGeneration += 1;
    store.docEditAccessState = 'ready';
    resolveAcquire({ lease: { id: 'lease-first', lease_token: 'token-first' } });

    await expect(acquiring).resolves.toBe(false);
    expect(store.selectedDocId).toBe(secondRecord.record_id);
    expect(store.docEditAccessState).toBe('ready');
    expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledWith('workspace-1', 'lease-first', {
      lease_token: 'token-first',
    }, { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(store.pgEditLeaseRenewalTimers?.['document:doc-first']).toBeUndefined();
  });

  it('allows delegated workspace-key checkout attempts when local creator differs', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-delegated-owner-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const store = createStore({
      session: { npub: 'npub1owneruser' },
      currentWorkspace: { creatorNpub: 'npub1workspaceservice' },
      buildLockManagedCheckoutIdentityContext: vi.fn(() => ({
        workspaceServiceNpub: 'npub1workspaceservice',
        userNpub: 'npub1owneruser',
        workspaceUserKeyNpub: 'npub1workspacekey',
        signerNpub: 'npub1workspacekey',
      })),
    });

    const checkout = await store.ensureLockManagedCheckout(
      { record_id: 'doc-a', sync_status: 'synced', version: 1 },
      documentFamilyHash,
      { reportError: false },
    );

    expect(checkout?.checkout_id).toBe('checkout-delegated-owner-1');
    expect(acquireRecordCheckoutMock).toHaveBeenCalledTimes(1);
    expect(acquireRecordCheckoutMock).toHaveBeenCalledWith(expect.objectContaining({
      identityContext: expect.objectContaining({
        userNpub: 'npub1owneruser',
        workspaceUserKeyNpub: 'npub1workspacekey',
      }),
    }));
  });

  it('maps Tower non-owner checkout_required rejections after acquire attempt', async () => {
    const forbidden = new Error('not owner');
    forbidden.classification = 'edit_policy_forbidden';
    acquireRecordCheckoutMock.mockRejectedValueOnce(forbidden);
    const store = createStore({
      session: { npub: 'npub1collaborator' },
      currentWorkspace: { creatorNpub: 'npub1workspaceservice' },
      buildLockManagedCheckoutIdentityContext: vi.fn(() => ({
        workspaceServiceNpub: 'npub1workspace',
        userNpub: 'npub1collaborator',
        workspaceUserKeyNpub: 'npub1workspacekey',
        signerNpub: 'npub1workspacekey',
      })),
    });

    await expect(store.ensureLockManagedCheckout(
      { record_id: 'doc-a', sync_status: 'synced', version: 1 },
      documentFamilyHash,
      { reportError: false },
    )).rejects.toMatchObject({ classification: 'edit_policy_forbidden' });

    expect(acquireRecordCheckoutMock).toHaveBeenCalledTimes(1);
    expect(store.getLockManagedCheckoutSession('doc-a', documentFamilyHash)).toMatchObject({
      acquireState: 'blocked',
      classification: 'edit_policy_forbidden',
    });
  });

  it('blocks missing checkout identity before acquire', async () => {
    const missingIdentity = new Error('missing workspace key');
    missingIdentity.classification = 'workspace_key_missing';
    const store = createStore({
      session: null,
      currentWorkspace: { creatorNpub: 'npub1owner' },
      buildLockManagedCheckoutIdentityContext: vi.fn(() => {
        throw missingIdentity;
      }),
    });

    await expect(store.ensureLockManagedCheckout(
      { record_id: 'doc-a', sync_status: 'synced', version: 1 },
      documentFamilyHash,
      { reportError: false },
    )).rejects.toMatchObject({ classification: 'workspace_key_missing' });

    expect(acquireRecordCheckoutMock).not.toHaveBeenCalled();
    expect(store.getLockManagedCheckoutSession('doc-a', documentFamilyHash)).toMatchObject({
      acquireState: 'blocked',
      classification: 'workspace_key_missing',
    });
  });

  it('maps blocked checkout errors to deterministic UI state', async () => {
    const conflict = new Error('record checked out');
    conflict.classification = 'record_checked_out';
    conflict.response = {
      checkout: {
        state: 'checked_out',
        checked_out_by_user_npub: 'npub1other',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    acquireRecordCheckoutMock.mockRejectedValueOnce(conflict);

    const store = createStore();

    await expect(store.ensureLockManagedCheckout(
      { record_id: 'doc-a', sync_status: 'synced', version: 1 },
      documentFamilyHash,
      { reportError: false },
    )).rejects.toMatchObject({ classification: 'record_checked_out' });

    expect(store.getLockManagedCheckoutSession('doc-a', documentFamilyHash)).toMatchObject({
      acquireState: 'blocked',
      classification: 'record_checked_out',
      message: expect.stringContaining('Checked out by npub1other'),
    });
  });

  it('routes directory mutations through checkout_required acquire', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-dir-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const store = createStore();
    const checkout = await store.ensureLockManagedCheckout(
      { record_id: 'dir-a', sync_status: 'synced', version: 1 },
      recordFamilyHash('directory'),
      { reportError: false },
    );

    expect(checkout?.checkout_id).toBe('checkout-dir-1');
    expect(acquireRecordCheckoutMock).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'dir-a',
      recordFamilyHash: recordFamilyHash('directory'),
    }));
  });

  it('can opt task edits into checkout_required through policy config', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-task-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const store = createStore({
      recordCheckoutPolicyConfig: { familySuffixes: { task: 'checkout_required' } },
    });
    const envelope = {
      record_id: 'task-a',
      record_family_hash: recordFamilyHash('task'),
      version: 2,
    };

    const managedEnvelope = await store.attachCheckoutRequiredCheckoutToEnvelope(
      { record_id: 'task-a', sync_status: 'synced', version: 1 },
      envelope,
      { reportError: false },
    );

    expect(managedEnvelope.checkout).toEqual({
      checkout_id: 'checkout-task-1',
      consume_on_success: true,
    });
    expect(acquireRecordCheckoutMock).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'task-a',
      recordFamilyHash: recordFamilyHash('task'),
    }));
  });

  it('can opt one task edit envelope into checkout_required without changing store defaults', async () => {
    acquireRecordCheckoutMock.mockResolvedValueOnce({
      checkout: {
        state: 'checked_out',
        checkout_id: 'checkout-task-local-1',
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });

    const store = createStore();
    const envelope = {
      record_id: 'task-local',
      record_family_hash: recordFamilyHash('task'),
      version: 2,
    };

    expect(store.isCheckoutRequiredRecordFamily(recordFamilyHash('task'))).toBe(false);

    const managedEnvelope = await store.attachCheckoutRequiredCheckoutToEnvelope(
      { record_id: 'task-local', sync_status: 'synced', version: 1 },
      envelope,
      {
        reportError: false,
        checkoutPolicyConfig: { familySuffixes: { task: 'checkout_required' } },
      },
    );

    expect(managedEnvelope.checkout).toEqual({
      checkout_id: 'checkout-task-local-1',
      consume_on_success: true,
    });
    expect(store.isCheckoutRequiredRecordFamily(recordFamilyHash('task'))).toBe(false);
  });

  it('saveAndExitSelectedDocEditMode saves, returns to the stable rich surface, and force-releases checkout', async () => {
    const record = { record_id: 'doc-a', sync_status: 'pending', version: 2 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-a',
      docEditorMode: 'block',
      docEditingBlockIndex: 1,
      commitDocBlockEdit: vi.fn(),
      saveSelectedDocItem: vi.fn(async () => record),
      persistSelectedDocDraft: vi.fn(async () => ({})),
      setDocEditorMode: vi.fn(),
      releaseLockManagedCheckout: vi.fn(async () => true),
    });

    const saved = await store.saveAndExitSelectedDocEditMode();

    expect(saved).toBe(true);
    expect(store.commitDocBlockEdit).toHaveBeenCalledTimes(1);
    expect(store.saveSelectedDocItem).toHaveBeenCalledWith({ autosave: false });
    expect(store.persistSelectedDocDraft).toHaveBeenCalledWith({ immediate: true });
    expect(store.setDocEditorMode).toHaveBeenCalledWith('rich');
    expect(store.releaseLockManagedCheckout).toHaveBeenCalledWith(
      record,
      documentFamilyHash,
      { reportError: false, force: true },
    );
  });

  it('keeps the document editor open while a pasted image is still uploading', async () => {
    const record = { record_id: 'doc-uploading', sync_status: 'synced', version: 1 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-uploading',
      docEditorMode: 'rich',
      docRichImageUploadCount: 1,
      saveSelectedDocItem: vi.fn(),
      persistSelectedDocDraft: vi.fn(async () => ({})),
      setDocEditorMode: vi.fn(),
      releaseLockManagedCheckout: vi.fn(),
    });

    const saved = await store.saveAndExitSelectedDocEditMode();

    expect(saved).toBe(false);
    expect(store.error).toBe('Wait for pasted images to finish uploading before saving this document.');
    expect(store.docAutosaveState).toBe('pending');
    expect(store.saveSelectedDocItem).not.toHaveBeenCalled();
    expect(store.setDocEditorMode).not.toHaveBeenCalled();
    expect(store.releaseLockManagedCheckout).not.toHaveBeenCalled();
  });

  it('keeps the document editor and checkout when the save is not confirmed', async () => {
    const record = { record_id: 'doc-unsaved', sync_status: 'synced', version: 1 };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-unsaved',
      docEditorMode: 'rich',
      saveSelectedDocItem: vi.fn(async () => null),
      persistSelectedDocDraft: vi.fn(async () => ({})),
      setDocEditorMode: vi.fn(),
      releaseLockManagedCheckout: vi.fn(),
    });

    const saved = await store.saveAndExitSelectedDocEditMode();

    expect(saved).toBe(false);
    expect(store.setDocEditorMode).not.toHaveBeenCalled();
    expect(store.releaseLockManagedCheckout).not.toHaveBeenCalled();
  });

  it('checkpoints the visible draft again when save throws before transport', async () => {
    const record = { record_id: 'doc-rejected', sync_status: 'synced', version: 1 };
    const failure = Object.assign(new Error('serialization rejected'), { code: 'serialization_failed' });
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: 'doc-rejected',
      docEditorMode: 'rich',
      saveSelectedDocItem: vi.fn(async () => { throw failure; }),
      persistSelectedDocDraft: vi.fn(async () => ({})),
      setDocEditorMode: vi.fn(),
      releaseLockManagedCheckout: vi.fn(),
    });

    await expect(store.saveAndExitSelectedDocEditMode()).resolves.toBe(false);

    expect(store.persistSelectedDocDraft).toHaveBeenNthCalledWith(1, { immediate: true });
    expect(store.persistSelectedDocDraft).toHaveBeenNthCalledWith(2, expect.objectContaining({
      immediate: true,
      remoteOutcome: expect.objectContaining({ status: 'error', code: 'serialization_failed' }),
    }));
    expect(store.docAutosaveState).toBe('error');
    expect(store.error).toContain('serialization rejected');
    expect(store.setDocEditorMode).not.toHaveBeenCalled();
    expect(store.releaseLockManagedCheckout).not.toHaveBeenCalled();
  });
});

describe('docsManagerMixin document block editor sizing', () => {
  it('uses the rendered block height as the editor minimum when editing starts', () => {
    const store = createStore({
      docEditorMode: 'block',
      docEditorBlocks: [{ id: 'block-1', raw: '## Rendered heading\n\nRendered body', start_line: 1 }],
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });
    const previewEl = {
      getBoundingClientRect: () => ({ height: 214.2 }),
    };

    store.startDocBlockEdit(0, previewEl);

    expect(store.docEditingBlockIndex).toBe(0);
    expect(store.docBlockBuffer).toBe('## Rendered heading\n\nRendered body');
    expect(store.docBlockEditorMinHeightPx).toBe(215);
    expect(store.getDocBlockEditorStyle()).toEqual({ minHeight: '215px' });
  });

  it('keeps textarea height at least as tall as the rendered block while autosizing', () => {
    const store = createStore({ docBlockEditorMinHeightPx: 180 });
    const textarea = { style: {}, scrollHeight: 240 };

    store.resizeDocBlockEditor(textarea);

    expect(textarea.style.minHeight).toBe('180px');
    expect(textarea.style.height).toBe('240px');

    textarea.scrollHeight = 120;
    store.resizeDocBlockEditor(textarea);

    expect(textarea.style.height).toBe('180px');
  });
});

describe('docsManagerMixin rich editor mount safety', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  async function setupLoadingStore() {
    const loader = await import('../src/docs/editor/lazy-tiptap-editor.js');
    const load = vi.spyOn(loader, 'loadTiptapEditorAdapter');
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docRichEditorAdapter = null;
    store.docEditorContentModel = createDocumentEditorState(record).contentModel;
    store.docEditorProseMirrorState = store.docEditorContentModel.editor_state;
    store.scheduleStorageImageHydration = vi.fn();
    store.scheduleDocAutosave = vi.fn();
    const factory = vi.fn(options => ({ getContentModel: () => createDocumentEditorState(options.document).contentModel,
      destroy: vi.fn() }));
    return { store, record, load, factory, element: {} };
  }

  it('automatically recovers once and applies current permissions and the latest draft snapshot', async () => {
    const { store, record, load, factory, element } = await setupLoadingStore();
    const draft = richDocContentModel('Draft survives recovery');
    load.mockRejectedValueOnce(new TypeError('Importing a module script failed'))
      .mockImplementationOnce(async () => {
        store.docEditorContent = draft.content;
        store.docEditorContentModel = draft;
        store.docEditorProseMirrorState = draft.editor_state;
        store.docEditorBlocks = draft.content_blocks;
        store.docDraftChoice = { draft: true };
        return { createTiptapEditorAdapter: factory };
      });
    await store.mountDocRichEditor(element);
    expect(load.mock.calls).toEqual([[{ retry: false }], [{ retry: true }]]);
    expect(factory.mock.calls[0][0]).toMatchObject({ editable: false, document: { content: draft.content, record_id: record.record_id } });
    expect(store.docRichEditorLoadState).toBe('ready');
    expect(store.docRichEditorLoadError).toBe('');
    expect(store.docEditorContentModel.editor_state).toEqual(draft.editor_state);
  });

  it('stops after permanent failure, keeps rich draft and saved body intact, and requires explicit retry', async () => {
    const { store, record, load, factory, element } = await setupLoadingStore();
    const draft = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Unsaved bold words', marks: [{ type: 'bold' }] },
    ] }] });
    store.docSavedSnapshot = structuredClone(record);
    store.docEditorContent = draft.content;
    store.docEditorContentModel = draft;
    store.docEditorProseMirrorState = draft.editor_state;
    store.docEditorBlocks = draft.content_blocks;
    store.docEditDraftDirty = true;
    store.persistSelectedDocDraft = vi.fn(async () => store.buildSelectedDocDraftRow());
    load.mockRejectedValue(new Error('404 /assets/missing-editor.js'));
    expect(await store.mountDocRichEditor(element)).toBe(false);
    expect(store.docRichEditorLoadState).toBe('error');
    expect(store.docRichEditorLoadError).not.toMatch(/404|assets|module script/);
    expect(store.getDocEditorFallbackContent()).toBe(draft.content);
    expect(store.docSavedSnapshot.content).toBe(record.content);
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.buildSelectedDocContentModel().editor_state).toEqual(draft.editor_state);
    await store.mountDocRichEditor(element);
    expect(load).toHaveBeenCalledTimes(2);
    expect(await store.saveSelectedPgDocItem(record, 'npub1owner')).toBeNull();
    expect(store.persistSelectedDocDraft).toHaveBeenCalled();
    expect(store.docLocalDraft).toBeFalsy();
    load.mockResolvedValue({ createTiptapEditorAdapter: factory });
    await store.mountDocRichEditor(element, { retry: true });
    expect(store.docRichEditorLoadState).toBe('ready');
    expect(store.docEditorContentModel.editor_state).toEqual(draft.editor_state);
    expect(store.docSavedSnapshot.content).toBe(record.content);
  });

  it.each(['record', 'workspace', 'generation', 'mode', 'close'])('ignores recovery completion after a change of %s', async (kind) => {
    const { store, load, factory, element } = await setupLoadingStore();
    let recover;
    load.mockRejectedValueOnce(new Error('network'))
      .mockImplementationOnce(() => new Promise(resolve => { recover = resolve; }));
    const mounting = store.mountDocRichEditor(element);
    await vi.waitFor(() => expect(recover).toBeTypeOf('function'));
    if (kind === 'record') store.selectedDocId = 'other';
    if (kind === 'workspace') store.getSelectedDocWorkspaceId = () => 'other-workspace';
    if (kind === 'generation') store.docEditAccessGeneration++;
    if (kind === 'mode') store.docEditorMode = 'preview';
    if (kind === 'close') store.destroyDocRichEditor();
    recover({ createTiptapEditorAdapter: factory });
    expect(await mounting).toBe(false);
    expect(factory).not.toHaveBeenCalled();
    expect(store.docRichEditorLoadState).not.toBe('ready');
  });

  it('does not retry an editor factory failure and retains a readable body', async () => {
    const { store, load, factory, element } = await setupLoadingStore();
    factory.mockImplementation(() => { throw new Error('schema mismatch'); });
    load.mockResolvedValue({ createTiptapEditorAdapter: factory });
    await store.mountDocRichEditor(element);
    expect(load).toHaveBeenCalledTimes(1);
    expect(store.docRichEditorLoadState).toBe('error');
    expect(store.getDocEditorFallbackContent()).toBeTruthy();
    expect(store.docEditorContentModel).toBeTruthy();
  });

  it('reads the retained native model without reconstructing it from a sparse compatibility preview', async () => {
    const { store } = await setupLoadingStore();
    const model = richDocContentModel('Complete native body');
    store.docEditorContent = '';
    store.docEditorContentModel = model;
    expect(store.getDocEditorFallbackContent()).toBe(model.content);
    expect(store.buildSelectedDocContentModel().editor_state).toEqual(model.editor_state);
    store.docEditorContentModel = richDocContentModel('');
    expect(store.getDocEditorFallbackContent()).toBe('');
  });

  it('reuses an in-flight mount for the same element instead of creating a second editor', async () => {
    const element = {};
    const inFlightMount = Promise.resolve('mounted');
    const store = createStore({
      docEditorMode: 'rich',
      docRichEditorMountEl: element,
      docRichEditorMountPromise: inFlightMount,
      destroyDocRichEditor: vi.fn(),
    });

    await expect(store.mountDocRichEditor(element)).resolves.toBe('mounted');
    expect(store.destroyDocRichEditor).not.toHaveBeenCalled();
  });

  it('detects visible rich-editor text even when the active adapter serializes empty', () => {
    const store = createStore({
      docRichEditorMountEl: {
        querySelectorAll: () => [
          { innerText: '' },
          { innerText: 'A 5,000 word visible draft' },
        ],
      },
    });

    expect(store.getVisibleDocRichEditorText()).toBe('A 5,000 word visible draft');
  });

  it('accepts code boundaries and rendered storage labels without flattening a rich model', async () => {
    const model = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [
      { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'const url = new URL("https://example.com");' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'next code' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'After code', marks: [{ type: 'bold' }] }] },
      { type: 'fdStorageFile', attrs: { src: 'storage://synthetic', label: 'Synthetic file' } },
    ] });
    const record = { record_id: 'code-boundaries', title: 'Code', ...model, version: 1, sync_status: 'synced' };
    const store = createStore({ documents: [record], selectedDocId: record.record_id,
      selectedDocType: 'document', docEditorTitle: record.title, docEditorMode: 'rich',
      docRichEditorAdapter: { getContentModel: () => model },
      docRichEditorMountEl: { querySelectorAll: () => [{ innerText: 'const url = new URL("https://example.com");\n\nnext code\n\nAfter code\nSynthetic file' }] },
      clearSelectedDocDraft: vi.fn(async () => {}), persistSelectedDocDraft: vi.fn(async () => ({})),
    });
    expect(await store.saveSelectedPgDocItem(record, 'npub1owner')).toBe(record);
    expect(store.docEditorContentModel.editor_state).toEqual(model.editor_state);
    expect(store.persistSelectedDocDraft).not.toHaveBeenCalled();
  });

  it('rejects equal-length missing text, checkpoints rich recovery and permits a corrected retry', async () => {
    const stale = richDocContentModel('Wrong text');
    const visible = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Right text', marks: [{ type: 'bold' }] },
    ] }] });
    let model = stale;
    const record = { record_id: 'equal-length-loss', title: 'Recovery', ...visible, version: 1, sync_status: 'synced' };
    const adapter = { getContentModel: () => model, getVisibleContentModel: () => visible,
      setContent: vi.fn(() => { model = visible; }) };
    const store = createStore({ documents: [record], selectedDocId: record.record_id, selectedDocType: 'document',
      docEditorTitle: record.title, docEditorMode: 'rich', docEditDraftDirty: true,
      docRichEditorAdapter: adapter, docRichEditorMountEl: { querySelectorAll: () => [{ innerText: 'Right text' }] },
      persistSelectedDocDraft: vi.fn(async () => ({})), clearSelectedDocDraft: vi.fn(async () => {}),
    });
    expect(await store.saveSelectedPgDocItem(record, 'npub1owner')).toBeNull();
    expect(store.persistSelectedDocDraft.mock.calls[0][0].row.editor_state).toEqual(visible.editor_state);
    expect(adapter.setContent).toHaveBeenCalled();
    expect(await store.saveSelectedPgDocItem(record, 'npub1owner')).toBe(record);
    expect(store.error).toBeNull();
  });

  it('refuses a PG save when the referenced adapter is empty but the visible editor has text', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockClear();
    const record = {
      record_id: 'doc-visible-draft',
      owner_npub: 'npub1owner',
      title: 'Visible draft',
      content: '',
      content_blocks: [],
      scope_id: 'scope-1',
      pg_backend: true,
      pg_record_type: 'doc',
      sync_status: 'synced',
      version: 1,
    };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditorTitle: record.title,
      docEditorMode: 'rich',
      docRichEditorAdapter: {
        getContentModel: () => ({
          content: '',
          content_format: FLIGHTDECK_PROSEMIRROR_CONTENT_FORMAT,
          content_blocks: [],
          editor_state: { type: 'doc', content: [] },
        }),
      },
      docRichEditorMountEl: {
        querySelectorAll: () => [{ innerText: 'The complete visible draft' }],
      },
      pgEditLeaseSessions: {
        [`document:${record.record_id}`]: { lease: { lease_token: 'lease-token' } },
      },
      persistSelectedDocDraft: vi.fn(async () => ({})),
    });

    const saved = await store.saveSelectedPgDocItem(record, 'npub1owner', { autosave: false });

    expect(saved).toBeNull();
    expect(store.docAutosaveState).toBe('error');
    expect(store.error).toContain('complete text is still open');
    expect(store.docEditorContent).toContain('The complete visible draft');
    expect(store.persistSelectedDocDraft).toHaveBeenCalledWith(expect.objectContaining({
      integrityError: 'visible_editor_content_exceeds_serialized_model',
      row: expect.objectContaining({ content: expect.stringContaining('The complete visible draft') }),
    }));
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('refuses a no-change PG save when the visible editor is longer than the stale adapter model', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockClear();
    const staleModel = richDocContentModel('First accepted sentence.');
    const record = {
      record_id: 'doc-partial-adapter',
      owner_npub: 'npub1owner',
      title: 'Visible draft',
      ...staleModel,
      scope_id: 'scope-1',
      pg_backend: true,
      pg_record_type: 'doc',
      sync_status: 'synced',
      version: 2,
    };
    const store = createStore({
      documents: [record],
      selectedDocType: 'document',
      selectedDocId: record.record_id,
      docEditorTitle: record.title,
      docEditorMode: 'rich',
      docEditDraftDirty: true,
      docRichEditorAdapter: { getContentModel: () => staleModel },
      docRichEditorMountEl: {
        querySelectorAll: () => [{ innerText: 'First accepted sentence. The rest of the complete visible draft.' }],
      },
      pgEditLeaseSessions: {
        [`document:${record.record_id}`]: { lease: { lease_token: 'lease-token' } },
      },
      persistSelectedDocDraft: vi.fn(async () => ({})),
    });

    const saved = await store.saveSelectedPgDocItem(record, 'npub1owner', { autosave: false });

    expect(saved).toBeNull();
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditorContent).toContain('The rest of the complete visible draft');
    expect(store.error).toContain('did not match the save model');
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });
});

function richDocContentModel(text) {
  return prosemirrorToFlightDeckContentModel({
    type: 'doc',
    content: [{
      type: 'paragraph',
      attrs: { fdBlockId: 'block-1' },
      content: text ? [{ type: 'text', text }] : [],
    }],
  });
}

function createSyncedPgDocSaveStore({
  version = 43,
  content = 'Original body',
  currentModel,
  contentBlocks,
  contentFormat,
  editorState,
  draftDirty = true,
} = {}) {
  const record = {
    record_id: 'doc-save-race',
    owner_npub: 'npub1pgworkspace',
    title: 'Race document',
    content,
    content_blocks: contentBlocks ?? richDocContentModel(content).content_blocks,
    content_format: contentFormat ?? FLIGHTDECK_PROSEMIRROR_CONTENT_FORMAT,
    editor_state: editorState ?? null,
    scope_id: 'scope-1',
    scope_l1_id: 'scope-1',
    pg_backend: true,
    pg_record_type: 'doc',
    pg_channel_id: 'channel-1',
    sync_status: 'synced',
    record_state: 'active',
    version,
    content_storage_object_id: `storage-base-${version}`,
    content_storage_status: 'loaded',
    content_sha256_hex: 'b'.repeat(64),
    pg_canonical_version_id: `doc-save-race:${version}`,
    pg_canonical_storage_object_id: `storage-base-${version}`,
    pg_canonical_body_sha256_hex: 'b'.repeat(64),
  };
  const modelRef = { current: currentModel || richDocContentModel(content) };
  const adapter = {
    getContentModel: vi.fn(() => modelRef.current),
    setContent: vi.fn(),
    setEditable: vi.fn(),
  };
  const store = createStore({
    workspaceOwnerNpub: 'npub1signedinactor',
    backendUrl: 'https://tower.example',
    currentWorkspace: {
      workspaceId: 'workspace-1',
      workspaceOwnerNpub: 'npub1pgworkspace',
      directHttpsUrl: 'https://tower.example',
      appNpub: 'flightdeck_pg',
    },
    documents: [record],
    selectedDocType: 'document',
    selectedDocId: record.record_id,
    docEditorTitle: record.title,
    docEditorMode: 'rich',
    docRichEditorAdapter: adapter,
    docEditAccessState: 'editing',
    docEditDraftDirty: draftDirty,
    docEditBaseRecordId: record.record_id,
    docEditBaseRowVersion: version,
    docEditBaseVersionId: `doc-save-race:${version}`,
    docEditBaseBodySha256Hex: 'b'.repeat(64),
    docEditBaseStorageObjectId: `storage-base-${version}`,
    docEditBaseAvailable: true,
    pgEditLeaseSessions: {
      [`document:${record.record_id}`]: { lease: { id: 'lease-base', lease_token: 'lease-token' } },
    },
    prepareDocumentContentForEnvelope: vi.fn(async (_record, model) => ({
      content: model.content,
      content_storage_object_id: `storage-${model.content.length}`,
      content_storage_format: DOCUMENT_CONTENT_STORAGE_FORMAT,
      content_storage_content_type: DOCUMENT_CONTENT_STORAGE_MIME,
      content_size_bytes: model.content.length,
      content_sha256_hex: 'a'.repeat(64),
    })),
  });
  return { adapter, modelRef, record, store };
}

function acceptedPgDoc(version, body, title = 'Race document') {
  return {
    doc: {
      id: 'doc-save-race',
      workspace_id: 'workspace-1',
      scope_id: 'scope-1',
      channel_id: 'channel-1',
      storage_object_id: `storage-${body.length}`,
      title,
      summary: body,
      row_version: version,
      updated_at: `2026-08-25T12:45:${String(version).padStart(2, '0')}.000Z`,
    },
    canonical_version: {
      version_id: `doc-save-race:${version}`,
      row_version: version,
      storage_object_id: `storage-${body.length}`,
      body_sha256_hex: 'a'.repeat(64),
      size_bytes: body.length,
    },
  };
}

describe('docsManagerMixin durable recovery drafts', () => {
  it('does not dirty or submit a no-op editor ID normalization', async () => {
    const model = richDocContentModel('Same body');
    const { store, record, modelRef } = createSyncedPgDocSaveStore({
      content: model.content, editorState: model.editor_state, draftDirty: false,
    });
    const repaired = structuredClone(model);
    repaired.editor_state.content[0].attrs.fdBlockId = 'repaired-id';
    repaired.content_blocks[0].id = 'repaired-id';
    repaired.content_blocks[0].attrs.pmNodeId = 'repaired-id';
    modelRef.current = repaired;
    store.syncDocRichEditorContentModel(repaired);
    store.scheduleDocLocalDraftPersistence = vi.fn();
    store.scheduleDocAutosave = vi.fn();
    store.handleDocRichEditorUpdate();
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.scheduleDocLocalDraftPersistence).not.toHaveBeenCalled();
    await expect(store.saveSelectedDocItem()).resolves.toMatchObject({ record_id: record.record_id });
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('ignores ID-only updates while the complete canonical body is still loading', () => {
    const previous = richDocContentModel('Inline preview');
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: previous, draftDirty: false });
    store.documents = [{ ...record, content: 'Inline preview', content_blocks: [], editor_state: null,
      content_storage_status: 'remote' }];
    store.docEditBaseAvailable = false;
    const normalized = structuredClone(previous);
    normalized.editor_state.content[0].attrs.fdBlockId = 'normalized-preview-id';
    store.syncDocRichEditorContentModel(normalized);
    store.scheduleDocLocalDraftPersistence = vi.fn();
    store.scheduleDocAutosave = vi.fn();
    store.handleDocRichEditorUpdate(previous);
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditBaseAvailable).toBe(false);
    expect(store.scheduleDocLocalDraftPersistence).not.toHaveBeenCalled();
    expect(store.scheduleDocAutosave).not.toHaveBeenCalled();
  });

  it('keeps an undo warning when the durable draft cannot be cleared', async () => {
    const model = richDocContentModel('Saved original');
    const { store } = createSyncedPgDocSaveStore({ content: model.content,
      editorState: model.editor_state, currentModel: model });
    store.syncDocRichEditorContentModel(model);
    store.clearSelectedDocDraft = vi.fn(async () => { throw new Error('disk unavailable'); });
    store.handleDocRichEditorUpdate();
    await expect(store.docDraftUndoPromise).resolves.toBe(false);
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docAutosaveState).toBe('error');
    expect(store.docEditAccessMessage).toContain('disk unavailable');
  });

  it('does not reopen an edit that was persisted before undo returned to canonical content', async () => {
    const canonical = richDocContentModel('Canonical body');
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ content: canonical.content,
      editorState: canonical.editor_state, currentModel: richDocContentModel('Persisted edit') });
    await store.persistSelectedDocDraft();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Persisted edit' });
    store.syncDocRichEditorContentModel(modelRef.current = canonical);
    store.handleDocRichEditorUpdate();
    await expect(store.docDraftUndoPromise).resolves.toBe(true);
    await store.restoreSelectedDocDraft(record, { generation: 0, resume: true });
    expect(store.docEditorContent).toBe('Canonical body');
    expect(store.docEditDraftDirty).toBe(false);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
  });

  it.each([false, true])('orders canonical undo after an in-flight edit and prevents resurrection on reopen (switchWorkspace=%s)', async (switchWorkspace) => {
    const canonical = richDocContentModel('Saved original');
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ content: canonical.content,
      editorState: canonical.editor_state, currentModel: canonical, draftDirty: false });
    const db = openWorkspaceDb('npub1signedinactor');
    const originalPut = db.document_drafts.put.bind(db.document_drafts);
    let release;
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const put = vi.spyOn(db.document_drafts, 'put').mockClear().mockImplementationOnce(async row => {
      started();
      await gate;
      if (!db.isOpen()) await db.open();
      return originalPut(row);
    });
    modelRef.current = richDocContentModel('Edit that will be undone');
    store.docEditDraftDirty = true;
    const writing = store.persistSelectedDocDraft();
    await didStart;
    store.syncDocRichEditorContentModel(modelRef.current = canonical);
    store.handleDocRichEditorUpdate();
    const undoing = store.docDraftUndoPromise;
    if (switchWorkspace) {
      store.selectedDocId = 'other-document';
      store.docEditAccessGeneration += 1;
      store.currentWorkspace = { ...store.currentWorkspace, workspaceId: 'workspace-2' };
      store.docLocalDraft = { document_id: 'other-document', content: 'Other workspace draft' };
      await openWorkspaceDb('npub1otherworkspace').open();
    }
    release();
    await writing;
    await expect(undoing).resolves.toBe(true);
    put.mockRestore();
    if (switchWorkspace) {
      expect(store.docLocalDraft).toMatchObject({ document_id: 'other-document' });
      expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
      await openWorkspaceDb('npub1signedinactor').open();
    }
    const reopened = createSyncedPgDocSaveStore({ content: canonical.content,
      editorState: canonical.editor_state, currentModel: canonical, draftDirty: false }).store;
    await reopened.restoreSelectedDocDraft(record, { generation: 0, resume: true });
    expect(reopened.docEditDraftDirty).toBe(false);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('checkpoints recovery undo after an in-flight edit and restores only the preserved body', async () => {
    const preserved = richDocContentModel('Recovery A');
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ currentModel: preserved });
    const recovery = { id: 'preserved-a', resolution_state: 'open' };
    store.docRecovery = recovery;
    store.docEditAccessState = 'recovery';
    store.docEditBaseAvailable = false;
    await store.persistSelectedDocDraft({ status: 'recovery',
      recoverySubmissionSignature: JSON.stringify([record.title, preserved.content, documentContentSignature(preserved)]) });
    const db = openWorkspaceDb('npub1signedinactor');
    const originalPut = db.document_drafts.put.bind(db.document_drafts);
    let release;
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const put = vi.spyOn(db.document_drafts, 'put').mockClear().mockImplementationOnce(async row => {
      started();
      await gate;
      return originalPut(row);
    });
    modelRef.current = richDocContentModel('Recovery B undone');
    store.docEditDraftDirty = true;
    const writing = store.persistSelectedDocDraft();
    await didStart;
    store.syncDocRichEditorContentModel(modelRef.current = preserved);
    store.handleDocRichEditorUpdate();
    release();
    await writing;
    await expect(store.docDraftUndoPromise).resolves.toBe(true);
    put.mockRestore();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({
      content: 'Recovery A', recovery_id: 'preserved-a', draft_status: 'recovery',
    });
    const reopened = createSyncedPgDocSaveStore({ draftDirty: false }).store;
    await reopened.restoreSelectedDocDraft(record, { generation: 0, resume: true });
    expect(reopened.docEditorContent).toBe('Recovery A');
    expect(reopened.docRecovery).toMatchObject({ id: 'preserved-a' });
    expect(reopened.docEditDraftDirty).toBe(false);
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('preserves a draft when workspace switching closes its database during open', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Draft during database open') });
    const db = openWorkspaceDb('npub1signedinactor');
    const originalOpen = db.open.bind(db);
    db.close();
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const opening = vi.spyOn(db, 'open').mockImplementationOnce(() => {
      const result = originalOpen();
      started();
      return result;
    });
    const writing = store.persistSelectedDocDraft();
    await didStart;
    store.currentWorkspace = { ...store.currentWorkspace, workspaceId: 'workspace-2' };
    store.docEditAccessGeneration += 1;
    await openWorkspaceDb('npub1otherworkspace').open();
    await expect(writing).resolves.toMatchObject({ content: 'Draft during database open' });
    opening.mockRestore();
    await openWorkspaceDb('npub1signedinactor').open();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Draft during database open' });
  });

  it('does not apply an undo error to a newer draft revision', async () => {
    const canonical = richDocContentModel('Saved body');
    const { store, modelRef, record } = createSyncedPgDocSaveStore({ content: canonical.content,
      editorState: canonical.editor_state, currentModel: canonical, draftDirty: false });
    const db = openWorkspaceDb('npub1signedinactor');
    let fail;
    let started;
    const didStart = new Promise(resolve => { started = resolve; });
    const delayed = new Promise((_resolve, reject) => { fail = reject; });
    const deleting = vi.spyOn(db.document_drafts, 'delete').mockImplementationOnce(() => {
      started();
      return delayed;
    });
    store.syncDocRichEditorContentModel(canonical);
    store.handleDocRichEditorUpdate();
    const undoing = store.docDraftUndoPromise;
    await didStart;
    store.syncDocRichEditorContentModel(modelRef.current = richDocContentModel('Newer edit'));
    store.docEditDraftDirty = true;
    store.docAutosaveState = 'pending';
    const writing = store.persistSelectedDocDraft();
    fail(new Error('Superseded undo failed'));
    await expect(undoing).resolves.toBe(false);
    await writing;
    deleting.mockRestore();
    expect(store.docEditAccessMessage).not.toContain('Superseded undo failed');
    expect(store.docAutosaveState).toBe('pending');
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Newer edit' });
  });

  it('does not submit a recovery for unchanged content even when the old base is unavailable', async () => {
    const model = richDocContentModel('Unchanged body');
    const { store, record } = createSyncedPgDocSaveStore({ content: model.content,
      editorState: model.editor_state, currentModel: model });
    store.docEditBaseRowVersion = 0;
    store.docEditBaseBodySha256Hex = null;
    store.docEditBaseAvailable = false;
    store.docEditAccessState = 'recovery';
    await expect(store.saveSelectedDocItem()).resolves.toMatchObject({ record_id: record.record_id });
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditAccessState).toBe('ready');
  });

  it('clears only a local unchanged draft without inventing its missing original base', async () => {
    const model = richDocContentModel('Unchanged body');
    const { store, record } = createSyncedPgDocSaveStore({ content: model.content,
      editorState: model.editor_state, currentModel: model, draftDirty: false });
    await upsertDocumentDraft({ workspace_id: 'workspace-1', document_id: record.record_id,
      title: record.title, ...model, base_available: false, base_row_version: null, draft_status: 'dirty' });
    store.docEditAccessGeneration = 3;
    await store.restoreSelectedDocDraft(record, { generation: 3, resume: true });
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditConflict).toBeNull();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('repairs same-version missing base metadata without replacing typed content', async () => {
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Typed edit') });
    store.docEditBaseAvailable = false;
    store.docEditBaseBodySha256Hex = null;
    store.docEditorBodyLoaded = true;
    store.observeSelectedDocAuthoritativeVersion();
    expect(store.docEditBaseAvailable).toBe(true);
    expect(store.docEditBaseBodySha256Hex).toBe(record.pg_canonical_body_sha256_hex);
    expect(modelRef.current.content).toBe('Typed edit');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, 'Typed edit'));
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({
      base_available: true, row_version: 43,
      base_body_sha256_hex: 'b'.repeat(64), lease_token: expect.any(String),
    });
  });

  it('restores missing draft base metadata only from the same verified body', async () => {
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Restored edit'), draftDirty: false });
    store.docEditBaseContentSignature = documentContentSignature(record);
    store.docEditBaseAvailable = false;
    store.docEditBaseBodySha256Hex = null;
    store.docEditDraftDirty = true;
    await store.persistSelectedDocDraft();
    store.docEditDraftDirty = false;
    store.docEditAccessGeneration = 8;
    store.scheduleDocAutosave = vi.fn();
    store.beginSelectedDocLeaseAcquisition = vi.fn(async () => true);
    await store.restoreSelectedDocDraft(record, { generation: 8, resume: true });
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditConflict).toBeFalsy();
    expect(store.docEditBaseAvailable).toBe(true);
    expect(store.docEditBaseBodySha256Hex).toBe(record.pg_canonical_body_sha256_hex);
    expect(store.docEditorContent).toBe('Restored edit');
  });

  it('does not repair a restored base when its retained identity contradicts the canonical body', async () => {
    const { record, store } = createSyncedPgDocSaveStore({ draftDirty: false });
    await upsertDocumentDraft({ workspace_id: 'workspace-1', document_id: record.record_id,
      title: record.title, ...richDocContentModel('Draft edit'), base_available: false,
      base_row_version: 43, base_storage_object_id: record.pg_canonical_storage_object_id,
      base_content_signature: documentContentSignature(record), base_body_sha256_hex: 'c'.repeat(64),
      draft_status: 'dirty' });
    store.scheduleDocAutosave = vi.fn();
    await store.restoreSelectedDocDraft(record, { generation: 0, resume: true });
    expect(store.docEditBaseAvailable).toBe(false);
    expect(store.docEditBaseBodySha256Hex).toBe('c'.repeat(64));
    expect(store.docEditAccessState).toBe('recovery');
    expect(store.docEditorContent).toBe('Draft edit');
  });

  it('uses the canonical lease when a separate recovery was discovered but not opened', async () => {
    const { store } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Canonical edit') });
    store.docRecovery = { id: 'old-recovery', resolution_state: 'open' };
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, 'Canonical edit'));
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({
      base_available: true, lease_token: 'lease-token', base_body_sha256_hex: 'b'.repeat(64),
    });
  });

  it.each([
    (state) => { state.content[0].content[0].marks = [{ type: 'bold' }]; },
    (state) => { state.content[0].content[0].marks = [{ type: 'link', attrs: { href: 'https://example.com/changed' } }]; },
    (state) => { state.content[0].attrs.textAlign = 'center'; },
    (state) => { state.content[0].content[0].text += ' '; },
    (state) => { state.content = []; },
  ])('keeps real editor changes significant in the content comparison (%#)', (change) => {
    const model = richDocContentModel('Content');
    const changed = structuredClone(model);
    change(changed.editor_state);
    expect(documentContentSignature(changed)).not.toBe(documentContentSignature(model));
  });

  it('saves a structure-only change even when Markdown is identical', async () => {
    const model = richDocContentModel('Same text');
    const changed = structuredClone(model);
    changed.editor_state.content.push({ type: 'paragraph', attrs: { fdBlockId: 'empty-block' } });
    const { store } = createSyncedPgDocSaveStore({ content: model.content, editorState: model.editor_state, currentModel: changed });
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, 'Same text'));
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
  });


  beforeEach(async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
  });

  it('deletes a blocked local draft before refreshing the canonical document and current lease', async () => {
    const draftModel = richDocContentModel('Unsaved local words');
    const { adapter, record, store } = createSyncedPgDocSaveStore({ currentModel: draftModel });
    store.docEditAccessState = 'blocked';
    store.docEditAccessMessage = 'Draft preserved — the edit lease expired.';
    store.docEditConflict = { baseVersion: 42, currentVersion: 43 };
    store.docRecovery = { id: 'stale-local-recovery' };
    store.docLocalDraft = await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: record.record_id,
      content: draftModel.content,
      draft_status: 'dirty',
    });
    const authoritative = { ...record, content: 'Fresh Tower body', version: 44 };
    store.hydrateSelectedDocWithRetry = vi.fn(async () => authoritative);
    getTowerPgEditLeaseMock.mockResolvedValueOnce({
      lease: {
        id: 'lease-other',
        holder_actor_npub: 'npub1other',
        holder_display_name: 'Other editor',
        expires_at: '2026-09-24T02:00:00.000Z',
      },
    });

    await expect(store.discardSelectedDocDraft()).resolves.toBe(true);

    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
    expect(store.hydrateSelectedDocWithRetry).toHaveBeenCalledWith(record.record_id, { delays: [0] });
    expect(adapter.setContent).toHaveBeenCalledWith(expect.objectContaining({ type: 'doc' }), {
      emitUpdate: false,
      preserveSelection: false,
    });
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditConflict).toBeNull();
    expect(store.docRecovery).toBeNull();
    expect(store.docLocalDraft).toBeNull();
    expect(store.docEditAccessState).toBe('blocked');
    expect(store.docEditAccessMessage).toBe('');
    expect(store.docEditLeaseInfo).toMatchObject({
      holder_actor_npub: 'npub1other',
      expires_at: '2026-09-24T02:00:00.000Z',
    });
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
  });

  it('keeps the recovery warning and dirty state when local draft deletion cannot be confirmed', async () => {
    const { record, store } = createSyncedPgDocSaveStore();
    store.getSelectedDocWorkspaceId = vi.fn(() => '');
    store.docEditAccessState = 'blocked';
    store.docEditAccessMessage = 'Draft preserved — edit access unavailable';

    await expect(store.discardSelectedDocDraft()).resolves.toBe(false);

    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditAccessState).toBe('blocked');
    expect(store.docEditAccessMessage).toContain('Local draft could not be discarded');
    expect(record.content).toBe('Original body');
  });

  it('returns a discarded draft to explicit edit-ready state when the refreshed lease is free', async () => {
    const { record, store } = createSyncedPgDocSaveStore();
    store.docEditAccessState = 'blocked';
    store.docEditAccessMessage = 'Draft preserved — edit access unavailable';
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: record.record_id,
      content: 'Discard me',
      draft_status: 'dirty',
    });
    store.hydrateSelectedDocWithRetry = vi.fn(async () => record);
    getTowerPgEditLeaseMock.mockResolvedValueOnce({ lease: null });

    await expect(store.discardSelectedDocDraft()).resolves.toBe(true);

    expect(store.docEditAccessState).toBe('ready');
    expect(store.docEditAccessMessage).toBe('');
    expect(store.docEditLeaseInfo).toBeNull();
    expect(store.docRichEditorAdapter.setEditable).toHaveBeenLastCalledWith(true);
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
  });

  it('persists a one-word edit locally first and remotely autosaves only after fifteen seconds', async () => {
    const edited = richDocContentModel('Original body changed');
    const { store } = createSyncedPgDocSaveStore({ currentModel: edited });
    store.docsEditorOpen = true;
    const remoteSave = vi.fn().mockResolvedValue(null);
    store.saveSelectedDocItem = remoteSave;
    const timers = new Map();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay) => {
      timers.set(delay, callback);
      return `doc-timer-${delay}`;
    });

    store.scheduleDocAutosave();

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), DOCUMENT_LOCAL_DRAFT_DELAY_MS);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), DOCUMENT_REMOTE_AUTOSAVE_DELAY_MS);
    expect(await getDocumentDraft('workspace-1', 'doc-save-race')).toBeUndefined();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();

    await timers.get(DOCUMENT_LOCAL_DRAFT_DELAY_MS)();
    expect(await getDocumentDraft('workspace-1', 'doc-save-race')).toMatchObject({
      content: edited.content,
      draft_status: 'dirty',
      base_row_version: 43,
      base_version_id: 'doc-save-race:43',
    });
    expect(remoteSave).not.toHaveBeenCalled();

    await timers.get(DOCUMENT_REMOTE_AUTOSAVE_DELAY_MS)();
    expect(remoteSave).toHaveBeenCalledOnce();
    expect(remoteSave).toHaveBeenCalledWith({ autosave: true });
    setTimeoutSpy.mockRestore();
  });

  it('restores a draft only for the same workspace, document, and canonical base', async () => {
    const restoredModel = richDocContentModel('Restored after reload');
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: 'doc-save-race',
      title: 'Restored title',
      ...restoredModel,
      base_available: true,
      base_row_version: 43,
      base_version_id: 'doc-save-race:43',
      base_body_sha256_hex: 'b'.repeat(64),
      base_storage_object_id: 'storage-base-43',
      draft_status: 'dirty',
      dirty_at: '2026-08-27T01:00:00.000Z',
    });
    const { adapter, record, store } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docEditAccessGeneration = 5;
    store.beginSelectedDocLeaseAcquisition = vi.fn();

    await expect(store.restoreSelectedDocDraft(record, { generation: 5, resume: true })).resolves.toMatchObject({
      content: restoredModel.content,
    });
    expect(store.docEditorTitle).toBe('Restored title');
    expect(store.docEditorContent).toBe(restoredModel.content);
    expect(store.docEditDraftDirty).toBe(true);
    expect(adapter.setContent).toHaveBeenCalledWith(restoredModel.editor_state, expect.objectContaining({ emitUpdate: false }));

    store.currentWorkspace = { ...store.currentWorkspace, workspaceId: 'workspace-2' };
    store.docEditorContent = 'Workspace two canonical body';
    await expect(store.restoreSelectedDocDraft(record, { generation: 5, resume: true })).resolves.toBeNull();
    expect(store.docEditorContent).toBe('Workspace two canonical body');
  });

  it('restores a fresh single-client v5 draft when sparse hydration omits optional head identity', async () => {
    const restoredModel = richDocContentModel('Fresh single-client edit');
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: 'doc-save-race',
      title: 'Race document',
      ...restoredModel,
      base_available: true,
      base_row_version: 5,
      base_version_id: 'doc-save-race:5',
      base_body_sha256_hex: 'b'.repeat(64),
      base_storage_object_id: 'storage-base-5',
      draft_status: 'dirty',
    });
    const { adapter, record, store } = createSyncedPgDocSaveStore({ version: 5, draftDirty: false });
    const sparseHead = {
      ...record,
      version: 5,
      content_blocks: [],
      editor_state: null,
      content_storage_status: 'remote',
      content_sha256_hex: null,
      pg_canonical_version_id: null,
      pg_canonical_body_sha256_hex: null,
    };
    store.documents = [sparseHead];
    store.docEditAccessGeneration = 6;
    store.beginSelectedDocLeaseAcquisition = vi.fn();

    await store.restoreSelectedDocDraft(sparseHead, { generation: 6, resume: true });

    expect(store.docEditorContent).toBe(restoredModel.content);
    expect(store.docEditBaseRowVersion).toBe(5);
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditConflict).toBeFalsy();
    expect(store.docEditAccessState).not.toBe('recovery');
    expect(adapter.setEditable).not.toHaveBeenCalledWith(true);
  });

  it('clears a restored local draft whose content already matches the canonical head', async () => {
    const canonical = richDocContentModel('Canonical body already saved');
    const { record, store } = createSyncedPgDocSaveStore({
      content: canonical.content,
      currentModel: canonical,
      editorState: canonical.editor_state,
      draftDirty: false,
    });
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: record.record_id,
      title: record.title,
      ...canonical,
      base_available: true,
      base_row_version: 43,
      base_version_id: 'doc-save-race:43',
      base_body_sha256_hex: 'b'.repeat(64),
      base_storage_object_id: 'storage-base-43',
      draft_status: 'dirty',
    });
    store.docEditAccessGeneration = 7;

    await expect(store.restoreSelectedDocDraft(record, { generation: 7, resume: true })).resolves.toBeNull();

    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docAutosaveState).toBe('saved');
    expect(store.docEditConflict).toBeNull();
  });

  it('does not let a pending local draft read overwrite new typing or delete its checkpoint', async () => {
    const { record, store, adapter } = createSyncedPgDocSaveStore({ draftDirty: false });
    const oldModel = richDocContentModel('Older checkpoint');
    await upsertDocumentDraft({ workspace_id: 'workspace-1', document_id: record.record_id,
      ...oldModel, base_available: true, base_row_version: 43, draft_status: 'dirty' });
    store.docEditAccessGeneration = 8;
    const restoring = store.restoreSelectedDocDraft(record, { generation: 8, resume: true });
    store.docEditorContent = 'New typing while IndexedDB is reading';
    store.docEditDraftDirty = true;
    expect(await restoring).toBeNull();
    expect(store.docEditorContent).toBe('New typing while IndexedDB is reading');
    expect(adapter.setContent).not.toHaveBeenCalled();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: oldModel.content });
  });

  it('checkpoints source edits and intentional empty content instead of the retained rich model', async () => {
    const { record, store } = createSyncedPgDocSaveStore();
    store.docEditorContentModel = richDocContentModel('Stale rich content');
    store.docEditorMode = 'source';
    store.docEditorContent = '**New source** [Linked page](wiki:stable-page)';
    await store.persistSelectedDocDraft({ immediate: true });
    let draft = await getDocumentDraft('workspace-1', record.record_id);
    expect(draft.content).toContain('New source');
    expect(draft.content).toContain('(wiki:stable-page)');
    expect(draft.content).not.toContain('Stale rich');
    expect(validateDocumentContentModelRoundTrip(draft).ok).toBe(true);
    store.docEditorContent = '';
    await store.persistSelectedDocDraft({ immediate: true });
    draft = await getDocumentDraft('workspace-1', record.record_id);
    expect(draft.content).toBe('');
    expect(draft.editor_state.content).toEqual([expect.objectContaining({ type: 'paragraph' })]);
    expect(draft.editor_state.content[0].content).toBeUndefined();
  });

  it('retains rich draft structure when compatibility text matches the canonical head', async () => {
    const model = richDocContentModel('Same text');
    const { record, store } = createSyncedPgDocSaveStore({ content: model.content,
      currentModel: model, editorState: model.editor_state, draftDirty: false });
    const changed = structuredClone(model);
    changed.editor_state.content[0].attrs = { ...changed.editor_state.content[0].attrs, textAlign: 'center' };
    await upsertDocumentDraft({ workspace_id: 'workspace-1', document_id: record.record_id, title: record.title,
      ...changed, base_available: true, base_row_version: 43, draft_status: 'dirty' });
    store.docEditAccessGeneration = 9;
    store.scheduleDocAutosave = vi.fn();
    await store.restoreSelectedDocDraft(record, { generation: 9, resume: true });
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ editor_state: changed.editor_state });
    expect(store.docEditDraftDirty).toBe(true);
  });

  it('snapshots the outgoing document draft before navigation changes selection', async () => {
    const outgoingModel = richDocContentModel('Last word before navigation');
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: outgoingModel });
    const nextRecord = {
      ...record,
      record_id: 'doc-next',
      title: 'Next document',
      version: 1,
      pg_canonical_version_id: 'doc-next:1',
    };
    store.documents = [record, nextRecord];
    store.prefetchFlightDeckDoc = vi.fn().mockResolvedValue(nextRecord);
    store.inspectSelectedDocEditLease = vi.fn();
    store.loadDocEditorFromSelection = vi.fn();

    store.openDoc(nextRecord.record_id, { ensureSync: false, syncRoute: false });

    expect(store.selectedDocId).toBe(nextRecord.record_id);
    await vi.waitFor(async () => {
      expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({
        content: outgoingModel.content,
        document_id: record.record_id,
      });
    });
  });

  it('checkpoints a wiki draft durably while a pending save never gates selection or prematurely releases its lease', async () => {
    const outgoingModel = richDocContentModel('Durable outgoing typing');
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: outgoingModel });
    const next = { ...record, record_id: 'doc-next', content: 'Local target' };
    store.documents = [record, next];
    store.selectedChannelId = record.pg_channel_id;
    store.navSection = 'docs'; store.docsHomeVisit = 0;
    let finish;
    store.pgDocSavePromises = { [record.record_id]: new Promise(resolve => { finish = resolve; }) };
    store.hydrateSelectedDocWithRetry = vi.fn(() => new Promise(() => {}));
    store.inspectSelectedDocEditLease = vi.fn();
    store.loadDocEditorFromSelection = vi.fn();
    const persist = vi.spyOn(store, 'persistSelectedDocDraft');
    releaseTowerPgEditLeaseMock.mockClear();
    expect(await store.followDocWikiLink(next.record_id)).toBe(true);
    expect(store.selectedDocId).toBe(next.record_id);
    expect(persist).toHaveBeenCalledOnce();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: outgoingModel.content });
    expect(releaseTowerPgEditLeaseMock).not.toHaveBeenCalled();
    delete store.pgDocSavePromises[record.record_id]; finish();
    await vi.waitFor(() => expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledOnce());
  });

  it('restores a stale-base local draft as an editable recovery conflict', async () => {
    const restoredModel = richDocContentModel('Draft based on version 42');
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: 'doc-save-race',
      ...restoredModel,
      base_available: true,
      base_row_version: 42,
      base_version_id: 'doc-save-race:42',
      base_body_sha256_hex: 'c'.repeat(64),
      draft_status: 'dirty',
    });
    const { adapter, record, store } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docEditAccessGeneration = 2;

    await store.restoreSelectedDocDraft(record, { generation: 2, resume: true });

    expect(store.docEditAccessState).toBe('recovery');
    expect(store.docEditConflict).toMatchObject({ baseVersion: 42, currentVersion: 43 });
    expect(store.docEditorContent).toBe(restoredModel.content);
    expect(adapter.setEditable).toHaveBeenLastCalledWith(true);
  });

  it('does not create or retain a dirty draft for an unchanged canonical save', async () => {
    const unchanged = richDocContentModel('Original body');
    const { record, store } = createSyncedPgDocSaveStore({
      content: unchanged.content,
      currentModel: unchanged,
      draftDirty: false,
    });
    await upsertDocumentDraft({
      workspace_id: 'workspace-1',
      document_id: record.record_id,
      content: unchanged.content,
      base_available: true,
      base_row_version: 43,
      base_version_id: 'doc-save-race:43',
      base_body_sha256_hex: 'b'.repeat(64),
      draft_status: 'dirty',
    });

    await expect(store.saveSelectedPgDocItem(record, 'npub1owner', { autosave: true })).resolves.toBe(record);

    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
  });

  it('uses a no-complete-base save to create a non-head recovery without a lease', async () => {
    const recoveryModel = richDocContentModel('Locally recoverable body');
    const { modelRef, record, store } = createSyncedPgDocSaveStore({ currentModel: recoveryModel });
    store.documents = [{
      ...record,
      content: 'Inline preview only',
      content_blocks: [],
      editor_state: null,
      content_storage_status: 'error',
    }];
    store.docEditBaseRowVersion = 0;
    store.docEditBaseVersionId = null;
    store.docEditBaseBodySha256Hex = null;
    store.docEditBaseStorageObjectId = null;
    store.docEditBaseAvailable = false;
    store.docEditAccessState = 'recovery';
    store.pgEditLeaseSessions = {};
    const recoveryError = new Error('Tower preserved recovery');
    recoveryError.status = 409;
    recoveryError.code = 'document_recovery_created';
    recoveryError.payload = {
      code: 'document_recovery_created',
      current_head: { row_version: 43, version_id: 'doc-save-race:43', body_sha256_hex: 'b'.repeat(64) },
      recovery: {
        id: 'recovery-no-base',
        reason_code: 'base_unavailable',
        resolution_state: 'open',
        base: null,
        head_at_creation: { row_version: 43 },
        submitted_body: { storage_object_id: 'storage-recovery', body_sha256_hex: 'a'.repeat(64) },
      },
    };
    updateTowerPgDocMock.mockRejectedValueOnce(recoveryError);

    store.docLocalDraft = { ...recoveryModel, workspace_id: 'workspace-1', document_id: record.record_id };
    expect(store.isSelectedDocDraftReadyForPersistence()).toBe(true);
    await expect(store.saveSelectedDocItem({ autosave: false, preserveRecovery: true })).resolves.toBeNull();

    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({
      base_available: false,
      storage_object_id: expect.any(String),
    });
    expect(updateTowerPgDocMock.mock.calls[0][2]).not.toHaveProperty('lease_token');
    expect(store.docRecovery).toMatchObject({ id: 'recovery-no-base', reason_code: 'base_unavailable' });
    expect(store.docEditAccessState).toBe('recovery');
    expect(store.docEditDraftDirty).toBe(false);

    // Even if ID repair flags another autosave, do not resubmit the same draft.
    store.docEditDraftDirty = true;
    await store.persistSelectedDocDraft();
    await store.saveSelectedDocItem({ autosave: true });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.docEditDraftDirty).toBe(false);

    modelRef.current = richDocContentModel('A newer local recovery edit');
    store.docEditDraftDirty = true;
    await store.persistSelectedDocDraft();
    expect(await getDocumentDraft('workspace-1', 'doc-save-race')).toMatchObject({
      draft_status: 'dirty',
      recovery_id: 'recovery-no-base',
      content: modelRef.current.content,
    });
    updateTowerPgDocMock.mockRejectedValueOnce(recoveryError);
    await store.saveSelectedDocItem({ autosave: true });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    await store.saveSelectedDocItem({ autosave: false, preserveRecovery: true });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(2);
  });

  it('offers explicit discard for an identical recovery without changing the saved document', async () => {
    const model = richDocContentModel('Saved body');
    const { record, store } = createSyncedPgDocSaveStore({
      content: model.content, editorState: model.editor_state, currentModel: model, draftDirty: false,
    });
    const recovery = { id: 'identical-recovery', resolution_state: 'open', base: null,
      submitted_patch: { title: record.title }, head_at_creation: { row_version: 43 } };
    const repaired = structuredClone(model);
    repaired.editor_state.content[0].attrs.fdBlockId = 'new-internal-id';
    getTowerPgDocRecoveryBodyMock.mockResolvedValueOnce({ recovery,
      body: { base64_data: btoa(JSON.stringify({ content_model: repaired })) } });
    await expect(store.openSelectedDocRecoveryDraft(recovery.id)).resolves.toBe(true);
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditAccessMessage).toContain('matches the loaded saved document');
    expect(store.docEditAccessMessage).toContain('discard');
    await store.saveSelectedDocItem({ autosave: true });
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(discardTowerPgDocRecoveryMock).not.toHaveBeenCalled();
    expect(store.docEditAccessState).toBe('recovery');
  });

  it('promotes and discards recoveries through optimistic Tower actions', async () => {
    vi.spyOn(globalThis, 'setInterval').mockReturnValue('recovery-renew-timer');
    releaseTowerPgEditLeaseMock.mockResolvedValue({});
    acquireTowerPgEditLeaseMock.mockResolvedValue({
      lease: { id: 'lease-current', lease_token: 'lease-current-head' },
    });
    getTowerPgDocRecoveryMock.mockResolvedValue({
      recovery: { id: 'recovery-1', resolution_state: 'open' },
      current_head: {
        row_version: 43,
        version_id: 'doc-save-race:43',
        body_sha256_hex: 'b'.repeat(64),
      },
    });
    promoteTowerPgDocRecoveryMock.mockResolvedValue({
      ...acceptedPgDoc(44, 'Recovered body'),
      recovery: { id: 'recovery-1', resolution_state: 'promoted' },
    });
    const { record, store } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docRecovery = { id: 'recovery-1', resolution_state: 'open' };
    store.docLocalDraft = { content: 'Recovered body', title: 'Race document' };

    await expect(store.promoteSelectedDocRecovery()).resolves.toBe(true);
    expect(promoteTowerPgDocRecoveryMock).toHaveBeenCalledWith(
      'workspace-1',
      'doc-save-race',
      'recovery-1',
      {
        row_version: 43,
        base_version_id: 'doc-save-race:43',
        base_body_sha256_hex: 'b'.repeat(64),
        lease_token: 'lease-current-head',
      },
      { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' },
    );
    expect(store.docEditBaseRowVersion).toBe(44);

    store.docRecovery = { id: 'recovery-2', resolution_state: 'open' };
    discardTowerPgDocRecoveryMock.mockResolvedValue({
      recovery: { id: 'recovery-2', resolution_state: 'discarded' },
    });
    store.refreshDocuments = vi.fn();
    await expect(store.discardSelectedDocRecovery()).resolves.toBe(true);
    expect(discardTowerPgDocRecoveryMock).toHaveBeenCalledWith(
      'workspace-1',
      'doc-save-race',
      'recovery-2',
      { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' },
    );
    expect(store.docRecovery).toBeNull();
  });
});

describe('docsManagerMixin canonical row normalization', () => {
  beforeEach(async () => {
    await openWorkspaceDb('npub1signedinactor').open();
    updateTowerPgDocMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deduplicates an immediate unchanged autosave after Tower accepts N+1', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    let resolvePatch;
    updateTowerPgDocMock.mockReturnValueOnce(new Promise((resolve) => { resolvePatch = resolve; }));
    const firstModel = richDocContentModel('One deliberate edit');
    const { store } = createSyncedPgDocSaveStore({ currentModel: firstModel });

    const firstSave = store.saveSelectedDocItem({ autosave: false });
    await vi.waitFor(() => expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1));
    const immediateAutosave = store.saveSelectedDocItem({ autosave: true });
    resolvePatch(acceptedPgDoc(44, firstModel.content));

    await expect(Promise.all([firstSave, immediateAutosave])).resolves.toEqual([
      expect.objectContaining({ version: 44 }),
      expect.objectContaining({ version: 44 }),
    ]);
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.prepareDocumentContentForEnvelope).toHaveBeenCalledTimes(1);
    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditAccessState).not.toBe('conflict');
  });

  it('advances the edit base before the production command reconciliation publishes N+1', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    const savedModel = richDocContentModel('Production command edit');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, savedModel.content));
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: savedModel });
    await upsertDocument(record);

    const service = new TowerSyncService({
      workspaceKey: 'workspace-1',
      ports: {
        prepareCommand(name, input) {
          const descriptor = prepareTowerWorkspaceCommand(store, name, input);
          const reconcile = descriptor.reconcile;
          return {
            ...descriptor,
            async reconcile(acknowledgement) {
              const result = await reconcile(acknowledgement);
              store.documents = [await getDocumentById(record.record_id)];
              store.observeSelectedDocAuthoritativeVersion();
              return result;
            },
          };
        },
      },
    });
    store.commandTowerWorkspace = (name, input, options) => service.command(name, input, options);

    await expect(store.saveSelectedDocItem({ autosave: false })).resolves.toMatchObject({ version: 44 });

    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.docEditAccessState).toBe('editing');
    expect(store.docEditConflict).toBeNull();
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
  });

  it('keeps an accepted N+1 row and edit base when older hydration reaches Dexie later', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    const savedModel = richDocContentModel('Accepted body');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, savedModel.content));
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: savedModel });

    await store.saveSelectedDocItem({ autosave: false });
    await upsertDocument({ ...record, title: 'Stale hydration', content: 'Old body', version: 43 });

    expect(await getDocumentById(record.record_id)).toMatchObject({
      title: 'Race document',
      content: savedModel.content,
      version: 44,
    });
    expect(store.selectedDocument).toMatchObject({ content: savedModel.content, version: 44 });
    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(false);
  });

  it('keeps an accepted N+1 base and complete model when same-version hydration is sparse', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    const savedModel = richDocContentModel('Accepted body before sparse hydration');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, savedModel.content));
    const { record, store } = createSyncedPgDocSaveStore({ currentModel: savedModel });

    await store.saveSelectedDocItem({ autosave: false });
    const accepted = await getDocumentById(record.record_id);
    await upsertDocument({
      ...accepted,
      content_blocks: [],
      editor_state: null,
      content_storage_status: 'remote',
      content_sha256_hex: null,
      pg_canonical_body_sha256_hex: null,
    });
    const reconciled = await getDocumentById(record.record_id);
    store.documents = [reconciled];

    expect(reconciled).toMatchObject({
      version: 44,
      content: savedModel.content,
      content_blocks: savedModel.content_blocks,
      editor_state: savedModel.editor_state,
      content_sha256_hex: 'a'.repeat(64),
      pg_canonical_body_sha256_hex: 'a'.repeat(64),
    });
    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(false);
    expect(store.docEditConflict).toBeNull();
  });

  it('serializes edits entered during a PATCH and saves the follow-up once against N+1', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    let resolveFirstPatch;
    const firstModel = richDocContentModel('First edit');
    const secondModel = richDocContentModel('Second edit entered while saving');
    updateTowerPgDocMock
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirstPatch = resolve; }))
      .mockResolvedValueOnce(acceptedPgDoc(45, secondModel.content));
    const { modelRef, store } = createSyncedPgDocSaveStore({ currentModel: firstModel });

    const firstSave = store.saveSelectedDocItem({ autosave: true });
    await vi.waitFor(() => expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1));
    modelRef.current = secondModel;
    store.docEditDraftDirty = true;
    const queuedSave = store.saveSelectedDocItem({ autosave: true });
    resolveFirstPatch(acceptedPgDoc(44, firstModel.content));

    await expect(Promise.all([firstSave, queuedSave])).resolves.toEqual([
      expect.objectContaining({ version: 44 }),
      expect.objectContaining({ version: 45 }),
    ]);
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(2);
    expect(updateTowerPgDocMock.mock.calls.map((call) => call[2].row_version)).toEqual([43, 44]);
    expect(updateTowerPgDocMock.mock.calls[1][2].summary).toBe(secondModel.content);
    expect(store.selectedDocument).toMatchObject({ content: secondModel.content, version: 45 });
    expect(store.docEditBaseRowVersion).toBe(45);
    expect(store.docEditDraftDirty).toBe(false);
  });

  it('reconciles a successful canonical response without emitting an editor update or duplicating content', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    const model = richDocContentModel('Stable accepted content');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, model.content));
    const { adapter, store } = createSyncedPgDocSaveStore({ currentModel: model });

    await store.saveSelectedDocItem({ autosave: false });

    expect(adapter.setContent).not.toHaveBeenCalled();
    expect(adapter.getContentModel()).toEqual(model);
    expect(store.selectedDocument.content).toBe(model.content);
    expect(store.docEditorContent).toBe(model.content);
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditBaseVersionId).toBe('doc-save-race:44');
    expect(store.docEditBaseBodySha256Hex).toBe('a'.repeat(64));
    expect(await getDocumentDraft('workspace-1', 'doc-save-race')).toBeUndefined();
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(false);
  });

  it('does not save an unchanged PG Markdown hydration with rich ordered-list items', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const source = [
      '1. **Uncertainty:** Sentence ending with punctuation.',
      '2. **Path:** Keep C:\\docs\\draft.md.',
    ].join('\n');
    const hydratedModel = prosemirrorToFlightDeckContentModel(markdownToProseMirrorDoc(source));
    const reopenedModel = createDocumentEditorState({
      content: hydratedModel.content,
      content_blocks: hydratedModel.content_blocks,
      editor_state: null,
      pg_backend: true,
      pg_record_type: 'doc',
    }).contentModel;
    const { store } = createSyncedPgDocSaveStore({
      content: hydratedModel.content,
      currentModel: reopenedModel,
    });

    await expect(store.saveSelectedDocItem({ autosave: true })).resolves.toMatchObject({
      content: hydratedModel.content,
      version: 43,
    });

    expect(reopenedModel.content).toBe(hydratedModel.content);
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(store.prepareDocumentContentForEnvelope).not.toHaveBeenCalled();
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docAutosaveState).toBe('saved');
  });

  it('keeps an unchanged raw 26,706-character body byte-identical through four open/save/reload cycles', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const source = buildSyntheticLongDocumentFixture();
    expect(source).not.toContain('\\');

    for (let cycle = 0; cycle < 4; cycle += 1) {
      const reopened = createDocumentEditorState({
        content: source,
        content_blocks: [],
        content_format: null,
        editor_state: null,
      }).contentModel;
      const { store } = createSyncedPgDocSaveStore({
        content: source,
        currentModel: reopened,
        contentBlocks: [],
        contentFormat: null,
        draftDirty: false,
      });

      await expect(store.saveSelectedDocItem({ autosave: true })).resolves.toMatchObject({
        content: source,
        version: 43,
      });
      expect(store.selectedDocument.content).toBe(source);
      expect(store.selectedDocument.content).toContain('## 12-month implementation timeline');
      expect(store.selectedDocument.content).toContain('TAIL_SENTINEL: synthetic-long-document-complete');
      expect(store.selectedDocument.content).not.toContain('\\');
    }

    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('rebases a clean open editor when a newer authoritative long body arrives', () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const staleModel = richDocContentModel('Stale editor prefix without the timeline');
    const source = buildSyntheticLongDocumentFixture();
    const { adapter, record, store } = createSyncedPgDocSaveStore({
      content: staleModel.content,
      currentModel: staleModel,
      draftDirty: false,
    });
    store.documents = [{
      ...record,
      version: 44,
      content: source,
      content_format: null,
      content_blocks: [],
      editor_state: null,
    }];

    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(true);
    expect(adapter.setContent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'doc' }),
      { emitUpdate: false, preserveSelection: true },
    );
    expect(store.docEditorContent).toBe(source);
    expect(store.docEditorContent).toContain('TAIL_SENTINEL: synthetic-long-document-complete');
    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditConflict).toBeNull();
  });

  it('waits for the typed body hydration before rebasing a newer storage-backed row', () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const staleModel = richDocContentModel('Current hydrated body');
    const source = buildSyntheticLongDocumentFixture();
    const { adapter, record, store } = createSyncedPgDocSaveStore({
      content: staleModel.content,
      currentModel: staleModel,
      draftDirty: false,
    });
    const remote = {
      ...record,
      version: 44,
      content: 'x'.repeat(8_192),
      content_blocks: [],
      editor_state: null,
      content_storage_object_id: 'object-v44',
      content_storage_status: 'remote',
      content_size_bytes: 12_000,
    };
    store.documents = [remote];

    expect(isDocumentContentReadyForEditor(remote)).toBe(false);
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(false);
    expect(adapter.setContent).not.toHaveBeenCalled();
    expect(store.docEditBaseRowVersion).toBe(43);

    const hydrated = {
      ...remote,
      content: source,
      content_storage_status: 'loaded',
    };
    store.documents = [hydrated];
    expect(isDocumentContentReadyForEditor(hydrated)).toBe(true);
    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(true);
    expect(store.docEditorContent).toBe(source);
    expect(store.docEditBaseRowVersion).toBe(44);
  });

  it('treats an encrypted document as editor-ready only when its revision is verified and decrypted', () => {
    const contentModel = richDocContentModel('Body');
    const e1 = { pg_e1: { m_event: { id: 'm-1' } }, content_storage_object_id: null, content_storage_status: 'loaded', ...contentModel };
    expect(isDocumentContentReadyForEditor({ ...e1, e1_state: 'decrypted', e1_revision: { revision_write_uuid: 'r-1' } })).toBe(true);
    for (const state of ['pending', 'locked', 'missing_key', 'unsupported', 'verify_failed']) {
      expect(isDocumentContentReadyForEditor({ ...e1, e1_state: state, e1_revision: null })).toBe(false);
    }
    expect(isDocumentContentReadyForEditor({ ...e1, e1_state: 'decrypted', e1_revision: null })).toBe(false);
    // Quarantined unsigned rows carry a state without E1 metadata.
    expect(isDocumentContentReadyForEditor({ content_storage_object_id: null, e1_state: 'verify_failed' })).toBe(false);
    // Standard documents are unchanged: no storage id is still complete.
    expect(isDocumentContentReadyForEditor({ content_storage_object_id: null, content: 'plain' })).toBe(true);
  });

  it('an encrypted document base identity is its verified revision digest only, failing closed otherwise', () => {
    const digest = 'ab'.repeat(32);
    const contentModel = richDocContentModel('Body');
    const e1 = { record_id: 'doc-e1', version: 1, pg_e1: { m_event: { id: 'm-1' } }, e1_state: 'decrypted', content_storage_status: 'loaded', ...contentModel };
    const verified = documentEditorBaseIdentity({ ...e1, e1_revision: { revision_write_uuid: 'r-1', content_digest: digest }, pg_canonical_body_sha256_hex: null, content_sha256_hex: '' });
    expect(verified).toMatchObject({ base_available: true, base_row_version: 1, base_body_sha256_hex: digest });
    // A stale stored hash never stands in for the verified digest.
    expect(documentEditorBaseIdentity({ ...e1, e1_revision: { revision_write_uuid: 'r-1', content_digest: digest }, pg_canonical_body_sha256_hex: 'cd'.repeat(32) }).base_body_sha256_hex).toBe(digest);
    for (const revision of [{ revision_write_uuid: 'r-1' }, { revision_write_uuid: 'r-1', content_digest: 'not-hex' }, { revision_write_uuid: 'r-1', content_digest: 'ab'.repeat(31) }]) {
      expect(documentEditorBaseIdentity({ ...e1, e1_revision: revision, pg_canonical_body_sha256_hex: 'cd'.repeat(32) })).toMatchObject({ base_available: false, base_body_sha256_hex: null });
    }
    for (const state of ['pending', 'locked', 'verify_failed']) {
      expect(documentEditorBaseIdentity({ ...e1, e1_state: state, e1_revision: { content_digest: digest }, pg_canonical_body_sha256_hex: 'cd'.repeat(32) }).base_available).toBe(false);
    }
    // Standard documents keep their stored canonical hash.
    expect(documentEditorBaseIdentity({ record_id: 'doc', version: 2, content: 'x', pg_canonical_body_sha256_hex: 'ef'.repeat(32) }).base_body_sha256_hex).toBe('ef'.repeat(32));
  });

  it('recognizes explicit local editor models on fresh storage-backed remote rows', () => {
    const contentModel = richDocContentModel('Authoritative local body');
    const base = {
      content: 'Authoritative local body',
      content_storage_object_id: 'object-local',
      content_storage_status: 'remote',
      content_size_bytes: 30_000,
    };

    expect(isDocumentContentReadyForEditor({
      ...base,
      content_blocks: [],
      editor_state: contentModel.editor_state,
    })).toBe(true);
    expect(isDocumentContentReadyForEditor({
      ...base,
      content_blocks: contentModel.content_blocks,
      editor_state: null,
    })).toBe(true);
  });

  it('explicitly preserves a stale dirty buffer as a typed recovery', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const source = buildSyntheticLongDocumentFixture();
    const staleModel = richDocContentModel('Stale editor prefix without the timeline');
    const { record, store } = createSyncedPgDocSaveStore({
      content: staleModel.content,
      currentModel: staleModel,
    });
    const authoritative = {
      ...record,
      version: 44,
      content: source,
      content_format: null,
      content_blocks: [],
    };
    store.documents = [authoritative];

    const recoveryError = new Error('Tower preserved recovery');
    recoveryError.status = 409;
    recoveryError.code = 'document_recovery_created';
    recoveryError.payload = {
      code: 'document_recovery_created',
      current_head: { row_version: 44, version_id: 'doc-save-race:44', body_sha256_hex: 'c'.repeat(64) },
      recovery: {
        id: 'recovery-1',
        reason_code: 'stale_base',
        resolution_state: 'open',
        base: { row_version: 43, version_id: 'doc-save-race:43', body_sha256_hex: 'b'.repeat(64) },
        head_at_creation: { row_version: 44 },
        submitted_body: { storage_object_id: 'storage-recovery', body_sha256_hex: 'a'.repeat(64) },
      },
    };
    updateTowerPgDocMock.mockRejectedValueOnce(recoveryError);

    await expect(store.saveSelectedPgDocItem(authoritative, 'npub1owner', { autosave: false, preserveRecovery: true })).resolves.toBeNull();
    expect(store.docEditConflict).toMatchObject({ baseVersion: 43, currentVersion: 44 });
    expect(store.docEditAccessState).toBe('recovery');
    expect(store.docRecovery).toMatchObject({ id: 'recovery-1', reason_code: 'stale_base' });
    expect(store.prepareDocumentContentForEnvelope).toHaveBeenCalledTimes(1);
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('refuses a changed model whose serialized Markdown drops semantic tail content (autosave=%s)', async (autosave) => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const source = buildSyntheticLongDocumentFixture();
    const full = createDocumentEditorState({ content: source, content_blocks: [] }).contentModel;
    const partialState = { ...full.editor_state, content: full.editor_state.content.slice(0, 10) };
    const partial = prosemirrorToFlightDeckContentModel(partialState);
    const lossy = { ...full, content: partial.content, content_blocks: partial.content_blocks };
    const { record, store } = createSyncedPgDocSaveStore({
      content: source,
      currentModel: lossy,
      contentBlocks: [],
      contentFormat: null,
    });

    await expect(store.saveSelectedPgDocItem(record, 'npub1owner', { autosave })).resolves.toBeNull();
    expect(store.docAutosaveState).toBe('error');
    expect(store.docEditAccessMessage).toContain('complete document');
    if (!autosave) expect(store.error).toContain('complete document');
    expect(store.docEditDraftDirty).toBe(true);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: lossy.content, editor_state: lossy.editor_state });
    expect(store.prepareDocumentContentForEnvelope).not.toHaveBeenCalled();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it.each([false, true].flatMap(autosave => [shortRichDocumentFixture, richBreakDocumentFixture].map(fixture => [autosave, fixture])))('saves complete rich content and reopens it repeatedly (autosave=%s, fixture=%s)', async (autosave, fixture) => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const original = fixture();
    let model = prosemirrorToFlightDeckContentModel(original);
    const markdown = model.content;
    for (let cycle = 0; cycle < 3; cycle++) {
      updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, model.content));
      const { store } = createSyncedPgDocSaveStore({ currentModel: model });
      const saved = await store.saveSelectedDocItem({ autosave });
      expect(saved).toMatchObject({ version: 44, content: markdown, editor_state: model.editor_state });
      expect(store.docAutosaveState).toBe('saved');
      expect(store.docEditDraftDirty).toBe(false);
      expect(store.prepareDocumentContentForEnvelope.mock.calls[0][1]).toMatchObject(model);
      expect(validateDocumentContentModelRoundTrip({ ...saved, editor_state: original })).toEqual({ ok: true });
      // Exercise both rich-state reopen and Markdown-only compatibility reopen.
      expect(createDocumentEditorState(saved).editorState).toEqual(model.editor_state);
      model = createDocumentEditorState({ ...saved, editor_state: null }).contentModel;
      expect(model.content).toBe(markdown);
    }
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(3);
  });

  it('saves a rich list with an insignificant trailing prose space', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const model = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [
      { type: 'bulletList', content: [{ type: 'listItem', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Synthetic prose item. ' }] },
      ] }] },
    ] });
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, model.content));
    const { store } = createSyncedPgDocSaveStore({ currentModel: model });
    await expect(store.saveSelectedDocItem({ autosave: false })).resolves.toMatchObject({ version: 44 });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
  });

  it('saves and persists marked boundary spaces without losing the draft content', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const model = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Label: ', marks: [{ type: 'bold' }] },
        { type: 'text', text: 'Retained body.' },
      ] },
    ] });
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, model.content));
    const { store } = createSyncedPgDocSaveStore({ currentModel: model });
    const saved = await store.saveSelectedDocItem({ autosave: false });
    expect(saved).toMatchObject({ version: 44, content: model.content });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.prepareDocumentContentForEnvelope).toHaveBeenCalledTimes(1);
    const reopened = createDocumentEditorState({ ...saved, editor_state: null }).contentModel;
    expect(reopened.editor_state.content[0].content[0]).toMatchObject({
      text: 'Label: ', marks: [{ type: 'bold' }],
    });
  });

  it('allows a valid intentional deletion because the smaller editor state round-trips completely', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const source = buildSyntheticLongDocumentFixture();
    const deletion = richDocContentModel('Deliberately retained summary');
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, deletion.content));
    const { store } = createSyncedPgDocSaveStore({
      content: source,
      currentModel: deletion,
      contentBlocks: [],
      contentFormat: null,
    });

    await expect(store.saveSelectedDocItem({ autosave: false })).resolves.toMatchObject({
      version: 44,
      content: deletion.content,
    });
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.prepareDocumentContentForEnvelope).toHaveBeenCalledTimes(1);
    expect(store.docEditConflict).toBeNull();
  });

  it('still enters safe conflict when a genuinely newer external row arrives over a dirty draft', () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const { adapter, record, store } = createSyncedPgDocSaveStore();
    store.documents = [{ ...record, version: 44, content: 'Other client body' }];

    expect(store.observeSelectedDocAuthoritativeVersion()).toBe(true);
    expect(store.docEditConflict).toMatchObject({ baseVersion: 43, currentVersion: 44 });
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditAccessState).toBe('recovery');
    expect(adapter.setEditable).toHaveBeenLastCalledWith(true);
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('keeps a long rich document serializable and stable across storage and reopen', () => {
    const editorState = {
      type: 'doc',
      content: Array.from({ length: 500 }, (_, index) => ({
        type: index % 11 === 0 ? 'heading' : 'paragraph',
        attrs: index % 11 === 0
          ? { level: 2, fdBlockId: `long-block-${index}` }
          : { fdBlockId: `long-block-${index}` },
        content: [{ type: 'text', text: `Spiral interview note ${index}: durable rich content with punctuation — and context.` }],
      })),
    };
    const original = prosemirrorToFlightDeckContentModel(editorState);
    const stored = JSON.parse(JSON.stringify({
      record_id: 'doc-long-rich',
      title: 'Spiral AI Grant — Wingman Interview Notes and Proposal Draft',
      ...original,
    }));
    const reopened = createDocumentEditorState(stored).contentModel;

    expect(original.content.length).toBeGreaterThan(25_000);
    expect(reopened.content).toBe(original.content);
    expect(reopened.editor_state).toEqual(editorState);
    expect(reopened.content_blocks).toEqual(original.content_blocks);
  });

  it('uploads document content for envelope storage', async () => {
    prepareStorageObjectMock.mockResolvedValue({ object_id: 'storage-doc-1', upload_url: '' });
    uploadStorageObjectMock.mockResolvedValue({});
    completeStorageObjectMock.mockResolvedValue({});

    const store = createStore({
      workspaceOwnerNpub: 'npub1workspace',
      _resolveDocGroupRef: (value) => String(value || '').trim() || null,
    });
    const contentModel = {
      content: 'Transcript line\n'.repeat(6000),
      content_format: 'block_document_v1',
      content_blocks: [{ id: 'blk-1', type: 'markdown', text: 'Transcript line'.repeat(6000), attrs: {} }],
    };

    const payload = await store.prepareDocumentContentForEnvelope({
      record_id: 'doc-large',
      owner_npub: 'npub1workspace',
      title: 'Transcript',
      write_group_ref: 'group-1',
      shares: [],
    }, contentModel, ['group-1']);

    expect(prepareStorageObjectMock).toHaveBeenCalledWith(expect.objectContaining({
      owner_npub: 'npub1workspace',
      owner_group_id: 'group-1',
      access_group_ids: ['group-1'],
      content_type: DOCUMENT_CONTENT_STORAGE_MIME,
    }));
    expect(uploadStorageObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({ object_id: 'storage-doc-1' }),
      expect.any(Uint8Array),
      DOCUMENT_CONTENT_STORAGE_MIME,
    );
    expect(completeStorageObjectMock).toHaveBeenCalledWith('storage-doc-1', expect.objectContaining({
      size_bytes: expect.any(Number),
      sha256_hex: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(payload.content_storage_object_id).toBe('storage-doc-1');
    expect(payload.content_storage_format).toBe(DOCUMENT_CONTENT_STORAGE_FORMAT);
    expect(payload.content).toHaveLength(8192);
    expect(payload.content_blocks).toEqual([]);
  });

  it('uploads small document content for envelope storage', async () => {
    prepareStorageObjectMock.mockResolvedValue({ object_id: 'storage-small-doc-1', upload_url: '' });
    uploadStorageObjectMock.mockResolvedValue({});
    completeStorageObjectMock.mockResolvedValue({});

    const store = createStore({
      workspaceOwnerNpub: 'npub1workspace',
      _resolveDocGroupRef: (value) => String(value || '').trim() || null,
    });
    const contentModel = {
      content: 'Short note',
      content_format: 'block_document_v1',
      content_blocks: [{ id: 'blk-1', type: 'markdown', text: 'Short note', attrs: {} }],
    };

    const payload = await store.prepareDocumentContentForEnvelope({
      record_id: 'doc-small',
      owner_npub: 'npub1workspace',
      title: 'Small note',
      write_group_ref: 'group-1',
      shares: [],
    }, contentModel, ['group-1']);

    expect(prepareStorageObjectMock).toHaveBeenCalledWith(expect.objectContaining({
      owner_npub: 'npub1workspace',
      content_type: DOCUMENT_CONTENT_STORAGE_MIME,
      file_name: 'Small_note-doc-small.document.json',
    }));
    expect(uploadStorageObjectMock).toHaveBeenCalledWith(
      expect.objectContaining({ object_id: 'storage-small-doc-1' }),
      expect.any(Uint8Array),
      DOCUMENT_CONTENT_STORAGE_MIME,
    );
    expect(payload.content_storage_object_id).toBe('storage-small-doc-1');
    expect(payload.content_storage_format).toBe(DOCUMENT_CONTENT_STORAGE_FORMAT);
    expect(payload.content).toBe('Short note');
    expect(payload.content_blocks).toEqual([]);
  });

  it('builds ProseMirror document content when saving legacy block edits', () => {
    const store = createStore({
      selectedDocType: 'document',
      selectedDocId: 'doc-prose',
      documents: [{
        record_id: 'doc-prose',
        title: 'Legacy block doc',
        content: 'Old body',
        content_blocks: [{ id: 'old-block', type: 'markdown', text: 'Old body', attrs: {} }],
      }],
      docEditorMode: 'block',
      docEditorContent: 'Updated body',
      docEditorBlocks: [{ id: 'block-1', type: 'markdown', text: 'Updated body', attrs: {} }],
    });

    const contentModel = store.buildSelectedDocContentModel();

    expect(contentModel.content_format).toBe(FLIGHTDECK_PROSEMIRROR_CONTENT_FORMAT);
    expect(contentModel.editor_state).toMatchObject({ type: 'doc' });
    expect(contentModel.content).toContain('Updated body');
  });

  it('creates PG documents through Tower without encrypted pending writes', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    prepareTowerPgStorageObjectMock.mockResolvedValue({ object_id: 'storage-pg-doc-1', upload_url: '' });
    uploadStorageObjectMock.mockResolvedValue({});
    completeStorageObjectMock.mockResolvedValue({});
    createTowerPgChannelDocMock.mockResolvedValue({
      doc: {
        id: 'pg-doc-1',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        storage_object_id: 'storage-pg-doc-1',
        title: 'PG document',
        metadata: { thread_id: 'thread-1' },
        row_version: 1,
      },
    });

    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      selectedChannelId: 'channel-1',
      selectedBoardId: '',
      channels: [{ record_id: 'channel-1', scope_id: 'scope-1', scope_l1_id: 'scope-1', record_state: 'active' }],
      getInheritedDirectoryShares: vi.fn(() => []),
      buildDocAccessForScope: vi.fn(() => ({
        scope_id: 'scope-1',
        scope_l1_id: 'scope-1',
        scope_l2_id: null,
        scope_l3_id: null,
        scope_l4_id: null,
        scope_l5_id: null,
        scope_policy_group_ids: null,
        shares: [],
        group_ids: [],
      })),
      refreshDocuments: vi.fn(async function refreshDocuments() {
        this.documents = [{
          record_id: 'pg-doc-1',
          title: 'PG document',
          pg_backend: true,
          pg_channel_id: 'channel-1',
          pg_thread_id: 'thread-1',
        }];
        return this.documents;
      }),
      openDoc: vi.fn(),
    });

    const row = await store.createDocument('PG document', {
      scopeId: 'scope-1',
      channelId: 'channel-1',
      threadId: 'thread-1',
    });

    expect(prepareStorageObjectMock).not.toHaveBeenCalled();
    expect(prepareTowerPgStorageObjectMock).toHaveBeenCalledWith('workspace-1', expect.objectContaining({
      owner_npub: 'npub1pgworkspace',
    }), { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(createTowerPgChannelDocMock).toHaveBeenCalledWith('workspace-1', 'channel-1', expect.objectContaining({
      title: 'PG document',
      storage_object_id: 'storage-pg-doc-1',
      metadata: { thread_id: 'thread-1', mentions: [] },
      mentions: [],
    }), { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(row).toMatchObject({ record_id: 'pg-doc-1', pg_channel_id: 'channel-1', pg_thread_id: 'thread-1' });
    expect(await getPendingWrites()).toEqual([]);
  });

  it('reconciles an accepted PG create when the POST response is lost', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    const accepted = {
      id: 'pg-doc-accepted-after-timeout',
      workspace_id: 'workspace-1',
      scope_id: 'scope-1',
      channel_id: 'channel-1',
      storage_object_id: 'storage-ambiguous-create',
      title: 'Recovered create',
      summary: 'Preserved body',
      metadata: {},
      row_version: 1,
    };
    getTowerPgChannelDocsMock
      .mockResolvedValueOnce({ docs: [] })
      .mockResolvedValueOnce({ docs: [accepted] });
    createTowerPgChannelDocMock.mockRejectedValueOnce(Object.assign(new Error('request timed out'), {
      name: 'TimeoutError',
    }));
    const store = createStore({
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      selectedChannelId: 'channel-1',
      channels: [{ record_id: 'channel-1', scope_id: 'scope-1', scope_l1_id: 'scope-1', record_state: 'active' }],
    });

    const result = await createTowerPgDocFromLocal(store, {
      record_id: 'local-create-id',
      title: 'Recovered create',
      content: 'Preserved body',
      content_storage_object_id: 'storage-ambiguous-create',
      scope_id: 'scope-1',
      scope_l1_id: 'scope-1',
      pg_channel_id: 'channel-1',
    });

    expect(result).toMatchObject({
      record_id: 'pg-doc-accepted-after-timeout',
      content_storage_object_id: 'storage-ambiguous-create',
    });
    expect(createTowerPgChannelDocMock).toHaveBeenCalledTimes(1);
    expect(getTowerPgChannelDocsMock).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a PG create already accepted for the same storage object', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    getTowerPgChannelDocsMock.mockResolvedValueOnce({ docs: [{
      id: 'pg-doc-existing',
      workspace_id: 'workspace-1',
      scope_id: 'scope-1',
      channel_id: 'channel-1',
      storage_object_id: 'storage-create-retry',
      title: 'Existing document',
      summary: 'Existing body',
      metadata: {},
      row_version: 1,
    }] });
    const store = createStore({
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      selectedChannelId: 'channel-1',
      channels: [{ record_id: 'channel-1', scope_id: 'scope-1', scope_l1_id: 'scope-1', record_state: 'active' }],
    });

    const result = await createTowerPgDocFromLocal(store, {
      record_id: 'local-retry-id',
      title: 'Existing document',
      content: 'Existing body',
      content_storage_object_id: 'storage-create-retry',
      scope_id: 'scope-1',
      scope_l1_id: 'scope-1',
      pg_channel_id: 'channel-1',
    });

    expect(result.record_id).toBe('pg-doc-existing');
    expect(createTowerPgChannelDocMock).not.toHaveBeenCalled();
  });

  it('keeps offline-created PG documents local and editable until Tower accepts them', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });
    isTowerPgBackendModeMock.mockReturnValue(true);
    prepareTowerPgStorageObjectMock.mockResolvedValue({ object_id: 'storage-pg-doc-local', upload_url: '' });
    uploadStorageObjectMock.mockResolvedValue({});
    completeStorageObjectMock.mockResolvedValue({});
    createTowerPgChannelDocMock.mockRejectedValueOnce(new Error('offline'));

    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      selectedChannelId: 'channel-1',
      selectedBoardId: '',
      channels: [{ record_id: 'channel-1', scope_id: 'scope-1', scope_l1_id: 'scope-1', record_state: 'active' }],
      getInheritedDirectoryShares: vi.fn(() => []),
      buildDocAccessForScope: vi.fn(() => ({
        scope_id: 'scope-1',
        scope_l1_id: 'scope-1',
        scope_l2_id: null,
        scope_l3_id: null,
        scope_l4_id: null,
        scope_l5_id: null,
        scope_policy_group_ids: null,
        shares: [],
        group_ids: [],
      })),
      refreshDocuments: vi.fn(async function refreshDocuments() {
        return this.documents;
      }),
      openDoc: vi.fn(function openDoc(recordId) {
        this.selectedDocType = 'document';
        this.selectedDocId = recordId;
      }),
    });

    const row = await store.createDocument('Offline PG document', {
      scopeId: 'scope-1',
      channelId: 'channel-1',
      threadId: 'thread-1',
    });

    expect(row).toMatchObject({
      pg_backend: true,
      pg_record_type: 'doc',
      sync_status: 'failed',
      pg_channel_id: 'channel-1',
      pg_thread_id: 'thread-1',
    });
    expect(store.error).toBe('PG document saved locally. Reconnect to sync it.');
    expect(await getPendingWrites()).toEqual([]);

    store.docEditorTitle = 'Offline PG document edited';
    store.docEditorBlocks = [{ id: 'block-1', type: 'markdown', text: 'Edited while offline', attrs: {} }];
    const edited = await store.saveSelectedDocItem({ autosave: false });

    expect(edited).toMatchObject({
      record_id: row.record_id,
      title: 'Offline PG document edited',
      content: 'Edited while offline',
      sync_status: 'failed',
      pg_backend: true,
    });
    expect(createTowerPgChannelDocMock).toHaveBeenCalledTimes(1);
    expect(await getPendingWrites()).toEqual([]);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
    createTowerPgChannelDocMock.mockResolvedValueOnce({
      doc: {
        id: 'pg-doc-accepted',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        storage_object_id: 'storage-pg-doc-local',
        title: 'Offline PG document synced',
        metadata: { thread_id: 'thread-1' },
        row_version: 1,
      },
    });

    store.docEditorTitle = 'Offline PG document synced';
    store.docEditorBlocks = [{ id: 'block-1', type: 'markdown', text: 'Synced after reconnect', attrs: {} }];
    const accepted = await store.saveSelectedDocItem({ autosave: false });

    expect(accepted).toMatchObject({
      record_id: 'pg-doc-accepted',
      title: 'Offline PG document synced',
      sync_status: 'synced',
      pg_backend: true,
    });
    expect(await getDocumentById(row.record_id)).toBeUndefined();
    expect(await getDocumentById('pg-doc-accepted')).toMatchObject({
      title: 'Offline PG document synced',
      content: 'Synced after reconnect',
    });
    expect(store.selectedDocId).toBe('pg-doc-accepted');
    expect(store.documents.map((document) => document.record_id)).toEqual(['pg-doc-accepted']);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
  });

  it('preserves the local draft and refuses to overwrite Tower after a stale row_version conflict', async () => {
    const wsDb = openWorkspaceDb('npub1signedinactor');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    prepareTowerPgStorageObjectMock
      .mockResolvedValueOnce({ object_id: 'storage-pg-doc-first', upload_url: '' });
    uploadStorageObjectMock.mockResolvedValue({});
    completeStorageObjectMock.mockResolvedValue({});
    const stale = new Error('Tower PG API 409 PATCH https://tower.example/docs/doc-1: {"code":"stale_row_version"}');
    stale.status = 409;
    stale.responseText = '{"code":"stale_row_version"}';
    updateTowerPgDocMock.mockRejectedValueOnce(stale);

    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      documents: [{
        record_id: 'doc-1',
        owner_npub: 'npub1pgworkspace',
        title: 'Original title',
        content: 'Original body',
        content_blocks: [{ id: 'block-1', type: 'markdown', text: 'Original body', attrs: {} }],
        scope_id: 'scope-1',
        scope_l1_id: 'scope-1',
        pg_backend: true,
        pg_record_type: 'doc',
        pg_channel_id: 'channel-1',
        sync_status: 'synced',
        record_state: 'active',
        version: 1,
      }],
      selectedDocType: 'document',
      selectedDocId: 'doc-1',
      pgEditLeaseSessions: {
        'document:doc-1': { lease: { lease_token: 'lease-token' } },
      },
      docEditAccessState: 'editing',
      docEditDraftDirty: true,
      docEditBaseRecordId: 'doc-1',
      docEditBaseRowVersion: 1,
      docEditBaseAvailable: true,
      docEditBaseBodySha256Hex: 'b'.repeat(64),
      docEditBaseVersionId: 'doc-1:1',
      docRichEditorAdapter: { setEditable: vi.fn() },
      refreshDocuments: vi.fn(async function refreshDocuments() {
        this.patchDocumentLocal({
          ...this.documents.find((item) => item.record_id === 'doc-1'),
          title: 'Server title',
          content: 'Server body',
          sync_status: 'synced',
          version: 2,
        });
        return this.documents;
      }),
    });
    store.docEditorTitle = 'Edited title';
    store.docEditorBlocks = [{ id: 'block-1', type: 'markdown', text: 'Edited body', attrs: {} }];

    await expect(store.saveSelectedDocItem({ autosave: false })).rejects.toBe(stale);

    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({ row_version: 1 });
    expect(store.selectedDocument).toMatchObject({ title: 'Server title', content: 'Server body', version: 2 });
    expect(store.docEditorTitle).toBe('Edited title');
    expect(store.docEditorBlocks).toEqual([{ id: 'block-1', type: 'markdown', text: 'Edited body', attrs: {} }]);
    expect(store.docEditAccessState).toBe('recovery');
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docAutosaveState).toBe('error');
  });

  it('loads PG document versions from the typed Tower route', async () => {
    isTowerPgBackendModeMock.mockReturnValue(true);
    getTowerPgDocVersionsMock.mockResolvedValue({
      versions: [
        {
          version: 2,
          title: 'PG document v2',
          updated_at: '2026-06-15T01:00:00.000Z',
          content: {
            content: 'Updated body',
            content_format: 'block_document_v1',
            content_blocks: [{ id: 'block-1', type: 'markdown', text: 'Updated body', attrs: {} }],
          },
        },
        {
          version: 1,
          title: 'PG document v1',
          updated_at: '2026-06-15T00:00:00.000Z',
          content: {
            content: 'Initial body',
            content_format: 'block_document_v1',
            content_blocks: [{ id: 'block-0', type: 'markdown', text: 'Initial body', attrs: {} }],
          },
        },
      ],
    });
    const store = createStore({
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      selectedDocId: 'doc-1',
      selectedDocType: 'document',
      documents: [{ record_id: 'doc-1', title: 'PG document', pg_backend: true, record_state: 'active' }],
      syncRoute: vi.fn(),
    });

    await store.openDocVersioning();

    expect(getTowerPgDocVersionsMock).toHaveBeenCalledWith('workspace-1', 'doc-1', {
      baseUrl: 'https://tower.example',
      appNpub: 'flightdeck_pg',
      limit: 50,
    });
    expect(store.docVersionHistory.map((version) => version.version)).toEqual([2, 1]);
    expect(store.docVersionHistory[0]).toMatchObject({
      title: 'PG document v2',
      content: 'Updated body',
      content_format: 'block_document_v1',
    });
    expect(store.docVersioningPreviewHtml).toContain('Updated body');
  });

  it('preserves non-writable delivery groups in canonical document rows', () => {
    const store = createStore();

    const normalized = store.normalizeDocumentRowGroupRefs({
      group_ids: ['g-allowed', 'g-hidden'],
      scope_policy_group_ids: ['g-allowed', 'g-hidden'],
      write_group_id: 'g-hidden',
      shares: [
        { type: 'group', group_id: 'g-allowed', access: 'write' },
        { type: 'group', group_id: 'g-hidden', access: 'write' },
        { type: 'person', person_npub: 'npub1friend', via_group_id: 'g-hidden', access: 'read' },
      ],
    });

    expect(normalized.group_ids).toEqual(['g-allowed', 'g-hidden']);
    expect(normalized.scope_policy_group_ids).toEqual(['g-allowed', 'g-hidden']);
    expect(normalized.shares).toHaveLength(3);
  });

  it('preserves non-writable delivery groups in canonical directory rows', () => {
    const store = createStore();

    const normalized = store.normalizeDirectoryRowGroupRefs({
      group_ids: ['g-allowed', 'g-hidden'],
      scope_policy_group_ids: ['g-hidden'],
      shares: [
        { type: 'group', group_id: 'g-allowed', access: 'write' },
        { type: 'group', group_id: 'g-hidden', access: 'read' },
      ],
    });

    expect(normalized.group_ids).toEqual(['g-hidden', 'g-allowed']);
    expect(normalized.scope_policy_group_ids).toEqual(['g-hidden']);
    expect(normalized.shares).toHaveLength(2);
    });
  });

  it('creates PG document comments through Tower and replaces the optimistic row', async () => {
    const wsDb = openWorkspaceDb('pg-doc-comment-create');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    createTowerPgDocCommentMock.mockResolvedValue({
      comment: {
        id: 'pg-comment-1',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        doc_id: 'doc-1',
        body: 'Doc comment',
        metadata: {
          anchor_block_id: 'block-1',
          anchor_line_number: 5,
          anchor_end_line_number: 6,
          anchor_quote: 'Selected\nquote',
          anchor_start_offset: 12,
          anchor_end_offset: 28,
          comment_status: 'open',
        },
        row_version: 1,
      },
    });

    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      documents: [{
        record_id: 'doc-1',
        owner_npub: 'npub1pgworkspace',
        title: 'Doc',
        content: 'Body',
        scope_id: 'scope-1',
        scope_l1_id: 'scope-1',
        pg_backend: true,
        pg_record_type: 'doc',
        pg_channel_id: 'channel-1',
        sync_status: 'synced',
        record_state: 'active',
      }],
      selectedDocId: 'doc-1',
      selectedDocType: 'document',
      docComments: [],
      docCommentAudioDrafts: [],
      docCommentAnchorBlockId: 'block-1',
      docCommentAnchorLine: 5,
      docCommentAnchorEndLine: 6,
      docCommentAnchorQuote: 'Selected\nquote',
      docCommentAnchorStartOffset: 12,
      docCommentAnchorEndOffset: 28,
      newDocCommentBody: 'Doc comment',
      scheduleStorageImageHydration: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    await store.addDocComment();

    expect(createTowerPgDocCommentMock).toHaveBeenCalledWith('workspace-1', 'doc-1', {
      body: 'Doc comment',
      mentions: [],
      metadata: {
        anchor_block_id: 'block-1',
        anchor_line_number: 5,
        anchor_end_line_number: 6,
        anchor_quote: 'Selected\nquote',
        anchor_start_offset: 12,
        anchor_end_offset: 28,
        client_record_id: expect.any(String),
        comment_status: 'open',
        mentions: [],
      },
    }, { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(store.docComments).toHaveLength(1);
    expect(store.docComments[0]).toMatchObject({
      record_id: 'pg-comment-1',
      target_record_id: 'doc-1',
      anchor_block_id: 'block-1',
      anchor_line_number: 5,
      anchor_end_line_number: 6,
      anchor_quote: 'Selected\nquote',
      pg_backend: true,
      pg_record_type: 'doc_comment',
    });
    expect(store.selectedDocCommentId).toBe('pg-comment-1');
  });

  it('creates PG document comment replies with parent_comment_id', async () => {
    const wsDb = openWorkspaceDb('pg-doc-comment-reply-create');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    createTowerPgDocCommentMock.mockResolvedValue({
      comment: {
        id: 'pg-reply-1',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        doc_id: 'doc-1',
        parent_comment_id: 'root-1',
        body: 'Reply',
        metadata: {
          anchor_block_id: 'block-1',
          anchor_line_number: 5,
          anchor_end_line_number: 6,
          anchor_quote: 'Selected\nquote',
          anchor_start_offset: 12,
          anchor_end_offset: 28,
          comment_status: 'open',
        },
        row_version: 1,
      },
    });
    const rootComment = {
      record_id: 'root-1',
      target_record_id: 'doc-1',
      target_record_family_hash: recordFamilyHash('document'),
      parent_comment_id: null,
      anchor_block_id: 'block-1',
      anchor_line_number: 5,
      anchor_end_line_number: 6,
      anchor_quote: 'Selected\nquote',
      anchor_start_offset: 12,
      anchor_end_offset: 28,
      pg_metadata: {
        anchor_block_id: 'block-1',
        anchor_line_number: 5,
        anchor_end_line_number: 6,
        anchor_quote: 'Selected\nquote',
        anchor_start_offset: 12,
        anchor_end_offset: 28,
        comment_status: 'open',
      },
      body: 'Root',
      comment_status: 'open',
      record_state: 'active',
      updated_at: '2026-06-01T00:00:00.000Z',
    };

    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      documents: [{
        record_id: 'doc-1',
        owner_npub: 'npub1pgworkspace',
        title: 'Doc',
        content: 'Body',
        scope_id: 'scope-1',
        scope_l1_id: 'scope-1',
        pg_backend: true,
        pg_record_type: 'doc',
        pg_channel_id: 'channel-1',
        sync_status: 'synced',
        record_state: 'active',
      }],
      selectedDocId: 'doc-1',
      selectedDocType: 'document',
      selectedDocCommentId: 'root-1',
      docComments: [rootComment],
      docCommentReplyAudioDrafts: [],
      newDocCommentReplyBody: 'Reply',
      scheduleStorageImageHydration: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    await store.addDocCommentReply();

    expect(createTowerPgDocCommentMock).toHaveBeenCalledWith('workspace-1', 'doc-1', {
      body: 'Reply',
      parent_comment_id: 'root-1',
      mentions: [],
      metadata: {
        anchor_block_id: 'block-1',
        anchor_line_number: 5,
        anchor_end_line_number: 6,
        anchor_quote: 'Selected\nquote',
        anchor_start_offset: 12,
        anchor_end_offset: 28,
        client_record_id: expect.any(String),
        comment_status: 'open',
        mentions: [],
      },
    }, { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(store.docComments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        record_id: 'pg-reply-1',
        parent_comment_id: 'root-1',
        body: 'Reply',
        pg_record_type: 'doc_comment',
      }),
    ]));
  });

  it('resolves PG document comments through Tower', async () => {
    const wsDb = openWorkspaceDb('pg-doc-comment-status');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocCommentMock.mockResolvedValue({
      comment: {
        id: 'root-1',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        doc_id: 'doc-1',
        parent_comment_id: null,
        body: 'Root',
        metadata: {
          anchor_block_id: 'block-1',
          anchor_line_number: 5,
          anchor_quote: 'Selected quote',
          anchor_start_offset: 12,
          anchor_end_offset: 26,
          comment_status: 'resolved',
        },
        row_version: 2,
      },
    });
    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      documents: [{ record_id: 'doc-1', pg_backend: true, pg_channel_id: 'channel-1', record_state: 'active' }],
      selectedDocId: 'doc-1',
      selectedDocType: 'document',
      selectedDocCommentId: 'root-1',
      docComments: [{
        record_id: 'root-1',
        target_record_id: 'doc-1',
        parent_comment_id: null,
        body: 'Root',
        anchor_block_id: 'block-1',
        anchor_line_number: 5,
        anchor_quote: 'Selected quote',
        anchor_start_offset: 12,
        anchor_end_offset: 26,
        pg_metadata: {
          anchor_block_id: 'block-1',
          anchor_line_number: 5,
          anchor_quote: 'Selected quote',
          anchor_start_offset: 12,
          anchor_end_offset: 26,
          comment_status: 'open',
        },
        comment_status: 'open',
        record_state: 'active',
        version: 1,
      }],
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    await store.setDocCommentStatus('root-1', 'resolved');

    expect(updateTowerPgDocCommentMock).toHaveBeenCalledWith('workspace-1', 'doc-1', 'root-1', {
      comment_status: 'resolved',
      row_version: 1,
    }, { baseUrl: 'https://tower.example', appNpub: 'flightdeck_pg' });
    expect(store.docComments[0]).toMatchObject({
      record_id: 'root-1',
      comment_status: 'resolved',
      anchor_quote: 'Selected quote',
      anchor_start_offset: 12,
      anchor_end_offset: 26,
      version: 2,
    });
  });

  it('hides only resolved roots and preserves replies and active block counts', () => {
    const store = createStore({ docCommentFilter: 'open', docComments: [
      { record_id: 'active', anchor_line_number: 5, comment_status: 'open' },
      { record_id: 'resolved', anchor_line_number: 5, comment_status: 'resolved' },
      { record_id: 'reply', parent_comment_id: 'resolved', body: 'Kept reply' },
    ] });
    expect(store.getRootDocComments().map(row => row.record_id)).toEqual(['active']);
    expect(store.getRootDocComments('resolved').map(row => row.record_id)).toEqual(['resolved']);
    expect(store.getDocCommentReplies('resolved')).toHaveLength(1);
    expect(store.getDocCommentsForBlock({ start_line: 5, end_line: 5 })).toHaveLength(1);
    expect(store.getRootDocComments('all')).toHaveLength(2);
  });

  it('keeps the active thread on a denied status write and retains a newer draft after delayed acceptance', async () => {
    const wsDb = openWorkspaceDb('pg-doc-comment-status-race'); await wsDb.open();
    isTowerPgBackendModeMock.mockReturnValue(true);
    const root = { record_id: 'old', target_record_id: 'doc-1', body: 'old thread', version: 1, comment_status: 'open' };
    const store = createStore({
      currentWorkspace: { workspaceId: 'workspace-1', workspaceOwnerNpub: 'npub1pgworkspace', directHttpsUrl: 'https://tower.example', appNpub: 'flightdeck_pg' },
      documents: [{ record_id: 'doc-1', pg_backend: true, record_state: 'active' }], selectedDocId: 'doc-1', selectedDocType: 'document',
      docComments: [root], selectedDocCommentId: 'old', scheduleDocCommentConnectorUpdate: vi.fn(),
    });
    updateTowerPgDocCommentMock.mockRejectedValueOnce(new Error('stale row version'));
    await store.setDocCommentStatus('old', 'resolved');
    expect(store.getRootDocComments()).toEqual([root]);
    expect(store.selectedDocCommentId).toBe('old');
    let accept;
    updateTowerPgDocCommentMock.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    const pending = store.setDocCommentStatus('old', 'resolved');
    await vi.waitFor(() => expect(accept).toBeTypeOf('function'));
    store.selectedDocCommentId = 'new'; store.newDocCommentReplyBody = 'new reply draft';
    store.docCommentAnchorQuote = 'new selection';
    accept({ comment: { id: 'old', workspace_id: 'workspace-1', doc_id: 'doc-1', body: 'old thread', metadata: { comment_status: 'resolved' }, row_version: 2 } });
    await pending;
    expect(store.selectedDocCommentId).toBe('new');
    expect(store.newDocCommentReplyBody).toBe('new reply draft');
    expect(store.docCommentAnchorQuote).toBe('new selection');
    expect(store.getRootDocComments()).toHaveLength(0);
    expect(store.getRootDocComments('resolved')).toHaveLength(1);
  });

  it('removes PG document comment threads through Tower', async () => {
    const wsDb = openWorkspaceDb('pg-doc-comment-delete');
    await wsDb.open();
    await Promise.all(wsDb.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    deleteTowerPgDocCommentMock.mockResolvedValue({
      comment: {
        id: 'root-1',
        workspace_id: 'workspace-1',
        scope_id: 'scope-1',
        channel_id: 'channel-1',
        doc_id: 'doc-1',
        parent_comment_id: null,
        body: 'Root',
        metadata: { comment_status: 'open' },
        record_state: 'deleted',
        row_version: 2,
      },
    });
    const store = createStore({
      workspaceOwnerNpub: 'npub1signedinactor',
      backendUrl: 'https://tower.example',
      currentWorkspace: {
        workspaceId: 'workspace-1',
        workspaceOwnerNpub: 'npub1pgworkspace',
        directHttpsUrl: 'https://tower.example',
        appNpub: 'flightdeck_pg',
      },
      documents: [{ record_id: 'doc-1', pg_backend: true, pg_channel_id: 'channel-1', record_state: 'active' }],
      selectedDocId: 'doc-1',
      selectedDocType: 'document',
      selectedDocCommentId: 'root-1',
      docComments: [
        {
          record_id: 'root-1',
          target_record_id: 'doc-1',
          parent_comment_id: null,
          body: 'Root',
          comment_status: 'open',
          record_state: 'active',
          version: 1,
        },
        {
          record_id: 'reply-1',
          target_record_id: 'doc-1',
          parent_comment_id: 'root-1',
          body: 'Reply',
          comment_status: 'open',
          record_state: 'active',
          version: 1,
        },
      ],
      clearDocCommentConnector: vi.fn(),
      scheduleDocCommentConnectorUpdate: vi.fn(),
    });

    await store.removeDocComment('root-1');

    expect(deleteTowerPgDocCommentMock).toHaveBeenCalledWith('workspace-1', 'doc-1', 'root-1', {
      rowVersion: 1,
      baseUrl: 'https://tower.example',
      appNpub: 'flightdeck_pg',
    });
    expect(store.docComments.every((comment) => comment.record_state === 'deleted')).toBe(true);
    expect(store.selectedDocCommentId).toBeNull();
  });

describe('lock-managed checkout state helpers', () => {
  it('treats an expired lease as not held', () => {
    expect(isCheckoutHeld({
      state: 'checked_out',
      checkout_id: 'checkout-1',
      lease_expires_at: '2026-04-24T00:00:00.000Z',
    }, Date.parse('2026-04-24T00:00:01.000Z'))).toBe(false);
  });
});

describe('offline document safety and asynchronous identity', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('offline-document-safety');
    await db.open();
    await Promise.all(db.tables.map((table) => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('preserves the complete persisted rich draft and canonical body through failed loading, save and recovery', async () => {
    const draft = prosemirrorToFlightDeckContentModel({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'Rich draft survives', marks: [{ type: 'bold' }] },
    ] }] });
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: draft });
    await upsertDocument(record);
    store.docRichEditorAdapter = null;
    store.docEditorContentModel = draft;
    store.docEditorProseMirrorState = draft.editor_state;
    store.docEditorContent = draft.content;
    store.docEditorBlocks = draft.content_blocks;
    store.docSavedSnapshot = structuredClone(record);
    store.scheduleDocAutosave = vi.fn();
    await store.persistSelectedDocDraft();
    const loader = await import('../src/docs/editor/lazy-tiptap-editor.js');
    const load = vi.spyOn(loader, 'loadTiptapEditorAdapter').mockRejectedValue(new Error('missing module'));
    const element = {};
    await store.mountDocRichEditor(element);
    expect(await store.saveSelectedDocItem()).toBeNull();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: draft.content, editor_state: draft.editor_state });
    expect(await getDocumentById(record.record_id)).toMatchObject({ content: record.content, version: record.version });
    load.mockResolvedValue({ createTiptapEditorAdapter: options => ({
      getContentModel: () => createDocumentEditorState(options.document).contentModel,
    }) });
    await store.mountDocRichEditor(element, { retry: true });
    expect(store.docEditorContentModel.editor_state).toEqual(draft.editor_state);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ editor_state: draft.editor_state });
    expect(await getDocumentById(record.record_id)).toMatchObject({ content: record.content });
  });

  it('edits a complete cached body offline, reloads its separate draft, and requires an explicit resume', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ draftDirty: false });
    await upsertDocument(record);
    store.docSavedSnapshot = structuredClone(record);
    store.docEditAccessState = 'ready';
    expect(store.isSelectedDocRichEditorEditable()).toBe(true);
    expect(store.handleDocRichEditIntent()).toBe(true);
    expect(store.docEditAccessState).toBe('offline');
    modelRef.current = richDocContentModel('Offline words');
    store.syncDocRichEditorContentModel();
    store.docEditDraftDirty = true;
    await store.saveSelectedDocItem();
    expect(store.docAutosaveState).toBe('device');
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(await getDocumentById(record.record_id)).toMatchObject({ content: 'Original body', version: 43 });
    const draft = await getDocumentDraft('workspace-1', record.record_id);
    expect(draft).toMatchObject({ content: 'Offline words', base_row_version: 43,
      base_body_sha256_hex: 'b'.repeat(64), base_document: { content: 'Original body' } });
    const reopened = createSyncedPgDocSaveStore({ draftDirty: false }).store;
    reopened.docEditorContent = record.content;
    await reopened.restoreSelectedDocDraft(record, { generation: 0 });
    expect(reopened.docEditorContent).toBe('Original body');
    expect(reopened.docEditDraftDirty).toBe(false);
    reopened.readSelectedDocSavedVersion();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Offline words' });
    reopened.docDraftChoice = draft;
    await reopened.resumeSelectedDocDraft();
    expect(reopened.docEditorContent).toBe('Offline words');
    expect(reopened.docEditDraftDirty).toBe(true);
  });

  it('requires a choice for an empty conflicting draft and preserves intentional deletion', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docEditorContent = record.content;
    await upsertDocumentDraft({ workspace_id: 'workspace-1', document_id: record.record_id,
      ...richDocContentModel(''), title: record.title, base_available: true, base_row_version: 42,
      base_body_sha256_hex: 'c'.repeat(64), draft_status: 'dirty' });
    await store.restoreSelectedDocDraft(record, { generation: 0 });
    expect(store.docEditorContent).toBe('Original body');
    expect(store.isSelectedDocRichEditorEditable()).toBe(false);
    expect(store.docDraftChoice.content).toBe('');
    await store.resumeSelectedDocDraft();
    expect(store.docEditorContent).toBe('');
    expect(store.docEditAccessState).toBe('recovery');
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: '' });
  });

  it.each([false, true])('acquires the lease then compares the reconnect head (changed=%s)', async (changed) => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Offline draft') });
    store.docEditAccessState = 'offline';
    store.scheduleDocAutosave = vi.fn();
    const order = [];
    store.beginSelectedDocLeaseAcquisition = vi.fn(async () => { order.push('lease'); return true; });
    store.hydrateSelectedDocWithRetry = vi.fn(async () => { order.push('head'); return {
      ...record, version: changed ? 44 : 43,
      pg_canonical_version_id: changed ? 'other:44' : record.pg_canonical_version_id,
    }; });
    store.saveSelectedDocItem = vi.fn(async () => { order.push('save'); return true; });
    await store.reconnectSelectedDocDraft();
    expect(order).toEqual(changed ? ['head'] : ['head', 'lease', 'head', 'save']);
    if (changed) {
      expect(store.docEditAccessState).toBe('conflict');
      expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Offline draft' });
      expect(store.docEditBaseRowVersion).toBe(43);
    }
  });

  it('never downgrades a good Dexie body when failed hydration sees stale in-memory preview', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: false });
    await upsertDocument(record);
    store.documents = [{ ...record, content: 'Preview', content_blocks: [], editor_state: null,
      content_storage_status: 'remote' }];
    store.prefetchFlightDeckDoc = vi.fn().mockRejectedValue(new Error('offline'));
    const hydrated = await store.hydrateSelectedDocWithRetry(record.record_id, { delays: [0] });
    expect(hydrated.content).toBe('Original body');
    expect(await getDocumentById(record.record_id)).toMatchObject({ content_storage_status: 'loaded' });
  });

  it.each(['navigation', 'typing', 'return'])('keeps a recovery response scoped to its submitted generation during %s', async (kind) => {
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Submitted') });
    let reject;
    updateTowerPgDocMock.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const saving = store.saveSelectedDocItem();
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
    if (kind === 'navigation') {
      store.documents.push({ ...record, record_id: 'other' });
      store.selectedDocId = 'other';
      store.docEditAccessGeneration++;
    } else if (kind === 'return') store.docEditAccessGeneration++;
    modelRef.current = richDocContentModel('Later words');
    store.docEditDraftDirty = true;
    const error = new Error('preserved');
    error.code = 'document_recovery_created';
    error.payload = { recovery: { id: 'recovery-submitted', submitted_body: {} }, current_head: { row_version: 44 } };
    reject(error);
    await saving;
    expect(store.docEditDraftDirty).toBe(true);
    if (kind === 'typing') {
      expect(store.docRecovery.id).toBe('recovery-submitted');
      expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Later words', draft_status: 'dirty' });
    } else {
      expect(store.docRecovery).toBeFalsy();
      expect(await getDocumentDraft('workspace-1', 'other')).toBeUndefined();
    }
  });

  it('snapshots every save base field before uploading and preserves the canonical cache during upload', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Submitted') });
    await upsertDocument(record);
    let upload;
    store.prepareDocumentContentForEnvelope = vi.fn(() => new Promise(resolve => { upload = resolve; }));
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, 'Submitted'));
    const saving = store.saveSelectedDocItem();
    await vi.waitFor(() => expect(upload).toBeTypeOf('function'));
    store.docEditBaseVersionId = 'unrelated';
    store.docEditBaseBodySha256Hex = 'c'.repeat(64);
    expect(await getDocumentById(record.record_id)).toMatchObject({ content: 'Original body' });
    upload({ content_storage_object_id: 'storage-submitted', content_sha256_hex: 'a'.repeat(64) });
    await saving;
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({ row_version: 43,
      base_version_id: 'doc-save-race:43', base_body_sha256_hex: 'b'.repeat(64), lease_token: 'lease-token' });
  });

  it.each(['hydrate-first', 'draft-first'])('mounts a consistent current snapshot after delayed module import (%s)', async (order) => {
    const loader = await import('../src/docs/editor/lazy-tiptap-editor.js');
    let imported;
    vi.spyOn(loader, 'loadTiptapEditorAdapter').mockImplementation(() => new Promise(resolve => { imported = resolve; }));
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docRichEditorAdapter = null;
    store.docEditorContent = 'Preview';
    const mounting = store.mountDocRichEditor({});
    const saved = richDocContentModel('Complete saved body');
    const draft = richDocContentModel('Resumed draft');
    const snapshots = order === 'hydrate-first' ? [saved, draft] : [draft, saved];
    for (const model of snapshots) {
      store.docEditorContent = model.content;
      store.docEditorBlocks = model.content_blocks;
      store.docEditorProseMirrorState = model.editor_state;
    }
    const factory = vi.fn(options => ({ getContentModel: () => createDocumentEditorState(options.document).contentModel }));
    imported({ createTiptapEditorAdapter: factory });
    await mounting;
    const options = factory.mock.calls[0][0];
    expect(options.document.content).toBe(snapshots[1].content);
    expect(options.document.editor_state).toBe(options.editorState);
    expect(options.document.record_id).toBe(record.record_id);
  });
});

describe('reconnect freshness barrier', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('reconnect-freshness');
    await db.open();
    await Promise.all(db.tables.map(table => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('does not submit after a failed forced head request even with a complete cached body', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Offline draft') });
    await upsertDocument(record);
    store.beginSelectedDocLeaseAcquisition = vi.fn(async () => true);
    store.prefetchFlightDeckDoc = vi.fn().mockResolvedValue(record);
    getTowerPgDocBodyMock.mockRejectedValue(new Error('unreachable'));
    store.saveSelectedDocItem = vi.fn();
    expect(await store.reconnectSelectedDocDraft()).toBe(false);
    expect(store.prefetchFlightDeckDoc).not.toHaveBeenCalled();
    expect(getTowerPgDocBodyMock).toHaveBeenCalledWith('workspace-1', record.record_id, expect.any(Object));
    expect(store.saveSelectedDocItem).not.toHaveBeenCalled();
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docReconnectCheck).toBeNull();
    store.docsEditorOpen = true;
    store.scheduleDocLocalDraftPersistence = vi.fn();
    store.scheduleDocAutosave();
    expect(store.docAutosaveTimer).toBeFalsy();
    // A new keystroke/manual save must not bypass the failed verification.
    store.saveSelectedDocItem = docsManagerMixin.saveSelectedDocItem;
    updateTowerPgDocMock.mockReset();
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(store.docNeedsHeadCheck).toBe(true);
  });

  it('suppresses typing autosave and manual save throughout a slow head check', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Offline draft') });
    store.docsEditorOpen = true;
    store.scheduleDocLocalDraftPersistence = vi.fn();
    store.beginSelectedDocLeaseAcquisition = vi.fn(async () => true);
    let finish;
    store.hydrateSelectedDocWithRetry = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const reconnect = store.reconnectSelectedDocDraft();
    expect(await store.reconnectSelectedDocDraft()).toBe(false);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    store.scheduleDocAutosave();
    expect(store.docAutosaveTimer).toBeFalsy();
    expect(await store.saveSelectedDocItem()).toBeNull();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    finish(null);
    expect(await reconnect).toBe(false);
    expect(store.docEditDraftDirty).toBe(true);
    expect(record.content).toBe('Original body');
  });
});

describe('canonical document command cache isolation', () => {
  it('never writes a working body or rollback into the canonical cache before acceptance', () => {
    const descriptor = prepareTowerWorkspaceCommand({}, 'document.update', {
      document: { record_id: 'draft-command', content: 'Working body', pg_editor_workspace: 'workspace-a' },
      previousDocument: { record_id: 'draft-command', content: 'Saved body' },
    });
    expect(descriptor.optimistic).toBeUndefined();
    expect(descriptor.fail).toBeUndefined();
  });
  it('does not reconcile an old workspace response into the current workspace database', async () => {
    const descriptor = prepareTowerWorkspaceCommand({ getSelectedDocWorkspaceId: () => 'workspace-b' }, 'document.update', {
      document: { record_id: 'draft-command', pg_editor_workspace: 'workspace-a' },
    });
    const accepted = { record_id: 'draft-command', content: 'Accepted body' };
    expect(await descriptor.reconcile(accepted)).toBe(accepted);
  });
});

 describe('durable wiki creation retries', () => {
  it('reuses a persisted upload after reload and never recreates a renamed or unavailable accepted ID', async () => {
    const db = openWorkspaceDb(`wiki-retry-${crypto.randomUUID()}`); await db.open();
    isTowerPgBackendModeMock.mockReturnValue(true);
    const accepted = { id: 'wiki-durable-target', workspace_id: 'workspace-1', scope_id: 'scope-1', channel_id: 'channel-1', storage_object_id: 'wiki-upload', title: 'Created page', row_version: 1 };
    const options = { scopeId: 'scope-1', channelId: 'channel-1', open: false, throwOnError: true, wikiCreationKey: 'actor-source-destination-title', wikiSourceId: 'source', wikiActorId: 'actor' };
    const make = () => createStore({
      workspaceOwnerNpub: 'npub1owner',
      currentWorkspace: { workspaceId: 'workspace-1', workspaceOwnerNpub: 'npub1owner', directHttpsUrl: 'https://tower.example', appNpub: 'flightdeck_pg' },
      selectedChannelId: 'channel-1', channels: [{ record_id: 'channel-1', scope_id: 'scope-1' }],
      getInheritedDirectoryShares: () => [], buildDocAccessForScope: () => ({ scope_id: 'scope-1', shares: [], group_ids: [] }),
      prepareDocumentContentForEnvelope: vi.fn(async () => ({ content_storage_object_id: 'wiki-upload' })),
      refreshDocuments: vi.fn(),
    });
    const first = make();
    createTowerPgChannelDocMock.mockRejectedValueOnce(new Error('Offline'));
    await expect(first.createDocument('Created page', options)).rejects.toThrow('Offline');
    const resumed = make();
    getTowerPgChannelDocsMock.mockResolvedValue({ docs: [accepted] });
    const recovered = await resumed.createDocument('Created page', options);
    expect(recovered.record_id).toBe(accepted.id);
    expect(resumed.prepareDocumentContentForEnvelope).not.toHaveBeenCalled();
    expect(createTowerPgChannelDocMock).toHaveBeenCalledTimes(1);
    await upsertDocument({ ...recovered, title: 'Renamed', pg_channel_id: 'moved-channel' });
    expect((await make().createDocument('Created page', options)).title).toBe('Renamed');
    await upsertDocument({ ...recovered, record_state: 'deleted' });
    await expect(make().createDocument('Created page', options)).rejects.toThrow('ID will not be replaced');
    expect(createTowerPgChannelDocMock).toHaveBeenCalledTimes(1);
    const savedSource = { record_id: 'source', content: '[Original](wiki:wiki-durable-target)' };
    await resumed.completeWikiCreationsForSavedDocument(savedSource, 'different-actor');
    expect(await openWikiCreationJournal().get(options.wikiCreationKey)).toBeTruthy();
    await resumed.completeWikiCreationsForSavedDocument(savedSource, 'actor');
    expect(await openWikiCreationJournal().get(options.wikiCreationKey)).toBeUndefined();
    const fresh = make();
    fresh.prepareDocumentContentForEnvelope.mockResolvedValue({ content_storage_object_id: 'wiki-new-upload' });
    getTowerPgChannelDocsMock.mockResolvedValue({ docs: [] });
    createTowerPgChannelDocMock.mockResolvedValueOnce({ doc: { ...accepted, id: 'new-deliberate-page', storage_object_id: 'wiki-new-upload' } });
    expect((await fresh.createDocument('Created page', options)).record_id).toBe('new-deliberate-page');
    expect(createTowerPgChannelDocMock).toHaveBeenCalledTimes(2);
    expect(savedSource.content).toContain('wiki:wiki-durable-target');
  });
 });

 it('persists a delayed move acknowledgement only in the captured workspace database', async () => {
  const origin = openWorkspaceDb(`move-origin-${crypto.randomUUID()}`); await origin.open();
  const writeOrigin = captureDocumentUpsert();
  const other = openWorkspaceDb(`move-other-${crypto.randomUUID()}`); await other.open();
  await writeOrigin({ record_id: 'moved-only-in-origin', title: 'Moved', pg_channel_id: 'destination', scope_id: 'destination-scope' });
  expect(await getDocumentById('moved-only-in-origin')).toBeUndefined();
  await origin.open();
  expect(await origin.documents.get('moved-only-in-origin')).toMatchObject({ pg_channel_id: 'destination' });
  origin.close();
 });

 it('refreshes a cached moved document location by ID without overwriting a dirty draft or adding Back history', async () => {
  isTowerPgBackendModeMock.mockReturnValue(true);
  let finish;
  const store = createStore({ documents: [{ record_id: 'cached-moved', pg_channel_id: 'old-channel', content: 'Cached' }], selectedChannelId: 'old-channel',
    hydrateSelectedDocWithRetry: vi.fn(() => new Promise(resolve => { finish = resolve; })),
    selectPgChannelContext: vi.fn(), applySelectedDocAuthoritativeContent: vi.fn() });
  store.openDoc('cached-moved');
  expect(store.selectedDocId).toBe('cached-moved');
  store.docEditDraftDirty = true; store.docEditorContent = 'Keep my draft';
  finish({ record_id: 'cached-moved', pg_channel_id: 'current-channel', scope_id: 'current-scope', title: 'Renamed', content: 'Fresh' });
  await vi.waitFor(() => expect(store.selectPgChannelContext).toHaveBeenCalledWith('current-channel', { preserveDetail: true }));
  expect(store.syncRoute).toHaveBeenCalledWith(true);
  expect(store.docEditorContent).toBe('Keep my draft'); expect(store.applySelectedDocAuthoritativeContent).not.toHaveBeenCalled();
 });

describe('document canvas link departure', () => {
  it('checkpoints before opening the canvas and refuses another workspace', async () => {
    const target = { opener: {}, location: { href: 'about:blank' }, close: vi.fn() };
    const open = vi.fn(() => target);
    vi.stubGlobal('window', { open });
    let done;
    const store = {
      currentWorkspace: { workspaceId: 'one' }, selectedDocId: 'source',
      docEditDraftDirty: true,
      persistSelectedDocDraft: vi.fn(() => new Promise(resolve => { done = resolve; })),
    };
    try {
      const pending = docsManagerMixin.openDocCanvasLink.call(store, 'https://example.com/canvas.html?workspaceid=one&canvasid=canvas');
      expect(open).toHaveBeenCalledOnce();
      expect(target.location.href).toBe('about:blank');
      done({ document_id: 'source' });
      expect(await pending).toBe(true);
      expect(target.location.href).toContain('canvasid=canvas');
      expect(await docsManagerMixin.openDocCanvasLink.call(store, 'https://example.com/canvas.html?workspaceid=other&canvasid=canvas')).toBe(false);
      expect(open).toHaveBeenCalledOnce();
      expect(store.error).toContain('another workspace');
    } finally { vi.unstubAllGlobals(); }
  });
  it('closes the reserved tab after a failed draft checkpoint or changed visit', async () => {
    const target = { location: {}, close: vi.fn() };
    vi.stubGlobal('window', { open: () => target });
    const store = { currentWorkspace: { workspaceId: 'one' }, selectedDocId: 'source', docEditDraftDirty: true,
      persistSelectedDocDraft: async () => null };
    try {
      expect(await docsManagerMixin.openDocCanvasLink.call(store, 'https://example.com/canvas.html?workspaceid=one&canvasid=canvas')).toBe(false);
      expect(target.close).toHaveBeenCalledOnce();
      expect(store.error).toContain('preserve');
      store.persistSelectedDocDraft = async () => { store.selectedDocId = 'other'; return {}; };
      expect(await docsManagerMixin.openDocCanvasLink.call(store, 'https://example.com/canvas.html?workspaceid=one&canvasid=canvas')).toBe(false);
      expect(target.close).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });
});

it('document record discovery excludes instruction actors and rejects stale workspace results', async () => {
  vi.stubGlobal('location', { origin: 'https://example.com' });
  let finish;
  const publish = vi.fn();
  const store = {
    currentWorkspace: { workspaceId: 'one' }, selectedDocId: 'source',
    searchMentions: () => [{ type: 'agent', id: 'agent', label: 'Agent' }, { type: 'person', id: 'person', label: 'Person' }, { type: 'doc', id: 'page', label: 'Page' }, { type: 'chat', id: 'thread-id', label: 'Thread' }],
    _canvasReferenceCatalog: { read: () => new Promise(resolve => { finish = resolve; }) },
  };
  try {
    const pending = docsManagerMixin.searchDocRecordLinks.call(store, 'Page', publish);
    await Promise.resolve(); await Promise.resolve();
    expect(publish).toHaveBeenCalledWith({ choices: [{ type: 'doc', id: 'page', label: 'Page' }, { type: 'chat', id: 'thread-id', label: 'Thread' }], message: '' });
    store.currentWorkspace = { workspaceId: 'two' };
    finish([{ canvas_id: 'canvas', title: 'Page' }]);
    expect(await pending).toEqual([]);
  } finally { vi.unstubAllGlobals(); }
});

describe('explicit document device takeover', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('document-device-takeover');
    await db.open();
    await Promise.all(db.tables.map(table => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    acquireTowerPgEditLeaseMock.mockReset();
    updateTowerPgDocMock.mockReset();
    releaseTowerPgEditLeaseMock.mockReset().mockResolvedValue({});
    getTowerPgEditLeaseMock.mockReset().mockResolvedValue({ lease: null });
    vi.spyOn(globalThis, 'setInterval').mockReturnValue('takeover-renew-timer');
  });

  function takeoverStore() {
    const state = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('My older unsaved draft') });
    const { record, store } = state;
    store.session = { npub: 'npub1same-user' };
    store.docEditAccessState = 'blocked';
    store.docEditLeaseInfo = { id: 'observed-device-lease', holder_actor_npub: store.session.npub };
    store.pgEditLeaseSessions[`document:${record.record_id}`] = {
      editorSessionId: 'this-editor', documentProtocolSupported: true,
      inspectedLease: store.docEditLeaseInfo,
    };
    return state;
  }

  it('offers explicit takeover of another writer without bypassing protocol or offline checks', () => {
    const { store, record } = takeoverStore();
    store.docEditLeaseInfo.holder_actor_npub = 'npub1another-writer';
    expect(store.canTakeOverSelectedDocEditing()).toBe(true);
    store.pgEditLeaseSessions[`document:${record.record_id}`].documentProtocolSupported = false;
    expect(store.canTakeOverSelectedDocEditing()).toBe(false);
    store.pgEditLeaseSessions[`document:${record.record_id}`].documentProtocolSupported = true;
    // Concurrent sessions have no takeover, unless this workspace resolved to exclusive sessions (encrypted/unknown).
    store.pgEditLeaseSessions[`document:${record.record_id}`].documentConcurrentSupported = true;
    expect(store.canTakeOverSelectedDocEditing()).toBe(false);
    store.pgEditLeaseSessions[`document:${record.record_id}`].documentExclusiveOnly = true;
    expect(store.canTakeOverSelectedDocEditing()).toBe(true);
    vi.stubGlobal('navigator', { onLine: false });
    try { expect(store.canTakeOverSelectedDocEditing()).toBe(false); }
    finally { vi.unstubAllGlobals(); }
  });

  it('preserves divergent content as a separate recovery before taking over and loading remote title/body/base', async () => {
    const { store, record, adapter } = takeoverStore();
    const order = [];
    updateTowerPgDocMock.mockImplementationOnce(async (_workspace, _id, body) => {
      order.push('recovery');
      expect(body).toMatchObject({ base_available: false, title: 'Race document', summary: 'My older unsaved draft' });
      throw Object.assign(new Error('recovery'), { status: 409, code: 'document_recovery_created', payload: {
        recovery: { id: 'preserved-older-draft' },
      } });
    });
    const head = { row_version: 44, body_sha256_hex: 'a'.repeat(64) };
    acquireTowerPgEditLeaseMock.mockImplementationOnce(async (_workspace, body) => {
      order.push('takeover');
      expect(body).toMatchObject({ takeover: true, expected_lease_id: 'observed-device-lease' });
      return { document_edit_protocol: 'document_edit_session_v1', canonical_version: head,
        lease: { id: 'takeover-lease', lease_token: 'new-authority', editor_session_id: body.editor_session_id } };
    });
    const remote = { ...record, ...richDocContentModel('Latest remote body'), title: 'Latest remote title', version: 44,
      pg_canonical_body_sha256_hex: head.body_sha256_hex, content_storage_status: 'loaded' };
    store.hydrateSelectedDocWithRetry = vi.fn(async () => { order.push('fresh-body'); return remote; });
    const api = await import('../src/api.js');
    api.renewTowerPgEditLease.mockResolvedValueOnce({ lease: { id: 'takeover-lease', lease_token: 'new-authority' } });
    expect(await store.takeOverSelectedDocEditing()).toBe(true);
    expect(order).toEqual(['recovery', 'takeover', 'fresh-body']);
    expect(store.docEditorTitle).toBe('Latest remote title');
    expect(store.docEditorContent).toBe('Latest remote body');
    expect(store.docEditBaseRowVersion).toBe(44);
    expect(store.docEditBaseBodySha256Hex).toBe('a'.repeat(64));
    expect(store.docEditDraftDirty).toBe(false);
    expect(store.docEditAccessState).toBe('editing');
    expect(adapter.setEditable).toHaveBeenLastCalledWith(true);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeUndefined();
  });

  it('aborts takeover if the older local draft cannot be acknowledged as a cloud recovery', async () => {
    const { store, record } = takeoverStore();
    updateTowerPgDocMock.mockRejectedValueOnce(new Error('offline'));
    expect(await store.takeOverSelectedDocEditing()).toBe(false);
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditorContent).not.toBe('Latest remote body');
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'My older unsaved draft' });
  });

  it('keeps the older recovery and local draft when the latest body cannot load after takeover', async () => {
    const { store, record, adapter } = takeoverStore();
    updateTowerPgDocMock.mockRejectedValueOnce(Object.assign(new Error('recovery'), { status: 409, code: 'document_recovery_created',
      payload: { recovery: { id: 'preserved-older-draft' } } }));
    acquireTowerPgEditLeaseMock.mockImplementationOnce(async (_workspace, body) => ({
      document_edit_protocol: 'document_edit_session_v1', canonical_version: { row_version: 44, body_sha256_hex: 'a'.repeat(64) },
      lease: { id: 'takeover-lease', lease_token: 'new-authority', editor_session_id: body.editor_session_id },
    }));
    store.hydrateSelectedDocWithRetry = vi.fn(async () => null);
    expect(await store.takeOverSelectedDocEditing()).toBe(false);
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docEditBaseRowVersion).toBe(43);
    expect(adapter.setContent).not.toHaveBeenCalled();
    expect(adapter.setEditable).toHaveBeenLastCalledWith(false);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'My older unsaved draft', recovery_id: 'preserved-older-draft' });
    expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledWith('workspace-1', 'takeover-lease', { lease_token: 'new-authority' }, expect.any(Object));
  });

  it('does not silently resume a superseded editor, including offline', async () => {
    const { store, record } = takeoverStore();
    store.pgEditLeaseSessions[`document:${record.record_id}`].superseded = true;
    expect(await store.beginSelectedDocLeaseAcquisition()).toBe(false);
    expect(acquireTowerPgEditLeaseMock).not.toHaveBeenCalled();
    expect(store.docEditAccessState).toBe('blocked');
    expect(store.docEditDraftDirty).toBe(true);
  });
});

describe('document checkpoint retry and lifecycle flush', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('document-cloud-retry');
    await db.open();
    await Promise.all(db.tables.map(table => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
    updateTowerPgDocMock.mockReset();
    releaseTowerPgEditLeaseMock.mockReset().mockResolvedValue({});
  });

  it('retains prepared object identity and a newer local draft when a cloud checkpoint fails, then schedules retry', async () => {
    const { store, record, modelRef } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('First cloud submission') });
    store.scheduleDocAutosave = vi.fn();
    updateTowerPgDocMock.mockImplementationOnce(async () => {
      modelRef.current = richDocContentModel('Fresh typing during failed request');
      store.docEditorTitle = 'Fresh rename';
      throw new Error('connection lost');
    });
    await expect(store.saveSelectedDocItem({ autosave: true })).rejects.toThrow('connection lost');
    const local = await getDocumentDraft('workspace-1', record.record_id);
    expect(local).toMatchObject({ title: 'Fresh rename', content: 'Fresh typing during failed request',
      base_row_version: 43, submitted_storage_object_id: `storage-${'First cloud submission'.length}`,
      submitted_body_sha256_hex: 'a'.repeat(64) });
    expect(store.docEditDraftDirty).toBe(true);
    expect(store.docAutosaveState).toBe('error');
    expect(store.scheduleDocAutosave).toHaveBeenCalledWith({ retry: true });
    expect(record.content).toBe('Original body');
  });

  it('attempts a dirty cloud flush before hidden release without reacquiring or restoring hidden editing', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel('Leaving draft') });
    let finish;
    store.saveSelectedDocItem = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    expect(store.handleDocEditLeaseLifecycleExit()).toBe(true);
    expect(store.docEditAccessState).toBe('ready');
    await vi.waitFor(() => expect(store.saveSelectedDocItem).toHaveBeenCalledWith({ autosave: true }));
    expect(releaseTowerPgEditLeaseMock).not.toHaveBeenCalled();
    expect(store.pgEditLeaseSessions[`document:${record.record_id}`].lease.lease_token).toBe('lease-token');
    finish(null);
    await vi.waitFor(() => expect(releaseTowerPgEditLeaseMock).toHaveBeenCalledTimes(1));
    expect(store.docEditAccessState).toBe('ready');
    expect(store.docRichEditorAdapter.setEditable).toHaveBeenLastCalledWith(false);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ content: 'Leaving draft' });
  });
});

it('does not release replacement authority when an older document close waited for its save', async () => {
  isTowerPgBackendModeMock.mockReturnValue(true);
  releaseTowerPgEditLeaseMock.mockReset();
  const { store, record } = createSyncedPgDocSaveStore();
  let finish;
  const oldSave = new Promise(resolve => { finish = resolve; });
  store.pgDocSavePromises = { [record.record_id]: oldSave };
  store.pgEditLeaseSessions[`document:${record.record_id}`].editorSessionId = 'old-visit';
  const closing = store.releaseSelectedDocLeaseWhenSafe(record);
  store.pgEditLeaseSessions[`document:${record.record_id}`] = {
    editorSessionId: 'new-visit', lease: { id: 'replacement', lease_token: 'replacement-token' },
  };
  finish(null);
  expect(await closing).toBe(false);
  expect(releaseTowerPgEditLeaseMock).not.toHaveBeenCalled();
  expect(store.pgEditLeaseSessions[`document:${record.record_id}`].lease.lease_token).toBe('replacement-token');
});

it('cancels an old queued save instead of executing it in another actor/origin with the same document UUID', async () => {
  isTowerPgBackendModeMock.mockReturnValue(true);
  const { store } = createSyncedPgDocSaveStore();
  store.session = { npub: 'first-actor' };
  let finish;
  store.saveSelectedPgDocItem = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const first = store.saveSelectedDocItem();
  const second = store.saveSelectedDocItem();
  await vi.waitFor(() => expect(store.saveSelectedPgDocItem).toHaveBeenCalledTimes(1));
  store.session = { npub: 'second-actor' };
  store.currentWorkspace = { ...store.currentWorkspace, directHttpsUrl: 'https://second-origin.example' };
  finish(null);
  await Promise.all([first, second]);
  expect(store.saveSelectedPgDocItem).toHaveBeenCalledTimes(1);
});

describe('document latest-version review and common-base merge', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('document-review');
    await db.open();
    await Promise.all(db.tables.map(table => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
  });

  function reviewStore({ base = 'First paragraph\n\nSecond paragraph', local = 'My first paragraph\n\nSecond paragraph', remote = 'First paragraph\n\nTheir second paragraph' } = {}) {
    const fixture = createSyncedPgDocSaveStore({ version: 6, content: base, currentModel: richDocContentModel(local) });
    const { store, record, modelRef, adapter } = fixture;
    Object.assign(record, richDocContentModel(base));
    store.docEditorContent = local;
    store.docSavedSnapshot = structuredClone(record);
    store.docEditBaseContentSignature = documentContentSignature(record);
    store.getEffectiveDocShares = () => [];
    store.beginSelectedDocLeaseAcquisition = vi.fn(async () => true);
    adapter.setContent.mockImplementation(state => { modelRef.current = prosemirrorToFlightDeckContentModel(state); });
    const head = { ...record, ...richDocContentModel(remote), version: 8,
      pg_canonical_version_id: `${record.record_id}:8`, pg_canonical_body_sha256_hex: 'c'.repeat(64),
      content_sha256_hex: 'c'.repeat(64), content_storage_object_id: 'remote-v8', pg_canonical_storage_object_id: 'remote-v8' };
    store.hydrateSelectedDocWithRetry = vi.fn(async () => structuredClone(head));
    return { ...fixture, head };
  }

  it('detects v6 draft versus v8 on save without uploading or replacing local content', async () => {
    const { store, modelRef, record } = reviewStore();
    await store.saveSelectedDocItem();
    expect(store.docEditConflict).toMatchObject({ baseVersion: 6, currentVersion: 8 });
    expect(store.docEditBaseRowVersion).toBe(6);
    expect(modelRef.current.content).toContain('My first paragraph');
    expect(store.prepareDocumentContentForEnvelope).not.toHaveBeenCalled();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ base_row_version: 6, content: modelRef.current.content });
  });

  it('accepts latest only after explicit dirty confirmation and creates no version', async () => {
    const { store, head, record, modelRef } = reviewStore();
    expect(await store.reviewSelectedDocChanges()).toBe(true);
    expect(store.docReview.result.diff.some(p => p.added || p.removed)).toBe(true);
    expect(await store.applySelectedDocReview('accept')).toBe(false);
    store.docReview.confirmReplace = true;
    expect(await store.applySelectedDocReview('accept')).toBe(true);
    expect(store.docEditBaseRowVersion).toBe(8);
    expect(modelRef.current.content).toBe(head.content);
    expect(await getDocumentDraft('workspace-1', record.record_id)).toBeFalsy();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(store.docEditDraftDirty).toBe(false);
    const copies = await getPreservedDocumentDraftCopies('workspace-1', record.record_id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ base_row_version: 6 });
    expect(copies[0].content).toContain('My first paragraph');
    await store.persistSelectedDocDraft();
    await store.clearSelectedDocDraft();
    expect(await getPreservedDocumentDraftCopies('workspace-1', record.record_id)).toHaveLength(1);
    await store.resumeSelectedDocPreservedCopy(copies[0]);
    expect(modelRef.current.content).toContain('My first paragraph');
    expect(store.docEditBaseRowVersion).toBe(6);
  });

  it('previews independent merges, persists them across reload and publishes v9 once', async () => {
    const { store, record, modelRef } = reviewStore();
    await store.reviewSelectedDocChanges();
    expect(store.docReview.result.unresolved).toBe(0);
    expect(await store.applySelectedDocReview('merge')).toBe(true);
    expect(modelRef.current.content).toContain('My first paragraph');
    expect(modelRef.current.content).toContain('Their second paragraph');
    expect(store.docEditBaseRowVersion).toBe(8);
    expect(store.docMergePending).toBe(true);
    const draft = await getDocumentDraft('workspace-1', record.record_id);
    expect(draft).toMatchObject({ merge_pending: true, base_row_version: 8, review_original: { base_row_version: 6 } });
    store.docsEditorOpen = true;
    store.scheduleDocAutosave();
    expect(store.docAutosaveTimer).toBeFalsy();
    await store.saveSelectedDocItem({ autosave: true });
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(9, modelRef.current.content));
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(updateTowerPgDocMock.mock.calls[0][2]).toMatchObject({ row_version: 8, base_body_sha256_hex: 'c'.repeat(64) });
    store.hydrateSelectedDocWithRetry = vi.fn(async () => store.selectedDocument);
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.docEditBaseRowVersion).toBe(9);
  });

  it('requires overlap choices and retains them when review is closed and reopened', async () => {
    const { store, modelRef } = reviewStore({ base: 'old', local: 'mine', remote: 'theirs' });
    await store.reviewSelectedDocChanges();
    expect(store.docReview.result.unresolved).toBeGreaterThan(0);
    expect(await store.applySelectedDocReview('merge')).toBe(false);
    for (const conflict of store.docReview.result.conflicts) await store.resolveSelectedDocMerge(conflict.id, 'local');
    expect(store.docReview.result.unresolved).toBe(0);
    await store.closeSelectedDocReview();
    expect(modelRef.current.content).toBe('mine');
    await store.reviewSelectedDocChanges();
    expect(store.docReview.result.unresolved).toBe(0);
    expect(await store.applySelectedDocReview('merge')).toBe(true);
    expect(modelRef.current.content).toBe('mine');
  });

  it.each(['accept', 'merge'])('rechecks remote during %s and preserves earlier resolution work', async action => {
    const { store, head, record, modelRef } = reviewStore();
    await store.reviewSelectedDocChanges();
    store.docReview.confirmReplace = true;
    const v10 = { ...head, version: 10, pg_canonical_version_id: `${record.record_id}:10` };
    store.hydrateSelectedDocWithRetry.mockResolvedValue(v10);
    expect(await store.applySelectedDocReview(action)).toBe(false);
    expect(modelRef.current.content).toContain('My first paragraph');
    expect(store.docEditBaseRowVersion).toBe(6);
    expect((await getDocumentDraft('workspace-1', record.record_id)).review_state.head.version).toBe(8);
    await store.reviewSelectedDocChanges();
    expect(store.docReview.head.version).toBe(10);
    expect(store.docReviewPrevious[0].content).toContain('My first paragraph');
    expect(store.docReviewPrevious[0].content).toContain('Their second paragraph');
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('preserves an edited merge when latest advances again before publication', async () => {
    const { store, head, modelRef, record } = reviewStore();
    await store.reviewSelectedDocChanges();
    await store.applySelectedDocReview('merge');
    modelRef.current = richDocContentModel(`${modelRef.current.content}\n\nMy resolution edit`);
    store.hydrateSelectedDocWithRetry.mockResolvedValue({ ...head, version: 9, pg_canonical_version_id: `${record.record_id}:9` });
    await store.saveSelectedDocItem();
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
    expect(store.docEditConflict.currentVersion).toBe(9);
    const draft = await getDocumentDraft('workspace-1', record.record_id);
    expect(draft.content).toContain('My resolution edit');
    expect(draft.base_row_version).toBe(8);
    expect(draft.review_original.base_row_version).toBe(6);
  });

  it('refuses automatic merge without a verified common base', async () => {
    const { store } = reviewStore();
    store.docSavedSnapshot = null;
    store.docEditBaseAvailable = false;
    await store.reviewSelectedDocChanges();
    expect(store.docReview.input.base).toBeNull();
    expect(await store.applySelectedDocReview('merge')).toBe(false);
    expect(updateTowerPgDocMock).not.toHaveBeenCalled();
  });

  it('retains local and review work when latest cannot be read', async () => {
    const { store, record } = reviewStore();
    await store.reviewSelectedDocChanges();
    store.docReview.confirmReplace = true;
    store.hydrateSelectedDocWithRetry.mockResolvedValue(null);
    expect(await store.applySelectedDocReview('accept')).toBe(false);
    expect(store.docNeedsHeadCheck).toBe(true);
    expect((await getDocumentDraft('workspace-1', record.record_id)).content).toContain('My first paragraph');
    expect(store.docReview.head.version).toBe(8);
  });

  it('ignores fresh-head completion after navigation without losing the old draft', async () => {
    const { store, record } = reviewStore();
    let finish;
    store.hydrateSelectedDocWithRetry.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const checking = store.checkSelectedDocLatest();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    store.docEditAccessGeneration++;
    store.selectedDocId = 'another-document';
    finish({ ...record, version: 8 });
    expect(await checking).toBeNull();
    expect(await getDocumentDraft('workspace-1', record.record_id)).toMatchObject({ base_row_version: 6 });
  });
});

it('archives both a merged draft and its original common-base draft when accepting another head', async () => {
  const db = openWorkspaceDb('accepted-merged-original'); await db.open();
  await Promise.all(db.tables.map(table => table.clear()));
  const { preserveDocumentDraftCopy, deleteDocumentDraft } = await import('../src/db.js');
  await upsertDocumentDraft({ workspace_id: 'workspace', document_id: 'doc', content: 'merged local',
    base_row_version: 8, review_original: { content: 'original local', base_row_version: 6 } });
  await preserveDocumentDraftCopy(await getDocumentDraft('workspace', 'doc'));
  await deleteDocumentDraft('workspace', 'doc');
  const [copy] = await getPreservedDocumentDraftCopies('workspace', 'doc');
  expect(copy.content).toBe('merged local');
  expect(copy.review_original).toMatchObject({ content: 'original local', base_row_version: 6 });
});

describe('detached document publication recovery', () => {
  beforeEach(async () => {
    const db = openWorkspaceDb('detached-doc-manager'); await db.open();
    await Promise.all(db.tables.map(table => table.clear()));
    isTowerPgBackendModeMock.mockReturnValue(true);
  });

  async function detach(store, record) {
    const { consumeThreadDocDetaches } = await import('../src/docs/publication-holds.js');
    const { getWorkspaceDb } = await import('../src/db.js');
    const database = getWorkspaceDb();
    store.__detachVersion = Number(store.__detachVersion || 0) + 2;
    const row = { id: 'thread', workspace_id: store.getSelectedDocWorkspaceId(), row_version: store.__detachVersion - 1,
      metadata: { ambulando_thread_artefacts: { version: 1, items: [{ kind: 'doc', id: record.record_id }] } } };
    await database.transaction('rw', database.sync_state, () => consumeThreadDocDetaches(database, row, {
      ...row, row_version: store.__detachVersion, metadata: { ambulando_thread_artefacts: { version: 1, items: [] } },
    }));
    return store.refreshSelectedDocPublicationHold();
  }

  it('blocks autosave, lifecycle publication and global Docs reopen while retaining a resumable draft', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    store.docsEditorOpen = true;
    await store.persistSelectedDocDraft();
    await detach(store, record);
    const save = vi.spyOn(store, 'saveSelectedPgDocItem');
    expect(await store.saveSelectedDocItem({ autosave: true })).toBeNull();
    store.handleDocEditLeaseLifecycleExit();
    await store.docLeaseLifecycleExitPromise;
    const { store: reopened } = createSyncedPgDocSaveStore({ draftDirty: false });
    await reopened.restoreSelectedDocDraft(record, { generation: reopened.docEditAccessGeneration });
    expect(reopened.docDraftChoice).toBeTruthy();
    await reopened.resumeSelectedDocDraft();
    expect(await reopened.saveSelectedDocItem({ autosave: true })).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(reopened.docPublicationHold?.generation).toBeTruthy();
    expect((await reopened.getPreservedDocDraft()).content).toBeTruthy();
  });

  it('requires labelled explicit Save and releases only the generation actually reviewed', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    await store.persistSelectedDocDraft();
    await detach(store, record);
    expect(await store.saveSelectedDocItem()).toBeNull();
    store.saveSelectedPgDocItem = vi.fn(async () => { store.docEditDraftDirty = false; return { ...record, sync_status: 'synced' }; });
    expect(await store.saveDetachedDocExplicitly()).toBeTruthy();
    expect(store.docPublicationHold).toBeNull();
    expect(await store.getPreservedDocDraft()).toBeFalsy();
  });

  it('refuses stale explicit discard after a renewed detach and keeps the draft', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    await store.persistSelectedDocDraft();
    const old = await detach(store, record);
    await detach(store, record);
    expect(await store.discardSelectedDocDraft({ publicationHoldGeneration: old.generation })).toBe(false);
    expect(await store.getPreservedDocDraft()).toBeTruthy();
  });
  it('rechecks a queued autosave after a canonical detach arrives', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    let finish;
    store.pgDocSavePromises = { [record.record_id]: new Promise(resolve => { finish = resolve; }) };
    store.saveSelectedPgDocItem = vi.fn();
    const queued = store.saveSelectedDocItem({ autosave: true });
    await detach(store, record);
    finish(null);
    expect(await queued).toBeNull();
    expect(store.saveSelectedPgDocItem).not.toHaveBeenCalled();
    expect(await store.getPreservedDocDraft()).toBeTruthy();
  });

  it('does not reset another account/database editor after discard hydration finishes late', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    await store.persistSelectedDocDraft();
    const hold = await detach(store, record);
    store.hydrateSelectedDocWithRetry = vi.fn(async () => {
      const database = openWorkspaceDb('detached-doc-other-account'); await database.open();
      await Promise.all(database.tables.map(table => table.clear()));
      store.session = { npub: 'other-account' };
      store.currentWorkspace = { ...store.currentWorkspace };
      store.docEditorTitle = 'Other account draft';
      await upsertDocumentDraft({ workspace_id: store.getSelectedDocWorkspaceId(), document_id: record.record_id,
        content: 'Other account work', draft_status: 'dirty' });
      return record;
    });
    expect(await store.discardSelectedDocDraft({ publicationHoldGeneration: hold.generation })).toBe(false);
    expect(store.docEditorTitle).toBe('Other account draft');
    expect((await store.getPreservedDocDraft()).content).toBe('Other account work');
  });

  it('publishes the reviewed held content through the real save path before releasing recovery', async () => {
    const body = 'Reviewed detached work';
    const { store, record } = createSyncedPgDocSaveStore({ currentModel: richDocContentModel(body), draftDirty: true });
    await store.persistSelectedDocDraft();
    await detach(store, record);
    updateTowerPgDocMock.mockResolvedValueOnce(acceptedPgDoc(44, body));
    const saved = await store.saveDetachedDocExplicitly();
    expect(saved?.version).toBe(44);
    expect(updateTowerPgDocMock).toHaveBeenCalledTimes(1);
    expect(store.docPublicationHold).toBeNull();
    expect(await store.getPreservedDocDraft()).toBeFalsy();
  });

  it('stops recovery promotion before transport when another account/database becomes active', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: false });
    store.docRecovery = { id: 'recovery-held', resolution_state: 'open' };
    getTowerPgDocRecoveryMock.mockImplementationOnce(async () => {
      const database = openWorkspaceDb('detached-recovery-other-account'); await database.open();
      await Promise.all(database.tables.map(table => table.clear()));
      store.session = { npub: 'replacement-account' };
      store.docEditorTitle = 'Replacement account';
      return { current_head: { row_version: 44, body_sha256_hex: 'a'.repeat(64) } };
    });
    promoteTowerPgDocRecoveryMock.mockClear();
    expect(await store.promoteSelectedDocRecovery({ publicationHoldGeneration: 'reviewed' })).toBe(false);
    expect(promoteTowerPgDocRecoveryMock).not.toHaveBeenCalled();
    expect(store.docEditorTitle).toBe('Replacement account');
    const { getDocumentById } = await import('../src/db.js');
    expect(await getDocumentById(record.record_id)).toBeFalsy();
  });

  it('keeps a replacement account draft when the post-discard hold read completes late', async () => {
    const { store, record } = createSyncedPgDocSaveStore({ draftDirty: true });
    await store.persistSelectedDocDraft();
    const hold = await detach(store, record);
    const refresh = store.refreshSelectedDocPublicationHold.bind(store);
    let reads = 0;
    store.refreshSelectedDocPublicationHold = async () => {
      if (++reads === 2) {
        store.session = { npub: 'replacement-account' };
        store.docLocalDraft = { content: 'Replacement draft' };
        store.docEditAccessState = 'blocked';
        return null;
      }
      return refresh();
    };
    store.hydrateSelectedDocWithRetry = async () => record;
    expect(await store.discardSelectedDocDraft({ publicationHoldGeneration: hold.generation })).toBe(false);
    expect(store.docLocalDraft.content).toBe('Replacement draft');
    expect(store.docEditAccessState).toBe('blocked');
  });

});
