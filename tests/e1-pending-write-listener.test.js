import './setup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb, setE1PendingWriteListener, upsertTask } from '../src/db.js';

// Public workspace DB APIs only: a committed write that leaves an encrypted row pending asks for the worker
// E1 pass, but never on behalf of a workspace database that is no longer the open one.
const A = 'e1-listener-a';
const B = 'e1-listener-b';
const encryptedTask = (mEventId, e1State = 'pending') => ({
  record_id: 'task-1', owner_npub: 'npub-owner', title: 'Decrypting…', state: 'new', record_state: 'active', version: 1,
  pg_workspace_id: 'ws-1', pg_e1: { m_event: { id: mEventId } }, e1_state: e1State, updated_at: '2026-12-03T00:00:00.000Z',
});

afterEach(async () => {
  setE1PendingWriteListener(null);
  closeWorkspaceDb();
  await deleteWorkspaceDb(A);
  await deleteWorkspaceDb(B);
});

describe('E1 pending-write listener', () => {
  it('a committed pending write to the open workspace DB asks once; same-revision repeats do not', async () => {
    openWorkspaceDb(A);
    const listener = vi.fn();
    setE1PendingWriteListener(listener);
    await upsertTask(encryptedTask('m1'));
    expect(listener).toHaveBeenCalledTimes(1);
    await upsertTask({ ...encryptedTask('m1'), title: 'still pending' });
    expect(listener).toHaveBeenCalledTimes(1);
    await upsertTask(encryptedTask('m2'));
    expect(listener).toHaveBeenCalledTimes(2);
    await upsertTask({ ...encryptedTask('m2', 'decrypted'), title: 'opened' });
    await upsertTask(encryptedTask('m2'));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('a write that commits after the workspace switched to another DB does not ask for a pass', async () => {
    openWorkspaceDb(A);
    const listener = vi.fn();
    setE1PendingWriteListener(listener);
    const dbA = getWorkspaceDb();
    await dbA.transaction('rw', dbA.tasks, async () => {
      await dbA.tasks.put(encryptedTask('m1'));
      // The user switches workspace while this transaction is still open; IndexedDB still commits it.
      openWorkspaceDb(B);
    });
    expect(getWorkspaceDb()).not.toBe(dbA);
    expect(listener).not.toHaveBeenCalled();
    openWorkspaceDb(A);
    expect((await getWorkspaceDb().tasks.get('task-1'))?.e1_state).toBe('pending');
  });

  it('a standard row and a non-pending encrypted row never ask', async () => {
    openWorkspaceDb(A);
    const listener = vi.fn();
    setE1PendingWriteListener(listener);
    await upsertTask({ ...encryptedTask('m1'), pg_e1: null, e1_state: undefined, title: 'standard' });
    await upsertTask({ ...encryptedTask('m1', 'verify_failed'), record_id: 'task-2' });
    expect(listener).not.toHaveBeenCalled();
  });
});
