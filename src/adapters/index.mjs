// language: JavaScript (ESM), file: src/adapters/index.mjs
// Adapter registry. Each adapter exports: id, label, async *generate(ctx).
import * as anthropic from "./anthropic.mjs";
import * as pi from "./pi.mjs";
import * as openai from "./openai.mjs";

export const adapters = { anthropic, pi, openai };

export function listAdapters() {
  return Object.values(adapters).map((a) => ({ id: a.id, label: a.label }));
}
