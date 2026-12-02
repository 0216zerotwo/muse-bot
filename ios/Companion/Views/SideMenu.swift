import SwiftUI

@MainActor
struct SideMenu: View {
    @EnvironmentObject private var store: CompanionStore
    @Binding var selectedTab: CompanionTab
    var order: [CompanionTab]
    var onReorder: ([CompanionTab]) -> Void
    var onClose: () -> Void
    var onSettings: () -> Void
    var onBookmarks: () -> Void = {}
    @State private var query = ""
    @State private var renaming: SideChat?
    @State private var title = ""
    @State private var showArchived = false
    @State private var confirmPrune = false
    @State private var pruning = false
    @State private var menuNotice: String?
    /// 聊天记录: messages that say what is typed in 搜索 (any chat), and the words they were found for.
    @State private var hits: [JSONValue] = []
    @State private var searched = ""
    @State private var searching = false
    /// 文件夹与批量管理.
    @State private var folderEdit: FolderNameEdit?
    @State private var folderName = ""
    @State private var deletingFolder: ChatFolder?
    @State private var selecting = false
    @State private var selectedIDs: Set<String> = []
    @State private var confirmBulkDelete = false
    @State private var exportedChat: SharedFile?
    @AppStorage("companion.sidechat.collapsed-folders") private var collapsedRaw = ""

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var groups: SideChatGroups {
        SideChatGroups.make(chats: store.sideChats, folders: store.chatFolders, query: query)
    }

    /// 清理空旁聊 skips pinned and archived chats; the count it offers must match what it removes.
    private var emptyPrunableCount: Int { SideChatGroups.emptyPrunableCount(in: store.sideChats) }

    private var collapsedFolderIDs: Set<String> { Set(collapsedRaw.split(separator: "|").map(String.init)) }

    private var selectedChats: [SideChat] { store.sideChats.filter { selectedIDs.contains($0.id) } }

    /// The folder every selected chat is in already (nil when they differ or none is in one).
    private var commonFolderID: String? {
        let ids = Set(selectedChats.map { validFolderID(of: $0) ?? "" })
        guard ids.count == 1, let only = ids.first, !only.isEmpty else { return nil }
        return only
    }

    var body: some View {
        applyFolderDialogs(applyChatDialogs(menuContent))
    }

    private var menuContent: some View {
        VStack(spacing: 0) {
            menuHeader.chatExportSheet($exportedChat)
            if let menuNotice {
                noticeBar(menuNotice)
            }
            menuList
            if selecting {
                bulkBar
            } else {
                bottomBar
            }
        }
        .task(id: query) { await searchMessages() }
    }

    private func applyChatDialogs<Content: View>(_ content: Content) -> some View {
        content
            .alert("旁聊名称", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("名称", text: $title)
                Button("取消", role: .cancel) { renaming = nil }
                Button("保存") {
                    if let chat = renaming { Task { await store.renameChat(id: chat.id, title: title) } }
                    renaming = nil
                }
            }
            .confirmationDialog(
                "清理空旁聊",
                isPresented: $confirmPrune,
                titleVisibility: .visible
            ) {
                Button("清理 \(emptyPrunableCount) 个空旁聊", role: .destructive) {
                    Task { await runPruneEmpty() }
                }
                Button("取消", role: .cancel) { }
            } message: {
                Text("仅清理没有消息、未置顶且未归档的空旁聊，主对话、已置顶与已归档旁聊会被保留。")
            }
    }

    private func applyFolderDialogs<Content: View>(_ content: Content) -> some View {
        content
            .modifier(SideMenuFolderNameAlert(edit: $folderEdit, name: $folderName, onSave: { edit, name in
                saveFolder(edit, name: name)
            }))
            .modifier(SideMenuDeleteDialogs(
                deletingFolder: $deletingFolder,
                confirmBulkDelete: $confirmBulkDelete,
                bulkCount: selectedChats.count,
                onDeleteFolder: { folder in Task { await store.deleteChatFolder(id: folder.id) } },
                onBulkDelete: { runBulk(.delete) }
            ))
    }

    private var menuHeader: some View {
        HStack(alignment: .center, spacing: 12) {
            SideMenuAvatarBadge(name: store.companionName, online: store.connected, thinking: store.running)
            VStack(alignment: .leading, spacing: 2) {
                Text(store.companionName)
                    .font(.system(size: 26, weight: .bold, design: .rounded))
                    .lineLimit(1).minimumScaleFactor(0.7)
                Text(store.connected ? (store.running ? store.activityLabel : "在线") : "等待连接")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onClose) {
                Image(systemName: "xmark").font(.system(size: 15, weight: .semibold))
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("关闭菜单")
        }
        .padding(.horizontal, 20).padding(.top, 28).padding(.bottom, 16)
        .gesture(DragGesture(minimumDistance: 25).onEnded { if $0.translation.width < -65 { onClose() } })
    }

    private func noticeBar(_ text: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(CompanionPalette.primary)
            Text(text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var menuList: some View {
        let grouped = groups
        return List {
            // When searching, surface cross-session message hits at the very top.
            if !trimmedQuery.isEmpty {
                searchHitsSection
            }
            if trimmedQuery.isEmpty {
                tabsSection
                bookmarksSection
            }
            if !grouped.pinned.isEmpty {
                pinnedChatsSection(grouped.pinned)
            }
            ForEach(grouped.folders) { group in
                folderSection(group)
            }
            sideChatsSection(grouped)
            if !grouped.archived.isEmpty {
                archivedChatsSection(grouped.archived)
            }
            if !trimmedQuery.isEmpty {
                tabsSection
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 44)
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
    }

    private var bottomBar: some View {
        HStack(spacing: 8) {
            Button(action: onSettings) {
                Image(systemName: "gearshape").font(.system(size: 23)).frame(width: 48, height: 48).modifier(FloatingPanel(radius: 24))
            }
            .accessibilityLabel("设置")
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField("搜索", text: $query).accessibilityLabel("搜索旁聊和聊天记录").submitLabel(.search)
                if !query.isEmpty {
                    Button {
                        query = ""
                        hits = []
                        searched = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 16))
                            .foregroundStyle(.tertiary)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除搜索词")
                }
            }
            .padding(.horizontal, 12).frame(height: 48).modifier(FloatingPanel(radius: 24))
            Button {
                selectedTab = .chat; Task { await store.createChat() }; onClose(); Haptics.selection()
            } label: {
                Image(systemName: "square.and.pencil").font(.system(size: 22)).frame(width: 48, height: 48).modifier(FloatingPanel(radius: 24))
            }
            .accessibilityLabel("新开旁聊")
        }
        .padding(12)
    }

    private var bulkBar: some View {
        SideChatBulkBar(
            selectedCount: selectedChats.count,
            folders: store.chatFolders,
            currentFolderID: commonFolderID,
            onMove: { folderID in runBulkMove(folderID) },
            onNewFolder: {
                folderName = ""
                folderEdit = .create(moveIDs: selectedChats.map(\.id))
            },
            onOp: { op in runBulk(op) },
            onDelete: { confirmBulkDelete = true },
            onDone: { endSelecting() }
        )
    }

    private var searchHitsSection: some View {
        Section {
            if searching && searched != trimmedQuery {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在搜索聊天记录…").font(.subheadline).foregroundStyle(.secondary)
                }
                .padding(.vertical, 6)
            } else if !searched.isEmpty && hits.isEmpty {
                Text("聊天记录里没有「\(searched)」").font(.subheadline).foregroundStyle(.secondary).padding(.vertical, 8)
            } else {
                ForEach(Array(hits.enumerated()), id: \.offset) { _, hit in
                    Button { openHit(hit) } label: { hitRow(hit) }.buttonStyle(.plain)
                }
            }
        } header: {
            HStack {
                Text("聊天记录")
                if !hits.isEmpty && !searching {
                    Text("\(hits.count)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
            .textCase(nil)
            .padding(.top, 4)
        }
        .listRowBackground(Color.clear).listRowSeparator(.hidden)
    }

    private var tabsSection: some View {
        Section {
            ForEach(order) { tab in
                Button {
                    selectedTab = tab; Haptics.selection()
                    if tab == .chat && !store.mainChatID.isEmpty { Task { await store.changeChat(store.mainChatID) } }
                    onClose()
                } label: {
                    tabRowLabel(tab, active: selectedTab == tab && (tab != .chat || store.currentChatID == store.mainChatID))
                }.buttonStyle(.plain)
                    .contextMenu {
                        Button("上移", systemImage: "arrow.up") { move(tab, by: -1) }.disabled(order.first == tab)
                        Button("下移", systemImage: "arrow.down") { move(tab, by: 1) }.disabled(order.last == tab)
                    }
            }.onMove { from, to in var updated = order; updated.move(fromOffsets: from, toOffset: to); onReorder(updated) }
                .listRowBackground(Color.clear).listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12))
        } header: {
            VStack(alignment: .leading, spacing: 8) {
                Text("选项卡").font(.caption)
                Text("你可以长按来重新排序").font(.subheadline)
            }.foregroundStyle(.secondary).textCase(nil).padding(.bottom, 8)
        }
    }

    /// A tab's row: a tinted 32pt icon tile, and a 3pt accent bar on the leading edge when it is the one shown.
    private func tabRowLabel(_ tab: CompanionTab, active: Bool) -> some View {
        HStack(spacing: 12) {
            IconTile(systemName: active ? tab.selectedIcon : tab.icon,
                     tint: active ? CompanionPalette.primary : Color.secondary, size: 32)
            Text(tab.rawValue).font(.system(size: 17, weight: active ? .semibold : .regular))
                .foregroundStyle(.primary)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .padding(.horizontal, 14)
        .background(active ? CompanionPalette.accentSoft : Color.clear,
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(alignment: .leading) {
            if active {
                Capsule().fill(CompanionPalette.primary).frame(width: 3, height: 24)
            }
        }
        .contentShape(Rectangle())
    }

    private var bookmarksSection: some View {
        Section {
            Button {
                Haptics.selection()
                onBookmarks()
            } label: {
                HStack(spacing: 12) {
                    IconTile(systemName: "bookmark.fill", tint: CompanionPalette.primary, size: 32)
                    Text("我的收藏夹")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(.primary)
                    Spacer()
                    if !store.bookmarks.isEmpty {
                        Text("\(store.bookmarks.count)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(CompanionPalette.elevated, in: Capsule())
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                .padding(.horizontal, 16)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("我的收藏夹")
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
        }
    }

    private func pinnedChatsSection(_ pinned: [SideChat]) -> some View {
        Section {
            ForEach(pinned) { chat in
                sideChatRow(chat, pinnedBadge: true)
            }
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
        } header: {
            Text("📌 置顶旁聊").textCase(nil).padding(.top, 12)
        }
    }

    private func folderSection(_ group: SideChatGroups.FolderGroup) -> some View {
        // A search shows every match, so no folder stays folded while searching.
        let collapsed = trimmedQuery.isEmpty && collapsedFolderIDs.contains(group.folder.id)
        return Section {
            SideChatFolderHeader(
                folder: group.folder,
                count: group.chats.count,
                collapsed: collapsed,
                selecting: selecting,
                onToggle: { toggleFolder(group.folder.id) },
                onRename: {
                    folderName = group.folder.name
                    folderEdit = .rename(group.folder)
                },
                onDelete: { deletingFolder = group.folder }
            )
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
            if !collapsed {
                if group.chats.isEmpty {
                    Text("空文件夹，长按旁聊选「移到文件夹」")
                        .font(.caption).foregroundStyle(.tertiary).padding(.vertical, 4)
                }
                ForEach(group.chats) { chat in
                    sideChatRow(chat, pinnedBadge: chat.isPinned)
                }
            }
        }
        .listRowBackground(Color.clear).listRowSeparator(.hidden)
    }

    private func sideChatsSection(_ grouped: SideChatGroups) -> some View {
        Section {
            if grouped.activeCount == 0 {
                Text(trimmedQuery.isEmpty ? "还没有旁聊" : "没有找到")
                    .font(.subheadline).foregroundStyle(.secondary).padding(.vertical, 8)
            } else if grouped.ungrouped.isEmpty {
                Text("其余旁聊都在上方的置顶区或文件夹里")
                    .font(.caption).foregroundStyle(.tertiary).padding(.vertical, 4)
            }
            ForEach(grouped.ungrouped) { chat in
                sideChatRow(chat, pinnedBadge: false)
            }
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
        } header: {
            sideChatsHeader
        }
    }

    private var sideChatsHeader: some View {
        HStack(spacing: 10) {
            Text("旁聊")
            Spacer()
            if trimmedQuery.isEmpty && store.connected {
                if selecting {
                    Button(allVisibleSelected ? "取消全选" : "全选") {
                        selectedIDs = allVisibleSelected ? [] : Set(store.sideChats.map(\.id))
                        Haptics.selection()
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CompanionPalette.primary)
                    .buttonStyle(.plain)
                } else {
                    Button {
                        folderName = ""
                        folderEdit = .create(moveIDs: [])
                        Haptics.selection()
                    } label: {
                        Image(systemName: "folder.badge.plus")
                            .font(.footnote)
                            .foregroundStyle(CompanionPalette.primary)
                            .frame(minWidth: 28, minHeight: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("新建文件夹")
                    if !store.sideChats.isEmpty {
                        Button {
                            startSelecting(with: nil)
                        } label: {
                            Text("选择")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(CompanionPalette.primary)
                                .frame(minHeight: 28)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("多选旁聊")
                    }
                    if emptyPrunableCount > 0 {
                        pruneButton
                    }
                }
            }
        }
        .textCase(nil)
        .padding(.top, 12)
    }

    private var pruneButton: some View {
        Button {
            confirmPrune = true
            Haptics.selection()
        } label: {
            HStack(spacing: 4) {
                if pruning { ProgressView().controlSize(.mini) }
                else { Image(systemName: "sparkles").font(.caption2) }
                Text(pruning ? "清理中…" : "清理空旁聊")
                    .font(.caption.weight(.medium))
            }
            .foregroundStyle(CompanionPalette.primary)
        }
        .buttonStyle(.plain)
        .disabled(pruning)
        .accessibilityLabel("清理空旁聊")
    }

    private func archivedChatsSection(_ archived: [SideChat]) -> some View {
        let expanded = showArchived || !trimmedQuery.isEmpty
        return Section {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { showArchived.toggle() }
                Haptics.selection()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "archivebox").font(.subheadline).foregroundStyle(.secondary)
                    Text("已归档旁聊（\(archived.count)）")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .frame(minHeight: 40)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("展开或收起已归档旁聊")

            if expanded {
                ForEach(archived) { chat in
                    sideChatRow(chat, pinnedBadge: chat.isPinned)
                        .opacity(0.82)
                }
            }
        }
        .listRowBackground(Color.clear).listRowSeparator(.hidden)
    }

    private func sideChatRow(_ chat: SideChat, pinnedBadge: Bool) -> some View {
        let active = selectedTab == .chat && store.currentChatID == chat.id
        let picked = selectedIDs.contains(chat.id)
        return Button {
            if selecting {
                togglePick(chat.id)
            } else {
                selectedTab = .chat
                Task { await store.changeChat(chat.id) }
                onClose()
                Haptics.selection()
            }
        } label: {
            SideChatRowLabel(chat: chat, active: active && !selecting, pinnedBadge: pinnedBadge, selecting: selecting, selected: picked)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selecting && picked ? .isSelected : [])
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if !selecting { leadingSwipeActions(chat) }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if !selecting { trailingSwipeActions(chat) }
        }
        .contextMenu {
            if !selecting { chatContextMenu(chat) }
        }
    }

    @ViewBuilder
    private func leadingSwipeActions(_ chat: SideChat) -> some View {
        Button {
            Haptics.selection()
            Task { await store.togglePinChat(chatId: chat.id, pinned: !chat.isPinned) }
        } label: {
            Label(chat.isPinned ? "取消置顶" : "置顶", systemImage: chat.isPinned ? "pin.slash" : "pin.fill")
        }
        .tint(CompanionPalette.primary)
    }

    @ViewBuilder
    private func trailingSwipeActions(_ chat: SideChat) -> some View {
        Button("删除", role: .destructive) { Task { await store.deleteChat(id: chat.id) } }
        Button(chat.isArchived ? "取消归档" : "归档") {
            Haptics.selection()
            Task { await store.toggleArchiveChat(chatId: chat.id, archived: !chat.isArchived) }
        }
        .tint(.indigo)
        Button("改名") { title = chat.title; renaming = chat }.tint(.orange)
    }

    @ViewBuilder
    private func chatContextMenu(_ chat: SideChat) -> some View {
        Button(chat.isPinned ? "取消置顶" : "置顶旁聊", systemImage: chat.isPinned ? "pin.slash" : "pin") {
            Haptics.selection()
            Task { await store.togglePinChat(chatId: chat.id, pinned: !chat.isPinned) }
        }
        Button(chat.isArchived ? "移出归档" : "归档旁聊", systemImage: chat.isArchived ? "tray.and.arrow.up" : "archivebox") {
            Haptics.selection()
            Task { await store.toggleArchiveChat(chatId: chat.id, archived: !chat.isArchived) }
        }
        Button("改名", systemImage: "pencil") { title = chat.title; renaming = chat }
        Menu {
            SideChatFolderMenuItems(
                folders: store.chatFolders,
                currentFolderID: validFolderID(of: chat),
                onMove: { folderID in
                    Task { await store.moveChats(ids: [chat.id], toFolder: folderID) }
                },
                onNewFolder: {
                    folderName = ""
                    folderEdit = .create(moveIDs: [chat.id])
                }
            )
        } label: {
            Label("移到文件夹", systemImage: "folder")
        }
        ChatExportMenu(chatID: chat.id, exported: $exportedChat) {
            Label("导出对话", systemImage: "square.and.arrow.up")
        }
        Button("多选", systemImage: "checkmark.circle") { startSelecting(with: chat.id) }
        Button("删除", systemImage: "trash", role: .destructive) { Task { await store.deleteChat(id: chat.id) } }
    }

    // MARK: - Folders & multi-select

    /// The chat's folder, when the server still lists it.
    private func validFolderID(of chat: SideChat) -> String? {
        guard let id = chat.folderID, store.chatFolders.contains(where: { $0.id == id }) else { return nil }
        return id
    }

    private var allVisibleSelected: Bool {
        !store.sideChats.isEmpty && store.sideChats.allSatisfy { selectedIDs.contains($0.id) }
    }

    private func toggleFolder(_ id: String) {
        var folded = collapsedFolderIDs
        if !folded.insert(id).inserted { folded.remove(id) }
        withAnimation(.easeInOut(duration: 0.2)) { collapsedRaw = folded.sorted().joined(separator: "|") }
        Haptics.selection()
    }

    private func startSelecting(with id: String?) {
        selecting = true
        selectedIDs = id.map { [$0] } ?? []
        Haptics.selection()
    }

    private func endSelecting() {
        selecting = false
        selectedIDs = []
    }

    private func togglePick(_ id: String) {
        if !selectedIDs.insert(id).inserted { selectedIDs.remove(id) }
        Haptics.selection()
    }

    private func saveFolder(_ edit: FolderNameEdit, name: String) {
        guard ChatFolder.cleanName(name) != nil else { return }
        Task {
            switch edit {
            case .create(let moveIDs):
                guard let folder = await store.createChatFolder(name: name) else { return }
                if !moveIDs.isEmpty, await store.moveChats(ids: moveIDs, toFolder: folder.id), selecting {
                    finishBulk("已移入「\(folder.name)」")
                }
            case .rename(let folder):
                await store.renameChatFolder(id: folder.id, name: name)
            }
        }
    }

    private func runBulk(_ op: ChatBulkOp) {
        let ids = selectedChats.map(\.id)
        guard !ids.isEmpty else { return }
        Task {
            if await store.bulkChats(ids: ids, op: op) {
                finishBulk(op == .delete ? "已删除 \(ids.count) 个旁聊" : "已处理 \(ids.count) 个旁聊")
            }
        }
    }

    private func runBulkMove(_ folderID: String?) {
        let ids = selectedChats.map(\.id)
        guard !ids.isEmpty else { return }
        Task {
            if await store.moveChats(ids: ids, toFolder: folderID) {
                finishBulk("已移动 \(ids.count) 个旁聊")
            }
        }
    }

    private func finishBulk(_ message: String) {
        endSelecting()
        showNotice(message)
        Haptics.selection()
    }

    private func showNotice(_ message: String) {
        menuNotice = message
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(3.0))
            if menuNotice == message { menuNotice = nil }
        }
    }

    private func runPruneEmpty() async {
        guard !pruning else { return }
        pruning = true
        defer { pruning = false }
        let removed = await store.pruneEmptyChats()
        Haptics.selection()
        showNotice(removed > 0 ? "已清理 \(removed) 个空旁聊" : "没有可清理的空旁聊")
    }

    private func searchMessages() async {
        let words = trimmedQuery
        guard !words.isEmpty else { hits = []; searched = ""; searching = false; return }
        searching = true
        do { try await Task.sleep(for: .milliseconds(300)) } catch { searching = false; return }
        let found = try? await store.searchMessages(words)
        guard !Task.isCancelled else { return }
        hits = found ?? []
        searched = words
        searching = false
    }

    private func hitRow(_ hit: JSONValue) -> some View {
        let snippet = hit["snippet"].nonemptyString ?? hit["text"].stringValue
        let matches = extractMatches(hit["matches"])
        let timestamp = hit["created_at_ms"].doubleValue ?? hit["at_ms"].doubleValue ?? 0
        let chatTitle = hit["chat_title"].nonemptyString ?? hit["title"].nonemptyString ?? "旁聊"
        return VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text((hit["role"].stringValue == "user" ? "我" : store.companionName) + " · " + chatTitle)
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                Text(when(timestamp)).font(.caption2).foregroundStyle(.tertiary)
            }
            Text(marked(snippet, matches: matches)).font(.system(size: 15)).lineLimit(3)
        }
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func extractMatches(_ raw: JSONValue) -> [[Int]]? {
        let pairs: [[Int]] = raw.array.compactMap { entry in
            let pair = entry.array
            guard pair.count >= 2, let start = pair[0].intValue, let end = pair[1].intValue, end > start else { return nil }
            return [start, end]
        }
        return pairs.isEmpty ? nil : pairs
    }

    /// Highlights every matched span from backend `matches` (or case-insensitive query fallback).
    private func marked(_ text: String, matches: [[Int]]?) -> AttributedString {
        SearchHighlight.styled(text, matches: matches, fallbackQuery: searched)
    }

    private func when(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        return Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(.dateTime.month().day())
    }

    /// The jump waits in the store (chat, turn and role together) until the chat view has switched to that chat
    /// and rebuilt its history; the view clears it only after scrolling.
    private func openHit(_ hit: JSONValue) {
        let chat = hit["chat_id"].stringValue
        guard !chat.isEmpty else { return }
        store.requestReveal(chatID: chat, turnID: hit["turn_id"].nonemptyString, role: hit["role"].nonemptyString)
        selectedTab = .chat; Task { await store.changeChat(chat) }; onClose(); Haptics.selection()
    }

    private func move(_ tab: CompanionTab, by direction: Int) {
        guard let from = order.firstIndex(of: tab), order.indices.contains(from + direction) else { return }
        var updated = order; updated.swapAt(from, from + direction); onReorder(updated); Haptics.selection()
    }
}

/// The drawer header's 44pt badge: the companion's initial on a soft accent gradient, with a static status dot.
/// (Not a second animated pet: the header above the chat already shows the one.)
@MainActor
struct SideMenuAvatarBadge: View {
    var name: String
    var online: Bool
    var thinking: Bool

    var body: some View {
        Text(String(name.trimmingCharacters(in: .whitespacesAndNewlines).first ?? "M"))
            .font(.system(size: 19, weight: .bold, design: .rounded))
            .foregroundStyle(CompanionPalette.primaryText)
            .frame(width: 44, height: 44)
            .background(
                LinearGradient(colors: [CompanionPalette.primary, CompanionPalette.primary.opacity(0.7)],
                               startPoint: .topLeading, endPoint: .bottomTrailing),
                in: Circle()
            )
            .overlay(Circle().strokeBorder(CompanionPalette.rimHighlight, lineWidth: 1))
            .overlay(alignment: .bottomTrailing) {
                if online || thinking {
                    StatusDot(thinking: thinking, size: 10).offset(x: 1, y: 1)
                }
            }
            .accessibilityHidden(true)
    }
}

/// The drawer's glass: Liquid Glass on iOS 26 (a material before it), rounded 28pt on the trailing side,
/// tinted with the background so the list stays readable, with a soft shadow over the chat.
@MainActor
struct SideMenuSurface: View {
    private var shape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(topLeadingRadius: 0, bottomLeadingRadius: 0,
                               bottomTrailingRadius: 28, topTrailingRadius: 28, style: .continuous)
    }

    var body: some View {
        glass
            .overlay(shape.fill(CompanionPalette.background.opacity(0.72)))
            .overlay(shape.stroke(CompanionPalette.rimHighlight.opacity(0.5), lineWidth: 1))
            .background(shape.fill(CompanionPalette.background.opacity(0.4))
                .shadow(color: CompanionPalette.shadow, radius: 24, x: 8, y: 0))
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var glass: some View {
        if #available(iOS 26.0, *) {
            Color.clear.glassEffect(.regular, in: shape)
        } else {
            shape.fill(.regularMaterial)
        }
    }
}
