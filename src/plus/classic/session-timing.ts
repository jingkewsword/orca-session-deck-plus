import type { Session } from "./protocol";

const pad = (n: number) => String(n).padStart(2, "0");

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(":");
}

function localTime(ms: number) {
  const date = new Date(ms);
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-") + " " +
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
}

// A state transition is activity, but resuming after a wait can start another
// working state in the same turn. Only the journal can supply the turn start.
export function sessionTiming(row: Session, t: (label: string) => string, checkedAt: number, now = Date.now()) {
  if (row.status === "offline" || !Number.isSafeInteger(checkedAt) || checkedAt > now) return "";
  const valid = (at: unknown): at is number =>
    typeof at === "number" && Number.isSafeInteger(at) && at > 0 && at <= checkedAt && at <= now &&
    (!row.createdAt || at >= row.createdAt);
  const state = ["working", "waiting", "done", "error"].includes(row.status) ? row.stateChangedAt : null;
  const { startedAt, completedAt } = row.turnTiming ?? {};
  const lines: string[] = [];
  if (valid(startedAt)) {
    // Don't keep extrapolating if the worker misses two 30-second refreshes.
    if (row.status === "working" && completedAt === undefined && now - checkedAt <= 60_000)
      lines.push(t("Elapsed") + " " + duration(now - startedAt));
    if ((row.status === "done" || row.status === "error") && valid(completedAt) && completedAt >= startedAt)
      lines.push(t("Elapsed") + " " + duration(completedAt - startedAt));
  }
  const last = Math.max(0, ...[row.lastMessageAt, state, startedAt, completedAt].filter(valid));
  if (last) lines.push(t("Last activity") + " " + localTime(last));
  return lines.length ? lines.join("\n") + "\n" : "";
}
