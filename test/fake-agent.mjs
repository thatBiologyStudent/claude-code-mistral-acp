// Minimal fake ACP agent for testing the bridge without a Mistral account.
// It reads a file through the client, asks permission to edit, writes a file, and replies.
import readline from "node:readline";

const config = [
  { id: "mode", category: "mode", type: "select", currentValue: "accept-edits",
    options: ["ask", "accept-edits", "auto-approve"].map((value) => ({ value, name: value })) },
  { id: "model", category: "model", type: "select", currentValue: "big-model",
    options: [{ value: "big-model", name: "Big" }, { value: "flash-model", name: "Flash", _meta: { thinking_levels: ["low", "max"] } }] },
];
let nextId = 1000;
const pending = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) return pending.get(msg.id)?.(msg);
  const { id, method, params } = msg;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake-agent" } } });
  if (method === "session/new") return send({ id, result: { sessionId: "sess-1", configOptions: config } });
  if (method === "session/close") return send({ id, result: {} });
  if (method === "session/set_config_option") {
    const opt = config.find((o) => o.id === params.configId);
    if (!opt || !opt.options.some((o) => o.value === params.value)) return send({ id, error: { code: -32602, message: "bad option" } });
    opt.currentValue = params.value;
    return send({ id, result: { configOptions: config } });
  }
  if (method === "session/prompt") {
    const sid = params.sessionId;
    if (params.prompt[0].text.includes("glue")) {
      // Text, tool call, text — with pauses so the bridge's progress throttle
      // sends each piece (smoke test: pre/post-tool text must not glue).
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PRE-TOOL alpha beta" } });
      update(sid, { sessionUpdate: "tool_call", toolCallId: "t9", title: "Read input.txt", kind: "read", status: "pending", locations: [{ path: "input.txt" }] });
      await new Promise((r) => setTimeout(r, 700));
      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t9", status: "completed" });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "POST-TOOL gamma delta" } });
      await new Promise((r) => setTimeout(r, 1200));
      return send({ id, result: { stopReason: "end_turn" } });
    }
    const settings = config.map((o) => `${o.id}=${o.currentValue}`).join(",");
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `[${settings}] ` } });
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm, what should I do" } });
    update(sid, { sessionUpdate: "plan", entries: [
      { content: "Read input.txt", status: "completed" },
      { content: "Edit output.txt", status: "in_progress" },
      { content: "Report back", status: "pending" },
    ] });
    const read = await request("fs/read_text_file", { sessionId: sid, path: "input.txt" });
    update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit output.txt", kind: "edit", status: "pending", locations: [{ path: "output.txt" }] });
    const perm = await request("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "t1", kind: "edit", title: "Edit output.txt", locations: [{ path: "output.txt" }] },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const allowed = perm.result?.outcome?.optionId === "yes";
    let wrote = "skipped";
    if (allowed) {
      const w = await request("fs/write_text_file", { sessionId: sid, path: "output.txt", content: read.result.content.toUpperCase() });
      wrote = w.error ? `error: ${w.error.message}` : "ok";
    }
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed" });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Got "${params.prompt[0].text}". ` } });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Read ${read.result?.content?.length ?? "?"} chars; permission=${allowed}; write=${wrote}.` } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
});
