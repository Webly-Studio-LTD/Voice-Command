import AppKit
import AVFoundation
import Foundation
import ServiceManagement
import Speech

struct SessionInfo: Codable, Identifiable, Equatable {
    let id: String
    let label: String
    let kind: String
    let project: String
    let cwd: String
    let task: String
    let status: String
    let lastSpoken: String?
    let costUsd: Double
}

struct ConfirmationInfo: Codable, Identifiable, Equatable {
    let id: String
    let sessionId: String
    let label: String
    let reason: String
    let detail: String
}

/// App state, the WebSocket link to the server, and the glue between speech in, speech out and the server.
@MainActor
final class AppModel: ObservableObject {
    @Published var connected = false
    @Published var micOn = false
    @Published var hearing = false
    @Published var thinking = false
    @Published var speaking = false
    @Published var transcript = ""
    @Published var lastReply = ""
    @Published var sessions: [SessionInfo] = []
    @Published var confirmations: [ConfirmationInfo] = []
    @Published var serverNote = "Starting…"
    @Published var problem: String?
    @Published var launchAtLogin = SMAppService.mainApp.status == .enabled
    @Published var speakingText: String?
    @Published var showBadge = UserDefaults.standard.object(forKey: "showBadge") as? Bool ?? true {
        didSet { UserDefaults.standard.set(showBadge, forKey: "showBadge") }
    }

    var workingCount: Int {
        sessions.filter { ["working", "starting", "awaiting_confirmation"].contains($0.status) }.count
    }

    let port: Int
    let projectDir: String
    let server: ServerProcess
    private(set) var speechOut: SpeechOut!
    private var speechIn: SpeechIn!
    private var socket: URLSessionWebSocketTask?
    private var hotkeys: Hotkeys?

    init() {
        let info = Bundle.main.infoDictionary ?? [:]
        port = info["VCPort"] as? Int ?? 4317
        projectDir = info["VCProjectDir"] as? String ?? (NSHomeDirectory() + "/code/voice-command")
        server = ServerProcess(dir: projectDir, port: port)
        speechOut = SpeechOut(port: port)
        speechOut.onSpeakingChange = { [weak self] text in
            self?.speakingText = text
            self?.speaking = text != nil
        }
        speechIn = SpeechIn()
        speechIn.onPartial = { [weak self] in self?.heardPartial($0) }
        speechIn.onFinal = { [weak self] in self?.heardFinal($0) }
        speechIn.onError = { [weak self] in self?.problem = $0 }
    }

    var iconName: String {
        if !connected { return "bolt.horizontal.circle" }
        if !confirmations.isEmpty { return "exclamationmark.bubble.fill" }
        if speaking { return "speaker.wave.2.fill" }
        if thinking { return "ellipsis.bubble.fill" }
        if !micOn { return "mic.slash" }
        return hearing ? "waveform.circle.fill" : "waveform"
    }

    var stateText: String {
        if !connected { return "Connecting to server…" }
        if speaking { return "Speaking" }
        if thinking { return "Thinking…" }
        if hearing { return "Hearing you" }
        return micOn ? "Listening" : "Muted"
    }

    // MARK: lifecycle

    func boot() {
        hotkeys = Hotkeys { [weak self] key in
            guard let self else { return }
            switch key {
            case .toggleMic: self.toggleMic()
            case .stopTalking: self.speechOut.stopAll()
            }
        }
        Task {
            serverNote = await server.ensureRunning()
            connect()
            if UserDefaults.standard.object(forKey: "micOn") as? Bool ?? true { await setMic(true) }
        }
    }

    func shutdown() {
        speechIn.stop()
        server.stopIfOwned()
    }

    // MARK: server link

    private func connect() {
        let task = URLSession.shared.webSocketTask(with: URL(string: "ws://127.0.0.1:\(port)/ws")!)
        socket = task
        task.resume()
        receive(task)
        send(["type": "claim_speaker"])
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.socket === task else { return }
                switch result {
                case .success(let message):
                    self.connected = true
                    if case .string(let text) = message { self.handle(text) }
                    self.receive(task)
                case .failure:
                    self.connected = false
                    self.thinking = false
                    self.socket = nil
                    try? await Task.sleep(for: .seconds(1.5))
                    if !(await self.server.isUp()) { self.serverNote = await self.server.ensureRunning() }
                    self.connect()
                }
            }
        }
    }

    func send(_ payload: [String: Any]) {
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8) else { return }
        socket.send(.string(text)) { _ in }
    }

    private func handle(_ text: String) {
        guard let data = text.data(using: .utf8),
              let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = msg["type"] as? String else { return }
        switch type {
        case "config":
            if let voice = msg["voice"] as? [String: Any] {
                speechOut.engine = voice["tts"] as? String ?? "browser"
                speechOut.voiceName = voice["browserVoice"] as? String ?? "Daniel"
            }
        case "say":
            if let text = msg["text"] as? String { speechOut.enqueue(text, kind: msg["kind"] as? String ?? "reply") }
        case "sessions":
            sessions = decode([SessionInfo].self, msg["sessions"]) ?? sessions
        case "confirmations":
            confirmations = decode([ConfirmationInfo].self, msg["items"]) ?? confirmations
        case "orchestrator":
            thinking = (msg["state"] as? String) == "thinking"
        case "log":
            if let entry = msg["entry"] as? [String: Any], entry["sessionId"] == nil,
               entry["kind"] as? String == "assistant", let t = entry["text"] as? String {
                lastReply = t
            }
        default: break
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, _ value: Any?) -> T? {
        guard let value, let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    // MARK: speech

    func toggleMic() {
        Task { await setMic(!micOn) }
    }

    func setMic(_ on: Bool) async {
        problem = nil
        if on {
            DiagLog.write("setMic(true)")
            guard await SpeechIn.requestPermissions() else {
                problem = "Allow Microphone and Speech Recognition for Voice Command in System Settings › Privacy & Security."
                return
            }
            do {
                try speechIn.start()
                micOn = true
            } catch {
                problem = "Couldn't start the microphone: \(error.localizedDescription)"
            }
        } else {
            speechIn.stop()
            micOn = false
            hearing = false
            transcript = ""
        }
        UserDefaults.standard.set(micOn, forKey: "micOn")
    }

    private func heardPartial(_ text: String) {
        if speechOut.isEcho(text) { return }
        hearing = true
        transcript = text
        speechOut.userIsTalking()
    }

    private func heardFinal(_ text: String) {
        hearing = false
        transcript = ""
        if speechOut.isEcho(text) { return }
        submit(text)
    }

    func submit(_ text: String) {
        DiagLog.write("submit: \(text.count) chars (connected=\(connected))")
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        send(["type": "utterance", "text": trimmed])
        NSSound(named: "Tink")?.play()
    }

    // MARK: actions

    func confirm(_ id: String, approve: Bool) { send(["type": "confirm", "id": id, "approve": approve]) }
    func interrupt(_ id: String) { send(["type": "interrupt", "id": id]) }
    func end(_ id: String) { send(["type": "stop", "id": id]) }

    func openDashboard() {
        DashboardWindow.shared.show(port: port)
    }

    func openLog() {
        NSWorkspace.shared.open(URL(string: "http://localhost:\(port)")!)
    }

    func setLaunchAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            problem = "Launch at login: \(error.localizedDescription)"
        }
        launchAtLogin = SMAppService.mainApp.status == .enabled
    }
}
