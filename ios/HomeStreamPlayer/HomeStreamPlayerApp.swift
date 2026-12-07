import SwiftUI

@main
struct HomeStreamPlayerApp: App {
    @StateObject private var settings = Settings.shared
    @StateObject private var presenter = PlayerPresenter()
    var body: some Scene {
        WindowGroup { RootView().environmentObject(settings).environmentObject(presenter) }
    }
}
