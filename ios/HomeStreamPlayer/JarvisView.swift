import SwiftUI

/// Jarvis — talk to your HomeStream AI agent on the Pi.
struct JarvisView: View {
    @EnvironmentObject var settings: Settings
    @State private var command = ""
    @State private var reply = ""
    @State private var steps: [String] = []
    @State private var error = ""
    @State private var busy = false

    private let suggestions = [
        "Jarvis, play Fear Factor",
        "Jarvis, turn on the projector",
        "Jarvis, play Titanic on the TV",
        "Jarvis, turn off the projector",
    ]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    // Hero
                    VStack(spacing: 8) {
                        ZStack {
                            Circle().fill(Color.red.opacity(0.15)).frame(width: 90, height: 90)
                            Image(systemName: "sparkles").font(.system(size: 40)).foregroundStyle(.red)
                        }
                        Text("Jarvis").font(.title).bold()
                        Text("Your HomeStream AI assistant").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .padding(.top, 20)

                    // Command input
                    VStack(spacing: 10) {
                        TextField("Ask Jarvis…", text: $command)
                            .textFieldStyle(.roundedBorder)
                            .submitLabel(.go)
                            .onSubmit { Task { await ask() } }
                        Button {
                            Task { await ask() }
                        } label: {
                            if busy { ProgressView().tint(.white).frame(maxWidth: .infinity) }
                            else { Label("Ask Jarvis", systemImage: "paperplane.fill").frame(maxWidth: .infinity) }
                        }
                        .buttonStyle(.borderedProminent).tint(.red).disabled(busy || command.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    .padding(.horizontal)

                    // Suggestions
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Try saying").font(.headline)
                        ForEach(suggestions, id: \.self) { s in
                            Button { command = s } label: {
                                Text(s).font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(.horizontal)

                    // Response
                    if !reply.isEmpty || !error.isEmpty || !steps.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            if !error.isEmpty {
                                Text(error).foregroundStyle(.red).font(.subheadline)
                            }
                            if !reply.isEmpty {
                                Text(reply).font(.body)
                            }
                            ForEach(steps, id: \.self) { line in
                                Text(line).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
                        .padding(.horizontal)
                    }
                }
            }
            .navigationTitle("Jarvis")
        }
    }

    func ask() async {
        busy = true
        error = ""
        reply = ""
        steps = []
        let result = await API(base: settings.base).jarvis(command)
        reply = result.reply
        steps = result.steps
        error = result.error ?? ""
        busy = false
    }
}
