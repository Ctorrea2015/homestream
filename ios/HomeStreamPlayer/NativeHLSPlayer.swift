import SwiftUI
import AVKit

/// Native HLS player for IPTV/movies — AVPlayerViewController gives real
/// AirPlay, full controls, and native HLS handling (VLCKit can't do AirPlay).
struct NativeHLSPlayer: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        let player = AVPlayer(url: url)
        player.allowsExternalPlayback = true          // AirPlay
        vc.player = player
        vc.exitsFullScreenWhenPlaybackEnds = false    // HLS gaps must NOT dismiss
        vc.allowsPictureInPicturePlayback = true

        let coordinator = context.coordinator
        coordinator.player = player
        // Watch for a stall: AVPlayer can sit on a healthy HLS transcode with
        // a frozen picture while the Pi logs nothing. A tiny seek to the same
        // position nudges the decoder without reloading the playlist.
        coordinator.observer = player.addPeriodicTimeObserver(
            forInterval: CMTime(value: 1, timescale: 2), queue: .main
        ) { [weak coordinator] time in
            guard let c = coordinator else { return }
            c.tick(at: time)
        }
        player.play()
        return vc
    }

    func updateUIViewController(_ vc: AVPlayerViewController, context: Context) {}

    static func dismantleUIViewController(_ vc: AVPlayerViewController, coordinator: Coordinator) {
        if let o = coordinator.observer, let p = coordinator.player { p.removeTimeObserver(o) }
        coordinator.observer = nil
    }

    final class Coordinator: NSObject {
        let url: URL
        weak var player: AVPlayer?
        var observer: Any?
        var lastTime: CMTime = .invalid
        var lastAdvance = Date()
        var nudges = 0

        init(url: URL) { self.url = url }

        func tick(at time: CMTime) {
            guard let p = player, p.timeControlStatus == .playing else { return }
            if time > lastTime {
                lastTime = time
                lastAdvance = Date()
                nudges = 0
                return
            }
            guard nudges < 4, Date().timeIntervalSince(lastAdvance) > 6 else { return }
            nudges += 1
            lastAdvance = Date()
            // Seeking to the same time restarts the decoder at that segment.
            let t = p.currentTime()
            p.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                guard let self = self, self.nudges > 0 else { return }
                if p.timeControlStatus != .playing { p.play() }
            }
        }
    }
}
