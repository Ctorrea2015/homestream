import test from "node:test";
import assert from "node:assert/strict";
import { matchesTitle, titleTokens } from "../lib/titleMatch.js";

test("title match accepts legitimate variants and rejects unrelated releases", () => {
  assert.equal(matchesTitle("Anastasia", "Anastasia.1997.1080p.BluRay.x264"), true);
  assert.equal(matchesTitle("Anastasia", "Anastasia 1956 Ingrid Bergman DVDRip"), true);
  assert.equal(matchesTitle("Anastasia", "Kung Fu (Versão Internacional) 2026 WEB"), false);
  assert.equal(matchesTitle("The Grinch", "Dr. Seuss' How the Grinch Stole Christmas 2000 720p"), true);
  assert.equal(matchesTitle("Bruce Almighty", "Bruce.Almighty.2003.1080p.BluRay.x264"), true);
  assert.equal(matchesTitle("Bruce Almighty", "Ace Ventura Pet Detective 1994 720p"), false);
});

test("stopwords are ignored; generic empty token sets pass", () => {
  assert.deepEqual([...titleTokens("The Lord of the Rings")].sort(), ["lord", "rings"]);
  assert.equal(matchesTitle("", "anything"), true);
});
