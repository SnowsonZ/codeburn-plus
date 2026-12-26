# Orca 启动的 Agent 会话覆盖报告

日期：2026-12-26  
仓库工作树：`/Users/snowson/orca/workspaces/codeburn-bigmodel/orca-session-coverage`  
依据：`/Applications/Orca.app/Contents/Resources/app.asar` 解包代码、`~/Library/Application Support/orca` 实机目录、本机实际会话文件。

## 结论

- 必做项已实现：CodeBurn 现在扫描 Orca 的 Codex runtime home（`~/Library/Application Support/orca/codex-runtime-home/<profile>`，本机实际为 `home/sessions`）和 Orca 托管 Codex 账号目录（`codex-accounts/<id>/home`），并沿用现有 Codex 解析、缓存、索引与 `.zst` 逻辑。
- 去重按 rollout 线程 id（`session_meta.payload.id`）优先，历史文件无 `id` 时回退 `payload.session_id`，同时比对文件 inode/dev；可同时处理硬链接和改名复制。不会把同一父会话下不同 `payload.id` 的子 agent/续写 rollout 误当作重复。
- 根据 Orca 包里证实的 Orca 自有/托管路径，同时补齐：Claude 托管账号 `claude-profiles/<id>/home`、OpenCode 托管账号 `managed-data-accounts/opencode/<id>/data/opencode`、Devin 托管账号 `managed-data-accounts/devin/<id>/data/devin/cli`，以及 Pi/OMP 的 `PI_CODING_AGENT_DIR`。
- 实机 CLI 验证：`doctor --provider codex --json` 显示 Orca runtime sessions 根已探测，`candidatesFound`/verdict 为 2427 个会话；`sessions --provider codex --period all --format json` 中 Orca-only 会话 `01a24e76-cb4a-7782-962f-3540548bf00c`、`01a24e79-5a82-7d80-9e48-ad031b43c34a` 各出现一次并带有 token；与 `~/.codex` 硬链接的 `01a24e79-6789-7dd1-b4bf-e5528b79de9e` 只出现一次。

## Orca 路径与覆盖矩阵

Orca 数据根按代码与实机核对：macOS `~/Library/Application Support/orca`（Electron userData）；代码中还存在 Linux/WSL 形态 `~/.local/share/orca` 和旧/本地状态 `~/.orca`，扫描器均兼容且以目录存在为前提。

| Agent | Orca 系统默认账号写到哪里 | Orca 托管账号/覆盖路径 | CodeBurn 处理（本次后） | 状态 |
| --- | --- | --- | --- | --- |
| Codex | `CODEX_HOME` 指向 Orca runtime home；本机 `~/Library/Application Support/orca/codex-runtime-home/home/sessions`（12 个 rollout，其中 1 个与 `~/.codex` 硬链接重复） | `<orca data>/codex-accounts/<id>/home`（`CODEX_HOME`） | 扫描 `~/.codex`/`CODEX_HOME` + Orca runtime homes + 托管账号；线程 id/会话 id/inode 去重；probeRoots 暴露 Orca 根 | 本次新增，已实测 |
| Claude | `~/.claude`（或 `CLAUDE_CONFIG_DIR`/`CLAUDE_CONFIG_DIRS`/config `claudeConfigDirs`） | `<orca data>/claude-profiles/<id>/home`（`CLAUDE_CONFIG_DIR`） | 原有默认/环境/配置目录基础上追加扫描 Orca `claude-profiles/*/home`，标签 `Orca Claude <id前8位>` | 本次新增托管根 |
| dsh | `~/.dsh`（`DSH_HOME` 可覆盖；Orca 继承/透传环境） | 无托管账号目录证据 | `DSH_HOME` 或 `~/.dsh` | 已覆盖 |
| pi | `~/.pi/agent/sessions`（`PI_CODING_AGENT_DIR` 可改 agent 根） | 无独立托管账号目录；Orca 按 `PI_CODING_AGENT_DIR`/默认 `~/.pi/agent` | 原默认 `~/.pi/agent/sessions`；现支持 `PI_CODING_AGENT_DIR/sessions` | 本次补 env 覆盖 |
| omp | `~/.omp/agent/sessions`（`PI_CODING_AGENT_DIR` 可覆盖；Orca 还识别 `PI_CONFIG_DIR`/`OMP_PROFILE`） | 无独立托管账号目录 | 原默认；现支持 `PI_CODING_AGENT_DIR/sessions`；`PI_CONFIG_DIR`/profile 目录暂未补 | 标准路径已覆盖，profile 列为后续 |
| grok | `~/.grok`（`GROK_HOME` 可覆盖） | 无托管账号目录证据 | `GROK_HOME` 或 `~/.grok` | 已覆盖 |
| cursor | `~/.cursor`（`CURSOR_CONFIG_DIR` 可改配置根） | 无托管账号目录证据 | `cursor-agent` 扫 `~/.cursor/projects,chats`；`cursor` 扫桌面端 SQLite | 标准路径已覆盖；`CURSOR_CONFIG_DIR` 后续 |
| droid | `~/.factory`（`FACTORY_HOME_OVERRIDE` 为 Orca 保留的子目录 env） | 无托管账号目录证据 | `FACTORY_DIR` 或 `~/.factory` | 标准路径已覆盖；`FACTORY_HOME_OVERRIDE` 后续 |
| amp | `~/.local/share/amp`（`AMP_DATA_DIR` 可覆盖） | 无托管账号目录证据 | `AMP_DATA_DIR` 或 `~/.local/share/amp` | 标准路径已覆盖；XDG_DATA_HOME 场景后续 |
| copilot | `~/.copilot`（Orca 透传 `COPILOT_HOME`） | 无托管账号目录证据 | 扫 `~/.copilot/session-state` 与 `session-store.db`，未读 `COPILOT_HOME` | 标准路径已覆盖；`COPILOT_HOME` 后续 |
| aug | 实机 `~/.augment` 只有 skills，无会话目录 | 未知 | 没有 aug provider | 未覆盖，待确认会话格式后新增 provider |
| devin | `~/.local/share/devin/cli` | `<orca data>/managed-data-accounts/devin/<id>/data/devin/cli`（Orca 设 `XDG_DATA_HOME`） | 默认 CLI 目录 + Orca 托管 CLI 目录；每个根独立读 `sessions.db`/`transcripts` | 本次新增托管根 |
| goose | `~/.local/share/goose/sessions/sessions.db`（`GOOSE_PATH_ROOT`/`XDG_DATA_HOME`） | 无托管账号目录证据 | 已支持这些根 | 已覆盖 |
| kimi | `~/.kimi-code`（`KIMI_CODE_HOME` 可覆盖；Orca 使用 `.kimi-code`） | 无托管账号目录证据 | `kimicode` provider 扫 `~/.kimi-code` + `KIMI_CODE_HOME` + Kimi Desktop 内嵌根；旧 `kimi` provider 另扫 `~/.kimi` | 已覆盖 |
| opencode / opencode2 | `~/.local/share/opencode/opencode.db`（`XDG_DATA_HOME`/`OPENCODE_DATA_DIR`；Orca opencode2 已确认写入此库） | `<orca data>/managed-data-accounts/opencode/<id>/data/opencode`（Orca 设 `XDG_DATA_HOME`，并设 `OPENCODE_DB=opencode.db`；opencode2 映射到同一 managed opencode 存储） | 默认数据根 + Orca 托管根；同时扫描 SQLite `opencode*.db` 与旧 `storage` JSON，并按源路径选对 storage 根 | 本次新增托管根 |
| antigravity | Orca 通过 ACP 的每 profile `--app-data-dir` 写入 `<orca data>/agy-sessions/<profile>/{conversations,implicit}`；另有 `~/.gemini/antigravity*` | 包内有 `antigravity-profiles`/`antigravity-accounts` 代码，但本机没有 `antigravity-profiles` 目录，实际会话在 `agy-sessions` | 主工作区已有未提交改动给 antigravity provider 增加 `orca/agy-sessions/*` 扫描；本分支基于已提交 HEAD，**未重复改动 antigravity.ts** | 主工作区已覆盖；本分支合并时需保留该改动 |
| hermes / kilo 等 | 本次任务未要求，Orca 代码中存在部分通用 harness 映射 | — | — | 未逐一审计 |

补充：Orca 对系统默认 Agent 主要通过允许列表继承环境（`HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`CLAUDE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、`PI_CONFIG_DIR`、`CODEX_HOME`、`DSH_HOME`、`GROK_HOME`、`KIMI_CODE_HOME`、`COPILOT_HOME`、`FACTORY_HOME_OVERRIDE` 等）以及自身默认目录；没有为所有 Agent 都建托管账号。明确有独立托管存储的是 Claude、Codex、Antigravity（代码中）、OpenCode、Devin。

## 修改文件

- 新增 `src/orca-paths.ts`：集中发现 Orca 数据根、Codex runtime/托管账号 home、Claude `claude-profiles`、OpenCode/Devin `managed-data-accounts`。
- `src/launcher-homes.ts`：新增 `rolloutFileIdentity()` 读取 `payload.id` 与 `payload.session_id`，`rolloutFileSessionId()` 保持兼容。
- `src/providers/codex.ts`：发现 Orca Codex homes，加入 `probeRoots()` 与 `discoverSessions()`，按线程 id/回退 session_id/inode 去重，避免与 `~/.codex`/`CODEX_HOME` 重复计数；解析完全沿用原 parser/cache/zst 路径。
- `src/providers/claude.ts`：`getClaudeConfigDirs()` 追加 Orca 托管 profile home，添加 `Orca Claude ...` 标签。
- `src/providers/opencode.ts`：支持多数据根（默认 + Orca 托管），按 source path 选择对应 JSON storage 根。
- `src/providers/devin.ts`：支持默认 + Orca 托管 CLI 根，按根加载 `sessions.db` 元数据与 transcripts。
- `src/providers/pi.ts`：pi/omp 支持 `PI_CODING_AGENT_DIR/sessions`。
- `src/session-cache.ts`、`tests/setup/env-isolation-vars.ts`、`tests/provider-env-declarations.test.ts`：登记/隔离 `PI_CODING_AGENT_DIR`。
- 新增 `tests/providers/orca-coverage.test.ts`：7 个测试，覆盖 Codex Orca-only、硬链接重复、仅 `session_id` 改名复制、托管 Codex 账号、托管 Claude profile、`PI_CODING_AGENT_DIR`、托管 OpenCode、托管 Devin。

## 验证记录

环境说明：worktree 最初没有 `node_modules`，通过软链接指向主工作区已安装依赖后执行（未修改主工作区文件或提交）。

- `./node_modules/.bin/vitest run tests/providers/orca-coverage.test.ts`：**1 file, 7 tests passed**。
- 受影响测试集（codex、codex-resume、launcher-homes、claude-config-dirs、opencode、devin、devin-sessions-db、pi、omp、env-isolation-declarations、provider-env-declarations、provider-registry）：**12 files, 402 passed**；补 PI 声明后重跑相关 10 文件 **293 passed**。
- `./node_modules/.bin/tsc --noEmit -p tsconfig.json`：通过，无输出。
- `npm run build:cli`：成功，生成 `dist/main.js`、`dist/parse-worker.js` 等。
- 全量 `npm test`：**435 passed, 1 failed, 3 skipped files；5930 passed, 1 failed**。唯一失败为 `tests/session-cache-status-snapshot.test.ts` 的 degraded read-only timing 用例；在未改动的 main 工作区同一测试也复现失败（`stale` 为 `undefined`），与本改动无关，属已有/时序问题。

### 实机 CLI 输出

1. `CODEBURN_CACHE_DIR=/tmp/codeburn-orca-final-cache CODEBURN_PRICING_SNAPSHOT_ONLY=1 node dist/cli.js doctor --provider codex --json`

```
OK (2427 sessions)
OK sessions /Users/snowson/.codex/sessions
OK archived /Users/snowson/.codex/archived_sessions
OK sessions /Users/snowson/Library/Application Support/orca/codex-runtime-home/home/sessions
MISSING archived /Users/snowson/Library/Application Support/orca/codex-runtime-home/home/archived_sessions
```

本机 `~/.codex` 有 2425 个 rollout 文件（活动+归档重复 basename 经既有逻辑折叠后为 2416 个候选），Orca runtime 有 12 个文件；其中 `01a24e79-6789-7dd1-b4bf-e5528b79de9e` 与 `~/.codex/sessions/2026/12/07/` 下同名文件 inode 相同（`406689121`，nlink=2），去重后新增 11 个 Orca-only 文件，共 2427 个候选，与输出一致。

2. `node dist/cli.js sessions --provider codex --period all --format json --no-pager`

```
01a24e76-cb4a-7782-962f-3540548bf00c rows=1 {"inputTokens":8765,"outputTokens":10,"cacheReadTokens":14976,"calls":1}
01a24e79-5a82-7d80-9e48-ad031b43c34a rows=1 {"inputTokens":8763,"outputTokens":9,"cacheReadTokens":14976,"calls":1}
01a24e79-6789-7dd1-b4bf-e5528b79de9e rows=1 {"inputTokens":12862,"outputTokens":11,"cacheReadTokens":14720,"calls":1}
```

## 未决项与后续建议

1. **Antigravity**：本分支没有包含主工作区现有未提交的 `antigravity.ts` `agy-sessions` 改动；合并时必须保留主工作区改动。包内 `antigravity-profiles` 托管目录布局/是否用于会话未在实机证实，暂不硬编码扫描。
2. **Aug**：Orca 支持列表有 `aug`，CodeBurn 尚无 provider；本机 `~/.augment` 只有 skills，需确认其会话落盘格式后再新增。
3. **非默认环境覆盖的后续补齐**（优先级中低，均非 Orca 自建的托管目录，按实际用户使用补齐）：
   - Copilot `COPILOT_HOME`（Orca 透传，CodeBurn 目前只读 `~/.copilot`）
   - Cursor `CURSOR_CONFIG_DIR`（ORCA 读取默认 `~/.cursor`，CodeBurn 同样默认）
   - Droid `FACTORY_HOME_OVERRIDE`
   - Amp `XDG_DATA_HOME`
   - OMP `PI_CONFIG_DIR` / `OMP_PROFILE` 的 `profiles/<profile>/agent`
4. **性能**：Orca runtime 存在时，Codex 去重需要读取基准 `~/.codex` 候选的首行身份（本机 2416 个文件约 2.3 秒）。当前可接受；若后续要求更低扫描延迟，可把 identity 缓存到现有 Codex 索引/缓存里。
5. 未 push、未开 PR；改动保留在本地分支工作树中。
