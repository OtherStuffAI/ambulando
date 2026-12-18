// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { removeThreadArtefactMembership } from '../src/thread-artefact-browser.js';
const a = { kind: 'doc', id: 'aaaaaaaa-0000-4000-8000-000000000001' };
const b = { kind: 'file', id: 'bbbbbbbb-0000-4000-8000-000000000002' };
const meta = items => ({ unrelated: { nested: ['keep'] }, ambulando_thread_artefacts: { version: 1, items } });
const row = (items = [a,b], version = 1) => ({ row_version: version, metadata: meta(items) });
function server() {
  const t = { row: row(), assertCurrent: vi.fn(), read: vi.fn(async () => t.row),
    write: vi.fn(async (base, metadata) => (t.row = { row_version: base.row_version + 1, metadata })) };
  return t;
}
describe('canonical remove intent', () => {
  it('removes only the identity, preserves metadata and leaves initialized empty after the last remove', async () => {
    const t = server(); await removeThreadArtefactMembership(a, t);
    expect(t.row.metadata).toEqual(meta([b])); await removeThreadArtefactMembership(b,t);
    expect(t.row.metadata).toEqual(meta([])); expect(t.write.mock.calls.map(c=>c[0].row_version)).toEqual([1,2]);
    await removeThreadArtefactMembership(a,t); expect(t.write).toHaveBeenCalledTimes(2);
  });
  it('reconciles conflicts on latest metadata without losing concurrent additions or unrelated fields', async () => {
    const t=server(); const c={kind:'doc',id:'cccccccc-0000-4000-8000-000000000003'};
    t.write.mockImplementationOnce(async()=>{t.row={row_version:8,metadata:{...meta([a,b,c]),other:'new'}};throw Object.assign(new Error('stale'),{status:409});});
    await removeThreadArtefactMembership(a,t);
    expect(t.row.metadata).toEqual({...meta([b,c]),other:'new'}); expect(t.write.mock.calls[1][0].row_version).toBe(8);
  });
  it('bounds repeated conflicts', async()=>{const t=server();t.write.mockRejectedValue(Object.assign(new Error('stale'),{status:409}));await expect(removeThreadArtefactMembership(a,t)).rejects.toThrow(/repeatedly/);expect(t.write).toHaveBeenCalledTimes(4);});
  it('reads back a lost acknowledgement without replay',async()=>{const t=server();t.write.mockImplementationOnce(async(base,metadata)=>{t.row={row_version:2,metadata};throw new Error('lost');});await removeThreadArtefactMembership(a,t);expect(t.write).toHaveBeenCalledTimes(1);expect(t.read).toHaveBeenCalledTimes(2);});
  it('does not replay an uncertain write against a newer list that reattached the source',async()=>{const t=server();t.write.mockImplementationOnce(async()=>{t.row=row([a],3);throw new Error('lost');});await expect(removeThreadArtefactMembership(a,t)).rejects.toThrow(/retry explicitly/);expect(t.write).toHaveBeenCalledTimes(1);expect(t.row.metadata).toEqual(meta([a]));});
  it.each([400,401,403,404,422])('does not retry denial %i',async status=>{const t=server();t.write.mockRejectedValue(Object.assign(new Error('denied'),{status}));await expect(removeThreadArtefactMembership(a,t)).rejects.toThrow('denied');expect(t.read).toHaveBeenCalledTimes(1);expect(t.row).toEqual(row());});
  it.each([{}, {ambulando_thread_artefacts:{version:2,items:[]}},[], {ambulando_thread_artefacts:null}])('never initializes absent or overwrites malformed metadata %j',async metadata=>{const t=server();t.row={row_version:2,metadata};await expect(removeThreadArtefactMembership(a,t)).rejects.toThrow();expect(t.write).not.toHaveBeenCalled();});
  it('stops before write when authority changes during read',async()=>{const t=server();t.read.mockImplementationOnce(async()=>{t.assertCurrent.mockImplementation(()=>{throw new Error('changed');});return row();});await expect(removeThreadArtefactMembership(a,t)).rejects.toThrow('changed');expect(t.write).not.toHaveBeenCalled();});
});
