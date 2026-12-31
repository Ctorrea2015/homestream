import Foundation

/// Thin client for HomeStream's addon surface. All playback goes through the
/// server's engines — the app just gets stream URLs and lets VLC play them.
struct API {
    let base: URL

    struct Meta: Identifiable, Decodable, Hashable {
        let id: String
        let type: String?
        let name: String
        let poster: String?
        let background: String?
        let description: String?
        let year: String?
        let runtime: String?
        let genres: [String]?
        let cast: [String]?
        let imdbRating: String?
        var posterURL: URL? { poster.flatMap { URL(string: $0) } }
        var backdropURL: URL? { background.flatMap { URL(string: $0) } ?? posterURL }
        var metaLine: String {
            [year, runtime, genres?.prefix(2).joined(separator: ", ")].compactMap { $0 }.joined(separator: " • ")
        }
    }

    struct Stream: Identifiable, Decodable {
        var id = UUID()
        let title: String
        let url: String
        let behaviorHints: Hint?
        enum CodingKeys: String, CodingKey { case title, url, behaviorHints }
        struct Hint: Decodable { let notWebReady: Bool? }
        var streamURL: URL? { URL(string: url) }
        var isAuto: Bool { title.contains("Auto") }
    }

    struct OfflineMovie: Decodable, Identifiable {
        let hash: String
        let title: String
        let year: String?
        let name: String
        let sizeMB: Int
        let streamUrl: String
        var id: String { hash }
    }
    struct TorrentItem: Decodable, Identifiable {
        let hash: String
        let name: String
        let engine: String
        let progress: Int
        let speed: String
        let peers: Int
        let sizeMB: Int
        let done: Bool
        var id: String { hash }
    }
    func torrentList() async -> [TorrentItem] {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/torrent/list")),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return [] }
        struct R: Decodable { let ok: Bool?; let torrents: [TorrentItem]? }
        return (try? JSONDecoder().decode(R.self, from: data))?.torrents ?? []
    }
    func deleteTorrent(_ hash: String, name: String) async -> Bool {
        // Build with URLComponents so query values are encoded correctly.
        // appendingPathComponent with "?...&name=%..." mangles the URL and
        // produced a 404/no-response from the app, though curl worked.
        guard var comps = URLComponents(url: base.appendingPathComponent("/api/torrent/cleanup"), resolvingAgainstBaseURL: false) else { return false }
        comps.queryItems = [
            URLQueryItem(name: "infoHash", value: hash),
            URLQueryItem(name: "engine", value: "both"),
            URLQueryItem(name: "name", value: name),
        ]
        guard let url = comps.url else { return false }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        guard let (data, res) = try? await URLSession.shared.data(for: req) else { return false }
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code != 200 { print("[API] deleteTorrent HTTP \(code): \(String(data: data, encoding: .utf8) ?? "")") }
        return code == 200
    }

    struct DeviceScan: Decodable { let ok: Bool?; let devices: [Device]?; struct Device: Decodable { let host: String; let name: String? } }
    func scanDevices() async -> [String] {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/devices/scan")),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let j = try? JSONDecoder().decode(DeviceScan.self, from: data) else { return [] }
        return (j.devices ?? []).map { $0.host }
    }
    struct ConnectResult { let ok: Bool; let error: String }
    func connectDevice(_ host: String, name: String = "") async -> ConnectResult {
        var req = URLRequest(url: base.appendingPathComponent("/api/devices/connect"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONEncoder().encode(["host": host, "name": name])
        guard let (data, res) = try? await URLSession.shared.data(for: req) else { return ConnectResult(ok: false, error: "No response") }
        struct R: Decodable { let ok: Bool?; let error: String? }
        let j = try? JSONDecoder().decode(R.self, from: data)
        if (res as? HTTPURLResponse)?.statusCode == 200, j?.ok == true { return ConnectResult(ok: true, error: "") }
        return ConnectResult(ok: false, error: j?.error ?? "HTTP \((res as? HTTPURLResponse)?.statusCode ?? 0)")
    }

    // MARK: Fire TV picker

    struct FireDevice: Decodable, Identifiable, Hashable {
        let name: String
        let host: String
        let online: Bool?
        let mpv: Bool?
        let nova: Bool?
        var id: String { "\(name)|\(host)" }
    }

    func fireTVDevices() async -> [FireDevice] {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/firetv/devices")),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return [] }
        struct R: Decodable { let devices: [FireDevice]? }
        return (try? JSONDecoder().decode(R.self, from: data))?.devices ?? []
    }

    struct CastResult {
        let ok: Bool
        let message: String
    }

    func playOnFireTV(streamUrl: String, title: String, device: String, player: String = "") async -> CastResult {
        var req = URLRequest(url: base.appendingPathComponent("/api/firetv/play"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONEncoder().encode(["streamUrl": streamUrl, "title": title, "device": device, "player": player])
        guard let (data, res) = try? await URLSession.shared.data(for: req) else {
            return CastResult(ok: false, message: "Couldn't reach the Pi")
        }
        struct R: Decodable { let ok: Bool?; let output: String?; let error: String? }
        let j = try? JSONDecoder().decode(R.self, from: data)
        let ok = (res as? HTTPURLResponse)?.statusCode == 200 && j?.ok == true
        return CastResult(ok: ok, message: ok ? "Playing on \(device)" : (j?.error ?? j?.output ?? "Cast failed"))
    }

    func healthOK() async -> Bool {
        guard let (_, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/rqbit/health")) else { return false }
        return (res as? HTTPURLResponse)?.statusCode == 200
    }

    /// Return the iPhone's own LAN IPv4 (Wi-Fi), if available.
    static func localIPv4() -> String? {
        var addresses: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addresses) == 0 else { return nil }
        defer { freeifaddrs(addresses) }
        var ptr = addresses
        while let p = ptr {
            let flags = Int32(p.pointee.ifa_flags)
            let addr = p.pointee.ifa_addr.pointee
            if (flags & (IFF_UP | IFF_RUNNING)) == (IFF_UP | IFF_RUNNING), addr.sa_family == UInt8(AF_INET) {
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(p.pointee.ifa_addr, socklen_t(addr.sa_len), &host, socklen_t(host.count),
                               nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: host)
                    if ip.hasPrefix("192.168.") || ip.hasPrefix("10.") { return ip }
                }
            }
            ptr = p.pointee.ifa_next
        }
        return nil
    }

    /// Discover the HomeStream Pi: try known Tailscale address, then scan our
    /// own LAN subnet for port 3000 + a valid health response. Returns a base URL.
    static func discoverServer() async -> String? {
        var candidates: [String] = ["http://192.168.68.56:3000", "http://100.93.204.117:3000"]
        if let ip = localIPv4() {
            let parts = ip.split(separator: ".").map(String.init)
            if parts.count == 4 {
                let prefix = "\(parts[0]).\(parts[1]).\(parts[2])."
                for n in 1...254 { candidates.append("http://\(prefix)\(n):3000") }
            }
        }
        // Probe in parallel batches so the whole scan finishes in a few seconds.
        let batchSize = 64
        var index = 0
        while index < candidates.count {
            let end = min(index + batchSize, candidates.count)
            let slice = Array(candidates[index..<end])
            let results = await withTaskGroup(of: String?.self) { group in
                for base in slice {
                    group.addTask {
                        guard let u = URL(string: "\(base)/api/rqbit/health") else { return nil }
                        var req = URLRequest(url: u)
                        req.timeoutInterval = 2
                        guard let (data, res) = try? await URLSession.shared.data(for: req),
                              (res as? HTTPURLResponse)?.statusCode == 200,
                              let body = String(data: data, encoding: .utf8),
                              body.contains("timer") || body.contains("restarts") || body.contains("healthy") else { return nil }
                        return base
                    }
                }
                var first: String?
                for await r in group { if first == nil, let r = r { first = r } }
                return first
            }
            if let found = results { return found }
            index = end
        }
        return nil
    }
    func offlineMovies() async -> [OfflineMovie] {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/offline")),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return [] }
        struct R: Decodable { let ok: Bool?; let movies: [OfflineMovie]? }
        return (try? JSONDecoder().decode(R.self, from: data))?.movies ?? []
    }
    func setKeep(_ hash: String, title: String, year: String, remove: Bool, name: String = "") async -> Bool {
        var req = URLRequest(url: base.appendingPathComponent("/api/offline/keep"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Values must be a single JSON type — Bool can't mix with Strings.
        req.httpBody = try? JSONEncoder().encode([
            "infoHash": hash, "title": title, "year": year, "name": name,
            "remove": remove ? "1" : "0",
        ])
        guard let (_, res) = try? await URLSession.shared.data(for: req) else { return false }
        return (res as? HTTPURLResponse)?.statusCode == 200
    }

    private func get(_ path: String) async throws -> Data {
        var url = base.appendingPathComponent(path)
        var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        c.percentEncodedPath = c.path // keep ':' in series ids
        url = c.url!
        let (data, res) = try await URLSession.shared.data(from: url)
        guard (res as? HTTPURLResponse)?.statusCode == 200 else { throw APIError.http((res as? HTTPURLResponse)?.statusCode ?? 0) }
        return data
    }

    enum APIError: Error, LocalizedError {
        case http(Int)
        case server(String)
        var errorDescription: String? {
            switch self {
            case .http(let code): return "Server returned HTTP \(code)"
            case .server(let msg): return msg
            }
        }
    }

    struct Episode: Identifiable, Decodable, Hashable {
        let id: String
        let name: String?
        let season: Int?
        let episode: Int?
        let overview: String?
        let thumbnail: String?
        var title: String { name ?? "Episode \(episode ?? 0)" }
        var thumbURL: URL? { thumbnail.flatMap { URL(string: $0) } }
    }

    /// Cinemeta meta response for the episode list.
    private struct CinemetaMetaResponse: Decodable { let meta: CinemetaMeta? }
    private struct CinemetaMeta: Decodable { let videos: [API.Episode]? }

    /// Episode list for a series from Cinemeta (videos[] with name/season/episode).
    func episodes(id: String) async throws -> [Episode] {
        let u = URL(string: "https://v3-cinemeta.strem.io/meta/series/\(id).json")!
        let (data, res) = try await URLSession.shared.data(from: u)
        guard (res as? HTTPURLResponse)?.statusCode == 200 else { throw APIError.http((res as? HTTPURLResponse)?.statusCode ?? 0) }
        let videos = (try? JSONDecoder().decode(CinemetaMetaResponse.self, from: data))?.meta?.videos ?? []
        // Drop specials (season 0) and sort by season/episode.
        return videos.filter { ($0.season ?? 0) > 0 }
            .sorted { (a, b) in
                let sa = a.season ?? 0, sb = b.season ?? 0
                if sa != sb { return sa < sb }
                return (a.episode ?? 0) < (b.episode ?? 0)
            }
    }

    /// Catalog rows — Cinemeta's Popular rows (the Pi's own library catalog is
    /// empty when you stream everything, so use real titles for discovery).
    func catalog(type: String) async throws -> [Meta] {
        let u = URL(string: "https://v3-cinemeta.strem.io/catalog/\(type)/top.json")!
        let (data, res) = try await URLSession.shared.data(from: u)
        guard (res as? HTTPURLResponse)?.statusCode == 200 else { throw APIError.http((res as? HTTPURLResponse)?.statusCode ?? 0) }
        return (try? JSONDecoder().decode(CatalogResponse.self, from: data))?.metas ?? []
    }
    private struct CatalogResponse: Decodable { let metas: [Meta] }

    /// Short muted preview clip for a catalog title, matched against your VOD provider.
    func previewURL(type: String, title: String, year: String? = nil) async -> URL? {
        guard var comps = URLComponents(url: base.appendingPathComponent("/api/preview"), resolvingAgainstBaseURL: false) else { return nil }
        var q = [URLQueryItem(name: "type", value: type), URLQueryItem(name: "title", value: title)]
        if let year = year, !year.isEmpty { q.append(URLQueryItem(name: "year", value: year)) }
        comps.queryItems = q
        guard let url = comps.url,
              let (data, res) = try? await URLSession.shared.data(from: url),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let j = try? JSONDecoder().decode(PreviewResponse.self, from: data),
              let s = j.url, let preview = URL(string: s) else { return nil }
        return preview
    }
    private struct PreviewResponse: Decodable { let url: String? }

    /// Meta for a title (our route proxies Cinemeta for tt ids).
    func meta(type: String, id: String) async throws -> Meta? {
        let d = try await get("/stremio/meta/\(type)/\(id).json")
        return (try? JSONDecoder().decode(MetaResponse.self, from: d))?.meta
    }
    private struct MetaResponse: Decodable { let meta: Meta? }

    /// Resolve an IMDb id to the best playable stream URL (already loaded into
    /// the primary engine by HomeStream). This is the one-tap "⚡ Auto" path.
    func resolve(type: String, id: String, season: Int?, episode: Int?) async throws -> Stream {
        var comps = URLComponents(url: base.appendingPathComponent("/api/torrent/resolve"), resolvingAgainstBaseURL: false)!
        var items = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "type", value: type)]
        if let s = season { items.append(URLQueryItem(name: "s", value: String(s))) }
        if let e = episode { items.append(URLQueryItem(name: "e", value: String(e))) }
        comps.queryItems = items
        // Resolver can wait 90s across engines — don't cut it off at 60s.
        var req = URLRequest(url: comps.url!)
        req.timeoutInterval = 180
        let (data, res) = try await URLSession.shared.data(for: req)
        struct R: Decodable { let ok: Bool; let streamUrl: String?; let title: String?; let error: String? }
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        if code != 200 {
            let msg = (try? JSONDecoder().decode(R.self, from: data))?.error
            throw APIError.server(msg ?? "Server returned HTTP \(code)")
        }
        let r = try JSONDecoder().decode(R.self, from: data)
        guard r.ok, let u = r.streamUrl else { throw APIError.server(r.error ?? "No playable source found") }
        return Stream(title: r.title ?? "Auto", url: u, behaviorHints: nil)
    }

    struct SystemStats: Decodable {
        let cpu: Int
        let ramUsedGB: Double
        let ramTotalGB: Double
        let diskFreeGB: Int
        let uptimeHours: Int
        let ip: String?
    }
    func systemStats() async -> SystemStats? {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/system/stats")),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(SystemStats.self, from: data)
    }

    /// Jarvis — natural language command to the Pi's AI agent.
    /// Returns the reply, tool steps, any stream URL from play_movie so the
    /// iPhone can open the player directly ("Jarvis, play X" plays here),
    /// plus phone screenshots and approval tokens for gated phone actions.
    func jarvis(_ command: String, language: String = "both", approve: String? = nil) async -> (reply: String, steps: [String], streamURL: String?, streamTitle: String?, engine: String?, screenshot: String?, needsApproval: Bool?, approvalToken: String?, error: String?) {
        var req = URLRequest(url: base.appendingPathComponent("/api/jarvis"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: String] = ["command": command, "language": language]
        if let approve { payload["approve"] = approve }
        req.httpBody = try? JSONEncoder().encode(payload)
        // Movie commands can take 90s (torrent resolver + engine fallbacks).
        // URLSession's 60s default made those look like "couldn't reach".
        req.timeoutInterval = 180
        let data: Data
        let code: Int
        do {
            let (d, res) = try await URLSession.shared.data(for: req)
            data = d; code = (res as? HTTPURLResponse)?.statusCode ?? 0
        } catch {
            return ("", [], nil, nil, nil, nil, nil, nil, "Missy request failed: \(error.localizedDescription)")
        }
        struct R: Decodable {
            let reply: String?
            let steps: [S]?
            let error: String?
            let toolCalls: [T]?
            let screenshot: String?
            let needsApproval: Bool?
            let token: String?
            struct S: Decodable { let name: String?; let ok: Bool?; let detail: String? }
            struct T: Decodable { let name: String?; let result: Res? }
            struct Res: Decodable { let ok: Bool?; let streamUrl: String?; let title: String?; let name: String?; let engine: String? }
        }
        let r = (try? JSONDecoder().decode(R.self, from: data))
        if code != 200 { return ("", [], nil, nil, nil, nil, r?.needsApproval, r?.token, r?.error ?? "HTTP \(code)") }
        let lines = (r?.steps ?? []).map { s in "\(s.ok == true ? "✅" : "⚠️") \(s.name ?? "")\(s.detail.map { " — \($0)" } ?? "")" }
        // Prefer a resolved movie/episode over a live channel. Missy can append
        // a corrected play_movie AFTER a mis-routed play_channel (season/episode
        // requests) — picking .first opened the 24/7 channel instead of the show.
        let calls = r?.toolCalls ?? []
        let isPlayable = { (name: String?, url: String?) -> Bool in
            (name == "play_movie" || name == "play_channel" || name == "play_team" || name == "mystery_roulette") &&
            (url ?? "").isEmpty == false
        }
        // Prefer a movie/episode result over an earlier live-channel result.
        let played = calls.first { t in t.name == "play_movie" && isPlayable(t.name, t.result?.streamUrl) } ??
            calls.first { t in isPlayable(t.name, t.result?.streamUrl) && t.result?.ok == true }
        let title = played?.result?.title ?? played?.result?.name
        // If Jarvis launched this on the Fire TV, don't ALSO start it on the
        // iPhone — double audio and a bogus "Playing on this iPhone" step.
        let onFireTV = (r?.toolCalls ?? []).contains { t in
            t.name == "firetv_play" && t.result?.ok == true
        }
        return (r?.reply ?? "Done.", lines, onFireTV ? nil : played?.result?.streamUrl, title,
                played?.result?.engine, r?.screenshot, r?.needsApproval, r?.token, nil)
    }

    struct Programme: Decodable, Hashable {
        let s: Double?
        let e: Double?
        let t: String?
        let i: String?
        var name: String { t ?? "Untitled" }
        var desc: String { i ?? "" }
    }
    struct Epg: Decodable {
        let now: Programme?
        let next: [Programme]?
    }
    func epg(channelURL: String?) async -> Epg? {
        var comps = URLComponents(url: base.appendingPathComponent("/api/tv/epg"), resolvingAgainstBaseURL: false)!
        comps.queryItems = channelURL.map { [URLQueryItem(name: "u", value: $0)] }
        guard let u = comps.url,
              let (data, res) = try? await URLSession.shared.data(from: u),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(Epg.self, from: data)
    }

    // MARK: - Live TV Radar (reads the EXISTING /api/tv/guide EPG data)

    struct GuideProgram: Decodable, Hashable {
        let s: Double?
        let e: Double?
        let t: String?
        let i: String?
        let g: String?
        var name: String { t ?? "Untitled" }
        var desc: String { i ?? "" }
        var genre: String { g ?? "" }
    }
    struct GuideChannel: Identifiable, Decodable {
        let name: String
        let logo: String?
        let group: String?
        let url: String?
        let now: GuideProgram?
        let next: [GuideProgram]?
        var id: String { url ?? name }
    }
    struct Guide: Decodable {
        let fetchedAt: String?
        let total: Int?
        let channels: [GuideChannel]?
    }
    struct GuidePick: Identifiable {
        let channel: GuideChannel
        let program: GuideProgram
        var id: String { (channel.url ?? channel.name) + "|" + (program.t ?? "") }
    }

    /// Fetch the existing full TV guide across all channels. No new backend.
    func guide() async -> Guide? {
        guard let u = URL(string: "\(base)/api/tv/guide") else { return nil }
        guard let (data, res) = try? await URLSession.shared.data(from: u),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(Guide.self, from: data)
    }

    /// Full ranked source list for manual pick.
    func streams(type: String, id: String) async throws -> [Stream] {
        let d = try await get("/stremio/stream/\(type)/\(id).json")
        return (try? JSONDecoder().decode(StreamsResponse.self, from: d))?.streams ?? []
    }
    private struct StreamsResponse: Decodable { let streams: [Stream] }
}

// MARK: - Missy's Live TV Radar helpers (pure, EPG-derived — no invented data)

extension API.Guide {
    /// Channels with a programme genuinely airing right now (real s/e times).
    var liveNow: [API.GuideChannel] {
        let t = Date().timeIntervalSince1970 * 1000
        return (channels ?? []).filter { ch in
            guard let p = ch.now, let s = p.s, let e = p.e,
                  !(p.t ?? "").isEmpty else { return false }
            return s <= t && e > t
        }
    }

    /// Three real programmes currently airing, spread across different
    /// categories where possible. Sorted by soonest-to-end (most urgent).
    func picks(limit: Int = 3) -> [API.GuidePick] {
        let t = Date().timeIntervalSince1970 * 1000
        let live = liveNow.sorted { ($0.now?.e ?? 0) < ($1.now?.e ?? 0) }
        var seenTitles = Set<String>()
        var usedGroups = Set<String>()
        var result: [API.GuidePick] = []
        // Pass 0: one pick per distinct category. Pass 1: fill remaining.
        for pass in 0...1 {
            for ch in live {
                guard let p = ch.now, let title = p.t else { continue }
                let group = (ch.group ?? "").lowercased()
                if pass == 0 && usedGroups.contains(group) { continue }
                if seenTitles.contains(title.lowercased()) { continue }
                seenTitles.insert(title.lowercased())
                usedGroups.insert(group)
                result.append(API.GuidePick(channel: ch, program: p))
                if result.count >= limit { return result }
            }
        }
        return result
    }
}
