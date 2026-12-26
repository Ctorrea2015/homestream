import SwiftUI

@main
struct HomeStreamPlayerApp: App {
    @StateObject private var settings = Settings.shared
    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(settings)
                .onOpenURL { url in
                    // homestream://listen — used by a Shortcuts/AssistiveTouch shortcut
                    if url.host?.lowercased() == "listen" {
                        UserDefaults.standard.set(true, forKey: "autoListenMissy")
                        NotificationCenter.default.post(name: .talkToMissy, object: nil)
                    }
                }
        }
    }
}
