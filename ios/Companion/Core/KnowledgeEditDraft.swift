import Foundation

/// Edit state of one knowledge document: title, collection and (for text documents) the body.
struct KnowledgeEditDraft: Equatable, Sendable {
    let originalTitle: String
    let originalCollection: String
    /// nil when the document body cannot be edited online (PDF, Office, …).
    let originalContent: String?
    var title: String
    var collection: String
    var content: String

    init(document: KnowledgeDocument, content: String?) {
        originalTitle = document.title
        originalCollection = document.collection
        originalContent = content
        title = document.title
        collection = document.collection
        self.content = content ?? ""
    }

    var cleanTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    var cleanCollection: String { collection.trimmingCharacters(in: .whitespacesAndNewlines) }

    var titleChanged: Bool { cleanTitle != originalTitle }
    var collectionChanged: Bool { cleanCollection != originalCollection }
    var contentChanged: Bool { originalContent != nil && content != originalContent }
    var isDirty: Bool { titleChanged || collectionChanged || contentChanged }

    /// Title and collection must not be blanked out, and an editable body must not be emptied.
    var isValid: Bool {
        guard !cleanTitle.isEmpty, !cleanCollection.isEmpty else { return false }
        if originalContent != nil, content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
        return true
    }

    var canSave: Bool { isDirty && isValid }

    /// Why saving is not possible right now (shown under the form); nil when it is, or when nothing changed.
    var validationMessage: String? {
        if cleanTitle.isEmpty { return "标题不能为空" }
        if cleanCollection.isEmpty { return "分组不能为空" }
        if originalContent != nil, content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "正文不能为空" }
        return nil
    }
}
