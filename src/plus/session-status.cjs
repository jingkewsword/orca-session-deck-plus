'use strict';

// Keep panel and metadata-only readers on the same outcome semantics.
function statusOf(agent) {
  if (agent.interrupted) return 'idle';
  if (agent.state === 'done') {
    if (agent.mainAgent?.outcome === 'failure') return 'error';
    if (['cancellation', 'superseded'].includes(agent.mainAgent?.outcome)) return 'idle';
    if (['unconfirmed', 'interruption'].includes(agent.mainAgent?.outcome)) return 'unknown';
    return 'done';
  }
  return ['waiting', 'blocked', 'permission'].includes(agent.state) ? 'waiting'
    : ['working', 'running'].includes(agent.state) ? 'working' : 'unknown';
}

module.exports = { statusOf };
