#!/usr/bin/env node
// Installs the Mistral addon for Claude Code (desktop app and CLI) on this PC,
// pointing at the folder this script lives in. Safe to run again after moving
// the folder or pulling updates.
//
//   node install.mjs                         install / update
//   node install.mjs --gitignore <pattern>   also add <pattern> to your global gitignore (repeatable)
//   node install.mjs --uninstall             remove it again
//
// What it touches (each settings file is backed up first):
//   ~/.claude.json            mcpServers["mistral-acp"]  -> bridge/server.mjs
//   ~/.claude/settings.json   SessionStart hook          -> hooks/session-start.mjs
//   ~/.claude/commands/       mistral*.md slash commands
//   global gitignore          only patterns passed with --gitignore
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, "/");
const HOME = os.homedir();
const CLAUDE_JSON = path.join(HOME, ".claude.json");
const SETTINGS = path.join(HOME, ".claude", "settings.json");
const COMMANDS_DIR = path.join(HOME, ".claude", "commands");
const SERVER_NAME = "mistral-acp";
const HOOK_CMD = `node "${ROOT}/hooks/session-start.mjs"`;
const uninstall = process.argv.includes("--uninstall");
const ignorePatterns = process.argv.flatMap((a, i, all) => (a === "--gitignore" && all[i + 1] ? [all[i + 1]] : []));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

const say = (s) => console.log(s);
const readJson = (f, fallback) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : fallback);
function writeJson(f, data) {
  if (existsSync(f)) copyFileSync(f, `${f}.bak-mistral-${stamp}`);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(data, null, 2) + "\n");
}
// Our hook, wherever the folder was when it was installed.
const isOurHook = (h) => typeof h?.command === "string" && /session-start\.mjs"?\s*$/.test(h.command) && /mistral/i.test(h.command);

// Server env: the plugin manifest first, then a legacy root .mcp.json (old checkouts).
function serverEnv() {
  const fromPlugin = readJson(path.join(ROOT, ".claude-plugin", "plugin.json"), {}).mcpServers?.[SERVER_NAME]?.env;
  if (fromPlugin) return fromPlugin;
  return readJson(path.join(ROOT, ".mcp.json"), {}).mcpServers?.[SERVER_NAME]?.env ?? {};
}

// --- MCP server -------------------------------------------------------------
const claudeJson = readJson(CLAUDE_JSON, {});
claudeJson.mcpServers ??= {};
if (uninstall) {
  delete claudeJson.mcpServers[SERVER_NAME];
  say(`- removed MCP server "${SERVER_NAME}" from ${CLAUDE_JSON}`);
} else {
  const env = serverEnv();
  claudeJson.mcpServers[SERVER_NAME] = { type: "stdio", command: "node", args: [`${ROOT}/bridge/server.mjs`], env };
  say(`- MCP server "${SERVER_NAME}" -> ${ROOT}/bridge/server.mjs`);
}
writeJson(CLAUDE_JSON, claudeJson);

// --- SessionStart hook ------------------------------------------------------
const settings = readJson(SETTINGS, {});
settings.hooks ??= {};
const groups = (settings.hooks.SessionStart ?? [])
  .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurHook(h)) }))
  .filter((g) => g.hooks.length);
if (!uninstall) groups.push({ hooks: [{ type: "command", command: HOOK_CMD }] });
if (groups.length) settings.hooks.SessionStart = groups;
else delete settings.hooks.SessionStart;
if (!Object.keys(settings.hooks).length) delete settings.hooks;
writeJson(SETTINGS, settings);
say(uninstall ? `- removed SessionStart hook from ${SETTINGS}` : `- SessionStart hook -> ${HOOK_CMD}`);

// --- Slash commands ---------------------------------------------------------
const commands = readdirSync(path.join(ROOT, "commands")).filter((f) => f.endsWith(".md"));
mkdirSync(COMMANDS_DIR, { recursive: true });
for (const f of commands) {
  const dest = path.join(COMMANDS_DIR, f);
  if (uninstall) rmSync(dest, { force: true });
  else copyFileSync(path.join(ROOT, "commands", f), dest);
}
say(`- ${uninstall ? "removed" : "installed"} commands: ${commands.map((f) => "/" + f.replace(/\.md$/, "")).join(", ")}`);

if (uninstall) {
  say("\nUninstalled. Left in place: ~/.claude/mistral-acp/ (your saved settings) and any gitignore entries.");
  process.exit(0);
}

// --- Global gitignore (opt-in) --------------------------------------------
if (ignorePatterns.length) {
  try {
    let ignore = "";
    try {
      ignore = execFileSync("git", ["config", "--global", "--get", "core.excludesFile"], { encoding: "utf8" }).trim();
    } catch {}
    ignore = ignore
      ? ignore.replace(/^~(?=[\\/])/, HOME)
      : path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "git", "ignore");
    for (const pattern of ignorePatterns) {
      const current = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
      if (current.split(/\r?\n/).includes(pattern)) {
        say(`- ${pattern} already in ${ignore}`);
        continue;
      }
      mkdirSync(path.dirname(ignore), { recursive: true });
      appendFileSync(ignore, (current && !current.endsWith("\n") ? "\n" : "") + pattern + "\n");
      say(`- added ${pattern} to ${ignore}`);
    }
  } catch (e) {
    say(`! could not update the global gitignore: ${e.message}`);
  }
}

// --- Prerequisites ----------------------------------------------------------
const [major] = process.versions.node.split(".").map(Number);
if (major < 18) say(`! Node ${process.versions.node} is too old: the bridge needs Node 18+.`);
const agent = serverEnv().MISTRAL_ACP_COMMAND || "vibe-acp";
try {
  execFileSync(process.platform === "win32" ? "where" : "which", [agent], { stdio: "ignore" });
  say(`- found ${agent}`);
} catch {
  say(`! "${agent}" is not on PATH. Install Mistral Vibe, then sign in once with: ${agent} --setup`);
}

say("\nDone. Start a new Claude Code session to load it, then try /mistral-model or /mistral-delegation status.");
