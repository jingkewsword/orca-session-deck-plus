'use strict';

const { statusOf } = require('../src/plus/session-status.cjs');
const { validTimestamp } = require('../src/plus/native-timestamps.cjs');
const { localProfile, sessionId, sessions, parents, registeredBots, itemBots } = require('./snapshot-source.cjs');

const MAX_AGE = 30_000;
const time = n => validTimestamp(n) && n <= 8.64e15 ? n : null;

function freshness(snapshot, now = Date.now()) {
  if (!time(snapshot?.capturedAt) || !Array.isArray(snapshot.sessions) ||
      snapshot.capturedAt > now) return 'unavailable';
  if (now - snapshot.capturedAt > MAX_AGE) return 'stale';
  return snapshot.sessions.length ? 'fresh' : 'empty';
}

function stateOf({ turn, outcome }) {
  if (turn === 'open') return 'open';
  // The live host can positively report done. A stored settlement alone
  // cannot, so pass only known outcomes to the same mapper as the panel.
  if (turn !== 'settled' || !['success', 'failure', 'cancellation', 'superseded'].includes(outcome)) return null;
  return statusOf({ state: 'done', mainAgent: { outcome } });
}

function capture(dir) {
  const capturedAt = Date.now();
  const rows = new Map();
  const missing = [];
  let omitted = 0;
  for (const row of sessions(dir)) {
    if (!sessionId(row.id)) {
      omitted++;
      continue;
    }
    if (!row.workspace || typeof row.workspace !== 'string' || rows.has(row.id)) throw Error();
    rows.set(row.id, row);
  }
  if (omitted && !rows.size) throw Error();
  if (omitted) missing.push('unsupportedId=' + omitted);
  function optional(name, read) {
    try { return read(dir, rows); }
    catch { missing.push(name); return new Map(); }
  }
  const parent = optional('parentSessionId', parents);
  const ambiguous = [...parent.values()].filter(id => id === null).length;
  if (ambiguous) missing.push('ambiguousParent=' + ambiguous);
  const owners = optional('botRegistry', registeredBots);
  const items = optional('botItems', itemBots);
  function botId(row) {
    const owner = owners.get(row.workspace);
    const item = items.get(row.id);
    if (missing.includes('botRegistry')) return item ?? null;
    return owner && (item === undefined || item === owner) ? owner : null;
  }
  const snapshot = { capturedAt, sessions: Array.from(rows.values(), row => ({
    sessionId: row.id,
    botId: botId(row),
    parentSessionId: parent.get(row.id) ?? null,
    title: null,
    state: stateOf(row),
    lastActivityAt: Math.max(time(row.turnAt) ?? 0, time(row.activity) ?? 0) || null,
    unread: null,
  })) };
  return { snapshot, missing };
}

function main(args, read = () => capture(localProfile())) {
  if (!args.length) return {code: 2, status: 'disabled'};
  if (args.length === 1 && args[0] === '--sample')
    return {code: 0, status: 'synthetic', snapshot: require('./snapshot.sample.json')};
  if (args.length !== 1 || args[0] !== '--local-once') return {code: 2, status: 'invalid-arguments'};
  try {
    const {snapshot, missing} = read();
    const status = freshness(snapshot);
    if (status === 'unavailable') return {code: 3, status};
    if (status === 'stale') return {code: 4, status};
    return {code: 0, status, missing, snapshot};
  } catch { return {code: 3, status: 'unavailable'}; }
}

// A missing parent or failed ledger is not an empty child list. Partial
// results describe confirmed matches only, even when there are none.
function directChildren(result, parentId, now = Date.now()) {
  const parent = typeof parentId === 'string' && parentId.replace(/^orca_session_id:/, '');
  if (result?.code === 4) return { status: 'stale', sessions: null };
  if (result?.code !== 0 || !Array.isArray(result.missing) || !sessionId(parent))
    return { status: 'unavailable', sessions: null };
  const age = freshness(result.snapshot, now);
  if (age === 'stale') return { status: age, sessions: null };
  if (age !== 'fresh' || result.missing.includes('parentSessionId') ||
      !result.snapshot.sessions.some(row => row.sessionId === parent))
    return { status: 'unavailable', sessions: null };
  const matches = result.snapshot.sessions.filter(row => row.parentSessionId === parent);
  const partial = result.missing.some(s => /^(ambiguousParent|unsupportedId)=/.test(s));
  return { status: partial ? 'partial' : matches.length ? 'fresh' : 'empty',
    sessions: partial && !matches.length ? null : matches };
}

module.exports = { capture, freshness, directChildren, main };
if (require.main === module) {
  const result = main(process.argv.slice(2));
  process.exitCode = result.code;
  const warning = result.missing?.length ? ' missing=' + result.missing.join(',') : '';
  process.stderr.write(result.status + warning + '\n');
  if (result.snapshot) process.stdout.write(JSON.stringify(result.snapshot) + '\n');
}
