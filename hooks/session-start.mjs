// SessionStart hook: puts the Mistral delegation policy into Claude's context,
// or a short note that delegation is off (see lib/delegation-state.mjs).
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { effective, readPolicy, LIVE_LOG_FILE, OFF_NOTE, ON_FOOTER } from "../lib/delegation-state.mjs";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", run);
// Don't hang if the caller never closes stdin.
setTimeout(run, 1500).unref();

let done = false;
function run() {
  if (done) return;
  done = true;
  let cwd = process.cwd();
  try {
    cwd = JSON.parse(input).cwd || cwd;
  } catch {}
  const { enabled, source } = effective(cwd);
  if (enabled) {
    // The policy tells Claude to tail this file in a terminal tab; make sure it
    // exists so the tail command doesn't error on a fresh install. Never fail.
    try {
      mkdirSync(path.dirname(LIVE_LOG_FILE), { recursive: true });
      appendFileSync(LIVE_LOG_FILE, "");
    } catch {}
  }
  const context = enabled ? readPolicy() + ON_FOOTER : OFF_NOTE(source);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
}
