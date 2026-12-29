/**
 * Rank torrent-stream candidates for THIS hardware (Pi server + phone/Fire TV
 * clients) and try them in that order.
 *
 * Why: Torrentio orders by raw quality — its top hits are 4K Dolby-Vision
 * REMUX monsters (the Titanic #1 source was a 117 GB BDRemux with a 2043h
 * ETA). The player used to cycle them in that order, so every play attempt
 * burned its whole window on a torrent the Pi could never realistically
 * serve, while well-seeded 1080p x264 sources that play beautifully sat
 * further down the list, never reached.
 *
 * Scored purely from the title text (that's what addons give us):
 *   resolution · codec · container flavor · seeders (👤) · file size (💾).
 */
export function rankStreams(streams) {
  if (!Array.isArray(streams)) return streams;
  const score = (title) => {
    const t = String(title || "");
    let s = 0;

    // --- resolution: 1080p is the sweet spot for a Pi converter ---
    if (/1080[pi]/i.test(t)) s += 40;
    else if (/720p/i.test(t)) s += 28;
    else if (/480p|576p/i.test(t)) s += 10;
    else if (/2160p|4k|uhd/i.test(t)) s += 4; // conversion-heavy on the Pi

    // --- codec: x264 decodes everywhere. VLCKit on iPhone frequently fails
    // --- to open x265/10-bit (black screen / "Player couldn't start"), and
    // --- AV1 is a hardware-decode dead end. Strongly prefer H.264. ---
    if (/x264|h\.?264|avc/i.test(t)) s += 30;
    else if (/x265|h\.?265|hevc/i.test(t)) s -= 20;
    if (/10\s*-?\s*bit/i.test(t)) s -= 12;
    if (/av1/i.test(t)) s -= 60;

    // --- container flavor: REMUX/DV are the 40-120 GB unplayable monsters ---
    if (/remux/i.test(t)) s -= 30;
    if (/dolby\s*vision|\bDV\b|dovi/i.test(t)) s -= 18;
    if (/cam|\bts\b|telecine|screener/i.test(t)) s -= 45;
    if (/multi|2x\s*dub|dual\s*audio/i.test(t)) s -= 22;

    // --- foreign dubs flood Torrentio's top (the Russian "Титаник" line) ---
    if (/[\u0400-\u04FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(t)) s -= 30;
    // English-friendly releases get a boost; foreign-only tags get demoted so
    // Missy prefers English audio (the user asked for English torrents).
    if (/\b(eng|english|en|dual\s*audio|multi\s*subs?)\b/i.test(t)) s += 12;
    if (/\b(french|german|spanish|italian|portuguese|russian|chinese|japanese|korean|hindi|dubbed|subbed|lektor|lektors|voice\s?over|napisy|dublaj|multi\s?lang)\b/i.test(t) &&
        !/\b(eng|english|dual\s*audio)\b/i.test(t)) s -= 60;

    // --- YIFY/YTS: their 👤 badges are notoriously stale and the swarms ---
    // --- quietly die (a 1997 YIFY release sat at 0 MiB/s with "66 seeders") ---
    // A 720p YIFY can still beat a healthy 1080p x264 by ~2 points on the
    // badge alone, so the demotion must outweigh a capped +45 seeder score.
    if (/yify|yts\b/i.test(t)) s -= 25;

    // --- multi-movie packs/collections: huge, weak swarms, and the episode/
    // --- file picker has to dig through dozens of titles. A "30 Movies That
    // --- Make Men Cry" pack was ranked above single 1080p sources and played
    // --- at 0.36 MiB/s with 2 peers while the single movie pulled 14 MiB/s.
    if (/\b\d{2,}\s*(movies|films|episodes)\b|\bcollection\b|\bpack\b|\bcomplete series\b|\bbox\s?set\b/i.test(t)) s -= 40;

    // --- seeders: 👤 (addons) or 👥 (TPB fallback) right in the title ---
    // Stronger signal now: a well-seeded small file is the fastest play.
    const seed = /[👤👥]\s*(\d+)/u.exec(t);
    // YIFY/YTS badges are notoriously stale — keep their cap at +45 so the
    // -25 demotion still wins. For normal releases, weight live seeders more
    // heavily so cold/thin swarms lose to healthy ones (big startup win).
    if (seed) {
      const yify = /yify|yts\b/i.test(t);
      s += Math.min(Number(seed[1]), yify ? 25 : 40) * (yify ? 1.8 : 2.8);
    }

    // --- size: 💾 badge or "NN GB" / "NNN MB" in the title ---
    // Parse MB too — most single-episode releases are ~150-500 MB, and the
    // old GB-only check gave them no size bonus at all while a 2 GB season
    // pack collected +20. Prefer small MB files: fewer pieces to fetch before
    // first bytes, so playback starts instead of stalling on a weak pack.
    const sizeM = /(\d+(?:\.\d+)?)\s*[Gg][bB]/.exec(t);
    let gb = sizeM ? Number(sizeM[1]) : null;
    if (gb === null) {
      const mb = /(\d+(?:\.\d+)?)\s*[Mm][bB]/.exec(t);
      if (mb) gb = Number(mb[1]) / 1024;
    }
    if (gb !== null) {
      if (gb >= 25) s -= 60;        // REMUX territory: unplayable here
      else if (gb >= 10) s -= 35;   // 10 GB+ : hours of download
      else if (gb >= 3) s -= 25;    // 4 GB+ movie on a weak swarm = 3+ hour ETA
      else if (gb >= 2) s -= 12;    // 2-3 GB: slow unless very well seeded
      else if (gb >= 0.5) s += 30;  // 0.5-2 GB movie: fast first bytes, ideal
      else if (gb >= 0.06) s += 26; // small single-episode MB file
      else if (gb > 0) s += 8;
    }

    return s;
  };
  return streams
    .map((x, i) => ({ x, i, s: score(x.title) }))
    .sort((a, b) => b.s - a.s || a.i - b.i) // stable: equal scores keep addon order
    .map((r) => r.x);
}
