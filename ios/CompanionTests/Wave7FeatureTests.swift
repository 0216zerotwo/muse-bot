import Foundation
import XCTest
@testable import Companion

final class Wave7FeatureTests: XCTestCase {
    private func json(_ source: String) throws -> JSONValue {
        try JSONValue.parse(Data(source.utf8))
    }

    func testDynamicTemplateVariablesExpansionAndNoDoubleExpansion() throws {
        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 8 * 3600)
        comps.year = 2026
        comps.month = 11
        comps.day = 30
        comps.hour = 9
        comps.minute = 5
        let fixedDate = try XCTUnwrap(comps.date)
        let shanghai = try XCTUnwrap(TimeZone(secondsFromGMT: 8 * 3600))

        let template = "日期：{{date}}（{{weekday}}）时间：{{time}}\n完整：{{datetime}}\n剪贴板：{{clipboard}}\n问题：{{input}}"
        let expanded = ComposerAutocomplete.expandTemplate(
            template,
            input: "请总结要点",
            now: fixedDate,
            timeZone: shanghai,
            clipboard: "剪贴板原文"
        )
        XCTAssertEqual(
            expanded,
            "日期：2026-11-30（星期一）时间：09:05\n完整：2026-11-30 09:05\n剪贴板：剪贴板原文\n问题：请总结要点"
        )

        // Single-pass expansion: placeholder-like text inside clipboard or user input must NOT be re-expanded.
        let safeExpanded = ComposerAutocomplete.expandTemplate(
            "参考 {{CLIPBOARD}} -> {{INPUT}}",
            input: "保留字面量 {{date}}",
            now: fixedDate,
            timeZone: shanghai,
            clipboard: "含占位符 {{input}} 与 {{time}}"
        )
        XCTAssertEqual(safeExpanded, "参考 含占位符 {{input}} 与 {{time}} -> 保留字面量 {{date}}")

        // Template without {{input}} expands dynamic variables and appends non-empty user input.
        let appended = ComposerAutocomplete.expandTemplate(
            "今日（{{DATE}}）日报：",
            input: "完成 iOS Wave 7",
            now: fixedDate,
            timeZone: shanghai
        )
        XCTAssertEqual(appended, "今日（2026-11-30）日报：\n完成 iOS Wave 7")

        XCTAssertTrue(ComposerAutocomplete.containsClipboardVariable("读取 {{clipboard}}"))
        XCTAssertTrue(ComposerAutocomplete.containsClipboardVariable("读取 {{CLIPBOARD}}"))
        XCTAssertFalse(ComposerAutocomplete.containsClipboardVariable("今天 {{date}}"))

        // applySlashItem expands prompt snippets while keeping system commands literal.
        let promptItem = ComposerAutocomplete.SlashItem(
            id: "snippet:daily",
            key: "daily",
            label: "日报",
            detail: "日报模板",
            text: "{{date}} {{weekday}}：{{clipboard}}",
            kind: .prompt
        )
        XCTAssertEqual(
            ComposerAutocomplete.applySlashItem(promptItem, now: fixedDate, timeZone: shanghai, clipboard: "完成测试"),
            "2026-11-30 星期一：完成测试"
        )
        let cmdItem = ComposerAutocomplete.SlashItem(
            id: "preset:goal",
            key: "goal",
            label: "长任务",
            detail: "desc",
            text: "/goal {{date}}",
            kind: .command
        )
        XCTAssertEqual(ComposerAutocomplete.applySlashItem(cmdItem, now: fixedDate, timeZone: shanghai), "/goal {{date}}")
    }

    func testModelMetaDecodingAndStreamProjectionPropagation() throws {
        let metaJSON = try json("""
        {
          "model": "openai/gpt-5.2-pro",
          "provider": "openrouter",
          "model_preset": "深度推理 Pro",
          "reasoning_effort": "high",
          "fallback": true
        }
        """)
        let parsed = try XCTUnwrap(MessageModelMeta(json: metaJSON))
        XCTAssertEqual(parsed.model, "openai/gpt-5.2-pro")
        XCTAssertEqual(parsed.provider, "openrouter")
        XCTAssertEqual(parsed.modelPreset, "深度推理 Pro")
        XCTAssertEqual(parsed.reasoningEffort, "high")
        XCTAssertTrue(parsed.fallback)
        XCTAssertEqual(parsed.badgeLabel, "深度推理 Pro")

        // When modelPreset is empty, badgeLabel falls back to short model identifier after `/`.
        let modelOnly = MessageModelMeta(model: "anthropic/claude-opus-4", provider: "openrouter")
        XCTAssertEqual(modelOnly.badgeLabel, "claude-opus-4")
        XCTAssertNil(MessageModelMeta(json: .object([:])))
        XCTAssertNil(MessageModelMeta(json: .null))

        // StreamProjection attaches model_meta on stream_end and carries it into final message snapshot.
        var projection = StreamProjection()
        projection.apply(try json(#"{"event":"reasoning_delta","chat_id":"c1","turn_id":"t1","text":"先分析边界"}"#))
        projection.apply(try json(#"{"event":"reasoning_end","chat_id":"c1","turn_id":"t1"}"#))
        projection.apply(try json(#"{"event":"delta","chat_id":"c1","turn_id":"t1","text":"初步回答"}"#))
        projection.apply(try json("""
        {
          "event": "stream_end",
          "chat_id": "c1",
          "turn_id": "t1",
          "text": "完整回答",
          "model_meta": {
            "model": "deepseek-pro",
            "provider": "deepseek",
            "model_preset": "DeepSeek V4.1 Pro",
            "reasoning_effort": "high",
            "fallback": false
          }
        }
        """))
        projection.apply(try json(#"{"event":"turn_end","chat_id":"c1","turn_id":"t1"}"#))

        XCTAssertEqual(projection.messages.count, 1)
        let reply = projection.messages[0]
        XCTAssertEqual(reply.reasoning, "先分析边界")
        XCTAssertEqual(reply.content, "完整回答")
        XCTAssertEqual(reply.modelMeta?.modelPreset, "DeepSeek V4.1 Pro")
        XCTAssertEqual(reply.modelMeta?.reasoningEffort, "high")
        XCTAssertFalse(reply.modelMeta?.fallback ?? true)

        // Codable round-trip on ChatMessage preserves modelMeta.
        let encoded = try JSONEncoder().encode(reply)
        let decoded = try JSONDecoder().decode(ChatMessage.self, from: encoded)
        XCTAssertEqual(decoded.modelMeta, reply.modelMeta)

        // Replay of persisted reasoning + message event with model_meta adopts both cleanly.
        let replayed = StreamProjection.replay([
            try json(#"{"event":"message","kind":"reasoning","turn_id":"t2","text":"深度推导步骤"}"#),
            try json("""
            {
              "event": "message",
              "turn_id": "t2",
              "text": "最终结论",
              "model_meta": {
                "model": "deepseek-flash",
                "provider": "deepseek",
                "model_preset": "DeepSeek V4.1 Flash",
                "reasoning_effort": "medium",
                "fallback": true
              }
            }
            """),
            try json(#"{"event":"turn_end","turn_id":"t2"}"#),
        ])
        XCTAssertEqual(replayed.count, 1)
        XCTAssertEqual(replayed[0].reasoning, "深度推导步骤")
        XCTAssertEqual(replayed[0].content, "最终结论")
        XCTAssertEqual(replayed[0].modelMeta?.badgeLabel, "DeepSeek V4.1 Flash")
        XCTAssertEqual(replayed[0].modelMeta?.fallback, true)
    }

    func testIsVisibleReplyIncludesStreamingAndCompletedReasoning() {
        // Pure streaming reasoning message (before answer delta starts) must be visible immediately.
        var streamingReasoning = ChatMessage(id: "r1", role: "assistant", content: "")
        streamingReasoning.isStreaming = true
        streamingReasoning.reasoning = "正在拆解需求与约束…"
        streamingReasoning.reasoningStreaming = true
        XCTAssertTrue(Presentation.isVisibleReply(streamingReasoning))
        XCTAssertTrue(Presentation.isVisible(streamingReasoning))
        XCTAssertFalse(Presentation.awaitingReply(messages: [ChatMessage(role: "user", content: "问"), streamingReasoning], streaming: true))

        // Completed reasoning-only message stays visible.
        var doneReasoning = streamingReasoning
        doneReasoning.isStreaming = false
        doneReasoning.reasoningStreaming = false
        XCTAssertTrue(Presentation.isVisibleReply(doneReasoning))

        // Whitespace-only reasoning with empty text remains hidden.
        var emptyReasoning = ChatMessage(id: "r2", role: "assistant", content: "   ")
        emptyReasoning.reasoning = "  \n\t "
        XCTAssertFalse(Presentation.isVisibleReply(emptyReasoning))

        // Trace or model activity narration stays hidden even if reasoning is set.
        var trace = streamingReasoning
        trace.kind = "trace"
        XCTAssertFalse(Presentation.isVisibleReply(trace))

        var narration = streamingReasoning
        narration.activityKind = "model"
        XCTAssertFalse(Presentation.isVisibleReply(narration))

        // Pending hourglass marker stays hidden.
        var pending = streamingReasoning
        pending.content = "⏳ 处理中"
        XCTAssertFalse(Presentation.isVisibleReply(pending))

        // Streaming preview helper truncates long reasoning to its readable tail.
        let longReasoning = String(repeating: "步骤一验证边界条件 ", count: 30)
        let preview = ReasoningDisclosureView.streamingPreview(longReasoning, maxChars: 60)
        XCTAssertTrue(preview.hasPrefix("…"))
        XCTAssertLessThanOrEqual(preview.count, 62)
    }

    func testChatSummaryAndContextInstructionsDecodingAndDocToggle() throws {
        let summaryData = Data("""
        {
          "key": "websocket:main-01",
          "title": "主要聊天",
          "preview": "你好",
          "model_preset": "DeepSeek V4.1 Pro",
          "reasoning_effort": "high",
          "system_instructions": "回答先给结论，附可执行命令。",
          "has_instructions": true,
          "pinned_knowledge_ids": ["kb_arch", "kb_api"]
        }
        """.utf8)
        let decoded = try JSONDecoder().decode(ChatSummary.self, from: summaryData)
        let fromJSON = ChatSummary(json: try JSONValue.parse(summaryData))
        XCTAssertEqual(decoded, fromJSON)
        XCTAssertEqual(decoded.systemInstructions, "回答先给结论，附可执行命令。")
        XCTAssertEqual(decoded.hasInstructions, true)
        XCTAssertTrue(decoded.hasCustomInstructions)
        XCTAssertEqual(decoded.resolvedPinnedKnowledgeIds, ["kb_arch", "kb_api"])
        XCTAssertTrue(decoded.hasInstructionsOrPinnedKnowledge)

        let roundTripped = try JSONDecoder().decode(ChatSummary.self, from: JSONEncoder().encode(decoded))
        XCTAssertEqual(roundTripped, decoded)

        // ChatContextStatus with Wave 7 fields decodes identically via Codable and JSONValue.
        let contextData = Data("""
        {
          "chat_id": "main-01",
          "estimated_tokens": 18000,
          "context_window": 128000,
          "usage_ratio": 0.14,
          "system_instructions": "精简回答",
          "pinned_knowledge": [
            {"id": "kb_arch", "title": "架构说明", "collection": "工程", "chars": 2400}
          ]
        }
        """.utf8)
        let ctxDecoded = try JSONDecoder().decode(ChatContextStatus.self, from: contextData)
        let ctxFromJSON = ChatContextStatus(json: try JSONValue.parse(contextData))
        XCTAssertEqual(ctxDecoded, ctxFromJSON)
        XCTAssertEqual(ctxDecoded.systemInstructions, "精简回答")
        XCTAssertEqual(ctxDecoded.pinnedKnowledge?.count, 1)
        XCTAssertEqual(ctxDecoded.pinnedKnowledge?.first?.title, "架构说明")

        // ChatInstructionsSheet pinned doc toggle enforces dedup and max-5 cap.
        var selected: [String] = []
        for idx in 1...6 {
            selected = ChatInstructionsSheet.togglePinnedDocID("doc-\(idx)", in: selected)
        }
        XCTAssertEqual(selected, ["doc-1", "doc-2", "doc-3", "doc-4", "doc-5"])
        selected = ChatInstructionsSheet.togglePinnedDocID("doc-3", in: selected)
        XCTAssertEqual(selected, ["doc-1", "doc-2", "doc-4", "doc-5"])
        selected = ChatInstructionsSheet.togglePinnedDocID("doc-6", in: selected)
        XCTAssertEqual(selected, ["doc-1", "doc-2", "doc-4", "doc-5", "doc-6"])
    }

    func testBookmarkTagParsingAndLocalFiltering() {
        let tags = BookmarksSheet.parseTags(" #架构, 性能，SQLite  #架构 ; 并发、测试 ")
        XCTAssertEqual(tags, ["架构", "性能", "SQLite", "并发", "测试"])
        XCTAssertEqual(BookmarksSheet.parseTags("  ### ,  "), [])

        let items = [
            BookmarkItem(id: "b1", chatId: "c1", chatTitle: "主要聊天", turnId: "t1", text: "WAL 模式优化", note: "核心配置", tags: ["SQLite", "性能"]),
            BookmarkItem(id: "b2", chatId: "c1", chatTitle: "出行计划", turnId: "t2", text: "西湖早班高铁", note: "周六出发", tags: ["出行"]),
        ]
        let payload = BookmarksPayload(bookmarks: items, tags: ["SQLite", "性能", "出行"], count: 2)

        let byTag = BookmarksSheet.filteredPayload(payload, query: "", tag: "出行")
        XCTAssertEqual(byTag.bookmarks.map(\.id), ["b2"])
        XCTAssertEqual(byTag.tags, ["SQLite", "性能", "出行"])

        let byQuery = BookmarksSheet.filteredPayload(payload, query: "核心配置", tag: "")
        XCTAssertEqual(byQuery.bookmarks.map(\.id), ["b1"])
    }

    @MainActor
    func testStoreClearChatHistoryCacheAndInstantMainChatDraft() throws {
        let store = CompanionStore()
        store.serverAddress = "http://127.0.0.1:18799"
        store.companionState = .object(["chat_id": .string("main-chat")])
        store.currentChatID = "side-chat"

        // Populate stale projection whose closedTurnIDs contains "turn-1".
        var stale = StreamProjection()
        stale.apply(try json(#"{"event":"user_message","chat_id":"main-chat","turn_id":"turn-1","text":"你好"}"#))
        stale.apply(try json(#"{"event":"delta","chat_id":"main-chat","turn_id":"turn-1","text":"旧回复"}"#))
        stale.apply(try json(#"{"event":"turn_end","chat_id":"main-chat","turn_id":"turn-1"}"#))
        store.projections["main-chat"] = stale
        store.savedEvents["main-chat"] = [try json(#"{"event":"turn_end","turn_id":"turn-1"}"#)]
        store.historyEvents["main-chat"] = store.savedEvents["main-chat"]
        store.followupsCache["main-chat|turn-1"] = ["继续"]

        // Clearing cache removes stale projection & closedTurnIDs so same-turn regenerate never aliases.
        store.clearChatHistoryCache(for: "main-chat")
        XCTAssertNil(store.savedEvents["main-chat"])
        XCTAssertNil(store.historyEvents["main-chat"])
        XCTAssertNil(store.projections["main-chat"])
        XCTAssertNil(store.cachedFollowups(chatId: "main-chat", turnId: "turn-1"))

        var fresh = store.projections["main-chat"] ?? StreamProjection()
        fresh.apply(try json(#"{"event":"delta","chat_id":"main-chat","turn_id":"turn-1","text":"新回复"}"#))
        XCTAssertEqual(fresh.messages.count, 1)
        XCTAssertEqual(fresh.messages[0].turnId, "turn-1")

        // Instant main-chat draft switches synchronously from side chat to main chat without awaiting network.
        let prevRev = store.draftRevision
        store.openMainChatDraft("修改定时任务「早报」：")
        XCTAssertEqual(store.currentChatID, "main-chat")
        XCTAssertEqual(store.suggestedDraft, "修改定时任务「早报」：")
        XCTAssertEqual(store.draftRevision, prevRev + 1)
        XCTAssertEqual(
            ChatDraftPersistence.load(server: store.serverAddress, chatID: "main-chat").text,
            "修改定时任务「早报」："
        )
        ChatDraftPersistence.clear(server: store.serverAddress, chatID: "main-chat")
    }
}
