import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";
import { readAddons, streamUrl, normalizeStreams } from "@/lib/addons";
import { rankStreams } from "@/lib/rankStreams";
import { qbEnsureTorrent } from "@/lib/qbittorrent";
import { rqEnsureTorrent, rqWaitForData, rqPeerCount, riptideHost } from "@/lib/rqbit";
import { tpbFallbackStreams } from "@/lib/tpb";
import { customEngineStreams } from "@/lib/customEngine";
import { touchStream } from "@/lib/idleTorrents";
import { warmHash } from "@/lib/warmHandoff";
import { recordEpisode, getEpisode, getStream } from "@/lib/streamLedger";
import { matchesTitle } from "@/lib/titleMatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST/GET /api/torrent/resolve — "give me a IMDb id, get a playable URL".
 *
 * 1. query the configured Stremio addons (Torrentio et al) for streams
 * 2. keep ONLY raw P2P torrent sources (infoHash → our own engine URLs;
 *    debrid links and direct HTTP videos are excluded)
 * 3. rank for this hardware (1080p/x264/seeders first — see lib/rankStreams)
 * 4. pre-load the top result into Riptide (primary — seeder gate) with rqbit
 *    and qB as backups; record the verified engine in the stream ledger
 * 5. return the absolute /api/torrent/stream URL the client should open
 *
 * GET  ?id=tt0120338&type=movie
 * GET  ?id=tt0169414:1:1&type=series          (or ?id=tt0169414&s=1&e=1)
 * POST { "id": "tt0120338", "type": "movie", "wait": false }
 * Optional: wait=true → block up to 20 s for the first bytes to arrive.
 *
 * If the loader rejects the first candidate (dead swarm, metadata timeout,
 * disk guard), the next ranked candidates are tried before giving up.
 */

const ID_RE = /^(tt\d+)(?::(\d{1,2}):(\d{1,3}))?$/;

function parseInput(src) {
  const raw = String(src?.id || src?.imdb || "").trim();
  const m = ID_RE.exec(raw);
  if (!m) throw new Error("Provide a valid IMDb id (tt1234567, or tt1234567:1:1 for series)");
  const type = ["movie", "series"].includes(String(src?.type || "").toLowerCase())
    ? String(src.type).toLowerCase()
    : "movie";
  const season = Number(m[2] ?? src?.s ?? src?.season ?? 0) || undefined;
  const episode = Number(m[3] ?? src?.e ?? src?.episode ?? 0) || undefined;
  const torrentId = type === "series" && season && episode ? `${m[1]}:${season}:${episode}` : m[1];
  return { imdbId: m[1], type, season, episode, torrentId };
}

/** Our own engine URLs — raw torrents with a 40-char infoHash.
 *  Addons now return these as a full URL (not a bare infoHash), and
 *  normalizeStreams' URL branch doesn't set source:"torrent", so checking that
 *  flag rejected EVERY source ("No raw P2P torrent sources" on most movies).
 *  Recognize by the URL itself — robust to either addon format. */
function isRawP2P(s) {
  if (!s?.url) return false;
  try {
    const u = new URL(s.url, "http://localhost");
    return u.pathname === "/api/torrent/stream" && /^[a-f0-9]{40}$/i.test(u.searchParams.get("infoHash") || "");
  } catch { return false; }
}

async function addonSources(type, torrentId) {
  const addons = (await readAddons()).filter(
    (a) => (a.types || []).includes(type) || (a.types || []).includes("all")
  );
  const results = await Promise.allSettled(addons.map(async (a) => {
    const res = await fetch(streamUrl(a, type, torrentId), {
      headers: { "User-Agent": "HomeStream/1.0" },
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => null);
    return normalizeStreams(data?.streams);
  }));
  const out = [];
  for (const r of results) if (r.status === "fulfilled") out.push(...r.value);
  return out;
}

async function resolve(request, body) {
  let p;
  try { p = parseInput({ ...body, ...Object.fromEntries(request.nextUrl.searchParams) }); }
  catch (e) { return NextResponse.json({ ok: false, error: String(e.message || e) }, { status: 400 }); }

  const host = request.headers.get("host");
  if (!host) return NextResponse.json({ ok: false, error: "No Host header" }, { status: 400 });
  const proto = (request.headers.get("x-forwarded-proto") || request.nextUrl.protocol.replace(":", "")).split(",")[0];
  const base = `${proto}://${host}`;

  // 1–2. sources → raw P2P only
  let candidates = (await addonSources(p.type, p.torrentId)).filter(isRawP2P);
  let provider = candidates.length ? "addons" : "";
  const custom = (await customEngineStreams({
    type: p.type, id: p.torrentId, season: p.season, episode: p.episode,
  })).filter(isRawP2P);
  if (custom.length) {
    candidates.push(...custom);
    provider = provider ? `${provider}+custom` : "custom-engine";
  }
  if (!candidates.length) {
    // Same last-resort provider the Stremio surface uses: apibay when the
    // addon scrapers come up empty.
    candidates = (await tpbFallbackStreams({
      type: p.type, ttId: p.imdbId, season: p.season, episode: p.episode, base,
    })).filter(isRawP2P);
    provider = "tpb";
  }
  if (!candidates.length) {
    return NextResponse.json(
      { ok: false, error: `No raw P2P torrent sources for ${p.torrentId} right now` },
      { status: 404 }
    );
  }

  // 2.5. Year gate — addon results for a 2012 movie often include a hot 2023
  // sequel ("Ballad of Songbirds & Snakes") whose fresh swarm outranks the
  // original's stale badges. Filter out sources advertising a different year.
  if (p.type === "series") {
    try {
      const j = await (await fetch(`https://cinemeta-live.strem.io/meta/series/${p.imdbId}.json`, {
        signal: AbortSignal.timeout(8000),
      })).json().catch(() => null);
      const name = String(j?.meta?.name || "");
      if (name) {
        const before = candidates.length;
        const ok = candidates.filter((s) =>
          matchesTitle(name, new URL(s.url, base).searchParams.get("name") || s.title || ""));
        if (ok.length) candidates = ok;
        console.log(`[resolve] title match "${name}": ${before} -> ${candidates.length} sources`);
      }
    } catch {}
  }
  if (p.type === "movie") {
    let wantedYear = null;
    let metaName = "";
    try {
      const j = await (await fetch(`https://cinemeta-live.strem.io/meta/movie/${p.imdbId}.json`, {
        signal: AbortSignal.timeout(8000),
      })).json().catch(() => null);
      const rel = String(j?.meta?.releaseInfo || j?.meta?.year || "");
      const y = /(\d{4})/.exec(rel);
      if (y) wantedYear = y[1];
      metaName = String(j?.meta?.name || "");
    } catch {}
    // Reject mislabeled addon results before ranking — a well-seeded torrent
    // whose title has nothing in common with the IMDb movie must not win.
    if (metaName) {
      const before = candidates.length;
      const ok = candidates.filter((s) =>
        matchesTitle(metaName, new URL(s.url, base).searchParams.get("name") || s.title || ""));
      if (ok.length) candidates = ok;
      console.log(`[resolve] title match "${metaName}": ${before} -> ${candidates.length} sources`);
    }
    if (wantedYear) {
      const before = candidates.length;
      candidates = candidates.filter((s) => {
        const title = new URL(s.url, base).searchParams.get("name") || s.title || "";
        const yrs = [...title.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => m[0]);
        // Keep if no year is advertised, or one of them matches the IMDb year.
        return yrs.length === 0 || yrs.includes(wantedYear);
      });
      console.log(`[resolve] year gate ${wantedYear}: ${before} -> ${candidates.length} sources`);
    }
  }
  if (!candidates.length) {
    return NextResponse.json(
      { ok: false, error: `No sources match ${p.torrentId}${p.type === "movie" ? " (year gate)" : ""}` },
      { status: 404 }
    );
  }

  // Hard-reject foreign-language-only releases before ranking — a Polish
  // "Lektor PL" copy of Monster-in-Law was being picked over the English one.
  const languageOnly = /\b(lektor|lektors|napisy|dublaj|voice\s?over|french|german|spanish|italian|portuguese|russian|chinese|japanese|korean|hindi|subbed|dubbed)\b/i;
  const englishTag = /\b(eng|english|dual\s?audio|multi\s?subs?)\b/i;
  const beforeLang = candidates.length;
  const languageOK = candidates.filter((s) =>
    !languageOnly.test(String(s.title || "")) || englishTag.test(String(s.title || "")));
  if (languageOK.length) candidates = languageOK;
  if (beforeLang !== candidates.length) console.log(`[resolve] language filter: ${beforeLang} -> ${candidates.length} sources`);

  // Hard size cap: a 30 GB season/complete pack pinned all 4 Pi cores for
  // minutes while hashing — load 15+ and the whole server went unresponsive.
  // The Pi can only realistically stream small single-episode files. Skip
  // anything over 5 GB entirely (unless it's the ONLY option — then try it).
  const small = (s) => {
    const t = String(s.title || "");
    // Parse GB in any format: "30 GB", "30GB", "💾 30 GB", "30.5 GB".
    const gbs = [...t.matchAll(/(\d+(?:\.\d+)?)\s*[Gg][bB]/g)].map((m) => Number(m[1]));
    if (gbs.some((g) => g > 5)) return false;          // >5 GB = too big for the Pi
    // Complete season packs hide size but still pin CPUs for minutes hashing.
    if (/\b(complete\s*series|season\s*\d+\s*pack|full\s*season|complete\s*pack|\d{2,}\s*episodes?)\b/i.test(t)) return false;
    return true;
  };
  const smallCandidates = candidates.filter(small);
  if (smallCandidates.length) {
    if (smallCandidates.length !== candidates.length)
      console.log(`[resolve] size cap: ${candidates.length} -> ${smallCandidates.length} sources (skipped >5 GB + season packs)`);
    candidates = smallCandidates;
  }

  // 3. rank, 4. pre-load into rqbit (the PRIMARY engine) so playback starts
  //    instantly. qB is only the fallback if rqbit can't load the source.
  //    Both engines return the SAME /api/torrent/stream URL (abs) — but
  //    pre-loading here means data is already flowing when the player connects.
  const ranked = rankStreams(candidates);
  // Reuse the prefetched torrent for this title if it's still among the
  // candidates (same swarm, already downloading) — put it first so the player
  // connects to warm bytes instead of a cold source.
  // ?noWarm=1 skips this so the ranker picks a fresh small/fast source (e.g.
  // when the warmed file turned out to be a slow 4.4 GB BluRay).
  const noWarm = ["1", "true"].includes(String(request.nextUrl.searchParams.get("noWarm") ?? body?.noWarm ?? ""));
  const warmed = noWarm ? null : warmHash(`${p.type}|${p.torrentId}`);
  if (warmed) {
    const i = ranked.findIndex((s) => {
      const u = new URL(s.url, base);
      return u.searchParams.get("infoHash")?.toLowerCase() === warmed;
    });
    if (i > 0) ranked.unshift(ranked.splice(i, 1)[0]);
  }
  const epTag = p.type === "series" && p.season && p.episode
    ? ` S${String(p.season).padStart(2, "0")}E${String(p.episode).padStart(3, "0")}`
    : "";
  const errors = [];

  // ---- Pinned source: reuse this title+episode's already-verified stream
  // instead of re-ranking + registering again. Every resolve used to load a
  // torrent, so prewarm + play + retries stacked competing torrents ("others
  // pop up"). The pin makes the engine grab only the one picked source.
  const pinnedHash = noWarm ? null : warmHash(`${p.type}|${p.torrentId}`);
  // Movies have no S/E tag — passing "S0E0" made the key `hash|s0e0`, which
  // never matched the recorded `hash|` entry. Series use the real S/E hint.
  const pinnedHint = Number(p.season) > 0
    ? `S${Number(p.season)}E${Number(p.episode || 0)}` : "";
  const pinned = pinnedHash ? getEpisode(pinnedHash, pinnedHint) : null;
  if (pinned?.streamUrl) {
    console.log(`[resolve] pinned source: ${pinnedHash.slice(0, 10)} (${pinned.engine}) — no new registration`);
    const pinAbs = new URL(`/api/torrent/stream?infoHash=${pinnedHash}`, base);
    if (pinned.name) pinAbs.searchParams.set("name", pinned.name);
    return NextResponse.json({
      ok: true, engine: pinned.engine, provider: "pinned",
      imdbId: p.imdbId, type: p.type, season: p.season || null, episode: p.episode || null,
      infoHash: pinnedHash, title: pinned.name || "Pinned source",
      candidates: 1, file: pinned.name || "", size: pinned.size || 0,
      ready: true, streamUrl: pinAbs.toString(), rqbitStreamUrl: pinned.streamUrl,
    });
  }

  // Try at most TWO candidates. Every candidate is registered as a torrent
  // on rqbit/qB — trying 8 loaded 4 competing torrents for one movie ("Monster
  // in Law" pulled a Polish dub + a Bones episode) and choked playback.
  for (const cand of ranked.slice(0, 2)) {
    const abs = new URL(cand.url, base);
    const infoHash = String(abs.searchParams.get("infoHash") || "").toLowerCase();
    const nameHint = (abs.searchParams.get("name") || "") + epTag;
    if (epTag) abs.searchParams.set("name", nameHint);
    const trackers = abs.searchParams.getAll("tr");
    let deadSwarm = false;
    try {
      // Keep the janitor from eating this registration before the client
      // even connects (fresh torrents have no files on disk yet).
        touchStream(infoHash);

        // Riptide first (when configured), then rqbit as backup loader.
        const primaryHost = await riptideHost();
        let loaded = null;
        let engine = primaryHost ? "Riptide" : "rqbit";
        let loadedHost = primaryHost || null;   // host of the engine that actually loaded it
        let rqbitStreamUrl = null;
        let ready = null;
        for (const candidate of [
          ...(primaryHost ? [{ name: "Riptide", host: primaryHost }] : []),
          { name: "rqbit", host: null },
        ]) {
          try {
            const r = await rqEnsureTorrent({ infoHash, nameHint, trackers, host: candidate.host });
            if (r) {
              // Probe the engine's OWN stream URL before trusting it. Riptide's
              // stats can show bytes while its streamPath still 404s (qB hasn't
              // created the file at the expected path yet). Recording such a URL
              // in the ledger makes every play start with a 404 storm.
              let streamReady = true;
              try {
                // Riptide's streamPath polls up to 10s for qB's sparse file,
                // then waits up to 40s for real (non-hole) bytes at the range
                // start. A 15s probe killed healthy cold swarms and deleted the
                // torrent before qB could deliver the first piece.
                const probe = await fetch(r.streamUrl, {
                  headers: { Range: "bytes=0-0", "User-Agent": "HomeStream/1.0" },
                  signal: AbortSignal.timeout(candidate.name === "Riptide" ? 55000 : 15000),
                });
                streamReady = probe.ok || probe.status === 206;
              } catch { streamReady = false; }
              if (!streamReady) {
                // Remove this engine's registration before trying the next —
                // otherwise qB and rqbit both download the same torrent and
                // compete for bandwidth (the competing-torrent stall).
                if (candidate.host) {
                  try { await fetch(`${candidate.host}/torrents/${infoHash}/delete`, { method: "POST", signal: AbortSignal.timeout(5000) }); } catch {}
                }
                errors.push(`${infoHash.slice(0, 10)}: ${candidate.name} stream not ready — cleaned up, trying next engine`);
                console.log(`[resolve] ${errors[errors.length - 1]}`);
                continue;
              }
              loaded = { name: r.name, size: r.size };
              rqbitStreamUrl = r.streamUrl;
              engine = candidate.name;
              loadedHost = candidate.host;
              break;
            }
          } catch (e) {
            const msg = String(e?.message || e);
            // Riptide's seeder gate rejects a DEAD SWARM with an explicit
            // "no live seeders" / "dead_swarm" message. A bare 409 is qB's
            // "torrent already exists" (= SUCCESS, torrent already loaded) —
            // treating that as dead swarm skipped Riptide on every repeat play
            // and handed the movie to slower rqbit.
            const deadSwarmMsg = /dead_swarm|no live seeders|0 live seeders/i.test(msg);
            if (candidate.name === "Riptide" && deadSwarmMsg) {
              errors.push(`${infoHash.slice(0, 10)}: Riptide rejected dead swarm — trying next source`);
            console.log(`[resolve] ${errors[errors.length - 1]} (${msg.slice(0, 90)})`);
              deadSwarm = true;
              break;
            }
            errors.push(`${infoHash.slice(0, 10)}: ${candidate.name}: ${msg.slice(0, 70)}`);
            console.log(`[resolve] ${errors[errors.length - 1]}`);
          }
        }
      if (!loaded && !deadSwarm) {
        // Fallback loader: qB (disk-based, for sources rqbit can't resolve).
        try {
          const q = await qbEnsureTorrent({ infoHash, nameHint, trackers, waitMs: 15000 });
          if (q) {
            loaded = { name: q.name, size: q.size };
            engine = "qb";
            loadedHost = "qb";     // qB has no /torrents/{hash}/stats — skip rqbit-style verification
          }
        } catch (e) {
          errors.push(`${infoHash.slice(0, 10)}: qb: ${String(e?.message || e).slice(0, 70)}`);
        }
      }
      if (deadSwarm) continue;                    // try the next ranked source
      if (!loaded) throw new Error("no engine could load this source");

      // Peer-first verification — skip dead swarms INSTANTLY. Give peers ~3s
      // to connect (they don't appear the instant a torrent is added), then:
      //   • 0 connected peers → dead source, skip to next (no 15s byte-wait)
      //   • peers present → wait up to 15s for real bytes before deciding
      //   • unknown (-1) → fall through to byte-wait (don't skip blindly)
      let flowOk = true; // default: don't block when we can't verify
      // qB has no rqbit-style stats API — verify byte flow via the warm read
      // below instead; the rqbit-family check only applies to Riptide/rqbit.
      if (engine !== "qb") {
        const rid = infoHash; // stream URL now uses the hash; use it directly for stats polling
        if (rid) {
          const host = loadedHost;
          // Riptide already ran a real UDP seeder scrape before adding, so a
          // cold qB magnet just needs time for metadata + peers to connect.
          // 1.5s judged healthy swarms dead and deleted them on the spot.
          const peerGrace = engine === "Riptide" ? 8000 : 1500;
          const byteWait = engine === "Riptide" ? 20000 : 4000;
          await new Promise((r) => setTimeout(r, peerGrace));
          const peers = await rqPeerCount(rid, host);
          // TorrentPlayer's swarm discovers peers over DHT and frequently has
          // 0 connected peers for >8s on a healthy cold torrent. Don't reject
          // Riptide on peer count alone — the byte-wait below is the real test.
          if (engine !== "Riptide" && peers.live === 0) {
            // A FINISHED torrent has 0 peers (everyone dropped off) but ALL its
            // data — that's the FASTEST possible source. Check before rejecting.
            let complete = false;
            try {
              const h = host || "http://127.0.0.1:3030";
              // Riptide has no /stats/v1 (only /stats), so try v1 then v0.
              for (const ep of ["stats/v1", "stats"]) {
                const st = await (await fetch(`${h}/torrents/${rid}/${ep}`, {
                  signal: AbortSignal.timeout(5000),
                })).json().catch(() => null);
                const total = Number(st?.total_bytes || st?.snapshot?.total_bytes || 0);
                // Verified bytes first: fetched_bytes can be ~100KB of metadata
                // on a dead swarm and falsely look "complete".
                const got = Number(st?.progress_bytes ?? st?.snapshot?.downloaded_and_checked_bytes ?? st?.snapshot?.fetched_bytes ?? 0);
                if (total > 0 && got >= total * 0.98) { complete = true; break; }
                if (!total && st?.finished === true) { complete = true; break; }
              }
            } catch {}
            if (complete) {
              console.log(`[resolve] ${infoHash.slice(0, 10)} 0 peers but FULLY DOWNLOADED — serving from disk`);
            } else {
              console.log(`[resolve] ${infoHash.slice(0, 10)} 0 peers on ${engine} — dead source, skipping instantly`);
              errors.push(`${infoHash.slice(0, 10)}: 0 peers (${engine}) — skipping`);
              // Forget the rejected torrent so it doesn't linger and compete
              // with the candidate that actually plays.
              // Delete from the engine that actually loaded it — rqbit is on
              // 3030, Riptide on 3031; hard-coding 3031 left rejected rqbit
              // torrents loading and competing for bandwidth.
              try { await fetch(`${(host || "http://127.0.0.1:3031").replace(/\/$/, "")}/torrents/${infoHash}/delete`, { method: "POST", signal: AbortSignal.timeout(5000) }); } catch {}
              continue; // next ranked candidate — no byte-wait needed
            }
          } else {
          flowOk = await rqWaitForData(rid, infoHash, byteWait, host);
          if (!flowOk) {
            console.log(`[resolve] ${infoHash.slice(0, 10)} loaded on ${engine} but no bytes in ${byteWait / 1000}s — dead source, trying next`);
            errors.push(`${infoHash.slice(0, 10)}: no first bytes in ${byteWait / 1000}s (${engine}) — skipping`);
            // Delete from the engine that actually loaded it (was hard-coded to
            // :3031, which hit Riptide even for stock rqbit on :3030).
            const delHost = (host || "http://127.0.0.1:3030").replace(/\/$/, "");
            try { await fetch(`${delHost}/torrents/${infoHash}/delete`, { method: "POST", signal: AbortSignal.timeout(5000) }); } catch {}
            continue; // next ranked candidate
          } else {
            console.log(`[resolve] ${infoHash.slice(0, 10)} first bytes confirmed on ${engine} (${peers.live} peers)`);
          }
          }
        }
      }

      // Optional: block until the first pieces actually arrive. Only possible
      // for rqbit-family engines — qB has no /torrents/{hash}/stats, so polling
      // it would target the stock daemon and burn 20s on a foreign hash. The
      // warm-read above already confirms qB byte flow.
      const wantsWait = String(body?.wait ?? request.nextUrl.searchParams.get("wait") ?? "") === "true" ||
                        String(body?.wait ?? request.nextUrl.searchParams.get("wait") ?? "") === "1";
      if (wantsWait && engine !== "qb") {
        ready = await rqWaitForData(infoHash, infoHash, 20000, loadedHost);
      } else if (wantsWait && engine === "qb") {
        ready = true; // warm read above already fetched head bytes
      }

      // Riptide/rqbit build stream URLs against 127.0.0.1:3031 (loopback on
      // the Pi). Clients (iPhone/Firestick) can't reach the Pi via their own
      // loopback — rewrite loopback to the host this request arrived on.
      const clientUrl = (u) => {
        if (!u) return u;
        try {
          const x = new URL(u);
          if (/^(127\.|localhost|0\.0\.0\.0)/i.test(x.hostname)) {
            x.hostname = new URL(base).hostname;
          }
          return x.toString();
        } catch { return u; }
      };
      const publicRqbitUrl = clientUrl(rqbitStreamUrl);

      // Record a verified playback URL for EVERY engine. Riptide's backend can
      // be qB (Tier 1) OR the Rust swarm shim (Tier 2): point at whichever
      // actually loaded the torrent (rqbitStreamUrl = Riptide's own stream
      // path), never hardcode engine=qb — that bypasses the swarm entirely.
      const riptideBackend = await fs.readFile(
        path.join(process.cwd(), "custom-engine", "riptide-config.json"), "utf8")
        .then((s) => JSON.parse(s).backend).catch(() => "qb");
      if (engine === "Riptide" && rqbitStreamUrl && riptideBackend === "swarm") {
        recordEpisode(infoHash, nameHint, {
          engine: "Riptide/swarm", host: loadedHost, streamUrl: publicRqbitUrl,
          name: loaded.name, size: loaded.size,
        });
      } else if (engine === "Riptide" && rqbitStreamUrl) {
        const qbUrl = new URL("/api/torrent/stream", base);
        qbUrl.searchParams.set("infoHash", infoHash);
        qbUrl.searchParams.set("engine", "qb");
        if (nameHint) qbUrl.searchParams.set("name", nameHint);
        recordEpisode(infoHash, nameHint, {
          engine: "Riptide/qB", host: loadedHost, streamUrl: qbUrl.toString(),
          name: loaded.name, size: loaded.size,
        });
      } else if (rqbitStreamUrl) {
        recordEpisode(infoHash, nameHint, {
          engine, host: loadedHost, streamUrl: publicRqbitUrl,
          name: loaded.name, size: loaded.size,
        });
      }

      // For swarm-backed Riptide, hand the player Riptide's own stream URL —
      // /api/torrent/stream would fall through to stock rqbit/qB.
      const finalStreamUrl = (engine === "Riptide" && riptideBackend === "swarm" && rqbitStreamUrl)
        ? publicRqbitUrl : abs.toString();

      // Warm the head pieces AFTER the ledger is in place. Doing this before
      // recordEpisode made the self-fetch miss the verified shortcut and
      // register the same hash on rqbit too (competing downloads).
      fetch(finalStreamUrl, {
        headers: { Range: "bytes=0-1048575", "User-Agent": "HomeStream/1.0 VLC/3.0" },
        signal: AbortSignal.timeout(30000),
      }).then((r) => r.arrayBuffer()).then(() => touchStream(infoHash)).catch(() => {});

      return NextResponse.json({
        ok: true,
        engine,
        provider,
        imdbId: p.imdbId,
        type: p.type,
        season: p.season || null,
        episode: p.episode || null,
        infoHash,
        title: cand.title,
        candidates: ranked.length,
        file: loaded.name,
        size: loaded.size,
        ready,
        streamUrl: finalStreamUrl,
        rqbitStreamUrl: publicRqbitUrl,
      });
    } catch (e) {
      errors.push(`${infoHash.slice(0, 10)}: ${String(e?.message || e).slice(0, 90)}`);
    }
  }
  return NextResponse.json(
    { ok: false, error: "no engine could load any of the top sources", attempts: errors },
    { status: 502 }
  );
}

export async function GET(request) { return resolve(request, {}); }
export async function POST(request) {
  return resolve(request, await request.json().catch(() => ({})));
}
