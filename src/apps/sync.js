import { verifyEvent } from "nostr-tools";
import {
  createNip98AuthHeader,
  decodeNpub,
  personalEncryptForNpub,
  personalDecryptFromNpub,
} from "../auth/nostr.js";
import { resolveTowerPgWorkspaceContext } from "../pg-workspace-context.js";
import { check, namespace, key, fields, encode, equal } from "./model.js";
import { appsDb } from "./store.js";
import { digest } from "./discovery.js";

export function appScope(store) {
  const { baseUrl, sessionNpub: owner } = resolveTowerPgWorkspaceContext(store);
  try {
    const url = new URL(baseUrl);
    if (
      url.protocol === "https:" &&
      url.href === url.origin + "/" &&
      owner &&
      decodeNpub(owner) &&
      store.currentViewerNpub === owner
    )
      return JSON.stringify([url.origin, owner]);
  } catch {}
  return "";
}

export function privateClient(
  scope,
  signal,
  current,
  {
    sign = createNip98AuthHeader,
    encrypt = personalEncryptForNpub,
    decrypt = personalDecryptFromNpub,
    request = fetch,
  } = {},
) {
  const [service, owner] = JSON.parse(scope);
  const binding = { schema: 1, service, owner, namespace, key };
  const pub = decodeNpub(owner);
  async function call(suffix, data) {
    current();
    const url = service + "/api/v4/user/private/" + namespace + suffix;
    const method = data ? "PUT" : "GET",
      body = JSON.stringify(data);
    const authorization = await sign(url, method, body ?? null, {
      freshContent: true,
    });
    const event = JSON.parse(atob(authorization.slice(6)));
    const tag = (k) => event.tags.find((t) => t[0] === k)?.[1];
    check(
      event.pubkey === pub &&
        event.kind === 27235 &&
        verifyEvent(event) &&
        tag("u") === url &&
        tag("method") === method &&
        (!body ||
          tag("payload") === (await digest(new TextEncoder().encode(body)))),
    );
    current();
    const r = await request(url, {
      method,
      signal,
      body,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { authorization, "content-type": "application/json" },
    });
    current();
    if (r.status !== 200)
      throw Object.assign(new Error("Private Apps unavailable"), {
        status: r.status,
      });
    return r.json();
  }
  async function open(item) {
    current();
    check(
      item.key === key &&
        typeof item.revision === "string" &&
        /^[1-9]\d*$/.test(item.revision) &&
        typeof item.ciphertext === "string" &&
        item.ciphertext.length >= 132 &&
        item.ciphertext.length <= 87472 &&
        btoa(atob(item.ciphertext)) === item.ciphertext &&
        atob(item.ciphertext).charCodeAt(0) === 2,
    );
    const value = JSON.parse(await decrypt(owner, item.ciphertext));
    fields(value, [...Object.keys(binding), "revision", "op_id", "entries"]);
    check(
      Object.entries(binding).every(([k, v]) => value[k] === v) &&
        value.revision === item.revision &&
        typeof value.op_id === "string" &&
        /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.op_id),
    );
    encode(value);
    return value;
  }
  return {
    async read() {
      let cursor = "",
        found;
      do {
        const page = await call(cursor ? "?after=" + cursor : "");
        check(Array.isArray(page.items) && page.items.length <= 16);
        for (const item of page.items)
          if (item.key === key) {
            check(!found);
            found = await open(item);
          }
        check(
          page.next_after === null ||
            (typeof page.next_after === "string" &&
              /^[a-z0-9][a-z0-9_-]{0,63}$/.test(page.next_after) &&
              page.next_after > cursor),
        );
        cursor = page.next_after;
      } while (cursor);
      return found ?? { ...binding, revision: "0", entries: [] };
    },
    async save({ revision: base, entries, pending }) {
      current();
      const value = {
        ...binding,
        revision: String(BigInt(base) + 1n),
        op_id: pending,
        entries,
      };
      const ciphertext = await encrypt(owner, encode(value));
      check(
        equal(await open({ key, revision: value.revision, ciphertext }), value),
      );
      const result = await call("/" + key, {
        expected_revision: base,
        ciphertext,
      });
      check(
        result.ciphertext === ciphertext &&
          result.revision === value.revision &&
          result.key === key,
      );
      return value;
    },
  };
}

export async function syncApps(store) {
  const scope = appScope(store);
  if (!scope) return;
  const service = store.getTowerSyncService();
  if (!service) return;
  const current = () => {
    service.assertActive();
    check(appScope(store) === scope);
  };
  const client = privateClient(
    scope,
    service.readAbortController.signal,
    current,
  );
  const commit = (remote, extra = {}) => {
    current();
    return service.materialize(
      "workspace-bundle",
      { apps_operation: { scope, remote, ...extra } },
      {
        workspaceDbKey: store.workspaceDbKey,
        store: store.buildTowerPgMaterializationStoreSnapshot(),
      },
    );
  };
  return service.coalesce("apps:" + scope, async () => {
    try {
      const remote = await client.read();
      await commit(remote);
      const row = await appsDb.libraries.get(scope);
      current();
      if (row.pending && !row.conflict && row.revision === remote.revision) {
        try {
          await commit(await client.save(row), { ack: row.pending });
        } catch (error) {
          if (error.status !== 409) throw error;
          await commit(await client.read(), { conflict: true });
        }
      }
      current();
      store.appsError = "";
    } catch (error) {
      if (scope === appScope(store) && !service.disposed)
        store.appsError =
          error.message === "library full"
            ? "Library exceeds 65,535 bytes. Shorten your edits to sync."
            : "Private sync unavailable. Local edits stay on this device.";
    }
  });
}
