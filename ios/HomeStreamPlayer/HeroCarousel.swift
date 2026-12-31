import SwiftUI
import AVFoundation

/// Muted short video preview from the user's VOD provider, with automatic stop.
private final class PreviewPlayer: ObservableObject {
    @Published var player: AVPlayer? = nil
    private var stopWork: DispatchWorkItem?
    private var loadTask: Task<Void, Never>?

    func start(api: API, type: String, meta: API.Meta, duration: Double = 11) {
        stop()
        let task = Task { [weak self] in
            guard let url = await api.previewURL(type: type, title: meta.name, year: meta.year) else { return }
            guard !Task.isCancelled else { return }
            await MainActor.run { self?.play(url, duration: duration) }
        }
        loadTask = task
    }

    private func play(_ url: URL, duration: Double) {
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = 4
        let p = AVPlayer(playerItem: item)
        p.isMuted = true
        p.volume = 0
        p.automaticallyWaitsToMinimizeStalling = false
        player = p
        p.play()
        let work = DispatchWorkItem { [weak self, weak p] in
            guard let self = self, let p = p, self.player === p else { return }
            p.pause()
            self.player = nil
        }
        stopWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    func stop() {
        loadTask?.cancel()
        stopWork?.cancel()
        player?.pause()
        player = nil
    }
}

private struct AVPlayerLayerView: UIViewRepresentable {
    let player: AVPlayer
    func makeUIView(context: Context) -> UIView {
        let v = UIView(frame: .zero)
        v.backgroundColor = .black
        v.isUserInteractionEnabled = false
        return v
    }
    func updateUIView(_ uiView: UIView, context: Context) {
        let layer: AVPlayerLayer
        if let existing = uiView.layer.sublayers?.first as? AVPlayerLayer {
            layer = existing
        } else {
            layer = AVPlayerLayer()
            layer.videoGravity = .resizeAspectFill
            uiView.layer.addSublayer(layer)
        }
        layer.player = player
        layer.frame = uiView.bounds
    }
}

private extension Array {
    subscript(safe idx: Int) -> Element? { indices.contains(idx) ? self[idx] : nil }
}

/// Rotating Home/Shows billboard: cycles featured titles every ~12 seconds and
/// plays a muted provider preview when available (Ken Burns backdrop fallback).
struct HeroCarousel: View {
    let items: [API.Meta]
    let type: String
    let settings: Settings

    @State private var index = 0
    @State private var kenBurns = false
    @State private var timer = Timer.publish(every: 12, on: .main, in: .common).autoconnect()
    @StateObject private var preview = PreviewPlayer()
    private let interval: Double = 12
    private let maxFeatured = 8

    var body: some View {
        if let hero = items[safe: index] ?? items.first {
            NavigationLink(value: hero) {
                ZStack(alignment: .bottomLeading) {
                    ZStack {
                        if let p = preview.player {
                            AVPlayerLayerView(player: p).frame(height: 300)
                        } else {
                            AsyncImage(url: hero.backdropURL ?? hero.posterURL) { img in
                                img.resizable().scaledToFill()
                                    .frame(height: 300)
                                    .scaleEffect(kenBurns ? 1.12 : 1.0)
                                    .animation(.linear(duration: interval - 0.5), value: kenBurns)
                                    .clipped()
                            } placeholder: {
                                Color.gray.opacity(0.3).frame(height: 300)
                            }
                        }
                    }
                    LinearGradient(colors: [.clear, .black.opacity(0.25), .black.opacity(0.92)],
                                   startPoint: .top, endPoint: .bottom)
                        .frame(height: 300)
                    VStack(alignment: .leading, spacing: 6) {
                        Text(hero.name).font(.title2).bold().foregroundStyle(.white)
                        Text(hero.metaLine).font(.caption).foregroundStyle(.white.opacity(0.8))
                        HStack {
                            Label("PLAY", systemImage: "play.fill").font(.caption.bold())
                                .padding(.horizontal, 14).padding(.vertical, 8)
                                .background(Color.orange, in: Capsule()).foregroundStyle(.white)
                            Spacer()
                            HStack(spacing: 5) {
                                ForEach(0..<min(items.count, maxFeatured), id: \.self) { i in
                                    Circle()
                                        .fill(i == index ? Color.orange : Color.white.opacity(0.45))
                                        .frame(width: i == index ? 7 : 5, height: i == index ? 7 : 5)
                                }
                            }
                        }
                    }
                    .padding(16)
                }
                .cornerRadius(16)
                .padding(.horizontal, 20)
            }
            .buttonStyle(.plain)
            .onAppear { activate(hero) }
            .onChange(of: index) { _ in
                if let h = items[safe: index] { activate(h) }
            }
            .onReceive(timer) { _ in
                let count = min(items.count, maxFeatured)
                guard count > 1 else { return }
                withAnimation(.easeInOut(duration: 0.35)) { index = (index + 1) % count }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                preview.stop()
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
                if let h = items[safe: index] { activate(h) }
            }
            .onDisappear { preview.stop() }
        }
    }

    private func activate(_ hero: API.Meta) {
        kenBurns = false
        withAnimation(.linear(duration: interval - 0.5)) { kenBurns = true }
        preview.start(api: API(base: settings.base), type: type, meta: hero, duration: interval - 1)
    }
}
