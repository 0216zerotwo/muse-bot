import SwiftUI
import UIKit

/// Collapsible deep-reasoning disclosure card shown above assistant reply text.
/// While streaming, shows live status ("正在深度思考…") with a compact preview;
/// once complete, folds cleanly into "已深度思考 · 点按展开" unless opened.
@MainActor
struct ReasoningDisclosureView: View {
    let reasoning: String
    let streaming: Bool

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
                withAnimation(.easeInOut(duration: 0.2)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    if streaming {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "sparkles")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(CompanionPalette.primary)
                    }
                    Text(headerTitle)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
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
        .background(CompanionPalette.surface.opacity(0.72), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(streaming ? CompanionPalette.primary.opacity(0.32) : CompanionPalette.border, lineWidth: 1)
        )
    }

    private var streamingPreviewBody: some View {
        HStack(alignment: .top, spacing: 8) {
            Rectangle()
                .fill(CompanionPalette.primary.opacity(0.45))
                .frame(width: 2)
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
            Text(cleanReasoning)
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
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
