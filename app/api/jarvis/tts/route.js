import { NextResponse } from "next/server";
import { jarvisConfig } from "@/lib/jarvis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Jarvis replies are formulaic ("I've started playing X on the TV"). Cache
// generated audio so a repeated command speaks instantly instead of paying
// another ~2s of CPU synthesis on the Pi.
const g = globalThis;
if (!g.__hsTtsCache) g.__hsTtsCache = new Map(); // text → { audio, at }
const TTS_TTL = 60 * 60 * 1000;

/**
 * POST /api/jarvis/tts  { text: "I've started playing ESPN on the TV." }
 * Returns MP3 audio in Jarvis's Eleven Labs voice. The API key stays on the
 * Pi — the iPhone only ever sees the generated audio, never the key.
 */
export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  // Long markdown replies ("* **Category:** A, B, C") made synthesis take
  // 25s+ — past the iPhone's fetch timeout — so it fell back to the iOS voice
  // and Jarvis sounded "different". Speak only a short, clean version; the
  // full reply stays visible in the HUD.
  const cleaned = String(body?.text || "")
    .replace(/[*_`#>+~|\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
  // Speak only the leading sentence (two if the first is very short) — the
  // full answer stays on screen. 240 chars still cost ~16s on the Pi CPU.
  const parts = cleaned.match(/[^.!?]+[.!?]*/g) || [cleaned];
  let text = (parts[0] || "").trim();
  if (text.length < 40 && parts[1]) text = `${text} ${parts[1].trim()}`;
  text = text.slice(0, 160);
  if (!text) return NextResponse.json({ error: "Provide text" }, { status: 400 });

  const cacheKey = text.toLowerCase().replace(/\s+/g, " ").trim();
  const cached = g.__hsTtsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TTS_TTL) {
    return new Response(cached.audio, {
      headers: { "Content-Type": cached.type, "Cache-Control": "no-store", "X-TTS-Cache": "hit" },
    });
  }

  const cfg = await jarvisConfig();

  // 1. Local Kyutai Pocket TTS (free, runs on the Pi with the cloned voice).
  try {
    const local = await fetch(`${String(cfg.pockettts.base).replace(/\/$/, "")}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ text }),
      signal: AbortSignal.timeout(30000),
    });
    if (local.ok) {
      const audio = await local.arrayBuffer();
      if (audio.byteLength > 1000) {
        const type = local.headers.get("content-type") || "audio/wav";
        console.log(`[jarvis-tts] local Pocket TTS: ${audio.byteLength} bytes`);
        g.__hsTtsCache.set(cacheKey, { audio: Buffer.from(audio), type, at: Date.now() });
        if (g.__hsTtsCache.size > 100) g.__hsTtsCache.delete(g.__hsTtsCache.keys().next().value);
        return new Response(audio, { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
      }
    }
  } catch (e) {
    console.log(`[jarvis-tts] local TTS unavailable (${String(e?.message || e).slice(0, 60)}) — trying Eleven Labs`);
  }

  // 2. Eleven Labs fallback (exact voice, subject to free-tier allowance).
  const el = cfg.elevenlabs;
  if (!el.apiKey || !el.voiceId) {
    return NextResponse.json({ error: "No TTS backend available (local Pocket TTS offline, Eleven Labs not configured)" }, { status: 503 });
  }

  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(el.voiceId)}`, {
      method: "POST",
      headers: {
        "xi-api-key": el.apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: el.model,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) {
      const detail = (await r.text().catch(() => "")).slice(0, 150);
      console.error(`[jarvis-tts] Eleven Labs HTTP ${r.status}: ${detail}`);
      return NextResponse.json({ error: `Eleven Labs HTTP ${r.status}: ${detail}` }, { status: 502 });
    }
    const audio = await r.arrayBuffer();
    console.log(`[jarvis-tts] Eleven Labs generated ${audio.byteLength} bytes for ${text.length} chars`);
    g.__hsTtsCache.set(cacheKey, { audio: Buffer.from(audio), type: "audio/mpeg", at: Date.now() });
    if (g.__hsTtsCache.size > 100) g.__hsTtsCache.delete(g.__hsTtsCache.keys().next().value);
    return new Response(audio, {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (e) {
    return NextResponse.json({ error: `TTS failed: ${String(e?.message || e).slice(0, 120)}` }, { status: 502 });
  }
}
