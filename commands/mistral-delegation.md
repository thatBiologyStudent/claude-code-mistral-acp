---
description: Turn "Claude plans, Mistral implements" on or off (global or this project), or show its state
argument-hint: "[on|off|status|inherit] [project]"
---

Call the `mistral_delegation` tool of the `mistral-acp` MCP server (find it with ToolSearch if it isn't loaded).

Arguments: $ARGUMENTS

- First word: `on`, `off`, `inherit` or `status` → `action`. No arguments → `status`.
- If the arguments include `project` → `scope: "project"`, otherwise `scope: "global"`.
- Always pass the current working directory as `cwd`.

Tell the user the result in one line. If the tool result says how to behave for the rest of this session, do that from now on.
