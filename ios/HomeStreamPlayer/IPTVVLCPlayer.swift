import SwiftUI
import MobileVLCKit
import UIKit

/// IPTV player using VLCKit directly — VLC plays raw .ts and m3u8 streams
/// without the Pi's ffmpeg HLS segmentation (which was fragile: segments
/// reset on ffmpeg restart -> freezes). Trade-off: no AirPlay.
struct IPTVVLCPlayer: UIViewRepresentable {
    let url: URL
    @Binding var isPaused: Bool
    @Binding var seekBy: Double   // seconds to jump; 0 = no pending seek

    func makeCoordinator() -> Coordinator { Coordinator(isPaused: $isPaused, url: url) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .black
        let player = VLCMediaPlayer()
        player.delegate = context.coordinator
        player.drawable = view
        context.coordinator.player = player
        player.media = VLCMedia(url: url)
        player.play()
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        guard let p = context.coordinator.player else { return }
        if seekBy != 0 {
            // VLCKit's time is a VLCTime object; .intValue is milliseconds.
            let target = Double(p.time.intValue) / 1000.0 + seekBy
            p.time = VLCTime(int: Int32(max(0, target) * 1000))
            DispatchQueue.main.async { self.seekBy = 0 }
        }
        if isPaused {
            if p.state == .playing { p.pause() }
        } else {
            if p.state == .paused { p.play() }
        }
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        coordinator.player?.stop()
    }

    final class Coordinator: NSObject, VLCMediaPlayerDelegate {
        var player: VLCMediaPlayer?
        var isPaused: Binding<Bool>
        let url: URL
        var recoveries = 0
        var destroyed = false
        init(isPaused: Binding<Bool>, url: URL) { self.isPaused = isPaused; self.url = url }

        func mediaPlayerStateChanged(_ notification: Notification) {
            guard let p = player else { return }
            // Live HLS discontinuities/stalls make VLC fire .ended or .error
            // and STAY paused. For live TV, reopening at the live edge is the
            // right recovery (unlike movies, where it caused rewind issues).
            if (p.state == .ended || p.state == .error), !destroyed, recoveries < 3,
               !isPaused.wrappedValue {
                recoveries += 1
                let delay = Double(recoveries) * 1.5
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard let self = self, !self.destroyed, let p = self.player else { return }
                    p.media = VLCMedia(url: self.url)
                    p.play()
                }
            }
        }
    }
}

/// IPTV detail screen: embedded VLC player on top, LIVE status + title +
/// description + EPG schedule below — like a native TV guide player.
/// (Rebuild marker: 2026-12-01)
struct IPTVVLCPlayerView: View {
    let url: URL
    let title: String
    let channelURL: String?       // raw channel URL, for EPG lookup
    let settings: Settings
    @Environment(\.dismiss) private var dismiss
    @State private var isPaused = false
    @State private var seekBy: Double = 0
    @State private var epg: API.Epg?
    @State private var fullscreen = false

    var body: some View {
        ZStack {
        ScrollView {
            if !fullscreen {
            VStack(alignment: .leading, spacing: 0) {
                // Embedded player with overlay controls, like the reference.
                ZStack(alignment: .top) {
                    IPTVVLCPlayer(url: url, isPaused: $isPaused, seekBy: $seekBy)
                        .frame(height: 260)
                    VStack {
                        HStack(spacing: 10) {
                            Button { dismiss() } label: {
                                Image(systemName: "chevron.down").font(.title3)
                                    .padding(8).background(.black.opacity(0.5), in: Circle())
                            }
                            Spacer()
                            Button { withAnimation { fullscreen = true } } label: {
                                Label("Full", systemImage: "arrow.expand.rectangle")
                                    .font(.subheadline.bold())
                                    .padding(.horizontal, 10).padding(.vertical, 7)
                                    .background(.black.opacity(0.6), in: Capsule())
                            }
                        }
                        Spacer()
                        HStack(spacing: 22) {
                            Button { seekVLC(-15) } label: { Image(systemName: "gobackward.15").font(.title2) }
                            Button { isPaused.toggle() } label: {
                                Image(systemName: isPaused ? "play.fill" : "pause.fill").font(.system(size: 30))
                            }
                            Button { seekVLC(15) } label: { Image(systemName: "goforward.15").font(.title2) }
                        }
                        .foregroundStyle(.white)
                        .padding(10)
                        .background(.black.opacity(0.5), in: Capsule())
                    }
                    .padding(12)
                    .foregroundStyle(.white)
                }
                .frame(height: 260)
                .clipped()

                // LIVE status + time + title
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text("● LIVE").font(.caption2.bold()).foregroundStyle(.red)
                        if let now = epg?.now, let s = now.s {
                            Text("· \(timeLabel(s)) – \(now.e.map { timeLabel($0) } ?? "")").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Text(nowTitle).font(.title3).bold()
                    if let desc = epg?.now?.desc, !desc.isEmpty {
                        Text(desc).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
                    }

                    // Schedule
                    if let next = epg?.next, !next.isEmpty {
                        Divider().padding(.vertical, 8)
                        Text("Schedule").font(.headline)
                        ForEach(next, id: \.self) { p in
                            HStack(alignment: .top, spacing: 12) {
                                Text(p.s.map { timeLabel($0) } ?? "—").font(.caption).foregroundStyle(.secondary).frame(width: 48)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(p.name).font(.subheadline).lineLimit(2)
                                    if !p.desc.isEmpty { Text(p.desc).font(.caption2).foregroundStyle(.secondary).lineLimit(2) }
                                }
                                Spacer()
                            }
                            .padding(.vertical, 4)
                        }
                    }
                }
                .padding()
            } // end VStack (embedded player + details)
            } // end if !fullscreen
        }
        .background(Color.black.ignoresSafeArea())
        .task { epg = await API(base: settings.base).epg(channelURL: channelURL) }

        // Fullscreen replaces the embedded player (never two VLC instances on
        // the same stream — that doubles audio and desyncs positions).
        if fullscreen {
            ZStack {
                Color.black.ignoresSafeArea()
                IPTVVLCPlayer(url: url, isPaused: $isPaused, seekBy: $seekBy).ignoresSafeArea()
                VStack {
                    HStack {
                        Button { dismiss() } label: {
                            Image(systemName: "xmark").font(.title3)
                        }
                        Button { withAnimation { fullscreen = false } } label: {
                            Image(systemName: "arrow.down.right.and.arrow.up.left").font(.title3)
                        }
                        Spacer()
                        Text(title).font(.headline).lineLimit(1)
                        Spacer()
                        Button { isPaused.toggle() } label: {
                            Image(systemName: isPaused ? "play.fill" : "pause.fill").font(.title3)
                        }
                    }
                    .foregroundStyle(.white).padding()
                    .background(LinearGradient(colors: [.black.opacity(0.8), .clear], startPoint: .top, endPoint: .bottom))
                    Spacer()
                }
            }
        }
        }
    }

    private var nowTitle: String {
        epg?.now?.name ?? title
    }
    private func timeLabel(_ ms: Double) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        let f = DateFormatter(); f.dateFormat = "h:mm a"
        return f.string(from: d)
    }
    private func seekVLC(_ seconds: Double) {
        seekBy = seconds   // applied by updateUIView → coordinator.player.time
    }
}
