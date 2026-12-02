import SwiftUI

/// Liquid Glass 空间玻璃质感的公共积木：环境光背景、对角高光描边、玻璃表面与若干小部件。
/// iOS 26 走原生 `.glassEffect`；更早系统回落到 `FloatingPanel` + `SpecularRim` + 柔和投影。
/// 这里只有静态绘制与有限终点的弹簧动画，不含任何无限循环动画。
enum GlassTokens {
    /// 统一的有限终点弹簧；开启「减弱动态效果」时返回 nil（即无动画）。
    static func spring(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.82)
    }

    /// 稳定的字符串色相（FNV-1a），跨启动不变 —— `String.hashValue` 每次启动都会变。
    static func hue(for text: String) -> Double {
        var hash: UInt32 = 2_166_136_261
        for byte in text.lowercased().utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16_777_619
        }
        return Double(hash % 360) / 360
    }

    /// 域名去掉 `www.` 后的首字符（大写），用作来源首字母圆标。
    static func initial(of domain: String) -> String {
        var host = domain.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let range = host.range(of: "://") { host = String(host[range.upperBound...]) }
        if host.hasPrefix("www.") { host = String(host.dropFirst(4)) }
        guard let first = host.first(where: { $0.isLetter || $0.isNumber }) else { return "·" }
        return String(first).uppercased()
    }

    /// 文本的大约字数（去掉空白），用于「约 N 字」元信息。
    static func approximateLength(_ text: String) -> Int {
        text.unicodeScalars.reduce(0) { $0 + (CharacterSet.whitespacesAndNewlines.contains($1) ? 0 : 1) }
    }

    /// 0...1 夹紧，进度条用。
    static func clampedProgress(_ value: Double) -> Double {
        value.isFinite ? min(1, max(0, value)) : 0
    }
}

/// 全局空间景深背景：底色 + 左上 / 右下两束静态柔和环境光（iOS 18+ 再叠一层静态 MeshGradient）。
@MainActor
struct AmbientBackdrop: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ZStack {
            CompanionPalette.background
            if #available(iOS 18.0, *) {
                AmbientMesh(dark: scheme == .dark)
            }
            RadialGradient(colors: [CompanionPalette.primary.opacity(scheme == .dark ? 0.16 : 0.13), .clear],
                           center: .topLeading, startRadius: 0, endRadius: 440)
            RadialGradient(colors: [CompanionPalette.userBubble.opacity(scheme == .dark ? 0.22 : 0.07), .clear],
                           center: .bottomTrailing, startRadius: 0, endRadius: 480)
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

@available(iOS 18.0, *)
@MainActor
private struct AmbientMesh: View {
    var dark: Bool

    var body: some View {
        let points: [SIMD2<Float>] = [
            SIMD2<Float>(0, 0), SIMD2<Float>(0.5, 0), SIMD2<Float>(1, 0),
            SIMD2<Float>(0, 0.5), SIMD2<Float>(0.62, 0.45), SIMD2<Float>(1, 0.5),
            SIMD2<Float>(0, 1), SIMD2<Float>(0.5, 1), SIMD2<Float>(1, 1),
        ]
        let glow = CompanionPalette.primary.opacity(dark ? 0.10 : 0.08)
        let base = Color.clear
        let colors: [Color] = [glow, base, base,
                               base, CompanionPalette.elevated.opacity(dark ? 0.18 : 0.30), base,
                               base, base, CompanionPalette.userBubble.opacity(dark ? 0.12 : 0.05)]
        MeshGradient(width: 3, height: 3, points: points, colors: colors)
    }
}

/// 对角线高光描边：左上亮、中段回落到细描边、右下再微微提亮，模拟玻璃边缘折射。
@MainActor
struct SpecularRim: ViewModifier {
    var radius: CGFloat = 22
    var intensity: Double = 1
    var style: RoundedCornerStyle = .continuous

    func body(content: Content) -> some View {
        content.overlay(
            RoundedRectangle(cornerRadius: radius, style: style)
                .strokeBorder(rimGradient, lineWidth: 1)
                .allowsHitTesting(false)
        )
    }

    private var rimGradient: LinearGradient {
        LinearGradient(colors: [CompanionPalette.rimHighlight.opacity(intensity),
                                CompanionPalette.rimHighlight.opacity(0.08 * intensity),
                                CompanionPalette.rimHighlight.opacity(0.35 * intensity)],
                       startPoint: .topLeading, endPoint: .bottomTrailing)
    }
}

/// 玻璃表面：iOS 26 原生 Liquid Glass；之前的系统用毛玻璃面板 + 高光描边 + 柔和分层投影。
@MainActor
struct LiquidSurface: ViewModifier {
    var radius: CGFloat = 22
    var tint: Color? = nil
    /// 聚焦 / 选中时提亮高光描边。
    var highlighted: Bool = false

    @ViewBuilder
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        if #available(iOS 26.0, *) {
            content
                .background {
                    Color.clear
                        .glassEffect(glass, in: shape)
                        .allowsHitTesting(false)
                }
                .modifier(SpecularRim(radius: radius, intensity: highlighted ? 1 : 0.45))
                .contentShape(shape)
        } else {
            content
                .modifier(FloatingPanel(radius: radius))
                .modifier(SpecularRim(radius: radius, intensity: highlighted ? 0.7 : 0, style: .circular))
                .background(
                    RoundedRectangle(cornerRadius: radius)
                        .fill(fallbackFill)
                        .shadow(color: CompanionPalette.shadow, radius: 14, x: 0, y: 8)
                )
                .contentShape(shape)
        }
    }

    @available(iOS 26.0, *)
    private var glass: Glass {
        if let tint { return Glass.regular.tint(tint.opacity(0.18)) }
        return Glass.regular
    }

    private var fallbackFill: Color {
        if let tint { return tint.opacity(0.10) }
        return CompanionPalette.surface.opacity(0.45)
    }
}

extension View {
    /// `LiquidSurface` 的便捷写法。
    func liquidSurface(radius: CGFloat = 22, tint: Color? = nil, highlighted: Bool = false) -> some View {
        modifier(LiquidSurface(radius: radius, tint: tint, highlighted: highlighted))
    }

    /// `SpecularRim` 的便捷写法。
    func specularRim(radius: CGFloat = 22, intensity: Double = 1) -> some View {
        modifier(SpecularRim(radius: radius, intensity: intensity))
    }
}

/// 静态状态色点：在线为柔和绿，思考中为主题色（带一圈静态渐变光晕，不做脉冲动画）。
@MainActor
struct StatusDot: View {
    var thinking: Bool = false
    var size: CGFloat = 8

    var body: some View {
        let color = thinking ? CompanionPalette.primary : CompanionPalette.success
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .background(Circle().fill(color.opacity(0.28)).frame(width: size * 2, height: size * 2))
            .overlay(Circle().strokeBorder(CompanionPalette.rimHighlight, lineWidth: 1))
            .accessibilityHidden(true)
    }
}

/// 圆角着色图标底块（侧栏选项、Bento 卡片、设置行）。
@MainActor
struct IconTile: View {
    var systemName: String
    var tint: Color = CompanionPalette.primary
    var size: CGFloat = 32

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: size * 0.48, weight: .semibold))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
                .strokeBorder(tint.opacity(0.18), lineWidth: 0.5))
            .accessibilityHidden(true)
    }
}

/// 域名首字母圆标，颜色按域名稳定哈希。
@MainActor
struct DomainBadge: View {
    var domain: String
    var size: CGFloat = 18

    var body: some View {
        let color = Color(hue: GlassTokens.hue(for: domain), saturation: 0.55, brightness: 0.78)
        Text(GlassTokens.initial(of: domain))
            .font(.system(size: size * 0.55, weight: .bold, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(color, in: Circle())
            .overlay(Circle().strokeBorder(CompanionPalette.surface, lineWidth: 1.2))
            .accessibilityHidden(true)
    }
}

/// 主题渐变进度条（静态，变化时随外部动画过渡）。
@MainActor
struct GradientProgressBar: View {
    var value: Double
    var height: CGFloat = 6

    var body: some View {
        let progress = GlassTokens.clampedProgress(value)
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(CompanionPalette.primary.opacity(0.12))
                Capsule()
                    .fill(LinearGradient(colors: [CompanionPalette.primary.opacity(0.75), CompanionPalette.primary],
                                         startPoint: .leading, endPoint: .trailing))
                    .frame(width: max(height, proxy.size.width * progress))
                    .opacity(progress > 0 ? 1 : 0)
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

/// 主题渐变胶囊角标（未读数）。
@MainActor
struct GradientBadge: View {
    var text: String

    var body: some View {
        Text(text)
            .font(.caption2.weight(.bold)).monospacedDigit()
            .foregroundStyle(CompanionPalette.primaryText)
            .padding(.horizontal, 5).frame(minWidth: 17, minHeight: 17)
            .background(LinearGradient(colors: [CompanionPalette.primary, CompanionPalette.primary.opacity(0.78)],
                                       startPoint: .topLeading, endPoint: .bottomTrailing), in: Capsule())
            .overlay(Capsule().strokeBorder(CompanionPalette.rimHighlight.opacity(0.6), lineWidth: 0.5))
    }
}

/// Groups glass surfaces so iOS 26 can blend and morph them together; a no-op before iOS 26.
@MainActor
struct GlassGroup: ViewModifier {
    var spacing: CGFloat? = nil

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            if let spacing {
                GlassEffectContainer(spacing: spacing) { content }
            } else {
                GlassEffectContainer { content }
            }
        } else {
            content
        }
    }
}
