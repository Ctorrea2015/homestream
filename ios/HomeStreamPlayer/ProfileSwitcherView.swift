import SwiftUI
import PhotosUI

/// Netflix-style profile picker with custom photos from the iPhone Photos library.
struct ProfileSwitcherView: View {
    @ObservedObject var store = ProfilesStore.shared
    @Environment(\.dismiss) private var dismiss

    @State private var newName = ""
    @State private var newEmoji = "🦊"
    @State private var newTint = 1
    @State private var newPickerItem: PhotosPickerItem?
    @State private var editPickerItem: PhotosPickerItem?
    @State private var pendingPhotoData: Data?
    @State private var pendingImage: UIImage?
    @State private var editingPhotoFor: String?
    @State private var showDeleteConfirm = false
    @State private var deleteID: String?

    private let emojis = ["😎", "🦊", "🐱", "👾", "🦄", "🐻", "🐼", "🤖", "🐶", "🦁"]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 22) {
                    Text("Who's watching?")
                        .font(.system(.title2, design: .monospaced)).bold()
                        .foregroundStyle(.orange)

                    // Profile avatars — tap to switch, camera badge to change photo.
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 20) {
                            ForEach(store.profiles) { p in
                                VStack(spacing: 6) {
                                    ZStack(alignment: .bottomTrailing) {
                                        avatar(p, size: 74, active: p.id == store.activeID)
                                            .onTapGesture { store.select(p.id); dismiss() }
                                        if store.profiles.count > 1 {
                                            Button {
                                                deleteID = p.id
                                                showDeleteConfirm = true
                                            } label: {
                                                Image(systemName: "minus.circle.fill")
                                                    .foregroundStyle(.red)
                                                    .background(Circle().fill(.black))
                                                    .font(.caption)
                                            }
                                            .offset(x: 6, y: 4)
                                        }
                                    }
                                    PhotosPicker(selection: $editPickerItem, matching: .images) {
                                        Label("Photo", systemImage: "camera.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.white.opacity(0.65))
                                    }
                                    .onChange(of: editPickerItem) { _ in editingPhotoFor = p.id }
                                    Text(p.name)
                                        .font(.caption).foregroundStyle(.white)
                                }
                            }
                        }
                        .padding(.horizontal, 8)
                    }

                    Divider().overlay(.white.opacity(0.15))

                    VStack(alignment: .leading, spacing: 12) {
                        Text("ADD PROFILE").font(.caption2.bold()).foregroundStyle(.orange)
                        HStack(spacing: 12) {
                            if let img = pendingImage {
                                Image(uiImage: img).resizable().scaledToFill()
                                    .frame(width: 52, height: 52).clipShape(Circle())
                            } else {
                                Text(newEmoji).font(.system(size: 32))
                                    .frame(width: 52, height: 52)
                                    .background(ProfilePalette.colors[newTint % ProfilePalette.colors.count].opacity(0.2))
                                    .clipShape(Circle())
                            }
                            TextField("Name (e.g. Mia)", text: $newName)
                                .textFieldStyle(.plain)
                                .padding(10)
                                .background(Color.white.opacity(0.08))
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                .foregroundStyle(.white)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(Array(emojis.enumerated()), id: \.offset) { i, e in
                                    Button {
                                        newEmoji = e; newTint = (i + 1) % ProfilePalette.colors.count
                                        pendingPhotoData = nil; pendingImage = nil; newPickerItem = nil
                                    } label: {
                                        Text(e).font(.title3)
                                            .padding(6)
                                            .background(newEmoji == e && pendingImage == nil
                                                        ? Color.orange.opacity(0.3) : Color.white.opacity(0.06))
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                    }
                                }
                            }
                        }
                        HStack {
                            PhotosPicker(selection: $newPickerItem, matching: .images) {
                                Label("Choose photo", systemImage: "photo.on.rectangle")
                                    .font(.caption.bold())
                                    .foregroundStyle(.orange)
                                    .padding(.horizontal, 12).padding(.vertical, 8)
                                    .background(Color.orange.opacity(0.1))
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                            Spacer()
                            Button("Add profile") {
                                store.add(name: newName, emoji: newEmoji, tint: newTint)
                                if let data = pendingPhotoData {
                                    store.updateActive { $0.photoData = data }
                                }
                                newName = ""; pendingPhotoData = nil; pendingImage = nil; newPickerItem = nil
                            }
                            .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty && pendingPhotoData == nil)
                            .font(.caption.bold())
                            .padding(.horizontal, 14).padding(.vertical, 8)
                            .background(Color.orange)
                            .foregroundStyle(.black)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }
                    }
                    .padding(14)
                    .background(Color.white.opacity(0.04))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .padding()
            }
            .navigationTitle("Profiles")
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .task(id: newPickerItem) {
                guard let item = newPickerItem,
                      let data = try? await item.loadTransferable(type: Data.self),
                      let img = UIImage(data: data),
                      let jpeg = profilePhotoData(from: img) else { return }
                pendingPhotoData = jpeg
                pendingImage = img
            }
            .task(id: editPickerItem) {
                guard let target = editingPhotoFor, let item = editPickerItem,
                      let data = try? await item.loadTransferable(type: Data.self),
                      let img = UIImage(data: data),
                      let jpeg = profilePhotoData(from: img) else { return }
                store.update(target) { $0.photoData = jpeg }
                editPickerItem = nil
                editingPhotoFor = nil
            }
            .alert("Delete profile?", isPresented: $showDeleteConfirm) {
                Button("Cancel", role: .cancel) {}
                Button("Delete", role: .destructive) {
                    if let id = deleteID { store.remove(id) }
                }
            } message: {
                Text("Watch history and settings for that profile will stay on the device but won't be shown.")
            }
        }
    }

    @ViewBuilder
    private func avatar(_ p: Profile, size: CGFloat, active: Bool) -> some View {
        ZStack {
            if let photo = p.photo {
                Image(uiImage: photo).resizable().scaledToFill()
                    .frame(width: size - 6, height: size - 6)
                    .clipShape(Circle())
            } else {
                Text(p.emoji).font(.system(size: size * 0.45))
            }
        }
        .frame(width: size, height: size)
        .background(ProfilePalette.colors[p.tint % ProfilePalette.colors.count].opacity(0.18))
        .clipShape(Circle())
        .overlay(Circle().stroke(active ? .orange : Color.white.opacity(0.25), lineWidth: active ? 3 : 1))
    }
}
