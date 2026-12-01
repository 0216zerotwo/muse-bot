import Foundation

/// 旁聊文件夹 (`GET /api/sessions` → `folders: [{id, name, color, order}]`).
struct ChatFolder: Identifiable, Codable, Equatable, Sendable {
    var id: String
    var name: String
    var color: String
    var order: Int

    nonisolated static let maxNameLength = 24

    init(id: String, name: String, color: String = "", order: Int = 0) {
        self.id = id
        self.name = name
        self.color = color
        self.order = order
    }

    init(json: JSONValue) {
        self.init(
            id: json["id"].nonemptyString ?? "",
            name: json["name"].nonemptyString ?? "未命名文件夹",
            color: json["color"].stringValue,
            order: json["order"].intValue ?? 0
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }

    /// Valid folders only, ordered by `order` then name (stable for equal orders).
    nonisolated static func parseList(_ raw: JSONValue) -> [ChatFolder] {
        var seen = Set<String>()
        let folders = raw.records.map(ChatFolder.init(json:)).filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
        return folders.enumerated().sorted { lhs, rhs in
            if lhs.element.order != rhs.element.order { return lhs.element.order < rhs.element.order }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    /// A user-typed folder name, trimmed and clamped; nil when empty.
    nonisolated static func cleanName(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return String(trimmed.prefix(maxNameLength))
    }

    /// `#RRGGBB` / `RRGGBB` as 0...1 red, green, blue components; nil for anything else (named colours, junk).
    var rgbComponents: [Double]? {
        var hex = color.trimmingCharacters(in: .whitespacesAndNewlines)
        if hex.hasPrefix("#") { hex.removeFirst() }
        guard hex.count == 6, let value = UInt32(hex, radix: 16) else { return nil }
        return [
            Double((value >> 16) & 0xFF) / 255,
            Double((value >> 8) & 0xFF) / 255,
            Double(value & 0xFF) / 255,
        ]
    }
}

/// Batch operations of `companion.chats.change` `{action: "bulk", ids, op}`.
enum ChatBulkOp: String, CaseIterable, Sendable {
    case archive, unarchive, pin, unpin, delete
}

/// 导出会话 (`GET /api/sessions/{key}/export?format=md|json|html`).
enum ChatExportFormat: String, CaseIterable, Identifiable, Sendable {
    case md, html, json

    var id: String { rawValue }

    var fileExtension: String { rawValue }

    var menuTitle: String {
        switch self {
        case .md: return "导出 Markdown 文档"
        case .html: return "导出离线网页 HTML"
        case .json: return "导出 JSON 数据"
        }
    }

    var icon: String {
        switch self {
        case .md: return "doc.plaintext"
        case .html: return "safari"
        case .json: return "curlybraces"
        }
    }

    /// Case-insensitive lookup of the wire `format` value (`"MD"`, `" html "`); nil when unsupported.
    nonisolated static func resolve(_ raw: String) -> ChatExportFormat? {
        ChatExportFormat(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }
}
