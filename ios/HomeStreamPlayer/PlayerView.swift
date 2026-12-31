import SwiftUI
import UIKit
import Combine

struct PlayerView: View {
    let stream: API.Stream
    let title: String
    let resumeKey: String
    /// When true, show the spinner and don't load the file until the parent
    /// confirms the single stream URL has real bytes (no second resolve).
    let waitForReady: Bool
    /// Only resume for fully-downloaded (kept/offline) movies. On a fresh
    /// torrent a saved position beyond the downloaded bytes makes rqbit stall.
    let allowResume: Bool
    /// Stable id used by /api/progress so watch position follows the profile
    /// across iPhone, browser and TV. When nil, progress stays local only.
    var progressID: String? = nil
    var poster: String? = nil

    @State private var position: Float = 0
    @State private var resumeApplied = false
    @State private var time: TimeInterval = 0
    @State private var showControls = true
    @State private var playerID = 0
    @State private var zoom: CGFloat = 1.0
    @State private var lastZoom: CGFloat = 1.0
    @State private var showAirPlayInfo = false
    @State private var playingOK = false
    @State private var playerFailed = false
    @State private var errorMessage = ""
    // VLC is primary for MOVIES: the Pi's HLS playlist has no EXT-X-ENDLIST,
    // so AVPlayer treats a movie as LIVE and simply STOPS at a HLS gap
    // (no buffer, no recovery, red LIVE badge). Native HLS stays as an
    // explicit fallback via the AirPlay button and for live channels.
    // VLC primary: AVPlayer rejects/blank-screens the Pi's fMP4 stream on
    // this iPhone. Native HLS/fMP4 remains available as a manual fallback.
    @State private var useHLS = false
    @State private var startTime = Date()
    @State private var tick = Date()
    @State private var cancellables: Set<AnyCancellable> = []
    @State private var showAudioPicker = false
    @State private var audioTracks: [(index: Int, name: String)] = []
    @State private var selectedAudioTrack: Int = -1
    @State private var seekTo: Float = -1        // -1 = no pending seek; >=0 = seek to fraction
    @State private var duration: TimeInterval = 0
    @StateObject private var mpvCoord = MPVMetalPlayerView.Coordinator()
    @State private var useMPV = true
    @State private var isPaused = false
    @State private var userPaused = false   // distinct from mpv's cache-pause
    @State private var volume: Float = 1.0
    @State private var kept = false
    @EnvironmentObject var settings: Settings

    private var convertedURL: URL? {
        guard let s = stream.streamURL?.absoluteString else { return nil }
        let enc = s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
        // Fragmented MP4, not HLS: AVPlayer treats HLS without ENDLIST as a
        // LIVE stream and stops at segment gaps mid-movie. fMP4 is a plain
        // progressive file with no gaps.
        return URL(string: "\(settings.serverURL)/api/tv/transcode?u=\(enc)&f=mp4")
    }
    @Environment(\.dismiss) private var dismiss

    private let saved = UserDefaults.standard

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if useMPV, let playURL = stream.streamURL, !waitForReady {
                MPVMetalPlayerView(coordinator: mpvCoord)
                    .play(playURL)
                    .onPropertyChange { _, name, data in
                        // Hide the spinner only when playback TIME advances —
                        // vo-configured fires before any frame is painted,
                        // which showed a black screen for ~20s on cold torrents.
                        // Fallback: if time-pos never advances (observer edge
                        // case), vo-configured after a short delay is enough
                        // to trust that frames are rendering.
                        if name == MPVProperty.voConfigured, let ready = data as? Bool, ready {
                            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                                if !playingOK { playingOK = true }
                            }
                        }
                        if name == MPVProperty.playbackTime, let t = data as? Double, t > 0.3 {
                            playingOK = true
                            // mpv didn't get a startPosition like VLC did —
                            // jump to the saved resume point once playback is
                            // actually running (seek before this is ignored).
                            if !resumeApplied {
                                resumeApplied = true
                                if allowResume {
                                    let frac = saved.float(forKey: resumeKey)
                                    if frac > 0.01, frac < 0.99 {
                                        mpvCoord.seek(fraction: frac)
                                    }
                                }
                            }
                        }
                        if name == MPVProperty.pausedForCache, let loading = data as? Bool {
                            if loading {
                                playingOK = false      // buffering — keep spinner up
                            } else {
                                playingOK = true
                                // mpv can stay paused after a cache wait on a
                                // half-downloaded torrent. Auto-resume unless
                                // the user deliberately pressed pause.
                                if !userPaused { mpvCoord.player?.play() }
                            }
                        }
                        // Keep the UI play/pause icon in sync when mpv pauses
                        // itself (phone call / interruption), so the button
                        // shows ▶ and actually resumes instead of pausing again.
                        if name == MPVProperty.pause, let paused = data as? Bool {
                            isPaused = paused
                            // Don't override user intent — a cache-pause will
                            // also set this property, but we auto-resume those.
                            if !paused { userPaused = false }
                        }
                    }
                    .ignoresSafeArea()
            } else if useHLS, let u = convertedURL {
                NativeHLSPlayer(url: u)
                    .ignoresSafeArea()
            } else if let playURL = stream.streamURL {
                VLCPlayerView(url: playURL,
                              startPosition: saved.float(forKey: resumeKey),
                              seekTo: $seekTo,
                              isPaused: $isPaused,
                              volume: $volume,
                          onProgress: { pos, t in position = pos; time = t },
                          onDuration: { d in duration = d },
                          // HLS gaps fire VLC's .ended mid-movie. Dismissing here
                          // made the player "just stop" on a healthy stream.
                          // Clear the resume point, but keep the player open —
                          // the user closes it with the X button.
                          onFinished: {
                              saved.removeObject(forKey: resumeKey)
                              clearServerProgress()
                          },
                          onPlaying: { playingOK = true; playerFailed = false },
                          onError: { message in
                            errorMessage = message
                            playerFailed = true
                            if convertedURL != nil { useHLS = true }
                          },
                          onAudioTracks: { tracks, current in
                              audioTracks = tracks
                              if selectedAudioTrack < 0 {
                                  // Prefer an English track by default (files often
                                  // default to ITA/other language first).
                                  let english = tracks.first { t in
                                      t.name.localizedCaseInsensitiveContains("english") ||
                                      t.name.localizedCaseInsensitiveContains("eng")
                                  }
                                  // No English label? Pick the first track instead of
                                  // the file's foreign-language default.
                                  selectedAudioTrack = english?.index ?? tracks.first?.index ?? current
                              }
                          },
                          selectedAudioTrack: $selectedAudioTrack)
                .id(playerID)
                .scaleEffect(zoom)                       // pinch / double-tap zoom
                .ignoresSafeArea()
                // Tap anywhere on the picture to bring the controls back.
                // Always SHOW (not toggle) so a tap can never hide them and
                // leave you with no play button — e.g. after a phone call.
                .onTapGesture { withAnimation { showControls = true } }
                .gesture(
                    TapGesture(count: 2).onEnded {
                        withAnimation { zoom = (zoom > 1.01) ? 1.0 : 1.8 } // double-tap: 1x <-> 1.8x
                    }
                )
                .simultaneousGesture(
                    MagnificationGesture()
                        .onChanged { v in zoom = min(3.0, max(1.0, lastZoom * v)) }
                        .onEnded { _ in lastZoom = zoom }
                )
            } // end if let playURL

            if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
                        Button { dismiss() } label: { Image(systemName: "xmark").font(.title3) }
                        Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {
                            if audioTracks.count > 1 {
                                showAudioPicker = true
                            } else {
                                withAnimation { volume = volume > 0 ? 0 : 1 }
                            }
                        } label: {
                            Image(systemName: volume > 0 ? "speaker.wave.3.fill" : "speaker.slash.fill").font(.subheadline)
                        }
                        Slider(value: $volume, in: 0...1).frame(width: 90)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 20).padding(.top, 8)

                    Spacer()

                    // Center controls — ⏪15 / play-pause / ⏩15.
                    HStack(spacing: 48) {
                        Button { seekBy(-15) } label: {
                            Image(systemName: "gobackward.15").font(.system(size: 30)).foregroundStyle(.white)
                        }
                        Button { userPaused.toggle(); isPaused = userPaused } label: {
                            Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                .font(.system(size: 42)).foregroundStyle(.white)
                        }
                        Button { seekBy(15) } label: {
                            Image(systemName: "goforward.15").font(.system(size: 30)).foregroundStyle(.white)
                        }
                    }

                    Spacer()

                    // Bottom — thin seek bar with elapsed / remaining time.
                    VStack(spacing: 8) {
                        HStack {
                            Text(fmt(time)).font(.caption).monospacedDigit().foregroundStyle(.white)
                            Spacer()
                            Text("-\(fmt(max(0, duration - time)))").font(.caption).monospacedDigit().foregroundStyle(.white.opacity(0.8))
                        }
                        Slider(value: Binding(
                            get: { position },
                            set: { v in
                                position = v
                                saved.set(v, forKey: resumeKey)
                                seekTo = v                   // VLC path
                                if useMPV { mpvCoord.seek(fraction: v) }  // mpv path
                            }
                        ), in: 0...1)
                            .accentColor(.white)
                        // Secondary tools kept subtle below the seek bar.
                        HStack(spacing: 24) {
                            if audioTracks.count > 1 {
                                Button { showAudioPicker = true } label: {
                                    Label("Audio", systemImage: "speaker.wave.2").font(.caption)
                                }
                            }
                            Button { showAirPlayInfo = true } label: {
                                Label("AirPlay", systemImage: "airplayvideo").font(.caption)
                            }
                            // Keep this movie on the Pi for offline, instant
                            // playback (skips janitor cleanup).
                            Button { Task { await keepCurrent() } } label: {
                                Label(kept ? "Kept" : "Keep", systemImage: kept ? "checkmark.circle.fill" : "arrow.down.to.line.circle").font(.caption)
                            }
                            Spacer()
                            Button { zoom = 1.0; lastZoom = 1.0 } label: {
                                Image(systemName: "arrow.expand.rectangle").font(.caption)
                            }
                        }
                        .foregroundStyle(.white.opacity(0.9))
                    }
                    .padding(.horizontal, 20).padding(.bottom, 12)
                }
            }
            if useHLS && !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.caption2).foregroundStyle(.white.opacity(0.85))
                    .padding(6).background(Color.black.opacity(0.65), in: Capsule())
                    .frame(maxWidth: .infinity, alignment: .top)
                    .padding(.top, 8)
            }
            // Spinner appears INSTANTLY on the sheet, then stays until the
            // single stream has real bytes and mpv renders its first frame.
            if waitForReady || (!useMPV && !useHLS && (!playingOK || playerFailed)) || (useMPV && !playingOK && !playerFailed) {
                VStack(spacing: 14) {
                    ProgressView().scaleEffect(1.5)
                    Text(playerFailed ? errorMessage : "Connecting to stream…")
                        .font(.caption2)
                        .foregroundStyle(.white)
                    if playerFailed || tick.timeIntervalSince(startTime) > 18 {
                        Button {
                            if let u = convertedURL { UIApplication.shared.open(u) }
                        } label: {
                            Label("Open in Safari (plays anywhere)", systemImage: "safari")
                                .padding(.horizontal, 16).padding(.vertical, 10)
                                .background(Color.accentColor, in: Capsule())
                        }
                        .foregroundStyle(.white)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black.opacity(0.7))
            }
        }
        .preferredColorScheme(.dark)
        // Transparent hit layer over the whole player (works for mpv/HLS/VLC):
        // a tap anywhere brings the controls back. mpv's Metal layer swallows
        // gestures attached to its own SwiftUI wrapper, so this sits on top.
        .overlay {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { withAnimation { showControls = true } }
                .allowsHitTesting(!showControls)   // only when controls are hidden
        }
        .sheet(isPresented: $showAudioPicker) { audioPickerSheet }
        .sheet(isPresented: $showAirPlayInfo) { airPlaySheet }
        .onAppear {
            startTime = Date()
            // Never spin forever: if mpv is rendering (even without a time-pos
            // event), reveal the picture after 12s.
            DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
                if !playingOK { playingOK = true }
            }
            Timer.publish(every: 1, on: .main, in: .common).autoconnect()
                .sink { tick = $0 }.store(in: &cancellables)
            // fMP4 mode starts producing bytes immediately (no HLS 30s
            // playlist wait), so the native player opens without warm-up.
        }
        .onChange(of: playingOK) { ok in if ok { startTime = Date() } }
        .onChange(of: isPaused) { paused in
            // The play/pause button drives mpv too (was VLC-only).
            if useMPV {
                if paused { mpvCoord.player?.pause() } else { mpvCoord.player?.play() }
            }
        }
        .onChange(of: tick) { _ in
            // No automatic player recreation. A timer-driven reopen killed a
            // healthy, fully-downloaded movie mid-play (Barbie): re-instantiating
            // VLC on a live byte stream causes exactly the stop you can see.
            // VLC handles its own buffering; only the user can reopen now.
        }
        .onDisappear {
            saveServerProgress()
            cancellables.forEach { $0.cancel() }
            cancellables.removeAll()
        }
        .onReceive(Timer.publish(every: 10, on: .main, in: .common).autoconnect()) { _ in
            saveServerProgress()
        }
        .task { await loadServerProgress() }
        // Auto-hide the controls/menu 4s after they appear, so full screen
        // stays clean. Tapping the video brings them back (and restarts this).
        .task(id: showControls) {
            guard showControls else { return }
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            withAnimation { showControls = false }
        }
    }

    private var audioPickerSheet: some View {
        NavigationStack {
            List(audioTracks, id: \.index) { track in
                Button {
                    selectedAudioTrack = track.index
                    showAudioPicker = false
                } label: {
                    HStack {
                        Text(track.name)
                        Spacer()
                        if track.index == selectedAudioTrack {
                            Image(systemName: "checkmark").foregroundStyle(.blue)
                        }
                    }
                }
                .foregroundStyle(.primary)
            }
            .navigationTitle("Audio Language")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showAudioPicker = false } } }
        }
    }

    private var airPlaySheet: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Image(systemName: "airplayvideo").font(.system(size: 46)).foregroundStyle(.tint)
                Text("Watch on your TV").font(.title2).bold()
                Text("VLC plays files natively but can't send video to AirPlay. Two ways to get it on the TV:")
                    .foregroundStyle(.secondary)
                Button {
                    openInSafariForAirPlay()
                } label: {
                    Label("Open in Safari (real AirPlay)", systemImage: "safari").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                Text("Or: Control Center → Screen Mirroring → pick your Apple TV. That mirrors the whole screen, including this player.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .padding()
            .navigationTitle("AirPlay")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showAirPlayInfo = false } } }
        }
    }

    /// Hand off to Safari's native HLS player via HomeStream's converter — it
    /// supports the real AirPlay button and plays on the TV without mirroring.
    private func openInSafariForAirPlay() {
        guard let u = stream.streamURL?.absoluteString else { return }
        let enc = u.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? u
        let hls = "\(settings.serverURL)/api/tv/transcode?u=\(enc)&f=hls&vod=1"
        if let url = URL(string: hls) { UIApplication.shared.open(url) }
    }

    private func seekBy(_ seconds: Double) {
        guard duration > 0 else { return }
        let delta = Float(seconds / duration)
        // Use mpv's REAL current position (the UI `position` can be stale on
        // a cold stream), so ±15s always lands where you expect.
        let base = useMPV ? mpvCoord.currentFraction : position
        let next = min(1, max(0, base + delta))
        position = next
        saved.set(next, forKey: resumeKey)
        seekTo = next
        if useMPV { mpvCoord.seek(fraction: next) }
    }

    /// Pull the profile's server resume point so watching on the web/TV carries
    /// over to the iPhone (and vice versa).
    private func loadServerProgress() async {
        guard allowResume, let id = progressID, time < 5 else { return }
        let item = await API(base: settings.base).progress(id: id, title: title, profile: ProfilesStore.shared.activeServerID)
        guard let item, item.duration > 60 else { return }
        let frac = Float(min(0.98, max(0, item.position / item.duration)))
        guard frac > 0.01, frac < 0.96, frac > saved.float(forKey: resumeKey) + 0.01 else { return }
        saved.set(frac, forKey: resumeKey)
        seekTo = frac
        if useMPV { mpvCoord.seek(fraction: frac) }
    }

    /// Push the current position to /api/progress for the active profile.
    private func saveServerProgress() {
        guard let id = progressID, duration > 60, position > 0.005, position < 0.96 else { return }
        let pos = Double(position) * duration
        Task {
            await API(base: settings.base).saveProgress(
                id: id, title: title, poster: poster,
                position: pos, duration: duration,
                profile: ProfilesStore.shared.activeServerID
            )
        }
    }

    private func clearServerProgress() {
        guard let id = progressID else { return }
        Task {
            await API(base: settings.base).deleteProgress(id: id, profile: ProfilesStore.shared.activeServerID)
        }
    }

    private func keepCurrent() async {
        guard let comps = URLComponents(string: stream.url),
              let h = comps.queryItems?.first(where: { $0.name == "infoHash" })?.value else { return }
        let ok = await API(base: settings.base).setKeep(h, title: title, year: "", remove: false)
        if ok { kept = true }
    }

    private func fmt(_ t: TimeInterval) -> String {
        let m = Int(t) / 60, s = Int(t) % 60
        return String(format: "%d:%02d", m, s)
    }
}
