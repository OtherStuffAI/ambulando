// Store-keyed derived caches (rendered markdown, chat/sidebar/board/overview/file projections)
// can hold decrypted E1 text for as long as the app store lives. Each registers here so Lock,
// sign-out and an identity change can drop the store's entry in one place. Caches keyed by
// row arrays, rows or DOM elements are not registered: once the purge replaces those rows
// their entries are unreachable.

const caches = new Map();

/** Registers a store-keyed cache (a WeakMap or Map keyed by the app store). */
export function registerE1PlaintextCache(name, cache) {
  caches.set(name, cache);
  return cache;
}

/** Drops this store's entry from every registered cache; returns the names that held one. */
export function resetE1PlaintextCaches(store) {
  const cleared = [];
  for (const [name, cache] of caches) {
    if (cache.has(store)) cleared.push(name);
    cache.delete(store);
  }
  return cleared;
}

/** Names of registered caches that currently hold an entry for this store (tests and diagnostics). */
export function e1PlaintextCachesHolding(store) {
  return [...caches].filter(([, cache]) => cache.has(store)).map(([name]) => name);
}

/** [name, value] for every registered cache entry held for this store (tests and diagnostics). */
export function e1PlaintextCacheEntries(store) {
  return [...caches].filter(([, cache]) => cache.has(store)).map(([name, cache]) => [name, cache.get(store)]);
}

export function registeredE1PlaintextCaches() {
  return [...caches.keys()];
}
