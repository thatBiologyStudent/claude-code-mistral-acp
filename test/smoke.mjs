// Drives bridge/server.mjs as an MCP client would.
//   node test/smoke.mjs                 -> uses test/fake-agent.mjs
//   node test/smoke.mjs --real "prompt" -> uses vibe-acp in read-only mode
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const real = process.argv[2] === "--real";
const env = { ...process.env };
// Keep saved state (delegation switch, model choice) out of the real home folder.
const fakeHome = mkdtempSync(path.join(tmpdir(), "acp-home-"));
if (!real) {
  env.USERPROFILE = env.HOME = fakeHome;
  env.MISTRAL_ACP_COMMAND = process.execPath;
  env.MISTRAL_ACP_ARGS = JSON.stringify([path.join(here, "fake-agent.mjs")]);
}

const server = spawn(process.execPath, [path.join(here, "..", "bridge", "server.mjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
let id = 0;
const waiting = new Map();
readline.createInterface({ input: server.stdout }).on("line", (l) => {
  const m = JSON.parse(l);
  waiting.get(m.id)?.(m);
});
const call = (method, params) =>
  new Promise((r) => {
    waiting.set(++id, r);
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

let failed = false;
const check = (cond, label) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failed = true;
};

const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
check(init.result?.serverInfo?.name === "mistral-acp-bridge", "MCP initialize");
const list = await call("tools/list", {});
check(list.result?.tools?.map((t) => t.name).join() === "mistral_run,mistral_models,mistral_set_model,mistral_delegation,mistral_reset", "tools/list");

if (real) {
  const res = await call("tools/call", {
    name: "mistral_run",
    arguments: { prompt: process.argv[3] ?? "Reply with exactly: pong", cwd: process.cwd(), mode: "read-only" },
  });
  console.log(res.result?.content?.[0]?.text ?? JSON.stringify(res));
  check(!res.result?.isError, "real agent round trip");
} else {
  const dir = mkdtempSync(path.join(tmpdir(), "acp-smoke-"));
  writeFileSync(path.join(dir, "input.txt"), "hello mistral");

  const ro = await call("tools/call", { name: "mistral_run", arguments: { prompt: "ro test", cwd: dir, mode: "read-only" } });
  const roText = ro.result.content[0].text;
  console.log(roText, "\n");
  check(roText.includes("permission=false") && !existsSync(path.join(dir, "output.txt")), "read-only mode denies edit");
  check(roText.includes("session_id: sess-1"), "session id returned");
  check(roText.includes("[mode=ask,"), "read-only switches agent to its ask mode");

  await call("tools/call", { name: "mistral_reset", arguments: {} });
  const models = await call("tools/call", { name: "mistral_models", arguments: {} });
  const modelsText = models.result.content[0].text;
  console.log(modelsText, "\n");
  check(modelsText.includes("flash-model: Flash [thinking: low/max]"), "mistral_models lists models");
  await call("tools/call", { name: "mistral_reset", arguments: {} });

  const ed = await call("tools/call", { name: "mistral_run", arguments: { prompt: "edit test", cwd: dir, mode: "edit", model: "flash-model" } });
  const edText = ed.result.content[0].text;
  console.log(edText, "\n");
  check(edText.includes("write=ok"), "edit mode allows write");
  check(edText.includes("model=flash-model"), "model selected");

  const full = await call("tools/call", { name: "mistral_run", arguments: { prompt: "full", session_id: "sess-1", mode: "full" } });
  check(full.result.content[0].text.includes("[mode=auto-approve,model=flash-model]"), "follow-up keeps model, full -> auto-approve");
  const badModel = await call("tools/call", { name: "mistral_run", arguments: { prompt: "x", session_id: "sess-1", model: "nope" } });
  check(badModel.result.isError && badModel.result.content[0].text.includes("Available: big-model, flash-model"), "invalid model rejected with list");
  check(existsSync(path.join(dir, "output.txt")) && readFileSync(path.join(dir, "output.txt"), "utf8") === "HELLO MISTRAL", "file written inside cwd");

  const bad = await call("tools/call", { name: "mistral_run", arguments: { prompt: "x", session_id: "nope" } });
  check(bad.result?.isError === true, "unknown session reported as tool error");

  // --- model switcher ---
  const text = (r) => r.result.content[0].text;
  const setBad = await call("tools/call", { name: "mistral_set_model", arguments: { model: "nope-model" } });
  check(setBad.result.isError && text(setBad).includes("Available: big-model, flash-model"), "set_model rejects unknown model");
  const setOk = await call("tools/call", { name: "mistral_set_model", arguments: { model: "flash-model" } });
  check(text(setOk).includes("model=flash-model"), "set_model saves choice");
  await call("tools/call", { name: "mistral_reset", arguments: {} });
  const usesSaved = await call("tools/call", { name: "mistral_run", arguments: { prompt: "x", cwd: dir } });
  check(text(usesSaved).includes("model=flash-model"), "new session uses saved model");
  // Simulate the saved model being removed by Mistral.
  const stateFile = path.join(fakeHome, ".claude", "mistral-acp", "delegation.json");
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  writeFileSync(stateFile, JSON.stringify({ ...st, model: "retired-model" }));
  await call("tools/call", { name: "mistral_reset", arguments: {} });
  const fb = await call("tools/call", { name: "mistral_run", arguments: { prompt: "x", cwd: dir } });
  console.log(text(fb), "\n");
  check(!fb.result.isError && text(fb).includes('warning: default model "retired-model" is not available') && text(fb).includes("model=big-model"),
    "removed model falls back to agent default with warning");
  const explicitBad = await call("tools/call", { name: "mistral_run", arguments: { prompt: "x", cwd: dir, model: "retired-model" } });
  check(explicitBad.result.isError, "explicitly requested missing model is an error");
  await call("tools/call", { name: "mistral_set_model", arguments: { reset: true } });

  // --- delegation switch + hook ---
  const hook = (cwd) => {
    const out = execFileSync(process.execPath, [path.join(here, "..", "hooks", "session-start.mjs")], {
      input: JSON.stringify({ cwd, hook_event_name: "SessionStart" }), env, encoding: "utf8" });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  };
  check(hook(dir).startsWith("# Workflow"), "hook: on by default");
  const off = await call("tools/call", { name: "mistral_delegation", arguments: { action: "off", cwd: dir } });
  check(text(off).includes("Effective for") && text(off).includes("OFF") && text(off).includes("Disregard"), "delegation off (global) tells session to stop");
  check(hook(dir).startsWith("Mistral delegation is OFF"), "hook: off after global off");
  const projOn = await call("tools/call", { name: "mistral_delegation", arguments: { action: "on", scope: "project", cwd: dir } });
  check(text(projOn).includes("# Workflow"), "project on returns the policy for this session");
  check(hook(dir).startsWith("# Workflow") && hook(fakeHome).startsWith("Mistral delegation is OFF"), "hook: project override beats global");
  await call("tools/call", { name: "mistral_delegation", arguments: { action: "inherit", scope: "project", cwd: dir } });
  const status = await call("tools/call", { name: "mistral_delegation", arguments: { action: "status", cwd: dir } });
  check(text(status).includes("OFF") && text(status).includes("global setting"), "inherit removes project override");
  await call("tools/call", { name: "mistral_delegation", arguments: { action: "on", cwd: dir } });
  check(hook(dir).startsWith("# Workflow"), "global on again");
}

server.stdin.end();
process.exit(failed ? 1 : 0);
