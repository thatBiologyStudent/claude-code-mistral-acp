#!/usr/bin/env node
// MCP (stdio) server that drives an ACP agent such as Mistral Vibe (`vibe-acp`).
//
//   Claude Code  --MCP/JSON-RPC-->  this bridge  --ACP/JSON-RPC-->  vibe-acp
//
// No dependencies: both protocols are newline-delimited JSON-RPC 2.0 over stdio.
// stdout belongs to MCP; all diagnostics go to stderr.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { effective, setDelegation, readPolicy, OFF_NOTE, STATE_FILE, LIVE_LOG_FILE, getModelPrefs, setModelPrefs } from "../lib/delegation-state.mjs";

const CONFIG = {
  command: process.env.MISTRAL_ACP_COMMAND || "vibe-acp",
  args: parseArgs(process.env.MISTRAL_ACP_ARGS),
  defaultMode: process.env.MISTRAL_ACP_DEFAULT_MODE || "read-only",
  timeoutMs: Number(process.env.MISTRAL_ACP_TIMEOUT_MS) || 15 * 60 * 1000,
  // Agent session settings applied to every new session (empty = agent default).
  model: process.env.MISTRAL_ACP_MODEL || "",
  thinking: process.env.MISTRAL_ACP_THINKING || "",
  agent: process.env.MISTRAL_ACP_AGENT || "",
};
const MODES = ["read-only", "edit", "full"];
// Minimum ms between MCP progress notifications for text/thought events
// (tool and plan events are always sent immediately).
const PROGRESS_MS = Number(process.env.MISTRAL_ACP_PROGRESS_MS) || 500;
// Live transcript of each mistral_run turn. Unset/empty = default path,
// "off" = disabled, anything else = that path.
function resolveLiveLog() {
  const v = process.env.MISTRAL_ACP_LIVE_LOG;
  if (v === undefined || v.trim() === "") return LIVE_LOG_FILE;
  if (v.trim().toLowerCase() === "off") return null;
  return path.resolve(v);
}
const LIVE_LOG = resolveLiveLog();
// The agent's own approval mode for each bridge mode. With "ask", Vibe sends
// permission requests to the bridge, which enforces read-only/edit. "full"
// lets Vibe run everything without asking.
const AGENT_APPROVAL_MODE = { "read-only": "ask", edit: "ask", full: "auto-approve" };
const BRIDGE_INFO = { name: "mistral-acp-bridge", version: "0.1.0" };

function parseArgs(raw) {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return raw.split(" ").filter(Boolean);
  }
}

const log = (...a) => process.stderr.write(`[mistral-acp] ${a.join(" ")}\n`);

// ---------------------------------------------------------------------------
// Generic newline-delimited JSON-RPC peer
// ---------------------------------------------------------------------------
class RpcPeer {
  constructor(input, output, name) {
    this.output = output;
    this.name = name;
    this.nextId = 1;
    this.pending = new Map();
    this.requestHandler = async () => {
      throw rpcError(-32601, "Method not found");
    };
    this.notificationHandler = () => {};
    readline.createInterface({ input }).on("line", (line) => this.#onLine(line));
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  failAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  #send(msg) {
    if (!this.output.writable) return;
    this.output.write(JSON.stringify(msg) + "\n");
  }

  async #onLine(line) {
    line = line.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`${this.name}: ignoring non-JSON line: ${line.slice(0, 200)}`);
      return;
    }
    if (msg.method && msg.id !== undefined) {
      try {
        const result = await this.requestHandler(msg.method, msg.params ?? {});
        this.#send({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
      } catch (e) {
        const error = e?.rpc ?? { code: -32603, message: String(e?.message ?? e) };
        this.#send({ jsonrpc: "2.0", id: msg.id, error });
      }
    } else if (msg.method) {
      try {
        this.notificationHandler(msg.method, msg.params ?? {});
      } catch (e) {
        log(`${this.name}: notification handler failed: ${e?.stack ?? e}`);
      }
    } else if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, method } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(`${method}: ${msg.error.message}`);
        err.rpc = msg.error;
        reject(err);
      } else resolve(msg.result);
    }
  }
}

function rpcError(code, message, data) {
  const e = new Error(message);
  e.rpc = { code, message, ...(data !== undefined && { data }) };
  return e;
}

// ---------------------------------------------------------------------------
// ACP client side: one agent process, many sessions
// ---------------------------------------------------------------------------
class AcpClient {
  constructor() {
    this.proc = null;
    this.peer = null;
    this.ready = null;
    this.agentInfo = null;
    this.sessions = new Map(); // sessionId -> { cwd, mode, turn, configOptions, modes }
    this.catalog = null; // configOptions of the first session: what the agent offers
    this.stderrTail = "";
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const isWin = process.platform === "win32";
      const quote = (s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
      const proc = isWin
        ? spawn([CONFIG.command, ...CONFIG.args].map(quote).join(" "), {
            shell: true,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(CONFIG.command, CONFIG.args, { stdio: ["pipe", "pipe", "pipe"] });
      this.proc = proc;
      const peer = new RpcPeer(proc.stdout, proc.stdin, "acp");

      proc.stderr.on("data", (d) => {
        this.stderrTail = (this.stderrTail + d.toString()).slice(-4000);
      });
      const exited = new Promise((_, reject) => {
        proc.on("error", (e) => reject(new Error(`could not start "${CONFIG.command}": ${e.message}`)));
        proc.on("exit", (code, sig) => {
          const err = new Error(
            `ACP agent exited (code ${code ?? sig}).` +
              (this.stderrTail ? `\nAgent stderr (tail):\n${this.stderrTail.trim()}` : "")
          );
          peer.failAll(err);
          // After mistral_reset a new agent may already be running: only
          // clear state that still belongs to this process.
          if (this.proc === proc) this.#reset();
          reject(err);
        });
      });
      exited.catch(() => {}); // only surfaced through the race below

      this.peer = peer;
      peer.requestHandler = (m, p) => this.#onAgentRequest(m, p);
      peer.notificationHandler = (m, p) => this.#onAgentNotification(m, p);

      const init = await Promise.race([
        peer.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
          clientInfo: BRIDGE_INFO,
        }),
        exited,
      ]);
      this.agentInfo = init;
      this.exited = exited;
      log(`connected to ACP agent (protocol ${init?.protocolVersion}, ${init?.agentInfo?.name ?? CONFIG.command})`);
      return init;
    })();
    this.ready.catch(() => this.#reset());
    return this.ready;
  }

  #reset() {
    this.ready = null;
    this.peer = null;
    this.proc = null;
    this.sessions.clear();
  }

  stop() {
    if (this.proc) {
      // With shell:true on Windows, proc is cmd.exe: kill the whole tree.
      if (process.platform === "win32" && this.proc.pid) {
        spawn("taskkill", ["/pid", String(this.proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else this.proc.kill();
      this.#reset();
    }
  }

  async newSession(cwd, mode) {
    await this.start();
    let res;
    try {
      res = await this.peer.request("session/new", { cwd, mcpServers: [] });
    } catch (e) {
      if (e.rpc?.code === -32000 || /auth/i.test(e.message)) {
        throw new Error(
          `${e.message}\nThe agent needs authentication. Run \`${CONFIG.command} --setup\` (or \`vibe\`) once in a terminal to sign in or set MISTRAL_API_KEY.`
        );
      }
      throw e;
    }
    this.sessions.set(res.sessionId, {
      cwd,
      mode: null,
      turn: null,
      configOptions: res.configOptions ?? [],
      modes: res.modes ?? null,
    });
    this.catalog ??= res.configOptions ?? [];
    return res.sessionId;
  }

  async closeSession(sessionId) {
    this.sessions.delete(sessionId);
    if (this.agentInfo?.agentCapabilities?.sessionCapabilities?.close) {
      await this.peer?.request("session/close", { sessionId }).catch(() => {});
    }
  }

  /** Current value of a config option, found by id or category. */
  getOption(sessionId, key) {
    const opts = this.sessions.get(sessionId)?.configOptions ?? [];
    return opts.find((o) => o.id === key || o.category === key);
  }

  /** Set an agent config option (model, thinking, agent, mode...) if it differs. */
  async setOption(sessionId, key, value) {
    const s = this.sessions.get(sessionId);
    const opt = this.getOption(sessionId, key);
    if (!opt) {
      // Older agents: approval mode via session/set_mode.
      if (key === "mode" && s.modes?.availableModes?.some((m) => m.id === value)) {
        if (s.modes.currentModeId !== value) {
          await this.peer.request("session/set_mode", { sessionId, modeId: value });
          s.modes.currentModeId = value;
        }
        return;
      }
      throw new Error(`The agent has no "${key}" setting.`);
    }
    if (opt.currentValue === value) return;
    const values = flattenOptions(opt.options).map((o) => o.value);
    if (!values.includes(value)) {
      throw new Error(`Invalid ${key} "${value}". Available: ${values.join(", ")}`);
    }
    const res = await this.peer.request("session/set_config_option", { sessionId, configId: opt.id, value });
    if (res?.configOptions) s.configOptions = res.configOptions;
    else opt.currentValue = value;
  }

  async prompt(sessionId, text, mode, settings = {}, opts = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Unknown session_id ${sessionId} (the agent may have restarted). Omit session_id to start a new session.`);
    if (s.turn) throw new Error(`Session ${sessionId} is already busy with another prompt.`);
    // Model first: the thinking levels on offer depend on the model.
    // Keys listed in settings.soft are defaults, not explicit requests: if the
    // agent no longer offers that value, keep the agent's own and warn.
    const warnings = [];
    for (const key of ["model", "agent", "thinking"]) {
      if (!settings[key]) continue;
      try {
        await this.setOption(sessionId, key, settings[key]);
      } catch (e) {
        if (!settings.soft?.includes(key)) throw e;
        const now = this.getOption(sessionId, key)?.currentValue ?? "agent default";
        warnings.push(`default ${key} "${settings[key]}" is not available (${e.message}); used "${now}" instead. Change it with /mistral-model.`);
      }
    }
    if (s.mode !== mode) {
      const approval = AGENT_APPROVAL_MODE[mode];
      if (this.getOption(sessionId, "mode") || s.modes) {
        await this.setOption(sessionId, "mode", approval).catch((e) => log(`could not set agent mode: ${e.message}`));
      }
    }
    s.mode = mode;
    const turn = { text: "", thoughts: 0, toolCalls: new Map(), plan: null, written: [], denied: [], warnings, onEvent: opts.onEvent ?? null };
    s.turn = turn;

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        this.peer?.notify("session/cancel", { sessionId });
        reject(new Error(`timed out after ${CONFIG.timeoutMs / 1000}s (sent session/cancel)`));
      }, CONFIG.timeoutMs);
    });
    try {
      const res = await Promise.race([
        this.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
        timeout,
        this.exited,
      ]);
      return { stopReason: res?.stopReason ?? "unknown", ...turn };
    } catch (e) {
      e.partial = turn;
      throw e;
    } finally {
      clearTimeout(timer);
      s.turn = null;
    }
  }

  // --- agent -> client notifications -------------------------------------
  /** Deliver a turn event to the listener; a listener failure never breaks the turn. */
  #emit(turn, ev) {
    if (!turn.onEvent) return;
    try {
      turn.onEvent(ev);
    } catch (e) {
      log(`turn event listener failed: ${e?.message ?? e}`);
    }
  }

  #onAgentNotification(method, params) {
    if (method !== "session/update") return;
    const session = this.sessions.get(params.sessionId);
    const u = params.update;
    if (session && u?.configOptions) session.configOptions = u.configOptions;
    if (session?.modes && u?.sessionUpdate === "current_mode_update") session.modes.currentModeId = u.currentModeId;
    const turn = session?.turn;
    if (!turn || !u) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text") {
          turn.text += u.content.text;
          this.#emit(turn, { type: "text", text: u.content.text });
        }
        break;
      case "agent_thought_chunk":
        turn.thoughts++;
        this.#emit(turn, { type: "thought" });
        break;
      case "tool_call": {
        // Keep the text before and after a tool call as separate paragraphs.
        if (turn.text && !turn.text.endsWith("\n\n")) turn.text = turn.text.replace(/\n*$/, "\n\n");
        const tc = {
          title: u.title ?? "tool",
          kind: u.kind ?? "other",
          status: u.status ?? "pending",
          locations: (u.locations ?? []).map((l) => l.path),
        };
        turn.toolCalls.set(u.toolCallId, tc);
        this.#emit(turn, { type: "tool", id: u.toolCallId, ...tc });
        break;
      }
      case "tool_call_update": {
        const tc = turn.toolCalls.get(u.toolCallId) ?? { title: "tool", kind: "other", locations: [] };
        if (u.title) tc.title = u.title;
        if (u.kind) tc.kind = u.kind;
        if (u.status) tc.status = u.status;
        if (u.locations) tc.locations = u.locations.map((l) => l.path);
        turn.toolCalls.set(u.toolCallId, tc);
        this.#emit(turn, { type: "tool", id: u.toolCallId, ...tc });
        break;
      }
      case "plan":
        turn.plan = u.entries ?? null;
        this.#emit(turn, { type: "plan", entries: u.entries ?? [] });
        break;
    }
  }

  // --- agent -> client requests ------------------------------------------
  async #onAgentRequest(method, params) {
    const s = this.sessions.get(params.sessionId);
    if (!s) throw rpcError(-32602, `unknown session ${params.sessionId}`);
    switch (method) {
      case "session/request_permission":
        return this.#permission(s, params);
      case "fs/read_text_file": {
        const p = confine(s.cwd, params.path);
        let content = await readFile(p, "utf8");
        if (params.line != null || params.limit != null) {
          const lines = content.split("\n");
          const start = Math.max(0, (params.line ?? 1) - 1);
          content = lines.slice(start, params.limit != null ? start + params.limit : undefined).join("\n");
        }
        return { content };
      }
      case "fs/write_text_file": {
        if (s.mode === "read-only") {
          s.turn?.denied.push(`write ${params.path}`);
          throw rpcError(-32000, "Writes are not allowed in read-only mode.");
        }
        const p = confine(s.cwd, params.path);
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, params.content, "utf8");
        s.turn?.written.push(path.relative(s.cwd, p));
        return null;
      }
      default:
        throw rpcError(-32601, `Method not supported by bridge: ${method}`);
    }
  }

  #permission(s, params) {
    const tc = params.toolCall ?? {};
    const kind = tc.kind ?? s.turn?.toolCalls.get(tc.toolCallId)?.kind ?? "other";
    const locations = (tc.locations ?? []).map((l) => l.path);
    const allowedKinds = {
      "read-only": ["read", "search", "think", "fetch"],
      edit: ["read", "search", "think", "fetch", "edit", "move", "delete"],
      full: ["read", "search", "think", "fetch", "edit", "move", "delete", "execute", "other"],
    }[s.mode];
    const inside = locations.every((p) => isInside(s.cwd, p));
    const allow = allowedKinds.includes(kind) && inside;

    const pick = (kinds) => params.options?.find((o) => kinds.includes(o.kind));
    const option = allow ? pick(["allow_once", "allow_always"]) : pick(["reject_once", "reject_always"]);
    if (!allow) {
      s.turn?.denied.push(`${kind}: ${tc.title ?? tc.toolCallId}${inside ? "" : " (outside cwd)"}`);
    }
    if (!option) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
}

// ACP select options may be flat or grouped ({ group, name, options: [...] }).
function flattenOptions(options = []) {
  return options.flatMap((o) => (Array.isArray(o.options) ? o.options : [o]));
}

function isInside(root, p) {
  const abs = path.resolve(root, p);
  let rel = path.relative(root, abs);
  if (process.platform === "win32") rel = path.relative(root.toLowerCase(), abs.toLowerCase());
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function confine(root, p) {
  if (!isInside(root, p)) throw rpcError(-32000, `Path is outside the session directory: ${p}`);
  return path.resolve(root, p);
}

// ---------------------------------------------------------------------------
// Live progress: MCP notifications/progress + a human-readable log file
// ---------------------------------------------------------------------------

/** One short single-line message, max ~120 chars. */
function oneLine(s, max = 120) {
  const flat = String(s ?? "").replace(/\s*\n+\s*/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/**
 * Sends MCP notifications/progress for one turn. Tool and plan events go out
 * immediately; text/thought events are coalesced to at most one per
 * PROGRESS_MS window, latest wins. Failures never break the run.
 */
class ProgressSender {
  constructor(peer, progressToken) {
    this.peer = peer;
    this.token = progressToken;
    this.count = 0;
    this.lastSent = 0;
    this.pending = null;
    this.timer = null;
    this.text = "";
  }

  #send(message) {
    try {
      this.peer.notify("notifications/progress", {
        progressToken: this.token,
        progress: ++this.count,
        message: oneLine(message),
      });
      this.lastSent = Date.now();
    } catch {
      // A notification failure must never break the run.
    }
  }

  #throttled(message) {
    this.pending = message;
    const wait = PROGRESS_MS - (Date.now() - this.lastSent);
    if (wait <= 0) this.#flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.#flush();
      }, wait);
      this.timer.unref?.();
    }
  }

  #flush() {
    if (this.pending == null) return;
    const m = this.pending;
    this.pending = null;
    this.#send(m);
  }

  event(ev) {
    switch (ev.type) {
      case "tool": {
        // Text before and after a tool call are separate paragraphs: end the
        // accumulated text so the "last line" after the call is the new text.
        if (this.text && !this.text.endsWith("\n")) this.text += "\n";
        let m = `Mistral: ${ev.title} [${ev.status}]`;
        const loc = ev.locations?.[0];
        if (loc && !String(ev.title).includes(loc)) m += ` — ${loc}`;
        this.#send(m);
        break;
      }
      case "plan": {
        const entries = ev.entries ?? [];
        const done = entries.filter((e) => e.status === "completed").length;
        const now = entries.find((e) => e.status === "in_progress");
        this.#send(`Mistral plan: ${done}/${entries.length} done` + (now ? ` — now: ${now.content}` : ""));
        break;
      }
      case "text": {
        this.text += ev.text;
        const lines = this.text.split("\n").map((l) => l.trim()).filter(Boolean);
        const last = lines[lines.length - 1];
        if (last) this.#throttled(`Mistral: ${last}`);
        break;
      }
      case "thought":
        this.#throttled("Mistral is thinking…");
        break;
    }
  }

  /** Final notification when the turn ends; drops anything still coalesced. */
  finish(outcome) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.#send(outcome === "done" ? "Mistral: done" : "Mistral: error");
  }
}

const LIVE_LOG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Appends a human-readable transcript of one mistral_run turn to the live log
 * file. Uses appendFileSync per event; logging never throws (first failure is
 * reported once to stderr and logging then stays silent).
 */
class LiveLog {
  constructor(file) {
    this.file = file;
    this.failed = false;
    this.thinking = false;
    this.toolStatus = new Map();
    this.t0 = Date.now();
  }

  #append(s) {
    if (this.failed) return;
    try {
      appendFileSync(this.file, s);
    } catch (e) {
      this.failed = true;
      log(`live log disabled after write error: ${e?.message ?? e}`);
    }
  }

  start({ sessionId, mode, model, cwd, prompt }) {
    this.t0 = Date.now();
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      // Rotate: a log over 2 MB at turn start becomes live.log.1.
      if (statSync(this.file).size > LIVE_LOG_MAX_BYTES) {
        rmSync(this.file + ".1", { force: true });
        renameSync(this.file, this.file + ".1");
      }
    } catch {
      // Missing file, or rotation failed: just keep appending.
    }
    this.#append(`\n===== ${new Date().toISOString()} mistral_run session ${sessionId} (${mode}, ${model}) cwd ${cwd} =====\n`);
    let p = String(prompt ?? "");
    const cut = p.length > 300;
    if (cut) p = p.slice(0, 300);
    this.#append(p.split("\n").map((l) => "> " + l).join("\n") + (cut ? "…" : "") + "\n");
  }

  event(ev) {
    switch (ev.type) {
      case "text":
        this.thinking = false;
        this.#append(ev.text);
        break;
      case "thought":
        // Thoughts are not logged; one marker per thinking stretch.
        if (!this.thinking) {
          this.thinking = true;
          this.#append("\n[thinking…]\n");
        }
        break;
      case "tool": {
        this.thinking = false;
        const prev = this.toolStatus.get(ev.id);
        this.toolStatus.set(ev.id, ev.status);
        const loc = ev.locations?.[0] ?? "";
        if (prev === undefined || ((ev.status === "completed" || ev.status === "failed") && ev.status !== prev)) {
          this.#append(`\n[tool] ${ev.title} (${ev.kind}) ${ev.status}${loc ? " " + loc : ""}\n`);
        }
        break;
      }
      case "plan": {
        this.thinking = false;
        const mark = { completed: "[x]", in_progress: "[>]", pending: "[ ]" };
        const line = (ev.entries ?? []).map((e) => `${mark[e.status] ?? "[ ]"} ${e.content}`).join("  ");
        this.#append(`\n[plan] ${line}\n`);
        break;
      }
    }
  }

  end({ stopReason, error }) {
    const secs = ((Date.now() - this.t0) / 1000).toFixed(1);
    this.#append(error ? `\n----- error: ${oneLine(error, 300)} -----\n` : `\n----- done in ${secs} s (${stopReason}) -----\n`);
  }
}

// ---------------------------------------------------------------------------
// MCP server side
// ---------------------------------------------------------------------------
const acp = new AcpClient();

const TOOLS = [
  {
    name: "mistral_run",
    description:
      "Send a task to Mistral Vibe (an external coding agent, via ACP) and wait for it to finish. " +
      "Mistral has not seen this conversation: give it a self-contained brief. " +
      "Returns its final answer, the tool calls it made and files written. " +
      "Pass the returned session_id to continue the same conversation with Mistral.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task or question for Mistral." },
        cwd: { type: "string", description: "Absolute project directory Mistral works in. Defaults to the bridge's working directory." },
        session_id: { type: "string", description: "Continue an existing Mistral session instead of starting a new one." },
        mode: {
          type: "string",
          enum: MODES,
          description:
            "What Mistral may do: read-only (read/search only), edit (also modify files inside cwd), full (also run shell commands). Default read-only.",
        },
        model: { type: "string", description: "Model id (see mistral_models). Defaults to the configured default model." },
        thinking: { type: "string", description: "Thinking level for the model (see mistral_models)." },
        agent: { type: "string", description: "Vibe agent profile (see mistral_models)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "mistral_models",
    description: "List the models, thinking levels and agent profiles the Mistral agent offers, and the configured defaults.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "mistral_set_model",
    description:
      "Save the default Mistral model (and optionally thinking level) for new mistral_run sessions. " +
      "Validated against what the agent currently offers (see mistral_models). reset: true clears the saved choice.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model id from mistral_models." },
        thinking: { type: "string", description: "Thinking level offered for that model." },
        reset: { type: "boolean", description: "Clear the saved choice and fall back to the default from .claude-plugin/plugin.json (mcpServers)." },
      },
    },
  },
  {
    name: "mistral_delegation",
    description:
      "Turn the 'Claude plans, Mistral implements' workflow on or off, or show its state. " +
      "The setting persists for future sessions. The result says how to behave for the rest of this session: follow it.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["on", "off", "status", "inherit"], description: "inherit = remove this project's override (project scope only)." },
        scope: { type: "string", enum: ["global", "project"], description: "Default global. project = only for cwd." },
        cwd: { type: "string", description: "Absolute project directory (needed for project scope and status)." },
      },
      required: ["action"],
    },
  },
  {
    name: "mistral_reset",
    description: "Stop the Mistral agent process and forget all sessions. Use if it hangs or after changing its config.",
    inputSchema: { type: "object", properties: {} },
  },
];

function formatResult(sessionId, r, mode) {
  const out = [r.text.trim() || "(Mistral returned no message text)", "", "---"];
  out.push(`session_id: ${sessionId}`, `mode: ${mode}`, `stop_reason: ${r.stopReason ?? "error"}`);
  const current = ["model", "thinking", "agent"]
    .map((k) => [k, acp.getOption(sessionId, k)?.currentValue])
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`);
  if (current.length) out.push(`settings: ${current.join(", ")}`);
  if (r.toolCalls?.size) {
    out.push("tool calls:");
    for (const tc of r.toolCalls.values()) {
      const where = tc.locations?.length ? ` [${tc.locations.join(", ")}]` : "";
      out.push(`  - (${tc.kind}, ${tc.status}) ${tc.title}${where}`);
    }
  }
  if (r.written?.length) out.push(`files written via bridge: ${r.written.join(", ")}`);
  if (r.denied?.length) out.push(`denied by bridge (${mode} mode): ${r.denied.join("; ")}`);
  for (const w of r.warnings ?? []) out.push(`warning: ${w}`);
  if (r.plan?.length) out.push("plan:", ...r.plan.map((e) => `  - [${e.status}] ${e.content}`));
  return out.join("\n");
}

async function callTool(name, args, opts = {}) {
  if (name === "mistral_reset") {
    acp.stop();
    return { content: [{ type: "text", text: "Mistral agent stopped; sessions cleared." }] };
  }
  if (name === "mistral_delegation") {
    const cwd = path.resolve(args.cwd || process.cwd());
    const scope = args.scope === "project" ? "project" : "global";
    const action = args.action;
    if (action === "inherit" && scope !== "project") {
      return { isError: true, content: [{ type: "text", text: "inherit only applies to scope project." }] };
    }
    const state =
      action === "status" ? effective(cwd) : setDelegation(scope, action === "inherit" ? "inherit" : action === "on", cwd);
    const head =
      action === "status"
        ? `Delegation is ${state.enabled ? "ON" : "OFF"} for ${cwd} (${state.source}).`
        : `Saved: ${scope} ${action === "inherit" ? "override removed" : action}. Effective for ${cwd}: ${state.enabled ? "ON" : "OFF"} (${state.source}). State file: ${STATE_FILE}`;
    let howTo = "";
    if (action !== "status") {
      howTo = state.enabled
        ? "\n\nFor the rest of this session, follow this workflow:\n\n" + readPolicy()
        : "\n\nFor the rest of this session: " + OFF_NOTE(state.source) + " Disregard the Mistral workflow policy from session start.";
    }
    return { content: [{ type: "text", text: head + howTo }] };
  }
  if (name === "mistral_set_model") {
    try {
      return { content: [{ type: "text", text: await setDefaultModel(args) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Mistral ACP error: ${e.message}` }] };
    }
  }
  if (name === "mistral_models") {
    try {
      return { content: [{ type: "text", text: await listModels() }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Mistral ACP error: ${e.message}` }] };
    }
  }
  if (name !== "mistral_run") throw rpcError(-32602, `Unknown tool: ${name}`);

  const mode = MODES.includes(args.mode) ? args.mode : CONFIG.defaultMode;
  const cwd = path.resolve(args.cwd || process.cwd());
  let sessionId = args.session_id;
  // Configured defaults apply to new sessions; follow-ups keep their settings unless overridden.
  const settings = sessionId
    ? { model: args.model, thinking: args.thinking, agent: args.agent }
    : {
        model: args.model || defaultModel().model,
        thinking: args.thinking || defaultModel().thinking,
        agent: args.agent || CONFIG.agent,
        soft: [!args.model && "model", !args.thinking && "thinking", !args.agent && "agent"].filter(Boolean),
      };
  let live = null;
  try {
    if (!sessionId) sessionId = await acp.newSession(cwd, mode);
    live = LIVE_LOG ? new LiveLog(LIVE_LOG) : null;
    const progress = opts.progressToken != null ? new ProgressSender(mcp, opts.progressToken) : null;
    const onEvent = (ev) => {
      progress?.event(ev);
      live?.event(ev);
    };
    live?.start({
      sessionId,
      mode,
      model: settings.model || acp.getOption(sessionId, "model")?.currentValue || "(agent default)",
      cwd,
      prompt: args.prompt,
    });
    let r;
    try {
      r = await acp.prompt(sessionId, String(args.prompt ?? ""), mode, settings, { onEvent });
    } catch (e) {
      live?.end({ error: e.message });
      progress?.finish("error");
      throw e;
    }
    live?.end({ stopReason: r.stopReason });
    progress?.finish("done");
    return { content: [{ type: "text", text: formatResult(sessionId, r, mode) + (live ? `\nLive log: ${live.file}` : "") }] };
  } catch (e) {
    const partial = e.partial ? "\n\nPartial output before the error:\n" + formatResult(sessionId, e.partial, mode) : "";
    return { isError: true, content: [{ type: "text", text: `Mistral ACP error: ${e.message}${partial}` + (live ? `\nLive log: ${live.file}` : "") }] };
  }
}

/** Saved choice (/mistral-model) wins over the plugin.json (mcpServers) default. */
function defaultModel() {
  const saved = getModelPrefs();
  return { model: saved.model || CONFIG.model, thinking: saved.thinking || CONFIG.thinking };
}

async function loadCatalog() {
  if (!acp.catalog) {
    const id = await acp.newSession(path.resolve(process.cwd()), null);
    await acp.closeSession(id);
  }
  return acp.catalog;
}

async function setDefaultModel(args) {
  if (args.reset) {
    setModelPrefs({ model: "", thinking: "" });
    const d = defaultModel();
    return `Saved model choice cleared. New sessions use model=${d.model || "(agent default)"}, thinking=${d.thinking || "(agent default)"}.`;
  }
  const catalog = await loadCatalog();
  const modelOpt = catalog.find((o) => o.category === "model" || o.id === "model");
  const models = flattenOptions(modelOpt?.options);
  const model = args.model || defaultModel().model;
  const entry = models.find((m) => m.value === model);
  if (args.model && !entry) {
    throw new Error(`Unknown model "${args.model}". Available: ${models.map((m) => m.value).join(", ")}`);
  }
  if (args.thinking) {
    const levels = entry?._meta?.thinking_levels ??
      flattenOptions(catalog.find((o) => o.category === "thought_level")?.options).map((o) => o.value);
    if (levels.length && !levels.includes(args.thinking)) {
      throw new Error(`Thinking level "${args.thinking}" isn't offered for ${model}. Available: ${levels.join(", ")}`);
    }
  }
  const saved = setModelPrefs({
    model: args.model,
    // A new model may not support the old thinking level: reset it unless given.
    thinking: args.thinking ?? (args.model ? "" : undefined),
  });
  return `Saved. New mistral_run sessions use model=${saved.model || CONFIG.model || "(agent default)"}` +
    `, thinking=${saved.thinking || "(agent default)"}. Running Mistral sessions keep their model unless a call passes \`model\`.`;
}

async function listModels() {
  await loadCatalog();
  const out = [];
  for (const opt of acp.catalog) {
    if (!["model", "thought_level", "mode"].includes(opt.category) && opt.id !== "agent") continue;
    out.push(`${opt.name ?? opt.id} (${opt.id}), agent default: ${opt.currentValue}`);
    for (const o of flattenOptions(opt.options)) {
      const levels = o._meta?.thinking_levels ? ` [thinking: ${o._meta.thinking_levels.join("/")}]` : "";
      const desc = o.description && o.description !== o.value ? ` - ${o.description}` : "";
      out.push(`  - ${o.value}: ${o.name ?? o.value}${desc}${levels}`);
    }
  }
  if (!out.length) out.push("The agent does not advertise any selectable settings.");
  out.push(
    "",
    `Default for new sessions: model=${defaultModel().model || "(agent default)"}, thinking=${defaultModel().thinking || "(agent default)"}, agent=${CONFIG.agent || "(agent default)"}` +
      (getModelPrefs().model ? " (saved with /mistral-model)" : " (from .claude-plugin/plugin.json; change with /mistral-model)"),
    "Note: the agent's approval mode is set by the bridge from mistral_run's `mode` (read-only/edit -> ask, full -> auto-approve)."
  );
  return out.join("\n");
}

const mcp = new RpcPeer(process.stdin, process.stdout, "mcp");
mcp.requestHandler = async (method, params) => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: BRIDGE_INFO,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call":
      return callTool(params.name, params.arguments ?? {}, { progressToken: params._meta?.progressToken });
    default:
      throw rpcError(-32601, `Method not found: ${method}`);
  }
};
process.stdin.on("end", () => {
  acp.stop();
  process.exit(0);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => (acp.stop(), process.exit(0)));
