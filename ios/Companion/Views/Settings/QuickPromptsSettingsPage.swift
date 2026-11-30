import SwiftUI

@MainActor
struct QuickPromptsSettingsPage: View {
    private enum EditorSheet: Identifiable {
        case create
        case edit(PromptSnippetItem)

        var id: String {
            switch self {
            case .create: return "create"
            case .edit(let item): return "edit-\(item.id)"
            }
        }
    }

    private enum ConfirmAction {
        case delete(PromptSnippetItem)
        case resetDefaults

        var title: String {
            switch self {
            case .delete(let item): return "删除模板「\(item.title)」？"
            case .resetDefaults: return "恢复默认提示词模板？"
            }
        }

        var message: String {
            switch self {
            case .delete: return "删除后不会自动恢复；如需还原内置模板可点击「恢复默认模板」。"
            case .resetDefaults: return "会重新补齐内置默认模板（润色、翻译、总结、代码审查），不会删除你自建的其他指令。"
            }
        }
    }

    @EnvironmentObject private var store: CompanionStore
    @State private var query = ""
    @State private var loading = false
    @State private var busy = false
    @State private var error: String?
    @State private var note: String?
    @State private var activeSheet: EditorSheet?
    @State private var confirmAction: ConfirmAction?

    private var filteredSnippets: [PromptSnippetItem] {
        Self.filterSnippets(store.promptSnippets, query: query)
    }

    nonisolated static func filterSnippets(_ items: [PromptSnippetItem], query: String) -> [PromptSnippetItem] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return items }
        return items.filter { item in
            item.title.localizedCaseInsensitiveContains(trimmed)
                || item.command.localizedCaseInsensitiveContains(trimmed)
                || item.body.localizedCaseInsensitiveContains(trimmed)
                || item.category.localizedCaseInsensitiveContains(trimmed)
        }
    }

    var body: some View {
        applyDialogs(formContent)
            .settingsStyle("常用提示词")
            .task { await load() }
            .refreshable { await load() }
    }

    private var formContent: some View {
        Form {
            statusSection
            searchSection
            snippetSections
            managementSection
        }
    }

    @ViewBuilder
    private var statusSection: some View {
        if loading && store.promptSnippets.isEmpty {
            Section { ProgressView("正在读取提示词模板…").frame(maxWidth: .infinity) }
        }
        if busy {
            Section { ProgressView("正在保存…").frame(maxWidth: .infinity) }
        }
        if let error {
            Section { ResourceErrorView(message: error) { Task { await load() } } }
        }
        if let note {
            Section {
                Label(note, systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var searchSection: some View {
        Section {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索标题、/指令或正文", text: $query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }.buttonStyle(.plain).accessibilityLabel("清空搜索")
                }
            }
        } footer: {
            Text("在聊天输入框打「/」即可调用这些模板，支持在帮手和群聊中使用。正文里的 {{input}} 会作为内容占位符自动展开。")
        }
    }

    @ViewBuilder
    private var snippetSections: some View {
        let items = filteredSnippets
        if !loading && items.isEmpty {
            Section {
                Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                     ? "还没有常用提示词模板，点下方新建或恢复默认模板。"
                     : "没有找到匹配的提示词模板。")
                    .foregroundStyle(.secondary)
            }
        } else if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let pinned = items.filter(\.pinned)
            let others = items.filter { !$0.pinned }
            if !pinned.isEmpty {
                Section("置顶模板") {
                    ForEach(pinned) { item in snippetRow(item) }
                }
            }
            if !others.isEmpty {
                Section(pinned.isEmpty ? "全部模板" : "更多模板") {
                    ForEach(others) { item in snippetRow(item) }
                }
            }
        } else {
            Section("匹配结果（\(items.count)）") {
                ForEach(items) { item in snippetRow(item) }
            }
        }
    }

    private var managementSection: some View {
        Section {
            Button {
                activeSheet = .create
                Haptics.selection()
            } label: {
                Label("新建提示词模板", systemImage: "plus.circle.fill")
            }
            .disabled(busy || !store.connected)

            Button {
                confirmAction = .resetDefaults
                Haptics.selection()
            } label: {
                Label("恢复默认模板", systemImage: "arrow.counterclockwise")
            }
            .disabled(busy || !store.connected)
        }
    }

    private func snippetRow(_ item: PromptSnippetItem) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Button {
                activeSheet = .edit(item)
                Haptics.selection()
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(spacing: 6) {
                        Text(item.title)
                            .font(.system(size: 15.5, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text("/\(item.command)")
                            .font(.caption.monospaced())
                            .foregroundStyle(CompanionPalette.primary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                        if !item.category.isEmpty {
                            Text(item.category)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(CompanionPalette.elevated, in: Capsule())
                        }
                    }
                    Text(item.body)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                Task { await togglePin(item) }
            } label: {
                Image(systemName: item.pinned ? "pin.fill" : "pin")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(item.pinned ? CompanionPalette.primary : Color.secondary)
                    .frame(width: 34, height: 34)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .accessibilityLabel(item.pinned ? "取消置顶 \(item.title)" : "置顶 \(item.title)")
        }
        .padding(.vertical, 2)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                confirmAction = .delete(item)
            } label: {
                Label("删除", systemImage: "trash")
            }
            Button {
                Task { await togglePin(item) }
            } label: {
                Label(item.pinned ? "取消置顶" : "置顶", systemImage: item.pinned ? "pin.slash" : "pin")
            }
            .tint(.orange)
        }
    }

    private func applyDialogs<Content: View>(_ content: Content) -> some View {
        content
            .background {
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(item: $activeSheet) { sheet in
                        switch sheet {
                        case .create:
                            QuickPromptEditorSheet(
                                editing: nil,
                                reservedCommands: store.reservedSnippetCommands
                            ) { message in
                                note = message
                            }
                            .environmentObject(store)
                        case .edit(let item):
                            QuickPromptEditorSheet(
                                editing: item,
                                reservedCommands: store.reservedSnippetCommands
                            ) { message in
                                note = message
                            }
                            .environmentObject(store)
                        }
                    }
            }
            .confirmationDialog(
                confirmAction?.title ?? "",
                isPresented: Binding(get: { confirmAction != nil }, set: { if !$0 { confirmAction = nil } }),
                titleVisibility: .visible
            ) {
                switch confirmAction {
                case .delete(let target):
                    Button("删除", role: .destructive) {
                        confirmAction = nil
                        Task { await deleteSnippet(target) }
                    }
                case .resetDefaults:
                    Button("恢复默认", role: .destructive) {
                        confirmAction = nil
                        Task { await resetDefaults() }
                    }
                case .none:
                    EmptyView()
                }
                Button("取消", role: .cancel) { confirmAction = nil }
            } message: {
                Text(confirmAction?.message ?? "")
            }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            _ = try await store.fetchSnippets()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func togglePin(_ item: PromptSnippetItem) async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await store.changeSnippets([
                "action": .string("update"),
                "id": .string(item.id),
                "pinned": .bool(!item.pinned),
            ])
            note = item.pinned ? "已取消置顶「\(item.title)」" : "已置顶「\(item.title)」"
            Haptics.selection()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func deleteSnippet(_ item: PromptSnippetItem) async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await store.changeSnippets([
                "action": .string("delete"),
                "id": .string(item.id),
            ])
            note = "已删除「\(item.title)」"
            Haptics.selection()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func resetDefaults() async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            _ = try await store.changeSnippets(["action": .string("reset_defaults")])
            note = "已恢复默认模板"
            Haptics.selection()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

@MainActor
private struct QuickPromptEditorSheet: View {
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    let editing: PromptSnippetItem?
    let reservedCommands: [String]
    var onSaved: (String) -> Void

    @State private var title = ""
    @State private var command = ""
    @State private var category = ""
    @State private var pinned = false
    @State private var bodyText = ""
    @State private var busy = false
    @State private var error: String?

    private var normalizedCommand: String { PromptSnippetItem.normalizeCommand(command) }
    private var commandError: String? {
        guard !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return PromptSnippetItem.commandValidationError(command, reserved: reservedCommands)
    }
    private var canSave: Bool {
        !busy
            && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && PromptSnippetItem.isValidCommand(command, reserved: reservedCommands)
            && !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("基本信息") {
                    TextField("模板标题（如：润色精修）", text: $title)
                    HStack(spacing: 4) {
                        Text("/").font(.body.monospaced()).foregroundStyle(.secondary)
                        TextField("快捷指令名（如：polish）", text: $command)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    if let commandError {
                        Text(commandError).font(.caption).foregroundStyle(.red)
                    } else if !normalizedCommand.isEmpty {
                        Text("调用方式：/\(normalizedCommand)").font(.caption).foregroundStyle(.secondary)
                    }
                    TextField("分类（可选，如：写作 / 编程）", text: $category)
                    Toggle("置顶到 / 菜单顶部", isOn: $pinned)
                }

                Section {
                    TextEditor(text: $bodyText)
                        .frame(minHeight: 140)
                        .accessibilityLabel("提示词正文")
                    VStack(alignment: .leading, spacing: 8) {
                        Text("插入动态变量")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                        FlowHStack(spacing: 6, lineSpacing: 6) {
                            ForEach(ComposerAutocomplete.templateVariables, id: \.token) { entry in
                                Button {
                                    insertVariable(entry.token)
                                } label: {
                                    Text(entry.token)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(CompanionPalette.primary)
                                        .padding(.horizontal, 9)
                                        .padding(.vertical, 5)
                                        .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("插入变量 \(entry.label)")
                            }
                        }
                    }
                    .padding(.vertical, 2)
                } header: {
                    Text("提示词内容")
                } footer: {
                    Text("支持 {{input}}、{{date}}、{{time}}、{{weekday}}、{{datetime}} 与 {{clipboard}} 动态变量自动展开，最多 4000 字。")
                }

                if let error {
                    Section { Text(error).font(.footnote).foregroundStyle(.red) }
                }
            }
            .navigationTitle(editing == nil ? "新建提示词模板" : "编辑提示词模板")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? "保存中…" : "保存") { Task { await save() } }
                        .disabled(!canSave)
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
        .onAppear {
            if let editing {
                title = editing.title
                command = editing.command
                category = editing.category
                pinned = editing.pinned
                bodyText = editing.body
            }
        }
    }

    private func insertVariable(_ token: String) {
        if bodyText.isEmpty || bodyText.hasSuffix("\n") || bodyText.hasSuffix(" ") {
            bodyText += token
        } else {
            bodyText += (token == "{{input}}" ? "\n" : " ") + token
        }
        Haptics.selection()
    }

    private func save() async {
        guard canSave else { return }
        busy = true
        error = nil
        defer { busy = false }
        let cleanTitle = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        let cleanCategory = String(category.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32))
        let cleanBody = String(bodyText.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4_000))
        var payload: [String: JSONValue] = [
            "title": .string(cleanTitle),
            "command": .string(normalizedCommand),
            "body": .string(cleanBody),
            "category": .string(cleanCategory),
            "pinned": .bool(pinned),
        ]
        if let editing {
            payload["action"] = .string("update")
            payload["id"] = .string(editing.id)
        } else {
            payload["action"] = .string("create")
        }
        do {
            _ = try await store.changeSnippets(payload)
            Haptics.selection()
            onSaved(editing == nil ? "已创建 /\(normalizedCommand)" : "已更新 /\(normalizedCommand)")
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
