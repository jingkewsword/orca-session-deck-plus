'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { capture, main, freshness, directChildren } = require('../scripts/local-snapshot.cjs');
const { statusOf } = require('../src/plus/local-runtime.cjs');
const { reconcile } = require('../src/plus/ownership.cjs');
const { validTimestamp } = require('../src/plus/native-timestamps.cjs');
const sample = require('../scripts/snapshot.sample.json');
const entry = path.resolve(__dirname, '../scripts/local-snapshot.cjs');
const [p,c,x] = sample.sessions.map(r => r.sessionId);
const bot = sample.sessions[0].botId;
const marker = 'FORBIDDEN_SAMPLE';
const folder = 'folder:55555555-5555-4555-8555-555555555555';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(__dirname, '.snapshot-'));
  const app = path.join(home, 'AppData', 'Roaming');
  const dir = path.join(app, 'orca');
  fs.mkdirSync(dir, {recursive:true});
  const handles = [];
  t.after(() => {
    for (const db of handles) db.close();
    fs.rmSync(home, {recursive:true});
  });
  function create(name, schema) {
    const db = new DatabaseSync(path.join(dir,name));
    handles.push(db);
    db.exec('PRAGMA journal_mode=WAL;' + schema);
    return db;
  }
  const d = create('agent-session-domain.db', `
    CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, record_json TEXT);
    CREATE TABLE journal_chat_state(session_id TEXT, workspace_id TEXT, last_activity_at INTEGER);
    CREATE VIEW journal_items AS SELECT forbidden_read() AS payload_json;`);
  const o = create('orchestration.db', `
    CREATE TABLE dispatch_contexts(id, creator_orca_session_id, assignee_orca_session_id,
      assignee_pane_key, host_scope, dispatched_at, brief_context);
    CREATE TABLE worker_dispatches(dispatch_id,worktree_id);`);
  const b = create('bot-items.sqlite', 'CREATE TABLE items(owner_bot_id,chat_id,acts_for_accounts,body);');
  fs.mkdirSync(path.join(dir,'profiles','only'),{recursive:true});
  const registry = create('profiles/only/profile-state.db',
    'CREATE TABLE profile_state_documents(domain TEXT PRIMARY KEY,payload TEXT);');
  function register(domain, rows) {
    registry.prepare('INSERT OR REPLACE INTO profile_state_documents VALUES (?,?)').run(domain, JSON.stringify(rows));
  }
  register('folderWorkspaces',[{id:folder.slice(7),connectionId:null}]);
  register('bots',[{id:bot,folderWorkspaceId:folder.slice(7),hostId:'local',name:marker}]);
  function add(id, turn, extra = {}) {
    const record = { sessionId:id, location:{workspaceId:id===p?folder:'work',executionHostId:'local'},
      conversationNameSource:'auto', conversationName:marker, summary:marker,
      lastTurn:turn && {...turn, prompt:marker, reply:marker}, ...extra };
    d.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(id, JSON.stringify(record));
  }
  function edge(parent=p, child=c, workspace='work', host='local') {
    const id = o.prepare('SELECT count(*) n FROM dispatch_contexts').get().n;
    o.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?)').run(id,parent,child,
      'structured-agent-session-'+child+':leaf',JSON.stringify({hostId:host,kind:host}),1,marker);
    o.prepare('INSERT INTO worker_dispatches VALUES (?,?)').run(id,workspace);
  }
  function seed() {
    add(p,{state:'open',at:1798588794000},{conversationName:'Synthetic coordinator',conversationNameSource:'user'});
    add(c,{state:'settled',outcome:'cancellation',at:1798588790000});
    add(x);
    d.prepare('INSERT INTO journal_chat_state VALUES (?,?,?)').run(p,folder,1798588795000);
    d.prepare('INSERT INTO journal_chat_state VALUES (?,?,?)').run(x,'wrong',1798588796000);
    b.prepare('INSERT INTO items VALUES (?,?,NULL,?)').run(bot,'orca_session_id:'+p,marker);
    edge();
  }
  const env = {...process.env, USERPROFILE:home, HOME:home, APPDATA:app, ORCA_USER_DATA_PATH:dir};
  return {dir,d,b,o,add,edge,seed,env,register,closeRegistry:() => handles.pop().close()};
}

function cli(args,env) {
  return spawnSync(process.execPath,[entry,...args],{encoding:'utf8',windowsHide:true,env});
}

test('disabled by default and on unknown flags, synthetic sample never opens profile', () => {
  const never = () => assert.fail('unexpected access');
  assert.equal(main([],never).code,2);
  assert.equal(main(['--user-titles'],never).code,2);
  assert.equal(main(['--local-once','--anything'],never).code,2);
  const off = cli([]);
  assert.equal(off.status,2);
  assert.equal(off.stdout,'');
  const demo = cli(['--sample']);
  assert.equal(demo.status,0);
  assert.deepEqual(JSON.parse(demo.stdout),sample);
});

test('only seven fields, exact dispatch and owner, no titles, timestamps and idle', t => {
  const f = fixture(t);
  f.seed();
  const before = f.d.prepare('PRAGMA data_version').get().data_version;
  const result = capture(f.dir);
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(result.snapshot.sessions,sample.sessions);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(capture(f.dir).snapshot.sessions.every(s => s.title===null));
  assert.equal(f.d.prepare('PRAGMA data_version').get().data_version,before);
});

test('Windows entry on an isolated profile, no real fallback', {skip:process.platform!=='win32'}, t => {
  const f = fixture(t);
  f.seed();
  const r = cli(['--local-once'],f.env);
  assert.equal(r.status,0);
  assert.equal(r.stderr.trim(),'fresh');
  assert.deepEqual(JSON.parse(r.stdout).sessions,sample.sessions.map(row=>({...row,title:null})));
  assert.equal(cli(['--local-once'],{...f.env,ORCA_USER_DATA_PATH:f.dir+'-wrong'}).status,3);
});

test('empty vs unsupported vs degraded, no error payload', t => {
  const f = fixture(t);
  assert.equal(freshness(capture(f.dir).snapshot),'empty');
  f.d.exec("INSERT INTO agent_session_records VALUES ('unknown','{}')");
  assert.throws(()=>capture(f.dir));
  f.d.exec('DELETE FROM agent_session_records');
  f.add('opaque');
  const call = () => main(['--local-once'],()=>capture(f.dir));
  assert.deepEqual(call(),{code:3,status:'unavailable'});
  f.add(p);
  f.o.exec('DROP TABLE dispatch_contexts');
  f.b.exec('DROP TABLE items');
  assert.deepEqual(call().missing,['unsupportedId=1','parentSessionId','botItems']);
  f.d.exec('DROP TABLE agent_session_records');
  assert.deepEqual(call(),{code:3,status:'unavailable'});
  assert.deepEqual(main(['--local-once'],()=>{throw Error(marker)}),{code:3,status:'unavailable'});
});

test('registered local Bot folders include chats without items, never inherit via dispatch', t => {
  const f = fixture(t);
  f.seed();
  const id='44444444-4444-4444-8444-444444444444';
  f.add(id,null,{location:{workspaceId:folder,executionHostId:'local'}});
  const owner = sid => capture(f.dir).snapshot.sessions.find(s=>s.sessionId===sid).botId;
  assert.equal(owner(id),bot);
  assert.equal(owner(c),null);
  const registered = {id:bot,folderWorkspaceId:folder.slice(7),hostId:'local'};
  f.register('bots',[]);
  f.register('botsNewerAgents',[registered]);
  assert.equal(owner(id),bot);
  f.register('bots',[{...registered,id:c}]);
  assert.equal(owner(id),null);
  f.register('bots',[{...registered,folderWorkspaceId:x}]);
  assert.equal(owner(id),null);
  f.register('bots',[]);
  f.register('botsNewerAgents',[{...registered,hostId:'remote'}]);
  assert.equal(owner(p),null);
  f.register('botsNewerAgents',[registered]);
  f.register('folderWorkspaces',[{id:folder.slice(7),connectionId:'ssh'}]);
  assert.equal(owner(p),null);
  fs.mkdirSync(path.join(f.dir,'profiles','second'));
  assert.deepEqual(capture(f.dir).missing,['botRegistry']);
  assert.equal(owner(p),bot);
  assert.equal(owner(id),null);
});

test('checkpointed registry stays read-only without creating sidecars', t => {
  const f = fixture(t);
  f.add(p);
  f.closeRegistry();
  const dir = path.join(f.dir,'profiles','only');
  assert.deepEqual(fs.readdirSync(dir),['profile-state.db']);
  const result = capture(f.dir);
  assert.deepEqual(result.missing,[]);
  assert.equal(result.snapshot.sessions[0].botId,bot);
  assert.deepEqual(fs.readdirSync(dir),['profile-state.db']);
});

test('documented PowerShell distinguishes no children from unknown', {skip:process.platform!=='win32'}, t => {
  const f=fixture(t);
  const doc=fs.readFileSync(path.join(__dirname,'../docs/local-snapshot.md'),'utf8');
  const snippet=doc.split('<!-- direct-children -->')[1].split('```powershell')[1].split('```')[0];
  const script=`$ErrorActionPreference='Stop'
    try { $out = . {
      ${snippet}
    }; @($out)[0] | ConvertTo-Json -Compress } catch { exit 9 }`;
  const run = (id=p) => spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(script,'utf16le').toString('base64')],{cwd:path.dirname(__dirname),windowsHide:true,
      env:{...f.env,ORCA_AGENT_SESSION_ID:'orca_session_id:'+id},encoding:'utf8'});
  assert.equal(run().status,9); // empty inventory
  f.seed();
  assert.equal(JSON.parse(run().stdout).Confirmed,1);
  assert.equal(JSON.parse(run(x).stdout).Confirmed,0);
  assert.equal(run(bot).status,9); // unknown caller
  f.edge(x);
  assert.equal(run().status,9); // conflicting evidence
  f.o.exec('DROP TABLE dispatch_contexts');
  assert.equal(run().status,9); // failed optional relation source
  f.d.exec('DROP TABLE agent_session_records');
  assert.equal(run().status,9); // failed primary source
});

test('direct lookup keeps partial matches, never converts missing evidence to zero', t => {
  const f=fixture(t);
  f.seed();
  const read=()=>main(['--local-once'],()=>capture(f.dir));
  assert.equal(directChildren(read(),x).status,'empty');
  assert.equal(directChildren(read(),bot).sessions,null);
  assert.equal(directChildren(main(['--sample']),p).sessions,null);
  const cached=read();
  assert.equal(directChildren(cached,p,cached.snapshot.capturedAt+30001).status,'stale');
  f.add('unsupported');
  const partial=directChildren(read(),'orca_session_id:'+p);
  assert.equal(partial.status,'partial');
  assert.deepEqual(partial.sessions.map(r=>r.sessionId),[c]);
  assert.equal(directChildren(read(),x).sessions,null);
  f.edge(x);
  assert.equal(directChildren(read(),p).sessions,null);
  f.o.exec('DROP TABLE worker_dispatches');
  assert.equal(directChildren(read(),p).status,'unavailable');
});

test('settled outcomes, timestamps and dispatch proof agree with the panel', t => {
  const f=fixture(t);
  const workspaces = new Map([[p,folder],[c,'work']]);
  const rows = [p,c].map(id => ({id, sessionId:id, hostId:'local', workspaceId:workspaces.get(id),
    paneKey:'structured-agent-session-'+id+':leaf', botHome:id===p,
    botId:id===p?bot:null, botTargetKey:id===p?JSON.stringify([bot,p]):null}));
  f.add(p);
  for (const outcome of ['success','failure','superseded','cancellation','interruption','unconfirmed']) {
    f.d.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(c);
    f.add(c,{state:'settled',outcome,at:-1});
    const row = capture(f.dir).snapshot.sessions.find(r=>r.sessionId===c);
    const expected = statusOf({state:'done',mainAgent:{outcome}});
    assert.equal(row.state,expected==='unknown'?null:expected);
    assert.equal(row.lastActivityAt,validTimestamp(-1)?-1:null);
  }
  for (const workspace of ['work','moved']) {
    f.edge(p,c,workspace);
    const history=[{parent:p,child:c,workspace,pane:rows[1].paneKey,kind:'local',host:'local'}];
    const confirmed=reconcile({sessions:rows,relations:[]},[],[],{workspaces,history});
    assert.equal(capture(f.dir).snapshot.sessions[1].parentSessionId,confirmed[0]?.[0]??null);
  }
  f.o.prepare('UPDATE dispatch_contexts SET assignee_pane_key=?').run('structured-agent-session-'+c+':');
  f.o.exec("UPDATE worker_dispatches SET worktree_id='work'");
  assert.equal(capture(f.dir).snapshot.sessions[1].parentSessionId,null);
});

test('Codex identifiers are distinct from UUIDs and match on both sides of dispatch', t => {
  const f = fixture(t);
  const id = 'codex_' + p.replaceAll('-','_');
  for (const s of [p,id,c,'term_12345678','structworker_12345678']) f.add(s);
  f.edge(p,id);
  f.edge(id,c);
  const {snapshot,missing} = capture(f.dir);
  assert.deepEqual(missing,['unsupportedId=2']);
  assert.deepEqual(Object.fromEntries(snapshot.sessions.map(r=>[r.sessionId,r.parentSessionId])),
    {[p]:null,[id]:p,[c]:id});
});

test('conflicting assignment or owner, foreign workspace, remote dispatch and self edge fail closed', t => {
  const f = fixture(t);
  f.seed();
  f.edge(x);
  f.edge(x,p,folder,'remote');
  f.edge(p,x,'wrong');
  f.b.prepare('INSERT INTO items VALUES (?,?,NULL,?)').run(x,p,marker);
  assert.ok(capture(f.dir).snapshot.sessions.every(r=>r.parentSessionId===null && r.botId===null));
  f.o.exec('DELETE FROM dispatch_contexts');
  f.edge(x,x);
  assert.ok(capture(f.dir).snapshot.sessions.every(r=>r.parentSessionId===null));
  f.edge(p,c);
  f.edge(c,p,folder);
  assert.ok(capture(f.dir).snapshot.sessions.every(r=>r.parentSessionId===null));
});

test('SQLite projects metadata paths only and rejects views over unapproved data', t => {
  const f=fixture(t);
  f.seed();
  const prepare = DatabaseSync.prototype.prepare;
  const queries = [];
  t.mock.method(DatabaseSync.prototype,'prepare',function(sql) {
    queries.push(sql);
    return prepare.call(this,sql);
  });
  capture(f.dir);
  const sql = queries.join(' ');
  assert.match(sql,/lastTurn\.state/);
  assert.doesNotMatch(sql,/conversationName|prompt|reply|summary|preview|body|journal_items|payload_json|brief_context|select\s+\*/i);
  const profile = sql.replace(/json_(?:array_length|type)\(payload\)/g,'')
    .replace(/json_extract\(payload,'\$\['\|\|\?1\|\|'\]\.(?:connectionId|wslDistro|executionHostId|hostId|id|folderWorkspaceId)'\)/g,'');
  assert.doesNotMatch(profile,/\bpayload\b/);
  const stripped = sql.replace(/json_(?:extract|type)\(record_json,'\$\.(?:sessionId|location\.(?:workspaceId|executionHostId|wslDistro)|lastTurn\.(?:state|outcome|at)|conversationCommand\.(?:command|phase))'\)/g,'');
  assert.doesNotMatch(stripped,/record_json/);
  f.d.exec('ALTER TABLE agent_session_records RENAME TO other; CREATE VIEW agent_session_records AS SELECT * FROM other');
  assert.throws(()=>capture(f.dir));
});

test('remote, WSL and cleared predecessors excluded, outcomes carry no guessed completion', t => {
  const f=fixture(t);
  f.add(p,null,{location:{executionHostId:'remote',workspaceId:'work'}});
  f.add(c,null,{location:{executionHostId:'local',wslDistro:'linux',workspaceId:'work'}});
  f.add(x,null,{conversationCommand:{command:'clear',phase:'committed'}});
  assert.deepEqual(capture(f.dir).snapshot.sessions,[]);
  f.d.exec('DELETE FROM agent_session_records');
  f.add(p,{state:'settled',outcome:'success'});
  f.add(c,{state:'settled',outcome:'failure'});
  f.add(x,{state:'settled',outcome:'interruption'});
  assert.deepEqual(capture(f.dir).snapshot.sessions.map(r=>r.state),['done','error',null]);
});

test('stale and future snapshots never acquire a new timestamp', () => {
  const old = Object.freeze({capturedAt:1,sessions:sample.sessions});
  assert.equal(freshness(old,30001),'fresh');
  assert.equal(freshness(old,30002),'stale');
  assert.equal(freshness(old,0),'unavailable');
  assert.deepEqual(main(['--local-once'],()=>({snapshot:old,missing:[]})),{code:4,status:'stale'});
  assert.equal(old.capturedAt,1);
});
