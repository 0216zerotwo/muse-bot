import Foundation

/// 24-hour `HH:MM` text typed into 动态 / 早报 / 目标提醒 fields.
enum ClockTime {
    /// `"8:5"`, `" 08：30 "` → `"08:05"`, `"08:30"`; nil unless it is a real 00:00–23:59 time.
    nonisolated static func normalized(_ raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "：", with: ":")
        let parts = text.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let digits = CharacterSet(charactersIn: "0123456789")
        for part in parts {
            guard (1...2).contains(part.count), part.unicodeScalars.allSatisfy({ digits.contains($0) }) else { return nil }
        }
        guard let hour = Int(parts[0]), let minute = Int(parts[1]), (0...23).contains(hour), (0...59).contains(minute) else {
            return nil
        }
        return String(format: "%02d:%02d", hour, minute)
    }

    nonisolated static func isValid(_ raw: String) -> Bool { normalized(raw) != nil }

    /// A goal check-in cadence such as `daily 09:00`, `weekly mon 09:00`, `monthly 1 09:00`.
    /// Empty (no reminder) is valid and stays empty; an invalid time yields nil; a valid one is normalized.
    nonisolated static func normalizedCadence(_ raw: String) -> String? {
        let tokens = raw.split(separator: " ").map(String.init)
        guard !tokens.isEmpty else { return "" }
        guard let last = tokens.last, last.contains(":") || last.contains("：") else { return raw.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let time = normalized(last) else { return nil }
        return (tokens.dropLast() + [time]).joined(separator: " ")
    }
}
