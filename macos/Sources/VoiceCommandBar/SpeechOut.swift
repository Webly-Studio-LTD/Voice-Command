import AVFoundation
import Foundation

/// Spoken output. Replies jump ahead of background announcements, nothing starts while the user is
/// talking, and the user starting to talk cuts off the current sentence (barge-in).
@MainActor
final class SpeechOut: NSObject {
    struct Item {
        let id = UUID()
        let text: String
        let kind: String
    }

    var engine = "browser" // "browser" means the system voice here; anything else is fetched from the server's /tts
    var voiceName = "Daniel"
    /// The text being spoken, or nil when quiet.
    var onSpeakingChange: (String?) -> Void = { _ in }

    private let port: Int
    private var queue: [Item] = []
    private(set) var current: Item?
    private let synth = AVSpeechSynthesizer()
    private var player: AVAudioPlayer?
    private var utterance: AVSpeechUtterance?
    private var lastHeard = Date.distantPast
    private var retry: Task<Void, Never>?

    init(port: Int) {
        self.port = port
        super.init()
        synth.delegate = self
    }

    func enqueue(_ text: String, kind: String) {
        let item = Item(text: text, kind: kind)
        if kind == "reply", let i = queue.firstIndex(where: { $0.kind == "announce" }) {
            queue.insert(item, at: i)
        } else {
            queue.append(item)
        }
        pump()
    }

    /// Called on every partial transcript the user produces.
    func userIsTalking() {
        lastHeard = Date()
        bargeIn()
    }

    func stopAll() {
        queue.removeAll()
        bargeIn()
    }

    private func pump() {
        guard current == nil, !queue.isEmpty else { return }
        if Date().timeIntervalSince(lastHeard) < 1.2 {
            retry?.cancel()
            retry = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled { self?.pump() }
            }
            return
        }
        play(queue.removeFirst())
    }

    private func play(_ item: Item) {
        current = item
        onSpeakingChange(item.text)
        if engine == "browser" {
            let u = AVSpeechUtterance(string: item.text)
            u.voice = Self.pickVoice(voiceName)
            u.rate = 0.52
            utterance = u
            synth.speak(u)
        } else {
            Task {
                var comps = URLComponents(string: "http://127.0.0.1:\(port)/tts")!
                comps.queryItems = [URLQueryItem(name: "text", value: item.text)]
                guard let (data, resp) = try? await URLSession.shared.data(from: comps.url!),
                      (resp as? HTTPURLResponse)?.statusCode == 200,
                      let p = try? AVAudioPlayer(data: data), current?.id == item.id else {
                    finished(item.id)
                    return
                }
                p.delegate = self
                player = p
                p.play()
            }
        }
    }

    private func bargeIn() {
        guard let item = current else { return }
        synth.stopSpeaking(at: .immediate)
        player?.stop()
        finished(item.id)
    }

    fileprivate func finished(_ id: UUID?) {
        guard let current, id == nil || current.id == id else { return }
        self.current = nil
        player = nil
        utterance = nil
        onSpeakingChange(nil)
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            self?.pump()
        }
    }

    /// Is this transcript just our own voice leaking back into the mic? Echo cancellation should stop
    /// most of it; this catches the rest. A lone "stop"/"wait" always counts as the user.
    func isEcho(_ text: String) -> Bool {
        guard let current else { return false }
        let words = { (s: String) in
            s.lowercased().components(separatedBy: CharacterSet.alphanumerics.union(.init(charactersIn: "'")).inverted).filter { !$0.isEmpty }
        }
        let heard = words(text)
        if heard.count == 1, ["stop", "wait", "quiet", "shush", "enough"].contains(heard[0]) { return false }
        let spoken = Set(words(current.text))
        let novel = heard.filter { !spoken.contains($0) }.count
        return heard.count < 2 || Double(novel) / Double(heard.count) < 0.5
    }

    private static func pickVoice(_ name: String) -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices()
        let named = voices.filter { $0.name.hasPrefix(name) }
        let pool = named.isEmpty ? voices.filter { $0.language == "en-GB" } : named
        return pool.max { $0.quality.rawValue < $1.quality.rawValue } ?? AVSpeechSynthesisVoice(language: "en-GB")
    }
}

extension SpeechOut: AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    // Only finish if the callback is for what's playing now, not a sentence already cut off.
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let ref = ObjectIdentifier(utterance)
        Task { @MainActor in
            if let u = self.utterance, ObjectIdentifier(u) == ref { self.finished(nil) }
        }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let ref = ObjectIdentifier(player)
        Task { @MainActor in
            if let p = self.player, ObjectIdentifier(p) == ref { self.finished(nil) }
        }
    }
}
