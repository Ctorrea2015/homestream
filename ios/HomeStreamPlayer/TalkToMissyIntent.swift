import AppIntents
import Foundation

/// Lets iOS Accessibility → AssistiveTouch (Single-Tap) launch Missy and
/// immediately open the mic — same pattern MuseDive uses for "Talk to Muse".
struct TalkToMissyIntent: AppIntent {
    static var title: LocalizedStringResource = "Talk to Missy"
    static var description = IntentDescription("Open HomeStream's Missy HUD and start listening for a voice command.")
    static var openAppWhenRun: Bool = true

    func perform() async throws -> some IntentResult {
        UserDefaults.standard.set(true, forKey: "autoListenMissy")
        NotificationCenter.default.post(name: .talkToMissy, object: nil)
        return .result()
    }
}

struct MissyShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: TalkToMissyIntent(),
            phrases: ["Talk to \(.applicationName)", "Ask \(.applicationName)"],
            shortTitle: "Talk to Missy",
            systemImageName: "mic.fill"
        )
    }
}

extension Notification.Name {
    static let talkToMissy = Notification.Name("talkToMissy")
}
