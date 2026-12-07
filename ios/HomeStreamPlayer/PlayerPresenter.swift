import SwiftUI

/// A play request handed from Missy's HUD to the root view. The root view
/// dismisses the Jarvis sheet FIRST, then presents the player — presenting a
/// second sheet/cover from inside an open sheet is silently dropped by iOS.
final class PlayerPresenter: ObservableObject {
    struct Request: Identifiable {
        let id = UUID()
        let stream: API.Stream
        let live: Bool
    }

    @Published var request: Request?

    func play(_ stream: API.Stream, live: Bool) {
        request = Request(stream: stream, live: live)
    }
}
