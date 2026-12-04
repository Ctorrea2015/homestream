import { NextResponse } from "next/server";
import { jarvisConfig, JARVIS_TOOLS, runTool } from "@/lib/jarvis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/jarvis  { command: "Jarvis, play Fear Factor" }
 *
 * Gemini parses the natural-language command and calls one or more SAFE tools
 * (play_movie / projector_power / firetv_play). The function-call loop runs
 * until Gemini gives a final text answer. Tool results are returned so the
 * iPhone app can show what actually happened.
 */
export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const command = String(body?.command || "").trim().slice(0, 500);
  if (!command) return NextResponse.json({ error: "Provide a command" }, { status: 400 });

  const cfg = await jarvisConfig();
  // Build stream URLs for the device that asked (Tailscale IP for iPhone,
  // LAN IP for TV) — never 127.0.0.1, which the client can't reach.
  const reqHost = request.headers.get("host") || "";
  if (reqHost) cfg.serverBase = `http://${reqHost}`;
  if (!cfg.apiKey) {
    return NextResponse.json({
      error: "Gemini API key not configured — set GEMINI_API_KEY env or .data/jarvis.json",
    }, { status: 503 });
  }

  let GoogleGenAI;
  try {
    ({ GoogleGenAI } = await import("@google/genai"));
  } catch {
    return NextResponse.json({ error: "@google/genai not installed — run npm install on the Pi" }, { status: 503 });
  }

  try {
    const ai = new GoogleGenAI({ apiKey: cfg.apiKey });
    // Conversation history for the function-calling loop.
    const contents = [{ role: "user", parts: [{ text: command }] }];
    const toolCalls = [];
    const steps = [];

    for (let turn = 0; turn < 6; turn++) {
      const res = await ai.models.generateContent({
        model: cfg.model,
        contents,
        config: { tools: JARVIS_TOOLS },
      });
      const cand = res?.candidates?.[0];
      const parts = cand?.content?.parts || [];
      const calls = parts.filter((p) => p.functionCall);
      const text = parts.filter((p) => p.text).map((p) => p.text).join("\n").trim();

      if (!calls.length) {
        return NextResponse.json({
          ok: true, reply: text || "Done.", steps, toolCalls,
        });
      }

      // Record the model's function-call turn, then append results as a user turn.
      contents.push({ role: "model", parts: calls.map((c) => ({ functionCall: c.functionCall })) });
      const responses = [];
      for (const c of calls) {
        const { name, args } = c.functionCall;
        console.log(`[jarvis] tool ${name} ${JSON.stringify(args || {}).slice(0, 160)}`);
        const result = await runTool(name, args || {}, cfg);
        toolCalls.push({ name, args: args || {}, result });
        steps.push({ name, ok: !!result.ok, detail: result.error || result.output || "" });
        responses.push({
          functionResponse: {
            name,
            response: { ok: !!result.ok, ...result },
          },
        });
      }
      contents.push({ role: "user", parts: responses });
    }
    return NextResponse.json({
      ok: true, reply: "I ran your request but hit the step limit.", steps, toolCalls,
    });
  } catch (e) {
    console.error("[jarvis] error:", String(e?.stack || e).slice(0, 400));
    return NextResponse.json({ error: String(e?.message || e).slice(0, 200) }, { status: 500 });
  }
}

export async function GET() {
  const cfg = await jarvisConfig();
  return NextResponse.json({
    name: "Jarvis",
    configured: !!cfg.apiKey,
    model: cfg.model,
    tools: ["play_movie", "projector_power", "firetv_play"],
    broadlink: cfg.broadlink.enabled,
    firetv: cfg.firetv.enabled && !!cfg.firetv.host,
  });
}
