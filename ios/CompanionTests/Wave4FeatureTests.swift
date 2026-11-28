import Foundation
import XCTest
@testable import Companion

final class Wave4FeatureTests: XCTestCase {
    private func fixtureData(_ name: String) throws -> Data {
        let bundle = Bundle(for: Wave4FeatureTests.self)
        let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")
            ?? bundle.url(forResource: name, withExtension: "json")
        return try Data(contentsOf: XCTUnwrap(url, "Missing fixture \(name)"))
    }

    func testKnowledgeDocumentURLOriginAndSourceRefDecoding() throws {
        let urlDocData = Data("""
        {
          "id": "kb_url_01",
          "title": "Swift Concurrency 指南",
          "filename": "swift-concurrency.md",
          "collection": "技术文档",
          "mime": "text/markdown",
          "size_bytes": 16384,
          "char_count": 6200,
          "chunk_count": 8,
          "origin": "url",
          "source_ref": "https://docs.swift.org/swift-book/documentation/the-swift-programming-language/concurrency/",
          "created_at": 1793400000.0,
          "updated_at": 1793400120.0
        }
        """.utf8)
        let decoded = try JSONDecoder().decode(KnowledgeDocument.self, from: urlDocData)
        XCTAssertEqual(decoded.id, "kb_url_01")
        XCTAssertEqual(decoded.origin, "url")
        XCTAssertEqual(decoded.originLabel, "网页抓取")
        XCTAssertTrue(decoded.isWebOrigin)
        XCTAssertEqual(decoded.sourceURL?.host, "docs.swift.org")

        // Round-trip Codable must preserve sourceRef.
        let roundTripped = try JSONDecoder().decode(KnowledgeDocument.self, from: JSONEncoder().encode(decoded))
        XCTAssertEqual(roundTripped, decoded)

        // Unsafe schemes must never become a clickable sourceURL.
        let unsafeDoc = KnowledgeDocument(
            id: "kb_bad",
            title: "Unsafe",
            filename: "x.txt",
            origin: "upload",
            sourceRef: "javascript:alert(1)"
        )
        XCTAssertNil(unsafeDoc.sourceURL)
        XCTAssertFalse(unsafeDoc.isWebOrigin)

        // Existing tabs-knowledge.json fixture without source_ref must decode cleanly.
        let legacyPayload = try JSONDecoder().decode(KnowledgePayload.self, from: fixtureData("tabs-knowledge"))
        XCTAssertEqual(legacyPayload.documents.count, 2)
        XCTAssertTrue(legacyPayload.documents.allSatisfy { $0.sourceRef.isEmpty && $0.sourceURL == nil })
    }

    func testCreationVersionsListReadRestoreDecodingAndFormats() throws {
        let listJSON = Data("""
        {
          "id": "文档/架构方案.md",
          "title": "架构方案",
          "updated_at": "2026-11-28T12:00:00+08:00",
          "current_content": "# 架构方案 v3\\n最新内容",
          "versions": [
            {
              "version_id": "a1b2c3d4e5f6.md",
              "saved_at": "2026-11-28T11:30:00+08:00",
              "size": 1280,
              "title": "架构方案 v2"
            },
            {
              "version_id": "112233445566.md",
              "saved_at": "2026-11-28T10:00:00+08:00",
              "size": 940,
              "title": "架构方案 v1"
            }
          ]
        }
        """.utf8)
        let versionsPayload = try JSONDecoder().decode(CreationVersionsPayload.self, from: listJSON)
        XCTAssertEqual(versionsPayload.id, "文档/架构方案.md")
        XCTAssertEqual(versionsPayload.title, "架构方案")
        XCTAssertEqual(versionsPayload.versions.count, 2)
        XCTAssertEqual(versionsPayload.versions[0].versionId, "a1b2c3d4e5f6.md")
        XCTAssertEqual(versionsPayload.versions[0].size, 1280)

        let readJSON = Data("""
        {
          "id": "文档/架构方案.md",
          "version_id": "a1b2c3d4e5f6.md",
          "saved_at": "2026-11-28T11:30:00+08:00",
          "title": "架构方案 v2",
          "content": "# 架构方案 v2\\n旧版内容",
          "current_content": "# 架构方案 v3\\n最新内容"
        }
        """.utf8)
        let detail = try JSONDecoder().decode(CreationVersionDetail.self, from: readJSON)
        XCTAssertEqual(detail.versionId, "a1b2c3d4e5f6.md")
        XCTAssertEqual(detail.content, "# 架构方案 v2\n旧版内容")
        XCTAssertEqual(detail.currentContent, "# 架构方案 v3\n最新内容")

        let restoreJSON = Data("""
        {
          "restored_id": "文档/架构方案.md",
          "content": "# 架构方案 v2\\n旧版内容",
          "versions": [
            {
              "version_id": "ff00aa11bb22.md",
              "saved_at": "2026-11-28T12:05:00+08:00",
              "size": 1320,
              "title": "架构方案"
            }
          ]
        }
        """.utf8)
        let restored = try JSONDecoder().decode(CreationRestoreResult.self, from: restoreJSON)
        XCTAssertEqual(restored.restoredId, "文档/架构方案.md")
        XCTAssertEqual(restored.content, "# 架构方案 v2\n旧版内容")
        XCTAssertEqual(restored.versions.count, 1)

        // Canvas format resolution matches backend `_ARTIFACT_FORMATS` and falls back to txt.
        XCTAssertEqual(ArtifactPreviewItem.canvasLanguage(name: "chart.svg"), "svg")
        XCTAssertEqual(ArtifactPreviewItem.canvasLanguage(name: "page.html"), "html")
        XCTAssertEqual(ArtifactPreviewItem.canvasLanguage(name: "notes.md"), "md")
        XCTAssertEqual(ArtifactPreviewItem.canvasLanguage(name: "script.py"), "py")

        let pyArtifact = ArtifactPreviewItem(title: "script", language: "py", code: "print(1)", creationID: "文档/script.py")
        XCTAssertTrue(pyArtifact.isPlainCode)
        XCTAssertEqual(pyArtifact.creationFormat, "py")
        XCTAssertEqual(pyArtifact.creationID, "文档/script.py")

        let swiftArtifact = ArtifactPreviewItem(title: "View", language: "swift", code: "struct A {}")
        XCTAssertTrue(swiftArtifact.isPlainCode)
        XCTAssertEqual(swiftArtifact.creationFormat, "txt")
    }

    func testCreationTextDiffComputesAddedRemovedUnchangedAndTruncation() {
        let identical = CreationTextDiff.compute(from: "a\nb", to: "a\r\nb")
        XCTAssertFalse(identical.hasChanges)
        XCTAssertEqual(identical.addedCount, 0)
        XCTAssertEqual(identical.removedCount, 0)
        XCTAssertEqual(identical.lines.count, 2)

        let diff = CreationTextDiff.compute(from: "line1\nold2\nline3", to: "line1\nnew2\nline3\nadded4")
        XCTAssertTrue(diff.hasChanges)
        XCTAssertFalse(diff.truncated)
        XCTAssertEqual(diff.removedCount, 1)
        XCTAssertEqual(diff.addedCount, 2)
        XCTAssertEqual(diff.lines.map(\.kind), [.unchanged, .removed, .added, .unchanged, .added])
        XCTAssertEqual(diff.lines[1].text, "old2")
        XCTAssertEqual(diff.lines[2].text, "new2")
        XCTAssertEqual(diff.lines[4].text, "added4")

        let huge = CreationTextDiff.compute(from: "a\nb\nc", to: "d\ne\nf", maxTotalLines: 4)
        XCTAssertTrue(huge.truncated)
        XCTAssertTrue(huge.hasChanges)
    }

    @MainActor
    func testBookmarksDecodingStoreLookupAndComposeDraftRevision() throws {
        let payloadData = Data("""
        {
          "bookmarks": [
            {
              "id": "bm_001",
              "chat_id": "main-01",
              "key": "websocket:main-01",
              "chat_title": "主要聊天",
              "turn_id": "turn-42",
              "role": "assistant",
              "text": "建议使用 SQLite WAL 模式并加 busy_timeout=5000。",
              "speaker": "小橘",
              "note": "数据库调优重点",
              "tags": ["SQLite", "性能"],
              "message_at_ms": 1793400000000,
              "created_at_ms": 1793400010000,
              "updated_at_ms": 1793400020000,
              "chat_exists": true
            },
            {
              "id": "bm_002",
              "chat_id": "deleted-side",
              "key": "websocket:deleted-side",
              "chat_title": "已删旁聊",
              "turn_id": "turn-99",
              "role": "user",
              "text": "帮我总结这段日志",
              "speaker": "我",
              "note": "",
              "tags": [],
              "message_at_ms": 1793390000000,
              "created_at_ms": 1793390010000,
              "updated_at_ms": 1793390010000,
              "chat_exists": false
            }
          ],
          "tags": ["SQLite", "性能"],
          "count": 2
        }
        """.utf8)
        let decoded = try JSONDecoder().decode(BookmarksPayload.self, from: payloadData)
        XCTAssertEqual(decoded.count, 2)
        XCTAssertEqual(decoded.tags, ["SQLite", "性能"])
        XCTAssertEqual(decoded.bookmarks[0].id, "bm_001")
        XCTAssertTrue(decoded.bookmarks[0].chatExists)
        XCTAssertFalse(decoded.bookmarks[0].isUser)
        XCTAssertEqual(decoded.bookmarks[0].note, "数据库调优重点")
        XCTAssertEqual(decoded.bookmarks[1].chatExists, false)
        XCTAssertTrue(decoded.bookmarks[1].isUser)

        let store = CompanionStore()
        store.applyBookmarksPayload(decoded)
        XCTAssertTrue(store.isBookmarked(chatID: "main-01", turnID: "turn-42", role: "assistant"))
        XCTAssertFalse(store.isBookmarked(chatID: "main-01", turnID: "turn-42", role: "user"))
        XCTAssertTrue(store.isBookmarked(chatID: "deleted-side", turnID: "turn-99", role: "user"))

        let quote = BookmarksSheet.formatBookmarkQuote(decoded.bookmarks[0], companionName: "小橘")
        XCTAssertTrue(quote.contains("主要聊天"))
        XCTAssertTrue(quote.contains("SQLite WAL"))

        // Repeated identical composeDraft calls must bump draftRevision so Skill "用一次" always navigates.
        let initialRev = store.draftRevision
        store.composeDraft("用「weather」技能：")
        XCTAssertEqual(store.draftRevision, initialRev + 1)
        store.composeDraft("用「weather」技能：")
        XCTAssertEqual(store.draftRevision, initialRev + 2)
    }

    func testSkillsSearchFilterAndNewSkillTemplate() throws {
        let rows: [JSONValue] = [
            .object(["name": .string("weather-check"), "description": .string("查询城市未来七天天气")]),
            .object(["name": .string("git_review"), "description": .string("Review pull requests cleanly")]),
        ]
        XCTAssertEqual(SkillsSettingsPage.filterSkills(rows, query: "").count, 2)
        XCTAssertEqual(SkillsSettingsPage.filterSkills(rows, query: "weather").count, 1)
        XCTAssertEqual(SkillsSettingsPage.filterSkills(rows, query: "git review").count, 1)
        XCTAssertEqual(SkillsSettingsPage.filterSkills(rows, query: "天气").count, 1)
        XCTAssertEqual(SkillsSettingsPage.filterSkills(rows, query: "notfound").count, 0)

        let template = SkillDetailSettingsPage.newSkillTemplate
        XCTAssertTrue(template.hasPrefix("---\n"))
        XCTAssertTrue(template.contains("name:"))
        XCTAssertTrue(template.contains("description:"))
        XCTAssertTrue(template.contains("## 做什么"))
        XCTAssertTrue(template.contains("## 步骤"))
    }

    func testGoalRemoveStepChangesBuildsOneBasedIndexAndRejectsInvalid() {
        XCTAssertNil(GoalsScreen.removeStepChanges(stepIndex: 0))
        XCTAssertNil(GoalsScreen.removeStepChanges(stepIndex: -2))
        XCTAssertEqual(
            GoalsScreen.removeStepChanges(stepIndex: 2),
            ["remove_step": .number(2)]
        )
    }
}
