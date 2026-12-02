import SwiftUI
import UIKit

struct GoalArea: Identifiable {
    let id: String
    let name: String
    let icon: String
    static let all: [GoalArea] = [
        .init(id: "health", name: "健康", icon: "heart"), .init(id: "finance", name: "财务", icon: "banknote"),
        .init(id: "career", name: "事业", icon: "briefcase"), .init(id: "learning", name: "学习", icon: "graduationcap"),
        .init(id: "relationships", name: "人际", icon: "heart.text.square"), .init(id: "family", name: "家人", icon: "person.2"),
        .init(id: "home", name: "居家", icon: "house"), .init(id: "travel", name: "出行", icon: "safari"),
        .init(id: "creative", name: "创作", icon: "paintpalette"), .init(id: "other", name: "其他", icon: "tag")
    ]
}

private struct TriggerTestFeedback: Equatable {
    let ok: Bool
    let message: String
    let preview: String?
}

@MainActor
struct GoalsScreen: View {
    private enum GoalsSheet: Identifiable {
        case goal(TabRecord)
        case job(TabRecord)
        case creating
        case proactive
        case area(GoalArea)

        var id: String {
            switch self {
            case .goal(let record): return "goal-\(record.id)"
            case .job(let record): return "job-\(record.id)"
            case .creating: return "creating"
            case .proactive: return "proactive"
            case .area(let choice): return "area-\(choice.id)"
            }
        }
    }

    @EnvironmentObject private var store: CompanionStore
    @StateObject private var goals = TabResource()
    @StateObject private var routines = TabResource()
    @StateObject private var jobs = TabResource()
    @StateObject private var triggers = TabResource()
    @State private var activeSheet: GoalsSheet?
    @State private var deletingJob: TabRecord?
    @State private var deletingTrigger: TabRecord?
    @State private var copiedTriggerID: String?
    @State private var testingTriggerID: String?
    @State private var triggerTestResults: [String: TriggerTestFeedback] = [:]
    var onChat: () -> Void = {}
    var onLibrary: () -> Void = {}
    private var records: [TabRecord] { TabRecords.items(goals.payload, key: "goals") }
    private var tracked: [TabRecord] { records.filter { !$0["done"].boolValue }.sorted { !$0["paused"].boolValue && $1["paused"].boolValue } }
    private var visibleJobs: [TabRecord] {
        TabRecords.items(jobs.payload, key: "jobs").filter { !$0["protected"].boolValue && !["每日早报", "审批回执"].contains($0["name"].stringValue) && !$0["name"].stringValue.hasPrefix("目标跟进：") && !$0["name"].stringValue.hasPrefix("自动触发：") }
    }
    private var triggerRecords: [TabRecord] { TabRecords.items(triggers.payload, key: "triggers") }

    /// Build 1-based `remove_step` patch payload matching backend `plans.py` `update_goal`.
    nonisolated static func removeStepChanges(stepIndex: Int) -> [String: JSONValue]? {
        guard stepIndex >= 1 else { return nil }
        return ["remove_step": .number(Double(stepIndex))]
    }

    var body: some View {
        applyGoalsConfirmations(applyGoalsSheets(goalsScrollContent))
    }

    private var goalsScrollContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                goalsSection
                routinesSection
                triggersSection
                newGoalAreasSection
            }.padding(.top, 174).padding(.bottom, 24)
        }
        .task { await load() }
        .refreshable { await load() }
    }

    @ViewBuilder
    private var goalsSection: some View {
        ScreenHeading(title: "目标", action: { activeSheet = .creating })
        if let error = goals.error { ResourceErrorView(message: error, retry: { Task { await load() } }) }
        if goals.busy { ProgressView("正在读取…").frame(maxWidth: .infinity) }
        ForEach(Array(store.pendingApprovals.filter { $0["action"].stringValue == "goal_plan" }.enumerated()), id: \.offset) { _, approval in
            NativeApprovalView(approval: approval) { decision, scope in
                await store.approve(id: approval["id"].stringValue, decision: decision, scope: scope)
                await goals.load("/api/webui/companion/goals", store: store)
            }.padding(.horizontal, 20)
        }
        Label("在跟进", systemImage: "circle.fill").font(.system(size: 15, weight: .semibold)).foregroundStyle(.green).padding(.horizontal, 20)
        if goals.hasLoaded && tracked.isEmpty { Text("还没有在跟进的目标").font(.system(size: 14)).foregroundStyle(.secondary).padding(.horizontal, 20) }
        ForEach(tracked) { goal in goalRow(goal) }
        if records.contains(where: { $0["done"].boolValue }) {
            Text("已完成").font(.headline).padding(.horizontal, 20)
            ForEach(records.filter { $0["done"].boolValue }) { goal in goalRow(goal) }
        }
    }

    @ViewBuilder
    private var routinesSection: some View {
        Text("例行").font(.headline).padding(.horizontal, 20).padding(.top, 16)
        Button { activeSheet = .proactive } label: {
            HStack(spacing: 13) {
                Image(systemName: "bell.badge").font(.title2).foregroundStyle(CompanionPalette.primary)
                VStack(alignment: .leading, spacing: 4) { Text("早报与主动关心").font(.system(size: 16, weight: .semibold)); Text(routineSummary).font(.system(size: 13)).foregroundStyle(.secondary) }
                Spacer(); Image(systemName: "chevron.right").foregroundStyle(.secondary)
            }.padding(.horizontal, 16).frame(minHeight: 58).liquidSurface(radius: 18).padding(.horizontal, 16)
        }.buttonStyle(.plain)
        if let error = routines.error { ResourceErrorView(message: error, retry: { Task { await routines.load("/api/webui/companion/routines", store: store) } }) }
        ForEach(visibleJobs) { job in
            jobRow(job)
        }
        if let error = jobs.error { ResourceErrorView(message: error, retry: { Task { await jobs.load("/api/webui/automations", store: store) } }) }
    }

    @ViewBuilder
    private var triggersSection: some View {
        Text("自动触发").font(.system(size: 14, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 20).padding(.top, 8)
        if let error = triggers.error { ResourceErrorView(message: error, retry: { Task { await triggers.load("/api/webui/companion/triggers", store: store) } }) }
        if triggerRecords.isEmpty {
            Text("还没有。跟\(store.companionName)说「来了重要邮件告诉我」「开会前 15 分钟提醒我」或「这个网页降价了叫我」，就会设好。").font(.system(size: 14)).foregroundStyle(.secondary).padding(.horizontal, 20)
        }
        ForEach(triggerRecords) { trigger in
            triggerCard(trigger)
        }
    }

    @ViewBuilder
    private var newGoalAreasSection: some View {
        Divider().padding(.top, 6)
        Text("定个新目标").font(.system(size: 18, weight: .semibold)).padding(.horizontal, 20)
        ForEach(GoalArea.all.filter { $0.id != "other" }) { choice in
            Button { activeSheet = .area(choice) } label: {
                HStack(spacing: 16) { Image(systemName: choice.icon).font(.system(size: 22)).frame(width: 26); Text(choice.name).font(.system(size: 16)); Spacer(); Image(systemName: "plus").foregroundStyle(.secondary) }.frame(minHeight: 44).padding(.horizontal, 20)
            }.buttonStyle(.plain)
        }
    }

    private func applyGoalsSheets<Content: View>(_ content: Content) -> some View {
        content
            .background {
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(item: $activeSheet) { sheet in
                        goalsSheetContent(sheet)
                    }
            }
    }

    @ViewBuilder
    private func goalsSheetContent(_ sheet: GoalsSheet) -> some View {
        switch sheet {
        case .goal(let goal):
            GoalDetailScreen(resource: goals, record: goal, onSend: send, onLibrary: { activeSheet = nil; onLibrary() })
        case .job(let job):
            JobSheet(
                job: job.value,
                changed: { updated in jobs.payload = .object(["jobs": .array(updated)]) },
                editInChat: {
                    let name = job["name"].stringValue
                    activeSheet = nil
                    store.openMainChatDraft("修改定时任务「\(name)」：")
                    Haptics.selection()
                    onChat()
                }
            )
            .environmentObject(store)
        case .creating:
            NewGoalScreen(resource: goals, onSend: send)
        case .proactive:
            RoutineScreen(resource: routines)
        case .area(let choice):
            NavigationStack {
                VStack(alignment: .leading, spacing: 18) {
                    Text("定一个\(choice.name)目标").font(.title2.bold())
                    Text("先在聊天里说清楚想要什么，定好后进度在这里看。").foregroundStyle(.secondary)
                    Button("开始") { activeSheet = nil; send("我想定一个\(choice.name)方面的目标。一次问我一个简短的问题（具体想达成什么、为什么、什么时候之前、多久问我一次进展），问清楚后用目标工具建好，拆成具体的步骤。") }.buttonStyle(.borderedProminent).frame(minHeight: 44)
                }.padding(24).toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { activeSheet = nil } } }
            }.presentationDetents([.medium])
        }
    }

    private func applyGoalsConfirmations<Content: View>(_ content: Content) -> some View {
        content
            .confirmationDialog(
                "删除例行任务「\(deletingJob?["name"].stringValue ?? "")」？",
                isPresented: Binding(get: { deletingJob != nil }, set: { if !$0 { deletingJob = nil } }),
                titleVisibility: .visible
            ) {
                Button("删除", role: .destructive) {
                    if let target = deletingJob {
                        deletingJob = nil
                        Task { await jobs.change("automation.delete", payload: ["id": .string(target.id)], store: store) }
                    }
                }
                Button("取消", role: .cancel) { deletingJob = nil }
            } message: {
                Text("删除后该定时任务和后续提醒将停止执行。")
            }
            .confirmationDialog(
                "删除自动触发「\(deletingTrigger?["name"].nonemptyString ?? "自动触发")」？",
                isPresented: Binding(get: { deletingTrigger != nil }, set: { if !$0 { deletingTrigger = nil } }),
                titleVisibility: .visible
            ) {
                Button("删除", role: .destructive) {
                    if let target = deletingTrigger {
                        deletingTrigger = nil
                        triggerTestResults.removeValue(forKey: target.id)
                        Task { await triggers.change("companion.triggers.change", payload: ["id": .string(target.id), "action": .string("remove")], store: store) }
                    }
                }
                Button("取消", role: .cancel) { deletingTrigger = nil }
            } message: {
                Text("删除后将不再监听或响应这个触发条件。")
            }
    }

    private var routineSummary: String {
        RoutineSettings(json: routines.payload).summaryText
    }
    private func load() async {
        await goals.load("/api/webui/companion/goals", store: store)
        await routines.load("/api/webui/companion/routines", store: store)
        await jobs.load("/api/webui/automations", store: store)
        await triggers.load("/api/webui/companion/triggers", store: store)
    }
    private func send(_ text: String) {
        if !store.mainChatID.isEmpty {
            store.switchChatImmediately(store.mainChatID)
        }
        if store.send(text: text) {
            Haptics.send()
            onChat()
        }
    }

    private func goalRow(_ goal: TabRecord) -> some View {
        let steps = goal["steps"].array
        let doneSteps = steps.filter { $0["status"].stringValue == "done" }.count
        let totalSteps = steps.count
        let isDone = goal["done"].boolValue
        let isPaused = goal["paused"].boolValue
        let progress = totalSteps > 0 ? Double(doneSteps) / Double(totalSteps) : (isDone ? 1.0 : 0.0)
        let goalArea = GoalArea.all.first { $0.id == goal["category"].stringValue }
        let due = goal["due"].nonemptyString

        return HStack(alignment: .top, spacing: 12) {
            Button { Task { await changeGoal(goal, changes: ["done": .bool(!isDone)]) } } label: {
                Image(systemName: isDone ? "checkmark.square.fill" : "square").font(.title2).frame(width: 44, height: 44)
            }.accessibilityLabel(isDone ? "标为未完成" : "标为完成")
            Button { activeSheet = .goal(goal); Haptics.selection() } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Text(goal.title)
                            .font(.system(size: 16, weight: .semibold))
                            .strikethrough(isDone)
                            .lineLimit(2)
                        if isPaused {
                            Text("已暂停")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.orange)
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(Color.orange.opacity(0.14), in: Capsule())
                        }
                    }
                    if goalArea != nil || due != nil {
                        HStack(spacing: 6) {
                            if let goalArea {
                                Label(goalArea.name, systemImage: goalArea.icon)
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .background(CompanionPalette.elevated, in: Capsule())
                            }
                            if let due {
                                Label("截止 \(due)", systemImage: "calendar")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .background(CompanionPalette.elevated, in: Capsule())
                            }
                        }
                    }
                    if totalSteps > 0 {
                        HStack(spacing: 8) {
                            GradientProgressBar(value: progress)
                                .saturation(isPaused ? 0 : 1)
                                .frame(maxWidth: 160)
                            Text("\(doneSteps)/\(totalSteps) 步")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        Text(isDone ? "已完成" : (isPaused ? "已暂停" : "点击补充步骤"))
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
        .padding(.vertical, 8)
        .padding(.leading, 6)
        .padding(.trailing, 14)
        .liquidSurface(radius: 20, tint: isDone ? CompanionPalette.success : nil)
        .padding(.horizontal, 16)
    }

    private func jobRow(_ job: TabRecord) -> some View {
        let runsCount = job["runs"].array.count
        let lastStatus = job["runs"].array.first?["status"].stringValue
        return HStack(spacing: 10) {
            Button {
                activeSheet = .job(job)
                Haptics.selection()
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "bolt")
                        .foregroundStyle(CompanionPalette.primary)
                        .frame(width: 24)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(job["name"].stringValue)
                            .font(.system(size: 15.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        HStack(spacing: 6) {
                            Text(schedule(job))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            if runsCount > 0 {
                                Text("· \(runsCount) 次记录")
                                    .font(.caption)
                                    .foregroundStyle(lastStatus == "error" ? Color.red : Color.secondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("查看例行任务：\(job["name"].stringValue)")

            Toggle(
                job["name"].stringValue,
                isOn: Binding(
                    get: { job["enabled"].boolValue },
                    set: { value in Task { await jobs.change(value ? "automation.enable" : "automation.disable", payload: ["id": .string(job.id)], store: store) } }
                )
            )
            .labelsHidden()
            .disabled(jobs.busy)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 4)
        .contextMenu {
            Button("查看历史运行报告", systemImage: "doc.text.magnifyingglass") { activeSheet = .job(job) }
            Button("现在运行", systemImage: "play") { Task { await jobs.change("automation.run", payload: ["id": .string(job.id)], store: store) } }
            Button("删除", systemImage: "trash", role: .destructive) { deletingJob = job }
        }
    }

    private func triggerCard(_ trigger: TabRecord) -> some View {
        let paused = trigger["paused"].boolValue
        let kind = trigger["kind"].stringValue
        let emoji = Schedules.triggerEmoji[kind] ?? "🔗"
        let timing = paused ? "已暂停" : Schedules.triggerWhen(trigger.value)
        let lastRunStatus = trigger["last_run"]["status"].nonemptyString
        let hook = trigger["hook_url"].nonemptyString
        let testing = testingTriggerID == trigger.id
        let feedback = triggerTestResults[trigger.id]

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                EmojiIcon(emoji: emoji, size: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(trigger["name"].nonemptyString ?? "自动触发")
                        .font(.system(size: 15.5, weight: .semibold))
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Text(timing)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if let lastRunStatus {
                            Text(lastRunStatus == "error" ? "· 上次出错" : "· 最近正常")
                                .font(.caption)
                                .foregroundStyle(lastRunStatus == "error" ? Color.red : Color.secondary)
                        }
                    }
                }
                Spacer(minLength: 4)
                Toggle("启用", isOn: Binding(
                    get: { !paused },
                    set: { on in Task { await triggers.change("companion.triggers.change", payload: ["id": .string(trigger.id), "action": .string(on ? "resume" : "pause")], store: store) } }
                ))
                .labelsHidden()
                .disabled(triggers.busy)
            }

            if let instruction = trigger["instruction"].nonemptyString {
                Text(instruction)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 10) {
                if let hook {
                    Button {
                        UIPasteboard.general.string = hook
                        Haptics.selection()
                        copiedTriggerID = trigger.id
                        let targetID = trigger.id
                        Task {
                            try? await Task.sleep(for: .seconds(2.0))
                            if copiedTriggerID == targetID { copiedTriggerID = nil }
                        }
                    } label: {
                        Label(copiedTriggerID == trigger.id ? "已复制地址" : "复制地址", systemImage: copiedTriggerID == trigger.id ? "checkmark" : "link")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CompanionPalette.primary)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(CompanionPalette.primary.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    Task { await testTrigger(trigger) }
                } label: {
                    HStack(spacing: 4) {
                        if testing { ProgressView().controlSize(.mini) }
                        else { Image(systemName: "play.fill").font(.caption2) }
                        Text(testing ? "试跑中…" : "试跑")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(CompanionPalette.elevated, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(testing || triggers.busy || !store.connected)
                .accessibilityLabel("试跑触发器：\(trigger["name"].nonemptyString ?? "自动触发")")

                Spacer(minLength: 4)

                Button {
                    deletingTrigger = trigger
                    Haptics.selection()
                } label: {
                    Label("删除", systemImage: "trash")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.red)
                        .padding(.horizontal, 9).padding(.vertical, 6)
                        .background(Color.red.opacity(0.09), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(triggers.busy)
            }

            if let feedback {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: feedback.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .foregroundStyle(feedback.ok ? Color.green : Color.red)
                        Text(feedback.message)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(feedback.ok ? Color.primary : Color.red)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button {
                            triggerTestResults.removeValue(forKey: trigger.id)
                        } label: {
                            Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    if let preview = feedback.preview, !preview.isEmpty {
                        Text(preview)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(4)
                    }
                }
                .padding(10)
                .background(CompanionPalette.elevated, in: RoundedRectangle(cornerRadius: 12))
            }
        }
        .padding(14)
        .liquidSurface(radius: 18)
        .opacity(paused ? 0.72 : 1)
        .padding(.horizontal, 16)
    }

    private func testTrigger(_ trigger: TabRecord) async {
        guard testingTriggerID == nil else { return }
        testingTriggerID = trigger.id
        defer { testingTriggerID = nil }
        do {
            let reply = try await store.changeResource("companion.triggers.change", payload: [
                "id": .string(trigger.id),
                "action": .string("test"),
            ])
            if case .array = reply["triggers"] {
                triggers.payload = reply
            }
            let result = reply["test_result"]
            let ok = result == .null ? true : result["ok"].boolValue
            let message = result["message"].nonemptyString ?? (ok ? "试跑已触发" : "试跑失败，请检查配置")
            let preview = result["preview"].nonemptyString
            triggerTestResults[trigger.id] = TriggerTestFeedback(ok: ok, message: message, preview: preview)
            Haptics.selection()
        } catch {
            triggerTestResults[trigger.id] = TriggerTestFeedback(ok: false, message: error.localizedDescription, preview: nil)
        }
    }

    private func changeGoal(_ goal: TabRecord, changes: [String: JSONValue]) async { await goals.change("companion.goals.change", payload: ["action": .string("update"), "id": .string(goal.id), "changes": .object(changes)], store: store) }
    /// "每天 08:00", "工作日 07:30", "每 30 分钟", as the web words a schedule.
    private func schedule(_ job: TabRecord) -> String { Schedules.describe(job.value) }
}

@MainActor
struct RoutineScreen: View {
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var resource: TabResource
    @State private var brief = false
    @State private var time = "08:00"
    @State private var checkins = false
    @State private var quietStart = RoutineSettings.defaultQuietStart
    @State private var quietEnd = RoutineSettings.defaultQuietEnd
    @State private var checkinIntervalHours = RoutineSettings.defaultIntervalHours

    private var currentSettings: RoutineSettings {
        RoutineSettings(
            briefTime: brief ? time : nil,
            checkins: checkins,
            quietStart: quietStart,
            quietEnd: quietEnd,
            checkinIntervalHours: checkinIntervalHours
        )
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("每日早报") {
                    Toggle("每日早报", isOn: $brief)
                    if brief {
                        TextField("每天几点（HH:MM）", text: $time).keyboardType(.numbersAndPunctuation)
                        if !ClockTime.isValid(time) {
                            Text("请按 24 小时制填写，例如 08:30").font(.footnote).foregroundStyle(.red)
                        }
                    }
                    Text("今天的日程、重要邮件、该记得的事").font(.footnote).foregroundStyle(.secondary)
                }

                Section("主动关心") {
                    Toggle("主动关心", isOn: $checkins)
                    if checkins {
                        Picker("关心频率", selection: $checkinIntervalHours) {
                            ForEach(RoutineSettings.allowedIntervals, id: \.self) { hours in
                                Text("每 \(hours) 小时").tag(hours)
                            }
                        }
                        Picker("免打扰开始", selection: $quietStart) {
                            ForEach(0..<24, id: \.self) { hour in
                                Text(RoutineSettings.formatHour(hour)).tag(hour)
                            }
                        }
                        Picker("免打扰结束", selection: $quietEnd) {
                            ForEach(0..<24, id: \.self) { hour in
                                Text(RoutineSettings.formatHour(hour)).tag(hour)
                            }
                        }
                    }
                    Text(currentSettings.checkinExplanation)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                if let error = resource.error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle("早报与主动关心")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(resource.busy || (brief && !ClockTime.isValid(time)))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            let loaded = RoutineSettings(json: resource.payload)
            brief = loaded.briefTime != nil
            time = loaded.briefTime ?? "08:00"
            checkins = loaded.checkins
            quietStart = loaded.quietStart
            quietEnd = loaded.quietEnd
            checkinIntervalHours = loaded.checkinIntervalHours
        }
    }

    private func save() async {
        // 早报时间 must be a real HH:MM; it is sent in the normalized `08:05` form.
        let briefTime: String
        if brief {
            guard let normalized = ClockTime.normalized(time) else {
                resource.error = "早报时间格式不对，请按 24 小时制填写，例如 08:30"
                return
            }
            time = normalized
            briefTime = normalized
        } else {
            briefTime = time
        }
        do {
            if brief || checkins {
                _ = try await store.changeResource(
                    "companion.update",
                    payload: ["changes": .object(["timezone": .string(TimeZone.current.identifier)])]
                )
            }
            let changes = currentSettings.updatePayload(briefEnabled: brief, briefTimeText: briefTime)
            if await resource.change("companion.routines.update", payload: ["changes": .object(changes)], store: store) {
                Haptics.selection()
                dismiss()
            }
        } catch {
            resource.error = error.localizedDescription
        }
    }
}

@MainActor
private struct NewGoalScreen: View {
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var resource: TabResource
    var onSend: (String) -> Void
    @State private var title = ""
    @State private var category = ""
    @State private var due = ""
    @State private var checkin = ""
    @State private var steps = ""
    var body: some View {
        NavigationStack {
            Form {
                Section("新目标") { TextField("你想达成什么？", text: $title); GoalMetadataFields(category: $category, due: $due, checkin: $checkin); TextField("步骤，一行一个", text: $steps, axis: .vertical).lineLimit(3...10) }
                Section {
                    Button("让\(store.companionName)来定计划") { dismiss(); onSend("帮我定一个目标：「\(title)」。用目标工具拆成具体的步骤，然后告诉我计划。") }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("创建") { Task {
                        guard let checkin = ClockTime.normalizedCadence(checkin) else { return }
                        let changes: [String: JSONValue] = ["title": .string(title), "steps": .array(steps.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.map(JSONValue.string)), "category": category.isEmpty ? .null : .string(category), "due": due.isEmpty ? .null : .string(due), "checkin": checkin.isEmpty ? .null : .string(checkin)]
                        if await resource.change("companion.goals.change", payload: ["action": .string("add"), "changes": .object(changes)], store: store) { dismiss() }
                    } }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || resource.busy || ClockTime.normalizedCadence(checkin) == nil)
                }
                if let error = resource.error { Text(error).foregroundStyle(.red) }
            }.navigationTitle("新目标").navigationBarTitleDisplayMode(.inline).toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        }.presentationDetents([.large])
    }
}

@MainActor
private struct GoalDetailScreen: View {
    @EnvironmentObject private var store: CompanionStore
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var resource: TabResource
    let record: TabRecord
    var onSend: (String) -> Void
    var onLibrary: () -> Void = {}
    @State private var step = ""
    @State private var category = ""
    @State private var due = ""
    @State private var checkin = ""
    @State private var removing = false
    @State private var pendingRemoveStep: Int?
    @State private var watching = false
    private var current: TabRecord { TabRecords.items(resource.payload, key: "goals").first { $0.id == record.id } ?? record }
    var body: some View {
        NavigationStack {
            Form {
                if store.running {
                    Section("正在推进") {
                        Label(store.activityLabel.isEmpty ? "\(store.companionName)正在工作" : store.activityLabel, systemImage: "sparkles")
                        Button("查看正在使用的浏览器") { watching = true }
                    }
                }
                Section("目标") { Text(current.title).font(.headline); GoalMetadataFields(category: $category, due: $due, checkin: $checkin); Button("保存设置") { Task {
                    guard let cadence = ClockTime.normalizedCadence(checkin) else { return }
                    await change(changes: ["category": category.isEmpty ? .null : .string(category), "due": due.isEmpty ? .null : .string(due), "checkin": cadence.isEmpty ? .null : .string(cadence)])
                } }.disabled(resource.busy || ClockTime.normalizedCadence(checkin) == nil) }
                Section("计划") {
                    ForEach(Array(current["steps"].array.enumerated()), id: \.offset) { index, item in
                        HStack {
                            Button { Task { await change(changes: ["step": .number(Double(index + 1)), "status": .string(item["status"].stringValue == "done" ? "pending" : "done")]) } } label: { Image(systemName: item["status"].stringValue == "done" ? "checkmark.circle.fill" : item["status"].stringValue == "blocked" ? "exclamationmark.octagon" : "circle").frame(width: 44, height: 44) }
                                .buttonStyle(.borderless)
                                .accessibilityLabel("切换第 \(index + 1) 步完成状态")
                            VStack(alignment: .leading, spacing: 5) { Text("\(index + 1). " + item["text"].stringValue).strikethrough(item["status"].stringValue == "done"); if let note = item["note"].nonemptyString { Text(note).font(.caption).foregroundStyle(.secondary) } }
                            Spacer(minLength: 4)
                            Button(role: .destructive) {
                                pendingRemoveStep = index + 1
                                Haptics.selection()
                            } label: {
                                Image(systemName: "trash")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .frame(width: 36, height: 36)
                            }
                            .buttonStyle(.borderless)
                            .disabled(resource.busy)
                            .accessibilityLabel("删除第 \(index + 1) 步")
                        }
                    }
                    TextField("加一步", text: $step)
                    Button("添加这一步") { Task { if await change(changes: ["add_step": .string(step)]) { step = "" } } }.disabled(step.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || resource.busy)
                }
                if !current["log"].array.isEmpty { Section("工作记录") { ForEach(Array(current["log"].array.enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 5) {
                        if item["kind"].stringValue == "file" { Button { onLibrary(); dismiss() } label: { Label(item["text"].stringValue, systemImage: "doc.text") } }
                        else { Text(item["text"].stringValue) }
                        Text(TabRecords.day(item["at"])).font(.caption).foregroundStyle(.secondary)
                    }
                } } }
                Section {
                    Button(current["done"].boolValue ? "标为未完成" : "标为完成") { Task { await change(changes: ["done": .bool(!current["done"].boolValue)]) } }
                    Button(current["paused"].boolValue ? "继续" : "暂停") { Task { await change(changes: ["paused": .bool(!current["paused"].boolValue)]) } }
                    Button("现在就推进") { dismiss(); onSend("继续推进我的目标「\(current.title)」：看看下一步，能做的现在就做。") }
                    Button("在对话里聊聊这个目标") { dismiss(); onSend("说说我的目标「\(current.title)」现在进展怎么样，接下来该做什么？") }
                    if current["checkin"].nonemptyString != nil { Button("现在问问我") { Task { if await change(action: "checkin") { dismiss() } } } }
                    Button("删除目标", role: .destructive) { removing = true }
                }.disabled(resource.busy)
                if let error = resource.error { Text(error).foregroundStyle(.red) }
            }.navigationTitle("目标详情").navigationBarTitleDisplayMode(.inline).toolbar { ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } } }
                .confirmationDialog(
                    "删除第 \(pendingRemoveStep ?? 0) 步？",
                    isPresented: Binding(
                        get: { pendingRemoveStep != nil },
                        set: { shown in if !shown { pendingRemoveStep = nil } }
                    ),
                    titleVisibility: .visible
                ) {
                    if let stepIndex = pendingRemoveStep,
                       let changes = GoalsScreen.removeStepChanges(stepIndex: stepIndex) {
                        Button("删除这一步", role: .destructive) {
                            pendingRemoveStep = nil
                            Task { await change(changes: changes) }
                        }
                    }
                }
        }.presentationDetents([.large]).onAppear { category = current["category"].stringValue; due = current["due"].stringValue; checkin = current["checkin"].stringValue }
            .fullScreenCover(isPresented: $watching) {
                NavigationStack { ComputerView().padding().navigationTitle("浏览器").toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { watching = false } } } }
            }
            .confirmationDialog("删除「\(current.title)」？", isPresented: $removing, titleVisibility: .visible) { Button("删除", role: .destructive) { Task { if await change(action: "remove") { dismiss() } } } }
    }
    @discardableResult private func change(action: String = "update", changes: [String: JSONValue] = [:]) async -> Bool { await resource.change("companion.goals.change", payload: ["action": .string(action), "id": .string(record.id), "changes": .object(changes)], store: store) }
}

private struct GoalMetadataFields: View {
    @Binding var category: String
    @Binding var due: String
    @Binding var checkin: String
    var body: some View {
        Picker("生活的哪个方面", selection: $category) { Text("没有分类").tag(""); ForEach(GoalArea.all) { Text($0.name).tag($0.id) } }
        TextField("截止日期（如 2026-12-31，可不填）", text: $due).keyboardType(.numbersAndPunctuation)
        GoalCadenceFields(value: $checkin)
    }
}

private struct GoalCadenceFields: View {
    @Binding var value: String
    private var parts: [String] { value.split(separator: " ").map(String.init) }
    private var cadence: String { parts.first ?? "" }
    private var at: String { parts.last.flatMap { $0.contains(":") ? $0 : nil } ?? "09:00" }
    private var anchor: String { parts.count > 2 ? parts[1] : cadence == "monthly" ? "1" : "mon" }
    private func set(_ cadence: String, _ anchor: String, _ at: String) { value = cadence.isEmpty ? "" : ([cadence] + (["weekly", "monthly"].contains(cadence) ? [anchor] : []) + [at]).joined(separator: " ") }
    var body: some View {
        Picker("多久问一次进展", selection: Binding(get: { cadence }, set: { set($0, $0 == "monthly" ? "1" : "mon", at) })) { Text("不提醒").tag(""); Text("每天").tag("daily"); Text("工作日").tag("weekdays"); Text("每周").tag("weekly"); Text("每月").tag("monthly") }
        if cadence == "weekly" {
            Picker("每周哪一天", selection: Binding(get: { anchor }, set: { set(cadence, $0, at) })) { ForEach(Array(zip(["mon", "tue", "wed", "thu", "fri", "sat", "sun"], ["周一", "周二", "周三", "周四", "周五", "周六", "周日"])), id: \.0) { day in Text(day.1).tag(day.0) } }
        }
        if cadence == "monthly" { Picker("每月几号", selection: Binding(get: { anchor }, set: { set(cadence, $0, at) })) { ForEach(1...28, id: \.self) { Text("\($0) 日").tag(String($0)) } } }
        if !cadence.isEmpty { TextField("提醒时间（HH:MM）", text: Binding(get: { at }, set: { set(cadence, anchor, $0) })).keyboardType(.numbersAndPunctuation) }
        if !cadence.isEmpty && !ClockTime.isValid(at) {
            Text("请按 24 小时制填写，例如 09:00").font(.footnote).foregroundStyle(.red)
        }
    }
}
