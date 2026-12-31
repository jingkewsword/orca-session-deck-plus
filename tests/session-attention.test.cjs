'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { projectInventory } = require('../src/plus/local-runtime.cjs');
const { needsAttention } = require('../src/plus/classic/attention.ts');
const { translate } = require('../src/plus/classic/language.ts');

const now = Date.UTC(2026, 10, 10, 12);
const failure = { state: 'done', outcome: 'failure', stateStartedAt: now };
function project(fields, tabOnly = false) {
  const workspace = { worktreeId: 'w', hostId: 'local', status: 'permission',
    agents: tabOnly ? [] : [{ paneKey: 'structured-agent-session-chat:leaf', stateStartedAt: now, ...fields }] };
  const tab = { type: 'agent-session', id: 'tab', sessionId: 'chat', leafId: 'leaf',
    chatStatus: tabOnly ? fields : { state: 'waiting' } };
  return projectInventory({ worktrees: [workspace] }, { snapshots: [{ worktree: 'w', tabs: [tab] }] }).sessions[0];
}

test('current waits, explicit permissions and confirmed failures survive the panel wire', () => {
  for (const tabOnly of [false, true]) {
    for (const state of ['waiting', 'blocked', 'permission', 'done']) {
      const row = project({ state, ...(state === 'done' ? { mainAgent: failure } : {}) }, tabOnly);
      assert.equal(needsAttention(JSON.parse(JSON.stringify(row))), true, state);
    }
    assert.equal(needsAttention(project({}, tabOnly)), false);
  }
});

test('unread, stale, uncertain and recovered states do not keep a session in the results', () => {
  for (const fields of [
    { state: 'done', activity: { unread: true } }, { state: 'idle' }, { state: 'open' },
    { state: 'waiting', interrupted: true }, { state: 'blocked', activity: { listed: false } },
    { state: 'waiting', activity: { status: 'idle' } }, { state: 'waiting', activity: { status: 'unverifiable' } },
    { state: 'working', mainAgent: failure }, { state: 'done', mainAgent: failure, stateStartedAt: now + 1 },
    { state: 'done', mainAgent: failure, activity: { status: 'working' } },
    { state: 'done', mainAgent: { ...failure, state: 'working' } },
    { state: 'done', mainAgent: { ...failure, stateStartedAt: 0 } },
    ...['success', 'cancellation', 'interruption', 'superseded', 'unconfirmed'].map(outcome =>
      ({ state: 'done', mainAgent: { ...failure, outcome } })),
  ]) assert.equal(needsAttention(project(fields)), false, JSON.stringify(fields));
  const failed = project({ state: 'done', mainAgent: failure });
  assert.equal(needsAttention({ ...failed, lastMessageAt: now + 1 }), false);
  assert.equal(needsAttention({ ...failed, status: 'offline', botNeedsYou: true }), false);
  const bot = { ...project({ state: 'working' }), botNeedsYou: true };
  assert.equal(needsAttention(bot), true);
  for (const botNeedsYou of [false, null, undefined]) assert.equal(needsAttention({ ...bot, botNeedsYou }), false);
});

test('attention intersects with the classic state and time filters and keeps Bot identity', t => {
  const hook = require('node:module').registerHooks({
    resolve(name, context, next) {
      return next(name.endsWith('/filter-settings') ? name + '.ts' : name, context);
    }
  });
  t.after(() => hook.deregister());
  const { visibleSessions } = require('../src/plus/classic/session-window.ts');
  const waiting = project({ state: 'waiting' });
  const bot = { id: 'bot', navigation: 'bot', status: 'working', botNeedsYou: true, unread: false };
  const failed = { ...project({ state: 'done', mainAgent: failure }), id: 'failed', unread: true };
  const old = { ...failed, id: 'old', lastMessageAt: now - 7200000 };
  const rows = [waiting, bot, failed, old, project({ state: 'done', activity: { unread: true } })];
  const matches = (state, range) => visibleSessions(rows.filter(needsAttention), state, range, now);
  assert.deepEqual(matches('all', '60'), [waiting, bot, failed]);
  assert.deepEqual(matches('error', 'all'), [failed, old]);
  assert.deepEqual(matches('all', 'hide'), [waiting, bot]);
  assert.strictEqual(matches('working', '60')[0], bot);
  assert.equal(translate('Needs attention', 'zh'), '需要关注');
  assert.equal(translate('Needs attention', 'en'), 'Needs attention');
});
