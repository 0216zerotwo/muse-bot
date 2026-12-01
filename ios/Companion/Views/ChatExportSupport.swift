import SwiftUI

/// 导出对话: a menu with the three formats (Markdown, 离线网页 HTML, JSON). The exported file is handed to
/// `exported`; show it with `.chatExportSheet($exported)`.
@MainActor
struct ChatExportMenu<MenuLabel: View>: View {
    @EnvironmentObject private var store: CompanionStore
    let chatID: String
    @Binding var exported: SharedFile?
    @ViewBuilder var label: () -> MenuLabel

    var body: some View {
        Menu {
            ForEach(ChatExportFormat.allCases) { format in
                Button {
                    Task { await run(format) }
                } label: {
                    Label(format.menuTitle, systemImage: format.icon)
                }
            }
        } label: {
            label()
        }
        .disabled(!store.connected || chatID.isEmpty)
    }

    private func run(_ format: ChatExportFormat) async {
        guard exported == nil else { return }
        do {
            let url = try await store.exportChat(id: chatID, format: format.rawValue)
            exported = SharedFile(url: url)
            Haptics.selection()
        } catch {
            store.show(error)
        }
    }
}

/// Presents the system share sheet for an exported chat file and deletes its temporary folder afterwards.
@MainActor
private struct ChatExportSheetModifier: ViewModifier {
    @Binding var file: SharedFile?
    @State private var presentedURL: URL?

    func body(content: Content) -> some View {
        content.background {
            Color.clear
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .sheet(item: $file, onDismiss: cleanup) { shared in
                    ShareSheet(items: [shared.url])
                        .onAppear { presentedURL = shared.url }
                }
        }
    }

    private func cleanup() {
        guard let url = presentedURL else { return }
        presentedURL = nil
        ChatExportFiles.cleanup(url)
    }
}

extension View {
    func chatExportSheet(_ file: Binding<SharedFile?>) -> some View {
        modifier(ChatExportSheetModifier(file: file))
    }
}
