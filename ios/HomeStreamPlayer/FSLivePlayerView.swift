import SwiftUI
import FSPlayer

/// Live IPTV player for Missy: FFmpeg-based FSPlayer handles the codecs
/// (AC3, MPEG-TS, HLS) that AVPlayer rejects, with first-frame notification
/// so we can show a real loading state instead of a black screen.
struct FSLivePlayerView: UIViewRepresentable {
    let url: URL
    @Binding var isPaused: Bool
    @Binding var failed: Bool

    func makeCoordinator() -> Coordinator { Coordinator(isPaused: $isPaused, failed: $failed) }

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        container.backgroundColor = .black

        let spinner = UIActivityIndicatorView(style: .large)
        spinner.color = .white
        spinner.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(spinner)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])
        spinner.startAnimating()
        context.coordinator.spinner = spinner

        let options = FSOptions.byDefault()
        options.setPlayerOptionIntValue(1, forKey: "infbuf")
        options.setPlayerOptionIntValue(1, forKey: "framedrop")
        let player = FSPlayer(content: url.absoluteString, options: options)
        player.shouldAutoplay = true

        if let video = player.view as? UIView {
            video.frame = container.bounds
            video.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.insertSubview(video, belowSubview: spinner)
        }

        context.coordinator.player = player
        context.coordinator.observeNotifications()
        player.prepareToPlay()
        return container
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        guard let p = context.coordinator.player else { return }
        if isPaused {
            if p.isPlaying() { p.pause() }
        } else if !p.isPlaying() {
            p.play()
        }
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        coordinator.stopObserving()
        coordinator.player?.shutdownSync(false)
        coordinator.player = nil
    }

    @MainActor
    final class Coordinator: NSObject {
        var player: FSPlayer?
        var spinner: UIActivityIndicatorView?
        var isPaused: Binding<Bool>
        var failed: Binding<Bool>
        private var observers: [NSObjectProtocol] = []

        init(isPaused: Binding<Bool>, failed: Binding<Bool>) {
            self.isPaused = isPaused
            self.failed = failed
        }

        func observeNotifications() {
            let ready: [Notification.Name] = [
                .FSPlayerFirstVideoFrameRendered,
                .FSPlayerFirstVideoFrameDecoded,
            ]
            for name in ready {
                observers.append(NotificationCenter.default.addObserver(
                    forName: name, object: nil, queue: .main
                ) { [weak self] _ in
                    guard let self = self else { return }
                    self.spinner?.stopAnimating()
                    self.spinner?.removeFromSuperview()
                    self.spinner = nil
                    self.isPaused.wrappedValue = false
                })
            }

            // ONLY genuine codec/decoder failures fall back to VLC.
            // FSPlayerDidFinish fires on normal live-stream segment gaps —
            // treating it as fatal switched ESPN to VLC mid-play.
            let fatal: [Notification.Name] = [
                .FSPlayerNoCodecFound,
                .FSPlayerVideoDecoderFatal,
            ]
            for name in fatal {
                observers.append(NotificationCenter.default.addObserver(
                    forName: name, object: nil, queue: .main
                ) { [weak self] _ in
                    self?.failed.wrappedValue = true
                })
            }
        }

        func stopObserving() {
            observers.forEach { NotificationCenter.default.removeObserver($0) }
            observers.removeAll()
        }
    }
}
