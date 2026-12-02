import SwiftUI
import UIKit

/// Collapsible deep-reasoning disclosure card shown above assistant reply text.
/// While streaming, shows live status ("正在深度思考…") with a compact preview;
/// once complete, folds cleanly into "已深度思考 · 点按展开" unless opened.
@MainActor
struct ReasoningDisclosureView: View {
    let reasoning: String
    let streaming: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false
    @State private var copied = false

    private var cleanReasoning: String {
        reasoning.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var previewText: String {
        Self.streamingPreview(cleanReasoning)
    }

    private var headerTitle: String {
        if streaming {
            return expanded ? "正在深度思考 · 点按收起" : "正在深度思考…"
        }
        return expanded ? "思考过程 · 点按收起" : "已深度思考 · 点按展开"
    }

    nonisolated static func streamingPreview(_ text: String, maxChars: Int = 180) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > maxChars else { return trimmed }
        let tail = String(trimmed.suffix(maxChars))
        if let space = tail.firstIndex(where: { $0.isWhitespace }) {
            let sliced = tail[tail.index(after: space)...].trimmingCharacters(in: .whitespacesAndNewlines)
            if !sliced.isEmpty { return "…" + sliced }
        }
        return "…" + tail
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                Haptics.selection()
                withAnimation(GlassTokens.spring(reduceMotion: reduceMotion)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    thinkingBadge
                    Text(headerTitle)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Text("约 \(GlassTokens.approximateLength(cleanReasoning)) 字")
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                        .fixedSize()
                        .accessibilityHidden(true)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(streaming ? "正在深度思考" : (expanded ? "收起思考过程" : "展开思考过程"))

            if expanded {
                expandedBody
            } else if streaming && !previewText.isEmpty {
                streamingPreviewBody
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CompanionPalette.surface.opacity(0.62), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(CompanionPalette.border, lineWidth: 1)
                .allowsHitTesting(false)
        )
        .overlay { if streaming { thinkingRim } }
        .specularRim(radius: 16, intensity: 0.5)
    }

    /// `brain.head.profile` in a small tinted tile (static: no spinner, no pulse).
    private var thinkingBadge: some View {
        Image(systemName: "brain.head.profile")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(CompanionPalette.primary)
            .frame(width: 22, height: 22)
            .background(CompanionPalette.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .accessibilityHidden(true)
    }

    /// While it thinks: a static angular highlight around the card (it does not rotate).
    private var thinkingRim: some View {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(
                AngularGradient(colors: [CompanionPalette.primary.opacity(0.75), CompanionPalette.primary.opacity(0.10),
                                         CompanionPalette.primary.opacity(0.45), CompanionPalette.primary.opacity(0.10),
                                         CompanionPalette.primary.opacity(0.75)],
                                center: .center),
                lineWidth: 1.2
            )
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    /// The 2pt gradient guide on the left of the thinking text.
    private var guideAxis: some View {
        Capsule()
            .fill(LinearGradient(colors: [CompanionPalette.primary.opacity(0.65), CompanionPalette.primary.opacity(0.08)],
                                 startPoint: .top, endPoint: .bottom))
            .frame(width: 2)
            .accessibilityHidden(true)
    }

    private var streamingPreviewBody: some View {
        HStack(alignment: .top, spacing: 8) {
            guideAxis
            Text(previewText)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.top, 2)
    }

    private var expandedBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider()
                .overlay(CompanionPalette.border)
            HStack(alignment: .top, spacing: 10) {
                guideAxis
                Text(cleanReasoning)
                    .font(.system(size: 13))
                    .lineSpacing(2)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button {
                    UIPasteboard.general.string = cleanReasoning
                    Haptics.selection()
                    copied = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制思考" : "复制思考", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.top, 2)
    }
}

/// Compact model provenance pill displayed under assistant messages carrying `model_meta`.
@MainActor
struct ModelProvenancePill: View {
    let meta: MessageModelMeta

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "cpu")
                .font(.system(size: 9.5, weight: .semibold))
                .accessibilityHidden(true)
            Text(meta.badgeLabel)
                .font(.system(size: 11, weight: .medium))
                .lineLimit(1)
            if meta.fallback {
                Text("· 回退")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(.orange)
            }
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Color.primary.opacity(0.05), in: Capsule())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("由模型 \(meta.badgeLabel) 生成" + (meta.fallback ? "，已自动回退" : ""))
    }
}
