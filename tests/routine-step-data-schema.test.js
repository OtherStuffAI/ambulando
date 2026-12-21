import { expect, it } from 'vitest';
import { checksum } from '../src/app-data/grammar.js';
import previous from './fixtures/agents-channel/release-7.json';
import manifest from './fixtures/routines-channel/ambulando-routine-step-data-v8.json';

// Offline compatibility only. Schema installation requires an explicit user push.
it('matches the canonical Ambulando v8 release without changing any v7 definitions', () => {
  expect(checksum(manifest)).toBe('7f490205ddfcfd5a486dda6809de9a965a705f5113cb68ea0e4beefcdaf8dc09');
  const { routine_step_data, ...tables } = manifest.tables;
  expect(routine_step_data).toBeDefined();
  expect(manifest.version).toBe(8);
  expect({ ...manifest, version: 7, tables }).toEqual(previous.manifest);
});

it('limits step data to container reads and append-only revisions scoped to an attempt', () => {
  const table = manifest.tables.routine_step_data;
  expect(table.policy).toEqual({
    mode: 'container', read: 'ambulando.routine_read', insert: 'ambulando.routine_write',
  });
  expect(table.unique).toEqual([[
    'container_id', 'occurrence_id', 'step_key', 'attempt_id', 'revision', 'chunk_index',
  ]]);
});
