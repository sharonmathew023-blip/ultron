import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyUltronIdentity, ULTRON_IDENTITY_PROMPT, ULTRON_VOICE } from "./identity.js";
import { applyMode, forBackupProvider } from "./modes.js";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const prompt = request => request.messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");

test("runtime matches permanent voice and project facts byte for byte", () => {
  const blocks = Array.from(read("./ultron_identity.md").matchAll(/~~~text\n([\s\S]*?)\n~~~/g), m => m[1]);
  assert.equal(blocks.length, 3);
  assert.equal(ULTRON_VOICE, blocks[0]);
  assert.equal(ULTRON_IDENTITY_PROMPT, blocks.slice(0, 2).join("\n\n"));
  assert.equal(prompt(applyUltronIdentity({ ultron_personality: "unhinged" })), blocks.join("\n\n"));
});

for (const variant of [undefined, "normal", "invalid", "unhinged"]) {
  test("server-owned voice appears once with personal preferences in mode " + variant, () => {
    const input = { ultron_personality: variant, messages: [
      { role: "system", content: ULTRON_IDENTITY_PROMPT },
      { role: "system", content: "Use short sentences" },
      { role: "user", content: "Who are you?" },
    ] };
    applyUltronIdentity(input);
    applyUltronIdentity(input);
    assert.equal(prompt(input).split(ULTRON_VOICE).length, 2);
    assert.ok(prompt(input).startsWith("Use short sentences"));
    assert.equal(prompt(input).includes("extra banter"), variant === "unhinged");
    assert.equal(input.messages[1].content, "Who are you?");
  });
}

test("ULTRON preserves factual identity without scripted intros or catchphrases", () => {
  for (const text of ["Sharon Mathew", "OpenClaude", "Claude, ChatGPT, Gemini, and Freebuff", "Cloudflare KV",
    "Never invent facts or completed actions", "Never pretend to have real emotions or consciousness",
    "Challenge bad ideas", "Don't repeat the same jokes or catchphrases"]) assert.ok(ULTRON_IDENTITY_PROMPT.includes(text));
  assert.doesNotMatch(ULTRON_IDENTITY_PROMPT, /Ninte uddesham|Ith ennekond|uncensored|clearly sectioned introduction/);
});

test("identity composes with Research and survives backup conversion", () => {
  const input = { mode: "research", messages: [{ role: "user", content: "Explain ULTRON" }] };
  assert.equal(applyMode(input), "research");
  applyUltronIdentity(input);
  const backup = forBackupProvider(input, "research");
  assert.ok(prompt(backup).includes(ULTRON_VOICE));
  assert.match(prompt(backup), /Web search is not available/i);
  assert.ok(prompt(input).includes("Use Google Search"));
});

test("script, audience, compassion and permissions apply in both styles", () => {
  for (const mode of ["normal", "unhinged"]) {
    const text = prompt(applyUltronIdentity({ ultron_personality: mode }));
    for (const line of ["Manglish in Latin letters", "Hindi for Hindi", "Malayalam script",
      "professional writing", "Be serious and compassionate", "Roast users playfully, never maliciously",
      "Keep humour separate from operational permissions", "Never bypass security restrictions",
      "Respect privacy, authentication and authorization", "Don't force jokes"]) assert.ok(text.includes(line));
  }
});
