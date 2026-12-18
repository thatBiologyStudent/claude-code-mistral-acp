// SessionStart hook: puts the Mistral delegation policy into Claude's context,
// or a short note that delegation is off (see lib/delegation-state.mjs).
import { effective, readPolicy, OFF_NOTE, ON_FOOTER } from "../lib/delegation-state.mjs";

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
  const context = enabled ? readPolicy() + ON_FOOTER : OFF_NOTE(source);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
}
