import { expect, it } from 'vitest';
import { assertAdditive, checksum } from '../src/app-data/grammar.js';
import seven from './fixtures/agents-channel/release-7.json';
import eight from './fixtures/routines-channel/ambulando-routine-step-data-v8.json';
import nine from './fixtures/agents-channel/release-9.json';

// Offline release evidence only. Pin NStack docs/contract/agent_remote_events.json
// independently so updating the release checksum cannot mask a contract change.
it('reproduces storage 9 from storage 8 and the NStack remote events table', () => {
  const { agent_remote_events } = nine.manifest.tables;
  expect(checksum(agent_remote_events)).toBe('9f63b7b6a66f49a6438a309eaa0cde3992a6aaf40e97d567852604cde6447d54');
  const manifest = { ...eight, version: 9, tables: { ...eight.tables, agent_remote_events } };
  expect(checksum(manifest)).toBe('3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3');
  expect(nine).toEqual({
    manifest_version: 9,
    manifest_sha256: checksum(manifest),
    install_from: [{ manifest_version: 8, manifest_sha256: checksum(eight) }],
    manifest,
  });
});

it('preserves storage 7 and 8 definitions including routine step data', () => {
  assertAdditive(seven.manifest, eight);
  assertAdditive(seven.manifest, nine.manifest);
  assertAdditive(eight, nine.manifest);
  const { routine_step_data, agent_remote_events, ...tables } = nine.manifest.tables;
  expect(routine_step_data).toEqual(eight.tables.routine_step_data);
  expect({ ...nine.manifest, version: 7, tables }).toEqual(seven.manifest);
});
