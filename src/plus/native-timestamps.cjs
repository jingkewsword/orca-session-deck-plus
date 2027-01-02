// v0.1.3 native rows contain the Orca session primary key, not the public provider handle.
const { join } = require('node:path');
const { safePath } = require('./metadata.cjs');
const validTimestamp = value => Number.isSafeInteger(value) && value > 0;

// The latest visible root turn owns both timestamps. Never search backwards for
// a missing start or join a completed turn to the next working state.
const latestTurn = `(
  SELECT CASE WHEN json_valid(item.payload_json) THEN json_array(
    item.payload_json -> '$.body.state',
    item.payload_json -> '$.body.startedAt',
    item.payload_json -> '$.body.completedAt') END
  FROM journal_items item
  WHERE item.session_id = record.session_id AND item.epoch = chat.epoch
    AND item.hidden = 0 AND item.root = 1 AND item.subagent_row = 0
    AND item.turn_marker = 1 AND item.kind = 'turn'
    AND NOT EXISTS (SELECT 1 FROM journal_items boundary
      WHERE boundary.session_id = item.session_id AND boundary.epoch = item.epoch
        AND boundary.hidden = 0 AND boundary.context_clear = 1
        AND (boundary.sequence, boundary.sequence_index, boundary.ordinal) >=
            (item.sequence, item.sequence_index, item.ordinal))
  ORDER BY item.sequence DESC, item.sequence_index DESC, item.ordinal DESC LIMIT 1
)`;

function readTurn(value) {
  if (!value) return;
  const [state, startedAt, completedAt] = JSON.parse(value);
  if (!validTimestamp(startedAt)) return;
  if (state === 'running' && completedAt === null) return { startedAt };
  if (state === 'completed' && validTimestamp(completedAt) && completedAt >= startedAt)
    return { startedAt, completedAt };
}

function readSessionTimestamps(profile, sessions) {
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const file = join(profile, 'agent-session-domain.db');
    if (!safePath(profile) || !safePath(file)) return sessions;
    db = new DatabaseSync(file, { readOnly: true });
    // Older schemas may lack ordered turn markers. Keep message and creation
    // times available there, without guessing a turn from a message.
    const prepare = turn => db.prepare(`
      SELECT json_extract(record.record_json, '$.createdAt') AS createdAt,
        ${turn} AS latestTurn,
        (SELECT MAX(json_extract(item.payload_json, '$.observedAt'))
         FROM journal_items item
         WHERE item.session_id = record.session_id AND item.epoch = chat.epoch
           AND item.hidden = 0 AND item.root = 1 AND item.subagent_row = 0
           AND item.kind = 'message' AND item.message_role IN ('user', 'assistant')
           AND item.sequence >= COALESCE((SELECT MAX(boundary.sequence) FROM journal_items boundary
             WHERE boundary.session_id = record.session_id AND boundary.epoch = chat.epoch
               AND boundary.hidden = 0 AND boundary.context_clear = 1), 0)
        ) AS lastMessageAt
      FROM agent_session_records record
      LEFT JOIN journal_chat_state chat ON chat.session_id = record.session_id
      WHERE record.session_id = ?
        AND json_extract(record.record_json, '$.location.workspaceId') = ?
        AND json_extract(record.record_json, '$.location.executionHostId') = 'local'
        AND json_extract(record.record_json, '$.location.wslDistro') IS NULL
        AND (chat.session_id IS NULL OR chat.workspace_id = json_extract(record.record_json, '$.location.workspaceId'))
    `);
    let query;
    try { query = prepare(latestTurn); } catch { query = prepare('NULL'); }
    return sessions.map(row => {
      if (row.hostId !== 'local' || row.terminalId || row.terminalPane || !row.sessionId ||
          !(row.tabId || row.canReopenChat || row.botTargetKey)) return row;
      const dates = query.get(row.sessionId, row.workspaceId);
      const turnTiming = readTurn(dates?.latestTurn);
      return dates ? { ...row, ...(turnTiming ? { turnTiming } : {}),
        ...(validTimestamp(dates.createdAt) ? { createdAt: dates.createdAt } : {}),
        ...(validTimestamp(dates.lastMessageAt) ? { lastMessageAt: dates.lastMessageAt } : {}) } : row;
    });
  } catch {
    // Older journal schemas and runtimes without SQLite still support title sorting.
    return sessions;
  } finally {
    db?.close();
  }
}

module.exports = { readSessionTimestamps, validTimestamp };
