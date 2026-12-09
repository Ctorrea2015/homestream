import SwiftUI

/// Missy HUD — East Texas Neon: plum backdrop, amber glow, a little sass.
/// Player opens directly from a .sheet(item:) on this HUD (original behavior).
struct JarvisView: View {
    @EnvironmentObject var settings: Settings
    @Environment(\.dismiss) private var dismiss
    @StateObject private var speech = SpeechCoordinator()
    @State private var command = ""
    @State private var reply = ""
    @State private var steps: [String] = []
    @State private var error = ""
    @State private var busy = false
    @State private var autoSpeak = true
    @State private var playing: API.Stream?
    @State private var activeStream: API.Stream?
    @State private var engineName = "HomeStream"
    @State private var voiceHandled = false
    @State private var lastAskText = ""
    @State private var lastAskAt = Date.distantPast
    @State private var stats: API.SystemStats?
    @State private var statsTask: Task<Void, Never>?
    @State private var status: [String: Bool] = [:]
    @State private var phase = false

    private let accent = Color(red: 1.0, green: 0.55, blue: 0.15)
    private let plumTop = Color(red: 0.12, green: 0.04, blue: 0.08)
    private let plumBottom = Color(red: 0.04, green: 0.02, blue: 0.05)
    private let quickCommands = [
        "Missy, play The Hunchback",
        "Missy, play ESPN",
        "Missy, play Fear Factor season 1 episode 3",
        "Missy, what channels do we have?",
    ]

    var body: some View {
        ZStack {
            LinearGradient(colors: [plumTop, plumBottom], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()

            ScrollView {
                VStack(spacing: 18) {
                    header
                    orb
                    statusLine
                    console
                    if !reply.isEmpty || !error.isEmpty || !steps.isEmpty { responseCard }
                    nowPlayingCard
                    quickRow
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 26)
            }

            // Always-visible close button — the HUD covers the whole screen.
            Button { dismiss() } label: {
                Image(systemName: "xmark")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(10)
                    .background(Color.black.opacity(0.55), in: Circle())
            }
            .position(x: 36, y: 56)
            .zIndex(10)
        }
        .navigationTitle("Missy")
        .fullScreenCover(item: $playing) { stream in
            // Original behavior: the HUD presents the player directly.
            if stream.url.contains("/api/iptv/"), let u = stream.streamURL {
                IPTVVLCPlayerView(url: u, title: stream.title, channelURL: nil, settings: settings)
            } else {
                PlayerView(stream: stream, title: stream.title, resumeKey: "missy-\(stream.title)")
            }
        }
        .onAppear {
            speech.baseURL = settings.base
            speech.prewarmAck()
            voiceHandled = false
            if !speech.listening { Task { await speech.startListening() } }
        }
        .task {
            await loadStatus()
            refreshStats()
        }
        .onChange(of: playing != nil) { active in
            if active {
                speech.autoRelisten = false
                if speech.listening { speech.stopListening() }
            }
        }
        .onDisappear {
            statsTask?.cancel()
            speech.autoRelisten = false
            speech.stopSpeaking()
        }
        .onChange(of: speech.finalText) { text in
            guard !text.isEmpty, !voiceHandled else { return }
            voiceHandled = true
            speech.finalText = ""
            command = ""
            Task { await self.ask(text: text) }
        }
        .onChange(of: speech.listening) { listening in
            if listening { voiceHandled = false; return }
            guard !voiceHandled else { return }
            let t = speech.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return }
            voiceHandled = true
            speech.transcript = ""
            command = ""
            Task { await self.ask(text: t) }
        }
    }

    // MARK: - Pieces

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text("M.I.S.S.Y.")
                        .font(.system(.title2, design: .monospaced)).bold()
                        .foregroundStyle(.white)
                    Text("EAST TEXAS NEON")
                        .font(.system(size: 9, design: .monospaced)).bold()
                        .foregroundStyle(accent)
                        .padding(.horizontal, 7).padding(.vertical, 3)
                        .background(accent.opacity(0.08))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(accent.opacity(0.55), lineWidth: 1))
                }
                Text("Everything's running, don't break it.")
                    .font(.caption).foregroundStyle(.white.opacity(0.55))
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 6) {
                HStack(spacing: 5) {
                    Circle().fill(.green).frame(width: 6, height: 6)
                    Text(stats?.ip ?? "—").font(.caption2).foregroundStyle(.white.opacity(0.7))
                }
                HStack(spacing: 4) {
                    Text("Pi 5").font(.caption2.bold())
                    Image(systemName: "chevron.down").font(.caption2)
                }
                .foregroundStyle(accent)
                .padding(.horizontal, 9).padding(.vertical, 3)
                .background(accent.opacity(0.08))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(accent.opacity(0.45), lineWidth: 1))
            }
        }
    }

    private var orb: some View {
        VStack(spacing: 12) {
            Button {
                Task {
                    if speech.listening { speech.stopListening() }
                    else { voiceHandled = false; await speech.startListening() }
                }
            } label: {
                ZStack {
                    // Rotating dashed rings — dashes make the motion visible.
                    ForEach(0..<3, id: \.self) { i in
                        Circle()
                            .stroke(accent.opacity(0.10 + Double(i) * 0.08),
                                    style: StrokeStyle(lineWidth: 1.5, dash: [6, 10]))
                            .frame(width: 190 + CGFloat(i * 28), height: 190 + CGFloat(i * 28))
                            .rotationEffect(.degrees(phase ? (i % 2 == 0 ? 360 : -360) : 0))
                            .animation(.linear(duration: 14 + Double(i) * 5).repeatForever(autoreverses: false), value: phase)
                    }
                    Circle()
                        .fill(LinearGradient(
                            colors: [Color(red: 1.0, green: 0.75, blue: 0.28),
                                     Color(red: 1.0, green: 0.27, blue: 0.10)],
                            startPoint: .topLeading, endPoint: .bottomTrailing))
                        .frame(width: 168, height: 168)
                        .shadow(color: Color.orange.opacity(0.55), radius: 34)
                        .scaleEffect(phase ? 1.04 : 0.96)
                        .animation(.easeInOut(duration: 2).repeatForever(autoreverses: true), value: phase)
                    Circle().fill(Color.black.opacity(0.20)).frame(width: 126, height: 126)
                    HStack(spacing: 5) {
                        ForEach(0..<5, id: \.self) { i in
                            Capsule().fill(.white)
                                .frame(width: 4, height: [14, 30, 44, 26, 16][i])
                        }
                    }
                    .opacity(0.95)
                    .scaleEffect(phase ? 1.18 : 0.82)
                    .animation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true), value: phase)
                }
                .frame(width: 250, height: 250)
            }
            .buttonStyle(.plain)
            .onAppear {
                withAnimation(.linear(duration: 14).repeatForever(autoreverses: false)) { phase = true }
            }

            VStack(spacing: 3) {
                Text("TAP ORB OR PICK A COMMAND")
                    .font(.system(.caption, design: .monospaced)).bold()
                    .foregroundStyle(accent)
                Text("“Play it on the projector.”")
                    .font(.caption2.italic()).foregroundStyle(.white.opacity(0.45))
            }
        }
        .frame(maxWidth: .infinity)
    }

    private var statusLine: some View {
        VStack(spacing: 7) {
            HStack(spacing: 7) {
                StatusPill(name: "ENGINE", on: true, accent: accent)
                StatusPill(name: "IPTV", on: true, accent: accent)
                StatusPill(name: "GEMINI", on: status["configured"] ?? false, accent: accent)
                StatusPill(name: "LOCAL AI", on: status["ollama"] ?? false, accent: accent)
                StatusPill(name: "FIRE TV", on: status["firetv"] ?? false, accent: accent)
            }
            if let s = stats {
                Text("CPU \(s.cpu)%   •   RAM \(s.ramUsedGB)/\(s.ramTotalGB)G   •   DISK \(s.diskFreeGB)G free")
                    .font(.caption2.monospacedDigit()).foregroundStyle(.white.opacity(0.35))
            }
        }
    }

    private var console: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "sparkles").foregroundStyle(accent)
                TextField("Tell Missy what to do…", text: $command)
                    .textFieldStyle(.plain)
                    .foregroundStyle(.white)
                    .font(.system(.body, design: .monospaced))
                    .submitLabel(.go)
                    .onSubmit { Task { await ask() } }
                if busy { ProgressView().tint(accent) }
                Button { Task { await ask() } } label: {
                    Text("Send").font(.caption.bold()).foregroundStyle(Color(red: 0.12, green: 0.04, blue: 0.06))
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .background(accent)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                }
                .disabled(busy || command.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .padding(12)
            .background(Color.white.opacity(0.05))
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(accent.opacity(0.35), lineWidth: 1))

            Button {
                Task {
                    if speech.listening { speech.stopListening() }
                    else { voiceHandled = false; await speech.startListening() }
                }
            } label: {
                Label(speech.listening ? "LISTENING — TAP TO STOP" : "TALK TO MISSY",
                      systemImage: speech.listening ? "mic.slash.fill" : "mic.fill")
                    .font(.caption.bold()).frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .foregroundStyle(accent)
                    .background(accent.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(accent.opacity(0.35), lineWidth: 1))
            }
            .buttonStyle(.plain)

            if !speech.transcript.isEmpty && speech.listening {
                Text("> \(speech.transcript)").font(.caption.monospaced())
                    .foregroundStyle(.white.opacity(0.7)).frame(maxWidth: .infinity, alignment: .leading)
            }
            if !speech.errorText.isEmpty {
                Text(speech.errorText).font(.caption2).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var responseCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("MISSY").font(.caption2.bold()).foregroundStyle(accent)
                Spacer()
                Text(speech.speaking ? "Local Voice • speaking" : "Local Voice • ready")
                    .font(.caption2).foregroundStyle(.white.opacity(0.4))
                if !reply.isEmpty {
                    Button { speech.speak(reply) } label: {
                        Image(systemName: "speaker.wave.2.fill").foregroundStyle(accent)
                    }
                    Button { speech.stopSpeaking() } label: {
                        Image(systemName: "speaker.slash.fill").foregroundStyle(.white.opacity(0.5))
                    }
                }
            }
            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(.red) }
            if !reply.isEmpty {
                Text("“\(reply)”").font(.callout).foregroundStyle(.white)
            }
            ForEach(steps, id: \.self) { line in
                Text(line).font(.caption2.monospaced()).foregroundStyle(.white.opacity(0.45))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color.white.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(accent.opacity(0.30), lineWidth: 1))
    }

    @ViewBuilder
    private var nowPlayingCard: some View {
        if let stream = activeStream {
            HStack(spacing: 12) {
                ZStack {
                    LinearGradient(
                        colors: [accent, Color(red: 0.82, green: 0.16, blue: 0.20)],
                        startPoint: .topLeading, endPoint: .bottomTrailing)
                    VStack(spacing: 2) {
                        Text("1080P").font(.system(size: 11, weight: .bold)).foregroundStyle(.white)
                        Text("MKV").font(.system(size: 9)).foregroundStyle(.white.opacity(0.8))
                    }
                }
                .frame(width: 56, height: 56)
                .clipShape(RoundedRectangle(cornerRadius: 8))

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text("\(engineName.uppercased()) • READY TO STREAM")
                            .font(.caption2.bold()).foregroundStyle(accent).lineLimit(1)
                        Spacer()
                        Text("Direct Play").font(.caption2).foregroundStyle(.white.opacity(0.45))
                    }
                    Text("Playing: \(stream.title)")
                        .font(.subheadline).foregroundStyle(.white).lineLimit(1)
                    ProgressView().tint(accent).frame(height: 4)
                }

                Button { playing = stream } label: {
                    Image(systemName: "play.fill").font(.title3)
                        .foregroundStyle(Color(red: 0.12, green: 0.04, blue: 0.06))
                        .frame(width: 44, height: 44)
                        .background(accent)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                }
                .buttonStyle(.plain)
            }
            .padding(12)
            .background(Color.white.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(accent.opacity(0.30), lineWidth: 1))
        }
    }

    private var quickRow: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("TRY ME").font(.caption2.bold()).foregroundStyle(accent)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(quickCommands, id: \.self) { s in
                        Button {
                            command = s
                            Task { await ask() }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "sparkles")
                                Text("“\(s.replacingOccurrences(of: "Missy, ", with: ""))”")
                            }
                            .font(.caption2)
                            .foregroundStyle(accent)
                            .padding(.horizontal, 10).padding(.vertical, 7)
                            .background(accent.opacity(0.06))
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(accent.opacity(0.35), lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            Text("// VOICE v2 · FINAL RESULT + FALLBACK")
                .font(.caption2.monospaced()).foregroundStyle(.white.opacity(0.25))
        }
    }

    // MARK: - Logic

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
        statsTask?.cancel()
        statsTask = Task {
            while !Task.isCancelled {
                stats = await API(base: settings.base).systemStats()
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    func ask(text override: String? = nil) async {
        let text = (override ?? command).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        // Voice mode has two submit paths (final transcript + listening-stop
        // fallback). They can both fire for one spoken command, causing two
        // searches, two resolves and competing torrents.
        let now = Date()
        if text == lastAskText, now.timeIntervalSince(lastAskAt) < 4 { return }
        lastAskText = text; lastAskAt = now
        busy = true; error = ""; reply = ""; steps = []
        if autoSpeak { speech.playAck() }
        let result = await API(base: settings.base).jarvis(text)
        reply = result.reply; steps = result.steps; error = result.error ?? ""
        busy = false
        if let url = result.streamURL, let u = URL(string: url) {
            // Present the player immediately (fast). Warm the stream in the
            // BACKGROUND so the Pi's ledger/torrent starts loading while mpv
            // shows its spinner. mpv hides the spinner only at the first real
            // frame (voConfigured) — no blocking wait, no black screen.
            var warm = URLRequest(url: u)
            warm.setValue("bytes=0-0", forHTTPHeaderField: "Range")
            warm.timeoutInterval = 20
            Task {
                // Retry briefly until the Pi actually has head bytes (504s
                // during cold starts previously led to a black player).
                for _ in 0..<4 {
                    if let (_, res) = try? await URLSession.shared.data(for: warm),
                       let code = (res as? HTTPURLResponse)?.statusCode,
                       code == 200 || code == 206 { break }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }

            let title = result.streamTitle ?? "Missy"
            // A saved resume point can seek into pieces qB hasn't downloaded
            // yet — VLC then sits on "Connecting to stream…". Missy plays
            // start from the beginning.
            UserDefaults.standard.removeObject(forKey: "missy-\(title)")
            let stream = API.Stream(title: title, url: u.absoluteString, behaviorHints: nil)
            engineName = result.engine ?? "HomeStream"
            activeStream = stream
            playing = stream
            steps.append("▶ Playing on this iPhone")
        }
        if autoSpeak && error.isEmpty {
            speech.speak(reply)
            // A movie just opened on this phone — never reopen the mic behind
            // the player and transcribe the film's audio as commands.
            if activeStream != nil { speech.autoRelisten = false }
        }
    }
}

// MARK: - HUD components

struct StatusPill: View {
    let name: String
    let on: Bool
    let accent: Color
    var body: some View {
        Text(name).font(.caption2.bold())
            .padding(.horizontal, 7).padding(.vertical, 4)
            .foregroundStyle(on ? accent : .gray)
            .background((on ? accent : .gray).opacity(on ? 0.14 : 0.08))
            .clipShape(Capsule())
            .overlay(Capsule().stroke((on ? accent : .gray).opacity(0.35), lineWidth: 1))
    }
}
