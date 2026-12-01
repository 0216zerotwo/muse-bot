import Foundation
import XCTest
@testable import Companion

final class Wave8FeatureTests: XCTestCase {
    private func json(_ source: String) throws -> JSONValue {
        try JSONValue.parse(Data(source.utf8))
    }

    // MARK: - 旁聊文件夹

    func testFolderDecodingKeepsOrderDropsInvalidAndDuplicates() throws {
        let payload = try json("""
        {"sessions": [], "folders": [
          {"id": "f-b", "name": "工作", "color": "#4F8CFF", "order": 1},
          {"id": "f-a", "name": "生活", "color": "#34C759", "order": 0},
          {"id": "f-a", "name": "重复", "color": "", "order": 5},
          {"id": "", "name": "无 id", "order": 2},
          {"id": "f-c", "name": "未排序", "color": "red"}
        ]}
        """)
        let folders = ChatFolder.parseList(payload["folders"])
        XCTAssertEqual(folders.map(\.id), ["f-a", "f-c", "f-b"])
        XCTAssertEqual(folders.first?.name, "生活")
        XCTAssertEqual(folders.last?.order, 1)
        XCTAssertEqual(try XCTUnwrap(folders[2].rgbComponents)[2], 1.0, accuracy: 0.001)
        XCTAssertNil(folders[1].rgbComponents, "named colours fall back to the app accent")
    }

    func testFolderNameCleaningAndBulkOpWireValues() {
        XCTAssertNil(ChatFolder.cleanName("   \n"))
        XCTAssertEqual(ChatFolder.cleanName("  项目 A "), "项目 A")
        XCTAssertEqual(ChatFolder.cleanName(String(repeating: "长", count: 40))?.count, ChatFolder.maxNameLength)
        XCTAssertEqual(ChatBulkOp.allCases.map(\.rawValue), ["archive", "unarchive", "pin", "unpin", "delete"])
    }

    func testSessionsCarryFolderIdIntoSummaryAndSideChat() throws {
        let row = try json(#"{"key": "websocket:abc", "title": "周报", "preview": "hi", "folder_id": "f-a"}"#)
        let summary = ChatSummary(json: row)
        XCTAssertEqual(summary.folderId, "f-a")
        XCTAssertNil(ChatSummary(json: try json(#"{"key": "websocket:x", "folder_id": "  "}"#)).folderId)

        let decoded = try JSONDecoder().decode(ChatSummary.self, from: Data(#"{"key": "websocket:abc", "folder_id": "f-a"}"#.utf8))
        XCTAssertEqual(decoded.folderId, "f-a")

        let chat = try JSONDecoder().decode(SideChat.self, from: Data(#"{"id": "abc", "title": "周报", "preview": "", "folder_id": "f-a"}"#.utf8))
        XCTAssertEqual(chat.folderID, "f-a")
    }

    func testSideChatGroupsPlacesChatsAndHonoursArchivedInPrunableCount() {
        let folders = [ChatFolder(id: "f1", name: "工作", order: 0), ChatFolder(id: "f2", name: "空文件夹", order: 1)]
        let chats = [
            SideChat(id: "a", title: "置顶", preview: "x", pinned: true),
            SideChat(id: "b", title: "组内普通", preview: "x", folderID: "f1"),
            SideChat(id: "c", title: "组内置顶", preview: "x", pinned: true, folderID: "f1"),
            SideChat(id: "d", title: "未知文件夹", preview: "x", folderID: "gone"),
            SideChat(id: "e", title: "已归档", preview: "", archived: true, folderID: "f1"),
            SideChat(id: "f", title: "空旁聊", preview: ""),
            SideChat(id: "g", title: "置顶空旁聊", preview: "", pinned: true),
        ]
        let groups = SideChatGroups.make(chats: chats, folders: folders, query: "")
        XCTAssertEqual(groups.pinned.map(\.id), ["a", "g"])
        XCTAssertEqual(groups.folders.map(\.id), ["f1", "f2"])
        XCTAssertEqual(groups.folders[0].chats.map(\.id), ["c", "b"], "pinned chats lead inside a folder")
        XCTAssertTrue(groups.folders[1].chats.isEmpty)
        XCTAssertEqual(groups.ungrouped.map(\.id), ["d", "f"], "an unknown folder id means 未分组")
        XCTAssertEqual(groups.archived.map(\.id), ["e"])
        XCTAssertEqual(groups.activeCount, 6)

        // Only the unpinned, unarchived empty chat is prunable (the archived empty one is kept by the server).
        XCTAssertEqual(SideChatGroups.emptyPrunableCount(in: chats), 1)

        let searched = SideChatGroups.make(chats: chats, folders: folders, query: "组内")
        XCTAssertEqual(searched.folders.map(\.id), ["f1"], "folders without a match are hidden while searching")
        XCTAssertTrue(searched.pinned.isEmpty)
    }

    func testBulkTargetsExcludeMainChatBlankAndDuplicates() {
        let targets = CompanionStore.sideChatTargets(["a", " b ", "a", "", "main"], mainChatID: "main")
        XCTAssertEqual(targets, ["a", "b"])
    }

    // MARK: - 会话导出

    func testExportFormatsResolveAndNameFiles() {
        XCTAssertEqual(ChatExportFormat.allCases.map(\.rawValue), ["md", "html", "json"])
        XCTAssertEqual(ChatExportFormat.resolve(" HTML "), .html)
        XCTAssertEqual(ChatExportFormat.resolve("Json"), .json)
        XCTAssertNil(ChatExportFormat.resolve("pdf"))
        XCTAssertEqual(ChatExportFiles.fileName(title: "报告:一", format: .html), "报告_一.html")
        XCTAssertEqual(ChatExportFiles.fileName(title: "x", format: .md), "x.md")
    }

    func testExportFileIsWrittenInOwnFolderAndCleanedUp() throws {
        for format in ChatExportFormat.allCases {
            let url = try ChatExportFiles.write("内容 <b>\(format.rawValue)</b>", title: "测试导出", format: format)
            XCTAssertEqual(url.pathExtension, format.fileExtension)
            XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "内容 <b>\(format.rawValue)</b>")
            let folder = url.deletingLastPathComponent()
            XCTAssertEqual(folder.deletingLastPathComponent().lastPathComponent, ChatExportFiles.folderName)
            ChatExportFiles.cleanup(url)
            XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        }
    }

    // MARK: - HH:MM 校验

    func testClockTimeNormalizesAndRejects() {
        XCTAssertEqual(ClockTime.normalized("08:30"), "08:30")
        XCTAssertEqual(ClockTime.normalized(" 8:5 "), "08:05")
        XCTAssertEqual(ClockTime.normalized("23：59"), "23:59")
        XCTAssertEqual(ClockTime.normalized("00:00"), "00:00")
        for bad in ["", "24:00", "12:60", "8", "8:30:15", "ab:cd", "123:00", "-1:00", "12:5x", ":30"] {
            XCTAssertNil(ClockTime.normalized(bad), bad)
            XCTAssertFalse(ClockTime.isValid(bad), bad)
        }
    }

    func testCheckinCadenceNormalization() {
        XCTAssertEqual(ClockTime.normalizedCadence(""), "")
        XCTAssertEqual(ClockTime.normalizedCadence("daily 9:00"), "daily 09:00")
        XCTAssertEqual(ClockTime.normalizedCadence("weekly mon 7:5"), "weekly mon 07:05")
        XCTAssertEqual(ClockTime.normalizedCadence("monthly 1 21:30"), "monthly 1 21:30")
        XCTAssertNil(ClockTime.normalizedCadence("daily 25:00"))
        XCTAssertNil(ClockTime.normalizedCadence("weekly mon 9:61"))
        XCTAssertEqual(ClockTime.normalizedCadence("daily"), "daily", "a cadence without a time is left to the server default")
    }

    // MARK: - 知识库编辑

    func testKnowledgeReadDecodesContentAndEditableFromEitherShape() throws {
        let nested = KnowledgeDocumentDetail(json: try json("""
        {"document": {"id": "d1", "title": "笔记", "filename": "note.md", "collection": "默认",
                      "content": "# 笔记\\n正文", "editable": true}, "chunks": []}
        """))
        XCTAssertEqual(nested.content, "# 笔记\n正文")
        XCTAssertTrue(nested.editable)

        let topLevel = KnowledgeDocumentDetail(json: try json("""
        {"document": {"id": "d2", "title": "表", "filename": "a.pdf"}, "content": "x", "editable": false, "chunks": []}
        """))
        XCTAssertEqual(topLevel.content, "x")
        XCTAssertFalse(topLevel.editable)

        let legacy = KnowledgeDocumentDetail(json: try json(#"{"document": {"id": "d3", "title": "旧"}, "chunks": []}"#))
        XCTAssertNil(legacy.content)
        XCTAssertFalse(legacy.editable, "no content means no online editing")
        XCTAssertFalse(KnowledgeDocumentDetail(document: legacy.document, content: nil, editable: true).editable)
    }

    func testKnowledgeUpdatePayloads() {
        let rename = CompanionStore.knowledgeUpdatePayload(id: "d1", content: nil, title: " 新标题 ", collection: "")
        XCTAssertEqual(rename["action"]?.stringValue, "update")
        XCTAssertEqual(rename["title"]?.stringValue, "新标题")
        XCTAssertNil(rename["collection"])
        XCTAssertNil(rename["content"])

        let body = CompanionStore.knowledgeUpdatePayload(id: "d1", content: "# 正文\n", title: nil, collection: "工作")
        XCTAssertEqual(body["action"]?.stringValue, "update_content")
        XCTAssertEqual(body["content"]?.stringValue, "# 正文\n")
        XCTAssertEqual(body["collection"]?.stringValue, "工作")
        XCTAssertNil(body["title"])
    }

    func testKnowledgeEditDraftDirtyAndValidity() {
        let doc = KnowledgeDocument(id: "d1", title: "笔记", filename: "note.md", collection: "默认")
        var draft = KnowledgeEditDraft(document: doc, content: "原文")
        XCTAssertFalse(draft.isDirty)
        XCTAssertFalse(draft.canSave)

        draft.content = "原文 + 修改"
        XCTAssertTrue(draft.contentChanged)
        XCTAssertTrue(draft.canSave)

        draft.content = "  \n"
        XCTAssertFalse(draft.isValid, "an emptied body cannot be saved")
        XCTAssertEqual(draft.validationMessage, "正文不能为空")

        draft.content = "原文"
        draft.title = "  "
        XCTAssertFalse(draft.canSave)
        XCTAssertEqual(draft.validationMessage, "标题不能为空")

        draft.title = " 新标题 "
        draft.collection = "工作"
        XCTAssertTrue(draft.titleChanged)
        XCTAssertTrue(draft.collectionChanged)
        XCTAssertFalse(draft.contentChanged)
        XCTAssertTrue(draft.canSave)
        XCTAssertEqual(draft.cleanTitle, "新标题")

        // A document whose body cannot be edited online still allows renaming and regrouping.
        var pdf = KnowledgeEditDraft(document: doc, content: nil)
        pdf.collection = "归档"
        XCTAssertFalse(pdf.contentChanged)
        XCTAssertTrue(pdf.canSave)
    }

    // MARK: - 朗读倍速 / 代码块

    func testSpeechRateStepsCycleAndMapToPlayers() {
        XCTAssertEqual(SpeechRate.allCases.map(\.label), ["1.0x", "1.25x", "1.5x"])
        XCTAssertEqual(SpeechRate.normal.next, .fast)
        XCTAssertEqual(SpeechRate.fast.next, .faster)
        XCTAssertEqual(SpeechRate.faster.next, .normal)
        XCTAssertEqual(SpeechRate.fast.playerRate, 1.25, accuracy: 0.0001)
        XCTAssertEqual(SpeechRate.normal.utteranceRate, 0.5, accuracy: 0.0001)
        XCTAssertLessThan(SpeechRate.fast.utteranceRate, SpeechRate.faster.utteranceRate)
        XCTAssertLessThanOrEqual(SpeechRate.faster.utteranceRate, 1.0)
        XCTAssertEqual(SpeechRate.stored(0), .normal, "unset defaults to 1.0x")
        XCTAssertEqual(SpeechRate.stored(1.5), .faster)
        XCTAssertEqual(SpeechRate.stored(1.3), .fast)
        XCTAssertEqual(SpeechRate.stored(9), .faster)
    }

    func testCodeBlockKeyIsStableAndContentSensitive() {
        let first = ArtifactPreviewItem.blockKey(language: "HTML", code: "<p>a</p>")
        XCTAssertEqual(first, ArtifactPreviewItem.blockKey(language: "html", code: "<p>a</p>"))
        XCTAssertNotEqual(first, ArtifactPreviewItem.blockKey(language: "html", code: "<p>b</p>"))
        let record = ArtifactSaveRecord(creationID: "c1", content: "<p>a</p>")
        XCTAssertEqual(record.creationID, "c1")
    }
}
