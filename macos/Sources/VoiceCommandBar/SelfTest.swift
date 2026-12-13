import AVFoundation
import Speech

/// `--selftest`: feed a synthesised sentence through the recogniser as mono and as 5-channel audio
/// (the shape voice processing produces) and log both transcripts. Diagnostic only.
@MainActor
enum SelfTest {
    static func run() async {
        let wav = NSTemporaryDirectory() + "vc-selftest.wav"
        let say = Process()
        say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        say.arguments = ["-o", wav, "--data-format=LEF32@48000", "start a session on horizon to run the tests"]
        try? say.run()
        say.waitUntilExit()
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: wav)),
              let mono = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: mono)) != nil else {
            DiagLog.write("selftest: couldn't synthesise audio")
            return
        }
        DiagLog.write("selftest: audio \(mono.format) frames \(mono.frameLength)")
        DiagLog.write("selftest mono: \(await recognise(chunks(mono)))")

        // More than two channels needs an explicit layout, or AVAudioFormat returns nil.
        let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | 5)!
        let five = AVAudioFormat(standardFormatWithSampleRate: mono.format.sampleRate, channelLayout: layout)
        let multi = AVAudioPCMBuffer(pcmFormat: five, frameCapacity: mono.frameLength)!
        multi.frameLength = mono.frameLength
        for ch in 0..<5 {
            let dst = multi.floatChannelData![ch]
            for i in 0..<Int(mono.frameLength) { dst[i] = ch == 0 ? mono.floatChannelData![0][i] : 0 }
        }
        DiagLog.write("selftest 5ch: \(await recognise(chunks(multi)))")
        DiagLog.write("selftest 5ch→mono: \(await recognise(chunks(multi).map(SpeechIn.downmixToMono)))")
    }

    private static func chunks(_ b: AVAudioPCMBuffer, size: AVAudioFrameCount = 4800) -> [AVAudioPCMBuffer] {
        var out: [AVAudioPCMBuffer] = []
        var start: AVAudioFrameCount = 0
        while start < b.frameLength {
            let n = min(size, b.frameLength - start)
            let c = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: n)!
            c.frameLength = n
            for ch in 0..<Int(b.format.channelCount) {
                c.floatChannelData![ch].update(from: b.floatChannelData![ch] + Int(start), count: Int(n))
            }
            out.append(c)
            start += n
        }
        return out
    }

    private static func recognise(_ buffers: [AVAudioPCMBuffer]) async -> String {
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-GB"))!
        let request = SFSpeechAudioBufferRecognitionRequest()
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
        return await withCheckedContinuation { cont in
            var done = false
            let task = recognizer.recognitionTask(with: request) { result, error in
                guard !done else { return }
                if let result, result.isFinal { done = true; cont.resume(returning: "\"\(result.bestTranscription.formattedString)\"") }
                else if let error { done = true; cont.resume(returning: "error \(error.localizedDescription)") }
            }
            for b in buffers { request.append(b) }
            request.endAudio()
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
                if !done { done = true; task.cancel(); cont.resume(returning: "timeout, no result") }
            }
        }
    }
}
