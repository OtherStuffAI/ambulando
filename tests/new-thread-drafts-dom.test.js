// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { openWorkspaceDb, getWorkspaceDb, deleteWorkspaceDb } from '../src/db.js';
import { registerChatComposer } from '../src/chat-composer-draft.js';
import { persistNewThreadDraft, restoreNewThreadDraft } from '../src/new-thread-drafts.js';
it('keeps live IME input when a saved draft finishes loading', async () => {
  const key = `ime-${crypto.randomUUID()}`; await openWorkspaceDb(key).open();
  const s = { session: { npub: 'actor' }, currentWorkspace: { workspaceId: 'workspace', directHttpsUrl: 'http://localhost:3100' },
    deckThreadComposerOpen: true, threadInput: 'saved', threadTitleDraft: '', deckThreadCreateRequestId: 'request',
    threadFileDrafts: [], threadAudioDrafts: [], selectedAgentMentionsByComposer: {}, chatComposerDrafts: {},
    getChatComposerDraftKey: () => 'destination', restoreChatComposerDraft: vi.fn() };
  try {
    await persistNewThreadDraft(s);
    const fresh = { ...s, threadInput: '' };
    const editor = document.createElement('div'); editor.contentEditable = 'true'; document.body.append(editor);
    registerChatComposer(fresh, editor, 'thread');
    const table = getWorkspaceDb().chat_composer_drafts, get = table.get.bind(table);
    let release; const held = new Promise(resolve => { release = resolve; });
    const spy = vi.spyOn(table, 'get').mockImplementation(async id => { await held; return get(id); });
    const restoring = restoreNewThreadDraft(fresh);
    await Promise.resolve();
    editor.dispatchEvent(new CompositionEvent('compositionstart')); editor.textContent = '新しい入力';
    release(); expect(await restoring).toBe(false);
    expect(editor.textContent).toBe('新しい入力'); expect(fresh.restoreChatComposerDraft).not.toHaveBeenCalled();
    editor.dispatchEvent(new CompositionEvent('compositionend')); editor.remove(); spy.mockRestore();
  } finally { await deleteWorkspaceDb(key); }
});
