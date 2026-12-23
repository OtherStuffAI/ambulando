import { expect, it } from 'vitest';
import { localRoutinesRelease } from '../src/app-data/routines-local.js';
import previous from './fixtures/agents-channel/release-9.json';
import candidate from './fixtures/routines-channel/release-10.json';

it('reproduces the pinned local execution candidate without changing existing tables', () => {
  const release = localRoutinesRelease(previous);
  expect(release).toEqual(candidate);
  expect(release.manifest_sha256).toBe('71223ccae120e5396ac7a42fcb0f9c9d863a4805621a41bad23ea9c0d0dc775a');
  expect(release.manifest_version).toBe(10);
  expect(release.manifest.version).toBe(10);
  const { routine_declarations, routine_history, ...legacy } = release.manifest.tables;
  expect(legacy).toEqual(previous.manifest.tables);
  expect(routine_declarations).toMatchObject({ profile: 'MR', policy: legacy.routines.policy });
  expect(routine_history.profile).toBe('IH');
  expect(routine_history.policy).toEqual(legacy.routine_editions.policy);
});

it('rejects modified storage and mismatched wrappers', () => {
  const changed = structuredClone(previous);
  changed.manifest.tables.routines.policy.read = 'other';
  for (const base of [changed, { ...previous, manifest_version: 8 }, { ...previous, manifest_sha256: '' }]) {
    expect(() => localRoutinesRelease(base)).toThrow('Expected exact Ambulando storage 9');
  }
});
