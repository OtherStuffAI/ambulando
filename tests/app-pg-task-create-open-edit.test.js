// @vitest-environment jsdom
// A just-created task opened and edited before its create command resolves (M1-29). An encrypted create keeps its
// record id (the signed record UUID); the command writes the accepted row (openable) and then awaits its
// acknowledgement reconciliation. Here the Tower create is mocked to write the accepted row and hold until released.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getTaskById, openWorkspaceDb, upsertTask } from '../src/db.js';

const { storeMock, createTask } = vi.hoisted(() => ({ storeMock: vi.fn(), createTask: vi.fn() }));
vi.mock('alpinejs', () => ({ default: { store: storeMock, start: vi.fn(), nextTick: (callback) => callback() } }));
vi.mock('../src/pg-write-adapter.js', async (original) => ({ ...(await original()), createTowerPgTaskFromLocal: createTask }));

beforeAll(() => {
  if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => [];
  if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterAll(() => { for (const key of ['getClientRects', 'getBoundingClientRect']) delete Range.prototype[key]; });

describe('a task opened and edited while its create command is still resolving', () => {
  let store;
  let section;
  let element;

  async function setup({ remap = false } = {}) {
    const owner = `npub1create-open-edit-${crypto.randomUUID().slice(0, 8)}`;
    const db = openWorkspaceDb(owner);
    await db.open();
    await Promise.all(db.tables.map((table) => table.clear()));
    const { initApp } = await import('../src/app.js');
    storeMock.mockClear();
    initApp();
    store = storeMock.mock.calls.find(([name]) => name === 'chat')[1];
    Object.assign(store, {
      session: { npub: 'npub1fixture' }, ownerNpub: owner, currentWorkspaceOwnerNpub: owner,
      selectedWorkspaceKey: 'workspace', backendUrl: 'http://127.0.0.1:3100',
      knownWorkspaces: [{ workspaceKey: 'workspace', workspaceId: 'workspace', workspaceOwnerNpub: owner, directHttpsUrl: 'http://127.0.0.1:3100', appNpub: 'flightdeck_pg', pgBackendMode: true }],
      channels: [{ record_id: 'channel-1', scope_id: 'scope-1', scope_l1_id: 'scope-1', record_state: 'active' }],
      selectedChannelId: 'channel-1', selectedBoardId: 'scope-1', newTaskTitle: 'Created task', tasks: [],
      editingTask: null, taskEditOriginal: null, activeTaskId: null, taskDraftDirty: false,
      buildTaskBoardAssignment: vi.fn(() => ({ scope_id: 'scope-1', scope_l1_id: 'scope-1', scope_l2_id: null, scope_l3_id: null, scope_l4_id: null, scope_l5_id: null, scope_policy_group_ids: null, board_group_id: null, shares: [], group_ids: [] })),
      refreshTasks: vi.fn(async () => store.tasks), scheduleTasksRefresh: vi.fn(),
      selectPgChannelContext: vi.fn(), startWorkspaceLiveQueries: vi.fn(), recomputeTowerPgUnreadProjection: vi.fn(),
      loadTaskComments: vi.fn(), markTaskRead: vi.fn(), syncRoute: vi.fn(), resolveChatProfile: vi.fn(), scheduleStorageImageHydration: vi.fn(),
    });
    // Tower accepts at once; the real command reconcile stores the accepted row. The command then awaits its
    // acknowledgement reconciliation (the serial materialisation), which is held here until released.
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const state = { accepted: null, release: () => release() };
    createTask.mockReset();
    createTask.mockImplementation(async (_store, localRow) => {
      state.accepted = { ...localRow, record_id: remap ? crypto.randomUUID() : localRow.record_id, description: '', sync_status: 'synced', version: 1, e1_revision: { revision_write_uuid: 'rev-create' } };
      return state.accepted;
    });
    const service = store.getTowerSyncService();
    expect(service).toBeTruthy();
    vi.spyOn(service, 'materialize').mockImplementation(async () => { await held; return {}; });
    store._recordDeltaAttentionActive = true;
    store.buildTowerPgMaterializationStoreSnapshot = vi.fn(() => ({}));
    section = document.createElement('div');
    section.className = 'task-description-section';
    element = document.createElement('div');
    element.className = 'task-rich-editor';
    section.append(element);
    document.body.append(section);
    const creating = store.addTask({ channelId: 'channel-1', scopeId: 'scope-1' });
    await vi.waitFor(async () => expect(state.accepted && await getTaskById(state.accepted.record_id)).toBeTruthy());
    await vi.waitFor(() => expect(service.materialize).toHaveBeenCalled());
    state.localId = createTask.mock.calls[0][1].record_id;
    // The verified accepted row is what the list shows and the user opens.
    state.accepted = await getTaskById(state.accepted.record_id);
    if (!remap) store.tasks = [...store.tasks.filter((task) => task.record_id !== state.accepted.record_id), state.accepted];
    state.creating = creating;
    return state;
  }
  function teardown() {
    store.destroyTaskRichDescriptionEditor();
    section.remove();
  }
  const keyEvent = () => ({ type: 'keydown', target: section, currentTarget: section });
  async function openAndType(recordId, row, text = 'Typed body') {
    store.openTaskDetail(recordId);
    await store.applySelectedTask(row);
    expect(await store.editTaskDescription(keyEvent())).toBe(true);
    store.taskRichDescriptionAdapter.getEditor().commands.insertContent(text);
    expect({ dirty: store.taskDraftDirty, typed: store.editingTask.description.includes(text) }).toEqual({ dirty: true, typed: true });
  }
  const editorText = () => String(element.querySelector('.ProseMirror')?.textContent || '');

  it('the typed description, dirty state and editor survive the create resolving; the accepted base is taken', async () => {
    const state = await setup();
    try {
      await openAndType(state.accepted.record_id, state.accepted);
      const adapter = store.taskRichDescriptionAdapter;
      state.release();
      await state.creating;
      expect({
        sameId: state.accepted.record_id === state.localId, editing: store.isTaskDetailEditing(), dirty: store.taskDraftDirty,
        model: store.editingTask.description.includes('Typed body'), editor: editorText().includes('Typed body'),
        sameEditor: store.taskRichDescriptionAdapter === adapter, baseRevision: store.editingTask.e1_revision?.revision_write_uuid,
        baseSynced: store.editingTask.sync_status, original: store.taskEditOriginal.description,
      }).toEqual({ sameId: true, editing: true, dirty: true, model: true, editor: true, sameEditor: true, baseRevision: 'rev-create', baseSynced: 'synced', original: '' });
      // Typing continues in the same editor.
      store.taskRichDescriptionAdapter.getEditor().commands.insertContent(' more');
      expect(store.editingTask.description).toContain('Typed body more');
    } finally { teardown(); }
  });

  it('the editor still initialising when the create resolves: entry completes and typing registers', async () => {
    const state = await setup();
    try {
      store.openTaskDetail(state.accepted.record_id);
      await store.applySelectedTask(state.accepted);
      const entering = store.editTaskDescription(keyEvent());
      state.release();
      await state.creating;
      expect(await entering).toBe(true);
      store.taskRichDescriptionAdapter.getEditor().commands.insertContent('After entry');
      expect({ dirty: store.taskDraftDirty, model: store.editingTask.description.includes('After entry'), editor: editorText().includes('After entry') })
        .toEqual({ dirty: true, model: true, editor: true });
    } finally { teardown(); }
  });

  it('a create acknowledgement older than an already accepted save does not downgrade the row, the list or the edit', async () => {
    const state = await setup();
    try {
      await openAndType(state.accepted.record_id, state.accepted);
      // A save of the same record was accepted first (version 2).
      const saved = { ...state.accepted, description: 'Saved v2', version: 2, e1_revision: { revision_write_uuid: 'rev-save' } };
      await upsertTask(saved);
      store.tasks = store.tasks.map((task) => (task.record_id === saved.record_id ? saved : task));
      store.editingTask = { ...saved, description: 'Saved v2 and more' };
      store.taskEditOriginal = { ...saved };
      store.refreshTaskDraftDirtyState();
      state.release();
      await state.creating;
      const stored = await getTaskById(saved.record_id);
      expect({
        stored: [stored.version, stored.description, stored.e1_revision.revision_write_uuid],
        listed: store.tasks.find((task) => task.record_id === saved.record_id).version,
        edit: [store.editingTask.version, store.editingTask.description, store.editingTask.e1_revision.revision_write_uuid],
        original: store.taskEditOriginal.version, dirty: store.taskDraftDirty,
      }).toEqual({ stored: [2, 'Saved v2', 'rev-save'], listed: 2, edit: [2, 'Saved v2 and more', 'rev-save'], original: 2, dirty: true });
    } finally { teardown(); }
  });

  it('standard create with a new accepted id: the open local row is re-keyed to the accepted row as before', async () => {
    const state = await setup({ remap: true });
    try {
      const local = store.tasks.find((task) => task.record_id === state.localId);
      store.openTaskDetail(state.localId);
      await store.applySelectedTask(local);
      state.release();
      await state.creating;
      expect({
        active: store.activeTaskId === state.accepted.record_id, editing: store.editingTask.record_id === state.accepted.record_id,
        localGone: (await getTaskById(state.localId)) === undefined, listed: store.tasks.map((task) => task.record_id),
      }).toEqual({ active: true, editing: true, localGone: true, listed: [state.accepted.record_id] });
    } finally { teardown(); }
  });

  it('another task open in the editor is untouched', async () => {
    const state = await setup();
    try {
      const other = { record_id: crypto.randomUUID(), owner_npub: store.ownerNpub, title: 'Other task', description: '', state: 'new', priority: 'sand', scope_id: 'scope-1', version: 1, record_state: 'active', sync_status: 'synced', pg_backend: true, pg_record_type: 'task', pg_channel_id: 'channel-1' };
      await upsertTask(other);
      store.tasks = [...store.tasks, other];
      await openAndType(other.record_id, other, 'Other edit');
      const adapter = store.taskRichDescriptionAdapter;
      state.release();
      await state.creating;
      expect({ id: store.editingTask.record_id === other.record_id, dirty: store.taskDraftDirty, model: store.editingTask.description.includes('Other edit'),
        sameEditor: store.taskRichDescriptionAdapter === adapter }).toEqual({ id: true, dirty: true, model: true, sameEditor: true });
    } finally { teardown(); }
  });

  it('not in edit mode: the opened task takes the accepted row as before', async () => {
    const state = await setup();
    try {
      store.openTaskDetail(state.accepted.record_id);
      await store.applySelectedTask(state.accepted);
      store.taskDetailMode = 'view';
      state.release();
      await state.creating;
      expect({ id: store.editingTask.record_id === state.accepted.record_id, dirty: store.taskDraftDirty, revision: store.editingTask.e1_revision?.revision_write_uuid })
        .toEqual({ id: true, dirty: false, revision: 'rev-create' });
    } finally { teardown(); }
  });
});
