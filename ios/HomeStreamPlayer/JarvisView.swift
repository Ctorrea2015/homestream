import SwiftUI

/// Jarvis HUD — Stark-industry style console with live Pi stats and voice control.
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
    @State private var voiceHandled = false
    @State private var stats: API.SystemStats?
    @State private var status: [String: Bool] = [:]
    @State private var phase = false
    @State private var toolsExpanded = false

    private let cyan = Color(red: 0.0, green: 0.92, blue: 1.0)

    var body: some View {
        ZStack {
            Color(red: 0.01, green: 0.04, blue: 0.07).ignoresSafeArea()
            // faint grid
            VStack(spacing: 0) { ForEach(0..<28, id: \.self) { _ in
                Rectangle().fill(cyan.opacity(0.035)).frame(height: 1)
            }}.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 16) {
                    // ── Header ─────────────────────────────────────────
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("J.A.R.V.I.S.").font(.system(.title3, design: .monospaced)).bold().foregroundStyle(cyan)
                            Text("HomeStream command interface").font(.caption2).foregroundStyle(cyan.opacity(0.6))
                        }
                        Spacer()
                        Text(stats?.ip ?? "—").font(.caption2.monospacedDigit()).foregroundStyle(cyan.opacity(0.7))
                    }
                    .padding(.horizontal)

                    // ── Animated core ──────────────────────────────────
                    ZStack {
                        ForEach(0..<4, id: \.self) { i in
                            Circle()
                                .stroke(cyan.opacity(0.10 + Double(i) * 0.05), lineWidth: 1)
                                .frame(width: 150 + CGFloat(i * 34), height: 150 + CGFloat(i * 34))
                                .rotationEffect(.degrees(phase ? (i % 2 == 0 ? 360 : -360) : 0))
                        }
                        Circle().stroke(cyan.opacity(0.5), lineWidth: 2)
                            .frame(width: 110, height: 110)
                        ZStack {
                            Circle().fill(cyan.opacity(0.12)).frame(width: 96, height: 96)
                            Image(systemName: speech.listening ? "mic.fill" : (speech.speaking ? "waveform" : "sparkles"))
                                .font(.system(size: 36)).foregroundStyle(cyan)
                        }
                    }
                    .frame(height: 230)
                    .onAppear { withAnimation(.linear(duration: 18).repeatForever(autoreverses: false)) { phase = true } }

                    // ── Live stat rings ─────────────────────────────────
                    HStack(spacing: 14) {
                        StatRing(label: "CPU", value: Double(stats?.cpu ?? 0), maxValue: 100, text: "\(stats?.cpu ?? 0)%", cyan: cyan)
                        StatRing(label: "RAM", value: Double(stats?.ramUsedGB ?? 0), maxValue: Double(stats?.ramTotalGB ?? 1),
                                 text: "\(stats?.ramUsedGB ?? 0)/\(stats?.ramTotalGB ?? 0)G", cyan: cyan)
                        StatRing(label: "DISK", value: Double(stats?.diskFreeGB ?? 0), maxValue: 120,
                                 text: "\(stats?.diskFreeGB ?? 0)G", cyan: cyan)
                    }
                    .padding(.horizontal)

                    // ── Tool status ─────────────────────────────────────
                    HStack(spacing: 8) {
                        StatusPill(name: "ENGINE", on: true, cyan: cyan)
                        StatusPill(name: "IPTV", on: true, cyan: cyan)
                        StatusPill(name: "GEMINI", on: status["configured"] ?? false, cyan: cyan)
                        StatusPill(name: "LOCAL AI", on: status["ollama"] ?? false, cyan: cyan)
                        StatusPill(name: "PROJECTOR", on: status["broadlink"] ?? false, cyan: cyan)
                        StatusPill(name: "FIRE TV", on: status["firetv"] ?? false, cyan: cyan)
                    }
                    .padding(.horizontal)

                    // ── Console ─────────────────────────────────────────
                    VStack(spacing: 10) {
                        HStack {
                            Image(systemName: "chevron.right").foregroundStyle(cyan)
                            TextField("Issue a command…", text: $command)
                                .textFieldStyle(.plain).foregroundStyle(cyan).font(.system(.body, design: .monospaced))
                                .submitLabel(.go).onSubmit { Task { await ask() } }
                        }
                        .padding(12).background(cyan.opacity(0.07)).cornerRadius(8)
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(cyan.opacity(0.25), lineWidth: 1))

                        HStack(spacing: 10) {
                            Button {
                                Task {
                                    if speech.listening { speech.stopListening() }
                                    else { voiceHandled = false; await speech.startListening() }
                                }
                            } label: {
                                Label(speech.listening ? "LISTENING" : "VOICE INPUT",
                                      systemImage: speech.listening ? "mic.slash.fill" : "mic.fill")
                                    .font(.caption.bold()).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered).tint(cyan)

                            Button { Task { await ask() } } label: {
                                if busy { ProgressView().tint(cyan).frame(maxWidth: .infinity) }
                                else { Label("EXECUTE", systemImage: "paperplane.fill").font(.caption.bold()).frame(maxWidth: .infinity) }
                            }
                            .buttonStyle(.borderedProminent).tint(cyan)
                            .disabled(busy || command.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                        if !speech.transcript.isEmpty && speech.listening {
                            Text("> \(speech.transcript)").font(.caption.monospaced()).foregroundStyle(cyan.opacity(0.8))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        if !speech.errorText.isEmpty {
                            Text(speech.errorText).font(.caption2).foregroundStyle(.red)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(.horizontal)

                    // ── Output ──────────────────────────────────────────
                    if !reply.isEmpty || !error.isEmpty || !steps.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text("// RESPONSE").font(.caption2.bold()).foregroundStyle(cyan.opacity(0.7))
                                Spacer()
                                if !reply.isEmpty {
                                    if speech.speaking {
                                        Text("SPEAKING").font(.caption2.bold()).foregroundStyle(cyan)
                                    }
                                    Button { speech.speak(reply) } label: { Image(systemName: "speaker.wave.2.fill") }
                                    Button { speech.stopSpeaking() } label: { Image(systemName: "speaker.slash.fill") }
                                }
                            }
                            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(.red) }
                            if !reply.isEmpty { Text(reply).font(.callout.monospaced()).foregroundStyle(cyan) }
                            ForEach(steps, id: \.self) { line in
                                Text(line).font(.caption2.monospaced()).foregroundStyle(cyan.opacity(0.7))
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12).background(cyan.opacity(0.05)).cornerRadius(8)
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(cyan.opacity(0.2), lineWidth: 1))
                        .padding(.horizontal)
                    }

                    // ── Quick commands ──────────────────────────────────
                    VStack(alignment: .leading, spacing: 6) {
                        Text("// QUICK COMMANDS").font(.caption2.bold()).foregroundStyle(cyan.opacity(0.7))
                        ForEach(["Jarvis, play The Hunchback", "Jarvis, play ESPN", "Jarvis, play Fear Factor season 1 episode 3", "Jarvis, what channels do we have?"], id: \.self) { s in
                            Button { command = s; Task { await ask() } } label: {
                                Text(s).font(.caption.monospaced()).frame(maxWidth: .infinity, alignment: .leading)
                            }.buttonStyle(.plain).foregroundStyle(cyan.opacity(0.85))
                        }
                        Text("// VOICE v2 · FINAL RESULT + FALLBACK")
                            .font(.caption2.monospaced()).foregroundStyle(cyan.opacity(0.35))
                            .padding(.top, 8)
                    }
                    .padding(.horizontal).padding(.bottom, 20)
                }
            }
        }
        .navigationTitle("Jarvis")
        .sheet(item: $playing) { stream in
            // Live IPTV needs the live player: the movie player applies a saved
            // resume position to the rolling HLS window (seek into deleted
            // segments -> freeze) and dismisses on VLC's .ended event (live HLS
            // gaps fire .ended -> "it stops"). Torrents keep the movie player.
            if stream.url.contains("/api/iptv/"),
               let u = stream.streamURL {
                IPTVVLCPlayerView(url: u, title: stream.title, channelURL: nil, settings: settings)
            } else {
                PlayerView(stream: stream, title: stream.title, resumeKey: "jarvis-\(stream.title)")
            }
        }
        .onAppear {
            // Give the speech coordinator the Pi URL for Eleven Labs TTS.
            speech.baseURL = settings.base
            // Hands-free: EVERY time the HUD opens, start listening. Speak,
            // then pause — the recognizer finalizes and submits on its own.
            voiceHandled = false
            if !speech.listening { Task { await speech.startListening() } }
        }
        .task {
            await loadStatus()
            refreshStats()
        }
        .onChange(of: playing != nil) { active in
            // Don't leave the mic running behind a full-screen player.
            if active {
                speech.autoRelisten = false
                if speech.listening { speech.stopListening() }
            }
        }
        .onDisappear {
            speech.autoRelisten = false
            speech.stopSpeaking()
        }
        .onChange(of: speech.finalText) { text in
            // Submitted only after the recognizer's FINAL result — a quick
            // "hi" isn't lost while its partial transcript is still empty.
            guard !text.isEmpty, !voiceHandled else { return }
            voiceHandled = true
            speech.finalText = ""
            command = ""
            Task { await self.ask(text: text) }
        }
        .onChange(of: speech.listening) { listening in
            // Conversation mode reopens the mic on its own — reset the guard
            // for the next command (otherwise turn 2 is silently ignored).
            if listening { voiceHandled = false; return }
            // Fallback: if the final-result callback is missed, use whatever
            // text the recognizer already delivered. voiceHandled prevents a
            // double submit when both paths fire.
            guard !voiceHandled else { return }
            let t = speech.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return }
            voiceHandled = true
            speech.transcript = ""
            command = ""
            Task { await self.ask(text: t) }
        }
    }

    func loadStatus() async {
        struct S: Decodable {
            let configured: Bool?
            let broadlink: Bool?
            let firetv: Bool?
            let ollama: O?
            struct O: Decodable { let enabled: Bool? }
        }
        guard let (data, res) = try? await URLSession.shared.data(from: settings.base.appendingPathComponent("/api/jarvis")),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let s = try? JSONDecoder().decode(S.self, from: data) else { return }
        status = [
            "configured": s.configured ?? false,
            "ollama": s.ollama?.enabled ?? false,
            "broadlink": s.broadlink ?? false,
            "firetv": s.firetv ?? false,
        ]
    }

    func refreshStats() {
        Task {
            stats = await API(base: settings.base).systemStats()
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            refreshStats()
        }
    }

    func ask(text override: String? = nil) async {
        let text = (override ?? command).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        busy = true; error = ""; reply = ""; steps = []
        let result = await API(base: settings.base).jarvis(text)
        reply = result.reply; steps = result.steps; error = result.error ?? ""
        busy = false
        if let url = result.streamURL, let u = URL(string: url) {
            playing = API.Stream(title: result.streamTitle ?? "Jarvis", url: u.absoluteString, behaviorHints: nil)
            steps.append("▶ Playing on this iPhone")
        }
        if autoSpeak && error.isEmpty { speech.speak(reply) }
    }
}

// MARK: - HUD components

struct StatRing: View {
    let label: String
    let value: Double
    let maxValue: Double
    let text: String
    let cyan: Color
    var body: some View {
        VStack(spacing: 2) {
            ZStack {
                Circle().stroke(cyan.opacity(0.15), lineWidth: 6)
                Circle().trim(from: 0, to: CGFloat(min(Swift.max(0, value / Swift.max(1, maxValue)), 1)))
                    .stroke(cyan, style: StrokeStyle(lineWidth: 6, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Text(text).font(.caption2.monospacedDigit()).foregroundStyle(cyan)
            }
            .frame(width: 78, height: 78)
            Text(label).font(.caption2.bold()).foregroundStyle(cyan.opacity(0.7))
        }
    }
}

struct StatusPill: View {
    let name: String
    let on: Bool
    let cyan: Color
    var body: some View {
        Text(name).font(.caption2.bold())
            .padding(.horizontal, 7).padding(.vertical, 4)
            .foregroundStyle(on ? cyan : .gray)
            .background((on ? cyan : .gray).opacity(on ? 0.14 : 0.08))
            .clipShape(Capsule())
            .overlay(Capsule().stroke((on ? cyan : .gray).opacity(0.35), lineWidth: 1))
    }
}
