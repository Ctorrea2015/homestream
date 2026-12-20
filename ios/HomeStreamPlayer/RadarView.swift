import SwiftUI
import Foundation

/// Missy's Live TV Radar — a premium, neon-lit view of what's actually on
/// right now, built entirely from the existing /api/tv/guide EPG data.
/// No new backend, no invented programme information.
struct RadarView: View {
    @EnvironmentObject var settings: Settings
    @State private var guide: API.Guide?
    @State private var loading = true
    @State private var errorText = ""
    @State private var playing: API.GuideChannel?
    @State private var fsFailed = false
    @State private var sweep = false
    @State private var pickOffset = 0
    @State private var missyLine = ""

    private let orange = Color(red: 1.0, green: 0.46, blue: 0.08)
    private let cyan = Color(red: 0.0, green: 0.92, blue: 1.0)

    var body: some View {
        NavigationStack {
            ZStack {
                LinearGradient(colors: [Color(red: 0.06, green: 0.02, blue: 0.07), .black],
                               startPoint: .top, endPoint: .bottom).ignoresSafeArea()

                if loading {
                    ProgressView("Scanning the airwaves…").tint(orange)
                } else if !errorText.isEmpty {
                    errorState
                } else {
                    ScrollView {
                        VStack(spacing: 22) {
                            if let stale = staleNote {
                                Text(stale)
                                    .font(.caption).foregroundStyle(.orange)
                                    .padding(10)
                                    .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                                    .padding(.horizontal, 16)
                            }
                            radarHero
                            nowPlaying
                            comingUp
                            missyPicks
                        }
                        .padding(.bottom, 48)
                    }
                    .refreshable { await load() }
                }
            }
            .navigationTitle("Live Radar")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise").tint(orange) }
                }
            }
            .task { await load() }
            .onAppear { sweep = true }
            .fullScreenCover(item: $playing) { ch in playerCover(ch) }
        }
    }

    // MARK: - Radar hero

    private var radarHero: some View {
        let live = guide?.liveNow ?? []
        return VStack(spacing: 10) {
            ZStack {
                ForEach([0.5, 0.72, 0.94], id: \.self) { s in
                    Circle()
                        .stroke(orange.opacity(s == 0.94 ? 0.55 : 0.2), lineWidth: 1)
                        .frame(width: 250 * s, height: 250 * s)
                }
                Circle()
                    .fill(AngularGradient(gradient: Gradient(colors: [.clear, orange.opacity(0.5)]),
                                          center: .center, startAngle: .degrees(0), endAngle: .degrees(55)))
                    .frame(width: 244, height: 244)
                    .clipShape(Circle())
                    .rotationEffect(.degrees(sweep ? 360 : 0))
                    .animation(Animation.linear(duration: 5).repeatForever(autoreverses: false), value: sweep)

                // One blip per genuinely-live channel (capped for clarity).
                ForEach(Array(live.prefix(60).enumerated()), id: \.offset) { idx, _ in
                    let count = max(1, min(live.count, 60))
                    let angle = Double(idx) / Double(count) * 2 * .pi
                    let radius = 62.0 + Double(idx % 3) * 20.0
                    Circle()
                        .fill(cyan)
                        .frame(width: 7, height: 7)
                        .shadow(color: cyan, radius: 6)
                        .offset(x: cos(angle) * radius, y: sin(angle) * radius)
                        .opacity(sweep ? 1 : 0.2)
                        .animation(.easeInOut(duration: 0.8).delay(Double(idx % 12) * 0.06), value: sweep)
                }

                VStack(spacing: 2) {
                    Text("\(live.count)").font(.system(size: 36, design: .monospaced)).bold().foregroundStyle(.white)
                    Text("LIVE NOW").font(.caption2.bold()).foregroundStyle(orange)
                }
            }
            .frame(height: 262)

            Text("Missy's Live TV Radar").font(.title2.bold()).foregroundStyle(.white)
            Text("Programmes airing right now, straight from your guide.")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(.top, 10)
    }

    // MARK: - Now playing

    private var nowPlaying: some View {
        let live = guide?.liveNow ?? []
        return VStack(alignment: .leading, spacing: 12) {
            sectionTitle("NOW PLAYING", icon: "play.circle.fill")
            if live.isEmpty {
                emptyCard("No programmes are airing right now")
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 14) {
                        ForEach(live.prefix(24)) { ch in
                            Button { playing = ch } label: { programCard(ch) }.buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
        }
    }

    private func programCard(_ ch: API.GuideChannel) -> some View {
        let p = ch.now!
        let t = Date().timeIntervalSince1970 * 1000
        let s = p.s ?? t
        let e = p.e ?? t + 1
        let progress = min(1, max(0, (t - s) / max(1, e - s)))
        let left = max(0, Int((e - t) / 60000))
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                channelLogo(ch.logo, size: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text(ch.name).font(.caption2).foregroundStyle(orange).lineLimit(1)
                    Text(p.name).font(.subheadline.bold()).foregroundStyle(.white).lineLimit(2)
                }
            }
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.12)).frame(height: 4)
                Capsule().fill(orange).frame(width: 186 * CGFloat(progress), height: 4)
            }
            Text("\(left) min left").font(.caption2).foregroundStyle(.secondary)
        }
        .frame(width: 202, alignment: .leading)
        .padding(12)
        .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(orange.opacity(0.25), lineWidth: 1))
    }

    // MARK: - Coming up

    private var comingUp: some View {
        let t = Date().timeIntervalSince1970 * 1000
        let upcoming: [(API.GuideChannel, API.GuideProgram)] = (guide?.channels ?? []).compactMap { ch in
            guard let n = ch.next?.first, let s = n.s, s > t, !(n.t ?? "").isEmpty, ch.url != nil else { return nil }
            return (ch, n)
        }.sorted { ($0.1.s ?? 0) < ($1.1.s ?? 0) }

        return VStack(alignment: .leading, spacing: 12) {
            sectionTitle("COMING UP", icon: "clock")
            if upcoming.isEmpty {
                emptyCard("Nothing scheduled soon in the guide")
            } else {
                VStack(spacing: 8) {
                    ForEach(Array(upcoming.prefix(6).enumerated()), id: \.offset) { _, item in
                        Button { playing = item.0 } label: {
                            HStack(spacing: 10) {
                                channelLogo(item.0.logo, size: 36)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.1.name).font(.subheadline).foregroundStyle(.white).lineLimit(1)
                                    Text("\(item.0.name) · \(startTime(item.1.s))")
                                        .font(.caption2).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Image(systemName: "play.fill").foregroundStyle(orange).font(.caption)
                            }
                            .padding(10)
                            .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    // MARK: - Missy picks

    private var missyPicks: some View {
        let all = guide?.picks(limit: 3) ?? []
        let shown = rotated(all)
        return VStack(alignment: .leading, spacing: 12) {
            sectionTitle("MISSY PICKS", icon: "sparkles")
            Button {
                withAnimation { pickOffset += 1 }
                missyLine = missySay(shown)
            } label: {
                Label("Missy, find me something good", systemImage: "sparkles")
                    .font(.subheadline.bold())
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(orange, in: Capsule())
                    .foregroundStyle(.black)
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)

            if !missyLine.isEmpty {
                Text(missyLine).font(.caption).foregroundStyle(cyan)
                    .padding(.horizontal, 16)
            }

            if shown.isEmpty {
                emptyCard("Missy needs a fresh TV guide before she can pick")
            } else {
                VStack(spacing: 10) {
                    ForEach(shown) { pick in
                        Button { playing = pick.channel } label: { pickCard(pick) }.buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private func pickCard(_ pick: API.GuidePick) -> some View {
        let sub = pick.program.genre.isEmpty ? pick.channel.name : "\(pick.channel.name) · \(pick.program.genre)"
        return HStack(spacing: 12) {
            channelLogo(pick.channel.logo, size: 46)
            VStack(alignment: .leading, spacing: 3) {
                Text(pick.program.name).font(.headline).foregroundStyle(.white).lineLimit(2)
                Text(sub).font(.caption).foregroundStyle(orange).lineLimit(1)
                if !pick.program.desc.isEmpty {
                    Text(pick.program.desc).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer()
            Image(systemName: "play.circle.fill").font(.title2).foregroundStyle(orange)
        }
        .padding(12)
        .background(LinearGradient(colors: [Color.orange.opacity(0.12), Color.white.opacity(0.03)],
                                   startPoint: .leading, endPoint: .trailing),
                    in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(orange.opacity(0.3), lineWidth: 1))
    }

    // MARK: - Shared pieces

    private func sectionTitle(_ title: String, icon: String) -> some View {
        Label(title, systemImage: icon)
            .font(.headline.bold())
            .foregroundStyle(orange)
            .padding(.horizontal, 16)
    }

    private func emptyCard(_ text: String) -> some View {
        Text(text)
            .font(.subheadline).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(20)
            .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
            .padding(.horizontal, 16)
    }

    private func channelLogo(_ url: String?, size: CGFloat) -> some View {
        AsyncImage(url: URL(string: url ?? "")) { img in
            img.resizable().scaledToFit().frame(width: size, height: size).cornerRadius(5)
        } placeholder: {
            Image(systemName: "tv").frame(width: size, height: size).foregroundStyle(.secondary)
        }
    }

    private func startTime(_ ms: Double?) -> String {
        guard let ms = ms else { return "" }
        let d = Date(timeIntervalSince1970: ms / 1000)
        let f = DateFormatter(); f.dateFormat = "h:mm a"
        return f.string(from: d)
    }

    private func rotated(_ picks: [API.GuidePick]) -> [API.GuidePick] {
        guard !picks.isEmpty else { return [] }
        let start = pickOffset % picks.count
        return (0..<min(3, picks.count)).map { picks[(start + $0) % picks.count] }
    }

    private func missySay(_ picks: [API.GuidePick]) -> String {
        guard let first = picks.first else { return "I need a fresh guide before I can pick something." }
        return "Missy says: \(first.program.name) is on \(first.channel.name) right now. Try not to bore me."
    }

    private var staleNote: String? {
        guard let f = guide?.fetchedAt else { return nil }
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let d = fmt.date(from: f) else { return nil }
        let days = Calendar.current.dateComponents([.day], from: d, to: Date()).day ?? 0
        if days > 1 { return "Guide is \(days) days old — refresh it on the TV page for live picks." }
        return nil
    }

    private var errorState: some View {
        VStack(spacing: 12) {
            Image(systemName: "wifi.exclamationmark").font(.system(size: 44)).foregroundStyle(.orange)
            Text("Radar can't reach the guide").font(.headline).foregroundStyle(.white)
            Text(errorText).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("Retry") { Task { await load() } }.buttonStyle(.borderedProminent).tint(.orange)
        }.padding()
    }

    @ViewBuilder
    private func playerCover(_ ch: API.GuideChannel) -> some View {
        if let raw = ch.url, let u = URL(string: raw) {
            if fsFailed {
                IPTVVLCPlayerView(url: u, title: ch.name, channelURL: raw, settings: settings)
                    .ignoresSafeArea()
            } else {
                FSLivePlayerView(url: u, isPaused: .constant(false), failed: $fsFailed)
                    .ignoresSafeArea()
            }
        }
    }

    func load() async {
        loading = true; errorText = ""
        if let g = await API(base: settings.base).guide() {
            guide = g
        } else {
            errorText = "Couldn't read /api/tv/guide from \(settings.serverURL)"
        }
        loading = false
    }
}
