import SwiftUI

/// 主聊天空状态的 2 列 Bento 灵感网格：首张跨两列的 Hero 大卡，其余双列小卡。
/// 每张卡只是一个按钮，按钮的无障碍标签就是那句问法本身（图标与箭头对读屏隐藏）。
@MainActor
struct HomeBentoGrid: View {
    let starters: [String]
    var onPick: (String) -> Void

    var body: some View {
        VStack(spacing: 10) {
            if let first = starters.first {
                heroCard(first)
            }
            LazyVGrid(columns: columns, spacing: 10) {
                ForEach(Array(starters.dropFirst().enumerated()), id: \.element) { entry in
                    tileCard(entry.element, index: entry.offset + 1)
                }
            }
        }
    }

    private var columns: [GridItem] {
        [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
    }

    private func look(_ index: Int) -> (icon: String, tint: Color) {
        switch index % 5 {
        case 0: return ("checklist", CompanionPalette.primary)
        case 1: return ("globe.asia.australia.fill", Color.blue)
        case 2: return ("alarm.fill", Color.purple)
        case 3: return ("sparkles", Color.pink)
        default: return ("doc.text.fill", Color.teal)
        }
    }

    private func heroCard(_ starter: String) -> some View {
        let style = look(0)
        return Button { onPick(starter) } label: {
            HStack(alignment: .center, spacing: 14) {
                IconTile(systemName: style.icon, tint: style.tint, size: 40)
                Text(starter)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 76, alignment: .leading)
            .liquidSurface(radius: 22, tint: style.tint)
            .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func tileCard(_ starter: String, index: Int) -> some View {
        let style = look(index)
        return Button { onPick(starter) } label: {
            VStack(alignment: .leading, spacing: 10) {
                IconTile(systemName: style.icon, tint: style.tint, size: 32)
                Text(starter)
                    .font(.system(size: 14.5, weight: .medium))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Spacer(minLength: 0)
            }
            .padding(14)
            .frame(maxWidth: .infinity, minHeight: 108, alignment: .topLeading)
            .liquidSurface(radius: 20)
            .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

/// 主聊天空状态的问候：日期眉标 + 大号圆润渐变问候语。
@MainActor
struct HomeGreeting: View {
    let greeting: String

    var body: some View {
        VStack(spacing: 6) {
            Text(Date.now.formatted(.dateTime.month(.abbreviated).day().weekday(.wide)))
                .font(.caption.weight(.semibold))
                .tracking(1.2)
                .foregroundStyle(.secondary)
            Text(greeting)
                .font(.system(size: 34, weight: .bold, design: .rounded))
                .foregroundStyle(LinearGradient(colors: [Color.primary, CompanionPalette.primary],
                                                startPoint: .leading, endPoint: .trailing))
                .multilineTextAlignment(.center)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Perplexity 风格来源栏首部：前 3 个域名首字母圆徽章重叠 + 「N 个来源」。
@MainActor
struct CitationStackHeader: View {
    let domains: [String]
    let count: Int

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: -6) {
                ForEach(Array(domains.prefix(3).enumerated()), id: \.offset) { entry in
                    DomainBadge(domain: entry.element, size: 18)
                        .zIndex(Double(3 - entry.offset))
                }
            }
            Text("\(count) 个来源")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.leading, 2)
        .padding(.trailing, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("共 \(count) 个来源")
    }
}

/// 引用条 / 附件条：主题柔和底色 + 左侧 3pt 主题竖条。
@MainActor
struct AccentStrip: ViewModifier {
    var radius: CGFloat = 14

    func body(content: Content) -> some View {
        content
            .background(CompanionPalette.accentSoft, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(CompanionPalette.primary)
                    .frame(width: 3)
                    .padding(.vertical, 6)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
    }
}

/// 用户气泡：双色细腻渐变（气泡色 + 左上一抹主题色）与内高光描边。
@MainActor
struct UserBubbleGlass<S: Shape>: ViewModifier {
    var shape: S

    func body(content: Content) -> some View {
        content
            .background(
                shape
                    .fill(LinearGradient(colors: [CompanionPalette.userBubble.opacity(0.84), CompanionPalette.userBubble],
                                         startPoint: .topLeading, endPoint: .bottomTrailing))
                    .overlay(shape.fill(LinearGradient(colors: [CompanionPalette.primary.opacity(0.22), .clear],
                                                       startPoint: .topLeading, endPoint: .center)))
            )
            .overlay(
                shape
                    .stroke(LinearGradient(colors: [Color.white.opacity(0.30), Color.white.opacity(0.04)],
                                           startPoint: .top, endPoint: .bottom), lineWidth: 1)
                    .allowsHitTesting(false)
            )
    }
}

/// 助手回复正文：普通对话为舒展的左对齐 Editorial 排版（无气泡框）；帮手 / 群聊仍是聊天气泡。
@MainActor
struct ReplyTextLayout: ViewModifier {
    let messenger: Bool
    let joined: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if messenger {
            content
                .padding(.horizontal, 16).padding(.vertical, 10)
                .modifier(BubbleFill(shape: Bubble.reply(messenger: true, joined: joined)))
        } else {
            content
                .padding(.horizontal, 2).padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
