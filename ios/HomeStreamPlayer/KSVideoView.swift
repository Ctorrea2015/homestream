import SwiftUI
import KSPlayer
import KSPlayerUI

/// KSPlayer (SwiftUI/UIKit wrapper around FFmpeg) — primary iPhone movie
/// player. Handles MKV / HEVC / 10-bit / DTS directly from the Pi's Range
/// stream, which VLCKit and AVPlayer both struggled with on some titles.
struct KSVideoView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> IOSVideoPlayerView {
        KSOptions.secondPlayerType = KSMEPlayer.self
        let view = IOSVideoPlayerView()
        view.set(url: url, options: KSOptions())
        return view
    }

    func updateUIView(_ uiView: IOSVideoPlayerView, context: Context) {}
}
