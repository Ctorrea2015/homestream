import SwiftUI
import MobileVLCKit
import UIKit

/// IPTV player using VLCKit directly — VLC plays raw .ts and m3u8 streams
/// without the Pi's ffmpeg HLS segmentation (which was fragile: segments
/// reset on ffmpeg restart -> freezes). Trade-off: no AirPlay.
struct IPTVVLCPlayer: UIViewRepresentable {
    let url: URL
    @Binding var isPaused: Bool

    func makeCoordinator() -> Coordinator { Coordinator(isPaused: $isPaused) }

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
        init(isPaused: Binding<Bool>) { self.isPaused = isPaused }
        func mediaPlayerStateChanged(_ notification: Notification) {
            guard let p = player else { return }
            if p.state == .ended || p.state == .error { /* keep view; user closes manually */ }
        }
    }
}

/// Full-screen IPTV player with VLC + minimal controls (close / play-pause).
struct IPTVVLCPlayerView: View {
    let url: URL
    let title: String
    @Environment(\.dismiss) private var dismiss
    @State private var isPaused = false
    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            IPTVVLCPlayer(url: url, isPaused: $isPaused).ignoresSafeArea()
            VStack {
                HStack {
                    Button { dismiss() } label: { Image(systemName: "xmark").font(.title3) }
                    Spacer()
                    Text(title).font(.headline).lineLimit(1)
                    Spacer()
                    Button { isPaused.toggle() } label: {
                        Image(systemName: isPaused ? "play.fill" : "pause.fill").font(.title3)
                    }
                }
                .foregroundStyle(.white)
                .padding()
                .background(LinearGradient(colors: [.black.opacity(0.8), .clear], startPoint: .top, endPoint: .bottom))
                Spacer()
            }
        }
    }
}
