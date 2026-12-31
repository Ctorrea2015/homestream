import SwiftUI
import UIKit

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
    @State private var liveFailed = false
    @State private var activeStream: API.Stream?
    @State private var engineName = "HomeStream"
    @State private var voiceHandled = false
    @State private var lastAskText = ""
    @State private var lastAskAt = Date.distantPast
    @State private var lastAskProducedStream = false
    @State private var stats: API.SystemStats?
    @State private var statsTask: Task<Void, Never>?
    @State private var activeTorrent: API.TorrentItem?
    @State private var status: [String: Bool] = [:]
    @State private var phase = false
    @ObservedObject private var profiles = ProfilesStore.shared
    @State private var showProfiles = false
    @State private var phoneShot: UIImage?
    @State private var showShotFull = false
    @State private var approvalToken: String?
    @State private var viewerUrl = ""
    @State private var phonePageUrl = ""
    @State private var viewerError = ""
    @State private var waitingForInstructions = false
    @State private var prepareError = ""

    private var targetPhoneURL: String {
        !phonePageUrl.isEmpty ? phonePageUrl : viewerUrl
    }

    private let accent = Color(red: 1.0, green: 0.55, blue: 0.15)
    private let plumTop = Color(red: 0.12, green: 0.04, blue: 0.08)
    private let plumBottom = Color(red: 0.04, green: 0.02, blue: 0.05)
    private let quickCommands = [
        "Missy, play The Hunchback",
        "Missy, play ESPN",
        "Missy, play Fear Factor season 1 episode 3",
        "Missy, what channels do we have?",
        "Missy, take a screenshot of my phone",
        "Missy, what's on my phone screen",
        "Missy, lock my phone",
        "Missy, keep swiping reels",
        "Missy, swipe reels every 15 seconds",
        "Missy, stop swiping reels",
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
                    if waitingForInstructions || !prepareError.isEmpty { waitBanner }
                    if !reply.isEmpty || !error.isEmpty || !steps.isEmpty || phoneShot != nil || approvalToken != nil { responseCard }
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
        .sheet(isPresented: $showProfiles) { ProfileSwitcherView() }
        .fullScreenCover(isPresented: $showShotFull) {
            ZStack {
                Color.black.ignoresSafeArea()
                if let shot = phoneShot {
                    Image(uiImage: shot).resizable().scaledToFit().padding()
                }
                Button { showShotFull = false } label: {
                    Image(systemName: "xmark").font(.title3.weight(.semibold))
                        .foregroundStyle(.white).padding(10)
                        .background(Color.black.opacity(0.55), in: Circle())
                }
                .position(x: 36, y: 56)
            }
        }
        .fullScreenCover(item: $playing) { stream in
            // ONE stream: the URL from the single resolve. mpv's first-frame
            // signal keeps the spinner up until real video is rendered.
            if stream.url.contains("/api/iptv/"), let u = stream.streamURL {
                if liveFailed {
                    // FFmpeg player failed — VLCKit is the fallback.
                    let direct = u.absoluteString.replacingOccurrences(of: "/api/iptv/m3u/play?", with: "/api/iptv/hls?")
                    IPTVVLCPlayerView(url: URL(string: direct) ?? u, title: stream.title,
                                      channelURL: nil, settings: settings)
                } else {
                    FSLivePlayerView(url: u, isPaused: .constant(false), failed: $liveFailed)
                        .ignoresSafeArea()
                }
            } else {
                // Include season/episode in the key so each episode has its
                // own resume position (otherwise S01E01's position was applied
                // to S01E02 and a fresh episode jumped mid-way).
                PlayerView(stream: stream, title: stream.title,
                           resumeKey: resumeKeyFor(stream), waitForReady: false, allowResume: false,
                           progressID: "jarvis-\(stream.title)")
            }
        }
        .onAppear {
            speech.baseURL = settings.base
            speech.prewarmAck()
            voiceHandled = false
            if UserDefaults.standard.bool(forKey: "autoListenMissy") {
                UserDefaults.standard.set(false, forKey: "autoListenMissy")
            }
            if !speech.listening { Task { await speech.startListening() } }
        }
        .onReceive(NotificationCenter.default.publisher(for: .talkToMissy)) { _ in
            voiceHandled = false
            if !speech.listening { Task { await speech.startListening() } }
        }
        .task {
            await loadStatus()
            refreshStats()
        }
        .onChange(of: playing != nil) { active in
            if !active { liveFailed = false }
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
                HStack(spacing: 6) {
                    Button { showProfiles = true } label: {
                        Group {
                            if let photo = profiles.active.photo {
                                Image(uiImage: photo).resizable().scaledToFill()
                            } else {
                                Text(profiles.active.emoji).font(.system(size: 16))
                            }
                        }
                        .frame(width: 28, height: 28).clipShape(Circle())
                        .overlay(Circle().stroke(accent, lineWidth: 1.5))
                    }
                    .buttonStyle(.plain)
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
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    StatusPill(name: "ENGINE", on: true, accent: accent)
                    StatusPill(name: "IPTV", on: true, accent: accent)
                    StatusPill(name: "GEMINI", on: status["configured"] ?? false, accent: accent)
                    StatusPill(name: "LOCAL AI", on: status["ollama"] ?? false, accent: accent)
                    StatusPill(name: "FIRE TV", on: status["firetv"] ?? false, accent: accent)
                    StatusPill(name: "PHONE", on: status["phone"] ?? false, accent: accent)
                    if status["phoneTask"] == true {
                        StatusPill(name: "TASK", on: true, accent: accent)
                    }
                    if status["reels"] == true {
                        StatusPill(name: "REELS", on: true, accent: accent)
                    }
                }
            }
            if status["phone"] == true, !targetPhoneURL.isEmpty {
                Button {
                    guard let u = URL(string: targetPhoneURL) else {
                        viewerError = "Bad phone view URL: \(targetPhoneURL)"
                        return
                    }
                    UIApplication.shared.open(u, options: [:]) { opened in
                        DispatchQueue.main.async {
                            if !opened { viewerError = "Could not open \(targetPhoneURL)" }
                        }
                    }
                } label: {
                    Label("VIEW PHONE", systemImage: "iphone")
                        .font(.caption2.bold())
                        .foregroundStyle(accent)
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .background(accent.opacity(0.08))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(accent.opacity(0.4), lineWidth: 1))
                }
                .buttonStyle(.plain)
                if !viewerError.isEmpty {
                    Text(viewerError).font(.caption2).foregroundStyle(.red)
                }
            }
            if status["phone"] == true {
                Button { Task { await preparePhone() } } label: {
                    Label("PREPARE & WAIT", systemImage: "hand.raised.fill")
                        .font(.caption2.bold())
                        .foregroundStyle(accent)
                        .padding(.horizontal, 9).padding(.vertical, 4)
                        .background(accent.opacity(0.08))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(accent.opacity(0.4), lineWidth: 1))
                }
                .buttonStyle(.plain)
            }
            if let s = stats {
                Text("CPU \(s.cpu)%   •   RAM \(s.ramUsedGB)/\(s.ramTotalGB)G   •   DISK \(s.diskFreeGB)G free")
                    .font(.caption2.monospacedDigit()).foregroundStyle(.white.opacity(0.35))
            }
            // Live torrent progress right in Missy's HUD — no tab switch.
            if let t = activeTorrent {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.down.circle.fill").font(.caption2).foregroundStyle(accent)
                        Text(t.name).font(.caption2.bold()).foregroundStyle(.white.opacity(0.85)).lineLimit(1)
                        Spacer()
                        Text("\(t.progress)% · \(t.speed)").font(.caption2.monospacedDigit()).foregroundStyle(accent)
                        Button {
                            Task {
                                _ = await API(base: settings.base).deleteTorrent(t.hash, name: t.name)
                                activeTorrent = nil
                            }
                        } label: {
                            Image(systemName: "trash").font(.caption2).foregroundStyle(.red)
                        }.buttonStyle(.plain)
                    }
                    ProgressView(value: Float(t.progress), total: 100).tint(accent)
                }
                .padding(8)
                .background(.white.opacity(0.05))
                .cornerRadius(8)
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(accent.opacity(0.25), lineWidth: 1))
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
            HStack(spacing: 8) {
                Button {
                    Task {
                        speech.stopListening()
                        if await speech.authorize() { await speech.startListening() }
                    }
                } label: {
                    Label("Check mic", systemImage: "mic.badge.plus")
                        .font(.caption2)
                        .foregroundStyle(accent)
                }
                .buttonStyle(.plain)
                Text(speech.listening ? "mic live" : "mic idle")
                    .font(.caption2.monospaced()).foregroundStyle(speech.listening ? .green : .white.opacity(0.4))
                if speech.listening {
                    ProgressView(value: speech.micLevel)
                        .tint(speech.micLevel > 0.05 ? .green : .red)
                        .frame(width: 70)
                }
            }
            if !speech.errorText.isEmpty {
                Text(speech.errorText).font(.caption2).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var waitBanner: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: waitingForInstructions ? "checkmark.circle.fill" : "exclamationmark.triangle")
                    .foregroundStyle(waitingForInstructions ? .green : .red)
                Text(waitingForInstructions ? "WAITING FOR INSTRUCTIONS" : "PHONE NOT READY")
                    .font(.caption2.bold()).foregroundStyle(waitingForInstructions ? .green : .red)
                Spacer()
                Button("Stop") { Task { await stopPhoneWait() } }
                    .font(.caption2.bold()).foregroundStyle(.white)
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .background(Color.red.opacity(0.65))
                    .clipShape(Capsule())
            }
            if !prepareError.isEmpty { Text(prepareError).font(.caption2).foregroundStyle(.white.opacity(0.7)) }
            Text("To freeze Missy completely, pause the task on the control page or run: iphone-control task pause <id>")
                .font(.caption2).foregroundStyle(.white.opacity(0.4))
        }
        .padding(12)
        .background(Color.white.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke((waitingForInstructions ? Color.green : Color.red).opacity(0.3), lineWidth: 1))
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
            if let token = approvalToken {
                HStack(spacing: 8) {
                    Button {
                        Task { await ask(text: "approve \(token)") }
                    } label: {
                        Label("Approve \(token)", systemImage: "checkmark.shield.fill")
                            .font(.caption.bold())
                            .padding(.horizontal, 12).padding(.vertical, 7)
                            .foregroundStyle(Color(red: 0.12, green: 0.04, blue: 0.06))
                            .background(accent)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                    Button {
                        Task { await ask(text: "deny \(token)") }
                    } label: {
                        Label("Deny", systemImage: "xmark.shield")
                            .font(.caption.bold())
                            .padding(.horizontal, 12).padding(.vertical, 7)
                            .foregroundStyle(.white.opacity(0.8))
                            .background(Color.white.opacity(0.08))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                }
            }
            if let shot = phoneShot {
                VStack(alignment: .leading, spacing: 5) {
                    Text("PHONE SCREEN").font(.caption2.bold()).foregroundStyle(accent)
                    Button { showShotFull = true } label: {
                        Image(uiImage: shot)
                            .resizable()
                            .scaledToFit()
                            .frame(maxHeight: 320)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(accent.opacity(0.35), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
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

    func preparePhone() async {
        guard let url = URL(string: "\(settings.serverURL)/api/phone/action") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONEncoder().encode(["action": "prepare"])
        do {
            let (data, res) = try await URLSession.shared.data(for: req)
            guard (res as? HTTPURLResponse)?.statusCode == 200 else {
                waitingForInstructions = false; prepareError = "Couldn't reach the Pi"; return
            }
            struct R: Decodable { let ok: Bool?; let ready: Bool?; let output: String?; let screenshot: String? }
            let r = try JSONDecoder().decode(R.self, from: data)
            waitingForInstructions = r.ready == true
            prepareError = r.ready == true ? "" : (r.output ?? "Phone not ready")
            if let s = r.screenshot, let comma = s.firstIndex(of: ","),
               let d = Data(base64Encoded: String(s[s.index(after: comma)...])) {
                phoneShot = UIImage(data: d)
            }
        } catch {
            waitingForInstructions = false; prepareError = String(error.localizedDescription)
        }
    }

    func stopPhoneWait() async {
        waitingForInstructions = false; prepareError = ""
        guard let url = URL(string: "\(settings.serverURL)/api/phone/action") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONEncoder().encode(["action": "clear_wait"])
        _ = try? await URLSession.shared.data(for: req)
    }

    func loadStatus() async {
        struct S: Decodable {
            let configured: Bool?
            let broadlink: Bool?
            let firetv: Bool?
            let ollama: O?
            let phone: P?
            struct O: Decodable { let enabled: Bool? }
            struct P: Decodable {
                let actions: [String]?; let taskMode: Bool?; let viewerUrl: String?
                let viewerReady: Bool?; let phonePageUrl: String?
                let watcher: W?
                struct W: Decodable { let active: Bool? }
            }
        }
        guard let (data, res) = try? await URLSession.shared.data(from: settings.base.appendingPathComponent("/api/jarvis")),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let s = try? JSONDecoder().decode(S.self, from: data) else { return }
        status = [
            "configured": s.configured ?? false,
            "ollama": s.ollama?.enabled ?? false,
            "broadlink": s.broadlink ?? false,
            "firetv": s.firetv ?? false,
            "phone": s.phone?.actions?.isEmpty == false,
            "phoneTask": s.phone?.taskMode == true,
            "reels": s.phone?.watcher?.active == true,
        ]
        viewerUrl = s.phone?.viewerUrl ?? ""
        phonePageUrl = s.phone?.phonePageUrl ?? ""
        viewerError = ""
    }

    func refreshStats() {
        statsTask?.cancel()
        statsTask = Task {
            while !Task.isCancelled {
                stats = await API(base: settings.base).systemStats()
                // Live torrent strip in the HUD — same data as the Downloads tab.
                let list = await API(base: settings.base).torrentList()
                activeTorrent = list.first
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
        // Dedup only when the previous attempt actually returned a stream.
        // A first ask can fire from a partial transcript with no result —
        // deduping the final result then swallowed the only real play.
        if text == lastAskText, now.timeIntervalSince(lastAskAt) < 4,
           lastAskProducedStream { return }
        lastAskText = text; lastAskAt = now
        busy = true; error = ""; reply = ""; steps = []
        phoneShot = nil; approvalToken = nil
        lastAskProducedStream = false
        if autoSpeak { speech.playAck() }
        let result = await API(base: settings.base).jarvis(text, language: settings.speechLanguage)
        reply = result.reply; steps = result.steps; error = result.error ?? ""
        approvalToken = result.needsApproval == true ? result.approvalToken : nil
        // /api/jarvis returns a data:image/jpeg;base64,... screenshot when the
        // phone agent captured one — show it right in Missy's response card.
        if let s = result.screenshot, let comma = s.firstIndex(of: ","),
           let data = Data(base64Encoded: String(s[s.index(after: comma)...])) {
            phoneShot = UIImage(data: data)
        }
        busy = false
        if result.streamURL != nil { lastAskProducedStream = true }
        if let url = result.streamURL, let u = URL(string: url) {
            // Present the player instantly (spinner shows — feels fast), but
            // WAIT for real bytes before handing the URL to mpv. A cold first
            // ask previously opened a barely-downloading file; the second ask
            // worked only because the torrent had warmed by then.
            let title = result.streamTitle ?? "Missy"
            // Keep the saved position — PlayerView now resumes mpv from it.
            // (It was cleared here before, so Missy movies always restarted.)
            let stream = API.Stream(title: title, url: u.absoluteString, behaviorHints: nil)
            engineName = result.engine ?? "HomeStream"
            activeStream = stream
            liveFailed = false
            playing = stream                 // sheet appears immediately
            steps.append("▶ Playing on this iPhone")

            // ONE URL, no re-resolve. Warm in the background so the Pi starts
            // loading the torrent. mpv's own first-frame signal (voConfigured)
            // drives the spinner — it hides only when real video is rendered,
            // so a 1-byte range check can't fool us into showing a black frame.
            var warm = URLRequest(url: u)
            warm.setValue("bytes=0-0", forHTTPHeaderField: "Range")
            warm.timeoutInterval = 20
            Task { _ = try? await URLSession.shared.data(for: warm) }
        }
        if autoSpeak && error.isEmpty {
            speech.speak(reply)
            if playing != nil { speech.autoRelisten = false }
        }
    }

    /// Resume key per title AND episode — the stream URL carries s/e for series.
    private func resumeKeyFor(_ stream: API.Stream) -> String {
        var s = "", e = ""
        if let comps = URLComponents(string: stream.url) {
            for item in comps.queryItems ?? [] {
                if item.name == "s" { s = item.value ?? "" }
                if item.name == "e" { e = item.value ?? "" }
            }
        }
        let ep = (!s.isEmpty || !e.isEmpty) ? "-s\(s)e\(e)" : ""
        return profiles.key("missy-\(stream.title)\(ep)")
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
