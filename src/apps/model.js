// Browser implementation of NStack examples/unified-apps, shared with native clients.
export function equal(a, b) {
  if (a === b) return true;
  return (
    !!a &&
    !!b &&
    typeof a === "object" &&
    typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
  );
}
export const sorted = (entries) =>
  [...entries].sort(
    (a, b) => a.order - b.order || (a.definition.id < b.definition.id ? -1 : 1),
  );
export const namespace = "ambulando_apps_v1";
export const key = "library";

export function check(ok, reason = "invalid library") {
  if (!ok) throw new Error(reason);
}
export function fields(obj, required, optional = []) {
  check(
    obj &&
      Object.getPrototypeOf(obj) === Object.prototype &&
      required.every((k) => Object.hasOwn(obj, k)) &&
      Object.keys(obj).every(
        (k) => required.includes(k) || optional.includes(k),
      ),
  );
}
const text = (s) =>
  typeof s === "string" &&
  !!s.trim() &&
  [...s].every((c) => c.charCodeAt(0) >= 32);
function https(s) {
  check(text(s) && !/[\s\\]/.test(s));
  const u = new URL(s);
  check(u.protocol === "https:" && !u.username && !u.password && u.href === s);
  for (const k of u.searchParams.keys())
    check(
      !/(token|pass(word)?|secret|signature|credential|api[_-]?key|^key$|^sig$|^auth$|^code$)/i.test(
        k,
      ),
      "sensitive URL",
    );
  check(
    !/(nsec1|token=|secret=|signature=|password=)/i.test(decodeURIComponent(s)),
    "sensitive URL",
  );
  return u;
}
export function definition(d) {
  fields(d, [
    "id",
    "kind",
    "ref",
    "name",
    "description",
    "thumbnail_url",
    "version",
    "publisher",
    "permissions",
  ]);
  check(
    ["web", "nsite", "builtin", "file", "napplet", "wapp", "github"].includes(
      d.kind,
    ),
  );
  check(
    text(d.ref) &&
      d.id === d.kind + ":" + d.ref &&
      text(d.name) &&
      typeof d.description === "string",
  );
  if (d.kind === "web" || d.kind === "nsite") https(d.ref);
  const uuid = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
  if (d.kind === "file")
    check(new RegExp("^" + uuid + "/" + uuid + "$").test(d.ref));
  if (["wapp", "napplet"].includes(d.kind))
    check(new RegExp("^" + uuid + "/[a-zA-Z0-9._-]+$").test(d.ref));
  if (d.kind === "builtin")
    check(["goals", "workspace-report", "daily-metrics"].includes(d.ref));
  if (d.thumbnail_url !== null) https(d.thumbnail_url);
  check([d.version, d.publisher].every((v) => v === null || text(v)));
  check(
    Array.isArray(d.permissions) &&
      d.permissions.every(text) &&
      new Set(d.permissions).size === d.permissions.length,
  );
  if (d.kind === "github")
    check(
      /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){2}$/.test(d.ref) &&
        d.publisher === d.ref.split("/")[0] &&
        typeof d.version === "string" &&
        /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(d.version),
    );
  return d;
}
function entry(e) {
  fields(e, ["definition", "overrides", "order", "state"]);
  const d = definition(e.definition),
    o = e.overrides;
  fields(o, [], ["name", "description", "destination", "thumbnail_url"]);
  if ("name" in o) check(text(o.name));
  if ("description" in o) check(typeof o.description === "string");
  if ("thumbnail_url" in o && o.thumbnail_url !== null) https(o.thumbnail_url);
  if ("destination" in o) {
    check(["web", "nsite"].includes(d.kind));
    https(o.destination);
  }
  check(
    Number.isSafeInteger(e.order) &&
      e.order >= 0 &&
      ["active", "archived", "removed"].includes(e.state),
  );
}
export function validate(entries) {
  check(Array.isArray(entries));
  entries.forEach(entry);
  check(new Set(entries.map((e) => e.definition.id)).size === entries.length);
  return entries;
}
// Candidates are normalized by each legacy reader. Never resolve conflicting intent by arrival time.
export function migrate(current, candidates) {
  const entries = structuredClone(validate(current)),
    review = [],
    groups = new Map();
  for (const c of candidates) {
    if (["default", "agent"].includes(c.intent)) continue;
    try {
      entry(c.entry);
    } catch {
      review.push(c);
      continue;
    }
    const id = c.entry.definition.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(c);
  }
  for (const [id, group] of groups) {
    const old = entries.find((e) => e.definition.id === id);
    if (old?.state === "removed") continue;
    const candidate = old ?? group[0].entry;
    if (
      group.some((c) => c.intent !== "explicit" || !equal(c.entry, candidate))
    )
      review.push(...group);
    else if (!old) entries.push(structuredClone(candidate));
  }
  return { entries, review };
}
export function encode(value) {
  validate(value.entries);
  const json = JSON.stringify(value);
  check(new TextEncoder().encode(json).length <= 65535, "library full");
  return json;
}
