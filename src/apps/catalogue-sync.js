import { orgDataRequest } from "../api.js";
import { resolveTowerPgWorkspaceContext } from "../pg-workspace-context.js";
import { appScope } from "./sync.js";
import { check, equal } from "./model.js";
import { appsDb } from "./store.js";
import {
  offers,
  offerValues,
  offerType,
  catalogue,
  verifiedDownload,
  digest,
  staticDocument,
} from "./discovery.js";
import pinned from "./catalogue.json?raw";

const distribution = {
  bytes: new TextEncoder().encode(pinned),
  pin: "4d40c29976b0ea0e488ae9c002aaf22f867f31e9d6b9a3e8e535979d7300df4c",
  platform: "web",
};
export const marketplace = () =>
  catalogue(distribution.bytes, distribution.pin, distribution.platform);
export async function installRelease(store, selected) {
  const service = store.getTowerSyncService(),
    scope = appScope(store);
  check(scope && service);
  return service.coalesce(
    "release:" + scope + selected.id + selected.version,
    async () => {
      const bytes = await verifiedDownload({
        ...distribution,
        selected,
        confirm: (r) =>
          /\.html?$/i.test(r.path) &&
          confirm(
            "Install " +
              selected.name +
              " " +
              selected.version +
              " by " +
              selected.publisher +
              "? No permissions. Commit " +
              r.commit,
          ),
      });
      service.assertActive();
      check(appScope(store) === scope);
      staticHtml(bytes);
      await appsDb.packages.put({
        key: [scope, selected.id, selected.version],
        bytes,
      });
    },
  );
}
export function staticHtml(bytes) {
  const html = staticDocument(bytes);
  return (
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; form-action 'none'; base-uri 'none'\">" +
    html
  );
}
export async function launchRelease(scope, d) {
  const release = (await marketplace()).find((r) => equal(r.definition, d));
  const file = await appsDb.packages.get([scope, d.id, d.version]);
  check(
    release &&
      !d.permissions.length &&
      file &&
      (await digest(file.bytes)) === release.sha256,
    "Install this approved release from Explore first.",
  );
  return staticHtml(file.bytes);
}
const path = "types/" + offerType.key + "/records";
export const offerScope = (store) =>
  JSON.stringify([
    appScope(store),
    store.currentWorkspace?.workspaceId,
    store._workspaceSelectionGeneration || 0,
  ]);
export async function syncOffers(store, change) {
  const service = store.getTowerSyncService(),
    scope = offerScope(store);
  const { workspaceId, baseUrl, appNpub } =
    resolveTowerPgWorkspaceContext(store);
  check(service && workspaceId && appScope(store));
  const current = () => {
    service.assertActive();
    check(scope === offerScope(store));
  };
  const call = async (suffix, method = "GET", body) => {
    current();
    const data = await orgDataRequest(workspaceId, suffix, {
      baseUrl,
      appNpub,
      method,
      body,
      signal: service.readAbortController.signal,
    });
    current();
    if (method === "GET")
      check(
        data.identity?.workspace_id === workspaceId &&
          data.identity.app_npub === appNpub,
      );
    return data;
  };
  return service.coalesce(
    "offers:" + scope + (change ? crypto.randomUUID() : ""),
    async () => {
      const token = crypto.randomUUID();
      store.offerToken = token;
      await appsDb.catalogues.delete(scope);
      const data = await call("catalogue");
      const type = data.types.find((t) => t.key === offerType.key);
      const rows = [];
      if (type) {
        check(type.capabilities?.read === true);
        offers(workspaceId, type, []);
        let cursor = "";
        do {
          const page = await call(
            path +
              "?limit=100" +
              (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
          );
          check(
            Array.isArray(page.records) && typeof page.has_more === "boolean",
          );
          rows.push(...page.records);
          if (!page.has_more) break;
          check(
            typeof page.next_cursor === "string" && page.next_cursor > cursor,
          );
          cursor = page.next_cursor;
        } while (cursor);
      }
      const definitions = type ? offers(workspaceId, type, rows) : [];
      const admin =
        !store.syncEnc?.enabled &&
        data.capabilities?.schema === true &&
        data.capabilities.write === true &&
        data.capabilities.read === true &&
        (!type || type.capabilities.write === true);
      if (
        change?.definition &&
        ["file", "napplet", "wapp"].includes(change.definition.kind)
      )
        check(change.definition.ref.startsWith(workspaceId + "/"));
      if (change) {
        check(admin);
        if (!type) {
          check(!change.id);
          await call("types", "POST", offerType);
        }
        const values = change.definition ? offerValues(change.definition) : {};
        if (change.id) {
          check(
            rows.some(
              (r) => r.id === change.id && r.revision === change.revision,
            ),
          );
          await call(
            path + "/" + encodeURIComponent(change.id),
            change.definition ? "PATCH" : "DELETE",
            { ...values, expected_revision: change.revision },
          );
        } else {
          check(!definitions.some((d) => d.id === change.definition.id));
          await call(path, "POST", values);
        }
        return;
      }
      current();
      check(store.offerToken === token);
      const catalogueRow = {
        scope,
        token,
        admin,
        items: definitions.map((definition, i) => ({
          definition,
          id: rows[i].id,
          revision: rows[i].revision,
        })),
      };
      await appsDb.catalogues.put(catalogueRow);
      current();
      return catalogueRow;
    },
  );
}
