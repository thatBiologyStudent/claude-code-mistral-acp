// Drives bridge/server.mjs as an MCP client would.
//   node test/smoke.mjs                 -> uses test/fake-agent.mjs
//   node test/smoke.mjs --real "prompt" -> uses vibe-acp in read-only mode
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const real = process.argv[2] === "--real";
const baseEnv = { ...process.env };
// Keep saved state (delegation switch, model choice) out of the real home folder.
const fakeHome = mkdtempSync(path.join(tmpdir(), "acp-home-"));
if (!real) {
  baseEnv.USERPROFILE = baseEnv.HOME = fakeHome;
  baseEnv.MISTRAL_ACP_COMMAND = process.execPath;
  baseEnv.MISTRAL_ACP_ARGS = JSON.stringify([path.join(here, "fake-agent.mjs")]);
}
const workDir = real ? null : mkdtempSync(path.join(tmpdir(), "acp-smoke-"));
const liveLog = real ? null : path.join(workDir, "live.log");

// Spawn the bridge as an MCP client would; collects server->client notifications.
function startServer(extraEnv = {}) {
  const server = spawn(process.execPath, [path.join(here, "..", "bridge", "server.mjs")], {
    env: { ...baseEnv, ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let id = 0;
  const waiting = new Map();
  const notifications = [];
  readline.createInterface({ input: server.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.method) notifications.push(m);
    else waiting.get(m.id)?.(m);
  });
  const call = (method, params) =>
    new Promise((r) => {
      waiting.set(++id, r);
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return { server, call, notifications, close: () => server.stdin.end() };
}

const main = startServer(real ? {} : { MISTRAL_ACP_LIVE_LOG: liveLog });
const { call, notifications } = main;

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
  const dir = workDir;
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
      input: JSON.stringify({ cwd, hook_event_name: "SessionStart" }), env: baseEnv, encoding: "utf8" });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  };
  check(hook(dir).startsWith("# Workflow"), "hook: on by default");
  const hookCtx = hook(dir);
  const hookLiveLog = path.join(fakeHome, ".claude", "mistral-acp", "live.log");
  check(hookCtx.includes(hookLiveLog), "hook: policy contains the resolved live log path");
  check(!hookCtx.includes("{{LIVE_LOG}}"), "hook: no {{LIVE_LOG}} placeholder left in output");
  check(existsSync(hookLiveLog), "hook: live log file created in the temp home");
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

  // --- live progress notifications ---
  const prog = await call("tools/call", {
    name: "mistral_run",
    arguments: { prompt: "progress test", cwd: dir, mode: "read-only" },
    _meta: { progressToken: "tok-1" },
  });
  const progText = prog.result.content[0].text;
  const progress = notifications.filter((n) => n.method === "notifications/progress");
  const tok1 = progress.filter((n) => n.params?.progressToken === "tok-1");
  check(tok1.length >= 1, "progress notifications sent for progressToken tok-1");
  const nums = tok1.map((n) => n.params.progress);
  check(nums.every((v, i) => i === 0 || v > nums[i - 1]), "progress values strictly increasing");
  check(tok1.some((n) => /Mistral: .+\[(pending|in_progress|completed|failed)\]/.test(n.params.message)), "tool progress message (Mistral: <title> [status])");
  check(tok1.some((n) => String(n.params.message).startsWith("Mistral plan:")), "plan progress message");
  check(tok1.length > 0 && tok1[tok1.length - 1].params.message === "Mistral: done", "final Mistral: done notification");
  check(progress.length === tok1.length, "runs without a progressToken send no progress notifications");

  // --- text before/after a tool call must not glue into one progress line ---
  // Fake agent emits text, tool_call, text with pauses so the throttle sends each.
  await call("tools/call", {
    name: "mistral_run",
    arguments: { prompt: "glue test", cwd: dir, mode: "read-only" },
    _meta: { progressToken: "tok-glue" },
  });
  const glueMsgs = notifications
    .filter((n) => n.method === "notifications/progress" && n.params?.progressToken === "tok-glue")
    .map((n) => n.params.message);
  const glueTextMsgs = glueMsgs.filter((m) => m.includes("PRE-TOOL") || m.includes("POST-TOOL"));
  check(glueTextMsgs.length >= 2, "pre- and post-tool text both sent as progress messages");
  const lastTextMsg = glueTextMsgs[glueTextMsgs.length - 1] ?? "";
  check(lastTextMsg.includes("POST-TOOL") && !lastTextMsg.includes("PRE-TOOL"),
    "last text progress message does not glue pre-tool text");
  check(readFileSync(liveLog, "utf8").includes("completed input.txt\nPOST-TOOL gamma delta"),
    "live log: text after a tool line starts on its own line");

  // --- live log file (main server runs with MISTRAL_ACP_LIVE_LOG=<temp>/live.log) ---
  const logText = readFileSync(liveLog, "utf8");
  check(/===== .* mistral_run session sess-1 \(read-only, [^)]*\) cwd /.test(logText), "live log header");
  check(logText.includes('> progress test'), "live log prompt quote");
  check(logText.includes('Got "progress test"'), "live log has streamed text");
  check(logText.includes("[thinking…]"), "live log thinking marker");
  check(logText.includes("[tool] Edit output.txt (edit)"), "live log [tool] line");
  check(logText.includes("[plan] [x] Read input.txt"), "live log [plan] checklist");
  check(logText.includes("----- done in"), "live log done footer");
  check(progText.endsWith(`Live log: ${liveLog}`), "result text ends with Live log line");

  // --- live log rotation: a >2 MB log at turn start becomes live.log.1 ---
  writeFileSync(liveLog, "x".repeat(2 * 1024 * 1024 + 1));
  await call("tools/call", { name: "mistral_run", arguments: { prompt: "rotation test", cwd: dir, mode: "read-only" } });
  check(existsSync(liveLog + ".1") && statSync(liveLog + ".1").size > 2 * 1024 * 1024, "rotation: old log kept as live.log.1");
  const freshLog = readFileSync(liveLog, "utf8");
  check(freshLog.length < 100 * 1024 && freshLog.includes("mistral_run session") && freshLog.includes("----- done in"),
    "rotation: new log started fresh");

  // --- empty MISTRAL_ACP_LIVE_LOG means the default path ---
  const defServer = startServer({ MISTRAL_ACP_LIVE_LOG: "" });
  await defServer.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  const defRes = await defServer.call("tools/call", { name: "mistral_run", arguments: { prompt: "default path test", cwd: dir, mode: "read-only" } });
  const defaultLog = path.join(fakeHome, ".claude", "mistral-acp", "live.log");
  check(existsSync(defaultLog) && defRes.result.content[0].text.endsWith(`Live log: ${defaultLog}`),
    "empty MISTRAL_ACP_LIVE_LOG uses the default path");
  defServer.close();

  // --- MISTRAL_ACP_LIVE_LOG=off disables the live log ---
  const offHome = mkdtempSync(path.join(tmpdir(), "acp-off-home-"));
  const offServer = startServer({ MISTRAL_ACP_LIVE_LOG: "off", HOME: offHome, USERPROFILE: offHome });
  await offServer.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  const offRes = await offServer.call("tools/call", { name: "mistral_run", arguments: { prompt: "off test", cwd: dir, mode: "read-only" } });
  check(!offRes.result.content[0].text.includes("Live log:"), "MISTRAL_ACP_LIVE_LOG=off: no Live log line in result");
  check(!existsSync(path.join(offHome, ".claude", "mistral-acp", "live.log")), "MISTRAL_ACP_LIVE_LOG=off: no live log file created");
  offServer.close();
}

main.close();
process.exit(failed ? 1 : 0);
