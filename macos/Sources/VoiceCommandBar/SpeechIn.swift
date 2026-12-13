import AVFoundation
import Speech

/// Continuous on-device speech recognition. An utterance ends after a short pause; then a fresh
/// recognition request starts, which also keeps each request well under the recogniser's time limit.
@MainActor
final class SpeechIn {
    var onPartial: (String) -> Void = { _ in }
    var onFinal: (String) -> Void = { _ in }
    var onError: (String) -> Void = { _ in }

    /// Seconds of no new words before what was heard is sent.
    var endOfUtterance: TimeInterval = 0.9

    private let engine = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-GB")) ?? SFSpeechRecognizer()!
    private let requestBox = RequestBox()
    private var task: SFSpeechRecognitionTask?
    private var latest = ""
    private var silence: Task<Void, Never>?
    private var generation = 0
    private var running = false

    static func requestPermissions() async -> Bool {
        let speech = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0 == .authorized) }
        }
        let mic = await AVCaptureDevice.requestAccess(for: .audio)
        DiagLog.write("permissions: speech=\(speech) (status \(SFSpeechRecognizer.authorizationStatus().rawValue)) mic=\(mic) (status \(AVCaptureDevice.authorizationStatus(for: .audio).rawValue))")
        return speech && mic
    }

    func start() throws {
        guard !running else { return }
        let input = engine.inputNode
        // Voice processing gives echo cancellation, so our own speech isn't heard as the user's.
        DiagLog.write("start: recognizer available=\(recognizer.isAvailable) onDevice=\(recognizer.supportsOnDeviceRecognition) locale=\(recognizer.locale.identifier)")
        do {
            try input.setVoiceProcessingEnabled(true)
            if #available(macOS 14.0, *) {
                input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            }
            DiagLog.write("start: voice processing on")
        } catch {
            DiagLog.write("start: voice processing failed: \(error)")
            try? input.setVoiceProcessingEnabled(false)
        }
        let format = input.outputFormat(forBus: 0)
        DiagLog.write("start: input format \(format)")
        let box = requestBox
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            // Voice processing delivers several channels; the recogniser reports "no speech" unless it gets mono.
            box.append(SpeechIn.downmixToMono(buffer))
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            DiagLog.write("start: engine.start failed: \(error)")
            throw error
        }
        DiagLog.write("start: engine running")
        running = true
        newRequest()
    }

    func stop() {
        guard running else { return }
        running = false
        silence?.cancel()
        task?.cancel()
        task = nil
        requestBox.set(nil)
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    private func newRequest() {
        task?.cancel()
        latest = ""
        generation += 1
        let gen = generation
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
        requestBox.set(request)
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            if let error { DiagLog.write("recognition error: \(error.localizedDescription) [\((error as NSError).domain) \((error as NSError).code)]") }
            if let text, isFinal { DiagLog.write("heard: \(text.count) chars") }
            Task { @MainActor in
                guard let self, self.running, gen == self.generation else { return }
                if let text, !text.isEmpty, text != self.latest {
                    self.latest = text
                    self.onPartial(text)
                    self.armSilence(gen)
                }
                if isFinal {
                    self.flush(gen)
                } else if error != nil {
                    // Usually "no speech detected" after a long quiet spell; just start listening again,
                    // after a beat so a persistent failure can't spin.
                    if self.latest.isEmpty {
                        try? await Task.sleep(for: .seconds(1))
                        if gen == self.generation, self.running { self.newRequest() }
                    } else {
                        self.flush(gen)
                    }
                }
            }
        }
    }

    private func armSilence(_ gen: Int) {
        silence?.cancel()
        silence = Task { [weak self, endOfUtterance] in
            try? await Task.sleep(for: .seconds(endOfUtterance))
            guard !Task.isCancelled else { return }
            self?.flush(gen)
        }
    }

    private func flush(_ gen: Int) {
        guard gen == generation, running else { return }
        silence?.cancel()
        let text = latest
        newRequest()
        if !text.isEmpty { onFinal(text) }
    }
}

/// The audio tap runs on a realtime thread; this hands it the current request safely.
private final class RequestBox: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?

    func set(_ r: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        request?.endAudio()
        request = r
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        request?.append(buffer)
        lock.unlock()
    }
}

extension SpeechIn {
    /// Voice processing hands back several channels with the processed voice in channel 0; the
    /// recogniser wants mono, so pass channel 0 on its own.
    nonisolated static func downmixToMono(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer {
        guard buffer.format.channelCount > 1, let src = buffer.floatChannelData,
              let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1, interleaved: false),
              let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: buffer.frameLength) else { return buffer }
        out.frameLength = buffer.frameLength
        out.floatChannelData![0].update(from: src[0], count: Int(buffer.frameLength))
        return out
    }
}
