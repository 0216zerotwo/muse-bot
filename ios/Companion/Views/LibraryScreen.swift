import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
struct LibraryScreen: View {
    enum Segment: Int, CaseIterable {
        case creations, knowledge
        var label: String { self == .creations ? "作品归档" : "知识库" }
    }

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.openURL) private var openURL
    @StateObject private var resource = TabResource()
    @State private var segment: Segment = .creations
    @State private var filter = "all"
    @State private var viewing: MediaDestination?

    // Knowledge Vault state
    @State private var knowledge = KnowledgePayload()
    @State private var kbLoaded = false
    @State private var kbBusy = false
    /// Bumped by every knowledge fetch and every mutation result: only the newest one may write `knowledge`.
    @State private var kbRequestSeq = 0
    @State private var kbError: String?
    @State private var kbQuery = ""
    @State private var kbCollection = ""
    @State private var kbImportChooser = false
    @State private var kbImporting = false
    @State private var kbURLImporting = false
    @State private var kbUploading = false
    @State private var kbToast: String?
    @State private var selectedHit: KnowledgeSearchHit?
    @State private var readingDoc: KnowledgeDocument?
    @State private var deletingDoc: KnowledgeDocument?

    private let filters = [("all", "全部"), ("image", "图片"), ("video", "视频"), ("document", "文档"), ("audio", "音频")]
    private var items: [TabRecord] { TabRecords.items(resource.payload, key: "items").filter { $0["url"].nonemptyString != nil } }
    private var shown: [TabRecord] { items.filter { filter == "all" || $0["kind"].stringValue == filter } }

    private struct DaySection: Identifiable { let day: String; let items: [TabRecord]; var id: String { day } }
    private var byDay: [DaySection] {
        var order: [String] = []
        var groups: [String: [TabRecord]] = [:]
        for item in shown {
            let day = TabRecords.day(item["created_at"])
            if groups[day] == nil { order.append(day) }
            groups[day, default: []].append(item)
        }
        return order.map { DaySection(day: $0, items: groups[$0] ?? []) }
    }

    private var trimmedKBQuery: String { kbQuery.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        applyDialogsAndImporters(applySheets(libraryScrollBody))
    }

    private var libraryScrollBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                ScreenHeading(
                    title: "资源库",
                    action: segment == .knowledge ? { kbImportChooser = true; Haptics.selection() } : nil,
                    icon: "plus"
                )
                Picker("资源库分区", selection: $segment) {
                    ForEach(Segment.allCases, id: \.self) { option in
                        Text(option.label).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)

                if let kbToast {
                    toastBanner(kbToast)
                }

                if segment == .creations {
                    creationsContent
                } else {
                    knowledgeContent
                }
            }
            .padding(.top, 174)
            .padding(.bottom, 24)
        }
        .refreshable {
            if segment == .creations { await loadCreations() }
            else { await loadKnowledge() }
        }
        .task { await loadCreations() }
        .task(id: "\(segment == .knowledge)|\(kbCollection)|\(kbQuery)") {
            guard segment == .knowledge else { return }
            if !trimmedKBQuery.isEmpty {
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            }
            await loadKnowledge()
        }
    }

    private func toastBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(CompanionPalette.primary)
            Text(text)
                .font(.subheadline)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button { self.kbToast = nil } label: {
                Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }.buttonStyle(.plain)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(CompanionPalette.border))
        .padding(.horizontal, 16)
    }

    private func applySheets<Content: View>(_ content: Content) -> some View {
        content
            .background {
                ZStack {
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .fullScreenCover(item: $viewing) { destination in
                            MediaViewer(destination: destination) {
                                Task { await loadCreations() }
                            }
                        }
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .sheet(item: $selectedHit) { hit in
                            KnowledgeHitDetailSheet(hit: hit, query: trimmedKBQuery) { prompt, quote in
                                store.composeDraft(prompt, quote: quote)
                                selectedHit = nil
                            }
                        }
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .sheet(item: $readingDoc) { doc in
                            KnowledgeDocumentReaderSheet(
                                document: doc,
                                collections: knowledge.collections,
                                onChanged: {
                                    Task { await loadKnowledge() }
                                    showToast("已更新知识库文档")
                                },
                                onQuoteAsk: { prompt, quote in
                                    store.composeDraft(prompt, quote: quote)
                                    readingDoc = nil
                                }
                            )
                            .environmentObject(store)
                        }
                    Color.clear
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                        .sheet(isPresented: $kbURLImporting) {
                            KnowledgeURLImportSheet(
                                initialCollection: kbCollection.isEmpty ? "默认" : kbCollection,
                                collections: knowledge.collections,
                                listCollection: kbCollection.isEmpty ? nil : kbCollection
                            ) { updatedPayload, addedTitle, deduplicated in
                                applyKnowledge(updatedPayload)
                                if !trimmedKBQuery.isEmpty {
                                    Task { await loadKnowledge() }
                                }
                                Haptics.selection()
                                showToast(deduplicated ? "已刷新网页「\(addedTitle)」" : "已抓取网页「\(addedTitle)」入知识库")
                            }
                            .environmentObject(store)
                        }
                }
            }
    }

    private func applyDialogsAndImporters<Content: View>(_ content: Content) -> some View {
        content
            .background {
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .fileImporter(
                        isPresented: $kbImporting,
                        allowedContentTypes: [.pdf, .plainText, .html, .json, .sourceCode, .spreadsheet, .presentation, .data, .item],
                        allowsMultipleSelection: true
                    ) { result in
                        Task { await importKnowledgeFiles(result) }
                    }
            }
            .confirmationDialog("导入到知识库", isPresented: $kbImportChooser, titleVisibility: .visible) {
                Button("选择本地文件") { kbImporting = true }
                Button("粘贴网页链接入库") { kbURLImporting = true }
                Button("取消", role: .cancel) { }
            }
            .confirmationDialog(
                "从知识库删除「\(deletingDoc?.title ?? "")」？",
                isPresented: Binding(get: { deletingDoc != nil }, set: { if !$0 { deletingDoc = nil } }),
                titleVisibility: .visible
            ) {
                Button("删除", role: .destructive) {
                    if let doc = deletingDoc {
                        deletingDoc = nil
                        Task { await deleteKnowledge(doc) }
                    }
                }
            } message: {
                Text("删除后该文档的所有索引片段将被移除，无法撤销。")
            }
    }

    // MARK: - 作品归档

    @ViewBuilder private var creationsContent: some View {
        let all = items
        let days = byDay
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(filters.filter { $0.0 != "audio" || (resource.payload["counts"]["audio"].intValue ?? 0) > 0 }, id: \.0) { option in
                    let count = option.0 == "all" ? all.count : (resource.payload["counts"][option.0].intValue ?? 0)
                    Button { filter = option.0; Haptics.selection() } label: {
                        HStack(spacing: 4) { Text(option.1); if count > 0 { Text("\(count)").opacity(0.6) } }
                            .font(.system(size: 14)).padding(.horizontal, 15).frame(minHeight: 38)
                            .foregroundStyle(filter == option.0 ? CompanionPalette.background : Color.primary)
                            .background(filter == option.0 ? Color.primary : CompanionPalette.surface, in: Capsule())
                    }.buttonStyle(.plain).accessibilityAddTraits(filter == option.0 ? .isSelected : [])
                }
            }.padding(.horizontal, 16)
        }
        if let error = resource.error { ResourceErrorView(message: error, retry: { Task { await loadCreations() } }) }
        if resource.busy && !resource.hasLoaded { ProgressView("正在读取…").frame(maxWidth: .infinity).padding(20) }
        if resource.hasLoaded && days.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: "square.grid.2x2").font(.system(size: 44)).foregroundStyle(.secondary)
                Text("还没有作品").font(.headline)
                Text("做好的图片、视频和文档都在这里").foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity).padding(32)
        }
        ForEach(days) { section in
            let day = section.day
            let group = section.items
            let mediaItems = group.filter {
                let kind = $0["kind"].stringValue
                let name = $0["name"].nonemptyString ?? $0.title
                let url = $0["url"].stringValue
                return (kind == "image" || kind == "video") && !FileKinds.isSVG(name: name, url: url)
            }
            let docItems = group.filter { item in
                !mediaItems.contains { $0.id == item.id }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text(day).font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary).padding(.horizontal, 20)
                if !mediaItems.isEmpty {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 3), spacing: 4) {
                        ForEach(mediaItems) { item in
                            Button { open(item) } label: {
                                GeometryReader { geometry in
                                    ZStack(alignment: .bottomLeading) {
                                        CompanionPalette.surface
                                        if item["kind"].stringValue == "image" {
                                            RemotePicture(path: item["url"].stringValue + "?thumb=1", baseURL: store.baseURL, maxPixel: 450)
                                                .frame(width: geometry.size.width, height: geometry.size.height).clipped()
                                        } else {
                                            LibraryVideoThumbnail(path: item["url"].stringValue, baseURL: store.baseURL)
                                            Label(item.title, systemImage: "play.fill").font(.system(size: 10)).lineLimit(2).foregroundStyle(.white)
                                                .padding(6).frame(maxWidth: .infinity, alignment: .leading).background(.black.opacity(0.5))
                                        }
                                    }.clipShape(RoundedRectangle(cornerRadius: 7))
                                }.aspectRatio(1, contentMode: .fit)
                            }.buttonStyle(.plain).accessibilityLabel("打开\(item.title)").contextMenu { creationMenu(item) }
                        }
                    }.padding(.horizontal, 16)
                }
                ForEach(docItems) { item in
                    let name = item["name"].nonemptyString ?? item.title
                    let kind = FileKind.of(name)
                    let versionCount = item["version_count"].intValue ?? 0
                    Button { open(item) } label: {
                        HStack(spacing: 12) {
                            FileBadge(name: name, kind: kind, size: 34)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(item.title).font(.system(size: 15, weight: .medium)).lineLimit(2)
                                    if versionCount > 0 {
                                        Text("v\(versionCount + 1)")
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .foregroundStyle(CompanionPalette.primary)
                                            .padding(.horizontal, 6).padding(.vertical, 2)
                                            .background(CompanionPalette.primary.opacity(0.13), in: Capsule())
                                    }
                                }
                                Text(FileKinds.subtitle(kind, pages: nil, bytes: item["size"].intValue)).font(.caption).foregroundStyle(.secondary)
                            }.frame(maxWidth: .infinity, alignment: .leading)
                        }.padding(12).background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
                    }.buttonStyle(.plain).contextMenu { creationMenu(item) }.padding(.horizontal, 16)
                }
            }
        }
    }

    // MARK: - 知识库 (Knowledge Vault)

    @ViewBuilder private var knowledgeContent: some View {
        VStack(alignment: .leading, spacing: 14) {
            // Stats + upload bar
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(knowledge.stats.docCount) 篇文档 · \(knowledge.stats.chunkCount) 个片段")
                        .font(.system(size: 15, weight: .semibold))
                    Text(knowledge.stats.totalBytes > 0
                         ? "已索引 " + ByteCountFormatter.string(fromByteCount: Int64(knowledge.stats.totalBytes), countStyle: .file)
                         : "上传 PDF、Markdown、Office 或代码文档")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Menu {
                    Button("选择本地文件", systemImage: "doc.badge.plus") {
                        kbImporting = true
                        Haptics.selection()
                    }
                    Button("粘贴网页链接入库", systemImage: "globe") {
                        kbURLImporting = true
                        Haptics.selection()
                    }
                } label: {
                    HStack(spacing: 5) {
                        if kbUploading { ProgressView().controlSize(.mini).tint(CompanionPalette.primaryText) }
                        else { Image(systemName: "plus.circle.fill").font(.system(size: 13, weight: .semibold)) }
                        Text(kbUploading ? "导入中…" : "导入知识")
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 38)
                    .background(CompanionPalette.primary, in: Capsule())
                    .foregroundStyle(CompanionPalette.primaryText)
                }
                .disabled(kbUploading || !store.connected)
                .accessibilityLabel("导入文档或网页到知识库")
            }
            .padding(14)
            .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(CompanionPalette.border))
            .padding(.horizontal, 16)

            // Search bar
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索知识库片段、标题或关键词", text: $kbQuery)
                    .submitLabel(.search)
                    .accessibilityLabel("搜索知识库")
                if kbBusy && kbLoaded {
                    ProgressView().controlSize(.mini)
                } else if !kbQuery.isEmpty {
                    Button { kbQuery = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                    }.buttonStyle(.plain).accessibilityLabel("清除搜索")
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 42)
            .background(CompanionPalette.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(CompanionPalette.border))
            .padding(.horizontal, 16)

            // Collection filter pills
            if !knowledge.collections.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        let totalAll = knowledge.collectionCounts.values.reduce(0, +)
                        collectionChip(title: "全部", value: "", count: totalAll > 0 ? totalAll : knowledge.stats.docCount)
                        ForEach(knowledge.collections, id: \.self) { col in
                            collectionChip(title: col, value: col, count: knowledge.collectionCounts[col] ?? 0)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            if let kbError {
                ResourceErrorView(message: kbError) { Task { await loadKnowledge() } }
            } else if kbBusy && !kbLoaded {
                ProgressView("正在读取知识库…").frame(maxWidth: .infinity).padding(20)
            } else if !trimmedKBQuery.isEmpty {
                knowledgeHitsList
            } else {
                knowledgeDocumentsList
            }
        }
    }

    private func collectionChip(title: String, value: String, count: Int) -> some View {
        let active = kbCollection == value
        return Button {
            kbCollection = value
            Haptics.selection()
        } label: {
            HStack(spacing: 4) {
                Text(title)
                if count > 0 { Text("\(count)").opacity(0.6) }
            }
            .font(.system(size: 14))
            .padding(.horizontal, 14)
            .frame(minHeight: 36)
            .foregroundStyle(active ? CompanionPalette.background : Color.primary)
            .background(active ? Color.primary : CompanionPalette.surface, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    @ViewBuilder private var knowledgeHitsList: some View {
        let hits = knowledge.hits ?? []
        if hits.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "magnifyingglass").font(.system(size: 36)).foregroundStyle(.secondary)
                Text("没有找到与「\(trimmedKBQuery)」相关的知识片段").font(.subheadline).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            .padding(28)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                Text("命中 \(hits.count) 个知识片段")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 20)
                ForEach(hits) { hit in
                    VStack(alignment: .leading, spacing: 8) {
                        Button { selectedHit = hit; Haptics.selection() } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 6) {
                                    Image(systemName: "books.vertical.fill")
                                        .font(.caption)
                                        .foregroundStyle(CompanionPalette.primary)
                                    Text(hit.title)
                                        .font(.system(size: 15, weight: .semibold))
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    Text(hit.collection)
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 8).padding(.vertical, 3)
                                        .background(CompanionPalette.elevated, in: Capsule())
                                }
                                if !hit.heading.isEmpty {
                                    Text(hit.heading)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Text(highlightedSnippet(hit.snippet, matches: hit.matches))
                                    .font(.system(size: 14))
                                    .lineLimit(4)
                                    .multilineTextAlignment(.leading)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        HStack(spacing: 12) {
                            Spacer()
                            Button {
                                let excerpt = hit.content.isEmpty ? hit.snippet : hit.content
                                let quote = Self.formatKnowledgeQuote(title: hit.title, heading: hit.heading, content: excerpt)
                                let prompt = trimmedKBQuery.isEmpty
                                    ? "请结合《\(hit.title)》的这段内容帮我解读"
                                    : "关于「\(trimmedKBQuery)」，请结合知识库《\(hit.title)》详细说明"
                                store.composeDraft(prompt, quote: quote)
                                Haptics.selection()
                            } label: {
                                Label("引用去提问", systemImage: "quote.bubble")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(CompanionPalette.primary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
                    .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(CompanionPalette.border))
                    .padding(.horizontal, 16)
                }
            }
        }
    }

    @ViewBuilder private var knowledgeDocumentsList: some View {
        if knowledge.documents.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: "books.vertical").font(.system(size: 44)).foregroundStyle(.secondary)
                Text("知识库还是空的").font(.headline)
                Text("导入 PDF、Markdown、Office 或代码文档后，伙伴在回答问题时会自动检索并附带引用。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 300)
            }
            .frame(maxWidth: .infinity)
            .padding(32)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(knowledge.documents) { doc in
                    let kind = FileKind.of(doc.filename)
                    HStack(spacing: 12) {
                        Button {
                            readingDoc = doc
                            Haptics.selection()
                        } label: {
                            HStack(spacing: 12) {
                                FileBadge(name: doc.filename, kind: kind, size: 34)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(doc.title).font(.system(size: 15, weight: .semibold)).foregroundStyle(.primary).lineLimit(2)
                                    HStack(spacing: 6) {
                                        Text(doc.collection)
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(.primary)
                                            .padding(.horizontal, 7).padding(.vertical, 2)
                                            .background(CompanionPalette.elevated, in: Capsule())
                                        if doc.isWebOrigin {
                                            Label("网页抓取", systemImage: "globe")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(CompanionPalette.primary)
                                                .padding(.horizontal, 7).padding(.vertical, 2)
                                                .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                                        }
                                        Text("\(doc.chunkCount) 片段 · \(ByteCountFormatter.string(fromByteCount: Int64(doc.sizeBytes), countStyle: .file))")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    Text("\(doc.originLabel) · \(formatDocDate(doc.updatedAt))")
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                    if let sourceURL = doc.sourceURL {
                                        Text(sourceURL.host ?? sourceURL.absoluteString)
                                            .font(.caption2)
                                            .foregroundStyle(CompanionPalette.primary)
                                            .lineLimit(1)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("阅读知识库文档：\(doc.title)")

                        Menu {
                            Button("阅读全文分块", systemImage: "doc.text.magnifyingglass") {
                                readingDoc = doc
                                Haptics.selection()
                            }
                            if let sourceURL = doc.sourceURL {
                                Button("打开原网页", systemImage: "safari") {
                                    openURL(sourceURL)
                                    Haptics.selection()
                                }
                                Button("重新抓取同步", systemImage: "arrow.clockwise") {
                                    Task { await refreshKnowledgeURL(doc) }
                                }
                            }
                            Button("引用去提问", systemImage: "quote.bubble") {
                                store.composeDraft("请结合知识库里的《\(doc.title)》帮我总结核心要点", quote: "知识库文档：《\(doc.title)》（\(doc.collection)）")
                                Haptics.selection()
                            }
                            Button("删除文档", systemImage: "trash", role: .destructive) {
                                deletingDoc = doc
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 36, height: 40)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("更多操作：\(doc.title)")
                    }
                    .padding(12)
                    .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
                    .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(CompanionPalette.border))
                    .contextMenu {
                        Button("阅读全文分块", systemImage: "doc.text.magnifyingglass") {
                            readingDoc = doc
                        }
                        if let sourceURL = doc.sourceURL {
                            Button("打开原网页", systemImage: "safari") {
                                openURL(sourceURL)
                            }
                            Button("重新抓取同步", systemImage: "arrow.clockwise") {
                                Task { await refreshKnowledgeURL(doc) }
                            }
                        }
                        Button("引用去提问", systemImage: "quote.bubble") {
                            store.composeDraft("请结合知识库里的《\(doc.title)》帮我总结核心要点", quote: "知识库文档：《\(doc.title)》（\(doc.collection)）")
                        }
                        Button("删除文档", systemImage: "trash", role: .destructive) {
                            deletingDoc = doc
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
        }
    }

    // MARK: - Actions & Helpers

    private func loadCreations() async {
        await resource.load("/api/webui/companion/creations", store: store)
    }

    private func loadKnowledge() async {
        kbRequestSeq += 1
        let seq = kbRequestSeq
        kbBusy = true
        kbError = nil
        defer { if seq == kbRequestSeq { kbBusy = false } }
        do {
            let col = kbCollection.isEmpty ? nil : kbCollection
            let q = trimmedKBQuery.isEmpty ? nil : trimmedKBQuery
            let payload = try await store.fetchKnowledge(collection: col, query: q)
            guard seq == kbRequestSeq else { return }
            knowledge = payload
            kbLoaded = true
        } catch is CancellationError { }
        catch {
            guard seq == kbRequestSeq else { return }
            kbError = error.localizedDescription
        }
    }

    /// A mutation's fresh listing: also invalidates any older fetch still in flight.
    private func applyKnowledge(_ payload: KnowledgePayload) {
        kbRequestSeq += 1
        kbBusy = false
        knowledge = payload
        kbLoaded = true
    }

    private func open(_ item: TabRecord) {
        let name = item["name"].nonemptyString ?? item.title
        viewing = MediaDestination(
            item: MediaAttachment(url: item["url"].stringValue, name: name, kind: item["kind"].stringValue),
            baseURL: store.baseURL,
            creationID: item.id,
            versionCount: item["version_count"].intValue ?? 0
        )
    }

    @ViewBuilder private func creationMenu(_ item: TabRecord) -> some View {
        let name = item["name"].nonemptyString ?? item.title
        let url = item["url"].stringValue
        if store.connected && FileKinds.canImportToKnowledge(name: name, url: url) {
            Button("加入知识库", systemImage: "books.vertical.fill") {
                Task { await importCreation(item) }
            }
        }
        Button("从资源库移除", systemImage: "trash", role: .destructive) {
            Task { await resource.change("companion.creations.hide", payload: ["id": .string(item.id)], store: store) }
        }
    }

    private func importCreation(_ item: TabRecord) async {
        do {
            let result = try await store.importCreationToKnowledge(creationID: item.id)
            applyKnowledge(result.payload)
            Haptics.selection()
            showToast(result.deduplicated ? "「\(item.title)」已在知识库中" : "已将「\(item.title)」加入知识库")
        } catch {
            kbError = error.localizedDescription
        }
    }

    private func importKnowledgeFiles(_ result: Result<[URL], Error>) async {
        kbUploading = true
        kbError = nil
        defer { kbUploading = false }
        do {
            let urls = try result.get()
            guard !urls.isEmpty else { return }
            let targetCol = kbCollection.isEmpty ? "默认" : kbCollection
            let activeFilter = kbCollection.isEmpty ? nil : kbCollection
            var importedCount = 0
            var dedupCount = 0
            for url in urls {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                let bytes = try Data(contentsOf: url)
                let res = try await store.uploadKnowledgeFile(
                    data: bytes,
                    filename: url.lastPathComponent,
                    collection: targetCol,
                    listCollection: activeFilter
                )
                applyKnowledge(res.payload)
                if res.deduplicated { dedupCount += 1 }
                else { importedCount += 1 }
            }
            if !kbCollection.isEmpty || !trimmedKBQuery.isEmpty {
                await loadKnowledge()
            }
            Haptics.selection()
            if importedCount > 0 && dedupCount > 0 {
                showToast("已导入 \(importedCount) 篇文档（另有 \(dedupCount) 篇已存在）")
            } else if importedCount > 0 {
                showToast("已成功导入 \(importedCount) 篇文档到知识库")
            } else {
                showToast("所选文档已在知识库中，已同步刷新")
            }
        } catch is CancellationError { }
        catch {
            kbError = error.localizedDescription
        }
    }

    private func refreshKnowledgeURL(_ doc: KnowledgeDocument) async {
        guard !doc.sourceRef.isEmpty else { return }
        kbUploading = true
        kbError = nil
        defer { kbUploading = false }
        do {
            let activeFilter = kbCollection.isEmpty ? nil : kbCollection
            let res = try await store.ingestKnowledgeURL(
                url: doc.sourceRef,
                collection: doc.collection,
                title: doc.title,
                replaceExisting: true,
                listCollection: activeFilter
            )
            applyKnowledge(res.payload)
            if !trimmedKBQuery.isEmpty {
                await loadKnowledge()
            }
            Haptics.selection()
            showToast("已重新抓取并同步「\(res.addedTitle)」")
        } catch {
            kbError = error.localizedDescription
        }
    }

    private func deleteKnowledge(_ doc: KnowledgeDocument) async {
        kbBusy = true
        kbError = nil
        defer { kbBusy = false }
        do {
            let col = kbCollection.isEmpty ? nil : kbCollection
            applyKnowledge(try await store.deleteKnowledgeDocument(id: doc.id, listCollection: col))
            if !trimmedKBQuery.isEmpty {
                await loadKnowledge()
            }
            Haptics.selection()
            showToast("已删除「\(doc.title)」")
        } catch {
            kbError = error.localizedDescription
        }
    }

    private func showToast(_ text: String) {
        kbToast = text
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(3.5))
            if kbToast == text { kbToast = nil }
        }
    }

    private func highlightedSnippet(_ text: String, matches: [[Int]]) -> AttributedString {
        SearchHighlight.styled(text, matches: matches, fallbackQuery: trimmedKBQuery)
    }

    private func formatDocDate(_ seconds: Double) -> String {
        guard seconds > 0 else { return "" }
        let date = Date(timeIntervalSince1970: seconds)
        if Calendar.current.isDateInToday(date) { return "今天 " + date.formatted(date: .omitted, time: .shortened) }
        return date.formatted(.dateTime.month().day())
    }

    nonisolated static func formatKnowledgeQuote(title: String, heading: String, content: String) -> String {
        let header = heading.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "《\(title)》"
            : "《\(title)》· \(heading.trimmingCharacters(in: .whitespacesAndNewlines))"
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        let snippet = trimmed.count > 360 ? String(trimmed.prefix(360)) + "…" : trimmed
        return snippet.isEmpty ? header : "\(header)\n\(snippet)"
    }
}

@MainActor
private struct KnowledgeHitDetailSheet: View {
    let hit: KnowledgeSearchHit
    let query: String
    var onAsk: (String, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        Label(hit.collection, systemImage: "books.vertical.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CompanionPalette.primary)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                        Text("片段 #\(hit.chunkIndex + 1)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    Text(hit.title).font(.title3.weight(.semibold))
                    if !hit.heading.isEmpty {
                        Text(hit.heading).font(.subheadline).foregroundStyle(.secondary)
                    }
                    Divider()
                    Text(hit.content.isEmpty ? hit.snippet : hit.content)
                        .font(.body)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(20)
            }
            .background(CompanionPalette.background)
            .navigationTitle("知识片段")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItemGroup(placement: .primaryAction) {
                    Button {
                        UIPasteboard.general.string = hit.content.isEmpty ? hit.snippet : hit.content
                        Haptics.selection()
                        copied = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                    .accessibilityLabel("复制片段")
                    Button("引用去提问") {
                        let bodyText = hit.content.isEmpty ? hit.snippet : hit.content
                        let quote = LibraryScreen.formatKnowledgeQuote(title: hit.title, heading: hit.heading, content: bodyText)
                        let base = query.isEmpty ? "请结合《\(hit.title)》的这段内容帮我解读" : "关于「\(query)」，请结合知识库《\(hit.title)》详细说明"
                        onAsk(base, quote)
                        dismiss()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
    }
}

/// Full chunked reader sheet for a Knowledge Vault document (`companion.knowledge.change` `{action: "read", id}`).
@MainActor
struct KnowledgeDocumentReaderSheet: View {
    let document: KnowledgeDocument
    var collections: [String] = []
    var onChanged: () -> Void = {}
    var onQuoteAsk: (String, String) -> Void
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @State private var detail: KnowledgeDocumentDetail?
    @State private var loading = false
    @State private var error: String?
    @State private var filterText = ""
    @State private var copiedChunkIndex: Int?
    @State private var safari: SafariDestination?
    @State private var editing = false

    private var activeDoc: KnowledgeDocument { detail?.document ?? document }
    private var chunks: [KnowledgeChunk] { detail?.chunks ?? [] }
    private var filteredChunks: [KnowledgeChunk] {
        let q = filterText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return chunks }
        return chunks.filter {
            $0.heading.localizedCaseInsensitiveContains(q) || $0.content.localizedCaseInsensitiveContains(q)
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    headerCard
                    if chunks.count > 3 {
                        chunkFilterBar
                    }
                    if loading && detail == nil {
                        ProgressView("正在读取文档分块…")
                            .frame(maxWidth: .infinity)
                            .padding(28)
                    } else if let error {
                        ResourceErrorView(message: error) { Task { await loadDocument() } }
                    } else if filteredChunks.isEmpty {
                        Text(chunks.isEmpty ? "该文档暂无可阅读的文本片段。" : "没有匹配「\(filterText)」的片段。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                            .padding(28)
                    } else {
                        ForEach(filteredChunks) { chunk in
                            chunkCard(chunk)
                        }
                    }
                }
                .padding(16)
            }
            .background(CompanionPalette.background)
            .navigationTitle(activeDoc.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("编辑") {
                        Haptics.selection()
                        editing = true
                    }
                    .disabled(detail == nil || !store.connected)
                    .accessibilityLabel("编辑文档标题、分组与正文")
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("引用去提问") {
                        let firstText = chunks.first?.content ?? ""
                        let quote = LibraryScreen.formatKnowledgeQuote(title: activeDoc.title, heading: chunks.first?.heading ?? "", content: firstText)
                        onQuoteAsk("请结合知识库《\(activeDoc.title)》帮我梳理重点", quote)
                        dismiss()
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
        .background {
            ZStack {
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(item: $safari) { InAppBrowser(url: $0.url).presentationDragIndicator(.visible) }
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(isPresented: $editing) { editorSheet }
            }
        }
        .task(id: document.id) { await loadDocument() }
    }

    @ViewBuilder private var editorSheet: some View {
        KnowledgeDocumentEditorSheet(
            document: activeDoc,
            content: detail?.content,
            editable: detail?.editable ?? false,
            collections: collections
        ) { _ in
            Task { await loadDocument() }
            onChanged()
        }
        .environmentObject(store)
    }

    private var headerCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Label(activeDoc.collection, systemImage: "books.vertical.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CompanionPalette.primary)
                    .padding(.horizontal, 9).padding(.vertical, 4)
                    .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                if activeDoc.isWebOrigin {
                    Label("网页抓取", systemImage: "globe")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CompanionPalette.primary)
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .background(CompanionPalette.primary.opacity(0.10), in: Capsule())
                }
                Text("\(max(activeDoc.chunkCount, chunks.count)) 个片段")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                if activeDoc.sizeBytes > 0 {
                    Text(ByteCountFormatter.string(fromByteCount: Int64(activeDoc.sizeBytes), countStyle: .file))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            if let sourceURL = activeDoc.sourceURL {
                Button {
                    Haptics.selection()
                    safari = SafariDestination(url: sourceURL)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "safari")
                            .font(.caption)
                        Text(sourceURL.absoluteString)
                            .font(.caption)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Image(systemName: "arrow.up.right")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(CompanionPalette.primary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(CompanionPalette.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("打开原网页链接")
            } else {
                Text(activeDoc.filename)
                    .font(.caption)
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(CompanionPalette.border))
    }

    private var chunkFilterBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("筛选本文档片段", text: $filterText)
                .accessibilityLabel("筛选文档片段")
            if !filterText.isEmpty {
                Button { filterText = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除筛选")
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 38)
        .background(CompanionPalette.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(CompanionPalette.border))
    }

    private func chunkCard(_ chunk: KnowledgeChunk) -> some View {
        let copied = copiedChunkIndex == chunk.chunkIndex
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("片段 #\(chunk.chunkIndex + 1)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CompanionPalette.primary)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                if !chunk.heading.isEmpty {
                    Text(chunk.heading)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
            }

            Text(chunk.content)
                .font(.system(size: 14.5))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 10) {
                Button {
                    UIPasteboard.general.string = chunk.content
                    Haptics.selection()
                    copiedChunkIndex = chunk.chunkIndex
                    let current = chunk.chunkIndex
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        if copiedChunkIndex == current { copiedChunkIndex = nil }
                    }
                } label: {
                    Label(copied ? "已复制" : "复制片段", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(CompanionPalette.elevated, in: Capsule())
                }
                .buttonStyle(.plain)

                Spacer()

                Button {
                    let quote = LibraryScreen.formatKnowledgeQuote(title: activeDoc.title, heading: chunk.heading, content: chunk.content)
                    onQuoteAsk("请结合这段内容帮我解读：", quote)
                    Haptics.selection()
                    dismiss()
                } label: {
                    Label("引用去提问", systemImage: "quote.bubble")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CompanionPalette.primaryText)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(CompanionPalette.primary, in: Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CompanionPalette.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(CompanionPalette.border))
    }

    private func loadDocument() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            detail = try await store.readKnowledgeDocument(id: document.id)
        } catch is CancellationError { }
        catch {
            self.error = error.localizedDescription
        }
    }
}

/// Sheet for pasting an `http(s)://` webpage URL to fetch, convert to Markdown/text, and index into Knowledge Vault.
@MainActor
private struct KnowledgeURLImportSheet: View {
    let initialCollection: String
    let collections: [String]
    let listCollection: String?
    var onImported: (KnowledgePayload, String, Bool) -> Void

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @State private var urlText = ""
    @State private var titleText = ""
    @State private var collectionText = "默认"
    @State private var busy = false
    @State private var error: String?

    private var trimmedURL: String { urlText.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var isValidURL: Bool {
        guard let parsed = URL(string: trimmedURL),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = parsed.host, !host.isEmpty else { return false }
        return true
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://example.com/article", text: $urlText)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { if isValidURL && !busy { Task { await submit() } } }
                        .accessibilityLabel("网页链接地址")
                    Button {
                        if let clip = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines), !clip.isEmpty {
                            urlText = clip
                            error = nil
                            Haptics.selection()
                        }
                    } label: {
                        Label("从剪贴板粘贴链接", systemImage: "doc.on.clipboard")
                    }
                    .disabled(busy)
                } header: {
                    Text("网页链接")
                } footer: {
                    Text("支持公开网页、技术文档、博客文章或在线 PDF；抓取后会按段落自动切片索引，并记住原文链接以便同步更新。")
                }

                Section("标题与分组（选填）") {
                    TextField("留空自动提取网页标题", text: $titleText)
                        .accessibilityLabel("自定义文档标题")
                    TextField("知识库分组", text: $collectionText)
                        .accessibilityLabel("知识库分组名称")
                    if !collections.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(collections, id: \.self) { col in
                                    Button(col) {
                                        collectionText = col
                                        Haptics.selection()
                                    }
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(collectionText == col ? CompanionPalette.primary.opacity(0.18) : CompanionPalette.elevated, in: Capsule())
                                    .foregroundStyle(collectionText == col ? CompanionPalette.primary : Color.primary)
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    Button {
                        Task { await submit() }
                    } label: {
                        HStack(spacing: 8) {
                            if busy { ProgressView().controlSize(.small) }
                            Text(busy ? "正在抓取并索引网页…" : "抓取并入库")
                                .fontWeight(.semibold)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .disabled(!isValidURL || busy || !store.connected)
                }
            }
            .navigationTitle("粘贴网页链接入库")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .tint(CompanionPalette.primary)
        .onAppear {
            collectionText = initialCollection.isEmpty ? "默认" : initialCollection
        }
    }

    private func submit() async {
        guard isValidURL, !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let cleanTitle = titleText.trimmingCharacters(in: .whitespacesAndNewlines)
            let result = try await store.ingestKnowledgeURL(
                url: trimmedURL,
                collection: collectionText,
                title: cleanTitle.isEmpty ? nil : cleanTitle,
                replaceExisting: true,
                listCollection: listCollection
            )
            onImported(result.payload, result.addedTitle, result.deduplicated)
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

@MainActor
private struct LibraryVideoThumbnail: View {
    let path: String
    let baseURL: URL?
    @State private var image: UIImage?
    var body: some View {
        Group {
            if let image { Image(uiImage: image).resizable().scaledToFill() }
            else { Image(systemName: "play.rectangle").font(.largeTitle).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity) }
        }.clipped().task(id: path) {
            guard let url = resolvedURL(path, baseURL: baseURL) else { return }
            let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 360, height: 360)
            do { let result = try await generator.image(at: CMTime(seconds: 0.1, preferredTimescale: 600)); image = UIImage(cgImage: result.image) }
            catch { }
        }
    }
}
