import Foundation

private final class FormatterBox: @unchecked Sendable {
    private let lock = NSLock()
    private let precise: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private let plain = ISO8601DateFormatter()
    private let monthDay: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "M月d日"
        return formatter
    }()
    private let yearMonthDay: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "yyyy年M月d日"
        return formatter
    }()

    func parseISO8601(_ text: String) -> Date? {
        lock.lock()
        defer { lock.unlock() }
        return precise.date(from: text) ?? plain.date(from: text)
    }

    func formatDay(_ date: Date, sameYear: Bool) -> String {
        lock.lock()
        defer { lock.unlock() }
        return (sameYear ? monthDay : yearMonthDay).string(from: date)
    }
}

/// Tolerant list projection shared by feature screens. Nulls and malformed rows never poison a list.
struct TabRecord: Identifiable, Equatable {
    let id: String
    let value: JSONValue
    subscript(_ key: String) -> JSONValue { value[key] }
    var title: String { value["title"].nonemptyString ?? value["name"].nonemptyString ?? "未命名" }
}

enum TabRecords {
    static func items(_ payload: JSONValue, key: String, identity: String = "id") -> [TabRecord] {
        var seen = Set<String>()
        return payload[key].array.compactMap { row in
            guard !row.object.isEmpty, let id = row[identity].nonemptyString, seen.insert(id).inserted else { return nil }
            return TabRecord(id: id, value: row)
        }
    }

    // Formatters are slow to make and these run for every row on every redraw: made once, lock-guarded.
    private static let formatters = FormatterBox()

    static func date(_ value: JSONValue) -> Date? {
        if let ms = value.doubleValue { return Date(timeIntervalSince1970: ms / 1_000) }
        guard let text = value.nonemptyString else { return nil }
        return formatters.parseISO8601(text)
    }

    static func day(_ value: JSONValue) -> String {
        guard let date = date(value) else { return "其他日期" }
        if Calendar.current.isDateInToday(date) { return "今天" }
        if Calendar.current.isDateInYesterday(date) { return "昨天" }
        let sameYear = Calendar.current.component(.year, from: date) == Calendar.current.component(.year, from: Date())
        return formatters.formatDay(date, sameYear: sameYear)
    }

    static func ago(_ value: JSONValue) -> String {
        guard let date = date(value) else { return "" }
        let minutes = max(0, Int(Date().timeIntervalSince(date) / 60))
        if minutes < 1 { return "刚刚" }
        if minutes < 60 { return "\(minutes)分钟" }
        if minutes < 1_440 { return "\(minutes / 60)小时" }
        return "\(minutes / 1_440)天"
    }
}

/// One indexed document stored in the personal Knowledge Vault (`GET /api/webui/companion/knowledge`).
struct KnowledgeDocument: Identifiable, Codable, Equatable, Sendable {
    var id: String
    var title: String
    var filename: String
    var collection: String
    var mime: String
    var sizeBytes: Int
    var charCount: Int
    var chunkCount: Int
    var origin: String
    var sourceRef: String
    var createdAt: Double
    var updatedAt: Double

    var originLabel: String {
        let lower = origin.lowercased()
        if lower == "url" || lower == "web" { return "网页抓取" }
        if lower == "creation" || lower.hasPrefix("creation:") { return "作品导入" }
        if lower == "local" { return "本地导入" }
        return "上传"
    }

    var sourceURL: URL? {
        let trimmed = sourceRef.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let parsed = URL(string: trimmed),
              let scheme = parsed.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = parsed.host, !host.isEmpty else { return nil }
        return parsed
    }

    var isWebOrigin: Bool {
        let lower = origin.lowercased()
        return lower == "url" || lower == "web" || sourceURL != nil
    }

    init(id: String, title: String, filename: String, collection: String = "默认", mime: String = "text/plain",
         sizeBytes: Int = 0, charCount: Int = 0, chunkCount: Int = 0, origin: String = "upload",
         sourceRef: String = "", createdAt: Double = 0, updatedAt: Double = 0) {
        self.id = id
        self.title = title
        self.filename = filename
        self.collection = collection
        self.mime = mime
        self.sizeBytes = sizeBytes
        self.charCount = charCount
        self.chunkCount = chunkCount
        self.origin = origin
        self.sourceRef = sourceRef
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    init(json: JSONValue) {
        let filename = json["filename"].nonemptyString ?? "未命名文档"
        self.init(
            id: json["id"].nonemptyString ?? UUID().uuidString,
            title: json["title"].nonemptyString ?? filename,
            filename: filename,
            collection: json["collection"].nonemptyString ?? "默认",
            mime: json["mime"].nonemptyString ?? "text/plain",
            sizeBytes: json["size_bytes"].intValue ?? json["sizeBytes"].intValue ?? 0,
            charCount: json["char_count"].intValue ?? json["charCount"].intValue ?? 0,
            chunkCount: json["chunk_count"].intValue ?? json["chunkCount"].intValue ?? 0,
            origin: json["origin"].nonemptyString ?? "upload",
            sourceRef: json["source_ref"].nonemptyString ?? json["sourceRef"].nonemptyString ?? "",
            createdAt: json["created_at"].doubleValue ?? json["createdAt"].doubleValue ?? 0,
            updatedAt: json["updated_at"].doubleValue ?? json["updatedAt"].doubleValue ?? 0
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// One FTS5/hybrid search hit from the Knowledge Vault.
struct KnowledgeSearchHit: Identifiable, Codable, Equatable, Sendable {
    var docId: String
    var title: String
    var filename: String
    var collection: String
    var chunkIndex: Int
    var heading: String
    var snippet: String
    var content: String
    var score: Double
    var matches: [[Int]]

    var id: String { "\(docId)#\(chunkIndex)" }

    init(docId: String, title: String, filename: String, collection: String = "默认", chunkIndex: Int = 0,
         heading: String = "", snippet: String = "", content: String = "", score: Double = 0, matches: [[Int]] = []) {
        self.docId = docId
        self.title = title
        self.filename = filename
        self.collection = collection
        self.chunkIndex = chunkIndex
        self.heading = heading
        self.snippet = snippet
        self.content = content
        self.score = score
        self.matches = matches
    }

    init(json: JSONValue) {
        let parsedMatches: [[Int]] = json["matches"].array.compactMap { entry in
            let pair = entry.array
            guard pair.count >= 2, let start = pair[0].intValue, let end = pair[1].intValue, end > start else { return nil }
            return [start, end]
        }
        let filename = json["filename"].nonemptyString ?? ""
        self.init(
            docId: json["doc_id"].nonemptyString ?? json["docId"].nonemptyString ?? "",
            title: json["title"].nonemptyString ?? (filename.isEmpty ? "知识片段" : filename),
            filename: filename,
            collection: json["collection"].nonemptyString ?? "默认",
            chunkIndex: json["chunk_index"].intValue ?? json["chunkIndex"].intValue ?? 0,
            heading: json["heading"].stringValue,
            snippet: json["snippet"].nonemptyString ?? json["content"].stringValue,
            content: json["content"].nonemptyString ?? json["snippet"].stringValue,
            score: json["score"].doubleValue ?? 0,
            matches: parsedMatches
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

struct KnowledgeStats: Codable, Equatable, Sendable {
    var docCount: Int
    var chunkCount: Int
    var totalBytes: Int

    init(docCount: Int = 0, chunkCount: Int = 0, totalBytes: Int = 0) {
        self.docCount = docCount
        self.chunkCount = chunkCount
        self.totalBytes = totalBytes
    }

    init(json: JSONValue) {
        self.init(
            docCount: json["doc_count"].intValue ?? json["docCount"].intValue ?? 0,
            chunkCount: json["chunk_count"].intValue ?? json["chunkCount"].intValue ?? 0,
            totalBytes: json["total_bytes"].intValue ?? json["totalBytes"].intValue ?? 0
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

struct KnowledgePayload: Codable, Equatable, Sendable {
    var documents: [KnowledgeDocument]
    var collections: [String]
    var collectionCounts: [String: Int]
    var stats: KnowledgeStats
    var hits: [KnowledgeSearchHit]?

    init(documents: [KnowledgeDocument] = [], collections: [String] = [],
         collectionCounts: [String: Int] = [:], stats: KnowledgeStats = KnowledgeStats(),
         hits: [KnowledgeSearchHit]? = nil) {
        self.documents = documents
        self.collections = collections
        self.collectionCounts = collectionCounts
        self.stats = stats
        self.hits = hits
    }

    init(json: JSONValue) {
        let docs = json["documents"].records.map(KnowledgeDocument.init(json:))
        let cols = json["collections"].array.compactMap(\.nonemptyString)
        var counts: [String: Int] = [:]
        for (key, value) in json["collection_counts"].object {
            if let count = value.intValue { counts[key] = count }
        }
        let stats = KnowledgeStats(json: json["stats"])
        let parsedHits: [KnowledgeSearchHit]?
        if case .array = json["hits"] {
            parsedHits = json["hits"].records.map(KnowledgeSearchHit.init(json:))
        } else {
            parsedHits = nil
        }
        self.init(documents: docs, collections: cols, collectionCounts: counts, stats: stats, hits: parsedHits)
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// One parsed section chunk returned by `companion.knowledge.change` `{action: "read", id}`.
struct KnowledgeChunk: Identifiable, Codable, Equatable, Sendable {
    var chunkIndex: Int
    var heading: String
    var content: String

    var id: Int { chunkIndex }

    enum CodingKeys: String, CodingKey {
        case chunkIndex = "chunk_index"
        case heading, content
    }

    init(chunkIndex: Int, heading: String = "", content: String = "") {
        self.chunkIndex = chunkIndex
        self.heading = heading
        self.content = content
    }

    init(json: JSONValue, fallbackIndex: Int = 0) {
        self.init(
            chunkIndex: json["chunk_index"].intValue ?? json["chunkIndex"].intValue ?? fallbackIndex,
            heading: json["heading"].stringValue,
            content: json["content"].stringValue
        )
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        chunkIndex = try container.decodeIfPresent(Int.self, forKey: .chunkIndex) ?? 0
        heading = try container.decodeIfPresent(String.self, forKey: .heading) ?? ""
        content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
    }
}

/// Full chunked knowledge document returned by `companion.knowledge.change` `{action: "read", id}`.
struct KnowledgeDocumentDetail: Codable, Equatable, Sendable {
    var document: KnowledgeDocument
    var chunks: [KnowledgeChunk]

    init(document: KnowledgeDocument, chunks: [KnowledgeChunk] = []) {
        self.document = document
        self.chunks = chunks
    }

    init(json: JSONValue) {
        let doc = KnowledgeDocument(json: json["document"])
        let parsedChunks = json["chunks"].records.enumerated().map { offset, row in
            KnowledgeChunk(json: row, fallbackIndex: offset)
        }
        self.init(document: doc, chunks: parsedChunks)
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// One day's aggregated token and cost bucket returned in `GET /api/webui/companion/usage` (`daily[]`).
struct DailyUsageBucket: Identifiable, Codable, Equatable, Sendable {
    var date: String
    var inputTokens: Int
    var cachedTokens: Int
    var outputTokens: Int
    var cost: Double?
    var mediaCost: Double?
    var requests: Int?

    var id: String { date }

    enum CodingKeys: String, CodingKey {
        case date
        case inputTokens = "input_tokens"
        case cachedTokens = "cached_tokens"
        case outputTokens = "output_tokens"
        case cost
        case mediaCost = "media_cost"
        case requests
    }

    /// Non-cached input tokens (clamped >= 0).
    var freshInputTokens: Int { max(0, inputTokens - cachedTokens) }
    var totalTokens: Int { max(0, inputTokens) + max(0, outputTokens) }
    /// Server `cost` already includes `media_cost` when non-null; fall back to `media_cost` only when `cost` is null.
    var combinedCost: Double? {
        if let cost, cost.isFinite { return max(0, cost) }
        if let mediaCost, mediaCost.isFinite, mediaCost > 0 { return mediaCost }
        return nil
    }

    var shortDateLabel: String {
        let parts = date.split(separator: "-")
        if parts.count == 3, let month = Int(parts[1]), let day = Int(parts[2]) {
            return "\(month)/\(day)"
        }
        return date
    }

    init(
        date: String,
        inputTokens: Int = 0,
        cachedTokens: Int = 0,
        outputTokens: Int = 0,
        cost: Double? = nil,
        mediaCost: Double? = nil,
        requests: Int? = nil
    ) {
        self.date = date
        self.inputTokens = max(0, inputTokens)
        self.cachedTokens = max(0, cachedTokens)
        self.outputTokens = max(0, outputTokens)
        self.cost = cost
        self.mediaCost = mediaCost
        self.requests = requests
    }

    init(json: JSONValue) {
        self.init(
            date: json["date"].stringValue,
            inputTokens: json["input_tokens"].intValue ?? 0,
            cachedTokens: json["cached_tokens"].intValue ?? 0,
            outputTokens: json["output_tokens"].intValue ?? 0,
            cost: json["cost"].doubleValue,
            mediaCost: json["media_cost"].doubleValue,
            requests: json["requests"].intValue
        )
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        date = try container.decodeIfPresent(String.self, forKey: .date) ?? ""
        inputTokens = max(0, try container.decodeIfPresent(Int.self, forKey: .inputTokens) ?? 0)
        cachedTokens = max(0, try container.decodeIfPresent(Int.self, forKey: .cachedTokens) ?? 0)
        outputTokens = max(0, try container.decodeIfPresent(Int.self, forKey: .outputTokens) ?? 0)
        cost = try container.decodeIfPresent(Double.self, forKey: .cost)
        mediaCost = try container.decodeIfPresent(Double.self, forKey: .mediaCost)
        requests = try container.decodeIfPresent(Int.self, forKey: .requests)
    }
}

/// Optional Wave 3 analytics extension fields on `GET /api/webui/companion/usage`.
struct UsageSummaryPayload: Codable, Equatable, Sendable {
    var daily: [DailyUsageBucket]?
    var cacheHitRate: Double?
    var cacheSavedCost: Double?

    enum CodingKeys: String, CodingKey {
        case daily
        case cacheHitRate = "cache_hit_rate"
        case cacheSavedCost = "cache_saved_cost"
    }

    init(daily: [DailyUsageBucket]? = nil, cacheHitRate: Double? = nil, cacheSavedCost: Double? = nil) {
        self.daily = daily
        self.cacheHitRate = cacheHitRate
        self.cacheSavedCost = cacheSavedCost
    }

    init(json: JSONValue) {
        let parsedDaily: [DailyUsageBucket]?
        if case .array = json["daily"] {
            parsedDaily = json["daily"].records
                .map(DailyUsageBucket.init(json:))
                .filter { !$0.date.isEmpty }
        } else {
            parsedDaily = nil
        }
        self.init(
            daily: parsedDaily,
            cacheHitRate: json["cache_hit_rate"].doubleValue,
            cacheSavedCost: json["cache_saved_cost"].doubleValue
        )
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        daily = try container.decodeIfPresent([DailyUsageBucket].self, forKey: .daily)
        cacheHitRate = try container.decodeIfPresent(Double.self, forKey: .cacheHitRate)
        cacheSavedCost = try container.decodeIfPresent(Double.self, forKey: .cacheSavedCost)
    }
}

// MARK: - Creations Version History (`companion.creations.versions`)

/// One historical snapshot stored under `.history/` for a creation document or canvas artifact.
struct CreationVersionEntry: Identifiable, Codable, Equatable, Sendable {
    var versionId: String
    var savedAt: String
    var size: Int
    var title: String

    var id: String { versionId }

    enum CodingKeys: String, CodingKey {
        case versionId = "version_id"
        case savedAt = "saved_at"
        case size
        case title
    }

    init(versionId: String, savedAt: String = "", size: Int = 0, title: String = "") {
        self.versionId = versionId
        self.savedAt = savedAt
        self.size = max(0, size)
        self.title = title
    }

    init(json: JSONValue) {
        self.init(
            versionId: json["version_id"].nonemptyString ?? json["versionId"].nonemptyString ?? json["backup"].nonemptyString ?? "",
            savedAt: json["saved_at"].nonemptyString ?? json["savedAt"].nonemptyString ?? "",
            size: json["size"].intValue ?? 0,
            title: json["title"].nonemptyString ?? ""
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// Result of `companion.creations.versions` `{id, action: "list"}`.
struct CreationVersionsPayload: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var updatedAt: String?
    var currentContent: String
    var versions: [CreationVersionEntry]

    enum CodingKeys: String, CodingKey {
        case id, title, versions
        case updatedAt = "updated_at"
        case currentContent = "current_content"
    }

    init(id: String = "", title: String = "", updatedAt: String? = nil, currentContent: String = "", versions: [CreationVersionEntry] = []) {
        self.id = id
        self.title = title
        self.updatedAt = updatedAt
        self.currentContent = currentContent
        self.versions = versions
    }

    init(json: JSONValue) {
        let parsed = json["versions"].records
            .map(CreationVersionEntry.init(json:))
            .filter { !$0.versionId.isEmpty }
        self.init(
            id: json["id"].nonemptyString ?? "",
            title: json["title"].nonemptyString ?? "",
            updatedAt: json["updated_at"].nonemptyString ?? json["updatedAt"].nonemptyString,
            currentContent: json["current_content"].string ?? json["currentContent"].string ?? "",
            versions: parsed
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// Result of `companion.creations.versions` `{id, action: "read", version_id}`.
struct CreationVersionDetail: Codable, Equatable, Sendable {
    var id: String
    var versionId: String
    var savedAt: String
    var title: String
    var content: String
    var currentContent: String

    enum CodingKeys: String, CodingKey {
        case id, title, content
        case versionId = "version_id"
        case savedAt = "saved_at"
        case currentContent = "current_content"
    }

    init(id: String = "", versionId: String = "", savedAt: String = "", title: String = "", content: String = "", currentContent: String = "") {
        self.id = id
        self.versionId = versionId
        self.savedAt = savedAt
        self.title = title
        self.content = content
        self.currentContent = currentContent
    }

    init(json: JSONValue) {
        self.init(
            id: json["id"].nonemptyString ?? "",
            versionId: json["version_id"].nonemptyString ?? json["versionId"].nonemptyString ?? "",
            savedAt: json["saved_at"].nonemptyString ?? json["savedAt"].nonemptyString ?? "",
            title: json["title"].nonemptyString ?? "",
            content: json["content"].string ?? "",
            currentContent: json["current_content"].string ?? json["currentContent"].string ?? ""
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// Result of `companion.creations.versions` `{id, action: "restore", version_id}`.
struct CreationRestoreResult: Codable, Equatable, Sendable {
    var restoredId: String
    var content: String
    var versions: [CreationVersionEntry]

    enum CodingKeys: String, CodingKey {
        case content, versions
        case restoredId = "restored_id"
    }

    init(restoredId: String = "", content: String = "", versions: [CreationVersionEntry] = []) {
        self.restoredId = restoredId
        self.content = content
        self.versions = versions
    }

    init(json: JSONValue) {
        let parsed = json["versions"].records
            .map(CreationVersionEntry.init(json:))
            .filter { !$0.versionId.isEmpty }
        self.init(
            restoredId: json["restored_id"].nonemptyString ?? json["restoredId"].nonemptyString ?? "",
            content: json["content"].string ?? "",
            versions: parsed
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// Lightweight line-level diff for comparing a creation snapshot against the active version.
struct CreationDiffLine: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case unchanged
        case added
        case removed
    }

    let id: Int
    let kind: Kind
    let oldLine: Int?
    let newLine: Int?
    let text: String
}

struct CreationTextDiff: Equatable, Sendable {
    let lines: [CreationDiffLine]
    let addedCount: Int
    let removedCount: Int
    let truncated: Bool

    var hasChanges: Bool { addedCount > 0 || removedCount > 0 || truncated }

    /// Computes line-level changes transitioning `from` (current) -> `to` (target snapshot).
    nonisolated static func compute(from baseText: String, to targetText: String, maxTotalLines: Int = 1_600) -> CreationTextDiff {
        let normalizedBase = baseText.replacingOccurrences(of: "\r\n", with: "\n")
        let normalizedTarget = targetText.replacingOccurrences(of: "\r\n", with: "\n")
        if normalizedBase == normalizedTarget {
            let lines = normalizedTarget.isEmpty ? [] : normalizedTarget.components(separatedBy: "\n")
            let mapped = lines.enumerated().map { idx, line in
                CreationDiffLine(id: idx, kind: .unchanged, oldLine: idx + 1, newLine: idx + 1, text: line)
            }
            return CreationTextDiff(lines: mapped, addedCount: 0, removedCount: 0, truncated: false)
        }
        let baseLines = normalizedBase.isEmpty ? [] : normalizedBase.components(separatedBy: "\n")
        let targetLines = normalizedTarget.isEmpty ? [] : normalizedTarget.components(separatedBy: "\n")
        if baseLines.count + targetLines.count > maxTotalLines {
            return CreationTextDiff(lines: [], addedCount: targetLines.count, removedCount: baseLines.count, truncated: true)
        }
        let diff = targetLines.difference(from: baseLines)
        var removedOffsets = Set<Int>()
        var insertedOffsets = Set<Int>()
        for change in diff {
            switch change {
            case .remove(let offset, _, _): removedOffsets.insert(offset)
            case .insert(let offset, _, _): insertedOffsets.insert(offset)
            }
        }
        var output: [CreationDiffLine] = []
        output.reserveCapacity(baseLines.count + insertedOffsets.count)
        var oldIdx = 0
        var newIdx = 0
        var rowID = 0
        while oldIdx < baseLines.count || newIdx < targetLines.count {
            if oldIdx < baseLines.count && removedOffsets.contains(oldIdx) {
                output.append(CreationDiffLine(id: rowID, kind: .removed, oldLine: oldIdx + 1, newLine: nil, text: baseLines[oldIdx]))
                oldIdx += 1
                rowID += 1
            } else if newIdx < targetLines.count && insertedOffsets.contains(newIdx) {
                output.append(CreationDiffLine(id: rowID, kind: .added, oldLine: nil, newLine: newIdx + 1, text: targetLines[newIdx]))
                newIdx += 1
                rowID += 1
            } else if oldIdx < baseLines.count && newIdx < targetLines.count {
                output.append(CreationDiffLine(id: rowID, kind: .unchanged, oldLine: oldIdx + 1, newLine: newIdx + 1, text: targetLines[newIdx]))
                oldIdx += 1
                newIdx += 1
                rowID += 1
            } else {
                break
            }
        }
        return CreationTextDiff(lines: output, addedCount: insertedOffsets.count, removedCount: removedOffsets.count, truncated: false)
    }
}

// MARK: - Cross-Session Bookmarks (`GET /api/webui/companion/bookmarks` & `companion.bookmarks.change`)

/// One bookmarked message saved across any conversation.
struct BookmarkItem: Identifiable, Codable, Equatable, Sendable {
    var id: String
    var chatId: String
    var key: String
    var chatTitle: String
    var turnId: String
    var role: String
    var text: String
    var speaker: String
    var note: String
    var tags: [String]
    var messageAtMs: Double
    var createdAtMs: Double
    var updatedAtMs: Double
    var chatExists: Bool

    enum CodingKeys: String, CodingKey {
        case id, key, role, text, speaker, note, tags
        case chatId = "chat_id"
        case chatTitle = "chat_title"
        case turnId = "turn_id"
        case messageAtMs = "message_at_ms"
        case createdAtMs = "created_at_ms"
        case updatedAtMs = "updated_at_ms"
        case chatExists = "chat_exists"
    }

    nonisolated static func normalizedRole(_ raw: String) -> String {
        raw.lowercased() == "user" ? "user" : "assistant"
    }

    nonisolated static func lookupKey(chatID: String, turnID: String, role: String) -> String {
        "\(chatID)|\(turnID)|\(normalizedRole(role))"
    }

    var lookupKey: String {
        Self.lookupKey(chatID: chatId, turnID: turnId, role: role)
    }

    var isUser: Bool { Self.normalizedRole(role) == "user" }

    init(
        id: String,
        chatId: String,
        key: String = "",
        chatTitle: String = "",
        turnId: String,
        role: String = "assistant",
        text: String,
        speaker: String = "",
        note: String = "",
        tags: [String] = [],
        messageAtMs: Double = 0,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0,
        chatExists: Bool = true
    ) {
        self.id = id
        self.chatId = chatId
        self.key = key.isEmpty ? "websocket:\(chatId)" : key
        self.chatTitle = chatTitle
        self.turnId = turnId
        self.role = Self.normalizedRole(role)
        self.text = text
        self.speaker = speaker
        self.note = note
        self.tags = tags
        self.messageAtMs = messageAtMs
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.chatExists = chatExists
    }

    init(json: JSONValue) {
        let chatId = json["chat_id"].nonemptyString ?? json["chatId"].nonemptyString ?? ""
        let key = json["key"].nonemptyString ?? (chatId.isEmpty ? "" : "websocket:\(chatId)")
        let rawExists = json["chat_exists"] == .null ? json["chatExists"] : json["chat_exists"]
        let chatExists = rawExists == .null ? true : rawExists.boolValue
        let parsedTags = json["tags"].array.compactMap(\.nonemptyString)
        self.init(
            id: json["id"].nonemptyString ?? UUID().uuidString,
            chatId: chatId,
            key: key,
            chatTitle: json["chat_title"].nonemptyString ?? json["chatTitle"].nonemptyString ?? "对话",
            turnId: json["turn_id"].nonemptyString ?? json["turnId"].nonemptyString ?? "",
            role: json["role"].nonemptyString ?? "assistant",
            text: json["text"].string ?? json["content"].stringValue,
            speaker: json["speaker"].nonemptyString ?? "",
            note: json["note"].stringValue,
            tags: parsedTags,
            messageAtMs: json["message_at_ms"].doubleValue ?? json["messageAtMs"].doubleValue ?? 0,
            createdAtMs: json["created_at_ms"].doubleValue ?? json["createdAtMs"].doubleValue ?? 0,
            updatedAtMs: json["updated_at_ms"].doubleValue ?? json["updatedAtMs"].doubleValue ?? 0,
            chatExists: chatExists
        )
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}

/// Response envelope from `GET /api/webui/companion/bookmarks` and `companion.bookmarks.change`.
struct BookmarksPayload: Codable, Equatable, Sendable {
    var bookmarks: [BookmarkItem]
    var tags: [String]
    var count: Int

    init(bookmarks: [BookmarkItem] = [], tags: [String] = [], count: Int? = nil) {
        self.bookmarks = bookmarks
        self.tags = tags
        self.count = count ?? bookmarks.count
    }

    init(json: JSONValue) {
        let items = json["bookmarks"].records.map(BookmarkItem.init(json:))
        let tags = json["tags"].array.compactMap(\.nonemptyString)
        let count = json["count"].intValue ?? items.count
        self.init(bookmarks: items, tags: tags, count: count)
    }

    init(from decoder: Decoder) throws {
        self.init(json: try JSONValue(from: decoder))
    }
}
