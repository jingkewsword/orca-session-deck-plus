import type { Snapshot } from "./protocol";

function requestFailure(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "timeout") return "The panel request timed out. Retry in a moment.";
  if (code === "unavailable" || code === "unknown_method")
    return "The Orca worker is unavailable. Reopen the panel or retry.";
  return "The session list did not load. Retry in a moment.";
}

// checkedAt belongs to the last successful local inventory, even on a failed
// snapshot. Never substitute the time of a request, cache read or render.
export function lastRefresh(checkedAt: number | undefined, locale: string, t: (text: string) => string) {
  if (!checkedAt || checkedAt < 0 || !Number.isFinite(new Date(checkedAt).getTime())) return t("Unknown");
  return new Date(checkedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" });
}

export function deckRefresh(
  request: (refresh: boolean, paired: boolean) => Promise<Snapshot>,
  apply: (value: Snapshot) => void,
  update: () => void,
) {
  let pending: { paired: boolean } | undefined;
  let publication = 0;
  let lastInventory = 0;
  let error = "";
  let status = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function receive(value: Snapshot) {
    // A push may arrive before or after its own reply. Disabling paired
    // computers can also publish an intermediate snapshot before the read.
    if (closed || (value.publication !== undefined && value.publication <= publication)) return;
    if (!value.checkedAt && !value.error) return;
    publication = value.publication ?? publication + 1;
    // A cache-only update can remove rows, but cannot resolve a request failure.
    if (value.inventoryChanged !== false) {
      lastInventory = publication;
      error = value.error || "";
      if (!pending) status = "";
    } else if (!error) error = value.error || "";
    apply(value);
  }

  async function read(force: boolean, paired: boolean) {
    if (closed || pending?.paired === paired) return;
    const attempt = pending = { paired };
    const before = publication;
    clearTimeout(timer);
    status = force ? "Refreshing…" : "";
    update();
    let value: Snapshot | undefined;
    try {
      value = await request(force, paired);
    } catch (reason) {
      if (pending !== attempt) return;
      if (lastInventory <= before) error = requestFailure(reason);
    }
    if (pending !== attempt) return;
    if (value && (value.publication !== undefined || publication === before)) receive(value);
    if (force && lastInventory <= before && !error) error = requestFailure(undefined);
    pending = undefined;
    status = !force ? "" : error ? "Refresh failed" : "Refreshed";
    if (status === "Refreshed") timer = setTimeout(() => { status = ""; update(); }, 4000);
    update();
  }
  return {
    read, receive,
    get busy() { return !!pending; },
    get error() { return error; },
    get status() { return status; },
    dispose() { closed = true; pending = undefined; clearTimeout(timer); },
  };
}
