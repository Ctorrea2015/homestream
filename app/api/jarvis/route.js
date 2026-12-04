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
    // Fallback chain: if the primary model is overloaded (503 UNAVAILABLE),
    // try lighter models automatically instead of going silent.
    const models = [cfg.model, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite-preview"]
      .filter((m, i, a) => m && a.indexOf(m) === i);
    let activeModel = models[0];

    for (let turn = 0; turn < 6; turn++) {
      let res = null;
      let genError = null;
      for (const model of models) {
        try {
          res = await ai.models.generateContent({
            model, contents, config: { tools: JARVIS_TOOLS },
          });
          activeModel = model;
          break;
        } catch (e) {
          const msg = String(e?.message || e);
          genError = msg;
          if (/503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|QUOTA|quota|high demand|overload|rate limit/i.test(msg)) {
            console.log(`[jarvis] model ${model} unavailable/quota (${msg.slice(0, 80)}), trying next`);
            continue; // try fallback model
          }
          throw e; // non-overload error — don't mask it
        }
      }
      if (!res) {
        return NextResponse.json({ error: `All models unavailable: ${genError?.slice(0, 150)}` }, { status: 503 });
      }
      const cand = res?.candidates?.[0];
      const parts = cand?.content?.parts || [];
      const calls = parts.filter((p) => p.functionCall);
      const text = parts.filter((p) => p.text).map((p) => p.text).join("\n").trim();

      if (!calls.length) {
        return NextResponse.json({
          ok: true, reply: text || "Done.", steps, toolCalls,
        });
      }

      // Gemini 3.x requires the model's ORIGINAL parts (with thoughtSignature)
      // to be passed back verbatim — rebuilding just {functionCall} makes the
      // next turn fail with "function call is missing a thought_signature".
      contents.push({ role: "model", parts });
      const responses = [];
      for (const c of calls) {
        const { name, args } = c.functionCall;
        console.log(`[jarvis] tool ${name} ${JSON.stringify(args || {}).slice(0, 160)}`);
        const result = await runTool(name, args || {}, cfg);
        toolCalls.push({ name, args: args || {}, result });
        steps.push({ name, ok: !!result.ok, detail: result.error || result.output || "" });
        const respPart = {
          functionResponse: {
            name,
            response: { ok: !!result.ok, ...result },
          },
        };
        // The signature must also ride on the function-response part.
        if (c.thoughtSignature) respPart.thoughtSignature = c.thoughtSignature;
        responses.push(respPart);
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
