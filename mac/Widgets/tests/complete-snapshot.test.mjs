import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('Swift widget reads committed snapshots and schedules civil-day rollover', { skip: process.platform !== 'darwin' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'codeburn-swift-snapshot-'))
  try {
    const source = await readFile(new URL('../CodeBurnWidgets.swift', import.meta.url), 'utf8')
    const entryPoint = source.lastIndexOf('@main\nstruct CodeBurnWidgets: WidgetBundle')
    assert(entryPoint >= 0)
    // Compile the actual model and view implementation, substituting only a
    // synthetic test entry point so no WidgetKit extension is registered.
    const harness = `
@main
struct SnapshotValidationTest {
    static func main() throws {
        precondition(VinylFinish.system.resolved(for: .dark) == .walnut)
        precondition(VinylFinish.system.resolved(for: .light) == .silver)
        precondition(VinylFinish.dark.resolved(for: .dark) == .dark)
        precondition(VinylFinish.walnut.resolved(for: .light) == .walnut)
        let compactGrid = QuotaGridMetrics(height: 77, large: false, accountRows: 2, modelRows: 3, hasAntigravity: true)
        precondition(compactGrid.modelLimit == 3)
        precondition(5 * compactGrid.rowHeight + compactGrid.dividerHeight + 6 * compactGrid.spacing + compactGrid.headingHeight <= 77)
        precondition(Agent.hermes.rawValue == "hermes")
        precondition(Agent.hermes.fallbackSymbol == "bird")

        let timestamp = "2026-11-20T16:00:00.000Z"
        let ids = ["codex", "zcode", "antigravity", "opencode"]
        let day = "2026-11-20"
        let usage: [String: Any] = [
            "day": day, "updatedAt": timestamp,
            "agents": ids.map { ["id": $0, "tokens": 0, "input": 0, "cached": 0] as [String: Any] },
            "days": (14...20).map { ["day": "2026-11-\\($0)", "tokens": 0] as [String: Any] },
        ]
        let quota: [String: Any] = [
            "updatedAt": timestamp,
            "agents": ids.prefix(2).map { ["id": $0, "windows": [["label": "Weekly", "percent": 0, "resetsAt": NSNull()]]] },
        ]
        func decode(_ root: [String: Any]) throws -> Snapshot {
            try JSONDecoder().decode(Snapshot.self, from: JSONSerialization.data(withJSONObject: root))
        }
        let full = try decode(["version": 1, "updatedAt": timestamp, "usage": usage, "quota": quota])
        precondition(full.isComplete && full.usage?.total == 0)
        // Hermes joins the same token ranking; today's widget shows only the
        // top four non-zero agents and omits the fifth even when it has usage.
        let allIds = ["codex", "zcode", "antigravity", "opencode", "hermes"]
        let fiveTokens = [500, 0, 100, 400, 700]
        let fiveUsage: [String: Any] = [
            "day": day, "updatedAt": timestamp,
            "agents": allIds.enumerated().map { index, id in
                let tokens = fiveTokens[index]
                return ["id": id, "tokens": tokens, "input": max(0, tokens - 10),
                        "cached": max(0, tokens - 40)] as [String: Any]
            },
            "days": (14...20).map { ["day": "2026-11-\\($0)", "tokens": 0] as [String: Any] },
        ]
        let five = try decode(["version": 1, "updatedAt": timestamp, "usage": fiveUsage, "quota": quota])
        precondition(five.isComplete)
        precondition(five.usage?.total == 1700)
        precondition(five.usage?.rankedAgents.map(\\.id) == [.hermes, .codex, .opencode, .antigravity])
        let crowdedTokens = [50, 60, 70, 80, 90]
        let crowdedUsage: [String: Any] = [
            "day": day, "updatedAt": timestamp,
            "agents": allIds.enumerated().map { index, id in
                let tokens = crowdedTokens[index]
                return ["id": id, "tokens": tokens, "input": tokens - 1, "cached": 0] as [String: Any]
            },
            "days": (14...20).map { ["day": "2026-11-\\($0)", "tokens": 0] as [String: Any] },
        ]
        let crowded = try decode(["version": 1, "updatedAt": timestamp, "usage": crowdedUsage, "quota": quota])
        precondition(crowded.isComplete)
        precondition(crowded.usage?.rankedAgents.map(\\.id) == [.hermes, .opencode, .antigravity, .zcode])
        let unavailableQuota: [String: Any] = ["updatedAt": timestamp,
            "agents": [["id": "codex", "windows": [["label": "Weekly", "percent": 0, "resetsAt": NSNull()]]],
                       ["id": "zcode", "windows": [], "stale": true]],
            "entries": [["agent": "codex", "accountId": "codex-account", "accountLabel": "Codex", "deviceId": "local", "updatedAt": timestamp, "windows": [["label": "Weekly", "percent": 0, "resetsAt": NSNull()]]]]]
        let unavailable = try decode(["version": 2, "updatedAt": timestamp, "usage": usage, "quota": unavailableQuota])
        precondition(unavailable.isComplete)
        precondition(unavailable.quota?.agents.first(where: { $0.id == .zcode })?.preferredWindow(atCommit: parseDate(timestamp)!) == nil)
        let noPlans = try decode(["version": 2, "updatedAt": timestamp, "usage": usage,
            "quota": ["updatedAt": timestamp, "agents": [], "entries": []]])
        precondition(noPlans.isComplete)
        precondition(full.updatedAt == full.quota?.updatedAt && full.updatedAt == full.usage?.updatedAt)
        let resetWindows: [[String: Any]] = [
            ["label": "Gemini Models · Test bucket · 5h", "percent": 0.25, "resetsAt": NSNull()],
            ["label": "Gemini Models · Weekly · weekly", "percent": 0.5, "resetsAt": timestamp]
        ]
        var expandedQuota = quota
        let required = quota["agents"] as! [[String: Any]]
        expandedQuota["agents"] = required + [["id": "antigravity", "windows": resetWindows]]
        let expanded = try decode(["version": 1, "updatedAt": timestamp, "usage": usage, "quota": expandedQuota])
        precondition(expanded.isComplete)
        let models = modelQuotaRows(expanded.quota!.agents[2].windows)
        precondition(models.count == 1 && models[0].fiveHours?.remaining == 0.75 && models[0].weekly?.remaining == 0.5)
        let legacy = try decode(["version": 1, "usage": usage, "quota": quota])
        precondition(!legacy.isComplete && legacy.updatedAt == nil)
        let mixed = try decode(["version": 1, "updatedAt": timestamp, "usage": usage,
            "quota": quota.merging(["updatedAt": "2026-11-20T15:00:00.000Z"]) { _, new in new }])
        precondition(!mixed.isComplete)
        let short = try decode(["version": 1, "updatedAt": timestamp, "usage": usage.merging(["agents": []]) { _, new in new }, "quota": quota])
        precondition(!short.isComplete)
        let invalidCount = try decode(["version": 1, "updatedAt": timestamp,
            "usage": usage.merging(["agents": ids.map { ["id": $0, "tokens": 0, "input": 0, "cached": NSNull()] as [String: Any] }]) { _, new in new },
            "quota": quota])
        precondition(!invalidCount.isComplete)
        let reset = QuotaWindow(label: "5-hour", percent: 1, resetsAt: timestamp)
        let other = QuotaWindow(label: "Weekly", percent: 0.1, resetsAt: nil)
        let after = parseDate(timestamp)!
        let commit = after.addingTimeInterval(-1)
        let row = QuotaAgent(id: .antigravity, windows: [other, reset])
        let displayed = row.preferredWindow(atCommit: commit)!
        precondition(displayed.label == "5-hour" && displayed.remaining == 0)
        precondition(displayed.isActive(at: commit) && !displayed.isActive(at: after))
        // Rendering keeps the same commit-selected value. Selecting by the
        // viewing date (the prior behavior) would incorrectly choose Weekly.
        precondition(row.preferredWindow(atCommit: after)?.label == "Weekly")
        precondition(row.preferredWindow(atCommit: commit)?.remaining == 0)
        precondition(QuotaAgent(id: .codex, windows: []).preferredWindow(atCommit: commit) == nil)
        let grid = WidgetCard(card: .quota, entry: .init(date: after, snapshot: full))
        _ = grid.body
        let monthly = QuotaWindow(label: "Monthly", percent: 0.8, resetsAt: nil)
        let shorter = QuotaWindow(label: "5-hour", percent: 0.1, resetsAt: nil)
        let weekly = QuotaWindow(label: "Weekly", percent: 0.4, resetsAt: nil)
        precondition(monthly.accountPeriod == .monthly && weekly.accountPeriod == .weekly)
        let monthlyModel = QuotaWindow(label: "Gemini Models · Monthly", percent: 0.3, resetsAt: nil)
        precondition(monthlyModel.modelPeriod == .monthly)
        let modelShort = QuotaWindow(label: "Gemini Models · Five Hour", percent: 0.1, resetsAt: nil)
        let modelWeek = QuotaWindow(label: "Gemini Models · Weekly", percent: 0.4, resetsAt: nil)
        let modelRows = modelQuotaRows([modelShort, modelWeek, monthlyModel])
        precondition(modelRows.count == 1 && modelRows[0].fiveHours?.percent == 0.1
            && modelRows[0].weekly?.percent == 0.4 && modelRows[0].monthly?.percent == 0.3)
        let opencode = QuotaAgent(id: .opencode, windows: [shorter, weekly, monthly])
        precondition(opencode.preferredWindow(atCommit: after)?.label == "Monthly")
        let tighterShort = QuotaAgent(id: .opencode, windows: [QuotaWindow(label: "5-hour", percent: 0.95, resetsAt: nil), weekly, monthly])
        precondition(tighterShort.preferredWindow(atCommit: after)?.label == "5-hour")

        let file = URL(fileURLWithPath: CommandLine.arguments[1])
        try? FileManager.default.removeItem(at: file)
        precondition(Snapshot.read(from: file).status == "missing")
        let midnight = civilCalendar.dateInterval(of: .day, for: parseDay(day)!)!.end
        let before = midnight.addingTimeInterval(-60)
        let missing = SnapshotProvider.timeline(now: midnight, snapshot: Snapshot.load(from: file), finish: .system)
        precondition(missing.entries.count == 1 && missing.entries[0].snapshot == nil)

        func write(_ root: [String: Any]) throws {
            try JSONSerialization.data(withJSONObject: root).write(to: file)
        }
        try write(["version": 1, "usage": usage, "quota": quota])
        precondition(Snapshot.load(from: file) == nil)
        precondition(Snapshot.read(from: file).status == "invalid")
        try write(["version": 1, "updatedAt": timestamp, "usage": usage, "quota": quota])
        precondition(Snapshot.read(from: file).status == "valid")
        let prior = Snapshot.load(from: file)
        let rollover = SnapshotProvider.timeline(now: before, snapshot: prior, finish: .system)
        precondition(rollover.entries.map { $0.date } == [before, midnight])
        precondition(rollover.entries[0].historicalUsageDay == nil)
        precondition(rollover.entries[1].historicalUsageDay == day)
        precondition(rollover.entries[1].snapshot?.updatedAt == timestamp)
        let stale = SnapshotProvider.timeline(now: midnight, snapshot: prior, finish: .system)
        precondition(stale.entries.count == 1 && stale.entries[0].historicalUsageDay == day)

        let currentTimestamp = midnight.ISO8601Format()
        let currentDays = (0...6).map { index in
            let date = civilCalendar.date(byAdding: .day, value: index - 6, to: midnight)!
            return ["day": dayKey(date), "tokens": 0] as [String: Any]
        }
        try write(["version": 1, "updatedAt": currentTimestamp,
            "usage": usage.merging(["day": dayKey(midnight), "days": currentDays, "updatedAt": currentTimestamp]) { _, new in new },
            "quota": quota.merging(["updatedAt": currentTimestamp]) { _, new in new }])
        let current = SnapshotProvider.timeline(now: midnight, snapshot: Snapshot.load(from: file), finish: .system)
        precondition(current.entries[0].snapshot?.usage?.day == dayKey(midnight))
        precondition(current.entries[0].historicalUsageDay == nil)

        // v2 multi-device & multi-account decoding + filtering validation
        let v2Usage: [String: Any] = [
            "day": day, "updatedAt": timestamp,
            "agents": [
                ["id": "codex", "tokens": 1500, "input": 1000, "cached": 600],
                ["id": "zcode", "tokens": 400, "input": 300, "cached": 100],
                ["id": "antigravity", "tokens": 0, "input": 0, "cached": 0],
                ["id": "opencode", "tokens": 0, "input": 0, "cached": 0],
            ],
            "days": (14...20).map { d -> [String: Any] in
                ["day": "2026-11-\\(d)", "tokens": d == 20 ? 1900 : 0]
            },
            "records": [
                ["day": day, "deviceId": "mbp", "accountId": "codex:work", "agent": "codex", "tokens": 1000, "input": 700, "cached": 500],
                ["day": day, "deviceId": "home", "accountId": "codex:pers", "agent": "codex", "tokens": 500, "input": 300, "cached": 100],
                ["day": day, "deviceId": "home", "accountId": "zcode:main", "agent": "zcode", "tokens": 400, "input": 300, "cached": 100],
            ],
        ]
        let v2Quota: [String: Any] = [
            "updatedAt": timestamp,
            "agents": [
                ["id": "codex", "windows": [["label": "Weekly", "percent": 0.4, "resetsAt": NSNull()]]],
                ["id": "zcode", "windows": [["label": "Weekly", "percent": 0.2, "resetsAt": NSNull()]]],
                ["id": "opencode", "windows": [
                    ["label": "5-hour", "percent": 0, "resetsAt": NSNull()],
                    ["label": "Weekly", "percent": 0.49, "resetsAt": NSNull()],
                    ["label": "Monthly", "percent": 0.24, "resetsAt": NSNull()],
                ]],
            ],
            "entries": [
                ["agent": "codex", "accountId": "codex:work", "accountLabel": "Work", "deviceId": "mbp", "updatedAt": timestamp, "windows": [["label": "Weekly", "percent": 0.4, "resetsAt": NSNull()]]],
                ["agent": "codex", "accountId": "codex:pers", "accountLabel": "Personal", "deviceId": "home", "updatedAt": timestamp, "windows": [["label": "Weekly", "percent": 0.8, "resetsAt": NSNull()]]],
                ["agent": "zcode", "accountId": "zcode:main", "accountLabel": "ZMain", "deviceId": "home", "updatedAt": timestamp, "windows": [["label": "Weekly", "percent": 0.2, "resetsAt": NSNull()]]],
                ["agent": "opencode", "accountId": "opencode-aaaaaaaaaaaa", "accountLabel": "OpenCode Go", "deviceId": "mbp", "updatedAt": timestamp, "windows": [
                    ["label": "5-hour", "percent": 0, "resetsAt": NSNull()],
                    ["label": "Weekly", "percent": 0.49, "resetsAt": NSNull()],
                    ["label": "Monthly", "percent": 0.24, "resetsAt": NSNull()],
                ]],
            ],
        ]
        let v2Root: [String: Any] = [
            "version": 2,
            "updatedAt": timestamp,
            "devices": [
                ["id": "mbp", "name": "MacBook Pro", "online": true],
                ["id": "home", "name": "home", "online": true],
            ],
            "accounts": [
                ["id": "codex:work", "provider": "codex", "label": "Work"],
                ["id": "codex:pers", "provider": "codex", "label": "Personal"],
            ],
            "usage": v2Usage,
            "quota": v2Quota,
        ]
        try write(v2Root)
        let decodedV2 = Snapshot.load(from: file)
        precondition(decodedV2 != nil && decodedV2!.version == 2 && decodedV2!.isComplete)
        let onlyHome = decodedV2!.filtered(deviceId: "home", accountId: "all")
        precondition(onlyHome.usage?.total == 900)
        precondition(onlyHome.usage?.agents.count == Agent.allCases.count)
        precondition(onlyHome.usage?.agents.first(where: { $0.id == .hermes })?.tokens == 0)
        precondition(onlyHome.usage?.days.last?.tokens == 900)
        precondition(onlyHome.quota?.entries?.count == 2)
        let onlyWork = decodedV2!.filtered(deviceId: "all", accountId: "codex:work")
        precondition(onlyWork.usage?.total == 1000)
        precondition(onlyWork.quota?.entries?.count == 1 && onlyWork.quota?.entries?[0].accountLabel == "Work")
    }
}
`
    const swift = join(temporary, 'SnapshotValidationTest.swift')
    const executable = join(temporary, 'snapshot-test')
    await writeFile(swift, source.slice(0, entryPoint) + harness)
    execFileSync('xcrun', ['swiftc', '-parse-as-library', '-module-cache-path', join(temporary, 'cache'), swift, '-o', executable], { stdio: 'pipe' })
    execFileSync(executable, [join(temporary, 'snapshot.json')], { stdio: 'pipe' })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
