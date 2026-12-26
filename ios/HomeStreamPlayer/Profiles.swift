import SwiftUI
import UIKit

/// Netflix-style profiles: each person gets their own server URL, Missy
/// language, custom photo (or emoji), and separated watch progress / favorites.
struct Profile: Codable, Identifiable, Hashable {
    let id: String
    var name: String
    var emoji: String
    var tint: Int
    var serverURL: String
    var speechLanguage: String
    var photoData: Data?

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
    }

    /// Per-profile UserDefaults key for watch progress / favorites.
    func key(_ base: String) -> String { "hs_prof_\(activeID)_\(base)" }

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
    static let colors: [Color] = [
        Color(red: 1.0, green: 0.55, blue: 0.15),   // amber
        Color(red: 0.0, green: 0.85, blue: 0.95),   // cyan
        Color(red: 1.0, green: 0.35, blue: 0.62),   // pink
        Color(red: 0.65, green: 0.45, blue: 1.0),   // purple
        Color(red: 0.30, green: 0.85, blue: 0.45),  // green
        Color(red: 1.0, green: 0.82, blue: 0.25),   // yellow
    ]
}
