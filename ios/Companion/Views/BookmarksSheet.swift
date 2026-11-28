import SwiftUI
import UIKit

/// Cross-session saved message bookmarks (`GET /api/webui/companion/bookmarks` & `companion.bookmarks.change`).
@MainActor
struct BookmarksSheet: View {
    var onJumpToTurn: (String, String, String) -> Void
    var onQuoteAsk: (String, String) -> Void

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @State private var payload = BookmarksPayload()
    @State private var loaded = false
    @State private var loading = false
    @State private var error: String?
    @State private var query = ""
    @State private var selectedTag = ""
    @State private var editingBookmark: BookmarkItem?
    @State private var noteDraft = ""
    @State private var savingNote = false
    @State private var copiedID: String?
    @State private var expandedIDs: Set<String> = []
    @State private var toast: String?

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        applyBookmarksAlerts(applyBookmarksObservers(bookmarksNavContent))
    }

    private var bookmarksNavContent: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    searchBar
                    if !payload.tags.isEmpty {
                        tagFilterBar
                    }
                    if let toast {
                        toastBar(toast)
                    }
                    if let error {
                        ResourceErrorView(message: error) { Task { await load() } }
                    } else if loading && !loaded {
                        ProgressView("正在读取收藏夹…")
                            .frame(maxWidth: .infinity)
                            .padding(28)
                    } else if payload.bookmarks.isEmpty {
                        emptyView
                    } else {
                        Text("共 \(payload.bookmarks.count) 条精选收藏")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 20)
                        ForEach(payload.bookmarks) { item in
                            bookmarkCard(item)
                        }
                    }
                }
                .padding(.vertical, 14)
            }
            .background(CompanionPalette.background)
            .navigationTitle("我的收藏夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await load() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(loading)
                    .accessibilityLabel("刷新收藏夹")
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
    }

    private func applyBookmarksObservers<Content: View>(_ content: Content) -> some View {
        content
            .refreshable { await load() }
            .task(id: "\(trimmedQuery)|\(selectedTag)") {
                if !trimmedQuery.isEmpty {
                    do { try await Task.sleep(for: .milliseconds(260)) } catch { return }
                }
                await load()
            }
    }

    private func applyBookmarksAlerts<Content: View>(_ content: Content) -> some View {
        content
            .alert(
                "编辑收藏备注",
                isPresented: Binding(get: { editingBookmark != nil }, set: { if !$0 { editingBookmark = nil } })
            ) {
                TextField("写一句备注，方便日后检索", text: $noteDraft)
                Button("取消", role: .cancel) { editingBookmark = nil }
                Button("保存") {
                    if let target = editingBookmark {
                        let nextNote = noteDraft
                        editingBookmark = nil
                        Task { await saveNote(for: target, note: nextNote) }
                    }
                }
                .disabled(savingNote)
            } message: {
                Text("备注会同步保存在服务端并支持关键词检索。")
            }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("搜索收藏正文、备注或对话标题", text: $query)
                .submitLabel(.search)
                .accessibilityLabel("搜索收藏夹")
            if loading && loaded {
                ProgressView().controlSize(.mini)
            } else if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除收藏搜索")
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 42)
        .background(CompanionPalette.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(CompanionPalette.border))
        .padding(.horizontal, 16)
    }

    private var tagFilterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                tagPill(title: "全部", value: "")
                ForEach(payload.tags, id: \.self) { tag in
                    tagPill(title: "#\(tag)", value: tag)
                }
            }
            .padding(.horizontal, 16)
        }
    }

    private func tagPill(title: String, value: String) -> some View {
        let active = selectedTag == value
        return Button {
            selectedTag = value
            Haptics.selection()
        } label: {
            Text(title)
                .font(.system(size: 13.5, weight: active ? .semibold : .regular))
                .padding(.horizontal, 13)
                .frame(minHeight: 34)
                .foregroundStyle(active ? CompanionPalette.background : Color.primary)
                .background(active ? Color.primary : CompanionPalette.surface, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func toastBar(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(CompanionPalette.primary)
            Text(text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(CompanionPalette.border))
        .padding(.horizontal, 16)
    }

    private var emptyView: some View {
        VStack(spacing: 10) {
            Image(systemName: trimmedQuery.isEmpty ? "bookmark" : "magnifyingglass")
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text(trimmedQuery.isEmpty ? "还没有收藏的消息" : "没有找到与「\(trimmedQuery)」匹配的收藏")
                .font(.headline)
            if trimmedQuery.isEmpty {
                Text("在任意对话中长按消息或点击最新回复底部的收藏图标，即可把关键结论与方案收入这里。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 300)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(32)
    }

    private func bookmarkCard(_ item: BookmarkItem) -> some View {
        let expanded = expandedIDs.contains(item.id)
        let copied = copiedID == item.id
        let author = item.isUser ? "我" : (item.speaker.isEmpty ? store.companionName : item.speaker)
        let canJump = item.chatExists && !item.chatId.isEmpty && !item.turnId.isEmpty
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "bookmark.fill")
                    .font(.caption)
                    .foregroundStyle(CompanionPalette.primary)
                Text("\(author) · \(item.chatTitle)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if !item.chatExists {
                    Text("原对话已删除")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Color.orange.opacity(0.14), in: Capsule())
                }
                Text(formatTimestamp(item.messageAtMs > 0 ? item.messageAtMs : item.createdAtMs))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }

            if !item.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "note.text")
                        .font(.caption2)
                        .foregroundStyle(CompanionPalette.primary)
                        .padding(.top, 2)
                    Text(item.note)
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(CompanionPalette.primary.opacity(0.09), in: RoundedRectangle(cornerRadius: 10))
            }

            Button {
                if canJump {
                    onJumpToTurn(item.chatId, item.turnId, item.role)
                    dismiss()
                } else {
                    toggleExpanded(item.id)
                }
            } label: {
                Text(item.text)
                    .font(.system(size: 14.5))
                    .foregroundStyle(.primary)
                    .lineLimit(expanded ? nil : 5)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if item.text.count > 160 {
                Button(expanded ? "收起" : "展开全文") {
                    toggleExpanded(item.id)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(CompanionPalette.primary)
                .buttonStyle(.plain)
            }

            if !item.tags.isEmpty {
                HStack(spacing: 6) {
                    ForEach(item.tags, id: \.self) { tag in
                        Text("#\(tag)")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .background(CompanionPalette.elevated, in: Capsule())
                    }
                }
            }

            Divider()

            HStack(spacing: 10) {
                if canJump {
                    Button {
                        onJumpToTurn(item.chatId, item.turnId, item.role)
                        dismiss()
                    } label: {
                        Label("跳回原回合", systemImage: "arrow.uturn.backward.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CompanionPalette.primary)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    noteDraft = item.note
                    editingBookmark = item
                    Haptics.selection()
                } label: {
                    Label("备注", systemImage: "pencil")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 9).padding(.vertical, 6)
                        .background(CompanionPalette.elevated, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    UIPasteboard.general.string = item.text
                    Haptics.selection()
                    copiedID = item.id
                    let targetID = item.id
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        if copiedID == targetID { copiedID = nil }
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(copied ? CompanionPalette.primary : Color.secondary)
                        .frame(width: 30, height: 28)
                        .background(CompanionPalette.elevated, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "已复制收藏内容" : "复制收藏内容")

                Spacer(minLength: 4)

                Button {
                    let quote = Self.formatBookmarkQuote(item, companionName: store.companionName)
                    onQuoteAsk("结合这条收藏内容，帮我继续分析：", quote)
                    Haptics.selection()
                    dismiss()
                } label: {
                    Label("引用提问", systemImage: "quote.bubble")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CompanionPalette.primaryText)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(CompanionPalette.primary, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    Task { await remove(item) }
                } label: {
                    Image(systemName: "trash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.red)
                        .frame(width: 30, height: 28)
                        .background(Color.red.opacity(0.10), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("移除收藏")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(CompanionPalette.border))
        .padding(.horizontal, 16)
    }

    private func toggleExpanded(_ id: String) {
        if expandedIDs.contains(id) { expandedIDs.remove(id) }
        else { expandedIDs.insert(id) }
    }

    private func load() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            let q = trimmedQuery.isEmpty ? nil : trimmedQuery
            let tag = selectedTag.isEmpty ? nil : selectedTag
            payload = try await store.fetchBookmarks(query: q, tag: tag)
            loaded = true
        } catch is CancellationError { }
        catch {
            self.error = error.localizedDescription
        }
    }

    private func saveNote(for item: BookmarkItem, note: String) async {
        savingNote = true
        defer { savingNote = false }
        do {
            _ = try await store.updateBookmark(id: item.id, note: note)
            await load()
            Haptics.selection()
            showToast("备注已保存")
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func remove(_ item: BookmarkItem) async {
        do {
            _ = try await store.removeBookmark(id: item.id)
            await load()
            Haptics.selection()
            showToast("已取消收藏")
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func showToast(_ message: String) {
        toast = message
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.5))
            if toast == message { toast = nil }
        }
    }

    private func formatTimestamp(_ ms: Double) -> String {
        guard ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1_000)
        if Calendar.current.isDateInToday(date) {
            return "今天 " + date.formatted(date: .omitted, time: .shortened)
        }
        return date.formatted(.dateTime.month().day())
    }

    nonisolated static func formatBookmarkQuote(_ item: BookmarkItem, companionName: String) -> String {
        let speaker = item.isUser ? "我" : (item.speaker.isEmpty ? companionName : item.speaker)
        let header = "收藏自《\(item.chatTitle)》（\(speaker)）"
        let trimmed = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let snippet = trimmed.count > 360 ? String(trimmed.prefix(360)) + "…" : trimmed
        return snippet.isEmpty ? header : "\(header)\n\(snippet)"
    }
}
