import MarkdownUI
import SwiftUI
import UIKit

/// Lists `.history/` snapshots for a creation (`companion.creations.versions`) and lets the user
/// inspect line diffs, preview old source, and restore any snapshot in place.
@MainActor
struct CreationVersionsSheet: View {
    let creationID: String
    let title: String
    var isSVG: Bool = false
    var isHTML: Bool = false
    var isMarkdown: Bool = false
    /// The text open in the editor right now (unsaved edits included); the diff compares old versions to it.
    var liveContent: String? = nil
    var onRestored: (String) -> Void

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @State private var payload: CreationVersionsPayload?
    @State private var loading = false
    @State private var error: String?

    private var versions: [CreationVersionEntry] { payload?.versions ?? [] }

    var body: some View {
        NavigationStack {
            Group {
                if loading && payload == nil {
                    ProgressView("正在读取历史版本…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let error, payload == nil {
                    ResourceErrorView(message: error) { Task { await load() } }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if versions.isEmpty {
                    emptyVersionsView
                } else {
                    versionsList
                }
            }
            .background(CompanionPalette.background)
            .navigationTitle("历史版本")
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
                    .accessibilityLabel("刷新历史版本")
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
        .task(id: creationID) { await load() }
    }

    private var emptyVersionsView: some View {
        VStack(spacing: 12) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text("还没有历史版本")
                .font(.headline)
            Text("在画布中原地更新保存后，系统会自动保留旧版快照，随时支持对比变更与一键恢复。")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private var versionsList: some View {
        List {
            if let error {
                Section {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
            }
            Section {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(CompanionPalette.primary)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(payload?.title.isEmpty == false ? (payload?.title ?? title) : title)
                                .font(.system(size: 15, weight: .semibold))
                                .lineLimit(1)
                            Text("v\(versions.count + 1)")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(CompanionPalette.primary)
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(CompanionPalette.primary.opacity(0.14), in: Capsule())
                        }
                        Text(currentSubtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 2)
            } header: {
                Text("当前版本")
            }

            Section {
                ForEach(Array(versions.enumerated()), id: \.element.id) { index, entry in
                    let versionNumber = versions.count - index
                    NavigationLink {
                        CreationVersionDetailView(
                            creationID: creationID,
                            entry: entry,
                            versionLabel: "v\(versionNumber)",
                            fallbackCurrent: payload?.currentContent ?? "",
                            liveContent: liveContent,
                            isSVG: isSVG,
                            isHTML: isHTML,
                            isMarkdown: isMarkdown,
                            onRestored: { content in
                                onRestored(content)
                                dismiss()
                            }
                        )
                        .environmentObject(store)
                    } label: {
                        HStack(spacing: 10) {
                            Text("v\(versionNumber)")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.secondary)
                                .frame(minWidth: 34)
                                .padding(.vertical, 4)
                                .background(CompanionPalette.elevated, in: Capsule())
                            VStack(alignment: .leading, spacing: 3) {
                                Text(entry.title.isEmpty ? title : entry.title)
                                    .font(.system(size: 15, weight: .medium))
                                    .lineLimit(1)
                                Text(versionMeta(entry))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            } header: {
                Text("可恢复快照（\(versions.count)）")
            } footer: {
                Text("恢复旧版前会自动备份当前线上版本，因此回滚本身也可以随时撤销。")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
    }

    private var currentSubtitle: String {
        var parts = ["正在使用"]
        if let updated = payload?.updatedAt, !updated.isEmpty {
            parts.append(formatTimestamp(updated))
        }
        let bytes = payload?.currentContent.utf8.count ?? 0
        if bytes > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))
        }
        return parts.joined(separator: " · ")
    }

    private func versionMeta(_ entry: CreationVersionEntry) -> String {
        var parts: [String] = []
        if !entry.savedAt.isEmpty {
            parts.append(formatTimestamp(entry.savedAt))
        }
        if entry.size > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(entry.size), countStyle: .file))
        }
        return parts.isEmpty ? entry.versionId : parts.joined(separator: " · ")
    }

    private func formatTimestamp(_ iso: String) -> String {
        guard let date = TabRecords.date(.string(iso)) else { return iso }
        if Calendar.current.isDateInToday(date) {
            return "今天 " + date.formatted(date: .omitted, time: .shortened)
        }
        return date.formatted(.dateTime.month().day().hour().minute())
    }

    private func load() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            payload = try await store.listCreationVersions(creationID: creationID)
        } catch is CancellationError { }
        catch {
            self.error = error.localizedDescription
        }
    }
}

@MainActor
private struct CreationVersionDetailView: View {
    enum ViewTab: Int, CaseIterable {
        case diff, source, preview
        var label: String {
            switch self {
            case .diff: return "变更对比"
            case .source: return "旧版源码"
            case .preview: return "预览"
            }
        }
    }

    let creationID: String
    let entry: CreationVersionEntry
    let versionLabel: String
    let fallbackCurrent: String
    var liveContent: String? = nil
    let isSVG: Bool
    let isHTML: Bool
    let isMarkdown: Bool
    var onRestored: (String) -> Void

    @EnvironmentObject private var store: CompanionStore
    @State private var detail: CreationVersionDetail?
    @State private var loading = false
    @State private var restoring = false
    @State private var error: String?
    @State private var tab: ViewTab = .diff
    @State private var confirmRestore = false
    @State private var copied = false

    private var availableTabs: [ViewTab] {
        (isSVG || isHTML || isMarkdown) ? [.diff, .source, .preview] : [.diff, .source]
    }

    private var snapshotContent: String { detail?.content ?? "" }
    private var currentContent: String {
        if let liveContent { return liveContent }
        if let current = detail?.currentContent, !current.isEmpty { return current }
        return fallbackCurrent
    }

    private var diff: CreationTextDiff {
        CreationTextDiff.compute(from: currentContent, to: snapshotContent)
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            if let error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
            Divider()
            contentStage
        }
        .background(CompanionPalette.background)
        .navigationTitle("快照 \(versionLabel)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !snapshotContent.isEmpty {
                    Button {
                        UIPasteboard.general.string = snapshotContent
                        Haptics.selection()
                        copied = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                    .accessibilityLabel(copied ? "已复制旧版源码" : "复制旧版源码")
                }
                Button {
                    confirmRestore = true
                } label: {
                    if restoring {
                        ProgressView().controlSize(.mini)
                    } else {
                        Text("恢复此版本").fontWeight(.semibold)
                    }
                }
                .disabled(loading || restoring || detail == nil)
            }
        }
        .confirmationDialog("恢复到 \(versionLabel)？", isPresented: $confirmRestore, titleVisibility: .visible) {
            Button("恢复此版本") { Task { await restore() } }
            Button("取消", role: .cancel) { }
        } message: {
            Text("恢复前会自动把当前线上版本备份进历史记录，不会丢失最新改动。")
        }
        .task(id: entry.versionId) { await load() }
    }

    private var headerBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("查看模式", selection: $tab) {
                ForEach(availableTabs, id: \.self) { option in
                    Text(option.label).tag(option)
                }
            }
            .pickerStyle(.segmented)

            if detail != nil {
                HStack(spacing: 10) {
                    if diff.truncated {
                        Text("文件较大，省略逐行对比（旧版 \(diff.addedCount) 行 / 当前 \(diff.removedCount) 行）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if !diff.hasChanges {
                        Text("与当前版本内容完全一致")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Text("恢复后变更：")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text("+\(diff.addedCount) 行")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.green)
                        Text("-\(diff.removedCount) 行")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.red)
                    }
                    Spacer()
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var contentStage: some View {
        if loading && detail == nil {
            ProgressView("正在读取快照内容…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if detail == nil {
            ResourceErrorView(message: error ?? "未能读取该历史版本") { Task { await load() } }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if tab == .diff {
            diffView
        } else if tab == .preview {
            previewView
        } else {
            CodeSourceScrollView(text: snapshotContent, badge: versionLabel)
        }
    }

    @ViewBuilder
    private var diffView: some View {
        if diff.truncated {
            CodeSourceScrollView(text: snapshotContent, badge: "\(versionLabel) · 完整旧版")
        } else if !diff.hasChanges {
            VStack(spacing: 8) {
                Image(systemName: "equal.circle").font(.largeTitle).foregroundStyle(.secondary)
                Text("此快照与当前版本完全相同").font(.subheadline).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(diff.lines) { line in
                        diffRow(line)
                    }
                }
                .padding(.vertical, 8)
            }
        }
    }

    private func diffRow(_ line: CreationDiffLine) -> some View {
        let prefix: String
        let fg: Color
        let bg: Color
        switch line.kind {
        case .added:
            prefix = "+"
            fg = .green
            bg = Color.green.opacity(0.11)
        case .removed:
            prefix = "-"
            fg = .red
            bg = Color.red.opacity(0.11)
        case .unchanged:
            prefix = " "
            fg = .primary
            bg = .clear
        }
        let lineNo = line.newLine ?? line.oldLine ?? 0
        return HStack(alignment: .top, spacing: 8) {
            Text(lineNo > 0 ? "\(lineNo)" : "")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.tertiary)
                .frame(width: 34, alignment: .trailing)
            Text(prefix)
                .font(.system(size: 12.5, weight: .bold, design: .monospaced))
                .foregroundStyle(fg)
                .frame(width: 12)
            Text(line.text.isEmpty ? " " : line.text)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(line.kind == .unchanged ? Color.secondary : fg)
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(bg)
    }

    @ViewBuilder
    private var previewView: some View {
        if isMarkdown {
            ScrollView {
                Markdown(snapshotContent)
                    .markdownTheme(.basic)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
        } else {
            SandboxedArtifactWebView(code: snapshotContent, isSVG: isSVG)
                .ignoresSafeArea(edges: .bottom)
        }
    }

    private func load() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            detail = try await store.readCreationVersion(creationID: creationID, versionID: entry.versionId)
        } catch is CancellationError { }
        catch {
            self.error = error.localizedDescription
        }
    }

    private func restore() async {
        guard !restoring else { return }
        restoring = true
        error = nil
        defer { restoring = false }
        do {
            let result = try await store.restoreCreationVersion(creationID: creationID, versionID: entry.versionId)
            Haptics.selection()
            onRestored(result.content.isEmpty ? snapshotContent : result.content)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
