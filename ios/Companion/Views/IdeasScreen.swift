import SwiftUI

@MainActor
struct IdeasScreen: View {
    @EnvironmentObject private var store: CompanionStore
    @StateObject private var resource = TabResource()
    @State private var startingSideChatID: String?
    @State private var addingGoalID: String?
    @State private var addedGoalIDs: Set<String> = []
    @State private var actionFeedback: String?
    var onChat: () -> Void = {}
    private var ideas: [TabRecord] { TabRecords.items(resource.payload, key: "ideas", identity: "title") }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ScreenHeading(title: "点子", action: { Task { await refresh() } }, icon: "arrow.clockwise")
                if let error = resource.error { ResourceErrorView(message: error, retry: { Task { await load() } }) }
                if let actionFeedback {
                    Label(actionFeedback, systemImage: "checkmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 10)
                }
                if resource.busy { ProgressView("正在想点子…").frame(maxWidth: .infinity).padding(24) }
                if resource.hasLoaded && ideas.isEmpty {
                    Text("暂时没有点子，点右上角换一批。").foregroundStyle(.secondary).padding(20)
                }
                LazyVStack(spacing: 12) {
                    ForEach(ideas) { idea in
                        ideaCard(idea)
                    }
                }
                .padding(.horizontal, 16)
            }.padding(.top, 174).padding(.bottom, 24)
        }.refreshable { await load() }.task { await load() }
    }

    private func ideaCard(_ idea: TabRecord) -> some View {
        let prompt = idea["prompt"].nonemptyString ?? idea.title
        let isGoalAdded = addedGoalIDs.contains(idea.id)
        let isAddingGoal = addingGoalID == idea.id
        let isStartingSide = startingSideChatID == idea.id

        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                IconTile(systemName: "lightbulb", tint: CompanionPalette.primary, size: 34)
                ideaText(idea)
            }

            FlowHStack(spacing: 8, lineSpacing: 8) {
                Button {
                    runInMainChat(prompt)
                } label: {
                    Text("去做")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(CompanionPalette.primaryText)
                        .lineLimit(1)
                        .padding(.horizontal, 16)
                        .frame(minHeight: 36)
                        .background(CompanionPalette.primary, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(resource.busy || !store.connected)

                Button {
                    fillComposerDraft(prompt)
                } label: {
                    IdeaSecondaryActionLabel(title: "填入微调", systemImage: "square.and.pencil")
                }
                .buttonStyle(.plain)
                .disabled(resource.busy)

                Button {
                    Task { await runInSideChat(idea: idea, prompt: prompt) }
                } label: {
                    IdeaSecondaryActionLabel(title: isStartingSide ? "开启中…" : "新开旁聊去做",
                                             systemImage: "bubble.left.and.bubble.right",
                                             busy: isStartingSide)
                }
                .buttonStyle(.plain)
                .disabled(resource.busy || isStartingSide || !store.connected)

                Button {
                    Task { await createGoal(from: idea) }
                } label: {
                    IdeaSecondaryActionLabel(title: isGoalAdded ? "已定为目标" : "定为目标",
                                             systemImage: isGoalAdded ? "checkmark.circle.fill" : "target",
                                             busy: isAddingGoal,
                                             done: isGoalAdded)
                }
                .buttonStyle(.plain)
                .disabled(resource.busy || isAddingGoal || isGoalAdded || !store.connected)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .liquidSurface(radius: 22)
    }

    private func ideaText(_ idea: TabRecord) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(idea.title).font(.system(size: 17, weight: .semibold))
            if let reason = idea["reason"].nonemptyString {
                Text(reason).font(.system(size: 15)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func runInMainChat(_ prompt: String) {
        if !store.mainChatID.isEmpty {
            store.switchChatImmediately(store.mainChatID)
        }
        if store.send(text: prompt) {
            Haptics.send()
            onChat()
        }
    }

    private func fillComposerDraft(_ prompt: String) {
        store.openMainChatDraft(prompt)
        Haptics.selection()
        onChat()
    }

    private func runInSideChat(idea: TabRecord, prompt: String) async {
        guard startingSideChatID == nil else { return }
        startingSideChatID = idea.id
        defer { startingSideChatID = nil }
        if await store.startSideChat(sending: prompt) {
            Haptics.send()
            onChat()
        }
    }

    private func createGoal(from idea: TabRecord) async {
        guard addingGoalID == nil else { return }
        addingGoalID = idea.id
        resource.error = nil
        defer { addingGoalID = nil }
        let changes: [String: JSONValue] = [
            "title": .string(idea.title),
            "steps": .array([]),
        ]
        do {
            _ = try await store.changeResource("companion.goals.change", payload: [
                "action": .string("add"),
                "changes": .object(changes),
            ])
            addedGoalIDs.insert(idea.id)
            actionFeedback = "已将「\(idea.title)」加入目标页"
            Haptics.selection()
        } catch {
            resource.error = error.localizedDescription
        }
    }

    private func load() async { await resource.load("/api/webui/companion/ideas", store: store) }
    private func refresh() async {
        actionFeedback = nil
        await resource.change("companion.ideas.refresh", payload: [:], store: store)
    }
}

/// 点子卡片的次级操作：图标 + 文字，无底色胶囊；整段不换行、不截断，由外层 FlowHStack 负责换行。
@MainActor
private struct IdeaSecondaryActionLabel: View {
    var title: String
    var systemImage: String
    var busy: Bool = false
    var done: Bool = false

    var body: some View {
        HStack(spacing: 5) {
            if busy {
                ProgressView().controlSize(.mini)
            } else {
                Image(systemName: systemImage)
                    .foregroundStyle(iconColor)
            }
            Text(title)
                .lineLimit(1)
        }
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(textColor)
        .fixedSize(horizontal: true, vertical: false)
        .padding(.horizontal, 10)
        .frame(minHeight: 36)
        .contentShape(Capsule())
    }

    private var iconColor: Color { done ? CompanionPalette.success : CompanionPalette.primary }
    private var textColor: Color { done ? CompanionPalette.success : Color.secondary }
}
