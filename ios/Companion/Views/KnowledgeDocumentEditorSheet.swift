import SwiftUI

/// 知识库文档编辑: 修改标题、所属分组, 以及（纯文本 / Markdown 文档）在线编辑正文后保存
/// (`companion.knowledge.change` `update` / `update_content`).
@MainActor
struct KnowledgeDocumentEditorSheet: View {
    let document: KnowledgeDocument
    let editable: Bool
    let collections: [String]
    var onSaved: (KnowledgeDocument?) -> Void
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @State private var draft: KnowledgeEditDraft
    @State private var saving = false
    @State private var failure: String?
    @State private var confirmDiscard = false

    init(document: KnowledgeDocument, content: String?, editable: Bool, collections: [String],
         onSaved: @escaping (KnowledgeDocument?) -> Void) {
        self.document = document
        let canEditBody = editable && content != nil
        self.editable = canEditBody
        self.collections = collections
        self.onSaved = onSaved
        _draft = State(initialValue: KnowledgeEditDraft(document: document, content: canEditBody ? content : nil))
    }

    var body: some View {
        NavigationStack {
            editorForm
                .navigationTitle("编辑文档")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { cancel() }.disabled(saving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(saving ? "保存中…" : "保存") { Task { await save() } }
                            .disabled(!draft.canSave || saving || !store.connected)
                    }
                }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(draft.isDirty || saving)
        .tint(CompanionPalette.primary)
        .confirmationDialog("放弃未保存的修改？", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { dismiss() }
            Button("继续编辑", role: .cancel) { }
        }
    }

    private var editorForm: some View {
        Form {
            Section("标题") {
                TextField("文档标题", text: $draft.title)
                    .accessibilityLabel("文档标题")
            }
            Section("所属分组") {
                TextField("分组名称", text: $draft.collection)
                    .accessibilityLabel("所属分组")
                if !collections.isEmpty {
                    Menu {
                        ForEach(collections, id: \.self) { name in
                            Button(name) { draft.collection = name }
                        }
                    } label: {
                        Label("选择已有分组", systemImage: "folder")
                    }
                }
            }
            bodySection
            if let message = failure ?? (draft.isDirty ? draft.validationMessage : nil) {
                Section { Text(message).font(.footnote).foregroundStyle(.red) }
            }
        }
    }

    @ViewBuilder private var bodySection: some View {
        if editable {
            Section {
                TextEditor(text: $draft.content)
                    .font(.system(size: 14.5, design: .monospaced))
                    .frame(minHeight: 280)
                    .accessibilityLabel("文档正文")
            } header: {
                Text("正文")
            } footer: {
                Text("保存后会重新切分并更新检索索引。")
            }
        } else {
            Section("正文") {
                Text("该文档不是纯文本 / Markdown，暂不支持在线编辑正文，仍可修改标题与所属分组。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func cancel() {
        if draft.isDirty { confirmDiscard = true } else { dismiss() }
    }

    private func save() async {
        guard draft.canSave, !saving else { return }
        saving = true
        failure = nil
        defer { saving = false }
        do {
            let updated: KnowledgeDocument?
            if draft.contentChanged {
                updated = try await store.updateKnowledgeContent(
                    id: document.id, content: draft.content, title: draft.cleanTitle, collection: draft.cleanCollection
                )
            } else {
                updated = try await store.updateKnowledgeDocument(
                    id: document.id, title: draft.cleanTitle, collection: draft.cleanCollection
                )
            }
            Haptics.selection()
            onSaved(updated)
            dismiss()
        } catch is CancellationError {
        } catch {
            failure = error.localizedDescription
        }
    }
}
