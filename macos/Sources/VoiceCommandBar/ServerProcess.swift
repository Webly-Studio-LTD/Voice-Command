import Foundation

/// Starts the Node server if it isn't already running, and stops it on quit if we started it.
@MainActor
final class ServerProcess {
    let dir: String
    let port: Int
    private var process: Process?

    init(dir: String, port: Int) {
        self.dir = dir
        self.port = port
    }

    var logPath: String { NSHomeDirectory() + "/Library/Logs/VoiceCommand/server.log" }

    func isUp() async -> Bool {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/")!)
        req.timeoutInterval = 1
        guard let (_, resp) = try? await URLSession.shared.data(for: req) else { return false }
        return (resp as? HTTPURLResponse)?.statusCode == 200
    }

    /// Returns a short note for the panel.
    func ensureRunning() async -> String {
        if await isUp() { return process == nil ? "Server already running" : "Server running" }
        do {
            try start()
        } catch {
            return "Couldn't start server: \(error.localizedDescription)"
        }
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(500))
            if await isUp() { return "Server running" }
            if process?.isRunning == false { break }
        }
        return "Server didn't start. See \(logPath)"
    }

    private func start() throws {
        try FileManager.default.createDirectory(atPath: (logPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        // The server log holds transcripts, so owner-only.
        FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: logPath)
        let log = try FileHandle(forWritingTo: URL(fileURLWithPath: logPath))
        let p = Process()
        // A login shell gives the server (and the Claude Code workers it spawns) the user's normal PATH.
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "cd '\(dir.replacingOccurrences(of: "'", with: "'\\''"))' && exec ./node_modules/.bin/tsx src/server.ts"]
        p.standardOutput = log
        p.standardError = log
        // The server exits when this pipe closes, i.e. when the app dies however it dies.
        p.standardInput = Pipe()
        p.environment = ProcessInfo.processInfo.environment.merging(["VC_EXIT_WITH_PARENT": "1"]) { $1 }
        try p.run()
        process = p
    }

    func stopIfOwned() {
        guard let p = process, p.isRunning else { return }
        p.terminate()
        p.waitUntilExit()
    }

    func restart() async -> String {
        stopIfOwned()
        process = nil
        return await ensureRunning()
    }
}
