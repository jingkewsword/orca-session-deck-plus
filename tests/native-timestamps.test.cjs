'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const source = fs.readFileSync(require.resolve('../src/plus/native-timestamps.cjs'), 'utf8');
function load(sqlite) {
  const module = {exports:{}};
  require('node:vm').runInNewContext(source,{module,require(id) {
    if (id === 'node:path') return path;
    if (id === './metadata.cjs') return {safePath:()=>true};
    return sqlite(id);
  }});
  return module.exports.readSessionTimestamps;
}
test('native dates use only verified local chat rows and visible messages since clear', () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_chat_state(session_id,workspace_id,epoch);
    CREATE TABLE journal_items(session_id,epoch,sequence,hidden,root,subagent_row,kind,message_role,context_clear,payload_json);
    INSERT INTO agent_session_records VALUES ('one','{"createdAt":123,"location":{"workspaceId":"w","executionHostId":"local"}}');
    INSERT INTO journal_chat_state VALUES ('one','w',2);
    INSERT INTO journal_items VALUES
      ('one',2,1,0,1,0,'message','user',0,'{"observedAt":999}'),
      ('one',2,2,0,1,0,'clear',NULL,1,'{}'),
      ('one',2,3,0,1,0,'message','assistant',0,'{"observedAt":456}'),
      ('one',2,4,1,1,0,'message','user',0,'{"observedAt":999}'),
      ('one',1,5,0,1,0,'message','user',0,'{"observedAt":999}');
    PRAGMA query_only=ON;
  `);
  const read = load(id => ({DatabaseSync: function(file, options) {
    assert.equal(id,'node:sqlite');
    assert.equal(options.readOnly,true);
    return db;
  }}));
  const row = {hostId:'local', workspaceId:'w', sessionId:'one', tabId:'t'};
  const excluded = [{...row,hostId:'runtime:remote'}, {...row,terminalPane:true}, {...row,workspaceId:'other'}];
  const [dated,...rest] = read('/fixture',[row,...excluded]);
  assert.deepEqual({...dated},{...row,createdAt:123,lastMessageAt:456});
  assert.deepEqual(rest,excluded);
});

test('only the latest visible root turn after clear supplies paired timestamps', t => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_chat_state(session_id,workspace_id,epoch);
    CREATE TABLE journal_items(session_id,epoch,sequence,sequence_index,ordinal,hidden,root,
      subagent_row,kind,message_role,context_clear,turn_marker,payload_json);
    INSERT INTO agent_session_records VALUES ('one','{"createdAt":10,"location":{"workspaceId":"w","executionHostId":"local"}}');
    INSERT INTO journal_chat_state VALUES ('one','w',2);
  `);
  const insert = db.prepare("INSERT INTO journal_items VALUES ('one',2,?,?,?,?,1,0,?,NULL,?,?,?)");
  function turn(sequence, body, index = 0) {
    insert.run(sequence, index, sequence, 0, 'turn', 0, 1, JSON.stringify({body:{kind:'turn', ...body, prompt:'excluded'}}));
  }
  const read = load(() => ({DatabaseSync: function() {
    return {prepare: sql => db.prepare(sql), close() {}};
  }}));
  const row = {hostId:'local', workspaceId:'w', sessionId:'one', tabId:'t'};
  function check(timing) {
    const [dated] = read('/fixture',[row]);
    assert.deepEqual(JSON.parse(JSON.stringify(dated)),{...row, createdAt:10, ...(timing && {turnTiming:timing})});
  }
  turn(1, {state:'completed', startedAt:20, completedAt:40});
  check({startedAt:20, completedAt:40});
  turn(2, {state:'running', startedAt:50});
  turn(3, {state:'completed', startedAt:60, completedAt:70});
  db.exec('UPDATE journal_items SET hidden=1 WHERE sequence=3');
  turn(4, {state:'running', startedAt:80});
  db.exec('UPDATE journal_items SET subagent_row=1 WHERE sequence=4');
  turn(5, {state:'running', startedAt:90});
  db.exec('UPDATE journal_items SET epoch=1 WHERE sequence=5');
  check({startedAt:50});
  insert.run(6, 1, 6, 0, 'clear', 1, 0, '{}');
  turn(6, {state:'running', startedAt:100}, 0);
  check();
  turn(6, {state:'running', startedAt:110}, 2);
  check({startedAt:110});
  let sequence = 7;
  for (const body of [{state:'completed', completedAt:140}, {state:'completed', startedAt:120},
    {state:'completed', startedAt:150, completedAt:130}, {state:'running', startedAt:120, completedAt:130},
    {state:'running', startedAt:true}, {state:'running', startedAt:'120'}, {state:'running', requestedAt:180}]) {
    turn(sequence++, body);
    check();
  }
});

test('unavailable node:sqlite leaves original rows intact without another database provider', () => {
  const calls = [];
  const read = load(id => { calls.push(id); throw Error('unavailable'); });
  const rows = [{hostId:'local', sessionId:'s', tabId:'t'}];
  assert.equal(read('/fixture',rows),rows);
  assert.deepEqual(calls,['node:sqlite']);
});
