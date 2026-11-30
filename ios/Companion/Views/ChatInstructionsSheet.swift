import SwiftUI

/// Per-chat custom system instructions and pinned knowledge documents editor
/// (`companion.chats.change` `{id, action: "set_instructions", system_instructions, pinned_knowledge_ids}`).
@MainActor
struct ChatInstructionsSheet: View {
    let chatID: String

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss

    @State private var instructionsDraft = ""
    @State private var selectedDocIDs: [String] = []
    @State private var knowledgeDocs: [KnowledgeDocument] = []
    @State private var loadingDocs = false
    @State private var docsError: String?
    @State private var docSearch = ""
    @State private var saving = false
    @State private var saveError: String?
    @State private var userEdited = false

    nonisolated static let maxInstructionChars = 4_000
    nonisolated static let maxPinnedDocs = 5

    nonisolated static let instructionTemplates: [(title: String, prompt: String)] = [
        ("精简结论", "回答请先给结论，再用要点展开，避免冗余寒暄。"),
        ("中英双语", "重要术语保留英文原词，关键结论同时提供中文与地道英文表述。"),
        ("严格代码审查", "审查代码时优先关注并发竞态、安全边界、错误处理与可维护性，给出最小修改建议。"),
        ("深度拆解", "遇到复杂问题先拆分前提与约束，再分步骤推理并列出风险与备选方案。"),
    ]

    nonisolated static func togglePinnedDocID(
        _ docID: String,
        in current: [String],
        maxCount: Int = maxPinnedDocs
    ) -> [String] {
        let clean = docID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return current }
        if current.contains(clean) {
            return current.filter { $0 != clean }
        }
        guard current.count < maxCount else { return current }
        return current + [clean]
    }

    nonisolated static func filteredDocuments(_ docs: [KnowledgeDocument], query: String) -> [KnowledgeDocument] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return docs }
        return docs.filter { doc in
            doc.title.localizedCaseInsensitiveContains(trimmed)
                || doc.collection.localizedCaseInsensitiveContains(trimmed)
                || doc.filename.localizedCaseInsensitiveContains(trimmed)
        }
    }

    private var summary: ChatSummary? { store.sessionSummary(for: chatID) }

    private var visibleDocs: [KnowledgeDocument] {
        Self.filteredDocuments(knowledgeDocs, query: docSearch)
    }

    private var trimmedInstructionsCount: Int {
        instructionsDraft.trimmingCharacters(in: .whitespacesAndNewlines).count
    }

    var body: some View {
        NavigationStack {
            Form {
                instructionsSection
                pinnedKnowledgeSection
                if let saveError {
                    Section {
                        Label(saveError, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(CompanionPalette.surface)
            .navigationTitle("会话指令与置顶知识")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "保存中…" : "保存") {
                        Task { await save() }
                    }
                    .fontWeight(.semibold)
                    .disabled(saving || !store.connected)
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
        .task(id: chatID) {
            syncFromStore(force: true)
            await loadInitialData()
        }
    }

    @ViewBuilder
    private var instructionsSection: some View {
        Section {
            TextEditor(text: Binding(
                get: { instructionsDraft },
                set: { next in
                    userEdited = true
                    instructionsDraft = String(next.prefix(Self.maxInstructionChars))
                }
            ))
            .frame(minHeight: 120)
            .accessibilityLabel("会话专属系统指令")
            .disabled(saving)

            HStack {
                Text("\(trimmedInstructionsCount) / \(Self.maxInstructionChars) 字")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Spacer()
                if !instructionsDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button("清空指令", role: .destructive) {
                        userEdited = true
                        instructionsDraft = ""
                        Haptics.selection()
                    }
                    .font(.caption.weight(.medium))
                    .disabled(saving)
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("快捷指令模板")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                FlowHStack(spacing: 8, lineSpacing: 8) {
                    ForEach(Self.instructionTemplates, id: \.title) { template in
                        Button {
                            applyTemplate(template.prompt)
                        } label: {
                            Text(template.title)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(CompanionPalette.primary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(saving)
                    }
                }
            }
            .padding(.vertical, 4)
        } header: {
            Text("本会话专属指令")
        } footer: {
            Text("仅对当前对话生效，发送消息时自动附加到系统提示词中，不影响其他会话。")
        }
    }

    @ViewBuilder
    private var pinnedKnowledgeSection: some View {
        Section {
            if loadingDocs && knowledgeDocs.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在读取知识库文档…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } else if let docsError {
                ResourceErrorView(message: docsError) {
                    Task { await loadKnowledgeDocs() }
                }
            } else if knowledgeDocs.isEmpty {
                Text("知识库还没有文档。可前往「资源库 → 知识库」导入资料后在此勾选置顶。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                if knowledgeDocs.count > 5 {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                        TextField("筛选知识库文档", text: $docSearch)
                            .accessibilityLabel("筛选可置顶的知识库文档")
                        if !docSearch.isEmpty {
                            Button { docSearch = "" } label: {
                                Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                if visibleDocs.isEmpty {
                    Text("没有匹配「\(docSearch)」的文档")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(visibleDocs) { doc in
                        docRow(doc)
                    }
                }
            }
        } header: {
            HStack {
                Text("置顶知识库文档（\(selectedDocIDs.count)/\(Self.maxPinnedDocs)）")
                Spacer()
                if !selectedDocIDs.isEmpty {
                    Button("全部取消") {
                        userEdited = true
                        selectedDocIDs = []
                        Haptics.selection()
                    }
                    .font(.caption.weight(.medium))
                    .textCase(nil)
                    .disabled(saving)
                }
            }
        } footer: {
            Text("最多置顶 \(Self.maxPinnedDocs) 篇文档；勾选的文档内容会在每次回复前自动注入本会话上下文。")
        }
    }

    private func docRow(_ doc: KnowledgeDocument) -> some View {
        let selected = selectedDocIDs.contains(doc.id)
        let reachedLimit = !selected && selectedDocIDs.count >= Self.maxPinnedDocs
        return Button {
            userEdited = true
            selectedDocIDs = Self.togglePinnedDocID(doc.id, in: selectedDocIDs)
            Haptics.selection()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 20))
                    .foregroundStyle(selected ? CompanionPalette.primary : Color.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    Text(doc.title)
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                    HStack(spacing: 6) {
                        Text(doc.collection)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(CompanionPalette.elevated, in: Capsule())
                        Text("\(doc.chunkCount) 片段")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
            .opacity(reachedLimit ? 0.45 : 1)
        }
        .buttonStyle(.plain)
        .disabled(saving || reachedLimit)
        .accessibilityLabel("\(selected ? "取消置顶" : "置顶")知识文档 \(doc.title)")
    }

    private func applyTemplate(_ snippet: String) {
        userEdited = true
        let current = instructionsDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if current.isEmpty {
            instructionsDraft = snippet
        } else if !current.contains(snippet) {
            let combined = current + "\n" + snippet
            instructionsDraft = String(combined.prefix(Self.maxInstructionChars))
        }
        Haptics.selection()
    }

    private func syncFromStore(force: Bool) {
        guard force || !userEdited else { return }
        instructionsDraft = summary?.systemInstructions ?? ""
        selectedDocIDs = summary?.resolvedPinnedKnowledgeIds ?? []
    }

    private func loadInitialData() async {
        async let sessionsTask: Void = store.refreshSessions()
        async let docsTask: Void = loadKnowledgeDocs()
        _ = await (sessionsTask, docsTask)
        syncFromStore(force: false)
    }

    private func loadKnowledgeDocs() async {
        loadingDocs = true
        docsError = nil
        defer { loadingDocs = false }
        do {
            let payload = try await store.fetchKnowledge()
            knowledgeDocs = payload.documents
            let validIDs = Set(payload.documents.map(\.id))
            if !validIDs.isEmpty {
                selectedDocIDs = selectedDocIDs.filter { validIDs.contains($0) }
            }
        } catch is CancellationError { }
        catch {
            docsError = error.localizedDescription
        }
    }

    private func save() async {
        guard !saving else { return }
        saving = true
        saveError = nil
        defer { saving = false }
        let ok = await store.setChatInstructions(
            chatId: chatID,
            systemInstructions: instructionsDraft,
            pinnedKnowledgeIds: selectedDocIDs
        )
        if ok {
            Haptics.selection()
            dismiss()
        } else {
            saveError = store.errorMessage ?? "保存失败，请重试"
        }
    }
}
