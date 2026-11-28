import SwiftUI
import MarkdownUI

@MainActor
struct SkillsSettingsPage: View {
    @EnvironmentObject private var store: CompanionStore
    @StateObject private var resource = SettingsResource("/api/webui/companion/skills")
    @State private var searchQuery = ""
    @State private var showBundled = false
    @State private var teaching = false

    private var trimmedQuery: String { searchQuery.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var learnedRows: [JSONValue] {
        Self.filterSkills(SettingsDecoding.rows(resource.value, key: "learned", id: "name"), query: trimmedQuery)
    }
    private var bundledRows: [JSONValue] {
        Self.filterSkills(SettingsDecoding.rows(resource.value, key: "bundled", id: "name"), query: trimmedQuery)
    }
    private var totalBundledCount: Int { resource.value["bundled"].array.count }

    nonisolated static func filterSkills(_ rows: [JSONValue], query: String) -> [JSONValue] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return rows }
        return rows.filter { row in
            let name = row["name"].stringValue
            let pretty = name.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ")
            let desc = row["description"].stringValue
            return name.localizedCaseInsensitiveContains(needle)
                || pretty.localizedCaseInsensitiveContains(needle)
                || desc.localizedCaseInsensitiveContains(needle)
        }
    }

    var body: some View {
        Form {
            Section {
                Button { teaching = true } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "graduationcap").font(.title2)
                        VStack(alignment: .leading, spacing: 5) {
                            Text("教它一个新技能").font(.headline)
                            Text("在浏览器里亲手做一遍，它记下步骤，以后照着做").font(.subheadline).foregroundStyle(.secondary)
                        }
                        Spacer(); Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    }.foregroundStyle(.primary).padding(.vertical, 7).contentShape(Rectangle())
                }.buttonStyle(.plain)  // a card in plain text colours, as the web's, not a tinted link
                NavigationLink("直接写一个新技能") { SkillDetailSettingsPage(name: "", bundled: false, isNew: true, resource: resource) }
            }
            Section {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索已学会或自带技能", text: $searchQuery)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityLabel("搜索技能列表")
                    if !searchQuery.isEmpty {
                        Button { searchQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("清除技能搜索")
                    }
                }
            }
            SettingsStatus(resource: resource) { Task { await resource.load(store) } }
            Section("它学会的") {
                ForEach(learnedRows, id: \.selfID) { skill in skillLink(skill, bundled: false) }
                if resource.value != .null && learnedRows.isEmpty {
                    Text(trimmedQuery.isEmpty
                         ? "还没有。它把一件事做成后会自己记成技能，你也可以亲手教它。"
                         : "没有找到与「\(trimmedQuery)」匹配的已学会技能。")
                        .foregroundStyle(.secondary)
                }
            }
            Section {
                if trimmedQuery.isEmpty {
                    DisclosureGroup("自带的 \(totalBundledCount) 个", isExpanded: $showBundled) {
                        ForEach(bundledRows, id: \.selfID) { skill in skillLink(skill, bundled: true) }
                    }
                } else {
                    Text("自带技能匹配 \(bundledRows.count) / \(totalBundledCount) 个")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if bundledRows.isEmpty {
                        Text("没有找到与「\(trimmedQuery)」匹配的自带技能。")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(bundledRows, id: \.selfID) { skill in skillLink(skill, bundled: true) }
                    }
                }
            }
        }.settingsStyle("技能").task { await resource.load(store) }.refreshable { await resource.load(store) }
            .fullScreenCover(isPresented: $teaching, onDismiss: { Task { await resource.load(store) } }) {
                NavigationStack {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            Text("打开浏览器，点「接管控制」，再从「···」里选「把接下来的操作教给\(store.companionName)」，亲手做一遍；做完后检查并保存整理出的技能。").font(.subheadline).foregroundStyle(.secondary)
                            ComputerView(openAtOnce: true)
                        }.padding(20)
                    }.navigationTitle("教它做").navigationBarTitleDisplayMode(.inline)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { teaching = false } } }
                }
            }
    }
    private func skillLink(_ skill: JSONValue, bundled: Bool) -> some View {
        NavigationLink { SkillDetailSettingsPage(name: skill["name"].stringValue, bundled: bundled, resource: resource) } label: {
            VStack(alignment: .leading, spacing: 5) {
                Text(skill["name"].stringValue.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " "))
                Text(skill["description"].stringValue).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                if !bundled { Text(SettingsDecoding.date(skill["updated_at"])).font(.caption).foregroundStyle(.secondary) }
            }.padding(.vertical, 5)
        }
    }
}

@MainActor
struct SkillDetailSettingsPage: View {
    nonisolated static let newSkillTemplate = """
    ---
    name: my-skill
    description: 一句话说明这个技能能帮你做什么
    ---

    ## 做什么
    描述适用场景、输入条件与期望交付的结果。

    ## 步骤
    1. 先检查或收集需要的信息
    2. 按步骤执行关键动作
    3. 按清晰的格式整理并回报结果
    """

    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.settingsClose) private var closeSettings
    var name: String
    var bundled: Bool
    var isNew = false
    @ObservedObject var resource: SettingsResource
    @State private var content = ""
    @State private var newName = ""
    @State private var editing = false
    @State private var loading = false
    @State private var confirming = false
    var body: some View {
        Form {
            if isNew { Section("技能名称") { TextField("小写英文和横线", text: $newName).textInputAutocapitalization(.never).autocorrectionDisabled() } }
            if !isNew {
                Section {
                    Button("用一次") { draft("用「\(name)」技能：") }
                    Button("定时做") { draft("每天早上 9 点用「\(name)」技能做一遍") }
                }
            }
            if loading { ProgressView("正在读取…") }
            Section("步骤") {
                if editing || isNew { TextEditor(text: $content).font(.system(.subheadline, design: .monospaced)).frame(minHeight: 320) }
                else { Markdown(content).textSelection(.enabled) }
            }
            SettingsStatus(resource: resource) { Task { await load() } }
            if !bundled {
                if editing || isNew {
                    Button("保存技能") {
                        let finalName = isNew ? newName.trimmingCharacters(in: .whitespacesAndNewlines) : name
                        Task {
                            if await resource.change(store, "companion.skills.change", ["action": .string("save"), "name": .string(finalName), "content": .string(content), "new": .bool(isNew)]) {
                                if isNew { dismiss() } else { editing = false }
                            }
                        }
                    }.disabled(resource.busy || content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (isNew && newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                } else {
                    Button("编辑步骤") { editing = true }
                    Button("删除这个技能", role: .destructive) { confirming = true }.disabled(resource.busy)
                }
            }
        }.settingsStyle(isNew ? "新技能" : name.replacingOccurrences(of: "-", with: " "))
            .onAppear {
                if isNew && content.isEmpty {
                    content = Self.newSkillTemplate
                }
            }
            .task { if !isNew { await load() } }
            .confirmationDialog("删除这个技能？", isPresented: $confirming) {
                Button("删除", role: .destructive) { Task { if await resource.change(store, "companion.skills.change", ["action": .string("delete"), "name": .string(name)]) { dismiss() } } }
            }
    }
    private func load() async {
        loading = true; resource.error = nil
        defer { loading = false }
        do { let reply = try await store.changeResource("companion.skills.change", payload: ["action": .string("read"), "name": .string(name)]); content = reply["content"].stringValue }
        catch { resource.error = error.localizedDescription }
    }
    private func draft(_ text: String) {
        Haptics.selection()
        closeSettings()
        Task {
            if !store.mainChatID.isEmpty { await store.changeChat(store.mainChatID) }
            store.composeDraft(text)
        }
    }
}
