'use strict';

const waiting = value => ['waiting', 'blocked', 'permission'].includes(value);

// worktree.ps (local and paired) and tab-only chatStatus carry the current
// state. Never promote a workspace permission, prompt text or an unread mark.
function agentNeedsAttention(agent) {
  const { state, activity, mainAgent } = agent;
  if (agent.interrupted || agent.restoredUnconfirmed || activity?.listed === false) return;
  const verdict = activity?.status;
  if (waiting(state) && (verdict == null || waiting(verdict))) return true;

  // A previous failure can survive in mainAgent while the session moves on.
  if (state !== 'done' || mainAgent?.state !== 'done' || mainAgent.outcome !== 'failure' ||
      (verdict != null && verdict !== 'failed')) return;
  const at = mainAgent.stateStartedAt;
  if (Number.isSafeInteger(at) && at > 0 && (agent.stateStartedAt == null || at >= agent.stateStartedAt))
    return true;
}

module.exports = { agentNeedsAttention };
