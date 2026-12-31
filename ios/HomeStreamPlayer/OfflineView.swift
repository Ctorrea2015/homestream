import SwiftUI

/// Movies kept on the Pi — fully downloaded, playable instantly with no peers.
struct OfflineView: View {
    @EnvironmentObject var settings: Settings
    @State private var movies: [API.OfflineMovie] = []
    @State private var playing: API.Stream?
    @State private var loading = true
    @State private var unreachable = false

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView("Checking Pi…")
                } else if unreachable {
                    VStack(spacing: 12) {
                        Image(systemName: "wifi.slash").font(.system(size: 52))
                        Text("Can't reach the Pi").font(.headline)
                        Text("Turn on Tailscale (or connect to home Wi‑Fi) to see and play your kept movies — they're stored on the Pi, not the phone.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .padding(.horizontal, 40)
                        Button("Retry") { Task { await load() } }.buttonStyle(.borderedProminent)
                    }
                } else if movies.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "arrow.down.to.line.circle").font(.system(size: 52))
                        Text("No kept movies").font(.headline)
                        Text("Open a movie and tap Keep to save it on the Pi for offline, instant playback.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .padding(.horizontal, 40)
                    }
                } else {
                    List {
                        ForEach(movies) { m in
                            HStack(spacing: 12) {
                                Image(systemName: "film").font(.title2).foregroundStyle(.orange)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(m.title).font(.subheadline.bold()).lineLimit(2)
                                    HStack(spacing: 6) {
                                        if let y = m.year, !y.isEmpty { Text(y).font(.caption2).foregroundStyle(.secondary) }
                                        Text("\(m.sizeMB) MB · on Pi").font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                Button { playing = API.Stream(title: m.title, url: m.streamUrl, behaviorHints: nil) } label: {
                                    Image(systemName: "play.circle.fill").font(.title2).foregroundStyle(.orange)
                                }
                                .buttonStyle(.plain)
                            }
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    Task {
                                        _ = await API(base: settings.base).setKeep(m.hash, title: m.title, year: m.year ?? "", remove: true, name: m.name)
                                        await load()
                                    }
                                } label: { Label("Delete", systemImage: "trash") }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Offline")
            .task { await load() }
            .refreshable { await load() }
        }
        .fullScreenCover(item: $playing) { stream in
            // Cover OUTSIDE the NavigationStack — a sheet inside it made
            // closing the player pop the stack / kick out of the app.
            PlayerView(stream: stream, title: stream.title,
                       resumeKey: ProfilesStore.shared.key("offline-\(stream.title)"), waitForReady: false, allowResume: true,
                       progressID: "offline-\(stream.title)")
        }
    }

    func load() async {
        loading = true
        unreachable = false
        let got = await API(base: settings.base).offlineMovies()
        loading = false
        // Empty list could mean "no kept movies" OR "Pi unreachable" — check
        // the health endpoint to tell them apart, so we don't spin forever.
        if got.isEmpty {
            let ok = await API(base: settings.base).healthOK()
            if !ok { unreachable = true }
        }
        movies = got
    }
}
