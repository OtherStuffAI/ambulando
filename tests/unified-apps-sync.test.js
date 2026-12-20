import { it, expect, vi } from "vitest";
import { nip19 } from "nostr-tools";
import fixtures from "./fixtures/unified-apps.json";
import { syncOffers, offerScope } from "../src/apps/catalogue-sync.js";
import { appsDb, applyLibrary } from "../src/apps/store.js";
import { syncApps, appScope } from "../src/apps/sync.js";
import { orgDataRequest } from "../src/api.js";
import * as auth from "../src/auth/nostr.js";
vi.mock("../src/api.js", () => ({ orgDataRequest: vi.fn() }));
const owner = nip19.npubEncode("ab".repeat(32));
function harness() {
  const service = {
    coalesce: (_, f) => f(),
    assertActive() {},
    readAbortController: new AbortController(),
    materialize: (_, payload) => applyLibrary(payload.apps_operation),
  };
  const store = {
    session: { npub: owner },
    currentViewerNpub: owner,
    currentWorkspace: {
      workspaceId: crypto.randomUUID(),
      directHttpsUrl: "https://example.org",
      appNpub: "app",
    },
    getTowerSyncService: () => service,
    buildTowerPgMaterializationStoreSnapshot: () => ({}),
  };
  return store;
}
it("pages offers, checks effective admin permissions and revision, evicts discovery on access loss", async () => {
  const store = harness(),
    workspace_id = store.currentWorkspace.workspaceId;
  const identity = { workspace_id, app_npub: "app" };
  const capabilities = { read: true, write: false, schema: false };
  const type = { ...fixtures.offerType, workspace_id, capabilities };
  const row = {
    workspace_id,
    id: crypto.randomUUID(),
    revision: 3,
    type_key: type.key,
    ...fixtures.offer,
  };
  const writes = [];
  orgDataRequest.mockImplementation(async (_, path, opts) => {
    if (opts.method !== "GET") {
      writes.push(opts);
      return {};
    }
    if (path === "catalogue") return { identity, types: [type], capabilities };
    return path.includes("cursor=")
      ? { identity, records: [row], has_more: false }
      : { identity, records: [], has_more: true, next_cursor: row.id };
  });
  const list = await syncOffers(store);
  expect(list.items.map((x) => x.definition)).toEqual([
    fixtures.snapshot.entries[0].definition,
  ]);
  expect(await appsDb.libraries.get(appScope(store))).toBeUndefined();
  const change = {
    id: row.id,
    revision: 3,
    definition: { ...list.items[0].definition, name: "Updated" },
  };
  await expect(syncOffers(store, change)).rejects.toThrow();
  capabilities.write = true;
  capabilities.schema = true;
  store.syncEnc = { enabled: true };
  await expect(syncOffers(store, change)).rejects.toThrow();
  store.syncEnc.enabled = false;
  await expect(syncOffers(store, { ...change, revision: 2 })).rejects.toThrow();
  expect(writes).toEqual([]);
  await syncOffers(store, change);
  await syncOffers(store, { id: row.id, revision: 3 });
  expect(writes).toMatchObject([
    {
      method: "PATCH",
      body: {
        expected_revision: 3,
        values: { definition: JSON.stringify(change.definition) },
      },
    },
    { method: "DELETE", body: { expected_revision: 3 } },
  ]);
  await syncOffers(store);
  orgDataRequest.mockRejectedValueOnce(new Error("forbidden"));
  await expect(syncOffers(store)).rejects.toThrow();
  expect(await appsDb.catalogues.get(offerScope(store))).toBeUndefined();
});
it("keeps the account slot across workspaces and blocks a mismatched viewer before service startup", async () => {
  const store = harness(),
    scope = appScope(store);
  store.currentWorkspace.workspaceId = crypto.randomUUID();
  expect(appScope(store)).toBe(scope);
  store.currentViewerNpub = "different";
  store.getTowerSyncService = vi.fn();
  await syncApps(store);
  expect(store.getTowerSyncService).not.toHaveBeenCalled();
});
it("refetches a 409 once, preserves both edits, and blocks subsequent sends until review", async () => {
  const store = harness(),
    sk = new Uint8Array(32).fill(1);
  const { getPublicKey } = await import("nostr-tools");
  const user = nip19.npubEncode(getPublicKey(sk));
  store.session.npub = store.currentViewerNpub = user;
  const scope = appScope(store);
  const remote = {
    ...fixtures.snapshot,
    owner: user,
    entries: [fixtures.snapshot.entries[0]],
  };
  const item = {
    key: "library",
    revision: "1",
    ciphertext: auth.localEncryptForNpub(sk, user, JSON.stringify(remote)),
  };
  const calls = [];
  vi.spyOn(auth, "createNip98AuthHeader").mockImplementation((url, m, b) =>
    auth.createNip98AuthHeaderForSecret(url, m, b, sk),
  );
  vi.spyOn(auth, "personalEncryptForNpub").mockImplementation((n, p) =>
    auth.localEncryptForNpub(sk, n, p),
  );
  vi.spyOn(auth, "personalDecryptFromNpub").mockImplementation((n, c) =>
    auth.localDecryptFromNpub(sk, n, c),
  );
  vi.stubGlobal("fetch", async (_, opts) => {
    calls.push(opts.method);
    if (opts.method === "PUT") return new Response(null, { status: 409 });
    return Response.json({
      items: calls.length === 1 ? [] : [item],
      next_after: null,
    });
  });
  try {
    const local = [fixtures.snapshot.entries[1]];
    await applyLibrary({ scope, stamp: "", entries: local });
    await syncApps(store);
    await syncApps(store);
    expect(calls).toEqual(["GET", "PUT", "GET", "GET"]);
    expect(await appsDb.libraries.get(scope)).toMatchObject({
      entries: local,
      conflict: remote,
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
