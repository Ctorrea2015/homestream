import SwiftUI

/// Jarvis — talk to your HomeStream AI agent on the Pi.
struct JarvisView: View {
    @EnvironmentObject var settings: Settings
    @StateObject private var speech = SpeechCoordinator()
    @State private var command = ""
    @State private var reply = ""
    @State private var steps: [String] = []
    @State private var error = ""
    @State private var busy = false
    @State private var autoSpeak = true
    @State private var playing: API.Stream?

    private let suggestions = [
        "Jarvis, play Fear Factor",
        "Jarvis, turn on the projector",
        "Jarvis, play Titanic on the TV",
        "Jarvis, turn off the projector",
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    // Hero with a talking indicator
                    VStack(spacing: 8) {
                        ZStack {
                            Circle().fill(Color.red.opacity(speech.listening || speech.speaking ? 0.3 : 0.15))
                                .frame(width: 90, height: 90)
                            Image(systemName: speech.listening ? "mic.fill" : (speech.speaking ? "waveform" : "sparkles"))
                                .font(.system(size: 40)).foregroundStyle(.red)
                        }
                        Text(speech.listening ? "Listening…" : (speech.speaking ? "Jarvis is speaking…" : "Jarvis"))
                            .font(.title).bold()
                        Text("Your HomeStream AI assistant").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .padding(.top, 20)

                    // Voice button + command input
                    VStack(spacing: 10) {
                        Button {
                            Task {
                                if speech.listening { speech.stopListening() }
                                else { await speech.startListening() }
                            }
                        } label: {
                            Label(speech.listening ? "Stop listening" : "🎤 Talk to Jarvis",
                                  systemImage: speech.listening ? "mic.slash.fill" : "mic.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(speech.listening ? .red : .orange)

                        // Live transcript while listening
                        if !speech.transcript.isEmpty && speech.listening {
                            Text(speech.transcript).font(.subheadline).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        TextField("Or type a command…", text: $command)
                            .textFieldStyle(.roundedBorder)
                            .submitLabel(.go)
                            .onSubmit { Task { await ask() } }

                        HStack {
                            Button {
                                Task { await ask() }
                            } label: {
                                if busy { ProgressView().tint(.white).frame(maxWidth: .infinity) }
                                else { Label("Ask Jarvis", systemImage: "paperplane.fill").frame(maxWidth: .infinity) }
                            }
                            .buttonStyle(.borderedProminent).tint(.red)
                            .disabled(busy || command.trimmingCharacters(in: .whitespaces).isEmpty)

                            Toggle("Speak replies", isOn: $autoSpeak)
                                .toggleStyle(.button).font(.caption)
                        }
                    }
                    .padding(.horizontal)

                    // Suggestions
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Try saying").font(.headline)
                        ForEach(suggestions, id: \.self) { s in
                            Button { command = s; Task { await ask() } } label: {
                                Text(s).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(.horizontal)

                    // Error
                    if !speech.errorText.isEmpty {
                        Text(speech.errorText).font(.caption).foregroundStyle(.red).padding(.horizontal)
                    }

                    // Response — with a replay button
                    if !reply.isEmpty || !error.isEmpty || !steps.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("Jarvis").font(.headline)
                                Spacer()
                                if !reply.isEmpty {
                                    Button { speech.speak(reply) } label: {
                                        Image(systemName: "speaker.wave.2.fill")
                                    }
                                    Button { speech.stopSpeaking() } label: {
                                        Image(systemName: "speaker.slash.fill")
                                    }
                                }
                            }
                            if !error.isEmpty { Text(error).foregroundStyle(.red).font(.subheadline) }
                            if !reply.isEmpty { Text(reply).font(.body) }
                            ForEach(steps, id: \.self) { line in
                                Text(line).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
                        .padding(.horizontal)
                    }
                }
            }
            .navigationTitle("Jarvis")
            .sheet(item: $playing) { stream in
                PlayerView(stream: stream, title: stream.title, resumeKey: "jarvis-\(stream.title)")
            }
            .onChange(of: speech.listening) { listening in
                if !listening && !speech.transcript.isEmpty {
                    command = speech.transcript
                    Task { await ask() }
                }
            }
        }
    }

    func ask() async {
        let text = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        busy = true
        error = ""
        reply = ""
        steps = []
        let result = await API(base: settings.base).jarvis(text)
        reply = result.reply
        steps = result.steps
        error = result.error ?? ""
        busy = false
        // If Jarvis started a movie, open it right here on the iPhone.
        if let url = result.streamURL, let streamURL = URL(string: url) {
            let stream = API.Stream(title: result.streamTitle ?? "Jarvis", url: streamURL.absoluteString, behaviorHints: nil)
            playing = stream
            steps.append("▶ Playing on this iPhone")
        }
        if autoSpeak && error.isEmpty { speech.speak(reply) }
    }
}
