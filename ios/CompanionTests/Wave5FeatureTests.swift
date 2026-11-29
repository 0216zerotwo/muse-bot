import Foundation
import XCTest
@testable import Companion

final class Wave5FeatureTests: XCTestCase {
    private func fixtureData(_ name: String) throws -> Data {
        let bundle = Bundle(for: Wave5FeatureTests.self)
        let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")
            ?? bundle.url(forResource: name, withExtension: "json")
        return try Data(contentsOf: XCTUnwrap(url, "Missing fixture \(name)"))
    }

    func testPromptSnippetsDecodingValidationAndTemplateExpansion() throws {
        let raw = Data("""
        {
          "snippets": [
            {
              "id": "snp_polish",
              "title": "润色精修",
              "command": "polish",
              "body": "请帮我润色以下内容，使其自然清晰但不改变原意：\\n{{input}}",
              "category": "写作",
              "pinned": true,
              "builtin": true,
              "updated_at_ms": 1793500000000
            },
            {
              "id": "snp_review",
              "title": "代码审查",
              "command": "/Review_Code",
              "body": "排查并发、安全与边界缺陷：\\n{{input}}",
              "category": "编程",
              "pinned": false,
              "builtin": false,
              "updated_at_ms": 1793400000000
            }
          ],
          "reserved_commands": ["stop", "retry", "compact", "goal", "subgoal", "new", "reset", "undo", "approve", "cancel"]
        }
        """.utf8)

        let payload = try JSONDecoder().decode(PromptSnippetsPayload.self, from: raw)
        XCTAssertEqual(payload.snippets.count, 2)
        XCTAssertEqual(payload.snippets[0].command, "polish")
        XCTAssertTrue(payload.snippets[0].pinned)
        XCTAssertTrue(payload.snippets[0].hasInputPlaceholder)
        XCTAssertEqual(payload.snippets[1].command, "review_code")
        XCTAssertTrue(payload.reservedCommands.contains("goal"))

        // Command normalization and validation match backend constraints.
        XCTAssertEqual(PromptSnippetItem.normalizeCommand("  ///My-Cmd_1 "), "my-cmd_1")
        XCTAssertTrue(PromptSnippetItem.isValidCommand("translate"))
        XCTAssertTrue(PromptSnippetItem.isValidCommand("/code-review_2"))
        XCTAssertFalse(PromptSnippetItem.isValidCommand(""))
        XCTAssertFalse(PromptSnippetItem.isValidCommand("-bad"))
        XCTAssertFalse(PromptSnippetItem.isValidCommand("has space"))
        XCTAssertFalse(PromptSnippetItem.isValidCommand("goal"))
        XCTAssertFalse(PromptSnippetItem.isValidCommand("/compact"))
        XCTAssertNotNil(PromptSnippetItem.commandValidationError("stop"))

        // {{input}} expansion handles empty input, inline input, and templates without placeholder.
        let polish = payload.snippets[0]
        XCTAssertEqual(
            polish.expandedBody(input: "今天天气不错"),
            "请帮我润色以下内容，使其自然清晰但不改变原意：\n今天天气不错"
        )
        XCTAssertEqual(
            polish.expandedBody(input: ""),
            "请帮我润色以下内容，使其自然清晰但不改变原意：\n"
        )

        let plainSnippet = PromptSnippetItem(
            id: "snp_plain",
            title: "周报模板",
            command: "weekly",
            body: "请按本周完成、下周计划、风险三栏整理："
        )
        XCTAssertFalse(plainSnippet.hasInputPlaceholder)
        XCTAssertEqual(plainSnippet.expandedBody(input: ""), "请按本周完成、下周计划、风险三栏整理：")
        XCTAssertEqual(
            plainSnippet.expandedBody(input: "完成了 PR #51"),
            "请按本周完成、下周计划、风险三栏整理：\n完成了 PR #51"
        )

        XCTAssertEqual(QuickPromptsSettingsPage.filterSnippets(payload.snippets, query: "编程").map(\.id), ["snp_review"])
        XCTAssertEqual(QuickPromptsSettingsPage.filterSnippets(payload.snippets, query: "polish").map(\.id), ["snp_polish"])
        XCTAssertEqual(QuickPromptsSettingsPage.filterSnippets(payload.snippets, query: "").count, 2)
    }

    func testComposerSlashAutocompleteWithSnippetsHelperChatAndGroupMentions() {
        let snippets = [
            PromptSnippetItem(
                id: "s1",
                title: "结构化总结",
                command: "summarize",
                body: "请总结要点：\n{{input}}",
                category: "办公",
                pinned: false,
                updatedAtMs: 100
            ),
            PromptSnippetItem(
                id: "s2",
                title: "中英互译",
                command: "translate",
                body: "请中英互译：\n{{input}}",
                category: "翻译",
                pinned: true,
                updatedAtMs: 200
            ),
        ]
        let learned: [JSONValue] = [
            .object(["name": .string("sql-audit"), "description": .string("检查慢查询与索引")]),
        ]

        // Main chat shows pinned snippets first, plus system presets and learned skills.
        let mainItems = ComposerAutocomplete.matchingSlashItems(
            query: "",
            learnedSkills: learned,
            snippets: snippets,
            isHelperChat: false
        )
        XCTAssertEqual(mainItems.first?.key, "translate")
        XCTAssertEqual(mainItems.first?.kind, .prompt)
        XCTAssertTrue(mainItems.contains { $0.key == "goal" && $0.kind == .command })
        XCTAssertTrue(mainItems.contains { $0.key == "compact" && $0.kind == .command })
        XCTAssertTrue(mainItems.contains { $0.key == "sql-audit" && $0.kind == .skill })

        // Helper & group chats filter out main-session control commands (/goal, /compact) while keeping snippets and skills.
        let helperItems = ComposerAutocomplete.matchingSlashItems(
            query: "",
            learnedSkills: learned,
            snippets: snippets,
            isHelperChat: true
        )
        XCTAssertFalse(helperItems.contains { $0.key == "goal" })
        XCTAssertFalse(helperItems.contains { $0.key == "compact" })
        XCTAssertTrue(helperItems.contains { $0.key == "translate" && $0.isPrompt })
        XCTAssertTrue(helperItems.contains { $0.key == "summarize" && $0.isPrompt })
        XCTAssertTrue(helperItems.contains { $0.key == "sql-audit" && $0.isSkill })

        // Applying a prompt slash item expands {{input}}.
        if let translateItem = helperItems.first(where: { $0.key == "translate" }) {
            XCTAssertEqual(ComposerAutocomplete.applySlashItem(translateItem), "请中英互译：\n")
            XCTAssertEqual(ComposerAutocomplete.applySlashItem(translateItem, currentInput: "Hello"), "请中英互译：\nHello")
        } else {
            XCTFail("Expected translate snippet item")
        }

        // Quick-mention insertion for group chat capsule bar.
        XCTAssertEqual(ComposerAutocomplete.insertingMention(in: "", helperName: "翻译"), "@翻译 ")
        XCTAssertEqual(ComposerAutocomplete.insertingMention(in: "帮我看看", helperName: "翻译"), "帮我看看 @翻译 ")
        XCTAssertEqual(ComposerAutocomplete.insertingMention(in: "帮我看看 ", helperName: "翻译"), "帮我看看 @翻译 ")
        XCTAssertEqual(ComposerAutocomplete.insertingMention(in: "交给 @翻", helperName: "翻译"), "交给 @翻译 ")
    }

    func testProfileBackupValidationPreviewAndResultDecoding() throws {
        // Export filename formatting.
        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 0)
        comps.year = 2026
        comps.month = 11
        comps.day = 29
        let date = try XCTUnwrap(comps.date)
        XCTAssertEqual(ProfileBackupHelper.exportFilename(date: date), "muse-profile-2026-11-29.json")

        // Validation accepts musebot.profile.v1 and rejects invalid payloads.
        let validBackup = Data("""
        {
          "schema": "musebot.profile.v1",
          "exported_at": "2026-11-29T06:00:00Z",
          "sections": { "snippets": [] },
          "counts": { "snippets": 4 },
          "security": {
            "zero_secrets_verified": true,
            "scrubbed_count": 1,
            "excluded_stores": [".env", "config.yaml", "vault", "devices.json", "auth.json", "mcp_credentials"]
          }
        }
        """.utf8)
        let parsed = try ProfileBackupHelper.validateImportData(validBackup)
        XCTAssertEqual(parsed["schema"].stringValue, "musebot.profile.v1")
        let security = ProfileBackupSecurity(json: parsed["security"])
        XCTAssertTrue(security.zeroSecretsVerified)
        XCTAssertEqual(security.scrubbedCount, 1)
        XCTAssertTrue(security.excludedStores.contains("vault"))

        XCTAssertThrowsError(try ProfileBackupHelper.validateImportData(Data()))
        XCTAssertThrowsError(try ProfileBackupHelper.validateImportData(Data("not json".utf8)))
        XCTAssertThrowsError(try ProfileBackupHelper.validateImportData(Data(#"{"schema":"other.v2","sections":{}}"#.utf8)))
        XCTAssertThrowsError(try ProfileBackupHelper.validateImportData(Data(#"{"schema":"musebot.profile.v1"}"#.utf8)))
        XCTAssertThrowsError(try ProfileBackupHelper.validateImportData(Data(repeating: 0x20, count: ProfileBackupHelper.maxImportBytes + 1)))

        // Preview decoding.
        let previewRaw = Data("""
        {
          "ok": true,
          "mode": "merge",
          "available_sections": ["companion", "memory", "skills", "helpers", "snippets", "goals", "bookmarks", "routines"],
          "counts": {
            "memory": 14,
            "skills": 2,
            "helpers": 5,
            "snippets": 4,
            "goals": 3,
            "bookmarks": 9
          },
          "warnings": ["技能 custom-demo 将在导入时执行安全扫描"]
        }
        """.utf8)
        let preview = try JSONDecoder().decode(ProfileImportPreview.self, from: previewRaw)
        XCTAssertTrue(preview.ok)
        XCTAssertEqual(preview.mode, "merge")
        XCTAssertEqual(preview.resolvedSections.count, 8)
        XCTAssertEqual(preview.countSummary(for: .memory), "14 条")
        XCTAssertEqual(preview.countSummary(for: .skills), "2 个")
        XCTAssertEqual(preview.countSummary(for: .helpers), "5 位")
        XCTAssertEqual(preview.countSummary(for: .companion), "已包含")
        XCTAssertEqual(preview.warnings.count, 1)

        // Apply result decoding.
        let resultRaw = Data("""
        {
          "ok": true,
          "mode": "replace",
          "imported": { "memory": 14, "snippets": 4, "bookmarks": 9 },
          "warnings": []
        }
        """.utf8)
        let result = try JSONDecoder().decode(ProfileImportResult.self, from: resultRaw)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.mode, "replace")
        XCTAssertEqual(result.totalImportedCount, 27)
    }

    func testRoutineSettingsQuietHoursAndBackwardCompatibility() throws {
        // Legacy fixture without quiet_start / quiet_end / checkin_interval_h must decode with defaults.
        let legacyJSON = try JSONValue.parse(fixtureData("tabs-routines"))
        let legacy = RoutineSettings(json: legacyJSON)
        XCTAssertNil(legacy.briefTime)
        XCTAssertFalse(legacy.checkins)
        XCTAssertEqual(legacy.quietStart, 22)
        XCTAssertEqual(legacy.quietEnd, 9)
        XCTAssertEqual(legacy.checkinIntervalHours, 3)
        XCTAssertEqual(legacy.summaryText, "关闭")

        // Full Wave 5 payload with custom quiet hours and interval.
        let customData = Data("""
        {
          "brief_time": "07:30",
          "checkins": true,
          "quiet_start": 23,
          "quiet_end": 8,
          "checkin_interval_h": 4
        }
        """.utf8)
        let custom = try JSONDecoder().decode(RoutineSettings.self, from: customData)
        XCTAssertEqual(custom.briefTime, "07:30")
        XCTAssertTrue(custom.checkins)
        XCTAssertEqual(custom.quietStart, 23)
        XCTAssertEqual(custom.quietEnd, 8)
        XCTAssertEqual(custom.checkinIntervalHours, 4)
        XCTAssertTrue(custom.summaryText.contains("早报 07:30"))
        XCTAssertTrue(custom.summaryText.contains("每 4 小时"))
        XCTAssertTrue(custom.summaryText.contains("23:00–08:00"))
        XCTAssertTrue(custom.checkinExplanation.contains("23:00–08:00"))

        let payload = custom.updatePayload(briefEnabled: true, briefTimeText: "07:30")
        XCTAssertEqual(payload["brief_time"], .string("07:30"))
        XCTAssertEqual(payload["checkins"], .bool(true))
        XCTAssertEqual(payload["quiet_start"], .number(23))
        XCTAssertEqual(payload["quiet_end"], .number(8))
        XCTAssertEqual(payload["checkin_interval_h"], .number(4))

        // Whole numbers in JSONValue must serialize as JSON integers (not `23.0`) for Python `isinstance(..., int)` checks.
        let encodedInt = try String(decoding: JSONEncoder().encode(JSONValue.number(23)), as: UTF8.self)
        XCTAssertEqual(encodedInt, "23")
        let encodedFloat = try String(decoding: JSONEncoder().encode(JSONValue.number(1.5)), as: UTF8.self)
        XCTAssertEqual(encodedFloat, "1.5")

        // Out-of-range hour and unsupported interval are safely clamped/normalized.
        let clamped = RoutineSettings(briefTime: nil, checkins: true, quietStart: 29, quietEnd: -5, checkinIntervalHours: 5)
        XCTAssertEqual(clamped.quietStart, 23)
        XCTAssertEqual(clamped.quietEnd, 0)
        XCTAssertEqual(clamped.checkinIntervalHours, 3)
    }

    func testFeedScheduleBugFixFilteringHelperDuplicateAndConnectionStatus() {
        // Feed daily == false must not claim "每天 08:00 更新".
        let pausedCaption = FeedScreen.scheduleDescription(daily: false, time: "08:00")
        XCTAssertFalse(pausedCaption.contains("每天"))
        XCTAssertTrue(pausedCaption.contains("已关闭"))
        XCTAssertEqual(FeedScreen.scheduleDescription(daily: true, time: "07:45"), "每天 07:45 更新")
        XCTAssertEqual(FeedScreen.scheduleDescription(daily: true, time: nil), "每天 08:00 更新")

        // Feed search & filter logic.
        let posts = [
            TabRecord(id: "p1", value: .object(["id": .string("p1"), "title": .string("苹果发布新品"), "body": .string("M6 芯片续航升级"), "area": .string("tech")])),
            TabRecord(id: "p2", value: .object(["id": .string("p2"), "title": .string("黄金走势简报"), "body": .string("本周震荡回调"), "area": .string("finance")])),
        ]
        XCTAssertEqual(FeedScreen.filterPosts(posts, liked: ["p2"], query: "", filter: .liked).map(\.id), ["p2"])
        XCTAssertEqual(FeedScreen.filterPosts(posts, liked: [], query: "", filter: .area("tech")).map(\.id), ["p1"])
        XCTAssertEqual(FeedScreen.filterPosts(posts, liked: [], query: "财经", filter: .all).map(\.id), ["p2"])
        XCTAssertEqual(FeedScreen.filterPosts(posts, liked: [], query: "芯片", filter: .all).map(\.id), ["p1"])

        // Helper duplicate fields keep 12-char name budget.
        let duplicated = HelperDetailSupport.duplicatedFields(from: .object([
            "name": .string("记账管家"),
            "emoji": .string("💰"),
            "title": .string("按月汇总"),
            "instructions": .string("记下每笔金额"),
            "model": .string("DeepSeek"),
        ]))
        XCTAssertEqual(duplicated["name"]?.stringValue, "记账管家副本")
        XCTAssertEqual(duplicated["model"]?.stringValue, "DeepSeek")
        XCTAssertLessThanOrEqual(HelperDetailSupport.duplicatedName("这是一个非常非常长的帮手名字").count, 12)

        // MCP runtime_status, missing_credentials, and tool_count mapping.
        let connectedSvc: JSONValue = .object([
            "installed": .bool(true), "enabled": .bool(true), "runtime_status": .string("connected"), "tool_count": .number(12),
        ])
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: connectedSvc), ConnectionStatusInfo(label: "已连接", tone: .ok, toolCount: 12, errorDetail: nil))

        let connectingSvc: JSONValue = .object([
            "installed": .bool(true), "enabled": .bool(true), "runtime_status": .string("connecting"),
        ])
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: connectingSvc).label, "连接中")
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: connectingSvc).tone, .warning)

        let failedSvc: JSONValue = .object([
            "installed": .bool(true), "enabled": .bool(true), "runtime_status": .string("failed"), "error": .string("stdio exited"),
        ])
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: failedSvc).label, "连接失败")
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: failedSvc).tone, .error)
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: failedSvc).errorDetail, "stdio exited")

        let missingCredsSvc: JSONValue = .object([
            "installed": .bool(true), "configured": .bool(false), "enabled": .bool(true), "status": .string("missing_credentials"),
        ])
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: missingCredsSvc).label, "缺少凭据")
        XCTAssertEqual(ConnectionsSettingsPage.statusInfo(for: missingCredsSvc).tone, .error)

        // Tool search filtering strips mcp__<server>__ prefix.
        let tools = ["mcp__amap__get_weather", "mcp__amap__plan_route", "mcp__amap__search_poi"]
        XCTAssertEqual(ConnectionDetailPage.filterTools(tools, server: "amap", query: "route"), ["mcp__amap__plan_route"])
        XCTAssertEqual(ConnectionDetailPage.filterTools(tools, server: "amap", query: "").count, 3)
    }
}
