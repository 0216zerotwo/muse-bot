import SwiftUI

struct ConnectionStatusInfo: Equatable, Sendable {
    enum Tone: Equatable, Sendable {
        case ok
        case warning
        case error
        case neutral
    }

    let label: String
    let tone: Tone
    let toolCount: Int?
    let errorDetail: String?
}

@MainActor
struct ConnectionsSettingsPage: View {
    @EnvironmentObject private var store: CompanionStore
    @StateObject private var resource = SettingsResource("/api/settings/mcp-presets")
    @State private var query = ""
    private let groups: [(String, [String])] = [("日常", ["email", "icloud-calendar", "kuaidi100"]), ("出行", ["amap", "train-12306"]), ("替你动手", ["browser", "minimax"]), ("家里", ["home-assistant"])]
    private var presets: [JSONValue] { SettingsDecoding.rows(resource.value, key: "presets", id: "name") }
    private var connected: [JSONValue] { presets.filter(isConnected) }
    private var recommended: Set<String> { Set(groups.flatMap { $0.1 }) }
    private var hasConnecting: Bool { connected.contains { $0["runtime_status"].stringValue == "connecting" } }

    nonisolated static func statusInfo(for service: JSONValue) -> ConnectionStatusInfo {
        let installedOrConfigured = service["installed"].boolValue || service["configured"].boolValue
        guard installedOrConfigured else {
            return ConnectionStatusInfo(label: "连接", tone: .neutral, toolCount: nil, errorDetail: nil)
        }
        let runtime = service["runtime_status"].nonemptyString?.lowercased()
        let status = service["status"].nonemptyString?.lowercased()
        let enabled = service["enabled"].boolValue
        let explicitCount = service["tool_count"].intValue
        let inferredCount = service["tool_names"].array.isEmpty ? nil : service["tool_names"].array.count
        let resolvedCount = explicitCount ?? inferredCount
        let errorDetail = service["error"].nonemptyString

        if runtime == "connected" {
            return ConnectionStatusInfo(label: "已连接", tone: .ok, toolCount: resolvedCount, errorDetail: nil)
        }
        if runtime == "connecting" {
            return ConnectionStatusInfo(label: "连接中", tone: .warning, toolCount: resolvedCount, errorDetail: nil)
        }
        if runtime == "failed" {
            return ConnectionStatusInfo(label: "连接失败", tone: .error, toolCount: resolvedCount, errorDetail: errorDetail)
        }
        if status == "missing_credentials" {
            return ConnectionStatusInfo(label: "缺少凭据", tone: .error, toolCount: resolvedCount, errorDetail: errorDetail ?? "请补充服务所需的凭据")
        }
        if status == "missing_dependency" {
            return ConnectionStatusInfo(label: "缺少依赖", tone: .warning, toolCount: resolvedCount, errorDetail: errorDetail)
        }
        if !enabled {
            return ConnectionStatusInfo(label: "已暂停", tone: .neutral, toolCount: resolvedCount, errorDetail: nil)
        }
        if status == "connected" {
            return ConnectionStatusInfo(label: "已连接", tone: .ok, toolCount: resolvedCount, errorDetail: nil)
        }
        return ConnectionStatusInfo(label: "已配置", tone: .ok, toolCount: resolvedCount, errorDetail: errorDetail)
    }

    var body: some View {
        Form {
            SettingsStatus(resource: resource) { Task { await resource.load(store) } }
            Section("已连接") {
                ForEach(connected, id: \.selfID) { service in serviceLink(service) }
                if resource.value != .null && connected.isEmpty { Text("还没有已连接的服务。").foregroundStyle(.secondary) }
            }
            ForEach(groups.indices, id: \.self) { index in
                let group = groups[index]
                let rows = presets.filter { group.1.contains($0["name"].stringValue) && !isConnected($0) }
                if !rows.isEmpty {  // a category with nothing left to connect is left out
                    Section(group.0) {
                        ForEach(rows, id: \.selfID) { service in serviceLink(service) }
                    }
                }
            }
            Section("更多服务") {
                TextField("搜索服务", text: $query).autocorrectionDisabled()
                ForEach(presets.filter { !isConnected($0) && !recommended.contains($0["name"].stringValue) && $0["install_supported"].boolValue && matches($0) }, id: \.selfID) { service in serviceLink(service) }
                NavigationLink("自己添加一个服务") { CustomServiceSettingsPage(resource: resource) }
            }
        }
        .settingsStyle("连接")
        .task { await resource.load(store) }
        .task(id: hasConnecting) {
            guard hasConnecting else { return }
            for _ in 0..<5 {
                try? await Task.sleep(for: .seconds(3))
                if Task.isCancelled || !hasConnecting { break }
                await resource.load(store)
            }
        }
        .refreshable { await resource.load(store) }
    }

    private func isConnected(_ row: JSONValue) -> Bool { row["installed"].boolValue || row["configured"].boolValue }
    private func matches(_ row: JSONValue) -> Bool { query.isEmpty || (row["name"].stringValue + row["display_name"].stringValue + row["description"].stringValue).localizedCaseInsensitiveContains(query) }

    private func toneColor(_ tone: ConnectionStatusInfo.Tone, connected: Bool) -> Color {
        guard connected else { return CompanionPalette.primary }
        switch tone {
        case .ok: return .green
        case .warning: return .orange
        case .error: return .red
        case .neutral: return .secondary
        }
    }

    private func serviceLink(_ service: JSONValue) -> some View {
        let isLinked = isConnected(service)
        let info = Self.statusInfo(for: service)
        return NavigationLink { ConnectionDetailPage(name: service["name"].stringValue, resource: resource) } label: {
            HStack(spacing: 12) {
                // The service's own logo, as the web list shows it (its initial on its colour without one).
                VendorLogo(vendor: .object(["name": .string(service["display_name"].nonemptyString ?? service["name"].stringValue),
                                            "logo_url": service["logo_url"], "color": service["brand_color"]]), size: 28)
                VStack(alignment: .leading, spacing: 5) {
                    Text(service["display_name"].nonemptyString ?? service["name"].stringValue)
                    Text(service["description"].stringValue).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    if isLinked, let count = info.toolCount, count > 0 {
                        Text("\(count) 项能力")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Text(info.label)
                    .font(.caption.weight(isLinked ? .medium : .regular))
                    .foregroundStyle(toneColor(info.tone, connected: isLinked))
            }.padding(.vertical, 5)
        }
    }
}

@MainActor
struct ConnectionDetailPage: View {
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    var name: String
    @ObservedObject var resource: SettingsResource
    @State private var values: [String: String] = [:]
    @State private var allTools: [String] = []
    @State private var toolQuery = ""
    @State private var confirmRemove = false
    @State private var handoff = false

    private var service: JSONValue { resource.value["presets"].array.first { $0["name"].stringValue == name } ?? .null }
    private var connected: Bool { service["installed"].boolValue || service["configured"].boolValue }
    private var statusInfo: ConnectionStatusInfo { ConnectionsSettingsPage.statusInfo(for: service) }
    private var tools: [String] { allTools.isEmpty ? service["tool_names"].array.compactMap(\.nonemptyString) : allTools }
    private var enabled: [String] { service["enabled_tools"].array.compactMap(\.nonemptyString) }
    private var visibleTools: [String] {
        let base = tools.filter { !$0.hasSuffix("_unsafe") || enabled.contains($0) }
        return Self.filterTools(base, server: name, query: toolQuery)
    }

    nonisolated static func filterTools(_ tools: [String], server: String, query: String) -> [String] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return tools }
        return tools.filter { tool in
            let clean = Presentation.stripMCPPrefix(tool, server: server)
            return clean.localizedCaseInsensitiveContains(trimmed)
                || tool.localizedCaseInsensitiveContains(trimmed)
        }
    }

    var body: some View {
        Form {
            overviewSection
            SettingsStatus(resource: resource) { Task { await resource.load(store) } }
            if connected {
                capabilitiesSection
                serviceControlsSection
            }
            if !service["required_fields"].array.isEmpty || !connected {
                credentialsSection
            }
        }
        .settingsStyle(service["display_name"].nonemptyString ?? name)
        .task { if connected && !enabled.contains("*") { await test() } }
        .confirmationDialog("断开这个服务？", isPresented: $confirmRemove) { Button("断开", role: .destructive) { run("remove") } }
        .sheet(isPresented: $handoff) {
            SettingsBrowserHandoff(title: "在服务器上登录服务", explanation: "这个服务需要服务器浏览器上的登录状态。在伙伴网页版的连接页面完成登录后，回来刷新即可。").padding(24).presentationDetents([.medium, .large])
        }
    }

    private var overviewSection: some View {
        Section {
            Text(service["description"].stringValue).font(.subheadline).foregroundStyle(.secondary)
            if connected {
                HStack {
                    Text("运行状态")
                    Spacer()
                    Text(statusInfo.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(statusColor(statusInfo.tone))
                }
                if let count = statusInfo.toolCount {
                    LabeledContent("可用能力", value: "\(count) 项")
                }
                if let detail = statusInfo.errorDetail {
                    Label(detail, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(statusInfo.tone == .warning ? Color.orange : Color.red)
                }
            }
        }
    }

    private var capabilitiesSection: some View {
        Section("它能做的事") {
            if tools.isEmpty {
                Text("暂时读不到，连接正常后再看。").foregroundStyle(.secondary)
            } else {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索能力名称", text: $toolQuery)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !toolQuery.isEmpty {
                        Button { toolQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("清空能力搜索")
                    }
                }
                if visibleTools.isEmpty {
                    Text("没有找到匹配的能力。").font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(visibleTools, id: \.self) { tool in
                    Toggle(rawName(tool), isOn: Binding(get: { enabled.contains("*") || enabled.contains(tool) || enabled.contains(rawName(tool)) }, set: { on in toggleTool(tool, on) }))
                        .disabled(resource.busy).font(.subheadline)
                }
            }
            Button("刷新能力列表") { Task { await test() } }.disabled(resource.busy)
            if !enabled.contains("*") {
                Button("允许全部能力") {
                    Task {
                        await resource.change(store, "settings.mcp.tools", ["name": .string(name), "enabled_tools": .array([.string("*")])])
                    }
                }
                .disabled(resource.busy)
            }
            if !tools.filter({ isReadOnly($0) }).isEmpty {
                Button("只允许查看") {
                    let reading = normalizedRawNames(tools.filter(isReadOnly))
                    Task { await resource.change(store, "settings.mcp.tools", ["name": .string(name), "enabled_tools": .array(reading.map(JSONValue.string))]) }
                }.disabled(resource.busy)
            }
        }
    }

    private var serviceControlsSection: some View {
        Section {
            Button(service["enabled"].boolValue ? "暂停使用" : "恢复使用") {
                run(service["enabled"].boolValue ? "disable" : "enable")
            }.disabled(resource.busy)
            Button("测试连接") { Task { await test() } }.disabled(resource.busy)
            Button("断开连接", role: .destructive) { confirmRemove = true }.disabled(resource.busy)
        }
    }

    private var credentialsSection: some View {
        Section(connected ? "重新填写凭据" : "连接设置") {
            ForEach(service["required_fields"].array.filter { $0["name"].nonemptyString != nil }, id: \.selfID) { field in
                VStack(alignment: .leading, spacing: 4) {
                    Text(field["label"].nonemptyString ?? field["name"].stringValue).font(.subheadline)
                    if field["secret"].boolValue {
                        SecureField(field["configured"].boolValue ? "已保存，留空保留" : field["placeholder"].stringValue, text: fieldBinding(field["name"].stringValue))
                    } else {
                        TextField(field["configured"].boolValue ? "已保存，留空保留" : field["placeholder"].stringValue, text: fieldBinding(field["name"].stringValue))
                    }
                }.textInputAutocapitalization(.never).autocorrectionDisabled()
            }
            if let note = service["note"].nonemptyString { Text(note).font(.footnote).foregroundStyle(.secondary) }
            Button(connected ? "保存并连接" : "连接") { run("enable", includeValues: true) }.disabled(resource.busy || missingFields)
            if service["required_fields"].array.isEmpty { Button("需要登录？在服务器浏览器完成") { handoff = true } }
        }
    }

    private func statusColor(_ tone: ConnectionStatusInfo.Tone) -> Color {
        switch tone {
        case .ok: return .green
        case .warning: return .orange
        case .error: return .red
        case .neutral: return .secondary
        }
    }

    private var missingFields: Bool {
        service["required_fields"].array.contains { $0["required"].boolValue && !$0["configured"].boolValue && (values[$0["name"].stringValue] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
    private func fieldBinding(_ key: String) -> Binding<String> { Binding(get: { values[key] ?? "" }, set: { values[key] = $0 }) }
    private func run(_ action: String, includeValues: Bool = false) {
        var payload: [String: JSONValue] = ["name": .string(name)]
        if includeValues { for (key, value) in values where !value.isEmpty { payload[key] = .string(value) } }
        Task {
            if await resource.change(store, "settings.mcp." + action, payload) {
                values = [:]
                if resource.value["last_action"]["ok"] == .bool(false) { resource.error = resource.value["last_action"]["error"].nonemptyString ?? resource.value["last_action"]["message"].stringValue }
                else if resource.value["hot_reload"]["ok"] == .bool(false) { resource.error = resource.value["hot_reload"]["message"].stringValue }
                else if action == "remove" { dismiss() }
            }
        }
    }
    private func test() async {
        if await resource.change(store, "settings.mcp.test", ["name": .string(name)]) {
            allTools = resource.value["last_action"]["tool_names"].array.compactMap(\.nonemptyString)
        }
    }
    private func rawName(_ name: String) -> String { Presentation.stripMCPPrefix(name, server: self.name) }
    private func normalizedRawNames(_ list: [String]) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for item in list {
            let clean = rawName(item)
            if !clean.isEmpty, seen.insert(clean).inserted {
                result.append(clean)
            }
        }
        return result
    }
    private func isReadOnly(_ name: String) -> Bool {
        let raw = rawName(name)
        return raw.range(of: "^(list|get|search|read|query|find|check|debug|fetch|view|describe|count|lookup)_", options: .regularExpression) != nil
    }
    private func toggleTool(_ tool: String, _ on: Bool) {
        let target = rawName(tool)
        var allowed = normalizedRawNames(enabled.contains("*") ? tools : enabled)
        allowed.removeAll { $0 == target }
        if on { allowed.append(target) }
        guard !allowed.isEmpty else { resource.error = "至少保留一个能力，或者暂停整个服务。"; return }
        Task { await resource.change(store, "settings.mcp.tools", ["name": .string(name), "enabled_tools": .array(allowed.map(JSONValue.string))]) }
    }
}
