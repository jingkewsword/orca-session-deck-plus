'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const hook = registerHooks?.({
  resolve(specifier, context, next) {
    if (['../../filter-settings', './filter-settings', './session-window'].includes(specifier) && context.parentURL?.includes('/src/plus/classic/'))
      return next(specifier + '.ts', context);
    return next(specifier, context);
  }
});
const { inactiveBotRows } = require('../src/plus/classic/inactive-bots.ts');
const { readControls } = require('../src/plus/classic/light-visuals.ts');
const { rangeControl } = require('../src/plus/classic/range-control.ts');
const { timeRangeStart } = require('../src/plus/classic/filter-settings.ts');
const { translate } = require('../src/plus/classic/language.ts');
const { counts, visibleSessions } = require('../src/plus/classic/model.ts');
hook?.deregister();

const now = Date.UTC(2026, 11, 9, 12);
const bot = { id: 'bot', botId: 'b', botHome: true, botHomeChat: true, workspaceId: 'home', botNeedsYou: false,
  status: 'done', unread: false, stateChangedAt: now - 7200000, lastMessageAt: now - 7200000 };
const child = { ...bot, id: 'child', botId: undefined, botHome: false, botHomeChat: false, workspaceId: 'project' };
const parentLink = { from: bot.id, to: child.id, kind: 'parent' };

test('18 hours survives reload and includes exactly the rolling cutoff across midnight', () => {
  const html = require('node:fs').readFileSync(require.resolve('../src/plus/classic/dots.html'), 'utf8');
  const menu = html.split('id="completed"')[1].split('</select>')[0];
  assert.deepEqual([...menu.matchAll(/option value="([^"]+)"/g)].map(m => m[1]),
    ['hide', '30', '60', '180', '360', '1080', 'today', '4320', 'custom', 'all']);
  const prefs = readControls(JSON.parse(JSON.stringify({ completed: '1080', hideInactiveBots: true })));
  assert.equal(prefs.completed, '1080');
  assert.equal(prefs.hideInactiveBots, true);
  const time = new Date(2026, 11, 30, 2).getTime();
  const edge = time - 18 * 3600000;
  const rows = [{ ...bot, lastMessageAt: edge }, { ...child, lastMessageAt: edge - 1 }];
  assert.deepEqual(visibleSessions(rows, 'all', prefs.completed, time), [rows[0]]);
  assert.deepEqual(visibleSessions(rows, 'all', 'today', time), []);
  for (const offset of [0, 1])
    assert.equal(inactiveBotRows(rows, [parentLink], prefs.completed, time + offset, null).has(bot.id), offset === 1);
});

function timePicker(saved) {
  const select = {}, editor = {}, input = new EventTarget(), apply = new EventTarget();
  input.setAttribute = (key, value) => { input[key] = value; };
  const writes = [];
  const control = rangeControl(select, editor, input, apply, () => writes.push(control.preferences));
  control.restore(readControls(JSON.parse(JSON.stringify(saved))));
  function edit(target, value) {
    target.value = value;
    if (control.shouldSave(target)) writes.push(control.preferences);
  }
  return { control, editor, input, apply, writes, choose: value => edit(select, value), type: value => edit(input, value) };
}

test('custom minutes roll across midnight for individual rows and inactive Bots after reload', () => {
  const { control } = timePicker({ completed: 'custom', customMinutes: 95 });
  const time = new Date(2026, 11, 30, 1).getTime();
  const edge = time - 95 * 60000;
  const pair = [{ ...bot, lastMessageAt: edge }, { ...child, lastMessageAt: edge - 1 }];
  const rows = [...pair, { ...bot, id: 'sibling', lastMessageAt: edge - 1, stateChangedAt: time, unread: true },
    { ...child, id: 'status', lastMessageAt: null, stateChangedAt: edge },
    { ...child, id: 'created', status: 'unknown', lastMessageAt: null, createdAt: time },
    { ...child, id: 'missing', status: 'offline', lastMessageAt: null, stateChangedAt: time },
    { ...child, id: 'future', lastMessageAt: time + 60000 },
    { ...child, id: 'working', status: 'working' }, { ...child, id: 'waiting', status: 'waiting' },
    { ...bot, id: 'attention', botNeedsYou: true }];
  const visible = (offset, state = 'all') => visibleSessions(rows, state, control.value, time + offset).map(row => row.id);
  assert.deepEqual(visible(0), ['bot', 'status', 'created', 'working', 'waiting', 'attention']);
  assert.deepEqual(visible(1), ['created', 'working', 'waiting', 'attention']);
  assert.deepEqual(visible(15000, 'waiting'), ['waiting', 'attention']);
  for (const offset of [0, 1])
    assert.equal(inactiveBotRows(pair, [parentLink], control.value, time + offset, null).has(bot.id), offset === 1);
});

test('attention uses the applied window while a custom duration is being edited', () => {
  const { needsAttention } = require('../src/plus/classic/attention.ts');
  const picker = timePicker({ completed: '1080' });
  const waiting = { ...child, status: 'waiting', agentNeedsAttention: true };
  const failed = { ...child, id: 'failure', status: 'error', agentNeedsAttention: true };
  const rows = [waiting, failed, { ...bot, botNeedsYou: true }, { ...child, unread: true }];
  const matches = () => visibleSessions(rows.filter(needsAttention), 'all', picker.control.value, now);
  picker.choose('custom');
  picker.type('95');
  assert.deepEqual(matches(), rows.slice(0, 3));
  picker.apply.dispatchEvent(new Event('click'));
  assert.deepEqual(matches(), [waiting, rows[2]]);
  picker.type('150');
  assert.deepEqual(matches(), [waiting, rows[2]]);
});

test('custom drafts stay separate from saved filters, Apply and Enter survive preset round trips', () => {
  const picker = timePicker({ completed: '1080' });
  picker.choose('custom');
  assert.equal(picker.editor.hidden, false);
  for (const invalid of ['', ' ', '-1', '0', '1.5', '1e2', '0x10', 'NaN', 'Infinity', '525601', '9'.repeat(400)]) {
    picker.type(invalid);
    assert.equal(picker.apply.disabled, true);
    assert.equal(picker.input['aria-invalid'], 'true');
    picker.apply.dispatchEvent(new Event('click'));
  }
  picker.type('95');
  assert.equal(picker.control.value, '1080');
  assert.equal(picker.control.shouldSave(new EventTarget()), true);
  assert.equal(picker.control.preferences.completed, '1080');
  assert.deepEqual(picker.writes, []);
  picker.apply.dispatchEvent(new Event('click'));
  assert.deepEqual(picker.writes, [{ completed: 'custom', customMinutes: 95 }]);
  picker.type('0');
  picker.control.reset();
  assert.equal(picker.input.value, '95');
  picker.choose('today');
  assert.equal(picker.editor.hidden, true);
  const reopened = timePicker(picker.writes.at(-1));
  assert.equal(reopened.control.value, 'today');
  reopened.choose('custom');
  assert.equal(reopened.input.value, '95');
  reopened.type('120');
  reopened.input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.equal(timePicker(reopened.writes[0]).control.value, 'custom:120');
});

test('legacy values, custom bounds, corrupt preferences and labels', () => {
  for (const completed of ['hide', '30', '60', '180', '360', '1080', 'today', '4320', 'all'])
    assert.equal(timePicker({ completed }).control.value, completed);
  for (const customMinutes of [1, 525600]) {
    const { control } = timePicker({ completed: 'custom', customMinutes });
    assert.equal(timeRangeStart(control.value, now), now - customMinutes * 60000);
    assert.equal(timeRangeStart(control.value, NaN), null);
  }
  for (const customMinutes of [undefined, null, false, '45', {}, [], NaN, Infinity, -1, 0, .5, 525601, Number.MAX_VALUE]) {
    const saved = readControls({ completed: 'custom', customMinutes, hideInactiveBots: true });
    assert.equal(saved.completed, '60');
    assert.equal(saved.customMinutes, undefined);
    assert.equal(saved.hideInactiveBots, true);
    assert.equal(readControls({ completed: '1080', customMinutes }).completed, '1080');
  }
  for (const completed of ['custom:95', '95', 1080, '', null, {}])
    assert.equal(readControls({ completed }).completed, '60');
  assert.equal(translate('Custom', 'zh'), '自定义');
  assert.equal(translate('Whole minutes (1–525600)', 'zh'), '分钟（1–525600 的整数）');
  assert.equal(translate('Apply', 'zh'), '应用');
});

test('30 minutes applies independently to every Bot chat, worker and unknown tab even when siblings are active', () => {
  const edge = now - 30 * 60000;
  const recent = { ...bot, id: 'recent', lastMessageAt: edge };
  const stale = { ...bot, id: 'old', lastMessageAt: edge - 1, stateChangedAt: now, unread: true };
  const gray = { ...child, id: 'gray', status: 'unknown', lastMessageAt: null, stateChangedAt: now, unread: null };
  const rows = [recent, stale, gray, { ...gray, id: 'new', createdAt: now },
    { ...child, lastMessageAt: edge - 1 }, { ...child, id: 'fresh-worker', lastMessageAt: now },
    { ...stale, id: 'error', status: 'error' }, { ...stale, id: 'future', lastMessageAt: now + 5000 },
    { ...stale, id: 'working', status: 'working' }, { ...stale, id: 'waiting', status: 'waiting' },
    { ...stale, id: 'attention', botNeedsYou: true }];
  const visible = time => visibleSessions(rows, 'all', '30', time).map(row => row.id);
  assert.deepEqual(visible(now), ['recent', 'new', 'fresh-worker', 'working', 'waiting', 'attention']);
  assert.deepEqual(visible(now + 1), ['new', 'fresh-worker', 'working', 'waiting', 'attention']);
  assert.deepEqual(visibleSessions(rows, 'all', 'all', now), rows);
  assert.deepEqual(visibleSessions(rows, 'unknown', '30', now).map(r => r.id), ['new']);
});

test('the Bot activity window is opt-in; old sleep preference is deliberately retired', () => {
  assert.equal(readControls(null).completed, '60');
  assert.equal(readControls({ hideSleepingBots: true }).hideInactiveBots, false);
  const prefs = readControls({ completed: '180', hideInactiveBots: true, hidePausedBots: true, hideSleepingWorkers: true });
  assert.equal(prefs.completed, '180');
  assert.ok(prefs.hideInactiveBots && prefs.hidePausedBots && prefs.hideSleepingWorkers);
  for (const [range, hidden] of [['30', true], ['60', true], ['180', false], ['all', false], ['hide', false]]) {
    assert.equal(inactiveBotRows([bot, child], [parentLink], range, now, null).has(bot.id), hidden);
  }
});

test('never hide a Bot with an unknown, active, recent or selected associated session', () => {
  const hide = (rows, selected = null) => inactiveBotRows(rows, [parentLink], '60', now, selected).has(bot.id);
  assert.equal(hide([bot, child]), true);
  for (const changes of [{ lastMessageAt: now }, { lastMessageAt: null }, { unread: true }, { unread: null }, { status: 'working' }, { status: 'waiting' }, { status: 'unknown' }]) {
    assert.equal(hide([{ ...bot, ...changes }, child]), false);
    assert.equal(hide([bot, { ...child, ...changes }]), false);
  }
  for (const attention of [true, null, undefined]) assert.equal(hide([{ ...bot, botNeedsYou: attention }]), false);
  for (const current of [bot.id, child.id]) assert.equal(hide([bot, child], current), false);
  assert.equal(hide([bot, { ...bot, id: 'unmatched', botId: undefined }]), false);
});

test('inactivity must not hide a side chat with Needs You or unknown attention', () => {
  const side = { ...bot, id: 'side', botHomeChat: false };
  const hidden = rows => [...inactiveBotRows(rows, [], '60', now, null)];
  assert.deepEqual(hidden([bot, side]), ['bot', 'side']);
  for (const attention of [true, null, undefined]) {
    assert.deepEqual(hidden([bot, { ...side, botNeedsYou: attention }]), []);
  }
});

test('Needs You stays visible through Waiting/time filters, while working counts remain accurate', () => {
  const active = { ...bot, status: 'working', botNeedsYou: true };
  const done = { ...bot, status: 'done', botNeedsYou: true };
  const wait = { ...bot, status: 'waiting', botNeedsYou: true };
  assert.deepEqual(visibleSessions([active, done, wait, bot], 'waiting', 'hide', now), [active, done, wait]);
  assert.equal(counts([active, done, wait, bot]).waiting, 3);
  assert.equal(counts([active, done, wait, bot]).working, 1);
});
