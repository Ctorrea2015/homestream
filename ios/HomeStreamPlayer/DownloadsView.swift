import SwiftUI
import Combine

/// Live view of what the Pi is torrenting — progress, speed, peers.
struct DownloadsView: View {
    @EnvironmentObject var settings: Settings
    @State private var torrents: [API.TorrentItem] = []
    @State private var loading = true
    @State private var unreachable = false
    @State private var pendingDelete: API.TorrentItem?
    @State private var tick = 0

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView("Checking Pi…")
                } else if unreachable {
                    VStack(spacing: 12) {
                        Image(systemName: "wifi.slash").font(.system(size: 52))
                        Text("Can't reach the Pi").font(.headline)
                        Text("Turn on Tailscale or join home Wi‑Fi to see active downloads.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .padding(.horizontal, 40)
                        Button("Retry") { Task { await load() } }.buttonStyle(.borderedProminent)
                    }
                } else if torrents.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "arrow.down.circle").font(.system(size: 52))
                        Text("Nothing downloading").font(.headline)
                        Text("Ask Missy to play a movie — it will show up here while it downloads.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .padding(.horizontal, 40)
                    }
                } else {
                    List {
                        ForEach(torrents) { t in
                            HStack(spacing: 12) {
                                Image(systemName: t.done ? "checkmark.circle.fill" : "arrow.down.circle")
                                    .foregroundStyle(t.done ? .green : .orange)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(t.name).font(.subheadline.bold()).lineLimit(2)
                                    HStack(spacing: 8) {
                                        Text("\(t.progress)%").font(.caption2.monospacedDigit())
                                        Text(t.speed).font(.caption2).foregroundStyle(.secondary)
                                        Text("\(t.peers) peers").font(.caption2).foregroundStyle(.secondary)
                                    }
                                    ProgressView(value: Float(t.progress), total: 100)
                                        .tint(t.done ? .green : .orange)
                                }
                                Spacer()
                                Button {
                                    pendingDelete = t
                                } label: {
                                    Image(systemName: "trash").font(.subheadline).foregroundStyle(.red)
                                }.buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Downloads")
            .task { await load() }
            .refreshable { await load() }
            .onReceive(Timer.publish(every: 10, on: .main, in: .common).autoconnect()) { _ in
                tick += 1
            }
            .onChange(of: tick) { _ in
                Task { await refresh() }
            }
            .alert("Delete torrent?", isPresented: Binding(
                get: { pendingDelete != nil },
                set: { if !$0 { pendingDelete = nil } }
            )) {
                Button("Cancel", role: .cancel) { pendingDelete = nil }
                Button("Delete & remove files", role: .destructive) {
                    if let t = pendingDelete {
                        Task {
                            _ = await API(base: settings.base).deleteTorrent(t.hash, name: t.name)
                            await load()
                        }
                    }
                    pendingDelete = nil
                }
            } message: {
                if let t = pendingDelete {
                    Text("This deletes \"\(t.name)\" and its downloaded files from the Pi. This cannot be undone.")
                }
            }
        }
    }

    /// Full load — shows the spinner. Used on first appear and pull-to-refresh.
    func load() async {
        loading = true; unreachable = false
        await refresh()
        loading = false
    }

    /// Background refresh — updates numbers in place without flickering the
    /// whole list back to a spinner. Used by the 10s timer.
    func refresh() async {
        let got = await API(base: settings.base).torrentList()
        // Swift forbids `await` inside the autoclosure of `&&`, so compute the
        // health check into a local first.
        let healthy = await API(base: settings.base).healthOK()
        if got.isEmpty && !healthy { unreachable = true }
        torrents = got
    }
}
