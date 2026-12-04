import { describe, expect, it } from 'vitest';
import {
  classifyMessageEditRead,
  isUncertainMessageEditFailure,
  runMessageEditSubmission,
  sameMessageEditFields,
} from '../src/message-edit-submission.js';

const submission = {
  baseRowVersion: 4,
  body: 'Revised',
  mentions: [{ type: 'agent', npub: 'npub1agent', label: 'Agent' }, { type: 'person', npub: 'npub1sam', label: 'Sam' }],
};
const row = (patch = {}) => ({
  record_id: 'msg', body: 'Revised', version: 5,
  pg_metadata: { mentions: [{ type: 'person', npub: 'npub1sam', label: 'Sam (renamed)' }, { type: 'agent', npub: 'npub1agent' }] },
  ...patch,
});

describe('message edit acceptance', () => {
  it('compares body and the mention identity set, ignoring order and display labels', () => {
    expect(sameMessageEditFields(row(), submission)).toBe(true);
    expect(sameMessageEditFields(row({ body: 'Other' }), submission)).toBe(false);
    expect(sameMessageEditFields(row({ pg_metadata: { mentions: [{ type: 'agent', npub: 'npub1agent' }] } }), submission)).toBe(false);
  });

  it('accepts only the next revision with every edited field, and reports an unchanged base separately', () => {
    expect(classifyMessageEditRead(row(), submission)).toBe('accepted');
    expect(classifyMessageEditRead(row({ version: 4, body: 'Original' }), submission)).toBe('unchanged');
    expect(classifyMessageEditRead(row({ version: 6 }), submission)).toBe('conflict');
    expect(classifyMessageEditRead(row({ body: 'Someone else' }), submission)).toBe('conflict');
    expect(classifyMessageEditRead(row({ record_state: 'deleted' }), submission)).toBe('conflict');
    expect(classifyMessageEditRead(null, submission)).toBe('conflict');
  });

  it('treats lost responses and server errors as uncertain, and definitive client errors as failures', () => {
    expect(isUncertainMessageEditFailure(new TypeError('Failed to fetch'))).toBe(true);
    expect(isUncertainMessageEditFailure({ name: 'AbortError' })).toBe(true);
    expect(isUncertainMessageEditFailure({ status: 503 })).toBe(true);
    expect(isUncertainMessageEditFailure({ status: 403 })).toBe(false);
    expect(isUncertainMessageEditFailure({ status: 422 })).toBe(false);
  });

  it('never writes again after a 409 whose read shows the base unchanged', async () => {
    let writes = 0;
    const result = await runMessageEditSubmission(submission, {
      write: async () => { writes += 1; throw Object.assign(new Error('stale'), { status: 409 }); },
      read: async () => row({ version: 4, body: 'Original' }),
    });
    expect(writes).toBe(1);
    expect(result.outcome).toBe('failed');
  });

  it('keeps an unreadable outcome uncertain and a denied read as a conflict', async () => {
    const lost = () => { throw new TypeError('Failed to fetch'); };
    expect((await runMessageEditSubmission(submission, { write: lost, read: lost })).outcome).toBe('uncertain');
    expect((await runMessageEditSubmission(submission, {
      write: lost, read: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
    })).outcome).toBe('conflict');
  });
});
