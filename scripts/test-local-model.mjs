#!/usr/bin/env node
/** Benchmark a local Ollama model against Missy's real tool schemas.
 *  Run: node scripts/test-local-model.mjs <model-tag>
 *  e.g. node scripts/test-local-model.mjs lfm3:1.7b
 *       node scripts/test-local-model.mjs granite4.2:micro
 */
import { ollamaChat } from "../lib/jarvis.js";

const model = process.argv[2] || "lfm3:1.7b";
const base = process.env.OLLAMA_BASE || "http://127.0.0.1:11434";
const prompts = [
  "Missy, play ESPN",
  "Missy, play The Hunchback",
  "Missy, play Fear Factor season 1 episode 3",
  "Missy, take a screenshot of my phone",
];

console.log(`=== ${model} @ ${base} ===`);
for (const prompt of prompts) {
  const t0 = Date.now();
  try {
    const out = await ollamaChat({
      base, model,
      messages: [
        { role: "system", content: "You are Missy, the voice assistant for HomeStream. Call tools for play and phone commands." },
        { role: "user", content: prompt },
      ],
    });
    console.log(`"${prompt}" -> ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log("  calls:", JSON.stringify(out.calls));
    if (!out.calls.length) console.log("  text:", String(out.text || "").slice(0, 160));
  } catch (e) {
    console.log(`"${prompt}" -> ERROR ${String(e?.message || e)}`);
  }
}
