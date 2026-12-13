import Foundation

/// Append-only, written synchronously so nothing is lost if the app dies. Diagnostics at ~/Library/Logs/VoiceCommand/app.log (the unified log isn't easy to read back).
enum DiagLog {
    private static let url: URL = {
        let dir = URL(fileURLWithPath: NSHomeDirectory() + "/Library/Logs/VoiceCommand")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("app.log")
    }()
    private static let queue = DispatchQueue(label: "diaglog")

    private static let maxBytes = 512 * 1024

    /// Never pass transcript text here: log lengths and states only.
    static func write(_ message: String) {
        let line = "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
        queue.sync {
            // Owner-only, and start over once it passes maxBytes.
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
            if size > maxBytes { try? FileManager.default.removeItem(at: url) }
            if !FileManager.default.fileExists(atPath: url.path) {
                FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
            }
            if let h = try? FileHandle(forWritingTo: url) {
                h.seekToEndOfFile()
                h.write(line.data(using: .utf8)!)
                try? h.close()
            } else {
                try? line.data(using: .utf8)!.write(to: url)
            }
        }
    }
}
