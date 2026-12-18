import 'fake-indexeddb/auto';
import { beforeEach, vi } from 'vitest';
import { configureSyncEncryption } from '../src/sync-encryption-runtime.js';

// Unit tests model a legacy server (no sync-encryption route) unless a test configures otherwise.
configureSyncEncryption({ fetchState: async () => null });

if (!globalThis.crypto?.randomUUID) {
  globalThis.crypto = {
    ...globalThis.crypto,
    randomUUID: () => 'test-uuid-' + Math.random().toString(36).slice(2),
    getRandomValues: (arr) => {
      for (let i = 0; i < arr.length; i++) {
        arr[i] = Math.floor(Math.random() * 256);
      }
      return arr;
    },
    subtle: globalThis.crypto?.subtle,
  };
}

const localStorageMock = (() => {
  let store = {};
  return {
    getItem: (key) => store[key] || null,
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: (key) => { delete store[key]; },
    clear: () => { store = {}; },
  };
})();
globalThis.localStorage = localStorageMock;

if (!globalThis.MutationObserver) {
  globalThis.MutationObserver = class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});
