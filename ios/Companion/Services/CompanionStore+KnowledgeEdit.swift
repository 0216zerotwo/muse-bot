import Foundation

/// 知识库文档重命名 / 改分组 / 在线编辑正文 (`companion.knowledge.change` `update` / `update_content`).
@MainActor
extension CompanionStore {
    /// `update` → `{id, title?, collection?}`; `update_content` → `{id, content, title?, collection?}`.
    /// Blank title / collection are left out so the server keeps the current value.
    nonisolated static func knowledgeUpdatePayload(id: String, content: String?, title: String?, collection: String?) -> [String: JSONValue] {
        var payload: [String: JSONValue] = [
            "action": .string(content == nil ? "update" : "update_content"),
            "id": .string(id),
        ]
        if let content { payload["content"] = .string(content) }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            payload["title"] = .string(title)
        }
        if let collection = collection?.trimmingCharacters(in: .whitespacesAndNewlines), !collection.isEmpty {
            payload["collection"] = .string(collection)
        }
        return payload
    }

    /// Renames a document and/or moves it to another collection. Returns the updated document when the reply has it.
    @discardableResult
    func updateKnowledgeDocument(id: String, title: String?, collection: String?) async throws -> KnowledgeDocument? {
        guard !id.isEmpty else { throw ServiceError.message("找不到这篇文档") }
        let raw = try await changeResource(
            "companion.knowledge.change",
            payload: Self.knowledgeUpdatePayload(id: id, content: nil, title: title, collection: collection)
        )
        if case .object = raw["document"] { return KnowledgeDocument(json: raw["document"]) }
        return nil
    }

    /// Saves an edited body (the server re-chunks and re-indexes it). Returns the updated document when the reply has it.
    @discardableResult
    func updateKnowledgeContent(id: String, content: String, title: String?, collection: String?) async throws -> KnowledgeDocument? {
        guard !id.isEmpty else { throw ServiceError.message("找不到这篇文档") }
        let raw = try await changeResource(
            "companion.knowledge.change",
            payload: Self.knowledgeUpdatePayload(id: id, content: content, title: title, collection: collection)
        )
        if case .object = raw["document"] { return KnowledgeDocument(json: raw["document"]) }
        return nil
    }
}
