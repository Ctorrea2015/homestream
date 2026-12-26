import Foundation
import Combine

/// Server settings — LAN address and Tailscale both work. Auto-detected, overridable.
final class Settings: ObservableObject {
    static let shared = Settings()
    @Published var serverURL: String {
        didSet {
            UserDefaults.standard.set(serverURL, forKey: "serverURL")
            ProfilesStore.shared.updateActive { $0.serverURL = serverURL }
        }
    }
    /// Language Missy listens for. Replies are always spoken in English.
    @Published var speechLanguage: String {
        didSet {
            UserDefaults.standard.set(speechLanguage, forKey: "speechLanguage")
            ProfilesStore.shared.updateActive { $0.speechLanguage = speechLanguage }
        }
    }
    init() {
        self.serverURL = UserDefaults.standard.string(forKey: "serverURL")
            ?? "http://100.93.204.117:3000" // Tailscale default; change to LAN if preferred
        self.speechLanguage = UserDefaults.standard.string(forKey: "speechLanguage") ?? "both"
    }
    var base: URL { URL(string: serverURL.trimmingCharacters(in: .whitespacesAndNewlines))! }
}
