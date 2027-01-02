# 本机会话快照 / Local session snapshot

[English](#english)

在 Windows 的源码目录里运行，无需打开侧栏或安装此版本。适用于 Orca 默认本机配置目录和支持 `node:sqlite` 授权器的 Node.js（已用 24.24 和 26.15 验证）。依赖 Orca 内部表结构，升级后请先核对兼容性。

## 查询一次

默认关闭。先运行 `node scripts/local-snapshot.cjs --sample` 查看固定合成样本。仅在允许读取本机元数据时运行 `node scripts/local-snapshot.cjs --local-once`。读取一次即退出，不常驻、不写快照、不发送网络请求。不传开关时不会打开任何库。标准输出可能包含私人标识，请在本地内存中处理，不要写入日志或同步目录。

在已核实 `ORCA_AGENT_SESSION_ID` 归属的主管会话里，可以直接运行下面的 PowerShell。它只显示已确认的直属会话数，`partial` 表示下限。来源不可用、过期或无法确认是否为零时会报错。

<!-- direct-children -->
```powershell
if (!$env:ORCA_AGENT_SESSION_ID) { throw 'Missing parent session' }
$summary = node -e "
  const api = require('./scripts/local-snapshot.cjs')
  const result = api.main(['--local-once'])
  const children = api.directChildren(result, process.env.ORCA_AGENT_SESSION_ID)
  console.log(JSON.stringify({ Status: children.status, Confirmed: children.sessions?.length }))
"
if ($LASTEXITCODE -ne 0 -or !$summary) { throw 'Snapshot failed' }
$report = $summary | ConvertFrom-Json -ErrorAction Stop
if ($null -eq $report.Confirmed) { throw $report.Status }
$report
```

## 如何读结果

标准输出只有 `capturedAt` 和 `sessions` 组成的 JSON。标准错误给出状态。模块的 `main` 返回 `code`、`status`，查询成功还返回 `snapshot` 和 `missing`。复用结果时保留这两个字段，用 `freshness(snapshot)` 复查时效。

| 退出码 | 状态 | 含义 |
|---|---|---|
| 0 | fresh / empty | 成功，范围内有记录或确实为空 |
| 0 | synthetic | 仅合成示例，时间固定 |
| 2 | disabled / invalid-arguments | 未启用或参数不符 |
| 3 | unavailable | 主库、路径、读取能力或时间无效 |
| 4 | stale | 查询结果已超过 30 秒 |

失败没有快照。成功也可能附带 `missing=`。其中 `unsupportedId=N` 和 `ambiguousParent=N` 分别表示跳过的标识数和派发证据不足的会话数。`parentSessionId`、`botRegistry`、`botItems` 表示派发库、注册表、事项表不可用。直属查询只在主管存在且关系证据完整时返回确定的零条。

- 时间均为 Unix 毫秒。`capturedAt` 是本次查询开始时间，跨库读取不保证同一事务。0 到 30000 毫秒有效，未来时间不可用。新鲜度不代表宿主在线。
- `sessionId` 是本机结构化会话的原始标识，包含已关闭记录，排除远端、WSL、终端和已提交清空的前身。仅接受 UUID 和下划线分隔的 `codex_` 格式。
- `botId` 核对唯一配置目录内的本机 Bot 注册工作区。注册表不可用时，仅用精确的会话事项归属降级。冲突留空，子会话不继承主管 Bot。
- `parentSessionId` 来自本机已派发记录，核验工作区、窗格和两端身份。多父、循环、缺证均留空。历史关系不代表派发仍在运行。
- `state` 的 open 表示末轮尚未结算，无法区分工作和等待。末轮成功为 done，失败为 error，取消或被取代为 idle。空闲不表示完成。其他结果留空。
- `lastActivityAt` 取同工作区会话的活动时间与末轮时间中较晚的有效值，不能用于判断进程存活。
- 未知字段为 null。标题可能取自正文，`title` 始终留空。缺少可靠的逐会话已读证据，`unread` 保持 null，不当作 false。

## English

Run from a source checkout on Windows with the default local Orca profile and a Node.js build supporting the SQLite authorizer (tested with 24.24 and 26.15). No panel or plugin installation is needed. Internal Orca schemas can change.

The reader is off by default. Preview the fixed synthetic fixture with `node scripts/local-snapshot.cjs --sample`. Use `node scripts/local-snapshot.cjs --local-once` only when authorized. Each call exits after one read, without polling, snapshot files or network requests. Keep stdout in memory and out of logs and synced folders. The PowerShell example above counts direct children of the verified calling session. A partial count is a lower bound. It fails if the parent or ledger is unavailable or if zero cannot be established.

Stdout carries only the JSON snapshot. Read stderr separately. Exit 0 means fresh, empty or synthetic. Exit 2 means disabled or invalid arguments, 3 means unavailable, and 4 means stale. Failures return no snapshot. Keep the module result's `missing` list with its snapshot. Check cached age with `freshness(snapshot)` without replacing the original timestamp. Warnings name skipped IDs (`unsupportedId`), uncertain links (`ambiguousParent`) or unavailable sources (`parentSessionId`, `botRegistry`, `botItems`).

- `capturedAt` is the start of the read in Unix milliseconds. Age 0–30000 ms is valid. Future timestamps are unavailable. Reads across databases are independent. Fresh results do not establish liveness.
- `sessions[].sessionId` preserves local UUID and underscore-separated `codex_` IDs, including closed structured chats. Remote, WSL, terminal and cleared predecessor records are excluded.
- `botId` uses unique local folder registration or, if the registry is unavailable, exact item ownership. Children never inherit a parent's Bot. `parentSessionId` requires a local dispatch with matching workspace, pane and endpoints. Conflicting or cyclic links stay unknown. Historical dispatches may have ended.
- `state` describes the last turn. An open turn may be waiting. A successful settlement is done, a failure is error, and cancellation or supersession is idle. Idle does not mean completed. Other outcomes stay unknown.
- `lastActivityAt` is the later valid time of workspace-matched session activity and the last turn, in Unix milliseconds. It is not a heartbeat.
- Unknown values are null. `title` is omitted from collection because it may derive from chat text. `unread` has no verified per-session source here. Both fields are always null, distinct from false.

## 验证 / Verification

`node --test tests/local-snapshot.test.cjs` 使用隔离的合成数据库。命令行不调用含消息或提示词的会话列表。只读连接限制表、列、函数和固定 JSON 路径，SQLite 在内部解析复合记录，脚本不取回完整记录或正文。

The tests use isolated synthetic databases. The reader avoids message-bearing APIs. Read-only connections restrict tables, columns and functions. Fixed SQL paths project metadata inside SQLite without returning whole records or chat content.
