import SwiftUI

extension ChatFolder {
    /// The folder's colour (`#RRGGBB`), or the app accent when it has none.
    var tint: Color {
        guard let rgb = rgbComponents else { return CompanionPalette.primary }
        return Color(red: rgb[0], green: rgb[1], blue: rgb[2])
    }
}

/// What the side menu's folder-name alert is editing.
enum FolderNameEdit: Identifiable, Equatable {
    /// A new folder; the chats listed are moved into it once it exists.
    case create(moveIDs: [String])
    case rename(ChatFolder)

    var id: String {
        switch self {
        case .create(let ids): return "create-" + ids.joined(separator: ",")
        case .rename(let folder): return "rename-" + folder.id
        }
    }

    var title: String {
        switch self {
        case .create: return "新建文件夹"
        case .rename: return "重命名文件夹"
        }
    }

    var initialName: String {
        switch self {
        case .create: return ""
        case .rename(let folder): return folder.name
        }
    }
}

/// A side chat's row: title, model preset, and — while choosing several — its check mark.
@MainActor
struct SideChatRowLabel: View {
    let chat: SideChat
    let active: Bool
    let pinnedBadge: Bool
    let selecting: Bool
    let selected: Bool

    var body: some View {
        HStack(spacing: 10) {
            if selecting {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 20))
                    .foregroundStyle(selected ? CompanionPalette.primary : Color.secondary)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if pinnedBadge {
                        Image(systemName: "pin.fill")
                            .font(.caption)
                            .foregroundStyle(CompanionPalette.primary)
                            .accessibilityHidden(true)
                    }
                    Text(chat.title.isEmpty ? "新的旁聊" : chat.title)
                        .font(.system(size: 17.5, weight: active ? .semibold : .regular))
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let preset = chat.modelPreset, !preset.isEmpty {
                    Text(preset)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .background(active || selected ? CompanionPalette.elevated : .clear, in: RoundedRectangle(cornerRadius: 14))
    }
}

/// A folder's header row: tap to fold / unfold, ··· to rename or delete it.
@MainActor
struct SideChatFolderHeader: View {
    let folder: ChatFolder
    let count: Int
    let collapsed: Bool
    let selecting: Bool
    var onToggle: () -> Void
    var onRename: () -> Void
    var onDelete: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(collapsed ? 0 : 90))
                        .frame(width: 14)
                    Image(systemName: "folder.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(folder.tint)
                    Text(folder.name)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text("\(count)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(CompanionPalette.elevated, in: Capsule())
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("文件夹\(folder.name)，\(count) 个旁聊，\(collapsed ? "已折叠" : "已展开")")
            if !selecting {
                Menu {
                    Button("重命名", systemImage: "pencil", action: onRename)
                    Button("删除文件夹", systemImage: "trash", role: .destructive, action: onDelete)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 40, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("文件夹操作：\(folder.name)")
            }
        }
        .padding(.horizontal, 6)
    }
}

/// "移到文件夹" choices shared by a chat's long-press menu and the multi-select bar.
@MainActor
struct SideChatFolderMenuItems: View {
    let folders: [ChatFolder]
    /// The folder every chosen chat is in already (nil: not in one, or they differ).
    let currentFolderID: String?
    var onMove: (String?) -> Void
    var onNewFolder: () -> Void

    var body: some View {
        ForEach(folders) { folder in
            Button {
                onMove(folder.id)
            } label: {
                Label(folder.name, systemImage: folder.id == currentFolderID ? "checkmark" : "folder")
            }
        }
        if currentFolderID != nil {
            Button("移出文件夹", systemImage: "tray.and.arrow.up") { onMove(nil) }
        }
        Button("新建文件夹…", systemImage: "folder.badge.plus", action: onNewFolder)
    }
}

/// The side menu's bottom bar while choosing several side chats: move, pin / archive, delete.
@MainActor
struct SideChatBulkBar: View {
    let selectedCount: Int
    let folders: [ChatFolder]
    let currentFolderID: String?
    var onMove: (String?) -> Void
    var onNewFolder: () -> Void
    var onOp: (ChatBulkOp) -> Void
    var onDelete: () -> Void
    var onDone: () -> Void

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Text(selectedCount == 0 ? "选择要整理的旁聊" : "已选择 \(selectedCount) 个旁聊")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                Button("完成", action: onDone)
                    .font(.subheadline.weight(.semibold))
                    .frame(minHeight: 36)
                    .accessibilityLabel("结束多选")
            }
            HStack(spacing: 8) {
                Menu {
                    SideChatFolderMenuItems(
                        folders: folders, currentFolderID: currentFolderID,
                        onMove: onMove, onNewFolder: onNewFolder
                    )
                } label: {
                    barLabel("移动", systemImage: "folder")
                }
                .accessibilityLabel("移动到文件夹")
                Menu {
                    Button("置顶", systemImage: "pin") { onOp(.pin) }
                    Button("取消置顶", systemImage: "pin.slash") { onOp(.unpin) }
                    Button("归档", systemImage: "archivebox") { onOp(.archive) }
                    Button("取消归档", systemImage: "tray.and.arrow.up") { onOp(.unarchive) }
                } label: {
                    barLabel("整理", systemImage: "slider.horizontal.3")
                }
                .accessibilityLabel("批量置顶或归档")
                Button(role: .destructive, action: onDelete) {
                    barLabel("删除", systemImage: "trash", tint: .red)
                }
                .accessibilityLabel("批量删除")
            }
            .disabled(selectedCount == 0)
        }
        .padding(12)
    }

    private func barLabel(_ title: String, systemImage: String, tint: Color = .primary) -> some View {
        Label(title, systemImage: systemImage)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(tint)
            .frame(maxWidth: .infinity, minHeight: 44)
            .modifier(FloatingPanel(radius: 22))
    }
}

/// The folder-name alert (new folder / rename).
@MainActor
struct SideMenuFolderNameAlert: ViewModifier {
    @Binding var edit: FolderNameEdit?
    @Binding var name: String
    var onSave: (FolderNameEdit, String) -> Void

    func body(content: Content) -> some View {
        content.alert(
            edit?.title ?? "文件夹",
            isPresented: Binding(get: { edit != nil }, set: { if !$0 { edit = nil } })
        ) {
            TextField("文件夹名称", text: $name)
            Button("取消", role: .cancel) { edit = nil }
            Button("保存") {
                if let current = edit { onSave(current, name) }
                edit = nil
            }
        } message: {
            Text("最多 \(ChatFolder.maxNameLength) 个字符")
        }
    }
}

/// Confirmations for deleting a folder and for deleting several side chats at once.
@MainActor
struct SideMenuDeleteDialogs: ViewModifier {
    @Binding var deletingFolder: ChatFolder?
    @Binding var confirmBulkDelete: Bool
    let bulkCount: Int
    var onDeleteFolder: (ChatFolder) -> Void
    var onBulkDelete: () -> Void

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "删除文件夹「\(deletingFolder?.name ?? "")」？",
                isPresented: Binding(get: { deletingFolder != nil }, set: { if !$0 { deletingFolder = nil } }),
                titleVisibility: .visible
            ) {
                Button("删除文件夹", role: .destructive) {
                    if let folder = deletingFolder { onDeleteFolder(folder) }
                    deletingFolder = nil
                }
                Button("取消", role: .cancel) { deletingFolder = nil }
            } message: {
                Text("文件夹里的旁聊不会被删除，会回到未分组。")
            }
            .confirmationDialog(
                "删除 \(bulkCount) 个旁聊？",
                isPresented: $confirmBulkDelete,
                titleVisibility: .visible
            ) {
                Button("删除 \(bulkCount) 个旁聊", role: .destructive) { onBulkDelete() }
                Button("取消", role: .cancel) { }
            } message: {
                Text("所选旁聊的全部消息都会被删除，无法恢复。")
            }
    }
}
