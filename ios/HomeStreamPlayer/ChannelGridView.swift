import SwiftUI

/// Favorites persisted locally — no backend changes.
final class ChannelFavorites: ObservableObject {
    static let shared = ChannelFavorites()
    @Published var ids: Set<String> {
        didSet { UserDefaults.standard.set(Array(ids), forKey: ProfilesStore.shared.key("favoriteChannels")) }
    }
    init() {
        ids = Set(UserDefaults.standard.stringArray(forKey: ProfilesStore.shared.key("favoriteChannels")) ?? [])
        NotificationCenter.default.addObserver(forName: .profilesDidChange, object: nil, queue: .main) { [weak self] _ in
            self?.reload()
        }
    }
    func reload() {
        ids = Set(UserDefaults.standard.stringArray(forKey: ProfilesStore.shared.key("favoriteChannels")) ?? [])
    }
    func toggle(_ id: String) {
        if ids.contains(id) { ids.remove(id) } else { ids.insert(id) }
    }
    func has(_ id: String) -> Bool { ids.contains(id) }
}

/// Live TV as a grid of channel cards: number badge, logo, name, favorite
/// star, current programme title and a real progress bar from the EPG.
struct ChannelGridView: View {
    @EnvironmentObject var settings: Settings
    @ObservedObject private var fav = ChannelFavorites.shared
    let channels: [IPTVChannel]
    let guide: API.Guide?
    let onPlay: (Int) -> Void

    @State private var chip = "All"
    @State private var byNumber = true

    private let accent = Color(red: 0.43, green: 0.46, blue: 0.98)

    private var guideByURL: [String: API.GuideChannel] {
        var m: [String: API.GuideChannel] = [:]
        for c in (guide?.channels ?? []) { if let u = c.url { m[u] = c } }
        return m
    }

    private var groupChips: [String] {
        var counts: [String: Int] = [:]
        for c in channels {
            let g = (c.group ?? "").trimmingCharacters(in: .whitespaces)
            if !g.isEmpty { counts[g, default: 0] += 1 }
        }
        return counts.sorted { $0.value > $1.value }.prefix(10).map { $0.key }
    }

    private var items: [(IPTVChannel, Int)] {
        let pairs = channels.enumerated().map { ($0.element, $0.offset) }
        let filtered: [(IPTVChannel, Int)]
        if chip == "All" {
            filtered = pairs
        } else if chip == "Favorites" {
            filtered = pairs.filter { fav.has($0.0.url ?? $0.0.name) }
        } else {
            filtered = pairs.filter { ($0.0.group ?? "") == chip }
        }
        return byNumber ? filtered : filtered.sorted { $0.0.name < $1.0.name }
    }

    private let columns = [GridItem(.adaptive(minimum: 155), spacing: 12)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                chips
                if items.isEmpty {
                    Text(chip == "Favorites" ? "No favorites yet — tap a star to add one."
                         : "No channels in this category.")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity).padding(.top, 40)
                } else {
                    LazyVGrid(columns: columns, spacing: 12) {
                        ForEach(items, id: \.1) { ch, idx in
                            channelCard(ch, index: idx)
                        }
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 6)
            .padding(.bottom, 30)
        }
        .background(Color(red: 0.07, green: 0.06, blue: 0.10).ignoresSafeArea())
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            HStack(spacing: 8) {
                Image(systemName: "tv.fill").foregroundStyle(accent)
                Text("Live TV (\(channels.count) channels)")
                    .font(.title2.bold()).foregroundStyle(.white)
            }
            Spacer()
            Menu {
                Button { byNumber = true } label: { Text("By Number") }
                Button { byNumber = false } label: { Text("By Name") }
            } label: {
                Text(byNumber ? "# By Number" : "A–Z By Name")
                    .font(.caption).foregroundStyle(.secondary)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Color.white.opacity(0.08), in: Capsule())
            }
        }
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                chipButton("All")
                chipButton("★ Favorites")
                ForEach(groupChips, id: \.self) { g in chipButton(g) }
            }
        }
    }

    private func chipButton(_ label: String) -> some View {
        let active = (label == "All" && chip == "All") ||
                     (label == "★ Favorites" && chip == "Favorites") ||
                     (label == chip && label != "All" && label != "★ Favorites")
        return Button { chip = (label == "★ Favorites") ? "Favorites" : label } label: {
            Text(label).font(.caption2.weight(.semibold))
                .padding(.horizontal, 12).padding(.vertical, 8)
                .foregroundStyle(active ? .white : .secondary)
                .background(active ? accent.opacity(0.9) : Color.white.opacity(0.07),
                            in: Capsule())
        }.buttonStyle(.plain)
    }

    private func channelCard(_ ch: IPTVChannel, index: Int) -> some View {
        let gid = ch.url ?? ch.name
        let favId = ch.url ?? ch.name
        let prog = guideByURL[gid]?.now
        let t = Date().timeIntervalSince1970 * 1000
        let s = prog?.s ?? t
        let e = prog?.e ?? t + 1
        let fraction = min(1, max(0, (t - s) / max(1, e - s)))
        let title = prog?.t ?? ""
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                AsyncImage(url: URL(string: ch.logo ?? "")) { img in
                    img.resizable().scaledToFit().frame(width: 32, height: 32).cornerRadius(5)
                } placeholder: {
                    Image(systemName: "tv").frame(width: 32, height: 32).foregroundStyle(.secondary)
                }
                Text("#\(index + 1)").font(.system(size: 10, design: .monospaced))
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .foregroundStyle(.white.opacity(0.85))
                    .background(Color.white.opacity(0.12), in: Capsule())
                Spacer(minLength: 0)
                Button { fav.toggle(favId) } label: {
                    Image(systemName: fav.has(favId) ? "star.fill" : "star")
                        .font(.caption).foregroundStyle(fav.has(favId) ? .yellow : .secondary)
                }.buttonStyle(.plain)
            }
            Text(ch.name).font(.subheadline.bold()).foregroundStyle(.white)
                .lineLimit(2).frame(height: 34, alignment: .top)
            Spacer(minLength: 2)
            VStack(alignment: .leading, spacing: 5) {
                Text(title.isEmpty ? " " : title)
                    .font(.caption).foregroundStyle(.white.opacity(0.75)).lineLimit(1)
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.12)).frame(height: 3)
                    Capsule().fill(accent).frame(width: max(4, 120 * CGFloat(fraction)), height: 3)
                }
            }
        }
        .padding(12)
        .frame(height: 150, alignment: .leading)
        .background(Color(red: 0.13, green: 0.12, blue: 0.17),
                    in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14)
            .stroke(Color.white.opacity(0.09), lineWidth: 1))
        .onTapGesture { onPlay(index) }
    }
}
