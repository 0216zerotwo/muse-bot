import SwiftUI
import UniformTypeIdentifiers

@MainActor
struct ProfileBackupSettingsPage: View {
    @EnvironmentObject private var store: CompanionStore
    @State private var exportSections: Set<ProfileBackupSection> = Set(ProfileBackupSection.allCases)
    @State private var exporting = false
    @State private var exportFile: SharedFile?
    @State private var exportCleanupFolder: URL?

    @State private var importingPicker = false
    @State private var previewing = false
    @State private var applying = false
    @State private var importFilename = ""
    @State private var importExportedAt: String?
    @State private var importJSON: JSONValue?
    @State private var preview: ProfileImportPreview?
    @State private var selectedImportSections: Set<ProfileBackupSection> = []
    @State private var importMode = "merge"
    @State private var confirmReplace = false

    @State private var statusNote: String?
    @State private var applyWarnings: [String] = []
    @State private var errorMessage: String?

    private var isBusy: Bool { exporting || previewing || applying }

    var body: some View {
        applyPresentations(formContent)
            .settingsStyle("档案备份与恢复")
            .onDisappear {
                if exportFile == nil { cleanupExportFolder() }
            }
    }

    private var formContent: some View {
        Form {
            securityShieldSection
            feedbackSection
            exportSection
            importSection
        }
    }

    private var securityShieldSection: some View {
        Section {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.title2)
                    .foregroundStyle(.green)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 5) {
                    Text("零密钥物理隔离保护")
                        .font(.subheadline.weight(.semibold))
                    Text("备份仅包含伙伴人设、记忆、自建技能、帮手、提示词、目标、收藏与例行偏好，物理隔离 .env、API 密钥、config.yaml、安全保险箱、设备 Token 与 MCP 凭据，并强制执行二次脱敏扫描。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private var feedbackSection: some View {
        if let errorMessage {
            Section {
                Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
        }
        if let statusNote {
            Section {
                Label(statusNote, systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(.green)
                ForEach(applyWarnings, id: \.self) { warning in
                    Label(warning, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }
        }
    }

    private var exportSection: some View {
        Section {
            HStack {
                Text("已勾选 \(exportSections.count)/\(ProfileBackupSection.allCases.count) 个模块")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button(exportSections.count == ProfileBackupSection.allCases.count ? "取消全选" : "全选") {
                    if exportSections.count == ProfileBackupSection.allCases.count {
                        exportSections.removeAll()
                    } else {
                        exportSections = Set(ProfileBackupSection.allCases)
                    }
                    Haptics.selection()
                }
                .font(.caption.weight(.semibold))
            }

            ForEach(ProfileBackupSection.allCases) { section in
                sectionCheckRow(
                    section: section,
                    selected: exportSections.contains(section),
                    badge: nil
                ) {
                    if exportSections.contains(section) {
                        exportSections.remove(section)
                    } else {
                        exportSections.insert(section)
                    }
                    Haptics.selection()
                }
            }

            Button {
                Task { await runExport() }
            } label: {
                HStack(spacing: 8) {
                    if exporting {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "square.and.arrow.up")
                    }
                    Text(exporting ? "正在生成脱敏备份…" : "导出零密钥备份文件")
                        .fontWeight(.semibold)
                }
                .frame(maxWidth: .infinity)
            }
            .disabled(isBusy || exportSections.isEmpty || !store.connected)
        } header: {
            Text("导出备份")
        } footer: {
            Text("导出为 UTF-8 JSON（musebot.profile.v1），可通过系统分享存入「文件」、iCloud Drive 或 AirDrop。")
        }
    }

    private var importSection: some View {
        Section {
            Button {
                errorMessage = nil
                importingPicker = true
                Haptics.selection()
            } label: {
                HStack(spacing: 8) {
                    if previewing {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "square.and.arrow.down")
                    }
                    Text(previewing ? "正在解析备份预览…" : "选择备份文件 (.json) 预览")
                }
            }
            .disabled(isBusy || !store.connected)

            if let preview {
                importPreviewContent(preview)
            }
        } header: {
            Text("导入预览与恢复")
        } footer: {
            Text("导入前会先预览模块条数，不直接改动数据；导入自建技能时会强制执行安全扫描，过滤可疑注入。")
        }
    }

    @ViewBuilder
    private func importPreviewContent(_ preview: ProfileImportPreview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(importFilename.isEmpty ? "已载入备份预览" : importFilename, systemImage: "doc.text.magnifyingglass")
                .font(.subheadline.weight(.semibold))
            if let importExportedAt, !importExportedAt.isEmpty {
                Text("导出时间：\(importExportedAt)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)

        ForEach(preview.resolvedSections) { section in
            sectionCheckRow(
                section: section,
                selected: selectedImportSections.contains(section),
                badge: preview.countSummary(for: section)
            ) {
                if selectedImportSections.contains(section) {
                    selectedImportSections.remove(section)
                } else {
                    selectedImportSections.insert(section)
                }
                Haptics.selection()
            }
        }

        if !preview.warnings.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Label("安全与兼容性提示", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.orange)
                ForEach(preview.warnings, id: \.self) { warning in
                    Text("• \(warning)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 4)
        }

        Picker("恢复方式", selection: $importMode) {
            Text("合并导入（推荐）").tag("merge")
            Text("覆盖恢复").tag("replace")
        }
        .pickerStyle(.segmented)
        .disabled(isBusy)

        Button {
            if importMode == "replace" {
                confirmReplace = true
            } else {
                Task { await runApplyImport() }
            }
        } label: {
            HStack(spacing: 8) {
                if applying { ProgressView().controlSize(.small) }
                Text(applying ? "正在恢复档案…" : (importMode == "replace" ? "确认覆盖恢复" : "确认合并导入"))
                    .fontWeight(.semibold)
            }
            .frame(maxWidth: .infinity)
        }
        .foregroundStyle(importMode == "replace" ? Color.red : CompanionPalette.primary)
        .disabled(isBusy || selectedImportSections.isEmpty || importJSON == nil)

        Button("取消预览") {
            clearPreview()
        }
        .foregroundStyle(.secondary)
        .disabled(isBusy)
    }

    private func sectionCheckRow(
        section: ProfileBackupSection,
        selected: Bool,
        badge: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.body)
                    .foregroundStyle(selected ? CompanionPalette.primary : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(section.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                    Text(section.subtitle)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)
                if let badge {
                    Text(badge)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(CompanionPalette.elevated, in: Capsule())
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
    }

    private func applyPresentations<Content: View>(_ content: Content) -> some View {
        content
            .background {
                ZStack {
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .sheet(item: $exportFile, onDismiss: {
                            exportFile = nil
                            cleanupExportFolder()
                        }) { file in
                            ShareSheet(items: [file.url])
                        }
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .fileImporter(
                            isPresented: $importingPicker,
                            allowedContentTypes: [.json],
                            allowsMultipleSelection: false
                        ) { result in
                            Task { await handlePickedFile(result) }
                        }
                }
            }
            .confirmationDialog("确认使用「覆盖恢复」？", isPresented: $confirmReplace, titleVisibility: .visible) {
                Button("覆盖恢复所选模块", role: .destructive) {
                    Task { await runApplyImport() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("覆盖恢复会用备份文件内容替换已勾选模块的现有数据，且不会改动 API 密钥和登录凭证。")
            }
    }

    private func runExport() async {
        guard !isBusy else { return }
        let ordered = ProfileBackupSection.allCases.filter { exportSections.contains($0) }
        guard !ordered.isEmpty else { return }
        exporting = true
        errorMessage = nil
        statusNote = nil
        applyWarnings = []
        defer { exporting = false }
        do {
            let jsonText = try await store.exportProfileBackup(sections: ordered)
            cleanupExportFolder()
            let folder = FileManager.default.temporaryDirectory
                .appendingPathComponent("CompanionProfileBackup", isDirectory: true)
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            let fileURL = folder.appendingPathComponent(ProfileBackupHelper.exportFilename())
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data(jsonText.utf8).write(
                to: fileURL,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            exportCleanupFolder = folder
            exportFile = SharedFile(url: fileURL)
            statusNote = "已生成零密钥脱敏备份（包含 \(ordered.count) 个模块）"
            Haptics.selection()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func handlePickedFile(_ result: Result<[URL], Error>) async {
        switch result {
        case .failure(let error):
            errorMessage = error.localizedDescription
            return
        case .success(let urls):
            guard let url = urls.first else { return }
            previewing = true
            errorMessage = nil
            statusNote = nil
            applyWarnings = []
            defer { previewing = false }
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                let parsed = try ProfileBackupHelper.validateImportData(data)
                let previewResult = try await store.previewProfileImport(data: parsed, mode: importMode)
                importFilename = url.lastPathComponent
                importExportedAt = parsed["exported_at"].nonemptyString
                importJSON = parsed
                preview = previewResult
                selectedImportSections = Set(previewResult.resolvedSections)
                Haptics.selection()
            } catch {
                clearPreview()
                errorMessage = error.localizedDescription
            }
        }
    }

    private func runApplyImport() async {
        guard !isBusy, let data = importJSON else { return }
        let ordered = ProfileBackupSection.allCases.filter { selectedImportSections.contains($0) }
        guard !ordered.isEmpty else { return }
        applying = true
        errorMessage = nil
        statusNote = nil
        applyWarnings = []
        defer { applying = false }
        do {
            let result = try await store.applyProfileImport(data: data, mode: importMode, sections: ordered)
            let modeLabel = result.mode == "replace" ? "覆盖恢复" : "合并导入"
            applyWarnings = result.warnings
            if result.warnings.isEmpty {
                statusNote = "\(modeLabel)完成（已处理 \(ordered.count) 个模块，共 \(result.totalImportedCount) 项）"
            } else {
                statusNote = "\(modeLabel)完成（共 \(result.totalImportedCount) 项，附带 \(result.warnings.count) 条提示）"
            }
            clearPreview()
            Haptics.selection()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func clearPreview() {
        importFilename = ""
        importExportedAt = nil
        importJSON = nil
        preview = nil
        selectedImportSections = []
    }

    private func cleanupExportFolder() {
        guard let folder = exportCleanupFolder else { return }
        exportCleanupFolder = nil
        try? FileManager.default.removeItem(at: folder)
    }
}
