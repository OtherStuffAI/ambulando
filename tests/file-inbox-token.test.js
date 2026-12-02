import { expect, it, vi } from 'vitest';
const getTowerPgFile = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({ executeInboxRequest: vi.fn(), getTowerPgFile, getTowerPgThread: vi.fn(), getTowerPgTask: vi.fn(), getTowerPgDoc: vi.fn() }));
vi.mock('../src/db.js', () => ({ getWorkspaceDb: vi.fn() }));
import { fileInboxToken } from '../src/app-data/inbox-commands.js';
import { readAuthorizedInboxSource } from '../src/app-data/inbox-sync.js';
const id = '00000000-0000-4000-8000-000000000040';
const context = { workspaceId: 'w' };
const read = row => { getTowerPgFile.mockResolvedValueOnce({ file: { id, ...row } }); return readAuthorizedInboxSource(context, { resourceType: 'file', resourceId: id }); };

it('uses the current File row_version as the one common decimal token', async () => {
  expect(fileInboxToken(7)).toBe('7');
  expect(fileInboxToken('9223372036854775807')).toBe('9223372036854775807');
  for (const bad of [0, '0', -1, 1.5, '01', '9223372036854775808', null, undefined]) expect(() => fileInboxToken(bad)).toThrow();
  const source = await read({ row_version: 12, scope_id: 's', channel_id: 'c' });
  expect(source.activity_version).toBe('12');
  expect(getTowerPgFile).toHaveBeenCalledWith('w', id, context);
});
it('treats archived, deleted or malformed file reads as unavailable', async () => {
  await expect(read({ row_version: 3, archived_at: 'x' })).rejects.toThrow('unavailable');
  await expect(read({ row_version: 3, deleted_at: 'x' })).rejects.toThrow('unavailable');
  await expect(read({ row_version: 0 })).rejects.toThrow();
});
