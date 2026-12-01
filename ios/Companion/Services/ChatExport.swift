import Foundation

/// Writes an exported chat into its own temporary folder (`CompanionExport/<uuid>/<name>.<ext>`).
enum ChatExportFiles {
    nonisolated static let folderName = "CompanionExport"

    nonisolated static func write(_ text: String, title: String, format: ChatExportFormat) throws -> URL {
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent(folderName, isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let fileURL = folder.appendingPathComponent(fileName(title: title, format: format))
        try Data(text.utf8).write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        return fileURL
    }

    nonisolated static func fileName(title: String, format: ChatExportFormat) -> String {
        FileKinds.safeName(title) + "." + format.fileExtension
    }

    /// Removes the per-export folder of a file made by `write`; anything else is left alone.
    nonisolated static func cleanup(_ file: URL) {
        let folder = file.deletingLastPathComponent()
        guard folder.deletingLastPathComponent().lastPathComponent == folderName else { return }
        try? FileManager.default.removeItem(at: folder)
    }
}

@MainActor
extension CompanionStore {
    /// `GET /api/sessions/websocket:<id>/export?format=…` as text (Markdown, standalone HTML or JSON).
    func exportChatText(chatId: String, format: ChatExportFormat) async throws -> String {
        guard let api, !api.apiToken.isEmpty else { throw ServiceError.message("连接后再试一次") }
        guard !chatId.isEmpty else { throw ServiceError.message("找不到这个对话") }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encodedKey = ("websocket:" + chatId).addingPercentEncoding(withAllowedCharacters: allowed) ?? chatId
        return try await api.getText(
            "/api/sessions/\(encodedKey)/export",
            query: [URLQueryItem(name: "format", value: format.rawValue)]
        )
    }

    /// The name a chat is exported under.
    func exportTitle(for chatId: String) -> String {
        if chatId == mainChatID { return "\(companionName)-对话记录" }
        let title = sessionSummaries[chatId]?.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return title.isEmpty ? "旁聊记录" : title
    }

    /// Exports a chat as `format` (`"md"`, `"html"` or `"json"`) into a protected temporary file for the share sheet.
    func exportChat(id: String, format: String = "md") async throws -> URL {
        guard let kind = ChatExportFormat.resolve(format) else {
            throw ServiceError.message("不支持的导出格式：\(format)")
        }
        let text = try await exportChatText(chatId: id, format: kind)
        return try ChatExportFiles.write(text, title: exportTitle(for: id), format: kind)
    }
}
