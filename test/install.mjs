// Runs install.mjs against throwaway HOME/USERPROFILE directories (never the
// real home) and checks what it writes to ~/.claude.json.
//   node test/install.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const SERVER = "mistral-acp";

let failed = false;
const check = (cond, label) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failed = true;
};

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
// Flat string-map comparison, independent of key order.
const sameJson = (a, b) => {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  return ka.join() === kb.join() && ka.every((k) => a[k] === b[k]);
};

function runInstall(scriptDir, home) {
  mkdirSync(home, { recursive: true });
  execFileSync(process.execPath, [path.join(scriptDir, "install.mjs")], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return readJson(path.join(home, ".claude.json"));
}

// A minimal old-checkout-style folder: install.mjs + commands/, optionally with
// a legacy root .mcp.json, no .claude-plugin/.
function makeCheckout(withMcpJson) {
  const dir = mkdtempSync(path.join(tmpdir(), "acp-checkout-"));
  copyFileSync(path.join(ROOT, "install.mjs"), path.join(dir, "install.mjs"));
  mkdirSync(path.join(dir, "commands"));
  for (const f of ["mistral.md", "mistral-model.md", "mistral-delegation.md"]) {
    copyFileSync(path.join(ROOT, "commands", f), path.join(dir, "commands", f));
  }
  if (withMcpJson) {
    writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({
      mcpServers: { [SERVER]: { command: "node", args: ["legacy.mjs"], env: withMcpJson } },
    }));
  }
  return dir;
}

// --- plugin.json is the source of truth ------------------------------------
const plugin = readJson(path.join(ROOT, ".claude-plugin", "plugin.json"));
const pluginServer = plugin.mcpServers?.[SERVER];
check(!!pluginServer, 'plugin.json parses and defines mcpServers["mistral-acp"]');
check(!!pluginServer?.env && Object.keys(pluginServer.env).length > 0, "plugin.json server has an env block");
check(!existsSync(path.join(ROOT, ".mcp.json")), "repo root has no .mcp.json");

// --- main install: real repo, temp home ------------------------------------
const home = mkdtempSync(path.join(tmpdir(), "acp-install-home-"));
const claudeJson = runInstall(ROOT, home);
const installed = claudeJson.mcpServers?.[SERVER];
check(!!installed, 'installer registers mcpServers["mistral-acp"] in ~/.claude.json');
check(installed?.command === "node" && installed?.type === "stdio", "installed server is stdio node");
check(installed?.args?.[0] === `${ROOT.replace(/\\/g, "/")}/bridge/server.mjs`, "installed args point at this repo's bridge/server.mjs");
check(sameJson(installed?.env, pluginServer?.env), "installed env equals plugin.json's env (all keys)");

// --- fallback: old checkout with only a root .mcp.json ----------------------
const legacyEnv = { MISTRAL_ACP_COMMAND: "legacy-agent", MISTRAL_ACP_MODEL: "legacy-model", MISTRAL_ACP_DEFAULT_MODE: "edit" };
const oldJson = runInstall(makeCheckout(legacyEnv), mkdtempSync(path.join(tmpdir(), "acp-install-oldhome-")));
check(sameJson(oldJson.mcpServers?.[SERVER]?.env, legacyEnv), "fallback: old checkout's .mcp.json env is used");

// --- fallback: neither file -> empty env ------------------------------------
const bareJson = runInstall(makeCheckout(null), mkdtempSync(path.join(tmpdir(), "acp-install-barehome-")));
check(sameJson(bareJson.mcpServers?.[SERVER]?.env, {}), "no plugin.json and no .mcp.json: env is {}");

process.exit(failed ? 1 : 0);
