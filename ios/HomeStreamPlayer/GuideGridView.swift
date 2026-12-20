import SwiftUI

/// Neon EPG timeline grid for the Live TV tab. Built ONLY from the existing
/// /api/tv/guide now/next programme data — real titles, times, descriptions
/// and channel logos. No invented programme information.
struct GuideGridView: View {
    let guide: API.Guide
    let onPlay: (API.GuideChannel) -> Void

    private let ppm: CGFloat = 2.2          // points per minute
    private let channelWidth: CGFloat = 118
    private let neon: [Color] = [
        Color(red: 0.0, green: 0.9, blue: 1.0),
        Color(red: 1.0, green: 0.46, blue: 0.08),
        Color(red: 0.72, green: 0.35, blue: 1.0),
        Color(red: 0.2, green: 0.95, blue: 0.6),
    ]

    private var rows: [API.GuideChannel] {
        (guide.channels ?? []).filter { ch in
            ch.now != nil || ((ch.next ?? []).first != nil)
        }
    }

    // Real time window derived from the guide's programme times.
    private var windowStart: Double {
        let t = Date().timeIntervalSince1970 * 1000
        let starts = rows.flatMap { ch -> [Double] in
            var a: [Double] = []
            if let s = ch.now?.s { a.append(s) }
            if let s = ch.next?.first?.s { a.append(s) }
            return a
        }
        return (starts.min() ?? t) - 5 * 60_000
    }
    private var windowEnd: Double {
        let t = Date().timeIntervalSince1970 * 1000
        let ends = rows.flatMap { ch -> [Double] in
            var a: [Double] = []
            if let e = ch.now?.e { a.append(e) }
            if let e = ch.next?.first?.e { a.append(e) }
            return a
        }
        return min(ends.max() ?? t + 3 * 3600_000, t + 4 * 3600_000)
    }
    private var timelineWidth: CGFloat {
        CGFloat(max(60_000, windowEnd - windowStart) / 60_000) * ppm
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ruler
                    ForEach(Array(rows.prefix(40).enumerated()), id: \.offset) { idx, ch in
                        channelRow(ch, color: neon[idx % neon.count])
                    }
                }
            }
            .frame(width: channelWidth + timelineWidth, alignment: .leading)
        }
        .background(Color.black.opacity(0.25))
    }

    private var ruler: some View {
        let ticks = tickTimes()
        return HStack(spacing: 0) {
            Text("CHANNEL").font(.system(size: 9, design: .monospaced))
                .foregroundStyle(.orange)
                .frame(width: channelWidth, alignment: .leading)
                .padding(.leading, 8)
            ZStack(alignment: .leading) {
                ForEach(ticks, id: \.self) { ms in
                    Text(timeLabel(ms))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .offset(x: xFor(ms))
                }
            }
            .frame(width: timelineWidth, height: 30, alignment: .leading)
        }
        .padding(.bottom, 6)
    }

    private func channelRow(_ ch: API.GuideChannel, color: Color) -> some View {
        let progs = programmes(for: ch)
        return HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                AsyncImage(url: URL(string: ch.logo ?? "")) { img in
                    img.resizable().scaledToFit().frame(width: 34, height: 34).cornerRadius(5)
                } placeholder: {
                    Image(systemName: "tv").frame(width: 34, height: 34).foregroundStyle(.secondary)
                }
                Text(ch.name).font(.caption2).foregroundStyle(.white).lineLimit(2)
            }
            .frame(width: channelWidth, alignment: .leading)
            .padding(.leading, 8)
            .padding(.vertical, 6)
            .overlay(Rectangle().fill(color.opacity(0.35)).frame(width: 2), alignment: .leading)

            ZStack(alignment: .leading) {
                // timeline grid lines
                ForEach(tickTimes(), id: \.self) { ms in
                    Rectangle().fill(Color.white.opacity(0.05))
                        .frame(width: 1, height: 74)
                        .offset(x: xFor(ms))
                }
                ForEach(progs, id: \.id) { p in
                    programmeBlock(p, color: color, channel: ch)
                }
            }
            .frame(width: timelineWidth, height: 74, alignment: .leading)
        }
        .padding(.bottom, 2)
    }

    private func programmeBlock(_ p: Block, color: Color, channel: API.GuideChannel) -> some View {
        let x = xFor(p.s)
        let w = max(70, min(timelineWidth - x, widthFor(p.s, p.e)))
        return Button { onPlay(channel) } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(timeLabel(p.s)).font(.system(size: 9, design: .monospaced)).foregroundStyle(color)
                    if !p.genre.isEmpty {
                        Text(p.genre).font(.system(size: 8)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                Text(p.title).font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white).lineLimit(2)
                if !p.desc.isEmpty && w > 150 {
                    Text(p.desc).font(.system(size: 8)).foregroundStyle(.white.opacity(0.6)).lineLimit(1)
                }
            }
            .padding(6)
            .frame(width: w, alignment: .leading)
            .background(color.opacity(0.16), in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(color.opacity(0.75), lineWidth: 1))
            .shadow(color: color.opacity(0.25), radius: 5)
        }
        .buttonStyle(.plain)
        .offset(x: x)
    }

    private struct Block: Identifiable {
        let id = UUID()
        let s: Double, e: Double, title: String, desc: String, genre: String
    }

    private func programmes(for ch: API.GuideChannel) -> [Block] {
        var out: [Block] = []
        if let n = ch.now, let s = n.s, let e = n.e {
            out.append(Block(s: s, e: e, title: n.name, desc: n.desc, genre: n.genre))
        }
        if let nxt = ch.next?.first, let s = nxt.s, let e = nxt.e {
            out.append(Block(s: s, e: e, title: nxt.name, desc: nxt.desc, genre: nxt.genre))
        }
        return out
    }

    private func xFor(_ ms: Double) -> CGFloat {
        CGFloat(max(0, ms - windowStart) / 60_000) * ppm
    }
    private func widthFor(_ s: Double, _ e: Double) -> CGFloat {
        CGFloat(max(1, e - s) / 60_000) * ppm - 4
    }
    private func tickTimes() -> [Double] {
        let step = 30 * 60_000.0
        var t = ceil(windowStart / step) * step
        var out: [Double] = []
        while t <= windowEnd, out.count < 20 {
            out.append(t); t += step
        }
        return out
    }
    private func timeLabel(_ ms: Double) -> String {
        let d = Date(timeIntervalSince1970: ms / 1000)
        let f = DateFormatter(); f.dateFormat = "h:mm a"
        return f.string(from: d)
    }
}
