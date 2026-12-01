import Foundation

/// How the side menu lays out the side chats: pinned, one group per folder, the rest, and the archive.
struct SideChatGroups: Equatable {
    struct FolderGroup: Identifiable, Equatable {
        let folder: ChatFolder
        let chats: [SideChat]
        var id: String { folder.id }
    }

    /// Pinned chats that are not in a folder.
    var pinned: [SideChat] = []
    var folders: [FolderGroup] = []
    /// Unpinned chats that are not in a folder.
    var ungrouped: [SideChat] = []
    var archived: [SideChat] = []

    /// Active (non-archived) chats shown in the main list, whichever section they sit in.
    var activeCount: Int { pinned.count + ungrouped.count + folders.reduce(0) { $0 + $1.chats.count } }

    /// A chat in a folder shows inside that folder (pinned ones first); a folder id the server no longer lists means 未分组.
    /// While searching, folders with no match are hidden.
    nonisolated static func make(chats: [SideChat], folders: [ChatFolder], query: String) -> SideChatGroups {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = search.isEmpty
            ? chats
            : chats.filter { ($0.title + " " + $0.preview).localizedCaseInsensitiveContains(search) }
        let known = Set(folders.map(\.id))
        func folderID(of chat: SideChat) -> String? {
            guard let id = chat.folderID, known.contains(id) else { return nil }
            return id
        }
        let active = matching.filter { !$0.isArchived }
        var groups: [FolderGroup] = folders.map { folder in
            let inside = active.filter { folderID(of: $0) == folder.id }
            return FolderGroup(folder: folder, chats: inside.filter(\.isPinned) + inside.filter { !$0.isPinned })
        }
        if !search.isEmpty { groups = groups.filter { !$0.chats.isEmpty } }
        return SideChatGroups(
            pinned: active.filter { $0.isPinned && folderID(of: $0) == nil },
            folders: groups,
            ungrouped: active.filter { !$0.isPinned && folderID(of: $0) == nil },
            archived: matching.filter(\.isArchived)
        )
    }

    /// 清理空旁聊 only removes empty chats that are neither pinned nor archived, so only those are counted.
    nonisolated static func emptyPrunableCount(in chats: [SideChat]) -> Int {
        chats.filter { $0.isEmptyChat && !$0.isPinned && !$0.isArchived }.count
    }
}
