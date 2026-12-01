import Foundation

/// 旁聊文件夹与批量管理 (`companion.chats.change` `folder_create` / `folder_rename` / `folder_delete` / `move` / `bulk`).
@MainActor
extension CompanionStore {
    /// Applies a mutation reply (`{sessions, folders, …}`); falls back to a fresh `GET /api/sessions`
    /// when the reply carries no complete listing.
    private func applyFolderReply(_ result: JSONValue) async {
        if case .array = result["sessions"], case .array = result["folders"] {
            applySessionsPayload(result)
        } else {
            await refreshSessions()
        }
    }

    private func requireConnection() -> Bool {
        guard connected else {
            show(ServiceError.message("连接后再试一次"))
            return false
        }
        return true
    }

    /// 新建文件夹. Returns the created folder (nil on failure / empty name).
    @discardableResult
    func createChatFolder(name: String, color: String? = nil) async -> ChatFolder? {
        guard let clean = ChatFolder.cleanName(name), requireConnection() else { return nil }
        var payload: [String: JSONValue] = ["action": .string("folder_create"), "name": .string(clean)]
        if let color, !color.isEmpty { payload["color"] = .string(color) }
        do {
            let result = try await requestMutation("companion.chats.change", payload: payload)
            await applyFolderReply(result)
            if case .object = result["folder"] { return ChatFolder(json: result["folder"]) }
            return chatFolders.last { $0.name == clean }
        } catch {
            show(error)
            return nil
        }
    }

    @discardableResult
    func renameChatFolder(id: String, name: String) async -> Bool {
        guard !id.isEmpty, let clean = ChatFolder.cleanName(name), requireConnection() else { return false }
        do {
            let result = try await requestMutation("companion.chats.change", payload: [
                "action": .string("folder_rename"),
                "folder_id": .string(id),
                "name": .string(clean),
            ])
            await applyFolderReply(result)
            return true
        } catch {
            show(error)
            return false
        }
    }

    /// 删除文件夹: the chats inside go back to 未分组.
    @discardableResult
    func deleteChatFolder(id: String) async -> Bool {
        guard !id.isEmpty, requireConnection() else { return false }
        do {
            let result = try await requestMutation("companion.chats.change", payload: [
                "action": .string("folder_delete"),
                "folder_id": .string(id),
            ])
            await applyFolderReply(result)
            return true
        } catch {
            show(error)
            return false
        }
    }

    /// 移动分组 (`folderID == nil` moves the chats out of every folder).
    @discardableResult
    func moveChats(ids: [String], toFolder folderID: String?) async -> Bool {
        let cleanIDs = Self.sideChatTargets(ids, mainChatID: mainChatID)
        guard !cleanIDs.isEmpty, requireConnection() else { return false }
        var payload: [String: JSONValue] = [
            "action": .string("move"),
            "ids": .array(cleanIDs.map(JSONValue.string)),
        ]
        payload["folder_id"] = folderID.map { JSONValue.string($0) } ?? JSONValue.null
        do {
            let result = try await requestMutation("companion.chats.change", payload: payload)
            await applyFolderReply(result)
            return true
        } catch {
            show(error)
            return false
        }
    }

    /// 批量归档 / 取消归档 / 置顶 / 取消置顶 / 删除.
    @discardableResult
    func bulkChats(ids: [String], op: ChatBulkOp) async -> Bool {
        let cleanIDs = Self.sideChatTargets(ids, mainChatID: mainChatID)
        guard !cleanIDs.isEmpty, requireConnection() else { return false }
        do {
            let result = try await requestMutation("companion.chats.change", payload: [
                "action": .string("bulk"),
                "ids": .array(cleanIDs.map(JSONValue.string)),
                "op": .string(op.rawValue),
            ])
            if op == .delete {
                for id in cleanIDs { purgeLocalChat(id) }
            }
            await applyFolderReply(result)
            if !currentChatID.isEmpty, currentChatID != mainChatID, sessionSummaries[currentChatID] == nil {
                purgeLocalChat(currentChatID)
                if !mainChatID.isEmpty { await changeChat(mainChatID) }
            }
            return true
        } catch {
            show(error)
            return false
        }
    }

    /// Side-chat ids only: never empty strings, duplicates or the main chat.
    nonisolated static func sideChatTargets(_ ids: [String], mainChatID: String) -> [String] {
        var seen = Set<String>()
        return ids.compactMap { raw in
            let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, id != mainChatID, seen.insert(id).inserted else { return nil }
            return id
        }
    }
}
