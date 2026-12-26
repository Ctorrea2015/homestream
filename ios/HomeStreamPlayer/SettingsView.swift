import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var settings: Settings
    @ObservedObject private var profiles = ProfilesStore.shared
    @State private var draft = ""
    @State private var status = ""
    @State private var showProfiles = false
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        Group {
                            if let photo = profiles.active.photo {
                                Image(uiImage: photo).resizable().scaledToFill()
                            } else {
                                Text(profiles.active.emoji).font(.system(size: 28))
                            }
                        }
                        .frame(width: 48, height: 48).clipShape(Circle())
                        .overlay(Circle().stroke(Color.orange, lineWidth: 2))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(profiles.active.name).font(.subheadline.bold())
                            Text("\(profiles.profiles.count) profile\(profiles.profiles.count == 1 ? "" : "s") · separate history")
                                .font(.caption2).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Switch") { showProfiles = true }
                            .font(.caption.bold()).foregroundStyle(.orange)
                    }
                }
                Section("HomeStream server") {
                    TextField("http://100.93.204.117:3000", text: $draft)
                        .autocapitalization(.none).disableAutocorrection(true)
                        .keyboardType(.URL)
                    Button("Test & Save") { Task { await test() } }
                    Button("🔍 Auto-detect Pi (no IP needed)") { Task { await discover() } }
                    if !status.isEmpty { Text(status).font(.caption) }
                }
                Section("Missy language") {
                    Picker("Understand", selection: $settings.speechLanguage) {
                        Text("English & Spanish").tag("both")
                        Text("English only").tag("en-US")
                        Text("Spanish only").tag("es-ES")
                    }
                    Text("Missy replies in English either way.").font(.caption).foregroundStyle(.secondary)
                }
                Section("Devices") {
                    NavigationLink("Connect Fire TV") { DeviceConnectView() }
                }
                Section("Hands-free trigger") {
                    Text("1) Open the Shortcuts app, tap +, search \"Talk to Missy\" (under HomeStream) — or create a shortcut with the URL homestream://listen — and save it as \"Talk to Missy\". 2) iPhone Settings → Accessibility → Touch → AssistiveTouch → Customize Single-Tap → Shortcut → \"Talk to Missy\". Tapping the floating button opens Missy and starts listening from any app.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Section("About") {
                    Text("Plays torrent streams directly from your server with native MKV/HEVC decode — no server-side conversion. Point it at the LAN or Tailscale address; both work.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Settings")
            .sheet(isPresented: $showProfiles) { ProfileSwitcherView() }
            .onAppear { draft = settings.serverURL }
        }
    }
    func test() async {
        settings.serverURL = draft
        do {
            let d = try await API(base: settings.base).getHealth()
            status = d ? "✅ Connected" : "❌ No response"
        } catch { status = "❌ \(error.localizedDescription)" }
    }
    func discover() async {
        status = "Scanning for HomeStream Pi…"
        if let base = await API.discoverServer() {
            settings.serverURL = base
            draft = base
            status = "✅ Found Pi at \(base)"
        } else {
            status = "❌ No Pi found on this network"
        }
    }
}

extension API {
    func getHealth() async throws -> Bool {
        let (_, res) = try await URLSession.shared.data(from: base.appendingPathComponent("/api/rqbit/health"))
        return (res as? HTTPURLResponse)?.statusCode == 200
    }
}
