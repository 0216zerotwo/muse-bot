import SwiftUI
import UIKit

private final class PaletteCache: @unchecked Sendable {
    private let lock = NSLock()
    private var made: [String: Color] = [:]
    private var madeFor: [Double] = []

    func color(rgb: [Double], key: String, build: () -> Color) -> Color {
        lock.lock()
        if rgb != madeFor {
            made = [:]
            madeFor = rgb
        }
        if let kept = made[key] {
            lock.unlock()
            return kept
        }
        lock.unlock()
        let built = build()
        lock.lock()
        if rgb == madeFor {
            made[key] = built
        }
        lock.unlock()
        return built
    }
}

/// The same OKLCH lightness/chroma steps as companion/theme.ts.
/// The last sampled avatar accent also colors the very first frame on launch.
enum CompanionPalette {
    static var background: Color { token(light: (0.968, 0.06, 0.0075, 12), dark: (0.165, 0.08, 0.01, 0)) }
    static var surface: Color { token(light: (0.997, 0.03, 0.004, 0), dark: (0.215, 0.08, 0.011, 0)) }
    static var elevated: Color { token(light: (0.935, 0.12, 0.013, 12), dark: (0.275, 0.10, 0.014, 0)) }
    static var border: Color { Color.primary.opacity(0.10) }
    static var userBubble: Color { token(light: (0.285, 0.12, 0.02, 0), dark: (0.42, 0.55, 0.09, 0)) }
    static var primary: Color { token(light: (0.56, 1, 0.16, 0), dark: (0.72, 1, 0.15, 0)) }
    static var primaryText: Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 0.10, alpha: 1) : .white })
    }
    /// 玻璃边缘的折射高光：浅色模式偏亮白，深色模式收敛，避免发灰。
    static var rimHighlight: Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.20) : UIColor(white: 1, alpha: 0.85) })
    }
    /// 柔和分层投影：浅色带一点暖棕，深色为更深的黑。
    static var shadow: Color {
        Color(uiColor: UIColor {
            $0.userInterfaceStyle == .dark ? UIColor(white: 0, alpha: 0.42) : UIColor(red: 0.22, green: 0.13, blue: 0.08, alpha: 0.10)
        })
    }
    /// 主题色的柔和底色（引用条、选中胶囊、图标底块）。
    static var accentSoft: Color { primary.opacity(0.12) }
    /// OKLCH 柔和绿：在线状态、完成态，不随头像主题色变化。
    static var success: Color { fixed(light: (0.64, 0.13, 152), dark: (0.76, 0.13, 152)) }

    private typealias Step = (Double, Double, Double, Double)
    // Every view reads these on every redraw: the colours are worked out once per accent and kept.
    private static let cache = PaletteCache()
    private static func token(light: Step, dark: Step) -> Color {
        let rgb = UserDefaults.standard.array(forKey: "companion.palette.accent") as? [Double] ?? [0.8784, 0.4784, 0.2078]
        let key = "\(light)|\(dark)"
        return cache.color(rgb: rgb, key: key) {
            makeToken(rgb: rgb, light: light, dark: dark)
        }
    }
    /// A fixed OKLCH colour (lightness, chroma, hue) that ignores the avatar accent.
    private static func fixed(light: (Double, Double, Double), dark: (Double, Double, Double)) -> Color {
        // Keyed under the current accent too, so the shared cache is not flushed back and forth.
        let rgb = UserDefaults.standard.array(forKey: "companion.palette.accent") as? [Double] ?? [0.8784, 0.4784, 0.2078]
        return cache.color(rgb: rgb, key: "fixed|\(light)|\(dark)") {
            let day = mapped(lightness: light.0, chroma: light.1, hue: light.2)
            let night = mapped(lightness: dark.0, chroma: dark.1, hue: dark.2)
            return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? night : day })
        }
    }
    private static func makeToken(rgb: [Double], light: Step, dark: Step) -> Color {
        let accent = components(rgb)
        func make(_ step: Step) -> UIColor {
            mapped(lightness: step.0, chroma: min(accent.0 * step.1, step.2), hue: accent.1 + step.3)
        }
        let day = make(light), night = make(dark)
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? night : day })
    }

    private static func components(_ rgb: [Double]) -> (Double, Double) {
        let safe = rgb.count == 3 ? rgb : [0.8784, 0.4784, 0.2078]
        let v = safe.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
        let l = cbrt(0.4122214708 * v[0] + 0.5363325363 * v[1] + 0.0514459929 * v[2])
        let m = cbrt(0.2119034982 * v[0] + 0.6806995451 * v[1] + 0.1073969566 * v[2])
        let s = cbrt(0.0883024619 * v[0] + 0.2817188376 * v[1] + 0.6299787005 * v[2])
        let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
        let b = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
        return (hypot(a, b), atan2(b, a) * 180 / .pi)
    }

    private static func mapped(lightness: Double, chroma: Double, hue: Double) -> UIColor {
        var c = chroma
        for _ in 0..<24 {
            let a = c * cos(hue * .pi / 180), b = c * sin(hue * .pi / 180)
            let l = pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3)
            let m = pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3)
            let s = pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3)
            let linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
                          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                          -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s]
            let rgb = linear.map { $0 <= 0.0031308 ? 12.92 * $0 : 1.055 * pow($0, 1 / 2.4) - 0.055 }
            if rgb.allSatisfy({ $0 >= -0.001 && $0 <= 1.001 }) {
                return UIColor(red: CGFloat(min(1, max(0, rgb[0]))), green: CGFloat(min(1, max(0, rgb[1]))),
                               blue: CGFloat(min(1, max(0, rgb[2]))), alpha: 1)
            }
            c *= 0.85
        }
        return UIColor(white: CGFloat(lightness), alpha: 1)
    }
}

struct FloatingPanel: ViewModifier {
    var radius: CGFloat = 24
    func body(content: Content) -> some View {
        content
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius).fill(
                LinearGradient(colors: [.white.opacity(0.09), .clear], startPoint: .top, endPoint: .bottom)).allowsHitTesting(false))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(CompanionPalette.border).allowsHitTesting(false))
            .modifier(SpecularRim(radius: radius, intensity: 0.8, style: .circular))
    }
}

/// Liquid Glass on iOS 26, the frosted panel before it.
struct GlassCard: ViewModifier {
    var radius: CGFloat = 24
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular, in: RoundedRectangle(cornerRadius: radius))
        } else {
            content.modifier(FloatingPanel(radius: radius))
        }
    }
}

/// A chat bubble's outline, as the web's: round (20) with one tight corner (6) for its tail —
/// bottom-left on a reply (top-left too where it joins the bubble above), bottom-right on the user's;
/// chat-app style the tail is at the top, by the face.
enum Bubble {
    static func reply(messenger: Bool, joined: Bool) -> UnevenRoundedRectangle {
        if messenger { return UnevenRoundedRectangle(topLeadingRadius: 6, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 20) }
        return UnevenRoundedRectangle(topLeadingRadius: joined ? 6 : 20, bottomLeadingRadius: 6, bottomTrailingRadius: 20, topTrailingRadius: 20)
    }
    static func user(messenger: Bool) -> UnevenRoundedRectangle {
        if messenger { return UnevenRoundedRectangle(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 6) }
        return UnevenRoundedRectangle(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20)
    }
}

/// A reply bubble's look: the floating panel's colours without a live blur. The chat's background
/// is a plain colour, so a blur shows nothing more — and a screen of blurred bubbles was slow to scroll.
struct BubbleFill<S: Shape>: ViewModifier {
    var shape: S
    func body(content: Content) -> some View {
        content
            .background(CompanionPalette.surface.opacity(0.92), in: shape)
            .overlay(shape.fill(LinearGradient(colors: [.white.opacity(0.06), .clear], startPoint: .top, endPoint: .bottom)).allowsHitTesting(false))
            .overlay(shape.stroke(CompanionPalette.border, lineWidth: 1).allowsHitTesting(false))
    }
}

struct ScreenHeading: View {
    var title: String
    var action: (() -> Void)? = nil
    var icon: String = "plus"
    var body: some View {
        HStack {
            Text(title).font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            Spacer()
            if let action {
                Button(action: action) { Image(systemName: icon).font(.title2).frame(width: 44, height: 44).background(CompanionPalette.elevated, in: Circle()) }
                    .accessibilityLabel(icon == "arrow.clockwise" ? "刷新\(title)" : "添加\(title)")
            }
        }.padding(.horizontal, 20).padding(.vertical, 12)
    }
}

struct ResourceErrorView: View {
    let message: String
    let retry: () -> Void
    var body: some View {
        VStack(spacing: 12) {
            Label(message, systemImage: "exclamationmark.circle").font(.subheadline).multilineTextAlignment(.center)
            Button("重试", action: retry).buttonStyle(.bordered).frame(minHeight: 44)
        }.padding(24).frame(maxWidth: .infinity).accessibilityElement(children: .contain)
    }
}

extension SearchHighlight {
    /// Renders multi-span search highlights in the app's accent color with bold emphasis.
    static func styled(_ text: String, matches: [[Int]]?, fallbackQuery: String) -> AttributedString {
        var result = AttributedString(text)
        let spans = resolvedSpans(in: text, matches: matches, fallbackQuery: fallbackQuery)
        for span in spans {
            guard span.start >= 0, span.end <= text.count, span.end > span.start else { continue }
            let lower = text.index(text.startIndex, offsetBy: span.start)
            let upper = text.index(text.startIndex, offsetBy: span.end)
            if let attrLower = AttributedString.Index(lower, within: result),
               let attrUpper = AttributedString.Index(upper, within: result),
               attrLower < attrUpper {
                result[attrLower..<attrUpper].swiftUI.foregroundColor = CompanionPalette.primary
                result[attrLower..<attrUpper].swiftUI.backgroundColor = CompanionPalette.primary.opacity(0.14)
                result[attrLower..<attrUpper].inlinePresentationIntent = .stronglyEmphasized
            }
        }
        return result
    }
}

/// Horizontal wrapping layout that moves overflowing pills onto subsequent lines.
struct FlowHStack: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 8

    private struct Row {
        var items: [(subview: LayoutSubviews.Element, size: CGSize)] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = computeRows(maxWidth: proposal.width ?? .infinity, subviews: subviews)
        let widest = rows.map(\.width).max() ?? 0
        let totalHeight = rows.enumerated().reduce(CGFloat(0)) { partial, entry in
            partial + entry.element.height + (entry.offset > 0 ? lineSpacing : 0)
        }
        let resolvedWidth = proposal.width.map { min(widest, $0) } ?? widest
        return CGSize(width: resolvedWidth, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            var x = bounds.minX
            for item in row.items {
                item.subview.place(
                    at: CGPoint(x: x, y: y),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
                )
                x += item.size.width + spacing
            }
            y += row.height + lineSpacing
        }
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        let limit = maxWidth.isFinite ? max(1, maxWidth) : CGFloat.infinity
        var rows: [Row] = []
        var current = Row()
        for subview in subviews {
            let unconstrained = subview.sizeThatFits(.unspecified)
            let size = unconstrained.width > limit
                ? subview.sizeThatFits(ProposedViewSize(width: limit, height: nil))
                : unconstrained
            let nextWidth = current.items.isEmpty ? size.width : current.width + spacing + size.width
            if !current.items.isEmpty && nextWidth > limit + 0.5 {
                rows.append(current)
                current = Row(items: [(subview, size)], width: size.width, height: size.height)
            } else {
                current.items.append((subview, size))
                current.width = nextWidth
                current.height = max(current.height, size.height)
            }
        }
        if !current.items.isEmpty { rows.append(current) }
        return rows
    }
}
