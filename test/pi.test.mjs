// language: JavaScript (ESM), file: test/pi.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildArgs, buildPrompt, detectCwdFromText, piCliCandidates, piInfo, resolvePiCli } from "../src/adapters/pi.mjs";
import { adapterDefaultSettings } from "../src/config.mjs";

const piSettings = (over = {}) => ({ ...adapterDefaultSettings("pi"), ...over });

test("transcript mode sends a single user message raw", () => {
  const { prompt, images, stats } = buildPrompt(piSettings(), [{ role: "user", content: "Hello there" }]);
  assert.equal(prompt, "Hello there");
  assert.equal(images.length, 0);
  assert.equal(stats.messages, 1);
});

test("transcript mode labels multi-turn history and summarizes tool activity", () => {
  const longTool = "x".repeat(5000);
  const { prompt } = buildPrompt(piSettings(), [
    { role: "system", content: "You are a helpful coding agent." },
    { role: "developer", content: "Extra developer rules." },
    { role: "user", content: "Read package.json" },
    {
      role: "assistant",
      content: "Checking the file.",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{\"path\":\"package.json\"}" } }],
    },
    { role: "tool", tool_call_id: "c1", content: longTool },
    { role: "assistant", content: "It is named fcroute." },
    { role: "user", content: "Now summarize." },
  ]);
  assert.ok(prompt.includes("[user]\nRead package.json"));
  assert.ok(prompt.includes("[assistant]\nChecking the file.\n[assistant called tools: read({\"path\":\"package.json\"})]"));
  assert.ok(prompt.includes("[tool result]\n" + "x".repeat(4000)));
  assert.ok(!prompt.includes("x".repeat(4001)));
  assert.ok(!prompt.includes("You are a helpful coding agent."));
  assert.ok(!prompt.includes("Extra developer rules."));
  assert.ok(prompt.endsWith("[user]\nNow summarize."));
});

test("full mode includes system messages, last mode only the final user turn", () => {
  const messages = [
    { role: "system", content: "SYS RULES" },
    { role: "user", content: "first" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "second" },
  ];
  assert.ok(buildPrompt(piSettings({ promptMode: "full" }), messages).prompt.includes("[system]\nSYS RULES"));
  const last = buildPrompt(piSettings({ promptMode: "last" }), messages).prompt;
  assert.equal(last, "second");
});

test("content arrays flatten text and extract base64 images from the last user message", () => {
  const { prompt, images } = buildPrompt(piSettings(), [
    { role: "user", content: "old image", },
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "text", text: "Be brief." },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
      ],
    },
  ]);
  assert.ok(prompt.includes("What is this?\nBe brief."));
  assert.deepEqual(images, [{ type: "image", mimeType: "image/png", data: "QUJD" }]);
});

test("buildPrompt rejects requests without user content", () => {
  assert.throws(() => buildPrompt(piSettings(), []), /non-empty array/);
  assert.throws(() => buildPrompt(piSettings(), [{ role: "system", content: "only system" }]), /at least one user message/);
  assert.throws(() => buildPrompt(piSettings(), [{ role: "user", content: "   " }]), /No text or image content/);
  assert.throws(() => buildPrompt(piSettings(), [{ role: "weird", content: "x" }]), /not supported/);
});

test("detectCwdFromText finds an existing working directory in system prompts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-cwd-"));
  try {
    const text = `You are an agent.\n<env>\n  Working directory: ${dir}\n  Platform: win32\n</env>`;
    assert.equal(detectCwdFromText(text), path.resolve(dir));
    assert.equal(detectCwdFromText("Working directory: C:\\definitely\\missing\\dir\\nowhere"), null);
    assert.equal(detectCwdFromText("no paths here"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildArgs maps settings to pi CLI flags", () => {
  const args = buildArgs("C:\\pi\\cli.js", piSettings({ provider: "opencode2api", model: "deepseek-v4.1-flash-free", thinking: "high", systemPrompt: "Be terse." }));
  assert.deepEqual(args, [
    "C:\\pi\\cli.js",
    "--mode", "rpc",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--provider", "opencode2api",
    "--model", "deepseek-v4.1-flash-free",
    "--thinking", "high",
    "--append-system-prompt", "Be terse.",
  ]);
  const noTools = buildArgs("cli.js", piSettings({ noTools: true, noContextFiles: true, noExtensions: false, noMcp: false, noSkills: false, noSession: false }));
  assert.ok(noTools.includes("--no-tools"));
  assert.ok(noTools.includes("--no-context-files"));
  assert.ok(!noTools.includes("--no-extensions"));
  assert.ok(!noTools.includes("--no-session"));
  assert.ok(!noTools.includes("--provider"));
});

test("pi CLI resolution honors explicit cliPath and reports info", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcroute-cli-"));
  try {
    const fakeCli = path.join(dir, "cli.js");
    fs.writeFileSync(fakeCli, "// fake");
    assert.equal(resolvePiCli({ cliPath: fakeCli }), fakeCli);
    assert.throws(() => resolvePiCli({ cliPath: path.join(dir, "missing.js") }), /Pi CLI not found at configured path/);
    const info = piInfo();
    assert.equal(typeof info.detected, "boolean");
    assert.ok(Array.isArray(piCliCandidates()));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
