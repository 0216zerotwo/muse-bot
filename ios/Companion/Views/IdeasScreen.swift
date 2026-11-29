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
                ForEach(ideas) { idea in
                    ideaCard(idea)
                    Divider().overlay(CompanionPalette.border)
                }
            }.padding(.top, 174).padding(.bottom, 24)
        }.refreshable { await load() }.task { await load() }
    }

    private func ideaCard(_ idea: TabRecord) -> some View {
        let prompt = idea["prompt"].nonemptyString ?? idea.title
        let isGoalAdded = addedGoalIDs.contains(idea.id)
        let isAddingGoal = addingGoalID == idea.id
        let isStartingSide = startingSideChatID == idea.id

        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(idea.title).font(.system(size: 17, weight: .semibold))
                if let reason = idea["reason"].nonemptyString {
                    Text(reason).font(.system(size: 15)).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Button {
                        Task { await runInMainChat(prompt) }
                    } label: {
                        Text("去做")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(CompanionPalette.primaryText)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 36)
                            .background(CompanionPalette.primary, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(resource.busy || !store.connected)

                    Button {
                        Task { await fillComposerDraft(prompt) }
                    } label: {
                        Label("填入微调", systemImage: "square.and.pencil")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 36)
                            .background(CompanionPalette.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(resource.busy)

                    Button {
                        Task { await runInSideChat(idea: idea, prompt: prompt) }
                    } label: {
                        HStack(spacing: 5) {
                            if isStartingSide {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "bubble.left.and.bubble.right")
                            }
                            Text(isStartingSide ? "开启中…" : "新开旁聊去做")
                        }
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(CompanionPalette.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(resource.busy || isStartingSide || !store.connected)

                    Button {
                        Task { await createGoal(from: idea) }
                    } label: {
                        HStack(spacing: 5) {
                            if isAddingGoal {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: isGoalAdded ? "checkmark.circle.fill" : "target")
                            }
                            Text(isGoalAdded ? "已定为目标" : "定为目标")
                        }
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(isGoalAdded ? Color.green : Color.primary)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(CompanionPalette.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(resource.busy || isAddingGoal || isGoalAdded || !store.connected)
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
    }

    private func runInMainChat(_ prompt: String) async {
        await store.changeChat(store.mainChatID)
        if store.send(text: prompt) {
            Haptics.send()
            onChat()
        }
    }

    private func fillComposerDraft(_ prompt: String) async {
        await store.changeChat(store.mainChatID)
        store.composeDraft(prompt)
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
