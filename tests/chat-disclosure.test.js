import { expect, it } from 'vitest';
import { previewHeight } from '../src/chat-disclosure.js';

it('keeps complete Markdown blocks when a boundary is near the limit', () => {
  expect(previewHeight([30, 340, 560], 400)).toBe(340);
});
it('uses a visual clip for a single tall paragraph or table', () => {
  expect(previewHeight([20, 1000], 400)).toBe(400);
  expect(previewHeight([], 400)).toBe(400);
});
