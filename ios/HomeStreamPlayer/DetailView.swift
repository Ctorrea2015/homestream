import SwiftUI
import UIKit

struct DetailView: View {
    let meta: API.Meta
    let type: String
    @EnvironmentObject var settings: Settings
    @State private var season = 1
    @State private var episode = 1
    @State private var loading = false
    @State private var error = ""
    @State private var playing: API.Stream?
    @State private var preloaded: API.Stream?      // warmed when the detail page opens
    @State private var preloadKey = ""             // which title/episode was warmed
    @State private var episodes: [API.Episode] = []
    @State private var showEpisodes = false
    @State private var favorite = false
    @State private var dlNote = false
    @Environment(\.dismiss) private var dismiss

    @State private var prewarmFailed = false
    @State private var sources: [API.Stream] = []
    @State private var showSources = false
    @State private var loadingSources = false
    @State private var manuallyPicked = false   // user chose a source — skip prewarm
    @State private var prewarmTask: Task<Void, Never>?  // rebuild 2026-12-04
    @State private var fireDevices: [API.FireDevice] = []
    @State private var casting = false
    @State private var castNote = ""

    // Explicit init: @EnvironmentObject makes the memberwise initializer
    // private, so callers in BrowseView can't construct DetailView otherwise.
    init(meta: API.Meta, type: String) {
        self.meta = meta
        self.type = type
    }

    var isSeries: Bool { (type == "series") || (meta.type ?? "") == "series" }

    var body: some View {
        ScrollView {
            // Full-bleed backdrop with overlaid back/favorite and orange Play.
            ZStack(alignment: .top) {
                AsyncImage(url: meta.backdropURL) { img in
                    img.resizable().scaledToFill().frame(height: 360).clipped()
                } placeholder: {
                    LinearGradient(colors: [.gray.opacity(0.4), .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: 360)
                }
                LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 360)
                HStack {
                    Button { dismiss() } label: { Image(systemName: "chevron.left").font(.title3) }
                    Spacer()
                    Button { favorite.toggle() } label: {
                        Image(systemName: favorite ? "heart.fill" : "heart").font(.title3)
                    }
                }
                .foregroundStyle(.white).padding(.horizontal, 20).padding(.top, 12)
                // Orange play button anchored bottom-right of the backdrop.
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        Button {
                            Task { await play() }
                        } label: {
                            if loading { ProgressView().tint(.white) }
                            else { Image(systemName: "play.fill").font(.title2) }
                        }
                        .foregroundStyle(.white)
                        .frame(width: 62, height: 62)
                        .background(Color.orange, in: Circle())
                        .disabled(loading)
                    }
                }
                .frame(height: 360).padding(.trailing, 22).padding(.bottom, 18)
            }

            VStack(alignment: .leading, spacing: 10) {
                Text(meta.name).font(.title).bold()
                HStack(spacing: 8) {
                    Text(meta.metaLine).font(.subheadline).foregroundStyle(.secondary)
                    Text("HD").font(.caption2.bold()).padding(.horizontal, 6).padding(.vertical, 2)
                        .background(.ultraThinMaterial, in: Capsule())
                }
                HStack(spacing: 6) {
                    Image(systemName: "star.fill").foregroundStyle(.yellow).font(.caption)
                    Text(meta.imdbRating ?? "—").font(.subheadline).bold()
                    Text("1.2K reviews").font(.caption).foregroundStyle(.secondary)
                }
                if let d = meta.description, !d.isEmpty {
                    Text(d).font(.subheadline).foregroundStyle(.secondary).lineLimit(4)
                }

                // Prominent Play button — always visible in portrait (the
                // backdrop overlay button can be hard to reach).
                Button {
                    Task { await play() }
                } label: {
                    if loading { ProgressView().tint(.white).frame(maxWidth: .infinity) }
                    else { Label("Play", systemImage: "play.fill").frame(maxWidth: .infinity) }
                }
                .buttonStyle(.borderedProminent)
                .tint(.orange)
                .disabled(loading)

                // Fire TV picker — choose which Firestick to cast to.
                Menu {
                    if fireDevices.isEmpty {
                        Text("No Fire TV configured — add one in Settings")
                    } else {
                        ForEach(fireDevices) { d in
                            Button {
                                Task { await playOnFirestick(d.name) }
                            } label: {
                                let tag = d.nova == true ? " · mpvNova" : (d.mpv == true ? " · mpv" : (d.online == true ? " · online" : ""))
                                Label("\(d.name)\(tag)", systemImage: d.online == true ? "tv" : "tv.slash")
                            }
                        }
                    }
                } label: {
                    if casting { ProgressView().frame(maxWidth: .infinity) }
                    else { Label("Play on Firestick", systemImage: "airplayvideo").frame(maxWidth: .infinity) }
                }
                .buttonStyle(.bordered)
                .disabled(loading || casting)
                if !castNote.isEmpty {
                    Text(castNote).font(.caption2).foregroundStyle(.secondary)
                }

                // Source list — pick a specific source (Stremio-style).
                Button {
                    Task { await loadSources() }
                } label: {
                    Label("Sources", systemImage: "list.bullet").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)

                // Episodes (series only)
                if isSeries {
                    Button { showEpisodes = true } label: {
                        Label("Episodes (\(episodes.count))", systemImage: "list.bullet").frame(maxWidth: .infinity)
                    }.buttonStyle(.bordered)
                    HStack {
                        Stepper("S\(season)", value: $season, in: 1...40)
                        Stepper("E\(episode)", value: $episode, in: 1...99)
                    }
                }

                // Action buttons: My List / Download (Safari handoff) / Share
                HStack(spacing: 32) {
                    Button {
                        favorite.toggle()
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: favorite ? "checkmark.circle.fill" : "plus").font(.title3)
                            Text("My List").font(.caption2)
                        }
                    }
                    Button {
                        if let u = streamURLForShare() { UIApplication.shared.open(u) }
                        dlNote = true
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: "arrow.down.to.line").font(.title3)
                            Text("Download").font(.caption2)
                        }
                    }
                    if let shareURL = streamURLForShare() {
                        ShareLink(item: shareURL) {
                            VStack(spacing: 4) {
                                Image(systemName: "square.and.arrow.up").font(.title3)
                                Text("Share").font(.caption2)
                            }
                        }
                    }
                }
                .foregroundStyle(.primary).padding(.vertical, 6)
                if dlNote { Text("Opened in Safari — use Share → Save to Files to keep it").font(.caption2).foregroundStyle(.secondary) }

                if !error.isEmpty { Text(error).foregroundStyle(.red).font(.caption) }
                if preloaded != nil && !loading {
                    Text("Ready to play · started downloading").font(.caption).foregroundStyle(.green)
                } else if prewarmFailed && !loading {
                    Text("Preload failed — Play will try again").font(.caption).foregroundStyle(.orange)
                }

                // Cast
                if let cast = meta.cast, !cast.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("Cast").font(.headline)
                            Spacer()
                            Text("View all").font(.caption).foregroundStyle(.orange)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 14) {
                                ForEach(cast.prefix(10), id: \.self) { name in
                                    VStack(spacing: 4) {
                                        ZStack {
                                            Circle().fill(Color.gray.opacity(0.3)).frame(width: 54, height: 54)
                                            Text(initials(name)).font(.headline).foregroundStyle(.white)
                                        }
                                        Text(name).font(.caption2).lineLimit(1).frame(width: 54)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 6)
                }
            }
            .padding(.horizontal, 20)
        }
        .background(Color.black.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: "\(meta.id)-\(season)-\(episode)") {
            manuallyPicked = false
            await prewarm()
        }
        .task { if isSeries { episodes = (try? await API(base: settings.base).episodes(id: meta.id)) ?? [] } }
        .task { fireDevices = await API(base: settings.base).fireTVDevices() }
        .sheet(isPresented: $showEpisodes) {
            EpisodeList(episodes: episodes, currentSeason: season, currentEpisode: episode) { s, e in
                season = s; episode = e; showEpisodes = false
            }
        }
        .sheet(isPresented: $showSources) {
            SourceList(sources: sources, loading: loadingSources) { picked in
                pickSource(picked)
            }
        }
        .sheet(item: $playing) { stream in
            PlayerView(stream: stream, title: meta.name,
                       resumeKey: ProfilesStore.shared.key("pos-\(meta.id)-\(isSeries ? "\(season)-\(episode)" : "")"),
                       waitForReady: false, allowResume: false,
                       progressID: "\(meta.id)\(isSeries ? ":\(season):\(episode)" : "")",
                       poster: meta.poster)
        }
    }

    /// Resolve the real stream on the Pi, then hand it to the chosen Fire TV.
    func playOnFirestick(_ device: String) async {
        casting = true
        castNote = ""
        defer { casting = false }
        // Use URLComponents for safe query encoding.
        var comps = URLComponents(string: "\(settings.serverURL)/api/torrent/resolve")!
        comps.queryItems = [
            URLQueryItem(name: "id", value: currentId()),
            URLQueryItem(name: "type", value: isSeries ? "series" : "movie"),
        ]
        guard let url = comps.url else { castNote = "Bad server URL"; return }
        struct Res: Decodable { let ok: Bool?; let streamUrl: String?; let error: String? }
        guard let (data, res) = try? await URLSession.shared.data(from: url),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let j = try? JSONDecoder().decode(Res.self, from: data),
              j.ok == true, let stream = j.streamUrl else {
            castNote = "Couldn't resolve a playable source for \(device)"
            return
        }
        let out = await API(base: settings.base).playOnFireTV(
            streamUrl: stream, title: meta.name, device: device)
        castNote = out.message
    }

    func currentId() -> String {
        isSeries ? "\(meta.id):\(season):\(episode)" : meta.id
    }

    /// A URL for Download/Share — resolve through the server so it opens a
    /// real playable stream (Safari handoff for Download).
    func streamURLForShare() -> URL? {
        // /api/torrent/resolve returns JSON, not a playable stream. Point
        // Safari at the converter HLS instead so Download/Share shows video.
        let enc = currentId().addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? currentId()
        let src = "\(settings.serverURL)/api/torrent/resolve?id=\(enc)&type=\(isSeries ? "series" : "movie")"
        let srcEnc = src.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? src
        return URL(string: "\(settings.serverURL)/api/tv/transcode?u=\(srcEnc)&f=hls&vod=1")
    }

    func initials(_ name: String) -> String {
        name.split(separator: " ").prefix(2).compactMap { $0.first }.map(String.init).joined()
    }

    func loadSources() async {
        loadingSources = true
        showSources = true
        sources = (try? await API(base: settings.base).streams(type: isSeries ? "series" : "movie", id: currentId())) ?? []
        loadingSources = false
    }

    func prewarm() async {
        if manuallyPicked { return }
        let key = currentId()
        preloadKey = key
        preloaded = nil
        prewarmFailed = false
        let task = Task<Void, Never> {
            if let r = try? await API(base: settings.base).resolve(
                type: isSeries ? "series" : "movie", id: key,
                season: isSeries ? season : nil, episode: isSeries ? episode : nil) {
                if preloadKey == key && !manuallyPicked { preloaded = r }
            } else if preloadKey == key {
                prewarmFailed = true
            }
        }
        prewarmTask = task
        await task.value
    }

    func pickSource(_ s: API.Stream) {
        manuallyPicked = true
        prewarmTask?.cancel()   // stop any in-flight resolve registration
        playing = s
        showSources = false
    }

    func play() async {
        loading = true; error = ""
        let id = currentId()
        do {
            if preloadKey == id, let ready = preloaded {
                playing = ready                       // pre-warmed: instant
            } else {
                playing = try await API(base: settings.base).resolve(
                    type: isSeries ? "series" : "movie", id: id,
                    season: isSeries ? season : nil, episode: isSeries ? episode : nil)
            }
        } catch { self.error = "Couldn't load stream: \(error.localizedDescription)" }
        loading = false
    }
}

/// Series episode picker with real titles from Cinemeta.
struct EpisodeList: View {
    let episodes: [API.Episode]
    let currentSeason: Int
    let currentEpisode: Int
    let pick: (Int, Int) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if episodes.isEmpty {
                    Text("No episode list available for this show").foregroundStyle(.secondary)
                } else {
                    List(episodes) { ep in
                        Button {
                            pick(ep.season ?? 1, ep.episode ?? 1)
                        } label: {
                            HStack(alignment: .top, spacing: 12) {
                                if let u = ep.thumbURL {
                                    AsyncImage(url: u) { phase in
                                        if let img = phase.image {
                                            img.resizable().scaledToFill().frame(width: 70, height: 40).clipped().cornerRadius(4)
                                        } else {
                                            Color.gray.opacity(0.3).frame(width: 70, height: 40).cornerRadius(4)
                                        }
                                    }
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("S\(ep.season ?? 0)E\(ep.episode ?? 0)  \(ep.title)")
                                        .font(.subheadline).lineLimit(2)
                                    if let o = ep.overview, !o.isEmpty {
                                        Text(o).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                                    }
                                }
                                Spacer()
                                if ep.season == currentSeason && ep.episode == currentEpisode {
                                    Image(systemName: "checkmark").foregroundStyle(.blue)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("Episodes")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}

/// Stremio-style source picker — list of ranked sources with quality/size/seeder
/// badges from the addon title, tap one to play it directly.
/// (Rebuild marker: 2026-12-02)
struct SourceList: View {
    let sources: [API.Stream]
    let loading: Bool
    let pick: (API.Stream) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    ProgressView("Loading sources…")
                } else if sources.isEmpty {
                    Text("No sources found").foregroundStyle(.secondary)
                } else {
                    List(sources) { s in
                        Button { pick(s) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(s.title).font(.subheadline).lineLimit(2)
                                Text(s.url).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("Sources (\(sources.count))")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}
