import SwiftUI
import MarkdownUI

enum FeedFilter: Equatable, Hashable, Sendable {
    case all
    case liked
    case area(String)
}

@MainActor
struct FeedScreen: View {
    @EnvironmentObject private var store: CompanionStore
    @StateObject private var resource = TabResource()
    @State private var settings = false
    @State private var info: TabRecord?
    @State private var instructions = ""
    @State private var daily = true
    @State private var time = "08:00"
    @State private var writing = false
    @State private var beforeWrite: Double = 0
    @State private var searchQuery = ""
    @State private var filter: FeedFilter = .all
    @State private var optimisticLikes: [String: Bool] = [:]
    @State private var inFlightLikes: Set<String> = []
    var onChat: () -> Void = {}

    private var posts: [TabRecord] { TabRecords.items(resource.payload, key: "posts") }
    private var serverLiked: Set<String> { Set(resource.payload["liked"].array.compactMap(\.nonemptyString)) }
    private var effectiveLiked: Set<String> {
        var result = serverLiked
        for (id, isOn) in optimisticLikes {
            if isOn { result.insert(id) } else { result.remove(id) }
        }
        return result
    }
    private var availableAreas: [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for post in posts {
            let area = post["area"].nonemptyString ?? "other"
            if seen.insert(area).inserted { result.append(area) }
        }
        return result
    }
    private var filteredPosts: [TabRecord] {
        Self.filterPosts(posts, liked: effectiveLiked, query: searchQuery, filter: filter)
    }

    nonisolated static func scheduleDescription(daily: Bool, time: String?) -> String {
        guard daily else { return "已关闭每日自动更新，点下方按钮可随时写一期" }
        let clean = (time ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return "每天 \(clean.isEmpty ? "08:00" : clean) 更新"
    }

    nonisolated static func filterPosts(
        _ posts: [TabRecord],
        liked: Set<String>,
        query: String,
        filter: FeedFilter
    ) -> [TabRecord] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return posts.filter { post in
            switch filter {
            case .all:
                break
            case .liked:
                if !liked.contains(post.id) { return false }
            case .area(let area):
                let postArea = post["area"].nonemptyString ?? "other"
                if postArea != area { return false }
            }
            guard !trimmed.isEmpty else { return true }
            let areaName = areaLabel[post["area"].stringValue] ?? ""
            return post.title.localizedCaseInsensitiveContains(trimmed)
                || post["body"].stringValue.localizedCaseInsensitiveContains(trimmed)
                || areaName.localizedCaseInsensitiveContains(trimmed)
        }
    }

    var body: some View {
        ScrollView {
            feedBodyContent
                .padding(.top, 174)
                .padding(.bottom, 24)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await load() }
        // The server says when a post is written; the minute's look is for when that word was missed.
        .onChange(of: store.feedRevision) { _, _ in Task { await load() } }
        .task {
            await load()
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 60_000_000_000) } catch { return }
                await load()
            }
        }
        .background {
            ZStack {
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(isPresented: $settings) { settingsSheet }
                Color.clear
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .sheet(item: $info) { post in infoSheet(post) }
            }
        }
    }

    private var feedBodyContent: some View {
        let allPosts = posts
        let list = filteredPosts
        let likes = effectiveLiked
        return LazyVStack(alignment: .leading, spacing: 0) {
            ScreenHeading(title: "动态", action: edit, icon: "slider.horizontal.3")
            Button(action: edit) {
                Text(resource.payload["instructions"].nonemptyString ?? "设置动态版块说明")
                    .lineLimit(1).font(.system(size: 16)).foregroundStyle(.secondary)
                    .padding(.horizontal, 20).padding(.vertical, 13).frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(Capsule().stroke(CompanionPalette.border, lineWidth: 1))
            }.buttonStyle(.plain).padding(.horizontal, 20).padding(.bottom, 10)

            if !allPosts.isEmpty {
                searchAndFilterBar
            }

            if let error = resource.error {
                ResourceErrorView(message: error, retry: { Task { await load() } })
            }
            // Only the first load shows it: a refresh must not shift the page.
            if writing || (resource.busy && !resource.hasLoaded) {
                ProgressView(writing ? "正在写…" : "正在读取…").padding(20).frame(maxWidth: .infinity)
            }
            if resource.hasLoaded && allPosts.isEmpty {
                emptyFeedView
            } else if !allPosts.isEmpty && list.isEmpty {
                emptyFilterView
            }
            ForEach(list) { post in
                postRow(post, liked: likes.contains(post.id))
                Divider().overlay(CompanionPalette.border)
            }
        }
    }

    private var searchAndFilterBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14))
                    .foregroundStyle(.secondary)
                TextField("搜索动态关键词", text: $searchQuery)
                    .font(.system(size: 14.5))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !searchQuery.isEmpty {
                    Button { searchQuery = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 15))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清空动态搜索")
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 38)
            .background(CompanionPalette.elevated, in: Capsule())
            .padding(.horizontal, 20)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    filterPill(title: "全部", active: filter == .all) {
                        filter = .all
                        Haptics.selection()
                    }
                    filterPill(
                        title: "❤️ 已喜欢\(effectiveLiked.isEmpty ? "" : " \(effectiveLiked.count)")",
                        active: filter == .liked
                    ) {
                        filter = .liked
                        Haptics.selection()
                    }
                    ForEach(availableAreas, id: \.self) { area in
                        let label = Self.areaLabel[area] ?? "其他"
                        let emoji = Self.areaEmoji[area] ?? "📝"
                        filterPill(title: "\(emoji) \(label)", active: filter == .area(area)) {
                            filter = .area(area)
                            Haptics.selection()
                        }
                    }
                }
                .padding(.horizontal, 20)
            }
        }
        .padding(.bottom, 8)
    }

    private func filterPill(title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 13, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? CompanionPalette.primaryText : Color.primary)
                .padding(.horizontal, 12)
                .frame(minHeight: 32)
                .background(active ? CompanionPalette.primary : CompanionPalette.elevated, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private var emptyFeedView: some View {
        VStack(spacing: 12) {
            EmojiIcon(emoji: "🗞️", size: 72)
            Text("还没有动态").font(.headline)
            Text(Self.scheduleDescription(
                daily: resource.payload["daily"].boolValue,
                time: resource.payload["time"].nonemptyString
            ))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            Button("现在就写一期") { Task { await writeNow() } }
                .font(.system(size: 15, weight: .semibold)).padding(.horizontal, 24).frame(minHeight: 44)
                .background(CompanionPalette.primary, in: Capsule()).foregroundStyle(CompanionPalette.primaryText).buttonStyle(.plain)
        }.frame(maxWidth: .infinity).padding(30)
    }

    private var emptyFilterView: some View {
        VStack(spacing: 10) {
            Text("没有符合筛选条件的动态").font(.subheadline).foregroundStyle(.secondary)
            Button("重置筛选") {
                searchQuery = ""
                filter = .all
                Haptics.selection()
            }
            .font(.system(size: 14, weight: .semibold))
            .padding(.horizontal, 18)
            .frame(minHeight: 38)
            .background(CompanionPalette.elevated, in: Capsule())
            .buttonStyle(.plain)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
    }

    private func postRow(_ post: TabRecord, liked: Bool) -> some View {
        HStack(alignment: .top, spacing: 13) {
            EmojiIcon(emoji: Self.areaEmoji[post["area"].stringValue] ?? "📝", size: 40).padding(.top, 2)
            VStack(alignment: .leading, spacing: 8) {
                Text(post.title).font(.system(size: 18, weight: .bold))
                Markdown(post["body"].stringValue).markdownTextStyle { FontSize(16) }
                if let image = post["image"].nonemptyString {
                    RemotePicture(path: image, baseURL: store.baseURL, maxPixel: 1_100).frame(maxHeight: 220).clipShape(RoundedRectangle(cornerRadius: 16))
                }
                HStack(spacing: 4) {
                    Button { toggleLike(post, currentlyLiked: liked) } label: {
                        Image(systemName: liked ? "heart.fill" : "heart")
                            .font(.system(size: 22))
                            .frame(width: 44, height: 44)
                            .foregroundStyle(liked ? CompanionPalette.primary : Color.primary)
                            .scaleEffect(liked ? 1.06 : 1.0)
                            .animation(.spring(response: 0.22, dampingFraction: 0.6), value: liked)
                    }
                    .accessibilityLabel(liked ? "取消喜欢" : "喜欢")
                    Button { discuss(post) } label: { Label("讨论", systemImage: "bubble.left").font(.system(size: 15)).frame(minHeight: 44) }
                    Spacer(minLength: 0)
                    Text(TabRecords.ago(post["ts"])).font(.system(size: 13)).foregroundStyle(.secondary)
                    Button { info = post } label: { Image(systemName: "info.circle").font(.system(size: 20)).frame(width: 44, height: 44) }.accessibilityLabel("关于这条动态")
                }.buttonStyle(.plain)
            }
        }.padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 7)
    }

    private func infoSheet(_ post: TabRecord) -> some View {
        NavigationStack {
            Form {
                Section {
                    Text(post.title).font(.headline)
                    LabeledContent("话题") {
                        HStack(spacing: 6) {
                            EmojiIcon(emoji: Self.areaEmoji[post["area"].stringValue] ?? "📝", size: 22)
                            Text(Self.areaLabel[post["area"].stringValue] ?? "其他")
                        }
                    }
                    LabeledContent("写于", value: post["ts"].doubleValue.map { Date(timeIntervalSince1970: $0 / 1000).formatted(date: .abbreviated, time: .shortened) } ?? "")
                    Text("按你们聊过的事和你的目标挑话题。想换方向，改顶部那句说明。").foregroundStyle(.secondary)
                }
                Button("不想看这条，删掉", role: .destructive) { Task { await react(post, action: "delete"); info = nil } }
            }.navigationTitle("关于这条动态").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { info = nil } } }
        }.presentationDetents([.medium, .large])
    }

    private var settingsSheet: some View {
        NavigationStack {
            Form {
                Section("动态版块说明") {
                    Text("你的编辑将应用于今后的动态帖子。").foregroundStyle(.secondary)
                    TextEditor(text: $instructions).frame(minHeight: 130).accessibilityLabel("动态版块说明")
                }
                Section {
                    Toggle("每天自动更新", isOn: $daily)
                    TextField("更新时间（HH:MM）", text: $time).keyboardType(.numbersAndPunctuation).disabled(!daily)
                    if daily && !ClockTime.isValid(time) {
                        Text("请按 24 小时制填写，例如 08:30").font(.footnote).foregroundStyle(.red)
                    }
                    Button("现在就写一期") { Task { await writeNow(); settings = false } }.disabled(resource.busy)
                }
                if let error = resource.error { Text(error).foregroundStyle(.red) }
            }.navigationTitle("动态版块说明").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { settings = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") { Task {
                            // Not updating daily: keep whatever time was stored; updating daily: it must be a real HH:MM.
                            let sendTime = ClockTime.normalized(time) ?? resource.payload["time"].nonemptyString ?? "08:00"
                            if await resource.change("companion.feed.change", payload: ["action": .string("update"), "changes": .object(["instructions": .string(String(instructions.prefix(500))), "daily": .bool(daily), "time": .string(sendTime)])], store: store) { settings = false }
                        } }.disabled(instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || resource.busy || (daily && !ClockTime.isValid(time)))
                    }
                }
        }.presentationDetents([.medium, .large])
    }

    private func load() async {
        await resource.load("/api/webui/companion/feed", store: store)
        if writing && (resource.payload["generated_at"].doubleValue ?? 0) > beforeWrite { writing = false }
        let newest = posts.compactMap { $0["ts"].doubleValue }.max() ?? 0
        if newest > (store.companionState["feed_seen_at"].doubleValue ?? 0) {
            do { _ = try await store.changeResource("companion.update", payload: ["changes": .object(["feed_seen_at": .number(newest)])]) }
            catch { resource.error = error.localizedDescription }
        }
    }

    private func edit() {
        instructions = resource.payload["instructions"].stringValue
        daily = resource.payload["daily"].boolValue
        time = resource.payload["time"].nonemptyString ?? "08:00"
        settings = true
    }

    private func writeNow() async {
        beforeWrite = resource.payload["generated_at"].doubleValue ?? 0
        writing = await resource.change("companion.feed.change", payload: ["action": .string("write_now")], store: store)
    }

    private func toggleLike(_ post: TabRecord, currentlyLiked: Bool) {
        let nextOn = !currentlyLiked
        optimisticLikes[post.id] = nextOn
        Haptics.selection()
        guard !inFlightLikes.contains(post.id) else { return }
        inFlightLikes.insert(post.id)
        let targetID = post.id
        Task {
            defer {
                inFlightLikes.remove(targetID)
                optimisticLikes.removeValue(forKey: targetID)
            }
            while let desired = optimisticLikes[targetID] {
                do {
                    let updated = try await store.changeResource("companion.feed.change", payload: [
                        "action": .string("like"),
                        "id": .string(targetID),
                        "on": .bool(desired),
                    ])
                    resource.payload = updated
                    resource.error = nil
                    if optimisticLikes[targetID] == desired { break }
                } catch {
                    resource.error = error.localizedDescription
                    break
                }
            }
        }
    }

    private func react(_ post: TabRecord, action: String, on: Bool = true) async {
        await resource.change("companion.feed.change", payload: ["action": .string(action), "id": .string(post.id), "on": .bool(on)], store: store)
    }

    private func discuss(_ post: TabRecord) {
        store.openMainChatDraft(post["prompt"].nonemptyString ?? "关于「\(post.title)」，")
        Haptics.selection()
        onChat()
        Task { await react(post, action: "discussed") }
    }

    // Each post's topic, drawn as the web draws it.
    nonisolated static let areaEmoji = ["tech": "💻", "ai": "🤖", "finance": "📈", "news": "📰", "health": "🌿", "food": "🍳", "travel": "✈️", "learning": "📚",
                                        "entertainment": "🎬", "sports": "⚽", "home": "🏠", "people": "👥", "goals": "🎯", "other": "📝"]
    nonisolated static let areaLabel = ["tech": "科技", "ai": "AI", "finance": "财经", "news": "新闻", "health": "健康", "food": "美食", "travel": "出行", "learning": "学习",
                                        "entertainment": "娱乐", "sports": "体育", "home": "家居", "people": "人物", "goals": "目标", "other": "其他"]
}
