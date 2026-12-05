import { NextResponse } from "next/server";
import { jarvisConfig } from "@/lib/jarvis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/jarvis/tts  { text: "I've started playing ESPN on the TV." }
 * Returns MP3 audio in Jarvis's Eleven Labs voice. The API key stays on the
 * Pi — the iPhone only ever sees the generated audio, never the key.
 */
export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const text = String(body?.text || "").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 1000);
  if (!text) return NextResponse.json({ error: "Provide text" }, { status: 400 });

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
        console.log(`[jarvis-tts] local Pocket TTS: ${audio.byteLength} bytes`);
        return new Response(audio, {
          headers: { "Content-Type": local.headers.get("content-type") || "audio/wav", "Cache-Control": "no-store" },
        });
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
    console.log(`[jarvis-tts] generated ${audio.byteLength} bytes for ${text.length} chars`);
    return new Response(audio, {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (e) {
    return NextResponse.json({ error: `TTS failed: ${String(e?.message || e).slice(0, 120)}` }, { status: 502 });
  }
}
