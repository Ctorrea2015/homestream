import SwiftUI
import UIKit

/// Netflix-style profiles shared with the HomeStream server (/api/profiles).
/// Each profile has its own avatar photo/emoji, server URL, Missy language,
/// server-synced watch progress, and local favorites cache.
struct Profile: Codable, Identifiable, Hashable {
    let id: String
    var name: String
    var emoji: String
    var tint: Int
    var serverURL: String
    var speechLanguage: String
    var photoData: Data?
    /// Matching id in .data/profiles.json on the HomeStream server.
    var serverID: String? = nil

    var photo: UIImage? { photoData.flatMap { UIImage(data: $0) } }
}

/// Downscale a picked photo to a small JPEG so UserDefaults stays tiny.
func profilePhotoData(from image: UIImage) -> Data? {
    let maxSide: CGFloat = 240
    let scale = min(1, maxSide / max(image.size.width, image.size.height))
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    let rendered = UIGraphicsImageRenderer(size: size).image { _ in
        image.draw(in: CGRect(origin: .zero, size: size))
    }
    return rendered.jpegData(compressionQuality: 0.7)
}

func profileDataURL(_ data: Data?) -> String? {
    guard let data else { return nil }
    return "data:image/jpeg;base64," + data.base64EncodedString()
}

func profilePhoto(from avatar: String) -> Data? {
    let prefixes = ["data:image/jpeg;base64,", "data:image/png;base64,", "data:image/webp;base64,", "data:image/jpg;base64,"]
    for p in prefixes where avatar.hasPrefix(p) {
        return Data(base64Encoded: String(avatar.dropFirst(p.count)))
    }
    return nil
}

/// Server avatars are either a photo data URL or one of the preset emojis.
func isPresetEmoji(_ s: String) -> Bool {
    let presets = ["🦁", "🐼", "👑", "🦊", "🐯", "🐨", "🦄", "🐙", "🤖", "👾", "🎬", "⭐"]
    return presets.contains(s)
}

final class ProfilesStore: ObservableObject {
    static let shared = ProfilesStore()

    @Published var profiles: [Profile]
    @Published var activeID: String

    private let profilesKey = "hs_profiles"
    private let activeKey = "hs_active_profile"

    init() {
        let d = UserDefaults.standard
        if let data = d.data(forKey: profilesKey),
           let saved = try? JSONDecoder().decode([Profile].self, from: data), !saved.isEmpty {
            profiles = saved
            activeID = d.string(forKey: activeKey) ?? saved[0].id
        } else {
            // Migrate the existing single-user settings into the first profile.
            let p = Profile(
                id: UUID().uuidString, name: "Me", emoji: "😎", tint: 0,
                serverURL: d.string(forKey: "serverURL") ?? "http://100.93.204.117:3000",
                speechLanguage: d.string(forKey: "speechLanguage") ?? "both"
            )
            profiles = [p]
            activeID = p.id
            persist()
        }
    }

    var active: Profile { profiles.first { $0.id == activeID } ?? profiles[0] }
    var activeServerID: String? { active.serverID }

    func select(_ id: String) {
        guard profiles.contains(where: { $0.id == id }) else { return }
        activeID = id
        UserDefaults.standard.set(id, forKey: activeKey)
        let s = Settings.shared
        if s.serverURL != active.serverURL { s.serverURL = active.serverURL }
        if s.speechLanguage != active.speechLanguage { s.speechLanguage = active.speechLanguage }
        objectWillChange.send()
        NotificationCenter.default.post(name: .profilesDidChange, object: nil)
    }

    func updateActive(_ mutate: (inout Profile) -> Void) {
        update(activeID, mutate: mutate)
    }

    func update(_ id: String, mutate: (inout Profile) -> Void) {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else { return }
        mutate(&profiles[idx])
        persist()
        objectWillChange.send()
    }

    func add(name: String, emoji: String, tint: Int) {
        let p = Profile(
            id: UUID().uuidString,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Profile \(profiles.count + 1)" : name,
            emoji: emoji, tint: tint,
            serverURL: active.serverURL,
            speechLanguage: active.speechLanguage
        )
        profiles.append(p)
        persist()
        select(p.id)
    }

    func remove(_ id: String) {
        guard profiles.count > 1 else { return }
        profiles.removeAll { $0.id == id }
        if activeID == id {
            activeID = profiles[0].id
            UserDefaults.standard.set(activeID, forKey: activeKey)
            select(activeID)
        }
        persist()
        objectWillChange.send()
    }

    /// Per-profile UserDefaults key for local favorites / resume cache.
    func key(_ base: String) -> String { "hs_prof_\(activeID)_\(base)" }

    /// Pull the shared profile list from the server and link local profiles to it.
    /// Existing local profiles are matched by serverID first, then by name so an
    /// iPhone that already had profiles keeps its photo, server URL & language.
    @MainActor
    func syncFromServer(base: URL) async {
        let remote = await API(base: base).serverProfiles()
        guard !remote.isEmpty else { return }
        var merged: [Profile] = []
        for (i, sp) in remote.enumerated() {
            if let idx = profiles.firstIndex(where: { $0.serverID == sp.id }) {
                var p = profiles[idx]
                p.name = sp.name
                if let photo = profilePhoto(from: sp.avatar) {
                    p.photoData = photo
                } else if isPresetEmoji(sp.avatar) {
                    p.emoji = sp.avatar
                    p.photoData = nil
                }
                p.tint = i % ProfilePalette.hex.count
                merged.append(p)
            } else if let idx = profiles.firstIndex(where: { $0.serverID == nil && $0.name.lowercased() == sp.name.lowercased() }) {
                var p = profiles[idx]
                p.serverID = sp.id
                p.name = sp.name
                merged.append(p)
            } else {
                let p = Profile(
                    id: UUID().uuidString, name: sp.name,
                    emoji: isPresetEmoji(sp.avatar) ? sp.avatar : "🦁",
                    tint: i % ProfilePalette.hex.count,
                    serverURL: active.serverURL,
                    speechLanguage: active.speechLanguage,
                    photoData: profilePhoto(from: sp.avatar),
                    serverID: sp.id
                )
                merged.append(p)
            }
        }
        profiles = merged
        if !profiles.contains(where: { $0.id == activeID }) { activeID = profiles[0].id }
        persist()
        objectWillChange.send()
    }

    /// Create a profile on the server and mirror it locally.
    @MainActor
    func createServerProfile(name: String, emoji: String, tint: Int, photoData: Data?, base: URL) async throws {
        let body: [String: Any] = [
            "name": name,
            "avatar": profileDataURL(photoData) ?? emoji,
            "color": ProfilePalette.hex[tint % ProfilePalette.hex.count],
        ]
        let sp = try await API(base: base).saveServerProfile(body)
        let acceptedEmoji = sp.avatar.hasPrefix("data:image/") ? emoji : sp.avatar
        let p = Profile(
            id: UUID().uuidString, name: sp.name,
            emoji: acceptedEmoji, tint: tint,
            serverURL: active.serverURL,
            speechLanguage: active.speechLanguage,
            photoData: photoData,
            serverID: sp.id
        )
        profiles.append(p)
        persist()
        select(p.id)
    }

    /// Update a profile on the server and locally.
    @MainActor
    func updateServerProfile(_ localID: String, name: String, emoji: String, tint: Int,
                             photoData: Data?, base: URL) async throws {
        guard let idx = profiles.firstIndex(where: { $0.id == localID }) else { return }
        var body: [String: Any] = [
            "name": name,
            "avatar": profileDataURL(photoData) ?? emoji,
            "color": ProfilePalette.hex[tint % ProfilePalette.hex.count],
        ]
        if let sid = profiles[idx].serverID { body["id"] = sid }
        let sp = try await API(base: base).saveServerProfile(body)
        profiles[idx].name = sp.name
        profiles[idx].emoji = sp.avatar.hasPrefix("data:image/") ? emoji : sp.avatar
        profiles[idx].tint = tint
        profiles[idx].photoData = photoData
        profiles[idx].serverID = sp.id
        persist()
        objectWillChange.send()
    }

    /// Delete on the server (if linked) and locally.
    @MainActor
    func removeServerProfile(_ localID: String, base: URL) async {
        guard profiles.count > 1,
              let idx = profiles.firstIndex(where: { $0.id == localID }) else { return }
        if let sid = profiles[idx].serverID {
            _ = await API(base: base).deleteServerProfile(sid)
        }
        profiles.remove(at: idx)
        if activeID == localID { activeID = profiles[0].id }
        persist()
        select(activeID)
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(profiles) {
            UserDefaults.standard.set(data, forKey: profilesKey)
        }
        UserDefaults.standard.set(activeID, forKey: activeKey)
    }
}

extension Notification.Name {
    static let profilesDidChange = Notification.Name("profilesDidChange")
}

enum ProfilePalette {
    /// Matches AVATAR_PRESETS colors on the server so iPhone & web tiles look the same.
    static let hex: [String] = [
        "#c77d1a", "#3b7ea1", "#8e44ad", "#d35400", "#d48806", "#4b7b8c",
        "#b35c9b", "#7c4d8d", "#3d6b99", "#4c9a6a", "#b03a48", "#697586",
    ]
    static let colors: [Color] = [
        Color(red: 1.0, green: 0.55, blue: 0.15),
        Color(red: 0.0, green: 0.85, blue: 0.95),
        Color(red: 1.0, green: 0.35, blue: 0.62),
        Color(red: 0.65, green: 0.45, blue: 1.0),
        Color(red: 0.30, green: 0.85, blue: 0.45),
        Color(red: 1.0, green: 0.82, blue: 0.25),
    ]
}
