import Foundation
import AVFoundation
import Speech

/// Handles voice input (you talk) and voice output (Jarvis talks back).
@MainActor
final class SpeechCoordinator: NSObject, ObservableObject, SFSpeechRecognizerDelegate {
    @Published var transcript = ""
    @Published var listening = false
    @Published var speaking = false
    @Published var errorText = ""

    private let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private let audioEngine = AVAudioEngine()
    private let synthesizer = AVSpeechSynthesizer()

    override init() {
        super.init()
        speechRecognizer?.delegate = self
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
    func startListening() async {
        errorText = ""
        guard await authorize(), let recognizer = speechRecognizer, recognizer.isAvailable else {
            if errorText.isEmpty { errorText = "Speech recognition unavailable" }
            return
        }
        recognitionTask?.cancel()
        recognitionTask = nil
        transcript = ""

        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.record, mode: .measurement, options: .duckOthers)
        try? session.setActive(true, options: .notifyOthersOnDeactivation)

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        recognitionRequest = request

        let inputNode = audioEngine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }
        audioEngine.prepare()
        do { try audioEngine.start() }
        catch { errorText = "Audio error: \(error.localizedDescription)"; stopListening(); return }

        listening = true
        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, err in
            guard let self = self else { return }
            Task { @MainActor in
                if let r = result {
                    self.transcript = r.bestTranscription.formattedString
                }
                if err != nil || result?.isFinal == true {
                    self.stopListening()
                }
            }
        }
    }

    func stopListening() {
        // The recognizer's cancel callback calls this again — bail out so we
        // don't remove a tap twice or re-trigger the submit path.
        if !listening && recognitionTask == nil && recognitionRequest == nil { return }
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        let task = recognitionTask
        recognitionTask = nil       // clear before cancel → reentrant call bails out
        task?.cancel()
        listening = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Jarvis speaks the reply aloud.
    func speak(_ text: String) {
        guard !text.isEmpty else { return }
        synthesizer.stopSpeaking(at: .immediate)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: "en-US")
        utterance.rate = 0.52
        utterance.pitchMultiplier = 1.05
        synthesizer.speak(utterance)
        speaking = true
    }

    func stopSpeaking() {
        synthesizer.stopSpeaking(at: .immediate)
        speaking = false
    }
}

extension SpeechCoordinator: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speaking = false }
    }
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speaking = false }
    }
}
