'use strict';

// The only module in the standalone reader that knows Orca's private schema.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { safePath, uuid } = require('../src/plus/metadata.cjs');
const { dispatchOwners } = require('../src/plus/ownership.cjs');

// Older local Codex chats have an opaque ID. Never convert it to a UUID for joins.
const sessionId = id => uuid(id) || (typeof id === 'string' &&
  /^codex_[0-9a-f]{8}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{4}_[0-9a-f]{12}$/i.test(id));

function localProfile() {
  const dir = path.join(os.homedir(), 'AppData', 'Roaming', 'orca');
  const expected = p => path.resolve(p).toLowerCase() === dir.toLowerCase();
  if (process.platform !== 'win32' || !/^[a-z]:\\/i.test(dir) ||
      !expected(path.join(process.env.APPDATA || '', 'orca')) ||
      (process.env.ORCA_USER_DATA_PATH && !expected(process.env.ORCA_USER_DATA_PATH)) ||
      !safePath(dir)) throw Error();
  return dir;
}

function readDatabase(dir, name, columns, read) {
  const { DatabaseSync, constants: c } = require('node:sqlite');
  if (typeof DatabaseSync.prototype.setAuthorizer !== 'function') throw Error();
  const file = path.join(dir, name);
  // The profile store closes between saves. A read-only SQLite connection
  // could still create WAL sidecars there. Only read a stable, checkpointed
  // file with immutable=1, and discard the result if a writer appeared.
  const standalone = name === 'profile-state.db' &&
    !fs.existsSync(file + '-wal') && !fs.existsSync(file + '-shm');
  for (const suffix of standalone ? [''] : ['', '-wal', '-shm']) {
    const p = file + suffix;
    if (!safePath(p) || !fs.lstatSync(p).isFile()) throw Error();
  }
  if (fs.existsSync(file + '-journal')) throw Error();
  const before = standalone && fs.statSync(file, { bigint: true });
  const target = standalone ? pathToFileURL(file).href + '?mode=ro&immutable=1' : file;
  const db = new DatabaseSync(target, { readOnly: true, timeout: 750 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    db.setAuthorizer((action, table, column, schema, source) => {
      if (source) return c.SQLITE_DENY;
      if (action === c.SQLITE_SELECT ||
          (action === c.SQLITE_FUNCTION && ['json_extract','json_type','json_array_length','coalesce'].includes(column)) ||
          (action === c.SQLITE_READ && schema === 'main' &&
            Object.hasOwn(columns, table) && columns[table].includes(column))) return c.SQLITE_OK;
      return c.SQLITE_DENY;
    });
    const result = read(db);
    if (standalone) {
      const after = fs.statSync(file, { bigint: true });
      if (before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.size !== after.size ||
          ['-wal','-shm','-journal'].some(suffix => fs.existsSync(file+suffix))) throw Error();
    }
    return result;
  } finally { db.close(); }
}

// Project named metadata paths in SQLite. Never materialize the compound record
// in JS, even temporarily. Exclude predecessors without transferring their marks.
function sessions(dir) {
  return readDatabase(dir, 'agent-session-domain.db', {
    agent_session_records: ['session_id', 'record_json'],
    journal_chat_state: ['session_id', 'workspace_id', 'last_activity_at'],
  }, db => {
    // A changed record format must not look like a successful empty inventory.
    if (db.prepare(`SELECT 1 FROM agent_session_records
        WHERE json_extract(record_json,'$.sessionId') IS NOT session_id
          OR json_type(record_json,'$.location.executionHostId') IS NOT 'text'
        LIMIT 1`).get()) throw Error();
    return db.prepare(`SELECT r.session_id id,
      json_extract(record_json,'$.location.workspaceId') workspace,
      json_extract(record_json,'$.lastTurn.state') turn,
      json_extract(record_json,'$.lastTurn.outcome') outcome,
      json_extract(record_json,'$.lastTurn.at') turnAt, j.last_activity_at activity
    FROM agent_session_records r LEFT JOIN journal_chat_state j
      ON j.session_id=r.session_id AND j.workspace_id=json_extract(record_json,'$.location.workspaceId')
    WHERE json_extract(record_json,'$.sessionId')=r.session_id
      AND json_extract(record_json,'$.location.executionHostId')='local'
      AND json_extract(record_json,'$.location.wslDistro') IS NULL
      AND NOT (coalesce(json_extract(record_json,'$.conversationCommand.command'),'')='clear'
        AND coalesce(json_extract(record_json,'$.conversationCommand.phase'),'')='committed')
    ORDER BY r.session_id`).all();
  });
}

function parents(dir, rows) {
  return readDatabase(dir, 'orchestration.db', {
    dispatch_contexts: ['id','creator_orca_session_id','assignee_orca_session_id',
      'assignee_pane_key','host_scope','dispatched_at'],
    worker_dispatches: ['dispatch_id','worktree_id'],
  }, db => {
    const entries = db.prepare(`SELECT c.creator_orca_session_id parent,
        c.assignee_orca_session_id child, c.assignee_pane_key pane, w.worktree_id workspace,
        json_extract(c.host_scope,'$.kind') kind, json_extract(c.host_scope,'$.hostId') host
      FROM dispatch_contexts c LEFT JOIN worker_dispatches w ON w.dispatch_id=c.id
      WHERE c.dispatched_at IS NOT NULL AND c.assignee_orca_session_id IS NOT NULL`).iterate();
    const workspaces = new Map(Array.from(rows, ([id, row]) => [id, row.workspace]));
    const { owners, conflicts } = dispatchOwners(entries, workspaces, sessionId);
    const result = new Map();
    for (const [child, parent] of owners) {
      if (!rows.has(child)) continue;
      const verified = !conflicts.has(child) && rows.has(parent) && parent !== child;
      result.set(child, verified ? parent : null);
    }
    // A conflicting cycle cannot describe a creation tree.
    const checked = new Set();
    for (const start of result.keys()) {
      const chain = new Set();
      let id = start;
      while (id && !checked.has(id) && !chain.has(id)) {
        chain.add(id);
        id = result.get(id);
      }
      while (id && chain.has(id)) {
        const next = result.get(id);
        result.set(id, null);
        id = next;
      }
      for (const seen of chain) checked.add(seen);
    }
    return result;
  });
}

// Orca's getBots() combines these two domains. Match the local folder itself,
// never its display name or the bot which happened to dispatch a worker.
function registeredBots(dir) {
  const root = path.join(dir, 'profiles');
  if (!safePath(root)) throw Error();
  const profiles = fs.readdirSync(root, {withFileTypes:true}).filter(e => !e.isFile());
  if (profiles.length !== 1 || !profiles[0].isDirectory()) throw Error();
  const profile = path.join(root, profiles[0].name);
  if (!safePath(profile)) throw Error();
  return readDatabase(profile, 'profile-state.db', {
    profile_state_documents: ['domain', 'payload'],
  }, db => {
    // Ask SQLite for named scalars only. No profile document or Bot object
    // crosses the database boundary.
    const sizes = db.prepare(`SELECT domain, json_type(payload) shape, json_array_length(payload) n
      FROM profile_state_documents WHERE domain IN ('bots','botsNewerAgents','folderWorkspaces')`).all();
    const counts = new Map(sizes.map(r => [r.domain,r.n]));
    if (counts.size !== sizes.length || !counts.has('bots') || !counts.has('folderWorkspaces') ||
        sizes.some(r => r.shape !== 'array')) throw Error();
    const folder = db.prepare(`SELECT json_extract(payload,'$['||?1||'].id') id,
        json_extract(payload,'$['||?1||'].connectionId') IS NULL
        AND json_extract(payload,'$['||?1||'].wslDistro') IS NULL
        AND coalesce(json_extract(payload,'$['||?1||'].executionHostId'),'local')='local' local
      FROM profile_state_documents WHERE domain='folderWorkspaces'`);
    const bot = db.prepare(`SELECT json_extract(payload,'$['||?1||'].id') id,
        json_extract(payload,'$['||?1||'].folderWorkspaceId') folder,
        json_extract(payload,'$['||?1||'].hostId') host
      FROM profile_state_documents WHERE domain=?2`);
    const folders = new Map(), owners = new Map(), ids = new Set(), duplicates = new Set();
    for (let i=0; i<counts.get('folderWorkspaces'); i++) {
      const row = folder.get({'?1':String(i)});
      folders.set(row.id, !folders.has(row.id) && row.local === 1);
    }
    for (const domain of ['bots','botsNewerAgents']) {
      for (let i=0; i<(counts.get(domain) ?? 0); i++) {
        const row = bot.get({'?1':String(i),'?2':domain});
        if (!uuid(row.id) || !uuid(row.folder) || !row.host) throw Error();
        if (ids.has(row.id)) duplicates.add(row.id);
        ids.add(row.id);
        const ws = 'folder:' + row.folder;
        const valid = row.host === 'local' && folders.get(row.folder) && !owners.has(ws);
        owners.set(ws, valid ? row.id : null);
      }
    }
    for (const [ws,id] of owners) if (duplicates.has(id)) owners.set(ws,null);
    return owners;
  });
}

function itemBots(dir, rows) {
  return readDatabase(dir, 'bot-items.sqlite', {
    items: ['owner_bot_id','chat_id','acts_for_accounts'],
  }, db => {
    const result = new Map();
    for (const {owner, chat} of db.prepare(`SELECT DISTINCT owner_bot_id owner, chat_id chat
        FROM items WHERE acts_for_accounts IS NULL AND chat_id IS NOT NULL`).iterate()) {
      const id = chat.replace(/^orca_session_id:/, '');
      if (!rows.get(id)?.workspace.startsWith('folder:')) continue;
      const valid = uuid(owner) && (!result.has(id) || result.get(id) === owner);
      result.set(id, valid ? owner : null);
    }
    return result;
  });
}

module.exports = { localProfile, sessionId, sessions, parents, registeredBots, itemBots };
