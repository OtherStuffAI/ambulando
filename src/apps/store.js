import Dexie from "dexie";
import { check, validate, equal, sorted } from "./model.js";

// The account slot spans workspace databases. Pending and visible edits share a row.
export const appsDb = new Dexie("ambulando-personal-apps-v1");
appsDb
  .version(1)
  .stores({ libraries: "scope", catalogues: "scope", packages: "key" });
export const empty = (scope) => ({
  scope,
  revision: "0",
  entries: [],
  stamp: "",
});
export async function applyLibrary({
  scope,
  stamp,
  entries,
  remote,
  resolve,
  ack,
  conflict = false,
}) {
  const table = appsDb.libraries;
  return appsDb.transaction("rw", table, async () => {
    const row = (await table.get(scope)) || empty(scope);
    if (remote) {
      validate(remote.entries);
      if (row.pending && row.pending === remote.op_id)
        check(
          equal(row.entries, sorted(remote.entries)) &&
            BigInt(remote.revision) === BigInt(row.revision) + 1n,
          "Operation contents changed",
        );
      if (BigInt(remote.revision) < BigInt(row.revision)) return;
      if (
        row.conflict &&
        BigInt(remote.revision) < BigInt(row.conflict.revision)
      )
        return;
      if (
        row.pending &&
        remote.op_id !== row.pending &&
        (!ack || remote.op_id !== ack)
      ) {
        if (!conflict && remote.revision === row.revision) return;
        row.conflict = remote;
      } else {
        if (!row.pending || row.pending === remote.op_id) {
          if (!row.pending && row.revision === remote.revision && row.ready) {
            check(equal(row.entries, sorted(remote.entries)));
            return;
          }
          row.entries = sorted(remote.entries);
          delete row.pending;
        }
        row.revision = remote.revision;
        delete row.conflict;
      }
      row.ready = true;
    } else {
      check(stamp === row.stamp, "Apps changed. Review and try again.");
      if (row.conflict) {
        check(
          resolve === "remote" || resolve === "local",
          "Review the sync conflict first.",
        );
        const incoming = row.conflict.entries;
        row.revision = row.conflict.revision;
        if (resolve === "remote") {
          entries = incoming;
          delete row.pending;
        } else {
          // Never implicitly resurrect a remotely removed app.
          entries = [
            ...row.entries.filter(
              (e) =>
                !incoming.some(
                  (r) =>
                    r.definition.id === e.definition.id &&
                    r.state === "removed",
                ),
            ),
            ...incoming.filter(
              (r) =>
                r.state === "removed" ||
                !row.entries.some((e) => e.definition.id === r.definition.id),
            ),
          ];
        }
        delete row.conflict;
      } else
        check(
          !resolve &&
            row.entries.every((old) =>
              entries.some((e) => e.definition.id === old.definition.id),
            ),
        );
      row.entries = sorted(validate(entries));
      if (resolve !== "remote") row.pending = crypto.randomUUID();
    }
    row.stamp = crypto.randomUUID();
    await table.put(row);
  });
}
