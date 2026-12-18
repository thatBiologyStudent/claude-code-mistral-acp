# mistral-acp: Mistral Vibe inside Claude Code

Let Claude Code hand implementation work to **Mistral Vibe** (or any other
[Agent Client Protocol](https://agentclientprotocol.com) agent): Claude plans and reviews,
Mistral writes the code.

```
Claude Code ──MCP──▶ bridge/server.mjs ──ACP (stdio)──▶ vibe-acp ──▶ Mistral API
```

Claude stays the main agent. Mistral runs its own agent loop and tools on a task Claude
hands it, and the bridge returns Mistral's answer, the tool calls it made and any files
it wrote.

> Unofficial community project. Not affiliated with or endorsed by Mistral AI or Anthropic.

## Quick start

You need [Node.js](https://nodejs.org) 18 or newer, Claude Code (desktop app or CLI), and Mistral Vibe.

1. **Install Mistral Vibe and sign in** (needs [uv](https://docs.astral.sh/uv/)):
   ```powershell
   uv tool install mistral-vibe
   ```
   ```powershell
   vibe-acp --setup
   ```
2. **Get this repo:**
   ```powershell
   git clone https://github.com/thatBiologyStudent/claude-code-mistral-acp.git
   ```
3. **Install it into Claude Code:**
   ```powershell
   node claude-code-mistral-acp/install.mjs
   ```
4. **Start a new Claude Code session** and run `/mistral-delegation status`. It should report
   that delegation is on. Then ask Claude to build something.

Keep the cloned folder where it is: Claude Code runs the bridge and the hook from it. To update,
`git pull` in that folder (run `node install.mjs` again only if you moved it).

## The workflow it sets up

While it is installed, a `SessionStart` hook gives Claude this policy
([hooks/delegation-policy.md](hooks/delegation-policy.md)):

1. **Claude plans.** It investigates the code and writes a concrete brief.
2. **Mistral implements.** It gets the brief via `mistral_run` in `full` mode, using Mistral 5 Flash by default.
3. **Claude reviews** the real diff and runs the checks itself.
4. **Claude sends review notes** back into the same Mistral session, then reviews again.
5. **Claude codes itself only when Mistral is stuck.** That means the same problem survives two fix
   rounds, Mistral says it can't do it, or the bridge fails twice. Claude also codes when you tell it to.

To change the policy, edit `hooks/delegation-policy.md`.

## Switches

**Delegation on/off:** `/mistral-delegation`

| Command | Effect |
|---|---|
| `/mistral-delegation` or `/mistral-delegation status` | Show whether it's on here, and why |
| `/mistral-delegation off` / `on` | Global switch, for every project |
| `/mistral-delegation off project` / `on project` | Override for the current folder only |
| `/mistral-delegation inherit project` | Remove this folder's override |

Changes apply to the current session right away, and to every session after it. A folder
override beats the global switch. The `MISTRAL_DELEGATION=off` environment variable beats both.

**Model:** `/mistral-model`

- `/mistral-model` lists the models Vibe offers right now, and lets you pick one.
- `/mistral-model mistral-large-4-0 high` sets the model and thinking level directly. Both are
  checked against what Vibe offers.
- `/mistral-model reset` goes back to the default in `.claude-plugin/plugin.json` (`mcpServers`).

If the saved model disappears later, because Mistral renamed or retired it, `mistral_run` doesn't
fail. It uses Vibe's own default model and adds a warning to the result, so Claude can tell you to
pick a new one.

Both settings are stored in `~/.claude/mistral-acp/delegation.json`, separately on each PC.

## What's in it

| Path | Purpose |
|---|---|
| `.claude-plugin/plugin.json` | Plugin manifest; its `mcpServers` starts the bridge as the `mistral-acp` MCP server |
| `.claude-plugin/marketplace.json` | Local marketplace, so the folder can be installed directly |
| `hooks/` | `SessionStart` hook that loads the delegation policy |
| `bridge/server.mjs` | MCP server ↔ ACP client bridge. Node 18+, no dependencies |
| `commands/` | `/mistral` (one-off tasks), `/mistral-delegation` (on/off), `/mistral-model` (model picker) |
| `lib/delegation-state.mjs` | Saved switches, shared by the hook and the bridge |
| `install.mjs` | Installs or uninstalls the addon on a PC (desktop app and CLI) |
| `test/` | Smoke test with a fake ACP agent, plus a real-agent mode |

### MCP tools

- **`mistral_run`** `{ prompt, cwd?, session_id?, mode?, model?, thinking?, agent? }`: runs one
  prompt turn and waits for it to finish. Pass the returned `session_id` back to continue the conversation.
- **`mistral_models`**: lists the models (with their thinking levels), agent profiles and
  approval modes that Vibe offers, read live from the agent over ACP.
- **`mistral_set_model`** `{ model?, thinking?, reset? }`: saves the default model for new sessions.
- **`mistral_delegation`** `{ action, scope?, cwd? }`: the on/off switch behind `/mistral-delegation`.
- **`mistral_reset`**: kills the agent process and clears all sessions.

## Install details

`node install.mjs` works for the desktop app and the CLI, and doesn't need the `claude` command:

- It registers the bridge as the `mistral-acp` MCP server in `~/.claude.json`.
- It adds the SessionStart hook to `~/.claude/settings.json`.
- It copies the slash commands to `~/.claude/commands/`.

There is deliberately no root `.mcp.json` in this repo: Claude Code opened in this folder would
read it as a project MCP config, and its unexpanded `${CLAUDE_PLUGIN_ROOT}` path would override
the installed `mistral-acp` server. The server definition lives in `.claude-plugin/plugin.json`
(`mcpServers`) instead.

Both settings files are backed up first (`*.bak-mistral-<time>`). It's safe to run again; the
paths are updated if you move the folder.

| Option | Effect |
|---|---|
| `--gitignore <pattern>` | Also add `<pattern>` to your global gitignore, e.g. `--gitignore .claudestral/` for files your agent writes in every project. Repeatable |
| `--uninstall` | Remove the server, the hook and the commands. Your saved switches stay |

Installed this way, the tool names are `mcp__mistral-acp__*`.

**As a Claude Code plugin instead** (CLI required): `/plugin marketplace add <path to this folder>`,
then `/plugin install mistral-acp@mistral-addon-local`. The tool names are then
`mcp__plugin_mistral-acp_mistral-acp__*`, and you need `/plugin install` again after updating.
Use one method or the other, not both, or you'll get the bridge and the policy twice.

## Several PCs

Claude Code doesn't sync `~/.claude` between machines. Run the quick start on each PC. The
switches and the model choice are saved separately on each PC, and Vibe has to be installed and
signed in on each one.

## Usage

Ask Claude to build something. It plans, Mistral writes the code, and Claude reviews.
`/mistral <question>` sends a one-off to Mistral directly.

Since Claude calls `mistral_run` constantly, you may want to allow it without a prompt.
Add `"mcp__mistral-acp__mistral_run"` to `permissions.allow` in `~/.claude/settings.json`
(or `"mcp__plugin_mistral-acp_mistral-acp__mistral_run"` for the plugin install).

## Watching Mistral work

While `mistral_run` runs, the bridge sends MCP progress notifications, so Claude Code
can show a live status line in the tool call row (e.g. `Mistral: Editing src/a.js
[in_progress]`, `Mistral plan: 1/3 done — now: ...`, `Mistral is thinking…`, then
`Mistral: done`). Showing these messages depends on the client version; older clients
simply ignore them.

Every turn also appends a human-readable transcript to a live log file — default
`~/.claude/mistral-acp/live.log` (rotated to `live.log.1` when it grows past 2 MB).
The `mistral_run` result ends with a `Live log: <path>` line pointing at it. Watch it live:

```powershell
Get-Content "$HOME\.claude\mistral-acp\live.log" -Encoding UTF8 -Wait -Tail 30
```

```bash
tail -f ~/.claude/mistral-acp/live.log   # macOS / Linux
```

When delegation is on (the default), Claude opens this log in a Terminal tab titled
`Mistral live log` automatically and brings the Terminal panel into view, around its
first `mistral_run` call — handy in clients like the desktop app that don't show MCP
progress notifications.

The log contains a header per turn, the prompt, Mistral's message text as it streams,
`[tool]` lines, `[plan]` checklists and a `----- done in N s -----` footer. Thoughts are
not logged (only a `[thinking…]` marker). Disable it with `MISTRAL_ACP_LIVE_LOG=off`.

## Modes and permissions

`mode` sets Vibe's own approval mode (`read-only`/`edit` use Vibe's `ask` mode, and `full` uses
`auto-approve`). It also controls how the bridge answers the permission requests Vibe sends it:

| mode | allowed tool kinds |
|---|---|
| `read-only` (default) | read, search, think, fetch |
| `edit` | the above, plus edit / move / delete of paths inside `cwd` |
| `full` | everything, including executing commands |

File reads and writes that go through the bridge (`fs/*`) are always confined to `cwd`.

> **Important:** even in `ask` mode, Vibe may run tools that its own config pre-approves
> (`permission = "always"`, or the `[tools.bash] allowlist_extra` in `~/.vibe/config.toml`)
> without consulting the bridge. If you want `read-only` to be airtight, remove risky
> entries such as `rm`, `mv`, `cp`, `curl` and `python3` from that allowlist.

## Configuration

Set these environment variables in `.claude-plugin/plugin.json` (`mcpServers`). With `install.mjs`, they are copied into
`~/.claude.json` at install time, so run `node install.mjs` again after changing them.

| Variable | Default | Meaning |
|---|---|---|
| `MISTRAL_ACP_COMMAND` | `vibe-acp` | ACP agent executable. Any ACP agent works |
| `MISTRAL_ACP_ARGS` | `[]` | JSON array of extra args |
| `MISTRAL_ACP_MODEL` | `mistral-5-0-flash` | Model for new sessions (empty = Vibe's default) |
| `MISTRAL_ACP_THINKING` | *(empty)* | Thinking level for new sessions, e.g. `low`/`high`/`max` |
| `MISTRAL_ACP_AGENT` | *(empty)* | Vibe agent profile (see `mistral_models`) |
| `MISTRAL_ACP_DEFAULT_MODE` | `read-only` | Mode used when the call doesn't specify one |
| `MISTRAL_ACP_TIMEOUT_MS` | `1800000` | Per-prompt timeout. Sends `session/cancel` when exceeded |
| `MISTRAL_ACP_PROGRESS_MS` | `500` | Minimum ms between MCP progress notifications for text/thought updates (tool and plan updates are always sent immediately) |
| `MISTRAL_ACP_LIVE_LOG` | *(empty)* | Live transcript file. Empty = default `~/.claude/mistral-acp/live.log`; `off` = disabled; any other value = that path |

Long tasks can also hit Claude Code's own MCP tool timeout. Raise it with the
`MCP_TOOL_TIMEOUT` environment variable (in ms) if needed.

## Testing

```powershell
node test/smoke.mjs
```

```powershell
node test/install.mjs
```

```powershell
node test/smoke.mjs --real "Reply with exactly: pong"
```

The first runs against `test/fake-agent.mjs`, checking the handshake, modes and permissions,
the model switcher and its fallback, the delegation switch and the hook, plus the live
progress notifications and the live log (content, rotation, on/off). The second runs
`install.mjs` against a throwaway home folder and checks the server env it writes. The third
runs one read-only prompt through the real `vibe-acp`.

## Limitations

- ACP `terminal/*` is not implemented (it's advertised as unsupported). Vibe runs
  commands with its own tool instead.
- MCP progress notifications during `mistral_run` depend on the client displaying
  them; the live log file works everywhere.
- Images and other non-text content in Mistral's replies are dropped. Only text is returned.

## License

Copyright © 2026 thatBiologyStudent.

This project is free software, licensed under the
[GNU General Public License v3.0 or later](LICENSE) (GPL-3.0-or-later). You may use, change and
share it. If you distribute it or a modified version, you must release the source under the same
license and keep the copyright notices.
