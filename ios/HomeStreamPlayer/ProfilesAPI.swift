import Foundation

/// Server-side profiles & progress — the same data the web Home screen and TV app use.
/// One set of profiles across iPhone, browser and TV; watch history follows each profile.
extension API {
    struct ServerProfile: Codable, Identifiable {
        let id: String
        let name: String
        let avatar: String
        let color: String?
        enum CodingKeys: String, CodingKey {
            case id, name, avatar, color
        }
    }
    struct ServerProfileList: Codable {
        let profiles: [ServerProfile]?
        let defaultProfileId: String?
    }
    struct ProgressItem: Codable {
        let id: String
        let title: String?
        let poster: String?
        let position: Double
        let duration: Double
        let updatedAt: String?
    }
    struct ProgressList: Codable {
        let items: [ProgressItem]?
        let item: ProgressItem?
    }

    func serverProfiles() async -> [ServerProfile] {
        guard let (data, res) = try? await URLSession.shared.data(from: base.appendingPathComponent("/api/profiles")),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let j = try? JSONDecoder().decode(ServerProfileList.self, from: data) else { return [] }
        return j.profiles ?? []
    }

    /// POST (no id) or PUT (with id) /api/profiles. Returns the saved server profile.
    func saveServerProfile(_ body: [String: Any]) async throws -> ServerProfile {
        var req = URLRequest(url: base.appendingPathComponent("/api/profiles"))
        req.httpMethod = body["id"] == nil ? "POST" : "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, res) = try await URLSession.shared.data(for: req)
        let code = (res as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else {
            let raw = String(data: data, encoding: .utf8) ?? ""
            let msg: String
            if code == 404 || raw.localizedCaseInsensitiveContains("<!doctype html") || raw.localizedCaseInsensitiveContains("<html") {
                msg = "HTTP 404 — this HomeStream server is an older build. Pull the latest code on the Pi and restart it."
            } else if let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let err = j["error"] as? String {
                msg = err
            } else {
                msg = "HTTP \(code): \(String(raw.prefix(160)))"
            }
            throw NSError(domain: "Profiles", code: 1, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        struct R: Codable { let profile: ServerProfile? }
        guard let p = (try? JSONDecoder().decode(R.self, from: data))?.profile else {
            throw NSError(domain: "Profiles", code: 2, userInfo: [NSLocalizedDescriptionKey: "No profile in response"])
        }
        return p
    }

    func deleteServerProfile(_ id: String) async -> Bool {
        var req = URLRequest(url: base.appendingPathComponent("/api/profiles"))
        req.httpMethod = "DELETE"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id])
        guard let (_, res) = try? await URLSession.shared.data(for: req) else { return false }
        return (res as? HTTPURLResponse)?.statusCode == 200
    }

    func progress(id: String, title: String? = nil, profile: String? = nil) async -> ProgressItem? {
        guard var comps = URLComponents(url: base.appendingPathComponent("/api/progress"), resolvingAgainstBaseURL: false) else { return nil }
        var items = [URLQueryItem(name: "id", value: id)]
        if let title = title, !title.isEmpty { items.append(URLQueryItem(name: "title", value: title)) }
        if let profile = profile, !profile.isEmpty { items.append(URLQueryItem(name: "profile", value: profile)) }
        comps.queryItems = items
        guard let url = comps.url,
              let (data, res) = try? await URLSession.shared.data(from: url),
              (res as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return (try? JSONDecoder().decode(ProgressList.self, from: data))?.item
    }

    func saveProgress(id: String, title: String, poster: String?,
                      position: Double, duration: Double, profile: String?) async {
        var body: [String: Any] = [
            "id": id, "title": title, "position": position, "duration": duration,
        ]
        if let poster = poster, !poster.isEmpty { body["poster"] = poster }
        if let profile = profile, !profile.isEmpty { body["profile"] = profile }
        guard let json = try? JSONSerialization.data(withJSONObject: body) else { return }
        var req = URLRequest(url: base.appendingPathComponent("/api/progress"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = json
        _ = try? await URLSession.shared.data(for: req)
    }

    func deleteProgress(id: String, profile: String?) async {
        var body: [String: Any] = ["id": id]
        if let profile = profile, !profile.isEmpty { body["profile"] = profile }
        guard let json = try? JSONSerialization.data(withJSONObject: body) else { return }
        var req = URLRequest(url: base.appendingPathComponent("/api/progress"))
        req.httpMethod = "DELETE"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = json
        _ = try? await URLSession.shared.data(for: req)
    }
}
