'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {sessionTiming} = require('../src/plus/classic/session-timing.ts');
const {translate} = require('../src/plus/classic/language.ts');

const now = new Date(2026, 5, 4, 0, 0, 10).getTime();
const row = {id:'example', status:'working', stateChangedAt:now - 30000, lastMessageAt:now - 15000,
  createdAt:now - 90000000, turnTiming:{startedAt:now - 65000}};
const en = text => text;
const timing = (changes, at = now) => sessionTiming({...row, ...changes}, en, now, at);

test('elapsed advances across midnight while last activity stays in local time', () => {
  assert.equal(timing({}), 'Elapsed 00:01:05\nLast activity 2026-06-03 23:59:55\n');
  assert.equal(timing({}, now + 1500), 'Elapsed 00:01:06\nLast activity 2026-06-03 23:59:55\n');
  assert.equal(sessionTiming({...row, botNeedsYou:true, stateChangedAt:now}, s => translate(s,'zh'), now, now),
    '本轮耗时 00:01:05\n最后活动 2026-06-04 00:00:10\n');
  assert.match(timing({turnTiming:{startedAt:now - 86400000}}), /^Elapsed 24:00:00/);
  assert.doesNotMatch(timing({}, now + 60001), /Elapsed/);
});

test('stopped, mismatched and new turns never extend an old run', () => {
  const closed = {startedAt:now - 65000, completedAt:now - 5000};
  for (const status of ['done','error']) {
    const completed = {status, turnTiming:closed};
    assert.equal(timing(completed), 'Elapsed 00:01:00\nLast activity 2026-06-04 00:00:05\n');
    assert.equal(timing(completed, now + 3600000), timing(completed));
  }
  for (const status of ['done','error','idle','waiting','unknown','offline'])
    assert.doesNotMatch(timing({status}), /Elapsed/);
  assert.equal(timing({status:'offline'}), '');
  assert.doesNotMatch(timing({turnTiming:closed}), /Elapsed/);
  assert.match(timing({turnTiming:{startedAt:now - 1000}}), /^Elapsed 00:00:01\nLast activity 2026-06-04 00:00:09/);
});

test('missing, conflicting or future evidence cannot seed a timer', () => {
  assert.equal(timing({}, now - 1), '');
  assert.equal(timing({turnTiming:undefined, updatedAt:now}), 'Last activity 2026-06-03 23:59:55\n');
  assert.equal(timing({status:'unknown', lastMessageAt:null, turnTiming:undefined}), '');
  for (const startedAt of [null, 0, -1, 0.5, NaN, Infinity, '100', row.createdAt - 1, now + 1]) {
    assert.doesNotMatch(timing({turnTiming:{startedAt}}, now + 1000), /Elapsed/);
  }
  for (const completedAt of [now + 1, now - 70000, NaN, null]) {
    assert.doesNotMatch(timing({status:'done', turnTiming:{...row.turnTiming, completedAt}}), /Elapsed/);
  }
});

test('the generated panel timer updates only the visible working tooltip', async t => {
  const {stripTypeScriptTypes} = require('node:module');
  const path = require('node:path');
  const entry = require('../orca-plugin.json').contributes.panels[0].entry;
  const source = require('node:fs').readFileSync(path.resolve(__dirname, '..', path.dirname(entry), 'dots.ts'), 'utf8');
  const tooltip = {style:{}, offsetWidth:200, offsetHeight:80};
  const light = {row:{...row, title:'Example', workspace:'Project', navigation:'bot'},
    button:{getBoundingClientRect:() => ({left:0, bottom:20})}};
  let tick, clock = now;
  const {deckRefresh} = require('../src/plus/classic/refresh.ts');
  const refreshes = deckRefresh(async () => { throw {code:'timeout'}; }, () => {}, () => {});
  t.after(refreshes.dispose);
  const context = {tooltip, light, activeTooltip:null, activeNode:undefined, menu:{visible:() => false},
    document:{hidden:false}, panelClosed:false, showTooltipSetting:{checked:true}, pendingOpen:null,
    snapshot:{checkedAt:now}, refreshes, t:en, innerWidth:300, innerHeight:600,
    tooltipState:require('../src/plus/classic/tooltip-state.ts').tooltipState,
    sessionTiming:(r,t,at) => sessionTiming(r,t,at,clock),
    drawLinks(){}, updateLanguage(){}, readCurrentSession(){}, setInterval(fn){ tick = fn; }};
  const show = source.slice(source.indexOf('function showTooltip('), source.indexOf('function hideTooltip('));
  const timer = source.slice(source.indexOf('const currentTimer ='), source.indexOf('function updateWindow('));
  require('node:vm').runInNewContext(stripTypeScriptTypes(show + timer + 'showTooltip(light);'), context);
  assert.equal(tooltip.textContent, '[Project] Example\n⏳ Working\nElapsed 00:01:05\nLast activity 2026-06-03 23:59:55\nClick to request Bot chat focus');
  clock += 1500;
  tick();
  assert.match(tooltip.textContent, /Elapsed 00:01:06/);
  await refreshes.read(true, false);
  refreshes.receive({checkedAt:now, publication:1, inventoryChanged:false, error:null});
  tick();
  assert.doesNotMatch(tooltip.textContent, /Elapsed|Last activity/);
  refreshes.receive({checkedAt:clock, publication:2, inventoryChanged:true, error:null});
  tick();
  assert.match(tooltip.textContent, /Elapsed 00:01:06/);
  tooltip.hidden = true;
  clock += 1500;
  tick();
  assert.equal(tooltip.hidden, true);
  assert.match(tooltip.textContent, /Elapsed 00:01:06/);
});
