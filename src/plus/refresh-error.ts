// Only return fixed messages. Native failures can carry IPC or filesystem details.
export function inventoryFailure(error: unknown): string {
  const { code, stage } = (error ?? {}) as { code?: unknown; stage?: unknown };
  if (code === "capability_denied")
    return "Session Deck Plus needs Orca permission to read workspaces and agent sessions.";
  if (code === "local_unavailable") {
    switch (stage) {
      case "timeout": return "Local Orca timed out. Retry in a moment.";
      case "permission_denied": return "Local Orca denied access. Check permissions and retry.";
      case "response_identity": return "Could not verify the local Orca reply. Reopen the panel and retry.";
      case "method_not_found": return "Local Orca does not support this request. Check your Orca version.";
      case "transport": return "Communication with local Orca failed. Check that Orca is running and retry.";
    }
  }
  return "Local sessions unavailable. Check that Orca is running and retry.";
}
