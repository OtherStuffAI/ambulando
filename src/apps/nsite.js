// Public NIP-5A. Local .ambulando names must never be sent to DNS.
import { verifyEvent } from "nostr-tools";
import { check, equal } from "./model.js";
import { digest, staticDocument } from "./discovery.js";
import { appsDb } from "./store.js";
import { appScope } from "./sync.js";

export const reservedSite = (url) =>
  /(^|\.)ambulando\.*$/i.test(new URL(url).hostname);
export async function verifySite(event, url) {
  const now = Math.floor(Date.now() / 1000);
  check(
    event &&
      Number.isSafeInteger(event.created_at) &&
      event.created_at > 0 &&
      event.created_at <= now &&
      event.tags.length <= 1024 &&
      verifyEvent(event),
    "Invalid NSite signature.",
  );
  const tags = (name) => event.tags.filter((t) => t[0] === name);
  const expiry = tags("expiration");
  check(
    !expiry.length ||
      (expiry.length === 1 &&
        expiry[0].length === 2 &&
        /^\d+$/.test(expiry[0][1]) &&
        Number(expiry[0][1]) > now),
    "Expired NSite.",
  );
  const names = tags("d");
  const alias =
    event.kind === 15128 && !names.length
      ? "root"
      : event.kind === 35128 && names.length === 1 && names[0].length === 2
        ? names[0][1]
        : "";
  check(
    /^[a-z0-9-]{1,13}$/.test(alias) &&
      !alias.endsWith("-") &&
      url === "https://" + alias + ".ambulando/",
    "NSite alias mismatch.",
  );
  const paths = tags("path");
  check(
    paths.length === 1 &&
      paths[0].length === 3 &&
      paths[0][1] === "/index.html" &&
      /^[a-f0-9]{64}$/.test(paths[0][2]),
    "Only single-page static NSites are supported.",
  );
  const hash = paths[0][2];
  if (tags("x").length)
    check(
      equal(tags("x"), [
        [
          "x",
          await digest(new TextEncoder().encode(hash + " /index.html\n")),
          "aggregate",
        ],
      ]),
    );
  return hash;
}
export async function installSite(store, url, manifest, expected) {
  const scope = appScope(store),
    service = store.getTowerSyncService();
  check(service && scope, "Sign in to verify this site.");
  const event = JSON.parse(manifest);
  const hash = await verifySite(event, url);
  check(!expected || event.pubkey === expected, "Publisher changed.");
  check(
    confirm(
      "Verify this publisher key independently before installing " +
        url +
        "\n" +
        event.pubkey +
        "\nAllow download of its public static page from nostr.download?",
    ),
    "Installation cancelled.",
  );
  return service.coalesce("nsite:" + scope + event.id, async () => {
    const response = await fetch("https://nostr.download/" + hash, {
      signal: service.readAbortController.signal,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    check(response.ok && response.body);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= 524288);
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    check((await digest(bytes)) === hash);
    staticDocument(bytes);
    service.assertActive();
    check(scope === appScope(store));
    const key = [scope, url, event.pubkey];
    await appsDb.transaction("rw", appsDb.packages, async () => {
      const prior = await appsDb.packages.get(key);
      check(
        !prior ||
          prior.event.id === event.id ||
          prior.event.created_at < event.created_at,
        "Stale NSite version.",
      );
      await appsDb.packages.put({ key, event, bytes });
    });
    return event.pubkey;
  });
}
export async function siteBytes(scope, url, publisher) {
  check(
    publisher,
    "Verify the publisher using Edit before opening this NSite.",
  );
  const file = await appsDb.packages.get([scope, url, publisher]);
  check(
    file && file.event.pubkey === publisher,
    "Install the signed manifest on this device using Edit.",
  );
  check((await verifySite(file.event, url)) === (await digest(file.bytes)));
  return file.bytes;
}
