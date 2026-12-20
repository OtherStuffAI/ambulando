import {
  createNip98AuthHeaderForSecret,
  localEncryptForNpub,
  localDecryptFromNpub,
} from "../src/auth/nostr.js";
import { verifySite } from "../src/apps/nsite.js";
import { staticDocument } from "../src/apps/discovery.js";
import { legacyApps } from "../src/apps/manager.js";
import { it, expect, vi } from "vitest";
import {
  generateSecretKey,
  getPublicKey,
  nip19,
  nip44,
  finalizeEvent,
} from "nostr-tools";
import fixtures from "./fixtures/unified-apps.json";
import { encode, migrate, validate, definition } from "../src/apps/model.js";
import {
  offers,
  offerType,
  offerValues,
  digest,
  verifiedDownload,
} from "../src/apps/discovery.js";
import { applyLibrary, appsDb } from "../src/apps/store.js";
import { privateClient } from "../src/apps/sync.js";
import { marketplace } from "../src/apps/catalogue-sync.js";
// Reconstruct the synthetic NStack vector owner from its repeated test byte.
fixtures.snapshot.owner = nip19.npubEncode("ab".repeat(32));
const { entries } = fixtures.snapshot;
it("matches shared snapshot and admin-only offer fixtures", async () => {
  expect(JSON.parse(encode(fixtures.snapshot))).toEqual(fixtures.snapshot);
  expect(offerType).toEqual(fixtures.offerType);
  expect(offerValues(entries[0].definition)).toEqual(fixtures.offer);
  const type = { ...offerType, workspace_id: "w" },
    row = { ...fixtures.offer, type_key: type.key, workspace_id: "w" };
  expect(offers("w", type, [row])).toEqual([entries[0].definition]);
  expect(() => offers("other", type, [row])).toThrow();
  expect(() =>
    offers("w", { ...type, access: { read: "members", write: "members" } }, [
      row,
    ]),
  ).toThrow();
  expect(await marketplace()).toEqual([]);
  expect(() =>
    encode({
      ...fixtures.snapshot,
      entries: [
        { ...entries[0], overrides: { description: "🙂".repeat(17000) } },
      ],
    }),
  ).toThrow("library full");
  expect(() => validate([...entries, entries[0]])).toThrow();
  expect(() =>
    definition({
      ...entries[0].definition,
      ref: "https://example.org/?token=x",
      id: "web:https://example.org/?token=x",
    }),
  ).toThrow();
});
it("preserves tombstones, archives and ambiguity on repeat migration", () => {
  const c = entries.map((entry) => ({ entry, intent: "explicit" }));
  c[2].intent = "default";
  c[3].intent = "agent";
  c[4].intent = "review";
  const first = migrate([entries[1]], c);
  expect(first.review).toHaveLength(1);
  expect(first.entries).toHaveLength(entries.length - 3);
  expect(migrate(first.entries, c).entries).toEqual(first.entries);
  expect(first.entries[0].state).toBe("removed");
});
it("holds concurrent edits for review and retains remote removals", async () => {
  const scope = crypto.randomUUID();
  await applyLibrary({ scope, stamp: "", entries });
  await applyLibrary({ scope, remote: { revision: "0", entries: [] } });
  expect((await appsDb.libraries.get(scope)).pending).toBeTruthy();
  const remote = {
    revision: "1",
    entries: [{ ...entries[0], state: "removed" }],
    op_id: crypto.randomUUID(),
  };
  await applyLibrary({ scope, remote, conflict: true });
  const row = await appsDb.libraries.get(scope);
  expect(row.conflict).toEqual(remote);
  expect(await appsDb.libraries.get(scope + "other")).toBeUndefined();
  await expect(
    applyLibrary({ scope, entries, stamp: row.stamp }),
  ).rejects.toThrow("Review");
  await applyLibrary({ scope, stamp: row.stamp, resolve: "local" });
  expect(
    (await appsDb.libraries.get(scope)).entries.find(
      (e) => e.definition.id === entries[0].definition.id,
    ).state,
  ).toBe("removed");
});
it("checks exact owner NIP98, signed PUT bytes, paginated self-decryption and wrong owner rejection", async () => {
  const sk = generateSecretKey(),
    pk = getPublicKey(sk),
    owner = nip19.npubEncode(pk),
    key = nip44.v2.utils.getConversationKey(sk, pk);
  const scope = JSON.stringify(["https://example.org", owner]);
  let item;
  const sign = (url, method, body) =>
    createNip98AuthHeaderForSecret(url, method, body, sk);
  const request = vi.fn(async (url, { body }) => {
    if (body) {
      expect(body).not.toContain("My example");
      item = {
        key: "library",
        revision: "1",
        ciphertext: JSON.parse(body).ciphertext,
      };
      return Response.json(item);
    }
    return Response.json(
      url.endsWith("?after=a")
        ? { items: [item], next_after: null }
        : { items: [], next_after: "a" },
    );
  });
  const deps = {
    sign,
    encrypt: (peer, p) => localEncryptForNpub(sk, peer, p),
    decrypt: (peer, c) => localDecryptFromNpub(sk, peer, c),
    request,
  };
  const client = privateClient(scope, null, () => {}, deps);
  const saved = await client.save({
    revision: "0",
    entries,
    pending: crypto.randomUUID(),
  });
  expect(JSON.parse(nip44.v2.decrypt(item.ciphertext, key))).toEqual(saved);
  expect(await client.read()).toEqual(saved);
  expect(request).toHaveBeenCalledTimes(3);
  await expect(
    privateClient(
      scope.replace(owner, nip19.npubEncode(getPublicKey(generateSecretKey()))),
      null,
      () => {},
      deps,
    ).read(),
  ).rejects.toThrow();
  item.revision = "2";
  await expect(client.read()).rejects.toThrow("invalid library");
});
it("verifies exact pinned release and requires consent before download", async () => {
  const selected = entries.at(-1).definition,
    html = new TextEncoder().encode("<!doctype html><html>Sample</html>");
  const r = {
    definition: selected,
    path: "app.html",
    commit: "a".repeat(40),
    platforms: ["web"],
    sha256: await digest(html),
  };
  const bytes = new TextEncoder().encode(
    JSON.stringify({ schema: 1, releases: [r] }),
  );
  const request = vi.fn(async (url) => ({ status: 200, url, body: [html] }));
  const args = {
    bytes,
    pin: await digest(bytes),
    platform: "web",
    selected,
    allowed: [],
    confirm: () => false,
    request,
  };
  await expect(verifiedDownload(args)).rejects.toThrow("consent");
  expect(request).not.toHaveBeenCalled();
  expect(await verifiedDownload({ ...args, confirm: () => true })).toEqual(
    html,
  );
  await expect(verifiedDownload({ ...args, pin: "x" })).rejects.toThrow(
    "unapproved",
  );
});
it("prevents scripted content, manifest substitution and alias mismatch", async () => {
  const bytes = new TextEncoder().encode(
    "<!doctype html><html><h1>Example</h1></html>",
  );
  const sk = generateSecretKey();
  const event = finalizeEvent(
    {
      kind: 35128,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [
        ["d", "example"],
        ["path", "/index.html", await digest(bytes)],
      ],
    },
    sk,
  );
  expect(await verifySite(event, "https://example.ambulando/")).toBe(
    await digest(bytes),
  );
  await expect(verifySite(event, "https://wrong.ambulando/")).rejects.toThrow();
  await expect(
    verifySite(
      { ...JSON.parse(JSON.stringify(event)), content: "changed" },
      "https://example.ambulando/",
    ),
  ).rejects.toThrow();
  for (const markup of [
    "<script>alert(1)</script>",
    '<img src="https://example.org">',
    '<p onclick="bad()">text</p>',
    "<iframe></iframe>",
  ])
    expect(() =>
      staticDocument(
        new TextEncoder().encode("<!doctype html><html>" + markup + "</html>"),
      ),
    ).toThrow();
});
it("maps only explicit workspace choices and preserves hidden file pins", () => {
  const [ws, id] = entries[4].definition.ref.split("/");
  const candidates = legacyApps({
    currentWorkspace: { workspaceId: ws },
    appPlacementPartition: "user",
    appPlacement: (s) =>
      s.codeFileId
        ? { shown: false, iconUrl: "", displayTitle: "Private name" }
        : {},
    toolboxApps: [
      { title: "Report", placementId: "napplet:workspace-report" },
      {
        title: "Pinned file",
        codeFileId: id,
        placementId: "napplet:file:" + id,
      },
      {
        title: "Installed",
        nappletId: "runtime-id",
        placementId: "napplet:runtime:runtime-id",
      },
      { title: "Agent", agent_npub: "agent", placementId: "wapp:auto" },
    ],
  });
  const result = migrate([], candidates);
  expect(result.entries).toMatchObject([
    {
      definition: { id: entries[4].definition.id },
      overrides: { name: "Private name", thumbnail_url: null },
      state: "archived",
    },
  ]);
  expect(result.review).toHaveLength(1);
});
it("does not turn implicit launcher visibility, a reorder or an installation into opt-in", async () => {
  const { toolboxMixin } = await import("../src/toolbox-manager.js");
  const store = {
    currentWorkspace: { workspaceId: "00000000-0000-4000-8000-000000000001" },
    appPlacementPartition: "owner",
    appPlacement: toolboxMixin.appPlacement,
    appPlacementPreferences: {},
    toolboxApps: [
      {
        placementId: "napplet:workspace-report",
        title: "Report",
        appType: "Napplet",
      },
      {
        placementId: "napplet:daily-tracker",
        title: "Daily metrics",
        appType: "Napplet",
      },
      {
        placementId: "napplet:runtime:installed",
        title: "Installed",
        nappletId: "installed",
        appType: "Napplet",
      },
      {
        placementId: "napplet:bundle-demo",
        title: "Bundle",
        orgDataView: "bundle:demo",
        appType: "Napplet",
      },
    ],
  };
  expect(migrate([], legacyApps(store)).entries).toEqual([]);
  store.appPlacementPreferences.owner = {
    "napplet:workspace-report": { position: 1 },
    "napplet:daily-tracker": { shown: true, position: 2 },
    "napplet:runtime:installed": { shown: true },
  };
  expect(migrate([], legacyApps(store)).entries).toEqual([]);
});
