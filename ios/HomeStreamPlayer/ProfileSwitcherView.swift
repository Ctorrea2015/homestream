import SwiftUI
import PhotosUI

/// Netflix-style "Choose Your Profile" gate — shared with the web Home screen
/// via /api/profiles. Photos from the iPhone Photos library are supported.
struct ProfileSwitcherView: View {
    @EnvironmentObject var settings: Settings
    @ObservedObject var store = ProfilesStore.shared
    @Environment(\.dismiss) private var dismiss

    @State private var editMode = false
    @State private var editing: Profile? = nil     // nil = closed
    @State private var showCreate = false
    @State private var heroPoster: URL? = nil
    @State private var heroTitle = ""
    @State private var error = ""
    @State private var busy = false
    /// Optional callback used by the launch gate to return straight to Home.
    var onPick: (() -> Void)? = nil

    private let emojis = ["🦁", "🐼", "👑", "🦊", "🐯", "🐨", "🦄", "🐙", "🤖", "👾", "🎬", "⭐"]

    var body: some View {
        ZStack {
            Color(red: 0.08, green: 0.08, blue: 0.08).ignoresSafeArea()
            if let heroPoster {
                AsyncImage(url: heroPoster) { img in
                    img.resizable().scaledToFill()
                        .frame(height: UIScreen.main.bounds.height * 0.58)
                        .clipped()
                } placeholder: { Color.clear }
                .frame(height: UIScreen.main.bounds.height * 0.58)
                .frame(maxHeight: .infinity, alignment: .top)
                .ignoresSafeArea(edges: .top)
            }
            LinearGradient(colors: [.clear, Color(red: 0.08, green: 0.08, blue: 0.08).opacity(0.75),
                                    Color(red: 0.08, green: 0.08, blue: 0.08)],
                           startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()

            ScrollView {
                VStack(spacing: 12) {
                    Spacer().frame(height: UIScreen.main.bounds.height * 0.43)

                    Text("HOMESTREAM")
                        .font(.system(size: 22, weight: .black, design: .default))
                        .tracking(1.5)
                        .foregroundStyle(Color(red: 0.898, green: 0.035, blue: 0.078))
                    if !heroTitle.isEmpty {
                        Text("Now streaming · \(heroTitle)")
                            .font(.caption.bold())
                            .foregroundStyle(.white)
                    }
                    Text(editMode ? "Manage Profiles" : "Choose Your Profile")
                        .font(.system(size: 26, weight: .regular))
                        .foregroundStyle(Color.white.opacity(0.88))
                        .padding(.top, 4)

                    if !error.isEmpty {
                        Text(error).font(.caption).foregroundStyle(.red)
                    }

                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 20)],
                              spacing: 24) {
                        ForEach(store.profiles) { p in
                            Button {
                                if editMode { editing = p }
                                else {
                                    store.select(p.id)
                                    onPick?()
                                    dismiss()
                                }
                            } label: {
                                VStack(spacing: 8) {
                                    ZStack(alignment: .topTrailing) {
                                        avatarView(p, size: 96)
                                        if editMode {
                                            Image(systemName: "pencil.circle.fill")
                                                .font(.title3)
                                                .foregroundStyle(Color(red: 0.898, green: 0.035, blue: 0.078))
                                                .background(Circle().fill(Color(red: 0.08, green: 0.08, blue: 0.08)))
                                                .offset(x: 6, y: -6)
                                        }
                                    }
                                    Text(p.name)
                                        .font(.footnote)
                                        .foregroundStyle(Color.white.opacity(0.9))
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                        if editMode {
                            Button { showCreate = true } label: {
                                VStack(spacing: 8) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 17)
                                            .fill(Color(red: 0.55, green: 0.48, blue: 0.42))
                                            .frame(width: 96, height: 96)
                                        Image(systemName: "plus")
                                            .font(.system(size: 34, weight: .light))
                                            .foregroundStyle(.white)
                                    }
                                    Text("Add Profile").font(.footnote).foregroundStyle(.white.opacity(0.9))
                                }
                            }
                            .buttonStyle(.plain)
                        } else {
                            Button { editMode = true } label: {
                                VStack(spacing: 8) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 17)
                                            .fill(Color(red: 0.55, green: 0.48, blue: 0.42))
                                            .frame(width: 96, height: 96)
                                        Image(systemName: "pencil")
                                            .font(.system(size: 32, weight: .medium))
                                            .foregroundStyle(.white)
                                    }
                                    Text("Edit").font(.footnote.bold()).foregroundStyle(.white.opacity(0.9))
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .frame(maxWidth: 420)
                    .padding(.horizontal, 24)

                    if editMode {
                        Button("Done") { editMode = false }
                            .font(.subheadline.bold())
                            .padding(.horizontal, 28).padding(.vertical, 10)
                            .background(.white, in: RoundedRectangle(cornerRadius: 5))
                            .foregroundStyle(Color(red: 0.08, green: 0.08, blue: 0.08))
                            .padding(.top, 12)
                    }
                    Spacer().frame(height: 40)
                }
                .frame(maxWidth: .infinity)
            }
        }
        .task {
            await store.syncFromServer(base: settings.base)
            await loadHero()
        }
        .sheet(item: $editing) { p in
            ProfileEditor(profile: p, base: settings.base, onError: { error = $0 })
        }
        .sheet(isPresented: $showCreate) {
            ProfileEditor(profile: nil, base: settings.base, onError: { error = $0 })
        }
    }

    private func loadHero() async {
        struct VOD: Decodable { let movies: [Movie]?; struct Movie: Decodable { let poster: String?; let title: String? } }
        guard let (data, res) = try? await URLSession.shared.data(from: settings.base.appendingPathComponent("/api/vod")),
              (res as? HTTPURLResponse)?.statusCode == 200,
              let vod = try? JSONDecoder().decode(VOD.self, from: data),
              let m = (vod.movies ?? []).first(where: { $0.poster != nil }),
              let url = m.poster.flatMap({ URL(string: $0) }) else { return }
        heroPoster = url
        heroTitle = m.title ?? ""
    }

    @ViewBuilder
    private func avatarView(_ p: Profile, size: CGFloat) -> some View {
        ZStack {
            if let photo = p.photo {
                Image(uiImage: photo).resizable().scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: size * 0.18))
            } else {
                Text(p.emoji).font(.system(size: size * 0.52))
            }
        }
        .frame(width: size, height: size)
        .background(Color(hex: ProfilePalette.hex[p.tint % ProfilePalette.hex.count]).opacity(0.9))
        .clipShape(RoundedRectangle(cornerRadius: size * 0.18))
        .overlay(RoundedRectangle(cornerRadius: size * 0.18)
            .stroke(p.id == store.activeID ? Color.orange : Color.clear, lineWidth: 3))
    }
}

/// Create or edit a profile; saves to /api/profiles so changes appear on every device.
struct ProfileEditor: View, Identifiable {
    let profile: Profile?
    let base: URL
    let onError: (String) -> Void
    var id: String { profile?.id ?? "new" }

    @ObservedObject var store = ProfilesStore.shared
    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var emoji: String
    @State private var tint: Int
    @State private var photoData: Data?
    @State private var pickerItem: PhotosPickerItem?
    @State private var showDelete = false
    @State private var error = ""
    @State private var busy = false
    @State private var loadingPhoto = false

    private let emojis = ["🦁", "🐼", "👑", "🦊", "🐯", "🐨", "🦄", "🐙", "🤖", "👾", "🎬", "⭐"]

    init(profile: Profile?, base: URL, onError: @escaping (String) -> Void) {
        self.profile = profile
        self.base = base
        self.onError = onError
        _name = State(initialValue: profile?.name ?? "")
        _emoji = State(initialValue: profile?.emoji ?? "🦁")
        _tint = State(initialValue: profile?.tint ?? 0)
        _photoData = State(initialValue: profile?.photoData)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack(spacing: 16) {
                        ZStack {
                            if let photoData = photoData, let img = UIImage(data: photoData) {
                                Image(uiImage: img).resizable().scaledToFill()
                                    .frame(width: 84, height: 84)
                                    .clipShape(RoundedRectangle(cornerRadius: 15))
                            } else {
                                Text(emoji).font(.system(size: 44))
                                    .frame(width: 84, height: 84)
                                    .background(Color(hex: ProfilePalette.hex[tint % ProfilePalette.hex.count]).opacity(0.9))
                                    .clipShape(RoundedRectangle(cornerRadius: 15))
                            }
                        }
                        TextField("Profile name", text: $name)
                            .textFieldStyle(.plain).padding(12)
                            .background(Color.white.opacity(0.08))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .foregroundStyle(.white)
                    }
                    Text("AVATAR").font(.caption2.bold()).foregroundStyle(.orange)
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 52), spacing: 10)]) {
                        ForEach(Array(emojis.enumerated()), id: \.offset) { i, e in
                            Button {
                                emoji = e
                                tint = i % ProfilePalette.hex.count
                                photoData = nil
                                pickerItem = nil
                            } label: {
                                Text(e).font(.title2)
                                    .frame(width: 50, height: 50)
                                    .background(Color(hex: ProfilePalette.hex[i % ProfilePalette.hex.count])
                                        .opacity(emoji == e && photoData == nil ? 0.9 : 0.25))
                                    .clipShape(RoundedRectangle(cornerRadius: 11))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    PhotosPicker(selection: $pickerItem, matching: .images) {
                        Label("Upload a photo", systemImage: "photo.on.rectangle")
                            .font(.subheadline.bold()).foregroundStyle(.orange)
                            .padding(.horizontal, 14).padding(.vertical, 9)
                            .background(Color.orange.opacity(0.12))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                    if loadingPhoto {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Processing photo…").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if !error.isEmpty {
                        Text(error).font(.caption).foregroundStyle(.red)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.red.opacity(0.12))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                    if let p = profile, store.profiles.count > 1 {
                        Button("Delete Profile", role: .destructive) { showDelete = true }
                    }
                }
                .padding()
            }
            .background(Color(red: 0.09, green: 0.09, blue: 0.09).ignoresSafeArea())
            .navigationTitle(profile == nil ? "Add Profile" : "Edit Profile")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Save") { Task { await save() } }
                        .disabled(busy || loadingPhoto || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .task(id: pickerItem) {
                guard let item = pickerItem else { return }
                loadingPhoto = true
                defer { loadingPhoto = false; pickerItem = nil }
                do {
                    guard let data = try await item.loadTransferable(type: Data.self),
                          let img = UIImage(data: data),
                          let jpeg = profilePhotoData(from: img) else {
                        error = "Couldn't read that photo — try a JPEG or PNG."
                        return
                    }
                    photoData = jpeg
                    error = ""
                } catch {
                    self.error = "Couldn't load that photo: \(error.localizedDescription)"
                }
            }
            .alert("Delete profile?", isPresented: $showDelete) {
                Button("Cancel", role: .cancel) {}
                Button("Delete", role: .destructive) {
                    if let p = profile {
                        Task {
                            await store.removeServerProfile(p.id, base: base)
                            dismiss()
                        }
                    }
                }
            } message: {
                Text("This removes the profile and its watch history from all devices.")
            }
        }
    }

    private func save() async {
        busy = true
        error = ""
        do {
            if let p = profile {
                try await store.updateServerProfile(p.id, name: name.trimmingCharacters(in: .whitespaces),
                                                    emoji: emoji, tint: tint, photoData: photoData, base: base)
            } else {
                try await store.createServerProfile(name: name.trimmingCharacters(in: .whitespaces),
                                                    emoji: emoji, tint: tint, photoData: photoData, base: base)
            }
            dismiss()
        } catch {
            let msg = "Couldn't save to HomeStream (\(base.absoluteString)): \(error.localizedDescription). Check your server address in Settings."
            self.error = msg
            onError(msg)
        }
        busy = false
    }
}

extension Color {
    init(hex: String) {
        let s = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var v: UInt64 = 0
        Scanner(string: s).scanHexInt64(&v)
        self.init(red: Double((v >> 16) & 0xFF) / 255,
                  green: Double((v >> 8) & 0xFF) / 255,
                  blue: Double(v & 0xFF) / 255)
    }
}
