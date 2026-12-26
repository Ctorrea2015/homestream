import { NextResponse } from "next/server";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { jarvisConfig, JARVIS_TOOLS, runTool, ollamaChat, ollamaDescribeImage, ollamaText, ollamaTranslate } from "@/lib/jarvis";
import { phoneActionFromCommand, summarizePhoneOutput, parseApprovalCommand, parsePhoneBatch, phoneAgentStatus, pendingApprovals, denyApproval, getApproval } from "@/lib/phoneAgent.js";
import { startReelWatcher, stopReelWatcher, watcherStatus } from "@/lib/reelWatcher.js";
import { startPhoneLoop, stopPhoneLoop, loopStatus } from "@/lib/phoneLoops.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ASSISTANT_NAME = "Missy";
const SYSTEM_PROMPT =
  `You are ${ASSISTANT_NAME}, the voice assistant for HomeStream. ` +
  `Voice: like Missy Cooper from Young Sheldon — dry, sassy, a little sarcastic, ` +
  `and mildly unimpressed, but helpful. Short replies, no fluff, no cheerleading. ` +
  `A little eye-roll humor is welcome ("Alright, we're watching X. Don't complain to me if you get bored."). ` +
  `Your replies are read aloud, so keep them punchy. ` +
  `If asked who you are, say you are ${ASSISTANT_NAME}. ` +
  `CRITICAL: if the user says "season", "episode", "S01E01" or similar, it is a TV SHOW — ` +
  `always call play_movie with season/episode. NEVER call play_channel for a title with an episode number ` +
  `(a 24/7 IPTV channel is NOT the requested episode). ` +
  `Use firetv_play ONLY to cast a specific movie/channel that a play_movie or play_channel tool just resolved. ` +
  `For play, pause, stop, rewind, forward, volume, home or back on whatever is ALREADY on the TV, use firetv_control. ` +
  `Never call firetv_play without a real streamUrl from a play tool. ` +
  `On the phone: look first (screenshot or elements), prefer tapping by text, add then:'elements' or then:'screenshot' to confirm, and use batch for multi-step tasks. ` +
  `Never pay, delete, send, or change account/privacy settings without the user's approval. ` +
  `If a phone tool result carries a live user redirection from the control page, follow it instead of the original instruction.`;

/** Translate a model reply into Spanish when the user spoke Spanish, so
 *  Missy replies in the same language. English commands pass through. */
async function localizeReply(text, cfg, spokeSpanish) {
  if (!spokeSpanish || !text) return text;
  return ollamaTranslate(text, "Spanish", cfg.ollama.base, cfg.ollama.model).catch(() => text);
}

/** System prompt with a language hint. Missy replies in the language spoken. */
function systemPrompt(language) {
  const hint = /spanish|es-/i.test(String(language || ""))
    ? ` The user may speak in English OR Spanish. Understand both. REPLY in whichever language the user just used.`
    : ` The user speaks English. Always reply in English.`;
  return SYSTEM_PROMPT + hint;
}

// "on the TV / Firestick / cast it" must ALWAYS launch on the Fire TV.
// Gemini 3.x sometimes calls play_channel and then just narrates "playing on
// the TV" without ever calling firetv_play — so enforce it here instead of
// trusting the model to chain the two tools.
const TV_CUE = /\b(on|to|onto|for)\s+(the\s+)?(tv|telly|television|fire\s?tv|fire\s?stick|firestick|big\s+screen)\b|\bcast\b|\bfire\s?stick\b/i;

// "open Netflix / YouTube / Plex on the Fire TV" must launch the APP, not
// send a media key. Small local models routinely call firetv_control "play".
const APP_CUE = /\b(open|launch|start|go to|switch to)\s+(netflix|youtube|plex|vlc|hulu|disney|disney\+|prime|prime video|homestream)\b/i;

// "Samsung TV" commands must route to the tv_control IR tool deterministically
// — the tiny local model frequently answers without calling any tool.
const SAMSUNG_CUE = /\b(samsung\s*(tv|television)|tv\s*volume)\b/i;
async function ensureSamsungTV(command, toolCalls, steps, cfg) {
  if (!SAMSUNG_CUE.test(String(command || ""))) return;
  if (toolCalls.some((t) => t.name === "tv_control")) return;
  const raw = String(command || "").toLowerCase();
  let action = null;
  if (/\b(channel\s*up|ch\s*up|next\s*channel)\b/.test(raw)) action = "channel_up";
  else if (/\b(channel\s*down|ch\s*down|prev(ious)?\s*channel)\b/.test(raw)) action = "channel_down";
  else if (/\b(volume\s*up|vol\s*up|louder)\b/.test(raw)) action = "volume_up";
  else if (/\b(volume\s*down|vol\s*down|quieter)\b/.test(raw)) action = "volume_down";
  else if (/\bmute\b/.test(raw)) action = "mute";
  else if (/\b(source|input)\b/.test(raw)) action = "source";
  else if (/\b(turn\s*(it\s*)?(on|off)|power)\b/.test(raw)) action = "power";
  if (!action) return;
  try {
    const result = await runTool("tv_control", { action }, cfg);
    toolCalls.push({ name: "tv_control", args: { action }, result });
    steps.push({ name: "tv_control", ok: !!result.ok, detail: result.error || result.output || "" });
    console.log(`[jarvis] enforced samsung tv ${action} (${result.ok ? "ok" : "failed"})`);
  } catch (e) {
    toolCalls.push({ name: "tv_control", args: { action }, result: { ok: false } });
  }
}

// "on the projector" must route to the HomeStream app on the projector via the
// command channel — not to the Fire TV (TV_CUE doesn't match "projector").
const PROJECTOR_CUE = /\bprojector\b/i;
// "play" alone is ambiguous: "play the projector" = resume, but "play Titanic
// on the projector" = a play request. Only the unambiguous control verbs are
// matched here; "play" is handled by checking whether a title exists below.
const PROJECTOR_CONTROL = /\b(pause|resume|stop|rewind|forward|fast\s*forward)\b/i;
async function ensureProjector(command, toolCalls, steps, cfg) {
  const rawCmd = String(command || "");
  if (!PROJECTOR_CUE.test(rawCmd)) return;
  // A power/state-report command is handled elsewhere — never a playback cmd.
  if (/\b(turn|power|switch)\s+(it\s+)?(on|off)\b|\bprojector\s+(is|'s)\s+(on|off)\b/i.test(rawCmd)) return;
  if (toolCalls.some((t) => t.name === "projector_cmd")) return; // already done

  // Does this command carry a title to play? Strip the assistant name, cue
  // words, and "on the projector" — if anything meaningful remains, it's a
  // play request, not a bare control.
  const title = titleFromCommand(rawCmd, toolCalls)
    .replace(/\b(on|to|onto)\s+(the\s+)?projector\b/gi, "")
    .replace(/\bthe\s+projector\b/gi, "")
    .trim();

  // Unambiguous control verb with no title => control command.
  const cm = PROJECTOR_CONTROL.exec(rawCmd);
  // "play the projector" / "resume the projector" (no title) also means resume.
  const playResume = !title && /\b(play|resume)\b/i.test(rawCmd);
  if ((cm && !title) || playResume) {
    const raw = (cm ? cm[1] : "resume").toLowerCase().replace(/\s+/g, "_");
    const value = raw === "resume" ? "play" : (raw === "fast_forward" ? "forward" : raw);
    try {
      const result = await runTool("projector_cmd", { action: "control", value }, cfg);
      toolCalls.push({ name: "projector_cmd", args: { action: "control", value }, result });
      steps.push({ name: "projector_cmd", ok: !!result.ok, detail: result.error || result.output || "" });
      console.log(`[jarvis] projector control ${value} (${result.ok ? "ok" : "failed"})`);
    } catch (e) {
      toolCalls.push({ name: "projector_cmd", args: { action: "control", value }, result: { ok: false } });
    }
    return;
  }

  // Play request on the projector: resolve a real stream URL first.
  if (/\b(play|watch|put on)\b/i.test(rawCmd)) {
    let played = toolCalls.find((t) =>
      (t.name === "play_movie" || t.name === "play_channel" || t.name === "play_team") &&
      t.result?.ok && t.result?.streamUrl);
    if (!played && title) {
        try {
          const result = await runTool("play_movie", { title, type: "movie" }, cfg, command);
          toolCalls.push({ name: "play_movie", args: { title, type: "movie" }, result });
          steps.push({ name: "play_movie", ok: !!result.ok, detail: result.error || "" });
          if (result.ok && result.streamUrl) played = { result };
        } catch (e) {
          console.error(`[jarvis] projector play resolve failed: ${String(e).slice(0, 80)}`);
        }
        // A title like "ESPN" is a live channel, not a movie — fall back to
        // play_channel, which returns a real /api/iptv stream URL.
        if (!played) {
          try {
            const result = await runTool("play_channel", { name: title }, cfg, command);
            toolCalls.push({ name: "play_channel", args: { name: title }, result });
            steps.push({ name: "play_channel", ok: !!result.ok, detail: result.error || "" });
            if (result.ok && result.streamUrl) played = { result };
          } catch (e) {
            console.error(`[jarvis] projector channel resolve failed: ${String(e).slice(0, 80)}`);
          }
        }
      }
    if (played?.result?.streamUrl) {
      const title = played.result.title || played.result.name || "HomeStream";
      try {
        const result = await runTool("projector_cmd", { action: "play", url: played.result.streamUrl, title }, cfg);
        toolCalls.push({ name: "projector_cmd", args: { action: "play", url: played.result.streamUrl, title }, result });
        steps.push({ name: "projector_cmd", ok: !!result.ok, detail: result.error || result.output || "" });
        console.log(`[jarvis] projector play queued for "${title}" (${result.ok ? "ok" : "failed"})`);
      } catch (e) {
        toolCalls.push({ name: "projector_cmd", args: { action: "play" }, result: { ok: false } });
      }
    }
  }
}
async function ensureFireTVApp(command, toolCalls, steps, cfg) {
  if (!APP_CUE.test(String(command || ""))) return;
  if (toolCalls.some((t) => t.name === "firetv_app")) return; // already tried — no duplicate launches
  const m = APP_CUE.exec(String(command || ""));
  const raw = (m?.[2] || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const app = raw === "disneyplus" ? "disney" : raw === "primevideo" ? "prime" : raw;
  if (!app) return;
  try {
    const result = await runTool("firetv_app", { app }, cfg);
    toolCalls.push({ name: "firetv_app", args: { app }, result });
    steps.push({ name: "firetv_app", ok: !!result.ok, detail: result.error || result.output || "" });
    console.log(`[jarvis] enforced firetv_app ${app} (${result.ok ? "ok" : "failed"})`);
  } catch (e) {
    const result = { ok: false, error: String(e?.message || e).slice(0, 120) };
    toolCalls.push({ name: "firetv_app", args: { app }, result });
    steps.push({ name: "firetv_app", ok: false, detail: result.error });
  }
}

// Pull a title out of a spoken command when the model skipped play_movie.
function titleFromCommand(command, toolCalls) {
  const fake = toolCalls.find((t) => t.name === "firetv_play" && t.args?.title);
  if (fake) return String(fake.args.title);
  return String(command || "")
    .replace(/^\s*(hey\s+|ok\s+)?(missy|jarvis)\s*[,:]?\s*/i, "")
    .replace(/\b(please|can you|could you)\s*/gi, "")
    .replace(/\b(play|watch|start|put on|cast)\s*/i, "")
    .replace(/\b(on|to|onto)\s+(the\s+)?(tv|telly|television|fire\s?tv|fire\s?stick|firestick|big\s+screen)\b/gi, "")
    .replace(/[?.!,]+$/g, "")
    .trim();
}

async function ensureFireTV(command, toolCalls, steps, cfg) {
  if (!TV_CUE.test(String(command || ""))) return;
  // Control commands ("pause on the Firestick") are not play requests —
  // never fall back to play_movie with words like "pause the movie".
  if (toolCalls.some((t) => t.name === "firetv_control")) return;
  // A successful cast with a REAL HomeStream stream URL counts as done.
  if (toolCalls.some((t) => t.name === "firetv_play" && t.result?.ok &&
      /\/(api\/torrent\/stream|api\/iptv\/)/i.test(String(t.args?.streamUrl || "")))) return;
  let played = toolCalls.find((t) =>
    (t.name === "play_movie" || t.name === "play_channel" || t.name === "play_team") && t.result?.ok && t.result?.streamUrl);
  // Small models call play_channel for MOVIE titles ("play Madagascar on the
  // firestick" → a 24/7 movie channel). A generic IPTV channel is never the
  // right target for a title request — resolve the actual movie instead.
  if (played?.name === "play_channel") {
    const title = titleFromCommand(command, toolCalls);
    try {
      const movie = await runTool("play_movie", { title, type: "movie" }, cfg, command);
      toolCalls.push({ name: "play_movie", args: { title, type: "movie" }, result: movie });
      steps.push({ name: "play_movie", ok: !!movie.ok, detail: movie.error || "" });
      if (movie.ok && movie.streamUrl) played = { result: movie };
    } catch (e) {
      console.error(`[jarvis] movie correction failed: ${String(e).slice(0, 80)}`);
    }
  }
  // Local models often call firetv_play directly with an invented URL, never
  // resolving the movie. Do the real lookup here, then cast that stream.
  if (!played) {
    const title = titleFromCommand(command, toolCalls);
    if (title) {
      try {
        const result = await runTool("play_movie", { title, type: "movie" }, cfg, command);
        toolCalls.push({ name: "play_movie", args: { title, type: "movie" }, result });
        steps.push({ name: "play_movie", ok: !!result.ok, detail: result.error || "" });
        if (result.ok && result.streamUrl) played = { result };
      } catch (e) {
        console.error(`[jarvis] fallback play_movie failed: ${String(e).slice(0, 80)}`);
      }
    }
  }
  if (!played) return;
  const title = played.result.title || played.result.name || "HomeStream";
  try {
    const result = await runTool("firetv_play", { streamUrl: played.result.streamUrl, title }, cfg);
    toolCalls.push({ name: "firetv_play", args: { streamUrl: played.result.streamUrl, title }, result });
    steps.push({ name: "firetv_play", ok: !!result.ok, detail: result.error || result.output || "" });
    console.log(`[jarvis] enforced firetv_play for "${title}" (${result.ok ? "ok" : "failed"})`);
  } catch (e) {
    const result = { ok: false, error: String(e?.message || e).slice(0, 120) };
    toolCalls.push({ name: "firetv_play", args: { streamUrl: played.result.streamUrl, title }, result });
    steps.push({ name: "firetv_play", ok: false, detail: result.error });
  }
}

// "on my phone / iPhone" commands take a deterministic fast path for simple
// one-step and two-step utterances (the tiny local model can't be trusted with
// basic phone verbs), while compound tasks go to the model's full 18-tool set.
const PHONE_CUE = /\b(on|in|to)\s+(my|the)\s+(iphone|phone|apple\s*phone)\b|\bmy\s+(iphone|phone)\b/i;
const MAX_IMAGE_B64 = 6_000_000; // matches lib/iphoneMcp.js screenshot cap

function stripImages(result) {
  if (!result || typeof result !== "object") return result;
  const { images, ...rest } = result;
  return rest;
}

/** Pass the phone's screenshot as a Gemini multimodal part after a functionResponse. */
function visionParts(parts, images) {
  const img = Array.isArray(images) && images.find((i) => i?.data && i.data.length < MAX_IMAGE_B64);
  if (!img) return parts;
  return [...parts, { inlineData: { mimeType: img.mimeType || "image/jpeg", data: img.data } }];
}

async function runPhoneCommand(command, toolCalls, steps, cfg) {
  const parsed = parsePhoneBatch(command) || phoneActionFromCommand(command);
  if (!parsed) return null;
  const args = cfg?.phoneApproval ? { ...parsed, approve: cfg.phoneApproval } : parsed;
  try {
    const result = await runTool("phone", args, cfg, command);
    const images = Array.isArray(result?.images) ? result.images : [];
    toolCalls.push({ name: "phone", args: parsed, result: stripImages(result) });
    steps.push({ name: "phone", ok: !!result?.ok, detail: result?.error || result?.output || "" });
    return { ...result, images };
  } catch (e) {
    const fail = { ok: false, error: String(e?.message || e).slice(0, 160), images: [] };
    toolCalls.push({ name: "phone", args: parsed, result: stripImages(fail) });
    steps.push({ name: "phone", ok: false, detail: fail.error });
    return fail;
  }
}

async function handlePhone(command, toolCalls, steps, cfg) {
  if (!PHONE_CUE.test(String(command || ""))) return null;
  if (toolCalls.some((t) => t.name === "phone")) return { duplicate: true };
  return runPhoneCommand(command, toolCalls, steps, cfg);
}

function approvalReply(result) {
  return `Hold on — ${result.summary || "that phone action"} needs your OK. Say "approve ${result.token}" or "deny ${result.token}".`;
}

// "find me something good" must deterministically use the EPG picks tool —
// the tiny local model often answers from memory instead of calling it.
async function handleFindSomethingGood(command, toolCalls, steps, cfg) {
  if (!/\b(find me something good|something good to watch|what('s| is) (on|good)|what should i watch|missy'?s picks|radar picks|recommend.*(tv|show|watch))\b/i.test(String(command || ""))) return false;
  const result = await runTool("radar_picks", {}, cfg);
  toolCalls.push({ name: "radar_picks", args: {}, result });
  steps.push({ name: "radar_picks", ok: !!result.ok, detail: result.error || result.reply || "" });
  const reply = result.ok
    ? `Alright, three good things on right now: ${result.reply}. Check the Radar to tap play.`
    : (result.error || "I can't see anything good right now.");
  return { reply };
}

// model runs, so Missy's toggle tracking stays in sync.
async function handleProjectorReport(command, toolCalls, steps, cfg) {
  const m = /\b(?:projector|it)(?:\s+(?:is|already|currently)|'s)\s+(on|off)\b|\b(?:sync|set|mark)\s+(?:the\s+)?projector(?:\s+state)?\s+(?:to\s+)?(on|off)\b/i.exec(String(command || ""));
  if (!m) return false;
  const action = (m[1] || m[2]).toLowerCase();
  const result = await runTool("projector_sync", { action }, cfg);
  toolCalls.push({ name: "projector_sync", args: { action }, result });
  steps.push({ name: "projector_sync", ok: !!result.ok, detail: result.output || "" });
  console.log(`[jarvis] synced projector state to ${action}`);
  return true;
}

/** A season/episode request is a TV SHOW — never a 24/7 IPTV channel.
 *  Small models mis-route these to play_channel; fix it server-side. */
async function correctEpisodeRequest(command, toolCalls, steps, cfg) {
  if (!/\b(season|episode|s\d{1,2}e\d{1,3})\b/i.test(String(command))) return;
  if (!toolCalls.some((t) => t.name === "play_channel")) return;
  const title = titleFromCommand(command, toolCalls);
  const s = (/\bseason\s+(\d+)/i.exec(command) || /\bs(\d{1,2})e/i.exec(command) || [])[1];
  const e = (/\bepisode\s+(\d+)/i.exec(command) || /\bs\d{1,2}e(\d+)/i.exec(command) || [])[1];
  console.log(`[jarvis] episode correction: play_channel -> series ${title} S${s || "?"}E${e || "?"}`);
  const result = await runTool("play_movie", { title, type: "series", season: s, episode: e }, cfg, command);
  toolCalls.push({ name: "play_movie", args: { title, type: "series", season: s, episode: e }, result });
  steps.push({ name: "play_movie", ok: !!result.ok, detail: result.error || "" });
}

/**
 * POST /api/jarvis  { command: "Jarvis, play Fear Factor" }
 *
 * Gemini parses the natural-language command and calls one or more SAFE tools
 * (play_movie / projector_power / firetv_play). The function-call loop runs
 * until Gemini gives a final text answer. Tool results are returned so the
 * iPhone app can show what actually happened.
 */
export async function POST(request) {
  const tStart = Date.now();
  let body = {};
  try { body = await request.json(); } catch {}
  let command = String(body?.command || "").trim().slice(0, 500);
  if (!command) return NextResponse.json({ error: "Provide a command" }, { status: 400 });
  // Speech language hint from the app. Missy always REPLIES in English; this
  // only tells the model which language(s) the command may be in.
  const speechLanguage = String(body?.language || "both");

  const cfg = await jarvisConfig();
  cfg.phoneApproval = String(body?.approve || "").toUpperCase();
  // Detect the language actually spoken before translating. Spanish has
  // distinctive accents and common words; this also works when the app is
  // set to "both" (the normal mode).
  // NOTE: don't include "missy"/"hola" — "Missy, ..." prefixes English
  // commands too. Spanish verbs and accented chars are enough to detect it.
  const spokenSpanish = /\b(enciende|apaga|reproduce|reproduzca|pausa|pausar|det[eé]n|retrocede|avanza|sube|baja|silencia|silenciar|volumen|canal|proyector|tele(visi[oó]n)?|por favor|proyecci[oó]n)\b|[áéíóúñ¿¡]/i.test(command) ||
                        /^es-|spanish/i.test(speechLanguage);

  // Spoken approval for a gated phone action ("approve A1B2" / "deny A1B2").
  const approvalCmd = parseApprovalCommand(command);
  if (approvalCmd && pendingApprovals().length) {
    const token = approvalCmd.token;
    if (approvalCmd.decision === "deny") {
      denyApproval(token);
      return NextResponse.json({
        ok: true, denied: true,
        reply: await localizeReply("Fine. I'll leave your phone alone.", cfg, spokenSpanish),
        steps: [], toolCalls: [], provider: "phone-approval",
      });
    }
    const entry = getApproval(token);
    if (!entry) {
      return NextResponse.json({
        ok: false,
        reply: await localizeReply(`I don't have a pending approval for ${token}.`, cfg, spokenSpanish),
        steps: [], toolCalls: [], provider: "phone-approval",
      });
    }
    const meta = entry.meta || {};
    const replayCommand = String(meta.command || command);
    const args = { ...(meta.args || {}), ...(meta.action ? { action: meta.action } : {}), approve: token };
    const result = await runTool("phone", args, cfg, replayCommand);
    const images = Array.isArray(result?.images) ? result.images : [];
    const toolCalls = [{ name: "phone", args, result: stripImages(result) }];
    const steps = [{ name: "phone", ok: !!result?.ok, detail: result?.error || result?.output || "" }];
    let reply = result?.ok ? (summarizePhoneOutput(args?.action, result.output, result.structured) || "Done on your phone.") : (result.error || "That didn't work.");
    if (result?.ok && images.length && cfg.ollama.visionModel) {
      const desc = await ollamaDescribeImage({ base: cfg.ollama.base, model: cfg.ollama.visionModel, image: images[0] }).catch(() => "");
      if (desc) reply = desc.slice(0, 400);
    }
    return NextResponse.json({
      ok: !!result?.ok, reply: await localizeReply(reply, cfg, spokenSpanish), steps, toolCalls,
      provider: "phone-approval",
    });
  }

  // Spanish commands are translated to English up front so every downstream
  // routing guard, title extractor and tool arg stays in the language they
  // were built for. English commands pass through untouched (zero latency).
  if (spokenSpanish) {
    const translated = await ollamaText({
      base: cfg.ollama.base, model: cfg.ollama.model,
      system: "Translate the user's command to plain English. Output ONLY the English translation, no explanation, no quotes.",
      prompt: command, timeoutMs: 6000,
    }).catch(() => "");
    if (translated) {
      console.log(`[jarvis] es->en: "${command}" => "${translated}"`);
      command = translated.slice(0, 500);
    }
  }
  const toolCalls = [];
  const steps = [];

  // Auto-advance Reels: start/stop the background screen-watcher deterministically.
  const REEL_STOP = /\bstop\s+(?:swiping|scrolling|advancing|auto[- ]?(?:swiping|advancing)|the\s+reel\s+watcher)\b|\bno\s+more\s+reels?\b/i;
  const REEL_START = /\b(?:keep|continuously|automatically|auto[- ]?(?:swipe|advance)|swipe\s+(?:through\s+)?)\b.*\breels?\b|\breels?\b.*\b(?:keep\s+going|automatically|auto[- ]?(?:swipe|advance)|every\s+\d+\s*s(?:ec(?:onds?)?)?)\b/i;
  if (REEL_STOP.test(command)) {
    stopReelWatcher();
    return NextResponse.json({
      ok: true, reply: await localizeReply("Fine, I'll stop swiping. Pause the task if you want me to freeze completely.", cfg, spokenSpanish),
      steps, toolCalls, provider: "reel-watcher",
    });
  }
  if (REEL_START.test(command)) {
    const sec = /every\s+(\d+)\s*s(?:ec(?:onds?)?)?\b/i.exec(command);
    const dwell = sec ? Math.min(Math.max(Number(sec[1]), 5), 180) * 1000 : undefined;
    const started = startReelWatcher(dwell ? { maxDwellMs: dwell } : {});
    const reply = started.ok
      ? `Alright, I'll swipe to the next Reel when this one loops or stops${dwell ? `, or after ${dwell / 1000}s` : ""}. Say "stop swiping reels" or pause the task to make me quit.`
      : "I'm already watching your Reels.";
    return NextResponse.json({
      ok: !!started.ok, reply: await localizeReply(reply, cfg, spokenSpanish),
      steps, toolCalls, provider: "reel-watcher", watcher: watcherStatus(),
    });
  }

  // Generic repeatable action loops ("repeat swipe up 5 times" / "stop the loop").
  if (/\bstop\s+(?:the\s+)?(?:loop|repeating|repeat)\b/i.test(command)) {
    stopPhoneLoop();
    return NextResponse.json({
      ok: true, reply: await localizeReply("Fine, I'll stop the loop.", cfg, spokenSpanish),
      steps, toolCalls, provider: "phone-loop",
    });
  }
  const loopMatch = /\b(?:repeat|loop)\s+(.+?)\s+(\d+)\s+times?\b/i.exec(command);
  if (loopMatch) {
    const step = phoneActionFromCommand(loopMatch[1]);
    if (step) {
      const started = startPhoneLoop({ steps: [step], repeat: Number(loopMatch[2]) });
      const reply = started.ok
        ? `Repeating \"${loopMatch[1].trim()}\" ${started.repeat} times. Say "stop the loop" to quit.`
        : (started.error || "I can't loop that.");
      return NextResponse.json({ ok: !!started.ok, reply: await localizeReply(reply, cfg, spokenSpanish),
        steps, toolCalls, provider: "phone-loop", loop: loopStatus() });
    }
  }

  // Deterministic state-report sync — must run before the model, which can't
  // reliably distinguish "the projector is off" from a power request.
  if (await handleProjectorReport(command, toolCalls, steps, cfg)) {
    return NextResponse.json({
      ok: true, reply: await localizeReply("Noted. I'll keep track.", cfg, spokenSpanish), steps, toolCalls, provider: "sync",
    });
  }
  const picks = await handleFindSomethingGood(command, toolCalls, steps, cfg);
  if (picks) {
    return NextResponse.json({
      ok: true, reply: await localizeReply(picks.reply, cfg, spokenSpanish), steps, toolCalls, provider: "radar",
    });
  }
  const phone = await handlePhone(command, toolCalls, steps, cfg);
  if (phone) {
    if (phone.needsApproval) {
      return NextResponse.json({
        ok: false, needsApproval: true, token: phone.token, summary: phone.summary,
        reply: await localizeReply(approvalReply(phone), cfg, spokenSpanish),
        steps, toolCalls, provider: "phone-approval",
      });
    }
    let reply = phone.ok ? (summarizePhoneOutput(toolCalls.at(-1)?.args?.action, phone.output, phone.structured) || "Done on your phone.") : (phone.error || "I couldn't reach your phone.");
    if (phone.ok && phone.images?.length && cfg.ollama.visionModel) {
      const desc = await ollamaDescribeImage({ base: cfg.ollama.base, model: cfg.ollama.visionModel, image: phone.images[0] }).catch(() => "");
      if (desc) reply = desc.slice(0, 400);
    }
    const payload = {
      ok: !!phone.ok,
      reply: await localizeReply(reply, cfg, spokenSpanish),
      steps, toolCalls, provider: "phone",
    };
    if (phone.ok && phone.images?.length && phone.images[0].data.length < MAX_IMAGE_B64) {
      payload.screenshot = `data:${phone.images[0].mimeType || "image/jpeg"};base64,${phone.images[0].data}`;
    }
    return NextResponse.json(payload);
  }
  // App-open commands must NEVER reach the movie resolver. The tiny model
  // treats "open Netflix" as a movie title and wastes ~2min on a failed
  // torrent search. Intercept deterministically before the model runs.
  if (APP_CUE.test(String(command))) {
    const m = APP_CUE.exec(String(command));
    const raw = (m?.[2] || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const app = raw === "disneyplus" ? "disney" : raw === "primevideo" ? "prime" : raw;
    if (app) {
      const dev = /living\s*room/i.test(command) ? "living room" : "";
      try {
        const result = await runTool("firetv_app", { app, ...(dev ? { device: dev } : {}) }, cfg);
        toolCalls.push({ name: "firetv_app", args: { app }, result });
        steps.push({ name: "firetv_app", ok: !!result.ok, detail: result.error || result.output || "" });
        const reply = await localizeReply(
          result.ok ? `Alright, ${app} is open on the Fire TV.` : `I couldn't open ${app} on the Fire TV.`,
          cfg, spokenSpanish);
        return NextResponse.json({ ok: true, reply, steps, toolCalls, provider: "app-launch" });
      } catch (e) {
        toolCalls.push({ name: "firetv_app", args: { app }, result: { ok: false } });
      }
    }
  }
  // Build stream URLs for the device that asked (Tailscale IP for iPhone,
  // LAN IP for TV) — never 127.0.0.1, which the client can't reach.
  const reqHost = request.headers.get("host") || "";
  if (reqHost) cfg.serverBase = `http://${reqHost}`;

  // Provider priority: Gemini → Ollama Cloud (deepseek-v4.1-flash) → local Ollama.
  // ollama.only in .data/jarvis.json forces fully local execution.
  const useGemini = !!(cfg.apiKey && !cfg.ollama.only);
  const useCloud = !useGemini && !!(cfg.cloud?.apiKey && !cfg.ollama.only);
  const chatBackend = useCloud
    ? { base: cfg.cloud.base, model: cfg.cloud.model, apiKey: cfg.cloud.apiKey }
    : { base: cfg.ollama.base, model: cfg.ollama.model };

  if (useGemini) {
    try {
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey: cfg.apiKey });
      const contents = [{ role: "user", parts: [{ text: command }] }];
      // Skip models that just failed with quota/unavailability for a while —
      // otherwise every command wastes time retrying an exhausted model
      // before reaching the fast flash-lite fallback (the "timeout" symptom).
      const g = globalThis;
      if (!g.__hsBadModels) g.__hsBadModels = new Map();
      const BAD_MODEL_TTL = 10 * 60 * 1000;
      const modelUsable = (m) => {
        const at = g.__hsBadModels.get(m);
        return !at || Date.now() - at > BAD_MODEL_TTL;
      };
      const models = [cfg.model, "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"]
        .filter((m, i, a) => m && a.indexOf(m) === i && modelUsable(m));
      let geminiFailedQuota = false;
      let genError = "";

      for (let turn = 0; turn < 6; turn++) {
        let res = null;
        for (const model of models) {
          const started = Date.now();
          let timer = null;
          try {
            // Hard cap per model. Gemini occasionally hangs for 30-50s
            // instead of failing fast — that was the "timeout" symptom.
            res = await Promise.race([
              ai.models.generateContent({ model, contents, config: { tools: JARVIS_TOOLS, systemInstruction: systemPrompt(speechLanguage) } }),
              new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("model response timeout")), 8000); }),
            ]);
            if (Date.now() - started > 8000) {
              g.__hsBadModels.set(model, Date.now()); // slow success — bench for next time
              console.log(`[jarvis] ${model} took ${Date.now() - started}ms — benched for 10 min`);
            }
            break;
          } catch (e) {
            genError = String(e?.message || e);
            // Bench ANY failure (not just quota) — a dead model must never
            // cost 30+ seconds on every command.
            g.__hsBadModels.set(model, Date.now());
            console.log(`[jarvis] ${model} failed (${genError.slice(0, 60)}) — benched 10 min, trying next`);
            continue;
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (!res) { geminiFailedQuota = true; break; }  // fall through to Ollama

        const parts = res?.candidates?.[0]?.content?.parts || [];
        const calls = parts.filter((p) => p.functionCall).map((p) => ({
          name: p.functionCall.name, args: p.functionCall.args,
          thoughtSignature: p.thoughtSignature,
        }));
        const text = parts.filter((p) => p.text).map((p) => p.text).join("\n").trim();
        if (!calls.length) {
          await ensureFireTVApp(command, toolCalls, steps, cfg);
        await ensureFireTV(command, toolCalls, steps, cfg);
        await ensureProjector(command, toolCalls, steps, cfg);
        await ensureSamsungTV(command, toolCalls, steps, cfg);
        await correctEpisodeRequest(command, toolCalls, steps, cfg);
          console.log(`[jarvis] command "${command.slice(0, 40)}" total ${Date.now() - tStart}ms (gemini)`);
          const rouletteReply = toolCalls.find((t) => t.result?.roulette && t.result?.reply)?.result.reply;
          const geminiReply = await localizeReply(rouletteReply || text || "Done.", cfg, spokenSpanish);
          return NextResponse.json({ ok: true, reply: geminiReply, steps, toolCalls, provider: "gemini" });
        }
        // Gemini 3.x requires original parts (with thoughtSignature) back.
        contents.push({ role: "model", parts });
        const responses = [];
        for (const c of calls) {
          console.log(`[jarvis] tool ${c.name} ${JSON.stringify(c.args || {}).slice(0, 160)}`);
          const result = await runTool(c.name, c.args || {}, cfg, command);
          const images = Array.isArray(result?.images) ? result.images : [];
          const safe = stripImages(result);
          toolCalls.push({ name: c.name, args: c.args || {}, result: safe });
          steps.push({ name: c.name, ok: !!result?.ok, detail: result?.error || result?.output || "" });
          if (result?.needsApproval) {
            return NextResponse.json({
              ok: false, needsApproval: true, token: result.token, summary: result.summary,
              reply: await localizeReply(approvalReply(result), cfg, spokenSpanish),
              steps, toolCalls, provider: "phone-approval",
            });
          }
          const p = {
            functionResponse: { name: c.name, response: { ok: !!result?.ok, ...safe } },
          };
          if (c.thoughtSignature) p.thoughtSignature = c.thoughtSignature;
          responses.push(...visionParts([p], images));
        }
        contents.push({ role: "user", parts: responses });
      }
      if (!geminiFailedQuota) {
        await ensureFireTVApp(command, toolCalls, steps, cfg);
        await ensureFireTV(command, toolCalls, steps, cfg);
        await ensureProjector(command, toolCalls, steps, cfg);
        await ensureSamsungTV(command, toolCalls, steps, cfg);
        return NextResponse.json({ ok: true, reply: "I ran your request but hit the step limit.", steps, toolCalls, provider: "gemini" });
      }
      console.log(`[jarvis] Gemini quota exhausted (${genError.slice(0, 80)}) — falling back to local Ollama`);
    } catch (e) {
      // Non-quota Gemini errors still fall back to Ollama when available.
      console.log(`[jarvis] Gemini error (${String(e).slice(0, 80)}) — trying local Ollama`);
    }
  }

  // ---- Ollama-compatible backend: Ollama Cloud or local Ollama ------------
  if (useCloud || cfg.ollama.enabled) {
    try {
      const messages = [{ role: "system", content: systemPrompt(speechLanguage) }, { role: "user", content: command }];
      for (let turn = 0; turn < 6; turn++) {
        const out = await ollamaChat({ ...chatBackend, messages });
        if (out.text && !out.calls.length) {
          await ensureFireTVApp(command, toolCalls, steps, cfg);
        await ensureFireTV(command, toolCalls, steps, cfg);
        await ensureProjector(command, toolCalls, steps, cfg);
        await ensureSamsungTV(command, toolCalls, steps, cfg);
          // A play command may have been enforced just now (ensureProjector).
          // If a real play succeeded, don't echo the model's "I can't do that".
          const played = toolCalls.find((t) => t.result?.ok && t.name === "projector_cmd") ||
                         toolCalls.find((t) => t.result?.ok &&
                           ["play_movie", "play_channel"].includes(t.name));
          let finalText = out.text;
          if (played) {
            const title = played.result.name || played.result.title || played.result.command?.title || "";
            finalText = played.name === "projector_cmd"
              ? `Alright, ${title || "it"} is playing on the projector.`
              : `Alright, we're watching ${title || "it"}. Don't complain to me if you get bored.`;
          }
          console.log(`[jarvis] command "${command.slice(0, 40)}" total ${Date.now() - tStart}ms (ollama)`);
          const ollamaReply = await localizeReply(finalText, cfg, spokenSpanish);
          return NextResponse.json({ ok: true, reply: ollamaReply, steps, toolCalls, provider: useCloud ? "cloud" : "ollama", model: chatBackend.model });
        }
        if (!out.calls.length) break;
        const turnedCalls = [];
        // Pass the assistant message (with tool_calls) back verbatim, then results.
        messages.push(out.rawMessage);
        for (const c of out.calls) {
          const result = await runTool(c.name, c.args || {}, cfg, command);
          const images = Array.isArray(result?.images) ? result.images : [];
          const safe = stripImages(result);
          toolCalls.push({ name: c.name, args: c.args || {}, result: safe });
          steps.push({ name: c.name, ok: !!result?.ok, detail: result?.error || result?.output || "" });
          if (result?.needsApproval) {
            return NextResponse.json({
              ok: false, needsApproval: true, token: result.token, summary: result.summary,
              reply: await localizeReply(approvalReply(result), cfg, spokenSpanish),
              steps, toolCalls, provider: "phone-approval",
            });
          }
          turnedCalls.push({ name: c.name, result: safe });
          messages.push({
            role: "tool",
            name: c.name,
            content: JSON.stringify({ ok: !!result?.ok, ...safe }).slice(0, 4000),
          });
          // Text-only local models can't see raw base64 — describe the screenshot
          // with an optional vision model and feed the description back instead.
          if (images.length && cfg.ollama.visionModel && c.name === "phone") {
            const desc = await ollamaDescribeImage({
              base: cfg.ollama.base, model: cfg.ollama.visionModel, image: images[0],
            }).catch(() => "");
            if (desc) messages.push({ role: "user", content: `Phone screen after ${c.args?.action || c.name}: ${desc.slice(0, 600)}` });
          }
        }
        // Small local models sometimes narrate "I can't play movies" even after
        // play_movie succeeded. When a tool actually worked, speak a short
        // confirmation built from the tool result instead of trusting the text.
        // Prefer projector_cmd when present — otherwise play_movie wins and
        // Missy says "on the TV" even though it's playing on the projector.
        const PLAY_TOOLS = ["play_movie", "play_channel", "play_team", "firetv_play", "projector_cmd", "mystery_roulette"];
        const hit = turnedCalls.find((c) => c.result?.ok && c.name === "projector_cmd") ||
                    turnedCalls.find((c) => c.result?.ok && PLAY_TOOLS.includes(c.name));
        if (hit) {
          const title = hit.result.name || hit.result.title || hit.result.command?.title || "";
          const reply = hit.result.roulette && hit.result.reply ? hit.result.reply
            : hit.name === "firetv_play"
              ? `Alright, ${title || "it"} is on the TV. Try not to bore me.`
              : hit.name === "projector_cmd"
                ? `Alright, ${title || "it"} is playing on the projector.`
                : `Alright, we're watching ${title || "it"}. Don't complain to me if you get bored.`;
          await ensureFireTVApp(command, toolCalls, steps, cfg);
        await ensureFireTV(command, toolCalls, steps, cfg);
        await ensureProjector(command, toolCalls, steps, cfg);
        await ensureSamsungTV(command, toolCalls, steps, cfg);
        await correctEpisodeRequest(command, toolCalls, steps, cfg);
          return NextResponse.json({ ok: true, reply, steps, toolCalls, provider: useCloud ? "cloud" : "ollama", model: chatBackend.model });
        }
      }
      await ensureFireTV(command, toolCalls, steps, cfg);
      await ensureProjector(command, toolCalls, steps, cfg);
      await ensureSamsungTV(command, toolCalls, steps, cfg);
      return NextResponse.json({ ok: true, reply: "Done (local model).", steps, toolCalls, provider: useCloud ? "cloud" : "ollama", model: chatBackend.model });
    } catch (e) {
      console.error("[jarvis] Ollama failed:", String(e?.stack || e).slice(0, 300));
      return NextResponse.json({
        error: `Gemini quota exhausted and local Ollama failed: ${String(e?.message || e).slice(0, 150)}. Install: ollama pull ${cfg.ollama.model}`,
      }, { status: 503 });
    }
  }

  return NextResponse.json({ error: "No AI backend available (no Gemini key, Ollama disabled)" }, { status: 503 });
}

/** Read the viewer's port / LAN setting from its settings file or env. */
function viewerSettings() {
  let file = {};
  try {
    const text = fs.readFileSync(path.join(os.homedir(), ".config", "iphone-control", "env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) file[m[1]] = m[2];
    }
  } catch {}
  const port = Number(process.env.IPHONE_CONTROL_VIEWER_PORT || file.IPHONE_CONTROL_VIEWER_PORT || 8200);
  const lan = String(process.env.IPHONE_CONTROL_VIEWER_LAN ?? file.IPHONE_CONTROL_VIEWER_LAN ?? "");
  return {
    port: port > 0 ? port : 8200,
    lan: ["1", "true", "yes", "on"].includes(lan.trim().toLowerCase()),
  };
}

/** Quick local check: is the iphone-control viewer actually listening? */
function viewerListening(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(600);
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
    sock.on("timeout", () => done(false));
  });
}

export async function GET(request) {
  const cfg = await jarvisConfig();
  // The viewer lives on the Pi's own port (often 8787, not the default 8200),
  // NOT on the iPhone's localhost. Override with IPHONE_CONTROL_VIEWER_URL.
  const { port, lan } = viewerSettings();
  const host = String(request?.headers?.get("host") || "").split(":")[0] || "127.0.0.1";
  const viewerUrl = process.env.IPHONE_CONTROL_VIEWER_URL ||
    `${lan ? "https" : "http"}://${host}:${port}`;
  const viewerReady = await viewerListening(port);
  const proto = String(request?.headers?.get("x-forwarded-proto") || "http").split(",")[0].trim();
  const reqHost = String(request?.headers?.get("host") || "");
  // Built-in phone view on HomeStream itself: works over Tailscale on port 3000
  // without the upstream viewer's extra port, TLS certs or second service.
  const phonePageUrl = reqHost ? `${proto}://${reqHost}/phone` : "/phone";
  return NextResponse.json({
    name: ASSISTANT_NAME,
    configured: !!cfg.apiKey,
    model: cfg.model,
    tools: JARVIS_TOOLS[0].functionDeclarations.map((f) => f.name),
    ollama: { enabled: cfg.ollama.enabled, model: cfg.ollama.model },
    cloud: { enabled: !!cfg.cloud?.apiKey, model: cfg.cloud?.model },
    broadlink: cfg.broadlink.enabled,
    firetv: cfg.firetv.enabled && !!cfg.firetv.host,
    phone: { ...phoneAgentStatus(), viewerUrl, viewerReady, phonePageUrl, watcher: watcherStatus(),
      loop: loopStatus(), prepared: globalThis.__hsPhonePrepared || { active: false } },
  });
}
