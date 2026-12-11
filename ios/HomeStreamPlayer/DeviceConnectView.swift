import SwiftUI

/// Scan the Pi's LAN for ADB devices and connect one to Missy with a tap.
struct DeviceConnectView: View {
    @EnvironmentObject var settings: Settings
    @State private var devices: [String] = []
    @State private var scanning = false
    @State private var message = ""
    @State private var connecting: String?
    @State private var deviceName = ""

    var body: some View {
        List {
            Section("Name this device") {
                TextField("living room or bedroom", text: $deviceName)
                    .autocapitalization(.none).disableAutocorrection(true)
            }
            Section {
                Button { Task { await scan() } } label: {
                    if scanning { ProgressView() } else { Label("Scan for Fire TV", systemImage: "magnifyingglass") }
                }.disabled(scanning)
                if scanning { Text("Checking the Pi's LAN for ADB devices…").font(.caption).foregroundStyle(.secondary) }
            }
            if !devices.isEmpty {
                Section("Found devices") {
                    ForEach(devices, id: \.self) { host in
                        Button {
                            Task { await connect(host) }
                        } label: {
                            HStack {
                                Image(systemName: "tv.and.hifispeaker.fill").foregroundStyle(.orange)
                                VStack(alignment: .leading) {
                                    Text(host).font(.subheadline)
                                    Text("ADB device").font(.caption2).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if connecting == host { ProgressView() }
                            }
                        }.disabled(connecting != nil)
                    }
                }
            }
            if !message.isEmpty {
                Section { Text(message).font(.caption) }
            }
            Section {
                Text("Make sure ADB debugging is ON on the Fire TV (Settings → My Fire TV → Developer Options). It must be on the same network as the Pi.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Connect Fire TV")
        .task { await scan() }
    }

    func scan() async {
        scanning = true; message = ""; devices = []
        let found = await API(base: settings.base).scanDevices()
        devices = found
        scanning = false
        if found.isEmpty { message = "No devices found — is ADB debugging on and the Fire TV on this network?" }
    }

    func connect(_ host: String) async {
        connecting = host; message = ""
        let r = await API(base: settings.base).connectDevice(host, name: deviceName)
        connecting = nil
        message = r.ok ? "✅ Connected — Missy can now control this Fire TV." : "❌ \(r.error)"
    }
}
