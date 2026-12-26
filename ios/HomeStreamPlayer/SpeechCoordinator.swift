import Foundation
import AVFoundation
import Speech

/// Handles voice input (you talk) and voice output (Jarvis talks back).
@MainActor
final class SpeechCoordinator: NSObject, ObservableObject, SFSpeechRecognizerDelegate {
    @Published var transcript = "" {
        didSet { scheduleAutoStop() }   // no new words for a moment → end speech automatically
    }
    @Published var finalText = ""      // set once, after stop — short words like "hi" land here
    @Published var listening = false
    @Published var speaking = false
    @Published var errorText = ""
    @Published var micLevel: Float = 0   // 0..1 live input level, for HUD diagnostics

    // Both recognizers run in parallel so Missy understands English or Spanish
    // without a manual switch. The higher-confidence transcript wins.
    private let speechRecognizers = [
        SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
        SFSpeechRecognizer(locale: Locale(identifier: "es-ES")),
    ].compactMap { $0 }
    private var recognitionRequests: [SFSpeechAudioBufferRecognitionRequest] = []
    private var recognitionTasks: [SFSpeechRecognitionTask] = []
    private var bestTranscript = ""
    private var bestConfidence: Float = 0
    private let audioEngine = AVAudioEngine()
    private let synthesizer = AVSpeechSynthesizer()
    private var finalDelivered = false
    private var finalizeTimer: Task<Void, Never>?
    private var silenceTask: Task<Void, Never>?
    private var audioPlayer: AVAudioPlayer?
    private var ttsTask: Task<Void, Never>?
    private var ackPlayer: AVAudioPlayer?
    private var ackTask: Task<Void, Never>?
    private var ackPending = false
    private var pendingReply: String?
    private let ackText = "Yeah, yeah, I'm on it."
    /// Pi base URL — used to fetch Jarvis's Eleven Labs voice.
    var baseURL: URL?
    /// After Jarvis finishes speaking, reopen the mic for the next command.
    var autoRelisten = false

    override init() {
        super.init()
        speechRecognizers.forEach { $0.delegate = self }
        synthesizer.delegate = self
    }

    /// Ask for mic + speech permissions. Call once before listening.
    func authorize() async -> Bool {
        let mic: Bool = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            AVAudioSession.sharedInstance().requestRecordPermission { granted in c.resume(returning: granted) }
        }
        guard mic else { errorText = "Microphone permission denied — enable in Settings"; return false }
        let speech: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { (c: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
            SFSpeechRecognizer.requestAuthorization { status in c.resume(returning: status) }
        }
        guard speech == .authorized else { errorText = "Speech permission denied — enable in Settings"; return false }
        return true
    }

    /// Start listening; recognized words stream into `transcript`.
    /// English and Spanish recognizers run in parallel — the one with the
    /// higher transcription confidence wins, so either language works.
    func startListening() async {
        errorText = ""
        guard await authorize() else { return }
        let available = speechRecognizers.filter { $0.isAvailable }
        guard !available.isEmpty else {
            errorText = "Speech recognition unavailable"
            return
        }
        recognitionTasks.forEach { $0.cancel() }
        recognitionTasks = []
        recognitionRequests = []
        finalizeTimer?.cancel()
        silenceTask?.cancel()
        finalDelivered = false
        transcript = ""
        finalText = ""
        bestTranscript = ""
        bestConfidence = 0

        let session = AVAudioSession.sharedInstance()
        // .voiceChat enables the iPhone's voice processing (AGC + noise suppression)
        // instead of .measurement's raw, often too-quiet input.
        try? session.setCategory(.record, mode: .voiceChat, options: .duckOthers)
        try? session.setActive(true, options: .notifyOthersOnDeactivation)

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)

        for recognizer in available {
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            recognitionRequests.append(request)
            let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                guard let self = self else { return }
                // Surface recognizer failures instead of failing silently with
                // no transcript and no error message.
                if let error = error, result == nil {
                    let ns = error as NSError
                    let cancelled = ns.domain == "com.apple.SpeechRecognitionErrorDomain" && ns.code == 203
                    if !cancelled && self.listening {
                        Task { @MainActor in self.errorText = "Speech error: \(error.localizedDescription)" }
                    }
                    return
                }
                guard let r = result else { return }
                Task { @MainActor in
                    let text = r.bestTranscription.formattedString
                    // Mean confidence across segments — higher wins between
                    // the English and Spanish recognizers.
                    let segs = r.bestTranscription.segments
                    let conf = segs.isEmpty ? 0 : segs.reduce(Float(0)) { $0 + $1.confidence } / Float(segs.count)
                    if !text.isEmpty, conf >= self.bestConfidence {
                        self.bestConfidence = conf
                        self.bestTranscript = text
                        self.transcript = text
                    }
                    if r.isFinal { self.finish() }
                }
            }
            recognitionTasks.append(task)
        }

        var lastLevelAt = Date.distantPast
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            for request in self.recognitionRequests { request.append(buffer) }
            let now = Date()
            if now.timeIntervalSince(lastLevelAt) > 0.1 {
                lastLevelAt = now
                let level = buffer.rmsLevel
                Task { @MainActor in self.micLevel = level }
            }
        }
        audioEngine.prepare()
        do { try audioEngine.start() }
        catch { errorText = "Audio error: \(error.localizedDescription)"; stopListening(); return }

        listening = true
    }

    /// Stop automatically once the speaker has been quiet for ~1.2s. The
    /// recognizer only fires isFinal when endAudio() is called, so without
    /// this the mic stayed in LISTENING until the user tapped the button.
    private func scheduleAutoStop() {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard listening, !text.isEmpty else { return }
        silenceTask?.cancel()
        silenceTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            guard self.listening,
                  self.transcript.trimmingCharacters(in: .whitespacesAndNewlines) == text else { return }
            self.stopListening()
        }
    }

    /// User tapped stop (or the silence timer fired): end audio but WAIT for
    /// the recognizer's final result. Grabbing the partial transcript here
    /// lost short commands like "hi".
    func stopListening() {
        if !listening && recognitionTasks.isEmpty && recognitionRequests.isEmpty { return }
        recognitionRequests.forEach { $0.endAudio() }
        recognitionRequests = []
        finalizeTimer?.cancel()
        finalizeTimer = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 2_000_000_000)   // safety net
            self.finish()
        }
    }

    /// Deliver the final text exactly once and tear down the audio session.
    private func finish() {
        guard !finalDelivered else { return }
        finalDelivered = true
        finalizeTimer?.cancel(); finalizeTimer = nil
        silenceTask?.cancel(); silenceTask = nil
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        let tasks = recognitionTasks
        recognitionTasks = []       // clear before cancel → reentrant callback bails
        tasks.forEach { $0.cancel() }
        listening = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        let text = (bestTranscript.isEmpty ? transcript : bestTranscript)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        transcript = ""
        if !text.isEmpty { finalText = text }
    }

    /// Warm the short acknowledgement in the Pi's TTS cache at HUD open, so
    /// the first command also gets an instant acknowledgement instead of a
    /// 2s wait. Only fetches — nothing is played.
    func prewarmAck() {
        guard let base = baseURL else { return }
        Task { @MainActor in _ = await Self.customVoiceAudio(base: base, text: self.ackText) }
    }

    /// Play a quick cloned-voice acknowledgement the moment a command is
    /// submitted. The real reply interrupts it when ready.
    func playAck() {
        guard let base = baseURL else { return }
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.duckOthers])
        try? session.setActive(true, options: .notifyOthersOnDeactivation)
        ackTask?.cancel()
        ackPlayer?.stop(); ackPlayer = nil
        pendingReply = nil
        ackPending = true   // set BEFORE the async fetch — a fast reply can queue
        ackTask = Task { @MainActor in
            guard let data = await Self.customVoiceAudio(base: base, text: self.ackText),
                  !Task.isCancelled, self.ackPending else { return }
            do {
                let p = try AVAudioPlayer(data: data)
                p.delegate = self
                p.volume = 0.9
                p.prepareToPlay()
                self.ackPlayer = p
                p.play()
            } catch {}
        }
    }

    /// Missy speaks the reply aloud. If the short acknowledgement is still
    /// playing, queue the reply so the whole line is heard instead of being
    /// cut off at "Yeah, yeah".
    func speak(_ text: String) {
        guard !text.isEmpty else { return }
        if ackPending || ackPlayer?.isPlaying == true {
            pendingReply = text
            speaking = true
            return
        }
        speakNow(text)
    }

    private func speakNow(_ text: String) {
        // Voice input leaves the session in .record and deactivated. Without
        // an active playback session NOTHING produces sound.
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.duckOthers])
        try? session.setActive(true, options: .notifyOthersOnDeactivation)
        synthesizer.stopSpeaking(at: .immediate)
        ackPending = false   // a late ack must not play over the real reply
        audioPlayer?.stop()
        audioPlayer = nil
        autoRelisten = true
        speaking = true
        ttsTask?.cancel()
        ttsTask = Task { @MainActor in
            if let base = self.baseURL,
               let data = await Self.customVoiceAudio(base: base, text: text),
               !Task.isCancelled {
                do {
                    let p = try AVAudioPlayer(data: data)
                    p.delegate = self
                    p.volume = 1.0
                    p.prepareToPlay()
                    self.audioPlayer = p
                    if p.play() { return }   // finish callback reopens the mic
                } catch {
                    print("[speech] custom voice playback failed: \(error)")
                }
            }
            guard !Task.isCancelled else { return }
            self.speakLocal(text)
        }
    }

    /// Ask the Pi to synthesize the reply. Returns nil on any failure so the
    /// caller falls back to on-device speech (works even offline / no key).
    private static func customVoiceAudio(base: URL, text: String) async -> Data? {
        var req = URLRequest(url: base.appendingPathComponent("/api/jarvis/tts"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 45   // long replies can take ~26s on the Pi CPUs
        req.httpBody = try? JSONEncoder().encode(["text": text])
        guard let (data, res) = try? await URLSession.shared.data(for: req),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    private func speakLocal(_ text: String) {
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "en-US")
            ?? AVSpeechSynthesisVoice(language: "en")
        utterance.rate = 0.52
        utterance.pitchMultiplier = 1.05
        utterance.volume = 1.0
        synthesizer.speak(utterance)
    }

    private func speechFinished() {
        speaking = false
        if autoRelisten {
            autoRelisten = false
            Task { await startListening() }
        }
    }

    func stopSpeaking() {
        autoRelisten = false
        pendingReply = nil
        ackPending = false
        ackTask?.cancel(); ackPlayer?.stop(); ackPlayer = nil
        ttsTask?.cancel(); ttsTask = nil
        audioPlayer?.stop(); audioPlayer = nil
        synthesizer.stopSpeaking(at: .immediate)
        speaking = false
    }
}

extension SpeechCoordinator: AVAudioPlayerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            if player === self.ackPlayer {
                // Full acknowledgement finished — now say the queued reply.
                self.ackPlayer = nil
                self.ackPending = false
                if let pending = self.pendingReply {
                    self.pendingReply = nil
                    self.speakNow(pending)
                }
                return
            }
            self.audioPlayer = nil
            self.speechFinished()
        }
    }
}

extension SpeechCoordinator: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            self.speechFinished()   // conversation mode: mic back on
        }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speaking = false }
    }
}

private extension AVAudioPCMBuffer {
    var rmsLevel: Float {
        guard let channel = floatChannelData else { return 0 }
        let n = Int(frameLength)
        guard n > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<n { let v = channel[0][i]; sum += v * v }
        return min(1, sqrt(sum / Float(n)) * 8)
    }
}
