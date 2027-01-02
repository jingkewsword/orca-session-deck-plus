import type { Session } from "./protocol";

export function needsAttention(row: Session): boolean {
  // Offline snapshots retain the previous row's metadata.
  if (row.status === "offline") return false;
  if (row.botNeedsYou === true) return true;
  if (row.agentNeedsAttention !== true) return false;
  if (row.status === "waiting") return true;
  // A newer journal message can arrive before the next agent status.
  return row.status === "error" && row.stateChangedAt > 0 &&
    (row.lastMessageAt == null || row.lastMessageAt <= row.stateChangedAt);
}
