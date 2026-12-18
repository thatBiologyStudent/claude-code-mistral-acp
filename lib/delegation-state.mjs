// On/off state for the Mistral delegation policy, shared by the SessionStart
// hook and the bridge's `mistral_delegation` tool.
//
// Stored in ~/.claude/mistral-acp/delegation.json:
//   { "global": true, "projects": { "d:/path/to/project": false } }
// A project entry overrides the global switch. MISTRAL_DELEGATION=off in the
// environment overrides both.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STATE_FILE = path.join(os.homedir(), ".claude", "mistral-acp", "delegation.json");
export const LIVE_LOG_FILE = path.join(os.homedir(), ".claude", "mistral-acp", "live.log");
export const POLICY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks", "delegation-policy.md");

export function projectKey(dir) {
  let p = path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") p = p.toLowerCase();
  return p;
}

export function readState() {
  let s = {};
  try {
    s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {}
  return {
    ...s,
    global: s.global !== false,
    projects: s.projects && typeof s.projects === "object" ? s.projects : {},
    model: s.model || "", // saved default model ("" = use plugin.json mcpServers / agent default)
    thinking: s.thinking || "",
  };
}

/** Saved default model + thinking level (set with /mistral-model). */
export function getModelPrefs() {
  const { model, thinking } = readState();
  return { model, thinking };
}

export function setModelPrefs({ model, thinking }) {
  const state = readState();
  if (model !== undefined) state.model = model || "";
  if (thinking !== undefined) state.thinking = thinking || "";
  writeState(state);
  return { model: state.model, thinking: state.thinking };
}

function writeState(state) {
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

/** { enabled, source } for a project directory. */
export function effective(dir) {
  if ((process.env.MISTRAL_DELEGATION || "").toLowerCase() === "off") {
    return { enabled: false, source: "MISTRAL_DELEGATION=off environment variable" };
  }
  const state = readState();
  const key = projectKey(dir);
  if (key in state.projects) {
    return { enabled: state.projects[key], source: `project setting for ${key}` };
  }
  return { enabled: state.global, source: "global setting" };
}

/**
 * scope "global": set the global switch.
 * scope "project": set (on/off) or clear ("inherit") an override for dir.
 */
export function setDelegation(scope, value, dir) {
  const state = readState();
  if (scope === "global") {
    state.global = value === true;
  } else {
    const key = projectKey(dir);
    if (value === "inherit") delete state.projects[key];
    else state.projects[key] = value === true;
  }
  writeState(state);
  return effective(dir);
}

export function readPolicy() {
  const policy = readFileSync(POLICY_FILE, "utf8");
  // A single quote in the path would break the single-quoted shell commands in
  // the policy; leave the {{LIVE_LOG}} placeholders as is rather than escape.
  if (LIVE_LOG_FILE.includes("'")) return policy;
  return policy.replaceAll("{{LIVE_LOG}}", LIVE_LOG_FILE);
}

export const OFF_NOTE = (source) =>
  `Mistral delegation is OFF for this session (${source}). Write code yourself as usual; ` +
  `the Mistral tools (mistral_run etc.) stay available if the user asks for them. ` +
  `The user can turn delegation on with /mistral-delegation on.`;

export const ON_FOOTER =
  "\n\nThe user can switch this workflow off with `/mistral-delegation off` (global) or `/mistral-delegation off project` (this folder only).";
