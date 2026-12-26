# CodeBurn 小组件三项缺陷修复报告

- 修复日期：2026-12-27（Asia/Shanghai；采集验证时点固定为 2026-12-26 23:35 +0800）
- 基线：`main` / 发布 commit `5e0d6ca5`（父 `32d9f992`）。本 worktree 分支 `SnowsonZ/widget-metrics-fix` 先快进 `32d9f992..5e0d6ca5`，再在发布基线上修复。
- 范围：仅代码与测试本地提交；未 push、合并、部署、重启 home Hub、重建/替换 App，未修改任何真实 mirror/Hub/脚本/配置数据。

## 提交记录

| 缺陷 | 提交 | 改动文件 |
|---|---|---|
| 1 镜像 7 天趋势高估 43,997,036 | `0186d4e3` `fix(widgets): treat mirrored sessions as usage authority` | `app/electron/widget-snapshot.ts`, `app/electron/widget-snapshot.test.ts` |
| 2 Home Hub 12-21 opencode 多 26,563 | `8ef3cad0` `fix(hub): reconcile complete session resyncs and deleted leading calls` | `src/hub/client.ts`, `src/hub/mirror-store.ts`, `src/hub/types.ts`, `tests/hub-client.test.ts`, `tests/hub-mirror-store.test.ts` |
| 3 Hub 保留过期 zcode 额度 | `8f33be1b` `fix(hub): hide expired stale quota snapshots from widgets` | `src/hub/quota-dedup.ts`, `src/hub/server.ts`, `src/hub/widget-snapshot-v2.ts`, `tests/hub-quota-dedup.test.ts` |
| 本报告 | `docs(widgets): add metrics fix report`（当前 HEAD） | `widgets-metrics-fix-report.md` |

## 缺陷 1（主要）：本机 7 天趋势对远程历史日采用旧 daily.json，高估 43,997,036 token

### 根因（修复前 `app/electron/widget-snapshot.ts:302-355,412-460`）
- `readMirrorOverlay` 先读远程设备 `daily.json` 生成 records，再用 `_widget-mirror-today --days 7` 的 `liveRecords` 重算。
- 旧逻辑在 `426-447` 按 `(day, deviceId, agent)` cell 比较 `live >= daily` 且 named account 不降低才替换；历史日 daily 比 sessions 大时保留 daily（12-22 antigravity +42,365,297、opencode +1,079,313；12-23 hermes +552,426），与 Hub / App CLI「sessions 为权威」口径不一致。
- `readMirrorOverlay` 是 `widget-snapshot.ts` 模块内私有函数，仅被 `startWidgetSnapshots` 调用。聊天、额度、备份、医生等其他路径不读取该函数（额度独立走 `quota.json`/mirror-store；daily 其他读取为 doctor/usage-aggregator 的独立 `readDailyEntries`），不存在共享调用方需要同步改口径。

### 修复（`app/electron/widget-snapshot.ts:266,296-304,431-449`）
- 记录每个设备实际存在的 session 分片月份 `sessionShardMonths: Map<deviceId, Set<YYYY-MM>>`。
- `_widget-mirror-today --days 7` 成功时：
  - 某设备某天所属月份存在 session shard → 该设备-日的 sessions/live 为权威，**删除该设备-日的全部 daily records**，直接使用 live records；live 缺某 cell/某天视为该会话源为 0，不再用旧 daily 补齐（避免 daily 反向高估）。
  - 设备无 session shard，或当天月份没有 shard → daily 继续作为兜底保留。
  - 同一 `(day, deviceId, agent)` cell 只要存在 live 记录，无论月份是否被 shard 覆盖，live 都覆盖同一 daily cell。
- 读取 live 失败仍抛出并保留上一份完整快照（未改为半份 daily 兜底，维持原有原子快照语义）。

### 回归测试（`app/electron/widget-snapshot.test.ts:432`）
- 重写旧“取 daily/live 较大值”测试为 `uses mirrored session shards over a larger stale daily cell and keeps daily only as uncovered fallback`：
  - `covered`（2026-11 shard）daily 的 antigravity/opencode 远大于 live，断言输出为 live 小值；daily 独有的 zcode 在该设备-日被丢弃（sessions 权威）。
  - `partial`（只有 2026-10 shard，不覆盖窗口月）同 cell live 覆盖 daily，daily 独有 zcode 保留兜底。
  - `sealed`（无 shard 文件）daily 全部保留。
  - 断言昨日日合计 595、今日日合计 301，验证 records 与 days 重算一致。

### 数值验证（只读生产 mirror 副本）
- 用 `~/.cache/codeburn/mirrors` 的副本（未写真实 mirror）与修复前生产本机快照中的本地 records 生成 5 Agent 本地报告，固定 `now=2026-12-26T23:35+08:00`（含 12-20～12-26 窗口）跑修复后 `startWidgetSnapshots`：
  - 12-22：旧快照 **871,388,664** → 修复后 **827,944,054**（= App CLI / Hub，已消除 +43,444,610）
  - 12-23：旧快照 **1,115,804,382** → 修复后 **1,115,251,956**（已消除 +552,426）
  - 12-24：791,627,671 → 791,627,671（不变）
  - 12-25：246,329,066 → 246,329,066（不变）
  - 12-26：579,083,571（动态数据；该副本时点晚于审计 S4，日合计与 agents 合计严格相等 = 579,083,571，结构/等值断言通过）
  - 12-20：该生产快照已跨零点滚动为 12-21～12-27，副本不含本地 12-20 本地记录，故未得到完整 12-20 对照值；修复只影响被 shard 覆盖的远程设备日，12-20 仍走 live sessions 路径，审计 S4 的 164,001,401 预期不变（未直接用生产旧文件复测该日，已列未验证项）。
  - 12-21：366,115,721（与审计一致；该日 remote 也走 live 权威）。

## 缺陷 2（次要）：Home Hub v3 的 12-21 本机 opencode 多 26,563 token

### 根因（实测定位到具体会话与 call）
- 逐会话对比 Home Hub `907a2661667a/sessions/2026-12.json`（只读副本，394 sessions）与本地 `parseAllSessions(2026-12-21, opencode)`：
  - 本地 CLI/解析器 18 个 opencode 会话合计 **253,353,351**；Hub mirror 副本原始 18 个会话合计 **253,381,174**；Hub `MirrorStore.readSessions` 合并后 **253,379,914**。
  - 唯一差异会话：`ses_d6987ef44ffdtDzbbc0NV38Ixz`。本地当前 OpenCode SQLite 源（`~/.local/share/opencode/opencode.db` 的 `session_v2` / `session_message`）有 25 条 assistant 消息；Hub mirror shard 保留 27 条 opencode call。多出的恰为最早两条：
    - `msg_2967810f2001…` 02:39:40.789Z，tokens **12,634**（input 9,987 + cacheRead 2,432 + output 130 + reasoning 85）
    - `msg_296781d81001…` 02:39:44.003Z，tokens **13,929**（input 269 + cacheRead 12,544 + output 121 + reasoning 995）
    - 合计 **26,563**；Hub 835,570 vs 本地 809,007。
- 根因链：
  1. 该会话首次同步后，OpenCode 源端删除了前导两条消息/回滚了会话（`opencode.db` 中已不存在这两条 message id；本地解析器当前只产出 25 call）。
  2. Hub 增量同步只重推 `lastTimestamp` 落在 cursor 前 24h lookback 内的会话（`src/hub/client.ts:275-305`）；该历史会话不再满足，永远不会被普通增量推送修正。
  3. 即使执行完整推送，`src/hub/mirror-store.ts:225-255` 的 `mergeSessionVariants` 只在“新版本首 call 时间 <= 旧版本首 call 时间”时才把缺失 call 当删除（`replacesFromStart`）；删除的是**前导**两条时，新版本首时间后移，旧前导 call 被永久保留，继续被 `widget-snapshot-v2.ts:122-195` 直接求和。

### 修复层级（代码防线 + 幂等重算，不修改现存 Hub 数据）
- `src/hub/types.ts:103-107,568-573,642`：`SyncedSessionRecord` 增加可选 `complete?: true`；`sanitizeOutboundSession` 在发送与接收 sanitize 中保留该字段。
- `src/hub/client.ts:283-315`：`syncOnce({ force: true })`（CLI `codeburn hub sync --force`，无 `historyFrom`）时用全历史 `parseAllSessions(undefined, 'all')` 生成会话并在推送记录标记 `complete: true`。普通增量/`historyFrom` 仍按窗口解析且不带该标记，保留 clipped suffix 合并语义。
- `src/hub/mirror-store.ts:234-241`：严格更新的完整修订（`complete === true`）视为「从开始完整」，旧版本中不在新修订里的 call（含前导旧 call）全部被移除；`278` 同时在双方 call 集合互相包含时按修订新旧选择新版本（避免清理后仍选中旧元数据）。
- 普通增量推送没有 `complete` 标记时仍保留旧前缀（`tests/hub-mirror-store.test.ts:393` 覆盖），不会因窗口裁剪丢失历史前缀。
- 计算层保持 Hub 对 sessions 的直接求和；修复后 Hub 输入会话本身与 CLI 同源，因此 5 Agent/日/provider 一致。

### 回归测试
- `tests/hub-mirror-store.test.ts:350`：构造与实测同形的会话（两条前导旧 call 12,634 + 13,929 = 26,563，剩余 809,007），先存 27/3-call 旧版本，再存 `complete: true` 的 809,007 新版本；断言读回仅保留新 call、`firstTimestamp` 等于新首 call、Hub `buildWidgetSnapshotV2` 的 12-21 opencode = **809,007**（修复前为 835,570）；重复推送保持 809,007（幂等）。
- `tests/hub-mirror-store.test.ts:393`：不带 `complete` 的增量 clipped suffix（较新 `updatedAt`）仍保留旧前缀。
- `tests/hub-client.test.ts:178`：端到端 `syncOnce({force:true})` 走 Hub server；先让 Hub 落盘 835,570 旧会话（3 call），强制同步后断言 `parseAllSessions` 收到 `undefined` 全部历史范围、Hub 存储只剩 809,007 对应 call、Hub 快照 12-21 日合计 = **809,007**。
- 旧 d52aae06 的“完整修订删除中段并补尾”“回滚尾部”“会话级 fallback 去重”“跨月 clipped prefix 保留”等测试全部继续通过。

### 部署后重新同步步骤（本次不执行，需另行授权）
1. 部署包含本修复的 Home Hub 与 App/CLI（版本一致）。
2. 在每个曾向 Hub 推送过会话的设备上执行一次强制完整重推送（例如本机执行 `codeburn hub sync --force`，或 App/Hub 客户端等价的强制同步入口）。该操作以全历史重算并携带 `complete: true`，幂等替换旧会话副本中的陈旧前导 call。
3. 对账：Hub `/codeburn-snapshot?v=3` 的 12-21 本机 opencode 应等于本机 CLI `models --from 2026-12-21 --to 2026-12-21 --device local`（当前值 253,353,351；除非本机后续新增历史修正），5 Agent 日合计 366,115,721；重复执行 force 结果不变。
4. 在真正执行前，生产 Hub 仍会保留这 26,563 的旧会话记录（本次不触碰 Hub 数据）。

## 缺陷 3（额度面）：Home Hub v3 保留 2026-12-20 的 stale zcode 额度

### 根因（修复前 `src/hub/mirror-store.ts:1149-1169`、`src/hub/widget-snapshot-v2.ts:197-240`）
- `writeQuotaSnapshots` 在新推送未含某 provider 时将旧记录 `{ ...old, stale: true }` 无限期保留，且保留旧的 `updatedAt`（最后成功时间）。
- `buildWidgetSnapshotV2` 仅做 provider/account 去重与白名单（Hermes 已排除），不判断 stale 年龄/连接有效性，因此 2026-12-20 的 zcode stale 进入 v3/v2/v1。
- 实测生产 `907a2661667a/quota.json`：zcode `connection='stale'`、`stale=true`、`updatedAt=2026-12-20T12:45:08.386Z`、5-hour 0 / Weekly 0.07（resetsAt 12-22）；与本机 `makeWidgetQuota`（无效连接/无窗口即省略，临时失败才沿用上次窗口并标 stale）不一致。

### 修复规则与依据
- 产品文档 `BIGMODEL.md:33`：临时查询失败时允许时钟标记沿用上次额度；套餐过期/失效/未连接一律视为未订阅，不展示对应卡片/Agent 行。`app/electron/widget-snapshot.ts:187-215` 的 `makeWidgetQuota` 同样只在临时失败（transientFailure/stale）时保留窗口，过期/断开不产出窗口。
- 线上线协议没有「套餐到期时间」字段，无法区分套餐过期与长期临时失败；采用保守有界规则（`src/hub/quota-dedup.ts:6-22`）：
  - `QUOTA_STALE_MAX_AGE_MS = 24h`。
  - `isQuotaSnapshotVisible(snapshot, nowMs)`：非 stale 且 `connection === 'connected'` 可见；`stale` / `transientFailure` / `loading` 必须 `updatedAt` 有效且 `now - updatedAt <= 24h` 才可见；其余连接（disconnected/terminalFailure/accessDenied/keychainUnchecked）不可见。
  - 24h 的依据：远大于 Hub 同步（约 25s–2min）与临时网络/查询失败恢复窗口，允许正常“时钟标记沿用”；同时阻止像本次 6 天前已失效的记录长期驻留。取舍：若套餐在 24h 内过期但仍以旧 updatedAt 推送 stale，最多仍显示至 24h 边界；连续临时失败超过 24h 也会被隐藏（视为订阅不可用）。
- 应用位置：
  - `src/hub/widget-snapshot-v2.ts:197-200`：构建 v3 基底时在 provider 白名单（Hermes 仍排除）后应用可见性；v2/v1 通过 `projectWidgetSnapshotForClientVersion` 投影同一基底，因此三版本一致兼容。
  - `src/hub/server.ts:603-604`：`GET /api/v1/quota` 同样过滤失效 stale，保持非组件配额入口口径一致（未删除磁盘 quota 记录，不修改历史数据）。

### 回归测试（`tests/hub-quota-dedup.test.ts:30`）
- 构造实际生产同形的 6 天前 zcode stale（updatedAt 2026-12-20），另加 1 小时前 antigravity stale 临时失败、新近 connected codex、新近 stale hermes；`now=2026-12-26T16:00Z`：
  - v3 `quota.entries` / `quota.agents` 仅 `antigravity`（stale:true）与 `codex`；zcode 与 hermes 均不出现。
  - 投影 v3/v2/v1 均无 zcode、无 hermes，旧客户端不收到过期卡片。
- 边界测试：stale 年龄 = `QUOTA_STALE_MAX_AGE_MS` 保留；`+1ms` 丢弃，entries/agents 均为空。

### 实测生产 quota 投影验证（只读副本）
- 用 Home Hub 实际落盘的 `907a` + `d655` `quota.json` 副本 + 修复后 `buildWidgetSnapshotV2(now=2026-12-26T15:35Z)`：
  - v3 entries/agents = `codex`、`antigravity`、`opencode`（无 zcode/hermes），与本机快照/桥 3 entries 一致。
  - v2 = 同 3 Agent（无 hermes）；v1 = `codex`、`antigravity`（旧的 3 Agent 投影仍兼容）。

## 修改文件清单

- `app/electron/widget-snapshot.ts`（镜像 overlay 以 sessions 为权威）
- `app/electron/widget-snapshot.test.ts`（重写覆盖规则回归测试）
- `src/hub/types.ts`（`SyncedSessionRecord.complete` 及 sanitize 保留）
- `src/hub/client.ts`（force 全历史推送 + complete 标记）
- `src/hub/mirror-store.ts`（完整修订替换前导删除 call + 等集合修订取新）
- `src/hub/quota-dedup.ts`（stale 24h 有效性与可见性 helper）
- `src/hub/widget-snapshot-v2.ts`（v3 基底过滤过期 stale，三版本投影继承）
- `src/hub/server.ts`（`/api/v1/quota` 同规则过滤）
- `tests/hub-mirror-store.test.ts`（26,563 前导删除回归 + clipped suffix 保留）
- `tests/hub-client.test.ts`（force 端到端替换 Hub 旧会话）
- `tests/hub-quota-dedup.test.ts`（过期/新近 stale、v1/v2/v3 投影与边界测试）
- `widgets-metrics-fix-report.md`（本报告，已提交）

## 测试与验证命令结果

| 命令 | 结果 |
|---|---|
| `npx vitest run app/electron/widget-snapshot.test.ts tests/hub-mirror-store.test.ts tests/hub-quota-dedup.test.ts tests/hub-client.test.ts tests/hub-server.test.ts tests/hub-widget-dates.test.ts tests/hub-widget-mirror-cli.test.ts` | 7 文件全过，**88 tests passed** |
| `npx vitest run tests/hub-why-parent.test.ts tests/hub-pricing-init.test.ts` | 2 文件全过，3 tests passed |
| `npm run test:widgets`（Mac Widgets + Scriptable 桥/脚本测试） | **26 tests passed** |
| `npx tsc --noEmit` | exit 0，无类型错误 |
| `npm test`（全量 vitest） | **436 passed / 3 skipped**（439 files）；**5943 passed / 8 skipped**（5951 tests） |
| `npm run build:cli` | tsup 构建成功（dist 为忽略产物，不进入 commit） |
| 只读生产 mirror 副本数值验证脚本 | 12-22=827,944,054；12-23=1,115,251,956；12-24=791,627,671；12-25=246,329,066；12-26 日合计=agents 合计=579,083,571 |
| 只读 Hub quota 副本投影脚本 | v3/v2 仅 codex/antigravity/opencode，v1 仅 codex/antigravity；无 zcode/hermes |

未发现环境依赖缺失导致的基线失败；本次所有目标命令均成功。

## 未验证项与剩余风险

1. **未部署验证**：未重启 Home Hub、未替换已安装 App/Widget extension、未 push/合并 main。生产 Hub 目前仍是旧代码与旧数据：对账中 12-21 的 26,563 差额与 12-20 stale zcode 只有在新 Hub 部署并执行强制重同步后才会消失。
2. **缺陷 2 需要一次强制重同步**：普通增量同步不会重推 12-21 这类超出 24h lookback 的历史会话；部署后必须对每台曾同步的设备执行 `codeburn hub sync --force`（或 App 强制同步）。`force` 现在会解析全历史会话，语料很大时首次扫描/推送体积增加（本地暖缓存实测全历史解析约 8.6s；推送仍按 15MiB 分批，单会话超 15MiB 会报错）。在未执行前，旧 Hub 落盘数据仍保持原状。
3. **缺陷 3 24h 阈值是启发式**：wire 记录没有套餐到期时间，无法严格区分“套餐过期”与“临时查询失败超过一天”；24h 内到期的套餐可能短暂展示（最多 24h），超过 24h 的临时失败会被隐藏。若未来协议增加 provider `validUntil/terminal` 字段，可替换为精确判定。
4. **缺陷 1 对 shard 覆盖边界的取舍**：某设备某天所在月份有 session shard 时，即使该 shard 中该 provider/day 没有记录，也不再回退 daily（视为 sessions 权威的 0）；只有设备无 shard 或该窗口日所属月份没有 shard 才使用 daily 兜底。这是与 Hub/CLI 一致的保守选择，但若某天 shard 文件不完整（月份文件存在但内容缺失），不会用 daily 补偿。`_widget-mirror-today` 调用失败时仍保留上一份完整快照，不做部分合并。
5. **未验证 GUI/iPhone**：未实际截图检查桌面组件、未在 iPhone Scriptable 运行；v1/v2/v3 投影与桥校验通过单元测试与脚本投影验证，实机显示仍需后续验收。
6. **12-20 缺陷 1 实测缺口**：验证用生产快照已跨零点滚动，未包含 12-20 本地 records，因此 12-20 未得到完整端到端实测值；该日逻辑不被本次改动改变（remote 仍由 live sessions 覆盖），审计 S4 值 164,001,401 预期不变。
