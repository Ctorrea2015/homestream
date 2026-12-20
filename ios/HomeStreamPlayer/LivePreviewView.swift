import SwiftUI

/// Neon preview card shown when you tap a channel in the Live TV grid.
/// Tapping anywhere on the preview (or the Play button) opens full-screen
/// playback through the existing IPTV player — no new playback logic.
struct LivePreviewView: View {
    let channel: API.GuideChannel
    let onPlay: () -> Void

    private let orange = Color(red: 1.0, green: 0.46, blue: 0.08)
    private let cyan = Color(red: 0.0, green: 0.92, blue: 1.0)

    private var now: API.GuideProgram? { channel.now }
    private var next: API.GuideProgram? { channel.next?.first }

    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(red: 0.07, green: 0.02, blue: 0.08), .black],
                           startPoint: .top, endPoint: .bottom).ignoresSafeArea()

            // Whole surface is a play button — tap anywhere to go full screen.
            Button(action: onPlay) { previewContent }
                .buttonStyle(.plain)
        }
    }

    private var previewContent: some View {
        VStack(spacing: 18) {
            // Channel identity
            HStack(spacing: 16) {
                AsyncImage(url: URL(string: channel.logo ?? "")) { img in
                    img.resizable().scaledToFit().frame(width: 64, height: 64).cornerRadius(10)
                } placeholder: {
                    Image(systemName: "tv").font(.system(size: 36)).frame(width: 64, height: 64)
                        .foregroundStyle(.secondary)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(channel.name).font(.title2.bold()).foregroundStyle(.white)
                    if let g = channel.group, !g.isEmpty {
                        Text(g).font(.caption).foregroundStyle(orange)
                    }
                    Label("LIVE", systemImage: "dot.radiowaves.left.and.right")
                        .font(.caption2.bold()).foregroundStyle(cyan)
                }
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(cyan.opacity(0.4), lineWidth: 1))
            .shadow(color: cyan.opacity(0.15), radius: 8)

            // NOW PLAYING
            if let p = now {
                VStack(alignment: .leading, spacing: 8) {
                    Text("NOW PLAYING").font(.caption.bold()).foregroundStyle(orange)
                    Text(p.name).font(.title3.bold()).foregroundStyle(.white).lineLimit(3)
                    if !p.desc.isEmpty {
                        Text(p.desc).font(.subheadline).foregroundStyle(.secondary).lineLimit(4)
                    }
                    if !p.genre.isEmpty {
                        Text(p.genre).font(.caption2).foregroundStyle(cyan)
                    }
                    progressBar(p)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
                .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).stroke(orange.opacity(0.4), lineWidth: 1))
            }

            // COMING UP
            if let n = next {
                VStack(alignment: .leading, spacing: 4) {
                    Text("UP NEXT").font(.caption.bold()).foregroundStyle(.secondary)
                    Text(n.name).font(.subheadline).foregroundStyle(.white)
                    if let s = n.s { Text(timeLabel(s)).font(.caption2).foregroundStyle(.secondary) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
            }

            Spacer(minLength: 4)

            // Big play CTA
            HStack(spacing: 10) {
                Image(systemName: "play.fill")
                Text("Watch Full Screen").font(.headline.bold())
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
            .background(orange, in: Capsule())
            .foregroundStyle(.black)
            .shadow(color: orange.opacity(0.5), radius: 10)
        }
        .padding(20)
    }

    private func progressBar(_ p: API.GuideProgram) -> some View {
        let t = Date().timeIntervalSince1970 * 1000
        let s = p.s ?? t
        let e = p.e ?? t + 1
        let f = min(1, max(0, (t - s) / max(1, e - s)))
        let left = max(0, Int((e - t) / 60000))
        return VStack(spacing: 4) {
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.15)).frame(height: 5)
                Capsule().fill(orange).frame(width: max(4, 240 * CGFloat(f)), height: 5)
            }
            HStack {
                Text(timeLabel(s)).font(.caption2).foregroundStyle(.secondary)
                Spacer()
                Text("\(left) min left").font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private func timeLabel(_ ms: Double) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        let f = DateFormatter(); f.dateFormat = "h:mm a"
        return f.string(from: d)
    }
}
