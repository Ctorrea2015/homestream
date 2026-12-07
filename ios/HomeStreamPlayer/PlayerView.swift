import SwiftUI
import UIKit
import Combine

struct PlayerView: View {
    let stream: API.Stream
    let title: String
    let resumeKey: String

    @State private var position: Float = 0
    @State private var time: TimeInterval = 0
    @State private var showControls = true
    @State private var playerID = 0
    @State private var zoom: CGFloat = 1.0
    @State private var lastZoom: CGFloat = 1.0
    @State private var showAirPlayInfo = false
    @State private var playingOK = false
    @State private var playerFailed = false
    @State private var errorMessage = ""
    // VLC stays primary — it has played these torrent streams reliably.
    // Native HLS/AVPlayer is the fallback if VLC fails after retrying, and
    // the Safari button remains a last resort.
    @State private var useHLS = false
    @State private var startTime = Date()
    @State private var tick = Date()
    @State private var cancellables: Set<AnyCancellable> = []
    @State private var showAudioPicker = false
    @State private var audioTracks: [(index: Int, name: String)] = []
    @State private var selectedAudioTrack: Int = -1
    @State private var seekTo: Float = -1        // -1 = no pending seek; >=0 = seek to fraction
    @State private var duration: TimeInterval = 0
    @State private var isPaused = false
    @State private var volume: Float = 1.0
    @EnvironmentObject var settings: Settings

    private var convertedURL: URL? {
        guard let s = stream.streamURL?.absoluteString else { return nil }
        let enc = s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
        return URL(string: "\(settings.serverURL)/api/tv/transcode?u=\(enc)&f=hls&vod=1")
    }
    @Environment(\.dismiss) private var dismiss

    private let saved = UserDefaults.standard

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if useHLS, let u = convertedURL {
                // VLC failed — switch to the server's HLS transcode with
                // Apple's native player (same engine the Safari fallback uses).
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
                          onFinished: { saved.removeObject(forKey: resumeKey); dismiss() },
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
                                  selectedAudioTrack = english?.index ?? current
                              }
                          },
                          selectedAudioTrack: $selectedAudioTrack)
                .id(playerID)
                .scaleEffect(zoom)                       // pinch / double-tap zoom
                .ignoresSafeArea()
                .onTapGesture { withAnimation { showControls.toggle() } }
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




            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 34))
                    .foregroundStyle(.white)
                    .padding(12)
                    .background(Color.black.opacity(0.6), in: Circle())
            }
            .position(x: 35, y: 55)
            .zIndex(10)

            if showControls {
                VStack {
                    HStack(spacing: 16) {
                        Button {
                            withAnimation { showControls = false }
                        } label: {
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
                            Image(systemName: volume > 0 ? "speaker.wave.3.fill" : "speaker.slash.fill")
                                .font(.subheadline)
                        }

                        Slider(value: $volume, in: 0...1)
                            .frame(width: 90)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 20)
                    .padding(.top, 8)

                    Spacer()

                    HStack(spacing: 48) {
                        Button { seekBy(-15) } label: {
                            Image(systemName: "gobackward.15")
                                .font(.system(size: 30))
                                .foregroundStyle(.white)
                        }

                        Button { isPaused.toggle() } label: {
                            Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                .font(.system(size: 42))
                                .foregroundStyle(.white)
                        }

                        Button { seekBy(15) } label: {
                            Image(systemName: "goforward.15")
                                .font(.system(size: 30))
                                .foregroundStyle(.white)
                        }
                    }

                    Spacer()

                    VStack(spacing: 8) {
                        HStack {
                            Text(fmt(time))
                                .font(.caption)
                                .monospacedDigit()
                                .foregroundStyle(.white)

                            Spacer()

                            Text("-\(fmt(max(0, duration - time)))")
                                .font(.caption)
                                .monospacedDigit()
                                .foregroundStyle(.white.opacity(0.8))
                        }

                        Slider(value: Binding(
                            get: { position },
                            set: { v in
                                position = v
                                saved.set(v, forKey: resumeKey)
                                seekTo = v
                            }
                        ), in: 0...1)
                            .accentColor(.white)

                        HStack(spacing: 24) {
                            if audioTracks.count > 1 {
                                Button { showAudioPicker = true } label: {
                                    Label("Audio", systemImage: "speaker.wave.2")
                                        .font(.caption)
                                }
                            }

                            Button { showAirPlayInfo = true } label: {
                                Label("AirPlay", systemImage: "airplayvideo")
                                    .font(.caption)
                            }

                            Spacer()

                            Button {
                                zoom = 1.0
                                lastZoom = 1.0
                            } label: {
                                Image(systemName: "arrow.expand.rectangle")
                                    .font(.caption)
                            }
                        }
                        .foregroundStyle(.white.opacity(0.9))
                    }
                    .padding(.horizontal, 20)
                    .padding(.bottom, 12)
                }
            }
            
        Spacer()

        // Center controls
        HStack(spacing: 48) {
            Button { seekBy(-15) } label: {
                Image(systemName: "gobackward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }

            Button { isPaused.toggle() } label: {
                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                    .font(.system(size: 42))
                    .foregroundStyle(.white)
            }

            Button { seekBy(15) } label: {
                Image(systemName: "goforward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }
        }

        Spacer()

        // Bottom seek bar
        VStack(spacing: 8) {
            HStack {
                Text(fmt(time))
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white)

                Spacer()

                Text("-\(fmt(max(0, duration - time)))")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.8))
            }

            Slider(value: Binding(
                get: { position },
                set: { v in
                    position = v
                    saved.set(v, forKey: resumeKey)
                    seekTo = v
                }
            ), in: 0...1)
                .accentColor(.white)

            HStack(spacing: 24) {
                if audioTracks.count > 1 {
                    Button { showAudioPicker = true } label: {
                        Label("Audio", systemImage: "speaker.wave.2")
                            .font(.caption)
                    }
                }

if showControls {
    VStack {
        // Top bar
        HStack(spacing: 16) {
            Button {
                withAnimation { showControls = false }
            } label: {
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
                Image(systemName: volume > 0 ? "speaker.wave.3.fill" : "speaker.slash.fill")
                    .font(.subheadline)
            }

            Slider(value: $volume, in: 0...1)
                .frame(width: 90)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 20)
        .padding(.top, 8)

        Spacer()

        // Center controls
        HStack(spacing: 48) {
            Button { seekBy(-15) } label: {
                Image(systemName: "gobackward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }

            Button { isPaused.toggle() } label: {
                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                    .font(.system(size: 42))
                    .foregroundStyle(.white)
            }

            Button { seekBy(15) } label: {
                Image(systemName: "goforward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }
        }

        Spacer()

        // Bottom seek bar
        VStack(spacing: 8) {
            HStack {
                Text(fmt(time))
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white)

                Spacer()

                Text("-\(fmt(max(0, duration - time)))")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.8))
            }

            Slider(value: Binding(
                get: { position },
                set: { v in
                    position = v
                    saved.set(v, forKey: resumeKey)
                    seekTo = v
                }
            ), in: 0...1)
                .accentColor(.white)

            HStack(spacing: 24) {
                if audioTracks.count > 1 {
                    Button { showAudioPicker = true } label: {
                        Label("Audio", systemImage: "speaker.wave.2")
                            .font(.caption)
                    }
                }

                Button { showAirPlayInfo = true } label: {
                    Label("AirPlay", systemImage: "airplayvideo")
                        .font(.caption)
                }

                Spacer()
                
        .font(.system(size: 34))
        .foregroundStyle(.white)
        .padding(12)
        .background(Color.black.opacity(0.6), in: Circle())
}
.position(x: 35, y: 55)
.zIndex(10)

if showControls {
    VStack {
        // Top bar
        HStack(spacing: 16) {
            Button {
                withAnimation { showControls = false }
            } label: {
                Image(systemName: "rectangle.on.rectangle").font(.title3)
            }

            Spacer()


        Spacer()

        // Center controls
        HStack(spacing: 48) {
            Button { seekBy(-15) } label: {
                Image(systemName: "gobackward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }

            Button { isPaused.toggle() } label: {
                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                    .font(.system(size: 42))
                    .foregroundStyle(.white)
            }

            Button { seekBy(15) } label: {
                Image(systemName: "goforward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }
        }

        Spacer()

        // Bottom seek bar
        VStack(spacing: 8) {
            HStack {
                Text(fmt(time))
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white)

                Spacer()

                Text("-\(fmt(max(0, duration - time)))")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.8))
            }

            Slider(value: Binding(
                get: { position },
                set: { v in
                    position = v
                    saved.set(v, forKey: resumeKey)
                    seekTo = v
                }
            ), in: 0...1)
                .accentColor(.white)

            HStack(spacing: 24) {
                if audioTracks.count > 1 {
                    Button { showAudioPicker = true } label: {
                        Label("Audio", systemImage: "speaker.wave.2")
                            .font(.caption)
                    }
                }

                Button { showAirPlayInfo = true } label: {
                    Label("AirPlay", systemImage: "airplayvideo")
                        .font(.caption)
                }

                Spacer()

                Button {
                    zoom = 1.0
                    lastZoom = 1.0
                } label: {
                    Image(systemName: "arrow.expand.rectangle")
                        .font(.caption)
                }
            }
            .foregroundStyle(.white.opacity(0.9))
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 12)
    }
}
            
        .font(.system(size: 34))
        .foregroundStyle(.white)
        .padding(12)
        .background(Color.black.opacity(0.6), in: Circle())
}
.position(x: 35, y: 55)
.zIndex(10)

if showControls {
    VStack {
        // Top bar
        HStack(spacing: 16) {
            Button {
                withAnimation { showControls = false }
            } label: {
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
                Image(systemName: volume > 0 ? "speaker.wave.3.fill" : "speaker.slash.fill")
                    .font(.subheadline)
            }

            Slider(value: $volume, in: 0...1)
                .frame(width: 90)
        }
        .foregroundStyle(.white)
        .padding(.horizontal, 20)
        .padding(.top, 8)

        Spacer()

        // Center controls
        HStack(spacing: 48) {
            Button { seekBy(-15) } label: {
                Image(systemName: "gobackward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }

            Button { isPaused.toggle() } label: {
                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                    .font(.system(size: 42))
                    .foregroundStyle(.white)
            }

            Button { seekBy(15) } label: {
                Image(systemName: "goforward.15")
                    .font(.system(size: 30))
                    .foregroundStyle(.white)
            }
        }

        Spacer()

        // Bottom seek bar
        VStack(spacing: 8) {
            HStack {
                Text(fmt(time))
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white)

                Spacer()

                Text("-\(fmt(max(0, duration - time)))")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.white.opacity(0.8))
            }

            Slider(value: Binding(
                get: { position },
                set: { v in
                    position = v
                    saved.set(v, forKey: resumeKey)
                    seekTo = v
                }
            ), in: 0...1)
                .accentColor(.white)

            HStack(spacing: 24) {
                if audioTracks.count > 1 {
                    Button { showAudioPicker = true } label: {
                        Label("Audio", systemImage: "speaker.wave.2")
                            .font(.caption)
                    }
                }

                Button { showAirPlayInfo = true } label: {
                    Label("AirPlay", systemImage: "airplayvideo")
                        .font(.caption)
                }

                Spacer()

                Button {
                    zoom = 1.0
                    lastZoom = 1.0
                } label: {
                    Image(systemName: "arrow.expand.rectangle")
                        .font(.caption)
                }
            }
            .foregroundStyle(.white.opacity(0.9))
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 12)
    }
}


        .font(.system(size: 34))
        .foregroundStyle(.white)
        .padding(12)
        .background(Color.black.opacity(0.6), in: Circle())
}
.position(x: 35, y: 55)
.zIndex(10)  
           if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
                        
                        Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {
        
           if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
                        Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {
           
            if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
    
                        Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {

               if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
    
              Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {

            
           if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) {
    
                        Button { withAnimation { showControls = false } } label: {
                            Image(systemName: "rectangle.on.rectangle").font(.title3)
                        }
                        Spacer()
                        Button {
           if showControls {
                VStack {
                    // Top bar — minimal, like the reference: close + PiP left,
                    // speaker + volume slider right.
                    HStack(spacing: 16) }
   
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
                        Button { isPaused.toggle() } label: {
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
                                position = v                 // user drag only
                                saved.set(v, forKey: resumeKey)
                                seekTo = v                   // explicit user seek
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
            if !useHLS && (!playingOK || playerFailed) {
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
        .sheet(isPresented: $showAudioPicker) { audioPickerSheet }
        .sheet(isPresented: $showAirPlayInfo) { airPlaySheet }
        .onAppear {
            startTime = Date()
            Timer.publish(every: 1, on: .main, in: .common).autoconnect()
                .sink { tick = $0 }.store(in: &cancellables)
        }
        .onChange(of: playingOK) { ok in if ok { startTime = Date() } }
        .onChange(of: tick) { now in
            // Backing out and reopening always worked on a stalled first
            // open. Recreate the player view the same way, automatically.
            guard !playingOK, !playerFailed, playerID < 2 else { return }
            if now.timeIntervalSince(startTime) > 12 {
                playerID += 1
                startTime = now
                // Flags belong to the old VLC instance — reset them so the
                // recreated view can report its own progress/failure.
                playingOK = false
                playerFailed = false
                errorMessage = ""
            }
        }
        .onDisappear {
            cancellables.forEach { $0.cancel() }
            cancellables.removeAll()
        }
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
        let next = min(1, max(0, position + delta))
        position = next
        saved.set(next, forKey: resumeKey)
        seekTo = next
    }

    private func fmt(_ t: TimeInterval) -> String {
        let m = Int(t) / 60, s = Int(t) % 60
        return String(format: "%d:%02d", m, s)
    }
}
