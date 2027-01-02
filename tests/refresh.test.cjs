const test = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { deckRefresh, lastRefresh } = require('../src/plus/classic/refresh.ts');
const { translate } = require('../src/plus/classic/language.ts');
const { inventoryFailure } = require('../src/plus/refresh-error.ts');
const zh = text => translate(text, 'zh');
const en = text => translate(text, 'en');

test('native refresh diagnostics require known stages and use fixed bilingual messages', () => {
  for (const [stage, english, chinese] of [
    ['timeout', /timed out/, /超时/],
    ['transport', /Communication/, /通信失败/],
    ['response_identity', /verify/, /验证/],
    ['permission_denied', /denied access/, /拒绝访问/],
    ['method_not_found', /version/, /版本/],
    ['guard', /unavailable/, /不可用/],
  ]) {
    const message = inventoryFailure({ code: 'local_unavailable', stage });
    assert.match(en(message), english);
    assert.match(zh(message), chinese);
  }
  const hidden = { code: 'synthetic_detail', stage: 'timeout', message: 'synthetic_detail' };
  assert.equal(inventoryFailure(hidden), inventoryFailure(null));
  assert.match(zh(inventoryFailure({ code: 'capability_denied' })), /允许/);
  assert.equal(zh('Retry'), '重试');
  assert.equal(zh('Last successful local refresh'), '本机上次刷新成功');
  assert.equal(lastRefresh(0, 'zh-CN', zh), '未知');
  assert.equal(lastRefresh(undefined, 'en', en), 'Unknown');
  const instant = new Date(2025, 0, 3, 15, 4, 5);
  assert.match(lastRefresh(+instant, 'zh-CN', zh), /2025.*15:04:05/);
  assert.match(lastRefresh(+instant, 'en', en), /2025.*3:04:05/);
});

async function loadWorker(t) {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('/src/') && specifier.startsWith('.') && !/\.\w+$/.test(specifier))
        specifier += '.ts';
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  return import('../src/plus/deck-worker.ts');
}

test('empty local success, paired outage, cache, failure and forced recovery through deck.paired', async t => {
  const { createDeckWorker } = await loadWorker(t);
  const { createPlusAdapter } = await import('../src/plus/adapter.ts');
  const handlers = new Map(), logs = [], statuses = [];
  let now = 1000, reads = 0, snapshot;
  t.mock.method(Date, 'now', () => now);
  const runtime = {
    async inventory() {
      reads++;
      if (reads === 2 || reads === 5) return {
        sessions: [], warnings: [], relations: [], offlineDevices: reads === 2 ? ['Tablet'] : [],
      };
      throw { code: 'local_unavailable', stage: 'timeout', message: 'synthetic_detail' };
    },
  };
  const worker = createDeckWorker(api => createPlusAdapter(api, { runtime }));
  const panel = deckRefresh((refresh, paired) => handlers.get('deck.paired')({ refresh, paired }),
    value => { snapshot = value; }, () => {});
  worker.activate({
    grantedCapabilities: ['agent:read', 'workspace:read'], events: { on: () => ({ dispose() {} }) },
    commands: { register() {} }, log: message => logs.push(message),
    panels: { handle: (name, fn) => handlers.set(name, fn), post: (_, value) => panel.receive(value) },
    host: { call: async (name, args) => { if (name === 'statusBar.update') statuses.push(args); } },
  });
  t.after(() => { panel.dispose(); worker.deactivate(); });
  await panel.read(false, true);
  assert.match(zh(panel.error), /超时/);
  assert.equal(snapshot.checkedAt, 0);
  assert.doesNotMatch(JSON.stringify({ snapshot, statuses, logs }), /synthetic_detail/);
  now = 2000;
  await panel.read(true, true);
  assert.equal(snapshot.checkedAt, 2000);
  assert.equal(panel.error, '');
  assert.deepEqual(snapshot.offlineDevices, ['Tablet']);
  assert.equal(statuses.at(-1).text, 'Sessions 0 working');
  now = 3000;
  await panel.read(false, true);
  assert.equal(reads, 2);
  for (const at of [4000, 5000]) {
    now = at;
    await panel.read(true, true);
    assert.equal(snapshot.checkedAt, 2000);
    assert.equal(panel.status, 'Refresh failed');
    assert.match(panel.error, /timed out/);
  }
  now = 6000;
  const retry = panel.read(true, true);
  assert.equal(snapshot.checkedAt, 2000);
  await retry;
  assert.equal(snapshot.checkedAt, 6000);
  assert.equal(snapshot.error, null);
  assert.equal(panel.status, 'Refreshed');
  assert.equal(panel.error, '');
  assert.deepEqual(snapshot.offlineDevices, []);
  assert.equal(reads, 5);
});

test('disabling paired computers cannot turn a timed-out refresh into a success', async t => {
  const { createDeckWorker } = await loadWorker(t);
  const handlers = new Map(), applied = [];
  const blocked = Promise.withResolvers(), timeout = Promise.withResolvers();
  let enabled = false, result, now = 1000;
  t.mock.method(Date, 'now', () => now);
  const worker = createDeckWorker(() => ({
    setPaired(next) { const changed = enabled !== next; enabled = next; return changed; },
    async inventory() {
      if (!enabled) await blocked.promise;
      return { sessions: [], warnings: [], offlineDevices: enabled ? ['Tablet'] : [] };
    },
  }));
  const panel = deckRefresh((refresh, paired) => {
    result = handlers.get('deck.paired')({ refresh, paired });
    return paired ? result : timeout.promise;
  }, value => applied.push(value), () => {});
  worker.activate({
    grantedCapabilities: [], commands: { register() {} }, events: { on: () => ({ dispose() {} }) },
    panels: { handle: (name, fn) => handlers.set(name, fn), post: (_, value) => panel.receive(value) },
    host: { call: async () => null },
  });
  t.after(() => { blocked.resolve(); panel.dispose(); worker.deactivate(); });
  await panel.read(false, true);
  now = 2000;
  const read = panel.read(true, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(applied.length, 2);
  assert.ok(applied[1].publication > applied[0].publication);
  assert.equal(applied[1].offlineDevices, undefined);
  assert.equal(applied[1].checkedAt, 1000);
  timeout.reject({ code: 'timeout' });
  await read;
  assert.equal(panel.status, 'Refresh failed');
  assert.match(panel.error, /timed out/);
  assert.equal(panel.busy, false);
  blocked.resolve();
  await result;
  assert.equal(applied.at(-1).checkedAt, 2000);
  assert.equal(panel.error, '');
  assert.equal(panel.status, '');
});

test('a new inventory push survives a lost reply, even within the same millisecond', async t => {
  const reply = Promise.withResolvers();
  const panel = deckRefresh(() => reply.promise, () => {}, () => {});
  t.after(panel.dispose);
  const first = { checkedAt: 500, publication: 1, error: null };
  panel.receive(first);
  const read = panel.read(true, false);
  panel.receive({ ...first, publication: 2, inventoryChanged: true });
  reply.reject({ code: 'timeout' });
  await read;
  assert.equal(panel.status, 'Refreshed');
  assert.equal(panel.error, '');
});

test('overlapping preference changes, duplicate retry, old replies and automatic recovery', async t => {
  const pending = [], applied = [];
  const panel = deckRefresh((refresh, paired) => new Promise((resolve, reject) => {
    pending.push({ refresh, paired, resolve, reject });
  }), value => applied.push(value), () => {});
  t.after(panel.dispose);
  const old = panel.read(false, true);
  const active = panel.read(true, false);
  await panel.read(true, false);
  assert.equal(pending.length, 2);
  assert.equal(pending[1].refresh, true);
  pending[0].reject({ code: 'unavailable' });
  await old;
  assert.equal(panel.busy, true);
  assert.equal(panel.status, 'Refreshing…');
  const cached = { checkedAt: 500, publication: 1, error: null };
  const failed = { ...cached, publication: 2, error: 'Local Orca timed out. Retry in a moment.' };
  panel.receive(failed);
  pending[1].resolve(cached);
  await active;
  assert.equal(panel.busy, false);
  assert.equal(panel.status, 'Refresh failed');
  assert.equal(panel.error, failed.error);
  panel.receive({ ...cached, publication: 3, checkedAt: 700 });
  panel.receive(failed);
  assert.equal(panel.status, '');
  assert.equal(panel.error, '');
  assert.deepEqual(applied.map(x => x.publication), [2, 3]);
  const late = panel.read(true, false);
  panel.dispose();
  pending[2].resolve({ ...failed, publication: 4 });
  await late;
  assert.equal(applied.length, 2);
});

test('panel request failures before a snapshot are localized and never echo error fields', async t => {
  let code;
  const panel = deckRefresh(async () => { throw { code, message: 'synthetic_detail' }; }, assert.fail, () => {});
  t.after(panel.dispose);
  for (const [failure, message, translated] of [
    ['timeout', /timed out/, /超时/],
    ['unavailable', /worker/, /后台服务/],
    ['synthetic_detail', /did not load/, /加载失败/],
  ]) {
    code = failure;
    await panel.read(true, true);
    assert.match(panel.error, message);
    assert.match(zh(panel.error), translated);
    assert.doesNotMatch(panel.error, /synthetic_detail/);
    assert.equal(panel.busy, false);
  }
});
